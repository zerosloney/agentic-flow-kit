import fs from 'node:fs';
import path from 'node:path';
import { ARCH_CONFIG_REL, evaluateArchitecture } from '../install/arch-guard.mjs';
import { EVAL_LOG_REL, findSkillDatasets, DEFAULT_EVAL_MAX_AGE_DAYS } from '../skills/eval-harness.mjs';
import { MCP_GATEWAY_CONFIG_REL, MCP_AUDIT_LOG_REL, queryMcpAudit } from '../install/mcp-gateway.mjs';
import { SANDBOX_CONFIG_REL, detectContainerEngine, loadSandboxConfig } from '../install/sandbox.mjs';
import { resolvePublicKeyPath, readSignatureFile, verifySignature } from '../install/notary.mjs';
import { buildAttestation } from '../install/attest.mjs';
import { listHandoffFiles, verifyHandoffEnvelope } from '../install/handoff.mjs';
import { computeAiDoraMetrics, checkMetricsThresholds } from '../install/metrics.mjs';
import { checkPolicyDriftSync } from '../install/policy-diff.mjs';
import { evaluateSecrets, secretsTouches } from '../install/secrets-guard.mjs';
import {
  RUNTIME_CONFIG_REL,
  readRuntimeDefenseConfig,
  readCircuitState,
  readTaintLedger,
  evaluateSandboxEgressPolicy,
} from './runtime-defense.mjs';
import { ASBOM_REL, readAsbom } from './sbom.mjs';
import { auditWorkspaceSupplyChain } from './supply-chain.mjs';
import { AGENT_CONTRACTS_REL, AGENT_AUDIT_LOG_REL, auditWorkspaceAgentGateway } from './agent-gateway.mjs';

/**
 * 判断目标工作区是否具有 AI 相关资产或指令配置
 */
export function hasAiAssets(target) {
  if (fs.existsSync(path.join(target, ASBOM_REL))) return true;

  // 1. 技能库且存在子目录
  const skillsDir = path.join(target, '.agents', 'skills');
  if (fs.existsSync(skillsDir)) {
    try {
      const entries = fs.readdirSync(skillsDir, { withFileTypes: true });
      if (entries.some((e) => e.isDirectory())) return true;
    } catch {}
  }

  // 2. 提示词与指令文件
  const promptFiles = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', '.cursorrules', 'cursorrules'];
  for (const f of promptFiles) {
    if (fs.existsSync(path.join(target, f))) return true;
  }
  const promptDirs = ['.gemini', '.cursor', '.windsurf', '.clinerules'];
  for (const d of promptDirs) {
    const absD = path.join(target, d);
    if (fs.existsSync(absD)) {
      try {
        const stats = fs.statSync(absD);
        if (stats.isDirectory() && fs.readdirSync(absD).length > 0) return true;
      } catch {}
    }
  }

  return false;
}

/**
 * 校验指定文件列表是否触碰 AI 资产或供应链物料清单
 */
export function sbomTouches(files) {
  const list = Array.isArray(files) ? files : [];
  return list.some((f) =>
    f === 'AGENTS.md'
    || f === 'CLAUDE.md'
    || f === 'GEMINI.md'
    || f.startsWith('.gemini/')
    || f.startsWith('.cursor/')
    || f.startsWith('.windsurf/')
    || f.startsWith('.agents/skills/')
    || f.startsWith('.agents/config/')
    || f.startsWith('.agents/sbom/')
    || f.startsWith('.agents/mcp')
    || f.includes('a-sbom.json')
    || f.includes('trust-store.json'),
  );
}

/**
 * 校验指定文件列表是否触碰多智能体契约与边界网关配置或审计日志
 */
export function gatewayTouches(files) {
  const list = Array.isArray(files) ? files : [];
  return list.some((f) =>
    f.includes('agent-contracts.json')
    || f.includes('agent-gateway-audit.jsonl'),
  );
}

/**
 * 校验指定文件列表是否触碰公证签名与交接信封
 */
export function notaryTouches(files) {
  const list = Array.isArray(files) ? files : [];
  return list.some((f) =>
    f.startsWith('.agents/notary')
    || f.startsWith('.agents/keys/')
    || f.endsWith('.sig')
    || f.startsWith('.agents/handoffs/')
    || f.startsWith('.agents/attestation')
    || f.startsWith('.agents/sbom'),
  );
}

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

const PROBE_ORDER = ['arch', 'skills', 'mcp', 'sandbox', 'notary', 'policy', 'metrics', 'secrets', 'runtime', 'sbom', 'gateway'];

/**
 * 内部探针描述符表 (Declarative Descriptors)
 */
