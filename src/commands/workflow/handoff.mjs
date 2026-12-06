import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { flag } from '../../cli/args.mjs';
import { RUNTIME_SCRIPTS } from '../../install/runtime-paths.mjs';
import { scanTaint, generateHandoffId } from '../../install/handoff.mjs';
import { parseDocHeader, scanPipelineRuns, findActivePlan } from './shared.mjs';

export async function handoffCommand(ctx) {
  const { args, t, target, isJson, isStrict, isEn, positionalAfterSub } = ctx;

  const subAction = (positionalAfterSub[0] || '').toLowerCase();
  const isList = subAction === 'list';
  const isShow = subAction === 'show' || (subAction.endsWith('.md') && fs.existsSync(path.resolve(target, subAction)));
  const isDryRun = flag(args, 'dry-run');

  const handoffsDir = path.join(target, 'workflow', 'handoffs');

  // 1. List action
  if (isList) {
    const cards = [];
    if (fs.existsSync(handoffsDir)) {
      try {
        const files = fs.readdirSync(handoffsDir, { withFileTypes: true });
        for (const f of files) {
          if (!f.isFile() || !f.name.endsWith('.md') || f.name.startsWith('_')) continue;
          const fullPath = path.join(handoffsDir, f.name);
          try {
            const content = fs.readFileSync(fullPath, 'utf8');
            const { meta, title } = parseDocHeader(content);
            const stat = fs.statSync(fullPath);
            cards.push({
              file: path.join('workflow', 'handoffs', f.name).replace(/\\/g, '/'),
              id: meta.id || f.name.replace(/\.md$/, ''),
              task: meta.task || meta.topic || 'general',
              date: meta.date || '',
              from: meta.from || 'unknown',
              to: meta.to || 'unknown',
              status: meta.status || 'ready',
              title,
              mtime: stat.mtimeMs,
            });
          } catch {
            continue;
          }
        }
      } catch {
        // ignore read error
      }
    }
    cards.sort((a, b) => b.mtime - a.mtime);

    if (isJson) {
      console.log(JSON.stringify({
        ok: true,
        total: cards.length,
        handoffs: cards,
      }, null, 2));
      return 0;
    }

    if (cards.length === 0) {
      console.log(t('workflow.handoffNone'));
      return 0;
    }

    console.log(t('workflow.handoffListTitle', { count: cards.length }));
    for (const c of cards) {
      console.log(`  - ${c.file}: ${c.from} ➔ ${c.to} [${c.status}] (task: ${c.task}${c.title ? `, ${c.title}` : ''})`);
    }
    return 0;
  }

  // 2. Show action
  if (subAction === 'show' || isShow) {
    const query = (subAction === 'show' ? positionalAfterSub[1] : subAction) || '';
    let targetCard = null;

    if (query) {
      const directAbs = path.isAbsolute(query) ? query : path.resolve(target, query);
      if (fs.existsSync(directAbs) && fs.statSync(directAbs).isFile()) {
        targetCard = directAbs;
      } else if (fs.existsSync(handoffsDir)) {
        const files = fs.readdirSync(handoffsDir).filter((f) => f.endsWith('.md'));
        let matched = files.find((f) => f === query || f === `${query}.md` || f.includes(query));
        if (!matched) {
          for (const f of files) {
            try {
              const content = fs.readFileSync(path.join(handoffsDir, f), 'utf8');
              const { meta } = parseDocHeader(content);
              if (meta.id === query || meta.task === query) {
                matched = f;
                break;
              }
            } catch {
              // ignore
            }
          }
        }
        if (matched) {
          targetCard = path.join(handoffsDir, matched);
        }
      }
    } else if (fs.existsSync(handoffsDir)) {
      // Default: latest card
      const files = fs.readdirSync(handoffsDir, { withFileTypes: true })
        .filter((f) => f.isFile() && f.name.endsWith('.md') && !f.name.startsWith('_'))
        .map((f) => ({ name: f.name, path: path.join(handoffsDir, f.name), mtime: fs.statSync(path.join(handoffsDir, f.name)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime);
      if (files.length > 0) {
        targetCard = files[0].path;
      }
    }

    if (!targetCard || !fs.existsSync(targetCard)) {
      const msg = t('error.workflowHandoffNotFound', { file: query || 'latest' });
      if (isJson) {
        console.log(JSON.stringify({ ok: false, error: msg }, null, 2));
        return 1;
      }
      const err = new Error(msg);
      err.code = 'FILE_NOT_FOUND';
      throw err;
    }

    const rawContent = fs.readFileSync(targetCard, 'utf8');
    const { meta, title } = parseDocHeader(rawContent);

    if (isJson) {
      console.log(JSON.stringify({
        ok: true,
        file: path.relative(target, targetCard).replace(/\\/g, '/'),
        meta,
        title,
        content: rawContent,
      }, null, 2));
      return 0;
    }

    console.log(rawContent);
    return 0;
  }

  // 3. Create action (default or explicit create)
  const explicitPlan = args.plan
    || (positionalAfterSub.length > 0 && positionalAfterSub[0] !== 'create' && (positionalAfterSub[0].endsWith('.md') || positionalAfterSub[0].includes('plans/')) ? positionalAfterSub[0] : null);

  let planPath = explicitPlan;
  if (!planPath) {
    planPath = await findActivePlan(target);
  }

  let planRel = null;
  let planMeta = {};
  let planTitle = '';
  let planContent = '';

  if (planPath) {
    const absPlan = path.isAbsolute(planPath) ? planPath : path.resolve(target, planPath);
    if (fs.existsSync(absPlan) && fs.statSync(absPlan).isFile()) {
      planRel = path.relative(target, absPlan).replace(/\\/g, '/');
      try {
        planContent = fs.readFileSync(absPlan, 'utf8');
        const parsed = parseDocHeader(planContent);
        planMeta = parsed.meta;
        planTitle = parsed.title;
      } catch {
        // ignore
      }
    }
  }

  // 提取 Checklist 项目
  const completedItems = [];
  const openItems = [];
  if (planContent) {
    for (const line of planContent.split(/\r?\n/)) {
      const mDone = line.match(/^\s*-\s*\[[xX]\]\s*(.+)$/);
      if (mDone) {
        completedItems.push(mDone[1].trim());
        continue;
      }
      const mTodo = line.match(/^\s*-\s*\[\s\]\s*(.+)$/);
      if (mTodo) {
        openItems.push(mTodo[1].trim());
        continue;
      }
    }
  }

  if (args.todos) {
    const extraTodos = String(args.todos).split(/[,;\n]/).map((s) => s.trim()).filter(Boolean);
    openItems.push(...extraTodos);
  }

  // 提取 Git 改动面
  const changedFiles = [];
  const modified = [];
  const addedAndUntracked = [];
  try {
    const r = spawnSync('git', ['-c', 'core.quotepath=off', 'status', '--porcelain', '-uall'], { cwd: target, encoding: 'utf8' });
    if (r.status === 0) {
      for (const l of r.stdout.split(/\r?\n/).filter(Boolean)) {
        const st = l.slice(0, 2);
        const body = l.slice(3);
        const ren = body.match(/.* -> (.*)$/);
        const f = (ren ? ren[1] : body).trim().replace(/^"(.*)"$/, '$1').replace(/\\/g, '/');
        if (f.startsWith('workflow/handoffs/') || f.startsWith('.agents/handoffs/')) continue;
        changedFiles.push(f);
        if (st.includes('?') || st.includes('A')) {
          addedAndUntracked.push(f);
        } else {
          modified.push(f);
        }
      }
    }
  } catch {
    // git unavailable
  }

  // 若 git 无改动但 plan 声明了文件，提取作为触碰集备选
  if (changedFiles.length === 0 && planPath) {
    const absPlan = path.isAbsolute(planPath) ? planPath : path.resolve(target, planPath);
    const checkScopeScript = path.join(RUNTIME_SCRIPTS, 'check-scope.mjs');
    if (fs.existsSync(absPlan) && fs.existsSync(checkScopeScript)) {
      try {
        const mod = await import(pathToFileURL(checkScopeScript).href);
        if (mod.extractDeclared) {
          const declared = mod.extractDeclared(absPlan);
          if (declared && declared.length > 0) {
            for (const d of declared) {
              changedFiles.push(d);
              modified.push(d);
            }
          }
        }
      } catch {
        // ignore
      }
    }
  }

  // 任务代号与角色
  const explicitTask = args.task || args.topic;
  let taskSlug = explicitTask;
  if (!taskSlug) {
    if (planMeta.name) taskSlug = planMeta.name;
    else if (planRel) {
      const baseName = path.basename(planRel, '.md');
      taskSlug = baseName.replace(/^\d{4}-\d{2}-\d{2}-/, '');
    } else {
      taskSlug = 'task';
    }
  }
  taskSlug = String(taskSlug).trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'task';

  const fromRole = args.from || 'lead';
  const toRole = args.to || 'coder';
  const date = new Date().toISOString().slice(0, 10);
  const handoffId = generateHandoffId();

  // 流水线 Run 链接
  let linkedRun = null;
  if (args.run) {
    linkedRun = { id: String(args.run) };
  } else {
    const pipelineStatus = scanPipelineRuns(target);
    if (pipelineStatus.activeRun) {
      linkedRun = pipelineStatus.activeRun;
    }
  }

  // 摘要与假设
  const rawSummary = args.summary
    ? String(args.summary).trim()
    : (planRel
      ? (isEn ? `Advancing task based on ${planRel}, partial verification complete, handing off pending todos.` : `基于计划 ${planRel} 推进中，已完成部分验证，交接剩余待办。`)
      : (isEn ? `Context convergence and task handoff for ${taskSlug}.` : `会话上下文收敛与任务交接（${taskSlug}）。`));

  const assumptions = args.assumptions
    ? String(args.assumptions).split(/[,;]/).map((s) => s.trim()).filter(Boolean)
    : [];

  // 污点与敏感信息扫描
  const taintSummary = scanTaint(rawSummary);
  const taintAssumptions = scanTaint(assumptions.join('\n'));
  const taintTodos = scanTaint(openItems.join('\n'));
  const allFindings = [...taintSummary.findings, ...taintAssumptions.findings, ...taintTodos.findings];

  const hasSecretLeak = allFindings.some((f) => f.type === 'SECRET_LEAK' || f.type === 'SECRET_FILE');
  const hasSuspiciousDirective = allFindings.some((f) => f.type === 'SUSPICIOUS_DIRECTIVE');

  if (hasSecretLeak || (isStrict && hasSuspiciousDirective)) {
    const detail = allFindings.map((f) => `${f.type}: ${f.name}`).join('; ');
    const errMsg = t('error.workflowHandoffTainted', { detail });
    if (isJson) {
      console.log(JSON.stringify({
        ok: false,
        error: errMsg,
        code: 'CONTEXT_TAINTED',
        taintFindings: allFindings,
      }, null, 2));
      return 1;
    }
    const err = new Error(errMsg);
    err.code = 'CONTEXT_TAINTED';
    throw err;
  }

  // 渲染卡片内容
  const cardRel = (args.out
    ? path.relative(target, path.resolve(target, args.out))
    : path.join('workflow', 'handoffs', `${date}-${taskSlug}.md`)).replace(/\\/g, '/');
  const absCard = path.resolve(target, cardRel);

  const displayTitle = planTitle || explicitTask || taskSlug;
  const stage = linkedRun ? `${linkedRun.stage || 'in-flight'}` : 'implementation';
  const cardStatus = openItems.length === 0 && completedItems.length > 0 ? 'completed' : 'ready';

  const cardLines = isEn ? [
    '---',
    'type: handoff',
    `id: ${handoffId}`,
    `task: ${taskSlug}`,
    `plan: ${planRel || 'none'}`,
    `date: ${date}`,
    `from: ${fromRole}`,
    `to: ${toRole}`,
    `status: ${cardStatus}`,
    ...(linkedRun ? [`run: ${linkedRun.runId || linkedRun.id}`] : []),
    '---',
    '',
    `# Task Handoff Card — ${date} ${displayTitle}`,
    '',
    '## 1. Background & Core Objectives',
    `- **Task**: \`${taskSlug}\``,
    `- **Handoff**: \`${fromRole}\` ➔ \`${toRole}\``,
    `- **Associated Plan**: \`${planRel || 'none'}\``,
    `- **Current Stage**: \`${stage}\``,
    `- **Summary**: ${rawSummary}`,
    '',
    '## 2. Touch-Set & Changed Files',
    `- **Modified Files** (${modified.length}):`,
    ...(modified.length > 0 ? modified.map((f) => `  - \`${f}\``) : ['  - (none)']),
    `- **Added Files** (${addedAndUntracked.length}):`,
    ...(addedAndUntracked.length > 0 ? addedAndUntracked.map((f) => `  - \`${f}\``) : ['  - (none)']),
    '',
    '## 3. Key Architectural Decisions & Constraints',
    '- **Zero External Dependencies**: Use native Node.js APIs and approved project libraries.',
    '- **Contract Compatibility**: Maintain backward compatibility for state machine and public commands.',
    ...(assumptions.length > 0 ? assumptions.map((a) => `- **Assumption**: ${a}`) : ['- **Discipline**: Follow minimal diff surgery principles.']),
    '',
    '## 4. Verification Status & Remaining Todos',
    '- **Completed**:',
    ...(completedItems.length > 0 ? completedItems.map((item) => `  - [x] ${item}`) : ['  - (none recorded)']),
    '- **Remaining Checklist**:',
    ...(openItems.length > 0 ? openItems.map((item) => `  - [ ] ${item}`) : ['  - [ ] Continue development and verification']),
    '',
    '## 5. Session Resumption Guide',
    'When opening a fresh session, submit the following prompt to seamlessly resume work:',
    `> Resume task \`${taskSlug}\`. First read handoff card \`${cardRel}\` and associated plan \`${planRel || 'workflow/plans/'}\`. Currently in \`${toRole}\` stage; please continue completing the remaining checklist items and run quality gates.`,
    '',
  ] : [
    '---',
    'type: handoff',
    `id: ${handoffId}`,
    `task: ${taskSlug}`,
    `plan: ${planRel || 'none'}`,
    `date: ${date}`,
    `from: ${fromRole}`,
    `to: ${toRole}`,
    `status: ${cardStatus}`,
    ...(linkedRun ? [`run: ${linkedRun.runId || linkedRun.id}`] : []),
    '---',
    '',
    `# 任务交接卡片 — ${date} ${displayTitle}`,
    '',
    '## 1. 任务背景与核心目标',
    `- **任务代号**: \`${taskSlug}\``,
    `- **交接方向**: \`${fromRole}\` ➔ \`${toRole}\``,
    `- **关联计划**: \`${planRel || 'none'}\``,
    `- **当前阶段**: \`${stage}\``,
    `- **核心摘要**: ${rawSummary}`,
    '',
    '## 2. 代码触碰集与改动面 (Touch-Set)',
    `- **修改文件** (${modified.length} 个):`,
    ...(modified.length > 0 ? modified.map((f) => `  - \`${f}\``) : ['  - （无）']),
    `- **新增文件** (${addedAndUntracked.length} 个):`,
    ...(addedAndUntracked.length > 0 ? addedAndUntracked.map((f) => `  - \`${f}\``) : ['  - （无）']),
    '',
    '## 3. 关键架构决策与约束',
    '- **技术规范**: 零外部依赖，使用 Node.js 原生 API 与已批准依赖。',
    '- **兼容契约**: 保持公共 API、CLI 语法与状态机向后兼容。',
    ...(assumptions.length > 0 ? assumptions.map((a) => `- **约束与假设**: ${a}`) : ['- **约束与假设**: 遵循最小 diff 与单源规范。']),
    '',
    '## 4. 验证状态与遗留待办',
    '- **已完成项**:',
    ...(completedItems.length > 0 ? completedItems.map((item) => `  - [x] ${item}`) : ['  - （无显式标记已完成项）']),
    '- **待完成项 (Checklist)**:',
    ...(openItems.length > 0 ? openItems.map((item) => `  - [ ] ${item}`) : ['  - [ ] 接续完成后续开发与验证']),
    '',
    '## 5. 新会话恢复指引 (Resume Guide)',
    '新会话开启时，向 Agent 发送以下提示词即可一键恢复上下文：',
    `> 继续推进任务 \`${taskSlug}\`。请先阅读交接卡片 \`${cardRel}\` 与关联计划 \`${planRel || 'workflow/plans/'}\`，当前处于 \`${toRole}\` 阶段，请直接接续完成待办列表中的剩余项并执行质量门禁。`,
    '',
  ];

  const cardBody = cardLines.join('\n');

  if (!isDryRun) {
    fs.mkdirSync(path.dirname(absCard), { recursive: true });
    fs.writeFileSync(absCard, cardBody, 'utf8');
  }

  if (isJson) {
    console.log(JSON.stringify({
      ok: true,
      id: handoffId,
      file: cardRel,
      path: cardRel,
      absPath: absCard,
      card: {
        id: handoffId,
        path: cardRel,
        plan: planRel,
        task: taskSlug,
        checklist: {
          total: openItems.length + completedItems.length,
          completed: completedItems.length,
          pending: openItems.length,
        },
        touchSet: changedFiles.map((f) => ({ file: f, modified: modified.includes(f) })),
      },
      task: taskSlug,
      date,
      from: fromRole,
      to: toRole,
      status: cardStatus,
      plan: planRel,
      stage,
      touchSet: {
        total: changedFiles.length,
        modified,
        added: addedAndUntracked,
      },
      checklist: {
        total: openItems.length + completedItems.length,
        completed: completedItems.length,
        pending: openItems.length,
      },
      openItems,
      completedItems,
      assumptions,
      summary: rawSummary,
      warnings: allFindings.filter((f) => f.type === 'SUSPICIOUS_DIRECTIVE').map((f) => f.name),
      dryRun: isDryRun,
    }, null, 2));
    return 0;
  }

  console.log(isEn
    ? '📋 Task Handoff & Session Compression (flow-kit workflow handoff)'
    : '📋 任务交接卡片与上下文收敛（Task Handoff & Session Compression）');
  console.log(`  ${isEn ? 'File' : '卡片文件'}: ${cardRel}${isDryRun ? (isEn ? ' [dry-run]' : ' [仅预览]') : ''}`);
  console.log(`  ${isEn ? 'Task' : '任务代号'}: ${taskSlug} (${isEn ? 'Plan' : '关联计划'}: ${planRel || 'none'})`);
  console.log(`  ${isEn ? 'Handoff' : '交接方向'}: ${fromRole} ➔ ${toRole} [${cardStatus}]`);
  console.log(`  ${isEn ? 'Touch-Set' : '代码触碰'}: ${changedFiles.length} ${isEn ? 'files' : '个文件'} (${isEn ? 'modified' : '修改'}: ${modified.length}, ${isEn ? 'added' : '新增'}: ${addedAndUntracked.length})`);
  console.log(`  ${isEn ? 'Checklist' : '待办事项'}: ${openItems.length} ${isEn ? 'pending' : '项待完成'} (${isEn ? 'completed' : '已完成'}: ${completedItems.length} ${isEn ? 'items' : '项'})`);

  if (allFindings.length > 0) {
    console.log(`\n  ${isEn ? 'Warnings:' : '合规提示：'}`);
    for (const w of allFindings) {
      console.log(`    ⚠️ [${w.type}] ${w.name}`);
    }
  }

  console.log(`\n  ${isEn ? 'Resume Prompt:' : '新会话恢复提示词:'}`);
  console.log(`    > ${isEn ? `Resume task "${taskSlug}". Read handoff card ${cardRel} and continue pending checklist items.` : `继续推进任务 "${taskSlug}"。请先阅读交接卡片 ${cardRel} 并完成待办事项。`}`);

  return 0;
}
