import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const mdPath = path.join(__dirname, 'AI_NATIVE_ENGINE_HANDBOOK.md');
const outPath = path.join(__dirname, 'AI_NATIVE_ENGINE_HANDBOOK.html');

const md = fs.readFileSync(mdPath, 'utf8');

function escapeHtml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function slugify(text) {
  return text
    .toLowerCase()
    .replace(/<[^>]+>/g, '')
    .replace(/[^\w\u4e00-\u9fa5-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// 简单的 Markdown 转 HTML 渲染器
function renderMarkdown(content) {
  const lines = content.split(/\r?\n/);
  const out = [];
  const toc = [];
  let inCode = false;
  let codeLang = '';
  let codeLines = [];
  let inTable = false;
  let tableHeader = [];
  let tableRows = [];

  function flushTable() {
    if (!inTable) return;
    let html = '<div class="table-container"><table>\n<thead><tr>';
    for (const h of tableHeader) {
      html += `<th>${renderInline(h.trim())}</th>`;
    }
    html += '</tr></thead>\n<tbody>\n';
    for (const row of tableRows) {
      html += '<tr>';
      for (let i = 0; i < tableHeader.length; i++) {
        const cell = row[i] ? row[i].trim() : '';
        html += `<td>${renderInline(cell)}</td>`;
      }
      html += '</tr>\n';
    }
    html += '</tbody></table></div>\n';
    out.push(html);
    inTable = false;
    tableHeader = [];
    tableRows = [];
  }

  function flushCode() {
    if (!inCode) return;
    const rawCode = codeLines.join('\n');
    if (codeLang === 'mermaid') {
      out.push(`<figure class="mermaid-box">
  <div class="mermaid-scroll" role="region" aria-label="Mermaid 图表，可横向滚动" tabindex="0">
    <pre class="mermaid">${escapeHtml(rawCode)}</pre>
  </div>
  <figcaption>横向滚动查看完整图；聚焦后可用方向键浏览。</figcaption>
</figure>`);
    } else {
      const langClass = codeLang ? `language-${codeLang}` : '';
      const langLabel = codeLang ? codeLang.toUpperCase() : 'CODE';
      out.push(`
<div class="code-block-wrapper">
  <div class="code-block-header">
    <span class="code-lang-tag">${langLabel}</span>
    <button class="copy-btn" onclick="copyCode(this)" title="复制代码">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>
      <span>复制</span>
    </button>
  </div>
  <pre><code class="${langClass}">${escapeHtml(rawCode)}</code></pre>
</div>`);
    }
    inCode = false;
    codeLang = '';
    codeLines = [];
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // 代码块
    if (line.startsWith('```')) {
      if (inTable) flushTable();
      if (inCode) {
        flushCode();
      } else {
        inCode = true;
        codeLang = line.slice(3).trim();
        codeLines = [];
      }
      continue;
    }

    if (inCode) {
      codeLines.push(line);
      continue;
    }

    // 表格识别
    if (line.trim().startsWith('|') && line.trim().endsWith('|')) {
      const parts = line.trim().split('|').slice(1, -1);
      if (!inTable) {
        inTable = true;
        tableHeader = parts;
        tableRows = [];
        // 检查下一行是不是分隔行
        if (i + 1 < lines.length && lines[i + 1].includes('---')) {
          i++; // 跳过分隔行
        }
      } else {
        tableRows.push(parts);
      }
      continue;
    } else if (inTable) {
      flushTable();
    }

    // 空行
    if (!line.trim()) {
      out.push('');
      continue;
    }

    // 分隔线
    if (line.trim() === '---' || line.trim() === '***') {
      out.push('<hr />');
      continue;
    }

    // 标题
    const headingMatch = line.match(/^(#{1,6})\s+(.*)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const rawText = headingMatch[2].trim();
      const id = slugify(rawText);
      toc.push({ level, text: rawText, id });
      out.push(`<h${level} id="${id}" class="heading-anchor" tabindex="-1"><a href="#${id}" class="anchor-link">#</a>${renderInline(rawText)}</h${level}>`);
      continue;
    }

    // 引用块
    if (line.startsWith('>')) {
      const quoteText = line.replace(/^>\s?/, '');
      out.push(`<blockquote><p>${renderInline(quoteText)}</p></blockquote>`);
      continue;
    }

    // 无序列表
    if (/^\s*[-*+]\s+/.test(line)) {
      const indent = line.match(/^(\s*)/)[1].length;
      let text = line.replace(/^\s*[-*+]\s+/, '');
      // 任务列表勾选态
      if (text.startsWith('[ ] ')) {
        text = `<input type="checkbox" disabled /> ` + text.slice(4);
      } else if (text.startsWith('[x] ') || text.startsWith('[X] ')) {
        text = `<input type="checkbox" checked disabled /> ` + text.slice(4);
      }
      out.push(`<li class="indent-${indent}">${renderInline(text)}</li>`);
      continue;
    }

    // 有序列表
    if (/^\s*\d+\.\s+/.test(line)) {
      const text = line.replace(/^\s*\d+\.\s+/, '');
      out.push(`<li class="numbered">${renderInline(text)}</li>`);
      continue;
    }

    // 普通段落
    out.push(`<p>${renderInline(line)}</p>`);
  }

  if (inTable) flushTable();
  if (inCode) flushCode();

  return { html: out.join('\n'), toc };
}

function renderInline(text) {
  let s = text;
  // 保护行内代码
  const inlineCodes = [];
  s = s.replace(/`([^`]+)`/g, (m, code) => {
    const placeholder = `__INLINE_CODE_${inlineCodes.length}__`;
    inlineCodes.push(`<code>${escapeHtml(code)}</code>`);
    return placeholder;
  });

  // 链接与图片：页内锚点留在当前页面，只有外部链接才新开标签页。
  s = s.replace(/!\[(.*?)\]\((.*?)\)/g, '<img alt="$1" src="$2" />');
  s = s.replace(/\[(.*?)\]\((.*?)\)/g, (_match, label, href) => {
    const externalAttrs = href.startsWith('#') ? '' : ' target="_blank" rel="noopener noreferrer"';
    return `<a href="${href}"${externalAttrs}>${label}</a>`;
  });

  // 加粗 & 斜体
  s = s.replace(/\*\*\*(.*?)\*\*\*/g, '<strong><em>$1</em></strong>');
  s = s.replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/\*(.*?)\*/g, '<em>$1</em>');

  // 恢复行内代码
  inlineCodes.forEach((codeHtml, idx) => {
    s = s.replace(`__INLINE_CODE_${idx}__`, codeHtml);
  });

  return s;
}

const { html, toc } = renderMarkdown(md);

// 按标题层级构建嵌套目录，保留完整的 H1–H4 阅读路径。
function renderToc(items) {
  const roots = [];
  const stack = [];

  for (const item of items) {
    if (item.level > 4) continue;
    const node = { ...item, children: [] };
    while (stack.length && stack.at(-1).level >= node.level) stack.pop();
    if (stack.length) {
      stack.at(-1).children.push(node);
    } else {
      roots.push(node);
    }
    stack.push(node);
  }

  function renderList(nodes) {
    let listHtml = '<ul class="toc-list">';
    for (const node of nodes) {
      listHtml += `<li class="toc-item toc-h${node.level}"><a href="#${node.id}">${escapeHtml(node.text)}</a>`;
      if (node.children.length) listHtml += renderList(node.children);
      listHtml += '</li>';
    }
    return listHtml + '</ul>';
  }

  return renderList(roots);
}

const tocHtml = renderToc(toc);

const template = `<!DOCTYPE html>
<html lang="zh-CN" data-theme="light">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>AI-Native 软件工程工作流与治理引擎完全手册 · Agentic Flow Kit</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Fira+Code:wght@400;500;600&family=Inter:wght@400;500;600;700;800&family=Noto+Sans+SC:wght@400;500;700&display=swap" rel="stylesheet">
<!-- Mermaid CDN -->
<script src="https://cdn.jsdelivr.net/npm/mermaid@10/dist/mermaid.min.js"></script>
<style>
:root {
  --bg-primary: #ffffff;
  --bg-secondary: #f8fafc;
  --bg-sidebar: #f1f5f9;
  --bg-code: #0f172a;
  --border-color: #e2e8f0;
  --text-primary: #0f172a;
  --text-secondary: #475569;
  --text-muted: #94a3b8;
  --accent: #2563eb;
  --accent-hover: #1d4ed8;
  --accent-light: #eff6ff;
  --success: #16a34a;
  --warning: #d97706;
  --danger: #dc2626;
  --shadow-sm: 0 1px 2px 0 rgb(0 0 0 / 0.05);
  --shadow-md: 0 4px 6px -1px rgb(0 0 0 / 0.1), 0 2px 4px -2px rgb(0 0 0 / 0.1);
  --shadow-lg: 0 10px 15px -3px rgb(0 0 0 / 0.1), 0 4px 6px -4px rgb(0 0 0 / 0.1);
  --sidebar-width: 290px;
}

[data-theme="dark"] {
  --bg-primary: #0b0f19;
  --bg-secondary: #111827;
  --bg-sidebar: #0f172a;
  --bg-code: #030712;
  --border-color: #1f2937;
  --text-primary: #f9fafb;
  --text-secondary: #9ca3af;
  --text-muted: #6b7280;
  --accent: #3b82f6;
  --accent-hover: #60a5fa;
  --accent-light: #1e293b;
  --shadow-sm: 0 1px 2px 0 rgb(0 0 0 / 0.5);
  --shadow-md: 0 4px 6px -1px rgb(0 0 0 / 0.5);
}

* { box-sizing: border-box; margin: 0; padding: 0; }
@media (prefers-reduced-motion: no-preference) {
  html { scroll-behavior: smooth; }
}
body {
  font-family: 'Inter', 'Noto Sans SC', system-ui, -apple-system, sans-serif;
  background-color: var(--bg-primary);
  color: var(--text-primary);
  line-height: 1.7;
  display: flex;
  min-height: 100vh;
}

/* 顶部导航条 */
.top-nav {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  height: 60px;
  background-color: var(--bg-primary);
  border-bottom: 1px solid var(--border-color);
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 24px;
  z-index: 100;
  backdrop-filter: blur(8px);
}

.brand {
  display: flex;
  align-items: center;
  gap: 10px;
  font-weight: 700;
  font-size: 1.05rem;
  color: var(--text-primary);
  text-decoration: none;
}
.brand-badge {
  background: linear-gradient(135deg, #2563eb, #7c3aed);
  color: white;
  padding: 2px 8px;
  border-radius: 6px;
  font-size: 0.75rem;
  font-weight: 600;
}

.nav-actions {
  display: flex;
  align-items: center;
  gap: 12px;
}

.btn-icon {
  background: var(--bg-secondary);
  border: 1px solid var(--border-color);
  color: var(--text-primary);
  padding: 8px 12px;
  border-radius: 8px;
  cursor: pointer;
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 0.85rem;
  font-weight: 500;
  transition: all 0.2s;
}
.btn-icon:hover {
  background: var(--accent-light);
  border-color: var(--accent);
}

/* 侧边栏 */
.sidebar {
  position: fixed;
  top: 60px;
  bottom: 0;
  left: 0;
  width: var(--sidebar-width);
  background-color: var(--bg-sidebar);
  border-right: 1px solid var(--border-color);
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  scrollbar-color: var(--border-color) transparent;
  padding: 20px 14px 32px;
  z-index: 90;
}
.sidebar:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}
.sidebar-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 12px;
  padding-left: 8px;
}
.sidebar-title {
  font-size: 0.75rem;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--text-secondary);
  font-weight: 700;
}
.sidebar-close {
  display: none;
  align-items: center;
  justify-content: center;
  inline-size: 32px;
  block-size: 32px;
  border: 1px solid var(--border-color);
  border-radius: 8px;
  background: var(--bg-primary);
  color: var(--text-primary);
  font-size: 1.25rem;
  line-height: 1;
  cursor: pointer;
}
.sidebar-close:hover {
  background: var(--accent-light);
  color: var(--accent);
}
.toc-list {
  list-style: none;
}
.toc-list .toc-list {
  margin-left: 10px;
  padding-left: 10px;
  border-left: 1px solid var(--border-color);
}
.toc-item {
  margin-bottom: 2px;
}
.toc-item > a {
  position: relative;
  display: block;
  min-block-size: 32px;
  padding: 7px 10px 7px 14px;
  color: var(--text-secondary);
  text-decoration: none;
  font-size: 0.85rem;
  border-radius: 6px;
  transition: background-color 0.15s, color 0.15s;
  line-height: 1.4;
  overflow-wrap: anywhere;
}
.toc-item > a::before {
  content: "";
  position: absolute;
  left: 3px;
  inset-block-start: 50%;
  block-size: 0;
  inline-size: 3px;
  border-radius: 999px;
  background: currentColor;
  transform: translateY(-50%);
  transition: block-size 0.15s;
}
.toc-item > a:hover {
  background-color: var(--accent-light);
  color: var(--accent);
  text-decoration: none;
}
.toc-item > a:focus-visible,
.sidebar-close:focus-visible,
.menu-toggle:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.toc-item.active > a,
.toc-item > a.is-active {
  background-color: var(--accent-light);
  color: var(--accent);
  font-weight: 600;
}
.toc-item.active > a::before,
.toc-item > a.is-active::before {
  block-size: 1.1em;
}
.toc-item.in-current-path > a { color: var(--accent); }
.toc-h1 { margin-top: 12px; }
.toc-h1:first-child { margin-top: 0; }
.toc-h1 > a { font-weight: 600; font-size: 0.9rem; }
.toc-h2 > a { font-size: 0.84rem; }
.toc-h3 > a,
.toc-h4 > a { font-size: 0.79rem; }
.sidebar-backdrop { display: none; }

@media (pointer: coarse) {
  .toc-item > a { min-block-size: 40px; }
}

/* 内容主体 */
.main-wrapper {
  margin-left: var(--sidebar-width);
  margin-top: 60px;
  flex: 1;
  max-width: calc(100vw - var(--sidebar-width));
  padding: 48px 60px 100px;
}
.article-content {
  max-width: 960px;
  margin: 0 auto;
}

/* 标题样式 */
h1, h2, h3, h4 {
  color: var(--text-primary);
  font-weight: 700;
  line-height: 1.3;
  position: relative;
  scroll-margin-top: 84px;
}
h1 { font-size: 2.2rem; margin-bottom: 1.2rem; padding-bottom: 0.8rem; border-bottom: 2px solid var(--border-color); }
h2 { font-size: 1.55rem; margin-top: 2.8rem; margin-bottom: 1rem; padding-bottom: 0.4rem; border-bottom: 1px solid var(--border-color); }
h3 { font-size: 1.25rem; margin-top: 2rem; margin-bottom: 0.8rem; }
h4 { font-size: 1.05rem; margin-top: 1.5rem; margin-bottom: 0.6rem; }

.heading-anchor:hover .anchor-link { opacity: 1; }
.anchor-link {
  position: absolute;
  left: -24px;
  opacity: 0;
  color: var(--accent);
  text-decoration: none;
  font-weight: 400;
  transition: opacity 0.2s;
}

p { margin-bottom: 1.15rem; color: var(--text-secondary); }
strong { color: var(--text-primary); }
hr { border: none; border-top: 1px solid var(--border-color); margin: 2.5rem 0; }

a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }

/* 引用块 */
blockquote {
  border-left: 4px solid var(--accent);
  background-color: var(--bg-secondary);
  padding: 12px 18px;
  margin-bottom: 1.2rem;
  border-radius: 0 8px 8px 0;
  color: var(--text-secondary);
  font-style: italic;
}
blockquote p { margin-bottom: 0; }

/* 列表 */
li {
  color: var(--text-secondary);
  margin-bottom: 0.45rem;
  list-style-position: inside;
}
li.indent-2 { margin-left: 20px; }
li.indent-4 { margin-left: 40px; }
li input[type="checkbox"] { margin-right: 8px; vertical-align: middle; }

/* 表格 */
.table-container {
  overflow-x: auto;
  margin: 1.5rem 0;
  border-radius: 8px;
  border: 1px solid var(--border-color);
  box-shadow: var(--shadow-sm);
}
table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.88rem;
  text-align: left;
}
th {
  background-color: var(--bg-secondary);
  color: var(--text-primary);
  font-weight: 600;
  padding: 12px 16px;
  border-bottom: 1px solid var(--border-color);
}
td {
  padding: 11px 16px;
  border-bottom: 1px solid var(--border-color);
  color: var(--text-secondary);
}
tr:last-child td { border-bottom: none; }
tr:hover td { background-color: var(--accent-light); }

