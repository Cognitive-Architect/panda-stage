import { expect, it } from 'vitest';
import { seriesQuotaMetricLabel } from '../../src/renderer/shell/series-quota-view';

it('always identifies money as minor currency units and keeps count units explicit', () => {
  expect(seriesQuotaMetricLabel({ kind: 'money', currency: 'USD' })).toBe('USD 最小货币单位');
  expect(seriesQuotaMetricLabel({ kind: 'money', currency: 'JPY' })).toBe('JPY 最小货币单位');
  expect(seriesQuotaMetricLabel({ kind: 'model-call' })).toBe('模型调用次数');
  expect(seriesQuotaMetricLabel({ kind: 'image-generation' })).toBe('生图次数');
});
