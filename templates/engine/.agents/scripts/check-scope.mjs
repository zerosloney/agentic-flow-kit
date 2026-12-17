#!/usr/bin/env node
// check-scope.mjs — plan 改动面 ↔ git 变更双向对账（2026-10-09，/goal 控制改动范围边界）
// 用途：解析 plan「改动面 / 任务拆解 / 改动方案」节声明的文件清单，与 git 变更集对账——
//   越界件（改了未声明）= 范围蔓延信号；未落件（声明未改）= plan 滞后或改名信号。检查 8 的证据对账
//   只做单向交集（提交须触及至少一个声明文件），夹带 plan 外文件不报——本件补越界方向。
// 语义与红线：只读裁决（判红绿，不改任何状态——命名规约 check- 前缀）；默认 advisory（exit 0 出报告），
//   --strict 时越界件非空 exit 1（供门禁化调用方使用）；plan 不可读 exit 2（fail-loud，不静默放行）。
//   文件匹配按路径边界（f===df / 声明作目录前缀 / 部分路径尾段对齐）——双向 includes 已废，跨边界子串不算命中；
//   白名单豁免：workflow/ 台账（intents/specs/plans/incidents/INDEX）、.agents/confirmations.jsonl、
//   .agents/confirmations.d/ 分片、package-lock.json——闭环随行件不算越界。
//   职责边界（issue #104）：本件 = 本地预览（工作区 / --base / --staged 三种口径）；推送面硬门 =
//   check-scope-range（old..new 一次推送的范围）；关单硬门 = stage-gates.scopeGate（自 plan 的 approved 提交起）。
// 测试面 2026-10-28 随引擎减重退役，2026-12-07 于 tests/check-scope.test.mjs 重建（issue #105）
// 用法：flow-kit run check-scope.mjs workflow/plans/<name>.md [--base <sha>|--staged] [--strict] [--root <dir>]
//   默认比对工作区（含未跟踪，git status --porcelain 口径）；--base <sha> 比对 sha..HEAD 已提交变更；
//   --staged 仅比对暂存区。
// 沿革：2026-10-09 立档（缺口实证=检查 8 单向交集不拦夹带）。
import fs from 'node:fs';
import { readJsonSync } from './json-file.mjs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// 声明文件提取——与 check-loop 检查 8 同节同正则（改动面|任务拆解|改动方案），另加扩展名白名单
// （过滤 v1.2.2 之类版本号伪 token：无目录且扩展名不在清单内则弃）
// 2026-11-09 抽为导出函数：推送级对账 check-scope-range.mjs 复用，正则单源不复制第三份。
// 2026-11-10 修：①原先每行只取首个路径（`line.match`），一行并列两三个文件时后续文件全成「未声明」——
//   推送实证（2026-11-10 incident：同行并列 `…Detail.cs` / `…DbContext.cs`，仅首个被声明）被判越界；
//   ②补扫「验证计划」节——新增测试文件常只在该节点名
//   （推送实证：某 incident 只在验证计划点名 `…Tests.cs`），
//   计划点名即算声明，产品面判据本身不放宽。
// 2026-11-16 修：③补扫「验证方式」节——节名双名并存（_TEMPLATE.md 存量「验证方式」/ fill-plan 生成「验证计划」），新测试文件也有只在该节点名的面。
// 2026-11-16 修：④节标题容忍编号前缀（issue #56 装户实证：「## 2. 改动面」解析静默失效，声明 0 → --strict 拦推）——
//   模型产出 plan 常带编号章节，机读统一容忍 `数字[.、)]` 前缀；解析为 0 时出账提示（见 main 输出），不再静默。
export const KNOWN_EXT = new Set(['.md', '.mjs', '.js', '.ts', '.json', '.txt', '.cs', '.csproj', '.sln', '.vue', '.ps1', '.sh', '.yml', '.yaml', '.sql', '.cjs']);
export function extractDeclared(planAbs) {
  const declared = [];
  const lines = fs.readFileSync(planAbs, 'utf8').split(/\r?\n/);
  let inSec = false;
  for (const line of lines) {
    if (/^##\s+(?:\d+[.、)]\s*)?(改动面|任务拆解|改动方案|验证计划|验证方式|Scope|Changes|Tasks|Verification)/i.test(line)) { inSec = true; continue; }
    if (inSec && /^##\s+/.test(line)) { inSec = false; continue; }
    if (!inSec) continue;
    for (const m of line.matchAll(/([a-zA-Z0-9._\/\\-]+\.[a-zA-Z0-9]+)/g)) {
      const tok = m[1].replace(/\\/g, '/');
      const ext = tok.slice(tok.lastIndexOf('.'));
      if (tok.includes('/') || KNOWN_EXT.has(ext.toLowerCase())) declared.push(tok);
    }
  }
  return declared;
}

// 白名单与宽松匹配规则同为共享常量（check-scope-range 复用，口径单源）
// 2026-11-10 扩容（推送实证：L1 关单单笔提交恒判越界，与 new-task.md §L1「plan(done) + 代码 + 确认分片 +
// verify 凭证同一笔入库」互斥）：按 AGENTS.md「引擎面豁免 / wiki 豁免」口径补三类非产品面——
//   ① 引擎面：.agents/ 全部、.zcode/、.githooks/、宿主适配目录、azure-pipelines.yml、根 AGENTS.md；
//   ② 台账与凭证：workflow/ 根级台账（delegations.md / regression-checklist.md / reviews.md / papercuts.md /
//      metrics.md / verify-evidence.md）、其 .d/ 月度分片、本机证据目录 workflow/evidence/（gitignore 排除）；
//   ③ wiki 知识文档（内容调整同享豁免；删除 wiki 文件仍须单独指令，不由此门放开）。
// 产品面（backend / frontend/src / tests / 数据维护 SQL）判据不变：改了未声明仍 hard。
// 2026-12-07 扩容（issue #103）：引擎面补根 .gitignore——kit 托管块（flow-kit ignores）由升级批次合并写入，
//   与真 plan 同范围推送时不必再由 plan 声明。仅根级（^ 锚定，与 AGENTS\.md$ 同理）：子目录 .gitignore 照旧须声明。
export const WHITELIST_RE = /^(?:workflow\/(?:intents|specs|plans|incidents)\/|workflow\/INDEX\.md$|workflow\/[^/]+\.md$|workflow\/[^/]+\.d\/|workflow\/evidence\/|wiki\/|\.agents\/|\.zcode\/|\.githooks\/|\.opencode\/|\.trae\/|\.codebuddy\/|\.qwen\/|azure-pipelines\.yml$|AGENTS\.md$|package-lock\.json$|\.gitignore$|package\.json$)/;
// 2026-12-07 扩容（issue #103，owner 拍板）：引擎面补根 package.json——AGENTS.md「引擎面」文字早已列它，而门禁只放行
//   根 package-lock.json（只放行锁文件不放行清单说不通）。同样仅根级：子目录 package.json（workspace 成员）照旧须声明。
// kit 托管件同享白名单豁免（2026-12-07，issue #103）：manifest.files 的键是安装器写入 / 认领的引擎面文件全集，
// 静态名单列不全（CLAUDE.md、.mcp.json、.devcontainer/ 等宿主适配与根配置）。升级批次改这些文件时与真 plan
// 同范围推送，不再要求 plan 声明。无 manifest（未装 kit）/ 不可解析 → 只剩静态白名单（多拦不少拦）。
// 只认整路径相等：manifest 键是相对项目根的正斜杠路径（读法同 pipeline-run.mjs manifestPristine）。
const MANIFEST_REL = '.agents/install-manifest.json';

/** 项目根 root 的白名单判定：静态 WHITELIST_RE ∪ manifest.files 登记的 kit 托管件。 */
export function loadWhitelist(root) {
  let managed = [];
  try {
    managed = Object.keys(readJsonSync(path.join(root, MANIFEST_REL)).files || {});
  } catch {
    // 无 manifest / 不可解析：按未装 kit 处理
  }
  const kitManaged = new Set(managed);
  return (f) => WHITELIST_RE.test(f) || kitManaged.has(f);
}

// 路径边界匹配（scope-boundary）：相等 / 声明作为目录前缀（含部分路径尾段对齐）。
// 不再用双向子串包含——`foo-x.cs` 含子串 `x.cs` 这类跨边界误判会让越界件漏报。
export const matches = (f, df) =>
  f === df || f.endsWith(`/${df}`) || f.startsWith(`${df}/`) || f.includes(`/${df}/`);
const norm = (p) => p.replace(/\\/g, '/');

// plan 文档路径（承诺来源）：workflow/plans/ 下的 .md；INDEX 索引与 _TEMPLATE.md 模板不算。
// check-scope-range（推送面）与 stage-gates.scopeGate（关单面，issue #104）共用。
export const isPlanDoc = (f) => /^workflow\/plans\/.+\.md$/i.test(f) && !f.endsWith('/INDEX.md') && path.basename(f) !== '_TEMPLATE.md';

// 对账算术（单源）：越界件 = 改了未声明且不在白名单（调用方可传 L0 豁免集，推送面 / 关单面用）；
// 未落件 = 声明未变更。入参出参都是正斜杠相对路径。check-scope 本地预览、check-scope-range 推送面、
// stage-gates.scopeGate 关单面共用，防三处口径漂移。
export function reconcile(changed, declared, { whitelisted, l0Exempt = new Set() } = {}) {
  const outOfScope = changed.filter((f) => !l0Exempt.has(f) && !whitelisted(f) && !declared.some((df) => matches(f, df)));
  const notLanded = declared.filter((df) => !changed.some((f) => matches(f, df)));
  return { outOfScope, notLanded };
}

function main() {
const args = process.argv.slice(2);
let planRel = '', base = '', staged = false, strict = false, rootArg = '';
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--base') base = args[++i] || '';
  else if (a === '--staged') staged = true;
  else if (a === '--strict') strict = true;
  else if (a === '--root') rootArg = args[++i] || '';
  else if (!planRel && !a.startsWith('--')) planRel = a;
}
const ROOT = path.resolve(rootArg || process.env.FLOW_KIT_PROJECT_ROOT || process.cwd());
if (!planRel) { console.error('用法: flow-kit run check-scope.mjs workflow/plans/<name>.md [--base <sha>|--staged] [--strict] [--root <dir>]'); process.exit(2); }
const planAbs = path.isAbsolute(planRel) ? planRel : path.join(ROOT, planRel);
// 2026-12-07 修（issue #105）：读不到即 exit 2——不存在、路径是目录、文件被占用都算「不可读」。
// 原先只判存在性，目录 / 占用下 readFileSync 异常逃逸成 exit 1，与 --strict 的「越界」退出码无法区分。
let declared;
try { declared = extractDeclared(planAbs); }
catch { console.error(`plan 不可读: ${planRel}`); process.exit(2); }

const git = (gitArgs, opts = {}) => spawnSync('git', gitArgs, { cwd: ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, ...opts });
let changed = [];
if (base) {
  const r = git(['diff', '--name-only', `${base}..HEAD`]);
  if (r.status !== 0) { console.error(`git diff 失败: ${r.stderr}`); process.exit(2); }
  changed = r.stdout.split(/\r?\n/).filter(Boolean);
} else if (staged) {
  const r = git(['diff', '--name-only', '--cached']);
  if (r.status !== 0) { console.error(`git diff 失败: ${r.stderr}`); process.exit(2); }
  changed = r.stdout.split(/\r?\n/).filter(Boolean);
} else {
  // 工作区口径：status --porcelain -uall（含未跟踪且逐文件展开——默认折叠成 `?? dir/` 会把整个新目录误判越界）
  const r = git(['status', '--porcelain', '-uall']);
  if (r.status !== 0) { console.error(`git status 失败: ${r.stderr}`); process.exit(2); }
  changed = r.stdout.split(/\r?\n/).filter(Boolean).map((l) => {
    const body = l.slice(3);
    const ren = body.match(/.* -> (.*)$/); // 重命名取新路径
    return (ren ? ren[1] : body).trim().replace(/^"(.*)"$/, '$1');
  });
}

const whitelisted = loadWhitelist(ROOT);
const { outOfScope, notLanded } = reconcile(changed.map(norm), declared, { whitelisted });

console.log(`▶ check-scope（plan 改动面 ↔ git 变更对账）: ${planRel}`);
console.log(`  声明 ${declared.length} ｜ 变更 ${changed.length}${base ? `（${base}..HEAD）` : staged ? '（staged）' : '（工作区）'}`);
if (!declared.length) console.log('  ⚠ 声明 0：未解析到任何声明路径——核对改动面/任务拆解/改动方案/验证计划/验证方式节是否存在（编号前缀如「## 2. 改动面」已容忍，命中 0 多为节名漂移或整节缺失）');
if (outOfScope.length) {
  console.log('  越界件（改了未声明）:');
  outOfScope.forEach((f) => console.log(`    - ${f}`));
}
if (notLanded.length) {
  console.log('  未落件（声明未变更）:');
  notLanded.forEach((f) => console.log(`    - ${f}`));
}
if (!outOfScope.length && !notLanded.length) console.log('  双向对齐 ✅');
else if (!strict) console.log('  （advisory 报告——--strict 时越界件即 fail）');

if (strict && outOfScope.length) process.exit(1);
process.exit(0);
}

// 直接执行才跑 CLI；被 check-scope-range.mjs import 时只取共享函数/常量
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main();
}
