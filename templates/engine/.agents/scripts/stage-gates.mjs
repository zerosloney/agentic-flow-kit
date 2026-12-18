// stage-gates.mjs — 逐阶段前置判定的单源（fill-spec / fill-plan / confirm-doc 共享；stage-gate-machine）
// 口径（与 check-loop 检查 19 内联实现互引——改一处须跟另一处）：
//   入口「已确认」= 文件存在且 frontmatter 状态 ∈ {approved, done}，且【机器事实源】满足其一：
//     ① confirmations.jsonl 台账存在该 doc 的 stage ∈ {approved, done} 行（经 confirm-doc 才产生，防手改状态冒充）；
//     ② 存量口径：文档日期早于 policy.confirmDocsEffective，或行首含「流程: legacy」。
//   incident 入口 = 文件存在 + 「时间线」小节内、行首列表条目含「用户确认」（原 maintain.md §3 约定；
//     2026-09-30 复核 P2-1 收窄为小节内行首条目；第三轮复核 P1-1 起接受日期前缀形态，与模板样例一致）；
//     状态 ∈ {open, fixed, closed}（spec/plan 须先于 fixed 起草，故 open 即为有效态）。
//   入口「级别」须 ∈ L1-L3；缺失即拒（fail-closed）——**但存量形态短路**（`流程: legacy` 或 日期早于
//     确认门生效日）：跳过级别校验与 spec 档（2026-09-30 增量复核 N1——存量最可能缺级别，硬拒会锁死
//     spec 起草与确认）。
//   注意：**存量形态信号本身即等于「入口已确认」**（judgeDoc：`台账行 || 存量口径`，与检查 15 / 检查 1 /
//     配对门的既有口径一致——早于确认门生效日的自报日期即存量豁免，不要求另有台账行）；此处「短路」
//     只额外豁免**级别前置与 spec 档**，不是对台账要求的二次豁免（P2-1：原注释把二者写反，已订正）。
//   plan 门追加：入口级别（取入口 frontmatter 级别，不取工具 --level）为 L2/L3 时，同名 spec 须已确认（同口径）。
//   探索泳道豁免（hybrid-governance-explore-hardening）：同名 intent 仍为 draft 且风险泳道为
//     L1 →「先起草后确认」是协作道
//     语义（check-loop 检查 19 同款豁免口径），放行 spec/plan 起草与确认；L2/L3 防御道维持入口确认前置。
//     incident 入口不豁免（过目留痕本就轻量）。（原「收口由加固门兜底」随 2026-10-10 收敛系列 2 退役。）
//   L1 plan 即入口（2026-10-10）：kind=plan 且无同名 intent/incident 时，级别为 L1（已有文件读 frontmatter，
//     尚未落盘则读 opts.level）即放行。L2/L3 与 spec 仍要求先有入口。
// 信任边界声明（沿 audit-gate-hardening 口径）：本地可写台账 / 手改状态仍可伪造——本模块只把
//   「顺手绕过」抬到「主动伪造」，不宣称通道关闭；事后对质靠 git 历史与台账。
// 设计先例：fill-* 已 import 同目录 workflow-enums.mjs；check-loop 检查 19 内联同口径（门禁脚本自包含、防兄弟依赖）。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { loadKitPolicy } from './policy.mjs';
import { externalReviewId } from './touch-set.mjs';

export const ENTRY_STATUSES = ['approved', 'done'];
export const INCIDENT_STATUSES = ['open', 'fixed', 'closed'];

// BATCH_HINT：L1 批量确认提示的单源（BACKLOG #56 / #65）。原先只落在 fill-plan 的生成与起草门
// 拒绝两条路径；confirm-doc 入口门拒绝同样需要（BACKLOG #65），挪到本模块避免两处文案漂移。
export const BATCH_HINT = 'ℹ️  确认提示：这句用户原话若同时覆盖多份 L1 文档，应在首次确认时就用 --batch 一次代录——逐份确认后，同一句原话不能再用于其他文档。';

// commitmentFingerprint：承诺面指纹（approved 档内容绑定的单源；2026-10-27 approved-content-binding）
// 语义：用户在 approved 那一刻点头的是「承诺面」——判据文本、红线、目标、改动方案、约束与风险；
// 关单期的合法动作（勾验收 + 证据回填、确认结果/确认时间回填、复核行改锚）不改承诺面，故归一掉。
// 归一规则（逐条对应真实关单动作，边界如实声明）：
//   ① 剔「确认指纹:」行（指纹自指，与 computeFingerprint 同口径）
//   ①' 剔 frontmatter「状态:」行（状态机自有字段——draft→approved→done 是合法推进，不是承诺变更；
//      不剔会把每次状态推进误判为承诺改写）
//   ② 剔 frontmatter「确认结果:」「确认时间:」（L3 spec 关单前置回填）
//   ③ 剔复核行（行首「- 复核:」「- 独立复核:」/ 英文「- Review:」「- Independent review:」「- Review conclusion:」或含「复核上下文：」/「Review context:」）——复核锚改写属关单前置动作
//   ③b 剔确认记录行（行首「- 确认结果:」「- 确认时间:」「- 确认门记录:」及英文对应行）——确认记录非承诺（frontmatter 同名键见②）
//   ④ 勾选态归一：`- [x]`/`- [X]`/`1. [x]` → `[ ]`（勾验收是关单动作，不是承诺变更）
//   ⑤ 剔证据尾注：`（证据：…）`/`(证据:…)`/`(Evidence: ...)` 整段，及行内/独立子行「证据：」/「**证据**：」/「Evidence:」至行尾（剥除后仅剩列表前缀的独立证据子行整行剔除）
//   ⑤' 表格证据列置空：表头含「证据」/「Evidence」或精确等于「状态」/「Status」的列，数据行单元格内容置空（保留全部分隔符与列数；表头与
//      分隔行原样保留——列的存在与命名属承诺面）——spec 验收判据表把证据写在独立列、单元格内无
//      「证据：」token，仅回填证据列曾被判承诺改写（issue #67，2026-11-17）；行内形态（⑤）不动
//   ⑥ 剔留痕尾注：行内/独立子行首个「留痕：」/「**留痕**：」/「Trace:」至行尾（任务项实现留痕回填属关单动作，与证据尾注同口径；
//      剥除后仅剩列表前缀的独立留痕子行整行剔除；papercut 2026-10-30「留痕行漂移」、BACKLOG #82）
// 诚实边界：承诺若被藏进证据括号或复核行，机器看不见——不宣称通道关闭（同本模块信任边界声明口径）。
// ⑤ 实现注（2026-10-29 根修 papercuts 2026-10-29 行「stage-gates 归一漏」）：剥段按括号配对深度——
//   证据段内嵌括号时旧正则 [^（）()]* 不匹配，回落「截断至证据：」留下悬空开括号 → 归一漂移 → 关单被误拒。
const EVIDENCE_RE = /(?:\*{1,2})?证据(?:\*{1,2})?\s*[：:]|(?:^|(?<=[\s（(—–\-，,、；;*|]))(?:\*{1,2})?evidence(?:\*{1,2})?\s*[：:]/i;
const TRACE_RE = /(?:\*{1,2})?留痕(?:\*{1,2})?\s*[：:]|(?:^|(?<=[\s（(—–\-，,、；;*|]))(?:\*{1,2})?(?:audit\s+)?trace(?:\*{1,2})?\s*[：:]/i;
const TRAILING_SEP_RE = /(?:[，,、；;：:]|\s+[-—–|])\s*$/;

const stripEvidenceSegment = (l) => {
  const idx = l.search(EVIDENCE_RE);
  if (idx < 0) return l;
  // 自「证据：」/「Evidence:」向前找紧邻开括号：先遇闭括号 = 证据不在括号组内（裸形态）→ 剥至行尾
  let open = -1;
  for (let i = idx - 1; i >= 0; i--) {
    const c = l[i];
    if (c === '）' || c === ')') break;
    if (c === '（' || c === '(') { open = i; break; }
  }
  if (open < 0) return l.slice(0, idx).replace(TRAILING_SEP_RE, ''); // 裸形态连带剥前导分隔符
  const dropPrecedingSpace = (rest) => (
    open > 0 && /\s/.test(l[open - 1]) && /^[.,;!?，。；！？）)]/.test(rest)
      ? l.slice(0, open - 1) + rest
      : l.slice(0, open) + rest
  );
  // 深度配对剥整组（全/半角同 family 计数；未配对至行尾 → 剥开括号起至行尾，不留悬空）
  let depth = 0;
  for (let i = open; i < l.length; i++) {
    const c = l[i];
    if (c === '（' || c === '(') depth++;
    else if (c === '）' || c === ')') {
      depth--;
      if (depth === 0) return dropPrecedingSpace(l.slice(i + 1));
    }
  }
  return l.slice(0, open);
};

// ⑤' 实现注（issue #67 根修，单源在此一处、confirm-doc / check-loop 全链路生效）：表格块 = 连续以
//   `|` 起始（容行首空白）的行，块首行为表头、次行为 `---` 分隔行；按 `|` 分割计列（单元格 trim 后
//   凡含「证据」即证据列，允许多列；trim 后恰好等于「状态」的列同口径——spec 模板验收判据表自带该列，
//   关单时「未覆盖→已覆盖」不改变承诺面。状态列用精确相等而非包含，避免误剥「状态码」这类承载承诺
//   内容的列）。仅数据行把上述列单元格内容置空且保留全部分隔符与列数——
//   列结构变化（增删列、数据行列数漂移）仍被指纹捕捉；表头 / 分隔行原样保留。表格行先做列置空，
//   行内规则（⑤/⑥）其后照常，两者可叠加、互不干扰（tests/stage-gates-headings.test.mjs 钉住）。
//   诚实边界（同 ⑤）：把承诺藏进证据列 / 状态列机器看不见——单元格是自由文本，本归一按列头信任，不做语义甄别。
const isTableLine = (l) => /^\s*\|/.test(l);
const isSepRow = (l) => {
  const cells = l.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map((c) => c.trim());
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
};
const stripEvidenceColumns = (lines) => {
  const out = lines.slice();
  for (let i = 0; i < out.length - 1; i++) {
    if (!isTableLine(out[i]) || !isSepRow(out[i + 1])) continue;
    const header = out[i].replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map((c) => c.trim());
    const normCols = header.map((c, idx) => (c.includes('证据') || c === '状态' || /\bevidence\b/i.test(c) || /^status$/i.test(c) ? idx : -1)).filter((idx) => idx >= 0);
    if (!normCols.length) continue;
    let j = i + 2;
    for (; j < out.length && isTableLine(out[j]); j++) {
      const cells = out[j].split('|'); // [首段空, 单元格…, 尾段]——只动单元格元素，管道符与列数原样保留
      for (const c of normCols) if (c + 1 < cells.length) cells[c + 1] = '';
      out[j] = cells.join('|');
    }
    i = j - 1; // 跳过本块数据行（数据行不会是下一块的表头，勿重复扫描）
  }
  return out;
};

export function commitmentFingerprint(text) {
  const lines = stripEvidenceColumns(Array.isArray(text) ? text : String(text).replace(/\r\n/g, '\n').split('\n'));
  const out = [];
  let inFm = false;
  for (let i = 0; i < lines.length; i++) {
    let l = lines[i];
    if (i === 0) {
      if (/^---\s*$/.test(l)) { inFm = true; out.push(l); continue; }
    }
    if (inFm) {
      if (/^---\s*$/.test(l)) { inFm = false; out.push(l); continue; }
      if (/^确认指纹:/.test(l)) continue;
      if (/^状态:/.test(l)) continue;
      if (/^(确认结果|确认时间):/.test(l)) continue;
    }
    if (/^\s*[-*]\s*(?:独立复核|复核|independent\s+review|review(?:\s+conclusion)?)\s*[：:]/i.test(l) || l.includes('复核上下文：') || /\breview\s+context\s*[：:]/i.test(l)) continue;
    if (/^\s*[-*]\s*(?:确认结果|确认时间|确认门记录|confirmation\s+result|confirmation\s+time|confirmation-gate\s+record)\s*[：:]/i.test(l)) continue;
    const beforeStrip = l;
    let prev;
    do { prev = l; l = stripEvidenceSegment(l); } while (l !== prev); // 一行多段证据循环剥净
    const lk = l.search(TRACE_RE);
    if (lk >= 0) l = l.slice(0, lk).replace(TRAILING_SEP_RE, '');
    if (l !== beforeStrip && (!l.trim() || /^\s*(?:[-*]|\d+[.)])\s*$/.test(l))) continue;
    l = l.replace(/^(\s*(?:[-*]|\d+[.)])\s*)\[[xX]\]/, '$1[ ]');
    l = l.replace(/\s+$/, '');
    if (!l.trim()) continue;
    out.push(l);
  }
  return createHash('sha256').update(out.join('\n'), 'utf8').digest('hex').slice(0, 16);
}

