import type { CueNode, HiddenRange, VirtualSegment, VodCueEntry } from '../types/playout';

/**
 * Modelo de partición de un clip.
 *
 * La fuente de verdad es una LISTA DE FRONTERAS (N+1 valores): la primera es 0
 * y la última la duración del archivo. Los segmentos son derivados:
 *
 *   segmento i = [frontera[i], frontera[i+1])
 *
 * Así es imposible que dos segmentos se solapen o dejen un hueco, y mover una
 * frontera mueve a la vez el `out` del segmento anterior y el `in` del
 * siguiente: no existen dos números que puedan divergir.
 */

export const PARTITION_MIN_LEN = 1;
const EPS = 0.002;

export const roundMs = (n: number) => Math.round(n * 1000) / 1000;

export function normalizeGrid(grid: number | undefined): number {
  const value = Number(grid);
  return Number.isFinite(value) && value >= 0.5 ? value : 4;
}

/** Distancia (en segundos) a la frontera de rejilla más cercana. */
export function gridDelta(sec: number, grid = 4): number {
  const size = normalizeGrid(grid);
  const mod = ((sec % size) + size) % size;
  return Math.min(mod, size - mod);
}

export function isOnGrid(sec: number, grid = 4, tol = 0.02): boolean {
  return gridDelta(sec, grid) <= tol;
}

export function snapToGrid(sec: number, grid = 4): number {
  const size = normalizeGrid(grid);
  return roundMs(Math.round(sec / size) * size);
}

export interface MoveBoundaryOptions {
  grid?: number;
  snap?: boolean;
  minLen?: number;
}

/**
 * Mueve una sola frontera interna manteniéndola entre sus vecinas (mínimo de
 * duración por segmento). Con `snap`, el valor se pega a la rejilla si la
 * rejilla cae dentro del tramo permitido. Devuelve una lista nueva; no toca la
 * original. El índice 0 y el último son los extremos del clip y no se mueven.
 */
export function moveBoundary(
  bounds: number[],
  index: number,
  rawValue: number,
  options: MoveBoundaryOptions = {}
): number[] {
  if (!Array.isArray(bounds) || index <= 0 || index >= bounds.length - 1) return bounds;
  const minLen = Number.isFinite(options.minLen) ? Math.max(0.001, options.minLen as number) : PARTITION_MIN_LEN;
  const min = bounds[index - 1] + minLen;
  const max = bounds[index + 1] - minLen;
  const base = Number.isFinite(rawValue) ? rawValue : bounds[index];
  let value = Math.max(min, Math.min(max, base));
  if (options.snap) {
    const snapped = snapToGrid(value, normalizeGrid(options.grid));
    if (snapped >= min && snapped <= max) value = snapped;
  }
  const next = [...bounds];
  next[index] = roundMs(value);
  return next;
}

/**
 * Lleva todas las fronteras internas a la rejilla sin invadir a la vecina. Si
 * dos fronteras caen en el mismo punto de rejilla, `normalizeBoundaries`
 * elimina la sobrante al aplicarse.
 */
export function alignBoundariesToGrid(bounds: number[], grid = 4): number[] {
  const next = [...bounds];
  for (let i = 1; i < next.length - 1; i++) {
    const snapped = snapToGrid(next[i], grid);
    const lower = next[i - 1] + PARTITION_MIN_LEN;
    const upper = next[i + 1] - PARTITION_MIN_LEN;
    next[i] = roundMs(Math.max(lower, Math.min(upper, snapped)));
  }
  return next;
}

/**
 * Normaliza una lista de fronteras: ordena, recorta al rango [0, duración],
 * elimina duplicados y garantiza un mínimo de duración por segmento.
 * Siempre devuelve al menos [0, duración].
 */
export function normalizeBoundaries(raw: number[], duration: number): number[] {
  const dur = Math.max(PARTITION_MIN_LEN, roundMs(Number(duration) || 0));
  const values = (Array.isArray(raw) ? raw : [])
    .map((value) => Number(value))
    .filter((value) => Number.isFinite(value))
    .map((value) => roundMs(Math.min(dur, Math.max(0, value))))
    .sort((a, b) => a - b);

  const out: number[] = [0];
  for (const value of values) {
    if (value - out[out.length - 1] >= PARTITION_MIN_LEN) out.push(value);
  }
  const last = out[out.length - 1];
  if (last !== dur) {
    if (dur - last >= PARTITION_MIN_LEN) out.push(dur);
    else out[out.length - 1] = dur;
  }
  if (out.length < 2) out.push(dur);
  return out;
}

