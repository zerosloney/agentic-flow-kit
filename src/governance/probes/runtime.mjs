import fs from 'node:fs';
import path from 'node:path';
import {
  RUNTIME_CONFIG_REL,
  readCircuitState,
  readTaintLedger,
  evaluateSandboxEgressPolicy,
} from '../runtime-defense.mjs';

export default {
  titleKey: 'gate.guardRuntimeTitle',
  defaultTitle: 'Runtime Defense & Dynamic Taint Tracking Guard',
  diffTouches: () => true, // 运行时动态防线与熔断状态始终参与评估
  diffSkipReason: () => '',
  evaluate(target, { t }) {
    const configPath = path.join(target, RUNTIME_CONFIG_REL);
    const hasConfig = fs.existsSync(configPath);
    const circuit = readCircuitState(target);
    const taintLedger = readTaintLedger(target);
    const egress = evaluateSandboxEgressPolicy(target);

    // 1. 致命失败：熔断器处于 OPEN 状态
    if (circuit.state === 'OPEN') {
      const detail = t('gate.runtimeCircuitOpen', { reason: circuit.reason || 'quarantined' })
        || `Runtime circuit breaker is OPEN (${circuit.reason || 'quarantined'})`;
      const hint = t('gate.runtimeCircuitResetHint') || 'Inspect security incidents and run `flow-kit govern circuit reset`';
      return {
        status: 'failed',
        reason: detail,
        hint,
        details: { circuit, taintLedger },
        doctorChecks: [{ ok: false, name: 'runtime-circuit', detail, fix: hint, warn: false }],
      };
    }

    // 2. 致命失败：存在未决的关键级污染注入事件
    const unresolvedCritical = taintLedger.events.filter((e) => !e.resolved && String(e.severity || '').toLowerCase() === 'critical');
    if (unresolvedCritical.length > 0) {
      const detail = t('gate.runtimeCriticalTaint', { count: unresolvedCritical.length })
        || `Found ${unresolvedCritical.length} unresolved critical taint/injection incident(s)`;
      const hint = t('gate.runtimeTaintClearHint') || 'Audit security incidents and run `flow-kit govern taint clear`';
      return {
        status: 'failed',
        reason: detail,
        hint,
        details: { unresolvedCriticalCount: unresolvedCritical.length, circuit },
        doctorChecks: [{ ok: false, name: 'runtime-taint', detail, fix: hint, warn: false }],
      };
    }

    // 3. 预警状态：熔断器处于 HALF_OPEN 试探观察期 或 出网策略配置异常
    if (circuit.state === 'HALF_OPEN') {
      const detail = t('gate.runtimeCircuitHalfOpen', { count: circuit.halfOpenSuccesses || 0 })
        || `Runtime circuit breaker is in HALF_OPEN probation (${circuit.halfOpenSuccesses || 0} successes)`;
      return {
        status: 'warned',
        reason: detail,
        details: { circuit },
        doctorChecks: [{ ok: true, name: 'runtime-circuit', detail, warn: true }],
      };
    }

    if (!egress.ok) {
      const detail = t('gate.runtimeEgressWarning', { reason: egress.reason })
        || `Sandbox egress policy warning: ${egress.reason}`;
      return {
        status: 'warned',
        reason: detail,
        details: { egress },
        doctorChecks: [{ ok: true, name: 'runtime-egress', detail, warn: true }],
      };
    }

    // 4. 若无配置文件且无运行记录，提示跳过以允许基线通过
    if (!hasConfig && taintLedger.events.length === 0) {
      const detail = t('gate.runtimeNoConfig') || 'No runtime defense config found (using built-in zero-trust defaults)';
      return {
        status: 'skipped',
        reason: detail,
        doctorChecks: [],
      };
    }

    const detail = t('gate.runtimePass') || 'Runtime defense active, circuit CLOSED, egress allowlist enforced';
    return {
      status: 'passed',
      reason: detail,
      details: { circuit, egress, taintEvents: taintLedger.events.length },
      doctorChecks: [{ ok: true, name: 'runtime-defense', detail }],
    };
  },
};
