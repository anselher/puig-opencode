import {
  findClipStretchLimit,
  findProgramSegmentOverlaps,
  findSegmentOverlaps,
  insertSegmentWithoutOverlap,
} from '../src/utils/segments.ts';
import type { ProgramSlotItem, VirtualSegment, VodCueMap } from '../src/types/playout.ts';

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) {
    pass += 1;
    console.log(`PASS  ${name}`);
  } else {
    fail += 1;
    console.log(`FAIL  ${name}${detail === undefined ? '' : ` → ${JSON.stringify(detail)}`}`);
  }
}

const seg = (id: string, inSec: number, outSec: number): VirtualSegment => ({
  id,
  label: id,
  inSec,
  outSec,
  kind: 'episode_part',
});

const ranges = (list: VirtualSegment[]) => list.map((s) => `${s.id}:${s.inSec}-${s.outSec}`);

// Split at the start: keep both parts.
{
  const result = insertSegmentWithoutOverlap([seg('old', 0, 100)], seg('new', 50, 100));
  check(
    'insertar al final de un segmento conserva el resto',
    JSON.stringify(ranges(result)) === JSON.stringify(['old:0-50', 'new:50-100']),
    ranges(result)
  );
}

// Split in the middle: left + new + right.
{
  const result = insertSegmentWithoutOverlap([seg('old', 0, 100)], seg('new', 20, 80));
  check(
    'insertar en medio parte el segmento en dos',
    JSON.stringify(ranges(result)) === JSON.stringify(['old:0-20', 'new:20-80', 'old-b:80-100']),
    ranges(result)
  );
}

// Replace the whole span.
{
  const result = insertSegmentWithoutOverlap([seg('old', 30, 60)], seg('new', 20, 80));
  check(
    'un rango que cubre el segmento lo reemplaza',
    JSON.stringify(ranges(result)) === JSON.stringify(['new:20-80']),
    ranges(result)
  );
}

// Disjoint stays untouched.
{
  const result = insertSegmentWithoutOverlap([seg('old', 0, 50)], seg('new', 50, 100));
  check(
    'segmentos contiguos no generan recortes',
    JSON.stringify(ranges(result)) === JSON.stringify(['old:0-50', 'new:50-100']),
    ranges(result)
  );
}

// The user's case: Seg 6 [2328.737,2628.737] on top of Seg 7 [2328.737,2922.616].
{
  const result = insertSegmentWithoutOverlap(
    [seg('seg-51582', 2328.737, 2922.616)],
    seg('seg-13067', 2328.737, 2628.737)
  );
  check(
    'el caso Seg 6/Seg 7 queda sin solape y sin perder el resto',
    JSON.stringify(ranges(result)) ===
      JSON.stringify(['seg-13067:2328.737-2628.737', 'seg-51582:2628.737-2922.616']),
    ranges(result)
  );
}

// Overlap detector catches the same case.
{
  const overlaps = findSegmentOverlaps([
    seg('seg-13067', 2328.737, 2628.737),
    seg('seg-51582', 2328.737, 2922.616),
  ]);
  check('detecta el solape de Seg 6 y Seg 7', overlaps.length === 1, overlaps.length);
}

// No false positives on contiguous segments.
{
  const overlaps = findSegmentOverlaps([seg('a', 0, 50), seg('b', 50, 100)]);
  check('no marca contiguos como solape', overlaps.length === 0, overlaps.length);
}

// === Paso 4: stretch limit + program overlaps ==============================

const cues: VodCueMap = {
  'asset-1': {
    assetId: 'asset-1',
    segments: [seg('s1', 0, 100), seg('s2', 100, 200), seg('s3', 200, 300)],
    nodes: [],
    updatedAt: '2026-12-06T00:00:00.000Z',
  },
};

const item = (
  id: string,
  segmentId: string,
  inSec: number,
  outSec: number
): ProgramSlotItem => ({
  id,
  itemType: 'virtual_segment',
  assetId: 'asset-1',
  segmentId,
  title: id,
  durationSec: outSec - inSec,
  inSec,
  outSec,
});

// Contiguous segments: stretching is blocked at the next start.
{
  const limit = findClipStretchLimit(
    [item('a', 's1', 0, 100), item('b', 's2', 100, 200)],
    'a',
    300,
    cues
  );
  check(
    'el estirado se detiene al inicio del siguiente segmento',
    limit?.maxOutSec === 100 && limit?.nextTitle === 'b',
    limit
  );
}

// A visible gap can be filled up to the next block.
{
  const limit = findClipStretchLimit(
    [item('a', 's1', 0, 100), item('b', 's2', 150, 250)],
    'a',
    300,
    cues
  );
  check('con hueco, el estirado llega hasta el siguiente bloque', limit?.maxOutSec === 150, limit);
}

// Last block of the clip: the asset end is the limit.
{
  const limit = findClipStretchLimit([item('a', 's1', 0, 100)], 'a', 300, cues);
  check('sin siguiente bloque, el tope es el final del clip', limit?.maxOutSec === 300, limit);
}

// A jump back to an earlier segment is a reuse, not a stretch limit.
{
  const limit = findClipStretchLimit(
    [item('a', 's2', 100, 200), item('b', 's1', 0, 100)],
    'a',
    300,
    cues
  );
  check('una reutilización anterior no limita el estirado', limit?.maxOutSec === 300, limit);
}

// Contiguous program blocks do not overlap.
{
  const overlaps = findProgramSegmentOverlaps(
    [item('a', 's1', 0, 100), item('b', 's2', 100, 200)],
    cues
  );
  check('segmentos contiguos del programa no se marcan', overlaps.length === 0, overlaps.length);
}

// An over-stretched block is detected and can be trimmed back.
{
  const overlaps = findProgramSegmentOverlaps(
    [item('a', 's1', 0, 150), item('b', 's2', 100, 200)],
    cues
  );
  check(
    'detecta el bloque estirado sobre el siguiente y lo marca corregible',
    overlaps.length === 1 && overlaps[0].overlapSec === 50 && overlaps[0].fixable,
    overlaps
  );
}

// The same case with an ad pod between still repeats content.
{
  const pod: ProgramSlotItem = {
    id: 'pod',
    itemType: 'ad_pod',
    podId: 'pod-1',
    title: 'Tanda',
    durationSec: 30,
  };
  const overlaps = findProgramSegmentOverlaps(
    [item('a', 's1', 0, 150), pod, item('b', 's2', 100, 200)],
    cues
  );
  check('una tanda en medio no oculta el solape', overlaps.length === 1, overlaps.length);
}

// A jump back to an earlier segment is deliberate and not trimmed.
{
  const overlaps = findProgramSegmentOverlaps(
    [item('a', 's1', 0, 100), item('b', 's2', 100, 200), item('c', 's1', 0, 100)],
    cues
  );
  check('una reutilización anterior no se marca como solape', overlaps.length === 0, overlaps.length);
}

// If the later block was moved into the earlier block's own range, do not
// auto-trim the earlier one: it would lose original content.
{
  const overlaps = findProgramSegmentOverlaps(
    [item('a', 's1', 0, 150), item('b', 's2', 80, 200)],
    cues
  );
  check(
    'un solape que no viene del estirado no se marca corregible',
    overlaps.length === 1 && overlaps[0].fixable === false,
    overlaps
  );
}

console.log(`\nRESULT: ${pass} PASS / ${fail} FAIL`);
if (fail > 0) process.exit(1);
