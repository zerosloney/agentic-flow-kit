import os from 'node:os';
import { Worker, isMainThread, workerData } from 'node:worker_threads';
import { scanOneFile } from './secrets-scan-core.mjs';

// 阻塞式并行扫描池：主线程必须保持同步 API，结果经 SharedArrayBuffer + Atomics 回传。
// 关键不变量：
// 1) worker 在调用方 spawn git ls-files 之前启动、并在 Atomics.wait 上挂起，
//    使数十 ms 的线程启动与 git spawn 重叠（调用方先 startScanPool 再跑 git）；
// 2) dispatch 把完整文件清单写进共享 SAB 后唤醒 worker，worker 只扫自己的轮转分片；
// 3) 任何失败（溢出 / 超时 / worker 异常）run() 返回 null，调用方整体回退串行路径，
//    保证检测结果与串行完全一致。

const GATE_TIMEOUT_MS = 60_000;
const RESULT_TIMEOUT_MS = 60_000;
const SERIAL_THRESHOLD = 64; // 文件过少时并行收益不抵调度开销
const ENV_POOL = Number.parseInt(process.env.FLOW_KIT_SECRETS_POOL || '', 10);
const DEFAULT_POOL = Math.min(6, Math.max(2, Math.floor((os.cpus()?.length || 4) / 2)));

const LIST_SAB_BYTES = 4 * 1024 * 1024; // 文件清单共享缓冲；超限整体回退串行
const RESULT_SAB_BYTES = 1024 * 1024; // 每 worker 结果缓冲（命中串已脱敏，体积小）

function poolSize() {
  if (Number.isFinite(ENV_POOL) && ENV_POOL >= 1) return ENV_POOL;
  return DEFAULT_POOL;
}

if (!isMainThread && workerData) {
  // worker 入口：与主线程共用同一份 secrets-guard 检测逻辑（单源，无重写）
  const { gate, listSab, resultSab, k, size, target, opts } = workerData;
  const gate32 = new Int32Array(gate, 0, 4);
  const result32 = new Int32Array(resultSab, 0, 1);
  try {
    // 挂起等主线程写完文件清单：gate[1] = 清单字节长度（>0 就绪，<0 失败）
    // 注意 Atomics.wait 命中已变化的值时返回 'not-equal'，同样代表清单已就绪
    const gateState = Atomics.wait(gate32, 1, 0, GATE_TIMEOUT_MS);
    if ((gateState !== 'ok' && gateState !== 'not-equal') || Atomics.load(gate32, 1) <= 0) {
      Atomics.store(result32, 0, -1);
    } else {
      const listLen = Atomics.load(gate32, 1);
      const files = JSON.parse(Buffer.from(listSab, 0, listLen).toString('utf8'));
      // 轮转分片：k 号 worker 扫 i % size === k 的文件，聚合时按原序回填
      const slice = [];
      for (let i = k; i < files.length; i += size) slice.push(files[i]);
      const baselineFiles = new Set(opts.baselineFiles);
      const results = slice.map((f) =>
        scanOneFile(target, f, {
          baselineFiles,
          exemptions: opts.exemptions,
          entropyThreshold: opts.entropyThreshold,
        }));
      const json = Buffer.from(JSON.stringify(results), 'utf8');
      const out = new Uint8Array(resultSab, 4);
      if (4 + json.length > resultSab.byteLength) {
        Atomics.store(result32, 0, -1);
      } else {
        out.set(json);
        Atomics.store(result32, 0, json.length);
      }
    }
  } catch (err) {
    if (process.env.FLOW_KIT_SECRETS_POOL_DEBUG) console.error('[secrets-pool worker]', err && err.stack || err);
    Atomics.store(result32, 0, -1);
  }
  Atomics.notify(result32, 0);
}

/**
 * 启动扫描池（不阻塞）：必须在调用方 spawn git 之前调用以重叠线程启动。
 * 返回 { run(files), dispose() }；启动失败返回 null，调用方走串行。
 */
export function startScanPool(target, { baselineFiles, exemptions, entropyThreshold } = {}) {
  if (!isMainThread) return null;
  const size = poolSize();
  const opts = {
    baselineFiles: Array.from(baselineFiles || []),
    exemptions: exemptions || [],
    entropyThreshold,
  };
  const workers = [];
  const gates = [];
  const resultSabs = [];
  try {
    const listSab = new SharedArrayBuffer(LIST_SAB_BYTES);
    for (let k = 0; k < size; k++) {
      const gate = new SharedArrayBuffer(16);
      gates.push(gate);
      const resultSab = new SharedArrayBuffer(4 + RESULT_SAB_BYTES);
      resultSabs.push(resultSab);
      workers.push(
        new Worker(new URL(import.meta.url), {
          workerData: { gate, listSab, resultSab, k, size, target, opts },
        }),
      );
    }
    return {
      run(files) {
        if (!Array.isArray(files) || files.length < SERIAL_THRESHOLD) return null;
        const listJson = Buffer.from(JSON.stringify(files), 'utf8');
        if (listJson.length + 16 > LIST_SAB_BYTES) return null;
        try {
          new Uint8Array(listSab).set(listJson);
          for (const gate of gates) {
            const g = new Int32Array(gate, 0, 4);
            Atomics.store(g, 1, listJson.length);
            Atomics.notify(g, 1);
          }
          const decoded = new Array(size);
          for (let k = 0; k < size; k++) {
            const r32 = new Int32Array(resultSabs[k], 0, 1);
            // 'not-equal' = 该 worker 已先于等待完成，同样是成功
            const state = Atomics.wait(r32, 0, 0, RESULT_TIMEOUT_MS);
            const len = Atomics.load(r32, 0);
            if ((state !== 'ok' && state !== 'not-equal') || len <= 0) return null;
            decoded[k] = JSON.parse(Buffer.from(resultSabs[k], 4, len).toString('utf8'));
            // 轮转分片长度校验，防 worker 与主线程清单不一致
            if (!Array.isArray(decoded[k]) || decoded[k].length !== expectedChunkLen(files.length, size, k)) {
              return null;
            }
          }
          const results = new Array(files.length);
          for (let i = 0; i < files.length; i++) {
            results[i] = decoded[i % size][Math.floor(i / size)];
          }
          return results;
        } catch {
          return null;
        }
      },
      dispose() {
        for (const w of workers) w.terminate();
      },
    };
  } catch {
    for (const w of workers) w.terminate();
    return null;
  }
}

function expectedChunkLen(total, size, k) {
  return Math.floor((total - 1 - k) / size) + 1;
}
