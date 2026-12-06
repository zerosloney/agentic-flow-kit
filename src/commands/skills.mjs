// R3-4 技能包分发与准入：add-skill / remove-skill / skills lint。
// 技能正文落在 .agents/skills/<name>/，来源与校验和落 .agents/skills.lock.json，
// 安装记录进 manifest.skills（category: skill）与 manifest.files。
import fs from 'node:fs';
import path from 'node:path';
import { flag } from '../cli/args.mjs';
import { HOSTS } from '../hosts/registry.mjs';
import { readManifest, requireManifest, sha256Text, writeManifest } from '../install/manifest.mjs';
import { acquireInstallLock } from '../install/lock.mjs';
import { resolveTarget } from '../install/target.mjs';
import { runInstall } from './install.mjs';
import {
  LOCK_REL, SKILLS_REL, emptyLock, hashSkillDir, readLock, sha256Buffer, writeLock,
} from '../skills/lock.mjs';
import { lintSkillDir, lintSkills, readEvalTaskIds } from '../skills/lint.mjs';
import { copySkillDir, resolveSkillSource } from '../skills/source.mjs';
import { runSkillEvalSuite, DEFAULT_EVAL_THRESHOLD } from '../skills/eval-harness.mjs';
import { auditSkills } from '../skills/tiers.mjs';

function usageError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function withoutFlag(args, name) {
  const flags = new Set([...(args.flags || [])].filter((f) => f !== name));
  return { ...args, flags };
}

function refreshHostSurfaces({ args, t, manifest, commandLabel }) {
  if (!manifest.hosts?.length) return;
  runInstall({
    args: withoutFlag({ ...args, target: args.target }, 'json'),
    t,
    lang: manifest.language || 'zh-CN',
    hosts: manifest.hosts,
    planHosts: manifest.hosts,
    categories: ['host'],
    commandLabel,
    stackOverride: manifest.stack,
    quiet: true,
  });
}

function hostPointerPrefixes(manifest, name) {
  const out = [];
  for (const host of manifest.hosts || []) {
    const h = HOSTS[host];
    if (!h?.skills?.dir) continue;
    const dir = h.dir === '.' ? '' : `${h.dir}/`;
    out.push(`${dir}${h.skills.dir}/${name}/`);
  }
  return out;
}

function removeEmptyDirs(dir, stopAt) {
  let cur = dir;
  while (cur.startsWith(stopAt) && cur !== stopAt) {
    try {
      if (fs.readdirSync(cur).length) break;
      fs.rmdirSync(cur);
    } catch {
      break;
    }
    cur = path.dirname(cur);
  }
}

function emitResult(args, payload, human) {
  if (flag(args, 'json')) console.log(JSON.stringify(payload, null, 2));
  else console.log(human);
}

// add-skill 直写 manifest/skills.lock.json，须与并发安装互斥：入口取锁覆盖「读 manifest → 直写 manifest」。
// refreshHostSurfaces 重放 runInstall（自带安装锁，O_EXCL 无进程内重入）：须在锁释放后调用，避免自撞；
// 锁内外的语句顺序与既有行为一致（writeManifest → refresh → writeLock → 输出）。
export function addSkillCommand({ args, t, lang }) {
  const target = resolveTarget(args);
  const releaseInstallLock = acquireInstallLock(target, { label: 'add-skill', t });
  let outcome;
  try {
    outcome = addSkillLocked({ args, t, lang, target });
  } finally {
    releaseInstallLock();
  }
  if (!outcome) return 0; // dry-run：结果已在锁内输出
  refreshHostSurfaces({ args: outcome.refreshArgs, t, manifest: outcome.refreshManifest, commandLabel: 'add-skill' });
  writeLock(target, outcome.lockNext);
  emitResult(args, outcome.emit, outcome.human);
  return 0;
}

