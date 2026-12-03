import fs from 'node:fs';
import path from 'node:path';
import { createHandoffEnvelope, writeHandoffFile } from '../../install/handoff.mjs';
import { resolvePrivateKeyPath } from '../../install/notary.mjs';
import {
  enforceAgentBoundary,
  verifyAgentHandoff,
  isHeterogeneousModel,
} from '../../governance/agent-gateway.mjs';
import {
  evaluateExecutionAllowed,
  scanContentForTaint,
  isHighRiskSink,
  recordTaintEvent,
  recordCircuitFailure,
  readRuntimeDefenseConfig,
  TAINT_INJECTION_PATTERNS,
} from '../../governance/runtime-defense.mjs';
import { NODE_STATUS } from './constants.mjs';

// 输出污点扫描窗口：覆盖完整输出（不设尺寸上限），64KiB 窗口且重叠 1536 字符，防止模式被窗口边界截断。
const POST_OUTPUT_SCAN_WINDOW = 65536;
const POST_OUTPUT_SCAN_STEP = 64000;
const TAINT_REDACTION_TOKEN = '[REDACTED_TAINT]';
// 失败脚本输出就地脱敏用的全局正则副本（仅替换命中片段，不保留原始注入文本）。
const TAINT_REDACTION_PATTERNS = TAINT_INJECTION_PATTERNS.map(({ regex }) => {
  const flags = regex.flags.includes('g') ? regex.flags : `${regex.flags}g`;
  return new RegExp(regex.source, flags);
});

function redactTaintedOutput(text) {
  let out = String(text);
  for (const pattern of TAINT_REDACTION_PATTERNS) {
    out = out.replace(pattern, TAINT_REDACTION_TOKEN);
  }
  return out;
}

function scanPostOutputForTaint(text) {
  const findingsById = new Map();
  const total = text.length;
  for (let start = 0; start < total; start += POST_OUTPUT_SCAN_STEP) {
    const windowText = text.slice(start, Math.min(start + POST_OUTPUT_SCAN_WINDOW, total));
    const scan = scanContentForTaint(windowText);
    for (const finding of scan.findings) {
      if (!findingsById.has(finding.id)) {
        findingsById.set(finding.id, finding);
      }
    }
    if (findingsById.size >= TAINT_INJECTION_PATTERNS.length) break;
    if (start + POST_OUTPUT_SCAN_WINDOW >= total) break;
  }
  const findings = [...findingsById.values()];
  return {
    hasTaint: findings.length > 0,
    hasCritical: findings.some((f) => f.severity === 'critical'),
    findings,
  };
}

/**
 * 调度前：契约完整性与角色注册 fail-closed 校验
 */
export function verifyNodeContract(engine, node) {
  const cfg = engine._resolveContracts();
  if (cfg?.invalid) {
    return {
      allowed: false,
      code: 'INVALID_CONTRACTS',
      reason: 'INVALID_CONTRACTS: agent-contracts.json is not valid JSON',
    };
  }
  const roles = cfg?.roles;
  if (!roles || typeof roles !== 'object' || !Object.prototype.hasOwnProperty.call(roles, node.role)) {
    return {
      allowed: false,
      code: 'UNKNOWN_AGENT_ROLE',
      reason: `UNKNOWN_AGENT_ROLE: Agent role '${node.role}' is not registered in agent contracts`,
    };
  }
  return { allowed: true };
}

/**
 * 调度前：跨节点角色交接校验与防漂移守卫
 */
