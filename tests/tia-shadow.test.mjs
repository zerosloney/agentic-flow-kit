// tia-shadow.test.mjs — 影子对比工具的行为测试。
// 夹具仓库全部使用真实可运行的 ESM：一个测试静态 import、一个测试用 spawnSync 拉起子进程，
// 覆盖「静态有边」「子进程执行了静态图看不到的文件」两类场景；静态图通过注入的索引替身提供，
// 因此本测试不依赖 templates/engine 下的引擎脚本。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { makeTmp } from "./helpers/tmp.mjs";
import {
  collectExecutionMap,
  compareWithStatic,
  main,
  parseCoverageDirectory,
  runTests,
} from "../tools/tia-shadow.mjs";

const TOOL_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "tools",
  "tia-shadow.mjs",
);

function write(root, rel, text) {
  const target = path.join(root, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text, "utf8");
}

/** 最小夹具：静态依赖、共享模块、子进程脚本各自独立，便于精确断言执行集。 */
function makeFixture() {
  const root = makeTmp("flow-kit-tia-shadow-fx-");
  write(root, "src/static-dep.mjs", "export function sum(a, b) {\n  return a + b;\n}\n");
  write(root, "src/shared.mjs", "export const shared = 1;\n");
  write(root, "src/child-dep.mjs", 'export const childValue = "child";\n');
  write(root, "src/ghost.mjs", 'export const ghost = "ghost";\n');
  write(
    root,
    "scripts/child-main.mjs",
    [
      'import { childValue } from "../src/child-dep.mjs";',
      'import "../src/ghost.mjs";',
      "console.log(childValue);",
      "",
    ].join("\n"),
  );
  write(
    root,
    "tests/static.test.mjs",
    [
      'import { test } from "node:test";',
      'import assert from "node:assert/strict";',
      'import { sum } from "../src/static-dep.mjs";',
      "",
      'test("static edge", () => {',
      "  assert.equal(sum(1, 2), 3);",
      "});",
      "",
    ].join("\n"),
  );
  write(
    root,
    "tests/child.test.mjs",
    [
      'import { test } from "node:test";',
      'import assert from "node:assert/strict";',
      'import path from "node:path";',
      'import { spawnSync } from "node:child_process";',
      'import { fileURLToPath } from "node:url";',
      "",
      'const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");',
      "",
      'test("child process", () => {',
      '  const result = spawnSync(process.execPath, [path.join(root, "scripts", "child-main.mjs")], {',
      "    cwd: root,",
      '    encoding: "utf8",',
      "  });",
      "  assert.equal(result.status, 0, result.stderr);",
      '  assert.equal(result.stdout.trim(), "child");',
      "});",
      "",
    ].join("\n"),
  );
  write(
    root,
    "tests/failing.test.mjs",
    [
      'import { test } from "node:test";',
      'import assert from "node:assert/strict";',
      'import { shared } from "../src/shared.mjs";',
      "",
      'test("fails on purpose", () => {',
      "  assert.equal(shared, 1);",
      '  assert.fail("intentional failure");',
      "});",
      "",
    ].join("\n"),
  );
  return root;
}

const KNOWN_FILES = new Set(["src/static-dep.mjs", "src/shared.mjs", "src/child-dep.mjs"]);

/** 静态索引替身：static/shared 有测试边；child-dep 在图里但无测试边；其余文件不在图里。 */
function fakeStaticIndex() {
  const selects = new Map([
    ["src/static-dep.mjs", new Set(["tests/static.test.mjs"])],
    ["src/shared.mjs", new Set(["tests/failing.test.mjs"])],
    ["src/child-dep.mjs", new Set()],
  ]);
  return {
    hasNode: (file) => KNOWN_FILES.has(file),
    impactedTests: (file) => selects.get(file) ?? new Set(),
  };
}

test("parseCoverageDirectory 只保留仓库内、非测试自身、非 node_modules、非内联脚本的文件", () => {
  const root = makeTmp("flow-kit-tia-shadow-cov-");
  const coverageDir = path.join(root, "coverage");
  fs.mkdirSync(coverageDir, { recursive: true });
  const urls = [
    pathToFileURL(path.join(root, "src", "a.mjs")).href,
    pathToFileURL(path.join(root, "tests", "a.test.mjs")).href,
    pathToFileURL(path.join(root, "node_modules", "dep", "index.mjs")).href,
    pathToFileURL(path.join(path.dirname(root), "outside.mjs")).href,
    pathToFileURL(path.join(root, "[eval1]")).href,
    "node:fs",
  ];
  fs.writeFileSync(
    path.join(coverageDir, "coverage-1.json"),
    JSON.stringify({ result: urls.map((url) => ({ url })) }),
    "utf8",
  );
  fs.writeFileSync(path.join(coverageDir, "not-json.txt"), "ignored", "utf8");

  const files = parseCoverageDirectory(coverageDir, root, "tests/a.test.mjs");
  assert.deepEqual([...files], ["src/a.mjs"]);
});

