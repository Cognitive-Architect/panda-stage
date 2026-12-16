import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, mkdir, open, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { MAX_REHEARSAL_DRAFT_BYTES, RehearsalDraftSchema, type RehearsalDraft } from '../../shared/desktop-automation-rehearsal-api';

export function createRehearsalDraftStore(userData: string) {
  async function filename(projectId: string, root: string, draftId: string) {
    if (!/^[a-f0-9-]{36}$/iu.test(draftId)) throw new Error('Invalid draft ID.');
    const realRoot = await realpath(root);
    const key = createHash('sha256').update(JSON.stringify([projectId, realRoot])).digest('hex');
    return path.join(userData, 'rehearsal-drafts', key, draftId + '.json');
  }

  const store = {
    async retain(projectId: string, root: string, value: RehearsalDraft): Promise<'stored' | 'existing' | 'collision'> {
      const draft = RehearsalDraftSchema.parse(value);
      if (draft.projectId !== projectId) throw new Error('Draft does not belong to this Project.');
      const payload = JSON.stringify(draft);
      if (Buffer.byteLength(payload) > MAX_REHEARSAL_DRAFT_BYTES) throw new Error('The draft exceeds its storage budget.');
      const file = await filename(projectId, root, draft.id);
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      const temp = file + '.' + randomUUID() + '.tmp';
      const handle = await open(temp, 'wx', 0o600);
      try {
        try { await handle.writeFile(payload); await handle.sync(); }
        finally { await handle.close(); }
        try {
          await link(temp, file);
          return 'stored';
        } catch (error) {
          if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
          const previous = await store.get(projectId, root, draft.id);
          return isDeepStrictEqual(previous, RehearsalDraftSchema.parse(JSON.parse(payload))) ? 'existing' : 'collision';
        }
      } finally {
        await unlink(temp).catch(() => undefined);
      }
    },
    async get(projectId: string, root: string, draftId: string): Promise<RehearsalDraft> {
      const file = await filename(projectId, root, draftId);
      const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > MAX_REHEARSAL_DRAFT_BYTES) throw new Error('The draft cannot be read.');
        const bytes = Buffer.alloc(stat.size + 1);
        let read = 0;
        while (read < bytes.length) {
          const result = await handle.read(bytes, read, bytes.length - read, read);
          if (!result.bytesRead) break;
          read += result.bytesRead;
        }
        if (read !== stat.size) throw new Error('The draft changed during read.');
        const draft = RehearsalDraftSchema.parse(JSON.parse(bytes.subarray(0, read).toString('utf8')));
        if (draft.id !== draftId || draft.projectId !== projectId) throw new Error('Draft identity changed.');
        return draft;
      } finally { await handle.close(); }
    },
    async discard(projectId: string, root: string, draftId: string) {
      await unlink(await filename(projectId, root, draftId));
    },
  };
  return store;
}