const PROBE_DEFS = {
  arch: {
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
  },

  skills: {
    titleKey: 'gate.guardSkillsTitle',
    defaultTitle: 'Skills Regression Eval Guard',
    diffTouches: (_target, changedFiles) => changedFiles.some(
      (f) => f.startsWith('.agents/skills/') || f.startsWith('.agents/evals/'),
    ),
    diffSkipReason: (count, t) => t('gate.diffSkillsNoChanges', { count })
      || `0 skill assets modified in diff scope (${count} files changed)`,
    evaluate(target, { t }) {
      const skillsDir = path.join(target, '.agents', 'skills');
      if (!fs.existsSync(skillsDir)) {
        return {
          status: 'skipped',
          reason: t('gate.guardSkillsNoSkills') || 'No custom skills installed',
          doctorChecks: [],
        };
      }

      let skillDirs = [];
      try {
        skillDirs = fs.readdirSync(skillsDir, { withFileTypes: true })
          .filter((e) => e.isDirectory())
          .map((e) => e.name);
      } catch {
        return {
          status: 'skipped',
          reason: t('gate.guardSkillsNoSkills') || 'No custom skills installed',
          doctorChecks: [],
        };
      }

      if (!skillDirs.length) {
        return {
          status: 'skipped',
          reason: t('gate.guardSkillsNoSkills') || 'No custom skills installed',
          doctorChecks: [],
        };
      }

      const logFile = path.join(target, EVAL_LOG_REL);
      let evalEntries = [];
      if (fs.existsSync(logFile)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(logFile, 'utf8'));
          if (Array.isArray(parsed?.entries)) {
            evalEntries = parsed.entries;
          }
        } catch {
          const detail = t('doctor.skillsEvalLogInvalid') || 'Invalid eval-log.json';
          return {
            status: 'failed',
            reason: detail,
            doctorChecks: [{ ok: false, name: 'skills eval', detail }],
          };
        }
      }

      const datasets = findSkillDatasets(target);
      if (!datasets.length) {
        if (evalEntries.length) {
          const detail = t('doctor.skillsEvalOk', { count: evalEntries.length });
          return {
            status: 'passed',
            reason: detail,
            details: { count: evalEntries.length },
            doctorChecks: [{ ok: true, name: 'skills eval', detail }],
          };
        }
        const detail = t('doctor.skillsEvalNoDatasets', { count: skillDirs.length });
        const fix = t('doctor.skillsEvalFixHint') || '';
        return {
          status: 'warned',
          // 旧 gate 该分支 ok:true + warn:true → 不算失败、strict 也不升级（advisory）。
          advisory: true,
          reason: detail,
          hint: fix,
          doctorChecks: [{ ok: true, name: 'skills eval', detail, warn: true, fix }],
        };
      }

      const problems = [];
      let hasFailing = false;
      const now = Date.now();
      const maxAgeMs = DEFAULT_EVAL_MAX_AGE_DAYS * 24 * 3600 * 1000;

      for (const ds of datasets) {
        const entries = evalEntries.filter((e) => e.skill === ds.skill);
        if (!entries.length) {
          problems.push(t('doctor.skillsEvalMissing', { skill: ds.skill }));
          continue;
        }
        const latest = entries.reduce((best, e) => (
          !best || Date.parse(e.ts) >= Date.parse(best.ts) ? e : best
        ), null);
        if (latest.outcome !== 'pass') {
          hasFailing = true;
          problems.push(t('doctor.skillsEvalFailed', {
            skill: ds.skill,
            passRate: `${(latest.passRate * 100).toFixed(0)}%`,
            threshold: `${(latest.threshold * 100).toFixed(0)}%`,
          }));
          continue;
        }
        const age = now - Date.parse(latest.ts);
        if (age > maxAgeMs) {
          problems.push(t('doctor.skillsEvalStale', { skill: ds.skill, days: Math.floor(age / (24 * 3600 * 1000)) }));
        }
      }

      if (problems.length) {
        const detail = problems.join('; ');
        const fix = t('doctor.skillsEvalFixHint') || '';
        const ok = !hasFailing;
        return {
          status: hasFailing ? 'failed' : 'warned',
          reason: detail,
          hint: fix,
          doctorChecks: [{ ok, name: 'skills eval', detail, fix, warn: !hasFailing }],
        };
      }

      const detail = t('doctor.skillsEvalOk', { count: datasets.length });
      return {
        status: 'passed',
        reason: detail,
        details: { count: datasets.length },
        doctorChecks: [{ ok: true, name: 'skills eval', detail }],
      };
    },
  },

  mcp: {
    titleKey: 'gate.guardMcpTitle',
    defaultTitle: 'MCP Gateway & RBAC Audit Guard',
    diffTouches: (_target, changedFiles) => changedFiles.some(
      (f) => f.startsWith('.agents/mcp') || f.includes('mcp.json') || f.includes('mcp-gateway.json'),
    ),
    diffSkipReason: (count, t) => t('gate.diffMcpNoChanges', { count })
      || `0 MCP configurations modified in diff scope (${count} files changed)`,
    evaluate(target, { t }) {
      const configFile = path.join(target, MCP_GATEWAY_CONFIG_REL);
      if (fs.existsSync(configFile)) {
        try {
          const cfg = JSON.parse(fs.readFileSync(configFile, 'utf8'));
          if (!cfg || typeof cfg !== 'object') {
            const detail = t('doctor.mcpConfigInvalid', { path: MCP_GATEWAY_CONFIG_REL }) || 'Invalid mcp-gateway.json';
            return {
              status: 'failed',
              reason: detail,
              doctorChecks: [{ ok: false, name: 'mcp-gateway config', detail }],
            };
          }
        } catch {
          const detail = t('doctor.mcpConfigInvalid', { path: MCP_GATEWAY_CONFIG_REL }) || 'Invalid mcp-gateway.json';
          return {
            status: 'failed',
            reason: detail,
            doctorChecks: [{ ok: false, name: 'mcp-gateway config', detail }],
          };
        }
      }

      const auditFile = path.join(target, MCP_AUDIT_LOG_REL);
      if (!fs.existsSync(auditFile)) {
        if (!fs.existsSync(configFile)) {
          return {
            status: 'skipped',
            reason: t('gate.guardMcpPass') || 'No MCP gateway config defined (optional)',
            doctorChecks: [],
          };
        }
        return {
          status: 'passed',
          reason: t('gate.guardMcpPass') || '0 unauthorized or blocked privilege escalations',
          doctorChecks: [],
        };
      }

      const { summary } = queryMcpAudit(target, { days: 1 });
      if (summary.deniedCalls > 5) {
        const detail = t('doctor.mcpAuditAnomalies', { denied: summary.deniedCalls, total: summary.totalCalls });
        const fix = t('doctor.mcpAuditHint') || '';
        return {
          status: 'warned',
          reason: detail,
          hint: fix,
          details: { deniedCalls: summary.deniedCalls, totalCalls: summary.totalCalls },
          doctorChecks: [{ ok: false, warn: true, name: 'mcp-audit anomalies', detail, fix }],
        };
      }

      const detail = t('doctor.mcpAuditOk', { total: summary.totalCalls, denied: summary.deniedCalls });
      return {
        status: 'passed',
        reason: detail,
        details: { deniedCalls: summary.deniedCalls, totalCalls: summary.totalCalls },
        doctorChecks: [{ ok: true, name: 'mcp-audit', detail }],
      };
    },
  },

  sandbox: {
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
  },

  notary: {
    titleKey: 'gate.guardNotaryTitle',
    defaultTitle: 'Cryptographic Notary & Proof Integrity',
    diffTouches: (_target, changedFiles) => notaryTouches(changedFiles),
    diffSkipReason: (count, t) => t('gate.diffNotaryNoChanges', { count })
      || `0 signed proofs or handoffs modified in diff scope (${count} files changed)`,
    evaluate(target, { notary = {}, t }) {
      let pubKeyPath = notary.pubkey ? path.resolve(notary.pubkey) : null;
      if (!pubKeyPath && notary.key) {
        const candidatePub = String(notary.key).endsWith('.pub.pem')
          ? path.resolve(notary.key)
          : path.resolve(notary.key).replace(/\.pem$/, '.pub.pem');
        if (fs.existsSync(candidatePub)) pubKeyPath = candidatePub;
      }
      if (!pubKeyPath) pubKeyPath = resolvePublicKeyPath(target);
      const pubKey = pubKeyPath && fs.existsSync(pubKeyPath) ? fs.readFileSync(pubKeyPath, 'utf8') : null;

      const attestationSigPath = path.join(target, '.agents', 'attestation.sig');
      const attestationPath = path.join(target, '.agents', 'attestation.json');
      const sbomSigPath = path.join(target, '.agents', 'sbom.sig');
      const sbomPath = notary.sbom ? path.resolve(notary.sbom) : path.join(target, '.agents', 'sbom.json');
      const handoffsDir = path.join(target, '.agents', 'handoffs');

      let checkedCount = 0;
      const violations = [];
      const doctorChecks = [];

      const handoffStats = {
        total: 0,
        pending: 0,
        accepted: 0,
        completed: 0,
        rejected: 0,
        tampered: 0,
        warned: 0,
        warnings: [],
        clean: true,
        files: [],
      };

      // 1. Attestation signature
      if (fs.existsSync(attestationSigPath)) {
        checkedCount += 1;
        if (!pubKey) {
          violations.push(t('gate.notaryMissingKey', { file: 'attestation.sig' }) || 'Missing notary public key for attestation.sig');
          doctorChecks.push({ ok: false, name: 'signature attestation', detail: t('doctor.sigMissingKey') });
        } else if (!fs.existsSync(attestationPath)) {
          if (!notary.rebuildPayload) {
            violations.push(t('gate.notaryMissingPayload', { file: 'attestation.json' }) || 'Missing attestation.json payload');
            doctorChecks.push({ ok: false, name: 'signature attestation', detail: t('gate.notaryMissingPayload', { file: 'attestation.json' }) || 'Missing attestation.json payload' });
          } else {
            // doctor 自愈（旧 doctor 行为）：载荷缺失时按当前目标重建再验签；gate 不传该选项，缺载荷仍为违规。
            try {
              const sigObj = readSignatureFile(attestationSigPath);
              const payload = buildAttestation(target);
              const verifyRes = verifySignature({ payload, signatureObject: sigObj, publicKeyPem: pubKey });
              if (verifyRes.ok) {
                doctorChecks.push({ ok: true, name: 'signature attestation', detail: t('doctor.sigAttestationOk', { fp: verifyRes.fingerprint }) });
              } else {
                violations.push(t('gate.notaryTampered', { file: 'attestation.json', error: verifyRes.detail || verifyRes.error }));
                doctorChecks.push({ ok: false, name: 'signature attestation', detail: t('doctor.sigAttestationFailed', { detail: verifyRes.detail || verifyRes.error }) });
              }
            } catch (err) {
              violations.push(t('gate.notaryTampered', { file: 'attestation.json', error: err.message }));
              doctorChecks.push({ ok: false, name: 'signature attestation', detail: t('doctor.sigAttestationFailed', { detail: err.message }) });
            }
          }
        } else {
          try {
            const sigObj = readSignatureFile(attestationSigPath);
            const payload = JSON.parse(fs.readFileSync(attestationPath, 'utf8'));
            const verifyRes = verifySignature({ payload, signatureObject: sigObj, publicKeyPem: pubKey });
            if (verifyRes.ok) {
              doctorChecks.push({ ok: true, name: 'signature attestation', detail: t('doctor.sigAttestationOk', { fp: verifyRes.fingerprint }) });
            } else {
              violations.push(t('gate.notaryTampered', { file: 'attestation.json', error: verifyRes.detail || verifyRes.error }));
              doctorChecks.push({ ok: false, name: 'signature attestation', detail: t('doctor.sigAttestationFailed', { detail: verifyRes.detail || verifyRes.error }) });
            }
          } catch (err) {
            violations.push(t('gate.notaryTampered', { file: 'attestation.json', error: err.message }));
            doctorChecks.push({ ok: false, name: 'signature attestation', detail: t('doctor.sigAttestationFailed', { detail: err.message }) });
          }
        }
      }

      // 2. SBOM signature
      if (fs.existsSync(sbomSigPath)) {
        checkedCount += 1;
        if (!pubKey) {
          violations.push(t('gate.notaryMissingKey', { file: 'sbom.sig' }) || 'Missing notary public key for sbom.sig');
          doctorChecks.push({ ok: false, name: 'signature sbom', detail: t('doctor.sigMissingKey') });
        } else if (!fs.existsSync(sbomPath)) {
          violations.push(t('gate.notaryMissingPayload', { file: 'sbom.json' }) || 'Missing sbom.json payload');
          doctorChecks.push({ ok: false, name: 'signature sbom', detail: t('doctor.sigMissingSbom') });
        } else {
          try {
            const sigObj = readSignatureFile(sbomSigPath);
            const payload = JSON.parse(fs.readFileSync(sbomPath, 'utf8'));
            const verifyRes = verifySignature({ payload, signatureObject: sigObj, publicKeyPem: pubKey });
            if (verifyRes.ok) {
              doctorChecks.push({ ok: true, name: 'signature sbom', detail: t('doctor.sigSbomOk', { fp: verifyRes.fingerprint }) });
            } else {
              violations.push(t('gate.notaryTampered', { file: 'sbom.json', error: verifyRes.detail || verifyRes.error }));
              doctorChecks.push({ ok: false, name: 'signature sbom', detail: t('doctor.sigSbomFailed', { detail: verifyRes.detail || verifyRes.error }) });
            }
          } catch (err) {
            violations.push(t('gate.notaryTampered', { file: 'sbom.json', error: err.message }));
            doctorChecks.push({ ok: false, name: 'signature sbom', detail: t('doctor.sigSbomFailed', { detail: err.message }) });
          }
        }
      }

      // 3. Multi-agent Handoff Envelopes
      if (fs.existsSync(handoffsDir)) {
        const handoffs = listHandoffFiles(target, { includeInvalid: true });
        handoffStats.total = handoffs.length;
        for (const hItem of handoffs) {
          checkedCount += 1;
          handoffStats.files.push(hItem);

          if (!hItem.envelope) {
            handoffStats.tampered += 1;
            const problems = hItem.invalidReason || 'Invalid handoff file';
            violations.push(t('gate.handoffTampered', { id: hItem.name, error: problems }));
            doctorChecks.push({
              ok: false,
              name: `handoff ${hItem.name}`,
              detail: t('doctor.handoffDrift', { id: hItem.name, problems }),
            });
            continue;
          }

          const st = hItem.envelope.status;
          if (st === 'pending') handoffStats.pending += 1;
          else if (st === 'accepted') handoffStats.accepted += 1;
          else if (st === 'completed') handoffStats.completed += 1;
          else if (st === 'rejected') handoffStats.rejected += 1;

          const verifyRes = verifyHandoffEnvelope({
            target,
            envelope: hItem.envelope,
            publicKeyPem: pubKey,
          });

          if (verifyRes.ok) {
            if (verifyRes.warnings?.length) {
              handoffStats.warned += 1;
              for (const w of verifyRes.warnings) {
                if (handoffStats.warnings.length < 5) handoffStats.warnings.push(w);
              }
            }
            doctorChecks.push({
              ok: true,
              name: `handoff ${hItem.envelope.id}`,
              detail: t('doctor.handoffOk', {
                id: hItem.envelope.id,
                from: hItem.envelope.fromRole,
                to: hItem.envelope.toRole,
              }),
            });
          } else {
            handoffStats.tampered += 1;
            const problems = (verifyRes.problems || []).join('; ') || 'tampered';
            violations.push(t('gate.handoffTampered', {
              id: hItem.envelope?.id || hItem.file,
              error: problems,
            }));
            doctorChecks.push({
              ok: false,
              name: `handoff ${hItem.envelope?.id || hItem.name}`,
              detail: t('doctor.handoffDrift', { id: hItem.envelope?.id || hItem.name, problems }),
            });
          }
        }
        handoffStats.clean = handoffStats.tampered === 0;
      }

      if (checkedCount === 0) {
        return {
          status: 'skipped',
          reason: t('gate.notaryNoSignatures') || 'No signed attestations or handoffs found in project',
          doctorChecks: [],
          handoffStats,
        };
      }

      if (violations.length > 0) {
        return {
          status: 'failed',
          reason: violations.join('; '),
          hint: t('gate.notaryFixHint') || 'Run flow-kit sign or re-verify compromised signatures',
          details: { violations, count: checkedCount },
          doctorChecks,
          handoffStats,
        };
      }

      return {
        status: 'passed',
        reason: t('gate.notaryOk', { count: checkedCount }) || `All ${checkedCount} signed proofs verified intact`,
        details: { count: checkedCount },
        doctorChecks,
        handoffStats,
      };
    },
  },

  policy: {
    titleKey: 'gate.guardPolicyTitle',
    defaultTitle: 'Central Enterprise Policy Alignment',
    diffTouches: (_target, changedFiles) => changedFiles.some((f) => f.includes('policy.json')),
    diffSkipReason: (count, t) => t('gate.diffPolicyNoChanges', { count })
      || `0 policy definitions modified in diff scope (${count} files changed)`,
    evaluate(target, { policy: policyOpt = {}, t }) {
      const canonicalPolicy = path.join(target, '.agents', 'config', 'policy.json');
      const legacyPolicy = path.join(target, '.agents', 'policy.json');
      const policyFile = fs.existsSync(canonicalPolicy)
        ? canonicalPolicy
        : (fs.existsSync(legacyPolicy) ? legacyPolicy : null);

      if (!policyFile) {
        return {
          status: 'skipped',
          reason: t('gate.policyNoConfig') || 'No .agents/config/policy.json defined',
          doctorChecks: [],
        };
      }

      let policy;
      try {
        policy = JSON.parse(fs.readFileSync(policyFile, 'utf8'));
        if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
          throw new Error('Invalid policy shape');
        }
      } catch {
        const detail = t('gate.policyInvalid') || 'Invalid policy.json format';
        return {
          status: 'failed',
          reason: detail,
          doctorChecks: [{ ok: false, name: 'policy', detail }],
        };
      }

      const doctorChecks = [];

      // 检查远程基线对账
      if (policy.remote?.url && (policyOpt.remote || policyOpt.sync !== false)) {
        const check = checkPolicyDriftSync(target, policy, null, t);
        if (!check.ok) {
          const detail = t('doctor.policyRemoteError', { error: check.error });
          doctorChecks.push({ ok: true, name: 'policy-remote unreachable', detail, warn: true });
          return { status: 'warned', reason: detail, doctorChecks };
        }
        if (!check.synced) {
          const detail = t('doctor.policyRemoteDrift', { count: check.changes.length, url: policy.remote.url });
          const hint = t('doctor.policyRemoteHint') || '';
          doctorChecks.push({ ok: true, name: 'policy-remote drift', detail, fix: hint, warn: true });
          return { status: 'warned', reason: detail, hint, doctorChecks };
        }
        const detail = t('doctor.policyRemoteOk', { url: policy.remote.url, ref: check.ref });
        doctorChecks.push({ ok: true, name: 'policy-remote', detail });
      }

      if (policy.remotePolicyServer && !policy.lastSyncedAt) {
        const detail = t('gate.policyUnsynced') || 'Central policy server configured but not synced yet';
        const hint = t('gate.policySyncHint') || 'Run flow-kit policy pull to synchronize with central baseline';
        return {
          status: 'warned',
          reason: detail,
          hint,
          doctorChecks,
        };
      }

      const version = String(policy.version ?? '1.0');
      return {
        status: 'passed',
        reason: t('gate.policyPass', { version }) || `Policy configuration valid (version: ${version})`,
        details: { version: policy.version },
        doctorChecks,
      };
    },
  },

  metrics: {
    titleKey: 'gate.guardMetricsTitle',
    defaultTitle: 'AI-DORA Quality Baseline Guard',
    diffTouches: () => true, // 效能遥测始终参与评估
    diffSkipReason: () => '',
    evaluate(target, { thresholds = {}, t }) {
      try {
        const metrics = computeAiDoraMetrics(target, { days: 30 });
        const { violations } = checkMetricsThresholds(metrics, thresholds);
        const doraTier = metrics.doraTier ?? metrics.dora?.tier;

        if (violations.length > 0) {
          return {
            status: 'failed',
            reason: violations.join('; '),
            details: { tier: doraTier, violations },
            doctorChecks: [],
          };
        }

        const tierDesc = doraTier ? `AI-DORA tier: ${doraTier}` : 'No recent failures';
        return {
          status: 'passed',
          reason: t('gate.metricsPass', { tier: doraTier || 'N/A' }) || `${tierDesc}, all metrics within baseline`,
          details: { tier: doraTier },
          doctorChecks: [],
        };
      } catch (err) {
        return {
          status: 'failed',
          reason: err.message,
          doctorChecks: [],
        };
      }
    },
  },

  secrets: {
    titleKey: 'gate.guardSecretsTitle',
    defaultTitle: 'Hardcoded Secrets & Credential Leak Guard',
    diffTouches: (_target, changedFiles) => secretsTouches(changedFiles),
    diffSkipReason: (count, t) => t('gate.diffSecretsNoChanges', { count })
      || `0 secret-bearing text files modified in diff scope (${count} files changed)`,
    evaluate(target, { secrets: secretsOpt, changedFiles, diffScoping, t }) {
      return evaluateSecrets(target, {
        changedFiles,
        diffScoping,
        // 未显式传入内联配置时不 shadow 项目配置文件：管理员 enabled:false 必须真的停扫
        config: secretsOpt,
        t,
      });
    },
  },

  runtime: {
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
  },

  sbom: {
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
  },

  gateway: {
    titleKey: 'gate.guardGatewayTitle',
    defaultTitle: 'Multi-Agent Drift & Boundary Gateway Guard',
    diffTouches: (_target, changedFiles) => gatewayTouches(changedFiles),
    diffSkipReason: (count, t) => t('gate.diffGatewayNoChanges', { count })
      || `0 agent contract or gateway audit files modified in diff scope (${count} files changed)`,
    evaluate(target, { t }) {
      const hasContracts = fs.existsSync(path.join(target, AGENT_CONTRACTS_REL));
      const hasAudit = fs.existsSync(path.join(target, AGENT_AUDIT_LOG_REL));
      const hasPipelines = fs.existsSync(path.join(target, '.agents', 'pipelines'));
      if (!hasAiAssets(target) && !hasContracts && !hasAudit && !hasPipelines) {
        return {
          status: 'skipped',
          reason: t('gate.gatewayNoBaseline') || 'No AI artifacts or multi-agent topology found',
          doctorChecks: [],
        };
      }

      const audit = auditWorkspaceAgentGateway(target);
      if (!audit.configured) {
        const detail = t('gate.gatewayMissing') || 'Missing multi-agent boundary contracts (.agents/config/agent-contracts.json)';
        const hint = t('gate.gatewayMissingHint') || 'Run `flow-kit govern fix --gap gap-agent-contracts` or `flow-kit govern gateway init`';
        return {
          status: 'failed',
          reason: detail,
          hint,
          details: { audit },
          doctorChecks: [{ ok: false, name: 'agent-gateway', detail, fix: hint, warn: false }],
        };
      }

      if (!audit.valid) {
        const detail = t('gate.gatewayInvalid', { issues: audit.issues.join('; ') })
          || `Invalid agent contracts config: ${audit.issues.join('; ')}`;
        const hint = t('gate.gatewayInvalidHint') || 'Repair .agents/config/agent-contracts.json or run `flow-kit govern gateway init --force`';
        return {
          status: 'failed',
          reason: detail,
          hint,
          details: { audit },
          doctorChecks: [{ ok: false, name: 'agent-gateway', detail, fix: hint, warn: false }],
        };
      }

      if (audit.violations && audit.violations.length > 0) {
        const latest = audit.violations[0];
        const detail = t('gate.gatewayBreachDetected', { role: latest.role, path: latest.filePath })
          || `Agent role overreach breach detected: role [${latest.role}] attempted to write [${latest.filePath}]`;
        const hint = t('gate.gatewayBreachHint') || 'Audit violations via `flow-kit govern gateway audit` and adjust boundary permissions';
        return {
          status: 'failed',
          reason: detail,
          hint,
          details: { audit },
          doctorChecks: [{ ok: false, name: 'agent-gateway', detail, fix: hint, warn: false }],
        };
      }

      const roleCount = Object.keys(audit.contracts?.roles || {}).length;
      const detail = t('gate.gatewayVerified', { count: roleCount })
        || `Multi-agent gateway active: ${roleCount} role contract(s) enforced`;
      return {
        status: 'passed',
        reason: detail,
        details: { audit, roleCount },
        doctorChecks: [{ ok: true, name: 'agent-gateway', detail }],
      };
    },
  },
};

