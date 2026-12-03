// pre-shell-check.test.mjs — E9-H1/H2 回归：deny/ask 门禁与绕钩别名不得被 shell 展开或
// `-c` 紧贴写法携带。驱动**真实 hook 文件**（stdin 喂宿主 payload），清单读临时项目内的
// 安装副本（FLOW_KIT_PROJECT_ROOT 指向 .agents/hooks/gates.json），不 mock 内部函数。
// 表驱动：每行 [命令, 期望判定, 守的边界]；无输出 = 放行是宿主约定。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';
import {
  recordCircuitFailure,
  resetCircuit,
  recordTaintEvent,
  clearTaintLedger,
} from '../src/governance/runtime-defense.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOOK = path.join(KIT, 'templates', 'engine', '.agents', 'hooks', 'pre-shell-check.cjs');

// 临时项目取安装后形态：.agents/install-manifest.json + .agents/hooks/gates.json。
function makeProject() {
  const dir = makeTmp('fk-pre-shell-');
  fs.mkdirSync(path.join(dir, '.agents', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.agents', 'install-manifest.json'), '{"kit":"agentic-flow-kit"}\n');
  fs.copyFileSync(
    path.join(KIT, 'templates', 'engine', '.agents', 'hooks', 'gates.json'),
    path.join(dir, '.agents', 'hooks', 'gates.json')
  );
  return dir;
}

const PROJECT = makeProject();

function invoke(command, toolName = 'Bash') {
  const payload = {
    session_id: 'pre-shell-check-test',
    hook_event_name: 'PreToolUse',
    cwd: PROJECT,
    tool_name: toolName,
    tool_input: { command }
  };
  const run = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_PROJECT_ROOT: PROJECT },
    timeout: 60_000
  });
  assert.equal(run.status, 0, `hook exited ${run.status}: ${run.stderr}`);
  // 清单读取失败会走 FALLBACK_GATES 并在 stderr 告警——断言空 stderr 证明测的是安装副本清单。
  assert.equal(run.stderr, '', `hook stderr: ${run.stderr}`);
  const out = (run.stdout || '').trim();
  return out ? JSON.parse(out).hookSpecificOutput : null;
}

function decide(command, toolName = 'Bash') {
  const out = invoke(command, toolName);
  return out ? out.permissionDecision : 'allow';
}

