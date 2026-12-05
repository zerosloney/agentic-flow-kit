// parity-report — 覆盖面与退出码：宿主面来自 registry 全集（codex/codeartsdoer/cursor/dsh/antigravity），
// rootMemory 落项目根；uncovered / different / missingCurrent 任一非空都 exit 1。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOOL = path.join(KIT, 'tools', 'parity-report.mjs');

const run = (project) =>
  spawnSync(process.execPath, [TOOL, '--project', project], { encoding: 'utf8', windowsHide: true });

test('宿主面覆盖 registry 全集：报告包含省略过的宿主与 rootMemory 落根文件', () => {
  const dir = makeTmp('parity-report-');
  const r = run(dir);
  const out = `${r.stdout}${r.stderr}`;
  assert.match(out, /codeartsdoer: \.codeartsdoer\//);
  assert.match(out, /cursor: \.cursor\//);
  assert.match(out, /dsh: \.dsh\//);
  // antigravity 只有根记忆文件（registry rootMemory），按项目根路径对拍
  assert.match(out, /antigravity: GEMINI\.md/);
  assert.equal(r.status, 1, 'missingCurrent 非空应 exit 1');
});

test('退出码：uncovered（模板未覆盖的已跟踪 .agents 文件）也 exit 1', () => {
  const dir = makeTmp('parity-report-');
  spawnSync('git', ['init', '-q'], { cwd: dir });
  fs.mkdirSync(path.join(dir, '.agents'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.agents', 'tracked-uncovered.md'), 'x\n');
  spawnSync('git', ['add', '.agents'], { cwd: dir });

  const r = run(dir);
  const out = `${r.stdout}${r.stderr}`;
  assert.match(out, /\.agents\/tracked-uncovered\.md/);
  assert.equal(r.status, 1, 'uncovered 非空应 exit 1');
});
