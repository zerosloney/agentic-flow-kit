import { test } from 'node:test';
import { makeTmp } from './helpers/tmp.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { applyPlan } from '../src/install/apply.mjs';
import { BASELINE_DIR, listBaselines, mergeThreeWay, readBaseline } from '../src/install/baseline.mjs';
import { MANIFEST_REL, readManifest, sha256Text } from '../src/install/manifest.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');

function tmpRepo() {
  const dir = makeTmp('flow-kit-baseline-');
  spawnSync('git', ['init', '-q'], { cwd: dir });
  return dir;
}

function run(args, cwd) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
  });
}

function json(r) {
  assert.equal(r.stdout.trim().startsWith('{'), true, `expected JSON, got: ${r.stdout.slice(0, 300)}`);
  return JSON.parse(r.stdout);
}

function planFor(target, rel, text) {
  return {
    target,
    entries: [{
      srcAbs: null,
      targetRel: rel,
      category: 'engine',
      priority: 10,
      kind: 'file',
      getText: () => text,
    }],
  };
}

function apply({ target, rel = 'notes/config.txt', text, manifest = { files: {} }, baseline = true, force = false, benignUnchanged = false }) {
  return applyPlan({
    plan: planFor(target, rel, text),
    vars: {},
    manifest,
    dryRun: false,
    force,
    baseline,
    benignUnchanged,
    log: () => {},
  });
}

