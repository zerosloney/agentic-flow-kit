#!/usr/bin/env node
// agent-eval.mjs — 行为评测门（AI-native QA）
//
// 背景（Anthropic《The AI-native SDLC playbook》）：evals 是 AI 时代的 QA。
// 当技能 / 命令 / 角色 / 模型别名变化时，静态门无法回答“行为是否还一样”，
// 必须用固定任务集跑一次行为评测，并把结果与「被改动的配置面」绑定成凭证。
//
// 本脚本只做三件事，不调用任何模型：
//   1. 给「评测敏感面」算一个内容签名（skills/commands/roles/model 配置等）；
//   2. record 落一条评测凭证（通过率 + 任务数 + 模型 + 签名）；
//   3. check 校验当前签名是否有新鲜、达标、可追溯的凭证。
//
// 评测本身仍由既有 `.agents/skills/eval/SKILL.md` 的任务集流程执行；
// 本脚本负责把「跑过没有、跑的是不是当前配置」变成机器可判的门。
//
// 用法：
//   flow-kit run agent-eval.mjs check [--advisory|--strict] [--block-on-drift] [--json]
//   flow-kit run agent-eval.mjs record --pass-rate 0.9 --tasks 10 --model opus [--host claude] [--prompt-version <ver>] [--note "..."]
//   flow-kit run agent-eval.mjs status [--json]
//   flow-kit run agent-eval.mjs signature
//
// 选项：
//   --root <dir>        目标根（默认 cwd）
//   --files a,b         只对指定文件算签名（测试/定向复核）
//   --threshold <0..1>  通过率阈值（默认取配置）
//   --max-age-days <N>  凭证有效期（默认取配置）
//   --eval-log <path>   record 时覆盖证据日志路径（默认 .agents/evals/eval-log.json）
//   --no-eval-log       record 时不写证据日志（仅保留 results.jsonl）
//   --host <name>       record 时记录执行评测的宿主名（registry 宿主名，如 claude）
//   --prompt-version <ver> record 时记录提示词材料的版本标识（kit 版本或双臂标记）
//   --block-on-drift    advisory 下「有基线但签名不匹配」也判红（试点期逐步收紧）
//   --strict            强制阻断无凭证/过期/不达标/漂移，覆盖配置中的 advisory:true
//
// 退出码：check 通过 0；无凭证/过期/不达标 1（--advisory 时仍为 0 并打 WARN；--strict 恒阻断）。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const DEFAULT_CONFIG = {
  version: 1,
  // 评测敏感面：这些文件变化会改变智能体行为。
  sensitive: [
    '.agents/skills/**',
    '.agents/commands/**',
    '.agents/roles/**',
    '.agents/config/model-roles.json',
    '.agents/config/steering.json',
    '.agents/config/pipeline.json',
    // 门禁自身的阈值/敏感面提交也属于“行为面”变更：改配置必须重新评测。
    '.agents/config/agent-eval.json',
  ],
  results: '.agents/evals/results.jsonl',
  // v2（ADR 2026-12-12-eval-protocol-v2）：默认 1 保持存量兼容；新装模板显式设 3。
  minRuns: 1,
  // holdout 是安装树之外的未公开任务集；默认关闭，由项目显式启用。
  holdout: null,
  requireHoldout: false,
  maxCostUsd: null,
  maxLatencyMs: null,
  // 版本化证据日志：可与外部评估平台对齐；设为 null 关闭，或由 --eval-log 覆盖路径。
  evalLog: '.agents/evals/eval-log.json',
  threshold: 0.8,
  maxAgeDays: 30,
  // 凭证必须可追溯：少于该任务数不接受 record（eval/SKILL.md 要求 5–10 条）
  minTasks: 5,
  advisory: true,
};

const SKIP_DIRS = new Set(['.git', 'node_modules', '.agents/cache', '.agents/tmp', 'tmp']);

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function loadConfig(root) {
  const file = path.join(root, '.agents', 'config', 'agent-eval.json');
  const raw = readJson(file);
  return { ...DEFAULT_CONFIG, ...(raw || {}) };
}

