import fs from 'node:fs';
import path from 'node:path';
import { flag } from '../cli/args.mjs';
import { PACKAGED_DOCS } from '../install/packs.mjs';
import { KIT_ROOT } from '../install/runtime-paths.mjs';
import { parseDirectives } from '../render/tokens.mjs';

function resolveDocPath(doc, lang) {
  // source:'kit' = 包仓自带文档（docs/），不随安装落盘，也没有语言覆盖镜像。
  if (doc.source === 'kit') return path.join(KIT_ROOT, doc.rel);
  if (lang && lang !== 'zh-CN') {
    const override = path.join(KIT_ROOT, 'locales', lang, 'overrides', doc.rel);
    if (fs.existsSync(override)) return override;
  }
  return path.join(KIT_ROOT, 'templates', 'engine', doc.rel);
}

// 文档是无安装语境的参考：只剥掉条件标记行、保留块内内容，不按档位/能力包裁剪。
function stripDirectiveMarkers(text) {
  const { ranges } = parseDirectives(text);
  if (!ranges.length) return text;
  const markerLines = new Set();
  for (const range of ranges) {
    markerLines.add(range.start - 1);
    markerLines.add(range.end - 1);
  }
  return text.split('\n').filter((_, i) => !markerLines.has(i)).join('\n');
}

function findTopic(query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return null;
  return PACKAGED_DOCS.find((doc) => {
    const base = path.basename(doc.rel, '.md').toLowerCase();
    return doc.id.toLowerCase() === q || base === q || doc.rel.toLowerCase() === q;
  }) || null;
}

export async function docsCommand({ args, t, lang }) {
  const asJson = flag(args, 'json');
  const sub = args._[1] || 'list';

  if (sub === 'list' || sub === '--list') {
    const items = PACKAGED_DOCS.map((doc) => ({
      id: doc.id,
      path: doc.rel,
      description: lang === 'en' ? doc.en : doc.zh,
    }));
    if (asJson) {
      console.log(JSON.stringify({ docs: items }, null, 2));
      return 0;
    }
    console.log(t('docs.header'));
    for (const item of items) {
      console.log(`  ${item.id.padEnd(16)} ${item.description} (${item.path})`);
    }
    console.log('');
    console.log(t('docs.hint'));
    return 0;
  }

  const doc = findTopic(sub);
  if (!doc) {
    const err = new Error(t('docs.unknownTopic', {
      topic: sub,
      topics: PACKAGED_DOCS.map((d) => d.id).join(', '),
    }));
    err.code = 'BAD_ARGS';
    throw err;
  }

  const abs = resolveDocPath(doc, lang);
  const content = stripDirectiveMarkers(fs.readFileSync(abs, 'utf8'));
  if (asJson) {
    console.log(JSON.stringify({
      topic: doc.id,
      path: doc.rel,
      description: lang === 'en' ? doc.en : doc.zh,
      content,
    }, null, 2));
  } else {
    process.stdout.write(content.endsWith('\n') ? content : `${content}\n`);
  }
  return 0;
}
