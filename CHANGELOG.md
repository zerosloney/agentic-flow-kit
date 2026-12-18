# 更新日志

本文件由 tools/gen-changelog.mjs 从 Conventional Commits 生成，勿手改；重渲染用 --write。

## [2.20.0]

### 新增

- feat(runtime): 打通单步 Guard 轨迹归因、runtime trace 与 HUD 看板联动
- feat(guard): 扩展 --guard-strict 至 Qwen 与 OpenCode 并支持 map 权限模型

### 修复

- fix(governance): 六个安全/证据面静默失败改为显式或 fail-closed
- fix(arch-guard): 去注释改为词法扫描，避免行注释吞掉后续代码
- fix(runtime): 断点状态原子落盘并显式报损坏

### 文档

- docs: 同步文档与代码实现口径（guard-strict 宿主、runtime trace、CI 与计数）
- docs: 瘦身 CLAUDE.md 至常驻预算内并收敛工作流执行面说明

### 其他

- test(cli-mcp): 用法提示断言对齐 error.mcpUsage 单源
- refactor(engine): 交付脚本 JSON 读取收敛到 json-file 单源
- refactor(hygiene): 存量裸 catch 清零，卫生门切换零基线
- refactor(tools): 收尾内联 argv 解析并启用零基线卫生门
- refactor(tools): 六个工具的内联 argv 解析迁到 parseToolArgs
- refactor(workflow): 收敛子进程终止与工具参数解析
- refactor(install): 收敛 delivery JSON 读取并迁移测试临时目录
- test: 新增源码卫生门，拦新增裸 catch 与裸 JSON 读取

## [2.18.0]

### 新增

- feat(workflow): 收紧 L0 判据并对扩面提交拒绝 L0 豁免（R10-1c）
- feat(confirm): 进入 approved 的委托引文必须表达计划批准意图（R10-1b）
- feat(docs): 模块地图零漂移检查与 30 分钟上手路径（R10-4）
- feat(memory): 记忆引用落台账、注入效果度量与 BM25 检索
- feat(install): 安装摘要输出保证矩阵与密钥 advisory
- feat(confirm): 意图保真 v2 — done 门台账优先、篡改交叉校验与脚本化撤销
- feat(runtime): 聚合运行指标并给 guard 加每 run 配额
- feat(runtime): 验证计划支持多命令与影响面选测
- feat(runtime): 运行结果回流台账并补全修复上下文
- feat(runtime): 代码符号索引接入运行时上下文
- feat(runtime): Guard Gateway 接入运行时验证
- feat(runtime): L2 混合运行时（宏循环/上下文/验证/预算/续跑）
- feat(sandbox): 容器纵深与无 MCP 宿主 containment
- feat(metrics): 汇总 Guard MCP 审计拒绝与 fail-closed
- feat(guard): guard_patch / guard_delete 与 strict allow 扩展
- feat(guard): --guard-strict 原生工具收窄与 doctor 对账
- feat(ai-native): 保证矩阵、评测 v2、evolve 闭环与 guard MCP 接线

### 修复

- fix(tools): module-map 归一化换行符以兼容 Windows CRLF
- fix(confirm): 补齐承诺面指纹勾选与证据归一口径并收口 #82/#67

### 文档

- docs: 同步 R10-1 发布门关闭与 R10-4 落地状态

## [2.17.6]

### 修复

- fix(install): 向导可降回 standard 档，add-host 拒绝全局配置旗标

## [2.17.5]

### 修复

- fix(install): 既有安装清空 packs 生效，并校正档位 CI 分层遗留文案

### 其他

- refactor(tiers): 档位仅区分工程治理，team CI 收窄为纯业务门禁

## [2.17.4]

### 新增

- feat(doctor): 新增 dangling references 检查，点名存量安装残留指针
- feat(lint): 新增 closure / directives 检查面，安装产物不得悬空引用未安装目标
- feat(render): 模板支持 flow-kit:if pack/tier 条件块，标记行渲染后不出现

### 修复

- fix(templates): 消除全部悬空引用——可选包与 lean 裁剪目标改条件块，mechanism-registry 升核心
- fix(docs): 包内文档输出剥除条件标记行，内容保留

### 文档

- docs: 记录条件块语法与引用闭包检查约定

### 其他

- refactor(install): 引用判定抽为共享模块 references.mjs，prune 复用

## [2.17.3]

### 修复

- fix(engine): check-scope-range 对合并提交只留人工改动件，机械合并产物不再误判越界（issue #109）
- fix(rules): collectDiff 补 maxBuffer，大 diff 不再报空原因的 git diff 失败（issue #108）

## [2.17.2]

### 修复

- fix(doctor): 汇总行在仅告警时点名提示数，不再打印「全过」
- fix(hosts): claude 根记忆壳去掉端口事实行，只留 AGENTS.md 指针
- fix(prune): 删孤儿前扫入站引用，仍被引用的默认跳过并列出位置，--force 才删
- fix(engine): 承诺面指纹归一补「状态」列，spec 验收表关单回填不再被判承诺面漂移

## [2.17.1]

### 修复

- fix(install): solo/lean 档保留单文件 workflow/specs/_TEMPLATE.md，打通 L2/L3 规格闭环

## [2.17.0]

### 新增

- feat(tui): 安装/升级向导支持档位与能力包选择，HUD 展示已启用 Packs
- feat(install): 落地三层产物切分、档位分化（solo/team）、--pack 能力包与 flow-kit docs 命令

### 修复

- fix(tests): owner-digest 夹具评审月份改用动态当月，修复跨月窗口边界失败

### 文档

- docs: 同步 README 与 CLAUDE.md 的档位、--pack 能力包与 flow-kit docs 说明
- docs: 同步 2.16.2 现状（关单改动面对账门、policy 符号校验、落地页升 v2.16.2）

### 其他

- refactor(templates): 精简用户侧工作流模板去考古化并移除通用 .gitattributes 栈残留

## [2.16.2]

### 新增

- feat(stage-gates): 关单改动面对账硬前置 scopeGate（issue #104）

### 修复

- fix(policy): 机制登记校验行内引用的 kit 导出存在（issue #106）

### 文档

- docs(site): 落地页顶部导航新增完整手册跳转（handbook.html）
- docs: 全量同步文档与代码现状，手册页改名 handbook.html 并挂落地页入口

### 其他

- refactor(engine): check-scope 范围采集抽成 rangeChanges 共享单源（issue #104 前置）
- test(check-scope): 重建关单对账脚本的测试护栏，plan 不可读按契约 exit 2（issue #105）

