// verify-core — verify.mjs 的纯函数判据核心（零 I/O、零副作用）。
// 从 CLI 脚本下沉：计数捕获与门禁预算判定的分支可在进程内直接单测，不必 spawn 整脚本。
// verify.mjs 的其余 helper（whenItem / whenSatisfied / pushProduct 等）闭包 ROOT / fs / GATES
// 模块状态，属 e2e 取证面，保持在脚本内。
export const parseCounts = (out) => {
  const agg = /断言合计 PASS (\d+) \/ FAIL (\d+)/.exec(out || '');
  if (agg) return { passed: Number(agg[1]), failed: Number(agg[2]) };
  const all = [...(out || '').matchAll(/合计: PASS (\d+) \/ FAIL (\d+)/g)];
  if (all.length) return { passed: Number(all[all.length - 1][1]), failed: Number(all[all.length - 1][2]) };
  return null;
};

// 门禁成本预算判定：配置对象 + 键 → 正整数或 null（缺失/零/负数/非数值 = null）。
// readGateConfig（文件 I/O）留在脚本，本函数只做纯判定。
export const gateBudgetFromConfig = (config, key) => {
  const v = Number((config || {})[key]);
  return Number.isFinite(v) && v > 0 ? v : null;
};
