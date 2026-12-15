import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Film, Layers, Maximize2, Plus, ZoomIn, ZoomOut } from 'lucide-react';
import type { StudioBlock, StudioTimelineModel, StudioTrack } from './studioModel';
import { formatDuration, formatSecCompact, formatTimecode, roundSec, roundToFrame } from '../utils/formatters';

interface StudioTimelineProps {
  model: StudioTimelineModel;
  playheadSec: number;
  pxPerSec: number;
  fitToken: number;
  snap: boolean;
  selectedBlockId: string | null;
  onPxPerSecChange: (value: number) => void;
  onFit: () => void;
  onSelectBlock: (block: StudioBlock | null) => void;
  onOpenBlock: (block: StudioBlock) => void;
  onSeek: (sec: number) => void;
  onTrimStart: (block: StudioBlock, edge: 'left' | 'right') => void;
  onTrimMove: (deltaSec: number) => void;
  onTrimEnd: () => void;
  onOpenAutoNodes?: () => void;
  internalCutsAvailable?: number;
}

const RULER_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200];
const RULER_H = 26;
const MARKERS_H = 22;
const HEADER_W = 156;

const isFadeInterruptBlock = (block: StudioBlock) =>
  block.kind === 'pod' || block.kind === 'slate' || block.kind === 'bumper';

interface EdgeFadeVisual {
  ms: number;
  sourceBlock: StudioBlock;
  side: 'before' | 'after';
}

