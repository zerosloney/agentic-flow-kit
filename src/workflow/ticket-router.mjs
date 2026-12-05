import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import roleRegistry from '../kernel/role-registry.cjs';

const { getRolePerspective, getRoleTokenBudget, resolveCanonicalRole } = roleRegistry;

/**
 * 工单状态常量
 */
export const TICKET_STATUS = Object.freeze({
  DRAFT: 'DRAFT',
  DISPATCHED: 'DISPATCHED',
  IN_PROGRESS: 'IN_PROGRESS',
  COMPLETED: 'COMPLETED',
  REJECTED: 'REJECTED',
});

/**
 * 角色视差类型
 */
export const PERSPECTIVES = Object.freeze({
  CODER_FOCUS: 'coder_focus',
  TESTER_FOCUS: 'tester_focus',
  REVIEWER_FOCUS: 'reviewer_focus',
  GOVERNOR_FOCUS: 'governor_focus',
  DEFAULT: 'default',
});

/**
 * 常见敏感凭证正则（脱敏阻断模式）
 */
const SECRET_PATTERNS = [
  /(?:sk-[a-zA-Z0-9]{20,64})/g,                           // OpenAI / generic API Key
  /(?:ghp_[a-zA-Z0-9]{36,40})/g,                          // GitHub Personal Access Token
  /(?:AKIA[0-9A-Z]{16})/g,                                // AWS Access Key ID
  /(?:Bearer\s+[a-zA-Z0-9_\-\.]{24,})/gi,                 // Bearer Token
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, // Private Keys
];

/**
 * ANSI 颜色与控制字符正则
 */
const ANSI_REGEX = /\x1B\[[0-?]*[ -/]*[@-~]/g;

/**
 * 路径单段白名单（与 worktree-arbiter 的 SAFE_SEGMENT_RE 同口径），阻断 runId/ticketId 拼路径时的遍历
 */
const SAFE_ID_SEGMENT_RE = /^[a-zA-Z0-9._-]+$/;

function isSafeIdSegment(value) {
  if (typeof value !== 'string') return false;
  if (!value || value === '.' || value === '..' || value.includes('/') || value.includes('\\') || value.includes('..')) {
    return false;
  }
  return SAFE_ID_SEGMENT_RE.test(value);
}

/**
 * 敏感调用高危特征
 */
const SENSITIVE_CALLS_REGEX = /\b(child_process|exec|execSync|spawn|spawnSync|eval|Function|fs\.unlink|fs\.rmdir|token|secret|password|api_key|apiKey)\b/i;

/**
 * 去除 ANSI 控制字符
 */
export function stripAnsi(text) {
  if (typeof text !== 'string') return '';
  return text.replace(ANSI_REGEX, '');
}

/**
 * 对敏感凭证进行掩码脱敏
 */
export function scrubSecrets(text) {
  if (typeof text !== 'string') return '';
  let scrubbed = text;
  for (const pattern of SECRET_PATTERNS) {
    scrubbed = scrubbed.replace(pattern, (match) => {
      if (match.startsWith('-----BEGIN')) {
        return '-----BEGIN PRIVATE KEY-----\n[REDACTED_PRIVATE_KEY]\n-----END PRIVATE KEY-----';
      }
      const prefix = match.slice(0, 4);
      return `${prefix}****[REDACTED]`;
    });
  }
  return scrubbed;
}

/**
 * 递归脱敏：对嵌套对象/数组中的所有字符串做凭证掩码，
 * 保证 artifacts / failedCases / apiSignatures / evidenceSummary 等字段不漏
 */
export function deepScrubSecrets(value) {
  if (typeof value === 'string') return scrubSecrets(value);
  if (Array.isArray(value)) return value.map(deepScrubSecrets);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      out[key] = deepScrubSecrets(val);
    }
    return out;
  }
  return value;
}

/**
 * 日志与噪声提纯压缩器 (Log & Noise Compactor)
 * 提取错误根因与首个失败堆栈，折叠大量成功单测，剥离中间草稿
 */
