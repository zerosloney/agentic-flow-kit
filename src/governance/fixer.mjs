import fs from 'node:fs';
import path from 'node:path';
import { ARCH_CONFIG_REL, initArchConfig } from '../install/arch-guard.mjs';
import { generateKeyPair } from '../install/notary.mjs';
import { SECRETS_CONFIG_REL } from '../install/secrets-guard.mjs';
import { MCP_GATEWAY_CONFIG_REL, DEFAULT_GATEWAY_POLICY } from '../install/mcp-gateway.mjs';
import { SANDBOX_CONFIG_REL, initSandboxConfig } from '../install/sandbox.mjs';
import { evaluateGovernancePosture } from './posture.mjs';
import {
  RUNTIME_CONFIG_REL,
  CIRCUIT_STATE_REL,
  DEFAULT_RUNTIME_DEFENSE_CONFIG,
  resetCircuit,
} from './runtime-defense.mjs';
import { ASBOM_REL, buildAsbom, writeAsbom, verifyAsbomIntegrity } from './sbom.mjs';
import { AGENT_CONTRACTS_REL, initDefaultAgentContracts } from './agent-gateway.mjs';

/**
 * 治理差距自愈处理器注册表 (Fixer Registry)
 */
export const GAP_FIXERS = {
  'gap-arch-config': {
    targetRel: ARCH_CONFIG_REL,
    description: 'Architecture layered guard configuration',
    tier: 'L2',
    fix(target, { dryRun, force, t }) {
      const file = path.join(target, ARCH_CONFIG_REL);
      const exists = fs.existsSync(file);
      if (exists && !force) {
        return { applied: false, reason: 'exists', file: ARCH_CONFIG_REL };
      }
      if (!dryRun) {
        initArchConfig(target, { preset: 'clean', force, t });
      }
      return {
        applied: true,
        action: exists ? 'updated' : 'created',
        file: ARCH_CONFIG_REL,
        description: 'Initialized system layered architecture specification',
      };
    },
  },

  'gap-notary-sign': {
    targetRel: '.agents/notary/public.pem',
    description: 'Ed25519 notary keypair and trust chain',
    tier: 'L2',
    fix(target, { dryRun, force }) {
      const notaryDir = path.join(target, '.agents', 'notary');
      const pubKeyFile = path.join(notaryDir, 'public.pem');
      const privKeyFile = path.join(notaryDir, 'private.pem');
      // 逐文件检查：任一钥文件已存在即不得静默重新生成（孤私钥覆盖会作废全部既有签名链）
      const pubExists = fs.existsSync(pubKeyFile);
      const privExists = fs.existsSync(privKeyFile);

      if (!force && (pubExists || privExists)) {
        return {
          applied: false,
          reason: 'exists',
          file: pubExists ? '.agents/notary/public.pem' : '.agents/notary/private.pem',
        };
      }

      if (!dryRun) {
        const { privateKey, publicKey } = generateKeyPair('ed25519');
        fs.mkdirSync(notaryDir, { recursive: true });
        fs.writeFileSync(privKeyFile, privateKey, { mode: 0o600 });
        fs.writeFileSync(pubKeyFile, publicKey, { mode: 0o644 });
      }

      return {
        applied: true,
        action: (pubExists || privExists) ? 'updated' : 'created',
        file: '.agents/notary/public.pem',
        description: 'Generated Ed25519 notary keypair (.agents/notary/)',
      };
    },
  },

  'gap-secrets-config': {
    targetRel: SECRETS_CONFIG_REL,
    description: 'Secrets guard exemptions and entropy baseline',
    tier: 'L2',
    fix(target, { dryRun, force }) {
      const file = path.join(target, SECRETS_CONFIG_REL);
      const exists = fs.existsSync(file);

      if (exists && !force) {
        return { applied: false, reason: 'exists', file: SECRETS_CONFIG_REL };
      }

      if (!dryRun) {
        const content = {
          version: 1,
          exemptions: {
            files: [
              '.env.example',
              'tests/fixtures/**',
              'locales/**',
            ],
          },
          entropyThreshold: 4.5,
        };
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(content, null, 2) + '\n', 'utf8');
      }

      return {
        applied: true,
        action: exists ? 'updated' : 'created',
        file: SECRETS_CONFIG_REL,
        description: 'Created secrets guard baseline configuration',
      };
    },
  },

  'gap-mcp-config': {
    targetRel: MCP_GATEWAY_CONFIG_REL,
    description: 'MCP tool gateway RBAC and rate limits',
    tier: 'L3',
    fix(target, { dryRun, force }) {
      const file = path.join(target, MCP_GATEWAY_CONFIG_REL);
      const exists = fs.existsSync(file);

      if (exists && !force) {
        return { applied: false, reason: 'exists', file: MCP_GATEWAY_CONFIG_REL };
      }

      if (!dryRun) {
        const content = {
          version: 1,
          policy: DEFAULT_GATEWAY_POLICY,
        };
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(content, null, 2) + '\n', 'utf8');
      }

      return {
        applied: true,
        action: exists ? 'updated' : 'created',
        file: MCP_GATEWAY_CONFIG_REL,
        description: 'Created MCP gateway policy configuration',
      };
    },
  },

  'gap-sandbox-config': {
    targetRel: SANDBOX_CONFIG_REL,
    description: 'Container sandbox confinement and environment sanitizer',
    tier: 'L3',
    fix(target, { dryRun, force }) {
      const file = path.join(target, SANDBOX_CONFIG_REL);
      const exists = fs.existsSync(file);

      if (exists && !force) {
        return { applied: false, reason: 'exists', file: SANDBOX_CONFIG_REL };
      }

      if (!dryRun) {
        initSandboxConfig(target, { mode: 'auto', force });
      }

      return {
        applied: true,
        action: exists ? 'updated' : 'created',
        file: SANDBOX_CONFIG_REL,
        description: 'Created container sandbox policy configuration',
      };
    },
  },

  'gap-skills-eval': {
    targetRel: '.agents/evals/skills/',
    description: 'Skills regression evaluation baseline dataset',
    tier: 'L3',
    fix(target, { dryRun, force }) {
      const skillsDir = path.join(target, '.agents', 'skills');
      const evalsDir = path.join(target, '.agents', 'evals', 'skills');
      const createdFiles = [];

      let skillNames = [];
      if (fs.existsSync(skillsDir)) {
        try {
          skillNames = fs.readdirSync(skillsDir, { withFileTypes: true })
            .filter((d) => d.isDirectory())
            .map((d) => d.name);
        } catch {
          // ignore
        }
      }

      // 如果未安装技能，建立通用的 baseline 评测集
      if (!skillNames.length) {
        skillNames = ['baseline'];
      }

      let anyCreated = false;
      for (const skill of skillNames) {
        const dsFile = path.join(evalsDir, `${skill}.json`);
        const exists = fs.existsSync(dsFile);
        if (exists && !force) continue;

        if (!dryRun) {
          const dsContent = {
            skill,
            version: 1,
            cases: [
              {
                id: `${skill}-smoke`,
                prompt: `Verify ${skill} capability constraints and boundary checks`,
                expectedOutcome: 'pass',
              },
            ],
          };
          fs.mkdirSync(evalsDir, { recursive: true });
          fs.writeFileSync(dsFile, JSON.stringify(dsContent, null, 2) + '\n', 'utf8');
        }
        createdFiles.push(`.agents/evals/skills/${skill}.json`);
        anyCreated = true;
      }

      if (!anyCreated) {
        return { applied: false, reason: 'exists', file: '.agents/evals/skills/' };
      }

      return {
        applied: true,
        action: 'created',
        file: createdFiles[0] || '.agents/evals/skills/',
        description: `Scaffolded skill evaluation datasets (${createdFiles.length} skills)`,
      };
    },
  },

  'gap-policy-config': {
    targetRel: '.agents/config/policy.json',
    description: 'Enterprise policy baseline and sync schedule',
    tier: 'L4',
    fix(target, { dryRun, force }) {
      const file = path.join(target, '.agents', 'config', 'policy.json');
      const exists = fs.existsSync(file);

      if (exists && !force) {
        return { applied: false, reason: 'exists', file: '.agents/config/policy.json' };
      }

      if (!dryRun) {
        const content = {
          version: 1,
          mode: 'local',
          enforce: false,
          syncIntervalDays: 7,
        };
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(content, null, 2) + '\n', 'utf8');
      }

      return {
        applied: true,
        action: exists ? 'updated' : 'created',
        file: '.agents/config/policy.json',
        description: 'Created enterprise governance policy baseline',
      };
    },
  },

  'gap-runtime-config': {
    targetRel: RUNTIME_CONFIG_REL,
    description: 'Runtime defense, taint tracking and circuit breaker configuration',
    tier: 'L3',
    fix(target, { dryRun, force }) {
      const file = path.join(target, RUNTIME_CONFIG_REL);
      const exists = fs.existsSync(file);

      if (exists && !force) {
        return { applied: false, reason: 'exists', file: RUNTIME_CONFIG_REL };
      }

      if (!dryRun) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(
          file,
          JSON.stringify(DEFAULT_RUNTIME_DEFENSE_CONFIG, null, 2) + '\n',
          'utf8',
        );
      }

      return {
        applied: true,
        action: exists ? 'updated' : 'created',
        file: RUNTIME_CONFIG_REL,
        description: 'Created runtime defense baseline configuration',
      };
    },
  },

  'gap-circuit-break': {
    targetRel: CIRCUIT_STATE_REL,
    description: 'Reset tripped circuit breaker to restore normal execution state',
    tier: 'L4',
    fix(target, { dryRun }) {
      if (!dryRun) {
        resetCircuit(target, { operator: 'govern-fixer', reason: 'Auto-remediated by governance gap fixer' });
      }

      return {
        applied: true,
        action: 'reset',
        file: CIRCUIT_STATE_REL,
        description: 'Reset tripped circuit breaker to CLOSED',
      };
    },
  },

  'gap-agent-contracts': {
    targetRel: AGENT_CONTRACTS_REL,
    description: 'Multi-agent drift & boundary gateway contracts configuration',
    tier: 'L3',
    fix(target, { dryRun, force }) {
      const file = path.join(target, AGENT_CONTRACTS_REL);
      const exists = fs.existsSync(file);
      if (exists && !force) {
        return { applied: false, reason: 'exists', file: AGENT_CONTRACTS_REL };
      }
      if (!dryRun) {
        initDefaultAgentContracts(target, { force });
      }
      return {
        applied: true,
        action: exists ? 'updated' : 'created',
        file: AGENT_CONTRACTS_REL,
        description: 'Initialized multi-agent boundary contracts configuration',
      };
    },
  },

  'gap-sbom-drift': {
    targetRel: ASBOM_REL,
    description: 'AI Software Bill of Materials (A-SBOM) synchronization',
    tier: 'L3',
    fix(target, { dryRun, force }) {
      const file = path.join(target, ASBOM_REL);
      const exists = fs.existsSync(file);
      if (exists && !force) {
        const integrity = verifyAsbomIntegrity(target);
        if (integrity.valid) {
          return { applied: false, reason: 'exists', file: ASBOM_REL };
        }
      }
      if (!dryRun) {
        const asbom = buildAsbom(target);
        writeAsbom(target, asbom);
      }
      return {
        applied: true,
        action: exists ? 'updated' : 'created',
        file: ASBOM_REL,
        description: 'Synchronized workspace A-SBOM specification',
      };
    },
  },
};

