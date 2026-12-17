// 跨运行自愈处方库与进化飞轮桥接（Cross-Run Prescription Flywheel）
// 单源存储：.agents/notes/prescriptions.json（与 templates/engine/.agents/scripts/self-healing-prescriptions.mjs 及 skill-optimizer.mjs 完全兼容）
// 零外部运行时依赖，使用 Node.js >= 22 原生 node:fs, node:path, node:crypto。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { writeAtomicSync } from '../install/atomic.mjs';
import { HEALING_STATUS } from './self-healing.mjs';
import { scrubSecrets } from './ticket-router.mjs';
import { scanContentForTaint, recordTaintEvent } from '../governance/runtime-defense.mjs';
import { DAG_RUNS_DIR_REL, SAFE_ID_RE } from './dag/constants.mjs';

export const PRESCRIPTION_STORE_REL = path.join('.agents', 'notes', 'prescriptions.json');
export const LEGACY_PRESCRIPTION_STORE_REL = path.join('.agents', 'prescriptions.jsonl');
export const SKILL_PROPOSALS_DIR_REL = path.join('.agents', 'cache', 'skill-proposals');

export const PRESCRIPTION_CATEGORIES = Object.freeze([
  'touch-set',
  'semantic-sandbox',
  'arch',
  'test-failure',
  'syntax',
  'template-lint',
  'artifact-missing',
  'policy-drift',
  'budget-exceeded',
  'general',
]);

const VALID_CATEGORIES = new Set(PRESCRIPTION_CATEGORIES);

function normalizePosix(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function sanitizePrescriptionText(value) {
  return typeof value === 'string' ? scrubSecrets(value).trim() : '';
}

export function scanPrescriptionTaint(rx) {
  const parts = [
    rx?.failurePattern,
    rx?.rootCause,
    rx?.actionableFix,
    rx?.summary,
    ...(Array.isArray(rx?.prescriptions) ? rx.prescriptions : []),
    ...(Array.isArray(rx?.problems) ? rx.problems : []),
  ]
    .filter((v) => typeof v === 'string' && v.trim().length > 0);
  if (parts.length === 0) {
    return { hasTaint: false, hasCritical: false, findings: [] };
  }
  return scanContentForTaint(parts.join('\n'));
}

function safeRecordPrescriptionTaint(target, { taskId = null, findings = [], action = 'blocked_prescription' } = {}) {
  if (!target || !Array.isArray(findings) || findings.length === 0) return;
  try {
    recordTaintEvent(target, {
      source: 'prescription-flywheel',
      taskId,
      findings,
      action,
    });
  } catch {
    // 污点台账写入异常不阻断主过滤流程
  }
}

/**
 * 将 DAG 故障分类映射至全局处方库分类（瞬时环境故障返回 null，不污染代码处方库）
 */
export function mapFailureCategoryToPrescription(failureCategory) {
  switch (String(failureCategory || '').trim()) {
    case 'SYNTAX_OR_TYPE_ERROR':
      return 'syntax';
    case 'ASSERTION_OR_TEST_FAILURE':
      return 'test-failure';
    case 'LINT_OR_STYLE_VIOLATION':
      return 'template-lint';
    case 'GATEWAY_OR_BOUNDARY_VIOLATION':
      return 'touch-set';
    case 'GOVERNANCE_GATE_VIOLATION':
      return 'policy-drift';
    case 'TRANSIENT_OR_ENVIRONMENT':
      return null;
    default:
      return 'general';
  }
}

export function generatePrescriptionId(category, signature = '') {
  const normCat = String(category || 'general').trim().toLowerCase();
  const raw = `${normCat}:${String(signature || '').trim()}`;
  const hash = crypto.createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 8);
  return `rx-${normCat}-${hash}`;
}

