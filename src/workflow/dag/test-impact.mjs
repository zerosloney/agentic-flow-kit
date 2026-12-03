import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { RUNTIME_SCRIPTS } from '../../install/runtime-paths.mjs';
import { quoteCommandArg } from '../../kernel/quote-command-arg.mjs';

function buildTargetedTestCommand(cwd, impactedTests) {
  const hasPkg = fs.existsSync(path.join(cwd, 'package.json'));
  const hasPy = fs.existsSync(path.join(cwd, 'pyproject.toml')) || fs.existsSync(path.join(cwd, 'requirements.txt'));
  const hasGo = fs.existsSync(path.join(cwd, 'go.mod'));
  const quoted = impactedTests.map((t) => quoteCommandArg(t));

  if (hasPy || impactedTests.every((f) => f.endsWith('.py'))) {
    return `pytest ${quoted.join(' ')}`;
  }
  if (hasGo || impactedTests.every((f) => f.endsWith('.go'))) {
    const dirs = [...new Set(impactedTests.map((f) => path.posix.dirname(String(f).replace(/\\/g, '/'))))];
    return `go test ${dirs.map((d) => quoteCommandArg(d)).join(' ')}`;
  }
  if (hasPkg || impactedTests.some((f) => /\.(?:m|c)?[jt]sx?$/.test(f))) {
    return `node --test ${quoted.join(' ')}`;
  }
  return null;
}

/**
 * 基于上游变更文件集调用 dynamic-test-impact.mjs 推导增量测试命令（核心基建改动安全回退全量）。
 */
export function resolveTiaCommand({
  cwd,
  touchedFiles = [],
  fallbackCommand = null,
  timeoutMs = 30000,
} = {}) {
  const cleanFiles = [...new Set((Array.isArray(touchedFiles) ? touchedFiles : []).map((f) => String(f || '').trim().replace(/\\/g, '/')).filter(Boolean))];
  if (cleanFiles.length === 0) {
    return {
      mode: 'full',
      command: fallbackCommand,
      impactedTests: [],
      skippedByTia: false,
      reason: 'no_touched_files',
    };
  }

  const projectScript = path.join(cwd, '.agents', 'scripts', 'dynamic-test-impact.mjs');
  const scriptPath = fs.existsSync(projectScript)
    ? projectScript
    : path.join(RUNTIME_SCRIPTS, 'dynamic-test-impact.mjs');

  if (!fs.existsSync(scriptPath)) {
    return {
      mode: 'fallback',
      command: fallbackCommand,
      impactedTests: [],
      skippedByTia: false,
      reason: 'tia_script_missing',
    };
  }

  const res = spawnSync(
    process.execPath,
    [scriptPath, '--root', cwd, '--files', cleanFiles.join(','), '--json'],
    {
      cwd,
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
    },
  );
  if (res.status !== 0 || !res.stdout) {
    return {
      mode: 'fallback',
      command: fallbackCommand,
      impactedTests: [],
      skippedByTia: false,
      reason: 'tia_exec_failed',
    };
  }

  let decision;
  try {
    decision = JSON.parse(res.stdout);
  } catch {
    return {
      mode: 'fallback',
      command: fallbackCommand,
      impactedTests: [],
      skippedByTia: false,
      reason: 'tia_invalid_json',
    };
  }

  if (decision.mode === 'none') {
    return {
      mode: 'none',
      command: null,
      impactedTests: [],
      skippedByTia: true,
      reason: decision.reason || 'no_tests_impacted',
    };
  }

  if ((decision.mode === 'incremental' || decision.mode === 'targeted') && Array.isArray(decision.impactedTests) && decision.impactedTests.length > 0) {
    const targetedCmd = buildTargetedTestCommand(cwd, decision.impactedTests);
    if (targetedCmd) {
      return {
        mode: 'incremental',
        command: targetedCmd,
        impactedTests: decision.impactedTests,
        skippedByTia: false,
        reason: decision.reason || 'incremental_impact',
      };
    }
  }

  return {
    mode: 'full',
    command: fallbackCommand,
    impactedTests: Array.isArray(decision.impactedTests) ? decision.impactedTests : [],
    skippedByTia: false,
    reason: decision.reason || 'core_infra_fallback',
  };
}