test('install writes baselines and records baselineVersion without touching hashes', () => {
  const dir = tmpRepo();
  const r = run(['install', '--agent', 'claude', '--stack', 'node', '--target', '.', '--json'], dir);
  assert.equal(r.status, 0, r.stderr);
  const out = json(r);
  assert.equal(out.baseline, true);

  const target = path.join(dir, 'AGENTS.md');
  assert.equal(fs.readFileSync(path.join(dir, BASELINE_DIR, 'AGENTS.md'), 'utf8'), fs.readFileSync(target, 'utf8'));
  assert.equal(fs.existsSync(path.join(dir, BASELINE_DIR, '.claude/settings.json')), false);

  const manifest = readManifest(dir);
  assert.equal(manifest.baseline, true);
  assert.equal(manifest.baselineVersion, manifest.version);
  assert.equal(Object.keys(manifest.files).some((rel) => rel.startsWith('.agents/.kit/')), false);
  assert.ok(Object.keys(manifest.files).length > 100);
  assert.equal(Object.keys(manifest.files).some((rel) => rel.startsWith('.agents/scripts/')
    || rel.startsWith('.agents/tests/') || /^\.agents\/hooks\/.*\.(cjs|mjs)$/.test(rel)), false);
  assert.equal(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8').includes('.agents/.kit/'), true);

  const doctor = json(run(['doctor', '--target', '.', '--json'], dir));
  assert.equal(doctor.summary.failed, 0);
  const check = doctor.checks.find((item) => item.name === 'baseline');
  assert.ok(check);
  assert.equal(check.ok, true);
});

test('three-way merge keeps user changes and applies template changes from different regions', () => {
  const dir = tmpRepo();
  const rel = 'notes/config.txt';
  const initial = 'a\nb\nc\nd\n';
  const first = apply({ target: dir, rel, text: initial });
  assert.equal(first.stats.create, 1);
  assert.equal(readBaseline(dir, rel), initial);

  const user = 'A\nb\nc\nd\n';
  fs.writeFileSync(path.join(dir, rel), user, 'utf8');
  const theirs = 'a\nb\nc\nD\n';
  const merged = apply({ target: dir, rel, text: theirs, manifest: { files: first.files } });

  assert.equal(merged.stats.merge, 1);
  assert.equal(merged.stats.conflict, 0);
  assert.equal(fs.readFileSync(path.join(dir, rel), 'utf8'), 'A\nb\nc\nD\n');
  // manifest 记录模板侧哈希；合并结果不参与哈希，避免下次升级误覆盖用户内容。
  assert.equal(merged.files[rel], sha256Text(theirs));
  assert.equal(readBaseline(dir, rel), theirs);

  const again = apply({ target: dir, rel, text: theirs, manifest: { files: merged.files }, benignUnchanged: true });
  assert.equal(again.stats.merge, 0);
  assert.equal(again.stats.conflict, 0);
  assert.equal(again.stats.skip, 1);
  assert.equal(fs.readFileSync(path.join(dir, rel), 'utf8'), 'A\nb\nc\nD\n');
});

test('same-region conflicts write markers, keep the old manifest hash and count a conflict', () => {
  const dir = tmpRepo();
  const rel = 'notes/conflict.txt';
  const initial = 'value\n';
  const first = apply({ target: dir, rel, text: initial });
  fs.writeFileSync(path.join(dir, rel), 'user value\n', 'utf8');

  const merged = apply({ target: dir, rel, text: 'kit value\n', manifest: { files: first.files } });
  assert.equal(merged.stats.conflict, 1);
  assert.deepEqual(merged.conflicts, [rel]);
  assert.deepEqual(merged.conflictPaths, [rel]);
  assert.equal(merged.files[rel], first.files[rel]);
  const text = fs.readFileSync(path.join(dir, rel), 'utf8');
  assert.match(text, /<<<<<<< current/);
  assert.match(text, /=======/);
  assert.match(text, />>>>>>> kit/);
});

test('without a baseline or for binary files the old hash-skip behavior is kept', () => {
  const dir = tmpRepo();
  const rel = 'notes/legacy.txt';
  const first = apply({ target: dir, rel, text: 'old\n', baseline: false });
  fs.writeFileSync(path.join(dir, rel), 'user\n', 'utf8');
  const skipped = apply({ target: dir, rel, text: 'new\n', manifest: { files: first.files }, baseline: false });
  assert.equal(skipped.stats.conflict, 1);
  assert.equal(fs.readFileSync(path.join(dir, rel), 'utf8'), 'user\n');

  const binRel = 'assets/logo.png';
  const binFirst = apply({ target: dir, rel: binRel, text: 'fake-binary\n' });
  fs.writeFileSync(path.join(dir, binRel), 'user-binary\n', 'utf8');
  const binSkipped = apply({ target: dir, rel: binRel, text: 'new-binary\n', manifest: { files: binFirst.files } });
  assert.equal(binSkipped.stats.conflict, 1);
  assert.equal(fs.readFileSync(path.join(dir, binRel), 'utf8'), 'user-binary\n');
});

test('--no-baseline disables baselines and is replayed by upgrade', () => {
  const dir = tmpRepo();
  const r = run(['install', '--agent', 'claude', '--stack', 'node', '--target', '.', '--json', '--no-baseline'], dir);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(json(r).baseline, false);
  assert.equal(fs.existsSync(path.join(dir, BASELINE_DIR)), false);
  let manifest = readManifest(dir);
  assert.equal(manifest.baseline, false);
  assert.equal(manifest.baselineVersion, null);

  const upgrade = json(run(['upgrade', '--target', '.', '--json'], dir));
  assert.equal(upgrade.baseline, false);
  manifest = readManifest(dir);
  assert.equal(manifest.baseline, false);

  const reenabled = json(run(['upgrade', '--target', '.', '--json', '--baseline'], dir));
  assert.equal(reenabled.baseline, true);
  assert.ok(fs.existsSync(path.join(dir, BASELINE_DIR)));
});

test('prune --baseline removes only orphan baselines', () => {  const dir = tmpRepo();
  assert.equal(run(['install', '--agent', 'claude', '--stack', 'node', '--target', '.', '--json'], dir).status, 0);
  const orphan = path.join(dir, BASELINE_DIR, 'notes/orphan.txt');
  fs.mkdirSync(path.dirname(orphan), { recursive: true });
  fs.writeFileSync(orphan, 'orphan\n', 'utf8');
  const managed = path.join(dir, BASELINE_DIR, 'AGENTS.md');
  assert.equal(fs.existsSync(managed), true);

  const keep = json(run(['prune', '--target', '.', '--json'], dir));
  assert.equal(keep.baselines, 0);
  assert.equal(fs.existsSync(orphan), true);

  const pruned = json(run(['prune', '--target', '.', '--json', '--baseline'], dir));
  assert.equal(pruned.baselines, 1);
  assert.deepEqual(pruned.items, [{ path: 'notes/orphan.txt', action: 'baseline-delete' }]);
  assert.equal(fs.existsSync(orphan), false);
  assert.equal(fs.existsSync(managed), true);
});

test('uninstall removes the baseline tree with the rest of the managed state', () => {
  const dir = tmpRepo();
  assert.equal(run(['install', '--agent', 'claude', '--stack', 'node', '--target', '.', '--json'], dir).status, 0);
  assert.equal(fs.existsSync(path.join(dir, BASELINE_DIR)), true);
  const r = run(['uninstall', '--target', '.', '--json'], dir);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.existsSync(path.join(dir, BASELINE_DIR)), false);
});

