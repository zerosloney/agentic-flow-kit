// policy.mjs — check-loop 豁免锚的单源（policyVersion）
// 新豁免改 POLICIES 并升版本，不在 check-loop 里再写散落日期。
// engine.json 缺 policyVersion、或版本不在表内：回退版本 1（不启用版本 2 的 approved 锚）。
// audit 不在本表：缺省视为全量检查（已装仓库与无配置的测试夹具）；init 新装显式写 false。
import fs from 'node:fs';
import { readJsonSync } from './json-file.mjs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseEnums, validateEnums } from './workflow-enums.mjs';

// 基线与增量（2026-10-10 收敛系列 6）：版本表改「基线 + 显式差异」声明式构造——每版本只写
// 相对基线变化的锚，消除「全量手抄日期键、漏抄即静默改语义」的脆弱点（原 v2 注释自警）。
// 构造结果与原逐版本展开逐键相等（等价性由改造前后 JSON 深度比对钉死）；loadKitPolicy /
// gen-effective-policy 消费面零变化。版本沿革背景注释逐版本保留。
const merge = (base, over) => ({ ...base, ...over });

// ---- 基线 v1：首批五锚 ----
const V1 = {
  moduleSince: '2026-09-22',
  check14Since: '2026-09-23',
  confirmDocsEffective: '2026-09-27',
  confirmIncidentsEffective: '2026-09-28',
  bindingTs: '2026-09-28',
};

// 版本 2 = v1 + 检查 17 的 approved 锚 + 检查 19 的 stageGateSince + check14Since 后移至确认门实际上线日（2026-09-23 → 2026-09-26）。
// 漏抄日期键会改动其他检查的生效日——本表增量构造后该类错误整类消除。
const V2 = merge(V1, {
  check14Since: '2026-09-26',
  check17UnclosedAfter: '0.8.0',
  stageGateSince: '2026-09-29', // 检查 19 逐阶段审计的生效日（2026-09-30 stage-gate-machine）；锚 = 台账 ts 的 UTC 日期（复核 P2-3：本批 ts 2026-09-29T17:33Z 落在受审范围，顺序合规故静默）；v1 无此键 → 该检查整体跳过
});

// 版本 3 = v1 的五个日期，仅确认门两锚后移至装户确认纪律全量执行日（2026-10-06）。
// 背景（2026-10-06-v114-backflow-batch）：装户确认台账机制 09-27 上线但长期未运转——10-05 首次使用（demand-remain 链路），
// 同日后半夜的批次仍未过账，纪律全量执行实始于 10-06；故锚定 10-06（首用日 10-05 作废：同日边界拦不干净，装户实测）。
// 存量（< 2026-10-06）整体落入既有「存量豁免」，新档照常受管。以 v1 为基线、不夹带 v2 键激活；
// 装户经 engine.json policyVersion: 3 选入，kit 仓自身维持 v1。
const V3 = merge(V1, {
  confirmDocsEffective: '2026-10-06',
  confirmIncidentsEffective: '2026-10-06',
});

// 版本 4 = v3 + 检查 18 的 delegationSince（委派台账对账生效日）。
// 背景（loop-audit-remediation）：delegations.md 台账记法自始为「任务一句话」（全表 0 行含
// workflow 文件名），检查 18 匹配口径要求行含文件名且无生效日豁免——8 月底起的 L2/L3 存量在现口径下
// 永远无法满足，产出 113 条不可消退 advisory，违反「无判定依据的行不产出不可消除噪声」红线。
// 补锚后：日期 < delegationSince 的文档存量豁免；≥ 生效日的 L2/L3 done/fixed/closed 须在台账
// （记法约定同步补「任务一句话含文件名」，见 delegations.md 头部）。缺键（v1-v3）→ 检查 18 维持
// 原全量对账行为（向后兼容不放松）。装户经 engine.json policyVersion: 4 选入。
const V4 = merge(V3, {
  delegationSince: '2026-10-06', // 检查 18 委派台账对账生效日（2026-10-06 loop-audit-remediation）；v1-v3 无此键 → 原全量对账行为
});

// 版本 5 = v2 的全部日期 + verifySince（测试绿机器凭证生效日，verify-evidence）。
// 基准：Anthropic AI-Native SDLC「make test before done」。三处消费：verify.mjs 绿行落账（无开关，
// 纯事实记录）+ confirm-doc 置 done 门前置 advisory（24h 窗口）+ 检查 8 无 SHA 测试绿声明对账
// （intent 首次加入 git ≥ verifySince 才判）。缺键（v1-v4）→ 两处判定整体跳过，存量零新增告警。
// 注意本版本以 v2 为基线（本仓自用版本），不含 v3/v4 的装户后移锚——装户升 v5 视同同时接受
// v2 基线的早期锚（装户已选 v3/v4 的，升 v5 前 doctor 会提示锚变化，逐键核对后再升）。
const V5 = merge(V2, {
  verifySince: '2026-10-07', // 测试绿机器凭证生效日（2026-10-07 verify-evidence）；v1-v4 无此键 → 前置与对账整体跳过
});

// 版本 6 = v4 的全部日期 + verifySince + 两个新锚（2026-10-09）。
// 刻意不走 v5 的「v2 基线」：v5 会把确认门两锚回退到 09-27 且无 delegationSince（检查 18 退回全量对账，
// 复现 113 条不可消退告警）——本仓已在 v4，升级只做超集追加，逐键 = v4 ∪ {verifySince, incidentRegrSince, specVerifSince}。
// verifySince 激活 = 接受 verify-evidence 全套（verify.mjs 绿行落账 + confirm-doc done 前置
// advisory + 检查 8 测试绿声明对账）；incidentRegrSince = 检查 3 防复发验证证据门生效日（模板行 38 强制项
// 升机器门，存量豁免）；specVerifSince = 检查 21 spec 验证落地核查生效日。缺键（v1-v5）→ 对应检查跳过。
const V6 = merge(V4, {
  verifySince: '2026-10-07',
  incidentRegrSince: '2026-10-09',
  specVerifSince: '2026-10-09',
});

// 版本 7 = v6 + 检查 14 的 hard 升级锚 check14HardSince（2026-10-09）。
// 检查 14（新 done 的 spec/plan 须有 approved git 历史）自 2026-09-22 落地起恒 advisory——10-09 实时扫描
// 抓到 2 件在途 draft 直跳 done（10-08/10-09 各一件），确认环节留痕的软门正被实战绕过，升 hard。
// 锚取「发布次日」（2026-10-10，沿检查项 14 原 2026-09-23 生效先例）：当日在途件不追溯、维持 advisory
// 留痕，锚起新违例 hard-block（关单须先落 approved 单独提交再置 done——状态前置）。
// 缺键（v1–v6）→ 原 advisory 口径逐字节不变。
const V7 = merge(V6, {
  check14HardSince: '2026-10-10', // 检查 14 确认态缺失 hard 升级锚（2026-10-09）；v1–v6 无此键 → 原 advisory 口径
});

// 版本 8 = v7 + 测试绿凭证的 hard 升级锚 verifyHardSince（2026-10-09 AI-Native 架构审查修复）。
// 背景：confirm-doc 的 →done「24h 内须有 verifications.jsonl 绿行」自 verify-evidence 落地起
// 恒 advisory（灰度第一档）——而当时 verify.mjs 入口本身是坏的（语法错、台账恒空），软门无升级前提。
// 10-09 验证链修好（verify.mjs 语法错与门序修复）并首次落全绿凭证，前提成立，故升第二档：
// 锚日起置 done 无凭证即拒。
// 锚取「发布次日」（2026-10-10，与 check14HardSince 同日同则）：当日在途件不追溯、维持 advisory 留痕。
// 缺键（v1–v7）→ 原 advisory 口径逐字节不变。
const V8 = merge(V7, {
  verifyHardSince: '2026-10-10', // →done 测试绿凭证 hard 升级锚（2026-10-09 AI-Native 架构审查修复）；v1–v7 无此键 → 原 advisory 口径
});

