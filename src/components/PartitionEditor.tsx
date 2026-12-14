import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Check, Save, X } from 'lucide-react';
import type { MediaAsset, VirtualSegment, VodCueEntry } from '../types/playout';
import {
  PARTITION_MIN_LEN,
  gridDelta,
  isOnGrid,
  normalizeBoundaries,
  normalizeGrid,
  resizePartition,
  roundMs,
  segmentsFromBoundaries,
  snapToGrid,
  validateCueEntry,
} from '../utils/partition';

interface PartitionEditorProps {
  asset: MediaAsset;
  entry?: VodCueEntry;
  usageCount: number;
  onClose: () => void;
  onSave: (boundaries: number[], segments: VirtualSegment[]) => Promise<void> | void;
}

const MAX_DIVISIONS = 12;

function initialBoundaries(entry: VodCueEntry | undefined, duration: number): number[] {
  if (entry?.boundaries?.length && entry.boundaries.length >= 2) {
    return normalizeBoundaries(entry.boundaries, duration);
  }
  const segments = [...(entry?.segments ?? [])].sort((a, b) => a.inSec - b.inSec);
  const points: number[] = [0];
  for (const segment of segments) {
    if (segment.outSec > points[points.length - 1] + 0.002) points.push(segment.outSec);
  }
  return normalizeBoundaries([...points, duration], duration);
}

