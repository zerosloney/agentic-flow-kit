#!/usr/bin/env node
// 模板一致性 lint：frontmatter、阶段装载表引用、i18n 覆盖、运行态污染、渲染矩阵与引用可解析性。
// 只读；零依赖。`npm run lint:templates` 在 CI 与本地执行，失败退出 1。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseToolArgs } from '../src/cli/tool-args.mjs';
import { parseFrontmatter } from '../src/install/frontmatter.mjs';
import { buildPlan, isRuntimeEnginePath, listAllInstallableTargets } from '../src/install/plan.mjs';
import { PACKS, packForPath } from '../src/install/packs.mjs';
import { referenceNeedle, scanReferences } from '../src/install/references.mjs';
import { readPlanEntry } from '../src/install/apply.mjs';
import { buildVars, parseDirectives } from '../src/render/tokens.mjs';
import { HOSTS, HOST_NAMES } from '../src/hosts/registry.mjs';
import { HOST_DEFINITION_KEYS, HOOK_FORMS, validateHostDefinition } from '../src/hosts/external.mjs';
import { RUNTIME_SCRIPTS, RUNTIME_HOOKS } from '../src/install/runtime-paths.mjs';
import { resolveRuntimeScript, resolveRuntimeHook } from '../src/commands/runtime-helpers.mjs';
import { readKitVersion } from '../src/commands/install.mjs';
import { LANGUAGES } from '../src/i18n.mjs';
// description 预算单源（BACKLOG #26）：与 src/skills/lint.mjs 共用同一常量。
import { DESCRIPTION_BUDGET } from '../src/skills/lint.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(HERE, '..');
const TIERS = ['lean', 'standard', 'enterprise'];
const SKILL_MODES = ['native', 'shared', 'index'];
// 安装期保留给宿主的运行态占位符（不参与渲染）。
const RUNTIME_PLACEHOLDERS = new Set(['args']);
// 项目自建门禁扩展点：由目标项目提供，不属于包内运行时。
const PROJECT_HOOKS = new Set(['local-pre-commit']);

function walk(dir, rel = '', out = []) {
  let entries = [];
  try {
    entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const next = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) walk(dir, next, out);
    else out.push(next);
  }
  return out;
}

function readJson(abs) {
  return JSON.parse(fs.readFileSync(abs, 'utf8'));
}

function flattenKeys(value, prefix = '', out = new Set()) {
  for (const [key, child] of Object.entries(value || {})) {
    const next = prefix ? `${prefix}.${key}` : key;
    if (child && typeof child === 'object' && !Array.isArray(child)) flattenKeys(child, next, out);
    else out.add(next);
  }
  return out;
}

function section(name) {
  return { name, errors: [], warnings: [] };
}

