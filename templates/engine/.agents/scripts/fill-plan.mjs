// fill-plan：起草 plan 草稿（L1 五节或 --lite 三节且 plan 即入口 / L2-L3 完整 4 节）
// 用法：flow-kit run fill-plan.mjs --level L1 --topic "test" --output /tmp/x.md [--lite] [--root <仓库根>] [--dry-run]
// L1：入口 + 改动方案 + 约束与风险 + 验证计划 + 验收标准（不另立 intent）
// L1 --lite：入口 + 改动方案 + 验证与验收（三节；适用条件：检索无 incident 命中且红线全不勾）
// L2/L3：改动方案 + 任务拆解 + 执行顺序 + 验证计划
// 起草门（stage-gate-machine）：output 落于工作区（路径含 workflow 段）时，须同主题入口已确认，
// 且入口级别（取入口 frontmatter，非 --level）为 L2/L3 时同名 spec 已确认；未过 → 拒绝生成（exit 2）。
// L1 例外（2026-10-10）：无同名 intent/incident 时 plan 自己就是入口，--level L1 直接生成。
import path from 'node:path';
import { ENUMS } from './workflow-enums.mjs';
import { draftGateFor, resolveWorkspace, writeDraftDoc } from './stage-gates.mjs';

// 本地日历日（BACKLOG #58）：frontmatter「日期」须与按本地日期命名的输出文件一致；
// 原 UTC 取日（toISOString）在东八区 0–8 点会与文件名差一天。
function localToday() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

// 输出文件名前缀 YYYY-MM-DD（文档日期的兜底权威，见 renderPlan 内注释）；无前缀返回 null。
function dateFromOutput(output) {
  const m = /^(\d{4}-\d{2}-\d{2})(?:-|$)/.exec(path.basename(output, '.md'));
  return m ? m[1] : null;
}

const LEVELS = ENUMS['level.all']; // 级别词表单源（.agents/config/workflow-enums.txt）

function parseArgs(argv) {
  const out = { topic: null, level: 'L1', output: null, root: null, lite: false, dryRun: false, unknown: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { const v = argv[++i]; if (v === undefined) return null; return v; };
    if (a === '--topic') out.topic = next();
    else if (a === '--level') out.level = next();
    else if (a === '--output') out.output = next();
    else if (a === '--root') out.root = next();
    else if (a === '--lite') out.lite = true;
    else if (a === '--dry-run') out.dryRun = true;
    else out.unknown.push(a);
  }
  return out;
}

const USAGE = '用法：flow-kit run fill-plan.mjs --topic <主题> --output <路径> [--level L0|L1|L2|L3] [--lite] [--root <仓库根>] [--dry-run]';

function fail(msg) { console.error('❌ ' + msg); process.exit(1); }

const L1_ENTRY = {
  title: '入口',
  hint: '- 来源：<工单 / 对话 / 事故>\n- 目标：<可验证的一句话>\n- [ ] 规则 / 契约变更（编码权威 / 共享契约 / 接口签名 / 既有参数语义 / 全局口径）→ 级别至少 L2\n- [ ] schema / 迁移 SQL / DI 链 / 认证与中间件管线 → 级别 L3\n\n> 勾选任一行就把本 plan 级别升到 L2/L3，并补同名 intent + spec。未勾选即 L1，不再另立 intent。',
};
const L1_ACCEPTANCE = {
  title: '验收标准（可测试）',
  hint: '- [ ] <逐条可测试；写不出判据 = 还没想清楚>\n\n> 关单前逐条勾验并补证据：`- [x] <判据>（证据：<commit SHA / 测试用例名 / 冒烟输出>）`。',
};
const L1_SECTIONS = [
  L1_ENTRY,
  { title: '改动方案', hint: '- <文件/组件>：<做什么；判据细节直接写进条目，如「L771 message.success 改『更新成功』」>\n\n> L2/L3：本节作总清单；任务拆解每步再写「- 文件：…」与判据，否则全景图只能把文件归到附录。\n> stages.md Build §2 确认的改动清单确认后回填本节落盘（对话留痕仅供当次）——改动面 + 任务勾选态 + git status = 会话重入三锚（session-context）。' },
  { title: '约束与风险', hint: '- 约束：<对照 AGENTS.md 红线，说明如何满足；不许动什么>\n- 风险：<潜在影响 / 破坏性风险>' },
  { title: '验证计划', hint: '- 静态门：项目构建命令（+ 项目测试命令，测试项目就绪后）\n- 前端：cd frontend && npm run build（vue-tsc）\n- UI：.agents/commands/stages.md Test 章（涉及页面改动必走，headless Chrome 实测）\n- L2 追加：<契约 / 规则面比对：编码结果抽样 / 接口契约断言 / 口径对账>\n- L3 追加：<含 schema 变更：备份 + 回滚 SQL 就绪后执行；仅运行时 / 管线：回退上一 release tag + 配置开关预案>' },
  L1_ACCEPTANCE,
];

