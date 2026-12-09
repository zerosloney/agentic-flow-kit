#!/usr/bin/env node
// check-scope-range.mjs — 推送范围（old..new）级 plan 改动面对账（2026-11-09 建，check-scope 的推送执法版）
// 用途：pre-push 对一次推送的整段 commit 范围对账——收集范围内新增/修改的 workflow/plans/*.md，
//   并集提取各 plan 声明文件（extractDeclared 与 check-scope.mjs 单源复用），与范围 diff 对账。
// 语义与红线：只读裁决（判红绿，不改任何状态）。
//   - 只判越界方向（改了未声明）= hard；未落件（声明未改）仅 advisory 打印——多任务合推时声明先行、
//     代码后推是合法节奏，硬判未落件必误报。
//   - 范围内无 plan 新增/修改 → skip（exit 0）：该推送不携带新承诺，沿用提交时刻 check-confirm-order 执法。
//     模板不算 plan（2026-12-07 修，issue #103）：workflow/plans/_TEMPLATE.md 不进 plan 集——其示例路径会被 extractDeclared 抽成「声明」，升级批次（改模板）被当成带 plan 的推送，根 .gitignore 等非白名单件被误判越界硬拦。
//     例外（2026-11-23，issue #79）：范围内 plan 随关单归档（`git mv` 到 workflow/archive/<月>/plans/）时，
//     本段确有 plan（终态），按「已承诺」skip——不再打「无 plan 变更」盲面 advisory（原实现只看 HEAD 存活路径）。
//   - 盲面封堵（2026-11-10）：skip 前补 advisory——范围含产品面改动（判据单源复用 verify-scope.mjs
//     PRODUCT_FACES/classifyFace，再扣 AGENTS.md 引擎面：.agents/.zcode/.githooks/宿主适配/workflow/wiki/
//     根 package.json/azure-pipelines.yml）且无 intent/spec 立档变更 → 打警告，exit 码不变、--strict 不升硬。
//     事故线豁免（降级口径）：范围内有 incident 立档（非 INDEX 计数）变更 → 警告降级为提示——事故线合法无 plan。
//     L0 豁免（降级口径，2026-11-11）：产品件全部来自 L0 极简道提交 → 警告降级为提示——L0 合法无 plan。
//   - L0 极简道豁免（2026-11-11）：越过界对账同样认 L0。逐提交读消息，含非空 `L0: <判据>` 行且该提交
//     产品路径 ≤5（判据单源复用 check-confirm-order.mjs：l0JudgementFromText / isProductPath / L0_MAX）
//     → 该提交的产品路径不进越界集。缺失此通道时「plan 提交 + L0 提交」合推会把 L0 产品件判越界，
//     --strict 直接拦推（L0 本就合法无 plan）。合并提交不给豁免（提交时刻 isMergeLike 同样跳过 L0 判定）。
//     豁免按文件计且须独占：文件另被非 L0 提交（含合并提交）碰过即失豁免，防越界件搭 L0 便车。
//   - 合并提交的机械合并产物豁免（2026-12-09，issue #109）：combined diff 的「与所有父都不同」会把双侧都改过、
//     无冲突自动合并出来的件一并算作本范围改动——两侧改动在各自分支已对账，不是这笔合并的人工改动，入集即被
//     误判越界（feature 合入 develop 后推送被 --strict 拦推实证）。改判：与 git merge-tree 重放的机械合并结果
//     逐字节相同的件不入集；有差异的件（冲突解决 / 合并时顺手改动）照常入集，不给豁免。
//     须 git ≥ 2.38（merge-tree --write-tree）；更老 git 与章鱼合并（≥3 父）不豁免，沿旧口径全入集。
//   - plan 在工作区不可读 → exit 2（fail-loud，不静默放行；推送范围内改过的 plan 应已在工作区）。
//     例外：范围内 plan 被后续提交删除/更名（HEAD 不存在）→ 按「删除的 plan 不构成承诺来源」跳过并出账，
//     不判 exit 2（否则含 `git mv` plan 的分支永远推不上去；2026-11-16 实证）。
//   - old 全零（新分支首推）→ skip（exit 0）：范围判不出时不把整段历史误判越界。
//   - --strict 时越界件非空 exit 1；默认 advisory（exit 0 出报告）。
// 白名单（静态正则 ∪ manifest 托管件，loadWhitelist）与宽松匹配规则与 check-scope.mjs 单源（import 复用，不复制）。
// 用法：flow-kit run check-scope-range.mjs <oldSha> <newSha> [--strict] [--root <dir>]
//   职责边界（issue #104）：本件 = 推送面硬门；关单硬门 = stage-gates.scopeGate（自 plan 的 approved 提交起，范围采集复用本件 rangeChanges）；本地预览 = check-scope.mjs。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { extractDeclared, isPlanDoc, loadWhitelist, reconcile } from './check-scope.mjs';
import { classifyFace } from './verify-scope.mjs';
import { L0_MAX, isProductPath, l0JudgementFromText } from '../hooks/check-confirm-order.mjs';

