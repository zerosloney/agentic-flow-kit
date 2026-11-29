// wiki 三方一致性验证：磁盘 ↔ INDEX.md ↔ 知识沉淀总览.html(DATA) ＋ 数据维护台账登记 ＋ 看板链接可达性
// 用法: flow-kit run verify-wiki-consistency.mjs   （不一致 exit 1）
// 约定见 .agents/skills/wiki/SKILL.md；归档 drafts-archive 仅计数，不参与文件比对。
// 口径（2026-09-17 起，与 gen-wiki-board.mjs 保持一致）：主题目录顶层全量文件登记 +
//      直属子目录中的 md/html 知识文档（排除 *.visual-check.* 工具产物；数据维护主题例外——
//      其子目录 schema变更/<批次>/ 等走 README 台账，不参与三方文件比对与 summary 统计）；
//      递归扫描仅用于「断链守卫 + 数据维护批次台账登记」两项断言，避免改变既有统计口径误报。
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { checkNarrativeClaims } from './gen-narrative-claims.mjs';
import { loadWikiNames } from './wiki-names.mjs';

const WIKI = 'wiki';
const NAMES = loadWikiNames(process.cwd());
// 生成区豁免（issue #89）：wiki/<generated>/ 由脚本生成，与 drafts-archive 同位跳过——
// 不进 diskTopics/diskFiles/activeTree（生成页不参与三方比对、合计、断链守卫）。
const SKIP_DIRS = new Set(['drafts-archive', ...NAMES.generated]);
const problems = [];
const notes = [];

// 未启用知识库面（issue #73，2026-11-22）：kit 自装项目恒有 wiki/（模板自带），外部编排宿主仅
// 脚本方式消费引擎、无知识库面——目录缺失须在首个 readdirSync 之前 loud-skip exit 0（先例：
// sbom-license「零依赖跳过」/ check-devcontainer「跳过：…——不判红」；此前 ENOENT 崩栈）。
if (!fs.existsSync(WIKI)) {
  console.log('[wiki-consistency] 跳过：项目无 wiki/ 主题目录（未启用知识库面）——不判红。');
  process.exit(0);
}

// INDEX/看板缺失：裸 ENOENT 崩栈改明示失败（本脚本是门禁，协议文件被删应 exit 1 而非崩栈，
// 对照下方 DATA 解析与 drafts-archive 口径）
for (const f of ['INDEX.md', NAMES.board]) {
  if (!fs.existsSync(path.join(WIKI, f))) {
    console.error(`❌ wiki/${f} 缺失（wiki 协议结构，模板自带）——三方一致性无从校验`);
    process.exit(1);
  }
}

// 类型判定：Dirent 直判（2026-11-06 P1）——原实现每条目一次 statSync（wiki 803 文件 / 212 目录，
// 多轮遍历累计 ~2000+ 次 stat，Windows ~0.5-1ms/次）；symlink 回落 statSync 保持原语义（跟随链接）。
// 断链符号链接：statSync 撞 ENOENT 裸崩——按「不存在」处理（跳过，不参与登记/计数，对照 gen 侧口径）
const statSafe = (p) => { try { return fs.statSync(p); } catch { return null; } };
const isDirEntry = (e, parent) => e.isDirectory() || (e.isSymbolicLink() && statSafe(path.join(parent, e.name))?.isDirectory());
const isFileEntry = (e, parent) => e.isFile() || (e.isSymbolicLink() && statSafe(path.join(parent, e.name))?.isFile());

// 递归列目录（相对 dir 的路径，仅正斜杠）；drafts-archive 由调用方排除
const walkTree = (dir, rel = '') => {
  const acc = { files: [], dirs: [] };
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (isDirEntry(e, dir)) {
      acc.dirs.push(r);
      const sub = walkTree(path.join(dir, e.name), r);
      acc.files.push(...sub.files);
      acc.dirs.push(...sub.dirs);
    } else if (isFileEntry(e, dir)) acc.files.push(r); // 非目录非文件（断链 symlink）按不存在处理
  }
  return acc;
};

