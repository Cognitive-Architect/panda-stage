import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createGenesisActor } from '../../domain/services/GenesisActorService';
import type { ImageAsset } from '../../domain/models/asset';
import type { GenesisActorRequest, GenesisActorResponse } from '../../shared/genesis-actor-api';
import type { AssetImportService, AssetImportRevisionSnapshot } from './AssetImportService';
import type { ProjectService } from './ProjectService';
import { renderGenesisActorImages } from './genesis-actor-art';

/** The only inputs crossing IPC are a chosen built-in variant and a captured
 * project session. All paths and PNG bytes stay Main-owned. */
export async function commitGenesisActor(
  request: GenesisActorRequest,
  importer: AssetImportService,
  projects: ProjectService,
  getSnapshot: (root: string) => AssetImportRevisionSnapshot | null,
): Promise<GenesisActorResponse> {
  if (getSnapshot(request.projectRoot)?.openInstanceId !== request.openInstanceId) {
    return { ok: false, message: '打开的项目会话已变化，请重试。' };
  }

  // A status check never materializes assets or retries a write. The created
  // Character ID is the operation ID, so an acknowledgment lost after save
  // can be settled from the authoritative Project file without another create.
  if (request.checkOnly) {
    return projects.transact(request.projectRoot, async ({ existingDocument: document }) => {
      const character = document.project.characters.find(c => c.id === request.operationId);
      const active = getSnapshot(request.projectRoot);
      if (active?.openInstanceId === request.openInstanceId && active.revision === request.baseRevision + 1 &&
        active.project.id === request.project.id && document.project.id === request.project.id &&
        character?.name === request.actor.name &&
        character.mode === (request.actor.template === 'rig' ? 'adaptive-parts' : 'single-image') &&
        (character.appearanceStatus === 'placeholder') === request.actor.placeholder) {
        return { ok: true, project: document.project, characterId: character.id,
          savedRevision: request.baseRevision + 1, operationId: request.operationId };
      }
      return { ok: false, uncertain: true, message: '无法确认创建结果，请重新打开项目核对后再试。' };
    });
  }

  const temp = await mkdtemp(path.join(tmpdir(), 'panda-genesis-'));
  try {
    if (request.project.characters.some(c => c.id === request.operationId)) {
      throw new Error('该角色创建编号已使用。');
    }
    const images = [...renderGenesisActorImages(request.actor)];
    const candidates = [];
    const imageHashes = new Set<string>();
    for (const [key, bytes] of images) {
      const sourcePath = path.join(temp, `Genesis-${key}.png`);
      await writeFile(sourcePath, bytes, { flag: 'wx' });
      candidates.push({ sourcePath, declaredMimeType: 'image/png' });
      imageHashes.add(createHash('sha256').update(bytes).digest('hex'));
    }
    const result = await importer.importCandidates({
      projectRoot: request.projectRoot, project: request.project, baseRevision: request.baseRevision, candidates,
    }, {
      openInstanceId: request.openInstanceId, operationId: request.operationId, imageHashes,
      apply(project, results) {
        const assets = new Map<string, ImageAsset>();
        images.forEach(([key], index) => {
          const row = results[index];
          if (!row || (row.status !== 'imported' && row.status !== 'duplicate') || row.asset?.kind !== 'image') {
            throw new Error('内置替身图片未能完整写入，未创建角色。');
          }
          assets.set(key, row.asset);
        });
        return createGenesisActor(project, request.actor, assets, undefined, request.operationId).project;
      },
    });
    return !result.projectChanged
      ? { ok: false, message: '项目未保存，未创建替身。' }
      : { ok: true, project: result.project, characterId: request.operationId,
        savedRevision: result.savedRevision, operationId: request.operationId };
  } finally {
    await rm(temp, { recursive: true, force: true }).catch(() => undefined);
  }
}