// 版本 9 = v8 + 检查 24 的 incident 归因字段生效锚 attributionSince（incident-attribution）。
// 背景：incident 无「来源」标准字段导致「来源×环境」比例无法机器复算（深度调研核查实证：仅 2 件 vs ≥11 件
// 两口径相抵，逐件手工判读不可复现）。模板补 `来源:`/`影响环境:` 两枚枚举键，锚起新建件必填、字段非法即 WARN；
// 锚前存量不回填（存量未判读与已判读分桶，同 delegationSince 存量豁免纪律）。
// 锚 = 发布次日（2026-10-11）：当日在途件不追溯，维持零告警。缺键（v1–v8）→ 检查 24 整体跳过（存量零噪声）。
const V9 = merge(V8, {
  attributionSince: '2026-10-11', // 检查 24 incident 归因字段生效锚（2026-10-11 incident-attribution）；v1–v8 无此键 → 检查整体跳过
});

// 版本 10 = v9 + 检查 23 的判据级收敛对账生效锚 convergenceSince（convergence-audit）。
// 背景：spec 验证承诺此前只落在叙述节（检查 21 扫节内引用存在性），无「逐判据 × 逐证据」机器对账——
// 参照 GitHub spec-kit converge 机理「完成声明不是证据」。spec 模板新增「验收判据」承重表，锚起的
// L2/L3 done spec 逐行解析判据→证据（存在文件或验证命令白名单），状态列自报不作数。advisory 起步，
// 对账一致性数据先跑起来再议升格。锚 = 发布当日（advisory 档沿 specVerifSince 同日先例）；
// 日期口径 = frontmatter「日期」（fill-spec 必写、指纹绑定可对质），缺则 git 首加日退化。
// 缺键（v1–v9）→ 检查 23 整体跳过（存量零噪声）。
const V10 = merge(V9, {
  convergenceSince: '2026-10-11', // 检查 23 判据级收敛对账生效锚（2026-10-11 convergence-audit）；v1–v9 无此键 → 检查整体跳过
});

// 版本 11 = v10 + 检查 23 证据无效升 hard 的锚 convergenceHardSince（convergence-hard）。
// 不改 convergenceSince：锚前（< 2026-10-11）仍整段跳过；两锚之间维持 v10 的 warning + 命令声明口径。
// 硬档只认机械证据：路径看存在（不读正文、不判与判据是否相关）；命令须属于 verify.mjs 全量门
// （npm test / dotnet test / dotnet build / npm run build / verify.mjs），且 workflow/verify-evidence.md
// 有时间不早于该 spec「日期」的全绿行。全量门不跑的命令（verify-ui / vue-tsc 等）声明了也不算覆盖。
// 无「验收判据」表仍是 WARN。锚 = 发布次日（2026-10-12）：日期为 2026-10-11 的在途 spec 不追溯。
// 缺键（v1–v10）→ 维持 advisory，不升 hard。
const V11 = merge(V10, {
  convergenceHardSince: '2026-10-12', // 检查 23 证据无效 hard 锚（2026-10-11 convergence-hard）；v1–v10 无此键 → 维持 warning
});

// 版本 12 = v11 + 检查 1 独立复核上下文标识的生效锚 reviewerSince（2026-10-11 C2 信任链自洽补全）。
// 背景：引擎对代码声明做指纹绑定，但「由独立上下文复核」这句承重流程声明只收口头——与 2026-09-27
// confirm-doc 之前的确认链同构。隔离本身不可机器验证（思维私密），但隔离的前提条件（复核上下文 ≠
// 作者上下文）是机器事实：复核行落「复核上下文：<会话/子代理 id>」使伪装从「遗漏」升级为「积极伪造」
// （可事后对质）。advisory 起步（棘轮第一档）；只扫有独立复核行的 spec，锚前存量豁免不回填。
// 缺键（v1–v11）→ 检查整体跳过（存量零噪声）。
const V12 = merge(V11, {
  reviewerSince: '2026-10-12', // 检查 1 独立复核上下文标识（2026-10-11 C2）；v1–v11 无此键 → 检查整体跳过
});

// 版本 13 = v12 + 歧义清单门生效锚 clarifySince（clarify-ledger 2026-10-22）。
// 背景：2026-10-16「模糊点纪律」要求 spec 的 [NEEDS CLARIFICATION] 在 approved 前清零，但全仓判据为空
// （`grep NEEDS CLARIFICATION .agents/scripts/` 无命中）——纯约定，正是本引擎反复批判的 SDD 通病：
// 只有出口（不许脑补）没有入口（不教怎么找模糊点），且不可度量。
// 本锚只约束「锚日起新建的 spec」在 draft→approved 时须过歧义清单门（6 维闭集 × 状态闭集 × 待澄清归零）；
// 锚前存量不回填（同 delegationSince / attributionSince 存量豁免纪律），不可判定（缺「日期」字段）不误报。
// 缺键（v1–v12）→ 该门整体跳过（存量零噪声）。
const V13 = merge(V12, {
  clarifySince: '2026-10-22', // 歧义清单门生效锚（2026-10-22 clarify-ledger）；v1–v12 无此键 → 该门整体跳过
});

// 版本 14 = v13 + 验收覆盖门生效锚 coverageSince（coverage-map 2026-10-22）。
// 背景（实测）：37 对 L2/L3 intent↔spec 各有一条证据链（intent 走检查 8 勾验、spec 走检查 23 判据对账），
// 但无编号相连——intent 新增验收而 spec 未同步时两门都放行，覆盖率只能条数粗比（300:228）无法判定漏检。
// 本锚起：spec 确认门要求 intent 验收编号 A1..An 且每条至少被 spec 判据表「对应验收」列引用一次（单向）。
// 锚前存量不回填（13 对连判据表都没有，回填即逼改 37 份文档）；缺日期/无同名 intent（修复类）/无判据表 → 跳过。
const V14 = merge(V13, {
  coverageSince: '2026-10-22', // 验收覆盖门生效锚（2026-10-22 coverage-map）；v1–v13 无此键 → 该门整体跳过
});

// 版本 15 = v14 + spec 前提质询门生效锚 premiseSince（premise-interrogation 2026-10-29）。
// 背景：2026-10-23 一次 L3 事件（user 发现）——spec 把「代用后显示成谁」的
// 展示诉求写成存储身份改写，20 个测试按错误前提固化期望、独立复核只核实现自洽不质疑前提，门禁/测试/复核
// 三层同源失效。歧义清单门（clarifySince）拦「列出的维度没想清」，拦不住「自信的错误解读」——前提不是歧义，
// 是未被质询的立论。本锚起：spec draft→approved 须有非空且非占位的「前提质询」表（前提 | 反问 | 结论与依据；
// 无解读风险的小件写「无关键前提」行 + 理由）。锚 = 发布次日（2026-10-30，沿 check14HardSince 先例）：
// 当日在途件不追溯。缺键（v1–v14）→ 该门整体跳过（存量零噪声）。
const V15 = merge(V14, {
  premiseSince: '2026-10-30', // spec 前提质询门生效锚（2026-10-29 premise-interrogation）；v1–v14 无此键 → 该门整体跳过
});

// 版本 16 = v15 + 检查 29 的回归清单执法者配对生效锚 regrEnforcerSince（2026-11-11 owner 拍板决策二）。
// 背景：2026-11-10 审计 P1——回归清单「执法者」列 168 条空置长期无告警（规则已写但无物执法 = 重犯信号，
// 清单规则 7 的人工纪律无机器面）。本锚起：回归清单（主台账「防复发验证」节 + 分片）日期 ≥ 锚的数据行
// 「执法者」列须非空——真执法资产或显式 [prompt-only]（消费段 check-loop-sections/s29-regr-enforcer.mjs）。
// 锚 = 次日（2026-11-12，沿 check14HardSince / premiseSince 先例）：锚前存量不追溯（同 convergenceSince 惯例，
// 当日已人工清零 + 170 条显式 [prompt-only] 挂债）。缺键（v1–v15）→ 该门整体跳过（存量零噪声）。
const V16 = merge(V15, {
  regrEnforcerSince: '2026-11-12', // 检查 29 回归清单执法者配对生效锚（2026-11-11 regr-enforcer，owner 拍板决策二）；v1–v15 无此键 → 该门整体跳过
});

