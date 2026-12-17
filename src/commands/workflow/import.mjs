import fs from 'node:fs';
import path from 'node:path';
import { flag } from '../../cli/args.mjs';
import { parseRequirementSource, renderImportedWorkflowDoc } from '../../workflow/requirement-importer.mjs';

function resolveDefaultModule(target, parsed) {
  if (parsed?.suggestedModule) return parsed.suggestedModule;
  const modFile = path.join(target, '.agents', 'config', 'workflow-modules.txt');
  if (fs.existsSync(modFile)) {
    try {
      const lines = fs.readFileSync(modFile, 'utf8')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#'));
      if (lines.length > 0) return lines[0];
    } catch {
      /* 首行提取失败回退默认 pipeline 模块 */
    }
  }
  return 'pipeline';
}

export async function importCommand(ctx) {
  const { args, t, effectiveLang, positionalAfterSub, target, isJson } = ctx;

  const rawFile = positionalAfterSub[0] || args.file;
  if (!rawFile || typeof rawFile !== 'string' || !rawFile.trim()) {
    const err = new Error(t('workflow.importMissingFile'));
    err.code = 'BAD_ARGS';
    throw err;
  }

  let srcAbs = path.resolve(rawFile.trim());
  if (!fs.existsSync(srcAbs)) {
    const alt = path.resolve(target, rawFile.trim());
    if (fs.existsSync(alt)) srcAbs = alt;
  }
  if (!fs.existsSync(srcAbs)) {
    const err = new Error(t('error.fileNotFound', { file: rawFile }));
    err.code = 'FILE_NOT_FOUND';
    throw err;
  }

  const rawText = fs.readFileSync(srcAbs, 'utf8');
  const format = args.format ? String(args.format) : 'auto';
  const parsed = parseRequirementSource(rawText, { fileName: path.basename(srcAbs), format });

  const topic = String(args.topic || parsed.topic).trim();
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(topic)) {
    const err = new Error(t('error.workflowNewInvalidTopic', { topic }));
    err.code = 'BAD_ARGS';
    throw err;
  }

  const level = String(args.level || parsed.suggestedLevel || 'L1').toUpperCase();
  if (!['L0', 'L1', 'L2', 'L3'].includes(level)) {
    const err = new Error(t('error.workflowNewInvalidLevel', { level }));
    err.code = 'BAD_ARGS';
    throw err;
  }

  const type = String(args.type || ((level === 'L0' || level === 'L1') ? 'plan' : 'intent')).toLowerCase();
  if (type !== 'plan' && type !== 'intent') {
    const err = new Error(t('error.workflowNewInvalidType', { type }));
    err.code = 'BAD_ARGS';
    throw err;
  }

  const moduleName = String(args.module || resolveDefaultModule(target, parsed)).trim();
  if (!/^[a-z0-9][a-z0-9._/-]*$/i.test(moduleName)) {
    const err = new Error(t('error.workflowNewInvalidModule', { module: moduleName }));
    err.code = 'BAD_ARGS';
    throw err;
  }
  const today = new Date().toISOString().slice(0, 10);
  const dirName = type === 'plan' ? 'plans' : 'intents';
  const relPath = `workflow/${dirName}/${today}-${topic}.md`;
  const absPath = path.join(target, 'workflow', dirName, `${today}-${topic}.md`);

  const force = flag(args, 'force');
  const dryRun = flag(args, 'dry-run');

  if (fs.existsSync(absPath) && !force && !dryRun) {
    const err = new Error(t('error.workflowNewFileExists', { file: relPath }));
    err.code = 'FILE_EXISTS';
    throw err;
  }

  const content = renderImportedWorkflowDoc({
    parsed,
    type,
    level,
    moduleName,
    topic,
    date: today,
    lang: effectiveLang,
  });

  if (dryRun) {
    if (isJson) {
      console.log(JSON.stringify({
        ok: true,
        dryRun: true,
        file: relPath,
        absolutePath: absPath,
        type,
        level,
        module: moduleName,
        topic,
        sourceFormat: parsed.sourceFormat,
        content,
      }, null, 2));
      return 0;
    }
    console.log(t('workflow.importDryRun', { file: relPath, type, level, source: parsed.sourceFormat }));
    console.log('\n' + content);
    return 0;
  }

  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, content, 'utf8');

  if (isJson) {
    console.log(JSON.stringify({
      ok: true,
      dryRun: false,
      file: relPath,
      absolutePath: absPath,
      type,
      level,
      module: moduleName,
      topic,
      sourceFormat: parsed.sourceFormat,
    }, null, 2));
    return 0;
  }

  console.log(t('workflow.importCreated', { file: relPath, type, level, source: parsed.sourceFormat }));
  return 0;
}