const L1_LITE_SECTIONS = [
  L1_ENTRY,
  L1_SECTIONS[1],
  {
    title: '验证与验收（lite）',
    hint: '- 静态门：`flow-kit run verify.mjs --scope` 绿（涉前端改动另附实测证据）\n- 检索：粘贴第 2 步 kb-search 输出（无命中贴命令与空结果即可，免另写说明）\n- 验收：\n- [ ] <逐条可测试；写不出判据 = 还没想清楚>\n\n> 关单前逐条勾验并补证据：`- [x] <判据>（证据：<commit SHA / 测试用例名 / 冒烟输出>）`。约束与风险以一句话并入改动方案条目。',
  },
];

const FULL_SECTIONS = [
  L1_SECTIONS[1],
  { title: '任务拆解（L2/L3 必填；L1 仅多文件多步骤时用，单任务微改动删本节）', hint: '- [ ] 1. <任务>\n   - 文件：<本步会改的文件路径；每步至少一个；纯验证步骤写「验证步骤：无代码文件」>\n   - 判据：<怎样算完成；尽量对应一个测试或可复现操作>\n   - 切片：<端到端可演示的行为>；触达：<N 文件 / M 行>\n   - 依赖：无（可立即开工）/ 被任务 <N> 阻塞\n   - 风险：低 / 中 / 高（<原因>）\n   - 留痕：（勾选时回填 commit SHA / 测试名 / 实测输出）\n- [ ] 2. <任务>\n   - 文件：…\n   - 判据：…\n   - 切片：…；触达：…\n   - 依赖：…\n   - 风险：…\n   - 留痕：…\n\n> 每步「文件」是开发全景图 步骤×文件 对齐的单源；实现步骤缺文件条目会被 `gen-dev-tour --strict` 拒绝，纯验证步骤请在标题写明「验证步骤」。\n> 任务即勾选态（session-context）：完成一项立刻勾选并回填留痕；压缩 / 新会话续作先读本表勾选态 + git status 重建进度，禁凭记忆补勾。\n> 切片判据（advisory，不阻断）：一个任务 = 一条窄而端到端可演示的垂直切片；触达面预算与「超限先拆再派」单源 = `.agents/commands/stages.md` Build §3。' },
  { title: '执行顺序（L2/L3 必填；L1 单文件微改动删本节）', hint: '<1 → 2 → 3；标注依赖关系>' },
  L1_SECTIONS[3],
];

