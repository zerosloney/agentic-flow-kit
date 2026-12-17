// A-SBOM (AI Software Bill of Materials) 核心引擎与物料清单管理
// 提供 AI 驱动软件全链路物料清单生成、完整性校验与 CycloneDX / SPDX 格式导出。
// 零外部依赖，使用 Node.js >= 22 原生模块。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { canonical, sha256 } from '../install/notary.mjs';
import { HOSTS } from '../hosts/registry.mjs';

export const ASBOM_SCHEMA = 'flow-kit-asbom/v1';
export const ASBOM_DIR_REL = path.join('.agents', 'sbom');
export const ASBOM_REL = path.join(ASBOM_DIR_REL, 'a-sbom.json');

// 由内容摘要派生稳定的 UUID 形状标识：同一份 SBOM 重复导出逐字节一致，签名与比对才有意义。
function digestUuid(seed) {
  const hex = String(seed || '')
    .toLowerCase()
    .replace(/^sha256:/, '')
    .replace(/[^0-9a-f]/g, '')
    .padEnd(32, '0')
    .slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function rootMemoryFiles() {
  const files = new Set(['AGENTS.md', 'CLAUDE.md', 'GEMINI.md']);
  for (const host of Object.values(HOSTS || {})) {
    if (host && typeof host.rootMemory === 'string' && host.rootMemory) files.add(host.rootMemory);
  }
  return files;
}

function normalizeNewlines(str) {
  return String(str || '').replace(/\r\n/g, '\n');
}

function sha256Text(content) {
  return `sha256:${sha256(Buffer.from(normalizeNewlines(content), 'utf8'))}`;
}

function sha256File(absPath) {
  try {
    const buf = fs.readFileSync(absPath);
    return `sha256:${sha256(buf)}`;
  } catch {
    return null;
  }
}

function getGitMetadata(target) {
  try {
    const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: target, encoding: 'utf8', windowsHide: true });
    if (head.error || head.status !== 0) return null;
    const status = spawnSync('git', ['status', '--porcelain'], { cwd: target, encoding: 'utf8', windowsHide: true });
    return {
      commit: String(head.stdout || '').trim(),
      dirty: Boolean(status.status === 0 && String(status.stdout || '').trim()),
    };
  } catch {
    return null;
  }
}

/**
 * 采集工作区所有提示词与规范规则文件 (Prompts / Rules)
 */
export function collectPromptRules(target, { onError = () => {} } = {}) {
  const components = [];
  const candidateFiles = [...rootMemoryFiles(), '.agents/config/rules.json'];

  for (const rel of candidateFiles) {
    const fullPath = path.join(target, rel);
    if (fs.existsSync(fullPath)) {
      try {
        const text = fs.readFileSync(fullPath, 'utf8');
        components.push({
          id: `prompt:${rel.replace(/[\\/]/g, '_')}`,
          type: 'prompt-rule',
          name: path.basename(rel),
          path: rel.replace(/\\/g, '/'),
          digest: sha256Text(text),
          sizeBytes: Buffer.byteLength(text, 'utf8'),
          scope: rel.startsWith('.agents') ? 'governance' : 'root-instruction',
        });
      } catch (err) {
        onError(rel.replace(/\\/g, '/'), err);
      }
    }
  }

  // 扫描 .agents/rules/ 或 .gemini/ 目录下的自定义规则文件
  const extraDirs = [path.join(target, '.agents', 'rules'), path.join(target, '.gemini')];
  for (const dir of extraDirs) {
    if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
      try {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isFile() && (entry.name.endsWith('.md') || entry.name.endsWith('.json'))) {
            const abs = path.join(dir, entry.name);
            const rel = path.relative(target, abs).replace(/\\/g, '/');
            try {
              const text = fs.readFileSync(abs, 'utf8');
              components.push({
                id: `prompt:${rel.replace(/[\\/]/g, '_')}`,
                type: 'prompt-rule',
                name: entry.name,
                path: rel,
                digest: sha256Text(text),
                sizeBytes: Buffer.byteLength(text, 'utf8'),
                scope: 'custom-rule',
              });
            } catch (err) {
              onError(rel, err);
            }
          }
        }
      } catch (err) {
        onError(path.relative(target, dir).replace(/\\/g, '/'), err);
      }
    }
  }

  return components.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * 采集工作区已安装的技能组件 (Skills)
 */
