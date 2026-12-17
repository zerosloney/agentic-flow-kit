// 运行时脚本 JSON 读取单源（CJS 实现，供 .cjs hooks 与 ESM 脚本共用）。
// 放在脚本目录而不是 import src/：这些文件随包分发、经 flow-kit run/hook 在包内执行，
// 不依赖 src/ 的打包布局；被复制进目标项目的技能脚本不在本单源范围。
const fs = require('node:fs');

// 严格档：解析失败带上文件路径，避免损坏数据以裸 SyntaxError 逃逸。
function readJsonSync(file) {
  const text = fs.readFileSync(file, 'utf8');
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (err) {
    throw new Error(`invalid JSON: ${file} (${err.message})`);
  }
}

// 宽容档：文件缺失或内容损坏一律 null，供可选配置使用；调用方须自行判定缺省语义。
function readJsonOrNull(file) {
  try {
    return readJsonSync(file);
  } catch {
    return null;
  }
}

module.exports = { readJsonSync, readJsonOrNull };