// 版本 17 = v16 + plan→done 关单改动面对账门的生效锚 scopeSince（issue #104）。
// 背景：关单技能 §0.1 写了「关单前跑 scope --strict，非 0 即停」，但 confirm-doc 置 done 从不核改动面，
// 机制登记因此可以声称「越界即拒关单」而机器上没有执法点。锚日起新建档的 plan 置 done 须过
// stage-gates.scopeGate（自 approved 提交起逐提交对账到工作区，改了未声明的文件即拒）；锚前存量件
// 沿 stockExempt 放行。缺键（v1–v16）→ 该门整体跳过，装户经 engine.json policyVersion: 17 选入。
const V17 = merge(V16, {
  scopeSince: '2026-12-08', // plan→done 改动面对账门生效锚（issue #104）；v1–v16 无此键 → 该门整体跳过
});

export const POLICIES = {
  1: V1,
  2: V2,
  3: V3,
  4: V4,
  5: V5,
  6: V6,
  7: V7,
  8: V8,
  9: V9,
  10: V10,
  11: V11,
  12: V12,
  13: V13,
  14: V14,
  15: V15,
  16: V16,
  17: V17,
};

export function loadKitPolicy(root) {
  let raw = null;
  try {
    raw = readJsonSync(path.join(root, '.agents', 'config', 'engine.json'));
  } catch { /* 无 kit 或不可解析 */ }
  const requested = raw && Number.isInteger(raw.policyVersion) ? raw.policyVersion : 1;
  const policyVersion = Object.prototype.hasOwnProperty.call(POLICIES, requested) ? requested : 1;
  return {
    ...POLICIES[policyVersion],
    policyVersion,
    requestedVersion: requested,
    audit: raw && typeof raw.audit === 'boolean' ? raw.audit : undefined,
  };
}

export function auditEnabled(policy) {
  return policy.audit !== false;
}

// ---- 测试绿凭证判定（verify-evidence）----
// 单源（confirm-doc done 前置与 check-loop 检查 8 对账共用——防两处窗口字面量漂移，N3 教训）：
// hasFreshVerifyLine(lines, now)：verifications.jsonl 的行数组里是否存在「ts 距 now ≤ 24h 且
// exitCode === 0」的绿行。坏行（非 JSON / 缺 ts）跳过不抛；窗口 24h = 覆盖「跑 verify → 跨会话/
// 隔夜 → 次日关单」节奏（spec 2026-10-07-verify-evidence 论证）。
// testCmd 行剔除（2026-10-09 AI-Native 架构审查修复）：verify.mjs --test-cmd 是引擎自测的夹具通道，
// 其绿行记的是注入的假命令（exitCode 0 ≠ 真门全绿），不得充当关单凭证——正常生产跑不写此键。
// stub 行剔除（2026-11-27 审计 D39）：--stub-gate 同属夹具注入命令（单门替换门表却走生产尾段），
// suite=all-gates 的绿行同样不是真门全绿。
// scope 行放行（verify-diet 2026-10-21 ②）：verify --scope diff 的绿行带 scope 标记（变更面未触产品
// 重门的增量关单）——算合法关单凭证：面计算已担保分支未触对应产品路径（口径单源 verify-scope.mjs），
// 信任级同 24h 窗；关单前新提交须重跑（先提交、后跑门）。
// latestFreshVerifyLine（closeout-skill-hardening 2026-11-08）：返回 24h 窗口内**最新**绿行对象
// （同 ts 取后者），供 confirm-doc 关单时比对绿行的业务脏路径快照——「verify 之后又改了业务代码」
// 的判定需要绿行本体而非布尔值。布尔判定沿用 hasFreshVerifyLine 包装，check-loop 消费面零变化。
export function latestFreshVerifyLine(lines, now = Date.now()) {
  let best = null;
  for (const line of lines || []) {
    if (!line || !line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (e && e.testCmd === true) continue;
      // 引擎段增量门绿行（verify --engine，2026-10-11 C7）不构成关单凭证——纵深防御：verify.mjs
      // 本就不为其落绿行，此处再拦一道，防未来回归把 7 门绿写成 all-gates 凭证。
      if (e && e.engineOnly === true) continue;
      // 桩门绿行（审计 D39）：--stub-gate 用注入的假命令整表替换门表却走生产尾段，suite=all-gates
      // 但不代表门表全绿——与 testCmd 同处置，不得充当 confirm-doc 的 24h 新鲜度凭证。
      if (e && e.stub) continue;
      if (e && e.exitCode === 0 && typeof e.ts === 'string') {
        const t = Date.parse(e.ts);
        if (Number.isFinite(t) && now - t <= 24 * 60 * 60 * 1000
          && (!best || t >= Date.parse(best.ts))) best = e;
      }
    } catch { /* 坏行容忍跳过（confirmations.jsonl 同口径） */ }
  }
  return best;
}

export function hasFreshVerifyLine(lines, now = Date.now()) {
  return latestFreshVerifyLine(lines, now) !== null;
}

// ---- policy-as-code（R3-1）：machine-readable 策略面 ----
// policy.json 只做「引用 + 闭集 + 上限」声明，不复制各配置的业务内容：
//   - mechanism-registry.md 仍是机制登记的人类台账；required 必须与台账双向一致；
//   - gate-budgets.json / rule-budgets.txt / workflow-enums.txt / pipeline.json /
//     steering.json / agent-eval.json / model-roles.json / pr-review.json 仍是各自单源。
// `policy check` 是只读闸门；`policy explain` 与 gen-effective-policy 复用同一渲染。
export const POLICY_REL = '.agents/config/policy.json';
export const MECHANISM_STATUSES = ['现役', '待退役', '已退役'];
export const MECHANISM_TYPES = ['检出型', '健康静默', '不退役主干', '数据面'];

const mechanismStatusOf = (raw) => String(raw).replace(/\s*\[[^\]]*\]\s*$/, '').trim();
const mechanismTagOf = (raw) => {
  const m = String(raw).match(/\[([^\]]*)\]\s*$/);
  return m ? m[1].trim() : '';
};

// 机制登记表的单元格可含转义竖线（如 PreToolUse(Edit\|Write\|MultiEdit)）：按「前面不是反斜杠
// 的 |」切列，\| 当普通字符原样保留（不做反转义——渲染与其他读取方依赖该文本）。
const registryCells = (line) => line.split(/(?<!\\)\|/).slice(1, -1).map((cell) => cell.trim());

// parseMechanismRegistry：7 列管道表 → 行对象数组；列序固定（与 gen-engine-map 共用单源）。
export function parseMechanismRegistry(text) {
  const rows = [];
  for (const line of String(text).split(/\r?\n/)) {
    if (!/^\|/.test(line)) continue;
    if (/^\|[\s:|-]+\|?\s*$/.test(line)) continue;
    const cells = registryCells(line);
    if (cells.length !== 7 || cells[0] === '机制') continue;
    const [name, gate, criterion, threshold, lastTrigger, statusRaw, deadline] = cells;
    rows.push({
      name, gate, criterion, threshold, lastTrigger, statusRaw, deadline,
      status: mechanismStatusOf(statusRaw), tag: mechanismTagOf(statusRaw),
    });
  }
  return rows;
}

// kit 模板台账行源（issue #42）：policy 脚本随包分发、经 `flow-kit run` 从包内 templates 目录执行，
// scripts/../config/mechanism-registry.md 即 kit 模板面。升级/install 后 policy.json required 新增机制
// 而项目台账 userModified 不覆盖 → check 报「引用了未登记机制」，报错附可粘贴行、--fix 从这里取原行迁移。
const KIT_TEMPLATE_REGISTRY = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'config', 'mechanism-registry.md');

