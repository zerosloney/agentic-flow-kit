// fill-spec：起草 spec 草稿（功能行为 / 数据流 / 系统改动 / 约束遵守映射 / 验收判据 / 风险评估 / 前提质询 共 7 节）
// 用法：flow-kit run fill-spec.mjs --topic "test" --output /tmp/x.md [--root <仓库根>]
// 起草门（2026-09-30 stage-gate-machine）：output 落于工作区（路径含 workflow 段）时，须同主题入口已确认
// （判定口径见 stage-gates.mjs）；未过 → 拒绝生成（exit 2）；仓外草稿（无 workflow 段）不校验。
import { ENUMS } from './workflow-enums.mjs';
import { draftGateFor, resolveWorkspace, writeDraftDoc } from './stage-gates.mjs';
import { localToday, dateFromFilename } from './local-date.mjs';

const LEVELS = ENUMS['level.all']; // 级别词表单源（.agents/config/workflow-enums.txt）

function parseArgs(argv) {
  const out = { topic: null, level: 'L2', output: null, root: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { const v = argv[++i]; if (v === undefined) return null; return v; };
    if (a === '--topic') out.topic = next();
    else if (a === '--level') out.level = next();
    else if (a === '--output') out.output = next();
    else if (a === '--root') out.root = next();
  }
  return out;
}

function fail(msg) { console.error(`❌ ${msg}`); process.exit(1); }

const SECTIONS = [
  { title: '功能行为', hint: '<完整描述本 spec 涉及的功能 / 行为变化；分用户场景列；含边界与异常>' },
  { title: '数据流', hint: '<请求→处理→持久化→回应的端到端路径；标出各环节涉及的服务 / 表 / 缓存 / 第三方调用>' },
  { title: '系统改动', hint: '<分模块列出本 spec 引入的所有改动；含新增 / 修改 / 删除；与 plan §改动面 一一对应>' },
  { title: '约束遵守映射', hint: '<逐条对照根 AGENTS.md 与目录级 AGENTS.md（如有）的红线 / 约束，说明本 spec 如何满足；逐条回应而非简单列举>' },
  { title: '验收判据', hint: '<逐条登记可观察行为 × 证据（存在的文件路径，或全量门命令且 verify-evidence.md 有不早于本 spec 日期的全绿行）。人工走查状态写「人工」、证据留空（截图等图片路径不认；需留痕改存 .md 报告后引路径）。检查 23 不核对正文相关性>', table: ['判据（可观察行为）', '证据（测试文件 / 命令 / 证据文件）', '状态'], ph: ['<行为 1>', '<路径或命令>', '<覆盖 / 未覆盖 / 人工>'] },
  { title: '风险评估', hint: '<列出本 spec 引入的风险点：数据 / 接口 / 性能 / 安全 / 回滚难度 / 用户影响；评估每个的等级与缓解措施>' },
  { title: '前提质询', hint: '<每行一个立论前提（解读/口径选择，如「展示诉求 vs 存储改写」），反问「换成对立解读会怎样」，结论写凭什么选定（用户原话/文档/实验）；无解读风险的小件写一行「无关键前提」+ 理由。确认门硬拦（premiseSince 锚起）>', table: ['前提', '反问（对立解读会怎样）', '结论与依据'], ph: ['<立论的解读 / 口径选择>', '<换成对立解读会怎样、最坏后果>', '<选定解读 + 凭什么（用户原话 / 文档 / 实验）>'] },
];

export function renderSpec({ topic, level = 'L2', date = localToday() }) {
  if (!LEVELS.includes(level)) throw new Error(`level 不在枚举 ${LEVELS.join('|')}：${level}`);
  const fm = `---\n状态: draft\n级别: ${level}\n日期: ${date}\n模块: pipeline\n备注: <spec 关联 intent / plan 的同名主题>\n---\n`;
  let body = `# SPEC — ${topic}\n\n<!-- 与 intents/ 下同名入口文档配对；L2/L3 必须先有 ../intents/YYYY-MM-DD-<主题>.md approved -->\n<!-- frontmatter 受限子集（2026-09-13）：状态∈draft/approved/done/superseded/cancelled；级别∈L1/L2/L3；正文不再写状态/级别行 -->\n\n`;
  for (const { title, hint, table, ph } of SECTIONS) {
    body += `## ${title}\n\n${hint}\n\n`;
    // 表节（验收判据=检查 23、前提质询=确认门 premiseGate 的机器输入）直出表骨架：
    // 表头签名固定，作者只填行——占位行被对应门拦收。
    if (table) body += `| ${table.join(' | ')} |\n|${table.map(() => '---').join('|')}|\n| ${ph.join(' | ')} |\n\n`;
  }
  body += `## 确认与复核\n\n- 确认日期：\n- 复核：L3 必须独立复核（independent-reviewer，新会话）；L2 推荐独立复核；L1 可省\n\n> 开发全景：\`flow-kit run gen-dev-tour.mjs <本文件>\`；看板实时版 \`/tour?file=<本文件>\`。步骤取「系统改动」的模块/文件分组，git 工作树补实际改动（口径 \`.agents/skills/dev-tour/SKILL.md\`）。\n`;
  return { frontmatter: fm, body: fm + body, sections: SECTIONS.map((s) => s.title) };
}

const isMain = import.meta.url === `file:///${process.argv[1]}` || process.argv[1]?.endsWith('fill-spec.mjs');
if (isMain) {
  const a = parseArgs(process.argv.slice(2));
  if (!a.topic || !a.output) fail('必填：--topic / --output；选填：--level（默认 L2）/ --root');
  if (!LEVELS.includes(a.level)) fail(`level 必须在 ${LEVELS.join('|')}：${a.level}`);
  const ws = resolveWorkspace(a.output, a.root);
  if (ws) {
    const gate = draftGateFor('spec', ws.root, ws.base, { taskDir: ws.taskDir });
    if (!gate.ok) {
      console.error(`❌ 起草门未过（stage-gates）：${gate.reason}`);
      console.error(`   ${gate.hint}——本份未生成（确认入口后重跑本命令）`);
      process.exit(2);
    }
  } else {
    console.error('ℹ️  未定位到工作区（output 路径不含 workflow/ 段）——按仓外草稿处理，跳过起草门前置校验');
  }
  const { body } = renderSpec({ ...a, date: dateFromFilename(a.output) || localToday() });
  const w = writeDraftDoc(a.output, body);
  if (!w.ok) fail(w.reason);
  console.log(`✅ 已生成 spec 草稿：${a.output}（状态 draft / 级别 ${a.level}）`);
}