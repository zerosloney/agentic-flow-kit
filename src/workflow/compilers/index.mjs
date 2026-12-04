import { compileZCodeWorkflow } from './zcode.mjs';
import { compileClaudeWorkflow } from './claude.mjs';
import { compileDshWorkflow } from './dsh.mjs';

const COMPILERS = new Map([
  ['zcode', compileZCodeWorkflow],
  ['claude', compileClaudeWorkflow],
  ['dsh', compileDshWorkflow],
]);

export function compileWorkflow(host, spec) {
  const key = String(host || '').trim().toLowerCase();
  const compiler = COMPILERS.get(key);
  if (!compiler) {
    const err = new Error(`no native workflow compiler for host '${key || '<missing>'}'`);
    err.code = 'WORKFLOW_COMPILER_UNSUPPORTED';
    throw err;
  }
  return compiler(spec);
}

export function supportedWorkflowCompilerHosts() {
  return [...COMPILERS.keys()].sort();
}
