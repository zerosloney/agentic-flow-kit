import crypto from 'node:crypto';
import { flag } from '../cli/args.mjs';
import { resolveTarget } from '../install/target.mjs';
import { collectControlPlaneSnapshot } from '../workflow/control-plane.mjs';
import { startControlPlaneServer } from '../workflow/control-plane-server.mjs';

function usage(t) {
  const err = new Error(t('error.platformUsage'));
  err.code = 'BAD_ARGS';
  return err;
}

function platformHelp(t) {
  return t('platform.help');
}

function renderSummary(snapshot, t) {
  console.log(t('platform.summary', {
    repos: snapshot.summary.repos,
    installed: snapshot.summary.installed,
    runs: snapshot.summary.runs,
    running: snapshot.summary.running,
    approvals: snapshot.summary.approvals,
    workspaceRuns: snapshot.summary.workspaceRuns,
  }));
  for (const run of snapshot.runs.slice(0, 20)) {
    console.log(t('platform.runRow', { repo: run.repo, runId: run.runId, status: run.status }));
  }
  for (const approval of snapshot.approvals.slice(0, 20)) {
    console.log(t('platform.approvalRow', { repo: approval.repo, runId: approval.runId, nodeId: approval.nodeId }));
  }
}

export async function platformCommand({ args, t, lang }) {
  if (flag(args, 'help') || flag(args, 'h') || args._[1] === 'help') {
    console.log(platformHelp(t));
    return 0;
  }
  const action = String(args._[1] || 'snapshot').toLowerCase();
  const target = resolveTarget(args);
  const isJson = flag(args, 'json');

  if (action === 'snapshot' || action === 'status') {
    const snapshot = collectControlPlaneSnapshot(target);
    if (isJson) console.log(JSON.stringify(snapshot, null, 2));
    else renderSummary(snapshot, t);
    return 0;
  }

  if (action === 'serve') {
    const port = args.port == null ? 8934 : Number(args.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      const err = new Error(t('error.platformPort'));
      err.code = 'BAD_PORT';
      throw err;
    }
    const configuredToken = args.token || process.env.FLOW_KIT_CONTROL_TOKEN || null;
    const token = configuredToken || crypto.randomBytes(24).toString('base64url');
    const service = await startControlPlaneServer(target, { port, token });
    if (isJson) {
      console.log(JSON.stringify({
        ok: true,
        service: 'flow-kit-control-plane',
        url: service.url,
        host: service.host,
        port: service.port,
        auth: service.auth,
        pid: process.pid,
        ...(configuredToken ? {} : { token }),
      }, null, 2));
    } else {
      console.log(t('platform.serving', { url: service.url, pid: process.pid, auth: service.auth }));
      if (!configuredToken) console.log(t('platform.tokenGenerated', { token }));
    }
    await new Promise((resolve) => {
      let closing = false;
      const close = async () => {
        if (closing) return;
        closing = true;
        process.off('SIGINT', close);
        process.off('SIGTERM', close);
        await service.close();
        resolve();
      };
      process.on('SIGINT', close);
      process.on('SIGTERM', close);
    });
    return 0;
  }

  throw usage(t);
}
