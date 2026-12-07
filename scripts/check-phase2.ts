import process from 'node:process';
import type {
  AdPod,
  GridSlot,
  LabWorkspaceState,
  MediaAsset,
  ProgramContainer,
  VodCueMap,
} from '../src/types/playout.ts';
import { expandProgram } from '../src/utils/programExpansion.ts';
import { compileLinearSchedule, recalculateProgram } from '../server/playoutStore.ts';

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

const pod: AdPod | undefined =
  state.ad.pods.find((p) => p.items.length > 0) ?? state.ad.pods[0];
if (!pod) throw new Error('No hay tandas para las pruebas.');

const baseAsset =
  state.sources.find((a) => a.id === 'asset-doc-patagonia') ??
  state.sources.find((a) => a.id === 'asset-a1ee2648') ??
  state.sources.find((a) => (a.status ?? 'active') === 'active');
if (!baseAsset) throw new Error('No hay assets para las pruebas.');

const slot: GridSlot = {
  id: freshId('slot-test'),
  startTime: '00:00',
  endTime: '00:05',
  startMin: 0,
  endMin: 5,
  durationMin: 5,
  programId: '',
  programTitle: '',
  category: 'Test',
  rating: 'ATP',
};

function makeProgram(id: string, items: ProgramContainer['items']): ProgramContainer {
  return {
    id,
    title: `Test ${id}`,
    category: 'Test',
    rating: 'ATP',
    targetMinutes: 5,
    targetSec: 300,
    items,
    contentDurationSec: 0,
    fillerDurationSec: 0,
    overflowSec: 0,
    resolutionMode: 'exact',
    updatedAt: now,
  };
}

function compileWith(
  program: ProgramContainer,
  cues: VodCueMap = state.cues,
  assets: MediaAsset[] = state.sources,
  pods: AdPod[] = state.ad.pods
) {
  return compileLinearSchedule({
    grid: [{ ...slot, programId: program.id, programTitle: program.title }],
    programs: [program],
    assets,
    pods,
    cues,
    metadataConfig: state.metadataConfig,
  });
}

// 1. Explicit ad_pod respects scteEmitCueOut/In and scteEventId.
{
  const program = makeProgram(freshId('prog-scte'), [
    {
      id: 'item-pod',
      itemType: 'ad_pod',
      podId: pod.id,
      title: 'Tanda test',
      durationSec: pod.targetDurationSec,
      scteEmitCueOut: true,
      scteEmitCueIn: true,
      scteEventId: 'TEST-4242',
    },
  ]);
  const expanded = expandProgram(program, {
    assets: state.sources,
    pods: state.ad.pods,
    cues: state.cues,
    metadataConfig: state.metadataConfig,
  });
  const signals = expanded.blocks.filter((b) => b.scte35 && b.scte35.signal !== 'NONE');
  check(
    'expansión: SCTE del bloque ad_pod usa scteEventId',
    signals.length > 0 && signals.every((b) => b.scte35?.eventId === 'TEST-4242'),
    JSON.stringify(signals.map((b) => b.scte35))
  );
  check(
    'expansión: CUE-OUT en el primer ítem y CUE-IN en el último',
    signals.some((b) => b.scte35?.signal === 'CUE-OUT') &&
      signals.some((b) => b.scte35?.signal === 'CUE-IN'),
    JSON.stringify(signals.map((b) => b.scte35?.signal))
  );

  const compiled = compileWith(program);
  const queueSignals = compiled.queue.filter((q) => q.scte35);
  check(
    'compilador: SCTE del bloque ad_pod usa scteEventId',
    queueSignals.length > 0 && queueSignals.every((q) => q.scte35?.eventId === 'TEST-4242'),
    JSON.stringify(queueSignals.map((q) => q.scte35))
  );
}

// 2. Explicit ad_pod with CUE flags off emits no SCTE.
{
  const program = makeProgram(freshId('prog-scte-off'), [
    {
      id: 'item-pod-off',
      itemType: 'ad_pod',
      podId: pod.id,
      title: 'Tanda sin SCTE',
      durationSec: pod.targetDurationSec,
      scteEmitCueOut: false,
      scteEmitCueIn: false,
    },
  ]);
  const compiled = compileWith(program);
  const queueSignals = compiled.queue.filter((q) => q.scte35);
  check(
    'compilador: CUE-OUT/CUE-IN desmarcados no emiten SCTE',
    queueSignals.length === 0,
    JSON.stringify(queueSignals.map((q) => q.scte35))
  );
}

