// process-tree 的纯函数单测：进程表解析与后代收集。
// 为什么单测：杀树的实际路径跨平台不同（Windows 走 taskkill /T，POSIX 走进程组 + 逐个杀），
// 「从快照里找出全部后代」这段共用逻辑在任何平台都能验。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { parseProcessTable, collectDescendants } from '../src/rules/process-tree.mjs';
import {
  MAX_CAPTURE,
  appendCapture,
  flushBuffers,
  killProcessTree,
  runTree,
} from '../src/rules/run-tree.mjs';

test('parseProcessTable 把 ps 输出拆成 父 pid → 子 pid', () => {
  const table = parseProcessTable([
    '  100    1',
    '  200  100',
    '  300  200',
    'garbage line',
  ].join('\n'));
  assert.deepEqual(table.get(1), [100]);
  assert.deepEqual(table.get(100), [200]);
  assert.deepEqual(table.get(200), [300]);
  assert.equal(table.get(300), undefined);
});

test('collectDescendants 收全部子孙，且父先于子', () => {
  const table = parseProcessTable([
    '  100    1',
    '  200  100',
    '  300  200',
    '  400  300',
    '  500  100',
    '  600    1',
  ].join('\n'));
  const descendants = collectDescendants(table, 100);
  assert.deepEqual([...descendants].sort((a, b) => a - b), [200, 300, 400, 500]);
  assert.ok(descendants.indexOf(200) < descendants.indexOf(300), '父必须先于子');
  assert.ok(descendants.indexOf(300) < descendants.indexOf(400), '父必须先于子');
  assert.ok(!descendants.includes(600), '别人的后代不归我');
});

test('collectDescendants 不被环带偏，也不重复计数', () => {
  const table = parseProcessTable([
    '  100    1',
    '  200  100',
    '  100  200',
  ].join('\n'));
  const descendants = collectDescendants(table, 100);
  assert.deepEqual(descendants, [200]);
});

test('空快照不炸', () => {
  assert.deepEqual(collectDescendants(parseProcessTable(''), 100), []);
});

function createFakeChild(pid = 4242) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killCalls = [];
  child.kill = (sig) => {
    child.killCalls.push(sig);
  };
  return child;
}

function createFakeTimers() {
  const timers = [];
  const cleared = [];
  let nextId = 1;
  return {
    timers,
    cleared,
    setTimer(fn, ms) {
      const id = nextId++;
      timers.push({ id, fn, ms });
      return id;
    },
    clearTimer(id) {
      cleared.push(id);
    },
  };
}

test('MAX_CAPTURE 与 appendCapture 正确截断尾部字符', () => {
  assert.equal(MAX_CAPTURE, 8 * 1024 * 1024);
  assert.equal(appendCapture('abc', 'def', 10), 'abcdef');
  assert.equal(appendCapture('abc', 'def', 4), 'cdef');
  assert.equal(appendCapture('', Buffer.from('hello'), 3), 'llo');
});

test('flushBuffers 写入非空输出并清空缓冲，忽略管道关闭异常', () => {
  const writes = [];
  const state = { outBuf: 'out-text', errBuf: 'err-text' };
  flushBuffers(state, (fd, data) => {
    writes.push([fd, data]);
  });
  assert.deepEqual(writes, [
    [1, 'out-text'],
    [2, 'err-text'],
  ]);
  assert.equal(state.outBuf, '');
  assert.equal(state.errBuf, '');

  const emptyWrites = [];
  flushBuffers({ outBuf: '', errBuf: '' }, (fd, data) => {
    emptyWrites.push([fd, data]);
  });
  assert.deepEqual(emptyWrites, []);

  const errState = { outBuf: 'a', errBuf: 'b' };
  assert.doesNotThrow(() => {
    flushBuffers(errState, () => {
      throw new Error('EPIPE');
    });
  });
  assert.equal(errState.outBuf, '');
  assert.equal(errState.errBuf, '');
});

test('killProcessTree 在 win32 下优先 taskkill /T /F，失败时回退并吞掉异常', () => {
  const spawnCalls = [];
  const childOk = createFakeChild(1234);
  killProcessTree(childOk, {
    platform: 'win32',
    spawnSyncFn: (cmd, args, opts) => {
      spawnCalls.push({ cmd, args, opts });
      return { status: 0 };
    },
  });
  assert.deepEqual(spawnCalls, [
    { cmd: 'taskkill', args: ['/PID', '1234', '/T', '/F'], opts: { stdio: 'ignore' } },
  ]);
  assert.deepEqual(childOk.killCalls, []);

  const childFallback = createFakeChild(5678);
  killProcessTree(childFallback, {
    platform: 'win32',
    spawnSyncFn: () => ({ status: 1 }),
  });
  assert.deepEqual(childFallback.killCalls, ['SIGKILL']);

  const childThrows = createFakeChild(9999);
  childThrows.kill = () => {
    throw new Error('ESRCH');
  };
  assert.doesNotThrow(() => {
    killProcessTree(childThrows, {
      platform: 'win32',
      spawnSyncFn: () => ({ status: 128 }),
    });
  });
});

