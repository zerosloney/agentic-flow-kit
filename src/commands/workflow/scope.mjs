import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { flag } from '../../cli/args.mjs';
import { RUNTIME_SCRIPTS } from '../../install/runtime-paths.mjs';
import { findActivePlan, splitCommandString, runScript, quoteCommandArg } from './shared.mjs';

export async function scopeCommand(ctx) {
  const { args, t, target, isJson, isStrict, isEn, positionalAfterSub } = ctx;

  let planPath = args.plan || (positionalAfterSub.length > 0 ? positionalAfterSub[0] : null);
  if (!planPath) {
    planPath = await findActivePlan(target);
  }
  if (!planPath) {
    if (isJson) {
      console.log(JSON.stringify({ ok: false, error: t('error.workflowScopeNoPlan') }, null, 2));
      return 1;
    }
    const err = new Error(t('error.workflowScopeNoPlan'));
    err.code = 'BAD_ARGS';
    throw err;
  }

  const absPlanPath = path.isAbsolute(planPath) ? planPath : path.join(target, planPath);
  if (!fs.existsSync(absPlanPath) || !fs.statSync(absPlanPath).isFile()) {
    if (isJson) {
      console.log(JSON.stringify({ ok: false, error: t('error.workflowScopePlanNotFound', { file: planPath }) }, null, 2));
      return 1;
    }
    const err = new Error(t('error.workflowScopePlanNotFound', { file: planPath }));
    err.code = 'BAD_ARGS';
    throw err;
  }

  const relPlanPath = path.relative(target, absPlanPath).replace(/\\/g, '/');

  const checkScopeScript = path.join(RUNTIME_SCRIPTS, 'check-scope.mjs');
  const sandboxScript = path.join(RUNTIME_SCRIPTS, 'semantic-sandbox.mjs');

  if (!fs.existsSync(checkScopeScript)) {
    const err = new Error(`workflow script not found: ${checkScopeScript}`);
    err.code = 'UNKNOWN_SCRIPT';
    throw err;
  }

  const { extractDeclared, loadWhitelist, matches } = await import(pathToFileURL(checkScopeScript).href);
  let parsePlanSymbolRules = null;
  let hasSymbolRules = null;
  let verifySemanticSandbox = null;

  if (fs.existsSync(sandboxScript)) {
    try {
      const mod = await import(pathToFileURL(sandboxScript).href);
      parsePlanSymbolRules = mod.parsePlanSymbolRules;
      hasSymbolRules = mod.hasSymbolRules;
      verifySemanticSandbox = mod.verifySemanticSandbox;
    } catch {
      // sandbox optional if loading fails
    }
  }

  const planContent = fs.readFileSync(absPlanPath, 'utf8');
  const declared = extractDeclared(absPlanPath);

  let changed = [];
  let source = 'worktree';
  const baseSha = args.base || null;
  const stagedOnly = flag(args, 'staged');

  if (baseSha) {
    source = `${baseSha}..HEAD`;
    const r = spawnSync('git', ['-c', 'core.quotepath=off', 'diff', '--name-only', `${baseSha}..HEAD`], { cwd: target, encoding: 'utf8' });
    if (r.status !== 0) {
      const err = new Error(r.stderr || 'git diff failed');
      err.code = 'IO';
      throw err;
    }
    changed = r.stdout.split(/\r?\n/).filter(Boolean);
  } else if (stagedOnly) {
    source = 'staged';
    const r = spawnSync('git', ['-c', 'core.quotepath=off', 'diff', '--name-only', '--cached'], { cwd: target, encoding: 'utf8' });
    if (r.status !== 0) {
      const err = new Error(r.stderr || 'git diff failed');
      err.code = 'IO';
      throw err;
    }
    changed = r.stdout.split(/\r?\n/).filter(Boolean);
  } else {
    source = 'worktree';
    const r = spawnSync('git', ['-c', 'core.quotepath=off', 'status', '--porcelain', '-uall'], { cwd: target, encoding: 'utf8' });
    if (r.status !== 0) {
      const err = new Error(r.stderr || 'git status failed');
      err.code = 'IO';
      throw err;
    }
    changed = r.stdout.split(/\r?\n/).filter(Boolean).map((l) => {
      const body = l.slice(3);
      const ren = body.match(/.* -> (.*)$/);
      return (ren ? ren[1] : body).trim().replace(/^"(.*)"$/, '$1');
    });
  }

  changed = [...new Set(changed.map((f) => String(f).replace(/\\/g, '/')).filter(Boolean))];

  const norm = (p) => String(p).replace(/\\/g, '/');
  const whitelisted = loadWhitelist(target);
  const outOfScope = changed.filter((f) => !whitelisted(norm(f)) && !declared.some((df) => matches(norm(f), df)));
  const inScope = changed.filter((f) => whitelisted(norm(f)) || declared.some((df) => matches(norm(f), df)));
  const notLanded = declared.filter((df) => !changed.some((f) => matches(norm(f), df)));

  let sandboxViolations = [];
  if (parsePlanSymbolRules && hasSymbolRules && verifySemanticSandbox) {
    const symbolRules = parsePlanSymbolRules(planContent);
    if (hasSymbolRules(symbolRules) || flag(args, 'sandbox')) {
      const sandboxRes = verifySemanticSandbox({
        root: target,
        gitBaseSha: baseSha || 'HEAD',
        changedFiles: changed,
        rules: {
          allowedSymbols: symbolRules.allowedSymbols,
          frozenSymbols: symbolRules.frozenSymbols,
          fileFreezeExports: symbolRules.fileFreezeExports,
        },
      });
      sandboxViolations = sandboxRes.violations || [];
    }
  }

  let blastRadius = 'LOW';
  if (sandboxViolations.length > 0) {
    blastRadius = 'CRITICAL';
  } else if (outOfScope.length > 0) {
    const touchesCore = outOfScope.some((f) =>
      /^(package\.json|package-lock\.json|src\/kernel\/|src\/install\/|\.github\/|\.agents\/rules\/)/i.test(f)
    );
    blastRadius = touchesCore ? 'CRITICAL' : 'HIGH';
  } else if (notLanded.length > 0) {
    blastRadius = 'MEDIUM';
  } else {
    blastRadius = 'LOW';
  }

  const hasViolations = outOfScope.length > 0 || sandboxViolations.length > 0;
  const ok = !hasViolations;

  if (isJson) {
    console.log(JSON.stringify({
      ok,
      plan: relPlanPath,
      source,
      blastRadius,
      counts: {
        declared: declared.length,
        changed: changed.length,
        inScope: inScope.length,
        outOfScope: outOfScope.length,
        notLanded: notLanded.length,
        sandboxViolations: sandboxViolations.length,
      },
      declared,
      changed,
      inScope,
      outOfScope,
      notLanded,
      sandboxViolations,
      strict: isStrict,
    }, null, 2));
    if (isStrict && hasViolations) return 1;
    return 0;
  }

  console.log(isEn
    ? '▶ Change Scope & Semantic Sandbox Check'
    : '▶ 改动范围与语义沙箱对账（Scope & Sandbox Check）');
  console.log(`  ${isEn ? 'Plan' : '计划'}: ${relPlanPath}`);
  console.log(`  ${isEn ? 'Summary' : '概览'}: ${isEn ? 'Source' : '范围'}=${source} | ${isEn ? 'Declared' : '声明'}=${declared.length} | ${isEn ? 'Changed' : '变更'}=${changed.length} | ${isEn ? 'In-Scope' : '授权'}=${inScope.length} | ${isEn ? 'Out-of-Scope' : '越界'}=${outOfScope.length} | ${isEn ? 'Not-Landed' : '待落地'}=${notLanded.length}`);
  console.log(`  ${isEn ? 'Blast Radius Assessment' : '爆炸半径评级'}: ${blastRadius}`);

  if (inScope.length > 0) {
    console.log(`\n  ${isEn ? `Authorized Changes (In Scope, ${inScope.length}):` : `授权变更（In Scope，${inScope.length} 个）:`}`);
    for (const f of inScope) {
      console.log(`    ✔ ${f}`);
    }
  }

  if (outOfScope.length > 0) {
    console.log(`\n  ${isEn ? `Out of Scope Changes (Unauthorized, ${outOfScope.length}):` : `越界变更（Out of Scope，改了未声明，${outOfScope.length} 个）:`}`);
    for (const f of outOfScope) {
      console.log(`    ✖ ${f}`);
    }
  }

  if (notLanded.length > 0) {
    console.log(`\n  ${isEn ? `Not Landed Yet (Declared but untouched, ${notLanded.length}):` : `尚未落地（Not Landed，声明未变更，${notLanded.length} 个）:`}`);
    for (const f of notLanded) {
      console.log(`    - ${f}`);
    }
  }

  if (sandboxViolations.length > 0) {
    console.log(`\n  ${isEn ? `Semantic Sandbox Violations (${sandboxViolations.length}):` : `语义沙箱违规（${sandboxViolations.length} 项）:`}`);
    for (const v of sandboxViolations) {
      console.log(`    ✖ [${v.code}] ${v.filePath}: ${v.message}`);
    }
  }

  if (!hasViolations && notLanded.length === 0) {
    console.log(`\n  ${t('workflow.scopeAligned') || (isEn ? '✅ Change scope is fully aligned; no out-of-scope files or symbol violations detected.' : '✅ 改动范围完全对齐，未检测到越界件与符号破坏。')}`);
  } else if (!isStrict) {
    console.log(`\n  ${isEn ? '(advisory report -- use --strict to fail on violations)' : '（advisory 提示报告——使用 --strict 时存在越界件或沙箱违规将拦截）'}`);
  }

  if (isStrict && hasViolations) {
    return 1;
  }
  return 0;
}

