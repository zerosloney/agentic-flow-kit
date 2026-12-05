// gen-verify-evidence CLI 行为（BACKLOG #63）：--help / -h 只打印用法，exit 0，不生成也不改动凭证。
// 独立成文件：既有 tests/verify-dirty-tree.test.mjs 专测 BACKLOG 34 脏树渲染口径，
// confirm-doc-tasks-path.test.mjs 由并行改动占用；参数处理测试与两者主题都不重合。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GEN = path.join(KIT, 'templates', 'engine', '.agents', 'scripts', 'gen-verify-evidence.mjs');
const OUT_REL = path.join('workflow', 'verify-evidence.md');

function runHelp(dir, flag) {
  return spawnSync(process.execPath, [GEN, flag, '--root', dir], { encoding: 'utf8' });
}

test('--help / -h：打印用法、exit 0、不生成也不改动凭证文件', () => {
  for (const flag of ['--help', '-h']) {
    // 有台账、无凭证文件 → 正常跑会生成；--help 下不得创建。
    const fresh = makeTmp('fk-gen-help-');
    fs.mkdirSync(path.join(fresh, '.agents'), { recursive: true });
    fs.writeFileSync(path.join(fresh, '.agents', 'verifications.jsonl'),
      `${JSON.stringify({ ts: '2026-11-18T00:00:00.000Z', exitCode: 0, suite: 'all-gates', headShort: 'aaaaaaa', gates: 22 })}\n`);
    const r = runHelp(fresh, flag);
    assert.equal(r.status, 0, `${flag}: ${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /用法/);
    assert.equal(fs.existsSync(path.join(fresh, OUT_REL)), false, `${flag} 不应生成凭证文件`);

    // 已有凭证文件 → 内容必须一字不变。
    const existing = makeTmp('fk-gen-help-');
    fs.mkdirSync(path.join(existing, 'workflow'), { recursive: true });
    fs.writeFileSync(path.join(existing, OUT_REL), 'SENTINEL\n');
    const r2 = runHelp(existing, flag);
    assert.equal(r2.status, 0, `${flag}: ${r2.stdout}${r2.stderr}`);
    assert.equal(fs.readFileSync(path.join(existing, OUT_REL), 'utf8').replace(/\r\n/g, '\n'), 'SENTINEL\n');
  }
});
