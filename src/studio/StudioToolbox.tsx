import React, { useMemo, useState } from 'react';
import {
  Clapperboard,
  Film,
  Layers,
  Magnet,
  MousePointer2,
  Plus,
  RotateCcw,
  Scissors,
  Search,
  Tv,
} from 'lucide-react';
import type { AdPod, LabWorkspaceState, MediaAsset } from '../types/playout';
import type { StudioDocKind, StudioDocTab } from './studioModel';
import { clipKey, programKey } from './studioModel';
import { BroadcastThumbnail } from '../components/BroadcastThumbnail';
import { formatDuration, formatSecCompact } from '../utils/formatters';

type ToolboxTab = 'tools' | 'media' | 'pods' | 'docs';

interface StudioToolboxProps {
  state: LabWorkspaceState;
  docs: StudioDocTab[];
  activeKey: string | null;
  activeKind: StudioDocKind | null;
  tool: 'select' | 'trim';
  snap: boolean;
  onToolChange: (tool: 'select' | 'trim') => void;
  onSnapToggle: () => void;
  onOpenProgram: (programId: string) => void;
  onOpenClip: (assetId: string) => void;
  onAddAsset: (asset: MediaAsset) => void;
  onAddPod: (pod: AdPod) => void;
  onResetClipCuts: () => void;
}

