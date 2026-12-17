#!/usr/bin/env node
// module-map.mjs — 模块地图与 import 依赖零漂移检查（R10-4 熵护栏）。
//
// 地图 = src/**/*.mjs + bin/**/*.mjs 的静态 import / export-from / 字面量动态 import 图。
// `--write` 只重写 docs/MODULE_MAP.md 的 module-map:begin/end 托管块（块外手写内容保留）；
// 默认 `--check` 重新生成并与托管块逐字节比对，任何 import 增删都会红——文档不允许与代码漂移。
// 只认相对路径依赖；node: 内置忽略；非 node: 的裸依赖与无法解析的相对引用按失败上报。
//
// 用法：
//   node tools/module-map.mjs --check [--json] [--root <dir>]
//   node tools/module-map.mjs --write [--root <dir>]
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseToolArgs } from '../src/cli/tool-args.mjs';

const KIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DOC_REL = 'docs/MODULE_MAP.md';
const BEGIN = '<!-- module-map:begin -->';
const END = '<!-- module-map:end -->';
const SCAN_DIRS = ['src', 'bin'];

const norm = (p) => String(p).replace(/\\/g, '/');
const normalizeEol = (s) => String(s).replace(/\r\n/g, '\n');

export function parseImports(text) {
  const specs = new Set();
  const patterns = [
    /import\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /export\s+(?:\*|\{[^}]*\})\s+from\s+['"]([^'"]+)['"]/g,
    /import\(\s*['"]([^'"]+)['"]\s*\)/g,
    /require\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const re of patterns) {
    for (const m of String(text).matchAll(re)) specs.add(m[1]);
  }
  return [...specs];
}

function walk(dir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(abs, out);
    else if (entry.isFile() && /\.(?:mjs|cjs)$/.test(entry.name)) out.push(abs);
  }
}

function resolveSpec(fromAbs, spec, root) {
  if (spec.startsWith('node:')) return { kind: 'builtin' };
  if (!spec.startsWith('.')) return { kind: 'bare' };
  const base = path.resolve(path.dirname(fromAbs), spec);
  const candidates = [base, `${base}.mjs`, `${base}.js`, `${base}.cjs`, path.join(base, 'index.mjs')];
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) {
        const rel = norm(path.relative(root, candidate));
        return { kind: rel.startsWith('src/') || rel.startsWith('bin/') ? 'internal' : 'outside', rel };
      }
    } catch { /* next */ }
  }
  return { kind: 'unresolved' };
}

export function buildGraph(root = KIT_ROOT) {
  const files = [];
  for (const dir of SCAN_DIRS) walk(path.join(root, dir), files);
  files.sort();
  const modules = [];
  const unresolved = [];
  const bare = [];
  const outside = [];
  let edges = 0;
  for (const abs of files) {
    const rel = norm(path.relative(root, abs));
    const imports = [];
    for (const spec of parseImports(fs.readFileSync(abs, 'utf8'))) {
      const resolved = resolveSpec(abs, spec, root);
      if (resolved.kind === 'internal') {
        imports.push(resolved.rel);
        edges += 1;
      } else if (resolved.kind === 'unresolved') {
        unresolved.push(`${rel} -> ${spec}`);
      } else if (resolved.kind === 'bare') {
        bare.push(`${rel} -> ${spec}`);
      } else if (resolved.kind === 'outside') {
        outside.push(`${rel} -> ${resolved.rel}`);
      }
    }
    modules.push({ rel, layer: layerOf(rel), imports: [...new Set(imports)].sort() });
  }
  const canonical = JSON.stringify(modules.map((m) => [m.rel, m.imports]));
  return {
    root,
    modules,
    edges,
    unresolved,
    bare,
    outside,
    sha256: crypto.createHash('sha256').update(canonical).digest('hex'),
  };
}

function layerOf(rel) {
  const parts = rel.split('/');
  if (parts[0] === 'bin') return 'bin';
  return parts.length > 2 ? parts[1] : '(src root)';
}

export function renderBlock(graph) {
  const layers = new Map();
  for (const m of graph.modules) layers.set(m.layer, (layers.get(m.layer) || 0) + 1);
  const lines = [
    `- modules: ${graph.modules.length} · internal edges: ${graph.edges} · external bare: ${graph.bare.length} · unresolved: ${graph.unresolved.length} · outside: ${graph.outside.length}`,
    `- graph sha256: ${graph.sha256.slice(0, 16)}`,
    '',
    '| 层 | 模块数 |',
    '|---|---|',
    ...[...layers.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([layer, count]) => `| ${layer} | ${count} |`),
    '',
    '| 模块 | 层 | 内部依赖 |',
    '|---|---|---|',
    ...graph.modules.map((m) => `| ${m.rel} | ${m.layer} | ${m.imports.length ? m.imports.join('<br>') : '—'} |`),
  ];
  return `${BEGIN}\n${lines.join('\n')}\n${END}`;
}

