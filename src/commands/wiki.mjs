import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { flag } from '../cli/args.mjs';
import { resolveTarget } from '../install/target.mjs';
import { RUNTIME_SCRIPTS } from '../install/runtime-paths.mjs';

const SEARCH_ROOTS = ['wiki', '.agents'];
const SKIP_DIRS = new Set(['.git', 'node_modules', '.agents/cache', '.agents/tmp', '.agents/tools', '.agents/.kit']);
const TEXT_EXT = new Set(['.md', '.txt', '.json', '.jsonl', '.mjs', '.cjs', '.js', '.ts', '.yml', '.yaml']);
const MAX_FILE_BYTES = 512 * 1024;
const MAX_LIMIT = 50;

function shouldSkipDir(rel) {
  const parts = rel.split('/');
  return SKIP_DIRS.has(parts.slice(0, 2).join('/')) || SKIP_DIRS.has(parts[0]) || rel.endsWith('/node_modules');
}

function walkDir(root, rel, out) {
  const abs = path.join(root, rel);
  let entries;
  try {
    entries = fs.readdirSync(abs, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (!shouldSkipDir(childRel)) walkDir(root, childRel, out);
      continue;
    }
    if (!entry.isFile() || !TEXT_EXT.has(path.extname(entry.name).toLowerCase())) continue;
    try {
      if (fs.statSync(path.join(root, childRel)).size > MAX_FILE_BYTES) continue;
    } catch {
      continue;
    }
    out.push(childRel);
  }
}

export function searchWiki({ target, query, limit = 10 }) {
  const needle = String(query || '').toLowerCase();
  if (!needle) return { ok: true, query: '', count: 0, hits: [] };
  const files = [];
  for (const r of SEARCH_ROOTS) walkDir(target, r, files);
  const hits = [];
  for (const rel of files) {
    let text;
    try {
      text = fs.readFileSync(path.join(target, rel), 'utf8');
    } catch {
      continue;
    }
    const lines = text.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      if (hits.length >= limit) break;
      const line = lines[index];
      if (line.toLowerCase().includes(needle)) {
        hits.push({ path: rel.replace(/\\/g, '/'), line: index + 1, text: line.trim() });
      }
    }
    if (hits.length >= limit) break;
  }
  return { ok: true, query, count: hits.length, hits };
}

