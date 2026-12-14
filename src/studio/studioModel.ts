import type {
  AdPod,
  CueNode,
  HiddenRange,
  MediaAsset,
  MetadataConfig,
  ProgramContainer,
  ProgramSlotItem,
  VirtualSegment,
  VodCueEntry,
  VodCueMap,
} from '../types/playout';
import { expandProgram, type ExpandedBlock } from '../utils/programExpansion';
import { formatDuration, formatSecCompact, mergeHiddenRanges, roundSec, roundToFrame } from '../utils/formatters';

export type StudioDocKind = 'program' | 'clip';

export interface StudioDocTab {
  key: string;
  kind: StudioDocKind;
  id: string;
  title: string;
  parentKey?: string;
  parentTitle?: string;
  focusSegmentId?: string;
}

export interface StudioSourceSpan {
  assetId: string;
  inSec: number;
  durationSec: number;
  kind: string;
  title: string;
}

export interface StudioBlock {
  id: string;
  kind: 'content' | 'pod' | 'slate' | 'bumper' | 'auto' | 'clip';
  title: string;
  subtitle?: string;
  startSec: number;
  durationSec: number;
  itemId?: string;
  assetId?: string;
  segmentId?: string;
  podId?: string;
  sourceNodeId?: string;
  sourceAssetId?: string;
  sourceStartSec?: number;
  sourceEndSec?: number;
  sourceSpans?: StudioSourceSpan[];
  fullDurationSec?: number;
  trimStartSec?: number;
  trimEndSec?: number;
  trimmable?: boolean;
  nested?: boolean;
  fadeMs?: number;
  badges?: string[];
}

export interface StudioMarker {
  id: string;
  atSec: number;
  kind: 'boundary' | 'node' | 'fade' | 'target' | 'grid';
  label?: string;
  color?: string;
}

export interface StudioTrack {
  id: string;
  kind: 'content' | 'breaks' | 'clip' | 'nested';
  label: string;
  /** Subtítulo de la capa (p. ej. «3 clips · 2 tandas»). */
  subtitle?: string;
  parentBlockId?: string;
  depth?: number;
  blocks: StudioBlock[];
}

export interface StudioTimelineModel {
  docKind: StudioDocKind;
  durationSec: number;
  targetSec?: number;
  fps: number;
  tracks: StudioTrack[];
  markers: StudioMarker[];
  stats: {
    contentSec?: number;
    breaksSec?: number;
    fillerSec?: number;
    overflowSec?: number;
    hiddenSec?: number;
    visibleSec?: number;
  };
  issues: string[];
}

export interface StudioModelContext {
  assets: MediaAsset[];
  pods: AdPod[];
  cues: VodCueMap;
  metadataConfig: MetadataConfig;
}

export interface ClipDraft {
  assetId: string;
  segments: VirtualSegment[];
  nodes: CueNode[];
  hiddenRanges: HiddenRange[];
  boundaries?: number[];
}

export function cloneProgram(program: ProgramContainer): ProgramContainer {
  return JSON.parse(JSON.stringify(program)) as ProgramContainer;
}

export function cloneClipDraft(draft: ClipDraft): ClipDraft {
  return JSON.parse(JSON.stringify(draft)) as ClipDraft;
}

export function clipDraftFromCue(assetId: string, entry?: VodCueEntry): ClipDraft {
  return {
    assetId,
    segments: (entry?.segments ?? []).map((s) => ({ ...s })),
    nodes: (entry?.nodes ?? []).map((n) => ({ ...n })),
    hiddenRanges: (entry?.hiddenRanges ?? []).map((h) => ({ ...h })),
    boundaries: entry?.boundaries ? [...entry.boundaries] : undefined,
  };
}

export function clipKey(assetId: string): string {
  return `clip:${assetId}`;
}

export function programKey(programId: string): string {
  return `program:${programId}`;
}

/** Resuelve la URL reproducible de un activo, igual que el editor de clip. */
export function studioAssetSrc(
  asset?: Pick<MediaAsset, 'mediaUrl' | 'hlsPlaylistUrl' | 'externalMediaUrl' | 'filePath' | 'slug'> | null
): string {
  if (!asset) return '';
  const raw = asset.mediaUrl || asset.externalMediaUrl || asset.filePath || asset.hlsPlaylistUrl || '';
  if (raw && !raw.startsWith('/')) {
    try {
      const u = new URL(raw, window.location.href);
      if (u.port === '9000') {
        const parts = u.pathname.split('/').filter(Boolean);
        if (parts[0]) return `/api/vod-hls/${encodeURIComponent(parts[0])}/index.m3u8`;
      }
      return raw;
    } catch {
      return raw;
    }
  }
  const local = asset.hlsPlaylistUrl;
  if (local && local.startsWith('/')) return local;
  return raw;
}