export function collectSkills(target, { onError = () => {} } = {}) {
  const skillsDir = path.join(target, '.agents', 'skills');
  const components = [];
  if (!fs.existsSync(skillsDir) || !fs.statSync(skillsDir).isDirectory()) {
    return components;
  }

  try {
    const entries = fs.readdirSync(skillsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const skillName = entry.name;
        const skillPath = path.join(skillsDir, skillName);
        const skillMd = path.join(skillPath, 'SKILL.md');
        let description = '';
        let declaredTools = [];
        let permissions = [];
        let digest = null;

        if (fs.existsSync(skillMd)) {
          try {
            const raw = fs.readFileSync(skillMd, 'utf8');
            digest = sha256Text(raw);

            // 解析描述与权限线索
            const descMatch = raw.match(/description:\s*(.+)/i);
            if (descMatch) description = descMatch[1].trim();

            if (/\b(fetch|http|axios|curl|wget)\b/i.test(raw)) permissions.push('net:egress');
            if (/\b(fs\.|writeFile|mkdir|unlink|rm\s+-rf)\b/i.test(raw)) permissions.push('fs:write');
            if (/\b(exec|spawn|run_command|shell)\b/i.test(raw)) permissions.push('process:exec');
          } catch (err) {
            onError(path.relative(target, skillMd).replace(/\\/g, '/'), err);
          }
        } else {
          // 若无 SKILL.md，计算目录全量哈希
          digest = `sha256:${sha256(Buffer.from(skillName, 'utf8'))}`;
        }

        // 检查附带脚本
        const scriptsDir = path.join(skillPath, 'scripts');
        const scriptFiles = [];
        if (fs.existsSync(scriptsDir) && fs.statSync(scriptsDir).isDirectory()) {
          try {
            for (const s of fs.readdirSync(scriptsDir)) {
              const absS = path.join(scriptsDir, s);
              if (fs.statSync(absS).isFile()) {
                scriptFiles.push(s);
              }
            }
          } catch (err) {
            onError(path.relative(target, scriptsDir).replace(/\\/g, '/'), err);
          }
        }

        components.push({
          id: `skill:${skillName}`,
          type: 'skill',
          name: skillName,
          path: path.relative(target, skillPath).replace(/\\/g, '/'),
          description,
          digest,
          permissions: [...new Set(permissions)].sort(),
          scripts: scriptFiles.sort(),
        });
      }
    }
  } catch (err) {
    onError(path.relative(target, skillsDir).replace(/\\/g, '/'), err);
  }

  return components.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * 采集 MCP 服务与网关配置拓扑 (MCP Gateway / Services)
 */
export function collectMcpServices(target) {
  const components = [];
  const gatewayFile = path.join(target, '.agents', 'config', 'mcp-gateway.json');

  if (fs.existsSync(gatewayFile)) {
    try {
      const raw = fs.readFileSync(gatewayFile, 'utf8');
      const parsed = JSON.parse(raw);
      const tools = parsed.tools || {};
      const toolNames = Object.keys(tools).sort();

      components.push({
        id: 'mcp:mcp-gateway',
        type: 'mcp-service',
        name: 'mcp-gateway',
        path: '.agents/config/mcp-gateway.json',
        digest: sha256Text(raw),
        mode: parsed.mode || 'strict',
        toolCount: toolNames.length,
        tools: toolNames,
        defaultPolicy: parsed.defaultPolicy || 'APPROVE',
      });
    } catch {
      components.push({
        id: 'mcp:mcp-gateway',
        type: 'mcp-service',
        name: 'mcp-gateway',
        path: '.agents/config/mcp-gateway.json',
        digest: sha256File(gatewayFile),
        corrupted: true,
      });
    }
  }

  return components;
}

/**
 * 采集模型配置与运行时防御策略组件 (Model Roles & Runtime Config)
 */