export function getWikiHelp(subcommand, lang = 'zh-CN') {
  const isEn = lang === 'en';
  const sub = String(subcommand || '').toLowerCase();

  if (sub === 'check' || sub === 'verify') {
    return isEn
      ? `Usage: flow-kit wiki check [--target <dir>] [--strict] [--json]

Verify 3-way consistency between disk files, wiki/INDEX.md tables, and visual board DATA.

Options:
  --target <dir>  Target project root (default: current directory)
  --strict        Fail if untracked files are referenced or warnings exist
  --json          Output verification results as structured JSON
  -h, --help      Show help for check subcommand`
      : `用法：flow-kit wiki check [--target <dir>] [--strict] [--json]

校验磁盘文档、wiki/INDEX.md 索引表与可视化看板 DATA 块的三方一致性及断链防线。

选项：
  --target <dir>  目标项目根目录（缺省为当前目录）
  --strict        严格模式：存在未入库已登记文件或告警时判红返回非零
  --json          以结构化 JSON 格式输出校验结果
  -h, --help      显示 check 子命令帮助`;
  }

  if (sub === 'build' || sub === 'gen') {
    return isEn
      ? `Usage: flow-kit wiki build [--target <dir>] [--dry-run] [--json]

Generate or refresh wiki/INDEX.md summary counts and visual board DATA block.

Options:
  --target <dir>  Target project root (default: current directory)
  --dry-run       Preview diff without writing files to disk
  --json          Output build summary as JSON
  -h, --help      Show help for build subcommand`
      : `用法：flow-kit wiki build [--target <dir>] [--dry-run] [--json]

自动重生成 wiki/INDEX.md 速览计数/映射表与知识看板 DATA 数据块。

选项：
  --target <dir>  目标项目根目录（缺省为当前目录）
  --dry-run       仅预览改动摘要与差异，不写盘
  --json          以 JSON 格式输出生成摘要
  -h, --help      显示 build 子命令帮助`;
  }

  if (sub === 'search') {
    return isEn
      ? `Usage: flow-kit wiki search <query> [--target <dir>] [--limit <n>] [--json]

Search knowledge documents in wiki/ and .agents/ for a substring.

Options:
  --target <dir>  Target project root (default: current directory)
  --limit <n>     Maximum hits to return (default: 10, max: 50)
  --json          Output hits as JSON
  -h, --help      Show help for search subcommand`
      : `用法：flow-kit wiki search <关键词> [--target <dir>] [--limit <n>] [--json]

在 wiki/ 与 .agents/ 中按关键词全文检索知识文档与规范。

选项：
  --target <dir>  目标项目根目录（缺省为当前目录）
  --limit <n>     最多返回的匹配条数（缺省 10，上限 50）
  --json          以 JSON 格式输出匹配项
  -h, --help      显示 search 子命令帮助`;
  }

  return isEn
    ? `Usage:
  flow-kit wiki <check|build|search> [options]

Subcommands:
  check   Verify 3-way consistency between disk, INDEX.md, and board DATA (default)
  build   Generate or update wiki/INDEX.md and visual overview board
  search  Search knowledge topics and documentation in wiki/ and .agents/
  help    Show this help message or help for a specific subcommand

Options:
  --target <dir>     Target project root (default: current directory)
  --json             Output result as JSON
  --strict           Strict mode: fail on warnings or uncommitted files
  --dry-run          Preview generation diff without writing to disk (for build)
  --limit <n>        Maximum search hits to return (default: 10, max: 50)
  --lang zh-CN|en    Language for help output
  --help, -h         Show help

Examples:
  flow-kit wiki check
  flow-kit wiki build --dry-run
  flow-kit wiki search "architecture" --limit 5
  flow-kit wiki help check`
    : `用法：
  flow-kit wiki <check|build|search> [选项]

子命令：
  check   校验磁盘、INDEX.md 与知识看板三方一致性及断链防线（缺省）
  build   生成或更新 wiki/INDEX.md 索引与知识沉淀总览看板
  search  在 wiki/ 与 .agents/ 中快速检索知识主题与文档
  help    显示帮助信息或指定子命令的帮助

选项：
  --target <dir>     目标项目根目录（缺省为当前目录）
  --json             以 JSON 格式输出结果
  --strict           严格模式：遇告警或未提交项返回非零退出码
  --dry-run          仅预览生成差异，不写盘（用于 build）
  --limit <n>        最多返回的搜索匹配条数（缺省 10，上限 50）
  --lang zh-CN|en    帮助信息输出语言
  --help, -h         显示帮助信息

示例：
  flow-kit wiki check
  flow-kit wiki build --dry-run
  flow-kit wiki search "架构设计" --limit 5
  flow-kit wiki help check`;
}

function runScript({ scriptFile, target, args = [], isJson = false }) {
  const result = spawnSync(process.execPath, [scriptFile, ...args], {
    cwd: target,
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      FLOW_KIT_PROJECT_ROOT: target,
      FLOW_KIT_RUNTIME_SCRIPTS: RUNTIME_SCRIPTS,
    },
  });
  if (result.error) {
    const err = new Error(`wiki script execution failed: ${result.error.message}`);
    err.code = 'IO';
    throw err;
  }
  return result;
}

