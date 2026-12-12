import { test } from 'node:test';
import { makeTmp } from './helpers/tmp.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { hashSkillDir, readLock, writeLock } from '../src/skills/lock.mjs';
import { sha256Text } from '../src/install/manifest.mjs';
import { lintSkillDir, DESCRIPTION_BUDGET } from '../src/skills/lint.mjs';
import { quoteWinArg } from '../src/skills/source.mjs';
import { EXIT } from '../src/cli/exit.mjs';
import { applyDirectives } from '../src/render/tokens.mjs';
import { PACKS } from '../src/install/packs.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KIT = path.join(HERE, '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');

function cli(cwd, args, input, env = {}) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd, encoding: 'utf8', input,
    env: { ...process.env, FLOW_KIT_TEST: '1', ...env },
  });
}

function installedTarget() {
  const dir = makeTmp('flow-kit-skills-');
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: dir }).status, 0);
  const r = cli(dir, ['install', '--agent', 'claude', '--stack', 'node', '--pack', 'evolution', '--target', '.', '--no-model-config']);
  assert.equal(r.status, 0, r.stderr || r.stdout);
  return dir;
}

function makeSkill(parent, name, { description = '测试用技能', extra = true, evalTasks = '' } = {}) {
  const dir = path.join(parent, name);
  fs.mkdirSync(dir, { recursive: true });
  const fm = [
    '---',
    `name: ${name}`,
    ...(description ? [`description: ${description}`] : []),
    ...(evalTasks ? [`evalTasks: ${evalTasks}`] : []),
    '---',
    '',
    `# ${name}`,
    '',
    '正文。',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'SKILL.md'), fm);
  if (extra) fs.writeFileSync(path.join(dir, 'notes.txt'), '辅助文件\n');
  return dir;
}