// 机制登记的符号引用校验（issue #106）：台账行承诺的执法点必须真实存在，否则治理文本可以长期
// 指向一个不存在的门而 check 全绿。可校验写法只有一种——反引号内的「脚本名.符号」（如
// `stage-gates.incidentFixGate`）；裸写法、配置键（如 `reviewPolicy.enforceHeterogeneous`）、文件引用
// （如 `verify.mjs`）与下游自有脚本都不校验，不误报。脚本按本脚本同目录的 kit 脚本解析（<脚本名>.mjs）。
const SYMBOL_REF_RE = /`([A-Za-z0-9_-]+)\.([A-Za-z_$][A-Za-z0-9_$]*)`/g;
const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));

// 按源码文本解析 ESM 导出名（不 import：kit 脚本顶层会解析 argv / process.exit）。含 export default、
// 声明式导出、export { a as b } 列表，并沿 export { … } from / export * from 跟一跳再导出。
// 2026-12-17 起 export：tools/gate-contracts-check.mjs 复用同一解析做条款 judge 校验（判据不复制）。
export function scriptExports(file, seen = new Set()) {
  if (seen.has(file)) return new Set();
  seen.add(file);
  let src;
  try { src = fs.readFileSync(file, 'utf8'); } catch { return new Set(); }
  // 注释按行剥（只删同一行内的块注释与行注释）：跨行剥离会被注释文字里的 /* 带偏，吞掉后面大段真实导出。
  const code = src.split(/\r?\n/).map((line) => line.replace(/\/\*.*?\*\//g, ' ').replace(/\/\/.*$/, ' ')).join('\n');
  const names = new Set();
  if (/^\s*export\s+default\b/m.test(code)) names.add('default');
  for (const m of code.matchAll(/^\s*export\s+(?:async\s+)?(?:function\*?|const|let|var|class)\s+([A-Za-z_$][\w$]*)/gm)) names.add(m[1]);
  for (const m of code.matchAll(/^\s*export\s*\{([^}]*)\}/gm)) {
    for (const part of m[1].split(',')) {
      const [local, alias] = part.trim().split(/\s+as\s+/);
      const name = (alias || local || '').trim();
      if (/^[A-Za-z_$][\w$]*$/.test(name)) names.add(name);
    }
  }
  for (const m of code.matchAll(/^\s*export\s*(?:\{[^}]*\}|\*)\s*from\s*['"]([^'"]+)['"]/gm)) {
    for (const name of scriptExports(path.resolve(path.dirname(file), m[1]), seen)) names.add(name);
  }
  return names;
}

function kitTemplateRow(name) {
  let text;
  try {
    text = fs.readFileSync(KIT_TEMPLATE_REGISTRY, 'utf8');
  } catch {
    return null;
  }
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('|')) continue;
    const cells = registryCells(line);
    if (cells.length !== 7 || cells[0] === '机制') continue;
    if (cells[0] === name) return line.trimEnd();
  }
  return null;
}

// kit 模板机制行所在的条件块（与 render/tokens.mjs 的 flow-kit:if 同口径）：
// 行被 pack/tier 条件块包住时，当前安装若未命中条件，则该行按设计裁剪、不算「required 缺行」。
function kitTemplateGate(name) {
  let text;
  try {
    text = fs.readFileSync(KIT_TEMPLATE_REGISTRY, 'utf8');
  } catch {
    return null;
  }
  let gate = null;
  for (const line of text.split(/\r?\n/)) {
    const open = /^\s*<!--\s*flow-kit:if\s+(.*?)\s*-->\s*$/.exec(line);
    if (open) {
      const packs = [];
      const tiers = [];
      for (const token of open[1].trim().split(/\s+/)) {
        const eq = token.indexOf('=');
        const kind = eq > 0 ? token.slice(0, eq) : token;
        const value = eq > 0 ? token.slice(eq + 1) : '';
        if (kind === 'pack') packs.push(value);
        else if (kind === 'tier') tiers.push(...value.split(',').map((v) => v.trim()));
      }
      gate = { packs, tiers };
      continue;
    }
    if (/^\s*<!--\s*flow-kit:endif\s*-->\s*$/.test(line)) {
      gate = null;
      continue;
    }
    if (!line.startsWith('|')) continue;
    const cells = registryCells(line);
    if (cells.length !== 7 || cells[0] === '机制') continue;
    if (cells[0] === name) return gate;
  }
  return null;
}

