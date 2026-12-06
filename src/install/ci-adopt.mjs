import { sha256Text } from './manifest.mjs';

export const CI_BLOCK_BEGIN = '# >>> agentic-flow-kit CI';
export const CI_BLOCK_END = '# <<< agentic-flow-kit CI';

function normalize(text) {
  return String(text || '').replace(/\r\n/g, '\n');
}

function trimTrailingBlankAndComments(lines) {
  let end = lines.length;
  while (end > 0 && (!lines[end - 1].trim() || /^\s*#/.test(lines[end - 1]))) end -= 1;
  return lines.slice(0, end);
}

function extractGithubJob(text) {
  const lines = normalize(text).split('\n');
  const start = lines.findIndex((line) => /^  verify:\s*$/.test(line));
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && !/^  [A-Za-z0-9_-]+:\s*$/.test(lines[end])) end += 1;
  const job = trimTrailingBlankAndComments(lines.slice(start, end));
  job[0] = '  flow-kit-gates:';
  return job.join('\n');
}

function extractAzureSteps(text) {
  const lines = normalize(text).split('\n');
  const start = lines.findIndex((line) => /^steps:\s*$/.test(line));
  if (start < 0) return null;
  return trimTrailingBlankAndComments(lines.slice(start + 1)).join('\n');
}

function gitlabStage(existing) {
  const lines = normalize(existing).split('\n');
  const start = lines.findIndex((line) => /^stages:\s*$/.test(line));
  const stages = [];
  if (start >= 0) {
    for (let i = start + 1; i < lines.length; i += 1) {
      const line = lines[i];
      if (line.trim() && !/^\s/.test(line)) break;
      const match = line.match(/^\s*-\s*([A-Za-z0-9_.-]+)\s*$/);
      if (match) stages.push(match[1]);
    }
  }
  if (stages.includes('verify')) return 'verify';
  if (stages.includes('test')) return 'test';
  return stages[0] || 'test';
}

function extractGitlabJob(text, existing) {
  const lines = normalize(text).split('\n');
  const start = lines.findIndex((line) => /^ai-native-gates:\s*$/.test(line));
  if (start < 0) return null;
  const job = lines.slice(start);
  job[0] = 'flow-kit-gates:';
  const stage = gitlabStage(existing);
  return job.map((line) => /^  stage:\s*verify\s*$/.test(line) ? `  stage: ${stage}` : line).join('\n').trimEnd();
}

export function renderCiBlock(platform, templateText, existingText = '') {
  let content = null;
  if (platform === 'github') content = extractGithubJob(templateText);
  else if (platform === 'azure') content = extractAzureSteps(templateText);
  else if (platform === 'gitlab') content = extractGitlabJob(templateText, existingText);
  if (!content) return null;
  return {
    begin: CI_BLOCK_BEGIN,
    end: CI_BLOCK_END,
    block: `${CI_BLOCK_BEGIN}\n${content}\n${CI_BLOCK_END}\n`,
  };
}

function topLevelKeyAfter(lines, key) {
  const start = lines.findIndex((line) => new RegExp(`^${key}:\\s*$`).test(line));
  if (start < 0) return -1;
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() && !/^\s/.test(line) && !/^\s*#/.test(line)) return i;
  }
  return lines.length;
}

function markerIndices(lines, marker) {
  return lines.flatMap((line, index) => line === marker ? [index] : []);
}

function replaceMarkedBlock(text, block, begin, end) {
  const lines = normalize(text).split('\n');
  const begins = markerIndices(lines, begin);
  const ends = markerIndices(lines, end);
  if (begins.length !== 1 || ends.length !== 1 || ends[0] <= begins[0]) return null;
  return [
    ...lines.slice(0, begins[0]),
    ...block.trimEnd().split('\n'),
    ...lines.slice(ends[0] + 1),
  ].join('\n');
}

export function mergeCiFile({ platform, existing = '', templateText }) {
  const rendered = renderCiBlock(platform, templateText, existing);
  if (!rendered) return { status: 'conflict', reason: 'template-block-missing' };
  const { begin, end, block } = rendered;
  const normalized = normalize(existing);
  const lines = normalized.split('\n');
  const begins = markerIndices(lines, begin);
  const ends = markerIndices(lines, end);
  if (begins.length !== ends.length || begins.length > 1) return { status: 'conflict', reason: 'marker-pair-invalid' };

  if (begins.length === 1) {
    const replaced = replaceMarkedBlock(normalized, block, begin, end);
    if (replaced === null) return { status: 'conflict', reason: 'marker-pair-invalid' };
    return {
      status: replaced === normalized ? 'unchanged' : 'merged',
      text: replaced,
      blockHash: sha256Text(block),
    };
  }

  if (platform === 'github' && /^  flow-kit-gates:\s*$/m.test(normalized)) {
    return { status: 'conflict', reason: 'job-name-conflict' };
  }
  if (platform === 'gitlab' && /^flow-kit-gates:\s*$/m.test(normalized)) {
    return { status: 'conflict', reason: 'job-name-conflict' };
  }

  let insertAt;
  if (platform === 'github') {
    if (!/^jobs:\s*$/m.test(normalized)) return { status: 'conflict', reason: 'jobs-key-missing' };
    insertAt = topLevelKeyAfter(lines, 'jobs');
  } else if (platform === 'azure') {
    if (!/^steps:\s*$/m.test(normalized)) return { status: 'conflict', reason: 'root-steps-required' };
    insertAt = topLevelKeyAfter(lines, 'steps');
  } else {
    insertAt = lines.length;
  }

  const before = lines.slice(0, insertAt).join('\n').replace(/\n+$/, '');
  const after = lines.slice(insertAt).join('\n').replace(/^\n+/, '');
  const merged = `${before}${before ? '\n\n' : ''}${block.trimEnd()}${after ? `\n\n${after}` : ''}\n`;
  return { status: 'merged', text: merged, blockHash: sha256Text(block) };
}

export function stripCiBlock(text) {
  const normalized = normalize(text);
  const lines = normalized.split('\n');
  const begins = markerIndices(lines, CI_BLOCK_BEGIN);
  const ends = markerIndices(lines, CI_BLOCK_END);
  if (begins.length !== 1 || ends.length !== 1 || ends[0] <= begins[0]) return normalized;
  let start = begins[0];
  if (start > 0 && lines[start - 1] === '') start -= 1;
  let stop = ends[0] + 1;
  if (stop < lines.length && lines[stop] === '') stop += 1;
  return [...lines.slice(0, start), ...lines.slice(stop)].join('\n');
}