/**
 * Deriva las fronteras a partir de segmentos clásicos. Devuelve `null` si los
 * segmentos no forman una partición exacta del clip (huecos, solapes o
 * extremos distintos de 0/duración): en ese caso NO se inventa nada.
 */
export function boundariesFromSegments(
  segments: VirtualSegment[] | undefined,
  duration: number
): number[] | null {
  if (!segments || segments.length === 0) return null;
  const dur = roundMs(Number(duration) || 0);
  if (dur < PARTITION_MIN_LEN) return null;
  const sorted = [...segments].sort((a, b) => a.inSec - b.inSec);
  if (Math.abs(sorted[0].inSec) > EPS) return null;
  if (Math.abs(sorted[sorted.length - 1].outSec - dur) > EPS) return null;
  for (let i = 1; i < sorted.length; i++) {
    if (Math.abs(sorted[i].inSec - sorted[i - 1].outSec) > EPS) return null;
  }
  return normalizeBoundaries(
    sorted.map((segment) => segment.outSec),
    dur
  );
}

/**
 * Deriva los segmentos desde las fronteras, conservando id, etiqueta y tipo de
 * los segmentos anteriores cuando la correspondencia es inequívoca.
 */
export function segmentsFromBoundaries(
  bounds: number[],
  previous?: VirtualSegment[]
): VirtualSegment[] {
  const list = bounds.length >= 2 ? bounds : [0, PARTITION_MIN_LEN];
  const prev = Array.isArray(previous) ? previous : [];
  const total = list.length - 1;
  const sameShape = prev.length === total;
  const used = new Set<number>();
  const out: VirtualSegment[] = [];

  for (let i = 0; i < total; i++) {
    const inSec = roundMs(list[i]);
    const outSec = roundMs(list[i + 1]);
    const mid = (inSec + outSec) / 2;

    let index = -1;
    if (sameShape) {
      index = i;
    } else {
      index = prev.findIndex(
        (segment, j) => !used.has(j) && mid > segment.inSec - EPS && mid < segment.outSec + EPS
      );
      if (index < 0) {
        index = prev.findIndex((segment, j) => !used.has(j) && Math.abs(segment.inSec - inSec) < 0.5);
      }
    }
    const source = index >= 0 ? prev[index] : undefined;
    if (index >= 0) used.add(index);

    out.push({
      id: source?.id ?? `seg-${Math.round(inSec * 1000)}-${i}`,
      label: source?.label?.trim() || `Parte ${i + 1}`,
      inSec,
      outSec,
      kind: source?.kind ?? 'episode_part',
      locked: source?.locked,
      notes: source?.notes,
    });
  }

  // Si una etiqueta se repite (un segmento que se partió en dos), se numera.
  const seen = new Map<string, number>();
  for (let i = 0; i < out.length; i++) {
    const count = (seen.get(out[i].label) ?? 0) + 1;
    seen.set(out[i].label, count);
    if (count > 1) out[i].label = `${out[i].label} · ${count}`;
  }
  return out;
}

/**
 * Ajusta el número de divisiones partiendo el segmento más largo o fusionando
 * el más corto. Nunca recalcula las fronteras existentes: insertar una división
 * no mueve las demás.
 */
export function resizePartition(
  bounds: number[],
  segmentCount: number,
  minLen = PARTITION_MIN_LEN
): number[] {
  const next = normalizeBoundaries(bounds, bounds[bounds.length - 1] ?? 0);
  const target = Math.max(2, Math.min(65, Math.round(segmentCount) + 1));

  while (next.length < target) {
    let bestIndex = 0;
    let bestLen = -Infinity;
    for (let i = 0; i < next.length - 1; i++) {
      const len = next[i + 1] - next[i];
      if (len > bestLen) {
        bestLen = len;
        bestIndex = i;
      }
    }
    if (bestLen < minLen * 2) break;
    next.splice(bestIndex + 1, 0, roundMs((next[bestIndex] + next[bestIndex + 1]) / 2));
  }

  while (next.length > target && next.length > 2) {
    let bestIndex = -1;
    let bestLen = Infinity;
    for (let i = 0; i <= next.length - 3; i++) {
      const len = next[i + 1] - next[i];
      if (len < bestLen) {
        bestLen = len;
        bestIndex = i;
      }
    }
    if (bestIndex < 0) break;
    next.splice(bestIndex + 1, 1);
  }

  return next;
}

