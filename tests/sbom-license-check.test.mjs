// sbom-license --check fail-closed：缺失 spdx.json 时必须判红（exit 2），不得静默通过。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(KIT, 'templates/engine/.agents/scripts/sbom-license.mjs');

function fixtureProject() {
  const dir = makeTmp('sbom-check-');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'sbom-check-fixture', version: '1.0.0', dependencies: { leftpad: '^1.0.0' } }), 'utf8');
  fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({
    name: 'sbom-check-fixture', version: '1.0.0', lockfileVersion: 3,
    packages: { 'node_modules/leftpad': { version: '1.3.0', license: 'MIT' } },
  }), 'utf8');
  return dir;
}

const run = (dir, args) =>
  spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: dir, encoding: 'utf8', windowsHide: true,
    env: { ...process.env, FLOW_KIT_PROJECT_ROOT: dir },
  });

test('--check：缺失 spdx.json 判红 exit 2（fail-closed），不再静默通过', () => {
  const dir = fixtureProject();
  const r = run(dir, ['--check']);
  assert.equal(r.status, 2, `stdout=${r.stdout}\nstderr=${r.stderr}`);
  const out = `${r.stdout}${r.stderr}`;
  assert.match(out, /spdx\.json/);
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