## [2.16.1]

### 修复

- fix(workflow): scope 对账不计 plans 模板，白名单补根 .gitignore / package.json 与 manifest 托管件（issue #103）
- fix(install): 无基线时从 git 历史找回工具原文作三方合并 base（issue #102）

## [2.16.0]

### 新增

- feat(delivery): import metrics and link incidents
- feat(delivery): add health check gate
- feat(delivery): add runtime feedback loop
- feat(delivery): add proof chains, CI adoption and deployment records
- feat(confirm): 委托引文上限 500 字、复用判定扩为互相包含；incident 修复前置门自带豁免（BACKLOG #61 #59）
- feat(confirm): 跨文档复用同一句委托引文在落账前阻断（BACKLOG #48）
- feat(cli): doctor 与 status 点名 CLI 与装户清单的版本错配（BACKLOG #51）
- feat(governance): 退役接线宣称一致性机制，校正后端测试分档与会话入口路由令台账口径（BACKLOG #47）
- feat(ci): PR 快速道与夜间重档，分片与 TIA 影子工具（BACKLOG #46）
- feat(governance): 新增CI治理能力矩阵与统一证据包，评测漂移阻断，修正AI-DORA口径
- feat(skills): 新增故障诊断技能并统一复核技能命名
- feat(platform): 新增跨仓控制面与本地 API
- feat(workflow): 完成动态工作流与审批调度增强
- feat(workflow): 实现三模型族Usage采集、处方提案消费闭环与跨仓DAG断点续跑
- feat(workflow): 打通DAG驾驶舱审批与预算消费面并新增smart-delivery模板与手册同步
- feat(workflow): 实现DAG条件分支、动态扇出、写集护栏、硬预算熔断、受控MCP与跨仓编排
- feat(workflow): 新增DAG人工审批节点与REJECTED终态及多模型族执行器路由
- feat(governance): 激活WorkflowFact消费链与治理态势感知并支持进程内结构化Gate自愈
- feat(workflow): 接入子进程沙箱环境脱敏与MCP策略自动透传
- feat(governance): 打通运行时动态防御双向闭环与宿主Hook熔断联动
- feat(pipeline): 传统 pipeline 阶段推进前接入治理层运行时防御熔断门禁
- feat(gate): 新增 --require-dag 显式开关，避免 --strict 误伤未启用 DAG 的项目
- feat(governance): 收口 WorkflowFact 工作流—治理集成契约
- feat(handoff): 统一 DAG 跨角色交接与公证信封证据链
- feat(governance): 闭环 DAG 门禁裁决与节点执行前运行时防御
- feat(skills): 实现技能三层分级索引与退火审计并瘦身命令目录体积
- feat(workflow): 实现 DAG 子智能体标准执行器协议并接入 --executor CLI
- feat(mcp): 内置零依赖只读工作流 MCP Server 并接入 RBAC 单源
- feat(roles): 收敛全仓角色单源注册表并前移写前 Hook 与会话态感知
- feat(governance): 加固只读角色机器侧双门拦截并补齐英文全量门禁回归
- feat(workflow): 打通跨运行自愈处方库与 evolution 进化飞轮
- feat(workflow): 实现声明式 DAG 预置模板库与 CI 门禁桥接报告
- feat(board): 实现 DAG / 工单 / 自愈 / Worktree 一体化实时驾驶舱与控制台 API
- feat(workflow): 实现 DAG 并发 Worktree 沙箱隔离、三方合并仲裁器与 workflow worktree 子命令
- feat(workflow): 实现多智能体流水线自愈与自适应动态重规划引擎及 workflow heal 子命令
- feat(workflow): implement agent ticket protocol and context distillation router
- feat(workflow): 实现声明式多智能体 DAG 流水线引擎与 workflow dag 子命令
- feat(govern): 实现多智能体协作与工作流防漂移网关、角色沙箱与异构审查
- feat(govern): 实现 AI 软件供应链防篡改、A-SBOM 物料清单体系与公证信任库
- feat(govern): 实现运行时动态防御、指令污染追踪与熔断自愈联动
- feat(govern): 引入治理中心、差距自动修复与门禁阻断自愈联动
- feat(hook): 支持 hook list/check/status/test 命令行门禁审计与测试能力
- feat(workflow): 支持 workflow/pipeline check/build/status 命令行工作流与多语言集成
- feat(wiki): 支持 wiki check/build/search 知识库命令行工作流与多语言集成
- feat(mcp): 支持 mcp policy 策略查询与多语言帮助子命令
- feat(evolution): 支持演进命令英文帮助与时序重放路由并补齐模型升级治理英文技能
- feat(i18n): 补齐演进系列命令英文本地化覆盖
- feat(skills): 扩展核心工程交付、质量门禁与契约守护技能矩阵

### 修复