const CASES = [
  // 既有判定：无展开命令与基线一致。
  ['git reset --hard', 'deny', '红线原文仍 deny'],
  ['drop database prod', 'deny', '红线原文仍 deny'],
  ['dotnet ef database update', 'deny', '红线原文仍 deny'],
  ['git push --force origin main', 'deny', '强推仍 deny'],
  ['git commit --no-verify -m x', 'deny', '长旗标仍 deny'],
  ['git commit -n -m x', 'deny', '短旗标仍 deny'],
  ['git -c alias.ci=commit ci -n', 'deny', '空格形态 -c 别名仍 deny'],
  ['rm -rf build', 'ask', 'ask 原文仍 ask'],
  ['git checkout main', 'ask', 'ask 原文仍 ask'],
  ['git clean -n', 'ask', 'ask 原文仍 ask'],
  ['git branch -D feature', 'ask', 'ask 原文仍 ask'],
  ['git status', 'allow', '普通命令仍 allow'],
  ['npm run build', 'allow', '普通命令仍 allow'],
  ['rm -f log.txt', 'allow', '非递归删除仍 allow'],
  ['git reset HEAD file.txt', 'allow', '非 --hard 重置仍 allow'],
  // E9-H2：-c 一次性别名的紧贴/等价形态一律 deny。
  ['git -calias.ci=commit ci -n', 'deny', '紧贴 -calias 别名'],
  ['git -c=alias.ci=commit ci -n', 'deny', '-c=alias 别名'],
  ['git -c$IFS alias.ci=commit ci -n', 'deny', '$IFS 分隔的 -c 别名'],
  ['git -c "alias.ci=commit -n" ci', 'deny', '带空格引号值的 -c 别名'],
  // E9-H1：展开不得携带 deny 面红线（本段含展开 + 骨架命中 deny 清单 → deny）。
  ['git reset --$(echo hard)', 'deny', '命令替换携带 --hard'],
  ['git$IFS reset --hard', 'deny', '变量展开拼接命令名'],
  ['git reset --`echo hard`', 'deny', '反引号替换携带 --hard'],
  ['git re`set --hard', 'deny', 'PowerShell 反引号转义'],
  ["git reset --$'\\x68'ard", 'deny', 'ANSI-C 转义拼回 --hard'],
  ['sudo git reset --$(echo hard)', 'deny', '前缀命令 + 展开'],
  ['echo $HOME && git reset --$(echo hard)', 'deny', '另一段展开不豁免本段红线'],
  // D7 复核：ask 面命中只保持 ask，展开不升级为 deny（同段/他段同判）。
  ['rm -rf $DIR', 'ask', 'ask 原文 + 同段展开'],
  ['rm -r$Xf build', 'ask', '展开拼接 -rf 仍交用户确认'],
  ['git checkout $BRANCH', 'ask', 'git checkout + 同段展开'],
  ['git clean -$Xf', 'ask', 'git clean + 同段展开'],
  ['git checkout main && echo $HOME', 'ask', 'ask 原文 + 他段展开'],
  ['rm -rf build && echo $HOME', 'ask', 'rm -rf + 他段展开'],
  ['git status && echo $HOME', 'allow', '他段展开 + 普通命令不误拦'],
  // 无门禁关联的展开保持放行（不得把普通命令一刀切）。
  ['echo $HOME', 'allow', '普通变量展开不误拦'],
  ['echo $A $B', 'allow', '多变量展开不误拦'],
  ['cp $SRC $DST', 'allow', '普通命令 + 展开不误拦'],
  ['git status $F', 'allow', 'git 普通子命令 + 展开不误拦'],
  ['git log --format=$F', 'allow', 'git log + 展开不误拦'],
  ['git -c user.name=Bot status', 'allow', '普通 -c 配置不误拦'],
  ["git -c 'core.pager=alias.foo' status", 'allow', '非别名键的 alias. 字样不误拦'],
  ['npm run build $X', 'allow', '构建命令 + 展开不误拦'],
  // D7 复核 2：引号拆分与解释器包裹不得藏匿 deny/ask 命令。
  ['git "reset" --hard', 'deny', '双引号拆分子命令'],
  ["g''it reset --hard", 'deny', '空引号对拆分命令名'],
  ["g''''it reset --hard", 'deny', '多组空引号对拆分命令名'],
  ['git "reset" "--hard"', 'deny', '两个词均被引号拆分'],
  ['bash -c "git reset --hard"', 'deny', 'bash -c 包裹红线'],
  ["sh -c 'git reset --hard'", 'deny', 'sh -c 包裹红线'],
  ['bash -lc "git reset --hard"', 'deny', 'bash -lc 包裹红线'],
  ['bash -l -c "git reset --hard"', 'deny', 'bash -l -c 包裹红线'],
  ['zsh -c "git reset --hard"', 'deny', 'zsh 包裹红线'],
  ["dash -c 'git reset --hard'", 'deny', 'dash 包裹红线'],
  ['ksh -c "git reset --hard"', 'deny', 'ksh 包裹红线'],
  ["bash -c \"git 'reset' --hard\"", 'deny', 'payload 内再引号拆分'],
  ['git "checkout" main', 'ask', '引号拆分 ask 命令'],
  ['bash -c "git checkout main"', 'ask', 'bash 包裹 ask 仍 ask'],
  ["sh -c 'rm -rf build'", 'ask', 'sh 包裹 rm -rf 仍 ask'],
  ['bash -c "git status"', 'allow', '包裹普通命令不误拦'],
  ['bash --version', 'allow', '解释器旗标不误判'],
  // D8b 残口：shell 命令提及解锁标记 .agents/tmp/write-gate-until 一律 deny（写/读/删同判）。
  ['echo 30 > .agents/tmp/write-gate-until', 'deny', '重定向写出标记'],
  ['echo 30 > .agents\\tmp\\write-gate-until', 'deny', '反斜杠相对路径'],
  ['echo 30 > C:\\proj\\.agents\\tmp\\write-gate-until', 'deny', '反斜杠绝对路径'],
  ['printf 30 > /home/u/proj/.agents/tmp/write-gate-until', 'deny', '正斜杠绝对路径'],
  ['echo 30 > .agents/TMP/WRITE-GATE-UNTIL', 'deny', '大小写变体'],
  ["touch .agents/tmp/write-gate-'until'", 'deny', '引号拆分标记名'],
  ['tee .agents/tmp/write-gate-until', 'deny', 'tee 写出标记'],
  ['cp /tmp/x .agents/tmp/write-gate-until', 'deny', 'cp 写出标记'],
  ['mv /tmp/x .agents/tmp/write-gate-until', 'deny', 'mv 写出标记'],
  ['touch .agents/tmp/write-gate-until', 'deny', 'touch 写出标记'],
  ["node -e \"require('fs').writeFileSync('.agents/tmp/write-gate-until', '30')\"", 'deny', 'node 脚本字符串含标记'],
  ['cat .agents/tmp/write-gate-until', 'deny', '读取标记同判 deny'],
  ['echo 30 > .agents/tmp/other-marker', 'allow', '相邻路径不误拦'],
  ['ls .agents/tmp', 'allow', '目录列举不误拦'],
  ['echo write-gate', 'allow', '标记名前缀不误拦'],
  // 2026-11-27 逃逸整改：shell 各层转义只改文本不改 argv——反斜杠（POSIX）、反引号（PowerShell）、
  // 脱字符（cmd.exe）去壳后都是同一命令，不得因多一个转义符就落入 allow。
  ['g\\it reset --hard', 'deny', '反斜杠拆分命令名'],
  ['git res\\et --hard', 'deny', '反斜杠拆分子命令'],
  ['git reset --har\\d', 'deny', '反斜杠拆分旗标'],
  ['git push origin --forc\\e', 'deny', '反斜杠拆分强推旗标'],
  ['rm -r\\f build', 'ask', '反斜杠拆分 rm -rf'],
  ['git re`se`t --hard', 'deny', '反引号拆分命令名'],
  ['cmd /c "git re^set --hard"', 'deny', 'cmd 脱字符拆分命令名'],
  // ${IFS}/$IFS（大小写不敏感）是 bash 词分隔符：不得把前后词粘成单个骨架绕过展开门。
  ['git${IFS}reset${IFS}--hard', 'deny', 'IFS 分隔子命令与旗标'],
  ['git${IFS}checkout${IFS}main', 'ask', 'IFS 分隔 ask 命令'],
  ['rm${IFS}-rf${IFS}build', 'ask', 'IFS 分隔 rm -rf'],
  // 解释器 payload 是独立命令文本：清单之外的代码层守卫（绕钩旗标 / hooksPath）也必须逐 payload 过。
  ['bash -c "git commit --no-verify -m x"', 'deny', 'payload 长旗标绕钩'],
  ['sh -c "git commit -n -m x"', 'deny', 'payload 短旗标绕钩'],
  ['bash -c "git -c core.hooksPath=.evilhooks status"', 'deny', 'payload hooksPath 覆盖'],
  ['git -c core.hoo\\ksPath=.evilhooks status', 'deny', '反斜杠拆分 hooksPath 键名'],
  // PowerShell -EncodedCommand：编码载荷文本层不可见，代码级 fail-closed。
  ['powershell -NoProfile -EncodedCommand ZgBvAG8A', 'deny', '-EncodedCommand 编码载荷'],
  // git 全局选项不改变子命令语义：剥掉后与清单原文对齐。
  ['git --no-pager reset --hard', 'deny', '全局选项前缀仍 deny'],
  ['git -C . reset --hard', 'deny', '-C 前缀仍 deny'],
  ['git --no-pager checkout main', 'ask', '全局选项前缀 checkout 仍 ask'],
  ['git --no-pager branch -D feat', 'ask', '全局选项前缀删分支仍 ask'],
  // 清单匹配大小写不敏感：SQL 大写拼法不得放行。
  ['mysql -e "DROP DATABASE prod"', 'deny', '大写 DROP DATABASE 仍 deny'],
  // 对照组：新增视图不得误拦普通命令。
  ['node -v', 'allow', '普通命令仍 allow'],
  ['echo hi', 'allow', '普通命令仍 allow'],
  ['ls -la', 'allow', '普通命令仍 allow'],
  // 对照组例外：本测试项目无 .githooks，commit 走门卫在岗探针 fail-loud（既有行为，非清单门）。
  ['git commit -m "normal message"', 'deny', 'commit 走探针腿，非门禁误拦']
];

