#!/usr/bin/env node
/**
 * Removes references to ad pods that no longer exist.
 *
 * - Program items of type `ad_pod` whose `podId` is not in `ad.pods` are removed.
 * - Cue nodes of type `ad_break` whose `podId` is not in `ad.pods` are removed.
 *
 * The API recalculates programs and recompiles the schedule after each save.
 * Use --dry-run to only print what would be removed.
 *
 * Usage:
 *   node scripts/cleanup-missing-pods.mjs [--url=http://127.0.0.1:3300] [--dry-run]
 */

const baseArg = process.argv.find((a) => a.startsWith('--url='));
const base = (baseArg ? baseArg.slice('--url='.length) : 'http://127.0.0.1:3300').replace(/\/+$/, '');
const dryRun = process.argv.includes('--dry-run');

async function api(path, init) {
  const res = await fetch(`${base}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`${path} -> HTTP ${res.status}: ${text.slice(0, 400)}`);
  }
  return text ? JSON.parse(text) : null;
}

const state = await api('/api/workspace');
const podIds = new Set((state.ad?.pods ?? []).map((p) => p.id));
const removedItems = [];
const removedNodes = [];

for (const program of state.programs ?? []) {
  const items = program.items ?? [];
  const kept = items.filter((item) => {
    const dangling = item.itemType === 'ad_pod' && (!item.podId || !podIds.has(item.podId));
    if (dangling) {
      removedItems.push({
        programId: program.id,
        programTitle: program.title,
        itemId: item.id,
        itemTitle: item.title,
        podId: item.podId,
        durationSec: item.durationSec,
      });
    }
    return !dangling;
  });
  if (kept.length === items.length) continue;
  if (dryRun) continue;
  await api('/api/programs', {
    method: 'POST',
    body: JSON.stringify({ ...program, items: kept }),
  });
}

for (const [assetId, entry] of Object.entries(state.cues ?? {})) {
  const nodes = entry.nodes ?? [];
  const kept = nodes.filter((node) => {
    const dangling = node.type === 'ad_break' && node.podId && !podIds.has(node.podId);
    if (dangling) {
      removedNodes.push({
        assetId,
        nodeId: node.id,
        atSec: node.atSec,
        podId: node.podId,
        durationSec: node.durationSec,
        note: node.note,
      });
    }
    return !dangling;
  });
  if (kept.length === nodes.length) continue;
  if (dryRun) continue;
  await api(`/api/cues/${encodeURIComponent(assetId)}`, {
    method: 'POST',
    body: JSON.stringify({
      segments: entry.segments ?? [],
      nodes: kept,
      hiddenRanges: entry.hiddenRanges ?? [],
    }),
  });
}

console.log(
  JSON.stringify(
    {
      base,
      dryRun,
      pods: [...podIds],
      removedItems,
      removedNodes,
    },
    null,
    2
  )
);

if (removedItems.length === 0 && removedNodes.length === 0) {
  console.log('No dangling pod references found.');
}
