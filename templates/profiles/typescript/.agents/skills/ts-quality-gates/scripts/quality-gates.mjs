#!/usr/bin/env node
// quality-gates.mjs — TypeScript / JavaScript 质量门手动触发器（类型 / 规约 / 重复 / 覆盖率）
//
// 定位：确定性动作下沉到本脚本（探测工具、执行检查、汇总），模型只做判断（解读与优先级）。
// 命令：doctor | typecheck | lint | dup | cov | all
// 退出：0 通过；1 门未达标；2 用法·配置·采集失败。

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..', '..');
const WORK = path.join(REPO, '.agents', 'tmp', 'quality-gates', 'ts');

const argv = process.argv.slice(2);
const cmd = argv[0] && !argv[0].startsWith('-') ? argv[0] : '';

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function resolveBin(binName) {
  const isWin = process.platform === 'win32';
  const localBin = path.join(REPO, 'node_modules', '.bin', isWin ? `${binName}.cmd` : binName);
  if (fs.existsSync(localBin)) return localBin;

  const exts = isWin ? ['.cmd', '.exe', '.bat', ''] : [''];
  const paths = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of paths) {
    for (const ext of exts) {
      const full = path.join(dir, `${binName}${ext}`);
      if (fs.existsSync(full)) return full;
    }
  }
  return null;
}

function run(bin, args, options = {}) {
  const result = spawnSync(bin, args, {
    cwd: REPO,
    stdio: options.stdio || 'inherit',
    encoding: 'utf8',
    env: { ...process.env, ...options.env },
  });
  return result;
}

function doDoctor() {
  console.log('=== TypeScript Quality Gates Doctor ===');
  console.log(`Repository root: ${REPO}`);

  const tools = [
    { id: 'tsc', bin: 'tsc', label: 'TypeScript Compiler', install: 'npm install -D typescript' },
    { id: 'eslint', bin: 'eslint', label: 'ESLint', install: 'npm install -D eslint' },
    { id: 'biome', bin: 'biome', label: 'Biome Linter (Optional)', install: 'npm install -D @biomejs/biome' },
    { id: 'jscpd', bin: 'jscpd', label: 'JSCPD Duplication Detector', install: 'npm install -D jscpd' },
    { id: 'vitest', bin: 'vitest', label: 'Vitest Test Runner', install: 'npm install -D vitest' },
    { id: 'jest', bin: 'jest', label: 'Jest Test Runner', install: 'npm install -D jest' },
  ];

  let missing = 0;
  for (const t of tools) {
    const loc = resolveBin(t.bin);
    if (loc) {
      console.log(`[OK]   ${t.label.padEnd(28)} -> ${loc}`);
    } else {
      console.log(`[MISS] ${t.label.padEnd(28)} -> 建议: ${t.install}`);
      if (t.id === 'tsc') missing++;
    }
  }

  const tsconfigPath = path.join(REPO, 'tsconfig.json');
  if (fs.existsSync(tsconfigPath)) {
    console.log(`[OK]   tsconfig.json in root`);
  } else {
    console.log(`[WARN] tsconfig.json not found in repository root`);
  }

  return missing === 0 ? 0 : 2;
}

function doTypecheck() {
  console.log('\n--- [1/4] Running Type Check (tsc --noEmit) ---');
  let tscBin = resolveBin('tsc');
  let args = ['--noEmit'];

  // Check vue-tsc if tsc not found or if vue-tsc exists
  const vueTsc = resolveBin('vue-tsc');
  if (vueTsc && !tscBin) {
    tscBin = vueTsc;
    args = ['--noEmit'];
  }

  if (!tscBin) {
    console.warn('[SKIP] Neither tsc nor vue-tsc was found. Install typescript locally.');
    return 2;
  }

  const res = run(tscBin, args);
  if (res.status === 0) {
    console.log('[PASS] Typecheck clean: zero errors.');
    return 0;
  }
  console.error('[FAIL] Typecheck reported errors.');
  return 1;
}

