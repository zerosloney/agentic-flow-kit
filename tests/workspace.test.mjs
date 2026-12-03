import { test } from 'node:test';
import { makeTmp } from './helpers/tmp.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');

function tmpWorkspace() {
  const dir = makeTmp('flow-kit-workspace-');
  return dir;
}

function gitRepo(root, rel) {
  const abs = path.join(root, rel);
  fs.mkdirSync(abs, { recursive: true });
  spawnSync('git', ['init', '-q'], { cwd: abs });
  return abs;
}

function run(args, cwd) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
  });
}

function json(r) {
  assert.equal(r.stdout.trim().startsWith('{'), true, `expected JSON, got: ${r.stdout.slice(0, 300)}`);
  return JSON.parse(r.stdout);
}

test('workspace init records repo install summaries and status aggregates them', () => {
  const root = tmpWorkspace();
  gitRepo(root, 'api');
  gitRepo(root, 'web');
  assert.equal(run(['install', '--agent', 'claude', '--stack', 'node', '--target', 'api', '--json'], root).status, 0);

  const init = json(run(['workspace', 'init', '--repos', 'api', 'web', '--target', '.', '--json'], root));
  assert.equal(init.command, 'workspace init');
  assert.equal(init.repos.length, 2);
  const api = init.repos.find((repo) => repo.path === 'api');
  assert.equal(api.installed, true);
  assert.deepEqual(api.hosts, ['claude']);
  assert.equal(api.stack, 'node');
  assert.equal(init.repos.find((repo) => repo.path === 'web').installed, false);

  const configPath = path.join(root, '.flow-kit/workspace.json');
  assert.equal(fs.existsSync(configPath), true);
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  assert.equal(config.kit, 'agentic-flow-kit');
  assert.equal(config.createdAt, init.createdAt);

  const status = json(run(['workspace', 'status', '--target', '.', '--json'], root));
  assert.equal(status.command, 'workspace status');
  assert.deepEqual(status.summary, { repos: 2, installed: 1, missing: 1 });
  assert.equal(status.repos.find((repo) => repo.path === 'api').installed, true);
});

test('workspace init is idempotent and preserves createdAt', () => {
  const root = tmpWorkspace();
  gitRepo(root, 'api');
  const first = json(run(['workspace', 'init', '--repos', 'api', '--target', '.', '--json'], root));
  const second = json(run(['workspace', 'init', '--repos', 'api', '--target', '.', '--json'], root));
  assert.equal(second.createdAt, first.createdAt);
  assert.equal(second.repos.length, 1);
});

test('workspace status flags a repo path that disappeared after init', () => {
  const root = tmpWorkspace();
  const web = gitRepo(root, 'web');
  json(run(['workspace', 'init', '--repos', 'web', '--target', '.', '--json'], root));
  fs.rmSync(web, { recursive: true, force: true });

  const status = json(run(['workspace', 'status', '--target', '.', '--json'], root));
  assert.equal(status.repos[0].missingPath, true);
  assert.equal(status.repos[0].installed, false);
  assert.equal(status.summary.missing, 1);
});

test('workspace rejects invalid repos and missing configuration', () => {
  const root = tmpWorkspace();
  fs.mkdirSync(path.join(root, 'plain'));
  const noGit = run(['workspace', 'init', '--repos', 'plain', '--target', '.', '--json'], root);
  assert.equal(noGit.status, 2);
  assert.match(noGit.stderr, /git/);

  const outside = run(['workspace', 'init', '--repos', '../outside', '--target', '.', '--json'], root);
  assert.equal(outside.status, 2);

  const noRepos = run(['workspace', 'init', '--target', '.', '--json'], root);
  assert.equal(noRepos.status, 2);

  const missing = run(['workspace', 'status', '--target', '.', '--json'], root);
  assert.equal(missing.status, 3);
  assert.match(missing.stderr, /workspace/i);
});

test('workspace human output is localized', () => {
  const root = tmpWorkspace();
  gitRepo(root, 'api');
  const r = run(['workspace', 'init', '--repos', 'api', '--target', '.', '--lang', 'en'], root);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Initialized workspace/);
  assert.match(r.stdout, /api/);
  const status = run(['workspace', 'status', '--target', '.', '--lang', 'en'], root);
  assert.match(status.stdout, /Workspace:/);
});

test('workspace dag runs cross-repo pipelines in topological order, renders graphs, and rejects unknown repos', () => {
  const root = tmpWorkspace();
  const api = gitRepo(root, 'api');
  const web = gitRepo(root, 'web');
  fs.writeFileSync(path.join(api, 'ok.mjs'), 'import fs from "node:fs"; fs.writeFileSync("api-done.txt", "1");\n');
  fs.writeFileSync(path.join(web, 'ok.mjs'), 'import fs from "node:fs"; fs.writeFileSync("web-done.txt", "1");\n');

  assert.equal(run(['workspace', 'init', '--repos', 'api', 'web', '--target', '.', '--json'], root).status, 0);

  const wsDagPath = path.join(root, 'ws-dag.json');
  fs.writeFileSync(wsDagPath, JSON.stringify({
    name: 'cross-repo-release',
    maxConcurrency: 2,
    repos: [
      { id: 'build-api', repo: 'api', command: `${JSON.stringify(process.execPath)} ok.mjs`, dependsOn: [] },
      { id: 'build-web', repo: 'web', command: `${JSON.stringify(process.execPath)} ok.mjs`, dependsOn: ['build-api'] },
    ],
  }, null, 2));

  // 1. Graph rendering (ASCII & Mermaid)
  const rGraph = run(['workspace', 'dag', 'graph', wsDagPath, '--format', 'mermaid', '--target', '.', '--json'], root);
  assert.equal(rGraph.status, 0, rGraph.stderr);
  assert.match(JSON.parse(rGraph.stdout).content, /build-api --> build-web/);

  // 2. Dry-run topology verification
  const rDry = run(['workspace', 'dag', 'run', wsDagPath, '--dry-run', '--target', '.', '--json'], root);
  assert.equal(rDry.status, 0, rDry.stderr);
  assert.deepEqual(JSON.parse(rDry.stdout).topologicalOrder, ['build-api', 'build-web']);

  // 3. Real cross-repo execution
  const rRun = run(['workspace', 'dag', 'run', wsDagPath, '--run', 'ws-run-1', '--target', '.', '--json'], root);
  assert.equal(rRun.status, 0, rRun.stderr + rRun.stdout);
  const runData = JSON.parse(rRun.stdout);
  assert.equal(runData.ok, true);
  assert.equal(runData.status, 'COMPLETED');
  assert.equal(fs.existsSync(path.join(api, 'api-done.txt')), true);
  assert.equal(fs.existsSync(path.join(web, 'web-done.txt')), true);
  assert.equal(fs.existsSync(path.join(root, '.flow-kit', 'workspace-runs', 'ws-run-1.json')), true);

  // 4. Rejects unregistered repo with exit 2 (UNKNOWN_WORKSPACE_REPO)
  const badDagPath = path.join(root, 'bad-ws-dag.json');
  fs.writeFileSync(badDagPath, JSON.stringify({
    name: 'bad-ws',
    repos: [{ id: 'x', repo: 'unregistered-repo', dependsOn: [] }],
  }));
  const rBad = run(['workspace', 'dag', 'run', badDagPath, '--target', '.'], root);
  assert.equal(rBad.status, 2);
});
