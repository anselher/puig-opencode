import { readFile } from 'node:fs/promises';
import process from 'node:process';
import type {
  AdPod,
  GridSlot,
  LabWorkspaceState,
  MediaAsset,
  PlayoutQueueItem,
  ProgramContainer,
  ProgramSlotItem,
  VodCueMap,
} from '../src/types/playout.ts';
import { buildExpandedScheduleQueue, expandProgram } from '../src/utils/programExpansion.ts';

type Workspace = LabWorkspaceState;

interface DiffRecord {
  kind: 'missing_in_new' | 'extra_in_new' | 'field';
  gridSlotId: string;
  programId: string;
  id: string;
  field?: string;
  legacyValue?: unknown;
  newValue?: unknown;
  intended: boolean;
  reason: string;
}

const COMPARE_FIELDS = [
  'id',
  'gridSlotId',
  'programId',
  'itemType',
  'title',
  'assetId',
  'slug',
  'filePath',
  'inSec',
  'outSec',
  'durationSec',
  'startSecOfDay',
  'endSecOfDay',
  'startClock',
  'endClock',
  'rating',
  'scte35',
  'trimmed',
];

const KNOWN_PROGRAMS = new Set(['prog-patagonia-60', 'prog-sesion-30']);
const KNOWN_ASSETS = new Set(['asset-doc-patagonia', 'asset-mag-cafe-musica', 'asset-a1ee2648']);

function argValue(name: string): string | undefined {
  const prefix = `${name}=`;
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith(prefix)) return arg.slice(prefix.length);
  }
  return undefined;
}

