import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { startScanPool } from './secrets-scan-pool.mjs';
import { SKIP_PATH_PATTERNS, matchSecretLine, readTextState, scanOneFile } from './secrets-scan-core.mjs';

export const SECRETS_CONFIG_REL = path.join('.agents', 'config', 'secrets.json');

// 检测原语单源迁至 secrets-scan-core.mjs（2026-12-06 perf：解除 secrets-guard ↔ secrets-scan-pool
// 的循环依赖）；此处 re-export 保持既有对外导入面不变（check-secrets-lite、单源对拍测试与治理探针）。
export {
  STRONG_RULES,
  GENERIC_RULE,
  CRED_RULE,
  PLACEHOLDER,
  ALLOW_MARK,
  MAX_BYTES,
  calculateEntropy,
  redact,
  weakNoise,
  concatView,
  userinfoHit,
  matchSecretLine,
  scanOneFile,
} from './secrets-scan-core.mjs';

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
  // 先启动扫描池，让 worker 线程启动与下面的 git spawn 重叠；池不可用或失败时 run() 返回 null 走串行
  const pool = startScanPool(target, { baselineFiles, exemptions, entropyThreshold });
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

  // 逐文件归并：池结果与串行结果同构且都按 files 原序，命中顺序与计数口径不变
  const aggregate = (f, r) => {
    if (r.status === 'skipped' || r.status === 'missing') return;
    if (r.status === 'unreadable') {
      unreadable.push(f);
      return;
    }
    if (r.status === 'oversize') {
      skippedOversize += 1;
      return;
    }
    if (r.status === 'binary') {
      skippedBinary += 1;
      return;
    }
    scanned += 1;
    for (const h of r.hits) hits.push(h);
  };

  let poolResults = null;
  try {
    poolResults = pool ? pool.run(files) : null;
  } finally {
    if (pool) pool.dispose();
  }
  if (poolResults) {
    for (let i = 0; i < files.length; i++) aggregate(files[i], poolResults[i]);
  } else {
    for (const f of files) aggregate(f, scanOneFile(target, f, { baselineFiles, exemptions, entropyThreshold }));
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
