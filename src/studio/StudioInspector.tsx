import React from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Clapperboard,
  Film,
  Layers,
  RotateCcw,
  Trash2,
} from 'lucide-react';
import type { LabWorkspaceState, MediaAsset, ProgramContainer } from '../types/playout';
import type {
  ClipDraft,
  StudioBlock,
  StudioDocTab,
  StudioTimelineModel,
} from './studioModel';
import { formatDuration, formatSecCompact, formatTimecode } from '../utils/formatters';

interface StudioInspectorProps {
  state: LabWorkspaceState;
  activeDoc: StudioDocTab | null;
  activeProgram: ProgramContainer | null;
  activeClipDraft: ClipDraft | null;
  activeClipAsset: MediaAsset | null;
  model: StudioTimelineModel | null;
  selectedBlock: StudioBlock | null;
  dirty: boolean;
  onOpenNested: (block: StudioBlock) => void;
  onBackToParent: () => void;
  onDeleteBlock: (block: StudioBlock) => void;
  onResetBlockTrim: (block: StudioBlock) => void;
  onResetClipCuts: () => void;
}

const row = (label: string, value: React.ReactNode) => (
  <div className="flex items-start justify-between gap-2 py-0.5">
    <span className="text-slate-500 dark:text-slate-400">{label}</span>
    <span className="text-right font-mono text-[10px] tabular-nums text-slate-800 dark:text-slate-100">
      {value}
    </span>
  </div>
);

