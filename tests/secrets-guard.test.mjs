import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTmp } from './helpers/tmp.mjs';
import { makeT } from '../src/i18n.mjs';
import {
  calculateEntropy,
  redact,
  matchSecretLine,
  concatView,
  userinfoHit,
  secretsTouches,
  evaluateSecrets,
  SECRETS_CONFIG_REL,
} from '../src/install/secrets-guard.mjs';

const t = makeT('zh-CN');

test('calculateEntropy & redact: basic mathematics and masking', () => {
  // 单字符全同熵为 0
  assert.equal(calculateEntropy('aaaa'), 0);
  // 两个字符均分熵为 1
  assert.equal(calculateEntropy('abab'), 1);
  // 随机字符串高熵
  assert.ok(calculateEntropy('Ab1!cD2@Ef3#Gh4$') > 3.5);

  // redact 脱敏
  assert.equal(redact('short'), '***');
  assert.equal(redact('AKIAIOSFODNN7EXAMPLE'), 'AKIA***LE'); // secrets-lite:allow
});

test('strong rules: detect known credential signatures', () => {
  const cases = [
    ['const key = "-----BEGIN RSA PRIVATE KEY-----";', 'private-key'], // secrets-lite:allow
    ['const aws = "AKIAIOSFODNN7EXAMPLE";', 'aws-access-key-id'], // secrets-lite:allow
    ['const ght = "ghp_123456789012345678901234567890123456";', 'github-token'], // secrets-lite:allow
    ['const ghp = "github_pat_1234567890123456789012345678901234567890123456789012";', 'github-pat-fine-grained'], // secrets-lite:allow
    ['const oai = "sk-proj-abcXYZ123456789012345678901234567890";', 'ai-openai-key'], // secrets-lite:allow
    ['const ant = "sk-ant-abcXYZ123456789012345678901234567890";', 'ai-anthropic-key'], // secrets-lite:allow
    ['const slack = "xoxb-1234567890-1234567890-abcdefghij";', 'slack-token'], // secrets-lite:allow
    ['const stripe = "sk_live_1234567890123456789012";', 'stripe-live-key'], // secrets-lite:allow
    ['const gkey = "AIzaSyDa-123456789012345678901234567890";', 'google-api-key'], // secrets-lite:allow
    ['const sq = "sq0atp-' + '1234567890123456789012";', 'square-access-token'], // secrets-lite:allow
    ['const jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";', 'jwt'], // secrets-lite:allow
  ];

  for (const [line, rule] of cases) {
    const hit = matchSecretLine(line, { generic: true });
    assert.ok(hit, `应检出强规则: ${line}`);
    assert.equal(hit.rule, rule, `规则匹配应一致: ${line}`);
  }
});

test('generic & connection rules: entropy and complex pattern filtering', () => {
  // 正常代码不应误报
  const falsePositives = [
    'const tokenPath = path.join(dir, "token.json");',
    'if (process.env.DB_PASSWORD) { connect(); }',
    'password: "required"',
    'token: "placeholder_token_value"',
    'const apiKey = getApiKey(req);',
  ];
  for (const line of falsePositives) {
    assert.equal(matchSecretLine(line, { generic: true }), null, `不应误报: ${line}`);
  }

  // 真实口令带符号/高熵检出
  const hits = [
    ['password: "P@ssw0rd!2026x"', 'generic-api-key'], // secrets-lite:allow
    ['DB_PASSWORD=Ab1!234567890123456', 'generic-api-key'], // secrets-lite:allow
    ['Server=localhost;Password=P@ssw0rd!;User=sa', 'connection-string-password'], // secrets-lite:allow
  ];
  for (const [line, rule] of hits) {
    const hit = matchSecretLine(line, { generic: true });
    assert.ok(hit, `应检出口令: ${line}`);
    assert.equal(hit.rule, rule);
  }
});

