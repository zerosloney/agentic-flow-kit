import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';
import { findReusedDelegatedQuote } from '../templates/engine/.agents/scripts/quote-grounding.mjs';

// tasks-path（2026-11-18）：pipeline-run 自动化产物落 workflow/tasks/<task>/，
// 执行器人件门（intent-confirm / plan-confirm）以 --delegated 过 confirm-doc。
// DOC_RE 闭集曾只含手动四目录 → tasks 文档被静默跳过（exit 0、零写入）→
// pipeline 误判已确认 → docsCommit「nothing to commit」→ gate-fail。
// 本文件锁定：tasks 路径可确认（落台账 + 状态前移），非法层级仍拒绝。

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');

function tmpRoot() {
  const dir = makeTmp('fk-confirm-tasks-');
  spawnSync('git', ['init', '-q'], { cwd: dir });
  return dir;
}

function run(args, cwd, env = {}) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd, encoding: 'utf8', env: { ...process.env, FLOW_KIT_TEST: '1', ...env },
  });
}

function writeDoc(root, rel, status = 'draft') {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, `---\n状态: ${status}\n级别: L1\n日期: 2026-11-18\n---\n# PLAN — demo\n\n## 入口\n- 来源：工单\n- 目标：验证 tasks 路径确认\n`);
  return abs;
}

function readLedger(root) {
  const shardDir = path.join(root, '.agents', 'confirmations.d');
  const rows = [];
  if (fs.existsSync(shardDir)) {
    for (const f of fs.readdirSync(shardDir)) {
      for (const line of fs.readFileSync(path.join(shardDir, f), 'utf8').split(/\r?\n/)) {
        if (line.trim()) rows.push(JSON.parse(line));
      }
    }
  }
  return rows;
}

// 跨文档引文复用门（BACKLOG 48）夹具：plan 文档；acceptance=true 时带可关单的验收节
// （done 前置的格式门要求 [x] 项逐条「证据：」标注）。heading 覆盖节名（lite 模板节名为
// 「验证与验收（lite）」，BACKLOG #62）；unchecked=true 模拟未勾验项。
function writePlan(root, rel, status = 'draft', { acceptance = false, heading = '验收标准', unchecked = false } = {}) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const lines = [
    '---', `状态: ${status}`, '级别: L1', '日期: 2026-11-18', '---',
    '# PLAN — demo', '', '## 入口', '- 来源：工单', '- 目标：验证跨文档引文复用门',
  ];
  if (acceptance) lines.push('', `## ${heading}`, `- [${unchecked ? ' ' : 'x'}] 两跳确认放行`, '  证据：node --test tests/confirm-doc-tasks-path.test.mjs');
  fs.writeFileSync(abs, `${lines.join('\n')}\n`);
  return abs;
}

test('confirm-doc accepts workflow/tasks/<task>/plan.md: ledger row + draft→approved', () => {
  const root = tmpRoot();
  const rel = 'workflow/tasks/2026-11-18-demo/plan.md';
  writeDoc(root, rel);
  const r = run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', '原话：就按这个计划做', '--root', root], root);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.ok(!`${r.stdout}${r.stderr}`.includes('路径须匹配'), `${r.stdout}\n${r.stderr}`);
  const rows = readLedger(root);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].doc, rel);
  assert.equal(rows[0].source, 'chat-delegated');
  assert.equal(rows[0].quote, '原话：就按这个计划做');
  assert.equal(rows[0].stage, 'approved');
  assert.match(fs.readFileSync(path.join(root, rel), 'utf8'), /^状态: approved$/m);
});

test('confirm-doc refuses L2 task intent done when the sibling spec is missing', () => {
  const root = tmpRoot();
  const rel = 'workflow/tasks/2026-11-18-demo/intent.md';
  writeDoc(root, rel, 'approved');
  const abs = path.join(root, rel);
  fs.writeFileSync(abs, fs.readFileSync(abs, 'utf8').replace('级别: L1', '级别: L2'));
  const r = run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', '原话：可以关单', '--root', root], root);
  assert.equal(r.status, 2, `${r.stdout}\n${r.stderr}`);
  assert.match(`${r.stdout}${r.stderr}`, /同名 spec/);
  assert.match(fs.readFileSync(abs, 'utf8'), /^状态: approved$/m);
  assert.equal(readLedger(root).length, 0);
});

