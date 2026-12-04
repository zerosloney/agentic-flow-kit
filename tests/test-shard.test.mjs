// test-shard.test.mjs — 测试分片器自身：文件枚举、耗时表解析、LPT 装箱、确定性、CLI 契约。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { listTestFiles, loadDurations, buildShards } from "../tools/test-shard.mjs";

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TOOL = path.join(KIT, "tools", "test-shard.mjs");
const REAL_DURATIONS = path.join(KIT, "tools", "test-durations.json");

/** 临时仓库根：建 <root>/tests 并写入指定测试文件名（内容不参与本工具逻辑）。 */
function makeRoot(names = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fk-shard-"));
  const testsDir = path.join(root, "tests");
  fs.mkdirSync(testsDir, { recursive: true });
  for (const name of names) fs.writeFileSync(path.join(testsDir, name), "", "utf8");
  return root;
}

function writeJson(file, value) {
  fs.writeFileSync(file, JSON.stringify(value), "utf8");
}

function runCli(args) {
  return spawnSync(process.execPath, [TOOL, ...args], { encoding: "utf8" });
}

function splitLines(stdout) {
  return stdout.split("\n").filter((line) => line !== "");
}

test("listTestFiles：只收 tests/*.test.mjs，按路径排序且用正斜杠", () => {
  const root = makeRoot(["b.test.mjs", "a.test.mjs", "helper.mjs", "README.md"]);
  fs.mkdirSync(path.join(root, "tests", "nested.test.mjs"));
  assert.deepEqual(listTestFiles(root), ["tests/a.test.mjs", "tests/b.test.mjs"]);
});

test("buildShards：各片并集=全集且互不相交，片内按路径排序", () => {
  const files = Array.from({ length: 10 }, (_, i) => `tests/case-${i}.test.mjs`);
  const durations = Object.fromEntries(files.map((file, i) => [file, (i + 1) * 100]));
  const shards = buildShards(files, durations, 3);
  assert.equal(shards.length, 3);
  const flat = shards.flat();
  assert.equal(flat.length, files.length);
  assert.deepEqual([...flat].sort(), [...files].sort());
  assert.equal(new Set(flat).size, flat.length);
  for (const shard of shards) assert.deepEqual(shard, [...shard].sort());
});

test("buildShards：LPT 把最重文件放进总重最小的片并保持均衡", () => {
  // heavy(100) 先落 0 号片；mid(60)、light(50) 依次放入当前最轻片 → [100] vs [110]，
  // 最重的 heavy 所在片总重 100 恰为两片中的最小值。
  const shards = buildShards(
    ["tests/heavy.test.mjs", "tests/mid.test.mjs", "tests/light.test.mjs"],
    { "tests/heavy.test.mjs": 100, "tests/mid.test.mjs": 60, "tests/light.test.mjs": 50 },
    2,
  );
  assert.deepEqual(shards, [["tests/heavy.test.mjs"], ["tests/light.test.mjs", "tests/mid.test.mjs"]]);
  const loads = shards.map((shard) =>
    shard.reduce(
      (sum, file) =>
        sum + ({ "tests/heavy.test.mjs": 100, "tests/mid.test.mjs": 60, "tests/light.test.mjs": 50 })[file],
      0,
    ),
  );
  assert.deepEqual(loads, [100, 110]);
  assert.ok(loads[0] === Math.min(...loads));

  // 四个等权间隔落片：两片总重应相等（10+7 vs 9+8）。
  const even = buildShards(
    ["tests/a.test.mjs", "tests/b.test.mjs", "tests/c.test.mjs", "tests/d.test.mjs"],
    { "tests/a.test.mjs": 10, "tests/b.test.mjs": 9, "tests/c.test.mjs": 8, "tests/d.test.mjs": 7 },
    2,
  );
  assert.deepEqual(even, [["tests/a.test.mjs", "tests/d.test.mjs"], ["tests/b.test.mjs", "tests/c.test.mjs"]]);
});

test("buildShards：同输入两次结果相同（确定性）", () => {
  const files = ["tests/x.test.mjs", "tests/y.test.mjs", "tests/z.test.mjs", "tests/w.test.mjs"];
  const durations = { "tests/x.test.mjs": 500, "tests/y.test.mjs": 500, "tests/z.test.mjs": 100 };
  assert.deepEqual(buildShards(files, durations, 3), buildShards(files, durations, 3));
});

