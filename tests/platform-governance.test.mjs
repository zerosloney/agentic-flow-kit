import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';
import { validateEvidence } from '../tools/check-platform-governance.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(KIT, 'tools', 'check-platform-governance.mjs');

function evidence(platform, overrides = {}) {
  const controls = platform === 'azure'
    ? {
      protectedBranches: true,
      requiredReviewers: 2,
      buildValidation: true,
      environmentApprovals: true,
      serviceConnectionLeastPrivilege: true,
      secretsProtected: true,
      pipelinePermissionsRestricted: true,
      evidenceRetentionDays: 30,
    }
    : {
      protectedBranches: true,
      requiredApprovals: 2,
      pipelinesMustSucceed: true,
      protectedMaskedVariables: true,
      protectedEnvironments: true,
      tokenScopesMinimal: true,
      runnerLocked: true,
      artifactRetentionDays: 30,
    };
  return {
    version: 1,
    platform,
    subject: platform === 'azure' ? 'org/project/repo' : 'group/project',
    checkedAt: '2026-12-06T00:00:00.000Z',
    controls,
    ...overrides,
  };
}

function runCli(input) {
  const dir = makeTmp('flow-kit-platform-gov-');
  const file = path.join(dir, 'evidence.json');
  fs.writeFileSync(file, `${JSON.stringify(input)}\n`);
  return spawnSync(process.execPath, [SCRIPT, '--file', file, '--json'], {
    cwd: dir,
    encoding: 'utf8',
  });
}

test('Azure platform governance evidence passes when all controls are satisfied', () => {
  const result = validateEvidence(evidence('azure'));
  assert.equal(result.valid, true);
  assert.equal(result.ok, true);
  assert.equal(result.checks.length, 8);
});

test('GitLab platform governance evidence passes when all controls are satisfied', () => {
  const result = validateEvidence(evidence('gitlab'));
  assert.equal(result.valid, true);
  assert.equal(result.ok, true);
  assert.equal(result.checks.length, 8);
});

test('missing or false controls fail the platform governance check', () => {
  const input = evidence('azure');
  input.controls.protectedBranches = false;
  input.controls.requiredReviewers = 1;
  delete input.controls.buildValidation;
  const result = validateEvidence(input);
  assert.equal(result.valid, false);
  assert.equal(result.ok, false);
  assert.ok(result.problems.some((problem) => problem.includes('protectedBranches')));
  assert.ok(result.problems.some((problem) => problem.includes('requiredReviewers')));
  assert.ok(result.problems.some((problem) => problem.includes('buildValidation')));
});

test('unknown controls and malformed evidence are rejected', () => {
  const unknown = evidence('gitlab');
  unknown.controls.unknownControl = true;
  assert.equal(validateEvidence(unknown).valid, false);
  assert.equal(validateEvidence(null).valid, false);
  assert.equal(validateEvidence({ ...evidence('azure'), checkedAt: 'not-a-date' }).valid, false);
});

test('CLI emits one JSON object and maps pass/fail/format errors to exit codes', () => {
  const pass = runCli(evidence('azure'));
  assert.equal(pass.status, 0, pass.stdout + pass.stderr);
  assert.equal(JSON.parse(pass.stdout).ok, true);

  const failInput = evidence('gitlab');
  failInput.controls.runnerLocked = false;
  const fail = runCli(failInput);
  assert.equal(fail.status, 1, fail.stdout + fail.stderr);
  assert.equal(JSON.parse(fail.stdout).ok, false);

  const invalid = runCli({ version: 1, platform: 'azure' });
  assert.equal(invalid.status, 2, invalid.stdout + invalid.stderr);
  assert.equal(JSON.parse(invalid.stdout).valid, false);
});

test('platform governance schema and npm script are wired', () => {
  const schema = JSON.parse(fs.readFileSync(path.join(KIT, 'schemas', 'platform-governance.schema.json'), 'utf8'));
  assert.equal(schema.properties.platform.enum.includes('azure'), true);
  assert.equal(schema.properties.platform.enum.includes('gitlab'), true);
  const pkg = JSON.parse(fs.readFileSync(path.join(KIT, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts['check:platform-governance'], 'node tools/check-platform-governance.mjs');
});