function installedCapabilities(root) {
  const raw = readText(root, '.agents/install-manifest.json');
  if (raw === null) return null;
  try {
    const manifest = JSON.parse(raw);
    return {
      packs: new Set(Array.isArray(manifest.packs) ? manifest.packs : []),
      tier: typeof manifest.tier === 'string' ? manifest.tier : '',
    };
  } catch {
    return null;
  }
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isPositiveInt = (value) => Number.isInteger(value) && value > 0;
const isString = (value) => typeof value === 'string' && value.trim() !== '';

function readText(root, rel) {
  try {
    return fs.readFileSync(path.join(root, rel), 'utf8').replace(/^﻿/, '');
  } catch {
    return null;
  }
}

function readJson(root, rel, problems, code = 'POLICY_SURFACE') {
  const text = readText(root, rel);
  if (text === null) {
    problems.push({ code, message: `缺少或不可读: ${rel}` });
    return null;
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    problems.push({ code, message: `${rel} JSON 解析失败: ${error.message}` });
    return null;
  }
}

function readPolicyConfig(root, problems) {
  const cfg = readJson(root, POLICY_REL, problems, 'POLICY_CONFIG');
  if (!cfg) return null;
  if (cfg.version !== 1) problems.push({ code: 'POLICY_CONFIG', message: `policy.json version 必须为 1（实际 ${cfg.version}）` });
  if (!isString(cfg.registry)) problems.push({ code: 'POLICY_CONFIG', message: 'policy.json 缺少 registry' });
  if (!isObject(cfg.surfaces)) {
    problems.push({ code: 'POLICY_CONFIG', message: 'policy.json 缺少 surfaces' });
  } else {
    for (const key of ['gates', 'gateBudgets', 'workflowEnums', 'pipeline', 'steering', 'agentEval', 'modelRoles', 'prReview']) {
      if (!isString(cfg.surfaces[key])) problems.push({ code: 'POLICY_CONFIG', message: `policy.json 缺少 surfaces.${key}` });
    }
  }
  return cfg;
}

function sameSet(actual, expected) {
  if (actual.length !== expected.length) return false;
  const a = [...new Set(actual)].sort();
  const b = [...new Set(expected)].sort();
  return a.length === b.length && a.every((value, i) => value === b[i]);
}

function checkMechanisms(root, cfg, problems, summary) {
  const rel = cfg.registry;
  let text = readText(root, rel);
  if (text === null && rel === '.agents/config/mechanism-registry.md' && fs.existsSync(KIT_TEMPLATE_REGISTRY)) {
    const manifestRaw = readText(root, '.agents/install-manifest.json');
    if (manifestRaw !== null) {
      try {
        const manifest = JSON.parse(manifestRaw);
        if (manifest?.files && !(rel in manifest.files)) {
          text = fs.readFileSync(KIT_TEMPLATE_REGISTRY, 'utf8');
        }
      } catch { /* 损坏的 manifest 不回退，按缺失处理 */ }
    }
  }
  if (text === null) {
    problems.push({ code: 'POLICY_MECHANISM', message: `缺少机制台账: ${rel}` });
    return [];
  }
  const rows = parseMechanismRegistry(text);
  if (!rows.length) {
    problems.push({ code: 'POLICY_MECHANISM', message: `机制台账没有可解析的数据行: ${rel}` });
    return [];
  }
  const statuses = Array.isArray(cfg.mechanisms?.statuses) ? cfg.mechanisms.statuses : MECHANISM_STATUSES;
  const types = Array.isArray(cfg.mechanisms?.types) ? cfg.mechanisms.types : MECHANISM_TYPES;
  const required = Array.isArray(cfg.mechanisms?.required) ? cfg.mechanisms.required : null;
  if (!required) {
    problems.push({ code: 'POLICY_MECHANISM', message: 'policy.json 缺少 mechanisms.required' });
    return rows;
  }
  const names = new Set();
  let symbolRefs = 0;
  for (const row of rows) {
    if (names.has(row.name)) problems.push({ code: 'POLICY_MECHANISM', message: `机制台账重复登记: ${row.name}` });
    names.add(row.name);
    if (!statuses.includes(row.status)) {
      problems.push({ code: 'POLICY_MECHANISM', message: `机制状态不在闭集（${row.name}）: ${row.statusRaw}` });
    }
    if (!types.includes(row.tag)) {
      problems.push({
        code: 'POLICY_MECHANISM',
        message: `机制类型不在闭集（${row.name}）: ${row.statusRaw}——状态列补 [类型] 标记（检出型/健康静默/不退役主干/数据面）`,
      });
    }
    if (row.status === '现役' && (!isString(row.gate) || row.gate === '—')) {
      problems.push({ code: 'POLICY_MECHANISM', message: `现役机制缺少门禁位置: ${row.name}` });
    }
    if (isString(row.deadline) && row.deadline !== '—' && !/^复评\s*\d{4}-\d{2}-\d{2}$/.test(row.deadline)) {
      problems.push({ code: 'POLICY_MECHANISM', message: `机制处置期限格式非法（${row.name}）: ${row.deadline}` });
    }
    for (const cell of [row.gate, row.criterion, row.threshold, row.lastTrigger, row.statusRaw, row.deadline]) {
      for (const m of cell.matchAll(SYMBOL_REF_RE)) {
        const [, script, symbol] = m;
        const file = path.join(SCRIPTS_DIR, `${script}.mjs`);
        // 脚本不在 kit 里（下游自有 / 配置键）或 token 本身是 kit 目录下的文件引用（如 `verify.mjs`）→ 不校验
        if (!fs.existsSync(file) || fs.existsSync(path.join(SCRIPTS_DIR, `${script}.${symbol}`))) continue;
        if (scriptExports(file).has(symbol)) { symbolRefs++; continue; }
        problems.push({
          code: 'POLICY_MECHANISM_SYMBOL',
          message: `机制登记引用了不存在的符号（${row.name}）: ${script}.mjs 未导出 ${symbol}——改成真实导出名，或删去该引用`,
        });
      }
    }
  }
  const requiredSet = new Set(required);
  const installed = installedCapabilities(root);
  for (const name of requiredSet) {
    if (names.has(name)) continue;
    const gate = kitTemplateGate(name);
    const gatedOut = gate !== null && installed !== null
      && !(gate.packs.every((pack) => installed.packs.has(pack))
        && (gate.tiers.length === 0 || gate.tiers.includes(installed.tier)));
    if (gatedOut) continue;
    const templateRow = kitTemplateRow(name);
    const hint = templateRow !== null
      ? `\n    可粘贴行（取自 kit 模板，门禁位置/CI 描述按本仓改写）: ${templateRow}`
      : '\n    kit 模板中无此机制行——需手工登记（7 列管道表：机制|门禁位置|判据|阈值|最近触发|状态[类型]|处置期限）';
    problems.push({
      code: 'POLICY_MECHANISM',
      message: `policy.json 引用了未登记机制: ${name}${hint}`,
      fix: { kind: 'registry-row', name },
    });
  }
  for (const name of names) {
    if (requiredSet.has(name)) continue;
    problems.push({
      code: 'POLICY_MECHANISM',
      message: `机制未登记到 policy.json: ${name}\n    修法：把 "${name}" 追加到 policy.json mechanisms.required，或 policy check --fix 自动登记`,
      fix: { kind: 'required-entry', name },
    });
  }
  const count = (status) => rows.filter((row) => row.status === status).length;
  if (summary) {
    summary.mechanisms = {
      total: rows.length,
      active: count('现役'),
      pending: count('待退役'),
      retired: count('已退役'),
      symbolRefs,
    };
  }
  return rows;
}

function checkBudgets(root, cfg, problems, summary, runBudgets) {
  const surfaces = cfg.surfaces || {};
  const maxGateMs = isPositiveInt(cfg.budgets?.gateMaxMs) ? cfg.budgets.gateMaxMs : null;
  const gateRel = surfaces.gateBudgets;
  let gate = null;
  if (!isString(gateRel)) {
    problems.push({ code: 'POLICY_BUDGET', message: 'policy.json 缺少 surfaces.gateBudgets' });
  } else {
    gate = readJson(root, gateRel, problems, 'POLICY_BUDGET');
  }
  if (gate) {
    for (const key of ['fullMs', 'scopeMs']) {
      if (!isPositiveInt(gate[key])) {
        problems.push({ code: 'POLICY_BUDGET', message: `${gateRel}.${key} 必须为正整数` });
      } else if (maxGateMs !== null && gate[key] > maxGateMs) {
        problems.push({ code: 'POLICY_BUDGET', message: `${gateRel}.${key}=${gate[key]} 超过策略上限 ${maxGateMs}ms` });
      }
    }
    if (isPositiveInt(gate.fullMs) && isPositiveInt(gate.scopeMs) && gate.scopeMs > gate.fullMs) {
      problems.push({ code: 'POLICY_BUDGET', message: `${gateRel}.scopeMs 不得大于 fullMs` });
    }
  }

  // 常驻资产数量预算：不依赖各 stack 的 rule-budgets.txt 是否非空，所有安装都受同一上限约束。
  const countEntries = (dir, predicate) => {
    try {
      return fs.readdirSync(path.join(root, dir), { withFileTypes: true }).filter(predicate).length;
    } catch {
      return 0;
    }
  };
  const assetCounts = {
    maxCommandFiles: countEntries('.agents/commands', (entry) => entry.isFile() && entry.name.endsWith('.md')),
    maxSkillFiles: countEntries('.agents/skills', (entry) => entry.isDirectory()
      && fs.existsSync(path.join(root, '.agents', 'skills', entry.name, 'SKILL.md'))),
  };
  for (const [key, actual] of Object.entries(assetCounts)) {
    const limit = cfg.budgets?.[key];
    if (!isPositiveInt(limit)) {
      problems.push({ code: 'POLICY_BUDGET', message: `policy.json budgets.${key} 必须为正整数` });
    } else if (actual > limit) {
      problems.push({ code: 'POLICY_BUDGET', message: `.agents/${key === 'maxCommandFiles' ? 'commands' : 'skills'} ${actual} 项超过策略上限 ${limit} 项——新增须先退役一项` });
    }
  }
  const mechanismLimit = cfg.budgets?.maxMechanismRows;
  if (!isPositiveInt(mechanismLimit)) {
    problems.push({ code: 'POLICY_BUDGET', message: 'policy.json budgets.maxMechanismRows 必须为正整数' });
  } else if (summary.mechanisms?.total > mechanismLimit) {
    problems.push({ code: 'POLICY_BUDGET', message: `机制台账 ${summary.mechanisms.total} 行超过策略上限 ${mechanismLimit} 行——新增须先退役一项` });
  }
  if (summary) summary.budgets = { ...(summary.budgets || {}), ...assetCounts };

  const ruleRel = surfaces.ruleBudgets;
  const ruleText = isString(ruleRel) ? readText(root, ruleRel) : null;
  const optional = Array.isArray(cfg.optionalSurfaces) ? cfg.optionalSurfaces : [];
  if (ruleText === null) {
    if (isString(ruleRel) && !optional.includes('ruleBudgets')) {
      problems.push({ code: 'POLICY_BUDGET', message: `缺少规则预算表: ${ruleRel}` });
    }
  } else {
    const maxBytes = isPositiveInt(cfg.budgets?.ruleMaxBytes) ? cfg.budgets.ruleMaxBytes : null;
    const bytes = Buffer.byteLength(ruleText, 'utf8');
    if (maxBytes !== null && bytes > maxBytes) {
      problems.push({ code: 'POLICY_BUDGET', message: `${ruleRel} ${bytes}B 超过策略上限 ${maxBytes}B` });
    }
    let entries = 0;
    for (const [index, line] of ruleText.split(/\r?\n/).entries()) {
      if (!line.trim() || line.trimStart().startsWith('#')) continue;
      const cut = line.lastIndexOf(' ');
      const pattern = cut < 0 ? '' : line.slice(0, cut).trim();
      const limit = cut < 0 ? '' : line.slice(cut + 1).trim();
      if (!pattern || !/^\d+(?:#(?:count|line))?$/.test(limit) || Number.parseInt(limit, 10) <= 0) {
        problems.push({ code: 'POLICY_BUDGET', message: `${ruleRel}:${index + 1} 预算行非法: ${line}` });
        continue;
      }
      entries += 1;
    }
    if (summary) summary.budgets = { ...(summary.budgets || {}), ruleEntries: entries, ruleBytes: bytes };
  }

  // 预算执法复用 rule-budget.mjs（单源口径）；只在目标本身是 git 根时运行，
  // 避免 git rev-parse 把子目录目标抬到父仓后读错预算表。
  if (ruleText !== null && runBudgets) {
    const script = process.env.FLOW_KIT_RUNTIME_SCRIPTS
      ? path.join(process.env.FLOW_KIT_RUNTIME_SCRIPTS, 'rule-budget.mjs')
      : path.join(root, '.agents', 'scripts', 'rule-budget.mjs');
    const safeRealpath = (p) => {
      try {
        return fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p);
      } catch {
        return path.resolve(p);
      }
    };
    const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: root, encoding: 'utf8', windowsHide: true });
    const atGitRoot = top.status === 0 && safeRealpath(top.stdout.trim()).toLowerCase() === safeRealpath(root).toLowerCase();
    if (fs.existsSync(script) && atGitRoot) {
      const run = spawnSync(process.execPath, [script, '--all'], {
        cwd: root, encoding: 'utf8', timeout: 120000, windowsHide: true,
      });
      if (run.error) {
        problems.push({ code: 'POLICY_BUDGET', message: `rule-budget 执行失败: ${run.error.message}` });
      } else if (run.status !== 0) {
        const detail = String(run.stdout || run.stderr || '').trim().split(/\r?\n/).slice(-8).join(' | ');
        problems.push({ code: 'POLICY_BUDGET', message: `规则预算超限或检查失败: ${detail || `exit ${run.status}`}` });
      }
    }
  }

  if (summary && gate) summary.budgets = { ...(summary.budgets || {}), fullMs: gate.fullMs, scopeMs: gate.scopeMs };
}

