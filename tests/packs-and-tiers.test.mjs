import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';
import { EXIT } from '../src/cli/exit.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');

function tmpRepo(prefix = 'flow-kit-packs-') {
  const dir = makeTmp(prefix);
  spawnSync('git', ['init', '-q'], { cwd: dir });
  return dir;
}

function run(args, cwd = KIT) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
  });
}

function exists(dir, rel) {
  return fs.existsSync(path.join(dir, rel));
}

function read(dir, rel) {
  return fs.readFileSync(path.join(dir, rel), 'utf8');
}

test('tier aliases solo->lean and team->standard normalize cleanly in manifest', () => {
  const soloDir = tmpRepo('fk-solo-');
  const rSolo = run(['install', '--agent', 'claude', '--stack', 'node', '--tier', 'solo', '--target', '.', '--json'], soloDir);
  assert.equal(rSolo.status, 0, rSolo.stderr);
  const soloMf = JSON.parse(read(soloDir, '.agents/install-manifest.json'));
  assert.equal(soloMf.tier, 'lean');
  assert.deepEqual(soloMf.packs, []);

  const teamDir = tmpRepo('fk-team-');
  const rTeam = run(['install', '--agent', 'claude', '--stack', 'node', '--tier', 'team', '--target', '.', '--json'], teamDir);
  assert.equal(rTeam.status, 0, rTeam.stderr);
  const teamMf = JSON.parse(read(teamDir, '.agents/install-manifest.json'));
  assert.equal(teamMf.tier, 'standard');
  assert.deepEqual(teamMf.packs, []);
});

test('lean (solo) install keeps full core workflow, omits CI, optional packs, derived views and packaged docs', () => {
  const dir = tmpRepo('fk-lean-');
  const r = run(['install', '--agent', 'claude', '--stack', 'node', '--tier', 'lean', '--target', '.', '--json'], dir);
  assert.equal(r.status, 0, r.stderr);

  for (const included of [
    'workflow/README.md',
    'workflow/intents/_TEMPLATE.md',
    'workflow/plans/_TEMPLATE.md',
    'workflow/specs/_TEMPLATE.md',
    'workflow/specs/_TEMPLATE/spec.md',
    'workflow/specs/_TEMPLATE/tasks.md',
    'workflow/specs/_TEMPLATE/verify-report.md',
    'workflow/incidents/_TEMPLATE.md',
    'workflow/adr/_TEMPLATE.md',
    'workflow/glossary.md',
    '.agents/config/mechanism-registry.md',
    '.agents/skills/formal-verify/SKILL.md',
    '.agents/skills/perf/SKILL.md',
    '.agents/skills/domain-modeling/SKILL.md',
  ]) {
    assert.ok(exists(dir, included), `lean install must include ${included}`);
  }
  for (const omitted of [
    'azure-pipelines.yml',
    '.github/workflows/ci.yml',
    '.gitlab-ci.yml',
    'workflow/INDEX.md',
    'workflow/effective-policy.md',
    '.agents/notes/engine-map.md',
    '.agents/notes/project-configs.md',
    '.agents/notes/evolution-architecture.md',
    '.agents/notes/gate-diet.md',
    '.agents/notes/pipeline-run-reference.md',
    '.agents/notes/pr-review-cost-discipline.md',
    '.agents/notes/steering-tiers.md',
    '.agents/skills/tfs-pr/SKILL.md',
    '.agents/commands/optimize-skill.md',
    '.agents/roles/pr-finder.md',
    '.agents/roles/wiki-compiler.md',
    '.claude/agents/pr-finder.md',
    '.claude/agents/wiki-compiler.md',
    '.claude/commands/wf-pr-review.md',
    'wiki/INDEX.md',
  ]) {
    assert.equal(exists(dir, omitted), false, `lean install must omit ${omitted}`);
  }

  // Packaged docs and runtime gates work without copying engine docs into project
  const docRes = run(['doctor', '--target', '.', '--json'], dir);
  assert.equal(docRes.status, 0, docRes.stderr);
  assert.equal(JSON.parse(docRes.stdout).ok, true);

  const artRes = run(['run', 'check-engine-artifacts.mjs', '--root', dir], dir);
  assert.equal(artRes.status, 0, artRes.stdout + artRes.stderr);

  const polRes = run(['run', 'policy', 'check', '--root', dir, '--json'], dir);
  assert.equal(polRes.status, 0, polRes.stdout + polRes.stderr);
  assert.equal(JSON.parse(polRes.stdout).ok, true);
});

