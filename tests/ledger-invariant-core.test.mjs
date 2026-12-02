// ledger-invariant-core 进程内单测：把 check-ledger-invariant 的纯判据（修剪/重建/合并对账、
// 复核红线申报）从 spawn 面下沉到函数面，边界值可精确构造且毫秒级反馈。
// 脚本主体的 git/fs 取证仍由既有 spawn 测试覆盖（tests/check-ledger-invariant*.test.mjs 等）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SHARD_DIR,
  REVIEWS_DIR,
  sha256,
  linesOf,
  isShard,
  isReviewsLedger,
  matchPrune,
  matchRebuild,
  restoredInFinal,
  reviewFixProblem,
  mergeUnionProblem,
  mergePruneProblem,
} from '../templates/engine/.agents/scripts/ledger-invariant-core.mjs';

const buf = (s) => Buffer.from(s, 'utf8');
const row = (doc, stage = 'approved', fingerprint = 'fp1', extra = {}) => JSON.stringify({ ts: '2026-01-01T00:00:00Z', doc, stage, fingerprint, ...extra });

// ── 基础原语 ────────────────────────────────────────────────────────────
test('ledger-core: linesOf 丢弃空行与末尾空串，保留中间空行之外的全部内容', () => {
  assert.deepEqual(linesOf(buf('a\n\nb\n')), ['a', 'b']);
  assert.deepEqual(linesOf(buf('a\r\nb')), ['a\r', 'b']);
  assert.deepEqual(linesOf(buf('')), []);
});

