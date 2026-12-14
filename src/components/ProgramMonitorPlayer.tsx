import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Hls from 'hls.js';
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  StepBack,
  StepForward,
} from 'lucide-react';
import type { LabWorkspaceState, MediaAsset, ProgramContainer } from '../types/playout';
import { expandProgram } from '../utils/programExpansion';
import type { ExpandedBlock, ExpandedProgram } from '../utils/programExpansion';
import { formatDuration } from '../utils/formatters';

export interface MonitorBlock {
  key: string;
  block: ExpandedBlock;
  title: string;
  startSec: number;
  endSec: number;
  durationSec: number;
  mediaUrl: string | null;
  isHls: boolean;
  hasMedia: boolean;
  stateLabel: string | null;
}

export interface ProgramMonitorEngineOptions {
  program: ProgramContainer | null;
  state: LabWorkspaceState;
  /** Reuse the builder expansion instead of computing it a second time. */
  expanded?: ExpandedProgram | null;
  /** Same trim the compiler applies to a grid slot. Omit to monitor the full program. */
  remainingSlotSec?: number;
  /** When false the video is paused and HLS resources are released. */
  active: boolean;
}

export interface ProgramMonitorEngine {
  expanded: ExpandedProgram | null;
  playlist: MonitorBlock[];
  totalSec: number;
  blockIndex: number;
  currentBlock: MonitorBlock | null;
  playheadSec: number;
  playing: boolean;
  videoError: string | null;
  /** Frames per second used by the frame-step transport buttons. */
  fps: number;
  videoRef: React.RefObject<HTMLVideoElement | null>;
  preloadVideoRef: React.RefObject<HTMLVideoElement | null>;
  reportVideoError: (message: string) => void;
  seekTo: (rawSec: number) => void;
  seekToBlock: (index: number) => void;
  /** Jump to the start/end of the block under the playhead; repeat to cross into the adjacent block. */
  seekToBlockEdge: (edge: 'start' | 'end') => void;
  togglePlay: () => void;
}