// defaultModule：共享实现同时服务 src/（默认 workflow）与引擎模板（默认 general），
// 两侧既有默认值通过参数化保留，避免任一侧语义漂移。
export function createPrescription(opts = {}, defaultModule = 'workflow') {
  const now = new Date().toISOString();
  const rawCat = opts.category || (Array.isArray(opts.categories) && opts.categories[0]) || 'general';
  const category = VALID_CATEGORIES.has(rawCat) ? rawCat : 'general';
  const signature = sanitizePrescriptionText(
    opts.failurePattern || opts.signature || opts.rootCause || '',
  );
  const id = opts.id || generatePrescriptionId(category, signature);

  const confidence = typeof opts.confidence === 'number'
    ? Math.max(0.0, Math.min(1.0, opts.confidence))
    : 0.8;

  const rawFiles = opts.targetFiles || opts.affectedFiles || [];
  const targetFiles = Array.isArray(rawFiles)
    ? [...new Set(rawFiles.map(normalizePosix).filter(Boolean))]
    : [];

  const sanitizedPrescriptions = Array.isArray(opts.prescriptions)
    ? opts.prescriptions.map(sanitizePrescriptionText).filter(Boolean)
    : null;
  const actionableFix = sanitizePrescriptionText(
    opts.actionableFix || (sanitizedPrescriptions && sanitizedPrescriptions[0]) || '',
  );

  const item = {
    id,
    category,
    failurePattern: signature,
    rootCause: sanitizePrescriptionText(opts.rootCause || opts.summary || ''),
    actionableFix,
    targetFiles,
    affectedFiles: targetFiles,
    module: String(opts.module || defaultModule).trim(),
    confidence: Number(confidence.toFixed(2)),
    hitCount: Number(opts.hitCount || opts.retriesCount) || 0,
    successCount: Number(opts.successCount) || 0,
    failureCount: Number(opts.failureCount) || 0,
    createdAt: opts.createdAt || now,
    lastAppliedAt: opts.lastAppliedAt || null,
    decayHalfLifeDays: Number(opts.decayHalfLifeDays) || 14,
  };

  if (opts.runId) item.runId = opts.runId;
  if (sanitizedPrescriptions && sanitizedPrescriptions.length > 0) {
    item.prescriptions = sanitizedPrescriptions;
  } else if (actionableFix) {
    item.prescriptions = [actionableFix];
  } else {
    item.prescriptions = [];
  }

  if (Array.isArray(opts.occurredGates)) item.occurredGates = opts.occurredGates;
  if (Array.isArray(opts.categories)) item.categories = opts.categories;
  if (Array.isArray(opts.problems)) {
    item.problems = opts.problems.map((p) => (typeof p === 'string' ? sanitizePrescriptionText(p) : p));
  }
  if (opts.summary) item.summary = sanitizePrescriptionText(String(opts.summary));
  if (Array.isArray(opts.syncedFrom) && opts.syncedFrom.length > 0) item.syncedFrom = opts.syncedFrom;

  return item;
}

/**
 * 归一化单条处方：兼容旧版字符串处方（按关键词归类）与历史对象结构。
 * 字符串与对象均沿用引擎侧默认 module='general'，与历史 self-healing-prescriptions.mjs 一致。
 */
export function normalizePrescription(raw, fallbackRunId = '') {
  if (!raw) return null;
  if (typeof raw === 'string') {
    const s = raw.trim();
    let cat = 'general';
    if (/touch-set|未授权|白名单/i.test(s)) cat = 'touch-set';
    else if (/符号|AST|semantic/i.test(s)) cat = 'semantic-sandbox';
    else if (/架构|分层|依赖/i.test(s)) cat = 'arch';
    else if (/单测|测试|assert|FAIL/i.test(s)) cat = 'test-failure';
    else if (/语法|格式|lint/i.test(s)) cat = 'syntax';
    else if (/产物|契约|落盘/i.test(s)) cat = 'artifact-missing';
    else if (/策略|机制/i.test(s)) cat = 'policy-drift';
    else if (/体积|超限|budget/i.test(s)) cat = 'budget-exceeded';

    return createPrescription({
      id: generatePrescriptionId(cat, s),
      category: cat,
      failurePattern: s,
      rootCause: s,
      actionableFix: s,
      confidence: 0.8,
      ...(fallbackRunId ? { runId: fallbackRunId } : {}),
    }, 'general');
  }

  if (typeof raw !== 'object') return null;

  return createPrescription(
    fallbackRunId && !raw.runId ? { ...raw, runId: fallbackRunId } : raw,
    'general',
  );
}

export function normalizePrescriptionsList(list) {
  if (!Array.isArray(list)) return [];
  const result = [];
  const seen = new Set();
  for (const raw of list) {
    const rx = normalizePrescription(raw);
    if (rx && !seen.has(rx.id)) {
      seen.add(rx.id);
      result.push(rx);
    }
  }
  return result;
}