export function isHlsSrc(src: string): boolean {
  return /\.m3u8(\?|$)/i.test(src);
}

function nextHiddenId(existing: HiddenRange[]): string {
  const used = new Set(existing.map((h) => h.id));
  let id = `studio-hide-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e5).toString(36)}`;
  while (used.has(id)) id = `studio-hide-${Math.random().toString(36).slice(2, 9)}`;
  return id;
}

/** Normaliza y fusiona tramos ocultos conservando ids/labels existentes. */
export function normalizeHiddenRanges(
  rawDuration: number,
  ranges: HiddenRange[],
  fps = 30
): HiddenRange[] {
  if (rawDuration <= 0 || !ranges.length) return [];
  const normalized: HiddenRange[] = ranges
    .map((h) => {
      const startSec = roundToFrame(Math.max(0, Math.min(rawDuration, Number(h.startSec) || 0)), fps);
      const endSec = roundToFrame(Math.max(0, Math.min(rawDuration, Number(h.endSec) || 0)), fps);
      return {
        id: h.id || `hide-${startSec}-${endSec}`,
        label: h.label,
        startSec,
        endSec,
      };
    })
    .filter((h) => h.endSec - h.startSec >= 0.04)
    .sort((a, b) => a.startSec - b.startSec);
  const merged: HiddenRange[] = [];
  for (const range of normalized) {
    const last = merged[merged.length - 1];
    if (!last || range.startSec > last.endSec + 0.001) {
      merged.push({ ...range });
    } else {
      last.endSec = Math.max(last.endSec, range.endSec);
    }
  }
  return merged;
}

function subtractHidden(
  rawDuration: number,
  hidden: HiddenRange[]
): Array<{ startSec: number; endSec: number }> {
  const spans: Array<{ startSec: number; endSec: number }> = [];
  let cursor = 0;
  for (const range of hidden) {
    if (range.startSec > cursor + 0.04) {
      spans.push({ startSec: roundSec(cursor), endSec: roundSec(range.startSec) });
    }
    cursor = Math.max(cursor, range.endSec);
  }
  if (cursor + 0.04 < rawDuration) {
    spans.push({ startSec: roundSec(cursor), endSec: roundSec(rawDuration) });
  }
  return spans;
}

function mapBlocksByItem(blocks: ExpandedBlock[]): Map<string, ExpandedBlock[]> {
  const map = new Map<string, ExpandedBlock[]>();
  for (const block of blocks) {
    if (!block.sourceItemId || block.durationSec <= 0.0005) continue;
    const list = map.get(block.sourceItemId) ?? [];
    list.push(block);
    map.set(block.sourceItemId, list);
  }
  return map;
}

function isContentProgramItem(item: ProgramSlotItem): boolean {
  return item.itemType === 'asset' || item.itemType === 'virtual_segment';
}

const MIN_TRIM_DURATION = 0.1;

interface NestedLayerResult {
  track: StudioTrack;
  tandaCount: number;
}

function segmentForSource(
  cueEntry: VodCueEntry | undefined,
  sourceSec: number
): VirtualSegment | undefined {
  if (!cueEntry?.segments?.length) return undefined;
  const segments = [...cueEntry.segments].sort((a, b) => a.inSec - b.inSec);
  return (
    segments.find((seg) => sourceSec >= seg.inSec - 0.04 && sourceSec < seg.outSec - 0.04) ??
    segments[segments.length - 1]
  );
}

/**
 * Capa interna de un clip dentro del programa: sus capítulos y sus tandas
 * internas, alineados en la línea de tiempo del programa. Es una vista espejo
 * para inspeccionar/manejar el contenido anidado; el playback sigue usando los
 * bloques principales del programa.
 */