function seedInstallLock(dir, info) {
  fs.mkdirSync(path.join(dir, '.agents'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.agents', 'install.lock'), JSON.stringify(info), 'utf8');
}

const target = installedTarget();
const work = makeTmp('flow-kit-skill-src-');

test('add-skill installs a local skill, writes lockfile and manifest category', () => {
  const src = makeSkill(work, 'demo-skill', { evalTasks: 'skill-trigger-positive' });
  const r = cli(target, ['add-skill', src, '--target', target, '--json']);
  assert.equal(r.status, 0, r.stderr || r.stdout);
  const out = JSON.parse(r.stdout);
  assert.equal(out.name, 'demo-skill');
  assert.equal(out.source.type, 'local');
  assert.match(out.checksum, /^[a-f0-9]{64}$/);
  assert.equal(out.files, 2);

  const lock = JSON.parse(fs.readFileSync(path.join(target, '.agents', 'skills.lock.json'), 'utf8'));
  assert.equal(lock.version, 1);
  assert.equal(lock.skills['demo-skill'].source.type, 'local');
  assert.ok(lock.skills['demo-skill'].files['SKILL.md']);

  const manifest = JSON.parse(fs.readFileSync(path.join(target, '.agents', 'install-manifest.json'), 'utf8'));
  assert.equal(manifest.skills['demo-skill'].checksum, out.checksum);
  assert.ok(manifest.files['.agents/skills/demo-skill/SKILL.md']);

  // 宿主技能面：claude 为 native 指针壳
  const pointer = path.join(target, '.claude', 'skills', 'demo-skill', 'SKILL.md');
  assert.equal(fs.existsSync(pointer), true);
  assert.match(fs.readFileSync(pointer, 'utf8'), /\.agents\/skills\/demo-skill\/SKILL\.md/);
});

test('skills lint passes for an installed skill and reports lock drift after edits', () => {
  const ok = cli(target, ['skills', 'lint', '--target', target, '--json']);
  assert.equal(ok.status, 0, ok.stderr || ok.stdout);
  assert.equal(JSON.parse(ok.stdout).ok, true);

  const installed = path.join(target, '.agents', 'skills', 'demo-skill', 'SKILL.md');
  fs.appendFileSync(installed, '\n用户追加\n');
  const bad = cli(target, ['skills', 'lint', '--target', target, '--json']);
  assert.equal(bad.status, 1);
  const report = JSON.parse(bad.stdout);
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((e) => /与 lockfile 不一致/.test(e)));
});

test('remove-skill refuses tampered files, --force overrides, host pointer is cleaned', () => {
  const denied = cli(target, ['remove-skill', 'demo-skill', '--target', target]);
  assert.equal(denied.status, 1, denied.stderr || denied.stdout);
  assert.match(denied.stderr, /用户改动/);

  const forced = cli(target, ['remove-skill', 'demo-skill', '--target', target, '--force', '--json']);
  assert.equal(forced.status, 0, forced.stderr || forced.stdout);
  assert.equal(JSON.parse(forced.stdout).removed > 0, true);
  assert.equal(fs.existsSync(path.join(target, '.agents', 'skills', 'demo-skill')), false);
  assert.equal(fs.existsSync(path.join(target, '.claude', 'skills', 'demo-skill')), false);

  const lock = JSON.parse(fs.readFileSync(path.join(target, '.agents', 'skills.lock.json'), 'utf8'));
  assert.equal(lock.skills['demo-skill'], undefined);
  const manifest = JSON.parse(fs.readFileSync(path.join(target, '.agents', 'install-manifest.json'), 'utf8'));
  assert.equal(manifest.skills, undefined);
  assert.equal(manifest.files['.agents/skills/demo-skill/SKILL.md'], undefined);
});

test('duplicate install is rejected; --update upgrades an existing skill', () => {
  const src = makeSkill(work, 'up-skill', { description: '第一版' });
  assert.equal(cli(target, ['add-skill', src, '--target', target]).status, 0);
  const dup = cli(target, ['add-skill', src, '--target', target]);
  assert.equal(dup.status, 1);
  assert.match(dup.stderr, /技能已存在/);

  fs.writeFileSync(path.join(src, 'SKILL.md'), '---\nname: up-skill\ndescription: 第二版\n---\n\n# up-skill\n\n新正文。\n');
  const upd = cli(target, ['add-skill', src, '--target', target, '--update', '--json']);
  assert.equal(upd.status, 0, upd.stderr || upd.stdout);
  assert.equal(JSON.parse(upd.stdout).updated, true);
  assert.match(fs.readFileSync(path.join(target, '.agents', 'skills', 'up-skill', 'SKILL.md'), 'utf8'), /第二版/);

  // 技能粒度评测凭证：record --skill 落账，status 聚合成技能通过率
  const rec = cli(target, ['run', 'agent-eval.mjs', 'record', '--root', target, '--pass-rate', '0.9',
    '--tasks', '5', '--model', 'opus', '--runs', '3', '--skill', 'up-skill']);
  assert.equal(rec.status, 0, rec.stderr || rec.stdout);
  const st = cli(target, ['run', 'agent-eval.mjs', 'status', '--root', target, '--json']);
  assert.equal(st.status, 0, st.stderr || st.stdout);
  const status = JSON.parse(st.stdout);
  const row = status.skills.find((s) => s.skill === 'up-skill');
  assert.ok(row, 'status 应包含技能粒度通过率');
  assert.equal(row.passRate, 0.9);
  assert.equal(row.outcome, 'pass');
});

test('admission rules reject missing description and unknown evalTasks', () => {
  const bad = makeSkill(work, 'bad-skill', { description: '' });
  const r = cli(target, ['add-skill', bad, '--target', target]);
  assert.equal(r.status, 1, r.stderr || r.stdout);
  assert.match(r.stderr, /description/);
  assert.equal(fs.existsSync(path.join(target, '.agents', 'skills', 'bad-skill')), false);

  const ev = makeSkill(work, 'eval-skill', { evalTasks: 'no-such-task' });
  const e = cli(target, ['add-skill', ev, '--target', target]);
  assert.equal(e.status, 1);
  assert.match(e.stderr, /evalTasks/);
});

test('network sources require --allow-network', () => {
  const r = cli(target, ['add-skill', 'https://example.com/skill.git', '--target', target]);
  assert.equal(r.status, 2, r.stderr || r.stdout);
  assert.match(r.stderr, /--allow-network/);

  const n = cli(target, ['add-skill', 'some-npm-skill', '--target', target]);
  assert.equal(n.status, 2, n.stderr || n.stdout);
  assert.match(n.stderr, /--allow-network/);
});

// ---- #24 技能正文写作准入（BODY_* 规则） ----

const BODY_RULE_IDS = ['BODY_IMPERATIVE', 'BODY_STEP_VERIFIABLE', 'BODY_DUPLICATED', 'BODY_LENGTH'];

// 单源夹具：两句 ≥20 字的长句 ×3 处，触发跨技能重复判定。
const DUP_PARAGRAPH = [
  '这一段是两个技能正文之间共用的实现细节长句。',
  '它讲述的是完全相同的背景说明与操作注意事项。',
  '阅读者应当在两处看到一模一样的内容从而产生困惑。',
].join('\n');

// 含四类正文违规的正文：祈使句 / 可验证 / 单源（与另一技能共用段落）/ 长度预算。
function violatingBody() {
  return [
    '# 正文违规夹具',
    '',
    '## 步骤',
    '',
    '1. 我们先讨论一下这个方案是否可行？',
    '- 保持良好的代码风格与命名习惯。',
    '',
    DUP_PARAGRAPH,
    '',
    ...Array.from({ length: 405 }, (_, i) => `填充说明第 ${i + 1} 行，用于突破正文长度预算。`),
    '',
  ].join('\n');
}

function dropSkill(targetDir, name, body) {
  const dir = path.join(targetDir, '.agents', 'skills', name);
  fs.mkdirSync(dir, { recursive: true });
  const text = ['---', `name: ${name}`, 'description: 正文写作准入夹具', '---', '', body].join('\n');
  fs.writeFileSync(path.join(dir, 'SKILL.md'), text);
  return dir;
}

test('body rules hard-fail a new unregistered skill with all four rule IDs', () => {
  dropSkill(target, 'lint-bad-a', violatingBody());
  dropSkill(target, 'lint-bad-b', violatingBody());
  const r = cli(target, ['skills', 'lint', '--target', target, '--json']);
  assert.equal(r.status, 1, r.stderr || r.stdout);
  const report = JSON.parse(r.stdout);
  assert.equal(report.ok, false);
  for (const id of BODY_RULE_IDS) {
    assert.ok(report.errors.some((e) => e.includes(`[${id}]`)), `errors 应含 ${id}`);
  }
});

test('body rules are advisory-only for skills registered in the lockfile', () => {
  const t2 = installedTarget();
  const dirA = dropSkill(t2, 'lint-legacy-a', violatingBody());
  const dirB = dropSkill(t2, 'lint-legacy-b', violatingBody());
  const lock = readLock(t2);
  for (const [name, dir] of [['lint-legacy-a', dirA], ['lint-legacy-b', dirB]]) {
    const { files, checksum } = hashSkillDir(dir);
    lock.skills[name] = {
      source: { type: 'local', spec: dir, resolved: dir },
      version: null,
      checksum,
      installedAt: new Date().toISOString(),
      files,
    };
  }
  writeLock(t2, lock);

  const r = cli(t2, ['skills', 'lint', '--target', t2, '--json']);
  assert.equal(r.status, 0, r.stderr || r.stdout);
  const report = JSON.parse(r.stdout);
  assert.equal(report.ok, true);
  for (const id of BODY_RULE_IDS) {
    assert.ok(
      report.warnings.some((w) => w.startsWith('.agents/skills/lint-legacy-b:') && w.includes(`[${id}]`)),
      `warnings 应含 lint-legacy-b 的 ${id}`,
    );
    assert.ok(!report.errors.some((e) => e.includes(`[${id}]`)), `errors 不应含 ${id}`);
  }
});

test('body rules stay silent for a clean new unregistered skill', () => {
  const t3 = installedTarget();
  dropSkill(t3, 'lint-clean', [
    '# lint-clean',
    '',
    '## 步骤',
    '',
    '1. 运行 `npm test` 并确认退出码为 0。',
    '- 把命令输出原文写入 `tmp/evidence/lint-clean.md`。',
    '- 对照 `workflow/INDEX.md` 逐条复核后再提交。',
    '',
  ].join('\n'));
  const r = cli(t3, ['skills', 'lint', '--target', t3, '--json']);
  assert.equal(r.status, 0, r.stderr || r.stdout);
  const report = JSON.parse(r.stdout);
  assert.equal(report.ok, true);
  const hits = [...report.errors, ...report.warnings]
    .filter((m) => m.startsWith('.agents/skills/lint-clean:') && /BODY_/.test(m));
  assert.deepEqual(hits, []);
});

// —— 安装锁：add-skill / remove-skill 直写 manifest，须与并发安装互斥 ——

test('fresh install lock blocks add-skill and leaves the manifest untouched', () => {
  const t4 = installedTarget();
  const before = JSON.parse(fs.readFileSync(path.join(t4, '.agents', 'install-manifest.json'), 'utf8'));
  seedInstallLock(t4, { pid: 432110, ts: Date.now(), command: 'install' });

  const src = makeSkill(work, 'locked-add-skill');
  const r = cli(t4, ['add-skill', src, '--target', t4, '--json']);
  assert.equal(r.status, EXIT.LOCK, `lock conflict must exit ${EXIT.LOCK}: ${r.stdout} ${r.stderr}`);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(t4, '.agents', 'install-manifest.json'), 'utf8')), before);
  assert.equal(fs.existsSync(path.join(t4, '.agents', 'skills', 'locked-add-skill')), false, 'blocked run must not copy skill files');
  assert.equal(fs.existsSync(path.join(t4, '.agents', 'install.lock')), true, 'fresh lock must not be removed by the blocked run');
});