/* 代码块 */
code {
  font-family: 'Fira Code', Consolas, Monaco, monospace;
  font-size: 0.88em;
  padding: 2px 6px;
  border-radius: 4px;
  background-color: var(--bg-secondary);
  color: #d946ef;
  border: 1px solid var(--border-color);
}
[data-theme="dark"] code { color: #f472b6; }

.code-block-wrapper {
  background-color: var(--bg-code);
  border-radius: 10px;
  margin: 1.5rem 0;
  overflow: hidden;
  box-shadow: var(--shadow-md);
  border: 1px solid var(--border-color);
}
.code-block-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 8px 16px;
  background: rgba(255, 255, 255, 0.05);
  border-bottom: 1px solid rgba(255, 255, 255, 0.1);
}
.code-lang-tag {
  font-size: 0.72rem;
  font-weight: 700;
  color: #94a3b8;
  letter-spacing: 0.05em;
}
.copy-btn {
  background: transparent;
  border: 1px solid rgba(255, 255, 255, 0.2);
  color: #cbd5e1;
  padding: 4px 10px;
  border-radius: 6px;
  font-size: 0.75rem;
  cursor: pointer;
  display: flex;
  align-items: center;
  gap: 5px;
  transition: all 0.2s;
}
.copy-btn:hover {
  background: rgba(255, 255, 255, 0.1);
  color: #fff;
}

