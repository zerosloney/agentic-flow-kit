import fs from 'node:fs';
import path from 'node:path';
import { isObject } from '../kernel/is-object.mjs';
import { KIT_ROOT } from './runtime-paths.mjs';

export { isObject };
// KIT_ROOT 单源在 runtime-paths.mjs（零依赖）；此处 re-export 保持本模块既有导出面。
export { KIT_ROOT };
export const MCP_TEMPLATE = path.join(KIT_ROOT, 'templates', 'mcp', 'servers.json');
export const MCP_PROJECT_REL = '.flow-kit/mcp/servers.json';
export const GUARD_MCP_SERVER_NAME = 'flow-kit-guard';

// Guard 服务端的中性声明：opt-in 安装时由 plan 注入宿主 MCP 配置，不写模板。
export function guardServerDefinition(role = 'coder') {
  return {
    description: 'Mediated write/shell/commit through flow-kit guard (fail-closed, audited).',
    command: 'flow-kit',
    args: ['mcp', 'guard', '--role', String(role || 'coder'), '--target', '.'],
  };
}

function fail(detail) {
  const err = new Error(`invalid MCP server declaration: ${detail}`);
  err.code = 'MCP_CONFIG';
  throw err;
}

// 工具权限策略声明无效时也走同一类错误（退出码 2），便于 install / doctor 统一处理。
export function mcpPolicyFail(detail) {
  const err = new Error(`invalid MCP tool policy declaration: ${detail}`);
  err.code = 'MCP_CONFIG';
  throw err;
}

// 项目级 .flow-kit/mcp/servers.json 优先于模板；两者都是 {"servers": {...}}。
export function readMcpServers(target) {
  const project = path.join(target, MCP_PROJECT_REL);
  const file = fs.existsSync(project) ? project : MCP_TEMPLATE;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (file === MCP_TEMPLATE) return {};
    fail(`${file}: ${err.message}`);
  }
  if (!isObject(parsed?.servers)) fail(`${file}: \`servers\` must be an object`);
  return parsed.servers;
}

export function containerKey(format) {
  if (format === 'opencode') return 'mcp';
  if (format === 'claude') return 'mcpServers';
  fail(`unknown host MCP format: ${format}`);
}

export function compileServer(name, def, format) {
  if (!isObject(def)) fail(`server \`${name}\` must be an object`);
  const env = isObject(def.env) ? def.env : null;
  const headers = isObject(def.headers) ? def.headers : null;
  if (format === 'opencode') {
    if (def.url) {
      return { type: 'remote', url: String(def.url), enabled: true, ...(headers ? { headers } : {}) };
    }
    if (!def.command) fail(`server \`${name}\` needs \`command\` or \`url\``);
    const args = Array.isArray(def.args) ? def.args.map(String) : [];
    return {
      type: 'local',
      command: [String(def.command), ...args],
      enabled: true,
      ...(env ? { environment: env } : {}),
    };
  }
  // Claude Code 的远程 server 使用 http / sse；允许声明覆盖 type。
  if (def.url) return { type: def.type || 'http', url: String(def.url), ...(headers ? { headers } : {}) };
  if (!def.command) fail(`server \`${name}\` needs \`command\` or \`url\``);
  const args = Array.isArray(def.args) ? def.args.map(String) : [];
  return { command: String(def.command), ...(args.length ? { args } : {}), ...(env ? { env } : {}) };
}

// 向已解析的 JSON root 合并缺失的 server（供与 hooks 编译器组合写同一配置文件的场景）。
// 返回 {changed, names}；不覆盖用户已有的同名 server。
export function mergeMcpInto(root, servers, format, { replace = [] } = {}) {
  const key = containerKey(format);
  const force = new Set((replace || []).map(String));
  const existing = root[key];
  if (existing !== undefined && !isObject(existing)) throwContainerShape(key);
  const current = isObject(existing) ? existing : {};
  let changed = false;
  for (const [name, def] of Object.entries(servers || {})) {
    const compiled = compileServer(name, def, format);
    if (!(name in current) || (force.has(name) && JSON.stringify(current[name]) !== JSON.stringify(compiled))) {
      current[name] = compiled;
      changed = true;
    }
  }
  if (changed) root[key] = current;
  return { changed, names: Object.keys(servers || {}) };
}

// 从已解析的 root 摘除托管 server（供与 hooks/permissions 组合清理同一配置文件）。
export function stripMcpFromRoot(root, names, format) {
  let key;
  try {
    key = containerKey(format);
  } catch {
    return { changed: false, removed: [] };
  }
  const current = isObject(root?.[key]) ? root[key] : null;
  if (!current) return { changed: false, removed: [] };
  const removed = (names || []).filter((name) => name in current);
  for (const name of removed) delete current[name];
  if (!Object.keys(current).length) delete root[key];
  return { changed: removed.length > 0, removed };
}

// 幂等合并：只补缺失的同名 server，保留文件里其它键与用户自建 server。
// 文件已是期望状态时原样返回（不重排格式）。JSON 损坏时返回 null，由调用方跳过。
// baseText：宿主静态模板渲染结果（如 Qwen 的 settings.json）；文件不存在时以它为底稿。
export function mergeMcpFile(abs, servers, format, baseText = null, { replace = [] } = {}) {
  const key = containerKey(format);
  const force = new Set((replace || []).map(String));
  const desired = {};
  for (const [name, def] of Object.entries(servers)) desired[name] = compileServer(name, def, format);

  const exists = fs.existsSync(abs);
  const existing = exists ? fs.readFileSync(abs, 'utf8') : '';
  let root = {};
  if (existing.trim()) {
    try {
      root = JSON.parse(existing);
    } catch {
      return null;
    }
    if (!isObject(root)) return null;
  } else if (!exists && typeof baseText === 'string' && baseText.trim()) {
    try {
      root = JSON.parse(baseText);
    } catch {
      root = {};
    }
    if (!isObject(root)) root = {};
  }
  if (!Object.keys(desired).length && !exists) return { text: null, names: [] };

  const current = root[key];
  if (current !== undefined && !isObject(current)) throwContainerShape(key);
  const container = isObject(current) ? current : {};
  let changed = !exists;
  for (const [name, def] of Object.entries(desired)) {
    if (!(name in container) || (force.has(name) && JSON.stringify(container[name]) !== JSON.stringify(def))) {
      container[name] = def;
      changed = true;
    }
  }
  const names = Object.keys(desired);
  if (!changed) return { text: existing, names };
  root[key] = container;
  return { text: `${JSON.stringify(root, null, 2)}\n`, names };
}

function throwContainerShape(key) {
  // 托管容器键被用户占成数组/字符串/null 时 fail-loud，绝不覆盖用户内容
  const err = new Error(`invalid MCP config container: ${key} must be an object`);
  err.code = 'CONFIG_CONTAINER_SHAPE';
  throw err;
}