function globToRegExp(glob) {
  const g = String(glob).replace(/\\/g, '/');
  let out = '';
  for (let i = 0; i < g.length; i += 1) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        out += '.*';
        i += 1;
        if (g[i + 1] === '/') i += 1;
      } else out += '[^/]*';
    } else if (c === '?') out += '[^/]';
    else out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`);
}

export function isSensitive(rel, patterns) {
  const norm = String(rel).replace(/\\/g, '/');
  return (patterns || []).some((p) => globToRegExp(p).test(norm));
}

function walk(root, rel, out) {
  let ents;
  try {
    ents = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of ents) {
    const childRel = rel ? `${rel}/${ent.name}` : ent.name;
    if (ent.isDirectory()) {
      if (SKIP_DIRS.has(childRel)) continue;
      walk(root, childRel, out);
    } else if (ent.isFile()) out.push(childRel);
  }
}

export function sensitiveFiles(root, cfg = loadConfig(root), only = null) {
  let files = [];
  if (only && only.length) files = only.map((f) => String(f).replace(/\\/g, '/'));
  else walk(root, '', files);
  return files.filter((f) => isSensitive(f, cfg.sensitive)).sort();
}

// 内容签名：只覆盖评测敏感面，避免无关改动让凭证失效。
export function treeSignature(root, cfg = loadConfig(root), only = null) {
  const files = sensitiveFiles(root, cfg, only);
  const h = crypto.createHash('sha256');
  for (const rel of files) {
    let buf;
    try {
      buf = fs.readFileSync(path.join(root, rel));
    } catch {
      buf = Buffer.from('<missing>');
    }
    // issue #81：入哈希前 CRLF→LF 归一，对齐 kernel hashText 口径（Windows 检出不产生签名漂移）。
    buf = Buffer.from(buf.toString('utf8').replace(/\r\n/g, '\n'), 'utf8');
    h.update(rel);
    h.update('\0');
    h.update(buf);
    h.update('\0');
  }
  return { signature: h.digest('hex'), files };
}

// holdout 是安装树之外的未公开任务集；只对文件内容取签名（CRLF→LF 归一）。
// 返回 null = 未配置或文件缺失——调用方按 requireHoldout 决定 loud-skip 还是判红。
export function holdoutSignature(root, cfg = loadConfig(root)) {
  const rel = cfg?.holdout;
  if (!rel) return null;
  let text;
  try {
    text = fs.readFileSync(path.join(root, String(rel)), 'utf8');
  } catch {
    return null;
  }
  return crypto.createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex');
}

// v2 凭证约束：返回问题列表；空数组 = 可用。旧凭证无 runs 字段按 1 计。
export function credentialProblems(record, cfg = {}, root = process.cwd()) {
  const problems = [];
  const minRuns = Math.max(1, Number(cfg.minRuns ?? 1));
  const runs = Number(record?.runs ?? 1);
  if (!Number.isFinite(runs) || runs < minRuns) {
    problems.push({
      code: 'insufficient-runs',
      detail: `runs=${Number.isFinite(runs) ? runs : '?'} < minRuns=${minRuns}`,
    });
  }
  if (cfg.requireHoldout || cfg.holdout) {
    const expected = holdoutSignature(root, cfg);
    if (!expected) {
      problems.push({ code: 'holdout-missing', detail: `holdout file not found: ${cfg.holdout || '-'}` });
    } else if (record?.holdoutSignature !== expected) {
      problems.push({ code: 'holdout-mismatch', detail: 'holdout signature does not match current pack' });
    }
    const holdoutRate = record?.holdoutPassRate;
    if (holdoutRate == null || !Number.isFinite(Number(holdoutRate))) {
      problems.push({ code: 'holdout-no-pass-rate', detail: 'holdoutPassRate is missing' });
    } else if (Number(holdoutRate) < Number(cfg.threshold ?? 0)) {
      problems.push({ code: 'holdout-below-threshold', detail: `holdoutPassRate=${holdoutRate} < threshold=${cfg.threshold}` });
    }
  }
  if (cfg.maxCostUsd != null && Number(record?.costUsd) > Number(cfg.maxCostUsd)) {
    problems.push({ code: 'cost-over-budget', detail: `costUsd=${record.costUsd} > maxCostUsd=${cfg.maxCostUsd}` });
  }
  if (cfg.maxLatencyMs != null && Number(record?.latencyMs) > Number(cfg.maxLatencyMs)) {
    problems.push({ code: 'latency-over-budget', detail: `latencyMs=${record.latencyMs} > maxLatencyMs=${cfg.maxLatencyMs}` });
  }
  return problems;
}

export function readResults(root, cfg = loadConfig(root)) {
  const file = path.join(root, cfg.results);
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const rows = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      /* 坏行忽略：凭证是 append-only 的，不能因一行损坏阻塞 */
    }
  }
  return rows;
}

// 时间戳取新：epoch 数值比较（ISO 串 Date.parse，纯数字回退 Number）；
// 双方都解析失败时保持先见者（保留原 ties 行为）。
const tsEpoch = (ts) => {
  if (typeof ts === 'number') return Number.isFinite(ts) ? ts : NaN;
  const parsed = Date.parse(ts);
  return Number.isNaN(parsed) ? Number(ts) : parsed;
};

// R3-4：技能粒度通过率——按 eval-log / results 中的 skill 字段聚合，取每个技能最新一条。
// 没有 skill 字段的历史凭证不参与（不能把整体评测摊到技能上）。
export function skillPassRates(root, cfg = loadConfig(root)) {
  let rows = [];
  try {
    const log = JSON.parse(fs.readFileSync(path.join(root, cfg.evalLog), 'utf8'));
    rows = Array.isArray(log?.entries) ? log.entries : [];
  } catch {
    rows = readResults(root, cfg);
  }
  const latest = new Map();
  for (const row of rows) {
    if (!row || !row.skill) continue;
    const prev = latest.get(row.skill);
    const a = tsEpoch(row.ts);
    const b = tsEpoch(prev?.ts);
    if (!prev || (Number.isFinite(a) && (Number.isFinite(b) ? a > b : true))) latest.set(row.skill, row);
  }
  return [...latest.entries()]
    .map(([skill, row]) => ({
      skill,
      passRate: Number(row.passRate),
      tasks: Number(row.tasks) || 0,
      outcome: row.outcome || (Number(row.passRate) >= Number(cfg.threshold) ? 'pass' : 'fail'),
      ts: row.ts,
    }))
    .sort((a, b) => a.skill.localeCompare(b.skill));
}

function ageDays(ts, now = Date.now()) {
  const t = Date.parse(ts);
  if (!Number.isFinite(t)) return Infinity;
  return (now - t) / 86400000;
}

export function evaluate(root, { now = Date.now(), only = null } = {}) {
  const cfg = loadConfig(root);
  const { signature, files } = treeSignature(root, cfg, only);
  if (!files.length) {
    return { ok: true, reason: 'no-sensitive-files', signature, files: [], cfg };
  }
  const rows = readResults(root, cfg);
  const hasBaseline = rows.length > 0;
  const hits = rows.filter((r) => r && r.signature === signature);
  const fresh = hits.filter((r) => ageDays(r.ts, now) <= cfg.maxAgeDays);
  const passing = fresh.filter((r) => Number(r.passRate) >= cfg.threshold);
  if (!hits.length) return { ok: false, reason: 'no-eval-for-tree', signature, files, cfg, hasBaseline };
  if (!fresh.length) return { ok: false, reason: 'eval-expired', signature, files, cfg, hasBaseline };
  if (!passing.length) return { ok: false, reason: 'eval-below-threshold', signature, files, cfg, hasBaseline };
  // v2：先按新字段过滤；旧凭证（无 runs / holdout）在 minRuns=1 且未启用 holdout 时照常通过。
  const compliant = passing
    .map((row) => ({ row, problems: credentialProblems(row, cfg, root) }))
    .filter((item) => item.problems.length === 0)
    .map((item) => item.row);
  if (!compliant.length) {
    const latest = passing.sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts))[0];
    const problems = credentialProblems(latest, cfg, root);
    return {
      ok: false,
      reason: 'credential-incomplete',
      problems,
      signature,
      files,
      cfg,
      hasBaseline,
      record: latest,
    };
  }
  const latest = compliant.sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts))[0];
  return { ok: true, reason: 'pass', signature, files, cfg, hasBaseline, record: latest, problems: [] };
}

export function writeEvalLog(root, rel, entry) {
  if (!rel) return null;
  const file = path.join(root, rel);
  const existing = readJson(file);
  const entries = Array.isArray(existing?.entries) ? existing.entries.slice(-199) : [];
  entries.push(entry);
  const log = { version: 1, updatedAt: entry.ts, entries };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(log, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
  return file;
}

export function recordEval(root, {
  passRate, tasks = 0, model = '', note = '', skill = '', host = '', promptVersion = '', signature = null, now = new Date(), evalLog = undefined,
  runs = 1, variance = null, holdoutSignature: holdoutSig = null, holdoutPassRate = null, costUsd = null, latencyMs = null,
} = {}) {
  const rate = Number(passRate);
  if (!Number.isFinite(rate) || rate < 0 || rate > 1) throw new Error('pass-rate 必须是 0..1');
  const nRuns = Number(runs);
  if (!Number.isInteger(nRuns) || nRuns < 1) throw new Error('runs 必须是 >= 1 的整数');
  const holdoutRate = holdoutPassRate == null ? null : Number(holdoutPassRate);
  if (holdoutRate != null && (!Number.isFinite(holdoutRate) || holdoutRate < 0 || holdoutRate > 1)) {
    throw new Error('holdout-pass-rate 必须是 0..1');
  }
  const cost = costUsd == null ? null : Number(costUsd);
  if (cost != null && (!Number.isFinite(cost) || cost < 0)) throw new Error('cost 必须是 >= 0 的数字');
  const latency = latencyMs == null ? null : Number(latencyMs);
  if (latency != null && (!Number.isFinite(latency) || latency < 0)) throw new Error('latency 必须是 >= 0 的数字');
  const varianceValue = variance == null ? null : Number(variance);
  if (varianceValue != null && (!Number.isFinite(varianceValue) || varianceValue < 0)) throw new Error('variance 必须是 >= 0 的数字');
  const cfg = loadConfig(root);
  const sig = signature || treeSignature(root, cfg).signature;
  const row = {
    ts: now.toISOString(),
    signature: sig,
    ...(skill ? { skill: String(skill) } : {}),
    ...(host ? { host: String(host) } : {}),
    ...(promptVersion ? { promptVersion: String(promptVersion) } : {}),
    passRate: rate,
    tasks: Number(tasks) || 0,
    model: String(model || ''),
    note: String(note || ''),
    runs: nRuns,
    ...(varianceValue != null ? { variance: varianceValue } : {}),
    ...(holdoutSig ? { holdoutSignature: String(holdoutSig) } : {}),
    ...(holdoutRate != null ? { holdoutPassRate: holdoutRate } : {}),
    ...(cost != null ? { costUsd: cost } : {}),
    ...(latency != null ? { latencyMs: latency } : {}),
  };
  const file = path.join(root, cfg.results);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
  const logRel = evalLog === false ? null : (typeof evalLog === 'string' ? evalLog : cfg.evalLog);
  writeEvalLog(root, logRel, {
    ...row,
    threshold: Number(cfg.threshold),
    outcome: rate >= Number(cfg.threshold) ? 'pass' : 'fail',
  });
  return row;
}

// ---- CLI ----
function argOf(argv, name, fallback = null) {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const v = argv[i + 1];
  return v == null || v.startsWith('--') ? true : v;
}

function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0] || 'check';
  const root = path.resolve(argOf(argv, 'root', process.cwd()));
  const only = argOf(argv, 'files');
  const json = argv.includes('--json');

  if (cmd === 'signature') {
    const { signature, files } = treeSignature(root, loadConfig(root), only ? String(only).split(',') : null);
    console.log(json ? JSON.stringify({ signature, files }, null, 2) : signature);
    return 0;
  }

  if (cmd === 'record') {
    const cfg = loadConfig(root);
    const rawRate = argOf(argv, 'pass-rate');
    const rawTasks = argOf(argv, 'tasks');
    const rawModel = argOf(argv, 'model');
    // 不带值（或后面紧跟另一个 flag）时 argOf 返回 true；绝不能把它当成 1.0 落账。
    if (rawRate === true || rawRate == null || !Number.isFinite(Number(rawRate))) {
      console.error('record 需要 --pass-rate <0..1>（必须是真实评测结果）');
      return 2;
    }
    const tasks = rawTasks === true ? NaN : Number(rawTasks ?? 0);
    const minTasks = Number(cfg.minTasks ?? 5);
    if (!Number.isFinite(tasks) || tasks < minTasks) {
      console.error(`record 需要 --tasks >= ${minTasks}（凭证必须可追溯）`);
      return 2;
    }
    if (rawModel === true || !String(rawModel || '').trim()) {
      console.error('record 需要 --model <评测模型>（凭证必须可追溯）');
      return 2;
    }
    const noteArg = argOf(argv, 'note', '');
    const logArg = argOf(argv, 'eval-log');
    const rawSkill = argOf(argv, 'skill');
    let skill = '';
    if (rawSkill != null) {
      if (rawSkill === true || !/^[a-z0-9][a-z0-9-]*$/.test(String(rawSkill))) {
        console.error('record 的 --skill 需要 kebab-case 技能名');
        return 2;
      }
      skill = String(rawSkill);
      if (!fs.existsSync(path.join(root, '.agents', 'skills', skill, 'SKILL.md'))) {
        console.error(`--skill 未安装：${skill}（先 flow-kit add-skill）`);
        return 2;
      }
    }
    const rawHost = argOf(argv, 'host');
    if (rawHost != null && (rawHost === true || !/^[a-z0-9][a-z0-9-]*$/.test(String(rawHost)))) {
      console.error('record 的 --host 需要 kebab-case 宿主名');
      return 2;
    }
    const rawPromptVersion = argOf(argv, 'prompt-version');
    if (rawPromptVersion != null && (rawPromptVersion === true || !String(rawPromptVersion).trim())) {
      console.error('record 的 --prompt-version 需要非空版本标识');
      return 2;
    }
    const rawRuns = argOf(argv, 'runs', 1);
    const nRuns = rawRuns === true ? NaN : Number(rawRuns);
    if (!Number.isInteger(nRuns) || nRuns < 1) {
      console.error('record 的 --runs 需要 >= 1 的整数');
      return 2;
    }
    const minRuns = Math.max(1, Number(cfg.minRuns ?? 1));
    if (nRuns < minRuns) {
      console.error(`record 需要 --runs >= ${minRuns}（当前 ${nRuns}）；否则 check 会判红`);
      return 2;
    }
    const rawCost = argOf(argv, 'cost');
    const costUsd = rawCost == null ? null : (rawCost === true ? NaN : Number(rawCost));
    if (costUsd != null && (!Number.isFinite(costUsd) || costUsd < 0)) {
      console.error('record 的 --cost 需要 >= 0 的数字');
      return 2;
    }
    const rawLatency = argOf(argv, 'latency');
    const latencyMs = rawLatency == null ? null : (rawLatency === true ? NaN : Number(rawLatency));
    if (latencyMs != null && (!Number.isFinite(latencyMs) || latencyMs < 0)) {
      console.error('record 的 --latency 需要 >= 0 的数字');
      return 2;
    }
    const rawVariance = argOf(argv, 'variance');
    const variance = rawVariance == null ? null : (rawVariance === true ? NaN : Number(rawVariance));
    if (variance != null && (!Number.isFinite(variance) || variance < 0)) {
      console.error('record 的 --variance 需要 >= 0 的数字');
      return 2;
    }
    const rawHoldout = argOf(argv, 'holdout');
    const rawHoldoutPass = argOf(argv, 'holdout-pass-rate');
    let holdoutSig = null;
    let holdoutPassRate = null;
    if (rawHoldout != null) {
      if (rawHoldout === true || !String(rawHoldout).trim()) {
        console.error('record 的 --holdout 需要任务集路径');
        return 2;
      }
      const holdoutFile = path.isAbsolute(String(rawHoldout))
        ? String(rawHoldout)
        : path.join(root, String(rawHoldout));
      if (!fs.existsSync(holdoutFile)) {
        console.error(`--holdout 文件不存在：${holdoutFile}`);
        return 2;
      }
      holdoutSig = crypto.createHash('sha256')
        .update(fs.readFileSync(holdoutFile, 'utf8').replace(/\r\n/g, '\n'))
        .digest('hex');
      if (rawHoldoutPass == null || rawHoldoutPass === true) {
        console.error('record 的 --holdout 需要同时提供 --holdout-pass-rate <0..1>');
        return 2;
      }
      holdoutPassRate = Number(rawHoldoutPass);
      if (!Number.isFinite(holdoutPassRate) || holdoutPassRate < 0 || holdoutPassRate > 1) {
        console.error('record 的 --holdout-pass-rate 需要 0..1');
        return 2;
      }
    }
    const row = recordEval(root, {
      passRate: Number(rawRate),
      tasks,
      model: String(rawModel).trim(),
      note: noteArg === true ? '' : String(noteArg),
      skill,
      host: rawHost ? String(rawHost) : '',
      promptVersion: rawPromptVersion ? String(rawPromptVersion).trim() : '',
      runs: nRuns,
      variance,
      holdoutSignature: holdoutSig,
      holdoutPassRate,
      costUsd,
      latencyMs,
      evalLog: argv.includes('--no-eval-log')
        ? false
        : (typeof logArg === 'string' ? logArg : undefined),
    });
    console.log(`recorded eval ${row.signature.slice(0, 12)} passRate=${row.passRate} tasks=${row.tasks} runs=${row.runs}`);
    return 0;
  }

  const result = evaluate(root, { only: only ? String(only).split(',') : null });
  if (cmd === 'status') result.skills = skillPassRates(root, result.cfg);
  if (cmd === 'status' || json) {
    if (json) console.log(JSON.stringify(result, null, 2));
    else {
      console.log(`signature=${result.signature.slice(0, 12)} ok=${result.ok} reason=${result.reason}`);
      for (const s of result.skills || []) {
        console.log(`  skill ${s.skill}: passRate=${s.passRate} tasks=${s.tasks} outcome=${s.outcome}`);
      }
    }
    return 0;
  }

  const advisory = !argv.includes('--strict') && (argv.includes('--advisory') || result.cfg.advisory);
  if (result.ok) {
    console.log(`✅ agent-eval: ${result.reason}`);
    return 0;
  }
  const problems = Array.isArray(result.problems) && result.problems.length
    ? `；${result.problems.map((p) => `${p.code}: ${p.detail}`).join('; ')}`
    : '';
  const msg = `agent-eval: ${result.reason}（签名 ${result.signature.slice(0, 12)}，${result.files.length} 个敏感文件）${problems}`;
  if (advisory) {
    // 有基线却一条都不匹配 = 漂移；--block-on-drift 允许试点期把这一步单独收紧。
    // 无基线（从未评测）仍只告警，避免新装项目被直接判红。
    if (argv.includes('--block-on-drift') && result.reason === 'no-eval-for-tree' && result.hasBaseline) {
      console.error(`✗ ${msg}；检测到评测面漂移（有基线但签名不匹配），--block-on-drift 在 advisory 模式下判红`);
      return 1;
    }
    console.log(`⚠ WARN ${msg}；按 .agents/skills/eval/SKILL.md 跑一次并用 record 落凭证`);
    return 0;
  }
  console.error(`✗ ${msg}；按 .agents/skills/eval/SKILL.md 跑一次并用 record 落凭证`);
  return 1;
}

const isMain = process.argv[1] && process.argv[1].endsWith('agent-eval.mjs');
if (isMain) process.exit(main());