.code-block-wrapper pre {
  padding: 16px;
  overflow-x: auto;
  line-height: 1.6;
}
.code-block-wrapper code {
  background-color: transparent !important;
  color: #e2e8f0 !important;
  border: none !important;
  padding: 0;
  font-size: 0.86rem;
  display: block;
}

/* Mermaid 容器：保留图表原始尺寸，宽图在容器内横向滚动。 */
.mermaid-box {
  background-color: var(--bg-secondary);
  border: 1px solid var(--border-color);
  border-radius: 10px;
  margin: 1.8rem 0;
  overflow: hidden;
  box-shadow: var(--shadow-sm);
}
.mermaid-scroll {
  overflow-x: auto;
  overscroll-behavior-inline: contain;
  scrollbar-width: thin;
  scrollbar-color: var(--text-muted) transparent;
  padding: 24px;
}
.mermaid-scroll:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}
.mermaid-scroll .mermaid {
  display: block;
  width: max-content;
  min-width: 100%;
}
.mermaid-scroll > svg,
.mermaid-scroll .mermaid svg {
  display: block;
  max-width: none !important;
  height: auto;
  margin-inline: auto;
}
.mermaid-box figcaption {
  padding: 8px 16px;
  border-top: 1px solid var(--border-color);
  background: var(--bg-primary);
  color: var(--text-secondary);
  font-size: 0.75rem;
}

