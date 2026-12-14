import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HOSTS, HOST_NAMES, hostTargetRel, isAgentTemplate, modelRoleForAgent } from '../hosts/registry.mjs';
import { makeT } from '../i18n.mjs';
import { GUARD_MCP_SERVER_NAME, guardServerDefinition, mergeMcpFile, mergeMcpInto, readMcpServers } from './mcp.mjs';
import { readToolPolicy } from './tool-policy.mjs';
import {
  DEVCONTAINER_DOCKERFILE_REL,
  DEVCONTAINER_JSON_REL,
  renderDevcontainerDockerfile,
  renderDevcontainerJson,
} from './devcontainer.mjs';
import { HOOKS_SPEC_REL, mergeHooksIntoRoot, parseHookSpec } from './hooks.mjs';
import { compilePermissions, mergePermissionsIntoRoot, parsePermissionSpec } from './permissions.mjs';
import { readPlanEntry, readPlanEntrySafe } from './apply.mjs';
import { defaultPacksForTier, PACKS, shouldIncludeTemplatePath } from './packs.mjs';
import { parseFrontmatter, yamlScalar } from './frontmatter.mjs';
import { SKILL_NAME_RE } from '../skills/lint.mjs';
import { classifySkillTier, formatTieredSkillsIndex } from '../skills/tiers.mjs';
import { localizePath } from './wiki-names.mjs';
import { KIT_ROOT } from './runtime-paths.mjs';

// KIT_ROOT 单源在 runtime-paths.mjs（零依赖）；此处 re-export 保持本模块既有导出面。
export { KIT_ROOT };
export const TEMPLATES = path.join(KIT_ROOT, 'templates');
export const LOCALES = path.join(KIT_ROOT, 'locales');
// host-meta 存放生成技能指针/索引用的模板，不参与 templates/hosts/<host> 的静态枚举
export const HOST_META = path.join(TEMPLATES, 'host-meta');

// 模板目录可能被本机运行过脚本（评测凭证、缓存、本地模型角色）。这些是运行态，
// 既不该进包，也不该被安装到目标项目——尤其 evals/results.jsonl 是行为评测凭证，
// 若随模板出厂，会让每个新装项目“凭空”获得一张当前内容的合格凭证。
export const RUNTIME_DIRS = new Set(['.agents/cache', '.agents/tmp', '.agents/tools', '.agents/endorsements.d']);
// R5-1b：运行时实现随包分发，不再写入目标项目；只保留声明式配置（gates.json 等）。
export const RUNTIME_ENGINE_PREFIXES = ['.agents/scripts/', '.agents/tests/'];

export function isRuntimeEnginePath(rel) {
  const p = String(rel).replace(/\\/g, '/');
  if (RUNTIME_ENGINE_PREFIXES.some((prefix) => p.startsWith(prefix))) return true;
  if (p.startsWith('.agents/hooks/') && /\.(cjs|mjs)$/i.test(p)) return true;
  return false;
}

export const RUNTIME_FILES = new Set([
  '.agents/verifications.jsonl',
  '.agents/judgments.jsonl',
  '.agents/evals/results.jsonl',
  '.agents/config/model-roles.local.json',
  // 会话入口注入腿的用户开关（hooks/session-context.cjs 读）：用户所有，不进 manifest、升级不覆盖。
  '.agents/config/session-context.local.json',
  '.agents/notes/runtime-env.local.md',
  // 背书凭证台账（endorsement-protocol.mjs sign 写入）：运行态，不进 manifest、不入库。
  '.agents/endorsements.jsonl',
]);

export function listFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  const walk = (abs, rel) => {
    for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
      const childAbs = path.join(abs, ent.name);
      const childRel = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (RUNTIME_DIRS.has(childRel)) continue;
        walk(childAbs, childRel);
      } else if (ent.isFile() && !RUNTIME_FILES.has(childRel)) {
        out.push(childRel);
      }
    }
  };
  walk(dir, '');
  return out;
}