async function loadWorkspace(): Promise<{ state: Workspace; source: string }> {
  const file = argValue('--file');
  if (file) {
    const raw = await readFile(file, 'utf8');
    return { state: JSON.parse(raw) as Workspace, source: `file:${file}` };
  }
  const url = argValue('--url') ?? 'http://127.0.0.1:3300/api/workspace';
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status} al leer ${url}`);
  return { state: (await response.json()) as Workspace, source: url };
}

function valueOf(item: PlayoutQueueItem, field: string): unknown {
  return (item as unknown as Record<string, unknown>)[field];
}

function sameField(field: string, legacyValue: unknown, newValue: unknown): boolean {
  if (field === 'scte35') return JSON.stringify(legacyValue) === JSON.stringify(newValue);
  return legacyValue === newValue;
}

function formatValue(value: unknown): string {
  if (value === undefined) return '<none>';
  if (value === null) return 'null';
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}

function roundSec(value: number): number {
  return Math.round(value * 1000) / 1000;
}

async function main(): Promise<number> {
  const { state, source } = await loadWorkspace();
  const assets: MediaAsset[] = state.sources ?? [];
  const programs: ProgramContainer[] = state.programs ?? [];
  const grid: GridSlot[] = state.grid ?? [];
  const pods: AdPod[] = state.ad?.pods ?? [];
  const cues: VodCueMap = state.cues ?? {};
  const metadataConfig = state.metadataConfig;
  const legacyQueue: PlayoutQueueItem[] = state.schedule?.queue ?? [];

  const newQueue = buildExpandedScheduleQueue({ grid, programs, assets, pods, cues, metadataConfig });

  const programMap = new Map(programs.map((program) => [program.id, program]));
  const podIds = new Set(pods.map((pod) => pod.id));
  const missingPodBySlot = new Map<string, ProgramSlotItem[]>();
  for (const slot of grid) {
    const program = programMap.get(slot.programId);
    if (!program) continue;
    const missing = program.items.filter(
      (item) => item.itemType === 'ad_pod' && (!item.podId || !podIds.has(item.podId))
    );
    if (missing.length > 0) missingPodBySlot.set(slot.id, missing);
  }
  const affectedSlots = new Set(missingPodBySlot.keys());

  const legacyById = new Map(legacyQueue.map((item) => [item.id, item]));
  const newById = new Map(newQueue.map((item) => [item.id, item]));
  const diffs: DiffRecord[] = [];

  const classify = (diff: Omit<DiffRecord, 'intended' | 'reason'>): DiffRecord => {
    if (!affectedSlots.has(diff.gridSlotId)) {
      return { ...diff, intended: false, reason: 'slot/programa sin bloque ad_pod faltante' };
    }
    if (diff.kind === 'missing_in_new') {
      const missing = missingPodBySlot.get(diff.gridSlotId) ?? [];
      const blocked = missing.some(
        (item) =>
          diff.id === `q-${diff.gridSlotId}-${item.id}` ||
          diff.id.startsWith(`q-${diff.gridSlotId}-${item.id}-`)
      );
      return {
        ...diff,
        intended: true,
        reason: blocked
          ? 'bloque ad_pod con pod inexistente (nueva regla lo bloquea)'
          : 'efecto colateral del bloque ad_pod bloqueado',
      };
    }
    return { ...diff, intended: true, reason: 'efecto colateral del bloque ad_pod bloqueado' };
  };

  for (const legacyItem of legacyQueue) {
    const newItem = newById.get(legacyItem.id);
    if (!newItem) {
      diffs.push(
        classify({
          kind: 'missing_in_new',
          gridSlotId: legacyItem.gridSlotId,
          programId: legacyItem.programId,
          id: legacyItem.id,
          legacyValue: legacyItem,
        })
      );
      continue;
    }
    for (const field of COMPARE_FIELDS) {
      const legacyValue = valueOf(legacyItem, field);
      const newValue = valueOf(newItem, field);
      if (sameField(field, legacyValue, newValue)) continue;
      diffs.push(
        classify({
          kind: 'field',
          gridSlotId: legacyItem.gridSlotId,
          programId: legacyItem.programId,
          id: legacyItem.id,
          field,
          legacyValue,
          newValue,
        })
      );
    }
  }

  for (const newItem of newQueue) {
    if (legacyById.has(newItem.id)) continue;
    diffs.push(
      classify({
        kind: 'extra_in_new',
        gridSlotId: newItem.gridSlotId,
        programId: newItem.programId,
        id: newItem.id,
        newValue: newItem,
      })
    );
  }

  const legacyDuration = roundSec(legacyQueue.reduce((sum, item) => sum + item.durationSec, 0));
  const newDuration = roundSec(newQueue.reduce((sum, item) => sum + item.durationSec, 0));

  console.log('=== SHADOW EXPANSION CHECK ===');
  console.log(`source: ${source}`);
  console.log(`programs=${programs.length} gridSlots=${grid.length} pods=${pods.length} assets=${assets.length}`);
  console.log(`legacy: items=${legacyQueue.length} durationSec=${legacyDuration}`);
  console.log(`new:    items=${newQueue.length} durationSec=${newDuration}`);
  console.log(
    `affectedSlots=${affectedSlots.size} (${[...affectedSlots].join(', ') || 'none'})`
  );

  console.log('\n--- PER PROGRAM ---');
  const programStats = new Map<
    string,
    { legacyItems: number; legacyDur: number; newItems: number; newDur: number }
  >();
  const statsFor = (programId: string) => {
    let stats = programStats.get(programId);
    if (!stats) {
      stats = { legacyItems: 0, legacyDur: 0, newItems: 0, newDur: 0 };
      programStats.set(programId, stats);
    }
    return stats;
  };
  for (const item of legacyQueue) {
    const stats = statsFor(item.programId);
    stats.legacyItems += 1;
    stats.legacyDur = roundSec(stats.legacyDur + item.durationSec);
  }
  for (const item of newQueue) {
    const stats = statsFor(item.programId);
    stats.newItems += 1;
    stats.newDur = roundSec(stats.newDur + item.durationSec);
  }
  for (const [programId, stats] of [...programStats.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const diffCount = diffs.filter((diff) => diff.programId === programId).length;
    console.log(
      `${programId}: legacy ${stats.legacyItems} items / ${stats.legacyDur}s | new ${stats.newItems} items / ${stats.newDur}s | diffs=${diffCount}`
    );
  }

  console.log('\n--- DIFFS (first 40) ---');
  if (diffs.length === 0) {
    console.log('(sin diferencias)');
  }
  for (const diff of diffs.slice(0, 40)) {
    const label = diff.intended ? 'INTENDED' : 'UNEXPECTED';
    console.log(
      `${label} ${diff.kind} slot=${diff.gridSlotId} program=${diff.programId} id=${diff.id}` +
        (diff.field ? ` field=${diff.field}` : '') +
        ` legacy=${formatValue(diff.legacyValue)} new=${formatValue(diff.newValue)}` +
        ` (${diff.reason})`
    );
  }
  if (diffs.length > 40) {
    console.log(`... ${diffs.length - 40} diferencias más no mostradas`);
  }

  const intendedDiffs = diffs.filter((diff) => diff.intended).length;
  const unexpectedDiffs = diffs.filter((diff) => !diff.intended).length;

  console.log('\n--- KNOWN PROGRAMS ---');
  const knownIds = new Set(KNOWN_PROGRAMS);
  for (const program of programs) {
    if (program.items.some((item) => item.assetId && KNOWN_ASSETS.has(item.assetId))) {
      knownIds.add(program.id);
    }
  }
  for (const program of programs) {
    if (!knownIds.has(program.id)) continue;
    const expanded = expandProgram(program, { assets, pods, cues, metadataConfig });
    console.log(
      `\n${program.id} "${program.title}" target=${expanded.targetSec}s content=${expanded.contentSec} nodes=${expanded.nodesSec} breaks=${expanded.breaksSec} total=${expanded.totalSec} filler=${expanded.fillerSec} overflow=${expanded.overflowSec} blocking=${expanded.hasBlockingIssues}`
    );
    console.log(
      `  issues: ${expanded.issues.map((issue) => `${issue.severity}:${issue.code}`).join(', ') || 'none'}`
    );
    for (const issue of expanded.issues) {
      console.log(`    - ${issue.code}: ${issue.message}`);
    }
    const nodeBlocks = expanded.blocks.filter((block) => block.sourceNodeId);
    console.log(`  node blocks: ${nodeBlocks.length}`);
    for (const block of nodeBlocks) {
      console.log(
        `    ${block.state} dur=${block.durationSec} nominal=${block.nominalDurationSec} kind=${block.kind} node=${block.sourceNodeId} "${block.title}"`
      );
    }
  }

  console.log('\n--- SUMMARY ---');
  console.log(`intendedDiffs=${intendedDiffs} unexpectedDiffs=${unexpectedDiffs}`);
  console.log(unexpectedDiffs === 0 ? 'PASS' : 'FAIL');
  return unexpectedDiffs === 0 ? 0 : 1;
}

main()
  .then((code) => {
    process.exit(code);
  })
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
