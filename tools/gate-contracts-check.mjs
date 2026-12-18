#!/usr/bin/env node
// gate-contracts-check — L1 门禁语义契约三向核对 + 反向覆盖硬拦（BACKLOG #83；批 2 起全项违规即红）
// 用法：node tools/gate-contracts-check.mjs [--root <kitRoot>] [--json] [--write-matrix]
// 校验 1–6 违规即 exit 1：
//   1 结构：l1-gate-contracts.json 经交付读取器 fail-loud 校验（schema / 重复 id / 字段闭集 / 豁免登记）。
//   2 判据：每条 clause.judge 的「脚本名.符号」在交付 scripts/hooks 真实导出——复用 policy.mjs
//     scriptExports（机制台账符号引用校验同源，不另抄解析）。
//   3 文本锚：每条 docRef.excerpt 在目标文件内逐字存在（CRLF 归一；lang=en → kit en 覆盖同路径）。
//     语义钉住「今天商定的绑定」：文本或判据任一侧被单独改动即红，须回契约表同笔更新。
//   4 负例：每条 negTest.file 存在且内容含 case id（先红后绿证据不缺位）。
// 反向覆盖 5（批 2 升硬拦）：L1 门禁脚本的拒绝文案（reason / hint / ❌ / BLOCK: 字面量，${…} 归一为 ◇）
//   未携带任何已登记 clause id 且不匹配 messageExemptions 分组 → GATE_CONTRACTS_REVERSE 违规。
//   新语义应立条款而非扩豁免；豁免本身受 review（reason 点名判据所在或缺口登记）。
// 矩阵渲染 6（批 3）：docs/workflow-contract-matrix.md 的机器渲染区由契约表渲染整块比对，漂移即红；
//   `--write-matrix` 用渲染结果再生渲染区（标记区须已手工置入一次）。
// 退出码：0 通过；1 契约违规（1–6）；2 用法错误。--json 时 stdout 只输出单个 JSON 对象。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseToolArgs } from '../src/cli/tool-args.mjs';
import { loadGateContracts } from '../templates/engine/.agents/scripts/l1-gate-contracts.mjs';
import { scriptExports } from '../templates/engine/.agents/scripts/policy.mjs';
import { MATRIX_REL, MATRIX_BEGIN, MATRIX_END, renderMatrixSection } from './gate-contract-matrix.mjs';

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

