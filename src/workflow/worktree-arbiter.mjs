import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';

export const WORKTREE_BASE_DIR_REL = path.join('.agents', 'cache', 'dag-worktrees');
export const DAG_RUNS_DIR_REL = path.join('.agents', 'cache', 'dag-runs');

const SAFE_SEGMENT_RE = /^[a-zA-Z0-9._-]+$/;

export const MERGE_STRATEGY = Object.freeze({
  FAIL_FAST: 'fail-fast',
  OURS: 'ours',
  THEIRS: 'theirs',
  RESOLVER: 'resolver',
});

export const MERGE_OUTCOME = Object.freeze({
  NO_CHANGES: 'no_changes',
  FAST_APPLY: 'fast_apply',
  THREE_WAY_MERGED: 'three_way_merged',
  RESOLVED_OURS: 'resolved_ours',
  RESOLVED_THEIRS: 'resolved_theirs',
  RESOLVED_SEMANTIC: 'resolved_semantic',
  CONFLICT: 'conflict',
});

export const CLEANUP_POLICY = Object.freeze({
  ON_SUCCESS: 'on-success',
  ALWAYS: 'always',
  NEVER: 'never',
});

const VALID_STRATEGIES = new Set(Object.values(MERGE_STRATEGY));
const VALID_CLEANUP_POLICIES = new Set(Object.values(CLEANUP_POLICY));

function makeError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function assertSafeSegment(value, label) {
  const s = String(value ?? '').trim();
  if (!s || s === '.' || s === '..' || !SAFE_SEGMENT_RE.test(s)) {
    throw makeError('BAD_ARGS', `Invalid ${label}: '${value}'`);
  }
  return s;
}

function normalizePosixPath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function isIgnoredCachePath(relPosix) {
  return relPosix === '.agents/cache' || relPosix.startsWith('.agents/cache/');
}

function resolveContainedPath(rootDir, relPosix) {
  const rootAbs = path.resolve(rootDir);
  const full = path.resolve(rootAbs, relPosix);
  const rel = path.relative(rootAbs, full);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw makeError('INVALID_PATH', `Path escapes workspace root: '${relPosix}'`);
  }
  return full;
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function isBinaryBuffer(buf) {
  if (!buf || buf.length === 0) return false;
  const checkLen = Math.min(buf.length, 8192);
  for (let i = 0; i < checkLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function normalizeTextLf(buf) {
  return Buffer.from(buf.toString('utf8').replace(/\r\n/g, '\n'), 'utf8');
}

function buffersEquivalentForGit(a, b) {
  if (sha256Buffer(a) === sha256Buffer(b)) return true;
  if (isBinaryBuffer(a) || isBinaryBuffer(b)) return false;
  return sha256Buffer(normalizeTextLf(a)) === sha256Buffer(normalizeTextLf(b));
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function execGit(args, { cwd, encoding = 'utf8', maxBuffer = 16 * 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      { cwd, encoding, maxBuffer, windowsHide: true },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ ok: true, exitCode: 0, stdout, stderr });
          return;
        }
        const exitCode = typeof err.code === 'number' ? err.code : 1;
        resolve({
          ok: false,
          exitCode,
          stdout: stdout ?? (encoding === 'buffer' ? Buffer.alloc(0) : ''),
          stderr: stderr ?? (encoding === 'buffer' ? Buffer.alloc(0) : String(err.message || '')),
          error: err,
        });
      },
    );
  });
}

function parsePorcelainStatusLines(stdout) {
  const paths = [];
  const raw = String(stdout || '');
  for (const line of raw.split(/\r?\n/)) {
    if (!line || line.length < 4) continue;
    let filePart = line.slice(3).trim();
    if (!filePart) continue;
    if (filePart.includes(' -> ')) {
      filePart = filePart.split(' -> ').pop().trim();
    }
    if (filePart.startsWith('"') && filePart.endsWith('"')) {
      try {
        filePart = JSON.parse(filePart);
      } catch {
        filePart = filePart.slice(1, -1);
      }
    }
    const rel = normalizePosixPath(filePart);
    // preflight 专用豁免：.agents/runtime/** 是引擎自己写的运行时产物，不算用户脏文件；
    // 不扩进 isIgnoredCachePath，避免改变 captureChanges 对 worktree 内 runtime 路径变更的合并语义
    const isRuntimePath = rel === '.agents/runtime' || rel.startsWith('.agents/runtime/');
    if (!isIgnoredCachePath(rel) && !isRuntimePath) {
      paths.push(rel);
    }
  }
  return paths;
}

function extractConflictPreview(mergedText, maxLines = 18) {
  const lines = String(mergedText || '').split(/\r?\n/);
  const snippet = [];
  let inBlock = false;
  for (const line of lines) {
    if (line.startsWith('<<<<<<<')) {
      inBlock = true;
    }
    if (inBlock) {
      snippet.push(line);
      if (snippet.length >= maxLines) break;
    }
    if (inBlock && line.startsWith('>>>>>>>')) {
      inBlock = false;
      if (snippet.length >= maxLines) break;
    }
  }
  return snippet.join('\n');
}

