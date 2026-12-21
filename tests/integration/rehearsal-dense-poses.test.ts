import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createDirectorReviewStore } from '../../src/main/ipc/desktop-automation-director';
import { createRehearsalDraftStore } from '../../src/main/ipc/desktop-automation-rehearsal-drafts';
import { DirectorReceiptSchema } from '../../src/shared/desktop-automation-director-api';
import { RehearsalDraftSchema } from '../../src/shared/desktop-automation-rehearsal-api';

it('reopens dense part and prop edits without duplicating every parent and part description on disk', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-dense-pose-'));
  try {
    const projectId = randomUUID(), shot = randomUUID(), id = randomUUID();
    const contexts = Array.from({ length: 6 }, (_, i) => ({ before: '父级'.repeat(700) + i, after: '绑定'.repeat(700) + i }));
    const changes = Array.from({ length: 187 }, (_, i) => ({
      path: [{ field: 'shots' }, { id: shot }, { field: 'layers' }, { id: randomUUID() }, { field: 'x' }],
      before: i, after: i + 1, semantics: contexts[i % contexts.length],
    }));
    const draft = RehearsalDraftSchema.parse({ version: 1, id, projectId, projectSchemaVersion: 1,
      goal: '手与孢子', label: '咬开', shotIds: [shot], changes, source: { candidateId: id, candidateVersion: 1 } });
    expect(Buffer.byteLength(JSON.stringify(draft))).toBeGreaterThan(1_000_000);
    const drafts = createRehearsalDraftStore(folder);
    expect(await drafts.retain(projectId, folder, draft)).toBe('stored');
    expect(await createRehearsalDraftStore(folder).get(projectId, folder, id)).toEqual(draft);
    expect(await drafts.retain(projectId, folder, draft)).toBe('existing');
    const review = DirectorReceiptSchema.parse({ id, title: '抬手', shotIds: [shot], changes });
    await createDirectorReviewStore(folder).save(projectId, folder, review);
    expect(await createDirectorReviewStore(folder).get(projectId, folder, id)).toEqual(review);
  } finally { await rm(folder, { recursive: true, force: true }); }
});
