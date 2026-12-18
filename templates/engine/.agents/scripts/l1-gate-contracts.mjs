// l1-gate-contracts 读取器——.agents/config/l1-gate-contracts.json 单源（2026-12-17 gate-contracts，BACKLOG #83）
// 语义：L1 关单门禁的「文档逐字声明 ↔ 机器判据 ↔ 负例测试」三向绑定表；humanOnly 为给不出机器
//   判据的纯人工纪律条款（显式列出，不假装机器化）。本文件只做结构校验——判据存在 / 文本锚 /
//   负例覆盖 / 反向覆盖由 tools/gate-contracts-check.mjs（kit CI）执行。
// 消费方：tools/gate-contracts-check.mjs（kit CI 三向核对）。口径同 workflow-enums.mjs：fail-loud
//   无 fallback，缺文件 / 坏 JSON / 缺键 / 重复 id 直接抛错崩得可见；禁止任何消费方再抄一份条款字面量。
// 字段契约（$schema l1-gate-contracts@1）：
//   clauses[]：id（L1-<域大写>-<两位序号>，全局唯一）/ claim（人读一句）/ docRefs[]（path＝目标树内
//     路径；lang:"en" → kit locales/en/overrides/ 下同路径；excerpt＝该文件内逐字存在的锚句，两侧
//     任一被单独改动即 CI 红）/ judge（`脚本名.符号`，与 mechanism-registry 符号引用同写法）/
//     negTest{file,case}（kit 测试文件 + 用例名须携带的 clause id）/ anchor（可选：policy.mjs POLICIES
//     键，门的激活锚）/ strength（v1 仅 "hard"）。
//   humanOnly[]：id（L1-HUM-<两位序号>）/ claim / reviewBy（裁决期限 YYYY-MM 或 YYYY-QN）。
//   messageExemptions[]（可选，批 2 起）：{script, match, reason}——反向覆盖的显式豁免登记。
//     判定：候选字面量静态文本 includes(match) 即豁免；match 为分组前缀（≥6 字）可一族多句。
//     豁免本身受 review：新语义应立条款而非扩豁免；语义族判据另有登记（机制台账）时豁免 reason 点名。
import { readJsonSync } from './json-file.mjs';

const SCHEMA_ID = 'l1-gate-contracts@1';
const CLAUSE_ID_RE = /^L1-[A-Z]+-\d{2}$/;
const HUMAN_ID_RE = /^L1-HUM-\d{2}$/;
const JUDGE_RE = /^[a-z0-9-]+\.[A-Za-z_$][A-Za-z0-9_$]*$/;
const REVIEW_BY_RE = /^20\d{2}-(Q[1-4]|0[1-9]|1[0-2])$/;
const STRENGTHS = ['hard'];

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

