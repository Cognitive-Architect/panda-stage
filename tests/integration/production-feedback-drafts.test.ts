import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { canonicalFeedbackRoot, createProductionFeedbackDraftStore } from '../../src/main/ipc/desktop-production-feedback-drafts';
import { feedbackDraftPreview, rankFeedbackDrafts, type FeedbackDraft } from '../../src/shared/production-feedback-draft';

it('reopens a single project-bound feedback draft without native or remote writes', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'muse-feedback-'));
  const root = path.join(dir, 'original'), other = path.join(dir, 'copy'), home = path.join(dir, 'app-data');
  try {
    await Promise.all([mkdir(root), mkdir(other)]);
    const project = randomUUID(), operation = randomUUID(), generation = randomUUID();
    const start = createProductionFeedbackDraftStore(home);
    const fields: FeedbackDraft['fields'] = { expected: '有同期声', observed: '/home/private/act-one.panda',
      workaround: 'Manual', remaining: '等下次实拍', cause: 'creative-choice', outcome: 'unverified', activeMinutes: 4, issueNumber: 1894 };
    expect(await start.save(root, project, operation, generation, 0, fields)).toBeNull();
    const first = await start.save(root, project, operation, generation, 0, fields, { appVersion: '1.0.0', submittedRevision: 12, unitCount: 1, succeededUnitCount: 0 });
    if (!first || first === 'conflict') throw Error('feedback draft not created');
    expect(feedbackDraftPreview(first)).toContain('不计作机械负担');
    expect(feedbackDraftPreview(first)).not.toContain('private');
    expect(feedbackDraftPreview(first)).not.toContain('主动耗时');
    const reopened = createProductionFeedbackDraftStore(home);
    expect(await reopened.get(root, project, operation, generation)).toEqual(first);
    expect(await reopened.get(other, project, operation, generation)).toBeNull();
    expect(await reopened.get(root, project, operation)).toBeNull();
    const outcomes = await Promise.all([reopened.save(root, project, operation, generation, 1, { ...fields, outcome: 'partially-resolved-in-use' }),
      reopened.save(root, project, operation, generation, 1, { ...fields, outcome: 'resolved-in-use' })]);
    expect(outcomes.filter(row => row === 'conflict')).toHaveLength(1);
    expect(await reopened.get(root, project, operation, generation)).toMatchObject({ version: 2, source: first.source });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


it('ranks only explicitly selected saved mechanical feedback, keeping unknown and creative choices separate', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'muse-feedback-rank-'));
  const root = path.join(dir, 'project');
  try {
    await mkdir(root);
    const project = randomUUID(), store = createProductionFeedbackDraftStore(path.join(dir, 'home'));
    const source = { appVersion: '1.0.0', submittedRevision: 12, unitCount: 3, succeededUnitCount: 3 };
    const common = { expected: '有带声结果', observed: '实际绕路', workaround: '手工', remaining: '核实', outcome: 'still-observed' as const };
    const repeated = await store.save(root, project, randomUUID(), undefined, 0, { ...common, cause: 'entry-discovery', repeatCount: 3,
      activeMinutes: 12, errorCostMinutes: 1, potentialSavedMinutes: 10, availableEntry: 'production.status' }, source);
    const costly = await store.save(root, project, randomUUID(), undefined, 0, { ...common, cause: 'missing-material', repeatCount: 1,
      errorCostMinutes: 25, potentialSavedMinutes: 20 }, { ...source, submittedRevision: 15 });
    const creative = await store.save(root, project, randomUUID(), undefined, 0, { ...common, cause: 'creative-choice', repeatCount: 99,
      activeMinutes: 1000, errorCostMinutes: 500, potentialSavedMinutes: 1000 }, source);
    if (!repeated || !costly || !creative || repeated === 'conflict' || costly === 'conflict' || creative === 'conflict') throw Error('draft missing');
    const reopened = createProductionFeedbackDraftStore(path.join(dir, 'home'));
    const rows = await Promise.all([repeated, costly, creative].map(row => reopened.get(root, project, row.operationId)));
    const ranking = rankFeedbackDrafts(rows.filter((row): row is FeedbackDraft => Boolean(row)), name => name === 'production.status');
    expect(ranking.mechanical.map(row => [row.operationId, row.source.submittedRevision, row.metrics.activeMinutes, row.entry?.registered])).toEqual([
      [repeated.operationId, 12, 12, true], [costly.operationId, 15, null, undefined],
    ]);
    expect(ranking.rankings.repeatCount).toEqual({ known: [repeated.operationId, costly.operationId], unknown: [] });
    expect(ranking.rankings.activeMinutes).toEqual({ known: [repeated.operationId], unknown: [costly.operationId] });
    expect(ranking.rankings.errorCostMinutes.known).toEqual([costly.operationId, repeated.operationId]);
    expect(ranking.rankings.potentialSavedMinutes.known).toEqual([costly.operationId, repeated.operationId]);
    expect(ranking.creative.map(row => row.operationId)).toEqual([creative.operationId]);
    expect(await reopened.get(root, project, costly.operationId)).toEqual(costly);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('keeps a reopened private draft local and refuses delivery without an injected controlled board', async () => {
  const { createFeedbackPublication } = await import('../../src/main/ipc/desktop-production-feedback-publication');
  const scope = { root: '/same-project', projectId: randomUUID(), operationId: randomUUID(), sessionId: randomUUID(), instanceId: 1 };
  const draft: FeedbackDraft = { projectId: scope.projectId, operationId: scope.operationId, version: 1,
    source: { appVersion: '1.0', submittedRevision: 5, unitCount: 1, succeededUnitCount: 1 },
    fields: { expected: 'need', observed: 'secret', workaround: '', remaining: '', cause: 'defect', outcome: 'unverified' } };
  const proposal = { mode: 'publish' as const, destination: 'controlled/fixture', title: 'wish', body: 'curated public words' };
  const service = createFeedbackPublication();
  expect(await service.review(scope, draft, proposal, async () => true)).toEqual({
    proposal, duplicates: [], available: false, blocked: true, reviewId: undefined,
  });
  await expect(service.authorize(scope, draft, randomUUID(), proposal, async () => true)).rejects.toThrow('没有此工程');
  expect(draft.fields.observed).toBe('secret');
});

it('does not tell a user an unknown prior delivery was cancelled during retry, and serializes private version writes', async () => {
  const { createFeedbackPublication } = await import('../../src/main/ipc/desktop-production-feedback-publication');
  const directory = await mkdtemp(path.join(tmpdir(), 'feedback-auth-'));
  try {
    const store = createProductionFeedbackDraftStore(path.join(directory, 'home'));
    const scope = { root: directory, projectId: randomUUID(), operationId: randomUUID(), sessionId: randomUUID(), instanceId: 1 };
    const fields = { expected: 'need', observed: 'secret', workaround: '', remaining: '', cause: 'defect' as const, outcome: 'unverified' as const };
    const draft = await store.save(directory, scope.projectId, scope.operationId, undefined, 0, fields,
      { appVersion: '1.0', submittedRevision: 1, unitCount: 1, succeededUnitCount: 1 });
    if (!draft || draft === 'conflict') throw Error('missing fixture draft');
    const proposal = { mode: 'publish' as const, destination: 'controlled/fixture', title: 'wish', body: 'reviewed text' };
    let calls = 0;
    const service = createFeedbackPublication({ search: async () => [], deliver: async () => {
      if (++calls === 1) throw Error('unknown previous effect');
      return { destination: proposal.destination, issueNumber: 3, mode: 'publish' };
    } });
    const review = await service.review(scope, draft, proposal, async () => true);
    await expect(service.authorize(scope, draft, review.reviewId!, proposal, async () => true)).rejects.toThrow('发送结果未知');
    let release!: (value: boolean) => void, entered!: () => void;
    const pending = new Promise<boolean>(resolve => { release = resolve; });
    const checking = new Promise<void>(resolve => { entered = resolve; });
    const retry = store.withVersion(directory, scope.projectId, scope.operationId, undefined, 1,
      current => service.authorize(scope, current, review.reviewId!, proposal, () => { entered(); return pending; }));
    const rejected = expect(retry).rejects.toThrow('工程已变化');
    await checking;
    expect(() => service.cancel(scope, review.reviewId!)).toThrow('结果待核对');
    let saved = false;
    const save = store.save(directory, scope.projectId, scope.operationId, undefined, 1, { ...fields, remaining: 'later' }).then(value => { saved = true; return value; });
    await Promise.resolve();
    expect(saved).toBe(false);
    release(false); await rejected;
    expect(await save).toMatchObject({ version: 2 });
    expect(calls).toBe(1);
    expect(() => service.cancel(scope, review.reviewId!)).toThrow('结果待核对');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it('pins original private draft across A–B–A aliases sharing project/operation/version, with writeback identity rechecked under adoption', async () => {
  const { createFeedbackPublication } = await import('../../src/main/ipc/desktop-production-feedback-publication');
  const directory = await mkdtemp(path.join(tmpdir(), 'feedback-alias-'));
  try {
    const a = path.join(directory, 'a'), b = path.join(directory, 'b'), alias = path.join(directory, 'alias');
    await Promise.all([mkdir(a), mkdir(b)]);
    await symlink(a, alias, 'junction');
    const store = createProductionFeedbackDraftStore(path.join(directory, 'home'));
    const scope = { root: canonicalFeedbackRoot(alias), projectId: randomUUID(), operationId: randomUUID(), sessionId: randomUUID(), instanceId: 1 };
    const fields = { expected: 'need', observed: 'private A', workaround: '', remaining: '', cause: 'defect' as const,
      outcome: 'unverified' as const, issueRepository: 'controlled/original', issueNumber: 17 };
    const source = { appVersion: '1.0', submittedRevision: 1, unitCount: 1, succeededUnitCount: 1 };
    const original = await store.save(alias, scope.projectId, scope.operationId, undefined, 0, fields, source);
    const other = await store.save(b, scope.projectId, scope.operationId, undefined, 0,
      { ...fields, issueRepository: 'controlled/other', observed: 'private B' }, source);
    if (!original || original === 'conflict' || !other || other === 'conflict') throw Error('missing fixture');
    await rm(alias); await symlink(b, alias, 'junction');
    expect(await store.get(alias, scope.projectId, scope.operationId)).toEqual(other);
    expect(await store.get(scope.root, scope.projectId, scope.operationId)).toEqual(original);
    let deliveries = 0;
    const board = createFeedbackPublication({ search: async () => [], deliver: async () => {
      deliveries++; return { destination: 'controlled/original', issueNumber: 17, mode: 'writeback' };
    } });
    const proposal = { mode: 'writeback' as const, destination: 'controlled/original', issueNumber: 17, body: 'curated public words' };
    const review = await board.review(scope, original, proposal, async () => true);
    await rm(alias); await symlink(a, alias, 'junction');
    await expect(board.authorize(scope, other, review.reviewId!, proposal, async () => true)).rejects.toThrow('正文已变化');
    expect(await store.withVersion(scope.root, scope.projectId, scope.operationId, undefined, 1,
      current => board.authorize(scope, current, review.reviewId!, proposal,
        async () => canonicalFeedbackRoot(alias) === scope.root))).toMatchObject({ status: 'delivered' });
    expect(deliveries).toBe(1);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
