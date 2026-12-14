import React, { useEffect, useMemo, useRef, useState } from 'react';
import Hls from 'hls.js';
import { Pause, Play, SkipBack, SkipForward, Volume2, VolumeX } from 'lucide-react';
import type { MediaAsset } from '../types/playout';
import type { StudioBlock } from './studioModel';
import { isHlsSrc, studioAssetSrc } from './studioModel';
import { formatDuration, formatTimecode } from '../utils/formatters';

interface StudioViewerProps {
  asset?: MediaAsset | null;
  sourceTime?: number;
  playheadSec: number;
  durationSec: number;
  fps: number;
  playing: boolean;
  muted: boolean;
  activeBlock: StudioBlock | null;
  onTogglePlay: () => void;
  onStepFrame: (delta: number) => void;
  onToggleMute: () => void;
}

export const StudioViewer: React.FC<StudioViewerProps> = ({
  asset,
  sourceTime,
  playheadSec,
  durationSec,
  fps,
  playing,
  muted,
  activeBlock,
  onTogglePlay,
  onStepFrame,
  onToggleMute,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const sourceTimeRef = useRef(sourceTime ?? 0);
  sourceTimeRef.current = sourceTime ?? 0;
  const [error, setError] = useState<string | null>(null);
  const src = useMemo(() => studioAssetSrc(asset), [asset]);

  useEffect(() => {
    const vid = videoRef.current;
    setError(null);
    if (!vid) return;
    if (!src) {
      vid.removeAttribute('src');
      vid.load();
      return;
    }
    let hls: Hls | null = null;
    if (isHlsSrc(src)) {
      if (Hls.isSupported()) {
        hls = new Hls({ maxBufferLength: 20 });
        hls.loadSource(src);
        hls.attachMedia(vid);
        hls.on(Hls.Events.ERROR, (_event, data) => {
          if (data.fatal) setError('No se pudo cargar el video.');
        });
      } else if (vid.canPlayType('application/vnd.apple.mpegurl')) {
        vid.src = src;
      } else {
        setError('HLS no soportado en este navegador.');
      }
    } else {
      vid.src = src;
    }
    const onLoaded = () => {
      if (Number.isFinite(sourceTimeRef.current)) vid.currentTime = sourceTimeRef.current;
    };
    vid.addEventListener('loadedmetadata', onLoaded);
    return () => {
      vid.removeEventListener('loadedmetadata', onLoaded);
      hls?.destroy();
    };
  }, [src]);

  useEffect(() => {
    const vid = videoRef.current;
    if (!vid || !src || vid.readyState < 1) return;
    const target = sourceTime ?? 0;
    const drift = Math.abs(vid.currentTime - target);
    const threshold = playing ? 0.45 : 0.05;
    if (drift > threshold) {
      try {
        vid.currentTime = target;
      } catch {
        // ignore seek errors before metadata
      }
    }
  }, [sourceTime, playing, src]);

  useEffect(() => {
    const vid = videoRef.current;
    if (!vid || !src) return;
    if (playing) {
      void vid.play().catch(() => {});
    } else {
      vid.pause();
    }
  }, [playing, src]);

  const assetTitle = asset?.title || asset?.slug || '';
  const placeholder = !src || error;

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-black text-slate-100">
      <div className="relative flex min-h-0 flex-1 items-center justify-center bg-black">
        {!placeholder && (
          <video
            key={src}
            ref={videoRef}
            playsInline
            preload="auto"
            muted={muted}
            className="h-full w-full object-contain"
            onError={() => setError('No se pudo cargar el video.')}
          />
        )}
        {placeholder && (
          <div className="flex h-full w-full flex-col items-center justify-center gap-2 bg-[#0B0E14] p-6 text-center">
            <div className="text-xs font-bold uppercase tracking-wider text-slate-400">
              {error ? 'Sin vista previa' : activeBlock ? 'Material sin video' : 'Sin contenido'}
            </div>
            <div className="max-w-[420px] truncate text-sm font-semibold text-slate-100">
              {activeBlock?.title || assetTitle || 'Abre un documento para empezar'}
            </div>
            {activeBlock?.subtitle && (
              <div className="max-w-[480px] truncate font-mono text-[10px] text-slate-500">
                {activeBlock.subtitle}
              </div>
            )}
            {error && <div className="text-[11px] text-rose-300">{error}</div>}
          </div>
        )}
        <div className="pointer-events-none absolute left-2 top-2 flex max-w-[70%] items-center gap-2 rounded bg-black/65 px-2 py-1 text-[10px] backdrop-blur-sm">
          <span className="rounded bg-white/10 px-1.5 py-0.5 font-mono text-[9px] text-emerald-300">
            {activeBlock?.kind?.toUpperCase() ?? 'STUDIO'}
          </span>
          <span className="truncate font-semibold text-slate-100">
            {activeBlock?.title || assetTitle || 'STUDIO'}
          </span>
        </div>
        {activeBlock?.subtitle && (
          <div className="pointer-events-none absolute bottom-2 left-2 max-w-[70%] truncate rounded bg-black/60 px-2 py-0.5 font-mono text-[9px] text-slate-300">
            {activeBlock.subtitle}
          </div>
        )}
      </div>

      <div className="shrink-0 border-t border-slate-800 bg-[#0D1219] px-2 py-1.5">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => onStepFrame(-1)}
            title="Un cuadro atrás"
            className="rounded p-1 text-slate-300 hover:bg-white/10"
          >
            <SkipBack className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={onTogglePlay}
            title={playing ? 'Pausa' : 'Reproducir'}
            className="flex h-7 w-7 items-center justify-center rounded bg-emerald-600 text-white hover:bg-emerald-500"
          >
            {playing ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
          </button>
          <button
            type="button"
            onClick={() => onStepFrame(1)}
            title="Un cuadro adelante"
            className="rounded p-1 text-slate-300 hover:bg-white/10"
          >
            <SkipForward className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={onToggleMute}
            title={muted ? 'Activar sonido' : 'Silenciar'}
            className="rounded p-1 text-slate-300 hover:bg-white/10"
          >
            {muted ? <VolumeX className="h-3.5 w-3.5" /> : <Volume2 className="h-3.5 w-3.5" />}
          </button>
          <div className="ml-2 flex flex-1 items-center justify-between gap-2 font-mono text-[10px] tabular-nums">
            <span className="text-slate-200">
              {formatTimecode(playheadSec, fps)}
              <span className="text-slate-500"> / {formatDuration(durationSec)}</span>
            </span>
            <span className="truncate text-[9px] text-slate-500">{fps} fps</span>
          </div>
        </div>
      </div>
    </div>
  );
};