test('standard (team) install omits optional packs, derived views, packaged docs and stack-specific .gitattributes rules', () => {
  const dir = tmpRepo('fk-standard-');
  const r = run(['install', '--agent', 'claude', '--stack', 'node', '--target', '.', '--json'], dir);
  assert.equal(r.status, 0, r.stderr);

  for (const included of [
    'workflow/README.md',
    'workflow/intents/_TEMPLATE.md',
    'workflow/specs/_TEMPLATE.md',
    'workflow/plans/_TEMPLATE.md',
    'workflow/incidents/_TEMPLATE.md',
    'workflow/adr/_TEMPLATE.md',
    'workflow/glossary.md',
    '.agents/config/mechanism-registry.md',
    '.agents/skills/formal-verify/SKILL.md',
  ]) {
    assert.ok(exists(dir, included), `standard install must include ${included}`);
  }

  for (const omitted of [
    'wiki/INDEX.md',
    'workflow/INDEX.md',
    'workflow/effective-policy.md',
    'workflow/delegations.md',
    'workflow/papercuts.md',
    '.agents/notes/engine-map.md',
    '.agents/notes/gate-diet.md',
    '.agents/skills/tfs-pr/SKILL.md',
    '.agents/commands/pr-review.md',
    '.agents/commands/optimize-skill.md',
    '.claude/commands/wf-pr-review.md',
    '.claude/agents/pr-finder.md',
    '.claude/agents/wiki-compiler.md',
  ]) {
    assert.equal(exists(dir, omitted), false, `standard install must omit ${omitted}`);
  }

  assert.equal(read(dir, '.gitattributes').includes('appsettings.json'), false, '.gitattributes must not ship .NET appsettings rule');

  // workflow check passes without workflow/INDEX.md on standard install
  const wfCheck = run(['workflow', 'check', '--target', '.', '--json'], dir);
  assert.equal(wfCheck.status, 0, wfCheck.stdout + wfCheck.stderr);
  assert.equal(JSON.parse(wfCheck.stdout).ok, true);

  const polRes = run(['run', 'policy', 'check', '--root', dir, '--json'], dir);
  assert.equal(polRes.status, 0, polRes.stdout + polRes.stderr);
  assert.equal(JSON.parse(polRes.stdout).ok, true);
});

test('--pack installs requested capability packs, replays cleanly across diff/upgrade/add-host/doctor, and rejects invalid packs', () => {
  const dir = tmpRepo('fk-packs-combo-');
  const r = run(['install', '--agent', 'claude', '--stack', 'node', '--pack', 'wiki,pr-review', '--target', '.', '--json'], dir);
  assert.equal(r.status, 0, r.stderr);

  const mf = JSON.parse(read(dir, '.agents/install-manifest.json'));
  assert.deepEqual(mf.packs, ['wiki', 'pr-review']);

  // wiki + pr-review assets present (including host shells)
  for (const present of [
    'wiki/INDEX.md',
    '.agents/roles/wiki-compiler.md',
    '.claude/agents/wiki-compiler.md',
    '.agents/skills/tfs-pr/SKILL.md',
    '.agents/commands/pr-review.md',
    '.claude/commands/wf-pr-review.md',
    '.claude/agents/pr-finder.md',
  ]) {
    assert.ok(exists(dir, present), `expected ${present} with --pack wiki,pr-review`);
  }
  // audit & evolution stay absent
  assert.equal(exists(dir, 'workflow/INDEX.md'), false);
  assert.equal(exists(dir, '.agents/commands/optimize-skill.md'), false);

  // diff --strict, doctor, upgrade, and add-host preserve packs with zero drift
  const diff1 = run(['diff', '--target', '.', '--strict', '--json'], dir);
  assert.equal(diff1.status, 0, diff1.stdout + diff1.stderr);

  const up = run(['upgrade', '--target', '.', '--json'], dir);
  assert.equal(up.status, 0, up.stderr);
  assert.deepEqual(JSON.parse(read(dir, '.agents/install-manifest.json')).packs, ['wiki', 'pr-review']);

  const add = run(['add-host', 'trae', '--target', '.', '--json'], dir);
  assert.equal(add.status, 0, add.stderr);
  assert.ok(exists(dir, '.trae/commands/wf-pr-review.md'));
  assert.equal(exists(dir, '.trae/commands/wf-optimize-skill.md'), false);

  const doc = run(['doctor', '--target', '.', '--json'], dir);
  assert.equal(doc.status, 0, doc.stderr);
  assert.equal(JSON.parse(doc.stdout).ok, true);

  // Invalid pack fails with USAGE (exit 2)
  const bad = run(['install', '--agent', 'claude', '--stack', 'node', '--pack', 'bogus', '--target', '.'], tmpRepo('fk-bad-pack-'));
  assert.equal(bad.status, EXIT.USAGE);
});

