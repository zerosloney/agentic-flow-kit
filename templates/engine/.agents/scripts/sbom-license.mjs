#!/usr/bin/env node
// sbom-license：SBOM 生成 + 许可证策略检查（R3-8 供应链第二片；零依赖零网络）。
// 动机：R3-8「沙箱与供应链」——密钥扫描门（check-secrets）管「带进来的秘密」，
//   本门管「带进来的依赖」：项目用了哪些第三方包、什么版本、什么许可证，违规即红。
// 数据源 = lockfile（package-lock.json v2/v3 锁定树；npm ls --json 兜底），不联网。
//   锁文件缺失时**不猜**：直接退出 2（fail-closed），避免「没装依赖 = 绿行」的假担保。
//   唯一例外（zero-dep 2026-11-17 行为评测①）：无 lockfile **且** package.json 未声明任何
//   dependencies/devDependencies/optionalDependencies（静态判定，不跑 npm、不联网）→ pass-with-note
//   （skipped:'zero-dep' 口径，exit 0）——零依赖没有 SBOM 面，不是缺口；「声明了依赖却没 lockfile」
//   才是真缺口，维持 fail-closed 与既有修法指引不变。
// SBOM 输出：SPDX 2.3 JSON（spdx.json）——documentDescribes 根包、packages 数组带
//   licenseConcluded / checksums（sha256 取自 lockfile integrity，base64→hex 转写）。
// 许可证策略：.agents/config/license-policy.json（schema schemas/license-policy.schema.json）：
//   {
//     "version": 1,
//     "allow": ["MIT", "ISC", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "0BSD", "CC0-1.0", "Unlicense", "Python-2.0"],
//     "deny": ["AGPL-3.0", "AGPL-3.0-only", "AGPL-3.0-or-later", "SSPL-1.0", "GPL-3.0", "GPL-2.0", "EPL-1.0"],
//     "exceptions": { "<pkg>@<version>": "理由：评审记录/工单链接" },
//     "lockfiles": ["frontend/package-lock.json"],  // 可选；缺省审计根 package-lock.json；多份合并去重取先声明者
//     "unknownAction": "deny"   // deny = 未知/缺声明按违规；warn = 只告警（仍非零退出由 failOn 控制）
//     "failOn": "deny"          // deny = 只有 deny/未知(unknownAction=deny) 非零；any = warn 也非零
//   }
// allow/deny 都支持 SPDX 表达式片段（如 "MIT OR Apache-2.0"）：按 OR 拆分后逐项判定，
//   任一分支命中 allow 且无分支命中 deny → 允许。
// 退出码：0 无违规；1 发现违规；2 配置/lockfile 失守。
// 用法：flow-kit run sbom-license.mjs [--check | --report <dir>] [--json]
//   缺省     = 生成 SBOM 到 .agents/sbom/spdx.json + 许可证检查
//   --check  = 只读：许可证违规（deny/unknown）照常 exit 1；SBOM 已生成则比对漂移（漂移 → exit 1）；
//              SBOM 尚未生成（新装项目）不因缺失判红，只记 sbomMissing 告警 + sbomDrift:false，
//              按活体违规裁决退出（CI / verify 门用）
//   --report = SBOM 另写一份到指定目录（artifact 归档），主判定不变
import fs from 'node:fs';
import { readJsonSync } from './json-file.mjs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { t } from './lang.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.env.FLOW_KIT_PROJECT_ROOT || path.join(SCRIPT_DIR, '..', '..'));
const POLICY_REL = '.agents/config/license-policy.json';
const SBOM_DIR = '.agents/sbom';
const SBOM_REL = `${SBOM_DIR}/spdx.json`;