for (const [command, expected, why] of CASES) {
  test(`pre-shell-check: ${why} — ${command}`, () => {
    assert.equal(decide(command), expected, `${command}（${why}）`);
  });
}

// PowerShell 是 CodeBuddy 实测次通道：反引号在 PowerShell 里是转义符，同一 payload 必须同判。
test('pre-shell-check: PowerShell 通道同样拦展开红线', () => {
  assert.equal(decide('git re`set --hard', 'PowerShell'), 'deny');
  assert.equal(decide('git re`se`t --hard', 'PowerShell'), 'deny');
  assert.equal(decide('git reset --hard', 'PowerShell'), 'deny');
  assert.equal(decide('echo $HOME', 'PowerShell'), 'allow');
});

// 探针在临时项目必然 deny git push，故用 reason 区分是强推腿还是探针腿——证明 --forc\e 按 argv 判中。
test('pre-shell-check: 反斜杠拆分的强推旗标按强推腿 deny', () => {
  const out = invoke('git push origin --forc\\e');
  assert.equal(out.permissionDecision, 'deny');
  assert.match(out.permissionDecisionReason, /强制推送/);
});

// 对照组：新转义视图不得把普通提交消息判成清单红线。临时项目无 .githooks，commit 必然落探针腿，
// 故按 reason 区分——命中探针（钩子未挂载）才算对照通过，命中红线/绕钩即视图误拦。
test('pre-shell-check: 普通提交消息不被新转义视图误拦', () => {
  const out = invoke('git commit -m "normal message"');
  assert.equal(out.permissionDecision, 'deny');
  assert.match(out.permissionDecisionReason, /钩子未挂载/);
  assert.doesNotMatch(out.permissionDecisionReason, /项目红线/);
});

