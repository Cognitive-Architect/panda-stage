import { useContext, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  characterBodyPoseMirrorAmbiguousBoneIds, characterFaceAndMouthPartIds,
  deleteCharacterBodyPose, duplicateCharacterBodyPoseMirrored, planCharacterBodyPose,
  renameCharacterBodyPose, resolveTimelineFrameTime, saveBodyPoseAsAction, saveCharacterBodyPose,
  type AdaptivePartsCharacter, type CharacterBodyPose, type Layer, type Shot,
} from '../../../domain';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { Button } from '../../ui/Button';
import { useCharacterArmTool } from '../canvas/CharacterArmTool';
import { AnimationCurveDraftDispatch } from '../timeline/AnimationCurveDraft';
import { timelineUiStore, useTimelineUi } from '../timeline/timelineUiStore';
import { CharacterBodyPoseGallery } from './CharacterBodyPoseGallery';
import { characterBoneDisplayName } from '../characters/characterView';

/** #1539 R08: the exact local-application scope a preview was planned with. */
interface BodyPoseApplyScope {
  readonly partIds?: readonly string[];
  readonly boneIds?: readonly string[];
}

interface CharacterBodyPoseControlProps {
  snapshot: EditorProjectSnapshot;
  shot: Shot;
  layer: Layer;
}

export function CharacterBodyPoseControl(props: CharacterBodyPoseControlProps): React.JSX.Element | null {
  const characterId = props.layer.source.kind === 'character' ? props.layer.source.characterId : undefined;
  const character = props.snapshot.project.characters.find(({ id }) => id === characterId);
  return character?.mode === 'adaptive-parts'
    ? <BodyPoseForm key={`${editorProjectStore.getProjectInstanceId()}:${character.id}`} {...props} character={character} />
    : null;
}