export const StudioInspector: React.FC<StudioInspectorProps> = ({
  state,
  activeDoc,
  activeProgram,
  activeClipDraft,
  activeClipAsset,
  model,
  selectedBlock,
  dirty,
  onOpenNested,
  onBackToParent,
  onDeleteBlock,
  onResetBlockTrim,
  onResetClipCuts,
}) => {
  if (!activeDoc || !model) {
    return (
      <div className="flex h-full min-h-0 flex-col overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-white dark:bg-[#131820]">
        <div className="shrink-0 border-b border-slate-300 dark:border-[#232D3E] bg-[#DFE5EE] dark:bg-[#161D28] px-2 py-1 text-[10px] font-bold uppercase tracking-wider">
          Inspector
        </div>
        <div className="p-3 text-[11px] leading-relaxed text-slate-600 dark:text-slate-400">
          Abre un programa o un clip desde la caja de herramientas para editarlo. Los documentos se abren en
          pestañas y un clip dentro de un programa se abre como documento anidado.
        </div>
      </div>
    );
  }

  const isProgram = activeDoc.kind === 'program';
  const issues = model.issues;
  const slots = isProgram && activeProgram
    ? state.grid.filter((slot) => slot.programId === activeProgram.id)
    : [];
  const clipUsage = !isProgram && activeClipAsset
    ? state.programs.filter((program) =>
        program.items.some((item) => item.assetId === activeClipAsset.id)
      ).length
    : 0;

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-white dark:bg-[#131820] text-slate-900 dark:text-slate-100">
      <div className="shrink-0 flex items-center justify-between border-b border-slate-300 dark:border-[#232D3E] bg-[#DFE5EE] dark:bg-[#161D28] px-2 py-1 text-[10px] font-bold uppercase tracking-wider">
        <span>Inspector</span>
        {dirty && (
          <span className="rounded bg-amber-500/20 px-1.5 py-0.5 font-mono text-[9px] text-amber-800 dark:text-amber-200">
            sin guardar
          </span>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-2.5 text-[11px]">
        <div className="flex items-start gap-2">
          <span className="mt-0.5 rounded bg-[#2F6FED]/15 p-1.5 text-blue-700 dark:text-blue-300">
            {isProgram ? <Clapperboard className="h-3.5 w-3.5" /> : <Film className="h-3.5 w-3.5" />}
          </span>
          <div className="min-w-0 flex-1">
            {activeDoc.parentKey && activeDoc.parentTitle && (
              <button
                type="button"
                onClick={onBackToParent}
                className="mb-0.5 inline-flex items-center gap-1 text-[10px] font-semibold text-blue-700 hover:underline dark:text-blue-300"
              >
                <ArrowLeft className="h-3 w-3" /> {activeDoc.parentTitle}
              </button>
            )}
            <div className="truncate text-xs font-bold text-slate-900 dark:text-white">{activeDoc.title}</div>
            <div className="font-mono text-[9px] text-slate-500">
              {isProgram ? 'Programa' : 'Clip'} · {activeDoc.id}
            </div>
          </div>
        </div>

        <div className="mt-3 space-y-0.5 rounded border border-slate-200 p-2 dark:border-[#232D3E]">
          {isProgram ? (
            <>
              {row('Objetivo', formatDuration(model.targetSec ?? 0))}
              {row('Duración', formatDuration(model.durationSec))}
              {row('Contenido', formatDuration(model.stats.contentSec ?? 0))}
              {row('Tandas / continuidad', formatDuration(model.stats.breaksSec ?? 0))}
              {(model.stats.fillerSec ?? 0) > 0.04 && row('Relleno automático', formatDuration(model.stats.fillerSec ?? 0))}
              {(model.stats.overflowSec ?? 0) > 0.04 && (
                <div className="mt-1 flex items-center gap-1 rounded bg-amber-500/15 px-1.5 py-1 text-[10px] text-amber-800 dark:text-amber-200">
                  <AlertTriangle className="h-3 w-3" /> Exceso de {formatSecCompact(model.stats.overflowSec ?? 0)}
                </div>
              )}
              {row('Bloques', model.tracks.reduce((sum, t) => sum + t.blocks.length, 0))}
            </>
          ) : (
            <>
              {row('Original', activeClipAsset ? formatDuration(activeClipAsset.durationSec) : '—')}
              {row('Salida visible', formatDuration(model.durationSec))}
              {row('Oculto', formatDuration(model.stats.hiddenSec ?? 0))}
              {row('Capítulos', activeClipDraft?.segments.length ?? 0)}
              {row('Nodos', activeClipDraft?.nodes.length ?? 0)}
              {row('Usado en', `${clipUsage} programa${clipUsage === 1 ? '' : 's'}`)}
            </>
          )}
        </div>

        {slots.length > 0 && (
          <div className="mt-2 rounded border border-amber-300 bg-amber-50 p-2 text-[10px] text-amber-900 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-200">
            <div className="mb-0.5 flex items-center gap-1 font-semibold">
              <AlertTriangle className="h-3 w-3" /> En parrilla
            </div>
            {slots.map((slot) => (
              <div key={slot.id} className="font-mono text-[9px]">
                {slot.startTime}–{slot.endTime} · {slot.id}
              </div>
            ))}
            <div className="mt-1">Guardar recompila la parrilla; si está al aire puede afectar la emisión.</div>
          </div>
        )}

        {issues.length > 0 && (
          <div className="mt-2 space-y-1 rounded border border-amber-300 bg-amber-50 p-2 text-[10px] text-amber-900 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-200">
            <div className="flex items-center gap-1 font-semibold">
              <AlertTriangle className="h-3 w-3" /> Avisos ({issues.length})
            </div>
            {issues.slice(0, 5).map((issue, index) => (
              <div key={index} className="truncate" title={issue}>
                {issue}
              </div>
            ))}
            {issues.length > 5 && <div className="text-[9px]">+{issues.length - 5} más</div>}
          </div>
        )}

        <div className="mt-3 border-t border-slate-200 pt-2 dark:border-[#232D3E]">
          <div className="mb-1.5 text-[10px] font-bold uppercase tracking-wider text-slate-500">Bloque seleccionado</div>
          {!selectedBlock ? (
            <div className="text-[10px] text-slate-500 dark:text-slate-400">
              Selecciona un bloque en la línea de tiempo para ver y editar sus propiedades.
            </div>
          ) : (
            <div className="space-y-2">
              <div className="rounded border border-slate-200 p-2 dark:border-[#232D3E]">
                <div className="truncate font-semibold text-slate-900 dark:text-white">{selectedBlock.title}</div>
                {selectedBlock.subtitle && (
                  <div className="truncate font-mono text-[9px] text-slate-500">{selectedBlock.subtitle}</div>
                )}
                <div className="mt-1.5 space-y-0.5">
                  {row('Tipo', selectedBlock.kind)}
                  {row('Inicio', formatTimecode(selectedBlock.startSec, model.fps))}
                  {row('Fin', formatTimecode(selectedBlock.startSec + selectedBlock.durationSec, model.fps))}
                  {row('Duración', formatSecCompact(selectedBlock.durationSec))}
                  {!isProgram && selectedBlock.sourceStartSec != null && (
                    <>
                      {row('Fuente inicio', formatDuration(selectedBlock.sourceStartSec))}
                      {row('Fuente fin', formatDuration(selectedBlock.sourceEndSec ?? 0))}
                    </>
                  )}
                  {isProgram && selectedBlock.fullDurationSec != null && selectedBlock.kind === 'content' && (
                    <>
                      {row('Material original', formatSecCompact(selectedBlock.fullDurationSec))}
                      {row(
                        'Recorte',
                        `${formatSecCompact(selectedBlock.trimStartSec ?? 0)} + ${formatSecCompact(selectedBlock.trimEndSec ?? 0)}`
                      )}
                    </>
                  )}
                  {selectedBlock.badges && selectedBlock.badges.length > 0 && (
                    <div className="flex flex-wrap gap-1 pt-1">
                      {selectedBlock.badges.map((badge) => (
                        <span
                          key={badge}
                          className="rounded bg-slate-200 px-1.5 py-0.5 font-mono text-[9px] text-slate-700 dark:bg-[#232C3B] dark:text-slate-200"
                        >
                          {badge}
                        </span>
                      ))}
                    </div>
                  )}
                  {isProgram && selectedBlock.nested && !selectedBlock.itemId && (
                    <div className="flex flex-wrap gap-1 pt-1">
                      <span className="rounded bg-blue-500/15 px-1.5 py-0.5 font-mono text-[9px] text-blue-700 dark:text-blue-200">
                        Capa interna
                      </span>
                    </div>
                  )}
                </div>
              </div>

              <div className="flex flex-col gap-1.5">
                {selectedBlock.nested && selectedBlock.assetId && (
                  <button
                    type="button"
                    onClick={() => onOpenNested(selectedBlock)}
                    className="flex items-center justify-center gap-1.5 rounded bg-[#2F6FED] px-2 py-1.5 text-[10px] font-semibold text-white hover:bg-blue-500"
                  >
                    <Layers className="h-3.5 w-3.5" /> Abrir clip anidado
                  </button>
                )}
                {isProgram &&
                  selectedBlock.kind === 'content' &&
                  selectedBlock.itemId &&
                  ((selectedBlock.fullDurationSec ?? selectedBlock.durationSec) > selectedBlock.durationSec + 0.001 ||
                    (selectedBlock.trimStartSec ?? 0) > 0.001 ||
                    (selectedBlock.trimEndSec ?? 0) > 0.001) && (
                    <button
                      type="button"
                      onClick={() => onResetBlockTrim(selectedBlock)}
                      className="flex items-center justify-center gap-1.5 rounded border border-slate-300 px-2 py-1.5 text-[10px] font-semibold text-slate-700 hover:bg-slate-100 dark:border-[#2C384D] dark:text-slate-200 dark:hover:bg-[#1B2433]"
                    >
                      <RotateCcw className="h-3.5 w-3.5" /> Quitar recorte del bloque
                    </button>
                  )}
                {!isProgram && (
                  <button
                    type="button"
                    onClick={onResetClipCuts}
                    className="flex items-center justify-center gap-1.5 rounded border border-slate-300 px-2 py-1.5 text-[10px] font-semibold text-slate-700 hover:bg-slate-100 dark:border-[#2C384D] dark:text-slate-200 dark:hover:bg-[#1B2433]"
                  >
                    <RotateCcw className="h-3.5 w-3.5" /> Restaurar todo el material
                  </button>
                )}
                {isProgram && selectedBlock.itemId && selectedBlock.kind !== 'auto' && (
                  <button
                    type="button"
                    onClick={() => onDeleteBlock(selectedBlock)}
                    className="flex items-center justify-center gap-1.5 rounded border border-rose-300 px-2 py-1.5 text-[10px] font-semibold text-rose-700 hover:bg-rose-50 dark:border-rose-800 dark:text-rose-300 dark:hover:bg-rose-950/30"
                  >
                    <Trash2 className="h-3.5 w-3.5" /> Eliminar del programa
                  </button>
                )}
              </div>
              <div className="text-[9px] leading-relaxed text-slate-500 dark:text-slate-400">
                {isProgram
                  ? selectedBlock.nested && !selectedBlock.itemId
                    ? 'Este bloque pertenece a una capa interna del clip. Ábrelo para ver o editar sus capítulos y tandas; para recortar la instancia, usa el bloque del programa.'
                    : 'Arrastra los bordes del bloque para recortar; al estirarlos recuperas material del clip anidado. El recorte es de esta instancia, no del clip original.'
                  : 'Arrastra los bordes del bloque para ocultar material; al estirarlos vuelve a aparecer. El material oculto no se pinta en rojo: simplemente sale de la línea de tiempo.'}
              </div>
            </div>
          )}
        </div>

        {!isProgram && activeClipDraft && (
          <div className="mt-3 border-t border-slate-200 pt-2 dark:border-[#232D3E]">
            <div className="mb-1 text-[10px] font-bold uppercase tracking-wider text-slate-500">Capítulos del clip</div>
            {activeClipDraft.segments.length === 0 ? (
              <div className="text-[10px] text-slate-500">Sin capítulos definidos.</div>
            ) : (
              <div className="space-y-0.5">
                {activeClipDraft.segments.map((segment) => (
                  <div key={segment.id} className="flex items-center justify-between gap-2 rounded px-1 py-0.5 text-[10px]">
                    <span className="truncate text-slate-700 dark:text-slate-200">{segment.label}</span>
                    <span className="shrink-0 font-mono text-[9px] text-slate-500">
                      {formatDuration(segment.inSec)}–{formatDuration(segment.outSec)}
                    </span>
                  </div>
                ))}
              </div>
            )}
            {activeClipDraft.nodes.length > 0 && (
              <div className="mt-2 text-[9px] text-slate-500 dark:text-slate-400">
                Nodos: {activeClipDraft.nodes.length} (se muestran como marcas en la línea de tiempo).
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