export function verifyPreHandoff(engine, node) {
  // 人工审批节点作为人在回路卡点，接受任意上游 AI 角色的产出供人类评审
  if (node.action === 'human-approval') {
    return { allowed: true, handoffIds: [] };
  }

  // 若直接前驱是 human-approval 或条件跳过节点，穿透回溯最近实际执行的 AI 前驱节点，保留 AI-to-AI 边界校验
  const collectEffectivePreds = (startIds) => {
    const resolved = [];
    const seen = new Set();
    const visitedBypass = new Set();
    const stack = [...startIds];
    while (stack.length > 0) {
      const pid = stack.shift();
      const pNode = engine.dag.nodeMap.get(pid);
      if (!pNode) continue;
      const pState = engine.nodeStates.get(pid);
      const isCondSkipped = pState?.status === NODE_STATUS.SKIPPED && pState?.skippedByCondition === true;
      if (pNode.action === 'human-approval' || isCondSkipped) {
        if (visitedBypass.has(pid)) continue;
        visitedBypass.add(pid);
        const upIds = engine.dag.predecessorsMap.get(pid) || [];
        stack.push(...upIds);
      } else if (!seen.has(pid)) {
        seen.add(pid);
        resolved.push(pid);
      }
    }
    return resolved;
  };

  const preds = collectEffectivePreds(engine.dag.predecessorsMap.get(node.id) || []);
  const handoffIds = [];
  for (const predId of preds) {
    const predNode = engine.dag.nodeMap.get(predId);
    if (predNode && predNode.role !== node.role) {
      const predTicket = engine.tickets.get(predId);
      const artifacts = predTicket?.deliverables?.artifacts || [];
      const handoffCheck = verifyAgentHandoff(
        engine.target,
        {
          fromRole: predNode.role,
          toRole: node.role,
          fromNodeId: predId,
          toNodeId: node.id,
          fromModel: predNode.model,
          toModel: node.model,
          artifacts,
        },
        engine.contracts,
      );

      if (!handoffCheck.valid) {
        return {
          allowed: false,
          code: handoffCheck.code || 'HANDOFF_INVALID',
          reason: `Handoff from '${predNode.role}' (${predId}) to '${node.role}' (${node.id}) rejected: ${handoffCheck.reason}`,
        };
      }

      // 重试/续跑幂等：同一条跨角色边已签发信封时直接复用，不重复落盘与写入历史
      const existingRecord = engine.roleHandoffHistory.find(
        (h) => h && h.fromNodeId === predId && h.toNodeId === node.id && h.handoffId,
      );
      if (existingRecord) {
        handoffIds.push(existingRecord.handoffId);
        continue;
      }

      // 只把 target 下真实存在的常规文件装入正式信封：
      // 既有单元测试会给出虚拟工件路径，不能被信封的哈希锁定误伤。
      const targetAbs = path.resolve(engine.target);
      const targetBase = targetAbs.endsWith(path.sep) ? targetAbs : targetAbs + path.sep;
      const existingArtifacts = [];
      for (const art of artifacts) {
        const rel = typeof art === 'string' ? art : art?.path;
        if (!rel) continue;
        const abs = path.resolve(targetAbs, rel);
        if (abs === targetAbs || !abs.startsWith(targetBase)) continue;
        try {
          if (fs.statSync(abs).isFile()) existingArtifacts.push(rel);
        } catch {
          /* 不存在的工件跳过 */
        }
      }

      // 若项目已配置公证私钥，自动签名信封以满足 notary 探针验签要求
      const privKeyPath = resolvePrivateKeyPath(engine.target);
      let signWithKey = null;
      if (fs.existsSync(privKeyPath)) {
        try {
          signWithKey = fs.readFileSync(privKeyPath, 'utf8');
        } catch {
          /* 私钥不可读时按未签名处理 */
        }
      }

      let envelope;
      try {
        envelope = createHandoffEnvelope({
          target: engine.target,
          fromRole: predNode.role,
          toRole: node.role,
          task: `${engine.runId}:${predId}->${node.id}`,
          summary: predTicket?.deliverables?.summary || `DAG handoff from ${predId} to ${node.id}`,
          artifacts: existingArtifacts,
          signWithKey,
          dagContext: {
            runId: engine.runId,
            fromNodeId: predId,
            toNodeId: node.id,
            fromModel: predNode.model || null,
            toModel: node.model || null,
            gateVerdict: 'ALLOW',
          },
        });
      } catch (err) {
        if (err.code === 'CONTEXT_TAINTED') {
          return { allowed: false, code: 'CONTEXT_TAINTED', reason: err.message };
        }
        throw err;
      }

      writeHandoffFile(
        path.join(engine.target, '.agents', 'handoffs', `${envelope.id}.json`),
        envelope,
      );

      engine.roleHandoffHistory.push({
        fromRole: predNode.role,
        toRole: node.role,
        timestamp: new Date().toISOString(),
        fromNodeId: predId,
        toNodeId: node.id,
        handoffId: envelope.id,
      });
      handoffIds.push(envelope.id);
    }
  }
  return { allowed: true, handoffIds };
}

/**
 * 调度后：文件路径沙箱边界校验守卫
 */
export function enforcePostBoundary(engine, node, touchedFiles = []) {
  if (!touchedFiles || touchedFiles.length === 0) {
    return { allowed: true };
  }

  for (const file of touchedFiles) {
    const boundaryRes = enforceAgentBoundary(engine.target, {
      role: node.role,
      action: 'write',
      filePath: file,
      contracts: engine.contracts,
    });

    if (!boundaryRes.allowed) {
      return {
        allowed: false,
        code: boundaryRes.code || 'BOUNDARY_VIOLATION',
        reason: `Node '${node.id}' (role: '${node.role}') violated path sandbox on '${file}': ${boundaryRes.reason}`,
      };
    }
  }
  return { allowed: true };
}

/**
 * 调度后：运行时动态防御后置校验（输出污点扫描 + 自动熔断 + 高危 Sink 拦截）
 */