function addSkillLocked({ args, t, lang, target }) {
  const manifest = requireManifest(target, t);
  const spec = args._.slice(1)[0];
  const source = resolveSkillSource(spec, {
    allowNetwork: flag(args, 'allow-network'),
    subdir: args.subdir || null,
    ref: args.ref || null,
    name: args.name || null,
  });
  try {
    const name = source.name;
    // meta 兜底告警：SKILL.md 的 name 与来源目录名不一致时技能会改道安装到 name 目录，
    // 此前该分歧被静默吞掉（remove/remove-host 按目录名找不到条目）——点名输出到 stderr。
    const srcDirName = path.basename(source.dir);
    if (source.type === 'local' && !args.name && name !== srcDirName) {
      console.error(`⚠️ SKILL.md name「${name}」与来源目录「${srcDirName}」不一致，将按 name 安装到 ${SKILLS_REL}/${name}/`);
    }
    const dest = path.join(target, SKILLS_REL, name);
    const lock = readLock(target);
    const exists = fs.existsSync(dest);
    const update = flag(args, 'update');
    const force = flag(args, 'force');
    if (exists && !update && !force) {
      throw usageError(`技能已存在：${name}（升级用 --update，覆盖用户改动用 --force）`, 'SKILL_EXISTS');
    }
    if (update && !lock.skills?.[name]) {
      throw usageError(`--update 只受理 lockfile 中已登记的技能：${name}`, 'SKILL_NOT_FOUND');
    }
    // 新副本先落暂存目录过 lint，通过后才替换旧目录：--update/--force 失败时旧版本原样保留。
    const staging = `${dest}.incoming-${process.pid}-${Date.now()}`;
    let swapped = false;
    try {
      copySkillDir(source.dir, staging);
      const lint = lintSkillDir(staging, { expectName: name, evalTaskIds: readEvalTaskIds(target) });
      if (!lint.ok) {
        throw usageError(`技能未过准入检查：\n- ${lint.errors.join('\n- ')}`, 'SKILL_LINT');
      }
      if (exists) fs.rmSync(dest, { recursive: true, force: true });
      fs.renameSync(staging, dest);
      swapped = true;
    } finally {
      if (!swapped) fs.rmSync(staging, { recursive: true, force: true });
    }

    const { files, checksum } = hashSkillDir(dest);
    const installedAt = new Date().toISOString();
    const entry = {
      source: { type: source.type, spec: source.spec, resolved: source.resolved },
      version: source.version,
      checksum,
      installedAt,
      files,
    };

    if (flag(args, 'dry-run')) {
      emitResult(args, {
        command: 'add-skill', dryRun: true, name, source: entry.source, version: source.version, checksum, files: Object.keys(files).length,
      }, `[dry-run] 将安装技能 ${name}（${source.type} ${source.resolved}，${Object.keys(files).length} 个文件）`);
      return null;
    }

    const lockNext = lock.skills ? lock : emptyLock();
    lockNext.skills[name] = entry;

    for (const [rel, hash] of Object.entries(files)) {
      manifest.files[`${SKILLS_REL}/${name}/${rel}`] = hash;
    }
    manifest.skills = { ...(manifest.skills || {}), [name]: entry };
    writeManifest(target, manifest);

    return {
      refreshArgs: { ...args, target },
      refreshManifest: readManifest(target) || manifest,
      lockNext,
      emit: {
        command: 'add-skill',
        target,
        name,
        source: entry.source,
        version: entry.version,
        checksum,
        files: Object.keys(files).length,
        lockfile: path.join(target, LOCK_REL),
        updated: exists,
      },
      human: `✅ 已${exists ? '更新' : '安装'}技能 ${name}（${source.type} ${source.resolved}，${Object.keys(files).length} 个文件，校验和 ${checksum.slice(0, 12)}…）`,
    };
  } finally {
    source.cleanup();
  }
}

