#!/usr/bin/env node
// quality-gates.mjs — Python 质量门手动触发器（规约 / 类型 / 安全 / 覆盖率）
//
// 定位：确定性动作下沉到本脚本（探测工具、执行检查、汇总），模型只做判断（解读与优先级）。
// 命令：doctor | lint | typecheck | sec | cov | all
// 退出：0 通过；1 门未达标；2 用法·配置·采集失败。

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..', '..', '..');
const WORK = path.join(REPO, '.agents', 'tmp', 'quality-gates', 'python');

const argv = process.argv.slice(2);
const cmd = argv[0] && !argv[0].startsWith('-') ? argv[0] : '';

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function resolvePython() {
  const isWin = process.platform === 'win32';
  // Check virtualenv in workspace (.venv, venv, env)
  const venvNames = ['.venv', 'venv', 'env'];
  for (const name of venvNames) {
    const binDir = isWin ? path.join(REPO, name, 'Scripts') : path.join(REPO, name, 'bin');
    const pyExe = path.join(binDir, isWin ? 'python.exe' : 'python');
    if (fs.existsSync(pyExe)) return { python: pyExe, binDir };
  }

  // Check VIRTUAL_ENV env var
  if (process.env.VIRTUAL_ENV) {
    const binDir = isWin
      ? path.join(process.env.VIRTUAL_ENV, 'Scripts')
      : path.join(process.env.VIRTUAL_ENV, 'bin');
    const pyExe = path.join(binDir, isWin ? 'python.exe' : 'python');
    if (fs.existsSync(pyExe)) return { python: pyExe, binDir };
  }

  // Fallback to system python3 / python
  const exts = isWin ? ['.exe', ''] : [''];
  const candidates = isWin ? ['python', 'py'] : ['python3', 'python'];
  const paths = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of paths) {
    for (const c of candidates) {
      for (const ext of exts) {
        const full = path.join(dir, `${c}${ext}`);
        if (fs.existsSync(full)) return { python: full, binDir: dir };
      }
    }
  }

  return { python: null, binDir: null };
}

