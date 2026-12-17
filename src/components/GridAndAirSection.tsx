import React, { useEffect, useMemo, useRef, useState } from 'react';
import Hls from 'hls.js';
import {
  AlertTriangle,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  Copy,
  Lock,
  Play,
  Plus,
  RefreshCw,
  Search,
  Square,
  Trash2,
  Tv,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type {
  GridSlot,
  GridValidationIssue,
  LabWorkspaceState,
  LoopConfig,
  MetadataConfig,
  ProgramContainer,
  SlateInfo,
} from '../types/playout';
import { getChannelClockParts } from '../utils/channelClock';
import { useServerDraft } from '../utils/useServerDraft';
import { formatDuration } from '../utils/formatters';
import { BroadcastThumbnail } from './BroadcastThumbnail';
import { ProgramMonitorModal } from './ProgramMonitorModal';
import { TvStatic } from './TvStatic';

interface GridSaveOptions {
  date?: string;
  gridSettings?: {
    enforceFiveMinBoundaries?: boolean;
    preventOverlaps?: boolean;
    autoFillGapsWithSlate?: boolean;
  };
}

interface GridAndAirSectionProps {
  state: LabWorkspaceState;
  subTab: 'grid' | 'monitor' | 'contingency';
  onChangeSubTab: (tab: 'grid' | 'monitor' | 'contingency') => void;
  onGoBackToGrid?: () => void;
  onSaveGrid: (slots: GridSlot[], backupLabel?: string, options?: GridSaveOptions) => Promise<void>;
  onCompile: () => Promise<void>;
  onSaveContingency: (payload: {
    loop?: LoopConfig;
    slateInfo?: SlateInfo;
  }) => Promise<LabWorkspaceState | undefined>;
  onSaveSettings?: (payload: { metadataConfig?: MetadataConfig }) => Promise<void>;
  busy: boolean;
}

function minToClock(min: number): string {
  if (min >= 1440) return '24:00';
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function formatWindowSpan(min: number): string {
  const h = Math.floor(min / 60);
  const m = min % 60;
  if (h === 0) return `${m}m`;
  if (m === 0) return `${h}h`;
  return `${h}h ${m}m`;
}

function snap5(min: number): number {
  return Math.round(min / 5) * 5;
}

function quantizeStartUp(min: number, snap5Min: boolean): number {
  const clamped = Math.max(0, Math.min(1440, min));
  if (!snap5Min) return Math.ceil(clamped);
  return Math.min(1440, Math.ceil(clamped / 5) * 5);
}

function quantizeStartDown(min: number, snap5Min: boolean): number {
  const clamped = Math.max(0, Math.min(1440, min));
  if (!snap5Min) return Math.floor(clamped);
  return Math.floor(clamped / 5) * 5;
}

function findClosestNonOverlappingStart(
  otherSlots: GridSlot[],
  durationMin: number,
  desiredStartMin: number,
  currentStartMin: number,
  snap5Min: boolean
): number {
  const stepMin = snap5Min ? 5 : 1;
  const maxPossible = Math.max(0, 1440 - durationMin);
  const clampedDesired = Math.max(
    0,
    Math.min(maxPossible, Math.round(desiredStartMin / stepMin) * stepMin)
  );
  const merged = mergeGridIntervals(otherSlots);

  const gaps: Array<{ minStart: number; maxStart: number }> = [];
  let cursor = 0;
  for (const iv of merged) {
    if (iv.startMin > cursor) {
      const minStart = quantizeStartUp(cursor, snap5Min);
      const maxStart = quantizeStartDown(iv.startMin - durationMin, snap5Min);
      if (minStart <= maxStart) {
        gaps.push({ minStart, maxStart });
      }
    }
    cursor = Math.max(cursor, iv.endMin);
  }
  if (cursor < 1440) {
    const minStart = quantizeStartUp(cursor, snap5Min);
    const maxStart = quantizeStartDown(1440 - durationMin, snap5Min);
    if (minStart <= maxStart) {
      gaps.push({ minStart, maxStart });
    }
  }

  if (gaps.length === 0) {
    return currentStartMin;
  }

  let bestStart = currentStartMin;
  let bestDist = Infinity;
  let bestTieDist = Infinity;

  for (const g of gaps) {
    const candidate = Math.max(g.minStart, Math.min(g.maxStart, clampedDesired));
    const dist = Math.abs(candidate - clampedDesired);
    const tieDist = Math.abs(candidate - currentStartMin);
    if (dist < bestDist || (dist === bestDist && tieDist < bestTieDist)) {
      bestDist = dist;
      bestTieDist = tieDist;
      bestStart = candidate;
    }
  }

  return bestStart;
}

function mergeGridIntervals(slots: GridSlot[]): Array<{ startMin: number; endMin: number }> {
  const valid = slots
    .filter((s) => s.endMin > s.startMin)
    .map((s) => ({
      startMin: Math.max(0, s.startMin),
      endMin: Math.min(1440, s.endMin),
    }))
    .sort((a, b) => a.startMin - b.startMin);

  const merged: Array<{ startMin: number; endMin: number }> = [];
  for (const iv of valid) {
    const last = merged[merged.length - 1];
    if (!last || iv.startMin > last.endMin) {
      merged.push({ ...iv });
    } else {
      last.endMin = Math.max(last.endMin, iv.endMin);
    }
  }
  return merged;
}

function findFreeStartInRange(
  merged: Array<{ startMin: number; endMin: number }>,
  fromMin: number,
  requiredDurMin: number,
  snap5Min: boolean
): number | null {
  let cursor = quantizeStartUp(fromMin, snap5Min);
  const needed = Math.max(1, requiredDurMin);

  for (const iv of merged) {
    if (iv.endMin <= cursor) continue;
    if (cursor < iv.startMin) {
      if (iv.startMin - cursor >= needed) {
        return cursor < 1440 ? cursor : null;
      }
      cursor = quantizeStartUp(iv.endMin, snap5Min);
    } else {
      cursor = quantizeStartUp(iv.endMin, snap5Min);
    }
  }

  if (cursor < 1440 && 1440 - cursor >= needed) {
    return cursor;
  }
  return null;
}

function findNextFreeStart(
  slots: GridSlot[],
  anchorMin: number,
  snap5Min: boolean,
  requiredDurMin = 1
): { startMin: number; fitsDuration: boolean; dayFull: boolean } {
  const merged = mergeGridIntervals(slots);
  const exactUpcoming = findFreeStartInRange(merged, anchorMin, requiredDurMin, snap5Min);
  if (exactUpcoming !== null) {
    return { startMin: exactUpcoming, fitsDuration: true, dayFull: false };
  }

  const exactEarlier = findFreeStartInRange(merged, 0, requiredDurMin, snap5Min);
  if (exactEarlier !== null) {
    return { startMin: exactEarlier, fitsDuration: true, dayFull: false };
  }

  if (requiredDurMin > 1) {
    const anyUpcoming = findFreeStartInRange(merged, anchorMin, 1, snap5Min);
    if (anyUpcoming !== null) {
      return { startMin: anyUpcoming, fitsDuration: false, dayFull: false };
    }
    const anyEarlier = findFreeStartInRange(merged, 0, 1, snap5Min);
    if (anyEarlier !== null) {
      return { startMin: anyEarlier, fitsDuration: false, dayFull: false };
    }
  }

  const fallback = quantizeStartUp(anchorMin, snap5Min);
  return {
    startMin: fallback >= 1440 ? 0 : fallback,
    fitsDuration: false,
    dayFull: true,
  };
}

function validateDraftGridClient(
  grid: GridSlot[],
  programs: ProgramContainer[],
  enforceFiveMin: boolean
): GridValidationIssue[] {
  const issues: GridValidationIssue[] = [];
  const sorted = [...grid].sort((a, b) => a.startMin - b.startMin);
  const programMap = new Map(programs.map((p) => [p.id, p]));

  for (let i = 0; i < sorted.length; i++) {
    const slot = sorted[i];
    if (!programMap.has(slot.programId)) {
      issues.push({
        id: `iss-missing-${slot.id}`,
        severity: 'error',
        code: 'MISSING_PROGRAM',
        slotId: slot.id,
        atTime: slot.startTime,
        message: `El bloque ${slot.startTime} apunta a un programa inexistente (${slot.programId}).`,
      });
    }

    if (enforceFiveMin && (slot.startMin % 5 !== 0 || slot.endMin % 5 !== 0)) {
      issues.push({
        id: `iss-boundary-${slot.id}`,
        severity: 'error',
        code: 'BOUNDARY_NOT_5M',
        slotId: slot.id,
        atTime: slot.startTime,
        message: `Frontera inválida en ${slot.startTime}–${slot.endTime} (${slot.programTitle}): debe comenzar y terminar en múltiplos de :00 / :05.`,
      });
    }

    if (i > 0) {
      const prev = sorted[i - 1];
      if (slot.startMin < prev.endMin) {
        issues.push({
          id: `iss-overlap-${slot.id}`,
          severity: 'error',
          code: 'OVERLAP',
          slotId: slot.id,
          atTime: slot.startTime,
          message: `Solapamiento entre ${prev.startTime}–${prev.endTime} y ${slot.startTime}–${slot.endTime}.`,
        });
      } else if (slot.startMin > prev.endMin) {
        issues.push({
          id: `iss-gap-${slot.id}`,
          severity: 'warning',
          code: 'GAP',
          slotId: slot.id,
          atTime: prev.endTime,
          message: `Hueco sin programar de ${slot.startMin - prev.endMin} min entre ${prev.endTime} y ${slot.startTime}.`,
        });
      }
    }
  }

  if (sorted.length > 0) {
    if (sorted[0].startMin > 0) {
      issues.push({
        id: 'iss-head-gap',
        severity: 'warning',
        code: 'GAP',
        atTime: '00:00',
        message: `Inicio de jornada descubierto desde 00:00 hasta ${sorted[0].startTime}.`,
      });
    }
    const last = sorted[sorted.length - 1];
    if (last.endMin < 1440) {
      issues.push({
        id: 'iss-tail-gap',
        severity: 'warning',
        code: 'DAY_INCOMPLETE',
        atTime: last.endTime,
        message: `Restan ${1440 - last.endMin} min sin programar desde ${last.endTime} hasta 24:00.`,
      });
    }
  } else {
    issues.push({
      id: 'iss-empty-grid',
      severity: 'warning',
      code: 'DAY_INCOMPLETE',
      atTime: '00:00',
      message: 'La parrilla de este día está vacía.',
    });
  }

  return issues.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === 'error' ? -1 : 1;
    return a.atTime.localeCompare(b.atTime);
  });
}

