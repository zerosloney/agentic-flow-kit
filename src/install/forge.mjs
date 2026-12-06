import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

// origin 远端 → 托管。认 GitHub / GitLab / Azure。认不出返回 null。
export function forgeFromRemote(url) {
  const u = String(url || '').trim().toLowerCase();
  if (!u) return null;
  if (/(^|[@/])github\.com([/:]|$)/.test(u)) return 'github';
  // 主机名含 gitlab：gitlab.com / *.gitlab.com / gitlab.*（自建 gitlab.example.com）；
  // 只认子域名形态，mygitlab.com 这类仅含子串的第三方域不误判。
  const host = (/^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^@/]+@)?([^/:]+)/.exec(u) || [])[1] || '';
  if (host === 'gitlab.com' || host.endsWith('.gitlab.com') || host.startsWith('gitlab.')) return 'gitlab';
  // Azure 托管主机名（dev.azure.com / *.visualstudio.com）优先；其后自托管 Azure DevOps Server
  // 兜底：主机名带 tfs 标签（tfs.corp.local / a.tfs.corp）或路径含 /tfs/、/_git/ 段。
  // github / gitlab 已在上面先判短路（github.com/x/y/tfs/z 仍归 github）；
  // mygitlab.com 这类仅含子串的第三方域不误判。
  if (host === 'dev.azure.com' || host.endsWith('.dev.azure.com') || host.endsWith('.visualstudio.com')) return 'azure';
  if (host.split('.').includes('tfs') || /\/(?:tfs|_git)\//.test(u)) return 'azure';
  return null;
}

export function originUrl(cwd) {
  const r = spawnSync('git', ['remote', 'get-url', 'origin'], { cwd, encoding: 'utf8' });
  if (r.status !== 0) return '';
  return r.stdout.trim();
}

export const FORGE_PROVIDERS = {
  github: {
    id: 'github',
    name: 'GitHub',
    cli: 'gh',
    envHook: 'PR_CREATE_GH',
    defaultTarget: 'main',
    buildPrArgs({ source, target, title, bodyFile }) {
      const args = ['pr', 'create'];
      if (source) args.push('--head', source);
      if (target) args.push('--base', target);
      if (title) args.push('--title', title);
      if (bodyFile) args.push('--body-file', bodyFile);
      return args;
    },
    parsePrResponse(stdout) {
      const match = /https?:\/\/\S+\/pull\/(\d+)/.exec(stdout || '');
      return {
        ok: !!match,
        url: match ? match[0] : null,
        number: match ? Number(match[1]) : null,
      };
    },
  },
  gitlab: {
    id: 'gitlab',
    name: 'GitLab',
    cli: 'glab',
    envHook: 'PR_CREATE_GLAB',
    defaultTarget: 'main',
    buildPrArgs({ source, target, title, bodyFile, dryRun = false }) {
      const args = ['mr', 'create'];
      if (source) args.push('--source-branch', source);
      if (target) args.push('--target-branch', target);
      if (title) args.push('--title', title);
      if (bodyFile) {
        if (dryRun) {
          args.push('--description', `"$(cat ${bodyFile})"`);
        } else {
          let description;
          try {
            description = fs.readFileSync(bodyFile, 'utf8');
          } catch {
            const err = new Error(`读不到 --body-file：${bodyFile}`);
            err.code = 'BODY_FILE_NOT_FOUND';
            throw err;
          }
          args.push('--description', description);
        }
      }
      return args;
    },
    parsePrResponse(stdout) {
      const match = /https?:\/\/\S+\/-\/merge_requests\/(\d+)/i.exec(stdout || '');
      return {
        ok: !!match,
        url: match ? match[0] : null,
        number: match ? Number(match[1]) : null,
      };
    },
  },
  azure: {
    id: 'azure',
    name: 'Azure DevOps / TFS',
    cli: 'tfs-pr',
    envHook: null,
    defaultTarget: 'develop',
    buildPrArgs({ rawArgs }) {
      const hasCreate = rawArgs[0] === 'create';
      return hasCreate ? rawArgs : ['create', ...rawArgs];
    },
    parsePrResponse(stdout) {
      const match = /https?:\/\/\S+\/pullrequest\/(\d+)/i.exec(stdout || '');
      return {
        ok: !!match,
        url: match ? match[0] : null,
        number: match ? Number(match[1]) : null,
      };
    },
  },
};

export function getForgeProvider(remoteOrName) {
  if (!remoteOrName) return null;
  const id = FORGE_PROVIDERS[remoteOrName] ? remoteOrName : forgeFromRemote(remoteOrName);
  return id ? FORGE_PROVIDERS[id] : null;
}
