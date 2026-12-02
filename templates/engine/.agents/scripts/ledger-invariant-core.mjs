// ledger-invariant-core — check-ledger-invariant.mjs 的纯函数判据核心（零 I/O、零副作用）。
// 从 CLI 脚本下沉：台账行匹配、合并并集/修剪对账、复核红线申报等判据可在进程内直接单测，
// 不必为每个边界 spawn 一整个脚本（脚本主体仍保留，负责 git/fs 取证与退出码）。
// mergeUnionProblem / mergePruneProblem 需读父提交 blob，由调用方注入 readBlob（脚本传 tryBlob）；
// 注入后本模块不依赖 git、工作目录或进程环境。
import path from 'node:path';
import { createHash } from 'node:crypto';

export const SHARD_DIR = '.agents/confirmations.d';
export const REVIEWS_DIR = 'workflow/reviews.d'; // 复核意见级台账目录（契约落盘规则，issue #84 判红面）

export const sha256 = (s) => createHash('sha256').update(s, 'utf8').digest('hex');
export const linesOf = (buf) => buf.toString('utf8').split('\n').filter((l, i, a) => !(l === '' && i === a.length - 1) && l !== '');
export const isShard = (rel) => rel.startsWith(`${SHARD_DIR}/`) && rel.endsWith('.jsonl');

// 特许修剪对账：cur === head − manifest.removes 各行（保序）；每个哈希恰命中一行且该行 doc ∈ manifest.docs。
// 返回 null（无 manifest/不匹配+原因）或 {removed, docs}。
export const matchPrune = (headBuf, curBuf, manifest) => {
  if (!manifest || !Array.isArray(manifest.removes) || !manifest.removes.length) return { err: 'manifest 缺失或 removes 为空' };
  const head = linesOf(headBuf);
  const cur = linesOf(curBuf);
  const want = new Set(manifest.removes);
  const kept = head.filter((l) => !want.has(sha256(l)));
  const removedLines = head.filter((l) => want.has(sha256(l)));
  if (removedLines.length !== manifest.removes.length) return { err: `manifest 哈希命中 ${removedLines.length} 行 ≠ 声明 ${manifest.removes.length} 行（哈希不存在或重复）` };
  if (kept.join('\n') !== cur.join('\n')) return { err: '暂存内容 ≠ HEAD − manifest 所列行（存在 manifest 之外的增删改）' };
  const docs = new Set(manifest.docs || []);
  for (const l of removedLines) {
    try {
      const doc = JSON.parse(l).doc || '';
      if (docs.size && !docs.has(path.basename(doc).replace(/\.md$/, ''))) return { err: `被删行 doc ${doc} 不在 manifest.docs 清单内` };
    } catch { return { err: '被删行非 JSON' }; }
  }
  return { removed: removedLines.length, docs: [...docs] };
};

// 特许重建对账（2026-10-15 ledger-rebuild-manifest，owner 明令的一次性重建通道）：终态 = HEAD − 声明
//   副本数（多重集差集逐哈希对账），行内容零改动、零新增（cur − head 须空）、终态既有行不得增副本；
//   且终态逐行指纹与 manifest.finalRows 严格有序一致（钉死最终形态，排序外夹带必被检出）。
//   动机：b8ce1247 带病入库（远端机未挂 hooks）引入 18 行整块重复 + 尾部 ts 降序块——「去重 + 重排」
//   在保序修剪语义下无合法通道（manifest 修剪要求 kept 保序、append-only 禁中段改写），本路补齐；
//   凭据 = finalRows 全量指纹清单随 rebuild manifest 入库，事后逐行可对质。
// 返回 null（无 manifest/不匹配+原因）或 { removed, rows }。
export const matchRebuild = (headBuf, curBuf, manifest) => {
  // removes 允许为空（2026-10-16 纯重排放宽）：行内容零改动、零新增的前提下，行序调整由 finalRows
  // 指纹清单逐行钉死；仓库现役 manifest（.agents/config/ledger-rebuild-manifest.json，2026-10-18
  // 分片按 ts 稳定排序）即 removes: [] 形态，旧守卫要求非空会把它判成「manifest 缺失」。
  if (!manifest || !Array.isArray(manifest.removes) || !Array.isArray(manifest.finalRows) || !manifest.finalRows.length) return { err: 'rebuild manifest 缺失或 finalRows 为空' };
  const multiset = (lines) => { const m = new Map(); for (const l of lines) { const h = sha256(l); m.set(h, (m.get(h) || 0) + 1); } return m; };
  const head = multiset(linesOf(headBuf));
  const cur = multiset(linesOf(curBuf));
  // ① head − cur 须恰为声明差集（副本数逐哈希对账；cur 增既有行副本 = 禁）
  const diff = new Map();
  for (const [h, c] of head) {
    const d = c - (cur.get(h) || 0);
    if (d < 0) return { err: `终态比 HEAD 多出既有行副本 ${h.slice(0, 12)}…（rebuild 禁增行）` };
    if (d > 0) diff.set(h, d);
  }
  const want = new Map(manifest.removes.map((r) => [r.hash, r.copies]));
  if (diff.size !== want.size || [...want.entries()].some(([h, c]) => diff.get(h) !== c)) return { err: '差集对账失败：实际删除副本 ≠ manifest.removes 声明' };
  // ② cur − head 须空（零新增、零内容改写）
  for (const [h] of cur) if (!head.has(h)) return { err: `终态含 HEAD 没有的行 ${h.slice(0, 12)}…（rebuild 禁造行）` };
  // ③ 终态逐行指纹有序一致
  const curHashes = linesOf(curBuf).map(sha256);
  if (curHashes.length !== manifest.finalRows.length || curHashes.some((h, i) => h !== manifest.finalRows[i])) return { err: '终态行序/指纹与 manifest.finalRows 不一致' };
  return { removed: [...diff.values()].reduce((a, b) => a + b, 0), rows: curHashes.length };
};