function commitAll(dir) {
  // CI runner 无全局 git 身份：仓库级配置，避免 "Author identity unknown" 环境差异。
  spawnSync('git', ['config', 'user.email', 'test@local'], { cwd: dir });
  spawnSync('git', ['config', 'user.name', 'flow-kit test'], { cwd: dir });
  spawnSync('git', ['add', '-A'], { cwd: dir });
  const c = spawnSync('git', ['commit', '--no-verify', '-q', '-m', 'init'], { cwd: dir, encoding: 'utf8' });
  assert.equal(c.status, 0, c.stderr);
}

test('--baseline-only rebuilds the baseline after a fresh clone wipes .agents/.kit', () => {
  const dir = tmpRepo();
  const installArgs = ['install', '--agent', 'claude', '--stack', 'node', '--target', '.', '--json'];
  assert.equal(run(installArgs, dir).status, 0);
  // 基线被 .gitignore 忽略：提交后删掉 .agents/.kit 模拟 fresh clone / git clean -fdx。
  commitAll(dir);
  fs.rmSync(path.join(dir, BASELINE_DIR), { recursive: true, force: true });
  assert.equal(fs.existsSync(path.join(dir, BASELINE_DIR)), false);

  const warned = run(['doctor', '--target', '.'], dir);
  assert.match(`${warned.stdout}${warned.stderr}`, /--baseline-only/);

  const r = run([...installArgs, '--baseline-only'], dir);
  assert.equal(r.status, 0, r.stderr);
  const out = json(r);
  assert.equal(out.baselineOnly, true);
  assert.ok(out.rebuilt.length > 0);

  const doctor = run(['doctor', '--target', '.'], dir);
  const text = `${doctor.stdout}${doctor.stderr}`;
  assert.doesNotMatch(text, /未找到基线目录/);
  assert.match(text, /基线：\d+ 个文件/);

  assert.ok(listBaselines(dir).length > 0);
  const status = spawnSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8' });
  assert.equal(status.stdout.trim(), '');
});

test('--baseline-only skips files whose on-disk content the user modified', () => {
  const dir = tmpRepo();
  assert.equal(run(['install', '--agent', 'claude', '--stack', 'node', '--target', '.'], dir).status, 0);
  fs.appendFileSync(path.join(dir, 'AGENTS.md'), 'user edit\n', 'utf8');
  fs.rmSync(path.join(dir, BASELINE_DIR), { recursive: true, force: true });

  const r = run(['install', '--agent', 'claude', '--stack', 'node', '--target', '.', '--json', '--baseline-only'], dir);
  assert.equal(r.status, 0, r.stderr);
  const out = json(r);
  assert.ok(out.skipped.includes('AGENTS.md'), `expected AGENTS.md in skipped: ${out.skipped}`);
  assert.ok(!out.rebuilt.includes('AGENTS.md'));
  assert.ok(out.rebuilt.length > 0);
  assert.equal(fs.existsSync(path.join(dir, BASELINE_DIR, 'AGENTS.md')), false);
  assert.ok(listBaselines(dir).length > 0);
});

