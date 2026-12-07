#!/usr/bin/env node
/**
 * Verifies the explicit ad_pod guard rejects a save WITHOUT writing anything.
 * The request contains a fake podId; the API must return 400 before mutating.
 * Usage: node scripts/test-pod-guard.mjs [--url=http://127.0.0.1:3300]
 */
const baseArg = process.argv.find((a) => a.startsWith('--url='));
const base = (baseArg ? baseArg.slice('--url='.length) : 'http://127.0.0.1:3300').replace(/\/+$/, '');

const getState = async () => {
  const res = await fetch(`${base}/api/workspace`);
  if (!res.ok) throw new Error(`GET /api/workspace -> ${res.status}`);
  return res.json();
};

const before = await getState();
const target = (before.programs ?? []).find((p) => p.id === 'prog-capsula-05') ?? before.programs?.[0];
if (!target) throw new Error('No hay programas para probar.');

const payload = {
  ...target,
  items: [
    ...(target.items ?? []),
    {
      id: 'guard-test-item',
      itemType: 'ad_pod',
      podId: 'pod-does-not-exist',
      title: 'Tanda de prueba (guard)',
      durationSec: 30,
    },
  ],
};

const res = await fetch(`${base}/api/programs`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(payload),
});
const text = await res.text();

console.log(`status=${res.status}`);
console.log(text.slice(0, 600));

const after = await getState();
const sameItems =
  JSON.stringify((after.programs ?? []).find((p) => p.id === target.id)?.items ?? []) ===
  JSON.stringify(target.items ?? []);
const noLeak = !(after.programs ?? []).some((p) => (p.items ?? []).some((i) => i.id === 'guard-test-item'));

console.log(`items unchanged: ${sameItems}`);
console.log(`test item not persisted: ${noLeak}`);
console.log(
  `RESULT: ${res.status === 400 && sameItems && noLeak ? 'PASS' : 'FAIL'}`
);
process.exit(res.status === 400 && sameItems && noLeak ? 0 : 1);