function resolveRunWorktreeMetaDir(target, runId) {
  const safeRunId = assertSafeSegment(runId, 'runId');
  return resolveContainedPath(target, normalizePosixPath(path.join(DAG_RUNS_DIR_REL, safeRunId, 'worktrees')));
}

export function normalizeIsolationConfig(isolation) {
  if (!isolation) {
    return {
      enabled: false,
      strategy: MERGE_STRATEGY.FAIL_FAST,
      cleanup: CLEANUP_POLICY.ON_SUCCESS,
      allowDirty: false,
    };
  }
  const opt = isolation === true ? { enabled: true } : isolation;
  const enabled = Boolean(opt.enabled || isolation === true);
  const strategy = opt.strategy ? String(opt.strategy).toLowerCase() : MERGE_STRATEGY.FAIL_FAST;
  if (!VALID_STRATEGIES.has(strategy)) {
    throw makeError('BAD_ARGS', `Invalid merge strategy '${opt.strategy}'. Allowed: fail-fast, ours, theirs`);
  }
  const cleanup = opt.cleanup ? String(opt.cleanup).toLowerCase() : CLEANUP_POLICY.ON_SUCCESS;
  if (!VALID_CLEANUP_POLICIES.has(cleanup)) {
    throw makeError('BAD_ARGS', `Invalid worktree cleanup policy '${opt.cleanup}'. Allowed: on-success, always, never`);
  }
  return {
    enabled,
    strategy,
    cleanup,
    allowDirty: Boolean(opt.allowDirty),
  };
}

/**
 * Git Worktree 沙箱生命周期管理器
 */
export class WorktreeSandboxManager {
  constructor({ target, runId } = {}) {
    this.target = path.resolve(target || process.cwd());
    this.runId = runId ? assertSafeSegment(runId, 'runId') : null;
    this.activeSandboxes = new Map();
    // 串行化主仓库 .git/worktrees 元数据写操作与 manifest.json 更新，防止并发锁争用
    this._gitOpQueue = Promise.resolve();
  }

  _enqueueGitOp(fn) {
    const p = this._gitOpQueue.then(fn, fn);
    this._gitOpQueue = p.then(() => {}, () => {});
    return p;
  }

  /**
   * 前置健康检查：确保目标目录是拥有 HEAD commit 的 Git 仓库，且按策略处理脏工作区
   */
  async preflight({ allowDirty = false } = {}) {
    const inside = await execGit(['rev-parse', '--is-inside-work-tree'], { cwd: this.target });
    if (!inside.ok || String(inside.stdout).trim() !== 'true') {
      throw makeError(
        'WORKTREE_BASE_MISSING',
        `Target '${this.target}' is not a valid git repository for worktree isolation`,
      );
    }

    const head = await execGit(['rev-parse', '--verify', 'HEAD'], { cwd: this.target });
    if (!head.ok || !String(head.stdout).trim()) {
      throw makeError(
        'WORKTREE_BASE_MISSING',
        `Target repository '${this.target}' has no HEAD commit; create an initial commit before enabling worktree isolation`,
      );
    }
    const baseCommit = String(head.stdout).trim();

    const status = await execGit(['status', '--porcelain', '-uall'], { cwd: this.target });
    const dirtyFiles = status.ok ? parsePorcelainStatusLines(status.stdout) : [];
    const dirty = dirtyFiles.length > 0;
    const warnings = [];

    if (dirty && !allowDirty) {
      throw makeError(
        'WORKTREE_DIRTY_WORKSPACE',
        `Workspace has ${dirtyFiles.length} uncommitted change(s) (${dirtyFiles.slice(0, 5).join(', ')}). Commit/stash changes or pass --allow-dirty`,
        { dirtyFiles },
      );
    }

    if (dirty && allowDirty) {
      warnings.push(
        `Starting worktree isolation on a dirty workspace (${dirtyFiles.length} modified/untracked file(s)); worktrees branch from HEAD (${baseCommit.slice(0, 8)})`,
      );
    }

    return { baseCommit, dirty, dirtyFiles, warnings };
  }

