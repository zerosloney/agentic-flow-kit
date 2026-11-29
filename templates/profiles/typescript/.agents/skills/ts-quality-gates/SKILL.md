---
name: ts-quality-gates
description: TypeScript 质量门——类型检查(tsc)、代码规约(eslint/biome)、重复代码(jscpd)与单测覆盖率四道确定性门的手动触发入口；内置工具探针、报告解读与补测优先级排序；供「改动是否有类型与测试兜住 / 哪些模块需补测 / 复杂度与重复是否超标」使用。命令入口 .agents/skills/ts-quality-gates/scripts/quality-gates.mjs。
---

# ts-quality-gates — TypeScript 质量门（手动触发）

TypeScript/Node 前后端工程代码质量诊断门，与 ub-mode 三阶段纪律对位：

| ub-mode 门 | 工具选型 | 检查维度 | 判据 |
|---|---|---|---|
| Type Safe (Make it Work) | **tsc** (`--noEmit`) / **vue-tsc** | 强类型契约、类型收窄与隐式 any | 零编译报错，无未决类型断裂 |
| Linter (Then Make it Right) | **eslint** / **biome** / **oxlint** | 代码规范、反模式与潜在缺陷 | 零 error 退出 |
| Dryer (Then Make it Right) | **jscpd** | 结构重复、代码坏味道 | 重复率与 token 阈值 |
| Tester (Follow Practice) | **vitest** / **jest** / **node --test** | 单元测试与分支/行覆盖率 | 测试全绿且覆盖率达标 |

下文 `qg` 代指 `node .agents/skills/ts-quality-gates/scripts/quality-gates.mjs`。

## 触发 / 不触发

- **触发**：「TS/JS 质量现状盘点 / 这次改动是否有类型和单测兜住 / 哪些模块该先补测试 / 复杂度与重复率是否超标」；改动涉及公共模块、复杂类型或核心业务逻辑；补测后验证测试有效性。
- **不触发**：纯文档或静态资源改动；只想快速运行单测（直接 `npm test` 或 `npx vitest`）。
- **不替代** `verify` 门禁：本技能是**手动触发**的深度诊断工具，不阻断常规小提交。

## 0. 前置探测

```bash
qg doctor
```

打印各项检查工具的就位状态：Node.js、Package Manager（npm/pnpm/yarn）、TypeScript（tsc）、Linter、单测框架。缺装时给出推荐安装指令。

## 1. 核心门禁

```bash
qg typecheck                   # 运行 tsc --noEmit 校验全局类型
qg lint                        # 运行 linter (eslint/biome) 校验代码规范
qg dup [--threshold 10]        # 运行结构重复度检测 (jscpd)
qg cov                         # 运行单元测试并收集覆盖率报告
qg all                         # 一键按序运行：typecheck → lint → dup → cov
```

退出码规范：
- `0`：门禁全部通过；
- `1`：门禁未达标（类型报错、Lint 错误、覆盖率不达标）；
- `2`：环境错误、配置缺失或采集异常（退出码 2 严禁视为通过）。

产物输出目录统一归档至 `.agents/tmp/quality-gates/ts/`。