export function compactLogs(rawText) {
  if (!rawText || typeof rawText !== 'string') return '';
  const clean = stripAnsi(rawText);

  // 1. 折叠思考段落 <thinking>...</thinking>
  let compacted = clean.replace(/<thinking>[\s\S]*?<\/thinking>/gi, '[Thinking: synthesized intent & plan]');
  compacted = compacted.replace(/Thinking Process:[\s\S]*?(?=\n\n|\n[A-Z]|$)/gi, '[Thinking: condensed reasoning summary]\n');

  // 2. 统计并折叠海量单测通过行 (✔ test case name (12ms))
  const passLines = compacted.match(/^[ \t]*[✔√][^\n]+/gm) || [];
  if (passLines.length > 5) {
    const summary = `\n[PASS TESTS SUMMARY: ${passLines.length} test cases passed successfully]\n`;
    compacted = compacted.replace(/^[ \t]*[✔√][^\n]+\n?/gm, '');
    compacted = summary + compacted.trim();
  }

  // 3. 提取关键错误与首个核心失败调用堆栈（过滤掉无意义的 node:internal 杂音）
  const lines = compacted.split('\n');
  const filteredLines = [];
  let skippingInternal = false;

  for (const line of lines) {
    if (line.includes('node:internal/') || line.includes('node:async_hooks')) {
      if (!skippingInternal) {
        filteredLines.push('    ... [node:internal stack frames collapsed]');
        skippingInternal = true;
      }
      continue;
    }
    skippingInternal = false;
    filteredLines.push(line);
  }

  return filteredLines.join('\n').trim();
}

/**
 * 提取代码或输出中的关键接口与签名（针对 Tester 视差）
 */
export function extractApiSignatures(content) {
  if (typeof content !== 'string') return [];
  const signatures = [];
  const regex = /(?:export\s+(?:async\s+)?function\s+([a-zA-Z0-9_$]+)\s*\([^)]*\)|export\s+class\s+([a-zA-Z0-9_$]+)|export\s+const\s+([a-zA-Z0-9_$]+)\s*=\s*(?:\([^)]*\)|function))/g;
  let match;
  while ((match = regex.exec(content)) !== null) {
    signatures.push(match[0].trim());
  }
  return signatures;
}

/**
 * 提取变更中的敏感系统调用（针对 Reviewer 视差）
 */
export function detectSensitiveCallsInDiff(diffText) {
  if (typeof diffText !== 'string') return [];
  const lines = diffText.split('\n');
  const sensitiveLines = [];
  for (const line of lines) {
    if ((line.startsWith('+') || line.startsWith('>')) && SENSITIVE_CALLS_REGEX.test(line)) {
      sensitiveLines.push(line.trim());
    }
  }
  return sensitiveLines;
}

/**
 * 角色视差投影器 (Role-Perspective Projector)
 * 将上游所有 Ticket 与 Outputs 针对目标角色进行定向蒸馏
 */
