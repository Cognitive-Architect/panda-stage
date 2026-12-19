import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createProductionFeedbackDraftStore } from '../../src/main/ipc/desktop-production-feedback-drafts';
import { feedbackDraftPreview, type FeedbackDraft } from '../../src/shared/production-feedback-draft';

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