test('add-host rejects global configuration flags instead of recording packs it cannot install', () => {
  const dir = tmpRepo('fk-addhost-global-');
  assert.equal(run(['install', '--agent', 'claude', '--stack', 'node', '--target', '.', '--json'], dir).status, 0);

  const pack = run(['add-host', 'trae', '--pack', 'wiki', '--target', '.', '--json'], dir);
  assert.equal(pack.status, EXIT.USAGE);
  assert.match(pack.stderr, /--pack/);
  const mf = JSON.parse(read(dir, '.agents/install-manifest.json'));
  assert.deepEqual(mf.packs, []);
  assert.deepEqual(mf.hosts, ['claude']);
  assert.equal(exists(dir, '.trae/agents/wiki-compiler.md'), false);

  const tier = run(['add-host', 'trae', '--tier', 'enterprise', '--target', '.', '--json'], dir);
  assert.equal(tier.status, EXIT.USAGE);
  assert.deepEqual(JSON.parse(read(dir, '.agents/install-manifest.json')).hosts, ['claude']);
});

test('enterprise tier defaults to empty packs, enables hardening, and supports --pack all while excluding packaged-only docs', () => {
  const dir = tmpRepo('fk-ent-');
  const r = run(['install', '--agent', 'claude', '--stack', 'node', '--tier', 'enterprise', '--ci', 'github', '--target', '.', '--json'], dir);
  assert.equal(r.status, 0, r.stderr);

  const mf = JSON.parse(read(dir, '.agents/install-manifest.json'));
  assert.equal(mf.tier, 'enterprise');
  assert.equal(mf.hardened, true);
  assert.deepEqual(mf.packs, []);
  assert.ok(exists(dir, '.agents/skills/formal-verify/SKILL.md'));
  assert.ok(exists(dir, '.agents/config/mechanism-registry.md'));
  for (const omittedPack of [
    'wiki/INDEX.md',
    'workflow/INDEX.md',
    'workflow/effective-policy.md',
    '.agents/notes/engine-map.md',
    '.agents/skills/tfs-pr/SKILL.md',
    '.agents/commands/optimize-skill.md',
  ]) {
    assert.equal(exists(dir, omittedPack), false, `default enterprise install must omit opt-in pack asset ${omittedPack}`);
  }

  const entAll = tmpRepo('fk-ent-all-');
  const rAll = run(['install', '--agent', 'claude', '--stack', 'node', '--tier', 'enterprise', '--pack', 'all', '--ci', 'github', '--target', '.', '--json'], entAll);
  assert.equal(rAll.status, 0, rAll.stderr);

  const mfAll = JSON.parse(read(entAll, '.agents/install-manifest.json'));
  assert.equal(mfAll.tier, 'enterprise');
  assert.deepEqual(mfAll.packs, ['wiki', 'pr-review', 'audit', 'evolution']);
  for (const present of [
    'wiki/INDEX.md',
    'workflow/INDEX.md',
    'workflow/effective-policy.md',
    '.agents/notes/engine-map.md',
    '.agents/config/mechanism-registry.md',
    '.agents/skills/tfs-pr/SKILL.md',
    '.agents/skills/formal-verify/SKILL.md',
    '.agents/commands/optimize-skill.md',
  ]) {
    assert.ok(exists(entAll, present), `enterprise --pack all must include ${present}`);
  }
  for (const packagedOnly of [
    '.agents/notes/project-configs.md',
    '.agents/notes/evolution-architecture.md',
    '.agents/notes/gate-diet.md',
    '.agents/notes/pipeline-run-reference.md',
  ]) {
    assert.equal(exists(entAll, packagedOnly), false, `enterprise must keep packaged-only doc ${packagedOnly} inside package`);
  }
});

