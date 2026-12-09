import fs from 'node:fs';
import path from 'node:path';
import { flag } from '../cli/args.mjs';
import { listFiles, RUNTIME_DIRS, RUNTIME_FILES, isRuntimeEnginePath } from '../install/plan.mjs';
import { CURRENT_SCHEMA_VERSION, MANIFEST_REL, readManifest, sha256Text, writeManifest } from '../install/manifest.mjs';
import { acquireInstallLock } from '../install/lock.mjs';
import { dedupeMergeBlock, extractMergeBlock, readPlanEntrySafe, renderMergeBlock } from '../install/apply.mjs';
import { DERIVED_RELS } from '../install/derived.mjs';
import { HOSTS } from '../hosts/registry.mjs';
import { detectHosts } from '../hosts/detect.mjs';
import { buildState } from './diff.mjs';
import { resolveTarget } from '../install/target.mjs';
import { resolveHosts, resolveStack, validateStacks } from './install.mjs';
import { readKitVersion } from '../install/version.mjs';
import { normalizeTierName, parsePacksArgs } from '../install/packs.mjs';

const MERGE_KINDS = new Set(['merge-gitattributes', 'merge-gitignore']);
// 生成脚本会按磁盘现状重写这三份派生工件（索引/生效策略/引擎地图），
// 静态模板不可作为预期值；接管时按现状收录并登记为 derived（与 install 的 manifest.derived 语义一致）。
const norm = (text) => text.replace(/\r\n/g, '\n');

function readEngineInfo(target) {
  try {
    const engine = JSON.parse(fs.readFileSync(path.join(target, '.agents/config/engine.json'), 'utf8'));
    return {
      hosts: Array.isArray(engine.options?.hosts) ? engine.options.hosts : [],
      stack: engine.options?.stack || null,
      language: engine.options?.language || null,
      createdAt: engine.createdAt || null,
    };
  } catch {
    return null;
  }
}

function readProfileInfo(target) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(target, '.agents/config/profile.json'), 'utf8'));
    return { surfaces: Array.isArray(parsed.surfaces) ? parsed.surfaces.filter((s) => typeof s === 'string') : [] };
  } catch {
    return { surfaces: [] };
  }
}

function detectCi(target) {
  const hasAzure = fs.existsSync(path.join(target, 'azure-pipelines.yml'));
  const hasGithub = fs.existsSync(path.join(target, '.github/workflows/ci.yml'));
  if (hasAzure && hasGithub) return 'both';
  if (hasAzure) return 'azure';
  if (hasGithub) return 'github';
  return 'none';
}

// 既有 manifest 的 schemaVersion 优先保留（迁移按既有版本序走）；高于当前支持版本时拒绝接管，不静默降级。
function resolveSchemaVersion(existing) {
  const v = existing?.schemaVersion;
  if (Number.isInteger(v) && v >= 0) {
    if (v > CURRENT_SCHEMA_VERSION) {
      const err = new Error(`清单 schema 版本 ${v} 高于当前支持的 ${CURRENT_SCHEMA_VERSION}，请先升级 flow-kit`);
      err.code = 'MANIFEST_SCHEMA';
      throw err;
    }
    return v;
  }
  return CURRENT_SCHEMA_VERSION;
}

function baseManifest({ target, existing, hosts, lang, stack, stacks = null, tier, packs, hardened, projectName, trackHosts, installedAt, surfaces, ci = null }) {
  const next = {
    ...(existing || {}),
    kit: 'agentic-flow-kit',
    schemaVersion: resolveSchemaVersion(existing),
    version: readKitVersion(),
    installedAt,
    language: lang,
    hosts,
    stack,
    surfaces,
    projectName,
    trackHosts,
    tier,
    packs,
    hardened,
    mcp: existing?.mcp !== false,
    mcpServers: existing?.mcpServers || {},
    derived: existing?.derived || [],
    files: existing?.files || {},
  };
  if (ci) next.ci = ci;
  // 多栈序列与 install 同规则：>1 才记 stacks，单栈接管不留旧字段。
  if (stacks?.length > 1) next.stacks = stacks;
  else delete next.stacks;
  return next;
}

