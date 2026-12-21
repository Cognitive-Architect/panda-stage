import type { SeriesQuotaAmount } from '../../shared/series-quota-api';

export function seriesQuotaMetricLabel(metric: SeriesQuotaAmount['metric']): string {
  return metric.kind === 'money' ? metric.currency + ' 最小货币单位'
    : metric.kind === 'model-call' ? '模型调用次数' : '生图次数';
}
