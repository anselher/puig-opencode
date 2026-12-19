import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type {
  AdAvailTemplate,
  AdCampaign,
  AdClockMode,
  AdCreative,
  AdCursorsMap,
  AdPod,
  AdPodItem,
  AdPoolSyncEntry,
  AdPoolSyncItem,
  AdPoolSyncStatus,
  AdRecoveryMode,
  AsRunHistoryEntry,
  AsRunHistoryResult,
  AsRunRecord,
  CalendarEpisode,
  CalendarException,
  CalendarImportResult,
  CalendarImportSummary,
  CalendarProgram,
  CalendarRule,
  CalendarStore,
  ChannelBugPosition,
  AssetReferenceGroupItem,
  AssetReferences,
  BackupEntry,
  CompiledSchedule,
  ContentRating,
  CueNode,
  ContinuityMode,
  EpgConfig,
  EpgJson,
  EpgJsonEntry,
  ExternalAdConnectorConfig,
  ExternalAdDecisionResult,
  ExternalAdSpotResponse,
  FrameRateMode,
  GridSlot,
  GridValidationIssue,
  HiddenRange,
  LabWorkspaceState,
  LastDeliveryState,
  LiveNowState,
  LoopConfig,
  MediaAsset,
  MetadataConfig,
  OnAirAdSpot,
  OnAirBreak,
  OnAirChannelBug,
  OnAirProgram,
  OnAirState,
  PlayoutQueueItem,
  ProgramContainer,
  ProgramSlotItem,
  RemoteScanItem,
  ScteTriggerRule,
  ServerClockInfo,
  ServerLocalMediaItem,
  SlateInfo,
  TechnicalProfileIssue,
  VirtualSegment,
  VodCueEntry,
  VodCueMap,
  VodLibraryItem,
  VodLibraryScanResult,
  VodMetaOverridesMap,
} from '../src/types/playout.ts';
import { isAdBreakItemType, podRoleToQueueType, type AdPodRole } from '../src/types/playout.ts';
import {
  addDays as calAddDays,
  airingKeySlot as calAiringKeySlot,
  diffDays as calDiffDays,
  emptyCalendar,
  episodeLabel as calEpisodeLabel,
  expandCalendar,
  fmtTimePad as calFmtTimePad,
  isValidISO as isValidCalendarISO,
  normalizeCalendar,
} from '../src/utils/calendarEngine.ts';
import { mergeCategoryCatalog, categoryColorFor } from '../src/utils/categories.ts';
import {
  detectSystemTimeZone,
  getChannelClockParts,
  isValidTimeZone,
} from '../src/utils/channelClock.ts';
import { programGridUsages, slotStillPending } from '../src/utils/gridUsage.ts';
import {
  boundariesFromSegments,
  isOnGrid,
  normalizeBoundaries,
  normalizeGrid,
  resolveNodeAtSec,
  segmentsFromBoundaries,
  syncAnchoredNodes,
  validateCueEntry,
  type PartitionIssue,
} from '../src/utils/partition.ts';
import {
  buildInterruptClusters,
  normalizeFadeMs,
  transitionsFromClusters,
} from '../src/utils/transitions.ts';
import {
  applyInstanceTrimToSpans,
  expandProgram,
  type ExpansionContext,
} from '../src/utils/programExpansion.ts';
import { reconcileProgramWithCues } from '../src/utils/programReconciliation.ts';
import { isAdBreakNode, normalizeCueNodeType } from '../src/utils/cueNodes.ts';
import {
  effectiveNodeTanda,
  nodePodLimitSec,
  podInstanceLimitSec,
  podItemsDurationSec,
  slicePodItemsForDuration,
} from '../src/utils/programTandas.ts';
import {
  type PresegStatusPatch,
  MEDIA_MASTERS_DIR,
  adDecisionCacheKey,
  adPlayerCacheSuffix,
  buildLiveHlsManifest,
  buildNativePlayerManifest,
  enqueueVodPresegmentation,
  fetchSafeExternalText,
  findCachedAdDecisionForBreak,
  getLoopAnchorSec,
  getLoopSegmentDurationSec,
  getVodHlsDir,
  isM3u8Url,
  isRemoteHttpUrl,
  normalizeLoopTimelineItems,
  parseVodHlsManifest,
  probeMediaTechnicalMeta,
  probeRemoteHlsManifest,
  resolveLocalMediaFile,
  triggerNonBlockingAdPrefetch,
  validateSafeExternalHttpUrl,
} from './hlsEngine.ts';

const WORKSPACE_ROOT = path.resolve(process.cwd());
export const LAB_DIR = path.resolve(WORKSPACE_ROOT, 'lab');
export const LAB_AD_DIR = path.resolve(LAB_DIR, 'ad');
export const GRID_BACKUPS_DIR = path.resolve(LAB_DIR, 'grid-backups');
export const AD_META_BACKUPS_DIR = path.resolve(LAB_AD_DIR, 'meta-backups');
export const CHECKPOINTS_DIR = path.resolve(LAB_DIR, 'checkpoints');
export const LAB_GRIDS_DIR = path.resolve(LAB_DIR, 'grids');
export const LAB_BRANDING_DIR = path.resolve(LAB_DIR, 'branding');
export const VOD_LAB_DIR = path.resolve(WORKSPACE_ROOT, 'vod-lab');
export const MEDIA_UPLOADS_DIR = path.resolve(WORKSPACE_ROOT, 'media-uploads');
// Videoteca HLS externa que ya vive en este servidor (solo se enlaza, no se copia).
export const SERVER_VOD_LIBRARY_DIR =
  process.env.PUIG_VOD_LIBRARY_DIR || '/home/hypertv/hypertv/vod';
export const SERVER_VOD_BASE_URL = (
  process.env.PUIG_VOD_BASE_URL || 'http://192.168.1.150:9000'
).replace(/\/+$/, '');

/**
 * Tipo de cola de un ítem de tanda. El rol manda, salvo el caso que rompía el
 * corte: una tanda guardada con un clip real (programa, trailer, promo de la
 * videoteca) marcado como `slate`. Como `slate` significa «relleno sin
 * contenido», el motor lo pinta con el slate y la pausa lo trata como relleno.
 * Si el asset tiene media y no es un slate, es contenido de la pausa: se emite
 * como `promo`. Esto repara las tandas ya guardadas sin tocar su rol.
 */
function podItemQueueType(
  role: AdPodRole,
  asset?: MediaAsset | null
): PlayoutQueueItem['itemType'] {
  const mapped = podRoleToQueueType(role);
  if (mapped === 'slate_filler' && asset && asset.kind !== 'slate') return 'promo';
  return mapped;
}

const CATEGORIES_FILE_NAME = 'categories.json';

/**
 * Lee el catálogo de categorías persistido en lab/categories.json. El catálogo
 * completo (base del calendario + nuevas + las que usan activos, programas y
 * calendario) se calcula en getWorkspaceState, así todos los editores leen la
 * misma lista.
 */
function readPersistedCategoryCatalog(): string[] {
  const filePath = resolveConfinedPath(LAB_DIR, CATEGORIES_FILE_NAME);
  if (!fs.existsSync(filePath)) return [];
  const parsed = readJson<{ categories?: unknown } | unknown[]>(filePath, []);
  const raw = Array.isArray(parsed)
    ? parsed
    : Array.isArray((parsed as { categories?: unknown })?.categories)
      ? ((parsed as { categories: unknown[] }).categories)
      : [];
  return raw.filter((v): v is string => typeof v === 'string');
}

export const INTERNAL_PROJECT_BASE = 'PUIG';

const AUTO_LOOP_REASON = 'Sin parrilla programada — loop automático';

const SLUG_REGEX = /^[a-z0-9][a-z0-9-_]{1,80}$/i;
const DATE_ISO_REGEX = /^\d{4}-\d{2}-\d{2}$/;

export function assertSafeDateStr(dateStr: string): string {
  const cleaned = String(dateStr ?? '').trim();
  if (!DATE_ISO_REGEX.test(cleaned)) {
    throw new Error('Fecha de parrilla inválida. Usa formato YYYY-MM-DD.');
  }
  const [y, m, d] = cleaned.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw new Error(`Fecha de calendario inválida: ${cleaned}`);
  }
  return cleaned;
}

function loadDatedGrids(programs: ProgramContainer[]): Record<string, GridSlot[]> {
  ensureDir(LAB_GRIDS_DIR);
  const result: Record<string, GridSlot[]> = {};
  const programMap = new Map(programs.map((p) => [p.id, p]));
  for (const fileName of fs.readdirSync(LAB_GRIDS_DIR)) {
    if (!fileName.endsWith('.json')) continue;
    const dateKey = fileName.slice(0, -5);
    if (!DATE_ISO_REGEX.test(dateKey)) continue;
    const fullPath = resolveConfinedPath(LAB_GRIDS_DIR, fileName);
    const parsed = readJson<GridSlot[] | { grid?: GridSlot[] }>(fullPath, []);
    const rawSlots = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.grid) ? parsed.grid : [];
    result[dateKey] = rawSlots
      .filter((s) => s && typeof s.startMin === 'number' && typeof s.endMin === 'number' && s.endMin > s.startMin)
      .map((s) => {
        const prog = programMap.get(s.programId);
        return {
          ...s,
          programTitle: prog?.title ?? s.programTitle,
          category: prog?.category ?? s.category,
          rating: prog?.rating ?? s.rating,
        };
      })
      .sort((a, b) => a.startMin - b.startMin);
  }
  return result;
}

export function assertSafeSlug(slug: string): string {
  const cleaned = slug.trim();
  if (!SLUG_REGEX.test(cleaned)) {
    throw new Error('Identificador slug inválido. Usa solo letras, números, guiones y guion bajo.');
  }
  return cleaned.toLowerCase();
}

function slugifyChannelName(name: string): string {
  return (
    name
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 60) || 'puig'
  );
}

function escapeXml(value: string): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function resolveConfinedPath(baseDir: string, ...parts: string[]): string {
  const resolved = path.resolve(baseDir, ...parts);
  if (resolved !== baseDir && !resolved.startsWith(baseDir + path.sep)) {
    throw new Error('Ruta fuera de los límites permitidos.');
  }
  return resolved;
}

function ensureDir(dirPath: string): void {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

function readJson<T>(filePath: string, fallback: T): T {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf-8');
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function writeJson(filePath: string, data: unknown): void {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf-8');
}

export function roundSec(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Math.round(val * 1000) / 1000;
}

export function formatClock(totalSeconds: number): string {
  const normalized = ((Math.floor(totalSeconds) % 86400) + 86400) % 86400;
  const h = Math.floor(normalized / 3600);
  const m = Math.floor((normalized % 3600) / 60);
  const s = normalized % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function formatMinClock(totalMinutes: number): string {
  if (totalMinutes === 1440) return '24:00';
  const normalized = ((Math.floor(totalMinutes) % 1440) + 1440) % 1440;
  const h = Math.floor(normalized / 60);
  const m = normalized % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function parseClockToMin(clock: string): number {
  const match = /^(\d{2}):(\d{2})$/.exec(clock.trim());
  if (!match) throw new Error(`Formato de hora inválido: ${clock}`);
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (h === 24 && m === 0) return 1440;
  if (h < 0 || h > 23 || m < 0 || m > 59) {
    throw new Error(`Hora fuera de rango: ${clock}`);
  }
  return h * 60 + m;
}

function syncVodSidecar(asset: MediaAsset, cues?: VodCueMap[string], overrides?: VodMetaOverridesMap[string]): void {
  const safeSlug = assertSafeSlug(asset.slug);
  const vodFolder = resolveConfinedPath(VOD_LAB_DIR, safeSlug);
  ensureDir(vodFolder);
  const metaPath = resolveConfinedPath(vodFolder, 'meta.json');
  writeJson(metaPath, {
    id: asset.id,
    slug: asset.slug,
    title: asset.title,
    kind: asset.kind,
    category: asset.category,
    tags: asset.tags,
    rating: asset.rating,
    durationSec: asset.durationSec,
    fileName: asset.fileName,
    filePath: asset.filePath,
    technical: {
      videoCodec: asset.videoCodec,
      audioCodec: asset.audioCodec,
      resolution: asset.resolution,
      fps: asset.fps,
      frameRateMode: asset.frameRateMode ?? 'CFR',
      segmentDurationSec: asset.segmentDurationSec ?? 4,
    },
    hls: {
      status: asset.hlsStatus ?? 'none',
      progressPct: asset.hlsProgressPct ?? 0,
      playlistUrl: asset.hlsPlaylistUrl ?? null,
      segmentsCount: asset.hlsSegmentsCount ?? 0,
      presegmentedBy: asset.hlsPresegmentedBy ?? null,
      masterBackupPath: asset.masterBackupPath ?? null,
    },
    overrides: overrides ?? null,
    nonDestructiveCues: cues ?? { assetId: asset.id, segments: [], nodes: [], hiddenRanges: [], updatedAt: asset.updatedAt },
    updatedAt: new Date().toISOString(),
  });
}

type ProgramRecalcContext = Omit<ExpansionContext, 'remainingSlotSec'>;

/**
 * Recompute derived program fields.
 *
 * When `ctx` is provided, the calculation uses the same `expandProgram` the
 * builder shows, so active nodes and explicit breaks are part of the total and
 * the auto-slate fills the real remaining space (not a raw item sum).
 * Seed/import call sites keep the legacy raw-sum fallback.
 */
export function recalculateProgram(
  program: ProgramContainer,
  policy: 'trim' | 'warn',
  ctx?: ProgramRecalcContext
): ProgramContainer {
  const targetSec = program.targetMinutes * 60;
  const manualItems = program.items.filter((i) => !i.autoGenerated);
  const finalItems: ProgramSlotItem[] = [...manualItems];

  let contentDurationSec = 0;
  let fillerDurationSec = 0;
  let overflowSec = 0;
  let resolutionMode: ProgramContainer['resolutionMode'] = 'exact';

  if (ctx) {
    const expanded = expandProgram(
      { ...program, targetSec, items: manualItems },
      ctx
    );
    contentDurationSec = Math.round(expanded.contentSec + expanded.nodesSec);
    const fillerSec = Math.round(expanded.fillerSec * 1000) / 1000;
    fillerDurationSec = Math.round(fillerSec);
    overflowSec = Math.round(expanded.overflowSec);

    if (fillerSec > 0.04) {
      resolutionMode = 'auto_slate_padded';
      const chosen = program.fillerAssetId
        ? ctx.assets.find((asset) => asset.id === program.fillerAssetId)
        : undefined;
      const fillerAssetId =
        chosen?.id ?? (ctx.metadataConfig.autoFillerAssetId || 'asset-slate-margarita');
      const baseTitle = chosen ? `Relleno: ${chosen.title}` : 'Auto Slate / Relleno';
      // A short continuity asset is looped until the free space is covered and
      // the last piece is truncated, so no block ever asks for more content
      // than the asset actually has.
      const pieceSec =
        chosen?.durationSec && chosen.durationSec > 0.04 ? chosen.durationSec : fillerSec;
      let remaining = fillerSec;
      for (let piece = 0; remaining > 0.04 && piece < 400; piece += 1) {
        const dur = Math.round(Math.min(pieceSec, remaining) * 1000) / 1000;
        finalItems.push({
          id: piece === 0 ? `auto-slate-${program.id}` : `auto-slate-${program.id}-${piece}`,
          itemType: 'slate',
          assetId: fillerAssetId,
          title: `${baseTitle} (${Math.round(dur)}s)`,
          durationSec: dur,
          autoGenerated: true,
        });
        remaining = Math.round((remaining - dur) * 1000) / 1000;
      }
      if (remaining > 0.04) {
        finalItems.push({
          id: `auto-slate-${program.id}-tail`,
          itemType: 'slate',
          assetId: fillerAssetId,
          title: `${baseTitle} (${Math.round(remaining)}s)`,
          durationSec: remaining,
          autoGenerated: true,
        });
      }
    } else if (expanded.overflowSec > 0.04) {
      resolutionMode = policy === 'trim' ? 'trimmed' : 'overflow_warning';
    }
  } else {
    // Legacy fallback for seed/import call sites without expansion context.
    contentDurationSec = manualItems.reduce(
      (acc, item) => acc + Math.max(0, Math.round(item.durationSec)),
      0
    );

    if (contentDurationSec < targetSec) {
      fillerDurationSec = targetSec - contentDurationSec;
      resolutionMode = 'auto_slate_padded';
      finalItems.push({
        id: `auto-slate-${program.id}`,
        itemType: 'slate',
        assetId: program.fillerAssetId || 'asset-slate-margarita',
        title: `Auto Slate / Relleno (${fillerDurationSec}s)`,
        durationSec: fillerDurationSec,
        autoGenerated: true,
      });
    } else if (contentDurationSec > targetSec) {
      overflowSec = contentDurationSec - targetSec;
      resolutionMode = policy === 'trim' ? 'trimmed' : 'overflow_warning';
    }
  }

  return {
    ...program,
    targetSec,
    items: finalItems,
    contentDurationSec,
    fillerDurationSec,
    overflowSec,
    resolutionMode,
    updatedAt: new Date().toISOString(),
  };
}

export function recalculateAdPod(pod: AdPod, assets: MediaAsset[]): AdPod {
  const manualItems = pod.items.filter((i) => !i.autoFiller);
  // Precisión de milisegundos: redondear a segundos enteros descuadraba los
  // totales en frames (un spot de 20,5 s contaba como 21 s).
  const actualContentSec =
    Math.round(manualItems.reduce((acc, item) => acc + Math.max(0, item.durationSec), 0) * 1000) /
    1000;
  const finalItems: AdPodItem[] = [...manualItems];
  let slatePaddingSec = 0;
  let overflowSec = 0;

  if (actualContentSec < pod.targetDurationSec) {
    slatePaddingSec =
      Math.round((pod.targetDurationSec - actualContentSec) * 1000) / 1000;
    const fallback = assets.find((a) => a.id === pod.fallbackAssetId) ?? assets.find((a) => a.kind === 'slate');
    finalItems.push({
      id: `auto-pod-fill-${pod.id}`,
      role: 'slate',
      assetId: fallback?.id ?? 'asset-slate-margarita',
      title: `Relleno exacto (${fallback?.title ?? 'Slate Estación'})`,
      durationSec: slatePaddingSec,
      autoFiller: true,
    });
  } else if (actualContentSec > pod.targetDurationSec) {
    overflowSec =
      Math.round((actualContentSec - pod.targetDurationSec) * 1000) / 1000;
  }

  return {
    ...pod,
    items: finalItems,
    actualContentSec,
    slatePaddingSec,
    overflowSec,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Alinea las duraciones de todos los creativos de una tanda con la duración
 * real del medio en la videoteca. Si la suma real supera el objetivo, amplía
 * el objetivo para que la pausa no corte el último comercial. Es la misma
 * regla para todas las tandas (existentes y nuevas).
 */
function assetMediaDurationSec(asset: MediaAsset): number {
  const slugCandidates: string[] = [];
  for (const raw of [asset.mediaUrl, asset.filePath, asset.externalMediaUrl, asset.hlsPlaylistUrl]) {
    const value = String(raw || '').trim();
    if (!value) continue;
    try {
      if (/^https?:\/\//i.test(value)) {
        const first = new URL(value).pathname.split('/').filter(Boolean)[0];
        if (first) slugCandidates.push(decodeURIComponent(first));
      } else if (value.startsWith('/api/vod-hls/')) {
        const first = value.slice('/api/vod-hls/'.length).split('?')[0].split('/').filter(Boolean)[0];
        if (first) slugCandidates.push(decodeURIComponent(first));
      }
    } catch {
      // ignore invalid URL
    }
  }
  if (asset.slug) slugCandidates.push(asset.slug);
  for (const slug of Array.from(new Set(slugCandidates))) {
    const parsed = parseVodHlsManifest(slug);
    const endSec = parsed?.segments?.length
      ? parsed.segments[parsed.segments.length - 1]?.endSec
      : undefined;
    if (Number.isFinite(endSec) && (endSec as number) > 0) return endSec as number;
  }
  return Number(asset.durationSec) || 0;
}

export function reconcileAdAvailMediaDurations(
  avails: AdAvailTemplate[],
  assets: MediaAsset[],
  creatives: AdCreative[] = []
): { avails: AdAvailTemplate[]; changed: boolean } {
  const assetById = new Map(assets.map((asset) => [asset.id, asset]));
  const creativeById = new Map(creatives.map((creative) => [creative.id, creative]));
  let changed = false;
  const next = avails.map((avail) => {
    let itemChanged = false;
    const items = (avail.items ?? []).map((item) => {
      if (item.autoFiller) return item;
      const assetId =
        item.assetId || (item.creativeId ? creativeById.get(item.creativeId)?.assetId : undefined);
      const asset = assetId ? assetById.get(assetId) : undefined;
      if (!asset) return item;
      let nextItem = item;
      let localChanged = false;
      // El nombre visible debe ser el título editado en la videoteca, no el
      // nombre original con que se importó el clip.
      const editedTitle = String(asset.title || '').trim();
      if (editedTitle && editedTitle !== item.title) {
        nextItem = { ...nextItem, title: editedTitle };
        localChanged = true;
      }
      // Duración real desde el manifiesto HLS de la videoteca/segmentado;
      // si no existe manifiesto, cae a la duración registrada del activo.
      const mediaDuration = assetMediaDurationSec(asset);
      if (mediaDuration > 0) {
        const inSec = Math.max(0, Number(item.inSec) || 0);
        const available = Math.max(0.04, mediaDuration - Math.min(inSec, mediaDuration));
        const desired = Math.round(available * 1000) / 1000;
        if (Math.abs((Number(nextItem.durationSec) || 0) - desired) >= 0.001) {
          nextItem = { ...nextItem, durationSec: desired };
          localChanged = true;
        }
      }
      if (!localChanged) return item;
      itemChanged = true;
      return nextItem;
    });
    const contentSum =
      Math.round(
        items
          .filter((item) => !item.autoFiller)
          .reduce((sum, item) => sum + Math.max(0, Number(item.durationSec) || 0), 0) * 1000
      ) / 1000;
    // El objetivo de la tanda lo decide el operador: no se amplía solo.
    // Si los creativos suman más, queda overflow y el sobrante se corta.
    const target = Math.max(1, Math.round(Number(avail.targetDurationSec) || 0));
    const actualContentSec = contentSum;
    const slatePaddingSec = Math.round(Math.max(0, target - contentSum) * 1000) / 1000;
    const overflowSec = Math.round(Math.max(0, contentSum - target) * 1000) / 1000;
    const targetChanged = target !== avail.targetDurationSec;
    const derivedChanged =
      avail.actualContentSec !== actualContentSec ||
      avail.slatePaddingSec !== slatePaddingSec ||
      avail.overflowSec !== overflowSec;
    if (!itemChanged && !targetChanged && !derivedChanged) return avail;
    changed = true;
    return {
      ...avail,
      targetDurationSec: target,
      actualContentSec,
      slatePaddingSec,
      overflowSec,
      items,
      updatedAt: new Date().toISOString(),
    };
  });
  return { avails: changed ? next : avails, changed };
}

export interface MissingExplicitPodRef {
  programId: string;
  programTitle: string;
  itemId: string;
  itemTitle: string;
  podId?: string;
}

/**
 * Explicit ad_pod blocks must point to an existing pod. Unlike cue nodes
 * (which gracefully fall back to a slate), an explicit break cannot be emitted
 * as a silent filler: the operator has to fix or remove it.
 */
export function findMissingExplicitPods(
  programs: ProgramContainer[],
  pods: AdPod[]
): MissingExplicitPodRef[] {
  const podIds = new Set(pods.map((pod) => pod.id));
  const missing: MissingExplicitPodRef[] = [];
  for (const program of programs) {
    for (const item of program.items ?? []) {
      if (item.itemType !== 'ad_pod' || item.hidden) continue;
      if (item.podId && podIds.has(item.podId)) continue;
      missing.push({
        programId: program.id,
        programTitle: program.title,
        itemId: item.id,
        itemTitle: item.title,
        podId: item.podId,
      });
    }
  }
  return missing;
}

function formatMissingExplicitPods(missing: MissingExplicitPodRef[]): string {
  return missing
    .map(
      (entry) =>
        `«${entry.itemTitle}» en «${entry.programTitle}» → pod ${entry.podId || '(sin pod)'}`
    )
    .join('; ');
}

export function validateGrid(
  grid: GridSlot[],
  programs: ProgramContainer[],
  enforceFiveMin: boolean
): GridValidationIssue[] {
  const issues: GridValidationIssue[] = [];
  const sorted = [...grid].sort((a, b) => a.startMin - b.startMin);
  const programMap = new Map(programs.map((p) => [p.id, p]));

  for (let i = 0; i < sorted.length; i++) {
    const slot = sorted[i];
    if (!programMap.has(slot.programId)) {
      issues.push({
        id: `iss-missing-${slot.id}`,
        severity: 'error',
        code: 'MISSING_PROGRAM',
        slotId: slot.id,
        atTime: slot.startTime,
        message: `El bloque ${slot.startTime} apunta a un programa inexistente (${slot.programId}).`,
      });
    }

    if (enforceFiveMin && (slot.startMin % 5 !== 0 || slot.endMin % 5 !== 0)) {
      issues.push({
        id: `iss-boundary-${slot.id}`,
        severity: 'error',
        code: 'BOUNDARY_NOT_5M',
        slotId: slot.id,
        atTime: slot.startTime,
        message: `Bloque ${slot.startTime}–${slot.endTime} no alinea en frontera :00/:05.`,
      });
    }

    if (i > 0) {
      const prev = sorted[i - 1];
      if (slot.startMin < prev.endMin) {
        issues.push({
          id: `iss-overlap-${slot.id}`,
          severity: 'error',
          code: 'OVERLAP',
          slotId: slot.id,
          atTime: slot.startTime,
          message: `Solapamiento entre ${prev.startTime}–${prev.endTime} y ${slot.startTime}–${slot.endTime}.`,
        });
      } else if (slot.startMin > prev.endMin) {
        issues.push({
          id: `iss-gap-${slot.id}`,
          severity: 'warning',
          code: 'GAP',
          slotId: slot.id,
          atTime: prev.endTime,
          message: `Hueco sin resolver de ${slot.startMin - prev.endMin} min entre ${prev.endTime} y ${slot.startTime}.`,
        });
      }
    }
  }

  if (sorted.length > 0) {
    if (sorted[0].startMin > 0) {
      issues.push({
        id: 'iss-head-gap',
        severity: 'warning',
        code: 'GAP',
        atTime: '00:00',
        message: `Inicio de jornada descubierto desde 00:00 hasta ${sorted[0].startTime}.`,
      });
    }
    const last = sorted[sorted.length - 1];
    if (last.endMin < 1440) {
      issues.push({
        id: 'iss-tail-gap',
        severity: 'warning',
        code: 'DAY_INCOMPLETE',
        atTime: last.endTime,
        message: `Restan ${1440 - last.endMin} min sin programar desde ${last.endTime} hasta 24:00.`,
      });
    }
  } else {
    issues.push({
      id: 'iss-empty-grid',
      severity: 'warning',
      code: 'DAY_INCOMPLETE',
      atTime: '00:00',
      message: 'La parrilla diaria está vacía.',
    });
  }

  return issues;
}

export function compileLinearSchedule(params: {
  grid: GridSlot[];
  programs: ProgramContainer[];
  assets: MediaAsset[];
  pods: AdPod[];
  cues: VodCueMap;
  metadataConfig: MetadataConfig;
}): CompiledSchedule {
  const { grid, programs, assets, pods, cues, metadataConfig } = params;
  const assetMap = new Map(assets.map((a) => [a.id, a]));
  const programMap = new Map(programs.map((p) => [p.id, p]));
  const podMap = new Map(pods.map((p) => [p.id, p]));
  const sortedGrid = [...grid].sort((a, b) => a.startMin - b.startMin);
  const issues = validateGrid(sortedGrid, programs, metadataConfig.enforceFiveMinBoundaries);

  const queue: PlayoutQueueItem[] = [];
  let idx = 0;

  for (const slot of sortedGrid) {
    const program = programMap.get(slot.programId);
    if (!program) continue;

    const slotStartSec = slot.startMin * 60;
    const slotEndSec = slot.endMin * 60;
    let cursorSec = slotStartSec;

    for (const item of program.items) {
      if (item.hidden) continue;
      if (cursorSec >= slotEndSec && metadataConfig.overflowPolicy === 'trim') {
        break;
      }

      const adPodRef = item.podOverrideId || item.podId;
      if (item.itemType === 'ad_pod' && adPodRef) {
        const pod = podMap.get(adPodRef);
        if (pod) {
          const podLimit = podInstanceLimitSec(item, pod);
          const podSpots = slicePodItemsForDuration(pod, podLimit);
          const podEmittedSec =
            roundSec(podSpots.reduce((sum, spot) => sum + spot.nominalSec, 0)) || pod.targetDurationSec;
          for (let pIdx = 0; pIdx < podSpots.length; pIdx++) {
            const { podItem, nominalSec } = podSpots[pIdx];
            const asset = assetMap.get(podItem.assetId) ?? assetMap.get(pod.fallbackAssetId);
            const remainingSlot = Math.max(0, slotEndSec - cursorSec);
            const dur =
              metadataConfig.overflowPolicy === 'trim'
                ? Math.min(nominalSec, remainingSlot)
                : nominalSec;
            if (dur <= 0) continue;

            const isFirst = pIdx === 0;
            const isLast = pIdx === podSpots.length - 1;
            const emitCueOut = pod.scte35.enabled && (item.scteEmitCueOut ?? true);
            const emitCueIn = pod.scte35.enabled && (item.scteEmitCueIn ?? true);
            const signal: 'CUE-OUT' | 'CUE-IN' | 'NONE' =
              emitCueOut && isFirst
                ? 'CUE-OUT'
                : emitCueIn && isLast
                  ? 'CUE-IN'
                  : 'NONE';

            queue.push({
              index: idx++,
              id: `q-${slot.id}-${item.id}-${pIdx}`,
              gridSlotId: slot.id,
              programId: program.id,
              programTitle: program.title,
              itemType: podItemQueueType(podItem.role, asset),
              title: podItem.title,
              assetId: asset?.id ?? podItem.assetId,
              slug: asset?.slug ?? 'slate-estacion',
              filePath: asset?.filePath ?? '/media-uploads/slate.mp4',
              inSec: Math.max(0, podItem.inSec ?? 0),
              outSec: Math.max(0, podItem.inSec ?? 0) + dur,
              durationSec: dur,
              startClock: formatClock(cursorSec),
              endClock: formatClock(cursorSec + dur),
              startSecOfDay: cursorSec,
              endSecOfDay: cursorSec + dur,
              rating: program.rating,
              blockId: item.id,
              fadeMs: normalizeFadeMs(item.fadeMs),
              scte35:
                signal !== 'NONE'
                  ? {
                      signal,
                      // El evento lo define la ventana (avail), no el nodo del
                      // programa: así un nodo creado con el valor viejo no deja
                      // la pausa apuntando a un pool distinto.
                      eventId: String(pod.scte35.spliceEventId),
                      upid: pod.scte35.upid,
                      availSec: podEmittedSec,
                      poolId: pod.id,
                    }
                  : undefined,
              trimmed: dur < podItem.durationSec - 0.0005,
            });
            cursorSec += dur;
          }
          continue;
        }
      }

      const asset = item.assetId ? assetMap.get(item.assetId) : assetMap.get(metadataConfig.autoFillerAssetId);
      const cueEntry = item.assetId ? cues[item.assetId] : undefined;
      const virtualSeg = item.segmentId && cueEntry ? cueEntry.segments.find((s) => s.id === item.segmentId) : undefined;
      // Con partición por fronteras, el capítulo manda: el ítem no puede llevar
      // un recorte propio que lo contradiga.
      const partitionLocked = Boolean(cueEntry?.boundaries?.length && virtualSeg);
      const inSec = roundSec(
        partitionLocked ? virtualSeg!.inSec : item.inSec ?? virtualSeg?.inSec ?? 0
      );
      const rawOutSec = roundSec(
        partitionLocked
          ? virtualSeg!.outSec
          : item.outSec ?? virtualSeg?.outSec ?? inSec + item.durationSec
      );

      // Subtract non-destructive hidden/omitted sections from [inSec, rawOutSec] (sub-second frame precision)
      const rawHidden = (cueEntry?.hiddenRanges ?? [])
        .map((h) => ({
          ...h,
          startSec: roundSec(Math.max(0, h.startSec)),
          endSec: roundSec(h.endSec),
        }))
        .filter((h) => h.endSec - h.startSec >= 0.04)
        .sort((a, b) => a.startSec - b.startSec);

      const mergedHidden: Array<{ startSec: number; endSec: number }> = [];
      for (const h of rawHidden) {
        const last = mergedHidden[mergedHidden.length - 1];
        if (!last || h.startSec > last.endSec) {
          mergedHidden.push({ startSec: h.startSec, endSec: h.endSec });
        } else {
          last.endSec = Math.max(last.endSec, h.endSec);
        }
      }

      const visibleSpans: Array<{ start: number; end: number }> = [];
      if (item.itemType === 'asset' || item.itemType === 'virtual_segment') {
        let spanCursor = inSec;
        for (const h of mergedHidden) {
          if (h.endSec <= spanCursor || h.startSec >= rawOutSec) continue;
          if (h.startSec > spanCursor + 0.04) {
            visibleSpans.push({ start: roundSec(spanCursor), end: roundSec(Math.min(rawOutSec, h.startSec)) });
          }
          spanCursor = roundSec(Math.max(spanCursor, Math.min(rawOutSec, h.endSec)));
        }
        if (spanCursor + 0.04 < rawOutSec) {
          visibleSpans.push({ start: roundSec(spanCursor), end: roundSec(rawOutSec) });
        }
      } else if (rawOutSec > inSec) {
        visibleSpans.push({ start: inSec, end: rawOutSec });
      }

      const isContentItem = item.itemType === 'asset' || item.itemType === 'virtual_segment';
      const effectiveSpans = isContentItem
        ? applyInstanceTrimToSpans(
            visibleSpans,
            item.instanceTrimStartSec ?? 0,
            item.instanceTrimEndSec ?? 0
          )
        : visibleSpans;

      const allNodes = cueEntry?.nodes
        ? [...cueEntry.nodes]
            .map((node) => {
              const atSec = resolveNodeAtSec(node, cueEntry.boundaries);
              return atSec === node.atSec ? node : { ...node, atSec };
            })
            .filter((node) => {
              const hasOverride = item.nodeStates
                ? Object.prototype.hasOwnProperty.call(item.nodeStates, node.id)
                : false;
              return hasOverride
                ? item.nodeStates![node.id]
                : node.enabledByDefault ?? true;
            })
            .sort((a, b) => a.atSec - b.atSec)
        : [];

      for (const span of effectiveSpans) {
        const spanNodes =
          item.itemType === 'asset' || item.itemType === 'virtual_segment'
            ? allNodes.filter((n) => n.atSec > span.start + 0.04 && n.atSec < span.end - 0.04)
            : [];

        if (spanNodes.length > 0) {
          let segStart = span.start;
          for (const node of spanNodes) {
            const nodeAt = roundSec(node.atSec);
            const partDur = roundSec(nodeAt - segStart);
            if (partDur >= 0.04) {
              const remainingSlot = Math.max(0, roundSec(slotEndSec - cursorSec));
              const actualDur = roundSec(
                metadataConfig.overflowPolicy === 'trim' ? Math.min(partDur, remainingSlot) : partDur
              );
              if (actualDur >= 0.04) {
                const segOut = roundSec(segStart + actualDur);
                const nextCursor = roundSec(cursorSec + actualDur);
                queue.push({
                  index: idx++,
                  id: `q-${slot.id}-${item.id}-part-${segStart}`,
                  gridSlotId: slot.id,
                  programId: program.id,
                  programTitle: program.title,
                  itemType: 'virtual_segment',
                  title: `${item.title} (${segStart}s–${segOut}s)`,
                  assetId: asset?.id ?? 'unknown',
                  slug: asset?.slug ?? 'master',
                  filePath: asset?.filePath ?? '',
                  inSec: segStart,
                  outSec: segOut,
                  durationSec: actualDur,
                  startClock: formatClock(cursorSec),
                  endClock: formatClock(nextCursor),
                  startSecOfDay: cursorSec,
                  endSecOfDay: nextCursor,
                  rating: asset?.rating ?? program.rating,
                  trimmed: actualDur < partDur,
                });
                cursorSec = nextCursor;
              }
            }

            const nodeTanda = effectiveNodeTanda(item, node);
            const nodePod =
              nodeTanda.isAd && nodeTanda.podId ? podMap.get(nodeTanda.podId) : undefined;
            if (nodeTanda.isAd && nodePod) {
              const pod = nodePod;
              const nodeLimit = nodePodLimitSec(nodeTanda, pod, node.durationSec);
              const podSpots = slicePodItemsForDuration(pod, nodeLimit);
              const podEmittedSec =
                roundSec(podSpots.reduce((sum, spot) => sum + spot.nominalSec, 0)) ||
                pod.targetDurationSec;
              for (let pIdx = 0; pIdx < podSpots.length; pIdx++) {
                const { podItem, nominalSec } = podSpots[pIdx];
                const podAsset = assetMap.get(podItem.assetId);
                const remainingSlot = Math.max(0, roundSec(slotEndSec - cursorSec));
                const actualDur = roundSec(
                  metadataConfig.overflowPolicy === 'trim' ? Math.min(nominalSec, remainingSlot) : nominalSec
                );
                if (actualDur < 0.04) continue;
                const isFirst = pIdx === 0;
                const isLast = pIdx === podSpots.length - 1;
                const nextCursor = roundSec(cursorSec + actualDur);
                queue.push({
                  index: idx++,
                  id: `q-${slot.id}-${node.id}-${pIdx}`,
                  gridSlotId: slot.id,
                  programId: program.id,
                  programTitle: program.title,
                  itemType: podItemQueueType(podItem.role, podAsset),
                  title: podItem.title,
                  assetId: podAsset?.id ?? podItem.assetId,
                  slug: podAsset?.slug ?? 'ad-spot',
                  filePath: podAsset?.filePath ?? '',
                  inSec: Math.max(0, podItem.inSec ?? 0),
                  outSec: Math.max(0, podItem.inSec ?? 0) + actualDur,
                  durationSec: actualDur,
                  startClock: formatClock(cursorSec),
                  endClock: formatClock(nextCursor),
                  startSecOfDay: cursorSec,
                  endSecOfDay: nextCursor,
                  rating: program.rating,
                  scte35:
                    pod.scte35.enabled && (isFirst || isLast)
                      ? {
                          signal: isFirst ? 'CUE-OUT' : 'CUE-IN',
                          // La ventana manda; el campo del nodo puede haber
                          // quedado con el evento de una versión anterior.
                          eventId: String(pod.scte35.spliceEventId),
                          upid: pod.scte35.upid,
                          availSec: podEmittedSec,
                        }
                      : undefined,
                  blockId: node.id,
                  fadeMs: nodeTanda.fadeMs,
                });
                cursorSec = nextCursor;
              }
            } else {
              const slateAsset = assetMap.get(metadataConfig.autoFillerAssetId);
              const remainingSlot = Math.max(0, roundSec(slotEndSec - cursorSec));
              const nodeDur = nodeTanda.durationOverrideSec ?? node.durationSec;
              const actualDur = roundSec(
                metadataConfig.overflowPolicy === 'trim' ? Math.min(nodeDur, remainingSlot) : nodeDur
              );
              if (actualDur >= 0.04) {
                const nextCursor = roundSec(cursorSec + actualDur);
                queue.push({
                  index: idx++,
                  id: `q-${slot.id}-${node.id}`,
                  gridSlotId: slot.id,
                  programId: program.id,
                  programTitle: program.title,
                  itemType: 'slate_filler',
                  title: node.note ?? 'Nodo Slate / Relleno',
                  assetId: slateAsset?.id ?? 'asset-slate-margarita',
                  slug: slateAsset?.slug ?? 'slate-margarita',
                  filePath: slateAsset?.filePath ?? '',
                  inSec: 0,
                  outSec: actualDur,
                  durationSec: actualDur,
                  startClock: formatClock(cursorSec),
                  endClock: formatClock(nextCursor),
                  startSecOfDay: cursorSec,
                  endSecOfDay: nextCursor,
                  rating: program.rating,
                  blockId: node.id,
                  fadeMs: nodeTanda.fadeMs,
                });
                cursorSec = nextCursor;
              }
            }
            segStart = nodeAt;
          }

          const tailDur = roundSec(span.end - segStart);
          if (tailDur >= 0.04) {
            const remainingSlot = Math.max(0, roundSec(slotEndSec - cursorSec));
            const actualDur = roundSec(
              metadataConfig.overflowPolicy === 'trim' ? Math.min(tailDur, remainingSlot) : tailDur
            );
            if (actualDur >= 0.04) {
              const segOut = roundSec(segStart + actualDur);
              const nextCursor = roundSec(cursorSec + actualDur);
              queue.push({
                index: idx++,
                id: `q-${slot.id}-${item.id}-tail-${segStart}`,
                gridSlotId: slot.id,
                programId: program.id,
                programTitle: program.title,
                itemType: 'virtual_segment',
                title: `${item.title} (${segStart}s–${segOut}s)`,
                assetId: asset?.id ?? 'unknown',
                slug: asset?.slug ?? 'master',
                filePath: asset?.filePath ?? '',
                inSec: segStart,
                outSec: segOut,
                durationSec: actualDur,
                startClock: formatClock(cursorSec),
                endClock: formatClock(nextCursor),
                startSecOfDay: cursorSec,
                endSecOfDay: nextCursor,
                rating: asset?.rating ?? program.rating,
                trimmed: actualDur < tailDur,
              });
              cursorSec = nextCursor;
            }
          }
        } else {
          const spanDur = roundSec(span.end - span.start);
          if (spanDur < 0.04) continue;
          const remainingSlot = Math.max(0, roundSec(slotEndSec - cursorSec));
          const dur = roundSec(
            metadataConfig.overflowPolicy === 'trim' ? Math.min(spanDur, remainingSlot) : spanDur
          );
          if (dur < 0.04) continue;

          const segOut = roundSec(span.start + dur);
          const nextCursor = roundSec(cursorSec + dur);
          queue.push({
            index: idx++,
            id: `q-${slot.id}-${item.id}-${span.start}`,
            gridSlotId: slot.id,
            programId: program.id,
            programTitle: program.title,
            itemType:
              item.itemType === 'slate'
                ? 'slate_filler'
                : item.itemType === 'bumper'
                  ? 'bumper'
                  : item.itemType === 'virtual_segment' || mergedHidden.length > 0
                    ? 'virtual_segment'
                    : 'program_clip',
            title:
              mergedHidden.length > 0 && (item.itemType === 'asset' || item.itemType === 'virtual_segment')
                ? `${item.title} (${span.start}s–${segOut}s)`
                : item.title,
            assetId: asset?.id ?? item.assetId ?? metadataConfig.autoFillerAssetId,
            slug: asset?.slug ?? 'slate-margarita',
            filePath: asset?.filePath ?? '',
            inSec: span.start,
            outSec: segOut,
            durationSec: dur,
            startClock: formatClock(cursorSec),
            endClock: formatClock(nextCursor),
            startSecOfDay: cursorSec,
            endSecOfDay: nextCursor,
            rating: asset?.rating ?? program.rating,
            trimmed: dur < spanDur,
            ...(() => {
              // Solo los bloques explícitos de interrupción (bumper/slate)
              // forman grupo de fundido. El relleno automático es contenido.
              const isInterrupt =
                !item.autoGenerated && (item.itemType === 'bumper' || item.itemType === 'slate');
              return isInterrupt
                ? { blockId: item.id, fadeMs: normalizeFadeMs(item.fadeMs) }
                : {};
            })(),
          });
          cursorSec = nextCursor;
        }
      }
    }
  }

  for (const queueItem of queue) {
    const queueAsset = assetMap.get(queueItem.assetId);
    if (queueAsset && (queueAsset.status ?? 'active') !== 'active') {
      queueItem.assetArchived = true;
    }
  }

  const interruptClusters = buildInterruptClusters(queue);
  const transitions = transitionsFromClusters(interruptClusters, queue);

  return {
    compiledAt: new Date().toISOString(),
    channelName: metadataConfig.channelName,
    totalDurationSec: queue.reduce((sum, q) => sum + q.durationSec, 0),
    itemCount: queue.length,
    validGrid: issues.filter((i) => i.severity === 'error').length === 0,
    issues,
    queue,
    transitions,
    interruptClusters,
  };
}

export function buildHlsManifest(
  schedule: CompiledSchedule,
  loop: LoopConfig,
  metadataConfig: MetadataConfig,
  slateInfo: SlateInfo,
  sources?: MediaAsset[],
  avails?: AdAvailTemplate[],
  adConnector?: ExternalAdConnectorConfig,
  onItemAired?: (item: PlayoutQueueItem) => void,
  onLoopItemAired?: (info: {
    itemId: string;
    assetId: string;
    title: string;
    durationSec: number;
    unavailable: boolean;
  }) => void,
  opts?: {
    nowMsOverride?: number;
    warmAhead?: boolean;
    replaceAdsWithSlate?: boolean;
    emitScte35?: boolean;
    slateSlugOverride?: string | null;
    prewarmPriority?: number;
    windowSegmentsOverride?: number;
  }
): string {
  const resolvedSources = (
    sources ?? readJson<MediaAsset[]>(resolveConfinedPath(LAB_DIR, 'sources.json'), [])
  ).map((s) => ({ ...s, status: s.status ?? 'active' }));
  return buildLiveHlsManifest({
    schedule,
    loop,
    metadataConfig,
    slateInfo,
    sources: resolvedSources,
    avails,
    adConnector,
    onItemAired,
    onLoopItemAired,
    nowMsOverride: opts?.nowMsOverride,
    warmAhead: opts?.warmAhead,
    replaceAdsWithSlate: opts?.replaceAdsWithSlate,
    emitScte35: opts?.emitScte35,
    slateSlugOverride: opts?.slateSlugOverride,
    prewarmPriority: opts?.prewarmPriority,
    windowSegmentsOverride: opts?.windowSegmentsOverride,
  });
}

function seedInitialLab(): void {
  ensureDir(LAB_DIR);
  ensureDir(LAB_AD_DIR);
  ensureDir(GRID_BACKUPS_DIR);
  ensureDir(AD_META_BACKUPS_DIR);
  ensureDir(CHECKPOINTS_DIR);
  ensureDir(LAB_GRIDS_DIR);
  ensureDir(VOD_LAB_DIR);
  ensureDir(MEDIA_UPLOADS_DIR);

  const sourcesPath = resolveConfinedPath(LAB_DIR, 'sources.json');
  if (fs.existsSync(sourcesPath)) {
    return;
  }

  const now = new Date().toISOString();

  const initialSources: MediaAsset[] = [
    {
      id: 'asset-doc-patagonia',
      slug: 'patagonia-costa-sur-master',
      title: 'Patagonia Costa Sur — Master 4K',
      kind: 'long_vod',
      category: 'Documentales',
      tags: ['naturaleza', 'estreno', 'master-largo'],
      rating: 'ATP',
      durationSec: 2700,
      fileName: 'patagonia-costa-sur-master.mp4',
      filePath: '/vod-lab/patagonia-costa-sur-master/master.mp4',
      videoCodec: 'H.264 High@L4.2',
      audioCodec: 'AAC-LC 48kHz',
      resolution: '1920x1080',
      fps: 29.97,
      ingestedAt: now,
      updatedAt: now,
    },
    {
      id: 'asset-mag-cafe-musica',
      slug: 'sesion-estudio-margarita-ep04',
      title: 'Sesión Estudio Margarita Ep. 04',
      kind: 'long_vod',
      category: 'Música & Cultura',
      tags: ['acustico', 'estudio', 'vivo'],
      rating: '+13',
      durationSec: 1620,
      fileName: 'sesion-estudio-margarita-ep04.mp4',
      filePath: '/vod-lab/sesion-estudio-margarita-ep04/master.mp4',
      videoCodec: 'H.264 High@L4.1',
      audioCodec: 'AAC-LC 48kHz',
      resolution: '1920x1080',
      fps: 29.97,
      ingestedAt: now,
      updatedAt: now,
    },
    {
      id: 'asset-cine-nocturno',
      slug: 'archivo-cine-nocturno-12',
      title: 'Archivo Cine Nocturno #12',
      kind: 'program',
      category: 'Cine Independiente',
      tags: ['ficcion', 'festival'],
      rating: '+16',
      durationSec: 1580,
      fileName: 'archivo-cine-nocturno-12.mp4',
      filePath: '/vod-lab/archivo-cine-nocturno-12/master.mp4',
      videoCodec: 'H.264',
      audioCodec: 'AAC-LC',
      resolution: '1920x1080',
      fps: 24,
      ingestedAt: now,
      updatedAt: now,
    },
    {
      id: 'asset-micro-diseno',
      slug: 'micro-arquitectura-urbana',
      title: 'Micro Arquitectura Urbana',
      kind: 'program',
      category: 'Cultura',
      tags: ['capsula', '5min'],
      rating: 'ATP',
      durationSec: 270,
      fileName: 'micro-arquitectura-urbana.mp4',
      filePath: '/vod-lab/micro-arquitectura-urbana/master.mp4',
      videoCodec: 'H.264',
      audioCodec: 'AAC-LC',
      resolution: '1920x1080',
      fps: 29.97,
      ingestedAt: now,
      updatedAt: now,
    },
    {
      id: 'asset-bumper-id',
      slug: 'margarita-id-estacion-10s',
      title: 'Margarita Channel — Identificador 10s',
      kind: 'bumper',
      category: 'Continuidad',
      tags: ['id', 'station-id'],
      rating: 'ATP',
      durationSec: 10,
      fileName: 'margarita-id-estacion-10s.mp4',
      filePath: '/vod-lab/margarita-id-estacion-10s/master.mp4',
      videoCodec: 'H.264',
      audioCodec: 'AAC-LC',
      resolution: '1920x1080',
      fps: 29.97,
      ingestedAt: now,
      updatedAt: now,
    },
    {
      id: 'asset-promo-prime',
      slug: 'promo-prime-noche-20s',
      title: 'Promo Prime Nocturno 20s',
      kind: 'promo',
      category: 'Promociones',
      tags: ['prime', 'promo'],
      rating: 'ATP',
      durationSec: 20,
      fileName: 'promo-prime-noche-20s.mp4',
      filePath: '/vod-lab/promo-prime-noche-20s/master.mp4',
      videoCodec: 'H.264',
      audioCodec: 'AAC-LC',
      resolution: '1920x1080',
      fps: 29.97,
      ingestedAt: now,
      updatedAt: now,
    },
    {
      id: 'asset-ad-cafe-sur',
      slug: 'spot-cafe-austral-30s',
      title: 'Spot Café Austral Origen 30s',
      kind: 'ad',
      category: 'Comerciales',
      tags: ['alimentos', '30s'],
      rating: 'ATP',
      durationSec: 30,
      fileName: 'spot-cafe-austral-30s.mp4',
      filePath: '/vod-lab/spot-cafe-austral-30s/master.mp4',
      videoCodec: 'H.264',
      audioCodec: 'AAC-LC',
      resolution: '1920x1080',
      fps: 29.97,
      ingestedAt: now,
      updatedAt: now,
    },
    {
      id: 'asset-ad-movilidad',
      slug: 'spot-bicis-electricas-20s',
      title: 'Spot Movilidad Urbana E-Bike 20s',
      kind: 'ad',
      category: 'Comerciales',
      tags: ['movilidad', '20s'],
      rating: 'ATP',
      durationSec: 20,
      fileName: 'spot-bicis-electricas-20s.mp4',
      filePath: '/vod-lab/spot-bicis-electricas-20s/master.mp4',
      videoCodec: 'H.264',
      audioCodec: 'AAC-LC',
      resolution: '1920x1080',
      fps: 29.97,
      ingestedAt: now,
      updatedAt: now,
    },
    {
      id: 'asset-ad-audio-hi',
      slug: 'spot-audio-studio-15s',
      title: 'Spot Monitores Studio Pro 15s',
      kind: 'ad',
      category: 'Comerciales',
      tags: ['tecnologia', '15s'],
      rating: 'ATP',
      durationSec: 15,
      fileName: 'spot-audio-studio-15s.mp4',
      filePath: '/vod-lab/spot-audio-studio-15s/master.mp4',
      videoCodec: 'H.264',
      audioCodec: 'AAC-LC',
      resolution: '1920x1080',
      fps: 29.97,
      ingestedAt: now,
      updatedAt: now,
    },
    {
      id: 'asset-slate-margarita',
      slug: 'slate-margarita-continuidad',
      title: 'Slate Continuidad Margarita Channel',
      kind: 'slate',
      category: 'Continuidad',
      tags: ['slate', 'relleno', 'fallback'],
      rating: 'ATP',
      durationSec: 300,
      fileName: 'slate-margarita-continuidad.mp4',
      filePath: '/vod-lab/slate-margarita-continuidad/master.mp4',
      videoCodec: 'H.264',
      audioCodec: 'AAC-LC',
      resolution: '1920x1080',
      fps: 29.97,
      ingestedAt: now,
      updatedAt: now,
    },
  ];

  const vodDurations: Record<string, number> = {};
  for (const a of initialSources) {
    vodDurations[a.id] = a.durationSec;
  }

  const initialCues: VodCueMap = {
    'asset-doc-patagonia': {
      assetId: 'asset-doc-patagonia',
      segments: [
        { id: 'seg-pat-1', label: 'Acto I — Fiordos y Glaciares', inSec: 0, outSec: 840, kind: 'episode_part', notes: 'Apertura sin corte duro' },
        { id: 'seg-pat-2', label: 'Acto II — Ruta de Pescadores', inSec: 840, outSec: 1740, kind: 'episode_part', notes: 'Bloque central' },
        { id: 'seg-pat-3', label: 'Acto III — Epílogo Austral', inSec: 1740, outSec: 2700, kind: 'epilogue' },
      ],
      nodes: [
        { id: 'node-pat-1', atSec: 840, type: 'ad_break', podId: 'pod-prime-90', durationSec: 90, scte35EventId: '4101', note: 'Corte comercial acto I -> II' },
        { id: 'node-pat-2', atSec: 1740, type: 'ad_break', podId: 'pod-express-60', durationSec: 60, scte35EventId: '4102', note: 'Corte comercial acto II -> III' },
      ],
      updatedAt: now,
    },
    'asset-mag-cafe-musica': {
      assetId: 'asset-mag-cafe-musica',
      segments: [
        { id: 'seg-mag-1', label: 'Set Acústico Parte A', inSec: 0, outSec: 810, kind: 'episode_part' },
        { id: 'seg-mag-2', label: 'Entrevista y Tema Final', inSec: 810, outSec: 1620, kind: 'episode_part' },
      ],
      nodes: [
        { id: 'node-mag-1', atSec: 810, type: 'ad_break', podId: 'pod-express-60', durationSec: 60, scte35EventId: '4201', note: 'Pausa intermedia en estudio' },
      ],
      updatedAt: now,
    },
  };

  const initialCampaigns: AdCampaign[] = [
    {
      id: 'camp-austral',
      name: 'Café Austral Otoño',
      advertiser: 'Tostadores del Sur S.A.',
      priority: 10,
      active: true,
      targetImpressions: 12000,
      deliveredImpressions: 4320,
      startDate: '2026-11-01',
      endDate: '2026-12-31',
    },
    {
      id: 'camp-ebike',
      name: 'Movilidad Urbana Q4',
      advertiser: 'VeloCity Bikes',
      priority: 8,
      active: true,
      targetImpressions: 8500,
      deliveredImpressions: 3110,
      startDate: '2026-11-15',
      endDate: '2026-12-31',
    },
  ];

  const initialCreatives: AdCreative[] = [
    {
      id: 'crea-cafe-30',
      campaignId: 'camp-austral',
      assetId: 'asset-ad-cafe-sur',
      title: 'Café Austral Origen 30s',
      durationSec: 30,
      weight: 60,
      scteUpid: 'AD-CAFE-0030',
      active: true,
    },
    {
      id: 'crea-ebike-20',
      campaignId: 'camp-ebike',
      assetId: 'asset-ad-movilidad',
      title: 'Movilidad E-Bike 20s',
      durationSec: 20,
      weight: 40,
      scteUpid: 'AD-EBIKE-0020',
      active: true,
    },
    {
      id: 'crea-audio-15',
      campaignId: 'camp-ebike',
      assetId: 'asset-ad-audio-hi',
      title: 'Monitores Studio Pro 15s',
      durationSec: 15,
      weight: 30,
      scteUpid: 'AD-AUDIO-0015',
      active: true,
    },
  ];

  const initialPods: AdPod[] = [
    recalculateAdPod(
      {
        id: 'pod-express-60',
        name: 'Tanda Express 60s',
        targetDurationSec: 60,
        items: [
          { id: 'pi-1', role: 'bumper', assetId: 'asset-bumper-id', title: 'Margarita ID 10s', durationSec: 10 },
          { id: 'pi-2', role: 'commercial', creativeId: 'crea-cafe-30', assetId: 'asset-ad-cafe-sur', title: 'Café Austral Origen 30s', durationSec: 30 },
          { id: 'pi-3', role: 'promo', assetId: 'asset-promo-prime', title: 'Promo Prime Nocturno 20s', durationSec: 20 },
        ],
        actualContentSec: 60,
        slatePaddingSec: 0,
        overflowSec: 0,
        fallbackAssetId: 'asset-slate-margarita',
        scte35: {
          enabled: true,
          spliceEventId: 4201,
          upid: 'MARG-POD-60-01',
          segmentationTypeId: '0x34',
          preRollSec: 2,
          autoReturn: true,
        },
        updatedAt: now,
      },
      initialSources
    ),
    recalculateAdPod(
      {
        id: 'pod-prime-90',
        name: 'Tanda Prime 90s',
        targetDurationSec: 90,
        items: [
          { id: 'pi-4', role: 'bumper', assetId: 'asset-bumper-id', title: 'Margarita ID 10s', durationSec: 10 },
          { id: 'pi-5', role: 'commercial', creativeId: 'crea-cafe-30', assetId: 'asset-ad-cafe-sur', title: 'Café Austral Origen 30s', durationSec: 30 },
          { id: 'pi-6', role: 'commercial', creativeId: 'crea-ebike-20', assetId: 'asset-ad-movilidad', title: 'Movilidad E-Bike 20s', durationSec: 20 },
          { id: 'pi-7', role: 'commercial', creativeId: 'crea-audio-15', assetId: 'asset-ad-audio-hi', title: 'Monitores Studio Pro 15s', durationSec: 15 },
        ],
        actualContentSec: 75,
        slatePaddingSec: 15,
        overflowSec: 0,
        fallbackAssetId: 'asset-slate-margarita',
        scte35: {
          enabled: true,
          spliceEventId: 4101,
          upid: 'MARG-POD-90-01',
          segmentationTypeId: '0x34',
          preRollSec: 2,
          autoReturn: true,
        },
        updatedAt: now,
      },
      initialSources
    ),
  ];

  const initialTriggers: ScteTriggerRule[] = [
    {
      id: 'trig-pod-out',
      name: 'Splice Insert Comercial (CUE-OUT)',
      triggerType: 'CUE-OUT',
      segmentationTypeId: '0x34',
      upidPrefix: 'MARG-AD-',
      preRollMs: 2000,
      availDurationSec: 90,
      autoReturn: true,
      tagFormat: 'BOTH',
      enabled: true,
    },
    {
      id: 'trig-pod-in',
      name: 'Retorno a Programa (CUE-IN)',
      triggerType: 'CUE-IN',
      segmentationTypeId: '0x35',
      upidPrefix: 'MARG-PGM-',
      preRollMs: 0,
      availDurationSec: 0,
      autoReturn: false,
      tagFormat: 'EXT-X-DATERANGE',
      enabled: true,
    },
  ];

  const initialCursors: AdCursorsMap = {
    'camp-austral': { lastCreativeIndex: 0, totalServes: 148, updatedAt: now },
    'camp-ebike': { lastCreativeIndex: 1, totalServes: 96, updatedAt: now },
  };

  const initialLastDelivery: LastDeliveryState = {
    lastUpdatedAt: now,
    lastPodId: 'pod-prime-90',
    lastCreativeId: 'crea-cafe-30',
    lastScteEventId: '4101',
    asRunLog: [
      {
        id: 'ar-101',
        timestamp: now,
        eventType: 'PROGRAM',
        title: 'Patagonia Costa Sur — Bloque Estelar',
        assetId: 'asset-doc-patagonia',
        durationSec: 3600,
        status: 'AIRED',
      },
      {
        id: 'ar-102',
        timestamp: now,
        eventType: 'SCTE35_CUE_OUT',
        title: 'Tanda Prime 90s (CUE-OUT)',
        podId: 'pod-prime-90',
        scteEventId: '4101',
        durationSec: 90,
        status: 'AIRED',
      },
      {
        id: 'ar-103',
        timestamp: now,
        eventType: 'SLATE_FILL',
        title: 'Slate Continuidad Margarita Channel',
        assetId: 'asset-slate-margarita',
        durationSec: 15,
        status: 'AIRED',
      },
    ],
  };

  const initialPrograms: ProgramContainer[] = [
    recalculateProgram(
      {
        id: 'prog-patagonia-60',
        title: 'Especial Documental: Patagonia Costa Sur',
        category: 'Documentales',
        rating: 'ATP',
        targetMinutes: 60,
        targetSec: 3600,
        items: [
          { id: 'psi-1', itemType: 'bumper', assetId: 'asset-bumper-id', title: 'Margarita ID 10s', durationSec: 10 },
          { id: 'psi-2', itemType: 'asset', assetId: 'asset-doc-patagonia', title: 'Patagonia Costa Sur — Master 4K (con nodos)', durationSec: 2700, inSec: 0, outSec: 2700 },
          { id: 'psi-3', itemType: 'ad_pod', podId: 'pod-prime-90', title: 'Tanda Prime 90s', durationSec: 90 },
          { id: 'psi-4', itemType: 'virtual_segment', assetId: 'asset-mag-cafe-musica', segmentId: 'seg-mag-1', title: 'Bonus Acústico Margarita (in=0 out=720)', durationSec: 720, inSec: 0, outSec: 720 },
        ],
        contentDurationSec: 3520,
        fillerDurationSec: 80,
        overflowSec: 0,
        resolutionMode: 'auto_slate_padded',
        updatedAt: now,
      },
      'trim'
    ),
    recalculateProgram(
      {
        id: 'prog-sesion-30',
        title: 'Sesión Estudio Margarita Ep. 04',
        category: 'Música & Cultura',
        rating: '+13',
        targetMinutes: 30,
        targetSec: 1800,
        items: [
          { id: 'psi-5', itemType: 'bumper', assetId: 'asset-bumper-id', title: 'Margarita ID 10s', durationSec: 10 },
          { id: 'psi-6', itemType: 'asset', assetId: 'asset-mag-cafe-musica', title: 'Sesión Estudio Margarita Ep. 04', durationSec: 1620, inSec: 0, outSec: 1620 },
          { id: 'psi-7', itemType: 'ad_pod', podId: 'pod-express-60', title: 'Tanda Express 60s', durationSec: 60 },
        ],
        contentDurationSec: 1690,
        fillerDurationSec: 110,
        overflowSec: 0,
        resolutionMode: 'auto_slate_padded',
        updatedAt: now,
      },
      'trim'
    ),
    recalculateProgram(
      {
        id: 'prog-cine-30',
        title: 'Cine Nocturno — Cortos Independientes',
        category: 'Cine Independiente',
        rating: '+16',
        targetMinutes: 30,
        targetSec: 1800,
        items: [
          { id: 'psi-8', itemType: 'asset', assetId: 'asset-cine-nocturno', title: 'Archivo Cine Nocturno #12', durationSec: 1580, inSec: 0, outSec: 1580 },
          { id: 'psi-9', itemType: 'ad_pod', podId: 'pod-prime-90', title: 'Tanda Prime 90s', durationSec: 90 },
        ],
        contentDurationSec: 1670,
        fillerDurationSec: 130,
        overflowSec: 0,
        resolutionMode: 'auto_slate_padded',
        updatedAt: now,
      },
      'trim'
    ),
    recalculateProgram(
      {
        id: 'prog-capsula-05',
        title: 'Cápsula Arquitectura Urbana',
        category: 'Cultura',
        rating: 'ATP',
        targetMinutes: 5,
        targetSec: 300,
        items: [
          { id: 'psi-10', itemType: 'asset', assetId: 'asset-micro-diseno', title: 'Micro Arquitectura Urbana', durationSec: 270, inSec: 0, outSec: 270 },
          { id: 'psi-11', itemType: 'bumper', assetId: 'asset-bumper-id', title: 'Margarita ID 10s', durationSec: 10 },
        ],
        contentDurationSec: 280,
        fillerDurationSec: 20,
        overflowSec: 0,
        resolutionMode: 'auto_slate_padded',
        updatedAt: now,
      },
      'trim'
    ),
  ];

  // Seed a clean full-day 24h grid aligned to :00 and :05 boundaries
  const initialGrid: GridSlot[] = [
    { id: 'slot-0000', startTime: '00:00', endTime: '01:00', startMin: 0, endMin: 60, durationMin: 60, programId: 'prog-patagonia-60', programTitle: 'Especial Documental: Patagonia Costa Sur', category: 'Documentales', rating: 'ATP' },
    { id: 'slot-0100', startTime: '01:00', endTime: '01:30', startMin: 60, endMin: 90, durationMin: 30, programId: 'prog-cine-30', programTitle: 'Cine Nocturno — Cortos Independientes', category: 'Cine Independiente', rating: '+16' },
    { id: 'slot-0130', startTime: '01:30', endTime: '02:00', startMin: 90, endMin: 120, durationMin: 30, programId: 'prog-sesion-30', programTitle: 'Sesión Estudio Margarita Ep. 04', category: 'Música & Cultura', rating: '+13' },
    { id: 'slot-0200', startTime: '02:00', endTime: '02:05', startMin: 120, endMin: 125, durationMin: 5, programId: 'prog-capsula-05', programTitle: 'Cápsula Arquitectura Urbana', category: 'Cultura', rating: 'ATP' },
    { id: 'slot-0205', startTime: '02:05', endTime: '03:05', startMin: 125, endMin: 185, durationMin: 60, programId: 'prog-patagonia-60', programTitle: 'Especial Documental: Patagonia Costa Sur', category: 'Documentales', rating: 'ATP' },
    { id: 'slot-0305', startTime: '03:05', endTime: '03:35', startMin: 185, endMin: 215, durationMin: 30, programId: 'prog-sesion-30', programTitle: 'Sesión Estudio Margarita Ep. 04', category: 'Música & Cultura', rating: '+13' },
    { id: 'slot-0335', startTime: '03:35', endTime: '04:05', startMin: 215, endMin: 245, durationMin: 30, programId: 'prog-cine-30', programTitle: 'Cine Nocturno — Cortos Independientes', category: 'Cine Independiente', rating: '+16' },
  ];

  // Fill remaining hours up to 24:00 cleanly on :05 / :00 boundaries
  let cursorMin = 245;
  const cycle = [
    { id: 'prog-capsula-05', dur: 5 },
    { id: 'prog-patagonia-60', dur: 60 },
    { id: 'prog-sesion-30', dur: 30 },
    { id: 'prog-cine-30', dur: 30 },
  ];
  let cIdx = 0;
  while (cursorMin < 1440) {
    const remaining = 1440 - cursorMin;
    let pick = cycle[cIdx % cycle.length];
    if (remaining < pick.dur) {
      if (remaining >= 60) pick = { id: 'prog-patagonia-60', dur: 60 };
      else if (remaining >= 30) pick = { id: 'prog-sesion-30', dur: 30 };
      else pick = { id: 'prog-capsula-05', dur: 5 };
    }
    const dur = Math.min(pick.dur, remaining);
    const p = initialPrograms.find((pr) => pr.id === pick.id)!;
    initialGrid.push({
      id: `slot-${formatMinClock(cursorMin).replace(':', '')}`,
      startTime: formatMinClock(cursorMin),
      endTime: formatMinClock(cursorMin + dur),
      startMin: cursorMin,
      endMin: cursorMin + dur,
      durationMin: dur,
      programId: p.id,
      programTitle: p.title,
      category: p.category,
      rating: p.rating,
    });
    cursorMin += dur;
    cIdx++;
  }

  const detectedTz = 'America/Caracas';
  const metadataConfig: MetadataConfig = {
    channelName: INTERNAL_PROJECT_BASE,
    channelSlug: 'puig',
    internalBaseName: INTERNAL_PROJECT_BASE,
    channelTimezone: detectedTz,
    showServerClock: true,
    adProgressMode: 'per_clip',
    adClockMode: 'feed',
    adRecovery: 'none',
    adStallWatchdogSec: 0,
    adDebug: false,
    adOverlayShowBadge: true,
    adOverlayShowDuration: true,
    adOverlayShowTitle: true,
    adOverlayShowProgress: true,
    adOverlayShowIndex: true,
    adOverlayShowList: false,
    loopOverlayShowBadge: true,
    continuityMode: 'feed',
    channelBugEnabled: false,
    channelBugPosition: 'top-right',
    channelBugSizePct: 10,
    channelBugOpacityPct: 100,
    adBreakFadeDefaultMs: 0,
    enforceFiveMinBoundaries: true,
    overflowPolicy: 'trim',
    defaultRating: 'ATP',
    autoFillerAssetId: 'asset-slate-margarita',
    hlsSegmentDurationSec: 4,
    hlsWindowSegments: 10,
    targetResolution: '1280x720',
    targetFps: 30,
    targetFrameRateMode: 'CFR',
    strictProfileValidation: true,
    scte35Enabled: true,
    scte35DefaultPreRollSec: 2,
    updatedAt: now,
  };

  const epgConfig: EpgConfig = {
    channelId: 'puig.fast.tv',
    displayName: `${INTERNAL_PROJECT_BASE} HD`,
    language: 'es',
    timezone: detectedTz,
    lookaheadHours: 24,
    includeRatings: true,
    epgOutputUrl: '/api/hls/epg.xml',
    updatedAt: now,
  };

  const slateInfo: SlateInfo = {
    activeSlateId: 'asset-slate-margarita',
    title: `${INTERNAL_PROJECT_BASE} — Volvemos en instantes`,
    message: 'Continuidad automática de estación · Señal FAST lineal',
    subtitle: 'Playout Lab · Emisión 24/7',
    accentHex: '#F59E0B',
    audioMode: 'ambient_loop',
    updatedAt: now,
  };

  const loopConfig: LoopConfig = {
    active: false,
    activatedAt: null,
    reason: 'Standby operativo',
    items: [
      { id: 'loop-1', assetId: 'asset-bumper-id', title: 'Margarita ID 10s', durationSec: 10, order: 1 },
      { id: 'loop-2', assetId: 'asset-promo-prime', title: 'Promo Prime Nocturno 20s', durationSec: 20, order: 2 },
      { id: 'loop-3', assetId: 'asset-slate-margarita', title: 'Slate Continuidad Margarita Channel', durationSec: 300, order: 3 },
    ],
  };

  const vodMetaOverrides: VodMetaOverridesMap = {
    'asset-doc-patagonia': {
      overrideTitle: 'Patagonia Costa Sur (Edición Broadcast)',
      customTags: ['hdr-sdr-lut', 'closed-captions-es'],
      notes: 'Corte maestro sin destrucción en disco; nodos marcados a los 14m y 29m.',
    },
  };

  const compiled = compileLinearSchedule({
    grid: initialGrid,
    programs: initialPrograms,
    assets: initialSources,
    pods: initialPods,
    cues: initialCues,
    metadataConfig,
  });

  const liveNow: LiveNowState = computeLiveNowState(compiled, loopConfig, metadataConfig);

  writeJson(resolveConfinedPath(LAB_DIR, 'sources.json'), initialSources);
  writeJson(resolveConfinedPath(LAB_DIR, 'vod-durations.json'), vodDurations);
  writeJson(resolveConfinedPath(LAB_DIR, 'cues.json'), initialCues);
  writeJson(resolveConfinedPath(LAB_DIR, 'programs.json'), initialPrograms);
  writeJson(resolveConfinedPath(LAB_DIR, 'grid.json'), initialGrid);
  const seedGridDate = getChannelClockParts(metadataConfig.channelTimezone).dateIso;
  writeJson(resolveConfinedPath(LAB_GRIDS_DIR, `${seedGridDate}.json`), {
    date: seedGridDate,
    updatedAt: now,
    grid: initialGrid,
  });
  writeJson(resolveConfinedPath(LAB_DIR, 'grid-meta.json'), {
    activeDate: seedGridDate,
    updatedAt: now,
  });
  writeJson(resolveConfinedPath(LAB_DIR, 'schedule.json'), compiled);
  writeJson(resolveConfinedPath(LAB_DIR, 'loop.json'), loopConfig);
  writeJson(resolveConfinedPath(LAB_DIR, 'live-now.json'), liveNow);
  writeJson(resolveConfinedPath(LAB_DIR, 'slate-info.json'), slateInfo);
  writeJson(resolveConfinedPath(LAB_DIR, 'metadata-config.json'), metadataConfig);
  writeJson(resolveConfinedPath(LAB_DIR, 'epg-config.json'), epgConfig);
  writeJson(resolveConfinedPath(LAB_DIR, 'vod-meta-overrides.json'), vodMetaOverrides);

  writeJson(resolveConfinedPath(LAB_AD_DIR, 'campaigns.json'), initialCampaigns);
  writeJson(resolveConfinedPath(LAB_AD_DIR, 'creatives.json'), initialCreatives);
  writeJson(resolveConfinedPath(LAB_AD_DIR, 'pods.json'), initialPods);
  writeJson(resolveConfinedPath(LAB_AD_DIR, 'triggers.json'), initialTriggers);
  writeJson(resolveConfinedPath(LAB_AD_DIR, 'cursors.json'), initialCursors);
  writeJson(resolveConfinedPath(LAB_AD_DIR, 'last-delivery.json'), initialLastDelivery);

  for (const asset of initialSources) {
    syncVodSidecar(asset, initialCues[asset.id], vodMetaOverrides[asset.id]);
  }
}

export function getServerClockInfo(metadataConfig: MetadataConfig): ServerClockInfo {
  const nowDate = new Date();
  const serverTz = detectSystemTimeZone();
  const serverParts = getChannelClockParts(serverTz, nowDate);
  const channelParts = getChannelClockParts(metadataConfig.channelTimezone || serverTz, nowDate);

  return {
    serverTimeZone: serverParts.timeZone,
    serverIso: nowDate.toISOString(),
    serverClock: serverParts.clockStr,
    serverUtcOffset: serverParts.utcOffsetLabel,
    channelTimeZone: channelParts.timeZone,
    channelClock: channelParts.clockStr,
    channelUtcOffset: channelParts.utcOffsetLabel,
  };
}

/**
 * (Se mantiene el proxy /api/ads/media como única vía pública del player:
 * sirve desde disco cuando el creativo está en la videoteca compartida.)
 */
export function computeLiveNowState(
  schedule: CompiledSchedule,
  loop: LoopConfig,
  metadataConfig: MetadataConfig
): LiveNowState {
  const nowDate = new Date();
  const clock = getChannelClockParts(metadataConfig.channelTimezone, nowDate);
  const secOfDay = clock.secOfDay;

  if (loop.active) {
    // Mismo cálculo que los manifiestos para que el estado de aire refleje el
    // ítem real del loop y no un valor fijo.
    const segDur = getLoopSegmentDurationSec(metadataConfig);
    const loopItems = normalizeLoopTimelineItems(loop, segDur);
    const totalLoopDur = loopItems.reduce((sum, item) => sum + item.durationSec, 0);
    let elapsedSec = 0;
    let remainingSec = loop.items[0]?.durationSec ?? 60;
    if (totalLoopDur > 0) {
      const nowBucketSec =
        Math.floor(Math.floor(nowDate.getTime() / 1000) / segDur) * segDur;
      const anchorSec = getLoopAnchorSec(loop, segDur);
      const relSec = nowBucketSec - anchorSec;
      const offsetInLoop = ((relSec % totalLoopDur) + totalLoopDur) % totalLoopDur;
      let acc = 0;
      for (const item of loopItems) {
        if (offsetInLoop < acc + item.durationSec) {
          elapsedSec = offsetInLoop - acc;
          remainingSec = item.durationSec - elapsedSec;
          break;
        }
        acc += item.durationSec;
      }
    }
    return {
      channel: metadataConfig.channelName,
      mode: 'contingency_loop',
      hlsUrl: '/api/hls/live.m3u8',
      currentClock: formatClock(secOfDay),
      currentItem: null,
      nextItem: null,
      elapsedSec,
      remainingSec,
      scte35Active: false,
      activeScteEventId: null,
      updatedAt: nowDate.toISOString(),
    };
  }

  let currentItem: PlayoutQueueItem | null = null;
  let nextItem: PlayoutQueueItem | null = null;
  for (let i = 0; i < schedule.queue.length; i++) {
    const q = schedule.queue[i];
    if (secOfDay >= q.startSecOfDay && secOfDay < q.endSecOfDay) {
      currentItem = q;
      nextItem = schedule.queue[i + 1] ?? schedule.queue[0] ?? null;
      break;
    }
  }
  if (!currentItem && schedule.queue.length > 0) {
    currentItem = schedule.queue[0];
    nextItem = schedule.queue[1] ?? null;
  }

  const elapsedSec = currentItem ? Math.max(0, secOfDay - currentItem.startSecOfDay) : 0;
  const remainingSec = currentItem ? Math.max(0, currentItem.endSecOfDay - secOfDay) : 0;
  const scte35Active = Boolean(currentItem?.scte35 && currentItem.scte35.signal === 'CUE-OUT');

  return {
    channel: metadataConfig.channelName,
    mode: currentItem ? 'linear' : 'slate',
    hlsUrl: '/api/hls/live.m3u8',
    currentClock: formatClock(secOfDay),
    currentItem,
    nextItem,
    elapsedSec,
    remainingSec,
    scte35Active,
    activeScteEventId: scte35Active ? currentItem?.scte35?.eventId ?? null : null,
    updatedAt: nowDate.toISOString(),
  };
}

// Diagnóstico de la tanda: una línea por cambio, para no inundar el log con un
// sondeo cada 3 s. Si una pausa vuelve a salir sin anuncios, el log dice si la
// decisión existía, con qué clave y con cuántos spots.
let lastAdLookupSignature = '';
function logAdLookup(info: {
  breakStart: number;
  key: string;
  match: 'player' | 'channel' | 'near' | 'none';
  cachedSpots: number;
  ads: number;
  playerHash: string;
}): void {
  const signature = `${info.key}|${info.match}|${info.cachedSpots}|${info.ads}`;
  if (signature === lastAdLookupSignature) return;
  lastAdLookupSignature = signature;
  console.log(
    `[onair] ${new Date().toISOString()} break=${info.breakStart} key=${info.key} match=${info.match} cachedSpots=${info.cachedSpots} ads=${info.ads} player=${info.playerHash || 'canal'}`
  );
}

/**
 * Ventana de pausa que ve el player.
 *
 * El final de la pausa es el CUE-IN que pertenece al MISMO bloque contiguo que
 * empieza en el CUE-OUT. Antes se buscaba el siguiente CUE-IN en hasta 400
 * ítems, lo que enganchaba una tanda truncada (recorte al final del programa)
 * con el CUE-IN de una pausa posterior: 16 s de cola se convertían en una
 * "pausa" de 20 minutos, y el player mostraba el contador de tanda sobre el
 * programa porque no había decisión publicitaria para ese inicio.
 *
 * El bloque se extiende por los mismos tipos que la línea de tiempo
 * (`adBlockIdx`) y termina en el CUE-IN. Antes solo avanzaba por `ad_creative`:
 * una tanda con relleno detrás de los spots (p. ej. una tanda de 5 min con un
 * promo de 2:21) cerraba la pausa en el último comercial. El player apagaba su
 * overlay justo al entrar el relleno y, como el feed oficial pinta slate durante
 * la ventana, el resto del corte se quedaba en negro hasta el CUE-IN real.
 */
function locateBreakWindow(
  queue: PlayoutQueueItem[],
  sec: number
): { startIdx: number; endIdx: number; active: boolean } | null {
  const isBreakItem = (item: PlayoutQueueItem): boolean => isAdBreakItemType(item.itemType);
  for (let i = 0; i < queue.length; i++) {
    const cue = queue[i];
    if (cue.scte35?.signal !== 'CUE-OUT') continue;
    // Bloque contiguo de la tanda: ítems de pausa del mismo slot. El CUE-IN, si
    // existe, cierra el bloque (y no se absorbe el bumper del programa siguiente).
    let blockEndIdx = i;
    while (blockEndIdx + 1 < queue.length) {
      const next = queue[blockEndIdx + 1];
      if (!isBreakItem(next)) break;
      if (cue.gridSlotId && next.gridSlotId && next.gridSlotId !== cue.gridSlotId) break;
      blockEndIdx += 1;
      if (next.scte35?.signal === 'CUE-IN') break;
    }
    let endIdx = blockEndIdx;
    for (let k = i; k <= blockEndIdx; k++) {
      if (queue[k].scte35?.signal === 'CUE-IN') {
        endIdx = k;
        break;
      }
    }
    const start = cue.startSecOfDay;
    const end = Math.max(start, queue[endIdx].endSecOfDay);
    if (sec >= start && sec < end) return { startIdx: i, endIdx, active: true };
    if (start > sec) return { startIdx: i, endIdx, active: false };
  }
  return null;
}


/**
 * Normaliza las preferencias del player de tandas. Los valores desconocidos o
 * ausentes caen siempre al comportamiento histórico (`feed`, `none`, `0`), de
 * modo que encender una opción nueva nunca cambia la señal por sí sola.
 */
export function normalizeAdClockMode(value: unknown): AdClockMode {
  return value === 'spot' ? 'spot' : 'feed';
}

export function normalizeAdRecovery(value: unknown): AdRecoveryMode {
  return value === 'retry' ? 'retry' : value === 'skip' ? 'skip' : 'none';
}

export function normalizeAdStallWatchdogSec(value: unknown): number {
  const n = Math.round(Number(value));
  return n === 5 || n === 8 || n === 12 ? n : 0;
}

export function normalizeContinuityMode(value: unknown): ContinuityMode {
  return value === 'brand' ? 'brand' : value === 'countdown' ? 'countdown' : 'feed';
}

export function normalizeAdBreakFadeDefaultMs(value: unknown): number {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(1000, Math.max(200, n));
}

const CHANNEL_BUG_LOGO_EXTS = ['.png', '.webp', '.jpg', '.jpeg'] as const;
const CHANNEL_BUG_POSITIONS: ChannelBugPosition[] = [
  'top-left',
  'top-center',
  'top-right',
  'middle-left',
  'middle-right',
  'bottom-left',
  'bottom-center',
  'bottom-right',
];

export function normalizeChannelBugPosition(value: unknown): ChannelBugPosition {
  return CHANNEL_BUG_POSITIONS.includes(value as ChannelBugPosition)
    ? (value as ChannelBugPosition)
    : 'top-right';
}

export function normalizeChannelBugSizePct(value: unknown): number {
  if (value === undefined || value === null || value === '') return 10;
  const n = Number(value);
  if (!Number.isFinite(n)) return 10;
  return Math.max(4, Math.min(20, Math.round(n)));
}

export function normalizeChannelBugOpacityPct(value: unknown): number {
  if (value === undefined || value === null || value === '') return 100;
  const n = Number(value);
  if (!Number.isFinite(n)) return 100;
  return Math.max(10, Math.min(100, Math.round(n)));
}

/**
 * Busca el logo de la mosca en `lab/branding/channel-bug.(png|webp|jpg|jpeg)`.
 * Devuelve la ruta y la extensión del primero que exista con tamaño > 0.
 */
export function resolveChannelBugLogo(): { fullPath: string; ext: string } | null {
  for (const ext of CHANNEL_BUG_LOGO_EXTS) {
    try {
      const fullPath = resolveConfinedPath(LAB_BRANDING_DIR, `channel-bug${ext}`);
      if (!fs.existsSync(fullPath)) continue;
      const st = fs.statSync(fullPath);
      if (st.isFile() && st.size > 0) return { fullPath, ext };
    } catch {
      // probar la siguiente extensión
    }
  }
  return null;
}

function buildOnAirChannelBug(metadataConfig: MetadataConfig): OnAirChannelBug {
  const logo = resolveChannelBugLogo();
  let version = '';
  if (logo) {
    try {
      version = String(Math.round(fs.statSync(logo.fullPath).mtimeMs));
    } catch {
      version = '';
    }
  }
  return {
    enabled: metadataConfig.channelBugEnabled === true,
    imageUrl: logo ? `/api/branding/bug${version ? `?v=${version}` : ''}` : null,
    position: normalizeChannelBugPosition(metadataConfig.channelBugPosition),
    sizePct: normalizeChannelBugSizePct(metadataConfig.channelBugSizePct),
    opacityPct: normalizeChannelBugOpacityPct(metadataConfig.channelBugOpacityPct),
  };
}

/**
 * Guarda (o reemplaza) el logo de la mosca del canal y actualiza la marca de
 * versión en metadata-config.json. Devuelve `updatedAt` para la vista previa.
 */
export function saveChannelBugLogo(
  data: Buffer,
  ext: string
): { ok: true; updatedAt: string } {
  const cleanExt = ext.toLowerCase() === '.jpeg' ? '.jpg' : ext.toLowerCase();
  if (!['.png', '.webp', '.jpg'].includes(cleanExt)) {
    throw new Error('Formato de logo no soportado. Usa PNG, JPG o WebP.');
  }
  if (!data || data.length === 0) throw new Error('El archivo de logo está vacío.');
  if (data.length > 2 * 1024 * 1024) throw new Error('El logo supera el máximo de 2 MB.');
  ensureDir(LAB_BRANDING_DIR);
  for (const oldExt of CHANNEL_BUG_LOGO_EXTS) {
    try {
      const oldPath = resolveConfinedPath(LAB_BRANDING_DIR, `channel-bug${oldExt}`);
      if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
    } catch {
      // ignore
    }
  }
  const target = resolveConfinedPath(LAB_BRANDING_DIR, `channel-bug${cleanExt}`);
  fs.writeFileSync(target, data);
  const updatedAt = new Date().toISOString();
  const state = getCachedWorkspaceState();
  writeJson(resolveConfinedPath(LAB_DIR, 'metadata-config.json'), {
    ...state.metadataConfig,
    channelBugUpdatedAt: updatedAt,
  });
  // Relee el estado para que el siguiente workspace/onair vea la versión nueva.
  getWorkspaceState({ skipManifestPreview: true });
  return { ok: true, updatedAt };
}

/** Elimina el logo de la mosca y limpia la marca de versión. */
export function deleteChannelBugLogo(): { ok: true; updatedAt: string } {
  for (const ext of CHANNEL_BUG_LOGO_EXTS) {
    try {
      const fullPath = resolveConfinedPath(LAB_BRANDING_DIR, `channel-bug${ext}`);
      if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath);
    } catch {
      // ignore
    }
  }
  const updatedAt = new Date().toISOString();
  const state = getCachedWorkspaceState();
  writeJson(resolveConfinedPath(LAB_DIR, 'metadata-config.json'), {
    ...state.metadataConfig,
    channelBugUpdatedAt: undefined,
  });
  getWorkspaceState({ skipManifestPreview: true });
  return { ok: true, updatedAt };
}

export function onAirStateAt(
  state: LabWorkspaceState,
  nowMs: number = Date.now(),
  playerKey?: string
): OnAirState {
  const clock = getChannelClockParts(state.metadataConfig.channelTimezone, new Date(nowMs));
  const sec = clock.secOfDay;
  // `secOfDay` viene truncado al segundo. Anclar los ISO a un instante exacto
  // evita que `startsAtIso`/`transitions.atIso` se desplacen hasta 1 s en cada
  // sondeo (y que el fundido `from_black` arranque tarde y dé un salto a negro).
  const secExact = sec + (nowMs - Math.floor(nowMs / 1000) * 1000) / 1000;
  const queue = state.schedule.queue;
  const toIso = (secOfDay: number) =>
    new Date(nowMs + (secOfDay - secExact) * 1000).toISOString();

  if (state.loop.active) {
    return {
      channel: state.metadataConfig.channelName,
      mode: 'contingency_loop',
      hlsUrl: '/api/hls/live-player.m3u8',
      nowIso: new Date(nowMs).toISOString(),
      clock: formatClock(sec),
      program: null,
      nextProgram: null,
      break: {
        active: false,
        startsInSec: null,
        durationSec: null,
        elapsedSec: null,
        remainingSec: null,
        startsAtIso: null,
        endsAtIso: null,
        eventId: null,
        poolId: null,
        upid: null,
      },
      ads: [],
      adProgressMode:
        state.metadataConfig.adProgressMode === 'per_break' ? 'per_break' : 'per_clip',
      adClockMode: normalizeAdClockMode(state.metadataConfig.adClockMode),
      adRecovery: normalizeAdRecovery(state.metadataConfig.adRecovery),
      adStallWatchdogSec: normalizeAdStallWatchdogSec(state.metadataConfig.adStallWatchdogSec),
      adDebug: state.metadataConfig.adDebug === true,
      adOverlayShowBadge: state.metadataConfig.adOverlayShowBadge !== false,
      adOverlayShowDuration: state.metadataConfig.adOverlayShowDuration !== false,
      adOverlayShowTitle: state.metadataConfig.adOverlayShowTitle !== false,
      adOverlayShowProgress: state.metadataConfig.adOverlayShowProgress !== false,
      adOverlayShowIndex: state.metadataConfig.adOverlayShowIndex !== false,
      adOverlayShowList: state.metadataConfig.adOverlayShowList === true,
      loopOverlayShowBadge: state.metadataConfig.loopOverlayShowBadge !== false,
      continuityMode: normalizeContinuityMode(state.metadataConfig.continuityMode),
      channelBug: buildOnAirChannelBug(state.metadataConfig),
      continuity: null,
      transitions: [],
      updatedAt: new Date(nowMs).toISOString(),
    };
  }

  const slots = [...state.grid].sort((a, b) => a.startMin - b.startMin);
  const slot = slots.find((s) => sec >= s.startMin * 60 && sec < s.endMin * 60) ?? null;

  // Pausa vigente o la próxima. El CUE-OUT y el CUE-IN delimitan la ventana:
  // el ítem suelto no sirve porque solo el primero lleva el CUE-OUT.
  const breakWindow = locateBreakWindow(queue, sec);

  const currentItem =
    queue.find((q) => sec >= q.startSecOfDay && sec < q.endSecOfDay) ?? null;

  const program: OnAirProgram | null = slot
    ? {
        id: slot.programId,
        title: slot.programTitle,
        category: slot.category,
        rating: slot.rating,
        startClock: slot.startTime,
        endClock: slot.endTime,
        startSecOfDay: slot.startMin * 60,
        endSecOfDay: slot.endMin * 60,
        startsAtIso: toIso(slot.startMin * 60),
        endsAtIso: toIso(slot.endMin * 60),
        elapsedSec: Math.max(0, sec - slot.startMin * 60),
        remainingSec: Math.max(0, slot.endMin * 60 - sec),
      }
    : currentItem
      ? {
          id: currentItem.programId,
          title: currentItem.programTitle,
          category: '',
          rating: currentItem.rating,
          startClock: formatClock(currentItem.startSecOfDay),
          endClock: formatClock(currentItem.endSecOfDay),
          startSecOfDay: currentItem.startSecOfDay,
          endSecOfDay: currentItem.endSecOfDay,
          startsAtIso: toIso(currentItem.startSecOfDay),
          endsAtIso: toIso(currentItem.endSecOfDay),
          elapsedSec: Math.max(0, sec - currentItem.startSecOfDay),
          remainingSec: Math.max(0, currentItem.endSecOfDay - sec),
        }
      : null;

  const nextSlot = slots.find((s) => s.startMin * 60 > sec) ?? null;

  const cueItem = breakWindow ? queue[breakWindow.startIdx] : null;
  const matchedAvail = cueItem?.scte35?.eventId
    ? (state.avails ?? []).find(
        (a) =>
          String(a.scte35.spliceEventId) === String(cueItem.scte35?.eventId) ||
          (Boolean(cueItem.scte35?.upid) && a.scte35.upid === cueItem.scte35?.upid)
      )
    : undefined;
  const breakStart = cueItem ? cueItem.startSecOfDay : null;
  const breakEnd =
    breakWindow && breakStart !== null ? queue[breakWindow.endIdx].endSecOfDay : null;
  const breakDuration =
    breakStart !== null && breakEnd !== null ? Math.max(0, breakEnd - breakStart) : null;

  const breakState: OnAirBreak = {
    active: Boolean(breakWindow?.active),
    startsInSec:
      breakStart === null
        ? null
        : breakWindow?.active
          ? 0
          : Math.max(0, Math.round(breakStart - sec)),
    durationSec: breakDuration,
    elapsedSec:
      breakWindow?.active && breakStart !== null
        ? Math.max(0, Math.min(breakDuration ?? 0, sec - breakStart))
        : null,
    remainingSec:
      breakWindow?.active && breakEnd !== null ? Math.max(0, breakEnd - sec) : null,
    startsAtIso: breakStart === null ? null : toIso(breakStart),
    endsAtIso: breakEnd === null ? null : toIso(breakEnd),
    eventId: cueItem?.scte35?.eventId ?? null,
    poolId: cueItem?.scte35?.poolId ?? matchedAvail?.id ?? null,
    upid: cueItem?.scte35?.upid ?? null,
  };

  const mode: OnAirState['mode'] = breakState.active
    ? 'break'
    : program
      ? 'linear'
      : 'off_air';

  // Anuncios ya decididos para esta pausa. El playout los pidió por delante y
  // quedan congelados hasta el CUE-IN; el player solo los reproduce.
  let ads: OnAirAdSpot[] = [];
  if (breakWindow?.active && cueItem?.scte35?.eventId && breakStart !== null) {
    const baseKey = adDecisionCacheKey(cueItem.gridSlotId, cueItem.scte35.eventId, breakStart);
    const suffix = playerKey ? adPlayerCacheSuffix(playerKey) : '';
    // Clave exacta y, si la parrilla se recompiló y movió el inicio unos
    // segundos, la decisión de la misma pausa por cercanía (nunca otra pausa).
    const found = findCachedAdDecisionForBreak({
      gridSlotId: cueItem.gridSlotId,
      eventId: cueItem.scte35.eventId,
      breakStartSecOfDay: breakStart,
      playerSuffix: suffix,
    });
    const cached = found?.entry ?? null;
    const usable =
      cached !== null &&
      (found?.match !== 'near' || Math.abs(cached.breakStartSecOfDay - breakStart) <= 30);
    logAdLookup({
      breakStart,
      key: baseKey,
      match: found?.match ?? 'none',
      cachedSpots: cached ? cached.spots.length : -1,
      ads: usable ? cached!.spots.length : 0,
      playerHash: suffix.replace(/^:p:/, ''),
    });
    if (usable && cached) {
      const editedTitleByItemId = new Map<string, string>();
      const assetTitleById = new Map(state.sources.map((asset) => [asset.id, asset.title]));
      for (const pod of [...(state.avails ?? []), ...state.ad.pods]) {
        for (const item of pod.items ?? []) {
          const edited = item.assetId ? assetTitleById.get(item.assetId) : undefined;
          const title = String(edited || item.title || '').trim();
          if (title) editedTitleByItemId.set(item.id, title);
        }
      }
      ads = cached.spots.map((spot) => ({
        spotId: spot.spotId,
        title: editedTitleByItemId.get(spot.spotId) ?? spot.title,
        mediaUrl: /^https?:\/\//i.test(spot.mediaUrl)
          ? `/api/ads/media?src=${encodeURIComponent(spot.mediaUrl)}`
          : spot.mediaUrl,
        durationSec: spot.durationSec,
        inSec: spot.inSec,
        creativeUpid: spot.creativeUpid,
        campaignId: spot.campaignId,
        decisionId: spot.decisionId ?? cached.decisionId,
        role: spot.role,
        kind: spot.kind === 'vast' ? 'vast' : 'hosted',
        vastTagUrl: spot.vastTagUrl,
      }));
    }
  } else if (breakWindow?.active) {
    // Una pausa activa sin evento no puede resolver anuncios: queda registrado
    // porque el player mostrará el contador y no hay forma de verlo después.
    logAdLookup({
      breakStart: breakStart ?? -1,
      key: 'sin-evento',
      match: 'none',
      cachedSpots: -1,
      ads: 0,
      playerHash: playerKey ? adPlayerCacheSuffix(playerKey).replace(/^:p:/, '') : '',
    });
  }

  // Nodo de continuidad (relleno de parrilla): el player puede cubrirlo con la
  // tarjeta de marca cuando el operador lo elige en los ajustes. Por defecto
  // (`feed`) no se toca nada y se ve el slate que ya trae la señal.
  const continuity: OnAirState['continuity'] =
    currentItem && currentItem.itemType === 'slate_filler'
      ? {
          active: true,
          title: currentItem.title,
          startsAtIso: toIso(currentItem.startSecOfDay),
          endsAtIso: toIso(currentItem.endSecOfDay),
          remainingSec: Math.max(0, currentItem.endSecOfDay - sec),
        }
      : null;

  return {
    channel: state.metadataConfig.channelName,
    mode,
    hlsUrl: '/api/hls/live-player.m3u8',
    nowIso: new Date(nowMs).toISOString(),
    clock: formatClock(sec),
    program,
    nextProgram: nextSlot
      ? {
          title: nextSlot.programTitle,
          startClock: nextSlot.startTime,
          startSecOfDay: nextSlot.startMin * 60,
        }
      : null,
    break: breakState,
    ads,
    adProgressMode:
      state.metadataConfig.adProgressMode === 'per_break' ? 'per_break' : 'per_clip',
    adClockMode: normalizeAdClockMode(state.metadataConfig.adClockMode),
    adRecovery: normalizeAdRecovery(state.metadataConfig.adRecovery),
    adStallWatchdogSec: normalizeAdStallWatchdogSec(state.metadataConfig.adStallWatchdogSec),
    adDebug: state.metadataConfig.adDebug === true,
    adOverlayShowBadge: state.metadataConfig.adOverlayShowBadge !== false,
    adOverlayShowDuration: state.metadataConfig.adOverlayShowDuration !== false,
    adOverlayShowTitle: state.metadataConfig.adOverlayShowTitle !== false,
    adOverlayShowProgress: state.metadataConfig.adOverlayShowProgress !== false,
    adOverlayShowIndex: state.metadataConfig.adOverlayShowIndex !== false,
    adOverlayShowList: state.metadataConfig.adOverlayShowList === true,
    loopOverlayShowBadge: state.metadataConfig.loopOverlayShowBadge !== false,
    continuityMode: normalizeContinuityMode(state.metadataConfig.continuityMode),
    channelBug: buildOnAirChannelBug(state.metadataConfig),
    continuity,
    // Ventana amplia: el player puede ir varios segundos detrás del reloj del
    // servidor, y necesita tanto el dip que acaba de pasar como los próximos.
    transitions: (state.schedule.transitions ?? [])
      .filter(
        (transition) =>
          transition.atSecOfDay >= sec - 120 && transition.atSecOfDay <= sec + 900
      )
      .map((transition) => ({
        atIso: toIso(transition.atSecOfDay),
        fadeMs: transition.fadeMs,
        dir: transition.dir,
        blockIds: transition.blockIds,
      })),
    updatedAt: new Date(nowMs).toISOString(),
  };
}

/**
 * Garantiza una decisión dirigida al player que está mirando. Se llama desde
 * `/api/onair?player=...`; es no bloqueante y cachea por pausa y player. La
 * decisión de canal sigue existiendo como respaldo.
 */
export function ensurePlayerAdDecision(state: LabWorkspaceState, playerUrl: string): void {
  const url = String(playerUrl || '').trim();
  if (!/^https?:\/\//i.test(url)) return;
  const connector = state.adConnector;
  if (!connector || connector.mode !== 'external_api') return;
  const clock = getChannelClockParts(state.metadataConfig.channelTimezone);
  const sec = clock.secOfDay;
  const win = locateBreakWindow(state.schedule.queue, sec);
  if (!win) return;
  const cue = state.schedule.queue[win.startIdx];
  const eventId = cue.scte35?.eventId;
  if (!eventId) return;
  const breakStart = cue.startSecOfDay;
  const breakEnd = state.schedule.queue[win.endIdx].endSecOfDay;
  // Solo interesa la pausa en curso o la que entra en los próximos 2 min.
  if (!win.active && breakStart - sec > 120) return;
  const matchedAvail = state.avails.find(
    (a) =>
      String(a.scte35.spliceEventId) === eventId ||
      (Boolean(cue.scte35?.upid) && a.scte35.upid === cue.scte35?.upid)
  );
  const baseKey = adDecisionCacheKey(cue.gridSlotId, eventId, breakStart);
  const suffix = adPlayerCacheSuffix(url);
  const key = `${baseKey}${suffix}`;
  const existing = findCachedAdDecisionForBreak({
    gridSlotId: cue.gridSlotId,
    eventId,
    breakStartSecOfDay: breakStart,
    playerSuffix: suffix,
  });
  if (existing && existing.entry.expiresAt > Date.now()) return;
  const availSec =
    cue.scte35?.availSec ?? matchedAvail?.targetDurationSec ?? Math.max(1, breakEnd - breakStart);
  triggerNonBlockingAdPrefetch({
    cacheKey: key,
    availId: matchedAvail?.id ?? `avail-${eventId}`,
    availName: matchedAvail?.name ?? cue.title,
    scteEventId: eventId,
    durationSec: availSec,
    rating: cue.rating,
    category: cue.programTitle,
    programId: cue.programId,
    programName: cue.programTitle,
    channelSlug: state.metadataConfig.channelSlug,
    connector,
    decisionUrl: matchedAvail?.decisionUrl,
    breakStartSecOfDay: breakStart,
    breakEndSecOfDay: breakEnd,
    nowSecOfDay: sec,
    nowMs: Date.now(),
    playerUrl: url,
  });
}

let cachedWorkspaceState: LabWorkspaceState | null = null;/**
 * Estado ya cargado en memoria. `/api/onair` y `/api/epg` lo usan para no
 * escribir `live-now.json` ni encolar manifiestos en cada sondeo del player.
 */
export function getCachedWorkspaceState(): LabWorkspaceState {
  return cachedWorkspaceState ?? (cachedWorkspaceState = getWorkspaceState());
}

export function buildEpgJson(state: LabWorkspaceState): EpgJson {
  const tz = state.epgConfig.timezone || state.metadataConfig.channelTimezone || 'UTC';
  const clock = getChannelClockParts(tz);
  const todayIso = state.activeGridDate || clock.dateIso;
  const offset = clock.xmltvOffset;
  const programs: EpgJsonEntry[] = [];
  const allDates = new Set<string>([todayIso, ...Object.keys(state.gridsByDate || {})]);
  const toIso = (dateIso: string, hhmm: string) => {
    const t = hhmm === '24:00' ? '23:59:59' : `${hhmm}:00`;
    const d = new Date(`${dateIso}T${t}${offset}`);
    return Number.isNaN(d.getTime()) ? `${dateIso}T${t}` : d.toISOString();
  };
  for (const dateIso of Array.from(allDates).sort()) {
    if (dateIso < todayIso) continue;
    const slots = dateIso === todayIso ? state.grid : (state.gridsByDate?.[dateIso] ?? []);
    for (const slot of slots) {
      programs.push({
        programId: slot.programId,
        dateIso,
        title: slot.programTitle,
        category: slot.category,
        rating: slot.rating,
        startClock: slot.startTime,
        endClock: slot.endTime,
        startSecOfDay: slot.startMin * 60,
        endSecOfDay: slot.endMin * 60,
        startsAtIso: toIso(dateIso, slot.startTime),
        endsAtIso: toIso(dateIso, slot.endTime),
      });
    }
  }
  return {
    channelId: state.epgConfig.channelId,
    displayName: state.epgConfig.displayName,
    language: state.epgConfig.language,
    timezone: tz,
    updatedAt: new Date().toISOString(),
    programs,
  };
}

function listBackups(): BackupEntry[] {
  const entries: BackupEntry[] = [];
  const dirs: Array<{ dir: string; kind: BackupEntry['kind'] }> = [
    { dir: GRID_BACKUPS_DIR, kind: 'grid-backup' },
    { dir: AD_META_BACKUPS_DIR, kind: 'ad-meta-backup' },
    { dir: CHECKPOINTS_DIR, kind: 'checkpoint' },
  ];

  for (const { dir, kind } of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const fileName of fs.readdirSync(dir)) {
      if (!fileName.endsWith('.json')) continue;
      const fullPath = resolveConfinedPath(dir, fileName);
      const stat = fs.statSync(fullPath);
      const parsed = readJson<{ label?: string; createdAt?: string }>(fullPath, {});
      entries.push({
        id: `${kind}:${fileName}`,
        fileName,
        kind,
        label: parsed.label ?? fileName.replace('.json', ''),
        createdAt: parsed.createdAt ?? stat.mtime.toISOString(),
        sizeBytes: stat.size,
      });
    }
  }

  return entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function reconcileCuesFromSidecars(cues: VodCueMap, sources: MediaAsset[]): VodCueMap {
  let changed = false;
  const reconciled: VodCueMap = { ...cues };

  for (const asset of sources) {
    try {
      const safeSlug = assertSafeSlug(asset.slug);
      const metaPath = resolveConfinedPath(VOD_LAB_DIR, safeSlug, 'meta.json');
      if (!fs.existsSync(metaPath)) continue;
      const meta = readJson<{ nonDestructiveCues?: VodCueEntry; updatedAt?: string }>(metaPath, {});
      const sidecarCues = meta.nonDestructiveCues;
      if (!sidecarCues || typeof sidecarCues !== 'object') continue;

      const existing = reconciled[asset.id];
      const sidecarTs = Date.parse(sidecarCues.updatedAt || meta.updatedAt || '');
      const existingTs = existing ? Date.parse(existing.updatedAt || '') : 0;

      const sidecarHasData =
        (sidecarCues.segments?.length ?? 0) > 0 ||
        (sidecarCues.nodes?.length ?? 0) > 0 ||
        (sidecarCues.hiddenRanges?.length ?? 0) > 0;

      if (!existing && sidecarHasData) {
        reconciled[asset.id] = {
          assetId: asset.id,
          segments: sidecarCues.segments ?? [],
          nodes: sidecarCues.nodes ?? [],
          hiddenRanges: sidecarCues.hiddenRanges ?? [],
          updatedAt: sidecarCues.updatedAt || meta.updatedAt || new Date().toISOString(),
        };
        changed = true;
      } else if (existing && Number.isFinite(sidecarTs) && Number.isFinite(existingTs) && sidecarTs > existingTs) {
        reconciled[asset.id] = {
          assetId: asset.id,
          segments: sidecarCues.segments ?? [],
          nodes: sidecarCues.nodes ?? [],
          hiddenRanges: sidecarCues.hiddenRanges ?? [],
          updatedAt: sidecarCues.updatedAt,
        };
        changed = true;
      }
    } catch {
      // skip invalid sidecar gracefully
    }
  }

  // Migración de datos viejos: un nodo guardado solo con `podId` es una tanda.
  // Se deja el `type` explícito para que editor, programas y cola coincidan.
  for (const [assetId, entry] of Object.entries(reconciled)) {
    if (!entry || !Array.isArray(entry.nodes) || entry.nodes.length === 0) continue;
    let entryChanged = false;
    const normalizedNodes = entry.nodes.map((node) => {
      const type = normalizeCueNodeType(node);
      if (node.type === type) return node;
      entryChanged = true;
      return { ...node, type };
    });
    if (entryChanged) {
      reconciled[assetId] = { ...entry, nodes: normalizedNodes };
      changed = true;
    }
  }

  if (changed) {
    writeJson(resolveConfinedPath(LAB_DIR, 'cues.json'), reconciled);
  }
  return reconciled;
}

function defaultConnectorConfig(now: string): ExternalAdConnectorConfig {
  return {
    enabled: true,
    mode: 'ssai_passthrough',
    endpointUrl: '',
    apiKeyHeader: '',
    timeoutMs: 1500,
    fallbackPolicy: 'local_slate',
    ssaiProviderName: 'SSAI Passthrough (SCTE-35 In-Band)',
    lastTestedAt: null,
    lastTestStatus: 'OK',
    lastTestMessage: 'Modo SSAI Passthrough activo con señalización SCTE-35.',
    updatedAt: now,
  };
}

function podsToAvails(pods: AdPod[], assets: MediaAsset[]): AdAvailTemplate[] {
  return pods.map((pod) => {
    const recalculated = recalculateAdPod(pod, assets);
    return {
      id: recalculated.id,
      name: recalculated.name.replace(/^Tanda /i, 'Ventana Avail '),
      targetDurationSec: recalculated.targetDurationSec,
      items: recalculated.items.map((pi) => ({
        id: pi.id,
        role: pi.role,
        assetId: pi.assetId,
        creativeId: pi.creativeId,
        title: pi.title,
        durationSec: pi.durationSec,
        // El punto de entrada (recorte por la izquierda) forma parte del ítem:
        // sin él, al hidratar avails los clips vuelven a empezar en el frame 0.
        inSec: pi.inSec,
        autoFiller: pi.autoFiller,
      })),
      actualContentSec: recalculated.actualContentSec,
      slatePaddingSec: recalculated.slatePaddingSec,
      overflowSec: recalculated.overflowSec,
      fallbackAssetId: recalculated.fallbackAssetId,
      exactLock: recalculated.exactLock ?? true,
      autoPadSlate: recalculated.autoPadSlate ?? true,
      scte35: recalculated.scte35,
      updatedAt: recalculated.updatedAt,
    };
  });
}

function computeAssetMediaMeta(asset: MediaAsset): {
  storageOrigin: MediaAsset['storageOrigin'];
  mediaMissing: boolean;
} {
  if (isRemoteHttpUrl(asset.externalMediaUrl) || isRemoteHttpUrl(asset.mediaUrl)) {
    const remoteUrl = (asset.externalMediaUrl || asset.mediaUrl || '').trim();
    return {
      storageOrigin: isM3u8Url(remoteUrl) ? 'remote_hls' : 'remote_file',
      mediaMissing: false,
    };
  }
  const hasLocalMediaRef = Boolean(
    (asset.mediaUrl && (asset.mediaUrl.startsWith('/api/media/') || asset.mediaUrl.startsWith('/api/vod-hls/'))) ||
      (asset.hlsPlaylistUrl && asset.hlsPlaylistUrl.startsWith('/api/vod-hls/')) ||
      asset.hlsPresegmentedBy
  );
  if (!hasLocalMediaRef) {
    return { storageOrigin: 'seed', mediaMissing: false };
  }
  const hasFile = Boolean(resolveLocalMediaFile(asset));
  const hasHls = Boolean(parseVodHlsManifest(asset.slug));
  return {
    storageOrigin: 'local',
    mediaMissing: !hasFile && !hasHls,
  };
}

function stripTransientAssetFields(asset: MediaAsset): MediaAsset {
  const { mediaMissing: _omit, ...rest } = asset;
  return rest;
}

export function getWorkspaceState(options?: {
  /** Evita construir el manifiesto legacy en llamadas de mantenimiento. */
  skipManifestPreview?: boolean;
}): LabWorkspaceState {
  seedInitialLab();

  const rawSources = readJson<MediaAsset[]>(resolveConfinedPath(LAB_DIR, 'sources.json'), []);
  const sources = rawSources.map((asset) => {
    const meta = computeAssetMediaMeta(asset);
    const assetStatus = asset.status ?? 'active';
    return {
      ...asset,
      status: assetStatus,
      storageOrigin: meta.storageOrigin,
      mediaMissing: assetStatus === 'purged' ? true : meta.mediaMissing,
    };
  });
  const vodDurations = readJson<Record<string, number>>(resolveConfinedPath(LAB_DIR, 'vod-durations.json'), {});
  const rawCues = readJson<VodCueMap>(resolveConfinedPath(LAB_DIR, 'cues.json'), {});
  const cues = reconcileCuesFromSidecars(rawCues, sources);
  const programs = readJson<ProgramContainer[]>(resolveConfinedPath(LAB_DIR, 'programs.json'), []);
  const grid = readJson<GridSlot[]>(resolveConfinedPath(LAB_DIR, 'grid.json'), []);
  let schedule = readJson<CompiledSchedule>(resolveConfinedPath(LAB_DIR, 'schedule.json'), {
    compiledAt: new Date().toISOString(),
    channelName: INTERNAL_PROJECT_BASE,
    totalDurationSec: 0,
    itemCount: 0,
    validGrid: true,
    issues: [],
    queue: [],
  });
  let loop = readJson<LoopConfig>(resolveConfinedPath(LAB_DIR, 'loop.json'), {
    active: false,
    activatedAt: null,
    reason: '',
    items: [],
  });
  const slateInfo = readJson<SlateInfo>(resolveConfinedPath(LAB_DIR, 'slate-info.json'), {
    activeSlateId: 'asset-slate-margarita',
    title: 'Slate Estación',
    message: 'Continuidad automática',
    subtitle: INTERNAL_PROJECT_BASE,
    accentHex: '#F59E0B',
    audioMode: 'ambient_loop',
    updatedAt: new Date().toISOString(),
  });
  const detectedTz = 'America/Caracas';
  const rawMetadataConfig = readJson<MetadataConfig>(resolveConfinedPath(LAB_DIR, 'metadata-config.json'), {
    channelName: INTERNAL_PROJECT_BASE,
    channelSlug: 'puig',
    internalBaseName: INTERNAL_PROJECT_BASE,
    channelTimezone: detectedTz,
    showServerClock: true,
    adProgressMode: 'per_clip',
    adClockMode: 'feed',
    adRecovery: 'none',
    adStallWatchdogSec: 0,
    adDebug: false,
    adOverlayShowBadge: true,
    adOverlayShowDuration: true,
    adOverlayShowTitle: true,
    adOverlayShowProgress: true,
    adOverlayShowIndex: true,
    adOverlayShowList: false,
    loopOverlayShowBadge: true,
    continuityMode: 'feed',
    adBreakFadeDefaultMs: 0,
    enforceFiveMinBoundaries: true,
    overflowPolicy: 'trim',
    defaultRating: 'ATP',
    autoFillerAssetId: 'asset-slate-margarita',
    hlsSegmentDurationSec: 4,
    hlsWindowSegments: 10,
    targetResolution: '1280x720',
    targetFps: 30,
    targetFrameRateMode: 'CFR',
    strictProfileValidation: true,
    scte35Enabled: true,
    scte35DefaultPreRollSec: 2,
    updatedAt: new Date().toISOString(),
  });
  const metadataConfig: MetadataConfig = {
    ...rawMetadataConfig,
    channelName: rawMetadataConfig.channelName?.trim() || INTERNAL_PROJECT_BASE,
    channelSlug: rawMetadataConfig.channelSlug?.trim() || 'puig',
    internalBaseName: rawMetadataConfig.internalBaseName?.trim() || INTERNAL_PROJECT_BASE,
    channelTimezone: isValidTimeZone(rawMetadataConfig.channelTimezone) ? rawMetadataConfig.channelTimezone : detectedTz,
    showServerClock: rawMetadataConfig.showServerClock ?? true,
    adProgressMode: rawMetadataConfig.adProgressMode === 'per_break' ? 'per_break' : 'per_clip',
    adClockMode: normalizeAdClockMode(rawMetadataConfig.adClockMode),
    adRecovery: normalizeAdRecovery(rawMetadataConfig.adRecovery),
    adStallWatchdogSec: normalizeAdStallWatchdogSec(rawMetadataConfig.adStallWatchdogSec),
    adDebug: rawMetadataConfig.adDebug === true,
    adOverlayShowBadge: rawMetadataConfig.adOverlayShowBadge !== false,
    adOverlayShowDuration: rawMetadataConfig.adOverlayShowDuration !== false,
    adOverlayShowTitle: rawMetadataConfig.adOverlayShowTitle !== false,
    adOverlayShowProgress: rawMetadataConfig.adOverlayShowProgress !== false,
    adOverlayShowIndex: rawMetadataConfig.adOverlayShowIndex !== false,
    adOverlayShowList: rawMetadataConfig.adOverlayShowList === true,
    loopOverlayShowBadge: rawMetadataConfig.loopOverlayShowBadge !== false,
    continuityMode: normalizeContinuityMode(rawMetadataConfig.continuityMode),
    channelBugEnabled: rawMetadataConfig.channelBugEnabled === true,
    channelBugPosition: normalizeChannelBugPosition(rawMetadataConfig.channelBugPosition),
    channelBugSizePct: normalizeChannelBugSizePct(rawMetadataConfig.channelBugSizePct),
    channelBugOpacityPct: normalizeChannelBugOpacityPct(rawMetadataConfig.channelBugOpacityPct),
    channelBugUpdatedAt: rawMetadataConfig.channelBugUpdatedAt,
    adBreakFadeDefaultMs: normalizeAdBreakFadeDefaultMs(rawMetadataConfig.adBreakFadeDefaultMs),
    hlsSegmentDurationSec: rawMetadataConfig.hlsSegmentDurationSec || 4,
    hlsWindowSegments: rawMetadataConfig.hlsWindowSegments || 10,
    targetResolution: rawMetadataConfig.targetResolution || '1280x720',
    targetFps: rawMetadataConfig.targetFps || 30,
    targetFrameRateMode: rawMetadataConfig.targetFrameRateMode || 'CFR',
    strictProfileValidation: rawMetadataConfig.strictProfileValidation ?? true,
  };
  const epgConfig = readJson<EpgConfig>(resolveConfinedPath(LAB_DIR, 'epg-config.json'), {
    channelId: 'puig.fast.tv',
    displayName: metadataConfig.channelName,
    language: 'es',
    timezone: metadataConfig.channelTimezone || detectedTz,
    lookaheadHours: 24,
    includeRatings: true,
    epgOutputUrl: '/api/hls/epg.xml',
    updatedAt: new Date().toISOString(),
  });
  const vodMetaOverrides = readJson<VodMetaOverridesMap>(resolveConfinedPath(LAB_DIR, 'vod-meta-overrides.json'), {});
  const calendarReadPath = resolveConfinedPath(LAB_DIR, 'calendar.json');
  let calendar = normalizeCalendar(
    readJson<CalendarStore>(calendarReadPath, { ...emptyCalendar(), updatedAt: new Date().toISOString() })
  );
  if (!fs.existsSync(calendarReadPath)) {
    // El calendario vacío se asienta en disco al primer arranque para que
    // exista un archivo único y visible en lab/.
    writeJson(calendarReadPath, calendar);
  }
  // Catálogo único de categorías: base del calendario + persistidas + las que
  // ya usan activos, programas y programas del calendario. Si aparecen nuevas
  // (por ejemplo al guardar un programa con una categoría recién creada), se
  // persisten en lab/categories.json para que las vean todos los editores.
  const persistedCategories = readPersistedCategoryCatalog();
  const workspaceCategories = mergeCategoryCatalog(persistedCategories, [
    ...sources.map((s) => s.category),
    ...programs.map((p) => p.category),
    ...calendar.programs.map((p) => p.category),
  ]);
  if (
    workspaceCategories.length !== persistedCategories.length ||
    workspaceCategories.some((c, i) => c !== persistedCategories[i])
  ) {
    writeJson(resolveConfinedPath(LAB_DIR, CATEGORIES_FILE_NAME), {
      categories: workspaceCategories,
      updatedAt: new Date().toISOString(),
    });
  }

  const campaigns = readJson<AdCampaign[]>(resolveConfinedPath(LAB_AD_DIR, 'campaigns.json'), []);
  const creatives = readJson<AdCreative[]>(resolveConfinedPath(LAB_AD_DIR, 'creatives.json'), []);
  const legacyPods = readJson<AdPod[]>(resolveConfinedPath(LAB_AD_DIR, 'pods.json'), []);
  const legacyTriggers = readJson<ScteTriggerRule[]>(resolveConfinedPath(LAB_AD_DIR, 'triggers.json'), []);
  const cursors = readJson<AdCursorsMap>(resolveConfinedPath(LAB_AD_DIR, 'cursors.json'), {});
  const lastDelivery = readJson<LastDeliveryState>(resolveConfinedPath(LAB_AD_DIR, 'last-delivery.json'), {
    lastUpdatedAt: new Date().toISOString(),
    lastPodId: null,
    lastCreativeId: null,
    lastScteEventId: null,
    asRunLog: [],
  });

  // Load or lazily migrate decoupled Playout Avails, SCTE-35 Triggers, Ad Connector, and Technical As-Run Log
  const availsPath = resolveConfinedPath(LAB_DIR, 'avails.json');
  let avails = readJson<AdAvailTemplate[]>(availsPath, []);
  if (!fs.existsSync(availsPath)) {
    avails = podsToAvails(legacyPods, sources);
    writeJson(availsPath, avails);
  }

  const sctePath = resolveConfinedPath(LAB_DIR, 'scte-triggers.json');
  let scteTriggers = readJson<ScteTriggerRule[]>(sctePath, []);
  if (!fs.existsSync(sctePath)) {
    scteTriggers = legacyTriggers;
    writeJson(sctePath, scteTriggers);
  }

  const connectorPath = resolveConfinedPath(LAB_DIR, 'ad-connector.json');
  let adConnector = readJson<ExternalAdConnectorConfig>(connectorPath, defaultConnectorConfig(new Date().toISOString()));
  if (!fs.existsSync(connectorPath)) {
    writeJson(connectorPath, adConnector);
  }

  const asRunPath = resolveConfinedPath(LAB_DIR, 'as-run.json');
  let asRunLog = readJson<AsRunRecord[]>(asRunPath, []);
  if (!fs.existsSync(asRunPath)) {
    asRunLog = lastDelivery.asRunLog ?? [];
    writeJson(asRunPath, asRunLog);
  }

  // Todas las tandas: duración de cada creativo = duración real del medio.
  const reconciledAvails = reconcileAdAvailMediaDurations(avails, sources, creatives);
  if (reconciledAvails.changed) {
    avails = reconciledAvails.avails;
    writeJson(availsPath, avails);
    writeJson(resolveConfinedPath(LAB_AD_DIR, 'pods.json'), avails);
  }

  // Un nodo `ad_break` guarda el id de evento de su tanda. El Marcador lo
  // rellenaba con un contador propio (4300 + n), así que el mismo corte salía
  // con 4300 en el programa y 4500 en la parrilla, el adserver y `/api/onair`.
  // Se realinea aquí para que el dato guardado y el emitido sean el mismo.
  const availEventIdById = new Map(
    avails.map((avail) => [avail.id, String(avail.scte35?.spliceEventId ?? '')])
  );
  let cueEventIdsChanged = false;
  for (const entry of Object.values(cues)) {
    let entryChanged = false;
    for (const node of entry?.nodes ?? []) {
      if (node.type !== 'ad_break' || !node.podId) continue;
      const eventId = availEventIdById.get(node.podId);
      if (!eventId || node.scte35EventId === eventId) continue;
      node.scte35EventId = eventId;
      entryChanged = true;
      cueEventIdsChanged = true;
    }
    if (entryChanged) entry.updatedAt = new Date().toISOString();
  }
  if (cueEventIdsChanged) {
    writeJson(resolveConfinedPath(LAB_DIR, 'cues.json'), cues);
  }

  // Keep pods synchronized cleanly with avails for Step 2 & Step 4 selectors
  const pods: AdPod[] = avails.map((av) => ({    ...av,
    items: av.items.map((i) => ({
      id: i.id,
      role: i.role,
      creativeId: i.creativeId,
      assetId: i.assetId,
      title: i.title,
      durationSec: i.durationSec,
      inSec: i.inSec,
      autoFiller: i.autoFiller,
    })),
  }));

  const effectiveTz = metadataConfig.channelTimezone || detectedTz;
  const activeGridDate = getChannelClockParts(effectiveTz).dateIso;
  const gridsByDate = loadDatedGrids(programs);
  const gridMetaPath = resolveConfinedPath(LAB_DIR, 'grid-meta.json');
  const gridMeta = readJson<{ activeDate?: string; autoLoopDate?: string; updatedAt?: string }>(
    gridMetaPath,
    {}
  );

  // The dated grid file is the ONLY source of truth for a given day.
  // `grid.json` is just a cache of the active day; it must never be carried over
  // to a new day that has no saved grid (that made old programs repeat daily).
  const datedGrid = gridsByDate[activeGridDate];
  const dateChanged = gridMeta.activeDate !== activeGridDate;
  const effectiveGrid: GridSlot[] = datedGrid ?? [];
  const gridChanged = JSON.stringify(grid) !== JSON.stringify(effectiveGrid);

  if (gridChanged) {
    writeJson(resolveConfinedPath(LAB_DIR, 'grid.json'), effectiveGrid);
  }

  // Show the real dated grid to the UI. Do not invent an entry for a day that
  // was never saved, so the calendar can render it as blank.
  if (datedGrid !== undefined) {
    gridsByDate[activeGridDate] = datedGrid;
  } else {
    delete gridsByDate[activeGridDate];
  }

  const scheduledDates = Object.keys(gridsByDate)
    .filter((d) => (gridsByDate[d]?.length ?? 0) > 0)
    .sort();

  const nextGridMeta: { activeDate?: string; autoLoopDate?: string; updatedAt?: string } = {
    ...gridMeta,
    activeDate: activeGridDate,
  };
  let gridMetaChanged = dateChanged;

  const isAutoLoop = loop.active && loop.reason === AUTO_LOOP_REASON;
  if (effectiveGrid.length > 0 && isAutoLoop) {
    // A real grid arrived: release the automatic contingency loop.
    loop = { ...loop, active: false, activatedAt: null, reason: '' };
    writeJson(resolveConfinedPath(LAB_DIR, 'loop.json'), loop);
    nextGridMeta.autoLoopDate = undefined;
    gridMetaChanged = true;
  } else if (
    effectiveGrid.length === 0 &&
    !loop.active &&
    nextGridMeta.autoLoopDate !== activeGridDate
  ) {
    // No programming for today: stay on air with the contingency loop.
    loop = {
      ...loop,
      active: true,
      activatedAt: new Date().toISOString(),
      reason: AUTO_LOOP_REASON,
    };
    writeJson(resolveConfinedPath(LAB_DIR, 'loop.json'), loop);
    nextGridMeta.autoLoopDate = activeGridDate;
    gridMetaChanged = true;
  }

  if (gridMetaChanged) {
    nextGridMeta.updatedAt = new Date().toISOString();
    writeJson(gridMetaPath, nextGridMeta);
  }

  // Recompile when the grid content changed AND on a day rollover: the compiled
  // queue carries absolute times for the active day, so a stale schedule from
  // yesterday must never be reused even if the slot list looks identical.
  if (gridChanged || dateChanged) {
    schedule = compileLinearSchedule({
      grid: effectiveGrid,
      programs,
      assets: sources,
      pods,
      cues,
      metadataConfig,
    });
    writeJson(resolveConfinedPath(LAB_DIR, 'schedule.json'), schedule);
  }

  const gridIssues = validateGrid(effectiveGrid, programs, metadataConfig.enforceFiveMinBoundaries);
  const profileAudit = auditTechnicalProfiles(sources, programs, pods, loop, metadataConfig);
  const liveNow = computeLiveNowState(schedule, loop, metadataConfig);
  const serverInfo = getServerClockInfo(metadataConfig);
  writeJson(resolveConfinedPath(LAB_DIR, 'live-now.json'), liveNow);

  const previewClock = getChannelClockParts(metadataConfig.channelTimezone || 'UTC');
  const previewHasItem = schedule.queue.some(
    (item) =>
      previewClock.secOfDay >= item.startSecOfDay &&
      previewClock.secOfDay < item.endSecOfDay
  );
  const previewOffAir = !loop.active && !previewHasItem;

  const nextState: LabWorkspaceState = {
    sources,
    vodDurations,
    cues,
    programs,
    grid: effectiveGrid,
    activeGridDate,
    scheduledDates,
    gridsByDate,
    calendar,
    categories: workspaceCategories,
    gridIssues,
    schedule,
    loop,
    liveNow,
    slateInfo,
    metadataConfig,
    epgConfig,
    vodMetaOverrides,
    avails,
    scteTriggers,
    adConnector,
    asRunLog,
    serverInfo,
    ad: {
      campaigns,
      creatives,
      pods,
      triggers: scteTriggers,
      cursors,
      lastDelivery: {
        ...lastDelivery,
        asRunLog,
      },
    },
    backups: listBackups(),
    hlsManifestPreview:
      options?.skipManifestPreview || previewOffAir
        ? ''
        : buildNativePlayerManifest({
            schedule,
            metadataConfig,
            slateInfo,
            loop,
            sources,
          }) ??
          buildHlsManifest(
            schedule,
            loop,
            metadataConfig,
            slateInfo,
            sources,
            avails,
            adConnector
          ),
    profileAudit,
  };
  // Extensión automática de la parrilla materializada por el calendario: si
  // quedan menos de 3 días materializados, se regenera la ventana [hoy, +13]
  // y se recarga el estado para que la parrilla diaria y la cola vean los
  // archivos nuevos. El guard evita recursión.
  if (
    !calendarMaterializing &&
    calendarAutoMaterializeDue(calendar, activeGridDate)
  ) {
    calendarMaterializing = true;
    try {
      materializeCalendarGrids({
        calendar,
        sources,
        cues,
        programs,
        pods,
        metadataConfig,
        todayIso: activeGridDate,
      });
    } finally {
      calendarMaterializing = false;
    }
    return getWorkspaceState(options);
  }
  cachedWorkspaceState = nextState;
  return nextState;
}

function auditTechnicalProfiles(
  sources: MediaAsset[],
  programs: ProgramContainer[],
  pods: AdPod[],
  loop: LoopConfig,
  metadataConfig: MetadataConfig
): TechnicalProfileIssue[] {
  if (metadataConfig.strictProfileValidation === false) return [];
  const targetRes = metadataConfig.targetResolution || '1280x720';
  const targetFps = metadataConfig.targetFps || 30;
  const targetRateMode: FrameRateMode = metadataConfig.targetFrameRateMode || 'CFR';
  const targetSegSec = metadataConfig.hlsSegmentDurationSec || 4;

  const programAssetIds = new Set<string>();
  for (const p of programs) {
    for (const item of p.items) {
      if (item.assetId) programAssetIds.add(item.assetId);
    }
  }
  const podAssetIds = new Set<string>();
  for (const pod of pods) {
    for (const pi of pod.items) {
      if (pi.assetId) podAssetIds.add(pi.assetId);
    }
    if (pod.fallbackAssetId) podAssetIds.add(pod.fallbackAssetId);
  }
  const loopAssetIds = new Set<string>(loop.items.map((li) => li.assetId));

  const issues: TechnicalProfileIssue[] = [];
  for (const asset of sources) {
    const reasons: string[] = [];
    const assetRateMode: FrameRateMode = asset.frameRateMode || 'CFR';
    if (asset.resolution !== targetRes) {
      reasons.push(`Resolución ${asset.resolution} ≠ ${targetRes}`);
    }
    if (Math.abs((asset.fps || 0) - targetFps) > 0.05) {
      reasons.push(`FPS ${asset.fps} ≠ ${targetFps}`);
    }
    if (assetRateMode !== targetRateMode) {
      reasons.push(`Modo FPS ${assetRateMode} ≠ ${targetRateMode}`);
    }
    if (asset.segmentDurationSec && asset.segmentDurationSec !== targetSegSec) {
      reasons.push(`Segmento ${asset.segmentDurationSec}s ≠ ${targetSegSec}s`);
    }
    if (reasons.length > 0) {
      issues.push({
        assetId: asset.id,
        title: asset.title,
        kind: asset.kind,
        actualResolution: asset.resolution,
        actualFps: asset.fps,
        actualFrameRateMode: assetRateMode,
        actualSegmentSec: asset.segmentDurationSec,
        reasons,
        usedInPrograms: programAssetIds.has(asset.id),
        usedInPods: podAssetIds.has(asset.id),
        usedInLoop: loopAssetIds.has(asset.id),
      });
    }
  }
  return issues;
}

/**
 * Manda la lista de programas al módulo de publicidad (admodule) para que su
 * operador pueda dirigir tandas a ellos: nombre, si está en la parrilla de hoy
 * con su horario, y el tiempo total de sus nodos de tanda. No bloquea ni
 * rompe nada si el módulo está apagado.
 */
function syncProgramsToAdModule(state: LabWorkspaceState): void {
  const connector = state.adConnector;
  if (!connector || connector.mode !== 'external_api') return;
  const endpoint = String(connector.endpointUrl || '').trim();
  if (!endpoint) return;
  let url: URL;
  try {
    const base = new URL(endpoint);
    const prefix = base.pathname.replace(/\/ad-decision\/?$/, '');
    url = new URL(`${prefix}/api/programs`, base.origin);
  } catch {
    return;
  }
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (connector.apiKeyHeader?.trim()) headers['Authorization'] = connector.apiKeyHeader.trim();
  const programs = state.programs
    .map((p) => {
      const slots = state.grid.filter((s) => s.programId === p.id);
      // Nodos de publicidad: bloques de tanda explícitos + cortes marcados en
      // el clip (Marcador → cues.nodes con type "ad_break").
      const seenAssets = new Set<string>();
      const explicitPods = new Set<string>();
      let nodes = 0;
      let nodeSec = 0;
      for (const it of p.items ?? []) {
        if (it.hidden) continue;
        if (it.itemType === 'ad_pod') {
          nodes += 1;
          nodeSec += Number(it.durationSec) || 0;
          if (it.podId) explicitPods.add(String(it.podId));
        }
      }
      for (const it of p.items ?? []) {
        if (it.itemType === 'ad_pod') continue;
        const assetId = (it as { assetId?: string }).assetId;
        if (!assetId || seenAssets.has(assetId)) continue;
        seenAssets.add(assetId);
        for (const n of state.cues[assetId]?.nodes ?? []) {
          if (!isAdBreakNode(n)) continue;
          // El corte que ya entró como bloque de tanda no se cuenta dos veces.
          if (n.podId && explicitPods.has(String(n.podId))) continue;
          nodes += 1;
          nodeSec += Number(n.durationSec) || 0;
        }
      }
      if (nodes === 0) return null;
      return {
        id: p.id,
        title: p.title,
        channelSlug: state.metadataConfig.channelSlug,
        inGrid: slots.length > 0,
        gridTimes: slots.map(
          (s) => `${formatMinClock(s.startMin)}–${formatMinClock(s.startMin + s.durationMin)}`
        ),
        nodes,
        nodeSec,
      };
    })
    .filter((p): p is NonNullable<typeof p> => p !== null);
  void fetch(url.toString(), {
    method: 'POST',
    headers,
    body: JSON.stringify({
      channelSlug: state.metadataConfig.channelSlug,
      replace: true,
      programs,
    }),
    signal: AbortSignal.timeout(1500),
  }).catch(() => {});
}

function resolveAdModuleApiUrl(state: LabWorkspaceState, apiPath: string): URL | null {
  const connector = state.adConnector;
  if (!connector || connector.mode !== 'external_api') return null;
  const endpoint = String(connector.endpointUrl || '').trim();
  if (!endpoint) return null;
  try {
    const base = new URL(endpoint);
    const prefix = base.pathname.replace(/\/ad-decision\/?$/, '');
    return new URL(`${prefix}${apiPath}`, base.origin);
  } catch {
    return null;
  }
}

/** Clips programados de una ventana, en el orden del editor. */
function availOrderItems(avail: AdAvailTemplate): AdPoolSyncItem[] {
  return avail.items
    .filter((item) => item.autoFiller !== true && Number(item.durationSec) >= 1)
    .map((item) => ({
      id: String(item.id),
      title: item.title,
      durationSec: Number(item.durationSec) || 0,
      inSec: Math.max(0, Number(item.inSec) || 0),
    }));
}

function adModuleHeaders(state: LabWorkspaceState): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const apiKey = state.adConnector.apiKeyHeader?.trim();
  if (apiKey) headers['Authorization'] = apiKey;
  return headers;
}

/**
 * Sincroniza el editor (PUIG) con el módulo publicitario.
 *
 * Una tanda creada en STUDIO tiene que existir en el módulo: si allí no está,
 * la decisión de la pausa llega sin spots y el player solo puede enseñar el
 * contador en negro. Por eso el envío es un import completo (pools + creativos
 * + URLs de los medios), no solo el orden: el editor es la fuente de verdad y
 * el módulo crea lo que le falte. El endpoint viejo de orden queda como
 * respaldo para un módulo que aún no tenga /api/pools/import.
 */
async function pushPoolsToAdModule(
  state: LabWorkspaceState
): Promise<{ ok: boolean; status?: number; missing?: string[]; imported?: boolean }> {
  const importUrl = resolveAdModuleApiUrl(state, '/api/pools/import');
  const orderUrl = resolveAdModuleApiUrl(state, '/api/pools/order');
  if (!importUrl && !orderUrl) return { ok: false };
  const pools = state.avails.map((avail) => ({
    id: avail.id,
    name: avail.name,
    durationSec: avail.targetDurationSec,
    scteEventId: String(avail.scte35?.spliceEventId ?? ''),
    creativeIds: availOrderItems(avail).map((item) => item.id),
    // La duración que usa el adserver para decidir debe ser la misma que la
    // ventana de PUIG. Si un spot se recorta (p. ej. bumper 15 s → 13 s), el
    // adserver debe conocer la nueva duración o lo deja fuera de la decisión y
    // el player tapa el final de la pausa en negro.
    items: availOrderItems(avail).map((item) => ({
      id: item.id,
      title: item.title,
      durationSec: item.durationSec,
      inSec: item.inSec,
    })),
  }));

  if (importUrl) {
    try {
      const res = await fetch(importUrl.toString(), {
        method: 'POST',
        headers: adModuleHeaders(state),
        body: JSON.stringify({
          channelSlug: state.metadataConfig.channelSlug,
          bundle: buildExternalAdBundle(state),
        }),
        signal: AbortSignal.timeout(4000),
      });
      if (res.ok) {
        const payload = (await res.json().catch(() => null)) as { pools?: number } | null;
        return { ok: true, status: res.status, imported: true };
      }
      // 404/405: módulo antiguo sin import. Se intenta el camino de orden.
      if (res.status !== 404 && res.status !== 405) {
        return { ok: false, status: res.status };
      }
    } catch {
      // Módulo caído: no se bloquea el guardado del editor.
      return { ok: false };
    }
  }

  if (!orderUrl) return { ok: false };
  try {
    const res = await fetch(orderUrl.toString(), {
      method: 'POST',
      headers: adModuleHeaders(state),
      body: JSON.stringify({ channelSlug: state.metadataConfig.channelSlug, pools }),
      signal: AbortSignal.timeout(1500),
    });
    const payload = (await res.json().catch(() => null)) as { missing?: unknown } | null;
    const missing = Array.isArray(payload?.missing) ? payload!.missing.map(String) : [];
    if (missing.length > 0) {
      console.log(
        `[admodule] tandas sin importar en el módulo: ${missing.join(', ')} (el player no podrá emitirlas)`
      );
    }
    return { ok: res.ok, status: res.status, missing };
  } catch {
    return { ok: false };
  }
}

/** Aviso de cortesía: si el módulo está apagado, el guardado no se bloquea. */
function syncPoolsToAdModule(state: LabWorkspaceState): void {
  void pushPoolsToAdModule(state);
}

/** Reenvía el orden al módulo y espera la respuesta (botón «Reenviar»). */
export async function syncAdPoolOrderNow(): Promise<{ ok: boolean; status?: number }> {
  return pushPoolsToAdModule(getWorkspaceState());
}

interface AdModulePoolStatus {
  id: string;
  name: string;
  mode: 'ordered' | 'rotation';
  creativeIds: string[];
  puigSyncedAt: string | null;
}

interface AdModuleStatusResponse {
  pools?: AdModulePoolStatus[];
  creatives?: Array<{ id: string; title: string; durationSec: number }>;
}

/**
 * Estado del orden en el módulo externo, para mostrarlo en el panel sin tener
 * que adivinar: qué posición tiene cada clip, qué falta por importar y si el
 * pool está en orden fijo o rotación.
 */
export async function getAdPoolSyncStatus(): Promise<AdPoolSyncStatus> {
  const state = getWorkspaceState();
  const at = new Date().toISOString();
  const url = resolveAdModuleApiUrl(state, '/api/pools/status');
  if (!url) {
    return {
      reachable: false,
      reason: 'El motor de publicidad está en modo PUIG local.',
      at,
      pools: [],
    };
  }

  let remote: AdModuleStatusResponse;
  try {
    const res = await fetch(url.toString(), {
      headers: adModuleHeaders(state),
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) {
      return { reachable: false, reason: `El módulo respondió ${res.status}.`, at, pools: [] };
    }
    remote = (await res.json()) as AdModuleStatusResponse;
  } catch {
    return {
      reachable: false,
      reason: 'El módulo de publicidad no está disponible.',
      at,
      pools: [],
    };
  }

  const creativeById = new Map(
    (remote.creatives ?? []).map((c) => [
      c.id,
      { title: c.title, durationSec: Number(c.durationSec) || 0 },
    ])
  );
  const pools: AdPoolSyncEntry[] = state.avails.map((avail) => {
    const expected = availOrderItems(avail);
    const remotePool = (remote.pools ?? []).find((p) => p.id === avail.id);
    if (!remotePool) {
      return {
        id: avail.id,
        name: avail.name,
        found: false,
        mode: null,
        synced: false,
        expected,
        module: [],
        missingInModule: expected.map((item) => item.id),
        extraInModule: [],
        syncedAt: null,
      };
    }
    const moduleIds = Array.isArray(remotePool.creativeIds) ? remotePool.creativeIds.map(String) : [];
    const module: AdPoolSyncItem[] = moduleIds.map((id) => ({
      id,
      title: creativeById.get(id)?.title || id,
      durationSec: creativeById.get(id)?.durationSec || 0,
    }));
    const expectedIds = expected.map((item) => item.id);
    const expectedSet = new Set(expectedIds);
    const moduleSet = new Set(moduleIds);
    const synced =
      moduleIds.length === expectedIds.length &&
      expectedIds.every((id, index) => id === moduleIds[index]);
    return {
      id: avail.id,
      name: avail.name,
      found: true,
      mode: remotePool.mode === 'ordered' ? 'ordered' : 'rotation',
      synced,
      expected,
      module,
      missingInModule: expected.filter((item) => !moduleSet.has(item.id)).map((item) => item.id),
      extraInModule: moduleIds.filter((id) => !expectedSet.has(id)),
      syncedAt: remotePool.puigSyncedAt || null,
    };
  });

  return { reachable: true, at, pools };
}

export function recompileAndSaveSchedule(): LabWorkspaceState {
  // NO se vacía la caché al recompilar: borrar todos los .ts dejaba al
  // reproductor sin segmentos si había algo al aire (o una tanda precalentada a
  // minutos del CUE-OUT) → imagen congelada y silencio hasta que se volvían a
  // fabricar uno por uno. La caché se identifica por contenido: un ítem que
  // cambia genera nombres nuevos, y lo viejo lo poda el cap por PTS.
  const state = getWorkspaceState();
  // Un bloque de frontera guarda el nodo del que salió: si el operador cambió
  // la tanda de ese nodo, la parrilla debe emitir la nueva sin exigir que se
  // vuelva a insertar el bloque. Se persiste solo si hubo cambios.
  const reconciledPrograms = state.programs.map((program) => {
    const synced = reconcileProgramWithCues(
      program,
      state.cues,
      state.ad.pods,
      state.metadataConfig.autoFillerAssetId
    );
    if (synced === program) return program;
    return recalculateProgram(
      synced,
      state.metadataConfig.overflowPolicy,
      {
        assets: state.sources,
        pods: state.ad.pods,
        cues: state.cues,
        metadataConfig: state.metadataConfig,
      }
    );
  });
  if (reconciledPrograms.some((p, index) => p !== state.programs[index])) {
    writeJson(resolveConfinedPath(LAB_DIR, 'programs.json'), reconciledPrograms);
    state.programs = reconciledPrograms;
  }
  const gridProgramIds = new Set(state.grid.map((slot) => slot.programId));
  const missingPods = findMissingExplicitPods(
    state.programs.filter((program) => gridProgramIds.has(program.id)),
    state.ad.pods
  );
  if (missingPods.length > 0) {
    throw new Error(
      `No se puede compilar la parrilla: ${formatMissingExplicitPods(missingPods)}. ` +
        'Corrige o elimina el bloque de tanda antes de compilar.'
    );
  }
  const compiled = compileLinearSchedule({
    grid: state.grid,
    programs: state.programs,
    assets: state.sources,
    pods: state.ad.pods,
    cues: state.cues,
    metadataConfig: state.metadataConfig,
  });
  writeJson(resolveConfinedPath(LAB_DIR, 'schedule.json'), compiled);
  const liveNow = computeLiveNowState(compiled, state.loop, state.metadataConfig);
  writeJson(resolveConfinedPath(LAB_DIR, 'live-now.json'), liveNow);
  const next = getWorkspaceState();
  syncProgramsToAdModule(next);
  syncPoolsToAdModule(next);
  return next;
}

function applyAssetHlsStatusPatch(assetId: string, patch: PresegStatusPatch): void {
  const sourcesPath = resolveConfinedPath(LAB_DIR, 'sources.json');
  const sources = readJson<MediaAsset[]>(sourcesPath, []);
  const cues = readJson<VodCueMap>(resolveConfinedPath(LAB_DIR, 'cues.json'), {});
  const overrides = readJson<VodMetaOverridesMap>(resolveConfinedPath(LAB_DIR, 'vod-meta-overrides.json'), {});
  let changed = false;
  const nextSources = sources.map((s) => {
    if (s.id !== assetId) return s;
    changed = true;
    const updated: MediaAsset = {
      ...s,
      hlsStatus: patch.hlsStatus,
      hlsProgressPct: patch.hlsProgressPct,
      hlsPlaylistUrl: patch.hlsPlaylistUrl ?? s.hlsPlaylistUrl,
      hlsSegmentsCount: patch.hlsSegmentsCount ?? s.hlsSegmentsCount,
      hlsPresegmentedBy: patch.hlsPresegmentedBy ?? s.hlsPresegmentedBy,
      hlsError: patch.hlsError,
      masterBackupPath: patch.masterBackupPath ?? s.masterBackupPath,
      updatedAt: new Date().toISOString(),
    };
    syncVodSidecar(updated, cues[updated.id], overrides[updated.id]);
    return updated;
  });
  if (changed) {
    writeJson(sourcesPath, nextSources);
  }
}

export function triggerAssetPresegmentation(assetIds?: string[], _force = false): LabWorkspaceState {
  const state = getWorkspaceState();
  const targetRes = state.metadataConfig.targetResolution || '1280x720';
  const targetFps = state.metadataConfig.targetFps || 30;
  const targetRateMode: FrameRateMode = state.metadataConfig.targetFrameRateMode || 'CFR';
  const targetSeg = state.metadataConfig.hlsSegmentDurationSec || 4;
  const idSet = assetIds && assetIds.length > 0 ? new Set(assetIds) : null;

  for (const asset of state.sources) {
    if (idSet && !idSet.has(asset.id)) continue;
    enqueueVodPresegmentation({
      asset,
      targetResolution: targetRes,
      targetFps,
      rateMode: targetRateMode,
      segmentDurationSec: targetSeg,
      onUpdate: applyAssetHlsStatusPatch,
    });
  }
  return getWorkspaceState();
}

export function ingestMediaAsset(input: {
  title: string;
  slug?: string;
  kind: MediaAsset['kind'];
  category: string;
  tags: string[];
  rating: ContentRating;
  durationSec: number;
  fileName?: string;
  mediaUrl?: string;
  resolution?: string;
  fps?: number;
  frameRateMode?: FrameRateMode;
  segmentDurationSec?: number;
}): LabWorkspaceState {
  const state = getWorkspaceState();
  const rawSlug =
    input.slug?.trim() ||
    input.title
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 60) ||
    `asset-${Date.now()}`;
  const safeSlug = assertSafeSlug(
    state.sources.some((s) => s.slug === rawSlug) ? `${rawSlug}-${Date.now().toString().slice(-4)}` : rawSlug
  );
  const now = new Date().toISOString();
  const id = `asset-${crypto.randomUUID().slice(0, 8)}`;

  const hasPhysicalUpload = Boolean(input.mediaUrl && input.mediaUrl.startsWith('/api/media/'));
  const newAsset: MediaAsset = {
    id,
    slug: safeSlug,
    title: input.title.trim(),
    kind: input.kind,
    category: input.category.trim() || 'General',
    tags: input.tags.map((t) => t.trim()).filter(Boolean),
    rating: input.rating,
    durationSec: Math.max(1, Math.round(input.durationSec)),
    fileName: input.fileName || `${safeSlug}.mp4`,
    filePath: input.mediaUrl || `/vod-lab/${safeSlug}/master.mp4`,
    mediaUrl: input.mediaUrl,
    videoCodec: 'H.264 High@L4.1',
    audioCodec: 'AAC-LC 48kHz',
    resolution: input.resolution || state.metadataConfig.targetResolution || '1280x720',
    fps: input.fps || state.metadataConfig.targetFps || 30,
    frameRateMode: input.frameRateMode === 'VFR' ? 'VFR' : state.metadataConfig.targetFrameRateMode || 'CFR',
    segmentDurationSec: input.segmentDurationSec || state.metadataConfig.hlsSegmentDurationSec || 4,
    hlsStatus: hasPhysicalUpload ? 'queued' : 'none',
    hlsProgressPct: 0,
    ingestedAt: now,
    updatedAt: now,
  };

  const nextSources = [newAsset, ...state.sources].map(stripTransientAssetFields);
  const nextDurations = { ...state.vodDurations, [newAsset.id]: newAsset.durationSec };
  writeJson(resolveConfinedPath(LAB_DIR, 'sources.json'), nextSources);
  writeJson(resolveConfinedPath(LAB_DIR, 'vod-durations.json'), nextDurations);
  syncVodSidecar(newAsset);

  if (hasPhysicalUpload) {
    enqueueVodPresegmentation({
      asset: newAsset,
      targetResolution: state.metadataConfig.targetResolution || '1280x720',
      targetFps: state.metadataConfig.targetFps || 30,
      rateMode: state.metadataConfig.targetFrameRateMode || 'CFR',
      segmentDurationSec: state.metadataConfig.hlsSegmentDurationSec || 4,
      onUpdate: applyAssetHlsStatusPatch,
    });
  }

  return getWorkspaceState();
}

async function stageHlsPackageIntoSlugDir(params: {
  stagingId: string;
  manifestFileName: string;
  targetSlug: string;
  fallbackSegmentSec?: number;
  fallbackDurationSec?: number;
}): Promise<{
  playlistUrl: string;
  segmentsCount: number;
  computedTotalSec: number;
  detectedSegDur: number;
  resolution?: string;
  fps?: number;
}> {
  if (!/^[a-zA-Z0-9_-]{8,64}$/.test(params.stagingId)) {
    throw new Error('stagingId inválido para paquete HLS.');
  }
  const stagingDir = resolveConfinedPath(MEDIA_UPLOADS_DIR, `.hls-staging-${params.stagingId}`);
  if (!fs.existsSync(stagingDir)) {
    throw new Error('Carpeta temporal del paquete HLS no encontrada.');
  }

  const safeManifestName = path.basename(params.manifestFileName);
  if (!safeManifestName.toLowerCase().endsWith('.m3u8')) {
    throw new Error('El paquete debe incluir un archivo guía .m3u8.');
  }
  const stagedManifestPath = resolveConfinedPath(stagingDir, safeManifestName);
  if (!fs.existsSync(stagedManifestPath)) {
    throw new Error('No se encontró el archivo guía .m3u8 subido.');
  }

  const rawManifest = fs.readFileSync(stagedManifestPath, 'utf-8');
  const rawLines = rawManifest.split(/\r?\n/);
  const parsedSegments: Array<{ srcName: string; durationSec: number }> = [];
  let pendingDur = params.fallbackSegmentSec || 4;
  let targetDuration = 0;

  for (const rawLine of rawLines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      const val = Number(line.slice('#EXT-X-TARGETDURATION:'.length));
      if (Number.isFinite(val) && val > 0) targetDuration = Math.round(val);
      continue;
    }
    if (line.startsWith('#EXTINF:')) {
      const val = Number(line.slice('#EXTINF:'.length).split(',')[0]);
      if (Number.isFinite(val) && val > 0) pendingDur = val;
      continue;
    }
    if (line.startsWith('#')) continue;

    const cleanSegName = path.basename(line.split('?')[0]);
    if (!/^[a-zA-Z0-9._-]+\.ts$/i.test(cleanSegName)) continue;
    const segPath = resolveConfinedPath(stagingDir, cleanSegName);
    if (!fs.existsSync(segPath)) {
      throw new Error(`Falta el segmento "${cleanSegName}" referenciado por ${safeManifestName}.`);
    }
    parsedSegments.push({ srcName: cleanSegName, durationSec: Math.max(0.25, pendingDur) });
    pendingDur = targetDuration || params.fallbackSegmentSec || 4;
  }

  if (parsedSegments.length === 0) {
    throw new Error('El archivo .m3u8 no contiene segmentos .ts válidos.');
  }

  const destHlsDir = getVodHlsDir(params.targetSlug);
  ensureDir(path.dirname(destHlsDir));
  if (fs.existsSync(destHlsDir)) fs.rmSync(destHlsDir, { recursive: true, force: true });
  fs.mkdirSync(destHlsDir, { recursive: true });

  const normalizedLines: string[] = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    `#EXT-X-TARGETDURATION:${Math.max(2, targetDuration || Math.ceil(Math.max(...parsedSegments.map((s) => s.durationSec))))}`,
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:VOD',
  ];

  let totalSec = 0;
  let firstSegDest = '';
  for (let i = 0; i < parsedSegments.length; i++) {
    const seg = parsedSegments[i];
    const destName = `seg_${String(i).padStart(5, '0')}.ts`;
    const srcFull = resolveConfinedPath(stagingDir, seg.srcName);
    const dstFull = path.resolve(destHlsDir, destName);
    if (!dstFull.startsWith(destHlsDir + path.sep)) {
      throw new Error('Ruta destino inválida.');
    }
    fs.renameSync(srcFull, dstFull);
    if (i === 0) firstSegDest = dstFull;
    totalSec += seg.durationSec;
    normalizedLines.push(`#EXTINF:${seg.durationSec.toFixed(6)},`);
    normalizedLines.push(destName);
  }
  normalizedLines.push('#EXT-X-ENDLIST');
  fs.writeFileSync(path.resolve(destHlsDir, 'index.m3u8'), normalizedLines.join('\n'), 'utf-8');

  try {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  } catch {
    // non-fatal cleanup
  }

  const probed = firstSegDest ? await probeMediaTechnicalMeta(firstSegDest) : {};
  const computedTotalSec = Math.max(
    1,
    Math.round(totalSec || params.fallbackDurationSec || parsedSegments.length * 4)
  );
  const detectedSegDur = Math.max(
    2,
    Math.round(targetDuration || parsedSegments[0]?.durationSec || params.fallbackSegmentSec || 4)
  );
  return {
    playlistUrl: `/api/vod-hls/${params.targetSlug}/index.m3u8`,
    segmentsCount: parsedSegments.length,
    computedTotalSec,
    detectedSegDur,
    resolution: probed.resolution,
    fps: probed.fps,
  };
}

export async function ingestPresegmentedHlsPackage(input: {
  title: string;
  slug?: string;
  kind: MediaAsset['kind'];
  category: string;
  tags: string[];
  rating: ContentRating;
  stagingId: string;
  manifestFileName: string;
  durationSec?: number;
  resolution?: string;
  fps?: number;
  frameRateMode?: FrameRateMode;
  segmentDurationSec?: number;
}): Promise<LabWorkspaceState> {
  const state = getWorkspaceState();
  const rawSlug =
    input.slug?.trim() ||
    input.title
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 60) ||
    `hls-${Date.now()}`;
  const safeSlug = assertSafeSlug(
    state.sources.some((s) => s.slug === rawSlug) ? `${rawSlug}-${Date.now().toString().slice(-4)}` : rawSlug
  );

  const staged = await stageHlsPackageIntoSlugDir({
    stagingId: input.stagingId,
    manifestFileName: input.manifestFileName,
    targetSlug: safeSlug,
    fallbackSegmentSec: input.segmentDurationSec,
    fallbackDurationSec: input.durationSec,
  });

  const now = new Date().toISOString();
  const id = `asset-${crypto.randomUUID().slice(0, 8)}`;

  const newAsset: MediaAsset = {
    id,
    slug: safeSlug,
    title: input.title.trim(),
    kind: input.kind,
    category: input.category.trim() || 'General',
    tags: input.tags.map((t) => t.trim()).filter(Boolean),
    rating: input.rating,
    durationSec: staged.computedTotalSec,
    fileName: `${safeSlug}.m3u8`,
    filePath: `/vod-lab/${safeSlug}/hls/index.m3u8`,
    mediaUrl: staged.playlistUrl,
    videoCodec: 'H.264 High@L4.1',
    audioCodec: 'AAC-LC 48kHz',
    resolution: input.resolution || staged.resolution || state.metadataConfig.targetResolution || '1280x720',
    fps: input.fps || staged.fps || state.metadataConfig.targetFps || 30,
    frameRateMode: input.frameRateMode === 'VFR' ? 'VFR' : state.metadataConfig.targetFrameRateMode || 'CFR',
    segmentDurationSec: staged.detectedSegDur,
    storageOrigin: 'local',
    hlsStatus: 'ready',
    hlsProgressPct: 100,
    hlsPlaylistUrl: staged.playlistUrl,
    hlsSegmentsCount: staged.segmentsCount,
    hlsPresegmentedBy: 'imported',
    ingestedAt: now,
    updatedAt: now,
  };

  const nextSources = [newAsset, ...state.sources].map(stripTransientAssetFields);
  const nextDurations = { ...state.vodDurations, [newAsset.id]: newAsset.durationSec };
  writeJson(resolveConfinedPath(LAB_DIR, 'sources.json'), nextSources);
  writeJson(resolveConfinedPath(LAB_DIR, 'vod-durations.json'), nextDurations);
  syncVodSidecar(newAsset);

  return getWorkspaceState();
}

export async function ingestRemoteMediaAsset(input: {
  title: string;
  slug?: string;
  kind: MediaAsset['kind'];
  category: string;
  tags: string[];
  rating: ContentRating;
  externalUrl: string;
  durationSec?: number;
  resolution?: string;
  fps?: number;
  frameRateMode?: FrameRateMode;
  segmentDurationSec?: number;
}): Promise<LabWorkspaceState> {
  const urlCheck = validateSafeExternalHttpUrl(input.externalUrl);
  if (!urlCheck.ok) {
    throw new Error(urlCheck.reason);
  }
  const canonicalUrl = urlCheck.url.toString();
  const isM3u8 = isM3u8Url(canonicalUrl);

  let detectedDuration = input.durationSec ? Math.max(1, Math.round(input.durationSec)) : 0;
  let detectedSegDur = input.segmentDurationSec || 4;
  let segmentsCount: number | undefined;
  let resolvedRemoteUrl = canonicalUrl;
  let probedResolution = input.resolution;
  let probedFps = input.fps;

  if (isM3u8) {
    const probedHls = await probeRemoteHlsManifest(canonicalUrl);
    detectedDuration = input.durationSec && input.durationSec > 0 ? Math.round(input.durationSec) : probedHls.durationSec;
    detectedSegDur = probedHls.segmentDurationSec;
    segmentsCount = probedHls.segmentsCount;
    resolvedRemoteUrl = probedHls.resolvedUrl;
  } else {
    const probed = await probeMediaTechnicalMeta(canonicalUrl);
    if (!detectedDuration) detectedDuration = probed.durationSec || 60;
    if (!probedResolution) probedResolution = probed.resolution;
    if (!probedFps) probedFps = probed.fps;
  }

  const state = getWorkspaceState();
  const rawSlug =
    input.slug?.trim() ||
    input.title
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 60) ||
    `remote-${Date.now()}`;
  const safeSlug = assertSafeSlug(
    state.sources.some((s) => s.slug === rawSlug) ? `${rawSlug}-${Date.now().toString().slice(-4)}` : rawSlug
  );

  const remotePathName = path.basename(urlCheck.url.pathname.replace(/\/+$/, '')) || `${safeSlug}${isM3u8 ? '.m3u8' : '.mp4'}`;
  const now = new Date().toISOString();
  const id = `asset-${crypto.randomUUID().slice(0, 8)}`;

  const newAsset: MediaAsset = {
    id,
    slug: safeSlug,
    title: input.title.trim(),
    kind: input.kind,
    category: input.category.trim() || 'General',
    tags: input.tags.map((t) => t.trim()).filter(Boolean),
    rating: input.rating,
    durationSec: Math.max(1, detectedDuration || 60),
    fileName: remotePathName,
    filePath: resolvedRemoteUrl,
    mediaUrl: resolvedRemoteUrl,
    externalMediaUrl: resolvedRemoteUrl,
    storageOrigin: isM3u8 ? 'remote_hls' : 'remote_file',
    videoCodec: 'H.264 High@L4.1',
    audioCodec: 'AAC-LC 48kHz',
    resolution: probedResolution || state.metadataConfig.targetResolution || '1280x720',
    fps: probedFps || state.metadataConfig.targetFps || 30,
    frameRateMode: input.frameRateMode === 'VFR' ? 'VFR' : state.metadataConfig.targetFrameRateMode || 'CFR',
    segmentDurationSec: detectedSegDur || state.metadataConfig.hlsSegmentDurationSec || 4,
    hlsStatus: isM3u8 ? 'ready' : 'none',
    hlsProgressPct: isM3u8 ? 100 : 0,
    hlsPlaylistUrl: isM3u8 ? resolvedRemoteUrl : undefined,
    hlsSegmentsCount: segmentsCount,
    hlsPresegmentedBy: isM3u8 ? 'imported' : undefined,
    ingestedAt: now,
    updatedAt: now,
  };

  const nextSources = [newAsset, ...state.sources].map(stripTransientAssetFields);
  const nextDurations = { ...state.vodDurations, [newAsset.id]: newAsset.durationSec };
  writeJson(resolveConfinedPath(LAB_DIR, 'sources.json'), nextSources);
  writeJson(resolveConfinedPath(LAB_DIR, 'vod-durations.json'), nextDurations);
  syncVodSidecar(newAsset);

  return getWorkspaceState();
}

function copyDirRecursive(srcDir: string, destDir: string): void {
  ensureDir(destDir);
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, dstPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

export function isAssetReferencedInSchedule(
  assetId: string,
  state: Pick<LabWorkspaceState, 'programs' | 'avails' | 'ad' | 'loop' | 'slateInfo' | 'metadataConfig'>
): string[] {
  const reasons: string[] = [];
  const usedPrograms = state.programs.filter((p) => p.items.some((i) => i.assetId === assetId));
  if (usedPrograms.length > 0) {
    reasons.push(`Programas (${usedPrograms.map((p) => `"${p.title}"`).join(', ')})`);
  }
  const usedAvails = state.avails.filter(
    (av) => av.fallbackAssetId === assetId || av.items.some((i) => i.assetId === assetId)
  );
  if (usedAvails.length > 0) {
    reasons.push(`Ventanas Avail (${usedAvails.map((a) => `"${a.name}"`).join(', ')})`);
  }
  const usedCreatives = state.ad.creatives.filter((c) => c.assetId === assetId);
  if (usedCreatives.length > 0) {
    reasons.push(`Creativos Ad (${usedCreatives.map((c) => `"${c.title}"`).join(', ')})`);
  }
  if (state.loop.items.some((li) => li.assetId === assetId)) {
    reasons.push('Loop de Contingencia');
  }
  if (state.slateInfo.activeSlateId === assetId || state.metadataConfig.autoFillerAssetId === assetId) {
    reasons.push('Slate / Relleno Automático del Canal');
  }
  return reasons;
}

function cleanupUnreferencedAssetFiles(
  removedAsset: MediaAsset,
  remainingSources: MediaAsset[]
): void {
  try {
    const safeSlug = assertSafeSlug(removedAsset.slug);
    const slugInUse = remainingSources.some((s) => s.slug === safeSlug);
    if (!slugInUse) {
      const vodFolder = resolveConfinedPath(VOD_LAB_DIR, safeSlug);
      if (fs.existsSync(vodFolder)) {
        fs.rmSync(vodFolder, { recursive: true, force: true });
      }
    }
  } catch {
    // non-fatal cleanup
  }

  const stillReferencedBaseNames = new Set<string>();
  for (const s of remainingSources) {
    for (const candidate of [s.mediaUrl, s.filePath, s.masterBackupPath]) {
      if (candidate && (candidate.startsWith('/api/media/') || candidate.startsWith('/media-masters/'))) {
        stillReferencedBaseNames.add(path.basename(candidate.split(/[?#]/)[0]));
      }
    }
  }

  const candidateRemoveNames = new Set<string>();
  for (const candidate of [removedAsset.mediaUrl, removedAsset.masterBackupPath]) {
    if (candidate && (candidate.startsWith('/api/media/') || candidate.startsWith('/media-masters/'))) {
      candidateRemoveNames.add(path.basename(candidate.split(/[?#]/)[0]));
    }
  }

  for (const fileName of candidateRemoveNames) {
    if (!fileName || stillReferencedBaseNames.has(fileName)) continue;
    try {
      const upPath = resolveConfinedPath(MEDIA_UPLOADS_DIR, fileName);
      if (fs.existsSync(upPath)) fs.unlinkSync(upPath);
      const msPath = resolveConfinedPath(MEDIA_MASTERS_DIR, fileName);
      if (fs.existsSync(msPath)) fs.unlinkSync(msPath);
    } catch {
      // non-fatal cleanup
    }
  }
}

export function listServerLocalMediaFiles(): ServerLocalMediaItem[] {
  const state = getWorkspaceState();
  const items: ServerLocalMediaItem[] = [];
  const validMediaExts = new Set(['.mp4', '.mov', '.webm', '.m4v', '.ts']);

  const findUsingTitles = (fileName: string, hlsSlug?: string): string[] => {
    const titles: string[] = [];
    for (const s of state.sources) {
      if (hlsSlug && s.slug === hlsSlug && s.hlsStatus === 'ready') {
        titles.push(s.title);
        continue;
      }
      const refs = [s.mediaUrl, s.filePath, s.masterBackupPath].filter((u): u is string => Boolean(u));
      if (refs.some((u) => path.basename(u.split(/[?#]/)[0]) === fileName)) {
        titles.push(s.title);
      }
    }
    return titles;
  };

  const scanFileDir = (dirPath: string, locationLabel: 'media-masters/' | 'media-uploads/') => {
    if (!fs.existsSync(dirPath)) return;
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name.startsWith('.')) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!validMediaExts.has(ext)) continue;
      const fullPath = resolveConfinedPath(dirPath, entry.name);
      const stat = fs.statSync(fullPath);
      if (stat.size < 1024) continue; // skip tiny corrupt stubs
      items.push({
        key: `file:${entry.name}`,
        kind: 'file',
        label: entry.name,
        fileName: entry.name,
        locationLabel,
        mediaUrl: `/api/media/${entry.name}`,
        sizeBytes: stat.size,
        updatedAt: stat.mtime.toISOString(),
        inUseByTitles: findUsingTitles(entry.name),
      });
    }
  };

  scanFileDir(MEDIA_MASTERS_DIR, 'media-masters/');
  scanFileDir(MEDIA_UPLOADS_DIR, 'media-uploads/');

  if (fs.existsSync(VOD_LAB_DIR)) {
    for (const entry of fs.readdirSync(VOD_LAB_DIR, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const parsed = parseVodHlsManifest(entry.name);
      if (!parsed || parsed.segments.length === 0) continue;
      let totalSize = 0;
      for (const seg of parsed.segments) {
        try {
          totalSize += fs.statSync(seg.fullPath).size;
        } catch {
          // ignore
        }
      }
      const stat = fs.statSync(parsed.indexPath);
      items.push({
        key: `hls:${entry.name}`,
        kind: 'hls_folder',
        label: `${entry.name} (HLS ${parsed.segments.length} segs · ~${parsed.totalDurationSec}s)`,
        fileName: `${entry.name}/hls/index.m3u8`,
        locationLabel: `vod-lab/${entry.name}/hls/`,
        mediaUrl: `/api/vod-hls/${entry.name}/index.m3u8`,
        hlsSlug: entry.name,
        sizeBytes: totalSize,
        segmentsCount: parsed.segments.length,
        durationSec: parsed.totalDurationSec,
        updatedAt: stat.mtime.toISOString(),
        inUseByTitles: findUsingTitles('', entry.name),
      });
    }
  }

  return items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function cleanVodLibraryTitle(raw: string): string {
  return raw
    .replace(/[_]+/g, ' ')
    .replace(/-{2,}/g, ' - ')
    .replace(/\s+/g, ' ')
    .trim();
}

function readLocalHlsIndexSummary(
  indexPath: string,
  depth = 0
): { durationSec: number; segmentsCount: number; segmentDurationSec: number } | null {
  let text: string;
  try {
    text = fs.readFileSync(indexPath, 'utf-8');
  } catch {
    return null;
  }
  if (!text.includes('#EXTM3U')) return null;

  // Si es un master playlist, seguimos la primera variante relativa.
  if (/#EXT-X-STREAM-INF:/i.test(text) && depth < 1) {
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const variantPath = path.resolve(path.dirname(indexPath), line.split('?')[0]);
      return readLocalHlsIndexSummary(variantPath, depth + 1);
    }
    return null;
  }

  let targetDur = 4;
  let pendingDur = 0;
  let totalDur = 0;
  let count = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      const val = Number(line.slice('#EXT-X-TARGETDURATION:'.length));
      if (Number.isFinite(val) && val > 0) targetDur = val;
      continue;
    }
    if (line.startsWith('#EXTINF:')) {
      const val = Number(line.slice('#EXTINF:'.length).split(',')[0]);
      if (Number.isFinite(val) && val > 0) pendingDur = val;
      continue;
    }
    if (line.startsWith('#')) continue;
    count += 1;
    totalDur += pendingDur > 0 ? pendingDur : targetDur;
    pendingDur = 0;
  }
  if (count === 0) return null;
  return {
    durationSec: Math.max(1, Math.round(totalDur)),
    segmentsCount: count,
    segmentDurationSec: Math.max(1, Math.round(targetDur)),
  };
}

let vodLibraryCache: { atMs: number; result: VodLibraryScanResult } | null = null;
const VOD_LIBRARY_CACHE_MS = 30_000;

/**
 * Carpeta real de la videoteca que hay detrás de un asset. Un asset
 * revinculado puede conservar un slug amigable que no coincide con la carpeta
 * física (p. ej. "1Mas_Volumen-1" vive en "Kiss_1Mas_Volumen-1_fernando_porte"),
 * así que la carpeta se deduce de la URL del manifiesto.
 */
function libraryFolderOf(asset: { mediaUrl?: string; externalMediaUrl?: string }): string | null {
  const raw = asset.mediaUrl || asset.externalMediaUrl || '';
  try {
    const u = new URL(raw);
    const seg = u.pathname.split('/').filter(Boolean)[0];
    return seg ? decodeURIComponent(seg) : null;
  } catch {
    return null;
  }
}

export function listServerVodLibrary(force = false): VodLibraryScanResult {  const nowMs = Date.now();
  if (!force && vodLibraryCache && nowMs - vodLibraryCache.atMs < VOD_LIBRARY_CACHE_MS) {
    return vodLibraryCache.result;
  }

  const state = getWorkspaceState();
  const items: VodLibraryItem[] = [];
  let dirs: fs.Dirent[] = [];
  try {
    dirs = fs.readdirSync(SERVER_VOD_LIBRARY_DIR, { withFileTypes: true });
  } catch {
    const empty = { root: SERVER_VOD_LIBRARY_DIR, baseUrl: SERVER_VOD_BASE_URL, items: [] };
    vodLibraryCache = { atMs: nowMs, result: empty };
    return empty;
  }

  for (const entry of dirs) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const slug = entry.name;
    const dirPath = path.join(SERVER_VOD_LIBRARY_DIR, slug);
    const meta = readJson<Record<string, unknown>>(path.join(dirPath, 'meta.json'), {});
    const indexPath = path.join(dirPath, 'index.m3u8');
    if (!fs.existsSync(indexPath)) continue;

    const summary =
      typeof meta.durationSec === 'number' && Number(meta.durationSec) > 0
        ? {
            durationSec: Math.round(Number(meta.durationSec)),
            segmentsCount: Number(meta.segments) || 0,
            segmentDurationSec: Number(meta.segSeconds) || 4,
          }
        : readLocalHlsIndexSummary(indexPath);
    if (!summary || summary.segmentsCount <= 0) continue;

    const manifestUrl = `${SERVER_VOD_BASE_URL}/${encodeURIComponent(slug)}/index.m3u8`;
    const inCatalog = state.sources.find(
      (s) =>
        s.slug === slug ||
        s.externalMediaUrl === manifestUrl ||
        s.mediaUrl === manifestUrl ||
        libraryFolderOf(s) === slug
    );
    const metaTitle = typeof meta.title === 'string' ? meta.title : '';
    const resHeight = Number(meta.resHeight);

    items.push({
      slug,
      title: cleanVodLibraryTitle(metaTitle || slug),
      manifestUrl,
      durationSec: summary.durationSec,
      segmentsCount: summary.segmentsCount,
      segmentDurationSec: summary.segmentDurationSec,
      metaCategory: typeof meta.category === 'string' ? meta.category : undefined,
      resolution:
        Number.isFinite(resHeight) && resHeight > 0 ? `auto x ${resHeight}p` : undefined,
      fps: typeof meta.fps === 'number' ? meta.fps : undefined,
      alreadyInCatalog: Boolean(inCatalog),
      inCatalogAs: inCatalog?.title,
      catalogStatus: inCatalog ? inCatalog.status ?? 'active' : undefined,
    });
  }

  items.sort((a, b) => a.title.localeCompare(b.title, 'es'));
  const result = { root: SERVER_VOD_LIBRARY_DIR, baseUrl: SERVER_VOD_BASE_URL, items };
  vodLibraryCache = { atMs: nowMs, result };
  return result;
}

export function importServerVodLibrary(input: {
  slugs: string[];
  kind: MediaAsset['kind'];
  category: string;
  rating: ContentRating;
  tags?: string[];
}): LabWorkspaceState {
  const state = getWorkspaceState();
  const library = listServerVodLibrary(true);
  const bySlug = new Map(library.items.map((item) => [item.slug, item]));
  const selected = Array.from(new Set(input.slugs.map(String)))
    .map((slug) => bySlug.get(slug))
    .filter((item): item is VodLibraryItem => Boolean(item));

  if (selected.length === 0) {
    throw new Error('No hay clips válidos de la videoteca seleccionados.');
  }

  const now = new Date().toISOString();
  const newAssets: MediaAsset[] = [];
  for (const item of selected) {
    const already = state.sources.some(
      (s) =>
        s.slug === item.slug ||
        s.externalMediaUrl === item.manifestUrl ||
        s.mediaUrl === item.manifestUrl ||
        libraryFolderOf(s) === item.slug
    );
    if (already) continue;
    newAssets.push({
      id: `asset-${crypto.randomUUID().slice(0, 8)}`,
      slug: item.slug,
      title: item.title,
      kind: input.kind,
      category: input.category.trim() || item.metaCategory || 'General',
      tags: (input.tags ?? []).map((t) => t.trim()).filter(Boolean),
      rating: input.rating,
      durationSec: Math.max(1, Math.round(item.durationSec)),
      fileName: `${item.slug}/index.m3u8`,
      filePath: item.manifestUrl,
      mediaUrl: item.manifestUrl,
      externalMediaUrl: item.manifestUrl,
      // Misma carpeta compartida, servida por PUIG desde disco: el navegador
      // no depende del :9000 y no se duplica el material en vod-lab.
      hlsPlaylistUrl: `/api/vod-hls/${encodeURIComponent(item.slug)}/index.m3u8`,
      storageOrigin: 'remote_hls',
      videoCodec: 'H.264',
      audioCodec: 'AAC-LC',
      resolution: state.metadataConfig.targetResolution || '1280x720',
      fps: item.fps || state.metadataConfig.targetFps || 30,
      frameRateMode: 'CFR',
      segmentDurationSec: item.segmentDurationSec,
      ingestedAt: now,
      updatedAt: now,
    });
  }

  if (newAssets.length === 0) {
    throw new Error('Los clips seleccionados ya están en el catálogo (activos o archivados).');
  }

  const nextSources = [...state.sources, ...newAssets];
  writeJson(
    resolveConfinedPath(LAB_DIR, 'sources.json'),
    nextSources.map(stripTransientAssetFields)
  );
  const nextDurations = { ...state.vodDurations };
  for (const asset of newAssets) nextDurations[asset.id] = asset.durationSec;
  writeJson(resolveConfinedPath(LAB_DIR, 'vod-durations.json'), nextDurations);

  vodLibraryCache = null;
  return recompileAndSaveSchedule();
}

export async function relinkMediaAsset(input: {
  assetId: string;
  mode: 'single_file' | 'hls_package' | 'remote_url' | 'existing_asset' | 'server_file';
  fileName?: string;
  mediaUrl?: string;
  stagingId?: string;
  manifestFileName?: string;
  externalUrl?: string;
  sourceAssetId?: string;
  deleteSourceAsset?: boolean;
  serverFileName?: string;
  serverHlsSlug?: string;
  durationSec?: number;
  resolution?: string;
  fps?: number;
  frameRateMode?: FrameRateMode;
  segmentDurationSec?: number;
}): Promise<LabWorkspaceState> {
  const state = getWorkspaceState();
  const existing = state.sources.find((s) => s.id === input.assetId);
  if (!existing) {
    throw new Error('Activo no encontrado para re-vincular.');
  }

  const safeSlug = assertSafeSlug(existing.slug);
  const now = new Date().toISOString();
  let updatedAsset: MediaAsset;
  let sourceAssetToRemove: MediaAsset | null = null;
  let shouldEnqueuePreseg = false;

  if (input.mode === 'server_file') {
    if (input.serverHlsSlug) {
      const donorSlug = assertSafeSlug(input.serverHlsSlug);
      const parsed = parseVodHlsManifest(donorSlug);
      if (!parsed || parsed.segments.length === 0) {
        throw new Error(`No se encontró una carpeta HLS válida en vod-lab/${donorSlug}/hls.`);
      }
      const targetHlsDir = getVodHlsDir(safeSlug);
      if (donorSlug !== safeSlug) {
        if (fs.existsSync(targetHlsDir)) {
          fs.rmSync(targetHlsDir, { recursive: true, force: true });
        }
        copyDirRecursive(parsed.hlsDir, targetHlsDir);
      }
      const targetPlaylist = `/api/vod-hls/${safeSlug}/index.m3u8`;
      const probed = parsed.segments[0]?.fullPath ? await probeMediaTechnicalMeta(parsed.segments[0].fullPath) : {};

      // Also check if meta.json in donorSlug points to a real masterBackupPath still on disk
      const donorMeta = readJson<{ fileName?: string; hls?: { masterBackupPath?: string } }>(
        resolveConfinedPath(VOD_LAB_DIR, donorSlug, 'meta.json'),
        {}
      );
      let linkedMasterUrl: string | undefined;
      let linkedMasterBackupPath: string | undefined;
      if (donorMeta.hls?.masterBackupPath) {
        const masterBase = path.basename(donorMeta.hls.masterBackupPath);
        const masterFull = resolveConfinedPath(MEDIA_MASTERS_DIR, masterBase);
        if (fs.existsSync(masterFull)) {
          linkedMasterUrl = `/api/media/${masterBase}`;
          linkedMasterBackupPath = `/media-masters/${masterBase}`;
        }
      }

      updatedAsset = {
        ...existing,
        fileName: donorMeta.fileName || `${safeSlug}.m3u8`,
        filePath: linkedMasterUrl || `/vod-lab/${safeSlug}/hls/index.m3u8`,
        mediaUrl: linkedMasterUrl || targetPlaylist,
        externalMediaUrl: undefined,
        storageOrigin: 'local',
        durationSec:
          input.durationSec && input.durationSec > 0 ? Math.round(input.durationSec) : parsed.totalDurationSec,
        resolution: input.resolution || probed.resolution || existing.resolution,
        fps: input.fps || probed.fps || existing.fps,
        frameRateMode: input.frameRateMode || existing.frameRateMode || 'CFR',
        segmentDurationSec: input.segmentDurationSec || parsed.segmentDurationSec || existing.segmentDurationSec || 4,
        hlsStatus: 'ready',
        hlsProgressPct: 100,
        hlsPlaylistUrl: targetPlaylist,
        hlsSegmentsCount: parsed.segments.length,
        hlsPresegmentedBy: 'imported',
        hlsError: undefined,
        masterBackupPath: linkedMasterBackupPath,
        updatedAt: now,
      };
    } else if (input.serverFileName) {
      const safeFile = path.basename(input.serverFileName.trim());
      if (!safeFile || safeFile.startsWith('.')) {
        throw new Error('Nombre de archivo de servidor inválido.');
      }
      const inMasters = resolveConfinedPath(MEDIA_MASTERS_DIR, safeFile);
      const inUploads = resolveConfinedPath(MEDIA_UPLOADS_DIR, safeFile);
      const localPath = fs.existsSync(inMasters) ? inMasters : fs.existsSync(inUploads) ? inUploads : null;
      if (!localPath) {
        throw new Error(`El archivo "${safeFile}" no existe en media-masters/ ni en media-uploads/.`);
      }
      const isMaster = localPath.startsWith(MEDIA_MASTERS_DIR + path.sep);
      const probed = await probeMediaTechnicalMeta(localPath);
      const nextDuration =
        input.durationSec && input.durationSec > 0
          ? Math.round(input.durationSec)
          : probed.durationSec || existing.durationSec;

      const existingOwnHls = parseVodHlsManifest(safeSlug);
      const mediaUrl = `/api/media/${safeFile}`;
      shouldEnqueuePreseg = !existingOwnHls;

      updatedAsset = {
        ...existing,
        fileName: safeFile,
        filePath: mediaUrl,
        mediaUrl,
        externalMediaUrl: undefined,
        storageOrigin: 'local',
        durationSec: nextDuration,
        resolution: input.resolution || probed.resolution || existing.resolution,
        fps: input.fps || probed.fps || existing.fps,
        frameRateMode: input.frameRateMode || existing.frameRateMode || 'CFR',
        segmentDurationSec: input.segmentDurationSec || existing.segmentDurationSec || state.metadataConfig.hlsSegmentDurationSec || 4,
        hlsStatus: existingOwnHls ? 'ready' : 'queued',
        hlsProgressPct: existingOwnHls ? 100 : 0,
        hlsPlaylistUrl: existingOwnHls ? `/api/vod-hls/${safeSlug}/index.m3u8` : undefined,
        hlsSegmentsCount: existingOwnHls ? existingOwnHls.segments.length : undefined,
        hlsPresegmentedBy: existingOwnHls ? existing.hlsPresegmentedBy || 'auto' : undefined,
        hlsError: undefined,
        masterBackupPath: isMaster ? `/media-masters/${safeFile}` : undefined,
        updatedAt: now,
      };
    } else {
      throw new Error('Debes seleccionar un archivo o carpeta HLS del servidor.');
    }
  } else if (input.mode === 'existing_asset') {
    if (!input.sourceAssetId || input.sourceAssetId === existing.id) {
      throw new Error('Selecciona otro clip válido del catálogo para transferir su media.');
    }
    const donor = state.sources.find((s) => s.id === input.sourceAssetId);
    if (!donor) {
      throw new Error('El clip de origen seleccionado no existe.');
    }
    const donorMeta = computeAssetMediaMeta(donor);
    if (donorMeta.mediaMissing || (!donor.mediaUrl && !donor.hlsPlaylistUrl && !donor.externalMediaUrl)) {
      throw new Error('El clip de origen seleccionado tampoco tiene un archivo de video válido.');
    }

    const oldHlsDir = getVodHlsDir(safeSlug);
    if (fs.existsSync(oldHlsDir)) {
      fs.rmSync(oldHlsDir, { recursive: true, force: true });
    }

    let nextMediaUrl = donor.mediaUrl;
    let nextFilePath = donor.filePath;
    let nextHlsPlaylistUrl = donor.hlsPlaylistUrl;

    if (donorMeta.storageOrigin === 'local') {
      const donorSlug = assertSafeSlug(donor.slug);
      const donorHlsDir = getVodHlsDir(donorSlug);
      if (fs.existsSync(path.join(donorHlsDir, 'index.m3u8'))) {
        copyDirRecursive(donorHlsDir, oldHlsDir);
        const targetPlaylist = `/api/vod-hls/${safeSlug}/index.m3u8`;
        nextHlsPlaylistUrl = targetPlaylist;
        if (donor.mediaUrl === `/api/vod-hls/${donorSlug}/index.m3u8` || !donor.mediaUrl?.startsWith('/api/media/')) {
          nextMediaUrl = targetPlaylist;
          nextFilePath = `/vod-lab/${safeSlug}/hls/index.m3u8`;
        }
      }
    }

    updatedAsset = {
      ...existing,
      fileName: donor.fileName,
      filePath: nextFilePath,
      mediaUrl: nextMediaUrl,
      externalMediaUrl: donor.externalMediaUrl,
      storageOrigin: donorMeta.storageOrigin,
      durationSec: input.durationSec && input.durationSec > 0 ? Math.round(input.durationSec) : donor.durationSec,
      resolution: input.resolution || donor.resolution,
      fps: input.fps || donor.fps,
      frameRateMode: input.frameRateMode || donor.frameRateMode || 'CFR',
      segmentDurationSec: input.segmentDurationSec || donor.segmentDurationSec || existing.segmentDurationSec || 4,
      hlsStatus: donor.hlsStatus,
      hlsProgressPct: donor.hlsProgressPct,
      hlsPlaylistUrl: nextHlsPlaylistUrl,
      hlsSegmentsCount: donor.hlsSegmentsCount,
      hlsPresegmentedBy: donor.hlsPresegmentedBy,
      hlsError: donor.hlsError,
      masterBackupPath: donor.masterBackupPath,
      updatedAt: now,
    };

    if (input.deleteSourceAsset) {
      const refs = isAssetReferencedInSchedule(donor.id, state);
      if (refs.length === 0) {
        sourceAssetToRemove = donor;
      }
    }
  } else if (input.mode === 'single_file') {
    shouldEnqueuePreseg = true;
    if (!input.mediaUrl || !input.mediaUrl.startsWith('/api/media/')) {
      throw new Error('Archivo de reemplazo inválido.');
    }
    const localPath = resolveLocalMediaFile({ ...existing, mediaUrl: input.mediaUrl, fileName: input.fileName || existing.fileName });
    if (!localPath) {
      throw new Error('No se encontró el archivo subido en el servidor.');
    }
    const oldHlsDir = getVodHlsDir(safeSlug);
    if (fs.existsSync(oldHlsDir)) {
      fs.rmSync(oldHlsDir, { recursive: true, force: true });
    }
    const probed = await probeMediaTechnicalMeta(localPath);
    const nextDuration =
      input.durationSec && input.durationSec > 0
        ? Math.round(input.durationSec)
        : probed.durationSec || existing.durationSec;

    updatedAsset = {
      ...existing,
      fileName: input.fileName || path.basename(localPath),
      filePath: input.mediaUrl,
      mediaUrl: input.mediaUrl,
      externalMediaUrl: undefined,
      storageOrigin: 'local',
      durationSec: nextDuration,
      resolution: input.resolution || probed.resolution || existing.resolution,
      fps: input.fps || probed.fps || existing.fps,
      frameRateMode: input.frameRateMode || existing.frameRateMode || 'CFR',
      segmentDurationSec: input.segmentDurationSec || existing.segmentDurationSec || state.metadataConfig.hlsSegmentDurationSec || 4,
      hlsStatus: 'queued',
      hlsProgressPct: 0,
      hlsPlaylistUrl: undefined,
      hlsSegmentsCount: undefined,
      hlsPresegmentedBy: undefined,
      hlsError: undefined,
      masterBackupPath: undefined,
      updatedAt: now,
    };
  } else if (input.mode === 'hls_package') {
    if (!input.stagingId || !input.manifestFileName) {
      throw new Error('Faltan archivos .m3u8 + .ts para re-vincular.');
    }
    const staged = await stageHlsPackageIntoSlugDir({
      stagingId: input.stagingId,
      manifestFileName: input.manifestFileName,
      targetSlug: safeSlug,
      fallbackSegmentSec: input.segmentDurationSec || existing.segmentDurationSec,
      fallbackDurationSec: input.durationSec || existing.durationSec,
    });
    const nextDuration =
      input.durationSec && input.durationSec > 0
        ? Math.round(input.durationSec)
        : staged.computedTotalSec || existing.durationSec;

    updatedAsset = {
      ...existing,
      fileName: `${safeSlug}.m3u8`,
      filePath: `/vod-lab/${safeSlug}/hls/index.m3u8`,
      mediaUrl: staged.playlistUrl,
      externalMediaUrl: undefined,
      storageOrigin: 'local',
      durationSec: nextDuration,
      resolution: input.resolution || staged.resolution || existing.resolution,
      fps: input.fps || staged.fps || existing.fps,
      frameRateMode: input.frameRateMode || existing.frameRateMode || 'CFR',
      segmentDurationSec: staged.detectedSegDur,
      hlsStatus: 'ready',
      hlsProgressPct: 100,
      hlsPlaylistUrl: staged.playlistUrl,
      hlsSegmentsCount: staged.segmentsCount,
      hlsPresegmentedBy: 'imported',
      hlsError: undefined,
      masterBackupPath: undefined,
      updatedAt: now,
    };
  } else {
    if (!input.externalUrl) {
      throw new Error('Debes indicar una URL externa HTTP/HTTPS válida.');
    }
    const check = validateSafeExternalHttpUrl(input.externalUrl);
    if (!check.ok) {
      throw new Error(check.reason);
    }
    const canonicalUrl = check.url.toString();
    const isM3u8 = isM3u8Url(canonicalUrl);
    const oldHlsDir = getVodHlsDir(safeSlug);
    if (fs.existsSync(oldHlsDir)) {
      fs.rmSync(oldHlsDir, { recursive: true, force: true });
    }

    let resolvedUrl = canonicalUrl;
    let nextDuration = input.durationSec && input.durationSec > 0 ? Math.round(input.durationSec) : existing.durationSec;
    let nextSegDur = input.segmentDurationSec || existing.segmentDurationSec || 4;
    let segsCount: number | undefined;
    let probedRes = input.resolution || existing.resolution;
    let probedFps = input.fps || existing.fps;

    if (isM3u8) {
      const probedHls = await probeRemoteHlsManifest(canonicalUrl);
      resolvedUrl = probedHls.resolvedUrl;
      if (!input.durationSec && probedHls.durationSec > 0) {
        nextDuration = probedHls.durationSec;
      }
      nextSegDur = probedHls.segmentDurationSec;
      segsCount = probedHls.segmentsCount;
    } else {
      const probed = await probeMediaTechnicalMeta(canonicalUrl);
      if (!input.durationSec && probed.durationSec) nextDuration = probed.durationSec;
      if (!input.resolution && probed.resolution) probedRes = probed.resolution;
      if (!input.fps && probed.fps) probedFps = probed.fps;
    }

    const remoteBase = path.basename(check.url.pathname.replace(/\/+$/, '')) || `${safeSlug}${isM3u8 ? '.m3u8' : '.mp4'}`;
    updatedAsset = {
      ...existing,
      fileName: remoteBase,
      filePath: resolvedUrl,
      mediaUrl: resolvedUrl,
      externalMediaUrl: resolvedUrl,
      storageOrigin: isM3u8 ? 'remote_hls' : 'remote_file',
      durationSec: nextDuration,
      resolution: probedRes,
      fps: probedFps,
      frameRateMode: input.frameRateMode || existing.frameRateMode || 'CFR',
      segmentDurationSec: nextSegDur,
      hlsStatus: isM3u8 ? 'ready' : 'none',
      hlsProgressPct: isM3u8 ? 100 : 0,
      hlsPlaylistUrl: isM3u8 ? resolvedUrl : undefined,
      hlsSegmentsCount: segsCount,
      hlsPresegmentedBy: isM3u8 ? 'imported' : undefined,
      hlsError: undefined,
      masterBackupPath: undefined,
      updatedAt: now,
    };
  }

  const nextSources = state.sources
    .filter((s) => !sourceAssetToRemove || s.id !== sourceAssetToRemove.id)
    .map((s) => (s.id === existing.id ? updatedAsset : s))
    .map(stripTransientAssetFields);

  const nextDurations = { ...state.vodDurations, [existing.id]: updatedAsset.durationSec };
  if (sourceAssetToRemove) {
    delete nextDurations[sourceAssetToRemove.id];
  }

  const nextPrograms = state.programs.map((p) =>
    recalculateProgram(
      {
        ...p,
        items: p.items.map((item) =>
          item.assetId === existing.id && item.itemType === 'asset' && !item.segmentId
            ? { ...item, durationSec: updatedAsset.durationSec }
            : item
        ),
      },
      state.metadataConfig.overflowPolicy,
      {
        assets: nextSources,
        pods: state.ad.pods,
        cues: state.cues,
        metadataConfig: state.metadataConfig,
      }
    )
  );
  const nextCreatives = state.ad.creatives.map((c) =>
    c.assetId === existing.id ? { ...c, durationSec: updatedAsset.durationSec } : c
  );
  const nextPods = state.ad.pods.map((pod) =>
    recalculateAdPod(
      {
        ...pod,
        items: pod.items.map((pi) =>
          pi.assetId === existing.id && !pi.autoFiller ? { ...pi, durationSec: updatedAsset.durationSec } : pi
        ),
      },
      nextSources
    )
  );
  const nextLoop: LoopConfig = {
    ...state.loop,
    items: state.loop.items.map((li) =>
      li.assetId === existing.id ? { ...li, durationSec: updatedAsset.durationSec } : li
    ),
  };

  writeJson(resolveConfinedPath(LAB_DIR, 'sources.json'), nextSources);
  writeJson(resolveConfinedPath(LAB_DIR, 'vod-durations.json'), nextDurations);
  writeJson(resolveConfinedPath(LAB_DIR, 'programs.json'), nextPrograms);
  writeJson(resolveConfinedPath(LAB_AD_DIR, 'creatives.json'), nextCreatives);
  writeJson(resolveConfinedPath(LAB_AD_DIR, 'pods.json'), nextPods);
  writeJson(resolveConfinedPath(LAB_DIR, 'loop.json'), nextLoop);
  let nextCuesMap = state.cues;
  if (sourceAssetToRemove) {
    const nextCues = { ...state.cues };
    const donorCues = state.cues[sourceAssetToRemove.id];
    const targetCues = state.cues[existing.id];
    const targetHasCues = Boolean(
      targetCues &&
        ((targetCues.segments?.length ?? 0) > 0 ||
          (targetCues.nodes?.length ?? 0) > 0 ||
          (targetCues.hiddenRanges?.length ?? 0) > 0)
    );
    const donorHasCues = Boolean(
      donorCues &&
        ((donorCues.segments?.length ?? 0) > 0 ||
          (donorCues.nodes?.length ?? 0) > 0 ||
          (donorCues.hiddenRanges?.length ?? 0) > 0)
    );
    if (!targetHasCues && donorHasCues && donorCues) {
      nextCues[existing.id] = {
        ...donorCues,
        assetId: existing.id,
        updatedAt: now,
      };
    }
    delete nextCues[sourceAssetToRemove.id];
    nextCuesMap = nextCues;
    writeJson(resolveConfinedPath(LAB_DIR, 'cues.json'), nextCues);
    const nextOverrides = { ...state.vodMetaOverrides };
    delete nextOverrides[sourceAssetToRemove.id];
    writeJson(resolveConfinedPath(LAB_DIR, 'vod-meta-overrides.json'), nextOverrides);
    cleanupUnreferencedAssetFiles(sourceAssetToRemove, nextSources);
  }
  syncVodSidecar(updatedAsset, nextCuesMap[updatedAsset.id], state.vodMetaOverrides[updatedAsset.id]);

  if (shouldEnqueuePreseg) {
    enqueueVodPresegmentation({
      asset: updatedAsset,
      targetResolution: state.metadataConfig.targetResolution || '1280x720',
      targetFps: state.metadataConfig.targetFps || 30,
      rateMode: state.metadataConfig.targetFrameRateMode || 'CFR',
      segmentDurationSec: state.metadataConfig.hlsSegmentDurationSec || 4,
      onUpdate: applyAssetHlsStatusPatch,
    });
  }

  vodLibraryCache = null;
  return recompileAndSaveSchedule();
}

function appendAsRunEntry(record: AsRunRecord): AsRunRecord[] {
  const jsonlPath = resolveConfinedPath(LAB_DIR, 'as-run.jsonl');
  try {
    fs.appendFileSync(jsonlPath, `${JSON.stringify(record)}\n`, 'utf-8');
  } catch {
    // non-fatal: el log histórico no debe bloquear la emisión
  }
  const asRunPath = resolveConfinedPath(LAB_DIR, 'as-run.json');
  const existing = readJson<AsRunRecord[]>(asRunPath, []);
  // El barrido registra ítems con su hora real de inicio, que puede ser anterior
  // a la de un registro ya guardado (una petición de manifiesto fuera de orden).
  // Ordenar por hora evita que el as-run salga desordenado en la UI.
  const nextAsRun = [record, ...existing]
    .sort((a, b) => (a.timestamp < b.timestamp ? 1 : a.timestamp > b.timestamp ? -1 : 0))
    .slice(0, 80);
  writeJson(asRunPath, nextAsRun);
  return nextAsRun;
}

/**
 * Historial de reproducción (as-run) normalizado a la fecha y hora del canal.
 * Lee el histórico completo de `lab/as-run.jsonl` y lo complementa con
 * `lab/as-run.json` (últimos 80) para no perder registros en instalaciones
 * antiguas. Es la fuente con la que el Calendario sincroniza lo programado con
 * lo realmente emitido.
 */
export function listAsRunHistory(params?: {
  from?: string;
  to?: string;
  limit?: number;
}): AsRunHistoryResult {
  const meta = readJson<{ channelTimezone?: string }>(
    resolveConfinedPath(LAB_DIR, 'metadata-config.json'),
    {}
  );
  const tz =
    meta.channelTimezone && isValidTimeZone(meta.channelTimezone)
      ? meta.channelTimezone
      : detectSystemTimeZone();
  const from = params?.from ? assertSafeDateStr(params.from) : null;
  const to = params?.to ? assertSafeDateStr(params.to) : null;
  if (from && to && from > to) {
    throw new Error('Rango de fechas inválido: «desde» es posterior a «hasta».');
  }
  const limitRaw = Number(params?.limit);
  const limit =
    Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(8000, Math.round(limitRaw)) : 4000;

  const byId = new Map<string, AsRunRecord>();
  const addRecord = (raw: unknown): void => {
    if (!raw || typeof raw !== 'object') return;
    const r = raw as Partial<AsRunRecord>;
    if (typeof r.timestamp !== 'string' || !r.timestamp) return;
    const key =
      typeof r.id === 'string' && r.id
        ? r.id
        : `${r.timestamp}|${r.eventType ?? ''}|${r.title ?? ''}|${r.durationSec ?? ''}|${r.programId ?? ''}`;
    if (!byId.has(key)) byId.set(key, r as AsRunRecord);
  };

  const jsonlPath = resolveConfinedPath(LAB_DIR, 'as-run.jsonl');
  if (fs.existsSync(jsonlPath)) {
    try {
      const content = fs.readFileSync(jsonlPath, 'utf-8');
      for (const line of content.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          addRecord(JSON.parse(line));
        } catch {
          // línea corrupta o parcial: se ignora sin romper el historial
        }
      }
    } catch {
      // sin permiso o archivo bloqueado: se usa solo as-run.json
    }
  }
  const recent = readJson<AsRunRecord[]>(resolveConfinedPath(LAB_DIR, 'as-run.json'), []);
  for (const r of recent) addRecord(r);

  const entries: AsRunHistoryEntry[] = [];
  for (const [id, r] of byId) {
    const ts = Date.parse(r.timestamp);
    if (!Number.isFinite(ts)) continue;
    const clock = getChannelClockParts(tz, new Date(ts));
    if (from && clock.dateIso < from) continue;
    if (to && clock.dateIso > to) continue;
    entries.push({
      id,
      date: clock.dateIso,
      clock: clock.clockStr,
      secOfDay: clock.secOfDay,
      timestamp: r.timestamp,
      eventType: r.eventType,
      title: r.title || r.assetTitle || r.programTitle || 'Sin título',
      programTitle: r.programTitle || '',
      programId: r.programId ?? null,
      assetId: r.assetId ?? null,
      assetTitle: r.assetTitle ?? null,
      durationSec: Math.max(0, Number(r.durationSec) || 0),
      status: r.status ?? 'AIRED',
      podId: r.podId ?? null,
      scteEventId: r.scteEventId ?? null,
    });
  }
  entries.sort((a, b) => {
    if (a.timestamp !== b.timestamp) return a.timestamp < b.timestamp ? -1 : 1;
    if (a.secOfDay !== b.secOfDay) return a.secOfDay - b.secOfDay;
    return a.id.localeCompare(b.id);
  });
  const total = entries.length;
  const truncated = total > limit;
  const limited = truncated ? entries.slice(total - limit) : entries;
  return { from, to, total, truncated, entries: limited };
}

const airedQueueItemKeys = new Set<string>();

/**
 * `airedAtMs` es la hora real en que el ítem empezó a emitirse. Antes el
 * registro usaba `Date.now()`, así que dos ítems detectados en la misma petición
 * de manifiesto quedaban con la misma hora (y en una pausa de 3 min entraban dos
 * spots con el mismo segundo).
 */
export function logAiredQueueItem(
  item: PlayoutQueueItem,
  dayKey: string,
  airedAtMs?: number
): void {
  const dedupeKey = `${dayKey}:${item.id}`;
  if (airedQueueItemKeys.has(dedupeKey)) return;
  if (airedQueueItemKeys.size > 4000) airedQueueItemKeys.clear();
  airedQueueItemKeys.add(dedupeKey);

  // Sin hora explícita, se usa la de la rejilla del ítem. El manifiesto legacy
  // avisa de la emisión cuando alguien lo pide, así que `Date.now()` no es la
  // hora del ítem: una pausa de 3 min podía entrar entera en un solo segundo.
  let airedMs = airedAtMs;
  if (airedMs === undefined) {
    if (Number.isFinite(item.startSecOfDay)) {
      try {
        const tz = getCachedWorkspaceState().metadataConfig.channelTimezone;
        const now = Date.now();
        const secNow = getChannelClockParts(tz, new Date(now)).secOfDay;
        airedMs = now - (secNow - item.startSecOfDay) * 1000;
      } catch {
        airedMs = Date.now();
      }
    } else {
      airedMs = Date.now();
    }
  }

  const record: AsRunRecord = {
    id: `ar-aired-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    timestamp: new Date(airedMs).toISOString(),
    eventType:
      item.itemType === 'ad_creative'
        ? 'AD_POD'
        : item.itemType === 'slate_filler'
          ? 'SLATE_FILL'
          : 'PROGRAM',
    title: item.title,
    assetId: item.assetId,
    assetTitle: item.title,
    assetSlug: item.slug,
    programId: item.programId,
    programTitle: item.programTitle,
    startClock: item.startClock,
    durationSec: item.durationSec,
    status: item.assetArchived ? 'FALLBACK' : 'AIRED',
  };
  appendAsRunEntry(record);
}

export function logAiredLoopItem(
  info: { itemId: string; assetId: string; title: string; durationSec: number; unavailable: boolean },
  dayKey: string,
  airedAtMs?: number
): void {
  const dedupeKey = `loop:${dayKey}:${info.itemId}`;
  if (airedQueueItemKeys.has(dedupeKey)) return;
  if (airedQueueItemKeys.size > 4000) airedQueueItemKeys.clear();
  airedQueueItemKeys.add(dedupeKey);

  appendAsRunEntry({
    id: `ar-loop-aired-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    timestamp: new Date(airedAtMs ?? Date.now()).toISOString(),
    eventType: 'PROGRAM',
    title: info.title,
    assetId: info.assetId,
    assetTitle: info.title,
    durationSec: info.durationSec,
    status: info.unavailable ? 'FALLBACK' : 'AIRED',
  });
}

/**
 * Piso del barrido de as-run. Se fija en la primera pasada del proceso para no
 * reescribir como "emitido" todo lo que ya estaba en la parrilla antes de
 * arrancar (cada reinicio volcaría el día completo otra vez).
 */
let asRunSweepFloorMs = 0;

/**
 * Registro as-run autoritativo.
 *
 * Antes el as-run era un efecto secundario de `buildHlsManifest`: solo se
 * anotaba un ítem cuando alguien pedía el manifiesto legacy. Sin espectadores no
 * se registraba nada (horas enteras sin filas) y, cuando volvía una petición,
 * varios ítems entraban juntos con la hora de la petición. Este barrido corre
 * por reloj del canal y anota cada ítem que ya terminó de emitirse, con la hora
 * real de su inicio, tanto en emisión lineal como en el loop de contingencia.
 */
export function sweepAiredItems(state: LabWorkspaceState, nowMs: number = Date.now()): void {
  if (!asRunSweepFloorMs) asRunSweepFloorMs = nowMs;
  const tz = state.metadataConfig.channelTimezone;
  const secExact = getChannelClockParts(tz, new Date(nowMs)).secOfDay;
  const floorSec = secExact - Math.max(0, nowMs - asRunSweepFloorMs) / 1000;
  const startMsOf = (secOfDay: number) => nowMs - (secExact - secOfDay) * 1000;

  if (state.loop.active) {
    const segDur = getLoopSegmentDurationSec(state.metadataConfig);
    const items = normalizeLoopTimelineItems(state.loop, segDur);
    const totalSec = items.reduce((sum, item) => sum + item.durationSec, 0);
    if (totalSec <= 0) return;
    const anchorMs = getLoopAnchorSec(state.loop, segDur) * 1000;
    const elapsedMs = nowMs - anchorMs;
    if (elapsedMs < 0) return;
    const cycle = Math.floor(elapsedMs / (totalSec * 1000));
    const cycleStartMs = anchorMs + cycle * totalSec * 1000;
    const posMs = nowMs - cycleStartMs;
    let acc = 0;
    for (const item of items) {
      const itemStartMs = acc;
      if (posMs >= itemStartMs && posMs < itemStartMs + item.durationSec * 1000) {
        const asset = state.sources.find((source) => source.id === item.assetId);
        logAiredLoopItem(
          {
            // El ciclo entra en la clave: en un loop cada pasada cuenta como
            // una emisión nueva, no como una repetición del mismo ítem.
            itemId: `${item.id}@${cycle}`,
            assetId: item.assetId,
            title: item.title?.trim() || asset?.title || 'Clip del loop',
            durationSec: item.durationSec,
            unavailable: !asset,
          },
          state.activeGridDate,
          cycleStartMs + itemStartMs
        );
        return;
      }
      acc += item.durationSec * 1000;
    }
    return;
  }

  for (const item of state.schedule.queue) {
    if (!Number.isFinite(item.startSecOfDay) || !Number.isFinite(item.endSecOfDay)) continue;
    if (item.endSecOfDay > secExact) continue;
    // Solo lo que terminó después de que este proceso tomara el control: lo
    // anterior ya está en el log (o quedó fuera de cobertura, no se inventa).
    if (item.endSecOfDay <= floorSec) continue;
    logAiredQueueItem(item, state.activeGridDate, startMsOf(item.startSecOfDay));
  }
}


export function getAssetReferences(assetId: string): AssetReferences {
  const state = getWorkspaceState();
  const target = state.sources.find((s) => s.id === assetId);
  if (!target) {
    throw new Error('Clip no encontrado.');
  }

  const programs = state.programs
    .filter((p) => p.items.some((i) => i.assetId === assetId))
    .map((p) => ({
      id: p.id,
      title: p.title,
      detail: `${p.items.filter((i) => i.assetId === assetId).length} uso(s)`,
    }));
  const programIds = new Set(programs.map((p) => p.id));

  const gridMap = new Map<string, AssetReferenceGroupItem>();
  const gridDates = Object.keys(state.gridsByDate ?? {});
  for (const date of gridDates) {
    for (const slot of state.gridsByDate[date] ?? []) {
      if (!programIds.has(slot.programId)) continue;
      gridMap.set(`${date}:${slot.id}`, {
        id: `${date}:${slot.id}`,
        title: slot.programTitle,
        detail: `${date} · ${slot.startTime}–${slot.endTime}`,
      });
    }
  }
  for (const slot of state.grid) {
    if (!programIds.has(slot.programId)) continue;
    const key = `${state.activeGridDate}:${slot.id}`;
    if (!gridMap.has(key)) {
      gridMap.set(key, {
        id: key,
        title: slot.programTitle,
        detail: `${state.activeGridDate} · ${slot.startTime}–${slot.endTime}`,
      });
    }
  }

  return {
    assetId,
    programs,
    gridSlots: Array.from(gridMap.values()),
    avails: state.avails
      .filter((av) => av.fallbackAssetId === assetId || av.items.some((i) => i.assetId === assetId))
      .map((av) => ({ id: av.id, title: av.name })),
    creatives: state.ad.creatives
      .filter((c) => c.assetId === assetId)
      .map((c) => ({ id: c.id, title: c.title })),
    loop: state.loop.items.some((i) => i.assetId === assetId),
    autoFiller: state.metadataConfig.autoFillerAssetId === assetId,
    activeSlate: state.slateInfo.activeSlateId === assetId,
    scheduleOccurrences: state.schedule.queue.filter((q) => q.assetId === assetId).length,
    asRunOccurrences: state.asRunLog.filter((r) => r.assetId === assetId).length,
  };
}

export function archiveMediaAsset(assetId: string, note?: string): LabWorkspaceState {
  const state = getWorkspaceState();
  const target = state.sources.find((s) => s.id === assetId);
  if (!target) {
    throw new Error('Clip no encontrado.');
  }
  if ((target.status ?? 'active') === 'archived') {
    return state;
  }
  if (state.metadataConfig.autoFillerAssetId === assetId) {
    throw new Error(
      `No se puede archivar "${target.title}" porque es el relleno automático del canal. Cambia el relleno antes de archivarlo.`
    );
  }
  if (state.slateInfo.activeSlateId === assetId) {
    throw new Error(
      `No se puede archivar "${target.title}" porque es el slate activo del canal. Elige otro slate antes de archivarlo.`
    );
  }
  const remainingActive = state.sources.filter(
    (s) => s.id !== assetId && (s.status ?? 'active') === 'active'
  ).length;
  if (remainingActive < 1) {
    throw new Error('El catálogo debe conservar al menos un activo disponible.');
  }

  const now = new Date().toISOString();
  const nextSources = state.sources.map((s) =>
    s.id === assetId
      ? {
          ...stripTransientAssetFields(s),
          status: 'archived' as const,
          archivedAt: now,
          archiveNote: note?.trim() || undefined,
          updatedAt: now,
        }
      : stripTransientAssetFields(s)
  );
  writeJson(resolveConfinedPath(LAB_DIR, 'sources.json'), nextSources);
  vodLibraryCache = null;
  return recompileAndSaveSchedule();
}

export function restoreMediaAsset(assetId: string): LabWorkspaceState {
  const state = getWorkspaceState();
  const target = state.sources.find((s) => s.id === assetId);
  if (!target) {
    throw new Error('Clip no encontrado.');
  }
  if ((target.status ?? 'active') === 'purged') {
    throw new Error('Este clip fue eliminado definitivamente; solo conserva su registro histórico.');
  }
  const now = new Date().toISOString();
  const nextSources = state.sources.map((s) =>
    s.id === assetId
      ? {
          ...stripTransientAssetFields(s),
          status: 'active' as const,
          archivedAt: undefined,
          archiveNote: undefined,
          updatedAt: now,
        }
      : stripTransientAssetFields(s)
  );
  writeJson(resolveConfinedPath(LAB_DIR, 'sources.json'), nextSources);
  vodLibraryCache = null;
  return recompileAndSaveSchedule();
}

export function purgeMediaAsset(assetId: string): LabWorkspaceState {
  const state = getWorkspaceState();
  const target = state.sources.find((s) => s.id === assetId);
  if (!target) {
    throw new Error('Clip no encontrado.');
  }
  if ((target.status ?? 'active') !== 'archived') {
    throw new Error('Archiva el clip antes de eliminarlo definitivamente.');
  }
  if (state.metadataConfig.autoFillerAssetId === assetId || state.slateInfo.activeSlateId === assetId) {
    throw new Error('No se puede eliminar definitivamente el relleno o el slate activo del canal.');
  }

  const now = new Date().toISOString();
  const tombstone: MediaAsset = {
    ...stripTransientAssetFields(target),
    status: 'purged',
    purgedAt: now,
    archivedAt: target.archivedAt ?? now,
    filePath: '',
    mediaUrl: undefined,
    externalMediaUrl: undefined,
    masterBackupPath: undefined,
    hlsPlaylistUrl: undefined,
    hlsPresegmentedBy: undefined,
    hlsStatus: 'none',
    hlsProgressPct: 0,
    hlsSegmentsCount: 0,
    segmentDurationSec: target.segmentDurationSec,
    mediaMissing: true,
    updatedAt: now,
  };
  const nextSources = state.sources.map((s) => (s.id === assetId ? tombstone : stripTransientAssetFields(s)));
  writeJson(resolveConfinedPath(LAB_DIR, 'sources.json'), nextSources);

  cleanupUnreferencedAssetFiles(
    target,
    nextSources.filter((s) => s.id !== assetId)
  );

  vodLibraryCache = null;
  return recompileAndSaveSchedule();
}

export function deleteMediaAsset(assetId: string): LabWorkspaceState {
  // Compatibilidad: eliminar desde catálogo ahora archiva (borrado lógico).
  return archiveMediaAsset(assetId);
}

export function forgetMediaAsset(assetId: string): LabWorkspaceState {
  const state = getWorkspaceState();
  const target = state.sources.find((s) => s.id === assetId);
  if (!target) {
    throw new Error('Clip no encontrado.');
  }
  if ((target.status ?? 'active') !== 'purged') {
    throw new Error('Elimina definitivamente el contenido antes de borrar la ficha del catálogo.');
  }

  const refs = getAssetReferences(assetId);
  const blockers: string[] = [];
  if (refs.programs.length > 0) blockers.push(`${refs.programs.length} programa(s)`);
  if (refs.gridSlots.length > 0) blockers.push(`${refs.gridSlots.length} bloque(s) de parrilla`);
  if (refs.avails.length > 0) blockers.push(`${refs.avails.length} ventana(s) Avail`);
  if (refs.creatives.length > 0) blockers.push(`${refs.creatives.length} creativo(s) publicitario(s)`);
  if (refs.loop) blockers.push('el loop de contingencia');
  if (refs.autoFiller) blockers.push('el relleno automático del canal');
  if (refs.activeSlate) blockers.push('el slate activo');
  if (refs.scheduleOccurrences > 0) blockers.push(`${refs.scheduleOccurrences} ítem(s) en parrilla`);
  if (blockers.length > 0) {
    throw new Error(
      `No se puede borrar la ficha: sigue referenciada en ${blockers.join(', ')}. Quita esas referencias primero.`
    );
  }

  const remaining = state.sources
    .filter((s) => s.id !== assetId)
    .map(stripTransientAssetFields);
  writeJson(resolveConfinedPath(LAB_DIR, 'sources.json'), remaining);
  cleanupUnreferencedAssetFiles(target, remaining);

  const nextDurations = { ...state.vodDurations };
  delete nextDurations[assetId];
  writeJson(resolveConfinedPath(LAB_DIR, 'vod-durations.json'), nextDurations);

  const nextCues = { ...state.cues };
  delete nextCues[assetId];
  writeJson(resolveConfinedPath(LAB_DIR, 'cues.json'), nextCues);

  const nextOverrides = { ...state.vodMetaOverrides };
  delete nextOverrides[assetId];
  writeJson(resolveConfinedPath(LAB_DIR, 'vod-meta-overrides.json'), nextOverrides);

  vodLibraryCache = null;
  return recompileAndSaveSchedule();
}

export async function scanRemoteMediaFolder(
  folderUrl: string,
  saveAsDefault = true
): Promise<{ folderUrl: string; items: RemoteScanItem[] }> {
  const urlCheck = validateSafeExternalHttpUrl(folderUrl);
  if (!urlCheck.ok) {
    throw new Error(urlCheck.reason);
  }
  const normalizedUrl = urlCheck.url.toString();
  const state = getWorkspaceState();

  if (saveAsDefault) {
    writeJson(resolveConfinedPath(LAB_DIR, 'metadata-config.json'), {
      ...state.metadataConfig,
      remoteMediaLibraryUrl: normalizedUrl,
      updatedAt: new Date().toISOString(),
    });
  }

  const existingUrls = new Set(
    state.sources.flatMap((s) => [s.externalMediaUrl, s.mediaUrl].filter((u): u is string => Boolean(u)))
  );

  // If the user pasted a direct .m3u8 manifest into the folder scanner, return it cleanly as a single item
  if (isM3u8Url(normalizedUrl)) {
    const probed = await probeRemoteHlsManifest(normalizedUrl);
    const folderName = path.basename(path.dirname(urlCheck.url.pathname)) || 'hls-remoto';
    return {
      folderUrl: normalizedUrl,
      items: [
        {
          title: folderName.replace(/[-_]+/g, ' '),
          folderName,
          manifestUrl: probed.resolvedUrl,
          mediaType: 'hls',
          durationSec: probed.durationSec,
          segmentsCount: probed.segmentsCount,
          segmentDurationSec: probed.segmentDurationSec,
          alreadyInCatalog: existingUrls.has(probed.resolvedUrl) || existingUrls.has(normalizedUrl),
        },
      ],
    };
  }

  const { text, finalUrl, contentType } = await fetchSafeExternalText(normalizedUrl, 8000);
  if (text.includes('#EXTM3U')) {
    const probed = await probeRemoteHlsManifest(finalUrl);
    const folderName = path.basename(path.dirname(new URL(finalUrl).pathname)) || 'hls-remoto';
    return {
      folderUrl: finalUrl,
      items: [
        {
          title: folderName.replace(/[-_]+/g, ' '),
          folderName,
          manifestUrl: probed.resolvedUrl,
          mediaType: 'hls',
          durationSec: probed.durationSec,
          segmentsCount: probed.segmentsCount,
          segmentDurationSec: probed.segmentDurationSec,
          alreadyInCatalog: existingUrls.has(probed.resolvedUrl) || existingUrls.has(finalUrl),
        },
      ],
    };
  }

  const baseForRelative = finalUrl.endsWith('/') ? finalUrl : `${finalUrl}/`;
  const directFiles: Array<{ url: string; name: string; title?: string; mediaType: 'hls' | 'file' }> = [];
  const subDirs: Array<{ url: string; name: string }> = [];

  const trimmed = text.trim();
  const looksJson = contentType.includes('application/json') || trimmed.startsWith('[') || trimmed.startsWith('{');
  if (looksJson) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      parsed = null;
    }
    const rawArr: unknown[] = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { items?: unknown[] }).items)
        ? (parsed as { items: unknown[] }).items
        : [];
    for (const entry of rawArr) {
      if (typeof entry === 'string') {
        try {
          const resolved = new URL(entry, baseForRelative).toString();
          if (!validateSafeExternalHttpUrl(resolved).ok) continue;
          const cleanName = path.basename(entry.replace(/\/+$/, '')) || entry;
          if (entry.endsWith('/')) subDirs.push({ url: resolved, name: cleanName });
          else if (isM3u8Url(resolved)) directFiles.push({ url: resolved, name: cleanName, mediaType: 'hls' });
          else if (/\.(mp4|mov|webm|m4v|ts)$/i.test(resolved.split(/[?#]/)[0])) {
            directFiles.push({ url: resolved, name: cleanName, mediaType: 'file' });
          }
        } catch { /* ignore */ }
      } else if (entry && typeof entry === 'object') {
        const obj = entry as { name?: unknown; title?: unknown; url?: unknown; manifestUrl?: unknown; type?: unknown };
        const rawRef = String(obj.manifestUrl || obj.url || obj.name || '').trim();
        if (!rawRef) continue;
        try {
          const resolved = new URL(rawRef, baseForRelative).toString();
          if (!validateSafeExternalHttpUrl(resolved).ok) continue;
          const label = String(obj.name || path.basename(rawRef.replace(/\/+$/, '')) || 'video');
          const title = typeof obj.title === 'string' ? obj.title : undefined;
          if (obj.type === 'directory' || rawRef.endsWith('/')) {
            subDirs.push({ url: resolved.endsWith('/') ? resolved : `${resolved}/`, name: label });
          } else if (isM3u8Url(resolved)) {
            directFiles.push({ url: resolved, name: label, title, mediaType: 'hls' });
          } else if (/\.(mp4|mov|webm|m4v|ts)$/i.test(resolved.split(/[?#]/)[0])) {
            directFiles.push({ url: resolved, name: label, title, mediaType: 'file' });
          }
        } catch { /* ignore */ }
      }
    }
  } else {
    const hrefMatches = text.matchAll(/href\s*=\s*["']([^"']+)["']/gi);
    const seen = new Set<string>();
    for (const m of hrefMatches) {
      const rawHref = (m[1] || '').trim();
      if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('?') || rawHref.startsWith('../') || rawHref === '..' || rawHref === './') {
        continue;
      }
      let resolved: string;
      try {
        resolved = new URL(rawHref, baseForRelative).toString();
      } catch {
        continue;
      }
      if (resolved === baseForRelative || resolved === finalUrl) continue;
      if (!validateSafeExternalHttpUrl(resolved).ok) continue;
      // Ignore parent links pointing strictly above baseForRelative pathname
      try {
        const basePath = new URL(baseForRelative).pathname;
        const relPath = new URL(resolved).pathname;
        if (!relPath.startsWith(basePath) && basePath.length > 1) continue;
      } catch { /* ignore */ }
      if (seen.has(resolved)) continue;
      seen.add(resolved);

      const cleanName = decodeURIComponent(path.basename(resolved.replace(/\/+$/, '')) || 'clip');
      if (rawHref.endsWith('/') || resolved.endsWith('/')) {
        subDirs.push({ url: resolved.endsWith('/') ? resolved : `${resolved}/`, name: cleanName });
      } else if (isM3u8Url(resolved)) {
        directFiles.push({ url: resolved, name: cleanName, mediaType: 'hls' });
      } else if (/\.(mp4|mov|webm|m4v|ts)$/i.test(resolved.split(/[?#]/)[0])) {
        directFiles.push({ url: resolved, name: cleanName, mediaType: 'file' });
      }
    }
  }

  const results: RemoteScanItem[] = [];

  for (const df of directFiles.slice(0, 25)) {
    if (df.mediaType === 'hls') {
      try {
        const probed = await probeRemoteHlsManifest(df.url);
        const cleanTitle = (df.title || df.name.replace(/\.m3u8$/i, '')).replace(/[-_]+/g, ' ');
        results.push({
          title: cleanTitle,
          folderName: df.name,
          manifestUrl: probed.resolvedUrl,
          mediaType: 'hls',
          durationSec: probed.durationSec,
          segmentsCount: probed.segmentsCount,
          segmentDurationSec: probed.segmentDurationSec,
          alreadyInCatalog: existingUrls.has(probed.resolvedUrl) || existingUrls.has(df.url),
        });
      } catch {
        // skip unplayable/master-empty m3u8
      }
    } else {
      const cleanTitle = (df.title || df.name.replace(/\.[^.]+$/, '')).replace(/[-_]+/g, ' ');
      results.push({
        title: cleanTitle,
        folderName: df.name,
        manifestUrl: df.url,
        mediaType: 'file',
        alreadyInCatalog: existingUrls.has(df.url),
      });
    }
  }

  const CANDIDATE_PLAYLISTS = ['index.m3u8', 'playlist.m3u8', 'master.m3u8'];
  const limitedSubDirs = subDirs.slice(0, 25);
  for (let i = 0; i < limitedSubDirs.length; i += 4) {
    const batch = limitedSubDirs.slice(i, i + 4);
    const settled = await Promise.all(
      batch.map(async (dir): Promise<RemoteScanItem | null> => {
        for (const candidate of CANDIDATE_PLAYLISTS) {
          const candidateUrl = new URL(candidate, dir.url).toString();
          try {
            const probed = await probeRemoteHlsManifest(candidateUrl);
            return {
              title: dir.name.replace(/[-_]+/g, ' '),
              folderName: dir.name,
              manifestUrl: probed.resolvedUrl,
              mediaType: 'hls',
              durationSec: probed.durationSec,
              segmentsCount: probed.segmentsCount,
              segmentDurationSec: probed.segmentDurationSec,
              alreadyInCatalog: existingUrls.has(probed.resolvedUrl) || existingUrls.has(candidateUrl),
            };
          } catch {
            // try next candidate filename
          }
        }
        return null;
      })
    );
    for (const item of settled) {
      if (item) results.push(item);
    }
  }

  return {
    folderUrl: finalUrl,
    items: results,
  };
}

export function renameAndUpdateAssetWithoutBreakingLinks(input: {
  assetId: string;
  title: string;
  slug: string;
  kind?: string;
  category: string;
  tags: string[];
  rating: ContentRating;
  durationSec?: number;
  resolution?: string;
  fps?: number;
  frameRateMode?: FrameRateMode;
  segmentDurationSec?: number;
}): LabWorkspaceState {
  const state = getWorkspaceState();
  const existing = state.sources.find((s) => s.id === input.assetId);
  if (!existing) throw new Error('Activo no encontrado.');

  const allowedKinds: MediaAsset['kind'][] = ['program', 'long_vod', 'ad', 'promo', 'bumper', 'slate'];
  if (input.kind && !allowedKinds.includes(input.kind as MediaAsset['kind'])) {
    throw new Error('Tipo de activo inválido.');
  }
  const nextKind = (input.kind as MediaAsset['kind'] | undefined) ?? existing.kind;

  const newSlug = assertSafeSlug(input.slug);
  const duplicateSlug = state.sources.find((s) => s.id !== input.assetId && s.slug === newSlug);
  if (duplicateSlug) {
    throw new Error(`El slug "${newSlug}" ya está asignado a otro archivo.`);
  }

  const oldSlug = assertSafeSlug(existing.slug);
  const now = new Date().toISOString();
  const nextTitle = input.title.trim() || existing.title;
  const nextDuration = input.durationSec ? Math.max(1, Math.round(input.durationSec)) : existing.durationSec;

  // Rename vod-lab/<oldSlug> folder atomically if slug changed
  if (oldSlug !== newSlug) {
    const oldFolder = resolveConfinedPath(VOD_LAB_DIR, oldSlug);
    const newFolder = resolveConfinedPath(VOD_LAB_DIR, newSlug);
    if (fs.existsSync(oldFolder) && !fs.existsSync(newFolder)) {
      fs.renameSync(oldFolder, newFolder);
    }
  }

  const renamedToVodHls = oldSlug !== newSlug && existing.mediaUrl === `/api/vod-hls/${oldSlug}/index.m3u8`;
  const updatedHlsPlaylistUrl =
    existing.hlsPlaylistUrl || (parseVodHlsManifest(newSlug) ? `/api/vod-hls/${newSlug}/index.m3u8` : undefined);
  const normalizedPlaylistUrl =
    oldSlug !== newSlug && updatedHlsPlaylistUrl === `/api/vod-hls/${oldSlug}/index.m3u8`
      ? `/api/vod-hls/${newSlug}/index.m3u8`
      : updatedHlsPlaylistUrl;

  const updatedAsset: MediaAsset = {
    ...existing,
    slug: newSlug,
    title: nextTitle,
    kind: nextKind,
    category: input.category.trim() || existing.category,
    tags: input.tags.map((t) => t.trim()).filter(Boolean),
    rating: input.rating,
    durationSec: nextDuration,
    resolution: input.resolution?.trim() || existing.resolution,
    fps: input.fps && Number.isFinite(input.fps) && input.fps > 0 ? input.fps : existing.fps,
    frameRateMode:
      input.frameRateMode === 'CFR' || input.frameRateMode === 'VFR'
        ? input.frameRateMode
        : existing.frameRateMode || 'CFR',
    segmentDurationSec:
      input.segmentDurationSec && Number.isFinite(input.segmentDurationSec) && input.segmentDurationSec > 0
        ? Math.round(input.segmentDurationSec)
        : existing.segmentDurationSec,
    fileName: existing.hlsPresegmentedBy === 'imported' ? `${newSlug}.m3u8` : `${newSlug}.mp4`,
    mediaUrl: renamedToVodHls ? `/api/vod-hls/${newSlug}/index.m3u8` : existing.mediaUrl,
    hlsPlaylistUrl: normalizedPlaylistUrl,
    filePath: renamedToVodHls
      ? `/vod-lab/${newSlug}/hls/index.m3u8`
      : existing.mediaUrl
        ? existing.mediaUrl
        : `/vod-lab/${newSlug}/master.mp4`,
    updatedAt: now,
  };

  const nextSources = state.sources.map((s) => (s.id === input.assetId ? updatedAsset : s));
  const nextDurations = { ...state.vodDurations, [input.assetId]: nextDuration };

  // Propagate title updates into programs, pods, creatives, and loop items without breaking IDs
  const nextPrograms = state.programs.map((p) =>
    recalculateProgram(
      {
        ...p,
        items: p.items.map((item) =>
          item.assetId === input.assetId && item.itemType === 'asset'
            ? { ...item, title: nextTitle, durationSec: item.segmentId ? item.durationSec : nextDuration }
            : item
        ),
      },
      state.metadataConfig.overflowPolicy,
      {
        assets: nextSources,
        pods: state.ad.pods,
        cues: state.cues,
        metadataConfig: state.metadataConfig,
      }
    )
  );

  const nextCreatives = state.ad.creatives.map((c) =>
    c.assetId === input.assetId ? { ...c, title: nextTitle, durationSec: nextDuration } : c
  );

  const nextPods = state.ad.pods.map((pod) =>
    recalculateAdPod(
      {
        ...pod,
        items: pod.items.map((pi) =>
          pi.assetId === input.assetId && !pi.autoFiller
            ? { ...pi, title: nextTitle, durationSec: nextDuration }
            : pi
        ),
      },
      nextSources
    )
  );
  const nextAvails = (state.avails ?? []).map((avail) => {
    const base = avail as unknown as AdPod;
    const recalculated = recalculateAdPod(
      {
        ...base,
        items: base.items.map((pi) =>
          pi.assetId === input.assetId && !pi.autoFiller
            ? { ...pi, title: nextTitle, durationSec: nextDuration }
            : pi
        ),
      },
      nextSources
    );
    return recalculated as unknown as AdAvailTemplate;
  });

  const nextLoop: LoopConfig = {
    ...state.loop,
    items: state.loop.items.map((li) =>
      li.assetId === input.assetId ? { ...li, title: nextTitle, durationSec: nextDuration } : li
    ),
  };

  writeJson(resolveConfinedPath(LAB_DIR, 'sources.json'), nextSources.map(stripTransientAssetFields));
  writeJson(resolveConfinedPath(LAB_DIR, 'vod-durations.json'), nextDurations);
  writeJson(resolveConfinedPath(LAB_DIR, 'programs.json'), nextPrograms);
  writeJson(resolveConfinedPath(LAB_AD_DIR, 'creatives.json'), nextCreatives);
  writeJson(resolveConfinedPath(LAB_AD_DIR, 'pods.json'), nextPods);
  writeJson(resolveConfinedPath(LAB_DIR, 'avails.json'), nextAvails);
  writeJson(resolveConfinedPath(LAB_DIR, 'loop.json'), nextLoop);

  syncVodSidecar(updatedAsset, state.cues[updatedAsset.id], state.vodMetaOverrides[updatedAsset.id]);

  vodLibraryCache = null;
  return recompileAndSaveSchedule();
}

export function normalizeAssetsToChannelProfile(assetIds?: string[]): LabWorkspaceState {
  const state = getWorkspaceState();
  const targetRes = state.metadataConfig.targetResolution || '1280x720';
  const targetFps = state.metadataConfig.targetFps || 30;
  const targetRateMode = state.metadataConfig.targetFrameRateMode || 'CFR';
  const targetSeg = state.metadataConfig.hlsSegmentDurationSec || 4;
  const idSet = assetIds && assetIds.length > 0 ? new Set(assetIds) : null;
  const now = new Date().toISOString();

  const nextSources = state.sources.map((asset) => {
    if (idSet && !idSet.has(asset.id)) return asset;
    const updated: MediaAsset = {
      ...asset,
      resolution: targetRes,
      fps: targetFps,
      frameRateMode: targetRateMode,
      segmentDurationSec: targetSeg,
      updatedAt: now,
    };
    syncVodSidecar(updated, state.cues[updated.id], state.vodMetaOverrides[updated.id]);
    return updated;
  });

  writeJson(resolveConfinedPath(LAB_DIR, 'sources.json'), nextSources.map(stripTransientAssetFields));
  triggerAssetPresegmentation(assetIds, true);
  return recompileAndSaveSchedule();
}

export function saveVodCues(
  assetId: string,
  segments: VirtualSegment[],
  nodes: CueNode[],
  hiddenRanges: HiddenRange[] = [],
  boundaries?: number[]
): LabWorkspaceState {
  const state = getWorkspaceState();
  const asset = state.sources.find((s) => s.id === assetId);
  if (!asset) throw new Error('Activo maestro no encontrado.');

  const previous = state.cues[assetId];
  const duration = Math.max(1, Number(asset.durationSec) || 1);

  // La partición por fronteras es la fuente de verdad cuando se envía.
  // Si no, se deriva de los segmentos clásicos SOLO cuando forman una
  // partición exacta; nunca se inventan fronteras sobre datos incoherentes.
  let nextBoundaries: number[] | undefined;
  let sourceSegments: VirtualSegment[] = Array.isArray(segments) ? segments : [];
  if (Array.isArray(boundaries) && boundaries.length >= 2) {
    nextBoundaries = normalizeBoundaries(boundaries, duration);
    // Las etiquetas y tipos vienen del editor cuando las envía; si no, se
    // reutilizan las del guardado anterior que caigan en el mismo tramo.
    const labelSource = sourceSegments.length > 0 ? sourceSegments : previous?.segments;
    sourceSegments = segmentsFromBoundaries(nextBoundaries, labelSource);
  } else {
    const derived = boundariesFromSegments(sourceSegments, duration);
    if (derived) {
      nextBoundaries = derived;
    } else if (previous?.boundaries?.length) {
      nextBoundaries = normalizeBoundaries(previous.boundaries, duration);
      sourceSegments = segmentsFromBoundaries(nextBoundaries, previous.segments);
    }
  }

  const sanitizedSegments = sourceSegments
    .map((s) => ({
      ...s,
      inSec: roundSec(Math.max(0, Math.min(asset.durationSec - 0.04, Number(s.inSec) || 0))),
      outSec: roundSec(Math.max(0.04, Math.min(asset.durationSec, Number(s.outSec) || 0))),
    }))
    .filter((s) => s.outSec - s.inSec >= 0.04)
    .sort((a, b) => a.inSec - b.inSec);

  // Un nodo anclado a una frontera toma su posición de la partición que se
  // acaba de guardar; si el ancla ya no existe, queda libre donde estaba.
  const resolvedNodes = nextBoundaries ? syncAnchoredNodes(nodes, nextBoundaries) : nodes;

  const sanitizedNodes = resolvedNodes
    .map((n) => {
      const fadeMs = normalizeFadeMs(n.fadeMs);
      const boundaryIndex =
        nextBoundaries &&
        Number.isInteger(n.boundaryIndex) &&
        (n.boundaryIndex as number) > 0 &&
        (n.boundaryIndex as number) < nextBoundaries.length - 1
          ? (n.boundaryIndex as number)
          : undefined;
      const { fadeMs: _fade, boundaryIndex: _anchor, ...rest } = n;
      // Un nodo con tanda es un Ad Break aunque el dato viejo no traiga tipo.
      const nodeType: CueNode['type'] = normalizeCueNodeType(n);
      return {
        ...rest,
        type: nodeType,
        ...(fadeMs > 0 ? { fadeMs } : {}),
        ...(boundaryIndex != null ? { boundaryIndex } : {}),
        atSec: roundSec(Math.max(0.04, Math.min(asset.durationSec - 0.04, Number(n.atSec) || 0))),
        durationSec: Math.max(5, Math.round(n.durationSec)),
      };
    })
    .sort((a, b) => a.atSec - b.atSec);

  const sanitizedHiddenRanges = hiddenRanges
    .map((h) => ({
      ...h,
      startSec: roundSec(Math.max(0, Math.min(asset.durationSec - 0.04, Number(h.startSec) || 0))),
      endSec: roundSec(Math.max(0.04, Math.min(asset.durationSec, Number(h.endSec) || 0))),
    }))
    .filter((h) => h.endSec - h.startSec >= 0.04)
    .sort((a, b) => a.startSec - b.startSec);

  const nextCues: VodCueMap = {
    ...state.cues,
    [assetId]: {
      assetId,
      segments: sanitizedSegments,
      nodes: sanitizedNodes,
      hiddenRanges: sanitizedHiddenRanges,
      ...(nextBoundaries ? { boundaries: nextBoundaries } : {}),
      ...(nextBoundaries
        ? {
            baked: nextBoundaries.filter(
              (value, index) =>
                index > 0 &&
                index < nextBoundaries!.length - 1 &&
                !isOnGrid(value, normalizeGrid(asset.segmentDurationSec))
            ),
          }
        : {}),
      updatedAt: new Date().toISOString(),
    },
  };

  writeJson(resolveConfinedPath(LAB_DIR, 'cues.json'), nextCues);
  syncVodSidecar(asset, nextCues[assetId], state.vodMetaOverrides[assetId]);
  // Sin vaciar la caché: los cortes nuevos generan claves nuevas y lo anterior
  // se poda solo. Vaciar aquí cortaba el aire mientras se editaba un clip.
  return recompileAndSaveSchedule();
}

export interface LibraryHealthAsset {
  assetId: string;
  title: string;
  status: string;
  durationSec: number;
  segmentDurationSec: number;
  hasPartition: boolean;
  boundaries: number[] | null;
  segmentCount: number;
  programUsages: number;
  issues: PartitionIssue[];
}

export interface LibraryHealthReport {
  generatedAt: string;
  grid: number;
  totals: {
    assets: number;
    withPartition: number;
    issues: number;
    errors: number;
    warnings: number;
    offGridBoundaries: number;
  };
  assets: LibraryHealthAsset[];
}

/**
 * Diagnóstico de toda la biblioteca: qué clips tienen capitulación, cuáles están
 * fuera de la rejilla y qué programas quedaron con recortes que contradicen a su
 * capítulo. Solo lectura.
 */
export function getLibraryHealth(): LibraryHealthReport {
  const state = getWorkspaceState();
  const grid = normalizeGrid(state.metadataConfig.hlsSegmentDurationSec);
  const usage = new Map<string, number>();
  const programTrims = new Map<string, string[]>();

  for (const program of state.programs) {
    for (const item of program.items ?? []) {
      if (!item.assetId) continue;
      usage.set(item.assetId, (usage.get(item.assetId) ?? 0) + 1);
      if (!item.segmentId) continue;
      const entry = state.cues[item.assetId];
      if (!entry) continue;
      // Con partición, los cortes se derivan del capítulo: no hay contradicción posible.
      if (entry.boundaries?.length) continue;
      const segment = entry.segments.find((s) => s.id === item.segmentId);
      if (!segment) continue;
      const mismatch =
        (item.inSec != null && Math.abs(item.inSec - segment.inSec) > 0.02) ||
        (item.outSec != null && Math.abs(item.outSec - segment.outSec) > 0.02);
      if (mismatch) {
        const list = programTrims.get(item.assetId) ?? [];
        list.push(
          `${program.title}: corta ${item.inSec ?? '?'}–${item.outSec ?? '?'}s pero el capítulo es ` +
            `${segment.inSec}–${segment.outSec}s`
        );
        programTrims.set(item.assetId, list);
      }
    }
  }

  const assets: LibraryHealthAsset[] = state.sources.map((asset) => {
    const entry = state.cues[asset.id];
    const issues = validateCueEntry(
      {
        id: asset.id,
        title: asset.title,
        durationSec: Number(asset.durationSec) || 0,
        segmentDurationSec: Number(asset.segmentDurationSec) || grid,
      },
      entry
    );
    for (const message of programTrims.get(asset.id) ?? []) {
      issues.push({ code: 'program_trim_mismatch', severity: 'warn', message });
    }
    const usages = usage.get(asset.id) ?? 0;
    // A un clip que no emite no le falta capitulación: no ensuciar el informe.
    const relevant = usages === 0 ? issues.filter((issue) => issue.code !== 'no_partition') : issues;
    const boundaries =
      entry?.boundaries?.length ? entry.boundaries : boundariesFromSegments(entry?.segments, asset.durationSec);
    return {
      assetId: asset.id,
      title: asset.title,
      status: asset.status ?? 'active',
      durationSec: Number(asset.durationSec) || 0,
      segmentDurationSec: Number(asset.segmentDurationSec) || grid,
      hasPartition: Boolean(boundaries),
      boundaries: boundaries ? boundaries.map((b) => Math.round(b * 1000) / 1000) : null,
      segmentCount: entry?.segments?.length ?? 0,
      programUsages: usages,
      issues: relevant,
    };
  });

  const allIssues = assets.flatMap((asset) => asset.issues);
  return {
    generatedAt: new Date().toISOString(),
    grid,
    totals: {
      assets: assets.length,
      withPartition: assets.filter((asset) => asset.hasPartition).length,
      issues: allIssues.length,
      errors: allIssues.filter((issue) => issue.severity === 'error').length,
      warnings: allIssues.filter((issue) => issue.severity === 'warn').length,
      offGridBoundaries: allIssues.filter(
        (issue) => issue.code === 'off_grid' && issue.severity !== 'info'
      ).length,
    },
    assets,
  };
}

/**
 * Drop per-appearance node overrides whose node no longer exists on the clip.
 * Runs at save time so lab/programs.json never accumulates orphan keys.
 */
function pruneProgramNodeStates(program: ProgramContainer, cues: VodCueMap): ProgramContainer {
  let changed = false;
  const items = (program.items ?? []).map((item) => {
    const hasAny =
      item.nodeStates ||
      item.nodePodOverrides ||
      item.nodeDurationOverrides ||
      item.nodeFadeOverrides;
    if (!hasAny) return item;
    const validIds = new Set(
      (item.assetId ? cues[item.assetId]?.nodes ?? [] : []).map((node) => node.id)
    );
    const nextStates: Record<string, boolean> = {};
    for (const [nodeId, enabled] of Object.entries(item.nodeStates ?? {})) {
      if (validIds.has(nodeId)) nextStates[nodeId] = enabled;
    }
    const nextPodOverrides: Record<string, string> = {};
    for (const [nodeId, podId] of Object.entries(item.nodePodOverrides ?? {})) {
      if (validIds.has(nodeId) && podId) nextPodOverrides[nodeId] = podId;
    }
    const nextDurationOverrides: Record<string, number> = {};
    for (const [nodeId, seconds] of Object.entries(item.nodeDurationOverrides ?? {})) {
      if (validIds.has(nodeId) && Number.isFinite(Number(seconds))) {
        nextDurationOverrides[nodeId] = Number(seconds);
      }
    }
    const nextFadeOverrides: Record<string, number> = {};
    for (const [nodeId, fadeMs] of Object.entries(item.nodeFadeOverrides ?? {})) {
      if (validIds.has(nodeId) && Number.isFinite(Number(fadeMs))) {
        nextFadeOverrides[nodeId] = Number(fadeMs);
      }
    }
    const unchanged =
      Object.keys(nextStates).length === Object.keys(item.nodeStates ?? {}).length &&
      Object.keys(nextPodOverrides).length === Object.keys(item.nodePodOverrides ?? {}).length &&
      Object.keys(nextDurationOverrides).length === Object.keys(item.nodeDurationOverrides ?? {}).length &&
      Object.keys(nextFadeOverrides).length === Object.keys(item.nodeFadeOverrides ?? {}).length;
    if (unchanged) return item;
    changed = true;
    const {
      nodeStates: _dropStates,
      nodePodOverrides: _dropPods,
      nodeDurationOverrides: _dropDurations,
      nodeFadeOverrides: _dropFades,
      ...rest
    } = item;
    return {
      ...rest,
      ...(Object.keys(nextStates).length > 0 ? { nodeStates: nextStates } : {}),
      ...(Object.keys(nextPodOverrides).length > 0 ? { nodePodOverrides: nextPodOverrides } : {}),
      ...(Object.keys(nextDurationOverrides).length > 0
        ? { nodeDurationOverrides: nextDurationOverrides }
        : {}),
      ...(Object.keys(nextFadeOverrides).length > 0 ? { nodeFadeOverrides: nextFadeOverrides } : {}),
    };
  });
  return changed ? { ...program, items } : program;
}

export function saveProgramContainer(programInput: ProgramContainer): LabWorkspaceState {
  const state = getWorkspaceState();
  const mins = Number(programInput.targetMinutes);
  if (!Number.isFinite(mins) || mins < 5 || mins > 720 || mins % 5 !== 0) {
    throw new Error('El contenedor debe ser múltiplo exacto de 5 minutos (mínimo 5m, máximo 720m).');
  }

  const prevProg = state.programs.find((p) => p.id === programInput.id);
  const prevTarget = prevProg?.targetMinutes ?? mins;

  programInput = reconcileProgramWithCues(
    programInput,
    state.cues,
    state.ad.pods,
    state.metadataConfig.autoFillerAssetId
  );
  programInput = pruneProgramNodeStates(programInput, state.cues);

  const missingPods = findMissingExplicitPods([programInput], state.ad.pods);
  if (missingPods.length > 0) {
    throw new Error(
      `No se puede guardar el programa: ${formatMissingExplicitPods(missingPods)}. ` +
        'Corrige o elimina el bloque de tanda antes de guardar.'
    );
  }

  const normalized = recalculateProgram(
    programInput,
    state.metadataConfig.overflowPolicy,
    {
      assets: state.sources,
      pods: state.ad.pods,
      cues: state.cues,
      metadataConfig: state.metadataConfig,
    }
  );
  const exists = state.programs.some((p) => p.id === normalized.id);
  const nextPrograms = exists
    ? state.programs.map((p) => (p.id === normalized.id ? normalized : p))
    : [normalized, ...state.programs];

  // Keep grid slot titles/metadata synced while preserving any manual trims below prevTarget
  const syncGridSlots = (slots: GridSlot[]): GridSlot[] => {
    const sorted = [...slots].sort((a, b) => a.startMin - b.startMin);
    return sorted.map((slot, idx) => {
      if (slot.programId !== normalized.id) return slot;
      const wasTrimmed = slot.durationMin > 0 && slot.durationMin < prevTarget;
      const desiredDur = wasTrimmed
        ? Math.min(slot.durationMin, normalized.targetMinutes)
        : normalized.targetMinutes;
      const nextNeighbor = sorted[idx + 1];
      const maxAllowedEnd =
        state.metadataConfig.preventOverlaps !== false && nextNeighbor && nextNeighbor.startMin > slot.startMin
          ? Math.min(1440, nextNeighbor.startMin)
          : 1440;
      const endMin = Math.min(maxAllowedEnd, slot.startMin + desiredDur);
      const durationMin = Math.max(1, endMin - slot.startMin);
      return {
        ...slot,
        programTitle: normalized.title,
        category: normalized.category,
        rating: normalized.rating,
        durationMin,
        endMin: slot.startMin + durationMin,
        endTime: formatMinClock(slot.startMin + durationMin),
      };
    });
  };

  const nextGrid = syncGridSlots(state.grid);
  writeJson(resolveConfinedPath(LAB_DIR, 'programs.json'), nextPrograms);
  writeJson(resolveConfinedPath(LAB_DIR, 'grid.json'), nextGrid);

  for (const [dateKey, dateGrid] of Object.entries(state.gridsByDate)) {
    const updatedDateGrid = syncGridSlots(dateGrid);
    writeJson(resolveConfinedPath(LAB_GRIDS_DIR, `${dateKey}.json`), {
      date: dateKey,
      updatedAt: new Date().toISOString(),
      grid: updatedDateGrid,
    });
  }

  return recompileAndSaveSchedule();
}

export function deleteProgramContainer(programId: string): LabWorkspaceState {
  const id = String(programId || '').trim();
  if (!id) throw new Error('Programa no encontrado.');
  const state = getWorkspaceState();
  const target = state.programs.find((p) => p.id === id);
  if (!target) throw new Error('Programa no encontrado.');

  // Un programa asignado a la parrilla (en emisión ahora o en cualquier fecha
  // futura) no se elimina hasta que el operador quite esos bloques: borrarlo
  // dejaría huecos sin contenido en la emisión. Los bloques que ya terminaron
  // (días pasados o bloques de hoy ya emitidos) no cuentan: si contaran, el
  // programa quedaría imposible de eliminar para siempre.
  const clock = getChannelClockParts(state.metadataConfig.channelTimezone);
  const usages = programGridUsages({
    programId: id,
    activeGridDate: state.activeGridDate,
    grid: state.grid,
    gridsByDate: state.gridsByDate,
    clock,
  });
  if (usages.length > 0) {
    const sample = usages.slice(0, 3).join(', ');
    throw new Error(
      `No se puede eliminar «${target.title}»: está asignado en la parrilla (${sample}). ` +
        'Quítalo de la parrilla primero.'
    );
  }

  const nextPrograms = state.programs.filter((p) => p.id !== id);
  writeJson(resolveConfinedPath(LAB_DIR, 'programs.json'), nextPrograms);

  // Limpiar de la parrilla activa los bloques ya terminados de este programa
  // para no dejar referencias huérfanas en pantalla.
  const activeDate = state.activeGridDate;
  const previousGrid = state.grid ?? [];
  const cleanedGrid = previousGrid.filter(
    (slot) => !(slot.programId === id && !slotStillPending(activeDate, slot, clock))
  );
  if (cleanedGrid.length !== previousGrid.length) {
    writeJson(resolveConfinedPath(LAB_DIR, 'grid.json'), cleanedGrid);
    writeJson(resolveConfinedPath(LAB_GRIDS_DIR, `${activeDate}.json`), {
      date: activeDate,
      updatedAt: new Date().toISOString(),
      grid: cleanedGrid,
    });
  }
  return recompileAndSaveSchedule();
}

export function saveAdAvail(availInput: AdAvailTemplate): LabWorkspaceState {
  const state = getWorkspaceState();
  const backupName = `ad-meta-${Date.now()}.json`;
  writeJson(resolveConfinedPath(AD_META_BACKUPS_DIR, backupName), {
    label: `Auto-backup previo a editar ventana avail ${availInput.name}`,
    createdAt: new Date().toISOString(),
    avails: state.avails,
    triggers: state.scteTriggers,
  });

  const normalized = recalculateAdPod(availInput, state.sources);
  const asAvail: AdAvailTemplate = {
    ...normalized,
    items: normalized.items.map((i) => ({
      id: i.id,
      role: i.role,
      assetId: i.assetId,
      creativeId: i.creativeId,
      title: i.title,
      durationSec: i.durationSec,
      inSec: i.inSec,
      autoFiller: i.autoFiller,
    })),
  };

  const exists = state.avails.some((p) => p.id === asAvail.id);
  let nextAvails = exists
    ? state.avails.map((p) => (p.id === asAvail.id ? asAvail : p))
    : [asAvail, ...state.avails];
  // La regla de duraciones reales también aplica al guardar/crear una tanda.
  nextAvails = reconcileAdAvailMediaDurations(nextAvails, state.sources, state.ad.creatives).avails;
  const effectiveAvail = nextAvails.find((p) => p.id === asAvail.id) ?? asAvail;

  const nextPodsForRecalc: AdPod[] = state.ad.pods.map((pod) =>
    pod.id === asAvail.id ? (effectiveAvail as AdPod) : pod
  );

  const nextPrograms = state.programs.map((prog) =>
    recalculateProgram(
      {
        ...prog,
        items: prog.items.map((item) =>
          item.itemType === 'ad_pod' && item.podId === effectiveAvail.id
            ? { ...item, title: effectiveAvail.name, durationSec: effectiveAvail.targetDurationSec }
            : item
        ),
      },
      state.metadataConfig.overflowPolicy,
      {
        assets: state.sources,
        pods: nextPodsForRecalc,
        cues: state.cues,
        metadataConfig: state.metadataConfig,
      }
    )
  );

  const nextLastDelivery: LastDeliveryState = {
    ...state.ad.lastDelivery,
    lastUpdatedAt: new Date().toISOString(),
    lastPodId: effectiveAvail.id,
    lastScteEventId: String(effectiveAvail.scte35.spliceEventId),
  };

  writeJson(resolveConfinedPath(LAB_DIR, 'avails.json'), nextAvails);
  writeJson(resolveConfinedPath(LAB_AD_DIR, 'pods.json'), nextAvails);
  writeJson(resolveConfinedPath(LAB_DIR, 'programs.json'), nextPrograms);
  writeJson(resolveConfinedPath(LAB_AD_DIR, 'last-delivery.json'), nextLastDelivery);
  return recompileAndSaveSchedule();
}

export function saveAdPod(podInput: AdPod): LabWorkspaceState {
  return saveAdAvail(podInput as AdAvailTemplate);
}

export function saveAdCampaignsAndTriggers(payload: {
  campaigns?: AdCampaign[];
  creatives?: AdCreative[];
  triggers?: ScteTriggerRule[];
}): LabWorkspaceState {
  const state = getWorkspaceState();
  const backupName = `ad-meta-${Date.now()}.json`;
  writeJson(resolveConfinedPath(AD_META_BACKUPS_DIR, backupName), {
    label: 'Respaldo de triggers SCTE-35 y metadatos ad',
    createdAt: new Date().toISOString(),
    campaigns: state.ad.campaigns,
    creatives: state.ad.creatives,
    avails: state.avails,
    triggers: state.scteTriggers,
  });

  if (payload.campaigns) writeJson(resolveConfinedPath(LAB_AD_DIR, 'campaigns.json'), payload.campaigns);
  if (payload.creatives) writeJson(resolveConfinedPath(LAB_AD_DIR, 'creatives.json'), payload.creatives);
  if (payload.triggers) {
    writeJson(resolveConfinedPath(LAB_DIR, 'scte-triggers.json'), payload.triggers);
    writeJson(resolveConfinedPath(LAB_AD_DIR, 'triggers.json'), payload.triggers);
  }
  return getWorkspaceState();
}

/**
 * El endpoint de decisión lo configura el operador (no es una URL de usuario):
 * puede ser loopback o LAN, así que no se aplica el bloqueo SSRF de medios.
 * Solo se exige HTTP(S) y una URL válida.
 */
function validateAdDecisionEndpoint(raw: string): { ok: true; url: URL } | { ok: false; reason: string } {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return { ok: false, reason: 'solo se admite http o https' };
    }
    return { ok: true, url };
  } catch {
    return { ok: false, reason: 'URL inválida' };
  }
}

export function saveAdConnectorConfig(payload: {
  adConnector?: Partial<ExternalAdConnectorConfig>;
  triggers?: ScteTriggerRule[];
}): LabWorkspaceState {
  const state = getWorkspaceState();
  const now = new Date().toISOString();

  if (payload.adConnector) {
    const merged: ExternalAdConnectorConfig = {
      ...state.adConnector,
      ...payload.adConnector,
      endpointUrl: String(payload.adConnector.endpointUrl ?? state.adConnector.endpointUrl ?? '').trim(),
      timeoutMs: Math.max(250, Math.min(10000, Number(payload.adConnector.timeoutMs ?? state.adConnector.timeoutMs) || 1500)),
      updatedAt: now,
    };

    if (merged.mode === 'external_api' && merged.endpointUrl) {
      const check = validateAdDecisionEndpoint(merged.endpointUrl);
      if (!check.ok) {
        throw new Error(`Endpoint externo rechazado: ${check.reason}`);
      }
    }
    writeJson(resolveConfinedPath(LAB_DIR, 'ad-connector.json'), merged);
  }

  if (payload.triggers) {
    writeJson(resolveConfinedPath(LAB_DIR, 'scte-triggers.json'), payload.triggers);
    writeJson(resolveConfinedPath(LAB_AD_DIR, 'triggers.json'), payload.triggers);
  }

  return recompileAndSaveSchedule();
}

export async function testExternalAdDecision(
  availId: string,
  overrideEndpointUrl?: string
): Promise<{ state: LabWorkspaceState; result: ExternalAdDecisionResult }> {
  const state = getWorkspaceState();
  const avail = state.avails.find((a) => a.id === availId) ?? state.avails[0];
  if (!avail) throw new Error('Ventana Avail no encontrada.');

  const now = new Date().toISOString();
  const sctePreview = [
    `#EXT-X-DATERANGE:ID="scte-${avail.scte35.spliceEventId}",START-DATE="${now}",PLANNED-DURATION=${avail.targetDurationSec}.0,SCTE35-OUT=0xFC3025000000000000FFFF000000000000,UPID="${avail.scte35.upid}"`,
    `#EXT-X-CUE-OUT:${avail.targetDurationSec}`,
    '#EXT-X-CUE-IN',
  ];

  const appendAsRun = (record: AsRunRecord, status: ExternalAdConnectorConfig['lastTestStatus'], msg: string) => {
    const nextAsRun = appendAsRunEntry(record);
    writeJson(resolveConfinedPath(LAB_AD_DIR, 'last-delivery.json'), {
      ...state.ad.lastDelivery,
      lastUpdatedAt: now,
      lastPodId: avail.id,
      lastScteEventId: String(avail.scte35.spliceEventId),
      asRunLog: nextAsRun,
    });
    writeJson(resolveConfinedPath(LAB_DIR, 'ad-connector.json'), {
      ...state.adConnector,
      lastTestedAt: now,
      lastTestStatus: status,
      lastTestMessage: msg,
      updatedAt: now,
    });
  };

  const targetEndpoint = (overrideEndpointUrl ?? state.adConnector.endpointUrl ?? '').trim();
  if (state.adConnector.mode === 'ssai_passthrough' && !overrideEndpointUrl) {
    const msg = `Señalización SSAI Passthrough OK (${avail.scte35.upid} · ${avail.targetDurationSec}s).`;
    appendAsRun(
      {
        id: `ar-${Date.now()}`,
        timestamp: now,
        eventType: 'SCTE35_CUE_OUT',
        title: `${avail.name} (SSAI Passthrough Local)`,
        podId: avail.id,
        scteEventId: String(avail.scte35.spliceEventId),
        durationSec: avail.targetDurationSec,
        status: 'AIRED',
      },
      'OK',
      msg
    );
    return {
      state: getWorkspaceState(),
      result: {
        ok: true,
        latencyMs: 2,
        usedFallback: false,
        availId: avail.id,
        requestedDurationSec: avail.targetDurationSec,
        returnedDurationSec: avail.targetDurationSec,
        message: msg,
        spots: avail.items.map((i) => ({
          spotId: i.id,
          title: i.title,
          mediaUrl: i.assetId,
          durationSec: i.durationSec,
          creativeUpid: avail.scte35.upid,
        })),
        scte35Preview: sctePreview,
      },
    };
  }

  if (!targetEndpoint) {
    const msg = 'No hay Endpoint URL configurado; se activó respaldo local Slate.';
    appendAsRun(
      {
        id: `ar-${Date.now()}`,
        timestamp: now,
        eventType: 'EXTERNAL_AD_FALLBACK',
        title: `${avail.name} (Sin Endpoint -> Fallback Slate)`,
        podId: avail.id,
        scteEventId: String(avail.scte35.spliceEventId),
        durationSec: avail.targetDurationSec,
        status: 'FALLBACK',
      },
      'UNCONFIGURED',
      msg
    );
    return {
      state: getWorkspaceState(),
      result: {
        ok: false,
        latencyMs: 1,
        usedFallback: true,
        availId: avail.id,
        requestedDurationSec: avail.targetDurationSec,
        returnedDurationSec: avail.targetDurationSec,
        message: msg,
        spots: [],
        scte35Preview: sctePreview,
      },
    };
  }

  const urlCheck = validateAdDecisionEndpoint(targetEndpoint);
  if (!urlCheck.ok) {
    throw new Error(`Endpoint externo rechazado: ${urlCheck.reason}`);
  }

  const startedAt = Date.now();
  const timeoutMs = Math.max(250, Math.min(10000, state.adConnector.timeoutMs || 1500));
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (state.adConnector.apiKeyHeader?.trim()) {
      headers['Authorization'] = state.adConnector.apiKeyHeader.trim();
    }
    const resp = await fetch(urlCheck.url.toString(), {
      method: 'POST',
      headers,
      body: JSON.stringify({
        channelSlug: state.metadataConfig.channelSlug,
        availId: avail.id,
        availName: avail.name,
        scteEventId: String(avail.scte35.spliceEventId),
        durationSec: avail.targetDurationSec,
        rating: state.metadataConfig.defaultRating,
        category: 'General',
        scheduledAt: now,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = Date.now() - startedAt;
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    const data = (await resp.json()) as { spots?: ExternalAdSpotResponse[] };
    const acceptedSpots: ExternalAdSpotResponse[] = [];
    let sumSec = 0;
    for (const s of Array.isArray(data.spots) ? data.spots : []) {
      const dur = Math.max(1, Math.round(Number(s.durationSec) || 0));
      if (sumSec + dur > avail.targetDurationSec) continue;
      const isVast = s.kind === 'vast';
      const safeTag = isVast && s.vastTagUrl ? validateSafeExternalHttpUrl(s.vastTagUrl) : { ok: false as const };
      const safeMedia = !isVast && s.mediaUrl ? validateSafeExternalHttpUrl(s.mediaUrl) : { ok: false as const };
      if (isVast && !safeTag.ok) continue;
      if (!isVast && !safeMedia.ok) continue;
      acceptedSpots.push({
        spotId: String(s.spotId || `ext-${acceptedSpots.length + 1}`),
        title: String(s.title || 'Spot Externo'),
        mediaUrl: safeMedia.ok ? safeMedia.url.toString() : '',
        durationSec: dur,
        creativeUpid: s.creativeUpid ? String(s.creativeUpid) : undefined,
        kind: isVast ? 'vast' : 'hosted',
        vastTagUrl: safeTag.ok ? safeTag.url.toString() : undefined,
      });
      sumSec += dur;
    }

    if (acceptedSpots.length === 0) {
      const msg = `Ad Server respondió en ${latencyMs}ms sin spots válidos para ${avail.targetDurationSec}s; aplicado respaldo local.`;
      appendAsRun(
        {
          id: `ar-${Date.now()}`,
          timestamp: now,
          eventType: 'EXTERNAL_AD_FALLBACK',
          title: `${avail.name} (Sin spots -> Fallback local)`,
          podId: avail.id,
          scteEventId: String(avail.scte35.spliceEventId),
          durationSec: avail.targetDurationSec,
          status: 'FALLBACK',
        },
        'FALLBACK',
        msg
      );
      return {
        state: getWorkspaceState(),
        result: {
          ok: true,
          latencyMs,
          usedFallback: true,
          availId: avail.id,
          requestedDurationSec: avail.targetDurationSec,
          returnedDurationSec: 0,
          message: msg,
          spots: [],
          scte35Preview: sctePreview,
        },
      };
    }

    const msg = `Recibidos ${acceptedSpots.length} spot(s) (${sumSec}s / ${avail.targetDurationSec}s) en ${latencyMs}ms.`;
    appendAsRun(
      {
        id: `ar-${Date.now()}`,
        timestamp: now,
        eventType: 'EXTERNAL_AD_SERVED',
        title: `${avail.name} · ${acceptedSpots.map((s) => s.title).join(', ')}`,
        podId: avail.id,
        scteEventId: String(avail.scte35.spliceEventId),
        durationSec: sumSec,
        status: 'AIRED',
      },
      'OK',
      msg
    );
    return {
      state: getWorkspaceState(),
      result: {
        ok: true,
        latencyMs,
        usedFallback: false,
        availId: avail.id,
        requestedDurationSec: avail.targetDurationSec,
        returnedDurationSec: sumSec,
        message: msg,
        spots: acceptedSpots,
        scte35Preview: sctePreview,
      },
    };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    const msg = `Fallback local tras error/timeout (${(err as Error).message}) en ${latencyMs}ms.`;
    appendAsRun(
      {
        id: `ar-${Date.now()}`,
        timestamp: now,
        eventType: 'EXTERNAL_AD_FALLBACK',
        title: `${avail.name} (Fallback: ${(err as Error).message})`,
        podId: avail.id,
        scteEventId: String(avail.scte35.spliceEventId),
        durationSec: avail.targetDurationSec,
        status: 'FALLBACK',
      },
      'FALLBACK',
      msg
    );
    return {
      state: getWorkspaceState(),
      result: {
        ok: false,
        latencyMs,
        usedFallback: true,
        availId: avail.id,
        requestedDurationSec: avail.targetDurationSec,
        returnedDurationSec: 0,
        message: msg,
        spots: [],
        scte35Preview: sctePreview,
      },
    };
  }
}

export function buildExternalAdBundle(stateArg?: LabWorkspaceState): Record<string, unknown> {
  // El guardado pasa el estado ya calculado: leerlo del disco otra vez
  // devolvería la tanda anterior justo cuando se acaba de crear una nueva.
  const state = stateArg ?? getWorkspaceState();
  return {
    schemaVersion: '1.0',
    exportedAt: new Date().toISOString(),
    sourceSystem: 'PUIG Playout Lab',
    channel: {
      channelName: state.metadataConfig.channelName,
      channelSlug: state.metadataConfig.channelSlug,
      timezone: state.metadataConfig.channelTimezone,
    },
    avails: state.avails,
    scteTriggers: state.scteTriggers,
    adConnector: state.adConnector,
    campaigns: state.ad.campaigns,
    creatives: state.ad.creatives,
    cursors: state.ad.cursors,
    sources: state.sources.map((s) => ({
      id: s.id,
      title: s.title,
      mediaUrl: s.mediaUrl,
      externalMediaUrl: s.externalMediaUrl,
      hlsPlaylistUrl: s.hlsPlaylistUrl,
      durationSec: s.durationSec,
    })),
    connectorContract: {
      method: 'POST',
      path: '/ad-decision',
      timeoutMs: state.adConnector.timeoutMs || 1500,
    },
  };
}

export function simulateAdRotationServe(podId: string): LabWorkspaceState {
  const state = getWorkspaceState();
  const avail = state.avails.find((p) => p.id === podId) ?? state.avails[0];
  if (!avail) throw new Error('Ventana Avail no encontrada.');

  const now = new Date().toISOString();
  const newAsRun: AsRunRecord = {
    id: `ar-${Date.now()}`,
    timestamp: now,
    eventType: avail.scte35.enabled ? 'SCTE35_CUE_OUT' : 'AD_AVAIL',
    title: `${avail.name} · Continuidad/SCTE-35`,
    podId: avail.id,
    scteEventId: avail.scte35.enabled ? String(avail.scte35.spliceEventId) : undefined,
    durationSec: avail.targetDurationSec,
    status: 'AIRED',
  };

  const nextAsRun = appendAsRunEntry(newAsRun);
  writeJson(resolveConfinedPath(LAB_AD_DIR, 'last-delivery.json'), {
    ...state.ad.lastDelivery,
    lastUpdatedAt: now,
    lastPodId: avail.id,
    lastScteEventId: String(avail.scte35.spliceEventId),
    asRunLog: nextAsRun,
  });
  return getWorkspaceState();
}

/* ==========================================================================
   CALENDARIO DE PROGRAMACIÓN
   El calendario es la capa de reglas (programas con episodios + horarios
   semanales + excepciones). Al guardar, el servidor expande las reglas en una
   ventana de días y escribe la parrilla diaria (`lab/grids/<fecha>.json`) con
   bloques que apuntan a un ProgramContainer concreto por episodio. Así la
   parrilla diaria, el compilador y el player no necesitan saber de episodios:
   reciben la misma estructura de siempre.
   ========================================================================== */

const CAL_PROGRAM_PREFIX = 'prog-cal-';
/** Días de parrilla que se materializan por adelantado (hoy incluido). */
const CALENDAR_HORIZON_DAYS = 14;
let calendarMaterializing = false;

function isCalendarGeneratedProgramId(id: string): boolean {
  return String(id || '').startsWith(CAL_PROGRAM_PREFIX);
}

function calendarAutoMaterializeDue(calendar: CalendarStore, todayIso: string): boolean {
  const hasProgrammable =
    calendar.rules.length > 0 || calendar.exceptions.some((e) => e.type === 'special');
  if (!hasProgrammable) return false;
  const through = calendar.materializedThrough;
  if (!through || !isValidCalendarISO(through)) return true;
  // Regenerar cuando queden menos de 3 días de parrilla materializada.
  return calDiffDays(todayIso, through) < 3;
}

function calendarGeneratedProgramId(
  calProgramId: string,
  episodeId: string,
  targetMinutes: number
): string {
  const clean = (v: string) =>
    String(v)
      .replace(/[^a-z0-9]+/gi, '-')
      .toLowerCase()
      .replace(/^-+|-+$/g, '')
      .slice(0, 32);
  return `${CAL_PROGRAM_PREFIX}${clean(calProgramId)}-${clean(episodeId)}-${targetMinutes}m`;
}

function buildCalendarEpisodeItem(
  episode: CalendarEpisode,
  sources: MediaAsset[],
  cues: VodCueMap
): ProgramSlotItem | null {
  const src = episode.source;
  if (src.kind === 'asset') {
    const asset = sources.find((a) => a.id === src.assetId);
    if (!asset) return null;
    const inSec = Math.max(0, Number(src.inSec) || 0);
    const assetDur = Number(asset.durationSec) || 0;
    const outRaw = src.outSec != null && src.outSec > inSec ? src.outSec : assetDur;
    const outSec = Math.max(inSec, outRaw);
    const durationSec = Math.round((outSec - inSec) * 1000) / 1000;
    if (durationSec < 0.04) return null;
    return {
      id: `cal-item-${episode.id}`,
      itemType: 'asset',
      assetId: asset.id,
      title: (episode.title || asset.title || 'Clip').slice(0, 120),
      durationSec,
      inSec: Math.round(inSec * 1000) / 1000,
      outSec: Math.round(outSec * 1000) / 1000,
    };
  }
  if (src.kind === 'segment') {
    const entry = cues[src.assetId];
    const seg = entry?.segments?.find((s) => s.id === src.segmentId);
    if (!seg) return null;
    const inSec = Math.round(Math.max(0, seg.inSec) * 1000) / 1000;
    const outSec = Math.round(Math.max(inSec, seg.outSec) * 1000) / 1000;
    const durationSec = Math.round((outSec - inSec) * 1000) / 1000;
    if (durationSec < 0.04) return null;
    const asset = sources.find((a) => a.id === src.assetId);
    return {
      id: `cal-item-${episode.id}`,
      itemType: 'virtual_segment',
      assetId: src.assetId,
      segmentId: seg.id,
      title: (episode.title || seg.label || asset?.title || 'Segmento').slice(0, 120),
      durationSec,
      inSec,
      outSec,
    };
  }
  return null;
}

function calendarEpisodeRating(
  episode: CalendarEpisode,
  sources: MediaAsset[],
  metadataConfig: MetadataConfig
): ContentRating {
  const src = episode.source;
  const assetId = src.kind === 'program' ? undefined : src.assetId;
  const asset = assetId ? sources.find((a) => a.id === assetId) : undefined;
  return asset?.rating ?? metadataConfig.defaultRating;
}

/**
 * Construye el ProgramContainer de un episodio basado en clip/segmento. El
 * objetivo en minutos cubre el contenido + nodos/tandas del clip y, si el
 * horario es más largo, el relleno de continuidad hasta llenar el bloque.
 */
function buildCalendarEpisodeProgram(params: {
  calProgram: CalendarProgram;
  episode: CalendarEpisode;
  durationMin: number;
  sources: MediaAsset[];
  cues: VodCueMap;
  pods: AdPod[];
  metadataConfig: MetadataConfig;
  ctx: ProgramRecalcContext;
}): { program: ProgramContainer; targetMinutes: number } | null {
  const { calProgram, episode, durationMin, sources, cues, pods, metadataConfig, ctx } =
    params;
  if (episode.source.kind === 'program') return null;
  const item = buildCalendarEpisodeItem(episode, sources, cues);
  if (!item) return null;
  const rating = calendarEpisodeRating(episode, sources, metadataConfig);
  const makeDraft = (minutes: number, id: string, title: string): ProgramContainer => ({
    id,
    title,
    category: calProgram.category || 'Sin categoría',
    rating,
    targetMinutes: minutes,
    targetSec: minutes * 60,
    items: [item],
    contentDurationSec: 0,
    fillerDurationSec: 0,
    overflowSec: 0,
    resolutionMode: 'exact',
    updatedAt: new Date().toISOString(),
  });
  // Total real (contenido + nodos/tandas del clip) para dimensionar el bloque.
  const probe = reconcileProgramWithCues(
    makeDraft(5, 'tmp', calProgram.title),
    cues,
    pods,
    metadataConfig.autoFillerAssetId
  );
  const expanded = expandProgram(probe, { assets: sources, pods, cues, metadataConfig });
  const minTarget = Math.min(720, Math.max(5, Math.ceil(expanded.totalSec / 300) * 5));
  const requested =
    Number.isFinite(durationMin) && durationMin > 0
      ? Math.max(5, Math.round(durationMin / 5) * 5)
      : 5;
  const targetMinutes = Math.min(720, Math.max(minTarget, requested));
  const id = calendarGeneratedProgramId(calProgram.id, episode.id, targetMinutes);
  const label = calEpisodeLabel(episode);
  const title = (label ? `${calProgram.title} · ${label}` : calProgram.title).slice(0, 120);
  const draft = makeDraft(targetMinutes, id, title);
  const reconciled = reconcileProgramWithCues(
    draft,
    cues,
    pods,
    metadataConfig.autoFillerAssetId
  );
  const program = recalculateProgram(
    reconciled,
    metadataConfig.overflowPolicy,
    ctx
  );
  return { program, targetMinutes };
}

/** Programa de relleno de continuidad para emisiones sin episodio disponible. */
function buildCalendarFillerProgram(
  minutes: number,
  category: string,
  metadataConfig: MetadataConfig,
  ctx: ProgramRecalcContext
): ProgramContainer {
  const targetMinutes = Math.min(720, Math.max(5, Math.round(minutes / 5) * 5 || 5));
  const id = `${CAL_PROGRAM_PREFIX}fill-${targetMinutes}m`;
  const draft: ProgramContainer = {
    id,
    title: `Relleno de continuidad (${targetMinutes} min)`,
    category: category || 'Institucional',
    rating: metadataConfig.defaultRating,
    targetMinutes,
    targetSec: targetMinutes * 60,
    items: [],
    contentDurationSec: 0,
    fillerDurationSec: 0,
    overflowSec: 0,
    resolutionMode: 'exact',
    updatedAt: new Date().toISOString(),
  };
  return recalculateProgram(draft, metadataConfig.overflowPolicy, ctx);
}

function readGridSlotsFileForCalendar(dateIso: string): GridSlot[] | null {
  const fullPath = resolveConfinedPath(LAB_GRIDS_DIR, `${dateIso}.json`);
  if (!fs.existsSync(fullPath)) return null;
  const parsed = readJson<GridSlot[] | { grid?: GridSlot[] }>(fullPath, []);
  return Array.isArray(parsed) ? parsed : Array.isArray(parsed?.grid) ? parsed.grid : [];
}

function writeGridSlotsFileForCalendar(dateIso: string, slots: GridSlot[]): void {
  writeJson(resolveConfinedPath(LAB_GRIDS_DIR, `${dateIso}.json`), {
    date: dateIso,
    updatedAt: new Date().toISOString(),
    grid: slots,
  });
}

/**
 * Materializa el calendario en la parrilla diaria de [hoy, hoy+13].
 * - Genera/actualiza los ProgramContainer de episodios (prefijo prog-cal-).
 * - Escribe lab/grids/<fecha>.json solo cuando el contenido cambia, con
 *   respaldo previo de la parrilla reemplazada en lab/grid-backups/.
 * - Limpia fechas que el calendario gestionaba y ya no tienen emisiones.
 * - Poda los ProgramContainer generados que ya no usa ninguna parrilla.
 */
function materializeCalendarGrids(params: {
  calendar: CalendarStore;
  sources: MediaAsset[];
  cues: VodCueMap;
  programs: ProgramContainer[];
  pods: AdPod[];
  metadataConfig: MetadataConfig;
  todayIso: string;
}): { calendar: CalendarStore; programs: ProgramContainer[]; todayChanged: boolean; todaySlotCount: number } {
  const { calendar: calInput, sources, cues, programs, pods, metadataConfig, todayIso } = params;
  const horizonEnd = calAddDays(todayIso, CALENDAR_HORIZON_DAYS - 1);
  const ctx: ProgramRecalcContext = { assets: sources, pods, cues, metadataConfig };
  const programMap = new Map(programs.map((p) => [p.id, p]));
  const fillerCache = new Map<string, ProgramContainer>();
  const episodeCache = new Map<string, { program: ProgramContainer; targetMinutes: number } | null>();
  const prevManaged = new Set(calInput.managedDates || []);

  const expansion = expandCalendar(calInput, todayIso, horizonEnd);

  const resolveEpisodeContainer = (
    calProg: CalendarProgram,
    ep: CalendarEpisode,
    durationMin: number
  ): { program: ProgramContainer; targetMinutes: number } | null => {
    if (ep.source.kind === 'program') {
      const existing = programMap.get(ep.source.programId);
      if (!existing) return null;
      const requested = Math.min(720, Math.max(5, Math.round(durationMin / 5) * 5));
      if (requested <= existing.targetMinutes) {
        return { program: existing, targetMinutes: existing.targetMinutes };
      }
      // El horario es más largo que el contenedor original: se deriva una
      // versión extendida con el mismo contenido (incluidas sus tandas) y
      // relleno hasta llenar el bloque pedido.
      const key = `${calProg.id}|${ep.id}|${durationMin}`;
      if (episodeCache.has(key)) return episodeCache.get(key) ?? null;
      const id = calendarGeneratedProgramId(calProg.id, ep.id, requested);
      const manualItems = existing.items
        .filter((i) => !i.autoGenerated)
        .map((i) => ({ ...i }));
      const draftExt: ProgramContainer = {
        ...existing,
        id,
        targetMinutes: requested,
        targetSec: requested * 60,
        items: manualItems,
        updatedAt: new Date().toISOString(),
      };
      const reconciledExt = reconcileProgramWithCues(
        draftExt,
        cues,
        pods,
        metadataConfig.autoFillerAssetId
      );
      const programExt = recalculateProgram(
        reconciledExt,
        metadataConfig.overflowPolicy,
        ctx
      );
      programMap.set(programExt.id, programExt);
      const result = { program: programExt, targetMinutes: requested };
      episodeCache.set(key, result);
      return result;
    }
    const key = `${calProg.id}|${ep.id}|${durationMin}`;
    if (episodeCache.has(key)) return episodeCache.get(key) ?? null;
    const built = buildCalendarEpisodeProgram({
      calProgram: calProg,
      episode: ep,
      durationMin,
      sources,
      cues,
      pods,
      metadataConfig,
      ctx,
    });
    if (built) programMap.set(built.program.id, built.program);
    episodeCache.set(key, built);
    return built;
  };

  const getFiller = (minutes: number, category: string): ProgramContainer => {
    const key = `${minutes}|${category}`;
    const cached = fillerCache.get(key);
    if (cached) return cached;
    const built = buildCalendarFillerProgram(minutes, category, metadataConfig, ctx);
    fillerCache.set(key, built);
    programMap.set(built.id, built);
    return built;
  };

  // Materialización anticipada: todo episodio basado en clip/segmento tiene su
  // ProgramContainer listo desde que se guarda el calendario, aunque todavía no
  // tenga horario. Así el programa aparece también en «Programa y SCTE-35» y
  // en cualquier selector de contenedores, sin esperar a que se programe.
  const keepGeneratedIds = new Set<string>();
  for (const calProg of calInput.programs) {
    for (const ep of calProg.episodes) {
      if (ep.source.kind === 'program') continue;
      const built = resolveEpisodeContainer(calProg, ep, 5);
      if (built) keepGeneratedIds.add(built.program.id);
    }
  }

  const slotsByDate: Record<string, GridSlot[]> = {};
  const managedDates: string[] = [];

  for (const date of expansion.dates) {
    const list: GridSlot[] = [];
    for (const airing of expansion.byDate[date] || []) {
      if (airing.skipped) continue;
      const calProg = airing.program;
      if (!calProg) continue;
      const requestedDur = airing.durationMin;
      if (requestedDur <= 0) continue;
      const ep = airing.episode;
      let programRef: ProgramContainer | null = null;
      let filledWithoutEpisode = false;
      let episodeText = '';
      if (ep) {
        const resolved = resolveEpisodeContainer(calProg, ep, requestedDur);
        if (resolved) {
          programRef = resolved.program;
          episodeText = calEpisodeLabel(ep) || 'Episodio';
        }
      }
      if (!programRef) {
        const fillMin = Math.min(720, Math.max(5, Math.round(requestedDur / 5) * 5));
        programRef = getFiller(fillMin, calProg.category);
        filledWithoutEpisode = true;
        episodeText = ep ? calEpisodeLabel(ep) || 'Episodio' : 'Sin episodio';
      }
      const startMin = airing.startMin;
      const durationMin = Math.max(
        1,
        Math.min(requestedDur, programRef.targetMinutes, 1440 - startMin)
      );
      if (durationMin <= 0) continue;
      const endMin = startMin + durationMin;
      const noteParts: string[] = [];
      if (filledWithoutEpisode) noteParts.push(`${episodeText} · relleno`);
      else noteParts.push(episodeText);
      if (airing.kind === 'special' && airing.note) noteParts.push(airing.note);
      list.push({
        id: `cal-${date}-${airing.ruleId || airing.exceptionId || 'x'}-${startMin}`,
        startTime: calFmtTimePad(startMin),
        endTime: calFmtTimePad(endMin),
        startMin,
        endMin,
        durationMin,
        programId: programRef.id,
        programTitle: programRef.title,
        category: programRef.category,
        rating: programRef.rating,
        notes: noteParts.join(' · ') || undefined,
        calendar: {
          programId: calProg.id,
          episodeId: ep ? ep.id : null,
          episodeLabel: episodeText,
          ruleId: airing.ruleId,
          exceptionId: airing.exceptionId,
          kind: airing.kind === 'rule' ? 'rule' : 'special',
          ...(filledWithoutEpisode ? { filledWithoutEpisode: true } : {}),
        },
      });
    }
    list.sort((a, b) => a.startMin - b.startMin);
    if (list.length > 0) {
      slotsByDate[date] = list;
      managedDates.push(date);
    }
  }

  // Fechas que el calendario gestionaba y ya no tienen emisiones en la ventana.
  for (const date of prevManaged) {
    if (date < todayIso) continue;
    if (!(date in slotsByDate)) slotsByDate[date] = [];
  }

  let todayChanged = false;
  let todaySlotCount = 0;
  const backupStamp = Date.now();
  const backupEntries: Array<{ date: string; slots: GridSlot[] }> = [];
  const touchDates = Object.keys(slotsByDate).sort();
  for (const date of touchDates) {
    const calendarSlots = slotsByDate[date];
    const prev = readGridSlotsFileForCalendar(date);
    // Conservar los bloques añadidos directamente en la parrilla diaria (sin
    // vínculo `calendar`): el calendario solo reemplaza sus propios bloques,
    // nunca lo que el usuario programó a mano en STUDIO → Programación. Si un
    // bloque legado coincide con uno recién importado (misma hora, duración y
    // contenedor), se deja el del calendario para no duplicarlo.
    const preserved: GridSlot[] = [];
    if (prev && prev.length > 0) {
      const covered = new Set(
        calendarSlots.map((s) => `${s.startMin}|${s.endMin}|${s.programId}`)
      );
      for (const p of prev) {
        if (p.calendar) continue;
        if (covered.has(`${p.startMin}|${p.endMin}|${p.programId}`)) continue;
        preserved.push(p);
      }
    }
    const slots =
      preserved.length > 0
        ? [...calendarSlots, ...preserved].sort(
            (a, b) => a.startMin - b.startMin || a.endMin - b.endMin
          )
        : calendarSlots;
    if (date === todayIso) todaySlotCount = slots.length;
    const prevJson = JSON.stringify(prev ?? []);
    const nextJson = JSON.stringify(slots);
    if (prev === null && slots.length === 0) continue;
    if (prev !== null && prevJson === nextJson) {
      if (date === todayIso) {
        // Sin cambio de contenido: hoy ya está bien en disco.
        todayChanged = false;
      }
      continue;
    }
    if (prev !== null && prev.length > 0) {
      backupEntries.push({ date, slots: prev });
    }
    writeGridSlotsFileForCalendar(date, slots);
    if (date === todayIso) todayChanged = true;
  }

  // Un solo respaldo por guardado con las parrillas reemplazadas. Se guarda
  // también una ficha individual por fecha (restaurable desde Respaldos) solo
  // para la fecha de hoy, que es la que puede estar al aire.
  if (backupEntries.length > 0) {
    const todayEntry = backupEntries.find((b) => b.date === todayIso);
    if (todayEntry) {
      writeJson(
        resolveConfinedPath(
          GRID_BACKUPS_DIR,
          `grid-calendar-${todayIso}-${backupStamp}.json`
        ),
        {
          label: `Calendario · parrilla de hoy ${todayIso}`,
          date: todayIso,
          createdAt: new Date().toISOString(),
          grid: todayEntry.slots,
        }
      );
    }
    writeJson(
      resolveConfinedPath(GRID_BACKUPS_DIR, `calendar-${backupStamp}.json`),
      {
        label: `Calendario · ${backupEntries.length} fecha(s) reemplazadas`,
        createdAt: new Date().toISOString(),
        dates: backupEntries,
      }
    );
  }

  // Programas generados: conservar solo los referenciados por alguna parrilla.
  const referenced = new Set<string>();
  try {
    ensureDir(LAB_GRIDS_DIR);
    for (const fileName of fs.readdirSync(LAB_GRIDS_DIR)) {
      if (!fileName.endsWith('.json')) continue;
      const dateKey = fileName.slice(0, -5);
      if (!DATE_ISO_REGEX.test(dateKey)) continue;
      const slots = readGridSlotsFileForCalendar(dateKey) || [];
      for (const slot of slots) referenced.add(slot.programId);
    }
  } catch {
    // si no se puede escanear, conservar todo (no romper referencias)
    for (const p of programMap.values()) referenced.add(p.id);
  }
  const keptGenerated: ProgramContainer[] = [];
  for (const p of programMap.values()) {
    if (!isCalendarGeneratedProgramId(p.id)) continue;
    if (referenced.has(p.id) || keepGeneratedIds.has(p.id)) keptGenerated.push(p);
  }
  keptGenerated.sort((a, b) => a.id.localeCompare(b.id));
  const nextPrograms = [
    ...programs.filter((p) => !isCalendarGeneratedProgramId(p.id)),
    ...keptGenerated,
  ];
  if (JSON.stringify(programs) !== JSON.stringify(nextPrograms)) {
    writeJson(resolveConfinedPath(LAB_DIR, 'programs.json'), nextPrograms);
  }

  const nextCalendar: CalendarStore = {
    ...calInput,
    managedDates: managedDates.sort(),
    materializedThrough: horizonEnd,
    updatedAt: new Date().toISOString(),
  };
  writeJson(resolveConfinedPath(LAB_DIR, 'calendar.json'), nextCalendar);

  return { calendar: nextCalendar, programs: nextPrograms, todayChanged, todaySlotCount };
}

function validateCalendarStore(
  calendar: CalendarStore,
  programs: ProgramContainer[],
  cues: VodCueMap,
  sources: MediaAsset[]
): void {
  const calProgramMap = new Map(calendar.programs.map((p) => [p.id, p]));
  for (const p of calendar.programs) {
    for (const ep of p.episodes) {
      const label = calEpisodeLabel(ep) || 'episodio';
      const src = ep.source;
      if (src.kind === 'program') {
        if (
          !programs.some((x) => x.id === src.programId) ||
          isCalendarGeneratedProgramId(src.programId)
        ) {
          throw new Error(
            `«${p.title}» · ${label}: el contenedor de programa ya no existe. Elige otro o actualiza el episodio.`
          );
        }
      } else if (src.kind === 'asset') {
        const asset = sources.find((a) => a.id === src.assetId);
        if (!asset) {
          throw new Error(`«${p.title}» · ${label}: el clip de la videoteca ya no existe.`);
        }
        const inSec = Math.max(0, src.inSec ?? 0);
        if (src.outSec != null && src.outSec <= inSec + 0.04) {
          throw new Error(
            `«${p.title}» · ${label}: el recorte del clip es inválido (fin ≤ inicio).`
          );
        }
      } else {
        const entry = cues[src.assetId];
        if (!entry || !entry.segments?.some((s) => s.id === src.segmentId)) {
          throw new Error(
            `«${p.title}» · ${label}: el segmento ya no existe en el clip (revisa la segmentación).`
          );
        }
      }
    }
  }
  const ruleMap = new Map(calendar.rules.map((r) => [r.id, r]));
  for (const r of calendar.rules) {
    const p = calProgramMap.get(r.programId);
    if (!p) throw new Error('Un horario apunta a un programa del calendario que ya no existe.');
    if (!r.days.length) throw new Error(`El horario de «${p.title}» no tiene días marcados.`);
    if (r.startMin % 5 !== 0 || r.durationMin % 5 !== 0) {
      throw new Error(
        `El horario de «${p.title}» debe caer en múltiplos de 5 min (inicio y duración).`
      );
    }
    if (r.startMin + r.durationMin > 1440) {
      throw new Error(`El horario de «${p.title}» termina después de las 24:00.`);
    }
    if (r.from && r.to && r.from > r.to) {
      throw new Error(`El horario de «${p.title}» tiene la vigencia invertida.`);
    }
  }
  for (const ex of calendar.exceptions) {
    if (!isValidCalendarISO(ex.date)) {
      throw new Error('Una excepción del calendario tiene una fecha inválida.');
    }
    if (ex.type === 'special') {
      const p = calProgramMap.get(ex.programId);
      if (!p) throw new Error('Una emisión especial apunta a un programa que ya no existe.');
      if (ex.episodeId && !p.episodes.some((e) => e.id === ex.episodeId)) {
        throw new Error(`La emisión especial de «${p.title}» apunta a un episodio que ya no existe.`);
      }
      if (ex.startMin % 5 !== 0 || ex.durationMin % 5 !== 0) {
        throw new Error(
          `La emisión especial de «${p.title}» debe caer en múltiplos de 5 min (inicio y duración).`
        );
      }
      if (ex.startMin + ex.durationMin > 1440) {
        throw new Error(`La emisión especial de «${p.title}» termina después de las 24:00.`);
      }
    } else {
      const rule = ruleMap.get(ex.ruleId);
      if (!rule) throw new Error('Una excepción apunta a un horario que ya no existe.');
      if (ex.type === 'episode') {
        const p = calProgramMap.get(rule.programId);
        if (!p || !p.episodes.some((e) => e.id === ex.episodeId)) {
          throw new Error('Un episodio fijado apunta a un episodio que ya no existe.');
        }
      }
    }
  }
}

/**
 * Guarda el calendario completo (programas/episodios, horarios y excepciones),
 * materializa la parrilla diaria y recompila la cola. Es el único punto de
 * entrada para modificar la programación desde la sección Calendario.
 */
export function saveCalendar(input: CalendarStore): LabWorkspaceState {
  const state = getWorkspaceState({ skipManifestPreview: true });
  const calendar = normalizeCalendar(input);
  const todayIso = state.activeGridDate;
  if (!calendar.sequenceStart) calendar.sequenceStart = todayIso;

  // Una sola excepción por horario+fecha (la última enviada gana).
  const seenRuleSlots = new Set<string>();
  const dedupedExceptions: CalendarException[] = [];
  for (let i = calendar.exceptions.length - 1; i >= 0; i--) {
    const ex = calendar.exceptions[i];
    if (ex.type !== 'special') {
      const key = calAiringKeySlot(ex.ruleId, ex.date);
      if (seenRuleSlots.has(key)) continue;
      seenRuleSlots.add(key);
    }
    dedupedExceptions.push(ex);
  }
  calendar.exceptions = dedupedExceptions.reverse();

  validateCalendarStore(calendar, state.programs, state.cues, state.sources);

  const materialized = materializeCalendarGrids({
    calendar,
    sources: state.sources,
    cues: state.cues,
    programs: state.programs,
    pods: state.ad.pods,
    metadataConfig: state.metadataConfig,
    todayIso,
  });

  // Programar hoy explícitamente levanta el loop de contingencia (misma regla
  // que guardar una parrilla diaria con contenido).
  if (materialized.todaySlotCount > 0 && state.loop.active) {
    const loopPath = resolveConfinedPath(LAB_DIR, 'loop.json');
    const currentLoop = readJson<LoopConfig>(loopPath, {
      active: false,
      activatedAt: null,
      reason: '',
      items: [],
    });
    writeJson(loopPath, { ...currentLoop, active: false, activatedAt: null, reason: '' });
  }

  return recompileAndSaveSchedule();
}

const CAL_IMPORT_PROGRAM_PREFIX = 'calprg-imp-';
const CAL_IMPORT_EPISODE_PREFIX = 'calep-imp-';
const CAL_IMPORT_SPECIAL_PREFIX = 'calexc-imp-';

function cleanCalendarImportIdPart(value: string): string {
  const clean = String(value || '')
    .replace(/[^a-z0-9]+/gi, '-')
    .toLowerCase()
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return clean || 'x';
}

/**
 * Sincroniza al calendario la programación que ya existía en la plataforma:
 * toma las parrillas diarias guardadas en lab/grids/ (días pasados recientes,
 * hoy y fechas futuras materializadas) y las convierte en emisiones especiales
 * del calendario, creando un programa de calendario con un episodio por cada
 * ProgramContainer usado. Las fechas que el calendario ya gestiona o que tienen
 * reglas activas se omiten; reimportar reemplaza solo lo importado antes.
 */
export function importPlatformProgrammingToCalendar(input?: {
  daysBack?: number;
}): CalendarImportResult {
  const state = getWorkspaceState({ skipManifestPreview: true });
  const todayIso = state.activeGridDate;
  const daysBackRaw = Number(input?.daysBack);
  const daysBack =
    Number.isFinite(daysBackRaw) && daysBackRaw > 0
      ? Math.min(120, Math.round(daysBackRaw))
      : 30;
  const windowStart = calAddDays(todayIso, -daysBack);
  const windowEnd = calAddDays(todayIso, CALENDAR_HORIZON_DAYS - 1);
  const calendar = normalizeCalendar(state.calendar);
  const progMap = new Map(state.programs.map((p) => [p.id, p]));

  ensureDir(LAB_GRIDS_DIR);
  const candidateDates: string[] = [];
  for (const fileName of fs.readdirSync(LAB_GRIDS_DIR)) {
    if (!fileName.endsWith('.json')) continue;
    const dateKey = fileName.slice(0, -5);
    if (!DATE_ISO_REGEX.test(dateKey)) continue;
    if (dateKey < windowStart || dateKey > windowEnd) continue;
    candidateDates.push(dateKey);
  }
  candidateDates.sort();

  const managed = new Set(calendar.managedDates || []);
  const nextPrograms: CalendarProgram[] = [...calendar.programs];
  // Se conservan las excepciones existentes (incluidas las importadas de hoy,
  // que quedan gestionadas por el calendario). Las importadas de una fecha se
  // reemplazan solo si la parrilla de esa fecha cambió.
  const nextExceptions: CalendarException[] = [...calendar.exceptions];
  const removeImportedForDate = (date: string): void => {
    for (let i = nextExceptions.length - 1; i >= 0; i--) {
      const x = nextExceptions[i];
      if (x.id.startsWith(CAL_IMPORT_SPECIAL_PREFIX) && x.date === date) {
        nextExceptions.splice(i, 1);
      }
    }
  };
  const imported: string[] = [];
  const skippedDates: string[] = [];
  let airings = 0;
  let createdPrograms = 0;

  const findOrCreateCalendarProgramForContainer = (
    programContainerId: string
  ): { programId: string; episodeId: string } | null => {
    const sourceProgram = progMap.get(programContainerId);
    if (!sourceProgram) return null;
    for (const cp of nextPrograms) {
      const ep = cp.episodes.find(
        (e) => e.source.kind === 'program' && e.source.programId === programContainerId
      );
      if (ep) return { programId: cp.id, episodeId: ep.id };
    }
    const clean = cleanCalendarImportIdPart(programContainerId);
    let programId = `${CAL_IMPORT_PROGRAM_PREFIX}${clean}`;
    if (nextPrograms.some((p) => p.id === programId)) {
      programId = `${programId}-${Date.now().toString(36)}`;
    }
    const episodeId = `${CAL_IMPORT_EPISODE_PREFIX}${clean}`;
    const category = sourceProgram.category || 'Sin categoría';
    nextPrograms.push({
      id: programId,
      title: sourceProgram.title,
      category,
      color: categoryColorFor(category),
      description: `${sourceProgram.targetMinutes} min · importado de la parrilla diaria`,
      episodes: [
        {
          id: episodeId,
          number: 'E01',
          title: '',
          synopsis: '',
          source: { kind: 'program', programId: programContainerId },
        },
      ],
      updatedAt: new Date().toISOString(),
    });
    createdPrograms += 1;
    return { programId, episodeId };
  };

  for (const date of candidateDates) {
    if (managed.has(date)) {
      skippedDates.push(date);
      continue;
    }
    // Si el calendario ya tiene reglas que generan emisiones ese día, no se
    // importa la parrilla manual para no duplicar bloques.
    const dayExpansion = expandCalendar(
      { ...calendar, programs: nextPrograms, exceptions: calendar.exceptions.filter((x) => !x.id.startsWith(CAL_IMPORT_SPECIAL_PREFIX)) },
      date,
      date
    );
    if (dayExpansion.airings.some((a) => a.kind === 'rule' && !a.skipped)) {
      skippedDates.push(date);
      removeImportedForDate(date);
      continue;
    }
    const rawSlots = readGridSlotsFileForCalendar(date) || [];
    if (rawSlots.length === 0) {
      removeImportedForDate(date);
      continue;
    }
    if (rawSlots.some((s) => s.calendar)) {
      skippedDates.push(date);
      continue;
    }
    const aligned = rawSlots.every((s) => {
      const dur = s.endMin - s.startMin;
      return (
        Number.isFinite(dur) &&
        dur >= 5 &&
        dur <= 720 &&
        dur % 5 === 0 &&
        s.startMin % 5 === 0 &&
        s.startMin + dur <= 1440 &&
        progMap.has(s.programId)
      );
    });
    if (!aligned) {
      skippedDates.push(date);
      removeImportedForDate(date);
      continue;
    }
    const dateExceptions: Array<Extract<CalendarException, { type: 'special' }>> = [];
    for (const s of rawSlots) {
      const ref = findOrCreateCalendarProgramForContainer(s.programId);
      if (!ref) continue;
      dateExceptions.push({
        id: `${CAL_IMPORT_SPECIAL_PREFIX}${date}-${s.startMin}-${cleanCalendarImportIdPart(s.programId)}`,
        type: 'special',
        date,
        programId: ref.programId,
        episodeId: ref.episodeId,
        startMin: s.startMin,
        durationMin: s.endMin - s.startMin,
        note: (s.notes || '').slice(0, 140),
      });
    }
    if (dateExceptions.length === 0) {
      removeImportedForDate(date);
      continue;
    }
    // No solapar con emisiones especiales creadas por el usuario ese día.
    const userSpecials = nextExceptions.filter(
      (x): x is Extract<CalendarException, { type: 'special' }> =>
        x.type === 'special' &&
        x.date === date &&
        !x.id.startsWith(CAL_IMPORT_SPECIAL_PREFIX)
    );
    const overlaps = userSpecials.some((x) => {
      const xEnd = x.startMin + x.durationMin;
      return dateExceptions.some(
        (d) => d.startMin < xEnd && x.startMin < d.startMin + d.durationMin
      );
    });
    if (overlaps) {
      skippedDates.push(date);
      removeImportedForDate(date);
      continue;
    }
    // Si lo ya importado coincide con la parrilla actual, no hay nada que hacer.
    const previousImported = nextExceptions.filter(
      (x): x is Extract<CalendarException, { type: 'special' }> =>
        x.type === 'special' &&
        x.date === date &&
        x.id.startsWith(CAL_IMPORT_SPECIAL_PREFIX)
    );
    const signature = (x: Extract<CalendarException, { type: 'special' }>): string =>
      JSON.stringify([x.startMin, x.durationMin, x.programId, x.episodeId, x.note]);
    const prevSig = previousImported.map(signature).sort().join('\n');
    const nextSig = dateExceptions.map(signature).sort().join('\n');
    if (prevSig === nextSig) continue;
    removeImportedForDate(date);
    nextExceptions.push(...dateExceptions);
    imported.push(date);
    airings += dateExceptions.length;
  }

  const summary: CalendarImportSummary = {
    dates: imported,
    airings,
    skippedDates,
    createdPrograms,
  };
  if (
    imported.length === 0 &&
    createdPrograms === 0
  ) {
    return { state, summary };
  }
  const saved = saveCalendar({
    ...calendar,
    programs: nextPrograms,
    exceptions: nextExceptions,
  });
  return { state: saved, summary };
}

export function saveGridSlots(
  slots: GridSlot[],
  createBackupLabel?: string,
  options?: {
    date?: string;
    gridSettings?: {
      enforceFiveMinBoundaries?: boolean;
      preventOverlaps?: boolean;
      autoFillGapsWithSlate?: boolean;
    };
  }
): LabWorkspaceState {
  const initialState = getWorkspaceState();

  if (options?.gridSettings) {
    const nextMeta: MetadataConfig = {
      ...initialState.metadataConfig,
      enforceFiveMinBoundaries:
        options.gridSettings.enforceFiveMinBoundaries ?? initialState.metadataConfig.enforceFiveMinBoundaries,
      preventOverlaps: options.gridSettings.preventOverlaps ?? initialState.metadataConfig.preventOverlaps,
      autoFillGapsWithSlate:
        options.gridSettings.autoFillGapsWithSlate ?? initialState.metadataConfig.autoFillGapsWithSlate,
      updatedAt: new Date().toISOString(),
    };
    writeJson(resolveConfinedPath(LAB_DIR, 'metadata-config.json'), nextMeta);
  }

  const state = options?.gridSettings ? getWorkspaceState() : initialState;
  const todayIso = state.activeGridDate;
  const targetDate = options?.date ? assertSafeDateStr(options.date) : todayIso;
  const previousDateGrid = state.gridsByDate[targetDate] ?? (targetDate === todayIso ? state.grid : []);

  const incomingProgramIds = new Set(slots.map((slot) => slot.programId));
  const missingGridPods = findMissingExplicitPods(
    state.programs.filter((program) => incomingProgramIds.has(program.id)),
    state.ad.pods
  );
  if (missingGridPods.length > 0) {
    throw new Error(
      `No se puede guardar la parrilla: ${formatMissingExplicitPods(missingGridPods)}. ` +
        'Corrige o elimina el bloque de tanda antes de programar ese programa.'
    );
  }

  if (createBackupLabel) {
    const backupFile = `grid-${Date.now()}.json`;
    writeJson(resolveConfinedPath(GRID_BACKUPS_DIR, backupFile), {
      label: createBackupLabel,
      date: targetDate,
      createdAt: new Date().toISOString(),
      grid: previousDateGrid,
    });
  }

  const normalized = [...slots]
    .map((s) => {
      const startMin = parseClockToMin(s.startTime);
      const prog = state.programs.find((p) => p.id === s.programId);
      const maxProgDur = prog ? prog.targetMinutes : 720;
      const defaultDur = prog ? prog.targetMinutes : 30;
      const requestedDur = s.durationMin > 0 ? Math.round(s.durationMin) : defaultDur;
      const durMin = Math.max(1, Math.min(maxProgDur, requestedDur));
      const endMin = Math.min(1440, startMin + durMin);
      return {
        ...s,
        startMin,
        endMin,
        durationMin: endMin - startMin,
        startTime: formatMinClock(startMin),
        endTime: formatMinClock(endMin),
        programTitle: prog?.title ?? s.programTitle,
        category: prog?.category ?? s.category,
        rating: prog?.rating ?? s.rating,
      };
    })
    .filter((s) => s.endMin > s.startMin)
    .sort((a, b) => a.startMin - b.startMin);

  writeJson(resolveConfinedPath(LAB_GRIDS_DIR, `${targetDate}.json`), {
    date: targetDate,
    updatedAt: new Date().toISOString(),
    grid: normalized,
  });

  if (targetDate === todayIso) {
    writeJson(resolveConfinedPath(LAB_DIR, 'grid.json'), normalized);

    const gridMetaPath = resolveConfinedPath(LAB_DIR, 'grid-meta.json');
    const gridMeta = readJson<{ activeDate?: string; autoLoopDate?: string; updatedAt?: string }>(
      gridMetaPath,
      {}
    );
    const loopPath = resolveConfinedPath(LAB_DIR, 'loop.json');
    const currentLoop = readJson<LoopConfig>(loopPath, {
      active: false,
      activatedAt: null,
      reason: '',
      items: [],
    });

    // Guardar una parrilla real es la decisión explícita de emitirla: corta el
    // loop de contingencia que haya quedado activo, sea automático o manual.
    // Antes solo se soltaba el loop automático y un loop manual con motivo
    // vacío bloqueaba la parrilla guardada indefinidamente.
    if (normalized.length > 0 && currentLoop.active) {
      writeJson(loopPath, { ...currentLoop, active: false, activatedAt: null, reason: '' });
    }

    writeJson(gridMetaPath, {
      ...gridMeta,
      activeDate: targetDate,
      autoLoopDate: normalized.length > 0 ? undefined : gridMeta.autoLoopDate,
      updatedAt: new Date().toISOString(),
    });
    return recompileAndSaveSchedule();
  }

  return getWorkspaceState();
}

export function saveLoopAndSlate(payload: { loop?: LoopConfig; slateInfo?: SlateInfo }): LabWorkspaceState {
  const state = getWorkspaceState();
  if (payload.loop) {
    const wasActive = state.loop.active;
    const nextLoop: LoopConfig = {
      ...payload.loop,
      activatedAt: payload.loop.active ? payload.loop.activatedAt ?? new Date().toISOString() : null,
    };
    writeJson(resolveConfinedPath(LAB_DIR, 'loop.json'), nextLoop);

    // Respect an operator who explicitly turns loop off while the grid is empty:
    // mark today as suppressed so getWorkspaceState does not auto-reactivate it.
    const activeDate = getChannelClockParts(
      state.metadataConfig.channelTimezone || detectSystemTimeZone()
    ).dateIso;
    const gridMetaPath = resolveConfinedPath(LAB_DIR, 'grid-meta.json');
    const gridMeta = readJson<{ activeDate?: string; autoLoopDate?: string; updatedAt?: string }>(
      gridMetaPath,
      {}
    );
    writeJson(gridMetaPath, {
      ...gridMeta,
      activeDate,
      autoLoopDate: nextLoop.active ? undefined : activeDate,
      updatedAt: new Date().toISOString(),
    });

    if (wasActive !== nextLoop.active) {
      const asRunRecord: AsRunRecord = {
        id: `ar-loop-${Date.now()}`,
        timestamp: new Date().toISOString(),
        eventType: 'LOOP_SWITCH',
        title: nextLoop.active
          ? `Activado Loop de Contingencia (${nextLoop.reason || 'Manual'})`
          : 'Retorno a Parrilla Lineal Automática',
        durationSec: 0,
        status: 'AIRED',
      };
      const nextAsRun = appendAsRunEntry(asRunRecord);
      writeJson(resolveConfinedPath(LAB_AD_DIR, 'last-delivery.json'), {
        ...state.ad.lastDelivery,
        lastUpdatedAt: new Date().toISOString(),
        asRunLog: nextAsRun.slice(0, 60),
      });
    }
  }
  if (payload.slateInfo) {
    writeJson(resolveConfinedPath(LAB_DIR, 'slate-info.json'), {
      ...payload.slateInfo,
      updatedAt: new Date().toISOString(),
    });
  }
  return recompileAndSaveSchedule();
}

export function saveEngineSettings(payload: {
  metadataConfig?: MetadataConfig;
  epgConfig?: EpgConfig;
  vodMetaOverrides?: VodMetaOverridesMap;
}): LabWorkspaceState {
  const state = getWorkspaceState();
  let effectiveTimezone = state.metadataConfig.channelTimezone || detectSystemTimeZone();

  if (payload.metadataConfig) {
    const cleanName = String(payload.metadataConfig.channelName ?? '').trim().slice(0, 80);
    if (!cleanName) {
      throw new Error('El nombre del proyecto/canal es obligatorio.');
    }
    const cleanSlug = payload.metadataConfig.channelSlug?.trim()
      ? assertSafeSlug(payload.metadataConfig.channelSlug)
      : slugifyChannelName(cleanName);
    const cleanBase =
      String(payload.metadataConfig.internalBaseName ?? state.metadataConfig.internalBaseName ?? INTERNAL_PROJECT_BASE)
        .trim()
        .slice(0, 32) || INTERNAL_PROJECT_BASE;

    if (payload.metadataConfig.channelTimezone) {
      if (!isValidTimeZone(payload.metadataConfig.channelTimezone)) {
        throw new Error(`Zona horaria inválida: ${payload.metadataConfig.channelTimezone}`);
      }
      effectiveTimezone = payload.metadataConfig.channelTimezone.trim();
    }

    const nextMeta: MetadataConfig = {
      ...payload.metadataConfig,
      channelName: cleanName,
      channelSlug: cleanSlug,
      internalBaseName: cleanBase,
      channelTimezone: effectiveTimezone,
      showServerClock: payload.metadataConfig.showServerClock ?? state.metadataConfig.showServerClock ?? true,
      adProgressMode:
        (payload.metadataConfig.adProgressMode ?? state.metadataConfig.adProgressMode) === 'per_break'
          ? 'per_break'
          : 'per_clip',
      adClockMode: normalizeAdClockMode(
        payload.metadataConfig.adClockMode ?? state.metadataConfig.adClockMode
      ),
      adRecovery: normalizeAdRecovery(
        payload.metadataConfig.adRecovery ?? state.metadataConfig.adRecovery
      ),
      adStallWatchdogSec: normalizeAdStallWatchdogSec(
        payload.metadataConfig.adStallWatchdogSec ?? state.metadataConfig.adStallWatchdogSec
      ),
      adDebug:
        (payload.metadataConfig.adDebug ?? state.metadataConfig.adDebug) === true,
      adOverlayShowBadge:
        (payload.metadataConfig.adOverlayShowBadge ??
          state.metadataConfig.adOverlayShowBadge) !== false,
      adOverlayShowDuration:
        (payload.metadataConfig.adOverlayShowDuration ??
          state.metadataConfig.adOverlayShowDuration) !== false,
      adOverlayShowTitle:
        (payload.metadataConfig.adOverlayShowTitle ??
          state.metadataConfig.adOverlayShowTitle) !== false,
      adOverlayShowProgress:
        (payload.metadataConfig.adOverlayShowProgress ??
          state.metadataConfig.adOverlayShowProgress) !== false,
      adOverlayShowIndex:
        (payload.metadataConfig.adOverlayShowIndex ??
          state.metadataConfig.adOverlayShowIndex) !== false,
      adOverlayShowList:
        (payload.metadataConfig.adOverlayShowList ??
          state.metadataConfig.adOverlayShowList) === true,
      loopOverlayShowBadge:
        (payload.metadataConfig.loopOverlayShowBadge ??
          state.metadataConfig.loopOverlayShowBadge) !== false,
      continuityMode: normalizeContinuityMode(
        payload.metadataConfig.continuityMode ?? state.metadataConfig.continuityMode
      ),
      channelBugEnabled:
        (payload.metadataConfig.channelBugEnabled ??
          state.metadataConfig.channelBugEnabled) === true,
      channelBugPosition: normalizeChannelBugPosition(
        payload.metadataConfig.channelBugPosition ?? state.metadataConfig.channelBugPosition
      ),
      channelBugSizePct: normalizeChannelBugSizePct(
        payload.metadataConfig.channelBugSizePct ?? state.metadataConfig.channelBugSizePct
      ),
      channelBugOpacityPct: normalizeChannelBugOpacityPct(
        payload.metadataConfig.channelBugOpacityPct ?? state.metadataConfig.channelBugOpacityPct
      ),
      channelBugUpdatedAt:
        payload.metadataConfig.channelBugUpdatedAt ?? state.metadataConfig.channelBugUpdatedAt,
      adBreakFadeDefaultMs: normalizeAdBreakFadeDefaultMs(
        payload.metadataConfig.adBreakFadeDefaultMs ?? state.metadataConfig.adBreakFadeDefaultMs
      ),
      remoteMediaLibraryUrl:
        payload.metadataConfig.remoteMediaLibraryUrl ?? state.metadataConfig.remoteMediaLibraryUrl,
      updatedAt: new Date().toISOString(),
    };

    const profileChanged =
      nextMeta.targetResolution !== state.metadataConfig.targetResolution ||
      nextMeta.targetFps !== state.metadataConfig.targetFps ||
      nextMeta.targetFrameRateMode !== state.metadataConfig.targetFrameRateMode ||
      nextMeta.hlsSegmentDurationSec !== state.metadataConfig.hlsSegmentDurationSec;
    // Un cambio de perfil cambia la clave de los segmentos: los nuevos se
    // fabrican con el perfil nuevo y los viejos quedan sin uso. No se vacía la
    // caché para no cortar la señal que está al aire en ese momento.
    void profileChanged;

    writeJson(resolveConfinedPath(LAB_DIR, 'metadata-config.json'), nextMeta);
    const nextPrograms = state.programs.map((p) =>
      recalculateProgram(p, nextMeta.overflowPolicy, {
        assets: state.sources,
        pods: state.ad.pods,
        cues: state.cues,
        metadataConfig: nextMeta,
      })
    );
    writeJson(resolveConfinedPath(LAB_DIR, 'programs.json'), nextPrograms);

    if (!payload.epgConfig && state.epgConfig.timezone !== effectiveTimezone) {
      writeJson(resolveConfinedPath(LAB_DIR, 'epg-config.json'), {
        ...state.epgConfig,
        timezone: effectiveTimezone,
        updatedAt: new Date().toISOString(),
      });
    }
  }
  if (payload.epgConfig) {
    const tzToUse = isValidTimeZone(payload.epgConfig.timezone)
      ? payload.epgConfig.timezone
      : effectiveTimezone;
    writeJson(resolveConfinedPath(LAB_DIR, 'epg-config.json'), {
      ...payload.epgConfig,
      timezone: tzToUse,
      updatedAt: new Date().toISOString(),
    });
  }
  if (payload.vodMetaOverrides) {
    writeJson(resolveConfinedPath(LAB_DIR, 'vod-meta-overrides.json'), payload.vodMetaOverrides);
    for (const asset of state.sources) {
      if (payload.vodMetaOverrides[asset.id]) {
        syncVodSidecar(asset, state.cues[asset.id], payload.vodMetaOverrides[asset.id]);
      }
    }
  }
  return recompileAndSaveSchedule();
}

export function renameProject(input: {
  channelName: string;
  channelSlug?: string;
  internalBaseName?: string;
  syncEpg?: boolean;
  syncSlate?: boolean;
}): LabWorkspaceState {
  const state = getWorkspaceState();
  const cleanName = String(input.channelName ?? '').trim().slice(0, 80);
  if (!cleanName) {
    throw new Error('El nombre del proyecto/canal es obligatorio.');
  }

  const oldName = state.metadataConfig.channelName;
  const nextSlug = input.channelSlug?.trim()
    ? assertSafeSlug(input.channelSlug)
    : slugifyChannelName(cleanName);
  const nextBase =
    String(input.internalBaseName ?? state.metadataConfig.internalBaseName ?? INTERNAL_PROJECT_BASE)
      .trim()
      .slice(0, 32) || INTERNAL_PROJECT_BASE;

  const nextMeta: MetadataConfig = {
    ...state.metadataConfig,
    channelName: cleanName,
    channelSlug: nextSlug,
    internalBaseName: nextBase,
    updatedAt: new Date().toISOString(),
  };
  writeJson(resolveConfinedPath(LAB_DIR, 'metadata-config.json'), nextMeta);

  if (input.syncEpg ?? true) {
    const prevDisplay = state.epgConfig.displayName;
    const shouldUpdateDisplay =
      input.syncEpg === true ||
      prevDisplay === oldName ||
      prevDisplay === `${oldName} HD` ||
      prevDisplay === 'Margarita Channel HD' ||
      prevDisplay === 'Margarita Channel';
    writeJson(resolveConfinedPath(LAB_DIR, 'epg-config.json'), {
      ...state.epgConfig,
      displayName: shouldUpdateDisplay ? `${cleanName} HD` : prevDisplay,
      updatedAt: new Date().toISOString(),
    });
  }

  if (input.syncSlate ?? true) {
    const oldTitle = state.slateInfo.title;
    const nextTitle = oldTitle.includes(oldName)
      ? oldTitle.replace(oldName, cleanName)
      : oldTitle.includes('Margarita Channel')
        ? oldTitle.replace('Margarita Channel', cleanName)
        : `${cleanName} — Volvemos en instantes`;
    writeJson(resolveConfinedPath(LAB_DIR, 'slate-info.json'), {
      ...state.slateInfo,
      title: nextTitle,
      updatedAt: new Date().toISOString(),
    });
  }

  return recompileAndSaveSchedule();
}

export function createCheckpoint(label: string): LabWorkspaceState {
  const state = getWorkspaceState();
  const id = `checkpoint-${Date.now()}`;
  const filePath = resolveConfinedPath(CHECKPOINTS_DIR, `${id}.json`);
  writeJson(filePath, {
    id,
    label: label.trim() || `Checkpoint ${new Date().toLocaleString('es-AR')}`,
    createdAt: new Date().toISOString(),
    snapshot: {
      sources: state.sources,
      vodDurations: state.vodDurations,
      cues: state.cues,
      programs: state.programs,
      grid: state.grid,
      calendar: state.calendar,
      loop: state.loop,
      slateInfo: state.slateInfo,
      metadataConfig: state.metadataConfig,
      epgConfig: state.epgConfig,
      vodMetaOverrides: state.vodMetaOverrides,
      avails: state.avails,
      scteTriggers: state.scteTriggers,
      adConnector: state.adConnector,
      asRunLog: state.asRunLog,
      ad: state.ad,
    },
  });
  return getWorkspaceState();
}

export function restoreBackupOrCheckpoint(backupId: string): LabWorkspaceState {
  const [kind, fileName] = backupId.split(':');
  if (!fileName || !fileName.endsWith('.json') || fileName.includes('/') || fileName.includes('\\')) {
    throw new Error('Identificador de respaldo inválido.');
  }

  if (kind === 'grid-backup') {
    const data = readJson<{ grid?: GridSlot[]; date?: string }>(resolveConfinedPath(GRID_BACKUPS_DIR, fileName), {});
    if (!data.grid) throw new Error('Archivo de respaldo de parrilla inválido.');
    const stateNow = getWorkspaceState();
    const targetDate = data.date && DATE_ISO_REGEX.test(data.date) ? data.date : stateNow.activeGridDate;
    writeJson(resolveConfinedPath(LAB_GRIDS_DIR, `${targetDate}.json`), {
      date: targetDate,
      updatedAt: new Date().toISOString(),
      grid: data.grid,
    });
    if (targetDate === stateNow.activeGridDate) {
      writeJson(resolveConfinedPath(LAB_DIR, 'grid.json'), data.grid);
    }
    return recompileAndSaveSchedule();
  }

  if (kind === 'ad-meta-backup') {
    const data = readJson<{
      campaigns?: AdCampaign[];
      creatives?: AdCreative[];
      pods?: AdPod[];
      triggers?: ScteTriggerRule[];
    }>(resolveConfinedPath(AD_META_BACKUPS_DIR, fileName), {});
    if (data.campaigns) writeJson(resolveConfinedPath(LAB_AD_DIR, 'campaigns.json'), data.campaigns);
    if (data.creatives) writeJson(resolveConfinedPath(LAB_AD_DIR, 'creatives.json'), data.creatives);
    if (data.pods) writeJson(resolveConfinedPath(LAB_AD_DIR, 'pods.json'), data.pods);
    if (data.triggers) writeJson(resolveConfinedPath(LAB_AD_DIR, 'triggers.json'), data.triggers);
    return recompileAndSaveSchedule();
  }

  if (kind === 'checkpoint') {
    const data = readJson<{ snapshot?: Record<string, unknown> }>(
      resolveConfinedPath(CHECKPOINTS_DIR, fileName),
      {}
    );
    if (!data.snapshot) throw new Error('Checkpoint inválido.');
    const s = data.snapshot as Partial<LabWorkspaceState>;
    if (s.sources) writeJson(resolveConfinedPath(LAB_DIR, 'sources.json'), s.sources);
    if (s.vodDurations) writeJson(resolveConfinedPath(LAB_DIR, 'vod-durations.json'), s.vodDurations);
    if (s.cues) writeJson(resolveConfinedPath(LAB_DIR, 'cues.json'), s.cues);
    if (s.programs) writeJson(resolveConfinedPath(LAB_DIR, 'programs.json'), s.programs);
    if (s.grid) writeJson(resolveConfinedPath(LAB_DIR, 'grid.json'), s.grid);
    if (s.calendar) writeJson(resolveConfinedPath(LAB_DIR, 'calendar.json'), s.calendar);
    if (s.loop) writeJson(resolveConfinedPath(LAB_DIR, 'loop.json'), s.loop);
    if (s.slateInfo) writeJson(resolveConfinedPath(LAB_DIR, 'slate-info.json'), s.slateInfo);
    if (s.metadataConfig) writeJson(resolveConfinedPath(LAB_DIR, 'metadata-config.json'), s.metadataConfig);
    if (s.epgConfig) writeJson(resolveConfinedPath(LAB_DIR, 'epg-config.json'), s.epgConfig);
    if (s.vodMetaOverrides) writeJson(resolveConfinedPath(LAB_DIR, 'vod-meta-overrides.json'), s.vodMetaOverrides);
    if (s.avails) writeJson(resolveConfinedPath(LAB_DIR, 'avails.json'), s.avails);
    if (s.scteTriggers) writeJson(resolveConfinedPath(LAB_DIR, 'scte-triggers.json'), s.scteTriggers);
    if (s.adConnector) writeJson(resolveConfinedPath(LAB_DIR, 'ad-connector.json'), s.adConnector);
    if (s.asRunLog) writeJson(resolveConfinedPath(LAB_DIR, 'as-run.json'), s.asRunLog);
    if (s.ad) {
      if (s.ad.campaigns) writeJson(resolveConfinedPath(LAB_AD_DIR, 'campaigns.json'), s.ad.campaigns);
      if (s.ad.creatives) writeJson(resolveConfinedPath(LAB_AD_DIR, 'creatives.json'), s.ad.creatives);
      if (s.ad.pods) writeJson(resolveConfinedPath(LAB_AD_DIR, 'pods.json'), s.ad.pods);
      if (s.ad.triggers) writeJson(resolveConfinedPath(LAB_AD_DIR, 'triggers.json'), s.ad.triggers);
      if (s.ad.cursors) writeJson(resolveConfinedPath(LAB_AD_DIR, 'cursors.json'), s.ad.cursors);
      if (s.ad.lastDelivery) writeJson(resolveConfinedPath(LAB_AD_DIR, 'last-delivery.json'), s.ad.lastDelivery);
    }
    return recompileAndSaveSchedule();
  }

  throw new Error('Tipo de respaldo desconocido.');
}

export function readRawLabFile(relPath: string): { path: string; content: string } {
  const cleanRel = relPath.replace(/^\/+/, '');
  let base = LAB_DIR;
  let sub = cleanRel;
  if (cleanRel.startsWith('lab/')) {
    base = LAB_DIR;
    sub = cleanRel.slice(4);
  } else if (cleanRel.startsWith('vod-lab/')) {
    base = VOD_LAB_DIR;
    sub = cleanRel.slice(8);
  } else {
    throw new Error('Solo se permite inspeccionar archivos dentro de lab/ o vod-lab/.');
  }
  const target = resolveConfinedPath(base, sub);
  if (!fs.existsSync(target) || !target.endsWith('.json')) {
    throw new Error('Archivo JSON no encontrado.');
  }
  return {
    path: cleanRel,
    content: fs.readFileSync(target, 'utf-8'),
  };
}

export function buildEpgXml(state: LabWorkspaceState): string {
  const tz = state.epgConfig.timezone || state.metadataConfig.channelTimezone;
  const clock = getChannelClockParts(tz);
  const todayIso = state.activeGridDate || clock.dateIso;
  const offset = clock.xmltvOffset;
  const baseName = state.metadataConfig.internalBaseName || INTERNAL_PROJECT_BASE;
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<tv generator-info-name="${escapeXml(state.metadataConfig.channelName)} (${escapeXml(baseName)}) Playout Lab">`,
    `  <channel id="${escapeXml(state.epgConfig.channelId)}">`,
    `    <display-name lang="${escapeXml(state.epgConfig.language)}">${escapeXml(state.epgConfig.displayName)}</display-name>`,
    '  </channel>',
  ];

  const datedEntries: Array<{ dateIso: string; slots: GridSlot[] }> = [];
  const allDates = new Set<string>([todayIso, ...Object.keys(state.gridsByDate || {})]);
  for (const d of Array.from(allDates).sort()) {
    if (d < todayIso) continue;
    const slots = d === todayIso ? state.grid : (state.gridsByDate?.[d] ?? []);
    if (slots.length > 0) {
      datedEntries.push({ dateIso: d, slots });
    }
  }

  for (const { dateIso, slots } of datedEntries) {
    const compactDate = dateIso.replace(/-/g, '');
    for (const slot of slots) {
      const startCompact = `${compactDate}${slot.startTime.replace(':', '')}00 ${offset}`;
      const endCompact = `${compactDate}${slot.endTime === '24:00' ? '235959' : slot.endTime.replace(':', '') + '00'} ${offset}`;
      lines.push(`  <programme start="${startCompact}" stop="${endCompact}" channel="${escapeXml(state.epgConfig.channelId)}">`);
      lines.push(`    <title lang="${escapeXml(state.epgConfig.language)}">${escapeXml(slot.programTitle)}</title>`);
      lines.push(`    <category lang="${escapeXml(state.epgConfig.language)}">${escapeXml(slot.category)}</category>`);
      if (state.epgConfig.includeRatings) {
        lines.push(`    <rating><value>${escapeXml(slot.rating)}</value></rating>`);
      }
      lines.push('  </programme>');
    }
  }
  lines.push('</tv>');
  return lines.join('\n');
}
