import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';
import type { ProjectResourceImportChooseResponse } from '../../shared/project-resource-import-api';
import type { AssetImportRevisionSnapshot } from '../services/AssetImportService';
import { ProjectResourceImportServiceError, type ProjectResourceImportService } from '../services/ProjectResourceImportService';

type Command = Extract<DesktopAutomationRendererRequest['command'], { name: 'resource.source' }>;

export function createDesktopAutomationResourceSource(
  resources: Pick<ProjectResourceImportService, 'selectSourceProject'>,
  readSnapshot: (root: string) => (AssetImportRevisionSnapshot & { projectRoot: string }) | null,
): (projectRoot: string, command: Command) => Promise<ProjectResourceImportChooseResponse> {
  return async (projectRoot, command) => {
    const target = readSnapshot(projectRoot);
    if (!target || target.project.id !== command.session.projectId ||
      target.openInstanceId !== command.session.instanceId || target.revision !== command.expectedRevision) {
      return { ok: false, error: { code: 'PROJECT_RESOURCE_TARGET_STALE', projectRoot,
        message: '工程会话或版本已变化，请重新读取。' } };
    }
    try {
      return await resources.selectSourceProject({ projectRoot: target.projectRoot, project: target.project,
        baseRevision: target.revision, openInstanceId: command.session.instanceId }, command.sourceRoot, true, command.includeWholeShots ?? false);
    } catch (error) {
      return { ok: false, error: { code: error instanceof ProjectResourceImportServiceError ? error.code : 'PROJECT_RESOURCE_OPERATION_FAILED',
        projectRoot: target.projectRoot, message: error instanceof ProjectResourceImportServiceError ? error.message : '无法读取来源工程。' } };
    }
  };
}