test("compareWithStatic 计算 pairs / misses / missRate / verdict / byFile 分类", () => {
  const alwaysCovered = {
    hasNode: () => true,
    impactedTests: () => new Set(["tests/a.test.mjs"]),
  };
  const zero = compareWithStatic(
    new Map([["tests/a.test.mjs", new Set(["src/a.mjs"])]]),
    alwaysCovered,
  );
  assert.equal(zero.pairs, 1);
  assert.equal(zero.misses, 0);
  assert.equal(zero.missRate, 0);
  assert.equal(zero.verdict, "zero-miss");
  assert.equal(zero.byFile[0].category, "covered");

  const partial = compareWithStatic(
    new Map([["tests/a.test.mjs", new Set(["src/a.mjs", "src/b.mjs"])]]),
    {
      hasNode: (file) => file === "src/a.mjs",
      impactedTests: () => new Set(["tests/a.test.mjs"]),
    },
  );
  assert.equal(partial.pairs, 2);
  assert.equal(partial.misses, 1);
  assert.equal(partial.missRate, 0.5);
  assert.equal(partial.verdict, "misses");
  assert.deepEqual(partial.missList, [
    { test: "tests/a.test.mjs", file: "src/b.mjs", category: "unmapped" },
  ]);
  assert.deepEqual(partial.byFile[0], {
    file: "src/b.mjs",
    executedBy: 1,
    staticSelects: 0,
    misses: 1,
    category: "unmapped",
  });

  const empty = compareWithStatic(new Map(), alwaysCovered);
  assert.equal(empty.pairs, 0);
  assert.equal(empty.missRate, 0);
  assert.equal(empty.verdict, "zero-miss");
});

test("runTests 按测试隔离覆盖目录并正确归因执行文件", async () => {
  const root = makeFixture();
  const coverageRoot = path.join(makeTmp("flow-kit-tia-shadow-run-"), "coverage");
  const results = await runTests({
    root,
    testFiles: ["tests/child.test.mjs", "tests/static.test.mjs"],
    coverageRoot,
    concurrency: 2,
  });

  assert.equal(results.length, 2);
  assert.deepEqual(
    results.map((run) => run.test),
    ["tests/child.test.mjs", "tests/static.test.mjs"],
  );
  for (const run of results) assert.equal(run.exitCode, 0);
  assert.equal(new Set(results.map((run) => run.coverageDir)).size, 2);

  const byTest = collectExecutionMap(results, root);
  const staticFiles = byTest.get("tests/static.test.mjs");
  assert.ok(staticFiles.has("src/static-dep.mjs"));
  assert.ok(!staticFiles.has("tests/static.test.mjs"), "测试文件自身应被排除");
  assert.ok(!staticFiles.has("scripts/child-main.mjs"), "不同测试的覆盖不应串味");

  const childFiles = byTest.get("tests/child.test.mjs");
  assert.ok(childFiles.has("scripts/child-main.mjs"));
  assert.ok(childFiles.has("src/child-dep.mjs"));
  assert.ok(childFiles.has("src/ghost.mjs"));
});

