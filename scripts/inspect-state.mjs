#!/usr/bin/env node
/**
 * Read-only snapshot of the operational state after the calendar/pod cleanup.
 * Usage: node scripts/inspect-state.mjs [--url=http://127.0.0.1:3300]
 */
const baseArg = process.argv.find((a) => a.startsWith('--url='));
const base = (baseArg ? baseArg.slice('--url='.length) : 'http://127.0.0.1:3300').replace(/\/+$/, '');

const res = await fetch(`${base}/api/workspace`);
if (!res.ok) throw new Error(`HTTP ${res.status}`);
const s = await res.json();

console.log('=== CLOCK / CALENDAR ===');
console.log(`activeGridDate=${s.activeGridDate}  scheduledDates=${(s.scheduledDates ?? []).join(',') || '(none)'}`);
console.log(`grid=${(s.grid ?? []).length} slots  queue=${(s.schedule?.queue ?? []).length} items`);
console.log(`compiledAt=${s.schedule?.compiledAt ?? '(none)'}`);

console.log('\n=== LOOP / LIVE ===');
console.log(`loop.active=${s.loop?.active} activatedAt=${s.loop?.activatedAt ?? '-'} reason="${s.loop?.reason ?? ''}" items=${(s.loop?.items ?? []).length}`);
console.log(`liveNow.mode=${s.liveNow?.mode} title="${s.liveNow?.title ?? ''}"`);

console.log('\n=== PROGRAMS ===');
for (const p of s.programs ?? []) {
  const items = p.items ?? [];
  const adPods = items.filter((i) => i.itemType === 'ad_pod');
  const target = (Number(p.targetMinutes) || 0) * 60;
  console.log(
    `${p.id} "${p.title}" target=${target}s items=${items.length} ad_pods=${adPods.map((i) => i.podId).join(',') || '(none)'}`
  );
}

console.log('\n=== CUES WITH NODES ===');
for (const [assetId, entry] of Object.entries(s.cues ?? {})) {
  const nodes = entry.nodes ?? [];
  if (nodes.length === 0) continue;
  console.log(
    `${assetId} nodes=${nodes.length} -> ${nodes.map((n) => `${n.id}:${n.type}:${n.podId ?? '-'}`).join(', ')}`
  );
}

console.log('\n=== LAST AS-RUN ===');
for (const entry of (s.asRunLog ?? []).slice(0, 5)) {
  console.log(`${entry.timestamp} ${entry.eventType} ${entry.title}`);
}
