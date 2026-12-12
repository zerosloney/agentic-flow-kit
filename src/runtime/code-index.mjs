// Code Index — 轻量代码语义索引（零依赖，不做向量/完整 AST）。
//
// 目标：给 runtime 上下文提供可解释的“符号 + 导入 + 反向引用”视图，而不是把整仓源码塞进 prompt。
// 索引按文件 mtime/size 增量复用，缓存落 .agents/cache/code-index.json（运行态、gitignore）。
import fs from 'node:fs';
import path from 'node:path';

export const CODE_INDEX_REL = path.join('.agents', 'cache', 'code-index.json');
export const CODE_INDEX_VERSION = 1;

const SKIP_DIRS = new Set([
  '.git', '.agents', 'node_modules', 'dist', 'build', 'out', 'target', 'coverage',
  '.next', '.nuxt', 'vendor', '__pycache__', '.venv', 'venv', '.idea', '.vscode',
]);

const SOURCE_EXT = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx',
  '.py', '.go', '.rs', '.java', '.kt', '.cs',
  '.c', '.cc', '.cpp', '.h', '.hpp', '.rb', '.php', '.swift', '.scala',
]);

const MAX_FILE_BYTES = 256 * 1024;

function extOf(rel) {
  return path.extname(rel).toLowerCase();
}

function walk(root, rel, out, maxFiles) {
  if (out.length >= maxFiles) return;
  let entries;
  try {
    entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (out.length >= maxFiles) return;
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(root, childRel, out, maxFiles);
    } else if (entry.isFile() && SOURCE_EXT.has(extOf(childRel))) {
      out.push(childRel);
    }
  }
}

function parseFile(rel, text) {
  const lines = String(text || '').split(/\r?\n/);
  const symbols = [];
  const imports = [];
  const ext = extOf(rel);
  const addSymbol = (name, kind, index) => {
    if (!name || symbols.some((s) => s.name === name && s.kind === kind)) return;
    symbols.push({ name, kind, line: index + 1 });
  };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (ext === '.py') {
      let m = line.match(/^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/);
      if (m) addSymbol(m[1], 'function', i);
      m = line.match(/^\s*class\s+([A-Za-z_]\w*)/);
      if (m) addSymbol(m[1], 'class', i);
      m = line.match(/^\s*from\s+([\w.]+)\s+import\s+/);
      if (m) imports.push(m[1]);
      m = line.match(/^\s*import\s+([\w.]+)/);
      if (m) imports.push(m[1]);
      continue;
    }
    if (ext === '.go') {
      let m = line.match(/^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/);
      if (m) addSymbol(m[1], 'function', i);
      m = line.match(/^\s*type\s+([A-Za-z_]\w*)\s+(struct|interface|func|map|\[)/);
      if (m) addSymbol(m[1], m[2] === 'struct' ? 'struct' : 'type', i);
      m = line.match(/^\s*"([^"]+)"\s*$/);
      if (m) imports.push(m[1]);
      continue;
    }
    if (ext === '.rs') {
      let m = line.match(/^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/);
      if (m) addSymbol(m[1], 'function', i);
      m = line.match(/^\s*(?:pub\s+)?(struct|enum|trait)\s+([A-Za-z_]\w*)/);
      if (m) addSymbol(m[2], m[1], i);
      m = line.match(/^\s*use\s+([^;]+);/);
      if (m) imports.push(m[1].trim());
      continue;
    }
    if (['.java', '.kt', '.cs', '.swift', '.scala'].includes(ext)) {
      let m = line.match(/^\s*(?:public|private|protected|internal|abstract|final|sealed|static|partial|\s)*\s*(class|interface|enum|record|struct)\s+([A-Za-z_]\w*)/);
      if (m) addSymbol(m[2], m[1], i);
      m = line.match(/^\s*(?:import|using)\s+([\w.]+)/);
      if (m) imports.push(m[1]);
      continue;
    }
    // JS / TS / C / C++ / PHP / Ruby 的通用声明
    let m = line.match(/^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/);
    if (m) addSymbol(m[1], 'function', i);
    m = line.match(/^\s*(?:export\s+)?(?:default\s+)?class\s+([A-Za-z_$][\w$]*)/);
    if (m) addSymbol(m[1], 'class', i);
    m = line.match(/^\s*(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/);
    if (m) addSymbol(m[1], 'interface', i);
    m = line.match(/^\s*(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*=/);
    if (m) addSymbol(m[1], 'type', i);
    m = line.match(/^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/);
    if (m) addSymbol(m[1], 'variable', i);
    m = line.match(/^\s*(?:export\s+)?(?:enum)\s+([A-Za-z_$][\w$]*)/);
    if (m) addSymbol(m[1], 'enum', i);
    const importRe = /(?:from\s+['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)|import\s+['"]([^'"]+)['"])/g;
    let im;
    while ((im = importRe.exec(line))) imports.push(im[1] || im[2] || im[3]);
  }
  return {
    symbols: symbols.slice(0, 120),
    imports: [...new Set(imports)].slice(0, 120),
  };
}

function readCache(target) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(target, CODE_INDEX_REL), 'utf8'));
    if (parsed?.version === CODE_INDEX_VERSION && parsed.files && typeof parsed.files === 'object') return parsed;
  } catch {
    /* 无缓存/坏缓存：全量重建 */
  }
  return null;
}