// remove-skill 同 add-skill：入口取锁覆盖「读 manifest → 删技能文件 → 直写 manifest/lockfile」；
// refreshHostSurfaces（runInstall 自带锁）在锁释放后调用，避免 O_EXCL 重入自撞。
export function removeSkillCommand({ args, t }) {
  const target = resolveTarget(args);
  const releaseInstallLock = acquireInstallLock(target, { label: 'remove-skill', t });
  let outcome;
  try {
    outcome = removeSkillLocked({ args, t, target });
  } finally {
    releaseInstallLock();
  }
  if (!outcome) return 0; // dry-run：结果已在锁内输出
  refreshHostSurfaces({ args: outcome.refreshArgs, t, manifest: outcome.refreshManifest, commandLabel: 'remove-skill' });
  emitResult(args, outcome.emit, outcome.human);
  return 0;
}

function removeSkillLocked({ args, t, target }) {
  const manifest = requireManifest(target, t);
  const name = args._.slice(1)[0];
  if (!name) throw usageError('remove-skill 缺少技能名', 'MISSING_ARG');
  // 任何 fs 操作前先校验技能名：受限字符集，拒绝 '.'、'..' 与路径分隔符（防目录穿越删除）
  if (name === '.' || name === '..' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
    throw usageError(`技能名非法：${name}`, 'SKILL_NAME');
  }
  const lock = readLock(target);
  const entry = lock.skills?.[name] || manifest.skills?.[name];
  // 条目已丢（lock/manifest 被清）但磁盘仍有技能文件或宿主指针残留时按磁盘发现继续清理，
  // 避免半清理状态卡死在 SKILL_NOT_FOUND 而指针目录永远删不掉。
  const skillDir = path.join(target, SKILLS_REL, name);
  const diskRels = [];
  if (fs.existsSync(skillDir)) {
    const walk = (dir, prefix) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const rel = `${prefix}/${ent.name}`;
        if (ent.isDirectory()) walk(path.join(dir, ent.name), rel);
        else diskRels.push(rel);
      }
    };
    walk(skillDir, `${SKILLS_REL}/${name}`);
  }
  const prefixes = hostPointerPrefixes(manifest, name);
  const pointerRels = Object.keys(manifest.files || {}).filter((rel) => prefixes.some((p) => rel.startsWith(p)));
  if (!entry && !diskRels.length && !pointerRels.length) {
    throw usageError(`技能未登记：${name}`, 'SKILL_NOT_FOUND');
  }

  const skillRels = entry
    ? Object.keys(entry.files || {}).map((rel) => `${SKILLS_REL}/${name}/${rel}`)
    : diskRels;
  const rels = [...new Set([...skillRels, ...pointerRels])];

  const modified = [];
  for (const rel of rels) {
    const abs = path.join(target, rel);
    if (!fs.existsSync(abs)) continue;
    const expected = manifest.files?.[rel];
    if (!expected) continue;
    // 技能正文由 hashSkillDir 记原始字节哈希；宿主指针随安装管线走 sha256Text（CRLF 归一），
    // 两种口径按 rel 前缀分流比对，否则 win32 上指针必然被判“用户改动”。
    const actual = rel.startsWith(`${SKILLS_REL}/${name}/`)
      ? sha256Buffer(fs.readFileSync(abs))
      : sha256Text(fs.readFileSync(abs));
    if (actual !== expected) modified.push(rel);
  }
  if (modified.length && !flag(args, 'force')) {
    throw usageError(`以下文件已被用户改动，拒绝删除（--force 覆盖）：\n- ${modified.join('\n- ')}`, 'SKILL_TAMPERED');
  }

  if (flag(args, 'dry-run')) {
    emitResult(args, { command: 'remove-skill', dryRun: true, name, files: rels },
      `[dry-run] 将移除技能 ${name}（${rels.length} 个文件，其中用户改动 ${modified.length}）`);
    return null;
  }

  // 条目已丢且磁盘文件不在 manifest.files 中（未托管的用户内容）：无哈希闸可依，
  // 默认拒绝删除并列出文件，--force 才放行；manifest.files 仍追踪的半清理文件按哈希闸走。
  const unmanagedRels = diskRels.filter((rel) => !manifest.files?.[rel]);
  if (unmanagedRels.length && !flag(args, 'force')) {
    throw usageError(
      `技能未登记，以下磁盘文件视为用户内容，拒绝删除（--force 覆盖）：\n- ${unmanagedRels.join('\n- ')}`,
      'SKILL_NOT_FOUND',
    );
  }

  for (const rel of rels) {
    const abs = path.join(target, rel);
    if (fs.existsSync(abs)) fs.rmSync(abs, { force: true });
    delete manifest.files?.[rel];
  }
  // 清空技能目录与宿主指针目录（只移除空目录，不动共享索引/父目录）。
  for (const dir of [path.join(target, SKILLS_REL, name), ...prefixes.map((p) => path.join(target, p))]) {
    removeEmptyDirs(dir, path.dirname(dir));
  }
  delete manifest.skills?.[name];
  if (!Object.keys(manifest.skills || {}).length) delete manifest.skills;
  writeManifest(target, manifest);

  if (lock.skills?.[name]) {
    delete lock.skills[name];
    writeLock(target, lock);
  }

  return {
    refreshArgs: { ...args, target },
    refreshManifest: readManifest(target) || manifest,
    emit: { command: 'remove-skill', target, name, removed: rels.length, forced: modified.length > 0 },
    human: `✅ 已移除技能 ${name}（${rels.length} 个文件${modified.length ? `，其中 ${modified.length} 个由 --force 覆盖` : ''}）`,
  };
}

