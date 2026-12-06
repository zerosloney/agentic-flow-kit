import fs from 'node:fs';
import path from 'node:path';
import { flag } from '../cli/args.mjs';
import { buildPlan } from '../install/plan.mjs';
import { buildVars } from '../render/tokens.mjs';
import {
  GITATTR_BEGIN, GITATTR_END, GITIGNORE_BEGIN, GITIGNORE_END,
  readPlanEntrySafe, renderMergeBlock, replaceMergeBlock, stripMergeBlock,
} from '../install/apply.mjs';
import { MANIFEST_REL, readManifest, requireManifest, sha256Text, writeManifest } from '../install/manifest.mjs';
import { acquireInstallLock } from '../install/lock.mjs';
import { stripMcpFromRoot } from '../install/mcp.mjs';
import { stripHooksFromRoot } from '../install/hooks.mjs';
import { stripManagedPermissions } from '../install/permissions.mjs';
import { BASELINE_DIR } from '../install/baseline.mjs';
import { HOOKS_PATH, readLocalHooksPath, setLocalHooksPath, unsetLocalHooksPath } from '../git/config.mjs';
import { checkUserHooksConfig, unwireUserHooks } from '../install/user-hooks.mjs';
import { HOSTS, HOST_NAMES, canonicalHostName } from '../hosts/registry.mjs';
import { readInjectedModels } from '../models/resolve.mjs';
import { makeT } from '../i18n.mjs';
import { resolveTarget } from '../install/target.mjs';
import { computeEnterprise } from './install.mjs';
import { readKitVersion } from '../install/version.mjs';
import { planInputsFromManifest, varsInputsFromManifest } from './replay.mjs';
import { cleanEmptyDirs } from './prune.mjs';
import { resolveInside } from '../install/path-guard.mjs';
import { EXIT } from '../cli/exit.mjs';
import { CI_BLOCK_BEGIN, CI_BLOCK_END } from '../install/ci-adopt.mjs';

const MERGE_KINDS = new Set(['merge-gitattributes', 'merge-gitignore', 'merge-ci']);

function mergeTargets(entry) {
  if (entry.kind === 'merge-ci') return { begin: CI_BLOCK_BEGIN, end: CI_BLOCK_END };
  return entry.kind === 'merge-gitattributes'
    ? { begin: GITATTR_BEGIN, end: GITATTR_END }
    : { begin: GITIGNORE_BEGIN, end: GITIGNORE_END };
}

function resolveState(args, t) {
  const target = resolveTarget(args);
  const manifest = requireManifest(target, t);
  const tt = args.lang ? t : makeT(manifest.language || 'zh-CN');
  return { target, manifest, tt, lang: manifest.language || 'zh-CN' };
}

function planFor({ target, manifest, hosts, categories, lang }) {
  return buildPlan(planInputsFromManifest({
    target,
    manifest,
    hosts,
    lang,
    categories,
    // 保持模型注入与已安装文本一致，避免收敛时误改剩余宿主的子代理。
    models: readInjectedModels({ target, hosts }),
  }));
}

// rel -> { names, format }：合并型 MCP 配置不能整文件删除，卸载时只摘掉本工具声明的 server。
function mcpTargetsFor({ target, manifest, hosts, lang }) {
  const map = new Map();
  for (const entry of planFor({ target, manifest, hosts, categories: null, lang }).entries) {
    if (entry.kind === 'merge-mcp') map.set(entry.targetRel, { names: entry.mcpNames || [], format: entry.mcpFormat });
  }
  for (const [rel, names] of Object.entries(manifest.mcpServers || {})) {
    if (map.has(rel)) continue;
    if (!(hosts || []).some((name) => HOSTS[name]?.mcp?.file === rel)) continue;
    const format = Object.values(HOSTS).find((h) => h.mcp?.file === rel)?.mcp?.format;
    if (format) map.set(rel, { names, format });
  }
  return map;
}

