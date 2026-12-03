import fs from 'node:fs';
import path from 'node:path';
import { loadSandboxConfig, DEFAULT_SANDBOX_CONFIG } from '../install/sandbox.mjs';
import {
  sanitizeExecEnv,
  DEFAULT_STRIP_ENV_PATTERNS as GUARDRAIL_STRIP_PATTERNS,
  DEFAULT_PASS_ENV_PATTERNS as GUARDRAIL_PASS_PATTERNS,
} from '../install/execution-guardrails.mjs';
import { MCP_PROJECT_REL, MCP_TEMPLATE } from '../install/mcp.mjs';

// 按执行器类型授予最小必要的模型认证环境变量，其余宿主凭据一律剥离。
export const EXECUTOR_EXTRA_PASS_ENV = Object.freeze({
  claude: Object.freeze(['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_*']),
  codex: Object.freeze(['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_*']),
  gemini: Object.freeze(['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_CLOUD_PROJECT', 'GEMINI_*']),
  'json-stdio': Object.freeze([]),
  script: Object.freeze([]),
});

const DEFAULT_SANDBOX_PASS_SET = new Set(
  (DEFAULT_SANDBOX_CONFIG.passEnv || []).map((p) => String(p).toLowerCase()),
);

/**
 * 解析目标工作区生效的 MCP 工具权限策略文件路径（环境变量 > 项目声明 > 内置模板）。
 */
export function resolveMcpToolPolicyPath(target, baseEnv = process.env) {
  if (
    baseEnv
    && typeof baseEnv.FLOW_KIT_MCP_TOOL_POLICY === 'string'
    && baseEnv.FLOW_KIT_MCP_TOOL_POLICY.trim()
  ) {
    return baseEnv.FLOW_KIT_MCP_TOOL_POLICY.trim();
  }
  const absTarget = path.resolve(target || process.cwd());
  const projectPolicy = path.join(absTarget, MCP_PROJECT_REL);
  if (fs.existsSync(projectPolicy)) {
    return projectPolicy;
  }
  if (fs.existsSync(MCP_TEMPLATE)) {
    return MCP_TEMPLATE;
  }
  return null;
}

/**
 * 构建经沙箱策略清洗、按执行器最小放行且自动绑定项目根与 MCP 策略的子进程环境变量。
 */
export function buildWorkflowChildEnv({
  target = process.cwd(),
  baseEnv = process.env,
  extraEnv = {},
  executorKind = 'script',
  sandboxConfig = null,
} = {}) {
  const targetAbs = path.resolve(target || process.cwd());
  const loaded = sandboxConfig
    ? { exists: true, config: sandboxConfig }
    : loadSandboxConfig(targetAbs);
  const cfg = loaded?.config || DEFAULT_SANDBOX_CONFIG;

  const cfgStrip = Array.isArray(cfg.stripEnv) ? cfg.stripEnv : [];
  const cfgPass = Array.isArray(cfg.passEnv) ? cfg.passEnv : [];

  const stripEnv = [...new Set([...GUARDRAIL_STRIP_PATTERNS, ...cfgStrip])];
  const passEnv = [...new Set([...GUARDRAIL_PASS_PATTERNS, ...cfgPass])];

  const customPass = loaded?.exists
    ? cfgPass.filter((p) => !DEFAULT_SANDBOX_PASS_SET.has(String(p).toLowerCase()))
    : [];
  const executorPass = EXECUTOR_EXTRA_PASS_ENV[executorKind] || [];
  const extraPass = [...new Set([...customPass, ...executorPass])];

  const env = sanitizeExecEnv(baseEnv || {}, {
    stripEnv,
    passEnv,
    extraPass,
  });

  // 项目根必须始终指向本次执行目标：父进程残留的 FLOW_KIT_PROJECT_ROOT 可能指向
  // 另一个工作区，先无条件覆盖；随后 extraEnv 仍可做显式调用方覆盖。
  env.FLOW_KIT_PROJECT_ROOT = targetAbs;

  const policyPath = resolveMcpToolPolicyPath(targetAbs, baseEnv);
  if (policyPath) {
    env.FLOW_KIT_MCP_TOOL_POLICY = policyPath;
  }

  for (const [key, value] of Object.entries(extraEnv || {})) {
    if (value !== undefined && value !== null) {
      env[key] = String(value);
    }
  }

  return env;
}
