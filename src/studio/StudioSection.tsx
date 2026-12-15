import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Clapperboard,
  Film,
  Redo2,
  Save,
  Undo2,
  X,
} from 'lucide-react';
import type {
  AdPod,
  CueNode,
  HiddenRange,
  LabWorkspaceState,
  MediaAsset,
  ProgramContainer,
  VirtualSegment,
  VodCueEntry,
  VodCueMap,
} from '../types/playout';
import type {
  ClipDraft,
  StudioBlock,
  StudioDocKind,
  StudioDocTab,
  StudioHiddenTanda,
  StudioTimelineModel,
} from './studioModel';
import {
  appendProgramAsset,
  appendProgramPod,
  buildClipTimelineModel,
  buildProgramTimelineModel,
  clipDraftFromCue,
  clipKey,
  cloneClipDraft,
  cloneProgram,
  findBlockById,
  findProgramInternalCuts,
  flattenBlocks,
  insertProgramPodAtBlock,
  programKey,
  removeProgramItem,
  resetProgramItemTrim,
  resolvePlaybackAt,
  restoreProgramHiddenTanda,
  setProgramItemFade,
  setProgramItemHidden,
  setProgramTargetMinutes,
  setProgramNodeDuration,
  setProgramNodeFade,
  setProgramNodeHidden,
  setProgramNodePod,
  setProgramPodDuration,
  setProgramPodSelection,
  trimClipBlock,
  trimProgramItem,
} from './studioModel';
import { StudioTimeline } from './StudioTimeline';
import { StudioViewer } from './StudioViewer';
import { StudioToolbox } from './StudioToolbox';
import { StudioInspector } from './StudioInspector';
import { podItemsDurationSec } from '../utils/programTandas';
import { normalizeFadeMs } from '../utils/transitions';
import { formatDuration } from '../utils/formatters';

interface StudioSectionProps {
  state: LabWorkspaceState;
  onSaveProgram: (program: ProgramContainer, options?: { silent?: boolean }) => Promise<void>;
  onSaveCues: (
    assetId: string,
    segments: VirtualSegment[],
    nodes: CueNode[],
    hiddenRanges?: HiddenRange[],
    boundaries?: number[]
  ) => Promise<void> | void;
  onCompile: () => Promise<void> | void;
  busy?: boolean;
}

interface HistoryEntry {
  key: string;
  kind: StudioDocKind;
  snapshot: ProgramContainer | ClipDraft;
}

interface TrimSession {
  key: string;
  kind: StudioDocKind;
  block: StudioBlock;
  edge: 'left' | 'right';
  before: ProgramContainer | ClipDraft;
  after?: ProgramContainer | ClipDraft;
  assetDuration?: number;
  fps: number;
}

interface InitialStudioState {
  docs: StudioDocTab[];
  activeKey: string | null;
  programDrafts: Record<string, ProgramContainer>;
  programBaselines: Record<string, ProgramContainer>;
  clipDrafts: Record<string, ClipDraft>;
  clipBaselines: Record<string, ClipDraft>;
}

function buildInitialStudio(state: LabWorkspaceState): InitialStudioState {
  const docs: StudioDocTab[] = [];
  const programDrafts: Record<string, ProgramContainer> = {};
  const programBaselines: Record<string, ProgramContainer> = {};
  const clipDrafts: Record<string, ClipDraft> = {};
  const clipBaselines: Record<string, ClipDraft> = {};
  const firstProgram = state.programs[0];
  if (firstProgram) {
    const key = programKey(firstProgram.id);
    docs.push({ key, kind: 'program', id: firstProgram.id, title: firstProgram.title });
    programDrafts[firstProgram.id] = cloneProgram(firstProgram);
    programBaselines[firstProgram.id] = cloneProgram(firstProgram);
  } else {
    const firstAsset = state.sources.find((asset) => asset.durationSec > 0);
    if (firstAsset) {
      const key = clipKey(firstAsset.id);
      const draft = clipDraftFromCue(firstAsset.id, state.cues[firstAsset.id]);
      docs.push({ key, kind: 'clip', id: firstAsset.id, title: firstAsset.title });
      clipDrafts[firstAsset.id] = draft;
      clipBaselines[firstAsset.id] = cloneClipDraft(draft);
    }
  }
  return {
    docs,
    activeKey: docs[0]?.key ?? null,
    programDrafts,
    programBaselines,
    clipDrafts,
    clipBaselines,
  };
}

