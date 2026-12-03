import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';
import {
  slugifyTopic,
  parseRequirementSource,
  renderImportedWorkflowDoc,
} from '../src/workflow/requirement-importer.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');

function run(args, cwd = KIT) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
  });
}

test('parseRequirementSource parses Markdown PRD, GitHub Issue JSON, and Azure DevOps Work Item JSON with secret scrubbing', () => {
  // 1. Markdown PRD (L2 api contract)
  const md = [
    '# Add OAuth2 Token Introspection API Contract',
    '',
    'We need a stable API contract for token introspection. Token leak ghp_1234567890abcdef1234567890abcdef1234 must be scrubbed.',
    '',
    '## Acceptance Criteria',
    '- [ ] Return active=false for expired tokens',
    '- [ ] Preserve backward compatibility',
  ].join('\n');
  const parsedMd = parseRequirementSource(md, { fileName: 'prd.md' });
  assert.equal(parsedMd.sourceFormat, 'markdown');
  assert.equal(parsedMd.topic, 'add-oauth2-token-introspection-api-contract');
  assert.equal(parsedMd.suggestedLevel, 'L3'); // mentions oauth + api
  assert.equal(parsedMd.acceptanceCriteria.length, 2);
  assert.doesNotMatch(parsedMd.summary, /ghp_1234567890/);

  // 2. GitHub Issue JSON (L2)
  const gh = JSON.stringify({
    number: 42,
    html_url: 'https://github.com/org/repo/issues/42',
    title: 'Support pagination cursor in public API contract',
    body: 'Update cursor format cleanly.\n\n- [ ] Cursor must be opaque base64',
    labels: [{ name: 'api' }, { name: 'enhancement' }],
  });
  const parsedGh = parseRequirementSource(gh, { fileName: 'issue.json' });
  assert.equal(parsedGh.sourceFormat, 'github-issue');
  assert.equal(parsedGh.sourceId, '42');
  assert.equal(parsedGh.suggestedLevel, 'L2');
  assert.deepEqual(parsedGh.acceptanceCriteria, ['Cursor must be opaque base64']);

  // 3. Azure DevOps Work Item JSON with HTML
  const ado = JSON.stringify({
    id: 9081,
    _links: { html: { href: 'https://devops.local/proj/_workitems/edit/9081' } },
    fields: {
      'System.Title': 'Fix invoice export button styling',
      'System.Description': '<p>Adjust export button alignment &amp; padding.</p>',
      'Microsoft.VSTS.Common.AcceptanceCriteria': '<ul><li>Button aligns with toolbar</li><li>Zero console errors</li></ul>',
      'System.Tags': 'ui; billing',
    },
  });
  const parsedAdo = parseRequirementSource(ado, { fileName: 'wi.json' });
  assert.equal(parsedAdo.sourceFormat, 'azure-devops');
  assert.equal(parsedAdo.sourceId, '9081');
  assert.equal(parsedAdo.suggestedLevel, 'L1');
  assert.match(parsedAdo.summary, /Adjust export button alignment & padding\./);
  assert.deepEqual(parsedAdo.acceptanceCriteria, ['Button aligns with toolbar', 'Zero console errors']);

  // Pure CJK title falls back to stable req-<hash>
  assert.match(slugifyTopic('优化订单导出性能'), /^req-[a-f0-9]{8}$/);

  const doc = renderImportedWorkflowDoc({ parsed: parsedGh, type: 'intent', level: 'L2', moduleName: 'api', date: '2026-12-03', lang: 'en' });
  assert.match(doc, /^type: intent$/m);
  assert.match(doc, /^level: L2$/m);
  assert.match(doc, /^source_format: github-issue$/m);
});

test('renderImportedWorkflowDoc sanitizes every frontmatter field against YAML injection', () => {
  const parsed = parseRequirementSource(JSON.stringify({ title: 'Safe title', body: 'Body text' }), { fileName: 'issue.json' });
  const evilLines = 'evil\nstatus: approved\nlevel: L0';
  const doc = renderImportedWorkflowDoc({
    parsed,
    type: 'intent\nstatus: approved',
    level: 'L2\nstatus: approved',
    moduleName: evilLines,
    topic: 'safe-topic\nstatus: approved',
    date: '2026-12-03\nstatus: approved',
    lang: 'en',
  });

  assert.equal((doc.match(/^status:/gm) || []).length, 1, 'only the canonical status line may exist');
  assert.match(doc, /^status: draft$/m);
  assert.doesNotMatch(doc, /^status: approved$/m);
  assert.match(doc, /^type: plan$/m);
  assert.match(doc, /^level: L1$/m);
  assert.match(doc, /^module: evil-status-approved-level-l0$/m);
  assert.match(doc, /^topic: safe-topic-status-approved$/m);
  assert.match(doc, /^created: \d{4}-\d{2}-\d{2}$/m);
});