- fix(pipeline): preserve non-ASCII paths in git status
- fix(tools): parity-report 退出码改用 exitCode，避免 Linux 下管道写被 process.exit 截断
- fix(workflow): 补齐关单历史门与确认契约
- fix(workflow): 统一活跃状态与计划定位契约
- fix(skills): 宿主指针哈希按 sha256Text 口径比对，remove-skill 不再误判 CRLF 篡改
- fix(parity): 复核对齐（只读命令不因容器形态崩溃、sbom --check 判定、tfs/端口/校验器契约）
- fix(security): 关闭复核发现的递归删除、win32 引号逃逸与配置类型绕过
- fix(gates): 模板门禁 stderr 契约、脚本恒查与工具/端口/架构边界修复
- fix(rules): when/glob 越界拒绝，notify 守卫与适配器收敛为未配置 SKIP
- fix(install): 容器形态 fail-closed、BOM 解析与 adopt/remove-host/hooks 契约
- fix(cli): --json 版本/帮助单对象与旗标语义收紧，metrics/skills/tui 边界修复
- fix(workflow): 断点续跑配置回放、预算入账、跨进程锁与命令注入修复
- fix(security): 收敛交接/公证/沙箱/供应链边界缺口并补回归测试
- fix(hooks): 提交门把归档路径映射回活跃路径（BACKLOG #68）
- fix(workflow): 关单门认 lite 验收节名，修复族 plan 自带验收证据（BACKLOG #62）
- fix(scripts): 月份键整套换成本地日历月（BACKLOG #60）
- fix(workflow): 确认路径补批量提示、回滚对账门与归档暂存（BACKLOG #56 #58 #63 #65 #66）
- fix(workflow): incident 脚手架不再预填「用户确认」（BACKLOG #64）
- fix(confirm): incident 修复前置门；fill-plan 起草门被拒时也提示 --batch（BACKLOG #56 #59）
- fix(engine): 日历日统一取本地时区，共享 local-date 模块（BACKLOG #58）
- fix(engine): verify 自产摘要不再使绿凭证过期；fill-plan 日期取文件名并在起草时提示 --batch（BACKLOG #56 #58）
- fix(confirm): 引文复用门的拒绝提示写明已落账的确认不可回退（BACKLOG #48）
- fix(confirm): 同文档的后续跳不再被跨文档引文复用门误拦（BACKLOG #48）
- fix(docs): profile 文档的 jsonl-union 驱动串与门禁期望统一，消除新装树的悬空引用（BACKLOG #49 #52）
- fix(verify): node-test 门因缺 test 脚本而跳过时点名已发现的测试文件（BACKLOG #53）
- fix(scripts): fill-plan 支持 --dry-run 并拒绝未知选项（BACKLOG #50）
- fix(policy): 机制台账解析识别转义竖线，required 补齐两个机制名（BACKLOG #54）
- fix(workflow): IR运行时校验拒绝未知顶层键，对齐workflow.schema.json契约
- fix(workflow): 修复四提交审查发现的控制面RCE、跨仓预算双扣、resume数据丢失与help清单缺失等缺陷
- fix(workflow): 修复预算消费口径、扇出安全、语义合流、暂停计时与导入防注入等预推送审查缺陷
- fix(governance): 补齐治理i18n缺口与WorkflowFact校验并打通worktree运行态探针
- fix(workflow): 封堵DAG后置污点与自愈旁路并对齐子进程环境白名单与退出码
- fix(governance): 统一运行时防御状态契约并封堵宿主Hook自清与改写旁路
- fix(workflow): 修复自愈治理旁路与Worktree合流并统一Notary私钥与处方防投毒
- fix(pipeline): 对齐 runtime-defense 熔断冷却期判定（lastTransition + cooldownMinutes）
- fix(governance): 修复公证签名信封、运行时扫描字段、重试幂等与门禁 i18n 缺陷
- fix(roles): POSIX 下写前钩子按真实文件名裁决反斜杠路径
- fix(roles): 对齐裸 * glob 语义并固化边界与 RBAC 授权基线
- fix(workflow): 子进程输出按字节封顶并在溢出后停止累积
- fix(mcp): 审计落盘前对工具入参统一脱敏
- fix(mcp): 无 id 的 JSON-RPC 请求一律按 notification 静默
- fix(workflow): 执行器回执按退出码 fail-closed 并修复 win32 宿主 CLI 启动
- fix(roles): 恢复路径式角色名归一化并收敛平台边界匹配口径
- fix(governance): 拒绝未注册探针名防止 gate_check 假 APPROVED
- fix(ci): 修复两处仅在 CI 环境暴露的既有缺陷，恢复主干全绿
- fix(workflow): 修复自愈处方飞轮与 DAG 预置模板/CI 桥接的推送阻塞缺陷
- fix(workflow): 修复 DAG 流水线续跑/中止/自愈守卫与沙箱防护缺陷
- fix(test): owner-digest 最近记录月断言改为随夹具台账派生
- fix(govern): 坏签名、坏熔断文件和坏契约改为失败关闭
- fix(govern): 修复治理中心与工作流审查坐实的 P1/P2 缺陷
- fix(mcp): 修复审计行 role/tool/tokens 形状导致的统计失真与原型污染
- fix(hook): 收敛 hook test 子进程 env 至 runtimeEnv 单源
- fix(cli): 修复 --h 前置旗标使 run/hook 帮助误报 unknown option
- fix(hook): 补齐 status 空值兜底碎片的中英本地化
- fix(mcp): 修复损坏审计行使 mcp audit 统计失真并崩溃
- fix(cli): 修复前置旗标使 run/hook 早期分派失明误报 unknown command
- fix(mcp): 修复手写策略角色形状导致 policy 显示路径崩溃
- fix(wiki): 修复 --strict 文本模式失效、checkOk 未接线与残缺 wiki 面崩栈
- fix(workflow): 修复 --strict 文本模式失效、枚举偏离单源与残缺目录崩栈
- fix(hook): 修复解析器丢弃 .mjs 适配器阻断 git 提交与旗标透传契约
- fix(cli): 修复演进仲裁参数透传与信封异常工件计数字段

### 文档

- docs(workflow): 统一阶段术语与 L1 提交说明
- docs(backlog): #46 验收线调到 6 分钟并收单（ROADMAP R8-3 → DONE）
- docs(backlog): #46 状态行补快速道五个样本与夜间重档首夜证据
- docs(backlog): #68 状态行回填提交哈希（e0596e8）
- docs(backlog): #55 #60 #62 状态行回填提交哈希（00d8b48 9735020 3d07e99）
- docs(engine): 常驻面减负——CLAUDE.md 去重、gate-diet 落账表迁 ADR、机制台账长行压缩（BACKLOG #55）
- docs(backlog): #56 #58 #63 #65 #66 状态行回填提交哈希（110ddbf）
- docs(backlog): #64 状态行收口为 DONE（cc6c44d）
- docs(engine): 台账补登记跨文档复用门与复盘三件套门，同步 policy.json（BACKLOG #48）
- docs(engine): L1 确认与关单口径对齐门禁；回填第 6、7 轮盲评与基线行（BACKLOG #56 #57）
- docs(backlog): 回填第 5 轮盲评证据，新立 #61–#63
- docs(backlog): 回填 #56 第 4 轮盲评证据，另立 #59、#60
- docs(backlog): 回填 #47–#54 关单证据与 #46 PR 实测，另立 #56–#58
- docs(backlog): 回填 #46 的首次 CI 实测数据与 #47 退役后的台账体积
- docs(backlog): 立条 #48–#54，回填 #46 / #47 进度
- docs(governance): 新增 Azure Pipelines 与 GitLab 发布平台政策模板（BACKLOG #47）
- docs(agents): 移除 doctor:self 在本仓告警的说明
- docs(dag): 补充 approved-delivery 与 smart-delivery 预置模板说明
- docs(eval): 出厂凭证定型——两轮盲评 60/60，写入新签名基线行
- docs: 修正手册运行时脚本与沙箱环境变量说明并改为文档驱动安装契约测试
- docs: 修正手册 CLI 用法并补契约测试
- docs(skills): 补齐 skills audit 帮助与引擎面无测试门说明
- docs(arch): 同步重构进度表至最新单源收敛与测试基线
- docs(arch): 补记架构降熵第二期清单（E-11..E-15）、Batch 7 推进记录与执行面审计结论
- docs(arch): 同步架构文档至 workflow/governance 分层并补齐 8 个底层模块进程内单测

