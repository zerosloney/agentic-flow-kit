// 保证矩阵：把宿主能力差异派生为显式契约（ADR 2026-12-12-guarantee-matrix）。
// 判定只读 registry 能力字段，禁按宿主名分支；新增宿主自动进入矩阵。
import { HOSTS } from '../hosts/registry.mjs';

export const GUARANTEE_KEYS = Object.freeze([
  'write',
  'shell',
  'readonly',
  'session',
  'model',
  'usage',
  'mcp',
]);

// 档位只决定「要求」；不改变引擎在关单路径的既有门禁。
// standard 缺项 advisory，enterprise 缺项阻断（见 install / doctor）。
export const REQUIRED_BY_TIER = Object.freeze({
  lean: Object.freeze([]),
  standard: Object.freeze(['write', 'shell']),
  enterprise: Object.freeze(['write', 'shell']),
});

export function normalizeTierName(tier) {
  return tier === 'enterprise' || tier === 'lean' ? tier : 'standard';
}

export function requiredGuarantees(tier) {
  return [...(REQUIRED_BY_TIER[normalizeTierName(tier)] || [])];
}

function eventList(host) {
  const events = host?.hooks?.events?.event;
  if (Array.isArray(events)) return events;
  return events ? [events] : [];
}

export function hostGuarantees(hostName) {
  const host = HOSTS[hostName];
  if (!host) return null;
  const events = host.hooks?.events || {};
  const eventsSeen = eventList(host);
  const matchers = events.matchers || {};
  // userHooks 是宿主用户级接线（当前仅 codex）：用户目录、fail-open、内容判据有限，
  // 不计入 deterministic write/shell 保证；只作为能力提示字段保留。
  const userHooks = Boolean(host.userHooks);
  const hooks = Boolean(host.hooks);
  const preToolUse = eventsSeen.includes('PreToolUse');
  const write = Boolean(hooks && preToolUse && matchers.write);
  const shell = Boolean(hooks && preToolUse && matchers.shell);
  return {
    write,
    shell,
    readonly: Boolean(write && shell),
    session: Boolean(hooks && eventsSeen.includes('SessionStart')),
    model: Boolean(host.agents?.modelField),
    usage: Boolean(hooks && eventsSeen.includes('PostToolUse') && matchers.agent),
    mcp: Boolean(host.mcp),
    // 非矩阵列的判定依据：用于区分「无 hooks」与「有 hooks 但缺 matcher」。
    hooks,
    userHooks,
    permissions: Boolean(host.permissions && !host.permissions.strictOnly),
    hardening: host.hardening?.level || 'none',
  };
}

export function missingGuarantees(hostName, required = GUARANTEE_KEYS) {
  const guarantees = hostGuarantees(hostName);
  if (!guarantees) return [...required];
  return required.filter((key) => !guarantees[key]);
}

export function guaranteeMatrix(hosts = Object.keys(HOSTS), tier = 'standard') {
  const required = requiredGuarantees(tier);
  const rows = hosts.map((host) => {
    const guarantees = hostGuarantees(host);
    return {
      host,
      guarantees,
      required,
      missing: missingGuarantees(host, required),
    };
  });
  return { tier: normalizeTierName(tier), required, rows };
}

/** 缺少宿主级写前/命令保证的宿主：这些能力只能由 git hooks + CI 在提交/流水线边界等价锚定。 */
export function hostsNeedingAnchor(matrix) {
  const rows = Array.isArray(matrix) ? matrix : (matrix?.rows || []);
  return rows
    .filter((row) => row.guarantees && (!row.guarantees.write || !row.guarantees.shell))
    .map((row) => row.host);
}

export function summarizeGaps(rows) {
  return rows
    .filter((row) => row.missing.length)
    .map((row) => `${row.host}(${row.missing.join('+')})`)
    .join(', ');
}

export function formatGuaranteeMatrix(matrix) {
  const width = 9;
  const head = ['host', ...GUARANTEE_KEYS, 'required']
    .map((cell, i) => (i === 0 ? cell.padEnd(14) : cell.padEnd(width)))
    .join('')
    .trimEnd();
  const lines = [head];
  for (const row of matrix.rows) {
    const cells = GUARANTEE_KEYS.map((key) => (row.guarantees[key] ? 'Y' : '-').padEnd(width));
    lines.push(`${row.host.padEnd(14)}${cells.join('')}${row.missing.length ? row.missing.join('+') : 'ok'}`);
  }
  return lines.join('\n');
}
