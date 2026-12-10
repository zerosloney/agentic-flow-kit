// ci-governance-matrix.test.mjs — 逐格核对 docs/CI_GOVERNANCE_MATRIX.md 与 templates/git/ 三个 CI 模板。
// 模板按原始文本读取，{{kitVersion}} 保持未渲染状态。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { buildVars, render } from "../src/render/tokens.mjs";

const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), "utf8");
const lines = (text) => text.split(/\r?\n/);

const DOC = read("../docs/CI_GOVERNANCE_MATRIX.md");
const TEMPLATES = {
  "GitHub Actions": read("../templates/git/.github/workflows/ci.yml"),
  "Azure Pipelines": read("../templates/git/azure-pipelines.yml"),
  "GitLab CI/CD": read("../templates/git/.gitlab-ci.yml"),
};
const PLATFORMS = Object.keys(TEMPLATES);

function renderedTemplates(tier) {
  const vars = buildVars({
    target: "demo",
    projectName: "demo",
    stack: "node",
    language: "zh-CN",
    hosts: ["claude"],
    kitVersion: "0.0.0",
    installedAt: "2026-01-01T00:00:00.000Z",
    tier,
    hardened: tier === "enterprise",
  });
  return Object.fromEntries(PLATFORMS.map((platform) => [platform, render(TEMPLATES[platform], vars)]));
}

const RENDERED = {
  standard: renderedTemplates("standard"),
  enterprise: renderedTemplates("enterprise"),
};

const EXPECTED_IDS = [
  "static-gates",
  "policy-review",
  "local-gates-audit",
  "behavior-eval",
  "secrets-scan",
  "sbom-license",
  "devcontainer-decl",
  "pipeline-state",
  "memory-budget",
  "memory-lifecycle",
  "locked-install",
  "kit-version-lock",
  "action-pin",
  "least-privilege",
  "evidence-archive",
  "delivery-attestation",
  "deployment-record",
];

const GATE_TOKENS = {
  "static-gates": "run verify --full",
  "policy-review": "run policy review --check",
  "local-gates-audit": "run check-local-gates",
  "behavior-eval": "run agent-eval check",
  "secrets-scan": "run check-secrets",
  "sbom-license": "run sbom-license.mjs --check",
  "devcontainer-decl": "run check-devcontainer.mjs",
  "pipeline-state": "run check-pipeline-state",
  "memory-budget": "run memory-tier audit",
  "memory-lifecycle": "run memory-lifecycle.mjs report --check",
};

/** 取出某个二级标题下的所有行。 */
function section(doc, heading) {
  const all = lines(doc);
  const start = all.findIndex((line) => line.trim() === heading);
  assert.notEqual(start, -1, `文档缺少章节：${heading}`);
  const end = all.findIndex((line, index) => index > start && /^##\s/.test(line));
  return all.slice(start + 1, end === -1 ? all.length : end);
}

/** 解析能力矩阵表：id、性质、三个平台单元格、备注。 */
function parseRows(doc, heading) {
  const rows = [];
  for (const line of section(doc, heading)) {
    if (!line.trim().startsWith("|")) continue;
    const cells = line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim());
    if (cells.length !== 6) continue;
    const id = cells[0].match(/`([a-z0-9-]+)`/);
    if (!id) continue;
    rows.push({
      id: id[1],
      nature: cells[1],
      "GitHub Actions": cells[2],
      "Azure Pipelines": cells[3],
      "GitLab CI/CD": cells[4],
      note: cells[5],
    });
  }
  return rows;
}

/** GitHub 步骤块：从步骤起始行到下一个步骤起始行。 */
function githubStep(text, token) {
  const all = lines(text);
  const hit = all.findIndex((line) => line.includes(token));
  if (hit === -1) return null;
  let start = hit;
  while (start >= 0 && !/^\s*-\s+(?:name|uses|run):/.test(all[start])) start -= 1;
  if (start === -1) return null;
  let end = start + 1;
  while (end < all.length && !/^\s*-\s+(?:name|uses|run):/.test(all[end])) end += 1;
  return all.slice(start, end).join("\n");
}

/** Azure 步骤块：从 `  - task:` / `  - script:` 到下一个步骤起始行。 */
function azureStep(text, token) {
  const all = lines(text);
  const hit = all.findIndex((line) => line.includes(token));
  if (hit === -1) return null;
  let start = hit;
  while (start >= 0 && !/^\s*-\s+(?:task|script):/.test(all[start])) start -= 1;
  if (start === -1) return null;
  let end = start + 1;
  while (end < all.length && !/^\s*-\s+(?:task|script):/.test(all[end])) end += 1;
  return all.slice(start, end).join("\n");
}