// 只读比对：plan 条目逐一与磁盘比对，adopt 只认“与当前渲染完全一致”的文件。
// 合并块文件只比较托管块，块外用户内容不影响接管。
function scan({ target, plan, vars, hosts, existing }) {
  const adopted = [];
  const modified = [];
  const missing = [];
  const derived = new Set();
  const mcpServers = {};
  const managedPermissions = {};
  const planned = new Set();
  const adoptedSet = new Set();
  const adopt = (rel, entry) => {
    if (adoptedSet.has(rel)) return;
    adoptedSet.add(rel);
    adopted.push({ path: rel, hash: sha256Text(fs.readFileSync(path.join(target, rel), 'utf8')) });
    if (DERIVED_RELS.has(rel)) derived.add(rel);
    if (entry?.mcpNames) mcpServers[rel] = entry.mcpNames;
    if (entry?.permissionSpec) {
      managedPermissions[rel] = {
        allow: [...entry.permissionSpec.allow],
        deny: [...entry.permissionSpec.deny],
        ask: [...entry.permissionSpec.ask],
      };
    }
  };
  for (const entry of plan.entries) {
    const rel = entry.targetRel;
    planned.add(rel);
    const abs = path.join(target, rel);
    if (MERGE_KINDS.has(entry.kind)) {
      if (!fs.existsSync(abs)) {
        missing.push(rel);
        continue;
      }
      const { begin, end, block } = renderMergeBlock(entry, vars);
      const text = fs.readFileSync(abs, 'utf8');
      const found = extractMergeBlock(text, begin, end);
      // 期望块先按磁盘块外内容去重（issue #68），与 install / diff 比对口径一致。
      const expected = dedupeMergeBlock(block, text, begin, end);
      if (!found) {
        modified.push({ path: rel, reason: 'merge-block-missing' });
      } else if (norm(found) === norm(expected).replace(/\n$/, '')) {
        adopt(rel);
      } else {
        modified.push({ path: rel, reason: 'merge-block-differs' });
      }
      continue;
    }
    if (!fs.existsSync(abs)) {
      missing.push(rel);
      continue;
    }
    if (DERIVED_RELS.has(rel)) {
      adopt(rel);
      continue;
    }
    const expected = readPlanEntrySafe(entry, vars);
    if (expected == null) continue; // 二进制模板不参与接管
    const current = fs.readFileSync(abs, 'utf8');
    if (norm(current) === norm(expected)) {
      adopt(rel, entry);
    } else {
      modified.push({ path: rel, reason: 'content-differs' });
    }
  }

  // 未识别：已存在的文件但不在当前计划里；只报告，不纳入 manifest。
  const roots = ['.agents', ...hosts.map((name) => HOSTS[name]?.dir).filter(Boolean)];
  const unrecognized = [];
  for (const root of new Set(roots)) {
    for (const rel of listFiles(path.join(target, root))) {
      const targetRel = `${root}/${rel}`;
      if (targetRel === MANIFEST_REL || planned.has(targetRel) || rel.endsWith('.gitkeep')) continue;
      if (RUNTIME_FILES.has(targetRel)) continue;
      if (targetRel.startsWith('.agents/.kit/')) continue; // 升级基线不属于安装面
      if ([...RUNTIME_DIRS].some((dir) => targetRel.startsWith(`${dir}/`))) continue;
      unrecognized.push(targetRel);
    }
  }
  // 已有 manifest 记录、但当前计划不再生成的文件：保留记录，计入未识别供报告。
  for (const rel of Object.keys(existing?.files || {})) {
    if (!planned.has(rel) && !unrecognized.includes(rel)) unrecognized.push(rel);
  }
  unrecognized.sort();
  return { adopted, modified, missing, unrecognized, derived, mcpServers, managedPermissions };
}

// adopt：扫描接管并把结果直写 manifest，须与并发安装互斥。
// 整个流程持安装锁（不重放 runInstall，无嵌套取锁）：入口取锁，finally 释放。
export function adoptCommand({ args, t }) {
  const target = resolveTarget(args);
  const releaseInstallLock = acquireInstallLock(target, { label: 'adopt', t });
  try {
    return adoptUnlocked({ args, t });
  } finally {
    releaseInstallLock();
  }
}