test('fresh install lock blocks remove-skill and leaves the manifest untouched', () => {
  const t5 = installedTarget();
  const src = makeSkill(work, 'locked-remove-skill');
  const added = cli(t5, ['add-skill', src, '--target', t5, '--json']);
  assert.equal(added.status, 0, added.stderr || added.stdout);
  const before = JSON.parse(fs.readFileSync(path.join(t5, '.agents', 'install-manifest.json'), 'utf8'));
  seedInstallLock(t5, { pid: 432111, ts: Date.now(), command: 'install' });

  const r = cli(t5, ['remove-skill', 'locked-remove-skill', '--target', t5, '--json']);
  assert.equal(r.status, EXIT.LOCK, `lock conflict must exit ${EXIT.LOCK}: ${r.stdout} ${r.stderr}`);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(t5, '.agents', 'install-manifest.json'), 'utf8')), before);
  assert.equal(fs.existsSync(path.join(t5, '.agents', 'skills', 'locked-remove-skill', 'SKILL.md')), true, 'blocked run must not delete skill files');
});

// ---- 供应链：来源字符白名单 / 损坏 lockfile / --update 回滚 ----

function envWithPath(dir) {
  const env = { ...process.env };
  const key = Object.keys(env).find((k) => /^path$/i.test(k)) || 'PATH';
  env[key] = `${dir}${path.delimiter}${env[key] || ''}`;
  return env;
}

