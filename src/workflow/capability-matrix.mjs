import { hostWorkflowInfo } from '../hosts/registry.mjs';
import { validateWorkflow, workflowFeatures, missingWorkflowFeatures } from './ir.mjs';
import { supportedWorkflowCompilerHosts } from './compilers/index.mjs';

export function buildWorkflowCapabilityMatrix(input, hosts = null) {
  const spec = validateWorkflow(input);
  const selected = (Array.isArray(hosts) && hosts.length ? hosts : supportedWorkflowCompilerHosts())
    .map((host) => String(host).trim().toLowerCase())
    .filter(Boolean);
  const requiredFeatures = workflowFeatures(spec);
  return selected.map((host) => {
    const info = hostWorkflowInfo(host);
    const missingFeatures = missingWorkflowFeatures(spec, info.features);
    return {
      host,
      mode: info.mode,
      format: info.format,
      requiredFeatures,
      supportedFeatures: [...info.features],
      missingFeatures,
      fallback: missingFeatures.length ? 'portable-dag' : null,
    };
  });
}