/* 响应式适配 */
@media (max-width: 1024px) {
  .sidebar {
    width: min(var(--sidebar-width), calc(100vw - 48px));
    transform: translateX(-100%);
    visibility: hidden;
    transition: transform 0.25s ease, visibility 0.25s;
    box-shadow: var(--shadow-lg);
  }
  .sidebar.open { transform: translateX(0); visibility: visible; }
  .sidebar-close { display: inline-flex; }
  .sidebar-backdrop {
    display: block;
    position: fixed;
    inset: 60px 0 0;
    border: 0;
    background: rgb(15 23 42 / 0.45);
    z-index: 80;
  }
  .sidebar-backdrop[hidden] { display: none; }
  body.nav-open { overflow: hidden; }
  .main-wrapper { margin-left: 0; max-width: 100vw; padding: 32px 24px 80px; }
  .menu-toggle { display: flex !important; }
}

.menu-toggle {
  display: none;
}

@media print {
  .top-nav, .sidebar, .sidebar-backdrop, .copy-btn { display: none !important; }
  .main-wrapper { margin-left: 0 !important; padding: 0 !important; }
}
</style>
</head>
<body>

<header class="top-nav">
  <div style="display:flex;align-items:center;gap:12px;">
    <button class="btn-icon menu-toggle" id="menu-toggle" type="button" onclick="toggleSidebar()" aria-expanded="false" aria-controls="sidebar" title="展开目录">☰ 目录</button>
    <a href="#" class="brand">
      <span>🛡️ Agentic Flow Kit</span>
      <span class="brand-badge">Engine Handbook</span>
    </a>
  </div>
  <div class="nav-actions">
    <button class="btn-icon" onclick="window.print()" title="打印或保存为 PDF">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 6 2 18 2 18 9"></polyline><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"></path><rect x="6" y="14" width="12" height="8"></rect></svg>
      <span>打印/PDF</span>
    </button>
    <button class="btn-icon" onclick="toggleTheme()" title="切换亮暗色模式">
      <span id="theme-icon">🌙</span>
      <span id="theme-text">暗色</span>
    </button>
  </div>