export function skillsCommand({ args, t, lang }) {
  const sub = args._[1];
  if (sub === 'lint') {
    return lintSkillsSubcommand({ args, t });
  }
  if (sub === 'eval') {
    return evalSkillsSubcommand({ args, t });
  }
  if (sub === 'audit') {
    return auditSkillsSubcommand({ args, t });
  }
  const err = usageError(`未知 skills 子命令：${sub || '(空)'}（可用：lint, eval, audit）`, 'BAD_COMMAND');
  throw err;
}

function lintSkillsSubcommand({ args, t }) {
  const target = resolveTarget(args);
  requireManifest(target, t);
  const result = lintSkills(target, { verifyLock: !flag(args, 'no-verify-lock') });
  if (flag(args, 'json')) {
    console.log(JSON.stringify({
      command: 'skills lint',
      target,
      ok: result.ok,
      skills: result.skills,
      errors: result.errors,
      warnings: result.warnings,
    }, null, 2));
  } else {
    for (const w of result.warnings) console.log(`⚠️  ${w}`);
    for (const e of result.errors) console.error(`❌ ${e}`);
    console.log(result.ok
      ? `✅ 技能检查通过（${result.skills.length} 个技能${result.warnings.length ? `，${result.warnings.length} 条告警` : ''}）`
      : `❌ 技能检查失败（${result.errors.length} 条错误 / ${result.warnings.length} 条告警）`);
  }
  return result.ok ? 0 : 1;
}