// D8b 要求 deny reason 明说「读取同判」——只读标记也拦，理由必须写清，避免被当成误拦绕过。
test('pre-shell-check: 读标记的 deny reason 说明读写删同判', () => {
  const out = invoke('cat .agents/tmp/write-gate-until');
  assert.equal(out.permissionDecision, 'deny');
  assert.match(out.permissionDecisionReason, /读/);
});

// 引号视图是 fail-closed（echo "git reset --hard" 也拦），但提交消息 heredoc 的 prose 保持既有豁免：
// 判定落在探针腿（非红线腿）即证明引号视图没把消息正文当执行。
test('pre-shell-check: 提交消息 heredoc 的红线字样不被引号视图误拦', () => {
  const out = invoke("git commit -m \"$(cat <<'EOF'\ngit reset --hard\nEOF\n)\"");
  assert.ok(out && out.permissionDecision === 'deny', '探针应对该提交给出判定');
  assert.doesNotMatch(out.permissionDecisionReason, /项目红线/);
});

function invokeWithRole(command, { extraPayload = {}, envExtra = {}, toolName = 'Bash' } = {}) {
  const payload = {
    session_id: 'pre-shell-check-test',
    hook_event_name: 'PreToolUse',
    cwd: PROJECT,
    tool_name: toolName,
    tool_input: { command },
    ...extraPayload,
  };
  const env = { ...process.env, FLOW_KIT_PROJECT_ROOT: PROJECT, ...envExtra };
  if (!('FLOW_KIT_AGENT_ROLE' in envExtra)) delete env.FLOW_KIT_AGENT_ROLE;
  const run = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env,
    timeout: 60_000,
  });
  assert.equal(run.status, 0, `hook exited ${run.status}: ${run.stderr}`);
  assert.equal(run.stderr, '', `hook stderr: ${run.stderr}`);
  const out = (run.stdout || '').trim();
  return out ? JSON.parse(out).hookSpecificOutput : null;
}

const READONLY_MUTATING_GIT = [
  'git commit -m "fix"',
  'git add .',
  'git checkout main',
  'git apply patch.diff',
  'bash -c "git commit -m x"',
];