### 其他

- perf(govern): doctor 进程内解析 .git/config 替代逐键 git config 子进程
- perf(govern): secrets 扫描改并行工作池，检测原语拆出单源
- perf(workflow): check-ledger-invariant 去重 git 元数据子进程 11→7
- perf(workflow): check-local-gates 用进程内版本信息替代探测子进程；run 入口注入版本环境
- perf(workflow): workflow check/build 改为进程内调度编排检查脚本
- chore: 提交工作区既有未完成改动作为性能优化基线
- chore(style): 清理注释噪声，消除与实现不符的陈旧说法
- chore(ci): 登记新增测试文件的耗时
- test(commands): 为 platform 与 workflow 四个子命令适配器补直接测试
- test(skills-tiers): en 命令预算断言按规范检出形态计算，线由 79000 调至 79500
- refactor(workflow): help文案表驱动化并将子命令别名单源化至叶子模块
- refactor(workflow): 控制面列表端点改分区读取并收敛逃逸检查与常量单源
- refactor(workflow): 收敛claude/dsh编译器共享实现至common参数化函数
- refactor(workflow): 将三模型族usage解析块拆出provider-usage叶子模块
- refactor(workflow): 拆分dag-engine为守卫、执行器、节点执行、审批与调度五个子模块
- ci: 加固工作流并补齐回归测试
- test(skills): 锁定 en 分级索引与技能分层名单漂移
- style(test): 修正 win32 执行器用例断行
- refactor(workflow): DAG 运行快照列举下沉 run-store 单源
- refactor(workflow): 深脱敏递归收敛至 ticket-router 单源
- refactor(engine): 重构 principles 索引为五分组无栈噪音体系并升级全表指针守卫与原则回执
- test(workflow): 修复跨模块处方归一对比的毫秒时间戳 flake
- refactor(engine): 下沉 check-ledger-invariant 与 verify 的纯函数核心并补进程内单测
- refactor(arch): KIT_ROOT 收敛单源至 install/runtime-paths.mjs
- refactor(cli): 命令分派改懒加载并将 isObject 归位 kernel 层
- refactor(arch): 拆解 dag-engine 与 probes 两个上帝模块，探针资产触碰判定收敛单源
- refactor(workflow): 拆解 workflow.mjs 上帝模块为薄路由与领域处理器
- refactor(arch): 收口 src/templates 双源漂移并逆转 src→templates 反向依赖
- refactor(arch): 解耦进程树执行器、归一 isObject 单源并下沉策略漂移校验
- chore(runtime): 清理孤儿 import 与注释级残留
- refactor(runtime): 收敛 hook/runtime 双份运行时助手至 runtime-helpers 单源

## [2.15.1]

### 修复

- fix(skill-optimizer): 接通 --arbitrate 死开关
- fix(timeline): runId 白名单校验封堵复盘包写出逃逸
- fix(handoff): 外部信封类型错乱不再击穿 doctor/verify

## [2.15.0]

### 新增

- feat(evolution): 完善自进化评测调度、双模参数消歧与全仓回归守卫

### 修复

- fix(handoff): 信封字段类型错乱显式记 problem，污点扫描安全扁平化
- fix(evolution): --keep 透传与 autoCleanup 根因修复，timeline 坏数据容错
- fix(cli): --sign 恢复取值语义，双模开关前置按取值处理
- fix(governance): 探针循环逐项容错恢复基线裁决契约

### 其他

- refactor(governance): 聚合 7 类治理检查为 Governance Probes 深模块并清理遗留浅层导出

## [2.14.3]

### 修复

- fix(check-loop): 红线判低剔除否定语境 + 支持项目策略 redline.activeOnly

### 文档

- docs(check-loop): 修 check-loop.json 小节与后续标题间缺失的空行（PR #92 审查收口）

## [2.14.2]

### 修复

- fix(check-ledger-invariant): 无 trunk 时声明区间核查失败改为 fail-closed，不放行未验证基线
- fix(wiki): 生成区目录（缺省 _memory）不参与主题登记，memory-wiki --check 对未生成态降级
- fix(exports): 补全 package.json、bin 与 templates 导出，解除下游 ESM 访问封锁
- fix(installer): 文本判据哈希统一 CRLF→LF 归一，消除 Windows 检出的「用户修改」假阳性
- fix(check-ledger-invariant): 仓库声明基线改按 trunk 归属判定，修复恒不可满足的旧判据（#90）

## [2.14.1]

### 新增

- feat(arch): enforce repository architecture boundaries and cycle-free invariants

### 修复

- fix(arch): 架构守卫收口 src 扫描范围，补 ci/render 分层并封堵未归层逃逸
- fix(kernel): preserve exact package export contract and restore local diff eol normalizer

### 文档

- docs: ADR 收口为已实施并如实记录偏离，进度表恢复 E-06 并补记 E-10
- docs: complete architecture governance progress report and merge record
- docs: update refactoring progress report with completed batches

### 其他

- chore(arch): 清理架构治理系列遗留的孤儿导入、死 shim 与残留空行
- refactor(install): encapsulate derived artifacts lifecycle in derived module
- refactor(cli): decouple target resolution and manifest loading from install command
- refactor(core): break circular dependencies and canonicalize duplicated utilities

## [2.14.0]

### 新增

- feat(board): 支持工作流双向控制看板、看门狗巡检与多模型打擂竞技场
- feat(guardrails): 引入执行防脱缰护栏、敏感环境变量剥除与高危指令拦截

### 修复

