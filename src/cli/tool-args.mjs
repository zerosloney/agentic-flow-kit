// tools/ 参数解析单源：只做 `--key value` / `--flag` 的 token 扫描，不做 CLI 命令消歧。
// spec:
//   defaults       初值对象
//   booleans       纯布尔旗标名（不带 --）
//   values         取值旗标名（不带 --）
//   map            旗标名 → 结果字段名
//   assign         旗标名 → [字段名, 值]（按出现顺序覆盖，保留“后者生效”语义）
//   aliases        原始 token → 规范 token（如 -h → --help）
//   unknown        'throw' | 'ignore'（默认 throw）
//   positional     'throw' | 'ignore'（默认 throw）
//   missingValue   'throw' | 'ignore'（默认 throw；ignore 时字段置 undefined）
export function parseToolArgs(argv, spec = {}) {
  const opts = { ...(spec.defaults || {}) };
  const booleans = new Set(spec.booleans || []);
  const values = new Set(spec.values || []);
  const map = spec.map || {};
  const assign = spec.assign || {};
  const aliases = spec.aliases || {};
  const unknown = spec.unknown || 'throw';
  const positional = spec.positional || 'throw';
  const missingValue = spec.missingValue || 'throw';

  for (let i = 0; i < argv.length; i += 1) {
    const raw = String(argv[i]);
    const arg = aliases[raw] || raw;
    if (!arg.startsWith('--')) {
      if (positional === 'throw') throw new Error(`未知参数 ${JSON.stringify(raw)}`);
      continue;
    }
    const key = arg.slice(2);
    const target = map[key] || key;
    if (assign[key]) {
      opts[assign[key][0]] = assign[key][1];
      continue;
    }
    if (booleans.has(key)) {
      opts[target] = true;
      continue;
    }
    if (!values.has(key)) {
      if (unknown === 'throw') throw new Error(`未知参数 ${JSON.stringify(raw)}`);
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined || String(next).startsWith('--')) {
      if (missingValue === 'throw') throw new Error(`${arg} 缺少参数值`);
      opts[target] = undefined;
      continue;
    }
    opts[target] = String(next);
    i += 1;
  }
  return opts;
}