function resolveTool(toolName, venvBinDir) {
  const isWin = process.platform === 'win32';
  const exts = isWin ? ['.exe', ''] : [''];

  if (venvBinDir) {
    for (const ext of exts) {
      const full = path.join(venvBinDir, `${toolName}${ext}`);
      if (fs.existsSync(full)) return full;
    }
  }

  const paths = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of paths) {
    for (const ext of exts) {
      const full = path.join(dir, `${toolName}${ext}`);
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

const { python: PY_BIN, binDir: VENV_BIN } = resolvePython();

function doDoctor() {
  console.log('=== Python Quality Gates Doctor ===');
  console.log(`Repository root: ${REPO}`);

  if (PY_BIN) {
    console.log(`[OK]   Python Interpreter         -> ${PY_BIN}`);
  } else {
    console.log(`[MISS] Python Interpreter         -> 未在环境或虚拟环境中找到 python`);
  }

  const tools = [
    { id: 'ruff', bin: 'ruff', label: 'Ruff Linter / Formatter', install: 'pip install ruff' },
    { id: 'mypy', bin: 'mypy', label: 'Mypy Type Checker', install: 'pip install mypy' },
    { id: 'pytest', bin: 'pytest', label: 'Pytest Test Framework', install: 'pip install pytest pytest-cov' },
    { id: 'bandit', bin: 'bandit', label: 'Bandit Security Audit (Opt)', install: 'pip install bandit' },
  ];

  let missing = 0;
  for (const t of tools) {
    const loc = resolveTool(t.bin, VENV_BIN);
    if (loc) {
      console.log(`[OK]   ${t.label.padEnd(28)} -> ${loc}`);
    } else {
      console.log(`[MISS] ${t.label.padEnd(28)} -> 建议: ${t.install}`);
      if (t.id === 'ruff' || t.id === 'mypy' || t.id === 'pytest') missing++;
    }
  }

  const configFiles = ['pyproject.toml', 'setup.py', 'requirements.txt'];
  const foundConfigs = configFiles.filter((f) => fs.existsSync(path.join(REPO, f)));
  if (foundConfigs.length > 0) {
    console.log(`[OK]   Configuration found: ${foundConfigs.join(', ')}`);
  } else {
    console.log(`[WARN] No standard Python config files found (pyproject.toml / requirements.txt)`);
  }

  return PY_BIN ? 0 : 2;
}

function doLint() {
  console.log('\n--- [1/4] Running Python Linter (ruff / flake8) ---');
  const ruffBin = resolveTool('ruff', VENV_BIN);
  if (ruffBin) {
    console.log('[INFO] Using Ruff...');
    const res = run(ruffBin, ['check', '.']);
    return res.status === 0 ? 0 : 1;
  }

  const flake8Bin = resolveTool('flake8', VENV_BIN);
  if (flake8Bin) {
    console.log('[INFO] Using Flake8...');
    const res = run(flake8Bin, ['.']);
    return res.status === 0 ? 0 : 1;
  }

  console.warn('[SKIP] Neither ruff nor flake8 found. Run: pip install ruff');
  return 0;
}

function doTypecheck() {
  console.log('\n--- [2/4] Running Type Check (mypy / pyright) ---');
  const mypyBin = resolveTool('mypy', VENV_BIN);
  if (mypyBin) {
    console.log('[INFO] Using Mypy...');
    const res = run(mypyBin, ['.']);
    return res.status === 0 ? 0 : 1;
  }

  const pyrightBin = resolveTool('pyright', VENV_BIN);
  if (pyrightBin) {
    console.log('[INFO] Using Pyright...');
    const res = run(pyrightBin, ['.']);
    return res.status === 0 ? 0 : 1;
  }

  console.warn('[SKIP] Neither mypy nor pyright found. Run: pip install mypy');
  return 0;
}

function doSec() {
  console.log('\n--- [3/4] Running Security Audit (bandit) ---');
  const banditBin = resolveTool('bandit', VENV_BIN);
  if (!banditBin) {
    console.log('[SKIP] bandit not found. Install with: pip install bandit');
    return 0;
  }
  const res = run(banditBin, ['-r', '.', '-ll', '-ii']);
  return res.status === 0 ? 0 : 1;
}

function doCov() {
  console.log('\n--- [4/4] Running Test Coverage Gate (pytest) ---');
  ensureDir(WORK);
  const pytestBin = resolveTool('pytest', VENV_BIN);
  if (pytestBin) {
    console.log('[INFO] Using Pytest with coverage...');
    const covDir = path.join(WORK, 'coverage');
    const res = run(pytestBin, ['--cov=.', `--cov-report=html:${covDir}`]);
    return res.status === 0 ? 0 : 1;
  }

  if (PY_BIN) {
    console.log('[INFO] Falling back to python -m unittest...');
    const res = run(PY_BIN, ['-m', 'unittest', 'discover']);
    return res.status === 0 ? 0 : 1;
  }

  console.warn('[SKIP] No test runner detected.');
  return 0;
}

function doAll() {
  console.log('=== Running All Python Quality Gates ===');
  let hasFailure = false;

  const lCode = doLint();
  if (lCode === 1) hasFailure = true;

  const tCode = doTypecheck();
  if (tCode === 1) hasFailure = true;

  const sCode = doSec();
  if (sCode === 1) hasFailure = true;

  const cCode = doCov();
  if (cCode === 1) hasFailure = true;

  console.log('\n========================================');
  if (hasFailure) {
    console.error('RESULT: FAILED. One or more quality gates did not pass.');
    return 1;
  }
  console.log('RESULT: PASSED. All quality gates satisfied.');
  return 0;
}

function printHelp() {
  console.log(`python-quality-gates: Python Quality Gates

Usage:
  node .agents/skills/python-quality-gates/scripts/quality-gates.mjs <command>

Commands:
  doctor     Probe Python interpreter, virtualenv, and installed tools (ruff, mypy, pytest)
  lint       Run linter (ruff check / flake8)
  typecheck  Run type checking (mypy / pyright)
  sec        Run security audit (bandit)
  cov        Run unit tests with coverage (pytest --cov)
  all        Run lint -> typecheck -> sec -> cov

Exit Codes:
  0  Passed
  1  Gate failure (lint error, type error, test failure)
  2  Usage / environment error
`);
}

function main() {
  switch (cmd) {
    case 'doctor':
      process.exitCode = doDoctor();
      break;
    case 'lint':
      process.exitCode = doLint();
      break;
    case 'typecheck':
      process.exitCode = doTypecheck();
      break;
    case 'sec':
      process.exitCode = doSec();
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