const DEFAULT_POLICY = {
  version: 1,
  allow: ['MIT', 'ISC', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', '0BSD', 'CC0-1.0', 'Unlicense', 'Python-2.0'],
  deny: ['AGPL-3.0', 'AGPL-3.0-only', 'AGPL-3.0-or-later', 'SSPL-1.0', 'EPL-1.0'],
  exceptions: {},
  unknownAction: 'deny',
  failOn: 'deny',
  lockfiles: [],
};

const args = process.argv.slice(2);
const CHECK = args.includes('--check');
const jsonOut = args.includes('--json');
const reportIndex = args.indexOf('--report');
const reportDir = reportIndex >= 0 && args[reportIndex + 1] ? path.resolve(ROOT, args[reportIndex + 1]) : null;
const knownArgs = new Set(['--check', '--json', '--report']);
const unknownArgs = args.filter((a, i) => !knownArgs.has(a) && !(a === reportDir && i === reportIndex + 1 && reportDir) && args[i - 1] !== '--report');
if (reportIndex >= 0 && !reportDir) {
  console.error('sbom-license: --report 需要一个目录参数');
  process.exit(2);
}
if (unknownArgs.length) {
  console.error(`sbom-license: 未知参数：${unknownArgs.join(' ')}（用法：flow-kit run sbom-license.mjs [--check] [--report <dir>] [--json]）`);
  process.exit(2);
}

function readJson(abs) {
  try {
    return readJsonSync(abs);
  } catch {
    return null;
  }
}

function loadPolicy() {
  const raw = readJson(path.join(ROOT, POLICY_REL));
  if (raw == null) return { ...DEFAULT_POLICY, exceptions: {} };
  if (raw.version !== 1) {
    console.error(`sbom-license: ${POLICY_REL} version 必须为 1`);
    process.exit(2);
  }
  // lockfiles（可选）：声明审计数据源的 lockfile 路径（monorepo 多份），相对项目根、统一按 / 归一；
  // 含 .. 段、绝对路径或以 / \\ 开头的项 fail-closed；过滤空项后为空 = 未配置（等同现状根 lockfile 行为）。
  const lockfiles = Array.isArray(raw.lockfiles)
    ? raw.lockfiles.map(String).map((s) => s.trim()).filter(Boolean)
    : [];
  for (const rel of lockfiles) {
    const norm = rel.replaceAll('\\', '/');
    if (path.isAbsolute(norm) || norm.startsWith('/') || norm.split('/').includes('..')) {
      console.error(`sbom-license: ${POLICY_REL} lockfiles 含非法路径「${rel}」——必须是相对项目根的路径，不允许 .. 段或绝对路径（fail-closed）。`);
      process.exit(2);
    }
  }
  const policy = {
    ...DEFAULT_POLICY,
    ...raw,
    allow: Array.isArray(raw.allow) ? raw.allow.map(String) : DEFAULT_POLICY.allow,
    deny: Array.isArray(raw.deny) ? raw.deny.map(String) : DEFAULT_POLICY.deny,
    exceptions: raw.exceptions && typeof raw.exceptions === 'object' && !Array.isArray(raw.exceptions)
      ? Object.fromEntries(Object.entries(raw.exceptions).map(([k, v]) => [String(k), String(v)]))
      : {},
    unknownAction: raw.unknownAction === 'warn' ? 'warn' : 'deny',
    failOn: raw.failOn === 'any' ? 'any' : 'deny',
    lockfiles: lockfiles.map((s) => s.replaceAll('\\', '/')),
  };
  return policy;
}

// lockfile → [{ name, version, license, integrity }]
export function packagesFromLockfile(lock) {
  const out = new Map();
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    for (const [name, info] of Object.entries(node.dependencies || {})) {
      if (!info || typeof info !== 'object') continue;
      // lockfile v1：依赖树嵌套（name 在 key 上）；v2/v3：packages 映射（name 在 node_modules/<name> key 上）。
      const version = info.version || (info.requires && info.requires.version) || '';
      if (version && !out.has(`${name}@${version}`)) {
        out.set(`${name}@${version}`, {
          name,
          version: String(version),
          license: info.license != null ? String(info.license) : null,
          integrity: info.integrity != null ? String(info.integrity) : null,
          dev: Boolean(info.dev),
        });
      }
      visit(info);
    }
  };
  visit(lock);
  // v2/v3：packages["node_modules/<name>"] 平铺条目
  for (const [key, info] of Object.entries(lock?.packages || {})) {
    const match = /^node_modules\/(.+)$/.exec(key);
    if (!match || !info || typeof info !== 'object' || !info.version) continue;
    const name = match[1];
    if (out.has(`${name}@${info.version}`)) continue;
    out.set(`${name}@${info.version}`, {
      name,
      version: String(info.version),
      license: info.license != null ? String(info.license) : null,
      integrity: info.integrity != null ? String(info.integrity) : null,
      dev: Boolean(info.dev),
    });
  }
  return [...out.values()].sort((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`));
}

// npm ls --json 兜底：lockfile 缺失但 node_modules 已安装时仍可出 SBOM（CI 装完才跑门的场景）。
export function packagesFromNpmLs(tree) {
  const out = new Map();
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    for (const [name, info] of Object.entries(node.dependencies || {})) {
      if (info && typeof info === 'object' && info.version && !out.has(`${name}@${info.version}`)) {
        out.set(`${name}@${info.version}`, {
          name,
          version: String(info.version),
          license: info.license != null ? String(info.license) : null,
          integrity: null,
          dev: Boolean(info.dev),
        });
      }
      visit(info);
    }
  };
  visit(tree);
  return [...out.values()].sort((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`));
}

