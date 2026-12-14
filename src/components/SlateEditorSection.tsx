import React, { useEffect, useMemo, useRef, useState } from 'react';
import Hls from 'hls.js';
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  Download,
  Image as ImageIcon,
  Loader2,
  MonitorPlay,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Star,
  Timer,
  Trash2,
  Type,
  Upload,
  X,
} from 'lucide-react';
import type {
  PlantaSlateBackground,
  PlantaSlateDraft,
  PlantaSlateElement,
  PlantaSlateSummary,
} from '../types/playout';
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

// Plantillas de fondo animado que el servidor genera con ffmpeg (ids compartidos
// con server/plantaSlates.ts). La miniatura es una aproximación CSS.
const BG_UI_TEMPLATES: Array<{ id: string; label: string; css: string }> = [
  { id: 'degradado', label: 'Degradado', css: 'linear-gradient(135deg,#0F172A,#1E3A8A)' },
  { id: 'aurora', label: 'Aurora', css: 'linear-gradient(120deg,#052E2B,#1E3A8A 55%,#0E7490)' },
  { id: 'pulso', label: 'Pulso', css: 'radial-gradient(circle at 35% 45%,#2F6FED,#0F172A 72%)' },
  { id: 'grano', label: 'Grano', css: 'repeating-linear-gradient(0deg,#0F172A,#0F172A 2px,#151C29 2px,#151C29 4px)' },
];

const CANVAS_W = 1280;
const CANVAS_H = 720;

const newId = () => `el-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

function makeElement(kind: 'text' | 'countdown', durationSec: number, index: number): PlantaSlateElement {
  return {
    id: newId(),
    kind,
    text: kind === 'text' ? 'TEXTO NUEVO' : 'vuelve en ',
    suffix: kind === 'countdown' ? 's' : undefined,
    font: 'Bebas Neue',
    sizePx: kind === 'text' ? 56 : 96,
    color: kind === 'text' ? '#FFFFFF' : '#2F6FED',
    xPct: 50,
    yPct: index === 0 ? 34 : 60,
    align: 'center',
    fromSec: kind === 'countdown' ? durationSec : undefined,
  };
}

const DEFAULT_DRAFT: PlantaSlateDraft = {
  name: 'Slate Tanda',
  durationSec: 180,
  background: { kind: 'color', color: '#0F172A' },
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
      align: 'center',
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
      align: 'center',
      fromSec: 180,
    },
  ],
};

function formatSec(total: number): string {
  const s = Math.max(0, Math.round(total));
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, '0')}`;
}

function elementLabel(el: PlantaSlateElement): string {
  if (el.kind === 'countdown') return `Cronómetro ${el.fromSec ?? 0}s → 0`;
  return el.text.length > 26 ? `${el.text.slice(0, 26)}…` : el.text || '(vacío)';
}

