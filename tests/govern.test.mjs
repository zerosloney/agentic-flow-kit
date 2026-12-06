import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { makeTmp } from './helpers/tmp.mjs';
import { makeT } from '../src/i18n.mjs';
import {
  evaluateGovernancePosture,
  formatProgressBar,
  renderMarkdownReport,
  renderHtmlReport,
  MATURITY_TIERS,
} from '../src/governance/posture.mjs';
import { runGovernanceProbes } from '../src/governance/probes.mjs';
import { fixGovernanceGaps, GAP_FIXERS } from '../src/governance/fixer.mjs';
import {
  createWorkflowFact,
  readWorkflowFactsSnapshot,
  WORKFLOW_FACTS_CACHE_REL,
  WORKFLOW_FACTS_SNAPSHOT_SCHEMA,
} from '../src/governance/workflow-fact.mjs';
import { recordCircuitFailure, TAINT_LEDGER_REL } from '../src/governance/runtime-defense.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');
const t = makeT('zh-CN');

function run(args, cwd = KIT) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
  });
}

test('formatProgressBar: renders accurate progress bars across boundaries', () => {
  assert.equal(formatProgressBar(0, 10), '[░░░░░░░░░░]   0%');
  assert.equal(formatProgressBar(50, 10), '[█████░░░░░]  50%');
  assert.equal(formatProgressBar(100, 10), '[██████████] 100%');
  assert.equal(formatProgressBar(-10, 10), '[░░░░░░░░░░]   0%');
  assert.equal(formatProgressBar(150, 10), '[██████████] 100%');
});

test('evaluateGovernancePosture: clean baseline project yields valid posture and L2 tier', () => {
  const tmp = makeTmp('gov-posture-clean-');
  const posture = evaluateGovernancePosture(tmp, { t });

  assert.equal(posture.target, tmp);
  assert.ok(typeof posture.compositeScore === 'number');
  assert.ok(posture.compositeScore >= 60 && posture.compositeScore <= 80);
  assert.equal(posture.tier.id, 'L2');
  assert.equal(posture.tier.name, 'Standard');
  assert.equal(posture.dimensions.length, 4);
  assert.equal(posture.assurance.level, 'none');
  assert.ok(posture.gaps.length > 0); // 干净空项目提示缺少架构配置与沙箱配置
});

test('evaluateGovernancePosture: leaked credential drops tier to L1 (Ad-Hoc)', () => {
  const tmp = makeTmp('gov-posture-dirty-');
  // 注入泄露的 AWS 凭证
  fs.writeFileSync(path.join(tmp, 'credentials.mjs'), 'export const key = "AKIAIOSFODNN7EXAMPLE";\n', 'utf8'); // secrets-lite:allow

  const posture = evaluateGovernancePosture(tmp, { t });
  assert.equal(posture.tier.id, 'L1');
  assert.equal(posture.tier.name, 'Ad-Hoc');

  const secGap = posture.gaps.find((g) => g.probe === 'secrets');
  assert.ok(secGap, '必须检出机密泄露 Gap');
  assert.equal(secGap.severity, 'critical');
});

test('evaluateGovernancePosture: explicitly disabled secrets scan is not a critical gap', () => {
  const tmp = makeTmp('gov-posture-secrets-disabled-');
  fs.mkdirSync(path.join(tmp, '.agents', 'config'), { recursive: true });
  fs.writeFileSync(path.join(tmp, '.agents', 'config', 'secrets.json'), JSON.stringify({ enabled: false }), 'utf8');

  const posture = evaluateGovernancePosture(tmp, { t });
  const secGap = posture.gaps.find((g) => g.probe === 'secrets');
  assert.ok(secGap, 'disabled scan stays visible as an informational gap');
  assert.equal(secGap.severity, 'informational');
  assert.notEqual(secGap.severity, 'critical');
});