export function wikiCommand({ args, t, lang = 'zh-CN' }) {
  const isEn = lang === 'en' || flag(args, 'en') || args.lang === 'en';
  const effectiveLang = isEn ? 'en' : 'zh-CN';
  const hasHelpFlag = flag(args, 'help') || flag(args, 'h') || args._.includes('-h') || args._.includes('--help');
  const rawSub = args._.slice(1).find((a) => !a.startsWith('-')) || null;

  if (args._[1] === 'help' || args._[1] === '-h' || args._[1] === '--help') {
    const targetSub = args._[2] && !args._[2].startsWith('-') ? args._[2] : null;
    console.log(getWikiHelp(targetSub, effectiveLang));
    return 0;
  }

  if (hasHelpFlag) {
    console.log(getWikiHelp(rawSub, effectiveLang));
    return 0;
  }

  const subcommand = (rawSub || 'check').toLowerCase();
  const target = resolveTarget(args);
  const isJson = flag(args, 'json');
  const wikiDir = path.join(target, 'wiki');

  switch (subcommand) {
    case 'check':
    case 'verify': {
      if (!fs.existsSync(wikiDir)) {
        if (isJson) {
          console.log(JSON.stringify({ ok: true, skipped: true, reason: 'no wiki directory' }, null, 2));
        } else {
          console.log(t('wiki.checkSkipped'));
        }
        return 0;
      }
      const script = path.join(RUNTIME_SCRIPTS, 'verify-wiki-consistency.mjs');
      if (!fs.existsSync(script)) {
        const err = new Error(`wiki script not found: ${script}`);
        err.code = 'UNKNOWN_SCRIPT';
        throw err;
      }
      const res = runScript({ scriptFile: script, target, isJson });
      // 文本/JSON 两分支共用：strict 判红与告警注记的解析口径逐字一致（对照 verify 脚本输出约定）
      const isStrict = flag(args, 'strict');
      const lines = (res.stdout + '\n' + res.stderr).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const problems = lines.filter((l) => l.startsWith('- ') || l.startsWith('❌')).map((l) => l.replace(/^(-\s*|❌\s*)/, ''));
      const notes = lines.filter((l) => l.startsWith('ℹ️') || l.startsWith('⚠️')).map((l) => l.replace(/^(ℹ️|⚠️)\s*/, ''));
      const hasWarning = notes.some((n) => n.includes('⚠️') || n.includes('未入库'));
      if (isJson) {
        const ok = res.status === 0 && (!isStrict || !hasWarning);
        console.log(JSON.stringify({
          ok,
          exitCode: res.status,
          strict: isStrict,
          problems,
          notes,
          summary: lines.find((l) => l.startsWith('✅')) || null,
        }, null, 2));
        return ok ? 0 : 1;
      }
      if (res.stdout) process.stdout.write(res.stdout);
      if (res.stderr) process.stderr.write(res.stderr);
      if (res.status !== 0) return res.status ?? 1;
      if (isStrict && hasWarning) return 1;
      console.log(t('wiki.checkOk'));
      return 0;
    }

    case 'build':
    case 'gen': {
      if (!fs.existsSync(wikiDir)) {
        const err = new Error(`wiki directory not found: ${wikiDir}`);
        err.code = 'TARGET_MISSING';
        throw err;
      }
      const script = path.join(RUNTIME_SCRIPTS, 'gen-wiki-board.mjs');
      if (!fs.existsSync(script)) {
        const err = new Error(`wiki script not found: ${script}`);
        err.code = 'UNKNOWN_SCRIPT';
        throw err;
      }
      const dryRun = flag(args, 'dry-run');
      const passArgs = dryRun ? ['--dry-run'] : [];
      const res = runScript({ scriptFile: script, target, args: passArgs, isJson });
      if (isJson) {
        console.log(JSON.stringify({
          ok: res.status === 0,
          exitCode: res.status,
          dryRun,
          output: (res.stdout + (res.stderr ? '\n' + res.stderr : '')).trim(),
        }, null, 2));
        return res.status === 0 ? 0 : 1;
      }
      if (res.stdout) process.stdout.write(res.stdout);
      if (res.stderr) process.stderr.write(res.stderr);
      return res.status ?? 1;
    }

    case 'search': {
      const positional = args._.slice(1).filter((a) => !a.startsWith('-'));
      const query = positional[1] || args.query || args.q || null;
      if (!query) {
        const err = new Error(t('error.wikiMissingQuery'));
        err.code = 'MISSING_ARG';
        throw err;
      }
      const limitRaw = args.limit ? Number(args.limit) : 10;
      const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, MAX_LIMIT) : 10;
      const result = searchWiki({ target, query, limit });
      if (isJson) {
        console.log(JSON.stringify(result, null, 2));
        return 0;
      }
      if (result.count === 0) {
        console.log(t('wiki.noHits', { query }));
        return 0;
      }
      console.log(t('wiki.searchTitle', { query, count: result.count }));
      for (const hit of result.hits) {
        console.log(`  ${hit.path}:${hit.line}: ${hit.text}`);
      }
      return 0;
    }

    default: {
      const err = new Error(t('error.wikiUsage', { subcommand }));
      err.code = 'BAD_ARGS';
      throw err;
    }
  }
}