// 合并型宿主配置（hooks / permissions / MCP）：卸载时只摘托管条目，保留用户内容。
function hostConfigTargetsFor({ target, manifest, hosts, lang }) {
  const map = new Map();
  for (const entry of planFor({ target, manifest, hosts, categories: null, lang }).entries) {
    if (entry.kind !== 'merge-host') continue;
    map.set(entry.targetRel, {
      hookSpec: entry.hookSpec,
      hookConfig: entry.hookConfig,
      permissionConfig: entry.permissionConfig,
    });
  }
  return map;
}

function configTargetsFor(args) {
  const map = new Map();
  for (const [rel, info] of mcpTargetsFor(args)) map.set(rel, { mcp: info });
  for (const [rel, info] of hostConfigTargetsFor(args)) {
    map.set(rel, { ...(map.get(rel) || {}), host: info });
  }
  return map;
}

// 返回 {text} / {text:null}（文件已无内容，应删除）/ {invalid}/{missing}。
function stripConfigFile(abs, info, previousPermissions) {
  let text;
  try {
    text = fs.readFileSync(abs, 'utf8');
  } catch {
    return { missing: true };
  }
  let root;
  try {
    root = JSON.parse(text);
  } catch {
    return { invalid: true };
  }
  if (!root || typeof root !== 'object' || Array.isArray(root)) return { invalid: true };
  let changed = false;
  if (info.host?.hookConfig && info.host?.hookSpec?.length) {
    changed = stripHooksFromRoot(root, info.host.hookSpec, info.host.hookConfig) || changed;
  }
  if (info.host?.permissionConfig) {
    changed = stripManagedPermissions(root, previousPermissions, info.host.permissionConfig) || changed;
  }
  if (info.mcp) {
    changed = stripMcpFromRoot(root, info.mcp.names, info.mcp.format).changed || changed;
  }
  if (!changed) return { text, changed };
  if (!Object.keys(root).length) return { text: null, changed };
  return { text: `${JSON.stringify(root, null, 2)}\n`, changed };
}

function varsFor({ target, manifest, hosts, lang }) {
  return buildVars(varsInputsFromManifest({
    target,
    manifest,
    hosts,
    lang,
    kitVersion: manifest.version || readKitVersion(),
  }));
}

function hashOf(abs) {
  return sha256Text(fs.readFileSync(abs, 'utf8'));
}

function finish(ctx, result, strictFail) {
  const { asJson, tt, items } = ctx;
  if (asJson) {
    console.log(JSON.stringify({ ...result, items }, null, 2));
  } else {
    console.log(tt(result.summaryKey, result.summaryArgs || result));
  }
  return flag(ctx.args, 'strict') && strictFail ? 1 : 0;
}

// remove-host：只删除目标宿主 category:host 的文件；引擎/栈/其他宿主保持不动。
// 整个流程持安装锁（写 manifest、删宿主文件，须与并发安装互斥）：入口取锁，finally 释放。
export function removeHostCommand({ args, t }) {
  const target = resolveTarget(args);
  const releaseInstallLock = acquireInstallLock(target, { label: 'remove-host', t });
  try {
    return removeHostUnlocked({ args, t });
  } finally {
    releaseInstallLock();
  }
}

