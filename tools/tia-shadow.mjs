#!/usr/bin/env node
// tia-shadow — TIA 影子对比：以真实运行时覆盖为 ground truth，测量静态选测的漏测面。
// 只报告、不拦截：漏测不会让命令失败（退出码仍是 0），报告供人工/CI 消费。
// BACKLOG #46 的验收口径是「TIA 以影子运行对照全量，连续零漏测后才作为选测依据」；
// 本工具只负责产出每次对照的 verdict，是否把 TIA 接入选测由连续多次 zero-miss 决定。
//
// 流程：
//   1. 枚举 <root>/tests/*.test.mjs，逐个在子进程跑 `node --test <文件>`；
//      每个测试独享 NODE_V8_COVERAGE=<coverageRoot>/<序号>-<测试文件名>/，
//      测试进程树里 spawn 的子进程继承同一变量，覆盖 JSON 落回同目录。
//   2. 解析 V8 覆盖 JSON（result[].url 为 file:// URL），取仓库根内、非测试自身、
//      非 node_modules、非 `[eval1]` 这类内联脚本伪文件名的文件，
//      作为「该测试实际执行过的仓库文件」集合。
//   3. 动态 import 引擎 dynamic-test-impact.mjs 建一次静态依赖图；对每个被任一测试
//      执行过的文件 F 求 computeTestImpact(graph, [F]).impactedTests 得静态选测集 S(F)。
//   4. 漏测 = 实测执行 F 的测试 T 不在 S(F) 里。category：F 不在图里为 unmapped，
//      在图里但静态认为改 F 不必跑 T 为 no-static-edge。
//
// 已知边界：测试里 spawn 的子进程若自行构造了不含父进程环境的环境变量（没有展开 process.env），
// 就继承不到 NODE_V8_COVERAGE，其执行采不到；这只会让漏测被低估，不会被高估。
// 个别测试覆盖目录为空时报告写入 noCoverage，避免静默拉低漏测统计。
//
// 用法：node tools/tia-shadow.mjs --out <report.json> [--coverage-root <dir>]
//        [--concurrency 4] [--root <dir>]
// 退出码：0 报告已写出（即使有漏测）/ 1 工具自身故障 / 2 参数错误。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_ROOT = path.resolve(import.meta.dirname, "..");
const USAGE =
  "用法：node tools/tia-shadow.mjs --out <report.json> [--coverage-root <dir>] " +
  "[--concurrency 4] [--root <dir>]";

/** 统一的字符串比较，保证排序跨平台、跨 locale 稳定。 */
function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toPosix(filePath) {
  return String(filePath || "").replace(/\\/g, "/");
}

/** 解析命令行；参数错误抛异常，由 main 映射为退出码 2。 */
function parseArgs(argv) {
  const opts = {
    out: null,
    coverageRoot: null,
    concurrency: 4,
    root: DEFAULT_ROOT,
    help: false,
  };
  const takeValue = (arg, index) => {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`${arg} 缺少参数值`);
    return value;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--out") {
      opts.out = takeValue(arg, i);
      i++;
    } else if (arg === "--coverage-root") {
      opts.coverageRoot = takeValue(arg, i);
      i++;
    } else if (arg === "--concurrency") {
      const raw = takeValue(arg, i);
      i++;
      if (!/^\d+$/.test(raw) || Number(raw) < 1) throw new Error("--concurrency 必须是正整数");
      opts.concurrency = Number(raw);
    } else if (arg === "--root") {
      opts.root = takeValue(arg, i);
      i++;
    } else if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  if (!opts.help && !opts.out) throw new Error("缺少必填参数 --out <report.json>");
  return opts;
}

/** 枚举 <root>/tests/*.test.mjs，返回仓库根相对的 posix 路径（已排序）。 */
export function discoverTestFiles(root) {
  const testsDir = path.join(root, "tests");
  let entries;
  try {
    entries = fs.readdirSync(testsDir, { withFileTypes: true });
  } catch (err) {
    throw new Error(`无法读取测试目录 ${testsDir}：${err.message}`);
  }
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".test.mjs"))
    .map((entry) => `tests/${entry.name}`)
    .sort(compareText);
}

