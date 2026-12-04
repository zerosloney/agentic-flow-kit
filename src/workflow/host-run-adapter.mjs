import {
  createWorkflowRun,
  readWorkflowRun,
  updateWorkflowRun,
  appendWorkflowEvent,
  recordWorkflowArtifact,
  recordWorkflowEvidence,
  importDagRunIntoJournal,
} from './run-journal.mjs';

export class HostRunAdapter {
  constructor({ host = null, backend = 'native-record' } = {}) {
    this.host = host;
    this.backend = backend;
  }

  async start() {
    const err = new Error(`host run adapter '${this.backend}' does not support programmatic start; use the host-native workflow entry`);
    err.code = 'HOST_RUN_ADAPTER_UNSUPPORTED';
    throw err;
  }

  async status(target, runId) {
    return readWorkflowRun(target, runId);
  }

  async record(target, input) {
    return createWorkflowRun(target, { ...input, host: input.host || this.host, backend: input.backend || this.backend });
  }

  async event(target, runId, event) {
    return appendWorkflowEvent(target, runId, event);
  }

  async artifact(target, runId, artifact) {
    return recordWorkflowArtifact(target, runId, artifact);
  }

  async evidence(target, runId, evidence) {
    return recordWorkflowEvidence(target, runId, evidence);
  }

  async cancel(target, runId, reason = 'cancelled') {
    updateWorkflowRun(target, runId, { status: 'ABORTED', finishedAt: new Date().toISOString() });
    return appendWorkflowEvent(target, runId, { type: 'cancel', reason });
  }

  async resume() {
    const err = new Error(`host run adapter '${this.backend}' does not support programmatic resume; use the host-native workflow entry`);
    err.code = 'HOST_RUN_ADAPTER_UNSUPPORTED';
    throw err;
  }
}

export class PortableDagRunAdapter extends HostRunAdapter {
  constructor({ host = 'portable' } = {}) {
    super({ host, backend: 'portable-dag' });
  }

  async import(target, dagRunId) {
    return importDagRunIntoJournal(target, dagRunId, this.host);
  }
}