</header>

<button class="sidebar-backdrop" id="sidebar-backdrop" type="button" tabindex="-1" aria-label="关闭目录" hidden onclick="closeSidebar()"></button>

<aside class="sidebar" id="sidebar" aria-labelledby="sidebar-title" tabindex="0">
  <div class="sidebar-header">
    <div class="sidebar-title" id="sidebar-title">手册目录</div>
    <button class="sidebar-close" id="sidebar-close" type="button" aria-label="关闭目录" onclick="closeSidebar()">×</button>
  </div>
  <nav class="toc" aria-label="手册目录">${tocHtml}</nav>
</aside>

<main class="main-wrapper">
  <article class="article-content">
    ${html}
  </article>
</main>

<script>
// 初始化 Mermaid
mermaid.initialize({
  startOnLoad: true,
  theme: document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'default',
  securityLevel: 'loose',
  flowchart: { useMaxWidth: false, htmlLabels: true, curve: 'basis' },
  themeVariables: { fontSize: '16px' }
});

// 主题切换
function toggleTheme() {
  const current = document.documentElement.getAttribute('data-theme');
  const next = current === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  localStorage.setItem('handbook-theme', next);
  document.getElementById('theme-icon').textContent = next === 'dark' ? '☀️' : '🌙';
  document.getElementById('theme-text').textContent = next === 'dark' ? '亮色' : '暗色';
}

