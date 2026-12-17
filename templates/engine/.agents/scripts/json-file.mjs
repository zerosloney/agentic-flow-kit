// ESM 面：复用 json-file.cjs 的唯一实现，避免 CJS hooks 与 ESM 脚本各养一份。
// 放在脚本目录而不是 import src/：这些文件随包分发、经 flow-kit run/hook 在包内执行，
// 不依赖 src/ 的打包布局；被复制进目标项目的技能脚本不在本单源范围。
import jsonFile from './json-file.cjs';

export const { readJsonSync, readJsonOrNull } = jsonFile;
