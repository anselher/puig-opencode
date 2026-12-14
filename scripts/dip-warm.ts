/**
 * Precalienta los segmentos del borde de la pausa: pide al servidor cada URI del
 * manifiesto nativo en las ventanas de entrada y salida. Así el recorte del borde
 * (una sola pasada de ffmpeg) queda en caché antes de que el programa salga al
 * aire, y de paso comprueba que el manifiesto y el endpoint de segmentos cuadran.
 *
 *   node dip-warm.ts
 */
import { getWorkspaceState } from './server/playoutStore.ts';
import { buildNativePlayerManifest } from './server/hlsEngine.ts';
import { getChannelClockParts } from './src/utils/channelClock.ts';

const BASE = process.env.PUIG_URL || 'http://127.0.0.1:3300';
const state = getWorkspaceState();
const tz = state.metadataConfig.channelTimezone || 'America/Caracas';

function secOfDayToMs(secOfDay: number): number {
  const clock = getChannelClockParts(tz, new Date());
  const midnightMs = Date.parse(`${clock.dateIso}T00:00:00${clock.xmltvOffset}`);
  return midnightMs + secOfDay * 1000;
}

const cluster = state.schedule.interruptClusters?.[0];
if (!cluster) {
  console.log('(sin grupos de interrupción)');
  process.exit(0);
}

const windows = [
  { label: 'entrada', nowMs: secOfDayToMs(cluster.startSecOfDay) + 3_000 },
  { label: 'salida', nowMs: secOfDayToMs(cluster.endSecOfDay) + 3_000 },
];

for (const win of windows) {
  const manifest = buildNativePlayerManifest({
    schedule: state.schedule,
    metadataConfig: state.metadataConfig,
    slateInfo: state.slateInfo,
    loop: state.loop,
    sources: state.sources,
    nowMs: win.nowMs,
    windowSegments: 12,
  });
  console.log(`===== ${win.label} ${new Date(win.nowMs).toISOString()}`);
  if (!manifest) {
    console.log('(sin manifiesto)');
    continue;
  }
  const uris = manifest
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('/api/hls/segments/'));
  for (const uri of uris) {
    const res = await fetch(`${BASE}${uri}`);
    const body = await res.arrayBuffer();
    const spec = uri.split('/').pop();
    console.log(`  ${res.status} ${String(body.byteLength).padStart(7)} B  ${spec}`);
  }
}
