import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveTiaCommand } from './dag/test-impact.mjs';

const L3_PATTERN = /(^|\/)(schema|migrations?|auth|security|middleware)(\/|$)|\.sql$|(^|\/)(package-lock|pnpm-lock|yarn\.lock)$/i;
const L2_PATTERN = /(^|\/)(api|contracts?|public|types?|config)(\/|$)|package\.json$|tsconfig|openapi|\.proto$/i;
const FRONTEND_PATTERN = /\.(vue|tsx|jsx|css|scss|sass|less|html)$|(^|\/)(pages|components|styles)\//i;
const DOC_PATTERN = /\.(md|mdx|txt|rst|adoc)$|(^|\/)(docs?|notes?|wiki)\//i;

function runGit(target, args) {
  const result = spawnSync('git', ['-c', 'core.quotepath=off', ...args], { cwd: target, encoding: 'utf8' });
  return result.status === 0 ? result.stdout : '';
}

function parseStatus(stdout) {
  return stdout.split(/\r?\n/).filter(Boolean).map((line) => {
    const body = line.slice(3);
    const renamed = body.match(/.* -> (.*)$/);
    return (renamed ? renamed[1] : body).trim().replace(/^"(.*)"$/, '$1');
  });
}

export function collectChangedFiles(target, { base = null, staged = false, files = null } = {}) {
  if (Array.isArray(files)) return [...new Set(files.map((file) => String(file).replace(/\\/g, '/')).filter(Boolean))];
  if (typeof files === 'string' && files.trim()) return [...new Set(files.split(',').map((file) => file.trim().replace(/\\/g, '/')).filter(Boolean))];
  if (base) return [...new Set(runGit(target, ['diff', '--name-only', `${base}...HEAD`]).split(/\r?\n/).filter(Boolean))];
  if (staged) return [...new Set(runGit(target, ['diff', '--cached', '--name-only']).split(/\r?\n/).filter(Boolean))];
  return [...new Set(parseStatus(runGit(target, ['status', '--porcelain', '-uall'])).filter(Boolean))];
}

export function detectRiskLevel(changedFiles) {
  const files = Array.isArray(changedFiles) ? changedFiles : [];
  if (!files.length) return 'L1';
  if (files.every((file) => DOC_PATTERN.test(file))) return 'L0';
  if (files.some((file) => L3_PATTERN.test(file))) return 'L3';
  if (files.some((file) => L2_PATTERN.test(file))) return 'L2';
  return 'L1';
}

function readPackageScripts(target) {
  const file = path.join(target, 'package.json');
  if (!fs.existsSync(file)) return {};
  try {
    const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
    return pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
  } catch {
    return {};
  }
}

function fullTestCommand(target) {
  const scripts = readPackageScripts(target);
  if (scripts.test) return 'npm test';
  if (fs.existsSync(path.join(target, 'pyproject.toml')) || fs.existsSync(path.join(target, 'requirements.txt'))) return 'pytest';
  if (fs.existsSync(path.join(target, 'go.mod'))) return 'go test ./...';
  if (fs.existsSync(path.join(target, 'Cargo.toml'))) return 'cargo test';
  if (fs.existsSync(path.join(target, 'pom.xml'))) return 'mvn test';
  const hasSln = fs.readdirSync(target).some((file) => file.endsWith('.sln'));
  return hasSln ? 'dotnet test' : null;
}

function add(plan, name, command, options = {}) {
  if (!command) return;
  plan.push({ name, command, required: options.required !== false, reason: options.reason || null });
}

export function planVerification(target, options = {}) {
  const changedFiles = collectChangedFiles(target, options);
  const riskLevel = options.level || detectRiskLevel(changedFiles);
  if (!['L0', 'L1', 'L2', 'L3'].includes(riskLevel)) {
    const err = new Error(`invalid risk level '${riskLevel}'`);
    err.code = 'BAD_ARGS';
    throw err;
  }
  const scripts = readPackageScripts(target);
  const fallbackCommand = options.fallbackCommand === undefined ? fullTestCommand(target) : options.fallbackCommand;
  const tia = options.tia || resolveTiaCommand({ cwd: target, touchedFiles: changedFiles, fallbackCommand });
  if (!options.tia && tia.mode === 'none' && fallbackCommand && (riskLevel === 'L2' || riskLevel === 'L3')) {
    tia.mode = 'full';
    tia.command = fallbackCommand;
    tia.reason = 'risk_requires_full_fallback';
  }
  const plan = [];
  const skipped = [];
  const reasons = [];

  add(plan, 'scripts-syntax', 'flow-kit run check-scripts-syntax.mjs', { required: true, reason: 'always-on engine guard' });
  if (fs.existsSync(path.join(target, '.agents'))) add(plan, 'workflow-contract', 'flow-kit workflow check --strict', { required: true, reason: 'workflow documents and pipeline closure' });
  else skipped.push({ name: 'workflow-contract', reason: 'engine not installed' });

  // TIA 当前只作影响面建议；CI / 验证计划仍以全量测试为必跑项，避免静态拓扑漏测。
  if (fallbackCommand) add(plan, 'tests', fallbackCommand, { required: true, reason: 'full suite required; test impact is advisory' });
  else skipped.push({ name: 'tests', reason: 'no full test command available' });

  if (scripts.lint) add(plan, 'lint', 'npm run lint', { required: false, reason: 'package script available' });
  if (scripts.typecheck) add(plan, 'typecheck', 'npm run typecheck', { required: false, reason: 'package script available' });
  if (scripts.build) add(plan, 'build', 'npm run build', { required: false, reason: 'package script available' });

  const frontend = changedFiles.some((file) => FRONTEND_PATTERN.test(file));
  if (frontend) add(plan, 'ui-verification', 'ui-verifier', { required: true, reason: 'frontend files changed' });
  else skipped.push({ name: 'ui-verification', reason: 'no frontend files changed' });

  if (riskLevel === 'L2' || riskLevel === 'L3') add(plan, 'independent-review', 'independent-reviewer', { required: true, reason: `${riskLevel} requires independent review` });
  else skipped.push({ name: 'independent-review', reason: `${riskLevel} uses fast lane` });

  const securitySensitive = changedFiles.some((file) => /(auth|security|middleware|permission|secret|token)/i.test(file));
  if (securitySensitive || riskLevel === 'L3') add(plan, 'security-review', 'security-review', { required: true, reason: 'security-sensitive surface touched' });
  else skipped.push({ name: 'security-review', reason: 'no security-sensitive surface touched' });

  let confidence = 0.65;
  if (!changedFiles.length) {
    confidence -= 0.1;
    reasons.push('no changed files detected');
  }
  if (fallbackCommand) {
    confidence += 0.12;
    reasons.push('full test command available');
  } else if (tia.command) {
    confidence -= 0.05;
    reasons.push('only advisory test impact is available');
  } else {
    confidence -= 0.1;
    reasons.push('no automated test command available');
  }
  if (riskLevel === 'L3') confidence -= 0.08;
  if (riskLevel === 'L2') confidence -= 0.04;
  confidence = Math.max(0.35, Math.min(0.98, Number(confidence.toFixed(2))));

  return {
    riskLevel,
    changedFiles,
    confidence,
    recommendation: confidence >= 0.85 ? 'proceed' : confidence >= 0.7 ? 'proceed-with-review' : 'full-verification',
    plan,
    skipped,
    tia,
    advisory: tia.command ? [{
      name: 'test-impact',
      mode: tia.mode,
      command: tia.command,
      reason: tia.reason || 'advisory test impact suggestion',
    }] : [],
    reasons,
  };
}
