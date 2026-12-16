import { librarySlotKey, previewResourceLibraryCharacterSync } from '../../domain/services/ResourceLibraryCharacterSync';
import path from 'node:path';
import type { ProjectResourceImportChooseRequest } from '../../shared/project-resource-import-api';
import type { ResourceLibraryOperation } from '../../shared/resource-library-api';
import type { LocalResourceLibraryService } from '../services/LocalResourceLibraryService';
import type { ProjectResourceImportService } from '../services/ProjectResourceImportService';
import type { AssetImportRevisionSnapshot } from '../services/AssetImportService';

export interface ResourceLibraryAccess {
  library: LocalResourceLibraryService;
  resources: Pick<ProjectResourceImportService, 'selectSourceProject'> & Partial<Pick<ProjectResourceImportService, 'hasActiveLibrarySelection'>>;
  readLibraryProject?: (projectRoot: string) => Promise<AssetImportRevisionSnapshot['project']>;
  readSnapshot: (projectRoot: string) => (AssetImportRevisionSnapshot & { projectRoot: string }) | null;
}

export async function runLibraryOperation(access: ResourceLibraryAccess, directory: string, operation: ResourceLibraryOperation,
  scope?: ProjectResourceImportChooseRequest) {
  if (operation.kind === 'browse') return { directoryName: path.basename(directory), entries: await access.library.list(directory, operation.filters) };
  if (operation.kind === 'edit') return { entry: await access.library.editEntry(directory, operation.entryId, operation.patch) };
  if (operation.kind === 'purge-plan' || operation.kind === 'purge') {
    const inUse = () => access.resources.hasActiveLibrarySelection?.(operation.entryId, operation.versionId) ?? false;
    return operation.kind === 'purge-plan'
      ? { plan: await access.library.planPurge(directory, operation.entryId, operation.versionId, inUse) }
      : { purged: await access.library.purgeVersion(directory, operation.entryId, operation.versionId, inUse) };
  }
  if (!scope) throw new Error('请先打开工程。');
  const snapshot = access.readSnapshot(scope.projectRoot);
  if (!snapshot || snapshot.project.id !== scope.project.id || snapshot.revision !== scope.baseRevision ||
      snapshot.openInstanceId !== scope.openInstanceId) throw new Error('工程版本已变化，请重新打开资源库操作。');
  if (operation.kind === 'publish') {
    const published = await access.library.publishCharacter({ ...operation, libraryDirectory: directory,
      sourceProjectRoot: snapshot.projectRoot, expectedProject: snapshot.project });
    return { entry: published.entry };
  }
  if (operation.kind === 'publish-resource') {
    const published = await access.library.publishResource({ ...operation, libraryDirectory: directory,
      sourceProjectRoot: snapshot.projectRoot, expectedProject: snapshot.project });
    return { entry: published.entry };
  }
  if (operation.kind === 'sync') {
    const character = snapshot.project.characters.find(item => item.id === operation.characterId);
    const link = character?.importProvenance?.library;
    if (!character || !link || !access.readLibraryProject) throw new Error('此角色未关联已安装的资源来源。');
    if (link.mode === 'independent') throw new Error('独立角色不接收旧来源的更新。');
    const prior = await access.library.resolveVersion(directory, link.entryId, link.versionId);
    const latest = await access.library.resolveVersion(directory, link.entryId, operation.versionId);
    if (latest.entry.versions.findIndex(item => item.id === latest.version.id) <
        latest.entry.versions.findIndex(item => item.id === prior.version.id)) throw new Error('只能跟随比当前版本新的发布。');
    const previous = await access.readLibraryProject(prior.projectRoot);
    const next = await access.readLibraryProject(latest.projectRoot);
    const readEarlier = access.readLibraryProject;
    const earlierVersions = new Map(await Promise.all([...new Set(Object.values(link.pendingSlots ?? {}))].map(async id => {
      try {
        const resolved = await access.library.resolveVersion(directory, link.entryId, id);
        return [id, await readEarlier(resolved.projectRoot)] as const;
      } catch { return [id, null] as const; }
    })).then(rows => rows.filter((row): row is readonly [string, typeof previous] => row[1] !== null)));
    const context = { earlierVersions, partMap: operation.partMap,
      resetSlots: new Set(operation.resetSlots?.map(slot => librarySlotKey(slot.sourcePartId, slot.skinId))) };
    const sync = previewResourceLibraryCharacterSync(snapshot.project, character.id, previous, next, context);
    if (latest.entry.retired) return { sync, retired: true };
    if (link.mode !== 'follow' || latest.version.id === prior.version.id && !link.pendingSlots && !sync.changes.some(row => row.status === 'update')) return { sync };
    await access.library.rememberProject(link.entryId, snapshot.projectRoot);
    const selection = await access.resources.selectSourceProject(
      { projectRoot: snapshot.projectRoot, project: snapshot.project, baseRevision: snapshot.revision, openInstanceId: scope.openInstanceId },
      latest.projectRoot, false, false, { entryId: link.entryId, versionId: latest.version.id, characterId: latest.characterId,
        sync: { installedCharacterId: character.id, previous, context } });
    return { selection, sync };
  }
  await access.library.rememberProject(operation.entryId, snapshot.projectRoot);
  const { projectRoot, characterId, entry, version } = await access.library.resolveVersion(directory, operation.entryId, operation.versionId);
  if (entry.retired) throw new Error('此条目已经退役，现有工程保留原版本。');
  const selection = await access.resources.selectSourceProject(
    { projectRoot: snapshot.projectRoot, project: snapshot.project, baseRevision: snapshot.revision, openInstanceId: scope.openInstanceId },
    projectRoot, ['character-action', 'character-pose', 'character-skin'].includes(entry.kind), entry.kind === 'whole-shot', { entryId: entry.id, versionId: version.id,
      characterId, resource: { kind: entry.kind, id: entry.definitionId } });
  return { selection };
}
