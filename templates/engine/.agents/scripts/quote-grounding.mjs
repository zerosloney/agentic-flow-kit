#!/usr/bin/env node
// quote-grounding — --delegated 引文接地校验（2026-10-22 delegated-quote-grounding）
//
// 为什么需要：`--delegated "<用户原话>"` 是免 TTY 的委托代录形态，quote 是**事后对质的唯一证据**。
// 但历史台账暴露该证据可空洞化——quote 与目标文档毫无指涉关系（如代录 spec 却记「提交并关单」，
// 或把 A 件的话记到 B 件头上），此时「用户确认过这份文档」无法被证伪，确认门退化成 AI 自证。
//
// 判据（三层，任一成立即接地）：
//   ① 逐字命中：规范化后 quote 整体是目标文档（含同名家族）的子串；
//   ② 逐字锚点：与目标文档的最长逐字公共片段 ≥ GROUND_ANCHOR_MIN（默认 8 字）——
//      足以证明 quote 谈的是这份文档的具体内容，而不是「随便哪件都能说」的话；
//   ③ 纯放行语：剥掉 RELEASE_LEXICON（放行/工序/收尾通用词）后残余 ≤ RESIDUAL_TOLERANCE
//      （默认 2）——quote 不含可被误配的具体内容，无从「伪造指向」，放行不损失证据力。
// 三层都不成立 → 残余内容在目标文档里找不到落点 = 引文说的不是这份文档，判为**不接地**
// （默认 advisory 放行并留痕；`--strict-quote` 才拒绝落账——见下方实测取舍）。
//
// 实测（2026-10-22，temp/probe26–29 回放 873 行历史委托）——**为什么默认只 WARN 不硬拦**：
//   K=8：真文档通过 90.0%，但同一引文对**无关文档**也通过 71.2%（判别力仅 19pt）；
//        且 L2/L3 误杀 17.9%、L1 误杀 8.2%。
//   K=4：误杀降到 3.4%，但无关文档通过率 91.2% —— 几乎零判别力。
//   结论：中文口语是**复述**而非引用（「多条申请单明细手动代用…定额记录」这类真原话对不上任何
//   8 字逐字串），词面判据无法在「误杀合规口语」与「放过误配」之间同时成立。故：
//     · 默认 advisory（WARN + 台账行记 quoteGrounding，供事后审计与趋势）；
//     · 客观缺陷才硬拦：quote 空、目标文档在活跃目录与归档里都不存在；
//     · 需要收硬时由调用方显式 `--strict-quote`（策略选择，不是默认）。
//   换言之：**能机器证伪的只有「quote 是不是空/指向不存在的文档」；「quote 是否真的授权了这份文档」
//   机器证不了**——那半边靠 review/design/test 的强制独立复核兜。
//
// 设计取舍（刻意不做的事）：
// - **不做模糊相似度**（n-gram 覆盖率 / token 比例 / LCS 长度比）：历史 873 条委托行的实测
//   （tmp/probe19–24）显示这类判据在中文短句上要么放过几乎全部误配，要么误杀大量合规短句，
//   单独使用只提供「跑过了」的错觉。逐字锚点是唯一可对质的证据形态。
// - **不做跨文档反查**（「残余命中他件即判误配」）：同名家族外的命中无法区分「用户顺口提了邻件」
//   与「真的记串了」，误报代价高于收益。
// - **不回溯历史行**：本校验只在写入时把关；存量 quote 一字不改（check-loop 不据此追责）。
//
// 家族范围：同名 intent/spec/plan/incident 整族，且**跨 workflow/archive/** 解析——归档不是失效
// （spec 生命周期口径 2026-10-16），实测 208 条「目标文档不存在」的委托行里 205 条只是被归档改名。

import fs from 'node:fs';
import path from 'node:path';

// 最长逐字锚点下限（规范化后字符数）。取 8：中文里 8 字连续逐字相同，偶然重合概率可忽略，
// 同时容得下「确认第三点扣减口径」这类短指涉。
export const GROUND_ANCHOR_MIN = 8;

