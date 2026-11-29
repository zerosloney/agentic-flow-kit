# 更新日志

本文件由 tools/gen-changelog.mjs 从 Conventional Commits 生成，勿手改；重渲染用 --write。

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
