import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');
const KB = path.join(KIT, 'templates', 'engine', '.agents', 'scripts', 'kb-search.mjs');

function write(root, rel, text) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
}

test('kb-search memory scope covers ADR, glossary and decision maps', () => {
  const root = makeTmp('flow-kit-kb-memory-');
  const install = spawnSync(process.execPath, [BIN, 'install', '--agent', 'claude', '--stack', 'node', '--target', root], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
  });
  assert.equal(install.status, 0, install.stderr);

  write(root, 'workflow/adr/2026-01-01-mediation.md', '---\n状态: accepted\n---\n# ADR — 中介层\n\n## 决策\n采用带外中介层。\n');
  write(root, 'workflow/glossary.md', '# 术语表\n\n## 术语\n中介层：受控的执行通道。\n');
  write(root, 'workflow/decision-maps/map.md', '# 决策地图\n\n## 节点\n是否引入中介层？\n');

  const run = spawnSync(process.execPath, [KB, '--scope', 'memory', '中介层'], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_PROJECT_ROOT: root },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /memory（3 个文件命中/);
  assert.match(run.stdout, /workflow\/adr\/2026-01-01-mediation\.md/);
  assert.match(run.stdout, /workflow\/glossary\.md/);
  assert.match(run.stdout, /workflow\/decision-maps\/map\.md/);
});

test('kb-search rejects an unknown scope with the accepted set', () => {
  const root = makeTmp('flow-kit-kb-scope-');
  const run = spawnSync(process.execPath, [KB, '--scope', 'nope', 'x'], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_PROJECT_ROOT: root },
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /workflow\|wiki\|memory\|all/);
});
