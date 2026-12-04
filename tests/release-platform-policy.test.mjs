// release-platform-policy.test.mjs — BACKLOG #47 发布平台政策模板：只读声明、占位符、条目覆盖与机密面。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = (rel) => fs.readFileSync(path.join(HERE, rel), "utf8").replace(/\r\n/g, "\n");
const exists = (rel) => fs.existsSync(path.join(HERE, rel));

const POLICY_DOCS = [
  {
    name: "Azure Pipelines",
    rel: "../docs/release-platform-policy/azure-pipelines.md",
    placeholders: ["{{org}}", "{{project}}", "{{repo}}", "{{pipeline}}"],
    keywords: [
      "保护分支",
      "禁止直接推送",
      "必须走 PR",
      "最少评审人",
      "关联工作项",
      "合并策略",
      "Squash",
      "构建验证",
      "agent-eval check --advisory --block-on-drift",
      "环境保护与审批",
      "服务连接",
      "变量组与机密",
      "流水线权限与代理池",
      "证据保留",
      "PublishPipelineArtifact",
    ],
  },
  {
    name: "GitLab CI/CD",
    rel: "../docs/release-platform-policy/gitlab.md",
    placeholders: ["{{gitlabUrl}}", "{{projectPath}}", "{{projectId}}", "{{pipeline}}"],
    keywords: [
      "保护分支",
      "禁止直推",
      "Maintainer",
      "合并请求审批",
      "流水线必须成功",
      "CI/CD 变量",
      "protected",
      "masked",
      "保护环境",
      "审批",
      "访问令牌",
      "Runner",
      "证据保留",
      "expire_in",
    ],
  },
];

// 动态拼接，避免测试源文件自身产生令牌样例。
const TOKEN_PREFIXES = [["ghp", "_"].join(""), ["glpat", "-"].join(""), ["sk", "-"].join("")];
const PRIVATE_KEY = new RegExp(["BEGIN", " .* PRIVATE KEY"].join(""));
const UNFINISHED_MARK = ["TO", "DO"].join("");

test("两份政策模板存在且非空", () => {
  for (const { name, rel } of POLICY_DOCS) {
    assert.ok(exists(rel), `${name} 政策模板不存在：${rel}`);
    assert.ok(fs.statSync(path.join(HERE, rel)).size > 0, `${name} 政策模板为空`);
    assert.ok(read(rel).trim().length > 0, `${name} 政策模板去空白后为空`);
  }
});

test("两份模板声明只读，且 kit 不自动修改远端平台配置", () => {
  for (const { name, rel } of POLICY_DOCS) {
    const text = read(rel);
    for (const keyword of ["只读", "不自动", "远端"]) {
      assert.ok(text.includes(keyword), `${name} 模板缺少声明关键词：${keyword}`);
    }
    assert.ok(text.includes("docs/CI_GOVERNANCE_MATRIX.md"), `${name} 模板未引用治理矩阵`);
    assert.ok(text.includes("平台侧清单"), `${name} 模板未给出平台侧清单对照`);
  }
});

test("两份模板使用平台占位符，而非真实组织与项目标识", () => {
  for (const { name, rel, placeholders } of POLICY_DOCS) {
    const text = read(rel);
    assert.ok(text.includes("{{"), `${name} 模板缺少占位符`);
    for (const placeholder of placeholders) {
      assert.ok(text.includes(placeholder), `${name} 模板缺少占位符：${placeholder}`);
    }
  }
});

test("两份模板的政策表格包含条目、目的、建议值与核对方式", () => {
  for (const { name, rel } of POLICY_DOCS) {
    const text = read(rel);
    assert.ok(
      text.includes("| 条目 | 目的 | 建议值（含占位符） | 核对方式 |"),
      `${name} 模板缺少政策条目表头`,
    );
    const rows = text.split("\n").filter((line) => /^\| [AG]\d+ /.test(line));
    assert.ok(rows.length >= 8, `${name} 模板政策条目不足（${rows.length}）`);
  }
});

for (const { name, rel, keywords } of POLICY_DOCS) {
  test(`${name} 模板覆盖对应平台的治理条目`, () => {
    const text = read(rel);
    for (const keyword of keywords) {
      assert.ok(text.includes(keyword), `${name} 模板缺少治理关键词：${keyword}`);
    }
  });
}

test("两份模板含落地核对清单与变更评审提示", () => {
  for (const { name, rel } of POLICY_DOCS) {
    const text = read(rel);
    const checks = text.match(/^- \[ \] /gm) ?? [];
    assert.ok(checks.length >= 8, `${name} 模板核对清单条目不足（${checks.length}）`);
    assert.ok(text.includes("变更须过评审"), `${name} 模板缺少变更须过评审提示`);
  }
});

test("两份模板不含疑似机密与未完成标记", () => {
  for (const { name, rel } of POLICY_DOCS) {
    const text = read(rel);
    for (const prefix of TOKEN_PREFIXES) {
      assert.ok(!text.includes(prefix), `${name} 模板含疑似令牌前缀`);
    }
    assert.ok(!PRIVATE_KEY.test(text), `${name} 模板含疑似私钥`);
    assert.ok(!text.includes(UNFINISHED_MARK), `${name} 模板含未完成标记`);
  }
});
