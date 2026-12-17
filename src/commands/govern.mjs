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
import {
  readCircuitState,
  resetCircuit,
  readTaintLedger,
  clearTaintLedger,
} from '../governance/runtime-defense.mjs';
import {
  ASBOM_REL,
  buildAsbom,
  readAsbom,
  writeAsbom,
  verifyAsbomIntegrity,
  exportAsbom,
} from '../governance/sbom.mjs';
import {
  readTrustStore,
  addAllowedSigner,
  removeAllowedSigner,
} from '../governance/supply-chain.mjs';
import {
  readAgentContracts,
  initDefaultAgentContracts,
  enforceAgentBoundary,
  auditWorkspaceAgentGateway,
  queryGatewayAuditReport,
} from '../governance/agent-gateway.mjs';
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
  const assurance = posture.assurance;
  if (assurance) {
    const s = assurance.summary;
    lines.push(
      `${bold(t('govern.postureAssurance') || '治理保障级别')}: ${bold(assurance.level)}  ` +
      `${dim(`configured=${s.configured} validated=${s.validated} enforced=${s.enforced} evidenced=${s.evidenced}`)}`,
    );
  }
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

  if (posture.workflow) {
    const wf = posture.workflow;
    const s = wf.summary || {};
    lines.push(dim('─'.repeat(68)));
    lines.push(
      `${bold(t('govern.workflowSummaryTitle') || '工作流事实')}: `
      + `${wf.runId} [${wf.status}] ${s.completed || 0}/${s.totalNodes || 0} `
      + `(failed=${s.failed || 0}, blocked=${s.blocked || 0}, conflicts=${s.worktreeConflicts || 0})`,
    );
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

  lines.push(bold(t('govern.fixScaffoldTitle', { count: applied.length }) || `已创建治理脚手架 [${applied.length}]:`));
  if (applied.length === 0) {
    lines.push(dim(`  (${t('govern.fixNoneApplied') || '无需要应用的自动修复项'})`));
  } else {
    for (const item of applied) {
      const act = dryRun ? dim('[WOULD_CREATE]') : green('[SCAFFOLDED]');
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
  lines.push(dim(t('govern.fixScaffoldNote') || '仅创建或同步配置；不代表规则已强制或已有持续证据。'));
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
    if (transition.after.assurance) {
      lines.push(`  ${t('govern.postureAssurance') || '治理保障级别'}: ${transition.after.assurance.level}`);
    }
  }

  return box(cyan(bold(` flow-kit govern fix `)), lines).join('\n');
}

/**
 * 终端打印运行时熔断器状态视图
 */
function renderTerminalCircuit(circuit, t) {
  const lines = [];
  let stateTag = green('[CLOSED]');
  if (circuit.state === 'OPEN') stateTag = red('[OPEN]');
  else if (circuit.state === 'HALF_OPEN') stateTag = yellow('[HALF_OPEN]');

  lines.push(`${bold(t('govern.circuitState') || '熔断状态')}: ${stateTag}`);
  lines.push(`${dim(t('govern.circuitFailuresInWindow') || '窗口内失败次数')}: ${circuit.failuresInWindow || (circuit.failures?.length || 0)}`);
  lines.push(`${dim(t('govern.circuitProbationSuccesses') || '试探成功次数')}: ${circuit.halfOpenSuccesses || 0}`);
  lines.push(`${dim(t('govern.circuitLastTransition') || '最后转换时间')}: ${circuit.lastTransition || 'N/A'}`);
  if (circuit.reason) {
    lines.push(`${dim('↳')} ${circuit.reason}`);
  }
  return box(cyan(bold(` flow-kit govern circuit `)), lines).join('\n');
}

/**
 * 终端打印指令污染追踪台账视图
 */
function renderTerminalTaint(ledger, t) {
  const lines = [];
  const total = ledger.events.length;
  const active = ledger.activeCount || ledger.events.filter((e) => !e.resolved).length;
  const critical = ledger.events.filter((e) => !e.resolved && e.severity === 'critical').length;

  lines.push(
    `${t('govern.taintTotal') || '总事件数'}: ${total}  |  ` +
    `${yellow(`${t('govern.taintActive') || '未解决'}: ${active}`)}  |  ` +
    `${critical > 0 ? red(`${t('govern.taintCritical') || '高危'}: ${critical}`) : dim(`${t('govern.taintCritical') || '高危'}: 0`)}`
  );
  lines.push(dim('─'.repeat(68)));

  if (total === 0) {
    lines.push(green(`✓ ${t('govern.taintEmpty') || '无指令注入与污染事件记录'}`));
  } else {
    for (const ev of ledger.events.slice(-5)) {
      const tag = ev.severity === 'critical' ? red('[CRIT]') : yellow('[WARN]');
      const resolvedTag = ev.resolved ? dim('[RESOLVED]') : red('[ACTIVE]');
      lines.push(`${tag} ${resolvedTag} ${bold(ev.source || 'unknown')} - ${dim(ev.timestamp || '')}`);
      if (ev.sinkPath) {
        lines.push(`       ${dim('sink:')} ${ev.sinkPath}`);
      }
      if (Array.isArray(ev.findings)) {
        for (const f of ev.findings) {
          lines.push(`       ${dim('↳')} ${f.name} (${f.id})`);
        }
      }
    }
  }

  return box(cyan(bold(` flow-kit govern taint `)), lines).join('\n');
}

/**
 * 终端打印 A-SBOM 软件物料清单视图
 */
function renderTerminalSbom(asbom, integrity, t) {
  const lines = [];
  if (!asbom) {
    lines.push(yellow(bold(`[NOT FOUND] ${t('govern.gapSbomMissing') || '未生成 A-SBOM 软件物料清单'}`)));
    lines.push(dim('Run `flow-kit govern sbom generate` to build a baseline manifest.'));
    return box(cyan(bold(` flow-kit govern sbom `)), lines).join('\n');
  }

  const validTag = integrity?.valid ? green('[VALID]') : red('[DRIFT]');
  lines.push(
    `${bold('A-SBOM Spec')}: ${asbom.schema}  |  ${bold('Status')}: ${validTag}`
  );
  lines.push(
    `${bold('Root Hash')}: ${dim(asbom.rootDigest || asbom.rootHash || 'N/A')}  |  ${bold('Components')}: ${asbom.components?.length ?? asbom.componentsCount ?? 0}`
  );
  lines.push(dim('─'.repeat(68)));

  const br = asbom.breakdown || {
    prompts: (asbom.components || []).filter((c) => c.type === 'prompt-rule').length,
    skills: (asbom.components || []).filter((c) => c.type === 'skill').length,
    mcp: (asbom.components || []).filter((c) => c.type === 'mcp-service').length,
    models: (asbom.components || []).filter((c) => c.type === 'model-role').length,
  };
  lines.push(
    `Prompts: ${br.prompts || 0}  |  Skills: ${br.skills || 0}  |  MCP: ${br.mcp || 0}  |  Models: ${br.models || 0}`
  );

  if (integrity && !integrity.valid) {
    lines.push(dim('─'.repeat(68)));
    lines.push(red(bold('Drifts Detected:')));
    for (const d of (integrity.drift || []).slice(0, 5)) {
      lines.push(`  • ${red('[MODIFIED]')} ${d.name} (${d.type})`);
    }
    for (const a of (integrity.added || []).slice(0, 5)) {
      lines.push(`  • ${yellow('[UNTRACKED]')} ${a.name} (${a.type})`);
    }
    for (const m of (integrity.missing || []).slice(0, 5)) {
      lines.push(`  • ${red('[MISSING]')} ${m.name} (${m.type})`);
    }
  }

  return box(cyan(bold(` flow-kit govern sbom `)), lines).join('\n');
}

/**
 * 终端打印可信公钥签名者库视图
 */
function renderTerminalTrust(trustStore, t) {
  const lines = [];
  const signers = trustStore?.allowedSigners || [];
  lines.push(
    `${bold('Enforce Signed Skills')}: ${trustStore?.enforceSignedSkills ? red('[ENABLED]') : dim('[DISABLED]')}  |  ` +
    `${bold('Trusted Signers')}: ${signers.length}`
  );
  lines.push(dim('─'.repeat(68)));

  if (signers.length === 0) {
    lines.push(dim(t('govern.trustStoreEmpty') || '可信签名库中尚未登记受信任的公钥签名者'));
  } else {
    for (const s of signers) {
      lines.push(`• ${bold(s.id || 'unnamed')} - ${s.name || ''}`);
      lines.push(`  ${dim('Key:')} ${dim(s.publicKey ? s.publicKey.slice(0, 32) + '...' : 'N/A')}  ${dim('Algorithm:')} ${s.algorithm || 'ed25519'}`);
    }
  }

  return box(cyan(bold(` flow-kit govern trust `)), lines).join('\n');
}

/**
 * 终端打印多智能体防漂移网关视图
 */
function renderTerminalGateway(audit, t) {
  const lines = [];
  if (!audit.configured) {
    lines.push(red(bold(t('govern.gatewayMissing') || '✗ 多智能体防漂移网关未配置 (.agents/config/agent-contracts.json)')));
    lines.push(dim(t('govern.gatewayMissingHint') || '提示：运行 flow-kit govern gateway init 初始化默认智能体契约配置'));
    return box(red(bold(` flow-kit govern gateway `)), lines).join('\n');
  }

  lines.push(`${green('✓')} ${bold(t('govern.gatewayActive') || '多智能体防漂移网关配置已就绪')}`);
  lines.push(`${dim('Schema')}: ${audit.contracts?.$schema || 'v1'}`);
  lines.push(`${dim(t('govern.gatewayRolesCount') || '受守护角色数')}: ${Object.keys(audit.contracts?.roles || {}).length}`);
  lines.push(`${dim(t('govern.gatewayMaxOscillations') || '振荡熔断阈值')}: ${audit.contracts?.defaultMaxOscillations ?? 3} 次往返`);
  lines.push(`${dim(t('govern.gatewayEnforceHetero') || '强制异构审查')}: ${audit.contracts?.enforceHeterogeneousReview ? green('true') : yellow('false')}`);
  lines.push(dim('─'.repeat(68)));

  for (const [role, def] of Object.entries(audit.contracts?.roles || {})) {
    lines.push(`${cyan(bold(`[${role}]`))} ${dim(def.description || '')}`);
    lines.push(`  ${dim('↳ 允许下游')}: ${def.allowedDownstream?.join(', ') || dim('(none)')}`);
    lines.push(`  ${dim('↳ 可写边界')}: ${def.writablePaths?.join(', ') || dim('(none)')}`);
  }

  if (audit.violations?.length > 0) {
    lines.push(dim('─'.repeat(68)));
    lines.push(red(bold(`! 检测到 ${audit.violations.length} 条未解决的越权事件:`)));
    for (const v of audit.violations.slice(0, 3)) {
      lines.push(`  ${red('✗')} [${v.role}] ${v.filePath}: ${v.reason || v.code}`);
    }
  }

  return box(cyan(bold(` flow-kit govern gateway `)), lines).join('\n');
}

function governHelp(lang) {
  return lang === 'en'
    ? `Usage: flow-kit govern [status|posture|report|fix|circuit|taint|sbom|trust|gateway] [options]

Subcommands:
  status    Run all 11 governance probes and print the status table
  posture   Maturity dashboard (default): tier, four-dimension radar, gap analysis
  report    Export the compliance audit report (--format markdown|html|json, --out <file>)
  fix       Self-heal governance gaps (--gap <id> | --tier <L1..L4>; --dry-run preview; --force overwrite)
  circuit   Inspect or reset runtime circuit breaker (flow-kit govern circuit [status|reset])
  taint     Inspect or clear prompt injection taint ledger (flow-kit govern taint [status|clear])
  sbom      Manage AI Software Bill of Materials (status|generate|verify|export)
  trust     Manage supply chain trusted signers store (list|add|remove)
  gateway   Manage multi-agent drift & boundary gateway (status|audit|validate|init)

Options:
  --target <dir>   Target project directory (default: cwd)
  --json           Output JSON
  --strict         Strict mode (status forbids warnings; posture requires L3+)
  -h, --help       Show this help message`
    : `用法: flow-kit govern [status|posture|report|fix|circuit|taint|sbom|trust|gateway] [选项]

子命令:
  status    运行全要素 11 大治理探针并输出状态清单
  posture   成熟度态势大盘（默认）：等级定级、四维雷达、差距分析
  report    导出治理合规审计报告（--format markdown|html|json，--out <file>）
  fix       治理差距自愈修复（--gap <id> 或 --tier <L1..L4>；--dry-run 预览；--force 覆盖）
  circuit   查看或重置运行时熔断器状态（flow-kit govern circuit [status|reset]）
  taint     查看或清理提示词注入污染台账（flow-kit govern taint [status|clear]）
  sbom      管理 AI 软件物料清单 A-SBOM（status|generate|verify|export）
  trust     管理软件供应链可信签名者仓库（list|add|remove）
  gateway   管理多智能体防漂移网关与角色沙箱（status|audit|validate|init）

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
  const isCircuit = sub === 'circuit';
  const isTaint = sub === 'taint';
  const isSbom = sub === 'sbom';
  const isTrust = sub === 'trust';
  const isGateway = sub === 'gateway';
  const isPosture = sub === 'posture' || flag(args, 'posture') || (!isStatus && !isReport && !isFix && !isCircuit && !isTaint && !isSbom && !isTrust && !isGateway);

  const isJson = flag(args, 'json');
  const isStrict = flag(args, 'strict');

  // 1. 运行时熔断器管理子命令 (govern circuit [status|reset])
  if (isCircuit) {
    const action = (args._[2] || 'status').toLowerCase();
    if (action === 'reset') {
      const state = resetCircuit(target, { operator: 'cli', reason: 'manual reset via govern circuit reset' });
      if (isJson) {
        console.log(JSON.stringify({ command: 'govern circuit reset', ...state }, null, 2));
      } else {
        console.log(green(`✓ ${t('govern.circuitResetSuccess') || 'Circuit breaker has been reset to CLOSED state.'}`));
      }
      return 0;
    }

    const state = readCircuitState(target);
    if (isJson) {
      console.log(JSON.stringify({ command: 'govern circuit status', ...state }, null, 2));
    } else {
      console.log(renderTerminalCircuit(state, t));
    }
    return state.state === 'OPEN' ? 1 : 0;
  }

  // 2. 指令污染与注入事件管理子命令 (govern taint [status|clear])
  if (isTaint) {
    const action = (args._[2] || 'status').toLowerCase();
    if (action === 'clear') {
      const res = clearTaintLedger(target);
      if (isJson) {
        console.log(JSON.stringify({ command: 'govern taint clear', ...res }, null, 2));
      } else {
        console.log(green(`✓ ${t('govern.taintClearedSuccess', { count: res.cleared }) || `Cleared ${res.cleared} taint event(s) from ledger.`}`));
      }
      return 0;
    }

    const ledger = readTaintLedger(target);
    if (isJson) {
      console.log(JSON.stringify({ command: 'govern taint status', ...ledger }, null, 2));
    } else {
      console.log(renderTerminalTaint(ledger, t));
    }
    const criticalUnresolved = ledger.events.filter((e) => !e.resolved && e.severity === 'critical').length;
    return criticalUnresolved > 0 ? 1 : 0;
  }

  // 3. A-SBOM 软件物料清单子命令 (govern sbom [status|generate|verify|export])
  if (isSbom) {
    const action = (args._[2] || 'status').toLowerCase();
    if (action === 'generate') {
      const asbom = buildAsbom(target);
      writeAsbom(target, asbom);
      if (isJson) {
        console.log(JSON.stringify({ command: 'govern sbom generate', ...asbom }, null, 2));
      } else {
        const msg = t('govern.sbomGeneratedSuccess', {
          path: ASBOM_REL,
          count: asbom.components?.length ?? asbom.componentsCount ?? 0,
          hash: asbom.rootDigest || asbom.rootHash || '',
        }) || `A-SBOM generated: ${ASBOM_REL} (${asbom.components?.length ?? 0} components, rootHash: ${asbom.rootDigest || ''})`;
        console.log(green(`✓ ${msg}`));
      }
      return 0;
    }

    if (action === 'verify') {
      const asbom = readAsbom(target);
      const integrity = asbom ? verifyAsbomIntegrity(target, asbom) : { valid: false, reason: 'missing' };
      if (isJson) {
        console.log(JSON.stringify({ command: 'govern sbom verify', ...integrity }, null, 2));
      } else if (integrity.valid) {
        console.log(green(`✓ ${t('govern.sbomVerifySuccess') || 'A-SBOM verification passed: 0 drifts detected.'}`));
      } else {
        const detail = integrity.asbomExists
          ? (t('govern.sbomVerifyFailed') || 'A-SBOM verification failed: drifts or untracked assets detected.')
          : (t('govern.gapSbomMissing') || 'A-SBOM not found.');
        console.log(red(`✗ ${detail}`));
        if (integrity.drift?.length) {
          console.log(red(`  Modified: ${integrity.drift.map((d) => d.name).join(', ')}`));
        }
        if (integrity.added?.length) {
          console.log(yellow(`  Untracked: ${integrity.added.map((a) => a.name).join(', ')}`));
        }
        if (integrity.missing?.length) {
          console.log(red(`  Missing: ${integrity.missing.map((m) => m.name).join(', ')}`));
        }
      }
      return integrity.valid ? 0 : 1;
    }

    if (action === 'export') {
      const asbom = readAsbom(target) || buildAsbom(target);
      const format = String(args.format || 'cyclonedx').toLowerCase();
      const exported = exportAsbom(asbom, { format });
      const outPath = args.out || args.output;
      if (outPath) {
        const resolvedOut = path.resolve(outPath);
        fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
        fs.writeFileSync(resolvedOut, exported, 'utf8');
        console.log(green(`✓ Exported A-SBOM (${format}) to: ${resolvedOut}`));
        return 0;
      }
      console.log(exported);
      return 0;
    }

    // 默认 status
    const asbom = readAsbom(target);
    const integrity = asbom ? verifyAsbomIntegrity(target, asbom) : null;
    if (isJson) {
      console.log(JSON.stringify({ command: 'govern sbom status', asbom, integrity }, null, 2));
    } else {
      console.log(renderTerminalSbom(asbom, integrity, t));
    }
    return asbom && integrity?.valid ? 0 : 1;
  }

  // 4. 供应链可信签名库子命令 (govern trust [list|add|remove])
  if (isTrust) {
    const action = (args._[2] || 'list').toLowerCase();
    if (action === 'add') {
      const key = args.key || args.publicKey || args.fingerprint;
      const id = args.id || args.fingerprint;
      const name = args.name;
      if (!key) {
        console.error(red('Error: --key or --fingerprint is required to add trusted signer'));
        return 1;
      }
      const updated = addAllowedSigner(target, { id, name, publicKey: key, fingerprint: args.fingerprint });
      if (isJson) {
        console.log(JSON.stringify({ command: 'govern trust add', ...updated }, null, 2));
      } else {
        console.log(green(`✓ ${t('govern.trustSignerAdded', { id: id || 'key', name: name || '' }) || `Added trusted signer: ${id || key.slice(0, 16)}`}`));
      }
      return 0;
    }

    if (action === 'remove') {
      const id = args.id || args.fingerprint || args._[3];
      if (!id) {
        console.error(red('Error: --id or --fingerprint is required to remove trusted signer'));
        return 1;
      }
      const updated = removeAllowedSigner(target, id);
      if (isJson) {
        console.log(JSON.stringify({ command: 'govern trust remove', ...updated }, null, 2));
      } else {
        console.log(green(`✓ ${t('govern.trustSignerRemoved', { id }) || `Removed trusted signer: ${id}`}`));
      }
      return 0;
    }

    // 默认 list
    const store = readTrustStore(target);
    if (isJson) {
      console.log(JSON.stringify({ command: 'govern trust list', ...store }, null, 2));
    } else {
      console.log(renderTerminalTrust(store, t));
    }
    return 0;
  }

  // 5. 多智能体防漂移网关子命令 (govern gateway [status|audit|validate|init])
  if (isGateway) {
    const action = (args._[2] || 'status').toLowerCase();
    const isForce = flag(args, 'force');

    if (action === 'init') {
      const res = initDefaultAgentContracts(target, { force: isForce });
      if (isJson) {
        console.log(JSON.stringify({ command: 'govern gateway init', ...res }, null, 2));
      } else if (!res.applied) {
        console.log(yellow(`! ${t('govern.gatewayInitSkipped') || '多智能体契约配置已存在，跳过初始化（可用 --force 强制覆盖）'}`));
      } else {
        console.log(green(`✓ ${t('govern.gatewayInitSuccess') || '已初始化多智能体防漂移契约配置 (.agents/config/agent-contracts.json)'}`));
      }
      return 0;
    }

    if (action === 'validate') {
      const role = args.role || args._[3];
      const filePath = args.path || args.file || args._[4];
      const opAction = (args.action || 'write').toLowerCase();
      if (!role || !filePath) {
        console.error(red('Error: --role and --path are required for govern gateway validate'));
        return 1;
      }
      const check = enforceAgentBoundary(target, { role, filePath, action: opAction });
      if (isJson) {
        console.log(JSON.stringify({ command: 'govern gateway validate', ...check }, null, 2));
      } else if (check.allowed) {
        console.log(green(`✓ ${t('govern.gatewayValidateAllowed', { role, path: filePath }) || `角色 [${role}] 操作 [${filePath}] 合规允许`}`));
      } else {
        console.error(red(`✗ ${t('govern.gatewayValidateBlocked', { role, path: filePath, reason: check.reason }) || `角色 [${role}] 操作 [${filePath}] 被网关阻断: ${check.reason}`}`));
      }
      return check.allowed ? 0 : 1;
    }

    if (action === 'audit') {
      const limit = Number(args.limit) || 20;
      const violationsOnly = flag(args, 'violations');
      const report = queryGatewayAuditReport(target, { limit, violationsOnly });
      const events = report.entries;
      if (isJson) {
        console.log(JSON.stringify({ command: 'govern gateway audit', events, auditHealth: { skipped: report.skipped, error: report.error } }, null, 2));
      } else {
        if (report.skipped > 0 || report.error) {
          const detail = report.error ? `读取失败: ${report.error}` : `损坏 ${report.skipped} 行`;
          console.log(yellow(`⚠ ${t('govern.gatewayAuditDegraded') || '网关审计日志不完整'}：${detail}`));
        }
        if (events.length === 0) {
          console.log(green(`✓ ${t('govern.gatewayAuditEmpty') || '多智能体网关审计日志中暂无越权或异常事件'}`));
        } else {
          console.log(cyan(bold(`─── 多智能体网关审计流水 (最近 ${events.length} 条) ───`)));
          for (const ev of events) {
            const mark = ev.allowed === false ? red('[BLOCK]') : green('[ALLOW]');
            console.log(`${mark} ${dim(ev.timestamp)} [${ev.role || 'unknown'}] -> ${ev.filePath || ''} (${ev.action || ''})`);
            if (ev.reason) console.log(`       ${dim('↳')} ${red(ev.reason)}`);
          }
        }
      }
      return 0;
    }

    // 默认 status
    const audit = auditWorkspaceAgentGateway(target);
    if (isJson) {
      console.log(JSON.stringify({ command: 'govern gateway status', ...audit }, null, 2));
    } else {
      console.log(renderTerminalGateway(audit, t));
    }
    return audit.configured && audit.valid ? 0 : 1;
  }

  // 3. 自动修复子命令 (govern fix)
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
      const assuranceLevel = fixResult.transition?.after?.assurance?.level;
      return remainingCount === 0 && (assuranceLevel === 'enforced' || assuranceLevel === 'evidenced') ? 0 : 1;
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