/** GitLab 的依赖安装块：before_script 下缩进更深的行。 */
function gitlabInstallBlock(text) {
  const all = lines(text);
  const start = all.findIndex((line) => /^\s*before_script:\s*$/.test(line));
  if (start === -1) return null;
  const indent = all[start].match(/^\s*/)[0].length;
  let end = start + 1;
  while (end < all.length) {
    const line = all[end];
    if (line.trim() && !line.trim().startsWith("#") && line.match(/^\s*/)[0].length <= indent) break;
    end += 1;
  }
  return all.slice(start, end).join("\n");
}

function count(text, needle) {
  return text.split(needle).length - 1;
}

function detectGate(platform, text, token) {
  if (!token) return "缺失";
  if (platform === "GitHub Actions") {
    const block = githubStep(text, token);
    if (!block) return "未启用";
    return /^\s*continue-on-error:\s*true\s*$/m.test(block) ? "告警" : "阻断";
  }
  if (platform === "Azure Pipelines") {
    const block = azureStep(text, token);
    if (!block) return "未启用";
    return /^\s*continueOnError:\s*true\s*$/m.test(block) ? "告警" : "阻断";
  }
  const line = lines(text).find((entry) => entry.includes(token));
  if (!line) return "未启用";
  return line.trimEnd().endsWith("|| true") ? "告警" : "阻断";
}

function detectLockedInstall(platform, text) {
  const commands = lines(text).filter((line) => !line.trim().startsWith("#"));
  const ciLines = commands.filter((line) => line.includes("npm ci"));
  if (ciLines.length === 0) return "缺失";
  if (!ciLines.every((line) => line.includes("|| exit $?"))) return "缺失";
  if (commands.some((line) => /npm ci\s*\|\|\s*npm install/.test(line))) return "缺失";
  const block = platform === "GitLab CI/CD"
    ? gitlabInstallBlock(text)
    : platform === "GitHub Actions" ? githubStep(text, "npm ci") : azureStep(text, "npm ci");
  if (!block) return "缺失";
  const blockCommands = lines(block).filter((line) => !line.trim().startsWith("#"));
  if (blockCommands.some((line) => /\bnpm install\b/.test(line))) return "缺失";
  return "具备";
}

function detectKitVersionLock(text) {
  const total = count(text, "npx --yes agentic-flow-kit");
  const versioned = [...text.matchAll(/npx --yes agentic-flow-kit@([^\s]+)/g)];
  return total > 0 && versioned.length === total && versioned.every((match) => /^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(match[1])) ? "具备" : "缺失";
}

