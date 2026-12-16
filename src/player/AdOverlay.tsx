import { useEffect, useRef, useState } from 'react';
import Hls from 'hls.js';
import { Volume2, VolumeX } from 'lucide-react';
import type { AdClockMode, AdRecoveryMode, OnAirAdSpot } from '../types/playout';

interface AdSlot {
  index: number;
  offsetSec: number;
}

interface AdClock {
  /** Índice del spot al aire. */
  index: number;
  /** Segundo dentro de ese spot. */
  offsetSec: number;
  /** Instante (Date.now) en el que se fijó `offsetSec`. */
  at: number;
}

function spotDuration(ad: OnAirAdSpot | undefined): number {
  return Math.max(0.04, Number(ad?.durationSec) || 0);
}

function locateAd(ads: OnAirAdSpot[], elapsedSec: number): AdSlot | null {
  let cursor = Math.max(0, elapsedSec);
  for (let i = 0; i < ads.length; i++) {
    const dur = spotDuration(ads[i]);
    if (cursor < dur) return { index: i, offsetSec: cursor };
    cursor -= dur;
  }
  return null;
}

function isHls(url: string): boolean {
  if (/\.m3u8(\?|$)/i.test(url)) return true;
  // El proxy de PUIG entrega el playlist como /api/ads/media?src=<url>. Hay que
  // mirar el parámetro para no tratar un HLS como si fuera un MP4.
  try {
    const parsed = new URL(url, window.location.href);
    const src = parsed.searchParams.get('src');
    return Boolean(src && /\.m3u8(\?|$)/i.test(src));
  } catch {
    return false;
  }
}

function debugRequested(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return new URLSearchParams(window.location.search).get('debug') === 'ads';
  } catch {
    return false;
  }
}

/**
 * Resuelve un tag VAST a una URL de vídeo reproducible. El tag se pide al
 * proxy del propio PUIG (/api/ads/vast) para evitar CORS y no exponer claves;
 * soporta wrappers (VASTAdTagURI) y elige el MediaFile de mayor resolución.
 */
