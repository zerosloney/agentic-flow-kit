import { HOSTS } from '../hosts/registry.mjs';
import { stackDefaults, stackShell } from '../install/stack-registry.mjs';
import { wikiProtocolNames, wikiTokens } from '../install/wiki-names.mjs';
import { BASE_BOARD_PORT } from '../install/board-port.mjs';
import { readNodeMinimum } from '../install/version.mjs';

const STACK_DEFAULTS = stackDefaults();

export function stackDescription(stack, language) {
  const d = STACK_DEFAULTS[stack] || STACK_DEFAULTS.empty;
  return language === 'en' ? d.descriptionEn : d.description;
}

// 宿主权限白名单里随栈变化的命令（单源：stack-registry.mjs）。npm / node / git 是引擎运行时，留在各宿主模板的固定项里。
export const STACK_SHELL = stackShell();

function stackAllowFragment(stack, tool, sep) {
  const commands = STACK_SHELL[stack] || [];
  if (!commands.length) return '';
  return commands.map((cmd) => `      "${tool}(${cmd}${sep}*)",`).join('\n') + '\n';
}

// 模板变量：只替换已知 token，未知 {{...}} 原样保留（避免误伤代码模板字符串）。
// stacks 为多栈声明序列（首个为主栈）；{{stack}}、端口与描述恒按主栈，权限片段按各栈声明顺序拼接。
function buildProductNote(product, language, apiPort, webPort) {
  const en = language === 'en';
  if (product === 'api') {
    return en
      ? `API-only service (port ${apiPort}): no frontend dev server; the UI-verification stage does not apply.`
      : `仅 API 服务（端口 ${apiPort}）：无前端 dev 服务，UI 实测阶段不适用。`;
  }
  if (product === 'library') {
    return en
      ? 'Library/package project: no frontend/API port topology; verify via unit tests, examples and public API contracts; the UI-verification stage does not apply.'
      : '库/包项目：无前端/API 端口拓扑；验证以单测、示例与公共 API 契约为主，UI 实测阶段不适用。';
  }
  if (product === 'cli') {
    return en
      ? 'CLI tool project: no frontend/API port topology; verify via unit tests and end-to-end command snapshots; the UI-verification stage does not apply.'
      : 'CLI 工具项目：无前端/API 端口拓扑；验证以单测与端到端命令快照为主，UI 实测阶段不适用。';
  }
  if (product === 'monorepo') {
    return en
      ? 'Monorepo workspace: multi-package/multi-app project; verify packages and services according to their respective scopes; the UI-verification stage applies to frontend packages only.'
      : 'Monorepo 工作区：多包/多应用项目；按各自 scope 运行单测与检查，UI 实测阶段仅适用于前端子包。';
  }
  return en
    ? `Frontend dev server ${webPort} → API http://localhost:${apiPort}; the API must listen on ${apiPort}.`
    : `前端 dev ${webPort} 连 API http://localhost:${apiPort}；API 须监听 ${apiPort} 才联通。`;
}