// readFm：frontmatter 区（首 --- 至闭合 ---）取单字段值；无 frontmatter / 无该键 → ''
export function readFm(abs, key) {
  let text;
  try { text = fs.readFileSync(abs, 'utf8'); } catch { return ''; }
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (!/^---\s*$/.test(lines[0] || '')) return '';
  for (let i = 1; i < lines.length; i++) {
    if (/^---\s*$/.test(lines[i])) break;
    const m = lines[i].match(new RegExp(`^${key}:\\s*(.*)$`));
    if (m) return m[1].trim();
  }
  return '';
}

function readBody(abs) {
  try { return fs.readFileSync(abs, 'utf8'); } catch { return ''; }
}

import { loadAllConfirmations } from './ledger-loader.mjs';

// readLedger：透明支持主台账与 .agents/confirmations.d/*.jsonl 分片台账
export function readLedger(root) {
  return loadAllConfirmations(root);
}

// judgeDoc：状态枚举 + 机器事实源判定（供入口 / spec 复用）
// legacy：存量形态信号（`流程: legacy` 标记 或 日期 < confirmDocsEffective）——所有调用方与门禁其余部分
// 同口径（配对门 / 检查 1 / 检查 15 / 检查 19）；2026-09-30 复核 N1：存量入口须先短路，不得被
// 「缺级别」fail-closed 硬拒（存量最可能缺级别，硬拒会锁死 spec 起草/确认，违反「存量零新增」契约）。
function judgeDoc(root, abs, rel, statuses) {
  const st = readFm(abs, '状态');
  if (!statuses.includes(st)) {
    return { ok: false, status: st, legacy: false, reason: `状态「${st || '缺失'}」不在 ${statuses.join(' / ')}` };
  }
  const policy = loadKitPolicy(root);
  const body = readBody(abs);
  const legacyByMarker = body.split(/\r?\n/).some((l) => /^流程: legacy/.test(l));
  const d = readFm(abs, '日期') || readFm(abs, '发现');
  const legacyByDate = /^\d{4}-\d{2}-\d{2}$/.test(d) && d < policy.confirmDocsEffective;
  const legacy = legacyByMarker || legacyByDate;
  const hasRow = readLedger(root).some((e) => e && e.doc === rel && (e.stage === 'approved' || e.stage === 'done'));
  if (hasRow || legacy) return { ok: true, status: st, legacy };
  return { ok: false, status: st, legacy: false, reason: `无确认台账行（门禁后的入口须经 confirm-doc，且台账无 ${rel} 的 approved / done 行）` };
}

// entryStorageLegacy：入口是否属「存量」形态（`流程: legacy` 标记 或 日期早于确认门生效日）——
// 与 judgeDoc 的存量信号同口径，供门在**级别校验**处短路（2026-09-30 增量复核 N1）。注意：本短路
// **只豁免 level 前置**（存量多为门禁前建档、无级别字段），**不豁免台账要求**——`judgeDoc` 的
// hasRow||legacy 仍照常判定（门禁后无台账行即拒，不因日期早于生效日而放行）。
export function entryStorageLegacy(root, abs) {
  const body = readBody(abs);
  if (body.split(/\r?\n/).some((l) => /^流程: legacy/.test(l))) return true;
  const d = readFm(abs, '日期') || readFm(abs, '发现');
  return /^\d{4}-\d{2}-\d{2}$/.test(d) && d < loadKitPolicy(root).confirmDocsEffective;
}

