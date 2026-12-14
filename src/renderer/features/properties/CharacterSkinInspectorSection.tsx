import { useState } from 'react';
import {
  assignCharacterSkinToTargets,
  classifyCharacterCompatibility,
  replaceCharacterDefinitionInPlace,
  restoreParkedRigDataOnCharacter,
  setCharacterDefaultSkin,
  upsertCharacterSkinEvent,
  type Project,
  type Shot,
} from '../../../domain';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { Button } from '../../ui';

export interface CharacterSkinInspectorSectionProps {
  readonly project: Project;
  readonly shot: Shot;
  readonly layerId: string | null;
  readonly currentTimeMs: number;
  readonly disabled?: boolean;
}

/**
 * R007 (Q67–Q78 / U16–U18): Formal inspector controls for Character named skins
 * (default skin, per-instance skin assignment, timeline skin switch event) and
 * lossless in-place character definition replacement with parked backlog recovery.
 */
export function CharacterSkinInspectorSection({
  project,
  shot,
  layerId,
  currentTimeMs,
  disabled = false,
}: CharacterSkinInspectorSectionProps): React.JSX.Element | null {
  const [selectedSwapTargetId, setSelectedSwapTargetId] = useState('');
  const [status, setStatus] = useState('');

  const layer = layerId ? shot.layers.find((candidate) => candidate.id === layerId) : undefined;
  if (!layer || layer.source.kind !== 'character') return null;

  const character = project.characters.find(
    (candidate) => candidate.id === (layer.source as { characterId: string }).characterId,
  );
  if (!character) return null;

  const skins = character.mode !== 'composite' ? (character.skins ?? []) : [];
  const otherCharacters = project.characters.filter((candidate) => candidate.id !== character.id);
  const effectiveSwapTargetId = otherCharacters.some((c) => c.id === selectedSwapTargetId)
    ? selectedSwapTargetId
    : (otherCharacters[0]?.id ?? '');
  const swapTarget = otherCharacters.find((c) => c.id === effectiveSwapTargetId);
  const compatibility = swapTarget ? classifyCharacterCompatibility(character, swapTarget) : null;
  const hasParked = Boolean(layer.parkedRigPerformance || layer.parkedRigBacklog?.length);
  const activeSkinId =
    typeof layer.characterAppearance?.skinId === 'string' ? layer.characterAppearance.skinId : '';

  const locked = disabled || layer.locked;
  const commit = (label: string, run: () => { project: Project; message: string }) => {
    if (locked) return;
    try {
      const outcome = run();
      if (outcome.project !== project) {
        editorProjectStore.updateProject(outcome.project, label);
      }
      setStatus(outcome.message);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : '皮肤或角色迁移失败。');
    }
  };

  return (
    <section
      className="character-skin-inspector"
      aria-label="皮肤与角色迁移"
      data-testid="character-skin-inspector"
    >
      <div className="character-skin-header">
        <strong>皮肤与角色迁移</strong>
        <span>{skins.length} 套皮肤</span>
      </div>

      {skins.length > 0 ? (
        <div className="character-skin-controls">
          <select
            aria-label="当前实例皮肤"
            data-testid="character-skin-select"
            value={activeSkinId}
            disabled={locked}
            onChange={(event) => {
              const nextSkinId = event.target.value || undefined;
              commit('切换角色实例皮肤', () => ({
                project: assignCharacterSkinToTargets(
                  project,
                  [{ shotId: shot.id, layerId: layer.id }],
                  nextSkinId,
                ).project,
                message: nextSkinId ? '已切换当前实例皮肤。' : '已恢复角色默认外观。',
              }));
            }}
          >
            <option value="">跟随默认外观</option>
            {skins.map((skin) => (
              <option key={skin.id} value={skin.id}>
                {skin.name}
                {character.mode !== 'composite' && character.defaultSkinId === skin.id ? '（默认）' : ''}
              </option>
            ))}
          </select>
          {activeSkinId ? (
            <>
              <Button
                type="button"
                variant="secondary"
                disabled={locked}
                data-testid="character-skin-set-default"
                onClick={() =>
                  commit('设为角色默认皮肤', () => ({
                    project: setCharacterDefaultSkin(project, character.id, activeSkinId),
                    message: '已设为角色默认皮肤。',
                  }))
                }
              >
                设为默认
              </Button>
              <Button
                type="button"
                variant="secondary"
                disabled={locked || currentTimeMs >= shot.durationMs}
                data-testid="character-skin-insert-event"
                onClick={() =>
                  commit('插入时间轴换肤事件', () => ({
                    project: upsertCharacterSkinEvent(
                      project,
                      shot.id,
                      layer.id,
                      currentTimeMs,
                      activeSkinId,
                    ).project,
                    message: `已在 ${currentTimeMs}ms 插入换肤事件。`,
                  }))
                }
              >
                当前帧换肤
              </Button>
            </>
          ) : null}
        </div>
      ) : null}

      {otherCharacters.length > 0 ? (
        <div className="character-swap-controls" data-testid="character-swap-controls">
          <select
            aria-label="原地替换目标角色"
            data-testid="character-swap-select"
            value={effectiveSwapTargetId}
            disabled={locked}
            onChange={(event) => setSelectedSwapTargetId(event.target.value)}
          >
            {otherCharacters.map((candidate) => (
              <option key={candidate.id} value={candidate.id}>
                {candidate.name}
              </option>
            ))}
          </select>
          {compatibility ? (
            <span data-testid="character-swap-compatibility">
              兼容性：{compatibility.grade}
            </span>
          ) : null}
          <Button
            type="button"
            variant="secondary"
            disabled={locked || !effectiveSwapTargetId}
            data-testid="character-swap-apply"
            onClick={() =>
              commit('原地替换角色定义', () => {
                const res = replaceCharacterDefinitionInPlace(project, {
                  shotId: shot.id,
                  layerId: layer.id,
                  targetCharacterId: effectiveSwapTargetId,
                });
                return {
                  project: res.project,
                  message: `已替换角色（迁移 ${res.migratedTrackCount} 条轨道，无损停靠 ${res.parkedTrackCount} 条不兼容轨道）。`,
                };
              })
            }
          >
            原地替换角色
          </Button>
        </div>
      ) : null}

      {hasParked ? (
        <div className="character-parked-recovery" data-testid="character-parked-recovery">
          <span>存在待恢复迁移数据（{(layer.parkedRigBacklog?.length ?? 0) + (layer.parkedRigPerformance ? 1 : 0)} 份记录）</span>
          <Button
            type="button"
            variant="secondary"
            disabled={locked}
            data-testid="character-restore-parked"
            onClick={() =>
              commit('恢复待恢复角色表演数据', () => {
                const res = restoreParkedRigDataOnCharacter(project, shot.id, layer.id);
                return {
                  project: res.project,
                  message:
                    res.restoredCount > 0
                      ? `已恢复 ${res.restoredCount} 项兼容表演/控制器/外观数据。`
                      : '当前角色暂无可恢复的兼容停靠数据。',
                };
              })
            }
          >
            恢复兼容停靠数据
          </Button>
        </div>
      ) : null}

      {status ? (
        <output className="character-skin-status" data-testid="character-skin-status">
          {status}
        </output>
      ) : null}
    </section>
  );
}