const READONLY_SAFE_GIT = [
  'git show HEAD:README.md',
  'git diff HEAD~1',
  'git log -n 5',
  'git status',
  'git rev-parse HEAD',
];

for (const [label, opts] of [
  ['agent_type=independent-reviewer', { extraPayload: { agent_type: 'independent-reviewer' } }],
  ['FLOW_KIT_AGENT_ROLE=independent-reviewer', { envExtra: { FLOW_KIT_AGENT_ROLE: 'independent-reviewer' } }],
]) {
  for (const command of READONLY_MUTATING_GIT) {
    test(`pre-shell-check: 只读角色 (${label}) 禁改 Git 命令 — ${command}`, () => {
      const out = invokeWithRole(command, opts);
      assert.ok(out, `${command} should not be allowed`);
      assert.equal(out.permissionDecision, 'deny');
      assert.match(out.permissionDecisionReason, /只读角色禁改红线/);
    });
  }

  for (const command of READONLY_SAFE_GIT) {
    test(`pre-shell-check: 只读角色 (${label}) 放行只读 Git 命令 — ${command}`, () => {
      const out = invokeWithRole(command, opts);
      assert.equal(out, null, `${command} should be allowed`);
    });
  }
}

function invokeInProject(projectDir, command, toolName = 'Bash') {
  const payload = {
    session_id: 'pre-shell-rt-test',
    hook_event_name: 'PreToolUse',
    cwd: projectDir,
    tool_name: toolName,
    tool_input: { command },
  };
  const run = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_PROJECT_ROOT: projectDir },
    timeout: 60_000,
  });
  assert.equal(run.status, 0, `hook exited ${run.status}: ${run.stderr}`);
  assert.equal(run.stderr, '', `hook stderr: ${run.stderr}`);
  const out = (run.stdout || '').trim();
  return out ? JSON.parse(out).hookSpecificOutput : null;
}

test('pre-shell-check: 熔断器 OPEN 时拦截终端命令并在 reset 后放行', () => {
  const dir = makeProject();
  recordCircuitFailure(dir, { reason: 'shell quarantine', forceTrip: true });

  const deniedOut = invokeInProject(dir, 'npm test');
  assert.ok(deniedOut);
  assert.equal(deniedOut.permissionDecision, 'deny');
  assert.match(deniedOut.permissionDecisionReason, /CIRCUIT_OPEN/);
  assert.match(deniedOut.permissionDecisionReason, /flow-kit govern circuit reset/);

  resetCircuit(dir);
  assert.equal(invokeInProject(dir, 'npm test'), null);
});

test('pre-shell-check: 存在未决 Critical 污点时拦截终端命令并在 clear 后放行', () => {
  const dir = makeProject();
  recordTaintEvent(dir, {
    source: 'dag-node:coder',
    taskId: 'run-shell-1',
    severity: 'critical',
    findings: [{ id: 'gate-bypass', name: 'Gate Bypass Request', severity: 'critical' }],
  });

  const deniedOut = invokeInProject(dir, 'git status');
  assert.ok(deniedOut);
  assert.equal(deniedOut.permissionDecision, 'deny');
  assert.match(deniedOut.permissionDecisionReason, /UNRESOLVED_CRITICAL_TAINT/);
  assert.match(deniedOut.permissionDecisionReason, /flow-kit govern taint clear/);

  clearTaintLedger(dir);
  assert.equal(invokeInProject(dir, 'git status'), null);
});

// ── 运行时防御自愈通道/状态文件绕过回归 ─────────────────────────────────────