  /**
   * 为指定节点创建独立的 detached Git worktree
   */
  async provision({ runId = this.runId, nodeId, baseCommit }) {
    return this._enqueueGitOp(async () => {
      const safeRunId = assertSafeSegment(runId, 'runId');
      const safeNodeId = assertSafeSegment(nodeId, 'nodeId');
      if (!baseCommit || !/^[0-9a-fA-F]{7,40}$/.test(String(baseCommit))) {
        throw makeError('WORKTREE_BASE_MISSING', `Invalid base commit '${baseCommit}'`);
      }

      const baseRoot = path.resolve(this.target, WORKTREE_BASE_DIR_REL);
      const runRoot = resolveContainedPath(baseRoot, safeRunId);
      const worktreePath = resolveContainedPath(runRoot, safeNodeId);

      fs.mkdirSync(runRoot, { recursive: true });

      // 若上次运行或重试残留同路径，先安全移除
      if (fs.existsSync(worktreePath)) {
        await this._teardownUnsafe({ runId: safeRunId, nodeId: safeNodeId, worktreePath });
      }

      const addRes = await execGit(['worktree', 'add', '--detach', worktreePath, baseCommit], {
        cwd: this.target,
      });
      if (!addRes.ok) {
        throw makeError(
          'WORKTREE_PROVISION_FAILED',
          `Failed to provision git worktree for node '${safeNodeId}': ${String(addRes.stderr || addRes.stdout).trim()}`,
        );
      }

      const info = {
        runId: safeRunId,
        nodeId: safeNodeId,
        baseCommit,
        worktreePath,
        relativePath: normalizePosixPath(path.relative(this.target, worktreePath)),
        status: 'active',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      this.activeSandboxes.set(safeNodeId, info);
      this._upsertManifestEntry(safeRunId, baseCommit, info);
      return info;
    });
  }

  /**
   * 精确捕获独立 worktree 相对 baseCommit 的所有新增、修改与删除文件
   */
  async captureChanges({ worktreePath, baseCommit }) {
    if (!worktreePath || !fs.existsSync(worktreePath)) {
      return { added: [], modified: [], deleted: [], touchedFiles: [] };
    }

    const added = new Set();
    const modified = new Set();
    const deleted = new Set();

    // 1. 相对 baseCommit 的已跟踪变更（涵盖工作区与暂存区）
    const diffRes = await execGit(['diff', '--name-status', '-z', baseCommit], { cwd: worktreePath });
    if (diffRes.ok && diffRes.stdout) {
      const tokens = String(diffRes.stdout).split('\0').filter((t) => t.length > 0);
      let i = 0;
      while (i < tokens.length) {
        const statusToken = tokens[i];
        const code = statusToken[0];
        if ((code === 'R' || code === 'C') && i + 2 < tokens.length) {
          const oldPath = normalizePosixPath(tokens[i + 1]);
          const newPath = normalizePosixPath(tokens[i + 2]);
          if (!isIgnoredCachePath(oldPath)) deleted.add(oldPath);
          if (!isIgnoredCachePath(newPath)) added.add(newPath);
          i += 3;
          continue;
        }
        if (i + 1 < tokens.length) {
          const filePath = normalizePosixPath(tokens[i + 1]);
          if (!isIgnoredCachePath(filePath)) {
            if (code === 'D') {
              deleted.add(filePath);
            } else if (code === 'A') {
              added.add(filePath);
            } else {
              modified.add(filePath);
            }
          }
          i += 2;
          continue;
        }
        i += 1;
      }
    }

    // 2. 未跟踪新增文件
    const untrackedRes = await execGit(['ls-files', '--others', '--exclude-standard', '-z'], {
      cwd: worktreePath,
    });
    if (untrackedRes.ok && untrackedRes.stdout) {
      for (const raw of String(untrackedRes.stdout).split('\0')) {
        if (!raw) continue;
        const rel = normalizePosixPath(raw);
        if (!isIgnoredCachePath(rel) && !modified.has(rel)) {
          added.add(rel);
        }
      }
    }

    // 去重并保持确定性排序
    for (const d of deleted) {
      added.delete(d);
      modified.delete(d);
    }

    const addedList = [...added].sort();
    const modifiedList = [...modified].sort();
    const deletedList = [...deleted].sort();
    const touchedFiles = [...new Set([...addedList, ...modifiedList, ...deletedList])].sort();

    return {
      added: addedList,
      modified: modifiedList,
      deleted: deletedList,
      touchedFiles,
    };
  }

  /**
   * 标记沙箱状态（如 retained / conflicted / merged）
   */
  markSandboxStatus({ runId = this.runId, nodeId, status, extra = {} }) {
    if (!runId || !nodeId) return;
    const safeRunId = assertSafeSegment(runId, 'runId');
    const safeNodeId = assertSafeSegment(nodeId, 'nodeId');
    const existing = this.activeSandboxes.get(safeNodeId);
    const updated = {
      ...(existing || { runId: safeRunId, nodeId: safeNodeId }),
      status,
      ...extra,
      updatedAt: new Date().toISOString(),
    };
    if (existing) {
      this.activeSandboxes.set(safeNodeId, updated);
    }
    this._upsertManifestEntry(safeRunId, updated.baseCommit || null, updated);
  }

  /**
   * 销毁单个节点 worktree 并清理 git worktree 元数据
   */
  async teardown({ runId = this.runId, nodeId, worktreePath, status = 'removed' }) {
    return this._enqueueGitOp(() => this._teardownUnsafe({ runId, nodeId, worktreePath, status }));
  }

  async _teardownUnsafe({ runId = this.runId, nodeId, worktreePath, status = 'removed' }) {
    const absPath = worktreePath ? path.resolve(worktreePath) : null;
    if (absPath) {
      const baseRoot = path.resolve(this.target, WORKTREE_BASE_DIR_REL);
      const rel = path.relative(baseRoot, absPath);
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        throw makeError('INVALID_PATH', `Refusing to remove worktree outside managed cache dir: '${absPath}'`);
      }

      await execGit(['worktree', 'remove', '--force', absPath], { cwd: this.target });

      if (fs.existsSync(absPath)) {
        // Windows 句柄延迟释放兜底重试
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            fs.rmSync(absPath, { recursive: true, force: true });
            break;
          } catch {
            await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
          }
        }
      }