function buildNestedTrack(
  item: ProgramSlotItem,
  blocks: ExpandedBlock[],
  startSec: number,
  ctx: StudioModelContext,
  podById: Map<string, AdPod>,
  assetById: Map<string, MediaAsset>,
  parentBlockId: string
): NestedLayerResult | null {
  if (blocks.length === 0) return null;
  const cueEntry = item.assetId ? ctx.cues[item.assetId] : undefined;
  const asset = item.assetId ? assetById.get(item.assetId) : undefined;
  const sortedSegments = cueEntry?.segments?.length
    ? [...cueEntry.segments].sort((a, b) => a.inSec - b.inSec)
    : [];
  const childBlocks: StudioBlock[] = [];
  let cursor = startSec;
  let contentCount = 0;
  let tandaCount = 0;
  let i = 0;
  while (i < blocks.length) {
    const block = blocks[i];
    if (block.sourceNodeId) {
      const nodeId = block.sourceNodeId;
      const group: ExpandedBlock[] = [];
      while (i < blocks.length && blocks[i].sourceNodeId === nodeId) {
        if (blocks[i].durationSec > 0.0005) group.push(blocks[i]);
        i += 1;
      }
      const node = cueEntry?.nodes?.find((candidate) => candidate.id === nodeId);
      const pod = node?.podId ? podById.get(node.podId) : undefined;
      const isAd = node
        ? node.type === 'ad_break' || (!node.type && Boolean(node.podId))
        : true;
      const groupDur = roundSec(group.reduce((sum, b) => sum + b.durationSec, 0));
      if (groupDur < 0.04) continue;
      const seg = segmentForSource(cueEntry, node?.atSec ?? block.inSec);
      const kind: StudioBlock['kind'] = isAd ? 'pod' : 'slate';
      if (isAd) tandaCount += 1;
      childBlocks.push({
        id: `nested:${item.id}:node:${nodeId}`,
        kind,
        title: isAd
          ? pod
            ? `Tanda · ${pod.name}`
            : 'Tanda interna'
          : node?.note || 'Slate interno',
        subtitle: isAd
          ? `${group.length} spots · ${formatDuration(groupDur)}`
          : `Slate · ${formatDuration(groupDur)}`,
        startSec: cursor,
        durationSec: groupDur,
        assetId: item.assetId,
        segmentId: seg?.id,
        podId: node?.podId,
        sourceNodeId: nodeId,
        nested: true,
        trimmable: false,
        fadeMs: node?.fadeMs,
        badges: ['Interno'],
      });
      cursor = roundSec(cursor + groupDur);
      continue;
    }

    i += 1;
    if (block.durationSec < 0.04) continue;
    const sourceStart = roundSec(block.inSec);
    const sourceEnd = roundSec(block.outSec);
    const pieces: Array<{ start: number; end: number; segment?: VirtualSegment }> = [];
    if (sortedSegments.length === 0) {
      pieces.push({ start: sourceStart, end: sourceEnd });
    } else {
      let pieceCursor = sourceStart;
      for (const seg of sortedSegments) {
        if (seg.outSec <= pieceCursor + 0.04) continue;
        if (seg.inSec >= sourceEnd - 0.04) break;
        if (seg.inSec > pieceCursor + 0.04) {
          pieces.push({
            start: pieceCursor,
            end: roundSec(Math.min(seg.inSec, sourceEnd)),
          });
        }
        const s = Math.max(pieceCursor, seg.inSec);
        const e = Math.min(seg.outSec, sourceEnd);
        if (e - s >= 0.04) {
          pieces.push({ start: roundSec(s), end: roundSec(e), segment: seg });
          pieceCursor = roundSec(e);
        }
        if (pieceCursor >= sourceEnd - 0.04) break;
      }
      if (pieceCursor < sourceEnd - 0.04) {
        pieces.push({ start: pieceCursor, end: sourceEnd });
      }
    }
    const totalSource = Math.max(0.04, roundSec(sourceEnd - sourceStart));
    let remainingDur = roundSec(block.durationSec);
    for (let pIdx = 0; pIdx < pieces.length; pIdx += 1) {
      const piece = pieces[pIdx];
      const isLast = pIdx === pieces.length - 1;
      const pieceSource = Math.max(0.04, roundSec(piece.end - piece.start));
      const pieceDur = isLast
        ? Math.max(0.04, remainingDur)
        : roundSec(Math.min(remainingDur, (block.durationSec * pieceSource) / totalSource));
      remainingDur = roundSec(remainingDur - pieceDur);
      if (pieceDur < 0.04) continue;
      contentCount += 1;
      childBlocks.push({
        id: `nested:${item.id}:content:${piece.start.toFixed(3)}`,
        kind: 'content',
        title: piece.segment?.label ?? asset?.title ?? item.title,
        subtitle: `${formatDuration(piece.start)} – ${formatDuration(piece.end)}`,
        startSec: cursor,
        durationSec: pieceDur,
        assetId: item.assetId,
        segmentId: piece.segment?.id,
        sourceAssetId: block.assetId,
        sourceStartSec: piece.start,
        sourceEndSec: piece.end,
        nested: true,
        trimmable: false,
      });
      cursor = roundSec(cursor + pieceDur);
    }
  }
  if (childBlocks.length === 0) return null;
  const subtitle =
    contentCount === 1 && tandaCount === 0
      ? 'Clip completo'
      : `${contentCount} ${contentCount === 1 ? 'clip' : 'clips'}${
          tandaCount > 0 ? ` · ${tandaCount} ${tandaCount === 1 ? 'tanda' : 'tandas'}` : ''
        }`;
  return {
    tandaCount,
    track: {
      id: `nested:${item.id}`,
      kind: 'nested',
      label: asset?.title ?? item.title,
      subtitle,
      parentBlockId,
      depth: 1,
      blocks: childBlocks,
    },
  };
}

