// 探针层共享的「资产触碰」判定原语（单源）：哪些文件变更会触发对应治理探针，
// 以及目标工作区是否具备 AI 相关资产。probes.mjs 与各探针文件一律从这里导入，禁止再抄副本。
import fs from 'node:fs';
import path from 'node:path';
import { ASBOM_REL } from '../sbom.mjs';

/**
 * 判断目标工作区是否具有 AI 相关资产或指令配置
 */
export function hasAiAssets(target) {
  if (fs.existsSync(path.join(target, ASBOM_REL))) return true;

  // 1. 技能库且存在子目录
  const skillsDir = path.join(target, '.agents', 'skills');
  if (fs.existsSync(skillsDir)) {
    try {
      const entries = fs.readdirSync(skillsDir, { withFileTypes: true });
      if (entries.some((e) => e.isDirectory())) return true;
    } catch {
      /* 技能目录不可读按无触达，探针不因可读性误报 */
    }
  }

  // 2. 提示词与指令文件
  const promptFiles = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', '.cursorrules', 'cursorrules'];
  for (const f of promptFiles) {
    if (fs.existsSync(path.join(target, f))) return true;
  }
  const promptDirs = ['.gemini', '.cursor', '.windsurf', '.clinerules'];
  for (const d of promptDirs) {
    const absD = path.join(target, d);
    if (fs.existsSync(absD)) {
      try {
        const stats = fs.statSync(absD);
        if (stats.isDirectory() && fs.readdirSync(absD).length > 0) return true;
      } catch {
        /* 目录不可读按无触达，探针不因可读性误报 */
      }
    }
  }

  return false;
}

/**
 * 校验指定文件列表是否触碰 AI 资产或供应链物料清单
 */
export function sbomTouches(files) {
  const list = Array.isArray(files) ? files : [];
  return list.some((f) =>
    f === 'AGENTS.md'
    || f === 'CLAUDE.md'
    || f === 'GEMINI.md'
    || f.startsWith('.gemini/')
    || f.startsWith('.cursor/')
    || f.startsWith('.windsurf/')
    || f.startsWith('.agents/skills/')
    || f.startsWith('.agents/config/')
    || f.startsWith('.agents/sbom/')
    || f.startsWith('.agents/mcp')
    || f.includes('a-sbom.json')
    || f.includes('trust-store.json'),
  );
}

/**
 * 校验指定文件列表是否触碰多智能体契约与边界网关配置或审计日志
 */
export function gatewayTouches(files) {
  const list = Array.isArray(files) ? files : [];
  return list.some((f) =>
    f.includes('agent-contracts.json')
    || f.includes('agent-gateway-audit.jsonl'),
  );
}

/**
 * 校验指定文件列表是否触碰公证签名与交接信封
 */
export function notaryTouches(files) {
  const list = Array.isArray(files) ? files : [];
  return list.some((f) =>
    f.startsWith('.agents/notary')
    || f.startsWith('.agents/keys/')
    || f.endsWith('.sig')
    || f.startsWith('.agents/handoffs/')
    || f.startsWith('.agents/attestation')
    || f.startsWith('.agents/sbom'),
  );
}
