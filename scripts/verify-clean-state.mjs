#!/usr/bin/env node
/**
 * Verifies the "blank calendar + contingency loop" state after the cleanup.
 * Usage: node scripts/verify-clean-state.mjs [--url=http://127.0.0.1:3300]
 */
const baseArg = process.argv.find((a) => a.startsWith('--url='));
const base = (baseArg ? baseArg.slice('--url='.length) : 'http://127.0.0.1:3300').replace(/\/+$/, '');

const res = await fetch(`${base}/api/workspace`);
if (!res.ok) throw new Error(`HTTP ${res.status}`);
const state = await res.json();

const podIds = new Set((state.ad?.pods ?? []).map((p) => p.id));
const danglingItems = [];
const danglingNodes = [];

for (const program of state.programs ?? []) {
  for (const item of program.items ?? []) {
    if (item.itemType === 'ad_pod' && (!item.podId || !podIds.has(item.podId))) {
      danglingItems.push(`${program.id}:${item.id} -> ${item.podId}`);
    }
  }
}
for (const [assetId, entry] of Object.entries(state.cues ?? {})) {
  for (const node of entry.nodes ?? []) {
    if (node.type === 'ad_break' && node.podId && !podIds.has(node.podId)) {
      danglingNodes.push(`${assetId}:${node.id} -> ${node.podId}`);
    }
  }
}

const todayIso = new Intl.DateTimeFormat('en-CA', {
  timeZone: state.metadataConfig?.channelTimezone || 'UTC',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
}).format(new Date());
const futureDates = (state.scheduledDates ?? []).filter((d) => d >= todayIso);

const checks = [
  ['grid is blank', (state.grid ?? []).length === 0, `${(state.grid ?? []).length} slots`],
  ['no scheduled dates today or later', futureDates.length === 0, futureDates.join(',') || `(past only: ${(state.scheduledDates ?? []).join(',') || 'none'})`],
  ['loop is active', state.loop?.active === true, state.loop?.reason ?? ''],
  ['schedule queue is empty', (state.schedule?.queue ?? []).length === 0, `${(state.schedule?.queue ?? []).length} items`],
  ['liveNow is contingency loop', state.liveNow?.mode === 'contingency_loop', state.liveNow?.mode ?? '(none)'],
  ['no dangling ad_pod items', danglingItems.length === 0, danglingItems.join(', ') || '(none)'],
  ['no dangling ad_break nodes', danglingNodes.length === 0, danglingNodes.join(', ') || '(none)'],
];

let failed = 0;
for (const [label, ok, detail] of checks) {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}  ${detail}`);
}

console.log(`\nloop: active=${state.loop?.active} reason=${state.loop?.reason}`);
console.log(`grid: ${(state.grid ?? []).length} slots · scheduledDates=${(state.scheduledDates ?? []).length}`);
console.log(`schedule: ${(state.schedule?.queue ?? []).length} items · liveNow=${state.liveNow?.mode}`);
process.exit(failed === 0 ? 0 : 1);
