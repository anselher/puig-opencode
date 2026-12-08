import React, { useEffect, useRef, useState } from 'react';
import { Loader2, MonitorPlay, Plus, RefreshCw, Timer, Trash2, Type } from 'lucide-react';
import type { PlantaSlateDraft, PlantaSlateElement, PlantaSlateSummary } from '../types/playout';
import { playoutApi } from '../api/playoutClient';

// Fuentes de Google disponibles para los slates (se cargan en el navegador para
// la vista previa y el servidor descarga el .ttf para renderizar con ffmpeg).
const GOOGLE_FONTS = [
  'Inter',
  'Montserrat',
  'Poppins',
  'Bebas Neue',
  'Oswald',
  'Anton',
  'Raleway',
  'Lora',
  'Playfair Display',
  'Roboto',
];

const CANVAS_W = 1280;
const CANVAS_H = 720;

const newId = () => `el-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

function makeElement(kind: 'text' | 'countdown', index: number): PlantaSlateElement {
  return {
    id: newId(),
    kind,
    text: kind === 'text' ? 'TEXTO NUEVO' : 'vuelve en ',
    suffix: kind === 'countdown' ? 's' : undefined,
    font: 'Bebas Neue',
    sizePx: kind === 'text' ? 56 : 72,
    color: '#FFFFFF',
    xPct: 50,
    yPct: index === 0 ? 34 : 58,
  };
}

const DEFAULT_DRAFT: PlantaSlateDraft = {
  name: 'Slate Tanda',
  durationSec: 180,
  background: '#0F172A',
  elements: [
    {
      id: 'el-title',
      kind: 'text',
      text: 'TANDA PUBLICITARIA',
      font: 'Bebas Neue',
      sizePx: 56,
      color: '#FFFFFF',
      xPct: 50,
      yPct: 34,
    },
    {
      id: 'el-count',
      kind: 'countdown',
      text: 'vuelve en ',
      suffix: 's',
      font: 'Bebas Neue',
      sizePx: 96,
      color: '#2F6FED',
      xPct: 50,
      yPct: 60,
    },
  ],
};

function elementLabel(el: PlantaSlateElement): string {
  if (el.kind === 'countdown') return `Cronómetro: ${el.text}…${el.suffix ?? ''}`;
  return el.text.length > 28 ? `${el.text.slice(0, 28)}…` : el.text;
}

export default function SlateEditorSection({ onNotify }: { onNotify?: (msg: string) => void }) {
  const [draft, setDraft] = useState<PlantaSlateDraft>(DEFAULT_DRAFT);
  const [selectedId, setSelectedId] = useState<string | null>(DEFAULT_DRAFT.elements[0]?.id ?? null);
  const [slates, setSlates] = useState<PlantaSlateSummary[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<string | null>(null);

  const loadSlates = async () => {
    try {
      const res = await playoutApi.listPlantaSlates();
      setSlates(res.slates);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  useEffect(() => {
    void loadSlates();
  }, []);

  // Vista previa con las mismas fuentes de Google que se usarán al renderizar.
  const fontKey = draft.elements.map((e) => e.font).join('|');
  useEffect(() => {
    const families = [...new Set(draft.elements.map((e) => e.font))]
      .map((f) => `family=${f.replace(/ /g, '+')}`)
      .join('&');
    let link = document.getElementById('slate-google-fonts') as HTMLLinkElement | null;
    if (!link) {
      link = document.createElement('link');
      link.id = 'slate-google-fonts';
      link.rel = 'stylesheet';
      document.head.appendChild(link);
    }
    link.href = `https://fonts.googleapis.com/css2?${families}&display=swap`;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fontKey]);

  const selected = draft.elements.find((e) => e.id === selectedId) ?? null;

  const updateSelected = (patch: Partial<PlantaSlateElement>) => {
    if (!selectedId) return;
    setDraft((d) => ({
      ...d,
      elements: d.elements.map((e) => (e.id === selectedId ? { ...e, ...patch } : e)),
    }));
  };

  const addElement = (kind: 'text' | 'countdown') => {
    const el = makeElement(kind, draft.elements.length);
    setDraft((d) => ({ ...d, elements: [...d.elements, el] }));
    setSelectedId(el.id);
  };

  const removeElement = (id: string) => {
    setDraft((d) => ({ ...d, elements: d.elements.filter((e) => e.id !== id) }));
    if (selectedId === id) setSelectedId(null);
  };

  const moveElement = (id: string, clientX: number, clientY: number) => {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect) return;
    const xPct = Math.max(0, Math.min(100, ((clientX - rect.left) / rect.width) * 100));
    const yPct = Math.max(0, Math.min(100, ((clientY - rect.top) / rect.height) * 100));
    setDraft((d) => ({
      ...d,
      elements: d.elements.map((e) =>
        e.id === id ? { ...e, xPct: Math.round(xPct * 10) / 10, yPct: Math.round(yPct * 10) / 10 } : e
      ),
    }));
  };

  const generate = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await playoutApi.renderPlantaSlate(draft);
      onNotify?.(`Slate generado: ${result.slug} (${result.segmentCount} segmentos)`);
      await loadSlates();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const fieldCls =
    'rounded-[3px] border border-slate-400 dark:border-[#2C384D] bg-white dark:bg-[#0B0F16] px-2 py-1 text-[11px] text-slate-900 dark:text-slate-100';
  const labelCls = 'text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400';

  return (
    <div className="flex h-full min-h-0 flex-col gap-2 overflow-auto p-2.5">
      {/* Barra superior */}
      <div className="flex flex-wrap items-center gap-2 rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-white dark:bg-[#131924] px-3 py-2">
        <span className="text-[11px] font-semibold text-slate-800 dark:text-slate-200">Editor de Slates</span>
        <span className="text-slate-300 dark:text-slate-600">|</span>
        <input
          type="text"
          value={draft.name}
          onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
          placeholder="Nombre del slate"
          className={`${fieldCls} w-44`}
        />
        <label className="flex items-center gap-1.5">
          <span className={labelCls}>Duración</span>
          <input
            type="number"
            min={4}
            max={900}
            step={4}
            value={draft.durationSec}
            onChange={(e) =>
              setDraft((d) => ({ ...d, durationSec: Math.max(4, Math.min(900, Math.round(Number(e.target.value) || 4))) }))
            }
            className={`${fieldCls} w-20 font-mono tabular-nums`}
          />
          <span className="text-[10px] text-slate-500 dark:text-slate-400">seg</span>
        </label>
        <label className="flex items-center gap-1.5">
          <span className={labelCls}>Fondo</span>
          <input
            type="color"
            value={draft.background}
            onChange={(e) => setDraft((d) => ({ ...d, background: e.target.value }))}
            className="h-7 w-10 cursor-pointer rounded-[3px] border border-slate-400 dark:border-[#2C384D] bg-transparent"
          />
        </label>
        <div className="ml-auto flex items-center gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => void generate()}
            className="inline-flex items-center gap-1.5 rounded-[3px] bg-[#2F6FED] px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
          >
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <MonitorPlay className="h-3.5 w-3.5" />}
            {busy ? 'Generando…' : 'Generar Slate'}
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-[3px] border border-red-500/50 bg-red-500/10 px-3 py-2 text-[11px] text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-2 xl:grid-cols-[1fr_320px]">
        {/* Mesa de trabajo */}
        <div className="flex min-h-0 flex-col gap-2 rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-white dark:bg-[#131924] p-3">
          <div className="flex items-center justify-between">
            <span className={labelCls}>Mesa de trabajo · {CANVAS_W}×{CANVAS_H} · arrastra para mover</span>
            <span className="font-mono text-[10px] text-slate-500 dark:text-slate-400">
              {draft.elements.length} elementos · {draft.durationSec}s
            </span>
          </div>
          <div
            ref={canvasRef}
            className="relative aspect-video w-full overflow-hidden rounded-[3px] border border-slate-400 dark:border-[#2C384D] select-none"
            style={{ backgroundColor: draft.background, containerType: 'inline-size' }}
            onPointerMove={(e) => {
              if (dragRef.current) moveElement(dragRef.current, e.clientX, e.clientY);
            }}
            onPointerUp={() => {
              dragRef.current = null;
            }}
            onPointerLeave={() => {
              dragRef.current = null;
            }}
          >
            {draft.elements.map((el) => (
              <div
                key={el.id}
                onPointerDown={(e) => {
                  e.preventDefault();
                  setSelectedId(el.id);
                  dragRef.current = el.id;
                  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
                }}
                className={`absolute cursor-move whitespace-nowrap px-1 ${
                  selectedId === el.id ? 'outline outline-1 outline-offset-2 outline-[#2F6FED]' : ''
                }`}
                style={{
                  left: `${el.xPct}%`,
                  top: `${el.yPct}%`,
                  transform: 'translate(-50%, -50%)',
                  color: el.color,
                  fontFamily: `'${el.font}', sans-serif`,
                  fontSize: `${(el.sizePx / CANVAS_W) * 100}cqw`,
                  lineHeight: 1,
                  textShadow: '0 2px 12px rgba(0,0,0,0.35)',
                }}
              >
                {el.kind === 'countdown' ? `${el.text}${draft.durationSec}${el.suffix ?? ''}` : el.text || ' '}
              </div>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => addElement('text')}
              className="inline-flex items-center gap-1 rounded-[3px] border border-slate-400 dark:border-[#2C384D] bg-white dark:bg-[#161D29] px-2 py-1 text-[11px] font-semibold text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-[#1F293A]"
            >
              <Plus className="h-3 w-3" /> Texto
            </button>
            <button
              type="button"
              onClick={() => addElement('countdown')}
              className="inline-flex items-center gap-1 rounded-[3px] border border-slate-400 dark:border-[#2C384D] bg-white dark:bg-[#161D29] px-2 py-1 text-[11px] font-semibold text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-[#1F293A]"
            >
              <Plus className="h-3 w-3" /> Cronómetro
            </button>
          </div>
        </div>

        {/* Panel de capas + propiedades */}
        <div className="flex min-h-0 flex-col gap-2 rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-white dark:bg-[#131924] p-3">
          <div className={labelCls}>Capas</div>
          <div className="max-h-40 space-y-1 overflow-auto">
            {draft.elements.map((el) => (
              <div
                key={el.id}
                onClick={() => setSelectedId(el.id)}
                className={`flex cursor-pointer items-center gap-1.5 rounded-[3px] border px-2 py-1 text-[11px] ${
                  selectedId === el.id
                    ? 'border-[#2F6FED] bg-[#2F6FED]/10 text-slate-900 dark:text-white'
                    : 'border-slate-300 dark:border-[#232D3E] text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-[#171F2C]'
                }`}
              >
                {el.kind === 'countdown' ? <Timer className="h-3 w-3 shrink-0" /> : <Type className="h-3 w-3 shrink-0" />}
                <span className="truncate">{elementLabel(el)}</span>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    removeElement(el.id);
                  }}
                  className="ml-auto rounded p-0.5 text-slate-400 hover:bg-red-500/20 hover:text-red-500"
                  title="Eliminar capa"
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </div>
            ))}
            {draft.elements.length === 0 && (
              <div className="text-[11px] text-slate-500 dark:text-slate-400">Sin capas: agrega un texto o cronómetro.</div>
            )}
          </div>

          {selected && (
            <div className="space-y-2 border-t border-slate-200 dark:border-[#232D3E] pt-2">
              <div className={labelCls}>{selected.kind === 'countdown' ? 'Cronómetro' : 'Texto'}</div>
              <label className="block space-y-0.5">
                <span className="text-[10px] text-slate-500 dark:text-slate-400">
                  {selected.kind === 'countdown' ? 'Prefijo' : 'Texto'}
                </span>
                <input
                  type="text"
                  value={selected.text}
                  onChange={(e) => updateSelected({ text: e.target.value })}
                  className={`${fieldCls} w-full`}
                />
              </label>
              {selected.kind === 'countdown' && (
                <label className="block space-y-0.5">
                  <span className="text-[10px] text-slate-500 dark:text-slate-400">Sufijo</span>
                  <input
                    type="text"
                    value={selected.suffix ?? ''}
                    onChange={(e) => updateSelected({ suffix: e.target.value })}
                    className={`${fieldCls} w-full`}
                  />
                </label>
              )}
              <label className="block space-y-0.5">
                <span className="text-[10px] text-slate-500 dark:text-slate-400">Fuente (Google Fonts)</span>
                <select
                  value={selected.font}
                  onChange={(e) => updateSelected({ font: e.target.value })}
                  className={`${fieldCls} w-full`}
                >
                  {GOOGLE_FONTS.map((f) => (
                    <option key={f} value={f}>
                      {f}
                    </option>
                  ))}
                </select>
              </label>
              <div className="grid grid-cols-3 gap-2">
                <label className="space-y-0.5">
                  <span className="text-[10px] text-slate-500 dark:text-slate-400">Tamaño</span>
                  <input
                    type="number"
                    min={8}
                    max={220}
                    value={selected.sizePx}
                    onChange={(e) => updateSelected({ sizePx: Math.max(8, Math.min(220, Number(e.target.value) || 8)) })}
                    className={`${fieldCls} w-full font-mono tabular-nums`}
                  />
                </label>
                <label className="space-y-0.5">
                  <span className="text-[10px] text-slate-500 dark:text-slate-400">X %</span>
                  <input
                    type="number"
                    min={0}
                    max={100}
                    value={selected.xPct}
                    onChange={(e) => updateSelected({ xPct: Math.max(0, Math.min(100, Number(e.target.value) || 0)) })}
                    className={`${fieldCls} w-full font-mono tabular-nums`}
                  />
                </label>
                <label className="space-y-0.5">
                  <span className="text-[10px] text-slate-500 dark:text-slate-400">Y %</span>
                  <input
                    type="number"
                    min={0}
                    max={100}
                    value={selected.yPct}
                    onChange={(e) => updateSelected({ yPct: Math.max(0, Math.min(100, Number(e.target.value) || 0)) })}
                    className={`${fieldCls} w-full font-mono tabular-nums`}
                  />
                </label>
              </div>
              <label className="flex items-center gap-2">
                <span className="text-[10px] text-slate-500 dark:text-slate-400">Color</span>
                <input
                  type="color"
                  value={selected.color}
                  onChange={(e) => updateSelected({ color: e.target.value })}
                  className="h-7 w-10 cursor-pointer rounded-[3px] border border-slate-400 dark:border-[#2C384D] bg-transparent"
                />
              </label>
            </div>
          )}
        </div>
      </div>

      {/* Slates generados */}
      <div className="rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-white dark:bg-[#131924] p-3">
        <div className="mb-1.5 flex items-center gap-2">
          <span className={labelCls}>Slates en planta/cont ({slates.length})</span>
          <button
            type="button"
            onClick={() => void loadSlates()}
            className="ml-auto inline-flex items-center gap-1 rounded-[3px] border border-slate-400 dark:border-[#2C384D] px-2 py-0.5 text-[10px] font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#1F293A]"
          >
            <RefreshCw className="h-3 w-3" /> Actualizar
          </button>
        </div>
        <div className="grid grid-cols-1 gap-1 md:grid-cols-2 xl:grid-cols-3">
          {slates.map((s) => (
            <div
              key={s.slug}
              className="rounded-[3px] border border-slate-300 dark:border-[#232D3E] px-2 py-1.5 text-[11px] text-slate-700 dark:text-slate-300"
            >
              <div className="font-semibold text-slate-900 dark:text-slate-100">{s.name}</div>
              <div className="font-mono text-[10px] text-slate-500 dark:text-slate-400">
                {s.slug} · {s.durationSec}s · {s.segmentCount} segs
              </div>
              <div className="truncate font-mono text-[10px] text-slate-400 dark:text-slate-500">{s.playlistUrl}</div>
            </div>
          ))}
          {slates.length === 0 && (
            <div className="text-[11px] text-slate-500 dark:text-slate-400">Todavía no hay slates generados.</div>
          )}
        </div>
      </div>
    </div>
  );
}
