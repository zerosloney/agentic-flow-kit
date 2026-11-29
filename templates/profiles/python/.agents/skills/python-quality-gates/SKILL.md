---
name: python-quality-gates
description: Python 质量门——代码规约(ruff)、强类型注解(mypy/pyright)、安全与复杂度筛查及测试覆盖率四道确定性门的手动触发入口；内置虚拟环境探针、工具排查与补测优先级排序；供「改动是否有类型与测试兜住 / 哪些函数需补测 / 复杂度是否超标」使用。命令入口 .agents/skills/python-quality-gates/scripts/quality-gates.mjs。
---

# python-quality-gates — Python 质量门（手动触发）

Python 工程代码质量诊断门，与 ub-mode 三阶段纪律对位：

| ub-mode 门 | 工具选型 | 检查维度 | 判据 |
|---|---|---|---|
| Linter (Make it Work) | **ruff check** / **flake8** | 现代极速代码规约与反模式排查 | 零 error 退出 |
| Type Safe (Then Make it Right) | **mypy** / **pyright** | 强类型契约、函数签名与类型推断 | 零类型断裂报错 |
| Security & Dup (Then Make it Right) | **bandit** / **radon** | 常见安全漏洞扫描与复杂度分析 | 无高危告警 |
| Tester (Follow Practice) | **pytest** (`--cov`) | 单元测试执行与分支覆盖率收集 | 测试全绿且覆盖率达标 |

下文 `qg` 代指 `node .agents/skills/python-quality-gates/scripts/quality-gates.mjs`。

## 触发 / 不触发

- **触发**：「Python 质量现状盘点 / 这次改动是否有类型和单测兜住 / 哪些函数该先补测试 / 复杂度与安全是否超标」；改动涉及数据模型、服务接口或公共工具库；补测后验证测试有效性。
- **不触发**：纯文档或静态文件改动；只想快速运行单测（直接 `pytest`）。
- **不替代** `verify` 门禁：本技能是**手动触发**的深度诊断工具，不阻断常规小提交。

## 0. 前置探测

```bash
qg doctor
```

打印 Python 解释器（含虚拟环境检测）、Ruff、Mypy、Bandit、Pytest 的就位状态。缺装时给出推荐安装指令（如 `pip install ruff mypy pytest pytest-cov`）。

## 1. 核心门禁

```bash
qg lint                        # 运行 ruff check (或 flake8)
qg typecheck                   # 运行 mypy (或 pyright)
qg sec                         # 运行 bandit 安全筛查 (若已安装)
qg cov                         # 运行 pytest --cov 收集覆盖率
qg all                         # 一键按序运行：lint → typecheck → sec → cov
```

退出码规范：
- `0`：门禁全部通过；
- `1`：门禁未达标（类型报错、Lint 错误、覆盖率不达标）；
- `2`：环境错误、虚拟环境或核心工具缺失（退出码 2 严禁视为通过）。

产物输出目录统一归档至 `.agents/tmp/quality-gates/python/`。
