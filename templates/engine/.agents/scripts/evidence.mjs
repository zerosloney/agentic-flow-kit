#!/usr/bin/env node
// evidence.mjs — 统一证据包（flow-kit-evidence/v1）收集与复核。
//
// 背景：CI 各阶段把测试报告 / 门禁报告 / 评测 / SBOM / 证明散落在不同路径，
// 归档与审计缺少一个可复核的单一事实源。本脚本只做「收集 + 摘要」：
//   pack   把显式传入的证据文件复制进 <out>/<kind>/，记录 sha256 / 字节数，
//          写 <out>/evidence.json（含 artifacts 规范化序列化的 digest）；
//   verify 按清单复算每件证据，任何缺失 / sha256 / 字节数不符即判红。
// 不解释证据内容，也不读取任何平台环境变量：平台 / 提交 / 流水线标识由调用方显式传入。
//
// 用法：
//   flow-kit run evidence.mjs pack --out <dir> [--platform github|azure|gitlab|local]
//     [--ref <str>] [--commit <str>] [--run-id <str>] [--event <str>]
//     [--test-report <paths>] [--gate-report <paths>] [--eval <paths>]
//     [--sbom <paths>] [--attestation <paths>] [--json]
//   flow-kit run evidence.mjs verify --dir <dir> [--json]
//
// 选项：
//   --out <dir>         pack 输出目录（必需；不存在时创建）
//   --dir <dir>         verify 证据包目录（必需；读取其下 evidence.json）
//   --platform <名>     主体平台：local（默认）| github | azure | gitlab
//   --ref / --commit / --run-id / --event
//                       主体标识，直接写入 subject；缺省为 null
//   --test-report / --gate-report / --eval / --sbom / --attestation <paths>
//                       逗号分隔的输入文件列表，逐件复制为 <out>/<kind>/<basename>
//   --json              pack 打印 manifest；verify 打印 { ok, checked, failures }
//
// 退出码：
//   pack：0 成功；2 用法错误 / 显式传入的输入缺失 / 同一 kind 内 basename 冲突 / 平台非法。
//   verify：0 全部一致；1 任一文件缺失或 sha256 / 字节数不符；2 用法错误或清单版本不符。
import fs from 'node:fs';
import path from 'node:path';
import { sha256, canonical } from '../../../../src/install/notary.mjs';
import { readKitVersion } from '../../../../src/install/version.mjs';

const PREFIX = '[evidence]';
const VERSION = 'flow-kit-evidence/v1';
const PLATFORMS = ['local', 'github', 'azure', 'gitlab'];
// 证据 kind 的固定顺序：既决定复制顺序，也决定 artifacts 数组顺序（digest 依赖顺序）。
const KINDS = ['test-report', 'gate-report', 'eval', 'sbom', 'attestation'];
const ATTEST_KEYS = ['version', 'schema', '$schema'];
const VALUE_OPTIONS = new Set(['out', 'dir', 'platform', 'ref', 'commit', 'run-id', 'event', ...KINDS]);

function fail(message) {
  console.error(`${PREFIX} ❌ ${message}`);
  process.exit(2);
}

function parseArgs(argv) {
  const parsed = { command: null, options: {} };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') {
      parsed.options.json = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const name = arg.slice(2);
      if (!VALUE_OPTIONS.has(name)) fail(`未知选项: ${arg}`);
      const value = argv[i + 1];
      if (value == null || value.startsWith('--')) fail(`选项 ${arg} 缺少参数`);
      parsed.options[name] = value;
      i += 1;
      continue;
    }
    if (!parsed.command) {
      parsed.command = arg;
      continue;
    }
    fail(`未预期的参数: ${arg}`);
  }
  return parsed;
}

function requiredOption(options, name) {
  const value = options[name];
  if (typeof value !== 'string' || !value) fail(`缺少 --${name} <dir>`);
  return value;
}

function splitPaths(value) {
  return value.split(',').map((item) => item.trim()).filter(Boolean);
}

// 内容 / 扩展名推断格式；未知一律 binary。
function inferFormat(file, buffer) {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.xml') return /<testsuites[\s>]/.test(buffer.toString('utf8')) ? 'junit' : 'binary';
  if (ext === '.jsonl') return 'jsonl';
  if (ext === '.json') return inferJsonFormat(buffer);
  if (ext === '.md' || ext === '.txt') return 'text';
  return 'binary';
}

