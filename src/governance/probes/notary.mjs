import fs from 'node:fs';
import path from 'node:path';
import { resolvePublicKeyPath, readSignatureFile, verifySignature } from '../../install/notary.mjs';
import { buildAttestation } from '../../install/attest.mjs';
import { listHandoffFiles, verifyHandoffEnvelope } from '../../install/handoff.mjs';
import { notaryTouches } from './touches.mjs';

export default {
  titleKey: 'gate.guardNotaryTitle',
  defaultTitle: 'Cryptographic Notary & Proof Integrity',
  diffTouches: (_target, changedFiles) => notaryTouches(changedFiles),
  diffSkipReason: (count, t) => t('gate.diffNotaryNoChanges', { count })
    || `0 signed proofs or handoffs modified in diff scope (${count} files changed)`,
  evaluate(target, { notary = {}, t }) {
    let pubKeyPath = notary.pubkey ? path.resolve(notary.pubkey) : null;
    if (!pubKeyPath && notary.key) {
      const candidatePub = String(notary.key).endsWith('.pub.pem')
        ? path.resolve(notary.key)
        : path.resolve(notary.key).replace(/\.pem$/, '.pub.pem');
      if (fs.existsSync(candidatePub)) pubKeyPath = candidatePub;
    }
    if (!pubKeyPath) pubKeyPath = resolvePublicKeyPath(target);
    const pubKey = pubKeyPath && fs.existsSync(pubKeyPath) ? fs.readFileSync(pubKeyPath, 'utf8') : null;

    const attestationSigPath = path.join(target, '.agents', 'attestation.sig');
    const attestationPath = path.join(target, '.agents', 'attestation.json');
    const sbomSigPath = path.join(target, '.agents', 'sbom.sig');
    const sbomPath = notary.sbom ? path.resolve(notary.sbom) : path.join(target, '.agents', 'sbom.json');
    const handoffsDir = path.join(target, '.agents', 'handoffs');

    let checkedCount = 0;
    const violations = [];
    const doctorChecks = [];

    const handoffStats = {
      total: 0,
      pending: 0,
      accepted: 0,
      completed: 0,
      rejected: 0,
      tampered: 0,
      warned: 0,
      warnings: [],
      clean: true,
      files: [],
    };

    // 1. Attestation signature
    if (fs.existsSync(attestationSigPath)) {
      checkedCount += 1;
      if (!pubKey) {
        violations.push(t('gate.notaryMissingKey', { file: 'attestation.sig' }) || 'Missing notary public key for attestation.sig');
        doctorChecks.push({ ok: false, name: 'signature attestation', detail: t('doctor.sigMissingKey') });
      } else if (!fs.existsSync(attestationPath)) {
        if (!notary.rebuildPayload) {
          violations.push(t('gate.notaryMissingPayload', { file: 'attestation.json' }) || 'Missing attestation.json payload');
          doctorChecks.push({ ok: false, name: 'signature attestation', detail: t('gate.notaryMissingPayload', { file: 'attestation.json' }) || 'Missing attestation.json payload' });
        } else {
          // doctor 自愈（旧 doctor 行为）：载荷缺失时按当前目标重建再验签；gate 不传该选项，缺载荷仍为违规。
          try {
            const sigObj = readSignatureFile(attestationSigPath);
            const payload = buildAttestation(target);
            const verifyRes = verifySignature({ payload, signatureObject: sigObj, publicKeyPem: pubKey });
            if (verifyRes.ok) {
              doctorChecks.push({ ok: true, name: 'signature attestation', detail: t('doctor.sigAttestationOk', { fp: verifyRes.fingerprint }) });
            } else {
              violations.push(t('gate.notaryTampered', { file: 'attestation.json', error: verifyRes.detail || verifyRes.error }));
              doctorChecks.push({ ok: false, name: 'signature attestation', detail: t('doctor.sigAttestationFailed', { detail: verifyRes.detail || verifyRes.error }) });
            }
          } catch (err) {
            violations.push(t('gate.notaryTampered', { file: 'attestation.json', error: err.message }));
            doctorChecks.push({ ok: false, name: 'signature attestation', detail: t('doctor.sigAttestationFailed', { detail: err.message }) });
          }
        }
      } else {
        try {
          const sigObj = readSignatureFile(attestationSigPath);
          const payload = JSON.parse(fs.readFileSync(attestationPath, 'utf8'));
          const verifyRes = verifySignature({ payload, signatureObject: sigObj, publicKeyPem: pubKey });
          if (verifyRes.ok) {
            doctorChecks.push({ ok: true, name: 'signature attestation', detail: t('doctor.sigAttestationOk', { fp: verifyRes.fingerprint }) });
          } else {
            violations.push(t('gate.notaryTampered', { file: 'attestation.json', error: verifyRes.detail || verifyRes.error }));
            doctorChecks.push({ ok: false, name: 'signature attestation', detail: t('doctor.sigAttestationFailed', { detail: verifyRes.detail || verifyRes.error }) });
          }
        } catch (err) {
          violations.push(t('gate.notaryTampered', { file: 'attestation.json', error: err.message }));
          doctorChecks.push({ ok: false, name: 'signature attestation', detail: t('doctor.sigAttestationFailed', { detail: err.message }) });
        }
      }
    }

    // 2. SBOM signature
    if (fs.existsSync(sbomSigPath)) {
      checkedCount += 1;
      if (!pubKey) {
        violations.push(t('gate.notaryMissingKey', { file: 'sbom.sig' }) || 'Missing notary public key for sbom.sig');
        doctorChecks.push({ ok: false, name: 'signature sbom', detail: t('doctor.sigMissingKey') });
      } else if (!fs.existsSync(sbomPath)) {
        violations.push(t('gate.notaryMissingPayload', { file: 'sbom.json' }) || 'Missing sbom.json payload');
        doctorChecks.push({ ok: false, name: 'signature sbom', detail: t('doctor.sigMissingSbom') });
      } else {
        try {
          const sigObj = readSignatureFile(sbomSigPath);
          const payload = JSON.parse(fs.readFileSync(sbomPath, 'utf8'));
          const verifyRes = verifySignature({ payload, signatureObject: sigObj, publicKeyPem: pubKey });
          if (verifyRes.ok) {
            doctorChecks.push({ ok: true, name: 'signature sbom', detail: t('doctor.sigSbomOk', { fp: verifyRes.fingerprint }) });
          } else {
            violations.push(t('gate.notaryTampered', { file: 'sbom.json', error: verifyRes.detail || verifyRes.error }));
            doctorChecks.push({ ok: false, name: 'signature sbom', detail: t('doctor.sigSbomFailed', { detail: verifyRes.detail || verifyRes.error }) });
          }
        } catch (err) {
          violations.push(t('gate.notaryTampered', { file: 'sbom.json', error: err.message }));
          doctorChecks.push({ ok: false, name: 'signature sbom', detail: t('doctor.sigSbomFailed', { detail: err.message }) });
        }
      }
    }

    // 3. Multi-agent Handoff Envelopes
    if (fs.existsSync(handoffsDir)) {
      const handoffs = listHandoffFiles(target, { includeInvalid: true });
      handoffStats.total = handoffs.length;
      for (const hItem of handoffs) {
        checkedCount += 1;
        handoffStats.files.push(hItem);

        if (!hItem.envelope) {
          handoffStats.tampered += 1;
          const problems = hItem.invalidReason || 'Invalid handoff file';
          violations.push(t('gate.handoffTampered', { id: hItem.name, error: problems }));
          doctorChecks.push({
            ok: false,
            name: `handoff ${hItem.name}`,
            detail: t('doctor.handoffDrift', { id: hItem.name, problems }),
          });
          continue;
        }

        const st = hItem.envelope.status;
        if (st === 'pending') handoffStats.pending += 1;
        else if (st === 'accepted') handoffStats.accepted += 1;
        else if (st === 'completed') handoffStats.completed += 1;
        else if (st === 'rejected') handoffStats.rejected += 1;

        const verifyRes = verifyHandoffEnvelope({
          target,
          envelope: hItem.envelope,
          publicKeyPem: pubKey,
        });

        if (verifyRes.ok) {
          if (verifyRes.warnings?.length) {
            handoffStats.warned += 1;
            for (const w of verifyRes.warnings) {
              if (handoffStats.warnings.length < 5) handoffStats.warnings.push(w);
            }
          }
          doctorChecks.push({
            ok: true,
            name: `handoff ${hItem.envelope.id}`,
            detail: t('doctor.handoffOk', {
              id: hItem.envelope.id,
              from: hItem.envelope.fromRole,
              to: hItem.envelope.toRole,
            }),
          });
        } else {
          handoffStats.tampered += 1;
          const problems = (verifyRes.problems || []).join('; ') || 'tampered';
          violations.push(t('gate.handoffTampered', {
            id: hItem.envelope?.id || hItem.file,
            error: problems,
          }));
          doctorChecks.push({
            ok: false,
            name: `handoff ${hItem.envelope?.id || hItem.name}`,
            detail: t('doctor.handoffDrift', { id: hItem.envelope?.id || hItem.name, problems }),
          });
        }
      }
      handoffStats.clean = handoffStats.tampered === 0;
    }

    if (checkedCount === 0) {
      return {
        status: 'skipped',
        reason: t('gate.notaryNoSignatures') || 'No signed attestations or handoffs found in project',
        doctorChecks: [],
        handoffStats,
      };
    }

    if (violations.length > 0) {
      return {
        status: 'failed',
        reason: violations.join('; '),
        hint: t('gate.notaryFixHint') || 'Run flow-kit sign or re-verify compromised signatures',
        details: { violations, count: checkedCount },
        doctorChecks,
        handoffStats,
      };
    }

    return {
      status: 'passed',
      reason: t('gate.notaryOk', { count: checkedCount }) || `All ${checkedCount} signed proofs verified intact`,
      details: { count: checkedCount },
      doctorChecks,
      handoffStats,
    };
  },
};