/**
 * 14 天半衰期退火衰减计算
 */
export function calculateDecayedConfidence(rx, opts = {}) {
  if (!rx) return 0.0;
  const now = opts.now || Date.now();
  const halfLifeDays = rx.decayHalfLifeDays || opts.halfLifeDays || 14;
  const confidenceRaw = Number(rx.confidence);
  const confidence = Number.isFinite(confidenceRaw) ? confidenceRaw : 0;
  const referenceTime = new Date(rx.lastAppliedAt || rx.createdAt).getTime();
  // 时间非法时不衰减（否则 NaN 会让 prunePrescriptions 静默丢弃记录）——返回原始可信度
  if (Number.isNaN(referenceTime)) return confidence;

  const elapsedDays = Math.max(0, (now - referenceTime) / (1000 * 60 * 60 * 24));
  if (elapsedDays <= halfLifeDays) {
    return confidence;
  }

  const overtime = elapsedDays - halfLifeDays;
  const factor = Math.pow(0.5, overtime / halfLifeDays);
  return Number(Math.max(0.0, confidence * factor).toFixed(3));
}

export function prunePrescriptions(list, opts = {}) {
  const normList = normalizePrescriptionsList(list);
  const minConfidence = typeof opts.minConfidence === 'number' ? opts.minConfidence : 0.2;
  const maxItems = typeof opts.maxItems === 'number' ? opts.maxItems : 50;
  const now = opts.now || Date.now();

  const scored = [];
  for (const rx of normList) {
    const decayed = calculateDecayedConfidence(rx, { now });
    if (decayed >= minConfidence) {
      scored.push({ rx, decayed });
    }
  }

  scored.sort((a, b) => {
    if (b.decayed !== a.decayed) return b.decayed - a.decayed;
    return (b.rx.hitCount || 0) - (a.rx.hitCount || 0);
  });

  return scored.slice(0, maxItems).map((entry) => entry.rx);
}

/**
 * 从单个处方 JSON 文件加载；损坏时先 rename 为 .corrupt-<ts> 再返回空，避免后续 save 覆写丢数据。
 */
export function loadPrescriptionFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return normalizePrescriptionsList(raw);
  } catch (err) {
    try {
      const corruptBackup = `${filePath}.corrupt-${Date.now()}`;
      fs.renameSync(filePath, corruptBackup);
      console.warn(`[prescription-flywheel] prescription store is corrupt; backed up to ${corruptBackup}: ${err.message}`);
    } catch {
      /* 备份失败不影响返回空列表，损坏文件保留原处待人工处理 */
    }
    return [];
  }
}

/**
 * 从单源 .agents/notes/prescriptions.json 加载处方库（无主文件时兼容只读 legacy jsonl）
 * 移除条件：目标项目已生成 prescriptions.json（迁移只在读取时触发，不写回旧格式）；下个主版本评估删除。
 */
export function loadPrescriptionStore(target) {
  if (!target) return [];
  const canonical = path.resolve(target, PRESCRIPTION_STORE_REL);
  if (fs.existsSync(canonical)) return loadPrescriptionFile(canonical);

  const legacy = path.resolve(target, LEGACY_PRESCRIPTION_STORE_REL);
  if (!fs.existsSync(legacy)) return [];
  const list = [];
  try {
    for (const line of fs.readFileSync(legacy, 'utf8').split('\n').filter(Boolean)) {
      try {
        list.push(JSON.parse(line));
      } catch {
        // skip malformed line
      }
    }
  } catch {
    return [];
  }
  return normalizePrescriptionsList(list);
}

export function savePrescriptionStore(target, list) {
  if (!target) return false;
  const canonical = path.resolve(target, PRESCRIPTION_STORE_REL);
  const pruned = prunePrescriptions(list);
  const safeList = [];
  for (const rx of pruned) {
    const taint = scanPrescriptionTaint(rx);
    if (taint.hasTaint) {
      safeRecordPrescriptionTaint(target, {
        taskId: rx.runId || null,
        findings: taint.findings,
        action: 'blocked_prescription_store',
      });
      continue;
    }
    safeList.push(rx);
  }
  fs.mkdirSync(path.dirname(canonical), { recursive: true });
  writeAtomicSync(canonical, JSON.stringify(safeList, null, 2) + '\n');
  return true;
}