function detectActionPin(text) {
  const refs = lines(text)
    .filter((line) => /^\s*(?:-\s+)?uses:\s*\S+/.test(line) && !line.trim().startsWith("#"))
    .map((line) => line.trim().replace(/^-\s+/, "").replace(/^uses:\s*/, "").split(/\s+#/)[0].trim());
  if (refs.length === 0) return "缺失";
  return refs.every((ref) => /@[0-9a-f]{40}$/.test(ref)) ? "具备" : "缺失";
}

/** GitLab 的 artifacts 块：键下缩进更深的行。 */
function gitlabArtifactsBlock(text) {
  const all = lines(text);
  const start = all.findIndex((line) => /^\s*artifacts:\s*$/.test(line));
  if (start === -1) return null;
  const indent = all[start].match(/^\s*/)[0].length;
  let end = start + 1;
  while (end < all.length) {
    const line = all[end];
    if (line.trim() && !line.trim().startsWith("#") && line.match(/^\s*/)[0].length <= indent) break;
    end += 1;
  }
  return all.slice(start, end).join("\n");
}

function detectEvidenceArchive(platform, text) {
  if (platform === "GitHub Actions") {
    const block = githubStep(text, "actions/upload-artifact");
    return block && /^\s*path:\s*.*\bevidence\b/m.test(block) ? "具备" : "未启用";
  }
  if (platform === "Azure Pipelines") {
    const block = azureStep(text, "PublishPipelineArtifact@1");
    return block && /^\s*targetPath:\s*.*\bevidence\b/m.test(block) ? "具备" : "未启用";
  }
  const block = gitlabArtifactsBlock(text);
  return block && /^\s*-\s*evidence\/\s*$/m.test(block) ? "具备" : "未启用";
}

function detectLeastPrivilege(text) {
  const all = lines(text);
  const start = all.findIndex((line) => /^permissions:\s*$/.test(line));
  if (start === -1) return "缺失";
  let end = start + 1;
  while (end < all.length && (!all[end].trim() || /^\s/.test(all[end]))) end += 1;
  const block = all.slice(start + 1, end).join("\n");
  if (!/^\s*contents:\s*read\s*$/m.test(block)) return "缺失";
  if (/\b(?:write|packages|id-token)\b/.test(block)) return "缺失";
  return "具备";
}

function detectBehaviorEval(platform, text) {
  const status = detectGate(platform, text, GATE_TOKENS["behavior-eval"]);
  if (status !== "阻断") return status;
  const command = lines(text).find((line) => line.includes(GATE_TOKENS["behavior-eval"]));
  return command && command.includes("--block-on-drift") ? "漂移阻断" : status;
}

function detect(row, platform, text, tier) {
  if (row.id === "static-gates") {
    if (tier === "standard") {
      if (text.includes("run verify --full")) return "缺失";
      return detectGate(platform, text, "run verify --product");
    }
    return detectGate(platform, text, "run verify --full");
  }
  if (row.id === "behavior-eval") return detectBehaviorEval(platform, text);
  if (row.id === "locked-install") return detectLockedInstall(platform, text);
  if (row.id === "kit-version-lock") return detectKitVersionLock(text);
  if (row.id === "action-pin") return platform === "GitHub Actions" ? detectActionPin(text) : "不适用";
  if (row.id === "least-privilege") return platform === "GitHub Actions" ? detectLeastPrivilege(text) : "平台侧";
  if (row.id === "evidence-archive") return detectEvidenceArchive(platform, text);
  if (row.id === "delivery-attestation") return text.includes("delivery attest") && text.includes("delivery verify") ? "具备" : "未启用";
  if (row.id === "deployment-record") {
    return text.includes("delivery record") && text.includes("ci-artifact.json") && text.includes("--status") ? "具备" : "未启用";
  }
  return detectGate(platform, text, GATE_TOKENS[row.id]);
}

const ROWS = {
  standard: parseRows(DOC, "## 能力矩阵（standard）"),
  enterprise: parseRows(DOC, "## 能力矩阵（enterprise）"),
};

for (const tier of ["standard", "enterprise"]) {
  test(`${tier} 能力矩阵恰好覆盖 17 项能力`, () => {
    assert.deepEqual(ROWS[tier].map((row) => row.id).sort(), [...EXPECTED_IDS].sort());
  });

  test(`${tier} 矩阵状态词汇与能力性质一致`, () => {
    for (const row of ROWS[tier]) {
      const allowed = row.nature === "门禁"
        ? ["阻断", "漂移阻断", "告警", "未启用", "缺失"]
        : ["具备", "未启用", "缺失", "平台侧", "不适用"];
      for (const platform of PLATFORMS) {
        assert.ok(allowed.includes(row[platform]),
          `${tier} ${row.id} × ${platform}: 状态 "${row[platform]}" 不属于 ${row.nature} 的词汇`);
      }
    }
  });

  for (const row of ROWS[tier]) {
    for (const platform of PLATFORMS) {
      test(`${tier} ${row.id} × ${platform} 与渲染模板一致`, () => {
        const detected = detect(row, platform, RENDERED[tier][platform], tier);
        assert.equal(detected, row[platform],
          `${tier} ${row.id} × ${platform}: 文档为 "${row[platform]}"，模板检测为 "${detected}"`);
      });
    }
  }

  test(`${tier} 矩阵不存在缺失能力`, () => {
    for (const row of ROWS[tier]) {
      for (const platform of PLATFORMS) {
        assert.notEqual(row[platform], "缺失", `${tier} ${row.id} × ${platform}: 矩阵仍标记为缺失`);
        if (tier === "enterprise") {
          assert.notEqual(row[platform], "未启用", `${tier} ${row.id} × ${platform}: enterprise 不得标记为未启用`);
        }
      }
    }
  });
}

test("平台侧与不适用状态都有备注且平台清单覆盖", () => {
  const checklist = section(DOC, "## 平台侧清单").join("\n");
  for (const tier of ["standard", "enterprise"]) {
    for (const row of ROWS[tier]) {
      for (const platform of PLATFORMS) {
        const cell = row[platform];
        if (cell !== "平台侧" && cell !== "不适用") continue;
        assert.ok(row.note.length > 0, `${tier} ${row.id} × ${platform}: ${cell} 缺少备注`);
        if (cell === "平台侧") {
          assert.ok(checklist.includes(platform), `${tier} ${row.id} × ${platform}: 平台侧清单未说明 ${platform}`);
        }
      }
    }
  }
});