function buildEnterpriseGithubBlock(kitVersion) {
  const block = `
      - name: Policy and mechanism review
        run: |
          npx --yes agentic-flow-kit@{{kitVersion}} run policy check
          npx --yes agentic-flow-kit@{{kitVersion}} run policy review --check
      - name: Local gate wiring audit
        run: npx --yes agentic-flow-kit@{{kitVersion}} run check-local-gates
      - name: Behavior eval (tiered policy)
        run: npx --yes agentic-flow-kit@{{kitVersion}} run agent-eval check --strict
      - name: Secrets scan (gitleaks / lite fallback)
        run: npx --yes agentic-flow-kit@{{kitVersion}} run check-secrets.mjs
      - name: SBOM & license policy
        run: npx --yes agentic-flow-kit@{{kitVersion}} run sbom-license.mjs --check
      - name: Devcontainer declaration
        run: npx --yes agentic-flow-kit@{{kitVersion}} run check-devcontainer.mjs
      - name: Pipeline state closure
        run: npx --yes agentic-flow-kit@{{kitVersion}} run check-pipeline-state
      - name: Injected memory budget
        run: npx --yes agentic-flow-kit@{{kitVersion}} run memory-tier audit
      - name: Memory lifecycle audit
        run: npx --yes agentic-flow-kit@{{kitVersion}} run memory-lifecycle.mjs report --check

      # 统一证据包（flow-kit-evidence/v1）：best-effort 归档，证据生产失败不阻断流水线但保持可见。
      - name: Evidence SBOM (flow-kit)
        if: always()
        run: npx --yes agentic-flow-kit@{{kitVersion}} sbom export --out evidence-src/sbom.json
        continue-on-error: true
      - name: Evidence install attestation (flow-kit)
        if: always()
        run: npx --yes agentic-flow-kit@{{kitVersion}} doctor --attest --out evidence-src/attest.json
        continue-on-error: true
      - name: Pack evidence (flow-kit-evidence/v1)
        if: always()
        run: |
          ARGS=""
          [ -f .agents/evals/results.jsonl ] && ARGS="$ARGS --eval .agents/evals/results.jsonl"
          [ -f .agents/evals/eval-log.json ] && ARGS="$ARGS --eval .agents/evals/eval-log.json"
          npx --yes agentic-flow-kit@{{kitVersion}} run evidence.mjs pack --out evidence --platform github --ref "$GITHUB_REF" --commit "$GITHUB_SHA" --run-id "$GITHUB_RUN_ID" --event "$GITHUB_EVENT_NAME" --sbom evidence-src/sbom.json --attestation evidence-src/attest.json $ARGS
        continue-on-error: true
      - name: CI run artifact (flow-kit)
        if: always()
        run: |
          node -e "const fs=require('node:fs');fs.mkdirSync('evidence',{recursive:true});fs.writeFileSync('evidence/ci-artifact.json',JSON.stringify({platform:'github',ref:process.env.GITHUB_REF,commit:process.env.GITHUB_SHA,runId:process.env.GITHUB_RUN_ID,event:process.env.GITHUB_EVENT_NAME},null,2)+'\\n')"
        continue-on-error: true
      - name: Delivery attestation (flow-kit)
        if: always()
        run: |
          npx --yes agentic-flow-kit@{{kitVersion}} delivery attest --evidence evidence --out evidence/delivery-attestation.json --artifact evidence/ci-artifact.json --platform github --ref "$GITHUB_REF" --commit "$GITHUB_SHA" --run-id "$GITHUB_RUN_ID" --event "$GITHUB_EVENT_NAME" --install-attest evidence-src/attest.json
          npx --yes agentic-flow-kit@{{kitVersion}} delivery verify --proof evidence/delivery-attestation.json --evidence evidence --artifact evidence/ci-artifact.json --install-attest evidence-src/attest.json
        continue-on-error: true
      - name: Deployment record (flow-kit)
        if: always()
        env:
          DEPLOY_STATUS: \${{ job.status == 'success' && 'succeeded' || 'failed' }}
        run: npx --yes agentic-flow-kit@{{kitVersion}} delivery record --proof evidence/delivery-attestation.json --artifact evidence/ci-artifact.json --env test --status "$DEPLOY_STATUS" --deployment-id "$GITHUB_RUN_ID" --actor ci --out evidence/deployment-record.json
        continue-on-error: true
      - name: Upload evidence (flow-kit-evidence/v1)
        if: always()
        uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        with:
          name: flow-kit-evidence
          path: evidence/
          if-no-files-found: warn
        continue-on-error: true

  # 可选证据作业（R3-8 验收：生成的容器可构建）——默认关闭：拉基础镜像较重。
  # 打开方式：仓库变量 FLOW_KIT_DEVCONTAINER_BUILD=true。
  devcontainer-build:
    if: \${{ vars.FLOW_KIT_DEVCONTAINER_BUILD == 'true' }}
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0
      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4.4.0
        with:
          node-version: '22'
      - name: Build the generated devcontainer
        run: npx --yes agentic-flow-kit@{{kitVersion}} devcontainer build --target .`;
  return block.replaceAll('{{kitVersion}}', String(kitVersion || ''));
}