export default function SlateEditorSection({ onNotify }: { onNotify?: (msg: string) => void }) {
  const [draft, setDraft] = useState<PlantaSlateDraft>(DEFAULT_DRAFT);
  const [selectedId, setSelectedId] = useState<string | null>(DEFAULT_DRAFT.elements[0]?.id ?? null);
  const [slates, setSlates] = useState<PlantaSlateSummary[]>([]);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [previewSec, setPreviewSec] = useState(0);
  const [bgObjectUrl, setBgObjectUrl] = useState<string | null>(null);
  // null = modo edición; slug = modo player reproduciendo ese slate.
  const [playerSlug, setPlayerSlug] = useState<string | null>(null);
  // Slate legacy de la tanda (proveedores) y slate neutro del player oficial.
  const [tandaSlug, setTandaSlug] = useState<string | null>(null);
  const [playerSlateSlug, setPlayerSlateSlug] = useState<string | null>(null);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const hlsInputRef = useRef<HTMLInputElement | null>(null);
  const playerRef = useRef<HTMLVideoElement | null>(null);

  // Player HLS del slate generado (mismo origen: /api/planta/hls/<slug>).
  useEffect(() => {
    const video = playerRef.current;
    if (!playerSlug || !video) return;
    const src = `/api/planta/hls/${playerSlug}/index.m3u8`;
    if (Hls.isSupported()) {
      const hls = new Hls({ enableWorker: true });
      hls.loadSource(src);
      hls.attachMedia(video);
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        video.play().catch(() => {});
      });
      hls.on(Hls.Events.ERROR, (_evt, data) => {
        if (data.fatal) setError(data.details || 'Error reproduciendo el slate.');
      });
      return () => hls.destroy();
    }
    if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = src;
      video.play().catch(() => {});
    }
    return undefined;
  }, [playerSlug]);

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
    playoutApi
      .getPlantaConfig()
      .then((c) => {
        setTandaSlug(c.tandaSlateSlug);
        setPlayerSlateSlug(c.playerSlateSlug);
      })
      .catch(() => {});
  }, []);

  const chooseTandaSlate = async (slug: string | null) => {
    try {
      const c = await playoutApi.savePlantaConfig({ tandaSlateSlug: slug });
      setTandaSlug(c.tandaSlateSlug);
      setPlayerSlateSlug(c.playerSlateSlug);
      onNotify?.(slug ? `Slate de la tanda: ${slug}` : 'Tanda sin slate asignado');
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const choosePlayerSlate = async (slug: string | null) => {
    try {
      const c = await playoutApi.savePlantaConfig({ playerSlateSlug: slug });
      setTandaSlug(c.tandaSlateSlug);
      setPlayerSlateSlug(c.playerSlateSlug);
      onNotify?.(
        slug
          ? `Slate del player: ${slug} (sin contador grabado)`
          : 'Player sin slate propio: usa el de la tanda'
      );
    } catch (err) {
      setError((err as Error).message);
    }
  };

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

  useEffect(() => {
    return () => {
      if (bgObjectUrl) URL.revokeObjectURL(bgObjectUrl);
    };
  }, [bgObjectUrl]);

  const selected = draft.elements.find((e) => e.id === selectedId) ?? null;

  const updateSelected = (patch: Partial<PlantaSlateElement>) => {
    if (!selectedId) return;
    setDraft((d) => ({
      ...d,
      elements: d.elements.map((e) => (e.id === selectedId ? { ...e, ...patch } : e)),
    }));
  };

  const addElement = (kind: 'text' | 'countdown') => {
    const el = makeElement(kind, draft.durationSec, draft.elements.length);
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

  const setBackground = (background: PlantaSlateBackground) => {
    setDraft((d) => ({ ...d, background }));
  };

  const handleUpload = async (file: File | null | undefined) => {
    if (!file) return;
    setUploading(true);
    setError(null);
    try {
      const res = await playoutApi.uploadPlantaBackground(file);
      if (bgObjectUrl) URL.revokeObjectURL(bgObjectUrl);
      setBgObjectUrl(URL.createObjectURL(file));
      setBackground(res.kind === 'image' ? { kind: 'image', fileName: res.fileName } : { kind: 'video', fileName: res.fileName });
      onNotify?.(`Fondo subido: ${res.fileName}`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleImportHls = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setImporting(true);
    setError(null);
    try {
      const res = await playoutApi.uploadPlantaHls([...fileList]);
      onNotify?.(`HLS importado: ${res.slug} (${res.segmentCount} segmentos)`);
      await loadSlates();
      setPlayerSlug(res.slug);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setImporting(false);
      if (hlsInputRef.current) hlsInputRef.current.value = '';
    }
  };

  const exportDraft = () => {
    const blob = new Blob([JSON.stringify(draft, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${draft.name.replace(/[^a-z0-9]+/gi, '-').toLowerCase() || 'slate'}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  const generate = async () => {    setBusy(true);
    setError(null);
    try {
      const result = await playoutApi.renderPlantaSlate(draft);
      onNotify?.(`Slate generado: ${result.slug} (${result.segmentCount} segmentos)`);
      setPlayerSlug(result.slug);
      setPreviewSec(0);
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
  const cardCls =
    'rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-white dark:bg-[#131924] p-3 flex flex-col gap-2 min-h-0';

  const canvasBgStyle: React.CSSProperties = useMemo(() => {
    const bg = draft.background;
    if (bg.kind === 'color') return { backgroundColor: bg.color };
    if (bg.kind === 'template') {
      const t = BG_UI_TEMPLATES.find((x) => x.id === bg.templateId);
      return { backgroundImage: t?.css ?? undefined };
    }
    if (bgObjectUrl) {
      return bg.kind === 'image'
        ? { backgroundImage: `url(${bgObjectUrl})`, backgroundSize: 'cover', backgroundPosition: 'center' }
        : {};
    }
    return { backgroundColor: '#0F172A' };
  }, [draft.background, bgObjectUrl]);

  const tickStep = draft.durationSec <= 60 ? 10 : draft.durationSec <= 180 ? 30 : 60;
  const ticks: number[] = [];
  for (let s = 0; s <= draft.durationSec; s += tickStep) ticks.push(s);
  if (ticks[ticks.length - 1] !== draft.durationSec) ticks.push(draft.durationSec);

  const alignBtn = (align: 'left' | 'center' | 'right', Icon: typeof AlignLeft) => (
    <button
      type="button"
      onClick={() => updateSelected({ align })}
      className={`rounded-[3px] border px-1.5 py-1 ${
        selected?.align === align
          ? 'border-[#2F6FED] bg-[#2F6FED] text-white'
          : 'border-slate-400 dark:border-[#2C384D] text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-[#1F293A]'
      }`}
      title={`Alinear ${align === 'left' ? 'a la izquierda' : align === 'center' ? 'al centro' : 'a la derecha'}`}
    >
      <Icon className="h-3.5 w-3.5" />
    </button>
  );

  return (
    <div className="flex h-full min-h-0 flex-col gap-2 overflow-auto p-2.5">
      {/* Barra superior */}
      <div className="flex flex-wrap items-center gap-2 rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-white dark:bg-[#131924] px-3 py-2">
        <span className="text-[11px] font-semibold text-slate-800 dark:text-slate-200">Editor de Slates</span>
        <span className="text-slate-300 dark:text-slate-600">|</span>
        <span className="text-[10px] font-medium text-slate-500 dark:text-slate-400">
          Tanda = proveedores · Player = neutro, el contador lo dibuja el player
        </span>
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
            onChange={(e) => {
              const dur = Math.max(4, Math.min(900, Math.round(Number(e.target.value) || 4)));
              setDraft((d) => ({
                ...d,
                durationSec: dur,
                elements: d.elements.map((el) =>
                  el.kind === 'countdown' && (el.fromSec ?? d.durationSec) === d.durationSec
                    ? { ...el, fromSec: dur }
                    : el
                ),
              }));
              setPreviewSec((p) => Math.min(p, dur));
            }}
            className={`${fieldCls} w-20 font-mono tabular-nums`}
          />
          <span className="text-[10px] text-slate-500 dark:text-slate-400">seg</span>
        </label>
        <label className="flex items-center gap-1.5">
          <span className={labelCls}>Calidad</span>
          <select
            value={draft.renderPreset ?? 'equilibrado'}
            onChange={(e) =>
              setDraft((d) => ({
                ...d,
                renderPreset: e.target.value as PlantaSlateDraft['renderPreset'],
              }))
            }
            title="El render se hace una sola vez: más calidad = más CPU durante la creación"
            className={`${fieldCls} w-28`}
          >
            <option value="rapido">Rápido</option>
            <option value="equilibrado">Equilibrado</option>
            <option value="calidad">Calidad</option>
            <option value="maxima">Máxima</option>
          </select>
        </label>
        <button
          type="button"
          disabled={busy || uploading}
          onClick={() => void generate()}
          className="ml-auto inline-flex items-center gap-1.5 rounded-[3px] bg-[#2F6FED] px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
        >
          {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <MonitorPlay className="h-3.5 w-3.5" />}
          {busy ? 'Generando…' : 'Generar Slate'}
        </button>
        <button
          type="button"
          disabled={importing}
          onClick={() => hlsInputRef.current?.click()}
          title="Sube un HLS ya renderizado externamente (index.m3u8 + segmentos)"
          className="inline-flex items-center gap-1.5 rounded-[3px] border border-slate-400 dark:border-[#3A4354] px-3 py-1.5 text-[11px] font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#1F293A] disabled:opacity-50"
        >
          {importing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
          {importing ? 'Subiendo…' : 'Subir HLS externo'}
        </button>
      </div>

      {error && (
        <div className="flex items-start gap-2 rounded-[3px] border border-red-500/50 bg-red-500/10 px-3 py-2 text-[11px] text-red-700 dark:text-red-300">
          <span className="flex-1">{error}</span>
          <button type="button" onClick={() => setError(null)} className="shrink-0 opacity-70 hover:opacity-100">
            <X className="h-3 w-3" />
          </button>
        </div>
      )}

      <div className="grid gap-2 xl:grid-cols-[400px_1fr]">
        {/* Columna izquierda: texto/cronómetro y fondo */}
        <div className="flex flex-col gap-2">
          {/* Tarjeta 1: texto y cronómetro */}
          <div className={cardCls}>
            <div className="flex items-center gap-2">
              <span className={labelCls}>Texto y cronómetro</span>
              <div className="ml-auto flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => addElement('text')}
                  className="inline-flex items-center gap-1 rounded-[3px] border border-slate-400 dark:border-[#2C384D] px-1.5 py-0.5 text-[10px] font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#1F293A]"
                >
                  <Plus className="h-3 w-3" /> Texto
                </button>
                <button
                  type="button"
                  onClick={() => addElement('countdown')}
                  className="inline-flex items-center gap-1 rounded-[3px] border border-slate-400 dark:border-[#2C384D] px-1.5 py-0.5 text-[10px] font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#1F293A]"
                >
                  <Plus className="h-3 w-3" /> Cronómetro
                </button>
              </div>
            </div>

            <div className="max-h-32 space-y-1 overflow-auto">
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
                <div className="text-[11px] text-slate-500 dark:text-slate-400">
                  Sin capas: agrega un texto o cronómetro.
                </div>
              )}
            </div>

            {selected && (
              <div className="space-y-2 border-t border-slate-200 dark:border-[#232D3E] pt-2">
                <div className="flex items-center gap-2">
                  <span className={labelCls}>
                    {selected.kind === 'countdown' ? 'Cronómetro' : 'Texto'} seleccionado
                  </span>
                  <button
                    type="button"
                    onClick={() => removeElement(selected.id)}
                    className="ml-auto inline-flex items-center gap-1 rounded-[3px] border border-red-500/60 px-1.5 py-0.5 text-[10px] font-semibold text-red-600 dark:text-red-400 hover:bg-red-500/10"
                  >
                    <Trash2 className="h-3 w-3" /> Eliminar
                  </button>
                </div>

                {selected.kind === 'countdown' && (
                  <div className="space-y-1">
                    <div className="rounded-[3px] border border-slate-400 dark:border-[#2C384D] bg-[#080B10] px-2 py-1.5 font-mono text-[10px] text-emerald-400 overflow-x-auto whitespace-nowrap">
                      {`%{eif:max(0,${selected.fromSec ?? draft.durationSec}-t):d}`}
                    </div>
                    <label className="flex items-center gap-2">
                      <span className="text-[10px] text-slate-500 dark:text-slate-400">Cuenta desde</span>
                      <input
                        type="number"
                        min={0}
                        max={3600}
                        value={selected.fromSec ?? draft.durationSec}
                        onChange={(e) =>
                          updateSelected({ fromSec: Math.max(0, Math.min(3600, Math.round(Number(e.target.value) || 0))) })
                        }
                        className={`${fieldCls} w-20 font-mono tabular-nums`}
                      />
                      <span className="text-[10px] text-slate-500 dark:text-slate-400">s → 0</span>
                    </label>
                  </div>
                )}

                <div className="grid grid-cols-2 gap-2">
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
                </div>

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

                <div className="flex items-center gap-2">
                  <span className="text-[10px] text-slate-500 dark:text-slate-400">Alineación</span>
                  {alignBtn('left', AlignLeft)}
                  {alignBtn('center', AlignCenter)}
                  {alignBtn('right', AlignRight)}
                  <span className="ml-2 text-[10px] text-slate-500 dark:text-slate-400">Color</span>
                  <input
                    type="color"
                    value={selected.color}
                    onChange={(e) => updateSelected({ color: e.target.value })}
                    className="h-7 w-9 cursor-pointer rounded-[3px] border border-slate-400 dark:border-[#2C384D] bg-transparent"
                  />
                </div>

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
              </div>
            )}
          </div>

          {/* Tarjeta 2: fondo */}
          <div className={cardCls}>
            <span className={labelCls}>Fondo</span>
            <div className="flex items-center gap-2">
              <span className="text-[10px] text-slate-500 dark:text-slate-400">Color</span>
              <input
                type="color"
                value={draft.background.kind === 'color' ? draft.background.color : '#0F172A'}
                onChange={(e) => setBackground({ kind: 'color', color: e.target.value })}
                className="h-7 w-10 cursor-pointer rounded-[3px] border border-slate-400 dark:border-[#2C384D] bg-transparent"
              />
              <span className="ml-2 text-[10px] text-slate-500 dark:text-slate-400">Plantillas animadas</span>
            </div>
            <div className="grid grid-cols-4 gap-1.5">
              {BG_UI_TEMPLATES.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setBackground({ kind: 'template', templateId: t.id })}
                  className={`group overflow-hidden rounded-[3px] border text-left ${
                    draft.background.kind === 'template' && draft.background.templateId === t.id
                      ? 'border-[#2F6FED] ring-1 ring-[#2F6FED]'
                      : 'border-slate-300 dark:border-[#232D3E] hover:border-[#2F6FED]/60'
                  }`}
                  title={`Usar plantilla ${t.label}`}
                >
                  <div className="h-10 w-full" style={{ background: t.css }} />
                  <div className="px-1 py-0.5 text-[10px] font-semibold text-slate-700 dark:text-slate-300">
                    {t.label}
                  </div>
                </button>
              ))}
            </div>
            <div className="flex items-center gap-2">
              <input
                ref={fileInputRef}
                type="file"
                accept="video/mp4,video/webm,video/quicktime,image/png,image/jpeg"
                className="hidden"
                onChange={(e) => void handleUpload(e.target.files?.[0])}
              />
              <button
                type="button"
                disabled={uploading}
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-1 rounded-[3px] border border-slate-400 dark:border-[#2C384D] px-2 py-1 text-[10px] font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#1F293A] disabled:opacity-50"
              >
                {uploading ? <Loader2 className="h-3 w-3 animate-spin" /> : <Upload className="h-3 w-3" />}
                {uploading ? 'Subiendo…' : 'Subir imagen o vídeo'}
              </button>
              {(draft.background.kind === 'image' || draft.background.kind === 'video') && (
                <span className="truncate font-mono text-[10px] text-slate-500 dark:text-slate-400">
                  {draft.background.kind === 'image' ? 'IMG' : 'VID'} · {draft.background.fileName}
                </span>
              )}
            </div>
          </div>
        </div>

        {/* Tarjeta 3: mesa de trabajo (superior derecha) */}
        <div className={cardCls}>
          <div className="flex items-center justify-between gap-2">
            <span className={labelCls}>Mesa de trabajo · {CANVAS_W}×{CANVAS_H} · arrastra para mover</span>
            <div className="flex items-center gap-1">
              <span className="mr-2 font-mono text-[10px] text-slate-500 dark:text-slate-400">
                {draft.elements.length} elementos · {draft.durationSec}s
              </span>
              <button
                type="button"
                onClick={() => setPlayerSlug(null)}
                className={`inline-flex items-center gap-1 rounded-[3px] border px-2 py-0.5 text-[10px] font-semibold ${
                  playerSlug === null
                    ? 'border-[#2F6FED] bg-[#2F6FED] text-white'
                    : 'border-slate-400 dark:border-[#2C384D] text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#1F293A]'
                }`}
              >
                <Pencil className="h-3 w-3" /> Editar
              </button>
              <button
                type="button"
                disabled={!playerSlug && slates.length === 0}
                onClick={() => setPlayerSlug((prev) => prev ?? slates[0]?.slug ?? null)}
                className={`inline-flex items-center gap-1 rounded-[3px] border px-2 py-0.5 text-[10px] font-semibold disabled:opacity-50 ${
                  playerSlug !== null
                    ? 'border-[#2F6FED] bg-[#2F6FED] text-white'
                    : 'border-slate-400 dark:border-[#2C384D] text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#1F293A]'
                }`}
              >
                <Play className="h-3 w-3" /> Player
              </button>
            </div>
          </div>
          <div
            ref={canvasRef}
            className="relative aspect-video w-full overflow-hidden rounded-[3px] border border-slate-400 dark:border-[#2C384D] select-none"
            style={{ ...canvasBgStyle, containerType: 'inline-size' }}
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
            {playerSlug && (
              <video
                ref={playerRef}
                controls
                autoPlay
                playsInline
                className="absolute inset-0 z-10 h-full w-full bg-black"
              />
            )}
            {draft.background.kind === 'video' && bgObjectUrl && (
              <video
                src={bgObjectUrl}
                className="absolute inset-0 h-full w-full object-cover"
                muted
                loop
                autoPlay
                playsInline
              />
            )}
            {draft.elements.map((el) => {
              const anchor =
                el.align === 'left'
                  ? 'translate(0, -50%)'
                  : el.align === 'right'
                    ? 'translate(-100%, -50%)'
                    : 'translate(-50%, -50%)';
              const shown =
                el.kind === 'countdown'
                  ? `${el.text}${Math.max(0, Math.round((el.fromSec ?? draft.durationSec) - previewSec))}${el.suffix ?? ''}`
                  : el.text || ' ';
              return (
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
                    transform: anchor,
                    color: el.color,
                    fontFamily: `'${el.font}', sans-serif`,
                    fontSize: `${(el.sizePx / CANVAS_W) * 100}cqw`,
                    lineHeight: 1,
                    textShadow: '0 2px 12px rgba(0,0,0,0.35)',
                  }}
                >
                  {shown}
                </div>
              );
            })}
          </div>
          <div className="flex flex-wrap items-center gap-2 text-[10px] text-slate-500 dark:text-slate-400">
            <span>Arrastra los elementos en el lienzo; el cronómetro se previsualiza en la posición de la timeline.</span>
          </div>
        </div>
      </div>

      {/* Timeline de duración */}
      <div className="rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-white dark:bg-[#131924] p-3">
        <div className="mb-1 flex items-center gap-2">
          <span className={labelCls}>Timeline</span>
          <span className="font-mono text-[10px] text-slate-500 dark:text-slate-400">
            {formatSec(previewSec)} / {formatSec(draft.durationSec)}
          </span>
          <input
            type="range"
            min={0}
            max={draft.durationSec}
            step={1}
            value={previewSec}
            onChange={(e) => setPreviewSec(Number(e.target.value))}
            className="ml-auto w-1/2 accent-[#2F6FED]"
          />
        </div>
        <div className="relative h-10 w-full rounded-[3px] border border-slate-400 dark:border-[#2C384D] bg-slate-100 dark:bg-[#080B10]">
          {draft.elements.map((el, i) => {
            const at = el.kind === 'countdown' ? (el.fromSec ?? draft.durationSec) : 0;
            const left = Math.max(0, Math.min(100, (at / Math.max(1, draft.durationSec)) * 100));
            return (
              <div
                key={el.id}
                className="absolute top-1 -translate-x-1/2 rounded-[2px] px-1 py-0.5 text-[9px] font-bold text-white"
                style={{ left: `${left}%`, marginTop: `${(i % 3) * 12}px`, backgroundColor: el.color }}
                title={`${elementLabel(el)} (t=${at}s)`}
              >
                {el.kind === 'countdown' ? `⏱ ${at}s` : el.text.slice(0, 8) || 'T'}
              </div>
            );
          })}
          {/* playhead */}
          <div
            className="absolute top-0 bottom-0 w-px bg-[#2F6FED]"
            style={{ left: `${(previewSec / Math.max(1, draft.durationSec)) * 100}%` }}
          />
          <div className="absolute inset-x-0 bottom-0 flex justify-between px-1 font-mono text-[9px] text-slate-500 dark:text-slate-500">
            {ticks.map((s) => (
              <span key={s}>{formatSec(s)}</span>
            ))}
          </div>
        </div>
      </div>

      {/* Slates generados */}
      <div className="rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-white dark:bg-[#131924] p-3">
        <div className="mb-1.5 flex flex-wrap items-center gap-2">
          <span className={labelCls}>Slates en planta/cont ({slates.length})</span>
          <div className="ml-auto flex items-center gap-1">
            <input
              ref={hlsInputRef}
              type="file"
              multiple
              accept=".m3u8,.ts,.json"
              className="hidden"
              onChange={(e) => void handleImportHls(e.target.files)}
            />
            <button
              type="button"
              disabled={importing}
              onClick={() => hlsInputRef.current?.click()}
              className="inline-flex items-center gap-1 rounded-[3px] border border-slate-400 dark:border-[#2C384D] px-2 py-0.5 text-[10px] font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#1F293A] disabled:opacity-50"
            >
              {importing ? <Loader2 className="h-3 w-3 animate-spin" /> : <Upload className="h-3 w-3" />} Importar HLS
            </button>
            <button
              type="button"
              onClick={exportDraft}
              className="inline-flex items-center gap-1 rounded-[3px] border border-slate-400 dark:border-[#2C384D] px-2 py-0.5 text-[10px] font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#1F293A]"
            >
              <Download className="h-3 w-3" /> Exportar diseño
            </button>
            <button
              type="button"
              onClick={() => void loadSlates()}
              className="inline-flex items-center gap-1 rounded-[3px] border border-slate-400 dark:border-[#2C384D] px-2 py-0.5 text-[10px] font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#1F293A]"
            >
              <RefreshCw className="h-3 w-3" /> Actualizar
            </button>
          </div>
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
              <div className="mt-1 flex flex-wrap items-center gap-1">
                <button
                  type="button"
                  disabled={s.segmentCount === 0}
                  onClick={() => setPlayerSlug(s.slug)}
                  className="inline-flex items-center gap-1 rounded-[3px] border border-slate-400 dark:border-[#2C384D] px-1.5 py-0.5 text-[10px] font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#1F293A] disabled:opacity-40"
                >
                  <Play className="h-3 w-3" /> {s.segmentCount === 0 ? 'Sin render' : 'Ver'}
                </button>
                <button
                  type="button"
                  onClick={() => void chooseTandaSlate(tandaSlug === s.slug ? null : s.slug)}
                  className={`inline-flex items-center gap-1 rounded-[3px] border px-1.5 py-0.5 text-[10px] font-semibold ${
                    tandaSlug === s.slug
                      ? 'border-amber-500 bg-amber-500 text-slate-950'
                      : 'border-slate-400 dark:border-[#2C384D] text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#1F293A]'
                  }`}
                >
                  <Star className="h-3 w-3" /> {tandaSlug === s.slug ? 'En la tanda' : 'Usar en la tanda'}
                </button>
                <button
                  type="button"
                  disabled={s.segmentCount === 0}
                  onClick={() => void choosePlayerSlate(playerSlateSlug === s.slug ? null : s.slug)}
                  title="Slate neutro del player oficial; el contador lo dibuja el player"
                  className={`inline-flex items-center gap-1 rounded-[3px] border px-1.5 py-0.5 text-[10px] font-semibold disabled:opacity-40 ${
                    playerSlateSlug === s.slug
                      ? 'border-emerald-500 bg-emerald-500 text-emerald-950'
                      : 'border-slate-400 dark:border-[#2C384D] text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-[#1F293A]'
                  }`}
                >
                  <Star className="h-3 w-3" /> {playerSlateSlug === s.slug ? 'En el player' : 'Usar en el player'}
                </button>
              </div>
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
