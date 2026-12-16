import path from 'node:path';
import type { ProjectResourceImportChooseRequest } from '../../shared/project-resource-import-api';
import type { ResourceLibraryOperation } from '../../shared/resource-library-api';
import type { LocalResourceLibraryService } from '../services/LocalResourceLibraryService';
import type { ProjectResourceImportService } from '../services/ProjectResourceImportService';
import type { AssetImportRevisionSnapshot } from '../services/AssetImportService';

export interface ResourceLibraryAccess {
  library: LocalResourceLibraryService;
  resources: Pick<ProjectResourceImportService, 'selectSourceProject'>;
  readSnapshot: (projectRoot: string) => (AssetImportRevisionSnapshot & { projectRoot: string }) | null;
}

export async function runLibraryOperation(access: ResourceLibraryAccess, directory: string, operation: ResourceLibraryOperation,
  scope?: ProjectResourceImportChooseRequest) {
  if (operation.kind === 'browse') return { directoryName: path.basename(directory), entries: await access.library.list(directory, operation.filters) };
  if (operation.kind === 'edit') return { entry: await access.library.editEntry(directory, operation.entryId, operation.patch) };
  if (!scope) throw new Error('请先打开工程。');
  const snapshot = access.readSnapshot(scope.projectRoot);
  if (!snapshot || snapshot.project.id !== scope.project.id || snapshot.revision !== scope.baseRevision ||
      snapshot.openInstanceId !== scope.openInstanceId) throw new Error('工程版本已变化，请重新打开资源库操作。');
  if (operation.kind === 'publish') {
    const published = await access.library.publishCharacter({ ...operation, libraryDirectory: directory,
      sourceProjectRoot: snapshot.projectRoot, expectedProject: snapshot.project });
    return { entry: published.entry };
  }
  const { projectRoot, characterId, entry, version } = await access.library.resolveVersion(directory, operation.entryId, operation.versionId);
  const selection = await access.resources.selectSourceProject(
    { projectRoot: snapshot.projectRoot, project: snapshot.project, baseRevision: snapshot.revision, openInstanceId: scope.openInstanceId },
    projectRoot, false, false, { entryId: entry.id, versionId: version.id, characterId });
  return { selection };
}
