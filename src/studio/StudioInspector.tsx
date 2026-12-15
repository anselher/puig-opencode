import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Clapperboard,
  EyeOff,
  Film,
  Layers,
  Magnet,
  MousePointer2,
  Plus,
  RotateCcw,
  Scissors,
  Trash2,
} from 'lucide-react';
import type { AdPod, CueNode, LabWorkspaceState, MediaAsset, ProgramContainer } from '../types/playout';
import { isAdBreakNode } from '../utils/cueNodes';
import type {
  ClipDraft,
  StudioBlock,
  StudioDocTab,
  StudioHiddenTanda,
  StudioTimelineModel,
} from './studioModel';
import { resolvePlaybackAt } from './studioModel';
import { formatDuration, formatSecCompact, formatTimecode } from '../utils/formatters';
import { podItemsDurationSec } from '../utils/programTandas';
import { FADE_OPTIONS_MS, normalizeFadeMs } from '../utils/transitions';

interface StudioInspectorProps {
  state: LabWorkspaceState;
  activeDoc: StudioDocTab | null;
  activeProgram: ProgramContainer | null;
  activeClipDraft: ClipDraft | null;
  activeClipAsset: MediaAsset | null;
  model: StudioTimelineModel | null;
  playheadSec: number;
  selectedBlock: StudioBlock | null;
  dirty: boolean;
  tool: 'select' | 'trim';
  snap: boolean;
  onToolChange: (tool: 'select' | 'trim') => void;
  onSnapToggle: () => void;
  onOpenNested: (block: StudioBlock) => void;
  onBackToParent: () => void;
  onDeleteBlock: (block: StudioBlock) => void;
  onResetBlockTrim: (block: StudioBlock) => void;
  onResetClipCuts: () => void;
  onChangeTandaPod: (block: StudioBlock, podId: string) => void;
  onSetTandaDuration: (block: StudioBlock, durationSec: number) => void;
  onHideTanda: (block: StudioBlock) => void;
  onRestoreHiddenTanda: (tanda: StudioHiddenTanda) => void;
  onInsertPod: (
    pod: AdPod,
    durationSec: number | undefined,
    placement: 'before' | 'after' | 'end',
    block: StudioBlock | null
  ) => void;
  onSetBlockFade: (block: StudioBlock, fadeMs: number) => void;
  onSetProgramTargetMinutes: (minutes: number) => void;
  onAddClipNode: (assetId: string, node: CueNode) => void;
  onUpdateClipNode: (assetId: string, nodeId: string, patch: Partial<CueNode>) => void;
  onDeleteClipNode: (assetId: string, nodeId: string) => void;
  onOpenAutoNodes?: () => void;
}

const row = (label: string, value: React.ReactNode) => (
  <div className="flex items-start justify-between gap-2 py-0.5">
    <span className="text-slate-500 dark:text-slate-400">{label}</span>
    <span className="text-right font-mono text-[10px] tabular-nums text-slate-800 dark:text-slate-100">
      {value}
    </span>
  </div>
);

const fieldClass =
  'w-full rounded border border-slate-300 bg-white px-1.5 py-1 text-[10px] text-slate-800 outline-none focus:border-blue-500 dark:border-[#2C384D] dark:bg-[#0F141C] dark:text-slate-200';