function buildEnterpriseAzureBlock(kitVersion) {
  const block = `

  - script: |
      npx --yes agentic-flow-kit@{{kitVersion}} run policy check
      npx --yes agentic-flow-kit@{{kitVersion}} run policy review --check
    displayName: 'Policy and mechanism review'

  - script: npx --yes agentic-flow-kit@{{kitVersion}} run check-local-gates
    displayName: 'Local gate wiring audit'

  - script: npx --yes agentic-flow-kit@{{kitVersion}} run agent-eval check --strict
    displayName: 'Behavior eval (tiered policy)'

  - script: npx --yes agentic-flow-kit@{{kitVersion}} run check-secrets.mjs
    displayName: 'Secrets scan (gitleaks / lite fallback)'

  - script: npx --yes agentic-flow-kit@{{kitVersion}} run check-pipeline-state
    displayName: 'Pipeline state closure'

  - script: npx --yes agentic-flow-kit@{{kitVersion}} run sbom-license.mjs --check
    displayName: 'SBOM & license policy'

  - script: npx --yes agentic-flow-kit@{{kitVersion}} run check-devcontainer.mjs
    displayName: 'Devcontainer declaration'

  - script: npx --yes agentic-flow-kit@{{kitVersion}} run memory-tier audit
    displayName: 'Injected memory budget'

  - script: npx --yes agentic-flow-kit@{{kitVersion}} run memory-lifecycle.mjs report --check
    displayName: 'Memory lifecycle audit'

  # 统一证据包（flow-kit-evidence/v1）：best-effort 归档，证据生产失败不阻断流水线但保持可见。
  - script: npx --yes agentic-flow-kit@{{kitVersion}} sbom export --out evidence-src/sbom.json
    displayName: 'Evidence SBOM (flow-kit)'
    condition: succeededOrFailed()
    continueOnError: true

  - script: npx --yes agentic-flow-kit@{{kitVersion}} doctor --attest --out evidence-src/attest.json
    displayName: 'Evidence install attestation (flow-kit)'
    condition: succeededOrFailed()
    continueOnError: true

  - script: |
      ARGS=""
      [ -f .agents/evals/results.jsonl ] && ARGS="$ARGS --eval .agents/evals/results.jsonl"
      [ -f .agents/evals/eval-log.json ] && ARGS="$ARGS --eval .agents/evals/eval-log.json"
      npx --yes agentic-flow-kit@{{kitVersion}} run evidence.mjs pack --out evidence --platform azure --ref "$(Build.SourceBranch)" --commit "$(Build.SourceVersion)" --run-id "$(Build.BuildId)" --event "$(Build.Reason)" --sbom evidence-src/sbom.json --attestation evidence-src/attest.json $ARGS
    displayName: 'Pack evidence (flow-kit-evidence/v1)'
    condition: succeededOrFailed()
    continueOnError: true

  - script: |
      node -e "const fs=require('node:fs');fs.mkdirSync('evidence',{recursive:true});fs.writeFileSync('evidence/ci-artifact.json',JSON.stringify({platform:'azure',ref:process.env.BUILD_SOURCEBRANCH,commit:process.env.BUILD_SOURCEVERSION,runId:process.env.BUILD_BUILDID,event:process.env.BUILD_REASON},null,2)+'\\n')"
    displayName: 'CI run artifact (flow-kit)'
    condition: succeededOrFailed()
    continueOnError: true

  - script: |
      npx --yes agentic-flow-kit@{{kitVersion}} delivery attest --evidence evidence --out evidence/delivery-attestation.json --artifact evidence/ci-artifact.json --platform azure --ref "$(Build.SourceBranch)" --commit "$(Build.SourceVersion)" --run-id "$(Build.BuildId)" --event "$(Build.Reason)" --install-attest evidence-src/attest.json
      npx --yes agentic-flow-kit@{{kitVersion}} delivery verify --proof evidence/delivery-attestation.json --evidence evidence --artifact evidence/ci-artifact.json --install-attest evidence-src/attest.json
    displayName: 'Delivery attestation (flow-kit)'
    condition: succeededOrFailed()
    continueOnError: true

  - script: |
      STATUS=failed
      if [ "$(Agent.JobStatus)" = "Succeeded" ]; then STATUS=succeeded; fi
      npx --yes agentic-flow-kit@{{kitVersion}} delivery record --proof evidence/delivery-attestation.json --artifact evidence/ci-artifact.json --env test --status "$STATUS" --deployment-id "$(Build.BuildId)" --actor ci --out evidence/deployment-record.json
    displayName: 'Deployment record (flow-kit)'
    condition: succeededOrFailed()
    continueOnError: true

  - task: PublishPipelineArtifact@1
    displayName: 'Upload evidence (flow-kit-evidence/v1)'
    condition: succeededOrFailed()
    continueOnError: true
    inputs:
      targetPath: evidence
      artifact: flow-kit-evidence`;
  return block.replaceAll('{{kitVersion}}', String(kitVersion || ''));
}