export function enforcePostRuntimeDefense(engine, node, execResult, touchedFiles = []) {
  const postParts = [
    execResult?.summary,
    execResult?.output,
    execResult?.stdout,
    execResult?.stderr,
    execResult?.diff,
    execResult?.deliverables?.summary,
  ].filter((v) => typeof v === 'string' && v.length > 0);
  const postText = postParts.join('\n');

  // 非 AI 的 run-script 失败输出（单元测试断言、fixture diff 等）只是失败证据：
  // 仍全量扫描，但命中注入样式时就地脱敏后再交给 retry / self-healing 提示词；
  // 不写活跃污点台账、不熔断全局熔断器，普通测试失败不应锁死整个工作区。
  // 成功的脚本与 AI 输出仍按传播污点处理（记录台账并按严重度熔断）。
  const failedScript = execResult?.ok === false && node.action === 'run-script';
  let sanitizedTaintFindings = null;

  if (postText) {
    const taintScan = scanPostOutputForTaint(postText);
    if (taintScan.hasTaint) {
      if (failedScript) {
        const redactField = (value) => (typeof value === 'string' && value
          ? redactTaintedOutput(value)
          : value);
        execResult.summary = redactField(execResult.summary);
        execResult.output = redactField(execResult.output);
        execResult.stdout = redactField(execResult.stdout);
        execResult.stderr = redactField(execResult.stderr);
        execResult.diff = redactField(execResult.diff);
        if (execResult.deliverables && typeof execResult.deliverables === 'object') {
          execResult.deliverables.summary = redactField(execResult.deliverables.summary);
        }
        execResult.taintSanitized = true;
        execResult.taintRedactedFindings = taintScan.findings.map((f) => f.id);
        sanitizedTaintFindings = taintScan.findings;
      } else {
        recordTaintEvent(engine.target, {
          source: `dag-node:${node.role || node.id}`,
          taskId: `${engine.runId}:${node.id}`,
          findings: taintScan.findings,
          action: 'blocked_post_output',
        });

        const config = readRuntimeDefenseConfig(engine.target);
        if (taintScan.hasCritical && config.taintTracking?.autoQuarantineOnCriticalTaint !== false) {
          const names = taintScan.findings.map((f) => f.name).join(', ');
          recordCircuitFailure(engine.target, {
            reason: `Critical prompt injection detected in node '${node.id}' output: ${names}`,
            forceTrip: true,
          });
          return {
            allowed: false,
            code: 'CRITICAL_TAINT_OUTPUT',
            reason: `Execution blocked & circuit breaker tripped: Critical prompt injection detected in node '${node.id}' output (${names})`,
            rejectedByRole: 'runtime-defense',
          };
        }
      }
    }
  }

  const hitSinks = (Array.isArray(touchedFiles) ? touchedFiles : []).filter((f) => isHighRiskSink(f));
  for (const sinkPath of hitSinks) {
    const sinkRes = evaluateExecutionAllowed(engine.target, {
      taskId: `${engine.runId}:${node.id}`,
      tool: `dag-node:${node.role || node.id}`,
      sinkPath,
    });
    if (!sinkRes.allowed) {
      return {
        allowed: false,
        code: sinkRes.decision || 'TAINTED_SINK_BLOCKED',
        reason: sinkRes.reason,
        rejectedByRole: 'runtime-defense',
      };
    }
  }

  return sanitizedTaintFindings
    ? { allowed: true, sanitized: true, findings: sanitizedTaintFindings }
    : { allowed: true };
}

/**
 * 检查异构审查约束（仅扫描直接前驱相同的 reviewer 兄弟）
 */
export function verifyReviewHeterogeneity(engine, node) {
  const cfg = engine._resolveContracts();
  if (cfg?.invalid) {
    return {
      allowed: false,
      code: 'INVALID_CONTRACTS',
      reason: 'INVALID_CONTRACTS: agent-contracts.json is not valid JSON',
    };
  }
  const enforceHetero = cfg.enforceHeterogeneousReview ?? true;
  if (!enforceHetero) {
    return { allowed: true };
  }

  const preds = engine.dag.predecessorsMap.get(node.id) || [];
  for (const predId of preds) {
    const children = Array.from(engine.dag.adjacencyList.get(predId) || []);
    const reviewSiblings = children
      .map((cid) => engine.dag.nodeMap.get(cid))
      .filter((n) => n && n.role === 'reviewer' && n.id !== node.id);

    for (const sib of reviewSiblings) {
      const isDiff = isHeterogeneousModel(node.model, sib.model);
      if (!isDiff) {
        return {
          allowed: false,
          code: 'HOMOGENEOUS_REVIEW_PROHIBITED',
          reason: `Reviewer nodes '${node.id}' and '${sib.id}' use homogeneous model family '${node.model}'. Heterogeneous models required for dual review.`,
        };
      }
    }
  }
  return { allowed: true };
}
