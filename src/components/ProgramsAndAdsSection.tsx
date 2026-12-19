import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleHelp,
  Copy,
  Download,
  Lock,
  Magnet,
  Minus,
  Plus,
  Power,
  Radio,
  RefreshCw,
  Save,
  Scissors,
  Search,
  Trash2,
  Tv,
  Zap,
} from 'lucide-react';
import Hls from 'hls.js';
import type {
  AdAvailTemplate,
  AdPod,
  AdPodItem,
  AdPoolSyncStatus,
  ContentRating,
  CueNode,
  ExternalAdConnectorConfig,
  ExternalAdDecisionResult,
  HiddenRange,
  LabWorkspaceState,
  ProgramContainer,
  ProgramSlotItem,
  ScteTriggerRule,
  VirtualSegment,
} from '../types/playout';
import { computeEditedClipStats, formatDuration } from '../utils/formatters';
import { expandProgram } from '../utils/programExpansion';
import { isAdBreakNode } from '../utils/cueNodes';
import { FADE_OPTIONS_MS, normalizeFadeMs } from '../utils/transitions';
import { getChannelClockParts } from '../utils/channelClock';
import { programGridUsages } from '../utils/gridUsage';
import { useServerDraft } from '../utils/useServerDraft';
import { mergeCategoryCatalog } from '../utils/categories';
import { CategorySelect } from './CategorySelect';
import {
  findClipStretchLimit,
  findProgramSegmentOverlaps,
} from '../utils/segments';
import type {
  ExpandedGroup,
  ExpandedProgram,
  ExpansionContext,
  ProgramIssue,
} from '../utils/programExpansion';
import {
  buildWorkspaceReconciliation,
  findBoundaryNodeSuggestions,
  pruneProgramNodeStates,
} from '../utils/programReconciliation';
import type { BoundaryNodeSuggestion } from '../utils/programReconciliation';
import { BroadcastThumbnail } from './BroadcastThumbnail';
import { playoutApi } from '../api/playoutClient';
import { ProgramMonitorModal } from './ProgramMonitorModal';
import {
  ProgramMonitorPlayer,
  ProgramPlaylistList,
  useProgramMonitor,
} from './ProgramMonitorPlayer';

interface ProgramsAndAdsSectionProps {
  state: LabWorkspaceState;
  subTab: 'pods' | 'programs' | 'campaigns';
  onChangeSubTab: (tab: 'pods' | 'programs' | 'campaigns') => void;
  onGoNextStep: () => void;
  onSaveProgram: (
    program: ProgramContainer,
    options?: { silent?: boolean }
  ) => Promise<void>;
  onDeleteProgram: (programId: string) => Promise<boolean>;
  onSaveCues: (
    assetId: string,
    segments: VirtualSegment[],
    nodes: CueNode[],
    hiddenRanges?: HiddenRange[]
  ) => Promise<void>;
  onCompile: () => Promise<void>;
  onSaveAvail: (avail: AdAvailTemplate) => Promise<void>;
  onSaveAdConnector: (payload: {
    adConnector?: ExternalAdConnectorConfig;
    scteTriggers?: ScteTriggerRule[];
  }) => Promise<void>;
  onTestAdDecision: (payload: {
    availId?: string;
    connector?: Partial<ExternalAdConnectorConfig>;
  }) => Promise<ExternalAdDecisionResult>;
  onDownloadAdBundle: () => Promise<void>;
  onServeAdTest: (podId: string) => Promise<void>;
  busy: boolean;
}

const RATINGS: ContentRating[] = ['ATP', '+13', '+16', '+18', 'TV-G', 'TV-PG', 'TV-14'];

// El navegador no puede pedir el HLS de la videoteca (:9000) desde otro origen:
// se reescribe a la ruta proxy de PUIG /api/vod-hls/<slug>/<archivo>.
function toPlayableSrc(raw?: string): string {
  if (!raw) return '';
  if (raw.startsWith('/')) return raw;
  try {
    const u = new URL(raw);
    if (u.port === '9000') {
      const parts = u.pathname.split('/').filter(Boolean);
      return `/api/vod-hls/${encodeURIComponent(parts[0])}/index.m3u8`;
    }
    if (u.origin === window.location.origin) return u.pathname + u.search;
    return raw;
  } catch {
    return raw;
  }
}

function computeEditedSpanDuration(inSec: number, outSec: number, hiddenRanges?: HiddenRange[]): number {
  const rawDur = Math.max(1, outSec - inSec);
  if (!hiddenRanges || hiddenRanges.length === 0) return rawDur;
  const merged: Array<{ startSec: number; endSec: number }> = [];
  const sorted = [...hiddenRanges]
    .map((h) => ({ startSec: Math.round(h.startSec), endSec: Math.round(h.endSec) }))
    .filter((h) => h.endSec > h.startSec)
    .sort((a, b) => a.startSec - b.startSec);
  for (const r of sorted) {
    const last = merged[merged.length - 1];
    if (!last || r.startSec > last.endSec) merged.push({ ...r });
    else last.endSec = Math.max(last.endSec, r.endSec);
  }
  let omitted = 0;
  for (const h of merged) {
    const overlapStart = Math.max(inSec, h.startSec);
    const overlapEnd = Math.min(outSec, h.endSec);
    if (overlapEnd > overlapStart) omitted += overlapEnd - overlapStart;
  }
  return Math.max(1, rawDur - omitted);
}

function ceilToFiveMin(totalSec: number): number {
  return Math.max(5, Math.ceil(Math.max(1, totalSec) / 300) * 5);
}

function findOutSecForEditedDuration(
  inSec: number,
  maxOutSec: number,
  targetEditedDur: number,
  hiddenRanges?: HiddenRange[]
): number {
  if (!hiddenRanges || hiddenRanges.length === 0) {
    return Math.min(maxOutSec, inSec + targetEditedDur);
  }
  const merged: Array<{ startSec: number; endSec: number }> = [];
  const sorted = [...hiddenRanges]
    .map((h) => ({ startSec: Math.round(h.startSec), endSec: Math.round(h.endSec) }))
    .filter((h) => h.endSec > h.startSec)
    .sort((a, b) => a.startSec - b.startSec);
  for (const r of sorted) {
    const last = merged[merged.length - 1];
    if (!last || r.startSec > last.endSec) merged.push({ ...r });
    else last.endSec = Math.max(last.endSec, r.endSec);
  }
  let remaining = Math.max(1, targetEditedDur);
  let cursor = inSec;
  for (const h of merged) {
    if (h.endSec <= cursor) continue;
    if (h.startSec >= maxOutSec) break;
    if (h.startSec > cursor) {
      const visible = Math.min(maxOutSec, h.startSec) - cursor;
      if (remaining <= visible) return cursor + remaining;
      remaining -= visible;
    }
    cursor = Math.max(cursor, Math.min(maxOutSec, h.endSec));
  }
  return Math.min(maxOutSec, cursor + remaining);
}

/**
 * Builder-side expansion.
 * - `base` expands only the manual items (used for container sizing/trimming).
 * - `display` also includes the saved auto-generated end slate so the operator
 *   sees the exact totals the server/compiler will air (and node on/off changes
 *   the total by the real node duration). A brand-new draft has no auto slate,
 *   so its remaining space is shown as `fillerSec`.
 */
function buildExpansionPair(
  program: ProgramContainer,
  ctx: ExpansionContext
): { base: ExpandedProgram; display: ExpandedProgram } {
  const normalized: ProgramContainer = {
    ...program,
    targetSec: program.targetMinutes * 60,
  };
  const manualItems = (program.items ?? []).filter((item) => !item.autoGenerated);
  const autoItems = (program.items ?? []).filter((item) => item.autoGenerated);
  const base = expandProgram({ ...normalized, items: manualItems }, ctx);
  const display =
    autoItems.length > 0
      ? expandProgram({ ...normalized, items: [...manualItems, ...autoItems] }, ctx)
      : base;
  return { base, display };
}

/** Persist duration fields derived from the same expansion the operator sees. */
function buildProgramSavePayload(program: ProgramContainer, ctx: ExpansionContext): ProgramContainer {
  const pruned = pruneProgramNodeStates(program, ctx.cues);
  const { base, display } = buildExpansionPair(pruned, ctx);
  return {
    ...pruned,
    targetSec: display.targetSec,
    contentDurationSec: Math.round(base.contentSec + base.nodesSec),
    fillerDurationSec: Math.round(base.fillerSec),
    overflowSec: Math.round(base.overflowSec),
  };
}

/** Group state is derived from its blocks so missing-pod slates still read as warnings. */
function resolveExpandedGroupState(group: ExpandedGroup): ExpandedGroup['state'] {
  const states = new Set(group.blocks.map((block) => block.state));
  if (states.has('missing_pod')) return 'missing_pod';
  if (states.has('disabled')) return 'disabled';
  if (states.has('inside_hidden')) return 'inside_hidden';
  if (states.has('on_boundary')) return 'on_boundary';
  if (states.has('out_of_range')) return 'out_of_range';
  if (states.has('missing_asset') && group.durationSec <= 0) return 'missing_asset';
  return 'active';
}

