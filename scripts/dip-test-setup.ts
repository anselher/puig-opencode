/**
 * Monta un programa de prueba de 5 min con una tanda (dip 0,5 s) para verificar
 * el fundido a negro en el player. Deja el estado en la parrilla; el script
 * dip-test-cleanup.ts lo retira.
 *
 *   node dip-test-setup.ts
 */
import { getWorkspaceState, saveProgramContainer, saveGridSlots } from './server/playoutStore.ts';
import { getChannelClockParts } from './src/utils/channelClock.ts';

const state = getWorkspaceState();
const clock = getChannelClockParts(state.metadataConfig.channelTimezone, new Date());
const startMin = Math.ceil((clock.secOfDay + 120) / 300) * 5;
const hh = String(Math.floor(startMin / 60) % 24).padStart(2, '0');
const mm = String(startMin % 60).padStart(2, '0');

const CONTENT = 'asset-d1f220aa'; // 5Mas Volumen-1 (984 s)
const POD = 'pod-45503'; // Tanda ads 1 · 180 s

const program = {
  id: 'prog-dip-test',
  title: 'Prueba fundido a negro',
  category: 'Test',
  rating: 'G' as const,
  targetMinutes: 5,
  targetSec: 300,
  notes: 'Temporal: verifica el dip por interrupción.',
  items: [
    {
      id: 'dip-content-a',
      itemType: 'asset' as const,
      assetId: CONTENT,
      title: '5Mas Volumen-1 (entrada)',
      durationSec: 30,
      inSec: 100,
      outSec: 130,
    },
    {
      id: 'dip-pod',
      itemType: 'ad_pod' as const,
      podId: POD,
      title: 'Tanda ads 1',
      durationSec: 180,
      fadeMs: 500,
      scteEmitCueOut: true,
      scteEmitCueIn: true,
    },
    {
      id: 'dip-content-b',
      itemType: 'asset' as const,
      assetId: CONTENT,
      title: '5Mas Volumen-1 (salida)',
      durationSec: 90,
      inSec: 400,
      outSec: 490,
    },
  ],
  contentDurationSec: 0,
  fillerDurationSec: 0,
  overflowSec: 0,
  resolutionMode: 'exact' as const,
  updatedAt: new Date().toISOString(),
};

saveProgramContainer(program as never);

const slot = {
  id: 'slot-dip-test',
  startTime: `${hh}:${mm}`,
  endTime: '',
  startMin,
  endMin: startMin + 5,
  durationMin: 5,
  programId: program.id,
  programTitle: program.title,
  category: program.category,
  rating: program.rating,
  notes: 'Temporal: verifica el dip',
};

const next = saveGridSlots([slot] as never, 'dip-test');
const schedule = next.schedule;

console.log(
  JSON.stringify(
    {
      now: clock.secOfDay,
      slot: `${hh}:${mm}`,
      startSecOfDay: startMin * 60,
      items: schedule.queue.length,
      clusters: schedule.interruptClusters,
      transitions: schedule.transitions,
      queue: schedule.queue.map((item) => ({
        t: item.itemType,
        title: item.title,
        start: item.startSecOfDay,
        end: item.endSecOfDay,
        blockId: item.blockId ?? null,
        fadeMs: item.fadeMs ?? null,
      })),
    },
    null,
    1
  )
);
