#!/usr/bin/env node
// 平台侧治理证据核验（只读）：不连接 Azure DevOps / GitLab，不修改远端配置。
// 用户先用平台只读 API 采集配置到 JSON，再由本脚本按档位政策核对关键控制项。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseToolArgs } from '../src/cli/tool-args.mjs';

const bool = (label) => ({ kind: 'boolean', expected: true, label });
const minInt = (minimum, label) => ({ kind: 'integer', minimum, label });

export const PLATFORM_CONTROLS = {
  azure: {
    protectedBranches: bool('main/develop 保护分支'),
    requiredReviewers: minInt(2, '最少评审人数'),
    buildValidation: bool('构建验证策略'),
    environmentApprovals: bool('环境审批'),
    serviceConnectionLeastPrivilege: bool('服务连接最小权限'),
    secretsProtected: bool('变量组与机密保护'),
    pipelinePermissionsRestricted: bool('流水线权限受限'),
    evidenceRetentionDays: minInt(30, '证据保留天数'),
  },
  gitlab: {
    protectedBranches: bool('main/develop 保护分支'),
    requiredApprovals: minInt(2, '最少批准人数'),
    pipelinesMustSucceed: bool('流水线必须成功才能合并'),
    protectedMaskedVariables: bool('受保护且脱敏的 CI/CD 变量'),
    protectedEnvironments: bool('保护环境与部署审批'),
    tokenScopesMinimal: bool('访问令牌 scope 最小化'),
    runnerLocked: bool('Runner 锁定到项目或组'),
    artifactRetentionDays: minInt(30, '证据保留天数'),
  },
};

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function validateEvidence(input) {
  const formatProblems = [];
  const controlProblems = [];
  if (!isObject(input)) return { valid: false, ok: false, problems: ['evidence root must be an object'], checks: [] };
  if (input.version !== 1) formatProblems.push(`unsupported version: ${JSON.stringify(input.version)}`);
  if (!['azure', 'gitlab'].includes(input.platform)) formatProblems.push(`unsupported platform: ${JSON.stringify(input.platform)}`);
  if (typeof input.subject !== 'string' || !input.subject.trim()) formatProblems.push('subject must be a non-empty string');
  if (typeof input.checkedAt !== 'string' || Number.isNaN(Date.parse(input.checkedAt))) formatProblems.push('checkedAt must be a valid date-time string');
  if (!isObject(input.controls)) formatProblems.push('controls must be an object');

  const allowedTop = new Set(['version', 'platform', 'subject', 'checkedAt', 'controls']);
  for (const key of Object.keys(input)) if (!allowedTop.has(key)) formatProblems.push(`unknown top-level field: ${key}`);

  const rules = PLATFORM_CONTROLS[input.platform];
  const checks = [];
  if (rules && isObject(input.controls)) {
    const allowed = new Set(Object.keys(rules));
    for (const key of Object.keys(input.controls)) {
      if (!allowed.has(key)) formatProblems.push(`unknown ${input.platform} control: ${key}`);
    }
    for (const [id, rule] of Object.entries(rules)) {
      const actual = input.controls[id];
      let ok = false;
      if (rule.kind === 'boolean') ok = actual === true;
      else ok = Number.isInteger(actual) && actual >= rule.minimum;
      checks.push({
        id,
        label: rule.label,
        ok,
        expected: rule.kind === 'boolean' ? true : `>= ${rule.minimum}`,
        actual: actual ?? null,
      });
      if (!ok) {
        const message = `${id}: expected ${rule.kind === 'boolean' ? 'true' : `integer >= ${rule.minimum}`}, got ${JSON.stringify(actual)}`;
        if (actual === undefined) formatProblems.push(message);
        else controlProblems.push(message);
      }
    }
  }

  const problems = [...formatProblems, ...controlProblems];
  return {
    valid: formatProblems.length === 0,
    ok: problems.length === 0,
    platform: input.platform || null,
    subject: input.subject || null,
    checkedAt: input.checkedAt || null,
    checks,
    problems,
  };
}

function usage() {
  console.error('用法: node tools/check-platform-governance.mjs --file <evidence.json> [--json]');
  process.exit(2);
}

function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseToolArgs(argv, {
      defaults: { file: null, json: false, help: false },
      booleans: ['json', 'help'],
      values: ['file'],
      aliases: { '-h': '--help' },
      unknown: 'throw',
      positional: 'throw',
      missingValue: 'throw',
    });
  } catch {
    usage();
  }
  const { file, json } = opts;
  if (opts.help) {
    console.log('用法: node tools/check-platform-governance.mjs --file <evidence.json> [--json]');
    return 0;
  }
  if (!file) usage();
  const abs = path.resolve(file);
  let input;
  try {
    input = JSON.parse(fs.readFileSync(abs, 'utf8'));
  } catch (error) {
    console.error(`无法读取平台治理证据 ${abs}: ${error.message}`);
    return 2;
  }
  const result = validateEvidence(input);
  if (json) {
    console.log(JSON.stringify({ command: 'check-platform-governance', file: abs, ...result }, null, 2));
  } else if (!result.valid) {
    console.error(`平台治理证据格式无效: ${result.problems.join('; ')}`);
  } else {
    const mark = result.ok ? 'PASS' : 'FAIL';
    console.log(`[${mark}] ${result.platform} ${result.subject} (${result.checkedAt})`);
    for (const check of result.checks) console.log(`  ${check.ok ? '✓' : '✗'} ${check.id}: ${check.actual} (expected ${check.expected})`);
    if (!result.ok) console.error(`发现 ${result.problems.length} 项平台治理差距`);
  }
  return result.valid ? (result.ok ? 0 : 1) : 2;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) process.exitCode = main();
