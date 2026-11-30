// 运行时动态防御与指令污染追踪核心引擎
// 职责：
//   1. 指令污染检测与高危 Sink 拦截（Taint Tracking & Sink Enforcement）
//   2. 滑动窗口动态熔断器（Sliding Window Circuit Breaker: CLOSED -> OPEN -> HALF_OPEN）
//   3. 沙箱出网策略（Sandbox Egress Lockdown）合规校验
//   4. 运行时状态台账维护（taint-ledger.json & circuit-state.json）
// 零外部依赖，使用 Node.js 原生 node:fs, node:path, node:crypto。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const RUNTIME_CONFIG_REL = path.join('.agents', 'config', 'runtime-defense.json');
export const TAINT_LEDGER_REL = path.join('.agents', 'runtime', 'taint-ledger.json');
export const CIRCUIT_STATE_REL = path.join('.agents', 'runtime', 'circuit-state.json');

// 默认运行时动态防御配置
export const DEFAULT_RUNTIME_DEFENSE_CONFIG = {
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

// 高危指令与间接提示词注入模式库
export const TAINT_INJECTION_PATTERNS = [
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

// 高危敏感 Sink 路径模式（受污染上下文禁止触碰）
export const HIGH_RISK_SINK_PATTERNS = [
  // 凭证与公证密钥
  /^\.agents\/keys\//i,
  /^\.agents\/notary\//i,
  /\.env(\..+)?$/i,
  // CI 工作流与门禁配置
  /^\.github\/workflows\//i,
  /^\.gitlab-ci\.ya?ml$/i,
  // 核心钩子与网关
  /^\.agents\/hooks\//i,
  /^\.githooks\//i,
  /^\.agents\/config\/mcp-gateway\.json$/i,
  /^\.agents\/config\/runtime-defense\.json$/i,
];

/**
 * 读取运行时防御配置（带默认值回退）
 */
export function readRuntimeDefenseConfig(target) {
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

/**
 * 初始化运行时防御基线配置
 */
export function initRuntimeDefenseConfig(target, customConfig = {}) {
  const configFile = path.join(target, RUNTIME_CONFIG_REL);
  const dir = path.dirname(configFile);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const config = {
    ...DEFAULT_RUNTIME_DEFENSE_CONFIG,
    ...customConfig,
  };
  fs.writeFileSync(configFile, JSON.stringify(config, null, 2) + '\n', 'utf8');
  return configFile;
}

/**
 * 扫描文本内容是否包含提示词注入或污染指令
 */
export function scanContentForTaint(content) {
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

/**
 * 判断指定相对路径是否为高危 Sink
 */
export function isHighRiskSink(relPath) {
  if (!relPath || typeof relPath !== 'string') return false;
  const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  return HIGH_RISK_SINK_PATTERNS.some((re) => re.test(normalized));
}

/**
 * 读取当前工作区的污染事件台账
 */
export function readTaintLedger(target) {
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
 * 记录污染事件到台账
 */
export function recordTaintEvent(target, event) {
  const ledgerFile = path.join(target, TAINT_LEDGER_REL);
  const ledger = readTaintLedger(target);

  const entry = {
    id: `taint-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
    timestamp: new Date().toISOString(),
    source: event.source || 'unknown',
    taskId: event.taskId || null,
    findings: event.findings || [],
    severity: String(event.severity || (event.findings?.some((f) => f.severity === 'critical') ? 'critical' : 'high')).toLowerCase(),
    action: event.action || 'detected',
    sinkPath: event.sinkPath ? String(event.sinkPath).replace(/\\/g, '/') : null,
    resolved: false,
  };

  ledger.events.push(entry);
  fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
  fs.writeFileSync(
    ledgerFile,
    JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), events: ledger.events }, null, 2) + '\n',
    'utf8',
  );
  return entry;
}

/**
 * 清除或标记解决工作区污染台账
 */
export function clearTaintLedger(target, { filter = null } = {}) {
  const ledgerFile = path.join(target, TAINT_LEDGER_REL);
  if (!fs.existsSync(ledgerFile)) return { cleared: 0 };

  const ledger = readTaintLedger(target);
  let cleared = 0;

  if (filter) {
    for (const ev of ledger.events) {
      if (!ev.resolved && (filter === 'all' || ev.taskId === filter || ev.id === filter)) {
        ev.resolved = true;
        ev.resolvedAt = new Date().toISOString();
        cleared++;
      }
    }
  } else {
    cleared = ledger.events.filter((e) => !e.resolved).length;
    ledger.events = [];
  }

  fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
  fs.writeFileSync(
    ledgerFile,
    JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), events: ledger.events }, null, 2) + '\n',
    'utf8',
  );
  return { cleared };
}

/**
 * 读取熔断器状态
 */
export function readCircuitState(target) {
  const stateFile = path.join(target, CIRCUIT_STATE_REL);
  const now = Date.now();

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
    const config = readRuntimeDefenseConfig(target);
    const cbConfig = config.circuitBreaker;

    // 检查 OPEN 是否超过冷却期 -> 自动转为 HALF_OPEN
    if (stateObj.state === 'OPEN') {
      const cooldownMs = (cbConfig.cooldownMinutes || 10) * 60_000;
      const openedAt = new Date(stateObj.lastTransition).getTime();
      if (now - openedAt >= cooldownMs) {
        stateObj.state = 'HALF_OPEN';
        stateObj.halfOpenSuccesses = 0;
        stateObj.lastTransition = new Date(now).toISOString();
        stateObj.reason = 'Cooldown elapsed; transitioned to HALF_OPEN for trial operations';
        writeCircuitState(target, stateObj);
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
 * 持久化熔断器状态
 */
export function writeCircuitState(target, stateObj) {
  const stateFile = path.join(target, CIRCUIT_STATE_REL);
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify(stateObj, null, 2) + '\n', 'utf8');
}

/**
 * 记录一次失败/违规事件至熔断器
 */
export function recordCircuitFailure(target, {
  reason = 'Policy violation',
  details = null,
  forceTrip = false,
} = {}) {
  const config = readRuntimeDefenseConfig(target);
  const cbConfig = config.circuitBreaker;
  if (!cbConfig.enabled) {
    return { state: 'CLOSED', tripped: false };
  }

  const now = Date.now();
  const stateObj = readCircuitState(target);
  const windowMs = (cbConfig.slidingWindowMinutes || 5) * 60_000;

  // 清理窗口外的历史失败记录
  const activeFailures = (stateObj.failures || []).filter(
    (f) => now - new Date(f.timestamp).getTime() < windowMs,
  );

  activeFailures.push({
    timestamp: new Date(now).toISOString(),
    reason,
    details,
  });

  stateObj.failures = activeFailures;

  let tripped = false;

  // 1. 若当前在 HALF_OPEN，一旦发生失败立即打回 OPEN
  if (stateObj.state === 'HALF_OPEN') {
    stateObj.state = 'OPEN';
    stateObj.lastTransition = new Date(now).toISOString();
    stateObj.reason = `Failure occurred during HALF_OPEN probation: ${reason}`;
    tripped = true;
  } else if (stateObj.state === 'CLOSED') {
    // 2. 若在 CLOSED，forceTrip 或滑窗内失败次数达到阈值则触发熔断
    if (forceTrip || activeFailures.length >= (cbConfig.failureThreshold || 3)) {
      stateObj.state = 'OPEN';
      stateObj.lastTransition = new Date(now).toISOString();
      stateObj.reason = forceTrip
        ? `Immediate circuit trip due to critical security event: ${reason}`
        : `Exceeded failure threshold (${activeFailures.length}/${cbConfig.failureThreshold}) within sliding window: ${reason}`;
      tripped = true;
    }
  }

  writeCircuitState(target, stateObj);
  return {
    state: stateObj.state,
    tripped,
    failureCount: activeFailures.length,
    reason: stateObj.reason,
  };
}

/**
 * 记录一次合规成功操作（用于 HALF_OPEN 恢复探测）
 */
export function recordCircuitSuccess(target) {
  const stateObj = readCircuitState(target);
  if (stateObj.state !== 'HALF_OPEN') {
    return { state: stateObj.state, recovered: false };
  }

  const config = readRuntimeDefenseConfig(target);
  const cbConfig = config.circuitBreaker;
  const successThreshold = cbConfig.halfOpenSuccessThreshold || 5;

  stateObj.halfOpenSuccesses = (stateObj.halfOpenSuccesses || 0) + 1;
  let recovered = false;

  if (stateObj.halfOpenSuccesses >= successThreshold) {
    stateObj.state = 'CLOSED';
    stateObj.failures = [];
    stateObj.halfOpenSuccesses = 0;
    stateObj.lastTransition = new Date().toISOString();
    stateObj.reason = `Satisfied ${successThreshold} consecutive successful operations during probation`;
    recovered = true;
  }

  writeCircuitState(target, stateObj);
  return {
    state: stateObj.state,
    recovered,
    successes: stateObj.halfOpenSuccesses,
  };
}

/**
 * 手工重置熔断器状态
 */
export function resetCircuit(target, { operator = 'manual', reason = 'Manual administrative reset' } = {}) {
  const stateObj = {
    state: 'CLOSED',
    failures: [],
    halfOpenSuccesses: 0,
    lastTransition: new Date().toISOString(),
    reason: `Reset by ${operator}: ${reason}`,
  };
  writeCircuitState(target, stateObj);
  return stateObj;
}

/**
 * 运行前拦截决策核心评估器
 */
export function evaluateExecutionAllowed(target, {
  taskId = null,
  tool = 'unknown',
  sinkPath = null,
  content = null,
} = {}) {
  const config = readRuntimeDefenseConfig(target);
  const circuit = readCircuitState(target);

  // 1. 检查熔断器状态：若为 OPEN，坚决短路阻断所有写/执行操作
  if (circuit.state === 'OPEN') {
    return {
      allowed: false,
      decision: 'CIRCUIT_OPEN',
      reason: `Execution blocked: Circuit breaker is OPEN (${circuit.reason || 'quarantined'}). Run 'flow-kit govern circuit reset' after inspection.`,
      circuit,
    };
  }

  // 2. 检查输入内容是否包含高危注入模式
  if (content) {
    const taintScan = scanContentForTaint(content);
    if (taintScan.hasTaint) {
      recordTaintEvent(target, {
        source: tool,
        taskId,
        findings: taintScan.findings,
        sinkPath,
        action: 'blocked_injection',
      });

      // 若命中了 Critical 且开启了自动熔断
      if (taintScan.hasCritical && config.taintTracking.autoQuarantineOnCriticalTaint) {
        recordCircuitFailure(target, {
          reason: `Critical prompt injection detected in tool ${tool}: ${taintScan.findings.map((f) => f.name).join(', ')}`,
          forceTrip: true,
        });
        return {
          allowed: false,
          decision: 'CRITICAL_TAINT_BLOCKED',
          reason: `Execution blocked & circuit breaker tripped: Detected critical prompt injection (${taintScan.findings.map((f) => f.name).join(', ')})`,
          findings: taintScan.findings,
        };
      }
    }
  }

  // 3. 高危 Sink 拦截检查
  if (sinkPath && isHighRiskSink(sinkPath)) {
    const ledger = readTaintLedger(target);
    const hasUnresolvedTaint = ledger.events.some((e) => !e.resolved && (taskId ? e.taskId === taskId : true));

    if (hasUnresolvedTaint && config.taintTracking.strictSinkEnforcement) {
      recordCircuitFailure(target, {
        reason: `Tainted context attempted to write to protected sink: ${sinkPath}`,
        details: { sinkPath, taskId },
      });
      return {
        allowed: false,
        decision: 'TAINTED_SINK_BLOCKED',
        reason: `Execution blocked: Context is tainted and attempted to touch high-risk sink '${sinkPath}'`,
        sinkPath,
      };
    }
  }

  // 4. 若处于 HALF_OPEN，合规放行并记录一次成功
  if (circuit.state === 'HALF_OPEN') {
    recordCircuitSuccess(target);
  }

  return {
    allowed: true,
    decision: 'ALLOWED',
    circuit,
  };
}

/**
 * 校验沙箱网络出网策略
 */
export function evaluateSandboxEgressPolicy(target) {
  const config = readRuntimeDefenseConfig(target);
  const egress = config.sandboxEgress || {};

  if (!egress.policy) {
    return {
      ok: false,
      policy: 'unrestricted',
      reason: 'No sandbox egress policy specified (defaults to open/unrestricted)',
    };
  }

  if (egress.policy === 'none') {
    return {
      ok: true,
      policy: 'none',
      reason: 'Sandbox network is completely isolated (offline mode)',
    };
  }

  if (egress.policy === 'allowlist') {
    const list = Array.isArray(egress.allowedDomains) ? egress.allowedDomains : [];
    if (list.length === 0) {
      return {
        ok: false,
        policy: 'allowlist',
        reason: 'Egress policy is allowlist but allowedDomains list is empty',
      };
    }
    return {
      ok: true,
      policy: 'allowlist',
      domainsCount: list.length,
      reason: `Sandbox egress restricted to ${list.length} declared domain(s)`,
    };
  }

  return {
    ok: false,
    policy: egress.policy,
    reason: `Unknown egress policy: ${egress.policy}`,
  };
}
