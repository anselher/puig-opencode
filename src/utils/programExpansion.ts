import type {
  AdPod,
  ContentRating,
  CueNode,
  GridSlot,
  MediaAsset,
  MetadataConfig,
  PlayoutQueueItem,
  ProgramContainer,
  ProgramSlotItem,
  VodCueMap,
} from '../types/playout.ts';
import { isAdBreakNode } from './cueNodes.ts';
import {
  effectiveNodeTanda,
  nodePodLimitSec,
  podInstanceLimitSec,
  podItemsDurationSec,
  slicePodItemsForDuration,
} from './programTandas.ts';

export type ExpandedBlockState =
  | 'active'
  | 'disabled'
  | 'inside_hidden'
  | 'out_of_range'
  | 'on_boundary'
  | 'missing_pod'
  | 'missing_asset';

export type ExpandedGroupKind = 'content' | 'node' | 'pod' | 'slate' | 'bumper' | 'promo';
export type ExpandedBlockKind = 'program_clip' | 'virtual_segment' | 'ad_creative' | 'promo' | 'bumper' | 'slate_filler';

export interface ExpandedScte35 {
  signal: 'CUE-OUT' | 'CUE-IN' | 'NONE';
  eventId?: string;
  upid?: string;
  availSec?: number;
}

export interface ExpandedBlock {
  /** Suffix id; the queue builder prefixes `q-${slot.id}-`. Matches legacy ids for valid data. */
  id: string;
  groupId: string;
  groupKind: ExpandedGroupKind;
  kind: ExpandedBlockKind;
  sourceItemId: string;
  sourceNodeId?: string;
  podId?: string;
  assetId: string;
  slug: string;
  filePath: string;
  title: string;
  inSec: number;
  outSec: number;
  /** Actual seconds emitted after hidden removal and optional slot trim. 0 if not emitted. */
  durationSec: number;
  nominalDurationSec: number;
  state: ExpandedBlockState;
  rating: ContentRating;
  scte35?: ExpandedScte35;
  trimmed?: boolean;
}

export type ProgramIssueCode =
  | 'missing_pod'
  | 'missing_asset'
  | 'node_in_hidden'
  | 'node_out_of_range'
  | 'node_on_boundary'
  | 'missing_filler'
  | 'overflow'
  | 'invalid_pod_block';

export interface ProgramIssue {
  code: ProgramIssueCode;
  severity: 'error' | 'warning';
  message: string;
  itemId?: string;
  nodeId?: string;
  podId?: string;
  assetId?: string;
  atSec?: number;
}

export interface ExpandedGroup {
  id: string;
  kind: ExpandedGroupKind;
  title: string;
  blocks: ExpandedBlock[];
  durationSec: number;
  state: ExpandedBlockState;
  itemId: string;
  nodeId?: string;
  podId?: string;
}

export interface ExpandedProgram {
  programId: string;
  programTitle: string;
  blocks: ExpandedBlock[];
  groups: ExpandedGroup[];
  contentSec: number;
  nodesSec: number;
  breaksSec: number;
  totalSec: number;
  targetSec: number;
  fillerSec: number;
  overflowSec: number;
  issues: ProgramIssue[];
  hasBlockingIssues: boolean;
}

export interface ExpansionContext {
  assets: MediaAsset[];
  pods: AdPod[];
  cues: VodCueMap;
  metadataConfig: MetadataConfig;
  /** If set, apply the same end-of-slot trim as the compiler. Omit for the full builder duration. */
  remainingSlotSec?: number;
}

export interface QueueBuildContext extends ExpansionContext {
  slot: GridSlot;
  program: ProgramContainer;
}

function roundSec(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Math.round(val * 1000) / 1000;
}

