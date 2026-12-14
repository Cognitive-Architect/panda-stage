import { buildEditorStageRenderModel, type Shot } from '../../domain';
import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import type { PandaStageBridge } from '../../shared/ipc/panda-stage-bridge';
import { decodeCanvasImage } from '../features/assets/flaGraphicFramePreview';
import { createShotThumbnailCanvas } from '../features/shots/shotThumbnail';
import { editorProjectStore } from '../stores/EditorProjectStore';

type Command = Extract<DesktopAutomationRendererRequest['command'], { name: 'character.appearance.read' }>;

export async function readDesktopCharacterAppearance(
  request: DesktopAutomationRendererRequest,
  command: Command,
  assets: Pick<PandaStageBridge['assets'], 'readCanvasImage'>,
): Promise<DesktopAutomationResult> {
  const before = editorProjectStore.getSnapshot();
  const { characterId, expressionId, session } = command;
  const matchesSession = () => request.sessionId === session.sessionId &&
    editorProjectStore.getSnapshot()?.project.id === session.projectId &&
    editorProjectStore.getProjectInstanceId() === session.instanceId;
  const stale = { ok: false, code: 'STALE_SESSION', message: 'Observe the Character in the active Project session again.' } as const;
  const expired = { ok: false, code: 'TIMEOUT', message: 'Character appearance observation expired.' } as const;
  if (!before || !matchesSession()) return stale;
  if (Date.now() >= request.deadlineMs) return expired;
  const { project, projectRoot } = before;
  const character = project.characters.find(item => item.id === characterId);
  if (!character) return { ok: false, code: 'NOT_FOUND', message: 'This Character is not present in the active Project.' };
  if (expressionId && !character.expressions?.some(item => item.id === expressionId)) {
    return { ok: false, code: 'NOT_FOUND', message: 'This Expression is not part of the selected Character definition.' };
  }

  const intendedExpressionId = expressionId ?? character.defaultExpressionId;

  // This is a private render input, not a Shot or Layer inserted into the EditorStore.
  const shot: Shot = {
    id: request.requestId, name: 'Character appearance', durationMs: 1000,
    defaultSubtitleStyleId: request.requestId, dialogues: [], audioClips: [],
    timelineEvents: [], backgroundLayerId: null, layers: [{
      id: request.requestId, name: character.name,
      source: { kind: 'character', characterId, ...(intendedExpressionId ? { expressionId: intendedExpressionId } : {}) },
      anchor: 'center', x: 0, y: 0, scaleX: 1, scaleY: 1, flipX: false,
      rotationDeg: 0, opacity: 1, visible: true, zIndex: 0, locked: false,
    }],
  };
  try {
    const { visual } = buildEditorStageRenderModel(project, shot).layers[0]!;
    const { combinedLocalBounds: bounds } = visual;
    const activeExpressionId = visual.activeFace?.currentExpressionId ?? null;
    if (intendedExpressionId && activeExpressionId !== intendedExpressionId) {
      return { ok: false, code: 'UNAVAILABLE', message: 'The requested Expression could not be resolved without fallback.' };
    }
    if (visual.parts.some(part => part.visible !== false && part.vectorSkin?.fallback)) {
      return { ok: false, code: 'UNAVAILABLE', message: 'A Character Part required a vector-skin fallback.' };
    }
    if (!Number.isFinite(bounds.width + bounds.height + bounds.x + bounds.y) || bounds.width <= 0 || bounds.height <= 0) {
      return { ok: false, code: 'UNAVAILABLE', message: 'This Character has no visible, bounded base appearance.' };
    }
    const padding = Math.max(bounds.width, bounds.height) / 40;
    const width = bounds.width + padding * 2;
    const height = bounds.height + padding * 2;
    const canvas = await createShotThumbnailCanvas({
      projectRoot, project,
      shot: { ...shot, layers: [{
        ...shot.layers[0]!, x: padding - bounds.x, y: padding - bounds.y,
      }] },
    }, { viewport: { width, height }, load: async assetId => {
      const asset = project.assets.find(item => item.kind === 'image' && item.id === assetId);
      if (!asset?.sha256) throw new Error('A required Character image has no verified source.');
      const response = await assets.readCanvasImage({ projectRoot, assetId, sha256: asset.sha256 });
      if (!response.ok) throw new Error(response.error.message);
      return decodeCanvasImage(response.bytes, response.mimeType);
    } });
    if (!matchesSession()) return stale;
    if (editorProjectStore.getSnapshot()?.revision !== before.revision) {
      return { ok: false, code: 'REVISION_CONFLICT', message: 'The Project changed during Character observation.' };
    }
    if (Date.now() >= request.deadlineMs) return expired;
    const bytesBase64 = /^data:image\/png;base64,(.+)$/u.exec(canvas.toDataURL('image/png'))?.[1];
    if (!bytesBase64) throw new Error('The Character preview could not be encoded.');
    return { ok: true, data: { characterId, expressionId: activeExpressionId, renderKind: 'definition-base-preview',
      mimeType: 'image/png', width: canvas.width, height: canvas.height, byteLength: Math.floor(bytesBase64.length * 3 / 4)
        - (bytesBase64.endsWith('==') ? 2 : bytesBase64.endsWith('=') ? 1 : 0), bytesBase64 } };
  } catch (error) {
    if (!matchesSession()) return stale;
    if (Date.now() >= request.deadlineMs) return expired;
    return { ok: false, code: 'COMMAND_FAILED', message: error instanceof Error ? error.message : 'The Character preview could not be rendered.' };
  }
}
