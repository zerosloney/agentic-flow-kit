import fs from 'node:fs';
import path from 'node:path';
import { flag } from '../../cli/args.mjs';
import {
  parseDag, renderAsciiGraph, renderMermaidGraph, DagEngine,
  RUN_STATUS, DAG_RUNS_DIR_REL,
  readDagRun, abortDagRun,
} from '../../workflow/dag-engine.mjs';
import {
  MERGE_STRATEGY,
  CLEANUP_POLICY,
} from '../../workflow/worktree-arbiter.mjs';
import {
  listDagPresets,
  scaffoldDagPipeline,
} from '../../workflow/dag-presets.mjs';
import { AGENT_CONTRACTS_REL } from '../../governance/agent-gateway.mjs';
import {
  evaluateDagRunForCi,
  formatDagCiMarkdown,
} from '../../workflow/dag-ci-bridge.mjs';
import { getWorkflowHelp } from './help.mjs';
import { createAgentExecutorAdapter } from '../../workflow/agent-executor.mjs';
import { exitCodeForError } from '../../cli/exit.mjs';

// 运行时防御/冲突类失败应以 EXIT.CONFLICT 收口，而不是笼统的 1。
const DAG_CONFLICT_ERROR_CODES = Object.freeze([
  'CIRCUIT_OPEN',
  'CRITICAL_TAINT_OUTPUT',
  'CRITICAL_TAINT_BLOCKED',
  'TAINTED_SINK_BLOCKED',
  'UNRESOLVED_CRITICAL_TAINT',
  'RUNTIME_DEFENSE_BLOCKED',
  'TAINT_LEDGER_CORRUPT',
  'WORKTREE_MERGE_CONFLICT',
]);

// 门禁定义/探针名等调用方用法错误必须以 EXIT.USAGE(2) 收口。
const DAG_USAGE_ERROR_CODES = Object.freeze([
  'BAD_GATE_USAGE',
]);

function collectDagFailureTexts(result) {
  const texts = [];
  const push = (value) => {
    if (typeof value === 'string') {
      if (value) texts.push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) push(item);
      return;
    }
    if (value && typeof value === 'object') {
      push(value.code);
      push(value.reason);
      push(value.error);
      push(value.message);
      push(value.defectFingerprints);
    }
  };

  for (const node of Object.values(result?.nodes || {})) {
    push(node?.error);
    push(node?.blockReason);
    push(node?.mergeOutcome);
  }
  for (const entry of result?.history || []) {
    push(entry?.code);
    push(entry?.reason);
    push(entry?.error);
    push(entry?.rejection);
  }
  return texts;
}

function dagRunExitCode(result) {
  if (result?.status === RUN_STATUS.COMPLETED) return 0;
  const texts = collectDagFailureTexts(result);
  for (const code of DAG_USAGE_ERROR_CODES) {
    if (texts.some((text) => text.includes(code))) {
      return exitCodeForError({ code });
    }
  }
  for (const code of DAG_CONFLICT_ERROR_CODES) {
    if (texts.some((text) => text.includes(code))) {
      return exitCodeForError({ code });
    }
  }
  return 1;
}

// graph/渲染英文标签（键名单源 = dag-engine 的 DEFAULT_GRAPH_LABELS 键集）；中文走引擎缺省，不传 labels
const EN_GRAPH_LABELS = {
  concurrency: 'Concurrency',
  topoOrder: 'Topological execution order',
  topoGraph: 'Node dependency graph',
  role: 'role',
  model: 'model',
  action: 'action',
  deps: 'deps',
  triggers: 'triggers',
  root: 'Root node',
  end: 'End',
  verified: 'Topology verified (acyclic, valid directed-acyclic graph structure)',
};

