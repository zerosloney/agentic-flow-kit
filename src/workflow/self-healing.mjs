// 多智能体流水线自愈与自适应动态重规划引擎 (Self-Healing DAG & Dynamic Re-planning Engine)
// 核心职责：
//   1. 故障模式智能分类器 (FailureClassifier)：精准提取失败签名、AST/断言根因与受影响文件
//   2. 振荡死循环拦截器 (HealingOscillationGuard)：节点最大自愈深度、流水线总预算与哈希指纹防死循环保护
//   3. 动态自愈方案生成器 (HealingPlanGenerator)：针对不同故障类别生成自愈诊断工单与修复指令
//   4. 拓扑动态注入与缝合器 (HealingSubgraphInjector)：动态编排诊断与修复子图，验证成功后缝合回流水线上下文
//   5. 自愈历史原子持久化与离线诊断复盘 (readSelfHealingRecords / saveHealingRecord)
// 零外部依赖，使用 Node.js >= 22 原生 node:fs, node:path, node:crypto。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { stripAnsi, scrubSecrets } from './ticket-router.mjs';
import { writeAtomicSync } from '../install/atomic.mjs';

/**
 * 故障模式类别枚举
 */
export const FAILURE_CATEGORIES = Object.freeze({
  SYNTAX_OR_TYPE_ERROR: 'SYNTAX_OR_TYPE_ERROR',
  ASSERTION_OR_TEST_FAILURE: 'ASSERTION_OR_TEST_FAILURE',
  LINT_OR_STYLE_VIOLATION: 'LINT_OR_STYLE_VIOLATION',
  GATEWAY_OR_BOUNDARY_VIOLATION: 'GATEWAY_OR_BOUNDARY_VIOLATION',
  GOVERNANCE_GATE_VIOLATION: 'GOVERNANCE_GATE_VIOLATION',
  TRANSIENT_OR_ENVIRONMENT: 'TRANSIENT_OR_ENVIRONMENT',
  UNCLASSIFIABLE_FATAL: 'UNCLASSIFIABLE_FATAL',
});

// probes.mjs 实际会产出的官方 gap ID（权威定义在 src/governance/probes.mjs）。
// 仅这些 ID 的裸文本命中才构成治理门禁上下文，避免把测试日志里的任意 gap-* 词误判为门禁缺口。
const OFFICIAL_GOVERNANCE_GAP_IDS = new Set([
  'gap-agent-boundary-breach',
  'gap-agent-contracts',
  'gap-agent-oscillation',
  'gap-arch-config',
  'gap-arch-violation',
  'gap-circuit-break',
  'gap-dag-conflict',
  'gap-dag-failed',
  'gap-dag-no-runs',
  'gap-dag-ticket-budget',
  'gap-mcp-audit',
  'gap-mcp-config',
  'gap-metrics-data',
  'gap-notary-sign',
  'gap-notary-tampered',
  'gap-policy-config',
  'gap-runtime-config',
  'gap-sandbox-config',
  'gap-sandbox-error',
  'gap-sbom-drift',
  'gap-secrets-leak',
  'gap-skills-eval',
  'gap-skills-regression',
  'gap-supply-chain-poison',
  'gap-taint-incident',
  'gap-untrusted-skill',
]);

// 与 probes.mjs 的 remedy command 保持一致的自动可修复集合；
// gap-secrets-config 并不由探针产出，gap-policy-config 在探针里明确 fixable=false。
const AUTO_FIXABLE_GAP_IDS = new Set([
  'gap-arch-config',
  'gap-notary-sign',
  'gap-mcp-config',
  'gap-sandbox-config',
  'gap-skills-eval',
  'gap-runtime-config',
  'gap-circuit-break',
  'gap-sbom-drift',
  'gap-agent-contracts',
]);

// 高特异性运行时/语法错误模式：优先于「裸官方 gap ID」这类弱治理信号。
const SYNTAX_OR_TYPE_ERROR_RE = /\b(SyntaxError|ReferenceError|TypeError|Cannot find module|is not exported from|ERR_MODULE_NOT_FOUND|TS\d{4}|Unexpected token|exports is not defined)\b/i;
const TRANSIENT_ERROR_RE = /\b(ETIMEDOUT|ECONNRESET|ECONNREFUSED|SIGKILL|ENOMEM|timed out after|spawn.*ENOENT|EPIPE)\b/i;