function checkFrontmatter(root, result) {
  const sec = section('frontmatter');
  result.sections.push(sec);
  const skillDirs = [
    ...skillRoots(root),
    path.join(root, 'locales/en/overrides/.agents/skills'),
  ];
  for (const dir of skillDirs) {
    for (const entry of safeDirs(dir)) {
      const rel = path.relative(root, path.join(dir, entry, 'SKILL.md')).replace(/\\/g, '/');
      const abs = path.join(dir, entry, 'SKILL.md');
      if (!fs.existsSync(abs)) { sec.errors.push(`${rel}: missing SKILL.md`); continue; }
      const fm = parseFrontmatter(fs.readFileSync(abs, 'utf8'));
      if (fm.name !== entry) sec.errors.push(`${rel}: frontmatter name must equal "${entry}" (got "${fm.name || ''}")`);
      if (!fm.description) sec.errors.push(`${rel}: frontmatter description is required`);
      else if (fm.description.length > DESCRIPTION_BUDGET) sec.errors.push(`${rel}: description exceeds ${DESCRIPTION_BUDGET} chars`);
    }
  }

  for (const host of HOST_NAMES) {
    const h = HOSTS[host];
    const dir = path.join(root, 'templates/hosts', host);
    if (!fs.existsSync(dir)) continue;
    if (h.commands) {
      const commandDir = path.join(dir, h.commands.dir);
      for (const file of safeFiles(commandDir, h.commands.ext)) {
        const rel = path.relative(root, path.join(commandDir, file)).replace(/\\/g, '/');
        const text = fs.readFileSync(path.join(commandDir, file), 'utf8');
        const fm = parseFrontmatter(text);
        if (!fm.description) sec.errors.push(`${rel}: frontmatter description is required`);
        const base = file.slice(0, -h.commands.ext.length);
        const command = base.startsWith('wf-') ? base.slice(3) : base;
        if (base.startsWith('wf-') && !fs.existsSync(path.join(root, 'templates/engine/.agents/commands', `${command}.md`))) {
          sec.errors.push(`${rel}: engine command .agents/commands/${command}.md not found`);
        }
        if (!text.includes(`.agents/commands/${command}.md`)) {
          sec.errors.push(`${rel}: pointer shell must reference .agents/commands/${command}.md`);
        }
      }
    }
    if (h.agents) {
      const agentDir = path.join(dir, h.agents.dir);
      for (const file of safeFiles(agentDir, h.agents.ext)) {
        const rel = path.relative(root, path.join(agentDir, file)).replace(/\\/g, '/');
        const text = fs.readFileSync(path.join(agentDir, file), 'utf8');
        const fm = parseFrontmatter(text);
        const role = file.slice(0, -h.agents.ext.length);
        // 部分宿主（opencode）以文件名为角色名，frontmatter 不写 name；写了就必须一致。
        if (fm.name && fm.name !== role) sec.errors.push(`${rel}: frontmatter name must equal "${role}" (got "${fm.name}")`);
        if (!fm.description) sec.errors.push(`${rel}: frontmatter description is required`);
        if (!text.includes(`.agents/roles/${role}.md`)) {
          sec.errors.push(`${rel}: agent shell must reference .agents/roles/${role}.md`);
        }
        if (fm.model && !h.agents.modelField) {
          // pi 等宿主在模板里固定模型是刻意行为；只记录，不判红。
          sec.warnings.push(`${rel}: frontmatter sets model but the registry declares no modelField`);
        }
      }
    }
  }
  return sec;
}

function safeDirs(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

// 栈专用技能住在 profile 层（templates/profiles/<stack>/.agents/skills），engine 只放全栈通用技能，
// 因此技能存在性判定要看 engine 与任一 profile（roles 仍只在 engine）。
function skillRoots(root) {
  return [
    path.join(root, 'templates/engine/.agents/skills'),
    ...safeDirs(path.join(root, 'templates/profiles'))
      .map((stack) => path.join(root, 'templates/profiles', stack, '.agents/skills')),
  ];
}

function skillDistributed(root, name) {
  return skillRoots(root).some((dir) => fs.existsSync(path.join(dir, name, 'SKILL.md')));
}

function safeFiles(dir, ext) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(ext))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

function checkI18n(root, result, { external = true } = {}) {
  const sec = section('i18n');
  result.sections.push(sec);
  const localesDir = path.join(root, 'locales');
  const zh = flattenKeys(readJson(path.join(localesDir, 'zh-CN/installer.json')));
  const en = flattenKeys(readJson(path.join(localesDir, 'en/installer.json')));
  for (const key of zh) if (!en.has(key)) sec.errors.push(`locales/en/installer.json: missing key "${key}"`);
  for (const key of en) if (!zh.has(key)) sec.errors.push(`locales/zh-CN/installer.json: missing key "${key}"`);
  if (!external) return sec;
  const tool = path.join(root, 'tools/make-en-host-overrides.mjs');
  if (!fs.existsSync(tool)) return sec;
  const run = spawnSync(process.execPath, [tool, '--check'], { cwd: root, encoding: 'utf8' });
  if (run.status !== 0) {
    const detail = `${run.stdout || ''}${run.stderr || ''}`.trim();
    for (const line of detail.split(/\r?\n/).filter(Boolean)) sec.errors.push(`en overrides: ${line}`);
    if (!detail) sec.errors.push('en host overrides check failed');
  }
  return sec;
}

