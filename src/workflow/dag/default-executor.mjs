import { runGovernanceProbes, toGateVerdict } from '../../governance/probes.mjs';
import { buildWorkflowChildEnv } from '../child-env.mjs';
import { NODE_STATUS } from './constants.mjs';
import { getGitStatusPaths, runCommandAsync } from './exec.mjs';
import { resolveTiaCommand } from './test-impact.mjs';

/**
 * 默认节点执行器（支持 run-script / gate / work-order / human-approval / noop 及可选 agentExecutor 桥接，fail-closed）
 */
export async function runDefaultNodeExecutor(engine, node, ctx = {}) {
  if (node.action === 'noop') {
    return { ok: true, exitCode: 0, touchedFiles: [] };
  }

  // 人工审批节点永不派发给 AI 执行器，确保受控挂起
  if (node.action === 'human-approval') {
    return {
      ok: false,
      awaitingApproval: true,
      approvalRequest: {
        prompt: node.approval?.prompt || node.description || node.title,
        requiredApprover: node.approval?.requiredApprover || null,
        artifacts: Array.isArray(node.approval?.artifacts) ? [...node.approval.artifacts] : [],
      },
      reason: 'Awaiting human approval',
      touchedFiles: [],
    };
  }

  if (
    engine._agentExecutor
    && (node.action === 'work-order'
      || node.action === 'diagnose'
      || node.action === 'patch'
      || node.action === 'resolve-conflict'
      || node.isDynamicHealing
      || node.isHealingSubnode)
  ) {
    const res = await engine._agentExecutor(node, ctx);
    // 非 worktree 模式下需同步向 _claimedFiles 认领改动，防止下游 run-script 将上游改动误判为自身越权写。
    if (!ctx?.worktree?.path && res) {
      const claimed = new Set(Array.isArray(res.touchedFiles) ? res.touchedFiles : []);
      if (engine._gitBaseline?.ok) {
        const afterStatus = await getGitStatusPaths(engine.target);
        if (afterStatus.ok) {
          const priorClaimed = engine._nodeStartClaims.get(node.id) || new Map();
          for (const p of engine._claimTouchedPaths(engine._gitBaseline.paths, afterStatus.paths, priorClaimed)) {
            claimed.add(p);
          }
        }
      }
      res.touchedFiles = [...claimed];
    }
    return res;
  }

  if (node.action === 'work-order') {
    return {
      ok: false,
      suspended: true,
      reason: 'Awaiting agent work-order completion',
    };
  }

  if (node.action === 'gate' && node.gate && node.gate.inProcess === true) {
    const gateTarget = ctx?.worktree?.path || engine.target;
    let verdict;
    try {
      const probeBatch = runGovernanceProbes({
        target: gateTarget,
        // git worktree 内的门禁需要读取主工作区的 .agents/runtime/ 运行时状态
        runtimeRoot: engine.target,
        probes: node.gate.probes || null,
        rules: node.gate.rules || null,
        policy: { sync: false },
      });
      verdict = toGateVerdict(probeBatch, { strict: Boolean(node.gate.strict) });
    } catch (err) {
      if (err?.code === 'BAD_GATE_USAGE') {
        return {
          ok: false,
          fatal: true,
          exitCode: 1,
          stderr: err.message,
          code: err.code,
          touchedFiles: [],
        };
      }
      throw err;
    }
    const failedGuards = (verdict.guards || []).filter(
      (g) => g.status === 'failed' || (node.gate.strict && g.status === 'warned' && !g.advisory),
    );
    const failSummary = failedGuards.length > 0
      ? [
          `GOVERNANCE_GATE_VIOLATION: verdict=${verdict.verdict}`,
          ...failedGuards.map(
            (g) => `  - [${g.name}] (${g.gapId || 'unknown-gap'}, fixable=${Boolean(g.fixable)}): ${g.reason}${g.remedyCommand ? ` | remedy: ${g.remedyCommand}` : ''}`,
          ),
        ].join('\n')
      : '';
    return {
      ok: Boolean(verdict.passed),
      exitCode: verdict.passed ? 0 : 1,
      stdout: JSON.stringify(verdict),
      stderr: verdict.passed ? '' : failSummary,
      outputs: {
        gateVerdict: verdict,
        remediation: verdict.remediation || null,
      },
      touchedFiles: [],
    };
  }

  if (node.action === 'run-script' || node.action === 'gate') {
    let effectiveCommand = node.command;
    let tiaDecision = null;
    if (node.action === 'run-script' && node.testImpact?.enabled) {
      const touchedSet = new Set();
      for (const depId of node.dependsOn || []) {
        const depState = engine.nodeStates.get(depId);
        for (const f of depState?.touchedFiles || []) touchedSet.add(f);
      }
      if (touchedSet.size === 0) {
        for (const st of engine.nodeStates.values()) {
          if (st?.status === NODE_STATUS.COMPLETED) {
            for (const f of st.touchedFiles || []) touchedSet.add(f);
          }
        }
      }
      tiaDecision = resolveTiaCommand({
        cwd: ctx?.worktree?.path || engine.target,
        touchedFiles: [...touchedSet],
        fallbackCommand: node.testImpact.fallbackCommand || node.command,
      });
      if (tiaDecision.mode === 'none' && tiaDecision.skippedByTia) {
        return {
          ok: true,
          exitCode: 0,
          stdout: 'TIA: no tests impacted',
          stderr: '',
          outputs: { tiaDecision },
          touchedFiles: [],
        };
      }
      if (tiaDecision.command) {
        effectiveCommand = tiaDecision.command;
      }
    }

    if (!effectiveCommand) {
      return {
        ok: false,
        fatal: true,
        exitCode: 1,
        stderr: `Node '${node.id}' with action '${node.action}' requires a non-empty command`,
        touchedFiles: [],
      };
    }

    // Worktree 隔离模式：在节点独立 worktree 目录内运行，变更由外部 worktreeManager 精确捕获
    if (ctx?.worktree?.path) {
      const res = await runCommandAsync(effectiveCommand, {
        cwd: ctx.worktree.path,
        timeoutMs: engine.commandTimeoutMs,
        env: buildWorkflowChildEnv({
          target: engine.target,
          baseEnv: process.env,
          executorKind: 'script',
          extraEnv: {
            FLOW_KIT_DAG_RUN: engine.runId,
            FLOW_KIT_NODE_ID: node.id,
            FLOW_KIT_NODE_ROLE: node.role,
            FLOW_KIT_AGENT_ROLE: node.role,
            FLOW_KIT_WORKTREE_PATH: ctx.worktree.path,
          },
        }),
      });
      return {
        ok: res.ok,
        exitCode: res.exitCode,
        stdout: res.stdout,
        stderr: res.stderr,
        ...(tiaDecision ? { outputs: { tiaDecision } } : {}),
        touchedFiles: [],
      };
    }

    const baselineStatus = engine._gitBaseline ?? await getGitStatusPaths(engine.target);
    if (!baselineStatus.ok) {
      return {
        ok: false,
        fatal: true,
        exitCode: 1,
        stderr: 'cannot verify file sandbox outside a git repository',
        touchedFiles: [],
      };
    }

    const res = await runCommandAsync(effectiveCommand, {
      cwd: engine.target,
      timeoutMs: engine.commandTimeoutMs,
      env: buildWorkflowChildEnv({
        target: engine.target,
        baseEnv: process.env,
        executorKind: 'script',
        extraEnv: {
          FLOW_KIT_DAG_RUN: engine.runId,
          FLOW_KIT_NODE_ID: node.id,
          FLOW_KIT_NODE_ROLE: node.role,
          FLOW_KIT_AGENT_ROLE: node.role,
        },
      }),
    });

    const afterStatus = await getGitStatusPaths(engine.target);
    if (!afterStatus.ok) {
      return {
        ok: false,
        fatal: true,
        exitCode: 1,
        stdout: res.stdout,
        stderr: 'cannot verify file sandbox outside a git repository',
        touchedFiles: [],
      };
    }

    const priorClaimed = engine._nodeStartClaims.get(node.id) || new Map();

    return {
      ok: res.ok,
      exitCode: res.exitCode,
      stdout: res.stdout,
      stderr: res.stderr,
      ...(tiaDecision ? { outputs: { tiaDecision } } : {}),
      touchedFiles: engine._claimTouchedPaths(baselineStatus.paths, afterStatus.paths, priorClaimed),
    };
  }

  return {
    ok: false,
    fatal: true,
    exitCode: 1,
    stderr: `Unknown DAG node action '${node.action}' on node '${node.id}'`,
    touchedFiles: [],
  };
}
