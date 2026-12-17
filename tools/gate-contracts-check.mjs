#!/usr/bin/env node
// gate-contracts-check — L1 门禁语义契约三向核对（BACKLOG #83；advisory 起步）
// 用法：node tools/gate-contracts-check.mjs [--root <kitRoot>] [--json]
// 校验 1–4 违规即 exit 1：
//   1 结构：l1-gate-contracts.json 经交付读取器 fail-loud 校验（schema / 重复 id / 字段闭集）。
//   2 判据：每条 clause.judge 的「脚本名.符号」在交付 scripts/hooks 真实导出——复用 policy.mjs
//     scriptExports（机制台账符号引用校验同源，不另抄解析）。
//   3 文本锚：每条 docRef.excerpt 在目标文件内逐字存在（CRLF 归一；lang=en → kit en 覆盖同路径）。
//     语义钉住「今天商定的绑定」：文本或判据任一侧被单独改动即红，须回契约表同笔更新。
//   4 负例：每条 negTest.file 存在且内容含 case id（先红后绿证据不缺位）。
// 反向覆盖 5（advisory，exit 不受影响）：L1 门禁脚本的拒绝文案（reason / hint / ❌ 字面量）未携带
//   任何已登记 clause id → 列「反向覆盖候选」；存量收齐后升硬拦（批次 2）。
// 退出码：0 通过；1 契约违规（1–4）；2 用法错误。--json 时 stdout 只输出单个 JSON 对象。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseToolArgs } from '../src/cli/tool-args.mjs';
import { loadGateContracts } from '../templates/engine/.agents/scripts/l1-gate-contracts.mjs';
import { scriptExports } from '../templates/engine/.agents/scripts/policy.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const SPEC_REL = path.join('templates', 'engine', '.agents', 'config', 'l1-gate-contracts.json');
const ENGINE_REL = path.join('templates', 'engine', '.agents');
const EN_OVERRIDES_REL = path.join('locales', 'en', 'overrides');
// 反向覆盖扫描集：L1 关单判据的四个执法脚本（缺文件静默跳过，适配测试夹具树）。
const REJECTION_SCAN = ['stage-gates.mjs', 'confirm-doc.mjs', 'closeout.mjs', 'check-confirm-order.mjs'];
const CLAUSE_ID_IN_TEXT_RE = /\[?L1-[A-Z]+-\d{2}\]?/;

function normText(text) {
  return String(text).replace(/\r\n/g, '\n');
}

function docRefFile(root, ref) {
  // docRef.path 以目标树内路径书写（含 .agents/ 前缀）：zh → kit 交付面 templates/engine/；en → en 覆盖同路径。
  const base = ref.lang === 'en'
    ? path.join(root, EN_OVERRIDES_REL)
    : path.join(root, 'templates', 'engine');
  return path.join(base, ...String(ref.path).split('/'));
}

function judgeScriptFile(root, scriptName) {
  for (const sub of ['scripts', 'hooks']) {
    const file = path.join(root, ENGINE_REL, sub, `${scriptName}.mjs`);
    if (fs.existsSync(file)) return file;
  }
  return null;
}

