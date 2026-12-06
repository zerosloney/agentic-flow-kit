// 一次性测试目录的统一入口：创建时登记，进程退出时删掉**本进程亲自创建**的目录。
// 背景：kit 的测试过去直接 fs.mkdtempSync 到 %TEMP%，进程退出不删——机器上因此堆出
//       5000+ 个一次性目录（flow-kit-* / fk-* / 各类业务前缀）。
// 口径：只删本进程登记过的明确路径（不做通配清扫），删除失败静默——清理不该让测试变红。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const created = new Set();
let registered = false;

function cleanup() {
  for (const dir of created) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 清理失败不影响测试结论 */
    }
  }
  created.clear();
}

export function makeTmp(prefix = 'flow-kit-test-') {
  const rawDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dir = fs.realpathSync?.native ? fs.realpathSync.native(rawDir) : fs.realpathSync(rawDir);
  created.add(dir);
  if (!registered) {
    registered = true;
    process.on('exit', cleanup);
  }
  return dir;
}

// 把本仓 CLI 放到 PATH 首位，避免 doctor 等检查读到测试机全局安装的旧版 flow-kit。
export function makeFlowKitShim(binPath, prefix = 'flow-kit-shim-') {
  const dir = makeTmp(prefix);
  const binFwd = binPath.split(path.sep).join('/');
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(dir, 'flow-kit.cmd'), `@echo off\r\n"${process.execPath}" "${binFwd}" %*\r\n`, 'utf8');
  } else {
    const file = path.join(dir, 'flow-kit');
    fs.writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${binFwd}" "$@"\n`, 'utf8');
    fs.chmodSync(file, 0o755);
  }
  return dir;
}

export function withFlowKitShim(shim, extraEnv = {}) {
  const env = { ...process.env, ...extraEnv };
  delete env.Path;
  env.PATH = `${shim}${path.delimiter}${process.env.PATH || process.env.Path || ''}`;
  return env;
}

// 隔离用户目录（HOME + USERPROFILE）的 CLI 子进程运行器：阻断 userHooks 等能力写宿主机真实家目录。
export function makeIsolatedCliRunner(binPath, prefix = 'flow-kit-home-') {
  const fakeHome = makeTmp(prefix);
  return (args, cwd = process.cwd(), env = {}) => spawnSync(process.execPath, [binPath, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, FLOW_KIT_TEST: '1', ...env },
  });
}