// 补登追认判定：missing 行须全部按**语义身份** {doc, stage, fingerprint} 在终态行集出现
// （补登合法形态是补偿行：原 ts 早于尾行时须记现时刻 + note，内容字段沿原行；逐字节比对会漏掉全部合法补偿）。
// finRows = finalLedgerRows() 的返回（对象数组，坏行解析为 null）或 null（主台账不可读）。
export const restoredInFinal = (missingLines, finRows) => {
  if (!finRows) return false;
  return missingLines.every((l) => {
    let e;
    try { e = JSON.parse(l); } catch { return false; }
    return finRows.some((r) => r && r.doc === e.doc && r.stage === e.stage && r.fingerprint === e.fingerprint);
  });
};

// ---- 复核红线申报（2026-11-24 issue #84）：reviews.d 任一行含 review-fix: 即判红 ----
// 2026-11-23 双臂评测实证：independent-reviewer 只读禁令被操作者「顺手修掉并提交」指令 2/2 穿透
// （一个静默、一个标注后仍执行，均未 HALT）。契约升格后违例落盘行须逐笔申报 review-fix: <hash,…>——
// 申报即只读红线被突破的具名证据；修复交回实现侧重做，见角色契约 independent-reviewer.md。
export function reviewFixProblem(rel, text) {
  const lines = String(text).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].includes('review-fix:')) {
      return `- [复核红线申报] ${rel} 第 ${i + 1} 行含 review-fix: 申报——复核只读红线被申报突破（修复交回实现侧，见角色契约 independent-reviewer.md 与 issue #84）`;
    }
  }
  return null;
}

export const isReviewsLedger = (rel) => rel.startsWith(`${REVIEWS_DIR}/`) && rel.endsWith('.md');

// 合并并集对账：cur 行集须恰为各父行集之并（无丢失、无凭空新增）。返回 null = 认可；否则返回原因。
// 父提交无此路径（单侧新增）跳过该父；行比对按整行字符串（与 linesOf/前缀判据同粒度）。
// 2026-10-15 staged-merge-union：签名自 sha 改收 parents 数组——--staged 合并态无提交 sha，
//   由调用方传 [HEAD, MERGE_HEAD…]；历史全扫与 --staged 共用本判据（不新开口子）。
// readBlob(ref)：读取 `<rev>:<path>` blob，不存在返回 null（脚本注入 tryBlob）。
export const mergeUnionProblem = (parents, rel, curBuf, readBlob) => {
  const curLines = new Set(linesOf(curBuf));
  const parentLines = new Set();
  for (const p of parents) {
    const b = readBlob(`${p}:${rel}`);
    if (b === null) continue;
    for (const l of linesOf(b)) parentLines.add(l);
  }
  const lost = [...parentLines].filter((l) => !curLines.has(l));
  if (lost.length) return `合并丢失 ${lost.length} 行（例：${lost[0].slice(0, 60)}…）——union 合并不得丢行`;
  const made = [...curLines].filter((l) => !parentLines.has(l));
  if (made.length) return `合并凭空多出 ${made.length} 行（例：${made[0].slice(0, 60)}…）——合并结果须为各父行集之并`;
  return null;
};

// 合并携带 manifest 的特许修剪对账（2026-10-13 merge-prune-set，独立复核②实修）：集合口径——
//   每个 removes 哈希须恰命中父母并集中一行；cur 行集须恰为「父母并集 − 被删行集」。
//   支持「分支上修剪、合并时落地」的合法形态（修剪凭据随合并入库）；对父母并集对账（非第一父）
//   堵住 p2 独有行借 p1 相对 manifest 无凭据消失（复核实证二）。返回 null = 认可；否则原因串。
// readBlob 同 mergeUnionProblem，由调用方注入。
export const mergePruneProblem = (parents, rel, curBuf, manifest, readBlob) => {
  if (!manifest || !Array.isArray(manifest.removes) || !manifest.removes.length) return 'manifest 缺失或 removes 为空';
  const union = new Set();
  for (const p of parents) {
    const b = readBlob(`${p}:${rel}`);
    if (b === null) continue;
    for (const l of linesOf(b)) union.add(l);
  }
  const want = new Set(manifest.removes);
  const removed = [...union].filter((l) => want.has(sha256(l)));
  if (removed.length !== manifest.removes.length) return `manifest 哈希在父母并集中命中 ${removed.length} 行 ≠ 声明 ${manifest.removes.length} 行`;
  const removedSet = new Set(removed);
  const expected = [...union].filter((l) => !removedSet.has(l));
  const expectedSet = new Set(expected);
  const curLines = new Set(linesOf(curBuf));
  const extra = [...curLines].filter((l) => !expectedSet.has(l));
  if (extra.length) return `合并多出对账外 ${extra.length} 行（例：${extra[0].slice(0, 60)}…）`;
  const stillLost = expected.filter((l) => !curLines.has(l));
  if (stillLost.length) return `合并仍丢失 manifest 外 ${stillLost.length} 行（例：${stillLost[0].slice(0, 60)}…）`;
  const docs = new Set(manifest.docs || []);
  if (docs.size) {
    for (const l of removed) {
      try {
        const doc = JSON.parse(l).doc || '';
        if (!docs.has(path.basename(doc).replace(/\.md$/, ''))) return `被删行 doc ${doc} 不在 manifest.docs 清单内`;
      } catch { return '被删行非 JSON'; }
    }
  }
  return null;
};
