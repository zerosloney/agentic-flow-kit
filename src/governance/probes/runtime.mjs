import fs from 'node:fs';
import path from 'node:path';
import {
  RUNTIME_CONFIG_REL,
  readCircuitState,
  readTaintLedger,
  evaluateSandboxEgressPolicy,
  readRuntimeDefenseConfig,
} from '../runtime-defense.mjs';

export default {
  titleKey: 'gate.guardRuntimeTitle',
  defaultTitle: 'Runtime Defense & Dynamic Taint Tracking Guard',
  diffTouches: () => true, // 运行时动态防线与熔断状态始终参与评估
  diffSkipReason: () => '',
  evaluate(target, ctx = {}) {
    const { t = (k) => k } = ctx;
    // 在 git worktree 中执行门禁时，运行时状态（配置/熔断/污点台账）归属主工作区：
    // 调用方通过 runtimeRoot 指向主仓根，缺省仍使用当前目标目录。
    const rtTarget = ctx?.runtimeRoot || target;
    const configPath = path.join(rtTarget, RUNTIME_CONFIG_REL);
    const hasConfig = fs.existsSync(configPath);
    const config = readRuntimeDefenseConfig(rtTarget);
    const circuit = readCircuitState(rtTarget);
    const taintLedger = readTaintLedger(rtTarget);
    const egress = evaluateSandboxEgressPolicy(rtTarget);

    // 0. 致命失败：污点台账损坏时无法判定是否存在未决污染，fail-closed。
    if (taintLedger.corrupt) {
      const detail = t('gate.runtimeTaintCorrupt')
        || 'Taint ledger is corrupt and cannot be parsed (fail-closed)';
      const hint = t('gate.runtimeTaintClearHint') || 'Audit security incidents and run `flow-kit govern taint clear`';
      return {
        status: 'failed',
        reason: detail,
        hint,
        details: { taintLedger },
        doctorChecks: [{ ok: false, name: 'runtime-taint-ledger', detail, fix: hint, warn: false }],
      };
    }

    // 1. 致命失败：熔断器处于 OPEN 状态（状态文件损坏时始终 fail-closed；
    //    circuitBreaker.enabled=false 时与 core / pipeline-run 同款开关放行）
    if (circuit.invalid || (config.circuitBreaker?.enabled !== false && circuit.state === 'OPEN')) {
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

    // 2. 致命失败：存在未决的关键级污染注入事件（顶层 severity 或嵌套 findings 均需识别；
    //    autoQuarantineOnCriticalTaint=false 时与 core / pipeline-run 同款开关放行，台账损坏仍在上方无条件 fail-closed）
    const unresolvedCritical = taintLedger.events.filter((e) => {
      if (e.resolved) return false;
      if (String(e.severity || '').toLowerCase() === 'critical') return true;
      return Array.isArray(e.findings)
        && e.findings.some((f) => String(f?.severity || '').toLowerCase() === 'critical');
    });
    if (unresolvedCritical.length > 0 && config.taintTracking?.autoQuarantineOnCriticalTaint !== false) {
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
