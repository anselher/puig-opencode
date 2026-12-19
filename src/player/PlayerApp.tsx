import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import Hls from 'hls.js';
import { Maximize2, Play, Radio, RefreshCw, Square, Volume2, VolumeX } from 'lucide-react';
import type {
  ChannelBugPosition,
  EpgJson,
  EpgJsonEntry,
  OnAirAdSpot,
  OnAirState,
  OnAirTransition,
} from '../types/playout';
import { fetchEpg, fetchOnAir, playerConfig } from './api';
import { AdOverlay } from './AdOverlay';
import { TvStatic } from '../components/TvStatic';
import { fadeLevelAt } from '../utils/transitions';

const POLL_ONAIR_MS = 3000;
const POLL_EPG_MS = 60000;

function pad2(value: number): string {
  return String(Math.max(0, Math.floor(value))).padStart(2, '0');
}

function formatCountdown(totalSec: number): string {
  const s = Math.max(0, Math.round(totalSec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}:${pad2(m)}:${pad2(sec)}`;
  return `${pad2(m)}:${pad2(sec)}`;
}

function formatClockHms(secOfDay: number): string {
  const s = Math.max(0, Math.round(secOfDay)) % 86400;
  return `${pad2(Math.floor(s / 3600))}:${pad2(Math.floor((s % 3600) / 60))}:${pad2(s % 60)}`;
}

function formatTimeLabel(clock: string | undefined): string {
  return (clock ?? '').slice(0, 5);
}

function isoToMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

const CHANNEL_BUG_POSITION_CLASS: Record<ChannelBugPosition, string> = {
  'top-left': 'left-3 top-3',
  'top-center': 'left-1/2 top-3 -translate-x-1/2',
  'top-right': 'right-3 top-3',
  'middle-left': 'left-3 top-1/2 -translate-y-1/2',
  'middle-right': 'right-3 top-1/2 -translate-y-1/2',
  'bottom-left': 'left-3 bottom-3',
  'bottom-center': 'left-1/2 bottom-3 -translate-x-1/2',
  'bottom-right': 'right-3 bottom-3',
};

function resolveApiAssetUrl(url: string | null | undefined): string | null {
  const raw = String(url ?? '').trim();
  if (!raw) return null;
  if (/^(https?:)?\/\//i.test(raw) || raw.startsWith('data:')) return raw;
  return `${playerConfig.API}${raw.startsWith('/') ? '' : '/'}${raw}`;
}

export function PlayerApp() {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const retryTimer = useRef<number | null>(null);
  // Último fragmento con PROGRAM-DATE-TIME: permite convertir el playhead del
  // video a hora del canal y no depender del reloj del navegador/servidor.
  const mediaClockRef = useRef<{ pdtMs: number; fragStart: number } | null>(null);
  // Evita sondeos de `/api/onair` solapados si uno tarda más de lo normal.
  const onAirInFlightRef = useRef(false);
  const [onAir, setOnAir] = useState<OnAirState | null>(null);
  const [epg, setEpg] = useState<EpgJson | null>(null);
  const [breakWindow, setBreakWindow] = useState<{
    startMs: number;
    endMs: number;
    ads: OnAirAdSpot[];
    poolId: string | null;
  } | null>(null);
  // Ventana del nodo de continuidad, anclada al reloj de media: el servidor la
  // anuncia con su reloj, que va varios segundos por delante del video.
  const [continuityWindow, setContinuityWindow] = useState<{
    startMs: number;
    endMs: number;
    title: string;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [muted, setMuted] = useState(true);
  // Stop explícito del operador. No es una pausa: al reanudar se vuelve al
  // borde vivo del feed, nunca al fotograma donde se detuvo.
  const [stopped, setStopped] = useState(false);
  // Volumen elegido por el espectador. El fundido no escribe `video.volume`
  // directamente: aplica una ganancia sobre este valor, para no pisar el
  // control de volumen (antes el rAF lo forzaba a 1 en cada frame).
  const [volume, setVolume] = useState(() => {
    try {
      const raw = window.localStorage.getItem('puig.player.volume');
      const n = raw === null ? 1 : Number(raw);
      return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 1;
    } catch {
      return 1;
    }
  });
  const userVolumeRef = useRef(volume);
  const dipLevelRef = useRef(0);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [syncOffset, setSyncOffset] = useState(0);
  // Velo del fundido a negro: se dibuja con el reloj del propio video para que
  // caiga sobre el frame exacto, sin depender del sondeo de 3 s.
  const veilRef = useRef<HTMLDivElement | null>(null);
  const parsedTransitionsRef = useRef<
    Array<{ atMs: number; fadeMs: number; dir: OnAirTransition['dir'] }>
  >([]);
  // Con el canal fuera de aire no se reproduce ningún HLS: pantalla negra
  // estática. Así no hay segmentos negros cortándose ni buffer inútil.
  const shouldPlay = Boolean(onAir && onAir.mode !== 'off_air' && !stopped);
  // El loop y la parrilla comparten URL pero no la misma línea de tiempo. Al
  // cortar el loop hay que recrear hls.js; si no, la MEDIA-SEQUENCE salta de
  // golpe y el player se queda esperando una ventana que ya no existe.
  const feedKey = onAir?.mode === 'contingency_loop' ? 'loop' : 'linear';

  const loadOnAir = useCallback(async (signal?: AbortSignal) => {
    // Un sondeo no debe solaparse con el anterior ni quedarse colgado: si el
    // servidor tarda, el estado del player se queda congelado y la pausa puede
    // entrar con una lista de anuncios vieja (se veía el contador en vez de la
    // tanda). Con timeout, el siguiente sondeo vuelve a intentarlo.
    if (onAirInFlightRef.current) return;
    onAirInFlightRef.current = true;
    const controller = new AbortController();
    let callerAborted = false;
    const onCallerAbort = () => {
      callerAborted = true;
      controller.abort();
    };
    signal?.addEventListener('abort', onCallerAbort);
    const timeout = window.setTimeout(() => controller.abort(), 5000);
    try {
      const data = await fetchOnAir(controller.signal);
      setOnAir(data);
      setSyncOffset(Date.parse(data.nowIso) - Date.now());
      parsedTransitionsRef.current = (data.transitions ?? []).map((transition) => ({
        atMs: Date.parse(transition.atIso),
        fadeMs: transition.fadeMs,
        dir: transition.dir,
      }));
      setError(null);
    } catch (err) {
      if (!callerAborted) {
        setError(
          (err as Error).name === 'AbortError'
            ? 'El playout no respondió a tiempo.'
            : 'Sin conexión con el playout.'
        );
      }
    } finally {
      onAirInFlightRef.current = false;
      window.clearTimeout(timeout);
      signal?.removeEventListener('abort', onCallerAbort);
    }
  }, []);

  const loadEpg = useCallback(async (signal?: AbortSignal) => {
    try {
      setEpg(await fetchEpg(signal));
    } catch {
      // la guía no es crítica: se reintenta en el siguiente ciclo
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadOnAir(controller.signal);
    void loadEpg(controller.signal);
    const onAirTimer = window.setInterval(() => void loadOnAir(), POLL_ONAIR_MS);
    const epgTimer = window.setInterval(() => void loadEpg(), POLL_EPG_MS);
    const tick = window.setInterval(() => setNowTick(Date.now()), 100);
    return () => {
      controller.abort();
      window.clearInterval(onAirTimer);
      window.clearInterval(epgTimer);
      window.clearInterval(tick);
    };
  }, [loadOnAir, loadEpg]);

  // Una pestaña en segundo plano puede congelar los timers (o perder sondeos),
  // y el player se queda con el estado anterior a la pausa. Al volver al frente
  // se pide el estado de inmediato en vez de esperar al siguiente ciclo.
  useEffect(() => {
    const poke = () => {
      if (document.visibilityState === 'visible') void loadOnAir();
    };
    document.addEventListener('visibilitychange', poke);
    window.addEventListener('focus', poke);
    return () => {
      document.removeEventListener('visibilitychange', poke);
      window.removeEventListener('focus', poke);
    };
  }, [loadOnAir]);

  // hls.js se crea una vez. Si el manifiesto falla, se recrea el pipeline
  // (el motor reinicia MEDIA-SEQUENCE al hacer preemption y el player se congela).
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    // La línea de tiempo cambia al entrar/salir del loop: el PDT anterior ya no
    // aplica hasta que llegue el primer fragmento del feed nuevo.
    mediaClockRef.current = null;

    const destroy = () => {
      if (hlsRef.current) {
        try {
          hlsRef.current.destroy();
        } catch {
          // ignore
        }
        hlsRef.current = null;
      }
    };

    if (!shouldPlay) {
      if (retryTimer.current) window.clearTimeout(retryTimer.current);
      destroy();
      try {
        video.pause();
        video.removeAttribute('src');
        video.load();
      } catch {
        // ignore
      }
      return;
    }

    const attach = () => {
      destroy();
      if (Hls.isSupported()) {
        const hls = new Hls({
          enableWorker: true,
          lowLatencyMode: false,
          backBufferLength: 10,
          maxBufferLength: 24,
          // El motor publica una ventana cuyo último segmento es el borde vivo.
          // Arrancar 30 segmentos atrás metía ~40 s de retardo y hacía que el
          // overlay de la pausa entrara antes que el video.
          liveSyncDurationCount: 3,
          liveMaxLatencyDurationCount: 6,
          manifestLoadingMaxRetry: 4,
          fragLoadingMaxRetry: 6,
          levelLoadingMaxRetry: 4,
          capLevelToPlayerSize: true,
        });
        hlsRef.current = hls;
        hls.on(Hls.Events.FRAG_CHANGED, (_event, data) => {
          const frag = data?.frag;
          if (frag && Number.isFinite(frag.programDateTime)) {
            mediaClockRef.current = {
              pdtMs: Number(frag.programDateTime),
              fragStart: Number(frag.start),
            };
          }
        });
        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          void video.play().catch(() => {});
        });
        hls.on(Hls.Events.ERROR, (_event, data) => {
          if (!data.fatal) return;
          if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            try {
              hls.recoverMediaError();
            } catch {
              // ignore
            }
            return;
          }
          destroy();
          if (retryTimer.current) window.clearTimeout(retryTimer.current);
          retryTimer.current = window.setTimeout(attach, 3000);
        });
        hls.loadSource(playerConfig.HLS);
        hls.attachMedia(video);
      } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
        video.src = playerConfig.HLS;
        void video.play().catch(() => {});
      }
    };

    attach();
    return () => {
      if (retryTimer.current) window.clearTimeout(retryTimer.current);
      destroy();
    };
  }, [shouldPlay, feedKey]);

  const serverNow = nowTick + syncOffset;
  const serverNowRef = useRef(serverNow);
  useEffect(() => {
    serverNowRef.current = serverNow;
  }, [serverNow]);
  const serverSecOfDay = useMemo(() => {
    if (!onAir) return 0;
    const [h, m, s] = onAir.clock.split(':').map((n) => Number(n) || 0);
    return h * 3600 + m * 60 + s + (serverNow - Date.parse(onAir.nowIso)) / 1000;
  }, [onAir, serverNow]);

  const videoClock = mediaClockRef.current;
  const videoCurrentTime = videoRef.current?.currentTime ?? 0;
  const mediaNow = useMemo(() => {
    if (videoClock) {
      return videoClock.pdtMs + (videoCurrentTime - videoClock.fragStart) * 1000;
    }
    return serverNow;
  }, [videoClock, videoCurrentTime, serverNow]);

  // La ventana de pausa se captura en cuanto el servidor anuncia el CUE-OUT
  // (aunque todavía no esté activa) y se mantiene hasta que el VIDEO la
  // termina, no hasta que el reloj del servidor la termina. Capturarla antes
  // permite montar el overlay exactamente en el corte, sin que se vea el slate
  // del feed durante el sondeo.
  //
  // El player va varios segundos detrás del reloj del servidor: cuando el
  // servidor ya salió de la pausa (y anuncia la siguiente, sin anuncios), el
  // video todavía está en la pausa anterior. Reemplazar la ventana ahí cortaba
  // el último comercial (bumper) y dejaba el resto en negro hasta el corte.
  const mediaNowRef = useRef(mediaNow);
  mediaNowRef.current = mediaNow;
  useEffect(() => {
    const startMs = isoToMs(onAir?.break.startsAtIso);
    const endMs = isoToMs(onAir?.break.endsAtIso);
    if (startMs === null || endMs === null || endMs <= startMs) return;
    const incoming = onAir?.ads ?? [];
    const nowMedia = mediaNowRef.current;
    setBreakWindow((prev) => {
      const sameWindow = prev !== null && Math.abs(prev.startMs - startMs) < 1500;
      // Una ventana posterior no debe pisar la pausa que el video aún está
      // reproduciendo (el servidor ya la dio por terminada).
      if (prev && !sameWindow && nowMedia < prev.endMs) return prev;
      // La decisión publicitaria caduca: si ya teníamos spots para esta misma
      // pausa, no los borramos porque el estado llegue sin `ads`.
      const ads = incoming.length > 0 || !sameWindow ? incoming : prev!.ads;
      if (sameWindow && ads === prev!.ads && prev!.endMs === endMs) return prev;
      return {
        startMs,
        endMs,
        ads,
        poolId: onAir?.break.poolId ?? (sameWindow ? prev!.poolId : null),
      };
    });
  }, [onAir]);

  useEffect(() => {
    if (breakWindow && mediaNow > breakWindow.endMs + 2000) setBreakWindow(null);
  }, [breakWindow, mediaNow]);

  // El nodo de continuidad se guarda con sus instantes absolutos y se muestra
  // cuando el VIDEO entra en él, no cuando el servidor lo anuncia. Se mantiene
  // hasta dos segundos después del final aunque el estado ya no lo traiga.
  useEffect(() => {
    const info = onAir?.continuity;
    if (!info?.active) return;
    const startMs = isoToMs(info.startsAtIso);
    const endMs = isoToMs(info.endsAtIso);
    if (startMs === null || endMs === null || endMs <= startMs) return;
    setContinuityWindow((prev) =>
      prev && prev.startMs === startMs && prev.endMs === endMs && prev.title === info.title
        ? prev
        : { startMs, endMs, title: info.title }
    );
  }, [onAir]);

  useEffect(() => {
    if (continuityWindow && mediaNow > continuityWindow.endMs + 2000) {
      setContinuityWindow(null);
    }
  }, [continuityWindow, mediaNow]);

  const mediaProgram = useMemo(() => {
    if (!epg) return null;
    return (
      epg.programs.find((p) => {
        const start = Date.parse(p.startsAtIso);
        const end = Date.parse(p.endsAtIso);
        return mediaNow >= start && mediaNow < end;
      }) ?? null
    );
  }, [epg, mediaNow]);

  const displayProgram = mediaProgram ?? onAir?.program ?? null;
  const breakActive = Boolean(
    breakWindow && mediaNow >= breakWindow.startMs - 50 && mediaNow < breakWindow.endMs
  );
  const breakRemainingSec =
    breakActive && breakWindow
      ? Math.max(0, (breakWindow.endMs - mediaNow) / 1000)
      : null;
  const breakElapsedSec =
    breakActive && breakWindow
      ? Math.max(0, (mediaNow - breakWindow.startMs) / 1000)
      : 0;
  const ads = breakWindow?.ads ?? [];
  const adsTotalSec = ads.reduce(
    (sum, ad) => sum + Math.max(0.04, Number(ad.durationSec) || 0),
    0
  );
  const adPlaying = Boolean(
    !stopped && breakActive && ads.length > 0 && breakElapsedSec < adsTotalSec
  );
  // Mientras hay tanda, el video de fondo se silencia solo para que el audio
  // no se duplique con el overlay. Ese mute programático NO debe tocar la
  // preferencia del espectador ni sobrevivir al final de la tanda.
  const adPlayingRef = useRef(adPlaying);
  adPlayingRef.current = adPlaying;
  const breakWindowRef = useRef(breakWindow);
  breakWindowRef.current = breakWindow;
  const adsRef = useRef(ads);
  adsRef.current = ads;
  // Fuerza un render exacto en los bordes de la pausa (no en cada frame) para
  // que el overlay de anuncios monte/desmonte en el mismo frame que el velo.
  const [, forceOverlaySync] = useState(0);
  const lastOverlaySigRef = useRef('');

  // Si en esta pausa ya sonaron anuncios, el resto se tapa en negro aunque la
  // lista de ads desaparezca del estado (caducidad de la decisión).
  const sawAdsRef = useRef(false);
  useEffect(() => {
    if (adPlaying) sawAdsRef.current = true;
    if (!breakActive) sawAdsRef.current = false;
  }, [adPlaying, breakActive]);

  // Si la pausa ya entró y todavía no hay decisión publicitaria (el último
  // sondeo llegó antes del CUE-OUT, se perdió uno o el servidor acaba de
  // pedirla), se reintenta de inmediato y cada 1,5 s. El contador debe durar lo
  // que tarda la decisión, no toda la pausa.
  useEffect(() => {
    if (!breakActive || ads.length > 0) return;
    void loadOnAir();
    const id = window.setInterval(() => void loadOnAir(), 1500);
    return () => window.clearInterval(id);
  }, [breakActive, ads.length, loadOnAir]);

  const breakStartsInSec = useMemo(() => {
    const startsAt = isoToMs(onAir?.break.startsAtIso ?? null);
    if (breakActive || startsAt === null) return null;
    return Math.max(0, (startsAt - mediaNow) / 1000);
  }, [onAir, mediaNow, breakActive]);

  // Nodo de continuidad (relleno de parrilla) al aire. Con el ajuste en `feed`
  // no se dibuja nada y se ve el slate que ya trae la señal; con `brand` o
  // `countdown` el player cubre el negro con la tarjeta de la estación, pero
  // solo cuando el video entra realmente en el nodo.
  const continuityMode = onAir?.continuityMode ?? 'feed';
  const continuityActive = Boolean(
    continuityWindow &&
      mediaNow >= continuityWindow.startMs - 50 &&
      mediaNow < continuityWindow.endMs
  );
  const showContinuityCard = Boolean(continuityActive && continuityMode !== 'feed' && !breakActive);
  const continuityRemainingSec = continuityWindow
    ? Math.max(0, (continuityWindow.endMs - mediaNow) / 1000)
    : 0;

  const programProgress = useMemo(() => {
    const start = isoToMs(displayProgram?.startsAtIso ?? null);
    const end = isoToMs(displayProgram?.endsAtIso ?? null);
    if (start === null || end === null || end <= start) return 0;
    return Math.min(100, Math.max(0, ((mediaNow - start) / (end - start)) * 100));
  }, [displayProgram, mediaNow]);

  const visiblePrograms = useMemo(() => {
    if (!epg) return [];
    return [...epg.programs].sort((a, b) => Date.parse(a.startsAtIso) - Date.parse(b.startsAtIso));
  }, [epg]);

  const currentProgramKey = displayProgram
    ? `${displayProgram.title}:${displayProgram.startSecOfDay}`
    : null;

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.muted = adPlaying ? true : muted;
    if (!adPlaying && !muted) {
      const gain = Math.max(0, 1 - dipLevelRef.current);
      try {
        video.volume = Math.max(0, Math.min(1, userVolumeRef.current * gain));
      } catch {
        // iOS Safari: volumen de solo lectura.
      }
    }
    if (!adPlaying && !stopped) {
      // Si el navegador pausó o quedó atrasado el feed durante la tanda,
      // retomar la reproducción del programa al instante.
      void video.play().catch(() => {});
    }
  }, [adPlaying, muted, stopped]);

  // Mantiene el estado del control de volumen en sintonía con el elemento
  // (incluido el silenciado nativo de los controles del propio <video>).
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    try {
      video.volume = volume;
    } catch {
      // iOS Safari: volumen de solo lectura.
    }
    const onVolumeChange = () => {
      // Durante la tanda el silencio del feed de fondo es programático; no es
      // una decisión del espectador y no debe dejar el programa muteado al
      // volver de los comerciales.
      if (adPlayingRef.current) return;
      // Durante un fundido la ganancia la mueve el rAF; no confundirla con una
      // decisión del espectador.
      if (dipLevelRef.current > 0.001) return;
      userVolumeRef.current = video.volume;
      setVolume(video.volume);
      setMuted((prev) => (prev === video.muted ? prev : video.muted));
    };
    video.addEventListener('volumechange', onVolumeChange);
    return () => video.removeEventListener('volumechange', onVolumeChange);
    // Solo al montar: el resto se sincroniza desde los handlers.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const mediaNowMs = useCallback((): number => {
    const video = videoRef.current;
    const clock = mediaClockRef.current;
    return video && clock
      ? clock.pdtMs + (video.currentTime - clock.fragStart) * 1000
      : serverNowRef.current;
  }, []);

  // Antes de pintar, el velo debe reflejar el nivel del fundido en el instante
  // exacto del media. Así, cuando el overlay de la tanda se desmonta al cortar,
  // el clip no enseña un frame claro antes de ponerse negro.
  useLayoutEffect(() => {
    const level = shouldPlay ? fadeLevelAt(parsedTransitionsRef.current, mediaNowMs()) : 0;
    dipLevelRef.current = level;
    if (veilRef.current) veilRef.current.style.opacity = level.toFixed(3);
  });

  // Velo del dip to black + rampa de audio del video. Se calcula contra el
  // reloj de media (PROGRAM-DATE-TIME), así cae sobre el frame exacto aunque el
  // player vaya con retardo o el sondeo llegue tarde.
  useEffect(() => {
    if (!shouldPlay) {
      if (veilRef.current) veilRef.current.style.opacity = '0';
      dipLevelRef.current = 0;
      return;
    }
    let raf = 0;
    let lastLevel = 0;
    const tick = () => {
      const video = videoRef.current;
      const nowMs = mediaNowMs();
      const level = fadeLevelAt(parsedTransitionsRef.current, nowMs);
      dipLevelRef.current = level;
      if (veilRef.current) veilRef.current.style.opacity = level.toFixed(3);

      // Sincroniza el overlay de la pausa con el frame real de media en sus
      // bordes (inicio, fin de anuncios y fin de pausa) para no adelantarlo ni
      // dejarlo montado cuando ya volvió el programa.
      const bw = breakWindowRef.current;
      const currentAds = adsRef.current;
      const adsTotal = currentAds.reduce(
        (sum, ad) => sum + Math.max(0.04, Number(ad.durationSec) || 0),
        0
      );
      const inBreak = Boolean(bw && nowMs >= bw.startMs - 50 && nowMs < bw.endMs);
      const elapsed = bw ? Math.max(0, (nowMs - bw.startMs) / 1000) : 0;
      const adOn = inBreak && currentAds.length > 0 && elapsed < adsTotal;
      const sig = `${inBreak ? 1 : 0}:${adOn ? 1 : 0}:${bw?.startMs ?? 0}:${bw?.endMs ?? 0}:${
        currentAds.length
      }`;
      if (sig !== lastOverlaySigRef.current) {
        lastOverlaySigRef.current = sig;
        // Commit sincrónico antes del paint de este frame: el overlay y el
        // velo cambian juntos, sin un frame claro del clip antes del negro.
        flushSync(() => forceOverlaySync((value) => value + 1));
      }

      if (video && !video.muted) {
        // El fundido es una ganancia sobre el volumen elegido, nunca un valor
        // absoluto: así el espectador puede dejar el volumen donde quiera y el
        // dip solo lo atenúa mientras dura.
        const base = Math.max(0, Math.min(1, userVolumeRef.current));
        if (level > 0.001 || lastLevel > 0.001) {
          const volume = Math.max(0, Math.min(1, base * (1 - level)));
          if (Math.abs(video.volume - volume) > 0.01) {
            try {
              video.volume = volume;
            } catch {
              // iOS Safari: `volume` es de solo lectura; el audio corta en el corte.
            }
          }
        }
      }
      lastLevel = level;
      raf = window.requestAnimationFrame(tick);
    };
    raf = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(raf);
  }, [shouldPlay, mediaNowMs]);

  useEffect(() => {
    (window as unknown as { __puigClock?: unknown }).__puigClock = {
      mediaNow,
      serverNow,
      lagSec: Math.round(((serverNow - mediaNow) / 1000) * 10) / 10,
    };
  }, [mediaNow, serverNow]);

  const toggleMute = () => {
    const video = videoRef.current;
    if (!video) return;
    const next = !muted;
    video.muted = next;
    setMuted(next);
    if (!next) {
      // Si venía en 0 (p. ej. un fundido a negro interrumpido), se sube a un
      // nivel audible en vez de dejar el video en silencio aparente.
      const base = userVolumeRef.current > 0.001 ? userVolumeRef.current : 0.8;
      if (base !== userVolumeRef.current) {
        userVolumeRef.current = base;
        setVolume(base);
      }
      try {
        video.volume = Math.max(0, Math.min(1, base * (1 - dipLevelRef.current)));
      } catch {
        // iOS Safari: volumen de solo lectura.
      }
      // Si el operador detuvo la señal, subir el volumen no la reanuda.
      if (!stopped) void video.play().catch(() => {});
    }
  };

  const changeVolume = (value: number) => {
    const next = Math.max(0, Math.min(1, value));
    userVolumeRef.current = next;
    setVolume(next);
    try {
      window.localStorage.setItem('puig.player.volume', String(next));
    } catch {
      // almacenamiento no disponible
    }
    const video = videoRef.current;
    if (!video) return;
    try {
      video.volume = Math.max(0, Math.min(1, next * (1 - dipLevelRef.current)));
    } catch {
      // iOS Safari: volumen de solo lectura.
    }
    // Subir el volumen mientras está silenciado es una petición de sonido.
    if (next > 0.001 && video.muted) {
      video.muted = false;
      setMuted(false);
      if (!stopped) void video.play().catch(() => {});
    }
  };

  // Play y Stop son los únicos controles de reproducción. Stop desmonta el
  // pipeline (video negro), así que al volver con Play se reconstruye desde el
  // borde vivo del feed: nunca reanuda en el fotograma donde se detuvo.
  const playFeed = () => {
    const video = videoRef.current;
    setStopped(false);
    if (!video) return;
    // Si el feed solo estaba pausado por el navegador, saltar al borde vivo
    // antes de reanudar. Con Stop el src ya no existe y el efecto reengancha.
    const hls = hlsRef.current;
    const live = hls?.liveSyncPosition;
    if (typeof live === 'number' && Number.isFinite(live)) {
      try {
        video.currentTime = live;
      } catch {
        // ignore
      }
    }
    void video.play().catch(() => {});
  };

  const stopFeed = () => {
    setStopped(true);
    try {
      videoRef.current?.pause();
    } catch {
      // ignore
    }
  };

  const canControlFeed = Boolean(onAir && onAir.mode !== 'off_air');

  const goFullscreen = () => {
    const video = videoRef.current;
    if (!video) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen();
    } else {
      void video.parentElement?.requestFullscreen?.();
    }
  };

  const isOnline = onAir !== null;

  // Mosca del canal: overlay del player, solo durante la programación lineal
  // (fuera de tandas, contingencia, tarjeta de continuidad y señal detenida).
  const channelBug = onAir?.channelBug ?? null;
  const channelBugSrc = resolveApiAssetUrl(channelBug?.imageUrl);
  const showChannelBug = Boolean(
    channelBug?.enabled &&
      channelBugSrc &&
      onAir?.mode === 'linear' &&
      !breakActive &&
      !adPlaying &&
      !stopped &&
      !showContinuityCard &&
      !onAir?.continuity?.active
  );

  return (
    <div
      className="min-h-dvh bg-[#070B11] text-slate-100"
      data-lag={String(Math.round(((serverNow - mediaNow) / 1000) * 10) / 10)}
      data-media-now={Number.isFinite(mediaNow) ? new Date(mediaNow).toISOString() : ''}
    >
      <header className="flex items-center gap-3 border-b border-white/10 bg-[#0B111A] px-4 py-2.5">
        <span
          className={`inline-flex h-2.5 w-2.5 rounded-full ${isOnline ? 'bg-emerald-400' : 'bg-red-500'}`}
        />
        <div className="min-w-0 flex-1">
          <div className="truncate font-display text-sm font-bold tracking-wide">
            {onAir?.channel || 'PUIG'}
          </div>
          <div className="truncate text-[11px] text-slate-400">
            {breakActive
              ? 'Pausa publicitaria'
              : onAir?.mode === 'contingency_loop'
                ? 'Contingencia'
                : onAir?.mode === 'off_air' && !displayProgram
                  ? 'Sin programación'
                  : isOnline
                    ? 'Emisión lineal'
                    : 'Conectando…'}
          </div>
        </div>
        <div className="font-mono text-sm font-semibold tabular-nums text-emerald-400">
          {formatClockHms(serverSecOfDay)}
        </div>
        <a
          href="/admin"
          className="rounded border border-white/15 px-2.5 py-1 text-xs text-slate-300 hover:bg-white/10"
        >
          Admin
        </a>
      </header>

      <main className="mx-auto grid w-full max-w-[1600px] gap-3 p-3 lg:grid-cols-[minmax(0,1fr)_380px]">
        <section className="min-w-0">
          <div className="relative overflow-hidden rounded-lg border border-white/15 bg-black">
            <video
              ref={videoRef}
              className="aspect-video w-full bg-black object-contain"
              autoPlay
              muted
              playsInline
            />

            {/* Fundido a negro por interrupción. Va por encima del video y por
                debajo del overlay de anuncios: el material nunca se atenúa, el
                contenido sí. La opacidad la maneja el rAF, no React. */}
            <div
              ref={veilRef}
              data-dip-veil="1"
              className="pointer-events-none absolute inset-0 z-[15] bg-black opacity-0"
            />

            {adPlaying && (
              <AdOverlay
                ads={ads}
                elapsedSec={breakElapsedSec}
                remainingSec={breakRemainingSec ?? 0}
                progressMode={onAir?.adProgressMode ?? 'per_clip'}
                clockMode={onAir?.adClockMode ?? 'feed'}
                recovery={onAir?.adRecovery ?? 'none'}
                stallWatchdogSec={onAir?.adStallWatchdogSec ?? 0}
                debug={onAir?.adDebug ?? false}
                showBadge={onAir?.adOverlayShowBadge !== false}
                showDuration={onAir?.adOverlayShowDuration !== false}
                showTitle={onAir?.adOverlayShowTitle !== false}
                showProgress={onAir?.adOverlayShowProgress !== false}
                showIndex={onAir?.adOverlayShowIndex !== false}
                showList={onAir?.adOverlayShowList === true}
                programVolume={volume}
                programMuted={muted}
              />
            )}

            {showChannelBug && channelBug && channelBugSrc && (
              <img
                src={channelBugSrc}
                alt=""
                aria-hidden="true"
                draggable={false}
                data-channel-bug={channelBug.position}
                className={`pointer-events-none absolute z-[22] h-auto max-w-[45%] select-none object-contain drop-shadow-[0_1px_3px_rgba(0,0,0,0.6)] ${
                  CHANNEL_BUG_POSITION_CLASS[channelBug.position] ?? CHANNEL_BUG_POSITION_CLASS['top-right']
                }`}
                style={{
                  width: `${channelBug.sizePct}%`,
                  opacity: Math.max(0.1, Math.min(1, (channelBug.opacityPct ?? 100) / 100)),
                }}
              />
            )}

            {/* Con anuncios servidos: el resto de la pausa se tapa en negro.
                Sin anuncios (decisión vacía) se mantiene el contador. */}
            {breakActive && !adPlaying && (ads.length > 0 || sawAdsRef.current) && (
              <div data-break-fill="black" className="absolute inset-0 z-10 bg-black" />
            )}

            {breakActive && !adPlaying && ads.length === 0 && (
              <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-[radial-gradient(circle_at_50%_35%,rgba(245,165,36,0.18),rgba(4,7,12,0.94))] text-center">
                <span className="rounded border border-amber-400/50 bg-amber-400/15 px-3 py-1 font-mono text-[11px] font-bold tracking-[0.2em] text-amber-200">
                  TANDA PUBLICITARIA
                </span>
                <div className="font-mono text-6xl font-bold tabular-nums text-white sm:text-7xl">
                  {formatCountdown(breakRemainingSec ?? 0)}
                </div>
                <div className="text-sm text-slate-300">
                  Vuelve la programación
                  {displayProgram ? ` · ${displayProgram.title}` : ''}
                </div>
                <div className="text-[11px] text-slate-500">
                  {breakWindow?.poolId ? `Pool ${breakWindow.poolId}` : 'Continuidad local'}
                </div>
              </div>
            )}

            {showContinuityCard && continuityWindow && (
              <div
                data-continuity-card={continuityMode}
                className="absolute inset-0 z-[12] flex flex-col items-center justify-center gap-3 bg-[radial-gradient(circle_at_50%_35%,rgba(245,165,36,0.16),rgba(4,7,12,0.96))] text-center"
              >
                <span className="rounded border border-amber-400/50 bg-amber-400/15 px-3 py-1 font-mono text-[11px] font-bold tracking-[0.2em] text-amber-200">
                  VOLVEMOS EN INSTANTES
                </span>
                <div className="font-display text-2xl font-bold tracking-wide text-white sm:text-3xl">
                  {onAir?.channel || 'PUIG'}
                </div>
                {continuityMode === 'countdown' ? (
                  <div className="font-mono text-5xl font-bold tabular-nums text-white sm:text-6xl">
                    {formatCountdown(continuityRemainingSec)}
                  </div>
                ) : (
                  <div className="text-sm text-slate-300">La emisión continúa</div>
                )}
                <div className="max-w-[80%] truncate text-[11px] text-slate-500">
                  {continuityWindow.title}
                </div>
              </div>
            )}

            {stopped && onAir && onAir.mode !== 'off_air' && (
              <div className="absolute inset-0 z-40 flex flex-col items-center justify-center gap-2 bg-black text-center">
                <Square className="h-8 w-8 text-slate-500" />
                <span className="font-display text-[11px] font-bold tracking-[0.3em] text-slate-300">
                  REPRODUCCIÓN DETENIDA
                </span>
                <span className="text-[11px] text-slate-500">
                  Pulsa reproducir para volver al aire en vivo
                </span>
              </div>
            )}

            {onAir?.mode === 'off_air' && (
              <div className="absolute inset-0 z-30 flex flex-col items-center justify-center gap-2 bg-black text-center">
                <TvStatic className="z-0" />
                <span className="relative z-10 font-display text-[11px] font-bold tracking-[0.3em] text-slate-200 drop-shadow-[0_1px_2px_rgba(0,0,0,0.9)]">
                  SIN PROGRAMACIÓN
                </span>
                <span className="relative z-10 text-[11px] text-slate-400 drop-shadow-[0_1px_2px_rgba(0,0,0,0.9)]">
                  No hay bloque al aire
                </span>
              </div>
            )}

            {onAir?.mode === 'contingency_loop' && onAir?.loopOverlayShowBadge !== false && (
              <div className="absolute left-3 top-3 z-10 rounded border border-amber-400/40 bg-amber-400/15 px-2 py-1 font-mono text-[10px] font-bold tracking-widest text-amber-200">
                PROGRAMACIÓN VARIADA
              </div>
            )}
          </div>

          <div className="mt-2 flex flex-wrap items-center gap-2 rounded-lg border border-white/10 bg-[#0B111A] px-3 py-2">
            <span
              className={`rounded px-2 py-0.5 font-mono text-[10px] font-bold tracking-widest text-white ${
                !displayProgram && onAir?.mode === 'off_air' ? 'bg-slate-600' : 'bg-red-600'
              }`}
            >
              {!displayProgram && onAir?.mode === 'off_air' ? 'SEÑAL' : 'AL AIRE'}
            </span>
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-semibold">
                {displayProgram?.title ??
                  (onAir?.mode === 'off_air' ? 'Sin programación' : 'Señal en vivo')}
              </div>
              <div className="truncate text-[11px] text-slate-400">
                {displayProgram
                  ? `${formatTimeLabel(displayProgram.startClock)}–${formatTimeLabel(displayProgram.endClock)} · ${displayProgram.category || 'Programa'}`
                  : onAir?.mode === 'contingency_loop'
                    ? 'Bucle de contingencia'
                    : onAir?.mode === 'off_air'
                      ? 'No hay bloque programado en este momento'
                      : 'Esperando estado del canal'}
              </div>
            </div>
            <div className="flex items-center gap-1 rounded border border-white/15 p-0.5">
              <button
                type="button"
                onClick={playFeed}
                disabled={!canControlFeed}
                className="rounded p-1 text-slate-300 hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-35"
                title="Reproducir en vivo (vuelve al borde del feed)"
                aria-label="Reproducir"
              >
                <Play className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={stopFeed}
                disabled={!canControlFeed || stopped}
                className="rounded p-1 text-slate-300 hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-35"
                title="Detener reproducción"
                aria-label="Detener"
              >
                <Square className="h-4 w-4" />
              </button>
            </div>
            <button
              type="button"
              onClick={toggleMute}
              className="rounded border border-white/15 p-1.5 text-slate-300 hover:bg-white/10"
              title={muted ? 'Activar sonido' : 'Silenciar'}
            >
              {muted ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
            </button>
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={volume}
              onChange={(event) => changeVolume(Number(event.target.value))}
              className="h-1 w-20 cursor-pointer accent-emerald-400"
              title={`Volumen ${Math.round(volume * 100)}%`}
              aria-label="Volumen"
            />
            <button
              type="button"
              onClick={goFullscreen}
              className="rounded border border-white/15 p-1.5 text-slate-300 hover:bg-white/10"
              title="Pantalla completa"
            >
              <Maximize2 className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => void loadOnAir()}
              className="rounded border border-white/15 p-1.5 text-slate-300 hover:bg-white/10"
              title="Actualizar estado"
            >
              <RefreshCw className="h-4 w-4" />
            </button>
          </div>

          {displayProgram && (
            <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-white/10">
              <div
                className="h-full bg-emerald-400 transition-[width] duration-1000"
                style={{ width: `${programProgress}%` }}
              />
            </div>
          )}

          {breakStartsInSec !== null && breakStartsInSec <= 60 && (
            <div className="mt-2 flex items-center gap-2 rounded-lg border border-amber-400/30 bg-amber-400/10 px-3 py-1.5 text-xs text-amber-200">
              <Radio className="h-3.5 w-3.5" />
              Pausa en {formatCountdown(breakStartsInSec)}
            </div>
          )}

          {error && (
            <div className="mt-2 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-200">
              {error}
            </div>
          )}
        </section>

        <aside className="min-w-0 rounded-lg border border-white/10 bg-[#0A1018] p-3">
          <div className="mb-2 flex items-center justify-between">
            <h2 className="font-display text-xs font-bold tracking-widest text-emerald-300">
              PROGRAMACIÓN
            </h2>
            <span className="font-mono text-[10px] text-slate-500">
              {visiblePrograms.length} bloques
            </span>
          </div>

          <div className="max-h-[62vh] space-y-1.5 overflow-y-auto pr-1 lg:max-h-[calc(100dvh-190px)]">
            {visiblePrograms.length === 0 && (
              <p className="py-6 text-center text-xs text-slate-500">
                {epg ? 'Sin programación cargada para hoy.' : 'Cargando guía…'}
              </p>
            )}
            {visiblePrograms.map((entry) => {
              const key = `${entry.title}:${entry.startSecOfDay}`;
              const isCurrent = key === currentProgramKey;
              const isPast = Date.parse(entry.endsAtIso) <= mediaNow;
              return (
                <ProgramRow
                  key={`${entry.dateIso}-${entry.startClock}-${entry.programId}`}
                  entry={entry}
                  isCurrent={isCurrent}
                  isPast={isPast}
                />
              );
            })}
          </div>
        </aside>
      </main>
    </div>
  );
}

function ProgramRow({
  entry,
  isCurrent,
  isPast,
}: {
  entry: EpgJsonEntry;
  isCurrent: boolean;
  isPast: boolean;
}) {
  return (
    <div
      className={`flex items-center gap-2.5 rounded-md border px-2 py-1.5 ${
        isCurrent
          ? 'border-emerald-400/50 bg-emerald-400/10'
          : isPast
            ? 'border-transparent bg-[#0A0F16] opacity-45'
            : 'border-transparent bg-[#0B121B]'
      }`}
    >
      <div className="w-[74px] shrink-0 font-mono text-[11px] tabular-nums text-slate-400">
        {formatTimeLabel(entry.startClock)}–{formatTimeLabel(entry.endClock)}
      </div>
      <div className="min-w-0 flex-1">
        <div className="truncate text-[12.5px] font-medium text-slate-100">{entry.title}</div>
        <div className="truncate text-[10.5px] text-slate-500">
          {entry.category || 'Programa'} · {entry.rating}
        </div>
      </div>
      {isCurrent && (
        <span className="shrink-0 rounded bg-emerald-400/20 px-1.5 py-0.5 font-mono text-[9px] font-bold tracking-wider text-emerald-200">
          AIRE
        </span>
      )}
    </div>
  );
}
