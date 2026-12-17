#!/usr/bin/env node
// evolve.mjs — 自演进编排器（离线、只读、可重复）
//
// 目的：把「谁记得跑 dream / eval / metrics」变成一条可定时执行的命令。
// 只编排既有脚本，不新增判定、不改技能正文、不自动 commit / push / 合并：
//   1) session-log derive：从 verifications / confirmations / reviews 派生经验事件（幂等去重）；
//   2) dream-run --no-judge：归档、拓扑、记忆、技能候选、交付指标（确定性阶段）；
//   3) agent-eval status --json：当前签名是否有新鲜、达标、可追溯的凭证；
//   4) outcome-metrics --json：首次过门、返工、逃逸缺陷、评测陈旧面；
//   5) agg-skill-usage：技能失用 / 关联候选（文本）；
//   6) 生成 workflow/evolution/<date>.md；--propose 另出提案清单。
//
// 提案按「主体指纹」去重，状态记在 .agents/cache/evolution-proposals.json（运行态，可丢）。
//
// 用法：
//   flow-kit run evolve.mjs [--days 30] [--out workflow/evolution/<date>.md] [--propose] [--json]
import fs from 'node:fs';
import { readJsonSync } from './json-file.mjs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { localToday } from './local-date.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.env.FLOW_KIT_PROJECT_ROOT || process.cwd());
const SCRIPTS_DIR = process.env.FLOW_KIT_RUNTIME_SCRIPTS || SCRIPT_DIR;
const TMP_DIR = path.join(ROOT, 'tmp');
const STATE_REL = path.join('.agents', 'cache', 'evolution-proposals.json');

function argOf(argv, name, fallback = null) {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const v = argv[i + 1];
  return v == null || v.startsWith('--') ? true : v;
}

function runScript(name, args = []) {
  const script = path.join(SCRIPTS_DIR, name);
  if (!fs.existsSync(script)) {
    return { ok: false, status: -1, out: '', err: `missing script: ${script}` };
  }
  const r = spawnSync(process.execPath, [script, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      FLOW_KIT_PROJECT_ROOT: ROOT,
      FLOW_KIT_RUNTIME_SCRIPTS: SCRIPTS_DIR,
    },
  });
  if (r.error) return { ok: false, status: -1, out: '', err: r.error.message };
  return { ok: r.status === 0, status: r.status, out: r.stdout || '', err: r.stderr || '' };
}

function readJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function fingerprint(subject) {
  return createHash('sha256').update(String(subject)).digest('hex').slice(0, 16);
}

function loadState() {
  try {
    const state = readJsonSync(path.join(ROOT, STATE_REL));
    if (state && typeof state.seen === 'object' && state.seen) return state;
  } catch {
    /* 无状态 / 坏状态：从空开始，不阻塞 */
  }
  return { version: 1, seen: {} };
}