function checkEnums(root, cfg, problems, summary) {
  const surfaces = cfg.surfaces || {};
  const enumsRel = surfaces.workflowEnums;
  if (!isString(enumsRel)) {
    problems.push({ code: 'POLICY_ENUM', message: 'policy.json 缺少 surfaces.workflowEnums' });
  } else {
    const text = readText(root, enumsRel);
    if (text === null) {
      problems.push({ code: 'POLICY_ENUM', message: `缺少枚举单源: ${enumsRel}` });
    } else {
      try {
        const enums = parseEnums(text);
        validateEnums(enums);
        for (const key of cfg.enums?.workflowKeys || []) {
          if (!Array.isArray(enums[key])) problems.push({ code: 'POLICY_ENUM', message: `workflow-enums 缺少策略要求的键: ${key}` });
        }
        if (summary) summary.enums = { ...(summary.enums || {}), workflowKeys: Object.keys(enums).length };
      } catch (error) {
        problems.push({ code: 'POLICY_ENUM', message: `workflow-enums 校验失败: ${error.message}` });
      }
    }
  }

  const pipelineRel = surfaces.pipeline;
  const pipeline = isString(pipelineRel) ? readJson(root, pipelineRel, problems, 'POLICY_ENUM') : null;
  if (pipeline) {
    const stages = pipeline.stages;
    if (!Array.isArray(stages) || !stages.every(isString)) {
      problems.push({ code: 'POLICY_ENUM', message: `${pipelineRel}.stages 必须为非空字符串数组` });
    } else {
      if (new Set(stages).size !== stages.length) problems.push({ code: 'POLICY_ENUM', message: `${pipelineRel}.stages 存在重复项` });
      for (const stage of cfg.enums?.pipelineRequiredStages || []) {
        if (!stages.includes(stage)) problems.push({ code: 'POLICY_ENUM', message: `${pipelineRel}.stages 缺少必需阶段: ${stage}` });
      }
      if (summary) summary.enums = { ...(summary.enums || {}), pipelineStages: stages.length };
    }
    const stops = pipeline.stopTypes;
    const expectedStops = Array.isArray(cfg.enums?.pipelineStopTypes) ? cfg.enums.pipelineStopTypes : null;
    if (!Array.isArray(stops) || !stops.every(isString)) {
      problems.push({ code: 'POLICY_ENUM', message: `${pipelineRel}.stopTypes 必须为非空字符串数组` });
    } else if (new Set(stops).size !== stops.length) {
      problems.push({ code: 'POLICY_ENUM', message: `${pipelineRel}.stopTypes 存在重复项` });
    } else if (expectedStops && !sameSet(stops, expectedStops)) {
      problems.push({ code: 'POLICY_ENUM', message: `${pipelineRel}.stopTypes 与策略闭集不一致: ${stops.join(',')}` });
    } else if (!expectedStops) {
      problems.push({ code: 'POLICY_ENUM', message: 'policy.json 缺少 enums.pipelineStopTypes' });
    }
    if (summary && Array.isArray(stops)) summary.enums = { ...(summary.enums || {}), stopTypes: stops.length };
  }
}

function checkRoles(root, cfg, problems, summary) {
  const surfaces = cfg.surfaces || {};
  const modelRel = surfaces.modelRoles;
  const modelCfg = isString(modelRel) ? readJson(root, modelRel, problems, 'POLICY_ROLE') : null;
  const expected = Array.isArray(cfg.roles?.modelRoles) ? cfg.roles.modelRoles : [];
  const fallbacks = Array.isArray(cfg.roles?.modelFallbacks) ? cfg.roles.modelFallbacks : [];
  if (modelCfg) {
    if (!isObject(modelCfg.roles)) {
      problems.push({ code: 'POLICY_ROLE', message: `${modelRel}.roles 必须为对象` });
    } else {
      const keys = Object.keys(modelCfg.roles);
      for (const role of expected) {
        if (!keys.includes(role)) problems.push({ code: 'POLICY_ROLE', message: `${modelRel}.roles 缺少角色: ${role}` });
      }
      for (const role of keys) {
        if (!expected.includes(role)) problems.push({ code: 'POLICY_ROLE', message: `${modelRel}.roles 含未登记角色: ${role}` });
        const entry = modelCfg.roles[role];
        if (!isObject(entry)) {
          problems.push({ code: 'POLICY_ROLE', message: `${modelRel}.roles.${role} 必须为对象` });
          continue;
        }
        if (entry.model !== null && !isString(entry.model)) {
          problems.push({ code: 'POLICY_ROLE', message: `${modelRel}.roles.${role}.model 必须为字符串或 null` });
        }
        if ('heterogeneous' in entry && typeof entry.heterogeneous !== 'boolean') {
          problems.push({ code: 'POLICY_ROLE', message: `${modelRel}.roles.${role}.heterogeneous 必须为布尔` });
        }
      }
      if (isString(modelCfg.fallback) && !fallbacks.includes(modelCfg.fallback)) {
        problems.push({ code: 'POLICY_ROLE', message: `${modelRel}.fallback 不在策略闭集: ${modelCfg.fallback}` });
      }
      if (summary) summary.roles = { ...(summary.roles || {}), modelRoles: keys.length };
    }
  }

  const optional = Array.isArray(cfg.optionalSurfaces) ? cfg.optionalSurfaces : [];
  const prRel = surfaces.prReview;
  const skipOptionalPrReview = isString(prRel)
    && !fs.existsSync(path.join(root, prRel))
    && optional.includes('prReview');
  const prCfg = isString(prRel) && !skipOptionalPrReview
    ? readJson(root, prRel, problems, 'POLICY_ROLE')
    : null;
  const prExpected = Array.isArray(cfg.roles?.prReviewRoles) ? cfg.roles.prReviewRoles : [];
  if (prCfg) {
    if (!isObject(prCfg.modelRoles)) {
      problems.push({ code: 'POLICY_ROLE', message: `${prRel}.modelRoles 必须为对象` });
    } else {
      const keys = Object.keys(prCfg.modelRoles);
      for (const role of prExpected) {
        if (!keys.includes(role)) problems.push({ code: 'POLICY_ROLE', message: `${prRel}.modelRoles 缺少角色: ${role}` });
      }
      for (const role of keys) {
        if (!prExpected.includes(role)) problems.push({ code: 'POLICY_ROLE', message: `${prRel}.modelRoles 含未登记角色: ${role}` });
        if (!expected.includes(prCfg.modelRoles[role])) {
          problems.push({ code: 'POLICY_ROLE', message: `${prRel}.modelRoles.${role} 引用了未登记模型角色: ${prCfg.modelRoles[role]}` });
        }
      }
      if (prCfg.verifiersPerFinding !== undefined && !isPositiveInt(prCfg.verifiersPerFinding)) {
        problems.push({ code: 'POLICY_ROLE', message: `${prRel}.verifiersPerFinding 必须为正整数` });
      }
      if (summary) summary.roles = { ...(summary.roles || {}), prReviewRoles: keys.length };
    }
  }

  // 本地覆盖是用户资产：只校验它引用的角色/模型形状，不改写、不要求存在。
  const localRel = modelCfg?.localOverride;
  if (isString(localRel) && fs.existsSync(path.join(root, localRel))) {
    const local = readJson(root, localRel, problems, 'POLICY_ROLE');
    if (local && isObject(local.roles)) {
      for (const [role, entry] of Object.entries(local.roles)) {
        if (!expected.includes(role)) problems.push({ code: 'POLICY_ROLE', message: `${localRel} 含未登记角色: ${role}` });
        if (isObject(entry) && entry.model !== undefined && !isString(entry.model)) {
          problems.push({ code: 'POLICY_ROLE', message: `${localRel}.roles.${role}.model 必须为非空字符串` });
        }
      }
    }
  }
}

