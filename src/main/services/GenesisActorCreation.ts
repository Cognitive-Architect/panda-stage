import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createGenesisActor } from '../../domain/services/GenesisActorService';
import type { ImageAsset } from '../../domain/models/asset';
import type { GenesisActorRequest, GenesisActorResponse } from '../../shared/genesis-actor-api';
import {
  AssetImportSaveUncertain, type AssetImportService, type AssetImportRevisionSnapshot,
} from './AssetImportService';
import type { ProjectService } from './ProjectService';
import { renderGenesisActorImages } from './genesis-actor-art';

interface GenesisCreateRecord {
  key: string;
  state:
    | { kind: 'working' }
    | { kind: 'known'; response: GenesisActorResponse }
    | { kind: 'unsettled'; recovery: AssetImportSaveUncertain };
}

// One foreground create receipt per Main Project service. Disk truth is still
// required on query; this receipt bridges save callbacks and lost IPC replies.
const currentCreates = new WeakMap<ProjectService, GenesisCreateRecord>();

const unknownOutcome = (message = '无法确认替身是否保存，请查询同一操作，不要重复创建。'): GenesisActorResponse =>
  ({ ok: false, uncertain: true, message });

function createKey(request: GenesisActorRequest): string {
  return JSON.stringify([request.projectRoot, request.project.id, request.openInstanceId,
    request.baseRevision, request.operationId, request.actor]);
}

function matchesSession(request: GenesisActorRequest, active: AssetImportRevisionSnapshot | null): boolean {
  return active?.openInstanceId === request.openInstanceId && active.project.id === request.project.id;
}

function sameProject(left: GenesisActorRequest['project'], right: GenesisActorRequest['project']): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

type SettleRecoveredSave = (root: string, project: GenesisActorRequest['project'],
  baseRevision: number, openInstanceId: number) => boolean;

function committed(request: GenesisActorRequest, project: GenesisActorRequest['project']): GenesisActorResponse {
  return { ok: true, project, characterId: request.operationId,
    savedRevision: request.baseRevision + 1, operationId: request.operationId };
}

/** The only inputs crossing IPC are a chosen built-in variant and a captured
 * project session. All paths and PNG bytes stay Main-owned. */
export async function commitGenesisActor(
  request: GenesisActorRequest,
  importer: AssetImportService,
  projects: ProjectService,
  getSnapshot: (root: string) => AssetImportRevisionSnapshot | null,
  getSavedProject: (root: string) => GenesisActorRequest['project'] | null,
  settleRecoveredSave: SettleRecoveredSave,
): Promise<GenesisActorResponse> {
  if (!matchesSession(request, getSnapshot(request.projectRoot))) {
    return request.checkOnly ? unknownOutcome('打开的项目会话已变化，不能结算原操作。') :
      { ok: false, message: '打开的项目会话已变化，请重试。' };
  }
  const settleSave = (project: GenesisActorRequest['project']) => {
    const active = getSnapshot(request.projectRoot);
    if (!active || !matchesSession(request, active) ||
      (active.revision === request.baseRevision && !sameProject(active.project, request.project))) return false;
    return settleRecoveredSave(request.projectRoot, project, request.baseRevision, request.openInstanceId);
  };
  const key = createKey(request);
  const previous = currentCreates.get(projects);
  if (request.checkOnly) {
    if (previous?.state.kind === 'working') return unknownOutcome('替身仍在保存，请稍后查询。');
    return projects.transact<GenesisActorResponse>(request.projectRoot, async ({ existingDocument: { project: disk } }) => {
      const active = getSnapshot(request.projectRoot);
      if (!active || !matchesSession(request, active) || disk.id !== request.project.id) return unknownOutcome();
      const record = currentCreates.get(projects);
      if (record?.state.kind === 'working') return unknownOutcome('替身仍在保存，请稍后查询。');
      if (record?.key === key && record.state.kind === 'unsettled') {
        if ((active.revision !== request.baseRevision || !sameProject(active.project, request.project)) &&
          (active.revision !== request.baseRevision + 1 || !sameProject(active.project, disk))) {
          return unknownOutcome('工程已有其他修改，不能结算原操作。');
        }
        const outcome = await record.state.recovery.reconcile(disk);
        if (outcome === 'unknown' || (outcome === 'committed' && !settleSave(disk))) return unknownOutcome();
        const response = outcome === 'committed' ? committed(request, disk) :
          { ok: false as const, message: outcome === 'not-committed-preserved'
            ? '确认未保存替身，归属不明的文件已保留。可打开项目文件夹检查，或重试创建。'
            : '确认未保存替身，可以重试创建。' };
        record.state = { kind: 'known', response };
      }
      if (record?.key === key && record.state.kind === 'known') {
        const { response } = record.state;
        if (!response.ok) return response;
        return (active.revision === request.baseRevision || active.revision === request.baseRevision + 1) &&
          sameProject(response.project, disk) ? response : unknownOutcome();
      }
      // With no local receipt only accept authoritative Main snapshot plus disk
      // agreement, not a matching name or an old Renderer draft.
      const actor = disk.characters.find(character => character.id === request.operationId);
      if (active.revision === request.baseRevision + 1 && sameProject(active.project, disk) &&
        actor?.name === request.actor.name &&
        actor.mode === (request.actor.template === 'rig' ? 'adaptive-parts' : 'single-image') &&
        (actor.appearanceStatus === 'placeholder') === request.actor.placeholder) return committed(request, disk);
      const previousSettled = record?.state.kind === 'known';
      const saved = getSavedProject(request.projectRoot) ?? request.project;
      if ((!record || (record.key !== key && previousSettled)) &&
        active.revision === request.baseRevision && sameProject(active.project, request.project) &&
        sameProject(saved, disk) && !actor) {
        return { ok: false, message: '没有收到本次替身创建，已核对工程，可以重试。' };
      }
      return unknownOutcome();
    }).catch(() => unknownOutcome());
  }
  if (previous?.key === key) {
    return previous.state.kind === 'known' ? previous.state.response : unknownOutcome();
  }
  if (previous?.state.kind === 'working' || previous?.state.kind === 'unsettled') return unknownOutcome();
  const record: GenesisCreateRecord = { key, state: { kind: 'working' } };
  currentCreates.set(projects, record);
  try {
    const response = await create(request, importer, settleSave);
    record.state = { kind: 'known', response };
    return response;
  } catch (error) {
    if (error instanceof AssetImportSaveUncertain) {
      record.state = { kind: 'unsettled', recovery: error };
      return unknownOutcome();
    }
    const cause = error instanceof Error ? error.cause : undefined;
    const message = cause instanceof Error ? cause.message : error instanceof Error ? error.message : '无法创建替身。';
    const response = { ok: false as const, message };
    record.state = { kind: 'known', response };
    return response;
  }
}

async function create(request: GenesisActorRequest, importer: AssetImportService,
  settleRecoveredSave: (project: GenesisActorRequest['project']) => boolean): Promise<GenesisActorResponse> {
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
      openInstanceId: request.openInstanceId, operationId: request.operationId, imageHashes, settleRecoveredSave,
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