export function projectRolePerspective(role, upstreamTickets = [], options = {}) {
  const perspectiveKey = getRolePerspective(role);
  const perspective = PERSPECTIVES[perspectiveKey] || PERSPECTIVES.DEFAULT;

  const artifacts = [];
  const touchedFiles = new Set();
  const upstreamSummaries = [];
  const evidenceList = [];
  let rawDiffCombined = '';
  let failedCases = [];

  for (const tkt of upstreamTickets) {
    if (!tkt) continue;
    const deliverables = tkt.deliverables || {};

    if (deliverables.summary) {
      upstreamSummaries.push(`[${tkt.role}:${tkt.nodeId}] ${deliverables.summary}`);
    }

    if (Array.isArray(deliverables.artifacts)) {
      for (const art of deliverables.artifacts) {
        if (typeof art === 'string') artifacts.push({ path: art });
        else if (art?.path) artifacts.push(art);
      }
    }

    if (Array.isArray(deliverables.touchedFiles)) {
      for (const f of deliverables.touchedFiles) touchedFiles.add(f);
    }

    if (deliverables.evidence) {
      evidenceList.push({
        nodeId: tkt.nodeId,
        role: tkt.role,
        ...deliverables.evidence,
      });
      if (Array.isArray(deliverables.evidence.failedCases)) {
        failedCases.push(...deliverables.evidence.failedCases);
      }
    }

    if (deliverables.diff) {
      rawDiffCombined += `\n# Diff from ${tkt.nodeId}:\n${deliverables.diff}\n`;
    }
  }

  // 根据不同角色定制视差数据
  switch (perspective) {
    case PERSPECTIVES.CODER_FOCUS: {
      return {
        perspective,
        upstreamSummary: upstreamSummaries.join('\n') || 'No upstream summary provided.',
        artifacts,
        touchedFiles: [...touchedFiles],
        focusedDiff: rawDiffCombined ? { patchSummary: compactLogs(rawDiffCombined) } : null,
        evidenceSummary: {
          status: failedCases.length > 0 ? 'FAIL' : 'PASS',
          failedCases,
          notes: 'Focus on implementing requested feature or resolving failing cases.',
        },
      };
    }

    case PERSPECTIVES.TESTER_FOCUS: {
      // 提取接口签名与受测文件列表，过滤无关长文档
      const apiSignatures = [];
      if (rawDiffCombined) {
        apiSignatures.push(...extractApiSignatures(rawDiffCombined));
      }
      return {
        perspective,
        upstreamSummary: upstreamSummaries.join('\n') || 'Upstream implementation ready for verification.',
        artifacts,
        targetFilesToVerify: [...touchedFiles],
        apiSignatures: [...new Set(apiSignatures)],
        evidenceSummary: {
          previousTestsPassed: evidenceList.every((e) => e.testsPassed !== false),
          notes: 'Construct rigorous boundary tests for new API signatures and modified scopes.',
        },
      };
    }

    case PERSPECTIVES.REVIEWER_FOCUS: {
      // 提取 AST/Git 关键差异，扫描敏感调用，验证异构模型独立性
      const sensitiveCalls = detectSensitiveCallsInDiff(rawDiffCombined);
      return {
        perspective,
        upstreamSummary: upstreamSummaries.join('\n') || 'Upstream deliverables awaiting inspection.',
        artifacts,
        touchedFiles: [...touchedFiles],
        focusedDiff: {
          files: [...touchedFiles],
          patchSummary: compactLogs(rawDiffCombined),
          sensitiveCallsDetected: sensitiveCalls,
        },
        evidenceSummary: {
          testsPassed: evidenceList.every((e) => e.testsPassed !== false),
          notes: 'Verify spec alignment, coding standards, and security boundary compliance.',
        },
      };
    }

    case PERSPECTIVES.GOVERNOR_FOCUS: {
      // 提取治理门禁、物料清单与双审结果，剥离源码细节
      return {
        perspective,
        upstreamSummary: upstreamSummaries.join('\n') || 'Gate verification package.',
        artifacts,
        governanceAudit: {
          handoffTrace: upstreamTickets.map((t) => ({
            from: t.role,
            node: t.nodeId,
            status: t.status,
            model: t.model || 'unknown',
          })),
          allDeliverablesPresent: artifacts.length > 0,
          totalTouchedFiles: touchedFiles.size,
        },
        evidenceSummary: {
          readyForReleaseGate: evidenceList.every((e) => e.testsPassed !== false),
        },
      };
    }

    default: {
      return {
        perspective: PERSPECTIVES.DEFAULT,
        upstreamSummary: upstreamSummaries.join('\n') || 'General context slice.',
        artifacts,
        touchedFiles: [...touchedFiles],
        evidenceSummary: { status: 'UNKNOWN' },
      };
    }
  }
}

/**
 * Token 预算分配与保序截断器 (Budget Allocator & Truncator)
 * 优先级: P0 任务意图/契约 > P1 变更文件/失败堆栈 > P2 接口/摘要 > P3 历史说明
 */