- fix(cli): 注册 sandbox 完整性新违反码到 USAGE 退出类，契约测试补齐
- fix(guardrails): 认 |> 与 tee 写通道，拉取经管道入解释器判 L3
- fix(devcontainer): 安装侧门同款解析 FROM 继承，与模板门对齐
- fix(secrets): 扫描拼接字面量视图与 URL userinfo 口令，拆分密钥不再漏检
- fix(lease): 过期接管改认领-核对与 CAS 发布，持旧读者不再搬走新租约
- fix(devcontainer): 模板门解析 FROM 别名继承，合法继承 USER 不再误拒
- fix(sandbox): 完整性检查拒绝 host 网络/不降权/根挂载降级，AI 配置自降权不再静默
- fix(evolution): stripConsumed 补齐 --key=value 契约形式，四命令不再误拒等号传参
- fix(pipeline): 配置加载容忍 JSONC 行注释重试，真畸形仍 fail-closed
- fix(ledger): 分片删除改 rename 认领制，归并窗口内的并发追加不再随片销毁
- fix(board): 看门狗事件尾窗随卡片下发，loop_oscillation 在生产路径复活
- fix(guardrails): shell 门多视图归一堵 13 种转义/选项/编码逃逸，载荷并过绕钩守卫
- fix(lease): 租约键随文件实体走，同一文件的路径拼写变体不再各自持锁
- fix(cline): 输入解析层 fail-closed——parameters 回退可达、畸形 JSON/BOM 阻止、认 run_command 单数
- fix(tia): 未跟踪扫描显式关 quotepath 转义，非 ASCII 新文件不再漏判
- fix(closeout): 归档后恢复命令可原样重跑，档案路径重入收尾
- fix(guardrails): 写前门保护面与解锁标记按实体路径判定，符号链接拼写不再绕过
- fix(guardrails): 宿主适配器按 PATH 绝对路径解析 flow-kit，堵住项目根 shim 劫持
- fix(test): 账本大小写变体按平台拆分，POSIX 对照改为放行断言
- fix(closeout): 无身份环境注入回退 git 身份，步骤④不再卡死
- fix(review): 补上评测凭证、合并单源与引擎脚本英文说明
- fix(audit): 修复代码审查报告的 55 项分级缺陷（严重3/高危12/中危40）

### 文档

- docs(timeline): 帮助文案对齐真实契约——去 --step/--export-html，教 export 子命令
- docs(handbook): 整理沉淀 AI 原生工作流引擎全景架构白皮书与技术手册

### 其他

- chore(comments): 清理 17 条叙述性注释，pi 自检空目录断言改成员断言
- test(guardrails): 钉住 NTFS ADS 流拼写的保护面同判
- refactor(core): 修复日志硬编码与单源对齐，清理未用导入与废弃死代码

## [2.13.1]

### 新增

- feat(detect): 补齐 issue #86 三条检测面（生成器 --check / diff+doctor / 覆盖丢弃 warn）
- feat(ci): 变更文件覆盖率门（coverage-gate + CI 作业）
- feat(tools): 变异抽样器 mutate-sample（11 条策展变异体 + 漂移守卫）

### 修复