/** 读出目录下所有 V8 覆盖文档（result 为数组）；坏文件直接跳过。 */
function readCoverageDocuments(coverageDir) {
  let names;
  try {
    names = fs.readdirSync(coverageDir);
  } catch {
    return [];
  }
  const docs = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    let doc;
    try {
      doc = JSON.parse(fs.readFileSync(path.join(coverageDir, name), "utf8"));
    } catch {
      continue;
    }
    if (Array.isArray(doc && doc.result)) docs.push(doc);
  }
  return docs;
}

/**
 * 解析一个覆盖目录，返回「该测试实际执行过的仓库文件」集合（posix 相对路径）。
 * 出现在覆盖结果里即算执行；排除测试文件自身、node_modules 与 `[eval1]` 这类内联脚本伪文件名。
 */
export function parseCoverageDirectory(coverageDir, root, testFile) {
  const rootAbs = path.resolve(root);
  const testRel = toPosix(testFile);
  const executed = new Set();
  for (const doc of readCoverageDocuments(coverageDir)) {
    for (const entry of doc.result) {
      const url = entry && entry.url;
      if (typeof url !== "string" || !url.startsWith("file:")) continue;
      let absolute;
      try {
        absolute = fileURLToPath(url);
      } catch {
        continue;
      }
      const rel = path.relative(rootAbs, absolute);
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
      const posix = toPosix(rel);
      if (posix === testRel) continue;
      if (posix.split("/").includes("node_modules")) continue;
      // `node -e` 之类的内联脚本在覆盖里记作 `<cwd>/[eval1]`，不是仓库文件。
      if (/^\[.*\]$/.test(posix.slice(posix.lastIndexOf("/") + 1))) continue;
      executed.add(posix);
    }
  }
  return executed;
}

/** 单条测试的子进程执行；失败不抛错，退出码写进结果。 */
function runOneTest(root, testFile, coverageDir) {
  return new Promise((resolve) => {
    try {
      fs.mkdirSync(coverageDir, { recursive: true });
    } catch (err) {
      resolve({ test: testFile, exitCode: 1, coverageDir, stderr: err.message });
      return;
    }
    // 从 node --test 内部调用本工具时会继承 NODE_TEST_CONTEXT，嵌套的测试运行器
    // 会把它当成外层运行器的子进程而不落覆盖 JSON；这里剥掉，保证每个测试独立采集。
    const env = { ...process.env, NODE_V8_COVERAGE: coverageDir };
    delete env.NODE_TEST_CONTEXT;
    delete env.NODE_TEST_WORKER_ID;
    const child = spawn(process.execPath, ["--test", path.join(root, testFile)], {
      cwd: root,
      env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-4000);
    });
    child.on("error", (err) => {
      resolve({ test: testFile, exitCode: 1, coverageDir, stderr: err.message });
    });
    child.on("close", (code) => {
      resolve({ test: testFile, exitCode: code ?? 1, coverageDir, stderr });
    });
  });
}

/**
 * 跑全部测试并采集覆盖。每个测试一个独立覆盖目录，按并发度调度；
 * 返回 [{ test, exitCode, coverageDir }]，失败不中断。
 */
