// DAG / 工单 / 自愈 / Worktree 一体化实时驾驶舱后端模块（随引擎模板分发，零外部依赖）
// 只操作目标项目 .agents/cache/dag-runs/ 与 .agents/cache/dag-worktrees/ 下的机器事实。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';

export const DAG_RUNS_REL = path.join('.agents', 'cache', 'dag-runs');
export const DAG_WORKTREES_REL = path.join('.agents', 'cache', 'dag-worktrees');

const SAFE_DAG_ID_RE = /^[a-zA-Z0-9._-]{1,80}$/;
const ABORTABLE_RUN_STATUSES = new Set(['PENDING', 'RUNNING', 'SUSPENDED']);
const NON_TERMINAL_NODE_STATUSES = new Set(['PENDING', 'READY', 'RUNNING']);

export function isValidDagRunId(runId) {
  if (typeof runId !== 'string') return false;
  const s = runId.trim();
  if (!s || s === '.' || s === '..') return false;
  if (s.includes('/') || s.includes('\\') || s.includes('..')) return false;
  return SAFE_DAG_ID_RE.test(s);
}

function normalizePosix(p) {
  return String(p || '').replace(/\\/g, '/');
}

function resolveContained(baseDir, ...segments) {
  const baseAbs = path.resolve(baseDir);
  const full = path.resolve(baseAbs, ...segments);
  const rel = path.relative(baseAbs, full);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return null;
  }
  return full;
}

function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return fallback;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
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
      // ignore temp cleanup failure
    }
    throw err;
  }
}

function execGit(args, cwd) {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      { cwd, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          exitCode: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout: stdout || '',
          stderr: stderr || '',
        });
      },
    );
  });
}

function readJsonDir(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return [];
  let entries;
  try {
    entries = fs.readdirSync(dirPath).filter((f) => f.endsWith('.json')).sort();
  } catch {
    return [];
  }
  const items = [];
  for (const f of entries) {
    const data = readJsonSafe(path.join(dirPath, f), null);
    if (data) items.push(data);
  }
  return items;
}

/**
 * 基于 pipelineDefinition.nodes（或 snapshot.nodes 兜底）构建 Kahn 分层拓扑，供前端绘图
 */
export function buildTopologyLayers(pipelineDefinition, nodesMap = {}) {
  const defNodes = Array.isArray(pipelineDefinition?.nodes) && pipelineDefinition.nodes.length > 0
    ? pipelineDefinition.nodes
    : Object.values(nodesMap || {}).map((n) => ({
        id: n.id,
        role: n.role,
        title: n.id,
        action: 'noop',
        dependsOn: [],
      }));

  const nodeById = new Map();
  const inDegree = new Map();
  const children = new Map();
  const edges = [];

  for (const n of defNodes) {
    if (!n || !n.id) continue;
    nodeById.set(n.id, n);
    inDegree.set(n.id, 0);
    children.set(n.id, []);
  }

  for (const n of nodeById.values()) {
    const deps = Array.isArray(n.dependsOn) ? n.dependsOn : [];
    for (const dep of deps) {
      if (!nodeById.has(dep)) continue;
      inDegree.set(n.id, (inDegree.get(n.id) || 0) + 1);
      children.get(dep).push(n.id);
      edges.push({ from: dep, to: n.id });
    }
  }

  const layers = [];
  const placed = new Set();
  let frontier = [...inDegree.entries()].filter(([, d]) => d === 0).map(([id]) => id);

  while (frontier.length > 0) {
    layers.push(frontier);
    for (const id of frontier) placed.add(id);

    const nextFrontier = [];
    for (const id of frontier) {
      for (const childId of children.get(id) || []) {
        const nextDeg = (inDegree.get(childId) || 1) - 1;
        inDegree.set(childId, nextDeg);
        if (nextDeg === 0 && !placed.has(childId)) {
          nextFrontier.push(childId);
        }
      }
    }
    frontier = nextFrontier;
  }

  // 兜底任何未入层节点（防止损坏快照死循环）
  const remaining = [...nodeById.keys()].filter((id) => !placed.has(id));
  if (remaining.length > 0) {
    layers.push(remaining);
  }

  return {
    layers,
    edges,
    nodeCount: nodeById.size,
  };
}