function fakeNpmInstaller() {
  const dir = makeTmp('flow-kit-fake-npm-');
  const script = path.join(dir, 'fake-npm.mjs');
  fs.writeFileSync(script, [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    'const args = process.argv.slice(2);',
    'const spec = args[args.length - 1];',
    "const at = spec.lastIndexOf('@');",
    "const pkg = at > 0 ? spec.slice(0, at) : spec;",
    "const skill = pkg.split('/').pop();",
    "const prefix = args[args.indexOf('--prefix') + 1];",
    "const pkgDir = path.join(prefix, 'node_modules', ...pkg.split('/'));",
    'fs.mkdirSync(pkgDir, { recursive: true });',
    'fs.writeFileSync(path.join(pkgDir, \'package.json\'), \'{"version":"9.9.9"}\');',
    "fs.writeFileSync(path.join(pkgDir, 'SKILL.md'), '---\\nname: ' + skill + '\\ndescription: 假 npm 包\\n---\\n\\n# ' + skill + '\\n\\n正文。\\n');",
    "fs.writeFileSync(new URL('./received.json', import.meta.url), JSON.stringify(args));",
  ].join('\n'));
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(dir, 'npm.cmd'), `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  } else {
    fs.writeFileSync(path.join(dir, 'npm'), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  }
  return dir;
}

test('add-skill rejects shell metacharacters in git and npm specs before spawning', () => {
  const marker = path.join(work, 'injected.txt');
  const payload = `& echo pwn > "${marker}"`;
  const cases = [
    [`https://127.0.0.1:9/x.git ${payload}`, []],
    ['https://127.0.0.1:9/x.git', ['--ref', `main ${payload}`]],
    [`pwn-pkg ${payload}`, []],
  ];
  const offlineEnv = { GIT_TERMINAL_PROMPT: '0', npm_config_offline: 'true' };
  for (const [spec, extra] of cases) {
    const r = cli(target, ['add-skill', spec, ...extra, '--target', target, '--allow-network'], null, offlineEnv);
    assert.equal(r.status, EXIT.USAGE, `${spec}: ${r.stderr || r.stdout}`);
    assert.equal(fs.existsSync(marker), false, `注入载荷被执行：${spec}`);
    assert.match(r.stderr, /不安全字符|格式不受支持/, spec);
  }

  const ok = cli(target, ['add-skill', 'https://127.0.0.1:9/x.git', '--target', target, '--allow-network'], null, offlineEnv);
  assert.match(ok.stderr, /git clone 失败/, '合法 git URL 仍须通过字符校验并进入 clone');
});

