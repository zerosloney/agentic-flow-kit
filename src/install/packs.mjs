// 单源：安装档位别名、可选能力包（packs）、以及随包保留的引擎参考文档目录。
// 与 profiles.mjs（stack + surface）同构，控制文档面、治理仪式与可选能力按需落盘。

export const TIERS = Object.freeze(['lean', 'standard', 'enterprise']);
export const TIER_ALIASES = Object.freeze({
  solo: 'lean',
  team: 'standard',
});

export const PACKS = Object.freeze(['wiki', 'pr-review', 'audit', 'evolution']);

/**
 * 规范化档位名称：支持别名 solo -> lean、team -> standard；非法值返回 null。
 * @param {string|null|undefined} value
 * @returns {'lean'|'standard'|'enterprise'|null}
 */
export function normalizeTierName(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw) return null;
  const mapped = TIER_ALIASES[raw] || raw;
  return TIERS.includes(mapped) ? mapped : null;
}

/**
 * 各档位默认启用的扩展包：lean/standard 零扩展包，enterprise 默认全开保持全量兼容。
 * @param {'lean'|'standard'|'enterprise'} tier
 * @returns {string[]}
 */
export function defaultPacksForTier(tier) {
  return tier === 'enterprise' ? [...PACKS] : [];
}

/**
 * 返回扩展包的人类可读说明。
 * @param {string} pack
 * @param {string} [lang='zh-CN']
 * @returns {string}
 */
export function packDescription(pack, lang = 'zh-CN') {
  const zh = {
    wiki: '项目内 wiki/ 知识目录、HTML 总览看板与 wiki-compiler 角色',
    'pr-review': '多角色 PR 评审面板（pr-finder/verifier/adjudicator）与 tfs-pr 技能',
    audit: '派生视图（INDEX/effective-policy/engine-map）、分片台账与强审计文档面',
    evolution: 'dev-tour 看板、evals、optimize-skill、shadow-run、timeline 与 dream/arena 演进资产',
  };
  const en = {
    wiki: 'In-repo wiki/ knowledge tree, HTML overview board, and wiki-compiler role',
    'pr-review': 'Multi-agent PR review panel (pr-finder/verifier/adjudicator) and tfs-pr skill',
    audit: 'Derived views (INDEX/effective-policy/engine-map), sharded ledgers, and audit docs',
    evolution: 'dev-tour board, evals, optimize-skill, shadow-run, timeline, and dream/arena assets',
  };
  return (lang === 'en' ? en : zh)[pack] || pack;
}

/**
 * 解析并校验 --pack 参数序列，支持逗号分隔、重复传入以及 all / none 关键字。
 * @param {object} opts
 * @returns {string[]}
 */
export function parsePacksArgs({ packArgs = [], tier = 'standard', tierChanged = false, fallbackPacks = null, t }) {
  const tokens = (Array.isArray(packArgs) ? packArgs : [packArgs])
    .flatMap((v) => String(v || '').split(','))
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean);

  if (tokens.length > 0) {
    if (tokens.includes('none')) {
      if (tokens.some((tok) => tok !== 'none')) {
        const bad = tokens.find((tok) => tok !== 'none');
        const err = new Error(t('error.badPack', { pack: bad, packs: PACKS.join(', ') }));
        err.code = 'BAD_PACK';
        throw err;
      }
      return [];
    }
    const expanded = [];
    for (const tok of tokens) {
      if (tok === 'all') {
        expanded.push(...PACKS);
      } else if (PACKS.includes(tok)) {
        expanded.push(tok);
      } else {
        const err = new Error(t('error.badPack', { pack: tok, packs: PACKS.join(', ') }));
        err.code = 'BAD_PACK';
        throw err;
      }
    }
    return [...new Set(expanded)];
  }

  if (tierChanged) return defaultPacksForTier(tier);
  if (Array.isArray(fallbackPacks)) {
    return [...new Set(fallbackPacks.filter((p) => PACKS.includes(p)))];
  }
  return defaultPacksForTier(tier);
}

