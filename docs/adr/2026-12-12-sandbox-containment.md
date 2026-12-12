---
状态: accepted
日期: 2026-12-12
主题: sandbox-containment
---
# ADR — 无 MCP 宿主的容器纵深：硬化容器入口与 containment 提示
<!-- 本仓自用 ADR；对应「AI-Native 差距」第三批第 2 项 -->

## 背景
Guard MCP 与 `--guard-strict` 只覆盖支持 MCP / 权限模型的宿主。仍有宿主既无项目级 hooks、也无 MCP（如 pi / cline / dsh）：引擎无法在工具调用前拦截，原生写/命令只能靠 git 钩子事后兜底。

对这些宿主，唯一能真正约束“动作面”的纵深是**让 Agent 在容器内运行**：宿主机上的写/命令被容器边界隔离，凭据与网络也可收窄。仓库已有 `devcontainer` 生成与 `sandbox exec`，但缺少一个可直接启动 Agent 会话的入口，也缺少对「该宿主只能靠容器」的体检提示。

## 决策
**进，补齐容器纵深的两个缺口，不新增门禁机制**：

| 件 | 落点 | 行为 |
|---|---|---|
| 硬化容器参数 | `buildContainerRunArgs` | 所有 sandbox 容器统一加 `--init`、`--cap-drop ALL`、`--security-opt no-new-privileges`；保留非 root `--user`、网络模式与环境变量脱敏。 |
| 交互会话入口 | `flow-kit sandbox enter [--image/--network/--offline] [-- <cmd>]` | 在仓库挂载、`/workspace`、硬化参数下启动 `-it` 容器；默认 `sh`，可传宿主 Agent CLI 或包装脚本。`--dry-run` 预演完整命令。 |
| 体检提示 | `doctor` 的 `containment <host>` | 宿主既无 hooks（含 userHooks）也无 MCP 时给 advisory：原生工具无法被引擎拦截，建议 `sandbox enter` 或 devcontainer。 |

纪律：
- 容器参数硬化是默认值，不提供“关掉即更安全”的配置；需要放宽必须显式改代码/配置并过评审。
- `sandbox enter` 只提供受控入口，不自动把宿主 Agent 搬进容器；Agent 必须实际在该会话里运行，容器边界才生效。
- 不新增 mechanism-registry 行：它扩展现有 sandbox / devcontainer 主干，不是新的门禁判定。
- `doctor` 的 containment 是 advisory，不阻断常规档；enterprise 的容器承诺仍由既有 devcontainer / hardened 策略承担。

## 备选与取舍
| 方案 | 关键取舍 | 风险 | 为什么没选 |
|---|---|---|---|
| 继续只靠 git 钩子 | 零改动 | 写/命令在提交前不受控；凭据与网络暴露 | 无法覆盖无 hooks/MCP 宿主 |
| 自动把宿主 Agent 搬进容器 | 最强制 | 需要宿主 CLI 镜像、登录态与 UI 集成；跨平台复杂 | 超出安装器能力，先给受控入口 |
| 硬化容器入口 + doctor 提示（选定） | 可立即使用；边界明确 | 依赖用户实际用该入口启动会话 | 在可交付与强制力之间取平衡 |
| 关闭所有无 hooks/MCP 宿主 | 字面最强 | 现有用户不可用；与「常规档可用」冲突 | 代价错配 |

## 后果
- `sandbox exec` 与 `sandbox enter` 的容器参数更硬：`--cap-drop ALL` 可能让依赖特定 capability 的命令失败；这是有意的收紧，需在容器内显式调整。
- Windows 宿主的 `PATH` / `PATHEXT` / `COMSPEC` / `HOME` 等平台专属变量不再注入 Linux 容器，避免覆盖镜像 PATH；需要自定义时通过 `sandbox.json` 的 `passEnv` 显式放行。
- `sandbox enter --dry-run` 可在无 Docker 环境验证命令形状；真实 `enter` 需要 TTY 与可用容器引擎。
- `doctor` 对 pi / cline / dsh 等宿主新增 `containment` advisory；状态仍为 pass，不改变退出码。
- 容器内 Agent 仍可写仓库挂载目录；容器边界约束的是宿主能力、凭据与网络，不是仓库内路径。需要路径级约束时继续用 guard MCP / hooks。