/**
 * 执行治理差距自动修复与成熟度跃迁
 */
export async function fixGovernanceGaps(target, {
  gapId = null,
  gapIds = null,
  dryRun = false,
  force = false,
  tier = null,
  t = (k) => k,
} = {}) {
  const absTarget = path.resolve(target || process.cwd());

  // 1. 评估修复前的初始态势
  const beforePosture = evaluateGovernancePosture(absTarget, { t });
  const beforeScore = beforePosture.compositeScore;
  const beforeTier = beforePosture.tier;

  // 2. 收集待修补的 Gap IDs
  let targetGapIds = new Set();

  if (gapIds || gapId) {
    // 显式指定（单个或列表）永不扩围：不补齐默认基线
    const requested = Array.isArray(gapIds) ? gapIds : [gapId];
    for (const id of requested) {
      if (!GAP_FIXERS[id]) {
        const err = new Error(`Unknown gap id: ${id}. Available: ${Object.keys(GAP_FIXERS).join(', ')}`);
        err.code = 'BAD_ARGS';
        throw err;
      }
      targetGapIds.add(id);
    }
  } else if (tier) {
    const tierNorm = String(tier).toUpperCase();
    const tierOrder = { L1: 1, L2: 2, L3: 3, L4: 4 };
    const targetLevel = tierOrder[tierNorm] || 3;

    for (const [id, def] of Object.entries(GAP_FIXERS)) {
      const itemLevel = tierOrder[def.tier] || 2;
      if (itemLevel <= targetLevel) {
        targetGapIds.add(id);
      }
    }
  } else {
    // 默认对当前检出的所有 fixable gaps 执行修复
    for (const g of beforePosture.gaps || []) {
      if (g.fixable !== false && GAP_FIXERS[g.id]) {
        targetGapIds.add(g.id);
      }
    }
    // 同时若为全新项目（L1/L2），默认补齐 L2 核心基线（arch, secrets, notary）——仅在默认模式生效，
    // 显式 --gap/--gapIds/--tier 选择永不扩围
    if (beforeTier.id === 'L1' || beforeTier.id === 'L2') {
      targetGapIds.add('gap-arch-config');
      targetGapIds.add('gap-notary-sign');
      targetGapIds.add('gap-secrets-config');
    }
  }

  // 3. 执行修补器动作
  const applied = [];
  const skipped = [];

  // 排序：保证 gap-sbom-drift 位于所有配置与代码修复项之后执行，确保物料清单完整收录本轮所有新增工件
  const sortedGapIds = Array.from(targetGapIds).sort((a, b) => {
    if (a === 'gap-sbom-drift') return 1;
    if (b === 'gap-sbom-drift') return -1;
    return 0;
  });

  for (const id of sortedGapIds) {
    const fixer = GAP_FIXERS[id];
    if (!fixer) continue;

    const res = fixer.fix(absTarget, { dryRun, force, t });
    if (res.applied) {
      applied.push({
        gapId: id,
        file: res.file,
        action: dryRun ? 'would_create' : res.action,
        assurance: 'configured',
        description: res.description || fixer.description,
      });
    } else {
      skipped.push({
        gapId: id,
        file: res.file,
        reason: res.reason,
        description: fixer.description,
      });
    }
  }

  // 4. 评估修复后的新态势（dryRun 模式下评估预估态势）
  let afterPosture;
  if (dryRun) {
    // dryRun 下不写盘，返回原态势作为对比
    afterPosture = beforePosture;
  } else {
    afterPosture = evaluateGovernancePosture(absTarget, { t });
  }

  return {
    target: absTarget,
    dryRun,
    force,
    complianceClaim: false,
    applied,
    skipped,
    transition: {
      // dry-run 不写盘、不做跃迁承诺：estimated:false 标记 before/after 并非实测
      estimated: !dryRun,
      before: {
        score: beforeScore,
        tier: beforeTier,
        assurance: beforePosture.assurance,
      },
      after: {
        score: afterPosture.compositeScore,
        tier: afterPosture.tier,
        assurance: afterPosture.assurance,
      },
      scoreDelta: afterPosture.compositeScore - beforeScore,
    },
    remainingGaps: afterPosture.gaps || [],
  };
}
