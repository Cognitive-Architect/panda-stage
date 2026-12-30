import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  MouthPoseCategorySchema, CharacterService, resolveCharacterPartVisualSource, resolveExpressionVisualSource,
  type ImageAsset, type MouthPose, type MouthPoseCategory, type MouthPoseSet, type MouthPoseSource, type Project,
} from '../../../domain';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { isWholeFaceMouthSource } from '../../../domain/selectors/characterFaceSource';
import { adoptMouthOpening, mouthOpeningChoices } from '../../../domain/services/MouthOpeningService';
import { isFlaGraphicDefinition } from '../../../domain';
import { GraphicFacePicker, GraphicFacePreview } from './GraphicFacePicker';
import { ImageAssetPicker } from './ImageAssetPicker';
import { useProjectImageThumbnails } from './CharacterIdentity';
import { CharacterCompactObjectRow } from './CharacterCompactObjectRow';
import { getThumbnailFallbackIconKind, ThumbnailStateIcon } from './ThumbnailStateIcon';

const characters = new CharacterService();
const openingLabels = { own: '专属', compatible: '同风格同向', part: '拆取', vector: '可编辑矢量', supplement: '已获准补件' };

export const MOUTH_POSE_LABELS: Record<MouthPoseCategory, string> = {
  rest: '静止', open: '张嘴', wide: '咧嘴', round: '圆嘴', closed: '闭嘴',
};

export type MouthOpeningTrial = {
  readonly base: Project;
  readonly candidate: Project;
  readonly instanceId: ReturnType<typeof editorProjectStore.getProjectInstanceId>;
  readonly characterId: string;
  readonly scope: string;
  readonly openPoseId: string;
  readonly restPoseId: string;
  readonly label: string;
};

