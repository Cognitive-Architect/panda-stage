import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import type { SupplementGrant, SupplementJob } from '../../src/shared/supplement-order-api';
import { accountBalance, simulationAccount, supplementBalance } from '../../src/main/services/supplement-quota';

const cap = { requests:3, images:4, minor:12 };
const available = { requests:2, images:2, minor:7 };
const grant: SupplementGrant = {
  grantId:randomUUID(), batchId:randomUUID(), episodeId:randomUUID(), version:1, revoked:false,
  limits:{requests:5,images:8,minor:30},episodeLimits:cap,offer:simulationAccount().offers[0]!,
  reviewId:'a'.repeat(64),expiresAt:'2099-01-01T00:00:00.000Z',
  brief:{shotId:randomUUID(),first:0,last:0,target:{kind:'new'},purpose:'prop',protect:[],references:[],must:'碗',free:''},
};
const job: SupplementJob = {
  candidateIds:[],received:0,invalid:0,operationId:randomUUID(),clientId:randomUUID(),grant:{...grant,batchId:randomUUID(),grantId:randomUUID()},
  createdAt:'2026-01-01T00:00:00.000Z',state:'reserved',sent:false,images:2,estimateMicros:42500,
};

it.each(['reserved','unknown','settled'] as const)('counts a %s order from another batch in the same episode', state => {
  expect(supplementBalance(grant,[{...job,state}])).toEqual(available);
});

it('separates other episodes and currencies, and never invents an episode for a stand-alone shot', () => {
  expect(supplementBalance(grant,[{...job,grant:{...job.grant,episodeId:randomUUID()}}])).toEqual(cap);
  expect(supplementBalance(grant,[{...job,grant:{...job.grant,offer:{...job.grant.offer,currency:'CNY'}}}])).toEqual(cap);
  expect(supplementBalance(grant,[{...job,state:'released'}])).toEqual(cap);
  const single = {...grant,episodeId:undefined,episodeLimits:undefined};
  expect(supplementBalance(single,[{...job,grant:{...single,batchId:randomUUID()}}])).toEqual(single.limits);
  expect(supplementBalance(single,[{...job,grant:single}])).toEqual({requests:4,images:6,minor:25});
});

it('also applies the batch ceiling to a different episode, counting each order once', () => {
  const other = {...job,grant:{...job.grant,episodeId:randomUUID(),batchId:grant.batchId}};
  const smaller = {...grant,limits:{requests:2,images:3,minor:8}};
  expect(supplementBalance(smaller,[other])).toEqual({requests:1,images:1,minor:3});
  expect(supplementBalance(grant,[{...job,grant}])).toEqual(available);
});

it('does not charge a simulated job to a controlled service with the same public labels', () => {
  const account = simulationAccount();
  account.offers = account.offers.map(offer => ({...offer,provider:'images'}));
  const pending = accountBalance(account,[job]);
  expect(pending).toMatchObject({pendingMicros:0,availableMicros:account.credit.allocatedMicros});
  expect(accountBalance(account,[{...job,grant:{...job.grant,offer:account.offers[0]!}}]).pendingMicros).toBe(job.estimateMicros);
});