function summarizeNodes(nodesObj = {}) {
  const stats = {
    total: 0,
    completed: 0,
    running: 0,
    pending: 0,
    failed: 0,
    blocked: 0,
    skipped: 0,
    healed: 0,
  };
  for (const state of Object.values(nodesObj || {})) {
    if (!state || typeof state !== 'object') continue;
    stats.total += 1;
    const st = String(state.status || '').toUpperCase();
    if (st === 'COMPLETED') stats.completed += 1;
    else if (st === 'RUNNING') stats.running += 1;
    else if (st === 'PENDING' || st === 'READY') stats.pending += 1;
    else if (st === 'FAILED') stats.failed += 1;
    else if (st === 'BLOCKED') stats.blocked += 1;
    else if (st === 'SKIPPED') stats.skipped += 1;
    if (state.healed) stats.healed += 1;
  }
  return stats;
}

function readRunWorktreeLedger(root, runId) {
  const runsDir = path.join(root, DAG_RUNS_REL);
  const wtMetaDir = resolveContained(runsDir, runId, 'worktrees');
  if (!wtMetaDir) {
    return { baseCommit: null, strategy: null, worktrees: [], merges: [] };
  }
  const manifest = readJsonSafe(path.join(wtMetaDir, 'manifest.json'), null);
  const mergesDoc = readJsonSafe(path.join(wtMetaDir, 'merges.json'), null);
  const worktrees = manifest && manifest.worktrees && typeof manifest.worktrees === 'object'
    ? Object.values(manifest.worktrees).map((w) => ({
        ...w,
        existsOnDisk: Boolean(w.worktreePath && fs.existsSync(w.worktreePath)),
      }))
    : [];
  return {
    baseCommit: manifest?.baseCommit || mergesDoc?.baseCommit || null,
    strategy: mergesDoc?.strategy || null,
    worktrees,
    merges: Array.isArray(mergesDoc?.merges) ? mergesDoc.merges : [],
  };
}

/**
 * 扫描目标项目下所有 DAG 运行快照，返回卡片列表与汇总指标
 */
export function scanDagRuns(root) {
  const runsDir = path.join(root, DAG_RUNS_REL);
  const runs = [];
  const summary = {
    total: 0,
    active: 0,
    completed: 0,
    failed: 0,
    suspended: 0,
    aborted: 0,
    healedTotal: 0,
    conflictsTotal: 0,
  };

  if (!fs.existsSync(runsDir)) {
    return { runs, summary };
  }

  let files = [];
  try {
    files = fs.readdirSync(runsDir).filter((f) => f.endsWith('.json'));
  } catch {
    return { runs, summary };
  }

  for (const file of files) {
    const snap = readJsonSafe(path.join(runsDir, file), null);
    if (!snap || typeof snap.runId !== 'string' || !isValidDagRunId(snap.runId)) {
      continue;
    }

    const runId = snap.runId;
    const runSubDir = resolveContained(runsDir, runId);
    const tickets = runSubDir ? readJsonDir(path.join(runSubDir, 'tickets')) : [];
    const healingRecords = runSubDir ? readJsonDir(path.join(runSubDir, 'self-healing')) : [];
    const wtLedger = readRunWorktreeLedger(root, runId);
    const nodeStats = summarizeNodes(snap.nodes);

    const status = String(snap.status || 'PENDING').toUpperCase();
    const merges = wtLedger.merges || [];
    const worktreeConflictsCount = merges.filter((m) => m.outcome === 'conflict').length;
    const autoMergedCount = merges.filter((m) => m.outcome === 'three_way_merged').length;
    const healingCount = Math.max(
      healingRecords.length,
      Number(snap.selfHealing?.totalAttempts || snap.selfHealing?.records?.length || 0),
    );

    summary.total += 1;
    if (status === 'RUNNING' || status === 'PENDING') summary.active += 1;
    else if (status === 'COMPLETED') summary.completed += 1;
    else if (status === 'FAILED') summary.failed += 1;
    else if (status === 'SUSPENDED') summary.suspended += 1;
    else if (status === 'ABORTED') summary.aborted += 1;
    summary.healedTotal += nodeStats.healed;
    summary.conflictsTotal += worktreeConflictsCount;

    runs.push({
      runId,
      pipeline: snap.pipeline || snap.pipelineDefinition?.name || runId,
      pipelineVersion: snap.pipelineVersion || snap.pipelineDefinition?.version || 1,
      status,
      startedAt: snap.startedAt || null,
      updatedAt: snap.updatedAt || snap.startedAt || null,
      finishedAt: snap.finishedAt || null,
      maxConcurrency: snap.maxConcurrency || snap.pipelineDefinition?.maxConcurrency || 1,
      nodeStats,
      ticketsCount: tickets.length,
      healingCount,
      worktreeMergesCount: merges.length,
      worktreeConflictsCount,
      autoMergedCount,
      features: {
        selfHealEnabled: Boolean(snap.selfHealing?.enabled || healingCount > 0),
        isolationEnabled: Boolean(snap.isolation?.enabled || merges.length > 0 || wtLedger.worktrees.length > 0),
        mergeStrategy: snap.isolation?.strategy || wtLedger.strategy || null,
      },
    });
  }

  runs.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  return { runs, summary };
}

