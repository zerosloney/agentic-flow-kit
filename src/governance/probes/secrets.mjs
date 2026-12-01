import { evaluateSecrets, secretsTouches } from '../../install/secrets-guard.mjs';

export default {
  titleKey: 'gate.guardSecretsTitle',
  defaultTitle: 'Hardcoded Secrets & Credential Leak Guard',
  diffTouches: (_target, changedFiles) => secretsTouches(changedFiles),
  diffSkipReason: (count, t) => t('gate.diffSecretsNoChanges', { count })
    || `0 secret-bearing text files modified in diff scope (${count} files changed)`,
  evaluate(target, { secrets: secretsOpt, changedFiles, diffScoping, t }) {
    return evaluateSecrets(target, {
      changedFiles,
      diffScoping,
      // 未显式传入内联配置时不 shadow 项目配置文件：管理员 enabled:false 必须真的停扫
      config: secretsOpt,
      t,
    });
  },
};