test('npm ranges keep their literal ^ and ~ through the Windows shell', () => {
  const bin = fakeNpmInstaller();
  const t6 = installedTarget();
  for (const spec of ['caret-skill@^1.2.3', 'tilde-skill@~9.9.9']) {
    const r = cli(t6, ['add-skill', spec, '--target', t6, '--allow-network', '--json'], null, envWithPath(bin));
    assert.equal(r.status, 0, `${spec}: ${r.stderr || r.stdout}`);
    const received = JSON.parse(fs.readFileSync(path.join(bin, 'received.json'), 'utf8'));
    assert.equal(received[received.length - 1], spec, `npm 收到的参数须原样保留：${spec}`);
    assert.equal(fs.existsSync(path.join(t6, '.agents', 'skills', spec.split('@')[0], 'SKILL.md')), true);
  }

  const rejected = cli(t6, ['add-skill', 'range-skill@>=1.2.3', '--target', t6, '--allow-network'], null, envWithPath(bin));
  assert.equal(rejected.status, EXIT.USAGE, rejected.stderr || rejected.stdout);
  assert.match(rejected.stderr, />= 版本范围.*\^ 或 ~/);
});

test('an existing Windows path ending in .git is copied, a missing one fails clearly', () => {
  const localDir = path.join(work, 'win-local.git');
  fs.mkdirSync(localDir, { recursive: true });
  fs.writeFileSync(path.join(localDir, 'SKILL.md'), '---\nname: win-local\ndescription: 本地 .git 目录\n---\n\n# win-local\n\n正文。\n');
  const ok = cli(target, ['add-skill', localDir, '--target', target, '--json']);
  assert.equal(ok.status, 0, ok.stderr || ok.stdout);
  assert.equal(JSON.parse(ok.stdout).source.type, 'local');

  const missing = path.join(work, 'missing-skill.git');
  const bad = cli(target, ['add-skill', missing, '--target', target]);
  assert.equal(bad.status, EXIT.USAGE, bad.stderr || bad.stdout);
  assert.match(bad.stderr, /本地技能目录不存在/);
});

test('--update and --force keep the installed skill when the replacement fails lint', () => {
  const src = makeSkill(work, 'keep-skill', { description: '第一版' });
  assert.equal(cli(target, ['add-skill', src, '--target', target]).status, 0);
  const dest = path.join(target, '.agents', 'skills', 'keep-skill');
  const before = hashSkillDir(dest);
  const lockBefore = readLock(target).skills['keep-skill'];

  fs.writeFileSync(path.join(src, 'SKILL.md'), '---\nname: keep-skill\n---\n\n# keep-skill\n\n第二版缺 description。\n');
  for (const action of ['--update', '--force']) {
    const r = cli(target, ['add-skill', src, '--target', target, action]);
    assert.equal(r.status, EXIT.CONFLICT, `${action}: ${r.stderr || r.stdout}`);
    assert.match(r.stderr, /description/, action);
    assert.deepEqual(hashSkillDir(dest), before, `${action} 失败后旧版本须保持字节一致`);
    assert.deepEqual(readLock(target).skills['keep-skill'], lockBefore, `${action} 失败后 lockfile 不得记录未准入版本`);
  }
  const stray = fs.readdirSync(path.join(target, '.agents', 'skills')).filter((n) => n.includes('.incoming-'));
  assert.deepEqual(stray, [], '暂存目录须清理');
});

test('a corrupt skills.lock.json fails loudly and is left untouched', () => {
  const t7 = installedTarget();
  const lockFile = path.join(t7, '.agents', 'skills.lock.json');
  const src = makeSkill(work, 'lock-skill', { description: '锁损坏夹具' });

  fs.writeFileSync(lockFile, '{ corrupt', 'utf8');
  const broken = cli(t7, ['add-skill', src, '--target', t7]);
  assert.equal(broken.status, EXIT.TARGET, broken.stderr || broken.stdout);
  assert.match(broken.stderr, /skills\.lock\.json/);
  assert.equal(fs.readFileSync(lockFile, 'utf8'), '{ corrupt', '损坏的 lockfile 不得被改写');
  assert.equal(fs.existsSync(path.join(t7, '.agents', 'skills', 'lock-skill')), false, '不得安装');

  fs.writeFileSync(lockFile, '{"version":1}', 'utf8');
  const lint = cli(t7, ['skills', 'lint', '--target', t7]);
  assert.equal(lint.status, EXIT.TARGET, lint.stderr || lint.stdout);
  assert.equal(fs.readFileSync(lockFile, 'utf8'), '{"version":1}', '结构不合法的 lockfile 不得被改写');
});

