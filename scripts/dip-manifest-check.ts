/**
 * Imprime el manifiesto nativo alrededor de la pausa del programa de prueba para
 * revisar si los PDT son continuos (EXTINF[i] == PDT[i+1] - PDT[i]).
 *
 * Los instantes se derivan del primer grupo de interrupción compilado, así que
 * el script sirve aunque el programa de prueba se monte en otra franja.
 *
 *   node dip-manifest-check.ts
 */
import { getWorkspaceState } from './server/playoutStore.ts';
import { buildNativePlayerManifest } from './server/hlsEngine.ts';
import { getChannelClockParts } from './src/utils/channelClock.ts';

const state = getWorkspaceState();
const tz = state.metadataConfig.channelTimezone || 'America/Caracas';

/** secOfDay del canal → epoch ms del día de hoy en la zona del canal. */
function secOfDayToMs(secOfDay: number): number {
  const clock = getChannelClockParts(tz, new Date());
  const midnightMs = Date.parse(`${clock.dateIso}T00:00:00${clock.xmltvOffset}`);
  return midnightMs + secOfDay * 1000;
}

const cluster = state.schedule.interruptClusters?.[0];
if (!cluster) {
  console.log('(el schedule no tiene grupos de interrupción; nada que revisar)');
  process.exit(0);
}

const times = [
  secOfDayToMs(cluster.startSecOfDay) + 3_000,
  secOfDayToMs((cluster.startSecOfDay + cluster.endSecOfDay) / 2),
  secOfDayToMs(cluster.endSecOfDay) + 3_000,
];

for (const nowMs of times) {
  const manifest = buildNativePlayerManifest({
    schedule: state.schedule,
    metadataConfig: state.metadataConfig,
    slateInfo: state.slateInfo,
    loop: state.loop,
    sources: state.sources,
    nowMs,
    windowSegments: 10,
  });
  console.log('=====', new Date(nowMs).toISOString());
  if (!manifest) {
    console.log('(sin manifiesto: contingency_loop)');
    continue;
  }
  let prevPdt: number | null = null;
  let prevDur: number | null = null;
  for (const line of manifest.split('\n')) {
    if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) {
      const value = Date.parse(line.slice(24));
      if (prevPdt !== null && prevDur !== null) {
        const delta = Math.round((value - prevPdt) / 100) / 10;
        const diff = Math.round((delta - prevDur) * 100) / 100;
        if (Math.abs(diff) > 0.05) console.log(`  !! PDT delta ${delta}s vs EXTINF ${prevDur}s`);
      }
      prevPdt = value;
      console.log('PDT', line.slice(24));
    } else if (line.startsWith('#EXTINF:')) {
      prevDur = Number(line.slice(8).split(',')[0]);
      console.log('   dur', prevDur, line.slice(8).split(',').slice(1).join(','));
    } else if (line.startsWith('#EXT-X-DISCONTINUITY')) {
      console.log('   --- DISCONTINUITY ---');
    }
  }
}