export function allocateBudgetAndTruncate(distilledContext, maxChars = 8000) {
  const serialized = JSON.stringify(distilledContext || {}, null, 2);
  const currentChars = serialized.length;
  // 约 4 个字符折算 1 个 Token
  const estimatedTokens = Math.ceil(currentChars / 4);
  const budgetLimit = Math.max(1000, Number(maxChars) || 8000);

  if (currentChars <= budgetLimit) {
    return deepScrubSecrets({
      ...distilledContext,
      budgetMetrics: {
        currentChars,
        estimatedTokens,
        budgetLimit,
        truncated: false,
      },
    });
  }

  // 超过预算，实施保序截断：
  const cloned = JSON.parse(serialized);

  // H9：截断按码点计数/切片，避免把代理对（emoji 等）切成孤立代理项。
  const cpLength = (s) => [...s].length;
  const cpSlice = (s, n) => ([...s].slice(0, n).join(''));

  // 1. 优先截断 P3: upstreamSummary
  if (cloned.upstreamSummary && cpLength(cloned.upstreamSummary) > 300) {
    cloned.upstreamSummary = cpSlice(cloned.upstreamSummary, 300) + '... [Truncated for Token Budget]';
  }

  // 2. 压缩 P2: focusedDiff.patchSummary
  if (cloned.focusedDiff?.patchSummary && cpLength(cloned.focusedDiff.patchSummary) > 1500) {
    cloned.focusedDiff.patchSummary = cpSlice(cloned.focusedDiff.patchSummary, 1500) + '\n... [Patch diff truncated for Token Budget]';
  }

  // 3. 压缩 P1: targetFilesToVerify / touchedFiles (保留前 50 个)
  if (Array.isArray(cloned.touchedFiles) && cloned.touchedFiles.length > 50) {
    cloned.touchedFiles = cloned.touchedFiles.slice(0, 50).concat([`... +${cloned.touchedFiles.length - 50} more files`]);
  }

  // 4. 单轮截断后仍超预算：按 artifacts → failedCases → 其余可裁字段顺序迭代收敛到 budgetLimit。
  //    列表保底留 1 条（'... ' 开头的省略标记项视作标记，不裁空），字符串保底下限并保留截断标记。
  const measureChars = () => JSON.stringify(cloned, null, 2).length;
  const isNoteEntry = (x) => typeof x === 'string' && x.startsWith('... ');
  const popOne = (arr) => {
    const idx = isNoteEntry(arr[arr.length - 1]) ? arr.length - 2 : arr.length - 1;
    arr.splice(idx, 1);
  };
  const popToFloor = (arr) => {
    if (!Array.isArray(arr)) return;
    while (measureChars() > budgetLimit && arr.length > 1) popOne(arr);
  };
  const clampToFloor = (parent, key, floor, marker) => {
    const s = parent?.[key];
    if (typeof s !== 'string') return;
    const overflow = measureChars() - budgetLimit;
    const len = cpLength(s);
    if (overflow <= 0 || len <= floor) return;
    const target = Math.max(floor, len - overflow);
    parent[key] = marker && s.endsWith(marker)
      ? cpSlice(s, Math.max(floor, target - [...marker].length)) + marker
      : cpSlice(s, target);
  };

  popToFloor(cloned.artifacts);
  popToFloor(cloned.evidenceSummary?.failedCases);
  popToFloor(cloned.touchedFiles);
  popToFloor(cloned.targetFilesToVerify);
  popToFloor(cloned.apiSignatures);
  clampToFloor(cloned.focusedDiff, 'patchSummary', 200, '\n... [Patch diff truncated for Token Budget]');
  clampToFloor(cloned, 'upstreamSummary', 100, '... [Truncated for Token Budget]');

  // H9：截断完成后再次扫描+掩码，保证截断产物不携带未脱敏凭证。
  const scrubbedCloned = deepScrubSecrets(cloned);
  const finalSerialized = JSON.stringify(scrubbedCloned, null, 2);
  const finalChars = finalSerialized.length;

  return {
    ...scrubbedCloned,
    budgetMetrics: {
      currentChars: finalChars,
      estimatedTokens: Math.ceil(finalChars / 4),
      budgetLimit,
      truncated: true,
    },
  };
}

/**
 * TicketRouter 核心服务类
 */
export class TicketRouter {
  constructor(options = {}) {
    this.hasCustomBudget = options.tokenBudget !== undefined && options.tokenBudget !== null;
    this.tokenBudget = options.tokenBudget ?? 8000;
  }

  /**
   * 生成工单唯一流水号
   */
  generateTicketId(nodeId) {
    const cleanNode = String(nodeId || 'node').replace(/[^a-zA-Z0-9_\-]/g, '_');
    const randomHex = crypto.randomBytes(4).toString('hex');
    const ts = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
    return `tkt-${ts}-${cleanNode}-${randomHex}`;
  }