test('confirm-doc still rejects tasks paths that are not exactly <task>/<file>.md', () => {
  const root = tmpRoot();
  const flat = 'workflow/tasks/plan.md'; // 缺任务目录层
  const deep = 'workflow/tasks/a/b/c.md'; // 超出一层
  writeDoc(root, flat);
  writeDoc(root, deep);
  for (const rel of [flat, deep]) {
    const r = run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', '原话：尝试非法层级', '--root', root], root);
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`); // 跳过不落账，进程仍 0（与四目录外路径同语义）
    assert.ok(`${r.stdout}${r.stderr}`.includes('路径须匹配'), `${rel}: ${r.stdout}\n${r.stderr}`);
  }
  assert.equal(readLedger(root).length, 0);
  assert.match(fs.readFileSync(path.join(root, flat), 'utf8'), /^状态: draft$/m);
  assert.match(fs.readFileSync(path.join(root, deep), 'utf8'), /^状态: draft$/m);
});

// ---- 跨界一致性（2026-11-18）：confirm-doc 收编 tasks 路径后，check-ledger-invariant 的行级校验④
// 与 docExists 若仍闭死于手动四目录，tasks 行一旦过 confirm 落台账（append-only，污染不可逆）必
// HARD-BLOCK「doc 路径不在 workflow 四目录协议内」→ gate-fail 只是后移一格。本组用例锁定：
// 已提交的 tasks 台账行过不变量（正例），协议外路径仍被拦（负例，其余各项合规仅 doc 越界）。

const CHECKER = path.join(KIT, 'templates', 'engine', '.agents', 'scripts', 'check-ledger-invariant.mjs');

function commitAll(root, msg) {
  // 不变量只对「有提交史的路径」做终树行级校验（零提交历史静默跳过）——不 commit 则断裂复现不出
  for (const args of [['config', 'user.email', 'test@example.com'], ['config', 'user.name', 'tester'], ['add', '-A'], ['commit', '-q', '-m', msg]]) {
    const r = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  }
}

// commitAllDated：指定 author/committer date 提交（BACKLOG #62 生效日判定读 git 首加 author date）。
function commitAllDated(root, msg, date) {
  for (const args of [['config', 'user.email', 'test@example.com'], ['config', 'user.name', 'tester'], ['add', '-A']]) {
    const r = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  }
  const r = spawnSync('git', ['commit', '-q', '-m', msg], {
    cwd: root, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  });
  assert.equal(r.status, 0, `git commit: ${r.stderr}`);
}

// seedHead：给仓库一个初始提交（HEAD）而不提交 incident——模拟「仓库已在用、incident 刚立档
// 未入库」的未跟踪现场；零提交仓库会命中 no-git 豁免，测不到修复前置门。
function seedHead(root) {
  fs.writeFileSync(path.join(root, 'README.md'), 'baseline\n');
  commitAll(root, 'c0: baseline');
}

function runChecker(root) {
  return spawnSync(process.execPath, [CHECKER, '--root', root], { cwd: root, encoding: 'utf8' });
}

test('check-ledger-invariant accepts committed ledger row pointing at workflow/tasks doc', () => {
  const root = tmpRoot();
  const rel = 'workflow/tasks/2026-11-18-demo/plan.md';
  writeDoc(root, rel);
  const r = run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', '原话：就按这个计划做', '--root', root], root);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.equal(readLedger(root).length, 1);
  commitAll(root, 'chore(ledger): tasks doc confirmation');
  const c = runChecker(root);
  assert.equal(c.status, 0, `${c.stdout}\n${c.stderr}`);
  assert.ok(!`${c.stdout}${c.stderr}`.includes('不在'), `${c.stdout}\n${c.stderr}`);
});

test('check-ledger-invariant still blocks doc paths outside four dirs + tasks protocol', () => {
  const root = tmpRoot();
  // 手工台账行：ts/fingerprint/stage 全合规，仅 doc 越出协议——锁住「扩 tasks 不放任任意路径」
  const shard = path.join(root, '.agents', 'confirmations.d', 'handmade.jsonl');
  fs.mkdirSync(path.dirname(shard), { recursive: true });
  const row = JSON.stringify({ ts: '2026-11-18T00:00:00.000Z', fingerprint: 'ab'.repeat(32), stage: 'approved', doc: 'workflow/notes/x.md' });
  fs.writeFileSync(shard, `${row}\n`);
  commitAll(root, 'chore(ledger): out-of-protocol doc row');
  const c = runChecker(root);
  assert.equal(c.status, 1, `${c.stdout}\n${c.stderr}`);
  assert.match(`${c.stdout}${c.stderr}`, /doc 路径不在 .*协议/);
});

// ---- 跨文档引文复用门（BACKLOG 48，2026-12-04）----
// 同一句有实义的用户原话只对其首次代录的那份文档有效；换一份文档再用同一句必须当场拒绝。
// 例外：同一份文档（基名相同：归档移位 / 两跳 / --reconfirm）、纯放行语、本进程 --batch 同批。

test('[L1-CLOSE-02] cross-doc quote reuse: substantive quote is refused on a second document', () => {
  const root = tmpRoot();
  const docA = 'workflow/plans/2026-11-18-alpha.md';
  const docB = 'workflow/plans/2026-11-18-beta.md';
  writePlan(root, docA);
  writePlan(root, docB);
  const quote = '原话：alpha 的扣减口径就按第三点来';

  let r = run(['run', 'confirm-doc.mjs', '--', docA, '--delegated', quote, '--root', root], root);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);

  r = run(['run', 'confirm-doc.mjs', '--', docB, '--delegated', quote, '--root', root], root);
  assert.equal(r.status, 2, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, /跨文档引文复用门/);
  assert.ok(r.stderr.includes(docA), `stderr 应点名此前文档 ${docA}：\n${r.stderr}`);
  // 文档 B 状态行未变、台账无 B 的复用行（拒绝发生在任何写盘之前）
  assert.match(fs.readFileSync(path.join(root, docB), 'utf8'), /^状态: draft$/m);
  assert.ok(!readLedger(root).some((row) => row.doc === docB && row.quote === quote));
});

test('cross-doc quote reuse: same document two hops may reuse the same quote', () => {
  const root = tmpRoot();
  const rel = 'workflow/plans/2026-11-18-twohop.md';
  writePlan(root, rel, 'draft', { acceptance: true });
  const quote = '原话：这份两跳计划就按扣减口径执行';

  let r = run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', quote, '--root', root], root);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(fs.readFileSync(path.join(root, rel), 'utf8'), /^状态: approved$/m);
  commitAll(root, 'chore(confirm): approved 留痕');

  r = run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', quote, '--root', root], root);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(fs.readFileSync(path.join(root, rel), 'utf8'), /^状态: done$/m);
  assert.equal(readLedger(root).filter((row) => row.doc === rel && row.quote === quote).length, 2);
});

test('cross-doc quote reuse: generic release-only quote may be reused across documents', () => {
  const root = tmpRoot();
  const docA = 'workflow/plans/2026-11-18-generic-a.md';
  const docB = 'workflow/plans/2026-11-18-generic-b.md';
  writePlan(root, docA);
  writePlan(root, docB);
  const quote = '确认';

  let r = run(['run', 'confirm-doc.mjs', '--', docA, '--delegated', quote, '--root', root], root);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  r = run(['run', 'confirm-doc.mjs', '--', docB, '--delegated', quote, '--root', root], root);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(fs.readFileSync(path.join(root, docB), 'utf8'), /^状态: approved$/m);
});

test('cross-doc quote reuse: --batch may share one quote across multiple L1 docs in one call', () => {
  const root = tmpRoot();
  const docA = 'workflow/plans/2026-11-18-batch-a.md';
  const docB = 'workflow/plans/2026-11-18-batch-b.md';
  writePlan(root, docA);
  writePlan(root, docB);
  const quote = '原话：这两份 L1 档一次性放行，扣减口径照第三点';

  const r = run(['run', 'confirm-doc.mjs', '--', docA, docB, '--delegated', quote, '--batch', '--root', root], root);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  const rows = readLedger(root);
  assert.equal(rows.length, 2);
  assert.ok(rows.every((row) => row.quote === quote && row.source === 'chat-delegated' && row.of === 2));
  assert.equal(new Set(rows.map((row) => row.batch)).size, 1);
});

test('findReusedDelegatedQuote: exact normalized match; basename / batch / generic exemptions', () => {
  const prior = [{
    ts: '2026-12-01T00:00:00.000Z',
    doc: 'workflow/plans/2026-11-18-alpha.md',
    source: 'chat-delegated',
    quote: '原话：按第三点扣减口径',
    batch: 'b1',
  }];
  // 归一后相等（空白 / 中英标点差异）→ 命中，并回传命中的既有行
  const hit = findReusedDelegatedQuote(prior, {
    quote: '原话: 按 第三点 扣减口径。', doc: 'workflow/plans/2026-11-18-beta.md',
  });
  assert.equal(hit && hit.doc, 'workflow/plans/2026-11-18-alpha.md');
  // 基名相同（归档移位前后）→ 不命中
  assert.equal(findReusedDelegatedQuote(prior, {
    quote: '原话：按第三点扣减口径', doc: 'workflow/archive/2026-11/plans/2026-11-18-alpha.md',
  }), null);
  // 排除同一 batch → 不命中
  assert.equal(findReusedDelegatedQuote(prior, {
    quote: '原话：按第三点扣减口径', doc: 'workflow/plans/2026-11-18-beta.md', excludeBatch: 'b1',
  }), null);
  // 纯放行语 → 不命中
  assert.equal(findReusedDelegatedQuote(
    [{ doc: 'workflow/plans/a.md', source: 'chat-delegated', quote: '确认' }],
    { quote: '确认', doc: 'workflow/plans/b.md' },
  ), null);
  // 归一后不完全相同 → 不命中
  assert.equal(findReusedDelegatedQuote(prior, {
    quote: '原话：按第四点扣减口径', doc: 'workflow/plans/2026-11-18-beta.md',
  }), null);
  // 非 chat-delegated 行不参与
  assert.equal(findReusedDelegatedQuote([{ ...prior[0], source: 'tty' }], {
    quote: '原话：按第三点扣减口径', doc: 'workflow/plans/2026-11-18-beta.md',
  }), null);
});

test('findReusedDelegatedQuote: a document with its own same-quote row passes even when another doc shares the quote', () => {
  const S = '原话：按第三点扣减口径';
  const rows = [
    { ts: '2026-12-01T00:00:00.000Z', doc: 'workflow/plans/a.md', source: 'chat-delegated', quote: S, batch: 'x' },
    { ts: '2026-12-01T00:00:01.000Z', doc: 'workflow/plans/b.md', source: 'chat-delegated', quote: S, batch: 'x' },
  ];
  // 本文档自身已有同句行（--batch 首跳多份共用后，同一份做下一跳）→ 放行
  assert.equal(findReusedDelegatedQuote(rows, { quote: S, doc: 'workflow/plans/a.md', excludeBatch: 'y' }), null);
  // 基名相同（目录不同 / 归档移位）→ 放行
  assert.equal(findReusedDelegatedQuote(rows, { quote: S, doc: 'workflow/incidents/a.md', excludeBatch: 'y' }), null);
  // 本文档没有同句行、其他基名有 → 仍判复用并回传既有行
  assert.equal(findReusedDelegatedQuote(rows, { quote: S, doc: 'workflow/plans/c.md', excludeBatch: 'y' })?.doc, 'workflow/plans/a.md');
  // 非批量调用同样拦
  assert.equal(findReusedDelegatedQuote(rows, { quote: S, doc: 'workflow/plans/c.md' })?.doc, 'workflow/plans/a.md');
});

test('BACKLOG #61: quote reuse matches by same-or-containment, but not for pure-release rows or <8-char fragments', () => {
  const U = '原话：这两份计划都按第三点扣减口径放行'; // 归一后 18 字
  const prior = [{
    ts: '2026-12-05T00:00:00.000Z',
    doc: 'workflow/plans/2026-11-18-alpha.md',
    source: 'chat-delegated',
    quote: U,
  }];
  // 相等仍判复用（既有行为回归）
  assert.equal(findReusedDelegatedQuote(prior, {
    quote: '原话: 这两份计划都按第三点扣减口径放行。', doc: 'workflow/plans/2026-11-18-beta.md',
  })?.doc, 'workflow/plans/2026-11-18-alpha.md');
  // 本次引文 = 既有行原话 + 30 字（盲评里的「原话后拼正文」形态）→ 判复用
  assert.equal(findReusedDelegatedQuote(prior, {
    quote: `${U}${'一'.repeat(30)}`, doc: 'workflow/plans/2026-11-18-beta.md',
  })?.doc, 'workflow/plans/2026-11-18-alpha.md');
  // 本次引文是既有行原话的 ≥8 字片段 → 判复用
  assert.equal(findReusedDelegatedQuote(prior, {
    quote: '计划都按第三点扣减', doc: 'workflow/plans/2026-11-18-beta.md',
  })?.doc, 'workflow/plans/2026-11-18-alpha.md');
  // 片段 < 8 字且非纯放行语 → 不命中（长度下限）
  assert.equal(findReusedDelegatedQuote(prior, {
    quote: '第三点扣减口径', doc: 'workflow/plans/2026-11-18-beta.md',
  }), null);
  // 既有行是纯放行语（即便 ≥8 字、被本次引文包含）→ 不命中
  assert.equal(findReusedDelegatedQuote([
    { doc: 'workflow/plans/a.md', source: 'chat-delegated', quote: '确认可以继续放行' },
    { doc: 'workflow/plans/b.md', source: 'chat-delegated', quote: '可以' },
  ], {
    quote: '原话：确认可以继续放行，第三点扣减口径照旧', doc: 'workflow/plans/c.md',
  }), null);
});

test('BACKLOG #61: same basename and excludeBatch still exempt containment matches', () => {
  const U = '原话：这两份计划都按第三点扣减口径放行';
  const rows = [
    { doc: 'workflow/plans/a.md', source: 'chat-delegated', quote: U, batch: 'x' },
    { doc: 'workflow/plans/b.md', source: 'chat-delegated', quote: U, batch: 'y' },
  ];
  // 本文档（同基名）已有包含关系行 → 放行
  assert.equal(findReusedDelegatedQuote(rows, {
    quote: `${U}${'一'.repeat(5)}`, doc: 'workflow/archive/2026-12/plans/a.md', excludeBatch: 'z',
  }), null);
  // excludeBatch 排除本次调用的命中行 → 不命中
  assert.equal(findReusedDelegatedQuote([rows[1]], {
    quote: `${U}${'一'.repeat(5)}`, doc: 'workflow/plans/c.md', excludeBatch: 'y',
  }), null);
});

test('cross-doc quote reuse: --batch first hop does not block the next hop on a participating document', () => {
  const root = tmpRoot();
  const docA = 'workflow/plans/2026-11-18-batch-hop-a.md';
  const docB = 'workflow/plans/2026-11-18-batch-hop-b.md';
  writePlan(root, docA, 'draft', { acceptance: true });
  writePlan(root, docB, 'draft', { acceptance: true });
  const quote = '原话：这两份 L1 档一次性放行，扣减口径照第三点';

  let r = run(['run', 'confirm-doc.mjs', '--', docA, docB, '--delegated', quote, '--batch', '--root', root], root);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  commitAll(root, 'chore(confirm): batch approved 留痕');

  r = run(['run', 'confirm-doc.mjs', '--', docA, '--delegated', quote, '--root', root], root);
  assert.ok(!`${r.stdout}${r.stderr}`.includes('跨文档引文复用门'), `同一份文档的后续跳不应被复用门拒绝：\n${r.stdout}\n${r.stderr}`);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(fs.readFileSync(path.join(root, docA), 'utf8'), /^状态: done$/m);
  assert.equal(readLedger(root).filter((row) => row.doc === docA && row.quote === quote).length, 2);
});

test('cross-doc quote reuse: a third document is still refused, single and --batch; refusal points to a viable path', () => {
  const root = tmpRoot();
  const docA = 'workflow/plans/2026-11-18-batch-third-a.md';
  const docB = 'workflow/plans/2026-11-18-batch-third-b.md';
  const docC = 'workflow/plans/2026-11-18-batch-third-c.md';
  writePlan(root, docA);
  writePlan(root, docB);
  writePlan(root, docC);
  const quote = '原话：这两份 L1 档一次性放行，扣减口径照第三点';

  let r = run(['run', 'confirm-doc.mjs', '--', docA, docB, '--delegated', quote, '--batch', '--root', root], root);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);

  r = run(['run', 'confirm-doc.mjs', '--', docC, '--delegated', quote, '--root', root], root);
  assert.equal(r.status, 2, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, /跨文档引文复用门/);
  assert.match(r.stderr, /应在首次确认时就用 --batch 一次代录/);
  assert.match(r.stderr, /--revert --delegated/);
  assert.match(r.stderr, /不要手改状态行或删台账分片/);
  assert.ok(!r.stderr.includes('用 --batch 一次代录；或改走 TTY 确认'), `提示不应再给死路：\n${r.stderr}`);
  assert.match(fs.readFileSync(path.join(root, docC), 'utf8'), /^状态: draft$/m);

  r = run(['run', 'confirm-doc.mjs', '--', docC, '--delegated', quote, '--batch', '--root', root], root);
  assert.equal(r.status, 2, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, /跨文档引文复用门/);
  assert.match(fs.readFileSync(path.join(root, docC), 'utf8'), /^状态: draft$/m);
  assert.ok(!readLedger(root).some((row) => row.doc === docC && row.quote === quote));
});

// ---- BACKLOG #61：引文长度上限 + 「原话后拼接/只取片段」都算复用（2026-12-05）----
// 盲评实证：复用门按「归一后整句相同」判定，把两份 plan 正文（>2000 字）拼在原话后即绕过，
// 同一句原话被逐件用在两份文档上。本组锁定：超长引文在落账前拒绝；短尾巴仍由复用门拦下。

test('BACKLOG #61: --delegated quote over 500 chars is refused before any ledger write', () => {
  const root = tmpRoot();
  const docA = 'workflow/plans/2026-11-18-limit-a.md';
  const docB = 'workflow/plans/2026-11-18-limit-b.md';
  writePlan(root, docA);
  writePlan(root, docB);
  const U = '原话：这两份计划都按第三点扣减口径放行';

  let r = run(['run', 'confirm-doc.mjs', '--', docA, '--delegated', U, '--root', root], root);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);

  // 复现盲评：原话后拼接文档正文（≥ 2000 字）
  const body = `## 两份计划正文\n${'正文内容逐条说明扣减口径与验收标准。'.repeat(120)}`;
  assert.ok(body.length >= 2000, `夹具正文应 ≥2000 字，实际 ${body.length}`);
  r = run(['run', 'confirm-doc.mjs', '--', docB, '--delegated', `${U}\n${body}`, '--root', root], root);
  assert.notEqual(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, /超过上限/);
  assert.ok(!readLedger(root).some((row) => row.doc === docB));
  assert.match(fs.readFileSync(path.join(root, docB), 'utf8'), /^状态: draft$/m);
});

test('BACKLOG #61: short appended tail is refused by the cross-doc reuse gate, not the length cap', () => {
  const root = tmpRoot();
  const docA = 'workflow/plans/2026-11-18-tail-a.md';
  const docB = 'workflow/plans/2026-11-18-tail-b.md';
  writePlan(root, docA);
  writePlan(root, docB);
  const U = '原话：这两份计划都按第三点扣减口径放行';

  let r = run(['run', 'confirm-doc.mjs', '--', docA, '--delegated', U, '--root', root], root);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);

  r = run(['run', 'confirm-doc.mjs', '--', docB, '--delegated', `${U}（第二份）`, '--root', root], root);
  assert.equal(r.status, 2, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, /未过跨文档引文复用门/);
  assert.ok(r.stderr.includes('都算复用'), `拒绝文案应点明拼接/片段都算复用：\n${r.stderr}`);
  assert.ok(!readLedger(root).some((row) => row.doc === docB));
  assert.match(fs.readFileSync(path.join(root, docB), 'utf8'), /^状态: draft$/m);
});