      await execGit(['worktree', 'prune'], { cwd: this.target });

      // 若父目录（runId 目录）已空则一并清理
      const parentDir = path.dirname(absPath);
      try {
        if (parentDir !== baseRoot && fs.existsSync(parentDir) && fs.readdirSync(parentDir).length === 0) {
          fs.rmdirSync(parentDir);
        }
      } catch {
        // ignore non-empty dir
      }
    }

    if (nodeId) {
      const existing = this.activeSandboxes.get(nodeId);
      this.activeSandboxes.delete(nodeId);
      if (runId) {
        this._upsertManifestEntry(runId, existing?.baseCommit || null, {
          ...(existing || { runId, nodeId }),
          status,
          removedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
      }
    }
  }

  /**
   * 批量清理当前 manager 追踪的所有活跃沙箱（用于 abort 或兜底）
   */
  async teardownAll({ status = 'removed' } = {}) {
    const entries = [...this.activeSandboxes.values()];
    for (const item of entries) {
      await this.teardown({
        runId: item.runId,
        nodeId: item.nodeId,
        worktreePath: item.worktreePath,
        status,
      });
    }
  }

  _upsertManifestEntry(runId, baseCommit, entry) {
    try {
      const metaDir = resolveRunWorktreeMetaDir(this.target, runId);
      const manifestPath = path.join(metaDir, 'manifest.json');
      const current = readJsonSafe(manifestPath, {
        runId,
        baseCommit: baseCommit || null,
        updatedAt: new Date().toISOString(),
        worktrees: {},
      });
      if (baseCommit && !current.baseCommit) {
        current.baseCommit = baseCommit;
      }
      current.worktrees[entry.nodeId] = {
        ...(current.worktrees[entry.nodeId] || {}),
        ...entry,
      };
      current.updatedAt = new Date().toISOString();
      writeJsonAtomic(manifestPath, current);
    } catch {
      // 元数据写入失败不阻断核心执行流
    }
  }
}

/**
 * 确定性串行合并仲裁器（基于 git merge-file 的两阶段原子合并）
 */
export class MergeArbiter {
  constructor({
    target,
    runId,
    baseCommit,
    strategy = MERGE_STRATEGY.FAIL_FAST,
  }) {
    this.target = path.resolve(target);
    this.runId = assertSafeSegment(runId, 'runId');
    this.baseCommit = baseCommit;
    if (!VALID_STRATEGIES.has(strategy)) {
      throw makeError('BAD_ARGS', `Invalid merge strategy '${strategy}'`);
    }
    this.strategy = strategy;

    // 串行合并队列（Promise Mutex）
    this._queue = Promise.resolve();
    // 追踪已被并发节点合入的文件归属：relPosix -> { nodeId, role, sha256, action }
    this.fileOwners = new Map();
    // 内存中的合并记录
    this.records = [];
  }

  /**
   * 排队执行单个节点 worktree 到主工作区的串行合并仲裁
   */
  enqueueMerge({ nodeId, role = 'coder', worktreePath, changes }) {
    const task = () => this._mergeOne({ nodeId, role, worktreePath, changes });
    const resultPromise = this._queue.then(task, task);
    // 保持队列不断链
    this._queue = resultPromise.then(() => {}, () => {});
    return resultPromise;
  }