function saveState(state) {
  const file = path.join(ROOT, STATE_REL);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

function proposal(subject, evidence) {
  return { fingerprint: fingerprint(subject), subject: String(subject), evidence: String(evidence || '') };
}

export function buildProposals({ evalStatus, outcome, skillCandidates, failures = [] }) {
  const out = [];
  for (const failure of failures) out.push(proposal(`执行失败：${failure.name}`, failure.detail || ''));
  if (evalStatus && evalStatus.ok === false) {
    out.push(proposal(`行为评测未通过：${evalStatus.reason}`, `signature=${String(evalStatus.signature || '').slice(0, 12)}`));
  }
  if (outcome) {
    for (const source of outcome.missing || []) out.push(proposal(`补齐台账：${source}`, source));
    if (Number(outcome.evals?.stale) > 0) {
      out.push(proposal(`刷新评测凭证：${outcome.evals.stale} 个签名过期`, 'workflow/metrics/outcome.md'));
    }
    if (outcome.incidents && Number(outcome.incidents.open) > 0) {
      out.push(proposal(`处理未关 incident：${outcome.incidents.open} 个`, 'workflow/incidents/'));
    }
  }
  for (const name of skillCandidates || []) {
    out.push(proposal(`复核技能是否失用：${name}`, `.agents/skills/${name}/SKILL.md`));
  }
  return out;
}

function markSeen(proposals, state, now) {
  return proposals.map((item) => {
    const prev = state.seen[item.fingerprint];
    const isNew = !prev;
    state.seen[item.fingerprint] = prev
      ? { ...prev, lastSeen: now, count: Number(prev.count || 1) + 1 }
      : { firstSeen: now, lastSeen: now, count: 1 };
    return { ...item, status: isNew ? 'new' : 'seen', firstSeen: prev?.firstSeen || now };
  });
}

function renderReport({ date, days, signals, proposals, dreamReport }) {
  const lines = [];
  lines.push(`# 自演进报告 — ${date}`);
  lines.push('');
  lines.push('> 离线只读编排：不自动改技能、不自动 commit / push / 合并。提案需人裁。');
  lines.push('');
  lines.push('## 1. 本轮信号');
  lines.push('');
  lines.push(`- 会话经验派生：${signals.sessionDerived} 条（${signals.sessionOk ? 'ok' : '失败'}）`);
  lines.push(`- dream：${signals.dreamOk ? 'ok' : '失败'}${dreamReport ? `（\`${dreamReport}\`）` : ''}`);
  lines.push(`- 行为评测：${signals.eval?.ok ? 'ok' : `未通过 / ${signals.eval?.reason || '未记录'}`}`);
  if (signals.eval?.runs != null) lines.push(`  - runs=${signals.eval.runs}，cost=${signals.eval.costUsd ?? '—'} USD，latency=${signals.eval.latencyMs ?? '—'} ms`);
  if (signals.outcome) {
    lines.push(`- 交付结果：验证通过率 ${signals.outcome.verification?.passRate ?? '—'}%，返工 ${signals.outcome.rework?.rate ?? '—'}%，未关 incident ${signals.outcome.incidents?.open ?? '—'} 个`);
    if (signals.outcome.missing?.length) lines.push(`  - 缺源：${signals.outcome.missing.join('、')}`);
  }
  lines.push(`- 技能候选：${signals.skillCandidates?.length || 0} 个`);
  lines.push('');
  lines.push('## 2. 提案（按指纹去重）');
  lines.push('');
  if (!proposals.length) {
    lines.push('_本轮无新提案。_');
  } else {
    lines.push('| 指纹 | 提案 | 证据 | 状态 | 首次发现 |');
    lines.push('|---|---|---|---|---|');
    for (const p of proposals) {
      lines.push(`| \`${p.fingerprint}\` | ${p.subject} | ${p.evidence || '—'} | ${p.status} | ${p.firstSeen} |`);
    }
  }
  lines.push('');
  lines.push('## 3. 下一步');
  lines.push('');
  lines.push('- 逐条裁决提案；改技能 / 命令 / 角色前先按 `.agents/skills/eval/SKILL.md` 跑行为评测并 `record`。');
  lines.push('- 需要提案清单：`flow-kit evolve --propose`。');
  lines.push('- 不自动合并；发布控制仍按仓级 ADR。');
  return `${lines.join('\n')}\n`;
}

