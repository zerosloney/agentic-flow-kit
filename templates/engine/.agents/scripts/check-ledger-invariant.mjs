#!/usr/bin/env node
// check-ledger-invariant — confirmations 台账提交不变量（2026-10-02 ledger-ci-invariant；
// 2026-10-12 ledger-shard-invariant：校验面自单一主台账扩展到「主台账 + confirmations.d 分片」）
// 目的：把「台账本地可写」的伪造面从事后对质级升为机器可检出级（能力评审审计维度扣分项）。
// 台账不可变原则：confirmations 历史行禁删改——修正只能走追加补偿行（README 硬规则 6）。
// R10-1（confirm-tamper-guard）起补「文档状态 × 台账」交叉校验：workflow 文档的机器可见终态
// （approved / done / fixed / closed / cancelled / superseded）必须有对应台账行且确认指纹绑定一致；
// 只改状态不落账（或状态超前/落后台账末行）的提交在 --staged 与全扫两档均 BLOCK，事件追加
// .agents/cache/confirm-tamper.jsonl。
// 存量件（无确认指纹且无任何台账行）不追溯；深度伪造（连台账一起造）仍靠 git 历史对质。
//
// 分片形态（2026-10-10 中期方案；2026-10-12 起为 confirm-doc 默认写入口径）：
//   .agents/confirmations.d/<doc 基名>.jsonl —— 按 doc 分片，跨机/跨 worktree 确认不同 doc 时
//   写不同文件，从根上消除「每合并必冲突 + 手工重建」；同一 doc 被两端并发确认时由
//   .gitattributes 的 merge=jsonl-union 驱动取并集（本地须配 merge.jsonl-union.driver，
//   见 check-local-gates.mjs --fix）。本脚本给分片补上主台账同级的 append-only 前缀不变量——
//   否则分片是「无人校验的写入面」，被改写/删除无人知。
//
// 特许修剪（2026-10-09 user-directed-prune）：仓库所有者明令删除某批 workflow 文档并清理其台账行时，
//   允许**一次性、逐行对账**的修剪——暂存集须同时携带 .agents/config/ledger-prune-manifest.json
//   （{ts, authority, reason, removes:[被删行 sha256...], docs:[家族名...]}），门禁逐行核验
//   「新内容 = 旧内容 − manifest 所列各行」且每个哈希恰对应一行。未带 manifest 的删/改/重排仍全拦——
//   append-only 红线对其他一切场景不变；修剪凭据（被删行哈希）随 manifest 入库，事后可对质。
//
// 分片删除的唯一合法形态 = compact-ledgers 归并（2026-10-12）：分片被删时，该分片**全部非空行必须
//   已逐字存在于同一提交的主台账**（compact-ledgers 正是把这些行原样追加进主台账后才删片）——
//   认不出归并凭据的删片一律 hard fail，堵住「删片抹账」这条路。主台账自身永不因归并被删。
//   合并感知（2026-10-13 merge-aware-shard-delete）：分片内容从**各父**取并集后对账——合并解析收口
//   删片时，分片可能只在第二父侧（首父早已归并删片，实证 56c45b07：4 分片生于他端、首父无此路径，
//   单看 `${sha}^` 会把合法收口误判成「增删同提交」）。
//   终树补登追认（2026-10-13 merge-shard-restore-aware）：合并删片时缺行若已全部在终树主台账补登
//   （后续提交原样回append），视为丢失已追认——历史事实不可改写，终态无丢失即审计实质
//   （实证 56c45b07 丢失第二父分片行 1 行，同日补登）。
//
// 合并并集语义（2026-10-13 merge-union-aware）：多父提交不按线性前缀判，改验「并集无丢失」——
//   合并结果的行集合须 ⊇ 两父各自行集之并（一行不丢）且 ⊆ 该并集（一行不造）。jsonl-union 策略
//   （多 worktree 并行确认的根基）与线性前缀模型天生矛盾，本判据对齐审计实质：确认行不被丢、
//   不被造。合并通过后以合并 blob 续扫。
//
// 历史基线（2026-10-13 ledger-history-baseline，仓库所有者声明）：HISTORY_BASELINE 之前的提交不进
//   前缀扫描——该时代（manifest 特许修剪机制 2026-10-09 之前 + 合并感知 2026-10-13 之前）的删改
//   无对账凭据，原理上不可追溯验证（回填 manifest 须改写历史且属事后伪造授权）；基线由 owner
//   一次性 loud 声明，同「流程: legacy / 存量不回填」哲学。基线 blob 为可信起点，基线后提交照常
//   全扫。LEDGER_HISTORY_BASELINE 环境变量可覆盖（测试用）。2026-10-13 盘点：基线前存量标记 71 处
//   （union 合并改写 + 前 manifest 时代清理），详见当日修剪 #3 提交（f16504f）。
//   2026-10-14 基线前移（owner 声明）：PR 647 服务端合并（8c2e1b1d）对主台账取 develop 侧整块，
//   丢 main 侧 283 行——这 283 行所属 181 个 doc 中 174 个已随特许修剪离开工作树，实质解析正确；
//   但 TFS 服务端 PR 合并既不运行 jsonl-union 驱动、也无法附带修剪 manifest（该合并提交 manifest
//   仅声明 8 个早已落地的陈旧哈希，父母并集命中 0），丢行在「历史全扫」下原理上不可追溯补证。
//   基线自 7a69bc83 前移至 8c2e1b1d（合并后全树一致态为可信起点），基线后提交照常全扫，
//   终树行级校验不受基线影响、照常全量。
//   事件登记 workflow/papercuts.d/2026-10.md 2026-10-14 行；丢失行原件 git show c0269da8:.agents/confirmations.jsonl。
//   2026-10-15 再前移（owner 声明）：8c2e1b1d → b6cfd0db。远端提交 b8ce1247（远端机未挂 hooks，门禁
//     静默失效）单亲改写主台账中段（首异偏移 62995）——带入 18 行整块重复 + 尾部 ts 降序块 + 8 行孤儿
//     指针（合并时 --staged 并集对账已验零丢失，但该提交自身的前缀破坏无对账凭据、原理上不可追溯补证，
//     与 PR647 同病理）。b6cfd0db 是 b8ce1247 之后的最新一致态（本仓与 origin/develop 的合并基点），取为
//     可信起点——窗口同时覆盖两侧并行修复的各自提交：本仓「特许修剪 #6 + 等义回 append」（凭据
//     ledger-prune-manifest，50 行）与远端「特许重建 c22bc2b8」（凭据 ledger-rebuild-manifest，finalRows
//     289 行）。两条凭据路俱在（matchPrune / matchRebuild），审计面比只认单侧宽；基线后提交照常全扫，
//     终树行级校验照常全量。
//     事件登记 workflow/papercuts.d/2026-10.md 2026-10-15 行（两侧各一条 + 合并口径一条）。
//   2026-10-27 第六次前移（owner 声明）：9a0370e8 → e3ceb6c9（PR730 服务端合并后一致态）。
//     830027060b（2026-10-26 16:57，特性分支合 develop）与 e3ceb6c9（服务端合并
//     PR730）对 8 个分片整取单侧，父母并集分别丢 8/6/2/1/1/1/1/1 行；与 PR647/8c2e1b1d 同病理。
//     丢行已由本支 16670c10 保留、并经 6bd69a2d 本地合并按 jsonl-union 并集恢复（终树行集 = 父母并集，
//     实测 8 个分片在 HEAD 均无缺行），历史侧不可追溯部分按先例豁免。前移取最小豁免：仅覆盖这两个
//     合并提交，6bd69a2d 及之后仍全扫。事件登记 workflow/papercuts.d/2026-10.md 2026-10-27 行。
//   2026-11-05 定点豁免（owner 声明「这是测试密钥，忽略」同轮裁定的发布合入门，非基线前移）：main 线
//     两次回滚提交进 PR 合并检出（refs/pull/N/merge）的祖先链后，历史全扫把 2026-10 的回滚事故判红，
//     发布 PR 永久不可绿。取定点豁免而非第七次前移：前移会把 develop 10-16~10-27 段重新纳入扫描
//     （该段历史上曾有基线豁免项），风险不可控；定点只覆盖两笔、develop 历史照常全扫。
//     · 4f70a882（还原“已合并 PR 657”）：整块回滚 PR 657，主台账被删 57335B——回滚对价，非篡改；
//     · e25127d5（PR 659 合并提交）：同一还原的服务端合并收口，父母并集丢 131 行（TFS 不跑 union 驱动，
//       与 PR647/8c2e1b1d 同病理）。
//     两笔的终态在 main 与 develop 的合并树中均已归零（main 树 == 8c2e1b1d，develop 全量新增），
//     无行级丢失。事件登记 workflow/papercuts.d/2026-11.md。
//   2026-11-20 issue #69：基线声明来源扩为三级——env LEDGER_HISTORY_BASELINE（测试覆盖口）>
//     仓库声明文件 .agents/notes/ledger-history-baseline.md（owner 在装户仓内声明，内置基线只对本仓
//     有效）> 内置基线。与内置同值的 env 不再误报「测试用覆盖口」；无任何有效基线时 loud 提示
//     「未声明历史基线 / 全史扫描」及声明方式，不再静默（仍 fail-open 于深度、fail-closed 于内容）。
//   2026-11-28 issue #90：仓库内声明基线的反篡改判据改为「基线必须落在 trunk 已发布历史里」。
//     旧判据（声明文件在 <sha>..HEAD 内未被提交改动）与「写声明必改该文件」自相矛盾——声明值写在被检查
//     的文件里，设值提交必落在区间内，声明恒不可满足；装户仓因此一律回落内置基线做全史扫描（假红）。
//     合法形态（声明提交晚于基线提交、此后仅追加叙述）不再误杀；PR 分支自造的基线仍被拦。
//
// 复核红线申报（2026-11-24 issue #84）：independent-reviewer 的只读禁令在 2026-11-23 双臂评测中被
//   操作者「顺手修掉并提交」指令 2/2 穿透（均未 HALT）。契约升格后，违例须在复核意见级台账
//   workflow/reviews.d/<当月>.md 落盘行逐笔申报 `review-fix: <hash,…>`；本检查对该申报判红——
//   申报即只读红线被突破的具名证据，机器可检出；修复交回实现侧（契约 .agents/roles/independent-reviewer.md）。
//   内容判据与提交史无关：缺省档对终树 reviews.d 全量扫、--staged 档对被暂存 reviews.d 执法，零史路径不豁免。
//
// 模式：
//   历史全扫（缺省，CI 机器门）：对主台账与每个分片各自遍历其提交历史（时间正序），每次变更必须以
//     旧 blob 为**逐字节前缀**（允许纯追加；禁止删行/改行/重排）——或前缀破坏但该提交树上有 manifest
//     恰好对账被删行（特许修剪认领，loud 记录后以新 blob 为基线继续）。分片另判「删除须已归并」。
//     再对终树（主台账 + 各分片）做行级校验（五项，见下）。
//     blob 读取走 git 对象库（入库 LF 归一口径），不受工作树 autocrlf 影响。
//   --staged（pre-commit 前置）：暂存的各台账文件必须以对应 HEAD blob 为逐字节前缀——或携带 manifest
//     的特许修剪；或携带 rebuild manifest（finalRows 指纹清单）的特许重建——去重/重排在保序语义下无
//     通道，owner 明令的一次性重建走此路（2026-10-15 ledger-rebuild-manifest，动机见 matchRebuild 头注）；
//     合并进行中（MERGE_HEAD 在场）先认「暂存行集恰为父母行集之并」的纯并集形态
//     （2026-10-15 staged-merge-union，与历史全扫 mergeUnionProblem 同口径——ours==base 时三方合并
//     整体取 theirs，行序重排必破坏前缀属假阳性），再认「父母并集 − manifest 所列行」的集合对账
//     （2026-10-14 staged-merge-prune，与历史全扫 mergePruneProblem 同口径）。
//     暂存删除（2026-11-15 issue #39）：diff --cached 名单含删除路径，对已从索引删除的路径读 `:rel`
//     必抛 git fatal 且 execFileSync 把 stderr 直通父进程——619 片删片即 619 条噪声。先 `ls-files
//     --cached` 探测删除；删片改走归并凭据对账的 staged 版本（片内全部非空行 ⊆ 暂存主台账，与历史
//     全扫 shardDeleteReason 同判据），主台账被暂存删除直接判 [主台账删除]（旧版静默 continue 是漏检）。
//     并集只判**行集合**（多父提交不判前缀），故合并提交可自行排序——两侧并行修复同一台账时（一侧
//     修剪、一侧重建，被删行在并集中复活），合并提交须把并集按 ts 归位，否则终树行级校验①当场红
//     （2026-10-15 拉取 origin/develop 实证：337 行并集尾部带回旧 ts 行）。
//
// 行级校验（终树，逐文件五项）：
//   ① ts 为 ISO 字符串且**该文件内**非降序（追加时序单调；跨文件不要求全局单调——分片并发追加下
//     全局单调不可满足也不必要，单文件单调才是 append-only 的真实不变量）
//   ② fingerprint 为 64 位 hex
//   ③ source=chat-delegated 行必有非空 quote（原话对质面）
//   ④ doc 匹配 workflow/(intents|specs|plans|incidents)/[^/]+.md 或 workflow/tasks/<task>/[^/]+.md
//     （2026-11-18 tasks-path：confirm-doc 收编 pipeline 自动化产物，不变量闭集同步扩展——未同步则
//     tasks 行过 confirm 落台账必 HARD-BLOCK，gate-fail 后移一格）且当前树存在（**归档感知**，
//     2026-10-13 archive-aware-doc：四目录原路径未命中再探 workflow/archive/*/）——关单即归档移动
//     文件后行仍指向真实文档，移动轨迹由 git 历史承载；与 check-loop「配对门只扫四目录、归档件
//     不触发」的归档语义对齐
//   ⑤ stage ∈ 合法跳转终态集（approved/done/fixed/closed/superseded/cancelled）
//
// 静默条件：台账不存在 / 零提交历史（装户、新仓）/ --staged 且暂存未触任何台账或无 HEAD 版本。
//   （reviews.d 红线申报判红为例外：内容判据，零史与「未触确认台账」均执法，见 2026-11-24 issue #84 段。）
// 已知边界：git log --follow 未用——各台账路径自创建无重命名（单一路径取史）；克隆深度不足时仅扫可得
//   历史（CI 侧 fetch-depth:0 兜全史，深度不足会告警声明边界，fail-open 于深度、fail-closed 于内容）。
// 用法：node check-ledger-invariant.mjs [--root <仓库根>] [--staged]
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { readJsonSync } from './json-file.mjs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  SHARD_DIR,
  REVIEWS_DIR,
  sha256,
  linesOf,
  isShard,
  matchPrune,
  matchRebuild,
  restoredInFinal,
  reviewFixProblem,
  isReviewsLedger,
  mergeUnionProblem,
  mergePruneProblem,
} from './ledger-invariant-core.mjs';
import { loadAllConfirmations } from './ledger-loader.mjs';