function tokenizeKeywords(text) {
  return new Set(
    String(text || '')
      .toLowerCase()
      .split(/[^a-z0-9_.\-/]+/)
      .filter((tok) => tok.length >= 3),
  );
}

/**
 * 多维加权检索最匹配当前故障的历史处方（类别 0.4 + 文件重合 0.3 + 签名关键词 0.3）× 退火置信度
 */
export function matchPrescriptionsForFailure(
  prescriptions,
  {
    classification,
    failingFiles = [],
    module = '',
    threshold = 0.25,
    topK = 3,
    now = Date.now(),
    target = null,
    runId = null,
  } = {},
) {
  const list = normalizePrescriptionsList(prescriptions);
  if (list.length === 0 || !classification) return [];

  const targetCat = mapFailureCategoryToPrescription(classification.category);
  if (!targetCat) return [];

  const queryFiles = new Set((failingFiles || classification.failingFiles || []).map(normalizePosix).filter(Boolean));
  const queryText = [
    ...(classification.signatures || []),
    ...(classification.rootCauses || []),
    classification.summary || '',
  ].join(' ');
  const queryTokens = tokenizeKeywords(queryText);

  const scored = [];
  for (const rx of list) {
    const taint = scanPrescriptionTaint(rx);
    if (taint.hasTaint) {
      if (target) {
        safeRecordPrescriptionTaint(target, {
          taskId: runId || null,
          findings: taint.findings,
          action: 'blocked_prescription_recall',
        });
      }
      continue;
    }
    const decayedConfidence = calculateDecayedConfidence(rx, { now });
    if (decayedConfidence < 0.2) continue;

    // 1. 类别匹配 (0.40)
    const catScore = rx.category === targetCat ? 1.0 : (rx.category === 'general' ? 0.3 : 0.0);

    // 2. 文件重合度 (0.30)
    let fileScore = 0;
    const rxFiles = new Set((rx.targetFiles || []).map(normalizePosix));
    if (queryFiles.size > 0 && rxFiles.size > 0) {
      let overlap = 0;
      for (const f of queryFiles) {
        if (rxFiles.has(f)) overlap += 1;
      }
      fileScore = overlap / Math.max(queryFiles.size, rxFiles.size);
    } else if (module && rx.module && rx.module === module) {
      fileScore = 0.5;
    }

    // 3. 签名与关键词重合度 (0.30)
    let sigScore = 0;
    const rxTokens = tokenizeKeywords(`${rx.failurePattern} ${rx.rootCause} ${rx.actionableFix}`);
    if (queryTokens.size > 0 && rxTokens.size > 0) {
      let tokenOverlap = 0;
      for (const t of queryTokens) {
        if (rxTokens.has(t)) tokenOverlap += 1;
      }
      sigScore = tokenOverlap / Math.max(1, Math.min(queryTokens.size, rxTokens.size));
    }

    const rawScore = 0.4 * catScore + 0.3 * fileScore + 0.3 * sigScore;
    const weightedScore = Number((rawScore * decayedConfidence).toFixed(3));
    if (weightedScore >= threshold) {
      scored.push({
        ...rx,
        decayedConfidence,
        matchScore: weightedScore,
      });
    }
  }

  scored.sort((a, b) => b.matchScore - a.matchScore);
  return scored.slice(0, Math.max(1, topK));
}

/**
 * 将 DAG 自愈执行结果（成功巩固/新处方沉淀，失败/震荡降权）闭环写回 .agents/notes/prescriptions.json
 */
