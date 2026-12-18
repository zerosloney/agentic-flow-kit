import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';
import { renderMatrixSection, MATRIX_BEGIN } from '../tools/gate-contract-matrix.mjs';

// gate-contracts-check 破坏性测试（BACKLOG #83 批次 1–3）：六类破坏必须被 checker 抓红，
// 绿夹具与真实 kit 树必须全绿。契约面本身由 tools/gate-contracts-check.mjs 校验
// templates/engine/.agents/config/l1-gate-contracts.json，本套件只测 checker 的判定行为。

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHECKER = path.join(KIT, 'tools', 'gate-contracts-check.mjs');

function run(args, cwd = KIT) {
  return spawnSync(process.execPath, [CHECKER, ...args], { cwd, encoding: 'utf8' });
}

// 夹具树：最小 kit 形态（契约表 + 交付面文档 + en 覆盖 + 判据脚本 + 负例测试）
function writeFixture(tmp, { contracts, docs = {}, enDocs = {}, scripts = {}, negTests = {} }) {
  const cfg = path.join(tmp, 'templates', 'engine', '.agents', 'config');
  fs.mkdirSync(cfg, { recursive: true });
  fs.writeFileSync(
    path.join(cfg, 'l1-gate-contracts.json'),
    typeof contracts === 'string' ? contracts : JSON.stringify(contracts, null, 2),
  );
  for (const [rel, text] of Object.entries(docs)) {
    const file = path.join(tmp, 'templates', 'engine', rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  for (const [rel, text] of Object.entries(enDocs)) {
    const file = path.join(tmp, 'locales', 'en', 'overrides', rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  for (const [name, text] of Object.entries(scripts)) {
    const file = path.join(tmp, 'templates', 'engine', '.agents', 'scripts', name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  for (const [rel, text] of Object.entries(negTests)) {
    const file = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  // 矩阵渲染面（校验 6）：默认随夹具契约渲染一致块；破坏性用例在写盘后另行篡改。
  const contractsObj =
    typeof contracts === 'string' ? { clauses: [], humanOnly: [], messageExemptions: [] } : contracts;
  let section;
  try {
    section = renderMatrixSection(contractsObj);
  } catch {
    // 坏结构夹具（结构破坏用例）：校验 1 已红、校验 6 被 null 短路，矩阵区写空表即可。
    section = renderMatrixSection({ clauses: [], humanOnly: [], messageExemptions: [] });
  }
  const matrixFile = path.join(tmp, 'docs', 'workflow-contract-matrix.md');
  fs.mkdirSync(path.dirname(matrixFile), { recursive: true });
  fs.writeFileSync(matrixFile, `# demo\n\n## 3A. L1 关单语义契约\n\n${section}`);
}

function baseContracts(overrides = {}) {
  return {
    $schema: 'l1-gate-contracts@1',
    version: 1,
    clauses: [
      {
        id: 'L1-DEMO-01',
        claim: 'demo 条款：台账行即凭据',
        docRefs: [
          { path: '.agents/commands/demo.md', excerpt: '台账行即凭据，无需中间提交' },
          { path: '.agents/commands/demo.md', lang: 'en', excerpt: 'the ledger row is the evidence' },
        ],
        judge: 'demo-gates.judgeOne',
        negTest: { file: 'tests/demo-neg.test.mjs', case: 'L1-DEMO-01' },
        strength: 'hard',
        ...overrides,
      },
    ],
    humanOnly: [],
  };
}

const GREEN = {
  docs: { '.agents/commands/demo.md': '# Demo\n\n6. **关单**：台账行即凭据，无需中间提交。\n' },
  enDocs: { '.agents/commands/demo.md': '# Demo\n\nthe ledger row is the evidence\n' },
  scripts: { 'demo-gates.mjs': 'export function judgeOne() { return { ok: true }; }\n' },
  negTests: { 'tests/demo-neg.test.mjs': "test('[L1-DEMO-01] demo negative', () => {});\n" },
};

test('green fixture passes and reports clause counts', () => {
  const tmp = makeTmp('gate-contracts-green-');
  writeFixture(tmp, { contracts: baseContracts(), ...GREEN });
  const r = run(['--root', tmp]);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, /条款 1 /);
});

test('structure violations: invalid JSON, duplicate id, and missing judge are rejected', () => {
  for (const contracts of [
    '{ not json',
    JSON.stringify({ ...baseContracts(), clauses: [...baseContracts().clauses, ...baseContracts().clauses] }),
    { ...baseContracts(), clauses: [{ id: 'L1-DEMO-01', claim: 'x', docRefs: [{ path: '.agents/commands/demo.md', excerpt: '12345678' }] }] },
  ]) {
    const tmp = makeTmp('gate-contracts-struct-');
    writeFixture(tmp, { contracts, ...GREEN });
    const r = run(['--root', tmp]);
    assert.equal(r.status, 1, `应拒绝坏结构：\n${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /GATE_CONTRACTS_SPEC/);
  }
});

test('judge drift: unexported symbol and missing script are rejected', () => {
  for (const judge of ['demo-gates.judgeTwo', 'no-such-gate.judgeOne']) {
    const tmp = makeTmp('gate-contracts-judge-');
    writeFixture(tmp, { contracts: baseContracts({ judge }), ...GREEN });
    const r = run(['--root', tmp]);
    assert.equal(r.status, 1, `应拒绝判据漂移 ${judge}：\n${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /GATE_CONTRACTS_JUDGE/);
  }
});

test('anchor drift: altered zh/en excerpt or missing file is rejected', () => {
  const cases = [
    { docs: { '.agents/commands/demo.md': '# Demo\n\n6. **关单**：句已改，不再是原锚。\n' } },
    { enDocs: { '.agents/commands/demo.md': '# Demo\n\nchanged english text\n' } },
    { docs: {} },
  ];
  for (const override of cases) {
    const tmp = makeTmp('gate-contracts-anchor-');
    writeFixture(tmp, { contracts: baseContracts(), ...GREEN, ...override });
    const r = run(['--root', tmp]);
    assert.equal(r.status, 1, `应拒绝锚句漂移：\n${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /GATE_CONTRACTS_ANCHOR/);
  }
});

test('negTest violations: missing file and missing case marker are rejected', () => {
  for (const negTests of [
    {},
    { 'tests/demo-neg.test.mjs': "test('demo negative without marker', () => {});\n" },
  ]) {
    const tmp = makeTmp('gate-contracts-neg-');
    writeFixture(tmp, { contracts: baseContracts(), ...GREEN, negTests });
    const r = run(['--root', tmp]);
    assert.equal(r.status, 1, `应拒绝负例缺位：\n${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /GATE_CONTRACTS_NEGTEST/);
  }
});

test('reverse coverage is hard since batch 2: unmarked rejection violates; clause id or registered exemption clears it', () => {
  // 未挂 id 且未登记豁免 → exit 1（GATE_CONTRACTS_REVERSE）
  const tmp = makeTmp('gate-contracts-revcov-');
  const marked = { ...GREEN, scripts: { ...GREEN.scripts, 'stage-gates.mjs': "export function f() { return { reason: '计划未批准即改码' }; }\n" } };
  writeFixture(tmp, { contracts: baseContracts(), ...marked });
  const r = run(['--root', tmp]);
  assert.equal(r.status, 1, `未挂条款须硬拦（批次 2）：\n${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, /GATE_CONTRACTS_REVERSE/);
  assert.match(r.stderr, /计划未批准即改码/);

  // 拒绝文案挂上条款 id → 通过
  const tmp2 = makeTmp('gate-contracts-revcov-ok-');
  const withId = { ...GREEN, scripts: { ...GREEN.scripts, 'stage-gates.mjs': "export function f() { return { reason: '[L1-DEMO-01] 计划未批准即改码' }; }\n" } };
  writeFixture(tmp2, { contracts: baseContracts(), ...withId });
  const r2 = run(['--root', tmp2]);
  assert.equal(r2.status, 0, `${r2.stdout}\n${r2.stderr}`);
  assert.match(r2.stderr, /反向覆盖未挂 0/);

  // messageExemptions 登记的豁免 → 通过（豁免计数上报）
  const tmp3 = makeTmp('gate-contracts-revcov-exempt-');
  const exempted = {
    ...baseContracts(),
    messageExemptions: [{ script: 'stage-gates.mjs', match: '计划未批准即改码', reason: 'demo：判据另有单源，不属契约面' }],
  };
  writeFixture(tmp3, { contracts: exempted, ...marked });
  const r3 = run(['--root', tmp3]);
  assert.equal(r3.status, 0, `${r3.stdout}\n${r3.stderr}`);
  assert.match(r3.stderr, /豁免 1 /);
});

test('matrix render zero-drift: hand-edited block and missing markers violate; --write-matrix repairs byte-identically', () => {
  // 渲染区被手改 → exit 1（GATE_CONTRACTS_MATRIX）
  const tmp = makeTmp('gate-contracts-matrix-');
  writeFixture(tmp, { contracts: baseContracts(), ...GREEN });
  const matrixFile = path.join(tmp, 'docs', 'workflow-contract-matrix.md');
  const pristine = fs.readFileSync(matrixFile, 'utf8');
  fs.writeFileSync(matrixFile, pristine.replace('demo 条款', '手改后的条款'));
  const r = run(['--root', tmp]);
  assert.equal(r.status, 1, `矩阵漂移须硬拦：\n${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, /GATE_CONTRACTS_MATRIX/);
  assert.match(r.stderr, /--write-matrix/);

  // 标记缺位 → exit 1（无从定位渲染区锚）
  fs.writeFileSync(matrixFile, pristine.replace(`${MATRIX_BEGIN}\n`, ''));
  const r2 = run(['--root', tmp]);
  assert.equal(r2.status, 1, `标记缺位须硬拦：\n${r2.stdout}\n${r2.stderr}`);
  assert.match(r2.stderr, /GATE_CONTRACTS_MATRIX/);
  assert.match(r2.stderr, /标记缺位/);

  // --write-matrix 修复 → exit 0，且渲染区恢复到与契约表逐字节一致
  fs.writeFileSync(matrixFile, pristine.replace('demo 条款', '手改后的条款'));
  const w = run(['--root', tmp, '--write-matrix']);
  assert.equal(w.status, 0, `${w.stdout}\n${w.stderr}`);
  assert.equal(fs.readFileSync(matrixFile, 'utf8'), pristine, '--write-matrix 应把渲染区恢复为契约表渲染结果');
});

test('usage errors exit 2 and unknown flags are refused', () => {
  assert.equal(run(['--root']).status, 2);
  assert.equal(run(['--nope']).status, 2);
});

test('real kit tree self-check passes (shipped spec is coherent)', () => {
  const r = run([]);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, /L1 门禁语义契约一致/);
});
