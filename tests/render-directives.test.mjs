// 条件块（flow-kit:if / flow-kit:endif）的纯函数单测：解析、应用、render 接线与调用方透传。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { buildVars, render, parseDirectives, applyDirectives } from '../src/render/tokens.mjs';
import { varsInputsFromManifest } from '../src/commands/replay.mjs';

const block = (terms, body) => [
  `<!-- flow-kit:if ${terms} -->`,
  ...body,
  '<!-- flow-kit:endif -->',
].join('\n');

test('无标记文本：render 输出与 token 替换逐字节一致', () => {
  const text = 'a {{projectName}} b\r\nc {{unknown}}\n';
  assert.equal(render(text, { projectName: 'demo', tier: 'standard', packs: [] }), 'a demo b\r\nc {{unknown}}\n');
  // 不带 tier / packs 的旧 vars 走默认值，输出同样不变。
  assert.equal(render(text, { projectName: 'demo' }), 'a demo b\r\nc {{unknown}}\n');
});

test('parseDirectives 返回闭区间行号与条件项', () => {
  const text = ['# 标题', '<!-- flow-kit:if pack=evolution tier=standard,enterprise -->', '内容', '<!-- flow-kit:endif -->'].join('\n');
  const { errors, ranges } = parseDirectives(text);
  assert.deepEqual(errors, []);
  assert.deepEqual(ranges, [{
    start: 2,
    end: 4,
    terms: [
      { kind: 'pack', values: ['evolution'] },
      { kind: 'tier', values: ['standard', 'enterprise'] },
    ],
  }]);
});

test('pack=evolution：packs 含 / 不含时保留 / 剔除，标记行都不出现', () => {
  const text = ['前', block('pack=evolution', ['进化包内容']), '后'].join('\n');
  assert.equal(applyDirectives(text, { tier: 'standard', packs: ['evolution'] }), ['前', '进化包内容', '后'].join('\n'));
  assert.equal(applyDirectives(text, { tier: 'standard', packs: [] }), ['前', '后'].join('\n'));
  // render 走同一条路径。
  assert.equal(render(text, { tier: 'standard', packs: ['evolution'] }), ['前', '进化包内容', '后'].join('\n'));
});

test('tier=standard,enterprise：只有列表内档位保留内容', () => {
  const text = block('tier=standard,enterprise', ['仅标准 / 企业档']);
  assert.equal(applyDirectives(text, { tier: 'lean', packs: [] }), '');
  assert.equal(applyDirectives(text, { tier: 'standard', packs: [] }), '仅标准 / 企业档');
  assert.equal(applyDirectives(text, { tier: 'enterprise', packs: [] }), '仅标准 / 企业档');
});

test('多个 TERM 之间是“且”：pack=audit tier=standard', () => {
  const text = block('pack=audit tier=standard', ['审计且标准档']);
  assert.equal(applyDirectives(text, { tier: 'standard', packs: ['audit'] }), '审计且标准档');
  assert.equal(applyDirectives(text, { tier: 'standard', packs: [] }), '');
  assert.equal(applyDirectives(text, { tier: 'enterprise', packs: ['audit'] }), '');
  assert.equal(applyDirectives(text, { tier: 'enterprise', packs: [] }), '');
});

test('标记夹在 Markdown 表格两行之间时表格行保持连续', () => {
  const text = ['| a | b |', block('pack=wiki', ['| c | d |']), '| e | f |'].join('\n');
  assert.equal(applyDirectives(text, { tier: 'standard', packs: ['wiki'] }), ['| a | b |', '| c | d |', '| e | f |'].join('\n'));
  assert.equal(applyDirectives(text, { tier: 'standard', packs: [] }), ['| a | b |', '| e | f |'].join('\n'));
});

test('错误场景：parseDirectives 报错，applyDirectives 原样返回', () => {
  const cases = [
    ['标记行同一行有其他内容', `前言 <!-- flow-kit:if pack=wiki -->\n内容\n<!-- flow-kit:endif -->`],
    ['标记行后有其他内容', `<!-- flow-kit:if pack=wiki --> 前言\n内容\n<!-- flow-kit:endif -->`],
    ['未闭合', '<!-- flow-kit:if pack=wiki -->\n内容'],
    ['多余 endif', '内容\n<!-- flow-kit:endif -->'],
    ['嵌套', '<!-- flow-kit:if pack=wiki -->\n<!-- flow-kit:if pack=audit -->\n内容\n<!-- flow-kit:endif -->'],
    ['未知 TERM', block('host=claude', ['内容'])],
    ['非法 pack 值', block('pack=unknown', ['内容'])],
    ['非法 tier 值', block('tier=foo', ['内容'])],
    ['tier 列表含非法值', block('tier=standard,foo', ['内容'])],
  ];
  for (const [name, text] of cases) {
    const { errors } = parseDirectives(text);
    assert.ok(errors.length > 0, `${name}：应报错`);
    assert.equal(applyDirectives(text, { tier: 'standard', packs: ['wiki', 'audit'] }), text, `${name}：应原样返回`);
  }
  assert.ok(parseDirectives(cases[4][1]).errors.some((e) => e.includes('嵌套')), '嵌套应报出对应错误');
  assert.ok(parseDirectives(cases[6][1]).errors.some((e) => e.includes('pack')), '非法 pack 应报出对应错误');
  assert.ok(parseDirectives(cases[7][1]).errors.some((e) => e.includes('tier')), '非法 tier 应报出对应错误');
});

test('buildVars 返回去重后的 packs', () => {
  const base = { target: path.join(os.tmpdir(), 'flow-kit-directives-vars'), stack: 'empty', language: 'zh-CN', hosts: [], kitVersion: '1.0.0' };
  assert.deepEqual(buildVars({ ...base, packs: ['wiki', 'wiki', 'audit'] }).packs, ['wiki', 'audit']);
  assert.deepEqual(buildVars(base).packs, []);
});

test('varsInputsFromManifest 从 manifest 带出 packs，缺失时为空数组', () => {
  const target = path.join(os.tmpdir(), 'flow-kit-directives-replay');
  const args = { target, manifest: {}, hosts: [], lang: 'zh-CN', kitVersion: '1.0.0' };
  assert.deepEqual(varsInputsFromManifest({ ...args, manifest: { packs: ['wiki', 'evolution'] } }).packs, ['wiki', 'evolution']);
  assert.deepEqual(varsInputsFromManifest(args).packs, []);
});
