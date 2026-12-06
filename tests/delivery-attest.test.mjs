import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');
const EVIDENCE = path.join(KIT, 'templates', 'engine', '.agents', 'scripts', 'evidence.mjs');

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

function run(args, cwd) {
  return spawnSync(process.execPath, args, { cwd, encoding: 'utf8', env: { ...process.env, FLOW_KIT_TEST: '1' } });
}

function fixture(root) {
  write(path.join(root, 'fixtures', 'junit.xml'), '<testsuites tests="1"><testsuite name="s"><testcase name="t"/></testsuite></testsuites>\n');
  write(path.join(root, 'fixtures', 'sbom.json'), '{"bomFormat":"FlowKit-A-SBOM","components":[]}\n');
  write(path.join(root, 'fixtures', 'install.json'), `${JSON.stringify({ schema: 'flow-kit-attest/v1', ok: true, chain: { root: 'a'.repeat(64) } }, null, 2)}\n`);
  write(path.join(root, 'artifact.tgz'), 'artifact-v1\n');
  const pack = run([EVIDENCE, 'pack', '--out', 'evidence', '--test-report', 'fixtures/junit.xml', '--sbom', 'fixtures/sbom.json', '--platform', 'local', '--commit', 'abc123', '--run-id', '42'], root);
  assert.equal(pack.status, 0, pack.stderr);
}

test('delivery attest binds evidence, artifact and installation proof; verify detects tampering', () => {
  const root = makeTmp('flow-kit-delivery-');
  fixture(root);
  const attest = run([BIN, 'delivery', 'attest', '--evidence', 'evidence', '--out', 'proof.json', '--artifact', 'artifact.tgz', '--install-attest', 'fixtures/install.json', '--json'], root);
  assert.equal(attest.status, 0, attest.stderr);
  const proof = JSON.parse(attest.stdout);
  assert.equal(proof.schema, 'flow-kit-delivery-attest/v1');
  assert.equal(proof.ok, true);
  assert.equal(proof.subject.commit, 'abc123');
  assert.equal(proof.subject.runId, '42');
  assert.equal(proof.artifacts.length, 1);
  assert.equal(proof.installation.ok, true);
  assert.match(proof.chain.root, /^[0-9a-f]{64}$/);

  const verify = run([BIN, 'delivery', 'verify', '--proof', 'proof.json', '--evidence', 'evidence', '--artifact', 'artifact.tgz', '--install-attest', 'fixtures/install.json', '--json'], root);
  assert.equal(verify.status, 0, verify.stderr);
  assert.equal(JSON.parse(verify.stdout).ok, true);

  write(path.join(root, 'artifact.tgz'), 'artifact-v2\n');
  const tampered = run([BIN, 'delivery', 'verify', '--proof', 'proof.json', '--evidence', 'evidence', '--artifact', 'artifact.tgz', '--install-attest', 'fixtures/install.json', '--json'], root);
  assert.equal(tampered.status, 1);
  assert.equal(JSON.parse(tampered.stdout).ok, false);
});

test('delivery attestation can be signed and verified with the notary commands', () => {
  const root = makeTmp('flow-kit-delivery-sign-');
  fixture(root);
  const attest = run([BIN, 'delivery', 'attest', '--evidence', 'evidence', '--out', 'proof.json', '--json'], root);
  assert.equal(attest.status, 0, attest.stderr);
  const keygen = run([BIN, 'keygen', '--target', '.', '--out', 'keys', '--json'], root);
  assert.equal(keygen.status, 0, keygen.stderr);
  const sign = run([BIN, 'sign', 'delivery', '--target', '.', '--file', 'proof.json', '--key', 'keys/flow-kit-key.pem', '--out', 'proof.sig', '--json'], root);
  assert.equal(sign.status, 0, sign.stderr);
  assert.equal(JSON.parse(sign.stdout).target, 'delivery');
  const verify = run([BIN, 'verify-sig', 'delivery', '--target', '.', '--file', 'proof.json', '--sig', 'proof.sig', '--key', 'keys/flow-kit-key.pub.pem', '--json'], root);
  assert.equal(verify.status, 0, verify.stderr);
  assert.equal(JSON.parse(verify.stdout).ok, true);
});

test('delivery attestation satisfies the closed schema', () => {
  const root = makeTmp('flow-kit-delivery-schema-');
  fixture(root);
  const attest = run([BIN, 'delivery', 'attest', '--evidence', 'evidence', '--out', 'proof.json', '--json'], root);
  assert.equal(attest.status, 0, attest.stderr);
  const proof = JSON.parse(fs.readFileSync(path.join(root, 'proof.json'), 'utf8'));
  const schema = JSON.parse(fs.readFileSync(path.join(KIT, 'schemas', 'delivery-attestation.schema.json'), 'utf8'));
  assert.deepEqual(Object.keys(proof).filter((key) => !(key in schema.properties)), []);
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.properties.schema.const, proof.schema);
});
