import { requireManifest } from '../install/manifest.mjs';
import { makeT } from '../i18n.mjs';
import { flag } from '../cli/args.mjs';
import { resolveTarget } from '../install/target.mjs';
import { runInstall, resolveHosts } from './install.mjs';

export function addHostCommand({ args, t, lang }) {
  const target = resolveTarget(args);
  const manifest = requireManifest(target, t);
  // 档位与能力包是安装级事实；add-host 只规划宿主面，接受它们会写出与磁盘不一致的 manifest。
  const packArgs = Array.isArray(args.packs) ? args.packs : [];
  if (args.tier || packArgs.length || flag(args, 'hardened')
    || flag(args, 'guard-mcp') || flag(args, 'no-guard-mcp')
    || flag(args, 'guard-strict') || flag(args, 'no-guard-strict')
    || args['guard-role']) {
    const err = new Error(t('error.addHostGlobalConfig'));
    err.code = 'ADD_HOST_GLOBAL_CONFIG';
    throw err;
  }
  // add-host 支持 `add-host claude` 位置参数，也兼容 `--agent claude`。
  const positional = args._.slice(1);
  const hostArgs = { ...args, agents: args.agents.length ? args.agents : positional };
  const newHosts = resolveHosts(hostArgs, t);
  const currentLang = args.lang || manifest.language || lang;
  const tt = makeT(currentLang);
  return runInstall({
    args: { ...hostArgs, target },
    t: tt,
    lang: currentLang,
    hosts: newHosts,
    planHosts: newHosts,
    categories: ['host'],
    commandLabel: 'add-host',
    stackOverride: manifest.stack,
  });
}