test('split literals reassembly: reconstruct fragmented keys', () => {
  // 相邻字面量拼接检出
  const splitLine = "const k = 'AKIA' + 'IOSFODNN7EXAMPLE';"; // secrets-lite:allow
  assert.equal(concatView(splitLine), "const k = 'AKIAIOSFODNN7EXAMPLE';"); // secrets-lite:allow
  const hit = matchSecretLine(splitLine, { generic: true });
  assert.ok(hit);
  assert.equal(hit.rule, 'aws-access-key-id');

  // 动态拼接不合并
  assert.equal(matchSecretLine("const k = 'AKIA' + dynamicSuffix;", { generic: true }), null);
});

test('inline allow marks: bypass detection cleanly', () => {
  const line1 = 'const key = "AKIAIOSFODNN7EXAMPLE"; // secrets-lite:allow';
  const line2 = 'const key = "AKIAIOSFODNN7EXAMPLE"; // gitleaks:allow';
  const line3 = 'const key = "AKIAIOSFODNN7EXAMPLE"; // flow-kit-secrets:allow';

  assert.equal(matchSecretLine(line1, { generic: true }), null);
  assert.equal(matchSecretLine(line2, { generic: true }), null);
  assert.equal(matchSecretLine(line3, { generic: true }), null);
});

test('URL userinfo credentials detection', () => {
  const hit = userinfoHit("const conn = 'postgres://admin:P@ssw0rd!2026x@db.prod.internal:5432/app';"); // secrets-lite:allow
  assert.ok(hit);
  assert.equal(hit.rule, 'connection-string-password');

  // 占位符或环境变量不命中
  assert.equal(userinfoHit("const conn = 'postgres://user:${DB_PASS}@host/app';"), null);
  assert.equal(userinfoHit("const conn = 'https://host:5432/app';"), null);
});

test('linear time performance under 200KB adversarial inputs', () => {
  const longLine = `password = "${'Ab1!'.repeat(50000)}";`;
  const t0 = performance.now();
  matchSecretLine(longLine, { generic: true });
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 100, `扫描 200KB 耗时 ${elapsed.toFixed(2)}ms 应在 100ms 内`);
});

test('evaluateSecrets: clean workspace passes', () => {
  const tmp = makeTmp('sec-clean-');
  fs.writeFileSync(path.join(tmp, 'index.mjs'), 'console.log("hello world");\n', 'utf8');

  const res = evaluateSecrets(tmp, { t });
  assert.equal(res.ok, true);
  assert.equal(res.status, 'passed');
  assert.equal(res.details.violations, 0);
  assert.equal(res.doctorChecks[0].ok, true);
});

test('evaluateSecrets: leaked credentials trigger fail-closed', () => {
  const tmp = makeTmp('sec-leak-');
  fs.writeFileSync(path.join(tmp, 'secret.mjs'), 'const token = "sk-proj-12345678901234567890123456789012";\n', 'utf8'); // secrets-lite:allow

  const res = evaluateSecrets(tmp, { t });
  assert.equal(res.ok, false);
  assert.equal(res.status, 'failed');
  assert.equal(res.details.violations, 1);
  assert.equal(res.doctorChecks[0].ok, false);
  assert.equal(res.doctorChecks[0].name, 'secrets leak guard');
});

test('evaluateSecrets: respects .agents/config/secrets.json exemptions and disabled flag', () => {
  const tmp = makeTmp('sec-config-');
  fs.mkdirSync(path.join(tmp, '.agents', 'config'), { recursive: true });

  // 1. 禁用扫描
  fs.writeFileSync(
    path.join(tmp, SECRETS_CONFIG_REL),
    JSON.stringify({ enabled: false }),
    'utf8',
  );
  const resDisabled = evaluateSecrets(tmp, { t });
  assert.equal(resDisabled.status, 'skipped');

  // 2. 文件级豁免
  fs.writeFileSync(
    path.join(tmp, SECRETS_CONFIG_REL),
    JSON.stringify({
      enabled: true,
      exemptions: { files: ['mock/**'] },
    }),
    'utf8',
  );
  fs.mkdirSync(path.join(tmp, 'mock'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'mock', 'auth.json'), '{"api_key": "Ab1!234567890123456"}\n', 'utf8'); // secrets-lite:allow

  const resExempt = evaluateSecrets(tmp, { t });
  assert.equal(resExempt.status, 'passed');
  assert.equal(resExempt.details.violations, 0);

  // 3. 配置文件损坏 fail-closed
  fs.writeFileSync(path.join(tmp, SECRETS_CONFIG_REL), '{ broken json', 'utf8');
  const resBroken = evaluateSecrets(tmp, { t });
  assert.equal(resBroken.status, 'failed');
  assert.match(resBroken.reason, /解析失败|格式错误|Invalid/i);
});