test('renderMarkdownReport & renderHtmlReport: render valid compliance reports', () => {
  const tmp = makeTmp('gov-report-');
  const probeBatch = runGovernanceProbes({ target: tmp, t });
  const posture = evaluateGovernancePosture(tmp, { probesResult: probeBatch, t });

  const md = renderMarkdownReport({ posture, probeBatch, t });
  assert.match(md, /# 治理合规态势与成熟度审计报告/);
  assert.match(md, /## 一、 四维成熟度大盘/);
  assert.match(md, /## 二、 \d+ 核心治理探针状态清单/);
  assert.match(md, /## 三、 差距分析与改进指引/);
  assert.match(md, /治理保障级别/);
  assert.match(md, /配置存在不等于规则已强制/);
  assert.match(md, /`secrets`/);
  assert.match(md, /`arch`/);

  const html = renderHtmlReport({ posture, probeBatch, t });
  assert.match(html, /<!DOCTYPE html>/);
  assert.match(html, /<title>Governance Audit Report/);
});

test('CLI: flow-kit govern --help and govern help print govern usage', () => {
  const tmp = makeTmp('cli-gov-help-');

  // 1. govern --help：打印 govern 专属用法，而不是顶层帮助
  const rFlag = run(['govern', '--help', '--target', tmp]);
  assert.equal(rFlag.status, 0);
  assert.match(rFlag.stdout, /(Usage|用法): flow-kit govern/);
  assert.match(rFlag.stdout, /status/);
  assert.match(rFlag.stdout, /posture/);
  assert.match(rFlag.stdout, /report/);
  assert.match(rFlag.stdout, /fix/);

  // 2. govern help：同样打印 govern 用法，不得静默跑态势大盘
  const rHelp = run(['govern', 'help', '--target', tmp]);
  assert.equal(rHelp.status, 0);
  assert.match(rHelp.stdout, /(Usage|用法): flow-kit govern/);
  assert.doesNotMatch(rHelp.stdout, /成熟度等级|Maturity Tier/, 'govern help must not silently run the posture dashboard');

  // 3. flow-kit help govern：顶层 help 短路路由到 govern 自述帮助
  const rTop = run(['help', 'govern']);
  assert.equal(rTop.status, 0);
  assert.match(rTop.stdout, /(Usage|用法): flow-kit govern/);
});

test('CLI: flow-kit govern status outputs probe table and respects --json', () => {
  const tmp = makeTmp('cli-gov-status-');
  const r1 = run(['govern', 'status', '--target', tmp]);
  assert.equal(r1.status, 0);
  assert.match(r1.stdout, /flow-kit govern status/);
  assert.match(r1.stdout, /探针总数: 11/);

  const rJson = run(['govern', 'status', '--target', tmp, '--json']);
  assert.equal(rJson.status, 0);
  const parsed = JSON.parse(rJson.stdout);
  assert.equal(parsed.summary.total, 11);
  assert.ok(Array.isArray(parsed.probes));
  assert.equal(parsed.probes.length, 11);
});

test('CLI: flow-kit govern posture outputs maturity dashboard and respects --json', () => {
  const tmp = makeTmp('cli-gov-posture-');
  const r1 = run(['govern', 'posture', '--target', tmp]);
  assert.equal(r1.status, 0);
  assert.match(r1.stdout, /flow-kit govern posture/);
  assert.match(r1.stdout, /成熟度等级/);
  assert.match(r1.stdout, /四维治理评估雷达/);

  const rJson = run(['govern', 'posture', '--target', tmp, '--json']);
  assert.equal(rJson.status, 0);
  const parsed = JSON.parse(rJson.stdout);
  assert.ok(parsed.tier);
  assert.equal(parsed.tier.id, 'L2');
  assert.ok(typeof parsed.compositeScore === 'number');
  assert.equal(parsed.dimensions.length, 4);
  assert.equal(parsed.assurance.level, 'none');
});

test('CLI: flow-kit govern report exports markdown, html and writes to --out', () => {
  const tmp = makeTmp('cli-gov-report-');

  // 1. 标准输出 Markdown
  const rMd = run(['govern', 'report', '--target', tmp]);
  assert.equal(rMd.status, 0);
  assert.match(rMd.stdout, /# 治理合规态势与成熟度审计报告/);

  // 2. 标准输出 HTML
  const rHtml = run(['govern', 'report', '--target', tmp, '--format', 'html']);
  assert.equal(rHtml.status, 0);
  assert.match(rHtml.stdout, /<!DOCTYPE html>/);

  // 3. 落盘写入文件
  const outPath = path.join(tmp, 'report.md');
  const rOut = run(['govern', 'report', '--target', tmp, '--out', outPath]);
  assert.equal(rOut.status, 0);
  assert.ok(fs.existsSync(outPath));
  const fileContent = fs.readFileSync(outPath, 'utf8');
  assert.match(fileContent, /# 治理合规态势与成熟度审计报告/);
});

test('CLI: flow-kit govern flags --strict and failures exit 1', () => {
  const tmp = makeTmp('cli-gov-strict-');

  // 空基线项目评级为 L2，在 --strict 下应拦截（要求 L3+）
  const rStrict = run(['govern', 'posture', '--target', tmp, '--strict']);
  assert.equal(rStrict.status, 1);

  // 注入泄露密钥时 status 和 posture 均应退出 1
  fs.writeFileSync(path.join(tmp, 'leak.mjs'), 'const k = "AKIAIOSFODNN7EXAMPLE";\n', 'utf8'); // secrets-lite:allow
  const rFailStatus = run(['govern', 'status', '--target', tmp]);
  assert.equal(rFailStatus.status, 1);

  const rFailPosture = run(['govern', 'posture', '--target', tmp]);
  assert.equal(rFailPosture.status, 1);
});

test('CLI: flow-kit govern respects --lang en localization', () => {
  const tmp = makeTmp('cli-gov-en-');
  const rStatus = run(['govern', 'status', '--target', tmp, '--lang', 'en']);
  assert.equal(rStatus.status, 0);
  assert.match(rStatus.stdout, /Total Probes: 11/);
  assert.match(rStatus.stdout, /Passed:/);

  const rPosture = run(['govern', 'posture', '--target', tmp, '--lang', 'en']);
  assert.equal(rPosture.status, 0);
  assert.match(rPosture.stdout, /Maturity Tier/);
  assert.match(rPosture.stdout, /Governance Score/);
  assert.match(rPosture.stdout, /Four-Dimension Governance Radar/);
});

test('fixGovernanceGaps: dryRun collects actions but touches zero files on disk', async () => {
  const tmp = makeTmp('gov-fix-dry-');
  const res = await fixGovernanceGaps(tmp, { dryRun: true, t });

  assert.equal(res.dryRun, true);
  assert.ok(res.applied.length > 0, '应该规划有待应用的修复项');
  assert.ok(res.transition.scoreDelta >= 0);
  assert.equal(fs.existsSync(path.join(tmp, '.agents', 'config', 'architecture.json')), false);
  assert.equal(fs.existsSync(path.join(tmp, '.agents', 'notary', 'private.pem')), false);
});

test('fixGovernanceGaps: scaffolds configuration without claiming enforced compliance', async () => {
  const tmp = makeTmp('gov-fix-apply-');
  const res = await fixGovernanceGaps(tmp, { t });

  assert.equal(res.dryRun, false);
  assert.equal(res.complianceClaim, false);
  assert.ok(res.applied.length >= 5, '至少应创建 5 个核心治理配置');
  assert.ok(res.applied.every((item) => item.assurance === 'configured'));
  assert.ok(res.transition.after.score > res.transition.before.score);
  assert.ok(res.transition.scoreDelta > 0);
  assert.equal(res.transition.after.assurance.level, 'configured');
  assert.equal(res.transition.after.tier.id, 'L2', 'configuration alone must not reach L3');

  // 验证各配置文件实际生成
  assert.ok(fs.existsSync(path.join(tmp, '.agents', 'config', 'architecture.json')));
  assert.ok(fs.existsSync(path.join(tmp, '.agents', 'notary', 'private.pem')));
  assert.ok(fs.existsSync(path.join(tmp, '.agents', 'notary', 'public.pem')));
  assert.ok(fs.existsSync(path.join(tmp, '.agents', 'config', 'mcp-gateway.json')));
  assert.ok(fs.existsSync(path.join(tmp, '.agents', 'config', 'sandbox.json')));
  assert.ok(fs.existsSync(path.join(tmp, '.agents', 'evals', 'skills', 'baseline.json')));
  assert.ok(fs.existsSync(path.join(tmp, '.agents', 'config', 'policy.json')));
  assert.ok(fs.existsSync(path.join(tmp, '.agents', 'config', 'runtime-defense.json')));

  // 二次自愈：已无任何待自愈缺口
  const res2 = await fixGovernanceGaps(tmp, { t });
  assert.equal(res2.applied.length, 0);
  assert.equal(res2.remainingGaps.filter((g) => g.fixable).length, 0);

  // 单个 Fixer 级防护：已有文件未提供 force 时返回 reason: 'exists'
  const skipRes = await GAP_FIXERS['gap-arch-config'].fix(tmp, { force: false, t });
  assert.equal(skipRes.applied, false);
  assert.equal(skipRes.reason, 'exists');
});

test('fixGovernanceGaps: explicit gapIds selection never expands scope', async () => {
  const tmp = makeTmp('gov-fix-gapids-');
  const res = await fixGovernanceGaps(tmp, { gapIds: ['gap-secrets-config'], t });

  assert.deepEqual(res.applied.map((a) => a.gapId), ['gap-secrets-config']);
  assert.ok(fs.existsSync(path.join(tmp, '.agents', 'config', 'secrets.json')));
  assert.equal(fs.existsSync(path.join(tmp, '.agents', 'config', 'architecture.json')), false);
  assert.equal(fs.existsSync(path.join(tmp, '.agents', 'notary', 'private.pem')), false);
  assert.equal(fs.existsSync(path.join(tmp, '.agents', 'config', 'mcp-gateway.json')), false);
});

test('fixGovernanceGaps: notary fixer never overwrites an orphan key file without force', async () => {
  const tmp = makeTmp('gov-fix-notary-orphan-');
  const notaryDir = path.join(tmp, '.agents', 'notary');
  fs.mkdirSync(notaryDir, { recursive: true });
  fs.writeFileSync(path.join(notaryDir, 'private.pem'), 'ORPHAN-PRIVATE-KEY', 'utf8');

  // 只剩 private.pem：不得静默重新生成覆盖既有签名链
  const res = await GAP_FIXERS['gap-notary-sign'].fix(tmp, { force: false, t });
  assert.equal(res.applied, false);
  assert.equal(res.reason, 'exists');
  assert.match(String(res.file), /private\.pem$/);
  assert.equal(fs.readFileSync(path.join(notaryDir, 'private.pem'), 'utf8'), 'ORPHAN-PRIVATE-KEY', 'orphan private key must survive');
  assert.equal(fs.existsSync(path.join(notaryDir, 'public.pem')), false);

  // 只剩 public.pem 同样受保护
  const tmp2 = makeTmp('gov-fix-notary-orphan-pub-');
  fs.mkdirSync(path.join(tmp2, '.agents', 'notary'), { recursive: true });
  fs.writeFileSync(path.join(tmp2, '.agents', 'notary', 'public.pem'), 'PUBLIC-ONLY', 'utf8');
  const res2 = await GAP_FIXERS['gap-notary-sign'].fix(tmp2, { force: false, t });
  assert.equal(res2.applied, false);
  assert.equal(fs.readFileSync(path.join(tmp2, '.agents', 'notary', 'public.pem'), 'utf8'), 'PUBLIC-ONLY');

  // --force 才允许重新生成
  const res3 = await GAP_FIXERS['gap-notary-sign'].fix(tmp, { force: true, t });
  assert.equal(res3.applied, true);
  assert.notEqual(fs.readFileSync(path.join(notaryDir, 'private.pem'), 'utf8'), 'ORPHAN-PRIVATE-KEY');
  assert.equal(fs.existsSync(path.join(notaryDir, 'public.pem')), true);
});

test('fixGovernanceGaps: dry-run does not fake a posture transition', async () => {
  const tmp = makeTmp('gov-fix-dry-honest-');
  const res = await fixGovernanceGaps(tmp, { dryRun: true, t });
  assert.equal(res.transition.estimated, false, 'dry-run transition must be flagged as not estimated');
});

test('CLI: flow-kit govern fix --dry-run does not render a fake transition block', () => {
  const tmp = makeTmp('cli-gov-fix-dry-honest-');
  const rDry = run(['govern', 'fix', '--target', tmp, '--dry-run']);
  assert.equal(rDry.status, 0);
  assert.match(rDry.stdout, /DRY-RUN/);
  assert.match(rDry.stdout, /\[WOULD_CREATE\]/);
  assert.doesNotMatch(rDry.stdout, /成熟度态势跃迁|Governance Posture Transition/, 'dry-run must not render a fake transition block');
  assert.doesNotMatch(rDry.stdout, /➔/, 'dry-run must not claim a score transition');

  // 实际修复仍然渲染真实跃迁
  const rReal = run(['govern', 'fix', '--target', tmp]);
  assert.match(rReal.stdout, /成熟度态势跃迁|Governance Posture Transition/);
  assert.match(rReal.stdout, /➔/);
  assert.match(rReal.stdout, /仅创建或同步配置|Configuration was created or synchronized only/);
  assert.match(rReal.stdout, /\[SCAFFOLDED\]/);
});

test('fixGovernanceGaps: targets specific gap via gapId', async () => {
  const tmp = makeTmp('gov-fix-singlegap-');
  const res = await fixGovernanceGaps(tmp, { gapId: 'gap-arch-config', t });

  assert.equal(res.applied.length, 1);
  assert.equal(res.applied[0].gapId, 'gap-arch-config');
  assert.ok(fs.existsSync(path.join(tmp, '.agents', 'config', 'architecture.json')));
  assert.equal(fs.existsSync(path.join(tmp, '.agents', 'config', 'sandbox.json')), false);
});

test('CLI: flow-kit govern fix runs in terminal and respects --json and --dry-run', () => {
  const tmp = makeTmp('cli-gov-fix-');

  // 1. --dry-run
  const rDry = run(['govern', 'fix', '--target', tmp, '--dry-run']);
  assert.equal(rDry.status, 0);
  assert.match(rDry.stdout, /flow-kit govern fix/);
  assert.match(rDry.stdout, /DRY-RUN/);
  assert.match(rDry.stdout, /\[WOULD_CREATE\]/);
  assert.equal(fs.existsSync(path.join(tmp, '.agents', 'config', 'architecture.json')), false);

  // 2. --json 结构化自愈执行
  const rJson = run(['govern', 'fix', '--target', tmp, '--json']);
  assert.equal(rJson.status, 0);
  const parsed = JSON.parse(rJson.stdout);
  assert.equal(parsed.command, 'govern fix');
  assert.equal(parsed.dryRun, false);
  assert.equal(parsed.complianceClaim, false);
  assert.ok(Array.isArray(parsed.applied));
  assert.ok(parsed.applied.length >= 5);
  assert.ok(parsed.applied.every((item) => item.assurance === 'configured'));
  assert.ok(parsed.transition.scoreDelta > 0);
  assert.equal(parsed.transition.after.assurance.level, 'configured');
  assert.ok(fs.existsSync(path.join(tmp, '.agents', 'config', 'architecture.json')));

  // 3. 再次执行（无变更，提示无需要应用的自愈项）
  const rRerun = run(['govern', 'fix', '--target', tmp]);
  assert.equal(rRerun.status, 0);
  assert.match(rRerun.stdout, /无需要应用的自动修复项/);
});

test('CLI: flow-kit govern fix --strict rejects scaffolding without enforcement', () => {
  const tmp = makeTmp('cli-gov-fix-strict-');
  const r = run(['govern', 'fix', '--target', tmp, '--strict']);
  assert.equal(r.status, 1);
  assert.ok(fs.existsSync(path.join(tmp, '.agents', 'config', 'architecture.json')));
});

test('CLI: flow-kit govern fix respects --gap and --lang en', () => {
  const tmp = makeTmp('cli-gov-fix-en-');
  const rEn = run(['govern', 'fix', '--target', tmp, '--gap', 'gap-sandbox-config', '--lang', 'en']);
  assert.equal(rEn.status, 0);
  assert.match(rEn.stdout, /Governance Scaffolding Created/);
  assert.match(rEn.stdout, /Governance Posture Transition/);
  assert.ok(fs.existsSync(path.join(tmp, '.agents', 'config', 'sandbox.json')));
  assert.equal(fs.existsSync(path.join(tmp, '.agents', 'config', 'architecture.json')), false);
});

test('CLI: flow-kit govern circuit and taint manage runtime defense states', () => {
  const tmp = makeTmp('cli-gov-circuit-taint-');

  // 1. 默认 circuit status 为 CLOSED
  const rCircuitInit = run(['govern', 'circuit', '--target', tmp]);
  assert.equal(rCircuitInit.status, 0);
  assert.match(rCircuitInit.stdout, /flow-kit govern circuit/);
  assert.match(rCircuitInit.stdout, /CLOSED/);

  // 2. 模拟熔断器触发为 OPEN
  fs.mkdirSync(path.join(tmp, '.agents', 'runtime'), { recursive: true });
  fs.writeFileSync(
    path.join(tmp, '.agents', 'runtime', 'circuit-state.json'),
    JSON.stringify({
      state: 'OPEN',
      failures: [{ timestamp: new Date().toISOString(), reason: 'Critical taint injection' }],
      halfOpenSuccesses: 0,
      reason: 'Critical injection quarantined',
    }),
    'utf8'
  );

  const rCircuitOpen = run(['govern', 'circuit', '--target', tmp]);
  assert.equal(rCircuitOpen.status, 1);
  assert.match(rCircuitOpen.stdout, /OPEN/);

  // 3. 执行 circuit reset 复位
  const rReset = run(['govern', 'circuit', 'reset', '--target', tmp]);
  assert.equal(rReset.status, 0);
  assert.match(rReset.stdout, /CLOSED/);

  const rCircuitResetStatus = run(['govern', 'circuit', '--target', tmp, '--json']);
  assert.equal(rCircuitResetStatus.status, 0);
  const circuitJson = JSON.parse(rCircuitResetStatus.stdout);
  assert.equal(circuitJson.state, 'CLOSED');

  // 4. taint status 初始无事件
  const rTaintEmpty = run(['govern', 'taint', '--target', tmp]);
  assert.equal(rTaintEmpty.status, 0);
  assert.match(rTaintEmpty.stdout, /无指令注入与污染事件记录/);

  // 5. 写入污染事件
  fs.writeFileSync(
    path.join(tmp, '.agents', 'runtime', 'taint-ledger.json'),
    JSON.stringify({
      version: 1,
      events: [
        {
          id: 'taint-test-1',
          timestamp: new Date().toISOString(),
          source: 'test-tool',
          findings: [{ id: 'inst-override', name: 'Instruction Override', severity: 'critical' }],
          severity: 'critical',
          resolved: false,
        },
      ],
    }),
    'utf8'
  );

  const rTaintCrit = run(['govern', 'taint', '--target', tmp]);
  assert.equal(rTaintCrit.status, 1);
  assert.match(rTaintCrit.stdout, /Instruction Override/);

  // 6. 执行 taint clear
  const rTaintClear = run(['govern', 'taint', 'clear', '--target', tmp]);
  assert.equal(rTaintClear.status, 0);
  assert.match(rTaintClear.stdout, /清理 1 条记录/);

  const rTaintAfter = run(['govern', 'taint', '--target', tmp]);
  assert.equal(rTaintAfter.status, 0);
});

test('CLI: flow-kit govern sbom lifecycle (status, generate, verify, export)', () => {
  const tmp = makeTmp('cli-gov-sbom-');
  fs.writeFileSync(path.join(tmp, 'AGENTS.md'), '# Agent System Prompt\n', 'utf8');

  // 1. sbom status initially missing
  const rStatus1 = run(['govern', 'sbom', 'status', '--target', tmp]);
  assert.equal(rStatus1.status, 1);
  assert.match(rStatus1.stdout, /未生成/);

  // 2. sbom generate
  const rGen = run(['govern', 'sbom', 'generate', '--target', tmp]);
  assert.equal(rGen.status, 0);
  assert.match(rGen.stdout, /A-SBOM.*生成成功/);

  // 3. sbom status valid
  const rStatus2 = run(['govern', 'sbom', 'status', '--target', tmp, '--json']);
  assert.equal(rStatus2.status, 0);
  const parsedStatus = JSON.parse(rStatus2.stdout);
  assert.equal(parsedStatus.integrity?.valid, true);

  // 4. sbom verify
  const rVerify = run(['govern', 'sbom', 'verify', '--target', tmp]);
  assert.equal(rVerify.status, 0);
  assert.match(rVerify.stdout, /A-SBOM.*核验通过/);

  // 5. sbom export (cyclonedx, spdx)
  const rExportCdx = run(['govern', 'sbom', 'export', '--target', tmp, '--format', 'cyclonedx']);
  assert.equal(rExportCdx.status, 0);
  assert.match(rExportCdx.stdout, /CycloneDX/);

  const rExportSpdx = run(['govern', 'sbom', 'export', '--target', tmp, '--format', 'spdx']);
  assert.equal(rExportSpdx.status, 0);
  assert.match(rExportSpdx.stdout, /SPDX/);
});

test('CLI: flow-kit govern trust lifecycle (list, add, remove)', () => {
  const tmp = makeTmp('cli-gov-trust-');

  // 1. trust list default empty
  const rList1 = run(['govern', 'trust', 'list', '--target', tmp]);
  assert.equal(rList1.status, 0);
  assert.match(rList1.stdout, /尚未登记|无受信任/);

  // 2. trust add
  const rAdd = run([
    'govern', 'trust', 'add',
    '--target', tmp,
    '--fingerprint', 'sha256:abc123testfingerprint456',
    '--name', 'DevSecOps Team',
  ]);
  assert.equal(rAdd.status, 0);
  assert.match(rAdd.stdout, /已成功登记可信签名者/);

  // 3. trust list contains new signer
  const rList2 = run(['govern', 'trust', 'list', '--target', tmp, '--json']);
  assert.equal(rList2.status, 0);
  const parsedTrust = JSON.parse(rList2.stdout);
  assert.equal(parsedTrust.allowedSigners.length, 1);
  assert.equal(parsedTrust.allowedSigners[0].fingerprint, 'sha256:abc123testfingerprint456');

  // 4. trust remove
  const rRemove = run([
    'govern', 'trust', 'remove',
    '--target', tmp,
    '--fingerprint', 'sha256:abc123testfingerprint456',
  ]);
  assert.equal(rRemove.status, 0);
  assert.match(rRemove.stdout, /已成功移除/);

  const rList3 = run(['govern', 'trust', 'list', '--target', tmp, '--json']);
  assert.equal(rList3.status, 0);
  const parsedTrust3 = JSON.parse(rList3.stdout);
  assert.equal(parsedTrust3.allowedSigners.length, 0);
});

test('CLI: flow-kit govern gateway lifecycle (status, init, validate, audit)', () => {
  const tmp = makeTmp('cli-gov-gateway-');

  // 1. gateway status on empty project
  const rStatusEmpty = run(['govern', 'gateway', 'status', '--target', tmp]);
  assert.equal(rStatusEmpty.status, 1);
  assert.match(rStatusEmpty.stdout, /未配置|未初始化/);

  // 2. gateway init
  const rInit = run(['govern', 'gateway', 'init', '--target', tmp]);
  assert.equal(rInit.status, 0);
  assert.match(rInit.stdout, /已初始化多智能体防漂移契约配置/);
  assert.ok(fs.existsSync(path.join(tmp, '.agents', 'config', 'agent-contracts.json')));

  // 3. gateway status after init
  const rStatusInit = run(['govern', 'gateway', 'status', '--target', tmp, '--json']);
  assert.equal(rStatusInit.status, 0);
  const parsedStatus = JSON.parse(rStatusInit.stdout);
  assert.equal(parsedStatus.configured, true);
  assert.equal(parsedStatus.valid, true);
  assert.equal(parsedStatus.contracts.enforceHeterogeneousReview, true);
  assert.equal(Object.keys(parsedStatus.contracts.roles).length, 11);
  assert.ok(parsedStatus.contracts.roles.coder);
  assert.ok(parsedStatus.contracts.roles.reviewer);
  assert.ok(parsedStatus.contracts.roles['independent-reviewer']);

  // 4. gateway validate allowed path
  const rValOk = run([
    'govern', 'gateway', 'validate',
    '--target', tmp,
    '--role', 'coder',
    '--path', 'src/services/api.mjs',
    '--action', 'write',
  ]);
  assert.equal(rValOk.status, 0);
  assert.match(rValOk.stdout, /合规允许/);

  // 5. gateway validate forbidden/protected path
  const rValFail = run([
    'govern', 'gateway', 'validate',
    '--target', tmp,
    '--role', 'coder',
    '--path', '.agents/config/agent-contracts.json',
    '--action', 'write',
  ]);
  assert.equal(rValFail.status, 1);
  assert.match(rValFail.stderr, /被网关阻断|ROLE_FORBIDDEN_PATH/);

  // 6. gateway audit
  const rAudit = run(['govern', 'gateway', 'audit', '--target', tmp, '--json']);
  assert.equal(rAudit.status, 0);
  const parsedAudit = JSON.parse(rAudit.stdout);
  assert.ok(Array.isArray(parsedAudit.events));
  assert.equal(parsedAudit.events.length, 2); // 1 blocked (newest) + 1 passed (older)
  assert.equal(parsedAudit.events[0].allowed, false);
  assert.equal(parsedAudit.events[0].code, 'ROLE_FORBIDDEN_PATH');
  assert.equal(parsedAudit.events[1].allowed, true);

  // 7. gateway audit violations filter
  const rAuditViolations = run(['govern', 'gateway', 'audit', '--target', tmp, '--violations']);
  assert.equal(rAuditViolations.status, 0);
  assert.match(rAuditViolations.stdout, /BLOCK.*coder.*agent-contracts\.json/);
});

// ---- 工作流事实数值校验：损坏的 summary 不得把 NaN 泄漏进态势评分 ----

test('readWorkflowFactsSnapshot: malformed summary values fall back to finite non-negative integers', () => {
  const tmp = makeTmp('gov-workflow-fact-bad-summary-');
  const file = path.join(tmp, WORKFLOW_FACTS_CACHE_REL);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    schema: WORKFLOW_FACTS_SNAPSHOT_SCHEMA,
    runId: 'run-corrupt-summary',
    status: 'failed',
    summary: {
      totalNodes: 'not-a-number',
      completed: null,
      failed: -3,
      blocked: '12.9',
      skipped: '',
      healed: 'NaN',
      worktreeConflicts: {},
    },
    facts: [],
  }), 'utf8');

  const snap = readWorkflowFactsSnapshot(tmp);
  assert.ok(snap);
  for (const [key, value] of Object.entries(snap.summary)) {
    assert.ok(Number.isInteger(value), `${key} must be an integer, got ${value}`);
    assert.ok(value >= 0, `${key} must be non-negative, got ${value}`);
  }
  assert.equal(snap.summary.totalNodes, 0);
  assert.equal(snap.summary.completed, 0);
  assert.equal(snap.summary.failed, 0);
  assert.equal(snap.summary.blocked, 0); // '12.9' 不是纯整数字符串，回退到 facts 推导计数
  assert.equal(snap.summary.skipped, 0);
  assert.equal(snap.summary.healed, 0);
  assert.equal(snap.summary.worktreeConflicts, 0);

  // 态势评分消费同一快照时也不得出现 NaN
  const posture = evaluateGovernancePosture(tmp, { t });
  assert.ok(Number.isFinite(posture.compositeScore));
  assert.ok(Number.isFinite(posture.workflow.summary.totalNodes));
  assert.ok(posture.gaps.some((g) => g.id === 'gap-dag-failed' && g.probe === 'dag-pipeline'));
});

test('readWorkflowFactsSnapshot: booleans, arrays and whitespace strings are not coerced', () => {
  const tmp = makeTmp('gov-workflow-fact-coercion-');
  const file = path.join(tmp, WORKFLOW_FACTS_CACHE_REL);
  fs.mkdirSync(path.dirname(file), { recursive: true });

  // facts 推导出的回退值刻意偏离隐式转换结果（7 / 1 / 0）以便断言真正走了 fallback
  const facts = [
    createWorkflowFact({ runId: 'run-malformed-coercion', nodeId: 'n1', role: 'coder', status: 'COMPLETED' }),
    createWorkflowFact({ runId: 'run-malformed-coercion', nodeId: 'n2', role: 'coder', status: 'BLOCKED' }),
    createWorkflowFact({ runId: 'run-malformed-coercion', nodeId: 'n3', role: 'coder', status: 'BLOCKED' }),
  ];
  fs.writeFileSync(file, JSON.stringify({
    schema: WORKFLOW_FACTS_SNAPSHOT_SCHEMA,
    runId: 'run-malformed-coercion',
    status: 'failed',
    summary: {
      totalNodes: [7],
      failed: true,
      blocked: '   ',
      completed: -1,
      skipped: 'abc',
    },
    facts,
  }), 'utf8');

  const snap = readWorkflowFactsSnapshot(tmp);
  assert.ok(snap);
  assert.equal(snap.summary.totalNodes, 3); // [7] 不得转换为 7
  assert.equal(snap.summary.failed, 0); // true 不得转换为 1
  assert.equal(snap.summary.blocked, 2); // '   ' 不得转换为 0
  assert.equal(snap.summary.completed, 1);
  assert.equal(snap.summary.skipped, 0);
  assert.equal(snap.summary.healed, 0);
  assert.equal(snap.summary.worktreeConflicts, 0);

  // 对照组：纯十进制整数字符串（允许首尾空白）仍被接受
  fs.writeFileSync(file, JSON.stringify({
    schema: WORKFLOW_FACTS_SNAPSHOT_SCHEMA,
    runId: 'run-malformed-coercion',
    status: 'failed',
    summary: { totalNodes: ' 4 ', blocked: '12' },
    facts: [],
  }), 'utf8');
  const snap2 = readWorkflowFactsSnapshot(tmp);
  assert.ok(snap2);
  assert.equal(snap2.summary.totalNodes, 4);
  assert.equal(snap2.summary.blocked, 12);
});

// ---- worktree 门禁：运行时状态归属主工作区 ----

test('runGovernanceProbes: runtimeRoot reads circuit state from the main workspace instead of the worktree', () => {
  const mainDir = makeTmp('gov-runtime-root-main-');
  const worktreeDir = makeTmp('gov-runtime-root-worktree-');

  recordCircuitFailure(mainDir, { reason: 'critical incident', forceTrip: true });

  // 无 runtimeRoot：worktree 内没有 .agents/runtime/，探针按基线跳过
  const isolated = runGovernanceProbes({ target: worktreeDir, probes: ['runtime'], t });
  assert.equal(isolated.byId.runtime.status, 'skipped');

  // 指定 runtimeRoot：即使 worktree 无运行时状态，也必须读到主仓的 OPEN 熔断
  const shared = runGovernanceProbes({
    target: worktreeDir,
    runtimeRoot: mainDir,
    probes: ['runtime'],
    t,
  });
  assert.equal(shared.byId.runtime.status, 'failed');
  assert.equal(shared.byId.runtime.details.circuit.state, 'OPEN');
  assert.match(shared.byId.runtime.reason, /OPEN|熔断/i);
});

test('runGovernanceProbes: corrupt taint ledger fails closed through the runtime probe', () => {
  const tmp = makeTmp('gov-runtime-taint-corrupt-');
  const ledgerFile = path.join(tmp, TAINT_LEDGER_REL);
  fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
  fs.writeFileSync(ledgerFile, '{not-json', 'utf8');

  const res = runGovernanceProbes({ target: tmp, probes: ['runtime'], t });
  assert.equal(res.byId.runtime.status, 'failed');
  assert.equal(res.byId.runtime.reason, t('gate.runtimeTaintCorrupt'));
});

test('runGovernanceProbes: nested critical taint findings fail the runtime probe', () => {
  const tmp = makeTmp('gov-runtime-taint-nested-');
  const ledgerFile = path.join(tmp, TAINT_LEDGER_REL);
  fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
  fs.writeFileSync(ledgerFile, JSON.stringify({
    events: [{
      id: 'taint-nested-1',
      resolved: false,
      severity: 'high',
      findings: [{ id: 'prompt-injection', severity: 'critical' }],
    }],
  }), 'utf8');

  const res = runGovernanceProbes({ target: tmp, probes: ['runtime'], t });
  assert.equal(res.byId.runtime.status, 'failed');
  assert.equal(res.byId.runtime.details.unresolvedCriticalCount, 1);
});

