import { declaredMimeTypeForAssetPath, type AssetImportResponse } from '../../shared/asset-import-api';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';
import { AssetImportServiceError, type AssetImportRevisionSnapshot, type AssetImportService } from '../services/AssetImportService';
import { prepareImageSequence } from './asset-import-image-sequence';
import { assetImportFailure } from './asset-import-result';

type Request = Extract<DesktopAutomationRendererRequest['command'], { name: 'asset.import' }>;
type Command = Omit<Request, 'session'> & {
  session: Request['session'] | Pick<Request['session'], 'projectId' | 'instanceId'>;
};

export function createDesktopAutomationAssetImporter(
  importer: Pick<AssetImportService, 'importCandidates'>,
  readSnapshot: (root: string) => (AssetImportRevisionSnapshot & { projectRoot: string }) | null,
): (projectRoot: string, command: Command) => Promise<AssetImportResponse> {
  return async (projectRoot, command) => {
    const snapshot = readSnapshot(projectRoot);
    if (!snapshot || snapshot.project.id !== command.session.projectId ||
      snapshot.openInstanceId !== command.session.instanceId || snapshot.revision !== command.expectedRevision) {
      return assetImportFailure(new AssetImportServiceError('ASSET_IMPORT_STALE_REVISION', projectRoot,
        '工程会话或版本已变化，请重新读取。'), projectRoot);
    }
    try {
      if (command.imageSequence) {
        if (command.paths.length !== 1 || command.referenceRange || command.expectedSourceVersion) {
          throw Error('请指定一个素材库目录和要导入的图片序列。');
        }
        const { candidates, completion } = await prepareImageSequence(command.paths[0]!, command.imageSequence, command.session.instanceId);
        const operation = await importer.importCandidates({
          projectRoot: snapshot.projectRoot, project: snapshot.project, baseRevision: snapshot.revision, candidates,
        }, completion, command.session.instanceId);
        return { ok: true, status: 'completed', ...operation };
      }
      if ((command.expectedSourceVersion || command.referenceRange) && command.paths.length !== 1) {
        throw new AssetImportServiceError('ASSET_IMPORT_OPERATION_FAILED', snapshot.projectRoot,
          '带来源版本的导入只接受一个选中的文件。');
      }
      const operation = await importer.importCandidates({
        projectRoot: snapshot.projectRoot, project: snapshot.project, baseRevision: snapshot.revision,
        candidates: command.paths.map(sourcePath => ({
          sourcePath, declaredMimeType: declaredMimeTypeForAssetPath(sourcePath) ?? 'application/octet-stream',
          expectedSourceVersion: command.expectedSourceVersion, referenceRange: command.referenceRange,
        })),
      }, undefined, command.session.instanceId);
      return { ok: true, status: 'completed', ...operation };
    } catch (error) {
      return assetImportFailure(error, snapshot.projectRoot);
    }
  };
}