export function recordDagHealingOutcome(
  target,
  {
    runId = null,
    classification,
    plan = null,
    succeeded = false,
    matchedPrescriptionIds = [],
    module = 'workflow',
  } = {},
) {
  if (!target || !classification) {
    return { updated: false, createdId: null, updatedIds: [] };
  }

  const rxCat = mapFailureCategoryToPrescription(classification.category);
  if (!rxCat) {
    // 瞬时环境故障不污染处方库
    return { updated: false, createdId: null, updatedIds: [], skippedTransient: true };
  }

  const store = loadPrescriptionStore(target);
  const byId = new Map(store.map((rx) => [rx.id, rx]));
  const now = new Date().toISOString();
  const updatedIds = [];

  // 1. 反馈更新本次已引用的历史处方
  for (const id of matchedPrescriptionIds || []) {
    const rx = byId.get(id);
    if (!rx) continue;
    rx.hitCount = (rx.hitCount || 0) + 1;
    rx.lastAppliedAt = now;
    if (succeeded) {
      rx.successCount = (rx.successCount || 0) + 1;
      rx.confidence = Number(Math.min(1.0, (rx.confidence || 0.7) + 0.1).toFixed(2));
    } else {
      rx.failureCount = (rx.failureCount || 0) + 1;
      rx.confidence = Number(Math.max(0.2, (rx.confidence || 0.7) - 0.2).toFixed(2));
    }
    updatedIds.push(id);
  }

  // 2. 自愈成功时：沉淀或合并一条新经验处方，供后续运行与 evolution/optimize-skill 使用
  let createdId = null;
  let blockedTaint = false;
  let taintFindings = [];
  if (succeeded) {
    const primarySig = (classification.signatures && classification.signatures[0])
      || classification.summary
      || `${classification.category} on ${plan?.targetNodeId || 'node'}`;
    const targetFiles = classification.failingFiles || plan?.failingFiles || [];
    const actionableFix = plan?.remediationIntent
      || `Follow verified self-healing remediation for ${rxCat}: ${primarySig}`;

    const candidate = createPrescription({
      category: rxCat,
      failurePattern: primarySig,
      rootCause: classification.summary || primarySig,
      actionableFix,
      targetFiles,
      module,
      runId: runId || undefined,
      confidence: 0.8,
      hitCount: 1,
      successCount: 1,
      lastAppliedAt: now,
    });

    const taint = scanPrescriptionTaint(candidate);
    if (taint.hasTaint) {
      blockedTaint = true;
      taintFindings = taint.findings;
      safeRecordPrescriptionTaint(target, {
        taskId: runId || null,
        findings: taint.findings,
        action: 'blocked_prescription_write',
      });
    } else if (byId.has(candidate.id)) {
      const existing = byId.get(candidate.id);
      if (!updatedIds.includes(existing.id)) {
        existing.hitCount = (existing.hitCount || 0) + 1;
        existing.successCount = (existing.successCount || 0) + 1;
        existing.lastAppliedAt = now;
        existing.confidence = Number(Math.min(1.0, (existing.confidence || 0.8) + 0.1).toFixed(2));
        existing.targetFiles = [...new Set([...(existing.targetFiles || []), ...targetFiles])];
        existing.affectedFiles = existing.targetFiles;
        updatedIds.push(existing.id);
      }
    } else {
      store.push(candidate);
      byId.set(candidate.id, candidate);
      createdId = candidate.id;
      updatedIds.push(candidate.id);
    }
  }

  if (updatedIds.length > 0 || createdId) {
    savePrescriptionStore(target, [...byId.values()]);
  }

  return {
    updated: updatedIds.length > 0 || Boolean(createdId),
    createdId,
    updatedIds,
    ...(blockedTaint ? { blockedTaint: true, taintFindings } : {}),
  };
}

/**
 * 批量扫描历史 DAG Runs 下的 self-healing/*.json，幂等蒸馏并同步至 .agents/notes/prescriptions.json
 */
