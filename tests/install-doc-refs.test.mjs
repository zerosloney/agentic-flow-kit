// 新装树文档零悬空守卫（BACKLOG #52）：
// 每个 profile × zh/en 真装一次（临时目录 git init + FLOW_KIT_TEST=1），扫描装出的
// AGENTS.md、.agents/notes/*.md、.agents/config/principles.md：
// 1) 形如 `runtime-env.md` §N / §N.M 的章节引用，必须在装户的 runtime-env.md 里真实存在；
//    runtime-env.md 自身的裸 §N 自引用同样校验。
// 2) 反引号内以 tests/ 开头的仓库相对路径，必须在装户树里真实存在。
//    通配 / 目录形式（如 process-order-rule.md 的 tests/**/*.cs 产品测试 glob）跳过：
//    它们是规则描述而非可落实的装户文件。
// 3) 文档里每一处 git-merge-jsonl 都不得带 .mjs；驱动串的值必须与门禁期望值逐字相等
//    （期望值从 check-local-gates.mjs 的常量读取，不另抄字面量）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';
import { STACK_ORDER } from '../src/install/stack-registry.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');

function freshInstall(stack, lang) {
  const dir = makeTmp(`fk-docrefs-${stack}-${lang}-`);
  const git = spawnSync('git', ['init', '-q'], { cwd: dir, encoding: 'utf8' });
  assert.equal(git.status, 0, `git init failed in ${dir}: ${git.stderr}`);
  const r = spawnSync(process.execPath, [BIN, 'install', '--agent', 'claude', '--stack', stack, '--lang', lang, '--target', '.'], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
  });
  assert.equal(r.status, 0, `${stack}/${lang} install failed: ${(r.stderr || r.stdout).slice(0, 500)}`);
  return dir;
}

const SECTION_HEADING = /^#{2,4}\s+(\d+(?:\.\d+)?[a-z]?)[.、\s]/gm;

function sectionsOf(markdown) {
  return new Set([...markdown.matchAll(SECTION_HEADING)].map((m) => m[1]));
}

function runtimeEnvRefs(text) {
  return [...text.matchAll(/runtime-env\.md`?\s*[（(]?§\s*(\d+(?:\.\d+)?[a-z]?)/g)].map((m) => m[1]);
}

function bareRefs(text) {
  return [...text.matchAll(/§\s*(\d+(?:\.\d+)?[a-z]?)/g)].map((m) => m[1]);
}

function testsPaths(text) {
  return [...text.matchAll(/`(tests\/[^`]+)`/g)]
    .map((m) => m[1])
    .filter((rel) => !rel.includes('*') && !rel.endsWith('/'));
}

const readDoc = (root, rel) => fs.readFileSync(path.join(root, ...rel.split('/')), 'utf8');

test('fresh install docs have no dangling refs and use the canonical jsonl-union driver', () => {
  const gateSrc = fs.readFileSync(path.join(KIT, 'templates', 'engine', '.agents', 'scripts', 'check-local-gates.mjs'), 'utf8');
  const canonicalDriver = /const expectedJsonlDriver = '([^']+)';/.exec(gateSrc)?.[1];
  assert.ok(canonicalDriver, 'expectedJsonlDriver constant not found in check-local-gates.mjs');
  const problems = [];
  for (const stack of STACK_ORDER) {
    for (const lang of ['zh-CN', 'en']) {
      const root = freshInstall(stack, lang);
      const docs = ['AGENTS.md', '.agents/config/principles.md'];
      const notesDir = path.join(root, '.agents', 'notes');
      for (const name of fs.readdirSync(notesDir)) {
        if (name.endsWith('.md')) docs.push(`.agents/notes/${name}`);
      }
      const sections = sectionsOf(readDoc(root, '.agents/notes/runtime-env.md'));
      for (const rel of docs) {
        const text = readDoc(root, rel);
        for (const section of runtimeEnvRefs(text)) {
          if (!sections.has(section)) problems.push(`${stack}/${lang} ${rel}: runtime-env.md §${section} 不存在`);
        }
        if (rel === '.agents/notes/runtime-env.md') {
          for (const section of bareRefs(text)) {
            if (!sections.has(section)) problems.push(`${stack}/${lang} ${rel}: 自引用 §${section} 不存在`);
          }
        }
        for (const testPath of testsPaths(text)) {
          if (!fs.existsSync(path.join(root, ...testPath.split('/')))) {
            problems.push(`${stack}/${lang} ${rel}: tests 路径 ${testPath} 在装户树不存在`);
          }
        }
        for (const line of text.split(/\r?\n/)) {
          if (!line.includes('git-merge-jsonl')) continue;
          if (line.includes('git-merge-jsonl.mjs')) {
            problems.push(`${stack}/${lang} ${rel}: 仍含旧 .mjs 驱动写法: ${line.trim()}`);
          }
          const driver = /git config merge\.jsonl-union\.driver "([^"]+)"/.exec(line);
          if (driver && driver[1] !== canonicalDriver) {
            problems.push(`${stack}/${lang} ${rel}: 驱动串 ${driver[1]} != ${canonicalDriver}`);
          }
        }
      }
    }
  }
  assert.deepEqual(problems, []);
});