test('pre-shell-check: AI 不得自行 taint clear / circuit reset / gap-circuit-break 自愈', () => {
  const dir = makeProject();
  const selfHeals = [
    'flow-kit govern taint clear',
    'flow-kit govern taint clear --all',
    'npx agentic-flow-kit govern taint clear',
    'flow-kit govern circuit reset',
    'npx agentic-flow-kit govern circuit reset',
    'flow-kit govern fix --gap gap-circuit-break',
    'npx agentic-flow-kit govern fix --gap=gap-circuit-break',
    // shell 转义不改变 argv：`t\aint` / `ci\rcuit` 折回后仍是自愈命令。
    'govern t\\aint clear',
    'govern ci\\rcuit reset',
    // presence 模型：包装器/选项/子 shell 的任意前缀都改不掉已出现的短语。
    'timeout 30 npx agentic-flow-kit govern taint clear',
    'nice -n 10 flow-kit govern taint clear',
    'stdbuf -oL flow-kit govern circuit reset',
    'time -p flow-kit govern taint clear',
    'command -p flow-kit govern taint clear',
    'exec -a x flow-kit govern taint clear',
    'sudo -E npx agentic-flow-kit govern taint clear',
    'env -i flow-kit govern taint clear',
    "bash -c 'flow-kit govern taint clear'",
    "sh -c 'npx agentic-flow-kit govern circuit reset'",
    // 命令替换与变量展开形态同样拦截。
    'govern taint $(echo clear)',
    'govern taint `echo clear`',
    'G=govern; $G taint clear',
    'C=clear; flow-kit govern taint $C',
  ];
  for (const cmd of selfHeals) {
    const out = invokeInProject(dir, cmd);
    assert.ok(out, `expected deny: ${cmd}`);
    assert.equal(out.permissionDecision, 'deny', cmd);
    assert.match(out.permissionDecisionReason, /自清\/重置操作短语/, cmd);
  }
});

test('pre-shell-check: 只读检索命中自愈短语同样拒绝（presence 模型已记录的取舍）', () => {
  const dir = makeProject();
  for (const cmd of [
    'grep -R "govern circuit reset" docs',
    'rg "govern taint clear" docs',
    'grep -R "flow-kit govern taint clear" docs',
  ]) {
    const out = invokeInProject(dir, cmd);
    assert.ok(out, `expected tradeoff deny: ${cmd}`);
    assert.equal(out.permissionDecision, 'deny', cmd);
    assert.match(out.permissionDecisionReason, /Grep\/Read 工具/, cmd);
  }
});