export function buildProgramTimelineModel(
  program: ProgramContainer,
  ctx: StudioModelContext
): StudioTimelineModel {
  const targetSec = Math.max(5, program.targetMinutes || 0) * 60;
  const manualItems = (program.items ?? []).filter((item) => !item.autoGenerated);
  const baseProgram: ProgramContainer = { ...program, targetSec, items: manualItems };
  const expanded = expandProgram(baseProgram, ctx);
  const untrimmedItems = manualItems.map((item) => {
    if (!isContentProgramItem(item)) return item;
    const { instanceTrimStartSec: _s, instanceTrimEndSec: _e, ...rest } = item;
    return rest;
  });
  const untrimmedExpanded = expandProgram({ ...baseProgram, items: untrimmedItems }, ctx);
  const currentByItem = mapBlocksByItem(expanded.blocks);
  const fullByItem = mapBlocksByItem(untrimmedExpanded.blocks);
  const podById = new Map(ctx.pods.map((pod) => [pod.id, pod]));
  const assetById = new Map(ctx.assets.map((asset) => [asset.id, asset]));

  const contentBlocks: StudioBlock[] = [];
  const breakBlocks: StudioBlock[] = [];
  const nestedTracks: StudioTrack[] = [];
  const markers: StudioMarker[] = [{ id: 'target', atSec: targetSec, kind: 'target', label: 'Objetivo' }];
  let cursor = 0;
  let contentSec = 0;
  let breaksSec = 0;

  for (const item of manualItems) {
    const blocks = currentByItem.get(item.id) ?? [];
    const durationSec = roundSec(blocks.reduce((sum, b) => sum + b.durationSec, 0));
    if (durationSec < 0.04) continue;
    const fullBlocks = fullByItem.get(item.id) ?? blocks;
    const fullDurationSec = roundSec(fullBlocks.reduce((sum, b) => sum + b.durationSec, 0));
    const content = isContentProgramItem(item);
    const kind: StudioBlock['kind'] = item.itemType === 'ad_pod'
      ? 'pod'
      : item.itemType === 'slate'
        ? 'slate'
        : item.itemType === 'bumper'
          ? 'bumper'
          : 'content';
    const pod = item.podId ? podById.get(item.podId) : undefined;
    const asset = item.assetId ? assetById.get(item.assetId) : undefined;
    const title = kind === 'pod'
      ? pod?.name ?? item.title
      : item.title || asset?.title || 'Bloque';
    const sourceSpans: StudioSourceSpan[] = blocks.map((b) => ({
      assetId: b.assetId,
      inSec: roundSec(b.inSec),
      durationSec: roundSec(b.durationSec),
      kind: b.kind,
      title: b.title,
    }));
    const trimStartSec = content ? Math.max(0, roundSec(Number(item.instanceTrimStartSec) || 0)) : 0;
    const trimEndSec = content ? Math.max(0, roundSec(Number(item.instanceTrimEndSec) || 0)) : 0;
    const shouldNest =
      content &&
      (item.itemType === 'asset' ||
        blocks.some((b) => Boolean(b.sourceNodeId)) ||
        blocks.length > 1);
    const nestedLayer = shouldNest
      ? buildNestedTrack(item, blocks, cursor, ctx, podById, assetById, `item:${item.id}`)
      : null;
    const badges: string[] = [];
    if (content && (trimStartSec > 0.001 || trimEndSec > 0.001)) badges.push('Recortado');
    if (item.fadeMs && item.fadeMs > 0) badges.push(`◐ ${(item.fadeMs / 1000).toFixed(2)}s`);
    if (kind === 'pod') {
      if (pod) badges.push(`SCTE #${pod.scte35.spliceEventId}`);
      if (item.sourceNodeId) badges.push('Nodo');
    }
    if (content && item.sourceNodeId) badges.push('Nodo');
    if (nestedLayer && nestedLayer.tandaCount > 0) {
      badges.push(`${nestedLayer.tandaCount} ${nestedLayer.tandaCount === 1 ? 'tanda' : 'tandas'}`);
    }
    const subtitle = kind === 'pod'
      ? `${pod?.items.length ?? 0} spots · ${formatDuration(durationSec)}`
      : content
        ? `${asset?.slug ?? item.assetId ?? ''}${trimStartSec + trimEndSec > 0.001 ? ` · recorte ${formatSecCompact(trimStartSec + trimEndSec)}` : ''}`
        : item.assetId ?? '';
    const block: StudioBlock = {
      id: `item:${item.id}`,
      kind,
      title,
      subtitle,
      startSec: cursor,
      durationSec,
      itemId: item.id,
      assetId: item.assetId,
      segmentId: item.segmentId,
      podId: item.podId,
      sourceAssetId: content ? item.assetId : kind === 'slate' || kind === 'bumper' ? item.assetId : undefined,
      sourceSpans,
      fullDurationSec: content ? Math.max(fullDurationSec, durationSec) : durationSec,
      trimStartSec,
      trimEndSec,
      trimmable: content && Math.max(fullDurationSec, durationSec) > MIN_TRIM_DURATION + 0.001,
      nested: content && Boolean(item.assetId),
      fadeMs: item.fadeMs,
      badges: badges.length ? badges : undefined,
    };
    if (kind === 'content') contentBlocks.push(block);
    else breakBlocks.push(block);
    if (nestedLayer) nestedTracks.push(nestedLayer.track);
    if (kind === 'content') contentSec = roundSec(contentSec + durationSec);
    else breaksSec = roundSec(breaksSec + durationSec);
    if (item.fadeMs && item.fadeMs > 0) {
      markers.push({
        id: `fade-${item.id}`,
        atSec: cursor,
        kind: 'fade',
        label: `◐ ${(item.fadeMs / 1000).toFixed(2)}s`,
      });
    }
    cursor = roundSec(cursor + durationSec);
  }

  const fillerSec = roundSec(expanded.fillerSec);
  if (fillerSec > 0.04) {
    contentBlocks.push({
      id: 'auto-filler',
      kind: 'auto',
      title: 'Auto relleno',
      subtitle: 'Relleno automático hasta el objetivo',
      startSec: cursor,
      durationSec: fillerSec,
      trimmable: false,
      badges: ['Auto'],
    });
    cursor = roundSec(cursor + fillerSec);
  }

  const overflowSec = roundSec(expanded.overflowSec);
  const issues = expanded.issues.map((issue) =>
    issue.atSec != null ? `${issue.message}` : issue.message
  );

  return {
    docKind: 'program',
    durationSec: Math.max(cursor, targetSec, 1),
    targetSec,
    fps: Math.max(1, Number(ctx.metadataConfig.targetFps) || 30),
    tracks: [
      { id: 'content', kind: 'content', label: 'Contenido', blocks: contentBlocks },
      { id: 'breaks', kind: 'breaks', label: 'Tandas y continuidad', blocks: breakBlocks },
      ...nestedTracks,
    ],
    markers,
    stats: {
      contentSec,
      breaksSec,
      fillerSec,
      overflowSec,
    },
    issues,
  };
}

