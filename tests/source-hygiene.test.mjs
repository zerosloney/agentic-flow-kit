// 源码卫生门（阶段 0「新规则只拦新增」）：
//   1) 裸 catch {}：既有存量登记在 tests/fixtures/source-hygiene-baseline.json；
//      新文件出现、或既有文件计数上涨即失败。写 `catch { /* 理由 */ }` 是可接受的登记方式。
//   2) 新增 JSON 读取：改动行里出现裸 JSON.parse(readFileSync(...)) 即失败，改用 readJsonSync。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';
import { stripComments } from '../src/install/arch-guard.mjs';
import { readJsonOrNull, readJsonSync } from '../src/install/atomic.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCAN_ROOTS = ['src', 'bin', 'tools', 'templates/engine'];
const JSON_SCAN_PATHS = ['src', 'bin', 'tools'];
const BASELINE_REL = 'tests/fixtures/source-hygiene-baseline.json';
const EMPTY_CATCH = /catch\s*(?:\([^)]*\))?\s*\{\s*\}/g;
// 同一条语句内（或相邻两行、中间无分号）直接读文件再解析。
const BARE_JSON_READ = /readFileSync\s*\([^;]{0,200}?JSON\.parse\s*\(|JSON\.parse\s*\(\s*[^;]{0,200}?readFileSync\s*\(/;

function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(abs, out);
    else if (entry.isFile() && /\.(mjs|cjs)$/.test(entry.name)) out.push(abs);
  }
  return out;
}

function relOf(abs) {
  return path.relative(KIT, abs).split(path.sep).join('/');
}

function countBareEmptyCatch(source) {
  return source.match(EMPTY_CATCH)?.length || 0;
}

function hasBareJsonRead(lines) {
  return BARE_JSON_READ.test(stripComments(lines.join('\n'), '.mjs'));
}

test('hygiene detectors catch violating samples and pass compliant ones', () => {
  assert.equal(countBareEmptyCatch('try { f(); } catch {}'), 1);
  assert.equal(countBareEmptyCatch('try { f(); } catch { /* best-effort: cleanup */ }'), 0);
  assert.equal(hasBareJsonRead(["const x = JSON.parse(fs.readFileSync(p, 'utf8'));"]), true);
  assert.equal(hasBareJsonRead(["const raw = fs.readFileSync(p, 'utf8')", 'return JSON.parse(raw);']), true);
  assert.equal(hasBareJsonRead(['const x = readJsonSync(p);']), false);
  assert.equal(hasBareJsonRead(['// JSON.parse(fs.readFileSync(p)) 禁止']), false);
});

test('bare empty catch is registered in the baseline', (t) => {
  const baseline = JSON.parse(fs.readFileSync(path.join(KIT, BASELINE_REL), 'utf8'));
  const counts = {};
  for (const root of SCAN_ROOTS) {
    const absRoot = path.join(KIT, root);
    if (!fs.existsSync(absRoot)) continue;
    for (const file of walkFiles(absRoot)) {
      const count = countBareEmptyCatch(fs.readFileSync(file, 'utf8'));
      if (count) counts[relOf(file)] = count;
    }
  }

  const problems = [];
  for (const [rel, count] of Object.entries(counts)) {
    const entry = baseline.files[rel];
    if (!entry) {
      problems.push(`${rel}: 新增裸 catch ×${count} —— 改成 catch { /* 理由 */ } 或在基线登记 max + reason`);
    } else if (count > entry.max) {
      problems.push(`${rel}: 裸 catch ${count} > 基线 ${entry.max} —— 更新基线 max 并写明理由`);
    }
  }
  for (const [rel, entry] of Object.entries(baseline.files)) {
    assert.ok(typeof entry.reason === 'string' && entry.reason.trim(), `${rel}: 基线条目缺少 reason`);
  }
  const shrunk = Object.entries(baseline.files)
    .filter(([rel, entry]) => (counts[rel] || 0) < entry.max)
    .map(([rel, entry]) => `${rel}: ${counts[rel] || 0}/${entry.max}`);
  if (shrunk.length) t.diagnostic(`存量已减少，可下调基线：${shrunk.join(', ')}`);

  assert.deepEqual(problems, []);
});

test('tools with a parseArgs wrapper route through the shared parser', () => {
  const toolsDir = path.join(KIT, 'tools');
  const problems = [];
  for (const name of fs.readdirSync(toolsDir).filter((n) => n.endsWith('.mjs'))) {
    const source = fs.readFileSync(path.join(toolsDir, name), 'utf8');
    // 用原始源码 + 行首锚点：arch-guard 的 stripComments 会被行注释里的 `src/*.mjs` 误判为块注释起点。
    if (/^\s*function\s+parseArgs\b/m.test(source) && !/from\s+['"]\.\.\/src\/cli\/tool-args\.mjs['"]/.test(source)) {
      problems.push(name);
    }
  }
  assert.deepEqual(problems, [], `请改用 src/cli/tool-args.mjs 的 parseToolArgs：${problems.join(', ')}`);
});

test('new JSON file reads go through readJsonSync', (t) => {
  assert.deepEqual(readJsonSync(path.join(KIT, 'package.json')).name, 'agentic-flow-kit');
  const dir = makeTmp('flow-kit-json-sync-');
  const bad = path.join(dir, 'bad.json');
  fs.writeFileSync(bad, '{', 'utf8');
  assert.throws(() => readJsonSync(bad), /invalid JSON: .*bad\.json/);
  assert.equal(readJsonOrNull(bad), null);
  assert.equal(readJsonOrNull(path.join(dir, 'missing.json')), null);
  const bom = path.join(dir, 'bom.json');
  fs.writeFileSync(bom, '\uFEFF{"ok":true}', 'utf8');
  assert.deepEqual(readJsonSync(bom), { ok: true });

  const since = process.env.FLOW_KIT_HYGIENE_SINCE || 'origin/main';
  const base = spawnSync('git', ['rev-parse', '--verify', '--quiet', since], { cwd: KIT, encoding: 'utf8' });
  if (base.status !== 0) {
    t.skip(`git baseline ${since} 不可用（可用 FLOW_KIT_HYGIENE_SINCE 指定）`);
    return;
  }
  const diff = spawnSync('git', ['diff', '-U0', '--diff-filter=ACMR', since, '--', ...JSON_SCAN_PATHS], {
    cwd: KIT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(diff.status, 0, diff.stderr);

  const added = new Map();
  let current = null;
  for (const line of diff.stdout.split(/\r?\n/)) {
    if (line.startsWith('+++ b/')) {
      current = line.slice(6);
      if (!added.has(current)) added.set(current, []);
    } else if (current && line.startsWith('+') && !line.startsWith('+++')) {
      added.get(current).push(line.slice(1));
    }
  }

  const problems = [];
  for (const [rel, lines] of added) {
    if (rel === 'src/install/atomic.mjs') continue; // 统一入口自身的实现
    if (hasBareJsonRead(lines)) problems.push(rel);
  }
  assert.deepEqual(
    problems,
    [],
    `新增裸 JSON.parse(readFileSync(...))：${problems.join(', ')}；请改用 src/install/atomic.mjs 的 readJsonSync`,
  );
});