export function syncDagRunsToPrescriptions(target, { runId = null } = {}) {
  if (runId != null && (typeof runId !== 'string' || !SAFE_ID_RE.test(runId))) {
    const err = new Error(`Invalid DAG runId '${runId}': must match ${SAFE_ID_RE}`);
    err.code = 'INVALID_RUN_ID';
    throw err;
  }

  const targetAbs = path.resolve(target || process.cwd());
  const runsDir = path.join(targetAbs, DAG_RUNS_DIR_REL);
  if (!fs.existsSync(runsDir)) {
    return { syncedCount: 0, totalPrescriptions: loadPrescriptionStore(targetAbs).length, updatedIds: [] };
  }

  const runDirs = runId
    ? [runId]
    : fs.readdirSync(runsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);

  let syncedCount = 0;
  const updatedSet = new Set();

  for (const rId of runDirs) {
    const healDir = path.join(runsDir, rId, 'self-healing');
    if (!fs.existsSync(healDir)) continue;
    let files = [];
    try {
      files = fs.readdirSync(healDir).filter((f) => f.endsWith('.json')).sort();
    } catch {
      continue;
    }
    for (const f of files) {
      let rec;
      try {
        rec = JSON.parse(fs.readFileSync(path.join(healDir, f), 'utf8'));
      } catch {
        continue;
      }
      if (!rec || !rec.category) continue;
      const succeeded = String(rec.status || '').toUpperCase() === HEALING_STATUS.HEALED;
      if (!succeeded) continue;

      // 幂等去重：同一来源（runId/记录文件名）只计账一次
      const sourceKey = `${rId}/${f}`;
      const alreadySynced = loadPrescriptionStore(targetAbs).some(
        (rx) => Array.isArray(rx.syncedFrom) && rx.syncedFrom.includes(sourceKey),
      );
      if (alreadySynced) continue;

      const res = recordDagHealingOutcome(targetAbs, {
        runId: rId,
        classification: {
          category: rec.category,
          signatures: rec.signatures || [],
          failingFiles: rec.failingFiles || [],
          summary: rec.summary || '',
        },
        plan: {
          planId: rec.planId,
          targetNodeId: rec.targetNodeId,
          remediationIntent: rec.remediationIntent || '',
          failingFiles: rec.failingFiles || [],
        },
        succeeded: true,
        matchedPrescriptionIds: rec.appliedPrescriptionIds || [],
      });
      if (res.updated) {
        // 为本次蒸馏涉及的处方补记来源指纹
        const store = loadPrescriptionStore(targetAbs);
        let stamped = false;
        for (const rx of store) {
          if (res.updatedIds.includes(rx.id)) {
            rx.syncedFrom = [...new Set([...(rx.syncedFrom || []), sourceKey])];
            stamped = true;
          }
        }
        if (stamped) savePrescriptionStore(targetAbs, store);
        syncedCount += 1;
        for (const id of res.updatedIds) updatedSet.add(id);
      }
    }
  }

  let proposalsGenerated = 0;
  try {
    const proposalSummary = generateEvolutionProposals(targetAbs);
    proposalsGenerated = proposalSummary.count;
  } catch {
    // 进化提案生成失败不影响主处方同步
  }

  return {
    syncedCount,
    totalPrescriptions: loadPrescriptionStore(targetAbs).length,
    updatedIds: [...updatedSet],
    proposalsGenerated,
  };
}

/**
 * 基于高频且高置信度的历史自愈处方，在 .agents/cache/skill-proposals/ 沉淀待人工/Shadow-Run 评审的演进提案（不直接修改技能正文）。
 */
export function generateEvolutionProposals(
  target,
  { minHits = 2, minConfidence = 0.65, now = Date.now(), force = false } = {},
) {
  const targetAbs = path.resolve(target || process.cwd());
  const store = loadPrescriptionStore(targetAbs);
  const proposalsDir = path.join(targetAbs, SKILL_PROPOSALS_DIR_REL);
  const proposals = [];

  for (const rx of store) {
    if (!rx || typeof rx !== 'object' || !rx.id || !SAFE_ID_RE.test(rx.id)) continue;
    const hits = Number(rx.successCount || 0);
    const decayed = calculateDecayedConfidence(rx, { now });
    if (hits < minHits || decayed < minConfidence) continue;

    const proposalPath = path.join(proposalsDir, `proposal-${rx.id}.json`);
    if (!force && fs.existsSync(proposalPath)) {
      try {
        const existing = JSON.parse(fs.readFileSync(proposalPath, 'utf8'));
        if (existing && (existing.status === 'approved' || existing.status === 'rejected')) {
          proposals.push(existing);
          continue;
        }
      } catch {
        // 损坏文件按重新生成处理
      }
    }

    const proposal = {
      schema: 'flow-kit-skill-proposal/v1',
      status: 'pending_review',
      prescriptionId: rx.id,
      category: rx.category || 'general',
      module: rx.module || 'general',
      decayedConfidence: decayed,
      successCount: hits,
      rootCause: rx.rootCause || '',
      proposedGuidance: rx.actionableFix || '',
      targetFiles: Array.isArray(rx.targetFiles) ? rx.targetFiles : [],
      recommendedCommand: `flow-kit optimize-skill --approve-proposal ${rx.id} --dry-run`,
      generatedAt: new Date(now).toISOString(),
    };
    fs.mkdirSync(proposalsDir, { recursive: true });
    writeAtomicSync(
      proposalPath,
      `${JSON.stringify(proposal, null, 2)}\n`,
    );
    proposals.push(proposal);
  }

  return {
    proposalsDir,
    count: proposals.length,
    proposals,
  };
}

