import path from 'node:path';
import { flag } from '../cli/args.mjs';
import { resolveTarget } from '../install/target.mjs';
import { buildDeliveryAttestation, verifyDeliveryAttestation, writeDeliveryAttestation } from '../install/delivery-attest.mjs';
import { recordDelivery, promoteDelivery, rollbackDelivery } from '../install/delivery-record.mjs';
import { recordDeliveryObservation, getDeliveryStatus } from '../install/delivery-observe.mjs';

function splitList(value) {
  return String(value || '').split(',').map((item) => item.trim()).filter(Boolean);
}

function resolveInput(target, value) {
  return value ? path.resolve(target, value) : null;
}

export function deliveryCommand({ args, t }) {
  const target = resolveTarget(args);
  const subcommand = String(args._[1] || 'help').toLowerCase();
  const asJson = flag(args, 'json');

  if (subcommand === 'help' || flag(args, 'help') || flag(args, 'h')) {
    const text = t('delivery.help');
    if (asJson) console.log(JSON.stringify({ help: text }, null, 2));
    else console.log(text);
    return 0;
  }

  if (subcommand === 'attest') {
    if (!args.evidence) {
      const err = new Error(t('delivery.evidenceRequired'));
      err.code = 'MISSING_ARG';
      throw err;
    }
    const proof = buildDeliveryAttestation({
      target,
      evidenceDir: resolveInput(target, args.evidence),
      artifacts: splitList(args.artifact),
      installAttestation: resolveInput(target, args['install-attest']),
      subject: {
        platform: args.platform,
        ref: args.ref,
        commit: args.commit,
        runId: args['run-id'],
        event: args.event,
      },
    });
    const out = args.out ? path.resolve(target, args.out) : path.join(target, '.agents', 'delivery-attestation.json');
    writeDeliveryAttestation(out, proof);
    if (asJson) console.log(JSON.stringify({ ...proof, output: out }, null, 2));
    else if (proof.ok) console.log(t('delivery.attested', { root: proof.chain.root, out }));
    else {
      console.error(t('delivery.attestFailed', { problems: proof.problems.join('; '), out }));
    }
    return proof.ok ? 0 : 1;
  }

  if (subcommand === 'verify') {
    if (!args.proof || !args.evidence) {
      const err = new Error(t('delivery.verifyRequired'));
      err.code = 'MISSING_ARG';
      throw err;
    }
    const result = verifyDeliveryAttestation({
      target,
      proofPath: resolveInput(target, args.proof),
      evidenceDir: resolveInput(target, args.evidence),
      artifacts: splitList(args.artifact),
      installAttestation: resolveInput(target, args['install-attest']),
    });
    if (asJson) console.log(JSON.stringify(result, null, 2));
    else if (result.ok) console.log(t('delivery.verified', { root: result.proof.chain.root }));
    else console.error(t('delivery.verifyFailed', { problems: result.problems.join('; ') }));
    return result.ok ? 0 : 1;
  }

  if (['record', 'promote', 'rollback'].includes(subcommand)) {
    const required = subcommand === 'record'
      ? ['proof', 'env', 'status', 'deployment-id']
      : subcommand === 'promote'
        ? ['proof', 'from', 'to', 'deployment-id']
        : ['proof', 'env', 'rollback-target', 'deployment-id', 'reason'];
    for (const key of required) {
      if (!args[key]) {
        const err = new Error(t('delivery.recordRequired', { action: subcommand, flag: `--${key}` }));
        err.code = 'MISSING_ARG';
        throw err;
      }
    }
    const common = {
      target,
      proofPath: resolveInput(target, args.proof),
      artifactFile: resolveInput(target, args.artifact),
      deploymentId: args['deployment-id'],
      actor: args.actor,
      approval: args.approval,
      reason: args.reason,
      recordedAt: args['recorded-at'],
      out: args.out ? path.resolve(target, args.out) : null,
    };
    const result = subcommand === 'record'
      ? recordDelivery({ ...common, environment: args.env, status: args.status })
      : subcommand === 'promote'
        ? promoteDelivery({ ...common, from: args.from, to: args.to })
        : rollbackDelivery({ ...common, environment: args.env, targetId: args['rollback-target'] });
    if (asJson) console.log(JSON.stringify(result, null, 2));
    else if (result.ok) console.log(t('delivery.recordOk', {
      action: subcommand,
      id: result.record.id,
      out: result.output || t('delivery.existingRecord'),
    }));
    else console.error(t('delivery.recordFailed', { problems: result.problems.join('; ') }));
    return result.ok ? 0 : 1;
  }

  if (subcommand === 'observe') {
    if (!args.record) {
      const err = new Error(t('delivery.observeRequired'));
      err.code = 'MISSING_ARG';
      throw err;
    }
    const result = recordDeliveryObservation({
      target,
      recordId: args.record,
      artifactFile: resolveInput(target, args.artifact),
      errorRate: args['error-rate'],
      p95LatencyMs: args['p95-latency-ms'],
      availability: args.availability,
      incidents: splitList(args.incident),
      observedAt: args['observed-at'],
      windowStart: args['window-start'],
      windowEnd: args['window-end'],
      out: args.out ? path.resolve(target, args.out) : null,
    });
    if (asJson) console.log(JSON.stringify(result, null, 2));
    else if (result.ok) console.log(t('delivery.observed', {
      id: result.observation.id,
      health: result.observation.health,
      out: result.output || t('delivery.existingRecord'),
    }));
    else console.error(t('delivery.observeFailed', { problems: result.problems.join('; ') }));
    return result.ok ? 0 : 1;
  }

  if (subcommand === 'status') {
    if (!args.record) {
      const err = new Error(t('delivery.statusRequired'));
      err.code = 'MISSING_ARG';
      throw err;
    }
    const result = getDeliveryStatus(target, args.record);
    if (asJson) console.log(JSON.stringify(result, null, 2));
    else if (result.ok) {
      console.log(t('delivery.statusOk', {
        id: result.status.record.id,
        health: result.status.health,
        observations: result.status.observationCount,
      }));
      if (result.status.rollbackRecommendation) {
        console.log(t('delivery.rollbackRecommended', {
          targetId: result.status.rollbackRecommendation.targetId,
          command: result.status.rollbackRecommendation.command,
        }));
      }
    } else console.error(t('delivery.statusFailed', { problems: result.problems.join('; ') }));
    return result.ok ? 0 : 1;
  }

  const err = new Error(t('delivery.usage'));
  err.code = 'BAD_COMMAND';
  throw err;
}
