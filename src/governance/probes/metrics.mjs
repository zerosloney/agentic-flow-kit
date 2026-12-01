import { computeAiDoraMetrics, checkMetricsThresholds } from '../../install/metrics.mjs';

export default {
  titleKey: 'gate.guardMetricsTitle',
  defaultTitle: 'AI-DORA Quality Baseline Guard',
  diffTouches: () => true, // 效能遥测始终参与评估
  diffSkipReason: () => '',
  evaluate(target, { thresholds = {}, t }) {
    try {
      const metrics = computeAiDoraMetrics(target, { days: 30 });
      const { violations } = checkMetricsThresholds(metrics, thresholds);
      const doraTier = metrics.doraTier ?? metrics.dora?.tier;

      if (violations.length > 0) {
        return {
          status: 'failed',
          reason: violations.join('; '),
          details: { tier: doraTier, violations },
          doctorChecks: [],
        };
      }

      const tierDesc = doraTier ? `AI-DORA tier: ${doraTier}` : 'No recent failures';
      return {
        status: 'passed',
        reason: t('gate.metricsPass', { tier: doraTier || 'N/A' }) || `${tierDesc}, all metrics within baseline`,
        details: { tier: doraTier },
        doctorChecks: [],
      };
    } catch (err) {
      return {
        status: 'failed',
        reason: err.message,
        doctorChecks: [],
      };
    }
  },
};