function removeHostUnlocked({ args, t }) {
  const { target, manifest, tt, lang } = resolveState(args, t);
  const names = (args.agents && args.agents.length ? args.agents : args._.slice(1))
    .map((name) => canonicalHostName(name))
    .filter(Boolean);
  if (!names.length) {
    const err = new Error(tt('error.removeHostUsage', { hosts: HOST_NAMES.join(', ') }));
    err.code = 'MISSING_ARG';
    throw err;
  }
  const installed = Array.isArray(manifest.hosts) ? manifest.hosts : [];
  // 已从 hosts 移除、但仍有残留记录（用户改过的文件）的宿主，允许继续清理。
  const hasResidue = (name) => {
    const host = HOSTS[name];
    return Object.keys(manifest.files || {}).some((rel) =>
      rel === host.rootMemory || rel.startsWith(`${host.dir}/`));
  };
  for (const name of names) {
    if (!HOSTS[name]) {
      const err = new Error(tt('error.unknownHost', { name, hosts: HOST_NAMES.join(', ') }));
      err.code = 'UNKNOWN_HOST';
      throw err;
    }
    if (!installed.includes(name) && !hasResidue(name)) {
      const err = new Error(tt('error.hostNotInstalled', { host: name }));
      err.code = 'HOST_NOT_INSTALLED';
      throw err;
    }
  }

  const asJson = flag(args, 'json');
  const dryRun = flag(args, 'dry-run');
  const force = flag(args, 'force');
  const print = asJson ? () => {} : (...line) => console.log(...line);
  const items = [];
  const owned = new Set();
  for (const name of names) {
    const host = HOSTS[name];
    for (const entry of planFor({ target, manifest, hosts: [name], categories: ['host'], lang }).entries) {
      owned.add(entry.targetRel);
    }
    if (host.rootMemory) owned.add(host.rootMemory);
    // 模板已漂移的旧宿主文件：manifest 里仍属于该宿主目录的也算托管面。
    for (const rel of Object.keys(manifest.files || {})) {
      if (rel === host.rootMemory || rel.startsWith(`${host.dir}/`)) owned.add(rel);
    }
  }

  const nextFiles = { ...(manifest.files || {}) };
  const nextMcpServers = { ...(manifest.mcpServers || {}) };
  const nextManagedPermissions = { ...(manifest.managedPermissions || {}) };
  const nextMergeOrigins = { ...(manifest.mergeOrigins || {}) };
  const mcpTargets = mcpTargetsFor({ target, manifest, hosts: names, lang });
  const configTargets = configTargetsFor({ target, manifest, hosts: names, lang });
  const rootMemory = new Set(names.map((name) => HOSTS[name].rootMemory).filter(Boolean));
  let deleted = 0;
  let cleaned = 0;
  let skipped = 0;
  let kept = 0;
  let invalid = 0;

  const remaining = installed.filter((name) => !names.includes(name));
  // 摘除后仍被剩余宿主接管为合并型配置的 rel；其余配置解除托管，
  // 否则后续 uninstall 会把它当普通托管文件整文件删除（连同用户内容）。
  const remainingConfigs = new Set(configTargetsFor({ target, manifest, hosts: remaining, lang }).keys());
  // 用户级 hooks 配置先只读预检：损坏时在删除 / 重写任何文件之前中止。
  if (!dryRun) {
    for (const name of names) checkUserHooksConfig({ host: name, t: tt });
  }

  print(tt('removeHost.title', { hosts: names.join(', '), target }));
  if (dryRun) print(tt('removeHost.dryRun'));
  for (const rel of Object.keys(manifest.files || {}).sort()) {
    if (!owned.has(rel)) continue;
    // 宿主归属只看前缀：删除/改写前必须再按 target 边界解析，越界 key 只报告并保留。
    const abs = resolveInside(target, rel);
    if (!abs) {
      invalid += 1;
      nextFiles[rel] = manifest.files[rel];
      items.push({ path: rel, action: 'invalid' });
      print(tt('uninstall.invalid', { path: rel }));
      continue;
    }
    const managedHash = manifest.files[rel];
    if (configTargets.has(rel)) {
      // 本工具创建且未被改动的配置可整体删除；安装前已存在的文件只摘托管条目。
      const origin = manifest.mergeOrigins?.[rel];
      const unchanged = fs.existsSync(abs) && managedHash && hashOf(abs) === managedHash;
      if (origin === 'created' && (force || unchanged) && (force || !remainingConfigs.has(rel))) {
        if (!dryRun) {
          fs.rmSync(abs, { force: true });
          cleanEmptyDirs(target, abs);
        }
        delete nextFiles[rel];
        delete nextMcpServers[rel];
        delete nextManagedPermissions[rel];
        delete nextMergeOrigins[rel];
        deleted += 1;
        items.push({ path: rel, action: 'delete' });
        print(tt('removeHost.delete', { path: rel }));
        continue;
      }
      const result = stripConfigFile(abs, configTargets.get(rel), manifest.managedPermissions?.[rel]);
      // 剩余宿主仍接管该配置文件：托管记录（mcp/权限/origin）保留，供后续收敛
      if (!remainingConfigs.has(rel)) {
        delete nextMcpServers[rel];
        delete nextManagedPermissions[rel];
        delete nextMergeOrigins[rel];
      }
      if (result.missing) {
        delete nextFiles[rel];
        cleaned += 1;
        items.push({ path: rel, action: 'clean' });
        print(tt('removeHost.clean', { path: rel }));
        continue;
      }
      if (result.invalid) {
        skipped += 1;
        if (remainingConfigs.has(rel)) nextFiles[rel] = managedHash;
        else delete nextFiles[rel];
        items.push({ path: rel, action: 'skip' });
        print(tt('removeHost.skipConfig', { path: rel }));
        continue;
      }
      if (result.text === null) {
        if (remainingConfigs.has(rel)) {
          // 剩余宿主仍接管：空文件不整删，记录保留交给后续重渲染收敛
          nextFiles[rel] = managedHash;
          skipped += 1;
          items.push({ path: rel, action: 'skip' });
          print(tt('removeHost.skip', { path: rel }));
          continue;
        }
        if (!dryRun) {
          fs.rmSync(abs, { force: true });
          cleanEmptyDirs(target, abs);
        }
        delete nextFiles[rel];
        deleted += 1;
        items.push({ path: rel, action: 'delete' });
        print(tt('removeHost.delete', { path: rel }));
        continue;
      }
      if (!dryRun && result.text !== fs.readFileSync(abs, 'utf8')) fs.writeFileSync(abs, result.text, 'utf8');
      if (remainingConfigs.has(rel)) nextFiles[rel] = sha256Text(result.text);
      else delete nextFiles[rel];
      cleaned += 1;
      items.push({ path: rel, action: 'clean' });
      print(tt('removeHost.configClean', { path: rel }));
      continue;
    }
    // 根记忆文件视作用户所有：默认保留并停止托管，--force 才删除。
    if (rootMemory.has(rel) && !force) {
      delete nextFiles[rel];
      kept += 1;
      items.push({ path: rel, action: 'keep' });
      print(tt('removeHost.keepRoot', { path: rel }));
      continue;
    }
    if (!fs.existsSync(abs)) {
      delete nextFiles[rel];
      cleaned += 1;
      items.push({ path: rel, action: 'clean' });
      print(tt('removeHost.clean', { path: rel }));
      continue;
    }
    if (managedHash && hashOf(abs) !== managedHash && !force) {
      skipped += 1;
      items.push({ path: rel, action: 'skip' });
      print(tt('removeHost.skip', { path: rel }));
      continue;
    }
    if (!dryRun) {
      fs.rmSync(abs, { force: true });
      cleanEmptyDirs(target, abs);
    }
    delete nextFiles[rel];
    deleted += 1;
    items.push({ path: rel, action: 'delete' });
    print(tt('removeHost.delete', { path: rel }));
  }

  // 宿主集合是渲染变量（engine.json / AGENTS.md / .gitignore）：移除后收敛其余托管文件。
  // 只改哈希仍等于 manifest 的文件；用户改过的保持原样，交给 diff / --force。
  const vars = varsFor({ target, manifest, hosts: remaining, lang });
  const derived = new Set(manifest.derived || []);
  let refreshed = 0;
  let blocks = 0;
  for (const entry of planFor({ target, manifest, hosts: remaining, categories: null, lang }).entries) {
    const rel = entry.targetRel;
    if (owned.has(rel) || derived.has(rel)) continue;
    const managedHash = nextFiles[rel];
    if (!managedHash) continue;
    const abs = path.join(target, rel);
    if (!fs.existsSync(abs)) continue;
    const existing = fs.readFileSync(abs, 'utf8');
    if (entry.kind === 'merge-ci') continue;
    if (MERGE_KINDS.has(entry.kind)) {
      const { begin, end, block } = renderMergeBlock(entry, vars);
      const next = replaceMergeBlock(existing, block, begin, end);
      if (next === existing) continue;
      blocks += 1;
      if (!dryRun) fs.writeFileSync(abs, next, 'utf8');
      nextFiles[rel] = sha256Text(next);
      continue;
    }
    if (hashOf(abs) !== managedHash) continue; // 用户已修改
    const text = readPlanEntrySafe(entry, vars);
    if (text == null) continue;
    const nextHash = sha256Text(text);
    if (nextHash === managedHash) continue;
    refreshed += 1;
    if (!dryRun) fs.writeFileSync(abs, text, 'utf8');
    nextFiles[rel] = nextHash;
  }
  if (blocks) print(tt('removeHost.blocks', { count: blocks }));
  if (refreshed) print(tt('removeHost.refreshed', { count: refreshed }));

  // 用户级 hook 接线（issue #45）：hooks 配置在用户目录，不在 manifest 文件面内；
  // 按 registry userHooks 字段摘除本工具条目，其余条目与未变更文件不动。
  let userHooksRemoved = 0;
  if (!dryRun) {
    for (const name of names) {
      if (!HOSTS[name]?.userHooks) continue;
      const unwired = unwireUserHooks({ host: name, t: tt });
      if (unwired.removed) {
        userHooksRemoved += 1;
        print(tt('install.userHooksRemoved', { host: HOSTS[name].label || name, path: unwired.file }));
      }
    }
  }

  if (!dryRun) {
    writeManifest(target, {
      ...manifest,
      hosts: remaining,
      files: nextFiles,
      mcpServers: nextMcpServers,
      managedPermissions: nextManagedPermissions,
      mergeOrigins: nextMergeOrigins,
      derived: (manifest.derived || []).filter((rel) => nextFiles[rel]),
      ...(manifest.hardened
        ? { enterprise: computeEnterprise({ target, hosts: remaining, hardened: true }) }
        : {}),
    });
  }

  print(tt('removeHost.remaining', { hosts: remaining.join(', ') || tt('removeHost.none') }));
  const summary = { deleted, cleaned, skipped, kept, invalid, blocks, refreshed, userHooksRemoved };
  const code = finish(
    { args, asJson, tt, items },
    { ...summary, hosts: names, remaining, dryRun, summaryKey: 'removeHost.summary' },
    skipped > 0,
  );
  // 越界条目属损坏/敌意 manifest：即使没有 --strict 也以非零退出。
  return invalid > 0 ? EXIT.TARGET : code;
}