test('ledger-core: sha256 与 isShard 判据', () => {
  // 空串的 SHA-256 是标准向量，用于钉死算法与十六进制编码
  assert.equal(sha256(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.match(sha256('a'), /^[0-9a-f]{64}$/);
  assert.notEqual(sha256('a'), sha256('b'));
  assert.equal(isShard(`${SHARD_DIR}/x.jsonl`), true);
  assert.equal(isShard(`${SHARD_DIR}/x.md`), false);
  assert.equal(isShard('other/x.jsonl'), false);
});

test('ledger-core: isReviewsLedger 只认 reviews.d 下的 .md（issue #84 口径）', () => {
  assert.equal(isReviewsLedger(`${REVIEWS_DIR}/a.md`), true);
  assert.equal(isReviewsLedger(`${REVIEWS_DIR}/a.jsonl`), false);
  assert.equal(isReviewsLedger('workflow/reviews/a.md'), false);
});

// ── matchPrune：HEAD − manifest.removes ─────────────────────────────────
test('ledger-core: matchPrune 合法修剪返回 removed/docs', () => {
  const a = row('workflow/intents/a.md');
  const b = row('workflow/intents/b.md');
  const r = matchPrune(buf(`${a}\n${b}\n`), buf(`${a}\n`), { removes: [sha256(b)], docs: [] });
  assert.deepEqual(r, { removed: 1, docs: [] });
});

test('ledger-core: matchPrune 缺 manifest / removes 空 → err', () => {
  assert.match(matchPrune(buf('a\n'), buf('a\n'), null).err, /manifest 缺失/);
  assert.match(matchPrune(buf('a\n'), buf('a\n'), { removes: [] }).err, /manifest 缺失/);
});

test('ledger-core: matchPrune 哈希不存在或重复 → err', () => {
  const a = row('workflow/intents/a.md');
  assert.match(matchPrune(buf(`${a}\n`), buf(''), { removes: [sha256('nope')] }).err, /哈希命中 0 行/);
});

test('ledger-core: matchPrune manifest 之外的增删改 → err', () => {
  const a = row('workflow/intents/a.md');
  const b = row('workflow/intents/b.md');
  const c = row('workflow/intents/c.md');
  const r = matchPrune(buf(`${a}\n${b}\n`), buf(`${a}\n${c}\n`), { removes: [sha256(b)] });
  assert.match(r.err, /manifest 之外/);
});

test('ledger-core: matchPrune 被删行 doc 不在 manifest.docs 清单内 → err', () => {
  const other = row('workflow/intents/other.md');
  const r = matchPrune(buf(`${other}\n`), buf(''), { removes: [sha256(other)], docs: ['a'] });
  assert.match(r.err, /不在 manifest.docs 清单内/);
});

test('ledger-core: matchPrune 被删行非 JSON 且声明 docs → err', () => {
  const raw = 'not-json';
  const r = matchPrune(buf(`${raw}\n`), buf(''), { removes: [sha256(raw)], docs: ['a'] });
  assert.equal(r.err, '被删行非 JSON');
});

// ── matchRebuild：多重集差集 + finalRows 指纹钉死 ───────────────────────
test('ledger-core: matchRebuild 纯重排（removes 为空）合法', () => {
  const a = row('workflow/intents/a.md');
  const b = row('workflow/intents/b.md');
  const r = matchRebuild(buf(`${a}\n${b}\n`), buf(`${b}\n${a}\n`), {
    removes: [],
    finalRows: [sha256(b), sha256(a)],
  });
  assert.deepEqual(r, { removed: 0, rows: 2 });
});

test('ledger-core: matchRebuild 去重副本数对账', () => {
  const a = row('workflow/intents/a.md');
  const b = row('workflow/intents/b.md');
  const r = matchRebuild(buf(`${a}\n${a}\n${b}\n`), buf(`${a}\n${b}\n`), {
    removes: [{ hash: sha256(a), copies: 1 }],
    finalRows: [sha256(a), sha256(b)],
  });
  assert.deepEqual(r, { removed: 1, rows: 2 });
});

test('ledger-core: matchRebuild 缺 finalRows → err', () => {
  assert.match(matchRebuild(buf('a\n'), buf('a\n'), { removes: [] }).err, /finalRows 为空/);
});

test('ledger-core: matchRebuild 终态造行 / 增副本 / 删除量不符 → err', () => {
  const a = row('workflow/intents/a.md');
  const b = row('workflow/intents/b.md');
  assert.match(matchRebuild(buf(`${a}\n`), buf(`${a}\n${b}\n`), { removes: [], finalRows: [sha256(a), sha256(b)] }).err, /rebuild 禁造行/);
  assert.match(matchRebuild(buf(`${a}\n`), buf(`${a}\n${a}\n`), { removes: [], finalRows: [sha256(a), sha256(a)] }).err, /禁增行/);
  assert.match(matchRebuild(buf(`${a}\n${b}\n`), buf(''), { removes: [{ hash: sha256(a), copies: 1 }], finalRows: [sha256('x')] }).err, /差集对账失败|finalRows 不一致/);
});

test('ledger-core: matchRebuild 终态指纹顺序不符 → err', () => {
  const a = row('workflow/intents/a.md');
  const b = row('workflow/intents/b.md');
  assert.match(matchRebuild(buf(`${a}\n${b}\n`), buf(`${b}\n${a}\n`), { removes: [], finalRows: [sha256(a), sha256(b)] }).err, /行序\/指纹/);
});

// ── restoredInFinal：语义身份三元组 ─────────────────────────────────────
test('ledger-core: restoredInFinal 按 {doc,stage,fingerprint} 认补偿行（ts/note 可不同）', () => {
  const missing = row('workflow/intents/a.md', 'approved', 'fp1');
  const compensated = JSON.parse(missing);
  compensated.ts = '2026-02-02T00:00:00Z';
  compensated.note = '补登';
  assert.equal(restoredInFinal([missing], [compensated]), true);
});

test('ledger-core: restoredInFinal 未恢复 / 坏 JSON / finRows 为空 → false', () => {
  const missing = row('workflow/intents/a.md');
  assert.equal(restoredInFinal([missing], null), false);
  assert.equal(restoredInFinal([missing], [{ doc: 'other', stage: 'approved', fingerprint: 'fp1' }]), false);
  assert.equal(restoredInFinal(['not-json'], [{}]), false);
});

// ── reviewFixProblem：复核红线申报 ──────────────────────────────────────
test('ledger-core: reviewFixProblem 命中报行号，未命中返回 null', () => {
  const msg = reviewFixProblem(`${REVIEWS_DIR}/r1.md`, '# ok\nreview-fix: abc123\n');
  assert.match(msg, /第 2 行含 review-fix/);
  assert.match(msg, /issue #84/);
  assert.equal(reviewFixProblem(`${REVIEWS_DIR}/r1.md`, '# ok\n'), null);
});

// ── mergeUnionProblem：父母并集对账（readBlob 注入）─────────────────────
const blobReader = (map) => (ref) => (ref in map ? buf(map[ref]) : null);

test('ledger-core: mergeUnionProblem 并集一致 → null', () => {
  const read = blobReader({ 'p1:f': 'a\nb', 'p2:f': 'b\nc' });
  assert.equal(mergeUnionProblem(['p1', 'p2'], 'f', buf('a\nb\nc'), read), null);
});

test('ledger-core: mergeUnionProblem 丢行 / 凭空多行 → 原因串', () => {
  const read = blobReader({ 'p1:f': 'a\nb' });
  assert.match(mergeUnionProblem(['p1'], 'f', buf('a'), read), /合并丢失 1 行/);
  assert.match(mergeUnionProblem(['p1'], 'f', buf('a\nb\nc'), read), /合并凭空多出 1 行/);
});

test('ledger-core: mergeUnionProblem 多父中单侧缺失该路径则跳过该父', () => {
  // p1 无此路径（单侧新增）→ 跳过；p2 有 a → cur a 为合法并集
  const read = blobReader({ 'p2:f': 'a' });
  assert.equal(mergeUnionProblem(['p1', 'p2'], 'f', buf('a'), read), null);
  // 全部父都无该路径时，cur 任何行都是凭空新增（原文语义：并集为空）
  assert.match(mergeUnionProblem(['p1'], 'f', buf('a'), blobReader({})), /合并凭空多出 1 行/);
});

// ── mergePruneProblem：并集 − 声明 removes ─────────────────────────────
test('ledger-core: mergePruneProblem 合法合并修剪 → null', () => {
  const a = row('workflow/intents/a.md');
  const b = row('workflow/intents/b.md');
  const c = row('workflow/intents/c.md');
  const read = blobReader({ 'p1:f': `${a}\n${b}`, 'p2:f': `${b}\n${c}` });
  assert.equal(mergePruneProblem(['p1', 'p2'], 'f', buf(`${a}\n${c}`), { removes: [sha256(b)], docs: [] }, read), null);
});

test('ledger-core: mergePruneProblem 缺 manifest / 哈希计数不符 → 原因串', () => {
  assert.match(mergePruneProblem(['p1'], 'f', buf('a'), null, blobReader({})), /manifest 缺失/);
  const a = row('workflow/intents/a.md');
  const read = blobReader({ 'p1:f': a });
  assert.match(mergePruneProblem(['p1'], 'f', buf(''), { removes: [sha256('nope')] }, read), /命中 0 行/);
});

test('ledger-core: mergePruneProblem 多出对账外行 / 仍丢失 / docs 不匹配 → 原因串', () => {
  const a = row('workflow/intents/a.md');
  const b = row('workflow/intents/b.md');
  const c = row('workflow/intents/c.md');
  const read = blobReader({ 'p1:f': `${a}\n${b}\n${c}` });
  // 多出：删除 c 后应得 [a,b]，cur 仍含 c（修剪未生效）
  assert.match(mergePruneProblem(['p1'], 'f', buf(`${a}\n${b}\n${c}`), { removes: [sha256(c)] }, read), /多出对账外 1 行/);
  // 仍丢失：应得 [a,b]，cur 只有 [a]
  assert.match(mergePruneProblem(['p1'], 'f', buf(a), { removes: [sha256(c)] }, read), /仍丢失 manifest 外 1 行/);
  // docs 清单不含被删行 doc（集合对账通过后才校验）
  assert.match(mergePruneProblem(['p1'], 'f', buf(`${a}\n${b}`), { removes: [sha256(c)], docs: ['other'] }, read), /不在 manifest.docs 清单内/);
});