test('engine ships guard and execution skills to target project with host pointers', () => {
  for (const name of ['api-contract-guard', 'db-migration-guard', 'tdd-cycle', 'diagnose-and-heal', 'diagnosing-bugs', 'workflow']) {
    const installed = path.join(target, '.agents', 'skills', name, 'SKILL.md');
    assert.equal(fs.existsSync(installed), true, `${name} must be installed in .agents/skills`);
    const content = fs.readFileSync(installed, 'utf8');
    assert.match(content, new RegExp(`^name: ${name}$`, 'm'));
    assert.match(content, /^description: .+/m);

    // 宿主技能面：claude 指针壳
    const pointer = path.join(target, '.claude', 'skills', name, 'SKILL.md');
    assert.equal(fs.existsSync(pointer), true, `${name} must have a host pointer in .claude/skills`);
    assert.match(fs.readFileSync(pointer, 'utf8'), new RegExp(`\\.agents/skills/${name}/SKILL\\.md`));
  }

  const manifest = JSON.parse(fs.readFileSync(path.join(target, '.agents', 'install-manifest.json'), 'utf8'));
  assert.ok(manifest.files['.agents/skills/api-contract-guard/SKILL.md']);
  assert.ok(manifest.files['.agents/skills/db-migration-guard/SKILL.md']);
  assert.ok(manifest.files['.agents/skills/tdd-cycle/SKILL.md']);
  assert.ok(manifest.files['.agents/skills/diagnose-and-heal/SKILL.md']);
  assert.ok(manifest.files['.agents/skills/diagnosing-bugs/SKILL.md']);
  assert.ok(manifest.files['.agents/skills/workflow/SKILL.md']);
});

test('stage loading table keeps Build and Maintain diagnostics aligned', () => {
  const zh = fs.readFileSync(path.join(KIT, 'templates/engine/.agents/commands/new-task.md'), 'utf8');
  const en = fs.readFileSync(path.join(KIT, 'locales/en/overrides/.agents/commands/new-task.md'), 'utf8');
  // dev-tour 属 evolution 包；先按 enterprise + 全能力包解析条件块，再核对装载表。
  for (const [lang, text] of [['zh', zh], ['en', en]]) {
    const rendered = applyDirectives(text, { tier: 'enterprise', packs: [...PACKS] });
    assert.match(rendered, /\| Build \|[^\n]*`diagnosing-bugs`/, `${lang}: Build must load diagnosing-bugs`);
    assert.match(rendered, /\| Build[^\n]*`dev-tour`/, `${lang}: dev-tour must stay on a Build-stage row`);
    assert.match(rendered, /\| Maintain \|[^\n]*`diagnosing-bugs`/, `${lang}: Maintain must load diagnosing-bugs`);
  }
});

test('new-task headline distinguishes per-hop confirmation from L1 batch confirmation', () => {
  const zh = fs.readFileSync(path.join(KIT, 'templates/engine/.agents/commands/new-task.md'), 'utf8');
  const en = fs.readFileSync(path.join(KIT, 'locales/en/overrides/.agents/commands/new-task.md'), 'utf8');
  assert.match(zh, /逐跳迁移确认.*L1 多份首次确认用 `--batch`/);
  assert.match(en, /confirm each transition.*use `--batch` at the first confirmation for multiple L1 documents/i);
  assert.doesNotMatch(zh, /逐份确认/);
  assert.doesNotMatch(en, /confirm each item/i);
});

