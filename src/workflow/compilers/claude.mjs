import { compileScriptWorkflow } from './common.mjs';

export function compileClaudeWorkflow(input) {
  return compileScriptWorkflow(input, {
    host: 'claude',
    hostLabel: 'Claude',
    conditionErrorCode: 'CLAUDE_CONDITION_UNSUPPORTED',
    parallelTask: (body) => `(async () => {\n${body}\n})()`,
    preamble: (spec) => [
      `export const meta = ${JSON.stringify({ name: spec.name || 'unnamed-workflow', description: spec.description || 'Compiled by agentic-flow-kit' }, null, 2)};`,
    ],
  });
}