export function buildClipTimelineModel(asset: MediaAsset, draft: ClipDraft): StudioTimelineModel {
  const duration = Math.max(0.04, Number(asset.durationSec) || 0);
  const fps = asset.fps && Number.isFinite(asset.fps) && asset.fps > 0 ? asset.fps : 30;
  const hidden = normalizeHiddenRanges(duration, draft.hiddenRanges, fps);
  const visibleSpans = subtractHidden(duration, hidden);
  const segments = [...draft.segments].sort((a, b) => a.inSec - b.inSec);
  const pieces: Array<{
    sourceStartSec: number;
    sourceEndSec: number;
    label: string;
    segmentId?: string;
  }> = [];

  for (const span of visibleSpans) {
    if (segments.length === 0) {
      pieces.push({ sourceStartSec: span.startSec, sourceEndSec: span.endSec, label: asset.title });
      continue;
    }
    let cursor = span.startSec;
    for (const seg of segments) {
      if (seg.outSec <= cursor + 0.04) continue;
      if (seg.inSec >= span.endSec - 0.04) break;
      if (seg.inSec > cursor + 0.04) {
        pieces.push({ sourceStartSec: cursor, sourceEndSec: roundSec(Math.min(seg.inSec, span.endSec)), label: 'Clip' });
      }
      const start = Math.max(cursor, seg.inSec);
      const end = Math.min(seg.outSec, span.endSec);
      if (end - start >= 0.04) {
        pieces.push({ sourceStartSec: roundSec(start), sourceEndSec: roundSec(end), label: seg.label, segmentId: seg.id });
        cursor = roundSec(end);
      }
      if (cursor >= span.endSec - 0.04) break;
    }
    if (cursor < span.endSec - 0.04) {
      pieces.push({ sourceStartSec: cursor, sourceEndSec: span.endSec, label: 'Clip' });
    }
  }

  const blocks: StudioBlock[] = [];
  let outputCursor = 0;
  for (const piece of pieces) {
    const durationSec = roundSec(piece.sourceEndSec - piece.sourceStartSec);
    if (durationSec < 0.04) continue;
    blocks.push({
      id: `clip:${piece.segmentId ?? 'clip'}:${piece.sourceStartSec.toFixed(3)}:${piece.sourceEndSec.toFixed(3)}`,
      kind: 'clip',
      title: piece.label,
      subtitle: `${formatDuration(piece.sourceStartSec)} – ${formatDuration(piece.sourceEndSec)}`,
      startSec: outputCursor,
      durationSec,
      assetId: asset.id,
      segmentId: piece.segmentId,
      sourceAssetId: asset.id,
      sourceStartSec: piece.sourceStartSec,
      sourceEndSec: piece.sourceEndSec,
      trimmable: true,
      nested: false,
      badges: [formatSecCompact(durationSec)],
    });
    outputCursor = roundSec(outputCursor + durationSec);
  }

  const markers: StudioMarker[] = [];
  const mapSourceToOutput = (sourceSec: number): number | null => {
    for (const block of blocks) {
      if (sourceSec >= (block.sourceStartSec ?? 0) - 0.03 && sourceSec < (block.sourceEndSec ?? 0) + 0.03) {
        const local = Math.max(0, Math.min(block.durationSec, sourceSec - (block.sourceStartSec ?? 0)));
        return roundSec(block.startSec + local);
      }
    }
    return null;
  };
  const boundaryList = draft.boundaries?.length
    ? draft.boundaries.filter((_, index) => index > 0 && index < (draft.boundaries?.length ?? 0) - 1)
    : segments.slice(1).map((segment) => segment.inSec);
  boundaryList.forEach((value, index) => {
    const atSec = mapSourceToOutput(value);
    if (atSec != null) {
      markers.push({ id: `boundary-${index}`, atSec, kind: 'boundary', label: `F${index + 1}`, color: '#34d399' });
    }
  });
  for (const node of draft.nodes) {
    const atSec = mapSourceToOutput(node.atSec);
    if (atSec == null) continue;
    markers.push({
      id: `node-${node.id}`,
      atSec,
      kind: 'node',
      label: node.note || (node.type === 'ad_break' ? 'Ad Break' : 'Slate'),
      color: node.type === 'ad_break' ? '#f59e0b' : '#2dd4bf',
    });
    if (node.fadeMs && node.fadeMs > 0) {
      markers.push({ id: `nodefade-${node.id}`, atSec, kind: 'fade', label: `◐ ${(node.fadeMs / 1000).toFixed(2)}s` });
    }
  }

  const hiddenSec = roundSec(hidden.reduce((sum, h) => sum + (h.endSec - h.startSec), 0));
  return {
    docKind: 'clip',
    durationSec: Math.max(outputCursor, 1),
    fps,
    tracks: [{ id: 'clip', kind: 'clip', label: asset.title, blocks }],
    markers,
    stats: {
      hiddenSec,
      visibleSec: outputCursor,
    },
    issues: [],
  };
}