test("main 写出契约报告：静态有边不算漏测，子进程文件记为漏测", async () => {
  const root = makeFixture();
  const outRoot = makeTmp("flow-kit-tia-shadow-out-");
  const out = path.join(outRoot, "report.json");
  const coverageRoot = path.join(outRoot, "coverage");

  const code = await main(
    ["--out", out, "--coverage-root", coverageRoot, "--concurrency", "2", "--root", root],
    { loadStaticIndex: async () => fakeStaticIndex() },
  );
  assert.equal(code, 0);

  const raw = fs.readFileSync(out, "utf8");
  assert.ok(raw.endsWith("\n"), "报告应以换行结尾");
  const report = JSON.parse(raw);

  assert.deepEqual(Object.keys(report).sort(), [
    "byFile",
    "fails",
    "generatedAt",
    "misses",
    "noCoverage",
    "node",
    "root",
    "schema",
    "summary",
  ]);
  assert.equal(report.schema, 1);
  assert.equal(report.node, process.version);
  assert.equal(report.root, root);
  assert.match(report.generatedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(Object.keys(report.summary).sort(), [
    "filesExecuted",
    "missRate",
    "misses",
    "pairs",
    "testsFailed",
    "testsRun",
    "testsWithoutCoverage",
    "unmappedFiles",
    "verdict",
  ]);
  assert.deepEqual(report.summary, {
    testsRun: 3,
    testsFailed: 1,
    testsWithoutCoverage: 0,
    filesExecuted: 5,
    pairs: 5,
    misses: 3,
    missRate: 0.6,
    unmappedFiles: 2,
    verdict: "misses",
  });
  assert.deepEqual(report.fails, [{ test: "tests/failing.test.mjs", exitCode: 1 }]);
  assert.deepEqual(report.noCoverage, []);

  // 静态有边的 (T, F) 不报漏测；只有子进程执行的三个文件被报出。
  assert.deepEqual(report.misses, [
    { test: "tests/child.test.mjs", file: "scripts/child-main.mjs", category: "unmapped" },
    { test: "tests/child.test.mjs", file: "src/child-dep.mjs", category: "no-static-edge" },
    { test: "tests/child.test.mjs", file: "src/ghost.mjs", category: "unmapped" },
  ]);
  assert.deepEqual(report.byFile, [
    {
      file: "scripts/child-main.mjs",
      executedBy: 1,
      staticSelects: 0,
      misses: 1,
      category: "unmapped",
    },
    {
      file: "src/child-dep.mjs",
      executedBy: 1,
      staticSelects: 0,
      misses: 1,
      category: "no-static-edge",
    },
    {
      file: "src/ghost.mjs",
      executedBy: 1,
      staticSelects: 0,
      misses: 1,
      category: "unmapped",
    },
    {
      file: "src/shared.mjs",
      executedBy: 1,
      staticSelects: 1,
      misses: 0,
      category: "covered",
    },
    {
      file: "src/static-dep.mjs",
      executedBy: 1,
      staticSelects: 1,
      misses: 0,
      category: "covered",
    },
  ]);
});

test("main 将无覆盖测试写入 noCoverage，仍 exit 0", async () => {
  const root = makeFixture();
  const outRoot = makeTmp("flow-kit-tia-shadow-nocov-");
  const coveredDir = path.join(outRoot, "covered");
  const emptyChildDir = path.join(outRoot, "empty-child");
  const emptyFailDir = path.join(outRoot, "empty-fail");
  fs.mkdirSync(coveredDir, { recursive: true });
  fs.mkdirSync(emptyChildDir, { recursive: true });
  fs.mkdirSync(emptyFailDir, { recursive: true });
  fs.writeFileSync(
    path.join(coveredDir, "coverage-1.json"),
    JSON.stringify({
      result: [
        { url: pathToFileURL(path.join(root, "src/static-dep.mjs")).href },
        { url: pathToFileURL(path.join(root, "tests/static.test.mjs")).href },
      ],
    }),
    "utf8",
  );

  const out = path.join(outRoot, "report.json");
  const code = await main(
    ["--out", out, "--coverage-root", path.join(outRoot, "ignored"), "--root", root],
    {
      loadStaticIndex: async () => fakeStaticIndex(),
      // 注入两条空覆盖目录，模拟测试子进程启动即崩、来不及落覆盖 JSON。
      runTests: async () => [
        { test: "tests/static.test.mjs", exitCode: 0, coverageDir: coveredDir },
        { test: "tests/failing.test.mjs", exitCode: 1, coverageDir: emptyFailDir },
        { test: "tests/child.test.mjs", exitCode: 1, coverageDir: emptyChildDir },
      ],
    },
  );
  assert.equal(code, 0);

  const report = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.deepEqual(report.noCoverage, [
    { test: "tests/child.test.mjs", exitCode: 1 },
    { test: "tests/failing.test.mjs", exitCode: 1 },
  ]);
  assert.equal(report.summary.testsWithoutCoverage, 2);
  assert.equal(report.summary.testsRun, 3);
  assert.equal(report.summary.testsFailed, 2);
  assert.equal(report.summary.verdict, "zero-miss");
});

test("CLI 参数错误退出 2", () => {
  const missingOut = spawnSync(process.execPath, [TOOL_PATH], { encoding: "utf8" });
  assert.equal(missingOut.status, 2);
  assert.match(missingOut.stderr, /--out/);

  const badConcurrency = spawnSync(
    process.execPath,
    [TOOL_PATH, "--out", "unused.json", "--concurrency", "0"],
    { encoding: "utf8" },
  );
  assert.equal(badConcurrency.status, 2);

  const unknown = spawnSync(process.execPath, [TOOL_PATH, "--nope"], { encoding: "utf8" });
  assert.equal(unknown.status, 2);
});
