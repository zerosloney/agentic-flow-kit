import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { runGovernanceProbes, toGateVerdict, resolveGuardRemediation, notaryTouches } from '../governance/probes.mjs';
import { readKitVersion } from '../install/version.mjs';
import { loadCatalog } from '../i18n.mjs';
import { buildDagCiSummarySection, evaluateDagRunForCi } from '../workflow/dag-ci-bridge.mjs';

export { notaryTouches, resolveGuardRemediation };

/**
 * 解析 Git 差异变更集文件列表（用于增量卡口 / PR 范围收敛）
 */
export function resolveChangedFiles(target, { since = null } = {}) {
  const files = new Set();
  try {
    // 审查遗留批 2026-11-23：git 默认对非 ASCII 路径输出 C 转义（core.quotepath），中文文件名会被
    // 折成 "文档/\350\257\264\346\230\216.md" 漏判/错判。先例：engine scripts 的 git 调用一律加
    // -c core.quotepath=off（papercuts 2026-09 教训）。
    const diffArgs = since
      ? ['-c', 'core.quotepath=off', 'diff', '--name-only', `${since}...HEAD`]
      : ['-c', 'core.quotepath=off', 'diff', '--name-only', 'HEAD~1...HEAD'];
    let res = spawnSync('git', diffArgs, { encoding: 'utf8', cwd: target });
    if (res.status !== 0 && since) {
      res = spawnSync('git', ['-c', 'core.quotepath=off', 'diff', '--name-only', since], { encoding: 'utf8', cwd: target });
    }
    // 安全修复批 2026-11-23（fail-closed）：diff 调用失败（含浅克隆下 HEAD~1 不可达、零提交仓）
    // 时无法判定增量范围，直接返回 null 让调用方回退全量检查——不允许 porcelain 腿把
    // 「浅克隆干净检出」误判成空差异集放行全部增量守卫。
    if (res.status !== 0) return null;

    if (res.stdout) {
      for (const line of res.stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) files.add(trimmed.replace(/\\/g, '/'));
      }
    }

    // 兼顾工作区未暂存及已暂存的未提交改动（仅作为 diff 成功后的补充，不单独决定 resolved）
    const statRes = spawnSync('git', ['-c', 'core.quotepath=off', 'status', '--porcelain'], { encoding: 'utf8', cwd: target });
    if (statRes.status === 0 && statRes.stdout) {
      for (const line of statRes.stdout.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const filePath = line.slice(3).trim();
        const actual = filePath.includes('->') ? filePath.split('->').pop().trim() : filePath;
        if (actual) files.add(actual.replace(/\\/g, '/'));
      }
    }
  } catch {
    return null;
  }
  return Array.from(files);
}

/**
 * 执行全要素零信任合流门禁卡口检测
 */
export function runGateChecks({
  target,
  strict = false,
  rules = null,
  thresholds = {},
  diff = false,
  since = null,
  t,
}) {
  const startMs = Date.now();
  let changedFiles = null;
  let diffScoping = null;
  if (diff || since) {
    changedFiles = resolveChangedFiles(target, { since });
    if (changedFiles) {
      diffScoping = {
        active: true,
        since: since || 'HEAD~1',
        changedCount: changedFiles.length,
        files: changedFiles,
      };
    } else {
      process.stderr.write(
        `${(t && t('gate.diffScopeFailed')) || 'Failed to resolve diff scope, falling back to full checks'}\n`,
      );
    }
  }

  const probeBatch = runGovernanceProbes({
    target,
    strict,
    rules,
    thresholds,
    diffScoping,
    changedFiles,
    // 旧 gate 从不联网：远程策略只做本地配置核对，对账归 doctor（policy: { remote: true }）。
    policy: { sync: false },
    t,
  });

  // DAG 运行事实与治理探针共用同一裁决：失败运行必须影响 gate 退出码；
  // strict 下没有运行记录同样 fail-closed，非 strict 则明确跳过。
  const dagCi = evaluateDagRunForCi(target, { strict });
  const dagStatus = !dagCi.hasRuns
    ? (strict ? 'failed' : 'skipped')
    : (!dagCi.ok ? 'failed' : (dagCi.verdict === 'WARN' ? 'warned' : 'passed'));
  const dagReason = !dagCi.hasRuns
    ? (strict
      ? 'No DAG pipeline runs found in strict CI mode'
      : 'No DAG pipeline runs recorded; DAG gate skipped')
    : (dagCi.findings?.[0]?.message || `DAG run '${dagCi.runId}' ${dagCi.ok ? 'completed cleanly' : `ended with status '${dagCi.status}'`}`);
  const dagProbe = {
    id: 'dag-pipeline',
    name: 'dag-pipeline',
    title: t('gate.guardDagPipelineTitle') || 'Multi-Agent DAG Pipeline Gate',
    status: dagStatus,
    advisory: dagStatus === 'warned',
    reason: dagReason,
    hint: dagCi.runId ? `flow-kit workflow dag inspect ${dagCi.runId}` : null,
    details: dagCi,
    durationMs: 0,
    doctorChecks: [],
  };
  probeBatch.probes.push(dagProbe);
  probeBatch.byId['dag-pipeline'] = dagProbe;
  probeBatch.summary.total += 1;
  probeBatch.summary[dagStatus === 'passed' ? 'passed' : dagStatus === 'failed' ? 'failed' : dagStatus === 'warned' ? 'warned' : 'skipped'] += 1;

  const result = toGateVerdict(probeBatch, {
    strict,
    diffScoping,
    durationMs: Date.now() - startMs,
    t,
  });
  result.dagCi = dagCi;
  return result;
}

