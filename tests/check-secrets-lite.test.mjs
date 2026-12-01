// check-secrets-lite.test.mjs — appsettings*.json 豁免的栈条件化 + 规则原语单源化：
// dotnet 栈沿用 owner 2026-10-27 判定（appsettings 文件级豁免）；非 dotnet 栈不再豁免（安全收紧）。
// 检测规则（强特征/宽泛/连接串/allow/熵/拼接视图）唯一来源 = src/install/secrets-guard.mjs。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { scan, matchLine } from '../templates/engine/.agents/scripts/check-secrets-lite.mjs';
import { ALLOW_MARK, STRONG_RULES, matchSecretLine } from '../src/install/secrets-guard.mjs';
import { makeTmp } from './helpers/tmp.mjs';

// 最小 git 仓 + 空基线（豁免-only 场景：命中与否只由 engine.json 的栈决定）
const setup = (options) => {
  const root = makeTmp('fk-secrets-lite-');
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: root }).status, 0, 'git init 失败');
  fs.writeFileSync(path.join(root, '.gitleaks-baseline.json'), '[]');
  fs.writeFileSync(path.join(root, 'appsettings.json'), JSON.stringify({
    ConnectionStrings: { Default: 'Server=.;Password=Abcd1234efgh!;Trusted_Connection=yes;' }, // secrets-lite:allow
  }, null, 2));
  fs.mkdirSync(path.join(root, '.agents', 'config'), { recursive: true });
  fs.writeFileSync(path.join(root, '.agents', 'config', 'engine.json'), JSON.stringify({ options }));
  return root;
};

test('dotnet stack keeps appsettings exemption', () => {
  const res = scan({ root: setup({ stacks: ['dotnet'] }) });
  assert.equal(res.hits.length, 0);
});

test('non-dotnet stack enforces appsettings scan', () => {
  const res = scan({ root: setup({ stacks: ['node'] }) });
  assert.equal(res.hits.length, 1);
  assert.equal(res.hits[0].file, 'appsettings.json');
  assert.equal(res.hits[0].rule, 'connection-string-password');
});

// 审计 D38：值类此前止于符号，带符号的口令（最常见真实形态）整类漏报；`my` 前缀又把真密钥当占位符。
test('symbol-bearing secrets are reported (generic + connection string)', () => {
  const cases = [
    ['password: "P@ssw0rd!2026x"', 'generic-api-key'], // secrets-lite:allow（回归样本，非真实密钥）
    ['DB_PASSWORD=Ab1!234567890123456', 'generic-api-key'], // secrets-lite:allow
    ['Server=x;Password=P@ssw0rd!;User=y', 'connection-string-password'], // secrets-lite:allow
    ['token: "MyS3cretAp1Key98x7Q2z1"', 'generic-api-key'], // secrets-lite:allow
  ];
  for (const [line, rule] of cases) {
    const hit = matchLine(line, { generic: true });
    assert.ok(hit, `漏报：${line}`);
    assert.equal(hit.rule, rule, line);
  }
});

test('ordinary-code false positives do not grow', () => {
  const clean = [
    'const tokenPath = path.join(root, "token.json");',
    'if (process.env.SMOKE_ADMIN_PASSWORD) { login(); }',
    'password=process.env.DB_PASSWORD',
    'const apiKey = tokenFrom(req.headers);',
    'password: "required"',
    'token: "my-secret-value"',
    'const token = crypto.randomBytes(32).toString("hex");',
  ];
  for (const line of clean) {
    assert.equal(matchLine(line, { generic: true }), null, `误报：${line}`);
  }
});

// 拼接视图：完整密钥被拆进相邻字面量（构建期拼接），单看任一片段必漏
test('split literals are reassembled before scanning', () => {
  assert.equal(matchLine("const k = 'AKIA' + 'IOSFODNN7EXAMPLE';", { generic: true })?.rule, 'aws-access-key-id'); // secrets-lite:allow（回归样本，非真实密钥）
  assert.equal(matchLine(`const t = 'ghp_' + '${'a'.repeat(36)}';`, { generic: true })?.rule, 'github-token'); // secrets-lite:allow
  // 控制组：完整字面量照常命中；含动态操作数的拼接不并入
  assert.equal(matchLine("const k = 'AKIAIOSFODNN7EXAMPLE';", { generic: true })?.rule, 'aws-access-key-id'); // secrets-lite:allow
  assert.equal(matchLine("const k = 'AKIA' + suffix;", { generic: true }), null);
});

