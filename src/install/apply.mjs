import fs from 'node:fs';
import path from 'node:path';
import { render } from '../render/tokens.mjs';
import { setField } from './frontmatter.mjs';
import { sha256Text } from './manifest.mjs';
import { isBinaryPath, mergeThreeWay, readBaseline, recoverBaseline, writeBaseline } from './baseline.mjs';
import { ensureModeSync, writeAtomicSync } from './atomic.mjs';
import { countDiscardableLines, derivedModeOf, detectAnchorTextOverwritten, inspectWholeDerived } from './derived.mjs';
import { mergeCiFile } from './ci-adopt.mjs';

export const GITATTR_BEGIN = '# >>> agentic-flow-kit gitattributes';
export const GITATTR_END = '# <<< agentic-flow-kit gitattributes';
export const GITIGNORE_BEGIN = '# >>> agentic-flow-kit ignores';
export const GITIGNORE_END = '# <<< agentic-flow-kit ignores';

const BINARY_EXT = new Set(['.exe', '.png', '.jpg', '.jpeg', '.gif', '.ico', '.ttf', '.woff', '.woff2', '.zip', '.gz', '.pdf']);
// git 在 POSIX 上只执行带 x 位的 hook：.githooks 下的文件落盘后统一补 0o755。
const HOOK_REL = /^\.githooks\//;
const HOOK_MODE = 0o755;

function isBinary(file) {
  return BINARY_EXT.has(path.extname(file).toLowerCase());
}

function readText(abs) {
  return fs.readFileSync(abs, 'utf8');
}

function eolOf(text) {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

// 幂等去重（issue #68）：块外用户已有的行（trim 后比较，注释行同口径）不再写进托管块。
export function dedupeMergeBlock(block, existing, begin, end) {
  const beginIdx = existing.indexOf(begin);
  const endIdx = existing.indexOf(end);
  const outside = beginIdx >= 0 && endIdx > beginIdx
    ? existing.slice(0, beginIdx) + existing.slice(endIdx + end.length)
    : existing;
  const seen = new Set(
    outside
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean),
  );
  const lines = block.split('\n');
  return lines
    .filter((line, i) => i === 0 || i >= lines.length - 2 || !line.trim() || !seen.has(line.trim()))
    .join('\n');
}

// 块体（不含 begin/end 标记与尾换行）：去重后按文件 EOL 归一化。
function blockBody(block, existing, begin, end, eol) {
  const deduped = dedupeMergeBlock(block, existing, begin, end);
  const stripped = deduped.endsWith('\n') ? deduped.slice(0, -1) : deduped;
  return stripped.replace(/\r?\n/g, eol);
}

// 替换路径拼接：块体无尾换行；块后只剩换行（或为空）时收敛为单个 eol，EOF 不再累积空行。
function spliceBlock(existing, body, beginIdx, endIdx, end, eol) {
  let post = existing.slice(endIdx + end.length);
  if (!post || /^(?:\r?\n)+$/.test(post)) post = eol;
  return existing.slice(0, beginIdx) + body + post;
}

function mergeBlock(existing, block, begin, end) {
  const eol = eolOf(existing);
  const body = blockBody(block, existing, begin, end, eol);
  const beginIdx = existing.indexOf(begin);
  const endIdx = existing.indexOf(end);
  if (beginIdx >= 0 && endIdx > beginIdx) {
    return spliceBlock(existing, body, beginIdx, endIdx, end, eol);
  }
  const sep = existing.length && !existing.endsWith(eol) ? eol : '';
  const gap = existing.length ? eol : '';
  return `${existing}${sep}${gap}${body}${eol}`;
}

export function readPlanEntry(entry, vars) {
  let text;
  if (typeof entry.getText === 'function') {
    text = entry.getText(vars);
  } else {
    if (!entry.srcAbs || isBinary(entry.srcAbs)) return null;
    text = render(readText(entry.srcAbs), vars);
  }

  // 模型注入必须在语言覆盖/渲染之后：manifest 记录的是最终文本哈希。
  if (entry.modelField && entry.modelRole && typeof entry.modelValue === 'string') {
    const value = entry.modelValue.trim();
    if (value && (value !== 'inherit' || entry.modelInherit)) {
      text = setField(text, entry.modelField, value);
    }
  }
  return text;
}

/**
 * 只读诊断路径的渲染（diff/explain/adopt/remove-host）：容器形态异常（CONFIG_CONTAINER_SHAPE）
 * 只代表"预期值不可得"，由调用方按 user-modified / 跳过处理；其余错误照常抛出。
 */