test('--baseline-only replays manifest.language so en installs rebuild without --lang', () => {
  const dir = tmpRepo();
  assert.equal(run(['install', '--agent', 'claude', '--stack', 'node', '--lang', 'en', '--target', '.', '--json'], dir).status, 0);
  fs.rmSync(path.join(dir, BASELINE_DIR), { recursive: true, force: true });

  // 不带 --lang 重跑（CLI 默认 zh-CN）：必须按 manifest 语言（en）渲染，否则整盘语言不符 skipped。
  const r = run(['install', '--agent', 'claude', '--stack', 'node', '--target', '.', '--json', '--baseline-only'], dir);
  assert.equal(r.status, 0, r.stderr);
  const out = json(r);
  assert.ok(out.rebuilt.length > 100, `expected mass rebuild, got ${out.rebuilt.length}`);
  assert.deepEqual(out.skipped, []);

  const doctor = run(['doctor', '--target', '.'], dir);
  const text = `${doctor.stdout}${doctor.stderr}`;
  assert.doesNotMatch(text, /未找到基线目录/);
  assert.match(text, /基线：\d+ 个文件/);
});

test('--baseline-only --dry-run reports the lists and writes nothing', () => {
  const dir = tmpRepo();
  assert.equal(run(['install', '--agent', 'claude', '--stack', 'node', '--target', '.', '--json'], dir).status, 0);
  fs.rmSync(path.join(dir, BASELINE_DIR), { recursive: true, force: true });

  const r = run(['install', '--agent', 'claude', '--stack', 'node', '--target', '.', '--json', '--dry-run', '--baseline-only'], dir);
  assert.equal(r.status, 0, r.stderr);
  const out = json(r);
  assert.equal(out.baselineOnly, true);
  assert.ok(out.rebuilt.length > 0);
  assert.equal(out.manifest, null);
  assert.equal(fs.existsSync(path.join(dir, BASELINE_DIR)), false);
});

test('--baseline-only without a manifest exits 3', () => {
  const dir = tmpRepo();
  const r = run(['install', '--agent', 'claude', '--stack', 'node', '--target', '.', '--baseline-only'], dir);
  assert.equal(r.status, 3);
  assert.match(`${r.stdout}${r.stderr}`, /install/);
});

test('applyPlan preserves user file when git is signal-killed', () => {
  // mergeThreeWay 单源在 kernel（无 exec 注入点）；信号退出 → unavailable 的语义
  // 由 kernel 内联保证（#82），本用例只保留真实 PATH 路径的验收。
  if (process.platform !== 'win32') {
    const dir = tmpRepo();
    const rel = 'notes/signal.txt';
    const first = apply({ target: dir, rel, text: 'v1\n' });
    fs.writeFileSync(path.join(dir, rel), 'user precious edit\n', 'utf8');

    const shimDir = makeTmp('flow-kit-git-sigkill-');
    fs.writeFileSync(path.join(shimDir, 'git'), '#!/bin/sh\nkill -9 $$\n', { mode: 0o755 });
    const prevPath = process.env.PATH;
    try {
      process.env.PATH = `${shimDir}${path.delimiter}${prevPath}`;
      const res = apply({ target: dir, rel, text: 'kit v2\n', manifest: { files: first.files } });
      assert.equal(res.stats.conflict, 1);
      assert.equal(res.stats.conflictKeep, 1);
      assert.equal(fs.readFileSync(path.join(dir, rel), 'utf8'), 'user precious edit\n');
    } finally {
      process.env.PATH = prevPath;
    }
  }
});

// issue #102（2026-12-06 装户实证）：基线目录被 .gitignore 忽略，旧装户 / fresh clone 后无基线文本——
// 原实现直接落 conflictKeep 且不写基线，「已安装后被修改，跳过」每次升级重现，三方合并永远不可达。
// 修法：基线缺失时按 manifest 记录的模板侧哈希，从 git 历史找回工具写入的原文作 base。
// 不能拿磁盘现文充基线（issue 正文的原建议）：实测下一轮 base === ours，git merge-file 直接取新模板、抹掉用户改动。