function formatClock(totalSeconds: number): string {
  const normalized = ((Math.floor(totalSeconds) % 86400) + 86400) % 86400;
  const h = Math.floor(normalized / 3600);
  const m = Math.floor((normalized % 3600) / 60);
  const s = normalized % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function mapPodRole(role: 'commercial' | 'promo' | 'bumper' | 'slate'): ExpandedBlockKind {
  if (role === 'commercial') return 'ad_creative';
  if (role === 'slate') return 'slate_filler';
  return role;
}

function podDurationSec(pod: AdPod | undefined, fallbackSec: number): number {
  if (!pod) return fallbackSec;
  return roundSec(pod.items.reduce((sum, item) => sum + item.durationSec, 0));
}

function buildGroups(blocks: ExpandedBlock[], titles: Map<string, string>): ExpandedGroup[] {
  const groups: ExpandedGroup[] = [];
  const seen = new Map<string, number>();
  let current: ExpandedGroup | null = null;

  const finish = () => {
    if (!current) return;
    current.durationSec = roundSec(current.durationSec);
    if (current.blocks.some((block) => block.durationSec > 0)) {
      current.state = 'active';
    } else {
      const priority: ExpandedBlockState[] = [
        'disabled',
        'inside_hidden',
        'on_boundary',
        'out_of_range',
        'missing_pod',
        'missing_asset',
      ];
      current.state = priority.find((state) => current!.blocks.some((block) => block.state === state)) ?? 'active';
    }
    groups.push(current);
    current = null;
  };

  for (const block of blocks) {
    if (!current || current.id !== block.groupId) {
      finish();
      const occurrence = (seen.get(block.groupId) ?? 0) + 1;
      seen.set(block.groupId, occurrence);
      current = {
        id: occurrence === 1 ? block.groupId : `${block.groupId}::${occurrence}`,
        kind: block.groupKind,
        title: titles.get(block.groupId) ?? block.title,
        blocks: [],
        durationSec: 0,
        state: 'active',
        itemId: block.sourceItemId,
        nodeId: block.sourceNodeId,
        podId: block.podId,
      };
    }
    current.blocks.push(block);
    current.durationSec = roundSec(current.durationSec + block.durationSec);
    if (!current.nodeId && block.sourceNodeId) current.nodeId = block.sourceNodeId;
    if (!current.podId && block.podId) current.podId = block.podId;
  }
  finish();

  return groups;
}

/**
 * Recorta una lista de tramos visibles [start,end] (en tiempo de fuente) desde
 * el inicio y el final de su salida concatenada. Se usa tanto en la vista de
 * STUDIO como en el compilador de la cola para que ambos apliquen el mismo
 * recorte no destructivo del programa.
 */
export function applyInstanceTrimToSpans(
  spans: Array<{ start: number; end: number }>,
  trimStartSec: number,
  trimEndSec: number
): Array<{ start: number; end: number }> {
  const trimStart = Math.max(0, roundSec(Number(trimStartSec) || 0));
  const trimEnd = Math.max(0, roundSec(Number(trimEndSec) || 0));
  if ((trimStart <= 0.001 && trimEnd <= 0.001) || spans.length === 0) {
    return spans.map((span) => ({ ...span }));
  }
  const totalVisible = roundSec(spans.reduce((sum, span) => sum + (span.end - span.start), 0));
  const out: Array<{ start: number; end: number }> = [];
  let cutStart = Math.min(trimStart, Math.max(0, totalVisible - 0.04));
  for (const span of spans) {
    let start = span.start;
    const end = span.end;
    if (cutStart > 0.0005) {
      const cut = Math.min(cutStart, end - start);
      start = roundSec(start + cut);
      cutStart = roundSec(cutStart - cut);
    }
    if (end - start >= 0.04) out.push({ start, end: roundSec(end) });
  }
  let cutEnd = Math.min(
    trimEnd,
    Math.max(0, roundSec(totalVisible - Math.min(trimStart, totalVisible) - 0.04))
  );
  for (let i = out.length - 1; i >= 0 && cutEnd > 0.0005; i -= 1) {
    const span = out[i];
    const cut = Math.min(cutEnd, span.end - span.start);
    span.end = roundSec(span.end - cut);
    cutEnd = roundSec(cutEnd - cut);
    if (span.end - span.start < 0.04) out.splice(i, 1);
  }
  return out;
}

export interface ResolvedSourcePod {
  assetId: string;
  node: CueNode;
  pod: AdPod;
}

/**
 * Un bloque `ad_pod` creado desde un nodo de frontera debe seguir la tanda que
 * el nodo tiene ahora. El bloque guardaba una copia de `podId`/duración al
 * insertarse; si después se cambia la tanda del nodo, la copia quedaba vieja y
 * la parrilla seguía emitiendo la tanda anterior. Aquí se resuelve el nodo real.
 */
export function resolveSourceNodePod(
  item: ProgramSlotItem,
  cues: VodCueMap,
  pods: AdPod[]
): ResolvedSourcePod | null {
  if (!item.sourceNodeId) return null;
  const entries: Array<[string, VodCueMap[string]]> = item.sourceAssetId && cues[item.sourceAssetId]
    ? [[item.sourceAssetId, cues[item.sourceAssetId]]]
    : Object.entries(cues);
  for (const [assetId, entry] of entries) {
    const node = entry?.nodes.find((candidate) => candidate.id === item.sourceNodeId);
    if (!node) continue;
    if (!isAdBreakNode(node) || !node.podId) return null;
    const pod = pods.find((candidate) => candidate.id === node.podId);
    return pod ? { assetId, node, pod } : null;
  }
  return null;
}

/** Actualiza los bloques de frontera para que apunten a la tanda actual del nodo. */
export function reconcileBoundaryPodItems(
  program: ProgramContainer,
  cues: VodCueMap,
  pods: AdPod[]
): ProgramContainer {
  let changed = false;
  const linkedNodeFor = (
    item: ProgramSlotItem
  ): { assetId: string; node: CueNode; pod?: AdPod } | null => {
    if (!item.sourceNodeId) return null;
    const entries: Array<[string, VodCueMap[string]]> = item.sourceAssetId && cues[item.sourceAssetId]
      ? [[item.sourceAssetId, cues[item.sourceAssetId]]]
      : Object.entries(cues);
    for (const [assetId, entry] of entries) {
      const node = entry?.nodes?.find((candidate) => candidate.id === item.sourceNodeId);
      if (!node) continue;
      const pod =
        isAdBreakNode(node) && node.podId
          ? pods.find((candidate) => candidate.id === node.podId)
          : undefined;
      return { assetId, node, pod };
    }
    return null;
  };
  const items = (program.items ?? []).map((item) => {
    if (!item.sourceNodeId) return item;
    if (item.itemType === 'ad_pod' && item.podOverrideId) return item;

    // Un bloque de frontera creado como slate y cuyo nodo el operador cambió a
    // Ad Break en el Marcador debe convertirse en tanda, no quedar congelado
    // como slate de 180 s.
    if (item.itemType === 'slate') {
      const linked = linkedNodeFor(item);
      if (!linked?.pod) return item;
      const noteIsSlate = Boolean(linked.node.note && /slate|relleno/i.test(linked.node.note));
      const title = noteIsSlate ? linked.pod.name : linked.node.note ?? linked.pod.name;
      const fullDur = podItemsDurationSec(linked.pod) || linked.pod.targetDurationSec;
      const customLimit = podInstanceLimitSec(item, linked.pod);
      const {
        assetId: _assetId,
        inSec: _inSec,
        outSec: _outSec,
        ...rest
      } = item;
      const next: ProgramSlotItem = {
        ...rest,
        itemType: 'ad_pod',
        podId: linked.pod.id,
        title,
        durationSec: customLimit ?? fullDur,
        scteEmitCueOut: item.scteEmitCueOut ?? true,
        scteEmitCueIn: item.scteEmitCueIn ?? true,
        scteEventId: String(linked.pod.scte35.spliceEventId),
        sourceAssetId: item.sourceAssetId ?? linked.assetId,
      };
      changed = true;
      return next;
    }

    if (item.itemType !== 'ad_pod') return item;
    const linked = linkedNodeFor(item);
    if (!linked?.pod) return item;
    const noteIsSlate = Boolean(linked.node.note && /slate|relleno/i.test(linked.node.note));
    const title = noteIsSlate ? linked.pod.name : linked.node.note ?? linked.pod.name;
    const fullDur = podItemsDurationSec(linked.pod) || linked.pod.targetDurationSec;
    const customLimit = podInstanceLimitSec(item, linked.pod);
    const next: ProgramSlotItem = {
      ...item,
      podId: linked.pod.id,
      durationSec: customLimit ?? fullDur,
      title,
      scteEventId: String(linked.pod.scte35.spliceEventId),
      sourceAssetId: item.sourceAssetId ?? linked.assetId,
    };
    if (
      next.podId !== item.podId ||
      next.durationSec !== item.durationSec ||
      next.title !== item.title ||
      next.scteEventId !== item.scteEventId ||
      next.sourceAssetId !== item.sourceAssetId
    ) {
      changed = true;
    }
    return next;
  });
  return changed ? { ...program, items } : program;
}

export function expandProgram(program: ProgramContainer, ctx: ExpansionContext): ExpandedProgram {
  const assetMap = new Map(ctx.assets.map((asset) => [asset.id, asset]));
  const podMap = new Map(ctx.pods.map((pod) => [pod.id, pod]));
  const trim = ctx.metadataConfig.overflowPolicy === 'trim';
  const totalSlotSec = typeof ctx.remainingSlotSec === 'number' ? Math.max(0, ctx.remainingSlotSec) : undefined;

  const blocks: ExpandedBlock[] = [];
  const issues: ProgramIssue[] = [];
  const groupTitles = new Map<string, string>();
  let emittedSec = 0;

  const remainingNow = (): number => {
    if (totalSlotSec === undefined) return Infinity;
    return Math.max(0, roundSec(totalSlotSec - emittedSec));
  };

  const applyTrim = (desiredSec: number): number => {
    const desired = roundSec(desiredSec);
    if (!trim) return desired;
    return roundSec(Math.min(desired, remainingNow()));
  };

  const addBlock = (block: ExpandedBlock, groupTitle: string, emitted: boolean): void => {
    blocks.push(block);
    if (!groupTitles.has(block.groupId)) groupTitles.set(block.groupId, groupTitle);
    if (emitted) emittedSec = roundSec(emittedSec + block.durationSec);
  };

  const addDiagnostic = (block: ExpandedBlock, groupTitle: string): void => {
    addBlock(block, groupTitle, false);
  };

  const makeNodeStateBlock = (
    item: ProgramSlotItem,
    node: CueNode,
    state: ExpandedBlockState
  ): ExpandedBlock => {
    const eff = effectiveNodeTanda(item, node);
    const pod = eff.isAd && eff.podId ? podMap.get(eff.podId) : undefined;
    return {
      id: `${item.id}-state-${node.id}`,
      groupId: `group-node-${item.id}-${node.id}`,
      groupKind: 'node',
      kind: 'slate_filler',
      sourceItemId: item.id,
      sourceNodeId: node.id,
      podId: eff.podId,
      assetId: ctx.metadataConfig.autoFillerAssetId,
      slug: 'slate-margarita',
      filePath: '',
      title: node.note ?? 'Nodo Slate / Relleno',
      inSec: 0,
      outSec: 0,
      durationSec: 0,
      nominalDurationSec: pod
        ? nodePodLimitSec(eff, pod, node.durationSec) ?? podDurationSec(pod, node.durationSec)
        : eff.durationOverrideSec ?? node.durationSec,
      state,
      rating: program.rating,
    };
  };

  const emitNodeBlocks = (item: ProgramSlotItem, node: CueNode): void => {
    const groupId = `group-node-${item.id}-${node.id}`;
    const eff = effectiveNodeTanda(item, node);
    const pod = eff.isAd && eff.podId ? podMap.get(eff.podId) : undefined;
    if (eff.isAd && pod) {
      const groupTitle = eff.podOverride ? pod.name : node.note ?? pod.name ?? 'Nodo Tanda';
      const limit = nodePodLimitSec(eff, pod, node.durationSec);
      const spots = slicePodItemsForDuration(pod, limit);
      const nodePodEmittedSec =
        roundSec(spots.reduce((sum, spot) => sum + spot.nominalSec, 0)) || pod.targetDurationSec;
      for (let pIdx = 0; pIdx < spots.length; pIdx++) {
        const { podItem, nominalSec } = spots[pIdx];
        const podAsset = assetMap.get(podItem.assetId);
        const actualDur = applyTrim(nominalSec);
        if (actualDur < 0.04) continue;

        const isFirst = pIdx === 0;
        const isLast = pIdx === spots.length - 1;
        const signal: 'CUE-OUT' | 'CUE-IN' | 'NONE' =
          pod.scte35.enabled && (isFirst || isLast)
            ? isFirst
              ? 'CUE-OUT'
              : 'CUE-IN'
            : 'NONE';

        const block: ExpandedBlock = {
          id: `${node.id}-${pIdx}`,
          groupId,
          groupKind: 'node',
          kind: mapPodRole(podItem.role),
          sourceItemId: item.id,
          sourceNodeId: node.id,
          podId: pod.id,
          assetId: podAsset?.id ?? podItem.assetId,
          slug: podAsset?.slug ?? 'ad-spot',
          filePath: podAsset?.filePath ?? '',
          title: podItem.title,
          inSec: 0,
          outSec: actualDur,
          durationSec: actualDur,
          nominalDurationSec: podItem.durationSec,
          state: podAsset ? 'active' : 'missing_asset',
          rating: program.rating,
          trimmed: actualDur < podItem.durationSec - 0.0005,
          scte35:
            signal !== 'NONE'
              ? {
                  signal,
                  // El id de evento pertenece a la tanda (avail), no al nodo: es
                  // el que usan la parrilla, el adserver y `/api/onair`. Antes
                  // el nodo guardaba una copia (p. ej. 4300) que quedaba obsoleta
                  // frente al 4500 de la tanda y partía el mismo corte en dos
                  // identidades distintas.
                  eventId: String(pod.scte35.spliceEventId),
                  upid: pod.scte35.upid,
                  availSec: nodePodEmittedSec,
                }
              : undefined,
        };
        addBlock(block, groupTitle, true);
        if (!podAsset) {
          issues.push({
            code: 'missing_asset',
            severity: 'warning',
            message: `Asset ${podItem.assetId} no encontrado en el nodo ${node.id}; se emite con el id del pod.`,
            itemId: item.id,
            nodeId: node.id,
            podId: pod.id,
            assetId: podItem.assetId,
            atSec: node.atSec,
          });
        }
      }
      return;
    }

    const slateAsset = assetMap.get(ctx.metadataConfig.autoFillerAssetId);
    const effectiveNodeDur = eff.durationOverrideSec ?? node.durationSec;
    const actualDur = applyTrim(effectiveNodeDur);
    if (actualDur < 0.04) return;

    const adBreakFallback = eff.isAd;
    if (adBreakFallback) {
      issues.push({
        code: 'missing_pod',
        severity: 'warning',
        message: `Tanda no encontrada para el nodo ${node.id}: se emitirá slate de ${actualDur}s.`,
        itemId: item.id,
        nodeId: node.id,
        podId: eff.podId,
        atSec: node.atSec,
      });
    } else if (!slateAsset) {
      issues.push({
        code: 'missing_filler',
        severity: 'warning',
        message: `Asset de relleno ${ctx.metadataConfig.autoFillerAssetId} no encontrado para el nodo ${node.id}.`,
        itemId: item.id,
        nodeId: node.id,
        assetId: ctx.metadataConfig.autoFillerAssetId,
        atSec: node.atSec,
      });
    }

    const block: ExpandedBlock = {
      id: `${node.id}`,
      groupId,
      groupKind: 'slate',
      kind: 'slate_filler',
      sourceItemId: item.id,
      sourceNodeId: node.id,
      podId: eff.podId,
      assetId: slateAsset?.id ?? 'asset-slate-margarita',
      slug: slateAsset?.slug ?? 'slate-margarita',
      filePath: slateAsset?.filePath ?? '',
      title: node.note ?? 'Nodo Slate / Relleno',
      inSec: 0,
      outSec: actualDur,
      durationSec: actualDur,
      nominalDurationSec: effectiveNodeDur,
      state: adBreakFallback ? 'missing_pod' : slateAsset ? 'active' : 'missing_asset',
      rating: program.rating,
    };
    addBlock(block, node.note ?? 'Nodo Slate / Relleno', true);
  };

  /**
   * A boundary block only resolves the node for the two appearances it sits
   * between. The same clip may appear again later and must still fire the node
   * there (unless disabled for that occurrence).
   */
  const explicitBoundaryByItemId = new Map<string, Set<string>>();
  for (let boundaryIdx = 1; boundaryIdx < program.items.length - 1; boundaryIdx++) {
    const block = program.items[boundaryIdx];
    if (!block.sourceNodeId) continue;
    const prev = program.items[boundaryIdx - 1];
    const next = program.items[boundaryIdx + 1];
    for (const neighbour of [prev, next]) {
      if (!neighbour) continue;
      const set = explicitBoundaryByItemId.get(neighbour.id) ?? new Set<string>();
      set.add(block.sourceNodeId);
      explicitBoundaryByItemId.set(neighbour.id, set);
    }
  }
  const boundaryNodeKeys = new Set<string>();
  for (let boundaryIdx = 0; boundaryIdx < program.items.length - 1; boundaryIdx++) {
    const leftItem = program.items[boundaryIdx];
    const rightItem = program.items[boundaryIdx + 1];
    if (!leftItem.assetId || leftItem.assetId !== rightItem.assetId) continue;
    if (
      (leftItem.itemType !== 'asset' && leftItem.itemType !== 'virtual_segment') ||
      (rightItem.itemType !== 'asset' && rightItem.itemType !== 'virtual_segment')
    ) {
      continue;
    }
    const resolveSpan = (entry: ProgramSlotItem): { inSec: number; outSec: number } => {
      const cueEntry = entry.assetId ? ctx.cues[entry.assetId] : undefined;
      const segment =
        entry.segmentId && cueEntry
          ? cueEntry.segments.find((candidate) => candidate.id === entry.segmentId)
          : undefined;
      const start = roundSec(entry.inSec ?? segment?.inSec ?? 0);
      const end = roundSec(entry.outSec ?? segment?.outSec ?? start + entry.durationSec);
      return { inSec: start, outSec: end };
    };
    const leftSpan = resolveSpan(leftItem);
    const rightSpan = resolveSpan(rightItem);
    if (Math.abs(leftSpan.outSec - rightSpan.inSec) > 0.04) continue;
    boundaryNodeKeys.add(`${leftItem.assetId}:${Math.round(leftSpan.outSec * 100)}`);
  }

  /**
   * A cue node belongs to the asset, not to one split. Split clips used to show
   * the same "fuera de rango" ghost once per unrelated segment. Pick a single
   * owner per node: an occurrence that contains it, otherwise the nearest one.
   * The owner is where the dim diagnostic block (and its issue) is rendered.
   */
  const diagnosticOwnerByNode = new Map<string, string>();
  {
    const contentItems = program.items.filter(
      (entry) =>
        (entry.itemType === 'asset' || entry.itemType === 'virtual_segment') && entry.assetId
    );
    const itemsByAsset = new Map<string, ProgramSlotItem[]>();
    for (const entry of contentItems) {
      const list = itemsByAsset.get(entry.assetId!) ?? [];
      list.push(entry);
      itemsByAsset.set(entry.assetId!, list);
    }
    for (const [assetId, items] of itemsByAsset) {
      const cueEntry = ctx.cues[assetId];
      const nodes = cueEntry?.nodes ?? [];
      for (const node of nodes) {
        let ownerId: string | undefined;
        let nearestId: string | undefined;
        let bestDistance = Infinity;
        for (const entry of items) {
          const segment =
            entry.segmentId && cueEntry
              ? cueEntry.segments.find((candidate) => candidate.id === entry.segmentId)
              : undefined;
          const start = roundSec(entry.inSec ?? segment?.inSec ?? 0);
          const end = roundSec(entry.outSec ?? segment?.outSec ?? start + entry.durationSec);
          if (node.atSec > start + 0.04 && node.atSec < end - 0.04) {
            ownerId = entry.id;
            break;
          }
          const distance =
            node.atSec < start ? start - node.atSec : node.atSec > end ? node.atSec - end : 0;
          if (distance < bestDistance) {
            bestDistance = distance;
            nearestId = entry.id;
          }
        }
        const resolved = ownerId ?? nearestId;
        if (resolved) diagnosticOwnerByNode.set(`${assetId}:${node.id}`, resolved);
      }
    }
  }

  for (const item of program.items) {
    if (item.hidden) continue;
    if (trim && remainingNow() <= 0) break;

    if (item.itemType === 'ad_pod') {
      const overridePod = item.podOverrideId ? podMap.get(item.podOverrideId) : undefined;
      const linked = item.podOverrideId ? null : resolveSourceNodePod(item, ctx.cues, ctx.pods);
      const pod =
        overridePod ??
        linked?.pod ??
        (item.podId ? podMap.get(item.podId) : undefined);
      if (!pod) {
        const podForError = item.podOverrideId ?? item.podId;
        const code: ProgramIssueCode = podForError ? 'missing_pod' : 'invalid_pod_block';
        issues.push({
          code,
          severity: 'error',
          message: podForError
            ? `Tanda ${podForError} no encontrada: el bloque no se puede guardar ni compilar.`
            : `Bloque de tanda sin pod: el bloque no se puede guardar ni compilar.`,
          itemId: item.id,
          podId: podForError,
        });
        addDiagnostic(
          {
            id: `${item.id}-missing`,
            groupId: `group-pod-${item.id}`,
            groupKind: 'pod',
            kind: 'ad_creative',
            sourceItemId: item.id,
            podId: item.podId,
            assetId: ctx.metadataConfig.autoFillerAssetId,
            slug: 'slate-margarita',
            filePath: '',
            title: item.title,
            inSec: 0,
            outSec: 0,
            durationSec: 0,
            nominalDurationSec: item.durationSec,
            state: 'missing_pod',
            rating: program.rating,
          },
          item.title
        );
        continue;
      }

      const podLimit = podInstanceLimitSec(item, pod);
      const podSpots = slicePodItemsForDuration(pod, podLimit);
      const podEmittedSec =
        roundSec(podSpots.reduce((sum, spot) => sum + spot.nominalSec, 0)) || pod.targetDurationSec;
      for (let pIdx = 0; pIdx < podSpots.length; pIdx++) {
        const { podItem, nominalSec } = podSpots[pIdx];
        const asset = assetMap.get(podItem.assetId) ?? assetMap.get(pod.fallbackAssetId);
        const dur = applyTrim(nominalSec);
        if (dur <= 0) continue;

        const isFirst = pIdx === 0;
        const isLast = pIdx === podSpots.length - 1;
        const emitCueOut = pod.scte35.enabled && (item.scteEmitCueOut ?? true);
        const emitCueIn = pod.scte35.enabled && (item.scteEmitCueIn ?? true);
        const signal: 'CUE-OUT' | 'CUE-IN' | 'NONE' =
          emitCueOut && isFirst ? 'CUE-OUT' : emitCueIn && isLast ? 'CUE-IN' : 'NONE';

        const block: ExpandedBlock = {
          id: `${item.id}-${pIdx}`,
          groupId: `group-pod-${item.id}`,
          groupKind: 'pod',
          kind: mapPodRole(podItem.role),
          sourceItemId: item.id,
          podId: pod.id,
          assetId: asset?.id ?? podItem.assetId,
          slug: asset?.slug ?? 'slate-estacion',
          filePath: asset?.filePath ?? '/media-uploads/slate.mp4',
          title: podItem.title,
          inSec: 0,
          outSec: dur,
          durationSec: dur,
          nominalDurationSec: podItem.durationSec,
          state: asset ? 'active' : 'missing_asset',
          rating: program.rating,
          scte35:
            signal !== 'NONE'
              ? {
                  signal,
                  eventId:
                    linked && !item.podOverrideId
                      ? String(pod.scte35.spliceEventId)
                      : item.podOverrideId
                        ? String(pod.scte35.spliceEventId)
                        : item.scteEventId ?? String(pod.scte35.spliceEventId),
                  upid: pod.scte35.upid,
                  availSec: podEmittedSec,
                }
              : undefined,
          trimmed: dur < podItem.durationSec - 0.0005,
        };
        addBlock(
          block,
          linked && !item.podOverrideId
            ? linked.node.note && !/slate|relleno/i.test(linked.node.note)
              ? linked.node.note
              : linked.pod.name
            : pod.name || item.title,
          true
        );
        if (!asset) {
          issues.push({
            code: 'missing_asset',
            severity: 'warning',
            message: `Asset ${podItem.assetId} no encontrado en la tanda ${pod.id}; se emite con el id del pod.`,
            itemId: item.id,
            podId: pod.id,
            assetId: podItem.assetId,
          });
        }
      }
      continue;
    }

    const asset = item.assetId ? assetMap.get(item.assetId) : assetMap.get(ctx.metadataConfig.autoFillerAssetId);
    const cueEntry = item.assetId ? ctx.cues[item.assetId] : undefined;
    const virtualSeg =
      item.segmentId && cueEntry ? cueEntry.segments.find((segment) => segment.id === item.segmentId) : undefined;
    // Con partición por fronteras, el capítulo manda sobre cualquier recorte
    // propio del ítem (evita que el programa contradiga a la capitulación).
    const partitionLocked = Boolean(cueEntry?.boundaries?.length && virtualSeg);
    const inSec = roundSec(
      partitionLocked ? virtualSeg!.inSec : item.inSec ?? virtualSeg?.inSec ?? 0
    );
    const rawOutSec = roundSec(
      partitionLocked
        ? virtualSeg!.outSec
        : item.outSec ?? virtualSeg?.outSec ?? inSec + item.durationSec
    );

    if (item.assetId && !asset) {
      issues.push({
        code: 'missing_asset',
        severity: 'warning',
        message: `Asset ${item.assetId} no encontrado; el bloque se emite igualmente.`,
        itemId: item.id,
        assetId: item.assetId,
      });
    } else if (!item.assetId && !asset) {
      issues.push({
        code: 'missing_filler',
        severity: 'warning',
        message: `Asset de relleno ${ctx.metadataConfig.autoFillerAssetId} no encontrado para el ítem ${item.id}.`,
        itemId: item.id,
        assetId: ctx.metadataConfig.autoFillerAssetId,
      });
    }
    const baseState: ExpandedBlockState = asset ? 'active' : 'missing_asset';

    // Subtract non-destructive hidden/omitted sections from [inSec, rawOutSec] (sub-second frame precision)
    const rawHidden = (cueEntry?.hiddenRanges ?? [])
      .map((hidden) => ({
        ...hidden,
        startSec: roundSec(Math.max(0, hidden.startSec)),
        endSec: roundSec(hidden.endSec),
      }))
      .filter((hidden) => hidden.endSec - hidden.startSec >= 0.04)
      .sort((a, b) => a.startSec - b.startSec);

    const mergedHidden: Array<{ startSec: number; endSec: number }> = [];
    for (const hidden of rawHidden) {
      const last = mergedHidden[mergedHidden.length - 1];
      if (!last || hidden.startSec > last.endSec) {
        mergedHidden.push({ startSec: hidden.startSec, endSec: hidden.endSec });
      } else {
        last.endSec = Math.max(last.endSec, hidden.endSec);
      }
    }

    const visibleSpans: Array<{ start: number; end: number }> = [];
    if (item.itemType === 'asset' || item.itemType === 'virtual_segment') {
      let spanCursor = inSec;
      for (const hidden of mergedHidden) {
        if (hidden.endSec <= spanCursor || hidden.startSec >= rawOutSec) continue;
        if (hidden.startSec > spanCursor + 0.04) {
          visibleSpans.push({ start: roundSec(spanCursor), end: roundSec(Math.min(rawOutSec, hidden.startSec)) });
        }
        spanCursor = roundSec(Math.max(spanCursor, Math.min(rawOutSec, hidden.endSec)));
      }
      if (spanCursor + 0.04 < rawOutSec) {
        visibleSpans.push({ start: roundSec(spanCursor), end: roundSec(rawOutSec) });
      }
    } else if (rawOutSec > inSec) {
      visibleSpans.push({ start: inSec, end: rawOutSec });
    }

    const allNodes = cueEntry?.nodes ? [...cueEntry.nodes].sort((a, b) => a.atSec - b.atSec) : [];
    const handledNodeIds = new Set<string>();
    const contentGroupId = `group-content-${item.id}`;
    const contentGroupTitle = item.title;

    // Recorte de instancia del programa (no destructivo): recorta el resultado
    // visible del clip/segmento sin tocar el material original. Ampliar el
    // borde en STUDIO reduce estos valores y vuelve a mostrar el material.
    const isContentItem = item.itemType === 'asset' || item.itemType === 'virtual_segment';
    const trimStart = Math.max(0, roundSec(Number(item.instanceTrimStartSec) || 0));
    const trimEnd = Math.max(0, roundSec(Number(item.instanceTrimEndSec) || 0));
    const effectiveSpans = isContentItem
      ? applyInstanceTrimToSpans(visibleSpans, trimStart, trimEnd)
      : visibleSpans;
    const hasInstanceTrim = isContentItem && (trimStart > 0.001 || trimEnd > 0.001);
    const effectiveInSec = hasInstanceTrim ? (effectiveSpans[0]?.start ?? inSec) : inSec;
    const effectiveOutSec = hasInstanceTrim
      ? (effectiveSpans[effectiveSpans.length - 1]?.end ?? rawOutSec)
      : rawOutSec;

    for (const span of effectiveSpans) {
      const spanNodes =
        item.itemType === 'asset' || item.itemType === 'virtual_segment'
          ? allNodes.filter((node) => node.atSec > span.start + 0.04 && node.atSec < span.end - 0.04)
          : [];

      if (spanNodes.length > 0) {
        let segStart = span.start;
        for (const node of spanNodes) {
          const nodeAt = roundSec(node.atSec);
          const hasOverride = item.nodeStates
            ? Object.prototype.hasOwnProperty.call(item.nodeStates, node.id)
            : false;
          const active = hasOverride ? item.nodeStates![node.id] : node.enabledByDefault ?? true;

          if (!active) {
            handledNodeIds.add(node.id);
            addDiagnostic(
              makeNodeStateBlock(item, node, 'disabled'),
              node.note ?? 'Nodo desactivado'
            );
            continue;
          }

          const partDur = roundSec(nodeAt - segStart);
          if (partDur >= 0.04) {
            const actualDur = applyTrim(partDur);
            if (actualDur >= 0.04) {
              const segOut = roundSec(segStart + actualDur);
              addBlock(
                {
                  id: `${item.id}-part-${segStart}`,
                  groupId: contentGroupId,
                  groupKind: 'content',
                  kind: 'virtual_segment',
                  sourceItemId: item.id,
                  assetId: asset?.id ?? 'unknown',
                  slug: asset?.slug ?? 'master',
                  filePath: asset?.filePath ?? '',
                  title: `${item.title} (${segStart}s–${segOut}s)`,
                  inSec: segStart,
                  outSec: segOut,
                  durationSec: actualDur,
                  nominalDurationSec: partDur,
                  state: baseState,
                  rating: asset?.rating ?? program.rating,
                  trimmed: actualDur < partDur,
                },
                contentGroupTitle,
                true
              );
            }
          }

          emitNodeBlocks(item, node);
          handledNodeIds.add(node.id);
          segStart = nodeAt;
        }

        const tailDur = roundSec(span.end - segStart);
        if (tailDur >= 0.04) {
          const actualDur = applyTrim(tailDur);
          if (actualDur >= 0.04) {
            const segOut = roundSec(segStart + actualDur);
            addBlock(
              {
                id: `${item.id}-tail-${segStart}`,
                groupId: contentGroupId,
                groupKind: 'content',
                kind: 'virtual_segment',
                sourceItemId: item.id,
                assetId: asset?.id ?? 'unknown',
                slug: asset?.slug ?? 'master',
                filePath: asset?.filePath ?? '',
                title: `${item.title} (${segStart}s–${segOut}s)`,
                inSec: segStart,
                outSec: segOut,
                durationSec: actualDur,
                nominalDurationSec: tailDur,
                state: baseState,
                rating: asset?.rating ?? program.rating,
                trimmed: actualDur < tailDur,
              },
              contentGroupTitle,
              true
            );
          }
        }
      } else {
        const spanDur = roundSec(span.end - span.start);
        if (spanDur < 0.04) continue;
        const dur = applyTrim(spanDur);
        if (dur < 0.04) continue;

        const segOut = roundSec(span.start + dur);
        const kind: ExpandedBlockKind =
          item.itemType === 'slate'
            ? 'slate_filler'
            : item.itemType === 'bumper'
              ? 'bumper'
              : item.itemType === 'virtual_segment' || mergedHidden.length > 0
                ? 'virtual_segment'
                : 'program_clip';
        const groupKind: ExpandedGroupKind =
          item.itemType === 'asset' || item.itemType === 'virtual_segment'
            ? 'content'
            : item.itemType === 'slate'
              ? 'slate'
              : item.itemType === 'bumper'
                ? 'bumper'
                : 'promo';
        const groupId = groupKind === 'content' ? contentGroupId : `group-${groupKind}-${item.id}`;
        const title =
          mergedHidden.length > 0 && (item.itemType === 'asset' || item.itemType === 'virtual_segment')
            ? `${item.title} (${span.start}s–${segOut}s)`
            : item.title;

        addBlock(
          {
            id: `${item.id}-${span.start}`,
            groupId,
            groupKind,
            kind,
            sourceItemId: item.id,
            assetId: asset?.id ?? item.assetId ?? ctx.metadataConfig.autoFillerAssetId,
            slug: asset?.slug ?? 'slate-margarita',
            filePath: asset?.filePath ?? '',
            title,
            inSec: span.start,
            outSec: segOut,
            durationSec: dur,
            nominalDurationSec: spanDur,
            state: baseState,
            rating: asset?.rating ?? program.rating,
            trimmed: dur < spanDur,
          },
          item.title,
          true
        );
      }
    }

    // Diagnostics for nodes that never reached the queue: hidden, out of range or on a boundary.
    if (item.itemType === 'asset' || item.itemType === 'virtual_segment') {
      for (const node of allNodes) {
        if (handledNodeIds.has(node.id)) continue;
        if (explicitBoundaryByItemId.get(item.id)?.has(node.id)) continue;
        if (diagnosticOwnerByNode.get(`${item.assetId ?? ''}:${node.id}`) !== item.id) continue;
        const atSec = roundSec(node.atSec);
        const inHidden = mergedHidden.some(
          (hidden) => atSec >= hidden.startSec - 0.04 && atSec <= hidden.endSec + 0.04
        );

        let state: ExpandedBlockState;
        let code: ProgramIssueCode;
        let message: string;
        if (inHidden) {
          state = 'inside_hidden';
          code = 'node_in_hidden';
          message = `Nodo dentro de un tramo oculto: no se emitirá (${node.atSec}s)`;
        } else if (atSec < effectiveInSec - 0.04 || atSec > effectiveOutSec + 0.04) {
          state = 'out_of_range';
          code = 'node_out_of_range';
          message = `Nodo fuera del rango programado: no se emitirá (${node.atSec}s)`;
        } else {
          state = 'on_boundary';
          code = 'node_on_boundary';
          const boundaryKey = `${item.assetId ?? ''}:${Math.round(atSec * 100)}`;
          message = boundaryNodeKeys.has(boundaryKey)
            ? `Nodo en la frontera entre segmentos: insértalo como bloque para emitirlo (${node.atSec}s)`
            : `Nodo en el borde de un tramo visible: no se emitirá (${node.atSec}s)`;
        }

        issues.push({
          code,
          severity: 'warning',
          message,
          itemId: item.id,
          nodeId: node.id,
          atSec: node.atSec,
        });
        addDiagnostic(makeNodeStateBlock(item, node, state), node.note ?? 'Nodo no emitido');
      }
    }
  }

  const groups = buildGroups(blocks, groupTitles);
  const contentSec = roundSec(
    blocks.filter((block) => block.groupKind === 'content').reduce((sum, block) => sum + block.durationSec, 0)
  );
  // Un bloque de tanda insertado como frontera también lleva `sourceNodeId`,
  // pero es una tanda: no debe aparecer como "Nodo" en el resumen.
  const isBoundaryNodeSlate = (block: (typeof blocks)[number]) =>
    Boolean(block.sourceNodeId) && block.groupKind !== 'pod';
  const nodesSec = roundSec(
    blocks.filter(isBoundaryNodeSlate).reduce((sum, block) => sum + block.durationSec, 0)
  );
  const breaksSec = roundSec(
    blocks
      .filter(
        (block) =>
          !isBoundaryNodeSlate(block) &&
          (block.groupKind === 'pod' ||
            block.groupKind === 'slate' ||
            block.groupKind === 'bumper' ||
            block.groupKind === 'promo')
      )
      .reduce((sum, block) => sum + block.durationSec, 0)
  );
  const totalSec = roundSec(contentSec + nodesSec + breaksSec);
  const targetSec = program.targetSec || program.targetMinutes * 60;
  const fillerSec = roundSec(Math.max(0, targetSec - totalSec));
  const overflowSec = roundSec(Math.max(0, totalSec - targetSec));

  if (overflowSec > 0) {
    issues.push({
      code: 'overflow',
      severity: 'warning',
      message: `Exceso de ${overflowSec}s sobre el objetivo de ${targetSec}s.`,
      atSec: targetSec,
    });
  }

  return {
    programId: program.id,
    programTitle: program.title,
    blocks,
    groups,
    contentSec,
    nodesSec,
    breaksSec,
    totalSec,
    targetSec,
    fillerSec,
    overflowSec,
    issues,
    hasBlockingIssues: issues.some((issue) => issue.severity === 'error'),
  };
}

/**
 * Build queue items for one grid slot, using expandProgram. Must reproduce
 * compileLinearSchedule's queue byte-for-byte for valid data.
 */
export function buildExpandedQueueItems(
  program: ProgramContainer,
  slot: GridSlot,
  ctx: ExpansionContext
): PlayoutQueueItem[] {
  const slotStartSec = slot.startMin * 60;
  const slotEndSec = slot.endMin * 60;
  const expanded = expandProgram(program, { ...ctx, remainingSlotSec: slotEndSec - slotStartSec });

  const queue: PlayoutQueueItem[] = [];
  let cursor = slotStartSec;
  let index = 0;

  for (const block of expanded.blocks) {
    if (block.durationSec < 0.04) continue;
    const startSec = cursor;
    const endSec = roundSec(cursor + block.durationSec);
    queue.push({
      index: index++,
      id: `q-${slot.id}-${block.id}`,
      gridSlotId: slot.id,
      programId: program.id,
      programTitle: program.title,
      itemType: block.kind,
      title: block.title,
      assetId: block.assetId,
      slug: block.slug,
      filePath: block.filePath,
      inSec: block.inSec,
      outSec: block.outSec,
      durationSec: block.durationSec,
      startClock: formatClock(startSec),
      endClock: formatClock(endSec),
      startSecOfDay: startSec,
      endSecOfDay: endSec,
      rating: block.rating,
      scte35: block.scte35,
      trimmed: block.trimmed,
    });
    cursor = endSec;
  }

  return queue;
}

/** Convenience: full schedule queue from grid/programs/assets/pods/cues. */
export function buildExpandedScheduleQueue(params: {
  grid: GridSlot[];
  programs: ProgramContainer[];
  assets: MediaAsset[];
  pods: AdPod[];
  cues: VodCueMap;
  metadataConfig: MetadataConfig;
}): PlayoutQueueItem[] {
  const { grid, programs, assets, pods, cues, metadataConfig } = params;
  const programMap = new Map(programs.map((program) => [program.id, program]));
  const sortedGrid = [...grid].sort((a, b) => a.startMin - b.startMin);
  const queue: PlayoutQueueItem[] = [];
  let index = 0;

  for (const slot of sortedGrid) {
    const program = programMap.get(slot.programId);
    if (!program) continue;
    const slotItems = buildExpandedQueueItems(program, slot, {
      assets,
      pods,
      cues,
      metadataConfig,
    });
    for (const item of slotItems) {
      item.index = index++;
      queue.push(item);
    }
  }

  return queue;
}
