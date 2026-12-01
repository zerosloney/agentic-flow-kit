import fs from 'node:fs';
import path from 'node:path';
import { EVAL_LOG_REL, findSkillDatasets, DEFAULT_EVAL_MAX_AGE_DAYS } from '../../skills/eval-harness.mjs';

export default {
  titleKey: 'gate.guardSkillsTitle',
  defaultTitle: 'Skills Regression Eval Guard',
  diffTouches: (_target, changedFiles) => changedFiles.some(
    (f) => f.startsWith('.agents/skills/') || f.startsWith('.agents/evals/'),
  ),
  diffSkipReason: (count, t) => t('gate.diffSkillsNoChanges', { count })
    || `0 skill assets modified in diff scope (${count} files changed)`,
  evaluate(target, { t }) {
    const skillsDir = path.join(target, '.agents', 'skills');
    if (!fs.existsSync(skillsDir)) {
      return {
        status: 'skipped',
        reason: t('gate.guardSkillsNoSkills') || 'No custom skills installed',
        doctorChecks: [],
      };
    }

    let skillDirs = [];
    try {
      skillDirs = fs.readdirSync(skillsDir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name);
    } catch {
      return {
        status: 'skipped',
        reason: t('gate.guardSkillsNoSkills') || 'No custom skills installed',
        doctorChecks: [],
      };
    }

    if (!skillDirs.length) {
      return {
        status: 'skipped',
        reason: t('gate.guardSkillsNoSkills') || 'No custom skills installed',
        doctorChecks: [],
      };
    }

    const logFile = path.join(target, EVAL_LOG_REL);
    let evalEntries = [];
    if (fs.existsSync(logFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(logFile, 'utf8'));
        if (Array.isArray(parsed?.entries)) {
          evalEntries = parsed.entries;
        }
      } catch {
        const detail = t('doctor.skillsEvalLogInvalid') || 'Invalid eval-log.json';
        return {
          status: 'failed',
          reason: detail,
          doctorChecks: [{ ok: false, name: 'skills eval', detail }],
        };
      }
    }

    const datasets = findSkillDatasets(target);
    if (!datasets.length) {
      if (evalEntries.length) {
        const detail = t('doctor.skillsEvalOk', { count: evalEntries.length });
        return {
          status: 'passed',
          reason: detail,
          details: { count: evalEntries.length },
          doctorChecks: [{ ok: true, name: 'skills eval', detail }],
        };
      }
      const detail = t('doctor.skillsEvalNoDatasets', { count: skillDirs.length });
      const fix = t('doctor.skillsEvalFixHint') || '';
      return {
        status: 'warned',
        // 旧 gate 该分支 ok:true + warn:true → 不算失败、strict 也不升级（advisory）。
        advisory: true,
        reason: detail,
        hint: fix,
        doctorChecks: [{ ok: true, name: 'skills eval', detail, warn: true, fix }],
      };
    }

    const problems = [];
    let hasFailing = false;
    const now = Date.now();
    const maxAgeMs = DEFAULT_EVAL_MAX_AGE_DAYS * 24 * 3600 * 1000;

    for (const ds of datasets) {
      const entries = evalEntries.filter((e) => e.skill === ds.skill);
      if (!entries.length) {
        problems.push(t('doctor.skillsEvalMissing', { skill: ds.skill }));
        continue;
      }
      const latest = entries.reduce((best, e) => (
        !best || Date.parse(e.ts) >= Date.parse(best.ts) ? e : best
      ), null);
      if (latest.outcome !== 'pass') {
        hasFailing = true;
        problems.push(t('doctor.skillsEvalFailed', {
          skill: ds.skill,
          passRate: `${(latest.passRate * 100).toFixed(0)}%`,
          threshold: `${(latest.threshold * 100).toFixed(0)}%`,
        }));
        continue;
      }
      const age = now - Date.parse(latest.ts);
      if (age > maxAgeMs) {
        problems.push(t('doctor.skillsEvalStale', { skill: ds.skill, days: Math.floor(age / (24 * 3600 * 1000)) }));
      }
    }

    if (problems.length) {
      const detail = problems.join('; ');
      const fix = t('doctor.skillsEvalFixHint') || '';
      const ok = !hasFailing;
      return {
        status: hasFailing ? 'failed' : 'warned',
        reason: detail,
        hint: fix,
        doctorChecks: [{ ok, name: 'skills eval', detail, fix, warn: !hasFailing }],
      };
    }

    const detail = t('doctor.skillsEvalOk', { count: datasets.length });
    return {
      status: 'passed',
      reason: detail,
      details: { count: datasets.length },
      doctorChecks: [{ ok: true, name: 'skills eval', detail }],
    };
  },
};