function checkDefinitions(root, result) {
  const sec = section('definitions');
  result.sections.push(sec);
  let schema;
  try {
    schema = readJson(path.join(root, 'schemas/host.schema.json'));
  } catch (err) {
    sec.errors.push(`schemas/host.schema.json: ${err.message}`);
    return sec;
  }
  const schemaKeys = new Set(Object.keys(schema.properties || {}));
  for (const key of HOST_DEFINITION_KEYS) {
    if (!schemaKeys.has(key)) sec.errors.push(`schemas/host.schema.json: missing property "${key}"`);
  }
  for (const key of schemaKeys) {
    if (!HOST_DEFINITION_KEYS.includes(key)) sec.errors.push(`src/hosts/external.mjs: unknown definition key "${key}"`);
  }
  const formEnum = new Set(schema.properties?.hooks?.properties?.events?.properties?.command?.properties?.form?.enum || []);
  for (const form of HOOK_FORMS) if (!formEnum.has(form)) sec.errors.push(`schemas/host.schema.json: hooks form "${form}" missing`);
  for (const form of formEnum) if (!HOOK_FORMS.includes(form)) sec.errors.push(`src/hosts/external.mjs: hooks form "${form}" missing`);
  const modeEnum = schema.properties?.skills?.properties?.mode?.enum || [];
  for (const mode of SKILL_MODES) if (!modeEnum.includes(mode)) sec.errors.push(`schemas/host.schema.json: skills mode "${mode}" missing`);

  const dirs = new Map();
  for (const host of HOST_NAMES) {
    const h = HOSTS[host];
    if (dirs.has(h.dir)) sec.errors.push(`host ${host}: duplicate dir ${h.dir} (also ${dirs.get(h.dir)})`);
    dirs.set(h.dir, host);
    if (h.templates && !fs.existsSync(h.templates)) sec.errors.push(`host ${host}: templates dir not found: ${h.templates}`);
  }

  const pluginDir = path.join(root, 'hosts');
  if (!fs.existsSync(pluginDir)) return sec;
  const t = makeT('zh-CN');
  for (const file of safeFiles(pluginDir, '.json')) {
    const abs = path.join(pluginDir, file);
    try {
      validateHostDefinition(readJson(abs), abs, t);
    } catch (err) {
      sec.errors.push(`${path.relative(root, abs).replace(/\\/g, '/')}: ${err.message}`);
    }
  }
  return sec;
}

function collectRefs(text, pattern) {
  const out = new Set();
  for (const match of String(text).matchAll(pattern)) out.add(match[1]);
  return out;
}

// §1c 阶段装载表用裸技能名（`grilling`）而不是路径引用，渲染矩阵的路径正则看不见它。
// 这里单独解析装载表：表里「进入即装载」的每个技能/角色必须真的随包分发。
const STAGE_TABLE_HEADERS = [['阶段', '进入即装载'], ['Stage', 'Load on entry']];

