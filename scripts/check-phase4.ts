import process from 'node:process';
import type {
  AdPod,
  CompiledSchedule,
  LabWorkspaceState,
  MediaAsset,
  ProgramContainer,
  VodCueMap,
} from '../src/types/playout.ts';
import { expandProgram } from '../src/utils/programExpansion.ts';
import {
  buildWorkspaceReconciliation,
  findBoundaryNodeSuggestions,
  pruneProgramNodeStates,
} from '../src/utils/programReconciliation.ts';

const baseArg = process.argv.find((a) => a.startsWith('--url='));
const base = (baseArg ? baseArg.slice('--url='.length) : 'http://127.0.0.1:3300').replace(/\/+$/, '');

const res = await fetch(`${base}/api/workspace`);
if (!res.ok) throw new Error(`HTTP ${res.status}`);
const state = (await res.json()) as LabWorkspaceState;

const now = new Date().toISOString();
let pass = 0;
let fail = 0;

function check(name: string, condition: boolean, detail: string): void {
  if (condition) {
    pass++;
    console.log(`PASS  ${name}`);
  } else {
    fail++;
    console.log(`FAIL  ${name} :: ${detail}`);
  }
}

function freshId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
}

const pod: AdPod = state.ad.pods.find((p) => p.items.length > 0) ?? state.ad.pods[0];
if (!pod) throw new Error('No hay tandas para las pruebas.');

const asset: MediaAsset = {
  id: freshId('asset-phase4'),
  slug: 'phase4-test',
  title: 'Clip de prueba fase 4',
  kind: 'program',
  category: 'Test',
  tags: [],
  rating: 'ATP',
  durationSec: 100,
  fileName: 'phase4-test.mp4',
  filePath: '/tmp/phase4-test.mp4',
  videoCodec: 'h264',
  audioCodec: 'aac',
  resolution: '1280x720',
  fps: 30,
  ingestStatus: 'READY',
  status: 'active',
  ingestedAt: now,
  updatedAt: now,
};

const nodeId = 'node-phase4';
const cues: VodCueMap = {
  ...state.cues,
  [asset.id]: {
    assetId: asset.id,
    segments: [],
    nodes: [
      {
        id: nodeId,
        atSec: 50,
        type: 'ad_break',
        podId: pod.id,
        durationSec: pod.targetDurationSec,
      },
    ],
    hiddenRanges: [],
    updatedAt: now,
  },
};
const assets = [...state.sources, asset];
const pods = state.ad.pods;
const ctx = {
  assets,
  pods,
  cues,
  metadataConfig: state.metadataConfig,
};

function makeProgram(id: string, items: ProgramContainer['items'], targetMinutes = 5): ProgramContainer {
  return {
    id,
    title: `Test ${id}`,
    category: 'Test',
    rating: 'ATP',
    targetMinutes,
    targetSec: targetMinutes * 60,
    items,
    contentDurationSec: 0,
    fillerDurationSec: 0,
    overflowSec: 0,
    resolutionMode: 'exact',
    updatedAt: now,
  };
}

function assetItem(id: string, inSec: number, outSec: number) {
  return {
    id,
    itemType: 'asset' as const,
    assetId: asset.id,
    title: `${asset.title} ${inSec}-${outSec}`,
    durationSec: outSec - inSec,
    inSec,
    outSec,
  };
}

// 1. Default scope: enabledByDefault applies only without an occurrence override.
{
  const offCues: VodCueMap = {
    ...cues,
    [asset.id]: { ...cues[asset.id], nodes: [{ ...cues[asset.id].nodes[0], enabledByDefault: false }] },
  };
  const onCues: VodCueMap = {
    ...cues,
    [asset.id]: { ...cues[asset.id], nodes: [{ ...cues[asset.id].nodes[0], enabledByDefault: true }] },
  };
  const baseProgram = makeProgram('prog-default', [assetItem('item-default', 0, 100)]);

  const defaultOff = expandProgram(baseProgram, { ...ctx, cues: offCues });
  check(
    'default OFF: nueva aparición sin override no emite nodo',
    defaultOff.nodesSec === 0,
    `nodesSec=${defaultOff.nodesSec}`
  );

  const overrideOn = expandProgram(
    { ...baseProgram, items: [{ ...baseProgram.items[0], nodeStates: { [nodeId]: true } }] },
    { ...ctx, cues: offCues }
  );
  check(
    'override ON gana al default OFF',
    overrideOn.nodesSec > 0,
    `nodesSec=${overrideOn.nodesSec}`
  );

  const defaultOn = expandProgram(baseProgram, { ...ctx, cues: onCues });
  check(
    'default ON: nueva aparición emite nodo',
    defaultOn.nodesSec > 0,
    `nodesSec=${defaultOn.nodesSec}`
  );

  const overrideOff = expandProgram(
    { ...baseProgram, items: [{ ...baseProgram.items[0], nodeStates: { [nodeId]: false } }] },
    { ...ctx, cues: onCues }
  );
  check(
    'override OFF gana al default ON',
    overrideOff.nodesSec === 0,
    `nodesSec=${overrideOff.nodesSec}`
  );
}

