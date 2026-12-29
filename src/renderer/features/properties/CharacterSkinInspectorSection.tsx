import { SupplementControls } from './SupplementControls';
import { CharacterSkinRecolorControls } from './CharacterSkinRecolorControls';
import { useLayoutEffect, useState } from 'react';
import { previewCharacterReplacementMotion } from '../../../domain/services/CharacterSkinAndMigrationService';
import {
  assignCharacterSkinToTargets,
  computeCharacterStructureSignature,
  previewCharacterDefinitionReplacement,
  replaceCharacterDefinitionInPlace,
  restoreParkedRigDataOnCharacter,
  setCharacterDefaultSkin,
  upsertCharacterSkinEvent,
  upsertCharacterSkin,
  resolveActiveSkinIdAtTime,
  resolveCharacterPartVisualSource,
  type CharacterSkin,
  type Project,
  type Shot,
} from '../../../domain';
import type { CharacterReplacementMappingOverrides } from '../../../domain/models/characterSkin';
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
  const [migrateDialogues, setMigrateDialogues] = useState(false);
  useLayoutEffect(() => {
    setMigrateDialogues(false);
  }, [project, shot.id, layerId, selectedSwapTargetId]);
  const [skinName, setSkinName] = useState('');
  const [swapDraft, setSwapDraft] = useState<{ scope: string; overrides: CharacterReplacementMappingOverrides }>();
  const [status, setStatus] = useState('');
  const [motionPreview, setMotionPreview] = useState<{ project: Project; key: string;
    rows: ReturnType<typeof previewCharacterReplacementMotion> }>();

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
  const dialogueCount = shot.dialogues.filter(dialogue => dialogue.speakerLayerId === layer.id).length;
  const scope = JSON.stringify([project.id, shot.id, layer.id, character.id, swapTarget?.id,
    character.mode === 'adaptive-parts' ? computeCharacterStructureSignature(character) : character.mode,
    swapTarget?.mode === 'adaptive-parts' ? computeCharacterStructureSignature(swapTarget) : swapTarget?.mode]);
  const targetOverrides = swapDraft?.scope === scope ? swapDraft.overrides : undefined;
  const compatibility = swapTarget ? previewCharacterDefinitionReplacement(character, swapTarget, targetOverrides) : null;
  const motionPreviewKey = JSON.stringify([scope, targetOverrides?.partMap, targetOverrides?.boneMap]);
  const previewRows = motionPreview?.project === project && motionPreview.key === motionPreviewKey ? motionPreview.rows : undefined;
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

      {character.mode !== 'composite' ? (
        <details key={character.id}>
          <summary>保存或重命名皮肤</summary>
          <input aria-label="皮肤名称" value={skinName} disabled={locked} onChange={event => setSkinName(event.target.value)} />
          <Button type="button" variant="secondary" disabled={locked || !skinName.trim()} onClick={() =>
            commit('从当前外观保存皮肤', () => {
              const skinId = resolveActiveSkinIdAtTime(character, layer, shot.timelineEvents, currentTimeMs);
              const source = skins.find(skin => skin.id === skinId);
              const appearance = layer.characterAppearance;
              const baseAssetId = character.mode === 'single-image' ? character.baseAssetId : undefined;
              const baseImage = project.assets.find(asset => asset.id === baseAssetId && asset.kind === 'image');
              const baseWhole = character.mode === 'single-image' && baseImage?.kind === 'image'
                ? { assetId: baseImage.id, framing: character.singleImageFraming ?? {
                    width: baseImage.width, height: baseImage.height, scale: 1, offsetX: 0, offsetY: 0,
                  } } : undefined;
              const baseParts = character.mode === 'adaptive-parts'
                ? Object.fromEntries(character.parts.flatMap(part => {
                    const visual = resolveCharacterPartVisualSource(part);
                    return visual.kind === 'image' ? [[part.partId, visual] as const] : [];
                  })) : undefined;
              const draft: CharacterSkin = {
                ...(baseWhole ? { whole: baseWhole } : {}),
                ...(baseParts && Object.keys(baseParts).length ? { partImages: baseParts } : {}),
                ...source, id: crypto.randomUUID(), name: skinName.trim(),
                ...(appearance?.whole ? { whole: appearance.whole } : {}),
                ...(appearance?.partImages || source?.partImages ? { partImages: { ...baseParts, ...source?.partImages, ...appearance?.partImages } } : {}),
                ...(appearance?.expressionImages ? { expressionImages: { ...source?.expressionImages, ...appearance.expressionImages } } : {}),
                ...(appearance?.poseImages ? { poseImages: { ...source?.poseImages, ...appearance.poseImages } } : {}),
                ...(appearance?.mouthOpenAssetId ? { mouthOpenAssetId: appearance.mouthOpenAssetId } : {}),
              };
              return { project: upsertCharacterSkin(project, character.id, draft), message: `已保存「${draft.name}」。` };
            })}>保存当前外观</Button>
          {activeSkinId && skins.some(skin => skin.id === activeSkinId) ? (
            <Button type="button" variant="secondary" disabled={locked || !skinName.trim()} onClick={() =>
              commit('重命名当前实例所用皮肤', () => {
                const skin = skins.find(item => item.id === activeSkinId)!;
                return { project: upsertCharacterSkin(project, character.id, { ...skin, name: skinName.trim() }),
                  message: '已重命名皮肤。' };
              })}>重命名所选</Button>
          ) : null}
        </details>
      ) : null}

      <SupplementControls project={project} shot={shot} layer={layer} disabled={disabled}/>
      {character.mode === 'adaptive-parts' && <CharacterSkinRecolorControls
        key={`${project.id}:${shot.id}:${layer.id}:${resolveActiveSkinIdAtTime(character, layer, shot.timelineEvents, currentTimeMs)}`}
        project={project} shot={shot} layer={layer} sourceSkinId={resolveActiveSkinIdAtTime(character, layer, shot.timelineEvents, currentTimeMs)}
        timeMs={currentTimeMs} disabled={locked} />}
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
          {compatibility && (compatibility.parts.length > 0 || compatibility.bones.length > 0) && <details>
            <summary>查看并调整对应部位</summary>
            {([
              ['partMap', '部件', compatibility.parts, compatibility.targetParts],
              ['boneMap', '骨骼', compatibility.bones, compatibility.targetBones],
            ] as const).map(([key, label, rows, choices]) => rows.length > 0 && <div key={key}>
              <strong>{label}</strong>
              {rows.map(row => {
                const mappedToOthers = new Set(rows.filter(other => other.sourceId !== row.sourceId).map(other => other.targetId));
                const manual = targetOverrides?.[key]?.[row.sourceId];
                return <label key={row.sourceId}>{row.sourceName}
                  <select aria-label={`${label}对应：${row.sourceName}`} disabled={locked}
                    value={manual === null ? 'skip' : manual ?? 'auto'} onChange={event => {
                      const value = event.currentTarget.value;
                      const next = { ...targetOverrides?.[key] };
                      if (value === 'auto') delete next[row.sourceId];
                      else next[row.sourceId] = value === 'skip' ? null : value;
                      setSwapDraft({ scope, overrides: { ...targetOverrides, [key]: next } });
                    }}>
                    <option value="auto">{row.status === 'matched' ? `已匹配：${choices.find(item => item.id === row.targetId)?.name}`
                      : row.status === 'ambiguous' ? '有多个候选，请选择' : '未匹配'}</option>
                    <option value="skip">保留原轨，不迁移</option>
                    {choices.filter(item => !mappedToOthers.has(item.id) || item.id === manual).map(item =>
                      <option key={item.id} value={item.id}>{item.name}{item.slot ? `（${item.slot}）` : ''}</option>)}
                  </select>
                </label>;
              })}
            </div>)}
          </details>}
          {character.mode === 'adaptive-parts' && swapTarget?.mode === 'adaptive-parts' && <>
            <Button type="button" variant="secondary" disabled={locked} onClick={() => {
              try {
                const rows = previewCharacterReplacementMotion(project, { shotId: shot.id, layerId: layer.id,
                  targetCharacterId: swapTarget.id, targetOverrides });
                setMotionPreview({ project, key: motionPreviewKey, rows });
                setStatus('');
              } catch (cause) { setStatus(cause instanceof Error ? cause.message : '无法预览位移轴。'); }
            }}>预览混轴与烘焙范围</Button>
            {previewRows && (previewRows.length ? <ul>{previewRows.map((row, index) =>
              <li key={index}>{row.kind === 'native' ? '原生骨轨' : '通用动作'} · {row.slots.join('、')} ·
                {' '}{row.startMs}–{row.endMs} 毫秒 · {row.canBake ? '可逐帧烘焙' : '不可安全烘焙，保留原轨'}</li>)}</ul>
              : <p>没有需要逐帧烘焙的混轴。</p>)}
            <label>
              <input type="checkbox" checked={!!previewRows?.some(row => row.canBake) && !!targetOverrides?.bakeMixedAxes}
                disabled={locked || !previewRows?.some(row => row.canBake)}
                onChange={event => setSwapDraft({ scope, overrides: { ...targetOverrides, bakeMixedAxes: event.target.checked } })} />
              仅对预览中可烘焙的混合位移轴逐帧烘焙
            </label>
          </>}
          {dialogueCount > 0 && (
            <label>
              <input type="checkbox" checked={migrateDialogues} disabled={locked}
                onChange={event => setMigrateDialogues(event.currentTarget.checked)} />
              保留原录音并转交 {dialogueCount} 句台词
            </label>
          )}
          <Button
            type="button"
            variant="secondary"
            disabled={locked || !effectiveSwapTargetId || (dialogueCount > 0 && !migrateDialogues)}
            data-testid="character-swap-apply"
            onClick={() =>
              commit('原地替换角色定义', () => {
                const res = replaceCharacterDefinitionInPlace(project, {
                  shotId: shot.id,
                  layerId: layer.id,
                  targetCharacterId: effectiveSwapTargetId,
                  migrateDialogues,
                  targetOverrides: targetOverrides && { ...targetOverrides, bakeMixedAxes: !!previewRows?.some(row => row.canBake) && !!targetOverrides?.bakeMixedAxes },
                });
                return {
                  project: res.project,
                  message: `已替换角色（迁移 ${res.migratedTrackCount} 条轨道，无损停靠 ${res.parkedTrackCount} 条不兼容轨道）。` +
                    res.mixedAxisSegments.map(item => ` ${item.startMs}–${item.endMs} 毫秒：${item.slots.join('、')}${item.baked
                      ? '的混合轴已烘焙。' : '的混合轴未迁移；其他兼容动作保留。'}`).join(''),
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
