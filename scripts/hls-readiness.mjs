#!/usr/bin/env node
/**
 * Read-only HLS readiness report for every asset that can end up on air
 * (loop items, program items, pod items).
 *
 * Classification:
 *   chained       remote HLS (m3u8) — the engine chains it, no re-encode.
 *   presegmented  local HLS with a ready playlist — served from cache, no re-encode.
 *   transcode     local master file — needs ffmpeg in real time (extreme fallback).
 *
 * Usage: node scripts/hls-readiness.mjs [--url=http://127.0.0.1:3300]
 */
const baseArg = process.argv.find((a) => a.startsWith('--url='));
const base = (baseArg ? baseArg.slice('--url='.length) : 'http://127.0.0.1:3300').replace(/\/+$/, '');

const res = await fetch(`${base}/api/workspace`);
if (!res.ok) throw new Error(`HTTP ${res.status}`);
const state = await res.json();

const used = new Map();
const mark = (assetId, why) => {
  if (!assetId) return;
  const set = used.get(assetId) ?? new Set();
  set.add(why);
  used.set(assetId, set);
};

for (const item of state.loop?.items ?? []) mark(item.assetId, 'loop');
for (const program of state.programs ?? []) {
  for (const item of program.items ?? []) mark(item.assetId, `program:${program.id}`);
  for (const item of program.items ?? []) {
    if (item.itemType !== 'ad_pod') continue;
    const pod = (state.ad?.pods ?? []).find((p) => p.id === item.podId);
    for (const podItem of pod?.items ?? []) mark(podItem.assetId, `pod:${pod.id}`);
  }
}

function classify(asset) {
  const mediaUrl = String(asset.mediaUrl ?? asset.externalMediaUrl ?? asset.filePath ?? '');
  const remoteHls =
    asset.storageOrigin === 'remote_hls' && /\.m3u8(\?|$)/i.test(mediaUrl);
  if (remoteHls) return 'chained';
  const localReady =
    (asset.hlsStatus === 'ready' || asset.hlsStatus === 'presegmented') &&
    Boolean(asset.hlsPlaylistUrl);
  if (localReady) return 'presegmented';
  return 'transcode';
}

const rows = [];
for (const asset of state.sources ?? []) {
  if (!used.has(asset.id)) continue;
  const kind = classify(asset);
  rows.push({
    id: asset.id,
    title: asset.title,
    durationSec: asset.durationSec,
    kind,
    detail:
      kind === 'chained'
        ? String(asset.mediaUrl ?? asset.externalMediaUrl ?? '')
        : kind === 'presegmented'
          ? `${asset.hlsPlaylistUrl} · ${asset.hlsSegmentsCount ?? 0} segs`
          : String(asset.filePath ?? '(sin media)'),
    usedBy: [...(used.get(asset.id) ?? [])].join(', '),
  });
}

const order = { chained: 0, presegmented: 1, transcode: 2 };
rows.sort((a, b) => order[a.kind] - order[b.kind]);

const count = (kind) => rows.filter((r) => r.kind === kind).length;
console.log(
  `assets on air paths: ${rows.length} · chained: ${count('chained')} · presegmented: ${count('presegmented')} · transcode (extreme fallback): ${count('transcode')}\n`
);
for (const r of rows) {
  const tag =
    r.kind === 'chained' ? 'OK  chained     ' : r.kind === 'presegmented' ? 'OK  presegmented' : 'WARN transcode   ';
  console.log(`${tag} ${r.id} "${r.title}" ${r.durationSec}s usedBy=${r.usedBy}`);
  console.log(`     ${r.kind === 'transcode' ? 'source: ' : ''}${r.detail}`);
}

const loopRows = rows.filter((r) => r.usedBy.split(', ').includes('loop'));
console.log(
  `\nloop: ${loopRows.map((r) => `${r.id}=${r.kind}`).join(', ') || '(empty)'}`
);
