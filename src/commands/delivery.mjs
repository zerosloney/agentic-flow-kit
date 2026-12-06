import path from 'node:path';
import { flag } from '../cli/args.mjs';
import { resolveTarget } from '../install/target.mjs';
import { buildDeliveryAttestation, verifyDeliveryAttestation, writeDeliveryAttestation } from '../install/delivery-attest.mjs';
import { recordDelivery, promoteDelivery, rollbackDelivery } from '../install/delivery-record.mjs';
import { recordDeliveryObservation, getDeliveryStatus } from '../install/delivery-observe.mjs';
import { checkDelivery, buildDeliveryCheckError } from '../install/delivery-check.mjs';

function splitList(value) {
  return String(value || '').split(',').map((item) => item.trim()).filter(Boolean);
}

function resolveInput(target, value) {
  return value ? path.resolve(target, value) : null;
}

function usageError(message) {
  const error = new Error(message);
  error.code = 'BAD_ARGS';
  throw error;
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
      inputFile: resolveInput(target, args.input),
      errorRate: args['error-rate'],
      p95LatencyMs: args['p95-latency-ms'],
      availability: args.availability,
      incidents: args.incident == null ? null : splitList(args.incident),
      createIncident: args['create-incident'],
      incidentModule: args['incident-module'],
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

  if (subcommand === 'check') {
    if (!args.record) {
      const err = new Error(t('delivery.checkRequired'));
      err.code = 'MISSING_ARG';
      throw err;
    }
    const onDegraded = args['on-degraded'] ?? 'warn';
    const onInsufficientData = args['on-insufficient-data'] ?? null;
    const maxAgeSeconds = args['max-age-seconds'] == null ? null : Number(args['max-age-seconds']);
    if (!['warn', 'fail'].includes(onDegraded)) usageError(t('delivery.checkBadPolicy', { flag: '--on-degraded' }));
    if (onInsufficientData !== null && !['warn', 'fail'].includes(onInsufficientData)) {
      usageError(t('delivery.checkBadPolicy', { flag: '--on-insufficient-data' }));
    }
    if (maxAgeSeconds !== null && (!Number.isInteger(maxAgeSeconds) || maxAgeSeconds <= 0)) {
      usageError(t('delivery.checkBadMaxAge'));
    }
    const options = { target, recordId: args.record, onDegraded, onInsufficientData, maxAgeSeconds };
    let result;
    let exitCode = 0;
    try {
      result = checkDelivery(options);
    } catch (error) {
      if (error.code === 'DELIVERY_RECORD_NOT_FOUND') {
        result = buildDeliveryCheckError(new Error(t(
          error.reason === 'ambiguous' ? 'delivery.checkRecordAmbiguous' : 'delivery.checkRecordNotFound',
        )), options);
        exitCode = 3;
      } else if (error.code === 'DELIVERY_LEDGER_CORRUPT' || error.code === 'DELIVERY_OBSERVATION_CORRUPT') {
        result = buildDeliveryCheckError(new Error(t('delivery.checkDataCorrupt')), options);
        exitCode = 1;
      } else {
        throw error;
      }
    }
    if (result.decision === 'fail' && exitCode === 0) exitCode = 1;
    if (asJson) console.log(JSON.stringify(result, null, 2));
    else if (result.decision === 'warn') {
      console.log(t('delivery.checkWarn', {
        id: result.record?.id || args.record,
        health: result.health,
        reasons: result.reasons.join(', '),
      }));
    } else if (result.ok) {
      console.log(t('delivery.checkPass', {
        id: result.record?.id || args.record,
        health: result.health,
      }));
    } else {
      console.error(t('delivery.checkFail', {
        id: result.record?.id || args.record,
        problems: result.problems.length ? result.problems.join('; ') : result.reasons.join(', '),
      }));
    }
    return exitCode;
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