// 3. Compiler respects per-occurrence nodeStates.
const testAsset = baseAsset;
const nodePod = pod;
const nodeAt = 40;
const cueEntry = {
  assetId: testAsset.id,
  segments: [],
  nodes: [
    {
      id: 'node-phase2-test',
      atSec: nodeAt,
      type: 'ad_break' as const,
      podId: nodePod.id,
      durationSec: nodePod.targetDurationSec,
      note: 'Nodo de prueba',
    },
  ],
  hiddenRanges: [],
  updatedAt: now,
};
const cuesWithNode: VodCueMap = { ...state.cues, [testAsset.id]: cueEntry };
const assetsWithNode = state.sources.map((a) =>
  a.id === testAsset.id ? { ...a, status: 'active' as const } : a
);
const podsWithNode = state.ad.pods;

function nodeProgram(nodeEnabled: boolean): ProgramContainer {
  return makeProgram(freshId(nodeEnabled ? 'prog-node-on' : 'prog-node-off'), [
    {
      id: 'item-asset-node',
      itemType: 'asset',
      assetId: testAsset.id,
      title: testAsset.title,
      durationSec: 100,
      inSec: 0,
      outSec: 100,
      nodeStates: { 'node-phase2-test': nodeEnabled },
    },
  ]);
}

{
  const compiledOn = compileWith(nodeProgram(true), cuesWithNode, assetsWithNode, podsWithNode);
  const compiledOff = compileWith(nodeProgram(false), cuesWithNode, assetsWithNode, podsWithNode);
  const nodeItemsOn = compiledOn.queue.filter((q) => q.title.includes('Nodo') || q.id.includes('node-phase2-test'));
  const nodeItemsOff = compiledOff.queue.filter((q) => q.title.includes('Nodo') || q.id.includes('node-phase2-test'));
  const totalOn = compiledOn.queue.reduce((sum, q) => sum + q.durationSec, 0);
  const totalOff = compiledOff.queue.reduce((sum, q) => sum + q.durationSec, 0);

  check(
    'compilador: nodo activo se emite',
    nodeItemsOn.length > 0,
    JSON.stringify(compiledOn.queue.map((q) => `${q.itemType}:${q.title}:${q.durationSec}`))
  );
  check(
    'compilador: nodeStates=false no emite el nodo',
    nodeItemsOff.length === 0,
    JSON.stringify(compiledOff.queue.map((q) => `${q.itemType}:${q.title}:${q.durationSec}`))
  );
  check(
    'compilador: desactivar el nodo reduce el total en su duración real',
    Math.round(totalOn - totalOff) === Math.round(nodePod.items.reduce((s, i) => s + i.durationSec, 0)),
    `on=${totalOn} off=${totalOff}`
  );
}

// 4. recalculateProgram uses expanded totals (nodes + explicit breaks) for the auto slate.
{
  const program = nodeProgram(true);
  const recalculated = recalculateProgram(program, state.metadataConfig.overflowPolicy, {
    assets: assetsWithNode,
    pods: podsWithNode,
    cues: cuesWithNode,
    metadataConfig: state.metadataConfig,
  });
  const expanded = expandProgram(recalculated, {
    assets: assetsWithNode,
    pods: podsWithNode,
    cues: cuesWithNode,
    metadataConfig: state.metadataConfig,
  });
  const expandedManual = expandProgram(
    { ...recalculated, items: recalculated.items.filter((i) => !i.autoGenerated) },
    {
      assets: assetsWithNode,
      pods: podsWithNode,
      cues: cuesWithNode,
      metadataConfig: state.metadataConfig,
    }
  );
  const autoItems = recalculated.items.filter((i) => i.autoGenerated);
  const autoSec = autoItems.reduce((sum, item) => sum + item.durationSec, 0);
  check(
    'recalculate: total expandido cierra en el objetivo',
    Math.abs(expanded.totalSec - recalculated.targetSec) < 0.5,
    `total=${expanded.totalSec} target=${recalculated.targetSec}`
  );
  check(
    'recalculate: auto-slate usa el relleno real, no la suma cruda',
    autoItems.length > 0 && Math.abs(autoSec - expandedManual.fillerSec) < 0.5,
    `${autoSec} vs ${expandedManual.fillerSec}`
  );
  check(
    'recalculate: contentDurationSec incluye contenido + nodos',
    Math.abs(recalculated.contentDurationSec - Math.round(expanded.contentSec + expanded.nodesSec)) <= 1,
    `${recalculated.contentDurationSec} vs ${expanded.contentSec + expanded.nodesSec}`
  );
}

