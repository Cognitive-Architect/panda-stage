import { useContext, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  characterFaceAndMouthPartIds, deleteCharacterBodyPose, duplicateCharacterBodyPoseMirrored, planCharacterBodyPose,
  renameCharacterBodyPose, resolveCharacterBoneTree,
  resolveTimelineFrameTime, saveCharacterBodyPose, saveCharacterBodyPoseAsAction,
  type CharacterBodyPosePlacement,
  type AdaptivePartsCharacter, type CharacterBodyPose, type Layer, type Shot,
} from '../../../domain';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { isEditableKeyboardTarget, isImeComposingEvent, isMenuOrModalKeyboardTarget } from '../../ui/keyboard';
import { Button } from '../../ui/Button';
import { useCharacterArmTool } from '../canvas/CharacterArmTool';
import { AnimationCurveDraftDispatch } from '../timeline/AnimationCurveDraft';
import { timelineUiStore, useTimelineCommittedUi } from '../timeline/timelineUiStore';
import { characterBoneDisplayName } from '../characters/characterView';
import { SetCanvasPropertyPreviewContext, type CanvasPropertyPreview } from './CanvasPropertyPreview';
import { CharacterBodyPoseGallery } from './CharacterBodyPoseGallery';
import { CharacterMirrorPreview } from './CharacterMirrorPreview';

const POSE_AXES = [
  ['transform.offsetX', '水平位移'], ['transform.offsetY', '垂直位移'], ['transform.rotationDeg', '旋转'],
  ['transform.scaleX', '水平缩放'], ['transform.scaleY', '垂直缩放'],
] as const;
type PoseAxis = (typeof POSE_AXES)[number][0];

interface CharacterBodyPoseControlProps {
  snapshot: EditorProjectSnapshot;
  shot: Shot;
  layer: Layer;
  taskActive?: boolean;
  embedded?: boolean;
  onKneePoseArrival?: () => void;
}

export function CharacterBodyPoseControl(props: CharacterBodyPoseControlProps): React.JSX.Element | null {
  const characterId = props.layer.source.kind === 'character' ? props.layer.source.characterId : undefined;
  const character = props.snapshot.project.characters.find(({ id }) => id === characterId);
  return character?.mode === 'adaptive-parts'
    ? <BodyPoseForm key={`${editorProjectStore.getProjectInstanceId()}:${character.id}`} {...props} character={character} />
    : null;
}