test("buildShards：未登记文件取已登记耗时的中位数", () => {
  // 已登记 1000 / 3000 → 中位数 2000；未登记的 unknown 比 known(1000) 更重，
  // 因此 unknown 先装箱落 0 号片，known 落 1 号片。
  const files = ["tests/unknown.test.mjs", "tests/known.test.mjs"];
  const durations = { "tests/known.test.mjs": 1000, "tests/other.test.mjs": 3000 };
  assert.deepEqual(buildShards(files, durations, 2), [["tests/unknown.test.mjs"], ["tests/known.test.mjs"]]);
});

test("loadDurations：真实耗时表可解析且覆盖 >200 个测试文件", () => {
  const loaded = loadDurations(REAL_DURATIONS);
  assert.equal(loaded.warning, null);
  assert.ok(Object.keys(loaded.files).length > 200, `条目数 ${Object.keys(loaded.files).length}`);
  assert.ok(Number.isFinite(loaded.median) && loaded.median > 0);
});

test("loadDurations：文件缺失或 JSON 损坏时返回告警与空表", () => {
  const root = makeRoot();
  const missing = loadDurations(path.join(root, "nope.json"));
  assert.match(missing.warning, /无法读取/);
  assert.deepEqual(missing.files, {});
  const bad = path.join(root, "bad.json");
  fs.writeFileSync(bad, "{not json", "utf8");
  const parsed = loadDurations(bad);
  assert.match(parsed.warning, /JSON/);
  assert.deepEqual(parsed.files, {});
});

test("CLI：durations 缺失时 stderr 有 WARN 且 exit 0", () => {
  const root = makeRoot(["a.test.mjs", "b.test.mjs"]);
  const r = runCli([
    "--count",
    "2",
    "--index",
    "0",
    "--root",
    root,
    "--durations",
    path.join(root, "missing.json"),
  ]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "tests/a.test.mjs\n");
  assert.match(r.stderr, /WARN/);
});

test("CLI：逐片输出并集=全集且互不相交，stdout 只有路径", () => {
  const names = Array.from({ length: 9 }, (_, i) => `case-${i}.test.mjs`);
  const root = makeRoot(names);
  const files = names.map((name) => `tests/${name}`);
  const durationsFile = path.join(root, "durations.json");
  writeJson(durationsFile, {
    schema: 1,
    files: Object.fromEntries(files.map((file, i) => [file, (i + 1) * 100])),
  });

  const union = [];
  for (let i = 0; i < 3; i += 1) {
    const r = runCli(["--count", "3", "--index", String(i), "--root", root, "--durations", durationsFile]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, "");
    const lines = splitLines(r.stdout);
    for (const line of lines) assert.match(line, /^tests\/[^/]+\.test\.mjs$/);
    assert.deepEqual(lines, [...lines].sort());
    union.push(...lines);
  }
  assert.equal(union.length, files.length);
  assert.deepEqual([...union].sort(), [...files].sort());
  assert.equal(new Set(union).size, union.length);
});

test("CLI：未知参数 exit 2，stderr 含未知参数与用法提示", () => {
  const root = makeRoot(["a.test.mjs"]);
  for (const extra of [["--bogus", "x"], ["stray"]]) {
    const r = runCli(["--count", "8", "--index", "0", ...extra, "--root", root]);
    assert.equal(r.status, 2, `args=${extra.join(" ")} stderr=${r.stderr}`);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /\[test-shard\] 未知参数/);
    assert.match(r.stderr, /用法：node tools\/test-shard\.mjs/);
  }
});

test("CLI：参数错误统一 exit 2 且 stdout 为空", () => {
  const root = makeRoot(["a.test.mjs"]);
  const cases = [
    [],
    ["--count", "2"],
    ["--index", "0"],
    ["--count", "0", "--index", "0"],
    ["--count", "2", "--index", "2"],
    ["--count", "2", "--index", "-1"],
    ["--count", "2.5", "--index", "0"],
    ["--count", "abc", "--index", "0"],
  ];
  for (const args of cases) {
    const r = runCli([...args, "--root", root]);
    assert.equal(r.status, 2, `args=${args.join(" ")} stderr=${r.stderr}`);
    assert.match(r.stderr, /\[test-shard\]/);
    assert.equal(r.stdout, "");
  }
});