/**
 * 运行治理探针深模块 (Governance Probe Core Runner)
 */
export function runGovernanceProbes({
  target = process.cwd(),
  probes = null,
  rules = null,
  diffScoping = null,
  changedFiles = null,
  thresholds = {},
  notary = {},
  policy = {},
  secrets,
  t = (k) => k,
} = {}) {
  const absTarget = path.resolve(target);

  // 严格校验数值型阈值
  for (const [key, val] of Object.entries(thresholds || {})) {
    if (val !== undefined && val !== null && (typeof val !== 'number' || !Number.isFinite(val))) {
      const err = new Error(`Invalid numeric threshold for ${key}: ${val}`);
      err.code = 'BAD_GATE_USAGE';
      throw err;
    }
  }

  const rawProbes = probes ?? rules;
  let selectedSet = null;
  if (rawProbes != null) {
    const normalized = (Array.isArray(rawProbes) ? rawProbes : [rawProbes])
      .map((r) => String(r).trim().toLowerCase())
      .filter(Boolean);
    if (!normalized.length) {
      const err = new Error('`probes` or `rules` must contain at least one non-empty probe name');
      err.code = 'BAD_GATE_USAGE';
      throw err;
    }
    selectedSet = new Set(normalized);
  }
  const activeProbeIds = PROBE_ORDER.filter((id) => !selectedSet || selectedSet.has(id));

  const startMs = Date.now();
  const results = [];
  const byId = {};
  let collectedHandoffs = null;

  for (const id of activeProbeIds) {
    const def = PROBE_DEFS[id];
    if (!def) continue;

    const probeStart = Date.now();
    let res;

    // 旧 runGateChecks 每个 guard 各自 try/catch：单探针内部 fs 异常只降级该守卫，不击穿调用方。
    try {
      const touches = !changedFiles || def.diffTouches(absTarget, changedFiles);
      if (changedFiles && !touches) {
        res = {
          status: 'passed',
          reason: def.diffSkipReason(changedFiles.length, t),
          doctorChecks: [],
        };
      } else {
        res = def.evaluate(absTarget, { thresholds, notary, policy, secrets, changedFiles, diffScoping, t });
      }
    } catch (err) {
      res = {
        status: 'failed',
        reason: err.message,
        doctorChecks: [{ ok: false, name: id, detail: err.message, warn: false }],
      };
    }

    if (res.handoffStats) {
      collectedHandoffs = res.handoffStats;
    }

    const durationMs = Date.now() - probeStart;
    const probeResult = {
      id,
      name: id,
      title: t(def.titleKey) || def.defaultTitle,
      status: res.status,
      advisory: Boolean(res.advisory),
      reason: res.reason,
      hint: res.hint,
      details: res.details,
      durationMs,
      doctorChecks: res.doctorChecks || [],
    };

    results.push(probeResult);
    byId[id] = probeResult;
  }

  const passedCount = results.filter((p) => p.status === 'passed').length;
  const failedCount = results.filter((p) => p.status === 'failed').length;
  const warnedCount = results.filter((p) => p.status === 'warned').length;
  const skippedCount = results.filter((p) => p.status === 'skipped').length;

  return {
    target: absTarget,
    durationMs: Date.now() - startMs,
    summary: {
      total: results.length,
      passed: passedCount,
      failed: failedCount,
      warned: warnedCount,
      skipped: skippedCount,
    },
    byId,
    probes: results,
    checks: results.flatMap((p) => p.doctorChecks),
    handoffs: collectedHandoffs || {
      total: 0,
      pending: 0,
      accepted: 0,
      completed: 0,
      rejected: 0,
      tampered: 0,
      warned: 0,
      warnings: [],
      clean: true,
      files: [],
    },
  };
}