test('evaluateSecrets: bracket glob no longer crashes the probe', () => {
  const tmp = makeTmp('sec-glob-bracket-');
  fs.writeFileSync(path.join(tmp, 'leak.mjs'), 'const aws = "AKIAIOSFODNN7EXAMPLE";\n', 'utf8'); // secrets-lite:allow
  fs.mkdirSync(path.join(tmp, '.agents', 'config'), { recursive: true });
  fs.writeFileSync(path.join(tmp, SECRETS_CONFIG_REL), JSON.stringify({ exemptions: { files: ['['] } }), 'utf8');

  const res = evaluateSecrets(tmp, { t });
  assert.equal(res.status, 'failed', '含 [ 的豁免不应使探针崩溃，且不应误豁免真实泄漏');
  assert.equal(res.details.violations, 1, '[ 转义为字面量后不得过度豁免');
});

test('evaluateSecrets: invalid exemption entries fail closed with clear reason', () => {
  const cases = [
    ['sec-glob-type-', { exemptions: { files: [42] } }],
    ['sec-glob-empty-', { exemptions: { files: [''] } }],
  ];
  for (const [prefix, cfg] of cases) {
    const tmp = makeTmp(prefix);
    fs.mkdirSync(path.join(tmp, '.agents', 'config'), { recursive: true });
    fs.writeFileSync(path.join(tmp, SECRETS_CONFIG_REL), JSON.stringify(cfg), 'utf8');

    const res = evaluateSecrets(tmp, { t });
    assert.equal(res.status, 'failed', `异常豁免配置应 fail-closed: ${JSON.stringify(cfg)}`);
    assert.match(res.reason, /exempt/i, `reason 应明确指出豁免配置错误: ${res.reason}`);
  }
});

test('evaluateSecrets: single-star glob exemption does not cross directories', () => {
  const tmp = makeTmp('sec-glob-single-');
  fs.mkdirSync(path.join(tmp, 'src', 'a'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'src', 'top.js'), 'api_key = "Ab1!234567890123456"\n', 'utf8'); // secrets-lite:allow
  fs.writeFileSync(path.join(tmp, 'src', 'a', 'b.js'), 'api_key = "Ab1!234567890123456"\n', 'utf8'); // secrets-lite:allow
  fs.mkdirSync(path.join(tmp, '.agents', 'config'), { recursive: true });
  fs.writeFileSync(
    path.join(tmp, SECRETS_CONFIG_REL),
    JSON.stringify({ exemptions: { files: ['src/*.js'] } }),
    'utf8',
  );

  const res = evaluateSecrets(tmp, { t });
  assert.equal(res.status, 'failed', 'src/*.js 不应豁免子目录中的泄漏');
  assert.equal(res.details.violations, 1);
  assert.equal(res.details.leaks[0].file, 'src/a/b.js');
});

test('evaluateSecrets: double-star glob exemption matches nested paths', () => {
  const tmp = makeTmp('sec-glob-double-');
  fs.mkdirSync(path.join(tmp, 'mock', 'deep', 'nested'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'mock', 'auth.json'), '{"api_key": "Ab1!234567890123456"}\n', 'utf8'); // secrets-lite:allow
  fs.writeFileSync(path.join(tmp, 'mock', 'deep', 'nested', 'auth.json'), '{"api_key": "Ab1!234567890123456"}\n', 'utf8'); // secrets-lite:allow
  fs.mkdirSync(path.join(tmp, '.agents', 'config'), { recursive: true });
  fs.writeFileSync(
    path.join(tmp, SECRETS_CONFIG_REL),
    JSON.stringify({ exemptions: { files: ['mock/**'] } }),
    'utf8',
  );

  const res = evaluateSecrets(tmp, { t });
  assert.equal(res.status, 'passed');
  assert.equal(res.details.violations, 0);
});