export const StudioToolbox: React.FC<StudioToolboxProps> = ({
  state,
  docs,
  activeKey,
  activeKind,
  tool,
  snap,
  onToolChange,
  onSnapToggle,
  onOpenProgram,
  onOpenClip,
  onAddAsset,
  onAddPod,
  onResetClipCuts,
}) => {
  const [tab, setTab] = useState<ToolboxTab>('tools');
  const [query, setQuery] = useState('');

  const orderedPrograms = useMemo(
    () => [...state.programs].sort((a, b) => a.title.localeCompare(b.title)),
    [state.programs]
  );
  const clipAssets = useMemo(() => {
    return [...state.sources]
      .filter((asset) => {
        const cue = state.cues[asset.id];
        return (
          asset.durationSec > 0 &&
          (asset.kind === 'program' ||
            asset.kind === 'long_vod' ||
            (cue?.segments?.length ?? 0) > 0 ||
            (cue?.nodes?.length ?? 0) > 0 ||
            (cue?.boundaries?.length ?? 0) > 2)
        );
      })
      .sort((a, b) => a.title.localeCompare(b.title));
  }, [state.sources, state.cues]);
  const mediaAssets = useMemo(() => {
    const q = query.trim().toLowerCase();
    return [...state.sources]
      .filter((asset) => {
        if (!q) return true;
        return `${asset.title} ${asset.slug} ${asset.kind}`.toLowerCase().includes(q);
      })
      .sort((a, b) => a.title.localeCompare(b.title));
  }, [state.sources, query]);
  const docsFiltered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const match = (title: string, extra?: string) =>
      !q || `${title} ${extra ?? ''}`.toLowerCase().includes(q);
    return {
      programs: orderedPrograms.filter((p) => match(p.title, p.id)),
      clips: clipAssets.filter((a) => match(a.title, `${a.slug} ${a.id}`)),
    };
  }, [orderedPrograms, clipAssets, query]);

  const tabButton = (id: ToolboxTab, label: string) => (
    <button
      key={id}
      type="button"
      onClick={() => setTab(id)}
      className={`rounded-[2px] px-2 py-0.5 text-[10px] font-semibold ${
        tab === id
          ? 'bg-[#2F6FED] text-white'
          : 'text-slate-600 hover:bg-slate-200 dark:text-slate-300 dark:hover:bg-[#1B2433]'
      }`}
    >
      {label}
    </button>
  );

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-white dark:bg-[#131820] text-slate-900 dark:text-slate-100">
      <div className="shrink-0 border-b border-slate-300 dark:border-[#232D3E] bg-[#DFE5EE] dark:bg-[#161D28] px-2 py-1">
        <div className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider">
          <Clapperboard className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
          Caja de herramientas
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-1">
          {tabButton('tools', 'Herramientas')}
          {tabButton('media', 'Medios')}
          {tabButton('pods', 'Tandas')}
          {tabButton('docs', 'Documentos')}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-2 text-[11px]">
        {tab === 'tools' && (
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-1.5">
              <button
                type="button"
                onClick={() => onToolChange('select')}
                className={`flex items-center gap-1.5 rounded border px-2 py-1.5 text-left text-[10px] font-semibold ${
                  tool === 'select'
                    ? 'border-[#2F6FED] bg-[#2F6FED]/15 text-blue-700 dark:text-blue-200'
                    : 'border-slate-300 dark:border-[#2C384D] text-slate-600 dark:text-slate-300'
                }`}
              >
                <MousePointer2 className="h-3.5 w-3.5" /> Seleccionar
              </button>
              <button
                type="button"
                onClick={() => onToolChange('trim')}
                className={`flex items-center gap-1.5 rounded border px-2 py-1.5 text-left text-[10px] font-semibold ${
                  tool === 'trim'
                    ? 'border-[#2F6FED] bg-[#2F6FED]/15 text-blue-700 dark:text-blue-200'
                    : 'border-slate-300 dark:border-[#2C384D] text-slate-600 dark:text-slate-300'
                }`}
              >
                <Scissors className="h-3.5 w-3.5" /> Recortar
              </button>
            </div>
            <button
              type="button"
              onClick={onSnapToggle}
              className={`flex w-full items-center justify-between rounded border px-2 py-1.5 text-[10px] font-semibold ${
                snap
                  ? 'border-emerald-500 bg-emerald-50 text-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-200'
                  : 'border-slate-300 text-slate-600 dark:border-[#2C384D] dark:text-slate-300'
              }`}
            >
              <span className="inline-flex items-center gap-1.5">
                <Magnet className="h-3.5 w-3.5" /> Imán a cuadro
              </span>
              <span className="font-mono text-[9px]">{snap ? 'ON' : 'OFF'}</span>
            </button>

            <div className="rounded border border-slate-200 bg-slate-50 p-2 text-[10px] leading-relaxed text-slate-600 dark:border-[#232D3E] dark:bg-[#0F141C] dark:text-slate-400">
              <div className="mb-1 font-semibold text-slate-700 dark:text-slate-200">Recorte no destructivo</div>
              Arrastra el borde de un bloque hacia dentro para ocultar material y hacia fuera para recuperarlo.
              El material no se borra: el clip de origen no cambia.
            </div>

            {activeKind === 'clip' && (
              <button
                type="button"
                onClick={onResetClipCuts}
                className="flex w-full items-center justify-center gap-1.5 rounded border border-slate-300 px-2 py-1.5 text-[10px] font-semibold text-slate-700 hover:bg-slate-100 dark:border-[#2C384D] dark:text-slate-200 dark:hover:bg-[#1B2433]"
              >
                <RotateCcw className="h-3.5 w-3.5" /> Restaurar todos los recortes
              </button>
            )}

            <div className="rounded border border-slate-200 p-2 text-[10px] text-slate-500 dark:border-[#232D3E] dark:text-slate-400">
              <div className="mb-1 font-semibold text-slate-700 dark:text-slate-200">Documento activo</div>
              {activeKey ? (
                <span className="font-mono">
                  {activeKind === 'program' ? 'Programa' : 'Clip'} · {activeKey.split(':')[1]}
                </span>
              ) : (
                'Abre un programa o un clip.'
              )}
            </div>
          </div>
        )}

        {tab === 'media' && (
          <div className="space-y-2">
            <label className="relative block">
              <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-slate-400" />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Buscar medio…"
                className="w-full rounded border border-slate-300 bg-white py-1 pl-7 pr-2 text-[10px] text-slate-800 outline-none focus:border-blue-500 dark:border-[#2C384D] dark:bg-[#0F141C] dark:text-slate-200"
              />
            </label>
            <div className="space-y-1">
              {mediaAssets.map((asset) => (
                <div
                  key={asset.id}
                  className="flex items-center gap-1.5 rounded border border-transparent p-1 hover:border-slate-200 hover:bg-slate-50 dark:hover:border-[#232D3E] dark:hover:bg-[#0F141C]"
                >
                  <button
                    type="button"
                    onClick={() => onOpenClip(asset.id)}
                    title="Abrir este clip en STUDIO"
                    className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                  >
                    <BroadcastThumbnail
                      asset={asset}
                      compact
                      className="h-7 w-11 shrink-0 rounded border border-slate-300 dark:border-slate-700"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[10px] font-semibold text-slate-800 dark:text-slate-100">
                        {asset.title}
                      </span>
                      <span className="block truncate font-mono text-[9px] text-slate-500">
                        {formatDuration(asset.durationSec)} · {asset.kind}
                      </span>
                    </span>
                  </button>
                  {activeKind === 'program' && (
                    <button
                      type="button"
                      onClick={() => onAddAsset(asset)}
                      title="Añadir al final del programa"
                      className="shrink-0 rounded border border-[#2F6FED]/50 p-1 text-[#2F6FED] hover:bg-[#2F6FED]/15"
                    >
                      <Plus className="h-3 w-3" />
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {tab === 'pods' && (
          <div className="space-y-1.5">
            <div className="text-[10px] text-slate-500 dark:text-slate-400">
              Tandas disponibles. {activeKind === 'program' ? 'Pulsa + para añadirla al final del programa.' : 'Abre un programa para añadir una tanda.'}
            </div>
            {state.ad.pods.map((pod) => (
              <div
                key={pod.id}
                className="flex items-center gap-2 rounded border border-slate-200 p-1.5 dark:border-[#232D3E]"
              >
                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded bg-amber-500/15 text-amber-600 dark:text-amber-300">
                  <Tv className="h-3.5 w-3.5" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[10px] font-semibold text-slate-800 dark:text-slate-100">
                    {pod.name}
                  </div>
                  <div className="truncate font-mono text-[9px] text-slate-500">
                    {formatDuration(pod.targetDurationSec)} ({pod.targetDurationSec}s) · {pod.items.length} spots · SCTE #{pod.scte35.spliceEventId}
                  </div>
                </div>
                {activeKind === 'program' && (
                  <button
                    type="button"
                    onClick={() => onAddPod(pod)}
                    title="Añadir tanda al final del programa"
                    className="shrink-0 rounded border border-amber-500/50 p-1 text-amber-600 hover:bg-amber-500/15 dark:text-amber-300"
                  >
                    <Plus className="h-3 w-3" />
                  </button>
                )}
              </div>
            ))}
          </div>
        )}

        {tab === 'docs' && (
          <div className="space-y-2">
            <label className="relative block">
              <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-slate-400" />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Buscar documento…"
                className="w-full rounded border border-slate-300 bg-white py-1 pl-7 pr-2 text-[10px] text-slate-800 outline-none focus:border-blue-500 dark:border-[#2C384D] dark:bg-[#0F141C] dark:text-slate-200"
              />
            </label>
            <div>
              <div className="mb-1 flex items-center gap-1.5 text-[9px] font-bold uppercase tracking-wider text-slate-500">
                <Clapperboard className="h-3 w-3" /> Programas
              </div>
              <div className="space-y-0.5">
                {docsFiltered.programs.map((program) => {
                  const key = programKey(program.id);
                  return (
                    <button
                      key={program.id}
                      type="button"
                      onClick={() => onOpenProgram(program.id)}
                      className={`flex w-full items-center justify-between gap-2 rounded px-1.5 py-1 text-left text-[10px] ${
                        activeKey === key
                          ? 'bg-[#2F6FED]/15 font-semibold text-blue-700 dark:text-blue-200'
                          : 'text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-[#1B2433]'
                      }`}
                    >
                      <span className="truncate">{program.title}</span>
                      <span className="shrink-0 font-mono text-[9px] text-slate-500">
                        {formatDuration(program.targetMinutes * 60)}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
            <div>
              <div className="mb-1 mt-2 flex items-center gap-1.5 text-[9px] font-bold uppercase tracking-wider text-slate-500">
                <Film className="h-3 w-3" /> Clips
              </div>
              <div className="space-y-0.5">
                {docsFiltered.clips.map((asset) => {
                  const key = clipKey(asset.id);
                  return (
                    <button
                      key={asset.id}
                      type="button"
                      onClick={() => onOpenClip(asset.id)}
                      className={`flex w-full items-center justify-between gap-2 rounded px-1.5 py-1 text-left text-[10px] ${
                        activeKey === key
                          ? 'bg-[#2F6FED]/15 font-semibold text-blue-700 dark:text-blue-200'
                          : 'text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-[#1B2433]'
                      }`}
                    >
                      <span className="truncate">{asset.title}</span>
                      <span className="shrink-0 font-mono text-[9px] text-slate-500">
                        {formatSecCompact(asset.durationSec)}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
            {docs.length > 0 && (
              <div className="rounded border border-slate-200 p-2 text-[10px] text-slate-500 dark:border-[#232D3E] dark:text-slate-400">
                <div className="mb-1 flex items-center gap-1.5 font-semibold text-slate-700 dark:text-slate-200">
                  <Layers className="h-3 w-3" /> Documentos abiertos
                </div>
                {docs.map((doc) => (
                  <div key={doc.key} className="truncate font-mono text-[9px]">
                    {doc.parentTitle ? `${doc.parentTitle} › ` : ''}
                    {doc.title}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