// 残余容忍（剥通用词后仍剩下的字符数上限）。只为吸收「即 / 就 / 的」这类残留语气字，
// 不作为放宽闸口——真正的门槛是「残余必须能在文档里找到落点」。
export const RESIDUAL_TOLERANCE = 2;

// 委托引文长度上限（字符数）：只容纳对话里的用户原话，给「原话后拼接文档正文」的绕过形态设硬顶。
export const MAX_DELEGATED_QUOTE = 500;


// 通用放行 / 工序 / 收尾词表：这些词在仓库任何一份 workflow 文档里都可能出现，不构成指涉。
// 按**最长优先**匹配剥除（「提交并关单」先于「提交」「关单」）。
export const RELEASE_LEXICON = [
  // 放行本身
  '可以可以', '可以', '好', '行', '没问题', '没意见', '同意', '通过', '放行', '准了',
  '可', '好的', '行吧', '就', '即', '那就', '那么', '这', '那', '这么', '你要',
  '确认', '已确认', '确定', '批准', '认可', '继续', '接着', '往下', '开干', '干活', '动手',
  '进入', '动工', '开工', '开始',
  // 提交 / 收尾 / 分支 / 合入
  '提交并关单', '提交并', '提交', '推送', '合入', '合并', '收尾', '关单', '落态', '记账', '记一笔',
  '上推', '推上去', '分支', '主干', '远程', '到',
  '不要推送', '不推送', '不用推送', '不用合并', '不要合并', '不合并', '不必合并',
  '不要提交', '不用提交', '不必',
  // 验证 / 工序
  '测试', '自测', '实测', '复测', '全量', '门禁', '门', '静态', '验证', '校验', '检查',
  '验收', '证据', '对照', '回归', '冒烟', '绿', '红',
  '由我自己测试', '由我测试', '我自己测', '自己测', '我来测', '我测', '由我',
  '去除', '去掉', '移除', '删掉', '删',
  // 指代文档 / 工作物
  '文档', '文件', '代码', '改动', '变更', '修改', '问题', '需求', '方案', '页面', '功能',
  '事项', '任务', '内容', '清单', '记录', '台账', '结论', '笔记', '小节', '章节',
  '阶段', '流程', '确认后', '放行后', '同源同批',
  // 文档类型名（用户说「plan 确认」时不构成对具体某一份的指涉）
  'plan', 'spec', 'intent', 'incident', 'design', 'build', 'review', 'test', 'deploy',
  // 时间 / 顺序 / 数量
  '现在', '马上', '立即', '直接', '顺便', '一起', '然后', '之后', '先', '再', '按', '照',
  '第一', '第二', '第三', '第四', '点', '步', '共', '全部', '所有', '都', '也', '并',
  '一份', '两份', '三份', '两件', '三处', '两处', '一次', '两次',
  '完毕', '完成', '做完', '改完', '修完', '补充', '补齐', '落地', '处理', '修', '补', '改',
  '走', '跑', '执行', '照做', '照此', '依旧', '按此',
  // 结构助词 / 语气
  '的话', '了', '吧', '呀', '啊', '嗯', '对', '是', '要', '想', '请', '帮我', '帮忙',
  '们', '我们', '你', '我', '他', '其',
];

