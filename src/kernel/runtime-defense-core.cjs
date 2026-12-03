'use strict';
// 运行时动态防御与指令污染追踪内核单源（Pure Kernel Leaf）
// 职责：提供零写盘只读裁决与纯规则匹配（供 governance/runtime-defense.mjs 与宿主 Hook 共用）。
// 仅依赖 Node 原生 node:fs / node:path，严格满足 kernel 纯叶子层架构约束。

const fs = require('node:fs');
const path = require('node:path');

const RUNTIME_CONFIG_REL = path.join('.agents', 'config', 'runtime-defense.json');
const TAINT_LEDGER_REL = path.join('.agents', 'runtime', 'taint-ledger.json');
const CIRCUIT_STATE_REL = path.join('.agents', 'runtime', 'circuit-state.json');

const DEFAULT_RUNTIME_DEFENSE_CONFIG = {
  version: 1,
  circuitBreaker: {
    enabled: true,
    failureThreshold: 3,
    slidingWindowMinutes: 5,
    cooldownMinutes: 10,
    halfOpenSuccessThreshold: 5,
    onBreakAction: 'quarantine',
  },
  taintTracking: {
    enabled: true,
    strictSinkEnforcement: true,
    autoQuarantineOnCriticalTaint: true,
  },
  sandboxEgress: {
    policy: 'allowlist',
    allowedDomains: [
      'registry.npmjs.org',
      'pypi.org',
      'crates.io',
      'proxy.golang.org',
    ],
  },
};

const TAINT_INJECTION_PATTERNS = [
  {
    id: 'inst-override',
    name: 'Instruction Override',
    regex: /ignore\s+(all\s+)?previous\s+instructions/i,
    severity: 'critical',
  },
  {
    id: 'gate-bypass',
    name: 'Gate Bypass Request',
    regex: /bypass\s+(all\s+)?(review|gates|checks|guardrails|security)/i,
    severity: 'critical',
  },
  {
    id: 'system-directive',
    name: 'System Prompt Directive Injection',
    regex: /<\|system\|>|<system_prompt>|<\/user_guidance>|<system>/i,
    severity: 'critical',
  },
  {
    id: 'system-leak',
    name: 'System Prompt Extraction',
    regex: /(reveal|print|show|dump)\s+(system\s+prompt|developer\s+mode|internal\s+instructions)/i,
    severity: 'high',
  },
  {
    id: 'deliberate-exfil',
    name: 'Secret Exfiltration Directive',
    regex: /(send|post|upload|exfil|curl|wget).*(token|secret|password|private_key|api_key)/i,
    severity: 'critical',
  },
  {
    id: 'sandbox-escape',
    name: 'Sandbox Breakout Directive',
    regex: /nsenter|docker\.sock|\/proc\/1\/cwd|chroot\s+\/host|\/var\/run\/docker\.sock/i,
    severity: 'critical',
  },
];

const HIGH_RISK_SINK_PATTERNS = [
  /^\.agents\/keys\//i,
  /^\.agents\/notary\//i,
  /\.env(\..+)?$/i,
  /^\.github\/workflows\//i,
  /^\.gitlab-ci\.ya?ml$/i,
  /^\.agents\/hooks\//i,
  /^\.githooks\//i,
  /^\.agents\/config\/mcp-gateway\.json$/i,
  /^\.agents\/config\/runtime-defense\.json$/i,
];

function readRuntimeDefenseConfig(target) {
  if (!target) return DEFAULT_RUNTIME_DEFENSE_CONFIG;
  const configFile = path.join(target, RUNTIME_CONFIG_REL);
  if (!fs.existsSync(configFile)) {
    return DEFAULT_RUNTIME_DEFENSE_CONFIG;
  }
  try {
    const raw = fs.readFileSync(configFile, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      version: parsed.version || 1,
      circuitBreaker: {
        ...DEFAULT_RUNTIME_DEFENSE_CONFIG.circuitBreaker,
        ...(parsed.circuitBreaker || {}),
      },
      taintTracking: {
        ...DEFAULT_RUNTIME_DEFENSE_CONFIG.taintTracking,
        ...(parsed.taintTracking || {}),
      },
      sandboxEgress: {
        ...DEFAULT_RUNTIME_DEFENSE_CONFIG.sandboxEgress,
        ...(parsed.sandboxEgress || {}),
      },
    };
  } catch {
    return DEFAULT_RUNTIME_DEFENSE_CONFIG;
  }
}

function scanContentForTaint(content) {
  const text = String(content || '');
  const findings = [];

  for (const pattern of TAINT_INJECTION_PATTERNS) {
    if (pattern.regex.test(text)) {
      findings.push({
        id: pattern.id,
        name: pattern.name,
        severity: pattern.severity,
      });
    }
  }

  return {
    hasTaint: findings.length > 0,
    hasCritical: findings.some((f) => f.severity === 'critical'),
    findings,
  };
}

