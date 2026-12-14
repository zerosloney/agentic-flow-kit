import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';

// R10-4：docs/MODULE_MAP.md 的托管块必须与真实 import 图逐字节一致；
// --write 只重写托管块，--check 在 CI 里挡住任何未同步的依赖增删。

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');
const TOOL = path.join(KIT, 'tools', 'module-map.mjs');

function write(root, rel, text) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
}

function fixture(extra = '') {
  const root = makeTmp('flow-kit-module-map-');
  write(root, 'src/a.mjs', `import './b.mjs';\nexport const a = 1;\n${extra}`);
  write(root, 'src/b.mjs', `import fs from 'node:fs';\nexport const b = fs ? 1 : 0;\n`);
  write(root, 'bin/x.mjs', `import { a } from '../src/a.mjs';\nexport const x = a;\n`);
  write(root, 'docs/MODULE_MAP.md', '# map\n\n<!-- module-map:begin -->\nplaceholder\n<!-- module-map:end -->\n');
  return root;
}

function run(args, cwd = KIT) {
  return spawnSync(process.execPath, [TOOL, ...args], { cwd, encoding: 'utf8' });
}

test('repo module map is in sync with the real import graph', () => {
  const r = run(['--check']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\[module-map\] ok/);
});

test('drift detection fails, --write repairs only the managed block, and new imports are caught', () => {
  const root = fixture();
  const check = run(['--check', '--root', root], KIT);
  assert.notEqual(check.status, 0);
  assert.match(check.stderr, /不一致|缺少/);

  const wrote = run(['--write', '--root', root], KIT);
  assert.equal(wrote.status, 0, wrote.stderr);
  const doc = fs.readFileSync(path.join(root, 'docs/MODULE_MAP.md'), 'utf8');
  assert.match(doc, /# map/, 'manual text outside the block must survive');
  assert.match(doc, /src\/a\.mjs/);
  assert.match(doc, /src\/b\.mjs/);
  assert.match(doc, /src\/a\.mjs \| \(src root\) \| src\/b\.mjs/);

  assert.equal(run(['--check', '--root', root], KIT).status, 0);

  write(root, 'src/c.mjs', 'export const c = 1;\n');
  fs.appendFileSync(path.join(root, 'src/a.mjs'), "import './c.mjs';\n");
  const drifted = run(['--check', '--json', '--root', root], KIT);
  assert.notEqual(drifted.status, 0);
  assert.equal(JSON.parse(drifted.stdout).matches, false);
});

test('unresolved relative imports fail the check', () => {
  const root = fixture("import './missing.mjs';\n");
  run(['--write', '--root', root], KIT);
  const r = run(['--check', '--root', root], KIT);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /无法解析：src\/a\.mjs -> \.\/missing\.mjs/);
});

test('flow-kit docs serves the module map topic', () => {
  const r = spawnSync(process.execPath, [BIN, 'docs', 'module-map', '--json'], { cwd: KIT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.topic, 'module-map');
  assert.match(out.content, /# 模块地图与 30 分钟上手/);
  assert.match(out.content, /module-map:begin/);
});

test('CRLF line endings in MODULE_MAP.md pass --check and preserve CRLF on --write', () => {
  const root = fixture();
  const docPath = path.join(root, 'docs/MODULE_MAP.md');
  fs.writeFileSync(docPath, fs.readFileSync(docPath, 'utf8').replace(/\n/g, '\r\n'));

  const wrote = run(['--write', '--root', root], KIT);
  assert.equal(wrote.status, 0, wrote.stderr);
  const afterWrite = fs.readFileSync(docPath, 'utf8');
  assert.ok(afterWrite.includes('\r\n'), '--write should preserve CRLF line endings');
  assert.ok(!/[^\r]\n/.test(afterWrite), 'should not mix LF into CRLF document');

  const check = run(['--check', '--root', root], KIT);
  assert.equal(check.status, 0, check.stderr);
});