// 2. Orphan nodeStates cleanup.
{
  const dirty = makeProgram('prog-orphan', [
    { ...assetItem('item-orphan', 0, 100), nodeStates: { [nodeId]: false, 'node-ghost': true } },
  ]);
  const pruned = pruneProgramNodeStates(dirty, cues);
  const prunedStates = pruned.items[0].nodeStates ?? {};
  check(
    'prune: elimina override huérfano y conserva el válido',
    Object.keys(prunedStates).length === 1 && prunedStates[nodeId] === false,
    JSON.stringify(prunedStates)
  );

  const onlyGhost = makeProgram('prog-ghost', [
    { ...assetItem('item-ghost', 0, 100), nodeStates: { 'node-ghost': true } },
  ]);
  const cleaned = pruneProgramNodeStates(onlyGhost, cues);
  check(
    'prune: quita nodeStates cuando no queda ninguna clave válida',
    cleaned.items[0].nodeStates === undefined,
    JSON.stringify(cleaned.items[0].nodeStates)
  );
}

// 3. Node on segment boundary: suggestion + no duplicate when inserted as block.
{
  const seamProgram = makeProgram('prog-seam', [
    assetItem('left', 0, 50),
    assetItem('right', 50, 100),
  ]);
  const suggestions = findBoundaryNodeSuggestions(seamProgram, cues, pods);
  check(
    'frontera: detecta el nodo en la unión de dos segmentos',
    suggestions.length === 1 && suggestions[0].node.id === nodeId,
    JSON.stringify(suggestions.map((s) => s.node.id))
  );

  const seamExpansion = expandProgram(seamProgram, ctx);
  const seamIssue = seamExpansion.issues.find((issue) => issue.code === 'node_on_boundary');
  check(
    'frontera: aviso indica insertar bloque (no "no se emitirá")',
    Boolean(seamIssue?.message.includes('frontera entre segmentos')),
    seamIssue?.message ?? 'sin issue'
  );

  const blockedProgram = makeProgram('prog-seam-block', [
    assetItem('left-2', 0, 50),
    {
      id: 'node-block',
      itemType: 'slate',
      assetId: state.metadataConfig.autoFillerAssetId,
      title: 'Nodo insertado',
      durationSec: 30,
      inSec: 0,
      outSec: 30,
      sourceNodeId: nodeId,
    },
    assetItem('right-2', 50, 100),
  ]);
  const afterSuggestions = findBoundaryNodeSuggestions(blockedProgram, cues, pods);
  check(
    'frontera: con bloque insertado ya no sugiere duplicar',
    afterSuggestions.length === 0,
    JSON.stringify(afterSuggestions.map((s) => s.node.id))
  );
  const blockedExpansion = expandProgram(blockedProgram, ctx);
  check(
    'frontera: con bloque insertado no queda aviso de borde',
    !blockedExpansion.issues.some((issue) => issue.code === 'node_on_boundary'),
    JSON.stringify(blockedExpansion.issues.map((i) => i.code))
  );
  check(
    'frontera: el nodo no se emite dos veces (solo el bloque explícito)',
    blockedExpansion.blocks.filter((block) => block.sourceNodeId === nodeId).length === 0 &&
      blockedExpansion.blocks.some((block) => block.sourceItemId === 'node-block'),
    JSON.stringify(blockedExpansion.blocks.map((b) => `${b.sourceItemId}:${b.sourceNodeId ?? ''}`))
  );

  // The same clip may appear again later; a boundary block in one occurrence
  // must not suppress the node in a full appearance of the same clip.
  const repeatedProgram = makeProgram('prog-seam-repeat', [
    assetItem('rep-left', 0, 50),
    {
      id: 'rep-block',
      itemType: 'slate',
      assetId: state.metadataConfig.autoFillerAssetId,
      title: 'Nodo insertado',
      durationSec: 30,
      inSec: 0,
      outSec: 30,
      sourceNodeId: nodeId,
    },
    assetItem('rep-right', 50, 100),
    assetItem('rep-full', 0, 100),
  ]);
  const repeatedExpansion = expandProgram(repeatedProgram, ctx);
  check(
    'frontera: el bloque no suprime el nodo en otra aparición completa del mismo clip',
    repeatedExpansion.nodesSec > 0 &&
      repeatedExpansion.blocks.some(
        (block) => block.sourceNodeId === nodeId && block.sourceItemId === 'rep-full'
      ),
    `nodesSec=${repeatedExpansion.nodesSec}`
  );

  // A second, independent seam of the same clip still needs its own block.
  const twoSeamsProgram = makeProgram('prog-seam-two', [
    assetItem('left-a', 0, 50),
    {
      id: 'block-a',
      itemType: 'slate',
      assetId: state.metadataConfig.autoFillerAssetId,
      title: 'Nodo insertado A',
      durationSec: 30,
      inSec: 0,
      outSec: 30,
      sourceNodeId: nodeId,
    },
    assetItem('right-a', 50, 100),
    assetItem('left-b', 0, 50),
    assetItem('right-b', 50, 100),
  ]);
  const twoSeamSuggestions = findBoundaryNodeSuggestions(twoSeamsProgram, cues, pods);
  check(
    'frontera: una segunda unión del mismo clip sigue sugiriendo su propio bloque',
    twoSeamSuggestions.length === 1 && twoSeamSuggestions[0].leftItemId === 'left-b',
    JSON.stringify(twoSeamSuggestions.map((s) => `${s.leftItemId}::${s.rightItemId}`))
  );
}