  async _readBaseBlob(relPosix) {
    const res = await execGit(['show', `${this.baseCommit}:${relPosix}`], {
      cwd: this.target,
      encoding: 'buffer',
    });
    if (!res.ok) {
      return { exists: false, buffer: Buffer.alloc(0) };
    }
    const buffer = Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout || '');
    return { exists: true, buffer };
  }

  async _threeWayMergeBuffers({ relPosix, oursBuf, baseBuf, theirsBuf }) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-kit-merge-'));
    try {
      const preserveCrlf = oursBuf.includes(Buffer.from('\r\n'));
      const normOurs = normalizeTextLf(oursBuf);
      const normBase = normalizeTextLf(baseBuf);
      const normTheirs = normalizeTextLf(theirsBuf);

      const oursPath = path.join(tmpDir, 'ours');
      const basePath = path.join(tmpDir, 'base');
      const theirsPath = path.join(tmpDir, 'theirs');
      fs.writeFileSync(oursPath, normOurs);
      fs.writeFileSync(basePath, normBase);
      fs.writeFileSync(theirsPath, normTheirs);

      const res = await execGit(
        [
          'merge-file',
          '-p',
          '-L', 'main-workspace',
          '-L', `base(${this.baseCommit.slice(0, 7)})`,
          '-L', relPosix,
          oursPath,
          basePath,
          theirsPath,
        ],
        { cwd: this.target, encoding: 'buffer' },
      );

      const outBuf = Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout || '');
      if (res.exitCode === 0) {
        const finalBuf = preserveCrlf
          ? Buffer.from(outBuf.toString('utf8').replace(/\n/g, '\r\n'), 'utf8')
          : outBuf;
        return { ok: true, mergedBuffer: finalBuf };
      }
      if (res.exitCode > 0 && res.exitCode < 128) {
        return {
          ok: false,
          conflictCount: res.exitCode,
          preview: extractConflictPreview(outBuf.toString('utf8')),
        };
      }
      return {
        ok: false,
        conflictCount: 1,
        error: String(res.stderr || 'git merge-file failed'),
        preview: '',
      };
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore temp cleanup failure
      }
    }
  }

  async _mergeOne({ nodeId, role, worktreePath, changes }) {
    const added = changes?.added || [];
    const modified = changes?.modified || [];
    const deleted = changes?.deleted || [];
    const touchedFiles = changes?.touchedFiles || [...new Set([...added, ...modified, ...deleted])].sort();

    if (touchedFiles.length === 0) {
      const record = {
        nodeId,
        role,
        worktreePath,
        outcome: MERGE_OUTCOME.NO_CHANGES,
        strategy: this.strategy,
        touchedFiles: [],
        autoMergedFiles: [],
        resolvedFiles: [],
        conflicts: [],
        timestamp: new Date().toISOString(),
      };
      this._appendRecord(record);
      return { ok: true, ...record };
    }

    // 阶段 1：规划（Plan）——在写入主工作区之前完成所有文件演算与冲突检测
    const plannedOps = [];
    const autoMergedFiles = [];
    const resolvedFiles = [];
    const conflicts = [];

    const deletedSet = new Set(deleted);

    for (const relPosix of touchedFiles) {
      const targetAbs = resolveContainedPath(this.target, relPosix);
      const wtAbs = resolveContainedPath(worktreePath, relPosix);
      const previousOwner = this.fileOwners.get(relPosix) || null;

      const baseBlob = await this._readBaseBlob(relPosix);
      const oursExists = fs.existsSync(targetAbs) && fs.statSync(targetAbs).isFile();
      const oursBuf = oursExists ? fs.readFileSync(targetAbs) : null;

      const isDelete = deletedSet.has(relPosix) || !fs.existsSync(wtAbs);
      const theirsBuf = isDelete ? null : fs.readFileSync(wtAbs);

      // 判断主工作区相对 base 是否已经偏离（被先前节点改过，或 allowDirty 导致的本地改动；兼容 Windows autocrlf）
      const oursMatchesBase =
        (!baseBlob.exists && !oursExists) ||
        (baseBlob.exists && oursExists && buffersEquivalentForGit(oursBuf, baseBlob.buffer));

      // Case 1: 主工作区未偏离基线且无人认领 -> 直接 FAST_APPLY
      if (!previousOwner && oursMatchesBase) {
        if (isDelete) {
          plannedOps.push({ type: 'delete', relPosix, targetAbs, outcome: MERGE_OUTCOME.FAST_APPLY });
        } else {
          plannedOps.push({
            type: 'write',
            relPosix,
            targetAbs,
            buffer: theirsBuf,
            outcome: MERGE_OUTCOME.FAST_APPLY,
          });
        }
        continue;
      }

      // Case 2: 幂等检测（主工作区与当前节点产出完全一致）
      if (isDelete && !oursExists) {
        plannedOps.push({ type: 'keep', relPosix, targetAbs, outcome: MERGE_OUTCOME.FAST_APPLY });
        continue;
      }
      if (!isDelete && oursExists && sha256Buffer(oursBuf) === sha256Buffer(theirsBuf)) {
        plannedOps.push({ type: 'keep', relPosix, targetAbs, outcome: MERGE_OUTCOME.FAST_APPLY });
        continue;
      }

      // Case 3: 删除 vs 修改冲突
      if (isDelete !== !oursExists) {
        const conflictEntry = {
          file: relPosix,
          type: 'delete_modify_conflict',
          previousOwner: previousOwner?.nodeId || 'main-workspace',
          nodeId,
          reason: isDelete
            ? `Node '${nodeId}' deleted '${relPosix}', which was modified by '${previousOwner?.nodeId || 'main-workspace'}'`
            : `Node '${nodeId}' modified '${relPosix}', which was deleted by '${previousOwner?.nodeId || 'main-workspace'}'`,
        };
        if (this.strategy === MERGE_STRATEGY.OURS) {
          resolvedFiles.push({ file: relPosix, resolution: 'ours', reason: conflictEntry.type });
          plannedOps.push({ type: 'keep', relPosix, targetAbs, outcome: MERGE_OUTCOME.RESOLVED_OURS });
        } else if (this.strategy === MERGE_STRATEGY.THEIRS) {
          resolvedFiles.push({ file: relPosix, resolution: 'theirs', reason: conflictEntry.type });
          plannedOps.push(
            isDelete
              ? { type: 'delete', relPosix, targetAbs, outcome: MERGE_OUTCOME.RESOLVED_THEIRS }
              : { type: 'write', relPosix, targetAbs, buffer: theirsBuf, outcome: MERGE_OUTCOME.RESOLVED_THEIRS },
          );
        } else {
          conflicts.push(conflictEntry);
        }
        continue;
      }

      // Case 4: 二进制文件冲突保护
      if (isBinaryBuffer(oursBuf) || isBinaryBuffer(theirsBuf) || isBinaryBuffer(baseBlob.buffer)) {
        const conflictEntry = {
          file: relPosix,
          type: 'binary_conflict',
          previousOwner: previousOwner?.nodeId || 'main-workspace',
          nodeId,
          reason: `Binary file '${relPosix}' modified concurrently by '${previousOwner?.nodeId || 'main-workspace'}' and '${nodeId}'`,
        };
        if (this.strategy === MERGE_STRATEGY.OURS) {
          resolvedFiles.push({ file: relPosix, resolution: 'ours', reason: conflictEntry.type });
          plannedOps.push({ type: 'keep', relPosix, targetAbs, outcome: MERGE_OUTCOME.RESOLVED_OURS });
        } else if (this.strategy === MERGE_STRATEGY.THEIRS) {
          resolvedFiles.push({ file: relPosix, resolution: 'theirs', reason: conflictEntry.type });
          plannedOps.push({ type: 'write', relPosix, targetAbs, buffer: theirsBuf, outcome: MERGE_OUTCOME.RESOLVED_THEIRS });
        } else {
          conflicts.push(conflictEntry);
        }
        continue;
      }

      // Case 5: 文本三方合并（ours + base + theirs）
      const merged = await this._threeWayMergeBuffers({
        relPosix,
        oursBuf,
        baseBuf: baseBlob.exists ? baseBlob.buffer : Buffer.alloc(0),
        theirsBuf,
      });

      if (merged.ok) {
        autoMergedFiles.push(relPosix);
        plannedOps.push({
          type: 'write',
          relPosix,
          targetAbs,
          buffer: merged.mergedBuffer,
          outcome: MERGE_OUTCOME.THREE_WAY_MERGED,
        });
      } else if (this.strategy === MERGE_STRATEGY.OURS) {
        resolvedFiles.push({ file: relPosix, resolution: 'ours', reason: 'content_conflict' });
        plannedOps.push({ type: 'keep', relPosix, targetAbs, outcome: MERGE_OUTCOME.RESOLVED_OURS });
      } else if (this.strategy === MERGE_STRATEGY.THEIRS) {
        resolvedFiles.push({ file: relPosix, resolution: 'theirs', reason: 'content_conflict' });
        plannedOps.push({ type: 'write', relPosix, targetAbs, buffer: theirsBuf, outcome: MERGE_OUTCOME.RESOLVED_THEIRS });
      } else {
        conflicts.push({
          file: relPosix,
          type: 'content_conflict',
          previousOwner: previousOwner?.nodeId || 'main-workspace',
          nodeId,
          conflictCount: merged.conflictCount || 1,
          preview: merged.preview || '',
          reason: `Line-level merge conflict in '${relPosix}' between '${previousOwner?.nodeId || 'main-workspace'}' and '${nodeId}'`,
        });
      }
    }

    // 任一文件冲突（fail-fast）：整批拒绝合入，主工作区保持干净
    if (conflicts.length > 0) {
      const record = {
        nodeId,
        role,
        worktreePath,
        outcome: MERGE_OUTCOME.CONFLICT,
        strategy: this.strategy,
        touchedFiles,
        autoMergedFiles,
        resolvedFiles,
        conflicts,
        timestamp: new Date().toISOString(),
      };
      this._appendRecord(record);
      return {
        ok: false,
        code: 'WORKTREE_MERGE_CONFLICT',
        reason: `WORKTREE_MERGE_CONFLICT: ${conflicts.map((c) => c.reason).join('; ')}`,
        ...record,
      };
    }

    // 阶段 2：提交（Commit）——所有文件演算无冲突，原子落盘到主工作区
    for (const op of plannedOps) {
      if (op.type === 'write') {
        fs.mkdirSync(path.dirname(op.targetAbs), { recursive: true });
        fs.writeFileSync(op.targetAbs, op.buffer);
        this.fileOwners.set(op.relPosix, {
          nodeId,
          role,
          action: 'write',
          sha256: sha256Buffer(op.buffer),
        });
      } else if (op.type === 'delete') {
        if (fs.existsSync(op.targetAbs)) {
          fs.unlinkSync(op.targetAbs);
        }
        this.fileOwners.set(op.relPosix, {
          nodeId,
          role,
          action: 'delete',
          sha256: null,
        });
      } else if (op.type === 'keep' && !this.fileOwners.has(op.relPosix)) {
        const curBuf = fs.existsSync(op.targetAbs) ? fs.readFileSync(op.targetAbs) : null;
        this.fileOwners.set(op.relPosix, {
          nodeId,
          role,
          action: curBuf ? 'keep' : 'delete',
          sha256: curBuf ? sha256Buffer(curBuf) : null,
        });
      }
    }

    let finalOutcome = MERGE_OUTCOME.FAST_APPLY;
    if (resolvedFiles.some((r) => r.resolution === 'theirs')) {
      finalOutcome = MERGE_OUTCOME.RESOLVED_THEIRS;
    } else if (resolvedFiles.some((r) => r.resolution === 'ours')) {
      finalOutcome = MERGE_OUTCOME.RESOLVED_OURS;
    } else if (autoMergedFiles.length > 0) {
      finalOutcome = MERGE_OUTCOME.THREE_WAY_MERGED;
    }

    const record = {
      nodeId,
      role,
      worktreePath,
      outcome: finalOutcome,
      strategy: this.strategy,
      touchedFiles,
      autoMergedFiles,
      resolvedFiles,
      conflicts: [],
      timestamp: new Date().toISOString(),
    };
    this._appendRecord(record);
    return { ok: true, ...record };
  }

  /**
   * 语义冲突消解回写：校验 Resolver 返回的完整干净文本并原子覆盖主工作区冲突文件。
   */
  applyResolvedFiles({ nodeId, role, worktreePath, resolvedFilesMap, conflicts = [] } = {}) {
    if (!resolvedFilesMap || typeof resolvedFilesMap !== 'object' || Array.isArray(resolvedFilesMap)) {
      return { ok: false, reason: 'Resolver did not return a resolvedFiles map' };
    }
    const conflictFiles = new Set(
      (Array.isArray(conflicts) ? conflicts : []).map((c) => normalizePosixPath(c?.file)).filter(Boolean),
    );
    if (conflictFiles.size === 0) {
      return { ok: false, reason: 'No conflicts provided for semantic resolution' };
    }

    const plannedWrites = [];
    for (const relPosix of conflictFiles) {
      if (!Object.prototype.hasOwnProperty.call(resolvedFilesMap, relPosix)) {
        return { ok: false, reason: `Resolver output missing conflicted file '${relPosix}'` };
      }
      const content = resolvedFilesMap[relPosix];
      if (typeof content !== 'string') {
        return { ok: false, reason: `Resolver content for '${relPosix}' must be a string` };
      }
      if (/^(?:<{7}|={7}$|>{7})/m.test(content)) {
        return { ok: false, reason: `Resolver output for '${relPosix}' still contains conflict markers` };
      }
      const targetAbs = resolveContainedPath(this.target, relPosix);
      plannedWrites.push({ relPosix, targetAbs, buffer: Buffer.from(content, 'utf8') });
    }

    for (const key of Object.keys(resolvedFilesMap)) {
      const normKey = normalizePosixPath(key);
      if (!conflictFiles.has(normKey)) {
        return { ok: false, reason: `Resolver attempted out-of-scope write to non-conflicted file '${key}'` };
      }
    }

    const resolvedList = [];
    for (const w of plannedWrites) {
      fs.mkdirSync(path.dirname(w.targetAbs), { recursive: true });
      fs.writeFileSync(w.targetAbs, w.buffer);
      this.fileOwners.set(w.relPosix, {
        nodeId,
        role,
        action: 'write',
        sha256: sha256Buffer(w.buffer),
      });
      resolvedList.push({ file: w.relPosix, resolution: 'semantic', reason: 'content_conflict' });
    }

    const record = {
      nodeId,
      role,
      worktreePath,
      outcome: MERGE_OUTCOME.RESOLVED_SEMANTIC,
      strategy: this.strategy,
      touchedFiles: [...conflictFiles],
      autoMergedFiles: [],
      resolvedFiles: resolvedList,
      conflicts: [],
      timestamp: new Date().toISOString(),
    };
    this._appendRecord(record);
    return { ok: true, ...record };
  }

  _appendRecord(record) {
    this.records.push(record);
    try {
      const metaDir = resolveRunWorktreeMetaDir(this.target, this.runId);
      const mergesPath = path.join(metaDir, 'merges.json');
      const existing = readJsonSafe(mergesPath, {
        runId: this.runId,
        baseCommit: this.baseCommit,
        strategy: this.strategy,
        updatedAt: new Date().toISOString(),
        merges: [],
      });
      existing.merges.push(record);
      existing.updatedAt = new Date().toISOString();
      writeJsonAtomic(mergesPath, existing);
    } catch {
      // 账本落盘失败不影响主执行结果
    }
  }
}