export function main(argv = process.argv.slice(2)) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(`用法: flow-kit run evolve.mjs [--days 30] [--out <path>] [--propose] [--json]
  --days N    审计窗口（默认 30）
  --out <p>   报告路径（默认 workflow/evolution/<date>.md）
  --propose   另写 <date>-proposals.md
  --json      输出机器可读摘要`);
    return 0;
  }
  const days = Number(argOf(argv, 'days', 30)) || 30;
  const date = localToday();
  const outArg = argOf(argv, 'out');
  const reportPath = outArg && outArg !== true
    ? path.resolve(ROOT, String(outArg))
    : path.join(ROOT, 'workflow', 'evolution', `${date}.md`);
  const dreamReport = path.join('tmp', `dream-report-${date}.md`);
  const failures = [];

  const derive = runScript('session-log.mjs', ['derive', '--days', String(days), '--root', ROOT]);
  const sessionDerived = (derive.out.match(/derived (\d+) event/) || [])[1] || '0';
  if (!derive.ok) failures.push({ name: 'session-log derive', detail: derive.err || derive.out });

  const dream = runScript('dream-run.mjs', ['--no-judge', '--report', dreamReport]);
  if (!dream.ok) failures.push({ name: 'dream-run', detail: (dream.err || dream.out).slice(0, 200) });

  const evalRun = runScript('agent-eval.mjs', ['status', '--json', '--root', ROOT]);
  const evalStatus = readJson(evalRun.out);
  if (!evalRun.ok && !evalStatus) failures.push({ name: 'agent-eval status', detail: evalRun.err || evalRun.out });

  const outcomeRun = runScript('outcome-metrics.mjs', ['--json', '--days', String(days), '--root', ROOT]);
  const outcome = readJson(outcomeRun.out);
  if (!outcomeRun.ok && !outcome) failures.push({ name: 'outcome-metrics', detail: outcomeRun.err || outcomeRun.out });

  const skillRun = runScript('agg-skill-usage.mjs', ['--days', '90']);
  const skillCandidates = [];
  for (const line of skillRun.out.split(/\r?\n/)) {
    const m = line.match(/^\s{4}([a-z0-9][a-z0-9-]*)\s+\.agents\/skills\//);
    if (m) skillCandidates.push(m[1]);
  }
  if (!skillRun.ok) failures.push({ name: 'agg-skill-usage', detail: skillRun.err || skillRun.out });

  const state = loadState();
  const now = new Date().toISOString();
  const proposals = markSeen(
    buildProposals({ evalStatus, outcome, skillCandidates, failures }),
    state,
    now,
  );
  saveState(state);

  const signals = {
    date,
    days,
    sessionOk: derive.ok,
    sessionDerived: Number(sessionDerived) || 0,
    dreamOk: dream.ok,
    eval: evalStatus
      ? {
        ok: evalStatus.ok,
        reason: evalStatus.reason,
        runs: evalStatus.record?.runs ?? null,
        costUsd: evalStatus.record?.costUsd ?? null,
        latencyMs: evalStatus.record?.latencyMs ?? null,
      }
      : null,
    outcome,
    skillCandidates,
    failures,
  };

  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, renderReport({ date, days, signals, proposals, dreamReport }), 'utf8');

  let proposalsPath = null;
  if (argv.includes('--propose')) {
    proposalsPath = path.join(path.dirname(reportPath), `${date}-proposals.md`);
    const lines = [
      `# 演进提案 — ${date}`,
      '',
      '| 指纹 | 提案 | 证据 | 状态 | 首次发现 |',
      '|---|---|---|---|---|',
      ...proposals.map((p) => `| \`${p.fingerprint}\` | ${p.subject} | ${p.evidence || '—'} | ${p.status} | ${p.firstSeen} |`),
      '',
    ];
    fs.writeFileSync(proposalsPath, lines.join('\n'), 'utf8');
  }

  if (argv.includes('--json')) {
    console.log(JSON.stringify({ date, days, signals, proposals, report: reportPath, proposalsPath }, null, 2));
  } else {
    console.log(`evolve: ${reportPath}`);
    console.log(`  提案 ${proposals.length} 条，其中新提案 ${proposals.filter((p) => p.status === 'new').length} 条`);
    if (proposalsPath) console.log(`  提案清单：${proposalsPath}`);
  }
  return 0;
}

const isMain = process.argv[1] && process.argv[1].endsWith('evolve.mjs');
if (isMain) process.exit(main());