export async function runTests({ root, testFiles, coverageRoot, concurrency = 4 }) {
  const results = new Array(testFiles.length);
  let cursor = 0;
  async function worker() {
    while (true) {
      const index = cursor++;
      if (index >= testFiles.length) return;
      const testFile = testFiles[index];
      const dirName = `${String(index + 1).padStart(3, "0")}-${path.basename(testFile)}`;
      results[index] = await runOneTest(root, testFile, path.join(coverageRoot, dirName));
    }
  }
  const workerCount = Math.max(1, Math.min(concurrency, testFiles.length));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

/** 按测试归并执行文件集合：Map<测试相对路径, Set<文件相对路径>>。 */
export function collectExecutionMap(runResults, root) {
  const executionMap = new Map();
  for (const run of runResults) {
    executionMap.set(run.test, parseCoverageDirectory(run.coverageDir, root, run.test));
  }
  return executionMap;
}

/** 把引擎的 graph + computeTestImpact 适配成对比所需的只读索引。 */
export function createStaticIndex(graph, computeTestImpact) {
  return {
    hasNode: (file) => graph.nodes.has(file),
    impactedTests: (file) => new Set(computeTestImpact(graph, [file]).impactedTests),
  };
}

/** 动态 import 本仓引擎脚本，建一次静态依赖图。 */
export async function loadEngineStaticIndex(root) {
  const enginePath = path.join(
    root,
    "templates",
    "engine",
    ".agents",
    "scripts",
    "dynamic-test-impact.mjs",
  );
  if (!fs.existsSync(enginePath)) throw new Error(`找不到 TIA 引擎脚本：${enginePath}`);
  const engine = await import(pathToFileURL(enginePath).href);
  for (const name of ["scanRepositoryFiles", "buildDependencyGraph", "computeTestImpact"]) {
    if (typeof engine[name] !== "function") throw new Error(`TIA 引擎缺少导出：${name}`);
  }
  const graph = engine.buildDependencyGraph(root, { files: engine.scanRepositoryFiles(root) });
  if (!graph || !graph.nodes || graph.nodes.size === 0) throw new Error("静态依赖图为空，无法做影子对比");
  return createStaticIndex(graph, engine.computeTestImpact);
}

/**
 * 与静态图对比：
 * - pairs = 所有 (T, F) 实测执行对；
 * - misses = T 执行了 F 但 T 不在 S(F)；
 * - byFile 按 misses 降序、file 升序；category 为 unmapped / no-static-edge / covered。
 */
export function compareWithStatic(executionMap, staticIndex) {
  const files = new Map();
  let pairs = 0;
  for (const [test, executedFiles] of executionMap) {
    for (const file of executedFiles) {
      pairs++;
      let entry = files.get(file);
      if (!entry) {
        const mapped = staticIndex.hasNode(file);
        entry = {
          file,
          mapped,
          staticSelects: mapped ? staticIndex.impactedTests(file) : new Set(),
          executedBy: new Set(),
          misses: [],
        };
        files.set(file, entry);
      }
      entry.executedBy.add(test);
      if (!entry.staticSelects.has(test)) {
        entry.misses.push({
          test,
          file,
          category: entry.mapped ? "no-static-edge" : "unmapped",
        });
      }
    }
  }

  const missList = [];
  for (const entry of files.values()) missList.push(...entry.misses);
  missList.sort((a, b) => compareText(a.file, b.file) || compareText(a.test, b.test));

  const byFile = [...files.values()]
    .map((entry) => ({
      file: entry.file,
      executedBy: entry.executedBy.size,
      staticSelects: entry.staticSelects.size,
      misses: entry.misses.length,
      category: !entry.mapped ? "unmapped" : entry.misses.length > 0 ? "no-static-edge" : "covered",
    }))
    .sort((a, b) => b.misses - a.misses || compareText(a.file, b.file));

  const misses = missList.length;
  return {
    pairs,
    filesExecuted: files.size,
    misses,
    missRate: pairs === 0 ? 0 : Math.round((misses / pairs) * 10000) / 10000,
    unmappedFiles: [...files.values()].filter((entry) => !entry.mapped).length,
    verdict: misses === 0 ? "zero-miss" : "misses",
    missList,
    byFile,
  };
}

/** 组装契约报告对象；noCoverage 可传入（main 已算好），不传时按覆盖目录现算。 */
export function buildReport({ root, runResults, comparison, noCoverage = null }) {
  const fails = runResults
    .filter((run) => run.exitCode !== 0)
    .map((run) => ({ test: run.test, exitCode: run.exitCode }));
  const testsWithoutCoverage = (
    noCoverage ??
    runResults
      .filter((run) => readCoverageDocuments(run.coverageDir).length === 0)
      .map((run) => ({ test: run.test, exitCode: run.exitCode }))
  )
    .slice()
    .sort((a, b) => compareText(a.test, b.test));
  return {
    schema: 1,
    generatedAt: new Date().toISOString(),
    node: process.version,
    root: path.resolve(root),
    summary: {
      testsRun: runResults.length,
      testsFailed: fails.length,
      testsWithoutCoverage: testsWithoutCoverage.length,
      filesExecuted: comparison.filesExecuted,
      pairs: comparison.pairs,
      misses: comparison.misses,
      missRate: comparison.missRate,
      unmappedFiles: comparison.unmappedFiles,
      verdict: comparison.verdict,
    },
    fails,
    noCoverage: testsWithoutCoverage,
    misses: comparison.missList,
    byFile: comparison.byFile,
  };
}

/** stdout 只打几行人读摘要；机器可读数据以 --out 的 JSON 为准。 */
function printSummary(report, coverageRoot, outPath) {
  const s = report.summary;
  console.log(
    `[tia-shadow] 运行 ${s.testsRun} 个测试文件，失败 ${s.testsFailed} 个；` +
      `实测覆盖 ${s.filesExecuted} 个仓库文件，${s.pairs} 个（测试, 文件）对`,
  );
  console.log(
    `[tia-shadow] 静态漏选 ${s.misses} 对，漏测率 ${(s.missRate * 100).toFixed(2)}%；` +
      `unmapped 文件 ${s.unmappedFiles} 个`,
  );
  if (report.fails.length > 0) {
    const shown = report.fails
      .slice(0, 10)
      .map((fail) => `${fail.test}(exit ${fail.exitCode})`)
      .join("、");
    console.log(`[tia-shadow] 失败测试：${shown}${report.fails.length > 10 ? " …" : ""}`);
  }
  const shownNoCoverage = report.noCoverage
    .slice(0, 10)
    .map((entry) => `${entry.test}(exit ${entry.exitCode})`)
    .join("、");
  console.log(
    `[tia-shadow] 无覆盖测试：${report.noCoverage.length} 个` +
      (report.noCoverage.length > 0
        ? `（${shownNoCoverage}${report.noCoverage.length > 10 ? " …" : ""}）`
        : ""),
  );
  console.log(
    `[tia-shadow] 结论：${s.verdict === "zero-miss" ? "零漏测" : "存在漏测"}；` +
      "只报告不拦截，连续零漏测后才可作为选测依据",
  );
  console.log(`[tia-shadow] 覆盖目录（调用方负责清理）：${coverageRoot}`);
  console.log(`[tia-shadow] 报告：${outPath}`);
}

/**
 * CLI 主流程。返回退出码而不是直接退出，便于单测调用。
 * options.staticIndex / options.loadStaticIndex / options.runTests 可注入，单测不依赖引擎与真实执行。
 */
export async function main(argv, options = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    console.error(`[tia-shadow] ${err.message}`);
    console.error(USAGE);
    return 2;
  }
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }

  const root = path.resolve(opts.root);
  try {
    const testFiles = discoverTestFiles(root);
    if (testFiles.length === 0) {
      throw new Error(`在 ${path.join(root, "tests")} 下没有找到 *.test.mjs`);
    }
    const coverageRoot = opts.coverageRoot
      ? path.resolve(opts.coverageRoot)
      : fs.mkdtempSync(path.join(os.tmpdir(), "tia-shadow-coverage-"));
    fs.mkdirSync(coverageRoot, { recursive: true });

    const runResults = await (options.runTests || runTests)({
      root,
      testFiles,
      coverageRoot,
      concurrency: opts.concurrency,
    });
    const coverageDocCounts = runResults.map(
      (run) => readCoverageDocuments(run.coverageDir).length,
    );
    const coverageDocs = coverageDocCounts.reduce((total, count) => total + count, 0);
    if (coverageDocs === 0) {
      throw new Error("覆盖目录里没有收到任何 V8 覆盖 JSON，无法做影子对比");
    }
    const noCoverage = runResults
      .filter((run, index) => coverageDocCounts[index] === 0)
      .map((run) => ({ test: run.test, exitCode: run.exitCode }))
      .sort((a, b) => compareText(a.test, b.test));

    const executionMap = collectExecutionMap(runResults, root);
    const staticIndex =
      options.staticIndex ??
      (await (options.loadStaticIndex || loadEngineStaticIndex)(root));
    const comparison = compareWithStatic(executionMap, staticIndex);
    const report = buildReport({ root, runResults, comparison, noCoverage });

    const outPath = path.resolve(opts.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");

    printSummary(report, coverageRoot, outPath);
    return 0;
  } catch (err) {
    console.error(`[tia-shadow] ${err.message}`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