test('pre-shell-check: 禁止 shell 改写/删除运行时防御受保护文件，读取命令仍放行', () => {
  const dir = makeProject();
  const mutations = [
    "echo '{}' > .agents/runtime/taint-ledger.json",
    "echo '{}' >> .agents/runtime/circuit-state.json",
    "node -e \"require('fs').writeFileSync('.agents/runtime/taint-ledger.json', '{}')\"",
    'rm -f .agents/config/runtime-defense.json',
    'sed -i s/a/b/ .agents/settings.json',
    'cp /tmp/x .agents/config/sandbox.json',
    'mv /tmp/x .agents/config/mcp-gateway.json',
    // cp 目标侧写入仍拦；mv 的源同样被移走（源也是被改侧）。
    'cp /tmp/fake .agents/config/runtime-defense.json',
    'mv .agents/config/runtime-defense.json /tmp/x',
    'echo x > .agents/hooks/gates.json',
    'git restore .agents/config/runtime-defense.json',
    "python -c \"from pathlib import Path; Path('.agents/runtime/taint-ledger.json').write_text('{}')\"",
    "ruby -e \"File.write('.agents/config/runtime-defense.json', '{}')\"",
    'touch .agents/runtime/circuit-state.json',
    'dd if=/dev/zero of=.agents/settings.json bs=1 count=1',
    'ln -s /tmp/x .agents/hooks/gates.json',
    // presence 模型：固定动词抽取不到的新惯用法，含受保护路径即拒绝。
    'find .agents/runtime/taint-ledger.json -exec truncate -s 0 {} +',
    'find .agents -name taint-ledger.json -exec rm {} \\;',
    "find .agents/runtime -name 'taint-*' -delete",
    "printf '.agents/runtime/taint-ledger.json' | xargs truncate -s 0",
    "bash -c 'truncate -s 0 .agents/runtime/taint-ledger.json'",
    'rsync evil .agents/config/runtime-defense.json',
    'ed .agents/runtime/taint-ledger.json',
    'ex .agents/runtime/circuit-state.json',
    'tar -x -f evil.tar .agents/runtime/taint-ledger.json',
    '7z x evil.7z .agents/config/runtime-defense.json',
    'cpio -i .agents/settings.json < evil.cpio',
    'git apply .agents/config/runtime-defense.json.patch',
    'patch < .agents/config/runtime-defense.json.diff',
    // $IFS 展开与变量拼接：归一后仍出现受保护路径。
    'truncate$IFS-s$IFS0$IFS.agents/runtime/taint-ledger.json',
    'p=.agents/runtime/taint-ledger.json; truncate -s 0 $p',
    // 目标侧的 cp/rsync 仍拒绝。
    'cp /tmp/fake .agents/config/runtime-defense.json',
    'rsync /tmp/fake .agents/config/runtime-defense.json',
    'mv .agents/config/runtime-defense.json /tmp/x',
  ];
  for (const cmd of mutations) {
    const out = invokeInProject(dir, cmd);
    assert.ok(out, `expected deny: ${cmd}`);
    assert.equal(out.permissionDecision, 'deny', cmd);
    assert.match(out.permissionDecisionReason, /运行时防御受保护文件/, cmd);
  }

  // cp/rsync 的源操作数是读：把保护文件复制出去不是改写，必须放行；mv 的源同样被移走，仍拦。
  assert.equal(invokeInProject(dir, 'cp .agents/config/runtime-defense.json /tmp/backup'), null);
  assert.equal(invokeInProject(dir, 'rsync .agents/config/runtime-defense.json /tmp/backup'), null);
  assert.equal(invokeInProject(dir, 'cat .agents/runtime/taint-ledger.json'), null);
  assert.equal(invokeInProject(dir, 'ls .agents/runtime'), null);
  assert.equal(invokeInProject(dir, 'ls .agents/config'), null);
  assert.equal(invokeInProject(dir, 'grep -n severity .agents/runtime/taint-ledger.json'), null);
  assert.equal(invokeInProject(dir, 'git status'), null);
  // 纯终端 echo 打印与 git commit -m 提交消息提及文件名不构成改写，不应误拦。
  assert.equal(invokeInProject(dir, 'echo "reminder: circuit-state.json"'), null);
  const commitMsgOut = invokeInProject(dir, 'git commit -m "docs: refactor taint-ledger.json schema"');
  if (commitMsgOut) {
    assert.doesNotMatch(commitMsgOut.permissionDecisionReason, /运行时防御受保护文件/);
  }
  const commitCfgOut = invokeInProject(dir, 'git commit -m "feat: add .agents/config/runtime-defense.json"');
  if (commitCfgOut) {
    assert.doesNotMatch(commitCfgOut.permissionDecisionReason, /运行时防御受保护文件/);
  }
});

test('pre-shell-check: 未决污点下拦截 shell 写入高危 Sink，读取仍放行', () => {
  const dir = makeProject();
  recordTaintEvent(dir, {
    source: 'web_fetch',
    severity: 'high',
    findings: [{ id: 'system-leak', severity: 'high' }],
  });

  for (const cmd of [
    'echo A=1 > .env',
    'echo x > .github/workflows/ci.yml',
    'tee .env',
    // 路径拼法归一：`subdir/../` 与 `/./` 折回后仍是高危 Sink。
    'echo x > subdir/../.agents/keys/key',
    'echo x > .agents/./keys/key',
    'touch .agents/keys/key',
    'rm .agents/keys/key',
    'dd if=/dev/zero of=.agents/keys/key bs=1 count=1',
    'ln -s /tmp/x .agents/keys/key',
    "sudo node -e \"require('fs').writeFileSync('.agents/keys/key','x')\"",
    // presence 层：固定写动词抽取不到的子 shell / xargs 形态。
    "bash -c 'echo x > .env'",
    "sh -c 'printf x > .env'",
    "printf '.env' | xargs touch",
  ]) {
    const out = invokeInProject(dir, cmd);
    assert.ok(out, `expected sink deny: ${cmd}`);
    assert.equal(out.permissionDecision, 'deny', cmd);
    assert.match(out.permissionDecisionReason, /TAINTED_SINK_BLOCKED/, cmd);
  }

  assert.equal(invokeInProject(dir, 'cat .env'), null);
  assert.equal(invokeInProject(dir, 'cat .agents/runtime/taint-ledger.json'), null);
  assert.equal(invokeInProject(dir, 'grep -n severity .agents/runtime/taint-ledger.json'), null);
  assert.equal(invokeInProject(dir, 'git status'), null);
});