/**
 * 随包分发的引擎参考文档清单（通过 `flow-kit docs [topic]` 查阅）。
 */
export const PACKAGED_DOCS = Object.freeze([
  {
    id: 'configs',
    rel: '.agents/notes/project-configs.md',
    zh: '项目级门禁配置总表（faces / commit-check / redlines / test-impact）',
    en: 'Project-level gate configuration reference',
  },
  {
    id: 'mechanisms',
    rel: '.agents/config/mechanism-registry.md',
    zh: '门禁机制登记与退役阈值台账（policy check 单源）',
    en: 'Gate mechanism registry & retirement thresholds',
  },
  {
    id: 'evolution',
    rel: '.agents/notes/evolution-architecture.md',
    zh: '自演进双闭环架构设计文档',
    en: 'Dual-loop autonomous evolution architecture',
  },
  {
    id: 'gate-diet',
    rel: '.agents/notes/gate-diet.md',
    zh: '门禁减重实验基线与结论参考',
    en: 'Gate latency optimization baseline & conclusions',
  },
  {
    id: 'pipeline',
    rel: '.agents/notes/pipeline-run-reference.md',
    zh: 'pipeline-run 自动执行器协议与停机点手册',
    en: 'pipeline-run state machine & stop-point reference',
  },
  {
    id: 'pr-review',
    rel: '.agents/notes/pr-review-cost-discipline.md',
    zh: 'PR 面板评审成本控制纪律',
    en: 'PR panel review cost discipline',
  },
  {
    id: 'steering',
    rel: '.agents/notes/steering-tiers.md',
    zh: '模型能力严格度分层说明',
    en: 'Model steering tiers specification',
  },
  {
    id: 'process-order',
    rel: '.agents/notes/process-order-rule.md',
    zh: '先确认后改码顺序红线与修复窗口细则',
    en: 'Confirm-before-code order discipline & fix-task window',
  },
]);

/**
 * 永不复制到用户业务仓库、始终随 kit 包查阅的参考文档集合。
 */
export const PACKAGED_ONLY_RELS = new Set([
  '.agents/notes/project-configs.md',
  '.agents/notes/evolution-architecture.md',
  '.agents/notes/gate-diet.md',
  '.agents/notes/pipeline-run-reference.md',
  '.agents/notes/pr-review-cost-discipline.md',
  '.agents/notes/steering-tiers.md',
]);