// 旧装户形态：安装产物 + manifest 入库（无基线）。
function legacyRepo(dir, rel, initial) {
  const first = apply({ target: dir, rel, text: initial, baseline: false });
  fs.mkdirSync(path.join(dir, path.dirname(MANIFEST_REL)), { recursive: true });
  fs.writeFileSync(path.join(dir, MANIFEST_REL), JSON.stringify({ files: first.files }));
  commitAll(dir);
  return first;
}

test('missing baseline is recovered from git history: legacy installs merge instead of being skipped forever (issue #102)', () => {
  const dir = tmpRepo();
  const rel = 'notes/legacy.txt';
  const first = legacyRepo(dir, rel, 'a\nb\nc\nd\n');
  fs.writeFileSync(path.join(dir, rel), 'A\nb\nc\nd\n', 'utf8');
  commitAll(dir);

  const theirs = 'a\nb\nc\nD\n';
  const merged = apply({ target: dir, rel, text: theirs, manifest: { files: first.files } });
  assert.equal(merged.stats.merge, 1);
  assert.equal(merged.stats.conflict, 0);
  // 用户改动（A）与新模板 delta（D）都在——磁盘现文作基线的做法在这里只会剩下 a b c D
  assert.equal(fs.readFileSync(path.join(dir, rel), 'utf8'), 'A\nb\nc\nD\n');
  assert.equal(readBaseline(dir, rel), theirs);
  assert.equal(merged.files[rel], sha256Text(theirs));

  // 同一模板再跑：不再是死路
  const again = apply({ target: dir, rel, text: theirs, manifest: { files: merged.files }, benignUnchanged: true });
  assert.equal(again.stats.conflict, 0);
  assert.equal(fs.readFileSync(path.join(dir, rel), 'utf8'), 'A\nb\nc\nD\n');
});

test('after a merge the baseline can be wiped again (fresh clone): the next upgrade still merges via an older tool version in git (issue #102)', () => {
  const dir = tmpRepo();
  const rel = 'notes/reclone.txt';
  const first = legacyRepo(dir, rel, 'a\nb\nc\nd\ne\nf\n');
  fs.writeFileSync(path.join(dir, rel), 'A\nb\nc\nd\ne\nf\n', 'utf8');
  commitAll(dir);
  const v2 = 'a\nb\nc\nd\ne\nF\n';
  const merged = apply({ target: dir, rel, text: v2, manifest: { files: first.files } });
  assert.equal(merged.stats.merge, 1);
  // 合并产物与新 manifest 入库；纯模板 v2 从未落盘，历史里只有合并结果。基线目录不随 clone 传播。
  fs.writeFileSync(path.join(dir, MANIFEST_REL), JSON.stringify({ files: merged.files }));
  commitAll(dir);
  fs.rmSync(path.join(dir, BASELINE_DIR), { recursive: true, force: true });
  assert.equal(readBaseline(dir, rel), null);

  // base 只能取到历史原文（首版）：用户改动（第 1 行）与两版模板改动（第 3、6 行）互不相邻
  const v3 = 'a\nb\nC\nd\ne\nF\n';
  const next = apply({ target: dir, rel, text: v3, manifest: { files: merged.files } });
  assert.equal(next.stats.merge, 1);
  assert.equal(next.stats.conflict, 0);
  assert.equal(fs.readFileSync(path.join(dir, rel), 'utf8'), 'A\nb\nC\nd\ne\nF\n');
  assert.equal(readBaseline(dir, rel), v3);
});

test('an older base turns adjacent template deltas into conflict markers, not a silent wrong merge (issue #102)', () => {
  const dir = tmpRepo();
  const rel = 'notes/adjacent.txt';
  const first = legacyRepo(dir, rel, 'a\nb\nc\nd\n');
  fs.writeFileSync(path.join(dir, rel), 'A\nb\nc\nd\n', 'utf8');
  commitAll(dir);
  const merged = apply({ target: dir, rel, text: 'a\nb\nc\nD\n', manifest: { files: first.files } });
  assert.equal(merged.stats.merge, 1);
  fs.writeFileSync(path.join(dir, MANIFEST_REL), JSON.stringify({ files: merged.files }));
  commitAll(dir);
  fs.rmSync(path.join(dir, BASELINE_DIR), { recursive: true, force: true });

  // 新模板改第 3 行，紧挨上一版模板改过的第 4 行：两块并成同一冲突区，两侧内容不同 → 出冲突标记
  const next = apply({ target: dir, rel, text: 'a\nb\nC\nD\n', manifest: { files: merged.files } });
  assert.equal(next.stats.merge, 0);
  assert.equal(next.stats.conflict, 1);
  assert.match(fs.readFileSync(path.join(dir, rel), 'utf8'), /<<<<<<< current/);
  assert.equal(readBaseline(dir, rel), null);
});