export function flattenBlocks(model: StudioTimelineModel): StudioBlock[] {
  return model.tracks.flatMap((track) => track.blocks);
}

export function findBlockById(model: StudioTimelineModel, blockId: string | null): StudioBlock | null {
  if (!blockId) return null;
  return flattenBlocks(model).find((block) => block.id === blockId) ?? null;
}

export function findActiveBlock(model: StudioTimelineModel, timeSec: number): StudioBlock | null {
  // Las capas anidadas son vistas espejo de los clips internos; el playback
  // siempre usa las pistas principales del programa/clip.
  const blocks = model.tracks
    .filter((track) => track.kind !== 'nested')
    .flatMap((track) => track.blocks)
    .sort((a, b) => a.startSec - b.startSec);
  if (blocks.length === 0) return null;
  for (const block of blocks) {
    if (timeSec >= block.startSec - 0.0005 && timeSec < block.startSec + block.durationSec - 0.0005) {
      return block;
    }
  }
  const last = blocks[blocks.length - 1];
  if (timeSec >= last.startSec - 0.0005) return last;
  return blocks[0];
}

export function resolvePlaybackAt(
  model: StudioTimelineModel,
  timeSec: number
): { block: StudioBlock; assetId?: string; sourceTime?: number; title?: string } | null {
  const block = findActiveBlock(model, timeSec);
  if (!block) return null;
  const offset = Math.max(0, Math.min(block.durationSec, timeSec - block.startSec));
  if (model.docKind === 'clip') {
    if (!block.assetId || block.sourceStartSec == null) return { block };
    return {
      block,
      assetId: block.assetId,
      sourceTime: roundSec(block.sourceStartSec + offset),
      title: block.title,
    };
  }
  let remaining = offset;
  for (const span of block.sourceSpans ?? []) {
    if (remaining <= span.durationSec + 0.0005) {
      return {
        block,
        assetId: span.assetId,
        sourceTime: roundSec(span.inSec + Math.min(remaining, span.durationSec)),
        title: span.title,
      };
    }
    remaining = roundSec(remaining - span.durationSec);
  }
  return { block };
}