  /**
   * 为即将执行的节点装配专属工单 (Assemble Ticket)
   */
  assembleTicket({
    runId,
    node,
    upstreamTickets = [],
    contracts = {},
    target = process.cwd(),
    options = {},
  }) {
    if (!node?.id) {
      throw new Error('Cannot assemble ticket: node.id is required');
    }

    const ticketId = this.generateTicketId(node.id);
    const role = resolveCanonicalRole(node.role || 'coder') || 'coder';
    const roleDef = contracts?.roles?.[role] || {};

    // 1. 动态视差投影
    const rawPerspective = projectRolePerspective(role, upstreamTickets, options);

    // 2. 敏感凭证与防污脱敏过滤（覆盖全部落盘字段）
    const scrubbedPerspective = deepScrubSecrets(rawPerspective);

    // 3. Token 预算分配与保序截断
    const budgetLimit = options.tokenBudget
      || (this.hasCustomBudget ? this.tokenBudget : getRoleTokenBudget(role))
      || this.tokenBudget;
    const distilledContext = allocateBudgetAndTruncate(scrubbedPerspective, budgetLimit);

    // 4. 组装标准 Ticket
    const now = new Date().toISOString();
    const ticket = {
      ticketId,
      runId: runId || 'run-standalone',
      nodeId: node.id,
      role,
      model: node.model || null,
      title: node.title || `Task execution for node ${node.id}`,
      intent: {
        goal: node.intent?.goal || node.description || `Execute task assigned to role ${role}`,
        acceptanceCriteria: Array.isArray(node.intent?.acceptanceCriteria) ? node.intent.acceptanceCriteria : [],
        preconditions: Array.isArray(node.intent?.preconditions) ? node.intent.preconditions : [],
      },
      contracts: {
        writableScope: Array.isArray(roleDef.writablePaths)
          ? [...roleDef.writablePaths]
          : (Array.isArray(roleDef.writableScope) ? [...roleDef.writableScope] : ['**']),
        readOnlyScope: Array.isArray(roleDef.readOnlyPaths)
          ? [...roleDef.readOnlyPaths]
          : (Array.isArray(roleDef.readOnlyScope) ? [...roleDef.readOnlyScope] : []),
        allowedDownstream: Array.isArray(roleDef.allowedDownstream) ? [...roleDef.allowedDownstream] : [],
      },
      distilledContext,
      deliverables: {
        summary: '',
        artifacts: [],
        evidence: {},
        touchedFiles: [],
      },
      status: TICKET_STATUS.DISPATCHED,
      rejection: null,
      createdAt: now,
      updatedAt: now,
    };

    return ticket;
  }

  /**
   * 将工单打回 (Rejection Loop)
   */
  rejectTicket(ticket, {
    rejectedByRole,
    rejectedByNode,
    reason,
    defectFingerprints = [],
    suggestedRemediation = '',
  }) {
    if (!ticket) throw new Error('Ticket is required for rejection');
    const now = new Date().toISOString();
    ticket.status = TICKET_STATUS.REJECTED;
    ticket.rejection = {
      rejectedByRole: String(rejectedByRole || 'unknown'),
      rejectedByNode: String(rejectedByNode || 'unknown'),
      reason: String(reason || 'Deliverable verification failed'),
      defectFingerprints: Array.isArray(defectFingerprints) ? defectFingerprints : [String(defectFingerprints)],
      suggestedRemediation: String(suggestedRemediation || ''),
      timestamp: now,
    };
    ticket.updatedAt = now;
    return ticket;
  }

  /**
   * 获取工单缓存存储根目录
   */
  getTicketStorageDir(target, runId) {
    if (!isSafeIdSegment(runId)) {
      throw new Error(`Invalid runId for ticket storage: '${runId}'`);
    }
    return path.join(target, '.agents', 'cache', 'dag-runs', runId, 'tickets');
  }

  /**
   * 持久化保存工单到磁盘 (原子写)
   */
  saveTicket(target, runId, ticket) {
    if (!ticket?.ticketId || !isSafeIdSegment(runId) || !isSafeIdSegment(ticket.ticketId)) return false;
    const dir = this.getTicketStorageDir(target, runId);
    try {
      fs.mkdirSync(dir, { recursive: true });
      const filePath = path.join(dir, `${ticket.ticketId}.json`);
      const tmpPath = `${filePath}.tmp.${Date.now()}`;
      fs.writeFileSync(tmpPath, JSON.stringify(ticket, null, 2), 'utf8');
      fs.renameSync(tmpPath, filePath);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 从磁盘读取指定工单
   */
  loadTicket(target, runId, ticketId) {
    if (!runId || !ticketId || !isSafeIdSegment(runId) || !isSafeIdSegment(ticketId)) return null;
    const filePath = path.join(this.getTicketStorageDir(target, runId), `${ticketId}.json`);
    if (!fs.existsSync(filePath)) return null;
    try {
      const content = fs.readFileSync(filePath, 'utf8');
      return JSON.parse(content);
    } catch {
      return null;
    }
  }

  /**
   * 列出指定 runId 下的所有工单
   */
  listTicketsForRun(target, runId) {
    if (!isSafeIdSegment(runId)) return [];
    const dir = this.getTicketStorageDir(target, runId);
    if (!fs.existsSync(dir)) return [];
    try {
      const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !f.includes('.tmp'));
      const tickets = [];
      for (const file of files) {
        try {
          const raw = fs.readFileSync(path.join(dir, file), 'utf8');
          tickets.push(JSON.parse(raw));
        } catch {
          // 容错损坏文件
        }
      }
      // 按创建时间保序
      tickets.sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
      return tickets;
    } catch {
      return [];
    }
  }
}