export function MouthPoseSetEditor({ characterId, defaultOpen = false, disabled, onPreviewPose, previewPoseId,
  onOpeningTrial, active = true, openingTrialScope = '', openingTrialReady = true }: {
  characterId: string;
  defaultOpen?: boolean;
  disabled?: boolean;
  onPreviewPose?: (id: string | null) => void;
  previewPoseId?: string | null;
  onOpeningTrial?: (trial: MouthOpeningTrial | null) => void;
  active?: boolean;
  openingTrialScope?: string;
  openingTrialReady?: boolean;
}) {
  const snapshot = useSyncExternalStore(editorProjectStore.subscribePresentation, editorProjectStore.getSnapshot, editorProjectStore.getSnapshot);
  const projectInstanceId = editorProjectStore.getProjectInstanceId();
  const character = snapshot?.project.characters.find((item) => item.id === characterId);
  const [selectedId, setSelectedId] = useState('');
  const [initialMouth, setInitialMouth] = useState<{ projectRoot: string; characterId: string; partId: string }>();
  const [initialPick, setInitialPick] = useState<{ target: typeof initialMouth; source: MouthPoseSource }>();
  const [expanded, setExpanded] = useState(defaultOpen);
  const [error, setError] = useState('');
  const [openingTrial, setOpeningTrial] = useState<MouthOpeningTrial | null>(null);
  const onOpeningTrialRef = useRef(onOpeningTrial);
  onOpeningTrialRef.current = onOpeningTrial;
  const clearOpeningTrial = () => {
    setOpeningTrial(null);
    onOpeningTrialRef.current?.(null);
  };
  const [visibleImageIds, setVisibleImageIds] = useState<readonly string[]>([]);
  const set = character?.mouthPoseSet;
  const pose = set?.poses.find((candidate) => candidate.id === selectedId) ?? set?.poses[0];
  const [poseNameDraft, setPoseNameDraft] = useState(pose?.name ?? '');
  useEffect(() => {
    setPoseNameDraft(pose?.name ?? '');
  }, [pose?.id, pose?.name]);
  const onPreviewPoseRef = useRef(onPreviewPose);
  onPreviewPoseRef.current = onPreviewPose;
  const contextKey = `${projectInstanceId ?? ''}\u0000${snapshot?.projectRoot ?? ''}\u0000${characterId}`;
  const previousContextKeyRef = useRef(contextKey);
  useEffect(() => {
    if (previousContextKeyRef.current === contextKey) return;
    previousContextKeyRef.current = contextKey;
    setSelectedId('');
    setInitialMouth(undefined);
    setInitialPick(undefined);
    setExpanded(defaultOpen);
    setError('');
    setOpeningTrial(null);
    onOpeningTrialRef.current?.(null);
    onPreviewPoseRef.current?.(null);
  }, [contextKey, defaultOpen]);
  const projectAssets = snapshot?.project.assets;
  const project = snapshot?.project;
  const trialCurrent = openingTrial !== null && openingTrial.base === project && openingTrial.instanceId === projectInstanceId &&
    openingTrial.characterId === characterId && openingTrial.scope === openingTrialScope && active && expanded && !disabled;
  useEffect(() => {
    if (openingTrial && !trialCurrent) {
      setOpeningTrial(null);
      onOpeningTrialRef.current?.(null);
    }
  }, [openingTrial, trialCurrent]);
  const openings = useMemo(() => expanded && project ? mouthOpeningChoices(project, characterId) : [],
    [expanded, project, characterId]);
  const images = useMemo(() => projectAssets?.filter((asset) => asset.kind === 'image') ?? [], [projectAssets]);
  const pickerSource = pose?.source ?? (initialPick?.target === initialMouth ? initialPick?.source : undefined);
  const selectedAssetId = pickerSource?.kind === 'image' ? pickerSource.assetId : null;
  const thumbnailAssets = useMemo(() => {
    if (!expanded) return [];
    const ids = new Set(visibleImageIds);
    if (selectedAssetId) ids.add(selectedAssetId);
    for (const item of set?.poses ?? []) {
      if (item.source.kind === 'image') ids.add(item.source.assetId);
    }
    return images.filter((asset): asset is ImageAsset => ids.has(asset.id));
  }, [expanded, images, selectedAssetId, set?.poses, visibleImageIds]);
  const { thumbnails, onThumbnailError } = useProjectImageThumbnails(snapshot?.projectRoot ?? null, thumbnailAssets, snapshot?.project ?? null);
  if (!snapshot || !character) return null;

  const needsMouthTarget = !pose && character.mode === 'adaptive-parts' && !character.faceBinding;
  const mouthTargets = character.mode === 'adaptive-parts'
    ? character.parts.filter(part => part.partId !== character.faceBinding?.targetPartId) : [];
  const mouthPart = character.mode === 'adaptive-parts' && initialMouth?.projectRoot === snapshot.projectRoot &&
    initialMouth.characterId === character.id
    ? mouthTargets.find((part) => part.partId === initialMouth.partId)
    : undefined;
  const partSource = !pose && mouthPart ? resolveCharacterPartVisualSource(mouthPart) : undefined;
  const scopedGraphic = partSource?.kind === 'fla-graphic' && (
    partSource.nodePath || partSource.regionRef || partSource.regionVector || partSource.instanceTransformOverrides
  ) ? partSource.animationId : undefined;
  const imageMapping = partSource?.kind === 'image' ? partSource.imageMapping : undefined;
  // The Part asset already contains the crop pixels. Its mapping places those pixels
  // at the original position, which the independent mouth replacement preserves.
  const partImage = partSource?.kind === 'image' && imageMapping
    ? images.find((asset) => asset.id === partSource.assetId &&
      asset.width === Math.round(imageMapping.crop.width * imageMapping.exportScale) &&
      asset.height === Math.round(imageMapping.crop.height * imageMapping.exportScale))
    : undefined;
  const partGraphic = partSource?.kind === 'fla-graphic'
    ? snapshot.project.animations.find((animation) => animation.id === partSource.animationId && isFlaGraphicDefinition(animation))
    : undefined;
  const needsExplicitSource = Boolean(partSource && (
    partSource.kind === 'image' ? !partImage :
      scopedGraphic || !partGraphic?.frames[partSource.poseFrameOrdinal ?? 0]
  ));
  const explicitSource = initialPick?.target === initialMouth ? initialPick?.source : undefined;
  const validExplicitSource = explicitSource?.kind === 'image'
    ? images.some((asset) => asset.id === explicitSource.assetId)
    : Boolean(explicitSource && explicitSource.animationId !== scopedGraphic &&
      snapshot.project.animations.some((item) => item.id === explicitSource.animationId &&
        isFlaGraphicDefinition(item) && item.frames[explicitSource.firstFrame]));

  function save(next: MouthPoseSet) {
    try {
      const current = editorProjectStore.getSnapshot();
      if (
        !current ||
        current.project !== snapshot!.project ||
        editorProjectStore.getProjectInstanceId() !== projectInstanceId
      ) {
        return;
      }
      const project = characters.setMouthPoseSet(current.project, characterId, next);
      if (project === current.project) return;
      editorProjectStore.updateProject(project, '配置口型姿态');
      setError('');
    } catch {
      setError('无法保存口型，请检查姿态素材和绑定目标。');
    }
  }

  function changePose(update: Partial<MouthPose>) {
    if (!set || !pose) return;
    save({ ...set, poses: set.poses.map((item) => item.id === pose.id ? { ...pose, ...update } : item) });
  }

  function addPose(wholeFace?: { name: string; source: MouthPoseSource }) {
    if (!character || (needsMouthTarget && !mouthPart) || (needsExplicitSource && !validExplicitSource)) return;
    const expression = character.expressions?.find((item) => item.id === character.defaultExpressionId);
    const graphic = snapshot?.project.animations.find(isFlaGraphicDefinition);
    const initialSource = needsExplicitSource ? explicitSource :
      partImage ? { kind: 'image' as const, assetId: partImage.id } :
      partSource?.kind === 'fla-graphic'
        ? { kind: 'fla-graphic' as const, animationId: partSource.animationId, firstFrame: partSource.poseFrameOrdinal ?? 0 }
        : undefined;
    const source = wholeFace?.source ?? pose?.source ?? initialSource ?? (
      expression ? resolveExpressionVisualSource(expression) :
      images[0] ? { kind: 'image' as const, assetId: images[0].id } :
        graphic ? { kind: 'fla-graphic' as const, animationId: graphic.id, firstFrame: 0 } : null);
    if (!source) { setError('请先导入一张嘴部或表情图片，或一个 Graphic 元件。'); return; }
    const id = crypto.randomUUID();
    const target = wholeFace ? { kind: 'face' as const } : pose?.target ?? (mouthPart
      ? { kind: 'mouth' as const, partId: mouthPart.partId } : { kind: 'face' as const });
    const newPose: MouthPose = { id, name: wholeFace?.name ?? (set ? `姿态 ${set.poses.length + 1}` : '静止'), source, target };
    save(set ? { ...set, poses: [...set.poses, newPose] } : {
      poses: [newPose], restPoseId: id, driveMode: 'mouth-poses',
      analyzerMapping: { rest: id, open: id, wide: id, round: id, closed: id },
    });
    setSelectedId(id);
  }

  const expressions = character.mode === 'adaptive-parts' && character.faceBinding?.keepBase &&
    set?.poses.some(item => item.target.kind === 'mouth')
    ? character.expressions?.filter(item => !isWholeFaceMouthSource(character, resolveExpressionVisualSource(item))) : undefined;
  const mapped = Boolean(pose && set && Object.values(set.analyzerMapping).includes(pose.id));
  const inUse = Boolean(pose && snapshot.project.shots.some((shot) => shot.timelineEvents.some((event) =>
    event.type === 'mouth-pose' && event.poseId === pose.id)));
  function reorder(delta: number) {
    if (!set || !pose) return;
    const index = set.poses.indexOf(pose);
    const nextIndex = index + delta;
    if (nextIndex < 0 || nextIndex >= set.poses.length) return;
    const poses = [...set.poses];
    poses.splice(index, 1);
    poses.splice(nextIndex, 0, pose);
    save({ ...set, poses });
  }
  const targetPicker = character.mode === 'adaptive-parts' ? (
    <label>替换目标 <select value={pose?.target.kind === 'face' ? 'face' : pose?.target.partId ?? mouthPart?.partId ?? (needsMouthTarget ? '' : 'face')}
      onChange={(event) => {
        const partId = event.currentTarget.value;
        if (pose) changePose({ target: partId === 'face' ? { kind: 'face' } : { kind: 'mouth', partId } });
        else setInitialMouth(partId === 'face' ? undefined : { projectRoot: snapshot.projectRoot, characterId: character.id, partId });
      }}>
      {needsMouthTarget ? <option value="" disabled>请选择嘴部零件</option> : <option value="face" disabled={!character.faceBinding}>整脸</option>}
      {mouthTargets.map((part) => <option key={part.partId} value={part.partId}>{part.displayName ?? '独立部件'}</option>)}
    </select></label>
  ) : null;
  function chooseSource(source: MouthPoseSource) {
    if (pose) changePose({ source });
    else setInitialPick({ target: initialMouth, source });
  }
  const renderPoseThumbnail = (item: MouthPose) => {
    if (item.source.kind === 'fla-graphic') {
      return <GraphicFacePreview source={item.source} label={item.name} />;
    }
    const assetId = item.source.assetId;
    const state = thumbnails[assetId];
    return state?.status === 'ready'
      ? <img alt="" decoding="async" onError={() => onThumbnailError(assetId)} src={state.dataUrl} />
      : <ThumbnailStateIcon kind={getThumbnailFallbackIconKind(state, {
        assetConfigured: true, assetResolved: images.some((asset) => asset.id === assetId),
      })} />;
  };
  const sourcePicker = expanded && (pose || needsExplicitSource) ? (
    <GraphicFacePicker source={pickerSource?.kind === 'fla-graphic' ? pickerSource : undefined}
      key={`source:${pose?.id ?? mouthPart?.partId}`} disabled={disabled} includeInternalFrames
      excludeAnimationId={needsExplicitSource ? scopedGraphic : undefined} onChange={chooseSource}
      testId="mouth-pose-source">
      <ImageAssetPicker label="姿态图片" assets={images} selectedAssetId={selectedAssetId} thumbnails={thumbnails}
        onVisibleCandidatesChange={setVisibleImageIds} onThumbnailError={onThumbnailError}
        onChange={(assetId) => { if (assetId) chooseSource({ kind: 'image', assetId }); }} />
    </GraphicFacePicker>
  ) : null;
  const activePreviewingPose = Boolean(previewPoseId && set?.poses.some((item) => item.id === previewPoseId));
  return <details className="character-mouth-pose-settings" data-testid="mouth-pose-settings"
    open={expanded}
    onToggle={(event) => {
      const open = event.currentTarget.open;
      setExpanded(open);
      if (!open) {
        clearOpeningTrial();
        onPreviewPose?.(null);
      }
    }}>
    <summary>可编辑口型</summary>
    <fieldset disabled={disabled}>
      {set ? <label>播放模式 <select value={set.driveMode} onChange={(event) =>
        save({ ...set, driveMode: event.currentTarget.value as MouthPoseSet['driveMode'] })}>
        <option value="mouth-poses">口型帧</option><option value="asset-loop">素材循环</option>
      </select></label> : null}
      {!pose ? targetPicker : null}
      {needsExplicitSource ? <>
        <p>请在下方选择一张独立的嘴部图片，或选择只包含嘴部的元件及对应帧。</p>
        {sourcePicker}
      </> : null}
      <button type="button" onClick={() => addPose()}
        disabled={(needsMouthTarget && !mouthPart) || (needsExplicitSource && !validExplicitSource) ||
          (set?.poses.length ?? 0) >= 64}>添加姿态</button>
      {expressions?.length ? <select aria-label="添加自带嘴表情" value="" disabled={set?.poses.length === 64}
        onChange={event => {
          const expression = expressions.find(item => item.id === event.currentTarget.value);
          if (expression) addPose({ name: expression.name, source: resolveExpressionVisualSource(expression) });
        }}>
        <option value="" disabled>添加自带嘴表情</option>
        {expressions.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select> : null}
      {set && pose ? <>
        {openings.length > 0 && <select aria-label="补齐张嘴" value="" onChange={event => {
          const choice = openings[Number(event.currentTarget.value)];
          if (!choice || !project || editorProjectStore.getSnapshot()?.project !== project ||
              editorProjectStore.getProjectInstanceId() !== projectInstanceId) return;
          try {
            // The same formal transform prepares an immutable candidate. It may
            // include a new editable Graphic, but it belongs only to this trial
            // until the captured project/instance is explicitly adopted.
            const candidate = adoptMouthOpening(project, characterId, choice);
            const poses = candidate.characters.find(item => item.id === characterId)!.mouthPoseSet!;
            const trial: MouthOpeningTrial = {
              base: project, candidate, instanceId: projectInstanceId, characterId, scope: openingTrialScope,
              openPoseId: poses.analyzerMapping.open, restPoseId: poses.restPoseId,
              label: choice.label,
            };
            setOpeningTrial(trial);
            onPreviewPose?.(null);
            onOpeningTrialRef.current?.(trial);
            setError('');
          } catch (reason) {
            clearOpeningTrial();
            setError(reason instanceof Error ? reason.message : '无法使用此嘴型。');
          }
        }}>
          <option value="" disabled>补齐张嘴</option>
          {openings.map((choice, index) => <option key={index} value={index}>{openingLabels[choice.kind]} · {choice.label}</option>)}
        </select>}
        {trialCurrent && openingTrial ? <div>
          <span>{onOpeningTrial ? '试装' : '待采纳'} · {openingTrial.label}</span>
          <button type="button" data-testid="mouth-opening-adopt" disabled={!openingTrialReady}
            title={!openingTrialReady ? '停止试演并确认候选画面可见后采纳' : undefined} onClick={() => {
            if (!openingTrialReady) return;
            const live = editorProjectStore.getSnapshot();
            if (!live || live.project !== openingTrial.base || editorProjectStore.getProjectInstanceId() !== openingTrial.instanceId ||
                openingTrial.scope !== openingTrialScope || !active || disabled) {
              clearOpeningTrial();
              setError('角色或素材已变化，请重新试装。');
              return;
            }
            try {
              editorProjectStore.updateProject(openingTrial.candidate, '补齐张嘴');
              setSelectedId(openingTrial.openPoseId);
              clearOpeningTrial();
              onPreviewPose?.(openingTrial.openPoseId);
              setError('');
            } catch {
              clearOpeningTrial();
              setError('无法采纳嘴型，请重新试装。');
            }
          }}>采纳</button>
          <button type="button" data-testid="mouth-opening-cancel" onClick={clearOpeningTrial}>取消试装</button>
        </div> : null}
        {expanded ? <div aria-label="口型姿态" className="character-mouth-pose-list" role="group">
          {set.poses.map((item) => <CharacterCompactObjectRow
            key={item.id} title={item.name} disabled={disabled} selected={pose.id === item.id}
            previewing={previewPoseId === item.id} thumbnail={renderPoseThumbnail(item)}
            onSelect={() => {
              clearOpeningTrial();
              setSelectedId(item.id);
              onPreviewPose?.(item.id);
            }} />)}
        </div> : null}
        {activePreviewingPose ? <button type="button" onClick={() => onPreviewPose?.(null)}>停止预览</button> : null}
        <input key={pose.id} aria-label="姿态名称" value={poseNameDraft} maxLength={200}
          onChange={(event) => setPoseNameDraft(event.currentTarget.value)}
          onBlur={() => {
            const name = poseNameDraft.trim();
            if (!name) {
              setPoseNameDraft(pose.name);
              return;
            }
            if (name !== pose.name) changePose({ name });
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === 'Enter') {
              event.preventDefault();
              event.stopPropagation();
              const name = poseNameDraft.trim();
              if (!name) {
                setPoseNameDraft(pose.name);
                return;
              }
              if (name !== pose.name) changePose({ name });
            } else if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              setPoseNameDraft(pose.name);
            }
          }} />
        {targetPicker}
        {sourcePicker}
        <button type="button" disabled={mapped || inUse} title={mapped || inUse ? '此姿态仍被映射或时间段使用' : undefined}
          onClick={() => {
            if (previewPoseId === pose.id) onPreviewPose?.(null);
            save({ ...set, poses: set.poses.filter((item) => item.id !== pose.id) });
          }}>移除姿态</button>
        <button type="button" disabled={set.poses[0] === pose} onClick={() => reorder(-1)}>上移姿态</button>
        <button type="button" disabled={set.poses.at(-1) === pose} onClick={() => reorder(1)}>下移姿态</button>
        <div aria-label="口型映射">
          {MouthPoseCategorySchema.options.map((category) => <label key={category}>
            {MOUTH_POSE_LABELS[category]} <select aria-label={`${MOUTH_POSE_LABELS[category]}映射`} value={set.analyzerMapping[category]}
              onChange={(event) => {
                const id = event.currentTarget.value;
                save({ ...set, restPoseId: category === 'rest' ? id : set.restPoseId,
                  analyzerMapping: { ...set.analyzerMapping, [category]: id } });
              }}>
              {set.poses.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </label>)}
        </div>
      </> : null}
      {error ? <p role="alert">{error}</p> : null}
    </fieldset>
  </details>;
}
