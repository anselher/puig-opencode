/**
 * Depura el borde recortado: resuelve el HLS del clip, imprime el segmento que
 * cubre el corte y encoda el borde con el mismo código del servidor.
 *
 *   node dip-edge-debug.ts
 */
import { parseVodHlsManifest, getOrEncodeHlsSegment, getDirectSegmentPath } from './server/hlsEngine.ts';

const slug = 'Kiss_5Mas_Volumen-1_fernando_porte';
const parsed = parseVodHlsManifest(slug);
console.log('parsed:', parsed ? { dir: parsed.hlsDir, n: parsed.segments.length } : null);
const covering = parsed?.segments.filter((s) => s.endSec > 128 + 0.02 && s.startSec < 130 - 0.02);
console.log(
  'covering:',
  covering?.map((s) => ({ file: s.fileName, start: s.startSec, end: s.endSec, dur: s.durationSec }))
);
console.log('direct path:', getDirectSegmentPath('seg_1c620abef4aa3ccf0b99.ts'));

// Encodea el borde con la clave de la última ejecución (v3) para ver el PTS.
const seg = 'seg_1c620abef4aa3ccf0b99.ts';
const buf = await getOrEncodeHlsSegment(seg);
console.log('encoded bytes:', buf?.length ?? null);