export async function testImpactCommand(ctx) {
  const { args, t, target, isJson, isStrict, isEn, positionalAfterSub } = ctx;

  const explicitPlan = args.plan || (positionalAfterSub.length > 0 && (positionalAfterSub[0].endsWith('.md') || positionalAfterSub[0].includes('/')) ? positionalAfterSub[0] : null);
  const baseSha = args.base || null;
  const stagedOnly = flag(args, 'staged');
  const explicitFiles = args.files ? args.files.split(',').map((f) => String(f).trim().replace(/\\/g, '/')).filter(Boolean) : null;
  const shouldRun = flag(args, 'run') || flag(args, 'execute');

  const checkScopeScript = path.join(RUNTIME_SCRIPTS, 'check-scope.mjs');
  let extractDeclaredFn = null;
  if (fs.existsSync(checkScopeScript)) {
    try {
      const mod = await import(pathToFileURL(checkScopeScript).href);
      extractDeclaredFn = mod.extractDeclared;
    } catch {
      // optional helper
    }
  }

  let changed = [];
  let source = 'worktree';
  let planMeta = null;

  if (explicitFiles && explicitFiles.length > 0) {
    changed = explicitFiles;
    source = 'files';
  } else if (explicitPlan) {
    const absPlanPath = path.isAbsolute(explicitPlan) ? explicitPlan : path.join(target, explicitPlan);
    if (!fs.existsSync(absPlanPath) || !fs.statSync(absPlanPath).isFile()) {
      if (isJson) {
        console.log(JSON.stringify({ ok: false, error: t('error.workflowScopePlanNotFound', { file: explicitPlan }) }, null, 2));
        return 1;
      }
      const err = new Error(t('error.workflowScopePlanNotFound', { file: explicitPlan }));
      err.code = 'BAD_ARGS';
      throw err;
    }
    const rel = path.relative(target, absPlanPath).replace(/\\/g, '/');
    planMeta = { absPath: absPlanPath, relPath: rel };
    if (extractDeclaredFn) {
      changed = extractDeclaredFn(absPlanPath);
    }
    source = `plan:${rel}`;
  } else {
    if (baseSha) {
      source = `${baseSha}..HEAD`;
      const r = spawnSync('git', ['-c', 'core.quotepath=off', 'diff', '--name-only', `${baseSha}..HEAD`], { cwd: target, encoding: 'utf8' });
      if (r.status !== 0) {
        const err = new Error(r.stderr || 'git diff failed');
        err.code = 'IO';
        throw err;
      }
      changed = r.stdout.split(/\r?\n/).filter(Boolean);
    } else if (stagedOnly) {
      source = 'staged';
      const r = spawnSync('git', ['-c', 'core.quotepath=off', 'diff', '--name-only', '--cached'], { cwd: target, encoding: 'utf8' });
      if (r.status !== 0) {
        const err = new Error(r.stderr || 'git diff failed');
        err.code = 'IO';
        throw err;
      }
      changed = r.stdout.split(/\r?\n/).filter(Boolean);
    } else {
      source = 'worktree';
      const r = spawnSync('git', ['-c', 'core.quotepath=off', 'status', '--porcelain', '-uall'], { cwd: target, encoding: 'utf8' });
      if (r.status === 0) {
        changed = r.stdout.split(/\r?\n/).filter(Boolean).map((l) => {
          const body = l.slice(3);
          const ren = body.match(/.* -> (.*)$/);
          return (ren ? ren[1] : body).trim().replace(/^"(.*)"$/, '$1');
        });
      }
    }

    changed = [...new Set(changed.map((f) => String(f).replace(/\\/g, '/')).filter(Boolean))];

    // 若工作区干净无代码改动，且未显式指定文件，自动探测是否有在途 active plan 并预测测试面
    if (changed.length === 0) {
      const activePlan = await findActivePlan(target);
      if (activePlan) {
        const absActive = path.isAbsolute(activePlan) ? activePlan : path.join(target, activePlan);
        if (fs.existsSync(absActive) && extractDeclaredFn) {
          const rel = path.relative(target, absActive).replace(/\\/g, '/');
          changed = extractDeclaredFn(absActive);
          source = `plan:${rel} (active)`;
          planMeta = { absPath: absActive, relPath: rel };
        }
      }
    }
  }

  // 寻找 dynamic-test-impact.mjs 脚本
  const scriptCandidates = [
    path.join(target, '.agents', 'scripts', 'dynamic-test-impact.mjs'),
    path.join(RUNTIME_SCRIPTS, 'dynamic-test-impact.mjs'),
  ];
  const dynamicScript = scriptCandidates.find((s) => fs.existsSync(s));

  if (!dynamicScript) {
    const msg = t('error.workflowTestImpactNoScript', { file: 'dynamic-test-impact.mjs' });
    if (isJson) {
      console.log(JSON.stringify({ ok: false, error: msg }, null, 2));
      return 1;
    }
    const err = new Error(msg);
    err.code = 'UNKNOWN_SCRIPT';
    throw err;
  }

  // 执行选测分析
  const res = runScript({
    scriptFile: dynamicScript,
    target,
    args: ['--root', target, '--files', changed.join(','), '--json'],
    isJson: true,
  });

  let decision;
  try {
    decision = JSON.parse(res.stdout);
  } catch {
    const err = new Error(res.stderr || 'failed to parse test-impact output');
    err.code = 'IO';
    throw err;
  }

  // 推导测试执行命令
  let suggestedCommand = null;
  const hasPkg = fs.existsSync(path.join(target, 'package.json'));
  const hasPy = fs.existsSync(path.join(target, 'pyproject.toml')) || fs.existsSync(path.join(target, 'requirements.txt'));
  const hasGo = fs.existsSync(path.join(target, 'go.mod'));

  if (decision.mode === 'none') {
    suggestedCommand = null;
  } else if (decision.mode === 'full') {
    if (hasPkg) suggestedCommand = 'npm test';
    else if (hasPy) suggestedCommand = 'pytest';
    else if (hasGo) suggestedCommand = 'go test ./...';
    else suggestedCommand = 'npm test';
  } else if (decision.impactedTests && decision.impactedTests.length > 0) {
    if (hasPkg) {
      suggestedCommand = `node --test ${decision.impactedTests.map(quoteCommandArg).join(' ')}`;
    } else if (hasPy) {
      suggestedCommand = `pytest ${decision.impactedTests.map(quoteCommandArg).join(' ')}`;
    } else if (hasGo) {
      const dirs = [...new Set(decision.impactedTests.map((f) => path.posix.dirname(f)))];
      suggestedCommand = `go test ${dirs.map(quoteCommandArg).join(' ')}`;
    } else {
      suggestedCommand = `node --test ${decision.impactedTests.map(quoteCommandArg).join(' ')}`;
    }
  }

  let runResult = null;
  if (shouldRun) {
    if (decision.mode === 'none') {
      runResult = { executed: false, status: 0, reason: 'skipped (no tests impacted)' };
    } else if (suggestedCommand) {
      // win32 下 npm/pytest 等解析到 .cmd，shell:false 必然 ENOENT；按 source.mjs run() 的既有姿态
      // 在 win32 走带引号整串 + shell，POSIX 保持数组参数 + shell:false 的注入防护。
      let r;
      if (process.platform === 'win32') {
        r = spawnSync(suggestedCommand, { cwd: target, stdio: 'inherit', shell: true });
      } else {
        const sp = splitCommandString(suggestedCommand);
        r = spawnSync(sp[0], sp.slice(1), { cwd: target, stdio: 'inherit' });
      }
      const status = r.error ? 1 : (r.status ?? 0);
      runResult = { executed: !r.error, status, command: suggestedCommand };
    }
  }

  const hasSafetyFallback = decision.mode === 'full' && ((decision.warnings && decision.warnings.length > 0) || (decision.unmappedFiles && decision.unmappedFiles.length > 0));

  if (isJson) {
    console.log(JSON.stringify({
      ...decision,
      source,
      plan: planMeta,
      suggestedCommand,
      run: runResult,
      strict: isStrict,
      advisory: true,
      ciPolicy: 'full-suite',
    }, null, 2));
    if (runResult && runResult.status !== 0) return runResult.status;
    if (isStrict && hasSafetyFallback) return 1;
    return 0;
  }

  console.log(isEn
    ? '🧪 Test Impact Advisory (flow-kit workflow test-impact; CI still runs the full suite)'
    : '🧪 测试影响建议（advisory；CI 仍运行全量测试）');
  console.log(`  ${isEn ? 'Source' : '变更来源'}: ${source} (${changed.length} ${isEn ? 'files' : '个文件'})`);
  console.log(`  ${isEn ? 'Mode' : '选测模式'}: ${decision.mode} (${decision.reason})`);
  console.log(`  ${isEn ? 'Coverage' : '覆盖概览'}: ${decision.impactedTests.length}/${decision.totalKnownTests} ${isEn ? 'tests' : '个用例'} | ${isEn ? 'Skipped' : '跳过'}=${decision.skippedTestsCount} (${(decision.accelerationRatio * 100).toFixed(1)}% ${isEn ? 'speedup' : '加速比'})`);

  if (decision.directImpactedTests && decision.directImpactedTests.length > 0) {
    console.log(`\n  ${isEn ? `Directly Impacted Tests (${decision.directImpactedTests.length}):` : `直接受影响测试（${decision.directImpactedTests.length} 个）:`}`);
    for (const t of decision.directImpactedTests) {
      console.log(`    ✔ ${t}`);
    }
  }

  if (decision.transitiveImpactedTests && decision.transitiveImpactedTests.length > 0) {
    console.log(`\n  ${isEn ? `Transitively Impacted Tests (${decision.transitiveImpactedTests.length}):` : `间接受影响测试（${decision.transitiveImpactedTests.length} 个）:`}`);
    for (const t of decision.transitiveImpactedTests) {
      console.log(`    ↻ ${t}`);
    }
  }

  if (decision.warnings && decision.warnings.length > 0) {
    console.log(`\n  ${isEn ? 'Warnings & Safety Fallbacks:' : '安全兜底与告警：'}`);
    for (const w of decision.warnings) {
      console.log(`    ⚠️ ${w}`);
    }
  }

  if (suggestedCommand) {
    console.log(`\n  ${isEn ? 'Suggested Test Command:' : '推荐测试命令:'}`);
    console.log(`    ${suggestedCommand}`);
  } else if (decision.mode === 'none') {
    console.log(`\n  ${t('workflow.testImpactSkipped') || (isEn ? '✅ Tests skipped (changes do not affect source or test files)' : '✅ 无需执行测试（变更不涉及源码与测试文件）')}`);
  }

  if (runResult) {
    if (runResult.status === 0) {
      console.log(`\n  ${t('workflow.testImpactRunPass') || (isEn ? '✅ Advisory selected-test execution passed' : '✅ 建议选测执行通过（advisory）')}`);
    } else {
      console.log(`\n  ${t('workflow.testImpactRunFail', { code: runResult.status }) || (isEn ? `❌ Advisory selected-test execution failed (exit code: ${runResult.status})` : `❌ 建议选测执行失败（退出码: ${runResult.status}）`)}`);
      return runResult.status;
    }
  }

  if (isStrict && hasSafetyFallback) {
    return 1;
  }
  return 0;
}
