// DAG 引擎外部命令与 git 状态差分执行器

import { spawn } from 'node:child_process';

function parseGitStatusZ(stdout) {
  const paths = new Set();
  if (!stdout) return paths;
  const entries = stdout.split('\0');
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry || entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    const filePath = entry.slice(3).replace(/\\/g, '/');
    if (filePath) paths.add(filePath);
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const origPath = entries[i + 1];
      if (origPath) paths.add(origPath.replace(/\\/g, '/'));
      i += 1;
    }
  }
  return paths;
}

export function getGitStatusPaths(cwd) {
  return new Promise((resolve) => {
    const child = spawn('git', ['-c', 'core.quotepath=off', 'status', '--porcelain', '-z', '-uall'], {
      cwd,
      shell: false,
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => { stdout += chunk; });
    child.stderr?.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (err) => {
      resolve({ ok: false, stderr: err.message, paths: new Set() });
    });
    child.on('close', (code) => {
      if (code !== 0) {
        resolve({ ok: false, stderr, paths: new Set() });
        return;
      }
      resolve({ ok: true, stderr, paths: parseGitStatusZ(stdout) });
    });
  });
}

export function symmetricDiffPaths(before, after) {
  const diff = [];
  for (const p of after) {
    if (!before.has(p)) diff.push(p);
  }
  for (const p of before) {
    if (!after.has(p)) diff.push(p);
  }
  return diff;
}

export function runCommandAsync(command, { cwd, env, timeoutMs }) {
  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      windowsHide: true,
      env,
      // POSIX 下独立进程组：超时可用负 pid 信号击杀整棵进程树；win32 仍走 taskkill /T /F
      detached: process.platform !== 'win32',
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let timer = null;
    let forceKillTimer = null;
    let settleTimer = null;

    const cleanupTimers = () => {
      if (timer) clearTimeout(timer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      if (settleTimer) clearTimeout(settleTimer);
      timer = null;
      forceKillTimer = null;
      settleTimer = null;
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      resolve(result);
    };

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => { stdout += chunk; });
    child.stderr?.on('data', (chunk) => { stderr += chunk; });

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        if (process.platform === 'win32' && child.pid) {
          const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
          killer.on('error', () => {});
          try {
            child.kill('SIGTERM');
          } catch {}
        } else if (child.pid) {
          // 负 pid 信号覆盖 detached 进程组，孙进程不再孤儿化
          try {
            process.kill(-child.pid, 'SIGTERM');
          } catch {}
          forceKillTimer = setTimeout(() => {
            try {
              process.kill(-child.pid, 'SIGKILL');
            } catch {}
          }, 1000);
          forceKillTimer.unref?.();
        }
        settleTimer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          child.unref?.();
          const msg = `Command timed out after ${timeoutMs}ms`;
          finish({
            ok: false,
            exitCode: 1,
            stdout,
            stderr: stderr ? `${stderr}\n${msg}` : msg,
            timedOut: true,
          });
        }, 500);
        settleTimer.unref?.();
      }, timeoutMs);
      timer.unref?.();
    }

    child.on('error', (err) => {
      finish({
        ok: false,
        exitCode: 1,
        stdout,
        stderr: stderr || err.message,
        timedOut,
      });
    });

    child.on('close', (code) => {
      const msg = timedOut ? `Command timed out after ${timeoutMs}ms` : '';
      finish({
        ok: !timedOut && code === 0,
        exitCode: timedOut ? 1 : (code ?? 1),
        stdout,
        stderr: msg ? (stderr ? `${stderr}\n${msg}` : msg) : stderr,
        timedOut,
      });
    });
  });
}
