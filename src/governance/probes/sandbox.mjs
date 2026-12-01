import fs from 'node:fs';
import path from 'node:path';
import { SANDBOX_CONFIG_REL, detectContainerEngine, loadSandboxConfig } from '../../install/sandbox.mjs';

export default {
  titleKey: 'gate.guardSandboxTitle',
  defaultTitle: 'Container Sandbox Isolation Guard',
  diffTouches: (_target, changedFiles) => changedFiles.some(
    (f) => f.includes('sandbox.json') || f.includes('Dockerfile') || f.includes('devcontainer'),
  ),
  diffSkipReason: (count, t) => t('gate.diffSandboxNoChanges', { count })
    || `0 sandbox configurations modified in diff scope (${count} files changed)`,
  evaluate(target, { t }) {
    const configFile = path.join(target, SANDBOX_CONFIG_REL);
    if (!fs.existsSync(configFile)) {
      return {
        status: 'skipped',
        reason: t('sandbox.noConfig') || 'No sandbox config found (optional)',
        doctorChecks: [],
      };
    }

    let cfg;
    try {
      cfg = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      if (!cfg || typeof cfg !== 'object') {
        throw new Error('Not an object');
      }
    } catch {
      const detail = t('doctor.sandboxConfigInvalid') || 'Invalid sandbox.json configuration';
      return {
        status: 'failed',
        reason: detail,
        doctorChecks: [{ ok: false, name: 'sandbox isolation', detail }],
      };
    }

    // D30：代理可改写项目内配置；降级（self-disable / 降低命令类别）必须报告为失败。
    const { integrity } = loadSandboxConfig(target);
    if (!integrity.ok) {
      const detail = t('doctor.sandboxConfigIntegrity', {
        file: SANDBOX_CONFIG_REL,
        detail: integrity.violations.map((v) => v.detail).join('; '),
      });
      const fix = t('doctor.sandboxConfigIntegrityFix', { file: SANDBOX_CONFIG_REL });
      return {
        status: 'failed',
        reason: detail,
        hint: fix,
        doctorChecks: [{ ok: false, name: 'sandbox isolation', detail, fix }],
      };
    }

    const engine = detectContainerEngine(cfg.engine || 'auto');
    const mode = cfg.mode || 'auto';
    const network = cfg.network || 'bridge';

    if (mode === 'strict' || mode === 'always') {
      if (!engine.available) {
        const detail = t('doctor.sandboxEngineMissing', { mode }) || `Strict sandbox mode requires container engine (${mode})`;
        const fix = t('doctor.sandboxEngineFix') || '';
        return {
          status: 'failed',
          reason: detail,
          hint: fix,
          doctorChecks: [{ ok: false, name: 'sandbox isolation', detail, fix }],
        };
      }
      const detail = t('doctor.sandboxOk', {
        engine: `${engine.engine} (${engine.version || 'detected'})`,
        mode,
        network,
      });
      return {
        status: 'passed',
        reason: detail,
        doctorChecks: [{ ok: true, name: 'sandbox isolation', detail }],
      };
    }

    if (mode === 'auto') {
      if (!engine.available) {
        const detail = t('doctor.sandboxDegraded', { mode: 'auto' }) || 'No container engine found; degraded to local isolation';
        const fix = t('doctor.sandboxEngineFix') || '';
        return {
          status: 'warned',
          // auto 模式缺容器引擎只是降级：旧 gate 视为 ok:true + warn:true，strict 不升级（advisory）。
          advisory: true,
          reason: detail,
          hint: fix,
          doctorChecks: [{ ok: true, name: 'sandbox isolation', detail, warn: true, fix }],
        };
      }
      const detail = t('doctor.sandboxOk', {
        engine: `${engine.engine} (${engine.version || 'detected'})`,
        mode,
        network,
      });
      return {
        status: 'passed',
        reason: detail,
        doctorChecks: [{ ok: true, name: 'sandbox isolation', detail }],
      };
    }

    // 未知 mode fail-closed：schema 只允许 auto/strict/always/disabled，disabled 已由完整性检查拒绝。
    const detail = t('doctor.sandboxConfigInvalid') || 'Invalid sandbox.json configuration';
    return {
      status: 'failed',
      reason: detail,
      doctorChecks: [{ ok: false, name: 'sandbox isolation', detail }],
    };
  },
};