/**
 * 解析门禁守卫差距与自愈指引 (Guard-to-Gap Remediation Resolver)
 */
export function resolveGuardRemediation(guard, { t = (k) => k } = {}) {
  const name = guard.name || guard.id;
  const reason = String(guard.reason || '');

  switch (name) {
    case 'arch': {
      if (/violation|违规|循环/.test(reason)) {
        return {
          gapId: 'gap-arch-violation',
          fixable: false,
          command: null,
          instruction: t('gate.remedyArchViolation') || 'Resolve cross-boundary layer violations and circular imports in source code',
        };
      }
      if (/no\s+config|missing.*config|未声明.*配置/i.test(reason)) {
        return {
          gapId: 'gap-arch-config',
          fixable: true,
          command: 'npx agentic-flow-kit govern fix --gap gap-arch-config',
          instruction: t('gate.remedyArchConfig') || 'Initialize layered architecture configuration (.agents/config/architecture.json)',
        };
      }
      // 既有配置损坏/解析失败/内部错误：fixer 对已存在文件只会 skip exists，如实标为人工修复
      return {
        gapId: 'gap-arch-config',
        fixable: false,
        command: null,
        instruction: t('gate.remedyArchConfigInvalid') || `The existing architecture config failed to parse; repair or delete ${ARCH_CONFIG_REL} manually and rerun (or overwrite with --force)`,
      };
    }
    case 'secrets': {
      return {
        gapId: 'gap-secrets-leak',
        fixable: false,
        command: null,
        instruction: t('gate.remedySecretsLeak') || 'Remove hardcoded credentials from source code or append // secrets-lite:allow inline comment',
      };
    }
    case 'notary': {
      if (
        /missing.*key|未配置.*公钥|缺少.*公钥|notaryMissingKey/i.test(reason)
        || (!/tampered|drift|篡改|损坏/i.test(reason) && /missing|缺失|缺少/i.test(reason))
      ) {
        return {
          gapId: 'gap-notary-sign',
          fixable: true,
          command: 'npx agentic-flow-kit govern fix --gap gap-notary-sign',
          instruction: t('gate.remedyNotaryKey') || 'Generate Ed25519 notary keypair (.agents/notary/)',
        };
      }
      return {
        gapId: 'gap-notary-tampered',
        fixable: false,
        command: null,
        instruction: t('gate.remedyNotaryTampered') || 'Verify payload integrity and re-sign artifacts with a valid notary key',
      };
    }
    case 'mcp': {
      if (/invalid|syntax error|parse|语法错误|非法|解析失败|损坏/i.test(reason)) {
        // 既有配置损坏：自动“创建”只会被 fixer 以 exists 跳过，如实标为人工修复（--force 覆盖仍可用）
        return {
          gapId: 'gap-mcp-config',
          fixable: false,
          command: null,
          instruction: t('gate.remedyMcpConfigInvalid') || `The existing MCP gateway config failed to parse; repair or delete ${MCP_GATEWAY_CONFIG_REL} manually and rerun (or overwrite with --force)`,
        };
      }
      if (/no\s+config|missing|未配置/i.test(reason) || (!/denied|anomal|越权/i.test(reason) && /config/i.test(reason))) {
        return {
          gapId: 'gap-mcp-config',
          fixable: true,
          command: 'npx agentic-flow-kit govern fix --gap gap-mcp-config',
          instruction: t('gate.remedyMcpConfig') || `Create MCP tool gateway policy configuration (${MCP_GATEWAY_CONFIG_REL})`,
        };
      }
      return {
        gapId: 'gap-mcp-audit',
        fixable: false,
        command: null,
        instruction: t('gate.remedyMcpAudit') || `Audit MCP gateway audit log (${MCP_AUDIT_LOG_REL}) for unauthorized privilege escalation`,
      };
    }
    case 'sandbox': {
      if (/invalid|parse|解析失败|语法错误|损坏|integrity|完整性/i.test(reason)) {
        // 既有配置损坏或完整性漂移：fixer 不会覆盖已存在文件，如实标为人工修复（--force 覆盖仍可用）
        return {
          gapId: 'gap-sandbox-config',
          fixable: false,
          command: null,
          instruction: t('gate.remedySandboxConfigInvalid') || `The existing sandbox config is invalid or drifted; restore ${SANDBOX_CONFIG_REL} manually and rerun (or overwrite with --force)`,
        };
      }
      if (/no\s+sandbox|missing|未配置/i.test(reason) || (!/runtime|crash|fail/i.test(reason) && /config/i.test(reason))) {
        return {
          gapId: 'gap-sandbox-config',
          fixable: true,
          command: 'npx agentic-flow-kit govern fix --gap gap-sandbox-config',
          instruction: t('gate.remedySandboxConfig') || `Initialize container sandbox configuration (${SANDBOX_CONFIG_REL})`,
        };
      }
      return {
        gapId: 'gap-sandbox-error',
        fixable: false,
        command: null,
        instruction: t('gate.remedySandboxError') || 'Verify local container runtime or configure sandbox fallback',
      };
    }
    case 'skills': {
      if (/no\s+dataset|missing.*dataset|未发现.*数据集/i.test(reason) || (!/fail|stale|未达标/i.test(reason) && /dataset/i.test(reason))) {
        return {
          gapId: 'gap-skills-eval',
          fixable: true,
          command: 'npx agentic-flow-kit govern fix --gap gap-skills-eval',
          instruction: t('gate.remedySkillsDataset') || 'Initialize skills evaluation baseline datasets (.agents/evals/skills/)',
        };
      }
      return {
        gapId: 'gap-skills-regression',
        fixable: false,
        command: null,
        instruction: t('gate.remedySkillsRegression') || 'Fix failing skill test cases or re-evaluate skill datasets',
      };
    }
    case 'policy': {
      if (/invalid|格式错误|解析失败|损坏/i.test(reason)) {
        // 既有策略文件损坏：自动“初始化基线”只会被 fixer 以 exists 跳过，如实标为人工修复
        return {
          gapId: 'gap-policy-config',
          fixable: false,
          command: null,
          instruction: t('gate.remedyPolicyConfigInvalid') || 'The existing policy config is invalid; repair or delete .agents/config/policy.json manually and rerun (or overwrite with --force)',
        };
      }
      // 漂移 / 未同步：策略文件已存在，初始化基线不是有效自愈动作
      return {
        gapId: 'gap-policy-config',
        fixable: false,
        command: null,
        instruction: t('gate.policySyncHint') || 'Run flow-kit policy pull to synchronize with central baseline',
      };
    }
    case 'metrics': {
      return {
        gapId: 'gap-metrics-data',
        fixable: false,
        command: null,
        instruction: t('gate.remedyMetricsData') || 'Record delivery events via workflow commands or adjust declared DORA thresholds',
      };
    }
    case 'runtime': {
      if (/circuit.*open|熔断/i.test(reason)) {
        return {
          gapId: 'gap-circuit-break',
          fixable: true,
          command: 'npx agentic-flow-kit govern fix --gap gap-circuit-break',
          instruction: t('gate.remedyCircuitReset') || 'Inspect recent security events and reset the circuit breaker (flow-kit govern circuit reset)',
        };
      }
      if (/taint|critical|污染/i.test(reason)) {
        return {
          gapId: 'gap-taint-incident',
          fixable: false,
          command: null,
          instruction: t('gate.remedyTaintIncident') || 'Audit taint ledger (.agents/runtime/taint-ledger.json) and clear or resolve critical injection incidents',
        };
      }
      return {
        gapId: 'gap-runtime-config',
        fixable: true,
        command: 'npx agentic-flow-kit govern fix --gap gap-runtime-config',
        instruction: t('gate.remedyRuntimeConfig') || 'Initialize runtime defense and circuit breaker configuration (.agents/config/runtime-defense.json)',
      };
    }
    case 'sbom': {
      if (/poison|exfiltration|injection|投毒|违规|恶意/i.test(reason)) {
        return {
          gapId: 'gap-supply-chain-poison',
          fixable: false,
          command: null,
          instruction: t('gate.remedySupplyChainPoison') || 'Audit and remove untrusted or poisoned skills in .agents/skills/',
        };
      }
      if (/untrusted|signature|签名|未授权/i.test(reason)) {
        return {
          gapId: 'gap-untrusted-skill',
          fixable: false,
          command: null,
          instruction: t('gate.remedyUntrustedSkill') || 'Verify skill signatures or authorize signer public keys in .agents/config/trust-store.json',
        };
      }
      return {
        gapId: 'gap-sbom-drift',
        fixable: true,
        command: 'npx agentic-flow-kit govern fix --gap gap-sbom-drift',
        instruction: t('gate.remedySbomDrift') || 'Synchronize workspace A-SBOM specification (flow-kit govern sbom generate)',
      };
    }
    case 'gateway': {
      if (/breach|violation|越权|边界/i.test(reason)) {
        return {
          gapId: 'gap-agent-boundary-breach',
          fixable: false,
          command: null,
          instruction: t('gate.remedyGatewayBreach') || 'Audit agent boundary breach incidents in agent-gateway-audit.jsonl and adjust role permissions',
        };
      }
      if (/deadlock|oscillation|死锁|振荡/i.test(reason)) {
        return {
          gapId: 'gap-agent-oscillation',
          fixable: false,
          command: null,
          instruction: t('gate.remedyGatewayOscillation') || 'Intervene in agent ping-pong oscillation and escalate for manual arbitration',
        };
      }
      return {
        gapId: 'gap-agent-contracts',
        fixable: true,
        command: 'npx agentic-flow-kit govern fix --gap gap-agent-contracts',
        instruction: t('gate.remedyGatewayContracts') || 'Initialize multi-agent contract and boundary sandbox configuration (.agents/config/agent-contracts.json)',
      };
    }
    default:
      return {
        gapId: null,
        fixable: false,
        command: null,
        instruction: guard.hint || guard.reason || '',
      };
  }
}