// 反向覆盖扫描：L1 执法脚本里的拒绝文案字面量（reason/hint 键值、❌ 行、BLOCK:/check-confirm-order:
// 前缀行），未携带 clause id 且不命中豁免的即违规（GATE_CONTRACTS_REVERSE）。${…} 插值剥为 ◇ 后按静态文本比对。
function rejectionLiterals(src) {
  const out = new Set();
  const code = normText(src);
  const patterns = [
    /(?:reason|hint)\s*:\s*`([^`\n]*)`/g,
    /(?:reason|hint)\s*:\s*'([^'\n]*)'/g,
    /(?:reason|hint)\s*:\s*"([^"\n]*)"/g,
    /`([^`\n]*❌[^`\n]*)`/g,
    /'([^'\n]*❌[^'\n]*)'/g,
    /"([^"\n]*❌[^"\n]*)"/g,
    /[`'"](BLOCK: [^`\n]*)[`'"]/g,
    /[`'"](check-confirm-order: [^`\n]*)[`'"]/g,
  ];
  for (const re of patterns) {
    for (const m of code.matchAll(re)) {
      const text = m[1].replace(/\$\{[^}]*\}/g, '◇').trim();
      if (text.length >= 8) out.add(text);
    }
  }
  return [...out];
}

function main(argv) {
  let opts;
  try {
    opts = parseToolArgs(argv, {
      defaults: { root: null, json: false, 'write-matrix': false },
      booleans: ['json', 'write-matrix'],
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

  // 5 反向覆盖（批 2 起硬拦）：L1 执法脚本的拒绝文案须携带 clause id 或命中显式豁免
  //   （豁免登记于契约表 messageExemptions，受 review）；新增未登记拒绝语义即违规。
  //   夹具树缺脚本文件即静默跳过。
  const exemptions = contracts && Array.isArray(contracts.messageExemptions)
    ? contracts.messageExemptions
    : [];
  const candidates = [];
  for (const name of REJECTION_SCAN) {
    // 与判据校验同一解析顺序（scripts/ → hooks/）：check-confirm-order.mjs 交付在 hooks/。
    const file = judgeScriptFile(root, name.replace(/\.mjs$/, ''));
    let src = null;
    try { src = fs.readFileSync(file, 'utf8'); } catch { /* 缺文件跳过（夹具树） */ }
    if (src === null) continue;
    for (const literal of rejectionLiterals(src)) {
      if (CLAUSE_ID_IN_TEXT_RE.test(literal)) continue;
      const hit = exemptions.find((e) => e.script === name && literal.includes(e.match));
      if (hit) continue;
      candidates.push({ script: name, literal: literal.slice(0, 60) });
    }
  }
  for (const cand of candidates) {
    violations.push({ code: 'GATE_CONTRACTS_REVERSE', message: `${cand.script} 拒绝文案未挂条款 id 也未豁免：${cand.literal}——立条款或在契约表 messageExemptions 登记` });
  }

  // 6 矩阵渲染零漂移（批 3）：docs/workflow-contract-matrix.md 的标记区与契约表渲染结果逐块比对；
  //   --write-matrix 用渲染结果再生标记区（标记缺位须先手工置入，再生无从定位锚）。
  //   切片与重写一律在 LF 归一文本上做（渲染块自带末行换行，rest 首换行是重复行终止符，剥一个）。
  let matrixState = 'skipped';
  if (contracts) {
    // 渲染块以换行收尾；标记区比对止于 end 标记本体，两侧统一剥尾换行。
    const expected = normText(renderMatrixSection(contracts)).replace(/\n$/, '');
    const matrixFile = path.join(root, MATRIX_REL);
    let write = null;
    let docText = null;
    try { docText = fs.readFileSync(matrixFile, 'utf8'); } catch { /* 缺文件下方统一记违规 */ }
    if (docText === null) {
      violations.push({ code: 'GATE_CONTRACTS_MATRIX', message: `${MATRIX_REL} 缺失：契约矩阵渲染区无处核对——本检查面向 kit 树（目标项目无此文档）` });
      matrixState = 'missing';
    } else {
      const norm = normText(docText);
      const begin = norm.indexOf(MATRIX_BEGIN);
      const end = norm.indexOf(MATRIX_END);
      if (begin === -1 || end === -1 || end < begin) {
        violations.push({ code: 'GATE_CONTRACTS_MATRIX', message: `${MATRIX_REL} 渲染区标记缺位或错序——首次接入请手工置入标记对（对照 kit 树现有形态），之后用 --write-matrix 维护` });
        matrixState = 'no-markers';
      } else {
        const drifted = norm.slice(begin, end + MATRIX_END.length) !== expected;
        if (drifted && opts['write-matrix']) {
          write = norm.slice(0, begin)
            + renderMatrixSection(contracts)
            + norm.slice(end + MATRIX_END.length).replace(/^\n/, '');
        } else if (drifted) {
          violations.push({ code: 'GATE_CONTRACTS_MATRIX', message: `${MATRIX_REL} 渲染区与契约表漂移——改 l1-gate-contracts.json 后运行 node tools/gate-contracts-check.mjs --write-matrix` });
        }
        matrixState = 'ok';
      }
    }
    if (opts['write-matrix'] && write !== null) {
      try {
        fs.writeFileSync(matrixFile, write);
      } catch (err) {
        violations.push({ code: 'GATE_CONTRACTS_MATRIX', message: `${MATRIX_REL} --write-matrix 写入失败：${err.message}` });
      }
    }
  }

  const report = {
    ok: violations.length === 0,
    clauses: contracts ? contracts.clauses.length : 0,
    humanOnly: contracts ? contracts.humanOnly.length : 0,
    exemptions,
    violations,
    reverseCoverage: { unregistered: candidates.length },
    matrix: matrixState,
  };
  if (opts.json) {
    console.log(JSON.stringify(report));
  } else {
    for (const v of violations) console.error(`[gate-contracts] ✗ ${v.code}: ${v.message}`);
    if (report.ok) {
      console.error(`[gate-contracts] ✓ L1 门禁语义契约一致（条款 ${report.clauses} / humanOnly ${report.humanOnly} / 豁免 ${exemptions.length} / 反向覆盖未挂 0 / 矩阵零漂移）`);
    }
  }
  return report.ok ? 0 : 1;
}

process.exitCode = main(process.argv.slice(2));