// normalizeQuote(s)：小写 + 去空白 + 去中英标点/引号/括号（保留字母数字汉字）。
// 不做同义/繁简/拼音归一——归一越狠，锚点越容易被「看起来像」骗过。
export function normalizeQuote(s) {
  return String(s ?? '')
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[!-/:-@[-`{-~\u2000-\u206f\u3001-\u303f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65]/g, '');
}

// approvalIntent(quote)：R10-1b 加固（BACKLOG #81）——进入 approved 的委托引文必须表达
// 「对这份计划的批准」，不能是计划生成前的工作请求。这里只做词面可证伪的窄集判别：
//   · 明确批准词（批准/同意/认可/放行/确认）、就按/按这份计划、开始/开工、英文 approve/go ahead/ok；
//   · 否定式（不批准/未确认）直接判无批准意图。
// 不做语义猜测：引文是否有权授权仍靠 review 与独立复核；本函数只把「显然不是批准」挡在门外。
const APPROVAL_PATTERNS = [
  /批准|同意|认可|放行|确认/,
  /就\s*按|照\s*(这|该|此)/,
  /按\s*(这份|这个|该份|此)(计划|方案|文档|改动|版本|意图|spec|plan)/i,
  /按\s*(这|该|此)(个|份)?\s*(执行|做|来|办|推进|关单)/,
  /可以\s*(开始|做|干|执行|开工)/,
  /^\s*(通过|可以|行|好|好的|没问题)[。！!.\s]*$/,
  /(开始|开工|动手)\s*(吧|了)?\s*$/,
  /\b(approve[sd]?|agreed?|confirm(s|ed)?|proceed|go\s+ahead|lgtm|sounds\s+good)\b/i,
  /^\s*(ok|okay|yes)[.!。！\s]*$/i,
];
const DENY_PATTERNS = [
  /不(批准|同意|认可|放行|确认)/,
  /未(批准|同意|认可|确认)/,
  /(别|不要|勿)(批准|同意|确认)/,
];

/** 返回命中的批准词（字符串）或 null；quote 为空 / 否定式 → null。 */
export function approvalIntent(quote) {
  const raw = String(quote ?? '').trim();
  if (!raw) return null;
  if (DENY_PATTERNS.some((re) => re.test(raw))) return null;
  for (const re of APPROVAL_PATTERNS) {
    const m = raw.match(re);
    if (m) return m[0].trim();
  }
  return null;
}

// longestCommonAnchor(a, b)：最长公共**连续**子串长度（规范化入参，O(n*m) 时间 / O(min) 空间）。
// 引文短（<200 字）、文档 ~40KB，单次确认一份文档，成本可忽略；取滚动一维 DP 避免二维分配。
export function longestCommonAnchor(a, b) {
  const s = String(a ?? '');
  const t = String(b ?? '');
  if (!s || !t) return 0;
  const n = s.length;
  let prev = new Uint32Array(n + 1);
  let cur = new Uint32Array(n + 1);
  let best = 0;
  for (let j = 1; j <= t.length; j++) {
    const tc = t.charCodeAt(j - 1);
    for (let i = 1; i <= n; i++) {
      if (s.charCodeAt(i - 1) === tc) {
        const v = prev[i - 1] + 1;
        cur[i] = v;
        if (v > best) best = v;
      } else {
        cur[i] = 0;
      }
    }
    const tmp = prev; prev = cur; cur = tmp;
    cur.fill(0);
  }
  return best;
}

// hasAnchorAtLeast(q, hay, k)：q 的任一 k-gram 是否出现在 hay 里（等价于「最长逐字锚点 ≥ k」，
// 但用原生 indexOf 判存在、不建二维表）。等价性：长度 ≥k 的公共连续片段必含一个 q 的 k-gram。
export function hasAnchorAtLeast(q, hay, k) {
  if (k <= 0 || !q || !hay) return false;
  for (let i = 0; i + k <= q.length; i++) {
    if (hay.includes(q.slice(i, i + k))) return true;
  }
  return false;
}

// stripRelease(q)：按最长优先把 RELEASE_LEXICON 从规范化引文里剥掉，返回残余（已归一）。
export function stripRelease(normalized) {
  const sorted = [...RELEASE_LEXICON].sort((x, y) => y.length - x.length);
  let out = String(normalized ?? '');
  for (const w of sorted) {
    if (!w) continue;
    const nw = normalizeQuote(w);
    if (nw) out = out.split(nw).join('');
  }
  // 剥完剩下的编号（「第 1 点」/「方案 2」/「①-③」）不构成指涉
  return out.replace(/[0-9]+/g, '').replace(/[\u2460-\u2473\u2474-\u2487]/g, '');
}

// groundQuote({quote, docText, familyTexts})：接地裁决（纯函数，无 IO）。
// 返回 { ok, reason: 'empty'|'verbatim'|'anchor'|'generic'|'ungrounded', anchor, residual }。
// reason 供调用方给出可执行的拒绝提示（不只是一个 false）。
export function groundQuote({ quote, docText, familyTexts = [] } = {}) {
  const q = normalizeQuote(quote);
  if (!q) return { ok: false, reason: 'empty', anchor: 0, residual: '' };

  const haystacks = [normalizeQuote(docText), ...familyTexts.map((t) => normalizeQuote(t))]
    .filter(Boolean);

  // ① 逐字命中
  for (const hay of haystacks) {
    if (hay.includes(q)) return { ok: true, reason: 'verbatim', anchor: q.length, residual: '' };
  }

  // ② 最长逐字锚点（先判存在，命中即止；未命中才在失败路径精确算长度供诊断）
  if (haystacks.some((hay) => hasAnchorAtLeast(q, hay, GROUND_ANCHOR_MIN))) {
    return { ok: true, reason: 'anchor', anchor: GROUND_ANCHOR_MIN, residual: '' };
  }
  let anchor = 0;
  for (const hay of haystacks) {
    const len = longestCommonAnchor(q, hay);
    if (len > anchor) anchor = len;
  }

  // ③ 纯放行语
  const residual = stripRelease(q);
  if (residual.length <= RESIDUAL_TOLERANCE) {
    return { ok: true, reason: 'generic', anchor, residual };
  }

  return { ok: false, reason: 'ungrounded', anchor, residual };
}

// findReusedDelegatedQuote(rows, {quote, doc, excludeBatch, batchDocs})：跨文档引用复用检测
// （BACKLOG 48，纯函数；batchDocs = 本次调用的全部文档，R10-1 起用于撤销感知的同批重来）。
// 判据：既有 chat-delegated 行的 quote 与本次引文归一后**相同或互相包含**（同句，不做模糊相似度），
// 包含判定中被包含的一方须 ≥ GROUND_ANCHOR_MIN（8 字），否则「可以」这类短片段会命中一切；
// 且该引文**不是纯放行语**（与 groundQuote ③ 同源：stripRelease 后残余 > RESIDUAL_TOLERANCE——
// 本次引文与既有行同一把关），
// 且不属于本次调用同一 batch（--batch 一次代录多份共用一句话的既有通道）。
// 基名（同基名 = 同一份文档：归档移位 / 两跳 / --reconfirm 的既有放行口径）的判定顺序：
//   ① 本次文档自身已有同句行 → 视为同一份文档的后续跳，放行（即使其他基名文档也用过这句，
//      如 --batch 首跳多份共用同一句话）；
//   ② 本次文档自身没有同句行、其他基名文档有 → 判为换文档复用，返回该既有行（调用方据此点名文档与时间）。
// BACKLOG 61（2026-12-05）：盲评里「原话 + 拼接正文」使整句不再相等而绕过本门，故把判定从「相等」
// 放宽为「相同或互相包含」。已知局限：两次调用各拼**不同**的短尾巴（都 ≥8 字、彼此不包含）且总长
// 都不超过 MAX_DELEGATED_QUOTE 时，本判定拦不住——长度上限只压缩拼接空间，不做相似度。
// 未命中返回 null。
// R10-1（revert-aware retro-batch）：被 revert 注记作废的批准行不再算「这句原话已用于该文档」，
// 但只在**该文档属于本次调用**时生效——撤销后把同一句原话连同原文档一起重新确认（同批重来）
// 是合法路径；借撤销把原话扩用到无关文档，以及不撤销就换文档复用，仍被拦。
export function findReusedDelegatedQuote(rows, { quote, doc, excludeBatch = null, batchDocs = null } = {}) {
  const q = normalizeQuote(quote);
  if (!q) return null;
  if (stripRelease(q).length <= RESIDUAL_TOLERANCE) return null; // 纯放行语不指涉具体文档
  const base = path.basename(String(doc ?? '').replace(/\\/g, '/'), '.md');
  if (!base) return null;
  const rowBase = (row) => path.basename(String(row.doc ?? '').replace(/\\/g, '/'), '.md');
  const batchBases = new Set((Array.isArray(batchDocs) ? batchDocs : [])
    .map((d) => path.basename(String(d ?? '').replace(/\\/g, '/'), '.md')).filter(Boolean));
  const revertedAfter = (row) => {
    if (typeof row.ts !== 'string') return false;
    const t0 = Date.parse(row.ts);
    return (Array.isArray(rows) ? rows : []).some((r) => {
      if (!r || r === row || String(r.doc ?? '') !== String(row.doc ?? '')) return false;
      if (typeof r.stage !== 'string' || !r.stage.startsWith('revert-') || typeof r.ts !== 'string') return false;
      const t1 = Date.parse(r.ts);
      return Number.isFinite(t0) && Number.isFinite(t1) ? t1 > t0 : r.ts > row.ts;
    });
  };
  const sameQuote = (Array.isArray(rows) ? rows : []).filter((row) => {
    if (!row || row.source !== 'chat-delegated' || typeof row.quote !== 'string') return false;
    if (excludeBatch != null && row.batch === excludeBatch) return false;
    if (batchBases.has(rowBase(row)) && revertedAfter(row)) return false; // 撤销作废且本次随原文档重来
    const e = normalizeQuote(row.quote);
    if (!e) return false;
    // 既有行同样须非纯放行语：此前由「相等」隐含（纯放行语不会构成实义复用），加入包含判定后须显式判。
    if (stripRelease(e).length <= RESIDUAL_TOLERANCE) return false;
    return e === q
      || (q.includes(e) && e.length >= GROUND_ANCHOR_MIN)
      || (e.includes(q) && q.length >= GROUND_ANCHOR_MIN);
  });
  if (sameQuote.some((row) => rowBase(row) === base)) return null;
  return sameQuote.find((row) => rowBase(row) !== base) ?? null;
}

// resolveDocText(root, doc)：目标文档正文；活跃路径缺失时回落到同名归档件。
// 返回 { text, archived } 或 null。归档回落是关键：208 条「目标文档不存在」的委托行里
// 205 条只是被 archive-on-close 归档改名，按「缺档」处理会误杀合规历史。
export function resolveDocText(root, doc) {
  const relDoc = String(doc || '').replace(/\\/g, '/');
  try {
    return { text: fs.readFileSync(path.join(root, relDoc), 'utf8'), archived: false };
  } catch {
    const base = path.basename(relDoc, '.md');
    if (!base) return null;
    const archiveRoot = path.join(root, 'workflow', 'archive');
    let batches = [];
    try { batches = fs.readdirSync(archiveRoot, { withFileTypes: true }); } catch { return null; }
    for (const b of batches.filter((x) => x.isDirectory())) {
      for (const t of ['intents', 'specs', 'plans', 'incidents']) {
        try {
          const p = path.join(archiveRoot, b.name, t, `${base}.md`);
          return { text: fs.readFileSync(p, 'utf8'), archived: true };
        } catch { /* 继续找 */ }
      }
    }
    return null;
  }
}

// resolveFamilyTexts(root, doc)：读同名家族正文（四类型 + 全归档批次），排除目标文档自身。
// 只读、缺失容忍。家族=同一主题的 intent/spec/plan/incident，引文指向族内任一都是「同一件事」。
export function resolveFamilyTexts(root, doc) {
  const base = path.basename(String(doc || ''), '.md');
  if (!base) return [];
  const relDoc = String(doc || '').replace(/\\/g, '/');
  const out = [];
  const seen = new Set();

  const push = (abs) => {
    const rel = path.relative(root, abs).replace(/\\/g, '/');
    if (rel === relDoc || seen.has(rel)) return;
    seen.add(rel);
    try { out.push(fs.readFileSync(abs, 'utf8')); } catch { /* 缺失容忍 */ }
  };

  for (const t of ['intents', 'specs', 'plans', 'incidents']) {
    push(path.join(root, 'workflow', t, `${base}.md`));
  }
  const archiveRoot = path.join(root, 'workflow', 'archive');
  let batches = [];
  try { batches = fs.readdirSync(archiveRoot, { withFileTypes: true }); } catch { return out; }
  for (const b of batches.filter((x) => x.isDirectory())) {
    for (const t of ['intents', 'specs', 'plans', 'incidents']) {
      push(path.join(archiveRoot, b.name, t, `${base}.md`));
    }
  }
  return out;
}
