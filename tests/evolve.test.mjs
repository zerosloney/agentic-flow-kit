import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';
import { buildProposals } from '../templates/engine/.agents/scripts/evolve.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');

function install(dir) {
  const r = spawnSync(process.execPath, [BIN, 'install', '--agent', 'claude', '--stack', 'node', '--target', dir], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
  });
  assert.equal(r.status, 0, r.stderr);
}

test('evolve writes a report and proposal pack, and dedupes on the second run', () => {
  const root = makeTmp('flow-kit-evolve-');
  install(root);
  const run = () => spawnSync(process.execPath, [BIN, 'evolve', '--target', root, '--days', '30', '--propose', '--json'], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
  });

  const first = run();
  assert.equal(first.status, 0, first.stderr);
  const out = JSON.parse(first.stdout);
  assert.ok(out.report && fs.existsSync(out.report));
  assert.ok(out.proposalsPath && fs.existsSync(out.proposalsPath));
  assert.ok(out.proposals.length > 0);
  assert.ok(out.proposals.every((p) => p.status === 'new'));

  const second = run();
  assert.equal(second.status, 0, second.stderr);
  const again = JSON.parse(second.stdout);
  assert.ok(again.proposals.length > 0);
  assert.ok(again.proposals.every((p) => p.status === 'seen'), 'same fingerprints must be seen on re-run');
});

test('buildProposals maps eval, outcome, skills and failures to stable fingerprints', () => {
  const proposals = buildProposals({
    evalStatus: { ok: false, reason: 'eval-expired', signature: 'abc' },
    outcome: { missing: ['.agents/evals/results.jsonl'], evals: { stale: 2 }, incidents: { open: 1 } },
    skillCandidates: ['why'],
    failures: [{ name: 'dream-run', detail: 'boom' }],
  });
  assert.equal(proposals.length, 6);
  assert.equal(new Set(proposals.map((p) => p.fingerprint)).size, proposals.length);
  assert.ok(proposals.some((p) => p.subject.includes('eval-expired')));
  assert.ok(proposals.some((p) => p.subject.includes('why')));
});

test('GitHub CI template carries a weekly evolve job without auto-merge', () => {
  const text = fs.readFileSync(path.join(KIT, 'templates/git/.github/workflows/ci.yml'), 'utf8');
  assert.match(text, /schedule:/);
  assert.match(text, /cron: '17 4 \* \* 1'/);
  assert.match(text, /evolve:/);
  assert.match(text, /agentic-flow-kit@\{\{kitVersion\}\} evolve/);
  assert.match(text, /upload-artifact/);
  assert.doesNotMatch(text, /git push|git merge|gh pr create/);
});