function buildEnterpriseGitlabBlock(kitVersion) {
  const block = `
    - npx --yes agentic-flow-kit@{{kitVersion}} run policy check
    - npx --yes agentic-flow-kit@{{kitVersion}} run policy review --check
    - npx --yes agentic-flow-kit@{{kitVersion}} run check-local-gates
    - npx --yes agentic-flow-kit@{{kitVersion}} run agent-eval check --strict
    - npx --yes agentic-flow-kit@{{kitVersion}} run check-secrets.mjs
    - npx --yes agentic-flow-kit@{{kitVersion}} run sbom-license.mjs --check
    - npx --yes agentic-flow-kit@{{kitVersion}} run check-devcontainer.mjs
    - npx --yes agentic-flow-kit@{{kitVersion}} run check-pipeline-state
    - npx --yes agentic-flow-kit@{{kitVersion}} run memory-tier audit
    - npx --yes agentic-flow-kit@{{kitVersion}} run memory-lifecycle.mjs report --check
    # 统一证据包（flow-kit-evidence/v1）：best-effort 归档，证据生产失败不阻断流水线但保持可见。
    - mkdir -p evidence-src
    - npx --yes agentic-flow-kit@{{kitVersion}} sbom export --out evidence-src/sbom.json || true
    - npx --yes agentic-flow-kit@{{kitVersion}} doctor --attest --out evidence-src/attest.json || true
    - |
      ARGS=""
      [ -f .agents/evals/results.jsonl ] && ARGS="$ARGS --eval .agents/evals/results.jsonl"
      [ -f .agents/evals/eval-log.json ] && ARGS="$ARGS --eval .agents/evals/eval-log.json"
      npx --yes agentic-flow-kit@{{kitVersion}} run evidence.mjs pack --out evidence --platform gitlab --ref "$CI_COMMIT_REF_NAME" --commit "$CI_COMMIT_SHA" --run-id "$CI_PIPELINE_ID" --event "$CI_PIPELINE_SOURCE" --sbom evidence-src/sbom.json --attestation evidence-src/attest.json $ARGS || true
    - node -e "const fs=require('node:fs');fs.mkdirSync('evidence',{recursive:true});fs.writeFileSync('evidence/ci-artifact.json',JSON.stringify({platform:'gitlab',ref:process.env.CI_COMMIT_REF_NAME,commit:process.env.CI_COMMIT_SHA,runId:process.env.CI_PIPELINE_ID,event:process.env.CI_PIPELINE_SOURCE},null,2)+'\\n')"
    - npx --yes agentic-flow-kit@{{kitVersion}} delivery attest --evidence evidence --out evidence/delivery-attestation.json --artifact evidence/ci-artifact.json --platform gitlab --ref "$CI_COMMIT_REF_NAME" --commit "$CI_COMMIT_SHA" --run-id "$CI_PIPELINE_ID" --event "$CI_PIPELINE_SOURCE" --install-attest evidence-src/attest.json || true
    - npx --yes agentic-flow-kit@{{kitVersion}} delivery verify --proof evidence/delivery-attestation.json --evidence evidence --artifact evidence/ci-artifact.json --install-attest evidence-src/attest.json || true
  after_script:
    - STATUS=failed
    - if [ "$CI_JOB_STATUS" = "success" ]; then STATUS=succeeded; fi
    - npx --yes agentic-flow-kit@{{kitVersion}} delivery record --proof evidence/delivery-attestation.json --artifact evidence/ci-artifact.json --env test --status "$STATUS" --deployment-id "$CI_PIPELINE_ID" --actor ci --out evidence/deployment-record.json || true
  artifacts:
    name: "flow-kit-evidence-$CI_PIPELINE_ID"
    paths:
      - evidence/
    when: always
    expire_in: 30 days`;
  return block.replaceAll('{{kitVersion}}', String(kitVersion || ''));
}