export const ProgramsAndAdsSection: React.FC<ProgramsAndAdsSectionProps> = ({
  state,
  subTab,
  onChangeSubTab,
  onGoNextStep,
  onSaveProgram,
  onDeleteProgram,
  onSaveCues,
  onCompile,
  onSaveAvail,
  onSaveAdConnector,
  onTestAdDecision,
  onDownloadAdBundle,
  onServeAdTest,
  busy,
}) => {
  // === AD POD BUILDER (Screen 03) ===
  const [selectedPodId, setSelectedPodId] = useState<string>(state.ad.pods[0]?.id ?? '');
  const activePod = useMemo(
    () => state.ad.pods.find((p) => p.id === selectedPodId) ?? state.ad.pods[0],
    [state.ad.pods, selectedPodId]
  );

  // === ORDEN EN EL MÓDULO DE PUBLICIDAD ===
  // Se consulta el pool externo para mostrar en qué posición está cada clip.
  // No bloquea el editor: si el módulo está apagado, la tarjeta lo dice.
  const [poolSync, setPoolSync] = useState<AdPoolSyncStatus | null>(null);
  const [poolSyncBusy, setPoolSyncBusy] = useState(false);
  const refreshPoolSync = async () => {
    try {
      setPoolSync(await playoutApi.getPoolSync());
    } catch {
      setPoolSync(null);
    }
  };
  const pushPoolOrder = async () => {
    setPoolSyncBusy(true);
    try {
      setPoolSync(await playoutApi.pushPoolOrder());
    } catch {
      await refreshPoolSync();
    } finally {
      setPoolSyncBusy(false);
    }
  };
  // Firma del orden programado: al guardar el pod o recompilar cambia y se
  // vuelve a leer el módulo. Un re-render normal no dispara la consulta.
  const podOrderSignature = useMemo(
    () =>
      state.avails
        .map(
          (a) =>
            `${a.id}:${a.items
              .filter((i) => i.autoFiller !== true)
              .map((i) => i.id)
              .join('>')}`
        )
        .join('|'),
    [state.avails]
  );
  useEffect(() => {
    let cancelled = false;
    // El guardado empuja el orden sin bloquear; se da un margen corto antes de
    // leer la posición que quedó en el módulo.
    const timer = window.setTimeout(async () => {
      try {
        const next = await playoutApi.getPoolSync();
        if (!cancelled) setPoolSync(next);
      } catch {
        if (!cancelled) setPoolSync(null);
      }
    }, 400);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [podOrderSignature]);
  const [draftPod, setDraftPod] = useState<AdPod>(() =>
    activePod
      ? { ...activePod, items: activePod.items.filter((i) => !i.autoFiller) }
      : {
          id: `pod-${Date.now()}`,
          name: 'Tanda Cultural 01m30s',
          targetDurationSec: 90,
          items: [],
          actualContentSec: 0,
          slatePaddingSec: 90,
          overflowSec: 0,
          fallbackAssetId: state.metadataConfig.autoFillerAssetId,
          exactLock: true,
          autoPadSlate: true,
          scte35: {
            enabled: true,
            spliceEventId: 4501,
            upid: 'MARG-POD-90',
            segmentationTypeId: '0x34',
            preRollSec: 2,
            autoReturn: true,
          },
          updatedAt: new Date().toISOString(),
        }
  );
  const [podLibSearch, setPodLibSearch] = useState('');
  // Próxima salida al aire de esta tanda, para avisar si se edita cuando ya no
  // hay tiempo de regenerar los segmentos (cada edición invalida el precalentado).
  const podAirInfo = useMemo(() => {
    const assetIds = new Set(
      (activePod?.items ?? []).filter((i) => !i.autoFiller).map((i) => i.assetId)
    );
    if (assetIds.size === 0) return null;
    const queue = state.schedule.queue;
    const now = new Date();
    const nowSec = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
    for (let i = 0; i < queue.length; i++) {
      const q = queue[i];
      if (q.scte35?.signal !== 'CUE-OUT') continue;
      const blockIds = new Set<string>([q.assetId]);
      let blockEnd = q.endSecOfDay;
      for (let k = i + 1; k < queue.length && k <= i + 200; k++) {
        blockIds.add(queue[k].assetId);
        blockEnd = queue[k].endSecOfDay;
        if (queue[k].scte35?.signal === 'CUE-IN') break;
      }
      const samePod = [...assetIds].some((id) => blockIds.has(id));
      if (!samePod) continue;
      const leadSec = q.startSecOfDay - nowSec;
      if (leadSec < -1) continue;
      const blockDur = Math.max(0, blockEnd - q.startSecOfDay);
      // Conservador: un segmento de 4 s transcodificado tarda ~2,6 s en este
      // equipo y el precalentado solo tiene un carril.
      const estSegments = Math.ceil(blockDur / 4);
      const estWarmSec = Math.round(estSegments * 2.6);
      return { leadSec, blockDur, estSegments, estWarmSec };
    }
    return null;
  }, [activePod?.id, activePod?.items, state.schedule.queue]);
  const podAirWarning =
    podAirInfo !== null && podAirInfo.leadSec < Math.max(900, podAirInfo.estWarmSec + 120);
  // Clip seleccionado en la playlist de la tanda: es el que se edita (anillo,
  // tijeras, panel derecho). No es el que muestra el monitor: ese es siempre el
  // que queda debajo de la aguja.
  const [selectedPodItemId, setSelectedPodItemId] = useState<string | null>(null);
  const [cacheBusy, setCacheBusy] = useState(false);
  const [cacheNotice, setCacheNotice] = useState<string | null>(null);
  // Posición de cada clip en la mesa de trabajo (segundos desde el inicio).
  // Los clips se pueden mover y dejar huecos; al guardar solo entran los 5 min.
  const [podPositions, setPodPositions] = useState<Record<string, number>>({});
  const podDragRef = useRef<{ id: string; startX: number; startPos: number; trackWidth: number } | null>(null);
  // Pestaña izquierda del paso 3: lista de tandas creadas o editor de la tanda.
  const [podLeftTab, setPodLeftTab] = useState<'tandas' | 'editor'>('tandas');
  // Reproductor de la tanda: la aguja de la timeline es su barra de progreso.
  const podVideoRef = useRef<HTMLVideoElement | null>(null);
  const podPendingSeekRef = useRef<number | null>(null);
  const podAutoPlayRef = useRef(false);
  const [podPlayheadSec, setPodPlayheadSec] = useState(0);
  const [podPlaying, setPodPlaying] = useState(false);
  // Audio del monitor: antes estaba forzado a silencio y no se podía revisar
  // el sonido de los spots recortados.
  const [podMuted, setPodMuted] = useState(false);
  const [podVolume, setPodVolume] = useState(0.8);
  // Arranca el video; si el navegador bloquea el autoplay con sonido, se
  // reintenta silenciado para no romper la reproducción.
  const playPodVideo = (vid: HTMLVideoElement) => {
    vid.play().catch(() => {
      vid.muted = true;
      setPodMuted(true);
      vid.play().catch(() => {});
    });
  };
  const [podSeekInput, setPodSeekInput] = useState('');
  // Zoom horizontal de la timeline (1x = toda la tanda visible).
  const [podZoom, setPodZoom] = useState(1);
  // Imán: pega al borde de otro clip o a la aguja al mover/recortar.
  const [podSnap, setPodSnap] = useState(true);
  const [podLibFilter, setPodLibFilter] = useState<'ads_promos' | 'bumpers' | 'all'>('ads_promos');
  // Aviso al añadir un clip: si no cabe entero, se añade recortado a lo que resta.
  const [podAddNotice, setPodAddNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!activePod) return;
    setDraftPod({
      ...activePod,
      exactLock: activePod.exactLock ?? true,
      autoPadSlate: activePod.autoPadSlate ?? true,
      items: activePod.items.filter((i) => !i.autoFiller),
    });
    // Al elegir una tanda se selecciona su primer clip: el play queda activo
    // sin tener que hacer clic en la playlist.
    setSelectedPodItemId(activePod.items.find((i) => !i.autoFiller)?.id ?? null);
    setPodPlayheadSec(0);
    setPodAddNotice(null);
  }, [activePod?.id]);

  const podMath = useMemo(() => {
    const actualSec = draftPod.items.reduce((sum, i) => sum + i.durationSec, 0);
    const slateSec = Math.max(0, draftPod.targetDurationSec - actualSec);
    const overflowSec = Math.max(0, actualSec - draftPod.targetDurationSec);
    return { actualSec, slateSec, overflowSec };
  }, [draftPod]);

  const selectedPodItem = draftPod.items.find((i) => i.id === selectedPodItemId) ?? null;
  // Ventana de trabajo: la tanda más un minuto extra para armar y comprobar si cabe.
  const podWorkspaceSec = Math.max(draftPod.targetDurationSec + 60, 60);
  const podFps = state.metadataConfig.targetFps ?? 30;
  // Todo el trabajo del editor se cuantiza a frames: un clip dura un número
  // entero de frames y su último frame termina justo en la frontera.
  const snapFrames = (sec: number) => Math.round(sec * podFps) / podFps;
  const framesOf = (sec: number) => Math.round(sec * podFps);
  const stepCls =
    'rounded-[3px] px-1.5 py-1 text-[10px] font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-[#1F293A] disabled:opacity-40';
  const podTimecode = (sec: number) => {
    // El frame total manda: el timecode se deriva de él para que ambos números
    // coincidan siempre (ej. frame 31 -> 00:00:01:01 a 30 fps).
    const total = Math.max(0, Math.round(sec * podFps));
    const f = total % podFps;
    const totalSec = Math.floor(total / podFps);
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const ss = totalSec % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')}:${String(f).padStart(2, '0')}`;
  };
  const podOrderedItems = [...draftPod.items].sort(
    (a, b) => (podPositions[a.id] ?? 0) - (podPositions[b.id] ?? 0)
  );
  // Rejilla de la timeline: línea fina cada 4 s (bucket) y marcada cada 30 s.
  const podGridBg = `repeating-linear-gradient(to right, rgba(148,163,184,0.55) 0 1px, transparent 1px ${
    (30 / podWorkspaceSec) * 100
  }%), repeating-linear-gradient(to right, rgba(148,163,184,0.3) 0 1px, transparent 1px ${
    (4 / podWorkspaceSec) * 100
  }%)`;
  // Encima de los clips se usa blanco con mezcla "difference": se invierte contra
  // el color del bloque, así se ve igual sobre clips claros y oscuros.
  const podGridOverlayBg = `repeating-linear-gradient(to right, rgba(255,255,255,0.9) 0 1px, transparent 1px ${
    (30 / podWorkspaceSec) * 100
  }%), repeating-linear-gradient(to right, rgba(255,255,255,0.45) 0 1px, transparent 1px ${
    (4 / podWorkspaceSec) * 100
  }%)`;
  const selectedPodIndex = podOrderedItems.findIndex((i) => i.id === selectedPodItemId);
  // Clip bajo la aguja (si no hay, la aguja está en un hueco: se ve negro).
  const podPlayheadItem =
    podOrderedItems.find((it) => {
      const p = podPositions[it.id] ?? 0;
      return podPlayheadSec >= p && podPlayheadSec < p + it.durationSec;
    }) ?? null;
  // El monitor enseña SIEMPRE el clip que hay bajo la aguja; la selección es
  // solo para editar. Así, pulsar un clip no mueve la línea roja ni cambia el
  // frame que se está viendo.
  const podMonitorItem = podPlayheadItem;
  const podMonitorAsset = podMonitorItem
    ? state.sources.find((a) => a.id === podMonitorItem.assetId)
    : undefined;
  const podMonitorStartSec = podMonitorItem ? (podPositions[podMonitorItem.id] ?? 0) : 0;
  const podMonitorInSec = podMonitorItem?.inSec ?? 0;
  const podMonitorDur = podMonitorItem?.durationSec ?? 0;

  // Pega un tiempo candidato a la aguja (si el imán está activo).
  const snapToPlayhead = (candidate: number, tolerance = 2): number =>
    podSnap && Math.abs(candidate - podPlayheadSec) < tolerance ? podPlayheadSec : candidate;
  const selectedPodInSec = selectedPodItem?.inSec ?? 0;
  const selectedPodContentDur = selectedPodItem?.durationSec ?? 0;
  // Las tijeras cortan por la aguja: solo tienen sentido si la aguja está
  // dentro del clip que se está editando (que ya no es el que muestra el
  // monitor necesariamente).
  const selectedPodPosSec = selectedPodItem ? (podPositions[selectedPodItem.id] ?? 0) : 0;
  const podTrimReady =
    !!selectedPodItem &&
    podPlayheadSec >= selectedPodPosSec &&
    podPlayheadSec <= selectedPodPosSec + selectedPodContentDur;
  const podAdvanceGuardRef = useRef(false);
  // Último segundo pedido dentro del medio; se aplica en cuanto haya metadata.
  const podWantedSrcTimeRef = useRef<number | null>(null);

  // Busca un punto del medio sin que los timeupdate intermedios muevan la aguja.
  const seekVideoTo = (time: number) => {
    const vid = podVideoRef.current;
    if (!vid) return;
    podWantedSrcTimeRef.current = time;
    podPendingSeekRef.current = time;
    if (vid.readyState >= 1) {
      try {
        vid.currentTime = time;
      } catch {
        podPendingSeekRef.current = null;
      }
    } else {
      // sin metadata todavía: lo aplica loadedmetadata con el valor pedido
      podPendingSeekRef.current = null;
    }
    window.setTimeout(() => {
      podPendingSeekRef.current = null;
    }, 800);
  };

  // El monitor sigue a la aguja: al moverla, saltar o recortar, el video se
  // coloca en el frame correspondiente del clip que hay debajo. Elegir otro
  // clip para editar no dispara nada: la aguja no se mueve.
  useEffect(() => {
    const vid = podVideoRef.current;
    if (!vid || !podMonitorItem) return;
    const srcTime = podMonitorInSec + Math.max(0, podPlayheadSec - podMonitorStartSec);
    const limit = Number.isFinite(vid.duration) ? vid.duration : Infinity;
    const target = Math.max(0, Math.min(limit, srcTime));
    // Reproduciendo manda el reloj del video (es él quien mueve la aguja);
    // corregir aquí en cada timeupdate solo produciría saltos.
    if (!vid.paused && Math.abs(vid.currentTime - target) < 0.35) return;
    // Si ya está en ese frame no se vuelve a pedir el mismo seek.
    if (vid.readyState >= 1 && Math.abs(vid.currentTime - target) < 1 / (podFps * 2)) return;
    seekVideoTo(target);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [podPlayheadSec, podMonitorItem?.id, podPositions, draftPod.items]);

  // Pasa al siguiente clip de la tanda (o para si era el último). Solo mueve
  // la aguja: el clip que se está editando no cambia.
  const advancePod = (autoPlay = true) => {
    if (podAdvanceGuardRef.current) return;
    podAdvanceGuardRef.current = true;
    window.setTimeout(() => {
      podAdvanceGuardRef.current = false;
    }, 1200);
    const idx = podOrderedItems.findIndex((i) => i.id === podPlayheadItem?.id);
    const next = podOrderedItems[idx + 1];
    if (!next) {
      // Fin de la tanda: la aguja se queda en el último frame del último clip
      // (no en el hueco que hay después) y el player se detiene.
      podAutoPlayRef.current = false;
      setPodPlaying(false);
      const vid = podVideoRef.current;
      if (vid && !vid.paused) vid.pause();
      if (podMonitorDur > 0) setPodPlayheadSec(podMonitorStartSec + podMonitorDur - 1 / podFps);
      return;
    }
    podAutoPlayRef.current = autoPlay;
    // Mientras carga el clip siguiente, el reloj del video viejo no debe tocar
    // la aguja.
    podPendingSeekRef.current = next.inSec ?? 0;
    setPodPlayheadSec(podPositions[next.id] ?? 0);
  };

  // Fuente del monitor de la tanda (mp4 directo o HLS del medio).
  useEffect(() => {
    const vid = podVideoRef.current;
    if (!vid) return undefined;
    const src = toPlayableSrc(podMonitorAsset?.mediaUrl || podMonitorAsset?.filePath);
    // Hueco bajo la aguja: se deja el último fotograma (el overlay "HUECO" tapa
    // el video) para no recargar el medio al volver a un clip.
    if (!src) return undefined;
    if (/\.m3u8(\?|$)/i.test(src) && Hls.isSupported()) {
      const hls = new Hls({ maxBufferLength: 20 });
      hls.loadSource(src);
      hls.attachMedia(vid);
      return () => hls.destroy();
    }
    vid.src = src;
    return undefined;
    // podLeftTab: el <video> solo existe en la pestaña Editor; al cambiar de
    // pestaña hay que volver a enganchar el HLS aunque el clip no cambie.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [podMonitorAsset?.id, podLeftTab]);

  // La aguja de la timeline y el video se mantienen sincronizados.
  useEffect(() => {
    const vid = podVideoRef.current;
    if (!vid) return undefined;
    const onTime = () => {
      // En pausa la aguja la manda el usuario (reglo, playlist, recortes): el
      // reloj del video solo manda mientras reproduce.
      if (vid.paused) return;
      // Mientras haya un seek pendiente el reloj del video no habla de la aguja.
      if (podPendingSeekRef.current !== null) return;
      // El video todavía puede ser el del clip anterior mientras carga este.
      if (vid.currentTime < podMonitorInSec - 0.5) return;
      setPodPlayheadSec(podMonitorStartSec + Math.max(0, vid.currentTime - podMonitorInSec));
      // El tramo recortado puede acabar antes que el medio: pasar al siguiente.
      if (
        !vid.paused &&
        podMonitorDur > 0 &&
        vid.currentTime >= podMonitorInSec + podMonitorDur - 0.05
      ) {
        advancePod();
      }
    };
    const onPlay = () => setPodPlaying(true);
    const onPause = () => setPodPlaying(false);
    const onLoaded = () => {
      if (podWantedSrcTimeRef.current !== null) {
        const wanted = podWantedSrcTimeRef.current;
        podWantedSrcTimeRef.current = null;
        vid.currentTime = Math.max(0, Math.min(Number.isFinite(vid.duration) ? vid.duration : wanted, wanted));
      }
      if (podAutoPlayRef.current) {
        podAutoPlayRef.current = false;
        playPodVideo(vid);
      }
    };
    // Al terminar un clip sigue con el siguiente: el play corre toda la tanda.
    const onEnded = () => advancePod();
    // Cuando el medio termina de saltar se libera el seek pendiente; la aguja no
    // se toca (en pausa manda el usuario, reproduciendo manda timeupdate).
    const onSeeked = () => {
      podPendingSeekRef.current = null;
      if (podAutoPlayRef.current) {
        podAutoPlayRef.current = false;
        playPodVideo(vid);
      }
    };
    vid.addEventListener('timeupdate', onTime);
    vid.addEventListener('play', onPlay);
    vid.addEventListener('pause', onPause);
    vid.addEventListener('loadedmetadata', onLoaded);
    vid.addEventListener('ended', onEnded);
    vid.addEventListener('seeked', onSeeked);
    return () => {
      vid.removeEventListener('timeupdate', onTime);
      vid.removeEventListener('play', onPlay);
      vid.removeEventListener('pause', onPause);
      vid.removeEventListener('loadedmetadata', onLoaded);
      vid.removeEventListener('ended', onEnded);
      vid.removeEventListener('seeked', onSeeked);
    };
  }, [podMonitorStartSec, podMonitorInSec, podMonitorDur, podMonitorItem?.id, draftPod.items, podLeftTab]);

  // Si se borra el clip seleccionado, se elige el primero que quede. Si el
  // usuario deselecciona a propósito (clic fuera de los clips), se respeta.
  useEffect(() => {
    if (!selectedPodItemId) return;
    if (draftPod.items.some((i) => i.id === selectedPodItemId)) return;
    setSelectedPodItemId(draftPod.items[0]?.id ?? null);
  }, [selectedPodItemId, draftPod.items]);

  // Coloca los clips en secuencia la primera vez; después conserva la posición
  // de cada uno (los huecos que abra el recorte o el arrastre se respetan).
  useEffect(() => {
    setPodPositions((prev) => {
      const next: Record<string, number> = {};
      let cursor = 0;
      for (const it of draftPod.items) {
        const p = prev[it.id];
        next[it.id] = p !== undefined ? p : cursor;
        cursor = next[it.id] + it.durationSec;
      }
      return next;
    });
  }, [draftPod.items]);

  const togglePodPlay = () => {
    const vid = podVideoRef.current;
    if (!vid) return;
    if (!vid.paused) {
      vid.pause();
      return;
    }
    // Si la aguja está en un hueco, el play arranca en el siguiente clip.
    if (!podMonitorItem) {
      const next = podOrderedItems.find((i) => (podPositions[i.id] ?? 0) >= podPlayheadSec);
      if (!next) return;
      podAutoPlayRef.current = true;
      setPodPlayheadSec(podPositions[next.id] ?? 0);
      return;
    }
    playPodVideo(vid);
  };

  // Mantiene el volumen del monitor al cambiar de clip o de pestaña.
  useEffect(() => {
    const vid = podVideoRef.current;
    if (!vid) return;
    vid.volume = podVolume;
    vid.muted = podMuted;
  }, [podVolume, podMuted, podMonitorItem?.id]);

  // Salta al inicio o al último frame del clip que hay bajo la aguja, sin
  // arrancar reproducción. Si la aguja está en un hueco, va al clip más
  // cercano en esa dirección.
  const jumpToClipEdge = (edge: 'start' | 'end') => {
    const vid = podVideoRef.current;
    if (vid) vid.pause();
    podAutoPlayRef.current = false;
    const atEdge = (item: (typeof podOrderedItems)[number]) => {
      const pos = podPositions[item.id] ?? 0;
      return edge === 'start' ? pos : pos + item.durationSec - 1 / podFps;
    };
    if (podMonitorItem) {
      setPodPlayheadSec(atEdge(podMonitorItem));
      return;
    }
    const target =
      edge === 'start'
        ? podOrderedItems.find((x) => (podPositions[x.id] ?? 0) >= podPlayheadSec)
        : [...podOrderedItems]
            .reverse()
            .find((x) => (podPositions[x.id] ?? 0) + x.durationSec <= podPlayheadSec);
    if (target) setPodPlayheadSec(atEdge(target));
  };

  // Avance/retroceso fino: frame, segundo o salto de 10 s dentro del clip que
  // hay bajo la aguja. Nunca arranca reproducción.
  const stepPod = (deltaSec: number) => {
    const vid = podVideoRef.current;
    if (!vid) return;
    vid.pause();
    const it = podMonitorItem;
    if (!it) {
      // En un hueco: el paso salta al clip más cercano en esa dirección.
      const target =
        deltaSec >= 0
          ? podOrderedItems.find((x) => (podPositions[x.id] ?? 0) >= podPlayheadSec)
          : [...podOrderedItems].reverse().find((x) => (podPositions[x.id] ?? 0) < podPlayheadSec);
      if (target) setPodPlayheadSec(podPositions[target.id] ?? 0);
      return;
    }
    const pos = podPositions[it.id] ?? 0;
    const slotEnd = pos + it.durationSec;
    const next = snapFrames(podPlayheadSec + deltaSec);
    // El clip ocupa [pos, pos+duración): al pasar el último frame, se entra al
    // siguiente clip (en pausa) en vez de mostrar los frames sobrantes del medio.
    if (deltaSec > 0 && next >= slotEnd - 0.001) {
      advancePod(false);
      return;
    }
    setPodPlayheadSec(Math.max(pos, Math.min(slotEnd - 1 / podFps, next)));
  };

  // Recorta el clip seleccionado hasta la aguja por el borde pedido: exacto
  // (cuantizado a frames) y sin tocar los demás clips.
  const trimClipToPlayhead = (edge: 'left' | 'right') => {
    const item = selectedPodItem;
    if (!item) return;
    const pos = podPositions[item.id] ?? 0;
    // Las tijeras cortan por la aguja: si la aguja no está dentro del clip
    // seleccionado no hay nada que recortar.
    if (podPlayheadSec < pos || podPlayheadSec > pos + item.durationSec) {
      setPodAddNotice('La aguja debe estar dentro del clip seleccionado para recortar con las tijeras.');
      return;
    }
    const rel = snapFrames(Math.max(0, Math.min(item.durationSec, podPlayheadSec - pos)));
    if (edge === 'left') {
      if (rel < 1 / podFps) return;
      const inSec = snapFrames((item.inSec ?? 0) + rel);
      const dur = snapFrames(Math.max(1 / podFps, item.durationSec - rel));
      setDraftPod((p) =>
        ({ ...p, items: p.items.map((i) => (i.id === item.id ? { ...i, inSec, durationSec: dur } : i)) })
      );
      setPodPositions((p) => ({ ...p, [item.id]: snapFrames(pos + rel) }));
      setPodPlayheadSec(snapFrames(pos + rel));
    } else {
      if (item.durationSec - rel < 1 / podFps) return;
      const dur = snapFrames(Math.max(1 / podFps, rel));
      setDraftPod((p) =>
        ({ ...p, items: p.items.map((i) => (i.id === item.id ? { ...i, durationSec: dur } : i)) })
      );
      setPodPlayheadSec(snapFrames(pos + dur));
    }
  };

  // Acepta "12", "1:05", "00:01:05" o timecode con frames "00:01:05:12".
  const parsePodTimecode = (raw: string): number | null => {
    const t = raw.trim();
    if (!t) return null;
    if (/^\d+(\.\d+)?$/.test(t)) return Number(t);
    const parts = t.split(':').map(Number);
    if (parts.some((p) => Number.isNaN(p))) return null;
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 4) return parts[0] * 3600 + parts[1] * 60 + parts[2] + parts[3] / podFps;
    return null;
  };

  const seekPodTo = (sec: number) => {
    const target = Math.max(0, Math.min(podWorkspaceSec, sec));
    // Un salto manual nunca debe arrancar reproducción.
    podAutoPlayRef.current = false;
    setPodPlayheadSec(target);
    // El monitor se coloca solo: el efecto de sincronización busca el clip que
    // queda bajo la aguja (o la deja en negro si es un hueco).
    const vid = podVideoRef.current;
    const hit = podOrderedItems.find((it) => {
      const p = podPositions[it.id] ?? 0;
      return target >= p && target < p + it.durationSec;
    });
    if (!hit && vid && !vid.paused) vid.pause();
  };

  // La aguja se agarra desde el nodo del reglo de números.
  const seekFromRulerEvent = (e: React.PointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    seekPodTo(frac * podWorkspaceSec);
  };

  // Reordena un clip en la playlist y compacta la cola desde el inicio.
  const moveClip = (id: string, dir: -1 | 1) => {
    const ordered = [...draftPod.items].sort(
      (a, b) => (podPositions[a.id] ?? 0) - (podPositions[b.id] ?? 0)
    );
    const idx = ordered.findIndex((i) => i.id === id);
    const j = idx + dir;
    if (idx < 0 || j < 0 || j >= ordered.length) return;
    const tmp = ordered[idx];
    ordered[idx] = ordered[j];
    ordered[j] = tmp;
    const pos: Record<string, number> = {};
    let cursor = 0;
    for (const it of ordered) {
      pos[it.id] = cursor;
      cursor += it.durationSec;
    }
    setPodPositions(pos);
    setDraftPod((p) => ({ ...p, items: ordered }));
  };

  // Cierra todos los huecos: los clips quedan consecutivos en orden de posición.
  const compactClips = () => {
    const ordered = [...draftPod.items].sort(
      (a, b) => (podPositions[a.id] ?? 0) - (podPositions[b.id] ?? 0)
    );
    const pos: Record<string, number> = {};
    let cursor = 0;
    for (const it of ordered) {
      pos[it.id] = cursor;
      cursor += it.durationSec;
    }
    setPodPositions(pos);
    setDraftPod((p) => ({ ...p, items: ordered }));
  };

  // Reparte la diferencia en frames para que la suma de la tanda sea exacta
  // (objetivo en frames = segundos × fps), respetando mínimo 1 frame por clip y
  // el máximo que permite cada medio.
  const fitPodToTargetFrames = () => {
    const targetFrames = Math.round(draftPod.targetDurationSec * podFps);
    const items = [...podOrderedItems];
    if (items.length === 0) return;
    const frames = items.map((i) => Math.round(i.durationSec * podFps));
    const maxFrames = items.map((i) => {
      const a = state.sources.find((x) => x.id === i.assetId);
      return Math.max(1, Math.floor(((a?.durationSec ?? 3600) - (i.inSec ?? 0)) * podFps));
    });
    let diff = targetFrames - frames.reduce((s, f) => s + f, 0);
    let guard = 0;
    while (diff !== 0 && guard < 100000) {
      let changed = false;
      for (let k = 0; k < frames.length && diff !== 0; k++) {
        if (diff > 0 && frames[k] < maxFrames[k]) {
          frames[k] += 1;
          diff -= 1;
          changed = true;
        } else if (diff < 0 && frames[k] > 1) {
          frames[k] -= 1;
          diff += 1;
          changed = true;
        }
      }
      if (!changed) break;
      guard++;
    }
    const byId = new Map(items.map((it, k) => [it.id, frames[k] / podFps]));
    setDraftPod((p) => ({
      ...p,
      items: p.items.map((i) => (byId.has(i.id) ? { ...i, durationSec: byId.get(i.id)! } : i)),
    }));
  };

  // Rellena con el slate negro los frames que faltan para el objetivo.
  const fillWithBlackSlate = () => {
    const missingFrames = Math.round(draftPod.targetDurationSec * podFps) - framesOf(podMath.actualSec);
    if (missingFrames < 1) return;
    const black = state.sources.find(
      (a) => a.kind === 'slate' && /negro|black/i.test(`${a.slug ?? ''} ${a.title ?? ''}`)
    );
    if (!black) return;
    setDraftPod((p) => ({
      ...p,
      items: [
        ...p.items,
        {
          id: `pi-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
          role: 'slate',
          assetId: black.id,
          title: black.title,
          durationSec: missingFrames / podFps,
        },
      ],
    }));
  };

  // Guarda en orden de posición y recortado al objetivo: lo que quede más allá
  // de los 5 min de la mesa de trabajo no entra en la tanda.
  const savePodClamped = () => {
    if (podAirWarning && podAirInfo) {
      const mins = Math.max(0, Math.round(podAirInfo.leadSec / 60));
      const warmMin = Math.max(1, Math.round(podAirInfo.estWarmSec / 60));
      const ok = window.confirm(
        `Esta tanda entra al aire en ${mins} min.\n\n` +
          `Guardar cambios la obliga a regenerar ~${podAirInfo.estSegments} segmentos ` +
          `(~${warmMin} min de CPU en un solo carril). Puede no llegar a tiempo y la ` +
          `imagen se congelaría al entrar la publicidad.\n\n¿Guardar igual?`
      );
      if (!ok) return;
    }
    const ordered = [...draftPod.items].sort(
      (a, b) => (podPositions[a.id] ?? 0) - (podPositions[b.id] ?? 0)
    );
    let remainingFrames = Math.round(draftPod.targetDurationSec * podFps);
    const clamped: typeof draftPod.items = [];
    for (const it of ordered) {
      if (remainingFrames <= 0) break;
      const itemFrames = Math.max(1, Math.round(it.durationSec * podFps));
      const take = Math.min(itemFrames, remainingFrames);
      if (take <= 0) break;
      clamped.push({ ...it, durationSec: take / podFps });
      remainingFrames -= take;
    }
    // El relleno automático no debe perderse al guardar: se repone como ítem
    // normal (si no, cada edición le resta segundos a la tanda).
    if (remainingFrames > 0 && (draftPod.autoPadSlate ?? true)) {
      const padSec = remainingFrames / podFps;
      const padAsset =
        state.sources.find((a) => a.id === draftPod.fallbackAssetId) ??
        state.sources.find((a) => a.id === state.metadataConfig.autoFillerAssetId) ??
        state.sources.find((a) => a.kind === 'slate');
      if (padAsset) {
        clamped.push({
          id: `pi-auto-${Date.now()}`,
          role: 'slate',
          assetId: padAsset.id,
          title: `Relleno auto (${padSec.toFixed(1)}s)`,
          durationSec: padSec,
        });
      }
    }
    const pod = { ...draftPod, items: clamped };
    setDraftPod(pod);
    onSaveAvail(pod);
  };

  const trimRef = useRef<{
    id: string;
    edge: 'left' | 'right';
    startX: number;
    startDur: number;
    startIn: number;
    startPos: number;
    trackWidth: number;
  } | null>(null);

  // Borde más cercano de otro clip (para no solapar al mover o recortar).
  const neighborEdges = (selfId: string, selfPos: number) => {
    let prevEnd = 0;
    let nextStart = podWorkspaceSec;
    for (const other of draftPod.items) {
      if (other.id === selfId) continue;
      const op = podPositions[other.id] ?? 0;
      const oe = op + other.durationSec;
      if (oe <= selfPos + 0.001) prevEnd = Math.max(prevEnd, oe);
      else if (op >= selfPos - 0.001) nextStart = Math.min(nextStart, op);
      else {
        // solapa la posición actual: se acota por ambos lados
        prevEnd = Math.max(prevEnd, oe);
        nextStart = Math.min(nextStart, op);
      }
    }
    return { prevEnd, nextStart };
  };

  const podLibraryItems = useMemo(() => {
    const q = podLibSearch.trim().toLowerCase();
    return state.sources.filter((a) => {
      if ((a.status ?? 'active') !== 'active') return false;
      if (podLibFilter === 'ads_promos' && a.kind !== 'ad' && a.kind !== 'promo') return false;
      if (podLibFilter === 'bumpers' && a.kind !== 'bumper' && a.kind !== 'slate') return false;
      if (!q) return true;
      return a.title.toLowerCase().includes(q) || a.slug.toLowerCase().includes(q);
    });
  }, [state.sources, podLibSearch, podLibFilter]);

  const addAssetToPod = (assetId: string) => {
    const asset = state.sources.find((a) => a.id === assetId);
    if (!asset) return;
    const creative = state.ad.creatives.find((c) => c.assetId === assetId);
    // El rol describe qué hace el ítem en la pausa, no de qué carpeta de la
    // videoteca salió: cualquier clip con media que se añade a una tanda es
    // contenido de la pausa (promo). Solo un asset de tipo slate es relleno;
    // antes todo lo que no fuera ad/promo/bumper caía en `slate` y el clip se
    // emitía como continuidad (negro) en vez de reproducirse.
    const role: AdPodItem['role'] =
      asset.kind === 'ad'
        ? 'commercial'
        : asset.kind === 'bumper'
          ? 'bumper'
          : asset.kind === 'slate'
            ? 'slate'
            : 'promo';
    // Si el clip no cabe entero, entra RECORTADO a lo que resta de la tanda. Antes
    // se agregaba completo y al guardar (recorte al objetivo) se perdía o se
    // comía el final de este clip: el operador veía desaparecer lo que añadió.
    const usedFrames = draftPod.items.reduce(
      (sum, i) => sum + Math.max(0, Math.round(i.durationSec * podFps)),
      0
    );
    const totalFrames = Math.max(0, Math.round(draftPod.targetDurationSec * podFps));
    const freeFrames = totalFrames - usedFrames;
    const wantFrames = Math.max(1, Math.round(asset.durationSec * podFps));
    const takeFrames = Math.min(wantFrames, freeFrames);
    if (takeFrames <= 0) {
      setPodAddNotice(
        'La tanda ya está completa: quita o recorta un clip antes de añadir otro.'
      );
      return;
    }
    setPodAddNotice(
      takeFrames < wantFrames
        ? `«${asset.title}» entra recortado a ${(takeFrames / podFps).toFixed(2)} s: es lo que queda de la tanda.`
        : null
    );
    setDraftPod((prev) => ({
      ...prev,
      items: [
        ...prev.items,
        {
          id: `pi-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
          role,
          creativeId: creative?.id,
          assetId: asset.id,
          title: asset.title,
          durationSec: takeFrames / podFps,
        },
      ],
    }));
  };

  // === PROGRAM BUILDER (Screen 04) ===
  const [selectedProgramId, setSelectedProgramId] = useState<string>(state.programs[0]?.id ?? '');
  const activeProgram = useMemo(
    () => state.programs.find((p) => p.id === selectedProgramId),
    [state.programs, selectedProgramId]
  );
  const [draftProgram, setDraftProgram] = useState<ProgramContainer>(() =>
    activeProgram
      ? { ...activeProgram, items: activeProgram.items.filter((i) => !i.autoGenerated) }
      : {
          id: `prog-${Date.now()}`,
          title: 'Nuevo Contenedor 5m',
          category: 'Cultura',
          rating: 'ATP',
          targetMinutes: 5,
          targetSec: 300,
          items: [],
          contentDurationSec: 0,
          fillerDurationSec: 300,
          overflowSec: 0,
          resolutionMode: 'auto_slate_padded',
          updatedAt: new Date().toISOString(),
        }
  );
  const [progSourceTab, setProgSourceTab] = useState<'segments' | 'pods' | 'continuity'>('segments');
  const [progMainTab, setProgMainTab] = useState<'sources' | 'playlist' | 'inspector'>('sources');
  const [continuitySearch, setContinuitySearch] = useState('');
  const [insertTarget, setInsertTarget] = useState<string>('end');
  const [pendingLeave, setPendingLeave] = useState<{ action: () => void } | null>(null);
  const [monitorOpen, setMonitorOpen] = useState(false);
  const [selectedProgItemId, setSelectedProgItemId] = useState<string>(
    activeProgram?.items[0]?.id ?? ''
  );
  const progTimelineRef = React.useRef<HTMLDivElement | null>(null);
  /**
   * Rendered geometry of the timeline blocks. The blocks are flex items with
   * min widths and gaps, so screen position is not exactly proportional to
   * time; the playhead interpolates with these measured boxes instead.
   */
  const [timelineBlockBoxes, setTimelineBlockBoxes] = useState<
    Array<{ startSec: number; endSec: number; left: number; width: number }>
  >([]);
  /** Width of the timeline track (padding box) and its horizontal scroll, for the playhead line. */
  const [timelineTrackWidth, setTimelineTrackWidth] = useState(0);
  const [timelineScrollLeft, setTimelineScrollLeft] = useState(0);
  const lastSyncedProgKeyRef = React.useRef<string>('');
  const pendingProgramSaveRef = React.useRef<ProgramContainer | null>(null);
  const programSaveTimerRef = React.useRef<number | null>(null);
  const [saveBlockedNotice, setSaveBlockedNotice] = useState<string | null>(null);
  const [trimHint, setTrimHint] = useState<string | null>(null);
  const trimHintRef = React.useRef<string | null>(null);
  const [nodeScopeMenu, setNodeScopeMenu] = useState<{
    itemId: string;
    nodeId: string;
    assetId: string;
    enabled: boolean;
    x: number;
    y: number;
  } | null>(null);
  const [nodeDefaultConfirm, setNodeDefaultConfirm] = useState<{
    itemId: string;
    nodeId: string;
    assetId: string;
    enabled: boolean;
    clipTitle: string;
  } | null>(null);
  const [scopeBusy, setScopeBusy] = useState(false);
  const [dismissedBoundaryKeys, setDismissedBoundaryKeys] = useState<string[]>([]);
  const [reconciliationOpen, setReconciliationOpen] = useState(false);

  useEffect(() => {
    const el = progTimelineRef.current;
    if (!el) return;
    const update = () => setTimelineTrackWidth(el.clientWidth);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [subTab]);

  const draftProgramRef = React.useRef(draftProgram);
  draftProgramRef.current = draftProgram;
  const syncedProgramBaseRef = React.useRef<ProgramContainer | null>(activeProgram ?? null);
  const syncedProgramIdRef = React.useRef<string>(activeProgram?.id ?? '');
  const programDraftIsDirty = (base: ProgramContainer | null, draft: ProgramContainer): boolean => {
    if (!base) return false;
    const baseManual = base.items.filter((item) => !item.autoGenerated);
    const draftManual = draft.items.filter((item) => !item.autoGenerated);
    return (
      draft.title !== base.title ||
      draft.category !== base.category ||
      draft.rating !== base.rating ||
      draft.targetMinutes !== base.targetMinutes ||
      draft.fillerAssetId !== base.fillerAssetId ||
      JSON.stringify(draftManual) !== JSON.stringify(baseManual)
    );
  };
  useEffect(() => {
    if (!activeProgram) {
      // Preserve an active unsaved "+ Nuevo Programa" draft instead of overwriting with programs[0]
      if (draftProgram.id === selectedProgramId) return;
      const fallback = state.programs[0];
      if (!fallback) return;
      const key = `${fallback.id}:${fallback.updatedAt}`;
      lastSyncedProgKeyRef.current = key;
      syncedProgramBaseRef.current = fallback;
      syncedProgramIdRef.current = fallback.id;
      const manual = fallback.items.filter((i) => !i.autoGenerated);
      setSelectedProgramId(fallback.id);
      setDraftProgram({ ...fallback, items: manual });
      setSelectedProgItemId((prev) =>
        manual.some((item) => item.id === prev) ? prev : manual[0]?.id ?? ''
      );
      return;
    }
    const key = `${activeProgram.id}:${activeProgram.updatedAt}`;
    if (lastSyncedProgKeyRef.current === key) return;
    lastSyncedProgKeyRef.current = key;
    const switchedProgram = syncedProgramIdRef.current !== activeProgram.id;
    const base = syncedProgramBaseRef.current;
    const dirty = !switchedProgram && programDraftIsDirty(base, draftProgramRef.current);
    syncedProgramBaseRef.current = activeProgram;
    syncedProgramIdRef.current = activeProgram.id;
    // Cambio externo: si el operador tiene ediciones sin guardar en este
    // programa no se pisan; cuando el borrador está limpio se actualiza solo.
    if (dirty) return;
    const manual = activeProgram.items.filter((i) => !i.autoGenerated);
    setDraftProgram({ ...activeProgram, items: manual });
    setSelectedProgItemId((prev) =>
      manual.some((item) => item.id === prev) ? prev : manual[0]?.id ?? ''
    );
  }, [activeProgram, selectedProgramId, draftProgram.id, state.programs]);

  const isNewProgramDraft = !state.programs.some((p) => p.id === draftProgram.id);
  const hasUnsavedProgramChanges = useMemo(() => {
    if (isNewProgramDraft) return true;
    if (!activeProgram) return false;
    const savedManual = activeProgram.items.filter((i) => !i.autoGenerated);
    return (
      draftProgram.title !== activeProgram.title ||
      draftProgram.category !== activeProgram.category ||
      draftProgram.rating !== activeProgram.rating ||
      draftProgram.targetMinutes !== activeProgram.targetMinutes ||
      draftProgram.fillerAssetId !== activeProgram.fillerAssetId ||
      JSON.stringify(draftProgram.items) !== JSON.stringify(savedManual)
    );
  }, [isNewProgramDraft, activeProgram, draftProgram]);
  const hasMeaningfulUnsavedChanges =
    hasUnsavedProgramChanges && (draftProgram.items.length > 0 || !isNewProgramDraft);
  // Solo cuentan los bloques que están en emisión o en el futuro: los de hoy
  // ya terminados y los de días pasados no deben impedir eliminar el programa.
  const programGridUsage = useMemo(
    () =>
      programGridUsages({
        programId: draftProgram.id,
        activeGridDate: state.activeGridDate,
        grid: state.grid,
        gridsByDate: state.gridsByDate,
        clock: getChannelClockParts(state.metadataConfig.channelTimezone),
      }),
    [
      draftProgram.id,
      state.activeGridDate,
      state.grid,
      state.gridsByDate,
      state.metadataConfig.channelTimezone,
    ]
  );
  const programInActiveGrid = programGridUsage.length > 0;
  const programInAnyGrid = programInActiveGrid;
  const [deleteProgramBusy, setDeleteProgramBusy] = useState(false);
  const discardNewProgramDraft = () => {
    const fallback = state.programs[0];
    if (!fallback) return;
    lastSyncedProgKeyRef.current = '';
    setSaveBlockedNotice(null);
    setSelectedProgramId(fallback.id);
    const manual = fallback.items.filter((i) => !i.autoGenerated);
    setDraftProgram({ ...fallback, items: manual });
    setSelectedProgItemId(manual[0]?.id ?? '');
  };
  const deleteCurrentProgram = async () => {
    if (deleteProgramBusy) return;
    if (isNewProgramDraft) {
      discardNewProgramDraft();
      return;
    }
    const target = state.programs.find((p) => p.id === draftProgram.id);
    if (!target || programInAnyGrid) return;
    if (
      !window.confirm(
        `¿Eliminar el programa «${target.title}»? Se quitará de la lista de programas.`
      )
    ) {
      return;
    }
    setDeleteProgramBusy(true);
    try {
      const ok = await onDeleteProgram(target.id);
      if (!ok) return;
      const remaining = state.programs.filter((p) => p.id !== target.id);
      const next = remaining[0];
      setSaveBlockedNotice(null);
      if (next) {
        lastSyncedProgKeyRef.current = '';
        setSelectedProgramId(next.id);
        const manual = next.items.filter((i) => !i.autoGenerated);
        setDraftProgram({ ...next, items: manual });
        setSelectedProgItemId(manual[0]?.id ?? '');
      } else {
        createNewProgram();
      }
    } finally {
      setDeleteProgramBusy(false);
    }
  };
  const queueOutdated = Boolean(
    activeProgram &&
      state.schedule?.compiledAt &&
      activeProgram.updatedAt > state.schedule.compiledAt &&
      !hasUnsavedProgramChanges
  );

  useEffect(() => {
    if (!hasMeaningfulUnsavedChanges) return;
    const handler = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [hasMeaningfulUnsavedChanges]);

  const requestProgramLeave = (action: () => void) => {
    if (!hasMeaningfulUnsavedChanges) {
      action();
      return;
    }
    setPendingLeave({ action });
  };


  const expansionCtx = useMemo<ExpansionContext>(
    () => ({
      assets: state.sources,
      pods: state.ad.pods,
      cues: state.cues,
      metadataConfig: state.metadataConfig,
    }),
    [state.sources, state.ad.pods, state.cues, state.metadataConfig]
  );

  const displayProgram = useMemo<ProgramContainer>(() => {
    const manualItems = draftProgram.items.filter((item) => !item.autoGenerated);
    const freeSec = Math.max(
      0,
      draftProgram.targetMinutes * 60 -
        buildExpansionPair({ ...draftProgram, items: manualItems }, expansionCtx).base.totalSec
    );
    if (freeSec <= 0.04) return { ...draftProgram, items: manualItems };

    // Mirror the server auto filler so the timeline, the totals and the monitor
    // shrink/grow instantly when the container is resized (no save required).
    const chosenFiller = draftProgram.fillerAssetId
      ? state.sources.find((asset) => asset.id === draftProgram.fillerAssetId)
      : undefined;
    const fillerAssetId = chosenFiller?.id ?? state.metadataConfig.autoFillerAssetId;
    const fillerTitle = chosenFiller ? `Relleno: ${chosenFiller.title}` : 'Auto Slate / Relleno';
    const pieceSec =
      chosenFiller?.durationSec && chosenFiller.durationSec > 0.04
        ? chosenFiller.durationSec
        : freeSec;
    const fillerItems: ProgramSlotItem[] = [];
    let remaining = freeSec;
    for (let piece = 0; remaining > 0.04 && piece < 400; piece += 1) {
      const dur = Math.round(Math.min(pieceSec, remaining) * 1000) / 1000;
      fillerItems.push({
        id: piece === 0 ? `auto-slate-${draftProgram.id}` : `auto-slate-${draftProgram.id}-${piece}`,
        itemType: 'slate',
        assetId: fillerAssetId,
        title: `${fillerTitle} (${Math.round(dur)}s)`,
        durationSec: dur,
        autoGenerated: true,
      });
      remaining = Math.round((remaining - dur) * 1000) / 1000;
    }
    return { ...draftProgram, items: [...manualItems, ...fillerItems] };
  }, [draftProgram, expansionCtx, state.sources, state.metadataConfig.autoFillerAssetId]);

  const programExpansionPair = useMemo(
    () => buildExpansionPair(displayProgram, expansionCtx),
    [displayProgram, expansionCtx]
  );
  const programExpansion = programExpansionPair.display;
  const inlineMonitor = useProgramMonitor({
    program: displayProgram,
    state,
    expanded: programExpansion,
    active: subTab === 'programs' && !monitorOpen,
  });

  const progPanelTabClass = (active: boolean) =>
    `rounded-[3px] px-2.5 py-0.5 text-[11px] font-semibold normal-case transition-colors ${
      active
        ? 'bg-[#2F6FED] text-white'
        : 'text-slate-700 hover:bg-slate-300/70 dark:text-slate-300 dark:hover:bg-[#232D3E]'
    }`;

  const progPanelTabs = (
    <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 bg-[#DFE5EE] dark:bg-[#161D28] px-3 py-1.5 text-[11px] font-bold uppercase tracking-wider text-slate-900 dark:text-slate-100 border-b border-slate-300 dark:border-[#232D3E]">
      <div className="flex flex-wrap items-center gap-1">
        <button
          type="button"
          onClick={() => setProgMainTab('sources')}
          className={progPanelTabClass(progMainTab === 'sources')}
          title="Segmentos, tandas y continuidad disponibles para insertar"
        >
          Segmentos y Tandas
        </button>
        <button
          type="button"
          onClick={() => setProgMainTab('playlist')}
          className={progPanelTabClass(progMainTab === 'playlist')}
          title="Playlist expandida del programa; reproduce en el monitor incrustado"
        >
          Playlist ({inlineMonitor.playlist.length})
        </button>
        <button
          type="button"
          onClick={() => setProgMainTab('inspector')}
          className={progPanelTabClass(progMainTab === 'inspector')}
          title="Validación del bloque seleccionado y marcadores SCTE-35"
        >
          Inspector
        </button>
      </div>
      <span className="hidden max-w-[11rem] truncate font-mono text-[10px] font-normal normal-case text-slate-600 dark:text-slate-400 sm:inline">
        {draftProgram.items.filter((item) => !item.autoGenerated).length} bloques ·{' '}
        {formatDuration(programExpansion.totalSec)}
      </span>
    </div>
  );

  const autoFill = useMemo(() => {
    const freeSec = programExpansionPair.base.fillerSec;
    return { included: freeSec > 0.5, sec: freeSec };
  }, [programExpansionPair.base.fillerSec]);
  const autoFillSec = autoFill.sec;
  const recommendedMinutes = useMemo(
    () => ceilToFiveMin(programExpansion.totalSec),
    [programExpansion.totalSec]
  );

  const programSelectorTotals = useMemo(() => {
    const map = new Map<string, number>();
    for (const program of state.programs) {
      map.set(program.id, buildExpansionPair(program, expansionCtx).display.totalSec);
    }
    return map;
  }, [state.programs, expansionCtx]);

  const nodeNumberById = useMemo(() => {
    const map = new Map<string, number>();
    for (const item of draftProgram.items) {
      if (!item.assetId) continue;
      const entry = state.cues[item.assetId];
      if (!entry) continue;
      [...entry.nodes]
        .sort((a, b) => a.atSec - b.atSec)
        .forEach((node, idx) => map.set(`${item.id}::${node.id}`, idx + 1));
    }
    return map;
  }, [draftProgram.items, state.cues]);

  const boundarySuggestions = useMemo(
    () =>
      findBoundaryNodeSuggestions(draftProgram, state.cues, state.ad.pods).filter(
        (suggestion) => !dismissedBoundaryKeys.includes(suggestion.key)
      ),
    [draftProgram, state.cues, state.ad.pods, dismissedBoundaryKeys]
  );

  const reconciliation = useMemo(() => buildWorkspaceReconciliation(state), [state]);

  const builderIssues = useMemo(() => {
    const seen = new Set<string>();
    const list: ProgramIssue[] = [];
    for (const issue of programExpansion.issues) {
      if (seen.has(issue.message)) continue;
      seen.add(issue.message);
      list.push(issue);
    }
    return list;
  }, [programExpansion.issues]);

  useEffect(() => {
    return () => {
      if (programSaveTimerRef.current !== null) {
        window.clearTimeout(programSaveTimerRef.current);
        programSaveTimerRef.current = null;
      }
    };
  }, []);

  const selectedProgItem = useMemo(
    () => draftProgram.items.find((i) => i.id === selectedProgItemId) ?? draftProgram.items[0],
    [draftProgram.items, selectedProgItemId]
  );
  const selectedProgItemAsset = selectedProgItem?.assetId
    ? state.sources.find((asset) => asset.id === selectedProgItem.assetId)
    : undefined;

  const insertIndexFor = (target: string, items: ProgramSlotItem[]): number => {
    if (target === 'start') return 0;
    if (target.startsWith('after:')) {
      const id = target.slice('after:'.length);
      const idx = items.findIndex((item) => item.id === id);
      return idx >= 0 ? idx + 1 : items.length;
    }
    return items.length;
  };

  const addProgramItem = (nextItem: ProgramSlotItem) => {
    setDraftProgram((prev) => {
      const insertAt = insertIndexFor(insertTarget, prev.items);
      const nextItems = [...prev.items];
      nextItems.splice(insertAt, 0, nextItem);
      const nextExpansion = buildExpansionPair({ ...prev, items: nextItems }, expansionCtx).display;
      const neededMinutes = ceilToFiveMin(nextExpansion.totalSec);
      const nextTargetMinutes =
        prev.items.length === 0 ? neededMinutes : Math.max(prev.targetMinutes, neededMinutes);
      return {
        ...prev,
        items: nextItems,
        targetMinutes: nextTargetMinutes,
        targetSec: nextTargetMinutes * 60,
      };
    });
    setSelectedProgItemId(nextItem.id);
    setSaveBlockedNotice(null);
  };

  /**
   * Un ítem atado a un capítulo con partición por fronteras no puede tener un
   * recorte propio: su rango lo manda el capítulo. Para cambiarlo hay que mover
   * la frontera en el editor de capitulación.
   */
  const lockedPartitionSpan = (
    item: ProgramSlotItem
  ): { inSec: number; outSec: number } | null => {
    if (!item.assetId || !item.segmentId) return null;
    const entry = state.cues[item.assetId];
    if (!entry?.boundaries?.length) return null;
    const segment = entry.segments.find((candidate) => candidate.id === item.segmentId);
    return segment ? { inSec: segment.inSec, outSec: segment.outSec } : null;
  };

  /** Rango real que emitirá el ítem (capítulo si está atado a una partición). */
  const itemAiredSpan = (item: ProgramSlotItem) => {    const locked = lockedPartitionSpan(item);
    const inSec = locked ? locked.inSec : item.inSec ?? 0;
    const outSec = locked ? locked.outSec : inSec + item.durationSec;
    const durationSec = locked
      ? computeEditedSpanDuration(
          inSec,
          outSec,
          item.assetId ? state.cues[item.assetId]?.hiddenRanges : undefined
        )
      : item.durationSec;
    return { inSec, outSec, durationSec, locked: Boolean(locked) };
  };

  /**
   * Bloque que corta contenido. Dos de estos seguidos forman un solo grupo de
   * fundido: una entrada y una salida, sin dip entre ellos (p. ej. tanda SCTE
   * ON seguida de imagen de planta SCTE OFF).
   */
  const isInterruptItem = (item: ProgramSlotItem | undefined): boolean =>
    Boolean(item && (item.itemType === 'ad_pod' || item.itemType === 'bumper' || item.itemType === 'slate'));

  const interruptNeighbor = (item: ProgramSlotItem): boolean => {
    const index = draftProgram.items.findIndex((candidate) => candidate.id === item.id);
    if (index < 0) return false;
    return (
      isInterruptItem(draftProgram.items[index - 1]) ||
      isInterruptItem(draftProgram.items[index + 1])
    );
  };

  const setProgramItemDuration = (itemId: string, rawSec: string | number) => {
    const sec = Math.max(1, Math.round(Number(rawSec) || 0));
    const target = draftProgram.items.find((item) => item.id === itemId);
    const locked = target ? lockedPartitionSpan(target) : null;
    if (target && locked) {
      setSaveBlockedNotice(
        `"${target.title}" está atado al capítulo ${locked.inSec.toFixed(1)}–${locked.outSec.toFixed(1)}s. ` +
          'Ajustá su duración moviendo la frontera en Capitular.'
      );
      return;
    }
    setDraftProgram((prev) => ({
      ...prev,
      items: prev.items.map((item) => {
        if (item.id !== itemId) return item;
        const asset = item.assetId
          ? state.sources.find((entry) => entry.id === item.assetId)
          : undefined;
        const maxSec = asset?.durationSec ?? sec;
        const nextDur = Math.min(sec, maxSec);
        const baseIn = item.inSec ?? 0;
        const nextOut = findOutSecForEditedDuration(
          baseIn,
          asset?.durationSec ?? baseIn + nextDur,
          nextDur,
          item.assetId ? state.cues[item.assetId]?.hiddenRanges : undefined
        );
        return { ...item, durationSec: nextDur, outSec: nextOut };
      }),
    }));
    setSaveBlockedNotice(null);
  };


  const resizeContainerMinutes = (rawNextMins: number, trimClipsToFit: boolean) => {
    const nextMins = Math.max(5, Math.min(720, Math.round(rawNextMins / 5) * 5));
    const nextTargetSec = nextMins * 60;
    setDraftProgram((prev) => {
      if (!trimClipsToFit) {
        return { ...prev, targetMinutes: nextMins, targetSec: nextTargetSec };
      }
      // Use the expanded content + active nodes + explicit breaks, never the raw item sum.
      const expandedNow = buildExpansionPair(prev, expansionCtx).base;
      if (expandedNow.totalSec <= nextTargetSec) {
        return { ...prev, targetMinutes: nextMins, targetSec: nextTargetSec };
      }
      // Shrink only what is at the end of the container: the free space (the
      // auto filler) absorbs the change first; once content no longer fits,
      // only the LAST trimmable block gives up seconds. Earlier segments are
      // never touched, so the operator always knows which block is shrinking.
      let nextItems = [...prev.items];
      const excess = expandedNow.totalSec - nextTargetSec;
      const lastTrimIdx = (() => {
        for (let idx = nextItems.length - 1; idx >= 0; idx--) {
          const it = nextItems[idx];
          if (
            (it.itemType === 'asset' || it.itemType === 'virtual_segment' || it.itemType === 'bumper') &&
            !lockedPartitionSpan(it)
          ) {
            return idx;
          }
        }
        return -1;
      })();
      if (excess > 0.001 && lastTrimIdx >= 0) {
        const it = nextItems[lastTrimIdx];
        const reducible = Math.max(0, it.durationSec - 5);
        const cut = Math.min(reducible, excess);
        if (cut > 0.001) {
          const nextDur = it.durationSec - cut;
          const baseIn = it.inSec ?? 0;
          const asset = it.assetId ? state.sources.find((a) => a.id === it.assetId) : undefined;
          const cues = it.assetId ? state.cues[it.assetId] : undefined;
          const maxOut = asset?.durationSec ?? it.outSec ?? baseIn + it.durationSec;
          nextItems = [...nextItems];
          nextItems[lastTrimIdx] = {
            ...it,
            durationSec: nextDur,
            outSec: findOutSecForEditedDuration(baseIn, maxOut, nextDur, cues?.hiddenRanges),
          };
        }
      }
      const finalExpansion = buildExpansionPair({ ...prev, items: nextItems }, expansionCtx).base;
      return {
        ...prev,
        items: nextItems,
        targetMinutes: nextMins,
        targetSec: nextTargetSec,
        contentDurationSec: Math.round(finalExpansion.contentSec + finalExpansion.nodesSec),
      };
    });
    setSaveBlockedNotice(null);
  };

  const startContainerResizeDrag = (clientX: number) => {
    const trackEl = progTimelineRef.current;
    if (!trackEl) return;
    const rect = trackEl.getBoundingClientRect();
    if (rect.width <= 0) return;

    const initMins = draftProgram.targetMinutes;
    const pxPer5Min = Math.max(18, rect.width / Math.max(4, initMins / 5));

    const onMove = (ev: PointerEvent) => {
      const steps = Math.round((ev.clientX - clientX) / pxPer5Min);
      const nextMins = Math.max(5, Math.min(720, initMins + steps * 5));
      resizeContainerMinutes(nextMins, true);
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const startClipTrimDrag = (itemId: string, clientX: number) => {
    const trackEl = progTimelineRef.current;
    if (!trackEl) return;
    const rect = trackEl.getBoundingClientRect();
    if (rect.width <= 0) return;

    const targetItem = draftProgram.items.find((i) => i.id === itemId);
    if (!targetItem) return;
    const asset = targetItem.assetId ? state.sources.find((a) => a.id === targetItem.assetId) : undefined;
    const cues = targetItem.assetId ? state.cues[targetItem.assetId] : undefined;
    const baseIn = targetItem.inSec ?? 0;
    const currentOut = targetItem.outSec ?? baseIn + targetItem.durationSec;
    const assetEndSec = asset?.durationSec ?? currentOut;

    // The stretch stops at the next block of the same clip. Contiguous
    // segments can only shrink; a visible gap can still be filled, but the
    // handle can never run over the next segment and repeat its content.
    const stretchLimit = findClipStretchLimit(
      draftProgram.items,
      itemId,
      assetEndSec,
      state.cues
    );
    const maxOutSec = stretchLimit?.maxOutSec ?? currentOut;
    const maxAllowedVisibleDur = Math.max(
      targetItem.durationSec,
      computeEditedSpanDuration(baseIn, maxOutSec, cues?.hiddenRanges)
    );
    const maxLabel = formatDuration(maxAllowedVisibleDur);
    const nextShortTitle = stretchLimit?.nextTitle?.split(' (')[0] ?? null;

    const initDur = targetItem.durationSec;
    const totalTimelineSec = Math.max(
      programExpansion.targetSec,
      programExpansion.totalSec,
      300
    );

    const setHint = (text: string) => {
      if (trimHintRef.current === text) return;
      trimHintRef.current = text;
      setTrimHint(text);
    };

    setHint(`máx. ${maxLabel}${nextShortTitle ? ` · «${nextShortTitle}»` : ''}`);

    const onMove = (ev: PointerEvent) => {
      const deltaSec = Math.round(((ev.clientX - clientX) / rect.width) * totalTimelineSec);
      const desiredDur = initDur + deltaSec;
      const nextDur = Math.max(5, Math.min(maxAllowedVisibleDur, desiredDur));
      const atLimit = desiredDur > maxAllowedVisibleDur + 0.05;
      setHint(
        atLimit
          ? `Tope ${maxLabel}${nextShortTitle ? ` · «${nextShortTitle}»` : ''}`
          : `máx. ${maxLabel}${nextShortTitle ? ` · «${nextShortTitle}»` : ''}`
      );
      setDraftProgram((prev) => ({
        ...prev,
        items: prev.items.map((it) => {
          if (it.id !== itemId) return it;
          return {
            ...it,
            durationSec: nextDur,
            outSec: findOutSecForEditedDuration(baseIn, maxOutSec, nextDur, cues?.hiddenRanges),
          };
        }),
      }));
    };

    const onUp = () => {
      trimHintRef.current = null;
      setTrimHint(null);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const queueProgramAutosave = (program: ProgramContainer) => {
    pendingProgramSaveRef.current = program;
    if (programSaveTimerRef.current !== null) window.clearTimeout(programSaveTimerRef.current);
    programSaveTimerRef.current = window.setTimeout(() => {
      programSaveTimerRef.current = null;
      const pending = pendingProgramSaveRef.current;
      pendingProgramSaveRef.current = null;
      if (!pending) return;
      void onSaveProgram(buildProgramSavePayload(pending, expansionCtx), { silent: true }).catch(
        (err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          setSaveBlockedNotice(`No se pudo guardar el cambio de nodo: ${message}`);
        }
      );
    }, 450);
  };

  const toggleNodeOccurrence = (itemId: string, nodeId: string, enabled: boolean) => {
    const nextItems = draftProgram.items.map((item) =>
      item.id === itemId
        ? { ...item, nodeStates: { ...(item.nodeStates ?? {}), [nodeId]: enabled } }
        : item
    );
    const nextProgram = { ...draftProgram, items: nextItems };
    setDraftProgram(nextProgram);
    if (programExpansion.hasBlockingIssues) {
      setSaveBlockedNotice('No se puede guardar: corrige el bloque de tanda sin pod.');
      return;
    }
    setSaveBlockedNotice(null);
    queueProgramAutosave(nextProgram);
  };

  const applyNodeScope = (
    menu: { itemId: string; nodeId: string; assetId: string; enabled: boolean },
    scope: 'occurrence' | 'program'
  ) => {
    setNodeScopeMenu(null);
    if (scope === 'occurrence') {
      toggleNodeOccurrence(menu.itemId, menu.nodeId, menu.enabled);
      return;
    }
    const nextItems = draftProgram.items.map((item) =>
      item.assetId === menu.assetId &&
      (item.itemType === 'asset' || item.itemType === 'virtual_segment')
        ? { ...item, nodeStates: { ...(item.nodeStates ?? {}), [menu.nodeId]: menu.enabled } }
        : item
    );
    const nextProgram = { ...draftProgram, items: nextItems };
    setDraftProgram(nextProgram);
    if (programExpansion.hasBlockingIssues) {
      setSaveBlockedNotice('No se puede guardar: corrige el bloque de tanda sin pod.');
      return;
    }
    setSaveBlockedNotice(null);
    queueProgramAutosave(nextProgram);
  };

  const confirmNodeDefault = async () => {
    const target = nodeDefaultConfirm;
    if (!target) return;
    const entry = state.cues[target.assetId];
    if (!entry) {
      setNodeDefaultConfirm(null);
      return;
    }
    const nextNodes = entry.nodes.map((node) =>
      node.id === target.nodeId ? { ...node, enabledByDefault: target.enabled } : node
    );
    setScopeBusy(true);
    try {
      await onSaveCues(target.assetId, entry.segments, nextNodes, entry.hiddenRanges ?? []);
      setNodeDefaultConfirm(null);
    } catch {
      // runAction in App already reports the failure.
    } finally {
      setScopeBusy(false);
    }
  };

  const insertBoundaryBlock = (suggestion: BoundaryNodeSuggestion) => {
    const node = suggestion.node;
    const pod = suggestion.pod;
    const baseDur = Math.max(1, node.durationSec || 0);
    const now = Date.now();
    // Las tandas nuevas heredan el fundido sugerido en los ajustes; el slate
    // conserva solo lo que el operador haya puesto en el nodo.
    const adBreakFadeMs =
      normalizeFadeMs(node.fadeMs) || normalizeFadeMs(state.metadataConfig.adBreakFadeDefaultMs);
    // Un nodo con podId pero sin `type` (dato viejo) es una tanda. Si no, se
    // insertaba un slate de 300 s en vez del bloque comercial.
    const treatAsAdBreak = isAdBreakNode(node);
    const nextItem: ProgramSlotItem =
      treatAsAdBreak && pod
        ? {
            id: `psi-node-${node.id}-${now}`,
            itemType: 'ad_pod',
            podId: pod.id,
            title:
              node.note && !/slate|relleno/i.test(node.note) ? node.note : pod.name,
            durationSec: pod.targetDurationSec,
            sourceNodeId: node.id,
            sourceAssetId: suggestion.assetId,
            scteEmitCueOut: true,
            scteEmitCueIn: true,
            // La ventana es la fuente de verdad del evento SCTE; el nodo de
            // frontera puede traer un id viejo y desviar la pausa a otro pool.
            scteEventId: String(pod.scte35.spliceEventId),
            ...(adBreakFadeMs > 0 ? { fadeMs: adBreakFadeMs } : {}),
          }
        : {
            id: `psi-node-${node.id}-${now}`,
            itemType: 'slate',
            assetId: state.metadataConfig.autoFillerAssetId,
            title: node.note ?? 'Nodo entre segmentos (slate)',
            durationSec: baseDur,
            inSec: 0,
            outSec: baseDur,
            sourceNodeId: node.id,
            sourceAssetId: suggestion.assetId,
            ...(normalizeFadeMs(node.fadeMs) > 0 ? { fadeMs: normalizeFadeMs(node.fadeMs) } : {}),
          };

    setDraftProgram((prev) => {
      const rightIndex = prev.items.findIndex((item) => item.id === suggestion.rightItemId);
      const insertAt = rightIndex >= 0 ? rightIndex : prev.items.length;
      const nextItems = [...prev.items];
      nextItems.splice(insertAt, 0, nextItem);
      const nextExpansion = buildExpansionPair({ ...prev, items: nextItems }, expansionCtx).display;
      const neededMinutes = ceilToFiveMin(nextExpansion.totalSec);
      const nextTargetMinutes =
        prev.items.length === 0 ? neededMinutes : Math.max(prev.targetMinutes, neededMinutes);
      return {
        ...prev,
        items: nextItems,
        targetMinutes: nextTargetMinutes,
        targetSec: nextTargetMinutes * 60,
      };
    });
    setSelectedProgItemId(nextItem.id);
    setSaveBlockedNotice(null);
  };

  const saveDraftProgram = async (): Promise<boolean> => {
    if (programExpansion.hasBlockingIssues) {
      const firstError = builderIssues.find((issue) => issue.severity === 'error');
      setSaveBlockedNotice(
        firstError?.message ?? 'El programa tiene errores que impiden guardarlo.'
      );
      return false;
    }
    if (programSaveTimerRef.current !== null) {
      window.clearTimeout(programSaveTimerRef.current);
      programSaveTimerRef.current = null;
      pendingProgramSaveRef.current = null;
    }
    setSaveBlockedNotice(null);
    await onSaveProgram(buildProgramSavePayload(displayProgram, expansionCtx));
    return true;
  };

  const proceedToGrid = () => {
    if (programExpansion.hasBlockingIssues) {
      void saveDraftProgram();
      return;
    }
    onGoNextStep();
  };

  const cloneDraftProgram = (): ProgramContainer => {
    const stamp = Date.now().toString(36);
    const manualItems = draftProgram.items
      .filter((item) => !item.autoGenerated)
      .map((item, idx) => ({
        ...item,
        id: `psi-${stamp}${idx}${Math.random().toString(36).slice(2, 5)}`,
      }));
    return {
      ...draftProgram,
      id: `prog-${stamp}${Math.random().toString(36).slice(2, 5)}`,
      title: `${draftProgram.title} (copia)`,
      items: manualItems,
      updatedAt: new Date().toISOString(),
    };
  };

  const selectProgramDraft = (program: ProgramContainer) => {
    setSelectedProgramId(program.id);
    setDraftProgram({ ...program, items: program.items });
    setSelectedProgItemId(program.items[0]?.id ?? '');
    setSaveBlockedNotice(null);
  };

  const duplicateDraftProgram = () => {
    selectProgramDraft(cloneDraftProgram());
  };

  const saveDraftProgramAsNew = () => {
    const clone = cloneDraftProgram();
    selectProgramDraft(clone);
    void onSaveProgram(buildProgramSavePayload(clone, expansionCtx));
  };

  const moveProgramItem = (itemId: string, dir: -1 | 1) => {
    setDraftProgram((prev) => {
      const idx = prev.items.findIndex((i) => i.id === itemId);
      const nextIdx = idx + dir;
      if (idx < 0 || nextIdx < 0 || nextIdx >= prev.items.length) return prev;
      const copy = [...prev.items];
      const [moved] = copy.splice(idx, 1);
      copy.splice(nextIdx, 0, moved);
      return { ...prev, items: copy };
    });
  };

  const allVirtualSegments = useMemo(() => {
    const list: Array<{
      id: string;
      assetId: string;
      segmentId: string;
      title: string;
      durationSec: number;
      rawDurationSec: number;
      inSec: number;
      outSec: number;
    }> = [];
    for (const [assetId, entry] of Object.entries(state.cues)) {
      const asset = state.sources.find((a) => a.id === assetId);
      for (const seg of entry.segments) {
        const rawDur = Math.max(1, seg.outSec - seg.inSec);
        const effDur = computeEditedSpanDuration(seg.inSec, seg.outSec, entry.hiddenRanges);
        list.push({
          id: `${assetId}::${seg.id}`,
          assetId,
          segmentId: seg.id,
          title: `${seg.label} (${asset?.slug ?? assetId})`,
          durationSec: effDur,
          rawDurationSec: rawDur,
          inSec: seg.inSec,
          outSec: seg.outSec,
        });
      }
    }
    return list;
  }, [state.cues, state.sources]);

  const continuityAssets = useMemo(() => {
    const q = continuitySearch.trim().toLowerCase();
    return state.sources.filter((asset) => {
      if ((asset.status ?? 'active') !== 'active') return false;
      const tags = (asset.tags ?? []).map((tag) => tag.toLowerCase());
      const isContinuity =
        asset.kind === 'slate' ||
        asset.kind === 'bumper' ||
        asset.kind === 'promo' ||
        tags.some((tag) => tag === 'paisaje' || tag === 'filler' || tag === 'relleno');
      if (!isContinuity) return false;
      if (!q) return true;
      return (
        asset.title.toLowerCase().includes(q) ||
        asset.slug.toLowerCase().includes(q) ||
        tags.some((tag) => tag.includes(q))
      );
    });
  }, [state.sources, continuitySearch]);

  const isContinuityAsset = (assetId: string): boolean => {
    const asset = state.sources.find((entry) => entry.id === assetId);
    if (!asset) return false;
    const tags = (asset.tags ?? []).map((tag) => tag.toLowerCase());
    return (
      asset.kind === 'slate' ||
      asset.kind === 'bumper' ||
      asset.kind === 'promo' ||
      tags.some((tag) => tag === 'paisaje' || tag === 'filler' || tag === 'relleno')
    );
  };

  /**
   * Free space at the end of the container, before the auto filler is applied.
   * `base` excludes the generated items, so it is the real gap to cover.
   */
  const pendingFillerSec = programExpansionPair.base.fillerSec;
  const selectedFillerAsset = draftProgram.fillerAssetId
    ? state.sources.find((asset) => asset.id === draftProgram.fillerAssetId)
    : undefined;
  /** Continuity assets offered as the program filler (the system one is the default). */
  const fillerChoices = useMemo(
    () =>
      state.sources.filter(
        (asset) =>
          asset.id !== state.metadataConfig.autoFillerAssetId && isContinuityAsset(asset.id)
      ),
    [state.sources, state.metadataConfig.autoFillerAssetId]
  );

  // === CONECTOR AD-SERVER EXTERNO & TRIGGERS (Screen 09) ===
  const [mgrTab, setMgrTab] = useState<'connector' | 'avails' | 'triggers' | 'legacy'>('connector');
  const [mgrSearch, setMgrSearch] = useState('');
  // Borradores con guarda: el refresco del workspace no pisa lo que el
  // operador está editando (conector y reglas SCTE-35).
  const [draftConnector, setDraftConnector] = useServerDraft<ExternalAdConnectorConfig>(
    state.adConnector
  );
  const [draftTriggers, setDraftTriggers] = useServerDraft<ScteTriggerRule[]>(
    state.scteTriggers.length > 0 ? state.scteTriggers : state.ad.triggers
  );
  const [selectedTriggerId, setSelectedTriggerId] = useState<string>(
    (state.scteTriggers[0] ?? state.ad.triggers[0])?.id ?? ''
  );
  const [testAvailId, setTestAvailId] = useState<string>(
    state.avails[0]?.id ?? state.ad.pods[0]?.id ?? ''
  );
  const [testDecisionBusy, setTestDecisionBusy] = useState(false);
  const [testDecisionResult, setTestDecisionResult] = useState<ExternalAdDecisionResult | null>(null);

  useEffect(() => {
    if (!testAvailId && (state.avails[0]?.id || state.ad.pods[0]?.id)) {
      setTestAvailId(state.avails[0]?.id ?? state.ad.pods[0]?.id ?? '');
    }
  }, [state.avails, state.ad.pods, testAvailId]);

  const createNewPod = () => {
    const newPod: AdPod = {
      id: `pod-${Date.now().toString().slice(-5)}`,
      name: `Tanda Nueva ${state.ad.pods.length + 1}`,
      targetDurationSec: 60,
      items: [],
      actualContentSec: 0,
      slatePaddingSec: 60,
      overflowSec: 0,
      fallbackAssetId: state.metadataConfig.autoFillerAssetId,
      exactLock: true,
      autoPadSlate: true,
      scte35: {
        enabled: true,
        spliceEventId: 4500 + state.ad.pods.length,
        upid: `MARG-POD-${Date.now().toString().slice(-4)}`,
        segmentationTypeId: '0x34',
        preRollSec: 2,
        autoReturn: true,
      },
      updatedAt: new Date().toISOString(),
    };
    setSelectedPodId(newPod.id);
    setDraftPod(newPod);
  };

  const createNewProgram = () => {
    const newProg: ProgramContainer = {
      id: `prog-${Date.now().toString().slice(-5)}`,
      title: `Programa Nuevo ${state.programs.length + 1}`,
      category: 'Variedades y Cultura',
      rating: state.metadataConfig.defaultRating,
      targetMinutes: 5,
      targetSec: 300,
      items: [],
      contentDurationSec: 0,
      fillerDurationSec: 300,
      overflowSec: 0,
      resolutionMode: 'auto_slate_padded',
      updatedAt: new Date().toISOString(),
    };
    setSelectedProgramId(newProg.id);
    setDraftProgram(newProg);
    setSaveBlockedNotice(null);
  };

  const programOverlaps = useMemo(
    () => findProgramSegmentOverlaps(draftProgram.items, state.cues),
    [draftProgram.items, state.cues]
  );

  const fixProgramOverlaps = () => {
    const fixable = programOverlaps.filter((overlap) => overlap.fixable);
    if (fixable.length === 0) return;
    setDraftProgram((prev) => {
      const items = prev.items.map((item) => ({ ...item }));
      let changed = false;
      for (const overlap of fixable) {
        const index = items.findIndex((item) => item.id === overlap.prev.id);
        if (index < 0) continue;
        const item = items[index];
        const inSec = item.inSec ?? 0;
        const nextIn = overlap.next.inSec;
        if (typeof nextIn !== 'number' || nextIn <= inSec + 0.04) continue;
        const hidden = item.assetId ? state.cues[item.assetId]?.hiddenRanges : undefined;
        items[index] = {
          ...item,
          outSec: nextIn,
          durationSec: computeEditedSpanDuration(inSec, nextIn, hidden),
        };
        changed = true;
      }
      return changed ? { ...prev, items } : prev;
    });
  };

  const timelineGroups = useMemo<ExpandedGroup[]>(() => {
    const groups = programExpansion.groups;
    // The auto filler may be several consecutive pieces when a short continuity
    // asset is repeated to cover the gap. Draw it as one timeline block; the
    // playlist/monitor still uses every piece, but the track is not flooded with
    // dozens of tiny blocks.
    const draftIds = new Set(draftProgram.items.map((item) => item.id));
    const firstAutoIdx = groups.findIndex(
      (group) => !group.nodeId && group.kind === 'slate' && !draftIds.has(group.itemId)
    );
    if (firstAutoIdx < 0 || groups.length - firstAutoIdx <= 1) return groups;
    const tail = groups.slice(firstAutoIdx);
    const merged: ExpandedGroup = {
      ...tail[0],
      durationSec: tail.reduce((sum, group) => sum + group.durationSec, 0),
      blocks: tail.flatMap((group) => group.blocks),
    };
    return [...groups.slice(0, firstAutoIdx), merged];
  }, [programExpansion.groups, draftProgram.items]);
  const timelineTotalViewSec = Math.max(1, programExpansion.targetSec, programExpansion.totalSec);
  /**
   * Measure the rendered blocks once per layout change. Positions are relative
   * to the track's padding box (offsetLeft), so horizontal scroll is applied
   * later and the line stays glued to the block under the playhead.
   */
  useLayoutEffect(() => {
    const track = progTimelineRef.current;
    if (!track) return;
    const els = new Map<number, HTMLElement>();
    track.querySelectorAll<HTMLElement>('[data-prog-group]').forEach((el) => {
      els.set(Number(el.dataset.progGroup), el);
    });
    let cursor = 0;
    const boxes: Array<{ startSec: number; endSec: number; left: number; width: number }> = [];
    timelineGroups.forEach((group, idx) => {
      if (group.durationSec <= 0.001) return;
      const el = els.get(idx);
      if (!el) return;
      boxes.push({
        startSec: cursor,
        endSec: cursor + group.durationSec,
        left: el.offsetLeft,
        width: el.offsetWidth,
      });
      cursor += group.durationSec;
    });
    setTimelineBlockBoxes(boxes);
  }, [programExpansion, timelineTrackWidth, subTab]);

  /**
   * Red playhead over the timeline: interpolate inside the measured block that
   * contains the monitor playhead. 9px = panel padding (8) + track border (1).
   */
  const playheadSec = Math.min(
    inlineMonitor.playheadSec,
    Math.max(0, inlineMonitor.totalSec)
  );
  const playheadBox =
    timelineBlockBoxes.find((box) => playheadSec < box.endSec) ??
    timelineBlockBoxes[timelineBlockBoxes.length - 1];
  const playheadX = playheadBox
    ? 9 +
      playheadBox.left +
      Math.min(
        1,
        Math.max(
          0,
          (playheadSec - playheadBox.startSec) /
            Math.max(0.001, playheadBox.endSec - playheadBox.startSec)
        )
      ) *
        playheadBox.width -
      timelineScrollLeft
    : 0;
  const showTimelinePlayhead =
    !monitorOpen &&
    inlineMonitor.playlist.length > 0 &&
    timelineBlockBoxes.length > 0 &&
    playheadX >= 0 &&
    playheadX <= timelineTrackWidth;
  const firstNonNodeGroupIndexByItem = new Map<string, number>();
  const lastTrimmableGroupIndexByItem = new Map<string, number>();
  const draftItemIds = new Set(draftProgram.items.map((item) => item.id));

  timelineGroups.forEach((group, idx) => {
    if (group.nodeId) return;
    if (!firstNonNodeGroupIndexByItem.has(group.itemId)) {
      firstNonNodeGroupIndexByItem.set(group.itemId, idx);
    }
    const sourceItem = draftProgram.items.find((item) => item.id === group.itemId);
    const canTrim =
      sourceItem &&
      (sourceItem.itemType === 'asset' ||
        sourceItem.itemType === 'virtual_segment' ||
        sourceItem.itemType === 'bumper');
    if (canTrim) lastTrimmableGroupIndexByItem.set(group.itemId, idx);
  });

  const programCategoryOptions = mergeCategoryCatalog(
    state.categories ?? [],
    [
      ...state.programs.map((p) => p.category),
      ...state.sources.map((s) => s.category),
    ]
  );

  return (
    <div className="flex-1 min-h-0 flex flex-col gap-2">
      {/* Contextual Step Action Bar */}
      <div
        className={`shrink-0 flex flex-wrap items-center justify-between gap-2 rounded-[3px] bg-white dark:bg-[#131924] px-3 py-1.5 text-xs text-slate-700 dark:text-slate-200 border border-slate-300 dark:border-[#232D3E] transition-colors ${
          subTab === 'pods' ? 'hidden' : ''
        }`}
      >
        {subTab === 'programs' && (
          <>
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="font-semibold text-slate-950 dark:text-white">
                Paso 4 de 6: Contenedores 5m y SCTE-35
              </span>
              <select
                value={draftProgram.id}
                onChange={(e) => {
                  const next = e.target.value;
                  if (next === draftProgram.id) return;
                  requestProgramLeave(() => {
                    setSaveBlockedNotice(null);
                    if (next === '__new__') {
                      createNewProgram();
                    } else {
                      lastSyncedProgKeyRef.current = '';
                      setSelectedProgramId(next);
                    }
                  });
                }}
                className="rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2.5 py-1 text-xs font-semibold text-slate-900 dark:text-slate-100"
              >
                {!state.programs.some((p) => p.id === draftProgram.id) && (
                  <option value={draftProgram.id}>{draftProgram.title} (borrador nuevo)</option>
                )}
                {state.programs.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.title} ({formatDuration(programSelectorTotals.get(p.id) ?? p.targetSec)} /{' '}
                    {p.targetMinutes}m)
                  </option>
                ))}
                <option value="__new__">+ Nuevo Programa</option>
              </select>
              <button
                type="button"
                onClick={() => requestProgramLeave(createNewProgram)}
                title="Crear un nuevo contenedor de programa desde cero"
                className="inline-flex items-center gap-1 rounded border border-slate-400 dark:border-[#3A4354] bg-slate-100 dark:bg-[#232A36] px-2 py-1 text-xs font-semibold text-slate-900 dark:text-slate-100 hover:bg-slate-200 dark:hover:bg-[#2D3545]"
              >
                <Plus className="h-3.5 w-3.5" />
                Nuevo
              </button>
              <button
                type="button"
                onClick={duplicateDraftProgram}
                title="Duplicar este programa como borrador nuevo (no se guarda)"
                className="inline-flex items-center gap-1 rounded border border-slate-400 dark:border-[#3A4354] bg-slate-100 dark:bg-[#232A36] px-2 py-1 text-xs font-semibold text-slate-900 dark:text-slate-100 hover:bg-slate-200 dark:hover:bg-[#2D3545]"
              >
                <Copy className="h-3.5 w-3.5" />
                Duplicar
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={saveDraftProgramAsNew}
                title="Guardar una copia con un id nuevo sin modificar el programa original"
                className="inline-flex items-center gap-1 rounded border border-slate-400 dark:border-[#3A4354] bg-slate-100 dark:bg-[#232A36] px-2 py-1 text-xs font-semibold text-slate-900 dark:text-slate-100 hover:bg-slate-200 dark:hover:bg-[#2D3545] disabled:opacity-50"
              >
                <Save className="h-3.5 w-3.5" />
                Guardar como nuevo
              </button>
              <button
                type="button"
                disabled={
                  busy ||
                  deleteProgramBusy ||
                  (!isNewProgramDraft && programInAnyGrid)
                }
                onClick={() => void deleteCurrentProgram()}
                title={
                  isNewProgramDraft
                    ? 'Descartar este borrador nuevo sin guardar'
                    : programInAnyGrid
                      ? `Está asignado en la parrilla (${programGridUsage.slice(0, 3).join(', ')}); quítalo de la parrilla antes de eliminarlo`
                      : 'Eliminar este programa de la lista'
                }
                className="inline-flex items-center gap-1 rounded border border-red-400/70 bg-red-50 dark:bg-red-950/30 px-2 py-1 text-xs font-semibold text-red-700 dark:text-red-300 hover:bg-red-100 dark:hover:bg-red-900/40 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Trash2 className="h-3.5 w-3.5" />
                {isNewProgramDraft ? 'Descartar' : 'Eliminar'}
              </button>
              <input
                type="text"
                value={draftProgram.title}
                onChange={(e) => setDraftProgram((p) => ({ ...p, title: e.target.value }))}
                className="rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2.5 py-1 text-xs font-medium text-slate-900 dark:text-slate-100"
              />
              {programInActiveGrid && hasUnsavedProgramChanges && (
                <span className="inline-flex items-center gap-1 rounded bg-amber-500 px-2 py-0.5 text-[11px] font-semibold text-slate-950">
                  <AlertTriangle className="h-3 w-3" />
                  En parrilla · guarda para actualizar la emisión
                </span>
              )}
              {queueOutdated && (
                <span
                  className="inline-flex items-center gap-1 rounded bg-red-600 px-2 py-0.5 text-[11px] font-semibold text-white"
                  title="El programa cambió después de compilar la cola"
                >
                  <AlertTriangle className="h-3 w-3" />
                  Cola desactualizada
                </span>
              )}
              <div className="inline-flex items-center gap-1 rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-1.5 py-0.5 font-mono text-xs">
                <button
                  type="button"
                  onClick={() => resizeContainerMinutes(draftProgram.targetMinutes - 5, true)}
                  disabled={draftProgram.targetMinutes <= 5}
                  className="rounded p-0.5 text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-[#232A36] disabled:opacity-40"
                  title="Encoger contenedor 5m (recorta último clip si es necesario)"
                >
                  <Minus className="h-3.5 w-3.5" />
                </button>
                <span className="px-1.5 font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
                  {draftProgram.targetMinutes}m ({formatDuration(draftProgram.targetSec)})
                </span>
                <button
                  type="button"
                  onClick={() => resizeContainerMinutes(draftProgram.targetMinutes + 5, false)}
                  className="rounded p-0.5 text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-[#232A36]"
                  title="Ampliar contenedor +5m"
                >
                  <Plus className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => resizeContainerMinutes(recommendedMinutes, false)}
                  className="ml-1 rounded bg-[#2F6FED]/15 px-1.5 py-0.5 text-[10px] font-bold text-[#2F6FED] dark:text-blue-300 hover:bg-[#2F6FED]/25"
                  title="Ajustar al múltiplo de 5m más cercano según el contenido expandido"
                >
                  Auto ×5m
                </button>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={draftProgram.items.length === 0}
                onClick={() => setMonitorOpen(true)}
                title="Previsualizar el programa completo en solo lectura"
                className="inline-flex items-center gap-1 rounded border border-slate-400 bg-slate-100 px-2.5 py-1.5 font-semibold text-slate-800 hover:bg-slate-200 disabled:opacity-40 dark:border-[#3A4354] dark:bg-[#232A36] dark:text-slate-100 dark:hover:bg-[#2D3545]"
              >
                <Tv className="h-3.5 w-3.5" />
                Monitor
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  void saveDraftProgram();
                }}
                title={
                  programExpansion.hasBlockingIssues
                    ? 'Hay errores que impiden guardar este programa'
                    : undefined
                }
                className={`inline-flex items-center gap-1.5 rounded px-3 py-1.5 font-semibold text-white disabled:opacity-50 ${
                  programExpansion.hasBlockingIssues
                    ? 'bg-red-600 hover:bg-red-500 ring-2 ring-red-400/50'
                    : hasUnsavedProgramChanges
                      ? 'bg-amber-600 hover:bg-amber-500 ring-2 ring-amber-400/50'
                      : 'bg-[#2F6FED] hover:bg-blue-500'
                }`}
              >
                {programExpansion.hasBlockingIssues && <AlertTriangle className="h-3.5 w-3.5" />}
                {programExpansion.hasBlockingIssues
                  ? 'Guardar Programa (bloqueado)'
                  : hasUnsavedProgramChanges
                    ? 'Guardar Programa (sin guardar)'
                    : 'Guardar Programa'}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => requestProgramLeave(proceedToGrid)}
                className="rounded bg-[#2E8B57] px-3 py-1.5 font-semibold text-white hover:bg-emerald-600 disabled:opacity-50"
              >
                Siguiente: Parrilla Horaria
              </button>
            </div>
          </>
        )}

        {subTab === 'campaigns' && (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold text-slate-950 dark:text-white">
                Conector Ad-Server Externo y Triggers SCTE-35
              </span>
              <span className="text-slate-400">|</span>
              <span
                className={`rounded px-2 py-0.5 font-mono text-[11px] font-bold ${
                  draftConnector.mode === 'external_api' && draftConnector.enabled
                    ? 'bg-emerald-600 text-white'
                    : 'bg-blue-600 text-white'
                }`}
              >
                {draftConnector.mode === 'external_api' && draftConnector.enabled
                  ? 'HTTP Ad-Decision API'
                  : 'SSAI Passthrough SCTE-35'}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={onDownloadAdBundle}
                className="inline-flex items-center gap-1 rounded border border-slate-400 dark:border-slate-500 bg-slate-100 dark:bg-[#232A36] px-2.5 py-1.5 font-semibold text-slate-800 dark:text-slate-100 hover:bg-slate-200 dark:hover:bg-[#2D3545]"
              >
                <Download className="h-3.5 w-3.5" />
                Exportar Bundle Ad Externo
              </button>
              <button
                type="button"
                disabled={busy || state.ad.pods.length === 0}
                onClick={() => state.ad.pods[0] && onServeAdTest(state.ad.pods[0].id)}
                className="inline-flex items-center gap-1 rounded bg-amber-500 px-3 py-1.5 font-semibold text-slate-950 hover:bg-amber-400"
              >
                <Zap className="h-3.5 w-3.5" />
                Simular Disparo SCTE-35
              </button>
              <button
                type="button"
                onClick={() => {
                  createNewPod();
                  onChangeSubTab('pods');
                }}
                className="rounded bg-[#2E8B57] px-3 py-1.5 font-semibold text-white hover:bg-emerald-600"
              >
                + Nueva Ventana Avail
              </button>
            </div>
          </>
        )}
      </div>

      {/* SCREEN 3: AD POD BUILDER (03_ad_pod_builder) */}
      {subTab === 'pods' && (
        <div className="flex-1 min-h-0 flex flex-col gap-2 lg:overflow-hidden">
          {/* Top Full-Width Pod Timeline (al final visualmente, order-2) */}
          <div className="order-2 shrink-0 overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-[#F4F7FB] dark:bg-[#0F141C] text-slate-900 dark:text-slate-100">
            <div className="flex flex-wrap items-center justify-between gap-2 bg-[#DFE5EE] dark:bg-[#161D28] px-3 py-1.5 text-[11px] font-bold text-slate-900 dark:text-slate-100 border-b border-slate-300 dark:border-[#232D3E]">
              <span className="uppercase tracking-wider">
                Mesa de Trabajo (00:00 - {formatDuration(podWorkspaceSec)}) · se guardan{' '}
                {formatDuration(draftPod.targetDurationSec)}
              </span>
              <div className="flex items-center gap-3 font-mono tabular-nums">
                <span>
                  Total Actual: {formatDuration(podMath.actualSec)} (Objetivo: {formatDuration(draftPod.targetDurationSec)})
                </span>
                {podMath.overflowSec > 0 ? (
                  <span className="rounded-[3px] bg-red-600 px-2 py-0.5 text-white">
                    Exceso +{podMath.overflowSec}s
                  </span>
                ) : (
                  <span className="rounded-[3px] bg-[#2E8B57] px-2 py-0.5 text-white">
                    Cierre Exacto {formatDuration(draftPod.targetDurationSec)} ({draftPod.targetDurationSec}s)
                  </span>
                )}
                <label className="flex items-center gap-1.5 font-sans font-normal normal-case">
                  <span className="text-[10px] text-slate-500 dark:text-slate-400">Zoom</span>
                  <input
                    type="range"
                    min={1}
                    max={8}
                    step={0.5}
                    value={podZoom}
                    onChange={(e) => setPodZoom(Number(e.target.value))}
                    className="w-24 accent-[#2F6FED]"
                    title="Zoom de la timeline"
                  />
                  <span className="font-mono text-[10px] tabular-nums">{podZoom.toFixed(1)}x</span>
                </label>
                <button
                  type="button"
                  onClick={() => setPodSnap((v) => !v)}
                  title="Imán: pega los bordes a la aguja y a otros clips"
                  className={`inline-flex items-center gap-1 rounded-[3px] border px-2 py-0.5 text-[10px] font-semibold ${
                    podSnap
                      ? 'border-amber-500 bg-amber-500 text-slate-950'
                      : 'border-slate-400 dark:border-[#2C384D] text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-[#1F293A]'
                  }`}
                >
                  <Magnet className="h-3 w-3" /> Imán
                </button>
              </div>
            </div>

            <div className="bg-[#E8EDF4] dark:bg-[#0B0F16] p-3 space-y-2">
              <div className="overflow-x-auto">
                <div
                  className="space-y-2"
                  style={{ width: `${podZoom * 100}%`, minWidth: '100%', paddingRight: '50px' }}
                >
              {/* Ruler: superficie de la aguja (clic o arrastre en cualquier punto) */}
              <div
                className="relative flex cursor-pointer touch-none justify-between pb-2.5 font-mono text-[11px] text-slate-700 dark:text-slate-300 tabular-nums border-b border-slate-400 dark:border-[#232D3E]"
                onPointerDown={(e) => {
                  e.preventDefault();
                  seekFromRulerEvent(e);
                  try {
                    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
                  } catch {
                    // sin captura el arrastre sigue funcionando dentro del reglo
                  }
                }}
                onPointerMove={(e) => {
                  if (e.buttons === 1) seekFromRulerEvent(e);
                }}
              >
                {[0, 0.167, 0.333, 0.5, 0.667, 0.833, 1].map((frac, idx) => {
                  const sec = Math.round(podWorkspaceSec * frac);
                  return (
                    <span key={idx} className="whitespace-nowrap">
                      {formatDuration(sec)}
                      <span className="ml-1 text-[9px] opacity-60">{framesOf(sec)}f</span>
                    </span>
                  );
                })}
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute -bottom-2 z-20 h-4 w-4 -translate-x-1/2 rounded-full border-2 border-white bg-red-500 shadow-md"
                  style={{
                    left: `${Math.min(100, Math.max(0, (podPlayheadSec / Math.max(1, podWorkspaceSec)) * 100))}%`,
                  }}
                />
              </div>

              {/* Timeline proporcional de la tanda */}
              <div
                data-pod-track
                className="relative flex h-22 w-full items-stretch overflow-hidden rounded-[3px] border border-slate-400 dark:border-[#232D3E] bg-[#DCE3EE] dark:bg-[#070A0F]"
                style={{
                  // Rejilla de la timeline (visible en los huecos y, con la capa
                  // de abajo, también por encima de los clips).
                  backgroundImage: podGridBg,
                }}
                onPointerDown={(e) => {
                  // Clic en el vacío de la pista (fuera de todo clip): se
                  // deselecciona. La aguja no se mueve.
                  if ((e.target as HTMLElement).closest('[data-pod-clip]')) return;
                  setSelectedPodItemId(null);
                }}
              >
                {draftPod.items.map((item) => {
                  const asset = state.sources.find((a) => a.id === item.assetId);
                  const bgClass =
                    item.role === 'bumper'
                      ? 'bg-[#7FB3C8] text-slate-950 border-[#5B8FA3]'
                      : item.role === 'promo'
                        ? 'bg-[#133B5C] text-white border-[#0C273D]'
                        : 'bg-[#3C74B1] text-white border-[#2A5482]';
                  return (
                    <div
                      key={item.id}
                      data-pod-clip
                      style={{
                        left: `${((podPositions[item.id] ?? 0) / podWorkspaceSec) * 100}%`,
                        width: `${(item.durationSec / podWorkspaceSec) * 100}%`,
                      }}
                      className={`absolute top-0 bottom-0 flex min-w-0 cursor-grab select-none flex-col justify-between overflow-hidden rounded border p-1 text-[10px] font-semibold active:cursor-grabbing ${
                        selectedPodItemId === item.id ? 'z-[6] ring-2 ring-inset ring-white' : ''
                      } ${bgClass}`}
                      title={`${item.title} · ${formatDuration(item.durationSec)}`}
                      onPointerDown={(e) => {
                        // El bloque que se toca pasa a ser el clip en edición.
                        setSelectedPodItemId(item.id);
                        // El botón × maneja su propio gesto: si capturamos el puntero
                        // aquí, el clic de borrado nunca le llega al botón.
                        if ((e.target as HTMLElement).closest('button')) return;
                        const track = (e.currentTarget as HTMLElement).closest('[data-pod-track]') as HTMLElement | null;
                        podDragRef.current = {
                          id: item.id,
                          startX: e.clientX,
                          startPos: podPositions[item.id] ?? 0,
                          trackWidth: track ? track.getBoundingClientRect().width : 1,
                        };
                        try {
                          (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
                        } catch {
                          // sin captura el arrastre sigue funcionando dentro del bloque
                        }
                      }}
                      onPointerMove={(e) => {
                        const dr = podDragRef.current;
                        if (!dr || dr.id !== item.id || e.buttons !== 1) return;
                        const deltaSec = ((e.clientX - dr.startX) / Math.max(1, dr.trackWidth)) * podWorkspaceSec;
                        let next = Math.max(0, Math.min(podWorkspaceSec - item.durationSec, dr.startPos + deltaSec));
                        // Imán a las fronteras de los otros clips (2 s de tolerancia).
                        let bestEdge: number | null = null;
                        let bestDist = 2;
                        for (const other of draftPod.items) {
                          if (other.id === item.id) continue;
                          const op = podPositions[other.id] ?? 0;
                          for (const edge of [op, op + other.durationSec]) {
                            const d = Math.abs(next - edge);
                            if (d < bestDist) {
                              bestDist = d;
                              bestEdge = edge;
                            }
                          }
                        }
                        if (podSnap && bestEdge !== null) next = bestEdge;
                        if (podSnap) next = snapToPlayhead(next, 2);
                        // Nunca solapar otro clip: se acota entre sus bordes.
                        const { prevEnd, nextStart } = neighborEdges(item.id, next);
                        next = snapFrames(Math.max(prevEnd, Math.min(nextStart - item.durationSec, next)));
                        setPodPositions((p) => ({ ...p, [item.id]: Math.round(next * 10) / 10 }));
                      }}
                      onPointerUp={() => {
                        podDragRef.current = null;
                      }}
                    >
                      <div className="flex items-start justify-between gap-1">
                        <span className="truncate">
                          [{item.title}: {formatDuration(item.durationSec)}
                          {(item.inSec ?? 0) > 0 ? ` @${formatDuration(item.inSec ?? 0)}` : ''}]
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            setDraftPod((p) => ({
                              ...p,
                              items: p.items.filter((i) => i.id !== item.id),
                            }))
                          }
                          className="relative z-10 rounded bg-black/25 px-1 text-[10px] hover:bg-red-600 hover:text-white shrink-0"
                          title="Quitar de tanda"
                        >
                          ×
                        </button>
                      </div>
                      <div className="flex items-end justify-between gap-1 mt-1 min-w-0">
                        <BroadcastThumbnail
                          asset={asset}
                          compact
                          className="h-9 w-16 rounded border border-black/25 shrink-0"
                        />
                        <Lock className="h-3 w-3 opacity-80 shrink-0" />
                      </div>
                      {/* Asas de recorte: borde izquierdo (entrada) y derecho (salida) */}
                      <div
                        className="absolute left-0 top-0 bottom-0 z-10 w-1.5 cursor-ew-resize bg-white/0 hover:bg-white/40"
                        title="Arrastra para recortar el inicio de este clip"
                        onPointerDown={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          const track = (e.currentTarget as HTMLElement).closest('[data-pod-track]') as HTMLElement | null;
                          trimRef.current = {
                            id: item.id,
                            edge: 'left',
                            startX: e.clientX,
                            startDur: item.durationSec,
                            startIn: item.inSec ?? 0,
                            startPos: podPositions[item.id] ?? 0,
                            trackWidth: track ? track.getBoundingClientRect().width : 1,
                          };
                          try {
                            (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
                          } catch {
                            // sin captura el recorte sigue funcionando dentro del asa
                          }
                        }}
                        onPointerMove={(e) => {
                          const tr = trimRef.current;
                          if (!tr || tr.id !== item.id || tr.edge !== 'left' || e.buttons !== 1) return;
                          const deltaSec =
                            ((e.clientX - tr.startX) / Math.max(1, tr.trackWidth)) * podWorkspaceSec;
                          const maxIn = tr.startIn + tr.startDur - 0.5;
                          const { prevEnd } = neighborEdges(item.id, tr.startPos);
                          const minIn = Math.max(0, tr.startIn - (tr.startPos - prevEnd));
                          const rawIn = Math.max(minIn, Math.min(maxIn, Math.round((tr.startIn + deltaSec) * 10) / 10));
                          // Imán a la aguja: el nuevo inicio se pega a la línea roja.
                          const snappedStart = snapToPlayhead(tr.startPos + (rawIn - tr.startIn));
                          const nextIn = snapFrames(
                            Math.max(
                              minIn,
                              Math.min(maxIn, Math.round((tr.startIn + (snappedStart - tr.startPos)) * 10) / 10)
                            )
                          );
                          const nextDur = snapFrames(
                            Math.max(0.5, Math.round((tr.startDur - (nextIn - tr.startIn)) * 10) / 10)
                          );
                          setDraftPod((p) => ({
                            ...p,
                            items: p.items.map((i) =>
                              i.id === item.id ? { ...i, inSec: nextIn, durationSec: nextDur } : i
                            ),
                          }));
                          // El borde izquierdo se mueve con el mouse: el clip se desplaza
                          // a la derecha y deja hueco, su extremo derecho queda fijo.
                          const deltaIn = Math.round((nextIn - tr.startIn) * 10) / 10;
                          setPodPositions((p) => ({
                            ...p,
                            [item.id]: Math.max(0, Math.round((tr.startPos + deltaIn) * 10) / 10),
                          }));
                        }}
                        onPointerUp={() => {
                          trimRef.current = null;
                          // Al soltar, el monitor salta al nuevo punto de entrada.
                          if (item.id === selectedPodItemId) {
                            const cur = draftPod.items.find((i) => i.id === item.id);
                            seekVideoTo(cur?.inSec ?? 0);
                          }
                        }}
                      />
                      <div
                        className="absolute right-0 top-0 bottom-0 z-10 w-1.5 cursor-ew-resize bg-white/0 hover:bg-white/40"
                        title="Arrastra para recortar el final de este clip"
                        onPointerDown={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          const track = (e.currentTarget as HTMLElement).closest('[data-pod-track]') as HTMLElement | null;
                          trimRef.current = {
                            id: item.id,
                            edge: 'right',
                            startX: e.clientX,
                            startDur: item.durationSec,
                            startIn: item.inSec ?? 0,
                            startPos: podPositions[item.id] ?? 0,
                            trackWidth: track ? track.getBoundingClientRect().width : 1,
                          };
                          try {
                            (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
                          } catch {
                            // sin captura el recorte sigue funcionando dentro del asa
                          }
                        }}
                        onPointerMove={(e) => {
                          const tr = trimRef.current;
                          if (!tr || tr.id !== item.id || tr.edge !== 'right' || e.buttons !== 1) return;
                          const deltaSec =
                            ((e.clientX - tr.startX) / Math.max(1, tr.trackWidth)) * podWorkspaceSec;
                          const { nextStart } = neighborEdges(item.id, tr.startPos);
                          const maxBySpace = Math.max(0.5, nextStart - tr.startPos);
                          const maxDur = Math.max(
                            0.5,
                            Math.min((asset?.durationSec ?? 3600) - tr.startIn, maxBySpace)
                          );
                          const rawDur = Math.max(0.5, Math.min(maxDur, Math.round((tr.startDur + deltaSec) * 10) / 10));
                          // Imán a la aguja: el extremo final se pega a la línea roja.
                          const snappedEdge = snapToPlayhead(tr.startPos + rawDur);
                          const next = snapFrames(
                            Math.max(0.5, Math.min(maxDur, Math.round((snappedEdge - tr.startPos) * 10) / 10))
                          );
                          setDraftPod((p) => ({
                            ...p,
                            items: p.items.map((i) => (i.id === item.id ? { ...i, durationSec: next } : i)),
                          }));
                        }}
                        onPointerUp={() => {
                          trimRef.current = null;
                        }}
                      />
                    </div>
                  );
                })}

                {/* Límite de guardado: lo que quede a la derecha no entra en la tanda */}
                <div
                  className="pointer-events-none absolute inset-y-0 z-10 border-l-2 border-dashed border-amber-500/80"
                  style={{ left: `${(draftPod.targetDurationSec / podWorkspaceSec) * 100}%` }}
                  title={`Límite de la tanda: ${formatDuration(draftPod.targetDurationSec)}`}
                />
                <div
                  className="pointer-events-none absolute inset-y-0 right-0 bg-black/30"
                  style={{ left: `${(draftPod.targetDurationSec / podWorkspaceSec) * 100}%` }}
                />

                {/* Rejilla por encima de los clips (4 s / 30 s) con mezcla difference */}
                <div
                  className="pointer-events-none absolute inset-0 z-[5] mix-blend-difference"
                  style={{ backgroundImage: podGridOverlayBg }}
                />

                {/* Aguja de reproduccion: solo la linea (el nodo vive en el reglo) */}
                <div
                  className="pointer-events-none absolute inset-y-0 z-10 w-[2px] bg-red-500"
                  style={{
                    left: `${Math.min(100, Math.max(0, (podPlayheadSec / Math.max(1, podWorkspaceSec)) * 100))}%`,
                  }}
                />
              </div>
                </div>
              </div>
            </div>
          </div>

          {/* Bottom Split: Library + Pod Rules */}
          <div className="order-1 flex-1 min-h-0 grid grid-cols-1 gap-2 lg:grid-cols-12 lg:overflow-hidden">
            {/* Columna izquierda: tandas creadas / editor de la tanda */}
            <div className="lg:col-span-6 flex flex-col gap-2 min-h-0">
              <div className="shrink-0 flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setPodLeftTab('tandas')}
                  className={`rounded-[3px] border px-2.5 py-1 text-[11px] font-semibold ${
                    podLeftTab === 'tandas'
                      ? 'border-[#2F6FED] bg-[#2F6FED] text-white'
                      : 'border-slate-400 dark:border-[#2C384D] text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#1F293A]'
                  }`}
                >
                  Tandas ({state.ad.pods.length})
                </button>
                <button
                  type="button"
                  onClick={() => setPodLeftTab('editor')}
                  className={`rounded-[3px] border px-2.5 py-1 text-[11px] font-semibold ${
                    podLeftTab === 'editor'
                      ? 'border-[#2F6FED] bg-[#2F6FED] text-white'
                      : 'border-slate-400 dark:border-[#2C384D] text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#1F293A]'
                  }`}
                >
                  Editor de la Tanda
                </button>
              </div>

              {podLeftTab === 'tandas' ? (
                <>
                  <div className="shrink-0 rounded-[3px] border border-emerald-300 dark:border-emerald-900 bg-emerald-50 dark:bg-emerald-950/30 px-3 py-1.5 text-[11px] text-emerald-900 dark:text-emerald-200">
                    El player oficial usa el pool del módulo externo y la URL de decisión de esta ventana.
                    La lista de spots de abajo es legacy para <span className="font-mono">live.m3u8</span>.
                    <a
                      href="/admodule/"
                      target="_blank"
                      rel="noreferrer"
                      className="ml-1 font-semibold underline"
                    >
                      Abrir módulo
                    </a>
                  </div>
                  <div className="shrink-0 flex flex-wrap items-center gap-2 rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-white dark:bg-[#131924] px-3 py-2 text-xs text-slate-700 dark:text-slate-200">
                    <select
                      value={draftPod.id}
                      onChange={(e) => {
                        if (e.target.value === '__new__') createNewPod();
                        else setSelectedPodId(e.target.value);
                      }}
                      className="rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2 py-1 text-xs font-semibold text-slate-900 dark:text-slate-100"
                    >
                      {!state.ad.pods.some((p) => p.id === draftPod.id) && (
                        <option value={draftPod.id}>{draftPod.name} (borrador nuevo)</option>
                      )}
                      {state.ad.pods.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name} ({p.targetDurationSec}s)
                        </option>
                      ))}
                      <option value="__new__">+ Crear Nueva Ventana Avail</option>
                    </select>
                    <input
                      type="text"
                      value={draftPod.name}
                      onChange={(e) => setDraftPod((p) => ({ ...p, name: e.target.value }))}
                      className="min-w-0 flex-1 rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2.5 py-1 text-xs font-medium text-slate-900 dark:text-slate-100"
                    />
                    <input
                      type="number"
                      min={4}
                      max={3600}
                      step={1}
                      value={draftPod.targetDurationSec}
                      onChange={(e) =>
                        setDraftPod((p) => ({
                          ...p,
                          targetDurationSec: Math.max(0, Math.round(Number(e.target.value) || 0)),
                        }))
                      }
                      title="Duración objetivo de la tanda en segundos"
                      className="w-20 rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2 py-1 font-mono text-xs font-semibold text-slate-900 dark:text-slate-100 tabular-nums"
                    />
                    <span className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">seg</span>
                    <input
                      type="text"
                      value={draftPod.decisionUrl ?? ''}
                      onChange={(e) =>
                        setDraftPod((p) => ({
                          ...p,
                          decisionUrl: e.target.value.trim() ? e.target.value : undefined,
                        }))
                      }
                      placeholder="URL de decisión propia (opcional)"
                      title="Endpoint /ad-decision de esta ventana. Vacío: usa el conector global."
                      className="min-w-[220px] flex-1 rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2 py-1 font-mono text-[11px] text-slate-900 dark:text-slate-100"
                    />
                    <button
                      type="button"
                      disabled={busy}
                      onClick={savePodClamped}
                      className="rounded bg-[#2F6FED] px-3 py-1.5 font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
                    >
                      Guardar Avail
                    </button>
                    {podAirInfo && (
                      <span
                        className={`rounded px-2 py-1 font-mono text-[10px] font-semibold ${
                          podAirWarning
                            ? 'bg-amber-100 text-amber-900 border border-amber-500/60 dark:bg-amber-950/50 dark:text-amber-200'
                            : 'bg-slate-100 text-slate-600 border border-slate-300 dark:bg-[#1B2433] dark:text-slate-300 dark:border-[#2C384D]'
                        }`}
                        title={
                          podAirWarning
                            ? `Editar ahora obliga a regenerar ~${podAirInfo.estSegments} segmentos (~${Math.max(1, Math.round(podAirInfo.estWarmSec / 60))} min). El precalentado actual se descarta.`
                            : 'Hay margen para editar y volver a precalentar la tanda.'
                        }
                      >
                        {podAirWarning ? '⚠ ' : ''}
                        Aire en {Math.max(0, Math.round(podAirInfo.leadSec / 60))} min
                        {podAirWarning
                          ? ` · regenerar ~${Math.max(1, Math.round(podAirInfo.estWarmSec / 60))} min`
                          : ''}
                      </span>
                    )}
                    <button
                      type="button"
                      disabled={cacheBusy}
                      onClick={async () => {
                        if (
                          !window.confirm(
                            '¿Limpiar la caché de segmentos HLS?\n\nSólo se borran los segmentos YA EMITIDOS: lo que está al aire y la próxima tanda precalentada se conservan para no cortar la señal.'
                          )
                        )
                          return;
                        setCacheBusy(true);
                        try {
                          const res = await playoutApi.clearHlsCache();
                          setCacheNotice(`Caché: ${res.deleted} borrados, ${res.kept} conservados`);
                        } catch {
                          setCacheNotice('No se pudo limpiar');
                        } finally {
                          setCacheBusy(false);
                          window.setTimeout(() => setCacheNotice(null), 4000);
                        }
                      }}
                      title="Borra los segmentos HLS generados para que se regeneren con el código actual"
                      className="rounded border border-slate-400 dark:border-[#2C384D] px-2.5 py-1.5 font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#1F293A] disabled:opacity-50"
                    >
                      {cacheBusy ? 'Limpiando…' : (cacheNotice ?? 'Limpiar caché')}
                    </button>
                  </div>

                  {(() => {
                    const entry = poolSync?.pools.find((p) => p.id === draftPod.id);
                    const reachable = poolSync?.reachable;
                    const moduleCount = entry?.module.length ?? 0;
                    const expectedCount = entry?.expected.length ?? 0;
                    const tone = !poolSync
                      ? 'border-slate-300 dark:border-[#2C384D] bg-white dark:bg-[#131924] text-slate-600 dark:text-slate-300'
                      : !reachable
                        ? 'border-red-400 bg-red-50 dark:bg-red-950/30 text-red-800 dark:text-red-200'
                        : !entry || !entry.found
                          ? 'border-amber-400 bg-amber-50 dark:bg-amber-950/30 text-amber-900 dark:text-amber-200'
                          : entry.mode === 'rotation'
                            ? 'border-slate-400 bg-slate-100 dark:bg-[#1B2433] text-slate-700 dark:text-slate-200'
                            : entry.synced
                              ? 'border-emerald-400 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-800 dark:text-emerald-200'
                              : 'border-amber-400 bg-amber-50 dark:bg-amber-950/30 text-amber-900 dark:text-amber-200';
                    const label = !poolSync
                      ? 'Consultando el módulo…'
                      : !reachable
                        ? poolSync.reason || 'Módulo no disponible'
                        : !entry || !entry.found
                          ? 'El módulo aún no tiene esta tanda'
                          : entry.mode === 'rotation'
                            ? 'Módulo en rotación: el orden del editor no se aplica'
                            : entry.synced
                              ? 'Orden sincronizado con el módulo'
                              : 'El módulo tiene otro orden';
                    return (
                      <div className={`shrink-0 rounded-[3px] border px-3 py-2 text-[11px] ${tone}`}>
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold">{label}</span>
                          {entry && (
                            <span className="font-mono tabular-nums">
                              PUIG {expectedCount} · módulo {moduleCount}
                            </span>
                          )}
                          {entry?.syncedAt && (
                            <span className="opacity-80">
                              sync {new Date(entry.syncedAt).toLocaleTimeString('es')}
                            </span>
                          )}
                          {entry && entry.found && entry.missingInModule.length > 0 && (
                            <span className="font-semibold">
                              faltan {entry.missingInModule.length} por importar
                            </span>
                          )}
                          {entry && entry.extraInModule.length > 0 && (
                            <span>sobran {entry.extraInModule.length} en el módulo</span>
                          )}
                          <button
                            type="button"
                            onClick={() => void refreshPoolSync()}
                            className="ml-auto inline-flex items-center gap-1 rounded border border-current px-2 py-0.5 font-semibold"
                          >
                            <RefreshCw className="h-3 w-3" /> Verificar
                          </button>
                          {entry && reachable && (!entry.found || (entry.mode === 'ordered' && !entry.synced)) && (
                            <button
                              type="button"
                              disabled={poolSyncBusy}
                              onClick={() => void pushPoolOrder()}
                              className="rounded bg-[#2F6FED] px-2 py-0.5 font-semibold text-white disabled:opacity-50"
                            >
                              {poolSyncBusy
                                ? 'Enviando…'
                                : entry.found
                                  ? 'Reenviar orden'
                                  : 'Reenviar tanda'}
                            </button>
                          )}
                        </div>
                        {entry && !entry.found && (
                          <div className="mt-1 leading-snug opacity-90">
                            Se importa sola al guardar. Si acabas de crearla y todavía no
                            aparece, pulsa «Reenviar tanda»; mientras falte, la pausa no
                            puede emitir sus spots.
                          </div>
                        )}
                        {entry && !entry.synced && entry.mode === 'ordered' && (
                          <details className="mt-1">
                            <summary className="cursor-pointer opacity-80">
                              Ver posición actual en el módulo
                            </summary>
                            <ol className="mt-1 grid gap-0.5 font-mono text-[10px] sm:grid-cols-2">
                              {entry.module.map((item, index) => (
                                <li key={`${item.id}-${index}`} className="truncate">
                                  <span className="inline-block w-5 text-right opacity-70">
                                    {index + 1}.
                                  </span>{' '}
                                  {item.title}
                                </li>
                              ))}
                              {entry.module.length === 0 && <li className="opacity-70">(vacío)</li>}
                            </ol>
                            {entry.missingInModule.length > 0 && (
                              <div className="mt-1">
                                Sin importar:{' '}
                                {entry.expected
                                  .filter((item) => entry.missingInModule.includes(item.id))
                                  .map((item) => item.title)
                                  .join(', ')}
                              </div>
                            )}
                          </details>
                        )}
                      </div>
                    );
                  })()}

                  <div className="flex-1 min-h-0 overflow-y-auto rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-white dark:bg-[#0B0F16] divide-y divide-slate-200 dark:divide-[#1B2433]">
                    {state.ad.pods.map((pod) => (
                      <div
                        key={pod.id}
                        onClick={() => {
                          setSelectedPodId(pod.id);
                          setPodLeftTab('editor');
                        }}
                        className={`cursor-pointer px-3 py-2 hover:bg-slate-100 dark:hover:bg-[#171F2C] ${
                          draftPod.id === pod.id ? 'bg-[#2F6FED]/10' : ''
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate text-[11px] font-semibold text-slate-900 dark:text-slate-100">
                            {pod.name}
                          </span>
                          <span className="shrink-0 font-mono text-[10px] tabular-nums text-slate-500 dark:text-slate-400">
                            {formatDuration(pod.targetDurationSec)}
                          </span>
                        </div>
                        <div className="font-mono text-[10px] text-slate-500 dark:text-slate-400">
                          {pod.items.length} clips · SCTE #{pod.scte35.spliceEventId}
                        </div>
                      </div>
                    ))}
                  </div>
                </>
              ) : (
                <>
              <div className="flex flex-col min-h-0 overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-[#F4F7FB] dark:bg-[#0F141C] text-slate-900 dark:text-slate-100 lg:max-h-[38%]">
                <div className="shrink-0 flex items-center justify-between bg-[#DFE5EE] dark:bg-[#161D28] px-3 py-1.5 text-[11px] font-bold tracking-wider uppercase border-b border-slate-300 dark:border-[#232D3E]">
                  <span className="inline-flex items-center gap-1.5">
                    <Radio className="h-3.5 w-3.5" /> Playlist de la Tanda ({draftPod.items.length})
                  </span>
                  <div className="flex items-center gap-2 font-normal normal-case">
                    <button
                      type="button"
                      onClick={fillWithBlackSlate}
                      title="Rellena con el slate negro los frames que faltan para el objetivo"
                      className="rounded-[3px] border border-slate-400 dark:border-[#2C384D] px-1.5 py-0.5 text-[10px] font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#1F293A]"
                    >
                      Rellenar negro
                    </button>
                    <button
                      type="button"
                      onClick={fitPodToTargetFrames}
                      title="Reparte la diferencia en frames para cerrar exacto en el objetivo"
                      className="rounded-[3px] border border-slate-400 dark:border-[#2C384D] px-1.5 py-0.5 text-[10px] font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#1F293A]"
                    >
                      Cerrar al frame
                    </button>
                    <button
                      type="button"
                      onClick={compactClips}
                      title="Cierra los huecos: los clips quedan consecutivos desde el inicio"
                      className="rounded-[3px] border border-slate-400 dark:border-[#2C384D] px-1.5 py-0.5 text-[10px] font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#1F293A]"
                    >
                      Compactar
                    </button>
                    <span className="font-mono text-[10px] tabular-nums text-slate-600 dark:text-slate-400">
                      {formatDuration(podMath.actualSec)} · {framesOf(podMath.actualSec)}f / {formatDuration(draftPod.targetDurationSec)} · {framesOf(draftPod.targetDurationSec)}f
                    </span>
                  </div>
                </div>
                <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-slate-200 dark:divide-[#1B2433]">
                  {draftPod.items.length === 0 && (
                    <div className="px-3 py-4 text-[11px] text-slate-500 dark:text-slate-400">
                      La tanda está vacía: añade clips desde la librería.
                    </div>
                  )}
                  {draftPod.items.map((item) => {
                    const asset = state.sources.find((a) => a.id === item.assetId);
                    return (
                      <div
                        key={item.id}
                        onClick={() => setSelectedPodItemId(item.id)}
                        className={`flex cursor-pointer items-center gap-2 px-2.5 py-1.5 ${
                          selectedPodItemId === item.id ? 'bg-[#2F6FED]/15' : 'hover:bg-slate-100 dark:hover:bg-[#171F2C]'
                        }`}
                      >
                        <BroadcastThumbnail
                          asset={asset}
                          compact
                          className="h-7 w-12 shrink-0 rounded border border-slate-400 dark:border-slate-600"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[11px] font-semibold text-slate-900 dark:text-slate-100">
                            {item.title}
                          </div>
                          <div className="font-mono text-[10px] tabular-nums text-slate-500 dark:text-slate-400">
                            {item.role} ·{' '}
                            {(item.inSec ?? 0) > 0
                              ? `${formatDuration(item.inSec ?? 0)}→${formatDuration((item.inSec ?? 0) + item.durationSec)}`
                              : formatDuration(item.durationSec)}{' '}
                            · {framesOf(item.durationSec)}f
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-0.5">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              moveClip(item.id, -1);
                            }}
                            className="rounded px-1 text-[11px] hover:bg-slate-300 dark:hover:bg-white/20"
                            title="Mover antes (subir)"
                          >
                            ↑
                          </button>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              moveClip(item.id, 1);
                            }}
                            className="rounded px-1 text-[11px] hover:bg-slate-300 dark:hover:bg-white/20"
                            title="Mover después (bajar)"
                          >
                            ↓
                          </button>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setDraftPod((p) => ({ ...p, items: p.items.filter((i) => i.id !== item.id) }));
                              if (selectedPodItemId === item.id) setSelectedPodItemId(null);
                            }}
                            className="rounded bg-black/10 px-1.5 text-[11px] hover:bg-red-600 hover:text-white dark:bg-white/10"
                            title="Quitar de la tanda"
                          >
                            ×
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Commercials, Promos & Slates Library */}
              <div className="flex-1 flex flex-col min-h-0 overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-[#F4F7FB] dark:bg-[#0F141C] text-slate-900 dark:text-slate-100">
              <div className="shrink-0 flex items-center justify-between bg-[#DFE5EE] dark:bg-[#161D28] px-3 py-1.5 text-[11px] font-bold tracking-wider text-slate-900 dark:text-slate-100 uppercase border-b border-slate-300 dark:border-[#232D3E]">
                <span>Librería de Comerciales, Promos y Slates</span>
              </div>

              <div className="flex-1 min-h-0 flex flex-col p-3 gap-2 text-xs overflow-hidden">
                <div className="shrink-0 flex flex-wrap items-center gap-2">
                  <div className="relative flex-1 min-w-[160px]">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500 dark:text-slate-400" />
                    <input
                      type="text"
                      value={podLibSearch}
                      onChange={(e) => setPodLibSearch(e.target.value)}
                      placeholder="Buscar medio..."
                      className="w-full rounded-[3px] border border-slate-400 dark:border-[#2C384D] bg-white dark:bg-[#0B0F16] py-1 pl-8 pr-2 text-slate-900 dark:text-slate-100"
                    />
                  </div>
                  <select
                    value={podLibFilter}
                    onChange={(e) => setPodLibFilter(e.target.value as typeof podLibFilter)}
                    className="rounded-[3px] border border-slate-400 dark:border-[#2C384D] bg-slate-100 dark:bg-[#0B0F16] px-2.5 py-1 font-medium text-slate-900 dark:text-slate-100"
                  >
                    <option value="ads_promos">Comerciales y Promos</option>
                    <option value="bumpers">Bumpers y Slates</option>
                    <option value="all">Todos los Medios</option>
                  </select>
                </div>

                {podAddNotice && (
                  <div className="shrink-0 rounded-[3px] border border-amber-400 bg-amber-50 px-2 py-1 text-[11px] font-medium text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-200">
                    {podAddNotice}
                  </div>
                )}

                <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-slate-200 dark:divide-[#1B2433] rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-white dark:bg-[#0B0F16]">
                  {podLibraryItems.map((asset) => {
                    const inUse = draftPod.items.some((i) => i.assetId === asset.id);
                    return (
                      <div key={asset.id} className="flex items-center justify-between gap-2 px-2.5 py-2">
                        <div className="flex items-center gap-2.5 min-w-0">
                          <BroadcastThumbnail
                            asset={asset}
                            compact
                            className="h-8 w-14 rounded border border-slate-400 dark:border-slate-600 shrink-0"
                          />
                          <div className="min-w-0">
                            <div className="font-semibold text-slate-900 dark:text-slate-100 truncate">{asset.title}</div>
                            <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                              {formatDuration(asset.durationSec)} ({asset.durationSec}s) · {asset.kind}
                              {inUse ? ' · en uso' : ''}
                            </div>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => addAssetToPod(asset.id)}
                          className="rounded border border-slate-500 bg-[#626C7C] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-slate-700 shrink-0"
                        >
                          + Añadir
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
                </>
              )}
            </div>

            {/* Columna derecha: monitor de la tanda + reglas */}
            <div className="lg:col-span-6 flex flex-col gap-2 min-h-0">
              <div className="flex flex-col overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-[#F4F7FB] dark:bg-[#0F141C] text-slate-900 dark:text-slate-100">
                <div className="shrink-0 flex items-center justify-between gap-2 bg-[#DFE5EE] dark:bg-[#161D28] px-3 py-1.5 text-[11px] font-bold tracking-wider uppercase border-b border-slate-300 dark:border-[#232D3E]">
                  <span className="inline-flex items-center gap-1.5">
                    <Tv className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" /> Monitor de la Tanda
                  </span>
                  <span className="truncate font-mono text-[10px] font-normal normal-case text-slate-600 dark:text-slate-400">
                    {podMonitorItem ? podMonitorItem.title : 'sin clip bajo la aguja'}
                  </span>
                </div>
                <div className="bg-[#EDF1F7] p-2 dark:bg-[#0B0F16] space-y-1.5">
                  <div className="relative">
                    <video
                      ref={podVideoRef}
                      playsInline
                      className="aspect-video w-full rounded-[3px] border border-slate-400 dark:border-[#2C384D] bg-black object-contain"
                    />
                    {!podPlayheadItem && (
                      <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center rounded-[3px] bg-black font-mono text-[11px] text-slate-500">
                        <span className="text-[13px] font-bold text-slate-400">HUECO</span>
                        <span>
                          {formatDuration(podPlayheadSec)} · sin clip
                        </span>
                      </div>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <div className="inline-flex items-center gap-0.5 rounded-[3px] border border-slate-400 dark:border-[#2C384D] p-0.5">
                      <button
                        type="button"
                        onClick={() => jumpToClipEdge('start')}
                        disabled={podOrderedItems.length === 0}
                        className={stepCls}
                        title="Ir al inicio del clip"
                      >
                        ⏮
                      </button>
                      <button type="button" onClick={() => stepPod(-5)} disabled={!podMonitorAsset} className={stepCls} title="5 s atrás">⏪5s</button>
                      <button type="button" onClick={() => stepPod(-1)} disabled={!podMonitorAsset} className={stepCls} title="1 s atrás">◀1s</button>
                      <button type="button" onClick={() => stepPod(-1 / podFps)} disabled={!podMonitorAsset} className={stepCls} title="Frame anterior">◀f</button>
                      <button
                        type="button"
                        onClick={togglePodPlay}
                        disabled={!podMonitorAsset}
                        className="rounded-[3px] bg-[#2F6FED] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
                      >
                        {podPlaying ? '❚❚ Pausa' : '▶ Play'}
                      </button>
                      <button type="button" onClick={() => stepPod(1 / podFps)} disabled={!podMonitorAsset} className={stepCls} title="Frame siguiente">f▶</button>
                      <button type="button" onClick={() => stepPod(1)} disabled={!podMonitorAsset} className={stepCls} title="1 s adelante">1s▶</button>
                      <button type="button" onClick={() => stepPod(5)} disabled={!podMonitorAsset} className={stepCls} title="5 s adelante">5s⏩</button>
                      <button
                        type="button"
                        onClick={() => jumpToClipEdge('end')}
                        disabled={podOrderedItems.length === 0}
                        className={stepCls}
                        title="Ir al fin del clip"
                      >
                        ⏭
                      </button>
                      <span className="mx-1 h-4 w-px bg-slate-300 dark:bg-[#2C384D]" />
                      <button
                        type="button"
                        onClick={() => trimClipToPlayhead('left')}
                        disabled={!podTrimReady}
                        className={stepCls}
                        title="Tijeras: recorta el inicio del clip hasta la aguja"
                      >
                        ✂◀
                      </button>
                      <button
                        type="button"
                        onClick={() => trimClipToPlayhead('right')}
                        disabled={!podTrimReady}
                        className={stepCls}
                        title="Tijeras: recorta el final del clip hasta la aguja"
                      >
                        ▶✂
                      </button>
                    </div>
                    <span className="inline-flex items-center gap-1 rounded-[3px] border border-slate-400 dark:border-[#2C384D] px-1.5 py-0.5">
                      <button
                        type="button"
                        onClick={() => setPodMuted((m) => !m)}
                        className={stepCls}
                        title={podMuted ? 'Activar audio' : 'Silenciar audio'}
                      >
                        {podMuted || podVolume === 0 ? '🔇' : '🔊'}
                      </button>
                      <input
                        type="range"
                        min={0}
                        max={1}
                        step={0.02}
                        value={podMuted ? 0 : podVolume}
                        onChange={(e) => {
                          const val = Number(e.target.value);
                          setPodVolume(val);
                          if (val > 0) setPodMuted(false);
                        }}
                        className="h-1 w-16 accent-[#2F6FED]"
                        title={`Volumen ${Math.round((podMuted ? 0 : podVolume) * 100)}%`}
                      />
                    </span>
                    <input
                      type="text"
                      value={podSeekInput}
                      onChange={(e) => setPodSeekInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key !== 'Enter') return;
                        const v = parsePodTimecode(podSeekInput);
                        if (v !== null) seekPodTo(v);
                      }}
                      placeholder="ir a 00:01:05:12"
                      className="w-32 rounded-[3px] border border-slate-400 dark:border-[#2C384D] bg-white dark:bg-[#0B0F16] px-2 py-1 font-mono text-[10px] text-slate-900 dark:text-slate-100"
                      title="Timecode o segundos; Enter para saltar"
                    />
                    <span className="font-mono text-[10px] tabular-nums text-slate-600 dark:text-slate-400">
                      {podTimecode(podPlayheadSec)} / {podTimecode(draftPod.targetDurationSec)}
                    </span>
                    <span className="font-mono text-[10px] tabular-nums text-slate-500 dark:text-slate-400">
                      frame {Math.round(podPlayheadSec * podFps)} · {podFps} fps · restante{' '}
                      {formatDuration(Math.max(0, draftPod.targetDurationSec - podPlayheadSec))}
                    </span>
                    <span className="ml-auto truncate font-mono text-[10px] text-slate-500 dark:text-slate-400">
                      {selectedPodItem
                        ? `editando clip ${selectedPodIndex + 1}/${draftPod.items.length} · in ${formatDuration(selectedPodInSec)} · out ${formatDuration(selectedPodInSec + selectedPodContentDur)}`
                        : 'sin clip seleccionado'}
                    </span>
                  </div>
                </div>
              </div>

              {/* Pod Rules & Fallback Settings */}
            <div className="flex-1 flex flex-col min-h-0 overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-[#F4F7FB] dark:bg-[#0F141C] text-slate-900 dark:text-slate-100">
              <div className="shrink-0 flex items-center justify-between bg-[#DFE5EE] dark:bg-[#161D28] px-3 py-1.5 text-[11px] font-bold tracking-wider text-slate-900 dark:text-slate-100 uppercase border-b border-slate-300 dark:border-[#232D3E]">
                <span>Reglas de Tanda, SCTE-35 y Respaldo</span>
              </div>

              <div className="p-3.5 space-y-3 text-xs flex-1 min-h-0 overflow-y-auto flex flex-col justify-between">
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-slate-800 dark:text-slate-200">
                      Bloqueo Exacto de Tanda ({draftPod.targetDurationSec}s):
                    </span>
                    <button
                      type="button"
                      onClick={() => setDraftPod((p) => ({ ...p, exactLock: !(p.exactLock ?? true) }))}
                      className={`rounded-full px-3 py-0.5 text-[11px] font-bold text-white ${
                        draftPod.exactLock ?? true ? 'bg-[#2F6FED]' : 'bg-slate-500'
                      }`}
                    >
                      {draftPod.exactLock ?? true ? 'ON' : 'OFF'}
                    </button>
                  </div>

                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-slate-800 dark:text-slate-200">
                      Auto-Rellenar Segundos Faltantes con Slate:
                    </span>
                    <button
                      type="button"
                      onClick={() => setDraftPod((p) => ({ ...p, autoPadSlate: !(p.autoPadSlate ?? true) }))}
                      className={`rounded-full px-3 py-0.5 text-[11px] font-bold text-white ${
                        draftPod.autoPadSlate ?? true ? 'bg-[#2F6FED]' : 'bg-slate-500'
                      }`}
                    >
                      {draftPod.autoPadSlate ?? true ? 'ON' : 'OFF'}
                    </button>
                  </div>

                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-slate-800 dark:text-slate-200">
                      SCTE-35 Listo (CUE-OUT / CUE-IN):
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        setDraftPod((p) => ({ ...p, scte35: { ...p.scte35, enabled: !p.scte35.enabled } }))
                      }
                      className={`rounded-full px-3 py-0.5 text-[11px] font-bold text-white ${
                        draftPod.scte35.enabled ? 'bg-[#2F6FED]' : 'bg-slate-500'
                      }`}
                    >
                      {draftPod.scte35.enabled ? 'ON' : 'OFF'}
                    </button>
                  </div>

                  <div className="grid grid-cols-2 gap-2.5 pt-1">
                    <label className="block">
                      <span className="font-semibold text-slate-800 dark:text-slate-200">Splice Event ID:</span>
                      <input
                        type="number"
                        value={draftPod.scte35.spliceEventId}
                        onChange={(e) =>
                          setDraftPod((p) => ({
                            ...p,
                            scte35: { ...p.scte35, spliceEventId: Number(e.target.value) || 0 },
                          }))
                        }
                        className="mt-1 w-full rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2.5 py-1 font-mono text-slate-900 dark:text-slate-100 tabular-nums"
                      />
                    </label>
                    <label className="block">
                      <span className="font-semibold text-slate-800 dark:text-slate-200">UPID:</span>
                      <input
                        type="text"
                        value={draftPod.scte35.upid}
                        onChange={(e) =>
                          setDraftPod((p) => ({
                            ...p,
                            scte35: { ...p.scte35, upid: e.target.value },
                          }))
                        }
                        className="mt-1 w-full rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2.5 py-1 font-mono text-slate-900 dark:text-slate-100"
                      />
                    </label>
                  </div>

                  <div className="flex items-center justify-between gap-3">
                    <span className="font-semibold text-slate-800 dark:text-slate-200">Respaldo (Fallback):</span>
                    <select
                      value={draftPod.fallbackAssetId}
                      onChange={(e) => setDraftPod((p) => ({ ...p, fallbackAssetId: e.target.value }))}
                      className="flex-1 rounded border border-slate-400 dark:border-[#3A4354] bg-slate-100 dark:bg-[#131820] px-2.5 py-1 text-slate-900 dark:text-slate-100"
                    >
                      {state.sources
                        .filter((a) => (a.status ?? 'active') === 'active')
                        .map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.title}
                          </option>
                        ))}
                    </select>
                  </div>
                </div>

                <div className="border-t border-slate-300 dark:border-[#333C4D] pt-2.5 flex items-center justify-between">
                  <span className="font-semibold text-slate-800 dark:text-slate-200">Validación:</span>
                  {podMath.overflowSec > 0 ? (
                    <span className="inline-flex items-center gap-1 font-semibold text-red-700 dark:text-red-400">
                      <AlertTriangle className="h-3.5 w-3.5" />
                      Excede objetivo por {podMath.overflowSec}s
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 font-semibold text-[#2E8B57] dark:text-emerald-400">
                      <Check className="h-3.5 w-3.5" />
                      Cierre exacto ({formatDuration(draftPod.targetDurationSec)})
                    </span>
                  )}
                </div>
              </div>
            </div>
            </div>
          </div>
        </div>
      )}

      {/* SCREEN 4: PROGRAM & SCTE-35 BUILDER (04_programyscte35builder) */}
      {subTab === 'programs' && (
        <div className="flex-1 min-h-0 flex flex-col gap-2 lg:overflow-hidden">
          {reconciliation.findings.length > 0 && (
            <div className="shrink-0 rounded-[3px] border border-amber-300 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/20 px-3 py-1.5 text-[11px]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <AlertTriangle className="h-3.5 w-3.5 text-amber-700 dark:text-amber-300" />
                  <strong className="text-amber-900 dark:text-amber-200">Reconciliación:</strong>
                  {reconciliation.missingExplicitPodCount > 0 && (
                    <span className="rounded bg-red-600 px-1.5 py-0.5 font-semibold text-white">
                      {reconciliation.missingExplicitPodCount} tanda(s) sin pod
                    </span>
                  )}
                  {reconciliation.missingNodePodCount > 0 && (
                    <span className="rounded bg-amber-600 px-1.5 py-0.5 font-semibold text-white">
                      {reconciliation.missingNodePodCount} nodo(s) → slate
                    </span>
                  )}
                  {reconciliation.orphanNodeStateCount > 0 && (
                    <span className="rounded bg-slate-600 px-1.5 py-0.5 font-semibold text-white">
                      {reconciliation.orphanNodeStateCount} override(s) huérfano(s)
                    </span>
                  )}
                  {reconciliation.boundarySuggestionCount > 0 && (
                    <span className="rounded bg-[#2F6FED] px-1.5 py-0.5 font-semibold text-white">
                      {reconciliation.boundarySuggestionCount} nodo(s) en frontera
                    </span>
                  )}
                  {reconciliation.staleProgramCount > 0 && (
                    <span className="rounded bg-amber-700 px-1.5 py-0.5 font-semibold text-white">
                      {reconciliation.staleProgramCount} programa(s) desactualizado(s)
                    </span>
                  )}
                  <span className="text-slate-600 dark:text-slate-400">
                    {reconciliation.affectedProgramIds.length} programa(s) afectado(s)
                  </span>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setReconciliationOpen((open) => !open)}
                    className="rounded border border-amber-400 dark:border-amber-800 px-2 py-0.5 font-semibold text-amber-900 dark:text-amber-200 hover:bg-amber-100 dark:hover:bg-amber-950/40"
                  >
                    {reconciliationOpen ? 'Ocultar detalle' : 'Ver detalle'}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      void onCompile();
                    }}
                    title="Recompila la parrilla activa para reflejar programas y nodos actuales"
                    className="inline-flex items-center gap-1 rounded bg-[#2F6FED] px-2 py-0.5 font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
                  >
                    <RefreshCw className="h-3 w-3" />
                    Recompilar parrilla
                  </button>
                </div>
              </div>
              {reconciliationOpen && (
                <ul className="mt-1.5 max-h-32 space-y-1 overflow-y-auto border-t border-amber-300/60 pt-1.5 dark:border-amber-900/40">
                  {reconciliation.findings.map((finding) => (
                    <li
                      key={finding.id}
                      className={
                        finding.severity === 'error'
                          ? 'text-red-700 dark:text-red-300'
                          : 'text-amber-900 dark:text-amber-200'
                      }
                    >
                      • {finding.message}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          <div className="flex-1 min-h-0 flex flex-col gap-2 lg:grid lg:grid-cols-12 lg:grid-rows-[minmax(0,1fr)_auto] lg:gap-2 lg:overflow-hidden">
          {/* Top Right: Embedded Program Monitor */}
          <div className="lg:col-span-7 lg:col-start-6 lg:row-start-1 flex flex-col min-h-0 overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-[#F4F7FB] dark:bg-[#0F141C] text-slate-900 dark:text-slate-100">
            <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 bg-[#DFE5EE] dark:bg-[#161D28] px-3 py-1.5 text-[11px] font-bold tracking-wider text-slate-900 dark:text-slate-100 uppercase border-b border-slate-300 dark:border-[#232D3E]">
              <span className="inline-flex items-center gap-1.5">
                <Tv className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
                Monitor del Programa
              </span>
              <div className="flex flex-wrap items-center gap-2 normal-case">
                <span className="font-mono text-[10px] font-normal tabular-nums text-slate-600 dark:text-slate-400">
                  {inlineMonitor.playlist.length} bloques ·{' '}
                  {formatDuration(inlineMonitor.totalSec)}
                </span>
                <button
                  type="button"
                  onClick={() => setMonitorOpen(true)}
                  className="inline-flex items-center gap-1 rounded-[3px] border border-slate-400 bg-white px-2 py-0.5 text-[10px] font-semibold text-slate-800 hover:bg-slate-200 dark:border-[#3A4354] dark:bg-[#131820] dark:text-slate-100 dark:hover:bg-[#232A36]"
                  title="Abrir el monitor flotante con playlist y transporte"
                >
                  <Tv className="h-3 w-3" />
                  Monitor flotante
                </button>
              </div>
            </div>
            <div className="flex-1 min-h-0 flex flex-col bg-[#EDF1F7] p-2 dark:bg-[#0B0F16]">
              <ProgramMonitorPlayer engine={inlineMonitor} fill />
            </div>
          </div>

          {/* Bottom Full-Width Program Timeline */}
          <div className="lg:col-span-12 lg:col-start-1 lg:row-start-2 shrink-0 overflow-hidden lg:max-h-[260px] lg:overflow-y-auto rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-[#F4F7FB] dark:bg-[#0F141C] text-slate-900 dark:text-slate-100">
            <div className="flex flex-wrap items-center justify-between gap-2 bg-[#DFE5EE] dark:bg-[#161D28] px-3 py-1 text-[11px] font-bold text-slate-900 dark:text-slate-100 border-b border-slate-300 dark:border-[#232D3E]">
              <span
                className="inline-flex items-center gap-1.5 uppercase tracking-wider"
                title="Nodos por aparición: el interruptor ⏻ cambia solo esta aparición; el menú ▾ aplica a todas las apariciones o fija el valor por defecto del clip. Un nodo en la frontera no se emite: insértalo como bloque. En el borde exacto del clip se avisa y no cuenta tiempo. Arrastra el tirador azul derecho para estirar/encoger el contenedor en pasos de 5m: al encoger se consume primero el relleno y, si hace falta, solo el último bloque; los bloques anteriores no se tocan. El tirador de cada bloque recorta o estira, pero nunca invade el siguiente bloque del mismo clip."
              >
                <CircleHelp className="h-3.5 w-3.5 shrink-0 text-slate-600 dark:text-slate-400" />
                Línea de Tiempo del Programa (00:00 - {formatDuration(timelineTotalViewSec)})
              </span>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono tabular-nums">
                <span className="font-normal text-slate-700 dark:text-slate-300">
                  Contenido <strong>{formatDuration(programExpansion.contentSec)}</strong>
                  {' + '}Nodos <strong>{formatDuration(programExpansion.nodesSec)}</strong>
                  {' + '}Tandas/Slates <strong>{formatDuration(programExpansion.breaksSec)}</strong>
                  {' = '}Total <strong>{formatDuration(programExpansion.totalSec)}</strong>
                </span>
                {trimHint ? (
                  <span
                    role="status"
                    className="whitespace-nowrap rounded-[3px] bg-slate-900 px-2 py-0.5 font-mono text-amber-200 ring-1 ring-amber-500/70 dark:bg-black"
                  >
                    {trimHint}
                  </span>
                ) : (
                  <>
                    {autoFill.included && autoFillSec > 0 && (
                      <span
                        className="rounded-[3px] bg-emerald-700 px-2 py-0.5 text-white"
                        title={`Relleno del programa: ${
                          selectedFillerAsset?.title ?? 'Slate del sistema'
                        }. Elígelo en la fila «Relleno del programa».`}
                      >
                        Auto-relleno {formatDuration(autoFillSec)}
                      </span>
                    )}
                    {programExpansion.overflowSec > 0 ? (
                      <span className="rounded-[3px] bg-red-600 px-2 py-0.5 text-white">
                        Exceso +{Math.round(programExpansion.overflowSec)}s
                      </span>
                    ) : programExpansion.fillerSec > 0 ? (
                      <span
                        className="rounded-[3px] bg-amber-600 px-2 py-0.5 text-white"
                        title="Espacio que todavía no cubre el relleno guardado; se recalcula al guardar."
                      >
                        Sin relleno {formatDuration(programExpansion.fillerSec)}
                      </span>
                    ) : (
                      <span className="rounded-[3px] bg-[#2E8B57] px-2 py-0.5 text-white">
                        Cierre Exacto {formatDuration(programExpansion.totalSec)}
                      </span>
                    )}
                  </>
                )}
              </div>
            </div>

            <div
              className={`flex flex-wrap items-center gap-x-2 gap-y-1 border-b px-3 py-1 text-[11px] ${
                pendingFillerSec > 0.5
                  ? 'border-emerald-200 bg-emerald-50 dark:border-emerald-900/60 dark:bg-emerald-950/20'
                  : 'border-slate-200 bg-slate-50 dark:border-[#232D3E] dark:bg-[#131820]'
              }`}
            >
              <span
                className={`inline-flex items-center gap-1 font-bold ${
                  pendingFillerSec > 0.5
                    ? 'text-emerald-800 dark:text-emerald-300'
                    : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                <CircleHelp className="h-3.5 w-3.5 shrink-0" />
                Relleno del programa:{' '}
                {pendingFillerSec > 0.5
                  ? formatDuration(Math.round(pendingFillerSec))
                  : '00:00 (cierra exacto)'}
              </span>
              <label className="inline-flex items-center gap-1.5 text-slate-700 dark:text-slate-300">
                <span>Se emite al final:</span>
                <select
                  value={draftProgram.fillerAssetId ?? ''}
                  onChange={(e) =>
                    setDraftProgram((prev) => ({
                      ...prev,
                      fillerAssetId: e.target.value || undefined,
                    }))
                  }
                  title="Elige el activo de Continuidad que cubre el espacio libre del final del contenedor. «Automático» usa el Activo Slate Automático definido en Configuración del Sistema."
                  className="max-w-[16rem] rounded-[3px] border border-slate-400 bg-white px-1.5 py-0.5 text-[11px] text-slate-900 dark:border-[#3A4354] dark:bg-[#131820] dark:text-slate-100"
                >
                  <option value="">Automático — Slate del sistema</option>
                  {fillerChoices.map((asset) => (
                    <option key={asset.id} value={asset.id}>
                      {asset.title} · {formatDuration(asset.durationSec)}
                    </option>
                  ))}
                </select>
              </label>
              <span className="text-slate-600 dark:text-slate-400">
                {pendingFillerSec > 0.5 &&
                selectedFillerAsset &&
                selectedFillerAsset.durationSec > 0.04 &&
                selectedFillerAsset.durationSec < pendingFillerSec - 0.5
                  ? `Activo de ${formatDuration(
                      Math.round(selectedFillerAsset.durationSec)
                    )}: se repite ${Math.max(
                      1,
                      Math.ceil(pendingFillerSec / selectedFillerAsset.durationSec)
                    )} veces para cubrir el espacio. `
                  : pendingFillerSec > 0.5
                    ? 'Cubre el espacio libre del final; no es contenido del programa. '
                    : 'No hay espacio libre: el contenedor cierra exacto. Si sobra tiempo, se usará esta elección. '}
                Se aplica al guardar.
              </span>
            </div>

            {(builderIssues.length > 0 || saveBlockedNotice) && (
              <div className="flex flex-wrap items-start gap-1.5 border-b border-slate-300 dark:border-[#232D3E] bg-amber-50 dark:bg-amber-950/25 px-3 py-1.5 text-[11px]">
                {saveBlockedNotice && (
                  <span
                    role="alert"
                    className="inline-flex items-center gap-1 rounded bg-red-600 px-2 py-0.5 font-semibold text-white"
                  >
                    <AlertTriangle className="h-3 w-3 shrink-0" />
                    {saveBlockedNotice}
                  </span>
                )}
                {builderIssues.slice(0, 6).map((issue, idx) => (
                  <span
                    key={`${issue.code}-${idx}`}
                    title={issue.message}
                    className={`inline-flex max-w-[22rem] items-center gap-1 rounded px-2 py-0.5 font-semibold ${
                      issue.severity === 'error'
                        ? 'bg-red-100 text-red-800 dark:bg-red-950/60 dark:text-red-200'
                        : issue.code === 'overflow'
                          ? 'bg-red-50 text-red-700 dark:bg-red-950/40 dark:text-red-300'
                          : 'bg-amber-100 text-amber-900 dark:bg-amber-950/50 dark:text-amber-200'
                    }`}
                  >
                    <AlertTriangle className="h-3 w-3 shrink-0" />
                    <span className="truncate">{issue.message}</span>
                  </span>
                ))}
                {builderIssues.length > 6 && (
                  <span className="text-slate-600 dark:text-slate-400">
                    +{builderIssues.length - 6} más
                  </span>
                )}
              </div>
            )}

            {boundarySuggestions.length > 0 && (
              <div className="space-y-1 border-b border-slate-300 bg-[#EAF1FF] px-3 py-1.5 text-[11px] dark:border-[#232D3E] dark:bg-[#12203A]">
                {boundarySuggestions.map((suggestion) => {
                  const nodeNumber =
                    nodeNumberById.get(`${suggestion.leftItemId}::${suggestion.node.id}`) ?? '?';
                  return (
                    <div
                      key={suggestion.key}
                      className="flex flex-wrap items-center justify-between gap-2"
                    >
                      <span className="text-slate-800 dark:text-slate-200">
                        <strong>Nodo {nodeNumber}</strong> en la frontera entre «
                        {suggestion.leftTitle}» y «{suggestion.rightTitle}» (
                        {Math.round(suggestion.atSec)}s): no se emite en ninguno de los dos tramos.
                      </span>
                      <span className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => insertBoundaryBlock(suggestion)}
                          className="rounded bg-[#2F6FED] px-2 py-0.5 font-semibold text-white hover:bg-blue-500"
                        >
                          Insertar bloque
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setDismissedBoundaryKeys((prev) =>
                              prev.includes(suggestion.key) ? prev : [...prev, suggestion.key]
                            )
                          }
                          className="rounded border border-slate-400 px-2 py-0.5 font-semibold text-slate-700 hover:bg-slate-200 dark:border-[#3A4354] dark:text-slate-300 dark:hover:bg-[#232A36]"
                        >
                          Ignorar
                        </button>
                      </span>
                    </div>
                  );
                })}
              </div>
            )}

            {programOverlaps.length > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-300 bg-amber-50 px-3 py-1.5 text-[11px] dark:border-amber-800 dark:bg-amber-950/30">
                <span className="flex min-w-0 items-start gap-1.5 text-amber-900 dark:text-amber-200">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>
                    <strong>{programOverlaps.length} solape(s) en el programa:</strong>{' '}
                    {programOverlaps
                      .slice(0, 2)
                      .map((overlap) => {
                        const prevTitle = overlap.prev.title.split(' (')[0];
                        const nextTitle = overlap.next.title.split(' (')[0];
                        return `«${prevTitle}» y «${nextTitle}» (${formatDuration(
                          Math.round(overlap.overlapSec)
                        )} repetidos)`;
                      })
                      .join(', ')}
                    {programOverlaps.length > 2
                      ? ` y ${programOverlaps.length - 2} más`
                      : ''}
                    . Se emitiría el mismo contenido dos veces.
                    {programOverlaps.some((overlap) => !overlap.fixable) && (
                      <span className="ml-1">Revisa los que no se pueden recortar aquí en el Paso 2.</span>
                    )}
                  </span>
                </span>
                {programOverlaps.some((overlap) => overlap.fixable) && (
                  <button
                    type="button"
                    onClick={fixProgramOverlaps}
                    title="Recorta el final del bloque anterior hasta el inicio del siguiente"
                    className="shrink-0 rounded bg-amber-600 px-2 py-0.5 font-semibold text-white hover:bg-amber-500"
                  >
                    Corregir solapes
                  </button>
                )}
              </div>
            )}

            <div className="relative bg-[#E8EDF4] dark:bg-[#0B0F16] px-2 py-1 space-y-0.5">
              <div className="flex justify-between font-mono text-[11px] text-slate-700 dark:text-slate-300 tabular-nums border-b border-slate-400 dark:border-[#232D3E] pb-0.5">
                {[0, 0.167, 0.333, 0.5, 0.667, 0.833, 1].map((frac, idx) => (
                  <span key={idx}>{formatDuration(Math.round(timelineTotalViewSec * frac))}</span>
                ))}
              </div>

              <div
                ref={progTimelineRef}
                onScroll={(e) => setTimelineScrollLeft(e.currentTarget.scrollLeft)}
                className="relative flex h-20 w-full items-stretch gap-1 rounded-[3px] border border-slate-400 dark:border-[#232D3E] bg-[#DCE3EE] dark:bg-[#070A0F] p-1.5 pr-4 overflow-x-auto select-none"
              >
                {timelineGroups.map((group, groupIdx) => {
                  const groupState = resolveExpandedGroupState(group);
                  const isNodeGroup = Boolean(group.nodeId);
                  const sourceItem = draftProgram.items.find((item) => item.id === group.itemId);
                  const isAutoFill =
                    !isNodeGroup && group.kind === 'slate' && !draftItemIds.has(group.itemId);
                  const pct = Math.max(4, (group.durationSec / timelineTotalViewSec) * 100);

                  if (isNodeGroup) {
                    const nodeId = group.nodeId ?? '';
                    const nodeHasAdSpot = group.blocks.some((block) => block.kind === 'ad_creative');
                    const nodeHasBumper = group.blocks.some((block) => block.kind === 'bumper');
                    const cueNode = sourceItem?.assetId
                      ? state.cues[sourceItem.assetId]?.nodes.find((node) => node.id === nodeId)
                      : undefined;
                    const nodeNumber = nodeNumberById.get(`${group.itemId}::${nodeId}`) ?? '?';
                    const isDisabled = groupState === 'disabled';
                    const isHidden =
                      groupState === 'inside_hidden' ||
                      groupState === 'out_of_range' ||
                      groupState === 'on_boundary';
                    const isMissingPod = groupState === 'missing_pod';
                    const nodeNominal = Math.round(
                      group.blocks[0]?.nominalDurationSec ?? cueNode?.durationSec ?? 0
                    );
                    const nodeTitle = isMissingPod
                      ? `Tanda no encontrada → slate ${nodeNominal}s`
                      : isDisabled
                        ? `Nodo ${nodeNumber} · 0s · desactivado`
                        : isHidden
                          ? `Nodo ${nodeNumber} · 0s · ${
                              groupState === 'inside_hidden'
                                ? 'oculto'
                                : groupState === 'on_boundary'
                                  ? 'en frontera'
                                  : 'fuera de rango'
                            }`
                          : `Nodo ${nodeNumber} · ${Math.round(group.durationSec)}s${
                              group.title ? ` · ${group.title}` : ''
                            }`;
                    const nodeTooltip = isHidden
                      ? groupState === 'inside_hidden'
                        ? 'No se emitirá: dentro de un tramo oculto'
                        : groupState === 'on_boundary'
                          ? 'No se emitirá: en la frontera entre segmentos. Insértalo como bloque o muévelo dentro de un tramo.'
                          : 'No se emitirá: fuera del rango programado'
                      : isMissingPod
                        ? `Tanda no encontrada; se emitirá slate de ${nodeNominal}s`
                        : isDisabled
                          ? 'Nodo desactivado en esta aparición; se mantiene visible y no cuenta tiempo'
                          : undefined;
                    const canToggle = !isHidden && Boolean(nodeId);
                    // Mismo lenguaje de color que un bloque de tanda: el mismo
                    // corte se dibuja igual venga de un nodo del clip (no
                    // destructivo) o de un bloque insertado en el programa. Antes
                    // el nodo iba rayado y parecía un fallo de render; ahora el
                    // rayado queda solo para el relleno (slate) y el bumper.
                    const nodeCls = isDisabled
                      ? 'border-dashed border-amber-700 bg-amber-950/20 text-amber-200 opacity-40'
                      : isHidden
                        ? 'border-slate-500 bg-slate-700/30 text-slate-300 opacity-60'
                        : isMissingPod
                          ? 'border-red-500 bg-red-900/60 text-red-100'
                          : nodeHasAdSpot || (group.podId && nodeHasBumper)
                            ? 'bg-[#8A5A14] text-white border-amber-900'
                            : nodeHasBumper
                              ? 'hatched-teal text-white border-teal-900'
                              : 'hatched-slate text-slate-950 border-amber-800/60';
                    // El fundido de un corte por nodo vive en nodeFadeOverrides:
                    // sin este distintivo solo se veía al abrir el inspector.
                    const nodeFadeMs = normalizeFadeMs(
                      sourceItem &&
                        sourceItem.nodeFadeOverrides &&
                        Object.prototype.hasOwnProperty.call(sourceItem.nodeFadeOverrides, nodeId)
                        ? sourceItem.nodeFadeOverrides[nodeId]
                        : cueNode?.fadeMs
                    );

                    return (
                      <div
                        key={`${group.id}-${groupIdx}`}
                        data-prog-group={groupIdx}
                        title={nodeTooltip ?? nodeTitle}
                        style={{
                          width: group.durationSec > 0 ? `${pct}%` : undefined,
                          minWidth: isDisabled ? '48px' : isHidden ? '64px' : '96px',
                        }}
                        className={`relative flex flex-col justify-between rounded border p-1.5 text-[11px] font-semibold overflow-hidden ${nodeCls}`}
                      >
                        <div className="flex items-start justify-between gap-1">
                          <span className="min-w-0 flex-1 truncate">
                            {nodeTitle}
                            {nodeFadeMs > 0 && (
                              <span
                                className="ml-1 rounded bg-black/40 px-1 font-mono text-[9px] font-bold text-white"
                                title={`Fundido a negro ${(nodeFadeMs / 1000).toFixed(2)} s en las puntas del corte`}
                              >
                                ◐ {(nodeFadeMs / 1000).toFixed(2)}s
                              </span>
                            )}
                          </span>
                          {canToggle && nodeId && (
                            <div className="flex shrink-0 items-center gap-0.5">
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  toggleNodeOccurrence(group.itemId, nodeId, isDisabled);
                                }}
                                title={
                                  isDisabled
                                    ? 'Reactivar este nodo en esta aparición'
                                    : 'Desactivar este nodo en esta aparición; se mantiene visible y no cuenta tiempo'
                                }
                                className={`rounded p-0.5 ${
                                  isDisabled
                                    ? 'bg-black/25 text-emerald-200 hover:bg-emerald-600 hover:text-white'
                                    : 'bg-black/25 hover:bg-black/60'
                                }`}
                              >
                                <Power className="h-3 w-3" />
                              </button>
                              {sourceItem?.assetId && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
                                    setNodeScopeMenu({
                                      itemId: group.itemId,
                                      nodeId,
                                      assetId: sourceItem.assetId!,
                                      enabled: isDisabled,
                                      x: Math.min(
                                        Math.max(8, rect.left - 196),
                                        Math.max(8, window.innerWidth - 292)
                                      ),
                                      y: Math.min(rect.bottom + 4, window.innerHeight - 250),
                                    });
                                  }}
                                  title="Alcance del interruptor: esta aparición, todo el programa o valor por defecto del clip"
                                  className="rounded bg-black/25 p-0.5 hover:bg-black/60"
                                >
                                  <ChevronDown className="h-3 w-3" />
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                        <div className="flex items-end justify-between gap-1 font-mono text-[10px] opacity-90">
                          <span>
                            {isMissingPod
                              ? `slate ${nodeNominal}s`
                              : isHidden || isDisabled
                                ? '0s'
                                : `${Math.round(group.durationSec)}s`}
                          </span>
                          <span>
                            {isMissingPod ? 'SIN POD' : isDisabled ? 'OFF' : isHidden ? '—' : 'SCTE-35'}
                          </span>
                        </div>
                      </div>
                    );
                  }

                  const isMissingPodBlock = groupState === 'missing_pod';
                  const isExplicitPod = group.kind === 'pod';
                  const isSlateGroup = group.kind === 'slate';
                  const isBumperGroup = group.kind === 'bumper';
                  const isSel = sourceItem ? sourceItem.id === selectedProgItem?.id : false;
                  const itemIdx = sourceItem
                    ? draftProgram.items.findIndex((item) => item.id === sourceItem.id)
                    : -1;
                  const showControls =
                    Boolean(sourceItem) &&
                    firstNonNodeGroupIndexByItem.get(group.itemId) === groupIdx;
                  const showTrim =
                    Boolean(sourceItem) &&
                    lastTrimmableGroupIndexByItem.get(group.itemId) === groupIdx;
                  const groupAsset = isAutoFill
                    ? state.sources.find(
                        (asset) =>
                          asset.id ===
                          (draftProgram.fillerAssetId ?? state.metadataConfig.autoFillerAssetId)
                      ) ?? selectedFillerAsset
                    : isExplicitPod
                      ? state.sources.find(
                          (asset) =>
                            asset.id ===
                            state.ad.pods.find((pod) => pod.id === group.podId)?.fallbackAssetId
                        )
                      : sourceItem?.assetId
                        ? state.sources.find((asset) => asset.id === sourceItem.assetId)
                        : undefined;
                  const trimmedLabel = group.blocks.some((block) => block.trimmed)
                    ? ' · recortado'
                    : '';
                  const blockLabel = isMissingPodBlock
                    ? 'Bloque de tanda sin pod: no se puede guardar ni compilar'
                    : isAutoFill
                      ? `[Relleno: ${groupAsset?.title ?? 'Slate del sistema'} · ${formatDuration(
                          group.durationSec
                        )}]`
                      : `[${group.title} · ${formatDuration(group.durationSec)}${trimmedLabel}]`;
                  const blockCls = isMissingPodBlock
                    ? 'bg-red-700 text-white border-red-900'
                    : isExplicitPod
                      ? 'bg-[#8A5A14] text-white border-amber-900'
                      : isAutoFill || isSlateGroup
                        ? 'hatched-slate text-slate-950 border-amber-800/60'
                        : isBumperGroup
                          ? 'hatched-teal text-white border-teal-900'
                          : 'bg-[#3C74B1] text-white border-[#244B75]';

                  return (
                    <div
                      key={`${group.id}-${groupIdx}`}
                      data-prog-group={groupIdx}
                      onClick={() => sourceItem && setSelectedProgItemId(sourceItem.id)}
                      title={isMissingPodBlock || isAutoFill ? blockLabel : undefined}
                      style={{
                        width: group.durationSec > 0 ? `${pct}%` : undefined,
                        minWidth: isMissingPodBlock ? '170px' : isAutoFill ? '105px' : '100px',
                      }}
                      className={`relative flex ${
                        sourceItem ? 'cursor-pointer' : ''
                      } flex-col justify-between rounded border p-1.5 pr-2.5 text-[11px] font-semibold overflow-hidden ${blockCls} ${
                        isSel ? 'ring-2 ring-amber-300' : ''
                      }`}
                    >
                      <div className="flex items-start justify-between gap-1">
                        <span className="min-w-0 flex-1 truncate">
                          {blockLabel}
                          {sourceItem && normalizeFadeMs(sourceItem.fadeMs) > 0 && (
                            <span
                              className="ml-1 rounded bg-black/40 px-1 font-mono text-[9px] font-bold text-white"
                              title={`Fundido a negro ${(normalizeFadeMs(sourceItem.fadeMs) / 1000).toFixed(2)} s en las puntas del grupo`}
                            >
                              ◐ {(normalizeFadeMs(sourceItem.fadeMs) / 1000).toFixed(2)}s
                            </span>
                          )}
                        </span>
                        {showControls && sourceItem && (
                          <div className="flex items-center gap-0.5 shrink-0">
                            {itemIdx > 0 && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  moveProgramItem(sourceItem.id, -1);
                                }}
                                className="rounded bg-black/30 p-0.5 hover:bg-black/60"
                                title="Mover antes"
                              >
                                <ChevronLeft className="h-3 w-3" />
                              </button>
                            )}
                            {itemIdx >= 0 && itemIdx < draftProgram.items.length - 1 && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  moveProgramItem(sourceItem.id, 1);
                                }}
                                className="rounded bg-black/30 p-0.5 hover:bg-black/60"
                                title="Mover después"
                              >
                                <ChevronRight className="h-3 w-3" />
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setDraftProgram((p) => ({
                                  ...p,
                                  items: p.items.filter((i) => i.id !== sourceItem.id),
                                }));
                                setSaveBlockedNotice(null);
                              }}
                              className="rounded bg-black/30 px-1 text-[10px] hover:bg-red-600 shrink-0"
                              title="Quitar bloque"
                            >
                              ×
                            </button>
                          </div>
                        )}
                      </div>
                      <div className="flex items-end justify-between gap-1">
                        {isAutoFill ? (
                          <span className="font-mono text-[10px]">Auto-relleno exacto</span>
                        ) : (
                          <BroadcastThumbnail
                            asset={groupAsset}
                            kind={
                              isExplicitPod
                                ? 'ad'
                                : isBumperGroup
                                  ? 'bumper'
                                  : isSlateGroup
                                    ? 'slate'
                                    : undefined
                            }
                            compact
                            className="h-9 w-16 rounded border border-black/30 shrink-0"
                          />
                        )}
                        <span className="font-mono text-[10px] opacity-90">
                          {isMissingPodBlock
                            ? 'ERROR'
                            : isExplicitPod
                              ? 'SCTE-35'
                              : formatDuration(group.durationSec)}
                        </span>
                      </div>

                      {showTrim && sourceItem && (
                        <div
                          onPointerDown={(e) => {
                            e.stopPropagation();
                            setSelectedProgItemId(sourceItem.id);
                            startClipTrimDrag(sourceItem.id, e.clientX);
                          }}
                          title="Arrastra el borde derecho para recortar o extender el clip (no destructivo). El estirado se detiene donde empieza el siguiente bloque del mismo clip; si no hay hueco, solo acorta."
                          className="absolute top-0 right-0 bottom-0 w-2 cursor-ew-resize bg-white/15 hover:bg-amber-400/80 transition-colors"
                        />
                      )}
                    </div>
                  );
                })}

                {programExpansion.fillerSec > 0 && (
                  <div
                    style={{
                      width: `${Math.max(
                        8,
                        (programExpansion.fillerSec / timelineTotalViewSec) * 100
                      )}%`,
                      minWidth: '95px',
                    }}
                    className="hatched-slate flex flex-col justify-between rounded border border-amber-800/60 p-1.5 text-[11px] font-bold text-slate-950"
                  >
                    <span className="truncate">
                      [End Slate / Libre: {formatDuration(programExpansion.fillerSec)}]
                    </span>
                    <span className="font-mono text-[10px]">Espacio p/ Slate o Tanda</span>
                  </div>
                )}

                {/* Draggable Right Edge Container Resize Handle (5m steps) */}
                <div
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    startContainerResizeDrag(e.clientX);
                  }}
                  title="Arrastra hacia la derecha o izquierda para estirar o encoger el contenedor en saltos de 5 min"
                  className="absolute top-0 right-0 bottom-0 w-3.5 cursor-ew-resize bg-[#2F6FED] hover:bg-blue-400 flex items-center justify-center shadow"
                >
                  <span className="h-8 w-0.5 rounded bg-white/90" />
                </div>
              </div>

              {showTimelinePlayhead && (
                <div
                  aria-hidden
                  className="pointer-events-none absolute inset-y-0 z-20 -translate-x-1/2"
                  style={{ left: playheadX }}
                >
                  <span className="absolute top-[18px] left-1/2 h-[6px] w-[6px] -translate-x-1/2 rounded-full bg-red-600 shadow-[0_0_0_1.5px_rgba(255,255,255,0.9)] dark:bg-red-500 dark:shadow-[0_0_0_1.5px_rgba(0,0,0,0.8)]" />
                  <span className="absolute top-[24px] bottom-1 left-1/2 w-[2px] -translate-x-1/2 bg-red-600/90 dark:bg-red-500/90" />
                </div>
              )}
            </div>
          </div>

          {/* Bottom Split: Available Segments/Pods, Playlist and Inspector */}
          <div className="flex-1 min-h-0 flex flex-col gap-2 lg:contents">
            {progMainTab === 'sources' && (
            <div className="lg:col-span-5 lg:col-start-1 lg:row-start-1 flex flex-col min-h-0 overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-[#F4F7FB] dark:bg-[#0F141C] text-slate-900 dark:text-slate-100">
              {progPanelTabs}
              <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 bg-[#E8EDF4] dark:bg-[#121822] px-3 py-1 text-[11px] border-b border-slate-300 dark:border-[#232D3E]">
                <label className="flex items-center gap-1 font-semibold text-slate-700 dark:text-slate-300">
                  Insertar en:
                  <select
                    value={insertTarget}
                    onChange={(e) => setInsertTarget(e.target.value)}
                    className="max-w-[11rem] rounded-[3px] border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-1.5 py-0.5 text-[11px] font-semibold text-slate-900 dark:text-slate-100"
                  >
                    <option value="end">Al final</option>
                    <option value="start">Al inicio</option>
                    {draftProgram.items
                      .filter((item) => !item.autoGenerated)
                      .map((item, idx) => (
                        <option key={item.id} value={`after:${item.id}`}>
                          Después de {idx + 1}.{' '}
                          {item.title.length > 24 ? `${item.title.slice(0, 24)}…` : item.title}
                        </option>
                      ))}
                  </select>
                </label>
                <div className="flex flex-wrap items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setProgSourceTab('segments')}
                    className={`rounded-[3px] px-2 py-0.5 text-[11px] font-semibold ${
                      progSourceTab === 'segments' ? 'bg-[#2F6FED] text-white' : 'bg-[#626C7C] text-slate-200'
                    }`}
                  >
                    Segmentos y Clips
                  </button>
                  <button
                    type="button"
                    onClick={() => setProgSourceTab('pods')}
                    className={`rounded-[3px] px-2 py-0.5 text-[11px] font-semibold ${
                      progSourceTab === 'pods' ? 'bg-[#2F6FED] text-white' : 'bg-[#626C7C] text-slate-200'
                    }`}
                  >
                    Tandas
                  </button>
                  <button
                    type="button"
                    onClick={() => setProgSourceTab('continuity')}
                    className={`rounded-[3px] px-2 py-0.5 text-[11px] font-semibold ${
                      progSourceTab === 'continuity' ? 'bg-[#2F6FED] text-white' : 'bg-[#626C7C] text-slate-200'
                    }`}
                  >
                    Continuidad
                  </button>
                </div>
              </div>

              <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-slate-200 dark:divide-[#1B2433] bg-white dark:bg-[#0B0F16] text-xs">
                {progSourceTab === 'segments' ? (
                  <>
                    {allVirtualSegments.map((seg) => {
                      const added = draftProgram.items.some((i) => i.segmentId === seg.segmentId);
                      return (
                        <div key={seg.id} className="flex items-center justify-between gap-2 px-3 py-2">
                          <div className="min-w-0">
                            <div className="font-semibold text-slate-900 dark:text-slate-100 truncate">{seg.title}</div>
                            <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                              in={seg.inSec}s · out={seg.outSec}s ({formatDuration(seg.durationSec)})
                              {added ? ' · añadido' : ''}
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              const next: ProgramSlotItem = {
                                id: `psi-${Date.now()}`,
                                itemType: 'virtual_segment',
                                assetId: seg.assetId,
                                segmentId: seg.segmentId,
                                title: seg.title,
                                durationSec: seg.durationSec,
                                inSec: seg.inSec,
                                outSec: seg.outSec,
                              };
                              addProgramItem(next);
                            }}
                            className="rounded border border-slate-500 bg-[#626C7C] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-slate-700 shrink-0"
                          >
                            + Añadir
                          </button>
                        </div>
                      );
                    })}
                    {state.sources
                      .filter(
                        (a) =>
                          (a.status ?? 'active') === 'active' && !isContinuityAsset(a.id)
                      )
                      .map((asset) => {
                      const stats = computeEditedClipStats(asset.durationSec, state.cues[asset.id]);
                      const effectiveSec = stats.effectivePlayableSec;
                      const hiddenCutSec = stats.hiddenSec;
                      return (
                        <div key={asset.id} className="flex items-center justify-between gap-2 px-3 py-2">
                          <div className="flex items-center gap-2.5 min-w-0">
                            <BroadcastThumbnail
                              asset={asset}
                              compact
                              className="h-8 w-14 rounded border border-slate-400 dark:border-slate-600 shrink-0"
                            />
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5 min-w-0">
                                <span className="font-semibold text-slate-900 dark:text-slate-100 truncate">
                                  {asset.title}
                                </span>
                                {hiddenCutSec > 0 && (
                                  <span className="rounded bg-emerald-600 px-1.5 py-0.5 font-mono text-[9px] font-bold text-white shrink-0">
                                    Editado (-{hiddenCutSec}s)
                                  </span>
                                )}
                              </div>
                              <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                                {formatDuration(effectiveSec)} ({effectiveSec}s) · {asset.kind}
                                {hiddenCutSec > 0 ? ` · Orig: ${formatDuration(asset.durationSec)}` : ''}
                              </div>
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              const next: ProgramSlotItem = {
                                id: `psi-${Date.now()}`,
                                itemType: asset.kind === 'bumper' ? 'bumper' : 'asset',
                                assetId: asset.id,
                                title: asset.title,
                                durationSec: effectiveSec,
                                inSec: 0,
                                outSec: asset.durationSec,
                              };
                              addProgramItem(next);
                            }}
                            className="rounded border border-slate-500 bg-[#626C7C] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-slate-700 shrink-0"
                          >
                            + Añadir
                          </button>
                        </div>
                      );
                    })}
                  </>
                ) : progSourceTab === 'pods' ? (
                  state.ad.pods.map((pod) => (
                    <div key={pod.id} className="flex items-center justify-between gap-2 px-3 py-2.5">
                      <div>
                        <div className="font-semibold text-slate-900 dark:text-slate-100">{pod.name}</div>
                        <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                          {formatDuration(pod.targetDurationSec)} ({pod.targetDurationSec}s) · SCTE #{pod.scte35.spliceEventId} · {pod.scte35.upid}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          const next: ProgramSlotItem = {
                            id: `psi-${Date.now()}`,
                            itemType: 'ad_pod',
                            podId: pod.id,
                            title: pod.name,
                            durationSec: pod.targetDurationSec,
                            scteEmitCueOut: true,
                            scteEmitCueIn: true,
                            scteEventId: String(pod.scte35.spliceEventId),
                          };
                          addProgramItem(next);
                        }}
                        className="rounded border border-slate-500 bg-[#626C7C] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-slate-700"
                      >
                        + Añadir Tanda
                      </button>
                    </div>
                  ))
                ) : (
                  <>
                    <div className="sticky top-0 z-10 flex items-center gap-2 border-b border-slate-200 dark:border-[#1B2433] bg-white dark:bg-[#0B0F16] px-3 py-2">
                      <div className="relative flex-1">
                        <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500 dark:text-slate-400" />
                        <input
                          type="text"
                          value={continuitySearch}
                          onChange={(e) => setContinuitySearch(e.target.value)}
                          placeholder="Buscar en continuidad..."
                          className="w-full rounded-[3px] border border-slate-400 dark:border-[#2C384D] bg-white dark:bg-[#0B0F16] py-1 pl-8 pr-2 text-xs text-slate-900 dark:text-slate-100"
                        />
                      </div>
                    </div>
                    {continuityAssets.length === 0 ? (
                      <p className="px-3 py-3 text-[11px] text-slate-600 dark:text-slate-400">
                        No hay activos de continuidad que coincidan con la búsqueda.
                      </p>
                    ) : (
                      continuityAssets.map((asset) => (
                        <div
                          key={asset.id}
                          className="flex items-center justify-between gap-2 px-3 py-2"
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            <BroadcastThumbnail
                              asset={asset}
                              compact
                              className="h-8 w-14 rounded border border-slate-400 dark:border-slate-600 shrink-0"
                            />
                            <div className="min-w-0">
                              <div className="font-semibold text-slate-900 dark:text-slate-100 truncate">
                                {asset.title}
                              </div>
                              <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                                {formatDuration(asset.durationSec)} ({asset.durationSec}s) · {asset.kind}
                              </div>
                              {(asset.tags ?? []).length > 0 && (
                                <div className="mt-0.5 flex flex-wrap gap-1">
                                  {(asset.tags ?? []).map((tag) => (
                                    <span
                                      key={tag}
                                      className="rounded bg-slate-200 dark:bg-[#232A36] px-1.5 py-0.5 text-[9px] font-semibold text-slate-600 dark:text-slate-300"
                                    >
                                      {tag}
                                    </span>
                                  ))}
                                </div>
                              )}
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              const next: ProgramSlotItem = {
                                id: `psi-${Date.now()}`,
                                itemType: asset.kind === 'bumper' ? 'bumper' : 'slate',
                                assetId: asset.id,
                                title: asset.title,
                                durationSec: asset.durationSec,
                                inSec: 0,
                                outSec: asset.durationSec,
                              };
                              addProgramItem(next);
                            }}
                            className="rounded border border-slate-500 bg-[#626C7C] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-slate-700 shrink-0"
                          >
                            + Insertar
                          </button>
                        </div>
                      ))
                    )}
                  </>
                )}
              </div>
            </div>
            )}

            {progMainTab === 'playlist' && (
            <div className="lg:col-span-5 lg:col-start-1 lg:row-start-1 flex flex-col min-h-0 overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-[#F4F7FB] dark:bg-[#0F141C] text-slate-900 dark:text-slate-100">
              {progPanelTabs}
              <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-b border-slate-300 dark:border-[#232D3E] bg-[#E8EDF4] dark:bg-[#121822] px-3 py-1 text-[11px] text-slate-600 dark:text-slate-400">
                <span>
                  Bloques expandidos. Haz clic para llevar el monitor a ese punto.
                </span>
                <span className="font-mono tabular-nums">
                  {inlineMonitor.playlist.length} bloques · {formatDuration(inlineMonitor.totalSec)}
                </span>
              </div>
              <ProgramPlaylistList
                playlist={inlineMonitor.playlist}
                currentIndex={inlineMonitor.blockIndex}
                onSeek={inlineMonitor.seekTo}
              />
            </div>
            )}

            {progMainTab === 'inspector' && (
            <div className="lg:col-span-5 lg:col-start-1 lg:row-start-1 flex flex-col min-h-0 overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-[#F4F7FB] dark:bg-[#0F141C] text-slate-900 dark:text-slate-100">
              {progPanelTabs}

              <div className="p-3.5 space-y-3 text-xs flex-1 min-h-0 overflow-y-auto flex flex-col justify-between">
                {selectedProgItem ? (
                  <div className="space-y-3">
                    <div className="font-semibold text-slate-900 dark:text-slate-100">
                      Bloque Seleccionado: {selectedProgItem.title} ({itemAiredSpan(selectedProgItem).durationSec}s)
                      {lockedPartitionSpan(selectedProgItem) && (
                        <span className="ml-2 rounded bg-emerald-600/15 px-1.5 py-0.5 text-[10px] font-bold text-emerald-700 dark:text-emerald-300">
                          capítulo fijo · {Math.round(itemAiredSpan(selectedProgItem).durationSec)}s
                        </span>
                      )}
                    </div>

                    {(selectedProgItem.itemType === 'slate' ||
                      selectedProgItem.itemType === 'bumper') && (
                      <label className="block">
                        <span className="font-semibold text-slate-700 dark:text-slate-300">
                          Duración del bloque (s):
                        </span>
                        <input
                          type="number"
                          min={1}
                          max={selectedProgItemAsset?.durationSec ?? undefined}
                          value={Math.round(selectedProgItem.durationSec)}
                          onChange={(e) => setProgramItemDuration(selectedProgItem.id, e.target.value)}
                          className="mt-1 w-32 rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2 py-1 font-mono text-slate-900 dark:text-slate-100 tabular-nums"
                        />
                        <span className="mt-1 block text-[11px] text-slate-600 dark:text-slate-400">
                          No modifica el asset; solo este bloque.
                        </span>
                      </label>
                    )}

                    <div className="grid grid-cols-2 gap-2">
                      <label className="block">
                        <span className="font-semibold text-slate-700 dark:text-slate-300">Categoría Programa:</span>
                        <CategorySelect
                          value={draftProgram.category}
                          options={programCategoryOptions}
                          onChange={(v) => setDraftProgram((p) => ({ ...p, category: v }))}
                          className="mt-1 w-full rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2 py-1 text-slate-900 dark:text-slate-100"
                          inputClassName="w-full rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2 py-1 text-slate-900 dark:text-slate-100"
                        />
                      </label>
                      <label className="block">
                        <span className="font-semibold text-slate-700 dark:text-slate-300">Rating:</span>
                        <select
                          value={draftProgram.rating}
                          onChange={(e) =>
                            setDraftProgram((p) => ({ ...p, rating: e.target.value as ContentRating }))
                          }
                          className="mt-1 w-full rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2 py-1 text-slate-900 dark:text-slate-100"
                        >
                          {RATINGS.map((r) => (
                            <option key={r} value={r}>
                              {r}
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>

                    <div className="space-y-1.5">
                      <div className="font-semibold text-slate-800 dark:text-slate-200">Marcadores SCTE-35:</div>                      <label className="flex items-center gap-2 text-slate-800 dark:text-slate-200">
                        <input
                          type="checkbox"
                          checked={selectedProgItem.scteEmitCueOut ?? selectedProgItem.itemType === 'ad_pod'}
                          onChange={(e) =>
                            setDraftProgram((p) => ({
                              ...p,
                              items: p.items.map((i) =>
                                i.id === selectedProgItem.id ? { ...i, scteEmitCueOut: e.target.checked } : i
                              ),
                            }))
                          }
                          className="accent-[#2F6FED]"
                        />
                        Emitir CUE-OUT Splice Insert ({state.metadataConfig.scte35DefaultPreRollSec}s pre-roll)
                      </label>
                      <label className="flex items-center gap-2 text-slate-800 dark:text-slate-200">
                        <input
                          type="checkbox"
                          checked={selectedProgItem.scteEmitCueIn ?? selectedProgItem.itemType === 'ad_pod'}
                          onChange={(e) =>
                            setDraftProgram((p) => ({
                              ...p,
                              items: p.items.map((i) =>
                                i.id === selectedProgItem.id ? { ...i, scteEmitCueIn: e.target.checked } : i
                              ),
                            }))
                          }
                          className="accent-[#2F6FED]"
                        />
                        Emitir CUE-IN Return al finalizar tanda
                      </label>
                    </div>

                    {(selectedProgItem.itemType === 'ad_pod' ||
                      selectedProgItem.itemType === 'bumper' ||
                      selectedProgItem.itemType === 'slate') && (
                      <div className="space-y-1 rounded border border-slate-300 bg-slate-100/70 px-2 py-1.5 dark:border-[#2C384D] dark:bg-[#131A24]">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold text-slate-800 dark:text-slate-200">
                            Fundido a negro:
                          </span>
                          <select
                            value={normalizeFadeMs(selectedProgItem.fadeMs)}
                            onChange={(e) => {
                              const fadeMs = normalizeFadeMs(Number(e.target.value));
                              setDraftProgram((p) => ({
                                ...p,
                                items: p.items.map((i) =>
                                  i.id === selectedProgItem.id
                                    ? { ...i, fadeMs: fadeMs > 0 ? fadeMs : undefined }
                                    : i
                                ),
                              }));
                            }}
                            className="w-36 rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2 py-1 text-slate-900 dark:text-slate-100"
                          >
                            {FADE_OPTIONS_MS.map((ms) => (
                              <option key={ms} value={ms}>
                                {ms === 0 ? 'Corte duro' : `${(ms / 1000).toFixed(2)} s`}
                              </option>
                            ))}
                          </select>
                        </div>
                        <p className="text-[10.5px] leading-snug text-slate-600 dark:text-slate-400">
                          Se aplica al grupo contiguo: una entrada y una salida. Dos bloques pegados (tanda
                          + imagen de planta) no llevan fundido entre ellos.
                        </p>
                        {interruptNeighbor(selectedProgItem) && (
                          <p className="text-[10.5px] leading-snug text-emerald-700 dark:text-emerald-300">
                            Este bloque está pegado a otro de interrupción: comparten una sola entrada y
                            una sola salida.
                          </p>
                        )}
                      </div>
                    )}

                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-slate-800 dark:text-slate-200">Event ID Asociado:</span>
                      <input
                        type="text"
                        value={selectedProgItem.scteEventId ?? 'EM-C01-P1'}
                        onChange={(e) =>
                          setDraftProgram((p) => ({
                            ...p,
                            items: p.items.map((i) =>
                              i.id === selectedProgItem.id ? { ...i, scteEventId: e.target.value } : i
                            ),
                          }))
                        }
                        className="w-40 rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2.5 py-1 font-mono text-slate-900 dark:text-slate-100"
                      />
                    </div>
                  </div>
                ) : (
                  <p className="text-slate-600 dark:text-slate-400">
                    Añade un bloque desde la lista izquierda para validarlo.
                  </p>
                )}

                <div className="space-y-1 border-t border-slate-300 dark:border-[#333C4D] pt-2.5">
                  <div
                    className={`flex items-center gap-1.5 font-semibold ${
                      programExpansion.overflowSec > 0
                        ? 'text-red-700 dark:text-red-400'
                        : 'text-[#2E8B57] dark:text-emerald-400'
                    }`}
                  >
                    {programExpansion.overflowSec > 0 ? (
                      <AlertTriangle className="h-3.5 w-3.5" />
                    ) : (
                      <Check className="h-3.5 w-3.5" />
                    )}
                    <span>
                      Validación: Contenedor {draftProgram.targetMinutes}m ·{' '}
                      {formatDuration(programExpansion.totalSec)} ={' '}
                      {formatDuration(programExpansion.contentSec)} contenido +{' '}
                      {formatDuration(programExpansion.nodesSec)} nodos +{' '}
                      {formatDuration(programExpansion.breaksSec)} tandas/slates
                      {programExpansion.overflowSec > 0
                        ? ` · Exceso +${Math.round(programExpansion.overflowSec)}s`
                        : programExpansion.fillerSec > 0
                          ? ` · Sin relleno ${formatDuration(programExpansion.fillerSec)}`
                          : autoFill.included && autoFillSec > 0
                            ? ` · Auto-relleno ${formatDuration(autoFillSec)}${
                                selectedFillerAsset ? ` (${selectedFillerAsset.title})` : ''
                              }`
                            : ' · Cierre exacto'}
                    </span>
                  </div>
                  {programExpansion.overflowSec > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() =>
                          resizeContainerMinutes(draftProgram.targetMinutes + 5, false)
                        }
                        className="rounded border border-slate-400 dark:border-[#3A4354] bg-slate-100 dark:bg-[#232A36] px-2 py-0.5 text-[11px] font-semibold text-slate-800 dark:text-slate-100 hover:bg-slate-200 dark:hover:bg-[#2D3545]"
                      >
                        Estirar +5m
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          resizeContainerMinutes(draftProgram.targetMinutes, true)
                        }
                        className="rounded border border-amber-500 bg-amber-100 dark:bg-amber-950/40 px-2 py-0.5 text-[11px] font-semibold text-amber-900 dark:text-amber-200 hover:bg-amber-200 dark:hover:bg-amber-950/60"
                      >
                        Recortar al objetivo
                      </button>
                    </div>
                  )}
                  {programExpansion.hasBlockingIssues && (
                    <button
                      type="button"
                      onClick={() => onChangeSubTab('pods')}
                      className="rounded bg-red-600 px-2.5 py-0.5 text-[11px] font-semibold text-white hover:bg-red-500"
                    >
                      Ir a Tandas
                    </button>
                  )}
                  <p className="text-[11px] text-slate-600 dark:text-slate-400">
                    Las tandas y segmentos cumplen la frontera múltiplo de 5 minutos para la parrilla diaria.
                  </p>
                </div>
              </div>
            </div>
            )}
          </div>
          </div>
        </div>
      )}

      {/* SCREEN 9: EXTERNAL AD-SERVER CONNECTOR & SCTE-35 TRIGGERS */}
      {subTab === 'campaigns' && (
        <div className="flex-1 min-h-0 grid grid-cols-1 gap-2 lg:grid-cols-12 lg:overflow-hidden">
          {/* Left Column: External Ad Connector Settings + Avails & Triggers */}
          <div className="lg:col-span-6 flex flex-col min-h-0 overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-[#F4F7FB] dark:bg-[#0F141C] text-slate-900 dark:text-slate-100">
            <div className="shrink-0 flex items-center justify-between bg-[#DFE5EE] dark:bg-[#161D28] px-3 py-1.5 text-[11px] font-bold tracking-wider text-slate-900 dark:text-slate-100 uppercase border-b border-slate-300 dark:border-[#232D3E]">
              <span>Contrato Playout ↔ Ad-Server (Desacoplado)</span>
            </div>

            <div className="p-3 space-y-2.5 flex-1 min-h-0 overflow-hidden flex flex-col">
              <div className="shrink-0 grid grid-cols-2 sm:grid-cols-4 gap-1.5">
                {(
                  [
                    ['connector', 'Conector HTTP'],
                    ['avails', `Avails (${state.avails.length})`],
                    ['triggers', `Triggers (${draftTriggers.length})`],
                    ['legacy', 'Legacy (Migrar)'],
                  ] as const
                ).map(([k, lbl]) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setMgrTab(k)}
                    className={`rounded-[3px] border py-1.5 px-2 text-[11px] font-semibold transition-colors ${
                      mgrTab === k
                        ? 'border-[#2F6FED] bg-[#243247] text-white'
                        : 'border-slate-300 dark:border-[#263244] bg-white dark:bg-[#131924] text-slate-800 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#1C2433]'
                    }`}
                  >
                    {lbl}
                  </button>
                ))}
              </div>

              {mgrTab === 'connector' && (
                <div className="space-y-3 text-xs flex-1 min-h-0 overflow-y-auto flex flex-col justify-between">
                  <div className="space-y-3">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          setDraftConnector((c) => ({ ...c, mode: 'ssai_passthrough', enabled: true }))
                        }
                        className={`rounded border p-2.5 text-left transition-colors ${
                          draftConnector.mode === 'ssai_passthrough'
                            ? 'border-[#2F6FED] bg-blue-50 dark:bg-blue-950/50 ring-1 ring-[#2F6FED]'
                            : 'border-slate-300 dark:border-[#3A4354] bg-white dark:bg-[#131820]'
                        }`}
                      >
                        <div className="font-bold text-slate-900 dark:text-white">
                          SSAI Passthrough SCTE-35
                        </div>
                        <div className="mt-0.5 text-[11px] text-slate-600 dark:text-slate-400">
                          Emite CUE-OUT / CUE-IN en .m3u8 + Slate/Bumper local para SSAI externo (MediaTailor, Broadpeak).
                        </div>
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          setDraftConnector((c) => ({ ...c, mode: 'external_api', enabled: true }))
                        }
                        className={`rounded border p-2.5 text-left transition-colors ${
                          draftConnector.mode === 'external_api'
                            ? 'border-emerald-600 bg-emerald-50 dark:bg-emerald-950/40 ring-1 ring-emerald-600'
                            : 'border-slate-300 dark:border-[#3A4354] bg-white dark:bg-[#131820]'
                        }`}
                      >
                        <div className="font-bold text-slate-900 dark:text-white">
                          HTTP Ad-Decision API
                        </div>
                        <div className="mt-0.5 text-[11px] text-slate-600 dark:text-slate-400">
                          Consulta POST /ad-decision en pre-fetch no bloqueante con fallback automático local.
                        </div>
                      </button>
                    </div>

                    <label className="block">
                      <span className="font-semibold text-slate-800 dark:text-slate-200">
                        Endpoint URL del Ad-Server (POST /ad-decision):
                      </span>
                      <input
                        type="url"
                        value={draftConnector.endpointUrl}
                        onChange={(e) =>
                          setDraftConnector((c) => ({ ...c, endpointUrl: e.target.value }))
                        }
                        placeholder="https://adserver.tu-dominio.com/ad-decision"
                        className="mt-1 w-full rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2.5 py-1.5 font-mono text-xs text-slate-900 dark:text-slate-100"
                      />
                    </label>

                    <div className="flex flex-wrap items-center gap-2 text-[11px]">
                      <a
                        href="/admodule/"
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 rounded border border-emerald-600 bg-emerald-50 px-2 py-1 font-semibold text-emerald-800 hover:bg-emerald-100 dark:bg-emerald-950/40 dark:text-emerald-200"
                      >
                        Abrir módulo de publicidad (campañas, creativos, pools)
                      </a>
                      <span className="text-slate-500 dark:text-slate-400">
                        El player oficial recibe los spots por <span className="font-mono">/api/onair</span>.
                      </span>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      <label className="block">
                        <span className="font-semibold text-slate-800 dark:text-slate-200">
                          Authorization Header (opcional):
                        </span>
                        <input
                          type="text"
                          value={draftConnector.apiKeyHeader ?? ''}
                          onChange={(e) =>
                            setDraftConnector((c) => ({ ...c, apiKeyHeader: e.target.value }))
                          }
                          placeholder="Bearer token-secreto"
                          className="mt-1 w-full rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2.5 py-1.5 font-mono text-xs text-slate-900 dark:text-slate-100"
                        />
                      </label>
                      <label className="block">
                        <span className="font-semibold text-slate-800 dark:text-slate-200">
                          Timeout máximo (ms):
                        </span>
                        <input
                          type="number"
                          min={150}
                          max={10000}
                          step={50}
                          value={draftConnector.timeoutMs}
                          onChange={(e) =>
                            setDraftConnector((c) => ({
                              ...c,
                              timeoutMs: Math.max(150, Math.min(10000, Number(e.target.value) || 1200)),
                            }))
                          }
                          className="mt-1 w-full rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2.5 py-1.5 font-mono text-xs text-slate-900 dark:text-slate-100 tabular-nums"
                        />
                      </label>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-slate-300 dark:border-[#333C4D] bg-white dark:bg-[#131820] p-2.5">
                      <label className="flex items-center gap-2 font-semibold text-slate-800 dark:text-slate-200 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={draftConnector.enabled}
                          onChange={(e) =>
                            setDraftConnector((c) => ({ ...c, enabled: e.target.checked }))
                          }
                          className="accent-[#2F6FED]"
                        />
                        Conector Activo
                      </label>
                      <label className="flex items-center gap-2 font-semibold text-slate-800 dark:text-slate-200">
                        <span>Política Fallback Local:</span>
                        <select
                          value={draftConnector.fallbackPolicy}
                          onChange={(e) =>
                            setDraftConnector((c) => ({
                              ...c,
                              fallbackPolicy: e.target.value === 'internal_promo' ? 'internal_promo' : 'local_slate',
                            }))
                          }
                          className="rounded border border-slate-400 dark:border-[#3A4354] bg-slate-50 dark:bg-[#1B212C] px-2 py-1 text-[11px] font-semibold text-slate-900 dark:text-slate-100"
                        >
                          <option value="local_slate">Slate Técnico Local</option>
                          <option value="internal_promo">Promo / Bumper Interno</option>
                        </select>
                      </label>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-300 dark:border-[#333C4D] pt-3">
                    <span className="font-mono text-[10px] text-slate-600 dark:text-slate-400">
                      Persistencia: lab/ad-connector.json
                    </span>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        onSaveAdConnector({
                          adConnector: draftConnector,
                          scteTriggers: draftTriggers,
                        })
                      }
                      className="rounded bg-[#2F6FED] px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
                    >
                      Guardar Conector y Triggers
                    </button>
                  </div>
                </div>
              )}

              {mgrTab === 'avails' && (
                <div className="space-y-2 flex-1 min-h-0 flex flex-col">
                  <div className="relative shrink-0">
                    <input
                      type="text"
                      value={mgrSearch}
                      onChange={(e) => setMgrSearch(e.target.value)}
                      placeholder="Buscar ventana avail..."
                      className="w-full rounded-[3px] border border-slate-400 dark:border-[#2C384D] bg-white dark:bg-[#0B0F16] px-3 py-1.5 pr-8 text-xs text-slate-900 dark:text-slate-100"
                    />
                    <Search className="pointer-events-none absolute right-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500 dark:text-slate-400" />
                  </div>
                  <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-slate-200 dark:divide-[#1B2433] rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-white dark:bg-[#0B0F16]">
                    {state.avails
                      .filter((av) => av.name.toLowerCase().includes(mgrSearch.toLowerCase()))
                      .map((av) => (
                        <div key={av.id} className="flex items-center justify-between gap-2 p-2.5 text-xs">
                          <div className="min-w-0">
                            <div className="font-semibold text-slate-900 dark:text-slate-100 truncate">
                              {av.name}
                            </div>
                            <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                              {formatDuration(av.targetDurationSec)} ({av.targetDurationSec}s) · SCTE #
                              {av.scte35.spliceEventId} · {(av.items ?? []).length} slots
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedPodId(av.id);
                              onChangeSubTab('pods');
                            }}
                            className="rounded border border-slate-400 dark:border-slate-600 bg-slate-100 dark:bg-[#2A313D] px-2.5 py-1 text-[11px] font-semibold text-slate-800 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-[#363E4D] shrink-0"
                          >
                            Editar en Paso 3
                          </button>
                        </div>
                      ))}
                  </div>
                </div>
              )}

              {mgrTab === 'triggers' && (
                <div className="space-y-2 flex-1 min-h-0 flex flex-col">
                  <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-slate-200 dark:divide-[#1B2433] rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-white dark:bg-[#0B0F16]">
                    {draftTriggers.map((trig) => (
                      <div
                        key={trig.id}
                        onClick={() => setSelectedTriggerId(trig.id)}
                        className={`flex cursor-pointer items-center justify-between gap-2 p-2.5 text-xs ${
                          trig.id === selectedTriggerId
                            ? 'bg-blue-50 dark:bg-blue-950/50'
                            : 'hover:bg-slate-50 dark:hover:bg-[#141B27]'
                        }`}
                      >
                        <div className="flex items-center gap-2.5">
                          <div className="flex h-10 w-16 items-center justify-center rounded bg-black font-mono text-[10px] font-bold text-white">
                            {trig.triggerType}
                          </div>
                          <div>
                            <div className="font-semibold text-slate-900 dark:text-slate-100">{trig.name}</div>
                            <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                              SegID {trig.segmentationTypeId} · {trig.tagFormat}
                            </div>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            const next = draftTriggers.map((t) =>
                              t.id === trig.id ? { ...t, enabled: !t.enabled } : t
                            );
                            setDraftTriggers(next);
                            onSaveAdConnector({ scteTriggers: next });
                          }}
                          className={`rounded px-2 py-0.5 text-[10px] font-bold ${
                            trig.enabled ? 'bg-amber-500 text-slate-950' : 'bg-slate-500 text-white'
                          }`}
                        >
                          {trig.enabled ? 'Armed' : 'Off'}
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {mgrTab === 'legacy' && (
                <div className="space-y-2 text-xs flex-1 min-h-0 flex flex-col">
                  <div className="shrink-0 rounded-[3px] border border-amber-400/70 bg-amber-50 dark:bg-amber-950/40 p-2.5 text-[11px] text-amber-900 dark:text-amber-200">
                    Las campañas y creatividades comerciales fueron desacopladas del núcleo Playout. Usa{' '}
                    <strong>&ldquo;Exportar Bundle Ad Externo&rdquo;</strong> para migrarlas al servicio Ad-Server dedicado sin perder datos históricos.
                  </div>
                  <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-slate-200 dark:divide-[#1B2433] rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-white dark:bg-[#0B0F16]">
                    {state.ad.campaigns.map((camp) => (
                      <div key={camp.id} className="flex items-center justify-between gap-2 p-2.5">
                        <div>
                          <div className="font-semibold text-slate-900 dark:text-slate-100">{camp.name}</div>
                          <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                            {camp.advertiser} · Prioridad {camp.priority} · {camp.deliveredImpressions} impresiones
                          </div>
                        </div>
                        <span
                          className={`rounded px-2 py-0.5 text-[10px] font-bold text-white ${
                            camp.active ? 'bg-emerald-600' : 'bg-slate-500'
                          }`}
                        >
                          {camp.active ? 'Exportable' : 'Pausada'}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Right Column: Live Ad-Decision Test Bench & HTTP Contract Inspector */}
          <div className="lg:col-span-6 flex flex-col min-h-0 overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-[#F4F7FB] dark:bg-[#0F141C] text-slate-900 dark:text-slate-100">
            <div className="shrink-0 flex items-center justify-between bg-[#DFE5EE] dark:bg-[#161D28] px-3 py-1.5 text-[11px] font-bold tracking-wider text-slate-900 dark:text-slate-100 uppercase border-b border-slate-300 dark:border-[#232D3E]">
              <span className="inline-flex items-center gap-1.5">
                <Radio className="h-3.5 w-3.5 text-amber-500" />
                Banco de Pruebas POST /ad-decision
              </span>
            </div>

            <div className="p-3.5 space-y-3 text-xs flex-1 min-h-0 overflow-y-auto flex flex-col justify-between">
              <div className="space-y-3">
                <div className="flex flex-wrap items-end gap-2">
                  <label className="flex-1 min-w-[200px]">
                    <span className="font-semibold text-slate-800 dark:text-slate-200">
                      Ventana Comercial (Avail) a probar:
                    </span>
                    <select
                      value={testAvailId}
                      onChange={(e) => setTestAvailId(e.target.value)}
                      className="mt-1 w-full rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2.5 py-1.5 text-slate-900 dark:text-slate-100"
                    >
                      {state.avails.map((av) => (
                        <option key={av.id} value={av.id}>
                          {av.name} ({av.targetDurationSec}s · SCTE #{av.scte35.spliceEventId})
                        </option>
                      ))}
                    </select>
                  </label>
                  <button
                    type="button"
                    disabled={busy || testDecisionBusy || !testAvailId}
                    onClick={async () => {
                      setTestDecisionBusy(true);
                      try {
                        const res = await onTestAdDecision({
                          availId: testAvailId,
                          connector: draftConnector,
                        });
                        setTestDecisionResult(res);
                      } finally {
                        setTestDecisionBusy(false);
                      }
                    }}
                    className="rounded bg-[#2E8B57] px-3.5 py-1.5 font-semibold text-white hover:bg-emerald-600 disabled:opacity-50 whitespace-nowrap"
                  >
                    {testDecisionBusy ? 'Consultando...' : 'Probar Decisión Externa'}
                  </button>
                </div>

                {testDecisionResult ? (
                  <div className="rounded border border-slate-300 dark:border-[#333C4D] bg-white dark:bg-[#131820] p-3 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 dark:border-[#2B3342] pb-2 font-mono text-[11px]">
                      <span
                        className={`rounded px-2 py-0.5 font-bold ${
                          testDecisionResult.usedFallback
                            ? 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300'
                            : 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300'
                        }`}
                      >
                        Fuente: {testDecisionResult.usedFallback ? 'Fallback Local' : 'Ad-Server / SSAI'} · {testDecisionResult.latencyMs}ms
                      </span>
                      <span className="text-slate-600 dark:text-slate-400">
                        Total Spots: {testDecisionResult.returnedDurationSec}s / {testDecisionResult.requestedDurationSec}s
                        {testDecisionResult.ok ? ' · OK' : ' · FALLBACK'}
                      </span>
                    </div>

                    {testDecisionResult.message && (
                      <div
                        className={`flex items-start gap-1.5 rounded px-2.5 py-1.5 text-[11px] ${
                          testDecisionResult.ok
                            ? 'bg-emerald-50 dark:bg-emerald-950/30 text-emerald-800 dark:text-emerald-200'
                            : 'bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-200'
                        }`}
                      >
                        <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                        <span>{testDecisionResult.message}</span>
                      </div>
                    )}

                    <div className="max-h-36 overflow-auto divide-y divide-slate-200 dark:divide-[#2B3342] font-mono text-[11px]">
                      {testDecisionResult.spots.map((sp) => (
                        <div key={sp.spotId} className="flex items-center justify-between gap-2 py-1.5">
                          <div className="min-w-0">
                            <div className="font-sans font-semibold text-slate-900 dark:text-slate-100 truncate">
                              {sp.title}
                            </div>
                            <div className="text-[10px] text-slate-500 dark:text-slate-400 truncate">
                              {sp.mediaUrl}
                            </div>
                          </div>
                          <span className="shrink-0 font-bold text-slate-800 dark:text-slate-200">
                            {sp.durationSec}s
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div className="rounded border border-slate-300 dark:border-[#333C4D] bg-white dark:bg-[#131820] p-3 text-[11px] text-slate-600 dark:text-slate-400">
                    <div className="font-semibold text-slate-800 dark:text-slate-200 mb-1">
                      Contrato HTTP Estándar (POST /ad-decision):
                    </div>
                    <pre className="overflow-auto font-mono text-[10px] leading-relaxed text-slate-700 dark:text-slate-300">
{`Request -> { availId, scteEventId, durationSec, rating, category, channelSlug }
Response <- { spots: [{ spotId, title, mediaUrl, durationSec, creativeUpid }] }`}
                    </pre>
                  </div>
                )}
              </div>

              <div className="border-t border-slate-300 dark:border-[#333C4D] pt-2.5 flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono">
                <span className="text-[#2E8B57] dark:text-emerald-400 font-semibold">
                  Estado Playout: as-run.json ({state.asRunLog.length} registros)
                </span>
                <span className="text-[#2E8B57] dark:text-emerald-400 font-semibold">
                  SCTE #{state.ad.lastDelivery.lastScteEventId ?? '—'} Listo
                </span>
              </div>
            </div>
          </div>
        </div>
      )}

      {nodeScopeMenu && (
        <>
          <div className="fixed inset-0 z-[118]" onClick={() => setNodeScopeMenu(null)} />
          <div
            className="fixed z-[119] w-72 rounded-[4px] border border-slate-300 bg-white p-2 text-xs shadow-2xl dark:border-[#2C384D] dark:bg-[#131924]"
            style={{ left: nodeScopeMenu.x, top: nodeScopeMenu.y }}
          >
            <div className="mb-1 text-[11px] font-bold uppercase tracking-wider text-slate-900 dark:text-slate-100">
              Alcance del nodo
            </div>
            <p className="mb-1.5 text-[11px] text-slate-600 dark:text-slate-400">
              {nodeScopeMenu.enabled ? 'Desactivar' : 'Activar'} este nodo en:
            </p>
            <button
              type="button"
              onClick={() => applyNodeScope(nodeScopeMenu, 'occurrence')}
              className="flex w-full items-start justify-between gap-2 rounded px-2 py-1.5 text-left text-slate-900 hover:bg-slate-100 dark:text-slate-100 dark:hover:bg-[#232A36]"
            >
              <span>
                Solo esta aparición
                <span className="block text-[10px] text-slate-500 dark:text-slate-400">
                  Predeterminado; no afecta a otros clips ni programas.
                </span>
              </span>
              <Check className="mt-0.5 h-3 w-3 shrink-0 text-[#2F6FED]" />
            </button>
            <button
              type="button"
              onClick={() => applyNodeScope(nodeScopeMenu, 'program')}
              className="flex w-full flex-col rounded px-2 py-1.5 text-left text-slate-900 hover:bg-slate-100 dark:text-slate-100 dark:hover:bg-[#232A36]"
            >
              Todas las apariciones de este clip en este programa
              <span className="text-[10px] text-slate-500 dark:text-slate-400">
                Aplica el mismo ajuste a cada tramo del clip dentro de este programa.
              </span>
            </button>
            <button
              type="button"
              onClick={() => {
                setNodeDefaultConfirm({
                  itemId: nodeScopeMenu.itemId,
                  nodeId: nodeScopeMenu.nodeId,
                  assetId: nodeScopeMenu.assetId,
                  enabled: nodeScopeMenu.enabled,
                  clipTitle:
                    state.sources.find((asset) => asset.id === nodeScopeMenu.assetId)?.title ??
                    nodeScopeMenu.assetId,
                });
                setNodeScopeMenu(null);
              }}
              className="flex w-full flex-col rounded px-2 py-1.5 text-left text-slate-900 hover:bg-slate-100 dark:text-slate-100 dark:hover:bg-[#232A36]"
            >
              Valor por defecto del clip…
              <span className="text-[10px] text-slate-500 dark:text-slate-400">
                Solo afecta a apariciones nuevas; los ajustes propios existentes no cambian.
              </span>
            </button>
          </div>
        </>
      )}

      {nodeDefaultConfirm && (
        <div className="fixed inset-0 z-[125] flex items-center justify-center bg-slate-950/70 p-4 backdrop-blur-sm">
          <div className="w-full max-w-md rounded-[6px] border border-slate-300 bg-white p-4 shadow-2xl dark:border-[#2C384D] dark:bg-[#131924]">
            <h3 className="text-sm font-bold text-slate-950 dark:text-white">
              Valor por defecto del clip
            </h3>
            <p className="mt-2 text-xs text-slate-700 dark:text-slate-300">
              Vas a <strong>{nodeDefaultConfirm.enabled ? 'activar' : 'desactivar'}</strong> este
              nodo por defecto en <strong>«{nodeDefaultConfirm.clipTitle}»</strong>.
            </p>
            <ul className="mt-2 list-disc space-y-1 pl-4 text-[11px] text-slate-600 dark:text-slate-400">
              <li>Afecta a las apariciones nuevas del clip en todos los programas.</li>
              <li>
                No modifica las apariciones que ya tienen un ajuste propio (activado o
                desactivado).
              </li>
              <li>No reescribe el resto de nodos, segmentos ni tramos ocultos del clip.</li>
            </ul>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                disabled={scopeBusy}
                onClick={() => setNodeDefaultConfirm(null)}
                className="rounded border border-slate-300 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-50 dark:border-[#3A4354] dark:text-slate-200 dark:hover:bg-[#232A36]"
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={scopeBusy}
                onClick={() => {
                  void confirmNodeDefault();
                }}
                className="rounded bg-[#2F6FED] px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
              >
                {scopeBusy ? 'Guardando…' : 'Confirmar'}
              </button>
            </div>
          </div>
        </div>
      )}

      {pendingLeave && (
        <div className="fixed inset-0 z-[120] flex items-center justify-center bg-slate-950/70 p-4 backdrop-blur-sm">          <div className="w-full max-w-md rounded-[6px] border border-slate-300 dark:border-[#2C384D] bg-white dark:bg-[#131924] p-4 shadow-2xl">
            <h3 className="text-sm font-bold text-slate-950 dark:text-white">
              Cambios sin guardar
            </h3>
            <p className="mt-2 text-xs text-slate-700 dark:text-slate-300">
              El programa «{draftProgram.title}» tiene cambios que aún no se han guardado.
            </p>
            <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setPendingLeave(null)}
                className="rounded border border-slate-400 dark:border-[#3A4354] bg-slate-100 dark:bg-[#232A36] px-3 py-1.5 text-xs font-semibold text-slate-800 dark:text-slate-100 hover:bg-slate-200 dark:hover:bg-[#2D3545]"
              >
                Seguir editando
              </button>
              <button
                type="button"
                onClick={() => {
                  const action = pendingLeave.action;
                  setPendingLeave(null);
                  action();
                }}
                className="rounded bg-red-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-red-500"
              >
                Descartar cambios
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  const action = pendingLeave.action;
                  setPendingLeave(null);
                  const saved = await saveDraftProgram();
                  if (saved) action();
                }}
                className="rounded bg-[#2F6FED] px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
              >
                Guardar y continuar
              </button>
            </div>
          </div>
        </div>
      )}

      <ProgramMonitorModal
        open={monitorOpen}
        onClose={() => setMonitorOpen(false)}
        program={displayProgram}
        state={state}
        sourceLabel={isNewProgramDraft ? 'Borrador sin guardar' : 'Paso 4 · programa en edición'}
      />
    </div>
  );
};