test('solo, team, and enterprise install the exact same core workflow paths when packs match', () => {
  const workflowKeys = (dir) => {
    const mf = JSON.parse(read(dir, '.agents/install-manifest.json'));
    return Object.keys(mf.files)
      .filter((rel) => (
        rel.startsWith('.agents/skills/')
        || rel.startsWith('.agents/commands/')
        || rel.startsWith('.agents/roles/')
        || rel.startsWith('.agents/pipelines/')
        || rel.startsWith('workflow/')
      ))
      .sort();
  };
  const soloDir = tmpRepo('fk-parity-solo-');
  const teamDir = tmpRepo('fk-parity-team-');
  const entDir = tmpRepo('fk-parity-ent-');
  assert.equal(run(['install', '--agent', 'claude', '--stack', 'node', '--tier', 'solo', '--target', '.', '--json'], soloDir).status, 0);
  assert.equal(run(['install', '--agent', 'claude', '--stack', 'node', '--tier', 'team', '--target', '.', '--json'], teamDir).status, 0);
  assert.equal(run(['install', '--agent', 'claude', '--stack', 'node', '--tier', 'enterprise', '--target', '.', '--json'], entDir).status, 0);

  const soloPaths = workflowKeys(soloDir);
  assert.deepEqual(soloPaths, workflowKeys(teamDir));
  assert.deepEqual(soloPaths, workflowKeys(entDir));
});

test('flow-kit docs lists topics, prints packaged docs in zh-CN/en, and rejects unknown topic', () => {
  const list = run(['docs', 'list', '--json']);
  assert.equal(list.status, 0, list.stderr);
  const parsed = JSON.parse(list.stdout);
  assert.ok(parsed.docs.some((d) => d.id === 'configs'));
  assert.ok(parsed.docs.some((d) => d.id === 'mechanisms'));

  const configs = run(['docs', 'configs']);
  assert.equal(configs.status, 0, configs.stderr);
  assert.match(configs.stdout, /项目级门禁配置总表/);

  const configsEn = run(['docs', 'configs', '--lang', 'en']);
  assert.equal(configsEn.status, 0, configsEn.stderr);
  assert.match(configsEn.stdout, /Project-Level Gate Configuration/i);

  const bad = run(['docs', 'nonexistent-topic']);
  assert.equal(bad.status, EXIT.USAGE);
});

test('flow-kit docs strips conditional markers but keeps their content', () => {
  const doc = run(['docs', 'mechanisms']);
  assert.equal(doc.status, 0, doc.stderr);
  assert.doesNotMatch(doc.stdout, /flow-kit:if|flow-kit:endif/);
  assert.match(doc.stdout, /Dreaming 持续运行链路/);

  const docJson = run(['docs', 'mechanisms', '--json']);
  assert.equal(docJson.status, 0, docJson.stderr);
  const content = JSON.parse(docJson.stdout).content;
  assert.doesNotMatch(content, /flow-kit:if|flow-kit:endif/);
  assert.match(content, /Dreaming 持续运行链路/);
});