// validateGateContracts(obj)：结构闭集校验，非法即抛错（单源纪律：调用方不得各自再校验一遍）。
export function validateGateContracts(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('l1-gate-contracts 须为 JSON 对象');
  }
  if (obj.$schema !== SCHEMA_ID) {
    throw new Error(`l1-gate-contracts.$schema 须为 "${SCHEMA_ID}"`);
  }
  if (obj.version !== 1) throw new Error('l1-gate-contracts.version 须为 1');
  if (!Array.isArray(obj.clauses) || obj.clauses.length === 0) {
    throw new Error('l1-gate-contracts.clauses 须为非空数组');
  }
  if (!Array.isArray(obj.humanOnly)) {
    throw new Error('l1-gate-contracts.humanOnly 须为数组（可为空）');
  }
  const ids = new Set();
  for (const [i, c] of obj.clauses.entries()) {
    const at = `clauses[${i}]`;
    if (!c || typeof c !== 'object') throw new Error(`${at} 须为对象`);
    if (!isNonEmptyString(c.id) || !CLAUSE_ID_RE.test(c.id)) {
      throw new Error(`${at}.id 须形如 L1-<域>-<两位序号>`);
    }
    if (ids.has(c.id)) throw new Error(`条款 id 重复: ${c.id}`);
    ids.add(c.id);
    if (!isNonEmptyString(c.claim)) throw new Error(`${at}(${c.id}).claim 不能为空`);
    if (!Array.isArray(c.docRefs) || c.docRefs.length === 0) {
      throw new Error(`${at}(${c.id}).docRefs 须为非空数组`);
    }
    c.docRefs.forEach((ref, j) => {
      const rat = `${at}(${c.id}).docRefs[${j}]`;
      if (!ref || typeof ref !== 'object') throw new Error(`${rat} 须为对象`);
      if (!isNonEmptyString(ref.path) || ref.path.includes('\\')) {
        throw new Error(`${rat}.path 须为 / 分隔的目标树内相对路径`);
      }
      if (ref.lang !== undefined && ref.lang !== 'en') {
        throw new Error(`${rat}.lang 仅支持 "en"（缺省＝zh 交付面）`);
      }
      if (!isNonEmptyString(ref.excerpt) || ref.excerpt.trim().length < 8) {
        throw new Error(`${rat}.excerpt 须为 ≥8 字的逐字锚句`);
      }
    });
    if (!isNonEmptyString(c.judge) || !JUDGE_RE.test(c.judge)) {
      throw new Error(`${at}(${c.id}).judge 须形如 脚本名.符号`);
    }
    if (!c.negTest || typeof c.negTest !== 'object'
      || !isNonEmptyString(c.negTest.file) || !isNonEmptyString(c.negTest.case)) {
      throw new Error(`${at}(${c.id}).negTest 须含 file 与 case`);
    }
    if (c.anchor !== undefined && !isNonEmptyString(c.anchor)) {
      throw new Error(`${at}(${c.id}).anchor 须为非空 policy 键或省略`);
    }
    if (c.strength !== 'hard') {
      throw new Error(`${at}(${c.id}).strength 须为 ${STRENGTHS.join('/')}`);
    }
  }
  if (obj.messageExemptions !== undefined) {
    if (!Array.isArray(obj.messageExemptions)) {
      throw new Error('l1-gate-contracts.messageExemptions 须为数组（可为空）');
    }
    for (const [i, e] of obj.messageExemptions.entries()) {
      const at = `messageExemptions[${i}]`;
      if (!e || typeof e !== 'object') throw new Error(`${at} 须为对象`);
      if (!isNonEmptyString(e.script) || !/\.mjs$/.test(e.script)) {
        throw new Error(`${at}.script 须为脚本文件名（.mjs 结尾）`);
      }
      if (!isNonEmptyString(e.match) || e.match.trim().length < 6) {
        throw new Error(`${at}.match 须为 ≥6 字的分组前缀`);
      }
      if (!isNonEmptyString(e.reason)) throw new Error(`${at}.reason 不能为空`);
    }
  }
  for (const [i, h] of obj.humanOnly.entries()) {
    const at = `humanOnly[${i}]`;
    if (!h || typeof h !== 'object') throw new Error(`${at} 须为对象`);
    if (!isNonEmptyString(h.id) || !HUMAN_ID_RE.test(h.id)) {
      throw new Error(`${at}.id 须形如 L1-HUM-<两位序号>`);
    }
    if (ids.has(h.id)) throw new Error(`条款 id 重复: ${h.id}`);
    ids.add(h.id);
    if (!isNonEmptyString(h.claim)) throw new Error(`${at}(${h.id}).claim 不能为空`);
    if (!isNonEmptyString(h.reviewBy) || !REVIEW_BY_RE.test(h.reviewBy)) {
      throw new Error(`${at}(${h.id}).reviewBy 须形如 YYYY-MM 或 YYYY-QN`);
    }
  }
  return obj;
}

// loadGateContracts(file)：读盘 + 校验，一步到位（fail-loud；坏 JSON 由 readJsonSync 统一口径报错）。
export function loadGateContracts(file) {
  return validateGateContracts(readJsonSync(file));
}
