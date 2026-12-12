// Verify Plan — 验证计划加载与选择结果解析（零依赖）。
//
// 计划文件（默认放 .agents/config/verify-plan.json，可用 --verify-plan 指定）：
//   {
//     "commands": ["npm test", "npm run lint"],
//     "impact": {
//       "command": "node .agents/scripts/test-impact.mjs",
//       "filesFlag": "--files",
//       "maxFiles": 20,
//       "timeoutMs": 30000
//     }
//   }
//
// 选择器契约：以 `impact.command <filesFlag> a,b,c` 调用，stdout 打印 JSON：
//   { "commands": ["..."] }  → 按选测命令执行（selected）
//   { "mode": "full" }       → 执行计划全量（full）
// 非零退出、空输出、非法 JSON、无 commands → 回退全量并标记 fallback-full。
import fs from 'node:fs';
import path from 'node:path';

export const VERIFY_PLAN_REL = path.join('.agents', 'config', 'verify-plan.json');

function planError(message) {
  const err = new Error(message);
  err.code = 'VERIFY_PLAN';
  return err;
}

export function validateVerifyPlan(plan) {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) {
    throw planError('验证计划必须是 JSON 对象');
  }
  if (!Array.isArray(plan.commands)) throw planError('commands 必须是字符串数组');
  const commands = plan.commands.map((c) => String(c || '').trim()).filter(Boolean);
  if (!commands.length) throw planError('commands 不能为空');
  let impact = null;
  if (plan.impact != null) {
    if (typeof plan.impact !== 'object' || Array.isArray(plan.impact)) {
      throw planError('impact 必须是对象');
    }
    const command = String(plan.impact.command || '').trim();
    if (!command) throw planError('impact.command 不能为空');
    const filesFlag = plan.impact.filesFlag == null ? '--files' : String(plan.impact.filesFlag);
    if (!filesFlag.startsWith('--')) throw planError('impact.filesFlag 必须以 -- 开头');
    const maxFiles = plan.impact.maxFiles == null ? 20 : Number(plan.impact.maxFiles);
    if (!Number.isInteger(maxFiles) || maxFiles < 1 || maxFiles > 200) {
      throw planError('impact.maxFiles 必须是 1–200 的整数');
    }
    const timeoutMs = plan.impact.timeoutMs == null ? null : Number(plan.impact.timeoutMs);
    if (timeoutMs != null && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
      throw planError('impact.timeoutMs 必须是正数');
    }
    impact = { command, filesFlag, maxFiles, ...(timeoutMs ? { timeoutMs } : {}) };
  }
  return { commands, impact };
}

export function loadVerifyPlan(target, file) {
  const abs = path.resolve(target, file || VERIFY_PLAN_REL);
  let raw;
  try {
    raw = fs.readFileSync(abs, 'utf8');
  } catch (err) {
    throw planError(`无法读取验证计划 ${file}: ${err.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw planError(`验证计划不是合法 JSON ${file}: ${err.message}`);
  }
  return validateVerifyPlan(parsed);
}

export function parseSelectorOutput(text) {
  const raw = String(text || '').trim();
  if (!raw) return { mode: 'fallback-full', reason: 'empty-output' };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { mode: 'fallback-full', reason: 'invalid-json' };
  }
  if (parsed?.mode === 'full') return { mode: 'full', reason: 'selector-full' };
  const commands = Array.isArray(parsed?.commands)
    ? parsed.commands.map((c) => String(c || '').trim()).filter(Boolean)
    : [];
  if (!commands.length) return { mode: 'fallback-full', reason: 'no-commands' };
  return { mode: 'selected', reason: 'selector', commands };
}
