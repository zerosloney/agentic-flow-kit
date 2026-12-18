// gate-contract-matrix — 从 l1-gate-contracts.json 渲染 docs/workflow-contract-matrix.md 的
// 「L1 关单语义契约」机器渲染区（BACKLOG #83 批 3）。纯渲染、无 IO：读取与 --check 零漂移核对
// 由 tools/gate-contracts-check.mjs 调用（校验 6），本模块保持可单测、无副作用。
// 渲染区以 begin/end 标记对包裹，整块与契约表逐字节对应（CRLF 归一后比对）；手改渲染区即 CI 红，
// 改契约表后运行 `node tools/gate-contracts-check.mjs --write-matrix` 再生。
export const MATRIX_REL = 'docs/workflow-contract-matrix.md';
export const MATRIX_BEGIN = '<!-- gate-contracts:begin -->';
export const MATRIX_END = '<!-- gate-contracts:end -->';

// 表格单元格转义：竖线会断列，换行不存在于受检字段但兜底替换。
function esc(text) {
  return String(text).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

// docRefs 收敛成人读锚列表：同路径 zh+en 合并标注。
function docRefSummary(refs) {
  const byPath = new Map();
  for (const ref of refs) {
    const lang = ref.lang === 'en' ? 2 : 1;
    byPath.set(ref.path, (byPath.get(ref.path) || 0) | lang);
  }
  return [...byPath]
    .map(([p, v]) => (v === 3 ? `\`${p}\`（zh+en）` : v === 2 ? `\`${p}\`（en）` : `\`${p}\``))
    .join('、');
}

// 渲染机器区整块（含首尾标记）。输入为 loadGateContracts 的返回值；输出 LF、无时间戳（确定性）。
export function renderMatrixSection(contracts) {
  const lines = [];
  lines.push(MATRIX_BEGIN);
  lines.push('> 机器渲染区：由 `tools/gate-contracts-check.mjs` 从 `templates/engine/.agents/config/l1-gate-contracts.json` 渲染；改契约表后运行 `node tools/gate-contracts-check.mjs --write-matrix` 再生本节，手改即 CI 红（`npm run gate-contracts:check` 零漂移核对）。');
  lines.push('');
  lines.push('### hard 条款');
  lines.push('');
  lines.push('| 条款 | 主张 | 机器判据 | 文档锚 | 负例测试 |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const c of contracts.clauses) {
    const judge = c.anchor ? `${c.judge}（policy 锚 ${c.anchor}）` : c.judge;
    lines.push(`| ${c.id} | ${esc(c.claim)} | \`${judge}\` | ${docRefSummary(c.docRefs)} | \`${c.negTest.file}\` \`${c.negTest.case}\` |`);
  }
  lines.push('');
  lines.push('### humanOnly（暂不立硬条款，人工复核）');
  lines.push('');
  lines.push('| 条款 | 主张 | 复核期 |');
  lines.push('| --- | --- | --- |');
  for (const h of contracts.humanOnly) {
    lines.push(`| ${h.id} | ${esc(h.claim)} | ${h.reviewBy} |`);
  }
  lines.push('');
  const n = Array.isArray(contracts.messageExemptions) ? contracts.messageExemptions.length : 0;
  lines.push(`> 存量豁免登记：${n} 条 messageExemptions（分组原因见契约表；新语义应立条款而非扩豁免）。`);
  lines.push(MATRIX_END);
  return `${lines.join('\n')}\n`;
}
