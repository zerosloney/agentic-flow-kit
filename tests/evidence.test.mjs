// evidence.test.mjs — flow-kit-evidence/v1 数据核：pack 收集 / verify 复算 / 清单结构。
// 全部用例 spawn 真实脚本（与 CI 消费方式一致），fixture 只写最小可识别内容。
import { test } from 'node:test';
import { makeTmp } from './helpers/tmp.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(KIT, 'templates', 'engine', '.agents', 'scripts', 'evidence.mjs');
const SCHEMA = path.join(KIT, 'schemas', 'evidence.schema.json');

const JUNIT = '<?xml version="1.0"?>\n<testsuites tests="1"><testsuite name="s"><testcase name="t"/></testsuite></testsuites>\n';

function tmp() {
  return makeTmp('flow-kit-evidence-');
}

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

function run(args, cwd) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: 'utf8' });
}

function manifestOf(out) {
  return JSON.parse(fs.readFileSync(path.join(out, 'evidence.json'), 'utf8'));
}

function byKind(manifest, kind) {
  return manifest.artifacts.find((a) => a.kind === kind);
}

function shaFile(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// 四类核心证据的最小 fixture：junit / native SBOM / jsonl / attestation。
function fixtures(root) {
  const fx = path.join(root, 'fixtures');
  write(path.join(fx, 'junit.xml'), JUNIT);
  write(path.join(fx, 'sbom.json'), `${JSON.stringify({ bomFormat: 'flow-kit-sbom', components: [] })}\n`);
  write(path.join(fx, 'results.jsonl'), '{"pass":true}\n');
  write(path.join(fx, 'attestation.json'), `${JSON.stringify({ schema: 'flow-kit-attest/v1', root: 'abc' })}\n`);
  return fx;
}

function packArgs(out, fx, extra = []) {
  return [
    'pack', '--out', out,
    '--test-report', path.join(fx, 'junit.xml'),
    '--sbom', path.join(fx, 'sbom.json'),
    '--eval', path.join(fx, 'results.jsonl'),
    '--attestation', path.join(fx, 'attestation.json'),
    ...extra,
  ];
}

test('pack copies artifacts, records hashes, and digest is stable across runs', () => {
  const root = tmp();
  const fx = fixtures(root);
  const out = path.join(root, 'out');
  const first = run(packArgs(out, fx), root);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /\[evidence\] 打包 4 件/);

  const manifest = manifestOf(out);
  const pkg = JSON.parse(fs.readFileSync(path.join(KIT, 'package.json'), 'utf8'));
  assert.equal(manifest.version, 'flow-kit-evidence/v1');
  assert.deepEqual(manifest.kit, { name: 'agentic-flow-kit', version: pkg.version });
  assert.ok(!Number.isNaN(Date.parse(manifest.generatedAt)));
  assert.deepEqual(manifest.subject, {
    platform: 'local', ref: null, commit: null, runId: null, event: null,
  });
  assert.equal(manifest.artifacts.length, 4);
  assert.match(manifest.digest, /^[0-9a-f]{64}$/);

  const expected = [
    ['test-report', 'test-report/junit.xml', 'junit'],
    ['sbom', 'sbom/sbom.json', 'flow-kit-sbom'],
    ['eval', 'eval/results.jsonl', 'jsonl'],
    ['attestation', 'attestation/attestation.json', 'attestation'],
  ];
  for (const [kind, rel, format] of expected) {
    const artifact = byKind(manifest, kind);
    assert.equal(artifact.path, rel);
    assert.equal(artifact.format, format);
    const copied = path.join(out, ...rel.split('/'));
    assert.ok(fs.existsSync(copied), `${rel} copied`);
    assert.equal(artifact.sha256, shaFile(copied));
    assert.equal(artifact.bytes, fs.statSync(copied).size);
    assert.equal(
      fs.readFileSync(copied, 'utf8'),
      fs.readFileSync(path.join(fx, path.basename(rel)), 'utf8'),
    );
  }

  const secondOut = path.join(root, 'out2');
  const second = run(packArgs(secondOut, fx), root);
  assert.equal(second.status, 0, second.stderr);
  const secondManifest = manifestOf(secondOut);
  assert.equal(secondManifest.digest, manifest.digest);
  assert.deepEqual(secondManifest.artifacts, manifest.artifacts);
});