test('killProcessTree 在 POSIX 下逆序杀后代、杀进程组并兜底杀外壳，且吞掉异常', () => {
  const table = parseProcessTable([
    '  100    1',
    '  200  100',
    '  300  200',
  ].join('\n'));
  const killed = [];
  const child = createFakeChild(100);
  child.kill = (sig) => {
    killed.push(['child', sig]);
    throw new Error('already exited');
  };

  assert.doesNotThrow(() => {
    killProcessTree(child, {
      platform: 'linux',
      snapshotFn: () => table,
      killProcess: (pid, sig) => {
        killed.push([pid, sig]);
        if (pid === 300 || pid === -100) throw new Error('ESRCH');
      },
    });
  });

  assert.deepEqual(killed, [
    [300, 'SIGKILL'],
    [200, 'SIGKILL'],
    [-100, 'SIGKILL'],
    ['child', 'SIGKILL'],
  ]);
});

test('runTree 正常退出与信号退出：设置 detached、捕获输出、清定时器并延迟 10ms 刷新退出', () => {
  const spawnArgs = [];
  const writes = [];
  const exits = [];
  const fakeTimers = createFakeTimers();
  let spawnedChild;

  const { child, state } = runTree(['5000', 'echo hi'], {
    platform: 'linux',
    spawnFn: (cmd, opts) => {
      spawnArgs.push({ cmd, opts });
      spawnedChild = createFakeChild(321);
      return spawnedChild;
    },
    writeSync: (fd, data) => writes.push([fd, data]),
    exit: (code) => exits.push(code),
    setTimer: fakeTimers.setTimer,
    clearTimer: fakeTimers.clearTimer,
  });

  assert.equal(child, spawnedChild);
  assert.deepEqual(spawnArgs, [
    { cmd: 'echo hi', opts: { shell: true, stdio: ['ignore', 'pipe', 'pipe'], detached: true } },
  ]);
  assert.equal(fakeTimers.timers.length, 1);
  assert.equal(fakeTimers.timers[0].ms, 5000);

  child.stdout.emit('data', 'hello ');
  child.stderr.emit('data', 'warn');
  assert.equal(state.outBuf, 'hello ');
  assert.equal(state.errBuf, 'warn');

  child.emit('exit', 0, null);
  assert.deepEqual(fakeTimers.cleared, [fakeTimers.timers[0].id]);
  assert.equal(exits.length, 0);
  assert.equal(fakeTimers.timers.length, 2);
  assert.equal(fakeTimers.timers[1].ms, 10);

  fakeTimers.timers[1].fn();
  assert.deepEqual(writes, [
    [1, 'hello '],
    [2, 'warn'],
  ]);
  assert.deepEqual(exits, [0]);

  const sigExits = [];
  const sigTimers = createFakeTimers();
  const sigRes = runTree(['0', 'sleep 1'], {
    platform: 'win32',
    spawnFn: (cmd, opts) => {
      assert.equal(opts.detached, false);
      return createFakeChild(654);
    },
    writeSync: () => {},
    exit: (code) => sigExits.push(code),
    setTimer: sigTimers.setTimer,
    clearTimer: sigTimers.clearTimer,
  });
  assert.equal(sigTimers.timers.length, 0);
  sigRes.child.emit('exit', 0, 'SIGTERM');
  assert.equal(sigTimers.timers.length, 1);
  sigTimers.timers[0].fn();
  assert.deepEqual(sigExits, [1]);
});

test('runTree 发生 error 事件时清定时器、立即刷新缓冲并退出 1', () => {
  const writes = [];
  const exits = [];
  const fakeTimers = createFakeTimers();

  const { child } = runTree(['1000', 'bad-cmd'], {
    platform: 'win32',
    spawnFn: () => createFakeChild(111),
    writeSync: (fd, data) => writes.push([fd, data]),
    exit: (code) => exits.push(code),
    setTimer: fakeTimers.setTimer,
    clearTimer: fakeTimers.clearTimer,
  });

  child.stderr.emit('data', 'boom');
  child.emit('error', new Error('spawn failed'));

  assert.deepEqual(fakeTimers.cleared, [fakeTimers.timers[0].id]);
  assert.deepEqual(writes, [[2, 'boom']]);
  assert.deepEqual(exits, [1]);
});

test('runTree 超时后杀进程树、刷新缓冲、向 fd 3 写 ETIMEDOUT 并退出 124', () => {
  const writes = [];
  const exits = [];
  const taskkills = [];
  const fakeTimers = createFakeTimers();

  const { child } = runTree(['250', 'hang'], {
    platform: 'win32',
    spawnFn: () => createFakeChild(777),
    spawnSyncFn: (cmd, args) => {
      taskkills.push([cmd, ...args]);
      return { status: 0 };
    },
    writeSync: (fd, data) => {
      writes.push([fd, data]);
      if (fd === 3) throw new Error('EBADF');
    },
    exit: (code) => exits.push(code),
    setTimer: fakeTimers.setTimer,
    clearTimer: fakeTimers.clearTimer,
  });

  child.stdout.emit('data', 'partial');
  assert.equal(fakeTimers.timers.length, 1);
  assert.equal(fakeTimers.timers[0].ms, 250);

  fakeTimers.timers[0].fn();
  assert.deepEqual(taskkills, [['taskkill', '/PID', '777', '/T', '/F']]);
  assert.deepEqual(writes, [
    [1, 'partial'],
    [3, 'ETIMEDOUT'],
  ]);
  assert.deepEqual(exits, [124]);
});