function writeCache(target, index) {
  try {
    const file = path.join(target, CODE_INDEX_REL);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(index)}\n`, 'utf8');
  } catch {
    /* 只读目录/并发写：索引仍可用于本次上下文 */
  }
}

export function buildCodeIndex(target, { maxFiles = 2000, maxFileBytes = MAX_FILE_BYTES } = {}) {
  const root = path.resolve(target);
  const previous = readCache(root);
  const files = {};
  const list = [];
  walk(root, '', list, maxFiles);
  for (const rel of list.sort()) {
    let stat;
    try {
      stat = fs.statSync(path.join(root, rel));
    } catch {
      continue;
    }
    if (stat.size > maxFileBytes) continue;
    const cached = previous?.files?.[rel];
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      files[rel] = cached;
      continue;
    }
    let text = '';
    try {
      text = fs.readFileSync(path.join(root, rel), 'utf8');
    } catch {
      continue;
    }
    files[rel] = {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      ...parseFile(rel, text),
    };
  }
  const index = {
    version: CODE_INDEX_VERSION,
    generatedAt: new Date().toISOString(),
    root,
    fileCount: Object.keys(files).length,
    files,
  };
  writeCache(root, index);
  return index;
}

function resolveImport(fromRel, spec, fileSet) {
  const raw = String(spec || '').trim();
  if (!raw || !raw.startsWith('.')) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), raw));
  const candidates = [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.mjs`, `${base}.py`, `${base}/index.ts`, `${base}/index.js`];
  for (const candidate of candidates) if (fileSet.has(candidate)) return candidate;
  return null;
}

export function queryCodeIndex(index, { goal = '', changedFiles = [], limit = 8 } = {}) {
  const files = index?.files || {};
  const fileSet = new Set(Object.keys(files));
  const tokens = [...new Set(String(goal || '').toLowerCase().split(/[^a-z0-9_$]+/).filter((t) => t.length >= 3))].slice(0, 24);
  const changed = new Set((changedFiles || []).map((f) => String(f).replace(/\\/g, '/')));
  const importers = new Map();
  for (const [rel, entry] of Object.entries(files)) {
    for (const spec of entry.imports || []) {
      const resolved = resolveImport(rel, spec, fileSet);
      if (!resolved) continue;
      if (!importers.has(resolved)) importers.set(resolved, new Set());
      importers.get(resolved).add(rel);
    }
  }
  const scored = [];
  for (const [rel, entry] of Object.entries(files)) {
    let score = 0;
    const reasons = [];
    const lowerPath = rel.toLowerCase();
    for (const token of tokens) {
      if (lowerPath.includes(token)) {
        score += 3;
        reasons.push(`path:${token}`);
      }
      for (const sym of entry.symbols || []) {
        const name = sym.name.toLowerCase();
        if (name === token) {
          score += 5;
          reasons.push(`symbol:${sym.name}`);
        } else if (name.startsWith(token)) {
          score += 3;
          reasons.push(`symbol~:${sym.name}`);
        } else if (name.includes(token)) {
          score += 1;
        }
      }
    }
    if (changed.has(rel)) {
      score += 4;
      reasons.push('changed');
    }
    for (const importer of importers.get(rel) || []) {
      if (changed.has(importer)) {
        score += 2;
        reasons.push(`imported-by:${importer}`);
      }
    }
    for (const spec of entry.imports || []) {
      const resolved = resolveImport(rel, spec, fileSet);
      if (resolved && changed.has(resolved)) {
        score += 2;
        reasons.push(`imports-changed:${resolved}`);
      }
    }
    if (score > 0) scored.push({ rel, entry, score, reasons: [...new Set(reasons)].slice(0, 6) });
  }
  scored.sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel));
  const top = scored.slice(0, limit).map(({ rel, entry, score, reasons }) => ({
    path: rel,
    score,
    reasons,
    symbols: (entry.symbols || []).slice(0, 12),
    imports: (entry.imports || []).slice(0, 12),
  }));

  // 命中符号的源码片段：只给 Top 文件，单条 ≤400 字符、总量 ≤2400 字符，按需读文件。
  const sourceCache = new Map();
  const readLines = (rel) => {
    if (sourceCache.has(rel)) return sourceCache.get(rel);
    let lines = [];
    try {
      lines = fs.readFileSync(path.join(index.root, rel), 'utf8').split(/\r?\n/);
    } catch {
      /* 文件已删除/不可读：无片段 */
    }
    sourceCache.set(rel, lines);
    return lines;
  };
  let snippetBudget = 2400;
  if (index?.root) {
    for (const file of top) {
      const snippets = [];
      for (const sym of file.symbols) {
        if (snippets.length >= 3 || snippetBudget <= 0) break;
        if (!tokens.some((t) => sym.name.toLowerCase().includes(t))) continue;
        const lines = readLines(file.path);
        const start = Math.max(0, (sym.line || 1) - 3);
        const body = lines.slice(start, start + 7).join('\n').trim();
        if (!body) continue;
        const text = body.length > 400 ? `${body.slice(0, 400)}…` : body;
        snippets.push({ name: sym.name, kind: sym.kind, line: sym.line, text });
        snippetBudget -= text.length;
      }
      if (snippets.length) file.snippets = snippets;
    }
  }
  const symbolHits = [];
  for (const file of top) {
    for (const sym of file.symbols) {
      if (tokens.some((t) => sym.name.toLowerCase().includes(t))) {
        symbolHits.push({ name: sym.name, kind: sym.kind, path: file.path, line: sym.line });
      }
    }
  }
  return {
    fileCount: index?.fileCount || 0,
    tokens,
    files: top,
    symbols: symbolHits.slice(0, 24),
  };
}