export function collectModelConfigs(target, { onError = () => {} } = {}) {
  const components = [];
  const configFiles = [
    { name: 'model-roles', rel: '.agents/config/model-roles.json', type: 'model-config' },
    { name: 'runtime-defense', rel: '.agents/config/runtime-defense.json', type: 'runtime-defense' },
    { name: 'sandbox-config', rel: '.agents/config/sandbox.json', type: 'sandbox-config' },
    { name: 'policy-config', rel: '.agents/config/policy.json', type: 'policy-config' },
  ];

  for (const cfg of configFiles) {
    const fullPath = path.join(target, cfg.rel);
    if (fs.existsSync(fullPath)) {
      try {
        const raw = fs.readFileSync(fullPath, 'utf8');
        components.push({
          id: `config:${cfg.name}`,
          type: cfg.type,
          name: cfg.name,
          path: cfg.rel,
          digest: sha256Text(raw),
        });
      } catch (err) {
        onError(cfg.rel, err);
      }
    }
  }

  return components.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * 构建全量确定性 A-SBOM 对象
 */
export function buildAsbom(target, options = {}) {
  const collectionErrors = [];
  const onError = (file, err) => collectionErrors.push({ path: String(file), message: err?.message || String(err) });
  const promptRules = collectPromptRules(target, { onError });
  const skills = collectSkills(target, { onError });
  const mcpServices = collectMcpServices(target);
  const modelConfigs = collectModelConfigs(target, { onError });

  const components = [
    ...promptRules,
    ...skills,
    ...mcpServices,
    ...modelConfigs,
  ].sort((a, b) => a.id.localeCompare(b.id));

  // 计算 Merkle 根散列 (rootDigest)
  const canonicalComponents = components.map((c) => ({
    id: c.id,
    type: c.type,
    name: c.name,
    path: c.path,
    digest: c.digest,
  }));
  const rootDigest = `sha256:${sha256(Buffer.from(canonical(canonicalComponents), 'utf8'))}`;

  const git = getGitMetadata(target);

  return {
    schema: ASBOM_SCHEMA,
    metadata: {
      generatedAt: options.timestamp || new Date().toISOString(),
      kitVersion: options.kitVersion || '2.15.1',
      tool: 'agentic-flow-kit',
      git,
      summary: {
        totalComponents: components.length,
        promptRulesCount: promptRules.length,
        skillsCount: skills.length,
        mcpServicesCount: mcpServices.length,
        modelConfigsCount: modelConfigs.length,
        collectionErrors: collectionErrors.length,
      },
    },
    components,
    collectionErrors,
    rootDigest,
  };
}

/**
 * 读取本地落盘的 A-SBOM 文件
 */
export function readAsbom(target) {
  const absPath = path.join(target, ASBOM_REL);
  if (!fs.existsSync(absPath)) return null;
  try {
    const raw = fs.readFileSync(absPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && parsed.schema === ASBOM_SCHEMA && Array.isArray(parsed.components)) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * 落盘 A-SBOM 到工作区
 */
export function writeAsbom(target, asbom) {
  const absPath = path.join(target, ASBOM_REL);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, JSON.stringify(asbom, null, 2) + '\n', 'utf8');
  return absPath;
}

/**
 * 校验工作区当前物理资产与已有 A-SBOM 的完整性一致性
 */
export function verifyAsbomIntegrity(target) {
  const recorded = readAsbom(target);
  if (!recorded) {
    return {
      valid: false,
      missingAsbom: true,
      reason: 'No A-SBOM found in workspace',
      collectionErrors: [],
      recordedCollectionErrors: [],
      drifts: [],
      added: [],
      missing: [],
      rootDigestMatched: false,
    };
  }

  const liveAsbom = buildAsbom(target, { timestamp: recorded.metadata?.generatedAt });

  const recordedMap = new Map((recorded.components || []).map((c) => [c.id, c]));
  const liveMap = new Map((liveAsbom.components || []).map((c) => [c.id, c]));

  const drifts = [];
  const added = [];
  const missing = [];

  for (const [id, liveComp] of liveMap.entries()) {
    const recComp = recordedMap.get(id);
    if (!recComp) {
      added.push(liveComp);
    } else if (recComp.digest !== liveComp.digest) {
      drifts.push({
        id,
        name: liveComp.name,
        path: liveComp.path,
        expectedDigest: recComp.digest,
        actualDigest: liveComp.digest,
      });
    }
  }

  for (const [id, recComp] of recordedMap.entries()) {
    if (!liveMap.has(id)) {
      missing.push(recComp);
    }
  }

  const rootDigestMatched = recorded.rootDigest === liveAsbom.rootDigest;
  const collectionErrors = liveAsbom.collectionErrors || [];
  const recordedCollectionErrors = recorded.collectionErrors || [];
  const valid = drifts.length === 0 && added.length === 0 && missing.length === 0
    && rootDigestMatched && collectionErrors.length === 0 && recordedCollectionErrors.length === 0;

  return {
    valid,
    missingAsbom: false,
    collectionErrors,
    recordedCollectionErrors,
    drifts,
    added,
    missing,
    rootDigestMatched,
    recordedRootDigest: recorded.rootDigest,
    liveRootDigest: liveAsbom.rootDigest,
  };
}

/**
 * 导出行业合规标准格式 (CycloneDX 1.5 / SPDX 2.3 / Native JSON)
 */
export function exportAsbom(asbom, { format = 'json' } = {}) {
  const normFormat = String(format || 'json').toLowerCase();

  if (normFormat === 'cyclonedx') {
    return {
      bomFormat: 'CycloneDX',
      specVersion: '1.5',
      serialNumber: `urn:uuid:${digestUuid(`${asbom.rootDigest || ''}:cyclonedx`)}`,
      version: 1,
      metadata: {
        timestamp: asbom.metadata?.generatedAt || new Date().toISOString(),
        tools: [
          {
            vendor: 'agentic-flow-kit',
            name: 'agentic-flow-kit',
            version: asbom.metadata?.kitVersion || '2.15.1',
          },
        ],
        properties: [
          { name: 'flowkit:asbom:rootDigest', value: asbom.rootDigest || '' },
          { name: 'flowkit:asbom:gitCommit', value: asbom.metadata?.git?.commit || 'unknown' },
        ],
      },
      components: (asbom.components || []).map((c) => {
        let cdxType = 'library';
        if (c.type === 'skill') cdxType = 'application';
        else if (c.type === 'prompt-rule') cdxType = 'data';
        else if (c.type === 'mcp-service') cdxType = 'service';
        else if (c.type === 'model-config') cdxType = 'machine-learning-model';

        return {
          type: cdxType,
          name: c.name,
          version: '1.0.0',
          description: c.description || undefined,
          hashes: [
            {
              alg: 'SHA-256',
              content: (c.digest || '').replace(/^sha256:/, ''),
            },
          ],
          properties: [
            { name: 'flowkit:assetType', value: c.type },
            { name: 'flowkit:assetPath', value: c.path },
            ...(c.permissions ? [{ name: 'flowkit:permissions', value: c.permissions.join(',') }] : []),
          ],
        };
      }),
    };
  }

  if (normFormat === 'spdx') {
    return {
      spdxVersion: 'SPDX-2.3',
      dataLicense: 'CC0-1.0',
      SPDXID: 'SPDXRef-DOCUMENT',
      name: 'AI-Software-Bill-Of-Materials',
      documentNamespace: `https://agentic-flow-kit.dev/spdx/${digestUuid(`${asbom.rootDigest || ''}:spdx`)}`,
      creationInfo: {
        created: asbom.metadata?.generatedAt || new Date().toISOString(),
        creators: [`Tool: agentic-flow-kit-${asbom.metadata?.kitVersion || '2.15.1'}`],
      },
      packages: (asbom.components || []).map((c, idx) => ({
        SPDXID: `SPDXRef-Package-${idx + 1}-${c.id.replace(/[^a-zA-Z0-9.-]/g, '_')}`,
        name: c.name,
        downloadLocation: 'NOASSERTION',
        filesAnalyzed: false,
        checksums: [
          {
            algorithm: 'SHA256',
            checksumValue: (c.digest || '').replace(/^sha256:/, ''),
          },
        ],
        comment: `type:${c.type}; path:${c.path}`,
      })),
    };
  }

  // 默认原生 JSON
  return asbom;
}
