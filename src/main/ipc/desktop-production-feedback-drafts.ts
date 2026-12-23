import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { FeedbackDraftSchema, type FeedbackDraft } from '../../shared/production-feedback-draft';
import { ProjectOperationCoordinator } from '../services/ProjectOperationCoordinator';
import { readBoundedJsonFile, writeDurableJsonFile } from '../services/fla-commit-primitives';

const limits = { maxBytes: 20 * 1024, label: 'Private production feedback draft' };

// Native canonical resolution matches the previously used promise realpath
// and keeps saved draft keys and publication identities on one convention.
export const canonicalFeedbackRoot = (root: string) => realpathSync.native(root);

export function createProductionFeedbackDraftStore(userData: string) {
  const writes = new ProjectOperationCoordinator();
  async function fileFor(root: string, projectId: string, operationId: string, generation?: string) {
    const key = createHash('sha256').update(JSON.stringify([canonicalFeedbackRoot(root), projectId, operationId, generation ?? null])).digest('hex');
    return path.join(userData, 'production-feedback-drafts', key + '.json');
  }

  async function load(file: string, projectId: string, operationId: string, generation?: string) {
    const result = await readBoundedJsonFile(file, limits.maxBytes, FeedbackDraftSchema, limits.label);
    if (result && (result.projectId !== projectId || result.operationId !== operationId || result.generation !== generation)) {
      throw new Error('The private feedback is not bound to this production receipt.');
    }
    return result;
  }

  return {
    async get(root: string, projectId: string, operationId: string, generation?: string) {
      return load(await fileFor(root, projectId, operationId, generation), projectId, operationId, generation);
    },
    async withVersion<T>(root: string, projectId: string, operationId: string, generation: string | undefined, expectedVersion: number,
      run: (draft: FeedbackDraft) => Promise<T>) {
      const file = await fileFor(root, projectId, operationId, generation);
      return writes.runExclusive(file, async () => {
        const current = await load(file, projectId, operationId, generation);
        if (!current || current.version !== expectedVersion) throw Error('私稿已更新，请重新打开后再授权。');
        return run(current);
      });
    },
    async save(root: string, projectId: string, operationId: string, generation: string | undefined, expectedVersion: number,
      fields: FeedbackDraft['fields'], liveSource?: FeedbackDraft['source']) {
      const file = await fileFor(root, projectId, operationId, generation);
      return writes.runExclusive(file, async () => {
        const prior = await load(file, projectId, operationId, generation);
        if ((prior?.version ?? 0) !== expectedVersion) return 'conflict' as const;
        const source = prior?.source ?? liveSource;
        if (!source) return null;
        const draft = FeedbackDraftSchema.parse({ projectId, operationId, generation, source, fields, version: expectedVersion + 1 });
        await writeDurableJsonFile(draft, { ...limits, targetPath: file, temporaryPath: file + '.' + randomUUID() + '.tmp' });
        return draft;
      });
    },
  };
}