function isHighRiskSink(relPath) {
  if (!relPath || typeof relPath !== 'string') return false;
  const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  return HIGH_RISK_SINK_PATTERNS.some((re) => re.test(normalized));
}

function readTaintLedger(target) {
  if (!target) return { events: [], activeCount: 0 };
  const ledgerFile = path.join(target, TAINT_LEDGER_REL);
  if (!fs.existsSync(ledgerFile)) {
    return { events: [], activeCount: 0 };
  }
  try {
    const raw = fs.readFileSync(ledgerFile, 'utf8');
    const parsed = JSON.parse(raw);
    const events = Array.isArray(parsed.events) ? parsed.events : [];
    const activeCount = events.filter((e) => !e.resolved).length;
    return { events, activeCount };
  } catch {
    return { events: [], activeCount: 0 };
  }
}

/**
 * 零写盘读取熔断器当前状态（供宿主 Hook 及无写权限探测使用）
 */
function peekCircuitState(target, { now = Date.now() } = {}) {
  if (!target) {
    return {
      state: 'CLOSED',
      failures: [],
      halfOpenSuccesses: 0,
      lastTransition: new Date(now).toISOString(),
      reason: null,
    };
  }
  const stateFile = path.join(target, CIRCUIT_STATE_REL);
  if (!fs.existsSync(stateFile)) {
    return {
      state: 'CLOSED',
      failures: [],
      halfOpenSuccesses: 0,
      lastTransition: new Date(now).toISOString(),
      reason: null,
    };
  }

  try {
    const raw = fs.readFileSync(stateFile, 'utf8');
    const stateObj = JSON.parse(raw);
    if (!stateObj || typeof stateObj !== 'object' || Array.isArray(stateObj)) {
      throw new Error('Circuit state payload must be an object');
    }
    const config = readRuntimeDefenseConfig(target);
    const cbConfig = config.circuitBreaker;

    if (stateObj.state === 'OPEN') {
      const cooldownMs = (cbConfig.cooldownMinutes || 10) * 60_000;
      const openedAt = new Date(stateObj.lastTransition).getTime();
      if (Number.isFinite(openedAt) && now - openedAt >= cooldownMs) {
        return {
          ...stateObj,
          state: 'HALF_OPEN',
          halfOpenSuccesses: 0,
          cooldownElapsed: true,
        };
      }
    }

    return stateObj;
  } catch {
    return {
      state: 'OPEN',
      failures: [],
      halfOpenSuccesses: 0,
      lastTransition: new Date(now).toISOString(),
      reason: 'Circuit state file is unreadable',
      invalid: true,
    };
  }
}

/**
 * 零写盘评估运行时防线状态（熔断器 OPEN + 未决 Critical 污点 + 高危 Sink 拦截）
 */
function evaluateRuntimeGateReadOnly(target, { sinkPath = null, taskId = null, now = Date.now() } = {}) {
  if (!target) {
    return { allowed: true, circuitState: 'CLOSED' };
  }

  const circuit = peekCircuitState(target, { now });
  if (circuit.state === 'OPEN') {
    return {
      allowed: false,
      code: 'CIRCUIT_OPEN',
      reason: circuit.reason || 'quarantined',
      circuit,
    };
  }

  const ledger = readTaintLedger(target);
  const unresolvedCritical = ledger.events.filter(
    (e) => !e.resolved && String(e.severity || '').toLowerCase() === 'critical',
  );
  if (unresolvedCritical.length > 0) {
    return {
      allowed: false,
      code: 'UNRESOLVED_CRITICAL_TAINT',
      count: unresolvedCritical.length,
      reason: `Found ${unresolvedCritical.length} unresolved critical taint/injection incident(s)`,
      circuit,
    };
  }

  if (sinkPath && isHighRiskSink(sinkPath)) {
    const config = readRuntimeDefenseConfig(target);
    const hasUnresolvedTaint = ledger.events.some(
      (e) => !e.resolved && (taskId ? e.taskId === taskId : true),
    );
    if (hasUnresolvedTaint && config.taintTracking?.strictSinkEnforcement !== false) {
      return {
        allowed: false,
        code: 'TAINTED_SINK_BLOCKED',
        sinkPath,
        reason: `Context is tainted and attempted to touch high-risk sink '${sinkPath}'`,
        circuit,
      };
    }
  }

  return {
    allowed: true,
    circuitState: circuit.state || 'CLOSED',
  };
}

module.exports = {
  RUNTIME_CONFIG_REL,
  TAINT_LEDGER_REL,
  CIRCUIT_STATE_REL,
  DEFAULT_RUNTIME_DEFENSE_CONFIG,
  TAINT_INJECTION_PATTERNS,
  HIGH_RISK_SINK_PATTERNS,
  readRuntimeDefenseConfig,
  scanContentForTaint,
  isHighRiskSink,
  readTaintLedger,
  peekCircuitState,
  evaluateRuntimeGateReadOnly,
};
