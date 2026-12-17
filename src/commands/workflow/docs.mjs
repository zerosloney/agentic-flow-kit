import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { flag } from '../../cli/args.mjs';
import { RUNTIME_SCRIPTS } from '../../install/runtime-paths.mjs';
import {
  runScript,
  runWorkflowScript,
  renderIncident,
  scanWorkflowDocs,
  scanPipelineRuns,
} from './shared.mjs';

export async function checkCommand(ctx) {
  const { t, isJson, isStrict, target, wfDir, pipelinesDir, pipelineCfg } = ctx;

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
      const res = await runWorkflowScript({ scriptFile: script, target, args: ['--root', target, ...(isJson ? ['--json'] : [])] });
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
      const res = await runWorkflowScript({ scriptFile: script, target, args: ['--root', target, ...(isJson ? ['--json'] : [])] });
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
    const indexPath = path.join(target, 'workflow', 'INDEX.md');
    let skipIndexCheck = false;
    if (!fs.existsSync(indexPath)) {
      try {
        const mf = JSON.parse(fs.readFileSync(path.join(target, '.agents', 'install-manifest.json'), 'utf8'));
        if (mf?.files && typeof mf.files === 'object' && !('workflow/INDEX.md' in mf.files)) {
          skipIndexCheck = true;
        }
      } catch { /* no manifest or corrupt manifest -> run check as before */ }
    }
    if (!skipIndexCheck) {
      const script = path.join(RUNTIME_SCRIPTS, 'gen-workflow-index.mjs');
      if (fs.existsSync(script)) {
        const res = await runWorkflowScript({ scriptFile: script, target, args: ['--check'] });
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

export async function buildCommand(ctx) {
  const { args, t, target, isJson, wfDir } = ctx;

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
  const res = await runWorkflowScript({ scriptFile: script, target, args: passArgs });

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

export async function statusCommand(ctx) {
  const { t, isEn, target, isJson, pipelinesDir } = ctx;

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

export async function boardCommand(ctx) {
  const { args, t, target, isJson } = ctx;

  const boardDir = path.join(target, '.agents', 'board');
  if (!fs.existsSync(boardDir) || !fs.existsSync(path.join(boardDir, 'index.html'))) {
    const err = new Error(t('error.boardAssetsMissing'));
    err.code = 'TARGET_MISSING';
    throw err;
  }
  const script = path.join(RUNTIME_SCRIPTS, 'ensure-board.mjs');
  if (!fs.existsSync(script)) {
    const err = new Error(`workflow script not found: ${script}`);
    err.code = 'UNKNOWN_SCRIPT';
    throw err;
  }
  const passArgs = [];
  const portVal = args.port || args['port'];
  if (portVal) {
    passArgs.push('--port', String(portVal));
  }
  if (flag(args, 'no-open')) {
    passArgs.push('--no-open');
  }
  const res = runScript({ scriptFile: script, target, args: passArgs, isJson });
  if (isJson) {
    const output = (res.stdout + (res.stderr ? '\n' + res.stderr : '')).trim();
    const mUrl = output.match(/https?:\/\/127\.0\.0\.1:\d+/);
    const mPid = output.match(/pid\s+(\d+)/);
    console.log(JSON.stringify({
      ok: res.status === 0,
      exitCode: res.status,
      url: mUrl ? mUrl[0] : null,
      pid: mPid ? Number(mPid[1]) : null,
      output,
    }, null, 2));
    return res.status === 0 ? 0 : 1;
  }
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  return res.status ?? 1;
}

export async function archiveCommand(ctx) {
  const { args, t, target, isJson, wfDir } = ctx;

  if (!fs.existsSync(wfDir)) {
    const err = new Error(t('error.workflowDirMissing', { dir: wfDir }));
    err.code = 'TARGET_MISSING';
    throw err;
  }
  const script = path.join(RUNTIME_SCRIPTS, 'archive-sweep.mjs');
  if (!fs.existsSync(script)) {
    const err = new Error(`workflow script not found: ${script}`);
    err.code = 'UNKNOWN_SCRIPT';
    throw err;
  }
  const passArgs = [];
  const windowVal = args.window ?? args['window'];
  if (windowVal !== undefined && windowVal !== null && windowVal !== '') {
    passArgs.push(`--window=${windowVal}`);
  }
  const execute = flag(args, 'execute');
  if (execute) {
    passArgs.push('--execute');
  }
  const res = runScript({ scriptFile: script, target, args: passArgs, isJson });
  if (isJson) {
    const output = (res.stdout + (res.stderr ? '\n' + res.stderr : '')).trim();
    const candMatch = output.match(/候选\s+(\d+)\s+篇\s*\/\s*(\d+)\s+族/);
    const windowMatch = output.match(/窗口\s+(\d+)\s+天/);
    console.log(JSON.stringify({
      ok: res.status === 0,
      exitCode: res.status,
      execute,
      windowDays: windowMatch ? Number(windowMatch[1]) : (windowVal ? Number(windowVal) : 21),
      candidates: candMatch ? Number(candMatch[1]) : 0,
      families: candMatch ? Number(candMatch[2]) : 0,
      output,
    }, null, 2));
    return res.status === 0 ? 0 : 1;
  }
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  return res.status ?? 1;
}

export async function newCommand(ctx) {
  const { args, t, isEn, target, isJson } = ctx;

  const topic = args.topic || args['topic'];
  if (!topic || typeof topic !== 'string' || !topic.trim()) {
    const err = new Error(t('error.workflowNewMissingTopic'));
    err.code = 'BAD_ARGS';
    throw err;
  }
  const cleanTopic = topic.trim();
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(cleanTopic)) {
    const err = new Error(t('error.workflowNewInvalidTopic', { topic: cleanTopic }));
    err.code = 'BAD_ARGS';
    throw err;
  }

  const rawLevel = args.level || args['level'] || 'L1';
  const level = String(rawLevel).toUpperCase();
  if (!['L0', 'L1', 'L2', 'L3'].includes(level)) {
    const err = new Error(t('error.workflowNewInvalidLevel', { level: rawLevel }));
    err.code = 'BAD_ARGS';
    throw err;
  }

  let type = String(args.type || args['type'] || '').toLowerCase();
  if (!type) {
    type = (level === 'L0' || level === 'L1') ? 'plan' : 'intent';
  } else {
    if (!['plan', 'intent', 'spec', 'incident'].includes(type)) {
      const err = new Error(t('error.workflowNewInvalidType', { type }));
      err.code = 'BAD_ARGS';
      throw err;
    }
  }

  let moduleName = args.module || args['module'] || '';
  if (!moduleName) {
    const modFile = path.join(target, '.agents', 'config', 'workflow-modules.txt');
    if (fs.existsSync(modFile)) {
      try {
        const lines = fs.readFileSync(modFile, 'utf8')
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l && !l.startsWith('#'));
        if (lines.length > 0) {
          moduleName = lines[0];
        }
      } catch {
        /* 首行提取失败保持缺省模块名 */
      }
    }
  }
  if (!moduleName) {
    moduleName = type === 'incident' ? 'general' : 'pipeline';
  }

  const dirMap = {
    plan: 'plans',
    intent: 'intents',
    spec: 'specs',
    incident: 'incidents',
  };
  // 文件名日期取本地日历日（BACKLOG #58 ③）——UTC 日会在东八区 0–8 点比本地早一天，
  // 与按本地日期命名的文档口径不一致。单源 = local-date.mjs（fill-plan 同款）。
  const { localToday } = await import(pathToFileURL(path.join(RUNTIME_SCRIPTS, 'local-date.mjs')).href);
  const today = localToday();
  const fileName = `${today}-${cleanTopic}.md`;
  const relPath = `workflow/${dirMap[type]}/${fileName}`;
  const absPath = path.join(target, 'workflow', dirMap[type], fileName);

  const force = flag(args, 'force');
  const dryRun = flag(args, 'dry-run');

  if (fs.existsSync(absPath) && !force && !dryRun) {
    const err = new Error(t('error.workflowNewFileExists', { file: relPath }));
    err.code = 'FILE_EXISTS';
    throw err;
  }

  const lite = flag(args, 'lite') || level === 'L0';
  const notes = args.notes || args['notes'] || '';
  let content = '';

  if (type === 'plan') {
    const { renderPlan } = await import(pathToFileURL(path.join(RUNTIME_SCRIPTS, 'fill-plan.mjs')).href);
    const res = renderPlan({ topic: cleanTopic, level, date: today, lite });
    content = res.body;
    if (moduleName !== 'pipeline') {
      content = content.replace(/^模块:\s*pipeline$/m, `模块: ${moduleName}`);
    }
  } else if (type === 'intent') {
    const { renderIntent } = await import(pathToFileURL(path.join(RUNTIME_SCRIPTS, 'fill-intent.mjs')).href);
    const res = renderIntent({ topic: cleanTopic, module: moduleName, level, notes, date: today });
    content = res.body;
  } else if (type === 'spec') {
    const { renderSpec } = await import(pathToFileURL(path.join(RUNTIME_SCRIPTS, 'fill-spec.mjs')).href);
    const res = renderSpec({ topic: cleanTopic, level, date: today });
    content = res.body;
    if (moduleName !== 'pipeline') {
      content = content.replace(/^模块:\s*pipeline$/m, `模块: ${moduleName}`);
    }
  } else if (type === 'incident') {
    content = renderIncident({ topic: cleanTopic, level, module: moduleName, date: today });
  }

  if (dryRun) {
    if (isJson) {
      console.log(JSON.stringify({
        ok: true,
        dryRun: true,
        file: relPath,
        absolutePath: absPath,
        type,
        level,
        module: moduleName,
        topic: cleanTopic,
        content,
      }, null, 2));
      return 0;
    }
    console.log(isEn
      ? `[dry-run] Would create ${relPath} (type: ${type}, level: ${level}, module: ${moduleName})`
      : `[dry-run] 将生成 ${relPath}（类型: ${type}，级别: ${level}，模块: ${moduleName}）`);
    console.log('\n' + content);
    return 0;
  }

  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, content, 'utf8');

  if (isJson) {
    console.log(JSON.stringify({
      ok: true,
      dryRun: false,
      file: relPath,
      absolutePath: absPath,
      type,
      level,
      module: moduleName,
      topic: cleanTopic,
    }, null, 2));
    return 0;
  }

  console.log(t('workflow.newCreated', { file: relPath, type, level, module: moduleName }));
  // BACKLOG #65：L1 plan 生成成功后给出 --batch 提示（提示单源 = stage-gates.BATCH_HINT）。
  // 与 fill-plan 一致：仅实际生成、非 --json、非 dry-run；L2/L3 不走批量通道。
  if (type === 'plan' && level === 'L1') {
    const { BATCH_HINT } = await import(pathToFileURL(path.join(RUNTIME_SCRIPTS, 'stage-gates.mjs')).href);
    console.log(BATCH_HINT);
  }
  return 0;
}