function BodyPoseForm({ snapshot, shot, layer, character, taskActive = true, embedded = false, onKneePoseArrival }: CharacterBodyPoseControlProps & {
  character: AdaptivePartsCharacter;
}): React.JSX.Element {
  const { currentTimeMs, characterMotionAutoKey, actionReferenceDraft } = useTimelineCommittedUi();
  const currentLayerId = useSyncExternalStore(selectionStore.subscribe, selectionStore.getSelectedLayerId);
  const selectedInstance = useSyncExternalStore(selectionStore.subscribe, selectionStore.getCharacterInstanceEditScope);
  const selectedItems = useSyncExternalStore(selectionStore.subscribe, selectionStore.getCharacterInstanceSelection);
  const selectedEventId = useSyncExternalStore(selectionStore.subscribe, selectionStore.getSelectedCharacterActionId);
  const setCanvasDraft = useContext(SetCanvasPropertyPreviewContext);
  const ownedCanvasDraft = useRef<CanvasPropertyPreview | null>(null);
  const onDraft = useContext(AnimationCurveDraftDispatch);
  const draftActive = useRef(false);
  const poseDetails = useRef<HTMLDetailsElement>(null);
  const posePanel = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [name, setName] = useState('');
  const [activePoseId, setActivePoseId] = useState('');
  const [libraryName, setLibraryName] = useState<{ poseId: string; name: string }>();
  const [selectedParts, setSelectedParts] = useState<readonly string[]>([]);
  const [selectedBones, setSelectedBones] = useState<readonly string[]>([]);
  const [captureMode, setCaptureMode] = useState<'whole' | 'selection'>('whole');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [mirrorX, setMirrorX] = useState(false);
  const [axes, setAxes] = useState<PoseAxis[]>(() => POSE_AXES.map(([id]) => id));
  const [onlySelection, setOnlySelection] = useState(false);
  const [destination, setDestination] = useState<'current' | 'base' | 'key' | 'private'>('current');
  const [keepDenseCapture, setKeepDenseCapture] = useState(false);
  const [actionMode, setActionMode] = useState<'pose' | 'range' | 'bake'>('pose');
  const [actionName, setActionName] = useState('');
  const [actionEndDraft, setActionEndDraft] = useState<number>();
  const [preview, setPreview] = useState<{ poseId: string; timeMs: number; revision: number; instance: number | null;
    plan: ReturnType<typeof planCharacterBodyPose> }>();
  const instance = editorProjectStore.getProjectInstanceId();
  const mediaDraft = actionReferenceDraft?.projectInstanceId === instance ? actionReferenceDraft : null;
  const mediaIds = mediaDraft?.selection.kind === 'video' ? [mediaDraft.selection.assetId] :
    mediaDraft?.selection.assetIds ?? [];
  const mediaAssets = mediaIds.map(id => snapshot.project.assets.find(asset => asset.id === id));
  const mediaAvailable = mediaDraft && mediaAssets.every((asset, i) => asset?.sha256 === mediaDraft.hashes[i]);

  const timeMs = resolveTimelineFrameTime(currentTimeMs, shot.durationMs);
  const scope = selectedInstance?.layerId === layer.id && selectedInstance.shotId === shot.id &&
    selectedInstance.projectInstanceId === instance ? selectedInstance : null;
  const address = { shotId: shot.id, layerId: layer.id, timeMs, ...(scope ? { autoKey: characterMotionAutoKey } : {}) };
  const selectedEvent = shot.timelineEvents.find(event => event.id === selectedEventId && event.layerId === layer.id);
  const privateEvent = selectedEvent?.type === 'character-action' ? selectedEvent : undefined;
  const endTime = resolveTimelineFrameTime(actionEndDraft ?? (actionMode === 'pose' ? 1000 : Math.min(shot.durationMs, timeMs + 1000)),
    shot.durationMs);
  const placement: CharacterBodyPosePlacement = {
    mirrorX, properties: axes,
    ...(onlySelection ? {
      partIds: scope ? selectedItems?.kind === 'part' ? selectedItems.ids : [] : selectedParts,
      boneIds: scope ? selectedItems?.kind === 'bone' ? selectedItems.ids : [] : selectedBones,
    } : {}),
    ...(destination === 'private' && privateEvent ? { privateAction: {
      eventId: privateEvent.id, expectedActionId: privateEvent.actionId,
    } } : {}),
  };
  const canPreview = axes.length > 0 && (scope ? Boolean(setCanvasDraft) : Boolean(onDraft));
  const assemblingArm = Boolean(useCharacterArmTool({ ...address, projectInstanceId: instance }).assembly);
  const pose = character.bodyPoses?.find(({ id }) => id === activePoseId) ?? character.bodyPoses?.[0];
  const nextLibraryName = libraryName && libraryName.poseId === pose?.id ? libraryName.name : '';
  const protectedParts = characterFaceAndMouthPartIds(character);
  const bodyParts = character.parts.filter(({ partId, visible }) => visible && !protectedParts.has(partId) &&
    (!layer.shotMotion?.adaptiveBasis || layer.shotMotion.adaptiveBasis.parts.some(({ target, visible }) => visible && target.partId === partId)));
  const tree = resolveCharacterBoneTree(character);
  const bones = tree.ok ? tree.order.flatMap((id, index) => {
    const bone = tree.byId.get(id);
    return bone ? [{ id, name: characterBoneDisplayName(bone, index) }] : [];
  }) : [];
  const captureParts = bodyParts.filter(({ partId }) => scope
    ? captureMode === 'whole' || (selectedItems?.kind === 'part' && selectedItems.ids.includes(partId))
    : selectedParts.includes(partId)).map(({ partId }) => partId);
  const captureBones = bones.filter(({ id }) => scope
    ? captureMode === 'whole' || (selectedItems?.kind === 'bone' && selectedItems.ids.includes(id))
    : selectedBones.includes(id)).map(({ id }) => id);
  const isCurrent = () => taskActive && !assemblingArm && editorProjectStore.getSnapshot() === snapshot &&
    selectionStore.getSelectedLayerId() === currentLayerId &&
    (destination !== 'private' || selectionStore.getSelectedCharacterActionId() === selectedEventId) &&
    editorProjectStore.getProjectInstanceId() === instance && shotStore.getCurrentShotId() === shot.id &&
    resolveTimelineFrameTime(timelineUiStore.getSnapshot().currentTimeMs, shot.durationMs) === timeMs &&
    (!scope || (selectionStore.getCharacterInstanceEditScope() === scope &&
      selectionStore.getCharacterInstanceSelection() === selectedItems &&
      timelineUiStore.getSnapshot().characterMotionAutoKey === characterMotionAutoKey));
  const currentPreview = taskActive && !assemblingArm && preview?.instance === instance && preview?.revision === snapshot.revision &&
    preview.timeMs === timeMs && preview.poseId === pose?.id ? preview : undefined;

  useLayoutEffect(() => {
    setPreview(undefined);
    return () => {
      const prior = ownedCanvasDraft.current;
      if (prior) {
        ownedCanvasDraft.current = null;
        setCanvasDraft?.((current) => current === prior ? null : current);
      } else if (draftActive.current) onDraft?.(null);
      draftActive.current = false;
    };
  }, [assemblingArm, characterMotionAutoKey, currentLayerId, instance, layer.id, onDraft, scope, selectedItems, setCanvasDraft,
    shot.id, snapshot.revision, timeMs, taskActive, mirrorX, axes, onlySelection, destination, selectedEventId, selectedParts, selectedBones]);

  useLayoutEffect(() => {
    if (!onKneePoseArrival) return;
    setDestination('key');
    if (poseDetails.current) {
      poseDetails.current.open = true;
      setExpanded(true);
      poseDetails.current.querySelector('summary')?.focus();
    } else posePanel.current?.focus();
    onKneePoseArrival();
  }, [onKneePoseArrival]);

  function cancelPreview(): void {
    const prior = ownedCanvasDraft.current;
    if (prior) {
      ownedCanvasDraft.current = null;
      setCanvasDraft?.((current) => current === prior ? null : current);
    } else if (draftActive.current) onDraft?.(null);
    draftActive.current = false;
    setPreview(undefined);
    setNotice('');
  }

  useLayoutEffect(() => {
    if (!currentPreview) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || isImeComposingEvent(event) ||
          isEditableKeyboardTarget(event.target) || isMenuOrModalKeyboardTarget(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      cancelPreview();
    };
    window.addEventListener('keydown', escape, true);
    return () => window.removeEventListener('keydown', escape, true);
  }, [currentPreview]);

  function save(): void {
    cancelPreview();
    try {
      if (!isCurrent()) return;
      const project = saveCharacterBodyPose(snapshot.project, { ...address, boneIds: captureBones }, name, captureParts);
      const updated = project.characters.find(({ id }) => id === character.id);
      const saved = updated?.mode === 'adaptive-parts' ? updated.bodyPoses?.at(-1) : undefined;
      const omitted = bodyParts.flatMap(({ partId, displayName }, index) =>
        captureParts.includes(partId) && !saved?.parts.some(part => part.partId === partId)
          ? [displayName ?? `部件 ${index + 1}`] : []);
      editorProjectStore.updateProject(project, '保存身体姿势');
      if (saved) setActivePoseId(saved.id);
      setName('');
      setError('');
      if (omitted.length) setNotice(`无法保存当前姿态的部件：${omitted.join('、')}。可换一帧单独保存。`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法保存身体姿势。');
    }
  }

  function previewPose(selected: CharacterBodyPose): void {
    if (!canPreview || !isCurrent()) return;
    cancelPreview();
    setActivePoseId(selected.id);
    try {
      if (destination === 'private' && !placement.privateAction) throw new Error('请先选中私有动作段。');
      const plan = planCharacterBodyPose(snapshot.project, { ...address,
        ...(destination === 'base' ? { autoKey: false } : destination === 'key' ? { autoKey: true } : {}),
      }, selected.id, placement);
      const list = (ids: readonly string[]) => ids.map(id => selected.parts.find(part => part.partId === id)?.partName ?? id).join('、');
      const feedback = [plan.missingPartIds.length ? `缺少部件：${list(plan.missingPartIds)}` : '',
        plan.missingBoneIds.length ? `缺少 ${plan.missingBoneIds.length} 根骨骼` : '',
        plan.unrepresentablePartIds?.length ? `无法在当前基础或关键帧下应用：${list(plan.unrepresentablePartIds)}` : '',
        plan.actionPartIds.length ? `当前动作占用：${list(plan.actionPartIds)}` : ''].filter(Boolean);
      if (plan.project !== snapshot.project) {
        draftActive.current = true;
        if (scope && setCanvasDraft) {
          const draft: CanvasPropertyPreview = {
            project: plan.project, instance, revision: snapshot.revision, shotId: shot.id, layerId: layer.id, timeMs: currentTimeMs,
            characterPartScope: { instanceEdit: scope, selection: selectedItems, autoKey: characterMotionAutoKey },
          };
          ownedCanvasDraft.current = draft;
          setCanvasDraft(draft);
        } else onDraft?.({ project: plan.project, projectInstanceId: instance, revision: snapshot.revision,
          shotId: shot.id, layerId: layer.id, timeMs });
        setPreview({ poseId: selected.id, timeMs, revision: snapshot.revision, instance, plan });
      } else if (!feedback.length) {
        feedback.push('当前姿势已一致。');
      }
      setNotice(feedback.join('。'));
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法预览身体姿势。');
    }
  }

  function apply(): void {
    if (!draftActive.current || !currentPreview || !isCurrent()) return;
    editorProjectStore.updateProject(currentPreview.plan.project, scope && !characterMotionAutoKey ? '应用实例基础姿势' : '应用身体姿势');
    cancelPreview();
  }

  function saveAction(): void {
    if (!isCurrent()) return;
    cancelPreview();
    try {
      if (actionMode === 'pose' && !pose) throw new Error('请先选一个已保存的姿势。');
      const next = saveCharacterBodyPoseAsAction(snapshot.project, address, actionMode === 'pose'
        ? { kind: 'pose', poseId: pose!.id, durationMs: endTime, placement }
        : { kind: actionMode, startMs: timeMs, endMs: endTime, partIds: captureParts, boneIds: captureBones,
          ...(actionMode === 'bake' ? { compact: !keepDenseCapture } : {}),
          ...(mediaAvailable && timelineUiStore.getSnapshot().actionReferenceDraft === mediaDraft
            ? { reference: mediaDraft.selection } : {}) },
      actionName);
      editorProjectStore.updateProject(next, '另存姿势动作');
      setActionName('');
      setNotice('已另存到角色动作库。');
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法另存动作。');
    }
  }

  function editLibrary(mirror: boolean): void {
    if (!pose || !isCurrent()) return;
    cancelPreview();
    try {
      if (mirror) {
        const result = duplicateCharacterBodyPoseMirrored(snapshot.project, address, pose.id, nextLibraryName);
        editorProjectStore.updateProject(result.project, '另存镜像姿势');
        setActivePoseId(result.poseId);
        if (result.omittedCount) setNotice(`已略过 ${result.omittedCount} 个缺少明确对侧的部件或骨骼。`);
      } else {
        const project = renameCharacterBodyPose(snapshot.project, address, pose.id, nextLibraryName);
        if (project !== snapshot.project) editorProjectStore.updateProject(project, '重命名身体姿势');
      }
      setLibraryName(undefined);
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法修改姿势库。');
    }
  }

  function remove(): void {
    if (!pose) return;
    cancelPreview();
    try {
      if (!isCurrent()) return;
      const project = deleteCharacterBodyPose(snapshot.project, address, pose.id);
      if (project !== snapshot.project) editorProjectStore.updateProject(project, '删除身体姿势');
      setActivePoseId('');
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法删除身体姿势。');
    }
  }

  const body = <>
    {(embedded || expanded) && <CharacterMirrorPreview snapshot={snapshot} shot={shot} layer={layer} character={character}
      disabled={!taskActive || assemblingArm || Boolean(currentPreview)} />}
    {(embedded || expanded) && pose ? <>
      <CharacterBodyPoseGallery project={snapshot.project} projectRoot={snapshot.projectRoot} shot={shot}
        layerId={layer.id} character={character} selectedId={pose.id} disabled={layer.locked || !canPreview || assemblingArm || !taskActive} onSelect={previewPose} />
      <details className="animation-key-selection">
        <summary>管理姿势</summary>
        <div className="animation-curve-fields">
          <label>新名称 <input maxLength={64} value={nextLibraryName} disabled={layer.locked || !taskActive}
            onChange={event => setLibraryName({ poseId: pose.id, name: event.currentTarget.value })} /></label>
          <Button variant="secondary" disabled={layer.locked || !taskActive || !nextLibraryName.trim()}
            onClick={() => editLibrary(false)}>重命名</Button>
          <Button variant="secondary" disabled={layer.locked || !taskActive || !nextLibraryName.trim()}
            onClick={() => editLibrary(true)}>另存镜像</Button>
        </div>
      </details>
      <details className="animation-key-selection">
        <summary>应用位置和镜像</summary>
        <label>写入位置 <select value={destination} onChange={event =>
          setDestination(event.currentTarget.value as typeof destination)}>
          <option value="current">跟随当前编辑方式</option>
          <option value="base">实例基础姿势</option>
          <option value="key">当前帧关键帧</option>
          <option value="private" disabled={!privateEvent}>当前私有动作段</option>
        </select></label>
        <label><input type="checkbox" checked={mirrorX} onChange={event => setMirrorX(event.currentTarget.checked)} />左右镜像</label>
        <label><input type="checkbox" checked={onlySelection} onChange={event => setOnlySelection(event.currentTarget.checked)} />仅当前选区</label>
        <fieldset><legend>要写入的变换轴</legend>
          {POSE_AXES.map(([id, title]) => <label key={id}>
            <input type="checkbox" disabled={layer.locked} checked={axes.includes(id)} onChange={event => {
              const checked = event.currentTarget.checked;
              setAxes(values => checked ? [...values, id] : values.filter(value => value !== id));
            }} />{title}
          </label>)}
        </fieldset>
        <Button variant="secondary" disabled={!canPreview || layer.locked} onClick={() => previewPose(pose)}>预览</Button>
      </details>
      <div className="animation-curve-fields">
      {currentPreview ? <>
        <Button onClick={apply} disabled={layer.locked}>{destination === 'private' ? '写入私有动作' : destination === 'base' || destination === 'current' && scope && !characterMotionAutoKey ? '应用至实例基础' : '应用并落键'}</Button>
        <Button onClick={cancelPreview} variant="secondary">取消预览</Button>
      </> : <Button onClick={remove} disabled={layer.locked} variant="secondary">删除姿势</Button>}
      </div>
    </> : null}
    {bodyParts.length || bones.length ? <details className="animation-key-selection">
      <summary>保存当前姿势</summary>
      {scope ? <div className="animation-curve-fields">
        <label>保存范围<select value={captureMode} onChange={event => setCaptureMode(event.target.value === 'selection' ? 'selection' : 'whole')}>
          <option value="whole">整个实例姿势</option>
          <option value="selection">当前部件或骨骼选区</option>
        </select></label>
        <span>{captureParts.length} 个部件，{captureBones.length} 根骨骼</span>
      </div> : <div className="animation-key-targets">
        {bodyParts.map(({ partId, displayName }, index) => <label key={partId}>
          <input type="checkbox" disabled={layer.locked} checked={selectedParts.includes(partId)} onChange={event => {
            const checked = event.target.checked;
            setSelectedParts(values => checked ? [...values, partId] : values.filter(id => id !== partId));
          }} />{displayName ?? `部件 ${index + 1}`}
        </label>)}
        {bones.map(({ id, name: boneName }) => <label key={id}>
          <input type="checkbox" disabled={layer.locked} checked={selectedBones.includes(id)} onChange={event => {
            const checked = event.target.checked;
            setSelectedBones(values => checked ? [...values, id] : values.filter(value => value !== id));
          }} />{boneName}
        </label>)}
      </div>}
      <div className="animation-curve-fields">
        <label>名称<input maxLength={64} disabled={layer.locked} value={name} onChange={event => setName(event.target.value)} /></label>
        <Button disabled={layer.locked || !taskActive || !name.trim() || captureParts.length + captureBones.length === 0}
          onClick={save}>保存姿势</Button>
      </div>
    </details> : null}
    {(embedded || expanded) && <details className="animation-key-selection">
      <summary>另存为角色动作</summary>
      <div className="animation-curve-fields">
        <label>内容 <select value={actionMode} onChange={event => { setActionMode(event.currentTarget.value as typeof actionMode); setActionEndDraft(undefined); }}>
          <option value="pose" disabled={!pose}>当前保存的姿势</option>
          <option value="range">播放头起的原生轨道</option>
          <option value="bake">播放头起的混合结果（逐帧）</option>
        </select></label>
        <label>{actionMode === 'pose' ? '时长（毫秒）' : '结束（毫秒）'}
          <input type="number" min={0} max={shot.durationMs} value={actionEndDraft ?? endTime}
            onChange={event => setActionEndDraft(event.currentTarget.valueAsNumber || 0)} /></label>
        {actionMode !== 'pose' && mediaDraft && <div>
          <span>{mediaAvailable ? `${mediaAssets[0]?.name} · ${(mediaDraft.selection.startMs / 1000).toFixed(3)} 秒` : '参考已变更，请重新选择。'}</span>
          <Button variant="secondary" onClick={() => timelineUiStore.setActionReferenceDraft(null)}>取消关联</Button>
        </div>}
        {actionMode === 'bake' && <label><input type="checkbox" checked={keepDenseCapture}
          onChange={event => setKeepDenseCapture(event.currentTarget.checked)} />保留每帧关键帧</label>}
        <label>动作名称 <input value={actionName} maxLength={64} onChange={event => setActionName(event.currentTarget.value)} /></label>
        <Button disabled={layer.locked || !taskActive || !actionName.trim() ||
          (actionMode === 'pose' ? !pose || endTime === 0 || !axes.length : endTime <= timeMs || captureParts.length + captureBones.length === 0)}
          onClick={saveAction}>另存动作</Button>
      </div>
    </details>}
    {notice ? <p role="status">{notice}</p> : null}
    {error ? <p role="alert">{error}</p> : null}
  </>;
  if (embedded) {
    return <div ref={posePanel} tabIndex={-1} className="animation-key-selection" data-testid="character-body-pose">{body}</div>;
  }
  return <details ref={poseDetails} className="animation-key-selection" data-testid="character-body-pose" onToggle={(event) => {
    const open = event.currentTarget.open;
    setExpanded(open);
    if (!open) cancelPreview();
  }}>
    <summary>身体姿势</summary>
    {body}
  </details>;
}