// uninstall：删除全部托管文件；根记忆文件与用户改过的文件默认保留。
// 整个流程持安装锁：入口取锁，finally 释放。
export function uninstallCommand({ args, t }) {
  const target = resolveTarget(args);
  const releaseInstallLock = acquireInstallLock(target, { label: 'uninstall', t });
  try {
    return uninstallUnlocked({ args, t });
  } finally {
    releaseInstallLock();
  }
}

function uninstallUnlocked({ args, t }) {
  const { target, manifest, tt, lang } = resolveState(args, t);
  const asJson = flag(args, 'json');
  const dryRun = flag(args, 'dry-run');
  const force = flag(args, 'force');
  const print = asJson ? () => {} : (...line) => console.log(...line);
  const items = [];

  const mergeEntries = planFor({
    target, manifest, hosts: manifest.hosts || [], categories: ['git'], lang,
  }).entries.filter((entry) => MERGE_KINDS.has(entry.kind));
  const mergeRels = new Set(mergeEntries.map((entry) => entry.targetRel));
  const mcpTargets = mcpTargetsFor({ target, manifest, hosts: manifest.hosts || [], lang });
  const configTargets = configTargetsFor({ target, manifest, hosts: manifest.hosts || [], lang });
  const nextMcpServers = { ...(manifest.mcpServers || {}) };
  const nextManagedPermissions = { ...(manifest.managedPermissions || {}) };
  const nextMergeOrigins = { ...(manifest.mergeOrigins || {}) };
  const rootMemory = new Set((manifest.hosts || []).map((name) => HOSTS[name]?.rootMemory).filter(Boolean));

  const nextFiles = {};
  let deleted = 0;
  let cleaned = 0;
  let skipped = 0;
  let kept = 0;
  let invalid = 0;

  // 用户级 hooks 配置先只读预检：损坏时在删除任何托管文件之前中止，项目保持完整。
  if (!dryRun) {
    for (const name of manifest.hosts || []) checkUserHooksConfig({ host: name, t: tt });
  }

  print(tt('uninstall.title', { target }));
  if (dryRun) print(tt('uninstall.dryRun'));
  for (const rel of Object.keys(manifest.files || {}).sort()) {
    // manifest 可被篡改：解析到 target 之外的 key 只报告并保留，绝不进入删除/改写。
    const abs = resolveInside(target, rel);
    if (!abs) {
      invalid += 1;
      nextFiles[rel] = manifest.files[rel];
      items.push({ path: rel, action: 'invalid' });
      print(tt('uninstall.invalid', { path: rel }));
      continue;
    }
    if (mergeRels.has(rel)) continue; // 合并块单独处理，避免误删用户内容
    if (configTargets.has(rel)) {
      // 合并型配置可能混有用户内容：只有本工具创建且未被改动的文件可整体删除。
      const origin = manifest.mergeOrigins?.[rel];
      const unchanged = fs.existsSync(abs) && manifest.files[rel] && hashOf(abs) === manifest.files[rel];
      if (origin === 'created' && (force || unchanged)) {
        if (!dryRun) {
          fs.rmSync(abs, { force: true });
          cleanEmptyDirs(target, abs);
        }
        delete nextMcpServers[rel];
        delete nextManagedPermissions[rel];
        delete nextMergeOrigins[rel];
        deleted += 1;
        items.push({ path: rel, action: 'delete' });
        print(tt('uninstall.delete', { path: rel }));
        continue;
      }
      const result = stripConfigFile(abs, configTargets.get(rel), manifest.managedPermissions?.[rel]);
      delete nextMcpServers[rel];
      delete nextManagedPermissions[rel];
      delete nextMergeOrigins[rel];
      if (result.missing) {
        cleaned += 1;
        items.push({ path: rel, action: 'clean' });
        print(tt('uninstall.clean', { path: rel }));
        continue;
      }
      if (result.invalid) {
        skipped += 1;
        nextFiles[rel] = manifest.files[rel];
        items.push({ path: rel, action: 'skip' });
        print(tt('uninstall.skip', { path: rel }));
        continue;
      }
      if (result.text === null) {
        if (!dryRun) {
          fs.rmSync(abs, { force: true });
          cleanEmptyDirs(target, abs);
        }
        deleted += 1;
        items.push({ path: rel, action: 'delete' });
        print(tt('uninstall.delete', { path: rel }));
        continue;
      }
      if (!dryRun && result.text !== fs.readFileSync(abs, 'utf8')) fs.writeFileSync(abs, result.text, 'utf8');
      nextFiles[rel] = sha256Text(result.text);
      cleaned += 1;
      items.push({ path: rel, action: 'clean' });
      print(tt('uninstall.cleanConfig', { path: rel }));
      continue;
    }
    const managedHash = manifest.files[rel];
    if (rootMemory.has(rel) && !force) {
      kept += 1;
      items.push({ path: rel, action: 'keep' });
      print(tt('uninstall.keepRoot', { path: rel }));
      continue;
    }
    if (!fs.existsSync(abs)) {
      cleaned += 1;
      items.push({ path: rel, action: 'clean' });
      print(tt('uninstall.clean', { path: rel }));
      continue;
    }
    if (managedHash && hashOf(abs) !== managedHash && !force) {
      skipped += 1;
      nextFiles[rel] = managedHash;
      items.push({ path: rel, action: 'skip' });
      print(tt('uninstall.skip', { path: rel }));
      continue;
    }
    if (!dryRun) {
      fs.rmSync(abs, { force: true });
      cleanEmptyDirs(target, abs);
    }
    deleted += 1;
    items.push({ path: rel, action: 'delete' });
    print(tt('uninstall.delete', { path: rel }));
  }

  // 只移除带标记的合并块；块外用户内容原样保留，文件变空才删除。
  let blocks = 0;
  for (const entry of mergeEntries) {
    const abs = path.join(target, entry.targetRel);
    if (!fs.existsSync(abs)) continue;
    const { begin, end } = mergeTargets(entry);
    const existing = fs.readFileSync(abs, 'utf8');
    const next = stripMergeBlock(existing, begin, end);
    if (next === existing) continue;
    blocks += 1;
    if (next.trim() === '') {
      deleted += 1;
      items.push({ path: entry.targetRel, action: 'delete' });
      if (!dryRun) {
        fs.rmSync(abs, { force: true });
        cleanEmptyDirs(target, abs);
      }
      print(tt('uninstall.delete', { path: entry.targetRel }));
    } else if (!dryRun) {
      fs.writeFileSync(abs, next, 'utf8');
    }
  }
  if (blocks) print(tt('uninstall.blocks', { count: blocks }));

  // 用户级 hook 接线（issue #45）：hooks 配置在用户目录，不在 manifest 文件面内；
  // 卸载时按 registry userHooks 字段摘除条目，其余条目不动。
  let userHooksRemoved = 0;
  if (!dryRun) {
    for (const name of manifest.hosts || []) {
      if (!HOSTS[name]?.userHooks) continue;
      const unwired = unwireUserHooks({ host: name, t: tt });
      if (unwired.removed) {
        userHooksRemoved += 1;
        print(tt('install.userHooksRemoved', { host: HOSTS[name].label || name, path: unwired.file }));
      }
    }
  }

  let manifestRemoved = false;
  if (!dryRun) {
    if (skipped === 0 && invalid === 0) {
      // 还原安装前被覆盖的 core.hooksPath：仅当当前本地值仍是本工具的 .githooks
      // （用户后来自己改过就不动）；null 表示安装前未设置，取消该键即可。
      if ('prevHooksPath' in manifest && readLocalHooksPath(target) === HOOKS_PATH) {
        if (manifest.prevHooksPath === null) unsetLocalHooksPath(target);
        else setLocalHooksPath(target, manifest.prevHooksPath);
      }
      const manifestAbs = path.join(target, MANIFEST_REL);
      fs.rmSync(manifestAbs, { force: true });
      cleanEmptyDirs(target, manifestAbs);
      // 完整卸载时基线只服务于本工具升级，一并清理（含用户内容，不能留在项目里）。
      const baselineAbs = path.join(target, BASELINE_DIR);
      fs.rmSync(baselineAbs, { recursive: true, force: true });
      cleanEmptyDirs(target, baselineAbs);
      manifestRemoved = true;
    } else {
      // 保留用户改过的文件、越界记录及 manifest 条目，供再次检查或清理。
      const kept = { ...manifest, hosts: [], files: nextFiles, mcpServers: nextMcpServers, managedPermissions: nextManagedPermissions, mergeOrigins: nextMergeOrigins, derived: [] };
      delete kept.enterprise;
      writeManifest(target, kept);
    }
  }
  print(tt(manifestRemoved ? 'uninstall.manifestRemoved' : 'uninstall.manifestKept'));

  const summary = { deleted, cleaned, skipped, kept, invalid, blocks, userHooksRemoved };
  const code = finish(
    { args, asJson, tt, items },
    { ...summary, dryRun, manifestRemoved, summaryKey: 'uninstall.summary' },
    skipped > 0,
  );
  // 越界条目属损坏/敌意 manifest：即使没有 --strict 也以非零退出。
  return invalid > 0 ? EXIT.TARGET : code;
}