export function readPlanEntrySafe(entry, vars) {
  try {
    return readPlanEntry(entry, vars);
  } catch (err) {
    if (err && err.code === 'CONFIG_CONTAINER_SHAPE') return null;
    throw err;
  }
}

export function renderMergeBlock(entry, vars) {
  const text = readPlanEntry(entry, vars) || '';
  const begin = entry.kind === 'merge-gitattributes' ? GITATTR_BEGIN : GITIGNORE_BEGIN;
  const end = entry.kind === 'merge-gitattributes' ? GITATTR_END : GITIGNORE_END;
  return { begin, end, block: `${begin}\n${text.trimEnd()}\n${end}\n` };
}

// 从已安装文件中取出托管块（含标记行，不含块尾换行），用于 diff 的模板更新判定。
export function extractMergeBlock(text, begin, end) {
  const beginIdx = text.indexOf(begin);
  const endIdx = text.indexOf(end);
  if (beginIdx < 0 || endIdx <= beginIdx) return null;
  return text.slice(beginIdx, endIdx + end.length);
}

// 就地替换托管块，保留块外用户内容与文件 EOL；块不存在时原样返回。
// 与 mergeBlock 替换路径同口径：去重 + 块体无尾换行 + post 收敛，避免 EOF 空行累积。
export function replaceMergeBlock(existing, block, begin, end) {
  const beginIdx = existing.indexOf(begin);
  const endIdx = existing.indexOf(end);
  if (beginIdx < 0 || endIdx <= beginIdx) return existing;
  const eol = eolOf(existing);
  const body = blockBody(block, existing, begin, end, eol);
  return spliceBlock(existing, body, beginIdx, endIdx, end, eol);
}

// 移除托管块及其后的换行；块前由插入逻辑补的空行一并回收。
export function stripMergeBlock(text, begin, end) {
  const beginIdx = text.indexOf(begin);
  const endIdx = text.indexOf(end);
  if (beginIdx < 0 || endIdx <= beginIdx) return text;
  let start = beginIdx;
  if (text.startsWith('\r\n\r\n', start - 4)) start -= 2;
  else if (text.startsWith('\n\n', start - 2)) start -= 1;
  let stop = endIdx + end.length;
  if (text.startsWith('\r\n', stop)) stop += 2;
  else if (text[stop] === '\n') stop += 1;
  return text.slice(0, start) + text.slice(stop);
}