// URL userinfo 口令：scheme:// 后 user:密码@host（密码段可含 @，取 authority 内最后一个 @ 为界）
test('URL userinfo passwords hit connection-string rule', () => {
  const hit = matchLine("'postgres://user:P@ssw0rd!2026x@db.example/app'", { generic: true }); // secrets-lite:allow
  assert.equal(hit?.rule, 'connection-string-password');
});

test('URL controls keep current verdicts', () => {
  assert.equal(matchLine("fetch('https://x.example/cb?token=abcXYZ123456789')", { generic: true })?.rule, 'generic-api-key'); // secrets-lite:allow
  assert.equal(matchLine("const u = 'https://user@host/path';", { generic: true }), null); // 无密码段
  assert.equal(matchLine("const u = 'https://host:5432/path';", { generic: true }), null); // 端口非口令
  assert.equal(matchLine("const u = 'postgres://user:${DB_PASS}@host/app';", { generic: true }), null); // 代码表达式
});

// 线性预算：200 KB 对抗行不得触发回溯爆炸（任何一条超预算即视为正则非线性）。
test('scan stays linear on 200 KB adversarial lines', () => {
  const lines = [
    ['long plain value', `token = ${'a'.repeat(200000)}!`],
    ['long quoted value', `token = "${'a'.repeat(200000)}"`],
    ['long symbol value', `password = ${'Ab1!'.repeat(50000)}`],
    ['long underscore key chain', `${'X'.repeat(100000)}PASSWORD=${'a'.repeat(50000)};`],
    ['long eq chain', `password${'='.repeat(100000)}${'a'.repeat(100000)}`],
    ['deep nested quotes', `password: ${'"'.repeat(20000)}`],
  ];
  for (const [label, line] of lines) {
    const t0 = performance.now();
    matchLine(line, { generic: true });
    const elapsed = performance.now() - t0;
    assert.ok(elapsed < 2000, `${label}: ${elapsed.toFixed(1)}ms（预算 2000ms）——正则疑似非线性`);
  }
});

// 单源防漂移：matchLine 必须就是 secrets-guard 的实现，而非本地重写。
test('detection primitives are single-sourced from secrets-guard', () => {
  assert.equal(matchLine, matchSecretLine, 'matchLine 必须是 secrets-guard 的同一函数引用');
});

// 单源防漂移：secrets-guard 的每条强特征规则都必须在 lite 生效（含新增 AI 厂商密钥）。
const STRONG_SAMPLES = {
  'private-key': '-----BEGIN RSA PRIVATE KEY-----', // secrets-lite:allow（回归样本，非真实密钥）
  'aws-access-key-id': `AKIA${'IOSFODNN7EXAMPLE'}`, // secrets-lite:allow（回归样本，非真实密钥）
  'github-token': `ghp_${'a'.repeat(36)}`, // secrets-lite:allow（回归样本，非真实密钥）
  'github-pat-fine-grained': `github_pat_${'a'.repeat(50)}`, // secrets-lite:allow（回归样本，非真实密钥）
  'ai-anthropic-key': `sk-ant-${'a'.repeat(32)}`, // secrets-lite:allow（回归样本，非真实密钥）
  'ai-openai-key': `sk-proj-${'a'.repeat(32)}`, // secrets-lite:allow（回归样本，非真实密钥）
  'slack-token': `xoxb-${'1'.repeat(10)}-${'2'.repeat(10)}`, // secrets-lite:allow（回归样本，非真实密钥）
  'stripe-live-key': `sk_live_${'a'.repeat(20)}`, // secrets-lite:allow（回归样本，非真实密钥）
  'google-api-key': `AIza${'a'.repeat(35)}`, // secrets-lite:allow（回归样本，非真实密钥）
  'square-access-token': `sq0atp-${'a'.repeat(22)}`, // secrets-lite:allow（回归样本，非真实密钥）
  jwt: `eyJ${'a'.repeat(10)}.eyJ${'a'.repeat(10)}.${'a'.repeat(10)}`, // secrets-lite:allow（回归样本，非真实密钥）
};

