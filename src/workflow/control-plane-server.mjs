import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import {
  collectControlPlaneSnapshot,
  readControlPlaneRun,
  readControlPlaneEvents,
} from './control-plane.mjs';
import { decideApproval } from './approval-workbench.mjs';

const MAX_BODY_BYTES = 64 * 1024;

function statusForError(err) {
  if (err?.code === 'APPROVAL_NOT_FOUND' || err?.code === 'WORKSPACE_RUN_NOT_FOUND' || err?.code === 'RUN_NOT_FOUND') return 404;
  if (['BAD_ARGS', 'BAD_REPO', 'INVALID_JSON', 'MISSING_ARG', 'INVALID_RUN_ID'].includes(err?.code)) return 400;
  if (err?.code === 'TARGET_MISSING') return 503;
  return 500;
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('request body too large'), { code: 'BAD_ARGS', statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        reject(Object.assign(new Error('invalid JSON body'), { code: 'INVALID_JSON', statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

const ALLOWED_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

// Host 头去端口：IPv6 字面量形如 `[::1]:8934` 或裸 `::1`，不能按首个冒号切分。
function hostnameOf(raw) {
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    return end === -1 ? raw : raw.slice(0, end + 1);
  }
  const first = raw.indexOf(':');
  if (first === -1) return raw;
  if (raw.indexOf(':', first + 1) !== -1) return raw;
  return raw.slice(0, first);
}

function hostAllowed(req) {
  const raw = String(req.headers.host || '');
  return raw.length > 0 && ALLOWED_HOSTS.has(hostnameOf(raw));
}

function authorized(req, token) {
  if (!token) return true;
  const expected = Buffer.from(`Bearer ${token}`);
  const provided = Buffer.from(String(req.headers.authorization || ''));
  if (provided.length !== expected.length) return false;
  return crypto.timingSafeEqual(provided, expected);
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  const host = req.headers.host;
  return origin === `http://${host}` || origin === `https://${host}`;
}

export function createControlPlaneServer(root, { token = null } = {}) {
  const rootAbs = root;
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      if (!url.pathname.startsWith('/api/')) return sendJson(res, 404, { ok: false, error: 'not_found' });
      if (!hostAllowed(req)) return sendJson(res, 403, { ok: false, error: 'bad_host' });
      if (!authorized(req, token)) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
      if (req.method !== 'GET' && !sameOrigin(req)) return sendJson(res, 403, { ok: false, error: 'cross_origin_forbidden' });

      if (req.method === 'GET' && url.pathname === '/api/health') {
        return sendJson(res, 200, { ok: true, service: 'flow-kit-control-plane', schemaVersion: 1, root: rootAbs });
      }
      if (req.method === 'GET' && url.pathname === '/api/snapshot') {
        return sendJson(res, 200, collectControlPlaneSnapshot(rootAbs));
      }
      if (req.method === 'GET' && url.pathname === '/api/repos') {
        return sendJson(res, 200, { repos: collectControlPlaneSnapshot(rootAbs, { eventLimit: 1 }).repos });
      }
      if (req.method === 'GET' && url.pathname === '/api/runs') {
        return sendJson(res, 200, { runs: collectControlPlaneSnapshot(rootAbs, { eventLimit: 1 }).runs });
      }
      if (req.method === 'GET' && url.pathname === '/api/workspace-runs') {
        return sendJson(res, 200, { runs: collectControlPlaneSnapshot(rootAbs, { eventLimit: 1 }).workspaceRuns });
      }
      if (req.method === 'GET' && url.pathname === '/api/approvals') {
        return sendJson(res, 200, { approvals: collectControlPlaneSnapshot(rootAbs, { eventLimit: 1 }).approvals });
      }
      if (req.method === 'GET' && url.pathname === '/api/events') {
        const repo = url.searchParams.get('repo') || '.';
        const runId = url.searchParams.get('runId');
        const events = runId ? readControlPlaneEvents(rootAbs, repo, runId) : collectControlPlaneSnapshot(rootAbs).events;
        return sendJson(res, 200, { events });
      }

      const runMatch = url.pathname.match(/^\/api\/runs\/([^/]+)(\/events)?$/);
      if (req.method === 'GET' && runMatch) {
        const runId = decodeURIComponent(runMatch[1]);
        const repo = url.searchParams.get('repo') || '.';
        if (runMatch[2]) return sendJson(res, 200, { events: readControlPlaneEvents(rootAbs, repo, runId) });
        return sendJson(res, 200, readControlPlaneRun(rootAbs, repo, runId));
      }

      const approvalMatch = url.pathname.match(/^\/api\/approvals\/([^/]+)\/([^/]+)$/);
      if (req.method === 'POST' && approvalMatch) {
        if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
          return sendJson(res, 415, { ok: false, error: 'content_type_required' });
        }
        const body = await readJson(req);
        const runId = decodeURIComponent(approvalMatch[1]);
        const nodeId = decodeURIComponent(approvalMatch[2]);
        const repo = body.repo || '.';
        const decision = body.decision;
        if (!['approve', 'reject'].includes(decision)) return sendJson(res, 400, { ok: false, error: 'invalid_decision' });
        const result = await decideApproval(rootAbsForRepo(rootAbs, repo), runId, nodeId, {
          decision,
          approver: body.approver || null,
          comment: body.comment || null,
          resume: Boolean(body.resume),
        });
        return sendJson(res, 200, { ok: true, ...result });
      }

      return sendJson(res, 404, { ok: false, error: 'not_found' });
    } catch (err) {
      return sendJson(res, err.statusCode || statusForError(err), { ok: false, error: err.code || 'INTERNAL_ERROR', message: err.message });
    }
  });
}

function rootAbsForRepo(rootAbs, repoRel) {
  const abs = path.resolve(rootAbs, String(repoRel || '.'));
  const rel = path.relative(rootAbs, abs);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw Object.assign(new Error('repository path escapes workspace'), { code: 'BAD_REPO' });
  }
  return abs;
}

export async function startControlPlaneServer(root, { port = 8934, token = null } = {}) {
  const rootAbs = root;
  const server = createControlPlaneServer(rootAbs, { token });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const address = server.address();
  return {
    server,
    host: '127.0.0.1',
    port: address.port,
    url: `http://127.0.0.1:${address.port}`,
    auth: token ? 'bearer' : 'local',
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