// ---- 磁盘枚举（登记口径与 gen-wiki-board.mjs 一致）----
const isKnowledgeDoc = (f) => /\.(md|html)$/i.test(f) && !/\.visual-check\./i.test(f);
// gitignore 豁免（F4，incident 2026-09-23-code-review-f3-f4-closeout）：drafts-archive 含
// .gitignore 忽略的本机文件（如 *.xlsx），计入会使生成物计数在 fresh clone 必然漂移；
// 口径 = 排除忽略文件（git 不可用/非仓库时退化为全量计数，fixture 环境不受影响）
const gitIgnoredArchive = (() => {
  try {
    const out = execSync('git -c core.quotepath=false status --ignored=matching --porcelain -uall -- wiki',
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const prefix = 'wiki/';
    return new Set(out.split(/\r?\n/)
      .filter((l) => l.startsWith('!! '))
      .map((l) => l.slice(3).trim().replace(/\/$/, ''))
      .filter((p) => p.startsWith(prefix))
      .map((p) => p.slice(prefix.length)));
  } catch {
    return new Set();
  }
})();
const diskFiles = new Set(); // "主题/文件名"（子目录文件名带 子目录/ 前缀）
const diskTopics = new Set();
const activeTree = { files: [], dirs: [] }; // 递归视图（断链守卫 / 台账登记断言用）
for (const dEnt of fs.readdirSync(WIKI, { withFileTypes: true })) {
  if (!isDirEntry(dEnt, WIKI)) continue;
  const d = dEnt.name;
  const p = path.join(WIKI, d);
  if (SKIP_DIRS.has(d)) continue;
  diskTopics.add(d);
  // gitignore 豁免消费（p2-batch2 复核 P1-3）：gen 侧排除 ignored 本机件，verify 须同口径——
  // 否则「gen 恒写 N、verify 恒数 N+1」门禁死锁且自愈指引（重跑 gen）无效
  const isIgnored = (rel) => { const k = rel.replace(/\/$/, ''); return gitIgnoredArchive.has(`${d}/${k}`) || gitIgnoredArchive.has(`${d}/${k}/`); }; // 尾斜杠归一（复核 P2-a）
  for (const fEnt of fs.readdirSync(p, { withFileTypes: true })) {
    if (isFileEntry(fEnt, p) && !fEnt.name.startsWith('.') && !isIgnored(fEnt.name)) diskFiles.add(`${d}/${fEnt.name}`);
  }
  if (d !== NAMES.maintenance) {
    for (const subEnt of fs.readdirSync(p, { withFileTypes: true })) {
      if (!isDirEntry(subEnt, p)) continue;
      const sp = path.join(p, subEnt.name);
      for (const fEnt of fs.readdirSync(sp, { withFileTypes: true })) {
        if (isFileEntry(fEnt, sp) && isKnowledgeDoc(fEnt.name) && !isIgnored(`${subEnt.name}/${fEnt.name}`)) diskFiles.add(`${d}/${subEnt.name}/${fEnt.name}`);
      }
    }
  }
  const sub = walkTree(p, d);
  activeTree.files.push(...sub.files);
  activeTree.dirs.push(...sub.dirs);
}


// drafts-archive 缺失：ENOENT 崩栈改明示失败（本脚本是门禁，协议目录被删应 exit 1 而非崩栈，2026-09-24）
const ARCHIVE_DIR = path.join(WIKI, 'drafts-archive');
let archiveCount = 0;
if (fs.existsSync(ARCHIVE_DIR)) archiveCount = walkTree(ARCHIVE_DIR).files.filter((r) => !gitIgnoredArchive.has(`drafts-archive/${r}`)).length; // 集合键带 drafts-archive/ 前缀（复核 P2-b）
else problems.push('wiki/drafts-archive/ 目录缺失（wiki 协议结构，模板自带）——归档一致性无从校验');

// ---- 看板 DATA 解析 ----
const html = fs.readFileSync(path.join(WIKI, NAMES.board), 'utf8');
const m = html.match(/const DATA = (\{[\s\S]*?\n\});/);
if (!m) {
  console.error(`❌ 看板 DATA 解析失败：${NAMES.board} 中找不到 \`const DATA = {...}\``);
  process.exit(1);
}
// JSON.parse（p2-batch2）：DATA 由 gen-wiki-board 经 JSON.stringify 生成、必为合法 JSON——
// eval 换 JSON.parse 消除门禁脚本对 repo 内文件执行任意 JS 的面；解析失败即 fail-loud 门禁失败
let DATA;
try {
  DATA = JSON.parse(m[1]);
} catch (e) {
  console.error(`❌ 看板 DATA 不是合法 JSON（应跑 gen-wiki-board.mjs 重生成）：${e.message}`);
  process.exit(1);
}
// 合计行比对（p2-batch2）：合计行有生成（fail-loud 锚点）无验证——手改/陈旧此前不可见
{
  const totalM = fs.readFileSync(path.join(WIKI, 'INDEX.md'), 'utf8').match(/合计：\*\*(\d+) 份\*\*知识文档，\*\*(\d+) 个主题\*\*/);
  if (totalM) {
    if (Number(totalM[1]) !== diskFiles.size || Number(totalM[2]) !== diskTopics.size) {
      console.error(`❌ INDEX 合计行与磁盘不一致：合计 ${totalM[1]} 份/${totalM[2]} 主题 vs 磁盘 ${diskFiles.size} 份/${diskTopics.size} 主题——跑 gen-wiki-board.mjs 重生成`);
      process.exit(1);
    }
  }
}
const boardFiles = new Set();
for (const t of DATA.topics) for (const f of t.files) boardFiles.add(`${t.name}/${f.file}`);
const boardTopics = new Set(DATA.topics.map((t) => t.name));

// ---- INDEX 映射表解析 ----
const indexFiles = new Set();
const indexTopicCounts = new Map(); // 速览表 topic → 文件数
for (const line of fs.readFileSync(path.join(WIKI, 'INDEX.md'), 'utf8').split(/\r?\n/)) {
  const mm = line.match(/^\| ([^|]+) \| ([^|]+) \| wiki\/([^/]+)\/[^|]*\|$/);
  if (mm) indexFiles.add(`${mm[3].trim()}/${mm[1].trim()}`);
  // 速览行用途列容忍转义管道（p2-batch2 复核 P2-4：gen 侧转义写入后本解析须同款，否则该主题计数核对静默跳过）
  const ov = line.match(/^\| ([^|]+) \| (\d+) \|((?:\\.|[^|])*)\|$/);
  if (ov && ov[1].trim() !== '主题') indexTopicCounts.set(ov[1].trim().replace(/\\\|/g, '|'), Number(ov[2]));
}

const diff = (a, b) => [...a].filter((x) => !b.has(x));
const eq = (a, b) => a.size === b.size && diff(a, b).length === 0;

// ---- 1. 文件级三方比对 ----
for (const [label, extra] of [
  ['看板→磁盘', diff(boardFiles, diskFiles)],
  ['磁盘→看板', diff(diskFiles, boardFiles)],
  ['INDEX→磁盘', diff(indexFiles, diskFiles)],
  ['磁盘→INDEX', diff(diskFiles, indexFiles)],
]) {
  if (extra.length) problems.push(`文件集合不一致（${label}）: ${extra.join('；')}`);
}
if (problems.length === 0) notes.push(`文件级三方一致：${diskFiles.size} 份`);

// ---- 2. 幽灵目录：磁盘有主题目录但看板没有 ----
const ghosts = diff(diskTopics, boardTopics);
if (ghosts.length) problems.push(`磁盘存在看板未登记的主题目录: ${ghosts.join('、')}`);

// ---- 3. 占位主题（看板有、磁盘 0 文件）——允许，仅提示 ----
for (const t of DATA.topics) {
  if (t.files.length === 0 && fs.existsSync(path.join(WIKI, t.name))) {
    const real = fs.readdirSync(path.join(WIKI, t.name), { withFileTypes: true }).filter((e) => isFileEntry(e, path.join(WIKI, t.name)) && !e.name.startsWith('.')).length;
    if (real > 0) problems.push(`看板主题「${t.name}」files 为空但磁盘有 ${real} 个文件`);
    else notes.push(`占位主题「${t.name}」：0 文件（允许）`);
  } else if (t.files.length === 0) {
    problems.push(`看板主题「${t.name}」files 为空且磁盘无此目录`);
  }
}

// ---- 4. INDEX 速览表文件数 vs 磁盘 ----
for (const [topic, count] of indexTopicCounts) {
  const actual = [...diskFiles].filter((f) => f.startsWith(topic + '/')).length;
  if (!diskTopics.has(topic) && count > 0) problems.push(`INDEX 速览表主题「${topic}」(${count}) 磁盘无此目录`);
  else if (actual !== count) problems.push(`INDEX 速览表「${topic}」标 ${count}，磁盘实际 ${actual}`);
}

// ---- 5. summary 统计字段 ----
const s = DATA.summary;
const sumChecks = [
  ['summary.total', s.total, diskFiles.size],
  ['summary.files', s.files, diskFiles.size],
  ['summary.topics', s.topics, DATA.topics.length],
  ['summary.archive', s.archive, archiveCount],
];
for (const [label, declared, actual] of sumChecks) {
  if (declared !== actual) problems.push(`${label}=${declared}，实际 ${actual}`);
}

// ---- 6. 活跃文件禁 file:/// 绝对链（搬家断链防复发；递归覆盖子目录）----
const badLinks = [];
for (const f of activeTree.files) {
  if (!/\.(md|html)$/i.test(f)) continue;
  if (fs.readFileSync(path.join(WIKI, f), 'utf8').includes('file:///')) badLinks.push(f);
}
if (badLinks.length) problems.push(`以下活跃文件含 file:/// 绝对路径链接: ${badLinks.join('、')}`);

// ---- 7. 数据维护台账登记：子目录（含批次目录）须在 wiki/<maintenance>/README.md 有登记行（名随语言） ----
// 「数据维护走 README 台账」是可选主题约定——目录不存在（新项目未建该主题）时整体跳过
const maintLedger = path.join(WIKI, NAMES.maintenance, 'README.md');
if (fs.existsSync(maintLedger)) {
const maintReadme = fs.readFileSync(maintLedger, 'utf8');
const maintReadmeFlat = maintReadme.replace(/\s+/g, ''); // README 标题写作「schema 变更」（带空格），故去空白再比对
const maintDirs = activeTree.dirs.filter((d) => d.startsWith(`${NAMES.maintenance}/`));
const unregistered = maintDirs
  .map((d) => d.split('/').pop())
  .filter((name) => !maintReadme.includes(name) && !maintReadmeFlat.includes(name.replace(/\s+/g, '')));
if (unregistered.length) problems.push(`${NAMES.maintenance}台账未登记（wiki/${NAMES.maintenance}/README.md 无此行）：${unregistered.join('、')}`);
else notes.push(`${NAMES.maintenance}台账登记完整：${maintDirs.length} 个子目录（含批次目录）均有登记`);
}

// ---- 8. 看板链接可达性：DATA.dir（「打开目录」href）+ 静态相对 href 解析后须存在 ----
const deadLinks = [];
for (const t of DATA.topics) {
  for (const f of t.files) {
    const p = path.join(WIKI, f.dir); // 看板自身位于 wiki/，dir 为相对它解析
    if (!fs.existsSync(p) || !fs.statSync(p).isDirectory()) deadLinks.push(`${t.name}/${f.file} → ${f.dir}`);
  }
}
// 静态 href 扫描守的是「手工编辑看板」时加的链接（生成链接全在 JS 运行时拼，不落静态属性）——看板是 owned 内容，人为改动须可达
for (const m2 of html.matchAll(/href="([^"]+)"/g)) {
  const href = m2[1];
  if (/^(https?:|mailto:|#)/i.test(href) || href.includes('${')) continue; // 外链 / 锚点 / 模板占位
  if (!fs.existsSync(path.join(WIKI, href))) deadLinks.push(`静态 href → ${href}`);
}
if (deadLinks.length) problems.push(`看板链接指向不存在的路径（相对 wiki/ 解析）: ${deadLinks.join('；')}`);

// ---- 5b. 未入库文件参与登记（warning 级，L43；2026-10-07）----
// 缺口方向（实测 worktree 检出态复现后订正，勿与台账初记混淆）：
//   · 「已入库但磁盘缺失」→ 本脚本既有判定已能拦（worktree 检出态删文件 → exit 1）
//   · 「磁盘有但未入库，且被 INDEX/summary 登记」→ **本脚本拦不住**：口径只扫磁盘，
// 未跟踪文件照样进 diskFiles 并与 INDEX 合计对齐 → 全绿。历史提交时点门 check-wiki-ledger.mjs
//     （2026-10-21 止血批删除）当时也只判「有 wiki/ 暂存变更即放行」，不校验入库状态 →
//     漏提交要等别人 clone 后才炸。
// 取 warning 不取 problems：漏提交本身不破坏本机三方一致性，硬拦会在正常开发中途
// （新文件先落地、登记后提交）误报。提示即可，commit 前的人工确认负责拦住。
const untrackedRegistered = (() => {
  let out;
  try {
    out = execSync('git -c core.quotepath=false ls-files --others --exclude-standard -- wiki',
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return []; // 非 git 仓 / git 不可用：跳过（与 gitIgnoredArchive 降级口径一致）
  }
  return out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    .filter((p) => /\.(md|html)$/i.test(p) && !/\.visual-check\./i.test(p));
})();
if (untrackedRegistered.length) {
  notes.push(`⚠️ ${untrackedRegistered.length} 份 wiki 文件未入库但已参与登记校验：`
    + `${untrackedRegistered.slice(0, 5).join('、')}${untrackedRegistered.length > 5 ? ' 等' : ''}`
    + '——提交前须 git add，否则别的 clone 检出后一致性校验必红');
}

// ---- 9. 叙事计数声明对账（2026-10-11 C5 终局方案 A：与 gen-narrative-claims.mjs 共用声明形态表）----
// 门=必响 / 生成器=写即对，双消费者单源（沿 gen-effective-policy「生成 + --check」惯例）——
// 形态表、单源取数、扫描面全部在本模块，此处只消费结果。历史叙述请写成不含现态声明形态的措辞。
{
  const { claims, mismatches } = checkNarrativeClaims(process.cwd());
  if (mismatches.length) {
    for (const mm of mismatches) problems.push(`叙事计数声明漂移：${mm.file}「${mm.label}」——跑 flow-kit run gen-narrative-claims.mjs 改写或改为非现态措辞`);
  } else {
    notes.push(`叙事计数声明对账：${claims} 项现态声明对单源一致`);
  }
}

// ---- 输出 ----
for (const n of notes) console.log('ℹ️  ' + n);
if (problems.length) {
  console.error('\n❌ wiki 一致性校验失败：');
  for (const p of problems) console.error('  - ' + p);
  process.exit(1);
}
console.log(`✅ wiki 三方一致：文件 ${diskFiles.size} 份 / 主题 ${DATA.topics.length} 个（含占位）/ 归档 ${archiveCount} 份`);