export const GridAndAirSection: React.FC<GridAndAirSectionProps> = ({
  state,
  subTab,
  onChangeSubTab,
  onSaveGrid,
  onCompile,
  onSaveContingency,
  busy,
}) => {
  // === GRID EDITOR (Screen 05) ===
  const initialDate =
    state.activeGridDate || getChannelClockParts(state.metadataConfig.channelTimezone).dateIso;
  const [selectedDate, setSelectedDate] = useState<string>(initialDate);
  const [draftGrid, setDraftGrid] = useState<GridSlot[]>(
    () => state.gridsByDate?.[initialDate] ?? state.grid
  );
  const [dirtyGrid, setDirtyGrid] = useState(false);
  const [gridNotice, setGridNotice] = useState<{
    kind: 'truncated' | 'blocked';
    slotId?: string;
    programTitle: string;
    scheduledDurMin: number;
    originalDurMin: number;
    blockedByTitle?: string;
    blockedEndClock?: string;
    suggestedStartMin?: number;
    message: string;
  } | null>(null);

  const [windowStartMin, setWindowStartMin] = useState<number>(() => {
    const h = getChannelClockParts(state.metadataConfig.channelTimezone).hours;
    return Math.min(1320, Math.floor(h / 2) * 2 * 60);
  });
  const [windowDurationMin, setWindowDurationMin] = useState<number>(120);
  const nleTrackRef = useRef<HTMLDivElement | null>(null);
  const timelineStripRef = useRef<HTMLDivElement | null>(null);
  const [draggingSlotId, setDraggingSlotId] = useState<string | null>(null);
  const [resizingSlotState, setResizingSlotState] = useState<{ id: string; edge: 'left' | 'right' } | null>(null);
  const [selectedSlotId, setSelectedSlotId] = useState<string>(state.grid[0]?.id ?? '');
  const [monitorTarget, setMonitorTarget] = useState<{
    programId: string;
    label: string;
    remainingSlotSec?: number;
  } | null>(null);
  const [progDurFilter, setProgDurFilter] = useState<'all' | 'long' | 5 | 15 | 30 | 60>('all');
  const [progSearch, setProgSearch] = useState('');
  const [autoNextTime, setAutoNextTime] = useState(true);
  const [manualStartTime, setManualStartTime] = useState(() => {
    const next = findNextFreeStart(
      state.grid,
      getChannelClockParts(state.metadataConfig.channelTimezone).minOfDay,
      state.metadataConfig.enforceFiveMinBoundaries,
      1
    );
    return minToClock(next.startMin);
  });

  const [snapBoundaries, setSnapBoundaries] = useState(state.metadataConfig.enforceFiveMinBoundaries);
  const [preventOverlaps, setPreventOverlaps] = useState(state.metadataConfig.preventOverlaps ?? true);
  const [autoFillSlate, setAutoFillSlate] = useState(state.metadataConfig.autoFillGapsWithSlate ?? true);

  const getSavedGridForDate = (dateIso: string): GridSlot[] => {
    if (state.gridsByDate && Object.prototype.hasOwnProperty.call(state.gridsByDate, dateIso)) {
      return state.gridsByDate[dateIso] ?? [];
    }
    return dateIso === state.activeGridDate ? state.grid : [];
  };

  const draftGridRef = useRef(draftGrid);
  draftGridRef.current = draftGrid;
  const dirtyGridRef = useRef(dirtyGrid);
  dirtyGridRef.current = dirtyGrid;
  const lastSavedGridKeyRef = useRef(JSON.stringify(state.gridsByDate?.[initialDate] ?? state.grid));
  const lastGridDateRef = useRef(initialDate);
  useEffect(() => {
    const nextSaved = getSavedGridForDate(selectedDate);
    const nextKey = JSON.stringify(nextSaved);
    const dateChanged = lastGridDateRef.current !== selectedDate;
    const draftKey = JSON.stringify(draftGridRef.current);
    if (!dateChanged && !dirtyGridRef.current && nextKey === lastSavedGridKeyRef.current) return;
    // Un refresco externo no debe borrar una parrilla editada sin guardar:
    // si el borrador sucio aún no coincide con lo guardado en servidor, se
    // conserva (cuando nuestro guardado responde, nextKey ya coincide con el
    // borrador y sí se sincroniza).
    if (!dateChanged && dirtyGridRef.current && nextKey !== draftKey) {
      return;
    }
    lastGridDateRef.current = selectedDate;
    lastSavedGridKeyRef.current = nextKey;
    setDraftGrid(nextSaved);
    setDirtyGrid(false);
    if (!nextSaved.some((s) => s.id === selectedSlotId)) {
      setSelectedSlotId(nextSaved[0]?.id ?? '');
    }
  }, [state.grid, state.gridsByDate, state.activeGridDate, selectedDate]);

  useEffect(() => {
    setSnapBoundaries(state.metadataConfig.enforceFiveMinBoundaries);
    setPreventOverlaps(state.metadataConfig.preventOverlaps ?? true);
    setAutoFillSlate(state.metadataConfig.autoFillGapsWithSlate ?? true);
  }, [
    state.metadataConfig.enforceFiveMinBoundaries,
    state.metadataConfig.preventOverlaps,
    state.metadataConfig.autoFillGapsWithSlate,
  ]);

  const handleSelectDate = (nextDate: string) => {
    if (!nextDate) return;
    setSelectedDate(nextDate);
    const nextSaved = getSavedGridForDate(nextDate);
    setDraftGrid(nextSaved);
    setSelectedSlotId(nextSaved[0]?.id ?? '');
    setDirtyGrid(false);
    setGridNotice(null);
    // El día elegido define el «próximo hueco»: hoy arranca en la hora actual,
    // cualquier otra fecha empieza a las 00:00. También se lleva la vista al
    // inicio de ese día para no seguir mirando la franja de la hora actual.
    const channelNow = getChannelClockParts(state.metadataConfig.channelTimezone, new Date());
    const dayIsToday = nextDate === (state.activeGridDate || channelNow.dateIso);
    const anchorMin = dayIsToday ? channelNow.minOfDay : 0;
    const firstFree = findNextFreeStart(nextSaved, anchorMin, snapBoundaries, 1);
    setManualStartTime(minToClock(firstFree.startMin));
    if (!dayIsToday) setTimelineWindow(0, windowDurationMin);
  };

  // === MONITOR & LIVE CLOCK (Screen 06) ===
  const [nowTick, setNowTick] = useState(() => new Date());
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);
  // Qué feed se ve en el reproductor del monitor: el normal (con comerciales) o
  // el limpio que reciben los proveedores (slate en vez de spots).
  const [feedMode, setFeedMode] = useState<'normal' | 'clean' | 'player'>('player');
  const [vuLevel, setVuLevel] = useState(14);
  const hlsVideoRef = useRef<HTMLVideoElement | null>(null);
  const hlsInstanceRef = useRef<Hls | null>(null);
  const [hlsStatus, setHlsStatus] = useState<'idle' | 'loading' | 'playing' | 'error'>('idle');
  const [hlsError, setHlsError] = useState<string | null>(null);
  const [hlsRetryNonce, setHlsRetryNonce] = useState(0);
  // El manifiesto vivo avanza cada segDur: se pide aparte del workspace para que
  // el fragmento .m3u8 se refresque solo aunque no haya ninguna accion del usuario.
  const [manifestPreview, setManifestPreview] = useState<string>(state.hlsManifestPreview);
  const [encoderStatus, setEncoderStatus] = useState<{
    active: number;
    queued: number;
    inFlight: number;
    at: number;
  } | null>(null);

  // Fuera de aire no se pide HLS: el monitor queda en negro estático. El feed
  // nativo sigue disponible para proveedores, pero el monitor no lo reproduce.
  const monitorClock = getChannelClockParts(
    state.metadataConfig.channelTimezone || 'UTC',
    nowTick
  );
  const monitorHasItem = state.schedule.queue.some(
    (item) =>
      monitorClock.secOfDay >= item.startSecOfDay &&
      monitorClock.secOfDay < item.endSecOfDay
  );
  const monitorOffAir = !state.loop.active && !monitorHasItem;

  useEffect(() => {
    if (subTab !== 'monitor') return;
    let cancelled = false;
    const loadEncoder = async () => {
      try {
        const res = await fetch('/api/system/stats', { cache: 'no-store' });
        if (!res.ok) return;
        const data = (await res.json()) as { encoder?: typeof encoderStatus };
        if (!cancelled) setEncoderStatus(data.encoder ?? null);
      } catch {
        // sin red: se conserva el último estado
      }
    };
    void loadEncoder();
    const timer = window.setInterval(loadEncoder, 2000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [subTab]);

  useEffect(() => {
    if (monitorOffAir) {
      setManifestPreview('');
      return;
    }
    let cancelled = false;
    const previewPath =
      feedMode === 'clean'
        ? '/api/hls/live-clean.m3u8'
        : feedMode === 'player'
          ? '/api/hls/live-player.m3u8'
          : '/api/hls/live.m3u8';
    const loadPreview = async () => {
      try {
        const res = await fetch(previewPath, { cache: 'no-store' });
        if (!res.ok) return;
        const text = await res.text();
        if (!cancelled) setManifestPreview(text);
      } catch {
        // sin red: se conserva el ultimo fragmento
      }
    };
    void loadPreview();
    const timer = window.setInterval(loadPreview, 4000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [feedMode, monitorOffAir]);

  useEffect(() => {
    const t = window.setInterval(() => {
      setNowTick(new Date());
      setVuLevel(11 + Math.floor(Math.random() * 6));
    }, 850);
    return () => window.clearInterval(t);
  }, []);

  // El aviso de red no debe quedarse pegado si el video ya avanza. Si el video
  // se detiene, el timeupdate deja de limpiarlo y el aviso vuelve a ser visible.
  useEffect(() => {
    const video = hlsVideoRef.current;
    if (!video) return;
    const clearWhenPlaying = () => {
      if (!video.paused && video.readyState >= 3) {
        setHlsStatus('playing');
        setHlsError(null);
      }
    };
    video.addEventListener('timeupdate', clearWhenPlaying);
    video.addEventListener('playing', clearWhenPlaying);
    return () => {
      video.removeEventListener('timeupdate', clearWhenPlaying);
      video.removeEventListener('playing', clearWhenPlaying);
    };
  }, [subTab, feedMode]);

  useEffect(() => {
    if (subTab !== 'monitor' || monitorOffAir) {
      if (hlsInstanceRef.current) {
        hlsInstanceRef.current.destroy();
        hlsInstanceRef.current = null;
      }
      setHlsStatus('idle');
      setHlsError(null);
      return;
    }

    const videoEl = hlsVideoRef.current;
    if (!videoEl) return;

    const streamUrl = `${
      feedMode === 'clean'
        ? '/api/hls/live-clean.m3u8'
        : feedMode === 'player'
          ? '/api/hls/live-player.m3u8'
          : '/api/hls/live.m3u8'
    }?v=${encodeURIComponent(
      `${feedMode}-${state.schedule.compiledAt}-${state.loop.active ? 'loop' : 'lin'}-${state.metadataConfig.channelTimezone || ''}-${hlsRetryNonce}`
    )}`;

    if (hlsInstanceRef.current) {
      hlsInstanceRef.current.destroy();
      hlsInstanceRef.current = null;
    }

    setHlsStatus('loading');
    setHlsError(null);

    if (Hls.isSupported()) {
      const hls = new Hls({
        enableWorker: true,
        lowLatencyMode: false,
        liveSyncDurationCount: 2,
        liveMaxLatencyDurationCount: 6,
        maxBufferLength: 16,
        manifestLoadingTimeOut: 15000,
        fragLoadingTimeOut: 25000,
      });
      hlsInstanceRef.current = hls;

      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        setHlsStatus('playing');
        videoEl.play().catch(() => {});
      });

      hls.on(Hls.Events.FRAG_LOADED, () => {
        setHlsStatus('playing');
        setHlsError(null);
      });

      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (!data.fatal) return;
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
          setHlsError('Reconectando HLS...');
          hls.startLoad();
        } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          hls.recoverMediaError();
        } else {
          setHlsStatus('error');
          setHlsError(data.details || 'Error en reproducción HLS.');
        }
      });

      hls.loadSource(streamUrl);
      hls.attachMedia(videoEl);

      return () => {
        hls.destroy();
        hlsInstanceRef.current = null;
      };
    }

    if (videoEl.canPlayType('application/vnd.apple.mpegurl')) {
      videoEl.src = streamUrl;
      videoEl.play().catch(() => {});
      setHlsStatus('playing');
    } else {
      setHlsStatus('error');
      setHlsError('El navegador no soporta MSE ni reproducción HLS nativa.');
    }
    return undefined;
  }, [
    subTab,
    feedMode,
    monitorOffAir,
    state.schedule.compiledAt,
    state.loop.active,
    state.metadataConfig.channelTimezone,
    state.metadataConfig.hlsSegmentDurationSec,
    hlsRetryNonce,
  ]);

  // === CONTINGENCY ===
  // La contingencia (loop y slate) también es un borrador: el refresco
  // periódico del workspace no debe deshacer cambios sin guardar.
  const [draftLoop, setDraftLoop] = useState<LoopConfig>(state.loop);
  const serverLoopJsonRef = useRef<string>(JSON.stringify(state.loop));
  useEffect(() => {
    const serverJson = JSON.stringify(state.loop);
    if (serverJson === serverLoopJsonRef.current) return;
    const previousServerJson = serverLoopJsonRef.current;
    serverLoopJsonRef.current = serverJson;
    // Solo adopta el estado del servidor si el borrador está limpio; así un
    // cambio sin guardar no se pisa en el refresco periódico.
    setDraftLoop((current) =>
      JSON.stringify(current) === previousServerJson ? state.loop : current
    );
  }, [state.loop]);
  const saveLoop = async (next: LoopConfig): Promise<void> => {
    const updated = await onSaveContingency({ loop: next });
    if (!updated) return;
    // El guardado del loop adopta la versión confirmada por el servidor aunque
    // el borrador tuviera cambios: evita que un «Guardar Loop» posterior
    // reenvíe un `active` viejo y reactive la contingencia.
    serverLoopJsonRef.current = JSON.stringify(updated.loop);
    setDraftLoop(updated.loop);
  };
  const [draftSlate, setDraftSlate] = useServerDraft<SlateInfo>(state.slateInfo);
  const [loopPickAssetId, setLoopPickAssetId] = useState(state.sources[0]?.id ?? '');

  const windowEndMin = Math.min(1440, windowStartMin + windowDurationMin);
  const activeSpanMin = Math.max(30, windowEndMin - windowStartMin);

  const setTimelineWindow = (nextStart: number, nextDuration: number) => {
    const dur = Math.max(30, Math.min(1440, snap5(nextDuration)));
    const start = Math.max(0, Math.min(1440 - dur, snap5(nextStart)));
    setWindowDurationMin(dur);
    setWindowStartMin(start);
  };

  const zoomTimelineAroundCenter = (nextDuration: number) => {
    const center = windowStartMin + activeSpanMin / 2;
    const dur = Math.max(30, Math.min(1440, snap5(nextDuration)));
    setTimelineWindow(center - dur / 2, dur);
  };

  const startNleDrag = (mode: 'pan' | 'left' | 'right', clientX: number) => {
    const trackEl = nleTrackRef.current;
    if (!trackEl) return;
    const rect = trackEl.getBoundingClientRect();
    if (rect.width <= 0) return;

    const initStart = windowStartMin;
    const initDur = activeSpanMin;
    const initEnd = initStart + initDur;

    const onMove = (ev: PointerEvent) => {
      const deltaMin = ((ev.clientX - clientX) / rect.width) * 1440;
      if (mode === 'pan') {
        const nextStart = Math.max(0, Math.min(1440 - initDur, snap5(initStart + deltaMin)));
        setWindowStartMin(nextStart);
      } else if (mode === 'left') {
        const nextStart = Math.max(0, Math.min(initEnd - 30, snap5(initStart + deltaMin)));
        setWindowStartMin(nextStart);
        setWindowDurationMin(initEnd - nextStart);
      } else {
        const nextEnd = Math.min(1440, Math.max(initStart + 30, snap5(initEnd + deltaMin)));
        setWindowDurationMin(nextEnd - initStart);
      }
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const moveSlotToStart = (slotId: string, nextStartMin: number, durationMin: number) => {
    const nextEndMin = Math.min(1440, nextStartMin + durationMin);
    setDirtyGrid(true);
    setDraftGrid((prev) =>
      prev
        .map((s) =>
          s.id === slotId
            ? {
                ...s,
                startMin: nextStartMin,
                endMin: nextEndMin,
                startTime: minToClock(nextStartMin),
                endTime: minToClock(nextEndMin),
                durationMin: nextEndMin - nextStartMin,
              }
            : s
        )
        .sort((a, b) => a.startMin - b.startMin)
    );
  };

  const canNudgeSlotBy = (slot: GridSlot, deltaMin: number): boolean => {
    const durationMin = Math.max(1, slot.endMin - slot.startMin);
    const nextStart = slot.startMin + deltaMin;
    const nextEnd = nextStart + durationMin;
    if (nextStart < 0 || nextEnd > 1440) return false;
    if (!preventOverlaps) return true;
    return !draftGrid.some(
      (s) => s.id !== slot.id && s.startMin < nextEnd && s.endMin > nextStart
    );
  };

  const nudgeSlotBy = (slot: GridSlot, deltaMin: number) => {
    if (!canNudgeSlotBy(slot, deltaMin)) return;
    const durationMin = Math.max(1, slot.endMin - slot.startMin);
    moveSlotToStart(slot.id, slot.startMin + deltaMin, durationMin);
  };

  const resizeSlotEdge = (
    slotId: string,
    edge: 'left' | 'right',
    newTargetMin: number
  ) => {
    setDirtyGrid(true);
    setDraftGrid((prev) => {
      const target = prev.find((s) => s.id === slotId);
      if (!target) return prev;
      const otherSlots = prev.filter((s) => s.id !== slotId);
      const stepMin = snapBoundaries ? 5 : 1;
      const prog = state.programs.find((p) => p.id === target.programId);
      const maxProgMin = prog ? prog.targetMinutes : target.endMin - target.startMin;

      let nextStart = target.startMin;
      let nextEnd = target.endMin;

      if (edge === 'right') {
        let limitEnd = 1440;
        if (preventOverlaps) {
          for (const o of otherSlots) {
            if (o.startMin >= target.endMin && o.startMin < limitEnd) {
              limitEnd = o.startMin;
            }
          }
        }
        const maxAllowedEnd = Math.min(limitEnd, 1440, target.startMin + maxProgMin);
        const minAllowedEnd = Math.min(maxAllowedEnd, target.startMin + stepMin);
        const snappedEnd = Math.round(newTargetMin / stepMin) * stepMin;
        nextEnd = Math.max(target.startMin + 1, Math.max(minAllowedEnd, Math.min(maxAllowedEnd, snappedEnd)));
      } else {
        let limitStart = 0;
        if (preventOverlaps) {
          for (const o of otherSlots) {
            if (o.endMin <= target.startMin && o.endMin > limitStart) {
              limitStart = o.endMin;
            }
          }
        }
        const minAllowedStart = Math.max(limitStart, 0, target.endMin - maxProgMin);
        const maxAllowedStart = Math.max(minAllowedStart, target.endMin - stepMin);
        const snappedStart = Math.round(newTargetMin / stepMin) * stepMin;
        nextStart = Math.min(target.endMin - 1, Math.max(minAllowedStart, Math.min(maxAllowedStart, snappedStart)));
      }

      if (nextStart === target.startMin && nextEnd === target.endMin) {
        return prev;
      }

      return prev
        .map((s) =>
          s.id === slotId
            ? {
                ...s,
                startMin: nextStart,
                endMin: nextEnd,
                startTime: minToClock(nextStart),
                endTime: minToClock(nextEnd),
                durationMin: nextEnd - nextStart,
              }
            : s
        )
        .sort((a, b) => a.startMin - b.startMin);
    });
  };

  const startSlotResize = (slot: GridSlot, edge: 'left' | 'right', clientX: number) => {
    setSelectedSlotId(slot.id);
    const stripEl = timelineStripRef.current;
    if (!stripEl) return;
    const rect = stripEl.getBoundingClientRect();
    if (rect.width <= 0) return;

    setResizingSlotState({ id: slot.id, edge });
    const initStart = slot.startMin;
    const initEnd = slot.endMin;

    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - clientX;
      const deltaMin = (dx / rect.width) * activeSpanMin;
      if (edge === 'right') {
        resizeSlotEdge(slot.id, 'right', initEnd + deltaMin);
      } else {
        resizeSlotEdge(slot.id, 'left', initStart + deltaMin);
      }
    };

    const onUp = () => {
      setResizingSlotState(null);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  const startSlotDrag = (slot: GridSlot, clientX: number) => {
    setSelectedSlotId(slot.id);
    const stripEl = timelineStripRef.current;
    if (!stripEl) return;
    const rect = stripEl.getBoundingClientRect();
    if (rect.width <= 0) return;

    const initStartMin = slot.startMin;
    const durationMin = Math.max(1, slot.endMin - slot.startMin);
    const stepMin = snapBoundaries ? 5 : 1;
    const otherSlots = draftGrid.filter((s) => s.id !== slot.id);
    let latestStartMin = initStartMin;
    let activated = false;

    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - clientX;
      if (!activated && Math.abs(dx) < 3) return;
      if (!activated) {
        activated = true;
        setDraggingSlotId(slot.id);
      }

      const rawDeltaMin = (dx / rect.width) * activeSpanMin;
      const desired = initStartMin + rawDeltaMin;
      const nextStart = preventOverlaps
        ? findClosestNonOverlappingStart(
            otherSlots,
            durationMin,
            desired,
            latestStartMin,
            snapBoundaries
          )
        : Math.max(
            0,
            Math.min(1440 - durationMin, Math.round(desired / stepMin) * stepMin)
          );

      if (nextStart !== latestStartMin) {
        latestStartMin = nextStart;
        moveSlotToStart(slot.id, nextStart, durationMin);
      }
    };

    const onUp = () => {
      setDraggingSlotId(null);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  const rulerTickStepMin =
    activeSpanMin <= 45
      ? 5
      : activeSpanMin <= 150
        ? 10
        : activeSpanMin <= 240
          ? 20
          : activeSpanMin <= 480
            ? 30
            : activeSpanMin <= 840
              ? 60
              : 120;

  const rulerTicks = useMemo(() => {
    const ticks: number[] = [];
    const firstTick = Math.ceil(windowStartMin / rulerTickStepMin) * rulerTickStepMin;
    for (let m = firstTick; m <= windowEndMin; m += rulerTickStepMin) {
      ticks.push(m);
    }
    return ticks;
  }, [windowStartMin, windowEndMin, rulerTickStepMin]);

  const zoomSliderValue = useMemo(() => {
    const clamped = Math.max(30, Math.min(1440, activeSpanMin));
    return Math.round((Math.log(clamped / 1440) / Math.log(30 / 1440)) * 100);
  }, [activeSpanMin]);

  const visibleWindowSlots = useMemo(
    () => draftGrid.filter((s) => s.endMin > windowStartMin && s.startMin < windowEndMin),
    [draftGrid, windowStartMin, windowEndMin]
  );

  const selectedSlot = useMemo(
    () => draftGrid.find((s) => s.id === selectedSlotId) ?? visibleWindowSlots[0] ?? draftGrid[0],
    [draftGrid, visibleWindowSlots, selectedSlotId]
  );

  const chClockForGrid = getChannelClockParts(state.metadataConfig.channelTimezone, nowTick);
  // «Próximo hueco libre» depende del día que se está programando: si es la
  // parrilla de hoy se arranca en la hora actual; para cualquier otra fecha el
  // día empieza a las 00:00 (antes se sugerían horas del final del día).
  const todayIsoForGrid = state.activeGridDate || chClockForGrid.dateIso;
  const isEditingTodayForGrid = selectedDate === todayIsoForGrid;
  const placementAnchorMin = isEditingTodayForGrid ? chClockForGrid.minOfDay : 0;

  const nextAutoPlacement = useMemo(
    () => findNextFreeStart(draftGrid, placementAnchorMin, snapBoundaries, 1),
    [draftGrid, placementAnchorMin, snapBoundaries]
  );

  const nextAutoStartClock = minToClock(nextAutoPlacement.startMin);
  const insertStartTime = autoNextTime ? nextAutoStartClock : manualStartTime;

  const getShiftAnalysis = (slot: GridSlot) => {
    const prog = state.programs.find((p) => p.id === slot.programId);
    const targetDur = prog?.targetMinutes ?? slot.durationMin;
    const desiredEnd = Math.min(1440, slot.startMin + targetDur);
    const neededExpansion = Math.max(0, desiredEnd - slot.endMin);
    const sorted = [...draftGrid].sort((a, b) => a.startMin - b.startMin);
    const after = sorted.filter((s) => s.id !== slot.id && s.startMin >= slot.endMin);
    const nextSlot = after[0];

    if (neededExpansion === 0) {
      return {
        isIncomplete: false,
        originalDurMin: targetDur,
        desiredEnd,
        neededExpansion: 0,
        shiftNeeded: 0,
        nextSlot: null as GridSlot | null,
        followingCount: 0,
        canExpandFree: false,
        canShiftNext: false,
        canShiftAll: false,
      };
    }

    if (!nextSlot || nextSlot.startMin >= desiredEnd) {
      return {
        isIncomplete: true,
        originalDurMin: targetDur,
        desiredEnd,
        neededExpansion,
        shiftNeeded: 0,
        nextSlot: nextSlot ?? null,
        followingCount: after.length,
        canExpandFree: desiredEnd <= 1440,
        canShiftNext: false,
        canShiftAll: false,
      };
    }

    const shiftNeeded = desiredEnd - nextSlot.startMin;
    const secondLimit = after[1] ? after[1].startMin : 1440;
    const canShiftNext = nextSlot.endMin + shiftNeeded <= secondLimit;

    let cascadeCursor = desiredEnd;
    let canShiftAll = true;
    for (const s of after) {
      const shiftedStart = Math.max(s.startMin, cascadeCursor);
      const shiftedEnd = shiftedStart + s.durationMin;
      if (shiftedEnd > 1440) {
        canShiftAll = false;
        break;
      }
      cascadeCursor = shiftedEnd;
    }

    return {
      isIncomplete: true,
      originalDurMin: targetDur,
      desiredEnd,
      neededExpansion,
      shiftNeeded,
      nextSlot,
      followingCount: after.length,
      canExpandFree: false,
      canShiftNext,
      canShiftAll,
    };
  };

  const restoreSlotFullDuration = (slotId: string) => {
    const slot = draftGrid.find((s) => s.id === slotId);
    if (!slot) return;
    const analysis = getShiftAnalysis(slot);
    if (!analysis.canExpandFree) return;
    setDirtyGrid(true);
    setDraftGrid((prev) =>
      prev
        .map((s) =>
          s.id === slot.id
            ? {
                ...s,
                endMin: analysis.desiredEnd,
                endTime: minToClock(analysis.desiredEnd),
                durationMin: analysis.desiredEnd - s.startMin,
              }
            : s
        )
        .sort((a, b) => a.startMin - b.startMin)
    );
    if (gridNotice?.slotId === slot.id) setGridNotice(null);
  };

  const shiftImmediateNext = (slotId: string) => {
    const slot = draftGrid.find((s) => s.id === slotId);
    if (!slot) return;
    const analysis = getShiftAnalysis(slot);
    if (!analysis.nextSlot || !analysis.canShiftNext) return;
    const nextId = analysis.nextSlot.id;
    const shiftNeeded = analysis.shiftNeeded;
    setDirtyGrid(true);
    setDraftGrid((prev) =>
      prev
        .map((s) => {
          if (s.id === slot.id) {
            return {
              ...s,
              endMin: analysis.desiredEnd,
              endTime: minToClock(analysis.desiredEnd),
              durationMin: analysis.desiredEnd - s.startMin,
            };
          }
          if (s.id === nextId) {
            const ns = s.startMin + shiftNeeded;
            const ne = ns + s.durationMin;
            return {
              ...s,
              startMin: ns,
              endMin: ne,
              startTime: minToClock(ns),
              endTime: minToClock(ne),
            };
          }
          return s;
        })
        .sort((a, b) => a.startMin - b.startMin)
    );
    setGridNotice(null);
  };

  const shiftAllFollowing = (slotId: string) => {
    const slot = draftGrid.find((s) => s.id === slotId);
    if (!slot) return;
    const analysis = getShiftAnalysis(slot);
    if (!analysis.canShiftAll) return;

    setDirtyGrid(true);
    setDraftGrid((prev) => {
      const sorted = [...prev].sort((a, b) => a.startMin - b.startMin);
      let cursor = analysis.desiredEnd;
      return sorted
        .map((s) => {
          if (s.id === slot.id) {
            return {
              ...s,
              endMin: analysis.desiredEnd,
              endTime: minToClock(analysis.desiredEnd),
              durationMin: analysis.desiredEnd - s.startMin,
            };
          }
          if (s.startMin >= slot.endMin) {
            const ns = Math.max(s.startMin, cursor);
            const ne = ns + s.durationMin;
            cursor = ne;
            return {
              ...s,
              startMin: ns,
              endMin: ne,
              startTime: minToClock(ns),
              endTime: minToClock(ne),
            };
          }
          return s;
        })
        .sort((a, b) => a.startMin - b.startMin);
    });
    setGridNotice(null);
  };

  const scheduleProgramAtTime = (programId: string, overrideStartMin?: number) => {
    const prog = state.programs.find((p) => p.id === programId);
    if (!prog) return;
    let startMin: number;
    if (typeof overrideStartMin === 'number' && Number.isFinite(overrideStartMin)) {
      startMin = overrideStartMin;
    } else {
      const match = /^(\d{2}):(\d{2})$/.exec(insertStartTime.trim());
      if (!match) return;
      startMin = Number(match[1]) * 60 + Number(match[2]);
    }
    if (snapBoundaries) {
      startMin = Math.min(1435, Math.round(startMin / 5) * 5);
    } else {
      startMin = Math.max(0, Math.min(1439, Math.round(startMin)));
    }

    const sorted = [...draftGrid].sort((a, b) => a.startMin - b.startMin);
    if (preventOverlaps) {
      const covering = sorted.find((s) => s.startMin <= startMin && s.endMin > startMin);
      if (covering) {
        const nextFree = findNextFreeStart(sorted, covering.endMin, snapBoundaries, 1);
        setSelectedSlotId(covering.id);
        setGridNotice({
          kind: 'blocked',
          programTitle: prog.title,
          scheduledDurMin: 0,
          originalDurMin: prog.targetMinutes,
          blockedByTitle: covering.programTitle,
          blockedEndClock: covering.endTime,
          suggestedStartMin: nextFree.startMin,
          message: `Las ${minToClock(startMin)} ya están ocupadas por "${covering.programTitle}" (${covering.startTime}–${covering.endTime}). Ningún bloque fue desplazado.`,
        });
        return;
      }
    }

    const nextBlocking = sorted.find((s) => s.startMin > startMin);
    const rawEndMin = startMin + prog.targetMinutes;
    const endMin =
      preventOverlaps && nextBlocking && nextBlocking.startMin < rawEndMin
        ? nextBlocking.startMin
        : Math.min(1440, rawEndMin);
    const scheduledDur = endMin - startMin;
    if (scheduledDur <= 0) return;

    const nextSlot: GridSlot = {
      id: `slot-${Date.now().toString().slice(-5)}-${Math.floor(Math.random() * 100)}`,
      startTime: minToClock(startMin),
      endTime: minToClock(endMin),
      startMin,
      endMin,
      durationMin: scheduledDur,
      programId: prog.id,
      programTitle: prog.title,
      category: prog.category,
      rating: prog.rating,
    };

    const nextGrid = [...draftGrid, nextSlot].sort((a, b) => a.startMin - b.startMin);

    setDirtyGrid(true);
    setDraftGrid(nextGrid);
    setSelectedSlotId(nextSlot.id);
    if (!autoNextTime) {
      const afterEnd = endMin >= 1440 ? 0 : endMin;
      const nextFree = findNextFreeStart(nextGrid, afterEnd, snapBoundaries, 1);
      setManualStartTime(minToClock(nextFree.startMin));
    }

    if (scheduledDur < prog.targetMinutes) {
      const missingMin = prog.targetMinutes - scheduledDur;
      setGridNotice({
        kind: 'truncated',
        slotId: nextSlot.id,
        programTitle: prog.title,
        scheduledDurMin: scheduledDur,
        originalDurMin: prog.targetMinutes,
        message: `"${prog.title}" quedó incompleto (${scheduledDur}m de ${prog.targetMinutes}m; se acortó ${missingMin}m al final para no desplazar al bloque siguiente).`,
      });
    } else {
      setGridNotice(null);
    }
  };

  const autoFillAllGaps = () => {
    const sorted = [...draftGrid].sort((a, b) => a.startMin - b.startMin);
    const fallbackProg = state.programs.find((p) => p.targetMinutes === 30) ?? state.programs[0];
    const microProg = state.programs.find((p) => p.targetMinutes === 5) ?? fallbackProg;
    if (!fallbackProg || !microProg) return;

    const filled: GridSlot[] = [];
    let cursor = 0;

    for (const slot of sorted) {
      if (slot.startMin > cursor) {
        let gapCursor = cursor;
        while (gapCursor < slot.startMin) {
          const diff = slot.startMin - gapCursor;
          const pick = diff >= fallbackProg.targetMinutes ? fallbackProg : microProg;
          const step = Math.min(diff, pick.targetMinutes);
          filled.push({
            id: `slot-fill-${gapCursor}`,
            startTime: minToClock(gapCursor),
            endTime: minToClock(gapCursor + step),
            startMin: gapCursor,
            endMin: gapCursor + step,
            durationMin: step,
            programId: pick.id,
            programTitle: pick.title,
            category: pick.category,
            rating: pick.rating,
          });
          gapCursor += step;
        }
      }
      filled.push(slot);
      cursor = Math.max(cursor, slot.endMin);
    }

    while (cursor < 1440) {
      const diff = 1440 - cursor;
      const pick = diff >= fallbackProg.targetMinutes ? fallbackProg : microProg;
      const step = Math.min(diff, pick.targetMinutes);
      filled.push({
        id: `slot-fill-${cursor}`,
        startTime: minToClock(cursor),
        endTime: minToClock(cursor + step),
        startMin: cursor,
        endMin: cursor + step,
        durationMin: step,
        programId: pick.id,
        programTitle: pick.title,
        category: pick.category,
        rating: pick.rating,
      });
      cursor += step;
    }

    setDirtyGrid(true);
    setGridNotice(null);
    setDraftGrid(filled);
  };

  const chClock = getChannelClockParts(state.metadataConfig.channelTimezone, nowTick);
  const liveClockStr = chClock.clockStr;
  const liveSecOfDay = chClock.secOfDay;
  const liveMinOfDay = chClock.minOfDay;

  const livePlayState = useMemo(() => {
    const q = state.schedule.queue;
    if (state.loop.active || q.length === 0) {
      return { index: -1, isExactPlaying: false };
    }
    const exactIdx = q.findIndex(
      (item) => liveSecOfDay >= item.startSecOfDay && liveSecOfDay < item.endSecOfDay
    );
    if (exactIdx >= 0) {
      return { index: exactIdx, isExactPlaying: true };
    }
    const nextIdx = q.findIndex((item) => item.startSecOfDay >= liveSecOfDay);
    return { index: nextIdx >= 0 ? nextIdx : 0, isExactPlaying: false };
  }, [state.schedule.queue, state.loop.active, liveSecOfDay]);

  const activeQueueIndex = livePlayState.index;
  const isLiveSlotPlaying = livePlayState.isExactPlaying;
  const activeQueueItem = activeQueueIndex >= 0 ? state.schedule.queue[activeQueueIndex] : null;
  const activeAsset = useMemo(
    () => state.sources.find((a) => a.id === activeQueueItem?.assetId),
    [state.sources, activeQueueItem?.assetId]
  );

  // Wrap smoothly past 24:00 into next-day 00:00+ items so late-night Monitor shows full upcoming queue
  const queueWindowItems = useMemo(() => {
    const q = state.schedule.queue;
    if (q.length === 0) return [];
    const start = Math.max(0, activeQueueIndex);
    const count = Math.min(30, q.length);
    return Array.from({ length: count }, (_, i) => q[(start + i) % q.length]);
  }, [state.schedule.queue, activeQueueIndex]);

  const nextBoundaryMin = Math.ceil((liveMinOfDay + 0.1) / 30) * 30;
  const fullHlsUrl = `${window.location.origin}/api/hls/live.m3u8`;
  const fullCleanUrl = `${window.location.origin}/api/hls/live-clean.m3u8`;
  const fullPlayerFeedUrl = `${window.location.origin}/api/hls/live-player.m3u8`;
  const fullPlayerPageUrl = `${window.location.origin}/`;
  const fullEpgUrl = `${window.location.origin}/api/hls/epg.xml`;
  const fullEpgJsonUrl = `${window.location.origin}/api/epg`;

  // navigator.clipboard solo existe en contextos seguros (https o localhost) y la
  // UI se sirve por http en la LAN: sin este respaldo el boton no copiaba nada.
  const copyToClipboard = async (text: string, key: string) => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.top = '-1000px';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        if (!ok) return;
      }
      setCopiedUrl(key);
      window.setTimeout(() => setCopiedUrl(null), 1800);
    } catch {
      // sin permiso de portapapeles: el texto se puede copiar del input a mano
    }
  };

  const liveGridIssues = useMemo(
    () => validateDraftGridClient(draftGrid, state.programs, snapBoundaries),
    [draftGrid, state.programs, snapBoundaries]
  );
  const errorIssues = useMemo(
    () => liveGridIssues.filter((i) => i.severity === 'error'),
    [liveGridIssues]
  );
  const warningIssues = useMemo(
    () => liveGridIssues.filter((i) => i.severity !== 'error'),
    [liveGridIssues]
  );
  const errorCount = errorIssues.length;
  const errorTypeSummary = useMemo(() => {
    const labels: string[] = [];
    if (errorIssues.some((i) => i.code === 'BOUNDARY_NOT_5M')) labels.push('Frontera :00/:05');
    if (errorIssues.some((i) => i.code === 'OVERLAP')) labels.push('Solapamiento');
    if (errorIssues.some((i) => i.code === 'MISSING_PROGRAM')) labels.push('Prog. inexistente');
    return labels.join(', ');
  }, [errorIssues]);

  const todayIso = state.activeGridDate || chClock.dateIso;
  const isEditingToday = selectedDate === todayIso;
  const selectedNoticeSlot = gridNotice?.slotId
    ? draftGrid.find((s) => s.id === gridNotice.slotId)
    : undefined;
  const selectedSlotShiftInfo = selectedSlot ? getShiftAnalysis(selectedSlot) : null;
  const noticeShiftInfo = selectedNoticeSlot ? getShiftAnalysis(selectedNoticeSlot) : null;

  const saveCurrentGrid = async () => {
    await onSaveGrid(draftGrid, `Parrilla ${selectedDate}`, {
      date: selectedDate,
      gridSettings: {
        enforceFiveMinBoundaries: snapBoundaries,
        preventOverlaps,
        autoFillGapsWithSlate: autoFillSlate,
      },
    });
    setDirtyGrid(false);
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col gap-2">
      {/* Contextual Step Action Bar */}
      <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 rounded-[3px] bg-white dark:bg-[#131924] px-3 py-1.5 text-xs text-slate-700 dark:text-slate-200 border border-slate-300 dark:border-[#232D3E] transition-colors">
        {subTab === 'grid' && (
          <>
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="font-semibold text-slate-950 dark:text-white">
                Paso 5 de 6: Parrilla Diaria y Fronteras :00 / :05
              </span>
              <span className="text-slate-400">|</span>
              <span className="font-mono text-amber-700 dark:text-amber-300 tabular-nums">Reloj: {liveClockStr}</span>
              <span className="text-slate-400">|</span>
              <span>Canal: {state.metadataConfig.channelName}</span>
              {dirtyGrid && (
                <span className="rounded bg-amber-100 dark:bg-amber-900/50 border border-amber-400/70 px-2 py-0.5 text-[11px] font-semibold text-amber-800 dark:text-amber-200">
                  Cambios sin guardar
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {!isEditingToday && draftGrid.length === 0 && state.grid.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    const cloned = state.grid.map((s) => ({
                      ...s,
                      id: `slot-${selectedDate}-${s.startMin}`,
                    }));
                    setDraftGrid(cloned);
                    setSelectedSlotId(cloned[0]?.id ?? '');
                    setDirtyGrid(true);
                    setGridNotice(null);
                  }}
                  className="rounded border border-slate-400 dark:border-slate-500 bg-slate-100 dark:bg-[#232830] px-2.5 py-1.5 font-semibold text-slate-800 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-[#2D3545]"
                >
                  Copiar de Hoy
                </button>
              )}
              <button
                type="button"
                onClick={autoFillAllGaps}
                className="rounded bg-slate-600 dark:bg-[#4E5768] px-3 py-1.5 font-semibold text-white hover:bg-slate-700 dark:hover:bg-slate-600"
              >
                Completar Huecos 24h
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={saveCurrentGrid}
                className="rounded bg-[#2F6FED] px-3 py-1.5 font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
              >
                Guardar Parrilla
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  if (dirtyGrid) {
                    await saveCurrentGrid();
                  }
                  onChangeSubTab('monitor');
                }}
                className="rounded bg-[#2E8B57] px-3 py-1.5 font-semibold text-white hover:bg-emerald-600 disabled:opacity-50"
              >
                Siguiente: Monitor .m3u8 en Vivo
              </button>
            </div>
          </>
        )}

        {subTab === 'monitor' && (
          <>
            <div className="flex flex-wrap items-center gap-3">
              <span className="font-semibold text-slate-950 dark:text-white">
                Paso 6 de 6: Compilación Lineal y Salida HLS
              </span>
              <span className="inline-flex items-center gap-1.5 rounded bg-red-100 dark:bg-red-600/20 border border-red-400 dark:border-red-500/40 px-2 py-0.5 font-mono font-bold text-red-700 dark:text-red-300">
                <span className="h-2 w-2 rounded-full bg-red-500 animate-pulse" />
                {state.loop.active ? 'CONTINGENCIA LOOP' : 'ON AIR'} · {state.metadataConfig.channelName}
              </span>
              <span className="font-mono text-slate-600 dark:text-slate-300 tabular-nums">{liveClockStr}</span>
              <span className="rounded bg-slate-100 dark:bg-[#232830] border border-slate-300 dark:border-[#475162] px-2 py-0.5 font-mono text-[11px] text-slate-700 dark:text-slate-200">
                {state.metadataConfig.targetResolution || '1280x720'} · {state.metadataConfig.targetFps ?? 30}fps{' '}
                {state.metadataConfig.targetFrameRateMode || 'CFR'} · {state.metadataConfig.hlsSegmentDurationSec}s
              </span>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={onCompile}
                className="inline-flex items-center gap-1.5 rounded bg-[#2F6FED] px-3 py-1.5 font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${busy ? 'animate-spin' : ''}`} />
                Recompilar Cola
              </button>
              <button
                type="button"
                onClick={() => onChangeSubTab('grid')}
                className="rounded bg-slate-600 dark:bg-[#4E5768] px-3 py-1.5 font-semibold text-white hover:bg-slate-700 dark:hover:bg-slate-600"
              >
                Volver a Parrilla
              </button>
            </div>
          </>
        )}

        {subTab === 'contingency' && (
          <>
            <div className="flex items-center gap-2">
              <span className="font-semibold text-slate-950 dark:text-white">
                Contingencia y Loop de Emergencia (lab/loop.json)
              </span>
              <span className="text-slate-400">|</span>
              <span
                className={
                  state.loop.active
                    ? 'font-bold text-red-600 dark:text-red-400'
                    : 'text-emerald-700 dark:text-emerald-400 font-semibold'
                }
              >
                {state.loop.active ? 'LOOP ACTIVO' : 'EMISIÓN LINEAL NORMAL'}
              </span>
            </div>
            <button
              type="button"
              disabled={busy}
              onClick={() => void saveLoop({ ...draftLoop, active: !state.loop.active })}
              className={`inline-flex items-center gap-1.5 rounded px-3.5 py-1.5 font-semibold text-white ${
                state.loop.active ? 'bg-[#2E8B57] hover:bg-emerald-600' : 'bg-red-600 hover:bg-red-500'
              }`}
            >
              {state.loop.active ? <Play className="h-3.5 w-3.5" /> : <Square className="h-3.5 w-3.5" />}
              {state.loop.active ? 'Volver a Parrilla Lineal' : 'Activar Loop de Emergencia'}
            </button>
          </>
        )}
      </div>

      {/* SCREEN 5: TV GRID SCHEDULER (05_tvgrid) */}
      {subTab === 'grid' && (
        <div className="flex-1 min-h-0 flex flex-col gap-2 lg:overflow-hidden">
          {/* Daily Clock Timeline with NLE Zoom & Pan Navigator */}
          <div className="shrink-0 overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-[#F4F7FB] dark:bg-[#0F141C] text-slate-900 dark:text-slate-100">
            <div className="flex flex-wrap items-center justify-between gap-2 bg-[#DFE5EE] dark:bg-[#161D28] px-3 py-1.5 text-[11px] font-bold text-slate-900 dark:text-slate-100 border-b border-slate-300 dark:border-[#232D3E]">
              <div className="flex flex-wrap items-center gap-2">
                <span className="uppercase tracking-wide">
                  Línea de Tiempo Diaria ({minToClock(windowStartMin)} – {minToClock(windowEndMin)})
                </span>
                <input
                  type="date"
                  value={selectedDate}
                  onChange={(e) => handleSelectDate(e.target.value)}
                  className="rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-[#2E3440] px-2 py-0.5 font-mono text-xs text-slate-900 dark:text-white"
                  title="Selecciona o programa la parrilla para una fecha específica"
                />
                {isEditingToday ? (
                  <span className="rounded bg-[#2E8B57] px-2 py-0.5 text-[10px] font-bold text-white">
                    HOY · EN AIRE
                  </span>
                ) : draftGrid.length > 0 ? (
                  <span className="rounded bg-[#2F6FED] px-2 py-0.5 text-[10px] font-bold text-white">
                    PROGRAMADO ({selectedDate})
                  </span>
                ) : (
                  <span className="rounded bg-slate-500 px-2 py-0.5 text-[10px] font-bold text-white">
                    SIN PROGRAMAR
                  </span>
                )}
                {state.scheduledDates && state.scheduledDates.length > 1 && (
                  <select
                    value={selectedDate}
                    onChange={(e) => handleSelectDate(e.target.value)}
                    className="rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-[#2E3440] px-2 py-0.5 font-mono text-[11px] text-slate-900 dark:text-white"
                    title="Días con parrilla guardada"
                  >
                    {Array.from(new Set([todayIso, selectedDate, ...state.scheduledDates]))
                      .sort()
                      .map((d) => (
                        <option key={d} value={d}>
                          {d === todayIso ? `${d} (Hoy)` : d}
                        </option>
                      ))}
                  </select>
                )}
                <select
                  value={Math.floor(windowStartMin / 120) * 2}
                  onChange={(e) => setTimelineWindow(Number(e.target.value) * 60, activeSpanMin)}
                  className="rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-[#2E3440] px-2 py-0.5 font-mono text-xs text-slate-900 dark:text-white"
                  title="Ir rápido a una franja horaria"
                >
                  {[0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22].map((h) => (
                    <option key={h} value={h}>
                      Ir a {String(h).padStart(2, '0')}:00
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={() => {
                    const nowMin = chClock.minOfDay;
                    setTimelineWindow(nowMin - activeSpanMin / 2, activeSpanMin);
                  }}
                  className="inline-flex items-center gap-1 rounded border border-slate-400 dark:border-slate-500 bg-white/80 dark:bg-[#2E3440] px-2 py-0.5 text-[11px] font-semibold text-slate-800 dark:text-slate-100 hover:bg-white dark:hover:bg-[#3A4252]"
                  title="Centrar línea de tiempo en la hora actual"
                >
                  <Clock className="h-3 w-3 text-[#2F6FED]" />
                  Ahora
                </button>
              </div>
              {errorCount === 0 ? (
                <span className="rounded bg-[#2E8B57] px-2.5 py-0.5 font-mono text-xs text-white">
                  Ventana {formatWindowSpan(activeSpanMin)} ({snapBoundaries ? ':00/:05 OK' : 'Libre 1m OK'})
                </span>
              ) : (
                <span
                  className="rounded bg-red-600 px-2.5 py-0.5 font-mono text-xs text-white"
                  title={errorIssues.map((e) => e.message).join('\n')}
                >
                  {errorCount} Error(es): {errorTypeSummary || 'Revisión requerida'}
                </span>
              )}
            </div>

            {gridNotice && (
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-400/70 bg-amber-50 dark:bg-amber-950/60 px-3.5 py-2 text-xs text-amber-950 dark:text-amber-100">
                <div className="flex items-center gap-2">
                  <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
                  <span>{gridNotice.message}</span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {gridNotice.kind === 'truncated' && selectedNoticeSlot && noticeShiftInfo && (
                    <>
                      {noticeShiftInfo.canShiftNext && (
                        <button
                          type="button"
                          onClick={() => shiftImmediateNext(selectedNoticeSlot.id)}
                          className="rounded bg-[#2F6FED] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-blue-500"
                        >
                          Rodar siguiente (+{noticeShiftInfo.shiftNeeded}m)
                        </button>
                      )}
                      {noticeShiftInfo.canShiftAll && (
                        <button
                          type="button"
                          onClick={() => shiftAllFollowing(selectedNoticeSlot.id)}
                          className="rounded bg-amber-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-amber-500"
                        >
                          Rodar todos los siguientes (+{noticeShiftInfo.shiftNeeded}m)
                        </button>
                      )}
                      {!noticeShiftInfo.canShiftNext && !noticeShiftInfo.canShiftAll && (
                        <span className="font-mono text-[11px] text-amber-800 dark:text-amber-300">
                          Sin margen hasta las 24:00 para rodar siguientes
                        </span>
                      )}
                    </>
                  )}
                  {gridNotice.kind === 'blocked' && typeof gridNotice.suggestedStartMin === 'number' && (
                    <button
                      type="button"
                      onClick={() => {
                        setAutoNextTime(false);
                        setManualStartTime(minToClock(gridNotice.suggestedStartMin!));
                        setGridNotice(null);
                      }}
                      className="rounded bg-[#2F6FED] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-blue-500"
                    >
                      Usar próximo libre ({minToClock(gridNotice.suggestedStartMin)})
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setGridNotice(null)}
                    className="rounded border border-amber-400/70 px-2 py-1 text-[11px] font-semibold hover:bg-amber-100 dark:hover:bg-amber-900/50"
                  >
                    Cerrar
                  </button>
                </div>
              </div>
            )}

            <div className="bg-[#E8EDF4] dark:bg-[#0B0F16] p-2.5 space-y-2">
              {/* Dynamic Ruler Ticks */}
              <div className="relative h-5 font-mono text-[11px] text-slate-800 dark:text-slate-200 tabular-nums border-b border-slate-400 dark:border-[#232D3E]">
                {rulerTicks.map((tickMin) => {
                  const pct = ((tickMin - windowStartMin) / activeSpanMin) * 100;
                  const alignClass =
                    pct < 3 ? 'translate-x-0' : pct > 97 ? '-translate-x-full' : '-translate-x-1/2';
                  return (
                    <div
                      key={tickMin}
                      style={{ left: `${pct}%` }}
                      className={`absolute bottom-0 flex flex-col items-center ${alignClass}`}
                    >
                      <span className="leading-none pb-1">{minToClock(tickMin)}</span>
                      <span className="h-1 w-px bg-slate-500 dark:bg-slate-400" />
                    </div>
                  );
                })}
                {liveMinOfDay >= windowStartMin && liveMinOfDay <= windowEndMin && (
                  <span
                    style={{ left: `${((liveMinOfDay - windowStartMin) / activeSpanMin) * 100}%` }}
                    className="-translate-x-1/2 absolute -top-0.5 z-10 rounded bg-[#2F6FED] px-1.5 py-0.5 text-[10px] font-bold text-white shadow"
                  >
                    {liveClockStr}
                  </span>
                )}
              </div>

              {/* Main Timeline Strip */}
              <div
                ref={timelineStripRef}
                onPointerDown={(e) => {
                  if (e.target !== e.currentTarget) return;
                  const rect = e.currentTarget.getBoundingClientRect();
                  if (rect.width <= 0) return;
                  const clickedMin = windowStartMin + ((e.clientX - rect.left) / rect.width) * activeSpanMin;
                  const stepMin = snapBoundaries ? 5 : 1;
                  const snapped = Math.max(0, Math.min(1435, Math.round(clickedMin / stepMin) * stepMin));
                  setAutoNextTime(false);
                  setManualStartTime(minToClock(snapped));
                }}
                title="Haz clic en un espacio libre para fijar la hora de inicio manual"
                className="relative h-22 w-full rounded-[3px] border border-slate-400 dark:border-[#232D3E] bg-[#DCE3EE] dark:bg-[#070A0F] overflow-hidden select-none cursor-crosshair"
              >
                {/* Subtle vertical ruler guides */}
                {rulerTicks.map((tickMin) => {
                  const pct = ((tickMin - windowStartMin) / activeSpanMin) * 100;
                  return (
                    <div
                      key={`guide-${tickMin}`}
                      style={{ left: `${pct}%` }}
                      className="pointer-events-none absolute top-0 bottom-0 w-px bg-slate-400/25 dark:bg-slate-600/25"
                    />
                  );
                })}

                {/* Live Playhead Line */}
                {liveMinOfDay >= windowStartMin && liveMinOfDay <= windowEndMin && (
                  <div
                    style={{ left: `${((liveMinOfDay - windowStartMin) / activeSpanMin) * 100}%` }}
                    className="pointer-events-none absolute top-0 bottom-0 z-20 w-0.5 bg-[#2F6FED]"
                  />
                )}

                {visibleWindowSlots.map((slot, idx) => {
                  const clampedStart = Math.max(windowStartMin, slot.startMin);
                  const clampedEnd = Math.min(windowEndMin, slot.endMin);
                  const leftPct = ((clampedStart - windowStartMin) / activeSpanMin) * 100;
                  const widthPct = Math.max(0.8, ((clampedEnd - clampedStart) / activeSpanMin) * 100);
                  const isSel = slot.id === selectedSlot?.id;
                  const isDragging = slot.id === draggingSlotId;
                  const isResizing = resizingSlotState?.id === slot.id;
                  const isNarrow = widthPct < 9;
                  const prog = state.programs.find((p) => p.id === slot.programId);
                  const isTrimmed = prog ? slot.durationMin < prog.targetMinutes : false;
                  const hasBoundaryErr = snapBoundaries && (slot.startMin % 5 !== 0 || slot.endMin % 5 !== 0);
                  const bgCls =
                    idx % 3 === 0
                      ? 'bg-[#3C74B1] border-[#254A73]'
                      : idx % 3 === 1
                        ? 'bg-[#2C8894] border-[#1D5E66]'
                        : 'bg-[#123A5C] border-[#0A2236]';

                  const firstAsset = state.sources.find((a) =>
                    prog?.items.some((i) => i.assetId === a.id)
                  );
                  const handleWidthCls = isNarrow ? 'w-1.5' : 'w-2.5';
                  const centerInsetCls = isNarrow ? 'inset-x-1.5' : 'inset-x-2.5';

                  return (
                    <div
                      key={slot.id}
                      style={{ left: `${leftPct}%`, width: `${widthPct}%`, minWidth: '18px' }}
                      className={`absolute top-1.5 bottom-1.5 rounded border p-1.5 text-left text-white flex flex-col justify-between overflow-hidden select-none touch-none ${
                        isDragging || isResizing
                          ? 'ring-2 ring-amber-300 z-30 shadow-lg brightness-110'
                          : hasBoundaryErr
                            ? 'ring-2 ring-red-500 z-10'
                            : isSel
                              ? 'ring-2 ring-amber-400 z-10 transition-colors'
                              : 'transition-colors hover:brightness-110'
                      } ${bgCls}`}
                    >
                      {/* Left Resize Edge Handle */}
                      <div
                        onPointerDown={(e) => {
                          if (e.button !== 0) return;
                          e.preventDefault();
                          e.stopPropagation();
                          startSlotResize(slot, 'left', e.clientX);
                        }}
                        title="Arrastra para recortar o estirar el inicio (máx. duración original del programa)"
                        className={`absolute top-0 left-0 bottom-0 ${handleWidthCls} cursor-ew-resize bg-white/25 hover:bg-amber-400 z-20`}
                      />

                      {/* Center Drag Area */}
                      <button
                        type="button"
                        draggable={false}
                        onPointerDown={(e) => {
                          if (e.button !== 0) return;
                          e.preventDefault();
                          e.stopPropagation();
                          startSlotDrag(slot, e.clientX);
                        }}
                        className={`absolute ${centerInsetCls} top-0 bottom-0 text-left flex flex-col justify-between cursor-grab active:cursor-grabbing`}
                        title={`${slot.startTime}–${slot.endTime}: ${slot.programTitle} (${slot.durationMin}m${prog ? ` / orig ${prog.targetMinutes}m` : ''})`}
                      >
                        <div className="flex items-start justify-between gap-1 text-[11px] font-semibold leading-tight">
                          <span className={isNarrow ? 'truncate text-[10px]' : 'line-clamp-2'}>
                            {isNarrow
                              ? isDragging || isResizing
                                ? `${slot.startTime}`
                                : slot.programTitle
                              : `${slot.startTime}–${slot.endTime}: ${slot.programTitle} (${slot.durationMin}m) | ${slot.rating}`}
                          </span>
                          {!isNarrow && (
                            isTrimmed ? (
                              <span className="shrink-0 rounded bg-amber-400 px-1 py-0.5 text-[9px] font-bold text-slate-950">
                                {slot.durationMin}/{prog?.targetMinutes}m
                              </span>
                            ) : (
                              <Lock className="h-3 w-3 shrink-0 opacity-80" />
                            )
                          )}
                        </div>
                        {!isNarrow && (
                          <div className="flex items-end justify-between gap-1">
                            <BroadcastThumbnail
                              asset={firstAsset}
                              compact
                              className="h-8 w-14 rounded border border-black/30 shrink-0"
                            />
                            <span className="font-mono text-[10px] text-white/90 truncate">
                              {isDragging
                                ? `Moviendo @ ${slot.startTime}`
                                : isResizing
                                  ? `${slot.startTime}–${slot.endTime} (${slot.durationMin}m)`
                                  : isTrimmed
                                    ? `Recortado · orig ${prog?.targetMinutes}m`
                                    : `Cierre exacto ${slot.endTime}:00`}
                            </span>
                          </div>
                        )}
                      </button>

                      {/* Right Resize Edge Handle */}
                      <div
                        onPointerDown={(e) => {
                          if (e.button !== 0) return;
                          e.preventDefault();
                          e.stopPropagation();
                          startSlotResize(slot, 'right', e.clientX);
                        }}
                        title="Arrastra para recortar o estirar el final (máx. duración original del programa)"
                        className={`absolute top-0 right-0 bottom-0 ${handleWidthCls} cursor-ew-resize bg-white/25 hover:bg-amber-400 z-20`}
                      />
                    </div>
                  );
                })}
              </div>

              {/* NLE Navigator Bar: 24h Overview Scrollbar + Zoom Handles + Controls */}
              <div className="rounded border border-slate-300 dark:border-[#323A49] bg-[#DCE2EC] dark:bg-[#11151C] p-2 space-y-2 select-none">
                {/* 24h Overview Minimap & Draggable/Resizable Viewport Thumb */}
                <div
                  ref={nleTrackRef}
                  onPointerDown={(e) => {
                    if (e.target !== e.currentTarget) return;
                    const rect = e.currentTarget.getBoundingClientRect();
                    const clickMin = ((e.clientX - rect.left) / rect.width) * 1440;
                    setTimelineWindow(clickMin - activeSpanMin / 2, activeSpanMin);
                  }}
                  className="relative h-7 w-full rounded border border-slate-400/80 dark:border-slate-700 bg-slate-300/80 dark:bg-[#0B0E14] cursor-pointer overflow-hidden"
                  title="Arrastra la barra central para mover horarios o los extremos para encoger/aumentar el zoom"
                >
                  {/* 24h hour markers */}
                  {[0, 3, 6, 9, 12, 15, 18, 21].map((h) => (
                    <div
                      key={h}
                      style={{ left: `${(h / 24) * 100}%` }}
                      className="pointer-events-none absolute top-0 bottom-0 border-l border-slate-400/50 dark:border-slate-700/70 pl-1 text-[9px] font-mono text-slate-600 dark:text-slate-500 leading-none pt-0.5"
                    >
                      {String(h).padStart(2, '0')}h
                    </div>
                  ))}

                  {/* Mini overview blocks for all scheduled slots */}
                  {draftGrid.map((slot, idx) => (
                    <div
                      key={`mini-${slot.id}`}
                      style={{
                        left: `${(slot.startMin / 1440) * 100}%`,
                        width: `${Math.max(0.3, ((slot.endMin - slot.startMin) / 1440) * 100)}%`,
                      }}
                      className={`pointer-events-none absolute bottom-1 h-2 rounded-[1px] opacity-75 ${
                        idx % 3 === 0 ? 'bg-[#3C74B1]' : idx % 3 === 1 ? 'bg-[#2C8894]' : 'bg-[#1F5688]'
                      }`}
                    />
                  ))}

                  {/* Live clock line on 24h overview */}
                  <div
                    style={{ left: `${(liveMinOfDay / 1440) * 100}%` }}
                    className="pointer-events-none absolute top-0 bottom-0 w-0.5 bg-[#2F6FED] z-10"
                  />

                  {/* Draggable & Resizable Viewport Thumb */}
                  <div
                    style={{
                      left: `${(windowStartMin / 1440) * 100}%`,
                      width: `${Math.max(2.1, (activeSpanMin / 1440) * 100)}%`,
                    }}
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      startNleDrag('pan', e.clientX);
                    }}
                    className="absolute top-0 bottom-0 z-20 flex items-center justify-between rounded border-2 border-[#2F6FED] bg-[#2F6FED]/20 dark:bg-[#2F6FED]/25 cursor-grab active:cursor-grabbing shadow-sm"
                  >
                    {/* Left Resize Handle */}
                    <div
                      onPointerDown={(e) => {
                        e.stopPropagation();
                        startNleDrag('left', e.clientX);
                      }}
                      className="h-full w-2.5 shrink-0 cursor-ew-resize bg-[#2F6FED] hover:bg-blue-400 flex items-center justify-center"
                      title="Arrastra para ajustar inicio de ventana"
                    >
                      <span className="h-3 w-0.5 rounded bg-white/90" />
                    </div>

                    <span className="pointer-events-none truncate px-1 font-mono text-[9px] font-bold text-slate-900 dark:text-white">
                      {activeSpanMin < 1440
                        ? `${minToClock(windowStartMin)}–${minToClock(windowEndMin)}`
                        : '24h Completo'}
                    </span>

                    {/* Right Resize Handle */}
                    <div
                      onPointerDown={(e) => {
                        e.stopPropagation();
                        startNleDrag('right', e.clientX);
                      }}
                      className="h-full w-2.5 shrink-0 cursor-ew-resize bg-[#2F6FED] hover:bg-blue-400 flex items-center justify-center"
                      title="Arrastra para ajustar fin de ventana"
                    >
                      <span className="h-3 w-0.5 rounded bg-white/90" />
                    </div>
                  </div>
                </div>

                {/* Zoom Presets + NLE Zoom Slider */}
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                  <div className="flex flex-wrap items-center gap-1">
                    <span className="font-semibold text-slate-700 dark:text-slate-300 mr-1">Escala:</span>
                    {[
                      { label: '30m', min: 30 },
                      { label: '1h', min: 60 },
                      { label: '2h', min: 120 },
                      { label: '4h', min: 240 },
                      { label: '8h', min: 480 },
                      { label: '12h', min: 720 },
                      { label: '24h', min: 1440 },
                    ].map((preset) => {
                      const active = activeSpanMin === preset.min;
                      return (
                        <button
                          key={preset.label}
                          type="button"
                          onClick={() => zoomTimelineAroundCenter(preset.min)}
                          className={`rounded px-2 py-0.5 font-mono font-semibold transition-colors ${
                            active
                              ? 'bg-[#2F6FED] text-white'
                              : 'bg-white dark:bg-[#1E2430] text-slate-700 dark:text-slate-300 border border-slate-300 dark:border-slate-600 hover:bg-slate-100 dark:hover:bg-[#2A3242]'
                          }`}
                        >
                          {preset.label}
                        </button>
                      );
                    })}
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => zoomTimelineAroundCenter(Math.min(1440, activeSpanMin * 1.5))}
                      disabled={activeSpanMin >= 1440}
                      className="rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-[#1E2430] p-1 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#2A3242] disabled:opacity-40"
                      title="Encoger timeline (ver más horas)"
                    >
                      <ZoomOut className="h-3.5 w-3.5" />
                    </button>
                    <input
                      type="range"
                      min={0}
                      max={100}
                      value={zoomSliderValue}
                      onChange={(e) => {
                        const pct = Number(e.target.value);
                        const nextDur = Math.round((1440 * Math.pow(30 / 1440, pct / 100)) / 5) * 5;
                        zoomTimelineAroundCenter(nextDur);
                      }}
                      className="w-28 sm:w-36 accent-[#2F6FED] cursor-pointer"
                      title="Desliza para encoger (24h) o aumentar (30m) el zoom del timeline"
                    />
                    <button
                      type="button"
                      onClick={() => zoomTimelineAroundCenter(Math.max(30, activeSpanMin / 1.5))}
                      disabled={activeSpanMin <= 30}
                      className="rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-[#1E2430] p-1 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#2A3242] disabled:opacity-40"
                      title="Aumentar zoom (ver más detalle)"
                    >
                      <ZoomIn className="h-3.5 w-3.5" />
                    </button>
                    <span className="font-mono text-[11px] font-semibold text-slate-700 dark:text-slate-300 min-w-[54px] text-right tabular-nums">
                      {formatWindowSpan(activeSpanMin)}
                    </span>
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* Bottom Split: Ready Programs Catalog + Grid Boundary Validation */}
          <div className="flex-1 min-h-0 grid grid-cols-1 gap-2 lg:grid-cols-12 lg:overflow-hidden">
            {/* Ready Programs Catalog */}
            <div className="lg:col-span-7 flex flex-col min-h-0 overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-[#F4F7FB] dark:bg-[#0F141C] text-slate-900 dark:text-slate-100">
              <div className="shrink-0 flex items-center justify-between bg-[#DFE5EE] dark:bg-[#161D28] px-3 py-1.5 text-[11px] font-bold tracking-wider text-slate-900 dark:text-slate-100 uppercase border-b border-slate-300 dark:border-[#232D3E]">
                <span>Catálogo de Programas Listos</span>
              </div>

              <div className="flex-1 min-h-0 flex flex-col p-3 gap-2 text-xs overflow-hidden">
                <div className="shrink-0 flex flex-wrap items-center gap-2">
                  <label className="flex items-center gap-1.5">
                    <span className="font-semibold text-slate-700 dark:text-slate-300">Duración:</span>
                    <select
                      value={progDurFilter}
                      onChange={(e) => {
                        const v = e.target.value;
                        setProgDurFilter(v === 'all' || v === 'long' ? v : (Number(v) as 5 | 15 | 30 | 60));
                      }}
                      className="rounded border border-slate-400 dark:border-[#3A4354] bg-slate-100 dark:bg-[#131820] px-2 py-1 text-slate-900 dark:text-slate-100"
                    >
                      <option value="all">Todas las duraciones</option>
                      <option value={5}>5m</option>
                      <option value={15}>15m</option>
                      <option value={30}>30m</option>
                      <option value={60}>60m</option>
                      <option value="long">&gt; 60m (Largos)</option>
                    </select>
                  </label>

                  <div className="relative flex-1 min-w-[140px]">
                    <input
                      type="text"
                      value={progSearch}
                      onChange={(e) => setProgSearch(e.target.value)}
                      placeholder="Buscar programa..."
                      className="w-full rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2.5 py-1 pr-7 text-slate-900 dark:text-slate-100"
                    />
                    <Search className="pointer-events-none absolute right-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500 dark:text-slate-400" />
                  </div>

                  <div className="flex items-center gap-1.5">
                    <label className="flex items-center gap-1.5">
                      <span className="font-semibold text-slate-700 dark:text-slate-300">
                        {autoNextTime ? 'Próx. libre:' : 'Inicio:'}
                      </span>
                      <input
                        type="time"
                        step={snapBoundaries ? 300 : 60}
                        value={insertStartTime}
                        onChange={(e) => {
                          setAutoNextTime(false);
                          setManualStartTime(e.target.value);
                        }}
                        title={
                          autoNextTime
                            ? 'Calculado automáticamente según el próximo hueco libre en la timeline (puedes escribir otra hora para fijarla manualmente)'
                            : 'Hora manual fija'
                        }
                        className="rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2 py-1 font-mono text-slate-900 dark:text-slate-100"
                      />
                    </label>
                    {!autoNextTime && (
                      <button
                        type="button"
                        onClick={() => setAutoNextTime(true)}
                        title={`Volver al próximo hueco libre según la timeline (${nextAutoStartClock})`}
                        className="rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#1E2430] px-2 py-1 font-mono text-[11px] font-semibold text-[#2F6FED] dark:text-blue-400 hover:bg-slate-100 dark:hover:bg-[#2A3242]"
                      >
                        Auto ({nextAutoStartClock})
                      </button>
                    )}
                  </div>
                </div>

                <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-slate-200 dark:divide-[#1B2433] rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-white dark:bg-[#0B0F16]">
                  {state.programs
                    .filter((p) =>
                      progDurFilter === 'all'
                        ? true
                        : progDurFilter === 'long'
                          ? p.targetMinutes > 60
                          : p.targetMinutes === progDurFilter
                    )
                    .filter((p) => p.title.toLowerCase().includes(progSearch.toLowerCase()))
                    .map((prog) => {
                      const isScheduled = draftGrid.some((s) => s.programId === prog.id);
                      const firstAsset = state.sources.find((a) =>
                        prog.items.some((i) => i.assetId === a.id)
                      );
                      const podCount = prog.items.filter((i) => i.itemType === 'ad_pod').length;
                      const autoFit = autoNextTime
                        ? findNextFreeStart(
                            draftGrid,
                            placementAnchorMin,
                            snapBoundaries,
                            preventOverlaps ? prog.targetMinutes : 1
                          )
                        : null;
                      const targetClock = autoFit ? minToClock(autoFit.startMin) : insertStartTime;
                      const buttonTitle = autoFit
                        ? autoFit.dayFull
                          ? 'La parrilla de 24h está cubierta; puedes insertar manualmente o quitar un bloque'
                          : autoFit.startMin !== nextAutoPlacement.startMin
                            ? `El hueco de ${nextAutoStartClock} es menor a ${prog.targetMinutes}m; se programa a las ${targetClock} para no solapar`
                            : `Programar en el próximo hueco libre sin solapar el bloque en curso (${targetClock})`
                        : `Programar a la hora manual seleccionada (${targetClock})`;

                      return (
                        <div key={prog.id} className="flex items-center justify-between gap-2 px-3 py-2">
                          <div className="flex items-center gap-2.5 min-w-0">
                            <BroadcastThumbnail
                              asset={firstAsset}
                              compact
                              className="h-9 w-16 rounded border border-slate-400 dark:border-slate-600 shrink-0"
                            />
                            <div className="min-w-0">
                              <div className="font-semibold text-slate-900 dark:text-slate-100 truncate">
                                {prog.title} ({prog.targetMinutes}m | {prog.rating} | {podCount} Tandas)
                              </div>
                              <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                                {isScheduled ? 'programado en parrilla' : 'disponible'} · relleno +{prog.fillerDurationSec}s
                              </div>
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => scheduleProgramAtTime(prog.id, autoFit?.startMin)}
                            title={buttonTitle}
                            className="inline-flex items-center gap-1 rounded border border-slate-500 bg-[#626C7C] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-slate-700 shrink-0 tabular-nums"
                          >
                            <Plus className="h-3 w-3" />
                            Programar @ {targetClock}
                          </button>
                        </div>
                      );
                    })}
                </div>
              </div>
            </div>

            {/* Grid Boundary & Clock Validation */}
            <div className="lg:col-span-5 flex flex-col min-h-0 overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-[#F4F7FB] dark:bg-[#0F141C] text-slate-900 dark:text-slate-100">
              <div className="shrink-0 flex items-center justify-between bg-[#DFE5EE] dark:bg-[#161D28] px-3 py-1.5 text-[11px] font-bold tracking-wider text-slate-900 dark:text-slate-100 uppercase border-b border-slate-300 dark:border-[#232D3E]">
                <span>Validación de Fronteras y Reloj</span>
              </div>

              <div className="p-3.5 space-y-2.5 text-xs flex-1 min-h-0 overflow-y-auto flex flex-col justify-between">
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-slate-800 dark:text-slate-200">
                      Ajustar a Fronteras :00 / :05:
                    </span>
                    <button
                      type="button"
                      onClick={() => setSnapBoundaries((v) => !v)}
                      className={`rounded-full px-3 py-0.5 text-[11px] font-bold text-white ${
                        snapBoundaries ? 'bg-[#2F6FED]' : 'bg-slate-500'
                      }`}
                    >
                      {snapBoundaries ? 'ON' : 'OFF'}
                    </button>
                  </div>

                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-slate-800 dark:text-slate-200">Prevenir Solapamientos:</span>
                    <button
                      type="button"
                      onClick={() => setPreventOverlaps((v) => !v)}
                      className={`rounded-full px-3 py-0.5 text-[11px] font-bold text-white ${
                        preventOverlaps ? 'bg-[#2F6FED]' : 'bg-slate-500'
                      }`}
                    >
                      {preventOverlaps ? 'ON' : 'OFF'}
                    </button>
                  </div>

                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-slate-800 dark:text-slate-200">
                      Auto-Rellenar Huecos con Slate:
                    </span>
                    <button
                      type="button"
                      onClick={() => setAutoFillSlate((v) => !v)}
                      className={`rounded-full px-3 py-0.5 text-[11px] font-bold text-white ${
                        autoFillSlate ? 'bg-[#2F6FED]' : 'bg-slate-500'
                      }`}
                    >
                      {autoFillSlate ? 'ON' : 'OFF'}
                    </button>
                  </div>

                  {selectedSlot && (
                    <div className="rounded border border-slate-300 dark:border-[#333C4D] bg-white dark:bg-[#131820] p-2.5 space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
                          Bloque: {selectedSlot.startTime} – {selectedSlot.endTime} ({selectedSlot.durationMin}m
                          {selectedSlotShiftInfo ? ` / ${selectedSlotShiftInfo.originalDurMin}m orig` : ''})
                        </span>
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            disabled={!canNudgeSlotBy(selectedSlot, snapBoundaries ? -5 : -1)}
                            onClick={() => nudgeSlotBy(selectedSlot, snapBoundaries ? -5 : -1)}
                            title={`Mover ${snapBoundaries ? '5m' : '1m'} hacia atrás`}
                            className="inline-flex items-center gap-0.5 rounded border border-slate-300 dark:border-[#3A4354] bg-slate-100 dark:bg-[#1E2430] px-1.5 py-0.5 font-mono text-[11px] font-semibold text-slate-800 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-[#2A3242] disabled:opacity-40"
                          >
                            <ChevronLeft className="h-3 w-3" />
                            {snapBoundaries ? '5m' : '1m'}
                          </button>
                          <button
                            type="button"
                            disabled={!canNudgeSlotBy(selectedSlot, snapBoundaries ? 5 : 1)}
                            onClick={() => nudgeSlotBy(selectedSlot, snapBoundaries ? 5 : 1)}
                            title={`Mover ${snapBoundaries ? '5m' : '1m'} hacia adelante`}
                            className="inline-flex items-center gap-0.5 rounded border border-slate-300 dark:border-[#3A4354] bg-slate-100 dark:bg-[#1E2430] px-1.5 py-0.5 font-mono text-[11px] font-semibold text-slate-800 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-[#2A3242] disabled:opacity-40"
                          >
                            {snapBoundaries ? '5m' : '1m'}
                            <ChevronRight className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setDirtyGrid(true);
                              setDraftGrid((prev) => prev.filter((s) => s.id !== selectedSlot.id));
                              if (gridNotice?.slotId === selectedSlot.id) setGridNotice(null);
                            }}
                            className="inline-flex items-center gap-1 rounded bg-red-50 dark:bg-red-950/50 px-2 py-0.5 text-[11px] font-semibold text-red-700 dark:text-red-300 hover:bg-red-100 dark:hover:bg-red-900/60"
                          >
                            <Trash2 className="h-3 w-3" />
                            Quitar
                          </button>
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                        <span className="text-slate-600 dark:text-slate-400 truncate">
                          {selectedSlot.programTitle}
                        </span>
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            disabled={!state.programs.some((p) => p.id === selectedSlot.programId)}
                            onClick={() =>
                              setMonitorTarget({
                                programId: selectedSlot.programId,
                                label: `Paso 5 · ${selectedSlot.startTime}–${selectedSlot.endTime}`,
                                remainingSlotSec:
                                  (selectedSlot.endMin - selectedSlot.startMin) * 60,
                              })
                            }
                            title="Previsualizar el programa de este bloque en solo lectura"
                            className="inline-flex items-center gap-1 rounded border border-slate-300 bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold text-slate-800 hover:bg-slate-200 disabled:opacity-40 dark:border-[#3A4354] dark:bg-[#1E2430] dark:text-slate-200 dark:hover:bg-[#2A3242]"
                          >
                            <Tv className="h-3 w-3" />
                            Monitor
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              resizeSlotEdge(
                                selectedSlot.id,
                                'right',
                                selectedSlot.endMin - (snapBoundaries ? 5 : 1)
                              )
                            }
                            disabled={selectedSlot.durationMin <= (snapBoundaries ? 5 : 1)}
                            className="rounded border border-slate-300 dark:border-[#3A4354] bg-slate-100 dark:bg-[#1E2430] px-1.5 py-0.5 font-mono text-[10px] font-semibold hover:bg-slate-200 dark:hover:bg-[#2A3242] disabled:opacity-40"
                            title="Recortar final del bloque"
                          >
                            -{snapBoundaries ? '5m' : '1m'} Fin
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              resizeSlotEdge(
                                selectedSlot.id,
                                'right',
                                selectedSlot.endMin + (snapBoundaries ? 5 : 1)
                              )
                            }
                            disabled={
                              !selectedSlotShiftInfo ||
                              selectedSlot.durationMin >= selectedSlotShiftInfo.originalDurMin
                            }
                            className="rounded border border-slate-300 dark:border-[#3A4354] bg-slate-100 dark:bg-[#1E2430] px-1.5 py-0.5 font-mono text-[10px] font-semibold hover:bg-slate-200 dark:hover:bg-[#2A3242] disabled:opacity-40"
                            title="Estirar final hacia su duración original (sin pasar del siguiente bloque)"
                          >
                            +{snapBoundaries ? '5m' : '1m'} Fin
                          </button>
                        </div>
                      </div>
                      {selectedSlotShiftInfo?.isIncomplete && (
                        <div className="flex flex-wrap items-center gap-1.5 border-t border-slate-200 dark:border-[#2B3342] pt-1.5 text-[11px]">
                          <span className="font-semibold text-amber-700 dark:text-amber-300">
                            Incompleto ({selectedSlot.durationMin}m/{selectedSlotShiftInfo.originalDurMin}m):
                          </span>
                          {selectedSlotShiftInfo.canExpandFree && (
                            <button
                              type="button"
                              onClick={() => restoreSlotFullDuration(selectedSlot.id)}
                              className="rounded bg-[#2E8B57] px-2 py-0.5 font-semibold text-white hover:bg-emerald-600"
                            >
                              Restaurar {selectedSlotShiftInfo.originalDurMin}m
                            </button>
                          )}
                          {selectedSlotShiftInfo.canShiftNext && (
                            <button
                              type="button"
                              onClick={() => shiftImmediateNext(selectedSlot.id)}
                              className="rounded bg-[#2F6FED] px-2 py-0.5 font-semibold text-white hover:bg-blue-500"
                            >
                              Rodar siguiente (+{selectedSlotShiftInfo.shiftNeeded}m)
                            </button>
                          )}
                          {selectedSlotShiftInfo.canShiftAll && (
                            <button
                              type="button"
                              onClick={() => shiftAllFollowing(selectedSlot.id)}
                              className="rounded bg-amber-600 px-2 py-0.5 font-semibold text-white hover:bg-amber-500"
                            >
                              Rodar todos (+{selectedSlotShiftInfo.shiftNeeded}m)
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  {liveGridIssues.length > 0 && (
                    <div className="max-h-28 overflow-auto space-y-1">
                      {errorIssues.map((iss) => (
                        <div
                          key={iss.id}
                          onClick={() => iss.slotId && setSelectedSlotId(iss.slotId)}
                          className="flex items-start gap-1.5 rounded border border-red-400/60 bg-red-50 dark:bg-red-950/40 px-2 py-1 text-[11px] font-medium text-red-800 dark:text-red-200 cursor-pointer"
                        >
                          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-red-600 dark:text-red-400 mt-0.5" />
                          <span>{iss.message}</span>
                        </div>
                      ))}
                      {warningIssues.slice(0, 3).map((iss) => (
                        <div key={iss.id} className="flex items-center gap-1.5 text-[11px] text-amber-800 dark:text-amber-300">
                          <AlertTriangle className="h-3 w-3 shrink-0" />
                          <span>{iss.message}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="space-y-1 border-t border-slate-300 dark:border-[#333C4D] pt-2.5">
                  <div className="flex items-center justify-between font-semibold text-[#2E8B57] dark:text-emerald-400">
                    <span>Validación:</span>
                    <span className="inline-flex items-center gap-1">
                      {errorCount === 0 ? (
                        <>
                          <Check className="h-3.5 w-3.5" />
                          {snapBoundaries ? 'Fronteras Válidas (:00 / :05)' : 'Sin errores críticos (1m libre)'}
                        </>
                      ) : (
                        <span className="text-red-700 dark:text-red-400">
                          {errorCount} error(es): {errorTypeSummary}
                        </span>
                      )}
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-600 dark:text-slate-400">
                    Las transiciones de bloque encolan dinámicamente SCTE-35 y slates de cierre.
                  </p>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* SCREEN 6: PLAYOUT QUEUE & LIVE .M3U8 MONITOR (06_playout_monitor) */}
      {subTab === 'monitor' && (
        <div className="flex-1 min-h-0 flex flex-col gap-2 lg:overflow-hidden">
          {state.profileAudit.some((p) => p.usedInPrograms || p.usedInPods || p.usedInLoop) && (
            <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 rounded-[3px] border border-amber-400/70 bg-amber-50 dark:bg-amber-950/40 px-3 py-1.5 text-xs text-amber-900 dark:text-amber-200">
              <div className="flex items-center gap-2">
                <AlertTriangle className="h-4 w-4 text-amber-600 dark:text-amber-400 shrink-0" />
                <span>
                  Advertencia de formato mezclado en emisión:{' '}
                  <strong>
                    {state.profileAudit.filter((p) => p.usedInPrograms || p.usedInPods || p.usedInLoop).length}
                  </strong>{' '}
                  activo(s) programados difieren del perfil maestro ({state.metadataConfig.targetResolution || '1280x720'} ·{' '}
                  {state.metadataConfig.targetFps ?? 30}fps {state.metadataConfig.targetFrameRateMode || 'CFR'} ·{' '}
                  {state.metadataConfig.hlsSegmentDurationSec}s). Normalízalos en Ajustes del Engine o Catálogo antes de conectar un player/SSAI real.
                </span>
              </div>
            </div>
          )}
          <div className="flex-1 min-h-0 grid grid-cols-1 gap-2 lg:grid-cols-12 lg:overflow-hidden">
            {/* Left Column: Compiled Linear Playout Queue (Flattened) */}
            <div className="lg:col-span-7 flex flex-col min-h-0 overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-[#F4F7FB] dark:bg-[#0F141C] text-slate-900 dark:text-slate-100">
              <div className="shrink-0 flex items-center justify-between bg-[#DFE5EE] dark:bg-[#161D28] px-3 py-1.5 text-[11px] font-bold tracking-wider text-slate-900 dark:text-slate-100 uppercase border-b border-slate-300 dark:border-[#232D3E]">
                <span>Cola de Playout Lineal Compilada (Playlist)</span>
                <span className="font-mono text-[11px] normal-case text-slate-700 dark:text-slate-300 tabular-nums">
                  {state.schedule.itemCount} eventos · 24h
                </span>
              </div>

              <div className="flex-1 min-h-0 overflow-y-auto bg-white dark:bg-[#0B0F16]">
                <table className="w-full text-left text-xs">
                  <thead className="sticky top-0 z-10 bg-slate-600 dark:bg-[#1B2433] text-white">
                    <tr>
                      <th className="px-3 py-2 font-medium">Hora Exacta</th>
                      <th className="px-3 py-2 font-medium">Ítem / Segmento</th>
                      <th className="px-3 py-2 font-medium text-right">Duración</th>
                      <th className="px-3 py-2 font-medium">Tipo</th>
                      <th className="px-3 py-2 font-medium text-center">Estado</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-300 dark:divide-[#2B3342]">
                    {queueWindowItems.map((q, idx) => {
                      const isPlaying = idx === 0 && isLiveSlotPlaying && !state.loop.active;
                      const isUpcomingFirst = idx === 0 && !isLiveSlotPlaying && !state.loop.active;
                      const isNextScte = idx === 1 && Boolean(q.scte35);
                      return (
                        <tr
                          key={`${q.id}-${idx}`}
                          className={
                            isPlaying
                              ? 'bg-[#A6CFA6] dark:bg-emerald-950/75 text-slate-950 dark:text-emerald-100 font-semibold'
                              : isNextScte
                                ? 'bg-[#FFF5E6] dark:bg-amber-950/60 text-slate-950 dark:text-amber-100 ring-1 ring-inset ring-amber-500'
                                : 'text-slate-900 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-[#1D2430]'
                          }
                        >
                          <td className="px-3 py-2.5 font-mono tabular-nums whitespace-nowrap">
                            {isPlaying ? '▶ ' : ''}
                            {q.startClock}
                          </td>
                          <td className="px-3 py-2.5">
                            <div>{q.title}</div>
                            <div
                              className={`font-mono text-[10px] tabular-nums ${
                                isPlaying
                                  ? 'text-slate-800 dark:text-emerald-200/80'
                                  : isNextScte
                                    ? 'text-slate-700 dark:text-amber-200/80'
                                    : 'text-slate-600 dark:text-slate-400'
                              }`}
                            >
                              {q.programTitle} · in={q.inSec}s out={q.outSec}s
                            </div>
                            {(idx === 0 || queueWindowItems[idx - 1]?.programId !== q.programId) && (
                              <button
                                type="button"
                                onClick={() => {
                                  const slot = state.grid.find((s) => s.id === q.gridSlotId);
                                  setMonitorTarget({
                                    programId: q.programId,
                                    label: `Cola compilada · ${q.programTitle}`,
                                    remainingSlotSec: slot
                                      ? (slot.endMin - slot.startMin) * 60
                                      : undefined,
                                  });
                                }}
                                title="Previsualizar este programa de la cola en solo lectura"
                                className="mt-1 inline-flex items-center gap-1 rounded border border-slate-300 bg-slate-100 px-1.5 py-0.5 text-[9px] font-semibold text-slate-800 hover:bg-slate-200 dark:border-[#3A4354] dark:bg-[#1E2430] dark:text-slate-200 dark:hover:bg-[#2A3242]"
                              >
                                <Tv className="h-2.5 w-2.5" />
                                Monitor programa
                              </button>
                            )}
                          </td>
                          <td className="px-3 py-2.5 text-right font-mono tabular-nums whitespace-nowrap">
                            {formatDuration(q.durationSec)}
                          </td>
                          <td
                            className={`px-3 py-2.5 whitespace-nowrap ${
                              isPlaying
                                ? 'text-slate-900 dark:text-emerald-200'
                                : isNextScte
                                  ? 'text-slate-800 dark:text-amber-200'
                                  : 'text-slate-700 dark:text-slate-300'
                            }`}
                          >
                            {q.scte35 ? `SCTE-35 ${q.scte35.signal}` : q.itemType}
                          </td>
                          <td className="px-3 py-2.5 text-center whitespace-nowrap">
                            {isPlaying ? (
                              <span className="inline-block rounded bg-[#2E8B57] px-2.5 py-0.5 text-[10px] font-bold text-white">
                                PLAYING NOW
                              </span>
                            ) : isUpcomingFirst ? (
                              <span className="inline-block rounded bg-[#2F6FED] px-2.5 py-0.5 text-[10px] font-bold text-white">
                                PRÓXIMO
                              </span>
                            ) : isNextScte ? (
                              <span className="inline-block rounded bg-[#F59E0B] px-2.5 py-0.5 text-[10px] font-bold text-slate-950">
                                NEXT UP SCTE-35
                              </span>
                            ) : q.itemType === 'slate_filler' ? (
                              <span className="font-mono text-[11px] text-slate-700 dark:text-slate-300">
                                Cierra @ {q.endClock}
                              </span>
                            ) : (
                              <span className="inline-block rounded bg-[#56637A] px-2.5 py-0.5 text-[10px] font-bold text-white">
                                QUEUED
                              </span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <div className="shrink-0 flex items-center justify-between border-t border-slate-300 dark:border-[#232D3E] bg-[#E8EDF4] dark:bg-[#121822] px-3 py-1.5 text-xs">
                <span className="font-mono text-slate-600 dark:text-slate-400">lab/schedule.json</span>
                <span className="inline-flex items-center gap-1.5 rounded-[3px] bg-[#2E8B57] px-2.5 py-0.5 font-mono text-[11px] font-semibold text-white">
                  <Check className="h-3 w-3" />
                  Cola Lineal Confirmada ({formatDuration(state.schedule.totalDurationSec)})
                </span>
              </div>
            </div>

            {/* Right Column: Live HLS Player, Audio VU Meter & .m3u8 Output */}
            <div className="lg:col-span-5 flex flex-col min-h-0 overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-[#F4F7FB] dark:bg-[#0F141C] text-slate-900 dark:text-slate-100">
              <div className="shrink-0 flex items-center justify-between bg-[#DFE5EE] dark:bg-[#161D28] px-3 py-1.5 text-[11px] font-bold tracking-wider text-slate-900 dark:text-slate-100 uppercase border-b border-slate-300 dark:border-[#232D3E]">
                <span>Reproductor HLS en Vivo y Salida .m3u8</span>
                <button
                  type="button"
                  onClick={() => setHlsRetryNonce((n) => n + 1)}
                  className="inline-flex items-center gap-1 rounded-[3px] bg-white/90 dark:bg-[#1C2433] border border-slate-300 dark:border-[#2B374C] px-2 py-0.5 text-[10px] font-semibold normal-case text-slate-800 dark:text-slate-200 hover:bg-white dark:hover:bg-[#263144]"
                  title="Reconectar stream HLS en vivo"
                >
                  <RefreshCw className="h-3 w-3" />
                  Reconectar HLS
                </button>
              </div>

              {/* Selector de feed: normal (con comerciales) o proveedores (sin comerciales) */}
              <div className="shrink-0 flex flex-wrap items-center gap-1 border-b border-slate-300 dark:border-[#232D3E] bg-[#E8EDF4] dark:bg-[#121822] px-3 py-1.5 text-[10px] font-semibold">
                <span className="mr-1 uppercase tracking-wider text-slate-500 dark:text-slate-400">Feed:</span>
                <button
                  type="button"
                  onClick={() => setFeedMode('normal')}
                  className={`rounded-[3px] border px-2 py-0.5 ${
                    feedMode === 'normal'
                      ? 'border-[#2F6FED] bg-[#2F6FED] text-white'
                      : 'border-slate-400 dark:border-[#2C384D] text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-[#1F293A]'
                  }`}
                >
                  Con comerciales
                </button>
                <button
                  type="button"
                  onClick={() => setFeedMode('clean')}
                  className={`rounded-[3px] border px-2 py-0.5 ${
                    feedMode === 'clean'
                      ? 'border-[#2F6FED] bg-[#2F6FED] text-white'
                      : 'border-slate-400 dark:border-[#2C384D] text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-[#1F293A]'
                  }`}
                >
                  Sin comerciales ni cues
                </button>
                <button
                  type="button"
                  onClick={() => setFeedMode('player')}
                  className={`rounded-[3px] border px-2 py-0.5 ${
                    feedMode === 'player'
                      ? 'border-[#2F6FED] bg-[#2F6FED] text-white'
                      : 'border-slate-400 dark:border-[#2C384D] text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-[#1F293A]'
                  }`}
                >
                  Player (pausa + cues)
                </button>
                <span className="ml-auto font-mono text-[9px] text-slate-500 dark:text-slate-400">
                  {feedMode === 'clean'
                    ? '/api/hls/live-clean.m3u8'
                    : feedMode === 'player'
                      ? '/api/hls/live-player.m3u8'
                      : '/api/hls/live.m3u8'}
                </span>
              </div>

              <div className="p-3 space-y-2.5 flex-1 min-h-0 flex flex-col overflow-y-auto lg:overflow-hidden text-xs">
                {/* Video Preview + ON AIR + VU Meter */}
                <div className="shrink-0 space-y-1.5">
                  <div className="relative aspect-video max-h-[205px] xl:max-h-[245px] w-full mx-auto overflow-hidden rounded-[3px] border border-slate-700 bg-black">
                    <video
                      ref={hlsVideoRef}
                      controls
                      autoPlay
                      muted
                      playsInline
                      className="h-full w-full object-contain bg-black"
                    />
                    {monitorOffAir && (
                      <div className="absolute inset-0 z-0 flex flex-col items-center justify-center gap-1 bg-black text-center">
                        <TvStatic />
                        <span className="relative z-10 font-mono text-[10px] font-bold tracking-[0.25em] text-slate-200 drop-shadow-[0_1px_2px_rgba(0,0,0,0.9)]">
                          SIN PROGRAMACIÓN
                        </span>
                        <span className="relative z-10 text-[10px] text-slate-400 drop-shadow-[0_1px_2px_rgba(0,0,0,0.9)]">No hay bloque al aire</span>
                      </div>
                    )}
                    <div className="pointer-events-none absolute left-2.5 top-2.5 flex items-center gap-1.5 rounded bg-red-700/90 px-2 py-0.5 font-mono text-[10px] font-bold text-white">
                      <span className="h-1.5 w-1.5 rounded-full bg-white animate-pulse" />
                      {state.loop.active
                        ? 'SLATE / LOOP HLS'
                        : feedMode === 'clean'
                          ? 'HLS SIN ADS NI CUES'
                          : feedMode === 'player'
                            ? 'HLS PLAYER · PAUSA + CUES'
                            : 'HLS LIVE · MPEG-TS'}
                    </div>
                    <div className="pointer-events-none absolute right-2.5 top-2.5 flex items-center gap-1.5">
                      <span
                        className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-bold text-white ${
                          hlsStatus === 'playing'
                            ? 'bg-emerald-700/90'
                            : hlsStatus === 'error'
                              ? 'bg-red-700/90'
                              : 'bg-amber-600/90'
                        }`}
                      >
                        {hlsStatus === 'playing'
                          ? 'STREAM OK'
                          : hlsStatus === 'loading'
                            ? 'CARGANDO TS'
                            : hlsStatus === 'error'
                              ? 'ERROR HLS'
                              : 'LISTO'}
                      </span>
                      <span className="rounded bg-black/75 px-2 py-0.5 font-mono text-[11px] font-bold text-white">
                        {activeQueueItem?.rating ?? state.metadataConfig.defaultRating}
                      </span>
                      {encoderStatus && (
                        <span
                          className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-bold ${
                            encoderStatus.active > 0
                              ? 'bg-red-700/90 text-white'
                              : 'bg-slate-800/85 text-slate-300'
                          }`}
                          title="Procesos ffmpeg reales del motor (no reintentos de red)"
                        >
                          FFmpeg {encoderStatus.active}
                          {encoderStatus.queued > 0 ? ` +${encoderStatus.queued}` : ''}
                        </span>
                      )}
                    </div>
                    {hlsError && (
                      <div className="pointer-events-none absolute inset-x-2 bottom-10 rounded bg-black/80 px-2.5 py-1 text-center font-mono text-[10px] text-amber-300">
                        {hlsError}
                      </div>
                    )}
                  </div>

                  {/* Audio VU Meter */}
                  <div className="flex items-center gap-2 rounded bg-[#232830] px-2.5 py-1.5">
                    <span className="font-mono text-[10px] font-bold text-slate-300">AUDIO</span>
                    <div className="flex flex-1 items-center gap-0.5">
                      {Array.from({ length: 24 }).map((_, i) => {
                        const lit = i < vuLevel;
                        const color =
                          i >= 20 ? 'bg-red-500' : i >= 16 ? 'bg-amber-400' : 'bg-emerald-500';
                        return (
                          <div
                            key={i}
                            className={`h-2.5 flex-1 rounded-[1px] ${
                              lit ? color : 'bg-slate-700/60'
                            }`}
                          />
                        );
                      })}
                    </div>
                  </div>
                </div>

                {/* URLs para players: HLS en vivo + guía EPG */}
                <div className="shrink-0 space-y-1">
                  <div className="font-semibold text-slate-800 dark:text-slate-200">URLs para Players (HLS y EPG):</div>
                  {[
                    { key: 'hls', label: 'HLS en vivo (.m3u8)', value: fullHlsUrl },
                    { key: 'playerfeed', label: 'HLS del player (pausa + cues)', value: fullPlayerFeedUrl },
                    { key: 'clean', label: 'HLS sin ads ni cues', value: fullCleanUrl },
                    { key: 'player', label: 'Player oficial (página)', value: fullPlayerPageUrl },
                    { key: 'epg', label: 'Guía EPG (XML)', value: fullEpgUrl },
                    { key: 'epgjson', label: 'Guía EPG (JSON)', value: fullEpgJsonUrl },
                  ].map((row) => (
                    <div key={row.key} className="flex items-center gap-1.5">
                      <span className="w-44 shrink-0 text-[11px] font-semibold text-slate-600 dark:text-slate-400">{row.label}</span>
                      <input
                        type="text"
                        readOnly
                        value={row.value}
                        className="flex-1 rounded-[3px] border border-slate-400 dark:border-[#2C384D] bg-white dark:bg-[#0B0F16] px-2.5 py-1 font-mono text-[11px] text-slate-900 dark:text-slate-100"
                      />
                      <button
                        type="button"
                        onClick={() => void copyToClipboard(row.value, row.key)}
                        className="inline-flex items-center gap-1 rounded-[3px] bg-[#2F6FED] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-blue-500 shrink-0"
                      >
                        <Copy className="h-3 w-3" />
                        {copiedUrl === row.key ? 'Copiado' : 'Copiar URL'}
                      </button>
                    </div>
                  ))}
                </div>

                {/* Manifest Snippet */}
                <div className="flex-1 min-h-[110px] flex flex-col space-y-1 overflow-hidden">
                  <div className="shrink-0 font-semibold text-slate-700 dark:text-slate-300 text-[10px] uppercase tracking-wider">
                    Fragmento Manifest .m3u8 en Vivo (Auto-Refresh):
                  </div>
                  <pre className="flex-1 min-h-0 overflow-auto rounded-[3px] border border-slate-400 dark:border-[#2C384D] bg-white dark:bg-[#080B10] p-2.5 font-mono text-[10px] leading-relaxed text-slate-900 dark:text-slate-100">
                    {manifestPreview}
                  </pre>
                </div>
              </div>
            </div>
          </div>

          {/* Live Engine & JSON State Sync Footer Strip */}
          <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-white dark:bg-[#131924] px-3 py-1.5 text-xs text-slate-800 dark:text-slate-200">
            <div className="flex flex-wrap items-center gap-3 font-mono text-[11px]">
              <span>
                live-now.json:{' '}
                <strong className="rounded bg-[#2E8B57] px-2 py-0.5 text-white">Synced</strong>
              </span>
              <span>
                cues.json:{' '}
                <strong className="rounded bg-[#D97706] px-2 py-0.5 text-white">
                  Armed ({Object.keys(state.cues).length} Maestros)
                </strong>
              </span>
              <span>
                last-delivery.json:{' '}
                <strong className="rounded bg-[#2E8B57] px-2 py-0.5 text-white">OK</strong>
              </span>
              <span>
                Playout Engine:{' '}
                <strong className="rounded bg-[#2E8B57] px-2 py-0.5 text-white">
                  {state.loop.active ? 'Contingencia' : 'Running'}
                </strong>
              </span>
              <span>
                SCTE-35:{' '}
                <strong className="rounded bg-[#2E8B57] px-2 py-0.5 text-white">
                  {state.metadataConfig.scte35Enabled ? 'Active' : 'Off'}
                </strong>
              </span>
            </div>
            <div className="font-mono text-[11px] text-slate-600 dark:text-slate-300 tabular-nums">
              Siguiente Frontera: {minToClock(nextBoundaryMin)}:00 (:00/:05 Lock OK)
            </div>
          </div>
        </div>
      )}

      {/* CONTINGENCY / LOOP */}
      {subTab === 'contingency' && (
        <div className="flex-1 min-h-0 grid grid-cols-1 gap-2 lg:grid-cols-2 lg:overflow-hidden">
          <div className="flex flex-col min-h-0 overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-[#F4F7FB] dark:bg-[#0F141C] text-slate-900 dark:text-slate-100">
            <div className="shrink-0 flex items-center justify-between bg-[#DFE5EE] dark:bg-[#161D28] px-3 py-1.5 text-[11px] font-bold tracking-wider text-slate-900 dark:text-slate-100 uppercase border-b border-slate-300 dark:border-[#232D3E]">
              <span>Bucle de Contingencia (lab/loop.json)</span>
            </div>
            <div className="flex-1 min-h-0 flex flex-col p-3.5 gap-2.5 text-xs overflow-hidden">
              <label className="block shrink-0">
                <span className="font-semibold text-slate-800 dark:text-slate-200">Motivo / Nota Operativa:</span>
                <input
                  type="text"
                  value={draftLoop.reason}
                  onChange={(e) => setDraftLoop((l) => ({ ...l, reason: e.target.value }))}
                  className="mt-1 w-full rounded-[3px] border border-slate-400 dark:border-[#2C384D] bg-white dark:bg-[#0B0F16] px-2.5 py-1.5 text-slate-900 dark:text-slate-100"
                />
              </label>

              <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-slate-200 dark:divide-[#1B2433] rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-white dark:bg-[#0B0F16]">
                {draftLoop.items.map((item) => {
                  const gridSec = Math.max(
                    2,
                    Math.min(10, Math.round(state.metadataConfig.hlsSegmentDurationSec || 4))
                  );
                  const rawSec = Math.max(1, Math.round(item.durationSec));
                  const gridAlignedSec = Math.floor(rawSec / gridSec) * gridSec;
                  return (
                    <div key={item.id} className="flex items-center justify-between px-3 py-2">
                      <div>
                        <span className="font-semibold text-slate-900 dark:text-slate-100">
                          {item.title}
                        </span>
                        <span className="ml-2 font-mono text-slate-600 dark:text-slate-400 tabular-nums">
                          ({item.durationSec}s
                          {gridAlignedSec < gridSec
                            ? ` · se omite: < ${gridSec}s`
                            : gridAlignedSec !== rawSec
                              ? ` · ${gridAlignedSec}s al aire`
                              : ''}
                          )
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          setDraftLoop((l) => ({
                            ...l,
                            items: l.items.filter((i) => i.id !== item.id),
                          }))
                        }
                        className="rounded p-1 text-slate-500 dark:text-slate-400 hover:bg-red-100 dark:hover:bg-red-950/50 hover:text-red-700 dark:hover:text-red-300"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  );
                })}
              </div>

              <p className="shrink-0 text-[10px] leading-snug text-slate-500 dark:text-slate-400">
                El loop se emite en bloques de{' '}
                {Math.max(2, Math.min(10, Math.round(state.metadataConfig.hlsSegmentDurationSec || 4)))}s:
                cada elemento se ajusta al múltiplo inferior para que el corte caiga en la
                segmentación del clip (sin saltos ni re-codificación en vivo).
              </p>

              <div className="shrink-0 flex items-center gap-2 pt-1">
                <select
                  value={loopPickAssetId}
                  onChange={(e) => setLoopPickAssetId(e.target.value)}
                  className="flex-1 rounded-[3px] border border-slate-400 dark:border-[#2C384D] bg-white dark:bg-[#0B0F16] px-2.5 py-1.5 text-slate-900 dark:text-slate-100"
                >
                  {state.sources
                    .filter((a) => (a.status ?? 'active') === 'active')
                    .map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.title} ({a.durationSec}s)
                      </option>
                    ))}
                </select>
                <button
                  type="button"
                  onClick={() => {
                    const asset = state.sources.find((a) => a.id === loopPickAssetId);
                    if (!asset) return;
                    setDraftLoop((l) => ({
                      ...l,
                      items: [
                        ...l.items,
                        {
                          id: `loop-${Date.now()}`,
                          assetId: asset.id,
                          title: asset.title,
                          durationSec: asset.durationSec,
                          order: l.items.length + 1,
                        },
                      ],
                    }));
                  }}
                  className="rounded-[3px] border border-slate-500 bg-[#626C7C] px-3 py-1.5 font-semibold text-white hover:bg-slate-700"
                >
                  + Añadir
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void saveLoop(draftLoop)}
                  className="rounded-[3px] bg-[#2F6FED] px-3 py-1.5 font-semibold text-white hover:bg-blue-500"
                >
                  Guardar Loop
                </button>
              </div>
            </div>
          </div>

          <div className="flex flex-col min-h-0 overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-[#F4F7FB] dark:bg-[#0F141C] text-slate-900 dark:text-slate-100">
            <div className="shrink-0 flex items-center justify-between bg-[#DFE5EE] dark:bg-[#161D28] px-3 py-1.5 text-[11px] font-bold tracking-wider text-slate-900 dark:text-slate-100 uppercase border-b border-slate-300 dark:border-[#232D3E]">
              <span>Slate Activo de Estación (lab/slate-info.json)</span>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto p-3.5 space-y-3 text-xs">
              <label className="block">
                <span className="font-semibold text-slate-800 dark:text-slate-200">Activo Base de Slate:</span>
                <select
                  value={draftSlate.activeSlateId}
                  onChange={(e) => setDraftSlate((s) => ({ ...s, activeSlateId: e.target.value }))}
                  className="mt-1 w-full rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2.5 py-1.5 text-slate-900 dark:text-slate-100"
                >
                  {state.sources
                    .filter((a) => (a.status ?? 'active') === 'active')
                    .map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.title} ({a.durationSec}s)
                      </option>
                    ))}
                </select>
              </label>

              <label className="block">
                <span className="font-semibold text-slate-800 dark:text-slate-200">Título en Pantalla:</span>
                <input
                  type="text"
                  value={draftSlate.title}
                  onChange={(e) => setDraftSlate((s) => ({ ...s, title: e.target.value }))}
                  className="mt-1 w-full rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2.5 py-1.5 text-slate-900 dark:text-slate-100"
                />
              </label>

              <label className="block">
                <span className="font-semibold text-slate-800 dark:text-slate-200">Mensaje de Continuidad:</span>
                <input
                  type="text"
                  value={draftSlate.message}
                  onChange={(e) => setDraftSlate((s) => ({ ...s, message: e.target.value }))}
                  className="mt-1 w-full rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2.5 py-1.5 text-slate-900 dark:text-slate-100"
                />
              </label>

              <div className="flex items-center justify-between pt-2">
                <select
                  value={draftSlate.audioMode}
                  onChange={(e) =>
                    setDraftSlate((s) => ({ ...s, audioMode: e.target.value as SlateInfo['audioMode'] }))
                  }
                  className="rounded border border-slate-400 dark:border-[#3A4354] bg-white dark:bg-[#131820] px-2.5 py-1.5 text-slate-900 dark:text-slate-100"
                >
                  <option value="ambient_loop">Audio: Música Ambiental en Loop</option>
                  <option value="silence">Audio: Silencio Digital</option>
                  <option value="tone_1khz">Audio: Tono 1kHz (-20 dBFS)</option>
                </select>

                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onSaveContingency({ slateInfo: draftSlate })}
                  className="rounded bg-[#2F6FED] px-4 py-1.5 font-semibold text-white hover:bg-blue-500"
                >
                  Guardar Slate
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      <ProgramMonitorModal
        open={Boolean(monitorTarget)}
        onClose={() => setMonitorTarget(null)}
        program={
          monitorTarget
            ? state.programs.find((p) => p.id === monitorTarget.programId) ?? null
            : null
        }
        state={state}
        remainingSlotSec={monitorTarget?.remainingSlotSec}
        sourceLabel={monitorTarget?.label}
      />
    </div>
  );
};
