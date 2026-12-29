import type { SeriesQuotaAmount } from '../../shared/series-quota-api';
import { minorUnits, provisionMicros, type SupplementGrant, type SupplementJob, type SupplementLimits,
  type SupplementOffer, type SupplementOrders } from '../../shared/supplement-order-api';
import { totals } from './SeriesQuotaLedger';

type Credit = Omit<SupplementOrders['account'],'pendingMicros'|'availableMicros'> & {
  // Original allocation net of spending outside this private journal.
  allocatedMicros: number; organization: string; project: string; benefit: string;
  currency: SupplementOffer['currency']; dedicatedProject: boolean;
};
export type SupplementAccount = { offers: SupplementOffer[]; credit: Credit };

export function simulationAccount(): SupplementAccount {
  const identity = { organization: 'offline-org', project: 'offline-images', benefit: 'sample-gift', currency: 'USD' as const };
  const common = { ...identity, provider: 'simulation' as const, rateDate: '2026-01-01' };
  return {
    offers: [{ ...common, tool: 'edit', model: 'gpt-image-2.6-sunburst', perImageMicros: 42_500 },
      { ...common, tool: 'generate', model: 'gpt-image-2.6-flare', perImageMicros: 37_500 }],
    credit: { ...identity, dedicatedProject: true, allocatedMicros: 10_000_000, concurrentMicros: 0,
      expiresAt: '2099-01-01T00:00:00.000Z', giftOnly: true },
  };
}

export function accountBalance({ credit, offers }: SupplementAccount, jobs: SupplementJob[]) {
  let pendingMicros = 0, spent = 0;
  for (const job of jobs) {
    const { offer } = job.grant;
    if (!offers.some(row => row.provider === offer.provider) || offer.benefit !== credit.benefit ||
      offer.organization !== credit.organization || offer.currency !== credit.currency) continue;
    if (job.state === 'unknown' || job.state === 'reserved') pendingMicros += provisionMicros(job);
    if (job.state === 'settled') spent += provisionMicros(job);
  }
  const { concurrentMicros, expiresAt, giftOnly } = credit;
  return { concurrentMicros, pendingMicros, giftOnly, expiresAt,
    availableMicros: Math.max(0, credit.allocatedMicros - concurrentMicros - spent - pendingMicros) };
}

export const sameEpisodeBudget = (grant: SupplementGrant, other: SupplementGrant) =>
  Boolean(grant.episodeId && grant.episodeId === other.episodeId &&
    grant.offer.currency === other.offer.currency && grant.offer.provider === other.offer.provider);

/** Identical SeriesQuotaLedger accounting for the three supported metrics.
 * A stand-alone shot has no fictional episode or corresponding second budget. */
export function supplementBalance(grant: SupplementGrant, jobs: SupplementJob[]): SupplementLimits {
  const amounts = (limit: SupplementLimits): SeriesQuotaAmount[] => [
    { metric: { kind: 'model-call' }, units: limit.requests },
    { metric: { kind: 'image-generation' }, units: limit.images },
    { metric: { kind: 'money', currency: grant.offer.currency }, units: limit.minor },
  ];
  const batch = jobs.filter(job => job.grant.batchId === grant.batchId &&
    job.grant.offer.currency === grant.offer.currency && job.grant.offer.provider === grant.offer.provider);
  const remaining = (limits: SupplementLimits, rows: SupplementJob[]) => totals(amounts(limits), rows.map(job => {
    const reserved = amounts({ requests: 1, images: job.billedImages ?? job.images, minor: minorUnits(provisionMicros(job)) });
    return job.state === 'settled' ? { state: job.state, amounts: reserved, charged: reserved } : { state: job.state, amounts: reserved };
  }));
  const all = remaining(grant.limits, batch);
  const episode = grant.episodeLimits && remaining(grant.episodeLimits, jobs.filter(row => sameEpisodeBudget(grant, row.grant)));
  const free = (index: number) => Math.max(0, Math.min(all[index]!.available, episode?.[index]?.available ?? Infinity));
  return { requests: free(0), images: free(1), minor: free(2) };
}