function localeOverride(lang, targetRel, localesRoot = LOCALES) {
  const p = path.join(localesRoot, lang, 'overrides', targetRel);
  return fs.existsSync(p) ? p : null;
}

function applyLocaleOverrides(lang, entries, localesRoot = LOCALES) {
  for (const entry of entries) {
    const override = localeOverride(lang, entry.targetRel, localesRoot);
    if (!override) continue;
    // 保留模板来源：explain 需要同时报告静态模板与语言覆盖。
    if (entry.srcAbs && !entry.templateAbs) entry.templateAbs = entry.srcAbs;
    entry.localeOverride = override;
    entry.srcAbs = override;
    delete entry.getText;
  }
  return entries;
}

export function dedupeEntries(entries) {
  const byTarget = new Map();
  for (const entry of entries.sort((a, b) => a.priority - b.priority)) byTarget.set(entry.targetRel, entry);
  return [...byTarget.values()];
}

function has(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

// 单次替换：overrides 优先，其次全局 vars；不递归扫描已插入的内容。
function fillTemplate(template, vars, overrides = {}) {
  return String(template).replace(/\{\{(\w+)\}\}/g, (m, key) => {
    if (has(overrides, key)) return String(overrides[key]);
    if (has(vars, key)) return String(vars[key]);
    return m;
  });
}

function readTemplate(abs, fallback) {
  return fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : fallback;
}

function readSkillMeta(entry) {
  let name = path.basename(path.dirname(entry.targetRel));
  let description = name;
  let explicitTier = null;
  try {
    const fm = parseFrontmatter(fs.readFileSync(entry.srcAbs, 'utf8'));
    // name 会拼进宿主指针路径：只采信安全名字，否则回退目录名（坏名字的报告面是 lint 工具）
    if (fm.name && SKILL_NAME_RE.test(fm.name)) name = fm.name;
    if (fm.description) description = fm.description;
    if (fm.tier) explicitTier = fm.tier;
  } catch {
    /* 源缺失时保留目录名 */
  }
  const tier = classifySkillTier({ name, tier: explicitTier, targetRel: entry.targetRel });
  return { name, description, tier, targetRel: entry.targetRel };
}

function buildSkillsList(skills, t) {
  return formatTieredSkillsIndex(skills, t);
}

function addGeneratedSkillSurfaces({ plan, hosts, skillEntries, t, hostMetaDir = HOST_META }) {
  const skills = skillEntries.map(readSkillMeta).sort((a, b) => a.name.localeCompare(b.name));

  for (const host of hosts) {
    const h = HOSTS[host];
    if (!h?.skills) continue;
    // 外部宿主可自带技能入口模板（skillMeta）；内置宿主用包内 host-meta。
    const metaDir = h.skillMeta || path.join(hostMetaDir, host);

    if (h.skills.mode === 'native') {
      const template = readTemplate(path.join(metaDir, 'skill-pointer.md'), [
        '---',
        'name: {{skillName}}',
        'description: {{skillDescription}}',
        '---',
        '{{pointer}}',
        '',
      ].join('\n'));
      for (const skill of skills) {
        const overrides = {
          skillName: skill.name,
          skillDescription: yamlScalar(skill.description),
          skillPath: skill.targetRel,
          pointer: t('host.skillPointer', { path: skill.targetRel }),
        };
        plan.push({
          srcAbs: path.join(metaDir, 'skill-pointer.md'),
          targetRel: `${h.dir}/${h.skills.dir}/${skill.name}/${h.skills.file}`,
          category: 'host',
          // 生成器读取语言覆盖后的技能 frontmatter，优先于静态宿主技能回退件。
          priority: 35,
          kind: 'generated',
          getText: (vars) => fillTemplate(template, vars, overrides),
        });
      }
      continue;
    }

    // shared / index：生成一个可发现入口，不复制技能正文
    const hasCommands = Boolean(h.commands);
    const targetRel = hasCommands
      ? `${h.dir}/${h.commands.dir}/wf-skills.md`
      : `${h.dir}/SKILLS.md`;
    const templateAbs = hasCommands
      ? path.join(metaDir, 'skill-index.md')
      : path.join(hostMetaDir, 'SKILLS.md');
    const template = readTemplate(templateAbs, [
      '---',
      'description: {{indexDescription}}',
      '---',
      '{{skillsList}}',
      '',
    ].join('\n'));
    const overrides = {
      indexDescription: t('host.skillsIndexDescription'),
      title: t('host.skillsIndexTitle'),
      skillsList: buildSkillsList(skills, t),
    };
    plan.push({
      srcAbs: templateAbs,
      targetRel,
      category: 'host',
      priority: 25,
      kind: 'generated',
      getText: (vars) => fillTemplate(template, vars, overrides),
    });
  }
}

export function isHostTemplateIncluded(h, rel, { tier = 'standard', packs = null, templatesRoot = TEMPLATES } = {}) {
  const effectivePacks = Array.isArray(packs) ? packs : defaultPacksForTier(tier);
  const normRel = String(rel || '').replace(/\\/g, '/');
  if (h?.commands && normRel.startsWith(`${h.commands.dir}/`) && normRel.endsWith(h.commands.ext)) {
    const base = path.basename(normRel, h.commands.ext);
    if (base.startsWith('wf-')) {
      const cmdRel = `.agents/commands/${base.slice(3)}.md`;
      if (fs.existsSync(path.join(templatesRoot, 'engine', cmdRel))
        && !shouldIncludeTemplatePath(cmdRel, { tier, packs: effectivePacks })) {
        return false;
      }
    }
  }
  if (h?.agents && normRel.startsWith(`${h.agents.dir}/`) && normRel.endsWith(h.agents.ext)) {
    const roleName = path.basename(normRel, h.agents.ext);
    const roleRel = `.agents/roles/${roleName}.md`;
    if (fs.existsSync(path.join(templatesRoot, 'engine', roleRel))
      && !shouldIncludeTemplatePath(roleRel, { tier, packs: effectivePacks })) {
      return false;
    }
  }
  const sm = normRel.match(/^skills\/([^/]+)\//);
  if (sm) {
    const skillRel = `.agents/skills/${sm[1]}/SKILL.md`;
    if (fs.existsSync(path.join(templatesRoot, 'engine', skillRel))
      && !shouldIncludeTemplatePath(skillRel, { tier, packs: effectivePacks })) {
      return false;
    }
  }
  return true;
}

// 宿主 Hook / 权限接线的中性规格来自引擎模板的 gates.json（语言覆盖优先）。
// 编译器按 registry 的 hooks.events / permissions 生成宿主 schema，并以静态宿主模板为底稿；
// 没有相应能力的宿主继续使用静态模板，行为不变。
function readGatesText(lang, templatesRoot = TEMPLATES, localesRoot = LOCALES) {
  const override = localeOverride(lang, HOOKS_SPEC_REL, localesRoot);
  const abs = override || path.join(templatesRoot, 'engine', HOOKS_SPEC_REL);
  try {
    return fs.readFileSync(abs, 'utf8');
  } catch {
    return null;
  }
}

// doctor 与安装共用同一个规格源（kit 模板 + 语言覆盖），避免“安装成功、doctor 立刻报漂移”。
export function readGatesSpecs(lang, templatesRoot = TEMPLATES, localesRoot = LOCALES) {
  const text = readGatesText(lang, templatesRoot, localesRoot);
  if (!text) return { hooks: null, permissions: null };
  return { hooks: parseHookSpec(text), permissions: parsePermissionSpec(text) };
}

function addHostConfigEntries({ plan, target, hosts, lang, stacks, hardened, guardStrict = false, managedPermissions = {}, templatesRoot = TEMPLATES, localesRoot = LOCALES }) {
  const gatesText = readGatesText(lang, templatesRoot, localesRoot);
  if (!gatesText) return;
  const hookSpec = parseHookSpec(gatesText);
  const permissionSpec = parsePermissionSpec(gatesText);
  for (const host of hosts) {
    const h = HOSTS[host];
    const hookConfig = h?.hooks?.events || null;
    const permissionConfig = h?.permissions || null;
    if (!hookConfig && !permissionConfig) continue;
    const fileName = permissionConfig?.file || h?.hooks?.file;
    if (!fileName) continue;
    const rel = hostTargetRel(host, fileName);
    const normalizedRel = rel.replace(/\\/g, '/');
    const prevPerms = managedPermissions[normalizedRel] || null;
    const hasPrevPerms = Boolean(prevPerms && ['allow', 'deny', 'ask'].some((b) => Array.isArray(prevPerms[b]) && prevPerms[b].length));
    const shouldCompilePerms = permissionSpec && permissionConfig
      && (!permissionConfig.strictOnly || guardStrict || hasPrevPerms);
    const compiledPermissions = shouldCompilePerms
      ? compilePermissions(permissionSpec, permissionConfig, { stacks, hardened, guardStrict })
      : null;
    if (!(hookConfig && hookSpec?.length) && !compiledPermissions) continue;
    const baseEntry = plan.find((entry) => entry.targetRel === rel && entry.kind === 'file');
    const entry = {
      srcAbs: null,
      targetRel: normalizedRel,
      category: 'host',
      priority: 31,
      kind: 'merge-host',
      hookSpec: hookConfig ? hookSpec : null,
      hookConfig,
      permissionSpec: compiledPermissions,
      permissionConfig,
      previousPermissions: prevPerms,
      getText: (vars) => {
        const abs = path.join(target, rel);
        const exists = fs.existsSync(abs);
        const baseText = !exists && baseEntry ? readPlanEntrySafe(baseEntry, vars) : null;
        const sourceText = exists ? fs.readFileSync(abs, 'utf8') : (baseText || '');
        let root = {};
        if (sourceText.trim()) {
          try {
            root = JSON.parse(sourceText);
          } catch {
            return null;
          }
          if (!root || typeof root !== 'object' || Array.isArray(root)) return null;
        }
        let changed = false;
        if (hookConfig && entry.hookSpec?.length) {
          changed = mergeHooksIntoRoot(root, entry.hookSpec, hookConfig) || changed;
        }
        if (entry.permissionSpec) {
          changed = mergePermissionsIntoRoot(
            root,
            entry.permissionSpec,
            permissionConfig,
            entry.previousPermissions,
            { reset: !exists },
          ) || changed;
        }
        // Qwen 的 settings.json 同时承载 MCP：多个合并器对同一个 root 组合执行，
        // 避免同一文件在去重时丢掉其中一个托管面。
        if (entry.mcpServers) {
          changed = mergeMcpInto(root, entry.mcpServers, entry.mcpFormat, { replace: entry.mcpReplace || [] }).changed || changed;
        }
        if (exists && !changed) return sourceText;
        if (!exists && !sourceText.trim() && !changed) return null;
        return `${JSON.stringify(root, null, 2)}\n`;
      },
    };
    plan.push(entry);
  }
}

// 宿主 MCP 配置：同一份中性 server 列表编译到各宿主容器；getText 在渲染时读取磁盘，
// 实现“只补缺失项、保留用户 server”的幂等合并。JSON 损坏时返回 null，由 apply 跳过。
function addMcpEntries({ plan, target, hosts, guardMcp = null }) {
  const servers = { ...readMcpServers(target) };
  if (guardMcp?.role) {
    servers[GUARD_MCP_SERVER_NAME] = guardServerDefinition(guardMcp.role);
  }
  // 工具权限策略（R3-8）：声明无效时在这里抛 MCP_CONFIG，安装零写盘。
  // 运行时通过 FLOW_KIT_MCP_TOOL_POLICY 读同一份声明，doctor 做双向对账。
  readToolPolicy(target);
  if (!Object.keys(servers).length) return;
  for (const host of hosts) {
    const h = HOSTS[host];
    if (!h?.mcp) continue;
    const rel = h.mcp.file;
    const targetRel = rel.replace(/\\/g, '/');
    // 同一文件已经有 hook 合并条目时（Qwen settings.json），把 MCP 挂到该条目上组合执行。
    const hookEntry = plan.find((entry) => entry.kind === 'merge-host' && entry.targetRel === targetRel);
    if (hookEntry) {
      hookEntry.mcpServers = servers;
      hookEntry.mcpFormat = h.mcp.format;
      hookEntry.mcpNames = Object.keys(servers);
      hookEntry.mcpReplace = guardMcp?.role ? [GUARD_MCP_SERVER_NAME] : [];
      continue;
    }
    // Qwen 的 settings.json 同时是静态宿主模板：文件不存在时以渲染结果打底，避免丢掉 hooks/permissions。
    const baseEntry = plan.find((entry) => entry.targetRel === rel && entry.kind !== 'merge-mcp');
    plan.push({
      srcAbs: null,
      targetRel: rel.replace(/\\/g, '/'),
      category: 'host',
      priority: 32,
      kind: 'merge-mcp',
      mcpFormat: h.mcp.format,
      mcpNames: Object.keys(servers),
      mcpReplace: guardMcp?.role ? [GUARD_MCP_SERVER_NAME] : [],
      getText: (vars) => {
        const baseText = baseEntry ? readPlanEntrySafe(baseEntry, vars) : null;
        const merged = mergeMcpFile(path.join(target, rel), servers, h.mcp.format, baseText, {
          replace: guardMcp?.role ? [GUARD_MCP_SERVER_NAME] : [],
        });
        return merged ? merged.text : null;
      },
    });
  }
}

// CI 交付面：一个仓一套。显式 ci 优先。未记录时 lean 不发；旧 manifest 无 ci 字段视为 both。
// 新安装由 install 按 origin 写成 github / azure / gitlab / none，不再缺省双发。
export const CI_MODES = ['azure', 'github', 'gitlab', 'none', 'both'];
export function ciModeFor({ tier, ci }) {
  if (ci && CI_MODES.includes(ci)) return ci;
  return tier === 'lean' ? 'none' : 'both';
}
export function ciTemplateRels(mode) {
  const rels = [];
  if (mode === 'azure' || mode === 'both') rels.push('azure-pipelines.yml');
  if (mode === 'github' || mode === 'both') rels.push('.github/workflows/ci.yml');
  if (mode === 'gitlab' || mode === 'both') rels.push('.gitlab-ci.yml');
  return rels;
}

// 构建安装计划。targetRel 使用 / 分隔；profile 覆盖 engine，宿主只写自己的点目录。
// models: { [host]: { code?, judgment?, review? } }，用于注入宿主子代理 model 字段。
// surfaces: 组合式切面闭集（frontend/api/data），按声明顺序叠加在 stack 之上。
// stacks: 多栈声明序列（首个为主栈）；按声明顺序叠加 profile，同名文件后者覆盖（优先级 20 + index）。
// ci: 显式 CI 交付面选择（CI_MODES 之一），缺省按 tier 派生；写入 manifest 由 upgrade 重放。
export function buildPlan({
  target, hosts, lang, stack, stacks = null, projectName, categories, models = null, tier = 'standard', packs = null, hardened = false, mcp = true,
  guardMcp = null, guardStrict = false,
  surfaces = [], managedPermissions = {}, devcontainer = true, ci = null, scaffold = 'full',
  ciAdopted = {}, templatesRoot = TEMPLATES, localesRoot = LOCALES,
}) {
  const t = makeT(lang);
  const effectivePacks = Array.isArray(packs) ? packs : defaultPacksForTier(tier);
  const plan = [];
  const push = (srcAbs, targetRel, category, priority = 10, kind = 'file', extra = {}) => {
    // 脚手架模板用中文物理路径；按安装语言翻译目标路径（非中文 overrides 据此按目标路径命中）。
    const entry = { srcAbs, targetRel: localizePath(targetRel.replace(/\\/g, '/'), lang), category, priority, kind, ...extra };
    plan.push(entry);
    return entry;
  };

  // 1) 引擎核心（运行时脚本/hook 实现不进项目；项目只落声明式面）
  for (const rel of listFiles(path.join(templatesRoot, 'engine'))) {
    if (isRuntimeEnginePath(rel)) continue;
    if (!shouldIncludeTemplatePath(rel, { tier, packs: effectivePacks })) continue;
    push(path.join(templatesRoot, 'engine', rel), rel, 'engine', 10);
  }
  push(path.join(KIT_ROOT, 'schemas', 'workflow.schema.json'), '.agents/config/workflow.schema.json', 'engine', 10);

  // 2) 项目 profile（栈相关配置与 AGENTS.md）；多栈按声明顺序叠加，同名文件后者覆盖（20 + index）。
  const stackList = stacks?.length ? stacks : [stack];
  stackList.forEach((s, index) => {
    for (const rel of listFiles(path.join(templatesRoot, 'profiles', s))) {
      push(path.join(templatesRoot, 'profiles', s, rel), rel, 'profile', 20 + index);
    }
  });

  // 多栈联合：product-gates.json 与 project-faces.json 自动求并集（优先级 24，高于单栈覆盖，低于 profile.json 25）
  if (stackList.length > 1) {
    const allGates = [];
    const seenGateIds = new Set();
    const facesMerged = { ui: [], code: [], tests: [], data: [] };
    const seenFaces = { ui: new Set(), code: new Set(), tests: new Set(), data: new Set() };

    for (const s of stackList) {
      const pgRel = path.join('profiles', s, '.agents/config/product-gates.json');
      const pgPath = path.join(templatesRoot, pgRel);
      if (fs.existsSync(pgPath)) {
        try {
          const raw = JSON.parse(fs.readFileSync(pgPath, 'utf8'));
          const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.gates) ? raw.gates : []);
          for (const g of list) {
            if (g && g.id && !seenGateIds.has(g.id)) {
              seenGateIds.add(g.id);
              allGates.push(g);
            }
          }
        } catch (e) {
          throw new Error(`画像配置损坏：${pgRel}（${e.message}）`);
        }
      }

      const pfRel = path.join('profiles', s, '.agents/config/project-faces.json');
      const pfPath = path.join(templatesRoot, pfRel);
      if (fs.existsSync(pfPath)) {
        try {
          const raw = JSON.parse(fs.readFileSync(pfPath, 'utf8'));
          for (const k of ['ui', 'code', 'tests', 'data']) {
            if (Array.isArray(raw[k])) {
              for (const item of raw[k]) {
                if (item && !seenFaces[k].has(item)) {
                  seenFaces[k].add(item);
                  facesMerged[k].push(item);
                }
              }
            }
          }
        } catch (e) {
          throw new Error(`画像配置损坏：${pfRel}（${e.message}）`);
        }
      }
    }

    if (allGates.length) {
      push(null, '.agents/config/product-gates.json', 'profile', 24, 'generated', {
        getText: () => `${JSON.stringify({
          _note: '项目产品门配置（verify 基础表之外的本项目技术栈门）：多栈合并；id/name/cmd 必填，when 任一满足才启用。',
          gates: allGates,
        }, null, 2)}\n`,
      });
    }

    if (Object.values(facesMerged).some((list) => list.length > 0)) {
      push(null, '.agents/config/project-faces.json', 'profile', 24, 'generated', {
        getText: (vars) => {
          const str = JSON.stringify({
            _note: '产品面单源：列出的仓库相对路径前缀算产品面（多栈合并）。',
            ...facesMerged,
          }, null, 2);
          return `${fillTemplate(str, vars)}\n`;
        },
      });
    }
  }

  // 2.5) surface 叠加：同一 targetRel 由后声明的 surface 覆盖（21 + index > 20）。
  // 单 stack 安装不产生任何额外文件，保持行为不变。
  surfaces.forEach((surface, index) => {
    const dir = path.join(templatesRoot, 'surfaces', surface);
    for (const rel of listFiles(dir)) push(path.join(dir, rel), rel, 'profile', 21 + index);
  });
  if (surfaces.length || stackList.length > 1) {
    push(null, '.agents/config/profile.json', 'profile', 25, 'generated', {
      getText: (vars) => `${JSON.stringify({
        kit: 'agentic-flow-kit',
        version: vars.kitVersion || null,
        stack,
        ...(stackList.length > 1 ? { stacks: stackList } : {}),
        surfaces,
        profiles: [...stackList, ...surfaces],
      }, null, 2)}\n`,
    });
  }

  // 3) 宿主适配层（外部宿主用定义里的 templates 目录，内置宿主用 templates/hosts/<host>）
  for (const host of hosts) {
    const h = HOSTS[host];
    if (!h) continue;
    const templatesDir = h.templates || path.join(templatesRoot, 'hosts', host);
    const hardeningSource = h.hardening?.settings || null;
    for (const rel of listFiles(templatesDir)) {
      // 加固配置是宿主主配置的替换源，不作为独立文件安装。
      if (hardeningSource && rel === hardeningSource) continue;
      if (!isHostTemplateIncluded(h, rel, { tier, packs: effectivePacks, templatesRoot })) continue;
      const srcAbs = (hardened && hardeningSource && rel === h.hooks?.file)
        ? path.join(templatesDir, hardeningSource)
        : path.join(templatesDir, rel);
      const entry = push(srcAbs, hostTargetRel(host, rel), 'host', 30);
      if (h.agents?.modelField && isAgentTemplate(host, rel)) {
        entry.modelRole = modelRoleForAgent(rel);
        entry.modelField = h.agents.modelField;
        entry.modelInherit = h.agents.inheritValue;
        entry.modelValue = models?.[host]?.[entry.modelRole] ?? null;
      }
    }
  }

  // 3.4) Hook / 权限接线编译（中性 gates.json -> 宿主 schema）；多栈白名单按声明顺序取并集。
  addHostConfigEntries({ plan, target, hosts, lang, stacks: stackList, hardened, guardStrict, managedPermissions, templatesRoot, localesRoot });

  // 3.5) MCP 配置合并（--no-mcp 时整段跳过）
  if (mcp) addMcpEntries({ plan, target, hosts, guardMcp });

  // 4) 数据资产脚手架（空目录由 scaffold 中的 .gitkeep 保证）
  //    --scaffold none：整个脚手架面不装；minimal：只留 wiki/INDEX.md（知识库子目录由项目自建）。
  if (scaffold !== 'none') {
    for (const rel of listFiles(path.join(templatesRoot, 'scaffold'))) {
      if (scaffold === 'minimal' && rel.startsWith('wiki/') && rel !== 'wiki/INDEX.md') continue;
      if (!shouldIncludeTemplatePath(rel, { tier, packs: effectivePacks })) continue;
      push(path.join(templatesRoot, 'scaffold', rel), rel, 'scaffold', 40);
    }
  }

  // 5) git 门禁与合并策略
  const ciMode = ciModeFor({ tier, ci });
  for (const rel of listFiles(path.join(templatesRoot, 'git'))) {
    const adopted = Boolean(ciAdopted[rel]);
    const isCi = rel === 'azure-pipelines.yml' || rel === '.gitlab-ci.yml' || rel.startsWith('.github/');
    // CI 交付面按选择裁剪；已接管 CI 必须保留在计划中，否则 upgrade/diff/uninstall 会脱离生命周期。
    if (!adopted && isCi) {
      if (rel === 'azure-pipelines.yml' && (ciMode === 'github' || ciMode === 'gitlab' || ciMode === 'none')) continue;
      if (rel.startsWith('.github/') && (ciMode === 'azure' || ciMode === 'gitlab' || ciMode === 'none')) continue;
      if (rel === '.gitlab-ci.yml' && (ciMode === 'azure' || ciMode === 'github' || ciMode === 'none')) continue;
    }
    if (rel === '.gitattributes') push(path.join(templatesRoot, 'git', rel), '.gitattributes', 'git', 40, 'merge-gitattributes');
    else if (rel === '.gitignore.engine') push(path.join(templatesRoot, 'git', rel), '.gitignore', 'git', 40, 'merge-gitignore');
    else if (adopted) {
      const platform = rel === '.github/workflows/ci.yml' ? 'github' : (rel === 'azure-pipelines.yml' ? 'azure' : 'gitlab');
      push(path.join(templatesRoot, 'git', rel), rel, 'git', 40, 'merge-ci', { ciPlatform: platform });
    } else push(path.join(templatesRoot, 'git', rel), rel, 'git', 40);
  }

  // 6) 开发容器（R3-8 沙箱面）：devcontainer.json + Dockerfile，按栈选官方基础镜像。
  // 与 CI 一样属于「环境交付面」：--no-devcontainer 关闭，upgrade 按 manifest 重放。
  if (devcontainer) {
    push(null, DEVCONTAINER_JSON_REL, 'devcontainer', 41, 'generated', {
      getText: (vars) => renderDevcontainerJson({
        projectName: vars.projectName,
        stack,
        apiPort: vars.apiPort,
        webPort: vars.webPort,
      }),
    });
    push(null, DEVCONTAINER_DOCKERFILE_REL, 'devcontainer', 41, 'generated', {
      getText: (vars) => renderDevcontainerDockerfile({ stack, kitVersion: vars.kitVersion }),
    });
  }

  // 7) 语言包覆盖（按目标路径镜像）
  applyLocaleOverrides(lang, plan, localesRoot);
  let deduped = dedupeEntries(plan);

  // 8) 从覆盖后的 .agents/skills/<name>/SKILL.md 生成宿主技能面
  const skillEntries = deduped.filter((e) => /^\.agents\/skills\/[^/]+\/SKILL\.md$/.test(e.targetRel));
  // R3-4：add-skill 装到目标磁盘的外部技能不在包模板 plan 内，但同样需要宿主指针/索引。
  // 只读磁盘取元数据，不把技能正文纳入安装计划（正文归 lockfile + manifest.skills 管）。
  try {
    const skillsDir = path.join(target, '.agents', 'skills');
    for (const ent of fs.readdirSync(skillsDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const rel = `.agents/skills/${ent.name}/SKILL.md`;
      const abs = path.join(target, rel);
      if (!fs.existsSync(abs)) continue;
      if (skillEntries.some((e) => e.targetRel === rel)) continue;
      skillEntries.push({ srcAbs: abs, targetRel: rel });
    }
  } catch {
    /* 目标尚无 .agents/skills：跳过外部技能面 */
  }
  addGeneratedSkillSurfaces({ plan, hosts, skillEntries, t, hostMetaDir: path.join(templatesRoot, 'host-meta') });

  // 生成项同样允许按目标路径覆盖，然后二次去重（静态宿主文件优先级更高）
  applyLocaleOverrides(lang, plan, localesRoot);
  deduped = dedupeEntries(plan);

  if (categories && categories.length) deduped = deduped.filter((e) => categories.includes(e.category));

  return { target, hosts, lang, stack, projectName, tier, packs: effectivePacks, entries: deduped };
}

// “全集”口径：在某个合法组合下可能安装的目标路径，供引用闭包检查与后续 doctor 复用。
// 用 enterprise + 全部能力包的宽计划取 engine/scaffold 面；target 用空临时目录，避免本机状态污染。
export function listAllInstallableTargets({ lang = 'zh-CN' } = {}) {
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-kit-all-targets-'));
  try {
    const plan = buildPlan({
      target,
      hosts: [HOST_NAMES[0]],
      lang,
      stack: 'node',
      projectName: 'lint',
      categories: null,
      tier: 'enterprise',
      packs: [...PACKS],
    });
    const rels = plan.entries
      .filter((entry) => entry.category === 'engine' || entry.category === 'scaffold')
      .map((entry) => String(entry.targetRel).replace(/\\/g, '/'))
      .filter((rel) => !rel.endsWith('.gitkeep'));
    return [...new Set(rels)].sort();
  } finally {
    fs.rmSync(target, { recursive: true, force: true });
  }
}