function checkSteeringAndEval(root, cfg, problems) {
  const surfaces = cfg.surfaces || {};
  const steeringRel = surfaces.steering;
  const steering = isString(steeringRel) ? readJson(root, steeringRel, problems, 'POLICY_CONFIG') : null;
  if (steering) {
    if (!isObject(steering.tiers) || !Object.keys(steering.tiers).length) {
      problems.push({ code: 'POLICY_CONFIG', message: `${steeringRel}.tiers 必须为非空对象` });
    } else if (!Object.prototype.hasOwnProperty.call(steering.tiers, steering.defaultTier)) {
      problems.push({ code: 'POLICY_CONFIG', message: `${steeringRel}.defaultTier 不在 tiers 内: ${steering.defaultTier}` });
    }
    if (!Array.isArray(steering.invariants) || !steering.invariants.every(isString)) {
      problems.push({ code: 'POLICY_CONFIG', message: `${steeringRel}.invariants 必须为非空字符串数组` });
    }
  }

  const evalRel = surfaces.agentEval;
  const evalCfg = isString(evalRel) ? readJson(root, evalRel, problems, 'POLICY_CONFIG') : null;
  if (evalCfg) {
    if (typeof evalCfg.threshold !== 'number' || evalCfg.threshold < 0 || evalCfg.threshold > 1) {
      problems.push({ code: 'POLICY_CONFIG', message: `${evalRel}.threshold 必须在 [0,1]` });
    }
    if (!isPositiveInt(evalCfg.maxAgeDays)) problems.push({ code: 'POLICY_CONFIG', message: `${evalRel}.maxAgeDays 必须为正整数` });
    if (!isPositiveInt(evalCfg.minTasks)) problems.push({ code: 'POLICY_CONFIG', message: `${evalRel}.minTasks 必须为正整数` });
    if (!Array.isArray(evalCfg.sensitive) || !evalCfg.sensitive.every(isString)) {
      problems.push({ code: 'POLICY_CONFIG', message: `${evalRel}.sensitive 必须为字符串数组` });
    }
    if (!isString(evalCfg.results)) problems.push({ code: 'POLICY_CONFIG', message: `${evalRel}.results 必须为路径字符串` });
  }
}

export function checkPolicy(root, { runBudgets = true } = {}) {
  const problems = [];
  const summary = {};
  const cfg = readPolicyConfig(root, problems);
  if (!cfg) return { ok: false, problems, summary };
  if (cfg.registry) checkMechanisms(root, cfg, problems, summary);
  checkBudgets(root, cfg, problems, summary, runBudgets);
  checkEnums(root, cfg, problems, summary);
  checkRoles(root, cfg, problems, summary);
  checkSteeringAndEval(root, cfg, problems);
  return { ok: problems.length === 0, problems, summary };
}

// 退役闭环的只读月度视图：把台账里已进入待退役、或复评日期到期的机制变成显式待办。
// 不根据「零命中」自动改状态——数据充分性与附加条件仍由月度对账裁决；本视图只负责催办已作出的决定。
export function reviewMechanisms(root, { now = new Date() } = {}) {
  const problems = [];
  const cfg = readPolicyConfig(root, problems);
  const text = cfg?.registry ? readText(root, cfg.registry) : null;
  const rows = text === null ? [] : parseMechanismRegistry(text);
  const today = now.toISOString().slice(0, 10);
  const pending = rows.filter((row) => row.status === '待退役');
  const overdue = rows.filter((row) => {
    if (!/^复评\s*\d{4}-\d{2}-\d{2}$/.test(row.deadline)) return false;
    return row.deadline.replace(/^复评\s*/, '') < today;
  });
  return {
    ok: problems.length === 0 && pending.length === 0 && overdue.length === 0,
    problems,
    review: { asOf: today, pending, overdue },
  };
}

// explain / gen-effective-policy 共用的策略面视图；只读、不写盘。
export function renderPolicySection(root, result = checkPolicy(root, { runBudgets: false })) {
  const jsonOf = (rel) => {
    const text = isString(rel) ? readText(root, rel) : null;
    if (text === null) return null;
    try { return JSON.parse(text); } catch { return null; }
  };
  const cfg = jsonOf(POLICY_REL);
  const lines = [];
  lines.push('## 策略面（policy.json）');
  lines.push('');
  if (!cfg) {
    lines.push('> policy.json 缺失或不可解析；运行 `flow-kit run policy.mjs check` 查看问题。');
    return lines;
  }
  const rows = isString(cfg.registry) ? parseMechanismRegistry(readText(root, cfg.registry) || '') : [];
  const count = (status) => rows.filter((row) => row.status === status).length;
  lines.push(`> 版本 ${cfg.version}；机制台账 ${rows.length} 行（现役 ${count('现役')} / 待退役 ${count('待退役')} / 已退役 ${count('已退役')}）。`);
  lines.push('');
  lines.push('| 机制 | 状态 | 类型 |');
  lines.push('|---|---|---|');
  for (const row of rows) lines.push(`| ${row.name} | ${row.status} | ${row.tag || '—'} |`);

  const gate = jsonOf(cfg.surfaces?.gateBudgets);
  if (gate) {
    lines.push('');
    lines.push(`- 门禁墙钟预算：fullMs ${gate.fullMs}ms / scopeMs ${gate.scopeMs}ms（策略上限 ${cfg.budgets?.gateMaxMs || '—'}ms）。`);
  }
  const ruleText = isString(cfg.surfaces?.ruleBudgets) ? readText(root, cfg.surfaces.ruleBudgets) : null;
  if (ruleText !== null) {
    const entries = ruleText.split(/\r?\n/).filter((line) => line.trim() && !line.trimStart().startsWith('#')).length;
    lines.push(`- 常驻面预算：${entries} 条 / ${Buffer.byteLength(ruleText, 'utf8')}B（策略上限 ${cfg.budgets?.ruleMaxBytes || '—'}B）。`);
  }
  const pipeline = jsonOf(cfg.surfaces?.pipeline);
  if (pipeline) {
    lines.push(`- 流水线枚举：${Array.isArray(pipeline.stages) ? pipeline.stages.length : 0} 个阶段 / ${Array.isArray(pipeline.stopTypes) ? pipeline.stopTypes.length : 0} 类停止原因。`);
  }
  const models = jsonOf(cfg.surfaces?.modelRoles);
  if (models?.roles) {
    lines.push(`- 模型角色：${Object.keys(models.roles).join(' / ')}（fallback ${models.fallback || '—'}）。`);
  }
  const pr = jsonOf(cfg.surfaces?.prReview);
  if (pr?.modelRoles) {
    lines.push(`- 评审角色映射：${Object.entries(pr.modelRoles).map(([role, model]) => `${role}→${model}`).join(' / ')}。`);
  }
  if (!result.ok) {
    lines.push('');
    lines.push(`> ⚠️ policy check 未通过：${result.problems.length} 项问题（详见 \`flow-kit run policy.mjs check\`）。`);
  }
  return lines;
}

