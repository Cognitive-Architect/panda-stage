import type {
  ProjectOperationResponse,
  ProjectSaveRequest,
  ProjectSaveInvokeResponse,
  ProjectTrackedSaveRequest,
} from '../../../shared/project-api';
import type { AutosaveAcknowledgedBaseline } from './buildAutosaveShotUpdate';
import {
  EditorProjectStore,
  type SaveAcknowledgement,
  type EditorProjectSnapshot,
} from '../../stores/EditorProjectStore';

export interface ProjectSaveApi {
  save(request: ProjectSaveRequest): Promise<ProjectSaveInvokeResponse>;
  saveTracked?(request: ProjectTrackedSaveRequest): Promise<ProjectSaveInvokeResponse>;
}

export type EditorProjectSaveResult =
  | {
      ok: true;
      value: Extract<ProjectOperationResponse, { ok: true }>['value'];
      savedRevision: number;
      acknowledgement: SaveAcknowledgement;
      fileVersion?: string;
      nextUpdateToken?: string;
    }
  | {
      ok: false;
      error: Extract<ProjectOperationResponse, { ok: false }>['error'];
      savedRevision: number;
    };

/** A successful disk save and its secondary performance-history write are
 * independent outcomes. Newer edits must not disappear behind that warning. */
export function formatProjectSaveFeedback(
  result: Extract<EditorProjectSaveResult, { ok: true }>,
  current: EditorProjectSnapshot | null,
): string {
  const stale = result.acknowledgement === 'stale';
  const issues = result.value.savedPerformanceIssues ?? [];
  const liveRevision = current?.dirty && current.revision > result.savedRevision
    ? current.revision : undefined;
  const saved = stale
    ? `已保存修订 ${result.savedRevision}，${liveRevision !== undefined
        ? `但编辑器中的修订 ${liveRevision} 仍有未保存更改。`
        : '但编辑器状态已变化，请核对未保存更改。'}`
    : issues.length ? '工程已保存。' : '项目已保存。';
  if (!issues.length) return saved;

  const shots = issues.map(({ shotId, pending, omitted }) => {
    const name = result.value.project.shots.find(shot => shot.id === shotId)?.name ?? shotId;
    const details = [...(pending ? [`${pending} 项待补存`] : []), ...(omitted ? [`${omitted} 项不能补存`] : [])];
    return `${name}（${details.join('，')}）`;
  });
  return saved + `旧动作未存下：${shots.join('、')}。` +
    (issues.some(issue => issue.pending > 0)
      ? '请到对应镜头的「排练 → 已存动作」查看并补存可重试项。'
      : '请到对应镜头的「排练 → 已存动作」查看省略项；上次有效记录仍保留。');
}

export async function saveCurrentProject(
  api: ProjectSaveApi,
  store: EditorProjectStore,
  acknowledged?: AutosaveAcknowledgedBaseline | null,
): Promise<EditorProjectSaveResult> {
  const snapshot = store.getSnapshot();
  if (!snapshot) throw new Error('No project is open.');
  if (!snapshot.dirty) throw new Error('The current project is clean.');
  const savedRevision = snapshot.revision;
  const instanceId = store.getProjectInstanceId();
  const response = acknowledged?.snapshot === snapshot && acknowledged.instanceId === instanceId &&
    api.saveTracked
    // Do not replay the full save after an attempted tracked write: a lost
    // acknowledgement doesn't prove that the atomic rename did not occur.
    ? await api.saveTracked({
        projectRoot: snapshot.projectRoot,
        projectId: snapshot.project.id,
        openInstanceId: acknowledged.instanceId,
        revision: savedRevision,
        updateToken: acknowledged.token,
        receiptOnly: true,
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
  let fileVersion: string | undefined;
  let nextUpdateToken: string | undefined;
  let value: Extract<ProjectOperationResponse, { ok: true }>['value'];
  if ('receipt' in response) {
    const { proof, receipt } = response;
    if (acknowledged?.snapshot !== snapshot || proof.projectRoot !== snapshot.projectRoot ||
        proof.openInstanceId !== instanceId || proof.revision !== savedRevision ||
        proof.projectId !== snapshot.project.id || proof.updateToken !== acknowledged.token) {
      throw new Error('保存回执与请求的工程版本不符。');
    }
    const { fileVersion: receiptVersion, ...documentMeta } = receipt;
    fileVersion = receiptVersion;
    nextUpdateToken = proof.nextUpdateToken;
    value = { ...documentMeta, project: snapshot.project };
  } else {
    value = response.value;
  }
  return {
    ok: true,
    value,
    savedRevision,
    acknowledgement: store.getProjectInstanceId() === instanceId
      ? store.markSaved(value.project, savedRevision) : 'stale',
    ...(fileVersion ? { fileVersion } : {}),
    ...(nextUpdateToken ? { nextUpdateToken } : {}),
  };
}
