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

type Project = GenesisActorRequest['project'];
type FailedCreation = Extract<GenesisActorResponse, { ok: false }>;
type CreateRequest = Pick<GenesisActorRequest, 'projectRoot' | 'project' | 'openInstanceId' | 'baseRevision' | 'operationId' | 'checkOnly'>;
type ReadSnapshot = (root: string) => AssetImportRevisionSnapshot | null;
type SettleRecoveredSave = (root: string, project: Project, baseRevision: number, openInstanceId: number) => boolean;

interface GenesisCreateRecord {
  key: string;
  state:
    | { kind: 'working' }
    | { kind: 'known'; result: Project | FailedCreation }
    | { kind: 'unsettled'; recovery: AssetImportSaveUncertain };
}

// A single formal Genesis transaction is allowed in the project session.
const currentCreates = new WeakMap<ProjectService, GenesisCreateRecord>();

const unknownOutcome = (message = '无法确认是否保存，请查询同一操作，不要重复生成。'): FailedCreation =>
  ({ ok: false, uncertain: true, message });

function sameProject(left: Project, right: Project): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** The receipt and verified-disk recovery used by single actors and complete scenes. */
export async function commitTrackedGenesisProject<T>(
  request: CreateRequest,
  projects: ProjectService,
  getSnapshot: ReadSnapshot,
  getSavedProject: (root: string) => Project | null,
  settleRecoveredSave: SettleRecoveredSave,
  operation: {
    identity: unknown;
    hasCommit: (project: Project) => boolean;
    success: (project: Project) => T;
    create: (settle: (project: Project) => boolean) => Promise<Project | FailedCreation>;
  },
): Promise<T | FailedCreation> {
  const matchesSession = (active: AssetImportRevisionSnapshot | null) =>
    active?.openInstanceId === request.openInstanceId && active.project.id === request.project.id;
  if (!matchesSession(getSnapshot(request.projectRoot))) {
    return request.checkOnly ? unknownOutcome('打开的项目会话已变化，不能结算原操作。') :
      { ok: false, message: '打开的项目会话已变化，请重试。' };
  }
  const settleSave = (project: Project) => {
    const active = getSnapshot(request.projectRoot);
    if (!active || !matchesSession(active) ||
      (active.revision === request.baseRevision && !sameProject(active.project, request.project))) return false;
    return settleRecoveredSave(request.projectRoot, project, request.baseRevision, request.openInstanceId);
  };
  const response = (result: Project | FailedCreation): T | FailedCreation =>
    'ok' in result ? result : operation.success(result);
  const key = JSON.stringify([request.projectRoot, request.project.id, request.openInstanceId,
    request.baseRevision, request.operationId, operation.identity]);
  const previous = currentCreates.get(projects);
  if (request.checkOnly) {
    if (previous?.state.kind === 'working') return unknownOutcome('仍在保存，请稍后查询。');
    return projects.transact<T | FailedCreation>(request.projectRoot, async ({ existingDocument: { project: disk } }) => {
      const active = getSnapshot(request.projectRoot);
      if (!active || !matchesSession(active) || disk.id !== request.project.id) return unknownOutcome();
      const record = currentCreates.get(projects);
      if (record?.state.kind === 'working') return unknownOutcome('仍在保存，请稍后查询。');
      if (record?.key === key && record.state.kind === 'unsettled') {
        if ((active.revision !== request.baseRevision || !sameProject(active.project, request.project)) &&
          (active.revision !== request.baseRevision + 1 || !sameProject(active.project, disk))) {
          return unknownOutcome('工程已有其他修改，不能结算原操作。');
        }
        const outcome = await record.state.recovery.reconcile(disk);
        if (outcome === 'unknown' || (outcome === 'committed' && !settleSave(disk))) return unknownOutcome();
        const result = outcome === 'committed' ? disk :
          { ok: false as const, message: outcome === 'not-committed-preserved'
            ? '确认未保存，归属不明的文件已保留。可打开项目文件夹检查，或重试。'
            : '确认未保存替身，可以重试创建。' };
        record.state = { kind: 'known', result };
      }
      if (record?.key === key && record.state.kind === 'known') {
        const { result } = record.state;
        if ('ok' in result) return result;
        return (active.revision === request.baseRevision || active.revision === request.baseRevision + 1) &&
          sameProject(result, disk) ? operation.success(result) : unknownOutcome();
      }
      const hasCommit = operation.hasCommit(disk);
      if (active.revision === request.baseRevision + 1 && sameProject(active.project, disk) && hasCommit) return operation.success(disk);
      const previousSettled = record?.state.kind === 'known';
      const saved = getSavedProject(request.projectRoot) ?? request.project;
      if ((!record || (record.key !== key && previousSettled)) &&
        active.revision === request.baseRevision && sameProject(active.project, request.project) &&
        sameProject(saved, disk) && !hasCommit) {
        return { ok: false, message: '没有收到本次创建，已核对工程，可以重试。' };
      }
      return unknownOutcome();
    }).catch(() => unknownOutcome());
  }
  if (previous?.key === key) {
    return previous.state.kind === 'known' ? response(previous.state.result) : unknownOutcome();
  }
  if (previous?.state.kind === 'working' || previous?.state.kind === 'unsettled') return unknownOutcome();
  const record: GenesisCreateRecord = { key, state: { kind: 'working' } };
  currentCreates.set(projects, record);
  try {
    const result = await operation.create(settleSave);
    record.state = { kind: 'known', result };
    return response(result);
  } catch (error) {
    if (error instanceof AssetImportSaveUncertain) {
      record.state = { kind: 'unsettled', recovery: error };
      return unknownOutcome();
    }
    const cause = error instanceof Error ? error.cause : undefined;
    const message = cause instanceof Error ? cause.message : error instanceof Error ? error.message : '无法完成创建。';
    const result = { ok: false as const, message };
    record.state = { kind: 'known', result };
    return result;
  }
}

/** All resource paths and bytes stay Main-owned. */
export function commitGenesisActor(
  request: GenesisActorRequest,
  importer: AssetImportService,
  projects: ProjectService,
  getSnapshot: ReadSnapshot,
  getSavedProject: (root: string) => Project | null,
  settleRecoveredSave: SettleRecoveredSave,
): Promise<GenesisActorResponse> {
  return commitTrackedGenesisProject(request, projects, getSnapshot, getSavedProject, settleRecoveredSave, {
    identity: request.actor,
    hasCommit(project) {
      const actor = project.characters.find(character => character.id === request.operationId);
      return actor?.name === request.actor.name &&
        actor.mode === (request.actor.template === 'rig' ? 'adaptive-parts' : 'single-image') &&
        (actor.appearanceStatus === 'placeholder') === request.actor.placeholder;
    },
    success: project => ({
      ok: true as const, project, characterId: request.operationId,
      savedRevision: request.baseRevision + 1, operationId: request.operationId,
    }),
    create: settle => create(request, importer, settle),
  });
}

async function create(request: GenesisActorRequest, importer: AssetImportService,
  settleRecoveredSave: (project: Project) => boolean): Promise<Project | FailedCreation> {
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
      : result.project;
  } finally {
    await rm(temp, { recursive: true, force: true }).catch(() => undefined);
  }
}