test('no tool-written version in git: the conflict-keep behavior is kept and nothing is written as baseline (issue #102)', () => {
  const dir = tmpRepo();
  const rel = 'notes/never-committed.txt';
  const first = apply({ target: dir, rel, text: 'old\n', baseline: false });
  fs.writeFileSync(path.join(dir, rel), 'user\n', 'utf8'); // 工具原文从未入库
  fs.mkdirSync(path.join(dir, path.dirname(MANIFEST_REL)), { recursive: true });
  fs.writeFileSync(path.join(dir, MANIFEST_REL), JSON.stringify({ files: first.files }));
  commitAll(dir);
  const kept = apply({ target: dir, rel, text: 'new\n', manifest: { files: first.files } });
  assert.equal(kept.stats.conflict, 1);
  assert.equal(kept.stats.conflictKeep, 1);
  assert.equal(fs.readFileSync(path.join(dir, rel), 'utf8'), 'user\n');
  assert.equal(readBaseline(dir, rel), null);

  // 非 git 目录同样回落
  const plain = makeTmp('flow-kit-baseline-nogit-');
  const noGit = apply({ target: plain, rel, text: 'old\n', baseline: false });
  fs.writeFileSync(path.join(plain, rel), 'user\n', 'utf8');
  const keptToo = apply({ target: plain, rel, text: 'new\n', manifest: { files: noGit.files } });
  assert.equal(keptToo.stats.conflictKeep, 1);
  assert.equal(fs.readFileSync(path.join(plain, rel), 'utf8'), 'user\n');
});

test('a recovered base still writes conflict markers when user and template touch the same region (issue #102)', () => {
  const dir = tmpRepo();
  const rel = 'notes/legacy-conflict.txt';
  const first = legacyRepo(dir, rel, 'value\n');
  fs.writeFileSync(path.join(dir, rel), 'user value\n', 'utf8');
  commitAll(dir);
  const merged = apply({ target: dir, rel, text: 'kit value\n', manifest: { files: first.files } });
  assert.equal(merged.stats.conflict, 1);
  assert.match(fs.readFileSync(path.join(dir, rel), 'utf8'), /<<<<<<< current/);
  assert.equal(readBaseline(dir, rel), null);
});

test('a CRLF, non-ASCII tool version committed as-is is still recovered (hash is CRLF-normalized, batch sizes are bytes) (issue #102)', () => {
  const dir = tmpRepo();
  // 机器全局 core.autocrlf=true 时入库会被转成 LF；关掉转换，确保仓里就是 CRLF 字节
  spawnSync('git', ['config', 'core.autocrlf', 'false'], { cwd: dir });
  const rel = 'notes/crlf.txt';
  const first = legacyRepo(dir, rel, '名称=a\r\n路径=b\r\n');
  fs.writeFileSync(path.join(dir, rel), '名称=A\r\n路径=b\r\n', 'utf8');
  commitAll(dir);
  const theirs = '名称=a\r\n路径=b\r\n备注=c\r\n';
  const merged = apply({ target: dir, rel, text: theirs, manifest: { files: first.files } });
  assert.equal(merged.stats.merge, 1);
  assert.equal(merged.stats.conflict, 0);
  // mergeThreeWay 输出按 CRLF→LF 归一
  assert.equal(fs.readFileSync(path.join(dir, rel), 'utf8'), '名称=A\n路径=b\n备注=c\n');
  assert.equal(readBaseline(dir, rel), theirs);
});
