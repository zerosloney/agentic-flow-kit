// sbom-license --check：SBOM 工件缺失不判红（记 sbomMissing 告警，按活体违规裁决）；
// 生成后的漂移与违规语义不变。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(KIT, 'templates/engine/.agents/scripts/sbom-license.mjs');

function fixtureProject(license = 'MIT') {
  const dir = makeTmp('sbom-check-');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'sbom-check-fixture', version: '1.0.0', dependencies: { leftpad: '^1.0.0' } }), 'utf8');
  fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({
    name: 'sbom-check-fixture', version: '1.0.0', lockfileVersion: 3,
    packages: { 'node_modules/leftpad': { version: '1.3.0', license } },
  }), 'utf8');
  return dir;
}

const run = (dir, args) =>
  spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: dir, encoding: 'utf8', windowsHide: true,
    env: { ...process.env, FLOW_KIT_PROJECT_ROOT: dir },
  });

test('--check：缺失 spdx.json + 干净依赖 → exit 0 + sbomMissing 告警，不因缺工件判红', () => {
  const dir = fixtureProject();
  const r = run(dir, ['--check', '--json']);
  assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);
  const out = JSON.parse(r.stdout);
  assert.equal(out.sbomMissing, true);
  assert.equal(out.sbomDrift, false);
  assert.deepEqual(out.violations, []);
  const human = run(fixtureProject(), ['--check']);
  assert.equal(human.status, 0);
  assert.match(`${human.stdout}${human.stderr}`, /spdx\.json/);
});

test('--check：缺失 spdx.json + deny 违规 → exit 1（活体违规照常执法）', () => {
  const dir = fixtureProject('AGPL-3.0');
  const r = run(dir, ['--check', '--json']);
  assert.equal(r.status, 1, `stdout=${r.stdout}\nstderr=${r.stderr}`);
  const out = JSON.parse(r.stdout);
  assert.equal(out.sbomMissing, true);
  assert.equal(out.violations.length, 1);
  assert.equal(out.violations[0].name, 'leftpad');
});

test('--check：生成后一致 → exit 0；漂移 → exit 1', () => {
  const dir = fixtureProject();
  assert.equal(run(dir, []).status, 0, '生成应成功');
  assert.equal(run(dir, ['--check']).status, 0, '生成后 --check 应通过');

  const spdx = path.join(dir, '.agents', 'sbom', 'spdx.json');
  const doc = JSON.parse(fs.readFileSync(spdx, 'utf8'));
  doc.name = 'drifted';
  fs.writeFileSync(spdx, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
  const r = run(dir, ['--check']);
  assert.equal(r.status, 1, `漂移应 exit 1：${r.stdout}${r.stderr}`);
});
