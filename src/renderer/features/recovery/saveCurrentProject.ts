import type {
  ProjectOperationResponse,
  ProjectSaveRequest,
  ProjectTrackedSaveRequest,
} from '../../../shared/project-api';
import type { AutosaveAcknowledgedBaseline } from './buildAutosaveShotUpdate';
import {
  EditorProjectStore,
  type SaveAcknowledgement,
} from '../../stores/EditorProjectStore';

export interface ProjectSaveApi {
  save(request: ProjectSaveRequest): Promise<ProjectOperationResponse>;
  saveTracked?(request: ProjectTrackedSaveRequest): Promise<ProjectOperationResponse>;
}

export type EditorProjectSaveResult =
  | {
      ok: true;
      value: Extract<ProjectOperationResponse, { ok: true }>['value'];
      savedRevision: number;
      acknowledgement: SaveAcknowledgement;
    }
  | {
      ok: false;
      error: Extract<ProjectOperationResponse, { ok: false }>['error'];
      savedRevision: number;
    };

export async function saveCurrentProject(
  api: ProjectSaveApi,
  store: EditorProjectStore,
  acknowledged?: AutosaveAcknowledgedBaseline | null,
): Promise<EditorProjectSaveResult> {
  const snapshot = store.getSnapshot();
  if (!snapshot) throw new Error('No project is open.');
  if (!snapshot.dirty) throw new Error('The current project is clean.');
  const savedRevision = snapshot.revision;
  const response = acknowledged?.snapshot === snapshot && acknowledged.instanceId === store.getProjectInstanceId() &&
    api.saveTracked
    // Do not replay the full save after an attempted tracked write: a lost
    // acknowledgement doesn't prove that the atomic rename did not occur.
    ? await api.saveTracked({
        projectRoot: snapshot.projectRoot,
        projectId: snapshot.project.id,
        openInstanceId: acknowledged.instanceId,
        revision: savedRevision,
        updateToken: acknowledged.token,
      })
    : await api.save({
        projectRoot: snapshot.projectRoot,
        project: snapshot.project,
        revision: savedRevision,
      });
  if (!response.ok) {
    return {
      ...response,
      savedRevision,
    };
  }
  return {
    ...response,
    savedRevision,
    acknowledgement: store.markSaved(
      response.value.project,
      savedRevision,
    ),
  };
}