// SPDX 表达式片段级判定。语序约定与 npm 生态一致：(A OR B) AND C、A AND (B OR C)；
// 先按顶层 OR 拆分支，AND 内逐项判。剥括号会把 AND(A, OR(B,C)) 错展开成 OR(AND(A,B), C)，
// 因此 AND 分支里出现 OR 时按「存在未知项」保守处理（unknown 而非误放行）。
function splitExpression(expr) {
  return String(expr)
    .replace(/[()]/g, ' ')
    .split(/\s+OR\s+/i)
    .map((part) => part.split(/\s+AND\s+/i).map((p) => p.trim()).filter(Boolean))
    .filter((branch) => branch.length);
}

function idMatches(list, id) {
  return list.some((entry) => entry === id || entry === `${id}-only` || entry === `${id}-or-later`
    || id === entry || id === `${entry}-only` || id === `${entry}-or-later`);
}

// 判定单个包：返回 'allow' | 'deny' | 'unknown'
export function judgeLicense(pkg, policy) {
  const exceptionKey = Object.keys(policy.exceptions).find((key) => {
    // scoped 包名以 @ 开头，版本分隔符取最后一个 @（首个 @ 属于包名）。
    const at = key.lastIndexOf('@');
    if (at <= 0) return key === pkg.name;
    const [name, version] = [key.slice(0, at), key.slice(at + 1)];
    return name === pkg.name && (version === '*' || version === pkg.version);
  });
  if (exceptionKey) return 'allow';
  if (!pkg.license || pkg.license === 'UNKNOWN' || pkg.license === 'UNLICENSED') return 'unknown';
  const branches = splitExpression(pkg.license);
  // AND 分支里只要有一项不在 allow 闭集，整分支不放行；deny 命中任一项即拒绝（deny 优先于 allow）。
  // AND 与 OR 混用（如 MIT AND (X OR ISC)）无法用剥括号的平铺分支可靠判定——探测到混用即保守降级
  // unknown，不误放行也不误拒（该形态在 npm 依赖声明里罕见，保守是对的）。
  const hasAnd = /\sAND\s/i.test(pkg.license);
  const hasOr = /\sOR\s/i.test(pkg.license);
  const conservative = hasAnd && hasOr;
  const anyDeny = branches.some((branch) => branch.some((id) => idMatches(policy.deny, id)));
  const anyAllow = !conservative && branches.some((branch) => branch.every((id) => idMatches(policy.allow, id)));
  if (anyDeny) return 'deny';
  if (anyAllow) return 'allow';
  return 'unknown';
}