/**
 * 列出目标项目托管的所有 DAG Worktree 沙箱目录与状态
 */
export async function listDagWorktrees(root, { runId = null } = {}) {
  const rootAbs = path.resolve(root);
  const wtBase = path.join(rootAbs, DAG_WORKTREES_REL);
  const items = [];

  if (runId !== null && !isValidDagRunId(runId)) {
    return items;
  }

  const gitRegistered = new Set();
  const gitList = await execGit(['worktree', 'list', '--porcelain'], rootAbs);
  if (gitList.ok && gitList.stdout) {
    for (const line of gitList.stdout.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) {
        const p = path.resolve(line.slice('worktree '.length).trim());
        gitRegistered.add(process.platform === 'win32' ? p.toLowerCase() : p);
      }
    }
  }

  if (!fs.existsSync(wtBase)) {
    return items;
  }

  let runDirs = [];
  try {
    runDirs = fs.readdirSync(wtBase, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return items;
  }

  for (const runDir of runDirs) {
    if (!isValidDagRunId(runDir.name)) continue;
    if (runId && runDir.name !== runId) continue;

    const runPath = path.join(wtBase, runDir.name);
    const ledger = readRunWorktreeLedger(rootAbs, runDir.name);
    const metaByNode = new Map(ledger.worktrees.map((w) => [w.nodeId, w]));

    let nodeDirs = [];
    try {
      nodeDirs = fs.readdirSync(runPath, { withFileTypes: true }).filter((d) => d.isDirectory());
    } catch {
      continue;
    }

    for (const nodeDir of nodeDirs) {
      const wtAbs = path.resolve(runPath, nodeDir.name);
      const key = process.platform === 'win32' ? wtAbs.toLowerCase() : wtAbs;
      const registeredInGit = gitRegistered.has(key);
      const rec = metaByNode.get(nodeDir.name);

      let status = rec?.status || (registeredInGit ? 'orphaned' : 'stale');
      if (status === 'removed' || status === 'merged') {
        status = 'orphaned';
      }

      items.push({
        runId: runDir.name,
        nodeId: nodeDir.name,
        worktreePath: wtAbs,
        relativePath: normalizePosix(path.relative(rootAbs, wtAbs)),
        baseCommit: rec?.baseCommit || ledger.baseCommit || null,
        registeredInGit,
        status,
        updatedAt: rec?.updatedAt || null,
      });
    }
  }

  items.sort((a, b) => `${a.runId}/${a.nodeId}`.localeCompare(`${b.runId}/${b.nodeId}`));
  return items;
}

/**
 * 聚合指定 DAG Run 的四维详情：快照与拓扑、工单蒸馏、自愈事件、Worktree 合并账本
 */