function normalizeProposalId(rawId) {
  const s = typeof rawId === 'string' ? rawId.trim() : '';
  if (!s) return null;
  const rxId = s.startsWith('proposal-') ? s.slice('proposal-'.length) : s;
  if (!rxId || !SAFE_ID_RE.test(rxId)) return null;
  return rxId;
}

function resolveProposalFile(targetAbs, rawId) {
  const rxId = normalizeProposalId(rawId);
  if (!rxId) {
    const err = new Error(`Invalid evolution proposal id '${rawId}'`);
    err.code = 'BAD_ARGS';
    throw err;
  }
  const proposalsDir = path.join(targetAbs, SKILL_PROPOSALS_DIR_REL);
  const filePath = path.resolve(proposalsDir, `proposal-${rxId}.json`);
  const rel = path.relative(proposalsDir, filePath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    const err = new Error(`Proposal path escapes proposals directory: '${rawId}'`);
    err.code = 'BAD_ARGS';
    throw err;
  }
  return { rxId, filePath };
}

/**
 * 列出工作区沉淀的 Skill 演化提案（可选按 status 过滤）。
 */
export function listEvolutionProposals(target, { status = null } = {}) {
  const targetAbs = path.resolve(target || process.cwd());
  const proposalsDir = path.join(targetAbs, SKILL_PROPOSALS_DIR_REL);
  if (!fs.existsSync(proposalsDir)) return [];

  let files = [];
  try {
    files = fs.readdirSync(proposalsDir).filter((f) => /^proposal-.+\.json$/i.test(f));
  } catch {
    return [];
  }

  const wantedStatus = status ? String(status).trim().toLowerCase() : null;
  const proposals = [];
  for (const file of files) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(proposalsDir, file), 'utf8'));
      if (!parsed || typeof parsed !== 'object') continue;
      if (wantedStatus && String(parsed.status || '').toLowerCase() !== wantedStatus) continue;
      proposals.push(parsed);
    } catch {
      // 忽略损坏提案文件
    }
  }
  proposals.sort((a, b) => String(b.generatedAt || '').localeCompare(String(a.generatedAt || '')));
  return proposals;
}

/**
 * 读取指定 ID 的 Skill 演化提案详情。
 */