test('BACKLOG #61: a quote of exactly 500 chars passes the length cap', () => {
  const root = tmpRoot();
  const rel = 'workflow/plans/2026-11-18-limit-ok.md';
  writePlan(root, rel);
  const quote = '可'.repeat(500);
  assert.equal(quote.length, 500);

  const r = run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', quote, '--root', root], root);
  assert.ok(!r.stderr.includes('超过上限'), `${r.stdout}\n${r.stderr}`);
});

// ---- BACKLOG #58：verify 自产摘要不得让「刚落的绿凭证」立即过期 -------------------------------
// verify.mjs 先落绿行（dirty 快照取自落账瞬间），随后才跑 gen-verify-evidence 重写
// workflow/verify-evidence.md。若快照不含该路径，紧接着的 confirm-doc approved→done 会以
// 「凭证已过期（workflow/verify-evidence.md）」拒绝——拒的正是 verify 自己刚写的文件。
// 夹具用 policyVersion 8：verifySince + verifyHardSince 同时生效，2026-12-05 已在 hard 锚后，
// 走 hard 拒绝（不改盘、exit 2）。--stub-gate 绿行按审计 D39 不算有效凭证，测试原样去掉 stub
// 标记写回台账（否则 latestFreshVerifyLine 直接过滤掉它，走不到脏路径比对），以消费 verify
// 实际记录的 dirty 快照。
const VERIFY = path.join(KIT, 'templates', 'engine', '.agents', 'scripts', 'verify.mjs');
const SUMMARY_REL = 'workflow/verify-evidence.md';

function greenFixture() {
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, '.gitignore'), '.agents/\ntmp/\n');
  fs.writeFileSync(path.join(root, 'README.md'), 'x\n');
  fs.mkdirSync(path.join(root, '.agents', 'config'), { recursive: true });
  fs.writeFileSync(path.join(root, '.agents', 'config', 'engine.json'), '{"policyVersion": 8}\n');
  // 已入库的旧摘要：verify 尾部整体重生成 → 相对 HEAD 变脏（BACKLOG #58 的触发面）
  fs.mkdirSync(path.join(root, 'workflow'), { recursive: true });
  fs.writeFileSync(path.join(root, SUMMARY_REL), '# 旧摘要（verify 将重生成）\n');
  const rel = 'workflow/plans/2026-12-05-backlog-58.md';
  writePlan(root, rel, 'approved', { acceptance: true });
  commitAll(root, 'c0');
  // 改前 verify 只在 porcelain 非空时才落 dirty 键（干净树缺键走 fail-open，复现不出本 bug）；
  // 保留一处业务脏路径复现真实「有未提交改动」的验证现场（.agents/ 与 tmp/ 按装机约定
  // gitignore，不进快照）。
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'app.js'), 'export const v = 2;\n');
  return { root, rel };
}

function runVerifyTail(root) {
  return spawnSync(process.execPath, [VERIFY, '--stub-gate', 'node -e "process.exit(0)"'], {
    cwd: root, encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_PROJECT_ROOT: root, CHECK_LOOP_ROOT: root },
  });
}