export function trimProgramItem(
  program: ProgramContainer,
  itemId: string,
  edge: 'left' | 'right',
  deltaSec: number,
  fullDurationSec: number,
  fps = 30
): ProgramContainer {
  const full = Math.max(0, roundSec(fullDurationSec));
  if (full <= MIN_TRIM_DURATION) return program;
  const delta = roundToFrame(Number(deltaSec) || 0, fps);
  const next: ProgramContainer = {
    ...program,
    items: program.items.map((item) => {
      if (item.id !== itemId || !isContentProgramItem(item)) return item;
      const curStart = Math.max(0, roundSec(Number(item.instanceTrimStartSec) || 0));
      const curEnd = Math.max(0, roundSec(Number(item.instanceTrimEndSec) || 0));
      let start = curStart;
      let end = curEnd;
      if (edge === 'left') {
        start = Math.max(0, Math.min(full - end - MIN_TRIM_DURATION, curStart + delta));
      } else {
        end = Math.max(0, Math.min(full - start - MIN_TRIM_DURATION, curEnd - delta));
      }
      start = roundToFrame(start, fps);
      end = roundToFrame(end, fps);
      if (start < 0) start = 0;
      if (end < 0) end = 0;
      if (start + end > full - MIN_TRIM_DURATION) {
        if (edge === 'left') start = Math.max(0, roundToFrame(full - end - MIN_TRIM_DURATION, fps));
        else end = Math.max(0, roundToFrame(full - start - MIN_TRIM_DURATION, fps));
      }
      const { instanceTrimStartSec: _s, instanceTrimEndSec: _e, ...rest } = item;
      return {
        ...rest,
        ...(start > 0.001 ? { instanceTrimStartSec: start } : {}),
        ...(end > 0.001 ? { instanceTrimEndSec: end } : {}),
      };
    }),
  };
  return next;
}

export function resetProgramItemTrim(program: ProgramContainer, itemId: string): ProgramContainer {
  return {
    ...program,
    items: program.items.map((item) => {
      if (item.id !== itemId) return item;
      const { instanceTrimStartSec: _s, instanceTrimEndSec: _e, ...rest } = item;
      return rest;
    }),
  };
}

export function removeProgramItem(program: ProgramContainer, itemId: string): ProgramContainer {
  return { ...program, items: program.items.filter((item) => item.id !== itemId || item.autoGenerated) };
}

function studioItemId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

