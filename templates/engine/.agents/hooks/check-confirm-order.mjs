#!/usr/bin/env node
// 先确认后改代码（2026-11-03 建）。2026-11-08 档 2-D：接线自 .githooks/pre-commit 位移到
// .githooks/commit-msg（规则校验之后）——pre-commit 时点读不到提交消息，豁免 A 的 L0 trailer
// 必须在消息可见的时点执法；commit-msg 时点合并状态文件（MERGE_HEAD / SQUASH_MSG）已落盘。
// 提交时刻的顺序信号：暂存了产品路径时，每条路径必须出现在「本次提交能看见」的
// workflow/plans 正文里，且该 plan 状态为 approved。
//   看得见 = 已暂存用暂存 blob；否则用 HEAD；未跟踪的工作区文件不算（AI 可自写 approved 不留 git 痕迹）。
//   done 的历史 plan 不算覆盖（否则旧 plan 里出现过的路径永远放行）；豁免 B（L1 同笔关单）：
//   覆盖性 plan 文件本身与产品路径同批暂存时 done 亦可（plan(done)+代码+确认分片+凭证一笔入库；分笔提交时首笔 plan 是 approved，走常规覆盖）。
//   draft 不算。工作区已改成 approved 但没暂存、HEAD 仍是 draft，也不算。
// 豁免 A（L0 极简道）：消息体含非空 `L0: <判据>` 行（argv[2] = commit-msg 传入的消息文件）
//   且暂存产品文件 ≤5（2026-11-10 档二：3→5）→ 放行，judgments 落账记 L0 计数；无消息文件参数时豁免不生效（fail-closed）。
//   2026-12-13 收紧（BACKLOG #81）：含测试面 / 新增文件 / 新增 export 行一律不授 L0（判据单源 new-task.md §L0）。
// 合并 / squash / rebase / cherry-pick 跳过：那是在收已经写过的树，不在这里重判顺序。
//   合并的识别优先看 `--merge`，再看状态文件。
// 产品路径单源 = .agents/config/project-faces.json（faces.mjs，四面 ui/code/tests/data）：
// 未配置 → 全触发（任何暂存文件都算产品面）；配置后只认列出的前缀；配置错误 → fail-closed（exit 2）。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { LEDGER_REL } from '../scripts/judgment-ledger.mjs';
import { faceOf, isProductPath as faceIsProductPath, loadFaces } from '../scripts/faces.mjs';

let FACES = null;
let FACES_ERROR = null;
try {
  FACES = loadFaces();
} catch (e) {
  FACES_ERROR = e.message;
}

// L0 极简道产品文件上限（2026-11-10 档二放宽：3→5；口径单源 new-task.md §L0）
// 2026-11-11 export：check-scope-range 复用同一上限做推送范围豁免（判据不复制）。
export const L0_MAX = 5;

export function isProductPath(rel) {
  // 配置错误由 main 以 exit 2 阻断；此处保守返回 true，避免调用方（collectStagedCoverage）误放行。
  if (!FACES) return true;
  return faceIsProductPath(FACES, rel);
}

export function statusOf(text) {
  if (!text) return '';
  const fm = String(text).match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fm) return '';
  const m = fm[1].match(/^状态:\s*(\S+)/m);
  return m ? m[1].trim() : '';
}

// 覆盖性 plan 过滤（2026-11-09 抽 export：check-commit-plan-ref 复用同判据——消息短名校验的覆盖集来源）。
// approved 照旧；done 仅当 plan 文件本身在同批暂存（豁免 B，L1 同笔关单）。
export function coveringDocs(docs, staged = new Set()) {
  return docs.filter((d) => d.text
    && (d.status === 'approved' || (d.status === 'done' && staged.has(d.rel))));
}

// 覆盖判定的路径匹配按路径段边界：`src/a/b.css` 不得覆盖 `src/a/b.cs`，
// `vendor/src/a.js` 也不得覆盖 `src/a.js`（includes 的子串误判）。允许 `./` 前缀；
// 右边界额外允许句末 `.`（`Modified src/a.js.`），但 `.bak` 仍算同一路径前缀。
export function mentionsPath(text, p) {
  if (typeof text !== 'string' || !p) return false;
  const esc = String(p).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const boundary = '[^A-Za-z0-9._/\\\\-]';
  const right = `(?=$|${boundary}|\\.(?![A-Za-z0-9._/\\\\-]))`;
  return new RegExp(`(?:^|${boundary})(?:\\./)?${esc}${right}`).test(text);
}