export const PartitionEditor: React.FC<PartitionEditorProps> = ({
  asset,
  entry,
  usageCount,
  onClose,
  onSave,
}) => {
  const duration = Math.max(PARTITION_MIN_LEN, roundMs(Number(asset.durationSec) || 0));
  const grid = normalizeGrid(asset.segmentDurationSec);
  const fps = asset.fps > 0 && Number.isFinite(asset.fps) ? asset.fps : 30;

  const [bounds, setBounds] = useState<number[]>(() => initialBoundaries(entry, duration));
  const [segments, setSegments] = useState<VirtualSegment[]>(() =>
    segmentsFromBoundaries(initialBoundaries(entry, duration), entry?.segments)
  );
  const [selected, setSelected] = useState<number>(1);
  const [snap, setSnap] = useState<boolean>(true);
  const [saving, setSaving] = useState<boolean>(false);
  const [error, setError] = useState<string>('');

  const barRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{ index: number; startX: number; startSec: number; width: number } | null>(null);

  const applyBounds = (next: number[], labelsSource?: VirtualSegment[]) => {
    const normalized = normalizeBoundaries(next, duration);
    setBounds(normalized);
    setSegments((prev) => segmentsFromBoundaries(normalized, labelsSource ?? prev));
    setSelected((index) => Math.max(1, Math.min(normalized.length - 2, index)));
  };

  const commitBoundary = (index: number, rawValue: number) => {
    if (index <= 0 || index >= bounds.length - 1) return;
    const min = bounds[index - 1] + PARTITION_MIN_LEN;
    const max = bounds[index + 1] - PARTITION_MIN_LEN;
    let value = Math.max(min, Math.min(max, rawValue));
    if (snap) {
      const snapped = snapToGrid(value, grid);
      if (snapped >= min && snapped <= max) value = snapped;
    }
    const next = [...bounds];
    next[index] = roundMs(value);
    applyBounds(next);
  };

  const onHandlePointerDown = (event: React.PointerEvent<HTMLDivElement>, index: number) => {
    const width = barRef.current?.getBoundingClientRect().width ?? 0;
    if (width <= 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = { index, startX: event.clientX, startSec: bounds[index], width };
    setSelected(index);
  };

  const onHandlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const deltaSec = ((event.clientX - drag.startX) / drag.width) * duration;
    const min = bounds[drag.index - 1] + PARTITION_MIN_LEN;
    const max = bounds[drag.index + 1] - PARTITION_MIN_LEN;
    const value = Math.max(min, Math.min(max, drag.startSec + deltaSec));
    const next = [...bounds];
    next[drag.index] = roundMs(value);
    setBounds(next);
  };

  const onHandlePointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    dragRef.current = null;
    if (!drag) return;
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // el puntero ya se liberó
    }
    const min = bounds[drag.index - 1] + PARTITION_MIN_LEN;
    const max = bounds[drag.index + 1] - PARTITION_MIN_LEN;
    const deltaSec = ((event.clientX - drag.startX) / drag.width) * duration;
    let value = Math.max(min, Math.min(max, drag.startSec + deltaSec));
    if (snap) {
      const snapped = snapToGrid(value, grid);
      if (snapped >= min && snapped <= max) value = snapped;
    }
    const next = [...bounds];
    next[drag.index] = roundMs(value);
    applyBounds(next);
  };

  /** Lleva cada frontera interna a la rejilla sin invadir a la vecina. */
  const alignToGrid = (list: number[]): number[] => {
    const next = [...list];
    for (let i = 1; i < next.length - 1; i++) {
      const snapped = snapToGrid(next[i], grid);
      const lower = next[i - 1] + PARTITION_MIN_LEN;
      const upper = next[i + 1] - PARTITION_MIN_LEN;
      next[i] = roundMs(Math.max(lower, Math.min(upper, snapped)));
    }
    return next;
  };

  const changeDivisionCount = (count: number) => {
    applyBounds(alignToGrid(resizePartition(bounds, count)));
  };

  const alignAll = () => {
    applyBounds(alignToGrid(bounds));
  };

  const [inputText, setInputText] = useState<string>('');
  useEffect(() => {
    const value = bounds[selected];
    setInputText(Number.isFinite(value) ? roundMs(value).toFixed(3) : '0.000');
  }, [bounds, selected]);

  const commitInput = () => {
    const parsed = Number(inputText.replace(',', '.'));
    if (!Number.isFinite(parsed)) {
      setInputText(roundMs(bounds[selected] ?? 0).toFixed(3));
      return;
    }
    commitBoundary(selected, parsed);
  };

  const issues = useMemo(
    () =>
      validateCueEntry(
        {
          id: asset.id,
          title: asset.title,
          durationSec: duration,
          segmentDurationSec: grid,
        },
        {
          assetId: asset.id,
          segments,
          nodes: entry?.nodes ?? [],
          hiddenRanges: entry?.hiddenRanges ?? [],
          boundaries: bounds,
          updatedAt: entry?.updatedAt ?? new Date().toISOString(),
        }
      ),
    [asset.id, asset.title, bounds, duration, entry, grid, segments]
  );

  const offGridCount = issues.filter(
    (issue) => issue.code === 'off_grid' && issue.severity !== 'info'
  ).length;
  const isBaked = (value: number) =>
    (entry?.baked ?? []).some((item) => Math.abs(item - value) <= 0.02);

  const handleSave = async () => {
    setSaving(true);
    setError('');
    try {
      await onSave(bounds, segments);
      onClose();
    } catch (err) {
      setError((err as Error).message || 'No se pudo guardar la partición.');
      setSaving(false);
    }
  };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const pct = (sec: number) => `${(sec / duration) * 100}%`;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div className="flex max-h-[92vh] w-full max-w-5xl flex-col overflow-hidden rounded-[4px] border border-slate-300 bg-[#F4F7FB] text-slate-900 shadow-2xl dark:border-[#2C384D] dark:bg-[#0F141C] dark:text-slate-100">
        <div className="flex items-center justify-between border-b border-slate-300 px-4 py-2.5 dark:border-[#232D3E]">
          <div className="min-w-0">
            <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Capitular clip · partición por fronteras
            </div>
            <div className="truncate text-sm font-semibold">{asset.title}</div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1 text-slate-500 hover:bg-slate-200 hover:text-slate-900 dark:hover:bg-slate-800 dark:hover:text-white"
            aria-label="Cerrar"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 px-4 py-2 text-[11px] dark:border-[#232D3E]">
          <label className="flex items-center gap-1.5">
            <span className="text-slate-600 dark:text-slate-300">Divisiones</span>
            <select
              value={bounds.length - 1}
              onChange={(event) => changeDivisionCount(Number(event.target.value))}
              className="rounded border border-slate-300 bg-white px-1.5 py-0.5 font-mono dark:border-[#2C384D] dark:bg-[#131924]"
            >
              {Array.from({ length: MAX_DIVISIONS }, (_, i) => i + 1).map((count) => (
                <option key={count} value={count}>
                  {count}
                </option>
              ))}
            </select>
          </label>

          <label className="flex cursor-pointer items-center gap-1.5">
            <input
              type="checkbox"
              checked={snap}
              onChange={(event) => setSnap(event.target.checked)}
              className="accent-emerald-600"
            />
            <span className="text-slate-600 dark:text-slate-300">Imán a rejilla de {grid}s</span>
          </label>

          <button
            type="button"
            onClick={alignAll}
            className="rounded border border-slate-300 bg-white px-2 py-0.5 font-semibold hover:bg-slate-100 dark:border-[#2C384D] dark:bg-[#131924] dark:hover:bg-[#1A2230]"
            title="Lleva todas las fronteras internas a la rejilla de segmentos"
          >
            Alinear todo
          </button>

          <span className="ml-auto flex items-center gap-3 font-mono text-[10px] text-slate-500 dark:text-slate-400">
            <span>duración {duration.toFixed(3)}s</span>
            <span>rejilla {grid}s</span>
            <span className={offGridCount > 0 ? 'text-amber-600 dark:text-amber-400' : 'text-emerald-600 dark:text-emerald-400'}>
              {offGridCount > 0 ? `${offGridCount} fuera de rejilla` : 'todo en frontera'}
            </span>
          </span>
        </div>

        <div className="flex-1 overflow-y-auto px-4 py-3">
          {usageCount > 0 && (
            <div className="mb-3 flex items-start gap-2 rounded border border-amber-300 bg-amber-50 px-3 py-2 text-[11px] text-amber-800 dark:border-amber-700/60 dark:bg-amber-950/40 dark:text-amber-200">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>
                <strong>{usageCount}</strong> programa(s) usan este clip. Al guardar, sus duraciones se
                recalculan a partir de estas fronteras.
              </span>
            </div>
          )}

          <div className="mb-1 flex items-center justify-between text-[10px] font-mono text-slate-500 dark:text-slate-400">
            <span>0.000s</span>
            <span>arrastrá las fronteras · doble clic para el valor exacto</span>
            <span>{duration.toFixed(3)}s</span>
          </div>

          <div
            ref={barRef}
            className="relative mb-6 h-24 select-none overflow-hidden rounded border border-slate-300 bg-slate-100 dark:border-[#2C384D] dark:bg-[#0B0F16]"
          >
            {segments.map((segment, index) => (
              <div
                key={`${segment.id}-${index}`}
                className={`absolute top-0 h-full border-r border-slate-300/70 dark:border-[#232D3E] ${
                  index % 2 === 0 ? 'bg-sky-500/10' : 'bg-emerald-500/10'
                } ${selected === index || selected === index + 1 ? 'ring-1 ring-inset ring-blue-500/40' : ''}`}
                style={{ left: pct(bounds[index]), width: pct(bounds[index + 1] - bounds[index]) }}
              >
                <span className="pointer-events-none absolute left-1 top-1 max-w-full truncate px-1 text-[10px] font-semibold text-slate-700 dark:text-slate-200">
                  {segment.label}
                </span>
                <span className="pointer-events-none absolute bottom-1 left-1 font-mono text-[9px] text-slate-500 dark:text-slate-400">
                  {(bounds[index + 1] - bounds[index]).toFixed(2)}s
                </span>
              </div>
            ))}

            {bounds.map((value, index) => {
              const internal = index > 0 && index < bounds.length - 1;
              if (!internal) {
                return (
                  <div
                    key={`edge-${index}`}
                    className="pointer-events-none absolute top-0 h-full w-0.5 bg-slate-500"
                    style={{ left: pct(value) }}
                  />
                );
              }
              const aligned = isOnGrid(value, grid);
              const bakedHere = !aligned && isBaked(value);
              const color = selected === index
                ? 'bg-blue-500'
                : aligned
                  ? 'bg-emerald-500'
                  : bakedHere
                    ? 'bg-violet-500'
                    : 'bg-amber-500';
              return (
                <div
                  key={`boundary-${index}`}
                  className="absolute top-0 z-10 h-full w-3 -translate-x-1/2 cursor-col-resize touch-none"
                  style={{ left: pct(value) }}
                  onPointerDown={(event) => onHandlePointerDown(event, index)}
                  onPointerMove={onHandlePointerMove}
                  onPointerUp={onHandlePointerUp}
                  onDoubleClick={() => setSelected(index)}
                >
                  <div className={`mx-auto h-full w-0.5 ${color}`} />
                  <div
                    className={`absolute left-1/2 top-1/2 h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow dark:border-[#0B0F16] ${color}`}
                  />
                  <span className="absolute left-1/2 top-full mt-1 -translate-x-1/2 whitespace-nowrap rounded bg-slate-900/85 px-1 py-0.5 font-mono text-[9px] text-white">
                    {value.toFixed(3)}
                    {bakedHere && <span className="ml-1 text-violet-300">horneada</span>}
                    {!aligned && !bakedHere && (
                      <span className="ml-1 text-amber-300">+{gridDelta(value, grid).toFixed(2)}</span>
                    )}
                  </span>
                </div>
              );
            })}
          </div>

          <div className="mb-3 flex flex-wrap items-center gap-2 rounded border border-slate-300 bg-white px-2 py-1.5 text-[11px] dark:border-[#2C384D] dark:bg-[#131924]">
            <span className="font-semibold">Frontera seleccionada</span>
            <input
              type="number"
              step="0.001"
              min={0}
              max={duration}
              value={inputText}
              onChange={(event) => setInputText(event.target.value)}
              onBlur={commitInput}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  commitInput();
                }
              }}
              disabled={selected <= 0 || selected >= bounds.length - 1}
              className="w-28 rounded border border-slate-300 bg-white px-1.5 py-0.5 font-mono dark:border-[#2C384D] dark:bg-[#0B0F16]"
            />
            <button
              type="button"
              onClick={() => commitBoundary(selected, (bounds[selected] ?? 0) - 1 / fps)}
              disabled={selected <= 0 || selected >= bounds.length - 1}
              className="rounded border border-slate-300 px-1.5 py-0.5 font-mono hover:bg-slate-100 disabled:opacity-40 dark:border-[#2C384D] dark:hover:bg-[#1A2230]"
            >
              −1f
            </button>
            <button
              type="button"
              onClick={() => commitBoundary(selected, (bounds[selected] ?? 0) + 1 / fps)}
              disabled={selected <= 0 || selected >= bounds.length - 1}
              className="rounded border border-slate-300 px-1.5 py-0.5 font-mono hover:bg-slate-100 disabled:opacity-40 dark:border-[#2C384D] dark:hover:bg-[#1A2230]"
            >
              +1f
            </button>
            <button
              type="button"
              onClick={() => commitBoundary(selected, snapToGrid(bounds[selected] ?? 0, grid))}
              disabled={selected <= 0 || selected >= bounds.length - 1}
              className="rounded border border-slate-300 px-1.5 py-0.5 hover:bg-slate-100 disabled:opacity-40 dark:border-[#2C384D] dark:hover:bg-[#1A2230]"
            >
              llevar a {grid}s
            </button>
            <span className="ml-auto font-mono text-[10px] text-slate-500 dark:text-slate-400">
              1 frame = {(1 / fps).toFixed(3)}s · {fps}fps
            </span>
          </div>

          <div className="overflow-hidden rounded border border-slate-300 dark:border-[#2C384D]">
            <table className="w-full text-[11px]">
              <thead className="bg-slate-100 text-left text-[10px] uppercase tracking-wide text-slate-500 dark:bg-[#161D28] dark:text-slate-400">
                <tr>
                  <th className="px-2 py-1">#</th>
                  <th className="px-2 py-1">Etiqueta</th>
                  <th className="px-2 py-1">Entra</th>
                  <th className="px-2 py-1">Sale</th>
                  <th className="px-2 py-1">Dura</th>
                  <th className="px-2 py-1">Frontera</th>
                </tr>
              </thead>
              <tbody>
                {segments.map((segment, index) => {
                  const inAligned = index === 0 || isOnGrid(bounds[index], grid);
                  const outAligned = index + 1 === bounds.length - 1 || isOnGrid(bounds[index + 1], grid);
                  const offEdges = [
                    !inAligned ? bounds[index] : null,
                    !outAligned ? bounds[index + 1] : null,
                  ].filter((value): value is number => value !== null);
                  const allBaked = offEdges.length > 0 && offEdges.every((value) => isBaked(value));
                  return (
                    <tr
                      key={`${segment.id}-row-${index}`}
                      className={`cursor-pointer border-t border-slate-200 dark:border-[#232D3E] ${
                        selected === index + 1 ? 'bg-blue-50 dark:bg-blue-950/30' : ''
                      }`}
                      onClick={() => setSelected(index + 1)}
                    >
                      <td className="px-2 py-1 font-mono text-slate-500">{index + 1}</td>
                      <td className="px-2 py-1">
                        <input
                          value={segment.label}
                          onChange={(event) => {
                            const value = event.target.value;
                            setSegments((prev) =>
                              prev.map((item, i) => (i === index ? { ...item, label: value } : item))
                            );
                          }}
                          className="w-full rounded border border-transparent bg-transparent px-1 py-0.5 hover:border-slate-300 focus:border-blue-400 focus:outline-none dark:hover:border-[#2C384D]"
                        />
                      </td>
                      <td className="px-2 py-1 font-mono">{bounds[index].toFixed(3)}</td>
                      <td className="px-2 py-1 font-mono">{bounds[index + 1].toFixed(3)}</td>
                      <td className="px-2 py-1 font-mono">{(bounds[index + 1] - bounds[index]).toFixed(2)}s</td>
                      <td className="px-2 py-1">
                        <span className="inline-flex items-center gap-1">
                          {offEdges.length === 0 ? (
                            <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
                              <Check className="h-3 w-3" /> en rejilla
                            </span>
                          ) : allBaked ? (
                            <span className="inline-flex items-center gap-1 text-violet-600 dark:text-violet-400">
                              <Check className="h-3 w-3" /> horneada
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-amber-600 dark:text-amber-400">
                              <AlertTriangle className="h-3 w-3" />
                              {!inAligned ? `in +${gridDelta(bounds[index], grid).toFixed(2)}` : ''}
                              {!outAligned ? ` out +${gridDelta(bounds[index + 1], grid).toFixed(2)}` : ''}
                            </span>
                          )}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {issues.length > 0 && (
            <ul className="mt-2 space-y-1 text-[10px] text-amber-700 dark:text-amber-300">
              {[...issues]
                .sort(
                  (a, b) =>
                    ({ error: 0, warn: 1, info: 2 }[a.severity] ?? 3) -
                    ({ error: 0, warn: 1, info: 2 }[b.severity] ?? 3)
                )
                .slice(0, 6)
                .map((issue, index) => (
                  <li
                    key={`${issue.code}-${index}`}
                    className={
                      issue.severity === 'info' ? 'text-slate-500 dark:text-slate-400' : undefined
                    }
                  >
                    · {issue.message}
                  </li>
                ))}
            </ul>
          )}

          {error && (
            <div className="mt-2 rounded border border-red-300 bg-red-50 px-2 py-1 text-[11px] text-red-700 dark:border-red-800 dark:bg-red-950/40 dark:text-red-200">
              {error}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-slate-300 px-4 py-2.5 dark:border-[#232D3E]">
          <span className="text-[10px] text-slate-500 dark:text-slate-400">
            {segments.length} segmento(s) · {bounds.length - 2} frontera(s) interna(s)
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded border border-slate-300 px-3 py-1 text-[11px] font-semibold hover:bg-slate-100 dark:border-[#2C384D] dark:hover:bg-[#1A2230]"
            >
              Cancelar
            </button>
            <button
              type="button"
              onClick={handleSave}
              disabled={saving}
              className="inline-flex items-center gap-1.5 rounded bg-[#3B76D8] px-3 py-1 text-[11px] font-semibold text-white hover:bg-blue-600 disabled:opacity-60"
            >
              <Save className="h-3.5 w-3.5" />
              {saving ? 'Guardando…' : 'Guardar partición'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
