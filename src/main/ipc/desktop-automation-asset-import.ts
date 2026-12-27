import { declaredMimeTypeForAssetPath, type AssetImportResponse } from '../../shared/asset-import-api';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';
import { AssetImportServiceError, type AssetImportRevisionSnapshot, type AssetImportService } from '../services/AssetImportService';
import { withVideoFrames } from './asset-import-video-frames';
import type { LibraryVideoReader } from './desktop-automation-library';
import { withSpriteSheet } from './asset-import-sprite-sheet';
import { prepareImageSequence } from './asset-import-image-sequence';
import { assetImportFailure } from './asset-import-result';

type Request = Extract<DesktopAutomationRendererRequest['command'], { name: 'asset.import' }>;
type Command = Omit<Request, 'session'> & {
  session: Request['session'] | Pick<Request['session'], 'projectId' | 'instanceId'>;
};

export function createDesktopAutomationAssetImporter(
  importer: Pick<AssetImportService, 'importCandidates'>,
  readSnapshot: (root: string) => (AssetImportRevisionSnapshot & { projectRoot: string }) | null,
  video?: LibraryVideoReader,
): (projectRoot: string, command: Command) => Promise<AssetImportResponse> {
  return async (projectRoot, command) => {
    const snapshot = readSnapshot(projectRoot);
    if (!snapshot || snapshot.project.id !== command.session.projectId ||
      snapshot.openInstanceId !== command.session.instanceId || snapshot.revision !== command.expectedRevision) {
      return assetImportFailure(new AssetImportServiceError('ASSET_IMPORT_STALE_REVISION', projectRoot,
        '工程会话或版本已变化，请重新读取。'), projectRoot);
    }
    try {
      const commitSequence = async ({ candidates, completion }: Awaited<ReturnType<typeof prepareImageSequence>>) => {
        const operation = await importer.importCandidates({
          projectRoot: snapshot.projectRoot, project: snapshot.project, baseRevision: snapshot.revision, candidates,
        }, completion, command.session.instanceId);
        return { ok: true, status: 'completed', ...operation } as const;
      };
      if (command.videoFrames || command.videoAudio) {
        if (command.videoFrames && command.videoAudio) throw Error('请分别导入画面和声音。');
        if (command.imageSequence || command.paths.length !== 1) throw Error('请指定一个视频或动图。');
        if (!video) throw Error('暂时无法解码视频，请先导入为参考。');
        return await withVideoFrames(video, {
          file: command.paths[0]!, expectedSourceVersion: command.expectedSourceVersion,
          extract: command.videoFrames ?? { mode: 'audio', ...command.videoAudio },
          referenceRange: command.referenceRange, openInstanceId: command.session.instanceId,
        }, commitSequence);
      }
      if (command.imageSequence) {
        if (command.paths.length !== 1 || command.referenceRange || command.expectedSourceVersion) {
          throw Error('请指定一个素材库目录和要导入的图片序列。');
        }
        if (command.imageSequence.sheet) {
          return await withSpriteSheet(command.paths[0]!, command.imageSequence, command.session.instanceId, commitSequence);
        }
        return await commitSequence(await prepareImageSequence(command.paths[0]!, command.imageSequence, command.session.instanceId));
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