const normRel = (rel) => String(rel || '').replace(/\\/g, '/').replace(/^\.\//, '');

export function isPackagedOnlyDoc(rel) {
  return PACKAGED_ONLY_RELS.has(normRel(rel));
}

const AUDIT_SCAFFOLD_EXACT = new Set([
  'workflow/INDEX.md',
  'workflow/effective-policy.md',
  'workflow/artifact-sources.md',
  'workflow/non-engineer-intent.md',
  'workflow/delegations.md',
  'workflow/gate-cost.md',
  'workflow/metrics.md',
  'workflow/papercuts.md',
  'workflow/regression-checklist.md',
  'workflow/verify-evidence.md',
]);

const AUDIT_SCAFFOLD_PREFIXES = [
  'workflow/delegations.d/',
  'workflow/gate-metrics.d/',
  'workflow/papercuts.d/',
  'workflow/regression-checklist.d/',
  'workflow/reviews.d/',
  'workflow/verify-evidence/',
  'workflow/evidence/',
  'workflow/research/',
  'workflow/decision-maps/',
  'workflow/archive/',
];

const EVOLUTION_ENGINE_PREFIXES = [
  '.agents/board/',
  '.agents/evals/',
  '.agents/pipelines/steps/',
  '.agents/skills/arena/',
  '.agents/skills/dream/',
  '.agents/skills/eval/',
  '.agents/skills/model-upgrade/',
  '.agents/skills/autonomous-run/',
  '.agents/skills/pause-safely/',
  '.agents/skills/dev-tour/',
  '.agents/skills/wayfinder/',
];

const EVOLUTION_ENGINE_EXACT = new Set([
  '.agents/commands/optimize-skill.md',
  '.agents/commands/shadow-run.md',
  '.agents/commands/timeline.md',
  '.agents/commands/dag-run.md',
]);

const LEAN_EXCLUDED_SKILLS = [
  '.agents/skills/api-contract-guard/',
  '.agents/skills/db-migration-guard/',
  '.agents/skills/codebase-design/',
  '.agents/skills/domain-modeling/',
  '.agents/skills/blast-radius/',
  '.agents/skills/interrogate/',
  '.agents/skills/perf/',
  '.agents/skills/visual-parity/',
];

const LEAN_TEAM_WORKFLOW_PREFIXES = [
  'workflow/intents/',
  'workflow/specs/_TEMPLATE/',
  'workflow/incidents/',
  'workflow/adr/',
];

/**
 * 判断模板相对路径所属的可选扩展包；不属于任何扩展包则返回 null（核心面）。
 * @param {string} rel
 * @returns {'wiki'|'pr-review'|'audit'|'evolution'|null}
 */
export function packForPath(rel) {
  const p = normRel(rel);
  if (p.startsWith('wiki/') || p.startsWith('.agents/skills/wiki/') || p === '.agents/roles/wiki-compiler.md') {
    return 'wiki';
  }
  if (
    p === '.agents/commands/pr-review.md'
    || p === '.agents/roles/pr-finder.md'
    || p === '.agents/roles/pr-verifier.md'
    || p === '.agents/roles/pr-adjudicator.md'
    || p.startsWith('.agents/skills/tfs-pr/')
    || p === '.agents/config/pr-review.json'
  ) {
    return 'pr-review';
  }
  if (
    p === '.agents/config/mechanism-registry.md'
    || p === '.agents/notes/engine-map.md'
    || p === '.agents/notes/process-order-rule.md'
    || p.startsWith('.agents/skills/number-vetting/')
    || p.startsWith('.agents/skills/show-me-your-work/')
    || p.startsWith('.agents/skills/papercut-fix/')
    || AUDIT_SCAFFOLD_EXACT.has(p)
    || AUDIT_SCAFFOLD_PREFIXES.some((prefix) => p.startsWith(prefix))
  ) {
    return 'audit';
  }
  if (
    EVOLUTION_ENGINE_EXACT.has(p)
    || p.startsWith('.agents/pipelines/示例-')
    || EVOLUTION_ENGINE_PREFIXES.some((prefix) => p.startsWith(prefix))
  ) {
    return 'evolution';
  }
  return null;
}

/**
 * 判断模板路径在 lean（solo）精简档下是否被裁剪。
 * @param {string} rel
 * @param {Set<string>} activePacks
 * @returns {boolean}
 */
export function isExcludedInLeanTier(rel, activePacks) {
  const p = normRel(rel);
  if (!activePacks.has('audit')) {
    if (p === 'workflow/glossary.md' || LEAN_TEAM_WORKFLOW_PREFIXES.some((prefix) => p.startsWith(prefix))) {
      return true;
    }
  }
  if (!activePacks.has('evolution') && p.startsWith('.agents/pipelines/')) {
    return true;
  }
  if (LEAN_EXCLUDED_SKILLS.some((prefix) => p.startsWith(prefix))) {
    return true;
  }
  return false;
}

/**
 * 统一判定某个模板路径在给定 tier 与 packs 下是否应纳入安装计划。
 * @param {string} rel
 * @param {{ tier?: string, packs?: string[]|Set<string> }} opts
 * @returns {boolean}
 */
export function shouldIncludeTemplatePath(rel, { tier = 'standard', packs = [] } = {}) {
  const p = normRel(rel);
  if (isPackagedOnlyDoc(p)) return false;
  const activePacks = packs instanceof Set ? packs : new Set(packs || []);
  const requiredPack = packForPath(p);
  if (requiredPack && !activePacks.has(requiredPack)) return false;
  if (tier === 'lean' && isExcludedInLeanTier(p, activePacks)) return false;
  return true;
}
