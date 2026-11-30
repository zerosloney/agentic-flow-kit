import fs from 'node:fs';
import path from 'node:path';
import { flag } from '../cli/args.mjs';
import { runGovernanceProbes } from '../governance/probes.mjs';
import {
  evaluateGovernancePosture,
  formatProgressBar,
  renderMarkdownReport,
  renderHtmlReport,
} from '../governance/posture.mjs';
import { fixGovernanceGaps } from '../governance/fixer.mjs';
import { box, bold, cyan, dim, green, red, yellow } from '../tui/ansi.mjs';

/**
 * 终端打印探针状态视图
 */
function renderTerminalStatus(probeBatch, t) {
  const lines = [];
  const s = probeBatch.summary || {};
  lines.push(
    `${t('govern.summaryTotal') || '探针总数'}: ${s.total || 0}  |  ` +
    `${green(`${t('govern.summaryPassed') || '通过'}: ${s.passed || 0}`)}  ` +
    `${yellow(`${t('govern.summaryWarned') || '预警'}: ${s.warned || 0}`)}  ` +
    `${red(`${t('govern.summaryFailed') || '失败'}: ${s.failed || 0}`)}  ` +
    `${dim(`${t('govern.summarySkipped') || '跳过'}: ${s.skipped || 0}`)}`
  );
  lines.push(dim('─'.repeat(68)));

  for (const p of probeBatch.probes || []) {
    let tag = dim('[SKIP]');
    let nameColor = dim;
    if (p.status === 'passed') {
      tag = green('[PASS]');
      nameColor = bold;
    } else if (p.status === 'warned') {
      tag = yellow('[WARN]');
      nameColor = yellow;
    } else if (p.status === 'failed') {
      tag = red('[FAIL]');
      nameColor = red;
    }

    const titleStr = `${nameColor(p.title.padEnd(40))}`;
    lines.push(`${tag} ${titleStr} ${dim(`${p.durationMs}ms`)}`);
    if (p.reason && p.status !== 'passed') {
      lines.push(`       ${dim('↳')} ${p.reason}`);
    }
  }

  return box(cyan(bold(` flow-kit govern status `)), lines).join('\n');
}

/**
 * 终端打印成熟度态势大盘视图
 */
function renderTerminalPosture(posture, t) {
  const lines = [];
  const tierColor = posture.tier.id === 'L4' ? green : posture.tier.id === 'L3' ? cyan : posture.tier.id === 'L2' ? yellow : red;
  const scoreColor = posture.compositeScore >= 80 ? green : posture.compositeScore >= 60 ? yellow : red;

  lines.push(
    `${bold(t('govern.postureMaturityTier') || '成熟度等级')}: ${tierColor(bold(`[${posture.tier.id} - ${posture.tier.name} (${posture.tier.label})]`))}  ` +
    `|  ${bold(t('govern.postureScore') || '治理综合得分')}: ${scoreColor(bold(`${posture.compositeScore} / 100`))}`
  );
  lines.push(dim('─'.repeat(68)));
  lines.push(bold(t('govern.dimensionsHeader') || '四维治理评估雷达:'));

  for (const d of posture.dimensions) {
    const bar = formatProgressBar(d.score, 18);
    const sColor = d.score >= 80 ? green : d.score >= 60 ? yellow : red;
    lines.push(`  • ${d.title.padEnd(46)} ${sColor(bar)}`);
  }

  lines.push(dim('─'.repeat(68)));
  if (posture.gaps.length === 0) {
    lines.push(green(`✓ ${t('govern.noGaps') || '未发现关键治理差距，所有探针均满足当前成熟度要求'}`));
  } else {
    lines.push(yellow(bold(`${t('govern.gapsTitle') || '治理差距分析 (Gap Analysis)'} [${posture.gaps.length}]:`)));
    for (const g of posture.gaps) {
      const icon = g.severity === 'critical' ? red('🚨 [CRITICAL]') : g.severity === 'high' ? yellow('⚠️  [HIGH]') : dim('ℹ️  [INFO]');
      lines.push(`  ${icon} ${bold(`[${g.probe}]`)} ${g.message}`);
    }
  }

  return box(cyan(bold(` flow-kit govern posture `)), lines).join('\n');
}