function evalSkillsSubcommand({ args, t }) {
  const target = resolveTarget(args);
  requireManifest(target, t);

  const skill = args.skill || (args._[2] && !args._[2].startsWith('-') ? args._[2] : null);
  const dataset = args.dataset || null;
  const threshold = args.threshold != null ? Number(args.threshold) : DEFAULT_EVAL_THRESHOLD;
  const strict = flag(args, 'strict');
  const record = flag(args, 'record');
  const sandbox = flag(args, 'sandbox');
  const asJson = flag(args, 'json');

  const result = runSkillEvalSuite(target, {
    skill,
    dataset,
    threshold,
    strict,
    record,
    sandbox,
  });

  if (!result.ok && !result.suites?.length) {
    if (asJson) {
      console.log(JSON.stringify({ command: 'skills eval', target, ok: false, error: result.error }, null, 2));
    } else {
      console.error(`❌ ${result.error}`);
    }
    return 1;
  }

  if (asJson) {
    console.log(JSON.stringify({
      command: 'skills eval',
      target,
      ok: result.ok,
      threshold: result.threshold,
      strict: result.strict,
      suites: result.suites,
    }, null, 2));
  } else {
    for (const suite of result.suites) {
      console.log(`\n📦 技能评测：${suite.skill} (用例集: ${suite.dataset})`);
      for (const c of suite.cases) {
        if (c.ok) {
          console.log(`  ✅ [${c.id}] ${c.title} (${c.durationMs}ms)`);
        } else {
          console.log(`  ❌ [${c.id}] ${c.title} (${c.durationMs}ms)`);
          for (const err of c.errors) console.log(`     - ${err}`);
        }
      }
      const ratePct = (suite.passRate * 100).toFixed(1);
      const threshPct = (suite.threshold * 100).toFixed(1);
      if (suite.outcome === 'pass') {
        console.log(`  🎯 评测达标：通过率 ${ratePct}% (${suite.passed}/${suite.total}) ≥ 阈值 ${threshPct}%`);
      } else {
        console.log(`  ⚠️ 评测未达标：通过率 ${ratePct}% (${suite.passed}/${suite.total}) < 阈值 ${threshPct}%`);
      }
      if (suite.recorded) {
        console.log(`  📝 评测凭证已记录至 ${suite.recorded.logFile}`);
      }
    }

    if (result.ok) {
      console.log(`\n✅ 技能回归评测全部通过！`);
    } else {
      console.error(`\n❌ 存在未达标的技能评测项！`);
    }
  }

  return result.ok ? 0 : 1;
}

function auditSkillsSubcommand({ args, t }) {
  const target = resolveTarget(args);
  requireManifest(target, t);
  const days = args.days != null ? Number(args.days) : 90;
  const minMonths = args.months != null ? Number(args.months) : 3;
  if (!Number.isInteger(days) || days < 1) {
    throw usageError('--days 须为正整数', 'BAD_ARGS');
  }
  if (!Number.isInteger(minMonths) || minMonths < 1) {
    throw usageError('--months 须为正整数', 'BAD_ARGS');
  }

  const result = auditSkills(target, { days, minMonths });
  if (flag(args, 'json')) {
    console.log(JSON.stringify({
      command: 'skills audit',
      target,
      ...result,
    }, null, 2));
    return 0;
  }

  console.log(`📊 技能分级审计（${result.totalSkills} 个技能 | 描述合计 ${result.totalDescriptionChars} 字符 | 正文 ${result.totalBodyLines} 行）`);
  console.log(`   分层：core=${result.tierCounts.core} / on-demand=${result.tierCounts['on-demand']} / stack=${result.tierCounts.stack}`);
  console.log(`   遥测：近 ${days} 天 ${result.telemetry.eventCount} 条事件（覆盖 ${result.telemetry.dataMonths} 个月，充分=${result.telemetry.sufficient}）`);
  if (result.slimCandidates.length) {
    console.log(`   瘦身候选 (${result.slimCandidates.length})：${result.slimCandidates.map((s) => `${s.name}(desc=${s.descriptionChars},lines=${s.bodyLines})`).join(', ')}`);
  }
  if (result.retireCandidates.length) {
    console.log(`   退役候选 (${result.retireCandidates.length})：${result.retireCandidates.map((s) => s.name).join(', ')}`);
  } else {
    console.log(`   退役候选 (0)：${result.telemetry.sufficient ? '无连续零命中非核心技能' : `有效月数不足 ${minMonths} 个月，跳过退役判定`}`);
  }
  if (result.linkedFailures.length) {
    console.log(`   纠错/失败关联：${result.linkedFailures.map((s) => `${s.name}(${s.count})`).join(', ')}`);
  }
  return 0;
}