// --fix 一次性迁移（issue #42）：升级/install 给了新 policy.json，而项目台账 userModified 不覆盖，
// 双向登记漂移必红。可自动修的只有两类——台账缺行（kit 模板原行补）与 required 缺名（追加数组尾）；
// 类型/状态闭集、门禁位置、期限格式、重复登记无法推断，不替用户猜。
// 台账写入走「读全文 → 最后一条 7 列数据行后插入 → 写回」，换行符按原文首个换行符判断，保持 CRLF/LF 原样。
function insertRegistryRows(text, newRows) {
  const eol = (/\r\n|\r|\n/.exec(text) || ['\n'])[0];
  const lines = text.split(/\r\n|\r|\n/);
  let lastIdx = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.startsWith('|')) continue;
    if (/^\|[\s:|-]+\|?\s*$/.test(line)) continue;
    const cells = registryCells(line);
    if (cells.length !== 7 || cells[0] === '机制') continue;
    lastIdx = i;
  }
  if (lastIdx < 0) return null;
  return [...lines.slice(0, lastIdx + 1), ...newRows, ...lines.slice(lastIdx + 1)].join(eol);
}

function applyPolicyFixes(root, problems, { json, stdout, stderr }) {
  const note = json ? stderr : stdout; // --json 下 stdout 只留最终 JSON，修复进度走 stderr
  const rowNames = [...new Set(problems.filter((p) => p.fix?.kind === 'registry-row').map((p) => p.fix.name))];
  const entryNames = [...new Set(problems.filter((p) => p.fix?.kind === 'required-entry').map((p) => p.fix.name))];
  if (!rowNames.length && !entryNames.length) return false;
  const cfgText = readText(root, POLICY_REL);
  if (cfgText === null) throw new Error('--fix 读回 policy.json 失败（文件在 check 之后被改动？）');
  const cfg = JSON.parse(cfgText);
  let changed = false;

  if (rowNames.length) {
    const missing = [];
    const rows = [];
    for (const name of rowNames) {
      const row = kitTemplateRow(name);
      if (row === null) missing.push(name);
      else rows.push(row);
    }
    if (rows.length) {
      const registryText = readText(root, cfg.registry);
      const next = registryText === null ? null : insertRegistryRows(registryText, rows);
      if (next === null) {
        // 首次 check 刚确认过台账有数据行；走到这里只能是文件在 check 后被改动的竞态——loud 失败不静默。
        throw new Error(`--fix 追加机制台账失败：${cfg.registry} 无插入点（文件在 check 之后被改动？）`);
      }
      fs.writeFileSync(path.join(root, cfg.registry), next, 'utf8');
      const appended = rowNames.filter((name) => !missing.includes(name));
      note(`[policy] --fix 已追加机制台账 ${rows.length} 行（取自 kit 模板）：${appended.join('、')}`);
      changed = true;
    }
    if (missing.length) stderr(`[policy] --fix 未能自动迁移：${missing.join('、')}（kit 模板无对应行）`);
  }

  if (entryNames.length) {
    const required = Array.isArray(cfg.mechanisms?.required) ? cfg.mechanisms.required : [];
    const added = entryNames.filter((name) => !required.includes(name));
    if (added.length) {
      required.push(...added);
      fs.writeFileSync(path.join(root, POLICY_REL), `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
      note(`[policy] --fix 已把 ${added.length} 个机制登入 policy.json required：${added.join('、')}`);
      changed = true;
    }
  }
  return changed;
}

const POLICY_USAGE = `用法：
  flow-kit run policy.mjs check [--root <dir>] [--json] [--fix]
  flow-kit run policy.mjs review [--root <dir>] [--json] [--check]
  flow-kit run policy.mjs explain [--root <dir>] [--json]

check 校验机制登记（含反引号「脚本名.符号」引用的导出存在性）、预算、枚举闭集、角色/模型引用与策略面完整性；
check --fix 一次性迁移升级后的双向登记漂移（台账缺行取自 kit 模板原行、required 缺名追加数组尾；
类型/状态闭集、门禁位置、期限格式、重复登记、符号引用不自动修），写入后重跑 check 按最终结果退出。
review 只读列出待退役与复评到期机制；--check 在存在待办时退出 1，供 CI 强制月度处置。
explain 输出当前生效策略视图（gen-effective-policy 亦复用同一视图）。`;

function emitCheckResult(result, { json, stdout, stderr }) {
  if (json) {
    stdout(JSON.stringify(result, null, 2));
    return result.ok ? 0 : 1;
  }
  if (result.ok) {
    stdout(`[policy] ✅ 策略面一致（机制 ${result.summary.mechanisms?.total || 0} 行）`);
  } else {
    stderr(`[policy] ❌ ${result.problems.length} 项策略问题`);
    for (const problem of result.problems) stderr(`  [${problem.code}] ${problem.message}`);
  }
  return result.ok ? 0 : 1;
}

export function runPolicyCli(argv, { stdout = console.log, stderr = console.error } = {}) {
  const first = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'check';
  const json = argv.includes('--json');
  const fix = argv.includes('--fix');
  const rootIndex = argv.indexOf('--root');
  const root = path.resolve(rootIndex >= 0 && argv[rootIndex + 1]
    ? argv[rootIndex + 1]
    : process.env.FLOW_KIT_PROJECT_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'));
  if (first !== 'check' && first !== 'review' && first !== 'explain') {
    stderr(POLICY_USAGE);
    return 2;
  }
  if (fix && first !== 'check') {
    stderr(`policy ${first} 不支持 --fix（一次性迁移只属于 check）`);
    stderr(POLICY_USAGE);
    return 2;
  }
  if (fix) {
    const firstResult = checkPolicy(root, { runBudgets: true });
    const changed = applyPolicyFixes(root, firstResult.problems, { json, stdout, stderr });
    const result = changed ? checkPolicy(root, { runBudgets: true }) : firstResult;
    return emitCheckResult(result, { json, stdout, stderr });
  }
  if (first === 'review') {
    const result = reviewMechanisms(root);
    if (json) stdout(JSON.stringify(result, null, 2));
    else {
      stdout(`[policy] 退役闭环复盘（${result.review.asOf}）：待退役 ${result.review.pending.length} / 复评到期 ${result.review.overdue.length}`);
      for (const row of result.review.pending) stdout(`  [待退役] ${row.name}｜${row.gate}`);
      for (const row of result.review.overdue) stdout(`  [复评到期] ${row.name}｜${row.deadline}`);
    }
    return argv.includes('--check') && !result.ok ? 1 : 0;
  }
  const result = checkPolicy(root, { runBudgets: first === 'check' });
  if (first === 'explain') {
    const markdown = `${renderPolicySection(root, result).join('\n')}\n`;
    if (json) stdout(JSON.stringify({ ...result, markdown }, null, 2));
    else stdout(markdown.trimEnd());
    return result.ok ? 0 : 1;
  }
  return emitCheckResult(result, { json, stdout, stderr });
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  process.exitCode = runPolicyCli(process.argv.slice(2));
}