function inferJsonFormat(buffer) {
  let data;
  try {
    data = JSON.parse(buffer.toString('utf8').replace(/^\uFEFF/, ''));
  } catch {
    return 'binary';
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return 'json';
  if (typeof data.bomFormat === 'string') {
    return data.bomFormat === 'CycloneDX' ? 'cyclonedx' : 'flow-kit-sbom';
  }
  if (typeof data.spdxVersion === 'string') return 'spdx';
  if (ATTEST_KEYS.some((key) => typeof data[key] === 'string' && /^flow-kit-attest\//.test(data[key]))) {
    return 'attestation';
  }
  return 'json';
}

function runPack(options) {
  const outDir = path.resolve(requiredOption(options, 'out'));
  const platform = options.platform ?? 'local';
  if (!PLATFORMS.includes(platform)) {
    fail(`--platform 非法: ${platform}（可选 ${PLATFORMS.join(' | ')}）`);
  }
  try {
    fs.mkdirSync(outDir, { recursive: true });
  } catch (err) {
    fail(`无法创建输出目录: ${outDir}（${err.code || err.message}）`);
  }

  const artifacts = [];
  for (const kind of KINDS) {
    if (options[kind] == null) continue;
    const files = splitPaths(options[kind]);
    if (files.length === 0) fail(`选项 --${kind} 未给出路径`);
    const owners = new Map();
    for (const file of files) {
      const abs = path.resolve(file);
      let stat;
      try {
        stat = fs.statSync(abs);
      } catch {
        fail(`输入文件不存在: ${file}`);
      }
      if (!stat.isFile()) fail(`输入不是文件: ${file}`);
      const base = path.basename(abs);
      if (owners.has(base)) fail(`同一 kind（${kind}）内文件名冲突: ${base}（${owners.get(base)} 与 ${file}）`);
      owners.set(base, file);

      let buffer;
      try {
        buffer = fs.readFileSync(abs);
      } catch (err) {
        fail(`无法读取输入: ${file}（${err.code || err.message}）`);
      }
      const rel = `${kind}/${base}`;
      const destination = path.join(outDir, kind, base);
      try {
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.writeFileSync(destination, buffer);
      } catch (err) {
        fail(`无法写入证据文件: ${destination}（${err.code || err.message}）`);
      }
      artifacts.push({
        kind,
        format: inferFormat(abs, buffer),
        path: rel,
        sha256: sha256(buffer),
        bytes: buffer.length,
      });
    }
  }
  if (artifacts.length === 0) {
    fail('未提供任何证据输入（至少一个 --test-report/--gate-report/--eval/--sbom/--attestation）');
  }

  const manifest = {
    version: VERSION,
    kit: { name: 'agentic-flow-kit', version: readKitVersion() },
    generatedAt: new Date().toISOString(),
    subject: {
      platform,
      ref: options.ref ?? null,
      commit: options.commit ?? null,
      runId: options['run-id'] ?? null,
      event: options.event ?? null,
    },
    artifacts,
    digest: sha256(canonical(artifacts)),
  };
  const manifestPath = path.join(outDir, 'evidence.json');
  try {
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  } catch (err) {
    fail(`无法写入清单: ${manifestPath}（${err.code || err.message}）`);
  }

  if (options.json) console.log(JSON.stringify(manifest, null, 2));
  else console.log(`${PREFIX} 打包 ${artifacts.length} 件 → ${outDir}（digest ${manifest.digest.slice(0, 12)}…）`);
}

function runVerify(options) {
  const dir = path.resolve(requiredOption(options, 'dir'));
  const manifestPath = path.join(dir, 'evidence.json');
  let raw;
  try {
    raw = fs.readFileSync(manifestPath, 'utf8');
  } catch {
    fail(`证据包清单不存在: ${manifestPath}`);
  }
  let manifest;
  try {
    manifest = JSON.parse(raw);
  } catch {
    fail(`证据包清单不是有效 JSON: ${manifestPath}`);
  }
  if (manifest?.version !== VERSION) {
    fail(`清单版本不受支持: ${JSON.stringify(manifest?.version ?? null)}（期望 ${VERSION}）`);
  }
  if (!Array.isArray(manifest.artifacts)) fail(`清单缺少 artifacts 数组: ${manifestPath}`);

  const failures = [];
  for (const artifact of manifest.artifacts) {
    const rel = typeof artifact?.path === 'string' ? artifact.path : '';
    const abs = path.resolve(dir, rel);
    const fromDir = path.relative(dir, abs);
    // 清单里的相对路径不得逃逸证据包目录。
    if (!rel || fromDir.startsWith('..') || path.isAbsolute(fromDir)) {
      failures.push(rel || '(缺少 path)');
      continue;
    }
    let buffer;
    try {
      buffer = fs.readFileSync(abs);
    } catch {
      failures.push(rel);
      continue;
    }
    if (sha256(buffer) !== artifact.sha256 || buffer.length !== artifact.bytes) failures.push(rel);
  }

  const ok = failures.length === 0;
  if (options.json) {
    console.log(JSON.stringify({ ok, checked: manifest.artifacts.length, failures }, null, 2));
  } else if (ok) {
    console.log(`${PREFIX} 校验通过：${manifest.artifacts.length} 件`);
  } else {
    console.error(`${PREFIX} ❌ 校验失败：${failures.length}/${manifest.artifacts.length} 件不一致`);
    for (const rel of failures) console.error(`  - ${rel}`);
  }
  process.exit(ok ? 0 : 1);
}

const { command, options } = parseArgs(process.argv.slice(2));
if (command === 'pack') runPack(options);
else if (command === 'verify') runVerify(options);
else fail(`缺少或未知子命令: ${command ?? '(空)'}（用法: pack | verify）`);
