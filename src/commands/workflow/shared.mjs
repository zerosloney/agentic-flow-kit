import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { RUNTIME_SCRIPTS } from '../../install/runtime-paths.mjs';

const DOC_TYPES = ['intents', 'specs', 'plans', 'incidents'];

export function parseDocHeader(text) {
  const meta = {};
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (m) {
    for (const line of m[1].split(/\r?\n/)) {
      const kv = line.match(/^(\S+):\s*(.*)$/);
      if (kv) meta[kv[1].trim()] = kv[2].trim();
    }
  }
  const h1 = text.match(/^# (.+)$/m);
  let title = h1 ? h1[1].trim() : '';
  const dash = title.match(/\S+\s*(?:[—–]+|\s-\s)\s*(.+)$/);
  if (dash) title = dash[1].trim();
  return { meta, title };
}

// active：活跃状态集（{ doc, incident }，单源 workflow-enums.txt 经 scripts/workflow-enums.mjs 读取器取数）——
// 本文件不得抄枚举字面量（单源纪律）
export function scanWorkflowDocs(target, active) {
  const wfDir = path.join(target, 'workflow');
  if (!fs.existsSync(wfDir)) return null;

  const activeDocs = [];
  let archivedCount = 0;

  for (const type of DOC_TYPES) {
    const dir = path.join(wfDir, type);
    if (!fs.existsSync(dir)) continue;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.md') || entry.name.startsWith('_')) continue;
      const fullPath = path.join(dir, entry.name);
      let content = '';
      try {
        content = fs.readFileSync(fullPath, 'utf8');
      } catch {
        continue;
      }
      const { meta, title } = parseDocHeader(content);
      const status = meta.status || meta['状态'] || 'unknown';
      const level = meta.level || meta['级别'] || '';
      const name = entry.name.slice(0, -3);

      const activeSet = type === 'incidents' ? active.incident : active.doc;
      if (activeSet.has(status.toLowerCase())) {
        activeDocs.push({
          type,
          name,
          file: `workflow/${type}/${entry.name}`,
          status,
          level,
          title,
        });
      } else {
        archivedCount += 1;
      }
    }
  }

  return {
    activeCount: activeDocs.length,
    archivedCount,
    activeDocs,
  };
}

export function scanPipelineRuns(target) {
  const runsDir = path.join(target, '.agents', 'cache', 'pipeline-runs');
  if (!fs.existsSync(runsDir)) {
    return { activeRun: null, historyCount: 0 };
  }
  let files = [];
  try {
    files = fs.readdirSync(runsDir).filter((f) => f.endsWith('.json'));
  } catch {
    return { activeRun: null, historyCount: 0 };
  }
  let activeRun = null;
  for (const f of files) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(runsDir, f), 'utf8'));
      if (data && data.stopType !== 'done' && data.stopType !== 'aborted') {
        if (!activeRun || (data.updatedAt && data.updatedAt > (activeRun.updatedAt || ''))) {
          activeRun = {
            runId: data.runId || f.replace(/\.json$/, ''),
            stage: data.stage || 'unknown',
            stopType: data.stopType || 'in_flight',
            inFlight: Boolean(data.inFlight),
            requirement: data.requirement ? data.requirement.slice(0, 80) : '',
            updatedAt: data.updatedAt || null,
          };
        }
      }
    } catch {
      // ignore corrupt cache file
    }
  }
  return {
    activeRun,
    historyCount: files.length,
  };
}

export function loadPipelineRuns(target) {
  let runsDir = path.join(target, '.agents', 'cache', 'pipeline-runs');
  if (!fs.existsSync(runsDir)) {
    const fallbackDir = path.join(target, '.agents', 'pipeline-runs');
    if (fs.existsSync(fallbackDir)) runsDir = fallbackDir;
  }
  if (!fs.existsSync(runsDir)) return [];
  let files = [];
  try {
    files = fs.readdirSync(runsDir).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
  const runs = [];
  for (const f of files) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(runsDir, f), 'utf8'));
      if (data && typeof data === 'object') {
        runs.push(data);
      }
    } catch {
      // ignore corrupt cache file
    }
  }
  return runs;
}