// 范围变更集采集（推送面 / 关单面共用单源，issue #104 抽出）：oldSha..newSha 首父链逐提交取改动并集
// + L0 豁免集。两次 git log 取代逐提交 rev-list / diff-tree（N=200 实测 12870ms → 139ms，逐文件等价）：
// 普通提交取全量改动；合并提交取 combined diff（--diff-merges=combined，只出「与所有父都不同」的件），
// 被合入分支带来的文件天然不入集，再扣掉与机械三方合并结果相同的件（issue #109，见文件头口径）——只留
// 冲突解决 / 合并时顺手改动。返回 { changed, l0Exempt, error }；error 非空 = git 失败
// stderr（调用方 fail-loud exit 2）。
export function rangeChanges(root, oldSha, newSha) {
  const norm = (p) => p.replace(/\\/g, '/');
  const gitOut = (args) => spawnSync('git', ['-c', 'core.quotepath=off', ...args], { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  const range = `${oldSha}..${newSha}`;
  const log = gitOut(['log', '--first-parent', '--reverse', '--diff-merges=combined', '--name-only', '--no-renames', '--format=%x1e%H %P', range]);
  if (log.status !== 0) return { changed: [], l0Exempt: new Set(), error: `check-scope-range: git log 失败: ${log.stderr}` };
  const msgs = gitOut(['log', '--first-parent', '--reverse', '--format=%x1e%H%x00%B', range]);
  if (msgs.status !== 0) return { changed: [], l0Exempt: new Set(), error: `check-scope-range: git log 失败: ${msgs.stderr}` };
  const msgBySha = new Map();
  for (const rec of msgs.stdout.split('\x1e').filter((r) => r.trim())) {
    const cut = rec.indexOf('\x00');
    if (cut > 0) msgBySha.set(rec.slice(0, cut).trim(), rec.slice(cut + 1));
  }
  const changedSet = new Set();
  const l0ExemptSet = new Set();
  const nonL0Touched = new Set();
  for (const block of log.stdout.split('\x1e').filter((r) => r.trim())) {
    const lines = block.split(/\r?\n/);
    const [sha, ...parentShas] = lines[0].trim().split(/\s+/);
    let files = lines.slice(1).map((l) => l.trim()).filter(Boolean).map(norm);
    // 合并提交只留人工改动件（口径见文件头「机械合并产物豁免」，issue #109）：merge-tree 重放机械合并，
    // 与合并提交的树 diff-tree 出「有差异的路径」；git < 2.38 不支持 merge-tree --write-tree（退出码非 0/1、
    // 首行非树 OID）→ 不豁免，全入集，不报错。
    if (parentShas.length === 2 && files.length) {
      const auto = gitOut(['merge-tree', '--write-tree', ...parentShas]);
      const autoTree = auto.stdout.split(/\r?\n/, 1)[0].trim();
      if ((auto.status === 0 || auto.status === 1) && /^[0-9a-f]{40,64}$/.test(autoTree)) {
        const manual = gitOut(['diff-tree', '-r', '--name-only', '--no-renames', autoTree, sha]);
        if (manual.status === 0) {
          const authored = new Set(manual.stdout.split(/\r?\n/).filter(Boolean).map(norm));
          files = files.filter((f) => authored.has(f));
        }
      }
    }
    for (const f of files) changedSet.add(f);
    // 合并提交不适用 L0（提交时刻 isMergeLike 会让 check-confirm-order 整条跳过，豁免本就未被授予）
    let granted = false;
    if (parentShas.length === 1) {
      const l0 = l0JudgementFromText(msgBySha.get(sha));
      const products = files.filter(isProductPath);
      granted = Boolean(l0) && products.length > 0 && products.length <= L0_MAX;
      if (granted) for (const p of products) l0ExemptSet.add(p);
    }
    // 同一文件被任一非 L0 提交（含合并提交）碰过即失豁免——防越界件搭同范围另一笔 L0 提交的便车
    if (!granted) for (const f of files) nonL0Touched.add(f);
  }
  for (const f of nonL0Touched) l0ExemptSet.delete(f);
  return { changed: [...changedSet], l0Exempt: l0ExemptSet, error: '' };
}

function main() {
const args = process.argv.slice(2);
let oldSha = '', newSha = '', strict = false, rootArg = '';
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--strict') strict = true;
  else if (a === '--root') rootArg = args[++i] || '';
  else if (!oldSha && !a.startsWith('--')) oldSha = a;
  else if (!newSha && !a.startsWith('--')) newSha = a;
}
const ROOT = path.resolve(rootArg || process.env.FLOW_KIT_PROJECT_ROOT || process.cwd());
if (!oldSha || !newSha) { console.error('用法: flow-kit run check-scope-range.mjs <oldSha> <newSha> [--strict] [--root <dir>]'); process.exit(2); }

if (/^0+$/.test(oldSha)) {
  console.log('▶ check-scope-range：old 全零（新分支首推），范围判不出——skip');
  process.exit(0);
}

const { changed, l0Exempt: l0ExemptSet, error } = rangeChanges(ROOT, oldSha, newSha);
if (error) { console.error(error); process.exit(2); }

// 盲面封堵（2026-11-10）辅助判定（只服务下方 skip 路径的 advisory，不改越界对账）：
//   - 引擎面 = AGENTS.md 引擎面豁免清单 + wiki 豁免：其变更不算产品面，纯引擎面推送不触警告。
//     PRODUCT_FACES 的后缀兜底（.cs/.sql 等）会把 wiki/数据维护 SQL 判进 backend 面——引擎面剔除优先，防纯 wiki 推送误警。
//   - intent/spec 立档：workflow/{intents,specs} 下的 .md（INDEX 计数不算——目录索引维护不构成「有计划」）。
//   - incident 立档：workflow/incidents 下的 .md（INDEX 计数不算——防搭车豁免）。
const ENGINE_FACE_RE = /^(?:\.agents|\.zcode|\.githooks|\.opencode|\.trae|\.codebuddy|\.qwen|wiki|workflow)\//i;
const ENGINE_FILE_RE = /^(?:azure-pipelines\.yml|package\.json)$/i;
const isIntentSpecDoc = (f) => /^workflow\/(?:intents|specs)\/.+\.md$/i.test(f) && !f.endsWith('/INDEX.md');
const isIncidentDoc = (f) => /^workflow\/incidents\/.+\.md$/i.test(f) && !f.endsWith('/INDEX.md');

// 范围内新增/修改的 plan（删除的 plan 不构成承诺来源；plans 目录外不看；_TEMPLATE.md 是模板不是承诺来源）
const plansInRangeAll = changed.filter(isPlanDoc);
// 2026-11-16 修（plan 更名实证）：范围内 plan 被后续提交删除/更名（`git mv` 逐提交取 diff-tree 且
// --no-renames，产 D old + A new）时，old 路径在 HEAD 已不存在——原实现直接 exit 2 fail-loud，
// 含 plan 更名的分支此后永远推不上去。上方注释已声明「删除的 plan 不构成承诺来源」，此处按同口径
// 过滤 HEAD 不存在的路径；**存活的 plan 仍逐份读取**，读不到照样 exit 2（fail-loud 不放宽）。
const plansInRange = plansInRangeAll.filter((f) => fs.existsSync(path.join(ROOT, f)));
const gone = plansInRangeAll.filter((f) => !plansInRange.includes(f));
if (gone.length) {
  console.log(`▶ check-scope-range：范围内 ${gone.length} 份 plan 已在后续提交删除/更名，不作承诺来源：${gone.join('、')}`);
}
if (!plansInRange.length) {
  // 关单即归档（2026-11-23，issue #79）：confirm-doc 落终态后把 plan `git mv` 到
  // workflow/archive/<月>/plans/，HEAD 侧 workflow/plans/ 旧路径消失。此时范围**确有 plan**
  // （终态承诺），与「范围内压根没有 plan」是两回事——前者按已承诺 skip，盲面 advisory 只对后者。
  // 用同范围归档路径落盘区分「被删除」（放弃，仍走下方 skip + advisory）与「被归档」（关单）。
  const archived = gone.filter((f) => {
    const base = path.basename(f);
    return changed.some((c) => /^workflow\/archive\/[^/]+\/plans\//i.test(c) && path.basename(c) === base);
  });
  if (archived.length) {
    console.log(`▶ check-scope-range：范围内 ${archived.length} 份 plan 已随关单归档，按已承诺处理——skip`);
    process.exit(0);
  }
  console.log('▶ check-scope-range：推送范围无 plan 新增/修改——skip（提交时刻顺序门已执法）');
  // 盲面封堵：范围零 plan 变更 ≠ 范围无事——多提交无 plan 合推可整段夹带产品面改动（提交时刻
  // check-confirm-order 只看单条提交，原样静默 skip 即漏过）。只补 advisory：打印不拦截，exit 码不变，
  // --strict 不升硬（与既有「未落件仅 advisory」同级）。产品面判据单源复用 verify-scope.mjs
  // PRODUCT_FACES（backend/frontend 面 match，含 tests/、scripts/verify/backend/ 与后缀兜底）。
  const productFace = classifyFace(changed).matched.filter((f) => !ENGINE_FACE_RE.test(f) && !ENGINE_FILE_RE.test(f));
  if (productFace.length && !changed.some(isIntentSpecDoc)) {
    const l0Face = productFace.filter((f) => l0ExemptSet.has(f));
    const restFace = productFace.filter((f) => !l0ExemptSet.has(f));
    if (changed.some(isIncidentDoc)) {
      // 事故线豁免（降级口径）：有 incident 立档 → 产品改动按事故线处理（合法无 plan），不要求回填
      // plan；降级为提示而非完全静默——立档与产品改动无关的搭车推送仍留观察面。
      console.log('⚠（降级）推送含产品面改动且范围内无 plan 变更——范围内有 incident 立档，按事故线豁免；advisory 不拦截');
    } else if (restFace.length === 0) {
      // L0 豁免（降级口径）：产品件全部来自满足 trailer + ≤5 的 L0 提交——L0 合法无 plan，
      // 与事故线同级降级为提示；混入非 L0 产品件时仍走下方回填警告。
      console.log('⚠（降级）推送含产品面改动且范围内无 plan 变更——产品件全部来自 L0 极简道提交，按 L0 豁免；advisory 不拦截');
    } else {
      console.log('⚠ 推送含产品面改动但范围内无 plan 变更——若属计划外改动请先回填 plan（事故线 incident / L0 极简道除外）；本警告 advisory，不拦截');
    }
    console.log(`  产品面件 ${productFace.length}${l0Face.length ? `（其中 L0 豁免 ${l0Face.length}）` : ''}：${productFace.join('、')}`);
  }
  process.exit(0);
}

const declared = [];
const plansWithNoDecl = []; // 逐 plan 记解析 0（issue #56 补充建议「本 plan」口径：多 plan 合推时单份静默 0 也要出账）
for (const rel of plansInRange) {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) { console.error(`check-scope-range: plan 不可读: ${rel}`); process.exit(2); }
  const own = extractDeclared(abs);
  if (!own.length) plansWithNoDecl.push(rel);
  declared.push(...own);
}

// L0 极简道提交的产品路径不进越界集（提交时刻已由 check-confirm-order 豁免 A 放行，推送侧同口径）。
const whitelisted = loadWhitelist(ROOT);
const { outOfScope, notLanded } = reconcile(changed, declared, { whitelisted, l0Exempt: l0ExemptSet });

console.log(`▶ check-scope-range（推送范围 plan 改动面对账）: ${oldSha.slice(0, 8)}..${newSha.slice(0, 8)}`);
console.log(`  范围 plan ${plansInRange.length} 份（${plansInRange.join('、')}）｜ 声明 ${declared.length} ｜ 变更 ${changed.length}${l0ExemptSet.size ? ` ｜ L0 豁免 ${l0ExemptSet.size}` : ''}`);
if (plansInRange.length && !declared.length) console.log('  ⚠ 声明 0：范围内 plan 未解析到任何声明路径——核对节名（编号前缀如「## 2. 改动面」已容忍，命中 0 多为节名漂移或整节缺失）');
for (const rel of plansWithNoDecl) console.log(`  ⚠ 声明 0：${rel} 未解析到任何声明路径——核对节名（多 plan 合推时单份静默 0 会让其点名产品件走越界硬判）`);
if (outOfScope.length) {
  console.log('  越界件（推送改了但范围内 plan 未声明）:');
  outOfScope.forEach((f) => console.log(`    - ${f}`));
}
if (notLanded.length) {
  console.log('  未落件（声明未变更，advisory——多任务合推不硬判）:');
  notLanded.forEach((f) => console.log(`    - ${f}`));
}
if (!outOfScope.length && !notLanded.length) console.log('  双向对齐 ✅');
else if (!outOfScope.length) console.log('  越界方向干净 ✅（未落件仅 advisory）');
else if (!strict) console.log('  （advisory 报告——--strict 时越界件即 fail）');

if (strict && outOfScope.length) process.exit(1);
process.exit(0);
}

// 直接执行才跑 CLI；被 stage-gates.mjs import 时只取共享函数
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main();
}