// incidentMarked：「## 时间线」小节内、行首列表条目形态的「用户确认」（维持口径；正文叙述句不算——
// 2026-09-30 复核 P2-1 实证：全仓唯一历史命中为叙述句，非过目留痕）。
// 行首可选日期前缀（`- 2026-09-30 用户确认：…`）与可选加粗（`- **用户确认**：…`）均接受——
// 与 _TEMPLATE.md 时间线样例形态保持一致（2026-09-30 第三轮复核 P1-1：样例若不可解析即误导）。
export function incidentMarked(body) {
  let inTimeline = false;
  for (const l of String(body).replace(/\r\n/g, '\n').split('\n')) {
    if (/^##\s/.test(l)) { inTimeline = /^##\s*(?:\d+[.、)]\s*)?时间线/.test(l); continue; } // 编号前缀容忍（issue #56）
    if (inTimeline && MARK_RE.test(l)) return true;
  }
  return false;
}

// MARK_RE：行首列表条目 + 可选日期前缀（YYYY-MM-DD 或 <日期> 占位）+ 可选加粗围栏（词前 / 词后均可）
// + 「用户确认」+ **须紧跟冒号或行尾**（词边界）。
// 形态矩阵（2026-09-30 四/五轮复核收敛，8 正例 / 5 负例由 fill-spec.test S19/S20 钉死）：
//   命中：`- 用户确认：…` / `- **用户确认**：…` / `- 2026-09-30 用户确认：…` / `- <日期> **用户确认**：…` / 行尾无冒号
//   拒绝：`- 2026-09-30 用户确认了方案` / `- 用户确认书已归档` / `- 用户确认。` / `- 待用户确认：…`
//   注：词前的 `\**` 与词后的 `\**` 必须都允许——只开一侧即产生结构性假阴性（第五轮复核 P1 实证：
//   加粗围栏形态被拒，与 _TEMPLATE.md 自述契约冲突）。
export const MARK_RE = /^\s*[-*]\s*(?:\d{4}-\d{2}-\d{2}|<日期>)?\s*\**用户确认\**(?=\s*[：:]|\s*$)/;

// entryConfirmed：同主题入口判定（intent 优先；否则 incidents）——返回 {ok, kind, rel, level, status, reason?}
export function entryConfirmed(root, base) {
  return entryConfirmedAt(root,
    `workflow/intents/${base}.md`,
    `workflow/incidents/${base}.md`,
    `未找到同名入口（workflow/intents 与 workflow/incidents 均无 ${base}.md）`);
}

// taskEntryConfirmed：pipeline 任务目录入口判定。tasks 路径的文件名固定为 intent.md / incident.md，
// 不能拿 fill-spec / fill-plan 的输出名（恒为 spec / plan）当入口名。
function taskEntryConfirmed(root, taskDir) {
  return entryConfirmedAt(root,
    `${taskDir}/intent.md`,
    `${taskDir}/incident.md`,
    `未找到任务目录入口（${taskDir} 下无 intent.md / incident.md）`);
}

function entryConfirmedAt(root, intentRel, incRel, missingReason) {
  const intentAbs = path.join(root, intentRel);
  if (fs.existsSync(intentAbs)) {
    const r = judgeDoc(root, intentAbs, intentRel, ENTRY_STATUSES);
    return { ...r, kind: 'intent', rel: intentRel, level: readFm(intentAbs, '级别'), date: readFm(intentAbs, '日期'), storageLegacy: entryStorageLegacy(root, intentAbs) };
  }
  const incAbs = path.join(root, incRel);
  if (fs.existsSync(incAbs)) {
    const st = readFm(incAbs, '状态');
    const level = readFm(incAbs, '级别');
    if (INCIDENT_STATUSES.includes(st) && incidentMarked(readBody(incAbs))) {
      return { ok: true, kind: 'incident', rel: incRel, level, status: st, legacy: false };
    }
    const why = !INCIDENT_STATUSES.includes(st) ? `状态「${st || '缺失'}」非法` : '「时间线」小节缺「用户确认」条目（maintain.md §3）';
    return { ok: false, kind: 'incident', rel: incRel, level, status: st, legacy: false, reason: `同名 incident 未过目确认——${why}` };
  }
  return { ok: false, kind: null, rel: null, level: '', status: '', reason: missingReason };
}

// specConfirmed：plan 门的 L2/L3 追加要求
export function specConfirmed(root, base, rel = null) {
  return specConfirmedAt(root, rel || `workflow/specs/${base}.md`);
}

function specConfirmedAt(root, rel) {
  const abs = path.join(root, rel);
  if (!fs.existsSync(abs)) return { ok: false, reason: `缺同名 spec（${rel}）` };
  return judgeDoc(root, abs, rel, ENTRY_STATUSES);
}

// ---- 关单完成度门（closeout-completeness 2026-10-24）----
// 背景（复核 P1）：两个承诺此前只有 closeout skill §0 的流程内自核——L2/L3 intent →done 既不要求
// 同名 plan 已确认（s01 仅 WARN），也不要求独立复核行（s01 只对 L3 spec WARN）。agent 跳过自核即可
// 合规关单。本组把判据前移到 confirm-doc 的 →done 动作时刻（与 L2/L3 spec 关单门同一执法位置），
// 判据与 closeout skill §0 同口径，不新增第二套语义。
function archiveCandidates(root, kind, base) {
  const out = [];
  const ar = path.join(root, 'workflow', 'archive');
  if (!fs.existsSync(ar)) return out;
  for (const month of fs.readdirSync(ar)) {
    const p = path.join(ar, month, kind, `${base}.md`);
    if (fs.existsSync(p)) out.push(p);
  }
  return out;
}

// planConfirmedFor：L2/L3 intent 关单门——同名 plan 须存在且已确认（approved/done）。
// 归档感知（关单即归档是既有语义）；台账匹配仍用原路径（归档不改台账 doc 字段）。
// 边界（2026-10-24 复核 m2）：plan 被合法置 superseded/cancelled 时本门恒拒——该 intent 的 →done
// 通道随之关闭（superseded 不可逆）。正确处置是**intent 同步 superseded**，不是放宽本门；勿在
// 此处加 superseded 放行（否则「plan 已废弃但 intent 照样关单」成为逃逸路径）。
export function planConfirmedFor(root, base, rel = null) {
  const useRel = rel || `workflow/plans/${base}.md`;
  const abs = path.join(root, useRel);
  const target = fs.existsSync(abs) ? abs : (rel ? null : archiveCandidates(root, 'plans', base)[0]);
  if (!target) return { ok: false, reason: `缺同名 plan（${useRel}，活跃与归档均未命中）` };
  return judgeDoc(root, target, useRel, ENTRY_STATUSES);
}

// reviewLineFor：L2/L3 关单门——intent 或同名 spec 正文须有独立复核落盘行，且含可证伪基底。
// 判据与 check-loop s01（`^- 独立复核：`）及 closeout §0.3（行内含「复核上下文：」）单源。
const REVIEW_LINE_RE = /^- 独立复核：/;
export function reviewLineFor(root, base, rels = null) {
  const found = [];
  const targets = rels || [['intents', `workflow/intents/${base}.md`], ['specs', `workflow/specs/${base}.md`]];
  for (const [kind, rel] of targets) {
    const abs = path.join(root, rel);
    const paths = fs.existsSync(abs) ? [abs] : (kind ? archiveCandidates(root, kind, base) : []);
    for (const p of paths) {
      // 逐行全取（2026-10-24 复核 m1）：原 find() 只取每个文件**首个**「- 独立复核：」行——
      // 首行无「复核上下文：」而后续行有时会误拒（实证 specs/2026-10-18-po-concurrent-overorder-lost-update.md:202/:204）
      const lines = readBody(p).replace(/\r\n/g, '\n').split('\n').filter((l) => REVIEW_LINE_RE.test(l));
      for (const l of lines) found.push(l.trim());
    }
  }
  if (!found.length) return { ok: false, reason: '写 - 独立复核：<结论> 复核上下文：<外部会话或子代理 id>。' };
  const line = found.find((l) => externalReviewId(l));
  if (!line) return { ok: false, reason: '写复核上下文：<外部会话或子代理 id>。禁止占位符。' };
  return { ok: true, line };
}

// laneOfDoc：泳道单源取法（2026-10-10 收敛系列 2 起**级别单字段协议**——原 risk_level 双字段协议
//   随 5% 使用率退役，见 .agents/config/mechanism-registry.md；存量 risk_level 字段宽容不校验）：
//   级别非法/缺失 → suspect（fail-closed 就严）；L1 → low，L2/L3 → high。
// suspect 消费规则：红线类检查按 low 执行（拦红线）；豁免类门（起草豁免/--batch/--auto/逐阶段深度）
// 按 high 执行（不豁免）。
export function laneOfDoc(level) {
  if (!/^L[0-3]$/.test(level || '')) return 'suspect';
  return (level === 'L0' || level === 'L1') ? 'low' : 'high';
}

// ---- 歧义清单门（clarify-ledger 2026-10-22）----
// 设计取向：**入口靠闭集扫描，出口靠机器判据**。2026-10-16 的「模糊点纪律」只有出口（approved 前
// [NEEDS CLARIFICATION] 清零）——判据为空、无入口方法，等于把「发现自己的模糊」交给模型自我觉察，
// 而这是模型最不擅长的能力。此处补三件事：
//   ① 入口：固定 6 维（CLARIFY_DIMS）强制扫描，缺任一维即「未扫描」，杜绝选择性失明；
//   ② 判据：状态闭集（已定/待澄清）+ 待澄清归零 + 依据非空，全部机器可判，不依赖 agent 自述；
//   ③ 反逃避：可实验项必须在起草期用实验关闭（stages.md Design §2 工序承载），只允许「任何实验都定不了」的
//      遗留为待澄清——本门只验形态，分型纪律由工序约束（不可机器判的部分不装成机器判）。
// 信任边界（同全模块口径）：把「漏想」抬到「显式写已定 + 编依据」的主动伪造，事后靠 git 历史对质。
export const CLARIFY_DIMS = ['状态与边界', '数据口径', '失败路径', '契约对称', '存量数据', '验收可测性'];
export const CLARIFY_STATUSES = ['已定', '待澄清'];

// parseClarifyTable：从 spec 正文解析「## 歧义清单」表（行首管道表；跳过表头与分隔行）
export function parseClarifyTable(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^##\s*(?:\d+[.、)]\s*)?歧义清单\s*$/.test(lines[i].trim())) { start = i; break; } // 编号前缀容忍（issue #56）
  }
  if (start < 0) return { found: false, rows: [] };
  const rows = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i])) break;
    if (!/^\s*\|/.test(lines[i])) continue;
    const cells = lines[i].replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map((c) => c.trim());
    if (cells.length < 4) continue;
    if (/^:?-{2,}:?$/.test(cells[0]) || cells[0] === '维度') continue; // 分隔行 / 表头
    rows.push({ dim: cells[0], concl: cells[1] || '', basis: cells[2] || '', status: cells[3] || '', line: i + 1 });
  }
  return { found: true, rows };
}

// clarifyGate：spec 确认门前置（confirmGateFor 调用）。
// applied=false 的三种情形一律放行且零噪声：政策无 clarifySince（v1–v12）/ 文档缺「日期」不可判定 / 锚前存量。
export function clarifyGate(root, docRel) {
  let pol = null;
  try { pol = loadKitPolicy(root); } catch { return { applied: false }; }
  const since = pol && pol.clarifySince;
  if (!since) return { applied: false };
  const abs = path.join(root, ...docRel.split('/'));
  const date = readFm(abs, '日期');
  if (!date) return { applied: false };
  if (date < since) return { applied: false };
  const { found, rows } = parseClarifyTable(readBody(abs));
  const hint = `补「## 歧义清单」表：6 维（${CLARIFY_DIMS.join(' / ')}）逐维一行，列序 维度 | 结论 | 依据 或 问题 | 状态；`
    + '可实验的先用实验关闭并写依据，只有「任何实验都定不了」的才留「待澄清」并当场问用户';
  if (!found) {
    return { applied: true, ok: false, reason: 'spec 缺「## 歧义清单」节（口径见 workflow/specs/_TEMPLATE.md）', hint };
  }
  const dims = new Set(rows.map((r) => r.dim));
  const missing = CLARIFY_DIMS.filter((d) => !dims.has(d));
  if (missing.length) {
    return { applied: true, ok: false, reason: `歧义清单缺维度：${missing.join('、')}（缺维 = 未扫描，不是「无歧义」）`, hint };
  }
  // 规模上界（2026-10-22，参照 spec-kit 对 [NEEDS CLARIFICATION] 的条数封顶）：清单是**收敛工具，不是工作台**。
  // 同一维超过 2 行 = 该维根本没想清（或把探索过程直接倒进表里），继续确认只会把不确定转嫁给读者。
  // 上界同时约束「向用户提问的量」——单轮问询的 5 问上限在 stages.md Design §2.7 的工序里承载（机器看不到问询轮次）。
  const perDim = new Map();
  for (const r of rows) perDim.set(r.dim, (perDim.get(r.dim) || 0) + 1);
  const overDim = [...perDim.entries()].filter(([, n]) => n > 2);
  if (overDim.length) {
    return {
      applied: true, ok: false,
      reason: `歧义清单某维超过 2 行（${overDim.map(([d, n]) => `${d}×${n}`).join('、')}）——该维没想清，先做实验关闭或把需求拆小`,
      hint,
    };
  }
  const MAX_ROWS = CLARIFY_DIMS.length * 2;
  if (rows.length > MAX_ROWS) {
    return { applied: true, ok: false, reason: `歧义清单共 ${rows.length} 行，超上限 ${MAX_ROWS}（6 维 × 2）——清单已变工作台`, hint };
  }
  const badStatus = rows.filter((r) => !CLARIFY_STATUSES.includes(r.status));
  if (badStatus.length) {
    return { applied: true, ok: false, reason: `歧义清单状态列非法：第 ${badStatus.map((r) => r.line).join('、')} 行（仅允许 ${CLARIFY_STATUSES.join(' / ')}）`, hint };
  }
  const noBasis = rows.filter((r) => !r.basis || r.basis.length < 4);
  if (noBasis.length) {
    return { applied: true, ok: false, reason: `歧义清单缺依据：第 ${noBasis.map((r) => r.line).join('、')} 行（「已定」必须写凭什么定，否则等于没想过）`, hint };
  }
  const pending = rows.filter((r) => r.status === '待澄清');
  if (pending.length) {
    return {
      applied: true, ok: false,
      reason: `尚有 ${pending.length} 条待澄清未关闭：${pending.map((r) => r.dim).join('、')}`,
      hint: '先在对话里问用户拿判定，拿到后把该行状态改「已定」并写依据，再走确认门',
    };
  }
  return { applied: true, ok: true };
}

// ---- 前提质询门（premise-interrogation 2026-10-29）----
// 与 clarifyGate 互补：歧义清单拦「列出的维度没想清」，本门拦「自信的错误解读」。根因实证
// 2026-10-23 一次 L3 事件（user 发现）：spec 把「代用后显示成谁」的展示
// 诉求写成存储身份改写——20 个测试按错误前提固化期望、独立复核只核实现自洽不质疑前提、静态门不读语义，
// 三层吃同一前提同时失守。前提不是歧义（有清单可扫），是未被反问的立论；唯一可拦点在它进事实源（approved）之前。
export function parsePremiseTable(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^##\s*(?:\d+[.、)]\s*)?前提质询\s*$/.test(lines[i].trim())) { start = i; break; } // 编号前缀容忍（issue #56）
  }
  if (start < 0) return { found: false, rows: [] };
  const rows = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i])) break;
    if (!/^\s*\|/.test(lines[i])) continue;
    const cells = lines[i].replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map((c) => c.trim());
    if (cells.length < 3) continue;
    if (/^:?-{2,}:?$/.test(cells[0]) || cells[0] === '前提') continue; // 分隔行 / 表头
    rows.push({ premise: cells[0], challenge: cells[1] || '', concl: cells[2] || '', line: i + 1 });
  }
  return { found: true, rows };
}

