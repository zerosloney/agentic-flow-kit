import fs from 'node:fs';
import path from 'node:path';
import { ARCH_CONFIG_REL, evaluateArchitecture } from '../../install/arch-guard.mjs';

/**
 * 判断架构分层配置或层内源文件是否变更
 *
 * 2026-11-29 回归修复：门禁增量范围只认「src/ 前缀 + 配置文件本身」——按 layers 声明的前缀
 * 匹配会让未声明目录（src/ci、src/tools 等）的改动整体绕过架构评估（fail-open）。
 */
function archTouches(target, changedFiles) {
  if (!Array.isArray(changedFiles)) return true;

  const archConfigPath = path.join(target, ARCH_CONFIG_REL);
  if (!fs.existsSync(archConfigPath)) return true; // 无配置：交给 evaluate 输出 skipped（与旧 gate 一致）
  try {
    JSON.parse(fs.readFileSync(archConfigPath, 'utf8'));
  } catch {
    return true; // 配置损坏时触发全量评估以输出 fail
  }
  return changedFiles.some((f) => f.startsWith('src/') || f.includes('architecture.json'));
}

export default {
  titleKey: 'gate.guardArchTitle',
  defaultTitle: 'Architecture Layering & Boundary Guard',
  diffTouches: (target, changedFiles) => archTouches(target, changedFiles),
  diffSkipReason: (count, t) => t('gate.diffArchNoChanges', { count })
    || `0 architecture layer files modified in diff scope (${count} files changed)`,
  evaluate(target, { t }) {
    const configFile = path.join(target, ARCH_CONFIG_REL);
    if (!fs.existsSync(configFile)) {
      return {
        status: 'skipped',
        reason: t('arch.noConfig') || 'No architecture layering config found (optional)',
        doctorChecks: [],
      };
    }

    try {
      const res = evaluateArchitecture(target);
      if (res.ok) {
        // 未解析导入不阻断，但必须在 doctor 可见（旧 checkArchHealth 的 warn 面）。
        const unresolved = res.unresolvedImports?.length || 0;
        if (unresolved > 0) {
          const detail = t('doctor.archUnresolved', {
            count: unresolved,
            targets: res.unresolvedImports
              .slice(0, 3)
              .map((u) => `${u.fromFile} -> ${u.specifier}`)
              .join(', '),
          });
          return {
            status: 'warned',
            // 旧 gate 对 ok:true + warn:true 的 arch 记 passed，strict 也不升级（advisory）。
            advisory: true,
            reason: detail,
            doctorChecks: [{ ok: true, name: 'architecture guard', detail, warn: true }],
          };
        }
        const detail = t('doctor.archOk', { files: res.totalFiles });
        return {
          status: 'passed',
          reason: detail,
          doctorChecks: [{ ok: true, name: 'architecture guard', detail }],
        };
      }

      const totalViolations = (res.cycles?.length || 0) + (res.boundaryViolations?.length || 0) + (res.privateViolations?.length || 0);
      const detail = t('doctor.archViolations', { count: totalViolations });
      const fix = t('doctor.archFixHint') || '';
      return {
        status: 'failed',
        reason: detail,
        hint: fix,
        details: {
          violations: totalViolations,
          cycles: res.cycles,
          layerViolations: res.boundaryViolations,
          privateViolations: res.privateViolations,
        },
        doctorChecks: [{
          ok: false,
          name: 'architecture guard',
          detail,
          fix,
          warn: false,
          violations: totalViolations,
          cycles: res.cycles,
          layerViolations: res.boundaryViolations,
          privateViolations: res.privateViolations,
        }],
      };
    } catch (err) {
      const detail = t('doctor.archError', { detail: err.message });
      return {
        status: 'failed',
        reason: detail,
        doctorChecks: [{ ok: false, name: 'architecture guard', detail, warn: true }],
      };
    }
  },
};
