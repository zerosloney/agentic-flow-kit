import { flag } from '../cli/args.mjs';
import { resolveTarget } from '../install/target.mjs';
import {
  evaluateMcpCall,
  recordMcpAudit,
  queryMcpAudit,
  readGatewayPolicy,
} from '../install/mcp-gateway.mjs';
import { serveWorkflowMcpStdio } from '../workflow/mcp-server.mjs';
import { serveGuardMcpStdio } from '../governance/guard-mcp.mjs';
import roleRegistry from '../kernel/role-registry.cjs';

const { resolveCanonicalRole } = roleRegistry;

function fail(detail, code = 'MCP_ERROR') {
  const err = new Error(detail);
  err.code = code;
  throw err;
}

function getMcpHelp(sub, lang) {
  const isEn = lang === 'en';
  if (sub === 'audit') {
    return isEn
      ? `Usage: flow-kit mcp audit [options]

Query MCP tool invocation audit logs.

Options:
  --days <n>         Look back days (default: 7)
  --role <role>      Filter by agent role (e.g. planner, coder, reviewer)
  --server <server>  Filter by MCP server name (e.g. flow-kit-wiki)
  --tool <tool>      Filter by tool name (e.g. wiki_search)
  --decision <d>     Filter by decision (ALLOWED, DENIED_ROLE, DENIED_PARAM, etc.)
  --limit <n>        Maximum entries to return (default: 50)
  --summary          Show summary only
  --json             Output in JSON format
  --target <dir>     Target project directory (default: cwd)
  -h, --help         Show this help message`
      : `用法: flow-kit mcp audit [选项]

查询 MCP 工具调用审计日志。

选项:
  --days <n>         查询过去天数（默认：7）
  --role <role>      按智能体角色过滤（如 planner, coder, reviewer）
  --server <server>  按 MCP 服务器名过滤（如 flow-kit-wiki）
  --tool <tool>      按工具名过滤（如 wiki_search）
  --decision <d>     按拦截或放行决策过滤（ALLOWED, DENIED_ROLE, DENIED_PARAM 等）
  --limit <n>        最多返回条数（默认：50）
  --summary          仅显示摘要统计
  --json             以 JSON 格式输出
  --target <dir>     目标项目目录（默认：当前目录）
  -h, --help         显示帮助信息`;
  }

  if (sub === 'check-call') {
    return isEn
      ? `Usage: flow-kit mcp check-call <tool> [options]

Pre-flight check MCP tool permissions against security gateway policy.

Options:
  --role <role>      Caller agent role (default: coder)
  --server <server>  MCP server name (default: unknown)
  --args '<json>'    Tool call arguments as JSON string
  --tokens <n>       Estimated token consumption
  --record           Record this check into audit log
  --json             Output in JSON format
  --target <dir>     Target project directory (default: cwd)
  -h, --help         Show this help message`
      : `用法: flow-kit mcp check-call <工具名> [选项]

根据安全网关策略对 MCP 工具调用进行权限预检。

选项:
  --role <role>      调用方角色（默认：coder）
  --server <server>  MCP 服务器名（默认：unknown）
  --args '<json>'    JSON 格式工具参数字符串
  --tokens <n>       预估 Token 消耗数
  --record           将预检结果记录至审计日志
  --json             以 JSON 格式输出
  --target <dir>     目标项目目录（默认：当前目录）
  -h, --help         显示帮助信息`;
  }

  if (sub === 'policy') {
    return isEn
      ? `Usage: flow-kit mcp policy [options]

Inspect effective MCP security gateway policy.

Options:
  --role <role>      Inspect policy for a specific role (planner, reviewer, coder, admin)
  --json             Output in JSON format
  --target <dir>     Target project directory (default: cwd)
  -h, --help         Show this help message`
      : `用法: flow-kit mcp policy [选项]

查看当前生效的 MCP 工具安全网关策略。

选项:
  --role <role>      查看指定角色的策略（planner, reviewer, coder, admin）
  --json             以 JSON 格式输出
  --target <dir>     目标项目目录（默认：当前目录）
  -h, --help         显示帮助信息`;
  }

  if (sub === 'stats') {
    return isEn
      ? `Usage: flow-kit mcp stats [options]

Show MCP tool usage statistics.

Options:
  --days <n>         Look back days (default: 30)
  --json             Output in JSON format
  --target <dir>     Target project directory (default: cwd)
  -h, --help         Show this help message`
      : `用法: flow-kit mcp stats [选项]

查看 MCP 工具调用与拦截统计。

选项:
  --days <n>         统计过去天数（默认：30）
  --json             以 JSON 格式输出
  --target <dir>     目标项目目录（默认：当前目录）
  -h, --help         显示帮助信息`;
  }

  if (sub === 'serve') {
    return isEn
      ? `Usage: flow-kit mcp serve [options]

Start built-in zero-dependency read-only workflow MCP stdio server.

Options:
  --role <role>      Bind caller agent role (default: active role or reviewer)
  --record           Record tool calls into MCP audit log (default: disabled / zero-write)
  --target <dir>     Target project directory (default: cwd)
  -h, --help         Show this help message`
      : `用法: flow-kit mcp serve [选项]

启动内置零依赖只读工作流 MCP stdio 服务端。

选项:
  --role <role>      绑定调用方角色（默认：当前激活角色或 reviewer）
  --record           将工具调用记录到 MCP 审计日志（默认关闭/零写盘）
  --target <dir>     目标项目目录（默认：当前目录）
  -h, --help         显示帮助信息`;
  }

  if (sub === 'guard') {
    return isEn
      ? `Usage: flow-kit mcp guard [options]

Start the zero-dependency guard MCP stdio server. Write / shell / commit go through MCP policy + the existing pre-write-check / pre-shell-check hooks; failures are closed.

Tools: guard_write, guard_patch, guard_delete, guard_shell, guard_commit, guard_status

Options:
  --role <role>      Bind caller agent role (default: reviewer; read-only)
  --print-config     Print an MCP client config for this guard server and exit
  --target <dir>     Target project directory (default: cwd)
  -h, --help         Show this help message`
      : `用法: flow-kit mcp guard [选项]

启动零依赖 guard MCP stdio 服务端。写文件 / 执行命令 / 提交统一经 MCP 策略与既有 pre-write-check / pre-shell-check 判定；任何异常按拒绝处理。

工具：guard_write、guard_patch、guard_delete、guard_shell、guard_commit、guard_status

选项:
  --role <role>      绑定调用方角色（默认：reviewer，只读）
  --print-config     打印该 guard 服务端的 MCP 客户端配置并退出
  --target <dir>     目标项目目录（默认：当前目录）
  -h, --help         显示帮助信息`;
  }

  return isEn
    ? `Usage: flow-kit mcp <subcommand> [options]

Model Context Protocol (MCP) security gateway and tool audit CLI.

Subcommands:
  audit       Query MCP tool invocation audit logs
  check-call  Pre-flight check MCP tool permissions against security gateway policy
  policy      Inspect effective MCP security gateway policy
  stats       Show MCP tool usage statistics
  serve       Start built-in read-only workflow MCP stdio server
  guard       Start mediated guard MCP stdio server (write / shell / commit)

Options:
  --target <dir>     Target project directory (default: cwd)
  --json             Output in JSON format
  -h, --help         Show this help message

Run 'flow-kit mcp <subcommand> --help' for details on a specific subcommand.`
    : `用法: flow-kit mcp <子命令> [选项]

Model Context Protocol (MCP) 工具安全网关与审计命令行。

子命令:
  audit       查询 MCP 工具调用审计日志
  check-call  根据安全网关策略对 MCP 工具调用进行权限预检
  policy      查看当前生效的 MCP 工具安全网关策略
  stats       查看 MCP 工具调用与拦截统计
  serve       启动内置只读工作流 MCP stdio 服务端
  guard       启动带外强制 MCP stdio 服务端（写 / 命令 / 提交）

选项:
  --target <dir>     目标项目目录（默认：当前目录）
  --json             以 JSON 格式输出
  -h, --help         显示帮助信息

运行 'flow-kit mcp <子命令> --help' 查看指定子命令的详细帮助。`;
}