// premiseGate：spec 确认门前置（confirmGateFor 调用）。
// applied=false 的情形同 clarifyGate：政策无 premiseSince（v1–v14）/ 文档缺「日期」不可判定 / 锚前存量。
export function premiseGate(root, docRel) {
  let pol = null;
  try { pol = loadKitPolicy(root); } catch { return { applied: false }; }
  const since = pol && pol.premiseSince;
  if (!since) return { applied: false };
  const abs = path.join(root, ...docRel.split('/'));
  const date = readFm(abs, '日期');
  if (!date) return { applied: false };
  if (date < since) return { applied: false };
  const { found, rows } = parsePremiseTable(readBody(abs));
  const hint = '补「## 前提质询」表：每行一个立论前提（解读/口径选择，如「展示诉求 vs 存储改写」），'
    + '反问「换成对立解读会怎样」，结论写凭什么选定（用户原话/文档/实验）；无解读风险的小件写一行「无关键前提」+ 理由';
  if (!found) {
    return { applied: true, ok: false, reason: 'spec 缺「## 前提质询」节（口径见 workflow/specs/_TEMPLATE.md）', hint };
  }
  if (!rows.length) {
    return { applied: true, ok: false, reason: '前提质询表为空——至少一行（含「无关键前提」声明行）', hint };
  }
  // 占位行（模板 <…> 未填）视同没写：与验收判据表「作者只填行」同口径。
  const ph = rows.filter((r) => /^</.test(r.premise) || /^</.test(r.concl));
  if (ph.length) {
    return { applied: true, ok: false, reason: `前提质询第 ${ph.map((r) => r.line).join('、')} 行仍是模板占位未填`, hint };
  }
  // 上界（同「清单是收敛工具不是工作台」纪律）：前提是立论骨架，>5 行 = 没提炼或 spec 该拆小。
  const MAX_ROWS = 5;
  if (rows.length > MAX_ROWS) {
    return { applied: true, ok: false, reason: `前提质询共 ${rows.length} 行，超上限 ${MAX_ROWS}——前提没提炼，或 spec 该拆小`, hint };
  }
  const noChal = rows.filter((r) => r.challenge.length < 4);
  if (noChal.length) {
    return { applied: true, ok: false, reason: `前提质询缺反问：第 ${noChal.map((r) => r.line).join('、')} 行（对立解读没问 = 没质询）`, hint };
  }
  const noBasis = rows.filter((r) => !r.concl || r.concl.length < 4);
  if (noBasis.length) {
    return { applied: true, ok: false, reason: `前提质询缺结论依据：第 ${noBasis.map((r) => r.line).join('、')} 行（选定解读须写凭什么——用户原话/文档/实验）`, hint };
  }
  return { applied: true, ok: true };
}

// ---- 验收覆盖门（coverage-map 2026-10-22）----
// 背景（实测）：L2/L3 的 intent↔spec 共 37 对，两侧各有一条证据链——intent 验收清单走 §8 勾验、
// spec 判据表走 §23 判据级对账——但**没有任何编号把两条链连起来**。后果：intent 新增一条验收而 spec
// 没同步时，§8 照样能勾、§23 照样能过，覆盖率只能靠条数粗比（现 300:228 = 0.76），无法判定是「一条判据
// 覆盖多条」还是「漏了」。本门补的就是这条单向映射：intent 验收条目编号 A1..An，spec 判据表「对应验收」
// 列引用之，每条 An 至少被引用一次。
// 刻意只做**单向**：反向（每条判据须有验收来源）会把并发压测这类技术判据逼着编一条假验收，制造仪式化数据。
// 挂在 spec 确认门而非 done：覆盖关系在「批准」时就该成立，等 done 时返工成本已最高。
export function parseIntentAcceptance(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  let inSec = false;
  const items = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^##\s/.test(l)) { inSec = /^##\s*(?:\d+[.、)]\s*)?验收标准/.test(l); continue; } // 编号前缀容忍（issue #56）
    if (!inSec) continue;
    const m = /^\s*-\s*\[[ xX]\]\s*(.*)$/.exec(l);
    if (!m) continue;
    const idm = /^A(\d+)\b/.exec(m[1]);
    items.push({ id: idm ? `A${idm[1]}` : '', text: m[1].trim(), line: i + 1 });
  }
  return { items, unnumbered: items.filter((x) => !x.id).length };
}

// parseAcceptanceTable：spec「## 验收判据」表 → [{crit, ev, stat, refs:[]}]
export function parseAcceptanceTable(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  let inSec = false;
  const rows = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^##\s/.test(l)) { inSec = /^##\s*.*验收判据/.test(l); continue; }
    if (!inSec || !/^\s*\|/.test(l)) continue;
    const cells = l.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map((c) => c.trim());
    if (cells.length < 3) continue;
    if (/^:?-{2,}:?$/.test(cells[0]) || cells[0].startsWith('判据（')) continue;
    if (/^<.*>$/.test(cells[0])) continue; // 模板占位行
    const refCell = cells[3] || '';
    const refs = (refCell.match(/A\d+/g) || []);
    rows.push({ crit: cells[0], ev: cells[1] || '', stat: cells[2] || '', refs, hasRefCol: cells.length >= 4 });
  }
  return rows;
}

// coverageGate：spec 确认门前置。applied=false：政策缺键 / 缺日期 / 锚前 / 无同名 intent（修复类）/ 无判据表。
export function coverageGate(root, docRel) {
  let pol = null;
  try { pol = loadKitPolicy(root); } catch { return { applied: false }; }
  const since = pol && pol.coverageSince;
  if (!since) return { applied: false };
  const abs = path.join(root, ...docRel.split('/'));
  const date = readFm(abs, '日期');
  if (!date || date < since) return { applied: false };
  const base = path.basename(docRel).replace(/\.md$/, '');
  const intentAbs = path.join(root, 'workflow', 'intents', `${base}.md`);
  if (!fs.existsSync(intentAbs)) return { applied: false };
  const acc = parseIntentAcceptance(readBody(intentAbs));
  if (!acc.items.length) return { applied: false };
  const rows = parseAcceptanceTable(readBody(abs));
  if (!rows.length) return { applied: false }; // 判据表缺失归 §23 管，不在此重复执法
  const hint = '给 intent「验收标准」每条加稳定编号 A1..An，再在 spec「验收判据」表第 4 列写对应编号（可一对多）';
  if (acc.unnumbered) {
    return { applied: true, ok: false, reason: `${base} 入口 intent 有 ${acc.unnumbered} 条验收未编号（锚后须 A1..An）`, hint };
  }
  const ids = acc.items.map((x) => x.id);
  const dup = ids.filter((v, i) => ids.indexOf(v) !== i);
  if (dup.length) return { applied: true, ok: false, reason: `入口 intent 验收编号重复：${[...new Set(dup)].join('、')}`, hint: '编号须唯一——增删用新号，不复用旧号（引用会指错）' };
  if (!rows.some((r) => r.hasRefCol)) {
    return { applied: true, ok: false, reason: 'spec「验收判据」表缺「对应验收」列（第 4 列）', hint };
  }
  const refs = new Set(rows.flatMap((r) => r.refs));
  const missing = ids.filter((id) => !refs.has(id));
  if (missing.length) {
    return {
      applied: true, ok: false,
      reason: `spec 未覆盖 ${missing.length}/${ids.length} 条 intent 验收：${missing.join('、')}`,
      hint: '给这些验收补判据行并填「对应验收」，或确认该验收已被现有判据覆盖后把编号补进对应行',
    };
  }
  return { applied: true, ok: true };
}

// draftGateFor：起草门总判（kind = 'spec' | 'plan'，fill 工具与 confirm-doc 逐阶段门共用）
export function draftGateFor(kind, root, base, opts = {}) {
  // tasks 路径出口：入口取任务目录自身的 intent.md / incident.md，不取输出文件名
  const entry = opts.taskDir ? taskEntryConfirmed(root, opts.taskDir) : entryConfirmed(root, base);
  if (!entry.ok) {
    // 探索泳道豁免（hybrid-governance-explore-hardening）：L1 draft intent 放行起草
    // ——「先动手后确认」；泳道单源 laneOfDoc（2026-10-10 起级别单字段；suspect 不豁免——级别缺失/
    // 非法按防御道走入口确认）。
    const lane = laneOfDoc(entry.level);
    if (entry.kind === 'intent' && entry.status === 'draft' && lane === 'low') {
      return { ok: true, entry, laneBypass: true };
    }
    // L0/L1 plan 即入口：没有 intent/incident 时，这份 plan 自己就是入口。
    // 文件已在则级别以文件为准（禁止用 --level L0/L1 把已有 L2 plan 放行）；尚未落盘才认 opts.level。
    if (kind === 'plan' && entry.kind === null) {
      const planRel = opts.taskDir ? `${opts.taskDir}/${base}.md` : `workflow/plans/${base}.md`;
      const planAbs = path.join(root, planRel);
      const declared = fs.existsSync(planAbs) ? readFm(planAbs, '级别') : (opts.level || '');
      if (declared === 'L0' || declared === 'L1') {
        return {
          ok: true,
          entry: {
            ok: true, kind: 'plan', rel: planRel, level: declared,
            status: fs.existsSync(planAbs) ? (readFm(planAbs, '状态') || 'draft') : 'draft',
            selfEntry: true, legacy: false,
          },
          laneBypass: true,
        };
      }
    }
    return {
      ok: false,
      reason: `同主题入口未确认——${entry.reason}`,
      hint: '先走 stages.md Plan 章完成入口确认（修复类走 maintain.md，incident 草稿过目后在时间线留「用户确认」条目）',
    };
  }
  // 存量形态短路（2026-09-30 增量复核 N1）：**只额外豁免「级别前置」与「spec 档」**——
  // 存量入口（`流程: legacy` / 日期早于确认门生效日）多为门禁前建档、常缺「级别」字段，硬拒会锁死
  // spec 起草与确认。注意：存量形态信号**本身即等于入口已确认**（judgeDoc 的 `台账行 || 存量口径`，
  // 与检查 1 / 15 / 配对门同口径）——台账豁免发生在 judgeDoc，不在本处；本处不做二次豁免
  // （第三轮复核 P2-1：原句「台账要求不豁免」把两件事写反，已订正）。
  if (!entry.storageLegacy && !/^L[0-3]$/.test(entry.level)) {
    return {
      ok: false,
      reason: `入口缺合法「级别」字段（现「${entry.level || '缺失'}」，无法判定前置深度）`,
      hint: '先给入口补「级别: L0-L3」字段，再继续',
    };
  }
  if (kind === 'plan' && !entry.storageLegacy && (entry.level === 'L2' || entry.level === 'L3')) {
    const sp = opts.taskDir ? specConfirmedAt(root, `${opts.taskDir}/spec.md`) : specConfirmed(root, base);
    if (!sp.ok) {
      return { ok: false, reason: `入口级别 ${entry.level}，前置 spec 未确认——${sp.reason}`, hint: '先走 stages.md Design 章完成 spec 确认' };
    }
  }
  return { ok: true, entry };
}