export type PartitionIssueCode =
  | 'no_partition'
  | 'uncovered'
  | 'off_grid'
  | 'hidden_off_boundary'
  | 'hidden_off_grid'
  | 'hidden_out_of_range'
  | 'overlap'
  | 'gap'
  | 'node_off_grid'
  | 'node_on_boundary'
  | 'program_trim_mismatch';

export interface PartitionIssue {
  code: PartitionIssueCode;
  severity: 'info' | 'warn' | 'error';
  atSec?: number;
  message: string;
}

export interface PartitionAssetInfo {
  id?: string;
  title?: string;
  durationSec: number;
  segmentDurationSec?: number;
}

/**
 * Diagnóstico de la capitulación de un clip. No modifica nada: solo describe
 * qué está fuera de norma y cuánto costaría en re-encode.
 */
export function validateCueEntry(
  asset: PartitionAssetInfo,
  entry: VodCueEntry | undefined
): PartitionIssue[] {
  const issues: PartitionIssue[] = [];
  const grid = normalizeGrid(asset.segmentDurationSec);
  const duration = roundMs(Number(asset.durationSec) || 0);
  const segments = entry?.segments ?? [];
  const bounds = entry?.boundaries?.length ? entry.boundaries : null;
  const hidden = entry?.hiddenRanges ?? [];
  const nodes = entry?.nodes ?? [];

  if (duration >= PARTITION_MIN_LEN && !bounds && segments.length === 0) {
    if (duration > 300) {
      issues.push({
        code: 'no_partition',
        severity: 'warn',
        message: 'Sin capitulación: cualquier programa tendrá que cortar a mano (corte fuera de rejilla).',
      });
    }
  }

  if (bounds) {
    if (Math.abs(bounds[0]) > EPS || Math.abs(bounds[bounds.length - 1] - duration) > EPS) {
      issues.push({
        code: 'uncovered',
        severity: 'error',
        message: `La partición cubre ${bounds[0]}–${bounds[bounds.length - 1]}s pero el clip dura ${duration}s.`,
      });
    }
    for (let i = 1; i < bounds.length - 1; i++) {
      const delta = gridDelta(bounds[i], grid);
      if (delta > 0.02) {
        const baked = (entry?.baked ?? []).some((value) => Math.abs(value - bounds[i]) <= 0.02);
        issues.push({
          code: 'off_grid',
          severity: baked ? 'info' : 'warn',
          atSec: bounds[i],
          message: baked
            ? `Frontera en ${bounds[i]}s horneada: ${delta.toFixed(3)}s fuera de rejilla, se re-encodea una vez y queda en caché.`
            : `Frontera en ${bounds[i]}s: ${delta.toFixed(3)}s fuera de la rejilla de ${grid}s (re-encodeará al emitir).`,
        });
      }
    }
  } else if (segments.length > 0) {
    const sorted = [...segments].sort((a, b) => a.inSec - b.inSec);
    for (let i = 1; i < sorted.length; i++) {
      const delta = sorted[i].inSec - sorted[i - 1].outSec;
      if (delta > EPS) {
        issues.push({
          code: 'gap',
          severity: 'warn',
          atSec: sorted[i].inSec,
          message: `Hueco de ${delta.toFixed(3)}s entre "${sorted[i - 1].label}" y "${sorted[i].label}".`,
        });
      } else if (delta < -EPS) {
        issues.push({
          code: 'overlap',
          severity: 'error',
          atSec: sorted[i].inSec,
          message: `Solape de ${Math.abs(delta).toFixed(3)}s entre "${sorted[i - 1].label}" y "${sorted[i].label}".`,
        });
      }
    }
  }

  for (const range of hidden) {
    if (range.endSec > duration + EPS || range.startSec < -EPS) {
      issues.push({
        code: 'hidden_out_of_range',
        severity: 'error',
        atSec: range.startSec,
        message: `Tramo oculto ${range.startSec}–${range.endSec}s fuera del clip (${duration}s).`,
      });
      continue;
    }
    if (!bounds) continue;
    const snappedStart = gridDelta(range.startSec, grid) <= 0.02;
    const snappedEnd = gridDelta(range.endSec, grid) <= 0.02 || Math.abs(range.endSec - duration) <= 0.02;
    if (!snappedStart || !snappedEnd) {
      issues.push({
        code: 'hidden_off_grid',
        severity: 'warn',
        atSec: range.startSec,
        message: `Tramo oculto ${range.startSec}–${range.endSec}s: alguno de sus bordes no cae en la rejilla de ${grid}s (corte re-encodeado).`,
      });
      continue;
    }
    const onBoundary =
      bounds.some((b) => Math.abs(b - range.startSec) <= 0.02) &&
      (bounds.some((b) => Math.abs(b - range.endSec) <= 0.02) || Math.abs(range.endSec - duration) <= 0.02);
    if (!onBoundary) {
      issues.push({
        code: 'hidden_off_boundary',
        severity: 'info',
        atSec: range.startSec,
        message: `Tramo oculto ${range.startSec}–${range.endSec}s está dentro de un capítulo: corta en rejilla y no re-encodea.`,
      });
    }
  }

  for (const node of nodes) {
    const delta = gridDelta(node.atSec, grid);
    const boundaryHere = bounds?.find((b) => Math.abs(b - node.atSec) <= 0.02);
    const bakedHere =
      boundaryHere !== undefined &&
      (entry?.baked ?? []).some((value) => Math.abs(value - boundaryHere) <= 0.02);
    if (delta > 0.02 && !bakedHere) {
      issues.push({
        code: 'node_off_grid',
        severity: 'info',
        atSec: node.atSec,
        message: `Nodo en ${node.atSec}s: ${delta.toFixed(3)}s fuera de rejilla.`,
      });
    }
    if (bounds && boundaryHere !== undefined) {
      issues.push({
        code: 'node_on_boundary',
        severity: 'info',
        atSec: node.atSec,
        message: bakedHere
          ? `Nodo en ${node.atSec}s coincide con una frontera horneada: emite si el programa usa el clip completo; si usa el capítulo, el corte lo ocupa el bloque.`
          : `Nodo en ${node.atSec}s cae en una frontera de capítulo: emite si el programa usa el clip completo; si usa el capítulo, el corte lo ocupa el bloque.`,
      });
    }
  }

  return issues;
}