export const StudioTimeline: React.FC<StudioTimelineProps> = ({
  model,
  playheadSec,
  pxPerSec,
  fitToken,
  snap,
  selectedBlockId,
  onPxPerSecChange,
  onFit,
  onSelectBlock,
  onOpenBlock,
  onSeek,
  onTrimStart,
  onTrimMove,
  onTrimEnd,
  onOpenAutoNodes,
  internalCutsAvailable,
}) => {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const autoFitRef = useRef(true);
  const playheadSecRef = useRef(playheadSec);
  playheadSecRef.current = playheadSec;
  const onPxRef = useRef(onPxPerSecChange);
  onPxRef.current = onPxPerSecChange;
  const pxRef = useRef(pxPerSec);
  pxRef.current = pxPerSec;
  const modelRef = useRef(model);
  modelRef.current = model;
  const snapRef = useRef(snap);
  snapRef.current = snap;
  const onSeekRef = useRef(onSeek);
  onSeekRef.current = onSeek;
  const onTrimStartRef = useRef(onTrimStart);
  onTrimStartRef.current = onTrimStart;
  const onTrimMoveRef = useRef(onTrimMove);
  onTrimMoveRef.current = onTrimMove;
  const onTrimEndRef = useRef(onTrimEnd);
  onTrimEndRef.current = onTrimEnd;

  // Autoajuste al abrir documento o pulsar "Ajustar".
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    autoFitRef.current = true;
    const fit = () => {
      const width = el.clientWidth;
      if (width < 80) return;
      const value = Math.max(0.02, (width - 28) / Math.max(1, modelRef.current.durationSec));
      onPxRef.current(value);
      el.scrollLeft = 0;
    };
    fit();
    const observer = new ResizeObserver(() => {
      if (autoFitRef.current) fit();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [fitToken]);

  const changeZoom = (factor: number) => {
    autoFitRef.current = false;
    const next = Math.min(400, Math.max(0.02, pxRef.current * factor));
    onPxRef.current(next);
  };

  // Al cambiar el zoom (o al ajustar), la aguja roja debe quedar a la vista.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
    if (maxScroll <= 0) {
      if (el.scrollLeft !== 0) el.scrollLeft = 0;
      return;
    }
    const anchorX = playheadSecRef.current * pxPerSec;
    const margin = Math.min(90, Math.max(24, el.clientWidth * 0.12));
    const left = el.scrollLeft;
    const right = left + el.clientWidth;
    if (anchorX < left + margin || anchorX > right - margin) {
      el.scrollLeft = Math.min(maxScroll, Math.max(0, anchorX - el.clientWidth / 2));
    }
  }, [pxPerSec]);

  // Arrastre del cabezal.
  const [scrubbing, setScrubbing] = useState(false);
  const scrubRectRef = useRef<DOMRect | null>(null);
  const seekFromClientX = (clientX: number) => {
    const rect = scrubRectRef.current;
    if (!rect) return;
    const sec = (clientX - rect.left) / pxRef.current;
    onSeekRef.current(Math.max(0, Math.min(modelRef.current.durationSec, sec)));
  };
  const startScrub = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    scrubRectRef.current = event.currentTarget.getBoundingClientRect();
    setScrubbing(true);
    seekFromClientX(event.clientX);
  };
  useEffect(() => {
    if (!scrubbing) return;
    const move = (event: PointerEvent) => seekFromClientX(event.clientX);
    const up = () => setScrubbing(false);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
  }, [scrubbing]);

  // Recorte no destructivo: el delta es total desde el inicio del arrastre.
  const [trimActive, setTrimActive] = useState(false);
  const [collapsedTracks, setCollapsedTracks] = useState<Record<string, boolean>>({});
  const [trimTip, setTrimTip] = useState<{ blockId: string; edge: 'left' | 'right'; delta: number } | null>(null);
  const trimSessionRef = useRef<{ blockId: string; edge: 'left' | 'right'; startX: number; delta: number } | null>(null);
  const startTrim = (
    event: React.PointerEvent<HTMLDivElement>,
    block: StudioBlock,
    edge: 'left' | 'right'
  ) => {
    if (event.button !== 0 || !block.trimmable) return;
    event.preventDefault();
    event.stopPropagation();
    onTrimStartRef.current(block, edge);
    trimSessionRef.current = { blockId: block.id, edge, startX: event.clientX, delta: 0 };
    setTrimTip({ blockId: block.id, edge, delta: 0 });
    setTrimActive(true);
  };
  useEffect(() => {
    if (!trimActive) return;
    const move = (event: PointerEvent) => {
      const session = trimSessionRef.current;
      if (!session) return;
      const raw = (event.clientX - session.startX) / pxRef.current;
      const delta = snapRef.current ? roundToFrame(raw, modelRef.current.fps) : raw;
      session.delta = delta;
      setTrimTip({ blockId: session.blockId, edge: session.edge, delta });
      onTrimMoveRef.current(delta);
    };
    const up = () => {
      trimSessionRef.current = null;
      setTrimActive(false);
      setTrimTip(null);
      onTrimEndRef.current();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
  }, [trimActive]);

  const innerWidth = Math.max(model.durationSec * pxPerSec + 24, 80);
  const isTrackCollapsed = (track: StudioTrack) =>
    track.kind === 'nested' && Boolean(collapsedTracks[track.id]);
  const rowHeightFor = (track: StudioTrack) => {
    if (isTrackCollapsed(track)) return 22;
    if (track.kind === 'breaks') return 30;
    if (track.kind === 'nested') return 34;
    return 38;
  };
  const totalHeight =
    RULER_H + MARKERS_H + model.tracks.reduce((sum, track) => sum + rowHeightFor(track) + 2, 0);

  const ticks = useMemo(() => {
    let step = RULER_STEPS.find((s) => s * pxPerSec >= 70) ?? 3600;
    while (model.durationSec / step > 3000) step *= 2;
    const major: number[] = [];
    for (let t = 0; t <= model.durationSec + 0.001; t = roundSec(t + step)) major.push(t);
    if (major.length === 0 || major[major.length - 1] < model.durationSec - 0.001) {
      major.push(model.durationSec);
    }
    const minor: number[] = [];
    const minorStep = step / 5;
    if (minorStep * pxPerSec >= 6 && model.durationSec / minorStep <= 3000) {
      for (let t = minorStep; t < model.durationSec; t += minorStep) {
        if (Math.abs(t / step - Math.round(t / step)) < 0.001) continue;
        minor.push(roundSec(t));
      }
    }
    return { step, major, minor };
  }, [model.durationSec, pxPerSec]);

  // Fundidos calculados sobre los clips/segmentos vecinos, no sobre la tanda/slate:
  // el borde derecho del contenido anterior y el borde izquierdo del siguiente.
  const blockEdgeFades = useMemo(() => {
    const out = new Map<string, { left?: EdgeFadeVisual; right?: EdgeFadeVisual }>();
    const process = (blocks: StudioBlock[]) => {
      const sorted = [...blocks].sort((a, b) => a.startSec - b.startSec);
      const fadeOf = (block: StudioBlock): number =>
        block.fadeMs && block.fadeMs > 0 ? block.fadeMs : 0;
      let i = 0;
      while (i < sorted.length) {
        const first = sorted[i];
        if (!first || !isFadeInterruptBlock(first)) {
          i += 1;
          continue;
        }
        let j = i;
        let maxFade: number = fadeOf(first);
        while (j + 1 < sorted.length) {
          const cur = sorted[j] ?? first;
          const next = sorted[j + 1];
          if (!next || !isFadeInterruptBlock(next)) break;
          if (next.startSec > cur.startSec + cur.durationSec + 0.05) break;
          j += 1;
          maxFade = Math.max(maxFade, fadeOf(next));
        }
        if (maxFade > 0) {
          const groupStart = first.startSec;
          const groupEndBlock = sorted[j] ?? first;
          const groupEnd = groupEndBlock.startSec + groupEndBlock.durationSec;
          const sourceBlock =
            sorted.slice(i, j + 1).find((block) => (block.fadeMs ?? 0) === maxFade) ?? first;
          const before = [...sorted.slice(0, i)]
            .reverse()
            .find(
              (block) =>
                !isFadeInterruptBlock(block) &&
                Math.abs(block.startSec + block.durationSec - groupStart) <= 0.05
            );
          if (before) {
            const cur = out.get(before.id) ?? {};
            cur.right = { ms: maxFade, sourceBlock, side: 'before' };
            out.set(before.id, cur);
          }
          const after = sorted
            .slice(j + 1)
            .find(
              (block) =>
                !isFadeInterruptBlock(block) &&
                Math.abs(block.startSec - groupEnd) <= 0.05
            );
          if (after) {
            const cur = out.get(after.id) ?? {};
            cur.left = { ms: maxFade, sourceBlock, side: 'after' };
            out.set(after.id, cur);
          }
        }
        i = j + 1;
      }
    };
    process(
      model.tracks
        .filter((track) => track.kind === 'content' || track.kind === 'breaks')
        .flatMap((track) => track.blocks)
    );
    // Cada capa anidada puede tener su línea de contenido y su línea de tandas:
    // se combinan por clip para calcular los fundidos en los bordes correctos.
    const nestedGroups = new Map<string, StudioBlock[]>();
    for (const track of model.tracks) {
      if (track.kind !== 'nested') continue;
      const key = track.parentBlockId ?? track.id;
      const list = nestedGroups.get(key) ?? [];
      list.push(...track.blocks);
      nestedGroups.set(key, list);
    }
    for (const blocks of nestedGroups.values()) process(blocks);
    return out;
  }, [model]);

  const playheadX = playheadSec * pxPerSec;

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-white dark:bg-[#0F141C] text-slate-900 dark:text-slate-100">
      <div className="shrink-0 flex items-center justify-between gap-2 border-b border-slate-300 dark:border-[#232D3E] bg-[#DFE5EE] dark:bg-[#161D28] px-2 py-1 text-[10px]">
        <div className="flex min-w-0 items-center gap-2">
          <span className="font-bold uppercase tracking-wider">Línea de tiempo</span>
          <span className="font-mono tabular-nums text-slate-600 dark:text-slate-300">
            {formatTimecode(playheadSec, model.fps)} / {formatDuration(model.durationSec)}
          </span>
          {trimTip && (
            <span className="rounded bg-amber-500/20 px-1.5 py-0.5 font-mono text-[9px] text-amber-800 dark:text-amber-200">
              recorte {trimTip.edge === 'left' ? 'inicio' : 'fin'} {trimTip.delta >= 0 ? '+' : ''}
              {trimTip.delta.toFixed(2)}s
            </span>
          )}
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            title="Alejar"
            onClick={() => changeZoom(1 / 1.4)}
            className="rounded p-1 text-slate-600 hover:bg-slate-200 dark:text-slate-300 dark:hover:bg-[#232C3B]"
          >
            <ZoomOut className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title="Ajustar a la ventana"
            onClick={() => {
              autoFitRef.current = true;
              onFit();
            }}
            className="rounded p-1 text-slate-600 hover:bg-slate-200 dark:text-slate-300 dark:hover:bg-[#232C3B]"
          >
            <Maximize2 className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title="Acercar"
            onClick={() => changeZoom(1.4)}
            className="rounded p-1 text-slate-600 hover:bg-slate-200 dark:text-slate-300 dark:hover:bg-[#232C3B]"
          >
            <ZoomIn className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto bg-[#0E131B]">
        <div className="flex min-h-full">
          <div
            className="shrink-0 border-r border-slate-700/60 bg-[#111822] text-[10px] text-slate-300"
            style={{ width: HEADER_W }}
          >
            <div
              className="flex items-center border-b border-slate-700/60 px-2 font-semibold text-slate-500"
              style={{ height: RULER_H }}
            >
              Tiempo
            </div>
            <div
              className="flex items-center border-b border-slate-800/80 px-2 font-semibold text-slate-500"
              style={{ height: MARKERS_H }}
            >
              Marcas
            </div>
            {model.tracks.map((track) => {
              const collapsed = isTrackCollapsed(track);
              const isNested = track.kind === 'nested';
              return (
                <div
                  key={track.id}
                  className={`flex flex-col justify-center border-b border-slate-800/70 px-2 ${
                    isNested ? 'bg-[#0E1620] pl-3' : ''
                  }`}
                  style={{ height: rowHeightFor(track) + 2 }}
                >
                  <div className="flex min-w-0 items-center gap-1">
                    {isNested && (
                      <button
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation();
                          setCollapsedTracks((prev) => ({ ...prev, [track.id]: !prev[track.id] }));
                        }}
                        title={collapsed ? 'Desplegar capa' : 'Contraer capa'}
                        className="shrink-0 rounded p-0.5 text-slate-400 hover:bg-slate-700/50 hover:text-slate-200"
                      >
                        {collapsed ? (
                          <ChevronRight className="h-3 w-3" />
                        ) : (
                          <ChevronDown className="h-3 w-3" />
                        )}
                      </button>
                    )}
                    {isNested && <Layers className="h-2.5 w-2.5 shrink-0 text-blue-300/80" />}
                    <span className="truncate font-semibold text-slate-200" title={track.label}>
                      {track.label}
                    </span>
                    {track.kind === 'breaks' && model.docKind === 'program' && onOpenAutoNodes && (
                      <button
                        type="button"
                        onPointerDown={(event) => event.stopPropagation()}
                        onClick={(event) => {
                          event.stopPropagation();
                          onOpenAutoNodes();
                        }}
                        title={`Agregar nodos en cortes internos o bloques de inicio/fin${
                          internalCutsAvailable != null
                            ? ` (${internalCutsAvailable} corte${internalCutsAvailable === 1 ? '' : 's'} libre${internalCutsAvailable === 1 ? '' : 's'})`
                            : ''
                        }`}
                        className="ml-auto shrink-0 rounded border border-amber-500/50 p-0.5 text-amber-600 hover:bg-amber-500/15 dark:text-amber-300"
                      >
                        <Plus className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                  {!collapsed && (
                    <span className="truncate font-mono text-[9px] text-slate-500" title={track.subtitle}>
                      {track.subtitle ??
                        `${track.blocks.length} ${track.blocks.length === 1 ? 'bloque' : 'bloques'}${
                          track.kind === 'breaks' &&
                          model.docKind === 'program' &&
                          internalCutsAvailable != null
                            ? ` · ${internalCutsAvailable} corte${internalCutsAvailable === 1 ? '' : 's'}`
                            : ''
                        }`}
                    </span>
                  )}
                </div>
              );
            })}
          </div>

          <div ref={scrollRef} className="min-w-0 flex-1 overflow-x-auto">
            <div className="relative" style={{ width: innerWidth, minHeight: totalHeight }}>
              {/* Regla */}
              <div
                className="relative cursor-ew-resize select-none border-b border-slate-700/60 bg-[#111822]"
                style={{ height: RULER_H }}
                onPointerDown={startScrub}
                title="Clic o arrastra para mover el cabezal"
              >
                {ticks.minor.map((t) => (
                  <div
                    key={`minor-${t}`}
                    className="pointer-events-none absolute bottom-0 w-px bg-slate-600/50"
                    style={{ left: t * pxPerSec, height: 4 }}
                  />
                ))}
                {ticks.major.map((t) => (
                  <div
                    key={`major-${t}`}
                    className="pointer-events-none absolute bottom-0 top-0 w-px bg-slate-500/70"
                    style={{ left: t * pxPerSec }}
                  >
                    <span className="absolute left-1 top-0.5 whitespace-nowrap font-mono text-[9px] tabular-nums text-slate-400">
                      {ticks.step >= 60 ? formatDuration(t) : formatTimecode(t, model.fps)}
                    </span>
                  </div>
                ))}
              </div>

              {/* Marcas */}
              <div
                className="relative border-b border-slate-800/80 bg-[#0E131B]"
                style={{ height: MARKERS_H }}
                onPointerDown={startScrub}
              >
                {model.markers.map((marker) => (
                  <div
                    key={marker.id}
                    className="pointer-events-none absolute bottom-0 top-0 flex items-start"
                    style={{ left: marker.atSec * pxPerSec }}
                    title={marker.label}
                  >
                    <div
                      className="h-full w-px"
                      style={{ background: marker.color ?? (marker.kind === 'target' ? '#f59e0b' : '#94a3b8') }}
                    />
                    {marker.kind !== 'target' && marker.label && (
                      <span className="ml-0.5 mt-0.5 max-w-[95px] truncate rounded bg-slate-900/90 px-1 font-mono text-[8px] text-slate-200">
                        {marker.label}
                      </span>
                    )}
                  </div>
                ))}
              </div>

              {/* Pistas */}
              {model.tracks.map((track) => {
                const collapsed = isTrackCollapsed(track);
                const isNested = track.kind === 'nested';
                return (
                  <div
                    key={track.id}
                    className={`relative border-b border-slate-800/70 ${
                      isNested ? 'bg-[#0B1017]' : 'bg-[#0F141C]'
                    }`}
                    style={{ height: rowHeightFor(track) + 2 }}
                    onPointerDown={startScrub}
                  >
                    {collapsed ? (
                      <span className="pointer-events-none absolute inset-0 flex items-center justify-center text-[9px] text-slate-600">
                        Capa contraída
                      </span>
                    ) : (
                      <>
                        {track.blocks.length === 0 && (
                          <span className="pointer-events-none absolute inset-0 flex items-center justify-center text-[10px] text-slate-600">
                            {track.kind === 'breaks' ? 'Sin tandas ni continuidad' : 'Sin clips'}
                          </span>
                        )}
                        {track.blocks.map((block) => {
                    const left = block.startSec * pxPerSec;
                    const width = Math.max(3, block.durationSec * pxPerSec);
                    const selected = selectedBlockId === block.id;
                    const edgeFades = blockEdgeFades.get(block.id);
                    const leftFade = edgeFades?.left;
                    const rightFade = edgeFades?.right;
                    const fadeWidth = (ms: number) =>
                      Math.min(width * 0.35, Math.max(7, (ms / 1000) * pxPerSec));
                    const fadeChip = (
                      info: EdgeFadeVisual,
                      labelWidthMin: number
                    ) => {
                      const when = info.side === 'before' ? 'antes de' : 'después de';
                      return (
                        <span
                          role="button"
                          tabIndex={0}
                          title={`Fundido a negro ${when} «${info.sourceBlock.title}» · ${(info.ms / 1000).toFixed(2)}s · clic para editar en la tanda`}
                          onPointerDown={(event) => event.stopPropagation()}
                          onClick={(event) => {
                            event.stopPropagation();
                            onSelectBlock(info.sourceBlock);
                          }}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter' || event.key === ' ') {
                              event.preventDefault();
                              event.stopPropagation();
                              onSelectBlock(info.sourceBlock);
                            }
                          }}
                          className="relative z-[3] shrink-0 cursor-pointer rounded bg-black/75 px-0.5 font-mono text-[8px] font-bold text-amber-200 hover:bg-black"
                        >
                          {labelWidthMin >= 62 ? `◐ ${(info.ms / 1000).toFixed(2)}s` : '◐'}
                        </span>
                      );
                    };
                    const base =
                      block.kind === 'pod'
                        ? 'bg-amber-600/90 border-amber-300 text-slate-950'
                        : block.kind === 'slate'
                          ? 'bg-teal-700/85 border-teal-400 text-white'
                          : block.kind === 'bumper'
                            ? 'bg-violet-700/85 border-violet-400 text-white'
                            : block.kind === 'auto'
                              ? 'bg-slate-700/60 border-dashed border-slate-500 text-slate-300'
                              : 'bg-[#2F5597] border-blue-300 text-white';
                    return (
                      <div
                        key={block.id}
                        role="button"
                        title={`${block.title}${block.subtitle ? ` · ${block.subtitle}` : ''} · ${formatSecCompact(block.durationSec)}${leftFade ? ` · fundido a negro ${(leftFade.ms / 1000).toFixed(2)}s después de la interrupción` : ''}${rightFade ? ` · fundido a negro ${(rightFade.ms / 1000).toFixed(2)}s antes de la interrupción` : ''}`}
                        onPointerDown={(event) => event.stopPropagation()}
                        onClick={(event) => {
                          event.stopPropagation();
                          onSelectBlock(block);
                        }}
                        onDoubleClick={(event) => {
                          event.stopPropagation();
                          if (block.nested) onOpenBlock(block);
                        }}
                        className={`group absolute top-1 bottom-1 flex items-center gap-1 overflow-hidden rounded-[2px] border px-1.5 text-[10px] font-semibold shadow-sm transition-[filter] hover:brightness-110 ${base} ${
                          selected ? 'ring-2 ring-white z-20' : 'z-10'
                        }`}
                        style={{ left, width }}
                      >
                        {leftFade && (
                          <div
                            className="pointer-events-none absolute inset-y-0 left-0 z-0"
                            style={{
                              width: fadeWidth(leftFade.ms),
                              background: 'linear-gradient(to right, rgba(0,0,0,0.88), rgba(0,0,0,0))',
                            }}
                          />
                        )}
                        {rightFade && (
                          <div
                            className="pointer-events-none absolute inset-y-0 right-0 z-0"
                            style={{
                              width: fadeWidth(rightFade.ms),
                              background: 'linear-gradient(to left, rgba(0,0,0,0.88), rgba(0,0,0,0))',
                            }}
                          />
                        )}
                        {leftFade && fadeChip(leftFade, width)}
                        {block.trimmable && (
                          <div
                            title="Arrastra para recortar; estira para recuperar material"
                            onPointerDown={(event) => startTrim(event, block, 'left')}
                            className={`absolute inset-y-0 left-0 z-[3] w-2 cursor-ew-resize bg-white/75 ${
                              selected ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
                            }`}
                          />
                        )}
                        {block.kind === 'content' || block.kind === 'clip' ? (
                          <Film className="h-2.5 w-2.5 shrink-0 opacity-75" />
                        ) : block.kind === 'pod' ? (
                          <span className="relative z-[2] shrink-0 font-mono text-[9px] font-bold">AD</span>
                        ) : null}
                        {block.nested && <Layers className="relative z-[2] h-2.5 w-2.5 shrink-0 opacity-75" />}
                        <span className="relative z-[2] min-w-0 flex-1 truncate">{block.title}</span>
                        {width > 74 && (
                          <span className="relative z-[2] shrink-0 font-mono text-[9px] opacity-80">
                            {formatSecCompact(block.durationSec)}
                          </span>
                        )}
                        {block.badges && block.badges.length > 0 && width > 120 && (
                          <span className="relative z-[2] shrink-0 rounded bg-black/25 px-1 font-mono text-[8px] opacity-90">
                            {block.badges[0]}
                          </span>
                        )}
                        {rightFade && fadeChip(rightFade, width)}
                        {block.trimmable && (
                          <div
                            title="Arrastra para recortar; estira para recuperar material"
                            onPointerDown={(event) => startTrim(event, block, 'right')}
                            className={`absolute inset-y-0 right-0 z-[3] w-2 cursor-ew-resize bg-white/75 ${
                              selected ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
                            }`}
                          />
                        )}
                      </div>
                    );
                  })}
                      </>
                    )}
                  </div>
                );
              })}

              {/* Objetivo */}
              {model.targetSec != null && model.targetSec > 0 && (
                <div
                  className="pointer-events-none absolute top-0 bottom-0 z-10 w-px border-l border-dashed border-amber-400/80"
                  style={{ left: model.targetSec * pxPerSec }}
                >
                  <span className="absolute right-1 top-1 whitespace-nowrap rounded bg-amber-500/20 px-1 font-mono text-[8px] text-amber-300">
                    objetivo {formatDuration(model.targetSec)}
                  </span>
                </div>
              )}

              {/* Cabezal */}
              <div
                className="pointer-events-none absolute top-0 bottom-0 z-30 w-0.5 bg-red-500 shadow-[0_0_8px_rgba(239,68,68,0.75)]"
                style={{ left: playheadX }}
              >
                <div className="absolute -left-1.5 -top-0.5 h-3 w-3 rotate-45 rounded-[2px] border border-white bg-red-500" />
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