export function renderPlan({ topic, level = 'L1', date = localToday(), lite = false }) {
  if (!LEVELS.includes(level)) throw new Error('level 不在枚举 ' + LEVELS.join('|') + '：' + level);
  const isLiteLevel = level === 'L0' || level === 'L1';
  const sections = isLiteLevel ? ((lite || level === 'L0') ? L1_LITE_SECTIONS : L1_SECTIONS) : FULL_SECTIONS;
  // 日期写进 frontmatter（2026-10-27）：此前 renderPlan 收了 date 参数却从不落 frontmatter，
  // 致 plan 无「日期」字段——委派台账在场门（confirm-doc）与检查 18 均以日期为适用前提，
  // 缺日期即整段跳过 = 本门对绝大多数 L2/L3 plan 静默失效。文件名兜底为第二道保险。
  const fm = '---\n状态: draft\n级别: ' + level + '\n日期: ' + date + '\n模块: pipeline\n---\n';
  const entryLine = isLiteLevel
    ? '对应入口：本 plan（' + level + ' 不再另立 intent）。修复类另保留 ../incidents/YYYY-MM-DD-<主题>.md\n对应 spec：省略\n\n'
    : '对应入口：../intents/YYYY-MM-DD-<主题>.md 或 ../incidents/YYYY-MM-DD-<主题>.md（保留实际一项）\n对应 spec：../specs/YYYY-MM-DD-<主题>.md\n\n';
  let body = '# PLAN — ' + topic + '\n\n<!-- L2/L3 与 intents/ 或 incidents/ 下同名入口配对，且须先有 ../specs/ 同名 spec；L0/L1 本文件即入口 -->\n<!-- frontmatter 受限子集：状态∈draft/approved/done/superseded/cancelled；级别∈L0/L1/L2/L3；正文不再写状态/级别行 -->\n<!-- L0/L1：一份 plan 收口来源/目标/红线/改动/验证/验收。L2/L3 仍走 intent + spec + 下面 4 节 -->\n\n' + entryLine;
  for (const { title, hint } of sections) {
    body += '## ' + title + '\n\n' + hint + '\n\n';
  }
  body += '## 确认与复核\n\n> 确认 = 用户在对话内一句话通过；确认后本 plan 状态 draft → approved 并回填本节（确认环节的机器可见态），done 只在关单出现——禁从 draft 直跳 done（papercut）。\n- 确认结果：approved（YYYY-MM-DD 用户对话内确认）；done（YYYY-MM-DD 关单，随入口文档置终态）\n- 确认门记录：plan 草稿全文过目 + 改动清单确认（stages.md Build 两道门，逐次，不合并）\n- 复核：L0/L1 不要求独立复核\n\n> 开发全景：`flow-kit run gen-dev-tour.mjs <本文件>`；看板实时版 `/tour?file=<本文件>`。步骤取「任务拆解/步骤」，文件取任务每步「- 文件：…」或「改动方案」，git 工作树补实际改动（口径 `.agents/skills/dev-tour/SKILL.md`）。\n';
  return { frontmatter: fm, body: fm + body, sections: sections.map((s) => s.title) };
}

const isMain = process.argv[1] && process.argv[1].endsWith('fill-plan.mjs');
if (isMain) {
  const a = parseArgs(process.argv.slice(2));
  if (a.unknown.length) {
    console.error('❌ 未知选项：' + a.unknown.join(' '));
    console.error('   ' + USAGE);
    process.exit(2);
  }
  if (!a.topic || !a.output) fail('必填：--topic / --output；选填：--level（默认 L1）/ --root / --dry-run');
  if (!LEVELS.includes(a.level)) fail('level 必须在 ' + LEVELS.join('|') + '：' + a.level);
  if (a.lite && a.level !== 'L1' && a.level !== 'L0') fail('--lite 仅支持 --level L0 或 L1');
  const ws = resolveWorkspace(a.output, a.root);
  if (ws) {
    const gate = draftGateFor('plan', ws.root, ws.base, { level: a.level, taskDir: ws.taskDir });
    if (!gate.ok) {
      console.error('❌ 起草门未过（stage-gates）：' + gate.reason);
      console.error('   ' + gate.hint + '——本份未生成（确认前置后重跑本命令）');
      process.exit(2);
    }
  } else {
    console.error('ℹ️  未定位到工作区（output 路径不含 workflow/ 段）——按仓外草稿处理，跳过起草门前置校验');
  }
  // 日期：输出文件名前缀优先（文档日期的兜底权威），无前缀取本地日历日（BACKLOG #58）。
  const { body } = renderPlan({ ...a, date: dateFromOutput(a.output) || localToday() });
  if (a.dryRun) {
    // --dry-run：只打印将写入的路径与内容，不创建/修改任何文件（BACKLOG #50）。
    console.log('[fill-plan] --dry-run（不落盘）将写入：' + a.output);
    console.log('----- 内容开始 -----');
    console.log(body.endsWith('\n') ? body.slice(0, -1) : body);
    console.log('----- 内容结束 -----');
  } else {
    const w = writeDraftDoc(a.output, body);
    if (!w.ok) fail(w.reason);
    console.log('✅ 已生成 plan 草稿：' + a.output + '（状态 draft / 级别 ' + a.level + ' / ' + ((a.level === 'L0' || a.level === 'L1') ? ((a.lite || a.level === 'L0') ? (a.level + '-lite 三节（plan 即入口）') : 'L1 五节（plan 即入口）') : '完整 4 节') + '）');
    // BACKLOG #56：同一句用户原话只能用于首次代录的文档，L1 多份须首次确认时 --batch 一次代录。
    if (a.level === 'L1') {
      console.log('ℹ️  确认提示：这句用户原话若同时覆盖多份 L1 文档，应在首次确认时就用 --batch 一次代录——逐份确认后，同一句原话不能再用于其他文档。');
    }
  }
}
export default renderPlan;