function stageLoadTokens(text) {
  const lines = String(text).split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const cells = lines[i].split('|').map((cell) => cell.trim());
    if (!STAGE_TABLE_HEADERS.some(([a, b]) => cells.includes(a) && cells.includes(b))) continue;
    const tokens = new Set();
    for (let j = i + 1; j < lines.length; j += 1) {
      const line = lines[j].trim();
      // 条件块标记行对装载表透明：跳过后继续扫表，标记之后的装载行不丢覆盖。
      if (/^<!--\s*flow-kit:(?:if|endif)\b/.test(line)) continue;
      if (!line.startsWith('|')) break;
      const cols = line.split('|').slice(1, -1).map((cell) => cell.trim());
      if (cols.length < 2 || /^[-:\s]+$/.test(cols[0])) continue;
      for (const [, token] of cols[1].matchAll(/`([^`]+)`/g)) {
        if (/^[a-z0-9][a-z0-9-]*$/.test(token)) tokens.add(token);
      }
    }
    return tokens;
  }
  return null;
}

function checkStageSkills(root, result) {
  const sec = section('stage-skills');
  result.sections.push(sec);
  const sources = [
    ['templates/engine/.agents/commands/new-task.md', true],
    ['locales/en/overrides/.agents/commands/new-task.md', false],
  ];
  for (const [rel, required] of sources) {
    const abs = path.join(root, rel);
    if (!fs.existsSync(abs)) {
      if (required) sec.errors.push(`${rel}: file not found`);
      continue;
    }
    const tokens = stageLoadTokens(fs.readFileSync(abs, 'utf8'));
    if (!tokens) {
      sec.errors.push(`${rel}: §1c stage loading table not found`);
      continue;
    }
    for (const token of tokens) {
      const role = path.join(root, 'templates/engine/.agents/roles', `${token}.md`);
      if (skillDistributed(root, token) || fs.existsSync(role)) continue;
      sec.errors.push(`${rel}: stage table loads "${token}" but neither .agents/skills/${token}/SKILL.md nor .agents/roles/${token}.md is distributed`);
    }
  }
  return sec;
}

function checkRender(root, result) {
  const sec = section('render');
  result.sections.push(sec);
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-kit-lint-'));
  const kitVersion = readKitVersion();
  const installedAt = '2026-01-01T00:00:00.000Z';
  try {
    for (const lang of LANGUAGES) {
      for (const tier of TIERS) {
        let plan;
        try {
          plan = buildPlan({
            target,
            hosts: HOST_NAMES,
            lang,
            stack: 'node',
            projectName: 'lint',
            categories: null,
            tier,
            hardened: tier === 'enterprise',
          });
        } catch (err) {
          sec.errors.push(`[${lang}/${tier}] buildPlan failed: ${err.message}`);
          continue;
        }
        const vars = buildVars({
          target, projectName: 'lint', stack: 'node', language: lang,
          hosts: HOST_NAMES, kitVersion, installedAt, tier,
        });
        const state = { commands: new Set(), skills: new Set(), roles: new Set() };
        for (const entry of plan.entries) {
          const label = `[${lang}/${tier}] ${entry.targetRel}`;
          if (isRuntimeEnginePath(entry.targetRel)) {
            sec.errors.push(`${label}: installation surface contains a runtime engine path`);
            continue;
          }
          let text;
          try {
            text = readPlanEntry(entry, vars);
          } catch (err) {
            sec.errors.push(`${label}: render failed: ${err.message}`);
            continue;
          }
          if (text == null) {
            if (entry.kind === 'file' || entry.kind === 'generated') sec.errors.push(`${label}: rendered null`);
            continue;
          }
          // `.gitkeep` 等占位文件本来就是空文件。
          if (!text.trim() && entry.kind === 'file' && !/\.gitkeep$/.test(entry.targetRel)) {
            sec.errors.push(`${label}: rendered empty text`);
            continue;
          }
          for (const [, key] of text.matchAll(/\{\{(\w+)\}\}/g)) {
            if (!RUNTIME_PLACEHOLDERS.has(key)) sec.errors.push(`${label}: unresolved placeholder {{${key}}}`);
          }
          if (entry.targetRel.endsWith('.json')) {
            try {
              JSON.parse(text);
            } catch (err) {
              sec.errors.push(`${label}: invalid JSON (${err.message.split('\n')[0]})`);
            }
          }
          // 安装面里的代码不得直接执行项目内运行时副本（R5-1b：运行时随包，项目只留声明面）。
          const isCode = /\.(?:cjs|mjs|js|ts)$/.test(entry.targetRel) || entry.targetRel.startsWith('.githooks/');
          if (isCode && /\bnode\b[^\n]{0,40}\.agents\/(?:scripts|hooks|tests)\//.test(text)) {
            sec.errors.push(`${label}: code invokes a project-local runtime path; use flow-kit run/hook`);
          }
          for (const name of collectRefs(text, /\bflow-kit\s+run\s+([A-Za-z0-9][A-Za-z0-9._-]*)/g)) {
            try {
              resolveRuntimeScript(name, RUNTIME_SCRIPTS);
            } catch {
              sec.errors.push(`${label}: flow-kit run ${name} does not resolve to a package script`);
            }
          }
          for (const name of collectRefs(text, /\bflow-kit\s+hook\s+([A-Za-z0-9][A-Za-z0-9._-]*)/g)) {
            if (PROJECT_HOOKS.has(name)) continue;
            try {
              resolveRuntimeHook(name, RUNTIME_HOOKS);
            } catch {
              sec.errors.push(`${label}: flow-kit hook ${name} does not resolve to a package hook`);
            }
          }
          for (const name of collectRefs(text, /\.agents\/skills\/([a-z0-9][a-z0-9-]*)/g)) state.skills.add(name);
          for (const name of collectRefs(text, /\.agents\/commands\/([a-z0-9][a-z0-9-]*)\.md/g)) state.commands.add(name);
          for (const name of collectRefs(text, /\.agents\/roles\/([a-z0-9][a-z0-9-]*)\.md/g)) state.roles.add(name);
        }
        for (const name of state.skills) {
          if (!skillDistributed(root, name)) {
            sec.errors.push(`[${lang}/${tier}] reference to missing skill .agents/skills/${name}`);
          }
        }
        for (const name of state.commands) {
          if (!fs.existsSync(path.join(root, 'templates/engine/.agents/commands', `${name}.md`))) {
            sec.errors.push(`[${lang}/${tier}] reference to missing command .agents/commands/${name}.md`);
          }
        }
        for (const name of state.roles) {
          if (!fs.existsSync(path.join(root, 'templates/engine/.agents/roles', `${name}.md`))) {
            sec.errors.push(`[${lang}/${tier}] reference to missing role .agents/roles/${name}.md`);
          }
        }
        if (!plan.entries.length) sec.errors.push(`[${lang}/${tier}] plan is empty`);
      }
    }
  } finally {
    fs.rmSync(target, { recursive: true, force: true });
  }
  return sec;
}

// 引用闭包纯逻辑：Markdown 源里指向“本组合未安装目标”的引用记一条错误。
// needles 为全集中不在本组合计划内的目标（字符串或 { rel, skillName }）；非 .md 源不查。
export function checkReferenceClosure({ sources, needles, label }) {
  const wanted = [...needles].map((item) => (typeof item === 'string' ? referenceNeedle(item) : item));
  const mdSources = [...sources].filter((source) => source.rel.endsWith('.md'));
  const refsByTarget = scanReferences(mdSources, wanted);
  const errors = [];
  for (const [targetRel, refs] of refsByTarget) {
    const linesBySource = new Map();
    for (const ref of refs) {
      const cut = ref.lastIndexOf(':');
      const sourceRel = ref.slice(0, cut);
      if (!linesBySource.has(sourceRel)) linesBySource.set(sourceRel, []);
      linesBySource.get(sourceRel).push(ref.slice(cut + 1));
    }
    const pack = packForPath(targetRel);
    const reason = pack || '未纳入计划';
    for (const [sourceRel, lines] of linesBySource) {
      errors.push(`[${label}] ${sourceRel} → ${targetRel}（未安装：${reason}）@ ${lines.join(',')}`);
    }
  }
  return errors;
}

// 组合矩阵：standard 覆盖无包/全包及每个单包；lean/enterprise 覆盖无包与全包。
function closurePackSets(tier) {
  if (tier === 'standard') return [[], [...PACKS], ...PACKS.map((pack) => [pack])];
  return [[], [...PACKS]];
}

function checkClosure(root, result) {
  const sec = section('closure');
  result.sections.push(sec);
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-kit-lint-'));
  const kitVersion = readKitVersion();
  const installedAt = '2026-01-01T00:00:00.000Z';
  try {
    for (const lang of LANGUAGES) {
      const allTargets = listAllInstallableTargets({ lang });
      for (const tier of TIERS) {
        for (const packs of closurePackSets(tier)) {
          const label = `${lang}/${tier}/${packs.length ? packs.join(',') : 'none'}`;
          let plan;
          try {
            plan = buildPlan({
              target,
              hosts: HOST_NAMES,
              lang,
              stack: 'node',
              projectName: 'lint',
              categories: null,
              tier,
              packs,
              hardened: tier === 'enterprise',
            });
          } catch (err) {
            sec.errors.push(`[${label}] buildPlan failed: ${err.message}`);
            continue;
          }
          const vars = buildVars({
            target, projectName: 'lint', stack: 'node', language: lang,
            hosts: HOST_NAMES, kitVersion, installedAt, tier, packs,
          });
          const installed = new Set(plan.entries.map((entry) => String(entry.targetRel).replace(/\\/g, '/')));
          const needles = allTargets.filter((rel) => !installed.has(rel));
          const sources = [];
          for (const entry of plan.entries) {
            if (!entry.targetRel.endsWith('.md')) continue;
            let text;
            try {
              text = readPlanEntry(entry, vars);
            } catch (err) {
              sec.errors.push(`[${label}] ${entry.targetRel}: render failed: ${err.message}`);
              continue;
            }
            if (text == null) continue;
            sources.push({ rel: String(entry.targetRel).replace(/\\/g, '/'), text });
          }
          sec.errors.push(...checkReferenceClosure({ sources, needles, label }));
        }
      }
    }
  } finally {
    fs.rmSync(target, { recursive: true, force: true });
  }
  return sec;
}

// 条件标记只允许出现在 `.md` 模板里：`.md` 校验语法，其他文本出现标记行即报错。
const DIRECTIVE_MARKER_RE = /<!--\s*flow-kit:(?:if|endif)\b/;

function checkDirectives(root, result) {
  const sec = section('directives');
  result.sections.push(sec);
  for (const base of ['templates', 'locales/en/overrides']) {
    const dir = path.join(root, base);
    for (const rel of walk(dir)) {
      const label = `${base}/${rel}`;
      const text = fs.readFileSync(path.join(dir, rel), 'utf8');
      if (!rel.endsWith('.md')) {
        const lineNo = text.split('\n').findIndex((line) => DIRECTIVE_MARKER_RE.test(line));
        if (lineNo >= 0) sec.errors.push(`${label}: 条件标记只允许出现在 .md 文件中（第 ${lineNo + 1} 行）`);
        continue;
      }
      for (const error of parseDirectives(text).errors) sec.errors.push(`${label}: ${error}`);
    }
  }
  return sec;
}

export function runLint({ root = DEFAULT_ROOT, external = true, checks = ['definitions', 'frontmatter', 'stage-skills', 'i18n', 'render', 'closure', 'directives'] } = {}) {
  const result = { root, ok: false, sections: [] };
  if (checks.includes('definitions')) checkDefinitions(root, result);
  if (checks.includes('frontmatter')) checkFrontmatter(root, result);
  if (checks.includes('stage-skills')) checkStageSkills(root, result);
  if (checks.includes('i18n')) checkI18n(root, result, { external });
  if (checks.includes('render')) checkRender(root, result);
  if (checks.includes('closure')) checkClosure(root, result);
  if (checks.includes('directives')) checkDirectives(root, result);
  result.ok = result.sections.every((sec) => sec.errors.length === 0);
  return result;
}

function printReport(result) {
  for (const sec of result.sections) {
    const mark = sec.errors.length ? 'FAIL' : 'ok';
    const warn = sec.warnings.length ? `, ${sec.warnings.length} warning(s)` : '';
    console.log(`[lint] ${mark} ${sec.name}${warn}`);
    for (const warning of sec.warnings) console.log(`  warn: ${warning}`);
    for (const error of sec.errors) console.error(`  error: ${error}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseToolArgs(process.argv.slice(2), {
    defaults: { check: null, json: false, 'no-overrides': false },
    booleans: ['json', 'no-overrides'],
    values: ['check'],
    unknown: 'ignore',
    positional: 'ignore',
    missingValue: 'ignore',
  });
  // --check <a,b>：只跑指定检查面；缺省跑默认检查面。
  const checks = opts.check == null
    ? null
    : String(opts.check).split(',').map((name) => name.trim()).filter(Boolean);
  const result = runLint({
    external: !opts['no-overrides'],
    ...(checks && checks.length ? { checks } : {}),
  });
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    printReport(result);
    const errors = result.sections.reduce((sum, sec) => sum + sec.errors.length, 0);
    console.log(result.ok ? `[lint] ok（${result.sections.length} 个检查面）` : `[lint] failed（${errors} 个错误）`);
  }
  process.exit(result.ok ? 0 : 1);
}