test('pipeline-run docs use four-stage logical view wording instead of six-stage loop', () => {
  const zhFiles = [
    'templates/engine/.agents/commands/pipeline-run.md',
    'templates/engine/.agents/scripts/pipeline-run.mjs',
    'templates/hosts/claude/commands/wf-pipeline-run.md',
    'templates/hosts/cline/workflows/wf-pipeline-run.md',
    'templates/hosts/codebuddy/commands/wf-pipeline-run.md',
    'templates/hosts/commandcode/commands/wf-pipeline-run.md',
    'templates/hosts/opencode/commands/wf-pipeline-run.md',
    'templates/hosts/qoder/commands/wf-pipeline-run.md',
    'templates/hosts/qwen/commands/wf-pipeline-run.md',
    'templates/hosts/trae/commands/wf-pipeline-run.md',
  ];
  const enFiles = [
    'locales/en/overrides/.agents/commands/pipeline-run.md',
    'locales/en/overrides/.claude/commands/wf-pipeline-run.md',
    'locales/en/overrides/.cline/workflows/wf-pipeline-run.md',
    'locales/en/overrides/.codebuddy/commands/wf-pipeline-run.md',
    'locales/en/overrides/.commandcode/commands/wf-pipeline-run.md',
    'locales/en/overrides/.opencode/commands/wf-pipeline-run.md',
    'locales/en/overrides/.qoder/commands/wf-pipeline-run.md',
    'locales/en/overrides/.qwen/commands/wf-pipeline-run.md',
    'locales/en/overrides/.trae/commands/wf-pipeline-run.md',
    'tools/make-en-host-overrides.mjs',
  ];
  for (const rel of zhFiles) assert.doesNotMatch(fs.readFileSync(path.join(KIT, rel), 'utf8'), /六阶段闭环/, rel);
  for (const rel of enFiles) assert.doesNotMatch(fs.readFileSync(path.join(KIT, rel), 'utf8'), /six-stage (?:closed )?loop/, rel);
  assert.match(fs.readFileSync(path.join(KIT, zhFiles[0]), 'utf8'), /四阶段逻辑视图与内部状态机/);
  assert.match(fs.readFileSync(path.join(KIT, enFiles[0]), 'utf8'), /four-stage logical view backed by an internal state machine/);
});

test('workflow README documents the L1 ledger-backed close-out', () => {
  const zh = fs.readFileSync(path.join(KIT, 'templates/scaffold/workflow/README.md'), 'utf8');
  const en = fs.readFileSync(path.join(KIT, 'locales/en/overrides/workflow/README.md'), 'utf8');
  assert.match(zh, /L1 普通需求：`approved` 由确认台账留痕、无需中间提交；代码 \+ plan\(done\) \+ 确认分片 \+ verify 凭证可同一笔提交/);
  assert.match(en, /ordinary L1 requirements: the approved state is kept in the confirmation ledger, so no intermediate commit is needed; code \+ plan\(done\) \+ confirmation shard \+ verify evidence can land in one commit/i);
});

