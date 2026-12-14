import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import type { FlaCharacterCreateOutcome } from '../../shared/fla-character-create-api';
import { createCharacterFromPreparedParts, FlaCharacterCreateOperationError, type FlaCharacterCreateApi } from
  '../features/fla-import/createCharacterFromPreparedParts';
import { editorProjectStore, type EditorProjectSnapshot } from '../stores/EditorProjectStore';

type Command<Name extends 'fla.parts.import' | 'fla.parts.import.status'> = Extract<DesktopAutomationRendererRequest['command'], { name: Name }>;
const stale = { ok: false, code: 'STALE_SESSION', message: 'The target Project session is no longer active.' } as const;

function scopedSnapshot(request: DesktopAutomationRendererRequest, command: Command<'fla.parts.import' | 'fla.parts.import.status'>) {
  const snapshot = editorProjectStore.getSnapshot();
  const { session } = command;
  return snapshot && request.sessionId === session.sessionId && snapshot.project.id === session.projectId &&
    editorProjectStore.getProjectInstanceId() === session.instanceId ? snapshot : null;
}

const summarize = (result: FlaCharacterCreateOutcome) => ({
  operationId: result.operationId, characterId: result.characterId, voiceProfileId: result.voiceProfileId,
  assets: result.assets.map(({ assetId, status }) => ({ assetId, status })), savedRevision: result.savedRevision,
});

export async function executeDesktopFlaParts(
  request: DesktopAutomationRendererRequest, command: Command<'fla.parts.import'>, api: FlaCharacterCreateApi,
  sync: (snapshot: EditorProjectSnapshot) => Promise<void>, canStart: () => boolean,
): Promise<DesktopAutomationResult> {
  const before = scopedSnapshot(request, command);
  if (!before) return stale;
  if (before.revision !== command.expectedRevision) return { ok: false, code: 'REVISION_CONFLICT', message: 'The target Project changed.' };
  if (command.confirmation.capability !== 'EDITABLE_PARTS_READY') return { ok: false, code: 'INVALID_REQUEST', message: 'Choose an editable Parts plan.' };
  if (!canStart() || Date.now() >= request.deadlineMs) return { ok: false, code: 'UNAVAILABLE', message: 'The editor is not ready for Parts import.' };
  let started = false;
  try {
    const result = await createCharacterFromPreparedParts({
      preview: { ...command.confirmation, ok: true }, name: command.title, operationId: command.operationId, api: {
        createCharacterFromParts: value => {
          started = true;
          return api.createCharacterFromParts(value);
        },
        getCharacterCreateStatus: value => api.getCharacterCreateStatus(value),
      },
      ensureMainSnapshot: async snapshot => {
        await sync(snapshot);
        if (scopedSnapshot(request, command) !== snapshot || !canStart() || Date.now() >= request.deadlineMs) {
          throw new Error('The editor changed or the request expired before Parts import.');
        }
      },
    });
    return { ok: true, data: { ...summarize(result), status: 'COMMITTED',
      editorSynced: scopedSnapshot(request, command)?.project.characters.some(({ id }) => id === result.characterId) ?? false } };
  } catch (error) {
    if (!started) return { ok: false, code: 'UNAVAILABLE', message: 'The editor could not prepare this Project for Parts import.' };
    if (error instanceof FlaCharacterCreateOperationError && error.code && !['OPERATION_IN_PROGRESS', 'OPERATION_ID_CONFLICT'].includes(error.code)) {
      return { ok: false, code: error.code === 'STALE_PROJECT' ? 'REVISION_CONFLICT'
        : error.code === 'PLAN_EXPIRED' ? 'NOT_FOUND' : 'COMMAND_FAILED', message: error.message,
        ...(error.code === 'RECOVERY_REQUIRED' ? { recovery: { reason: 'rollback' as const } } : {}) };
    }
    return { ok: false, code: 'COMMAND_FAILED', outcomeUnknown: true, recovery: { reason: 'unknown' },
      message: 'Use fla.parts.import.status with the original operationId before retrying.' };
  }
}

export async function readDesktopFlaPartsImportStatus(
  request: DesktopAutomationRendererRequest, command: Command<'fla.parts.import.status'>,
  api: Pick<FlaCharacterCreateApi, 'getCharacterCreateStatus'>,
): Promise<DesktopAutomationResult> {
  const snapshot = scopedSnapshot(request, command);
  if (!snapshot) return stale;
  const status = await api.getCharacterCreateStatus({ format: 'panda-fla-character-create-status', version: 1,
    operationId: command.operationId, projectRoot: snapshot.projectRoot, projectId: snapshot.project.id });
  const after = scopedSnapshot(request, command);
  if (!after) return stale;
  if (!status.ok) return { ok: false, code: 'COMMAND_FAILED', message: status.error.message };
  if (status.status !== 'COMMITTED') return { ok: true, data: status };
  return { ok: true, data: { ...summarize(status.result), status: status.status,
    editorSynced: after.project.characters.some(({ id }) => id === status.result.characterId) } };
}
