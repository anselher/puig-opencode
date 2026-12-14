/**
 * Comprobación del fundido a negro por grupo contiguo.
 *
 *   npx tsx scripts/test-transitions.ts
 *
 * Escenario clave: tanda SCTE ON seguida de imagen de planta SCTE OFF. Debe
 * haber UN grupo, con una entrada y una salida, y NINGÚN dip entre los bloques.
 */
import {
  buildInterruptClusters,
  fadeLevelAt,
  normalizeFadeMs,
  transitionsFromClusters,
} from '../src/utils/transitions.ts';
import type { PlayoutQueueItem } from '../src/types/playout.ts';

const item = (over: Partial<PlayoutQueueItem>): PlayoutQueueItem => ({
  index: 0,
  id: 'x',
  gridSlotId: 's',
  programId: 'p',
  programTitle: 'P',
  itemType: 'ad_creative',
  title: 't',
  assetId: 'a',
  slug: 's',
  filePath: '',
  inSec: 0,
  outSec: 10,
  durationSec: 10,
  startClock: '',
  endClock: '',
  startSecOfDay: 0,
  endSecOfDay: 10,
  rating: 'G',
  ...over,
});

// Contenido 0-100 · tanda ON 100-160 (0,5 s) · planta OFF 160-170 · contenido 170-300.
const queue: PlayoutQueueItem[] = [
  item({ id: 'c1', startSecOfDay: 0, endSecOfDay: 100 }),
  item({ id: 'a1', blockId: 'pod-on', fadeMs: 500, startSecOfDay: 100, endSecOfDay: 130 }),
  item({ id: 'a2', blockId: 'pod-on', fadeMs: 500, startSecOfDay: 130, endSecOfDay: 160 }),
  item({ id: 'p1', blockId: 'pod-off', startSecOfDay: 160, endSecOfDay: 170 }),
  item({ id: 'c2', startSecOfDay: 170, endSecOfDay: 300 }),
];

const clusters = buildInterruptClusters(queue);
if (clusters.length !== 1) throw new Error(`Esperaba 1 grupo contiguo, hay ${clusters.length}`);
if (clusters[0].startSecOfDay !== 100 || clusters[0].endSecOfDay !== 170) {
  throw new Error('El grupo debe ir de la entrada de la tanda al final de la planta');
}
if (clusters[0].fadeMs !== 500) throw new Error('El grupo debe tomar el mayor fade de sus bloques');

const transitions = transitionsFromClusters(clusters, queue);
if (transitions.length !== 4) throw new Error(`Esperaba 4 rampas (2 por punta), hay ${transitions.length}`);
if (transitions[0].atSecOfDay !== 100 || transitions[0].dir !== 'to_black') {
  throw new Error('La entrada del grupo debe fundir a negro en 100');
}
if (transitions[1].atSecOfDay !== 100 || transitions[1].dir !== 'from_black') {
  throw new Error('La entrada debe recuperar imagen en 100');
}
if (transitions[2].atSecOfDay !== 170 || transitions[2].dir !== 'to_black') {
  throw new Error('La salida del grupo debe fundir a negro en 170');
}
if (transitions[3].atSecOfDay !== 170 || transitions[3].dir !== 'from_black') {
  throw new Error('La salida debe recuperar imagen en 170');
}
// Ningún dip en el empalme 160 entre ON y OFF.
if (transitions.some((t) => t.atSecOfDay === 160)) {
  throw new Error('No puede haber dip entre dos bloques pegados');
}

const parsed = transitions.map((t) => ({ atMs: t.atSecOfDay * 1000, fadeMs: t.fadeMs, dir: t.dir }));
const expectLevel = (ms: number, expected: number) => {
  const level = fadeLevelAt(parsed, ms);
  if (Math.abs(level - expected) > 0.001) {
    throw new Error(`Nivel en ${ms}ms: esperaba ${expected}, dio ${level}`);
  }
};
expectLevel(99500, 0);
expectLevel(99750, 0.5);
expectLevel(100000, 1);
expectLevel(100250, 0.5);
expectLevel(100500, 0);
expectLevel(101000, 0);
expectLevel(159500, 0); // dentro del material, sin velo
expectLevel(169750, 0.5);
expectLevel(170000, 1);
expectLevel(170250, 0.5);
expectLevel(170500, 0);
expectLevel(170600, 0);

// Dos grupos separados por contenido: cuatro rampas.
const split: PlayoutQueueItem[] = [
  item({ id: 'c1', startSecOfDay: 0, endSecOfDay: 100 }),
  item({ id: 'a1', blockId: 'pod-a', fadeMs: 300, startSecOfDay: 100, endSecOfDay: 130 }),
  item({ id: 'c2', startSecOfDay: 130, endSecOfDay: 200 }),
  item({ id: 'b1', blockId: 'pod-b', fadeMs: 300, startSecOfDay: 200, endSecOfDay: 230 }),
  item({ id: 'c3', startSecOfDay: 230, endSecOfDay: 300 }),
];
const splitClusters = buildInterruptClusters(split);
const splitTransitions = transitionsFromClusters(splitClusters, split);
if (splitClusters.length !== 2) throw new Error('Dos bloques separados son dos grupos');
if (splitTransitions.length !== 8) throw new Error('Dos grupos separados son ocho rampas');

// Sin fade configurado no hay velo.
const hard = split.map((entry) => ({ ...entry, fadeMs: 0 }));
if (transitionsFromClusters(buildInterruptClusters(hard), hard).length !== 0) {
  throw new Error('Sin fade no puede haber rampas');
}

// Un bloque al principio de la cola no genera rampas de entrada (no hay contenido antes).
const atHead: PlayoutQueueItem[] = [
  item({ id: 'a1', blockId: 'pod-a', fadeMs: 500, startSecOfDay: 0, endSecOfDay: 30 }),
  item({ id: 'c1', startSecOfDay: 30, endSecOfDay: 100 }),
];
const headTransitions = transitionsFromClusters(buildInterruptClusters(atHead), atHead);
if (headTransitions.length !== 2) throw new Error('En la cabecera solo corresponde el dip de salida');
if (headTransitions.some((t) => t.atSecOfDay !== 30)) {
  throw new Error('Las rampas de cabecera deben caer en el final del bloque');
}

// Normalización del control.
if (normalizeFadeMs(0) !== 0) throw new Error('0 debe ser corte duro');
if (normalizeFadeMs(-100) !== 0) throw new Error('Negativo debe ser corte duro');
if (normalizeFadeMs(120) !== 200) throw new Error('Debe acotarse al mínimo');
if (normalizeFadeMs(5000) !== 1000) throw new Error('Debe acotarse al máximo');

console.log('OK · grupos', clusters.length, '· rampas', transitions.length);