/**
 * 读取指定 Run 的 worktree 隔离与合并仲裁账本
 */
export function readWorktreeRecords(target, runId) {
  if (!target || !runId) {
    return { runId: runId || null, baseCommit: null, worktrees: [], merges: [] };
  }
  const metaDir = resolveRunWorktreeMetaDir(target, runId);
  const manifest = readJsonSafe(path.join(metaDir, 'manifest.json'), null);
  const mergesDoc = readJsonSafe(path.join(metaDir, 'merges.json'), null);

  const worktrees = manifest && manifest.worktrees
    ? Object.values(manifest.worktrees).map((w) => ({
        ...w,
        existsOnDisk: Boolean(w.worktreePath && fs.existsSync(w.worktreePath)),
      }))
    : [];

  return {
    runId,
    baseCommit: manifest?.baseCommit || mergesDoc?.baseCommit || null,
    strategy: mergesDoc?.strategy || null,
    worktrees,
    merges: Array.isArray(mergesDoc?.merges) ? mergesDoc.merges : [],
  };
}

/**
 * 列出目标项目下由 DAG 引擎托管的所有 worktree 目录与状态
 */
export async function listManagedWorktrees(target, { runId = null } = {}) {
  const targetAbs = path.resolve(target || process.cwd());
  const baseRoot = path.resolve(targetAbs, WORKTREE_BASE_DIR_REL);
  const items = [];

  // 1. 获取 git worktree list 注册状态
  const gitRegistered = new Set();
  const gitList = await execGit(['worktree', 'list', '--porcelain'], { cwd: targetAbs });
  if (gitList.ok && gitList.stdout) {
    for (const line of String(gitList.stdout).split(/\r?\n/)) {
      if (line.startsWith('worktree ')) {
        const p = path.resolve(line.slice('worktree '.length).trim());
        gitRegistered.add(process.platform === 'win32' ? p.toLowerCase() : p);
      }
    }
  }

  if (!fs.existsSync(baseRoot)) {
    return items;
  }

  const runDirs = fs.readdirSync(baseRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
  for (const runDir of runDirs) {
    if (runId && runDir.name !== runId) continue;
    const runPath = path.join(baseRoot, runDir.name);
    const meta = readWorktreeRecords(targetAbs, runDir.name);
    const metaByNode = new Map(meta.worktrees.map((w) => [w.nodeId, w]));

    const nodeDirs = fs.readdirSync(runPath, { withFileTypes: true }).filter((d) => d.isDirectory());
    for (const nodeDir of nodeDirs) {
      const wtAbs = path.resolve(runPath, nodeDir.name);
      const key = process.platform === 'win32' ? wtAbs.toLowerCase() : wtAbs;
      const registered = gitRegistered.has(key);
      const rec = metaByNode.get(nodeDir.name);

      let status = rec?.status || (registered ? 'orphaned' : 'stale');
      if (status === 'removed') {
        status = 'orphaned';
      }

      items.push({
        runId: runDir.name,
        nodeId: nodeDir.name,
        worktreePath: wtAbs,
        relativePath: normalizePosixPath(path.relative(targetAbs, wtAbs)),
        baseCommit: rec?.baseCommit || meta.baseCommit || null,
        registeredInGit: registered,
        status,
        updatedAt: rec?.updatedAt || null,
      });
    }
  }

  items.sort((a, b) => `${a.runId}/${a.nodeId}`.localeCompare(`${b.runId}/${b.nodeId}`));
  return items;
}

/**
 * 清理回收托管的 DAG worktree（支持指定 runId、全量回收与 dry-run 预览）
 */
export async function pruneManagedWorktrees(target, { runId = null, all = false, dryRun = false } = {}) {
  const targetAbs = path.resolve(target || process.cwd());
  const managed = await listManagedWorktrees(targetAbs, { runId });

  // 默认清理非 active 或全部（当指定 --run 或 --all 时连同 retained/conflicted 一并回收）；
  // RUNNING Run 的 active worktree 可能正被另一终端的 dag run --isolate 使用，跳过不回收。
  // 'RUNNING' 与 dag-engine 的 RUN_STATUS.RUNNING 对齐，用字面量避免反向导入 dag-engine 成环。
  const runningRuns = new Map();
  const isRunRunning = (rid) => {
    if (!runningRuns.has(rid)) {
      const snapshot = readJsonSafe(path.join(targetAbs, DAG_RUNS_DIR_REL, `${rid}.json`), null);
      runningRuns.set(rid, snapshot?.status === 'RUNNING');
    }
    return runningRuns.get(rid);
  };
  const candidates = [];
  const skippedActive = [];
  for (const item of managed) {
    if (item.status === 'active' && isRunRunning(item.runId)) {
      skippedActive.push(item);
    } else if (runId || all || item.status !== 'active') {
      candidates.push(item);
    }
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      candidates,
      skippedActive,
      pruned: [],
    };
  }

  const manager = new WorktreeSandboxManager({ target: targetAbs });
  const pruned = [];
  for (const item of candidates) {
    await manager.teardown({
      runId: item.runId,
      nodeId: item.nodeId,
      worktreePath: item.worktreePath,
      status: 'pruned',
    });
    pruned.push(item);
  }

  await execGit(['worktree', 'prune'], { cwd: targetAbs });

  return {
    ok: true,
    dryRun: false,
    candidates,
    skippedActive,
    pruned,
  };
}