/**
 * 生成 Shields.io 徽章 / SVG / JSON 状态徽章
 */
export function generateGateBadge(result, { format = 'markdown' } = {}) {
  const isApproved = result.passed;
  let verdict = 'APPROVED';
  let color = '2ea44f'; // brightgreen
  const label = 'AI Gate';

  if (!isApproved) {
    if (result.summary.failed === 0 && result.summary.warned > 0) {
      verdict = 'WARNED';
      color = 'dfb317'; // yellow
    } else {
      verdict = 'REJECTED';
      color = 'd73a49'; // red
    }
  }

  const fmt = String(format || 'markdown').toLowerCase();
  if (fmt === 'svg') {
    const textW = verdict.length * 9 + 20;
    const totalW = 60 + textW;
    const textMid = 60 + textW / 2;
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${totalW}" height="20" role="img" aria-label="${label}: ${verdict}">
  <linearGradient id="s" x2="0" y2="100%">
    <stop offset="0" stop-color="#bbb" stop-opacity=".1"/>
    <stop offset="1" stop-opacity=".1"/>
  </linearGradient>
  <clipPath id="r">
    <rect width="${totalW}" height="20" rx="3" fill="#fff"/>
  </clipPath>
  <g clip-path="url(#r)">
    <rect width="60" height="20" fill="#555"/>
    <rect x="60" width="${textW}" height="20" fill="#${color}"/>
    <rect width="${totalW}" height="20" fill="url(#s)"/>
  </g>
  <g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" text-rendering="geometricPrecision" font-size="110">
    <text aria-hidden="true" x="310" y="150" fill="#010101" fill-opacity=".3" transform="scale(.1)" textLength="480">${label}</text>
    <text x="310" y="140" transform="scale(.1)" fill="#fff" textLength="480">${label}</text>
    <text aria-hidden="true" x="${textMid * 10}" y="150" fill="#010101" fill-opacity=".3" transform="scale(.1)">${verdict}</text>
    <text x="${textMid * 10}" y="140" transform="scale(.1)" fill="#fff">${verdict}</text>
  </g>
</svg>`;
  }

  if (fmt === 'json') {
    return JSON.stringify({
      schemaVersion: 1,
      label,
      message: verdict,
      color,
      isError: !isApproved,
    }, null, 2);
  }

  // markdown / shields.io
  const badgeUrl = `https://img.shields.io/badge/AI--Gate-${encodeURIComponent(verdict)}-${color}?logo=shield`;
  return `[![AI Gate: ${verdict}](${badgeUrl})](https://github.com/agentic-flow-kit)`;
}

/**
 * 渲染终端高可读性 ANSI 纯文本报告
 */
export function renderGateText(result, t) {
  const isApproved = result.passed;
  const badge = isApproved ? '🛡️  [APPROVED]' : '❌ [REJECTED]';
  const lines = [
    `\n${badge} ${t('gate.title') || 'AI-Native Zero-Trust Quality Gate'}: ${result.verdict}`,
    `----------------------------------------------------------------------`,
  ];

  if (result.diffScoping?.active) {
    lines.push(`🔍 ${t('gate.diffScopingScope', { since: result.diffScoping.since, count: result.diffScoping.changedCount }) || `Scope: Incremental PR Diff (since: ${result.diffScoping.since}, ${result.diffScoping.changedCount} files modified)`}`);
    lines.push(`----------------------------------------------------------------------`);
  }

  for (const g of result.guards) {
    let icon = '✔';
    let tag = '[PASS]';
    if (g.status === 'failed') {
      icon = '✖';
      tag = '[FAIL]';
    } else if (g.status === 'warned') {
      icon = '⚠';
      tag = '[WARN]';
    } else if (g.status === 'skipped') {
      icon = '○';
      tag = '[SKIP]';
    }
    const titlePadded = g.title.padEnd(36, ' ');
    lines.push(`${icon} ${tag} ${titlePadded} : ${g.reason || ''}`);
    if (g.hint) {
      lines.push(`     └─ Hint: ${g.hint}`);
    }
  }

  lines.push(`----------------------------------------------------------------------`);
  lines.push(`${t('gate.summaryLine', {
    total: result.summary.total,
    passed: result.summary.passed,
    failed: result.summary.failed,
    warned: result.summary.warned,
    skipped: result.summary.skipped,
    ms: result.durationMs,
  }) || `Summary: ${result.summary.passed} passed, ${result.summary.failed} failed, ${result.summary.warned} warned, ${result.summary.skipped} skipped (${result.durationMs}ms)`}`);

  if (!isApproved) {
    lines.push(`\n🚨 ${t('gate.rejectedVerdict') || 'Verdict: REJECTED - Code changes violate AI safety/quality baselines.'}\n`);

    if (result.remediation && (result.remediation.fixableCount > 0 || result.remediation.manualCount > 0)) {
      const { fixableCount, manualCount, autoFixCommand, actions } = result.remediation;
      lines.push(`======================================================================`);
      lines.push(`🛠️  ${t('gate.remediationTitle') || 'Remediation Guidance'}`);
      lines.push(`----------------------------------------------------------------------`);

      if (fixableCount > 0) {
        lines.push(`⚡ ${t('gate.autoFixAvailable', { count: fixableCount }) || `Found ${fixableCount} auto-fixable governance gap(s):`}`);
        if (autoFixCommand) {
          lines.push(`   ${t('gate.autoFixOneClick') || 'One-click auto-repair all issues:'}`);
          lines.push(`   $ ${autoFixCommand}`);
        }
        const fixableActions = (actions || []).filter((a) => a.fixable && a.command);
        if (fixableActions.length > 0) {
          lines.push('');
          lines.push(`   ${t('gate.autoFixSpecific') || 'Or repair specific gaps individually:'}`);
          for (const act of fixableActions) {
            lines.push(`   - ${act.guard.padEnd(8, ' ')} : ${act.command}`);
          }
        }
      }

      if (manualCount > 0) {
        if (fixableCount > 0) lines.push('');
        lines.push(`⚠️  ${t('gate.manualRequired', { count: manualCount }) || `Manual attention required (${manualCount} item(s)):`}`);
        const manualActions = (actions || []).filter((a) => !a.fixable);
        for (const act of manualActions) {
          lines.push(`   - ${act.guard.padEnd(8, ' ')} : ${act.instruction || act.title}`);
        }
      }
      lines.push(`======================================================================\n`);
    }
  } else {
    lines.push(`\n✨ ${t('gate.approvedVerdict') || 'Verdict: APPROVED - All gate checks satisfied. Ready for merge.'}\n`);
  }

  return lines.join('\n');
}

// G10 修复：renderGateMarkdown 只持有 t（语言由 cli/main.mjs normalizeLang -> makeT(lang) 决定），
// makeT 闭包不暴露 lang，commands/gate.mjs 之外无独立 lang 形参可传。以 zh-CN（FALLBACK）目录为
// 参照探测双语言必然不同的 gate.title 文案：命中即 zh-CN；t 缺省或自造 stub 探测不出时维持 en。
function resolveLangFromT(t) {
  const probe = 'gate.title';
  try {
    return t && t(probe) === loadCatalog('zh-CN')[probe] ? 'zh-CN' : 'en';
  } catch {
    return 'en';
  }
}

/**
 * 渲染标准 GitHub / GitLab Markdown 报告
 */
export function renderGateMarkdown(result, t) {
  const isApproved = result.passed;
  const badge = isApproved ? '🟢 **APPROVED**' : '🔴 **REJECTED**';

  const lines = [
    `# 🛡️ AI-Native Zero-Trust Quality Gate: ${badge}`,
    '',
    `> **Target:** \`${result.target}\` | **Mode:** \`${result.strict ? 'Strict' : 'Standard'}\` | **Duration:** ${result.durationMs}ms`,
  ];

  if (result.diffScoping?.active) {
    lines.push(`> **Diff Scoping:** \`${result.diffScoping.since}...HEAD\` (${result.diffScoping.changedCount} files modified)`);
  }

  lines.push('');
  lines.push(`| Status | Guardian | Verdict / Diagnosis | Remediation |`);
  lines.push(`| :---: | :--- | :--- | :--- |`);

  for (const g of result.guards) {
    let statusIcon = '✅ Pass';
    if (g.status === 'failed') statusIcon = '❌ Fail';
    else if (g.status === 'warned') statusIcon = '⚠️ Warn';
    else if (g.status === 'skipped') statusIcon = '⚪ Skip';

    const cleanReason = (g.reason || '').replace(/\|/g, '\\|');
    let remedyText = (g.hint || '-').replace(/\|/g, '\\|');
    if (g.remedyCommand) {
      remedyText = `\`${g.remedyCommand}\``;
    } else if (g.remedyInstruction) {
      remedyText = g.remedyInstruction.replace(/\|/g, '\\|');
    }
    lines.push(`| ${statusIcon} | **${g.title}** | ${cleanReason} | ${remedyText} |`);
  }

  lines.push('');
  lines.push(`### 📊 Summary`);
  lines.push(`- **Total Guards:** ${result.summary.total}`);
  lines.push(`- **Passed:** ${result.summary.passed}`);
  lines.push(`- **Failed:** ${result.summary.failed}`);
  lines.push(`- **Warnings:** ${result.summary.warned}`);
  lines.push(`- **Skipped:** ${result.summary.skipped}`);
  lines.push('');

  if (!isApproved) {
    lines.push(`> [!CAUTION]`);
    lines.push(`> **Pull Request Merge Blocked**: Please resolve the failing guardian checks listed above before requesting merge.`);

    if (result.remediation) {
      const { fixableCount, manualCount, autoFixCommand, actions } = result.remediation;
      if ((fixableCount > 0 || manualCount > 0) && actions?.length) {
        lines.push('');
        lines.push(`### 🛠️ ${t('gate.remediationTitle') || 'Remediation Guidance'}`);
        lines.push('');
        if (fixableCount > 0 && autoFixCommand) {
          lines.push(`> [!TIP]`);
          lines.push(`> **${t('gate.tipOneClickTitle') || 'One-Click Local Auto-Repair'}**: ${t('gate.tipOneClickDesc', { count: fixableCount }) || `Run the following command in your terminal before pushing to auto-repair ${fixableCount} issue(s):`}`);
          lines.push(`> \`\`\`bash`);
          lines.push(`> ${autoFixCommand}`);
          lines.push(`> \`\`\``);
          lines.push('');
        } else if (manualCount > 0) {
          lines.push(`> [!IMPORTANT]`);
          lines.push(`> **${t('gate.tipManualTitle') || 'Manual Action Required'}**: ${t('gate.tipManualDesc', { count: manualCount }) || `All ${manualCount} issue(s) require manual code or configuration modifications:`}`);
          lines.push('');
        }

        lines.push(`| ${t('gate.tblColGuard') || 'Guardian'} | ${t('gate.tblColGap') || 'Gap ID'} | ${t('gate.tblColType') || 'Resolution'} | ${t('gate.tblColAction') || 'Action / Command'} |`);
        lines.push(`| :--- | :---: | :---: | :--- |`);

        for (const act of actions) {
          const typeBadge = act.fixable
            ? (t('gate.typeAutoFix') || '⚡ Auto-Fix')
            : (t('gate.typeManual') || '⚠️ Manual');
          const gapIdCode = act.gapId ? `\`${act.gapId}\`` : '-';
          const actionCmdOrDesc = act.command
            ? `\`${act.command}\``
            : (act.instruction || '-').replace(/\|/g, '\\|');
          lines.push(`| **${act.title}** | ${gapIdCode} | ${typeBadge} | ${actionCmdOrDesc} |`);
        }
      }
    }
  } else {
    lines.push(`> [!NOTE]`);
    lines.push(`> **All Checks Passed**: The AI-Native workflow integrity and quality baselines are verified.`);
  }

  const dagSection = buildDagCiSummarySection(result.target, { strict: result.strict, lang: resolveLangFromT(t) });
  if (dagSection) {
    lines.push(dagSection);
  }

  return lines.join('\n');
}

function ensureCiNotExists(filePath, relLabel, force, t) {
  if (fs.existsSync(filePath) && !force) {
    const err = new Error(t('gate.ciExists', { path: relLabel }));
    err.code = 'CONFIG_EXISTS';
    throw err;
  }
}

/**
 * 生成 CI 自动化工作流配置
 */
export function generateCiWorkflow({ provider = 'github', target, t, force = false }) {
  const normProvider = String(provider).toLowerCase();
  // 审计修复 2026-11-27：生成的工作流与安装模板同标准——kit 固定到生成本文件的 CLI 版本
  // （readKitVersion 是 src 侧唯一版本源），不跑 registry 浮动 latest。
  const kitVersion = readKitVersion();
  if (normProvider === 'gitlab') {
    const gitlabPath = path.join(target, '.gitlab-ci.yml');
    // 审查遗留批 2026-11-23：已存在的 CI 配置不再无条件覆盖（fail-closed）；--force 才允许覆盖。
    ensureCiNotExists(gitlabPath, '.gitlab-ci.yml', force, t);
    const content = `# AI-Native Zero-Trust Quality Gate
ai-gate:
  stage: test
  image: node:22-alpine
  script:
    - npx --yes agentic-flow-kit@${kitVersion} gate --strict --markdown --out gate-summary.md
  artifacts:
    paths:
      - gate-summary.md
    when: always
  rules:
    - if: '$CI_PIPELINE_SOURCE == "merge_request_event"'
    - if: '$CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH'
`;
    fs.writeFileSync(gitlabPath, content, 'utf8');
    return { path: gitlabPath, content, created: true };
  }

  // GitHub Actions (默认)
  const ghDir = path.join(target, '.github', 'workflows');
  const ghPath = path.join(ghDir, 'ai-gate.yml');
  ensureCiNotExists(ghPath, '.github/workflows/ai-gate.yml', force, t);
  // D25 补全：安装器写入的 ci.yml 已跑完整本地门禁；再生成 ai-gate.yml 会让同一 push 跑两条
  // 口径不同的流水线。只按 kit 标记识别（用户自己的同名文件不拦），--force 仍允许覆盖。
  const installedCi = path.join(ghDir, 'ci.yml');
  let installedText = '';
  try {
    installedText = fs.readFileSync(installedCi, 'utf8');
  } catch {
    /* 不存在/不可读：不按本 kit 流水线处理 */
  }
  if (!force && /^name:\s*ai-native-gates\s*$/m.test(installedText)) {
    const err = new Error(
      `${t('gate.ciExists', { path: '.github/workflows/ci.yml' })}\n${t('gate.ciInstalledHint')}`
    );
    err.code = 'CONFIG_EXISTS';
    throw err;
  }
  fs.mkdirSync(ghDir, { recursive: true });
  const content = `name: AI-Native Zero-Trust Quality Gate

on:
  pull_request:
    branches: [main, master, develop]
  push:
    branches: [main, master]

# 最小令牌权限：门禁只读仓库内容（审计修复 2026-11-27：此前未声明，继承默认 scope）。
permissions:
  contents: read

jobs:
  ai-gate:
    name: Agentic Flow Quality Gate
    runs-on: ubuntu-latest
    steps:
      # 审计修复 2026-11-27：第三方 action 按完整 commit SHA 固定（tag 注释仅供参考），防 tag 被移动。
      - name: Checkout Repository
        uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0

      - name: Setup Node.js (>=22)
        uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4.4.0
        with:
          node-version: '>=22'

      - name: Run AI-Native Quality Gatekeeper
        run: |
          npx --yes agentic-flow-kit@${kitVersion} gate --strict --markdown --out gate-summary.md

      - name: Attach Gate Summary to GitHub Step Summary
        if: always()
        run: |
          if [ -f gate-summary.md ]; then
            cat gate-summary.md >> $GITHUB_STEP_SUMMARY
          fi
`;
  fs.writeFileSync(ghPath, content, 'utf8');
  return { path: ghPath, content, created: true };
}