// 反向覆盖候选：L1 执法脚本里的拒绝文案字面量（reason/hint 键值或 ❌ 前缀行），未携带 clause id 的。
function rejectionLiterals(src) {
  const out = new Set();
  const code = normText(src);
  const patterns = [
    /(?:reason|hint)\s*:\s*[`'"]([^`'"\n]{8,})[`'"]/g,
    /[`'"][^`'"\n]*❌[^`'"\n]*[`'"]/g,
  ];
  for (const re of patterns) {
    for (const m of code.matchAll(re)) {
      const literal = m[1] !== undefined ? m[1] : m[0];
      const text = literal.replace(/^[`'"]|[`'"]$/g, '');
      if (text.trim().length >= 8) out.add(text.trim());
    }
  }
  return [...out];
}

function main(argv) {
  let opts;
  try {
    opts = parseToolArgs(argv, {
      defaults: { root: null, json: false },
      booleans: ['json'],
      values: ['root'],
      unknown: 'throw',
      positional: 'throw',
      missingValue: 'throw',
    });
  } catch (err) {
    console.error(`[gate-contracts] ✗ 用法错误：${err.message}（支持 --root <dir> / --json）`);
    return 2;
  }
  const root = opts.root ? path.resolve(opts.root) : REPO;
  const specFile = path.join(root, SPEC_REL);
  const violations = [];
  let contracts = null;

  // 1 结构（读取器 fail-loud；违规转 violation 不崩 checker）
  try {
    contracts = loadGateContracts(specFile);
  } catch (err) {
    violations.push({ code: 'GATE_CONTRACTS_SPEC', message: `契约表不可用: ${err.message}` });
  }

  // 2–4 逐条款核对
  if (contracts) {
    for (const c of contracts.clauses) {
      const [scriptName, symbol] = String(c.judge).split('.');
      const scriptFile = judgeScriptFile(root, scriptName);
      if (!scriptFile) {
        violations.push({ code: 'GATE_CONTRACTS_JUDGE', message: `${c.id}: 判据脚本不存在（${c.judge}）` });
      } else if (!scriptExports(scriptFile).has(symbol)) {
        violations.push({ code: 'GATE_CONTRACTS_JUDGE', message: `${c.id}: ${scriptName} 未导出 ${symbol}（判据漂移）` });
      }
      for (const [i, ref] of c.docRefs.entries()) {
        const file = docRefFile(root, ref);
        let text = null;
        try { text = fs.readFileSync(file, 'utf8'); } catch { /* 缺文件即锚丢失，下一行统一记违规 */ }
        if (text === null) {
          violations.push({ code: 'GATE_CONTRACTS_ANCHOR', message: `${c.id}: docRefs[${i}] 文件不存在（${ref.path}${ref.lang === 'en' ? ' en 覆盖' : ''}）` });
        } else if (!normText(text).includes(ref.excerpt)) {
          violations.push({ code: 'GATE_CONTRACTS_ANCHOR', message: `${c.id}: docRefs[${i}] 锚句已被改动或删除（${ref.path}${ref.lang === 'en' ? ' en 覆盖' : ''}）——文本与判据需同笔更新契约表` });
        }
      }
      const negFile = path.join(root, c.negTest.file);
      let negText = null;
      try { negText = fs.readFileSync(negFile, 'utf8'); } catch { /* 同上，缺文件统一记违规 */ }
      if (negText === null) {
        violations.push({ code: 'GATE_CONTRACTS_NEGTEST', message: `${c.id}: 负例测试文件不存在（${c.negTest.file}）` });
      } else if (!normText(negText).includes(c.negTest.case)) {
        violations.push({ code: 'GATE_CONTRACTS_NEGTEST', message: `${c.id}: ${c.negTest.file} 未携带用例名标记 ${c.negTest.case}（先红后绿证据缺位）` });
      }
    }
  }

  // 5 反向覆盖（advisory）：只列清单不计违规；夹具树缺脚本文件即静默跳过。
  const candidates = [];
  for (const name of REJECTION_SCAN) {
    const file = path.join(root, ENGINE_REL, 'scripts', name);
    let src = null;
    try { src = fs.readFileSync(file, 'utf8'); } catch { /* 缺文件跳过（夹具树） */ }
    if (src === null) continue;
    for (const literal of rejectionLiterals(src)) {
      if (!CLAUSE_ID_IN_TEXT_RE.test(literal)) candidates.push({ script: name, literal: literal.slice(0, 60) });
    }
  }

  const report = {
    ok: violations.length === 0,
    clauses: contracts ? contracts.clauses.length : 0,
    humanOnly: contracts ? contracts.humanOnly.length : 0,
    violations,
    advisory: { reverseCoverageCandidates: candidates.length },
  };
  if (opts.json) {
    console.log(JSON.stringify(report));
  } else {
    for (const v of violations) console.error(`[gate-contracts] ✗ ${v.code}: ${v.message}`);
    if (candidates.length) {
      console.error(`[gate-contracts] ⚠ 反向覆盖候选 ${candidates.length} 条（advisory，升硬拦见批次 2）：`);
      for (const cand of candidates.slice(0, 10)) console.error(`  - ${cand.script}: ${cand.literal}`);
      if (candidates.length > 10) console.error(`  … 其余 ${candidates.length - 10} 条略`);
    }
    if (report.ok) {
      console.error(`[gate-contracts] ✓ L1 门禁语义契约一致（条款 ${report.clauses} / humanOnly ${report.humanOnly} / 反向覆盖候选 ${candidates.length}）`);
    }
  }
  return report.ok ? 0 : 1;
}

process.exitCode = main(process.argv.slice(2));