// 4b. A chosen filler asset loops until the free space is fully covered.
{
  const fillerAsset =
    state.sources.find((a) => a.kind === 'slate' && (a.status ?? 'active') === 'active') ??
    state.sources.find((a) => a.kind === 'slate');
  if (!fillerAsset) {
    console.log('SKIP  Relleno: no hay asset slate en el estado.');
  } else {
    const shortFiller: MediaAsset = { ...fillerAsset, durationSec: 20 };
    const program: ProgramContainer = {
      ...makeProgram(freshId('prog-filler'), [
        {
          id: 'item-content',
          itemType: 'asset',
          assetId: baseAsset.id,
          title: baseAsset.title,
          durationSec: 60,
          inSec: 0,
          outSec: 60,
        },
      ]),
      fillerAssetId: fillerAsset.id,
    };
    const recalculated = recalculateProgram(program, state.metadataConfig.overflowPolicy, {
      assets: [baseAsset, shortFiller],
      pods: state.ad.pods,
      cues: {},
      metadataConfig: state.metadataConfig,
    });
    const autoItems = recalculated.items.filter((i) => i.autoGenerated);
    const autoTotal = autoItems.reduce((sum, item) => sum + item.durationSec, 0);
    check(
      'relleno elegido: el activo corto se repite hasta cubrir el hueco',
      autoItems.length > 1 &&
        Math.abs(autoTotal - recalculated.fillerDurationSec) < 0.5 &&
        autoItems.every((item) => item.durationSec <= 20.04),
      JSON.stringify(autoItems.map((item) => item.durationSec))
    );
    check(
      'relleno elegido: todos los bloques usan el activo elegido',
      autoItems.length > 0 && autoItems.every((item) => item.assetId === fillerAsset.id),
      JSON.stringify(autoItems.map((item) => item.assetId))
    );
  }
}

// 5. Explicit slate (Continuidad) counts as a break and is emitted.
{
  const slateAsset =
    state.sources.find((a) => a.kind === 'slate' && (a.status ?? 'active') === 'active') ??
    state.sources.find((a) => a.kind === 'slate');
  if (!slateAsset) {
    console.log('SKIP  Continuidad: no hay asset slate en el estado.');
  } else {
    const program = makeProgram(freshId('prog-slate'), [
      {
        id: 'item-content',
        itemType: 'asset',
        assetId: testAsset.id,
        title: testAsset.title,
        durationSec: 100,
        inSec: 0,
        outSec: 100,
      },
      {
        id: 'item-slate',
        itemType: 'slate',
        assetId: slateAsset.id,
        title: slateAsset.title,
        durationSec: 30,
        inSec: 0,
        outSec: 30,
      },
    ]);
    const expanded = expandProgram(program, {
      assets: state.sources,
      pods: state.ad.pods,
      cues: state.cues,
      metadataConfig: state.metadataConfig,
    });
    const compiled = compileWith(program);
    const slateItems = compiled.queue.filter((q) => q.itemType === 'slate_filler');
    check(
      'expansión: slate explícito cuenta como tandas/slates',
      Math.abs(expanded.breaksSec - 30) < 0.5,
      `breaks=${expanded.breaksSec}`
    );
    check(
      'compilador: slate explícito se emite',
      slateItems.length === 1 && Math.abs(slateItems[0].durationSec - 30) < 0.5,
      JSON.stringify(slateItems.map((q) => `${q.title}:${q.durationSec}`))
    );
  }
}

// 6. Live programs: saving must not change an already-correct auto slate.
{
  console.log('\n--- simulación sobre programas en vivo (sin escribir) ---');
  for (const program of state.programs ?? []) {
    const recalculated = recalculateProgram(program, state.metadataConfig.overflowPolicy, {
      assets: state.sources,
      pods: state.ad.pods,
      cues: state.cues,
      metadataConfig: state.metadataConfig,
    });
    const before = expandProgram(program, {
      assets: state.sources,
      pods: state.ad.pods,
      cues: state.cues,
      metadataConfig: state.metadataConfig,
    });
    const after = expandProgram(recalculated, {
      assets: state.sources,
      pods: state.ad.pods,
      cues: state.cues,
      metadataConfig: state.metadataConfig,
    });
    const autoBefore = program.items
      .filter((i) => i.autoGenerated)
      .reduce((sum, item) => sum + item.durationSec, 0);
    const autoAfter = recalculated.items
      .filter((i) => i.autoGenerated)
      .reduce((sum, item) => sum + item.durationSec, 0);
    console.log(
      `${program.id} total ${before.totalSec}->${after.totalSec}s · filler ${before.fillerSec}->${after.fillerSec}s · auto ${autoBefore}->${autoAfter}s`
    );
    if (autoBefore > 0) {
      check(
        `${program.id}: auto-slate existente se mantiene`,
        Math.abs(autoAfter - autoBefore) < 0.5,
        `${autoBefore} -> ${autoAfter}`
      );
    }
    if (before.fillerSec < 0.5) {
      check(
        `${program.id}: programa ya cerrado sigue cerrado`,
        Math.abs(after.fillerSec) < 0.5,
        `filler ${after.fillerSec}s`
      );
    }
  }
}

console.log(`\nRESULT: ${fail === 0 ? 'PASS' : 'FAIL'}  (${pass} pass, ${fail} fail)`);
process.exit(fail === 0 ? 0 : 1);