export async function getDagRunDetail(root, runId) {
  if (!isValidDagRunId(runId)) return null;
  const runsDir = path.join(root, DAG_RUNS_REL);
  const snapFile = resolveContained(runsDir, `${runId}.json`);
  if (!snapFile) return null;

  const snapshot = readJsonSafe(snapFile, null);
  if (!snapshot) return null;

  const runSubDir = resolveContained(runsDir, runId);
  const tickets = runSubDir ? readJsonDir(path.join(runSubDir, 'tickets')) : [];
  const selfHealing = runSubDir ? readJsonDir(path.join(runSubDir, 'self-healing')) : [];
  const worktreeLedger = readRunWorktreeLedger(root, runId);
  const managedWorktrees = await listDagWorktrees(root, { runId });
  const topology = buildTopologyLayers(snapshot.pipelineDefinition, snapshot.nodes);

  // 合并节点定义元数据与运行态状态，方便前端直接渲染
  const defById = new Map(
    (snapshot.pipelineDefinition?.nodes || []).map((n) => [n.id, n]),
  );
  const ticketByNode = new Map(tickets.map((t) => [t.nodeId, t]));
  const mergeByNode = new Map((worktreeLedger.merges || []).map((m) => [m.nodeId, m]));

  const enrichedNodes = {};
  for (const [id, state] of Object.entries(snapshot.nodes || {})) {
    const def = defById.get(id) || {};
    const tkt = ticketByNode.get(id) || null;
    const mrg = mergeByNode.get(id) || null;
    enrichedNodes[id] = {
      ...state,
      title: def.title || id,
      action: def.action || 'noop',
      dependsOn: Array.isArray(def.dependsOn) ? def.dependsOn : [],
      isolation: def.isolation || null,
      ticketId: tkt?.ticketId || snapshot.ticketIds?.[id] || null,
      ticketStatus: tkt?.status || null,
      mergeRecord: mrg,
    };
  }

  return {
    runId,
    snapshot,
    nodeStats: summarizeNodes(snapshot.nodes),
    topology,
    nodes: enrichedNodes,
    tickets,
    selfHealing,
    worktree: {
      ...worktreeLedger,
      managedWorktrees,
    },
  };
}

