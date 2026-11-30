// 运行时解析与子进程助手：运行时根、脚本、hook 适配器的解析与子进程调起。
// 2026-11 收敛：此前 hook.mjs 与 runtime.mjs 各持一份副本，两份漂移
// （.mjs 解析只补在一侧）曾造成阻断已装项目 git commit 的 P0；
// 现两文件共同 import 本模块（相互 import 成环的问题随之消失），
// 消费方一律用这里的导出，禁止再抄副本。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  RUNTIME_ROOT,
  RUNTIME_SCRIPTS,
  RUNTIME_HOOKS,
} from '../install/runtime-paths.mjs';

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function resolveRuntimeRoot({ root, cwd = process.cwd(), env = process.env } = {}) {
  const explicit = root || env.FLOW_KIT_PROJECT_ROOT;
  if (explicit) {
    const abs = path.resolve(explicit);
    if (!fs.existsSync(abs)) {
      const err = new Error(`runtime root not found: ${abs}`);
      err.code = 'TARGET_MISSING';
      throw err;
    }
    return abs;
  }
  let dir = path.resolve(cwd);
  while (true) {
    if (fs.existsSync(path.join(dir, '.agents'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(cwd);
}

export function resolveRuntimeScript(name, dir = RUNTIME_SCRIPTS) {
  const base = String(name || '').replace(/\.mjs$/, '');
  if (!NAME_RE.test(base)) {
    const err = new Error(`invalid runtime script: ${name}`);
    err.code = 'UNKNOWN_SCRIPT';
    throw err;
  }
  const file = path.join(dir, `${base}.mjs`);
  if (!fs.existsSync(file)) {
    const err = new Error(`unknown runtime script: ${base}`);
    err.code = 'UNKNOWN_SCRIPT';
    throw err;
  }
  return file;
}

export function resolveRuntimeHook(name, dir = RUNTIME_HOOKS) {
  const raw = String(name || '');
  const base = raw.replace(/\.(cjs|mjs)$/, '');
  if (!NAME_RE.test(base)) {
    const err = new Error(`invalid runtime hook: ${name}`);
    err.code = 'UNKNOWN_HOOK';
    throw err;
  }
  const candidates = raw.endsWith('.cjs') || raw.endsWith('.mjs')
    ? [path.join(dir, raw)]
    : [path.join(dir, `${base}.cjs`), path.join(dir, `${base}.mjs`)];
  const file = candidates.find((candidate) => fs.existsSync(candidate));
  if (!file) {
    const err = new Error(`unknown runtime hook: ${base}`);
    err.code = 'UNKNOWN_HOOK';
    throw err;
  }
  return file;
}

export function listRuntime(dir, ext) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(ext) && !entry.name.endsWith('.test.mjs'))
    .map((entry) => entry.name.slice(0, -ext.length))
    .sort();
}

// 子进程环境单源：dispatch（runChild）与 hook test 共用，避免注入变量漂移。
export function runtimeEnv(target) {
  return {
    ...process.env,
    FLOW_KIT_PROJECT_ROOT: target,
    FLOW_KIT_RUNTIME_ROOT: RUNTIME_ROOT,
    FLOW_KIT_RUNTIME_SCRIPTS: RUNTIME_SCRIPTS,
    FLOW_KIT_RUNTIME_HOOKS: RUNTIME_HOOKS,
  };
}

export function runChild({ file, target, args }) {
  const result = spawnSync(process.execPath, [file, ...args], {
    cwd: target,
    stdio: 'inherit',
    windowsHide: true,
    env: runtimeEnv(target),
  });
  if (result.error) {
    const err = new Error(`runtime command failed: ${result.error.message}`);
    err.code = 'IO';
    throw err;
  }
  return typeof result.status === 'number' ? result.status : 1;
}

export function parseLang(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--lang' && argv[i + 1]) return String(argv[i + 1]);
    if (arg.startsWith('--lang=')) return arg.slice('--lang='.length);
  }
  return 'zh-CN';
}
