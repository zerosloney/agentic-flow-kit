import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const SECRETS_CONFIG_REL = path.join('.agents', 'config', 'secrets.json');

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
function readTextState(absPath) {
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
export function loadBaselineFiles(target) {
  const set = new Set();
  const baselinePath = path.join(target, '.gitleaks-baseline.json');
  if (fs.existsSync(baselinePath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
      for (const e of Array.isArray(raw) ? raw : []) {
        if (e && typeof e.File === 'string') {
          set.add(e.File.replace(/\\/g, '/'));
        }
      }
    } catch {
      // 坏基线忽略，不中断
    }
  }
  return set;
}

/**
 * 读取 .agents/config/secrets.json
 */
export function loadSecretsConfig(target) {
  const configFile = path.join(target, SECRETS_CONFIG_REL);
  if (!fs.existsSync(configFile)) {
    return { exists: false, ok: true, config: {} };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { exists: true, ok: false, error: 'Invalid configuration shape' };
    }
    return { exists: true, ok: true, config: raw };
  } catch (err) {
    return { exists: true, ok: false, error: err.message };
  }
}

/**
 * 增量扫描快速过滤：是否触及可能泄漏密钥的文本文件
 */
export function secretsTouches(changedFiles) {
  if (!Array.isArray(changedFiles)) return true;
  if (!changedFiles.length) return false;
  return changedFiles.some((f) => {
    const norm = f.replace(/\\/g, '/');
    return !SKIP_PATH_PATTERNS.some((re) => re.test(norm));
  });
}

/**
 * 遍历目录（无 git 降级模式）；无法读取的目录路径记入 unreadable，交由上层 fail-closed
 */
function walkDir(dir, baseDir, fileList, unreadable) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    unreadable.push(`${path.relative(baseDir, dir).replace(/\\/g, '/')}/`);
    return;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    const rel = path.relative(baseDir, full).replace(/\\/g, '/');
    if (SKIP_PATH_PATTERNS.some((re) => re.test(rel))) continue;
    if (ent.isDirectory()) {
      walkDir(full, baseDir, fileList, unreadable);
    } else if (ent.isFile()) {
      fileList.push(rel);
    }
  }
}

/**
 * 全量工作区扫描
 */