async function removeSingleWorktree(rootAbs, wtAbs) {
  const wtBase = path.resolve(rootAbs, DAG_WORKTREES_REL);
  const rel = path.relative(wtBase, path.resolve(wtAbs));
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Refusing to remove worktree outside ${DAG_WORKTREES_REL}`);
  }

  await execGit(['worktree', 'remove', '--force', wtAbs], rootAbs);
  if (fs.existsSync(wtAbs)) {
    for (let i = 0; i < 3; i += 1) {
      try {
        fs.rmSync(wtAbs, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 40 * (i + 1)));
      }
    }
  }

  const parentDir = path.dirname(wtAbs);
  try {
    if (parentDir !== wtBase && fs.existsSync(parentDir) && fs.readdirSync(parentDir).length === 0) {
      fs.rmdirSync(parentDir);
    }
  } catch {
    // ignore non-empty dir
  }
}

function updateManifestStatus(rootAbs, runId, nodeId, status) {
  const runsDir = path.join(rootAbs, DAG_RUNS_REL);
  const manifestPath = resolveContained(runsDir, runId, 'worktrees', 'manifest.json');
  if (!manifestPath || !fs.existsSync(manifestPath)) return;
  const manifest = readJsonSafe(manifestPath, null);
  if (!manifest || !manifest.worktrees || !manifest.worktrees[nodeId]) return;
  manifest.worktrees[nodeId].status = status;
  manifest.worktrees[nodeId].updatedAt = new Date().toISOString();
  if (status === 'pruned' || status === 'aborted') {
    manifest.worktrees[nodeId].removedAt = new Date().toISOString();
  }
  manifest.updatedAt = new Date().toISOString();
  try {
    writeJsonAtomic(manifestPath, manifest);
  } catch {
    // ignore manifest update error
  }
}

/**
 * 安全清理回收托管的 DAG Worktree（严格限定于 .agents/cache/dag-worktrees/ 内）
 */
export async function pruneDagWorktreesSafe(root, { runId = null, all = false, dryRun = false } = {}) {
  const rootAbs = path.resolve(root);
  if (runId !== null && !isValidDagRunId(runId)) {
    return { ok: false, statusCode: 400, error: '非法的 runId 格式' };
  }

  const managed = await listDagWorktrees(rootAbs, { runId });

  // active 且所属 Run 快照仍为 RUNNING 的 worktree 可能正被活引擎使用，跳过以免拆掉运行中沙箱
  const runStatusCache = new Map();
  const runStatusOf = (rid) => {
    if (!runStatusCache.has(rid)) {
      const snapFile = resolveContained(path.join(rootAbs, DAG_RUNS_REL), `${rid}.json`);
      const snap = snapFile ? readJsonSafe(snapFile, null) : null;
      runStatusCache.set(rid, String(snap?.status || '').toUpperCase());
    }
    return runStatusCache.get(rid);
  };

  const candidates = [];
  const skippedActive = [];
  for (const item of managed) {
    if (item.status === 'active' && runStatusOf(item.runId) === 'RUNNING') {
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

  const pruned = [];
  for (const item of candidates) {
    await removeSingleWorktree(rootAbs, item.worktreePath);
    updateManifestStatus(rootAbs, item.runId, item.nodeId, 'pruned');
    pruned.push(item);
  }

  await execGit(['worktree', 'prune'], rootAbs);

  return {
    ok: true,
    dryRun: false,
    candidates,
    skippedActive,
    pruned,
  };
}

/**
 * 安全中止处于 PENDING / RUNNING / SUSPENDED 的 DAG 运行（原子写快照 + 清理关联活跃 worktree）
 */
export async function abortDagRunSafe(root, runId, { reason = 'Aborted via workflow board cockpit' } = {}) {
  const rootAbs = path.resolve(root);
  if (!isValidDagRunId(runId)) {
    return { ok: false, statusCode: 400, error: '非法的 runId 格式' };
  }

  const runsDir = path.join(rootAbs, DAG_RUNS_REL);
  const snapFile = resolveContained(runsDir, `${runId}.json`);
  if (!snapFile || !fs.existsSync(snapFile)) {
    return { ok: false, statusCode: 404, error: `DAG Run '${runId}' 不存在` };
  }

  const snap = readJsonSafe(snapFile, null);
  if (!snap) {
    return { ok: false, statusCode: 500, error: `DAG Run '${runId}' 快照损坏` };
  }

  const currentStatus = String(snap.status || '').toUpperCase();
  if (!ABORTABLE_RUN_STATUSES.has(currentStatus)) {
    return {
      ok: false,
      statusCode: 409,
      error: `DAG Run '${runId}' 当前处于终态 '${currentStatus}'，无需中止`,
    };
  }

  const cleanReason = String(reason || 'Aborted via workflow board cockpit').slice(0, 300);
  const now = new Date().toISOString();

  snap.status = 'ABORTED';
  snap.finishedAt = now;
  snap.updatedAt = now;

  if (snap.nodes && typeof snap.nodes === 'object') {
    for (const nodeState of Object.values(snap.nodes)) {
      if (!nodeState || typeof nodeState !== 'object') continue;
      if (NON_TERMINAL_NODE_STATUSES.has(String(nodeState.status || '').toUpperCase())) {
        nodeState.status = 'SKIPPED';
        nodeState.blockReason = cleanReason;
        nodeState.finishedAt = now;
      }
    }
  }

  if (!Array.isArray(snap.history)) snap.history = [];
  snap.history.push({
    timestamp: now,
    nodeId: null,
    from: currentStatus,
    to: 'ABORTED',
    reason: cleanReason,
    source: 'board-cockpit',
  });

  writeJsonAtomic(snapFile, snap);

  // 若存在该 Run 的活跃 worktree，同步安全清理。
  // 中止前快照为 RUNNING 时引擎可能仍在这些 worktree 内执行节点（引擎侧检测到 ABORTED 后自行退出），
  // 此时跳过删除以免拆掉活沙箱，残留 worktree 留给 prune 按钮清理。
  const activeWts = (await listDagWorktrees(rootAbs, { runId }))
    .filter((w) => w.status === 'active');
  if (currentStatus === 'RUNNING') {
    return {
      ok: true,
      runId,
      status: 'ABORTED',
      reason: cleanReason,
      cleanedWorktrees: 0,
      skippedWorktrees: activeWts.map((w) => ({
        runId: w.runId,
        nodeId: w.nodeId,
        worktreePath: w.worktreePath,
      })),
      worktreeSkipReason: '中止前快照为 RUNNING，引擎可能仍持有活跃 Worktree，已跳过删除；可待引擎退出后用「清理 Worktree」回收',
    };
  }

  for (const wt of activeWts) {
    await removeSingleWorktree(rootAbs, wt.worktreePath);
    updateManifestStatus(rootAbs, wt.runId, wt.nodeId, 'aborted');
  }
  if (activeWts.length > 0) {
    await execGit(['worktree', 'prune'], rootAbs);
  }

  return {
    ok: true,
    runId,
    status: 'ABORTED',
    reason: cleanReason,
    cleanedWorktrees: activeWts.length,
    skippedWorktrees: [],
  };
}