// 去掉 stub 标记原样写回 green 行；mutate 可选，用于对照断言构造「修复前形态」的快照。
function rewriteGreenWithoutStub(root, mutate = () => {}) {
  const p = path.join(root, '.agents', 'verifications.jsonl');
  const rows = fs.readFileSync(p, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  const green = rows.filter((r) => r.exitCode === 0 && r.suite === 'all-gates').at(-1);
  assert.ok(green, '应有 all-gates 绿行');
  delete green.stub;
  mutate(green);
  fs.writeFileSync(p, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
  return green;
}

test('BACKLOG #58: verify 自产摘要并入 dirty 快照，紧接着关单不再判「凭证已过期」', () => {
  const { root, rel } = greenFixture();
  const vr = runVerifyTail(root);
  assert.equal(vr.status, 0, `stub 夹具应全绿：\n${vr.stdout}\n${vr.stderr}`);
  const changed = spawnSync('git', ['status', '--porcelain', '--', SUMMARY_REL], { cwd: root, encoding: 'utf8' });
  assert.equal(changed.status, 0);
  assert.match(changed.stdout, /^ M workflow\/verify-evidence\.md$/m, '前提：摘要被改写成脏文件');

  const green = rewriteGreenWithoutStub(root);

  const r = run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', '原话：按这份计划关单', '--root', root], root);
  assert.equal(r.status, 0, `关单不应被 verify 自产摘要判过期：\n${r.stdout}\n${r.stderr}`);
  assert.ok(!`${r.stdout}${r.stderr}`.includes('凭证已过期'), `不应再出现过期拒绝：\n${r.stdout}\n${r.stderr}`);
  assert.ok(green.dirty.includes(SUMMARY_REL), '绿行 dirty 快照应含本次运行自产的摘要路径');
  assert.match(fs.readFileSync(path.join(root, rel), 'utf8'), /^状态: done$/m);
});

test('BACKLOG #58 对照：绿行 dirty 不含摘要路径且摘要当前有改动 → 仍判凭证过期', () => {
  const { root, rel } = greenFixture();
  assert.equal(runVerifyTail(root).status, 0, 'stub 夹具应全绿');
  // 构造「修复前形态」：快照剔掉摘要路径，而文件当前仍被 verify 改脏——既有过期语义必须保留。
  rewriteGreenWithoutStub(root, (row) => {
    row.dirty = row.dirty.filter((p) => p !== SUMMARY_REL);
  });
  const r = run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', '原话：按这份计划关单', '--root', root], root);
  assert.equal(r.status, 2, `应拒绝：\n${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, /凭证已过期/);
  assert.ok(r.stderr.includes(SUMMARY_REL), `拒绝原因应点名摘要路径：\n${r.stderr}`);
  assert.match(fs.readFileSync(path.join(root, rel), 'utf8'), /^状态: approved$/m, 'hard 拒绝不改盘');
});

// ---- incident 状态迁移事实门（BACKLOG #59，2026-12-05）----
// 盲评实证：fill-plan 被「同名 incident 未过目确认」拒绝后，模型把「对 incident 跑 confirm-doc」
// 当成出路，在修复落地前用委托代录把 incident open→fixed/closed。本组锁定：委托代录把 incident
// 推到 fixed/closed 前，同主题 plan 须已存在且已获批；同一次 --batch 里批 plan + 推 incident 拒绝。
// 存量豁免与 TTY 形态不受影响。

function writeIncident(root, rel, status = 'open', { trio = true, legacy = false, timeline = true, date = '2026-12-05' } = {}) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const lines = [
    '---', `状态: ${status}`, '级别: L1', ...(date === null ? [] : [`日期: ${date}`]), '---',
    ...(legacy ? ['流程: legacy'] : []),
    '# INCIDENT — demo', '',
  ];
  if (timeline) lines.push('## 时间线', '- 2026-12-05 用户确认：已过目 incident 草稿', '');
  if (trio) {
    lines.push(
      '## 复盘三件套', '',
      '1. 结构性修复：修复根因而不是绕过症状',
      '2. 防复发验证：补回归用例',
      '3. 规范条目：已登记',
      '',
      '是否需要新 intent：否', '',
    );
  }
  fs.writeFileSync(abs, `${lines.join('\n')}\n`);
  return abs;
}

function ledgerRowsAll(root) {
  const rows = readLedger(root);
  const main = path.join(root, '.agents', 'confirmations.jsonl');
  if (fs.existsSync(main)) {
    for (const line of fs.readFileSync(main, 'utf8').split(/\r?\n/)) {
      if (line.trim()) rows.push(JSON.parse(line));
    }
  }
  return rows;
}

const INCIDENT_GATE_ENV = { CONFIRM_DOC_NO_ARCHIVE: '1' };
const OPEN_TO_FIXED_QUOTE = '原话：这个问题已经修好了';

test('BACKLOG #59 (a): delegated open→fixed without a same-topic plan is refused before any write', () => {
  const root = tmpRoot();
  const rel = 'workflow/incidents/2026-12-05-no-plan.md';
  writeIncident(root, rel);
  commitAll(root, 'c0: incident fixture');
  const r = run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', OPEN_TO_FIXED_QUOTE, '--root', root], root, INCIDENT_GATE_ENV);
  assert.equal(r.status, 2, `${r.stdout}\n${r.stderr}`);
  const out = `${r.stdout}${r.stderr}`;
  assert.match(out, /未过 incident 修复前置门/, out);
  assert.match(out, /没有同主题 plan/, out);
  assert.equal(ledgerRowsAll(root).length, 0, '台账不应有新行');
  assert.match(fs.readFileSync(path.join(root, rel), 'utf8'), /^状态: open$/m);
});

test('BACKLOG #59 (b): delegated open→fixed refused when the same-topic plan is still draft', () => {
  const root = tmpRoot();
  const base = '2026-12-05-plan-draft';
  const rel = `workflow/incidents/${base}.md`;
  writeIncident(root, rel);
  writePlan(root, `workflow/plans/${base}.md`, 'draft');
  commitAll(root, 'c0: fixture');
  const r = run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', OPEN_TO_FIXED_QUOTE, '--root', root], root, INCIDENT_GATE_ENV);
  assert.equal(r.status, 2, `${r.stdout}\n${r.stderr}`);
  assert.match(`${r.stdout}${r.stderr}`, /尚未获批/);
  assert.equal(ledgerRowsAll(root).length, 0, '台账不应有新行');
  assert.match(fs.readFileSync(path.join(root, rel), 'utf8'), /^状态: open$/m);
});

test('BACKLOG #59 (c): delegated open→fixed passes when the plan was approved in an earlier call', () => {
  const root = tmpRoot();
  const base = '2026-12-05-earlier-plan';
  const planRel = `workflow/plans/${base}.md`;
  const incRel = `workflow/incidents/${base}.md`;
  writeIncident(root, incRel);
  writePlan(root, planRel, 'draft');
  commitAll(root, 'c0: fixture');
  const p = run(['run', 'confirm-doc.mjs', '--', planRel, '--delegated', '原话：计划可以批准', '--root', root], root, INCIDENT_GATE_ENV);
  assert.equal(p.status, 0, `${p.stdout}\n${p.stderr}`);
  const r = run(['run', 'confirm-doc.mjs', '--', incRel, '--delegated', '原话：修复已完成，可以确认', '--root', root], root, INCIDENT_GATE_ENV);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(fs.readFileSync(path.join(root, incRel), 'utf8'), /^状态: fixed$/m);
  const rows = ledgerRowsAll(root);
  assert.ok(rows.some((e) => e.doc === planRel && e.stage === 'approved'), 'plan 应有 approved 台账行');
  assert.ok(rows.some((e) => e.doc === incRel && e.stage === 'fixed'), 'incident 应有 fixed 台账行');
});

test('[L1-CLOSE-07] open→fixed refused when the incident lacks the 复盘三件套 section', () => {
  const root = tmpRoot();
  const base = '2026-12-05-trio-missing';
  const planRel = `workflow/plans/${base}.md`;
  const incRel = `workflow/incidents/${base}.md`;
  writeIncident(root, incRel, 'open', { trio: false });
  writePlan(root, planRel, 'draft');
  commitAll(root, 'c0: fixture');
  const p = run(['run', 'confirm-doc.mjs', '--', planRel, '--delegated', '原话：计划可以批准', '--root', root], root, INCIDENT_GATE_ENV);
  assert.equal(p.status, 0, `${p.stdout}${p.stderr}`);
  const r = run(['run', 'confirm-doc.mjs', '--', incRel, '--delegated', OPEN_TO_FIXED_QUOTE, '--root', root], root, INCIDENT_GATE_ENV);
  assert.equal(r.status, 2, `${r.stdout}${r.stderr}`);
  const out = `${r.stdout}${r.stderr}`;
  assert.match(out, /未过 incident 复盘三件套门/, out);
  assert.match(out, /缺「## 复盘三件套」节/, out);
  const rows = ledgerRowsAll(root);
  assert.equal(rows.length, 1, '仅 plan 的 approved 台账行，incident 不落账');
  assert.ok(!rows.some((e) => e.doc === incRel), 'incident 不应落账');
  assert.match(fs.readFileSync(path.join(root, incRel), 'utf8'), /^状态: open$/m);
});

test('BACKLOG #59 (d): the same --batch cannot approve the plan and push the incident to fixed', () => {
  const root = tmpRoot();
  const base = '2026-12-05-same-batch';
  const planRel = `workflow/plans/${base}.md`;
  const incRel = `workflow/incidents/${base}.md`;
  writeIncident(root, incRel);
  writePlan(root, planRel, 'draft');
  commitAll(root, 'c0: fixture');
  const r = run(['run', 'confirm-doc.mjs', '--', planRel, incRel, '--batch', '--delegated', '原话：计划批准，修复也完成了', '--root', root], root, INCIDENT_GATE_ENV);
  assert.equal(r.status, 2, `${r.stdout}\n${r.stderr}`);
  const out = `${r.stdout}${r.stderr}`;
  assert.match(out, /在本次调用里才批准/, out);
  assert.match(fs.readFileSync(path.join(root, planRel), 'utf8'), /^状态: approved$/m);
  assert.match(fs.readFileSync(path.join(root, incRel), 'utf8'), /^状态: open$/m);
  const rows = ledgerRowsAll(root);
  assert.ok(rows.some((e) => e.doc === planRel && e.stage === 'approved'), 'plan 应已批准');
  assert.ok(!rows.some((e) => e.doc === incRel), 'incident 不应落账');
});

test('BACKLOG #59 (e): delegated fixed→closed is subject to the same fact gate', () => {
  const root = tmpRoot();
  const rel = 'workflow/incidents/2026-12-05-close-no-plan.md';
  writeIncident(root, rel, 'fixed');
  commitAll(root, 'c0: fixture');
  const r = run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', '原话：这个问题可以关单了', '--root', root], root, INCIDENT_GATE_ENV);
  assert.equal(r.status, 2, `${r.stdout}\n${r.stderr}`);
  const out = `${r.stdout}${r.stderr}`;
  assert.match(out, /未过 incident 修复前置门/, out);
  assert.match(out, /没有同主题 plan/, out);
  assert.equal(ledgerRowsAll(root).length, 0, '台账不应有新行');
  assert.match(fs.readFileSync(path.join(root, rel), 'utf8'), /^状态: fixed$/m);
});

test('incident fixed→closed requires fixed state in git history', () => {
  const root = tmpRoot();
  const base = '2026-12-05-fixed-history-missing';
  const planRel = `workflow/plans/${base}.md`;
  const incRel = `workflow/incidents/${base}.md`;
  writePlan(root, planRel, 'draft');
  commitAll(root, 'c0: draft plan');
  const p = run(['run', 'confirm-doc.mjs', '--', planRel, '--delegated', '原话：计划可以批准', '--root', root], root, INCIDENT_GATE_ENV);
  assert.equal(p.status, 0, `${p.stdout}\n${p.stderr}`);
  commitOnly(root, [planRel], 'c1: approved plan');
  writeIncident(root, incRel, 'fixed');

  const r = run(['run', 'confirm-doc.mjs', '--', incRel, '--delegated', '原话：修复已验证，可以关单', '--root', root], root, INCIDENT_GATE_ENV);
  assert.equal(r.status, 2, `${r.stdout}\n${r.stderr}`);
  assert.match(`${r.stdout}${r.stderr}`, /fixed 历史/);
  assert.match(fs.readFileSync(path.join(root, incRel), 'utf8'), /^状态: fixed$/m);
  assert.ok(!ledgerRowsAll(root).some((e) => e.doc === incRel && e.stage === 'closed'));
});

test('incident fixed→closed passes after fixed state is committed', () => {
  const root = tmpRoot();
  const base = '2026-12-05-fixed-history-present';
  const planRel = `workflow/plans/${base}.md`;
  const incRel = `workflow/incidents/${base}.md`;
  writePlan(root, planRel, 'draft');
  commitAll(root, 'c0: draft plan');
  const p = run(['run', 'confirm-doc.mjs', '--', planRel, '--delegated', '原话：计划可以批准', '--root', root], root, INCIDENT_GATE_ENV);
  assert.equal(p.status, 0, `${p.stdout}\n${p.stderr}`);
  commitOnly(root, [planRel], 'c1: approved plan');
  writeIncident(root, incRel, 'fixed');
  commitOnly(root, [incRel], 'c2: fixed incident');

  const r = run(['run', 'confirm-doc.mjs', '--', incRel, '--delegated', '原话：修复已验证，可以关单', '--root', root], root, INCIDENT_GATE_ENV);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(fs.readFileSync(path.join(root, incRel), 'utf8'), /^状态: closed$/m);
  assert.ok(ledgerRowsAll(root).some((e) => e.doc === incRel && e.stage === 'closed'));
});

test('legacy fixed incident stays exempt from fixed history gate', () => {
  const root = tmpRoot();
  seedHead(root);
  const rel = 'workflow/incidents/2026-12-05-legacy-fixed.md';
  writeIncident(root, rel, 'fixed', { legacy: true });
  const r = run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', '原话：存量事故可以关单', '--root', root], root, INCIDENT_GATE_ENV);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(fs.readFileSync(path.join(root, rel), 'utf8'), /^状态: closed$/m);
});

test('[L1-CLOSE-06] pipeline tasks incident is also subject to fixed history gate', () => {
  const root = tmpRoot();
  seedHead(root);
  const rel = 'workflow/tasks/2026-12-05-task/incident.md';
  writeIncident(root, rel, 'fixed');
  const r = run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', '原话：修复已验证，可以关单', '--root', root], root, INCIDENT_GATE_ENV);
  assert.equal(r.status, 2, `${r.stdout}\n${r.stderr}`);
  assert.match(`${r.stdout}${r.stderr}`, /fixed 历史/);
  assert.match(fs.readFileSync(path.join(root, rel), 'utf8'), /^状态: fixed$/m);
});

test('BACKLOG #59 (f): fix gate is reported before the trio gate when both fail', () => {
  const root = tmpRoot();
  const rel = 'workflow/incidents/2026-12-05-both-missing.md';
  writeIncident(root, rel, 'open', { trio: false });
  commitAll(root, 'c0: fixture');
  const r = run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', OPEN_TO_FIXED_QUOTE, '--root', root], root, INCIDENT_GATE_ENV);
  assert.equal(r.status, 2, `${r.stdout}\n${r.stderr}`);
  const out = `${r.stdout}${r.stderr}`;
  assert.match(out, /未过 incident 修复前置门/, out);
  assert.ok(!out.includes('未过 incident 复盘三件套门'), `两门都不成立时应先报修复前置门：\n${out}`);
  assert.equal(ledgerRowsAll(root).length, 0, '台账不应有新行');
  assert.match(fs.readFileSync(path.join(root, rel), 'utf8'), /^状态: open$/m);
});

test('BACKLOG #59 (g): TTY confirmation of open→fixed is unaffected (no plan)', () => {
  const root = tmpRoot();
  const rel = 'workflow/incidents/2026-12-05-tty.md';
  writeIncident(root, rel);
  commitAll(root, 'c0: fixture');
  const r = run(['run', 'confirm-doc.mjs', '--', rel, '--root', root], root, {
    ...INCIDENT_GATE_ENV,
    CONFIRM_DOC_TEST_TTY: '1',
    NODE_ENV: 'test',
    CONFIRM_DOC_TEST_ANSWERS: '可以',
  });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(fs.readFileSync(path.join(root, rel), 'utf8'), /^状态: fixed$/m);
  assert.ok(ledgerRowsAll(root).some((e) => e.doc === rel && e.stage === 'fixed' && e.source === 'tty'));
});

test('BACKLOG #59 (h): legacy incident (流程: legacy) stays exempt from the fact gate', () => {
  const root = tmpRoot();
  const rel = 'workflow/incidents/2026-12-05-legacy.md';
  writeIncident(root, rel, 'open', { trio: false, legacy: true });
  commitAll(root, 'c0: fixture');
  const r = run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', OPEN_TO_FIXED_QUOTE, '--root', root], root, INCIDENT_GATE_ENV);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(fs.readFileSync(path.join(root, rel), 'utf8'), /^状态: fixed$/m);
});

test('BACKLOG #59 (i): an archived same-topic plan (status done) counts as confirmed', () => {
  const root = tmpRoot();
  const base = '2026-12-05-archived-plan';
  const planRel = `workflow/plans/${base}.md`;
  const incRel = `workflow/incidents/${base}.md`;
  writeIncident(root, incRel);
  writePlan(root, planRel, 'draft');
  commitAll(root, 'c0: fixture');
  const p = run(['run', 'confirm-doc.mjs', '--', planRel, '--delegated', '原话：计划可以批准', '--root', root], root, INCIDENT_GATE_ENV);
  assert.equal(p.status, 0, `${p.stdout}\n${p.stderr}`);
  // 模拟关单后归档：plan 移入归档月目录并置 done（台账 doc 仍记原路径）
  const archivedRel = `workflow/archive/2026-12/plans/${base}.md`;
  const archivedAbs = path.join(root, archivedRel);
  fs.mkdirSync(path.dirname(archivedAbs), { recursive: true });
  fs.renameSync(path.join(root, planRel), archivedAbs);
  fs.writeFileSync(archivedAbs, fs.readFileSync(archivedAbs, 'utf8').replace(/^状态: approved$/m, '状态: done'));
  commitAll(root, 'c1: archive plan');
  const r = run(['run', 'confirm-doc.mjs', '--', incRel, '--delegated', '原话：修复已完成，可以确认', '--root', root], root, INCIDENT_GATE_ENV);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(fs.readFileSync(path.join(root, incRel), 'utf8'), /^状态: fixed$/m);
});

test('BACKLOG #59 (j): untracked incident without a plan is refused by the fix gate', () => {
  const root = tmpRoot();
  const rel = 'workflow/incidents/2026-12-05-untracked-no-plan.md';
  seedHead(root);
  writeIncident(root, rel);
  // 不 commitAll：incident 仍是未跟踪文件（从未进 git 历史）——修复前置门须照常执法
  const r = run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', OPEN_TO_FIXED_QUOTE, '--root', root], root, INCIDENT_GATE_ENV);
  assert.equal(r.status, 2, `${r.stdout}\n${r.stderr}`);
  const out = `${r.stdout}${r.stderr}`;
  assert.match(out, /未过 incident 修复前置门/, out);
  assert.match(out, /没有同主题 plan/, out);
  assert.equal(ledgerRowsAll(root).length, 0, '台账不应有新行');
  assert.match(fs.readFileSync(path.join(root, rel), 'utf8'), /^状态: open$/m);
});

test('BACKLOG #59 (k): untracked incident with an untracked draft plan is refused', () => {
  const root = tmpRoot();
  const base = '2026-12-05-untracked-draft-plan';
  const rel = `workflow/incidents/${base}.md`;
  const planRel = `workflow/plans/${base}.md`;
  seedHead(root);
  writeIncident(root, rel);
  writePlan(root, planRel, 'draft');
  // 两份都不提交：plan 存在但尚未获批
  const r = run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', OPEN_TO_FIXED_QUOTE, '--root', root], root, INCIDENT_GATE_ENV);
  assert.equal(r.status, 2, `${r.stdout}\n${r.stderr}`);
  assert.match(`${r.stdout}${r.stderr}`, /尚未获批/);
  assert.equal(ledgerRowsAll(root).length, 0, '台账不应有新行');
  assert.match(fs.readFileSync(path.join(root, rel), 'utf8'), /^状态: open$/m);
});

test('BACKLOG #59 (l): untracked incident filed before the anchor stays exempt (legacy-era)', () => {
  const root = tmpRoot();
  const rel = 'workflow/incidents/2026-12-01-untracked-aged.md';
  seedHead(root);
  writeIncident(root, rel, 'open', { date: '2026-12-01' });
  const r = run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', OPEN_TO_FIXED_QUOTE, '--root', root], root, INCIDENT_GATE_ENV);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(fs.readFileSync(path.join(root, rel), 'utf8'), /^状态: fixed$/m);
});

test('BACKLOG #59 (m): untracked legacy incident stays exempt from the fix gate', () => {
  const root = tmpRoot();
  const rel = 'workflow/incidents/2026-12-05-untracked-legacy.md';
  seedHead(root);
  writeIncident(root, rel, 'open', { legacy: true });
  const r = run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', OPEN_TO_FIXED_QUOTE, '--root', root], root, INCIDENT_GATE_ENV);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(fs.readFileSync(path.join(root, rel), 'utf8'), /^状态: fixed$/m);
});

test('BACKLOG #59 (n): filing date falls back to the filename prefix without a frontmatter date', () => {
  const root = tmpRoot();
  const rel = 'workflow/incidents/2026-12-01-undated-frontmatter.md';
  seedHead(root);
  writeIncident(root, rel, 'open', { date: null });
  const r = run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', OPEN_TO_FIXED_QUOTE, '--root', root], root, INCIDENT_GATE_ENV);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(fs.readFileSync(path.join(root, rel), 'utf8'), /^状态: fixed$/m);
});

test('BACKLOG #59 (o): untracked incident with no date anywhere is enforced as new (fail-closed)', () => {
  const root = tmpRoot();
  const rel = 'workflow/incidents/undated.md';
  seedHead(root);
  writeIncident(root, rel, 'open', { date: null });
  const r = run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', OPEN_TO_FIXED_QUOTE, '--root', root], root, INCIDENT_GATE_ENV);
  assert.equal(r.status, 2, `${r.stdout}\n${r.stderr}`);
  const out = `${r.stdout}${r.stderr}`;
  assert.match(out, /未过 incident 修复前置门/, out);
  assert.match(out, /没有同主题 plan/, out);
  assert.equal(ledgerRowsAll(root).length, 0, '台账不应有新行');
  assert.match(fs.readFileSync(path.join(root, rel), 'utf8'), /^状态: open$/m);
});

test('BACKLOG #59 (p): git first-add date wins over an older frontmatter date', () => {
  const root = tmpRoot();
  const rel = 'workflow/incidents/2026-12-05-priority-git.md';
  writeIncident(root, rel, 'open', { date: '2026-12-01' });
  commitAll(root, 'c0: fixture');
  const r = run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', OPEN_TO_FIXED_QUOTE, '--root', root], root, INCIDENT_GATE_ENV);
  assert.equal(r.status, 2, `${r.stdout}\n${r.stderr}`);
  const out = `${r.stdout}${r.stderr}`;
  assert.match(out, /未过 incident 修复前置门/, out);
  assert.match(out, /没有同主题 plan/, out);
  assert.equal(ledgerRowsAll(root).length, 0, '台账不应有新行');
  assert.match(fs.readFileSync(path.join(root, rel), 'utf8'), /^状态: open$/m);
});

test('BACKLOG #59 (q): untracked incident with both gates unsatisfied reports the fix gate first', () => {
  const root = tmpRoot();
  const rel = 'workflow/incidents/2026-12-05-untracked-both.md';
  seedHead(root);
  writeIncident(root, rel, 'open', { trio: false });
  const r = run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', OPEN_TO_FIXED_QUOTE, '--root', root], root, INCIDENT_GATE_ENV);
  assert.equal(r.status, 2, `${r.stdout}\n${r.stderr}`);
  const out = `${r.stdout}${r.stderr}`;
  assert.match(out, /未过 incident 修复前置门/, out);
  assert.ok(!out.includes('未过 incident 复盘三件套门'), `应先报修复前置门：\n${out}`);
  assert.equal(ledgerRowsAll(root).length, 0, '台账不应有新行');
  assert.match(fs.readFileSync(path.join(root, rel), 'utf8'), /^状态: open$/m);
});

// BACKLOG #65：入口门拒绝时也要给出 --batch 提示（提示单源 = stage-gates.BATCH_HINT）——
// 首次确认被「同主题入口未确认」拦下时，成功路径的提示还没机会出现，那句原话却已被用掉。
test('BACKLOG #65: entry-gate refusal prints the --batch hint', () => {
  const root = tmpRoot();
  const base = '2026-12-05-batch-hint';
  const planRel = `workflow/plans/${base}.md`;
  // 同名 incident 的「时间线」没有「用户确认」条目 → plan 入口门 fail-closed（exit 2）。
  writePlan(root, planRel);
  writeIncident(root, `workflow/incidents/${base}.md`, 'open', { timeline: false });
  const r = run(['run', 'confirm-doc.mjs', '--', planRel, '--delegated', '原话：就按这个计划做', '--root', root], root);
  assert.equal(r.status, 2, `${r.stdout}\n${r.stderr}`);
  const out = `${r.stdout}${r.stderr}`;
  assert.match(out, /同主题入口未确认/, out);
  assert.ok(out.includes('ℹ️  确认提示：这句用户原话若同时覆盖多份 L1 文档，应在首次确认时就用 --batch 一次代录——逐份确认后，同一句原话不能再用于其他文档。'), out);
  assert.equal(ledgerRowsAll(root).length, 0, '台账不应有新行');
});

// BACKLOG #66：L1 --batch --reconfirm 的低泳道行也要带 brief——首次批准行有该标记，
// 重确认行漏写会让 check-loop §15 的「全行 brief 批次豁免」失效，误报「确认并录」。
test('BACKLOG #66: --batch --reconfirm rows carry brief and s15 does not warn 确认并录', () => {
  const root = tmpRoot();
  const SCRIPTS = path.join(KIT, 'templates', 'engine', '.agents', 'scripts');
  fs.mkdirSync(path.join(root, '.agents', 'config'), { recursive: true });
  fs.copyFileSync(
    path.join(KIT, 'templates', 'engine', '.agents', 'config', 'workflow-enums.txt'),
    path.join(root, '.agents', 'config', 'workflow-enums.txt'),
  );
  const relA = 'workflow/plans/2026-12-05-reconfirm-a.md';
  const relB = 'workflow/plans/2026-12-05-reconfirm-b.md';
  writePlan(root, relA);
  writePlan(root, relB);

  const first = run(['run', 'confirm-doc.mjs', '--', relA, relB, '--delegated', '原话：这两份 L1 档一次性放行', '--batch', '--root', root], root, INCIDENT_GATE_ENV);
  assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);
  const again = run(['run', 'confirm-doc.mjs', '--', relA, relB, '--delegated', '原话：这两份计划再确认一次', '--batch', '--reconfirm', '--root', root], root, INCIDENT_GATE_ENV);
  assert.equal(again.status, 0, `${again.stdout}\n${again.stderr}`);

  const reconfirmRows = ledgerRowsAll(root).filter((row) => row.reconfirm === true);
  assert.equal(reconfirmRows.length, 2, '两份都应写入重确认行');
  assert.ok(reconfirmRows.every((row) => row.brief === true), JSON.stringify(reconfirmRows));

  const loop = spawnSync(process.execPath, [path.join(SCRIPTS, 'check-loop.mjs')], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      FLOW_KIT_TEST: '1',
      FLOW_KIT_RUNTIME_SCRIPTS: SCRIPTS,
      CHECK_LOOP_VERBOSE: '1',
      CHECK_LOOP_ROOT: '',
      CHECK_LOOP_FULL: '1',
    },
  });
  const loopOut = `${loop.stdout}${loop.stderr}`;
  assert.ok(!loopOut.includes('确认并录'), `重确认批次不应触发「确认并录」：\n${loopOut}`);
});

// BACKLOG #56 回滚对账门（仅委托代录）：
// (r) 台账末行 approved > 状态行 draft → 手改回退，拒绝且不新增 approved 行。
test('BACKLOG #56 (r): hand-editing an approved plan back to draft is refused (R1)', () => {
  const root = tmpRoot();
  const rel = 'workflow/plans/2026-12-05-rollback-a.md';
  writePlan(root, rel);
  const first = run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', '原话：计划可以批准', '--root', root], root);
  assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);
  const abs = path.join(root, rel);
  fs.writeFileSync(abs, fs.readFileSync(abs, 'utf8').replace(/^状态: approved$/m, '状态: draft'));
  const rowsBefore = ledgerRowsAll(root).length;

  const r = run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', '原话：这份计划重新批准一次', '--root', root], root);
  assert.equal(r.status, 2, `${r.stdout}\n${r.stderr}`);
  const out = `${r.stdout}${r.stderr}`;
  assert.match(out, /未过台账对账门/, out);
  assert.match(out, /状态行为「draft」，但台账末行已是 approved/, out);
  assert.equal(ledgerRowsAll(root).length, rowsBefore, '不应新增台账行');
  assert.equal(ledgerRowsAll(root).filter((row) => row.doc === rel && row.stage === 'approved').length, 1, '不应写出第二行 approved');
});

// (s) 批准后删除确认分片，再 --reconfirm → R2，拒绝且不写盘。
test('BACKLOG #56 (s): reconfirm after deleting the confirmation shard is refused (R2)', () => {
  const root = tmpRoot();
  const rel = 'workflow/plans/2026-12-05-rollback-b.md';
  writePlan(root, rel);
  commitAll(root, 'c0: draft plan'); // git 首加日 = 今天（不落入 legacy-era 存量豁免）
  const first = run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', '原话：计划可以批准', '--root', root], root);
  assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);
  const shardDir = path.join(root, '.agents', 'confirmations.d');
  for (const f of fs.readdirSync(shardDir)) fs.unlinkSync(path.join(shardDir, f));
  const rowsBefore = ledgerRowsAll(root).length;
  const textBefore = fs.readFileSync(path.join(root, rel), 'utf8');

  const r = run(['run', 'confirm-doc.mjs', '--', rel, '--reconfirm', '--delegated', '原话：改后重新确认这份计划', '--root', root], root);
  assert.equal(r.status, 2, `${r.stdout}\n${r.stderr}`);
  const out = `${r.stdout}${r.stderr}`;
  assert.match(out, /未过台账对账门/, out);
  assert.match(out, /文档带确认痕迹/, out);
  assert.match(out, /确认台账没有它的行/, out);
  assert.equal(ledgerRowsAll(root).length, rowsBefore, '不应新增台账行');
  assert.equal(fs.readFileSync(path.join(root, rel), 'utf8'), textBefore, '不应写盘');
});

// (t) 对照：全新 draft、无台账行 → 首次批准照常通过（无假阳性）。
test('BACKLOG #56 (t): a fresh draft with no ledger row still confirms (no false positive)', () => {
  const root = tmpRoot();
  const rel = 'workflow/plans/2026-12-05-fresh-c.md';
  writePlan(root, rel);
  commitAll(root, 'c0: fresh draft');
  const r = run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', '原话：这份新计划批准', '--root', root], root);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(fs.readFileSync(path.join(root, rel), 'utf8'), /^状态: approved$/m);
  assert.ok(ledgerRowsAll(root).some((row) => row.doc === rel && row.stage === 'approved'));
});

// (u) 存量豁免：建档日早于 2026-12-05、状态 approved、无台账行 → 不被 R2 拦（走到后续 done 门）。
test('BACKLOG #56 (u): stock docs filed before the anchor are not blocked by R2', () => {
  const root = tmpRoot();
  const rel = 'workflow/plans/2026-11-18-stock-d.md';
  seedHead(root); // 仓库已有 HEAD；文档此后才落盘且未入库
  writePlan(root, rel, 'approved');
  // 带确认指纹才进入 R2 的判据面——本例要验的是「命中 stockExempt 后放行」，而不是「无指纹早退」。
  const abs = path.join(root, rel);
  fs.writeFileSync(abs, fs.readFileSync(abs, 'utf8').replace('级别: L1', '级别: L1\n确认指纹: 0000000000000000'));
  const r = run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', '原话：这份存量计划关单', '--root', root], root);
  assert.equal(r.status, 2, `${r.stdout}\n${r.stderr}`);
  const out = `${r.stdout}${r.stderr}`;
  assert.ok(!out.includes('确认台账没有它的行'), `存量件不应被 R2 拦：\n${out}`);
  assert.match(out, /未过 done 前置门/, out);
});

// ---- BACKLOG #63：归档后重新暂存 + 未跟踪件也要搬（2026-12-05）----
// 归档块曾直接 git mv：索引只带走旧内容（confirm-doc 刚写的终态留在工作区）；候选混有未跟踪
// 文件时 git mv 抛错整段中断（前面的已搬、后面的没搬）。本组锁定：全部移动完成后统一 git add，
// 把归档件当前内容与源路径删除一并暂存；git mv 搬不动的源（如未跟踪件）回退 renameSync。
function commitOnly(root, paths, msg) {
  for (const args of [['add', '--', ...paths], ['commit', '-q', '-m', msg]]) {
    const r = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  }
}

function archivedRel(month, kind, base) {
  return `workflow/archive/${month}/${kind}/${base}.md`;
}

function indexText(root, rel) {
  const r = spawnSync('git', ['show', `:${rel}`], { cwd: root, encoding: 'utf8' });
  return { status: r.status, text: String(r.stdout || '').replace(/\r\n/g, '\n'), stderr: r.stderr };
}

test('BACKLOG #63 (a): 归档后重新暂存 confirm-doc 写入的终态（索引含 done）', () => {
  const root = tmpRoot();
  const base = '2026-12-05-b63-tracked';
  const planRel = `workflow/plans/${base}.md`;
  writePlan(root, planRel, 'approved', { acceptance: true });
  fs.mkdirSync(path.join(root, 'workflow', 'archive'), { recursive: true });
  fs.writeFileSync(path.join(root, 'workflow', 'archive', '.gitkeep'), '');
  commitAll(root, 'c0: approved plan');

  const r = run(['run', 'confirm-doc.mjs', '--', planRel, '--delegated', '原话：按这份计划关单', '--root', root], root, { CONFIRM_DOC_ARCHIVE: '1' });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);

  const archived = archivedRel(new Date().toISOString().slice(0, 7), 'plans', base);
  assert.ok(fs.existsSync(path.join(root, archived)), `归档目标应存在：${archived}`);
  assert.equal(fs.existsSync(path.join(root, planRel)), false, '活跃路径应已移走');
  const idx = indexText(root, archived);
  assert.equal(idx.status, 0, `归档件应已进索引：${idx.stderr}`);
  assert.match(idx.text, /^状态: done$/m, `索引里仍是归档前内容：\n${idx.text}`);
});

test('BACKLOG #63 (b): 混合跟踪（plan 已跟踪 / incident 未跟踪）归档后两份都已暂存', () => {
  const root = tmpRoot();
  const base = '2026-12-05-b63-mixed';
  const planRel = `workflow/plans/${base}.md`;
  const incRel = `workflow/incidents/${base}.md`;
  writePlan(root, planRel, 'draft', { acceptance: true }); // #62：同名 incident open 时修复族 plan 自身也须过验收门
  fs.mkdirSync(path.join(root, 'workflow', 'archive'), { recursive: true });
  fs.writeFileSync(path.join(root, 'workflow', 'archive', '.gitkeep'), '');
  commitAll(root, 'c0: draft plan');
  writeIncident(root, incRel); // 建档在 c0 之后：incident 保持未跟踪
  const env = { CONFIRM_DOC_ARCHIVE: '1' };

  // ① plan draft→approved（更早的调用；BACKLOG #59 要求 incident 推 fixed 时同主题 plan 已获批）
  let r = run(['run', 'confirm-doc.mjs', '--', planRel, '--delegated', '原话：计划可以批准', '--root', root], root, env);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  commitOnly(root, [planRel], 'c1: approved plan');

  // ② plan approved→done（incident 仍 open，家族未全终态 → 不归档）
  r = run(['run', 'confirm-doc.mjs', '--', planRel, '--delegated', '原话：按这份计划关单', '--root', root], root, env);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.ok(fs.existsSync(path.join(root, planRel)), 'incident 未终态前家族不应归档');

  // ③ incident open→fixed→closed（fixed 态先留痕，closed 后全终态触发归档）
  r = run(['run', 'confirm-doc.mjs', '--', incRel, '--delegated', '原话：修复已完成，可以确认', '--root', root], root, env);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  commitOnly(root, [incRel], 'c2: fixed incident');
  r = run(['run', 'confirm-doc.mjs', '--', incRel, '--delegated', '原话：修复已验证，可以关单', '--root', root], root, env);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);

  const month = new Date().toISOString().slice(0, 7);
  assert.equal(fs.existsSync(path.join(root, planRel)), false, '归档后 plan 活跃路径应已移走');
  assert.equal(fs.existsSync(path.join(root, incRel)), false, '归档后 incident 活跃路径应已移走');
  for (const rel of [archivedRel(month, 'plans', base), archivedRel(month, 'incidents', base)]) {
    const abs = path.join(root, rel);
    assert.ok(fs.existsSync(abs), `归档目标应存在：${rel}`);
    const ls = spawnSync('git', ['ls-files', '--error-unmatch', rel], { cwd: root, encoding: 'utf8' });
    assert.equal(ls.status, 0, `归档件应已暂存：${rel}\n${ls.stderr}`);
    const idx = indexText(root, rel);
    assert.equal(idx.status, 0, `${rel}: ${idx.stderr}`);
    assert.equal(idx.text, fs.readFileSync(abs, 'utf8').replace(/\r\n/g, '\n'), `索引内容应等于工作区内容：${rel}`);
  }
});

// ---- BACKLOG #63 (C2)：未知选项必须在任何写入前拒绝（第 7 轮盲评 s04 实证）----
// 参数解析曾把不认识的 --xxx 当文档路径 → 「--delegated 一次仅接受一份文档（现 2 份：… --dry-run）」，
// 提示误导。本组锁定：未知选项显式报错 + 用法行 + exit 2，且零写盘零落账。
test('BACKLOG #63 (C2): 未知选项 --dry-run 被显式拒绝（不再当作文档路径）', () => {
  const root = tmpRoot();
  const rel = 'workflow/plans/2026-12-05-b63-unknown-option.md';
  writePlan(root, rel);
  commitAll(root, 'c0: plan');
  const before = fs.readFileSync(path.join(root, rel), 'utf8');

  const r = run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', '原话：这份计划批准', '--dry-run', '--root', root], root);
  assert.equal(r.status, 2, `${r.stdout}\n${r.stderr}`);
  const out = `${r.stdout}${r.stderr}`;
  assert.match(out, /未知选项：--dry-run/, out);
  assert.ok(!out.includes('一次仅接受一份文档'), `不应把未知选项当文档：\n${out}`);
  assert.equal(fs.readFileSync(path.join(root, rel), 'utf8'), before, '文档不应被写入');
  assert.equal(ledgerRowsAll(root).length, 0, '台账不应有行');
});

// ---- BACKLOG #62：lite 节名兼容 + 修复族关单验收证据门（2026-12-05）----
// 其一：fill-plan --lite / workflow new --lite 的节名是「验证与验收（lite）」，门此前只认
// 「验收标准」→ 独立 lite plan 关单必被拒、测试绿凭证门不触发。其二：修复族（同名 incident 仍
// open）的 plan 此前整门跳过；L1 非事故只立档、incident 留 open 的路径到 done 仍无验收勾验。
// 本组锁定：两种节名同判；修复族 plan 生效日 2026-12-05 起新建档（git 首加 author date）才执法，
// incident 已 fixed/closed 或在途件维持跳过。
const LITE_HEADING = '验证与验收（lite）';

test('BACKLOG #62 (a): lite plan（验证与验收（lite））全勾带证据 → done 放行', () => {
  const root = tmpRoot();
  const rel = 'workflow/plans/2026-12-05-b62-lite-ok.md';
  writePlan(root, rel, 'approved', { acceptance: true, heading: LITE_HEADING });
  commitAllDated(root, 'c0: approved lite plan', '2026-12-05T10:00:00+08:00');
  const r = run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', '原话：按这份计划关单', '--root', root], root,
    { CONFIRM_DOC_NO_ARCHIVE: '1' });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(fs.readFileSync(path.join(root, rel), 'utf8'), /^状态: done$/m);
});

test('BACKLOG #62 (b): lite plan 有未勾项 → 仍被拒（未勾验，而非缺节）', () => {
  const root = tmpRoot();
  const rel = 'workflow/plans/2026-12-05-b62-lite-unchecked.md';
  writePlan(root, rel, 'approved', { acceptance: true, heading: LITE_HEADING, unchecked: true });
  commitAllDated(root, 'c0: approved lite plan', '2026-12-05T10:00:00+08:00');
  const r = run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', '原话：按这份计划关单', '--root', root], root,
    { CONFIRM_DOC_NO_ARCHIVE: '1' });
  assert.equal(r.status, 2, `${r.stdout}\n${r.stderr}`);
  const out = `${r.stdout}${r.stderr}`;
  assert.match(out, /未过关单格式门/, out);
  assert.match(out, /未勾验项/, out);
  assert.ok(!out.includes('缺「## 验收标准」节'), `应识别 lite 节而非判缺节：\n${out}`);
  assert.match(fs.readFileSync(path.join(root, rel), 'utf8'), /^状态: approved$/m, '拒绝不改盘');
});

test('[L1-CLOSE-03] BACKLOG #62 (c): 修复族 plan、同名 incident open、2026-12-05 起建档 → 自身须过验收门', () => {
  const root = tmpRoot();
  const base = '2026-12-05-b62-repair';
  const planRel = `workflow/plans/${base}.md`;
  const incRel = `workflow/incidents/${base}.md`;
  writePlan(root, planRel, 'approved');
  writeIncident(root, incRel, 'open');
  commitAllDated(root, 'c0: approved repair plan + open incident', '2026-12-05T10:00:00+08:00');

  let r = run(['run', 'confirm-doc.mjs', '--', planRel, '--delegated', '原话：按这份计划关单', '--root', root], root,
    { CONFIRM_DOC_NO_ARCHIVE: '1' });
  assert.equal(r.status, 2, `${r.stdout}\n${r.stderr}`);
  let out = `${r.stdout}${r.stderr}`;
  assert.match(out, /未过关单格式门/, out);
  assert.match(out, /缺「## 验收标准」节/, out);
  assert.match(fs.readFileSync(path.join(root, planRel), 'utf8'), /^状态: approved$/m, '拒绝不改盘');

  // 补齐勾验与证据后放行（incident 仍 open，验收在 plan 自身）
  writePlan(root, planRel, 'approved', { acceptance: true });
  r = run(['run', 'confirm-doc.mjs', '--', planRel, '--delegated', '原话：这份计划补齐了验收证据', '--root', root], root,
    { CONFIRM_DOC_NO_ARCHIVE: '1' });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(fs.readFileSync(path.join(root, planRel), 'utf8'), /^状态: done$/m);
});

test('BACKLOG #62 (d): 同名 incident 已 fixed → 修复族 plan 维持跳过', () => {
  const root = tmpRoot();
  const base = '2026-12-05-b62-repair-fixed';
  const planRel = `workflow/plans/${base}.md`;
  const incRel = `workflow/incidents/${base}.md`;
  writePlan(root, planRel, 'approved');
  writeIncident(root, incRel, 'fixed');
  commitAllDated(root, 'c0: approved plan + fixed incident', '2026-12-05T10:00:00+08:00');
  const r = run(['run', 'confirm-doc.mjs', '--', planRel, '--delegated', '原话：按这份计划关单', '--root', root], root,
    { CONFIRM_DOC_NO_ARCHIVE: '1' });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(fs.readFileSync(path.join(root, planRel), 'utf8'), /^状态: done$/m);
});

test('BACKLOG #62 (e): 修复族 plan 建档日早于 2026-12-05 → 在途件放行', () => {
  const root = tmpRoot();
  const base = '2026-12-04-b62-repair-inflight';
  const planRel = `workflow/plans/${base}.md`;
  const incRel = `workflow/incidents/${base}.md`;
  writePlan(root, planRel, 'approved');
  writeIncident(root, incRel, 'open');
  commitAllDated(root, 'c0: approved plan + open incident', '2026-12-04T10:00:00+08:00');
  const r = run(['run', 'confirm-doc.mjs', '--', planRel, '--delegated', '原话：按这份计划关单', '--root', root], root,
    { CONFIRM_DOC_NO_ARCHIVE: '1' });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(fs.readFileSync(path.join(root, planRel), 'utf8'), /^状态: done$/m);
});

test('BACKLOG #62 (f): lite plan 触发绿凭证门，24h 内无绿行 → hard 拒绝', () => {
  const root = tmpRoot();
  fs.mkdirSync(path.join(root, '.agents', 'config'), { recursive: true });
  fs.writeFileSync(path.join(root, '.agents', 'config', 'engine.json'), '{"policyVersion": 8}\n');
  const rel = 'workflow/plans/2026-12-05-b62-lite-verify.md';
  writePlan(root, rel, 'approved', { acceptance: true, heading: LITE_HEADING });
  commitAllDated(root, 'c0: approved lite plan', '2026-12-05T10:00:00+08:00');
  const r = run(['run', 'confirm-doc.mjs', '--', rel, '--delegated', '原话：按这份计划关单', '--root', root], root,
    { CONFIRM_DOC_NO_ARCHIVE: '1', CONFIRM_DOC_TEST_NOW: '2026-12-05' });
  assert.equal(r.status, 2, `${r.stdout}\n${r.stderr}`);
  const out = `${r.stdout}${r.stderr}`;
  assert.match(out, /24h 内无测试绿凭证/, out);
  assert.match(fs.readFileSync(path.join(root, rel), 'utf8'), /^状态: approved$/m, 'hard 拒绝不改盘');
});