/**
 * 将探针批次映射为门禁裁决结构 (Gate Verdict Projection)
 */
export function toGateVerdict(probeBatch, { strict = false, diffScoping = null, durationMs, t = (k) => k } = {}) {
  const guards = (probeBatch.probes || []).map((p) => {
    let status = p.status;
    // advisory 告警（旧 gate 的 ok:true + warn:true）strict 下不升级为失败。
    if (strict && status === 'warned' && !p.advisory) {
      status = 'failed';
    }
    const guardObj = {
      name: p.name || p.id,
      title: p.title,
      status,
      advisory: Boolean(p.advisory),
      reason: p.reason,
      hint: p.hint,
      details: p.details,
      durationMs: p.durationMs,
    };

    if (status === 'failed' || status === 'warned') {
      const rem = resolveGuardRemediation(guardObj, { t });
      guardObj.gapId = rem.gapId;
      guardObj.fixable = rem.fixable;
      guardObj.remedyCommand = rem.command;
      guardObj.remedyInstruction = rem.instruction;
    } else {
      guardObj.gapId = null;
      guardObj.fixable = false;
      guardObj.remedyCommand = null;
      guardObj.remedyInstruction = null;
    }

    return guardObj;
  });

  const passedCount = guards.filter((g) => g.status === 'passed').length;
  const failedCount = guards.filter((g) => g.status === 'failed').length;
  const warnedCount = guards.filter((g) => g.status === 'warned').length;
  const skippedCount = guards.filter((g) => g.status === 'skipped').length;

  const blockingWarned = guards.filter((g) => g.status === 'warned' && !g.advisory).length;
  const passed = failedCount === 0 && (!strict || blockingWarned === 0);
  const verdict = passed ? 'APPROVED' : 'REJECTED';

  // 聚合自愈指引
  const problemGuards = guards.filter((g) => g.status === 'failed' || (strict && g.status === 'warned' && !g.advisory));
  const fixableCount = problemGuards.filter((g) => g.fixable).length;
  const manualCount = problemGuards.filter((g) => !g.fixable).length;
  const autoFixCommand = fixableCount > 0 ? 'npx agentic-flow-kit gate --fix' : null;

  const remediation = {
    fixableCount,
    manualCount,
    autoFixCommand,
    actions: problemGuards.map((g) => ({
      guard: g.name,
      title: g.title,
      status: g.status,
      gapId: g.gapId,
      fixable: Boolean(g.fixable),
      command: g.remedyCommand,
      instruction: g.remedyInstruction,
    })),
  };

  return {
    verdict,
    passed,
    strict: Boolean(strict),
    target: probeBatch.target,
    diffScoping,
    createdAt: new Date().toISOString(),
    durationMs: durationMs ?? probeBatch.durationMs,
    guards,
    summary: {
      total: guards.length,
      passed: passedCount,
      failed: failedCount,
      warned: warnedCount,
      skipped: skippedCount,
    },
    remediation,
  };
}