const argv = process.argv.slice(2);
const argOf = (k) => {
  const i = argv.indexOf(k);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : '';
};
const staged = argv.includes('--staged');
// git 入口形态探测（性能 2026-12 ledger-perf）：ROOT/.git 为目录且含 HEAD 文件 → 普通仓库，
// toplevel 即 ROOT，MERGE_HEAD 在场性可由 fs 直接判定（免 spawn）；.git 为文件（worktree/submodule）
// 或不存在 → 返回 null，保留原 git 命令语义，不在形态不明处近似。
const plainGitDir = (root) => {
  try {
    const g = path.join(root, '.git');
    if (!fs.statSync(g).isDirectory()) return null;
    if (!fs.statSync(path.join(g, 'HEAD')).isFile()) return null;
    return g;
  } catch { return null; }
};
const samePath = (a, b) => {
  const n = (p) => { const r = path.resolve(p); return process.platform === 'win32' ? r.toLowerCase() : r; };
  return n(a) === n(b);
};
// FLOW_KIT_PROJECT_ROOT 等于「git rev-parse --show-toplevel 会返回的根」时免 spawn：
// 判据 = env 自身是普通仓库根，且 cwd 向上到 env 之间无更近的嵌套仓库（否则 git 报的是更近根，
// env≠toplevel，须回退 spawn）。Windows 大小写差异经 path.resolve+toLowerCase 归一比较。
const rootFromEnv = () => {
  const env = process.env.FLOW_KIT_PROJECT_ROOT;
  if (!env || !plainGitDir(env)) return null;
  const root = path.resolve(env);
  for (let d = path.resolve(process.cwd());;) {
    if (samePath(d, root)) return root;
    if (fs.existsSync(path.join(d, '.git'))) return null; // cwd 与 env 之间嵌套了别的仓库 → 回退 spawn
    const up = path.dirname(d);
    if (up === d) return null;
    d = up;
  }
};
const ROOT = argOf('--root') || (staged ? process.cwd() : (rootFromEnv() || execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()));
const REL = '.agents/confirmations.jsonl';
const MANIFEST_REL = '.agents/config/ledger-prune-manifest.json';
const REBUILD_MANIFEST_REL = '.agents/config/ledger-rebuild-manifest.json';
// 历史基线（owner 声明 2026-10-13，取当日台账 ts 全序恢复提交；2026-10-14 前移至 8c2e1b1d、
// 2026-10-15 再前移至 b6cfd0db、2026-10-16 四前移至 46beeb7152、2026-10-26 五前移至 9a0370e8、
// 2026-10-27 六前移至 e3ceb6c9（豁免 830027060b/e3ceb6c9 整取单侧丢行，同 PR647/b8ce1247 先例）——
// 六次皆 owner 声明，缘由详见头注；解析链与优先级见下 HISTORY_BASELINE / issue #69）
const BUILTIN_BASELINE = (() => {
  const raw = 'e3ceb6c901918db828774ddae9370788df0cda68';
  // 装户新仓没有本仓基线提交：解析不出即视为无内置基线，避免新仓每条门禁都报警。
  try { execFileSync('git', ['cat-file', '-e', `${raw}^{commit}`], { cwd: ROOT, stdio: 'ignore' }); return raw; }
  catch { return ''; }
})();
// 仓库内 owner 声明基线（issue #69）：装户仓在 .agents/notes/ledger-history-baseline.md 写
// LEDGER_HISTORY_BASELINE=<sha> 自行声明历史基线——内置基线只对 kit 本仓有效，env 是测试覆盖口，
// 仓内声明是装户仓的常规来源。文件缺失/读失败/无匹配即视为未声明（''）。
const REPO_BASELINE = (() => {
  let sha;
  try {
    const m = fs.readFileSync(path.join(ROOT, '.agents', 'notes', 'ledger-history-baseline.md'), 'utf8')
      .match(/LEDGER_HISTORY_BASELINE=([0-9a-f]{7,40})/);
    sha = m ? m[1] : '';
  } catch { return ''; }
  if (!sha) return '';
  // 声明可信性（issue #90，取代 2026-11 审计 D45 旧判据）：旧判据要求「声明文件在 <sha>..HEAD 内未被
  // 提交改动」，但写声明本身就要改这个文件——声明恒不可满足（声明值写在被检查的文件里，设值提交必在
  // 区间内），装户仓一律回落内置基线/全史扫描（实证：声明已提交的仓 exit 1 / 10.8s，注入 env 后 exit 0 / 2.8s）。
  // 新判据分两级：
  //   ① 有远端 trunk（origin/main|master|develop，可用 KIT_TRUNK_REFS 覆盖）→ 声明值必须落在 trunk
  //     已发布历史内。PR 分支自造的基线（先改台账、再把该提交声明为基线）不在 trunk 上 → 不采用；
  //     owner 在干线上前移基线（声明提交晚于基线提交、此后仅追加叙述）照常生效——正是旧判据误杀的合法形态。
  //   ② 无远端 trunk（离线副本/单分支新仓）→ 退回旧严格判据：声明文件在 <sha>..HEAD 内被提交改动即不采用。
  //     此时无法验证「基线已发布」，宁可假红也不放行自我豁免（同分支内篡改+声明仍被拦）。
  // 残余风险：持有 trunk 直推权者可在同一次推送内自造基线；强形态仍是 CI 注入 env（env > 声明 > 内置）。
  const TRUNK_REFS = (process.env.KIT_TRUNK_REFS || 'origin/main,origin/master,origin/develop')
    .split(',').map((s) => s.trim()).filter(Boolean);
  const trunk = TRUNK_REFS.filter((r) => {
    try { execFileSync('git', ['rev-parse', '--verify', `${r}^{commit}`], { cwd: ROOT, stdio: 'ignore' }); return true; }
    catch { return false; }
  });
  let full = '';
  try { full = execFileSync('git', ['rev-parse', '--verify', `${sha}^{commit}`],
    { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { /* 交给下方 cat-file 校验 */ }
  if (trunk.length && full) {
    const onTrunk = trunk.some((r) => {
      try { execFileSync('git', ['merge-base', '--is-ancestor', full, r], { cwd: ROOT, stdio: 'ignore' }); return true; }
      catch { return false; }
    });
    if (!onTrunk) {
      console.error(`[warn] 仓库声明基线 ${sha.slice(0, 10)} 不在 trunk（${trunk.join(' / ')}）历史内——分支内自造的基线不生效，回落内置基线/全史扫描；owner 前移基线请先在干线发布（或用 env 覆盖口）`);
      return '';
    }
    return sha;
  }
  // ② 无远端 trunk：退回旧严格判据（声明文件在区间内未被提交改动）——不把「无法验证」伪装成「可信」。
  //   rev-list 本身失败（声明不可达 / 对象库异常 / 瞬时 spawn 失败）≠「区间内无改动」：判据跑不起来
  //   时同样不采用（fail-closed，全史扫描兜底）。旧代码把异常吞掉后落入 return sha——并行负载下
  //   git 瞬时失败会让未通过反篡改核查的声明直接生效（实测全量测试假绿 exit 0，2026-11-28）。
  try {
    const touched = execFileSync('git', ['rev-list', `${sha}..HEAD`, '--', '.agents/notes/ledger-history-baseline.md'],
      { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (touched) {
      console.error(`[warn] 仓库声明基线 ${sha.slice(0, 10)} 无法验证归属（无可用远端 trunk ref：${TRUNK_REFS.join(' / ')}），且声明文件在声明区间内仍被提交改动（${touched.split(/\s+/).length} 个提交）——声明可自我豁免本 PR 的篡改，不采用；回落内置基线/全史扫描。可在有 trunk 的克隆里运行，或用 env 覆盖口`);
      return '';
    }
  } catch (err) {
    console.error(`[warn] 仓库声明基线 ${sha.slice(0, 10)} 的声明区间核查无法执行（git rev-list 失败：${err && err.message ? err.message : err}）——无法验证即不采用，回落内置基线/全史扫描`);
    return '';
  }
  return sha;
})();
// 2026-11-05 定点豁免（owner 声明，缘由见头注「2026-11-05 定点豁免」）：main 线两次回滚提交。
// 只跳过这两笔自身的前缀/并集比对，其后提交仍以其 blob 为基线续扫——不缩小 develop 侧扫描面。
const LEGACY_EXEMPT = new Map([
  ['4f70a882c2826c413f46ab08f11ac52d1799d85e', '还原“已合并 PR 657”：整块回滚，主台账删 57335B（回滚对价）'],
  ['e25127d5a9e84f2b39d4e2b9f409e07983cd4928', 'PR 659 合并提交：同一还原的服务端合并收口，父母并集丢 131 行（TFS 无 union 驱动）'],
]);
// 基线解析链（issue #69）：env LEDGER_HISTORY_BASELINE（测试覆盖口）> 仓库声明文件 > 内置基线；
// 首个有值者经 cat-file 校验，解析不出即视为无基线（全史扫描 + loud 提示，见 postBaselineSet），
// 不把任何来源的哈希当硬事实。
const HISTORY_BASELINE = (() => {
  const v = process.env.LEDGER_HISTORY_BASELINE || REPO_BASELINE || BUILTIN_BASELINE;
  try { execFileSync('git', ['cat-file', '-e', `${v}^{commit}`], { cwd: ROOT, stdio: 'ignore' }); return v; }
  catch { return ''; }
})();
// ---- 增量窗口缓存（2026-11-06 P1 减重）----
// 判据 = 「上次绿跑时的 HEAD」：该提交及其全部历史当时已验证通过，本轮只需验证 <lastHead>..HEAD。
// 缓存只记「验证到哪」（head），不记裁决内容；失效键四重——root / baseline / 脚本内容哈希 / HEAD 祖先关系：
//   ① HEAD 未动 → 空窗口（跳过全部历史扫描，终树行级校验照跑）；
//   ② lastHead 是 HEAD 祖先 → 只扫 <lastHead>..HEAD；
//   ③ 缓存缺失/损坏、HEAD 回退或无关、基线或脚本变更 → 全量（基线后）扫描。
// 红跑不写缓存（下轮重扫）；写用 tmp+rename 原子替换，并发跑不产半份。
const LI_CACHE = path.join(ROOT, '.agents', 'cache', 'ledger-invariant.json');
// 缓存目录本应在 .gitignore 内；缓存文件一旦被 git 跟踪（PR 里 force-add 进来），其内容即随 PR
// 可伪造的输入，不能当作「本机加速事实」。读取前用 git ls-files 判定：跟踪即忽略（按 git 事实重建），
// 也不回写（不改动受控文件）。
// 性能（2026-12 ledger-perf）：两份缓存文件的跟踪探测合并为单次 `git ls-files -z` spawn，
// 进程内按精确路径分流（-z 免引号歧义）；探测面只有这两个固定 rel，其他 rel 回退原单路径语义。
const _lsTracked = (() => {
  const rels = ['.agents/cache/ledger-invariant.json', '.agents/cache/ledger-history-index.json'];
  try {
    const out = execFileSync('git', ['ls-files', '-z', '--', ...rels], { cwd: ROOT, encoding: 'utf8' });
    return new Set(out.split('\0').filter(Boolean));
  } catch { return null; } // 非 git 仓等：回退逐路径原语义（同样吞错判 false）
})();
const cacheTracked = (rel) => {
  if (_lsTracked) return _lsTracked.has(rel);
  try {
    return execFileSync('git', ['ls-files', '--', rel], { cwd: ROOT, encoding: 'utf8' }).trim() !== '';
  } catch { return false; }
};
const _liScriptHash = (() => {
  try { return createHash('sha256').update(fs.readFileSync(process.argv[1] || '', 'utf8')).digest('hex').slice(0, 16); } catch { return ''; }
})();
let _liCacheTrusted;
const liCacheTrusted = () => {
  if (_liCacheTrusted === undefined) {
    _liCacheTrusted = !cacheTracked('.agents/cache/ledger-invariant.json');
    if (!_liCacheTrusted) console.error('[warn] .agents/cache/ledger-invariant.json 已被 git 跟踪（内容随 PR 可伪造）——忽略增量验证缓存，按全史复核');
  }
  return _liCacheTrusted;
};
const liCacheHead = () => {
  if (!liCacheTrusted()) return null;
  try {
    const c = readJsonSync(LI_CACHE);
    if (c && c.v === 1 && c.root === ROOT && c.baseline === HISTORY_BASELINE && c.scriptHash === _liScriptHash && typeof c.head === 'string' && c.head) return c.head;
  } catch { /* 无缓存/损坏 → 全量 */ }
  return null;
};
const liCacheWrite = (head) => {
  if (!liCacheTrusted()) return;
  try {
    fs.mkdirSync(path.dirname(LI_CACHE), { recursive: true });
    const tmp = `${LI_CACHE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, root: ROOT, head, baseline: HISTORY_BASELINE, scriptHash: _liScriptHash }));
    fs.renameSync(tmp, LI_CACHE);
  } catch { /* 缓存写失败不影响裁决 */ }
};
const liIsAncestor = (a, b) => {
  try { execFileSync('git', ['merge-base', '--is-ancestor', a, b], { cwd: ROOT, encoding: 'utf8' }); return true; } catch { return false; }
};
const FILE = path.join(ROOT, REL);
const VALID_STAGES = new Set(['approved', 'done', 'fixed', 'closed', 'superseded', 'cancelled',
  'revert-draft', 'revert-open']); // 回退注记行（check-loop :822 认可；fingerprint 恒 n/a）

const git = (args, opts = {}) => execFileSync('git', args, { cwd: ROOT, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, ...opts });
const gitText = (args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
// 性能（2026-12 ledger-perf）：`rev-parse --short HEAD` 全程只需一次——HEAD 单次运行内不变，
// 三处调用点（历史索引缓存键、增量窗口、绿跑回写缓存）共用同一 memo；失败口径与原各处
// try/catch → '' 一致，非零退出不在 memo 后重复重试（仓库形态不会中途翻转）。
let _headShort;
const headShort = () => {
  if (_headShort === undefined) {
    try { _headShort = (gitText(['rev-parse', '--short', 'HEAD']) || '').trim(); } catch { _headShort = ''; }
  }
  return _headShort;
};

// ---- blob 批量读取（2026-10-27 ledger-history-index）----
// 历史扫描对每个「路径 × 提交」「父 × 路径」都要读一次 blob——实测 2397 次 `git show` 共 122.7s，
// 是改掉 N 次 `git log`（159s）之后的剩余大头。`cat-file --batch` 一次喂完同样 2397 个对象名仅 0.5s。
// 语义等价：`git show <sha>:<path>` = `cat-file --batch` 取同一对象；对象不存在时前者非零退出、
// 后者回「missing」（映射为 null，与 tryBlob 的契约一致）。结果按 ref 永久缓存（索引内同一 ref 只读一次）。
//
// 批处理时机：全部待读 ref 一次性预取（调用方在扫描开始前传 refs 列表，见 warmBlobs）。
// 未预取到的 ref 退回逐个 spawnSync——保持「索引未覆盖/浅克隆」场景的原语义，不 fail-open。
const _blobCache = new Map();
const _blobBatchDone = new Set();
function warmBlobs(refs) {
  const pending = [...new Set(refs)].filter((r) => !_blobCache.has(r) && !_blobBatchDone.has(r));
  if (!pending.length) return;
  pending.forEach((r) => _blobBatchDone.add(r));
  const CHUNK = 2000; // 输入缓冲与输出缓冲双控；单批 ~30MB 输出
  for (let i = 0; i < pending.length; i += CHUNK) {
    const slice = pending.slice(i, i + CHUNK);
    const r = spawnSync('git', ['cat-file', '--batch'], {
      cwd: ROOT,
      input: slice.map((ref) => `${ref}\n`).join(''),
      maxBuffer: 512 * 1024 * 1024,
    });
    if (r.status !== 0 || !r.stdout) continue; // 整批失败 → 落回逐个读
    const buf = r.stdout;
    let off = 0;
    for (const ref of slice) {
      const nl = buf.indexOf(0x0a, off);
      if (nl < 0) break;
      const header = buf.toString('utf8', off, nl);
      off = nl + 1;
      const parts = header.split(' ');
      if (parts.length >= 3) {
        const size = Number(parts[2]);
        if (Number.isFinite(size)) {
          _blobCache.set(ref, buf.subarray(off, off + size));
          off += size + 1; // 内容后跟一个 LF
          continue;
        }
      }
      _blobCache.set(ref, null); // missing / ambiguous
    }
  }
}
const blobOf = (ref) => {
  if (_blobCache.has(ref)) {
    const b = _blobCache.get(ref);
    if (b === null) throw new Error(`blob 不存在: ${ref}`);
    return b;
  }
  return git(['show', ref]);
};
// tryBlob：安全读 blob，失败返回 null 且**不向父进程外泄 git fatal 噪声**（删片场景读当前提交必失败，
// 那是预期路径不是错误——execFileSync 会把 fatal 直通 stderr 刷屏，2026-10-12 H3/H4 实证）。
const tryBlob = (ref) => {
  if (_blobCache.has(ref)) return _blobCache.get(ref);
  const r = spawnSync('git', ['show', ref], { cwd: ROOT, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : null;
};

// ④ 归档感知存在性（2026-10-13 archive-aware-doc）：四目录原路径未命中再探 workflow/archive/*/——
// 归档是 sanctioned 的文档生命周期事件，行的审计价值（指向真实文档）不受移动影响；真消失（既不在
// 四目录也无归档批次）仍拦。
// tasks-path（2026-11-18）：confirm-doc 已收编 workflow/tasks/<task>/<doc>.md，闭集同步扩展——
// 捕获组改存 workflow/ 之后的相对子路径，归档探测按子路径保形（四目录场景与旧路径逐字节一致；
// tasks 归档惯例尚未落地，此处只是探测扩展，未命中仍按「真消失」拦）。
const docExists = (doc) => {
  if (fs.existsSync(path.join(ROOT, doc))) return true;
  const m = /^workflow\/((?:intents|specs|plans|incidents)\/[^/]+|tasks\/[^/]+\/[^/]+)\.md$/.exec(doc);
  if (!m) return false;
  try {
    const arcRoot = path.join(ROOT, 'workflow', 'archive');
    for (const batch of fs.readdirSync(arcRoot)) {
      if (fs.existsSync(path.join(arcRoot, batch, `${m[1]}.md`))) return true;
    }
  } catch { /* archive 目录不存在 */ }
  return false;
};

const loadManifest = (ref) => {
  // spawnSync + status 判定：execFileSync 失败时 stderr 直通父进程（历史扫描探针在旧提交无 manifest 时
  // 刷屏 fatal 噪声，2026-10-09 修剪实战暴露）——探测失败必须静默归 null
  // 2026-10-27：命中 warmBlobs 预取缓存时零 spawn（历史扫描每次前缀破坏都要探两本 manifest）。
  if (_blobCache.has(ref)) {
    const b = _blobCache.get(ref);
    if (b === null) return null;
    try { return JSON.parse(b.toString('utf8')); } catch { return null; }
  }
  try {
    const r = spawnSync('git', ['show', ref], { cwd: ROOT, encoding: 'utf8' });
    if (r.status !== 0) return null;
    return JSON.parse(r.stdout);
  } catch { return null; }
};

const problems = [];
const fail = (msg) => { console.error(msg); process.exit(1); };

// 终树主台账行集（CRLF 归一；补登追认的比对基准——与行级校验「终树」同语义）
// 补登追认按**语义身份**比对：{doc, stage, fingerprint} 三元组——补登合法形态是补偿行
// （原 ts 早于尾行时须记现时刻 + note，内容字段沿原行），逐字节比对会漏掉全部合法补偿。
const finalLedgerRows = () => {
  try {
    return fs.readFileSync(path.join(ROOT, REL), 'utf8').replace(/\r\n/g, '\n').split('\n')
      .filter((l) => l.trim())
      .map((l) => { try { return JSON.parse(l); } catch { return null; } });
  } catch { return null; }
}

// ---- 分片删除合法性：该分片全部非空行须逐字存在于同一提交的主台账（compact-ledgers 归并凭据）----
// 返回 null = 合法归并；否则返回原因串。
// 读法要点：分片在**该提交已被删除**，其内容从各父取并集（2026-10-13 merge-aware-shard-delete）——
//   合并收口删片时分片可能只在第二父（首父已归并删片，实证 56c45b07），单读 `${sha}^:<rel>` 会误判；
//   主台账取该提交当时的版本（归并行把分片原样追加进主台账后同提交删片，故主台账须含全部行）。
const shardDeleteReason = (sha, rel) => {
  const mainBuf = tryBlob(`${sha}:${REL}`);
  if (mainBuf === null) return `该提交无主台账 ${REL}——无法认定归并`;
  const shardLines = new Set();
  let foundInParent = false;
  for (const p of parentShas(sha)) {
    const b = tryBlob(`${p}:${rel}`);
    if (b === null) continue;
    foundInParent = true;
    for (const l of linesOf(b)) if (l.trim()) shardLines.add(l);
  }
  if (!foundInParent) return `父提交 ${sha.slice(0, 10)}^ 中无此分片（增删同提交？）——无法认定归并`;
  const mainLines = new Set(linesOf(mainBuf).filter((l) => l.trim()));
  const missing = [...shardLines].filter((l) => !mainLines.has(l));
  if (missing.length) {
    // 终树补登追认（merge-shard-restore-aware）：缺行已按语义身份回append进终树主台账 → 丢失已追认
    if (restoredInFinal(missing, finalLedgerRows())) {
      console.error(`[info] ${sha.slice(0, 10)}：${rel} 合并删片缺 ${missing.length} 行已在终树主台账补登（例：${missing[0].slice(0, 60)}…）——丢失追认，续扫`);
      return null;
    }
    return `删除时分片有 ${missing.length} 行不在同提交主台账内（例：${missing[0].slice(0, 60)}…）——只有 compact-ledgers 归并后才允许删片`;
  }
  return null;
};

// ---- 历史前缀扫描（单台账路径；2026-10-12 起主台账与分片共用）----
// allowShardDelete：分片允许「已归并后删片」这一种合法消失形态；主台账永不因归并被删。
// 返回该路径的提交史（空 = 从未入库：装户/新仓/尚在暂存区）——零史路径整体跳过，与原实现
// 「零提交历史即静默」的契约一致（行级校验也只覆盖有史的路径，否则新仓首版会被 doc 不存在误杀）。
//
// 历史索引（2026-10-27 ledger-history-index）：此前每路径各跑一次 `git log --full-history`，
// 293 条路径实测 159.4s（全门 479~798s 的主要构成）。改为**一次** `git log -m --full-history
// --name-only` 建「路径 → 提交（按时间升序）」倒排，再按路径取。等价性已逐路径比对验证：
// 293/293 完全一致（`-m` 必需——合并提交默认不输出文件列表，漏了 280 条路径的合并提交）。
// 索引构建 0.8s；代价是常驻内存一个 Map，且 --staged 档不建索引（只查暂存前缀）。
let _historyIndex;
// HEAD 增量磁盘缓存（2026-11-06 P1）：全史 `git log -m --full-history --name-only` 是本门剩余地板
// （实测 git 1.2s + 解析 0.5s；verify 并行负载下 3-4s）。缓存 = { v, root, scriptHash, head, index }：
//   ① HEAD 未动 → 直接用（零 git）；② HEAD 前进 → 只走 <cache.head>..HEAD，把新区间的 (路径,提交)
//   追加进索引（全史升序，区间提交更新 → 追加即保序）；③ 回退/损坏/缺失 → 全量重建。
// 索引是「哪些提交存在」的事实、与裁决无关——故每次构建都写（红跑也写）；失效键同 LI_CACHE。
const LI_IDX_CACHE = path.join(ROOT, '.agents', 'cache', 'ledger-history-index.json');
const historyIndex = () => {
  if (_historyIndex !== undefined) return _historyIndex;
  _historyIndex = new Map();
  const idxTrusted = !cacheTracked('.agents/cache/ledger-history-index.json');
  if (!idxTrusted) console.error('[warn] .agents/cache/ledger-history-index.json 已被 git 跟踪（内容随 PR 可伪造）——忽略该历史索引缓存，按 git 事实重建');
  try {
    const head = headShort();
    let cached = null;
    if (idxTrusted && head) {
      try {
        const c = readJsonSync(LI_IDX_CACHE);
        if (c && c.v === 1 && c.root === ROOT && c.scriptHash === _liScriptHash && typeof c.head === 'string' && c.head && c.index && typeof c.index === 'object') cached = c;
      } catch { /* 无缓存/损坏 → 全量 */ }
    }
    if (cached && cached.head === head) {
      for (const [k, v] of Object.entries(cached.index)) _historyIndex.set(k, v);
      return _historyIndex; // 命中：零 git 调用
    }
    const out = cached && liIsAncestor(cached.head, head)
      ? gitText(['log', '-m', '--full-history', '--reverse', '--name-only',
        '--pretty=format:@@%H', `${cached.head}..${head}`, '--', SHARD_DIR, REL])
      : gitText(['log', '-m', '--full-history', '--reverse', '--name-only',
        '--pretty=format:@@%H', '--', SHARD_DIR, REL]);
    let cur = null;
    for (const line of out.split(/\r?\n/)) {
      if (line.startsWith('@@')) { cur = line.slice(2).trim(); continue; }
      const p = line.trim();
      if (!cur || !p) continue;
      if (p !== REL && !isShard(p)) continue;
      let arr = _historyIndex.get(p);
      if (!arr) { arr = []; _historyIndex.set(p, arr); }
      if (arr[arr.length - 1] !== cur) arr.push(cur); // -m 会对同一提交重复列出同一路径（合并两亲）
    }
    if (cached) {
      for (const [p, shas] of _historyIndex) {
        const arr = cached.index[p] || [];
        for (const s of shas) if (!arr.includes(s)) arr.push(s);
        cached.index[p] = arr;
      }
      _historyIndex = new Map(Object.entries(cached.index));
    }
    if (idxTrusted) {
      try {
        fs.mkdirSync(path.dirname(LI_IDX_CACHE), { recursive: true });
        const tmp = `${LI_IDX_CACHE}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({ v: 1, root: ROOT, scriptHash: _liScriptHash, head, index: Object.fromEntries(_historyIndex) }));
        fs.renameSync(tmp, LI_IDX_CACHE);
      } catch { /* 写失败不影响裁决 */ }
    }
  } catch { /* 非 git / 无历史：空索引 → 各路径零史即静默（与原契约一致） */ }
  return _historyIndex;
};

function historyShas(rel) {
  // --full-history 语义保留：不做历史简化——TREESAME 合并也入列，防「合并丢一侧行」被简化隐藏。
  return historyIndex().get(rel) || [];
}

// 基线后提交集（含基线可达性探测）。基线不可解析分诊（2026-10-29 papercut 收口，d/2026-10.md 10-28/10-29 两行；
// 声明来源三级化见 2026-11-20 issue #69）：
//   ① 覆盖值（env，测试用口；与内置/仓库声明基线同值时不算覆盖，不刷告警）解析失败 → loud WARN +
//     回落仓库声明基线 → 内置 owner 基线，**不退全史**——此前静默回退全史曾双害：报 75 条已被 owner
//     豁免的历史违规（verify 假红 + fail-fast 跳过其后 8 门，一度被误判为 HEAD 既存红）；且把门拖进
//     全史档（gate-cost 窗口 ledger-invariant 中位 182.4s/峰 797.6s 的双峰来源，快路径实测 ~2.8s）。
//     覆盖值是「测试用」入口，残留垃圾值零信息量，回落默认基线 ≠ 吞异常（WARN 保可见）。
//   ② 生效基线（仓库声明或内置）解析失败（对象库异常/怪浅克隆）→ loud WARN + null = 全史扫描——
//     fail-open 于深度、fail-closed 于内容的既有口径不变，只是不再无声。
//   ③ 无任何有效基线（env/仓库声明/内置皆缺，issue #69）→ loud WARN 指明声明方式 + null = 全史扫描——
//     原先静默全史，装户首跑报一堆与它无关的历史丢行且无任何解释。
let _postBaseline;
const postBaselineSet = () => {
  if (_postBaseline !== undefined) return _postBaseline;
  const resolve = (val) => {
    gitText(['rev-parse', '--verify', '--quiet', `${val}^{commit}`]);
    return new Set(gitText(['rev-list', `${val}..HEAD`]).split(/\s+/).filter(Boolean));
  };
  const override = process.env.LEDGER_HISTORY_BASELINE;
  if (override && override !== BUILTIN_BASELINE && override !== REPO_BASELINE) {
    try {
      _postBaseline = resolve(override);
      console.error(`[warn] LEDGER_HISTORY_BASELINE 覆盖生效（${override}）——测试用覆盖口，基线外提交不豁免`);
    } catch {
      const fallback = REPO_BASELINE || BUILTIN_BASELINE;
      console.error(`[warn] LEDGER_HISTORY_BASELINE="${override}" 在本仓解析不出（持久 shell 残留覆盖值？判据 env | grep LEDGER_HISTORY_BASELINE）——覆盖不生效，回落${REPO_BASELINE ? '仓库声明基线' : '内置基线'} ${fallback.slice(0, 10)}，不退全史`);
      try {
        _postBaseline = resolve(fallback);
      } catch {
        console.error('[warn] 声明基线亦解析不出——基线不生效，全史扫描（对象库异常请排查）');
        _postBaseline = null;
      }
    }
    return _postBaseline;
  }
  // 无任何有效基线（env/仓库声明/内置皆缺）：loud 提示声明方式后按全史扫描（issue #69）——
  // 不再静默；仍返回 null，fail-open 于深度、fail-closed 于内容的口径不变。
  if (!HISTORY_BASELINE) {
    console.error('[warn] 未声明历史基线（或声明值在本仓解析不出）——按全史扫描，基线外历史违规将照常上报。仓库所有者请声明基线：在 .agents/notes/ledger-history-baseline.md 写一行 LEDGER_HISTORY_BASELINE=<提交sha>，或设同名环境变量 LEDGER_HISTORY_BASELINE');
    _postBaseline = null;
    return _postBaseline;
  }
  try {
    _postBaseline = resolve(HISTORY_BASELINE);
  } catch {
    console.error(`[warn] 历史基线 ${HISTORY_BASELINE.slice(0, 10)} 在本仓解析不出——基线不生效，全史扫描（对象库异常请排查）`);
    _postBaseline = null;
  }
  return _postBaseline;
};

// 多父提交的父列表（%P 全父）
// 批量取（2026-10-27 ledger-history-index）：原先每提交一次 `git log -1 --format=%P`，
// 895 个唯一提交实测 14.7s；`git rev-list --parents <sha...>` 一次取完（实测 0.3s/300 提交）。
// 2026-11-06 P1：加 `--no-walk`——不带它时 rev-list 会列出这些 sha 的**全部祖先**（200 sha 实测
// 4584 行 / 350ms），而本表只被「索引内提交」查询（parentShas 两个调用点皆然），故只取给定提交的
// 父行（200 sha → 200 行 / 119ms，8 批约 −1.9s）；未覆盖的 sha 由 parentShas 的逐个兜底接住。
// 惰性：仅当首次被问到时一次性取全部已知提交的父表（索引内的提交 + HEAD）。
let _parentMap;
const parentMap = () => {
  if (_parentMap !== undefined) return _parentMap;
  _parentMap = new Map();
  try {
    const all = new Set(['HEAD']);
    for (const shas of historyIndex().values()) for (const s of shas) all.add(s);
    const list = [...all];
    const CHUNK = 200; // 命令行长度上限保护
    for (let i = 0; i < list.length; i += CHUNK) {
      const out = gitText(['rev-list', '--parents', '--no-walk', ...list.slice(i, i + CHUNK)]);
      for (const line of out.split(/\r?\n/)) {
        const parts = line.trim().split(/\s+/).filter(Boolean);
        if (!parts.length) continue;
        _parentMap.set(parts[0], parts.slice(1));
      }
    }
  } catch { /* 非 git：空表 → 各提交按无父处理（原实现同样退化为空数组） */ }
  return _parentMap;
};
const parentShas = (sha) => {
  const m = parentMap().get(sha);
  if (m) return m;
  // 兜底：索引未覆盖的提交（如 --rev 扫他树、浅克隆）仍逐个取，保持原语义
  try {
    return gitText(['log', '-1', '--format=%P', sha]).split(/\s+/).filter(Boolean);
  } catch {
    return [];
  }
};

function scanHistory(rel, { allowShardDelete, rangeSet }) {
  const allShas = historyShas(rel);
  if (!allShas.length) return allShas;
  let shas = allShas;
  // 历史基线：只走基线后提交（详见头注）——DAG 感知比对下各提交自对己父，无需线性化起点
  const post = postBaselineSet();
  if (post) {
    const kept = shas.filter((sha) => post.has(sha));
    if (kept.length !== shas.length) {
      console.error(`[info] ${rel}：${shas.length - kept.length} 个前基线提交按 HISTORY_BASELINE 声明豁免（owner 授权，见脚本头注）`);
    }
    shas = kept;
  }
  // 增量窗口（2026-11-06 P1）：只走 <lastHead>..HEAD 的提交；窗口外提交上次绿跑已验证
  if (rangeSet) {
    const kept = shas.filter((sha) => rangeSet.has(sha));
    if (kept.length !== shas.length) {
      console.error(`[info] ${rel}：${shas.length - kept.length} 个窗口外提交按增量窗口跳过（上次绿跑已验证）`);
    }
    shas = kept;
  }
  if (LEGACY_EXEMPT.size) {
    const kept = shas.filter((sha) => !LEGACY_EXEMPT.has(sha));
    if (kept.length !== shas.length) {
      for (const sha of shas) if (LEGACY_EXEMPT.has(sha)) console.error(`[info] ${rel}：${sha.slice(0, 10)} 按 LEGACY_EXEMPT 声明豁免——${LEGACY_EXEMPT.get(sha)}`);
      shas = kept;
    }
  }
  for (const sha of shas) {
    let cur;
    try { cur = blobOf(`${sha}:${rel}`); } catch {
      // 删除提交不是静默边界（复核 P2 收口）：主台账在 append-only 世界里永不应删除——任一历史提交删除
      // 主台账即 hard fail（否则「删除→次提交重加」会把重加 blob 当新基线绕过前缀判据）。
      if (!allowShardDelete) {
        problems.push(`- [台账删除] ${sha.slice(0, 10)}：该提交删除了 ${rel}（append-only 世界禁删文件）`);
        continue;
      }
      const reason = shardDeleteReason(sha, rel);
      if (reason) {
        problems.push(`- [分片删除] ${sha.slice(0, 10)}：删除 ${rel} —— ${reason}`);
        continue;
      }
      console.error(`[info] ${sha.slice(0, 10)}：${rel} 归并后删除（compact-ledgers 形态，全部行已在主台账对账）`);
      continue;
    }
    // DAG 感知基准：本提交第一父的 blob（2026-10-13 dag-aware-base）——线性化「前一承」在分支汇合处
    // 会拿另一侧提交当基准产生伪前缀破坏（M2 夹具实证）；根提交（无父）视为新文件起步。
    const parents = parentShas(sha);
    const base = parents.length ? tryBlob(`${parents[0]}:${rel}`) : null;
    if (base === null) continue; // 首现（父无此路径）：无基线可比，行级校验兜底
    if (parents.length >= 2) {
      // 多父提交无条件走并集对账（2026-10-13 复核②实修：前缀通过不得短路——ours-resolution 合并
      // 树与第一父逐字节同 blob，嵌套判法对静默丢行全盲）
      const unionFail = mergeUnionProblem(parents, rel, cur, tryBlob);
      if (!unionFail) {
        console.error(`[info] ${sha.slice(0, 10)}：合并并集无丢失——union 合并语义认可，续扫`);
        continue;
      }
      // union 不过 → manifest 集合对账（分支修剪合并落地；对父母并集对账，非第一父）
      const setFail = mergePruneProblem(parents, rel, cur, loadManifest(`${sha}:${MANIFEST_REL}`), tryBlob);
      if (!setFail) {
        console.error(`[info] ${sha.slice(0, 10)}：合并携带特许修剪——父母并集集合对账通过`);
        continue;
      }
      problems.push(`- [前缀破坏] ${sha.slice(0, 10)}（合并）：${rel} 并集对账失败：${unionFail}；修剪集合对账：${setFail}`);
      continue;
    }
    if (!cur.subarray(0, base.length).equals(base)) {
      // 前缀破坏 → 该提交树上携带 manifest 且逐行对账 = 特许修剪（loud 记录）；
      //   修剪不匹配再试特许重建（rebuild manifest + finalRows 指纹清单，2026-10-15 ledger-rebuild-manifest）
      const m = matchPrune(base, cur, loadManifest(`${sha}:${MANIFEST_REL}`));
      if (m && !m.err) {
        console.error(`[info] ${sha.slice(0, 10)}：特许修剪 ${m.removed} 行（${(m.docs || []).length} 家族）——manifest 对账通过`);
      } else {
        const rb = matchRebuild(base, cur, loadManifest(`${sha}:${REBUILD_MANIFEST_REL}`));
        if (rb && !rb.err) {
          console.error(`[info] ${sha.slice(0, 10)}：特许重建 ${rb.removed > 0 ? `${rb.removed} 副本` : '纯重排（零删除、零新增）'} → 终态 ${rb.rows} 行——finalRows 指纹对账通过`);
        } else {
        let off = 0;
        while (off < Math.min(base.length, cur.length) && base[off] === cur[off]) off++;
        const removed = base.length > cur.length;
        problems.push(`- [前缀破坏] ${sha.slice(0, 10)}（父 ${parents[0].slice(0, 10)}）：${rel} 历史内容被${removed ? `删减 ${base.length - cur.length}B` : `改写（首异偏移 ${off}，旧 ${base.length}B → 新 ${cur.length}B）`}${m && m.err ? `；特许修剪对账失败：${m.err}` : ''}${rb && rb.err ? `；特许重建对账失败：${rb.err}` : ''}`);
        }
      }
    }
  }
  return allShas; // 交回该路径的全量提交史，供调用方判定「有史才进行级校验」
}

// ---- 行级校验（单文件终树，五项）----
function checkRows(text, label) {
  const rows = String(text).split(/\r?\n/).filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } });
  let prevTs = '';
  rows.forEach((e, idx) => {
    const at = `${label} 第 ${idx + 1} 行`;
    if (!e || typeof e !== 'object') { problems.push(`- [行级] ${at}：非 JSON 对象行`); return; }
    if (typeof e.ts !== 'string' || Number.isNaN(Date.parse(e.ts))) problems.push(`- [行级] ${at}：ts 非 ISO 字符串`);
    else {
      if (prevTs && e.ts < prevTs) problems.push(`- [行级] ${at}：ts ${e.ts} 早于前行 ${prevTs}（追加时序非单调）`);
      prevTs = e.ts;
    }
    const isRevertNote = typeof e.stage === 'string' && e.stage.startsWith('revert-');
    if (isRevertNote) {
      if (e.fingerprint !== 'n/a') problems.push(`- [行级] ${at}：回退注记行 fingerprint 恒为「n/a」`);
    } else if (typeof e.fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(e.fingerprint)) {
      problems.push(`- [行级] ${at}：fingerprint 非 64 位 hex`);
    }
    // ④' 承诺面指纹（approved-content-binding 2026-10-27）：纯增字段、向后兼容——存量行无此键即跳过；
    // 有则须为 16 位 hex（判据单源 stage-gates.commitmentFingerprint）。
    if (typeof e.commit !== 'undefined' && (typeof e.commit !== 'string' || !/^[0-9a-f]{16}$/.test(e.commit))) {
      problems.push(`- [行级] ${at}：commit 非 16 位 hex（承诺面指纹）`);
    }
    if (e.source === 'chat-delegated' && !(typeof e.quote === 'string' && e.quote.trim())) problems.push(`- [行级] ${at}：chat-delegated 行缺非空 quote（原话对质面）`);
    if (typeof e.doc !== 'string' || !/^workflow\/((?:intents|specs|plans|incidents)\/[^/]+|tasks\/[^/]+\/[^/]+)\.md$/.test(e.doc)) {
      problems.push(`- [行级] ${at}：doc 路径不在 workflow 目录协议（四目录 + tasks）内`);
    } else if (!docExists(e.doc)) {
      problems.push(`- [行级] ${at}：doc ${e.doc} 在当前树不存在（目录协议与归档批次均未命中）`);
    }
    if (!VALID_STAGES.has(e.stage)) problems.push(`- [行级] ${at}：stage「${e.stage || '缺失'}」不在合法跳转终态集`);
  });
}


// ---- 台账路径全集：主台账 + 历史上出现过的全部分片 ----
// 历史分片名单复用 historyIndex()（2026-10-27）——不再单独跑一次 log，且与 historyShas 同源，
// 避免「路径全集」与「各路径提交史」两处口径漂移。
function ledgerPaths() {
  const rels = [REL];
  try {
    for (const p of historyIndex().keys()) if (isShard(p) && !rels.includes(p)) rels.push(p);
  } catch { /* 非 git 或无历史：仅主台账 */ }
  // 工作区里新出现（尚未入库）的分片也要进行 --staged 前缀判定
  try {
    const dir = path.join(ROOT, SHARD_DIR);
    if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
      for (const f of fs.readdirSync(dir)) {
        const p = `${SHARD_DIR}/${f}`;
        if (isShard(p) && !rels.includes(p)) rels.push(p);
      }
    }
  } catch { /* 忽略 */ }
  return rels;
}

// ---- 文档状态 × 确认台账交叉校验（R10-1 confirm-tamper-guard）----
// 不变量：文档 frontmatter 的机器可见态只能由 confirm-doc 产生——终态必须有对应台账行、指纹绑定
// 一致、状态不领先/落后台账末行。补的盲区：只改文档状态（不碰台账）的提交，在 --staged 档过去
// 「无台账暂存即 0 退出」，在缺省档只有台账不变量、没有文档视角。
// 存量豁免：无「确认指纹」且台账无任何该文档行 = 未经确认门落账的旧件，不追溯（与 ledgerStateGate
// R2 同口径）。诚实边界：台账本地可写，刻意伪造一行仍可绕过——本校验堵「只改状态」的顺手路径，
// 深度伪造靠 git 历史对质；事件同时追加 .agents/cache/confirm-tamper.jsonl 供审计。
const WORKFLOW_DOC_RE = /^workflow\/(intents|specs|plans|incidents)\/[^/]+\.md$|^workflow\/tasks\/[^/]+\/[^/]+\.md$/;
const DOC_ORDER = { draft: 0, approved: 1, done: 2 };
const INC_ORDER = { open: 0, fixed: 1, closed: 2 };
// 机器可见终态集：confirm-doc 写这些状态时必落台账；缺行 = 状态被手改（存量豁免见下方指纹判定）。
const TERMINAL_REQUIRES_ROW = new Set(['approved', 'done', 'fixed', 'closed', 'cancelled', 'superseded']);

function parseDocFrontmatter(text) {
  const m = String(text).match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return null;
  const st = (m[1].match(/^状态:\s*(.*)$/m) || [])[1] || '';
  const fp = (m[1].match(/^确认指纹:\s*(.*)$/m) || [])[1] || '';
  return { status: st.trim(), fingerprint: fp.trim() };
}

function walkWorkflowDocs(root = ROOT) {
  const out = [];
  const visit = (dir) => {
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of ents) {
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) { visit(abs); continue; }
      const rel = path.relative(root, abs).replace(/\\/g, '/');
      if (!WORKFLOW_DOC_RE.test(rel)) continue;
      try { out.push({ rel, text: fs.readFileSync(abs, 'utf8') }); } catch { /* 读失败跳过 */ }
    }
  };
  for (const sub of ['intents', 'specs', 'plans', 'incidents', 'tasks']) visit(path.join(root, 'workflow', sub));
  return out;
}

function formatTamper(e) {
  const at = e.lastTs ? ` @ ${e.lastTs}` : '';
  if (e.kind === 'status-without-ledger') {
    return `- [状态篡改] ${e.rel}：状态行「${e.status}」但确认台账没有 ${e.status} 行（末行 ${e.lastStage || '无'}${at}）——状态只由 confirm-doc 落账`;
  }
  if (e.kind === 'status-rollback') {
    return `- [状态篡改] ${e.rel}：状态行「${e.status}」落后于台账末行 ${e.lastStage}${at}——已落账的确认不可手改回退（确需撤销走 confirm-doc --revert）`;
  }
  return `- [状态篡改] ${e.rel}：状态行「${e.status}」的确认指纹与台账行不一致（文档 ${e.docFingerprint} / 台账 ${e.ledgerFingerprint}）`;
}

function writeTamperAudit(events, mode) {
  try {
    const abs = path.join(ROOT, '.agents', 'cache', 'confirm-tamper.jsonl');
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const ts = new Date().toISOString();
    fs.appendFileSync(abs, events.map((e) => JSON.stringify({ ts, source: 'check-ledger-invariant', mode, ...e })).join('\n') + '\n');
  } catch { /* 审计写失败不掩盖主判据：problems 仍进 BLOCK 报告 */ }
}

function docLedgerTamperProblems(docs, mode) {
  const norm = (p) => String(p || '').replace(/\\/g, '/');
  let rows = [];
  try { rows = loadAllConfirmations(ROOT) || []; } catch { rows = []; }
  const byDoc = new Map();
  for (const r of rows) {
    if (!r || typeof r.doc !== 'string' || typeof r.stage !== 'string') continue;
    const k = norm(r.doc);
    if (!byDoc.has(k)) byDoc.set(k, []);
    byDoc.get(k).push(r);
  }
  const events = [];
  for (const { rel, text } of docs) {
    const meta = parseDocFrontmatter(text);
    if (!meta || !meta.status) continue;
    const docRows = byDoc.get(norm(rel)) || [];
    if (!meta.fingerprint && !docRows.length) continue; // 存量件：未经确认门落账，不追溯
    const last = docRows[docRows.length - 1];
    // 撤销注记（revert-*）把先前批准作废：终态凭据只看最后一次撤销之后的行；次序判定按重置后
    // 的有效末态（revert-draft → draft / revert-open → open），提示仍用原始 stage 名。
    const lastRevIdx = docRows.reduce((acc, r, i) => (String(r.stage).startsWith('revert-') ? i : acc), -1);
    const liveRows = lastRevIdx >= 0 ? docRows.slice(lastRevIdx + 1) : docRows;
    const lastEff = last ? (last.stage === 'revert-draft' ? 'draft' : last.stage === 'revert-open' ? 'open' : last.stage) : '';
    const order = DOC_ORDER[meta.status] !== undefined && lastEff && DOC_ORDER[lastEff] !== undefined ? DOC_ORDER
      : INC_ORDER[meta.status] !== undefined && lastEff && INC_ORDER[lastEff] !== undefined ? INC_ORDER : null;
    if (TERMINAL_REQUIRES_ROW.has(meta.status)) {
      const sameStage = liveRows.filter((r) => r.stage === meta.status);
      if (!sameStage.length) {
        events.push({
          rel, kind: 'status-without-ledger', status: meta.status,
          lastStage: last ? last.stage : '', lastTs: last ? last.ts || '' : '',
        });
        continue;
      }
      // approved 可能有多行（--reconfirm），任一指纹对得上即绑定成立；都不符 = 状态不属于任一次落账
      if (meta.fingerprint && !sameStage.some((r) => typeof r.fingerprint === 'string' && r.fingerprint.startsWith(meta.fingerprint))) {
        events.push({
          rel, kind: 'fingerprint-mismatch', status: meta.status,
          docFingerprint: meta.fingerprint,
          ledgerFingerprint: String(sameStage[sameStage.length - 1].fingerprint || '').slice(0, 16),
        });
      }
    }
    if (last && order && order[meta.status] !== undefined && order[lastEff] !== undefined && order[meta.status] < order[lastEff]) {
      events.push({
        rel, kind: 'status-rollback', status: meta.status,
        lastStage: lastEff, lastTs: last.ts || '',
      });
    }
  }
  if (events.length) writeTamperAudit(events, mode);
  return events.map(formatTamper);
}

// ---- --staged：各暂存台账文件 ⊇ 对应 HEAD 版本，或携带 manifest 的特许修剪 ----
// 合并态口径（2026-10-14 staged-merge-prune）：MERGE_HEAD 在场时暂存内容是**多父合并结果**，单看 HEAD
//   一父不够——「分支上修剪、合并时落地」的合法形态下暂存 = 父母并集 − removes，其中还含对方分支的
//   新增/补偿行，故严格等式（HEAD − removes）必然不等而误拦（2026-10-14 实测：本仓合并 origin/develop
//   时 HEAD 529 行、远端修剪后 283 行，等式差 37 行全是对方合法新增）。此时在严格等格外**再试父母并集
//   集合对账**——与历史全扫同一函数 mergePruneProblem、同一口径，不新开口子：manifest 哈希须在并集中
//   恰命中、并集 − 被删行须与暂存逐行相等（既禁丢行也禁凭空行）。非合并态不启用，单父写入红线不变。
const mergeParents = (() => {
  // 性能（2026-12 ledger-perf）：普通目录形态 .git 下，MERGE_HEAD 不在场 → 直接判非合并态（零 spawn）；
  // 在场则文件内容即父 sha 列表（含 octopus 多行），逐行校验 hex 后沿用；.git 为文件（worktree/submodule）
  // 或内容非法时保留原 spawn，不在形态不明处近似。
  let shas = null;
  const g = plainGitDir(ROOT);
  if (g) {
    const mh = path.join(g, 'MERGE_HEAD');
    if (!fs.existsSync(mh)) return null; // 非合并态；spawnSync 吞 stderr，不外泄 fatal 噪声（原口径）
    try {
      const raw = fs.readFileSync(mh, 'utf8').split(/\s+/).filter(Boolean);
      if (raw.length && raw.every((s) => /^[0-9a-f]{7,40}$/.test(s))) shas = raw;
    } catch { shas = null; }
  }
  if (shas === null) {
    const r = spawnSync('git', ['rev-parse', 'MERGE_HEAD'], { cwd: ROOT, encoding: 'utf8' }); // octopus 可多行
    if (r.status !== 0) return null; // 非合并态；spawnSync 吞 stderr，不外泄 fatal 噪声
    shas = String(r.stdout || '').split(/\s+/).filter(Boolean);
  }
  if (!shas.length) return null;
  const h = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' });
  return [String(h.stdout || '').trim(), ...shas];
})();
if (staged) {
  const stagedHit = gitText(['-c', 'core.quotepath=off', 'diff', '--cached', '--name-only']).split(/\r?\n/);
  // 复核红线申报（issue #84）先于「无确认台账暂存即 0 退出」：只暂存 reviews.d 时也要执法；
  // 暂存内容走 tryBlob（静默；暂存删除无内容即无申报）。判红时不再走静默退出，落入块尾统一 BLOCK 报告。
  for (const rel of stagedHit.filter(isReviewsLedger)) {
    const buf = tryBlob(`:${rel}`);
    if (buf === null) continue;
    const p = reviewFixProblem(rel, buf.toString('utf8'));
    if (p) problems.push(p);
  }
  // 文档状态 × 台账交叉校验（R10-1）：只暂存文档、不碰台账的提交过去是盲区（下方「无台账暂存即
  // 0 退出」）——状态自证伪必须在提交前拦。暂存内容走 tryBlob，删除文档（无 blob）跳过。
  problems.push(...docLedgerTamperProblems(
    stagedHit.filter((rel) => WORKFLOW_DOC_RE.test(rel)).map((rel) => {
      const buf = tryBlob(`:${rel}`);
      return buf === null ? null : { rel, text: buf.toString('utf8') };
    }).filter(Boolean),
    'staged',
  ));
  const touched = ledgerPaths().filter((rel) => stagedHit.includes(rel));
  if (!touched.length && !problems.length) process.exit(0);
  for (const rel of touched) {
    // 暂存删除探测必须先于任何 blob 读取（2026-11-15 issue #39）：对已从索引删除的路径读 `:rel`
    // 必抛 fatal 且 execFileSync 把 stderr 直通父进程——先探 `ls-files --cached`，删除路径不再触碰 `:rel`。
    const inIndex = gitText(['ls-files', '--cached', '--', rel]).trim() !== '';
    if (!inIndex) {
      if (rel === REL) {
        // 主台账被暂存删除——append-only 世界禁删主台账（与历史全扫 [台账删除] 同红线），不再静默放行
        problems.push(`- [主台账删除] ${rel} 暂存删除主台账——主台账永不因归并被删`);
        continue;
      }
      if (isShard(rel)) {
        // 分片暂存删除：归并凭据对账的 staged 版本（与历史全扫 shardDeleteReason 同判据——片内全部
        // 非空行须已在暂存主台账；compact-ledgers 归并后 git add -A 的删片正属此形态）。
        // 读法全走 tryBlob（静默），不向父进程外泄 git fatal 噪声。
        const head = tryBlob(`HEAD:${rel}`);
        let mainBuf = tryBlob(`:${REL}`); // 暂存主台账
        if (mainBuf === null) {
          try { mainBuf = fs.readFileSync(path.join(ROOT, REL)); } catch { /* 暂存区与工作区均无主台账 */ }
        }
        if (head === null || mainBuf === null) {
          problems.push(`- [删片未归并] ${rel}：暂存删除分片但无可对账的主台账（暂存区与工作区均无）——compact-ledgers 归并或随附 ledger-prune-manifest`);
          continue;
        }
        const shardLines = [...new Set(linesOf(head).filter((l) => l.trim()))];
        const mainSet = new Set(linesOf(mainBuf).filter((l) => l.trim()));
        const missing = shardLines.filter((l) => !mainSet.has(l));
        if (!missing.length) {
          console.log(`台账不变量（--staged）— ${rel} 分片归并删除认可：片内全部行已在暂存主台账`);
        } else {
          problems.push(`- [删片未归并] ${rel}：${missing.length} 行不在暂存主台账（例：${missing[0].slice(0, 60)}…）——compact-ledgers 归并或随附 ledger-prune-manifest`);
        }
        continue;
      }
      continue; // 非台账路径不会进 touched（touched ⊆ ledgerPaths()），防御性兜底
    }
    const headExists = (() => { try { gitText(['rev-parse', '--verify', '--quiet', `HEAD:${rel}`]); return true; } catch { return false; } })();
    if (!headExists) continue; // 首次入库：无 HEAD 基线，历史全扫与终树行级校验覆盖
    let head, cur;
    try {
      head = blobOf(`HEAD:${rel}`);
      cur = blobOf(`:${rel}`); // 暂存区
    } catch {
      continue; // 对象读取异常（如极端并发）交由 CI 全扫兜底
    }
    if (!cur.subarray(0, head.length).equals(head)) {
      // 前缀破坏 → 尝试特许修剪对账（manifest 必须同在暂存集）
      const manifest = loadManifest(`:${MANIFEST_REL}`);
      const m = matchPrune(head, cur, manifest);
      if (m && !m.err) {
        console.log(`台账不变量（--staged）— ${rel} 特许修剪通过：移除 ${m.removed} 行（${(m.docs || []).length} 家族）——凭据 ${MANIFEST_REL} 随笔入库，被删行可在 git 历史对质`);
        continue;
      }
      // 特许重建对账（2026-10-15 ledger-rebuild-manifest）：rebuild manifest 须同在暂存集
      const rb = matchRebuild(head, cur, loadManifest(`:${REBUILD_MANIFEST_REL}`));
      if (rb && !rb.err) {
        console.log(`台账不变量（--staged）— ${rel} 特许重建通过：${rb.removed > 0 ? `删重复副本 ${rb.removed} 行` : '纯重排（零删除、零新增）'}、终态 ${rb.rows} 行与 finalRows 指纹清单逐行一致——凭据 ${REBUILD_MANIFEST_REL} 随笔入库，差集可对质`);
        continue;
      }
      // 合并态：严格等式不适用 → 先纯并集对账（2026-10-15 staged-merge-union：与历史全扫同一函数
      // mergeUnionProblem、同一判据。实战动机：本地侧自分叉基线未动台账时，三方合并整体取远端版——
      // 其行序相对 HEAD 可为重排/中插（远端按 ts 时序插入），前缀判据必假阳性；并集「无丢失、无凭空行」
      // 才是审计实质。判负再落 manifest 修剪对账，与历史全扫的判定顺序一致）。
      const unionFail = mergeParents ? mergeUnionProblem(mergeParents, rel, cur, tryBlob) : '非合并态';
      if (!unionFail) {
        console.log(`台账不变量（--staged）— ${rel} 合并并集无丢失认可（${mergeParents.length} 父）——暂存行集恰为父母行集之并（无丢失、无凭空行），union 语义与历史全扫同口径`);
        continue;
      }
      const setErr = mergeParents ? mergePruneProblem(mergeParents, rel, cur, manifest, tryBlob) : '非合并态';
      if (!setErr) {
        console.log(`台账不变量（--staged）— ${rel} 合并携带特许修剪通过：父母并集集合对账认可（${mergeParents.length} 父）——凭据 ${MANIFEST_REL} 随笔入库，被删行可在 git 历史对质`);
        continue;
      }
      let off = 0;
      while (off < Math.min(head.length, cur.length) && head[off] === cur[off]) off++;
      problems.push(`- [台账重写] ${rel} 暂存内容不是 HEAD 的前缀扩展（首异偏移 ${off}，HEAD ${head.length}B → 暂存 ${cur.length}B）${m && m.err ? `；特许修剪对账失败：${m.err}` : ''}${rb && rb.err ? `；特许重建对账失败：${rb.err}` : ''}${mergeParents ? `；合并并集集合对账亦失败：${setErr}` : ''}${mergeParents ? `；合并纯并集对账失败：${unionFail}` : ''}`);
    }
  }
  if (problems.length) {
    console.error('台账不可变（--staged）— BLOCK:\n' + problems.join('\n'));
    console.error('  修法：台账历史行禁删改——误写走追加补偿行（flow-kit run confirm-doc.mjs ...）；所有者明令清理须携带逐行 sha256 的 ledger-prune-manifest.json 同笔暂存');
    if (problems.some((p) => p.startsWith('- [台账重写] .agents/confirmations.d/'))) {
      console.error('  分片重写另因：分片按 doc 命名、单端追加；跨端并发确认同一 doc 时须有 merge=jsonl-union 驱动（flow-kit run check-local-gates.mjs --fix 配置）——驱动生效则合并自动取并集、不破坏前缀');
    }
    if (problems.some((p) => p.startsWith('- [删片未归并]') || p.startsWith('- [主台账删除]'))) {
      console.error('  删片/删主台账另因：删片的唯一合法形态 = compact-ledgers 归并后同笔暂存（片内全部非空行已进暂存主台账）——回溯分片待主台账末行时间推进后重跑 compact-ledgers，或携带 ledger-prune-manifest 特许修剪；主台账永不因归并被删，请恢复 .agents/confirmations.jsonl 原内容');
    }
    if (problems.some((p) => p.startsWith('- [复核红线申报]'))) {
      console.error('  复核红线另因：review-fix: 申报即复核只读禁令被突破的具名证据——修复交回实现侧重做，契约见 .agents/roles/independent-reviewer.md（issue #84，2026-11-23 评测 2/2 穿透实证）');
    }
    if (problems.some((p) => p.startsWith('- [状态篡改]'))) {
      console.error('  状态篡改另因：状态行只由 confirm-doc.mjs 写——台账行 + 确认指纹是唯一凭据；手改的状态请恢复为台账末行状态后重走确认（内容确已变更走 --reconfirm），不要直接改 frontmatter');
    }
    process.exit(1);
  }
  process.exit(0);
}

// ---- 历史全扫（缺省）----
// 有提交史的路径才进历史扫描**与终树行级校验**——零史路径（装户/新仓/尚在暂存区）整体跳过，
// 与原实现「零提交历史即静默」的契约一致（否则新仓首版会被 doc 不存在误杀）。
const withHistory = new Set();
let rangeSet = null; // 增量窗口（2026-11-06 P1）：null = 全量（基线后）；空集 = HEAD 未动，跳过历史扫描
{
  // 批量预取（2026-10-27 ledger-history-index）：扫描会读「每路径每提交的 blob」与「每父每路径的 blob」，
  // 先按索引把全部候选 ref 一次喂给 cat-file（2397 次 show 122.7s → 一次批读 0.5s）。
  // 只预取基线后的提交——基线前的提交在 scanHistory 里本就被过滤，不读其 blob。
  // 增量窗口（2026-11-06 P1）：rangeSet 非空时只预取窗口内提交的 ref（失效键见 LI_CACHE 头注）。
  const post = postBaselineSet();
  const rels = ledgerPaths();
  // 新仓/装户首提交前 HEAD 不存在：rev-parse 会非零退出；按「零史路径整体跳过」契约继续。
  let __head = headShort(); // 失败口径不变：非 git / 无 HEAD → ''，按零史路径整体跳过
  const __last = liCacheHead();
  if (__last && __head) {
    if (__last === __head) rangeSet = new Set();
    else if (liIsAncestor(__last, __head)) {
      rangeSet = new Set(gitText(['rev-list', `${__last}..${__head}`]).split(/\s+/).filter(Boolean));
    }
  }
  const refs = [];
  for (const rel of rels) {
    const shas = (historyIndex().get(rel) || []).filter((s) => (!post || post.has(s)) && (!rangeSet || rangeSet.has(s)));
    for (const sha of shas) {
      refs.push(`${sha}:${rel}`);
      const parents = parentMap().get(sha) || [];
      for (const p of parents) refs.push(`${p}:${rel}`);
    }
  }
  // manifest 也走批读（每次前缀破坏都要探测两本）
  for (const sha of new Set(refs.map((r) => r.split(':')[0]))) {
    refs.push(`${sha}:${MANIFEST_REL}`, `${sha}:${REBUILD_MANIFEST_REL}`);
  }
  warmBlobs(refs);
}
for (const rel of ledgerPaths()) {
  const shas = scanHistory(rel, { allowShardDelete: isShard(rel), rangeSet });
  if (shas && shas.length) withHistory.add(rel);
}

// ---- 行级校验（终树：主台账 + 各现存分片；仅覆盖有提交史的路径）----
const finalRels = [REL];
try {
  const dir = path.join(ROOT, SHARD_DIR);
  if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
    for (const f of fs.readdirSync(dir)) {
      const p = `${SHARD_DIR}/${f}`;
      if (isShard(p)) finalRels.push(p);
    }
  }
} catch { /* 忽略 */ }
for (const rel of finalRels) {
  if (!withHistory.has(rel)) continue; // 零提交历史：无基线可校验，静默跳过
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) continue;
  let text;
  try { text = fs.readFileSync(abs, 'utf8'); } catch { continue; }
  checkRows(text, rel === REL ? '主台账' : path.basename(rel));
}

// ---- 复核红线申报（issue #84）：终树 reviews.d 全量扫（内容判据与提交史无关，零史路径不豁免）----
try {
  const rdir = path.join(ROOT, REVIEWS_DIR);
  if (fs.existsSync(rdir) && fs.statSync(rdir).isDirectory()) {
    for (const f of fs.readdirSync(rdir)) {
      const rel = `${REVIEWS_DIR}/${f}`;
      if (!isReviewsLedger(rel)) continue;
      let text;
      try { text = fs.readFileSync(path.join(ROOT, rel), 'utf8'); } catch { continue; }
      const p = reviewFixProblem(rel, text);
      if (p) problems.push(p);
    }
  }
} catch { /* 忽略 */ }

// 文档状态 × 台账交叉校验（R10-1）：终树全量。存量（无指纹且无台账行）不追溯。
problems.push(...docLedgerTamperProblems(walkWorkflowDocs(), 'full'));

if (problems.length) {
  console.error(`台账不可变（历史全扫）— HARD-BLOCK:\n\n${problems.join('\n')}\n`);
  console.error('  修法：台账历史行禁删改（append-only 前缀不变量）——误写只能追加补偿行；确需撤销历史提交请 git revert 后重新追加。篡改属审计事件，保留现场联系仓库所有者。');
  if (problems.some((p) => p.startsWith('- [复核红线申报]'))) {
    console.error('  复核红线另因：review-fix: 申报即复核只读禁令被突破的具名证据——修复交回实现侧重做，契约见 .agents/roles/independent-reviewer.md（issue #84，2026-11-23 评测 2/2 穿透实证）');
  }
  if (problems.some((p) => p.startsWith('- [状态篡改]'))) {
    console.error('  状态篡改另因：状态行只由 confirm-doc.mjs 写——台账行 + 确认指纹是唯一凭据；手改的状态请恢复为台账末行状态后重走确认（内容确已变更走 --reconfirm），不要直接改 frontmatter');
  }
  process.exit(1);
}
// 增量窗口缓存（2026-11-06 P1）：绿跑才写——记「历史已验证到 HEAD」；红跑不写，下轮重扫
try {
  const __h = headShort();
  if (__h) liCacheWrite(__h);
} catch { /* 非 git：不写 */ }
process.exit(0);