function canonicalGapRemedy(gapId) {
  return `npx agentic-flow-kit govern fix --gap ${gapId}`;
}

// 只接受官方自动修复命令；失败文本中的任意 `| remedy:` 内容不得成为可执行命令（防注入）。
const OFFICIAL_REMEDY_COMMAND_RE =
  /^(?:npx\s+agentic-flow-kit|flow-kit)\s+govern\s+fix\s+--gap\s+(gap-[a-z0-9-]+)$/;

function extractGovernanceGaps(cleanText) {
  const text = String(cleanText || '');
  const gaps = new Map();

  // 1) 结构化门禁摘要行是权威来源：`(gap-xxx, fixable=true|false)` 与 `| remedy: <cmd>`。
  //    remedy 仅在其为官方命令且 gap 匹配时采用；否则回退到官方可自动修复集合的标准命令。
  const structuredRe = /\((gap-[a-z0-9-]+),\s*fixable=(true|false)\)([^\n]*)/gi;
  let match;
  while ((match = structuredRe.exec(text)) !== null) {
    const gapId = match[1].toLowerCase();
    const fixable = match[2].toLowerCase() === 'true';
    const tail = match[3] || '';
    const remedyMatch = /\bremedy:\s*([^\n|]+)/i.exec(tail);
    let command = null;
    if (remedyMatch) {
      const parsedRemedy = remedyMatch[1].trim();
      const official = OFFICIAL_REMEDY_COMMAND_RE.exec(parsedRemedy);
      if (official && official[1].toLowerCase() === gapId) {
        command = parsedRemedy;
      }
    }
    if (!command && fixable && AUTO_FIXABLE_GAP_IDS.has(gapId)) {
      command = canonicalGapRemedy(gapId);
    }
    const existing = gaps.get(gapId);
    if (!existing) {
      gaps.set(gapId, { gapId, fixable, command });
    } else if (!existing.command && command) {
      existing.command = command;
    }
  }

  // 2) 无结构化行时，仅认官方 gap ID；fixable 回退到默认自动修复集合。
  for (const raw of text.match(/\bgap-[a-z0-9-]+\b/gi) || []) {
    const gapId = raw.toLowerCase();
    if (gaps.has(gapId) || !OFFICIAL_GOVERNANCE_GAP_IDS.has(gapId)) continue;
    const fixable = AUTO_FIXABLE_GAP_IDS.has(gapId);
    gaps.set(gapId, {
      gapId,
      fixable,
      command: fixable ? canonicalGapRemedy(gapId) : null,
    });
  }

  return [...gaps.values()];
}

/**
 * 自愈执行状态
 */
export const HEALING_STATUS = Object.freeze({
  ANALYZING: 'ANALYZING',
  PLAN_READY: 'PLAN_READY',
  INJECTED: 'INJECTED',
  HEALED: 'HEALED',
  FAILED: 'FAILED',
  OSCILLATING: 'OSCILLATING',
  BUDGET_EXCEEDED: 'BUDGET_EXCEEDED',
  SKIPPED: 'SKIPPED',
});

/**
 * 自愈持久化目录相对路径
 */
export const SELF_HEALING_DIR_REL = path.join('.agents', 'cache', 'dag-runs');

/**
 * 计算哈希指纹辅助函数
 */
function sha256(content) {
  return crypto.createHash('sha256').update(String(content || '')).digest('hex');
}

/**
 * 路径清洗与规范化
 */