// 关单归档路径 → 活跃路径映像（2026-12-05 BACKLOG #68）：关单时 confirm-doc 把刚落终态的
// plan/incident `git mv` 到 workflow/archive/<终态月>/<类型>/，而 approved plan 正文写的是活跃路径
// （归档发生在批准之后，归档路径永远写不进正文）。归档件就是正文列过的那一份，按活跃路径参与覆盖
// 判定。月份目录任意一级；类型限四类文档目录；其它路径（含 archive 根 README）返回 ''（不映射）。
export function activePathOf(p) {
  if (typeof p !== 'string' || !p) return '';
  const rel = p.replace(/\\/g, '/').replace(/^\.\//, '');
  const m = rel.match(/^workflow\/archive\/[^/]+\/(intents|specs|plans|incidents)\/([^/]+\.md)$/);
  return m ? `workflow/${m[1]}/${m[2]}` : '';
}

/** @param {string[]} paths @param {{rel:string,status:string,text:string}[]} docs @param {Set<string>} staged */
export function decide(paths, docs, staged = new Set()) {
  const covers = coveringDocs(docs, staged);
  const uncovered = paths.filter((p) => {
    const active = activePathOf(p);
    return !covers.some((d) => mentionsPath(d.text, p) || (active !== '' && mentionsPath(d.text, active)));
  });
  return { uncovered };
}

function git(args, extra = {}) {
  return spawnSync('git', ['-c', 'core.quotepath=off', ...args], {
    maxBuffer: 64 * 1024 * 1024,
    ...extra,
  });
}

function gitText(args) {
  const r = git(args, { encoding: 'utf8' });
  return { status: r.status, stdout: String(r.stdout || '') };
}

function gitPathExists(rel) {
  const r = gitText(['rev-parse', '--git-path', rel]);
  const p = r.status === 0 ? r.stdout.trim() : '';
  return Boolean(p && fs.existsSync(p));
}

function parseLs(stdout, kind) {
  const map = new Map();
  for (const line of stdout.split('\n')) {
    if (!line) continue;
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const meta = line.slice(0, tab).split(' ');
    const rel = line.slice(tab + 1).replace(/\\/g, '/');
    const sha = kind === 'index' ? meta[1] : meta[2];
    if (sha && rel.endsWith('.md')) map.set(rel, sha);
  }
  return map;
}

function catBatch(shas) {
  const unique = [...new Set(shas)];
  const out = new Map();
  if (unique.length === 0) return out;
  const run = git(['cat-file', '--batch'], { input: Buffer.from(`${unique.join('\n')}\n`) });
  if (run.status !== 0 || !run.stdout) return out;
  const buf = run.stdout;
  let off = 0;
  while (off < buf.length) {
    const nl = buf.indexOf(0x0a, off);
    if (nl < 0) break;
    const parts = buf.slice(off, nl).toString('utf8').split(' ');
    if (parts.length < 3 || parts[1] === 'missing') {
      off = nl + 1;
      continue;
    }
    const size = Number(parts[2]);
    const start = nl + 1;
    out.set(parts[0], buf.slice(start, start + size).toString('utf8'));
    off = start + size + 1;
  }
  return out;
}

function walkPlans(dir, acc) {
  if (!fs.existsSync(dir)) return acc;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = path.join(dir, ent.name).replace(/\\/g, '/');
    if (ent.isDirectory()) walkPlans(rel, acc);
    else if (ent.name.endsWith('.md')) acc.push(rel);
  }
  return acc;
}