// confirmGateFor：确认门总判（confirm-doc 用；docRel = workflow/specs/... 或 workflow/plans/...）
export function confirmGateFor(root, docRel) {
  const norm = String(docRel || '').replace(/\\/g, '/');
  const task = norm.match(/^workflow\/tasks\/([^/]+)\/(spec|plan)\.md$/);
  const base = path.basename(norm).replace(/\.md$/, '');
  const kind = task ? task[2] : (norm.startsWith('workflow/specs/') ? 'spec' : 'plan');
  const g = draftGateFor(kind, root, base, task ? { taskDir: `workflow/tasks/${task[1]}` } : {});
  if (!g.ok) return g;
  // 歧义清单门（clarify-ledger）+ 前提质询门（premise-interrogation）+ 验收覆盖门（coverage-map）：
  // 只在 spec 的 draft→approved 前置上叠加；plan 与存量（锚前/缺日期）不涉。
  // 放在进入门之后——先证明「这份 spec 有资格被确认」，再判「它想清楚了没有」（歧义=已知维度没想清、
  // 前提=立论解读没被反问、覆盖=判据连不回验收），两错并存时先修前置。
  if (kind === 'spec') {
    const cg = clarifyGate(root, docRel);
    if (cg.applied && !cg.ok) return { ok: false, reason: `歧义未清——${cg.reason}`, hint: cg.hint };
    const pg = premiseGate(root, docRel);
    if (pg.applied && !pg.ok) return { ok: false, reason: `前提未质询——${pg.reason}`, hint: pg.hint };
    const vg = coverageGate(root, docRel);
    if (vg.applied && !vg.ok) return { ok: false, reason: `验收覆盖不足——${vg.reason}`, hint: vg.hint };
  }
  return g;
}

// ---- done 前置门族（confirm-gate-approved-history）----
// 背景：stage-gate-machine 关单后检查 14 报「确认态缺失」×2——approved→done 期间从未提交、首次提交即
// done 态（先 done 后提交），git 历史无 approved 中间态；检查 14 是事后审计（发现即定局），本族把
// 校验收口到 confirm-doc 的「→done」跳转——「approved 态还在工作区」的最后一刻，即唯一可拦截窗口。
import { gitOut as coreGitOut, spawnGit as coreSpawnGit } from './git-core.mjs';

// 命中判据单源：statusTraceHit（逐文档，doneGateFor / fixedGateFor 与 confirm-doc 用）统一承担
// 状态名到 git pickaxe 参数的转换，避免 approved / fixed 两套字面量靠注释同步。
// 注（2026-09-30 复核 P2-2 登记）：gitRun 的 GIT 解析 / maxBuffer / 失败语义与 check-loop.mjs 的
// gitOut、gitReady 与检查 14 段级两条 rev-parse 为**同口径的两份实现**（未合并——检查 14 段结构不动
// 属本单非目标）——任一侧调整（如加 --no-pager）须同步另一侧，防段级门与文档级判据分叉。
// gitRun：git-core 单源薄封装（2026-10-10 收敛系列 5——原「同口径两份实现」债偿清；升级点：
// 记忆化 + 瞬时错误重试 + 基础设施异常响亮出账，语义并集见 git-core 头注）
function gitRun(root, args) {
  const r = coreSpawnGit(args, root);
  if (r.error || r.status !== 0) return null;
  return r.stdout || '';
}

// gitReady：git 环境可用（在仓库内且已有 HEAD）。
export function gitReady(root) {
  return gitRun(root, ['rev-parse', '--git-dir']) !== null
    && gitRun(root, ['rev-parse', '-q', '--verify', 'HEAD']) !== null;
}

// approvedTraceHit：命中判定单源——git 历史是否出现过行首「状态: approved」（经提交进入历史才算，
// 当前工作区未提交的 approved 不算——这正是「留痕」语义）。rel = 仓库根相对路径。
// 返回：'' = 从未出现；<sha> = 命中；null = git 调用失败（调用方按各自容错口径处理——done 门跳过，
// 沿 fail-open 边界；诚实边界声明见 spec。原消费方检查 14 已随 2026-10-28 引擎减重退役）。
// pickaxe 参数常量（perf-pickaxe-batch）：命令行字面量单源由常量承担，替代「双份字面量靠注释
// 同步」的旧约定（原批量消费方 approvedTraceIndex 已随检查 14 退役删除，常量仅剩逐文档消费方）。
// 2026-10-11 合并盲视修复（评审 B1 关单实证：2026-09-23-arrival intent 的 approved 痕迹经 evil merge
// 入库，git log -G 默认不生成合并提交 diff → 痕迹不可见 → done 前置门误拦）。加
// --diff-merges=first-parent：合并提交按第一父生成 diff，痕迹在合并面即可见（git ≥2.31；更老 git
// 该旗标报错 → gitRun null → 沿既有 fail-open 边界：检查 14 不报、done 门跳过）。
// 2026-10-12 工作树分支合并盲视修复（一次前端微调关单实证：2026-10-10 两个 plan 的
// approved 痕在 JihWs6 工作树分支提交 37126b5f/83a4b7d4c，merge-base --is-ancestor 验证非当前
// 分支第一父链可达 → --diff-merges=first-parent 的 diff 不含分支侧痕 → s14 误报"确认态缺失"）。
// 加 --all：让所有分支可达，分支提交（非合并提交）的 approved 痕也能被 -G 命中。性能影响可接受
//（approvedTraceHit 逐文档 -1 取最近命中，限 workflow 路径）。
function statusTraceHit(root, rel, status) {
  const r = gitRun(root, ['log', '-1', '--format=%H', '--all', '--diff-merges=first-parent', '-G', `^状态:[[:space:]]*${status}`, '--', rel]);
  return r === null ? null : r.trim();
}
export function approvedTraceHit(root, rel) {
  return statusTraceHit(root, rel, 'approved');
}
export function fixedTraceHit(root, rel) {
  return statusTraceHit(root, rel, 'fixed');
}

// 批量版 approvedTraceIndex 已随检查 14 退役于 2026-10-28 删除（唯一消费方消失——零调用点实证，
// 恢复走重新建门；退役时逐文档/批量等价性实证与 scope 限流实测留 git 史）。

// doneGateFor：confirm-doc「→done」前置门（三件套 intent/spec/plan 均适用；incidents 的 fixed/closed 不在本门）。
// 豁免与顺序：① 行首 `流程: legacy` ② 行含「存量确认态豁免（」声明（与检查 14 同标记，显式逃生口）
// ③ 非 git 环境 ④ git 调用失败 → 均跳过（不误拦）。未豁免且未命中 → 拒绝（调用方负责非零退出 +
// 零落账 + 零写盘 + 回退指引）。
function historyGateFor(root, abs, rel, status, traceHit) {
  const body = readBody(abs);
  if (body.split(/\r?\n/).some((l) => /^流程: legacy/.test(l))) return { ok: true, skipped: 'legacy' };
  if (body.split(/\r?\n/).some((l) => l.includes('存量确认态豁免（'))) return { ok: true, skipped: 'declared' };
  if (!gitReady(root)) return { ok: true, skipped: 'no-git' };
  const hit = traceHit(root, rel);
  if (hit === null) return { ok: true, skipped: 'git-error' };
  if (hit === '') {
    return {
      ok: false,
      reason: `[L1-CLOSE-01|06] git 历史中从未出现行首「状态: ${status}」——${status === 'approved' ? '确认态' : '修复态'}未留痕（先 ${status === 'approved' ? 'done' : 'closed'} 后提交 / 两跳同批提交）`,
      hint: `[L1-CLOSE-01|06] 先把该文档的 ${status} 态提交（git add 该文件并 commit）后再重试关单`,
    };
  }
  return { ok: true, hit };
}

// ledgerApprovalHit：台账事实优先的 approved 凭据（R10-1 done-gate-ledger-first）。
// confirm-doc 落 approved 时会同时写入「状态: approved + 确认指纹」与一行 stage=approved 台账
// （fingerprint = 确认时刻全篇指纹）。台账行本身即「approved 曾存在」的机器事实——done 不再要求
// approved 中间态先单独进 git 历史（省掉一次为过门而补的空提交）。三类结果：
//   hit   —— 文档确认指纹前缀命中一条 approved 行（台账即凭据）
//   stale —— 有确认指纹、也有 approved 行，但无一行对得上指纹（手改状态 / 台账残缺）
//   none  —— 无确认指纹或无 approved 行 → 交 git 历史兜底（存量件 / 旧装户）
function ledgerApprovalHit(root, rel, abs) {
  const fmFp = readFm(abs, '确认指纹');
  if (!fmFp) return { kind: 'none' };
  let rows;
  try { rows = loadAllConfirmations(root); } catch { return { kind: 'none' }; }
  const norm = (p) => String(p || '').replace(/\\/g, '/');
  const relNorm = norm(rel);
  const exact = (rows || []).filter((r) => r && norm(r.doc) === relNorm && r.stage === 'approved' && typeof r.fingerprint === 'string');
  if (!exact.length) return { kind: 'none' };
  const hit = exact.find((r) => r.fingerprint.startsWith(fmFp));
  if (hit) return { kind: 'hit', row: hit };
  return { kind: 'stale', row: exact[exact.length - 1] };
}

export function doneGateFor(root, abs, rel) {
  const ledger = ledgerApprovalHit(root, rel, abs);
  if (ledger.kind === 'hit') return { ok: true, via: 'ledger', hit: String(ledger.row.fingerprint).slice(0, 16) };
  if (ledger.kind === 'stale') {
    return {
      ok: false,
      reason: `[L1-CLOSE-01] 确认指纹与 approved 台账行不一致（文档 ${readFm(abs, '确认指纹')} / 台账 ${String(ledger.row.fingerprint).slice(0, 16)}）——approved 不是确认门落账的那一份`,
      hint: '[L1-CLOSE-01] 台账 append-only：内容确经用户重新点头的走 --reconfirm 重录指纹；否则把文档恢复为台账末行的状态后重走确认（不要手改成新态）',
    };
  }
  const g = historyGateFor(root, abs, rel, 'approved', approvedTraceHit);
  if (g.ok) return g;
  return {
    ...g,
    reason: `${g.reason}；且确认台账没有与之指纹对应的 approved 行`,
    hint: '[L1-CLOSE-01] approved 凭据二选一：① 按确认门落账——文档恢复为 draft 后 flow-kit run confirm-doc.mjs <doc> --delegated "<用户原话>"（台账行即凭据，无需中间提交）；② 提交 approved 态留下 git 历史（存量件）',
  };
}