async function resolveVastMedia(tagUrl: string, signal: AbortSignal): Promise<string | null> {
  let current = tagUrl;
  for (let hop = 0; hop < 3; hop += 1) {
    const res = await fetch(`/api/ads/vast?src=${encodeURIComponent(current)}`, { signal });
    if (!res.ok) return null;
    const doc = new DOMParser().parseFromString(await res.text(), 'application/xml');
    const wrapper = doc.querySelector('VASTAdTagURI')?.textContent?.trim();
    if (wrapper) {
      current = wrapper;
      continue;
    }
    const files = Array.from(doc.querySelectorAll('MediaFile'))
      .map((el) => ({
        url: el.textContent?.trim() || '',
        type: el.getAttribute('type') || '',
        width: Number(el.getAttribute('width')) || 0,
      }))
      .filter((f) => f.url && (!f.type || /video\//i.test(f.type)))
      .sort((a, b) => b.width - a.width);
    return files[0]?.url ?? null;
  }
  return null;
}

export function AdOverlay({
  ads,
  elapsedSec,
  remainingSec,
  progressMode = 'per_clip',
  clockMode = 'feed',
  recovery = 'none',
  stallWatchdogSec = 0,
  debug = false,
  showBadge = true,
  showDuration = true,
  showTitle = true,
  showProgress = true,
  showIndex = true,
  showList = false,
  programVolume = 1,
  programMuted = false,
  onActiveChange,
}: {
  ads: OnAirAdSpot[];
  elapsedSec: number;
  remainingSec: number;
  progressMode?: 'per_clip' | 'per_break';
  /** `feed` mantiene el reloj del video; `spot` usa un reloj propio del overlay. */
  clockMode?: AdClockMode;
  /** Qué hacer cuando un creativo falla de forma fatal en hls.js. */
  recovery?: AdRecoveryMode;
  /** Segundos sin avance del video antes de recargar el spot. 0 = apagado. */
  stallWatchdogSec?: number;
  /** Fuerza el panel de diagnóstico (además de `?debug=ads`). */
  debug?: boolean;
  /** Elementos visibles del overlay de tanda (configurables en Ajustes). */
  showBadge?: boolean;
  showDuration?: boolean;
  showTitle?: boolean;
  showProgress?: boolean;
  /** Índice del spot al aire (p. ej. 1/3) al final de la barra. */
  showIndex?: boolean;
  /** Lista los ítems de la tanda y resalta el que está al aire. */
  showList?: boolean;
  /** Volumen del programa para que los anuncios no entren a todo volumen. */
  programVolume?: number;
  /** Si el espectador silenció el programa, los anuncios también salen mudos. */
  programMuted?: boolean;
  onActiveChange?: (active: boolean) => void;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const sentRef = useRef<Set<string>>(new Set());
  const retryRef = useRef(0);
  const [muted, setMuted] = useState(false);
  const [needsSound, setNeedsSound] = useState(false);
  const programVolumeRef = useRef(programVolume);
  programVolumeRef.current = programVolume;
  const programMutedRef = useRef(Boolean(programMuted));
  programMutedRef.current = Boolean(programMuted);
  const mutedRef = useRef(muted);
  mutedRef.current = muted;

  const adsKey = ads.map((ad) => `${ad.spotId}:${ad.durationSec}`).join('|');
  const adsRef = useRef(ads);
  adsRef.current = ads;
  const elapsedRef = useRef(elapsedSec);
  elapsedRef.current = elapsedSec;
  const recoveryRef = useRef(recovery);
  recoveryRef.current = recovery;
  // Ocurrencia del spot que el <video> tiene cargado ahora mismo. Incluye el
  // índice, porque una tanda puede repetir el mismo creativo (mismo spotId y
  // misma URL): sin el índice el efecto no se vuelve a ejecutar y el video se
  // queda clavado en el último frame de la primera repetición. También evita
  // que un `ended` tardío salte un spot de más cuando el reloj ya avanzó.
  const loadedSpotRef = useRef<string | null>(null);

  // Estado de la rotación. `feed` lo sincroniza con el reloj del video; `spot`
  // lo avanza por tiempo real para que una pausa del feed no congele la tanda.
  // El índice nunca retrocede, así un creativo saltado no vuelve a entrar.
  const [clock, setClock] = useState<AdClock | null>(() => {
    const slot = locateAd(ads, elapsedSec);
    return slot ? { index: slot.index, offsetSec: slot.offsetSec, at: Date.now() } : null;
  });

  // Diagnóstico opt-in: `?debug=ads` o el ajuste del admin.
  const debugEnabled = debug || debugRequested();
  const debugRef = useRef(debugEnabled);
  debugRef.current = debugEnabled;
  const [debugLines, setDebugLines] = useState<string[]>([]);
  const pushDebug = (message: string) => {
    if (!debugRef.current) return;
    setDebugLines((prev) => [...prev.slice(-11), `${new Date().toLocaleTimeString()} · ${message}`]);
  };
  const pushDebugRef = useRef(pushDebug);
  pushDebugRef.current = pushDebug;

  // Al cambiar la lista de spots (otra pausa), se recalcula el punto de entrada
  // y se olvidan los reintentos del creativo anterior.
  useEffect(() => {
    const slot = locateAd(adsRef.current, elapsedRef.current);
    setClock(slot ? { index: slot.index, offsetSec: slot.offsetSec, at: Date.now() } : null);
    retryRef.current = 0;
    setDebugLines([]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adsKey]);

  // Modo `feed` (histórico): la posición la manda el reloj del video. Solo se
  // aplica hacia adelante para no deshacer un salto manual o una recuperación.
  useEffect(() => {
    if (clockMode !== 'feed') return;
    const slot = locateAd(ads, elapsedSec);
    if (!slot) return;
    setClock((prev) => {
      if (!prev) return { index: slot.index, offsetSec: slot.offsetSec, at: Date.now() };
      if (slot.index < prev.index) return prev;
      if (slot.index === prev.index) {
        if (Math.abs(slot.offsetSec - prev.offsetSec) < 0.5) return prev;
        return { ...prev, offsetSec: slot.offsetSec, at: Date.now() };
      }
      return { index: slot.index, offsetSec: slot.offsetSec, at: Date.now() };
    });
  }, [clockMode, ads, elapsedSec]);

  // Modo `spot`: la rotación avanza aunque el feed principal se atasque. Cada
  // spot dura lo que declara su pauta; al agotarse pasa al siguiente.
  useEffect(() => {
    if (clockMode !== 'spot') return;
    const id = window.setInterval(() => {
      setClock((prev) => {
        if (!prev) return prev;
        const now = Date.now();
        const list = adsRef.current;
        let index = prev.index;
        let offset = prev.offsetSec + (now - prev.at) / 1000;
        while (index < list.length - 1 && offset >= spotDuration(list[index])) {
          offset -= spotDuration(list[index]);
          index += 1;
        }
        if (index === prev.index && Math.abs(offset - prev.offsetSec) < 0.05) return prev;
        return { index, offsetSec: offset, at: now };
      });
    }, 400);
    return () => window.clearInterval(id);
  }, [clockMode, adsKey]);

  const skipRef = useRef<() => void>(() => {});
  skipRef.current = () => {
    const list = adsRef.current;
    if (list.length === 0) return;
    setClock((prev) => {
      const index = Math.min(list.length - 1, (prev?.index ?? -1) + 1);
      if (prev && index === prev.index) return prev;
      return { index, offsetSec: 0, at: Date.now() };
    });
    pushDebug('salto al siguiente spot');
  };

  // Índice válido incluso si la lista se acorta entre sondeos.
  const safeIndex =
    clock && ads.length > 0 ? Math.max(0, Math.min(ads.length - 1, clock.index)) : -1;
  const ad = safeIndex >= 0 ? ads[safeIndex] : null;
  const slot: AdSlot | null = ad && clock ? { index: safeIndex, offsetSec: clock.offsetSec } : null;

  const prefixSec = ad
    ? ads.slice(0, safeIndex).reduce((sum, spot) => sum + spotDuration(spot), 0)
    : 0;
  const adsTotalSec = ads.reduce((sum, spot) => sum + spotDuration(spot), 0);
  const displayedRemainingSec =
    clockMode === 'spot' ? Math.max(0, adsTotalSec - prefixSec - (slot?.offsetSec ?? 0)) : remainingSec;

  useEffect(() => {
    onActiveChange?.(Boolean(ad));
  }, [ad, onActiveChange]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !ad) return;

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

    destroy();
    retryRef.current = 0;
    loadedSpotRef.current = `${safeIndex}:${ad.spotId}`;
    try {
      video.volume = Math.max(0, Math.min(1, Number(programVolumeRef.current) || 0));
    } catch {
      // iOS Safari: volumen de solo lectura.
    }
    video.muted = Boolean(programMutedRef.current) || mutedRef.current;
    // El creativo puede tardar en cargar: al tener metadata buscamos el offset
    // real del reloj del feed, no el que había cuando arrancó la carga.
    const seekToClockNow = () => {
      const list = adsRef.current;
      const nowSlot = locateAd(list, elapsedRef.current);
      const offset =
        nowSlot && nowSlot.index === safeIndex ? nowSlot.offsetSec : slot?.offsetSec ?? 0;
      try {
        video.currentTime = Math.max(0, (ad.inSec ?? 0) + offset);
      } catch {
        // ignore
      }
    };
    const push = (message: string) => pushDebugRef.current(`${ad.title}: ${message}`);
    const onWaiting = () => push('video waiting');
    const onStalled = () => push('video stalled');
    const onVideoError = () => push(`video error ${video.error?.code ?? ''}`);
    const onPlaying = () => push('video playing');

    video.addEventListener('waiting', onWaiting);
    video.addEventListener('stalled', onStalled);
    video.addEventListener('error', onVideoError);
    video.addEventListener('playing', onPlaying);

    const cleanup = () => {
      video.removeEventListener('waiting', onWaiting);
      video.removeEventListener('stalled', onStalled);
      video.removeEventListener('error', onVideoError);
      video.removeEventListener('playing', onPlaying);
      destroy();
    };

    // Chrome puede rechazar el play con sonido (p. ej. pestaña en segundo
    // plano). En ese caso se arranca en silencio y se pide activar el sonido.
    const safePlay = () => {
      void video.play().catch((err: unknown) => {
        const name = (err as DOMException | undefined)?.name;
        if (name === 'NotAllowedError') {
          video.muted = true;
          setMuted(true);
          void video.play().catch(() => {});
        }
        setNeedsSound(true);
      });
    };

    if (ad.kind === 'vast' && ad.vastTagUrl) {
      const controller = new AbortController();
      let cancelled = false;
      void resolveVastMedia(ad.vastTagUrl, controller.signal)
        .then((media) => {
          if (cancelled || !media) return;
          video.src = media;
          const onMeta = () => {
            seekToClockNow();
            safePlay();
          };
          video.addEventListener('loadedmetadata', onMeta, { once: true });
          safePlay();
        })
        .catch(() => {});
      return () => {
        cancelled = true;
        controller.abort();
        cleanup();
      };
    }

    if (isHls(ad.mediaUrl) && Hls.isSupported()) {
      const hls = new Hls({ enableWorker: true, lowLatencyMode: false, maxBufferLength: 20 });
      hlsRef.current = hls;
      hls.loadSource(ad.mediaUrl);
      hls.attachMedia(video);
      const seekAndPlay = () => {
        seekToClockNow();
        safePlay();
      };
      video.addEventListener('loadedmetadata', seekAndPlay, { once: true });
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        push('manifest ok');
        safePlay();
      });
      hls.on(Hls.Events.ERROR, (_event, data) => {
        push(`HLS ${data.fatal ? 'fatal' : 'warn'} ${data.type}/${data.details}`);
        if (!data.fatal) return;
        if (recoveryRef.current === 'retry') {
          if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            try {
              hls.recoverMediaError();
              push('recoverMediaError');
              return;
            } catch {
              // cae al reintento de red
            }
          }
          if (retryRef.current < 2) {
            retryRef.current += 1;
            push(`startLoad reintento ${retryRef.current}`);
            try {
              hls.startLoad();
              return;
            } catch {
              // sin recuperación posible
            }
          }
        }
        if (recoveryRef.current === 'skip') {
          skipRef.current();
        }
        // `none`: comportamiento histórico, no se toca el creativo.
      });
    } else {
      video.src = ad.mediaUrl;
      const onMeta = () => {
        seekToClockNow();
        safePlay();
      };
      video.addEventListener('loadedmetadata', onMeta, { once: true });
      safePlay();
    }

    return cleanup;
    // Se recarga al cambiar de creativo o de ocurrencia (un spot repetido en la
    // misma tanda), no en cada tick del reloj.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [safeIndex, ad?.spotId, ad?.mediaUrl, ad?.kind, ad?.vastTagUrl]);

  // Precarga el manifiesto y los primeros segmentos del siguiente creativo
  // para que al cambiar de spot arranque sin retraso (y no pierda sus primeros
  // segundos por carga).
  const prefetchedMediaRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const next = ads[safeIndex + 1];
    if (!next || next.kind === 'vast' || !next.mediaUrl) return;
    const key = next.mediaUrl;
    if (prefetchedMediaRef.current.has(key)) return;
    prefetchedMediaRef.current.add(key);
    void (async () => {
      try {
        const res = await fetch(next.mediaUrl, { cache: 'force-cache' });
        if (!res.ok) return;
        if (!isHls(next.mediaUrl)) {
          await res.arrayBuffer().catch(() => {});
          return;
        }
        const text = await res.text();
        const urls = text
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line && !line.startsWith('#'))
          .slice(0, 4)
          .map((line) => new URL(line, window.location.href).toString());
        await Promise.all(
          urls.map((url) =>
            fetch(url, { cache: 'force-cache' })
              .then((r) => r.arrayBuffer())
              .catch(() => {})
          )
        );
      } catch {
        // La precarga es best-effort; el spot se cargará normalmente.
      }
    })();
  }, [safeIndex, ads]);

  // Mantiene el volumen del anuncio igual al volumen del programa y respeta
  // el silencio del espectador.
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    try {
      video.volume = Math.max(0, Math.min(1, Number(programVolume) || 0));
    } catch {
      // iOS Safari: volumen de solo lectura.
    }
    video.muted = Boolean(programMuted) || muted;
  }, [programVolume, programMuted, muted, ad?.spotId]);

  // En modo feed, si el creativo se atrasa por carga/buffer, se reajusta al
  // offset real de la pausa para que termine completo y la línea amarilla
  // llegue al final en vez de cortarse antes.
  useEffect(() => {
    if (clockMode !== 'feed' || !ad || !slot) return;
    const id = window.setInterval(() => {
      const video = videoRef.current;
      if (!video || video.readyState < 2 || video.seeking || video.ended || video.paused) return;
      const list = adsRef.current;
      const nowSlot = locateAd(list, elapsedRef.current);
      if (!nowSlot || nowSlot.index !== safeIndex) return;
      const target = Math.max(0, (ad.inSec ?? 0) + nowSlot.offsetSec);
      if (Math.abs(video.currentTime - target) > 0.6) {
        try {
          video.currentTime = target;
        } catch {
          // ignore
        }
      }
    }, 250);
    return () => window.clearInterval(id);
  }, [clockMode, ad?.spotId, ad?.mediaUrl, ad?.inSec, safeIndex]);

  // Watchdog: si el video deja de avanzar estando al aire, se recarga el
  // creativo. Con recuperación `skip`, además pasa al siguiente spot.
  useEffect(() => {
    if (!stallWatchdogSec || stallWatchdogSec <= 0 || !ad?.spotId) return;
    let lastTime = -1;
    let lastChangeAt = Date.now();
    const id = window.setInterval(() => {
      const video = videoRef.current;
      if (!video || video.paused || video.ended) return;
      const now = Date.now();
      if (Math.abs(video.currentTime - lastTime) > 0.05) {
        lastTime = video.currentTime;
        lastChangeAt = now;
        return;
      }
      if (now - lastChangeAt < stallWatchdogSec * 1000) return;
      lastChangeAt = now;
      pushDebugRef.current(`watchdog ${stallWatchdogSec}s · ${ad.title}`);
      try {
        if (hlsRef.current) {
          hlsRef.current.startLoad();
        } else {
          // MP4/progresivo: `load()` reinicia a 0; se vuelve al punto exacto.
          const resumeAt = video.currentTime;
          const resume = () => {
            try {
              video.currentTime = resumeAt;
            } catch {
              // ignore
            }
            void video.play().catch(() => {});
          };
          video.addEventListener('loadedmetadata', resume, { once: true });
          video.load();
        }
        void video.play().catch(() => {});
      } catch {
        // ignore
      }
      if (recoveryRef.current === 'skip') skipRef.current();
    }, 1000);
    return () => window.clearInterval(id);
  }, [ad?.spotId, stallWatchdogSec]);

  // La posición exacta la marca el reloj de la pausa: si el player entra tarde,
  // el spot arranca por el segundo que toca, no desde el principio.
  useEffect(() => {
    if (!slot || !ad) return;
    const key = `${ad.decisionId || ''}:${slot.index}:${ad.spotId}:start`;
    if (sentRef.current.has(key)) return;
    sentRef.current.add(key);
    void fetch('/api/ads/impression', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      keepalive: true,
      body: JSON.stringify({
        decisionId: ad.decisionId,
        spotId: ad.spotId,
        // La ocurrencia distingue dos pases del mismo creativo en una tanda;
        // sin ella el servidor tomaba el segundo como duplicado.
        occurrence: slot.index,
        campaignId: ad.campaignId,
        eventType: 'start',
        playedSec: 0,
        playerUrl: window.location.origin,
      }),
    }).catch(() => {});
  }, [ad?.decisionId, ad?.spotId, slot?.index]);

  const onEnded = () => {
    if (!ad) return;
    // El evento puede llegar del creativo anterior justo cuando el reloj ya
    // cambió de spot; en ese caso no debe saltarse otro.
    if (loadedSpotRef.current !== `${safeIndex}:${ad.spotId}`) return;
    void fetch('/api/ads/impression', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      keepalive: true,
      body: JSON.stringify({
        decisionId: ad.decisionId,
        spotId: ad.spotId,
        occurrence: safeIndex,
        campaignId: ad.campaignId,
        eventType: 'complete',
        playedSec: ad.durationSec,
        playerUrl: window.location.origin,
      }),
    }).catch(() => {});
    // En modo `feed` el índice lo manda el reloj del feed: si el video termina
    // unas décimas antes, se espera el corte exacto sin adelantar el siguiente
    // spot (eso desincronizaba la barra y recortaba el último comercial).
    if (clockMode !== 'feed') skipRef.current();
  };

  // Recupera el sonido cuando la pestaña vuelve al frente o el usuario toca.
  useEffect(() => {
    if (!needsSound) return;
    const activate = () => {
      const video = videoRef.current;
      if (!video) return;
      video.muted = false;
      setMuted(false);
      void video
        .play()
        .then(() => setNeedsSound(false))
        .catch(() => {});
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') activate();
    };
    window.addEventListener('pointerdown', activate);
    window.addEventListener('keydown', activate);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('pointerdown', activate);
      window.removeEventListener('keydown', activate);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [needsSound]);

  if (!ad || !slot) return null;

  const toggleSound = () => {
    const video = videoRef.current;
    if (!video) return;
    const next = !muted;
    video.muted = next;
    setMuted(next);
    if (!next) {
      setNeedsSound(false);
      void video.play().catch(() => {
        video.muted = true;
        setMuted(true);
        setNeedsSound(true);
      });
    }
  };

  return (
    <div className="absolute inset-0 z-20 overflow-hidden bg-black">
      <video
        ref={videoRef}
        className="h-full w-full object-contain"
        autoPlay
        playsInline
        onEnded={onEnded}
      />

      {(showBadge || showDuration || showTitle || debugEnabled) && (
        <div className="pointer-events-none absolute left-3 top-3 flex items-center gap-2">
          {showBadge && (
            <span className="rounded bg-amber-400 px-2 py-0.5 font-mono text-[10px] font-bold tracking-[0.18em] text-amber-950">
              ANUNCIO
            </span>
          )}
          {showDuration && (
            <span className="rounded border border-white/20 bg-black/50 px-2 py-0.5 font-mono text-[10px] text-white/80">
              {Math.max(0, Math.ceil(displayedRemainingSec))}s
            </span>
          )}
          {showTitle && (
            <span className="max-w-[50vw] truncate rounded border border-white/10 bg-black/50 px-2 py-0.5 text-[11px] text-white/70">
              {ad.title}
            </span>
          )}
          {debugEnabled && (
            <span className="rounded border border-emerald-400/40 bg-emerald-950/70 px-2 py-0.5 font-mono text-[10px] text-emerald-200">
              {clockMode === 'spot' ? 'RELOJ PROPIO' : 'RELOJ FEED'} · {recovery}
            </span>
          )}
        </div>
      )}

      {needsSound && (
        <button
          type="button"
          onClick={toggleSound}
          className="absolute inset-0 z-30 flex items-center justify-center bg-black/45"
          title="Activar el sonido del anuncio"
        >
          <span className="rounded-full bg-emerald-400 px-6 py-3 text-sm font-bold text-emerald-950 shadow-lg">
            🔊 Activar sonido
          </span>
        </button>
      )}

      <div className="absolute right-3 top-3 flex items-center gap-2">
        {needsSound && (
          <button
            type="button"
            onClick={toggleSound}
            className="rounded bg-emerald-400 px-2.5 py-1 text-[11px] font-bold text-emerald-950"
          >
            Activar sonido
          </button>
        )}
        <button
          type="button"
          onClick={toggleSound}
          className="rounded border border-white/20 bg-black/50 p-1.5 text-white/80 hover:bg-black/70"
          title={muted ? 'Activar sonido' : 'Silenciar anuncio'}
        >
          {muted ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
        </button>
      </div>

      {debugEnabled && (
        <div className="absolute left-3 top-12 z-30 max-w-[70%] rounded border border-emerald-500/40 bg-black/85 p-2 font-mono text-[9px] leading-tight text-emerald-300">
          <div className="mb-1 font-bold text-emerald-200">
            AD DEBUG · spot {safeIndex + 1}/{ads.length} · t={slot.offsetSec.toFixed(1)}s ·
            watchdog {stallWatchdogSec > 0 ? `${stallWatchdogSec}s` : 'off'}
          </div>
          {debugLines.length === 0 ? (
            <div>sin eventos todavía</div>
          ) : (
            debugLines.map((line, i) => <div key={i}>{line}</div>)
          )}
        </div>
      )}

      {showList && (
        <div className="pointer-events-none absolute bottom-10 left-3 z-20 max-h-[46vh] w-[min(78vw,340px)] overflow-y-auto rounded border border-white/10 bg-black/65 p-2">
          <div className="mb-1 font-mono text-[9px] uppercase tracking-[0.18em] text-white/40">
            Tanda · {ads.length} {ads.length === 1 ? 'ítem' : 'ítems'}
          </div>
          <ol className="space-y-0.5">
            {ads.map((spot, index) => {
              const active = index === safeIndex;
              const done = index < safeIndex;
              return (
                <li
                  key={`${spot.spotId}:${index}`}
                  className={[
                    'flex items-baseline gap-2 font-mono text-[10px] leading-tight',
                    active
                      ? 'text-amber-300'
                      : done
                        ? 'text-white/30 line-through decoration-white/20'
                        : 'text-white/65',
                  ].join(' ')}
                >
                  <span className="w-3 shrink-0 text-right opacity-60">{index + 1}</span>
                  <span className={`min-w-0 flex-1 truncate ${active ? 'font-bold' : ''}`}>
                    {spot.title}
                  </span>
                  <span className="shrink-0 opacity-60">{Math.round(spotDuration(spot))}s</span>
                </li>
              );
            })}
          </ol>
        </div>
      )}

      {(showProgress || showIndex) && (
        <div className="absolute inset-x-0 bottom-0 flex items-center gap-2 bg-gradient-to-t from-black/85 to-transparent px-3 pb-2 pt-6">
          {showProgress && (
            <div className="h-1 flex-1 overflow-hidden rounded-full bg-white/20">
              <div
                className="h-full bg-amber-400 transition-[width] duration-100"
                style={{
                  width: `${Math.min(
                    100,
                    progressMode === 'per_break'
                      ? ((clockMode === 'spot' ? prefixSec + slot.offsetSec : elapsedSec) /
                          Math.max(0.04, adsTotalSec)) *
                        100
                      : (slot.offsetSec / spotDuration(ad)) * 100
                  )}%`,
                }}
              />
            </div>
          )}
          {showIndex && (
            <span
              className={`font-mono text-[10px] text-white/60 ${
                showProgress ? '' : 'ml-auto'
              }`}
            >
              {safeIndex + 1}/{ads.length}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