function visibleDocs(stagedSet) {
  const indexMap = parseLs(gitText(['ls-files', '-s', '--', 'workflow/plans']).stdout, 'index');
  const headMap = parseLs(gitText(['ls-tree', '-r', 'HEAD', '--', 'workflow/plans']).stdout, 'head');
  const onDisk = walkPlans('workflow/plans', []);
  const wanted = new Map();
  // 只认 git 索引 / HEAD 的 blob：未跟踪的 plan 可被 AI 自写 approved 且不留下 git 痕迹，
  // 不构成覆盖锚点；它们只经 onDisk 进 hints，提示「工作区 approved 但本次提交看不见」。
  for (const rel of new Set([...indexMap.keys(), ...headMap.keys()])) {
    if (!rel.startsWith('workflow/plans/')) continue;
    if (stagedSet.has(rel) && indexMap.has(rel)) wanted.set(rel, indexMap.get(rel));
    else if (headMap.has(rel)) wanted.set(rel, headMap.get(rel));
  }
  const blobs = catBatch([...wanted.values()]);
  const docs = [];
  for (const [rel, sha] of wanted) {
    const text = blobs.get(sha);
    if (text == null) continue;
    docs.push({ rel, status: statusOf(text), text });
  }
  return { docs, onDisk };
}

function hints(uncovered, docs, onDisk) {
  const draftHits = [];
  const unstagedApproved = [];
  for (const rel of onDisk) {
    let text = '';
    try { text = fs.readFileSync(rel, 'utf8'); } catch { continue; }
    if (!uncovered.some((p) => mentionsPath(text, p))) continue;
    const st = statusOf(text);
    if (st === 'draft') draftHits.push(rel);
    if (st === 'approved') {
      const visible = docs.find((d) => d.rel === rel);
      if (!visible || visible.status !== 'approved') unstagedApproved.push(rel);
    }
  }
  return { draftHits, unstagedApproved };
}

// 豁免 A（L0 极简道）判据：消息体含非空 `L0: <判据>` 行（行首 L0:，机器可 grep）。
// 读不到消息文件 / 无该行 → 返回 null，豁免不生效（fail-closed）。
// 2026-11-09 export：check-commit-plan-ref 复用同判据做 L0 豁免 skip。
// 2026-11-11 抽 l0JudgementFromText：check-scope-range 从提交消息文本（git log --format=%B）
// 复用同一正则，不在推送侧复制判据。
export function l0JudgementFromText(text) {
  if (!text) return null;
  const m = String(text).match(/^L0:[ \t]*(\S.*)$/m);
  return m ? m[1].trim() : null;
}
export function l0Judgement(msgFile) {
  if (!msgFile) return null;
  try { return l0JudgementFromText(fs.readFileSync(msgFile, 'utf8')); } catch { return null; }
}

// L0 收紧（2026-12-13，BACKLOG #81）：豁免 A 只认机械微改。以下任一命中即拒绝 L0，
// 转 L1 立 plan + approved：
//   1) 暂存命中 tests 面 / 测试文件名——新增或修改测试扩大验收承诺面；
//   2) 暂存含新增产品文件——新代码文件不是微改；
//   3) diff 新增行是导出声明（export … / module.exports / exports.x）——扩展公开面或新函数不是微改。
// 纯函数便于单测；faces 未配置时用测试路径启发式（只拒不放）。
export const L0_EXPORT_RE = /^\s*(export\s|module\.exports\b|exports\.[A-Za-z_$])/;

