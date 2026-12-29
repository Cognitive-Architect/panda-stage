import {
  SeriesQuotaJournalSchema, quotaMetricKey,
  type SeriesQuotaAction, type SeriesQuotaAmount, type SeriesQuotaJournal, type SeriesQuotaPolicy,
} from '../../shared/series-quota-api';

const amountFor = (rows: readonly SeriesQuotaAmount[], key: string) => rows.find(row => quotaMetricKey(row.metric) === key)?.units;
const requestedAmountMatches = (left: readonly SeriesQuotaAmount[], right: readonly SeriesQuotaAmount[]) =>
  left.length === right.length && left.every(row => amountFor(right, quotaMetricKey(row.metric)) === row.units);

type Entry = SeriesQuotaJournal['entries'][number];

type QuotaRow = Pick<Entry,'amounts'> & ({ state: 'reserved'|'unknown'|'released' } |
  { state: 'settled'; charged: SeriesQuotaAmount[] });

export function totals(limits: readonly SeriesQuotaAmount[], rows: readonly QuotaRow[]) {
  return limits.map(({ metric, units: limit }) => {
    const key = quotaMetricKey(metric);
    let used = 0, reserved = 0, unknown = 0;
    for (const row of rows) {
      const units = amountFor(row.amounts, key) ?? 0;
      if (row.state === 'reserved') reserved += units;
      else if (row.state === 'unknown') unknown += units;
      else if (row.state === 'settled') used += amountFor(row.charged, key) ?? 0;
    }
    return { metric, limit, used, reserved, unknown, available: limit - used - reserved - unknown };
  });
}

export function displaySeriesQuota(journal: SeriesQuotaJournal) {
  const batch = totals(journal.policy.limits, journal.entries);
  return { authority: 'local-single-main' as const, external: 'paused' as const, providerInvocations: 0 as const, batch,
    episodes: journal.policy.episodes.map(row => ({ episodeId: row.episodeId, authorizedForLocalAllocation: true as const,
      totals: totals(row.limits, journal.entries.filter(entry => entry.episodeId === row.episodeId)).map(episode => ({
        ...episode, episodeHeadroom: episode.available,
        available: Math.min(episode.available,
          batch.find(total => quotaMetricKey(total.metric) === quotaMetricKey(episode.metric))?.available ?? 0),
      })) })),
    operations: journal.entries.map(row => ({ episodeId: row.episodeId, operationId: row.operationId,
      executorId: row.executorId, state: row.state, amounts: row.amounts,
      ...(row.state === 'settled' ? { charged: row.charged } : {}) })),
  };
}

export function initializeSeriesQuota(policy: SeriesQuotaPolicy, episodeIds: ReadonlySet<string>) {
  let journal: SeriesQuotaJournal = { policy, entries: [] };
  for (const episode of policy.episodes) {
    if (!episodeIds.has(episode.episodeId)) throw new Error('本地额度范围包含未加入此批次的分集。');
    if (episode.limits.some(row => row.units > (amountFor(policy.limits, quotaMetricKey(row.metric)) ?? -1)))
      throw new Error('分集额度必须使用批次已有的单位和币种，且不得超过批次上限。');
  }
  // Protected allocations exist before the first worker checks availability.
  // They use exactly the same local guard as an ordinary reservation.
  for (const hold of policy.protectedHolds ?? []) {
    const author = policy.episodes.find(row => row.episodeId === hold.episodeId);
    if (!author) throw new Error('关键戏预留必须属于已获准的分集。');
    const updated = reviseSeriesQuota(journal, { ...hold, action: 'reserve',
      executorId: 'batch-plan', authorizationRef: author.authorizationRef });
    if (updated === journal) throw new Error('关键戏预留的操作 ID 重复。');
    journal = updated;
  }
  return journal;
}

/** All transitions only settle an app-local declared balance. No provider/charging callable is supplied. */
export function reviseSeriesQuota(journal: SeriesQuotaJournal, input: SeriesQuotaAction): SeriesQuotaJournal {
  const scope = journal.policy.episodes.find(row => row.episodeId === input.episodeId && row.authorizationRef === input.authorizationRef);
  if (!scope) throw new Error('没有此分集的本地额度授权。');
  const operationId = input.operationId.toLowerCase();
  const existing = journal.entries.find(row => row.operationId.toLowerCase() === operationId);
  if (existing && (existing.episodeId !== input.episodeId || existing.executorId !== input.executorId))
    throw new Error('额度操作属于其他分集或执行者。');
  const replace = (next: Entry) => SeriesQuotaJournalSchema.parse({ ...journal,
    entries: existing ? journal.entries.map(row => row === existing ? next : row) : [...journal.entries, next] });
  if (input.action === 'reserve') {
    if (existing) {
      if (!requestedAmountMatches(existing.amounts, input.amounts)) throw new Error('额度操作 ID 已绑定到另一份申请。');
      // A lost response can be inspected, but not turn an unknown/released
      // operation back into an available or fresh reservation.
      return journal;
    }
    if (journal.entries.length >= 256) throw new Error('此批次的本地额度回执已满。');
    const batch = totals(journal.policy.limits, journal.entries);
    const episode = totals(scope.limits, journal.entries.filter(row => row.episodeId === input.episodeId));
    for (const amount of input.amounts) {
      const key = quotaMetricKey(amount.metric);
      const batchTotal = batch.find(row => quotaMetricKey(row.metric) === key);
      const episodeTotal = episode.find(row => quotaMetricKey(row.metric) === key);
      if (!batchTotal || !episodeTotal) throw new Error('当前分集未获准使用此额度单位或币种。');
      if (amount.units > Math.min(batchTotal.available, episodeTotal.available))
        throw new Error('批次或分集没有足够的可分配额度。');
    }
    return replace({ state: 'reserved', episodeId: input.episodeId, operationId,
      executorId: input.executorId, amounts: input.amounts });
  }
  if (!existing) throw new Error('没有属于这次操作的预留。');
  if (input.action === 'release') {
    if (existing.state === 'released') return journal;
    if (existing.state !== 'reserved') throw new Error('送出后结果未知或已结算，不能释放为未用预留。');
    return replace({ ...existing, state: 'released' });
  }
  if (input.action === 'record-unknown') {
    if ((existing.state === 'unknown' || existing.state === 'settled') && existing.uncertainEvidence === input.evidenceRef) return journal;
    if (existing.state !== 'reserved') throw new Error('未决操作已经有不同回执，或预留不再有效。');
    if (journal.entries.some(row => (row.state === 'unknown' || row.state === 'settled') && row.uncertainEvidence === input.evidenceRef))
      throw new Error('这一未决回执已经用于其他操作。');
    return replace({ ...existing, state: 'unknown', uncertainEvidence: input.evidenceRef });
  }
  if (existing.state === 'settled') {
    if (existing.evidenceRef === input.evidenceRef && requestedAmountMatches(existing.charged, input.charged)) return journal;
    throw new Error('同一操作已有不同的最终结算。');
  }
  if (existing.state !== 'unknown') throw new Error('结算只能引用原未决操作。');
  if (journal.entries.some(row => row.state === 'settled' && row.evidenceRef === input.evidenceRef))
    throw new Error('这一结算回执已经用于其他操作。');
  if (input.charged.length !== existing.amounts.length || input.charged.some(row =>
    row.units > (amountFor(existing.amounts, quotaMetricKey(row.metric)) ?? -1)))
    throw new Error('结算必须逐项核对原额度单位和币种，不能超过预留；无用量请填 0。');
  return replace({ ...existing, state: 'settled', evidenceRef: input.evidenceRef, charged: input.charged });
}