export function buildVars({ target, projectName, stack, language, hosts, kitVersion, installedAt, trackHosts = false, stacks = null, ports = null, product = 'web', tier = 'standard', packs = [], hardened = false }) {
  const d = STACK_DEFAULTS[stack] || STACK_DEFAULTS.empty;
  const description = stackDescription(stack, language);
  const stackList = stacks?.length ? stacks : [stack];
  const apiPort = Number(ports?.api) > 0 ? Number(ports.api) : d.apiPort;
  const webPort = Number(ports?.web) > 0 ? Number(ports.web) : d.webPort;
  const productNote = buildProductNote(product, language, apiPort, webPort);
  const hostIgnores = trackHosts
    ? ''
    : hosts
        .filter((h) => HOSTS[h] && !HOSTS[h].tracked)
        .map((h) => `${HOSTS[h].dir}/`)
        .join('\n');
  // engine.json 的 options.wiki：中文安装不写（保持逐字节不变，引擎缺省即中文）；其他语言追加 JSON 成员。
  const wikiNames = wikiProtocolNames(language);
  const wikiNamesMember = language === 'zh-CN'
    ? ''
    : `,\n    "wiki": {\n      "board": ${JSON.stringify(wikiNames.board)},\n      "maintenance": ${JSON.stringify(wikiNames.maintenance)},\n      "schemaBatch": ${JSON.stringify(wikiNames.schemaBatch)},\n      "dataFixBatch": ${JSON.stringify(wikiNames.dataFixBatch)}\n    }`;
  const enterprise = tier === 'enterprise' || hardened;
  return {
    projectName: projectName || pathBase(target),
    stack,
    stacksJson: JSON.stringify(stackList),
    stackDescription: description,
    language,
    product,
    productNote,
    apiPort: String(apiPort),
    webPort: String(webPort),
    boardPort: String(BASE_BOARD_PORT),
    hosts: hosts.join(', '),
    hostsJson: JSON.stringify(hosts),
    stackAllowBashColon: stackList.map((s) => stackAllowFragment(s, 'Bash', ':')).join(''),
    stackAllowBashSpace: stackList.map((s) => stackAllowFragment(s, 'Bash', ' ')).join(''),
    stackAllowShellSpace: stackList.map((s) => stackAllowFragment(s, 'Shell', ' ')).join(''),
    kitVersion,
    installedAt,
    nodeMinimum: readNodeMinimum(),
    hostIgnores,
    tier,
    packs: [...new Set(Array.isArray(packs) ? packs : [])],
    hardened,
    ciEnterprise: enterprise,
    ciVerifyMode: enterprise ? '--full' : '--product',
    ciEnterpriseGithub: enterprise ? buildEnterpriseGithubBlock(kitVersion) : '',
    ciEnterpriseAzure: enterprise ? buildEnterpriseAzureBlock(kitVersion) : '',
    ciEnterpriseGitlab: enterprise ? buildEnterpriseGitlabBlock(kitVersion) : '',
    ...wikiTokens(language),
    wikiNamesMember,
  };
}

function pathBase(p) {
  const s = String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const i = s.lastIndexOf('/');
  return i >= 0 ? s.slice(i + 1) : s;
}

export function render(text, vars) {
  const replaced = text.replace(/\{\{(\w+)\}\}/g, (m, key) => (Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : m));
  return applyDirectives(replaced, { tier: vars.tier ?? 'standard', packs: vars.packs ?? [] });
}