/**
 * Ancla de nodos a fronteras.
 *
 * Un nodo anclado no guarda su posición "de verdad": la hereda de la frontera
 * `boundaries[boundaryIndex]`. Así mover una frontera en el editor mueve el
 * corte a la vez y el nodo nunca queda a medio camino entre dos capítulos.
 */

/** Índice de frontera interior más cercano (excluye los extremos del clip). */
export function nearestBoundaryIndex(
  atSec: number,
  bounds: number[] | null | undefined,
  toleranceSec = 0.5
): number | null {
  if (!bounds || bounds.length < 3) return null;
  let best: number | null = null;
  let bestDelta = Infinity;
  for (let i = 1; i < bounds.length - 1; i += 1) {
    const delta = Math.abs(bounds[i] - atSec);
    if (delta < bestDelta) {
      bestDelta = delta;
      best = i;
    }
  }
  return best !== null && bestDelta <= toleranceSec ? best : null;
}

/** Posición efectiva de un nodo: la frontera si está anclado; si no, `atSec`. */
export function resolveNodeAtSec(node: CueNode, bounds?: number[] | null): number {
  if (
    node.boundaryIndex != null &&
    Number.isInteger(node.boundaryIndex) &&
    bounds &&
    bounds[node.boundaryIndex] != null
  ) {
    return roundMs(bounds[node.boundaryIndex]);
  }
  return roundMs(node.atSec);
}

/**
 * Reubica los nodos anclados sobre sus fronteras actuales. Si el ancla ya no
 * existe (se fusionaron divisiones), el nodo queda libre en su última posición
 * conocida en lugar de desaparecer.
 */
export function syncAnchoredNodes(nodes: CueNode[], bounds: number[]): CueNode[] {
  return nodes.map((node) => {
    if (node.boundaryIndex == null) return node;
    const valid =
      Number.isInteger(node.boundaryIndex) &&
      node.boundaryIndex > 0 &&
      node.boundaryIndex < bounds.length - 1;
    if (!valid) {
      const { boundaryIndex: _drop, ...rest } = node;
      return rest;
    }
    return { ...node, atSec: roundMs(bounds[node.boundaryIndex]) };
  });
}

/** Filtra los tramos ocultos que caen dentro de [inSec, outSec]. */
export function hiddenWithin(
  hiddenRanges: HiddenRange[] | undefined,
  inSec: number,
  outSec: number
): HiddenRange[] {
  return (hiddenRanges ?? []).filter(
    (range) => range.endSec > inSec + EPS && range.startSec < outSec - EPS
  );
}