- fix(derived): 整文件工件只在「未提交且非生成内容」时不覆盖，自愈门同规则；修 en 覆盖检测漏报
- fix(ci): coverage-gate 识别 Node 22 的 `# ` 覆盖表前缀
- fix(ci): coverage-gate 兼容无 ℹ 前缀的覆盖表，并在零行时打印日志头
- fix(install): 派生工件认领不再盲写模板，保留 INDEX.md 锚点外用户文本 (#86)
- fix(gate): 交接信封违规取 problems，策略解析失败统一本地化文案
- fix(ci): 解决 Windows 运行器 8.3 短路径导致的 git 顶层比对与规则预算跳过
- fix(timeline): 修复同毫秒时钟下时序事件单调性与时间切片投影边界

### 文档

- docs(backlog): 登记测试质量门 #40/#41（变异抽样 + 变更文件覆盖率）
- docs: 更新本仓路线图与全景说明（ROADMAP / BACKLOG / README）

### 其他

- refactor(derived): 派生工件语义单源（anchor/whole 双模式）+ 证据化覆盖检测
- test(orchestration): 裸宿主仓补第二笔提交，修 CI 泳道门 fail-closed 假红
- test: confirm-doc tasks 用例改用 makeTmp，回收一次性目录
- test(rules): 补齐 glob 目标与 YAML # 注释守卫的行为断言

## [2.13.0]

### 新增

- feat(evolution): 落地 8 大演进机制、顶层 CLI 接入与全流程联合演练
- feat(engine): 演化多角色感知调度、异构交叉背书审阅、防洪熔断与复盘自愈闭环
- feat(engine): 声明式规则驱动泛化、多技术栈预设与 GitLab CI 交付面闭环
- feat: 规则包收尾、安装向导三问、wiki 名字随语言与清单回放修复
- feat(rules): Phase 5——commit-check 委托 rules 引擎执行
- feat(rules): Phase 4——插件子进程 API、栈层规则包与迁移提示
- feat(rules): Phase 3——verify 四门与宿主写前门切到 rules check
- feat(rules): 规则包 v1 与 pre-commit 四门单入口
- feat(engine): 通用泛化——项目面单源、门禁配置化与多栈支持

## [2.12.3]

### 修复

- fix(engine): reviewer 只读红线——契约升格 HALT 指令与台账 review-fix 申报判红
- fix(wiki): en 覆盖看板 DATA 空注册——新装 en verify 全绿
- fix(kernel): mergeThreeWay 守卫补非数值 status 分支
- fix(engine): treeSignature 哈希前 CRLF→LF 归一，双平台凭证签名一致
- fix(cli): --help 补齐治理供应链 14 命令与漏列选项，--stack 列表取 STACKS 单源
- fix(engine): check-scope-range 关单归档的 plan 不再误报「无 plan 变更」advisory

### 文档

- docs(backlog): 行为评测双臂重评（2026-11-23）与新签名定型
- docs: 订正 README/CLAUDE/站点漂移，补齐治理与供应链命令文档

## [2.12.1]

### 修复

- fix(review): owner 拍板三项落地——bundle 误杀收窄、NOT_MANAGED 归类注记、MCP mode 死键删除
- fix(pr-create): 非 json 路径透传原生退出码，azure/tfs 分支补 --json 单对象
- fix(engine): touch-set 判定收窄、inspect 全量、next --gate 预检与看板/arena 边界修正
- fix(security): 沙箱包装器逃逸、disabled 遇 strict 收紧、坏配置 loud 回退与 handoff 工件越界拦截
- fix(gate): init-ci 覆盖门、--name-only 非 ASCII 路径修正与 kit 版本读取单源
- fix(install): cpp 栈补齐 devcontainer 映射，legacy 升级 CI 回退按远端探测与档位
- fix(security): 门禁与网关 fail-closed 收紧安全修复批（P1×2 + P2×3）
- fix(skills): 评测健康检查同毫秒并列时取后记条目

### 文档

- docs: CLAUDE.md 宿主数同步 14 与 handoff 分级口径补记

## [2.12.0]

### 新增

- feat(manifest)!: schemaVersion 2→3 清理改名技能，补齐错误码登记与 CLI 文案
- feat(kernel): 支持安装机件判据原语门面 exports 单源复用
- feat(templates): 支持外部编排档最小协议工单模板 new-task
- feat(hud): 支持终端实时多智能体与防护状态看板 flow-kit hud
- feat(gate): 支持增量 PR 差异集收敛与状态徽章生成 (flow-kit gate badge)
- feat(gate): 支持 AI 研发零信任 CI/CD 全要素守卫卡口与工作流脚手架
- feat(skills): 支持自定义技能热插拔沙盒与回归评测套件 (阶段五·模块三)
- feat(sandbox): 支持可插拔式即时沙箱路由与高危执行物理隔离 (阶段五·模块二)
- feat(arch): 支持代码架构分层边界与防侵蚀守护 (阶段五·模块一)
- feat(metrics): 支持 AI-DORA 研发效能度量大盘与 OpenTelemetry 导出 (阶段四·模块四)
- feat(mcp): 支持动态 MCP RBAC 权限与调用审计网关 (阶段四·模块三)
- feat(handoff): 支持多智能体接力协同契约与上下文防污染协议 (阶段四·模块二)
- feat(notary): 支持企业级密码学公证签名与合规验签闭环 (阶段四·模块一)
- feat(sbom): 支持 AI 原生物料清单导出核验与工程效能遥测审计 (阶段三·模块三)
- feat(bundle): 支持无网离线安装包打包分发与动态宿主清单及证明链溯源绑定 (阶段三·模块二)
- feat(policy): 支持企业级中央策略面与远程基线对账及证明链绑定 (阶段三·模块一)
- feat(profiles): 支持 C / C++ 语言栈 Profile 官方支持与 CTest/Make 门禁验证
- feat(arena): 支持本地并发方案打擂执行器与 worktree 隔离实测对质
- feat(board): 支持 IDE 视窗化任务集成与看板流水线快捷交互回路
- feat(pipeline): 支持零提交冷启动自愈与渐进式 L0 极简道治理
- feat(profiles): 支持 Python、Go、Java 技术栈全套治理配置与测试门禁
- feat(pipeline): 支持智能门禁失败归因 (Smart Fix) 与微任务短路径
- feat(hosts): 支持 antigravity 宿主与 gemini 别名适配
- feat(hosts): 支持 cursor 宿主与 .cursor/rules/*.mdc 单源编译
- feat(profiles): 新增 Python 语言栈 Profile 支持
- feat(engine): 支持评审模型自适应降级、工单预算裁剪与 TUI 看板多 Run 切换
- feat(engine): pipeline 支持单步调试模式与单门排查交互
- feat(board): Web 看板支持 pipeline 阶段流图可视化、产物跳转与实时流式刷新
- feat(engine): 实现 pipeline 实时 TUI 阶段监控看板与快照模式

### 修复

- fix(review): notary 公钥路径单源接入补全，清理沙箱降级孤儿键并补 en 输出测试
- fix(hosts): 项目层宿主定义不得重定义既有宿主，并限制定义文件大小
- fix(hud): 展示 handoff 可疑指令告警，不再只看篡改计数
- fix(metrics): OTel service.version 跟随包版本，不再硬编码
- fix(pr-create): --json 不再透传 gh，退出码按 0/1 契约映射
- fix(install): 升级按已装 CI 文件重放交付面，devcontainer 门禁补齐 python
- fix(pipeline): 评测凭证须申报、解除计划外门自锁、触达与 handoff 分级修正
- fix(gate): 差异集解析失败回退全量检查，公证密钥对齐 keygen 默认路径
- fix(security): 收紧离线包解包、MCP RBAC、沙箱路由与策略同步边界
- fix(gate): 支持未装引擎资产宿主的门禁 loud-skip 与零残留消费

## [2.11.0]

### 新增

- feat: 支持按 git 远端自动适配 CI 与 PR 平台，解耦重命名 workflow-closeout

## [2.10.8]

### 新增

- feat: 台账历史基线支持仓库内声明——env > .agents/notes 声明文件 > 内置基线，无基线 fail-loud

### 修复

- fix: .gitignore/.gitattributes 合并块幂等化——块外既有条目不重复入块、收敛块尾空行

### 其他

- chore: 重渲染 CHANGELOG——tag 2.10.7 收编 stub 修复提交（f220c17）后未重渲染致 --check 必红

## [2.10.7]

### 新增

- feat: 规范版本落账/验证脏树摘要/enterprise 阻断分级——兼修首跑偏离误报与观测口径

### 修复

- fix: stub 门命令 POSIX 引号——Linux /bin/sh 下 node -e 裸括号语法错误致 CI 两红

## [2.10.6]

### 修复

- fix: 角色推荐打分词边界与保守新近破平——minimax 误享 max/mini 提示、子串误命中 ocr1/4o3、旧日期快照同分压新版

## [2.10.5]

### 其他

- refactor: TUI 安装 argv 组装单一来源——buildInstallArgs 迁入 flows，installFlow 弃内联同构

## [2.10.4]

### 修复

- fix: 模型解析宿主键归一口径——resolveModels/readInjectedModels 与 parseModelFlags 同源，混合大小写不再静默丢宿主

### 其他

- refactor: list-hosts 从分派层抽离——main.mjs 不再内联宿主表组装，18 个命令全部委托 commands/

## [2.10.3]

### 新增

- feat: 外部宿主能力面对齐内置——hooks.event 支持多事件声明，mcp.scope 死字段清理（外部显式拒绝）

### 修复

- fix: 模型探测同意门知情性——TUI 确认与 CLI 审计行逐条列出将执行的命令
- fix: wizard 命令执行期可中断——runPrompt 对称切换 raw/cooked，Ctrl+C 走原生 SIGINT；降级路径挂 SIGINT 监听语义对齐 EOF

## [2.10.2]

### 新增

- feat: 安装锁退出码契约 6 与锁消息本地化——锁冲突可被脚本区分重试，消除 i18n 旁路

### 修复

- fix: 全 manifest 写路径持锁收口——remove-host/uninstall/prune/skills/adopt 不再与并发安装交错

## [2.10.1]

### 修复

- fix: registerHost 入口 fail-loud——空白名与非对象定义不再静默进注册表
- fix: 模型角色兜底值来源标注为 configured——roleConfig 默认不再误标 detected
- fix: 迁移清理资格持久化——schemaVersion 落盘后安装失败，重跑凭 pendingRemovals 完成清理不再丢

## [2.10.0]

### 新增

- feat: 安装单写者锁与崩溃续装——内容认领、createdAt 复用、user-hooks 按配置派生全局锁

### 修复

- fix: 写入安全收敛——原子写推广至 baseline/user-hooks，readManifest 区分缺失与损坏

## [2.9.0]

### 修复

- fix: manifest 改原子写（tmp+rename）——半截写坏 JSON 致 readManifest 返回 null、安装史整体遗忘的路径关闭
- fix: tasks-path——confirm-doc 与台账不变量闭集同步收编 workflow/tasks/<task>/ 路径

## [2.8.0]

### 修复

- fix: __none__ 哨兵不再泄漏到模型计划展示，--model 未知宿主报错附候选列表
- fix: CLI 入口健壮性——version/help 先于外部宿主加载、unknown command 附候选、非目录 --target 语义化报错、list-hosts 探测提示走 i18n
- fix: 外部宿主 skills.file 改用 isRelPath 校验、hookExtras 禁止覆写 command/args——堵住反斜杠路径逃逸与已渲染命令覆盖两个信任边界缺口
- fix: 派生重哈希按错误码分流——空 catch 把瞬时读错误（Windows EBUSY/EPERM）当生成器删文件，静默将文件从 manifest 永久除名（升级永久 skip、attest 不校验、uninstall 不清理）
- fix: 技能 frontmatter name 采信前过 SKILL_NAME_RE——此前原样拼进宿主指针路径，../ 可逃逸宿主目录，Windows 非法字符致 flush 中途 EINVAL 半安装
- fix: doctor 对未安装目标不再崩溃——manifest 为 null 时 stacks/stack 成员访问无守卫，空目录跑 doctor 必抛 reading 'stacks'
- fix: wizard 体检流 argv 补齐 flags 集合——doctorCommand 内 flag() 解引用 args.flags，主菜单体检与安装后体检此前必抛 TypeError

### 其他

- refactor: TUI 流 manifest 读取收敛为 requireManifest，删除 modelFlow 死值 explicit

## [2.7.1]

### 修复

- fix: commitmentFingerprint 归一补表格证据列——spec 验收判据表补证据不再误判承诺面改写（fixes #67）

## [2.7.0]

### 新增

- feat: 落地 BACKLOG 条目 30——引擎侧定时「出厂凭证」新鲜度报告（eval-freshness）
- feat: 落地 BACKLOG 条目 28/29——跨模型复核三阶判定与面板评审收敛控制

### 文档

- docs(backlog): 关闭 #31——发布控制不进引擎定位，ADR 记依据
- docs: 官网版本徽标与命令页副标对齐 v2.6.1

## [2.6.1]

### 修复

- fix(engine): 评测双臂发现两门语义缺陷——sbom-license 零依赖仓库 pass-with-note 不再 fail-closed、verify --scope 无 origin/零提交 loud-skip 降级指引（声明依赖无 lockfile 仍 fail-closed，git 故障仍 fail-loud），补 24 例破坏性/回归测试

### 文档

- docs(backlog): 行为评测重跑清账入账——12 子代理盲评 12/12 PASS 双树凭证落账、verify 两门修复记录、全仓模板 EOL 归一（586 文件转 CRLF，签名定型 fab13142/f0145f5）

## [2.6.0]

### 新增

- feat: 落地 BACKLOG 条目 15–27——五新技能、SessionStart 会话入口路由令与复盘/协作面补强

### 文档

- docs: 同步会话入口接线说明——CLAUDE.md hook 事件/工具闭集补 session 与编译期过滤 advisory，README 风险路由条目补 SessionStart 路由令（对应 BACKLOG #18）
- docs: 官网双主题与内容扩展——深色工业控制台皮肤（本地记忆 + theme-color 同步）、12 宿主接线矩阵、命令台账/场景总览/实战案例/未来演进等章节，语义令牌化皮肤与动效降级，零外链不变
- docs: 新增官网内容页——内嵌字体与图标子集零外链，修正中文字重与容器对齐，版本对齐 v2.5.0

## [2.5.0]

### 新增

- feat(engine): stageArtifacts 声明式 {apiDocs} 占位符——展开为任务目录 api.md，模板默认不声明，触达 API 契约面的项目自行加
- feat(engine): 角色补位 test-designer——Build §1 测试面先行委派位（advisory，产物回填 plan 验证方式节）+ 十宿主壳与双语契约

### 修复

- fix(engine): 评审四项——stage-gates 补齐时间线/验收标准/复盘三件套同病正则、range 出账改逐 plan 口径、mechanism-registry 同步 #63 语义、行注补齐（PR #65）
- fix(engine): 机读解析两处装户假红——合并提交基准取第一父不分 PR 构建（#63）+ 机读节标题容忍编号前缀与声明 0 出账（#56）
- fix: 评审四项——旧 run {apiDocs} 兜底派生、声明即校验语义双语文档、status 文档列表补员、inherit 回读单元断言（PR #64）
- fix: 基线缺口收尾——readInjectedModels 不再跳过 inherit 值（diff 模板更新误报 + remove-host 收敛丢行）+ pr-adjudicator/finder/verifier 补 zcode 壳（删反向遍历豁免）
- fix(engine): 评审四项——验证节名双名兼容、check-scope 补扫「验证方式」、check-local-gates 八员清单、角色×宿主壳反向遍历测试（PR #62）

### 其他

- ci: 重触发 PR 事件（push 后 webhook 丢失）

## [2.4.1]

### 新增

- feat(changelog): CHANGELOG 机制化——Conventional Commits 单源渲染 + --check 防漂移进 CI
- feat(engine): observability 默认定价表——claude 官方标价快照 21 键（来源 platform.claude.com）

### 修复

- fix(changelog): 评审六项——.gitattributes 钉 LF 防假红、发版序列补 amend 语义、git 层容错去栈、兜底桶单源化、CLAUDE.md 补 --notes、分支测试（PR #59）
- fix(check-loop): 回归证据词表补仓库验证脚本族 scripts/verify/**/*.mjs
- fix: 评审三处——reports 限委派节、schema 双键说明、doctor advisory 收敛（PR #57）
- fix(engine): check-scope-range 跳过范围内已删除/更名的 plan（不再 exit 2 阻断推送） (#58)
- fix(doctor): userHooks 宿主（codex）不适用 hook 规格降级为 guarantee advisory
- fix(engine): 派发预算超限改按「报告数×单报告预算」月口径判定，reports=0 不计费

## [2.4.0]

### 新增

- feat(engine): pipeline 产物目录 workflow/tasks/<task>/——自动化落点与手动路径隔离
- feat(engine): usage 凭证自动采集——PostToolUse(Agent) 观测腿（仅 claude，缺 usage 零写入）
- feat(engine): 任务状态投影——projectTasks 单源聚合进 INDEX 与看板（advisory，不做权威状态文件）
- feat(engine): pipeline 配置 schema 与看板退回态——route/route-enter/resume 时间线 + stageBar 退回标注
- feat(engine): 人读门禁清单并入 effective-policy 生成物（单源生成 + --check 防漂移）
- feat(engine): 派发报告预算——dispatch.json 单源 + 七角色预算行 + agg/outcome 计量
- feat(engine): pipeline 失败路由表与恢复语义——onFail 边、per-stage 重试、resume 产物判定（R6-1/R6-2）

### 修复

- fix(doctor): 不适用 hook 规格降级为 guarantee advisory（inapplicableSpecs 单源判定）
- fix(engine): route:false 不消耗退回预算 + 空路由表静态门非零（PR #53 评审）

### 文档

- docs(readme): 全局安装源改用 @latest，避免版本号随发版漂移
- docs(readme): 子命令改表格、治理面图改树形结构、补全局安装源
- docs(readme): 定位改为引擎本体，新增工作流与治理面图表，移除维护节
- docs(readme): 精简为定位/能力/维护三块——细节指路 CLAUDE.md 与 --help
- docs(readme): 按双能力面重构——总览/安装/工作流运行/工程治理四段式

## [2.3.0]

### 新增

- feat(hosts): CodeArtsDoer 内置宿主——.github/hooks 接线与指针薄壳（closes #48）
- feat(hosts): Codex 内置宿主——用户级 hooks 接线（closes #45）
- feat: CI 二选一开关、--stack 多技术栈与 sbom lockfile 位置配置

### 修复

- fix(doctor): --deep/--fix 改走 flag()，布尔旗标真正生效（closes #49）
- fix(budget): dotnet 预算表对齐发行模板，守卫测试防再漂移（closes #44）
- fix(test): baseline 用例补仓库级 git 身份，CI runner 无全局身份不再失败
- fix: 台账归并时序、宿主探测盲区、policy 迁移与基线重建（closes #39 #40 #42 #43）

## [2.2.0]

### 新增

- feat(devcontainer): 增加容器可构建的 CI 硬证据（R3-8 第四片）
- feat(devcontainer): 增加开发容器生成与镜像白名单门（R3-8 第三片）
- feat(sbom): 增加 SBOM 生成与许可证策略门（R3-8 第二片）
- feat(mcp): 增加 MCP 工具权限策略（R3-8 第一片）
- feat(memory): 增加记忆生命周期状态机与统一查询（R3-6）
- feat(skills): 增加技能包分发与准入（R3-4）
- feat(pipeline): 执行器支持断点续跑、门重试与并行分支
- feat(observability): 增加成本延迟聚合与模型质量时间线
- feat(hosts): 增加 new-host 生成器与模板 lint
- feat(install): 收缩安装面，运行时能力随包分发
- feat(runtime): 增加包内运行时入口 flow-kit run/hook
- feat(upgrade): 增加 manifest schemaVersion 迁移框架
- feat(doctor): 增加安装证明链 --attest
- feat(upgrade): 增加 --explain-policy 策略差异视图
- feat(policy): 策略即代码校验与 effective-policy 视图
- feat: Wave 4 多仓 Workspace、Spec 工件与 eval-log 证据
- feat(enterprise): 企业档宿主矩阵 (#16)
- feat(permissions): 权限 / 工具白名单编译 (#13)
- feat(upgrade): 基线留存与三方合并 (#8)
- feat(hooks): Hook 编译器 (#11)
- feat(profile): 组合式 profile (#15)
- feat(mcp): MCP 接线 (#12)
- feat(hosts): 外部宿主插件 (#10)
- feat(adopt): 接管已有安装 (#9)
- feat(install): 增加 --auto-hosts 宿主探测 (#14)
- feat(i18n): 增加英文覆盖一致性检查 (#17)
- feat(doctor): 以 advisory 报告 manifest 漂移 (#7)
- feat(remove): 增加 remove-host / uninstall (#4)
- feat(cli): 统一 --json 输出与退出码契约 (#5)
- feat(explain): 增加 explain 文件来源解释 (#6)
- feat(prune): 增加 prune 清理孤儿文件 (#2)
- feat(diff): 增加 diff/status 漂移视图 (#3)

### 修复

- fix(devcontainer): node 解到 /usr/local，否则 npm 全局 bin 不在 PATH（R3-8 CI 修复 3）
- fix(devcontainer): dotnet/go/java 也需要补装 node（R3-8 CI 修复 2）
- fix(devcontainer): 修正镜像 tag 与容器身份（R3-8 CI 修复）
- fix(pipeline): 修复关单归档死锁与 commit-msg 运行时面调用
- fix: 处理 Wave 2 合并后审查问题

### 文档

- docs(roadmap): 新增能力扩展路线图并拆分 Wave 1 issues

### 其他

- chore(test): 测试临时目录改用 makeTmp helper 并在退出时清理

## [2.1.0]

### 新增

- feat: AI-Native 治理面、安装档位与评测记忆机制
- feat(install): 宿主原生技能与子代理模型配置
- feat(tui): 零依赖交互式向导（readline+ANSI），入口分流、降级问答、逐文件进度

### 文档

- docs(claude): CLAUDE.md 架构指引入库
- docs(agents): 新增 AGENTS.md 会话指引
- docs(readme): 清除本机绝对路径，改用 npx 与「项目目录」占位

### 其他

- chore(git): 忽略根目录 .qwen / .claude 本机工具状态
- chore(license): 明确 MIT 开源协议

## [2.0.0]

### 修复

- fix(engine): check-scope-range 补 L0 极简道豁免通道

### 其他

- ci: add test workflow and npm publish on semver tag, bump version to 2.0.0
- chore: initialize repository with project files and gitignore
