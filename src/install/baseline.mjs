import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { writeAtomicSync } from './atomic.mjs';
import { hashText, mergeThreeWay as kernelMergeThreeWay } from '../kernel/index.mjs';
import { MANIFEST_REL } from './manifest.mjs';

// 基线留存：保存上次由工具写入的文本内容，供升级时做三方合并。
// 目录默认被 .gitignore 忽略（.agents/.kit/）；可用 --no-baseline 关闭。
export const BASELINE_DIR = '.agents/.kit/baseline';

const BINARY_EXT = new Set(['.exe', '.png', '.jpg', '.jpeg', '.gif', '.ico', '.ttf', '.woff', '.woff2', '.zip', '.gz', '.pdf']);

export function isBinaryPath(rel) {
  return BINARY_EXT.has(path.extname(String(rel)).toLowerCase());
}

export function baselinePath(target, rel) {
  return path.join(target, BASELINE_DIR, ...String(rel).replace(/\\/g, '/').split('/'));
}

export function readBaseline(target, rel) {
  try {
    return fs.readFileSync(baselinePath(target, rel), 'utf8');
  } catch {
    return null;
  }
}

export function writeBaseline(target, rel, text) {
  if (isBinaryPath(rel)) return false;
  writeAtomicSync(baselinePath(target, rel), text);
  return true;
}

export function removeBaseline(target, rel) {
  const abs = baselinePath(target, rel);
  try {
    fs.rmSync(abs, { force: true });
  } catch {
    return false;
  }
  // 向上清理空目录，止于 .agents/.kit 目录。
  const root = path.join(target, BASELINE_DIR);
  let dir = path.dirname(abs);
  while (dir.startsWith(root) && dir !== root) {
    try {
      if (fs.readdirSync(dir).length) break;
      fs.rmdirSync(dir);
    } catch {
      break;
    }
    dir = path.dirname(dir);
  }
  return true;
}

export function listBaselines(target) {
  const root = path.join(target, BASELINE_DIR);
  const out = [];
  const walk = (abs, rel) => {
    let entries;
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const childAbs = path.join(abs, entry.name);
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(childAbs, childRel);
      else if (entry.isFile()) out.push(childRel);
    }
  };
  walk(root, '');
  return out.sort();
}

// 删除没有对应托管文件的基线；dryRun 只报告不落盘。
export function pruneBaselines(target, keepRels, { dryRun = false } = {}) {
  const keep = keepRels instanceof Set ? keepRels : new Set(keepRels || []);
  const removed = [];
  for (const rel of listBaselines(target)) {
    if (keep.has(rel)) continue;
    removed.push(rel);
    if (!dryRun) removeBaseline(target, rel);
  }
  return removed;
}

// 历史回溯深度上限（每个路径至多看这么多笔提交）：直写版本之后，该文件的每次升级合并 / 用户编辑各一笔。
const GIT_HISTORY_DEPTH = 500;

// 只读 git 调用：非 git 仓 / git 不可用 / 超时 / 超缓冲一律 null，调用方回落冲突保留（fail-closed）。
function gitOut(target, args, options = {}) {
  try {
    const res = spawnSync('git', args, { cwd: target, windowsHide: true, timeout: 30000, maxBuffer: 64 * 1024 * 1024, ...options });
    return res.error || res.status !== 0 ? null : res.stdout;
  } catch {
    return null;
  }
}

// 路径在 HEAD 历史里的各版本正文，新→旧。cat-file --batch 一次取回（不逐版本 spawn）：
// 每条 =「<sha> <type> <size>\n<内容>\n」，size 按字节计，故按 Buffer 切分后再解码。
function gitHistory(target, rel) {
  const revs = gitOut(target, ['log', '--format=%H', '-n', String(GIT_HISTORY_DEPTH), 'HEAD', '--', rel]);
  const list = String(revs || '').split(/\r?\n/).filter(Boolean);
  if (!revs || !list.length) return [];
  const out = gitOut(target, ['cat-file', '--batch'], { input: Buffer.from(`${list.map((rev) => `${rev}:${rel}`).join('\n')}\n`), encoding: 'buffer' });
  if (!out) return [];
  const bodies = [];
  let pos = 0;
  for (let i = 0; i < list.length; i += 1) {
    const eol = out.indexOf(10, pos);
    const size = eol < 0 ? null : /^[0-9a-f]+ \S+ (\d+)$/.exec(out.subarray(pos, eol).toString('utf8'));
    if (!size) break;
    const start = eol + 1;
    bodies.push(out.subarray(start, start + Number(size[1])).toString('utf8'));
    pos = start + Number(size[1]) + 1;
  }
  return bodies;
}

/**
 * 基线文本缺失时，从目标仓 git 历史找回工具写入的原文作三方合并的 base（issue #102）。
 * 基线目录被 .gitignore 忽略——旧装户 / fresh clone / git clean -fdx 后整目录消失，无 base 就永远
 * 落「已安装后被修改，跳过」。manifest.files[rel] 记录的是模板侧文本的哈希（三方合并后也是），所以
 * 「历史各版本里哈希命中的正文」就是工具原文：命中集 = 当前 manifest 哈希 ∪ 历次 manifest 为该文件
 * 记录过的哈希。任一历史原文都可作 base：它与磁盘 / 新模板之间的模板差异是两侧相同改动，与其它改动
 * 不相邻时干净合并。新→旧取第一条命中（离磁盘最近）。
 * 不以磁盘现文充基线：那会把用户改动烘进 base，下一轮 base === ours，合并直接取新模板、抹掉用户内容。
 * 找不到（非 git 仓 / 原文从未提交 / 浅克隆 / git 不可用）→ null，调用方维持冲突保留。
 */
export function recoverBaseline(target, rel, managedHash) {
  const toolHashes = new Set([managedHash]);
  for (const text of gitHistory(target, MANIFEST_REL)) {
    try {
      const hash = JSON.parse(text)?.files?.[rel];
      if (typeof hash === 'string') toolHashes.add(hash);
    } catch {
      // 历史上的 manifest 不是合法 JSON：该版本不提供哈希
    }
  }
  return gitHistory(target, rel).find((body) => toolHashes.has(hashText(body))) ?? null;
}

// 三方合并单源在 kernel.mergeThreeWay（CRLF 归一、信号退出 unavailable）。
export function mergeThreeWay(input) {
  return kernelMergeThreeWay(input);
}
