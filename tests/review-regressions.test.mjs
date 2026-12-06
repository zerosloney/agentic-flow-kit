import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';
import { createHandoffEnvelope } from '../src/install/handoff.mjs';
import { generateKeyPair, getPayloadDigestLegacy, verifySignature, NOTARY_SCHEMA } from '../src/install/notary.mjs';
import { readTrustStore, TRUST_STORE_REL } from '../src/governance/supply-chain.mjs';
import { readRuntimeDefenseConfig } from '../src/kernel/runtime-defense-core.cjs';
import { readGatewayPolicy, MCP_GATEWAY_CONFIG_REL } from '../src/install/mcp-gateway.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');
const run = (args, cwd) => spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8' });

function initInstalledRepo(hosts = 'claude') {
  const dir = makeTmp('review-reg-');
  spawnSync('git', ['init', '-q'], { cwd: dir });
  const r = run(['install', '--agent', hosts, '--stack', 'node', '--target', dir, '--ci', 'none', '--scaffold', 'minimal'], dir);
  assert.equal(r.status, 0, r.stderr);
  return dir;
}

test('handoff rejects secrets hidden inside circular structures', () => {
  const dir = initInstalledRepo();
  const dagContext = { note: 'AKIAIOSFODNN7EXAMPLE' }; // secrets-lite:allow
  dagContext.self = dagContext;
  assert.throws(
    () => createHandoffEnvelope({ target: dir, fromRole: 'a', toRole: 'b', summary: 'clean', dagContext }),
    /CONTEXT_TAINTED|Context contamination/,
  );
});

test('notary verifies signatures produced under the legacy digest口径 (CRLF payload strings)', () => {
  const pair = generateKeyPair();
  const payload = { a: 'x\r\ny' };
  const legacyDigest = getPayloadDigestLegacy(payload);
  const sig = crypto.sign(null, Buffer.from(legacyDigest, 'utf8'), pair.privateKey).toString('base64');
  const res = verifySignature({
    payload,
    signatureObject: {
      schema: NOTARY_SCHEMA,
      algorithm: pair.algorithm,
      payloadDigest: legacyDigest,
      publicKeyFingerprint: undefined,
      signature: sig,
    },
    publicKeyPem: pair.publicKey,
  });
  assert.equal(res.ok, true, JSON.stringify(res));
});

test('config loaders treat type-valid but structurally invalid JSON as corrupt (fail-closed)', () => {
  const tmp = makeTmp('review-cfg-');

  const trustFile = path.join(tmp, TRUST_STORE_REL);
  fs.mkdirSync(path.dirname(trustFile), { recursive: true });
  fs.writeFileSync(trustFile, '"not-an-object"', 'utf8');
  assert.throws(() => readTrustStore(tmp), (e) => e.code === 'TRUST_STORE_CORRUPT');

  const rdFile = path.join(tmp, '.agents', 'config', 'runtime-defense.json');
  fs.mkdirSync(path.dirname(rdFile), { recursive: true });
  fs.writeFileSync(rdFile, '123', 'utf8');
  assert.throws(() => readRuntimeDefenseConfig(tmp), (e) => e.code === 'RUNTIME_DEFENSE_CONFIG_CORRUPT');

  const gwFile = path.join(tmp, MCP_GATEWAY_CONFIG_REL);
  fs.mkdirSync(path.dirname(gwFile), { recursive: true });
  fs.writeFileSync(gwFile, '[]', 'utf8');
  assert.throws(() => readGatewayPolicy(tmp), (e) => e.code === 'BAD_POLICY');
});

test('read-only commands survive a malformed user container; remove-host skips it intact', () => {
  const dir = initInstalledRepo();
  // 把 merge-mcp 目标里的容器改成数组：形态损坏只属于"预期值不可得"，不能炸 diff/doctor，
  // remove-host 也不得覆盖用户内容。
  const mcpRel = '.mcp.json';
  const mcpPath = path.join(dir, mcpRel);
  fs.writeFileSync(mcpPath, `${JSON.stringify({ mcpServers: ['user-owned'] })}\n`, 'utf8');

  const diff = run(['diff', '--json', '--target', dir], dir);
  assert.notEqual(diff.status, 127, diff.stderr);
  assert.match(diff.stderr, /^$/, 'diff must not crash on malformed user container');

  const doctor = run(['doctor', '--json', '--target', dir], dir);
  assert.doesNotThrow(() => JSON.parse(doctor.stdout), 'doctor --json must stay parseable');

  const rm = run(['remove-host', 'claude', '--target', dir], dir);
  assert.notEqual(rm.status, 127, rm.stderr);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(mcpPath, 'utf8')),
    { mcpServers: ['user-owned'] },
    'malformed user content must survive remove-host',
  );
});

test('sandbox exec is fail-closed on struct-invalid config', () => {
  const dir = initInstalledRepo();
  const cfg = path.join(dir, '.agents', 'config', 'sandbox.json');
  fs.writeFileSync(cfg, '123', 'utf8');
  const r = run(['sandbox', 'exec', '--dry-run', 'git status', '--target', dir], dir);
  assert.notEqual(r.status, 0, 'struct-invalid config must not fall back to defaults at exec time');
  assert.match(r.stderr, /integrity|SANDBOX_POLICY_VIOLATION|unreadable/i);
});