function BodyPoseForm({ snapshot, shot, layer, character }: CharacterBodyPoseControlProps & {
  character: AdaptivePartsCharacter;
}): React.JSX.Element {
  const { currentTimeMs, characterActionSegment } = useTimelineUi();
  const onDraft = useContext(AnimationCurveDraftDispatch);
  const draftActive = useRef(false);
  const [expanded, setExpanded] = useState(false);
  const [name, setName] = useState('');
  const [activePoseId, setActivePoseId] = useState('');
  const [selectedParts, setSelectedParts] = useState<readonly string[]>([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  // #1525 pose library state: mirror preview/save, rename draft and an optional
  // Part scope that keeps a local pose from touching other channels.
  const [mirrorPreview, setMirrorPreview] = useState(false);
  const [scopeToSelection, setScopeToSelection] = useState(false);
  // #1539 R08: a local apply can be limited to the selected Bone, including the
  // pure-Bone case where no Part is selected at all.
  const [boneScopeToSelection, setBoneScopeToSelection] = useState(false);
  const [renameDraft, setRenameDraft] = useState<string | null>(null);
  // #1536 Bone scope: capture/apply/convert a real Bone pose next to the
  // existing Part pose, without a second library.
  const [boneScope, setBoneScope] = useState(true);
  const [preview, setPreview] = useState<{ poseId: string; timeMs: number; revision: number; instance: number | null;
    actionSegment: string;
    /** The exact scope and mirror the plan was made with (#1528 R07, #1539 R08). */
    request: BodyPoseApplyScope;
    mirror: boolean;
    plan: ReturnType<typeof planCharacterBodyPose> }>();
  const instance = editorProjectStore.getProjectInstanceId();
  const timeMs = resolveTimelineFrameTime(currentTimeMs, shot.durationMs);
  const address = { shotId: shot.id, layerId: layer.id, timeMs };
  const assemblingArm = Boolean(useCharacterArmTool({ ...address, projectInstanceId: instance }).assembly);
  const pose = character.bodyPoses?.find(({ id }) => id === activePoseId) ?? character.bodyPoses?.[0];
  const protectedParts = characterFaceAndMouthPartIds(character);
  const selectedBoneId = useSyncExternalStore(selectionStore.subscribe, selectionStore.getSelectedBoneId);
  const selectedBoneValid = selectedBoneId &&
    (character.bones ?? []).some((bone) => bone.id === selectedBoneId) ? selectedBoneId : undefined;
  // #1539 R08: a pure-Bone save never depends on a Part selection, so the Bone
  // is captured whenever no Part was chosen; the Part toggle only decides
  // whether it joins a Part pose.
  const captureBoneId = selectedBoneValid && (boneScope || selectedParts.length === 0)
    ? selectedBoneValid
    : undefined;
  const bodyParts = character.parts.filter(({ partId, visible }) => visible && !protectedParts.has(partId) &&
    (layer.animationClip?.version !== 1 || layer.animationClip.targetBases.some(({ target, visible }) => visible && target.partId === partId)));
  /**
   * #1539 R08: the scope the current controls would ask for. A Bone-only scope
   * carries an explicitly empty Part scope, so a preview made with a different
   * target set is never mistaken for the current one.
   */
  const currentScope: BodyPoseApplyScope = {
    ...(scopeToSelection || boneScopeToSelection ? {
      partIds: scopeToSelection ? selectedParts : [],
      boneIds: boneScopeToSelection && selectedBoneValid ? [selectedBoneValid] : [],
    } : {}),
  };
  const currentPreview = !assemblingArm && preview?.instance === instance && preview?.revision === snapshot.revision &&
    preview.actionSegment === JSON.stringify(characterActionSegment) &&
    preview.timeMs === timeMs && preview.poseId === pose?.id &&
    preview.mirror === mirrorPreview &&
    JSON.stringify(preview.request) === JSON.stringify(currentScope)
    ? preview : undefined;

  useLayoutEffect(() => {
    setPreview(undefined);
    return () => {
      if (draftActive.current) {
        draftActive.current = false;
        onDraft?.(null);
      }
    };
  }, [assemblingArm, instance, layer.id, onDraft, shot.id, snapshot.revision, timeMs,
    selectedBoneValid, characterActionSegment]);

  function cancelPreview(): void {
    if (draftActive.current) onDraft?.(null);
    draftActive.current = false;
    setPreview(undefined);
    setNotice('');
  }

  function save(): void {
    cancelPreview();
    try {
      const state = editorProjectStore.getSnapshot();
      if (!state) return;
      const project = saveCharacterBodyPose(state.project, address, name, selectedParts, {
        ...(captureBoneId ? { boneIds: [captureBoneId] } : {}),
      });
      const updated = project.characters.find(({ id }) => id === character.id);
      const saved = updated?.mode === 'adaptive-parts' ? updated.bodyPoses?.at(-1) : undefined;
      const omitted = bodyParts.flatMap(({ partId, displayName }, index) =>
        selectedParts.includes(partId) && !saved?.parts.some(part => part.partId === partId)
          ? [displayName ?? `部件 ${index + 1}`] : []);
      if (captureBoneId && !saved?.bones?.some((bone) => bone.boneId === captureBoneId)) {
        omitted.push('所选骨骼');
      }
      editorProjectStore.updateProject(project, '保存身体姿势');
      if (saved) setActivePoseId(saved.id);
      setName('');
      setError('');
      if (omitted.length) setNotice(`无法保存当前姿态的部件：${omitted.join('、')}。可换一帧单独保存。`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法保存身体姿势。');
    }
  }

  function previewPose(
    selected: CharacterBodyPose,
    mirror = mirrorPreview,
    scope = scopeToSelection,
    boneScoped = boneScopeToSelection,
  ): void {
    if (assemblingArm || !onDraft || editorProjectStore.getSnapshot() !== snapshot) return;
    cancelPreview();
    setActivePoseId(selected.id);
    try {
      // #1528 R07: an enabled local scope with no selected Part is an explicit
      // empty scope; the domain service rejects it instead of planning a full body.
      // #1539 R08: an explicit Bone scope makes the Part scope an explicit empty
      // one, so "only this Bone" can never widen into a whole-body apply.
      const local = scope || boneScoped;
      const boneIds = local ? boneScoped && selectedBoneValid ? [selectedBoneValid] : [] : undefined;
      const partIds = local ? scope ? selectedParts : [] : undefined;
      const request: BodyPoseApplyScope = {
        ...(partIds ? { partIds } : {}),
        ...(boneIds ? { boneIds } : {}),
      };
      const plan = planCharacterBodyPose(snapshot.project, address, selected.id,
        { ...(mirror ? { mirror: true } : {}), ...request });
      const list = (ids: readonly string[]) => ids.map(id => selected.parts.find(part => part.partId === id)?.partName ?? id).join('、');
      const boneList = (ids: readonly string[]) => ids
        .map((id) => (character.bones ?? []).find((bone) => bone.id === id)?.name ?? id).join('、');
      const feedback = [plan.missingPartIds.length ? `缺少部件：${list(plan.missingPartIds)}` : '',
        plan.actionPartIds.length ? `当前动作占用：${list(plan.actionPartIds)}` : '',
        plan.missingBoneIds.length ? `缺少骨骼：${boneList(plan.missingBoneIds)}` : '',
        plan.blockedBoneIds.length ? `骨骼通道由动作占用：${boneList(plan.blockedBoneIds)}` : '',
        plan.ambiguousMirrorBoneIds.length
          ? `对应骨骼不唯一，已原位镜像：${boneList(plan.ambiguousMirrorBoneIds)}` : ''].filter(Boolean);
      if (plan.project !== snapshot.project) {
        draftActive.current = true;
        onDraft({ project: plan.project, projectInstanceId: instance, revision: snapshot.revision,
          shotId: shot.id, layerId: layer.id, timeMs });
        setPreview({
          poseId: selected.id, timeMs, revision: snapshot.revision, instance, plan,
          actionSegment: JSON.stringify(characterActionSegment),
          request: {
            ...(partIds ? { partIds: [...partIds] } : {}),
            ...(boneIds ? { boneIds: [...boneIds] } : {}),
          },
          mirror,
        });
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
    if (!draftActive.current || !currentPreview || editorProjectStore.getSnapshot() !== snapshot || editorProjectStore.getProjectInstanceId() !== instance ||
        JSON.stringify(timelineUiStore.getSnapshot().characterActionSegment) !== currentPreview.actionSegment ||
        resolveTimelineFrameTime(timelineUiStore.getSnapshot().currentTimeMs, shot.durationMs) !== currentPreview.timeMs) return;
    editorProjectStore.updateProject(currentPreview.plan.project, '应用身体姿势');
    cancelPreview();
  }

  function saveAsAction(): void {
    if (!pose) return;
    cancelPreview();
    try {
      const state = editorProjectStore.getSnapshot();
      if (!state) return;
      const actionName = (name.trim() || name.trim() === '' ? `${pose.name} 动作` : `${pose.name} 动作`).slice(0, 64);
      const result = saveBodyPoseAsAction(state.project, address, pose.id, actionName);
      editorProjectStore.updateProject(result.project, '姿势转为动作');
      setName('');
      setError('');
      setNotice('已保存为可播放动作。');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法把姿势保存为动作。');
    }
  }

  function saveMirroredCopy(): void {
    if (!pose) return;
    cancelPreview();
    try {
      const state = editorProjectStore.getSnapshot();
      if (!state) return;
      const result = duplicateCharacterBodyPoseMirrored(state.project, address, pose.id, `${pose.name} 镜像`);
      editorProjectStore.updateProject(result.project, '保存镜像身体姿势');
      setActivePoseId(result.poseId);
      setError('');
      const ambiguous = characterBodyPoseMirrorAmbiguousBoneIds(character, pose);
      if (ambiguous.length) setNotice(`对应骨骼不唯一，已原位镜像：${ambiguous.map(id =>
        character.bones?.find(bone => bone.id === id)?.name ?? '未命名骨骼').join('、')}`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法保存镜像姿势。');
    }
  }

  function commitRename(): void {
    if (!pose || renameDraft === null) return;
    cancelPreview();
    try {
      const state = editorProjectStore.getSnapshot();
      if (!state) return;
      const project = renameCharacterBodyPose(state.project, address, pose.id, renameDraft);
      if (project !== state.project) editorProjectStore.updateProject(project, '重命名身体姿势');
      setRenameDraft(null);
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法重命名身体姿势。');
    }
  }

  function remove(): void {
    if (!pose) return;
    cancelPreview();
    try {
      const state = editorProjectStore.getSnapshot();
      if (!state) return;
      const project = deleteCharacterBodyPose(state.project, address, pose.id);
      if (project !== state.project) editorProjectStore.updateProject(project, '删除身体姿势');
      setActivePoseId('');
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法删除身体姿势。');
    }
  }

  return <details className="animation-key-selection" data-testid="character-body-pose" onToggle={(event) => {
    const open = event.currentTarget.open;
    setExpanded(open);
    if (!open) cancelPreview();
  }}>
    <summary>身体姿势</summary>
    {expanded && pose ? <>
      <CharacterBodyPoseGallery project={snapshot.project} projectRoot={snapshot.projectRoot} shot={shot}
        layerId={layer.id} character={character} selectedId={pose.id} disabled={layer.locked || !onDraft || assemblingArm} onSelect={previewPose} />
      <div className="animation-curve-fields">
        <label><input type="checkbox" aria-label="镜像预览姿势" disabled={layer.locked}
          checked={mirrorPreview} onChange={(event) => {
            const next = event.target.checked;
            setMirrorPreview(next);
            if (pose) previewPose(pose, next, scopeToSelection, boneScopeToSelection);
          }} />镜像</label>
        <label><input type="checkbox" aria-label="仅作用于已选部件" disabled={layer.locked || !selectedParts.length}
          checked={scopeToSelection && Boolean(selectedParts.length)}
          onChange={(event) => {
            // #1528 R07: replan with THIS operation's scope, never the stale render value.
            const next = event.target.checked;
            setScopeToSelection(next);
            if (pose) previewPose(pose, mirrorPreview, next, boneScopeToSelection);
          }} />仅所选部件</label>
        <label><input type="checkbox" aria-label="仅作用于已选骨骼" disabled={layer.locked || !selectedBoneValid}
          checked={boneScopeToSelection && Boolean(selectedBoneValid)}
          onChange={(event) => {
            const next = event.target.checked;
            setBoneScopeToSelection(next);
            if (pose) previewPose(pose, mirrorPreview, scopeToSelection, next);
          }} />仅所选骨骼</label>
        <label><input type="checkbox" aria-label="姿态包含所选骨骼" disabled={layer.locked}
          checked={boneScope}
          onChange={(event) => setBoneScope(event.target.checked)} />包含所选骨骼</label>
      </div>
      <div className="animation-curve-fields">
      {currentPreview ? <>
        <Button onClick={apply} disabled={layer.locked}>应用并落键</Button>
        <Button onClick={cancelPreview} variant="secondary">取消预览</Button>
      </> : <>
        <Button onClick={remove} disabled={layer.locked} variant="secondary">删除姿势</Button>
        <Button onClick={saveMirroredCopy} disabled={layer.locked} variant="secondary">另存镜像</Button>
        <Button onClick={() => setRenameDraft(pose.name)} disabled={layer.locked} variant="secondary">重命名</Button>
        <Button onClick={saveAsAction} disabled={layer.locked} variant="secondary">另存为动作</Button>
      </>}
      </div>
      {renameDraft !== null ? <div className="animation-curve-fields">
        <label>新名称<input maxLength={64} aria-label="姿势新名称" disabled={layer.locked} value={renameDraft}
          onChange={(event) => setRenameDraft(event.target.value)} /></label>
        <Button disabled={layer.locked || !renameDraft.trim()} onClick={commitRename}>确定</Button>
        <Button variant="secondary" onClick={() => setRenameDraft(null)}>取消</Button>
      </div> : null}
    </> : null}
    {bodyParts.length || selectedBoneValid ? <details className="animation-key-selection">
      <summary>保存当前姿势</summary>
      {bodyParts.length ? <div className="animation-key-targets">
        {bodyParts.map(({ partId, displayName }, index) => <label key={partId}>
          <input type="checkbox" disabled={layer.locked} checked={selectedParts.includes(partId)} onChange={event => {
            const checked = event.target.checked;
            const nextSelection = checked ? [...selectedParts, partId] : selectedParts.filter(id => id !== partId);
            setSelectedParts(nextSelection);
            // #1528 R07: changing the selection invalidates a scope preview made
            // from the old selection; never commit a stale local plan.
            if (preview) cancelPreview();
          }} />{displayName ?? `部件 ${index + 1}`}
        </label>)}
      </div> : null}
      <div className="animation-curve-fields">
        <label>名称<input maxLength={64} disabled={layer.locked} value={name} onChange={event => setName(event.target.value)} /></label>
        {/* #1539 R08: a valid pure-Bone pose is a first-class entry, so the save
            gate accepts "a Part is selected" OR "a Bone is selected". */}
        <Button disabled={layer.locked || !name.trim() ||
          !(bodyParts.some(({ partId }) => selectedParts.includes(partId)) || Boolean(captureBoneId))}
          data-testid="character-body-pose-save" onClick={save}>保存姿势</Button>
      </div>
      {captureBoneId ? <p role="status" data-testid="character-body-pose-bone-save-scope">
        将保存所选骨骼：{characterBoneDisplayName(
          (character.bones ?? []).find((bone) => bone.id === captureBoneId)!, 0,
        )}
      </p> : null}
    </details> : null}
    {notice ? <p role="status">{notice}</p> : null}
    {error ? <p role="alert">{error}</p> : null}
  </details>;
}