export function replaceBlock(text, block) {
  const start = text.indexOf(BEGIN);
  const end = text.indexOf(END);
  if (start < 0 || end < start) {
    throw new Error(`${DOC_REL} 缺少 ${BEGIN} / ${END} 托管块——先手工放好标记再 --write`);
  }
  return `${text.slice(0, start)}${block}${text.slice(end + END.length)}`;
}

function main(argv) {
  const opts = parseToolArgs(argv, {
    defaults: { root: null, json: false, write: false, check: false },
    booleans: ['json', 'write', 'check'],
    values: ['root'],
    unknown: 'ignore',
    positional: 'ignore',
    missingValue: 'ignore',
  });
  const root = opts.root ? path.resolve(opts.root) : KIT_ROOT;
  const json = opts.json;
  const write = opts.write;
  if (!write && !opts.check && !json) {
    console.error('用法：node tools/module-map.mjs --check [--json] | --write [--root <dir>]');
    return 2;
  }
  const graph = buildGraph(root);
  const block = renderBlock(graph);
  const docAbs = path.join(root, DOC_REL);
  let current = '';
  try {
    current = fs.readFileSync(docAbs, 'utf8');
  } catch {
    console.error(`缺少 ${DOC_REL}——先创建文档并放入托管块标记`);
    return 1;
  }
  const eol = current.includes('\r\n') ? '\r\n' : '\n';
  const currentLf = normalizeEol(current);
  const drift = !currentLf.includes(BEGIN) || !currentLf.includes(END);
  const expectedLf = drift ? null : replaceBlock(currentLf, block);
  const expected = expectedLf === null ? null : (eol === '\r\n' ? expectedLf.replace(/\n/g, '\r\n') : expectedLf);
  const matches = !drift && expectedLf === currentLf;
  const problems = [
    ...graph.unresolved.map((x) => `无法解析：${x}`),
    ...graph.outside.map((x) => `超出扫描面：${x}`),
    ...graph.bare.map((x) => `裸依赖：${x}`),
  ];
  const ok = !drift && matches && problems.length === 0;
  if (write) {
    if (drift) {
      console.error(`${DOC_REL} 缺少托管块标记，拒绝写入`);
      return 1;
    }
    const wrote = !matches;
    if (wrote) fs.writeFileSync(docAbs, expected);
    const okWrite = problems.length === 0;
    if (json) {
      console.log(JSON.stringify({
        ok: okWrite,
        wrote,
        drift: false,
        matches: true,
        modules: graph.modules.length,
        edges: graph.edges,
        layers: [...new Set(graph.modules.map((m) => m.layer))].sort(),
        sha256: graph.sha256,
        problems,
      }, null, 2));
    } else if (okWrite) {
      console.log(`[module-map] ${wrote ? '已写入' : '已是最新'} ${DOC_REL}（modules=${graph.modules.length} edges=${graph.edges} sha=${graph.sha256.slice(0, 16)}）`);
    }
    if (!okWrite) {
      console.error(`[module-map] 依赖面有问题：\n${problems.join('\n')}`);
      return 1;
    }
    return 0;
  }
  if (json) {
    console.log(JSON.stringify({
      ok,
      drift,
      matches,
      modules: graph.modules.length,
      edges: graph.edges,
      layers: [...new Set(graph.modules.map((m) => m.layer))].sort(),
      sha256: graph.sha256,
      problems,
    }, null, 2));
  } else {
    if (!matches && !drift) {
      console.error(`[module-map] ${DOC_REL} 与代码 import 图不一致——运行 node tools/module-map.mjs --write 更新`);
    }
    if (drift) console.error(`[module-map] ${DOC_REL} 缺少托管块标记`);
    for (const problem of problems) console.error(`[module-map] ${problem}`);
    if (ok) console.log(`[module-map] ok：${graph.modules.length} 个模块 / ${graph.edges} 条内部依赖 / sha=${graph.sha256.slice(0, 16)}`);
  }
  return ok ? 0 : 1;
}

const isMain = process.argv[1] && path.basename(process.argv[1]) === 'module-map.mjs';
if (isMain) process.exit(main(process.argv.slice(2)));