function integrityToChecksum(integrity) {
  const match = /^(sha256|sha512)-([A-Za-z0-9+/=]+)$/.exec(String(integrity || ''));
  if (!match) return null;
  const hex = Buffer.from(match[2], 'base64').toString('hex');
  return { algorithm: match[1] === 'sha256' ? 'SHA256' : 'SHA512', checksumValue: hex };
}

export function buildSpdx({ rootName, rootVersion, packages, generatedAt }) {
  return {
    spdxVersion: 'SPDX-2.3',
    dataLicense: 'CC0-1.0',
    SPDXID: 'SPDXRef-DOCUMENT',
    name: rootName,
    documentNamespace: `https://spdx.org/spdxdocs/${rootName}-${createHash('sha256').update(`${rootName}@${rootVersion}`).digest('hex').slice(0, 12)}`,
    creationInfo: {
      created: generatedAt,
      creators: ['Tool: agentic-flow-kit'],
      licenseListVersion: '3.25',
    },
    documentDescribes: ['SPDXRef-Root'],
    packages: [
      {
        SPDXID: 'SPDXRef-Root',
        name: rootName,
        versionInfo: rootVersion,
        downloadLocation: 'NOASSERTION',
        filesAnalyzed: false,
        licenseConcluded: 'NOASSERTION',
        copyrightText: 'NOASSERTION',
      },
      ...packages.map((pkg) => ({
        SPDXID: `SPDXRef-Package-${(createHash('sha256').update(`${pkg.name}@${pkg.version}`).digest('hex').slice(0, 12))}`,
        name: pkg.name,
        versionInfo: pkg.version,
        downloadLocation: 'NOASSERTION',
        filesAnalyzed: false,
        licenseConcluded: pkg.license || 'NOASSERTION',
        checksums: (() => { const c = integrityToChecksum(pkg.integrity); return c ? [c] : undefined; })(),
        copyrightText: 'NOASSERTION',
      })),
    ],
    relationships: [
      { spdxElementId: 'SPDXRef-DOCUMENT', relationshipType: 'DESCRIBES', relatedSpdxElement: 'SPDXRef-Root' },
      ...packages.map((pkg) => ({
        spdxElementId: 'SPDXRef-Root',
        relationshipType: 'DEPENDS_ON',
        relatedSpdxElement: `SPDXRef-Package-${(createHash('sha256').update(`${pkg.name}@${pkg.version}`).digest('hex').slice(0, 12))}`,
      })),
    ],
  };
}

// 零依赖静态判定（zero-dep 2026-11-17）：package.json 未声明任何 dependencies / devDependencies /
// optionalDependencies（缺字段或空对象都算未声明）。只读声明、不跑 npm、不联网——
// 零依赖项目没有 SBOM 面，门走 pass-with-note（见头注），不算 fail-closed 缺口。
export function isZeroDep(pkg) {
  return ['dependencies', 'devDependencies', 'optionalDependencies']
    .every((k) => !pkg[k] || typeof pkg[k] !== 'object' || Array.isArray(pkg[k]) || Object.keys(pkg[k]).length === 0);
}