// 条件块：`.md` 模板可用 `<!-- flow-kit:if ... -->` / `<!-- flow-kit:endif -->` 按本次安装的
// 能力包与档位裁剪常驻文档里的悬空引用。标记行不进入渲染结果，因此可夹在 Markdown 表格行之间。
const DIRECTIVE_PACKS = ['wiki', 'pr-review', 'audit', 'evolution'];
const DIRECTIVE_TIERS = ['lean', 'standard', 'enterprise'];
const DIRECTIVE_IF_RE = /^\s*<!--\s*flow-kit:if\s+(.*?)\s*-->\s*$/;
const DIRECTIVE_ENDIF_RE = /^\s*<!--\s*flow-kit:endif\s*-->\s*$/;

function parseTerms(raw, lineNo, errors) {
  const terms = [];
  for (const token of raw.split(/\s+/)) {
    const eq = token.indexOf('=');
    const kind = eq > 0 ? token.slice(0, eq) : token;
    const value = eq > 0 ? token.slice(eq + 1) : '';
    if (kind === 'pack') {
      if (!DIRECTIVE_PACKS.includes(value)) {
        errors.push(`第 ${lineNo} 行：pack 值 "${value}" 不在允许列表（${DIRECTIVE_PACKS.join(', ')}）`);
      }
      terms.push({ kind, values: [value] });
    } else if (kind === 'tier') {
      const values = value.split(',').map((v) => v.trim());
      if (values.some((v) => !DIRECTIVE_TIERS.includes(v))) {
        errors.push(`第 ${lineNo} 行：tier 值 "${value}" 不在允许列表（${DIRECTIVE_TIERS.join(', ')}）`);
      }
      terms.push({ kind, values });
    } else {
      errors.push(`第 ${lineNo} 行：未知条件项 "${token}"（仅支持 pack= / tier=）`);
    }
  }
  return terms;
}

// 解析条件块标记，返回行号区间（1 起、闭区间）与错误；不猜错误文本的语义，交给 applyDirectives 原样返回。
export function parseDirectives(text) {
  const lines = String(text).split('\n');
  const errors = [];
  const ranges = [];
  let open = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.includes('flow-kit:if') && !line.includes('flow-kit:endif')) continue;
    const lineNo = i + 1;
    const start = DIRECTIVE_IF_RE.exec(line);
    const end = DIRECTIVE_ENDIF_RE.exec(line);
    if (start) {
      if (open) {
        errors.push(`第 ${lineNo} 行：条件块不允许嵌套（第 ${open.start} 行的块尚未闭合）`);
        continue;
      }
      const raw = start[1].trim();
      if (!raw) {
        errors.push(`第 ${lineNo} 行：flow-kit:if 缺少条件项`);
        continue;
      }
      open = { start: lineNo, terms: parseTerms(raw, lineNo, errors) };
    } else if (end) {
      if (!open) {
        errors.push(`第 ${lineNo} 行：多余的 flow-kit:endif`);
        continue;
      }
      ranges.push({ start: open.start, end: lineNo, terms: open.terms });
      open = null;
    } else {
      errors.push(`第 ${lineNo} 行：条件标记必须独占一行`);
    }
  }
  if (open) errors.push(`第 ${open.start} 行：条件块未闭合（缺少 flow-kit:endif）`);
  return { errors, ranges };
}

// 条件成立时保留区域内内容行，不成立时整段剔除；两种情况下标记行本身都不输出。
// 多个 TERM 为“且”；tier 列表内部为“或”。有解析错误时原样返回文本（不猜）。
export function applyDirectives(text, { tier = 'standard', packs = [] } = {}) {
  const source = String(text);
  const { errors, ranges } = parseDirectives(source);
  if (errors.length || !ranges.length) return source;
  const lines = source.split('\n');
  const activePacks = new Set(Array.isArray(packs) ? packs : []);
  const dropped = new Array(lines.length).fill(false);
  for (const range of ranges) {
    const keep = range.terms.every((term) => (term.kind === 'pack'
      ? term.values.some((value) => activePacks.has(value))
      : term.values.includes(tier)));
    for (let i = range.start - 1; i < range.end; i++) {
      if (!keep || i === range.start - 1 || i === range.end - 1) dropped[i] = true;
    }
  }
  return lines.filter((_, i) => !dropped[i]).join('\n');
}