function adoptUnlocked({ args, t }) {
  const target = resolveTarget(args);
  const existing = readManifest(target);
  // 更早失败：高于当前支持版本的清单在扫描前拒绝，避免任何写入。
  resolveSchemaVersion(existing);
  const detectedHosts = detectHosts(target);
  // engine.json 是上一次安装的机器可读凭证：优先用它还原宿主顺序与栈，避免误判。
  const engineInfo = readEngineInfo(target);
  const profileInfo = readProfileInfo(target);
  const surfaces = existing?.surfaces?.length ? existing.surfaces : profileInfo.surfaces;
  const fallbackHosts = existing?.hosts?.length
    ? existing.hosts
    : (engineInfo?.hosts?.length ? engineInfo.hosts : detectedHosts);
  const hosts = resolveHosts(args, t, fallbackHosts);
  // 栈回退链：显式 --stack（闭集校验，可多栈）→ manifest 多栈 → 主栈回退链（manifest / engine.json / 探测）。
  let declaredStacks = null;
  if (args.stacks?.length) {
    validateStacks(args.stacks, t);
    declaredStacks = [...new Set(args.stacks)];
  } else if (existing?.stacks?.length) {
    declaredStacks = existing.stacks;
  }
  const stack = declaredStacks?.[0]
    || (args.stack || args.profile
      ? resolveStack(args, target, t)
      : (existing?.stack || engineInfo?.stack || resolveStack(args, target, t)));
  let tier = existing?.tier || 'standard';
  if (args.tier) {
    const mapped = normalizeTierName(args.tier);
    if (!mapped) {
      const err = new Error(t('error.badTier', { value: args.tier }));
      err.code = 'BAD_TIER';
      throw err;
    }
    tier = mapped;
  }
  const tierChanged = Boolean(args.tier && existing?.tier && tier !== existing.tier);
  const packs = parsePacksArgs({
    packArgs: args.packs || [],
    tier,
    tierChanged,
    fallbackPacks: Array.isArray(existing?.packs) ? existing.packs : null,
    t,
  });
  const hardened = flag(args, 'hardened') || tier === 'enterprise' || Boolean(existing?.hardened && !args.tier);
  const projectName = args.name || existing?.projectName || path.basename(target);
  const installedAt = existing?.installedAt || engineInfo?.createdAt || new Date().toISOString();
  const trackHosts = Boolean(existing?.trackHosts || flag(args, 'track-hosts'));
  const ci = existing?.ci || detectCi(target);
  const dryRun = flag(args, 'dry-run');
  const asJson = flag(args, 'json');

  // 语言推断：显式、既有 manifest、engine.json 优先；否则用候选语言各渲染一次，取匹配最多者。
  const candidates = [...new Set([args.lang, existing?.language, engineInfo?.language, 'zh-CN', 'en'].filter(Boolean))];
  let best = null;
  for (const language of candidates) {
    const manifest = baseManifest({
      target, existing, hosts, lang: language, stack, stacks: declaredStacks, surfaces, tier, packs, hardened, projectName, trackHosts, installedAt, ci,
    });
    const { plan, vars } = buildState({ target, manifest });
    const result = scan({ target, plan, vars, hosts, existing });
    if (!best || result.adopted.length > best.result.adopted.length) best = { language, manifest, result };
  }

  const { language, result } = best;
  const files = {};
  for (const [rel, hash] of Object.entries(existing?.files || {})) {
    // R5-1b 运行时收缩：旧 manifest 里的运行时引擎条目不再接管，避免陈旧记录延续。
    if (isRuntimeEnginePath(rel)) continue;
    files[rel] = hash;
  }
  for (const item of result.adopted) files[item.path] = item.hash;
  const derived = [...new Set([...(existing?.derived || []), ...result.derived])].filter((rel) => files[rel]);
  const manifestPath = path.join(target, MANIFEST_REL);
  const willWrite = result.adopted.length > 0 || Boolean(existing);
  if (!dryRun && willWrite) {
    const next = baseManifest({
      target, existing, hosts, lang: language, stack, stacks: declaredStacks, surfaces, tier, packs, hardened, projectName, trackHosts, installedAt, ci,
    });
    next.files = files;
    next.derived = derived;
    next.mcpServers = { ...(existing?.mcpServers || {}), ...result.mcpServers };
    next.managedPermissions = { ...(existing?.managedPermissions || {}), ...result.managedPermissions };
    writeManifest(target, next);
  }

  const summary = {
    command: 'adopt',
    target,
    dryRun,
    language,
    stack,
    surfaces,
    tier,
    packs,
    hardened,
    hosts,
    detectedHosts,
    adopted: result.adopted.map((item) => item.path),
    derived,
    modified: result.modified,
    missing: result.missing,
    unrecognized: result.unrecognized,
    manifest: willWrite && !dryRun ? manifestPath : null,
  };

  if (asJson) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(t('adopt.title', { target }));
    console.log(t('adopt.detected', { hosts: detectedHosts.join(', ') || t('adopt.none') }));
    console.log(t('adopt.summary', {
      adopted: summary.adopted.length,
      modified: summary.modified.length,
      missing: summary.missing.length,
      unrecognized: summary.unrecognized.length,
    }));
    if (dryRun) console.log(t('adopt.dryRun'));
    for (const rel of summary.adopted) console.log(`+ ${rel}`);
    for (const item of summary.modified) console.log(`! ${item.path} (${item.reason})`);
    for (const rel of summary.missing.slice(0, 20)) console.log(`? ${rel}`);
    if (summary.missing.length > 20) console.log(t('adopt.more', { count: summary.missing.length - 20 }));
    for (const rel of summary.unrecognized.slice(0, 20)) console.log(`- ${rel}`);
    if (summary.unrecognized.length > 20) console.log(t('adopt.more', { count: summary.unrecognized.length - 20 }));
    if (summary.manifest) {
      console.log(t('adopt.manifest', { path: summary.manifest }));
      console.log(t('adopt.next'));
    } else if (!willWrite) {
      console.log(t('adopt.nothing'));
    }
  }

  if (!willWrite) return 1;
  return 0;
}
