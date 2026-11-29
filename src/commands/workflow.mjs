import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { flag } from '../cli/args.mjs';
import { resolveTarget } from '../install/target.mjs';
import { RUNTIME_SCRIPTS } from '../install/runtime-paths.mjs';

const DOC_TYPES = ['intents', 'specs', 'plans', 'incidents'];

function parseDocHeader(text) {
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

export function getWorkflowHelp(subcommand, lang = 'zh-CN') {
  const isEn = lang === 'en';
  const sub = String(subcommand || '').toLowerCase();

  if (sub === 'check' || sub === 'verify' || sub === 'lint') {
    return isEn
      ? `Usage: flow-kit workflow check [--target <dir>] [--strict] [--json]

Verify orchestration specs (.agents/pipelines/*.md), pipeline state machine closure, and workflow/INDEX.md consistency.

Options:
  --target <dir>  Target project root (default: current directory)
  --strict        Strict mode: fail on advisory warnings (W1-W4)
  --json          Output verification results as structured JSON
  -h, --help      Show help for check subcommand`
      : `用法：flow-kit workflow check [--target <dir>] [--strict] [--json]

校验编排脚本规范（.agents/pipelines/*.md）、pipeline 状态机闭包契约与 workflow/INDEX.md 一致性。

选项：
  --target <dir>  目标项目根目录（缺省为当前目录）
  --strict        严格模式：存在告警（W1-W4）时判红返回非零
  --json          以结构化 JSON 格式输出校验结果
  -h, --help      显示 check 子命令帮助`;
  }

  if (sub === 'build' || sub === 'gen' || sub === 'index') {
    return isEn
      ? `Usage: flow-kit workflow build [--target <dir>] [--dry-run] [--json]

Regenerate workflow/INDEX.md active layers and task projections (aggregating intents, specs, plans, incidents, and confirmations).

Options:
  --target <dir>  Target project root (default: current directory)
  --dry-run       Preview diff without writing files to disk
  --json          Output build summary as JSON
  -h, --help      Show help for build subcommand`
      : `用法：flow-kit workflow build [--target <dir>] [--dry-run] [--json]

重新生成 workflow/INDEX.md 活跃层索引与任务投影（聚合 intents、specs、plans、incidents 与确认台账）。

选项：
  --target <dir>  目标项目根目录（缺省为当前目录）
  --dry-run       仅预览生成摘要与差异，不写盘
  --json          以 JSON 格式输出生成摘要
  -h, --help      显示 build 子命令帮助`;
  }

  if (sub === 'status') {
    return isEn
      ? `Usage: flow-kit workflow status [--target <dir>] [--json]

Display workflow active documents, task projections, and pipeline execution status.

Options:
  --target <dir>  Target project root (default: current directory)
  --json          Output status details as JSON
  -h, --help      Show help for status subcommand`
      : `用法：flow-kit workflow status [--target <dir>] [--json]

查看目标项目中 workflow 活跃文档、任务投影与 pipeline 流水线执行状态。

选项：
  --target <dir>  目标项目根目录（缺省为当前目录）
  --json          以 JSON 格式输出状态详情
  -h, --help      显示 status 子命令帮助`;
  }

  return isEn
    ? `Usage:
  flow-kit workflow <check|build|status> [options]
  flow-kit pipeline <check|build|status> [options]

Subcommands:
  check   Verify orchestration specs, state machine closure, and index consistency (default)
  build   Generate or update workflow/INDEX.md active layers and task projections
  status  Display active workflow documents, task projections, and pipeline run status
  help    Show this help message or help for a specific subcommand

Options:
  --target <dir>     Target project root (default: current directory)
  --json             Output result as JSON
  --strict           Strict mode: fail on warnings (for check)
  --dry-run          Preview generation diff without writing to disk (for build)
  --lang zh-CN|en    Language for help output
  --help, -h         Show help

Examples:
  flow-kit workflow check
  flow-kit workflow build --dry-run
  flow-kit workflow status
  flow-kit pipeline check
  flow-kit workflow help check`
    : `用法：
  flow-kit workflow <check|build|status> [选项]
  flow-kit pipeline <check|build|status> [选项]

子命令：
  check   校验编排脚本规范、状态机闭包契约与索引一致性（缺省）
  build   生成或刷新 workflow/INDEX.md 活跃层索引与任务投影
  status  查看当前活跃文档、任务投影与流水线执行状态
  help    显示帮助信息或指定子命令的帮助

选项：
  --target <dir>     目标项目根目录（缺省为当前目录）
  --json             以 JSON 格式输出结果
  --strict           严格模式：遇告警返回非零退出码（用于 check）
  --dry-run          仅预览生成差异，不写盘（用于 build）
  --lang zh-CN|en    帮助信息输出语言
  --help, -h         显示帮助信息

示例：
  flow-kit workflow check
  flow-kit workflow build --dry-run
  flow-kit workflow status
  flow-kit pipeline check
  flow-kit workflow help check`;
}

function runScript({ scriptFile, target, args = [], isJson = false }) {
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

export async function workflowCommand({ args, t, lang = 'zh-CN' }) {
  const isEn = lang === 'en' || flag(args, 'en') || args.lang === 'en';
  const effectiveLang = isEn ? 'en' : 'zh-CN';
  const hasHelpFlag = flag(args, 'help') || flag(args, 'h') || args._.includes('-h') || args._.includes('--help');
  const rawSub = args._.slice(1).find((a) => !a.startsWith('-')) || null;

  if (args._[1] === 'help' || args._[1] === '-h' || args._[1] === '--help') {
    const targetSub = args._[2] && !args._[2].startsWith('-') ? args._[2] : null;
    console.log(getWorkflowHelp(targetSub, effectiveLang));
    return 0;
  }

  if (hasHelpFlag) {
    console.log(getWorkflowHelp(rawSub, effectiveLang));
    return 0;
  }

  const subcommand = (rawSub || 'check').toLowerCase();
  const target = resolveTarget(args);
  const isJson = flag(args, 'json');
  const isStrict = flag(args, 'strict');

  const wfDir = path.join(target, 'workflow');
  const pipelinesDir = path.join(target, '.agents', 'pipelines');
  const pipelineCfg = path.join(target, '.agents', 'config', 'pipeline.json');

  switch (subcommand) {
    case 'check':
    case 'verify':
    case 'lint': {
      const hasWf = fs.existsSync(wfDir);
      const hasPipelines = fs.existsSync(pipelinesDir);

      if (!hasWf && !hasPipelines) {
        if (isJson) {
          console.log(JSON.stringify({ ok: true, skipped: true, reason: 'no workflow or pipelines directory' }, null, 2));
        } else {
          console.log(t('workflow.checkSkipped'));
        }
        return 0;
      }

      let pipelinesResult = null;
      let stateResult = null;
      let indexResult = null;
      let ok = true;

      // 1. Lint .agents/pipelines/*.md
      if (hasPipelines) {
        const script = path.join(RUNTIME_SCRIPTS, 'workflows-check.mjs');
        if (fs.existsSync(script)) {
          const res = runScript({ scriptFile: script, target, args: ['--root', target, ...(isJson ? ['--json'] : [])], isJson });
          if (isJson) {
            try {
              pipelinesResult = JSON.parse(res.stdout);
            } catch {
              pipelinesResult = { ok: res.status === 0, raw: res.stdout };
            }
            if (pipelinesResult.errorCount > 0 || res.status !== 0) ok = false;
            if (isStrict && pipelinesResult.warningCount > 0) ok = false;
          } else {
            if (res.stdout) process.stdout.write(res.stdout);
            if (res.stderr) process.stderr.write(res.stderr);
            if (res.status !== 0) ok = false;
            if (isStrict && res.stdout.includes('⚠️')) ok = false;
          }
        } else {
          const err = new Error(`workflow script not found: ${script}`);
          err.code = 'UNKNOWN_SCRIPT';
          throw err;
        }
      }

      // 2. Check pipeline state closure if pipeline.json exists
      if (fs.existsSync(pipelineCfg)) {
        const script = path.join(RUNTIME_SCRIPTS, 'check-pipeline-state.mjs');
        if (fs.existsSync(script)) {
          const res = runScript({ scriptFile: script, target, args: ['--root', target, ...(isJson ? ['--json'] : [])], isJson });
          if (isJson) {
            try {
              stateResult = JSON.parse(res.stdout);
            } catch {
              stateResult = { ok: res.status === 0, raw: res.stdout };
            }
            if (res.status !== 0 || (stateResult && stateResult.ok === false)) ok = false;
          } else {
            if (res.stdout) process.stdout.write(res.stdout);
            if (res.stderr) process.stderr.write(res.stderr);
            if (res.status !== 0) ok = false;
          }
        } else {
          const err = new Error(`workflow script not found: ${script}`);
          err.code = 'UNKNOWN_SCRIPT';
          throw err;
        }
      }

      // 3. Check workflow/INDEX.md consistency if workflow/ exists
      if (hasWf) {
        const script = path.join(RUNTIME_SCRIPTS, 'gen-workflow-index.mjs');
        if (fs.existsSync(script)) {
          const res = runScript({ scriptFile: script, target, args: ['--check'], isJson });
          if (isJson) {
            indexResult = {
              ok: res.status === 0,
              summary: (res.stdout + (res.stderr ? '\n' + res.stderr : '')).trim(),
            };
            if (res.status !== 0) ok = false;
          } else {
            if (res.stdout) process.stdout.write(res.stdout);
            if (res.stderr) process.stderr.write(res.stderr);
            if (res.status !== 0) ok = false;
          }
        } else {
          const err = new Error(`workflow script not found: ${script}`);
          err.code = 'UNKNOWN_SCRIPT';
          throw err;
        }
      }

      if (isJson) {
        console.log(JSON.stringify({
          ok,
          exitCode: ok ? 0 : 1,
          strict: isStrict,
          checks: {
            pipelines: pipelinesResult,
            pipelineState: stateResult,
            workflowIndex: indexResult,
          },
        }, null, 2));
        return ok ? 0 : 1;
      }

      if (ok) {
        console.log(t('workflow.checkOk'));
        return 0;
      }
      return 1;
    }

    case 'build':
    case 'gen':
    case 'index': {
      if (!fs.existsSync(wfDir)) {
        const err = new Error(t('error.workflowDirMissing', { dir: wfDir }));
        err.code = 'TARGET_MISSING';
        throw err;
      }
      const script = path.join(RUNTIME_SCRIPTS, 'gen-workflow-index.mjs');
      if (!fs.existsSync(script)) {
        const err = new Error(`workflow script not found: ${script}`);
        err.code = 'UNKNOWN_SCRIPT';
        throw err;
      }
      const dryRun = flag(args, 'dry-run');
      const passArgs = dryRun ? ['--dry-run'] : [];
      const res = runScript({ scriptFile: script, target, args: passArgs, isJson });

      if (isJson) {
        console.log(JSON.stringify({
          ok: res.status === 0,
          exitCode: res.status,
          dryRun,
          output: (res.stdout + (res.stderr ? '\n' + res.stderr : '')).trim(),
        }, null, 2));
        return res.status === 0 ? 0 : 1;
      }
      if (res.stdout) process.stdout.write(res.stdout);
      if (res.stderr) process.stderr.write(res.stderr);
      if (res.status === 0 && !dryRun) {
        console.log(t('workflow.buildOk'));
      }
      return res.status ?? 1;
    }

    case 'status': {
      // 活跃状态单源取数（2026-09-25 enum-single-source）：经唯一读取器加载即校验，fail-loud
      const { ENUMS } = await import(pathToFileURL(path.join(RUNTIME_SCRIPTS, 'workflow-enums.mjs')).href);
      const wfStatus = scanWorkflowDocs(target, {
        doc: new Set(ENUMS['doc.status.active']),
        incident: new Set(ENUMS['incident.status.active']),
      });
      const pipeStatus = scanPipelineRuns(target);
      const pipelinesDirExists = fs.existsSync(pipelinesDir);
      let pipelineSpecs = [];
      if (pipelinesDirExists) {
        try {
          pipelineSpecs = fs.readdirSync(pipelinesDir).filter((f) => f.endsWith('.md') && !f.startsWith('_'));
        } catch {
          // ignore
        }
      }

      if (isJson) {
        console.log(JSON.stringify({
          ok: true,
          workflow: wfStatus,
          pipelines: {
            configured: pipelinesDirExists,
            specs: pipelineSpecs,
          },
          execution: pipeStatus,
        }, null, 2));
        return 0;
      }

      console.log(t('workflow.statusTitle'));
      if (wfStatus) {
        const docSummary = isEn
          ? `  Workflow documents: ${wfStatus.activeCount} active | ${wfStatus.archivedCount} archived`
          : `  工作流文档：活跃 ${wfStatus.activeCount} 篇 ｜ 档案 ${wfStatus.archivedCount} 篇`;
        console.log(docSummary);
        for (const doc of wfStatus.activeDocs) {
          console.log(`    - [${doc.type.toUpperCase()}] ${doc.name} (${doc.level || 'L?'}, ${doc.status}) ${doc.title ? `— ${doc.title}` : ''}`);
        }
      } else {
        console.log(isEn ? '  Workflow documents: (no workflow/ directory)' : '  工作流文档：（未发现 workflow/ 目录）');
      }

      const pipeSummary = isEn
        ? `  Pipeline specs: ${pipelineSpecs.length} defined (.agents/pipelines/)`
        : `  流水线编排：已定义 ${pipelineSpecs.length} 份编排规范（.agents/pipelines/）`;
      console.log(pipeSummary);

      if (pipeStatus.activeRun) {
        const r = pipeStatus.activeRun;
        console.log(isEn
          ? `  Execution: Active run ${r.runId} [stage=${r.stage}, stopType=${r.stopType}]${r.inFlight ? ' (in-flight)' : ''}`
          : `  执行状态：活跃 Run ${r.runId} [阶段=${r.stage}, 停机点=${r.stopType}]${r.inFlight ? ' (执行中)' : ''}`);
        if (r.requirement) {
          console.log(`    - Requirement: ${r.requirement}`);
        }
      } else {
        console.log(isEn
          ? `  Execution: No active run (${pipeStatus.historyCount} history records)`
          : `  执行状态：无活跃运行中 Run（共 ${pipeStatus.historyCount} 条历史记录）`);
      }

      return 0;
    }

    default: {
      const err = new Error(t('error.workflowUsage', { subcommand }));
      err.code = 'BAD_ARGS';
      throw err;
    }
  }
}
