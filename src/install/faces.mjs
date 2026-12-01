/* faces — 项目产品面单源（`.agents/config/project-faces.json`），src/ 侧权威实现。
 *
 * 形状：{ "ui": ["frontend/src/"], "code": ["backend/"], "tests": ["tests/"], "data": ["wiki/数据维护/"] }
 *   数组元素 = 仓库相对路径前缀（正斜杠；目录以 / 结尾；不要绝对路径）。
 * 语义：
 *   - 文件缺失或四个面全空 = 未配置 → 保守全触发（调用方把任何变更都当产品面，不误放行）。
 *   - 配置后：只有列出的前缀算产品面；未列出的路径（文档 / 工具链 / 引擎面）不触发。
 *   - 解析失败 / 形状错误 = fail-closed（throw），不得静默当成未配置。
 * 面含义：ui=界面代码；code=服务端/业务代码；tests=测试；data=schema/数据维护脚本。
 *
 * project-faces.json 缺失时回退读取规则中心（flow-rules.yml / .agents/rules/project.json 等）的
 * faces 配置；默认读取 src/rules 的同源解析器，调用方可经 opts.loadProjectRules 注入。
 */
import fs from 'node:fs';
import path from 'node:path';
import { findProjectRulesFile } from '../rules/load.mjs';
import { readRulesFile } from '../rules/model.mjs';

export const FACES_REL = path.join('.agents', 'config', 'project-faces.json');
export const PRODUCT_KEYS = ['ui', 'code', 'tests', 'data'];

const KEY_ALIASES = {
  ui: ['ui', 'frontend', 'web'],
  code: ['code', 'backend', 'server', 'api'],
  tests: ['tests', 'test'],
  data: ['data', 'db', 'sql'],
};

const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').trim();
const cleanPrefix = (p) => norm(p).replace(/\/?\*{1,2}$/, '');

const hit = (prefix, p) => {
  if (!prefix) return false;
  const clean = cleanPrefix(prefix);
  if (!clean) return true;
  if (p === clean) return true;
  return p.startsWith(clean.endsWith('/') ? clean : `${clean}/`);
};

const empty = () => ({ configured: false, ui: [], code: [], tests: [], data: [] });

/** 默认回退：读规则中心项目层文件的 faces 配置（JSONC / YAML 同源解析）。 */
function readRulesFaces(root) {
  const rel = findProjectRulesFile(root);
  if (!rel) return null;
  return readRulesFile(root, rel);
}

/** 规则中心 faces（别名字段：backend/frontend/server...）→ 四面结构；未声明返回 null。 */
function facesFromRules(projectRules) {
  const faces = projectRules && projectRules.faces;
  if (!faces || typeof faces !== 'object' || Array.isArray(faces)) return null;
  const out = empty();
  for (const [targetKey, aliases] of Object.entries(KEY_ALIASES)) {
    for (const alias of aliases) {
      const raw = faces[alias];
      if (!raw) continue;
      const list = Array.isArray(raw) ? raw : (Array.isArray(raw.paths) ? raw.paths : null);
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (typeof item === 'string' && item.trim()) {
          out[targetKey].push(norm(item));
          out.configured = true;
        }
      }
    }
  }
  return out;
}

/** 读取并校验项目面；文件缺失 = 未配置（configured:false），其余错误一律 throw。 */
export function loadFaces(root = process.env.FLOW_KIT_PROJECT_ROOT || process.cwd(), opts = {}) {
  const file = path.join(root, FACES_REL);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') {
      const loader = typeof opts === 'function'
        ? opts
        : (typeof opts.loadProjectRules === 'function' ? opts.loadProjectRules : readRulesFaces);
      const fromRules = facesFromRules(loader(root));
      if (fromRules && fromRules.configured) return fromRules;
      return empty();
    }
    throw new Error(`project-faces 读取失败：${file}（${e.message}）`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`project-faces JSON 解析失败：${file}（${e.message}）`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('project-faces：顶层必须是对象');
  }
  const out = empty();
  for (const key of PRODUCT_KEYS) {
    const value = parsed[key];
    if (value === undefined) continue;
    if (!Array.isArray(value)) throw new Error(`project-faces：${key} 必须是数组`);
    for (const item of value) {
      if (typeof item !== 'string' || !item.trim()) throw new Error(`project-faces：${key} 只能是非空字符串`);
      if (item.startsWith('/') || /^[A-Za-z]:/.test(item)) {
        throw new Error(`project-faces：${key} 必须是仓库相对前缀（不要绝对路径）：${item}`);
      }
      out[key].push(norm(item));
    }
    if (out[key].length) out.configured = true;
  }
  const unknown = Object.keys(parsed).filter((k) => !PRODUCT_KEYS.includes(k) && !k.startsWith('_'));
  if (unknown.length) {
    throw new Error(`project-faces：未知键 ${unknown.join(', ')}（可用：${PRODUCT_KEYS.join(' / ')}；说明字段用 _note）`);
  }
  return out;
}

/** 路径命中的面名；未命中返回 null。未配置的语义由 isProductPath 承担。 */
export function faceOf(faces, rel, keys = PRODUCT_KEYS) {
  const p = norm(rel);
  for (const key of keys) {
    if (faces[key].some((prefix) => hit(prefix, p))) return key;
  }
  return null;
}

/** 是否产品面：未配置 → 保守 true（全触发）；配置后 → 命中任一指定面。 */
export function isProductPath(faces, rel, keys = PRODUCT_KEYS) {
  if (!faces.configured) return true;
  return faceOf(faces, rel, keys) !== null;
}