test('every strong rule from secrets-guard is enforced by check-secrets-lite', () => {
  for (const rule of STRONG_RULES) {
    const sample = STRONG_SAMPLES[rule.id];
    assert.ok(sample, `secrets-guard 新增强特征规则 ${rule.id}：请在 STRONG_SAMPLES 补样本`);
    assert.equal(matchLine(sample, { generic: true })?.rule, rule.id, `${rule.id} 未经 check-secrets-lite 生效`);
  }
});

test('AI provider keys are enforced through the shared strong rules', () => {
  assert.equal(matchLine(`const k = "sk-ant-${'a'.repeat(32)}";`, { generic: true })?.rule, 'ai-anthropic-key'); // secrets-lite:allow
  assert.equal(matchLine(`const k = "sk-proj-${'a'.repeat(32)}";`, { generic: true })?.rule, 'ai-openai-key'); // secrets-lite:allow
});

// 单源防漂移：ALLOW_MARK 使用 secrets-guard 的并集（flow-kit-secrets:allow 一并生效）。
test('allow marks follow the single source', () => {
  const keyLine = `const k = 'AKIA${'IOSFODNN7EXAMPLE'}';`; // secrets-lite:allow（回归样本，非真实密钥）
  assert.equal(matchLine(keyLine, { generic: true })?.rule, 'aws-access-key-id');
  const marked = `${keyLine} // flow-kit-secrets:allow`;
  assert.ok(ALLOW_MARK.test(marked));
  assert.equal(matchLine(marked, { generic: true }), null);
});

// 端到端：新增 AI 厂商密钥经 scan() 落 hit（不是只在 matchLine 单测里生效）。
test('scan reports AI provider keys from the working tree', () => {
  const root = makeTmp('fk-secrets-lite-ai-');
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: root }).status, 0, 'git init 失败');
  fs.writeFileSync(path.join(root, '.gitleaks-baseline.json'), '[]');
  fs.mkdirSync(path.join(root, '.agents', 'config'), { recursive: true });
  fs.writeFileSync(path.join(root, '.agents', 'config', 'engine.json'), JSON.stringify({ options: { stacks: ['node'] } }));
  const anthropic = `sk-ant-${'a'.repeat(32)}`; // secrets-lite:allow（回归样本，非真实密钥）
  const openai = `sk-proj-${'a'.repeat(32)}`; // secrets-lite:allow（回归样本，非真实密钥）
  fs.writeFileSync(path.join(root, 'keys.mjs'), `export const a = '${anthropic}';\nexport const o = '${openai}';\n`);
  const res = scan({ root });
  const rules = res.hits.filter((h) => h.file === 'keys.mjs').map((h) => h.rule);
  assert.ok(rules.includes('ai-anthropic-key'), `缺 ai-anthropic-key：${JSON.stringify(res.hits)}`);
  assert.ok(rules.includes('ai-openai-key'), `缺 ai-openai-key：${JSON.stringify(res.hits)}`);
});

// 静态防漂移：本地不得再出现规则原语副本（即使未被引用）。
test('check-secrets-lite keeps no duplicated detection primitives', () => {
  const src = fs.readFileSync(new URL('../templates/engine/.agents/scripts/check-secrets-lite.mjs', import.meta.url), 'utf8');
  const names = [
    'STRONG_RULES', 'GENERIC_RULE', 'CRED_RULE', 'PLACEHOLDER', 'ALLOW_MARK',
    'concatView', 'userinfoHit', 'weakNoise', 'entropy', 'redact', 'MAX_BYTES',
  ];
  for (const name of names) {
    assert.ok(
      !new RegExp(`(?:const|let|var|function|class)\\s+${name}\\b`).test(src),
      `重复定义 ${name}：应从 secrets-guard.mjs 导入复用`,
    );
  }
});
