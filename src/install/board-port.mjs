// board-port.mjs — 看板端口解析单源（ensure-board.mjs / auto-tour.mjs 共用，2026-11-11 抽取前各自复制同构段）
// 口径：显式 --port（绝对值，不吃槽位偏移）> engine.json boardPort（配置基线）> BASE_BOARD_PORT，
//   再按槽位偏移 slot×10（FLOW_KIT_BOARD_SLOT 优先，旧名 SHIPYARD_SLOT 兼容；非数字按 0）。
// 自包含（2026-11-24）：原 import 的 scripts/verify/e2e/ports.mjs 属抽取前另一项目、不随包分发，
//   安装目标里不存在，ensure-board / auto-tour 一跑即 ERR_MODULE_NOT_FOUND——基线端口与槽位偏移落回本文件。
import fs from 'node:fs';
import path from 'node:path';

export const BASE_BOARD_PORT = 8933; // 看板基端口（ports.mjs 不再是单源，字面量落此处）

/** 槽位偏移：给定端口叠加 slot×10。槽位号取 FLOW_KIT_BOARD_SLOT（优先），旧名 SHIPYARD_SLOT 兼容；
 * 非数字 / 负数 / 非整数按 0（board-port-clamp）；偏移后须在 1..65535，越界回落原端口不偏移。 */
export function shiftPort(port) {
  const slot = Number(process.env.FLOW_KIT_BOARD_SLOT ?? process.env.SHIPYARD_SLOT);
  const valid = Number.isInteger(slot) && slot >= 0 ? slot : 0;
  const shifted = port + valid * 10;
  return shifted >= 1 && shifted <= 65535 ? shifted : port;
}

/** 解析看板基端口。explicit 传调用方的 --port 原始字符串；root 为仓库根（engine.json 定位用）。 */
export function resolveBoardPort({ explicit = '', root } = {}) {
  // 显式端口 = 绝对值，不吃槽位偏移（逃生口）；用户显式给出的值非法（非整数/越界）不静默回落，
  // 抛 BAD_PORT 用法错（exit.mjs 已登记）——静默回落会把错配的看板端口变成「看起来正常」。
  // 槽位偏移与 engine.json 配置基线仍保持回落/钳制语义（见 shiftPort 与下方 try/catch）。
  if (explicit) {
    const p = Number(explicit);
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      const err = new Error(`--port 须为 1..65535 的整数：${explicit}`);
      err.code = 'BAD_PORT';
      throw err;
    }
    return p;
  }
  // 基端口取引擎配置（init 询问值）；无配置或解析失败回落基线；再叠加槽位偏移（board-slot-strict）
  let configured = BASE_BOARD_PORT;
  try {
    configured = Number(JSON.parse(fs.readFileSync(path.join(root, '.agents', 'config', 'engine.json'), 'utf8')).options.boardPort) || BASE_BOARD_PORT;
  } catch { /* 无配置回落基线 */ }
  return shiftPort(configured);
}