export function getEvolutionProposal(target, proposalId) {
  const targetAbs = path.resolve(target || process.cwd());
  const { filePath } = resolveProposalFile(targetAbs, proposalId);
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildProposalSkillBlock(rxId, proposal) {
  return [
    `<!-- flow-kit:proposal:${rxId}:start -->`,
    `### Evolution Guidance (${proposal.prescriptionId || rxId})`,
    `- **Category**: ${proposal.category || 'general'}`,
    `- **Root Cause**: ${proposal.rootCause || 'N/A'}`,
    `- **Actionable Fix**: ${proposal.proposedGuidance || 'N/A'}`,
    `<!-- flow-kit:proposal:${rxId}:end -->`,
  ].join('\n');
}

/**
 * 人工审阅（批准/驳回）处方演化提案；批准且指定 --skill 时带污点扫描与锚点幂等写入 .agents/skills/<skill>/SKILL.md。
 */
export function reviewEvolutionProposal(
  target,
  proposalId,
  { decision, reviewer = 'user', comment = null, skill = null, dryRun = false, now = Date.now() } = {},
) {
  const normDecision = String(decision || '').trim().toLowerCase();
  if (normDecision !== 'approve' && normDecision !== 'reject') {
    const err = new Error(`Invalid proposal decision '${decision}' (expected: approve | reject)`);
    err.code = 'BAD_ARGS';
    throw err;
  }

  const targetAbs = path.resolve(target || process.cwd());
  const { rxId, filePath } = resolveProposalFile(targetAbs, proposalId);
  if (!fs.existsSync(filePath)) {
    const err = new Error(`Evolution proposal '${proposalId}' not found`);
    err.code = 'PROPOSAL_NOT_FOUND';
    throw err;
  }

  let proposal;
  try {
    proposal = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (cause) {
    const err = new Error(`Failed to read evolution proposal '${proposalId}': ${cause.message}`);
    err.code = 'INVALID_JSON';
    throw err;
  }

  const cleanReviewer = reviewer ? String(reviewer).trim() : 'user';
  const cleanComment = comment ? String(comment).trim() : null;
  const nowIso = new Date(now).toISOString();

  let skillFileRel = null;
  let previewBlock = null;
  let alreadyApplied = false;

  if (normDecision === 'approve') {
    const taint = scanPrescriptionTaint({
      failurePattern: proposal.rootCause || '',
      rootCause: proposal.rootCause || '',
      actionableFix: proposal.proposedGuidance || '',
      module: proposal.module || '',
    });
    if (taint.hasTaint) {
      safeRecordPrescriptionTaint(targetAbs, {
        taskId: `proposal:${rxId}`,
        findings: taint.findings,
        action: 'blocked_proposal_apply',
      });
      const err = new Error(`Proposal '${rxId}' failed prompt-injection taint check and cannot be approved`);
      err.code = 'CONTEXT_TAINTED';
      throw err;
    }

    if (skill !== undefined && skill !== null && String(skill).trim() !== '') {
      const skillName = String(skill).trim();
      if (!/^[a-zA-Z0-9._-]{1,64}$/.test(skillName) || skillName === '.' || skillName === '..') {
        const err = new Error(`Invalid skill name '${skill}'`);
        err.code = 'BAD_ARGS';
        throw err;
      }
      const skillsBase = path.resolve(targetAbs, '.agents', 'skills');
      const skillMdAbs = path.resolve(skillsBase, skillName, 'SKILL.md');
      const relToSkills = path.relative(skillsBase, skillMdAbs);
      if (!relToSkills || relToSkills.startsWith('..') || path.isAbsolute(relToSkills)) {
        const err = new Error(`Skill path escapes .agents/skills: '${skill}'`);
        err.code = 'BAD_ARGS';
        throw err;
      }
      if (!fs.existsSync(skillMdAbs)) {
        const err = new Error(`Skill file not found: .agents/skills/${skillName}/SKILL.md`);
        err.code = 'FILE_NOT_FOUND';
        throw err;
      }

      skillFileRel = path.posix.join('.agents', 'skills', skillName, 'SKILL.md');
      previewBlock = buildProposalSkillBlock(rxId, proposal);
      const existingText = fs.readFileSync(skillMdAbs, 'utf8');
      const startMarker = `<!-- flow-kit:proposal:${rxId}:start -->`;
      const endMarker = `<!-- flow-kit:proposal:${rxId}:end -->`;
      const blockRe = new RegExp(`${escapeRegExp(startMarker)}[\\s\\S]*?${escapeRegExp(endMarker)}`);
      alreadyApplied = blockRe.test(existingText);
      const nextText = alreadyApplied
        ? existingText.replace(blockRe, previewBlock)
        : `${existingText.replace(/\s*$/, '')}\n\n${previewBlock}\n`;

      if (!dryRun) {
        writeAtomicSync(skillMdAbs, nextText);
      }
    }
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      proposalId: rxId,
      decision: normDecision,
      status: proposal.status,
      proposal,
      ...(skillFileRel ? { skillFile: skillFileRel, alreadyApplied, previewBlock } : {}),
    };
  }

  const nextProposal = {
    ...proposal,
    status: normDecision === 'approve' ? 'approved' : 'rejected',
    reviewedAt: nowIso,
    reviewer: cleanReviewer,
    ...(cleanComment ? { comment: cleanComment } : {}),
    ...(normDecision === 'approve' && skillFileRel ? { appliedSkill: String(skill).trim(), appliedSkillFile: skillFileRel } : {}),
  };
  writeAtomicSync(filePath, `${JSON.stringify(nextProposal, null, 2)}\n`);

  return {
    ok: true,
    dryRun: false,
    proposalId: rxId,
    decision: normDecision,
    status: nextProposal.status,
    proposal: nextProposal,
    ...(skillFileRel ? { skillFile: skillFileRel, alreadyApplied, previewBlock } : {}),
  };
}