test('evaluateSecrets: unreadable directory fails closed', (tt) => {
  const tmp = makeTmp('sec-locked-');
  fs.mkdirSync(path.join(tmp, 'locked'));
  fs.writeFileSync(path.join(tmp, 'locked', 'leak.mjs'), 'const k = "sk-proj-12345678901234567890123456789012";\n', 'utf8'); // secrets-lite:allow
  fs.writeFileSync(path.join(tmp, 'clean.mjs'), 'export const a = 1;\n', 'utf8');

  const real = fs.readdirSync;
  tt.mock.method(fs, 'readdirSync', (p, opts) => {
    if (String(p).endsWith('locked')) {
      throw Object.assign(new Error('EACCES: permission denied, scandir'), { code: 'EACCES' });
    }
    return real(p, opts);
  });

  const res = evaluateSecrets(tmp, { t });
  assert.equal(res.status, 'failed', '不可读目录应使探针 fail-closed');
  assert.match(res.reason, /locked/);
  assert.ok(
    Array.isArray(res.details.unreadable) && res.details.unreadable.some((p) => p.includes('locked')),
    `details 应暴露不可读路径: ${JSON.stringify(res.details)}`,
  );
});

test('evaluateSecrets: non-file changedFiles entry fails closed', () => {
  const tmp = makeTmp('sec-chgdir-');
  fs.mkdirSync(path.join(tmp, 'subdir'));
  fs.writeFileSync(path.join(tmp, 'clean.mjs'), 'export const a = 1;\n', 'utf8');

  const res = evaluateSecrets(tmp, { changedFiles: ['clean.mjs', 'subdir'], t });
  assert.equal(res.status, 'failed', 'changedFiles 指向目录（无法按文件扫描）应 fail-closed');
  assert.match(res.reason, /subdir/);
});

test('evaluateSecrets: binary and oversize files are counted in details', () => {
  const tmp = makeTmp('sec-skipcnt-');
  fs.writeFileSync(path.join(tmp, 'blob.bin'), Buffer.from([0x4e, 0x45, 0x00, 0x57]));
  fs.writeFileSync(path.join(tmp, 'big.log'), `note ${'a'.repeat(2 * 1024 * 1024)}\n`, 'utf8');
  fs.writeFileSync(path.join(tmp, 'clean.mjs'), 'export const a = 1;\n', 'utf8');

  const res = evaluateSecrets(tmp, { t });
  assert.equal(res.status, 'passed');
  assert.equal(res.details.skippedBinary, 1, '二进制文件应计入 skippedBinary');
  assert.equal(res.details.skippedOversize, 1, '超大文件应计入 skippedOversize');
  assert.equal(res.details.totalScanned, 1, '仅常规文本计入 scanned');
});

test('evaluateSecrets: diffScoping scans only specified changedFiles', () => {
  const tmp = makeTmp('sec-diff-');
  fs.writeFileSync(path.join(tmp, 'clean.mjs'), 'export const a = 1;\n', 'utf8');
  fs.writeFileSync(path.join(tmp, 'dirty.mjs'), 'const k = "AKIAIOSFODNN7EXAMPLE";\n', 'utf8'); // secrets-lite:allow

  // 只扫描 clean.mjs 时应通过
  const resClean = evaluateSecrets(tmp, { changedFiles: ['clean.mjs'], t });
  assert.equal(resClean.status, 'passed');

  // 扫描 dirty.mjs 时应拦截
  const resDirty = evaluateSecrets(tmp, { changedFiles: ['dirty.mjs'], t });
  assert.equal(resDirty.status, 'failed');
  assert.equal(resDirty.details.violations, 1);
});