test('pause-safely reuses the session-resume handoff template', () => {
  const resume = fs.readFileSync(path.join(KIT, 'templates/engine/.agents/skills/session-resume/SKILL.md'), 'utf8');
  const pause = fs.readFileSync(path.join(KIT, 'templates/engine/.agents/skills/pause-safely/SKILL.md'), 'utf8');
  assert.match(resume, /证据指针：/);
  assert.match(resume, /进程：/);
  assert.match(pause, /session-resume\/SKILL\.md` §4/);
  assert.doesNotMatch(pause, /\*\*现场\*\*：/);
});

test('diagnosing-bugs ships a cross-platform HITL loop template', () => {
  const script = path.join(KIT, 'templates/engine/.agents/skills/diagnosing-bugs/scripts/hitl-loop.template.mjs');
  assert.equal(fs.existsSync(script), true);
  const content = fs.readFileSync(script, 'utf8');
  assert.match(content, /from 'node:readline'/);
  assert.match(content, /EDIT BELOW/);
  assert.match(content, /EDIT ABOVE/);
});


test('lintSkillDir counts the description budget in code points (emoji at the limit passes)', () => {
  const work = makeTmp('flow-kit-skill-emoji-');
  const dir = makeSkill(work, 'emoji-skill');
  // 300 个码点（含代理对 emoji）：UTF-16 length 会虚计成 >300 而误拦。
  const units = '🎉'.repeat(DESCRIPTION_BUDGET);
  assert.ok(units.length > DESCRIPTION_BUDGET);
  let fm = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
  fm = fm.replace('description: 测试用技能', `description: ${units}`);
  fs.writeFileSync(path.join(dir, 'SKILL.md'), fm);
  const res = lintSkillDir(dir, { expectName: 'emoji-skill' });
  assert.equal(res.errors.some((e) => /description 超出预算/.test(e)), false, JSON.stringify(res.errors));

  const over = '🎉'.repeat(DESCRIPTION_BUDGET + 1);
  fs.writeFileSync(path.join(dir, 'SKILL.md'), fm.replace(units, over));
  const res2 = lintSkillDir(dir, { expectName: 'emoji-skill' });
  assert.ok(res2.errors.some((e) => /description 超出预算/.test(e)));
});

test('quoteWinArg wraps whitespace args with cmd double quotes and doubles embedded quotes', () => {
  assert.equal(quoteWinArg('plain'), 'plain');
  assert.equal(quoteWinArg('C:\\Temp Dir\\kit'), '"C:\\Temp Dir\\kit"');
  assert.equal(quoteWinArg('a b"c'), '"a b""c"');
});

test('remove-skill cleans skill dir and host pointers even when the lock/manifest entry is gone', () => {
  const target = installedTarget();
  const work = makeTmp('flow-kit-skill-orphan-');
  const src = makeSkill(work, 'orphan-skill');
  assert.equal(cli(target, ['add-skill', src, '--target', target, '--json']).status, 0);
  assert.equal(fs.existsSync(path.join(target, '.claude', 'skills', 'orphan-skill')), true);

  // 条目丢失：lock 与 manifest.skills 都被清掉，只剩磁盘文件与指针目录。
  const lock = readLock(target);
  delete lock.skills['orphan-skill'];
  writeLock(target, lock);
  const manifestPath = path.join(target, '.agents', 'install-manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  delete manifest.skills['orphan-skill'];
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

  const r = cli(target, ['remove-skill', 'orphan-skill', '--target', target, '--json']);
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.equal(fs.existsSync(path.join(target, '.agents', 'skills', 'orphan-skill')), false);
  assert.equal(fs.existsSync(path.join(target, '.claude', 'skills', 'orphan-skill')), false);
});

test('remove-skill compares host pointers with manifest text hash, not raw bytes', () => {
  const target = installedTarget();
  const work = makeTmp('flow-kit-skill-hash-');
  const src = makeSkill(work, 'hash-skill');
  assert.equal(cli(target, ['add-skill', src, '--target', target, '--json']).status, 0);

  const manifest = JSON.parse(fs.readFileSync(path.join(target, '.agents', 'install-manifest.json'), 'utf8'));
  const pointerRel = '.claude/skills/hash-skill/SKILL.md';
  const expected = manifest.files[pointerRel];
  assert.ok(expected, 'pointer registered in manifest.files');
  // 指针文本经 sha256Text（CRLF 归一）记录；CRLF 检出时原始字节哈希必然不等。
  assert.equal(expected, sha256Text(fs.readFileSync(path.join(target, pointerRel))));

  const r = cli(target, ['remove-skill', 'hash-skill', '--target', target, '--json']);
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.equal(fs.existsSync(path.join(target, '.claude', 'skills', 'hash-skill')), false);
});

test('remove-skill rejects traversal skill names before any fs access', () => {
  const target = installedTarget();
  fs.mkdirSync(path.join(target, '.agents', 'skills', 'demo'), { recursive: true });
  fs.writeFileSync(path.join(target, '.agents', 'skills', 'demo', 'keep.txt'), 'x\n');
  for (const bad of ['..', '../sibling', 'a/b', 'a\\b', '.git']) {
    const r = cli(target, ['remove-skill', bad, '--target', target, '--json']);
    assert.equal(r.status, EXIT.USAGE, `name=${bad} must be rejected`);
  }
  assert.equal(fs.existsSync(path.join(target, '.agents', 'skills', 'demo', 'keep.txt')), true);
});

test('remove-skill refuses un-manifested disk skill without --force and removes it with --force', () => {
  const target = installedTarget();
  const dir = path.join(target, '.agents', 'skills', 'stray-skill');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: stray-skill\ndescription: 手放技能\n---\n');

  const denied = cli(target, ['remove-skill', 'stray-skill', '--target', target, '--json']);
  assert.equal(denied.status, EXIT.USAGE, denied.stderr || denied.stdout);
  assert.match(denied.stderr, /拒绝删除/);
  assert.equal(fs.existsSync(path.join(dir, 'SKILL.md')), true, 'un-managed files must survive');

  const forced = cli(target, ['remove-skill', 'stray-skill', '--target', target, '--force', '--json']);
  assert.equal(forced.status, 0, forced.stderr || forced.stdout);
  assert.equal(fs.existsSync(dir), false);
});

test('add-skill warns on stderr when SKILL.md name mismatches the source directory', () => {
  const target = installedTarget();
  const work = makeTmp('flow-kit-skill-meta-');
  const src = makeSkill(work, 'dir-name');
  const file = path.join(src, 'SKILL.md');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('name: dir-name', 'name: meta-name'));

  const r = cli(target, ['add-skill', src, '--target', target, '--json']);
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.match(r.stderr, /name「meta-name」与来源目录「dir-name」不一致/);
  assert.equal(fs.existsSync(path.join(target, '.agents', 'skills', 'meta-name')), true);
  assert.equal(JSON.parse(r.stdout).name, 'meta-name');
});
