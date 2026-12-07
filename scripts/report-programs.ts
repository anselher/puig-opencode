import process from 'node:process';
import type { LabWorkspaceState } from '../src/types/playout.ts';
import { expandProgram } from '../src/utils/programExpansion.ts';

const baseArg = process.argv.find((a) => a.startsWith('--url='));
const base = (baseArg ? baseArg.slice('--url='.length) : 'http://127.0.0.1:3300').replace(/\/+$/, '');

const res = await fetch(`${base}/api/workspace`);
if (!res.ok) throw new Error(`HTTP ${res.status}`);
const state = (await res.json()) as LabWorkspaceState;

for (const program of state.programs ?? []) {
  const expanded = expandProgram(program, {
    assets: state.sources,
    pods: state.ad.pods,
    cues: state.cues,
    metadataConfig: state.metadataConfig,
  });
  const t = (sec: number) => {
    const s = Math.round(sec);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };
  console.log(
    `${program.id} "${program.title}" target=${t(expanded.targetSec)} content=${t(expanded.contentSec)} nodes=${t(expanded.nodesSec)} breaks=${t(expanded.breaksSec)} total=${t(expanded.totalSec)} filler=${t(expanded.fillerSec)} overflow=${t(expanded.overflowSec)} blocking=${expanded.hasBlockingIssues}`
  );
  for (const issue of expanded.issues) {
    console.log(`  - ${issue.severity}:${issue.code} ${issue.message}`);
  }
  const nodeBlocks = expanded.blocks.filter((b) => b.sourceNodeId);
  for (const block of nodeBlocks) {
    console.log(
      `  node ${block.sourceNodeId} state=${block.state} dur=${block.durationSec} nominal=${block.nominalDurationSec} "${block.title}"`
    );
  }
}