export const StudioInspector: React.FC<StudioInspectorProps> = ({
  state,
  activeDoc,
  activeProgram,
  activeClipDraft,
  activeClipAsset,
  model,
  playheadSec,
  selectedBlock,
  dirty,
  tool,
  snap,
  onToolChange,
  onSnapToggle,
  onOpenNested,
  onBackToParent,
  onDeleteBlock,
  onResetBlockTrim,
  onResetClipCuts,
  onChangeTandaPod,
  onSetTandaDuration,
  onHideTanda,
  onRestoreHiddenTanda,
  onInsertPod,
  onSetBlockFade,
  onSetProgramTargetMinutes,
  onAddClipNode,
  onUpdateClipNode,
  onDeleteClipNode,
  onOpenAutoNodes,
}) => {
  const [tab, setTab] = useState<'inspector' | 'tools'>('inspector');
  const [durationDraft, setDurationDraft] = useState('');
  const [insertPodId, setInsertPodId] = useState(state.ad.pods[0]?.id ?? '');
  const [insertDuration, setInsertDuration] = useState('');
  const [nodeEditorOpen, setNodeEditorOpen] = useState(false);
  const [editingNodeId, setEditingNodeId] = useState<string | null>(null);
  const [nodeAtInput, setNodeAtInput] = useState('');
  const [nodeTypeInput, setNodeTypeInput] = useState<'ad_break' | 'slate_filler'>('ad_break');
  const [nodePodIdInput, setNodePodIdInput] = useState(state.ad.pods[0]?.id ?? '');
  const [nodeDurationInput, setNodeDurationInput] = useState('');
  const [nodeNoteInput, setNodeNoteInput] = useState('');
  const [nodeFadeInput, setNodeFadeInput] = useState(0);
  const [podLinkCopied, setPodLinkCopied] = useState(false);

  useEffect(() => {
    setNodeEditorOpen(false);
    setEditingNodeId(null);
  }, [activeDoc?.key]);

  useEffect(() => {
    if (selectedBlock?.id) setTab('inspector');
  }, [selectedBlock?.id]);

  useEffect(() => {
    if (selectedBlock && selectedBlock.kind === 'pod') {
      setDurationDraft(String(Math.round(selectedBlock.durationSec * 10) / 10));
    } else {
      setDurationDraft('');
    }
  }, [selectedBlock?.id, selectedBlock?.kind, selectedBlock?.durationSec]);

  useEffect(() => {
    if (state.ad.pods.length > 0 && !state.ad.pods.some((pod) => pod.id === insertPodId)) {
      setInsertPodId(state.ad.pods[0].id);
    }
    if (state.ad.pods.length > 0 && !state.ad.pods.some((pod) => pod.id === nodePodIdInput)) {
      setNodePodIdInput(state.ad.pods[0].id);
    }
  }, [state.ad.pods, insertPodId, nodePodIdInput]);

  const renderHeader = () => (
    <div className="shrink-0 flex items-center justify-between gap-1 border-b border-slate-300 dark:border-[#232D3E] bg-[#DFE5EE] dark:bg-[#161D28] px-1.5 py-1">
      <div className="flex items-center gap-1">
        <button
          type="button"
          onClick={() => setTab('inspector')}
          className={`rounded-[2px] px-2 py-0.5 text-[10px] font-semibold ${
            tab === 'inspector'
              ? 'bg-[#2F6FED] text-white'
              : 'text-slate-600 hover:bg-slate-200 dark:text-slate-300 dark:hover:bg-[#1B2433]'
          }`}
        >
          Inspector
        </button>
        <button
          type="button"
          onClick={() => setTab('tools')}
          className={`rounded-[2px] px-2 py-0.5 text-[10px] font-semibold ${
            tab === 'tools'
              ? 'bg-[#2F6FED] text-white'
              : 'text-slate-600 hover:bg-slate-200 dark:text-slate-300 dark:hover:bg-[#1B2433]'
          }`}
        >
          Herramientas
        </button>
      </div>
      {dirty && (
        <span className="rounded bg-amber-500/20 px-1.5 py-0.5 font-mono text-[9px] text-amber-800 dark:text-amber-200">
          sin guardar
        </span>
      )}
    </div>
  );

  const renderTools = () => (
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

      {activeDoc?.kind === 'clip' && (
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
        {activeDoc ? (
          <span className="font-mono">
            {activeDoc.kind === 'program' ? 'Programa' : 'Clip'} · {activeDoc.id}
          </span>
        ) : (
          'Abre un programa o un clip.'
        )}
      </div>
    </div>
  );

  if (!activeDoc || !model) {
    return (
      <div className="flex h-full min-h-0 flex-col overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-white dark:bg-[#131820] text-slate-900 dark:text-slate-100">
        {renderHeader()}
        {tab === 'tools' ? (
          <div className="min-h-0 flex-1 overflow-y-auto p-2.5 text-[11px]">{renderTools()}</div>
        ) : (
          <div className="p-3 text-[11px] leading-relaxed text-slate-600 dark:text-slate-400">
            Abre un programa o un clip desde la caja de herramientas para editarlo. Los documentos se abren en
            pestañas y un clip dentro de un programa se abre como documento anidado.
          </div>
        )}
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

  const isEditableTanda =
    isProgram &&
    Boolean(selectedBlock) &&
    selectedBlock!.kind === 'pod' &&
    (Boolean(selectedBlock!.itemId) ||
      Boolean(selectedBlock!.nested && selectedBlock!.parentItemId && selectedBlock!.sourceNodeId));

  const selectedMaxDuration = selectedBlock
    ? Math.max(1, selectedBlock.fullDurationSec ?? selectedBlock.durationSec)
    : 1;
  const programTargetMinutes = activeProgram?.targetMinutes ?? Math.round((model.targetSec ?? 0) / 60);
  const canEditFade =
    isProgram &&
    Boolean(selectedBlock) &&
    (selectedBlock!.kind === 'pod' ||
      selectedBlock!.kind === 'slate' ||
      selectedBlock!.kind === 'bumper');
  const selectedFadeMs = normalizeFadeMs(selectedBlock?.fadeMs);

  // Enlace HLS de la tanda seleccionada. Se calcula al vuelo contra el servidor:
  // no hay archivo que exportar ni caché que invalidar, y siempre refleja la
  // tanda guardada. El objetivo se pasa para que el enlace coincida con esta
  // ocurrencia (una tanda puede durar distinto en cada programa).
  const podExportUrl =
    typeof window !== 'undefined' && selectedBlock?.kind === 'pod' && selectedBlock.podId
      ? `${window.location.origin}/api/hls/pod/${encodeURIComponent(selectedBlock.podId)}/index.m3u8?duration=${
          Math.round(Math.max(1, selectedBlock.durationSec) * 10) / 10
        }`
      : '';

  const commitSelectedDuration = () => {
    if (!selectedBlock) return;
    const parsed = Number(durationDraft.replace(',', '.'));
    if (!Number.isFinite(parsed) || parsed <= 0) {
      setDurationDraft(String(Math.round(selectedBlock.durationSec * 10) / 10));
      return;
    }
    const clamped = Math.max(1, Math.min(selectedMaxDuration, parsed));
    setDurationDraft(String(Math.round(clamped * 10) / 10));
    onSetTandaDuration(selectedBlock, clamped);
  };

  const insertPod = state.ad.pods.find((pod) => pod.id === insertPodId) ?? state.ad.pods[0];
  const insertPodFull = insertPod
    ? podItemsDurationSec(insertPod) || insertPod.targetDurationSec
    : 0;
  const insertDurationValue = (): number | undefined => {
    const raw = insertDuration.trim().replace(',', '.');
    if (!raw) return undefined;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
    return insertPodFull > 0 ? Math.max(1, Math.min(insertPodFull, parsed)) : parsed;
  };
  const handleInsert = (placement: 'before' | 'after' | 'end', block: StudioBlock | null) => {
    if (!insertPod) return;
    onInsertPod(insertPod, insertDurationValue(), placement, block);
  };
  const explicitTarget =
    selectedBlock && selectedBlock.itemId && selectedBlock.kind !== 'auto' ? selectedBlock : null;
  const nestedContentTarget =
    selectedBlock &&
    !selectedBlock.itemId &&
    selectedBlock.nested &&
    selectedBlock.kind === 'content' &&
    selectedBlock.parentItemId &&
    selectedBlock.sourceStartSec != null
      ? selectedBlock
      : null;
  const hiddenTandas = model.hiddenTandas ?? [];
  const playheadSourceTime =
    !isProgram && model ? resolvePlaybackAt(model, playheadSec)?.sourceTime ?? 0 : 0;
  const clipNodePod = state.ad.pods.find((pod) => pod.id === nodePodIdInput) ?? state.ad.pods[0];
  const openAddClipNode = () => {
    setEditingNodeId(null);
    setNodeEditorOpen(true);
    setNodeAtInput(String(Math.round(playheadSourceTime * 100) / 100));
    setNodeTypeInput('ad_break');
    setNodePodIdInput(clipNodePod?.id ?? state.ad.pods[0]?.id ?? '');
    setNodeDurationInput('');
    setNodeNoteInput('');
    setNodeFadeInput(normalizeFadeMs(state.metadataConfig.adBreakFadeDefaultMs ?? 0));
  };
  const openEditClipNode = (node: CueNode) => {
    setEditingNodeId(node.id);
    setNodeEditorOpen(true);
    setNodeAtInput(String(Math.round(node.atSec * 100) / 100));
    setNodeTypeInput(isAdBreakNode(node) ? 'ad_break' : 'slate_filler');
    setNodePodIdInput(node.podId ?? clipNodePod?.id ?? state.ad.pods[0]?.id ?? '');
    setNodeDurationInput(String(Math.round(node.durationSec * 10) / 10));
    setNodeNoteInput(node.note ?? '');
    setNodeFadeInput(normalizeFadeMs(node.fadeMs));
  };
  const submitClipNode = () => {
    if (!activeClipAsset || !activeClipDraft) return;
    const maxDur = Math.max(0.04, Number(activeClipAsset.durationSec) || 0);
    const parsedAt = Number(nodeAtInput.replace(',', '.'));
    const atSec = Math.max(
      0.04,
      Math.min(maxDur - 0.04, Number.isFinite(parsedAt) ? parsedAt : playheadSourceTime)
    );
    const isAd = nodeTypeInput === 'ad_break';
    const pod = state.ad.pods.find((candidate) => candidate.id === nodePodIdInput) ?? state.ad.pods[0];
    const podDur = pod ? podItemsDurationSec(pod) || pod.targetDurationSec : 0;
    const fallbackDur = isAd ? Math.max(5, Math.round(Number(pod?.targetDurationSec) || podDur || 180)) : 60;
    const parsedDur = Number(nodeDurationInput.replace(',', '.'));
    const durationSec = Math.max(
      5,
      Math.round(Number.isFinite(parsedDur) && parsedDur > 0 ? parsedDur : fallbackDur)
    );
    const fadeMs = normalizeFadeMs(nodeFadeInput);
    const note =
      nodeNoteInput.trim() || (isAd ? pod?.name ?? 'Corte comercial' : 'Slate / Continuidad');
    if (editingNodeId) {
      const patch: Partial<CueNode> = {
        atSec,
        type: isAd ? 'ad_break' : 'slate_filler',
        durationSec,
        note,
        fadeMs,
        ...(isAd && pod
          ? { podId: pod.id, scte35EventId: String(pod.scte35.spliceEventId) }
          : { podId: undefined, scte35EventId: undefined }),
      };
      onUpdateClipNode(activeClipAsset.id, editingNodeId, patch);
    } else {
      const usedIds = new Set(activeClipDraft.nodes.map((node) => node.id));
      let id = `node-${Math.floor(10000 + Math.random() * 90000)}`;
      while (usedIds.has(id)) id = `node-${Math.floor(10000 + Math.random() * 90000)}`;
      const node: CueNode = {
        id,
        atSec,
        type: isAd ? 'ad_break' : 'slate_filler',
        durationSec,
        note,
        fadeMs,
        enabledByDefault: true,
        ...(isAd && pod
          ? { podId: pod.id, scte35EventId: String(pod.scte35.spliceEventId) }
          : {}),
      };
      onAddClipNode(activeClipAsset.id, node);
    }
    setNodeEditorOpen(false);
    setEditingNodeId(null);
  };

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-white dark:bg-[#131820] text-slate-900 dark:text-slate-100">
      {renderHeader()}

      <div className="min-h-0 flex-1 overflow-y-auto p-2.5 text-[11px]">
        {tab === 'tools' ? (
          renderTools()
        ) : (
          <>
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
                  <div className="mb-1 flex items-center justify-between gap-2 rounded bg-slate-100 px-1.5 py-1 dark:bg-[#0F141C]">
                    <span className="text-[10px] text-slate-600 dark:text-slate-300">
                      Tamaño del programa
                    </span>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        disabled={programTargetMinutes <= 5}
                        onClick={() => onSetProgramTargetMinutes(programTargetMinutes - 5)}
                        title="Reducir 5 minutos"
                        className="rounded border border-slate-300 px-1.5 py-0.5 font-mono text-[10px] font-bold text-slate-700 hover:bg-white disabled:opacity-35 dark:border-[#2C384D] dark:text-slate-200 dark:hover:bg-[#1B2433]"
                      >
                        −5
                      </button>
                      <span className="min-w-[56px] text-center font-mono text-[10px] font-semibold tabular-nums text-slate-800 dark:text-slate-100">
                        {programTargetMinutes} min
                      </span>
                      <button
                        type="button"
                        disabled={programTargetMinutes >= 720}
                        onClick={() => onSetProgramTargetMinutes(programTargetMinutes + 5)}
                        title="Aumentar 5 minutos"
                        className="rounded border border-slate-300 px-1.5 py-0.5 font-mono text-[10px] font-bold text-slate-700 hover:bg-white disabled:opacity-35 dark:border-[#2C384D] dark:text-slate-200 dark:hover:bg-[#1B2433]"
                      >
                        +5
                      </button>
                    </div>
                  </div>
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
                      {isProgram &&
                        selectedBlock.kind === 'pod' &&
                        selectedBlock.fullDurationSec != null &&
                        selectedBlock.fullDurationSec > selectedBlock.durationSec + 0.001 &&
                        row('Tanda completa', formatSecCompact(selectedBlock.fullDurationSec))}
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

                  {isEditableTanda && (
                    <div className="space-y-2 rounded border border-amber-300/80 bg-amber-50/70 p-2 dark:border-amber-800/70 dark:bg-amber-950/20">
                      <div className="text-[10px] font-semibold text-amber-900 dark:text-amber-200">
                        Editar tanda en este bloque
                      </div>
                      <label className="block space-y-0.5 text-[10px] text-slate-600 dark:text-slate-300">
                        <span>Tanda</span>
                        <select
                          value={selectedBlock!.podId ?? ''}
                          onChange={(event) => onChangeTandaPod(selectedBlock!, event.target.value)}
                          className={fieldClass}
                        >
                          {selectedBlock!.podId &&
                            !state.ad.pods.some((pod) => pod.id === selectedBlock!.podId) && (
                              <option value={selectedBlock!.podId}>
                                {selectedBlock!.podId} (no encontrada)
                              </option>
                            )}
                          {state.ad.pods.map((pod) => (
                            <option key={pod.id} value={pod.id}>
                              {pod.name} · {formatDuration(podItemsDurationSec(pod) || pod.targetDurationSec)} · {pod.items.length} spots
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="block space-y-0.5 text-[10px] text-slate-600 dark:text-slate-300">
                        <span>Duración (s) · máx. {formatSecCompact(selectedMaxDuration)}</span>
                        <div className="flex items-center gap-1">
                          <input
                            type="number"
                            min={1}
                            max={selectedMaxDuration}
                            step={1}
                            value={durationDraft}
                            onChange={(event) => setDurationDraft(event.target.value)}
                            onBlur={commitSelectedDuration}
                            onKeyDown={(event) => {
                              if (event.key === 'Enter') {
                                event.preventDefault();
                                commitSelectedDuration();
                              }
                            }}
                            className={fieldClass}
                          />
                          <button
                            type="button"
                            onMouseDown={(event) => event.preventDefault()}
                            onClick={commitSelectedDuration}
                            className="shrink-0 rounded bg-[#2F6FED] px-2 py-1 text-[10px] font-semibold text-white hover:bg-blue-500"
                          >
                            Aplicar
                          </button>
                        </div>
                      </label>
                      <div className="flex flex-wrap gap-1.5">
                        <button
                          type="button"
                          onClick={() => onHideTanda(selectedBlock!)}
                          className="flex items-center justify-center gap-1.5 rounded border border-slate-300 px-2 py-1.5 text-[10px] font-semibold text-slate-700 hover:bg-slate-100 dark:border-[#2C384D] dark:text-slate-200 dark:hover:bg-[#1B2433]"
                        >
                          <EyeOff className="h-3.5 w-3.5" /> Ocultar tanda
                        </button>
                      </div>
                      <div className="text-[9px] leading-relaxed text-slate-500 dark:text-slate-400">
                        El cambio se aplica a esta ocurrencia del programa. Ocultarla reduce la duración de
                        contenido y tandas (el relleno automático cubre el hueco si queda bajo el objetivo) y
                        puedes restaurarla desde «Tandas ocultas».
                      </div>
                    </div>
                  )}

                  {podExportUrl && (
                    <div className="space-y-1.5 rounded border border-slate-200 p-2 dark:border-[#232D3E]">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[10px] font-semibold text-slate-700 dark:text-slate-200">
                          Enlace de la tanda (.m3u8)
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            void navigator.clipboard?.writeText(podExportUrl);
                            setPodLinkCopied(true);
                            window.setTimeout(() => setPodLinkCopied(false), 1500);
                          }}
                          className="shrink-0 rounded border border-slate-300 px-1.5 py-0.5 text-[9px] font-semibold text-slate-700 hover:bg-slate-100 dark:border-[#2C384D] dark:text-slate-200 dark:hover:bg-[#1B2433]"
                        >
                          {podLinkCopied ? 'Copiado' : 'Copiar'}
                        </button>
                      </div>
                      <input
                        readOnly
                        value={podExportUrl}
                        onFocus={(event) => event.currentTarget.select()}
                        className={fieldClass}
                      />
                      <div className="text-[9px] leading-relaxed text-slate-500 dark:text-slate-400">
                        Reproduce los spots de la tanda recortados al objetivo, sin fundido: al aire el fundido
                        a negro es de los clips vecinos del programa, no de la tanda. Los segmentos que ya
                        existen se sirven tal cual; solo se recodifican los bordes que caen a mitad de segmento.
                      </div>
                    </div>
                  )}

                  {canEditFade && (
                    <div className="space-y-1.5 rounded border border-slate-200 p-2 dark:border-[#232D3E]">
                      <div className="flex items-center justify-between gap-2 text-[10px]">
                        <span className="font-semibold text-slate-700 dark:text-slate-200">
                          Fundido a negro (dip)
                        </span>
                        <span className="font-mono text-[9px] text-slate-500">
                          {selectedFadeMs > 0
                            ? `${(selectedFadeMs / 1000).toFixed(2)} s por punta`
                            : 'Corte duro'}
                        </span>
                      </div>
                      <select
                        value={selectedFadeMs}
                        onChange={(event) => onSetBlockFade(selectedBlock!, Number(event.target.value))}
                        className={fieldClass}
                      >
                        {FADE_OPTIONS_MS.map((ms) => (
                          <option key={ms} value={ms}>
                            {ms === 0 ? 'Corte duro (sin fundido)' : `${(ms / 1000).toFixed(2)} s`}
                          </option>
                        ))}
                      </select>
                      <div className="text-[9px] leading-relaxed text-slate-500 dark:text-slate-400">
                        El fundido se aplica a los clips/segmentos vecinos: el anterior sale a negro antes del
                        corte y el siguiente entra desde negro después. La tanda/slate no se funde. Si dos
                        bloques quedan pegados, comparten el fundido sin dip intermedio.
                      </div>
                    </div>
                  )}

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
                        ? 'Este bloque pertenece a una capa interna del clip. Puedes editar la tanda y su duración aquí, u ocultarla para esta emisión.'
                        : 'Arrastra los bordes del bloque para recortar; al estirarlos recuperas material del clip anidado. El recorte es de esta instancia, no del clip original.'
                      : 'Arrastra los bordes del bloque para ocultar material; al estirarlos vuelve a aparecer. El material oculto no se pinta en rojo: simplemente sale de la línea de tiempo.'}
                  </div>
                </div>
              )}
            </div>

            {isProgram && hiddenTandas.length > 0 && (
              <div className="mt-3 border-t border-slate-200 pt-2 dark:border-[#232D3E]">
                <div className="mb-1 text-[10px] font-bold uppercase tracking-wider text-slate-500">
                  Tandas ocultas ({hiddenTandas.length})
                </div>
                <div className="space-y-1">
                  {hiddenTandas.map((tanda) => (
                    <div
                      key={`${tanda.kind}:${tanda.itemId}:${tanda.id}`}
                      className="flex items-center justify-between gap-2 rounded border border-slate-200 px-1.5 py-1 text-[10px] dark:border-[#232D3E]"
                    >
                      <div className="min-w-0">
                        <div className="truncate font-semibold text-slate-700 dark:text-slate-200">
                          {tanda.title}
                        </div>
                        <div className="font-mono text-[9px] text-slate-500">
                          {tanda.kind === 'node' ? 'Interna · ' : ''}
                          {formatSecCompact(tanda.durationSec)}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => onRestoreHiddenTanda(tanda)}
                        className="shrink-0 rounded border border-emerald-500/50 px-1.5 py-0.5 text-[9px] font-semibold text-emerald-700 hover:bg-emerald-500/10 dark:text-emerald-300"
                      >
                        Mostrar
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {isProgram && (
              <div className="mt-3 border-t border-slate-200 pt-2 dark:border-[#232D3E]">
                <div className="mb-1 text-[10px] font-bold uppercase tracking-wider text-slate-500">
                  Insertar tanda
                </div>
                <div className="space-y-1.5 rounded border border-slate-200 p-2 dark:border-[#232D3E]">
                  <label className="block space-y-0.5 text-[10px] text-slate-600 dark:text-slate-300">
                    <span>Tanda a insertar</span>
                    <select
                      value={insertPod?.id ?? ''}
                      onChange={(event) => setInsertPodId(event.target.value)}
                      className={fieldClass}
                    >
                      {state.ad.pods.map((pod) => (
                        <option key={pod.id} value={pod.id}>
                          {pod.name} · {formatDuration(podItemsDurationSec(pod) || pod.targetDurationSec)} · {pod.items.length} spots
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="block space-y-0.5 text-[10px] text-slate-600 dark:text-slate-300">
                    <span>
                      Duración (s){insertPodFull > 0 ? ` · vacío = ${formatSecCompact(insertPodFull)}` : ''}
                    </span>
                    <input
                      type="number"
                      min={1}
                      max={insertPodFull || undefined}
                      step={1}
                      value={insertDuration}
                      onChange={(event) => setInsertDuration(event.target.value)}
                      placeholder="Completa"
                      className={fieldClass}
                    />
                  </label>
                  <div className="flex flex-wrap gap-1.5 pt-0.5">
                    {nestedContentTarget && (
                      <>
                        <button
                          type="button"
                          disabled={!insertPod}
                          onClick={() => handleInsert('before', nestedContentTarget)}
                          className="rounded border border-amber-500/50 bg-amber-500/10 px-2 py-1 text-[10px] font-semibold text-amber-800 hover:bg-amber-500/20 disabled:opacity-40 dark:text-amber-200"
                        >
                          Antes de este segmento
                        </button>
                        <button
                          type="button"
                          disabled={!insertPod}
                          onClick={() => handleInsert('after', nestedContentTarget)}
                          className="rounded border border-amber-500/50 bg-amber-500/10 px-2 py-1 text-[10px] font-semibold text-amber-800 hover:bg-amber-500/20 disabled:opacity-40 dark:text-amber-200"
                        >
                          Después de este segmento
                        </button>
                      </>
                    )}
                    {!nestedContentTarget && explicitTarget && (
                      <>
                        <button
                          type="button"
                          disabled={!insertPod}
                          onClick={() => handleInsert('before', explicitTarget)}
                          className="rounded border border-amber-500/50 bg-amber-500/10 px-2 py-1 text-[10px] font-semibold text-amber-800 hover:bg-amber-500/20 disabled:opacity-40 dark:text-amber-200"
                        >
                          Antes de «{explicitTarget.title}»
                        </button>
                        <button
                          type="button"
                          disabled={!insertPod}
                          onClick={() => handleInsert('after', explicitTarget)}
                          className="rounded border border-amber-500/50 bg-amber-500/10 px-2 py-1 text-[10px] font-semibold text-amber-800 hover:bg-amber-500/20 disabled:opacity-40 dark:text-amber-200"
                        >
                          Después de «{explicitTarget.title}»
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      disabled={!insertPod}
                      onClick={() => handleInsert('end', null)}
                      className="inline-flex items-center gap-1 rounded border border-slate-300 px-2 py-1 text-[10px] font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-40 dark:border-[#2C384D] dark:text-slate-200 dark:hover:bg-[#1B2433]"
                    >
                      <Plus className="h-3 w-3" /> Al final
                    </button>
                  </div>
                  {onOpenAutoNodes && (
                    <button
                      type="button"
                      onClick={onOpenAutoNodes}
                      className="flex w-full items-center justify-center gap-1.5 rounded border border-amber-500/50 bg-amber-500/10 px-2 py-1 text-[10px] font-semibold text-amber-800 hover:bg-amber-500/20 dark:text-amber-200"
                    >
                      <Plus className="h-3 w-3" /> Nodos y bloques (cortes / inicio / fin)…
                    </button>
                  )}
                  <div className="text-[9px] leading-relaxed text-slate-500 dark:text-slate-400">
                    Selecciona un bloque o un capítulo de la capa anidada para insertar la tanda antes o después.
                    En capítulos internos, el clip se parte en ese punto y la tanda queda como bloque del programa.
                    También puedes crear nodos directamente en el clip desde su documento en STUDIO.
                  </div>
                </div>
              </div>
            )}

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

                <div className="mt-3 border-t border-slate-200 pt-2 dark:border-[#232D3E]">
                  <div className="mb-1 flex items-center justify-between gap-2">
                    <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
                      Nodos / tandas del clip
                    </span>
                    <button
                      type="button"
                      onClick={openAddClipNode}
                      title="Crear un nodo de tanda o continuidad en la posición del cabezal"
                      className="inline-flex items-center gap-1 rounded border border-amber-500/60 bg-amber-500/10 px-1.5 py-0.5 text-[9px] font-semibold text-amber-800 hover:bg-amber-500/20 dark:text-amber-200"
                    >
                      <Plus className="h-3 w-3" /> Nodo
                    </button>
                  </div>
                  {activeClipDraft.nodes.length === 0 ? (
                    <div className="rounded border border-dashed border-slate-300 px-2 py-1.5 text-[10px] text-slate-500 dark:border-[#2C384D]">
                      Sin nodos en este clip. Pulsa «Nodo» para agregar una tanda o continuidad en el cabezal.
                    </div>
                  ) : (
                    <div className="space-y-0.5">
                      {[...activeClipDraft.nodes]
                        .sort((a, b) => a.atSec - b.atSec)
                        .map((node) => {
                          const isAd = isAdBreakNode(node);
                          const pod = node.podId
                            ? state.ad.pods.find((candidate) => candidate.id === node.podId)
                            : undefined;
                          return (
                            <div
                              key={node.id}
                              className={`flex items-center gap-1 rounded border px-1 py-0.5 ${
                                editingNodeId === node.id
                                  ? 'border-[#2F6FED] bg-blue-50/70 dark:bg-blue-950/20'
                                  : 'border-transparent hover:border-slate-200 dark:hover:border-[#232D3E]'
                              }`}
                            >
                              <button
                                type="button"
                                onClick={() => openEditClipNode(node)}
                                title="Editar este nodo"
                                className="min-w-0 flex-1 text-left"
                              >
                                <span className="flex items-center gap-1 truncate text-[10px] font-semibold text-slate-800 dark:text-slate-100">
                                  <span
                                    className={`rounded px-1 font-mono text-[8px] font-bold ${
                                      isAd
                                        ? 'bg-amber-400/20 text-amber-700 dark:text-amber-200'
                                        : 'bg-teal-400/20 text-teal-700 dark:text-teal-200'
                                    }`}
                                  >
                                    {isAd ? 'AD' : 'SLATE'}
                                  </span>
                                  {formatDuration(node.atSec)} · {isAd ? pod?.name ?? node.podId ?? 'Tanda' : 'Continuidad'}
                                </span>
                                <span className="block truncate font-mono text-[9px] text-slate-500">
                                  {formatSecCompact(node.durationSec)}
                                  {normalizeFadeMs(node.fadeMs) > 0
                                    ? ` · ◐ ${(normalizeFadeMs(node.fadeMs) / 1000).toFixed(2)}s`
                                    : ' · corte duro'}
                                  {node.note ? ` · ${node.note}` : ''}
                                </span>
                              </button>
                              <button
                                type="button"
                                onClick={() => onDeleteClipNode(activeClipDraft.assetId, node.id)}
                                title="Eliminar nodo"
                                className="shrink-0 rounded p-0.5 text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/30"
                              >
                                <Trash2 className="h-3 w-3" />
                              </button>
                            </div>
                          );
                        })}
                    </div>
                  )}

                  {nodeEditorOpen && (
                    <div className="mt-2 space-y-1.5 rounded border border-amber-400/50 bg-amber-50/60 p-2 dark:border-amber-800/60 dark:bg-amber-950/20">
                      <div className="text-[10px] font-semibold text-amber-900 dark:text-amber-200">
                        {editingNodeId ? 'Editar nodo' : 'Nuevo nodo'}
                      </div>
                      <div className="grid grid-cols-2 gap-1.5">
                        <label className="block space-y-0.5 text-[9px] text-slate-600 dark:text-slate-300">
                          <span>Posición (s)</span>
                          <input
                            type="number"
                            min={0.04}
                            step={0.1}
                            value={nodeAtInput}
                            onChange={(event) => setNodeAtInput(event.target.value)}
                            className={fieldClass}
                          />
                        </label>
                        <label className="block space-y-0.5 text-[9px] text-slate-600 dark:text-slate-300">
                          <span>Duración (s)</span>
                          <input
                            type="number"
                            min={5}
                            step={1}
                            value={nodeDurationInput}
                            onChange={(event) => setNodeDurationInput(event.target.value)}
                            placeholder="Según tanda"
                            className={fieldClass}
                          />
                        </label>
                      </div>
                      <div className="grid grid-cols-2 gap-1.5">
                        <label className="block space-y-0.5 text-[9px] text-slate-600 dark:text-slate-300">
                          <span>Tipo</span>
                          <select
                            value={nodeTypeInput}
                            onChange={(event) =>
                              setNodeTypeInput(event.target.value as 'ad_break' | 'slate_filler')
                            }
                            className={fieldClass}
                          >
                            <option value="ad_break">Tanda (Ad Break)</option>
                            <option value="slate_filler">Slate / Continuidad</option>
                          </select>
                        </label>
                        <label className="block space-y-0.5 text-[9px] text-slate-600 dark:text-slate-300">
                          <span>Fundido</span>
                          <select
                            value={normalizeFadeMs(nodeFadeInput)}
                            onChange={(event) => setNodeFadeInput(Number(event.target.value))}
                            className={fieldClass}
                          >
                            {FADE_OPTIONS_MS.map((ms) => (
                              <option key={ms} value={ms}>
                                {ms === 0 ? 'Corte duro' : `${(ms / 1000).toFixed(2)} s`}
                              </option>
                            ))}
                          </select>
                        </label>
                      </div>
                      {nodeTypeInput === 'ad_break' && (
                        <label className="block space-y-0.5 text-[9px] text-slate-600 dark:text-slate-300">
                          <span>Tanda</span>
                          <select
                            value={clipNodePod?.id ?? ''}
                            onChange={(event) => setNodePodIdInput(event.target.value)}
                            className={fieldClass}
                          >
                            {state.ad.pods.map((pod) => (
                              <option key={pod.id} value={pod.id}>
                                {pod.name} · {formatDuration(podItemsDurationSec(pod) || pod.targetDurationSec)} ·{' '}
                                {pod.items.length} spots
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                      <label className="block space-y-0.5 text-[9px] text-slate-600 dark:text-slate-300">
                        <span>Nota</span>
                        <input
                          type="text"
                          value={nodeNoteInput}
                          onChange={(event) => setNodeNoteInput(event.target.value)}
                          placeholder={nodeTypeInput === 'ad_break' ? 'Corte comercial' : 'Slate / Continuidad'}
                          className={fieldClass}
                        />
                      </label>
                      <div className="flex flex-wrap gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            setNodeAtInput(String(Math.round(playheadSourceTime * 100) / 100));
                          }}
                          className="rounded border border-slate-300 px-1.5 py-1 text-[9px] font-semibold text-slate-700 hover:bg-white dark:border-[#2C384D] dark:text-slate-200 dark:hover:bg-[#1B2433]"
                        >
                          Usar cabezal ({formatDuration(playheadSourceTime)})
                        </button>
                        <button
                          type="button"
                          onClick={submitClipNode}
                          className="rounded bg-[#2F6FED] px-2 py-1 text-[9px] font-semibold text-white hover:bg-blue-500"
                        >
                          {editingNodeId ? 'Guardar nodo' : 'Agregar nodo'}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setNodeEditorOpen(false);
                            setEditingNodeId(null);
                          }}
                          className="rounded border border-slate-300 px-1.5 py-1 text-[9px] font-semibold text-slate-600 hover:bg-white dark:border-[#2C384D] dark:text-slate-300 dark:hover:bg-[#1B2433]"
                        >
                          Cancelar
                        </button>
                      </div>
                    </div>
                  )}
                  <div className="mt-1.5 text-[9px] leading-relaxed text-slate-500 dark:text-slate-400">
                    Se guardan en el clip y se muestran como marcas en la línea de tiempo, en Marcador y en
                    Programas. Si el nodo cae en una frontera entre capítulos de un programa, usa «Nodos en
                    cortes internos» dentro del programa o inserta el bloque de tanda.
                  </div>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
};