export async function findActivePlan(target) {
  const plansDir = path.join(target, 'workflow', 'plans');
  if (!fs.existsSync(plansDir)) return null;

  let files;
  try {
    files = fs.readdirSync(plansDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const plans = [];
  for (const f of files) {
    if (!f.isFile() || !f.name.endsWith('.md') || f.name.startsWith('_')) continue;
    const full = path.join(plansDir, f.name);
    try {
      const stat = fs.statSync(full);
      const content = fs.readFileSync(full, 'utf8');
      const { meta, title } = parseDocHeader(content);
      const status = String(meta.status || meta['状态'] || '').toLowerCase();
      plans.push({
        file: path.join('workflow', 'plans', f.name).replace(/\\/g, '/'),
        status,
        mtime: stat.mtimeMs,
        title,
      });
    } catch {
      continue;
    }
  }

  if (plans.length === 0) return null;

  const enumModule = await import(pathToFileURL(path.join(RUNTIME_SCRIPTS, 'workflow-enums.mjs')).href);
  let activeStatuses = enumModule.ENUMS['doc.status.active'];
  try {
    activeStatuses = enumModule.loadEnums(path.join(target, '.agents', 'config', 'workflow-enums.txt'))['doc.status.active'];
  } catch {
    // 裸仓库 / 测试夹具没有已安装枚举时，使用 kit 自带单源；已安装项目以目标项目枚举为准。
  }
  const active = new Set(activeStatuses);
  const activePlans = plans.filter((p) => active.has(p.status)).sort((a, b) => b.mtime - a.mtime);
  return activePlans[0]?.file || null;
}

export function renderIncident({ topic, level = 'L1', module = 'general', date }) {
  const fm = `---\n状态: open\n级别: ${level}\n发现: ${date}\n来源: self\n影响环境: none\n模块: ${module}\n---\n`;
  const body = `# INCIDENT — ${date} ${topic}
<!-- 复制为 YYYY-MM-DD-<主题>.md；线上或实测发现的功能缺陷都记录，历史 BUG 可回填 -->
<!-- frontmatter 受限子集（2026-09-13）：状态∈open/fixed/closed（严格枚举，附注写备注键）；级别∈L1/L2/L3；闭环引擎启用前的回填件加一行 \`流程: legacy\`（豁免级别/配对检查）；正文不再写状态/级别/发现行 -->
<!-- 归因两键（2026-10-11 incident-attribution 起新建件必填，check-loop 检查 24 校验）：锚前存量不回填；「来源」是缺陷发现方（供来源×环境交叉表机器复算，替代逐件人工判读），「影响环境」写实际触达环境（未触达写 none） -->

## 时间线
- <发现 → 定位 → 止血 → 恢复，带时刻>
<!-- 草稿经用户过目/确认后，再在本小节补一行确认条目（原话或标 chat-delegated）；未过目不写 -->

## 影响面
- <页面 / 接口 / 数据范围>

## 根因
<一句话；深层原因另起一行>

## 为什么之前没拦住
<门禁 / 测试 / 规范各查一遍：哪一层本可以拦住>

## 复盘三件套（缺一不可）

> 目的：让事故真正回到 Plan，不让「防复发」承诺停留在文档里。模块已逐步上线，事故可能来自 dev / staging / prod 任一环境。

1. 结构性修复
   - 修复 commit：<SHA + 改动文件清单>
   - 影响环境：dev / staging / prod（已上线模块若波及 prod，需附影响用户数 / 持续时长 / 是否回滚）
   - 是否需要新 intent：
     - 是 → ../intents/${date}-${topic}.md（根因属「门禁缺位 / 规范未落地 / 系统性问题」时强制立，即使结构性修复已完成）
     - 否 → 理由：<根因属实现 bug、单点修复已完成，且已有规范条目覆盖>

2. 防复发验证（必须落到自动化用例或回归清单条目，禁止只写「已人工验证」）
   - 自动化用例：tests/<测试文件>（<用例名 / 数量>）
   - 或 test 步骤：.agents/commands/stages.md Test 章 + <具体操作>
   - 或回归清单条目：workflow/regression-checklist.md（防复发验证节追加一行）

3. 规范条目（必须有可追溯的落点）
   - 落点（多选）：AGENTS.md <章节> / 包内运行时脚本（\`flow-kit run\`，上游工程包）/ .agents/skills/<skill> / .agents/commands/<cmd> / 回归清单 §<章节>
   - 引用：commit <SHA> / 文件:<路径>#L<行>
   - 若无新增条目，理由：<已有条目覆盖，说明条目位置>
`;
  return fm + body;
}

// suggestedCommand 是 shell 风格展示串，但执行走 shell:false 数组参数：拼串时含空白路径加引号，
// 执行前按引号还原为单个参数，避免路径断裂与 shell 元字符注入。
export function splitCommandString(cmd) {
  const parts = [];
  let cur = '';
  let quote = null;
  for (const ch of String(cmd)) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ' ' || ch === '\t') {
      if (cur !== '') {
        parts.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur !== '') parts.push(cur);
  return parts;
}

export { quoteCommandArg } from '../../kernel/quote-command-arg.mjs';

export function runScript({ scriptFile, target, args = [], isJson = false }) {
  const result = spawnSync(process.execPath, [scriptFile, ...args], {
    cwd: target,
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      FLOW_KIT_PROJECT_ROOT: target,
      FLOW_KIT_RUNTIME_SCRIPTS: RUNTIME_SCRIPTS,
      FLOW_KIT_TARGET: target,
    },
  });
  if (result.error) {
    const err = new Error(`workflow script execution failed: ${result.error.message}`);
    err.code = 'IO';
    throw err;
  }
  return result;
}

// runWorkflowScript（2026-12-06 WP-A）：脚本位于包内 RUNTIME_SCRIPTS 时进程内 import 调起
// （runCli 返回 spawnSync 同形状 {status, stdout, stderr}），省去每脚本 ~66ms 的 node 子进程启动
// （同 URL 的动态 import 由 ESM loader 天然缓存）；其余位置（外部 / 目标项目安装副本）保持
// spawnSync 语义不变。仅限已声明 runCli 导出的三个脚本。
const inProcessScripts = new Set(['workflows-check.mjs', 'check-pipeline-state.mjs', 'gen-workflow-index.mjs']);

export async function runWorkflowScript({ scriptFile, target, args = [] }) {
  if (scriptFile.startsWith(RUNTIME_SCRIPTS + path.sep) && inProcessScripts.has(path.basename(scriptFile))) {
    const mod = await import(pathToFileURL(scriptFile).href);
    const res = await mod.runCli({
      root: target,
      args,
      ...(path.basename(scriptFile) === 'check-pipeline-state.mjs' ? { runtimeScripts: RUNTIME_SCRIPTS } : {}),
    });
    // runCli 不写流：输出进缓冲返回，与 spawnSync「子进程直写自己的 stdout/stderr、调用方读 res」形状一致
    return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
  }
  return runScript({ scriptFile, target, args });
}