export function appendProgramAsset(program: ProgramContainer, asset: MediaAsset): ProgramContainer {
  const itemType: ProgramSlotItem['itemType'] =
    asset.kind === 'bumper' ? 'bumper' : asset.kind === 'slate' ? 'slate' : 'asset';
  const next: ProgramSlotItem = {
    id: studioItemId('studio'),
    itemType,
    assetId: asset.id,
    title: asset.title,
    durationSec: asset.durationSec,
    inSec: 0,
    outSec: asset.durationSec,
  };
  const manual = program.items.filter((item) => !item.autoGenerated);
  const auto = program.items.filter((item) => item.autoGenerated);
  return { ...program, items: [...manual, next, ...auto] };
}

export function appendProgramPod(program: ProgramContainer, pod: AdPod): ProgramContainer {
  const next: ProgramSlotItem = {
    id: studioItemId('studio-pod'),
    itemType: 'ad_pod',
    podId: pod.id,
    title: pod.name,
    durationSec: pod.targetDurationSec,
    scteEmitCueOut: true,
    scteEmitCueIn: true,
    scteEventId: String(pod.scte35.spliceEventId),
  };
  const manual = program.items.filter((item) => !item.autoGenerated);
  const auto = program.items.filter((item) => item.autoGenerated);
  return { ...program, items: [...manual, next, ...auto] };
}

export function trimClipBlock(
  rawDuration: number,
  hiddenRanges: HiddenRange[],
  block: { sourceStartSec: number; sourceEndSec: number },
  edge: 'left' | 'right',
  deltaSec: number,
  fps = 30
): HiddenRange[] {
  const norm = normalizeHiddenRanges(rawDuration, hiddenRanges, fps);
  const delta = roundToFrame(Number(deltaSec) || 0, fps);
  if (Math.abs(delta) < 0.0005) return norm;
  const sourceStart = roundSec(block.sourceStartSec);
  const sourceEnd = roundSec(block.sourceEndSec);
  if (sourceEnd - sourceStart <= MIN_TRIM_DURATION) return norm;
  let next = norm.map((h) => ({ ...h }));

  if (edge === 'left') {
    if (delta > 0) {
      const d = Math.min(delta, sourceEnd - sourceStart - MIN_TRIM_DURATION);
      if (d <= 0.0005) return norm;
      const newStart = roundToFrame(sourceStart + d, fps);
      if (newStart <= sourceStart + 0.0005) return norm;
      next.push({ id: nextHiddenId(next), label: 'Recorte Studio', startSec: sourceStart, endSec: newStart });
    } else {
      const reveal = -delta;
      const idx = next.findIndex((h) => Math.abs(h.endSec - sourceStart) <= 0.03);
      if (idx < 0) return norm;
      const range = next[idx];
      const r = Math.min(reveal, range.endSec - range.startSec);
      if (r <= 0.0005) return norm;
      const newEnd = roundToFrame(range.endSec - r, fps);
      if (newEnd - range.startSec < 0.04) next.splice(idx, 1);
      else next[idx] = { ...range, endSec: newEnd };
    }
  } else {
    if (delta < 0) {
      const d = Math.min(-delta, sourceEnd - sourceStart - MIN_TRIM_DURATION);
      if (d <= 0.0005) return norm;
      const newEnd = roundToFrame(sourceEnd - d, fps);
      if (newEnd >= sourceEnd - 0.0005) return norm;
      next.push({ id: nextHiddenId(next), label: 'Recorte Studio', startSec: newEnd, endSec: sourceEnd });
    } else {
      const reveal = delta;
      const idx = next.findIndex((h) => Math.abs(h.startSec - sourceEnd) <= 0.03);
      if (idx < 0) return norm;
      const range = next[idx];
      const r = Math.min(reveal, range.endSec - range.startSec);
      if (r <= 0.0005) return norm;
      const newStart = roundToFrame(range.startSec + r, fps);
      if (range.endSec - newStart < 0.04) next.splice(idx, 1);
      else next[idx] = { ...range, startSec: newStart };
    }
  }
  return normalizeHiddenRanges(rawDuration, next, fps);
}

/** Estadísticas rápidas para el inspector del documento de clip. */
export function clipStats(rawDuration: number, hiddenRanges: HiddenRange[]): { hiddenSec: number; visibleSec: number } {
  const merged = mergeHiddenRanges(rawDuration, hiddenRanges);
  const hiddenSec = roundSec(merged.reduce((sum, h) => sum + (h.endSec - h.startSec), 0));
  return { hiddenSec, visibleSec: Math.max(0, roundSec(rawDuration - hiddenSec)) };
}