function isM3u8Src(url?: string | null): boolean {
  if (!url) return false;
  return url.split(/[?#]/)[0].trim().toLowerCase().endsWith('.m3u8');
}

function resolveMediaUrl(asset?: MediaAsset): string | null {
  if (!asset) return null;
  const candidates = [asset.mediaUrl, asset.hlsPlaylistUrl, asset.externalMediaUrl];
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (/^https?:\/\//i.test(candidate) || candidate.startsWith('/')) {
      return toPlayableSrc(candidate);
    }
  }
  if (asset.filePath && /^https?:\/\//i.test(asset.filePath)) return toPlayableSrc(asset.filePath);
  return null;
}

/**
 * El motor de PUIG lee la videoteca desde disco, pero el navegador no puede
 * pedir el HLS de :9000 desde otro origen. Se reescribe al proxy de PUIG
 * (/api/vod-hls/<slug>/<archivo>), que sirve el mismo material desde disco y
 * sigue funcionando aunque el servidor :9000 esté apagado.
 */
function toPlayableSrc(raw: string): string {
  if (raw.startsWith('/')) return raw;
  try {
    const u = new URL(raw, window.location.href);
    if (u.port === '9000') {
      // La carpeta física, no el slug amigable del asset (pueden diferir tras
      // una revinculación).
      const parts = u.pathname.split('/').filter(Boolean);
      return `/api/vod-hls/${encodeURIComponent(parts[0])}/index.m3u8`;
    }
    if (u.origin === window.location.origin) return u.pathname + u.search;
    return raw;
  } catch {
    return raw;
  }
}

function blockStateLabel(block: ExpandedBlock): string | null {
  if (block.state === 'missing_asset') return 'Asset faltante';
  if (block.state === 'missing_pod') return 'Tanda sin pod · emite slate';
  if (block.trimmed) return 'Recortado por parrilla';
  return null;
}

export function kindLabel(block: ExpandedBlock): string {
  if (block.groupKind === 'node') return 'NODO';
  if (block.groupKind === 'pod') return 'TANDA';
  if (block.groupKind === 'slate') return 'SLATE';
  if (block.groupKind === 'bumper') return 'BUMPER';
  if (block.groupKind === 'promo') return 'PROMO';
  return block.kind === 'virtual_segment' ? 'SEGMENTO' : 'CLIP';
}

export function kindBadgeClass(block: ExpandedBlock): string {
  if (block.groupKind === 'node') return 'bg-amber-500 text-slate-950';
  if (block.groupKind === 'pod') return 'bg-amber-600 text-white';
  if (block.groupKind === 'content') return 'bg-[#2F6FED] text-white';
  return 'bg-emerald-600 text-white';
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function useProgramMonitor({
  program,
  state,
  expanded,
  remainingSlotSec,
  active,
}: ProgramMonitorEngineOptions): ProgramMonitorEngine {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const preloadVideoRef = useRef<HTMLVideoElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const preloadHlsRef = useRef<Hls | null>(null);
  const playingRef = useRef(false);
  const playheadRef = useRef(0);
  const pendingSeekRef = useRef(0);
  /** Source currently attached to the main <video>; adjacent segments of the same clip reuse it. */
  const loadedSourceRef = useRef<{ url: string; kind: 'hls' | 'file' } | null>(null);
  /** Set by advance(); a contiguous seam of the same clip must not re-seek. */
  const autoSeamRef = useRef(false);

  const [playing, setPlaying] = useState(false);
  const [blockIndex, setBlockIndex] = useState(0);
  const [playheadSec, setPlayheadSec] = useState(0);
  const [videoError, setVideoError] = useState<string | null>(null);
  const fps = state.metadataConfig.targetFps ?? 30;
  const frameStep = 1 / Math.max(1, fps);

  const computedExpanded = useMemo(() => {
    if (expanded !== undefined) return expanded;
    if (!program) return null;
    return expandProgram(program, {
      assets: state.sources,
      pods: state.ad.pods,
      cues: state.cues,
      metadataConfig: state.metadataConfig,
      remainingSlotSec,
    });
  }, [
    expanded,
    program,
    remainingSlotSec,
    state.ad.pods,
    state.cues,
    state.metadataConfig,
    state.sources,
  ]);
  const activeExpanded = expanded !== undefined ? expanded : computedExpanded;

  const playlist = useMemo<MonitorBlock[]>(() => {
    if (!activeExpanded) return [];
    const list: MonitorBlock[] = [];
    let cursor = 0;
    for (const block of activeExpanded.blocks) {
      if (block.durationSec <= 0.04) continue;
      if (
        block.state === 'disabled' ||
        block.state === 'inside_hidden' ||
        block.state === 'on_boundary' ||
        block.state === 'out_of_range'
      ) {
        continue;
      }
      const asset =
        state.sources.find((entry) => entry.id === block.assetId) ??
        state.sources.find((entry) => entry.slug === block.slug);
      const mediaUrl = resolveMediaUrl(asset);
      const startSec = cursor;
      cursor += block.durationSec;
      list.push({
        key: `${block.id}-${list.length}`,
        block,
        title: block.title,
        startSec,
        endSec: cursor,
        durationSec: block.durationSec,
        mediaUrl,
        isHls: isM3u8Src(mediaUrl),
        hasMedia: Boolean(mediaUrl),
        stateLabel: blockStateLabel(block),
      });
    }
    return list;
  }, [activeExpanded, state.sources]);

  const playlistKey = useMemo(() => playlist.map((item) => item.key).join('|'), [playlist]);
  const totalSec = playlist.length > 0 ? playlist[playlist.length - 1].endSec : 0;
  const currentBlock = playlist[blockIndex] ?? null;
  const programId = program?.id ?? '';

  useEffect(() => {
    playingRef.current = playing;
  }, [playing]);

  // Reset when the monitored program changes or when the inline monitor is turned on.
  // The floating modal and the embedded player are never active at the same time.
  useEffect(() => {
    setPlaying(false);
    playingRef.current = false;
    setBlockIndex(0);
    setPlayheadSec(0);
    playheadRef.current = 0;
    pendingSeekRef.current = 0;
    setVideoError(null);
    loadedSourceRef.current = null;
    autoSeamRef.current = false;
    const video = videoRef.current;
    if (video) {
      video.pause();
      try {
        video.currentTime = 0;
      } catch {
        // no metadata yet
      }
    }
  }, [active, programId, playlistKey]);

  useEffect(() => {
    if (active) return;
    setPlaying(false);
    playingRef.current = false;
    videoRef.current?.pause();
    hlsRef.current?.destroy();
    hlsRef.current = null;
    preloadHlsRef.current?.destroy();
    preloadHlsRef.current = null;
    loadedSourceRef.current = null;
    autoSeamRef.current = false;
  }, [active]);

  useEffect(
    () => () => {
      hlsRef.current?.destroy();
      hlsRef.current = null;
      preloadHlsRef.current?.destroy();
      preloadHlsRef.current = null;
      loadedSourceRef.current = null;
    },
    []
  );

  const advance = useCallback(() => {
    const nextIndex = blockIndex + 1;
    if (nextIndex >= playlist.length) {
      videoRef.current?.pause();
      setPlaying(false);
      playingRef.current = false;
      playheadRef.current = totalSec;
      setPlayheadSec(totalSec);
      return;
    }
    pendingSeekRef.current = 0;
    autoSeamRef.current = true;
    playheadRef.current = playlist[nextIndex].startSec;
    setPlayheadSec(playlist[nextIndex].startSec);
    setBlockIndex(nextIndex);
  }, [blockIndex, playlist, totalSec]);

  // Load the current block into the single <video> and warm the next one.
  // Consecutive segments of the same clip keep the same HLS session: switching
  // sources at every split caused a black flash and repeated the last frame.
  useEffect(() => {
    if (!active) return;
    const video = videoRef.current;
    const block = playlist[blockIndex];
    setVideoError(null);

    preloadHlsRef.current?.destroy();
    preloadHlsRef.current = null;
    const preloadVideo = preloadVideoRef.current;
    const next = playlist[blockIndex + 1];
    if (preloadVideo) {
      if (next?.hasMedia && next.isHls && Hls.isSupported()) {
        const preloadHls = new Hls({ maxBufferLength: 6 });
        preloadHlsRef.current = preloadHls;
        preloadHls.loadSource(next.mediaUrl!);
        preloadHls.attachMedia(preloadVideo);
      } else if (next?.hasMedia && next.mediaUrl) {
        preloadVideo.src = next.mediaUrl;
      } else {
        preloadVideo.removeAttribute('src');
        preloadVideo.load();
      }
    }

    const autoSeam = autoSeamRef.current;
    autoSeamRef.current = false;
    if (!video || !block) return;

    const mediaKind: 'hls' | 'file' =
      block.hasMedia && block.isHls && Hls.isSupported() ? 'hls' : 'file';
    const sameSource = Boolean(
      block.hasMedia &&
        block.mediaUrl &&
        loadedSourceRef.current?.url === block.mediaUrl &&
        loadedSourceRef.current?.kind === mediaKind &&
        (mediaKind === 'hls' ? Boolean(hlsRef.current) : Boolean(video.currentSrc))
    );

    if (sameSource) {
      // Automatic advance into a contiguous segment of the same clip: the media
      // element is already exactly at the seam, so do NOT seek. Assigning
      // currentTime here re-presents the last decoded frame of the previous
      // block (visible duplicated frame), and sometimes stalls on the keyframe.
      const previous = playlist[blockIndex - 1];
      const continuousSeam =
        autoSeam &&
        Boolean(previous) &&
        previous.hasMedia &&
        previous.mediaUrl === block.mediaUrl &&
        Math.abs(block.block.inSec - previous.block.outSec) <= 0.05;
      if (continuousSeam) {
        if (playingRef.current) void video.play().catch(() => undefined);
        return;
      }

      // Same media element and same manifest: just move the playhead inside the
      // already-buffered stream. No detach, no reload.
      const offset = clamp(pendingSeekRef.current, 0, Math.max(0, block.durationSec - 0.05));
      try {
        video.currentTime = block.block.inSec + offset;
      } catch {
        // seek before metadata is available; the media element will retry
      }
      if (playingRef.current) void video.play().catch(() => undefined);
      return;
    }

    hlsRef.current?.destroy();
    hlsRef.current = null;
    loadedSourceRef.current = null;

    if (!block.hasMedia) {
      video.removeAttribute('src');
      video.load();
      return;
    }

    let cancelled = false;
    const offset = clamp(pendingSeekRef.current, 0, Math.max(0, block.durationSec - 0.05));
    const seekAndPlay = () => {
      if (cancelled) return;
      try {
        video.currentTime = block.block.inSec + offset;
      } catch {
        // seek before metadata is available; the media element will retry
      }
      if (playingRef.current) void video.play().catch(() => undefined);
    };

    if (mediaKind === 'hls') {
      const hls = new Hls({ maxBufferLength: 12 });
      hlsRef.current = hls;
      loadedSourceRef.current = { url: block.mediaUrl!, kind: 'hls' };
      hls.loadSource(block.mediaUrl!);
      hls.attachMedia(video);
      hls.on(Hls.Events.MANIFEST_PARSED, seekAndPlay);
      hls.on(Hls.Events.ERROR, (_evt, data) => {
        if (!data.fatal) return;
        loadedSourceRef.current = null;
        setVideoError('No se pudo cargar el HLS de este bloque.');
        setPlaying(false);
        playingRef.current = false;
      });
    } else {
      video.src = block.mediaUrl!;
      loadedSourceRef.current = { url: block.mediaUrl!, kind: 'file' };
      video.load();
      const onLoaded = () => {
        video.removeEventListener('loadedmetadata', onLoaded);
        seekAndPlay();
      };
      video.addEventListener('loadedmetadata', onLoaded);
    }

    return () => {
      cancelled = true;
    };
  }, [active, blockIndex, playlistKey]);

  useEffect(() => {
    if (!active || !playing) return;
    const timer = window.setInterval(() => {
      const block = playlist[blockIndex];
      if (!block) {
        setPlaying(false);
        playingRef.current = false;
        return;
      }
      const video = videoRef.current;
      if (block.hasMedia && video) {
        if (video.ended) {
          advance();
          return;
        }
        if (!video.paused && !video.seeking) {
          const nextTime = clamp(
            block.startSec + Math.max(0, video.currentTime - block.block.inSec),
            block.startSec,
            block.endSec
          );
          playheadRef.current = nextTime;
          setPlayheadSec(nextTime);
          if (video.currentTime >= block.block.outSec - 0.08) advance();
        }
        return;
      }
      const nextTime = clamp(playheadRef.current + 0.25, block.startSec, block.endSec);
      playheadRef.current = nextTime;
      setPlayheadSec(nextTime);
      if (nextTime >= block.endSec - 0.01) advance();
    }, 250);
    return () => window.clearInterval(timer);
  }, [active, playing, blockIndex, playlist, advance]);

  const seekTo = useCallback(
    (rawSec: number) => {
      if (playlist.length === 0) return;
      const target = clamp(rawSec, 0, totalSec);
      let index = playlist.findIndex((item) => target < item.endSec);
      if (index < 0) index = playlist.length - 1;
      const block = playlist[index];
      const offset = clamp(target - block.startSec, 0, block.durationSec);
      pendingSeekRef.current = offset;
      autoSeamRef.current = false;
      playheadRef.current = target;
      setPlayheadSec(target);
      if (index !== blockIndex) {
        setBlockIndex(index);
        return;
      }
      const video = videoRef.current;
      if (block.hasMedia && video) {
        try {
          video.currentTime = block.block.inSec + offset;
        } catch {
          // ignore seek before metadata
        }
        if (playingRef.current) void video.play().catch(() => undefined);
      }
    },
    [blockIndex, playlist, totalSec]
  );

  const seekToBlock = useCallback(
    (index: number) => {
      const block = playlist[index];
      if (!block) return;
      pendingSeekRef.current = 0;
      autoSeamRef.current = false;
      playheadRef.current = block.startSec;
      setPlayheadSec(block.startSec);
      setBlockIndex(index);
    },
    [playlist]
  );

  const seekToBlockEdge = useCallback(
    (edge: 'start' | 'end') => {
      const block = playlist[blockIndex];
      if (!block) return;
      if (edge === 'start') {
        // First press: start of the current block. Press again: start of the previous block.
        if (playheadRef.current - block.startSec > 0.5) {
          seekTo(block.startSec);
          return;
        }
        const previous = playlist[blockIndex - 1];
        seekTo(previous ? previous.startSec : block.startSec);
        return;
      }
      // First press: end of the current block. Press again: end of the next block.
      if (block.endSec - playheadRef.current > 0.5) {
        seekTo(Math.max(block.startSec, block.endSec - 0.05));
        return;
      }
      const next = playlist[blockIndex + 1];
      if (next) seekTo(Math.max(next.startSec, next.endSec - 0.05));
    },
    [blockIndex, playlist, seekTo]
  );

  const togglePlay = useCallback(() => {
    const video = videoRef.current;
    const block = playlist[blockIndex];
    if (playingRef.current) {
      video?.pause();
      setPlaying(false);
      playingRef.current = false;
      return;
    }
    if (playheadRef.current >= totalSec - 0.01) {
      seekTo(0);
    }
    setPlaying(true);
    playingRef.current = true;
    if (block?.hasMedia && video) void video.play().catch(() => undefined);
  }, [blockIndex, playlist, seekTo, totalSec]);

  return {
    expanded: activeExpanded,
    playlist,
    totalSec,
    blockIndex,
    currentBlock,
    playheadSec,
    playing,
    videoError,
    fps,
    videoRef,
    preloadVideoRef,
    reportVideoError: setVideoError,
    seekTo,
    seekToBlock,
    seekToBlockEdge,
    togglePlay,
  };
}

export interface ProgramMonitorPlayerProps {
  engine: ProgramMonitorEngine;
  /** Fill the card height (inline monitor); otherwise keep a fixed 16:9 box (modal). */
  fill?: boolean;
}

export const ProgramMonitorPlayer: React.FC<ProgramMonitorPlayerProps> = ({
  engine,
  fill = false,
}) => {
  const {
    videoRef,
    preloadVideoRef,
    currentBlock,
    playing,
    playheadSec,
    totalSec,
    videoError,
    seekTo,
    seekToBlockEdge,
    togglePlay,
  } = engine;
  const scte = currentBlock?.block.scte35;
  const frameStep = 1 / Math.max(1, engine.fps);

  return (
    <div className="flex h-full min-h-0 flex-col gap-2">
      <div
        className={`relative w-full overflow-hidden rounded-[3px] border border-slate-700 bg-black ${
          fill ? 'min-h-[180px] flex-1' : 'aspect-video shrink-0'
        }`}
      >
        <video
          ref={videoRef}
          playsInline
          preload="auto"
          className="h-full w-full object-contain bg-black"
          onError={() => {
            if (!currentBlock?.hasMedia) return;
            engine.reportVideoError('Error al cargar o decodificar el bloque.');
          }}
        />
        <video ref={preloadVideoRef} muted playsInline preload="auto" className="hidden" />

        {currentBlock && (!currentBlock.hasMedia || videoError) && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/90 p-4 text-center">
            <AlertTriangle className="h-7 w-7 text-red-400" />
            <div className="text-xs font-bold text-red-200">{videoError ?? 'Sin media'}</div>
            <div className="max-w-md truncate text-[11px] text-slate-300">
              {currentBlock.title}
            </div>
            <div className="text-[10px] text-slate-500">
              El bloque avanza según su duración; no hay archivo reproducible.
            </div>
          </div>
        )}

        {currentBlock && (
          <div className="pointer-events-none absolute inset-x-2 top-2 flex items-start justify-between gap-2">
            <span className="inline-flex items-center gap-1 rounded border border-slate-600 bg-black/75 px-2 py-0.5 font-mono text-[10px] font-bold text-emerald-300">
              {playing ? '● EN REPRODUCCIÓN' : '❚❚ PAUSA'}
            </span>
            <span className="rounded border border-slate-600 bg-black/75 px-2 py-0.5 font-mono text-[10px] tabular-nums text-slate-200">
              {formatDuration(playheadSec)} / {formatDuration(totalSec)}
            </span>
          </div>
        )}

        {currentBlock && (
          <div className="pointer-events-none absolute inset-x-2 bottom-2 flex items-end justify-between gap-2">
            <span className="max-w-[70%] truncate rounded border border-slate-600 bg-black/75 px-2 py-0.5 text-[10px] text-slate-200">
              {currentBlock.title}
            </span>
            {scte && scte.signal !== 'NONE' && (
              <span className="rounded border border-amber-500/60 bg-amber-500 px-2 py-0.5 font-mono text-[9px] font-bold text-slate-950">
                SCTE-35 {scte.signal}
                {scte.eventId ? ` #${scte.eventId}` : ''}
              </span>
            )}
          </div>
        )}
      </div>

      <div
        className="shrink-0 space-y-1.5 rounded-[3px] border border-slate-300 bg-[#F4F7FB] p-2 dark:border-[#232D3E] dark:bg-[#0F141C]"
        title={`Los cortes entre assets distintos se alinean a la rejilla HLS de ${
          engine.expanded ? formatDuration(engine.expanded.totalSec) : 'la parrilla'
        } total; la vista no es frame-perfect.`}
      >
        <input
          type="range"
          min={0}
          max={Math.max(totalSec, 0.1)}
          step={0.05}
          value={clamp(playheadSec, 0, Math.max(totalSec, 0.1))}
          onChange={(e) => seekTo(Number(e.target.value))}
          className="w-full accent-[#2F6FED]"
          title="Desplazar el playhead del programa"
        />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1">
            <button
              type="button"
              onClick={() => seekTo(playheadSec - 5)}
              className="inline-flex items-center gap-0.5 rounded border border-slate-300 bg-slate-100 px-1.5 py-1 text-[10px] font-semibold text-slate-800 hover:bg-slate-200 dark:border-[#3A4354] dark:bg-[#1E2430] dark:text-slate-200 dark:hover:bg-[#2A3242]"
              title="Retroceder 5 s"
            >
              <SkipBack className="h-3 w-3" />
              -5s
            </button>
            <button
              type="button"
              onClick={() => seekTo(playheadSec - 1)}
              className="inline-flex items-center rounded border border-slate-300 bg-slate-100 px-1.5 py-1 text-[10px] font-semibold text-slate-800 hover:bg-slate-200 dark:border-[#3A4354] dark:bg-[#1E2430] dark:text-slate-200 dark:hover:bg-[#2A3242]"
              title="Retroceder 1 s"
            >
              <ChevronLeft className="h-3 w-3" />
              -1s
            </button>
            <button
              type="button"
              onClick={() => seekTo(playheadSec - frameStep)}
              className="inline-flex items-center rounded border border-slate-300 bg-slate-100 px-1.5 py-1 text-[10px] font-semibold text-slate-800 hover:bg-slate-200 dark:border-[#3A4354] dark:bg-[#1E2430] dark:text-slate-200 dark:hover:bg-[#2A3242]"
              title="Retroceder 1 frame"
            >
              <StepBack className="h-3 w-3" />
              -1f
            </button>
            <button
              type="button"
              onClick={() => seekToBlockEdge('start')}
              className="inline-flex items-center gap-0.5 rounded border border-[#2F6FED]/60 bg-blue-50 px-1.5 py-1 text-[10px] font-semibold text-[#1D4FB8] hover:bg-blue-100 dark:border-blue-800 dark:bg-[#16233A] dark:text-blue-200 dark:hover:bg-[#1C2C48]"
              title="Ir al inicio del bloque actual (clip, nodo, tanda o slate). Repite para ir al bloque anterior."
            >
              <ChevronsLeft className="h-3 w-3" />
              Inicio
            </button>
            <button
              type="button"
              onClick={togglePlay}
              className="inline-flex items-center gap-1 rounded bg-[#2F6FED] px-3 py-1 text-[11px] font-bold text-white hover:bg-blue-500"
              title={playing ? 'Pausar' : 'Reproducir'}
            >
              {playing ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
              {playing ? 'Pausa' : 'Play'}
            </button>
            <button
              type="button"
              onClick={() => seekToBlockEdge('end')}
              className="inline-flex items-center gap-0.5 rounded border border-[#2F6FED]/60 bg-blue-50 px-1.5 py-1 text-[10px] font-semibold text-[#1D4FB8] hover:bg-blue-100 dark:border-blue-800 dark:bg-[#16233A] dark:text-blue-200 dark:hover:bg-[#1C2C48]"
              title="Ir al final del bloque actual (clip, nodo, tanda o slate). Repite para ir al bloque siguiente."
            >
              Fin
              <ChevronsRight className="h-3 w-3" />
            </button>
            <button
              type="button"
              onClick={() => seekTo(playheadSec + frameStep)}
              className="inline-flex items-center rounded border border-slate-300 bg-slate-100 px-1.5 py-1 text-[10px] font-semibold text-slate-800 hover:bg-slate-200 dark:border-[#3A4354] dark:bg-[#1E2430] dark:text-slate-200 dark:hover:bg-[#2A3242]"
              title="Avanzar 1 frame"
            >
              +1f
              <StepForward className="h-3 w-3" />
            </button>
            <button
              type="button"
              onClick={() => seekTo(playheadSec + 1)}
              className="inline-flex items-center rounded border border-slate-300 bg-slate-100 px-1.5 py-1 text-[10px] font-semibold text-slate-800 hover:bg-slate-200 dark:border-[#3A4354] dark:bg-[#1E2430] dark:text-slate-200 dark:hover:bg-[#2A3242]"
              title="Avanzar 1 s"
            >
              +1s
              <ChevronRight className="h-3 w-3" />
            </button>
            <button
              type="button"
              onClick={() => seekTo(playheadSec + 5)}
              className="inline-flex items-center gap-0.5 rounded border border-slate-300 bg-slate-100 px-1.5 py-1 text-[10px] font-semibold text-slate-800 hover:bg-slate-200 dark:border-[#3A4354] dark:bg-[#1E2430] dark:text-slate-200 dark:hover:bg-[#2A3242]"
              title="Avanzar 5 s"
            >
              +5s
              <SkipForward className="h-3 w-3" />
            </button>
          </div>
          <span className="font-mono text-[11px] tabular-nums text-slate-700 dark:text-slate-300">
            {formatDuration(playheadSec)} / {formatDuration(totalSec)}
          </span>
        </div>
      </div>
    </div>
  );
};

export interface ProgramPlaylistListProps {
  playlist: MonitorBlock[];
  currentIndex: number;
  onSeek: (sec: number) => void;
  className?: string;
  scroll?: boolean;
  emptyLabel?: string;
}

export const ProgramPlaylistList: React.FC<ProgramPlaylistListProps> = ({
  playlist,
  currentIndex,
  onSeek,
  className = '',
  scroll = true,
  emptyLabel = 'El programa no tiene bloques emitibles.',
}) => {
  return (
    <div
      className={`divide-y divide-slate-200 bg-white dark:divide-[#1B2433] dark:bg-[#0B0F16] ${
        scroll ? 'min-h-0 flex-1 overflow-y-auto' : ''
      } ${className}`}
    >
      {playlist.length === 0 && (
        <p className="px-3 py-3 text-[11px] text-slate-600 dark:text-slate-400">{emptyLabel}</p>
      )}
      {playlist.map((item, index) => {
        const isCurrent = index === currentIndex;
        const itemScte = item.block.scte35;
        return (
          <button
            key={item.key}
            type="button"
            onClick={() => onSeek(item.startSec)}
            className={`w-full px-3 py-1.5 text-left transition-colors ${
              isCurrent
                ? 'bg-blue-50 ring-1 ring-inset ring-[#2F6FED] dark:bg-[#16233A]'
                : 'hover:bg-slate-50 dark:hover:bg-[#151C27]'
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="truncate text-[11px] font-semibold text-slate-900 dark:text-slate-100">
                {index + 1}. {item.title}
              </span>
              <span className="shrink-0 font-mono text-[10px] tabular-nums text-slate-600 dark:text-slate-400">
                {formatDuration(item.durationSec)}
              </span>
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-1 text-[9px]">
              <span className={`rounded px-1.5 py-0.5 font-bold ${kindBadgeClass(item.block)}`}>
                {kindLabel(item.block)}
              </span>
              {itemScte && itemScte.signal !== 'NONE' && (
                <span className="rounded border border-amber-500/60 bg-amber-100 px-1.5 py-0.5 font-mono font-bold text-amber-900 dark:bg-amber-950/50 dark:text-amber-200">
                  SCTE {itemScte.signal}
                  {itemScte.eventId ? ` #${itemScte.eventId}` : ''}
                </span>
              )}
              {!item.hasMedia && (
                <span className="rounded bg-red-100 px-1.5 py-0.5 font-bold text-red-800 dark:bg-red-950/60 dark:text-red-300">
                  Sin media
                </span>
              )}
              {item.stateLabel && (
                <span className="rounded bg-slate-200 px-1.5 py-0.5 font-semibold text-slate-700 dark:bg-[#232A36] dark:text-slate-300">
                  {item.stateLabel}
                </span>
              )}
              <span className="font-mono text-slate-500 dark:text-slate-500">
                in={Math.round(item.block.inSec)}s out={Math.round(item.block.outSec)}s
              </span>
            </div>
          </button>
        );
      })}
    </div>
  );
};