/**
 * 终端打印自愈修复视图
 */
function renderTerminalFix(fixResult, t) {
  const lines = [];
  const { dryRun, applied, skipped, transition } = fixResult;

  if (dryRun) {
    lines.push(yellow(bold(`[DRY-RUN] ${t('govern.fixDryRunBanner') || '预览模式：未写入任何磁盘文件'}`)));
    lines.push(dim('─'.repeat(68)));
  }

  lines.push(bold(t('govern.fixAppliedTitle', { count: applied.length }) || `已应用修复项 [${applied.length}]:`));
  if (applied.length === 0) {
    lines.push(dim(`  (${t('govern.fixNoneApplied') || '无需要应用的自动修复项'})`));
  } else {
    for (const item of applied) {
      const act = dryRun ? dim('[WOULD_CREATE]') : green('[CREATED]');
      lines.push(`  ✓ ${bold(`[${item.gapId}]`)} ${act} ${item.file}`);
      if (item.description) {
        lines.push(`     ${dim('↳')} ${item.description}`);
      }
    }
  }

  if (skipped.length > 0) {
    lines.push(dim('─'.repeat(68)));
    lines.push(dim(t('govern.fixSkippedTitle', { count: skipped.length }) || `跳过项 [${skipped.length}] (已存在或无需自愈):`));
    for (const item of skipped) {
      lines.push(dim(`  - [${item.gapId}] ${item.file} (${item.reason})`));
    }
  }

  lines.push(dim('─'.repeat(68)));
  if (dryRun) {
    // 预览模式不做虚假跃迁承诺：dry-run 未写盘，不渲染 before/after 块
    lines.push(dim(t('govern.fixDryRunNoTransition') || 'Dry-run preview does not estimate posture transitions; rerun without --dry-run to apply.'));
  } else {
    lines.push(bold(t('govern.fixTransitionTitle') || '成熟度态势跃迁 (Governance Posture Transition):'));
    const beforeT = transition.before.tier;
    const afterT = transition.after.tier;
    const deltaStr = transition.scoreDelta >= 0 ? `+${transition.scoreDelta}` : `${transition.scoreDelta}`;
    const deltaColor = transition.scoreDelta > 0 ? green : dim;

    lines.push(
      `  ${t('govern.postureScore') || '治理得分'}:  ${transition.before.score} / 100 ➔ ` +
      `${bold(`${transition.after.score} / 100`)} (${deltaColor(deltaStr)})`
    );
    lines.push(
      `  ${t('govern.postureMaturityTier') || '成熟度等级'}: [${beforeT.id} - ${beforeT.name}] ➔ ` +
      `${cyan(bold(`[${afterT.id} - ${afterT.name} (${afterT.label})]`))}`
    );
  }

  return box(cyan(bold(` flow-kit govern fix `)), lines).join('\n');
}

function governHelp(lang) {
  return lang === 'en'
    ? `Usage: flow-kit govern [status|posture|report|fix] [options]

Subcommands:
  status    Run the 8 governance probes and print the status table
  posture   Maturity dashboard (default): tier, four-dimension radar, gap analysis
  report    Export the compliance audit report (--format markdown|html|json, --out <file>)
  fix       Self-heal governance gaps (--gap <id> | --tier <L1..L4>; --dry-run preview; --force overwrite)

Options:
  --target <dir>   Target project directory (default: cwd)
  --json           Output JSON
  --strict         Strict mode (status forbids warnings; posture requires L3+)
  -h, --help       Show this help message`
    : `用法: flow-kit govern [status|posture|report|fix] [选项]

子命令:
  status    运行 8 大治理探针并输出状态清单
  posture   成熟度态势大盘（默认）：等级定级、四维雷达、差距分析
  report    导出治理合规审计报告（--format markdown|html|json，--out <file>）
  fix       治理差距自愈修复（--gap <id> 或 --tier <L1..L4>；--dry-run 预览；--force 覆盖）

选项:
  --target <dir>   目标项目目录（默认当前目录）
  --json           输出 JSON 格式
  --strict         严格模式（status 不允许预警；posture 要求 L3+）
  -h, --help       显示本帮助`;
}

