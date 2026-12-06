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
  /^\.agents\/runtime\/(?:taint-ledger|circuit-state)\.json$/i,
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
    // 类型合法但形态非法（数组/原始值）同样是损坏配置：不得静默回退宽松默认。
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('runtime-defense config must be a JSON object');
    }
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
  } catch (cause) {
    // 损坏的运行时防线配置不得静默回退成宽松默认；缺失文件才是合法默认。
    const err = new Error(`runtime-defense config is unreadable: ${cause.message}. Failing closed.`);
    err.code = 'RUNTIME_DEFENSE_CONFIG_CORRUPT';
    throw err;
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
  // 路径判定前先归一：反斜杠折成正斜杠，posix.normalize 折叠 `.` / `..` 与重复分隔符，
  // 再去掉前导 `./` 或 `/`——`subdir/../.agents/keys/key`、`.agents/./keys/key`
  // 必须与 `.agents/keys/key` 同判，换个拼法不得绕过。
  const normalized = path.posix
    .normalize(relPath.replace(/\\/g, '/'))
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '');
  return HIGH_RISK_SINK_PATTERNS.some((re) => re.test(normalized));
}

/**
 * 单源判定一条污点事件是否为未决 critical（顶层 severity 或 findings 嵌套 severity）。
 */
function isCriticalTaintEvent(ev) {
  if (!ev || typeof ev !== 'object' || ev.resolved) return false;
  if (String(ev.severity || '').toLowerCase() === 'critical') return true;
  return Array.isArray(ev.findings)
    && ev.findings.some((f) => String(f?.severity || '').toLowerCase() === 'critical');
}

function readTaintLedger(target) {
  if (!target) return { events: [], activeCount: 0, corrupt: false };
  const ledgerFile = path.join(target, TAINT_LEDGER_REL);
  if (!fs.existsSync(ledgerFile)) {
    return { events: [], activeCount: 0, corrupt: false };
  }
  try {
    const raw = fs.readFileSync(ledgerFile, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
      || (parsed.events !== undefined && !Array.isArray(parsed.events))) {
      return { version: 1, events: [], corrupt: true };
    }
    const events = Array.isArray(parsed.events) ? parsed.events : [];
    // events 元素必须是对象：null / 数组 / 原始值无法判定 resolved/severity，按损坏 fail-closed。
    if (events.some((e) => !e || typeof e !== 'object' || Array.isArray(e))) {
      return { version: 1, events: [], corrupt: true };
    }
    const activeCount = events.filter((e) => !e.resolved).length;
    return { events, activeCount, corrupt: false };
  } catch {
    return { version: 1, events: [], corrupt: true };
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
      const rawMinutes = Number(cbConfig.cooldownMinutes);
      const cooldownMinutes = Number.isFinite(rawMinutes) && rawMinutes > 0 ? rawMinutes : 10;
      const cooldownMs = cooldownMinutes * 60_000;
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

  const config = readRuntimeDefenseConfig(target);
  const circuit = peekCircuitState(target, { now });
  if (circuit.invalid || (config.circuitBreaker?.enabled !== false && circuit.state === 'OPEN')) {
    return {
      allowed: false,
      code: 'CIRCUIT_OPEN',
      reason: circuit.reason || 'quarantined',
      circuit,
    };
  }

  const ledger = readTaintLedger(target);
  if (ledger.corrupt) {
    return {
      allowed: false,
      code: 'TAINT_LEDGER_CORRUPT',
      reason: 'Taint ledger file is unreadable/corrupt',
      circuit,
    };
  }
  const unresolvedCritical = ledger.events.filter(isCriticalTaintEvent);
  if (unresolvedCritical.length > 0 && config.taintTracking?.autoQuarantineOnCriticalTaint !== false) {
    return {
      allowed: false,
      code: 'UNRESOLVED_CRITICAL_TAINT',
      count: unresolvedCritical.length,
      reason: `Found ${unresolvedCritical.length} unresolved critical taint/injection incident(s)`,
      circuit,
    };
  }

  if (sinkPath && isHighRiskSink(sinkPath)) {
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
  isCriticalTaintEvent,
  readTaintLedger,
  peekCircuitState,
  evaluateRuntimeGateReadOnly,
};
