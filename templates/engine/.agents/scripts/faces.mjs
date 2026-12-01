#!/usr/bin/env node
/* faces — 项目产品面单源（`.agents/config/project-faces.json`）
 *
 * 实现已上收至 src/install/faces.mjs（权威单源）；本文件保留 ROOT 与 CLI 入口，
 * 供 .githooks / 引擎脚本以 `flow-kit run faces.mjs ...` 调用。
 *
 * 形状：{ "ui": ["frontend/src/"], "code": ["backend/"], "tests": ["tests/"], "data": ["wiki/数据维护/"] }
 *   数组元素 = 仓库相对路径前缀（正斜杠；目录以 / 结尾；不要绝对路径）。
 * 语义：
 *   - 文件缺失或四个面全空 = 未配置 → 保守全触发（调用方把任何变更都当产品面，不误放行）。
 *   - 配置后：只有列出的前缀算产品面；未列出的路径（文档 / 工具链 / 引擎面）不触发。
 *   - 解析失败 / 形状错误 = fail-closed（throw / CLI exit 2），不得静默当成未配置。
 *
 * CLI（供 .githooks 等 shell 面使用）：
 *   flow-kit run faces.mjs --json                      打印解析结果
 *   flow-kit run faces.mjs --check <path...>           命中产品面（或未配置）→ 0；配置后未命中 → 1
 *   flow-kit run faces.mjs --check-staged [--keys k,l] 自查暂存文件（同上退出码）
 *   flow-kit run faces.mjs --face <path>               打印命中的面名（ui/code/tests/data/full/none）
 * 退出码：0 判定成功；1 配置后未命中；2 用法 / 配置错误。
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FACES_REL,
  PRODUCT_KEYS,
  faceOf,
  isProductPath,
  loadFaces as loadFacesCore,
} from '../../../../src/install/faces.mjs';

export { FACES_REL, PRODUCT_KEYS, faceOf, isProductPath };

export const ROOT = process.env.FLOW_KIT_PROJECT_ROOT
  || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** 读取项目面；root 缺省 = 本脚本所在引擎的仓库根（FLOW_KIT_PROJECT_ROOT 优先）。 */
export function loadFaces(root = ROOT, opts) {
  return loadFacesCore(root, opts);
}

const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').trim();

function stagedFiles() {
  const r = spawnSync('git', ['-c', 'core.quotepath=off', 'diff', '--cached', '--name-only', '-z'], {
    cwd: ROOT,
    encoding: 'utf8',
    shell: false,
  });
  if (r.status !== 0) throw new Error(`git diff --cached 失败：${String(r.stderr || '').trim()}`);
  return r.stdout.split('\0').map(norm).filter(Boolean);
}

const isCli = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isCli) {
  const argv = process.argv.slice(2);
  const flagValue = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const keysArg = flagValue('--keys');
  const keys = keysArg ? keysArg.split(',').map((k) => k.trim()).filter(Boolean) : PRODUCT_KEYS;
  const knownKeys = keys.every((k) => PRODUCT_KEYS.includes(k));
  let faces;
  try {
    if (!knownKeys) throw new Error(`--keys 只能取 ${PRODUCT_KEYS.join(' / ')}`);
    faces = loadFaces(ROOT);
  } catch (e) {
    console.error(`faces: ${e.message}`);
    process.exit(2);
  }
  if (argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(faces, null, 2)}\n`);
    process.exit(0);
  }
  const checkIdx = argv.indexOf('--check');
  const faceIdx = argv.indexOf('--face');
  if (checkIdx < 0 && faceIdx < 0 && !argv.includes('--check-staged')) {
    console.error('用法：flow-kit run faces.mjs --json | --check <path...> | --check-staged [--keys k,l] | --face <path>');
    process.exit(2);
  }
  let files;
  if (argv.includes('--check-staged')) {
    try { files = stagedFiles(); } catch (e) { console.error(`faces: ${e.message}`); process.exit(2); }
  } else {
    files = argv.slice((checkIdx >= 0 ? checkIdx : faceIdx) + 1).map(norm).filter(Boolean);
  }
  if (faceIdx >= 0) {
    const target = norm(argv[faceIdx + 1]);
    if (!target) {
      console.error('faces: --face 缺少路径');
      process.exit(2);
    }
    const face = faces.configured ? (faceOf(faces, target, keys) || 'none') : 'full';
    console.log(face);
    process.exit(0);
  }
  if (!faces.configured) {
    console.log('full');
    process.exit(0);
  }
  const hits = files.filter((f) => isProductPath(faces, f, keys));
  if (hits.length) {
    console.log(`hit ${hits[0]}${hits.length > 1 ? ` (+${hits.length - 1})` : ''}`);
    process.exit(0);
  }
  console.log('none');
  process.exit(1);
}
