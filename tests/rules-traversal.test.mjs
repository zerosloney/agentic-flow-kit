// rules-traversal — 越界防御（rules-traversal）：when / 目标路径不得越出 root，含 `..` 段的 glob 不扫描。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';
import { resolveTargets, whenSatisfied } from '../src/rules/evaluate.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

// base 下建 proj（root）与 root 外文件；base 注册给 helper 清理。
function makeRoot() {
  const base = makeTmp('rules-trav-');
  const root = path.join(base, 'proj');
  fs.mkdirSync(path.join(root, 'sub', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(root, 'a.js'), 'a;\n');
  fs.writeFileSync(path.join(root, 'sub', 'b.js'), 'b;\n');
  fs.writeFileSync(path.join(root, 'sub', 'deep', 'c.js'), 'c;\n');
  fs.writeFileSync(path.join(base, 'Makefile'), 'outside;\n');
  fs.writeFileSync(path.join(base, 'outside.js'), 'outside;\n');
  return { base, root };
}

test('when 路径越界不启用：../Makefile 存在于 root 外也返回 false', () => {
  const { root } = makeRoot();
  assert.equal(whenSatisfied(['../Makefile'], root), false);
  assert.equal(whenSatisfied(['..\\Makefile'], root), false, 'Windows 分隔符同样越界');
});

test('when 含 .. 段的 glob 不启用（../** 不扫父目录）', () => {
  const { root } = makeRoot();
  assert.equal(whenSatisfied(['../**'], root), false);
  assert.equal(whenSatisfied(['sub/../../**'], root), false);
});

test('when 正常路径 / glob 不受影响', () => {
  const { root } = makeRoot();
  assert.equal(whenSatisfied(['sub/b.js'], root), true);
  assert.equal(whenSatisfied(['sub/**/*.js'], root), true);
  assert.equal(whenSatisfied(['missing.js'], root), false);
});

test('resolveTargets：越界目标跳过不扫描（glob ../** 与 ../Makefile 都为空）', () => {
  const { root } = makeRoot();
  assert.deepEqual(resolveTargets(root, ['../**'], []), []);
  assert.deepEqual(resolveTargets(root, ['..\\**'], []), []);
  assert.deepEqual(resolveTargets(root, ['../Makefile'], []), []);
  assert.deepEqual(resolveTargets(root, ['sub/../../**'], []), []);
});

test('resolveTargets：root 内正常解析不变', () => {
  const { root } = makeRoot();
  assert.deepEqual(resolveTargets(root, ['sub'], ['.js']), ['sub/b.js', 'sub/deep/c.js']);
  assert.deepEqual(resolveTargets(root, ['*.js'], []), ['a.js']);
  assert.deepEqual(resolveTargets(root, ['sub/**/*.js'], []), ['sub/b.js', 'sub/deep/c.js']);
});
