// 引用扫描共享模块：prune 的入站引用判定与 lint 的引用闭包检查共用同一套“路径 -> 针”口径。
// 二进制/超大文件不读，避免把压缩包等误当文本；引用位置最多列 5 个。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const REF_SKIP_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.ico', '.pdf', '.zip', '.gz', '.tar',
  '.woff', '.woff2', '.ttf', '.eot', '.mp4', '.class', '.dll', '.exe',
]);
const REF_MAX_BYTES = 2 * 1024 * 1024;
const REF_NUL_CHECK_BYTES = 8000;
export const REF_LIST_LIMIT = 5;
// 任一层 skills/<name>/SKILL.md 的孤儿可按反引号裸技能名匹配。
const SKILL_PATH_RE = /(?:^|\/)skills\/([^/]+)\/SKILL\.md$/;

// 目标路径归一为引用针：统一正斜杠；技能路径附带可匹配的裸技能名。
export function referenceNeedle(targetRel) {
  const rel = String(targetRel).replace(/\\/g, '/');
  const match = rel.match(SKILL_PATH_RE);
  return { rel, skillName: match ? match[1] : null };
}

// 返回文本中第一个命中位置（完整路径或反引号裸技能名），无命中返回 null。
export function findReference(text, needle) {
  const index = findReferenceIndex(text, needle.rel, needle.skillName);
  return index === -1 ? null : { index, line: lineOf(text, index) };
}

// 单遍扫描：源文件只遍历一次，一次检查全部针；返回 Map<targetRel, `文件:行号`[]>。
export function scanReferences(sources, needles) {
  const wanted = [];
  const seen = new Set();
  for (const item of needles) {
    const needle = typeof item === 'string' ? referenceNeedle(item) : item;
    if (seen.has(needle.rel)) continue;
    seen.add(needle.rel);
    wanted.push(needle);
  }
  const refsByNeedle = new Map(wanted.map((needle) => [needle.rel, []]));
  for (const source of sources) {
    for (const needle of wanted) {
      const hit = findReference(source.text, needle);
      if (hit) refsByNeedle.get(needle.rel).push(`${source.rel}:${hit.line}`);
    }
  }
  return refsByNeedle;
}

// 列出引用方候选：git 已跟踪 + 未跟踪但未被忽略；非 git 仓库回退为递归遍历。
export function listRepoTextFiles(target) {
  const r = spawnSync(
    'git',
    ['-c', 'core.quotepath=off', 'ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { cwd: target, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  if (r.status === 0 && r.stdout) {
    return [...new Set(r.stdout.split('\0').map((s) => s.replace(/\\/g, '/')).filter(Boolean))];
  }
  const out = [];
  walkReferenceFiles(target, '', out);
  return out;
}

function walkReferenceFiles(dir, rel, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      walkReferenceFiles(path.join(dir, entry.name), childRel, out);
    } else if (entry.isFile()) {
      out.push(childRel);
    }
  }
}

export function shouldSkipReferenceFile(target, rel) {
  if (REF_SKIP_EXT.has(path.extname(rel).toLowerCase())) return true;
  try {
    return fs.statSync(path.join(target, rel)).size > REF_MAX_BYTES;
  } catch {
    return true;
  }
}

// 读文件文本；前 8000 字节含 NUL 视为二进制，返回 null。
export function readReferenceText(target, rel) {
  const buf = fs.readFileSync(path.join(target, rel));
  if (buf.subarray(0, REF_NUL_CHECK_BYTES).includes(0)) return null;
  return buf.toString('utf8');
}

// 返回文本中第一个命中位置（完整路径或反引号裸技能名），无命中返回 -1。
function findReferenceIndex(text, rel, skillName) {
  let best = text.indexOf(rel);
  if (skillName) {
    const idx = text.indexOf(`\`${skillName}\``);
    if (idx !== -1 && (best === -1 || idx < best)) best = idx;
  }
  return best;
}

function lineOf(text, index) {
  return text.slice(0, index).split('\n').length;
}

// prune 现用形态：枚举仓内文件，排除目标自身与指定路径，一次扫描全部待删目标。
export function scanInboundReferences(target, targetRels, { exclude = [] } = {}) {
  const wanted = [...targetRels].map((targetRel) => referenceNeedle(targetRel));
  const own = new Set(wanted.map((needle) => needle.rel));
  for (const rel of exclude) own.add(String(rel).replace(/\\/g, '/'));
  return scanReferences(referenceSources(target, own), wanted);
}

function* referenceSources(target, excluded) {
  for (const rel of listRepoTextFiles(target)) {
    // 排除目标自身与显式排除路径；manifest 记录全部托管路径，自身不算引用来源。
    if (excluded.has(rel)) continue;
    // 与回退遍历一致：node_modules 下的文件不作为引用来源。
    if (rel.split('/').includes('node_modules')) continue;
    if (shouldSkipReferenceFile(target, rel)) continue;
    let text;
    try {
      text = readReferenceText(target, rel);
    } catch {
      continue;
    }
    if (text == null) continue;
    yield { rel, text };
  }
}

// 最多列出 5 个 `文件:行号`；超出只报文件总数。
export function formatReferences(t, refs) {
  const shown = refs.slice(0, REF_LIST_LIMIT).join(', ');
  if (refs.length <= REF_LIST_LIMIT) return shown;
  return `${shown} ${t('prune.referencedMore', { count: refs.length })}`;
}
