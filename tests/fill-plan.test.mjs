import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';
import { renderPlan } from '../templates/engine/.agents/scripts/fill-plan.mjs';

// BACKLOG #50：fill-plan 的 --dry-run 与未知选项语义。
// --dry-run 只打印将写入的路径与内容，不创建/修改任何文件；未知选项 exit 2 并点名。

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(KIT, 'templates', 'engine', '.agents', 'scripts', 'fill-plan.mjs');

function project() {
  return makeTmp('fk-fill-plan-');
}

function run(root, args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_PROJECT_ROOT: root },
  });
}

// 带 node 预载参数的运行器（TZ 伪造时钟用）：--import <preload> 先于 fill-plan 求值。
function runWithNodeArgs(root, nodeArgs, args) {
  return spawnSync(process.execPath, [...nodeArgs, SCRIPT, ...args], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_PROJECT_ROOT: root },
  });
}

function localDate() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function fmDate(text) {
  const m = /^日期: (.+)$/m.exec(text);
  return m ? m[1] : null;
}

test('fill-plan --dry-run prints the target path and content without writing', () => {
  const root = project();
  const out = path.join(root, 'out', 'plan.md');
  const r = run(root, ['--topic', 'demo', '--level', 'L1', '--output', out, '--dry-run']);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.ok(r.stdout.includes(out), `stdout 应包含目标路径 ${out}：\n${r.stdout}`);
  assert.match(r.stdout, /# PLAN — demo/, r.stdout);
  assert.equal(fs.existsSync(path.join(root, 'out')), false, '--dry-run 不得创建目标目录');
});

test('fill-plan unknown option exits 2 and names the option', () => {
  const root = project();
  const out = path.join(root, 'out', 'plan.md');
  const r = run(root, ['--topic', 'demo', '--output', out, '--bogus-flag']);
  assert.equal(r.status, 2, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, /--bogus-flag/, r.stderr);
  assert.match(r.stderr, /用法/, r.stderr);
  assert.equal(fs.existsSync(out), false, '未知选项不得落盘');
});

// BACKLOG #58：日期取输出文件名前缀（文档日期的兜底权威），与机器时钟无关。
test('fill-plan frontmatter date follows the output filename date prefix', () => {
  const root = project();
  const out = path.join(root, 'workflow', 'plans', '2026-03-09-foo.md');
  const r = run(root, ['--topic', 'foo', '--level', 'L1', '--output', out]);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.equal(fmDate(fs.readFileSync(out, 'utf8')), '2026-03-09');
});

// BACKLOG #58：文件名无日期前缀时取本地日历日，不取 UTC 今天。
test('fill-plan frontmatter date without a filename prefix is the local calendar day', () => {
  const root = project();
  const out = path.join(root, 'plans', 'plan.md');
  const r = run(root, ['--topic', 'local', '--level', 'L1', '--output', out]);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.equal(fmDate(fs.readFileSync(out, 'utf8')), localDate());
});

// BACKLOG #58 防回归：本机 Node（Windows）不认 TZ 环境变量（实测 Kiritimati / Pago_Pago
// 偏移同为 +08:00），改用 --import 预载伪造 Date——UTC 时刻 2026-12-04T20:00Z，
// 对应本地（UTC+8）2026-12-05 04:00。若实现取 UTC 日会写成 2026-12-04。
test('fill-plan date is the local calendar day, not the UTC day', () => {
  const root = project();
  const out = path.join(root, 'plans', 'plan.md');
  const preload = 'data:text/javascript,' + encodeURIComponent([
    'const RealDate = Date;',
    'const instant = RealDate.parse("2026-12-04T20:00:00Z");',
    'globalThis.Date = class FakeDate extends RealDate {',
    '  constructor(...args) { if (args.length) super(...args); else super(instant); }',
    '  static now() { return instant; }',
    '  getFullYear() { return 2026; }',
    '  getMonth() { return 11; }',
    '  getDate() { return 5; }',
    '};',
  ].join('\n'));
  const r = runWithNodeArgs(root, ['--import', preload], ['--topic', 'fake-clock', '--level', 'L1', '--output', out]);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.equal(fmDate(fs.readFileSync(out, 'utf8')), '2026-12-05', '本地日历日优先于 UTC 日（UTC 为 2026-12-04）');
});

// BACKLOG #56：仅 L1 实际生成后提示 --batch 一次代录；--dry-run 与 L2 不提示。
test('fill-plan L1 generation prints the --batch confirmation hint', () => {
  const root = project();
  const hint = '应在首次确认时就用 --batch 一次代录';
  const l1 = run(root, ['--topic', 'hint', '--level', 'L1', '--output', path.join(root, 'plans', 'l1.md')]);
  assert.equal(l1.status, 0, `${l1.stdout}\n${l1.stderr}`);
  assert.ok(l1.stdout.includes('ℹ️  确认提示：这句用户原话若同时覆盖多份 L1 文档，应在首次确认时就用 --batch 一次代录——逐份确认后，同一句原话不能再用于其他文档。'), l1.stdout);

  const l2 = run(root, ['--topic', 'hint', '--level', 'L2', '--output', path.join(root, 'plans', 'l2.md')]);
  assert.equal(l2.status, 0, `${l2.stdout}\n${l2.stderr}`);
  assert.equal(l2.stdout.includes(hint), false, l2.stdout);

  const dry = run(root, ['--topic', 'hint', '--level', 'L1', '--output', path.join(root, 'plans', 'dry.md'), '--dry-run']);
  assert.equal(dry.status, 0, `${dry.stdout}\n${dry.stderr}`);
  assert.equal(dry.stdout.includes(hint), false, dry.stdout);
});

// BACKLOG #56：起草门拒绝的 L1 路径也要给出 --batch 提示——首次被拒即转去确认时，
// 成功路径的提示还没机会出现，那句原话却已被用掉。
// 夹具：同名 incident 的「时间线」缺「用户确认」条目 → 起草门 fail-closed（exit 2）。
function unconfirmedIncident() {
  const root = project();
  const inc = path.join(root, 'workflow', 'incidents', 'gate.md');
  fs.mkdirSync(path.dirname(inc), { recursive: true });
  fs.writeFileSync(inc, [
    '---', '状态: open', '级别: L1', '日期: 2026-11-20', '---', '',
    '# INCIDENT — gate', '', '## 时间线', '', '- 2026-11-20 发现问题', '',
  ].join('\n'));
  return { root, out: path.join(root, 'workflow', 'plans', 'gate.md') };
}

test('fill-plan L1 gate rejection prints the --batch confirmation hint', () => {
  const { root, out } = unconfirmedIncident();
  const r = run(root, ['--topic', 'gate', '--level', 'L1', '--output', out]);
  assert.equal(r.status, 2, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, /起草门未过/, r.stderr);
  assert.ok(r.stdout.includes('ℹ️  确认提示：这句用户原话若同时覆盖多份 L1 文档，应在首次确认时就用 --batch 一次代录——逐份确认后，同一句原话不能再用于其他文档。'), r.stdout);
  assert.equal(fs.existsSync(out), false, '起草门拒绝时不得落盘');
});

test('fill-plan L2 gate rejection does not print the --batch confirmation hint', () => {
  const { root, out } = unconfirmedIncident();
  const r = run(root, ['--topic', 'gate', '--level', 'L2', '--output', out]);
  assert.equal(r.status, 2, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, /起草门未过/, r.stderr);
  assert.equal(r.stdout.includes('确认提示'), false, r.stdout);
});

// 既有的显式 date 调用行为不变。
test('renderPlan keeps an explicit date', () => {
  assert.equal(fmDate(renderPlan({ topic: 'explicit', level: 'L2', date: '2026-03-09' }).frontmatter), '2026-03-09');
});