export function scanWorkingTree(target, { baselineFiles = new Set(), exemptions = [], entropyThreshold } = {}) {
  const files = [];
  const unreadable = [];
  try {
    const r = spawnSync(
      'git',
      ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
      { cwd: target, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    );
    if (r.status === 0 && r.stdout) {
      for (const s of r.stdout.split('\0')) {
        const norm = s.replace(/\\/g, '/');
        if (norm) files.push(norm);
      }
    } else {
      walkDir(target, target, files, unreadable);
    }
  } catch {
    walkDir(target, target, files, unreadable);
  }

  const hits = [];
  let scanned = 0;
  let skippedBinary = 0;
  let skippedOversize = 0;

  for (const f of files) {
    if (SKIP_PATH_PATTERNS.some((re) => re.test(f))) continue;
    const absPath = path.isAbsolute(f) ? f : path.join(target, f);
    const st = readTextState(absPath);
    if (st.kind === 'missing') continue;
    if (st.kind === 'unreadable') {
      unreadable.push(f);
      continue;
    }
    if (st.kind === 'oversize') {
      skippedOversize += 1;
      continue;
    }
    if (st.kind === 'binary') {
      skippedBinary += 1;
      continue;
    }
    const text = st.text;

    scanned += 1;
    const isExempt = baselineFiles.has(f) || exemptions.some((re) => re.test(f));
    const lines = text.split(/\r?\n/);
    let ln = 0;
    for (const line of lines) {
      ln += 1;
      const hit = matchSecretLine(line, { generic: !isExempt, entropyThreshold });
      if (hit) {
        hits.push({ file: f, line: ln, rule: hit.rule, secret: hit.secret });
      }
    }
  }

  return { hits, scanned, skippedBinary, skippedOversize, unreadable, unit: '文件' };
}

/**
 * 增量文件扫描
 */
export function scanChangedFiles(target, changedFiles, { baselineFiles = new Set(), exemptions = [], entropyThreshold } = {}) {
  const hits = [];
  const unreadable = [];
  let scanned = 0;
  let skippedBinary = 0;
  let skippedOversize = 0;

  for (const f of changedFiles) {
    const norm = f.replace(/\\/g, '/');
    if (SKIP_PATH_PATTERNS.some((re) => re.test(norm))) continue;
    const absPath = path.isAbsolute(norm) ? norm : path.join(target, norm);
    if (!fs.existsSync(absPath)) continue;

    const st = readTextState(absPath);
    if (st.kind === 'missing') continue;
    if (st.kind === 'unreadable') {
      unreadable.push(norm);
      continue;
    }
    if (st.kind === 'oversize') {
      skippedOversize += 1;
      continue;
    }
    if (st.kind === 'binary') {
      skippedBinary += 1;
      continue;
    }
    const text = st.text;

    scanned += 1;
    const isExempt = baselineFiles.has(norm) || exemptions.some((re) => re.test(norm));
    const lines = text.split(/\r?\n/);
    let ln = 0;
    for (const line of lines) {
      ln += 1;
      const hit = matchSecretLine(line, { generic: !isExempt, entropyThreshold });
      if (hit) {
        hits.push({ file: norm, line: ln, rule: hit.rule, secret: hit.secret });
      }
    }
  }

  return { hits, scanned, skippedBinary, skippedOversize, unreadable, unit: '增量文件' };
}

/**
 * 豁免 glob → 正则：先转义全部正则元字符，再按 glob 语义翻译星号：
 * 双星加斜杠 → 可选的任意目录前缀，双星 → 任意后缀，单星 → 不越过斜杠的任意段，其余字符按字面量匹配
 */
function globToRegex(glob) {
  const escaped = glob.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
  const source = escaped
    .replace(/\\\*\\\*\//g, '(?:.*/)?')
    .replace(/\\\*\\\*/g, '.*')
    .replace(/\\\*/g, '[^/]*');
  return new RegExp(source);
}

/**
 * 治理探针评估入口 (Probe Evaluator)
 */
export function evaluateSecrets(target, { changedFiles, diffScoping, config: inlineConfig, t = (k) => k } = {}) {
  const failProbe = (reason, details) => ({
    ok: false,
    status: 'failed',
    reason,
    details,
    doctorChecks: [{ ok: false, name: 'secrets leak guard', detail: reason }],
  });

  const configRes = loadSecretsConfig(target);
  if (!configRes.ok) {
    const detail = t('doctor.secretsConfigInvalid', { path: SECRETS_CONFIG_REL })
      || `Invalid secrets guard configuration file: ${SECRETS_CONFIG_REL} (${configRes.error})`;
    return failProbe(detail, { violations: 1, leaks: [] });
  }

  const cfg = inlineConfig || configRes.config || {};
  if (cfg.enabled === false) {
    return {
      ok: true,
      status: 'skipped',
      reason: t('gate.guardSecretsDisabled') || 'Secrets scanning disabled in configuration',
      details: { violations: 0, leaks: [] },
      doctorChecks: [],
    };
  }

  const baselineFiles = loadBaselineFiles(target);
  const exemptions = [];
  if (Array.isArray(cfg.exemptions?.files)) {
    for (const item of cfg.exemptions.files) {
      if (typeof item !== 'string' || !item.trim()) {
        return failProbe(
          `Invalid secrets exemption entry in ${SECRETS_CONFIG_REL}: ${JSON.stringify(item)} (non-empty glob strings expected)`,
          { violations: 1, leaks: [] },
        );
      }
      try {
        exemptions.push(globToRegex(item));
      } catch (err) {
        return failProbe(
          `Invalid secrets exemption glob in ${SECRETS_CONFIG_REL}: ${JSON.stringify(item)} (${err.message})`,
          { violations: 1, leaks: [] },
        );
      }
    }
  }

  const entropyThreshold = typeof cfg.entropyThreshold === 'number' ? cfg.entropyThreshold : undefined;

  let scanResult;
  if (Array.isArray(changedFiles)) {
    scanResult = scanChangedFiles(target, changedFiles, { baselineFiles, exemptions, entropyThreshold });
  } else {
    scanResult = scanWorkingTree(target, { baselineFiles, exemptions, entropyThreshold });
  }

  const { hits, scanned, unit, skippedBinary = 0, skippedOversize = 0, unreadable = [] } = scanResult;
  const skipStats = { skippedBinary, skippedOversize, unreadable };

  if (unreadable.length > 0) {
    const summary = unreadable.slice(0, 3).join(', ');
    const detail = `Secrets scan could not read ${unreadable.length} path(s) (fail-closed): ${summary}`;
    return failProbe(detail, {
      totalScanned: scanned,
      unit,
      violations: 1,
      leaks: [],
      ...skipStats,
    });
  }

  if (hits.length > 0) {
    const summary = hits.slice(0, 3).map((h) => `${h.file}:${h.line} [${h.rule}]`).join(', ');
    const detail = t('doctor.secretsViolations', { count: hits.length, summary })
      || `Detected ${hits.length} potential hardcoded secret(s) or credential leak(s): ${summary}`;
    const fix = t('doctor.secretsFixHint')
      || 'Remove hardcoded credentials or append secrets-lite:allow to the line, or configure .agents/config/secrets.json';

    return {
      ok: false,
      status: 'failed',
      reason: detail,
      hint: fix,
      details: {
        totalScanned: scanned,
        unit,
        violations: hits.length,
        leaks: hits,
        ...skipStats,
      },
      doctorChecks: [{
        ok: false,
        name: 'secrets leak guard',
        detail,
        fix,
        violations: hits.length,
        leaks: hits,
      }],
    };
  }

  const okDetail = t('doctor.secretsOk', { count: scanned })
    || `Secrets leak check passed (scanned ${scanned} ${unit}, 0 hardcoded credentials found)`;

  return {
    ok: true,
    status: 'passed',
    reason: okDetail,
    details: {
      totalScanned: scanned,
      unit,
      violations: 0,
      leaks: [],
      ...skipStats,
    },
    doctorChecks: [{
      ok: true,
      name: 'secrets leak guard',
      detail: okDetail,
    }],
  };
}