function doLint() {
  console.log('\n--- [2/4] Running Linter (eslint / biome) ---');
  const biomeBin = resolveBin('biome');
  const eslintBin = resolveBin('eslint');

  if (biomeBin) {
    console.log('[INFO] Using Biome for linting...');
    const res = run(biomeBin, ['check', '.']);
    return res.status === 0 ? 0 : 1;
  }

  if (eslintBin) {
    console.log('[INFO] Using ESLint for linting...');
    const res = run(eslintBin, ['.', '--max-warnings=0']);
    return res.status === 0 ? 0 : 1;
  }

  console.warn('[SKIP] Neither eslint nor biome found. Skipping lint gate.');
  return 0;
}

function doDup() {
  console.log('\n--- [3/4] Running Duplicate Code Gate (jscpd) ---');
  const jscpdBin = resolveBin('jscpd');
  if (!jscpdBin) {
    console.log('[SKIP] jscpd not found. Install with: npm i -D jscpd');
    return 0;
  }
  ensureDir(WORK);
  const outDir = path.join(WORK, 'jscpd');
  const res = run(jscpdBin, ['.', '--ignore', 'node_modules,dist,build,coverage,.agents,tmp', '--output', outDir]);
  return res.status === 0 ? 0 : 1;
}

function doCov() {
  console.log('\n--- [4/4] Running Test Coverage Gate ---');
  ensureDir(WORK);
  const vitestBin = resolveBin('vitest');
  if (vitestBin) {
    console.log('[INFO] Using Vitest with coverage...');
    const res = run(vitestBin, ['run', '--coverage']);
    return res.status === 0 ? 0 : 1;
  }

  const jestBin = resolveBin('jest');
  if (jestBin) {
    console.log('[INFO] Using Jest with coverage...');
    const res = run(jestBin, ['--coverage']);
    return res.status === 0 ? 0 : 1;
  }

  // Fallback to npm test
  const pkgPath = path.join(REPO, 'package.json');
  if (fs.existsSync(pkgPath)) {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    if (pkg.scripts && pkg.scripts.test) {
      console.log('[INFO] Falling back to npm test...');
      const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
      const res = run(npmCmd, ['test']);
      return res.status === 0 ? 0 : 1;
    }
  }

  console.warn('[SKIP] No test runner detected.');
  return 0;
}

function doAll() {
  console.log('=== Running All TypeScript Quality Gates ===');
  let hasFailure = false;

  const tCode = doTypecheck();
  if (tCode === 1) hasFailure = true;

  const lCode = doLint();
  if (lCode === 1) hasFailure = true;

  const dCode = doDup();
  if (dCode === 1) hasFailure = true;

  const cCode = doCov();
  if (cCode === 1) hasFailure = true;

  console.log('\n============================================');
  if (hasFailure) {
    console.error('RESULT: FAILED. One or more quality gates did not pass.');
    return 1;
  }
  console.log('RESULT: PASSED. All quality gates satisfied.');
  return 0;
}

function printHelp() {
  console.log(`ts-quality-gates: TypeScript / JavaScript Quality Gates

Usage:
  node .agents/skills/ts-quality-gates/scripts/quality-gates.mjs <command>

Commands:
  doctor     Probe environment and installed tools (tsc, eslint, jscpd, vitest)
  typecheck  Run strict type check (tsc --noEmit)
  lint       Run linter (eslint / biome)
  dup        Run duplicate code detection (jscpd)
  cov        Run unit test coverage
  all        Run typecheck -> lint -> dup -> cov

Exit Codes:
  0  Passed
  1  Gate failure (type error, lint error, etc.)
  2  Usage / configuration error
`);
}

function main() {
  switch (cmd) {
    case 'doctor':
      process.exitCode = doDoctor();
      break;
    case 'typecheck':
      process.exitCode = doTypecheck();
      break;
    case 'lint':
      process.exitCode = doLint();
      break;
    case 'dup':
      process.exitCode = doDup();
      break;
    case 'cov':
      process.exitCode = doCov();
      break;
    case 'all':
      process.exitCode = doAll();
      break;
    case 'help':
    case '--help':
    case '-h':
      printHelp();
      process.exitCode = 0;
      break;
    default:
      if (!cmd) {
        printHelp();
        process.exitCode = 2;
      } else {
        console.error(`Unknown command: ${cmd}`);
        printHelp();
        process.exitCode = 2;
      }
      break;
  }
}

main();