export async function dagCommand(ctx) {
  const { args, t, isEn, effectiveLang, positionalAfterSub, isJson, target } = ctx;

  const action = String(positionalAfterSub[0] || 'status').toLowerCase();
  const dagActionArgs = positionalAfterSub.slice(1);

  // 读取用户提供的流水线定义文件：先按 cwd 解析，miss 再按 target 解析
  const readDagDefinition = (rawFile) => {
    if (!rawFile) {
      const err = new Error(t('workflow.dagRunMissingFile'));
      err.code = 'BAD_ARGS';
      throw err;
    }
    let dagPath = path.resolve(rawFile);
    if (!fs.existsSync(dagPath)) {
      const alt = path.resolve(target, rawFile);
      if (fs.existsSync(alt)) dagPath = alt;
    }
    if (!fs.existsSync(dagPath)) {
      const err = new Error(t('workflow.dagFileNotFound', { file: rawFile }));
      err.code = 'BAD_ARGS';
      throw err;
    }
    let definition;
    try {
      definition = JSON.parse(fs.readFileSync(dagPath, 'utf8'));
    } catch (cause) {
      const err = new Error(t('workflow.dagFileInvalidJson', { file: dagPath, detail: cause.message }));
      err.code = 'INVALID_JSON';
      throw err;
    }
    return definition;
  };

  // 列出 dag-runs 目录下全部快照（损坏文件跳过，按 updatedAt 升序，最新在末尾）
  const listDagRuns = () => {
    const runsDir = path.join(target, DAG_RUNS_DIR_REL);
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
        if (data && typeof data === 'object') runs.push(data);
      } catch {
        // ignore corrupt snapshot file
      }
    }
    runs.sort((a, b) => String(a.updatedAt || '').localeCompare(String(b.updatedAt || '')));
    return runs;
  };

  const printDagNodeStates = (nodes) => {
    for (const state of Object.values(nodes || {})) {
      console.log(t('workflow.dagNodeLine', { id: state.id, role: state.role, status: state.status }));
    }
  };

  const printPendingApprovals = (runId, nodes) => {
    const pending = Object.values(nodes || {}).filter((n) => n && n.status === 'AWAITING_APPROVAL');
    for (const n of pending) {
      console.log(t('workflow.dagAwaitingApprovalHint', {
        runId,
        nodeId: n.id,
        prompt: n.approval?.prompt || n.id,
      }));
    }
  };

  const resolveResumeRunId = (explicitRunId) => {
    if (explicitRunId) return String(explicitRunId);
    const runs = listDagRuns();
    if (runs.length === 0) {
      const err = new Error(t('workflow.dagNoRunsToResume', { dir: DAG_RUNS_DIR_REL }));
      err.code = 'BAD_ARGS';
      throw err;
    }
    return String(runs[runs.length - 1].runId || '');
  };

  const parseBudgetOverride = () => {
    const out = {};
    let hasAny = false;
    const parsePos = (raw, flagName) => {
      if (raw === undefined || raw === null) return null;
      const num = Number(raw);
      if (!Number.isFinite(num) || num <= 0) {
        const err = new Error(t('workflow.dagBadBudgetOption', { flag: flagName, value: String(raw) }));
        err.code = 'BAD_ARGS';
        throw err;
      }
      hasAny = true;
      return num;
    };
    const tokens = parsePos(args['budget-tokens'], '--budget-tokens');
    const cost = parsePos(args['budget-cost'], '--budget-cost');
    const ms = parsePos(args['budget-ms'], '--budget-ms');
    if (tokens !== null) out.maxTokens = tokens;
    if (cost !== null) out.maxCostUsd = cost;
    if (ms !== null) out.maxDurationMs = ms;
    return hasAny ? out : null;
  };

  const executeResume = async (runId, approvalOpt = null) => {
    const budgetOverride = parseBudgetOverride();
    readDagRun(target, runId);
    const agentExecutor = args.executor
      ? createAgentExecutorAdapter(String(args.executor), { target })
      : null;
    const engine = DagEngine.load(target, runId, null, agentExecutor ? { agentExecutor } : {});
    const resolvedApprovalNodeId = approvalOpt?.decision
      ? (approvalOpt.nodeId || (engine.getPendingApprovals().length === 1 ? engine.getPendingApprovals()[0].nodeId : '-'))
      : null;
    const result = await engine.resume({
      ...(approvalOpt ? { approval: approvalOpt } : {}),
      ...(budgetOverride ? { budgetOverride } : {}),
    });
    const ok = result.status === RUN_STATUS.COMPLETED || result.status === RUN_STATUS.SUSPENDED;
    if (isJson) {
      console.log(JSON.stringify({ ok: result.status === RUN_STATUS.COMPLETED, ...result }, null, 2));
      return dagRunExitCode(result);
    }
    if (approvalOpt?.decision === 'approve' && result.status !== RUN_STATUS.REJECTED) {
      console.log(t('workflow.dagApprovedDone', {
        runId: result.runId || runId,
        nodeId: resolvedApprovalNodeId,
      }));
    } else if (approvalOpt?.decision === 'reject') {
      console.log(t('workflow.dagRejectedDone', {
        runId: result.runId || runId,
        nodeId: resolvedApprovalNodeId,
      }));
    }
    printDagNodeStates(result.nodes);
    if (result.status === RUN_STATUS.SUSPENDED) {
      printPendingApprovals(result.runId || runId, result.nodes);
    } else if (ok) {
      console.log(t('workflow.dagRunDone'));
    }
    console.log(t('workflow.dagRunFinalStatus', { status: result.status }));
    return dagRunExitCode(result);
  };

  switch (action) {
    case 'graph': {
      const format = String(args.format || 'ascii').toLowerCase();
      if (format !== 'ascii' && format !== 'mermaid') {
        const err = new Error(t('workflow.dagInvalidFormat', { format }));
        err.code = 'BAD_ARGS';
        throw err;
      }
      const dag = parseDag(readDagDefinition(dagActionArgs[0]));
      const graphLabels = isEn ? EN_GRAPH_LABELS : undefined;
      const content = format === 'mermaid'
        ? renderMermaidGraph(dag, graphLabels)
        : renderAsciiGraph(dag, graphLabels);
      if (isJson) {
        console.log(JSON.stringify({ ok: true, format, content }, null, 2));
        return 0;
      }
      console.log(content);
      return 0;
    }

    case 'run': {
      const dag = parseDag(readDagDefinition(dagActionArgs[0]));
      if (flag(args, 'dry-run')) {
        if (isJson) {
          console.log(JSON.stringify({ ok: true, dryRun: true, order: dag.topologicalOrder }, null, 2));
          return 0;
        }
        console.log(t('workflow.dagValidateOk', { name: dag.name }));
        console.log(renderAsciiGraph(dag, isEn ? EN_GRAPH_LABELS : undefined));
        return 0;
      }

      const selfHealEnabled = Boolean(flag(args, 'self-heal') || flag(args, 'heal'));
      const maxHealingDepth = args['max-healing-depth'] ? Number(args['max-healing-depth']) : 1;
      const maxHealingBudget = args['max-healing-budget'] ? Number(args['max-healing-budget']) : 3;
      const isPositiveInt = (v) => Number.isInteger(v) && v >= 1;
      if ((args['max-healing-depth'] && !isPositiveInt(maxHealingDepth))
        || (args['max-healing-budget'] && !isPositiveInt(maxHealingBudget))) {
        const err = new Error(t('workflow.dagBadHealingOption', {
          depth: args['max-healing-depth'] ?? '-',
          budget: args['max-healing-budget'] ?? '-',
        }));
        err.code = 'BAD_ARGS';
        throw err;
      }
      if (args.run) {
        const requestedRunId = String(args.run);
        let snapshotExists = false;
        try {
          readDagRun(target, requestedRunId);
          snapshotExists = true;
        } catch (err) {
          if (err?.code !== 'RUN_NOT_FOUND') throw err;
        }
        if (snapshotExists) {
          const err = new Error(t('workflow.dagRunAlreadyExists', { runId: requestedRunId }));
          err.code = 'BAD_ARGS';
          throw err;
        }
      }

      const isolateEnabled = Boolean(flag(args, 'isolate') || flag(args, 'worktree'));
      const mergeStrategy = args['merge-strategy'] ? String(args['merge-strategy']).toLowerCase() : MERGE_STRATEGY.FAIL_FAST;
      if (isolateEnabled && !Object.values(MERGE_STRATEGY).includes(mergeStrategy)) {
        const err = new Error(t('workflow.worktreeBadStrategy', { strategy: mergeStrategy }));
        err.code = 'BAD_ARGS';
        throw err;
      }
      const budgetOverride = parseBudgetOverride();
      const keepWorktrees = Boolean(flag(args, 'keep-worktrees'));
      const allowDirty = Boolean(flag(args, 'allow-dirty'));
      const agentExecutor = args.executor
        ? createAgentExecutorAdapter(String(args.executor), { target })
        : null;

      const engine = new DagEngine({
        target,
        dag,
        runId: args.run ? String(args.run) : null,
        ...(agentExecutor ? { agentExecutor } : {}),
        ...(budgetOverride ? { budget: { ...(dag.budget || {}), ...budgetOverride } } : {}),
        selfHeal: selfHealEnabled ? {
          enabled: true,
          maxDepth: maxHealingDepth,
          maxBudget: maxHealingBudget,
        } : null,
        isolation: isolateEnabled ? {
          enabled: true,
          strategy: mergeStrategy,
          cleanup: keepWorktrees ? CLEANUP_POLICY.NEVER : CLEANUP_POLICY.ON_SUCCESS,
          allowDirty,
        } : null,
      });
      if (!isJson) {
        console.log(t('workflow.dagRunStarting', { name: dag.name }));
      }
      const result = await engine.run();
      const ok = result.status === RUN_STATUS.COMPLETED;
      if (isJson) {
        console.log(JSON.stringify({ ok, ...result }, null, 2));
        return dagRunExitCode(result);
      }
      printDagNodeStates(result.nodes);
      if (result.status === RUN_STATUS.SUSPENDED) {
        printPendingApprovals(result.runId, result.nodes);
      } else {
        console.log(t('workflow.dagRunDone'));
      }
      console.log(t('workflow.dagRunFinalStatus', { status: result.status }));
      return dagRunExitCode(result);
    }

    case 'status': {
      const runId = args.run ? String(args.run) : null;
      if (runId) {
        const run = readDagRun(target, runId);
        if (isJson) {
          console.log(JSON.stringify({ ok: true, run }, null, 2));
          return 0;
        }
        console.log(t('workflow.dagBoardTitle', { runId: run.runId || runId }));
        console.log(t('workflow.dagStatusRow', {
          runId: run.runId || runId,
          pipeline: run.pipeline || '-',
          status: run.status || '-',
          updatedAt: run.updatedAt || '-',
        }));
        printDagNodeStates(run.nodes);
        return 0;
      }
      const runs = listDagRuns();
      if (isJson) {
        console.log(JSON.stringify({ ok: true, runs }, null, 2));
        return 0;
      }
      if (runs.length === 0) {
        console.log(t('workflow.dagStatusEmpty', { dir: DAG_RUNS_DIR_REL }));
        return 0;
      }
      console.log(t('workflow.dagStatusListTitle', { count: runs.length }));
      for (const run of runs) {
        console.log(t('workflow.dagStatusRow', {
          runId: run.runId || '-',
          pipeline: run.pipeline || '-',
          status: run.status || '-',
          updatedAt: run.updatedAt || '-',
        }));
      }
      return 0;
    }

    case 'resume': {
      const wantApprove = Boolean(flag(args, 'approve'));
      const wantReject = Boolean(flag(args, 'reject'));
      if (wantApprove && wantReject) {
        const err = new Error(t('workflow.dagApprovalConflictFlags'));
        err.code = 'BAD_ARGS';
        throw err;
      }
      const runId = resolveResumeRunId(args.run ? String(args.run) : (dagActionArgs[0] ? String(dagActionArgs[0]) : null));
      const approvalOpt = (wantApprove || wantReject)
        ? {
            nodeId: args.node ? String(args.node) : null,
            decision: wantApprove ? 'approve' : 'reject',
            approver: args.approver ? String(args.approver) : null,
            comment: args.comment ? String(args.comment) : null,
          }
        : null;
      return executeResume(runId, approvalOpt);
    }

    case 'approve':
    case 'reject': {
      const runId = resolveResumeRunId(args.run ? String(args.run) : (dagActionArgs[0] ? String(dagActionArgs[0]) : null));
      return executeResume(runId, {
        nodeId: args.node ? String(args.node) : null,
        decision: action,
        approver: args.approver ? String(args.approver) : null,
        comment: args.comment ? String(args.comment) : null,
      });
    }

    case 'inspect': {
      const runId = dagActionArgs[0] || (args.run ? String(args.run) : null);
      if (!runId) {
        const err = new Error(t('workflow.dagInspectMissingRun'));
        err.code = 'BAD_ARGS';
        throw err;
      }
      const run = readDagRun(target, String(runId));
      const nodeId = args.node ? String(args.node) : null;
      if (nodeId) {
        const node = run.nodes && Object.prototype.hasOwnProperty.call(run.nodes, nodeId)
          ? run.nodes[nodeId]
          : null;
        if (!node) {
          const err = new Error(t('workflow.dagNodeNotFound', { runId, node: nodeId }));
          err.code = 'BAD_ARGS';
          throw err;
        }
        if (isJson) {
          console.log(JSON.stringify({ ok: true, node }, null, 2));
          return 0;
        }
        console.log(t('workflow.dagNodeLine', { id: node.id || nodeId, role: node.role || '-', status: node.status || '-' }));
        return 0;
      }
      if (isJson) {
        console.log(JSON.stringify({ ok: true, run }, null, 2));
        return 0;
      }
      console.log(t('workflow.dagBoardTitle', { runId: run.runId || runId }));
      console.log(t('workflow.dagStatusRow', {
        runId: run.runId || runId,
        pipeline: run.pipeline || '-',
        status: run.status || '-',
        updatedAt: run.updatedAt || '-',
      }));
      printDagNodeStates(run.nodes);
      return 0;
    }

    case 'abort': {
      const runId = args.run ? String(args.run) : null;
      if (!runId) {
        const err = new Error(t('workflow.dagAbortMissingRun'));
        err.code = 'BAD_ARGS';
        throw err;
      }
      const abort = abortDagRun(target, runId, args.reason ? String(args.reason) : undefined);
      if (isJson) {
        console.log(JSON.stringify({ ok: true, abort }, null, 2));
        return 0;
      }
      console.log(t('workflow.dagAbortDone', { runId: abort.runId, status: abort.status }));
      return 0;
    }

    case 'presets': {
      const presets = listDagPresets();
      if (isJson) {
        console.log(JSON.stringify({ ok: true, count: presets.length, presets }, null, 2));
        return 0;
      }
      console.log(t('workflow.dagPresetsTitle', { count: presets.length }));
      for (const p of presets) {
        console.log(t('workflow.dagPresetRow', {
          name: p.name,
          nodes: p.nodesCount,
          concurrency: p.maxConcurrency,
          flags: p.recommendedFlags.join(' ') || '-',
        }));
        console.log(`  ${isEn ? p.descriptionEn : p.descriptionZh}`);
      }
      return 0;
    }

    case 'init': {
      const preset = args.preset ? String(args.preset) : (dagActionArgs[0] ? String(dagActionArgs[0]) : 'feature-delivery');
      const out = args.out ? String(args.out) : null;
      const withContracts = Boolean(flag(args, 'with-contracts'));
      const force = Boolean(flag(args, 'force'));
      const res = scaffoldDagPipeline({
        target,
        preset,
        out,
        withContracts,
        force,
      });
      if (isJson) {
        console.log(JSON.stringify(res, null, 2));
        return 0;
      }
      console.log(t('workflow.dagInitOk', { preset: res.preset, file: res.relativePath }));
      if (res.contractsWritten) {
        console.log(t('workflow.dagInitContractsOk', { file: res.contractsPath }));
      }
      if (res.contractsSkipped) {
        console.log(t('workflow.dagInitContractsSkipped', { file: AGENT_CONTRACTS_REL.replace(/\\/g, '/') }));
      }
      return 0;
    }

    case 'ci-report':
    case 'ci': {
      const runId = args.run ? String(args.run) : (dagActionArgs[0] ? String(dagActionArgs[0]) : null);
      const strict = Boolean(flag(args, 'strict'));
      const markdownMode = Boolean(flag(args, 'markdown'));
      const out = args.out ? String(args.out) : null;

      let report;
      try {
        report = evaluateDagRunForCi(target, { runId, strict });
      } catch (err) {
        if (err?.code !== 'RUN_NOT_FOUND') throw err;
        const localized = new Error(t('workflow.dagRunNotFound', { runId: runId || '-' }));
        localized.code = 'RUN_NOT_FOUND';
        throw localized;
      }
      const markdown = (markdownMode || out) ? formatDagCiMarkdown(report, { lang: effectiveLang }) : null;

      if (out) {
        const outAbs = path.resolve(target, out);
        const relOut = path.relative(target, outAbs);
        if (relOut.startsWith('..') || path.isAbsolute(relOut)) {
          const err = new Error(`Output path '${out}' escapes target workspace`);
          err.code = 'INVALID_PATH';
          throw err;
        }
        fs.mkdirSync(path.dirname(outAbs), { recursive: true });
        fs.writeFileSync(outAbs, markdown + '\n', 'utf8');
        if (!isJson) {
          console.log(t('workflow.dagCiReportSaved', { file: relOut.replace(/\\/g, '/'), verdict: report.verdict }));
        }
      }

      if (isJson) {
        console.log(JSON.stringify({ ...report, ...(markdown ? { markdown } : {}) }, null, 2));
        return report.exitCode;
      }
      if (markdownMode && !out) {
        console.log(markdown);
        return report.exitCode;
      }
      if (!out) {
        console.log(t('workflow.dagCiVerdictLine', {
          verdict: report.verdict,
          runId: report.runId || '-',
        }));
      }
      return report.exitCode;
    }

    default: {
      // 未知的 dag 子动作：输出用法提示并以用法错误码退出
      console.log(getWorkflowHelp('dag', effectiveLang));
      return 2;
    }
  }
}
