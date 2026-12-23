import { adaptiveCharacterSourceAnchor, PROJECT_HEIGHT, PROJECT_WIDTH, type Point } from '../../../domain';
import type { LayerPlacementOptions } from '../../../domain/services/LayerPlacementService';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { layerStore } from '../../stores/layerStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { timelineUiStore } from '../timeline/timelineUiStore';

/** Character detail bridge into the existing 0:00 LayerStore creation path. */
export function placeCharacterInCurrentShot({
  characterId,
  getCurrentCharacterId,
  defaultTransformPending,
  leaveAssembly,
  reportStatus,
  dropPoint,
  expectedShotId,
  expectedProjectInstanceId,
  expectedSnapshot,
  placement,
}: {
  characterId: string | null;
  getCurrentCharacterId: () => string | null;
  defaultTransformPending: boolean;
  leaveAssembly: () => boolean;
  reportStatus: (message: string) => void;
  dropPoint?: Point;
  expectedShotId?: string | null;
  expectedProjectInstanceId?: number | null;
  expectedSnapshot?: EditorProjectSnapshot;
  placement?: LayerPlacementOptions;
}): boolean {
  const before = editorProjectStore.getSnapshot();
  const liveInstanceId = editorProjectStore.getProjectInstanceId();
  const shotId = shotStore.getCurrentShotId();
  if (
    (expectedSnapshot !== undefined && before !== expectedSnapshot) ||
    (expectedProjectInstanceId !== undefined &&
      (expectedProjectInstanceId === null || liveInstanceId !== expectedProjectInstanceId)) ||
    (expectedShotId !== undefined &&
      (!expectedShotId || shotId !== expectedShotId))
  ) {
    reportStatus('项目或当前镜头已变化，未加入镜头，请重新确认。');
    return false;
  }
  const shot = before?.project.shots.find((candidate) => candidate.id === shotId);
  const character = before?.project.characters.find(
    (candidate) => candidate.id === characterId,
  );
  if (!before || !shot || !character || !characterId) {
    reportStatus('请先打开项目、选择镜头和角色。');
    return false;
  }
  if (defaultTransformPending) {
    reportStatus('先应用角色大小设置。');
    return false;
  }
  if (character.mode !== 'adaptive-parts') {
    const initialExpression = character.expressions.find(
      (candidate) => candidate.id === character.defaultExpressionId,
    );
    if (!initialExpression || (!initialExpression.visualSource && !before.project.assets.some(
      (asset) => asset.kind === 'image' && asset.id === initialExpression.assetId,
    ))) {
      reportStatus('默认表情素材不可用，请先设置默认表情。');
      return false;
    }
  }
  if (!leaveAssembly()) return false;

  const currentContext = (): {
    snapshot: EditorProjectSnapshot;
    character: NonNullable<typeof character>;
    shotDurationMs: number;
  } | null => {
    const snapshot = editorProjectStore.getSnapshot();
    if (
      snapshot !== before ||
      editorProjectStore.getProjectInstanceId() !== liveInstanceId ||
      shotStore.getCurrentShotId() !== shotId ||
      getCurrentCharacterId() !== characterId
    ) return null;
    const liveShot = snapshot.project.shots.find((candidate) => candidate.id === shotId);
    const liveCharacter = snapshot.project.characters.find(
      (candidate) => candidate.id === characterId,
    );
    if (!liveShot || !liveCharacter) return null;
    return { snapshot, character: liveCharacter, shotDurationMs: liveShot.durationMs };
  };

  let live = currentContext();
  if (!live) {
    reportStatus('项目、镜头或角色已变化，请重试。');
    return false;
  }
  const timeline = timelineUiStore.getSnapshot();
  if (dropPoint && timeline.currentTimeMs !== 0) {
    reportStatus('请回到 0:00 再拖入角色。');
    return false;
  }
  if (!dropPoint && (timeline.currentTimeMs !== 0 || timeline.scrollPx !== 0)) {
    timelineUiStore.returnToStart(live.shotDurationMs);
  }
  live = currentContext();
  if (!live || timelineUiStore.getSnapshot().currentTimeMs !== 0) {
    reportStatus('项目、镜头或角色已变化，请重试。');
    return false;
  }
  try {
    const position = dropPoint ?? placement?.position ?? (live.character.mode === 'adaptive-parts'
      ? adaptiveCharacterSourceAnchor(live.snapshot.project, live.character)
      : { x: PROJECT_WIDTH / 2, y: PROJECT_HEIGHT / 2 });
    let layer: ReturnType<typeof layerStore.createAdaptiveCharacter>;
    if (placement) {
      layer = layerStore.placeCharacter(live.character.id, { ...placement, position });
    } else if (live.character.mode === 'adaptive-parts') {
      layer = layerStore.createAdaptiveCharacter(live.character.id, position);
    } else {
      const liveCharacter = live.character;
      const expression = liveCharacter.expressions.find(
        (candidate) => candidate.id === liveCharacter.defaultExpressionId,
      );
      if (!expression || (!expression.visualSource && !live.snapshot.project.assets.some(
        (asset) => asset.kind === 'image' && asset.id === expression.assetId,
      ))) {
        reportStatus('默认表情素材不可用，请先设置默认表情。');
        return false;
      }
      layer = layerStore.createFromAsset({
        version: 2,
        type: 'character-expression',
        assetId: expression.assetId,
        characterId: liveCharacter.id,
        expressionId: expression.id,
        position,
      });
    }
    selectionStore.select(layer.id);
    reportStatus('');
    return true;
  } catch (error) {
    reportStatus(error instanceof Error ? error.message : '角色加入镜头失败。');
    return false;
  }
}
