import type {
  InterruptCluster,
  PlayoutQueueItem,
  PlayoutTransition,
} from '../types/playout';

/**
 * Fundido a negro (dip to black) por interrupción.
 *
 * Regla central: el dip pertenece al GRUPO CONTIGUO de interrupciones, no a
 * cada bloque. Una tanda seguida de una imagen de planta comparten una sola
 * entrada y una sola salida; nunca hay un dip entre ellas. Así el operador no
 * tiene que acordarse de apagar un fundido intermedio.
 */

export const FADE_MIN_MS = 200;
export const FADE_MAX_MS = 1000;
export const FADE_DEFAULT_MS = 500;
export const FADE_STEP_MS = 50;

/** Opciones que se muestran en los inspectores. */
export const FADE_OPTIONS_MS = [0, 200, 300, 500, 750, 1000] as const;

/**
 * Normaliza el valor de un control de fundido. 0 (o negativo) significa corte
 * duro; cualquier otro valor se acota al rango soportado.
 */
export function normalizeFadeMs(raw: unknown): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return 0;
  const clamped = Math.min(FADE_MAX_MS, Math.max(FADE_MIN_MS, value));
  return Math.round(clamped / FADE_STEP_MS) * FADE_STEP_MS;
}

/**
 * Agrupa la cola en grupos contiguos de interrupción. Un ítem sin `blockId`
 * es contenido y corta el grupo. El fade del grupo es el mayor de sus bloques:
 * si el operador configuró 0,5 s en la tanda y nada en la planta, el grupo
 * entero usa 0,5 s una sola vez por punta.
 */
export function buildInterruptClusters(queue: PlayoutQueueItem[]): InterruptCluster[] {
  const clusters: InterruptCluster[] = [];
  let i = 0;
  while (i < queue.length) {
    const item = queue[i];
    if (!item.blockId) {
      i += 1;
      continue;
    }
    let j = i;
    while (j + 1 < queue.length && queue[j + 1].blockId) j += 1;
    let fadeMs = 0;
    const blockIds: string[] = [];
    for (let k = i; k <= j; k += 1) {
      const member = queue[k];
      fadeMs = Math.max(fadeMs, normalizeFadeMs(member.fadeMs));
      if (member.blockId && !blockIds.includes(member.blockId)) blockIds.push(member.blockId);
    }
    clusters.push({
      startSecOfDay: queue[i].startSecOfDay,
      endSecOfDay: queue[j].endSecOfDay,
      fadeMs,
      blockIds,
    });
    i = j + 1;
  }
  return clusters;
}

/**
 * Convierte grupos de interrupción en rampas de fundido sobre el CONTENIDO.
 * El fundido no se aplica dentro de la tanda/slate: el clip anterior sale a
 * negro antes del corte (to_black) y el clip siguiente entra desde negro
 * después del corte (from_black). Se omite el borde que coincide con el
 * principio o el final de la cola (no hay contenido al otro lado).
 *
 * Nunca se emite un dip en el empalme entre dos bloques del mismo grupo: eso es
 * justo lo que el operador pidió evitar entre una tanda y la imagen de planta.
 */
export function transitionsFromClusters(
  clusters: InterruptCluster[],
  queue: PlayoutQueueItem[]
): PlayoutTransition[] {
  const head = queue[0];
  const tail = queue[queue.length - 1];
  const clusterAtHead = (cluster: InterruptCluster) =>
    Boolean(head?.blockId) && head.startSecOfDay === cluster.startSecOfDay;
  const clusterAtTail = (cluster: InterruptCluster) =>
    Boolean(tail?.blockId) && tail.endSecOfDay === cluster.endSecOfDay;

  const transitions: PlayoutTransition[] = [];
  for (const cluster of clusters) {
    if (cluster.fadeMs <= 0) continue;
    // Clip que entra a la tanda/slate: se va a negro antes del corte.
    if (!clusterAtHead(cluster)) {
      transitions.push({
        atSecOfDay: cluster.startSecOfDay,
        fadeMs: cluster.fadeMs,
        dir: 'to_black',
        blockIds: [...cluster.blockIds],
      });
    }
    // Clip que sale de la tanda/slate: aparece desde negro después del corte.
    if (!clusterAtTail(cluster)) {
      transitions.push({
        atSecOfDay: cluster.endSecOfDay,
        fadeMs: cluster.fadeMs,
        dir: 'from_black',
        blockIds: [...cluster.blockIds],
      });
    }
  }
  return transitions.sort((a, b) => a.atSecOfDay - b.atSecOfDay || (a.dir === 'to_black' ? -1 : 1));
}

/**
 * Opacidad (0 transparente, 1 negro pleno) del velo en un instante dado.
 *
 * `fadeMs` es la duración de UNA rampa: la salida a negro termina en el corte
 * y la entrada desde negro empieza en el corte. El material aparece y
 * desaparece en negro pleno, no se atenúa.
 */
export function fadeLevelAt(
  transitions: Array<{ atMs: number; fadeMs: number; dir: 'to_black' | 'from_black' }>,
  nowMs: number
): number {
  let level = 0;
  for (const transition of transitions) {
    const span = Math.max(0, transition.fadeMs);
    if (span <= 0) continue;
    const from = transition.dir === 'to_black' ? transition.atMs - span : transition.atMs;
    const to = transition.dir === 'to_black' ? transition.atMs : transition.atMs + span;
    if (nowMs < from || nowMs > to) continue;
    const progress = Math.min(1, Math.max(0, (nowMs - from) / span));
    level = Math.max(level, transition.dir === 'to_black' ? progress : 1 - progress);
  }
  return level;
}