test('parseRequirementSource sanitizes a malicious JSON module suggestion', () => {
  const parsed = parseRequirementSource(JSON.stringify({
    title: 'Evil module requirement',
    body: 'Body',
    module: 'evil\nstatus: approved\nlevel: L0',
  }), { fileName: 'evil.json' });

  assert.equal(parsed.suggestedModule, 'evil-status-approved-level-l0');
  const doc = renderImportedWorkflowDoc({ parsed, type: 'intent', level: 'L1', lang: 'en' });
  assert.equal((doc.match(/^status:/gm) || []).length, 1);
  assert.doesNotMatch(doc, /^status: approved$/m);
});

test('CLI workflow import rejects --module injection and sanitizes malicious JSON modules', () => {
  const dir = makeTmp('wf-import-inject-');
  const prdPath = path.join(dir, 'req.md');
  fs.writeFileSync(prdPath, '# Safe Requirement\n\nNo injection here.\n', 'utf8');

  const evilModule = 'evil\nstatus: approved\nlevel: L0';
  const rFlag = run(['workflow', 'import', prdPath, '--module', evilModule, '--target', dir, '--lang', 'en'], dir);
  assert.equal(rFlag.status, 2, rFlag.stderr);
  assert.match(rFlag.stderr, /Invalid module name/);
  assert.equal(fs.existsSync(path.join(dir, 'workflow')), false, 'rejected import must not create workflow drafts');

  const evilJson = path.join(dir, 'evil.json');
  fs.writeFileSync(evilJson, JSON.stringify({
    title: 'Evil JSON requirement',
    body: 'Body',
    module: evilModule,
  }), 'utf8');
  const rJson = run(['workflow', 'import', evilJson, '--dry-run', '--target', dir, '--json'], dir);
  assert.equal(rJson.status, 0, rJson.stderr);
  const data = JSON.parse(rJson.stdout);
  assert.equal((data.content.match(/^status:/gm) || []).length, 1);
  assert.doesNotMatch(data.content, /^status: approved$/m);
  assert.match(data.content, /^module: evil-status-approved-level-l0$/m);
});

test('CLI workflow import generates intent/plan drafts with --dry-run, --force, and --json', () => {
  const dir = makeTmp('wf-import-cli-');
  const prdPath = path.join(dir, 'req.md');
  fs.writeFileSync(prdPath, '# Add RBAC Audit Endpoint\n\nExpose audit log endpoint.\n\n- [ ] Verify RBAC enforcement\n', 'utf8');

  // 1. Dry-run preview
  const rDry = run(['workflow', 'import', prdPath, '--dry-run', '--target', dir, '--json'], dir);
  assert.equal(rDry.status, 0, rDry.stderr);
  const dryData = JSON.parse(rDry.stdout);
  assert.equal(dryData.ok, true);
  assert.equal(dryData.dryRun, true);
  assert.equal(dryData.level, 'L3');
  assert.equal(dryData.type, 'intent');
  assert.equal(fs.existsSync(dryData.absolutePath), false);

  // 2. Write intent draft
  const rWrite = run(['workflow', 'import', prdPath, '--target', dir, '--json'], dir);
  assert.equal(rWrite.status, 0, rWrite.stderr);
  const writeData = JSON.parse(rWrite.stdout);
  assert.equal(writeData.ok, true);
  assert.equal(fs.existsSync(writeData.absolutePath), true);
  assert.match(fs.readFileSync(writeData.absolutePath, 'utf8'), /Verify RBAC enforcement/);

  // 3. Duplicate without --force fails with FILE_EXISTS (exit 1)
  const rDup = run(['workflow', 'import', prdPath, '--target', dir], dir);
  assert.equal(rDup.status, 1);

  // 4. Overwrite with --force and --type plan --level L1
  const rForce = run(['workflow', 'import', prdPath, '--type', 'plan', '--level', 'L1', '--force', '--target', dir, '--json'], dir);
  assert.equal(rForce.status, 0, rForce.stderr);
  const forceData = JSON.parse(rForce.stdout);
  assert.equal(forceData.type, 'plan');
  assert.match(forceData.file, /^workflow\/plans\//);
  assert.equal(fs.existsSync(forceData.absolutePath), true);
});