export async function mcpCommand({ args, t, lang = 'zh-CN' }) {
  const isEn = lang === 'en' || flag(args, 'en') || args.lang === 'en';
  const effectiveLang = isEn ? 'en' : 'zh-CN';
  const hasHelpFlag = flag(args, 'help') || flag(args, 'h') || args._.includes('-h') || args._.includes('--help');
  const rawSub = args._.slice(1).find((a) => !a.startsWith('-')) || null;

  if (args._[1] === 'help' || args._[1] === '-h' || args._[1] === '--help') {
    const targetSub = args._[2] && !args._[2].startsWith('-') ? args._[2] : null;
    console.log(getMcpHelp(targetSub, effectiveLang));
    return 0;
  }

  if (hasHelpFlag) {
    console.log(getMcpHelp(rawSub, effectiveLang));
    return 0;
  }

  const subcommand = rawSub || 'audit';
  const target = resolveTarget(args);

  switch (subcommand) {
    case 'audit': {
      const days = args.days ? Number(args.days) : 7;
      const role = args.role || null;
      const server = args.server || null;
      const tool = args.tool || null;
      const decision = args.decision || null;
      const limit = args.limit ? Number(args.limit) : 50;
      const isJson = flag(args, 'json');
      const isSummary = flag(args, 'summary');

      const res = queryMcpAudit(target, { days, role, server, tool, decision, limit });

      if (isJson) {
        console.log(JSON.stringify(isSummary ? res.summary : res, null, 2));
        return 0;
      }

      if (res.summary.totalCalls === 0) {
        console.log(t('mcp.auditNone', { days }));
        return 0;
      }

      console.log(t('mcp.auditTitle', { days }));
      console.log(t('mcp.auditSummary', {
        total: res.summary.totalCalls,
        allowed: res.summary.allowedCalls,
        denied: res.summary.deniedCalls,
        tokens: res.summary.totalTokens,
      }));

      if (!isSummary && res.entries.length > 0) {
        console.log('');
        for (const entry of res.entries) {
          const time = entry.timestamp.slice(0, 19).replace('T', ' ');
          const status = entry.decision === 'ALLOWED' ? '✅ ALLOWED' : `❌ ${entry.decision}`;
          const dur = entry.durationMs ? ` (${entry.durationMs}ms)` : '';
          console.log(`[${time}] ${status} ${entry.role} -> ${entry.tool} [${entry.level}]${dur}`);
          if (entry.reason) {
            console.log(`  └─ Reason: ${entry.reason}`);
          }
        }
      }

      return 0;
    }

    case 'check-call': {
      const tool = args._[2];
      if (!tool) {
        fail(t('error.mcpCheckUsage'), 'BAD_ARGS');
      }

      const role = args.role || 'coder';
      const server = args.server || 'unknown';
      let parsedArgs = {};
      if (args.args) {
        try {
          parsedArgs = JSON.parse(args.args);
        } catch (e) {
          fail(t('error.mcpArgsInvalid', { detail: e.message }), 'BAD_ARGS');
        }
      }
      const tokens = args.tokens ? Number(args.tokens) : 0;

      const evalRes = evaluateMcpCall({
        target,
        role,
        server,
        tool,
        args: parsedArgs,
        tokens,
      });

      if (flag(args, 'record')) {
        recordMcpAudit(target, {
          role,
          server,
          tool,
          level: evalRes.level,
          args: parsedArgs,
          decision: evalRes.decision,
          reason: evalRes.reason,
          tokens,
        });
      }

      if (flag(args, 'json')) {
        console.log(JSON.stringify(evalRes, null, 2));
        return evalRes.allowed ? 0 : 1;
      }

      if (evalRes.allowed) {
        console.log(t('mcp.checkAllowed', { tool, role, level: evalRes.level }));
        return 0;
      }

      console.log(t('mcp.checkDenied', {
        tool,
        role,
        decision: evalRes.decision,
        reason: evalRes.reason,
      }));
      return 1;
    }

    case 'policy': {
      const policy = readGatewayPolicy(target);
      const role = args.role || null;
      const isJson = flag(args, 'json');

      if (role) {
        const canonicalRole = resolveCanonicalRole(role);
        const roleConfig = policy.roles?.[role] || (canonicalRole ? policy.roles?.[canonicalRole] : undefined);
        if (!roleConfig) {
          fail(t('error.mcpUnknownRole', { role }), 'BAD_ARGS');
        }
        if (isJson) {
          console.log(JSON.stringify({ role, ...roleConfig }, null, 2));
          return 0;
        }
        console.log(t('mcp.policyRoleTitle', { role }));
        console.log(`  Allowed: ${roleConfig.allow.join(', ') || '(none)'}`);
        console.log(`  Denied:  ${roleConfig.deny.join(', ') || '(none)'}`);
        return 0;
      }

      if (isJson) {
        console.log(JSON.stringify(policy, null, 2));
        return 0;
      }

      console.log(t('mcp.policyTitle'));
      console.log('\nRoles:');
      for (const [r, cfg] of Object.entries(policy.roles || {})) {
        console.log(`  - ${r}:`);
        console.log(`      allow: ${cfg.allow.join(', ') || '(none)'}`);
        console.log(`      deny:  ${cfg.deny.join(', ') || '(none)'}`);
      }
      console.log('\nSecurity Levels:');
      for (const [lvl, tools] of Object.entries(policy.levels || {})) {
        console.log(`  - ${lvl}: ${tools.join(', ')}`);
      }
      if (policy.parameterRules?.length) {
        console.log(`\nParameter Rules: ${policy.parameterRules.length} rule(s) configured`);
      }
      if (policy.rateLimits) {
        console.log('\nRate Limits:');
        for (const [k, v] of Object.entries(policy.rateLimits)) {
          console.log(`  - ${k}: ${v}`);
        }
      }
      return 0;
    }

    case 'stats': {
      const days = args.days ? Number(args.days) : 30;
      const res = queryMcpAudit(target, { days });

      if (flag(args, 'json')) {
        console.log(JSON.stringify(res.summary, null, 2));
        return 0;
      }

      console.log(t('mcp.statsTitle', { days }));
      console.log(t('mcp.auditSummary', {
        total: res.summary.totalCalls,
        allowed: res.summary.allowedCalls,
        denied: res.summary.deniedCalls,
        tokens: res.summary.totalTokens,
      }));

      if (Object.keys(res.summary.byRole).length > 0) {
        console.log('\nBy Role:');
        for (const [r, s] of Object.entries(res.summary.byRole)) {
          console.log(`  - ${r}: total ${s.total}, allowed ${s.allowed}, denied ${s.denied}`);
        }
      }

      if (Object.keys(res.summary.byTool).length > 0) {
        console.log('\nBy Tool:');
        for (const [tl, s] of Object.entries(res.summary.byTool)) {
          console.log(`  - ${tl}: total ${s.total}, allowed ${s.allowed}, denied ${s.denied}`);
        }
      }

      return 0;
    }

    case 'serve': {
      return serveWorkflowMcpStdio({
        target,
        role: args.role || null,
        record: flag(args, 'record'),
      });
    }

    case 'guard': {
      const role = args.role || 'reviewer';
      if (flag(args, 'print-config')) {
        const config = {
          mcpServers: {
            'flow-kit-guard': {
              command: 'flow-kit',
              args: ['mcp', 'guard', '--role', role, '--target', target],
            },
          },
        };
        console.log(JSON.stringify(config, null, 2));
        return 0;
      }
      return serveGuardMcpStdio({
        target,
        role,
      });
    }

    default:
      fail(t('error.mcpUsage'), 'BAD_ARGS');
  }
}