// 4. Workspace reconciliation: orphan, missing pods, boundary and stale queue.
{
  const programA = makeProgram('prog-rec-a', [assetItem('a-left', 0, 50), assetItem('a-right', 50, 100)]);
  const programB = makeProgram('prog-rec-b', [
    {
      id: 'b-pod',
      itemType: 'ad_pod',
      podId: 'pod-inexistente',
      title: 'Tanda rota',
      durationSec: 120,
    },
  ]);
  const programC = makeProgram('prog-rec-c', [
    { ...assetItem('c-item', 0, 100), nodeStates: { 'node-fantasma': true } },
  ]);
  const recState = {
    ...state,
    programs: [programA, programB, programC],
    grid: [
      {
        id: 'slot-rec',
        startTime: '00:00',
        endTime: '00:05',
        startMin: 0,
        endMin: 5,
        durationMin: 5,
        programId: programA.id,
        programTitle: programA.title,
        category: 'Test',
        rating: 'ATP',
      },
    ],
    schedule: {
      ...(state.schedule ?? ({} as CompiledSchedule)),
      compiledAt: '2000-01-01T00:00:00.000Z',
    },
    cues,
  } as unknown as LabWorkspaceState;

  const rec = buildWorkspaceReconciliation(recState);
  check('reconciliación: cuenta overrides huérfanos', rec.orphanNodeStateCount === 1, `${rec.orphanNodeStateCount}`);
  check('reconciliación: cuenta tandas explícitas sin pod', rec.missingExplicitPodCount === 1, `${rec.missingExplicitPodCount}`);
  check('reconciliación: cuenta nodos en frontera', rec.boundarySuggestionCount === 1, `${rec.boundarySuggestionCount}`);
  check('reconciliación: cuenta programas desactualizados', rec.staleProgramCount === 1, `${rec.staleProgramCount}`);
  check('reconciliación: marca bloqueo por tanda sin pod', rec.hasBlocking, `${rec.hasBlocking}`);
  check(
    'reconciliación: afecta a los tres programas',
    ['prog-rec-a', 'prog-rec-b', 'prog-rec-c'].every((id) => rec.affectedProgramIds.includes(id)),
    JSON.stringify(rec.affectedProgramIds)
  );
}

console.log(`\nRESULT: ${pass} PASS / ${fail} FAIL`);
if (fail > 0) process.exit(1);