function collectPackages(policy, pkgJson) {
  // 显式声明 lockfiles：按声明顺序读取并跨文件合并去重（name@version 同键取先声明文件中的条目）；
  // 声明了就必须存在——任一缺失直接 fail-closed，不回落根 lockfile 也不猜。
  if (policy.lockfiles && policy.lockfiles.length) {
    const merged = new Map();
    for (const rel of policy.lockfiles) {
      const lock = readJson(path.join(ROOT, rel));
      if (!lock) {
        console.error(`sbom-license: 声明的 lockfile 缺失：${rel}（fail-closed，不猜测未锁定的依赖）`);
        process.exit(2);
      }
      for (const entry of packagesFromLockfile(lock)) {
        const key = `${entry.name}@${entry.version}`;
        if (!merged.has(key)) merged.set(key, entry);
      }
    }
    return {
      source: policy.lockfiles.join(' + '),
      packages: [...merged.values()].sort((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`)),
      lockPaths: policy.lockfiles.map((rel) => path.join(ROOT, rel)),
    };
  }
  // 未配置 lockfiles：现状路径——根 package-lock.json → 零依赖判定 → npm ls 兜底 → fail-closed。
  const lock = readJson(path.join(ROOT, 'package-lock.json'));
  if (lock) return { source: 'package-lock.json', packages: packagesFromLockfile(lock), lockPaths: [path.join(ROOT, 'package-lock.json')] };
  // 零依赖（静态判定）在 npm ls 之前短路：无 SBOM 面就不跑 npm（zero-dep 2026-11-17）。
  if (isZeroDep(pkgJson || {})) return { source: null, packages: [], lockPaths: [], zeroDep: true };
  // lockfile 缺失时才尝试 npm ls（只读子进程、失败不致命）
  const r = spawnSync('npm', ['ls', '--json', '--all'], { cwd: ROOT, encoding: 'utf8', timeout: 60000, windowsHide: true });
  if (r.status === 0 && r.stdout) {
    try {
      const tree = JSON.parse(r.stdout);
      const packages = packagesFromNpmLs(tree);
      if (packages.length) return { source: 'npm ls', packages, lockPaths: [] };
    } catch { /* fallthrough */ }
  }
  return { source: null, packages: [], lockPaths: [] };
}

function main() {
  const pkg = readJson(path.join(ROOT, 'package.json')) || {};
  const rootName = String(pkg.name || 'unnamed-project');
  const rootVersion = String(pkg.version || '0.0.0');
  const policy = loadPolicy();
  const { source, packages, lockPaths, zeroDep } = collectPackages(policy, pkg);
  // 零依赖 pass-with-note（zero-dep 2026-11-17）：无 SBOM 面即无审计对象，门记 skip（skipped 口径）
  // 而非 fail-closed——新装最小项目的 verify 快速道（L0/L1「verify 绿 → 单笔提交」）由此走得通。
  if (zeroDep) {
    const summary = {
      ok: true,
      skipped: 'zero-dep',
      source: null,
      packages: 0,
      sbomPath: SBOM_REL,
      sbomDrift: false,
      violations: [],
      warnings: [],
      policy: { allow: policy.allow.length, deny: policy.deny.length, exceptions: Object.keys(policy.exceptions).length, unknownAction: policy.unknownAction, failOn: policy.failOn },
    };
    if (jsonOut) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log('[sbom-license] ⏭ 零依赖（package.json 未声明 dependencies/devDependencies/optionalDependencies）且无 lockfile——无 SBOM 面，跳过审计（不生成 SBOM）');
    }
    process.exit(0);
  }
  if (!source || !packages.length) {
    console.error('sbom-license: 找不到 package-lock.json 且 npm ls 无结果——无依赖清单可审计（fail-closed）。');
    console.error('  修法：在项目根执行 npm install 生成 lockfile 后重跑；本门不猜测未锁定的依赖。');
    process.exit(2);
  }

  const violations = [];
  const warnings = [];
  for (const dep of packages) {
    const verdict = judgeLicense(dep, policy);
    if (verdict === 'deny') violations.push({ ...dep, license: dep.license, verdict });
    else if (verdict === 'unknown') {
      if (policy.unknownAction === 'deny') violations.push({ ...dep, license: dep.license || 'NOASSERTION', verdict });
      else warnings.push({ ...dep, license: dep.license || 'NOASSERTION', verdict });
    }
  }
  const failHard = policy.failOn === 'any' ? violations.length + warnings.length > 0 : violations.length > 0;

  // SBOM 的 created 取全部实际使用 lockfile 的 mtime 最大值（ISO）而不是 now：同一组 lockfile 重复
  // 生成必须逐字节一致，否则 --check 永远漂移；任一 lockfile 变更 → mtime 变化 → SBOM 刷新促重跑。
  // 无 lockfile 源（npm ls 兜底）时回落 Unix 纪元（同样确定）。
  const generatedAt = (lockPaths.length
    ? new Date(Math.max(...lockPaths.map((p) => fs.statSync(p).mtime.getTime())))
    : new Date(0)).toISOString();
  const spdx = buildSpdx({ rootName, rootVersion, packages, generatedAt });
  const sbomAbs = path.join(ROOT, SBOM_REL);
  const sbomText = `${JSON.stringify(spdx, null, 2)}\n`;
  if (!CHECK) {
    fs.mkdirSync(path.join(ROOT, SBOM_DIR), { recursive: true });
    fs.writeFileSync(sbomAbs, sbomText, 'utf8');
  }
  if (reportDir) {
    fs.mkdirSync(reportDir, { recursive: true });
    fs.writeFileSync(path.join(reportDir, 'spdx.json'), sbomText, 'utf8');
  }

  // --check 只读：SBOM 缺失不再判红——活体清单/违规照常执法（deny/unknown 仍 exit 1），
  // 缺工件只记 sbomMissing 告警 + sbomDrift:false（工件尚未生成 ≠ 供应链失守；
  // verify 门恒跑本脚本，新装项目无 spdx.json 不应整门飘红）。
  if (CHECK && !fs.existsSync(sbomAbs)) {
    const missing = { ok: !failHard, source, packages: packages.length, sbomPath: SBOM_REL, sbomMissing: true, sbomDrift: false, violations, warnings };
    if (jsonOut) console.log(JSON.stringify(missing, null, 2));
    else console.error(t(`[sbom-license] ⚠ ${SBOM_REL} 缺失（--check 只读不生成；重跑 flow-kit run sbom-license.mjs 生成），本轮仅按活体依赖判定。`,
      `[sbom-license] ⚠ ${SBOM_REL} missing (--check is read-only; rerun flow-kit run sbom-license.mjs to generate); judging on the live dependency inventory this run.`, ROOT));
    if (failHard) {
      for (const v of violations) console.error(`  · ${v.name}@${v.version} — ${v.license}（${v.verdict}）`);
    }
    process.exit(failHard ? 1 : 0);
  }
  const sbomDrift = CHECK && fs.existsSync(sbomAbs) ? fs.readFileSync(sbomAbs, 'utf8') !== sbomText : false;
  const summary = {
    ok: !failHard && !sbomDrift,
    source,
    packages: packages.length,
    sbomPath: SBOM_REL,
    sbomDrift,
    violations,
    warnings,
    policy: { allow: policy.allow.length, deny: policy.deny.length, exceptions: Object.keys(policy.exceptions).length, unknownAction: policy.unknownAction, failOn: policy.failOn },
  };

  if (jsonOut) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(`[sbom-license] 数据源=${source}；依赖 ${packages.length} 个；SBOM → ${SBOM_REL}${CHECK ? '（--check 只读）' : ''}`);
    if (violations.length) {
      console.error(`[sbom-license] ❌ 许可证违规 ${violations.length} 个：`);
      for (const v of violations) console.error(`  · ${v.name}@${v.version} — ${v.license}（${v.verdict}）`);
      console.error(`[sbom-license] 策略：${POLICY_REL}；豁免用 exceptions（写明理由）。`);
    }
    if (warnings.length) {
      console.error(`[sbom-license] ⚠ 许可证未知 ${warnings.length} 个（unknownAction=warn 只告警）：`);
      for (const w of warnings) console.error(`  · ${w.name}@${w.version} — ${w.license}`);
    }
    if (sbomDrift) console.error(`[sbom-license] ❌ ${SBOM_REL} 与当前 lockfile 不一致（重跑 flow-kit run sbom-license.mjs 刷新）。`);
    if (summary.ok) console.log('[sbom-license] ✅ 许可证策略通过');
  }
  process.exit(summary.ok ? 0 : 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
