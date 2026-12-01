import { readAsbom } from '../sbom.mjs';
import { auditWorkspaceSupplyChain } from '../supply-chain.mjs';
import { hasAiAssets, sbomTouches } from './touches.mjs';

export default {
  titleKey: 'gate.guardSbomTitle',
  defaultTitle: 'A-SBOM & Supply Chain Integrity Guard',
  diffTouches: (_target, changedFiles) => sbomTouches(changedFiles),
  diffSkipReason: (count, t) => t('gate.diffSbomNoChanges', { count })
    || `0 AI assets or supply chain manifests modified in diff scope (${count} files changed)`,
  evaluate(target, { t }) {
    // 干净基线环境（无 A-SBOM 且无任何 AI 指令或技能）安全跳过
    if (!hasAiAssets(target)) {
      return {
        status: 'skipped',
        reason: t('gate.sbomNoBaseline') || 'No AI artifacts or agents configuration found',
        doctorChecks: [],
      };
    }

    // 执行全工作区供应链防篡改与完整性核验
    const audit = auditWorkspaceSupplyChain(target);

    // 1. 致命违规：检测到技能提示词投毒/后门注入
    if (audit.poisonedSkills && audit.poisonedSkills.length > 0) {
      const names = audit.poisonedSkills.map((s) => s.skill || s.skillName).join(', ');
      const detail = t('gate.sbomSkillPoisoned', {
        count: audit.poisonedSkills.length,
        names,
      }) || `Detected ${audit.poisonedSkills.length} poisoned skill(s) (${names}) with high-risk instructions`;
      const hint = t('gate.sbomSkillPoisonedHint') || 'Audit malicious patterns in .agents/skills/ or remove untrusted skills';
      return {
        status: 'failed',
        reason: detail,
        hint,
        details: { audit },
        doctorChecks: [{ ok: false, name: 'skill-supply-chain', detail, fix: hint, warn: false }],
      };
    }

    // 2. 致命违规：存在未授权或未签名的技能
    if (audit.untrustedSigners && audit.untrustedSigners.length > 0) {
      const names = audit.untrustedSigners.map((s) => s.skill || s.skillName).join(', ');
      const detail = t('gate.sbomUntrustedSkills', {
        count: audit.untrustedSigners.length,
        names,
      }) || `${audit.untrustedSigners.length} skill(s) (${names}) not signed by allowed signers`;
      const hint = t('gate.sbomUntrustedHint') || 'Sign skills with trusted notary key or register signers in trust-store.json';
      return {
        status: 'failed',
        reason: detail,
        hint,
        details: { audit },
        doctorChecks: [{ ok: false, name: 'skill-supply-chain', detail, fix: hint, warn: false }],
      };
    }

    // 3. A-SBOM 完整性与漂移核验
    const integrity = audit.asbomIntegrity || audit.asbomAudit || {};
    if (integrity.missingAsbom) {
      const detail = t('gate.sbomMissing') || 'Missing AI Software Bill of Materials (a-sbom.json)';
      const hint = t('gate.sbomMissingHint') || 'Run `flow-kit govern sbom generate` or `flow-kit gate --fix`';
      return {
        status: 'failed',
        reason: detail,
        hint,
        details: { audit },
        doctorChecks: [{ ok: false, name: 'asbom-integrity', detail, fix: hint, warn: false }],
      };
    }

    if (!integrity.valid) {
      const drifts = integrity.drifts || [];
      const added = integrity.added || [];
      const missing = integrity.missing || [];
      const detail = t('gate.sbomDriftDetected', {
        drifts: drifts.length,
        added: added.length,
        missing: missing.length,
      }) || `A-SBOM drift detected: ${drifts.length} modified, ${added.length} added, ${missing.length} missing`;
      const hint = t('gate.sbomDriftHint') || 'Synchronize A-SBOM via `flow-kit govern sbom generate` or `flow-kit gate --fix`';
      return {
        status: 'failed',
        reason: detail,
        hint,
        details: { audit },
        doctorChecks: [{ ok: false, name: 'asbom-integrity', detail, fix: hint, warn: false }],
      };
    }

    const totalComponents = (readAsbom(target)?.components?.length) ?? 0;
    const detail = t('gate.sbomVerified', { count: totalComponents })
      || `A-SBOM verified intact (${totalComponents} components) and supply chain trust store satisfied`;
    return {
      status: 'passed',
      reason: detail,
      details: { audit },
      doctorChecks: [{ ok: true, name: 'asbom-supply-chain', detail }],
    };
  },
};