export function applyPlan({ plan, vars, manifest, dryRun, force, log, baseline = false, benignUnchanged = false, derivedRels = new Set() }) {
  const stats = { create: 0, update: 0, skip: 0, conflict: 0, conflictKeep: 0, merge: 0 };
  const target = plan.target;
  const nextFiles = { ...(manifest.files || {}) };
  const nextMcp = { ...(manifest.mcp || {}) };
  const nextManagedPermissions = { ...(manifest.managedPermissions || {}) };
  const nextMergeOrigins = { ...(manifest.mergeOrigins || {}) };
  const nextCiAdopted = { ...(manifest.ciAdopted || {}) };
  const writes = [];
  const conflicts = [];
  const claimedDerived = [];
  const protectedDerived = [];

  for (const entry of plan.entries) {
    const abs = path.join(plan.target, entry.targetRel);
    const exists = fs.existsSync(abs);
    const currentHash = exists ? sha256Text(readText(abs)) : null;
    const managedHash = manifest.files ? manifest.files[entry.targetRel] : null;

    if (entry.kind === 'merge-gitattributes' || entry.kind === 'merge-gitignore') {
      const { block, begin, end } = renderMergeBlock(entry, vars);
      const existing = exists ? readText(abs) : '';
      const merged = exists ? mergeBlock(existing, block, begin, end) : block;
      if (existing === merged) {
        stats.skip += 1;
        log('skip', `${entry.targetRel}（已是最新）`);
        continue;
      }
      writes.push({ abs, text: merged, targetRel: entry.targetRel, kind: entry.kind });
      stats.merge += 1;
      log(exists ? 'update' : 'create', `${entry.targetRel}（合并块）`);
      continue;
    }

    if (entry.kind === 'merge-ci') {
      const templateText = readPlanEntry(entry, vars);
      const existing = exists ? readText(abs) : '';
      const merged = mergeCiFile({ platform: entry.ciPlatform, existing, templateText });
      if (merged.status === 'conflict') {
        stats.conflict += 1;
        stats.conflictKeep += 1;
        conflicts.push(entry.targetRel);
        log('conflict', `${entry.targetRel}（CI 托管块冲突：${merged.reason}，保留现状）`);
        continue;
      }
      if (merged.status === 'unchanged') {
        stats.skip += 1;
        log('skip', `${entry.targetRel}（CI 托管块已是最新）`);
        continue;
      }
      writes.push({ abs, text: merged.text, targetRel: entry.targetRel, kind: entry.kind });
      nextCiAdopted[entry.targetRel] = { platform: entry.ciPlatform, blockHash: merged.blockHash };
      delete nextFiles[entry.targetRel];
      stats.merge += 1;
      log('update', `${entry.targetRel}（CI 托管块合并，保留用户内容）`);
      continue;
    }

    const text = readPlanEntry(entry, vars);
    const isConfigMerge = entry.kind === 'merge-mcp' || entry.kind === 'merge-host';
    if (text == null) {
      stats.skip += 1;
      log('skip', isConfigMerge
        ? `${entry.targetRel}（${entry.kind === 'merge-host' ? '宿主配置' : 'MCP'} 不是合法 JSON，已保留原文件）`
        : `${entry.targetRel}（二进制模板跳过）`);
      continue;
    }
    if (entry.kind === 'merge-mcp' || entry.kind === 'merge-host') {
      // 记录首次安装时文件是否已存在：卸载时只有“本工具创建且未被改动”的文件可整体删除。
      if (!nextMergeOrigins[entry.targetRel]) {
        nextMergeOrigins[entry.targetRel] = exists ? 'existing' : 'created';
      }
    }
    if (entry.mcpNames) nextMcp[entry.targetRel] = entry.mcpNames;
    if (entry.permissionSpec) {
      const hasManaged = ['allow', 'deny', 'ask'].some((b) => entry.permissionSpec[b]?.length);
      if (hasManaged) {
        nextManagedPermissions[entry.targetRel] = {
          allow: [...entry.permissionSpec.allow],
          deny: [...entry.permissionSpec.deny],
          ask: [...entry.permissionSpec.ask],
        };
      } else {
        delete nextManagedPermissions[entry.targetRel];
      }
    }

    // Hook / MCP 配置以“合并”为语义：用户对文件的其它修改不影响托管条目，
    // 因此不走 user-modified 冲突分支；内容已一致时跳过。
    if (isConfigMerge) {
      if (exists && text === readText(abs)) {
        stats.skip += 1;
        log('skip', `${entry.targetRel}（${entry.kind === 'merge-host' ? '宿主配置' : 'MCP'} 已是最新）`);
        continue;
      }
      writes.push({ abs, text, targetRel: entry.targetRel, kind: entry.kind });
      stats.merge += 1;
      log(exists ? 'update' : 'create', entry.targetRel);
      continue;
    }

    if (!exists) {
      writes.push({ abs, text, targetRel: entry.targetRel, kind: entry.kind });
      stats.create += 1;
      log('create', entry.targetRel);
      continue;
    }

    // 派生工件（issue #86）分两种语义，绝不盲写静态模板——静态模板只是新装户占位：
    // - anchor：生成器只重写 GENERATED 锚点区，锚点外是用户可写区 → 保留磁盘原文是安全的。
    // - whole ：生成器整文件重写，文件里没有用户区；哈希与上次安装不同不等于手工内容
    //            （生成器合法重生成、行尾转换同样会变）——只有「不是生成器输出，且未提交 git」
    //            才保留现状并跳过重生成；已提交的手工内容照常重写并提示可用 git 找回。
    const derivedMode = derivedRels?.has(entry.targetRel) ? derivedModeOf(entry.targetRel) : null;
    if (derivedMode) {
      let existing;
      let recoveryHint = false;
      try {
        existing = readText(abs);
      } catch (err) {
        stats.conflict += 1;
        stats.conflictKeep += 1;
        conflicts.push(entry.targetRel);
        log('conflict', `${entry.targetRel}（读取失败 ${err?.code || err}，保留现状）`);
        continue;
      }
      if (force) {
        // --force 是显式重置：写回模板，但必须把丢弃的非生成内容说清楚（issue #86）。
        const discarded = countDiscardableLines(existing, derivedMode);
        writes.push({ abs, text, targetRel: entry.targetRel, kind: entry.kind });
        stats.update += 1;
        claimedDerived.push(entry.targetRel);
        log(
          'conflict',
          discarded > 0
            ? `${entry.targetRel}（--force 覆盖派生工件：已丢弃${derivedMode === 'whole' ? '整文件' : '锚点外'} ${discarded} 行非生成内容）`
            : `${entry.targetRel}（--force 覆盖派生工件）`,
        );
        continue;
      }
      if (derivedMode === 'whole' && managedHash && managedHash !== currentHash) {
        // 哈希变了不等于手工内容：generated（--check 通过）或 recoverable（已提交，可 git show 找回）
        // 都照常重生成；只有「既非生成器输出、又未提交」才覆盖后找不回，保留现状并跳过重生成。
        const state = inspectWholeDerived(target, entry.targetRel);
        if (!state.generated && !state.recoverable) {
          stats.conflict += 1;
          stats.conflictKeep += 1;
          conflicts.push(entry.targetRel);
          protectedDerived.push(entry.targetRel);
          log('conflict', `${entry.targetRel}（整文件生成：含未提交的非生成内容，已保留现状并跳过重生成；手工说明请迁到别处，或提交后重跑；--force 可覆盖）`);
          continue;
        }
        recoveryHint = !state.generated && state.recoverable;
      }
      if (derivedMode === 'anchor') {
        // 锚点外是用户可写区，生成器只重写锚点内：保留磁盘原文是安全的。
        // 若 git HEAD 里还留着被覆盖掉的手工说明，说明旧版安装已吃过一次（issue #86）——报出来让用户找回。
        const overwritten = detectAnchorTextOverwritten({
          target,
          rel: entry.targetRel,
          diskText: existing,
          templateText: text,
        });
        if (overwritten) {
          log('conflict', `${entry.targetRel}（锚点外原文疑似被旧版安装覆盖：git HEAD 里还有你原来的手工说明，可用 git show HEAD:${entry.targetRel} 找回）`);
        }
      }
      writes.push({ abs, text: existing, targetRel: entry.targetRel, kind: entry.kind });
      stats.update += 1;
      claimedDerived.push(entry.targetRel);
      const label = derivedMode === 'anchor'
        ? (managedHash
          ? '派生工件·锚区生成：保留锚点外原文，锚点内由生成器刷新'
          : '派生工件·锚区生成·首次认领：保留锚点外原文，锚点内由生成器刷新')
        : recoveryHint
          ? `派生工件·整文件生成：含已提交的非生成内容，交给生成器整文件重写（原内容可用 git show HEAD:${entry.targetRel} 找回）`
          : (managedHash
            ? '派生工件·整文件生成：无改动，由生成器整文件重写'
            : '派生工件·整文件生成·首次认领：纳入跟踪，由生成器整文件重写');
      log('update', `${entry.targetRel}（${label}）`);
      continue;
    }

    if (force || (managedHash && managedHash === currentHash)) {
      writes.push({ abs, text, targetRel: entry.targetRel, kind: entry.kind });
      stats.update += 1;
      log('update', entry.targetRel);
      continue;
    }

    if (managedHash && managedHash !== currentHash) {
      const rel = entry.targetRel;
      // 崩溃续装：文件已按当前模板落盘、manifest 尚未刷新（写盘后、写 manifest 前中断）。
      // 磁盘与本次渲染逐字节一致 → 视为最新并登记新哈希，不能报“已安装后被修改”的永久假冲突。
      if (currentHash === sha256Text(text)) {
        writes.push({ abs, text, targetRel: rel, kind: entry.kind });
        stats.update += 1;
        log('update', `${rel}（磁盘已是当前版本，刷新 manifest）`);
        continue;
      }
      // 三方合并：baseline 为 base、磁盘为 ours、新模板为 theirs。
      // 仅文本文件、且模板相对基线确有变化时尝试；git 不可用或二进制回退旧语义。
      if (baseline && !isBinaryPath(rel)) {
        // 基线文本缺失（旧装户 / fresh clone 清空被 .gitignore 忽略的 .agents/.kit）：从 git 历史找回
        // 工具写入的原文作 base（哈希 = manifest 记录的模板侧哈希），三方合并得以可达；找不到维持冲突保留（issue #102）。
        let base = readBaseline(target, rel);
        if (base == null) base = recoverBaseline(target, rel, managedHash);
        if (base != null && base === text && benignUnchanged) {
          // 升级时模板侧没变：保留用户改动，不算冲突。
          stats.skip += 1;
          log('skip', `${rel}（模板未变，保留用户修改）`);
          continue;
        }
        if (base != null && base !== text) {
          const merged = mergeThreeWay({ base, ours: readText(abs), theirs: text });
          if (merged.status === 'clean') {
            // manifest 哈希记录模板侧文本；合并结果含用户内容，不刷新哈希。
            writes.push({
              abs,
              text: merged.text,
              targetRel: rel,
              kind: entry.kind,
              baselineText: text,
              templateText: text,
            });
            stats.merge += 1;
            log('merge', `${rel}（三方合并）`);
            continue;
          }
          if (merged.status === 'conflict') {
            // 冲突标记写入磁盘供用户处理；manifest 保留旧哈希，下次仍视为未解决。
            writes.push({ abs, text: merged.text, targetRel: rel, kind: entry.kind, baselineText: null, conflict: true });
            stats.conflict += 1;
            conflicts.push(rel);
            log('conflict', `${rel}（三方合并冲突，已写入冲突标记；--force 可覆盖）`);
            continue;
          }
        }
      }
      stats.conflict += 1;
      stats.conflictKeep += 1;
      conflicts.push(rel);
      log('conflict', `${rel}（已安装后被修改，跳过；--force 可覆盖）`);
      continue;
    }

    // 未跟踪但磁盘内容与本工具产物逐字节一致：视为重跑/崩溃续装残留，认领并纳入跟踪。
    if (currentHash === sha256Text(text)) {
      writes.push({ abs, text, targetRel: entry.targetRel, kind: entry.kind });
      stats.create += 1;
      log('create', `${entry.targetRel}（已存在且内容与本工具产物一致，纳入跟踪）`);
      continue;
    }

    stats.skip += 1;
    log('skip', `${entry.targetRel}（已存在且非本工具安装，跳过；--force 可覆盖）`);
  }

  if (!dryRun) {
    for (const w of writes) {
      let current = null;
      try {
        current = fs.readFileSync(w.abs, 'utf8');
      } catch {
        // 读取失败（文件不存在等）视为内容不同，照常落盘
      }
      // 内容未变不重写：避免空跑 upgrade 刷新全部托管文件的 mtime（计数与日志口径不变）。
      // 哈希登记保持原样：认领纳入跟踪等分支依赖它，即使本次未落盘。
      // .githooks 的 x 位在两条路径上都要保证：重装时内容未变、writeAtomicSync 不落盘。
      const hookMode = HOOK_REL.test(w.targetRel) ? HOOK_MODE : null;
      if (current !== w.text) writeAtomicSync(w.abs, w.text, hookMode);
      else if (hookMode != null) ensureModeSync(w.abs, hookMode);
      if (!w.conflict && w.kind !== 'merge-ci') nextFiles[w.targetRel] = sha256Text(w.templateText ?? w.text);
    }
    // 基线只保存文本直写结果：合并块 / MCP / hooks 配置有各自的合并语义，
    // 冲突文件保留旧基线（下次升级继续视为未解决）。
    if (baseline) {
      for (const w of writes) {
        if (w.conflict || (w.kind !== 'file' && w.kind !== 'generated')) continue;
        const content = w.baselineText !== undefined ? w.baselineText : w.text;
        if (content != null) writeBaseline(plan.target, w.targetRel, content);
      }
    }
  }

  return {
    stats,
    files: nextFiles,
    mcp: nextMcp,
    managedPermissions: nextManagedPermissions,
    mergeOrigins: nextMergeOrigins,
    ciAdopted: nextCiAdopted,
    written: writes.map((w) => w.targetRel),
    conflictPaths: writes.filter((w) => w.conflict).map((w) => w.targetRel),
    // 合并/冲突文件的磁盘文本不等于 manifest 记录的模板哈希，安装器派生扫描不得重算。
    skipRehash: writes.filter((w) => w.conflict || w.templateText != null).map((w) => w.targetRel),
    // 本次认领的派生工件：即使生成器未改动字节，也必须登记 derived（否则 diff 拿静态模板比对永久漂移）。
    derivedClaimed: claimedDerived,
    // 整文件生成且用户改过的派生工件：本次不重生成（保留用户内容），安装器据此跳过生成器。
    protectedDerived,
    conflicts,
  };
}

export function summaryLine(stats, t) {
  const vars = {
    create: stats.create,
    update: stats.update,
    merge: stats.merge,
    skip: stats.skip,
    conflict: stats.conflict,
    keep: stats.conflictKeep || 0,
  };
  return t(stats.conflictKeep ? 'install.summaryKeep' : 'install.summary', vars);
}