const savedTheme = localStorage.getItem('handbook-theme');
if (savedTheme) {
  document.documentElement.setAttribute('data-theme', savedTheme);
  document.getElementById('theme-icon').textContent = savedTheme === 'dark' ? '☀️' : '🌙';
  document.getElementById('theme-text').textContent = savedTheme === 'dark' ? '亮色' : '暗色';
}

// 侧边栏：桌面常驻，窄屏作为可关闭、可管理焦点的抽屉。
const sidebar = document.getElementById('sidebar');
const menuToggle = document.getElementById('menu-toggle');
const sidebarClose = document.getElementById('sidebar-close');
const sidebarBackdrop = document.getElementById('sidebar-backdrop');
const mobileSidebarQuery = window.matchMedia('(max-width: 1024px)');
let sidebarOpen = false;

function syncSidebarMode() {
  if (!mobileSidebarQuery.matches) {
    sidebarOpen = false;
    sidebar.classList.remove('open');
    sidebarBackdrop.hidden = true;
    document.body.classList.remove('nav-open');
    sidebar.removeAttribute('inert');
    sidebar.removeAttribute('role');
    sidebar.removeAttribute('aria-modal');
    menuToggle.setAttribute('aria-expanded', 'false');
    document.querySelector('.top-nav').inert = false;
    document.querySelector('main').inert = false;
    return;
  }

  if (!sidebarOpen) {
    sidebar.setAttribute('inert', '');
    sidebar.removeAttribute('role');
    sidebar.removeAttribute('aria-modal');
  }
}

function setSidebarOpen(open, restoreFocus = true) {
  if (!mobileSidebarQuery.matches) open = false;
  sidebarOpen = open;
  sidebar.classList.toggle('open', open);
  sidebarBackdrop.hidden = !open;
  menuToggle.setAttribute('aria-expanded', String(open));
  document.body.classList.toggle('nav-open', open);

  const topNav = document.querySelector('.top-nav');
  const main = document.querySelector('main');
  if (open) {
    sidebar.removeAttribute('inert');
    sidebar.setAttribute('role', 'dialog');
    sidebar.setAttribute('aria-modal', 'true');
    topNav.inert = true;
    main.inert = true;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => sidebarClose.focus({ preventScroll: true }));
    });
  } else {
    sidebar.removeAttribute('role');
    sidebar.removeAttribute('aria-modal');
    topNav.inert = false;
    main.inert = false;
    if (mobileSidebarQuery.matches) sidebar.setAttribute('inert', '');
    if (restoreFocus && mobileSidebarQuery.matches) menuToggle.focus({ preventScroll: true });
  }
}

function toggleSidebar() {
  setSidebarOpen(!sidebarOpen);
}

function closeSidebar() {
  if (sidebarOpen) setSidebarOpen(false);
}

mobileSidebarQuery.addEventListener('change', syncSidebarMode);
syncSidebarMode();