function normalizeRelPath(filePath) {
  return String(filePath || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

/**
 * 故障模式智能分类器 (FailureClassifier)
 */
export class FailureClassifier {
  /**
   * 对错误输出、测试日志和打回原因进行语义特征提取并判定故障类别
   * @param {object} params
   * @param {Error|null} params.error 原始抛出的 Error 对象
   * @param {string} [params.stdout] 执行 stdout 输出
   * @param {string} [params.stderr] 执行 stderr 输出
   * @param {string[]} [params.rejectReasons] 工单或网关打回原因列表
   * @param {object} [params.node] 当前失败节点元数据
   * @returns {object} 分类诊断结果
   */
  static classify({ error = null, stdout = '', stderr = '', rejectReasons = [], node = null } = {}) {
    const rawErrorText = [
      error?.message || '',
      error?.stack || '',
      stdout || '',
      stderr || '',
      Array.isArray(rejectReasons) ? rejectReasons.join('\n') : '',
    ].join('\n');

    const cleanText = stripAnsi(rawErrorText);
    const signatures = this.extractSignatures({ stdout, stderr, error, rejectReasons });
    const failingFiles = this.extractFailingFiles(cleanText);

    // 1. 网关漂移或边界违规判断 (Gateway / Boundary Violation)
    const hasGatewayDrift = /GATEWAY_DRIFT_EXCEEDED|REJECTED_BY_REVIEWER|MISSING_ARTIFACT|DRIFT_DETECTED|boundary violation/i.test(cleanText) ||
      (Array.isArray(rejectReasons) && rejectReasons.some(r => /gateway|drift|boundary|artifact/i.test(r)));
    if (hasGatewayDrift) {
      return {
        category: FAILURE_CATEGORIES.GATEWAY_OR_BOUNDARY_VIOLATION,
        confidence: 0.95,
        isHealable: true,
        signatures,
        failingFiles,
        rootCauses: this._extractRootCauses(cleanText, 'GATEWAY'),
        summary: 'Detected agent drift, boundary violation, or missing required artifacts.',
      };
    }

    // 1.5 治理门禁违例与缺口识别 (Governance Gate Violation / Gap)
    // 仅真实门禁拒绝信号才归类：违规标记、REJECTED verdict、结构化 fixable 摘要行，
    // 或「裸官方 gap ID 且不存在更高特异性的运行时/语法错误」。
    // gate 节点本身的 ETIMEDOUT / SyntaxError 等失败必须回落到瞬时/语法分类。
    const governanceGaps = extractGovernanceGaps(cleanText);
    const hasGovernanceMarker = /GOVERNANCE_GATE_VIOLATION/i.test(cleanText);
    const hasGateVerdictRejection = /"verdict"\s*:\s*"REJECTED"|AI Gate.*REJECTED/i.test(cleanText);
    const hasStructuredGateGap = /\(gap-[a-z0-9-]+,\s*fixable=(?:true|false)\)/i.test(cleanText);
    const hasOfficialGapId = (cleanText.match(/\bgap-[a-z0-9-]+\b/gi) || [])
      .some((gapId) => OFFICIAL_GOVERNANCE_GAP_IDS.has(gapId.toLowerCase()));
    const hasHigherSpecificityRuntimeError =
      SYNTAX_OR_TYPE_ERROR_RE.test(cleanText) || TRANSIENT_ERROR_RE.test(cleanText);
    if (
      hasGovernanceMarker
      || hasGateVerdictRejection
      || hasStructuredGateGap
      || (hasOfficialGapId && !hasHigherSpecificityRuntimeError)
    ) {
      return {
        category: FAILURE_CATEGORIES.GOVERNANCE_GATE_VIOLATION,
        confidence: 0.93,
        isHealable: true,
        signatures,
        failingFiles,
        governanceGaps,
        rootCauses: governanceGaps.length > 0
          ? governanceGaps.map((g) => `Governance gap ${g.gapId} (fixable=${g.fixable})`)
          : this._extractRootCauses(cleanText, 'GATEWAY'),
        summary: governanceGaps.length > 0
          ? `Detected governance gate violation(s): ${governanceGaps.map((g) => g.gapId).join(', ')}`
          : 'Detected governance gate rejection.',
      };
    }

    // 2. 语法错误或模块类型导入导出漂移 (Syntax or Type/Module Error)
    const syntaxOrTypePattern = SYNTAX_OR_TYPE_ERROR_RE;
    if (syntaxOrTypePattern.test(cleanText)) {
      return {
        category: FAILURE_CATEGORIES.SYNTAX_OR_TYPE_ERROR,
        confidence: 0.92,
        isHealable: true,
        signatures,
        failingFiles,
        rootCauses: this._extractRootCauses(cleanText, 'SYNTAX_TYPE'),
        summary: 'Detected syntax error, type mismatch, or missing module export/import.',
      };
    }

    // 3. 单元测试或集成测试断言失败 (Assertion or Test Failure)
    const testFailurePattern = /\b(ERR_TEST_FAILURE|AssertionError|ERR_ASSERTION|Expected.*to strictly equal|test failed|FAIL\s|AssertionError \[ERR_ASSERTION\])\b/i;
    if (testFailurePattern.test(cleanText)) {
      return {
        category: FAILURE_CATEGORIES.ASSERTION_OR_TEST_FAILURE,
        confidence: 0.94,
        isHealable: true,
        signatures,
        failingFiles,
        rootCauses: this._extractRootCauses(cleanText, 'TEST_FAILURE'),
        summary: 'Detected test suite assertion failure or expected vs actual mismatch.',
      };
    }

    // 4. 代码规范或 Lint 拦截违规 (Lint or Style Violation)
    const lintPattern = /\b(ESLint|prettier|unused-vars|naming convention|convention guard|LINT_ERROR|STYLE_VIOLATION)\b/i;
    if (lintPattern.test(cleanText)) {
      return {
        category: FAILURE_CATEGORIES.LINT_OR_STYLE_VIOLATION,
        confidence: 0.88,
        isHealable: true,
        signatures,
        failingFiles,
        rootCauses: this._extractRootCauses(cleanText, 'LINT_STYLE'),
        summary: 'Detected linting, formatting, or project code convention violation.',
      };
    }

    // 5. 瞬时环境抖动或资源超时 (Transient or Environment Error)
    const transientPattern = TRANSIENT_ERROR_RE;
    if (transientPattern.test(cleanText)) {
      return {
        category: FAILURE_CATEGORIES.TRANSIENT_OR_ENVIRONMENT,
        confidence: 0.90,
        isHealable: false, // 走原样重试，而非代码自愈
        signatures,
        failingFiles: [],
        rootCauses: this._extractRootCauses(cleanText, 'TRANSIENT'),
        summary: 'Detected transient environment issue or network timeout (recommended for retry, not code healing).',
      };
    }

    // 6. 无法分类的致命错误 (Unclassifiable Fatal)
    return {
      category: FAILURE_CATEGORIES.UNCLASSIFIABLE_FATAL,
      confidence: 0.50,
      isHealable: false,
      signatures: signatures.length > 0 ? signatures : ['UNKNOWN_FATAL_ERROR'],
      failingFiles,
      rootCauses: [cleanText.slice(0, 300) || 'Unidentifiable error occurred'],
      summary: 'Fatal or unclassifiable execution failure, unsafe for automated code healing.',
    };
  }

  /**
   * 提取结构化规范化错误签名（去除时间戳、绝对路径、随机十六进制，保留稳定特征）
   */
  static extractSignatures({ stdout = '', stderr = '', error = null, rejectReasons = [] } = {}) {
    const combined = [
      error?.message || '',
      stdout || '',
      stderr || '',
      Array.isArray(rejectReasons) ? rejectReasons.join('\n') : '',
    ].join('\n');

    const clean = stripAnsi(combined);
    const lines = clean.split('\n').map(l => l.trim()).filter(Boolean);
    const signatures = new Set();

    for (const line of lines) {
      // 提取核心报错行特征
      if (/^(?:AssertionError|Error|TypeError|SyntaxError|ReferenceError|ERR_[A-Z0-9_]+):/i.test(line) ||
          /(?:Expected.*to strictly equal|Cannot find module|is not exported from|GATEWAY_DRIFT)/i.test(line) ||
          /^✖\s+/.test(line)) {
        // 抹去绝对路径与行号抖动（将形如 C:/.../foo.mjs:12:34 替换为 <path>/foo.mjs）
        const normalized = line
          .replace(/([a-zA-Z]:)?[\\/][\w.\-–—\\/]+[\\/]([\w.\-]+\.[a-zA-Z0-9]+)(?::\d+:\d+)?/g, '<file>/$2')
          .replace(/0x[a-fA-F0-9]+/g, '0x<addr>')
          .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z\b/g, '<timestamp>')
          .trim();

        if (normalized.length >= 8 && normalized.length <= 240) {
          signatures.add(normalized);
        }
      }
    }

    if (signatures.size === 0 && error?.message) {
      signatures.add(String(error.message).slice(0, 200));
    }

    return Array.from(signatures).slice(0, 8);
  }

  /**
   * 从错误日志中提取涉及的文件相对路径
   */
  static extractFailingFiles(text) {
    if (!text || typeof text !== 'string') return [];
    const files = new Set();
    const pattern = /(?:^|\s|["'`(])((?:src|tests|lib|templates|locales)[\\/][a-zA-Z0-9._\-\\/]+\.(?:mjs|js|json|md|ts|jsx|tsx))(?::\d+)?/gm;
    let match;
    while ((match = pattern.exec(text)) !== null) {
      const rel = normalizeRelPath(match[1]);
      if (rel && !rel.includes('node_modules')) {
        files.add(rel);
      }
    }
    return Array.from(files).slice(0, 10);
  }

  static _extractRootCauses(text, type) {
    const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
    const causes = [];
    for (const line of lines) {
      if (/^(?:✖|AssertionError|Error|TypeError|SyntaxError|Cannot find module|Expected)/i.test(line)) {
        causes.push(line.slice(0, 220));
      }
    }
    return causes.length > 0 ? causes.slice(0, 5) : [text.slice(0, 220)];
  }
}

/**
 * 振荡死循环拦截器 (HealingOscillationGuard)
 * 守卫最大深度、全流水线预算与哈希指纹循环
 */
export class HealingOscillationGuard {
  constructor({ maxDepth = 1, maxPipelineBudget = 3 } = {}) {
    this.maxDepth = Number.isInteger(maxDepth) && maxDepth >= 1 ? maxDepth : 1;
    this.maxPipelineBudget = Number.isInteger(maxPipelineBudget) && maxPipelineBudget >= 1 ? maxPipelineBudget : 3;

    // nodeId -> Array<{ attempt, signatures, signatureHash, diffHash, timestamp }>
    this.nodeAttempts = new Map();
    // 全流水线尝试记录
    this.pipelineAttempts = [];
    // 历史所有已出现的错误签名哈希库
    this.seenSignatureHashes = new Set();
  }

  /**
   * 判断指定节点是否允许执行自愈
   * @param {object} params
   * @param {string} params.nodeId
   * @returns {{ allowed: boolean, reason?: string, currentDepth: number }}
   */
  canHeal({ nodeId }) {
    if (!nodeId) {
      return { allowed: false, reason: 'MISSING_NODE_ID', currentDepth: 0 };
    }

    const currentAttempts = this.nodeAttempts.get(nodeId) || [];
    const currentDepth = currentAttempts.length;

    if (currentDepth >= this.maxDepth) {
      return {
        allowed: false,
        reason: `NODE_MAX_DEPTH_EXCEEDED (depth=${currentDepth}, max=${this.maxDepth})`,
        currentDepth,
      };
    }

    if (this.pipelineAttempts.length >= this.maxPipelineBudget) {
      return {
        allowed: false,
        reason: `PIPELINE_BUDGET_EXCEEDED (total=${this.pipelineAttempts.length}, max=${this.maxPipelineBudget})`,
        currentDepth,
      };
    }

    return { allowed: true, currentDepth };
  }

  /**
   * 检测是否陷入自愈死循环或振荡
   * @param {object} params
   * @param {string} params.nodeId 目标节点 ID
   * @param {string[]} params.signatures 规范化错误签名列表
   * @param {string} [params.diffText] 本次自愈修复后产生的 git diff 文本
   * @returns {{ oscillating: boolean, type?: string, reason?: string }}
   */
  isOscillating({ nodeId, signatures = [], diffText = '' } = {}) {
    if (!nodeId) return { oscillating: false };

    const sigSorted = [...signatures].sort().join('|');
    const signatureHash = sha256(sigSorted);
    const diffHash = sha256(diffText);

    const attempts = this.nodeAttempts.get(nodeId) || [];

    // 1. 同一节点原地未改善振荡检测（修复后依然报出完全相同的错误签名）
    const previousSameAttempt = attempts.find(a => a.signatureHash === signatureHash);
    if (previousSameAttempt) {
      return {
        oscillating: true,
        type: 'SAME_SIGNATURE_STALL',
        reason: `Node '${nodeId}' produced identical failure signature after remediation (attempt ${previousSameAttempt.attempt})`,
      };
    }

    // 2. 修复代码回滚振荡检测（产生的补丁与之前某次一致）
    if (diffText && diffText.trim().length > 0) {
      const duplicateDiff = attempts.find(a => a.diffHash === diffHash);
      if (duplicateDiff) {
        return {
          oscillating: true,
          type: 'DUPLICATE_DIFF_CYCLE',
          reason: `Node '${nodeId}' produced duplicate diff patch already attempted in attempt ${duplicateDiff.attempt}`,
        };
      }
    }

    // 3. 跨节点回归循环检测 (Regression Loop across nodes)
    // 如果这个签名在其他节点上曾经出现并被修复过，现在又在当前节点重新爆发
    if (this.seenSignatureHashes.has(signatureHash) && attempts.length > 0) {
      return {
        oscillating: true,
        type: 'CROSS_NODE_REGRESSION_CYCLE',
        reason: `Remediation in '${nodeId}' re-triggered an extinct failure signature seen in pipeline history`,
      };
    }

    return { oscillating: false };
  }

  /**
   * 记录一次自愈尝试
   */
  recordAttempt({ nodeId, category, signatures = [], diffText = '', plan = null } = {}) {
    const sigSorted = [...signatures].sort().join('|');
    const signatureHash = sha256(sigSorted);
    const diffHash = sha256(diffText);

    const attempts = this.nodeAttempts.get(nodeId) || [];
    const attemptNumber = attempts.length + 1;

    const record = {
      attempt: attemptNumber,
      category,
      signatures,
      signatureHash,
      diffHash,
      planId: plan?.planId || null,
      timestamp: new Date().toISOString(),
    };

    attempts.push(record);
    this.nodeAttempts.set(nodeId, attempts);
    this.pipelineAttempts.push({ nodeId, ...record });
    this.seenSignatureHashes.add(signatureHash);

    return record;
  }

  /**
   * 获取当前守卫状态快照
   */
  getSummary() {
    return {
      maxDepth: this.maxDepth,
      maxPipelineBudget: this.maxPipelineBudget,
      totalAttempts: this.pipelineAttempts.length,
      nodeBreakdown: Object.fromEntries(
        Array.from(this.nodeAttempts.entries()).map(([k, v]) => [k, v.length])
      ),
    };
  }
}

/**
 * 动态自愈方案生成器 (HealingPlanGenerator)
 */
export class HealingPlanGenerator {
  /**
   * 为失败节点构造自愈方案
   * @param {object} params
   * @param {string} params.runId
   * @param {object} params.node 失败的 DAG 节点
   * @param {object} params.classification FailureClassifier 返回的分类结果
   * @param {object} [params.ticket] 原节点的工单对象
   * @param {number} [params.attempt] 当前自愈尝试轮数
   * @returns {object} 自愈方案对象
   */
  static generatePlan({
    runId,
    node,
    classification,
    ticket = null,
    attempt = 1,
    matchedPrescriptions = [],
  } = {}) {
    if (!node || !classification) {
      throw new Error('Invalid arguments to generatePlan: node and classification are required');
    }

    const planId = `heal-${node.id}-a${attempt}-${crypto.randomBytes(4).toString('hex')}`;
    const category = classification.category;
    const signatures = classification.signatures || [];
    const failingFiles = classification.failingFiles || [];

    // 根据故障类别制定定向意图与修复指令
    let remediationIntent = '';
    let prescribedRole = 'coder';

    switch (category) {
      case FAILURE_CATEGORIES.SYNTAX_OR_TYPE_ERROR:
        prescribedRole = 'coder';
        remediationIntent = `修复节点 '${node.id}' 的语法错误或模块导入导出不匹配：检查缺失模块、补充未导出变量或更正语法`;
        break;
      case FAILURE_CATEGORIES.ASSERTION_OR_TEST_FAILURE:
        prescribedRole = 'coder';
        remediationIntent = `针对节点 '${node.id}' 出现的单测断言失败进行修复：对齐函数真实实现与用例预期，保持最小安全改动`;
        break;
      case FAILURE_CATEGORIES.LINT_OR_STYLE_VIOLATION:
        prescribedRole = 'coder';
        remediationIntent = `清理节点 '${node.id}' 触发的代码规范、未使用变量或格式违背，移除死代码并规范化导出`;
        break;
      case FAILURE_CATEGORIES.GATEWAY_OR_BOUNDARY_VIOLATION:
        prescribedRole = 'governor';
        remediationIntent = `收缩节点 '${node.id}' 的越界修改范围，补充遗漏的必需交接工件，使代码与治理契约对齐`;
        break;
      case FAILURE_CATEGORIES.GOVERNANCE_GATE_VIOLATION: {
        const gaps = Array.isArray(classification.governanceGaps) ? classification.governanceGaps : [];
        const allAutoFixable = gaps.length > 0 && gaps.every((g) => g.fixable);
        if (allAutoFixable) {
          prescribedRole = 'governor';
          const cmds = gaps.map((g) => g.command).filter(Boolean).join(' && ');
          remediationIntent = `执行治理基线自动修复以补齐门禁缺口 (${gaps.map((g) => g.gapId).join(', ')})：运行 ${cmds}`;
        } else {
          prescribedRole = 'coder';
          const gapList = gaps.map((g) => g.gapId).join(', ') || 'governance-gate';
          remediationIntent = `针对节点 '${node.id}' 触发的治理门禁违规 (${gapList}) 修复对应代码或安全缺陷并满足门禁基线`;
        }
        break;
      }
      default:
        prescribedRole = 'coder';
        remediationIntent = `针对节点 '${node.id}' 的执行失败进行定向修复分析`;
        break;
    }

    const normalizedMatches = Array.isArray(matchedPrescriptions) ? matchedPrescriptions : [];
    const appliedPrescriptionIds = normalizedMatches.map((rx) => rx.id).filter(Boolean);

    return {
      planId,
      runId,
      targetNodeId: node.id,
      attempt,
      category,
      prescribedRole,
      signatures,
      failingFiles,
      ...(Array.isArray(classification.governanceGaps) && classification.governanceGaps.length > 0
        ? { governanceGaps: classification.governanceGaps }
        : {}),
      matchedPrescriptions: normalizedMatches,
      appliedPrescriptionIds,
      remediationIntent,
      remediationPrompt: this._buildPrompt({
        node,
        classification,
        remediationIntent,
        matchedPrescriptions: normalizedMatches,
      }),
      createdAt: new Date().toISOString(),
    };
  }

  static _buildPrompt({ node, classification, remediationIntent, matchedPrescriptions = [] }) {
    const lines = [
      `=== 自愈指令: 针对节点 [${node.id}] 的自动化故障修复 ===`,
      `目标: ${remediationIntent}`,
      `故障类别: ${classification.category}`,
      `错误特征签名:`,
      ...(classification.signatures || []).map(s => `  - ${s}`),
      `涉及关键文件:`,
      ...(classification.failingFiles || []).map(f => `  - ${f}`),
    ];
    if (Array.isArray(matchedPrescriptions) && matchedPrescriptions.length > 0) {
      lines.push(`历史验证处方参考 (来自跨运行进化飞轮):`);
      for (const rx of matchedPrescriptions) {
        const conf = rx.decayedConfidence ?? rx.confidence ?? 0.8;
        lines.push(`  - [${rx.id}] (置信度 ${conf}) ${rx.actionableFix || rx.rootCause || rx.failurePattern}`);
      }
    }
    lines.push(`修复约束: 遵循最小 diff 手术式变更原则，切忌顺手重构无关代码，严禁改动无关公共契约。`);
    return lines.join('\n');
  }
}

/**
 * 拓扑动态注入与缝合器 (HealingSubgraphInjector)
 */
export class HealingSubgraphInjector {
  /**
   * 根据自愈方案构造动态诊断与修复节点
   * @param {object} params
   * @param {object} params.targetNode 原始失败节点
   * @param {object} params.plan 自愈方案
   * @returns {{ diagNode: object, fixNode: object }}
   */
  static buildHealingSubnodes({ targetNode, plan }) {
    const diagNodeId = `heal-diag-${targetNode.id}-a${plan.attempt}`;
    const fixNodeId = `heal-fix-${targetNode.id}-a${plan.attempt}`;

    const diagNode = {
      id: diagNodeId,
      role: 'architect',
      action: 'diagnose',
      title: `自愈诊断: ${targetNode.id}`,
      dependsOn: [...(targetNode.dependsOn || [])],
      isDynamicHealing: true,
      parentTargetNodeId: targetNode.id,
      planId: plan.planId,
      meta: {
        healingPlan: plan,
        healingPhase: 'DIAGNOSE',
      },
    };

    const fixNode = {
      id: fixNodeId,
      role: plan.prescribedRole || 'coder',
      action: 'patch',
      title: `自愈修复: ${targetNode.id}`,
      dependsOn: [diagNodeId],
      isDynamicHealing: true,
      parentTargetNodeId: targetNode.id,
      planId: plan.planId,
      meta: {
        healingPlan: plan,
        healingPhase: 'FIX',
      },
    };

    return { diagNode, fixNode };
  }

  /**
   * 将自愈执行产物缝合回主流程上下文中
   * @param {object} params
   * @param {object} params.originalNode 原始失败节点
   * @param {object} params.healingResult 自愈执行结果（含修复产生的 artifacts、diff、ticket）
   * @param {object} params.dagContext DAG 执行上下文环境
   * @returns {object} 缝合后的统一节点结果
   */
  static spliceResults({ originalNode, healingResult = {}, dagContext = {} }) {
    const patchedArtifacts = Array.from(new Set([
      ...(originalNode.artifacts || []),
      ...(healingResult.artifacts || []),
    ]));

    const splicedResult = {
      status: 'COMPLETED',
      healed: true,
      healingPlanId: healingResult.planId || null,
      healingAttempts: healingResult.attempt || 1,
      artifacts: patchedArtifacts,
      output: healingResult.output || 'Node automatically healed and verified successfully.',
      healedAt: new Date().toISOString(),
    };

    // 缝合注入 DAG 节点状态与结果池（合并原有状态字段，保留 worktreePath / mergeOutcome / touchedFiles 等运行态）
    if (dagContext && dagContext.nodeResults) {
      const pool = dagContext.nodeResults;
      if (typeof pool.set === 'function') {
        const existing = typeof pool.get === 'function' ? pool.get(originalNode.id) : null;
        pool.set(
          originalNode.id,
          existing && typeof existing === 'object' ? { ...existing, ...splicedResult } : splicedResult,
        );
      } else {
        const existing = pool[originalNode.id];
        pool[originalNode.id] = existing && typeof existing === 'object'
          ? { ...existing, ...splicedResult }
          : splicedResult;
      }
    }

    return splicedResult;
  }
}

/**
 * 保存自愈记录至持久化缓存目录
 */
export function saveHealingRecord(target, runId, record) {
  if (!target || !runId || !record || !record.targetNodeId) return;
  const healingDir = path.resolve(target, SELF_HEALING_DIR_REL, runId, 'self-healing');
  fs.mkdirSync(healingDir, { recursive: true });

  const fileName = `${record.targetNodeId}-a${record.attempt || 1}.json`;
  const filePath = path.resolve(healingDir, fileName);
  writeAtomicSync(filePath, JSON.stringify(record, null, 2));
  return filePath;
}

/**
 * 读取指定运行的所有自愈记录
 */
export function readSelfHealingRecords(target, runId) {
  if (!target || !runId) return [];
  const healingDir = path.resolve(target, SELF_HEALING_DIR_REL, runId, 'self-healing');
  if (!fs.existsSync(healingDir)) return [];

  const files = fs.readdirSync(healingDir).filter(f => f.endsWith('.json'));
  const records = [];
  for (const f of files) {
    try {
      const raw = fs.readFileSync(path.resolve(healingDir, f), 'utf-8');
      records.push(JSON.parse(raw));
    } catch {
      // 容错单文件异常
    }
  }

  // 按时间排序
  records.sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0));
  return records;
}