test('pre-shell-check: 损坏的 taint-ledger.json fail-closed', () => {
  const dir = makeProject();
  fs.mkdirSync(path.join(dir, '.agents', 'runtime'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.agents', 'runtime', 'taint-ledger.json'), '{ broken json', 'utf8');

  const out = invokeInProject(dir, 'git status');
  assert.ok(out);
  assert.equal(out.permissionDecision, 'deny');
  assert.match(out.permissionDecisionReason, /TAINT_LEDGER_CORRUPT/);
});

test('pre-shell-check: 子目录 cwd 仍能发现父级 .agents/runtime 状态', () => {
  const dir = makeProject();
  const sub = path.join(dir, 'src', 'nested');
  fs.mkdirSync(sub, { recursive: true });
  fs.mkdirSync(path.join(dir, '.agents', 'runtime'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.agents', 'runtime', 'taint-ledger.json'), '{ broken json', 'utf8');

  const payload = {
    session_id: 'pre-shell-subdir-test',
    hook_event_name: 'PreToolUse',
    cwd: sub,
    tool_name: 'Bash',
    tool_input: { command: 'git status' },
  };
  const env = { ...process.env };
  delete env.FLOW_KIT_PROJECT_ROOT;
  const run = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env,
    timeout: 60_000,
  });
  assert.equal(run.status, 0, `hook exited ${run.status}: ${run.stderr}`);
  const out = (run.stdout || '').trim();
  assert.ok(out, '子目录直调必须命中父级损坏台账');
  const decision = JSON.parse(out).hookSpecificOutput;
  assert.equal(decision.permissionDecision, 'deny');
  assert.match(decision.permissionDecisionReason, /TAINT_LEDGER_CORRUPT/);
});

// ── git 链接工作树：主工作区运行时状态必须可见 ─────────────────────────────
// worktree 的 `.git` 是文件（gitdir 指向主仓 .git/worktrees/<name>）；只盯 worktree 根会
// 看到空白状态而静默绕过熔断，钩子须把主仓根并入 runtimeRoots。
test('pre-shell-check: linked git worktree sees main workspace CIRCUIT_OPEN state', () => {
  const main = makeTmp('flow-kit-wt-main-');
  const git = (...args) => spawnSync(
    'git',
    ['-c', 'user.email=kit@example.com', '-c', 'user.name=kit', ...args],
    { cwd: main, encoding: 'utf8' }
  );
  assert.equal(git('init', '-q').status, 0);
  fs.writeFileSync(path.join(main, 'README.md'), 'x\n');
  assert.equal(git('add', '-A').status, 0);
  assert.equal(git('commit', '-qm', 'init').status, 0);

  // 熔断状态在主工作区（未跟踪，不会进入 worktree 检出）。
  fs.mkdirSync(path.join(main, '.agents', 'runtime'), { recursive: true });
  fs.writeFileSync(path.join(main, '.agents', 'runtime', 'circuit-state.json'), JSON.stringify({
    state: 'OPEN',
    failures: [],
    halfOpenSuccesses: 0,
    lastTransition: new Date().toISOString(),
    reason: 'linked-worktree-test',
  }));

  const wt = path.join(makeTmp('flow-kit-wt-linked-'), 'wt');
  const add = git('worktree', 'add', '--detach', wt);
  assert.equal(add.status, 0, add.stderr);

  const payload = {
    session_id: 'pre-shell-worktree-test',
    hook_event_name: 'PreToolUse',
    cwd: wt,
    tool_name: 'Bash',
    tool_input: { command: 'git status' },
  };
  const env = { ...process.env };
  delete env.FLOW_KIT_PROJECT_ROOT;
  const run = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env,
    timeout: 60_000,
  });
  assert.equal(run.status, 0, `hook exited ${run.status}: ${run.stderr}`);
  const out = (run.stdout || '').trim();
  assert.ok(out, 'worktree 内必须命中主工作区熔断状态');
  const decision = JSON.parse(out).hookSpecificOutput;
  assert.equal(decision.permissionDecision, 'deny');
  assert.match(decision.permissionDecisionReason, /CIRCUIT_OPEN/);
});