// fixedGateFor：incident「fixed→closed」前置门；与 approved 历史门同源同豁免。
export function fixedGateFor(root, abs, rel) {
  return historyGateFor(root, abs, rel, 'fixed', fixedTraceHit);
}

// 验收节名（单源，BACKLOG #62）：手写 L0/L1 plan 与 intent 用「验收标准」；fill-plan --lite /
// workflow new --lite 生成的节名是「验证与验收（lite）」。本门、confirm-doc 绿凭证触发条件与
// check-loop §8 共用；`m` + 行首 `\s*` 兼容逐行测试、整篇文本测试与缩进标题（`[^#]*` 保留
// 编号前缀容忍，issue #56）。
export const ACCEPTANCE_SECTION_RE = /^\s*##\s*[^#]*(?:验收标准|验证与验收)/m;

// acceptanceEvidenceGate：→done 关单格式门（done-evidence-gate）——关单是最后一次写入，
// 验收面的机器可读格式必须在落账前就位，否则 s08（验收缺证据）/s23（收敛无判据）在关单后 hard，
// 只能走「重确认」返工（wiki-backfill-workflow-slim 关单后补标注实证）。两判据与 check-loop 同源：
//   ① intent / 独立 L1 plan（无同名 intent/incident，s08 口径）：验收节（「验收标准」或 lite 的
//      「验证与验收」）[x] 项逐条须「证据：」标注（同行或块内续行，evRe=/证据[：:]/ 同 s08）；
//      存在 [ ] 未勾项即拒（s08「验收未对账」同源）。
//      isNew 判据（git 首加 author date ≥ 2026-09-12，s08 accCutoff 同源）才执法；存量与不可判定放行。
//      修复族（同名 incident 仍 open）自 2026-12-05 起新建档的 L1 plan 同样须过本门（BACKLOG #62）。
//   ② L2/L3 spec：「## 验收判据」节须存在且表有数据行（s23 SEC_RE 同源；无数据行=收敛对账无机器输入）。
//   豁免沿 doneGateFor 同款三逃生口：流程: legacy / 存量确认态豁免（ / 非 git。
export function acceptanceEvidenceGate(root, abs, rel) {
  const body = readBody(abs);
  const bodyLines = body.split(/\r?\n/);
  if (bodyLines.some((l) => /^流程: legacy/.test(l))) return { ok: true, skipped: 'legacy' };
  if (bodyLines.some((l) => l.includes('存量确认态豁免（'))) return { ok: true, skipped: 'declared' };
  if (!gitReady(root)) return { ok: true, skipped: 'no-git' };
  const type = (/(?:^|[\\/])workflow[\\/](intents|specs|plans|incidents)[\\/]/.exec(rel) || [])[1] || '';
  if (!['intents', 'specs', 'plans'].includes(type)) return { ok: true, skipped: 'type' };
  if (type === 'specs') {
    const level = readFm(abs, '级别');
    if (!['L2', 'L3'].includes(level)) return { ok: true };
    const idx = bodyLines.findIndex((l) => /^##\s+.*验收判据/.test(l));
    if (idx === -1) {
      return { ok: false, reason: 'L2/L3 spec 缺「## 验收判据」节（检查 23 收敛对账的机器输入，关单时必须就位）', hint: '补验收判据表（判据 | 证据引用逐行）后重试关单；存量件可正文声明「存量确认态豁免（…）」' };
    }
    const pipeLines = [];
    for (let i = idx + 1; i < bodyLines.length; i++) {
      if (/^##\s/.test(bodyLines[i])) break;
      if (/^\s*\|/.test(bodyLines[i])) pipeLines.push(bodyLines[i]);
    }
    const dataRows = pipeLines.filter((l) => !/^\|[\s:|-]+\|?\s*$/.test(l)).slice(1); // 去分隔行后首行为表头
    if (!dataRows.length) {
      return { ok: false, reason: '「验收判据」表无数据行（空表 = 收敛对账无机器输入，检查 23）', hint: '逐判据登记证据引用（路径 / 全量门命令）后重试关单' };
    }
    return { ok: true };
  }
  // intent / 独立 L1 plan：isNew 执法
  let added = '';
  try {
    added = spawnSync('git', ['log', '--diff-filter=A', '--format=%aI', '-1', '--', rel], { cwd: root, encoding: 'utf8' }).stdout.trim();
  } catch { added = ''; }
  if (!/^\d{4}-/.test(added)) return { ok: true, skipped: 'no-date' };
  if (added < '2026-09-12') return { ok: true, skipped: 'legacy-era' };
  let isTarget = type === 'intents';
  if (type === 'plans') {
    const base = path.basename(rel);
    const level = readFm(abs, '级别');
    const hasIntent = fs.existsSync(path.join(root, 'workflow', 'intents', base));
    const incAbs = path.join(root, 'workflow', 'incidents', base);
    const hasIncident = fs.existsSync(incAbs);
    isTarget = (level === 'L0' || level === 'L1') && !hasIntent && !hasIncident;
    // 修复族（BACKLOG #62）：同名 incident 仍 open 时过去整门跳过（验收在 incident 上勾）；L1 非事故
    // 只立档、incident 留 open 的路径到 done 仍无验收勾验。2026-12-05 起新建档（首加日 ≥ 锚，在途件
    // 放行）的 L1 plan 自身也须过本门；incident 已 fixed/closed 或不在活跃目录时维持原跳过。
    if (!isTarget && level === 'L1' && hasIncident && added >= '2026-12-05' && readFm(incAbs, '状态') === 'open') isTarget = true;
  }
  if (!isTarget) return { ok: true };
  const secIdx = bodyLines.findIndex((l) => ACCEPTANCE_SECTION_RE.test(l));
  if (secIdx === -1) {
    return { ok: false, reason: 'done 前缺「## 验收标准」节（勾验无从核对，s08）', hint: '补验收标准节并逐条勾验补证据后重试关单' };
  }
  let unchecked = 0;
  let missing = 0;
  let firstMissing = '';
  let itemLines = null;
  const flush = () => {
    if (!itemLines) return;
    if (!itemLines.some((l) => /证据[：:]/.test(l))) {
      missing++;
      if (!firstMissing) firstMissing = itemLines[0].trim().replace(/^-\s*\[x\]\s*/i, '').slice(0, 60);
    }
    itemLines = null;
  };
  for (let i = secIdx + 1; i < bodyLines.length; i++) {
    const l = bodyLines[i];
    if (/^##\s/.test(l)) break;
    if (/^\s*-\s\[[ xX]\]/.test(l)) {
      flush();
      if (/^\s*-\s\[\s\]/.test(l)) { unchecked++; continue; }
      itemLines = [l];
      continue;
    }
    if (itemLines && l.trim()) itemLines.push(l);
  }
  flush();
  if (unchecked) {
    return { ok: false, reason: `[L1-CLOSE-03] 验收节有 ${unchecked} 个未勾验项——done 须逐条勾验（s08 验收未对账同源）`, hint: '[L1-CLOSE-03] 勾验或移除未达成项（未达成工作另立档）后重试关单' };
  }
  if (missing) {
    return { ok: false, reason: `[L1-CLOSE-03] 验收节 ${missing} 个勾选项缺「证据：」标注（首例：${firstMissing}…）`, hint: '[L1-CLOSE-03] 每条 [x] 附证据（commit / 用例 / 冒烟输出，同行或紧随续行写「证据：…」）后重试关单' };
  }
  return { ok: true };
}

// incidentTrioGate：incidents →fixed/→closed 的复盘三件套门（closeout-skill-hardening 2026-11-08）。
// 背景：check-loop §3 三件套随 2026-10-22/28 门禁收敛退役，承载力前移到 closeout skill §0 第 2 项自核——
// 但自核靠 agent 自觉，跳过即可合规关单。与 L2/L3 配对门「门退了，闭环不退」同思路：执法点前移到
// confirm-doc 关单动作时刻；判据单源落本函数，skill 只引用，不复制文字。
// 判据：正文「## 复盘三件套」节内三条编号项（1. 结构性修复 / 2. 防复发验证 / 3. 规范条目，容许
// ** 加粗与 → 装饰）+「是否需要新 intent」行；选「是」→ 行内引用的 intent 路径须存在。
// 存量豁免（沿 doneGateFor / acceptanceEvidenceGate 三逃生口 + 首加日锚）：2026-11-09 前新建件、
// 流程: legacy、显式「存量确认态豁免（」、非 git / git 调用失败一律跳过（发布次日起在途件不追溯）。
export const INCIDENT_TRIO_SINCE = '2026-11-09';
export function incidentTrioGate(root, abs, rel) {
  const bodyLines = readBody(abs).split(/\r?\n/);
  if (bodyLines.some((l) => /^流程: legacy/.test(l))) return { ok: true, skipped: 'legacy' };
  if (bodyLines.some((l) => l.includes('存量确认态豁免（'))) return { ok: true, skipped: 'declared' };
  if (!gitReady(root)) return { ok: true, skipped: 'no-git' };
  let added = '';
  try {
    added = spawnSync('git', ['log', '--diff-filter=A', '--format=%aI', '-1', '--', rel], { cwd: root, encoding: 'utf8' }).stdout.trim();
  } catch { added = ''; }
  if (!/^\d{4}-/.test(added)) return { ok: true, skipped: 'no-date' };
  if (added.slice(0, 10) < INCIDENT_TRIO_SINCE) return { ok: true, skipped: 'legacy-era' };
  const idx = bodyLines.findIndex((l) => /^##\s*(?:\d+[.、)]\s*)?复盘三件套/.test(l)); // 编号前缀容忍（issue #56）
  if (idx === -1) {
    return { ok: false, reason: '[L1-CLOSE-07] 缺「## 复盘三件套」节', hint: '[L1-CLOSE-07] 补复盘三件套（结构性修复 / 防复发验证 / 规范条目）后重试关单' };
  }
  const sec = [];
  for (let i = idx + 1; i < bodyLines.length; i++) {
    if (/^##\s/.test(bodyLines[i])) break;
    sec.push(bodyLines[i]);
  }
  const text = sec.join('\n');
  const parts = [
    [/^\s*1\.\s*\*{0,2}结构性修复/m, '结构性修复'],
    [/^\s*2\.\s*\*{0,2}防复发验证/m, '防复发验证'],
    [/^\s*3\.\s*\*{0,2}规范条目/m, '规范条目'],
  ];
  for (const [re, label] of parts) {
    if (!re.test(text)) {
      return { ok: false, reason: `[L1-CLOSE-07] 复盘三件套缺「${label}」节`, hint: '[L1-CLOSE-07] 按 incident 模板补三节编号项，再重试关单' };
    }
  }
  if (!/是否需要新 intent[：:]/.test(text)) {
    return { ok: false, reason: '[L1-CLOSE-07] 复盘三件套缺「是否需要新 intent」行', hint: '[L1-CLOSE-07] 补「是否需要新 intent：是/否」行（选是须附 intent 路径），再重试关单' };
  }
  if (/是否需要新 intent[：:]\s*是/.test(text)) {
    const full = /(workflow[\\/]intents[\\/][\w.-]+\.md)/.exec(text);
    const bare = /([\w.-]+\.md)/.exec(text);
    const ref = full ? full[1] : (bare ? `workflow/intents/${bare[1]}` : '');
    if (!ref) {
      return { ok: false, reason: '[L1-CLOSE-07] 「是否需要新 intent：是」但未引用 intent 路径', hint: '[L1-CLOSE-07] 在同行附 workflow/intents/<文件名>.md 路径，再重试关单' };
    }
    if (!fs.existsSync(path.join(root, ref.replace(/[\\/]/g, path.sep)))) {
      return { ok: false, reason: `[L1-CLOSE-07] 引用的 intent 不存在：${ref}`, hint: '[L1-CLOSE-07] 先起草同名 intent 或修正引用路径，再重试关单' };
    }
  }
  return { ok: true };
}

// incidentFixGate：incidents →fixed/→closed 的事实门（BACKLOG 59，2026-12-05）。
// 背景：起草 plan 被「同名 incident 未过目确认」拦截时，模型把「对 incident 跑 confirm-doc」误当
// 出路，在修复落地前用委托代录把 incident open→fixed/closed，台账留下与事实不符的状态迁移。
// 判据：同主题 plan 须存在且已确认（单源 planConfirmedFor——归档感知、台账按原路径匹配、含存量
// legacy 口径）；批准行不能全部来自本次调用（同一次 --batch 先批 plan 再推 incident = 一次放行顺手
// 改状态）。存量 plan 沿 planConfirmedFor 口径放行。只由 confirm-doc 的委托代录形态调用。
// 存量豁免：legacy / declared / no-git / 建档日早于 INCIDENT_FIX_SINCE（取法：①git 首加日 ②frontmatter 日期 ③文件名前缀；都没有按新件）。
export const INCIDENT_FIX_SINCE = '2026-12-05';

// stockExempt：存量豁免判定单源（BACKLOG #59 抽出，BACKLOG #56 回滚对账门 R2 复用）。
// 返回 '' 或 legacy | declared | no-git | legacy-era；只在显式豁免信号成立时返回非空。
export function stockExempt(root, docRel, since) {
  const abs = path.join(root, docRel);
  const bodyLines = readBody(abs).split(/\r?\n/);
  if (bodyLines.some((l) => /^流程: legacy/.test(l))) return 'legacy';
  if (bodyLines.some((l) => l.includes('存量确认态豁免（'))) return 'declared';
  if (!gitReady(root)) return 'no-git';
  let filed = '';
  try {
    const rel = docRel.replace(/\\/g, '/');
    const added = spawnSync('git', ['log', '--diff-filter=A', '--format=%aI', '-1', '--', rel], { cwd: root, encoding: 'utf8' }).stdout.trim();
    if (/^\d{4}-/.test(added)) filed = added.slice(0, 10);
  } catch { filed = ''; }
  if (!filed) {
    const fmDate = readFm(abs, '日期') || readFm(abs, '发现');
    if (/^\d{4}-\d{2}-\d{2}$/.test(fmDate)) filed = fmDate;
  }
  if (!filed) {
    const m = path.basename(docRel).match(/^(\d{4}-\d{2}-\d{2})-/);
    if (m) filed = m[1];
  }
  if (filed && filed < since) return 'legacy-era';
  return '';
}

export function incidentFixGate(root, docRel, { currentBatch } = {}) {
  const base = path.basename(docRel).replace(/\.md$/, '');
  const planRel = `workflow/plans/${base}.md`;
  const stock = stockExempt(root, docRel, INCIDENT_FIX_SINCE);
  if (stock) return { ok: true, skipped: stock, planRel };
  const hint = '先起草并确认同主题 plan，完成修复后关单时再确认 incident；若只是起草或确认 plan 被「同名 incident 未过目确认」拦住，只需在 incident「时间线」补一条「用户确认」条目——plan 草稿已在就直接重试 confirm-doc（不要重跑 fill-plan，那会重新生成草稿），尚未生成才重跑 fill-plan——不必对 incident 跑 confirm-doc；没有 plan 的修复改走 TTY 人工确认';
  const plan = planConfirmedFor(root, base);
  if (!plan.ok) {
    // planConfirmedFor 缺档时返回的对象不带 status（judgeDoc 的失败形态带 status）——据此区分
    // 「没有 plan」与「plan 存在但未获批」，两者出路不同。
    const reason = typeof plan.status === 'string'
      ? `同主题 plan（${planRel}）尚未获批（${plan.reason}）`
      : `没有同主题 plan（${planRel}）`;
    return { ok: false, reason, hint, planRel };
  }
  if (!plan.legacy) {
    const rows = readLedger(root).filter((e) => e && e.doc === planRel && (e.stage === 'approved' || e.stage === 'done'));
    if (rows.length > 0 && rows.every((e) => e.batch === currentBatch)) {
      return { ok: false, reason: `同主题 plan（${planRel}）是在本次调用里才批准的——同一次 --batch 里不能顺手把 incident 推到 fixed / closed`, hint, planRel };
    }
  }
  return { ok: true, planRel };
}

// ---- 关单改动面对账门（plan→done，issue #104）----
// 背景：关单技能 §0.1 写了「关单前跑 scope --strict，非 0 即停」，但 confirm-doc 置 done 从不核改动面，
// 机制登记因此可以声称「越界即拒关单」而机器上没有执法点。推送面 check-scope-range 只看单次推送的
// 范围，不带 plan 的推送只打 advisory——本门按 plan 锚定补上关单时刻的执法：
// 自 plan 的 approved 提交（含该提交本身，兼容 L1 快车道「approved plan + 代码同一笔入库」）起，
// 逐提交取改动到 HEAD（合并提交只出冲突解决件），并上工作区已跟踪文件的未提交改动；未跟踪文件不计
// （closeout 提交的候选路径清单不含它们）。范围采集与 L0 豁免 = check-scope-range.rangeChanges，
// 白名单 / 匹配 / 对账 = check-scope.mjs，均单源复用。声明集 = 本 plan 的声明 ∪ 范围内其他 plan 的声明
// （多任务同分支推进，别的 plan 已承诺的不算越界）。
// git 无 approved 锚时（R10-1 done-gate-ledger-first：approved 可只落台账、不单独提交）用台账
// approved 行的 ts 作时钟锚：取批准之后最早的提交，以其父为基线；批准后尚无提交则锚在 HEAD。
// 跳过（fail-open，confirm-doc 打印原因）：policy 无 scopeSince 键 / 锚前存量 / legacy / declared /
// 非 git / plan 未解析到声明路径 / 无 approved 锚且无台账行 / 锚提交不在首父链或本身是合并 / 根提交 / git 失败。
import { extractDeclared, isPlanDoc, loadWhitelist, reconcile } from './check-scope.mjs';
import { rangeChanges } from './check-scope-range.mjs';

const SCOPE_SKIP_REASONS = {
  policy: 'engine.json policyVersion 未选入 scopeSince 锚（v1–v16）',
  'legacy-era': '建档日早于 scopeSince 锚，存量件不追溯',
  legacy: '流程: legacy',
  declared: '声明了存量确认态豁免',
  'no-git': '非 git 仓',
  'no-declared': 'plan 未解析到声明路径（核对改动面/任务拆解/改动方案节）',
  'no-anchor': 'approved 态未入 git 历史，且确认台账没有 approved 行（先确认落账，或提交 approved 再置 done）',
  'merge-anchor': 'approved 提交是合并提交，分支侧改动无法按首父链归属',
  'root-commit': 'approved 提交是根提交，无父提交可作对账基线',
  'git-error': 'git 调用失败',
};

// latestApprovedTs：该文档最近一条 approved 台账行的 ts（时钟锚兜底，R10-1）。无台账 → ''。
function latestApprovedTs(root, rel) {
  let rows;
  try { rows = loadAllConfirmations(root); } catch { return ''; }
  const norm = (p) => String(p || '').replace(/\\/g, '/');
  const relNorm = norm(rel);
  const hit = (rows || []).filter((r) => r && norm(r.doc) === relNorm && r.stage === 'approved' && typeof r.ts === 'string');
  return hit.length ? hit[hit.length - 1].ts : '';
}

export function scopeGate(root, abs, rel) {
  let pol;
  try { pol = loadKitPolicy(root); } catch { return { ok: true, skipped: 'policy', reason: SCOPE_SKIP_REASONS.policy }; }
  if (typeof pol.scopeSince !== 'string') return { ok: true, skipped: 'policy', reason: SCOPE_SKIP_REASONS.policy };
  const stock = stockExempt(root, rel, pol.scopeSince);
  if (stock) return { ok: true, skipped: stock, reason: SCOPE_SKIP_REASONS[stock] || stock };
  const declaredOwn = extractDeclared(abs);
  if (!declaredOwn.length) return { ok: true, skipped: 'no-declared', reason: SCOPE_SKIP_REASONS['no-declared'] };
  // 路径含非 ASCII 时不做引号转义（与 check-scope-range 的 gitOut 同口径），否则与声明路径对不上
  const gitLines = (args) => {
    const r = gitRun(root, ['-c', 'core.quotepath=off', ...args]);
    return r === null ? null : r.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  };
  const anchorLines = gitLines(['log', '-1', '--format=%H', '--first-parent', '-G', '^状态:[[:space:]]*approved', '--', rel]);
  if (anchorLines === null) return { ok: true, skipped: 'git-error', reason: SCOPE_SKIP_REASONS['git-error'] };
  let anchor = anchorLines[0] || '';
  let rangeFrom = '';
  if (anchor) {
    const parents = gitLines(['rev-list', '--parents', '-n', '1', anchor]);
    if (parents === null || !parents.length) return { ok: true, skipped: 'git-error', reason: SCOPE_SKIP_REASONS['git-error'] };
    const parentList = parents[0].split(/\s+/).slice(1);
    if (parentList.length !== 1) {
      const code = parentList.length ? 'merge-anchor' : 'root-commit';
      return { ok: true, skipped: code, reason: SCOPE_SKIP_REASONS[code] };
    }
    rangeFrom = parentList[0];
  } else {
    // R10-1（done-gate-ledger-first）：approved 不再要求独立提交 → git 里可能没有 approved 锚。
    // 改用确认台账 approved 行的 ts 作时钟锚：取「批准之后」最早的提交，以其父为基线；批准后尚无
    // 提交则基线 = HEAD（空区间），改动全在工作树、由下方 dirty 覆盖。时钟可信边界与既有「git
    // author date」判据同级（本地时间可伪造，事后对质仍靠台账 + git 历史）。
    const rowTs = latestApprovedTs(root, rel);
    if (!rowTs) return { ok: true, skipped: 'no-anchor', reason: SCOPE_SKIP_REASONS['no-anchor'] };
    const sinceShas = gitLines(['log', '--format=%H', `--since=${rowTs}`]);
    if (sinceShas === null) return { ok: true, skipped: 'git-error', reason: SCOPE_SKIP_REASONS['git-error'] };
    if (!sinceShas.length) {
      anchor = (gitLines(['rev-parse', 'HEAD']) || [])[0] || '';
      if (!anchor) return { ok: true, skipped: 'no-anchor', reason: SCOPE_SKIP_REASONS['no-anchor'] };
      rangeFrom = anchor;
    } else {
      anchor = sinceShas[sinceShas.length - 1];
      const parents = gitLines(['rev-list', '--parents', '-n', '1', anchor]);
      if (parents === null || !parents.length) return { ok: true, skipped: 'git-error', reason: SCOPE_SKIP_REASONS['git-error'] };
      const parentList = parents[0].split(/\s+/).slice(1);
      if (parentList.length !== 1) {
        const code = parentList.length ? 'merge-anchor' : 'root-commit';
        return { ok: true, skipped: code, reason: SCOPE_SKIP_REASONS[code] };
      }
      rangeFrom = parentList[0];
    }
  }
  const range = rangeChanges(root, rangeFrom, 'HEAD');
  if (range.error) return { ok: true, skipped: 'git-error', reason: SCOPE_SKIP_REASONS['git-error'] };
  const dirty = gitLines(['diff', '--name-only', 'HEAD']) || [];
  const changed = [...new Set([...range.changed, ...dirty])];
  const others = changed.filter((f) => f !== rel && isPlanDoc(f) && fs.existsSync(path.join(root, f)));
  const declared = [...new Set([...declaredOwn, ...others.flatMap((p) => extractDeclared(path.join(root, p)))])];
  const { outOfScope } = reconcile(changed, declared, { whitelisted: loadWhitelist(root), l0Exempt: range.l0Exempt });
  if (outOfScope.length) {
    return {
      ok: false,
      base: anchor,
      outOfScope,
      reason: `[L1-CLOSE-04] 自 approved 锚 ${anchor.slice(0, 8)} 起有 ${outOfScope.length} 个改动不在 plan 声明内`,
      hint: '① 确属本 plan → 把这些路径补进「改动面」后重新确认（confirm-doc <doc> --reconfirm）；② 不属本 plan → 拆出单独提交或另立 plan。预览：flow-kit run check-scope.mjs <doc> --base <approved 提交>',
    };
  }
  return { ok: true, base: anchor };
}

// ledgerStateGate：回滚对账门（BACKLOG 56，2026-12-05；仅委托代录形态调用）。
// 背景：确认门被拒后，agent 手改已确认文档的状态行、删除确认分片再「重做」确认——引擎无感，
// 台账留下「approved、prev=draft」的第二行。本门在入口处对账状态行与台账：
//   R1 状态行落后于台账：台账末行次序大于状态行（docs draft<approved<done；incidents open<fixed<closed）
//      → 手改回退，拒绝并指回 --reconfirm（不要删除台账分片）。
//   R2 文档带确认痕迹但台账无行：frontmatter 带「确认指纹:」（confirm-doc 落账时写的机器残留）
//      却按文档基名找不到任何台账行（tasks 形态按 row.doc 全等）→ 分片疑似被删除或移走。
//      存量件（stockExempt：legacy / declared / no-git / 建档日早于生效日）放行，不追溯。
// 诚实边界：R2 按基名匹配，同名家族（plan 与 incident 同基名）会互相「作证」，删掉一方分片可能被
// 另一方掩盖；R1 用精确路径不受影响。本门只把「顺手回滚」抬到「主动伪造」，事后对质仍靠 git 与台账。
// R2 为何以「确认指纹」为锚而不是状态行 / git 历史：状态「approved/fixed」与状态行提交都可被建档时
// 直接写成已确认态（存量件、夹具），无法区分「分片被删」与「从未经本机制确认」；指纹只在 confirm-doc
// 落账时写入，是指纹指向的「已落账的确认」存在过的唯一机器残留（缺失指纹的存量件另有 stockExempt）。
const DOC_STAGE_ORDER = { draft: 0, approved: 1, done: 2 };
const INCIDENT_STAGE_ORDER = { open: 0, fixed: 1, closed: 2 };
export function ledgerStateGate(root, docRel, { st, hasFingerprint = false, rows = [] } = {}) {
  const rel = String(docRel || '').replace(/\\/g, '/');
  const norm = (p) => String(p || '').replace(/\\/g, '/');
  const docRows = (rows || []).filter((r) => r && norm(r.doc) === rel && typeof r.stage === 'string');
  // R1：台账末行 vs 状态行（只比较同一 family 的次序；跨 family 不比较）
  const last = docRows[docRows.length - 1];
  if (last) {
    // revert-draft / revert-open 注记行把台账末态重置回 draft / open（R10-1 脚本化撤销）；
    // 次序判定按重置后的有效态，提示里仍保留原始 stage 名。
    const lastEff = last.stage === 'revert-draft' ? 'draft' : last.stage === 'revert-open' ? 'open' : last.stage;
    const docOrder = DOC_STAGE_ORDER[st];
    const incOrder = INCIDENT_STAGE_ORDER[st];
    const order = docOrder !== undefined && DOC_STAGE_ORDER[lastEff] !== undefined
      ? DOC_STAGE_ORDER
      : incOrder !== undefined && INCIDENT_STAGE_ORDER[lastEff] !== undefined
        ? INCIDENT_STAGE_ORDER
        : null;
    if (order && order[lastEff] > order[st]) {
      return {
        ok: false,
        reason: `[L1-CLOSE-09] 状态行为「${st}」，但台账末行已是 ${last.stage}（${last.ts || '未知时间'}）`,
        hint: '[L1-CLOSE-09] 状态行疑似被手改回退——已落账的确认不可手改回退：确需撤销走 --revert（带授权该批准的原话），或把状态行恢复为台账末行的状态（不要删除台账分片）；内容有改动用 --reconfirm 重录指纹',
      };
    }
    // R3（R10-1 confirm-tamper-guard）：状态行超前台账末行——approved/done/fixed/closed 只由
    // confirm-doc 产生（先写状态 + 追加台账）；台账末行还没到该态 = 状态行被手改，或上次写入在
    // 写盘与落账之间中断。与 R1 对称：两个方向都不许在台账之外改状态。
    if (order && order[st] !== undefined && order[lastEff] !== undefined && order[st] > order[lastEff]) {
      return {
        ok: false,
        tamper: true,
        reason: `[L1-CLOSE-09] 状态行为「${st}」，但台账末行仍是 ${last.stage}（${last.ts || '未知时间'}）——该状态没有经确认门落账`,
        hint: '[L1-CLOSE-09] 状态只由 confirm-doc 写：若上次落账中断，先把状态行恢复为台账末行的状态再重走确认（不要手改成新态）；内容确已变更走 --reconfirm',
      };
    }
  }
  // R2：带确认痕迹但按基名无台账行（tasks 形态只认全等路径）
  const base = path.basename(rel, '.md');
  const taskForm = /^workflow\/tasks\/[^/]+\//.test(rel);
  const anyRow = docRows.length > 0 || (rows || []).some((r) => {
    if (!r || typeof r.doc !== 'string') return false;
    const rdoc = norm(r.doc);
    return taskForm ? rdoc === rel : path.basename(rdoc, '.md') === base;
  });
  if (anyRow) return { ok: true };
  if (!hasFingerprint) return { ok: true }; // 无指纹 = 从未经 confirm-doc 落账（见上「为何以指纹为锚」）
  if (stockExempt(root, rel, '2026-12-05')) return { ok: true };
  const nonInitial = !['', 'draft', 'open'].includes(String(st || '').trim());
  const trace = approvedTraceHit(root, rel);
  // approvedTraceHit 带 -G（隐含 patch），stdout 是「sha + diff」多行——只取首行 sha 入账。
  const traceSha = typeof trace === 'string' ? (trace.split(/\r?\n/)[0] || '').trim() : '';
  const evidence = [];
  if (nonInitial) evidence.push(`状态「${st}」`);
  evidence.push('确认指纹');
  if (traceSha) evidence.push(`git 历史 ${traceSha}`);
  return {
    ok: false,
    reason: `[L1-CLOSE-09] 文档带确认痕迹（${evidence.join('/')}），但确认台账没有它的行`,
    hint: '[L1-CLOSE-09] 台账分片可能被删除或移走——已落账的确认不可重做绕过：从 git 恢复 .agents/confirmations.d/ 分片后再试；确需撤销走 confirm-doc --revert（带授权该批准的原话）',
  };
}

// writeDraftDoc：fill-* 起草写盘单源。已有文档仅 draft 可重生成（pipeline 重试依赖）；其余状态
// （approved / done / 缺失 / 无 frontmatter）拒绝覆写，避免把已确认内容打回草稿。同目录临时文件 +
// rename 原子落地，中途失败不留半写文档。
export function writeDraftDoc(abs, text) {
  if (fs.existsSync(abs)) {
    const st = readFm(abs, '状态');
    if (st !== 'draft') {
      return { ok: false, status: st, reason: `已存在同名文档且状态为「${st || '缺失'}」——只有 draft 可重生成，已确认文档拒绝覆写` };
    }
  }
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.${process.pid}.tmp`);
  try {
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, abs);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* 临时文件可能尚未创建 */ }
    throw err;
  }
  return { ok: true };
}

// resolveWorkspace：从输出路径推导工作区根与主题名；output 路径不含 workflow 段 → null（仓外草稿，不校验）
// taskDir：路径为 workflow/tasks/<task>/<doc>.md 时带出任务目录（相对路径，'/' 分隔）——起草门据此取
// 任务目录自身的入口文档。
export function resolveWorkspace(outputPath, rootOverride) {
  const abs = path.resolve(outputPath);
  const base = path.basename(abs).replace(/\.md$/, '');
  const parts = abs.split(path.sep);
  let root = rootOverride ? path.resolve(rootOverride) : null;
  for (let i = parts.length - 2; i >= 0; i--) {
    if (parts[i].toLowerCase() !== 'workflow') continue;
    if (!root) root = parts.slice(0, i).join(path.sep) || path.sep;
    const isTasks = parts[i + 1]?.toLowerCase() === 'tasks' && parts[i + 2];
    return isTasks ? { root, base, taskDir: parts.slice(i, i + 3).join('/') } : { root, base };
  }
  return root ? { root, base } : null;
}

export default { entryConfirmed, specConfirmed, draftGateFor, confirmGateFor, doneGateFor, fixedGateFor, acceptanceEvidenceGate, incidentTrioGate, incidentFixGate, gitReady, approvedTraceHit, fixedTraceHit, resolveWorkspace, writeDraftDoc, readFm, readLedger };