test('pack --json prints the manifest and subject carries caller-provided identifiers', () => {
  const root = tmp();
  const fx = fixtures(root);
  const out = path.join(root, 'out');
  const r = run(packArgs(out, fx, [
    '--platform', 'github',
    '--ref', 'refs/heads/main',
    '--commit', '0123abc',
    '--run-id', '42',
    '--event', 'push',
    '--json',
  ]), root);
  assert.equal(r.status, 0, r.stderr);
  const printed = JSON.parse(r.stdout);
  assert.equal(printed.version, 'flow-kit-evidence/v1');
  assert.deepEqual(printed.subject, {
    platform: 'github', ref: 'refs/heads/main', commit: '0123abc', runId: '42', event: 'push',
  });
  assert.deepEqual(printed, manifestOf(out));
});

test('verify passes a fresh pack and detects tampering, deletion, and bad version', () => {
  const root = tmp();
  const fx = fixtures(root);
  const out = path.join(root, 'out');
  assert.equal(run(packArgs(out, fx), root).status, 0);

  const ok = run(['verify', '--dir', out], root);
  assert.equal(ok.status, 0, ok.stderr);
  const okJson = run(['verify', '--dir', out, '--json'], root);
  assert.equal(okJson.status, 0, okJson.stderr);
  assert.deepEqual(JSON.parse(okJson.stdout), { ok: true, checked: 4, failures: [] });

  const target = path.join(out, 'test-report', 'junit.xml');
  const original = fs.readFileSync(target);
  const tampered = Buffer.from(original);
  tampered[0] = tampered[0] === 0x3c ? 0x3d : 0x3c; // 翻转首字节（'<' ↔ '='）
  fs.writeFileSync(target, tampered);
  const bad = run(['verify', '--dir', out], root);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /test-report\/junit\.xml/);
  const badJson = run(['verify', '--dir', out, '--json'], root);
  assert.equal(badJson.status, 1);
  const payload = JSON.parse(badJson.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.checked, 4);
  assert.deepEqual(payload.failures, ['test-report/junit.xml']);
  fs.writeFileSync(target, original);

  fs.rmSync(path.join(out, 'sbom', 'sbom.json'));
  const missing = run(['verify', '--dir', out], root);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /sbom\/sbom\.json/);

  const manifestPath = path.join(out, 'evidence.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.version = 'flow-kit-evidence/v2';
  write(manifestPath, JSON.stringify(manifest, null, 2));
  const badVersion = run(['verify', '--dir', out], root);
  assert.equal(badVersion.status, 2);
  assert.match(badVersion.stderr, /flow-kit-evidence\/v2/);
});

test('pack exits 2 naming an explicitly passed missing input', () => {
  const root = tmp();
  const fx = fixtures(root);
  const missing = path.join(fx, 'does-not-exist.json');
  const r = run(['pack', '--out', path.join(root, 'out'), '--test-report', missing], root);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /does-not-exist\.json/);
});

test('pack exits 2 on basename collision within one kind', () => {
  const root = tmp();
  write(path.join(root, 'a', 'junit.xml'), JUNIT);
  write(path.join(root, 'b', 'junit.xml'), JUNIT);
  const inputs = [path.join(root, 'a', 'junit.xml'), path.join(root, 'b', 'junit.xml')].join(',');
  const r = run(['pack', '--out', path.join(root, 'out'), '--test-report', inputs], root);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /junit\.xml/);
  assert.match(r.stderr, /冲突/);
});

test('pack exits 2 on unknown platform', () => {
  const root = tmp();
  const fx = fixtures(root);
  const r = run(packArgs(path.join(root, 'out'), fx, ['--platform', 'jenkins']), root);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /jenkins/);
  assert.match(r.stderr, /platform/);
});

