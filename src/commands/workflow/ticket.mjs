import fs from 'node:fs';
import path from 'node:path';
import { DAG_RUNS_DIR_REL, readDagRun } from '../../workflow/dag-engine.mjs';
import { TicketRouter } from '../../workflow/ticket-router.mjs';
import { getWorkflowHelp } from './help.mjs';

export async function ticketCommand(ctx) {
  const { args, t, isEn, effectiveLang, positionalAfterSub, isJson, target } = ctx;

  const action = String(positionalAfterSub[0] || 'list').toLowerCase();
  const ticketActionArgs = positionalAfterSub.slice(1);

  // 列出 dag-runs 目录下全部快照
  const listDagRuns = () => {
    const runsDir = path.join(target, DAG_RUNS_DIR_REL);
    let files = [];
    try {
      files = fs.readdirSync(runsDir).filter((f) => f.endsWith('.json'));
    } catch {
      return [];
    }
    const runs = [];
    for (const f of files) {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(runsDir, f), 'utf8'));
        if (data && typeof data === 'object') runs.push(data);
      } catch {
        // ignore corrupt snapshot file
      }
    }
    runs.sort((a, b) => String(a.updatedAt || '').localeCompare(String(b.updatedAt || '')));
    return runs;
  };

  const ticketRouter = new TicketRouter();

  switch (action) {
    case 'list': {
      const runs = listDagRuns();
      let runId = args.run ? String(args.run) : null;
      if (!runId) {
        if (runs.length === 0) {
          if (isJson) {
            console.log(JSON.stringify({ ok: true, tickets: [], runId: null }, null, 2));
            return 0;
          }
          console.log(t('workflow.ticketNoRuns'));
          return 0;
        }
        runId = String(runs[runs.length - 1].runId || '');
      }

      const tickets = ticketRouter.listTicketsForRun(target, runId);
      if (isJson) {
        console.log(JSON.stringify({ ok: true, runId, tickets }, null, 2));
        return 0;
      }
      if (tickets.length === 0) {
        console.log(t('workflow.ticketListEmpty', { runId }));
        return 0;
      }
      console.log(t('workflow.ticketListTitle', { runId, count: tickets.length }));
      console.log(t('workflow.ticketListHeader'));
      for (const tkt of tickets) {
        const metrics = tkt.distilledContext?.budgetMetrics || {};
        const chars = metrics.currentChars ?? '-';
        const limit = metrics.budgetLimit ?? '-';
        let ratio = '-';
        if (metrics.currentChars && metrics.budgetLimit) {
          ratio = `${Math.round((metrics.currentChars / metrics.budgetLimit) * 100)}%`;
        }
        console.log(t('workflow.ticketListRow', {
          ticketId: (tkt.ticketId || '').padEnd(36),
          nodeId: (tkt.nodeId || '-').padEnd(16),
          role: (tkt.role || '-').padEnd(10),
          status: (tkt.status || '-').padEnd(10),
          chars,
          limit,
          ratio,
        }));
      }
      return 0;
    }

    case 'inspect': {
      const ticketId = ticketActionArgs[0] || (args.ticket ? String(args.ticket) : null);
      if (!ticketId) {
        const err = new Error(t('workflow.ticketInspectMissingId'));
        err.code = 'BAD_ARGS';
        throw err;
      }
      let runId = args.run ? String(args.run) : null;
      let ticket = null;

      if (runId) {
        ticket = ticketRouter.loadTicket(target, runId, ticketId);
      } else {
        // 在所有 run 目录中搜索该 ticketId
        const runsDir = path.join(target, DAG_RUNS_DIR_REL);
        if (fs.existsSync(runsDir)) {
          try {
            const subEntries = fs.readdirSync(runsDir, { withFileTypes: true });
            for (const d of subEntries) {
              if (d.isDirectory()) {
                const candidate = ticketRouter.loadTicket(target, d.name, ticketId);
                if (candidate) {
                  ticket = candidate;
                  runId = d.name;
                  break;
                }
              }
            }
          } catch {
            // ignore
          }
        }
      }

      if (!ticket) {
        const err = new Error(t('workflow.ticketNotFound', { ticketId }));
        err.code = 'TICKET_NOT_FOUND';
        throw err;
      }

      if (isJson) {
        console.log(JSON.stringify({ ok: true, ticket }, null, 2));
        return 0;
      }

      console.log(isEn ? `🎫 Ticket Details: ${ticket.ticketId}` : `🎫 工单详情: ${ticket.ticketId}`);
      console.log(isEn ? `• Node: ${ticket.nodeId || '-'} (${ticket.role || '-'})` : `• 节点: ${ticket.nodeId || '-'} (${ticket.role || '-'})`);
      console.log(isEn ? `• Status: ${ticket.status || '-'} | Perspective: ${ticket.distilledContext?.perspective || '-'}` : `• 状态: ${ticket.status || '-'} | 视差: ${ticket.distilledContext?.perspective || '-'}`);
      console.log(isEn ? `• Created: ${ticket.createdAt || '-'} | Updated: ${ticket.updatedAt || '-'}` : `• 创建时间: ${ticket.createdAt || '-'} | 更新时间: ${ticket.updatedAt || '-'}`);
      if (ticket.distilledContext?.budgetMetrics) {
        const m = ticket.distilledContext.budgetMetrics;
        console.log(isEn
          ? `• Token Budget: ${m.currentChars} chars / ~${m.estimatedTokens} tokens (limit: ${m.budgetLimit}, truncated: ${m.truncated ? 'yes' : 'no'})`
          : `• Token 预算: ${m.currentChars} 字符 / 约 ${m.estimatedTokens} Tokens (上限: ${m.budgetLimit}, 截断: ${m.truncated ? '是' : '否'})`);
      }
      if (ticket.contracts?.writablePaths?.length) {
        console.log(isEn ? `• Writable Scope: ${ticket.contracts.writablePaths.join(', ')}` : `• 治理写权限: ${ticket.contracts.writablePaths.join(', ')}`);
      }
      if (ticket.deliverables?.artifacts?.length) {
        console.log(isEn
          ? `• Artifacts: ${ticket.deliverables.artifacts.map((a) => (typeof a === 'string' ? a : a.path)).join(', ')}`
          : `• 交付产物: ${ticket.deliverables.artifacts.map((a) => (typeof a === 'string' ? a : a.path)).join(', ')}`);
      }
      if (ticket.rejections?.length) {
        console.log(isEn ? `• Rejections: total ${ticket.rejections.length}` : `• 打回历史: 共 ${ticket.rejections.length} 次`);
        for (const r of ticket.rejections) {
          console.log(isEn
            ? `  - [${r.timestamp}] Rejected by '${r.rejectedBy}': ${(r.defects || []).map((d) => d.message || d).join('; ')}`
            : `  - [${r.timestamp}] 被 '${r.rejectedBy}' 打回: ${(r.defects || []).map((d) => d.message || d).join('; ')}`);
        }
      }
      return 0;
    }

    case 'distill': {
      const nodeId = args.node ? String(args.node) : (ticketActionArgs[0] ? String(ticketActionArgs[0]) : null);
      if (!nodeId) {
        const err = new Error(t('workflow.ticketDistillMissingNode'));
        err.code = 'BAD_ARGS';
        throw err;
      }

      const runs = listDagRuns();
      let runId = args.run ? String(args.run) : null;
      if (!runId) {
        if (runs.length === 0) {
          const err = new Error(t('workflow.ticketNoRuns'));
          err.code = 'RUN_NOT_FOUND';
          throw err;
        }
        runId = String(runs[runs.length - 1].runId || '');
      }

      const run = readDagRun(target, runId);
      const pipelineDef = run.pipelineDefinition || {};
      const nodeDef = (pipelineDef.nodes || []).find((n) => n.id === nodeId) || (run.nodes && run.nodes[nodeId]);
      if (!nodeDef) {
        const err = new Error(t('workflow.dagNodeNotFound', { runId, node: nodeId }));
        err.code = 'BAD_ARGS';
        throw err;
      }

      const role = args.role ? String(args.role) : (nodeDef.role || 'coder');
      const tokenBudget = args.budget ? Number(args.budget) : 8000;
      const router = new TicketRouter({ tokenBudget });

      // 收集上游工单
      const dependsOn = nodeDef.dependsOn || [];
      const allTickets = router.listTicketsForRun(target, runId);
      const upstreamTickets = allTickets.filter((tkt) => dependsOn.includes(tkt.nodeId));

      const assembledTicket = router.assembleTicket({
        runId,
        node: { id: nodeId, role, title: nodeDef.title, dependsOn },
        upstreamTickets,
        contracts: pipelineDef.contracts || {},
        target,
        options: { tokenBudget },
      });

      const distilled = assembledTicket.distilledContext || {};
      const metrics = distilled.budgetMetrics || {};

      if (isJson) {
        console.log(JSON.stringify({
          ok: true,
          nodeId,
          role,
          perspective: distilled.perspective,
          distilledContext: distilled,
          ticket: assembledTicket,
        }, null, 2));
        return 0;
      }

      console.log(t('workflow.ticketDistillPreviewTitle', {
        nodeId,
        role,
        perspective: distilled.perspective || '-',
      }));
      console.log(t('workflow.ticketDistillTokens', {
        chars: metrics.currentChars ?? 0,
        tokens: metrics.estimatedTokens ?? 0,
        limit: metrics.budgetLimit ?? tokenBudget,
        truncated: metrics.truncated ? (isEn ? 'yes' : '是') : (isEn ? 'no' : '否'),
      }));
      console.log('\n--- Distilled Context ---');
      console.log(JSON.stringify(distilled, null, 2));
      return 0;
    }

    default: {
      console.log(getWorkflowHelp('ticket', effectiveLang));
      return 2;
    }
  }
}
