import fs from 'node:fs';
import path from 'node:path';
import { flag } from '../../cli/args.mjs';
import { DAG_RUNS_DIR_REL, readDagRun } from '../../workflow/dag-engine.mjs';
import {
  FailureClassifier,
  HealingPlanGenerator,
  readSelfHealingRecords,
} from '../../workflow/self-healing.mjs';
import {
  loadPrescriptionStore,
  calculateDecayedConfidence,
  matchPrescriptionsForFailure,
  syncDagRunsToPrescriptions,
} from '../../workflow/prescription-flywheel.mjs';
import { getWorkflowHelp } from './help.mjs';

export async function healCommand(ctx) {
  const { args, t, isEn, effectiveLang, positionalAfterSub, isJson, target } = ctx;

  const action = String(positionalAfterSub[0] || 'inspect').toLowerCase();
  const healActionArgs = positionalAfterSub.slice(1);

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
        // ignore
      }
    }
    runs.sort((a, b) => String(a.updatedAt || '').localeCompare(String(b.updatedAt || '')));
    return runs;
  };

  switch (action) {
    case 'inspect': {
      const runs = listDagRuns();
      let runId = args.run ? String(args.run) : null;
      if (!runId) {
        if (runs.length === 0) {
          if (isJson) {
            console.log(JSON.stringify({ ok: true, records: [], runId: null }, null, 2));
            return 0;
          }
          console.log(t('workflow.healNoRuns'));
          return 0;
        }
        runId = String(runs[runs.length - 1].runId || '');
      }

      const records = readSelfHealingRecords(target, runId);
      if (isJson) {
        console.log(JSON.stringify({ ok: true, runId, count: records.length, records }, null, 2));
        return 0;
      }
      if (records.length === 0) {
        console.log(t('workflow.healInspectEmpty', { runId }));
        return 0;
      }

      console.log(t('workflow.healInspectTitle', { runId, count: records.length }));
      for (const rec of records) {
        console.log(t('workflow.healInspectRow', {
          nodeId: rec.targetNodeId || rec.failedNodeId || '-',
          attempt: rec.attempt ?? rec.attemptNumber ?? 1,
          status: rec.status || '-',
          category: rec.category || rec.classification?.category || '-',
          planId: rec.planId || rec.plan?.planId || '-',
          time: rec.createdAt || rec.timestamp || '-',
        }));
      }
      return 0;
    }

    case 'diagnose': {
      const nodeId = args.node ? String(args.node) : (healActionArgs[0] ? String(healActionArgs[0]) : null);
      if (!nodeId) {
        const err = new Error(t('workflow.healMissingNode'));
        err.code = 'BAD_ARGS';
        throw err;
      }

      const runs = listDagRuns();
      let runId = args.run ? String(args.run) : null;
      if (!runId) {
        if (runs.length === 0) {
          const err = new Error(t('workflow.healNoRuns'));
          err.code = 'RUN_NOT_FOUND';
          throw err;
        }
        runId = String(runs[runs.length - 1].runId || '');
      }

      const run = readDagRun(target, runId);
      const node = run.nodes && run.nodes[nodeId];
      if (!node) {
        const err = new Error(t('workflow.healNodeNotFound', { nodeId, runId }));
        err.code = 'BAD_ARGS';
        throw err;
      }

      const errorInfo = {
        error: node.error ? new Error(node.error) : null,
        stdout: node.result?.stdout || '',
        stderr: node.result?.stderr || node.error || '',
        node,
      };

      const classification = FailureClassifier.classify(errorInfo);
      const matchedPrescriptions = classification.isHealable
        ? matchPrescriptionsForFailure(loadPrescriptionStore(target), {
            classification,
            failingFiles: classification.failingFiles || [],
          })
        : [];
      const plan = classification.isHealable
        ? HealingPlanGenerator.generatePlan({
            runId,
            node: { id: nodeId, ...node },
            classification,
            matchedPrescriptions,
          })
        : null;

      if (isJson) {
        console.log(JSON.stringify({
          ok: true,
          runId,
          nodeId,
          classification,
          plan,
        }, null, 2));
        return 0;
      }

      console.log(t('workflow.healDiagnoseTitle', { nodeId, runId }));
      console.log(t('workflow.healDiagnoseCategory', { category: classification.category }));
      console.log(t('workflow.healDiagnoseHealable', { healable: classification.isHealable ? (isEn ? 'Yes' : '是') : (isEn ? 'No' : '否') }));
      console.log(t('workflow.healDiagnoseConfidence', { confidence: Math.round(classification.confidence * 100) }));
      if (classification.signatures?.length) {
        console.log(t('workflow.healDiagnoseSignatures'));
        for (const sig of classification.signatures) {
          console.log(`  • ${typeof sig === 'string' ? sig : (sig.pattern || sig.message || JSON.stringify(sig))}`);
        }
      }
      if (plan) {
        console.log(t('workflow.healPlanRole', { role: plan.prescribedRole || '-' }));
        console.log(t('workflow.healPlanIntent', { intent: plan.remediationIntent || plan.intent || '-' }));
      }
      return 0;
    }

    case 'prescriptions':
    case 'rx': {
      const runId = args.run ? String(args.run) : null;
      const categoryFilter = args.category ? String(args.category).trim().toLowerCase() : null;
      const doSync = Boolean(flag(args, 'sync'));

      let syncResult = null;
      if (doSync) {
        syncResult = syncDagRunsToPrescriptions(target, { runId });
      }

      let prescriptions = loadPrescriptionStore(target);
      if (categoryFilter) {
        prescriptions = prescriptions.filter((rx) => String(rx.category || '').toLowerCase() === categoryFilter);
      }

      const enriched = prescriptions.map((rx) => ({
        ...rx,
        decayedConfidence: calculateDecayedConfidence(rx),
      }));

      if (isJson) {
        console.log(JSON.stringify({
          ok: true,
          count: enriched.length,
          ...(syncResult ? { sync: syncResult } : {}),
          prescriptions: enriched,
        }, null, 2));
        return 0;
      }

      if (syncResult) {
        console.log(t('workflow.healRxSyncDone', {
          synced: syncResult.syncedCount,
          total: syncResult.totalPrescriptions,
        }));
      }

      if (enriched.length === 0) {
        console.log(t('workflow.healRxEmpty'));
        return 0;
      }

      console.log(t('workflow.healRxTitle', { count: enriched.length }));
      for (const rx of enriched) {
        console.log(t('workflow.healRxRow', {
          id: rx.id,
          category: rx.category,
          confidence: rx.confidence,
          decayed: rx.decayedConfidence,
          hits: rx.hitCount || 0,
          success: rx.successCount || 0,
          failure: rx.failureCount || 0,
          fix: rx.actionableFix || rx.rootCause || rx.failurePattern || '-',
        }));
      }
      return 0;
    }

    default: {
      console.log(getWorkflowHelp('heal', effectiveLang));
      return 2;
    }
  }
}