export function l0DenyReasons({ stagedFiles = [], newFiles = [], addedLines = [], faces = null } = {}) {
  const reasons = [];
  const testHits = faces && faces.configured
    ? stagedFiles.filter((f) => faceOf(faces, f, ['tests']))
    : stagedFiles.filter((f) => /(^|\/)(tests?|__tests__)\//i.test(f) || /\.(test|spec)\.[^/]+$/i.test(f));
  if (testHits.length) reasons.push(`测试面或测试文件：${testHits.join(', ')}`);
  if (newFiles.length) reasons.push(`新增文件：${newFiles.join(', ')}`);
  const exportHits = addedLines.filter((line) => L0_EXPORT_RE.test(line));
  if (exportHits.length) reasons.push(`新增导出：${exportHits[0].trim()}`);
  return reasons;
}

// L0 放行落账：与 judgment-ledger recordRun 同行形（mode=commit-msg）；level=L0 为观测计数，
// 非 WARN/BLOCK，不影响退役判据的「连续 6 月 = 0」口径（那是针对 hard 拒绝计数的）。fail-open。
function recordL0(root, count, judgement) {
  try {
    if (process.env.CHECK_LOOP_ROOT || process.env.CHECK_LOOP_NO_LEDGER) return;
    const r = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' });
    const row = {
      ts: new Date().toISOString(),
      mode: 'commit-msg',
      rev: r.status === 0 ? String(r.stdout).trim() || null : null,
      blockers: 0,
      warnings: 0,
      rules: [{ rule: '先确认后改代码', level: 'L0', count, judgement }],
    };
    fs.mkdirSync(path.join(root, '.agents'), { recursive: true });
    fs.appendFileSync(path.join(root, LEDGER_REL), `${JSON.stringify(row)}\n`);
  } catch (err) {
    console.error(`judgment-ledger: 落账失败（不阻断门禁）——${err.code || err.message}`);
  }
}

// 合并形态判定（2026-11-09 抽 export：check-commit-plan-ref 复用——收树不重判，短名校验同样跳过）。
// `--merge` = .githooks/pre-merge-commit 透传的「本次是合并自动提交」信号（该钩子时点 MERGE_HEAD
// 尚未落盘，实测只靠状态文件探测会漏判）；状态文件覆盖 squash/rebase/cherry-pick。
export function isMergeLike(argv = process.argv) {
  return argv.includes('--merge')
    || ['MERGE_HEAD', 'SQUASH_MSG', 'REBASE_HEAD', 'CHERRY_PICK_HEAD'].some(gitPathExists);
}

// 暂存覆盖集采集（2026-11-09 抽 export：check-commit-plan-ref 复用——同一批暂存、同一套
// 「看得见」语义与豁免 B 口径，判据单源不复制）。error='staged-unreadable' = 暂存列表读不到。
export function collectStagedCoverage() {
  const staged = gitText(['diff', '--cached', '--name-only', '--diff-filter=ACMRD']);
  if (staged.status !== 0) return { error: 'staged-unreadable' };
  const stagedFiles = staged.stdout.split(/\r?\n/).filter(Boolean).map((f) => f.replace(/\\/g, '/'));
  const products = stagedFiles.filter(isProductPath);
  const stagedSet = new Set(stagedFiles);
  // 豁免 B 的「同批暂存」只认新增/修改（ACMR）——同批删除中的 plan 不构成覆盖（2026-11-08 C-002 整改：
  // 旧行为把 D 项计入覆盖集，删旧 plan 的提交可借其正文放行产品路径，超出「同批暂存一笔入库」意图）。
  // 第二次取数失败 → 空集 → 豁免 B 不生效（fail-closed）。
  const stagedAddedRaw = gitText(['diff', '--cached', '--name-only', '--diff-filter=ACMR']);
  const stagedAdded = new Set((stagedAddedRaw.status === 0 ? stagedAddedRaw.stdout : '')
    .split(/\r?\n/).filter(Boolean).map((f) => f.replace(/\\/g, '/')));
  // L0 收紧：新增文件单列（--diff-filter=A）。读取失败 → null（L0 扫描 fail-closed）。
  const stagedNewRaw = gitText(['diff', '--cached', '--name-only', '--diff-filter=A']);
  const stagedNew = stagedNewRaw.status === 0
    ? new Set(stagedNewRaw.stdout.split(/\r?\n/).filter(Boolean).map((f) => f.replace(/\\/g, '/')))
    : null;
  const { docs, onDisk } = visibleDocs(stagedSet);
  return { stagedFiles, products, stagedSet, stagedAdded, stagedNew, docs, onDisk };
}

function main() {
  // 产品面配置坏 = fail-closed：不判定顺序直接阻断（exit 2，与 faces CLI 配置错误口径一致）。
  if (FACES_ERROR) {
    console.error(`check-confirm-order: [L1-CLOSE-05] 产品面配置错误（${FACES_ERROR}），提交已阻止`);
    process.exit(2);
  }
  // 2026-11-06（P1-1）：见 isMergeLike 头注。
  if (isMergeLike()) {
    console.log('SKIP: 先确认后改代码——合并(--merge)/squash/rebase/cherry-pick，不重判顺序');
    process.exit(0);
  }
  const msgFile = process.argv.slice(2).find((a) => a !== '--merge');
  const cov = collectStagedCoverage();
  if (cov.error) {
    console.error('check-confirm-order: [L1-CLOSE-05] 无法读取暂存列表，提交已阻止');
    process.exit(1);
  }
  const { products, stagedAdded, stagedNew, docs, onDisk } = cov;
  if (products.length === 0) {
    console.log('SKIP: 先确认后改代码——未暂存产品路径');
    process.exit(0);
  }

  const { uncovered } = decide(products, docs, stagedAdded);
  if (uncovered.length === 0) {
    console.log(`先确认后改代码：${products.length} 条产品路径已写在 approved plan 里（或覆盖 plan 与本批同暂存）`);
    process.exit(0);
  }
  const l0 = l0Judgement(msgFile);
  if (l0 && products.length <= L0_MAX) {
    const newFiles = stagedNew === null ? null : [...stagedNew].filter((f) => isProductPath(f));
    const diff = gitText(['diff', '--cached', '--unified=0', '--no-color', '--diff-filter=ACMR', '--', ...products]);
    const addedLines = diff.status === 0
      ? diff.stdout.split(/\r?\n/).filter((line) => line.startsWith('+') && !line.startsWith('+++'))
        .map((line) => line.slice(1))
      : null;
    const deny = newFiles === null || addedLines === null
      ? ['暂存列表或 diff 读取失败（fail-closed）']
      : l0DenyReasons({ stagedFiles: products, newFiles, addedLines, faces: FACES });
    if (deny.length === 0) {
      console.log(`放行（豁免 A · L0 极简道）：${products.length} 条产品路径 ≤${L0_MAX}，消息判据「${l0}」；L0 计数已落账`);
      recordL0(process.cwd(), products.length, l0);
      process.exit(0);
    }
    console.error('BLOCK: [L1-CLOSE-05] L0 判据收紧——以下命中不放行（转 L1：立 plan → confirm-doc 收到 approved 再提交）：');
    for (const reason of deny) console.error(`- ${reason}`);
  }
  const { draftHits, unstagedApproved } = hints(uncovered, docs, onDisk);
  const shown = uncovered.slice(0, 20);
  console.error('BLOCK: [L1-CLOSE-05] 先确认后改代码');
  console.error('以下暂存路径没有出现在状态为 approved 的 workflow/plans 正文中（done 历史 plan 不算；与产品同批暂存的 done plan 算）：');
  for (const p of shown) console.error(`- ${p}`);
  if (uncovered.length > shown.length) console.error(`- …另有 ${uncovered.length - shown.length} 条`);
  if (draftHits.length) {
    console.error('这些路径写在仍为 draft 的 plan 里，先 confirm-doc 收到 approved，再暂存代码：');
    for (const d of draftHits) console.error(`- ${d}`);
  }
  if (unstagedApproved.length) {
    console.error('这些 plan 工作区已是 approved，但本次提交看不见（未暂存，HEAD 仍不是 approved）：');
    for (const d of unstagedApproved) console.error(`- ${d}`);
  }
  console.error('把路径写进 plan，跑 confirm-doc.mjs 收到 approved，并让该 plan 进入本次提交（或已经在 HEAD 里是 approved）；');
  console.error('L0 极简道只认用户明确认可、≤5 文件、且不含测试面 / 新增文件 / 新增 export 的机械微改：消息体加 `L0: <机械类别> · 用户认可「<原话>」`（见 new-task.md §L0）；否则转 L1。');
  // BACKLOG #58 ①：未配置产品面时全路径保守触发，文档/分片/凭证也被当产品路径——给出声明指引入口。
  if (FACES && FACES.configured === false) {
    console.error('   本项目没有 .agents/config/project-faces.json：提交门分不清产品路径，暂存的一切路径都按产品路径要求出现在 approved plan 正文——按 .agents/notes/project-configs.md 声明产品面（ui/code/tests/data）后，workflow 文档、确认分片与凭证不再被当作产品路径。');
  }
  process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