test('legacy upgrade without packs cleanly orphans removed views without mutating them and supports pack/tier switches', () => {
  const dir = tmpRepo('fk-legacy-upgrade-');
  // Seed from enterprise + --pack all so mechanism-registry.md, workflow/effective-policy.md, and wiki/INDEX.md exist with valid hashes.
  const seed = run(['install', '--agent', 'claude', '--stack', 'node', '--tier', 'enterprise', '--pack', 'all', '--ci', 'github', '--target', '.', '--json'], dir);
  assert.equal(seed.status, 0, seed.stderr);

  // Convert manifest in-place to simulate a pre-split standard install (no packs field).
  const mfPath = path.join(dir, '.agents', 'install-manifest.json');
  const legacyMf = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
  delete legacyMf.packs;
  delete legacyMf.enterprise;
  legacyMf.tier = 'standard';
  legacyMf.hardened = false;
  fs.writeFileSync(mfPath, JSON.stringify(legacyMf, null, 2) + '\n', 'utf8');

  // Customize wiki/INDEX.md so prune must preserve user-modified orphan.
  fs.appendFileSync(path.join(dir, 'wiki', 'INDEX.md'), '\n<!-- user custom note -->\n', 'utf8');
  const beforePolicy = read(dir, 'workflow/effective-policy.md');

  const up = run(['upgrade', '--target', '.', '--json'], dir);
  assert.equal(up.status, 0, up.stderr);
  assert.deepEqual(JSON.parse(read(dir, '.agents/install-manifest.json')).packs, []);
  // Crucial: upgrade must not overwrite/regenerate orphaned derived views on disk.
  assert.equal(read(dir, 'workflow/effective-policy.md'), beforePolicy);

  const diff = run(['diff', '--target', '.', '--json'], dir);
  assert.equal(diff.status, 0, diff.stderr);
  const orphans = new Set(JSON.parse(diff.stdout).items.filter((it) => it.kind === 'orphan').map((it) => it.targetRel));
  assert.equal(orphans.has('.agents/config/mechanism-registry.md'), false);
  assert.ok(orphans.has('workflow/effective-policy.md'));
  assert.ok(orphans.has('wiki/INDEX.md'));

  const pr = run(['prune', '--target', '.', '--json'], dir);
  assert.equal(pr.status, 0, pr.stderr);
  const pruned = JSON.parse(pr.stdout).items;
  // 机制台账已升核心：升级后仍是受管核心文件，不再作为 audit 孤儿进入 prune 候选。
  assert.equal(exists(dir, '.agents/config/mechanism-registry.md'), true);
  assert.equal(pruned.some((it) => it.path === '.agents/config/mechanism-registry.md'), false);
  assert.equal(exists(dir, 'workflow/effective-policy.md'), false);
  assert.equal(exists(dir, 'wiki/INDEX.md'), true);
  assert.match(read(dir, 'wiki/INDEX.md'), /user custom note/);

  // Explicit upgrade --pack and --tier solo transitions (tier switch preserves packs; --pack none clears them)
  const upPack = run(['upgrade', '--pack', 'pr-review', '--target', '.', '--json'], dir);
  assert.equal(upPack.status, 0, upPack.stderr);
  assert.deepEqual(JSON.parse(read(dir, '.agents/install-manifest.json')).packs, ['pr-review']);
  assert.ok(exists(dir, '.claude/commands/wf-pr-review.md'));

  const upSolo = run(['upgrade', '--tier', 'solo', '--target', '.', '--json'], dir);
  assert.equal(upSolo.status, 0, upSolo.stderr);
  const mfSolo = JSON.parse(read(dir, '.agents/install-manifest.json'));
  assert.equal(mfSolo.tier, 'lean');
  assert.deepEqual(mfSolo.packs, ['pr-review']);
  assert.ok(exists(dir, '.claude/commands/wf-pr-review.md'));

  const upNone = run(['upgrade', '--pack', 'none', '--target', '.', '--json'], dir);
  assert.equal(upNone.status, 0, upNone.stderr);
  assert.deepEqual(JSON.parse(read(dir, '.agents/install-manifest.json')).packs, []);
});