/**
 * govern 命令入口
 */
export async function governCommand({ args, t, lang = 'zh-CN' }) {
  const target = path.resolve(args.target || process.cwd());
  const sub = (args._[1] || '').toLowerCase();

  // 自述帮助：govern --help / govern help / flow-kit help govern（SELF_HELP_COMMANDS 路由）
  if (sub === 'help' || sub === '-h' || flag(args, 'help') || flag(args, 'h')) {
    console.log(governHelp(lang));
    return 0;
  }

  const isStatus = sub === 'status' || flag(args, 'status');
  const isReport = sub === 'report' || flag(args, 'report');
  const isFix = sub === 'fix' || flag(args, 'fix');
  const isPosture = sub === 'posture' || flag(args, 'posture') || (!isStatus && !isReport && !isFix);

  const isJson = flag(args, 'json');
  const isStrict = flag(args, 'strict');

  // 1. 自动修复子命令 (govern fix)
  if (isFix) {
    const isDryRun = flag(args, 'dry-run');
    const isForce = flag(args, 'force');
    const gapId = args.gap;
    const tier = args.tier;

    const fixResult = await fixGovernanceGaps(target, {
      gapId,
      dryRun: isDryRun,
      force: isForce,
      tier,
      t,
    });

    if (isJson) {
      console.log(JSON.stringify({ command: 'govern fix', ...fixResult }, null, 2));
    } else {
      console.log(renderTerminalFix(fixResult, t));
    }

    if (isStrict) {
      const remainingCount = fixResult.remainingGaps?.length || 0;
      return remainingCount === 0 ? 0 : 1;
    }

    return 0;
  }

  // 2. 运行底层探针与态势计算
  const probeBatch = runGovernanceProbes({ target, policy: { sync: false }, t });
  const posture = evaluateGovernancePosture(target, { probesResult: probeBatch, t });

  // 3. 导出报告子命令 (govern report)
  if (isReport) {
    const format = String(args.format || 'markdown').toLowerCase();
    const outPath = args.out || args.output;
    let content = '';

    if (format === 'json') {
      content = JSON.stringify({ posture, probeBatch }, null, 2);
    } else if (format === 'html') {
      content = renderHtmlReport({ posture, probeBatch, t });
    } else {
      content = renderMarkdownReport({ posture, probeBatch, t });
    }

    if (outPath) {
      const resolvedOut = path.resolve(outPath);
      fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
      fs.writeFileSync(resolvedOut, content, 'utf8');
      console.log(green(`✓ ${t('govern.reportExported', { path: resolvedOut }) || `治理合规报告已生成: ${resolvedOut}`}`));
      return 0;
    }

    console.log(content);
    return 0;
  }

  // 3. 状态列表子命令 (govern status)
  if (isStatus) {
    if (isJson) {
      console.log(JSON.stringify(probeBatch, null, 2));
    } else {
      console.log(renderTerminalStatus(probeBatch, t));
    }
    const failedCount = probeBatch.summary?.failed || 0;
    if (isStrict) {
      const warnedCount = probeBatch.summary?.warned || 0;
      return failedCount === 0 && warnedCount === 0 ? 0 : 1;
    }
    return failedCount === 0 ? 0 : 1;
  }

  // 4. 态势大盘子命令 (govern posture / 默认)
  if (isJson) {
    console.log(JSON.stringify(posture, null, 2));
  } else {
    console.log(renderTerminalPosture(posture, t));
  }

  const failedCount = probeBatch.summary?.failed || 0;
  if (failedCount > 0) return 1;

  if (isStrict) {
    // strict 模式要求达到 L3 自动化及以上
    const passedStrict = posture.tier.id === 'L3' || posture.tier.id === 'L4';
    return passedStrict ? 0 : 1;
  }

  return 0;
}
