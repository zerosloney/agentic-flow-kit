import fs from 'node:fs';
import path from 'node:path';
import { flag } from '../../cli/args.mjs';
import { DAG_RUNS_DIR_REL } from '../../workflow/dag-engine.mjs';
import {
  MERGE_STRATEGY,
  readWorktreeRecords,
  listManagedWorktrees,
  pruneManagedWorktrees,
} from '../../workflow/worktree-arbiter.mjs';
import { getWorkflowHelp } from './help.mjs';

export async function worktreeCommand(ctx) {
  const { args, t, isEn, effectiveLang, positionalAfterSub, isJson, target } = ctx;

  const action = String(positionalAfterSub[0] || 'list').toLowerCase();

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
        // ignore corrupt snapshot
      }
    }
    runs.sort((a, b) => String(a.updatedAt || '').localeCompare(String(b.updatedAt || '')));
    return runs;
  };

  switch (action) {
    case 'list': {
      const runId = args.run ? String(args.run) : null;
      const worktrees = await listManagedWorktrees(target, { runId });
      if (isJson) {
        console.log(JSON.stringify({ ok: true, runId, count: worktrees.length, worktrees }, null, 2));
        return 0;
      }
      if (worktrees.length === 0) {
        console.log(t('workflow.worktreeListEmpty'));
        return 0;
      }
      console.log(t('workflow.worktreeListTitle', { count: worktrees.length }));
      for (const wt of worktrees) {
        console.log(t('workflow.worktreeListRow', {
          runId: wt.runId,
          nodeId: wt.nodeId,
          status: wt.status,
          registered: wt.registeredInGit ? (isEn ? 'yes' : '是') : (isEn ? 'no' : '否'),
          path: wt.relativePath,
        }));
      }
      return 0;
    }

    case 'inspect': {
      const runs = listDagRuns();
      let runId = args.run ? String(args.run) : null;
      if (!runId) {
        if (runs.length === 0) {
          if (isJson) {
            console.log(JSON.stringify({ ok: true, runId: null, worktrees: [], merges: [] }, null, 2));
            return 0;
          }
          console.log(t('workflow.worktreeNoRuns'));
          return 0;
        }
        runId = String(runs[runs.length - 1].runId || '');
      }

      const ledger = readWorktreeRecords(target, runId);
      if (isJson) {
        console.log(JSON.stringify({ ok: true, ...ledger }, null, 2));
        return 0;
      }
      if (ledger.worktrees.length === 0 && ledger.merges.length === 0) {
        console.log(t('workflow.worktreeInspectEmpty', { runId }));
        return 0;
      }
      console.log(t('workflow.worktreeInspectTitle', {
        runId,
        strategy: ledger.strategy || MERGE_STRATEGY.FAIL_FAST,
        baseCommit: ledger.baseCommit ? ledger.baseCommit.slice(0, 8) : '-',
      }));
      for (const m of ledger.merges) {
        console.log(t('workflow.worktreeInspectRow', {
          nodeId: m.nodeId || '-',
          role: m.role || '-',
          outcome: m.outcome || '-',
          filesCount: (m.touchedFiles || []).length,
          autoMerged: (m.autoMergedFiles || []).length,
          conflicts: (m.conflicts || []).length,
        }));
      }
      return 0;
    }

    case 'prune': {
      const runId = args.run ? String(args.run) : null;
      const all = Boolean(flag(args, 'all'));
      const dryRun = Boolean(flag(args, 'dry-run'));
      const res = await pruneManagedWorktrees(target, { runId, all, dryRun });
      if (isJson) {
        console.log(JSON.stringify(res, null, 2));
        return 0;
      }
      if (res.skippedActive.length > 0) {
        console.log(t('workflow.worktreePruneSkippedActive', { count: res.skippedActive.length }));
        for (const c of res.skippedActive) {
          console.log(`  • ${c.runId}/${c.nodeId} (${c.status}) -> ${c.relativePath}`);
        }
      }
      if (res.candidates.length === 0) {
        console.log(t('workflow.worktreePruneEmpty'));
        return 0;
      }
      if (dryRun) {
        console.log(t('workflow.worktreePruneDryRun', { count: res.candidates.length }));
        for (const c of res.candidates) {
          console.log(`  • ${c.runId}/${c.nodeId} (${c.status}) -> ${c.relativePath}`);
        }
        return 0;
      }
      console.log(t('workflow.worktreePruneDone', { count: res.pruned.length }));
      return 0;
    }

    default: {
      console.log(getWorkflowHelp('worktree', effectiveLang));
      return 2;
    }
  }
}
