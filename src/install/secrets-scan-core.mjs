import fs from 'node:fs';
import path from 'node:path';

// 凭证检测原语单源（2026-12-06 perf WP-G 拆分）：本模块只承载规则常量、单行判定与单文件扫描，
// 不含 git / 目录编排。secrets-guard（扫描编排）与 secrets-scan-pool（worker 入口）单向依赖本模块，
// 解除两者互相 import 的循环依赖（kit-architecture 门禁）。检测逻辑一律以本文件为准。

export const STRONG_RULES = [
  { id: 'private-key', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/ },
  { id: 'aws-access-key-id', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { id: 'github-token', re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/ },
  { id: 'github-pat-fine-grained', re: /\bgithub_pat_[A-Za-z0-9_]{50,}\b/ },
  { id: 'ai-anthropic-key', re: /\bsk-ant-[A-Za-z0-9_-]{32,}\b/ },
  { id: 'ai-openai-key', re: /\bsk-(?!ant-)(?:proj-|live-)?[A-Za-z0-9_-]{32,}\b/ },
  { id: 'slack-token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { id: 'stripe-live-key', re: /\b(?:sk|rk)_live_[A-Za-z0-9]{20,}\b/ },
  { id: 'google-api-key', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { id: 'square-access-token', re: /\bsq0atp-[0-9A-Za-z_-]{22}\b/ },
  { id: 'jwt', re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
];

export const GENERIC_RULE = {
  id: 'generic-api-key',
  re: /(?:api[_-]?key|apikey|access[_-]?key|secret|token|passwd|password|pwd|_auth|authorization)["']?\s*[:=]\s*["']?([A-Za-z0-9+/=_@!#%^&*-]{14,})["']?/i,
};

export const CRED_RULE = {
  id: 'connection-string-password',
  re: /\b(?:password|pwd)\s*=\s*(?!\*|\$|<|\{)[A-Za-z0-9_\-+/=@!#%^&*]{8,}(?![A-Za-z0-9_.])/i,
};

export const PLACEHOLDER = /^(?:x{4,}|0{4,}|your|my[-_.]|example|sample|changeme|placeholder|dummy|fake|redacted|todo|none|null|undefined|test)/i;
export const ALLOW_MARK = /(?:gitleaks|secrets-lite|flow-kit-secrets):allow/;

export const SKIP_PATH_PATTERNS = [
  /^\.git\//,
  /(?:^|\/)node_modules\//,
  /^tmp\//,
  /(?:^|\/)dist\//,
  /(?:^|\/)build\//,
  /^\.agents\/tools\//,
  /^\.agents\/(?:keys|notary)\//,
  /(?:^|\/)bin\//,
  /(?:^|\/)obj\//,
  /(?:^|\/)coverage\//,
  /\.(png|jpe?g|gif|ico|pdf|zip|tar|gz|woff2?|ttf|eot|mp4|mp3|exe|dll|so|dylib|map)$/i,
];

export const MAX_BYTES = 2 * 1024 * 1024;

/**
 * 计算香农信息熵 (Shannon Entropy)
 */
export function calculateEntropy(s) {
  if (!s || typeof s !== 'string') return 0;
  const m = new Map();
  for (const ch of s) m.set(ch, (m.get(ch) || 0) + 1);
  let h = 0;
  for (const n of m.values()) {
    h -= (n / s.length) * Math.log2(n / s.length);
  }
  return h;
}

/**
 * 口令与密钥脱敏表示
 */
export function redact(s) {
  if (!s || typeof s !== 'string') return '***';
  return s.length <= 8 ? '***' : `${s.slice(0, 4)}***${s.slice(-2)}`;
}

/**
 * 宽泛规则弱噪声过滤
 */
export function weakNoise(line, m, customEntropyThreshold) {
  const v = m[1];
  if (PLACEHOLDER.test(v)) return true;
  const complex = /[a-z]/.test(v) && /[A-Z]/.test(v) && /\d/.test(v) && /[^A-Za-z0-9_]/.test(v);
  const baseThreshold = typeof customEntropyThreshold === 'number' ? customEntropyThreshold : 3.5;
  const threshold = complex ? Math.min(3.0, baseThreshold - 0.5) : baseThreshold;
  if (calculateEntropy(v) < threshold) return true;
  if (!/\d/.test(v)) return true; // 纯字母 = 标识符 / 常量名
  if (/^[0-9a-f]{8,20}$/i.test(v)) return true; // 短 hex = GUID / hash
  if ((v.match(/-/g) || []).length >= 3) return true; // 多个连字符 = 描述性名称
  if (/^[A-Za-z0-9_$]/.test(line.slice(m.index + m[0].length))) return true; // 后面紧随标识符 = 代码表达式
  return false;
}

const LITERAL_SRC = String.raw`'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|\x60(?:[^\x60\\]|\\.)*\x60`;
const CONCAT_CHAIN_RE = new RegExp(`(?:${LITERAL_SRC})(?:\\s*\\+\\s*(?:${LITERAL_SRC}))+`, 'g');
const LITERAL_RE = new RegExp(LITERAL_SRC, 'g');

/**
 * 拼接视图还原：将 'AKIA' + '123...' 还原为单串
 */
export function concatView(line) {
  if (!line || !line.includes('+')) return line;
  return line.replace(CONCAT_CHAIN_RE, (chain) => {
    const parts = chain.match(LITERAL_RE) || [chain];
    const quote = parts[0][0];
    return quote + parts.map((p) => p.slice(1, -1)).join('') + quote;
  });
}

const URL_USERINFO_RE = /:\/\/([^\s/'"]+)@/g;

/**
 * URL userinfo 密码段检测
 */
export function userinfoHit(line) {
  for (const m of line.matchAll(URL_USERINFO_RE)) {
    const ui = m[1];
    const sep = ui.indexOf(':');
    if (sep < 0) continue;
    const pw = ui.slice(sep + 1);
    const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((re) => re.test(pw)).length;
    if (pw.length < 8 && classes < 2) continue;
    if (PLACEHOLDER.test(pw) || /[${}<>]/.test(pw)) continue;
    return { rule: CRED_RULE.id, secret: redact(pw) };
  }
  return null;
}

/**
 * 单行特征快速扫描
 */
function scanLineRaw(line, { generic = true, entropyThreshold } = {}) {
  for (const r of STRONG_RULES) {
    const m = r.re.exec(line);
    if (m) return { rule: r.id, secret: redact(m[0]) };
  }
  if (!generic) return null;

  const m = GENERIC_RULE.re.exec(line);
  if (m && !weakNoise(line, m, entropyThreshold)) {
    return { rule: GENERIC_RULE.id, secret: redact(m[1]) };
  }

  const c = CRED_RULE.re.exec(line);
  if (c) {
    const v = c[0].replace(/^[^=]*=/, '').trim();
    const symbol = /[^A-Za-z0-9_]/.test(v);
    if ((v.length >= 12 || symbol) && (/\d/.test(v) || symbol) && !PLACEHOLDER.test(v)) {
      return { rule: CRED_RULE.id, secret: redact(v) };
    }
  }

  return userinfoHit(line);
}

/**
 * 单行凭证命中判定
 */
export function matchSecretLine(line, { generic = true, entropyThreshold } = {}) {
  if (ALLOW_MARK.test(line)) return null;
  const hit = scanLineRaw(line, { generic, entropyThreshold });
  if (hit) return hit;
  const joined = concatView(line);
  if (joined === line || ALLOW_MARK.test(joined)) return null;
  return scanLineRaw(joined, { generic, entropyThreshold });
}

/**
 * 读取文件并判定可用性，区分跳过原因，不可静默吞错：
 * text（含文本内容）/ oversize（超 2MB）/ binary（含 null byte）/ missing（不存在）/ unreadable（拒绝访问等）
 */
export function readTextState(absPath) {
  let st;
  try {
    st = fs.statSync(absPath);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return { kind: 'missing' };
    return { kind: 'unreadable', error: err?.code || 'stat failed' };
  }
  if (!st.isFile()) return { kind: 'unreadable', error: 'not a regular file' };
  if (st.size > MAX_BYTES) return { kind: 'oversize' };
  let buf;
  try {
    buf = fs.readFileSync(absPath);
  } catch (err) {
    return { kind: 'unreadable', error: err?.code || 'read failed' };
  }
  if (buf.subarray(0, 8000).includes(0)) return { kind: 'binary' }; // 存在 null byte 判定为二进制
  return { kind: 'text', text: buf.toString('utf8') };
}

/**
 * 加载项目内存在的基线豁免文件
 */
/**
 * 单文件扫描（供串行路径与并行池共用，检测逻辑唯一来源）
 */
export function scanOneFile(target, f, { baselineFiles = new Set(), exemptions = [], entropyThreshold } = {}) {
  if (SKIP_PATH_PATTERNS.some((re) => re.test(f))) return { status: 'skipped' };
  const absPath = path.isAbsolute(f) ? f : path.join(target, f);
  const st = readTextState(absPath);
  if (st.kind === 'missing') return { status: 'missing' };
  if (st.kind === 'unreadable') return { status: 'unreadable' };
  if (st.kind === 'oversize') return { status: 'oversize' };
  if (st.kind === 'binary') return { status: 'binary' };
  const hits = [];
  const isExempt = baselineFiles.has(f) || exemptions.some((re) => re.test(f));
  const lines = st.text.split(/\r?\n/);
  let ln = 0;
  for (const line of lines) {
    ln += 1;
    const hit = matchSecretLine(line, { generic: !isExempt, entropyThreshold });
    if (hit) {
      hits.push({ file: f, line: ln, rule: hit.rule, secret: hit.secret });
    }
  }
  return { status: 'text', hits };
}

