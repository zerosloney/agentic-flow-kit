#!/usr/bin/env node
// test-shard — 把 tests/*.test.mjs 按实测耗时做 LPT 装箱均分到 N 片，供 CI 的 PR 快速道并行跑测试。
// 权重 = tools/test-durations.json 的毫秒值；未登记的测试取已登记耗时的中位数；
// 表缺失/损坏时全部按权重 1 并向 stderr 打一行 WARN（不算错误）。
// 各片并集 = tests/*.test.mjs 全集且互不相交；片内按路径排序，输出相对仓库根、正斜杠。
// 用法：node tools/test-shard.mjs --count <N> --index <i> [--durations tools/test-durations.json] [--root <dir>]
// 退出码：0 正常（含耗时表缺失告警）/ 2 参数或输入错误。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_ROOT = path.resolve(import.meta.dirname, "..");
const DEFAULT_DURATIONS = path.join(DEFAULT_ROOT, "tools", "test-durations.json");

/** 读已登记耗时的中位数；空表返回 null。偶数个取中间两个的平均值。 */
function medianOf(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** 合法的耗时值：有限非负数。 */
function isDuration(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** 列出 <root>/tests/*.test.mjs，返回相对 root、正斜杠、按路径排序的文件路径。 */
export function listTestFiles(root) {
  const testsDir = path.join(root, "tests");
  let entries;
  try {
    entries = fs.readdirSync(testsDir, { withFileTypes: true });
  } catch (err) {
    throw new Error(`无法读取测试目录：${testsDir}（${err.code || err.message}）`);
  }
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".test.mjs"))
    .map((entry) => `tests/${entry.name}`)
    .sort();
}

/** 读耗时表；返回 { files, median, warning }。
 *  files 为 { 相对路径: 毫秒 }，median 为已登记耗时的中位数（空表为 null），
 *  文件缺失/无法解析/缺少 files 对象时 files 为空、warning 为一行原因。 */
export function loadDurations(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    return { files: {}, median: null, warning: `无法读取耗时表 ${file}（${err.code || err.message}）` };
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    return { files: {}, median: null, warning: `耗时表不是合法 JSON：${file}（${err.message}）` };
  }
  const raw = data && typeof data === "object" ? data.files : null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { files: {}, median: null, warning: `耗时表缺少 files 对象：${file}` };
  }
  const files = {};
  for (const [name, ms] of Object.entries(raw)) {
    if (isDuration(ms)) files[name.replace(/\\/g, "/")] = ms;
  }
  const values = Object.values(files);
  return { files, median: medianOf(values), warning: null };
}

/** LPT 装箱：按权重降序（并列按路径升序），逐个放入当前总重最小的片（并列取片号小者）。
 *  durations 为 { 相对路径: 毫秒 }；未登记或非法权重取已登记耗时的中位数，空表则取 1。
 *  返回 string[][]，下标即片号，片内按路径排序。 */
export function buildShards(files, durations, count) {
  if (!Number.isInteger(count) || count < 1) {
    throw new RangeError(`count 必须是 >= 1 的整数：${count}`);
  }
  const table = durations && typeof durations === "object" ? durations : {};
  const median = medianOf(Object.values(table).filter(isDuration));
  const fallback = median === null ? 1 : median;
  const weighted = files.map((file) => {
    const registered = Object.hasOwn(table, file) && isDuration(table[file]);
    return { file, weight: registered ? table[file] : fallback };
  });
  weighted.sort((a, b) => b.weight - a.weight || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));

  const shards = Array.from({ length: count }, () => ({ files: [], load: 0 }));
  for (const { file, weight } of weighted) {
    let target = 0;
    for (let i = 1; i < count; i += 1) {
      if (shards[i].load < shards[target].load) target = i;
    }
    shards[target].files.push(file);
    shards[target].load += weight;
  }
  return shards.map((shard) => shard.files.sort());
}

const USAGE =
  "用法：node tools/test-shard.mjs --count <N> --index <i> [--durations tools/test-durations.json] [--root <dir>]";

function parseArgs(argv) {
  const opts = { count: undefined, index: undefined, durations: undefined, root: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--count") opts.count = argv[++i];
    else if (arg === "--index") opts.index = argv[++i];
    else if (arg === "--durations") opts.durations = argv[++i];
    else if (arg === "--root") opts.root = argv[++i];
    else throw new Error(`未知参数 ${JSON.stringify(arg)}\n${USAGE}`);
  }
  return opts;
}

/** 严格解析整数参数；缺失/非整数返回 null。 */
function parseInteger(value, name) {
  if (typeof value !== "string" || !/^-?\d+$/.test(value)) {
    throw new Error(`${name} 必须是整数（收到 ${value === undefined ? "(缺失)" : JSON.stringify(value)}）`);
  }
  return Number(value);
}

function main(argv) {
  const opts = parseArgs(argv);
  const count = parseInteger(opts.count, "--count");
  if (count < 1) throw new Error(`--count 必须是 >= 1 的整数（收到 ${count}）`);
  const index = parseInteger(opts.index, "--index");
  if (index < 0 || index >= count) {
    throw new Error(`--index 必须在 0..${count - 1} 范围内（收到 ${index}）`);
  }
  const root = opts.root === undefined ? DEFAULT_ROOT : path.resolve(opts.root);
  const durationsFile = opts.durations === undefined ? DEFAULT_DURATIONS : path.resolve(opts.durations);
  const loaded = loadDurations(durationsFile);
  if (loaded.warning) console.error(`[test-shard] WARN ${loaded.warning}；全部测试按权重 1 处理`);
  const files = listTestFiles(root);
  const shards = buildShards(files, loaded.files, count);
  for (const file of shards[index]) console.log(file);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(`[test-shard] ${err.message}`);
    process.exitCode = 2;
  }
}