function docIdFromKey(key: string): string {
  return key.slice(key.indexOf(':') + 1);
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

const STUDIO_PANE_STORAGE_KEY = 'puig-studio-pane-widths';
const STUDIO_LEFT_DEFAULT = 300;
const STUDIO_RIGHT_DEFAULT = 350;
const STUDIO_LEFT_MIN = 190;
const STUDIO_RIGHT_MIN = 220;
const STUDIO_SIDE_MAX = 650;
const STUDIO_CENTER_MIN = 280;
const STUDIO_SPLITTERS_TOTAL = 16;

function loadStudioPaneWidths(): { left: number; right: number } {
  if (typeof window === 'undefined') {
    return { left: STUDIO_LEFT_DEFAULT, right: STUDIO_RIGHT_DEFAULT };
  }
  try {
    const raw = window.localStorage.getItem(STUDIO_PANE_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as { left?: unknown; right?: unknown };
      const left = Number(parsed.left);
      const right = Number(parsed.right);
      return {
        left: Number.isFinite(left)
          ? Math.min(STUDIO_SIDE_MAX, Math.max(STUDIO_LEFT_MIN, Math.round(left)))
          : STUDIO_LEFT_DEFAULT,
        right: Number.isFinite(right)
          ? Math.min(STUDIO_SIDE_MAX, Math.max(STUDIO_RIGHT_MIN, Math.round(right)))
          : STUDIO_RIGHT_DEFAULT,
      };
    }
  } catch {
    // ignore storage errors
  }
  return { left: STUDIO_LEFT_DEFAULT, right: STUDIO_RIGHT_DEFAULT };
}

export const StudioSection: React.FC<StudioSectionProps> = ({
  state,
  onSaveProgram,
  onSaveCues,
  onCompile,
  busy = false,
}) => {
  const initialRef = useRef<InitialStudioState | null>(null);
  if (!initialRef.current) initialRef.current = buildInitialStudio(state);
  const initial = initialRef.current;

  const [docs, setDocs] = useState<StudioDocTab[]>(initial.docs);
  const [activeKey, setActiveKey] = useState<string | null>(initial.activeKey);
  const [programDrafts, setProgramDrafts] = useState<Record<string, ProgramContainer>>(initial.programDrafts);
  const [programBaselines, setProgramBaselines] = useState<Record<string, ProgramContainer>>(initial.programBaselines);
  const [clipDrafts, setClipDrafts] = useState<Record<string, ClipDraft>>(initial.clipDrafts);
  const [clipBaselines, setClipBaselines] = useState<Record<string, ClipDraft>>(initial.clipBaselines);
  const programDraftsRef = useRef(programDrafts);
  const programBaselinesRef = useRef(programBaselines);
  const clipDraftsRef = useRef(clipDrafts);
  const clipBaselinesRef = useRef(clipBaselines);
  programDraftsRef.current = programDrafts;
  programBaselinesRef.current = programBaselines;
  clipDraftsRef.current = clipDrafts;
  clipBaselinesRef.current = clipBaselines;

  // Sincroniza borradores limpios con cambios externos (Marcador Clip Largo,
  // Programas, etc.) sin pisar ediciones sin guardar en STUDIO.
  useEffect(() => {
    const programUpdates: Record<string, ProgramContainer> = {};
    for (const [id, base] of Object.entries(programBaselinesRef.current)) {
      const draft = programDraftsRef.current[id];
      if (!draft || !sameJson(draft, base)) continue;
      const fresh = state.programs.find((program) => program.id === id);
      if (fresh && !sameJson(base, fresh)) {
        programUpdates[id] = cloneProgram(fresh);
      }
    }
    if (Object.keys(programUpdates).length > 0) {
      setProgramDrafts((prev) => ({
        ...prev,
        ...Object.fromEntries(
          Object.entries(programUpdates).map(([id, program]) => [id, cloneProgram(program)])
        ),
      }));
      setProgramBaselines((prev) => ({
        ...prev,
        ...Object.fromEntries(
          Object.entries(programUpdates).map(([id, program]) => [id, cloneProgram(program)])
        ),
      }));
    }

    const clipUpdates: Record<string, ClipDraft> = {};
    for (const [assetId, base] of Object.entries(clipBaselinesRef.current)) {
      const draft = clipDraftsRef.current[assetId];
      if (!draft || !sameJson(draft, base)) continue;
      const fresh = clipDraftFromCue(assetId, state.cues[assetId]);
      if (!sameJson(base, fresh)) {
        clipUpdates[assetId] = fresh;
      }
    }
    if (Object.keys(clipUpdates).length > 0) {
      setClipDrafts((prev) => ({
        ...prev,
        ...Object.fromEntries(
          Object.entries(clipUpdates).map(([id, draft]) => [id, cloneClipDraft(draft)])
        ),
      }));
      setClipBaselines((prev) => ({
        ...prev,
        ...Object.fromEntries(
          Object.entries(clipUpdates).map(([id, draft]) => [id, cloneClipDraft(draft)])
        ),
      }));
    }
  }, [state]);

  const [undoStack, setUndoStack] = useState<HistoryEntry[]>([]);
  const [redoStack, setRedoStack] = useState<HistoryEntry[]>([]);
  const [selectedBlockId, setSelectedBlockId] = useState<string | null>(null);
  const [playheadSec, setPlayheadSec] = useState(0);
  const playheadRef = useRef(0);
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(true);
  const [tool, setTool] = useState<'select' | 'trim'>('select');
  const [snap, setSnap] = useState(true);
  const [pxPerSec, setPxPerSec] = useState(1);
  const [fitToken, setFitToken] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saveStatus, setSaveStatus] = useState<string | null>(null);
  const [focusRequest, setFocusRequest] = useState<{ key: string; segmentId: string } | null>(null);
  const trimSessionRef = useRef<TrimSession | null>(null);

  // === Paneles redimensionables (caja de herramientas / visor / inspector) ===
  const initialPaneRef = useRef<{ left: number; right: number } | null>(null);
  if (!initialPaneRef.current) initialPaneRef.current = loadStudioPaneWidths();
  const [leftWidth, setLeftWidth] = useState(initialPaneRef.current.left);
  const [rightWidth, setRightWidth] = useState(initialPaneRef.current.right);
  const leftWidthRef = useRef(leftWidth);
  leftWidthRef.current = leftWidth;
  const rightWidthRef = useRef(rightWidth);
  rightWidthRef.current = rightWidth;
  const [resizingPane, setResizingPane] = useState<'left' | 'right' | null>(null);
  const paneDragRef = useRef<{
    side: 'left' | 'right';
    startX: number;
    startLeft: number;
    startRight: number;
    containerWidth: number;
  } | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const [isDesktopPanes, setIsDesktopPanes] = useState(
    () => typeof window !== 'undefined' && window.matchMedia('(min-width: 1024px)').matches
  );

  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1024px)');
    const update = () => setIsDesktopPanes(mq.matches);
    update();
    mq.addEventListener('change', update);
    return () => mq.removeEventListener('change', update);
  }, []);

  // Si la ventana o el lateral cambian de ancho, encoge los paneles lo justo
  // para no dejar el visor por debajo del mínimo.
  useEffect(() => {
    const el = gridRef.current;
    if (!el) return;
    const clamp = () => {
      if (window.innerWidth < 1024) return;
      const width = el.getBoundingClientRect().width;
      if (width < 100) return;
      const maxSides = width - STUDIO_SPLITTERS_TOTAL - STUDIO_CENTER_MIN;
      let l = leftWidthRef.current;
      let r = rightWidthRef.current;
      if (l + r > maxSides) {
        const excess = l + r - maxSides;
        const cutR = Math.min(Math.max(0, excess), Math.max(0, r - STUDIO_RIGHT_MIN));
        r -= cutR;
        const cutL = Math.min(Math.max(0, excess - cutR), Math.max(0, l - STUDIO_LEFT_MIN));
        l -= cutL;
        if (l !== leftWidthRef.current) setLeftWidth(Math.round(l));
        if (r !== rightWidthRef.current) setRightWidth(Math.round(r));
      }
    };
    clamp();
    const observer = new ResizeObserver(clamp);
    observer.observe(el);
    window.addEventListener('resize', clamp);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', clamp);
    };
  }, []);

  const persistPaneWidths = (left: number, right: number) => {
    try {
      window.localStorage.setItem(
        STUDIO_PANE_STORAGE_KEY,
        JSON.stringify({ left: Math.round(left), right: Math.round(right) })
      );
    } catch {
      // ignore storage errors
    }
  };

  const beginPaneResize = (side: 'left' | 'right', event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const el = gridRef.current;
    if (!el) return;
    event.preventDefault();
    event.stopPropagation();
    paneDragRef.current = {
      side,
      startX: event.clientX,
      startLeft: leftWidthRef.current,
      startRight: rightWidthRef.current,
      containerWidth: el.getBoundingClientRect().width,
    };
    setResizingPane(side);
  };

  useEffect(() => {
    if (!resizingPane) return;
    const move = (event: PointerEvent) => {
      const drag = paneDragRef.current;
      if (!drag) return;
      const dx = event.clientX - drag.startX;
      if (drag.side === 'left') {
        const maxLeft = Math.min(
          STUDIO_SIDE_MAX,
          drag.containerWidth - STUDIO_SPLITTERS_TOTAL - drag.startRight - STUDIO_CENTER_MIN
        );
        const next = Math.max(
          STUDIO_LEFT_MIN,
          Math.min(Math.max(STUDIO_LEFT_MIN, maxLeft), drag.startLeft + dx)
        );
        setLeftWidth(Math.round(next));
      } else {
        const maxRight = Math.min(
          STUDIO_SIDE_MAX,
          drag.containerWidth - STUDIO_SPLITTERS_TOTAL - drag.startLeft - STUDIO_CENTER_MIN
        );
        const next = Math.max(
          STUDIO_RIGHT_MIN,
          Math.min(Math.max(STUDIO_RIGHT_MIN, maxRight), drag.startRight - dx)
        );
        setRightWidth(Math.round(next));
      }
    };
    const up = () => {
      paneDragRef.current = null;
      setResizingPane(null);
      persistPaneWidths(leftWidthRef.current, rightWidthRef.current);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
  }, [resizingPane]);

  const resetPaneWidth = (side: 'left' | 'right') => {
    if (side === 'left') {
      setLeftWidth(STUDIO_LEFT_DEFAULT);
      persistPaneWidths(STUDIO_LEFT_DEFAULT, rightWidthRef.current);
    } else {
      setRightWidth(STUDIO_RIGHT_DEFAULT);
      persistPaneWidths(leftWidthRef.current, STUDIO_RIGHT_DEFAULT);
    }
  };

  const gridStyle: React.CSSProperties = isDesktopPanes
    ? { gridTemplateColumns: `${leftWidth}px 8px minmax(0, 1fr) 8px ${rightWidth}px` }
    : {};

  const activeDoc = docs.find((doc) => doc.key === activeKey) ?? null;
  const activeProgram = activeDoc?.kind === 'program' ? programDrafts[activeDoc.id] ?? null : null;
  const activeClipDraft = activeDoc?.kind === 'clip' ? clipDrafts[activeDoc.id] ?? null : null;
  const activeClipAsset = activeDoc?.kind === 'clip'
    ? state.sources.find((asset) => asset.id === activeDoc.id) ?? null
    : null;

  const previewCues = useMemo<VodCueMap>(() => {
    const out: VodCueMap = { ...state.cues };
    for (const [assetId, draft] of Object.entries(clipDrafts)) {
      const prev = out[assetId];
      const nextEntry: VodCueEntry = {
        ...(prev ?? { assetId, updatedAt: new Date().toISOString() }),
        assetId,
        segments: draft.segments,
        nodes: draft.nodes,
        hiddenRanges: draft.hiddenRanges,
        updatedAt: prev?.updatedAt ?? new Date().toISOString(),
      };
      if (draft.boundaries) nextEntry.boundaries = draft.boundaries;
      else delete nextEntry.boundaries;
      out[assetId] = nextEntry;
    }
    return out;
  }, [state.cues, clipDrafts]);

  const model = useMemo<StudioTimelineModel | null>(() => {
    if (!activeDoc) return null;
    if (activeDoc.kind === 'program' && activeProgram) {
      return buildProgramTimelineModel(activeProgram, {
        assets: state.sources,
        pods: state.ad.pods,
        cues: previewCues,
        metadataConfig: state.metadataConfig,
      });
    }
    if (activeDoc.kind === 'clip' && activeClipAsset && activeClipDraft) {
      return buildClipTimelineModel(activeClipAsset, activeClipDraft);
    }
    return null;
  }, [activeDoc, activeProgram, activeClipAsset, activeClipDraft, state.sources, state.ad.pods, previewCues, state.metadataConfig]);

  const dirtyMap = useMemo(() => {
    const out: Record<string, boolean> = {};
    for (const doc of docs) {
      if (doc.kind === 'program') {
        const draft = programDrafts[doc.id];
        const base = programBaselines[doc.id];
        out[doc.key] = Boolean(draft && base && !sameJson(draft, base));
      } else {
        const draft = clipDrafts[doc.id];
        const base = clipBaselines[doc.id];
        out[doc.key] = Boolean(draft && base && !sameJson(draft, base));
      }
    }
    return out;
  }, [docs, programDrafts, programBaselines, clipDrafts, clipBaselines]);

  const activeDirty = activeKey ? Boolean(dirtyMap[activeKey]) : false;
  const selectedBlock = model ? findBlockById(model, selectedBlockId) : null;
  const playback = useMemo(() => (model ? resolvePlaybackAt(model, playheadSec) : null), [model, playheadSec]);
  const playbackAsset = playback?.assetId
    ? state.sources.find((asset) => asset.id === playback.assetId) ?? null
    : null;

  const seekTo = useCallback(
    (sec: number) => {
      const duration = model?.durationSec ?? 0;
      const clamped = Math.max(0, Math.min(duration, sec));
      playheadRef.current = clamped;
      setPlayheadSec(clamped);
    },
    [model?.durationSec]
  );

  // Al cambiar de documento: pausa, inicio, sin selección y ajuste de zoom.
  useEffect(() => {
    playheadRef.current = 0;
    setPlayheadSec(0);
    setPlaying(false);
    setSelectedBlockId(null);
    setFitToken((value) => value + 1);
    setFocusRequest(null);
  }, [activeKey]);

  // Acota el cabezal si el documento se acorta por un recorte.
  useEffect(() => {
    if (!model) return;
    if (playheadRef.current > model.durationSec) {
      playheadRef.current = model.durationSec;
      setPlayheadSec(model.durationSec);
    }
  }, [model?.durationSec]);

  // Al abrir un clip desde un bloque del programa, llevar el cabezal al capítulo.
  useEffect(() => {
    if (!focusRequest || focusRequest.key !== activeKey || !model) return;
    const target = flattenBlocks(model).find((block) => block.segmentId === focusRequest.segmentId);
    if (target) {
      playheadRef.current = target.startSec;
      setPlayheadSec(target.startSec);
    }
    setFocusRequest(null);
  }, [focusRequest, activeKey, model]);

  // Reproducción virtual: el cabezal avanza y el visor sigue el material activo.
  useEffect(() => {
    if (!playing || !model) return;
    let raf = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(0.25, (now - last) / 1000);
      last = now;
      const next = playheadRef.current + dt;
      if (next >= model.durationSec) {
        playheadRef.current = model.durationSec;
        setPlayheadSec(model.durationSec);
        setPlaying(false);
        return;
      }
      playheadRef.current = next;
      setPlayheadSec(next);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, model?.durationSec]);

  const pushUndo = (entry: HistoryEntry) => {
    setUndoStack((prev) => [...prev.slice(-49), entry]);
    setRedoStack([]);
  };

  const getDraftSnapshot = (key: string): ProgramContainer | ClipDraft | null => {
    const doc = docs.find((item) => item.key === key);
    if (!doc) return null;
    if (doc.kind === 'program') {
      const draft = programDrafts[doc.id];
      return draft ? cloneProgram(draft) : null;
    }
    const draft = clipDrafts[doc.id];
    return draft ? cloneClipDraft(draft) : null;
  };

  const applySnapshot = (entry: HistoryEntry) => {
    const id = docIdFromKey(entry.key);
    if (entry.kind === 'program') {
      const snapshot = cloneProgram(entry.snapshot as ProgramContainer);
      setProgramDrafts((prev) => ({ ...prev, [id]: snapshot }));
    } else {
      const snapshot = cloneClipDraft(entry.snapshot as ClipDraft);
      setClipDrafts((prev) => ({ ...prev, [id]: snapshot }));
    }
    setActiveKey(entry.key);
  };

  const undo = () => {
    const entry = undoStack[undoStack.length - 1];
    if (!entry) return;
    const current = getDraftSnapshot(entry.key);
    setUndoStack((prev) => prev.slice(0, -1));
    if (current) {
      setRedoStack((prev) => [...prev, { key: entry.key, kind: entry.kind, snapshot: current }]);
    }
    applySnapshot(entry);
  };

  const redo = () => {
    const entry = redoStack[redoStack.length - 1];
    if (!entry) return;
    const current = getDraftSnapshot(entry.key);
    setRedoStack((prev) => prev.slice(0, -1));
    if (current) {
      setUndoStack((prev) => [...prev.slice(-49), { key: entry.key, kind: entry.kind, snapshot: current }]);
    }
    applySnapshot(entry);
  };

  const mutateProgram = (id: string, updater: (program: ProgramContainer) => ProgramContainer) => {
    const current = programDrafts[id];
    if (!current) return;
    const next = updater(current);
    if (next === current) return;
    pushUndo({ key: programKey(id), kind: 'program', snapshot: cloneProgram(current) });
    setProgramDrafts((prev) => ({ ...prev, [id]: next }));
  };

  const mutateClip = (assetId: string, updater: (draft: ClipDraft) => ClipDraft) => {
    const current = clipDrafts[assetId];
    if (!current) return;
    const next = updater(current);
    if (next === current) return;
    pushUndo({ key: clipKey(assetId), kind: 'clip', snapshot: cloneClipDraft(current) });
    setClipDrafts((prev) => ({ ...prev, [assetId]: next }));
  };

  const openProgram = (programId: string) => {
    const program = state.programs.find((item) => item.id === programId);
    if (!program) return;
    const key = programKey(programId);
    setDocs((prev) =>
      prev.some((doc) => doc.key === key)
        ? prev
        : [...prev, { key, kind: 'program', id: programId, title: program.title }]
    );
    setProgramDrafts((prev) =>
      prev[programId] ? prev : { ...prev, [programId]: cloneProgram(program) }
    );
    setProgramBaselines((prev) =>
      prev[programId] ? prev : { ...prev, [programId]: cloneProgram(program) }
    );
    setActiveKey(key);
  };

  const openClip = (assetId: string, parent?: StudioDocTab | null, focusSegmentId?: string) => {
    const asset = state.sources.find((item) => item.id === assetId);
    if (!asset) return;
    const key = clipKey(assetId);
    const draft = clipDraftFromCue(assetId, state.cues[assetId]);
    setClipDrafts((prev) => (prev[assetId] ? prev : { ...prev, [assetId]: draft }));
    setClipBaselines((prev) => (prev[assetId] ? prev : { ...prev, [assetId]: cloneClipDraft(draft) }));
    setDocs((prev) => {
      const exists = prev.some((doc) => doc.key === key);
      if (exists) {
        return prev.map((doc) =>
          doc.key === key
            ? {
                ...doc,
                ...(parent ? { parentKey: parent.key, parentTitle: parent.title } : {}),
                ...(focusSegmentId ? { focusSegmentId } : {}),
              }
            : doc
        );
      }
      return [
        ...prev,
        {
          key,
          kind: 'clip',
          id: assetId,
          title: asset.title,
          ...(parent ? { parentKey: parent.key, parentTitle: parent.title } : {}),
          ...(focusSegmentId ? { focusSegmentId } : {}),
        },
      ];
    });
    setActiveKey(key);
    if (focusSegmentId) setFocusRequest({ key, segmentId: focusSegmentId });
  };

  const closeDoc = (key: string) => {
    const closing = docs.find((doc) => doc.key === key);
    const nextDocs = docs
      .filter((doc) => doc.key !== key)
      .map((doc) => (doc.parentKey === key ? { ...doc, parentKey: undefined, parentTitle: undefined } : doc));
    setDocs(nextDocs);
    if (closing?.kind === 'program') {
      setProgramDrafts((prev) => {
        const copy = { ...prev };
        delete copy[closing.id];
        return copy;
      });
      setProgramBaselines((prev) => {
        const copy = { ...prev };
        delete copy[closing.id];
        return copy;
      });
    } else if (closing?.kind === 'clip') {
      setClipDrafts((prev) => {
        const copy = { ...prev };
        delete copy[closing.id];
        return copy;
      });
      setClipBaselines((prev) => {
        const copy = { ...prev };
        delete copy[closing.id];
        return copy;
      });
    }
    setUndoStack((prev) => prev.filter((entry) => entry.key !== key));
    setRedoStack((prev) => prev.filter((entry) => entry.key !== key));
    if (activeKey === key) {
      const parent = closing?.parentKey ? nextDocs.find((doc) => doc.key === closing.parentKey) : null;
      setActiveKey(parent?.key ?? nextDocs[0]?.key ?? null);
    }
  };

  const openNestedBlock = (block: StudioBlock) => {
    if (!activeDoc || !block.assetId) return;
    openClip(block.assetId, activeDoc, block.segmentId);
  };

  const handleAddAsset = (asset: MediaAsset) => {
    if (!activeDoc || activeDoc.kind !== 'program') return;
    mutateProgram(activeDoc.id, (program) => appendProgramAsset(program, asset));
  };

  const handleAddPod = (pod: AdPod) => {
    if (!activeDoc || activeDoc.kind !== 'program') return;
    mutateProgram(activeDoc.id, (program) => appendProgramPod(program, pod));
  };

  const handleChangeTandaPod = (block: StudioBlock, podId: string) => {
    if (!activeDoc || activeDoc.kind !== 'program') return;
    const pod = state.ad.pods.find((candidate) => candidate.id === podId);
    if (!pod) return;
    mutateProgram(activeDoc.id, (program) => {
      if (block.itemId) return setProgramPodSelection(program, block.itemId, pod);
      if (block.nested && block.parentItemId && block.sourceNodeId) {
        return setProgramNodePod(program, block.parentItemId, block.sourceNodeId, pod.id);
      }
      return program;
    });
  };

  const handleSetTandaDuration = (block: StudioBlock, durationSec: number) => {
    if (!activeDoc || activeDoc.kind !== 'program') return;
    if (Math.abs(block.durationSec - durationSec) < 0.001) return;
    const maxSec = Math.max(1, block.fullDurationSec ?? block.durationSec);
    mutateProgram(activeDoc.id, (program) => {
      if (block.itemId) {
        return setProgramPodDuration(program, block.itemId, durationSec, maxSec);
      }
      if (block.nested && block.parentItemId && block.sourceNodeId) {
        return setProgramNodeDuration(
          program,
          block.parentItemId,
          block.sourceNodeId,
          durationSec,
          maxSec
        );
      }
      return program;
    });
  };

  const handleHideTanda = (block: StudioBlock) => {
    if (!activeDoc || activeDoc.kind !== 'program') return;
    mutateProgram(activeDoc.id, (program) => {
      if (block.itemId) return setProgramItemHidden(program, block.itemId, true);
      if (block.nested && block.parentItemId && block.sourceNodeId) {
        return setProgramNodeHidden(program, block.parentItemId, block.sourceNodeId, true);
      }
      return program;
    });
    setSelectedBlockId(null);
  };

  const handleSetProgramTargetMinutes = (minutes: number) => {
    if (!activeDoc || activeDoc.kind !== 'program') return;
    mutateProgram(activeDoc.id, (program) => setProgramTargetMinutes(program, minutes));
  };

  const handleSetBlockFade = (block: StudioBlock, fadeMs: number) => {
    if (!activeDoc || activeDoc.kind !== 'program') return;
    mutateProgram(activeDoc.id, (program) => {
      if (block.itemId) return setProgramItemFade(program, block.itemId, fadeMs);
      if (block.nested && block.parentItemId && block.sourceNodeId) {
        return setProgramNodeFade(program, block.parentItemId, block.sourceNodeId, fadeMs);
      }
      return program;
    });
  };

  const handleRestoreHiddenTanda = (tanda: StudioHiddenTanda) => {
    if (!activeDoc || activeDoc.kind !== 'program') return;
    mutateProgram(activeDoc.id, (program) => restoreProgramHiddenTanda(program, tanda));
    setSelectedBlockId(
      tanda.kind === 'item'
        ? `item:${tanda.itemId}`
        : `nested:${tanda.itemId}:node:${tanda.sourceNodeId ?? tanda.id}`
    );
  };

  const handleInsertPod = (
    pod: AdPod,
    durationSec: number | undefined,
    placement: 'before' | 'after' | 'end',
    block: StudioBlock | null
  ) => {
    if (!activeDoc || activeDoc.kind !== 'program') return;
    let insertedItemId: string | null = null;
    mutateProgram(activeDoc.id, (program) => {
      const result = insertProgramPodAtBlock(
        program,
        pod,
        previewCues,
        state.sources,
        block,
        placement,
        durationSec
      );
      if (!result) return program;
      insertedItemId = result.insertedItemId;
      return result.program;
    });
    if (insertedItemId) setSelectedBlockId(`item:${insertedItemId}`);
  };

  const handleDeleteBlock = (block: StudioBlock) => {
    if (!activeDoc || activeDoc.kind !== 'program' || !block.itemId) return;
    mutateProgram(activeDoc.id, (program) => removeProgramItem(program, block.itemId as string));
    setSelectedBlockId(null);
  };

  const handleResetBlockTrim = (block: StudioBlock) => {
    if (!activeDoc || activeDoc.kind !== 'program' || !block.itemId) return;
    mutateProgram(activeDoc.id, (program) => resetProgramItemTrim(program, block.itemId as string));
  };

  const handleResetClipCuts = () => {
    if (!activeDoc || activeDoc.kind !== 'clip') return;
    mutateClip(activeDoc.id, (draft) => ({ ...draft, hiddenRanges: [] }));
  };

  const handleAddClipNode = (assetId: string, node: CueNode) => {
    mutateClip(assetId, (draft) => ({
      ...draft,
      nodes: [...draft.nodes, node].sort((a, b) => a.atSec - b.atSec),
    }));
  };

  const handleUpdateClipNode = (
    assetId: string,
    nodeId: string,
    patch: Partial<CueNode>
  ) => {
    mutateClip(assetId, (draft) => ({
      ...draft,
      nodes: draft.nodes
        .map((node) => {
          if (node.id !== nodeId) return node;
          const merged: CueNode = { ...node, ...patch };
          for (const key of Object.keys(patch) as Array<keyof CueNode>) {
            if (patch[key] === undefined) delete (merged as unknown as Record<string, unknown>)[key];
          }
          return merged;
        })
        .sort((a, b) => a.atSec - b.atSec),
    }));
  };

  const handleDeleteClipNode = (assetId: string, nodeId: string) => {
    mutateClip(assetId, (draft) => ({
      ...draft,
      nodes: draft.nodes.filter((node) => node.id !== nodeId),
    }));
  };

  const programCuts = useMemo(
    () => (activeProgram ? findProgramInternalCuts(activeProgram, previewCues) : []),
    [activeProgram, previewCues]
  );
  const [autoNodesOpen, setAutoNodesOpen] = useState(false);
  const [autoNodesCount, setAutoNodesCount] = useState('1');
  const [autoNodesPodId, setAutoNodesPodId] = useState(state.ad.pods[0]?.id ?? '');
  const [autoNodesAtStart, setAutoNodesAtStart] = useState(false);
  const [autoNodesAtEnd, setAutoNodesAtEnd] = useState(false);
  const [autoNodesBoundaryKind, setAutoNodesBoundaryKind] = useState<'pod' | 'asset'>('pod');
  const [autoNodesBoundaryAssetId, setAutoNodesBoundaryAssetId] = useState(
    state.metadataConfig.autoFillerAssetId ?? ''
  );
  const [autoNodesError, setAutoNodesError] = useState<string | null>(null);

  useEffect(() => {
    if (state.ad.pods.length > 0 && !state.ad.pods.some((pod) => pod.id === autoNodesPodId)) {
      setAutoNodesPodId(state.ad.pods[0].id);
    }
  }, [state.ad.pods, autoNodesPodId]);

  const autoBoundaryAssets = useMemo(
    () =>
      state.sources.filter(
        (asset) =>
          (asset.status ?? 'active') === 'active' &&
          (asset.kind === 'slate' ||
            asset.kind === 'bumper' ||
            asset.kind === 'promo' ||
            asset.id === state.metadataConfig.autoFillerAssetId ||
            (asset.tags ?? []).some((tag) => /continuidad|filler|relleno|bumper|slate/i.test(tag)))
      ),
    [state.sources, state.metadataConfig.autoFillerAssetId]
  );

  const openAutoNodes = () => {
    if (!activeProgram || activeDoc?.kind !== 'program') return;
    setAutoNodesError(null);
    setAutoNodesCount('1');
    setAutoNodesAtStart(false);
    setAutoNodesAtEnd(false);
    setAutoNodesBoundaryKind('pod');
    if (
      autoBoundaryAssets.length > 0 &&
      !autoBoundaryAssets.some((asset) => asset.id === autoNodesBoundaryAssetId)
    ) {
      setAutoNodesBoundaryAssetId(
        autoBoundaryAssets.find((asset) => asset.id === state.metadataConfig.autoFillerAssetId)?.id ??
          autoBoundaryAssets[0].id
      );
    }
    if (state.ad.pods.length > 0 && !state.ad.pods.some((pod) => pod.id === autoNodesPodId)) {
      setAutoNodesPodId(state.ad.pods[0].id);
    }
    setAutoNodesOpen(true);
  };

  const pickEvenly = <T,>(list: T[], count: number): T[] => {
    if (count <= 0 || list.length === 0) return [];
    if (count >= list.length) return list;
    if (count === 1) return [list[Math.floor(list.length / 2)]];
    const indices = new Set<number>();
    for (let i = 0; i < count; i += 1) {
      let idx = Math.round((i * (list.length - 1)) / (count - 1));
      while (indices.has(idx) && idx < list.length - 1) idx += 1;
      while (indices.has(idx) && idx > 0) idx -= 1;
      indices.add(idx);
    }
    return [...indices].sort((a, b) => a - b).map((idx) => list[idx]);
  };

  const applyAutoCutNodes = () => {
    if (!activeProgram || activeDoc?.kind !== 'program') return;
    const pod = state.ad.pods.find((candidate) => candidate.id === autoNodesPodId) ?? state.ad.pods[0];
    const cuts = findProgramInternalCuts(activeProgram, previewCues);
    const boundaryAsset =
      state.sources.find((asset) => asset.id === autoNodesBoundaryAssetId) ??
      state.sources.find((asset) => asset.id === state.metadataConfig.autoFillerAssetId) ??
      state.sources.find((asset) => asset.kind === 'slate');
    const wantBoundaries = autoNodesAtStart || autoNodesAtEnd;
    const needPod = cuts.length > 0 || (wantBoundaries && autoNodesBoundaryKind === 'pod');
    if (needPod && !pod) {
      setAutoNodesError('No hay tandas disponibles para insertar.');
      return;
    }
    if (wantBoundaries && autoNodesBoundaryKind === 'asset' && !boundaryAsset) {
      setAutoNodesError('No hay un activo de continuidad disponible.');
      return;
    }
    const parseCount = Math.round(Number(autoNodesCount) || 1);
    const count =
      cuts.length > 0 ? Math.max(1, Math.min(cuts.length, parseCount)) : 0;
    const chosen = cuts.length > 0 ? pickEvenly(cuts, count) : [];
    if (chosen.length === 0 && !wantBoundaries) {
      setAutoNodesError(
        cuts.length === 0
          ? 'El programa no tiene cortes internos libres. Puedes marcar «Al inicio» o «Al final».'
          : 'Indica al menos un nodo o marca inicio/fin.'
      );
      return;
    }
    const safePod = pod ?? state.ad.pods[0];
    const podTotal = safePod ? podItemsDurationSec(safePod) || safePod.targetDurationSec : 0;
    const podTarget = safePod ? Number(safePod.targetDurationSec) || 0 : 0;
    const podDur =
      Math.round(
        (podTarget > 0 ? Math.min(podTotal > 0 ? podTotal : podTarget, podTarget) : podTotal) * 1000
      ) / 1000;
    const nodeDuration = Math.max(5, Math.round(podTarget || podDur || 180));
    const fadeMs = normalizeFadeMs(state.metadataConfig.adBreakFadeDefaultMs ?? 0);
    const nextClipDrafts: Record<string, ClipDraft> = { ...clipDraftsRef.current };
    const nextClipBaselines: Record<string, ClipDraft> = { ...clipBaselinesRef.current };
    const manualItems = activeProgram.items
      .filter((item) => !item.autoGenerated)
      .map((item) => ({ ...item }));
    const autoItems = activeProgram.items
      .filter((item) => item.autoGenerated)
      .map((item) => ({ ...item }));
    const touchedAssets = new Set<string>();
    let programChanged = false;
    const makeNodeId = (nodes: CueNode[]) => {
      let id = `node-${Math.floor(10000 + Math.random() * 90000)}`;
      while (nodes.some((node) => node.id === id)) {
        id = `node-${Math.floor(10000 + Math.random() * 90000)}`;
      }
      return id;
    };
    for (const cut of chosen) {
      if (!safePod) continue;
      let nodeId: string | undefined;
      if (cut.assetId && cut.sourceAtSec != null) {
        let draft = nextClipDrafts[cut.assetId];
        if (!draft) {
          draft = clipDraftFromCue(cut.assetId, state.cues[cut.assetId]);
          nextClipBaselines[cut.assetId] = cloneClipDraft(draft);
        }
        const existing = draft.nodes.find((node) => Math.abs(node.atSec - cut.sourceAtSec!) <= 0.2);
        if (existing) {
          nodeId = existing.id;
        } else {
          nodeId = makeNodeId(draft.nodes);
          const node: CueNode = {
            id: nodeId,
            atSec: cut.sourceAtSec,
            type: 'ad_break',
            podId: safePod.id,
            durationSec: nodeDuration,
            scte35EventId: String(safePod.scte35.spliceEventId),
            note: safePod.name,
            enabledByDefault: true,
            ...(fadeMs > 0 ? { fadeMs } : {}),
          };
          draft = {
            ...draft,
            nodes: [...draft.nodes, node].sort((a, b) => a.atSec - b.atSec),
          };
          nextClipDrafts[cut.assetId] = draft;
          touchedAssets.add(cut.assetId);
        }
      }
      if ((cut.kind === 'seam' || cut.kind === 'clip-seam') && cut.beforeItemId) {
        const idx = manualItems.findIndex((item) => item.id === cut.beforeItemId);
        if (idx >= 0) {
          const item: ProgramContainer['items'][number] = {
            id: `studio-pod-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
            itemType: 'ad_pod',
            podId: safePod.id,
            title: safePod.name,
            durationSec: podDur,
            scteEmitCueOut: true,
            scteEmitCueIn: true,
            scteEventId: String(safePod.scte35.spliceEventId),
            ...(cut.kind === 'seam' && cut.assetId && nodeId
              ? { sourceNodeId: nodeId, sourceAssetId: cut.assetId }
              : {}),
            ...(fadeMs > 0 ? { fadeMs } : {}),
          };
          manualItems.splice(idx, 0, item);
          programChanged = true;
        }
      }
    }
    const makeBoundaryBlock = (): ProgramContainer['items'][number] | null => {
      if (autoNodesBoundaryKind === 'asset') {
        if (!boundaryAsset) return null;
        const assetDur = Math.max(1, Number(boundaryAsset.durationSec) || 0);
        return {
          id: `studio-boundary-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
          itemType: boundaryAsset.kind === 'bumper' ? 'bumper' : 'slate',
          assetId: boundaryAsset.id,
          title: boundaryAsset.title,
          durationSec: assetDur,
          inSec: 0,
          outSec: assetDur,
        };
      }
      if (!safePod) return null;
      return {
        id: `studio-pod-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        itemType: 'ad_pod',
        podId: safePod.id,
        title: safePod.name,
        durationSec: podDur,
        scteEmitCueOut: true,
        scteEmitCueIn: true,
        scteEventId: String(safePod.scte35.spliceEventId),
        ...(fadeMs > 0 ? { fadeMs } : {}),
      };
    };
    if (autoNodesAtStart) {
      const block = makeBoundaryBlock();
      if (block) {
        manualItems.unshift(block);
        programChanged = true;
      }
    }
    if (autoNodesAtEnd) {
      const block = makeBoundaryBlock();
      if (block) {
        manualItems.push(block);
        programChanged = true;
      }
    }
    if (touchedAssets.size === 0 && !programChanged) {
      setAutoNodesError('No se pudo insertar ningún nodo en los cortes seleccionados.');
      return;
    }
    const nextProgramItems = [...manualItems, ...autoItems];
    pushUndo({
      key: programKey(activeProgram.id),
      kind: 'program',
      snapshot: cloneProgram(activeProgram),
    });
    const nextProgram: ProgramContainer = {
      ...activeProgram,
      items: nextProgramItems,
      updatedAt: new Date().toISOString(),
    };
    setProgramDrafts((prev) => ({ ...prev, [activeProgram.id]: nextProgram }));
    if (touchedAssets.size > 0) {
      setClipDrafts(nextClipDrafts);
      setClipBaselines(nextClipBaselines);
    }
    setAutoNodesOpen(false);
    setAutoNodesError(null);
  };

  const handleTrimStart = (block: StudioBlock, edge: 'left' | 'right') => {
    if (!activeDoc || !model) return;
    setPlaying(false);
    if (activeDoc.kind === 'program' && activeProgram) {
      if (!block.itemId || block.kind !== 'content') return;
      trimSessionRef.current = {
        key: activeDoc.key,
        kind: 'program',
        block,
        edge,
        before: cloneProgram(activeProgram),
        fps: model.fps,
      };
    } else if (activeDoc.kind === 'clip' && activeClipDraft && activeClipAsset) {
      if (block.sourceStartSec == null || block.sourceEndSec == null) return;
      trimSessionRef.current = {
        key: activeDoc.key,
        kind: 'clip',
        block,
        edge,
        before: cloneClipDraft(activeClipDraft),
        assetDuration: activeClipAsset.durationSec,
        fps: model.fps,
      };
    } else {
      return;
    }
    setSelectedBlockId(block.id);
  };

  const handleTrimMove = (deltaSec: number) => {
    const session = trimSessionRef.current;
    if (!session) return;
    const id = docIdFromKey(session.key);
    if (session.kind === 'program') {
      const next = trimProgramItem(
        session.before as ProgramContainer,
        session.block.itemId as string,
        session.edge,
        deltaSec,
        session.block.fullDurationSec ?? session.block.durationSec,
        session.fps
      );
      session.after = next;
      setProgramDrafts((prev) => (prev[id] ? { ...prev, [id]: next } : prev));
    } else {
      if (session.block.sourceStartSec == null || session.block.sourceEndSec == null) return;
      const before = session.before as ClipDraft;
      const hiddenRanges = trimClipBlock(
        session.assetDuration ?? 0,
        before.hiddenRanges,
        { sourceStartSec: session.block.sourceStartSec, sourceEndSec: session.block.sourceEndSec },
        session.edge,
        deltaSec,
        session.fps
      );
      const next: ClipDraft = { ...before, hiddenRanges };
      session.after = next;
      setClipDrafts((prev) => (prev[id] ? { ...prev, [id]: next } : prev));
    }
  };

  const handleTrimEnd = () => {
    const session = trimSessionRef.current;
    trimSessionRef.current = null;
    if (!session || !session.after) return;
    if (sameJson(session.after, session.before)) return;
    pushUndo({ key: session.key, kind: session.kind, snapshot: session.before });
    if (session.kind === 'clip') setSelectedBlockId(null);
  };

  const saveDoc = async (docKey: string) => {
    if (saving || busy) return;
    const doc = docs.find((item) => item.key === docKey);
    if (!doc) return;
    if (doc.kind === 'program') {
      const draft = programDrafts[doc.id];
      if (!draft) return;
      const slots = state.grid.filter((slot) => slot.programId === doc.id);
      if (
        slots.length > 0 &&
        !window.confirm(
          'Este programa está en la parrilla. Guardar recompila la cola y puede afectar la emisión si está al aire. ¿Guardar igual?'
        )
      ) {
        return;
      }
      setSaving(true);
      setSaveStatus('Guardando…');
      try {
        for (const [assetId, clipDraft] of Object.entries(clipDrafts)) {
          const base = clipBaselines[assetId];
          if (base && !sameJson(clipDraft, base)) {
            await onSaveCues(
              assetId,
              clipDraft.segments,
              clipDraft.nodes,
              clipDraft.hiddenRanges,
              clipDraft.boundaries
            );
            setClipBaselines((prev) => ({ ...prev, [assetId]: cloneClipDraft(clipDraft) }));
          }
        }
        await onSaveProgram(draft);
        setProgramBaselines((prev) => ({ ...prev, [doc.id]: cloneProgram(draft) }));
        setSaveStatus('Guardado');
      } catch (error) {
        setSaveStatus(`Error: ${(error as Error).message}`);
      } finally {
        setSaving(false);
      }
    } else {
      const draft = clipDrafts[doc.id];
      if (!draft) return;
      setSaving(true);
      setSaveStatus('Guardando…');
      try {
        await onSaveCues(doc.id, draft.segments, draft.nodes, draft.hiddenRanges, draft.boundaries);
        setClipBaselines((prev) => ({ ...prev, [doc.id]: cloneClipDraft(draft) }));
        setSaveStatus('Guardado');
      } catch (error) {
        setSaveStatus(`Error: ${(error as Error).message}`);
      } finally {
        setSaving(false);
      }
    }
    window.setTimeout(() => setSaveStatus(null), 3000);
  };

  const discardActive = () => {
    if (!activeDoc) return;
    if (activeDoc.kind === 'program') {
      const base = programBaselines[activeDoc.id];
      if (base) setProgramDrafts((prev) => ({ ...prev, [activeDoc.id]: cloneProgram(base) }));
    } else {
      const base = clipBaselines[activeDoc.id];
      if (base) setClipDrafts((prev) => ({ ...prev, [activeDoc.id]: cloneClipDraft(base) }));
    }
    setUndoStack((prev) => prev.filter((entry) => entry.key !== activeDoc.key));
    setRedoStack((prev) => prev.filter((entry) => entry.key !== activeDoc.key));
    setSelectedBlockId(null);
  };

  const togglePlay = () => {
    if (!model) return;
    if (playing) {
      setPlaying(false);
      return;
    }
    if (playheadRef.current >= model.durationSec - 0.05) seekTo(0);
    setPlaying(true);
  };

  const stepFrame = (delta: number) => {
    setPlaying(false);
    const fps = model?.fps ?? 30;
    seekTo(playheadRef.current + delta / fps);
  };

  const compile = async () => {
    try {
      await onCompile();
    } catch (error) {
      setSaveStatus(`Error: ${(error as Error).message}`);
    }
  };

  const tabIcon = (doc: StudioDocTab) =>
    doc.kind === 'program' ? <Clapperboard className="h-3.5 w-3.5" /> : <Film className="h-3.5 w-3.5" />;
  const autoNodesResolvedCount = Math.max(
    1,
    Math.min(Math.max(1, programCuts.length), Math.round(Number(autoNodesCount) || 1))
  );
  const previewAutoCuts = autoNodesOpen ? pickEvenly(programCuts, autoNodesResolvedCount) : [];
  const autoNodesPod =
    state.ad.pods.find((pod) => pod.id === autoNodesPodId) ?? state.ad.pods[0] ?? null;
  const autoBoundaryAsset =
    autoBoundaryAssets.find((asset) => asset.id === autoNodesBoundaryAssetId) ??
    autoBoundaryAssets.find((asset) => asset.id === state.metadataConfig.autoFillerAssetId) ??
    autoBoundaryAssets[0] ??
    null;
  const canApplyAutoNodes = Boolean(
    activeProgram &&
      activeDoc?.kind === 'program' &&
      ((programCuts.length > 0 && autoNodesPod) ||
        ((autoNodesAtStart || autoNodesAtEnd) &&
          (autoNodesBoundaryKind === 'pod' ? Boolean(autoNodesPod) : Boolean(autoBoundaryAsset))))
  );

  return (
    <div className="flex h-full min-h-0 flex-col gap-2">
      <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 rounded-[3px] border border-slate-300 dark:border-[#232D3E] bg-[#DFE5EE] dark:bg-[#161D28] px-2 py-1">
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
          <span className="mr-1 inline-flex shrink-0 items-center gap-1 text-[10px] font-bold uppercase tracking-wider text-slate-700 dark:text-slate-200">
            <Clapperboard className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" /> Studio
          </span>
          {docs.map((doc) => {
            const active = doc.key === activeKey;
            return (
              <button
                key={doc.key}
                type="button"
                onClick={() => setActiveKey(doc.key)}
                className={`group inline-flex max-w-[220px] shrink-0 items-center gap-1.5 rounded-[2px] border px-2 py-1 text-left text-[10px] ${
                  active
                    ? 'border-[#2F6FED] bg-white font-semibold text-slate-900 shadow-sm dark:bg-[#1C2637] dark:text-white'
                    : 'border-transparent text-slate-600 hover:bg-white/60 dark:text-slate-300 dark:hover:bg-[#1B2433]'
                }`}
                title={doc.parentTitle ? `${doc.parentTitle} › ${doc.title}` : doc.title}
              >
                {tabIcon(doc)}
                <span className="truncate">
                  {doc.parentTitle ? `${doc.parentTitle} › ` : ''}
                  {doc.title}
                </span>
                {dirtyMap[doc.key] && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" title="Sin guardar" />}
                <span
                  role="button"
                  tabIndex={0}
                  onClick={(event) => {
                    event.stopPropagation();
                    closeDoc(doc.key);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      event.stopPropagation();
                      closeDoc(doc.key);
                    }
                  }}
                  className="ml-0.5 rounded p-0.5 text-slate-400 hover:bg-slate-200 hover:text-slate-900 dark:hover:bg-[#263244] dark:hover:text-white"
                  title="Cerrar documento"
                >
                  <X className="h-3 w-3" />
                </span>
              </button>
            );
          })}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1 text-[10px]">
          {saveStatus && <span className="mr-1 font-mono text-[9px] text-slate-500">{saveStatus}</span>}
          <button
            type="button"
            disabled={undoStack.length === 0}
            onClick={undo}
            title="Deshacer"
            className="rounded border border-slate-300 p-1 text-slate-700 hover:bg-white disabled:opacity-35 dark:border-[#2C384D] dark:text-slate-200 dark:hover:bg-[#1B2433]"
          >
            <Undo2 className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={redoStack.length === 0}
            onClick={redo}
            title="Rehacer"
            className="rounded border border-slate-300 p-1 text-slate-700 hover:bg-white disabled:opacity-35 dark:border-[#2C384D] dark:text-slate-200 dark:hover:bg-[#1B2433]"
          >
            <Redo2 className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={!activeDirty || saving || busy}
            onClick={() => activeDoc && void saveDoc(activeDoc.key)}
            className="inline-flex items-center gap-1 rounded bg-[#2F6FED] px-2 py-1 font-semibold text-white hover:bg-blue-500 disabled:opacity-40"
            title="Guardar documento activo"
          >
            <Save className="h-3.5 w-3.5" /> {saving ? 'Guardando…' : 'Guardar'}
          </button>
          <button
            type="button"
            disabled={!activeDirty || saving}
            onClick={discardActive}
            className="rounded border border-slate-300 px-2 py-1 font-semibold text-slate-700 hover:bg-white disabled:opacity-40 dark:border-[#2C384D] dark:text-slate-200 dark:hover:bg-[#1B2433]"
            title="Descartar cambios sin guardar"
          >
            Descartar
          </button>
          <button
            type="button"
            disabled={saving || busy}
            onClick={() => void compile()}
            className="rounded border border-slate-300 px-2 py-1 font-semibold text-slate-700 hover:bg-white disabled:opacity-40 dark:border-[#2C384D] dark:text-slate-200 dark:hover:bg-[#1B2433]"
            title="Compilar la parrilla"
          >
            Compilar
          </button>
        </div>
      </div>

      <div
        ref={gridRef}
        style={gridStyle}
        className={`grid min-h-0 flex-1 grid-cols-1 gap-2 overflow-hidden lg:grid-rows-[minmax(0,1fr)_300px] lg:gap-x-0 lg:gap-y-2 ${
          resizingPane ? 'select-none cursor-col-resize' : ''
        }`}
      >
        <div className="min-h-0 lg:col-start-1 lg:row-start-1">
          <StudioToolbox
            state={state}
            docs={docs}
            activeKey={activeKey}
            activeKind={activeDoc?.kind ?? null}
            onOpenProgram={openProgram}
            onOpenClip={(assetId) => openClip(assetId)}
            onAddAsset={handleAddAsset}
            onAddPod={handleAddPod}
          />
        </div>

        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Ajustar ancho de la caja de herramientas"
          title="Arrastra para ajustar el ancho; doble clic para restablecer"
          onPointerDown={(event) => beginPaneResize('left', event)}
          onDoubleClick={() => resetPaneWidth('left')}
          className={`hidden cursor-col-resize touch-none items-center justify-center lg:col-start-2 lg:row-start-1 lg:flex ${
            resizingPane === 'left' ? 'bg-[#2F6FED]/25' : 'hover:bg-slate-200/70 dark:hover:bg-[#1B2433]'
          }`}
        >
          <div className="h-12 w-1 rounded-full bg-slate-400/70 dark:bg-slate-600" />
        </div>

        <div className="min-h-0 lg:col-start-3 lg:row-start-1">
          <StudioViewer
            asset={playbackAsset}
            sourceTime={playback?.sourceTime}
            playheadSec={playheadSec}
            durationSec={model?.durationSec ?? 0}
            fps={model?.fps ?? 30}
            playing={playing}
            muted={muted}
            activeBlock={playback?.block ?? null}
            onTogglePlay={togglePlay}
            onStepFrame={stepFrame}
            onToggleMute={() => setMuted((value) => !value)}
          />
        </div>

        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Ajustar ancho del inspector"
          title="Arrastra para ajustar el ancho; doble clic para restablecer"
          onPointerDown={(event) => beginPaneResize('right', event)}
          onDoubleClick={() => resetPaneWidth('right')}
          className={`hidden cursor-col-resize touch-none items-center justify-center lg:col-start-4 lg:row-start-1 lg:flex ${
            resizingPane === 'right' ? 'bg-[#2F6FED]/25' : 'hover:bg-slate-200/70 dark:hover:bg-[#1B2433]'
          }`}
        >
          <div className="h-12 w-1 rounded-full bg-slate-400/70 dark:bg-slate-600" />
        </div>

        <div className="min-h-0 lg:col-start-5 lg:row-start-1">
          <StudioInspector
            state={state}
            activeDoc={activeDoc}
            activeProgram={activeProgram}
            activeClipDraft={activeClipDraft}
            activeClipAsset={activeClipAsset}
            model={model}
            playheadSec={playheadSec}
            selectedBlock={selectedBlock}
            dirty={activeDirty}
            tool={tool}
            snap={snap}
            onToolChange={setTool}
            onSnapToggle={() => setSnap((value) => !value)}
            onOpenNested={openNestedBlock}
            onBackToParent={() => {
              if (activeDoc?.parentKey) setActiveKey(activeDoc.parentKey);
            }}
            onDeleteBlock={handleDeleteBlock}
            onResetBlockTrim={handleResetBlockTrim}
            onResetClipCuts={handleResetClipCuts}
            onChangeTandaPod={handleChangeTandaPod}
            onSetTandaDuration={handleSetTandaDuration}
            onHideTanda={handleHideTanda}
            onRestoreHiddenTanda={handleRestoreHiddenTanda}
            onInsertPod={handleInsertPod}
            onSetBlockFade={handleSetBlockFade}
            onSetProgramTargetMinutes={handleSetProgramTargetMinutes}
            onAddClipNode={handleAddClipNode}
            onUpdateClipNode={handleUpdateClipNode}
            onDeleteClipNode={handleDeleteClipNode}
            onOpenAutoNodes={activeDoc?.kind === 'program' ? openAutoNodes : undefined}
          />
        </div>

        <div className="h-[300px] min-h-0 lg:col-span-5 lg:col-start-1 lg:row-start-2 lg:h-auto">
          {model ? (
            <StudioTimeline
              model={model}
              playheadSec={playheadSec}
              pxPerSec={pxPerSec}
              fitToken={fitToken}
              snap={snap}
              selectedBlockId={selectedBlockId}
              onPxPerSecChange={setPxPerSec}
              onFit={() => setFitToken((value) => value + 1)}
              onSelectBlock={(block) => setSelectedBlockId(block?.id ?? null)}
              onOpenBlock={openNestedBlock}
              onSeek={seekTo}
              onTrimStart={handleTrimStart}
              onTrimMove={handleTrimMove}
              onTrimEnd={handleTrimEnd}
              onOpenAutoNodes={activeDoc?.kind === 'program' ? openAutoNodes : undefined}
              internalCutsAvailable={activeDoc?.kind === 'program' ? programCuts.length : undefined}
            />
          ) : (
            <div className="flex h-full items-center justify-center rounded-[3px] border border-dashed border-slate-300 text-[11px] text-slate-500 dark:border-[#2C384D] dark:text-slate-400">
              Abre un programa o un clip desde la caja de herramientas para comenzar.
            </div>
          )}
        </div>
      </div>

      {autoNodesOpen && activeDoc?.kind === 'program' && activeProgram && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
          onPointerDown={() => setAutoNodesOpen(false)}
        >
          <div
            className="w-full max-w-md rounded-[4px] border border-slate-300 bg-white p-3 text-[11px] text-slate-800 shadow-2xl dark:border-[#2C384D] dark:bg-[#131820] dark:text-slate-100"
            onPointerDown={(event) => event.stopPropagation()}
          >
            <div className="mb-2 flex items-start justify-between gap-2">
              <div>
                <div className="text-xs font-bold">Agregar nodos y bloques</div>
                <div className="mt-0.5 text-[10px] text-slate-500 dark:text-slate-400">
                  Programa «{activeProgram.title}» · {programCuts.length} corte(s) interno(s) disponible(s).
                  Puedes repartir nodos entre cortes libres y/o agregar bloques al inicio o al final.
                </div>
              </div>
              <button
                type="button"
                onClick={() => setAutoNodesOpen(false)}
                className="rounded p-1 text-slate-500 hover:bg-slate-100 dark:hover:bg-[#1B2433]"
                title="Cerrar"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>

            <div className="space-y-2">
              <div className="grid grid-cols-2 gap-2 rounded border border-slate-200 p-2 dark:border-[#232D3E]">
                <label className="flex items-center gap-1.5 text-[10px] font-semibold text-slate-700 dark:text-slate-200">
                  <input
                    type="checkbox"
                    checked={autoNodesAtStart}
                    onChange={(event) => setAutoNodesAtStart(event.target.checked)}
                  />
                  Al inicio (intro)
                </label>
                <label className="flex items-center gap-1.5 text-[10px] font-semibold text-slate-700 dark:text-slate-200">
                  <input
                    type="checkbox"
                    checked={autoNodesAtEnd}
                    onChange={(event) => setAutoNodesAtEnd(event.target.checked)}
                  />
                  Al final (outro / cierre)
                </label>
                {(autoNodesAtStart || autoNodesAtEnd) && (
                  <>
                    <label className="block space-y-0.5 text-[10px] text-slate-600 dark:text-slate-300">
                      <span>Qué insertar en inicio/fin</span>
                      <select
                        value={autoNodesBoundaryKind}
                        onChange={(event) =>
                          setAutoNodesBoundaryKind(event.target.value as 'pod' | 'asset')
                        }
                        className="w-full rounded border border-slate-300 bg-white px-1.5 py-1 text-[10px] text-slate-800 outline-none focus:border-blue-500 dark:border-[#2C384D] dark:bg-[#0F141C] dark:text-slate-200"
                      >
                        <option value="pod">Tanda seleccionada</option>
                        <option value="asset">Continuidad / bumper / slate</option>
                      </select>
                    </label>
                    {autoNodesBoundaryKind === 'asset' && (
                      <label className="block space-y-0.5 text-[10px] text-slate-600 dark:text-slate-300">
                        <span>Activo de continuidad</span>
                        <select
                          value={autoBoundaryAsset?.id ?? ''}
                          onChange={(event) => setAutoNodesBoundaryAssetId(event.target.value)}
                          className="w-full rounded border border-slate-300 bg-white px-1.5 py-1 text-[10px] text-slate-800 outline-none focus:border-blue-500 dark:border-[#2C384D] dark:bg-[#0F141C] dark:text-slate-200"
                        >
                          {autoBoundaryAssets.map((asset) => (
                            <option key={asset.id} value={asset.id}>
                              {asset.title} · {formatDuration(asset.durationSec)} · {asset.kind}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                  </>
                )}
                <div className="col-span-2 text-[9px] leading-relaxed text-slate-500 dark:text-slate-400">
                  Ideal para intros/outros: se insertan como bloque al principio o al final del programa, sin
                  tocar los nodos internos del clip. Para continuidad elige un bumper, slate o promo del
                  catálogo.
                </div>
              </div>

              <label className="block space-y-0.5 text-[10px] text-slate-600 dark:text-slate-300">
                <span>
                  {programCuts.length > 0
                    ? `Nodos en cortes internos (1–${programCuts.length})`
                    : 'Nodos en cortes internos (sin cortes libres)'}
                </span>
                <input
                  type="number"
                  min={1}
                  max={Math.max(1, programCuts.length)}
                  step={1}
                  disabled={programCuts.length === 0}
                  value={autoNodesCount}
                  onChange={(event) => setAutoNodesCount(event.target.value)}
                  className="w-full rounded border border-slate-300 bg-white px-1.5 py-1 text-[10px] text-slate-800 outline-none focus:border-blue-500 disabled:opacity-40 dark:border-[#2C384D] dark:bg-[#0F141C] dark:text-slate-200"
                />
              </label>
              {programCuts.length === 0 && (
                <div className="rounded border border-dashed border-slate-300 px-2 py-1.5 text-[10px] text-slate-500 dark:border-[#2C384D]">
                  No hay cortes internos libres (los que ya tienen nodo o bloque no se duplican). Aún puedes
                  agregar un bloque al inicio o al final.
                </div>
              )}
              <label className="block space-y-0.5 text-[10px] text-slate-600 dark:text-slate-300">
                <span>Tanda para los cortes internos</span>
                <select
                  value={autoNodesPod?.id ?? ''}
                  onChange={(event) => setAutoNodesPodId(event.target.value)}
                  className="w-full rounded border border-slate-300 bg-white px-1.5 py-1 text-[10px] text-slate-800 outline-none focus:border-blue-500 dark:border-[#2C384D] dark:bg-[#0F141C] dark:text-slate-200"
                >
                  {state.ad.pods.map((pod) => (
                    <option key={pod.id} value={pod.id}>
                      {pod.name} · {formatDuration(podItemsDurationSec(pod) || pod.targetDurationSec)} ·{' '}
                      {pod.items.length} spots
                    </option>
                  ))}
                </select>
              </label>
              {programCuts.length > 0 && previewAutoCuts.length > 0 && (
                <div className="max-h-36 space-y-0.5 overflow-y-auto rounded border border-slate-200 p-1.5 dark:border-[#232D3E]">
                  <div className="mb-1 font-mono text-[9px] uppercase text-slate-500">
                    Cortes internos seleccionados:
                  </div>
                  {previewAutoCuts.map((cut) => (
                    <div key={cut.key} className="flex items-center justify-between gap-2 text-[10px]">
                      <span className="truncate text-slate-700 dark:text-slate-200">{cut.label}</span>
                      <span className="shrink-0 font-mono text-[9px] text-slate-500">
                        {formatDuration(cut.programAtSec)}
                      </span>
                    </div>
                  ))}
                  {programCuts.length > previewAutoCuts.length && (
                    <div className="pt-0.5 font-mono text-[9px] text-slate-500">
                      + {programCuts.length - previewAutoCuts.length} corte(s) libres sin usar
                    </div>
                  )}
                </div>
              )}
              {autoNodesError && (
                <div className="rounded border border-rose-300 bg-rose-50 px-2 py-1 text-[10px] text-rose-700 dark:border-rose-800 dark:bg-rose-950/30 dark:text-rose-300">
                  {autoNodesError}
                </div>
              )}
              <div className="flex justify-end gap-1.5 pt-1">
                <button
                  type="button"
                  onClick={() => setAutoNodesOpen(false)}
                  className="rounded border border-slate-300 px-2.5 py-1 text-[10px] font-semibold text-slate-700 hover:bg-slate-100 dark:border-[#2C384D] dark:text-slate-200 dark:hover:bg-[#1B2433]"
                >
                  Cancelar
                </button>
                <button
                  type="button"
                  disabled={!canApplyAutoNodes}
                  onClick={applyAutoCutNodes}
                  className="rounded bg-[#2F6FED] px-2.5 py-1 text-[10px] font-semibold text-white hover:bg-blue-500 disabled:opacity-40"
                >
                  Agregar
                </button>
              </div>
              <div className="text-[9px] leading-relaxed text-slate-500 dark:text-slate-400">
                Los nodos internos se crean en el clip (visibles también en Marcador y Programas) y, en
                fronteras entre capítulos, su bloque de tanda en el programa. Inicio/fin son bloques del
                programa. Después pulsa Guardar en el programa.
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
