// 跨进程文件锁（run-journal 与 run-store 共用）。
// 锁文件为 `<run 文件>.json.lock`；超过 LOCK_STALE_MS 未更新的锁视为持有进程已退出并强制接管；
// 持锁期间定期刷新 mtime（H5：长操作不被陈锁误判抢占）；等待超过 LOCK_WAIT_MS 则 fail-open 无锁执行。

import fs from 'node:fs';
import path from 'node:path';

export const LOCK_STALE_MS = 10_000;
export const LOCK_WAIT_MS = 5_000;
export const LOCK_RETRY_MS = 20;

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function withLockFile(lockPath, fn) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + LOCK_WAIT_MS;
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lockPath, 'wx');
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      let stale = false;
      try {
        stale = Date.now() - fs.statSync(lockPath).mtimeMs > LOCK_STALE_MS;
      } catch {
        continue;
      }
      if (stale) {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // 其他进程已接管，下一轮重试。
        }
        continue;
      }
      if (Date.now() >= deadline) break;
      sleepSync(LOCK_RETRY_MS);
    }
  }
  let refresher = null;
  let released = false;
  let asyncPending = false;
  const cleanup = () => {
    if (released) return;
    released = true;
    if (refresher !== null) clearInterval(refresher);
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // 忽略关闭失败，继续清理锁文件。
      }
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // 锁已被陈锁接管时可能不存在。
      }
    }
  };
  try {
    if (fd !== null) {
      // H5：持锁期间刷新锁 mtime，超过 LOCK_STALE_MS 的长操作不会被第二获取方当陈锁抢走。
      const touch = () => {
        try {
          const now = new Date();
          fs.utimesSync(lockPath, now, now);
        } catch {
          // 锁文件被异常移除时忽略；finally 仍会尝试清理。
        }
      };
      touch();
      refresher = setInterval(touch, Math.max(50, Math.floor(LOCK_STALE_MS / 3)));
      refresher.unref();
    }
    const result = fn();
    if (result && typeof result.then === 'function') {
      // 异步 fn：持锁直至 promise 落定（期间 mtime 刷新持续生效）。
      asyncPending = true;
      return result.then(
        (value) => {
          cleanup();
          return value;
        },
        (err) => {
          cleanup();
          throw err;
        },
      );
    }
    return result;
  } catch (err) {
    cleanup();
    throw err;
  } finally {
    // 仅同步路径：fn 正常返回时在此释放。
    if (!asyncPending) cleanup();
  }
}