document.addEventListener('keydown', (event) => {
  if (!sidebarOpen) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    closeSidebar();
    return;
  }
  if (event.key !== 'Tab') return;

  const focusable = [...sidebar.querySelectorAll('a[href], button:not([disabled])')];
  const first = focusable[0];
  const last = focusable.at(-1);
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
});

// 复制代码
function copyCode(btn) {
  const code = btn.closest('.code-block-wrapper').querySelector('code').innerText;
  navigator.clipboard.writeText(code).then(() => {
    const textSpan = btn.querySelector('span');
    const originalText = textSpan.textContent;
    textSpan.textContent = '已复制!';
    btn.style.color = '#4ade80';
    setTimeout(() => {
      textSpan.textContent = originalText;
      btn.style.color = '';
    }, 2000);
  });
}

// 目录滚动联动：IntersectionObserver 处理连续滚动，scrollend 几何校正处理边界与跳转。
const headings = [...document.querySelectorAll('.heading-anchor')];
const tocLinks = [...document.querySelectorAll('.toc-item > a')];
const tocItems = [...document.querySelectorAll('.toc-item')];
let activeHeadingId = '';

function revealTocLink(link) {
  if (mobileSidebarQuery.matches && !sidebarOpen) return;
  const sidebarRect = sidebar.getBoundingClientRect();
  const linkRect = link.getBoundingClientRect();
  const topLimit = sidebarRect.top + 16;
  const bottomLimit = sidebarRect.bottom - 16;
  let delta = 0;
  if (linkRect.top < topLimit) delta = linkRect.top - topLimit;
  if (linkRect.bottom > bottomLimit) delta = linkRect.bottom - bottomLimit;
  if (delta) sidebar.scrollTo({ top: sidebar.scrollTop + delta, behavior: 'auto' });
}

function setActiveHeading(id) {
  const activeLink = tocLinks.find((link) => link.getAttribute('href') === '#' + id);
  if (!activeLink || id === activeHeadingId) return;
  activeHeadingId = id;

  tocItems.forEach((item) => item.classList.remove('active', 'in-current-path'));
  tocLinks.forEach((link) => {
    const isActive = link === activeLink;
    link.classList.toggle('is-active', isActive);
    if (isActive) {
      link.setAttribute('aria-current', 'true');
    } else {
      link.removeAttribute('aria-current');
    }
  });

  activeLink.parentElement.classList.add('active');
  let list = activeLink.parentElement.parentElement;
  while (list?.classList.contains('toc-list')) {
    const parentItem = list.parentElement;
    if (!parentItem?.classList.contains('toc-item')) break;
    parentItem.classList.add('in-current-path');
    list = parentItem.parentElement;
  }
  revealTocLink(activeLink);
}

function syncFromGeometry() {
  if (!headings.length) return;
  const offset = Math.min(120, window.innerHeight * 0.2);
  let current = headings[0];
  for (const heading of headings) {
    if (heading.getBoundingClientRect().top <= offset) current = heading;
    else break;
  }
  if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2) {
    current = headings.at(-1);
  }
  setActiveHeading(current.id);
}

const headingObserver = new IntersectionObserver(() => {
  syncFromGeometry();
}, { rootMargin: '-96px 0px -55% 0px', threshold: 0 });
headings.forEach((heading) => headingObserver.observe(heading));
document.addEventListener('scrollend', syncFromGeometry, { passive: true });
syncFromGeometry();

tocLinks.forEach((link) => {
  link.addEventListener('click', (event) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const id = link.getAttribute('href').slice(1);
    const target = document.getElementById(id);
    setActiveHeading(id);
    if (target) requestAnimationFrame(() => target.focus({ preventScroll: true }));
    closeSidebar();
  });
});

function headingIdFromHash() {
  try {
    return decodeURIComponent(window.location.hash.slice(1));
  } catch {
    return window.location.hash.slice(1);
  }
}

window.addEventListener('hashchange', () => {
  const id = headingIdFromHash();
  if (document.getElementById(id)) setActiveHeading(id);
});

const initialHeadingId = headingIdFromHash();
if (document.getElementById(initialHeadingId)) {
  setActiveHeading(initialHeadingId);
} else {
  syncFromGeometry();
}
window.addEventListener('load', syncFromGeometry, { once: true });
</script>

</body>
</html>`;

fs.writeFileSync(outPath, template, 'utf8');
console.log('✅ HTML 手册生成完成: ' + outPath);
