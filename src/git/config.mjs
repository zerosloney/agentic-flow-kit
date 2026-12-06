import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const HOOKS_PATH = '.githooks';
export const JSONL_UNION_DRIVER = 'flow-kit run git-merge-jsonl %O %A %B';

export function isGitRepo(target) {
  try {
    execFileSync('git', ['-C', target, 'rev-parse', '--git-dir'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export function getConfig(target, key) {
  try {
    return execFileSync('git', ['-C', target, 'config', '--get', key], { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

export function setConfig(target, key, value) {
  execFileSync('git', ['-C', target, 'config', key, value], { stdio: 'ignore' });
}

// 只读本地配置：全局/系统层设的 hooksPath 不是本工具覆盖掉的现场，不在还原范围。
export function readLocalHooksPath(target) {
  try {
    return execFileSync('git', ['-C', target, 'config', '--local', '--get', 'core.hooksPath'], { encoding: 'utf8' }).trim() || null;
  } catch {
    return null;
  }
}

export function setLocalHooksPath(target, value) {
  execFileSync('git', ['-C', target, 'config', '--local', 'core.hooksPath', value], { stdio: 'ignore' });
}

// 键不存在时 git --unset 退出码非 0，属预期结果，视为已还原。
export function unsetLocalHooksPath(target) {
  try {
    execFileSync('git', ['-C', target, 'config', '--local', '--unset', 'core.hooksPath'], { stdio: 'ignore' });
  } catch {
    // 键本来就不存在：无需还原
  }
}

/**
 * 解析 .git/config 的 INI 文本（节 + 键 = 值）。
 * 与 git 语义对齐的约束（均已对实测核验）：
 *   - 节名/键名大小写不敏感，`[section "sub"]` 的子节名大小写敏感；
 *   - 同名键后值覆盖前值（等价 `git config --get` 的取值）；
 *   - 行内 `#` / `;` 注释只截断未加引号的值；包裹引号会被剥掉；
 *   - 无 `=` 的裸单词是隐式空值键（`[core]\nbare`）。
 * 任何无法判定的行（含尾部反斜杠续行、带空格/点号的裸键、残缺节头）
 * 会让整份解析失败返回 null——git 对这些同样 fatal，调用方必须回退子进程路径。
 * CRLF / 孤立 CR / BOM 均按行切分容忍。
 */
function parseGitConfigIni(text) {
  if (text == null) return null;
  const map = new Map();
  let section = null;
  for (const raw of String(text).replace(/^\uFEFF/, '').split(/\r\n|\r|\n/)) {
    if (raw.endsWith('\\')) return null;
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const sec = /^\[([^\]]*)\]$/.exec(line);
    if (sec) {
      const inner = sec[1].trim();
      const q = inner.indexOf('"');
      if (q === -1) {
        if (inner === '' || /[ =]/.test(inner)) return null;
        section = inner.toLowerCase();
      } else {
        const sub = inner.slice(q + 1, -1);
        if (sub.includes('"')) return null;
        section = `${inner.slice(0, q).trim().toLowerCase()}.${sub}`;
      }
      continue;
    }
    if (line.startsWith('[')) return null;
    const eq = line.indexOf('=');
    let name;
    let value;
    if (eq >= 0) {
      name = line.slice(0, eq).trim().toLowerCase();
      value = line.slice(eq + 1).trim();
    } else {
      name = line.toLowerCase();
      value = '';
    }
    if (!/^[a-z0-9-]+$/.test(name)) return null;
    if (section === null) return null; // 节头之前出现的键行：git 视为 fatal
    if (value && !value.startsWith('"')) {
      const cut = value.search(/[#;]/);
      if (cut >= 0) value = value.slice(0, cut).trim();
    }
    if (value.length > 1 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    map.set(`${section}.${name}`, value);
  }
  return map;
}

/** facts 查表：节/键名小写，`section.subsection.key` 的子节名保持原样。 */
function lookupIni(map, key) {
  const parts = key.split('.');
  const name = parts.pop().toLowerCase();
  if (parts.length === 2) return map.get(`${parts[0].toLowerCase()}.${parts[1]}.${name}`) ?? null;
  return map.get(`${parts.join('.').toLowerCase()}.${name}`) ?? null;
}

/**
 * 纯 fs 读取本地 git 事实（doctor 的零子进程路径）。
 * 只覆盖标准布局（target/.git 为目录）；`git -C target` 的向上找仓、`.git` 文件
 * （worktree / submodule）、GIT_DIR 环境变量等布局一律不在此判定，调用方回退子进程 getters。
 * 返回：
 *   { gitRepo: true, config: { 'core.hooksPath': string|null, ... } } —— config 值为 null 表示
 *     本地文件未定义该键（全局/系统层仍可能给出值，需要时用 getConfig 子进程核对合并视图）；
 *   { gitRepo: false, config: {} } —— 不是标准布局，gitRepo 的最终判定交回 isGitRepo。
 * config 键集合为 doctor 实际读取的闭集，避免把无关键卷进 diff。
 */
export function readLocalGitFacts(target, keys = ['core.hooksPath', 'merge.ours.driver', 'merge.jsonl-union.driver']) {
  const dotGit = path.join(target, '.git');
  let st = null;
  try {
    st = fs.statSync(dotGit);
  } catch {
    return { gitRepo: false, config: {} };
  }
  if (!st.isDirectory()) return { gitRepo: false, config: {} };
  // rev-parse 判定有效仓的最小要件：HEAD + objects/ + refs/（config 缺失不影响）。
  let layoutOk = false;
  try {
    layoutOk = fs.statSync(path.join(dotGit, 'HEAD')).isFile()
      && fs.statSync(path.join(dotGit, 'objects')).isDirectory()
      && fs.statSync(path.join(dotGit, 'refs')).isDirectory();
  } catch {
    return { gitRepo: false, config: {} };
  }
  if (!layoutOk) return { gitRepo: false, config: {} };
  let ini = null;
  try {
    ini = parseGitConfigIni(fs.readFileSync(path.join(dotGit, 'config'), 'utf8'));
  } catch {
    ini = null; // config 文件缺失：键全部按本地未定义处理
  }
  if (ini === null) return { gitRepo: false, config: {} }; // 非法配置行：git 整仓 fatal，交回子进程
  const config = {};
  for (const key of keys) config[key] = lookupIni(ini, key);
  return { gitRepo: true, config };
}

export function configureGit(target) {
  setConfig(target, 'core.hooksPath', HOOKS_PATH);
  setConfig(target, 'merge.ours.driver', 'true');
  setConfig(target, 'merge.jsonl-union.driver', JSONL_UNION_DRIVER);
}

/**
 * doctor 的 git 门禁体检。facts 为 readLocalGitFacts 的返回值（可选）：
 *   - 标准布局且键本地有值 → 零子进程取值；
 *   - 键本地未定义（值 null）→ 回退 getConfig，保留 git 的「本地缺失但全局/系统层有值」
 *     合并视图语义，输出与不传 facts 完全一致；
 *   - facts 不可用（gitRepo false）→ 整体走原有 spawn 路径。
 */
export function doctorGit(target, facts = null) {
  const checks = [];
  const usable = facts && facts.gitRepo;
  const resolve = (key) => {
    if (!usable) return getConfig(target, key);
    const local = facts.config[key];
    return local == null ? getConfig(target, key) : local;
  };
  if (!usable && !isGitRepo(target)) {
    checks.push({ ok: false, name: 'git repository', detail: '目标不是 git 仓库，无法配置/校验 git 门禁' });
    return checks;
  }
  const hooks = resolve('core.hooksPath');
  checks.push({
    ok: hooks === HOOKS_PATH,
    name: 'core.hooksPath',
    detail: hooks || '未配置',
    fix: `git -C "${target}" config core.hooksPath ${HOOKS_PATH}`,
  });
  const ours = resolve('merge.ours.driver');
  checks.push({
    ok: ours === 'true',
    name: 'merge.ours.driver',
    detail: ours || '未配置',
    fix: `git -C "${target}" config merge.ours.driver true`,
  });
  const jsonl = resolve('merge.jsonl-union.driver');
  checks.push({
    ok: jsonl === JSONL_UNION_DRIVER,
    name: 'merge.jsonl-union.driver',
    detail: jsonl || '未配置',
    fix: `git -C "${target}" config merge.jsonl-union.driver "${JSONL_UNION_DRIVER}"`,
  });
  return checks;
}