test('format inference covers junit, sbom variants, spdx, jsonl, attestation, json, text, binary', () => {
  const root = tmp();
  const fx = path.join(root, 'fx');
  write(path.join(fx, 'junit.xml'), JUNIT);
  write(path.join(fx, 'cyclonedx.json'), `${JSON.stringify({ bomFormat: 'CycloneDX', specVersion: '1.5' })}\n`);
  write(path.join(fx, 'flowkit-sbom.json'), `${JSON.stringify({ bomFormat: 'FlowKit-A-SBOM' })}\n`);
  write(path.join(fx, 'spdx.json'), `${JSON.stringify({ spdxVersion: 'SPDX-2.3', SPDXID: 'SPDXRef-DOCUMENT' })}\n`);
  write(path.join(fx, 'results.jsonl'), '{"ok":true}\n');
  write(path.join(fx, 'attestation.json'), `${JSON.stringify({ schema: 'flow-kit-attest/v1' })}\n`);
  write(path.join(fx, 'plain.json'), '{"hello":"world"}\n');
  write(path.join(fx, 'notes.txt'), 'notes\n');
  fs.writeFileSync(path.join(fx, 'blob.bin'), Buffer.from([0, 1, 2, 3]));

  const out = path.join(root, 'out');
  const r = run([
    'pack', '--out', out,
    '--test-report', path.join(fx, 'junit.xml'),
    '--sbom', [
      path.join(fx, 'cyclonedx.json'),
      path.join(fx, 'flowkit-sbom.json'),
      path.join(fx, 'spdx.json'),
    ].join(','),
    '--eval', path.join(fx, 'results.jsonl'),
    '--attestation', path.join(fx, 'attestation.json'),
    '--gate-report', [
      path.join(fx, 'plain.json'),
      path.join(fx, 'notes.txt'),
      path.join(fx, 'blob.bin'),
    ].join(','),
  ], root);
  assert.equal(r.status, 0, r.stderr);

  const formats = Object.fromEntries(
    manifestOf(out).artifacts.map((a) => [a.path, a.format]),
  );
  assert.deepEqual(formats, {
    'test-report/junit.xml': 'junit',
    'eval/results.jsonl': 'jsonl',
    'sbom/cyclonedx.json': 'cyclonedx',
    'sbom/flowkit-sbom.json': 'flow-kit-sbom',
    'sbom/spdx.json': 'spdx',
    'attestation/attestation.json': 'attestation',
    'gate-report/plain.json': 'json',
    'gate-report/notes.txt': 'text',
    'gate-report/blob.bin': 'binary',
  });
});

test('artifact paths use forward slashes on every platform', () => {
  const root = tmp();
  const fx = fixtures(root);
  const out = path.join(root, 'out');
  assert.equal(run(packArgs(out, fx), root).status, 0);
  for (const artifact of manifestOf(out).artifacts) {
    assert.ok(!artifact.path.includes('\\'), artifact.path);
    assert.equal(artifact.path, artifact.path.split(path.sep).join('/'));
    assert.match(artifact.path, /^(test-report|gate-report|eval|sbom|attestation)\/[^/]+$/);
  }
});

test('evidence schema declares the v1 contract', () => {
  const schema = JSON.parse(fs.readFileSync(SCHEMA, 'utf8'));
  assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.ok(schema.$id.endsWith('/schemas/evidence.schema.json'));
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ['version', 'kit', 'generatedAt', 'subject', 'artifacts']);
  assert.equal(schema.properties.version.const, 'flow-kit-evidence/v1');
  assert.deepEqual(schema.properties.subject.properties.platform.enum, ['local', 'github', 'azure', 'gitlab']);
  assert.equal(schema.properties.subject.additionalProperties, false);
  assert.equal(schema.properties.kit.additionalProperties, false);
  assert.deepEqual(schema.properties.artifacts.items.properties.kind.enum, [
    'test-report', 'gate-report', 'eval', 'sbom', 'attestation',
  ]);
  assert.equal(schema.properties.artifacts.minItems, 1);
  assert.equal(schema.properties.artifacts.items.additionalProperties, false);
  assert.equal(schema.properties.artifacts.items.properties.sha256.pattern, '^[0-9a-f]{64}$');
  assert.deepEqual(schema.properties.artifacts.items.required, ['kind', 'format', 'path', 'sha256', 'bytes']);
  assert.equal(schema.properties.digest.pattern, '^[0-9a-f]{64}$');
});
