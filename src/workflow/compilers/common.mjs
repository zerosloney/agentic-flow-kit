export function quote(value) {
  return JSON.stringify(String(value));
}

export function safeIdentifier(value) {
  const text = String(value || 'node').replace(/[^A-Za-z0-9_]/g, '_');
  return /^[0-9]/.test(text) ? `_${text}` : text;
}

export function tokenizeCommand(command, args = []) {
  const raw = String(command || '').trim();
  if (!raw) throw new Error('command must not be empty');
  if (Array.isArray(args) && args.length) return [raw, args.map(String)];
  if (/[|;&<>`$]/.test(raw)) {
    const err = new Error('shell operators are not allowed in workflow commands; use an executable and args');
    err.code = 'UNSAFE_WORKFLOW_COMMAND';
    throw err;
  }
  const tokens = raw.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || [];
  const parsed = tokens.map((token) => {
    if ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'"))) {
      return token.slice(1, -1);
    }
    return token;
  });
  if (!parsed.length) throw new Error('command must contain an executable');
  return [parsed[0], parsed.slice(1)];
}

export function tsType(schema) {
  if (!schema) return 'unknown';
  switch (schema.type) {
    case 'string': return 'string';
    case 'number': return 'number';
    case 'integer': return 'number';
    case 'boolean': return 'boolean';
    case 'array': return `Array<${tsType(schema.items || {})}>`;
    case 'object': {
      const required = new Set(schema.required || []);
      const props = Object.entries(schema.properties || {}).map(([key, value]) => {
        const safeKey = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : quote(key);
        return `${safeKey}${required.has(key) ? '' : '?'}: ${tsType(value)};`;
      });
      return `{ ${props.join(' ')} }`;
    }
    default: return 'unknown';
  }
}

export function conditionExpression(when, stateName = 'state') {
  if (!when || typeof when !== 'object') return 'true';
  if (when.always !== undefined) return String(when.always);
  const parts = [];
  if (when.outputs) {
    const out = when.outputs;
    const base = `getPath(${stateName}[${quote(out.node)}], ${quote(out.path)})`;
    if (out.equals !== undefined) parts.push(`(${base} === ${JSON.stringify(out.equals)})`);
    if (out.notEquals !== undefined) parts.push(`(${base} !== ${JSON.stringify(out.notEquals)})`);
    if (out.exists !== undefined) parts.push(`((${base} !== undefined) === ${out.exists})`);
    if (out.truthy !== undefined) parts.push(`(Boolean(${base}) === ${out.truthy})`);
    if (Array.isArray(out.in)) parts.push(`(${JSON.stringify(out.in)}).some((value) => value === ${base})`);
  }
  if (Array.isArray(when.changedFiles)) parts.push(`await changedFilesMatch(${JSON.stringify(when.changedFiles)})`);
  if (Array.isArray(when.any)) parts.push(`(${when.any.map((item) => conditionExpression(item, stateName)).join(' || ')})`);
  if (Array.isArray(when.all)) parts.push(`(${when.all.map((item) => conditionExpression(item, stateName)).join(' && ')})`);
  if (when.not) parts.push(`!(${conditionExpression(when.not, stateName)})`);
  return parts.length ? parts.join(' && ') : 'true';
}

export function compilerHelpers() {
  return `function getPath(value: unknown, dotPath: string): unknown {
  let current: unknown = value;
  for (const segment of dotPath.split('.').filter(Boolean)) {
    if (current === null || current === undefined || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

async function changedFilesMatch(patterns: string[]): Promise<boolean> {
  const changed = await git.changedFiles();
  for (const pattern of patterns) {
    let matches: string[] = [];
    try { matches = await files.glob(pattern); } catch { matches = []; }
    if (matches.some((file) => changed.includes(file))) return true;
  }
  return false;
}
`;
}

export function conditionOutputDependencies(when, output = new Set()) {
  if (!when || typeof when !== 'object') return output;
  if (when.outputs?.node) output.add(when.outputs.node);
  for (const child of [...(when.any || []), ...(when.all || [])]) conditionOutputDependencies(child, output);
  if (when.not) conditionOutputDependencies(when.not, output);
  return output;
}

export function effectiveNodeDependencies(node) {
  return [...new Set([
    ...(node.dependsOn || []),
    ...conditionOutputDependencies(node.when),
    ...(node.fanOut?.from ? [node.fanOut.from] : []),
  ])];
}

export function topologicalLevels(nodeMap) {
  const levels = new Map();
  const visiting = new Set();

  function visit(id) {
    if (levels.has(id)) return levels.get(id);
    if (visiting.has(id)) {
      const err = new Error(`workflow condition dependencies contain a cycle at '${id}'`);
      err.code = 'INVALID_WORKFLOW';
      throw err;
    }
    const node = nodeMap.get(id);
    if (!node) {
      const err = new Error(`workflow dependency '${id}' not found`);
      err.code = 'INVALID_WORKFLOW';
      throw err;
    }
    visiting.add(id);
    const level = effectiveNodeDependencies(node).reduce((max, dep) => Math.max(max, visit(dep) + 1), 0);
    visiting.delete(id);
    levels.set(id, level);
    return level;
  }

  for (const id of nodeMap.keys()) visit(id);
  const groups = new Map();
  for (const [id, level] of levels) {
    if (!groups.has(level)) groups.set(level, []);
    groups.get(level).push(nodeMap.get(id));
  }
  return [...groups.entries()].sort((a, b) => a[0] - b[0]).map(([, nodes]) => nodes);
}
