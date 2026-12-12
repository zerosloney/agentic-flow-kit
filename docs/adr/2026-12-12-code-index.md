---
状态: accepted
日期: 2026-12-12
主题: code-index
---
# ADR — Runtime 代码语义索引：符号 + 导入 + 反向引用
<!-- 本仓自用 ADR；对应「代码语义索引接进 runtime 上下文」 -->

## 背景
L2 混合运行时的上下文目前只有 goal、git status/head、AGENTS.md、历史步骤和验证输出。代码理解完全交给宿主 CLI，引擎无法回答“这个目标涉及哪些文件/符号”，也无法把变更影响面稳定地放进每一步的上下文。

直接引入向量库/AST/语言服务器会破坏零依赖，并且需要为 10+ 语言维护解析器。当前需要的是**可解释、可缓存、零依赖**的代码地图。

## 决策
**进，做轻量符号索引，不做向量/完整 AST**：

| 件 | 落点 | 行为 |
|---|---|---|
| 索引 | `src/runtime/code-index.mjs` 的 `buildCodeIndex` | 扫描源码扩展名，正则提取函数/类/接口/类型/变量与 import/require/use；跳过 `.git`、`.agents`、`node_modules`、构建目录；单文件 ≤256KB、总量 ≤2000 文件。 |
| 缓存 | `.agents/cache/code-index.json` | 按 `mtimeMs + size` 增量复用；文件变化只重解析该文件；运行态、gitignore、可重建。 |
| 查询 | `queryCodeIndex` | 用 goal token、变更文件、导入关系排序；返回 Top N 文件的符号、导入与命中原因（`path:` / `symbol:` / `changed` / `imports-changed:` / `imported-by:`）。 |
| 上下文 | `buildRuntimeContext` | 把查询结果作为 `context.code` 注入每一步 executor ticket；超预算时只保留 Top 5 文件/12 符号。 |
| CLI | `flow-kit runtime run --code-index auto|off` | 默认 `auto`；`off` 时不建索引、不注入 code 字段。 |

纪律：
- 只读取源码文本，不联网、不写入源码；索引缓存只进 `.agents/cache/`。
- 不声称类型解析/语义理解：这是词法符号 + 导入图 + 反向引用排序；不做跨语言类型系统。
- 查询结果只给符号/导入/行号，不把整文件内容塞进 prompt。
- 不新增 mechanism-registry 行：它是 runtime 上下文能力，不是门禁。

## 备选与取舍
| 方案 | 关键取舍 | 风险 | 为什么没选 |
|---|---|---|---|
| 不接代码索引 | 零改动 | runtime 上下文仍靠宿主；变更影响面不稳定 | 无法回答“目标涉及哪些代码” |
| 向量索引 / embeddings | 语义召回强 | 依赖模型/向量库/网络；零依赖破坏；不可解释 | 与仓库约束冲突 |
| 完整 AST / LSP | 精确 | 多语言解析器与构建成本高；语言服务器生命周期复杂 | 先做轻量层 |
| 正则符号 + 导入图（选定） | 零依赖、可解释、增量 | 误报/漏报；不做类型解析 | 在可交付与语义能力之间取平衡 |

## 后果
- runtime 每一步 context 会多出 `code` 字段；goal 含英文符号名或变更文件时召回最明显；纯中文 goal 主要靠 changedFiles/import 关系。
- 索引可能包含测试文件与生成源码（常见目录已跳过，但项目自定义目录不排除）；需要时用 `.gitignore` 或后续 include/exclude 配置收窄。
- 大仓扫描受 2000 文件 / 256KB 单文件上限约束；超限部分不索引，不静默当“已覆盖全部代码”。
- 索引是词法启发式：接口实现、重载、动态导入、别名等关系可能漏；运行时仍应配合宿主代码检索。
