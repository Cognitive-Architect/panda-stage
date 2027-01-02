import { resolveEffectiveRig } from '../../../domain/selectors/layerCharacterAppearance';
import { CHARACTER_SEMANTIC_SLOTS, semanticSlotLabel, type CharacterSemanticSlot } from '../../../domain/character-semantic-slots';
import { hasAdaptiveBasis } from '../../../domain/models/animationCore';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import {
  CHARACTER_PART_MAX_SCALE,
  CHARACTER_PART_MIN_SCALE,
  CharacterBoneService,
  CharacterEndEffectorLockService,
  characterBonePoseValues,
  characterBoneProtectedPartIds,
  resolveCharacterBoneTree,
  resolveTimelineFrameTime,
  type AdaptivePartsCharacter,
  type CharacterBone,
  type CharacterBonePoseInput,
  type CharacterEndEffectorLock,
  type CharacterEndEffectorLockStatus,
  type Layer,
  type Project,
  type Shot,
} from '../../../domain';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { Button } from '../../ui/Button';
import { NumericField } from '../../ui/NumericField';
import { timelineUiStore, useTimelineCommittedUi } from '../timeline/timelineUiStore';

interface CharacterBoneControlProps {
  revealSelectedBone?: boolean;
  suspended?: boolean;
  hideDefinitionControls?: boolean;
  snapshot: EditorProjectSnapshot;
  shot: Shot;
  layer: Layer;
}

interface CharacterBoneDefinitionProps {
  snapshot: EditorProjectSnapshot;
  characterId: string;
  suspended?: boolean;
}

type CharacterBoneTarget = CharacterBoneControlProps | CharacterBoneDefinitionProps;

interface BoneSettingsDraft {
  revision: number;
  boneId: string;
  name: string;
  partId: string;
  semanticSlot: CharacterSemanticSlot | '';
  restX: string;
  restY: string;
  rotation: string;
  length: string;
  minDeg: string;
  maxDeg: string;
}

interface BonePoseDraft {
  revision: number;
  autoKey?: boolean;
  boneId: string;
  timeMs: number;
  x: string;
  y: string;
  rotation: string;
  scale: string;
}

const boneService = new CharacterBoneService();
const endEffectorLockService = new CharacterEndEffectorLockService();

function numberOrNull(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseOptionalNumber(value: string): { ok: true; value: number | null } | { ok: false } {
  const trimmed = value.trim();
  if (!trimmed) return { ok: true, value: null };
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? { ok: true, value: parsed } : { ok: false };
}

function formatNumber(value: number): string {
  return String(Number(value.toFixed(4)));
}

function draftFromBone(revision: number, bone: CharacterBone): BoneSettingsDraft {
  return {
    revision,
    boneId: bone.id,
    name: bone.name ?? '',
    partId: bone.partId ?? '',
    semanticSlot: bone.semanticSlot ?? '',
    restX: formatNumber(bone.restLocal.x),
    restY: formatNumber(bone.restLocal.y),
    rotation: formatNumber(bone.restLocal.rotationDeg),
    length: bone.length === undefined ? '' : formatNumber(bone.length),
    minDeg: bone.minDeg === undefined ? '' : formatNumber(bone.minDeg),
    maxDeg: bone.maxDeg === undefined ? '' : formatNumber(bone.maxDeg),
  };
}

function boneDisplayName(bone: CharacterBone, index: number): string {
  return bone.name?.trim() || `骨骼 ${index + 1}`;
}

function CharacterBoneForm(props: CharacterBoneTarget & {
  character: AdaptivePartsCharacter;
}): React.JSX.Element {
  const { snapshot, character, suspended = false } = props;
  const placed = 'layer' in props ? props : undefined;
  const shot = placed?.shot;
  const layer = placed?.layer;
  const shotId = shot?.id;
  const layerId = layer?.id;
  const instanceAddress = shotId && layerId ? { shotId, layerId } : undefined;
  const showDefinition = !placed?.hideDefinitionControls;
  const { currentTimeMs, characterMotionAutoKey } = useTimelineCommittedUi();
  const autoKey = placed?.hideDefinitionControls ? characterMotionAutoKey : undefined;
  const timeMs = shot ? resolveTimelineFrameTime(currentTimeMs, shot.durationMs) : -1;
  const revision = snapshot.revision;
  const tree = resolveCharacterBoneTree(character);
  const bones = tree.ok ? tree.order.flatMap((boneId) => {
    const bone = tree.byId.get(boneId);
    return bone ? [bone] : [];
  }) : [];
  const [localBoneId, setLocalBoneId] = useState<string | null>(bones[0]?.id ?? null);
  const storeBoneId = useSyncExternalStore(
    selectionStore.subscribe,
    selectionStore.getSelectedBoneId,
  );
  const [settings, setSettings] = useState<BoneSettingsDraft>();
  const [parentDraft, setParentDraft] = useState<{ revision: number; boneId: string; parentId: string }>();
  const [pose, setPose] = useState<BonePoseDraft>();
  const [error, setError] = useState('');
  const [lockError, setLockError] = useState('');
  const [rangeDraft, setRangeDraft] = useState<{ lockId: string; start: string; end: string }>();
  const [weightDraft, setWeightDraft] = useState<{ lockId: string; value: string }>();
  const selected = (placed ? bones.find((bone) => bone.id === storeBoneId) : undefined) ??
    bones.find((bone) => bone.id === localBoneId) ??
    bones[0];
  const canvasBoneMode = Boolean(placed && selected && storeBoneId === selected.id);
  const knownParent = selected?.parentBoneId;
  const parentCandidates = !placed && tree.ok && selected && knownParent
    ? bones.filter((candidate) => {
        let ancestor: CharacterBone | undefined = candidate;
        while (ancestor) {
          if (ancestor.id === selected.id) return false;
          ancestor = ancestor.parentBoneId === null ? undefined : tree.byId.get(ancestor.parentBoneId);
        }
        return true;
      })
    : [];
  const requestedParentId = parentDraft?.revision === revision && parentDraft.boneId === selected?.id
    ? parentDraft.parentId : knownParent;
  const pendingSettings = Boolean(!placed && selected && settings?.revision === revision &&
    settings.boneId === selected.id && JSON.stringify(settings) !== JSON.stringify(draftFromBone(revision, selected)));
  // Bone pose tracks live in the Character Clip v1. A Layer animated by another
  // Clip version degrades locally with an explicit reason instead of failing on commit.
  const canvasBonePosingSupported =
    !layer?.shotMotion?.nodeBases;
  const selectBone = (boneId: string): void => {
    try {
      if (placed) selectionStore.selectBone(boneId);
      setLocalBoneId(boneId);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法选择骨骼。');
    }
  };
  const toggleCanvasBoneMode = (): void => {
    if (!selected) return;
    if (canvasBoneMode) {
      selectionStore.selectBone(null);
      return;
    }
    selectBone(selected.id);
  };
  const protectedIds = characterBoneProtectedPartIds(character);
  const bindableParts = character.parts.filter((part) =>
    part.visible && !protectedIds.has(part.partId));
  const boundPart = selected?.partId
    ? character.parts.find((part) => part.partId === selected.partId)
    : undefined;
  const clip = hasAdaptiveBasis(layer?.shotMotion) ? layer?.shotMotion : undefined;
  const boundPartHasKeys = Boolean(selected?.partId && clip?.tracks.some((track) =>
    track.target.kind === 'character-part' && track.target.partId === selected.partId));

  const formalPose = useMemo<{
    draft: BonePoseDraft;
    raw: { x: number; y: number; rotation: number; scale: number };
  } | undefined>(() => {
    if (!selected || !shotId || !layerId || timeMs < 0) return undefined;
    try {
      const values = characterBonePoseValues(snapshot.project, {
        shotId, layerId, boneId: selected.id, timeMs, autoKey,
      });
      const x = values['transform.offsetX'];
      const y = values['transform.offsetY'];
      const rotation = values['transform.rotationDeg'];
      const scale = values['transform.scaleX'] * 100;
      return {
        draft: {
          revision,
          autoKey,
          boneId: selected.id,
          timeMs,
          x: formatNumber(x),
          y: formatNumber(y),
          rotation: formatNumber(rotation),
          scale: formatNumber(scale),
        },
        raw: { x, y, rotation, scale },
      };
    } catch {
      return undefined;
    }
  }, [autoKey, layerId, revision, selected?.id, shotId, snapshot.project, timeMs]);

  useEffect(() => {
    if (!selected || (suspended && layerId)) {
      setSettings(undefined);
      setPose(undefined);
      return;
    }
    if (suspended) return;
    setSettings((previous) =>
      !layerId && previous?.revision === revision && previous.boneId === selected.id
        ? previous
        : draftFromBone(revision, selected));
    setPose(undefined);
  }, [autoKey, layerId, revision, selected?.id, suspended, timeMs]);

  const editable = !layer?.locked && !suspended;
  const activeSettings = !suspended && settings?.revision === revision && settings.boneId === selected?.id
    ? settings
    : selected ? draftFromBone(revision, selected) : undefined;
  const activePose = !suspended && pose && formalPose &&
    pose.revision === revision && pose.autoKey === autoKey && pose.boneId === selected?.id && pose.timeMs === timeMs
    ? pose
    : formalPose?.draft;
  const locks = layer?.endEffectorLocks ?? [];
  let lockStatuses: CharacterEndEffectorLockStatus[] = [];
  let lockDiagnosticsError = '';
  if (instanceAddress && locks.length > 0) {
    try {
      lockStatuses = endEffectorLockService.describeLocks(snapshot.project, {
        ...instanceAddress, timeMs,
      });
    } catch (cause) {
      lockDiagnosticsError = cause instanceof Error ? cause.message : '无法读取末端锁定状态。';
    }
  }
  const nodeByBoneId = new Map(character.bones?.map((bone) => [bone.id, bone]) ?? []);
  const boneLabel = (boneId: string): string => {
    const bone = nodeByBoneId.get(boneId);
    const index = bones.findIndex((candidate) => candidate.id === boneId);
    return bone ? boneDisplayName(bone, Math.max(0, index)) : boneId;
  };
  const canPin = Boolean(selected) && editable && timeMs >= 0;
  const lockRows: CharacterEndEffectorLockStatus[] = lockStatuses.length > 0
    ? lockStatuses
    : locks.map((lock) => ({ lock }));

  function useEndEffectorLocks(): boolean {
    return (editorProjectStore.getSnapshot()?.project.shots
      .find(({ id }) => id === shotId)?.layers
      .find(({ id }) => id === layerId)?.endEffectorLocks?.length ?? 0) > 0;
  }

  function commitBonePose(address: CharacterBonePoseInput,
    project: Project, changes: Record<string, number>, reset: boolean): Project {
    if (address.autoKey === false) {
      return reset ? boneService.resetBonePose(project, address) : boneService.applyBonePose(project, address, changes);
    }
    if (useEndEffectorLocks()) {
      // The explicit record/reset command still solves locks even when the typed
      // pose equals the authored pose; a Canvas gesture (no option) stays a no-op.
      const next = endEffectorLockService.applyBonePoseWithLocks(
        project,
        address,
        changes,
        { solveUnchangedPose: true },
      );
      return next;
    }
    return reset ? boneService.resetBonePose(project, address) : boneService.applyBonePose(project, address, changes);
  }

  function pinLock(space: 'character' | 'stage'): void {
    if (!selected) return;
    if (!instanceAddress || !editable) return;
    try {
      const state = editorProjectStore.getSnapshot();
      if (!state) return;
      const result = endEffectorLockService.pinFromCurrentPose(state.project, {
        ...instanceAddress, timeMs,
      }, { boneId: selected.id, space });
      mutate(result.project, '固定末端');
      setLockError('');
    } catch (cause) {
      setLockError(cause instanceof Error ? cause.message : '无法固定末端。');
    }
  }

  function removeLock(lockId: string): void {
    if (!instanceAddress || !editable) return;
    try {
      const state = editorProjectStore.getSnapshot();
      if (!state) return;
      const next = endEffectorLockService.removeLock(state.project, {
        ...instanceAddress,
      }, lockId);
      mutate(next, '移除末端锁定');
      setLockError('');
    } catch (cause) {
      setLockError(cause instanceof Error ? cause.message : '无法移除末端锁定。');
    }
  }

  function toggleFootDirection(lock: CharacterEndEffectorLock): void {
    if (!instanceAddress || !editable) return;
    try {
      const state = editorProjectStore.getSnapshot();
      if (!state) return;
      const address = instanceAddress;
      if (lock.footRotationDeg !== undefined) {
        mutate(endEffectorLockService.updateLock(state.project, address, lock.id, {
          footRotationDeg: null,
        }), '解除脚掌方向锁定');
      } else {
        const current = endEffectorLockService.footDirectionDeg(state.project, {
          ...instanceAddress, timeMs,
        }, lock.boneId, lock.space);
        if (current === undefined) throw new Error('当前帧无法读取脚掌方向，请先记录角色姿势。');
        mutate(endEffectorLockService.updateLock(state.project, address, lock.id, {
          footRotationDeg: Number(current.toFixed(2)),
        }), '锁定脚掌方向');
      }
      setLockError('');
    } catch (cause) {
      setLockError(cause instanceof Error ? cause.message : '无法修改脚掌方向锁定。');
    }
  }

  function applyActiveRange(lock: CharacterEndEffectorLock, clear: boolean): void {
    if (!instanceAddress || !editable) return;
    try {
      const state = editorProjectStore.getSnapshot();
      if (!state) return;
      const address = instanceAddress;
      if (clear) {
        mutate(endEffectorLockService.updateLock(state.project, address, lock.id, {
          activeRange: null,
        }), '末端锁定改为全段');
        setLockError('');
        return;
      }
      const draft = rangeDraft?.lockId === lock.id ? rangeDraft : undefined;
      const startMs = numberOrNull(draft?.start ?? '');
      const endMs = numberOrNull(draft?.end ?? '');
      if (startMs === null || endMs === null) throw new Error('请输入有效的生效区间。');
      mutate(endEffectorLockService.updateLock(state.project, address, lock.id, {
        activeRange: { startMs: Math.round(startMs), endMs: Math.round(endMs) },
      }), '设置末端锁定区间');
      setLockError('');
    } catch (cause) {
      setLockError(cause instanceof Error ? cause.message : '无法设置生效区间。');
    }
  }

  /** #1491: weight stays in the domain `(0,1]` range; resetting restores full authority. */
  function applyLockWeight(lock: CharacterEndEffectorLock, reset: boolean): void {
    if (!instanceAddress || !editable) return;
    try {
      const state = editorProjectStore.getSnapshot();
      if (!state) return;
      const address = instanceAddress;
      if (reset) {
        mutate(endEffectorLockService.updateLock(state.project, address, lock.id, {
          weight: null,
        }), '恢复末端锁定权重');
        setLockError('');
        return;
      }
      const raw = weightDraft?.lockId === lock.id
        ? weightDraft.value
        : String(lock.weight ?? 1);
      const weight = numberOrNull(raw);
      if (weight === null) throw new Error('请输入 0 到 1 之间的权重。');
      // The persisted schema also rejects this; keep the author-facing Chinese
      // message before the Zod error can surface (see #1491 weight control).
      if (weight <= 0 || weight > 1) throw new Error('末端锁定权重必须大于 0 且不超过 1。');
      mutate(endEffectorLockService.updateLock(state.project, address, lock.id, {
        weight,
      }), '调整末端锁定权重');
      setLockError('');
    } catch (cause) {
      setLockError(cause instanceof Error ? cause.message : '无法调整末端锁定权重。');
    }
  }

  function residualCopy(status: CharacterEndEffectorLockStatus): string {
    const residual = status.residual;
    if (!residual) return '';
    if (residual.reason === 'shared-ancestor') {
      return '共享祖先已被更高优先级锁定占用，此末端首版暂不解算。';
    }
    if (residual.reason === 'invalid-chain' || residual.reason === 'invalid-target') {
      return '该末端锁定数据无效，本帧已局部忽略。';
    }
    return `末端未完全到达目标（残差 ${residual.distance.toFixed(2)}）。`;
  }

  function mutate(project: Project, label: string): void {
    if (project !== editorProjectStore.getSnapshot()?.project) {
      editorProjectStore.updateProject(project, label);
    }
  }

  function createBone(parentBoneId: string | null): void {
    if (!editable || !showDefinition) return;
    try {
      const state = editorProjectStore.getSnapshot();
      if (!state || (!placed && state !== snapshot)) return;
      const next = boneService.createBone(state.project, character.id, { parentBoneId });
      mutate(next, '新建骨骼');
      const nextCharacter = next.characters.find((candidate) => candidate.id === character.id);
      const created = nextCharacter?.mode === 'adaptive-parts'
        ? nextCharacter.bones?.at(-1)
        : undefined;
      if (created) selectBone(created.id);
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法新建骨骼。');
    }
  }

  function deleteBone(): void {
    if (!selected) return;
    if (!editable || !showDefinition) return;
    try {
      const state = editorProjectStore.getSnapshot();
      if (!state || (!placed && state !== snapshot)) return;
      const next = boneService.deleteBone(state.project, character.id, selected.id);
      mutate(next, '删除骨骼');
      if (placed) selectionStore.selectBone(null);
      setLocalBoneId(null);
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法删除骨骼。');
    }
  }

  function reparentSelectedBone(): void {
    if (placed || !editable || !selected || pendingSettings || !requestedParentId ||
        requestedParentId === selected.parentBoneId ||
        !parentCandidates.some(({ id }) => id === requestedParentId)) return;
    try {
      const state = editorProjectStore.getSnapshot();
      if (!state || state !== snapshot) return;
      mutate(boneService.reparentBone(state.project, character.id, selected.id, requestedParentId), '更换父骨骼');
      setParentDraft(undefined);
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法更换父骨骼。');
    }
  }

  function saveSettings(): void {
    if (!selected || !activeSettings) return;
    const restX = numberOrNull(activeSettings.restX);
    const restY = numberOrNull(activeSettings.restY);
    const rotation = numberOrNull(activeSettings.rotation);
    if (restX === null || restY === null || rotation === null) {
      setError('请输入有效的骨骼位置与角度。');
      return;
    }
    const parsedLength = parseOptionalNumber(activeSettings.length);
    if (!parsedLength.ok) {
      setError('骨骼长度请输入有效数值，或留空以不限制。');
      return;
    }
    const parsedMinDeg = parseOptionalNumber(activeSettings.minDeg);
    if (!parsedMinDeg.ok) {
      setError('最小角请输入有效数值，或留空以解除限制。');
      return;
    }
    const parsedMaxDeg = parseOptionalNumber(activeSettings.maxDeg);
    if (!parsedMaxDeg.ok) {
      setError('最大角请输入有效数值，或留空以解除限制。');
      return;
    }
    const length = parsedLength.value;
    const minDeg = parsedMinDeg.value;
    const maxDeg = parsedMaxDeg.value;
    if (!editable || !showDefinition) return;
    try {
      const state = editorProjectStore.getSnapshot();
      if (!state || (!placed && state !== snapshot)) return;
      let project = boneService.updateBone(state.project, character.id, selected.id, {
        name: activeSettings.name.trim() || null,
        semanticSlot: activeSettings.semanticSlot || null,
        restLocal: { x: restX, y: restY, rotationDeg: rotation },
        length,
        minDeg,
        maxDeg,
      });
      project = boneService.bindBonePart(
        project, character.id, selected.id, activeSettings.partId || null);
      mutate(project, '编辑骨骼');
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法保存骨骼设置。');
    }
  }

  function commitPose(reset: boolean): void {
    if (!selected) return;
    if (!instanceAddress || !editable) return;
    if (autoKey !== undefined && timelineUiStore.getSnapshot().characterMotionAutoKey !== autoKey) return;
    try {
      const state = editorProjectStore.getSnapshot();
      if (!state || (autoKey !== undefined && state !== snapshot)) return;
      const address = { ...instanceAddress, boneId: selected.id, timeMs, autoKey };
      let project: typeof state.project;
      if (reset) {
        project = commitBonePose(address, state.project, {
          'transform.offsetX': 0,
          'transform.offsetY': 0,
          'transform.rotationDeg': 0,
          'transform.scaleX': 1,
          'transform.scaleY': 1,
        }, true);
      } else {
        if (!activePose) return;
        const x = numberOrNull(activePose.x);
        const y = numberOrNull(activePose.y);
        const rotation = numberOrNull(activePose.rotation);
        const scalePercent = numberOrNull(activePose.scale);
        if (x === null || y === null || rotation === null || scalePercent === null) {
          setError('请输入有效的骨骼姿态数值。');
          return;
        }
        const scale = scalePercent / 100;
        if (scale < CHARACTER_PART_MIN_SCALE - 1e-9 || scale > CHARACTER_PART_MAX_SCALE + 1e-9) {
          setError(`缩放范围为 ${CHARACTER_PART_MIN_SCALE * 100}%～${CHARACTER_PART_MAX_SCALE * 100}%。`);
          return;
        }
        project = commitBonePose(address, state.project, {
          'transform.offsetX': x,
          'transform.offsetY': y,
          'transform.rotationDeg': rotation,
          'transform.scaleX': scale,
          'transform.scaleY': scale,
        }, false);
      }
      mutate(project, autoKey === false
        ? reset ? '重置实例基础骨骼姿态' : '修改实例基础骨骼姿态'
        : reset ? '重置骨骼姿态' : '记录骨骼姿态');
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法记录骨骼姿态。');
    }
  }

  function deletePoseKey(): void {
    if (!selected) return;
    if (!instanceAddress || !editable) return;
    try {
      const state = editorProjectStore.getSnapshot();
      if (!state) return;
      const project = boneService.deleteBoneKey(state.project, {
        ...instanceAddress, boneId: selected.id, timeMs,
      });
      mutate(project, '删除骨骼关键帧');
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法删除骨骼关键帧。');
    }
  }

  const committedSettings = selected ? draftFromBone(revision, selected) : undefined;
  const fieldScope = JSON.stringify([
    editorProjectStore.getProjectInstanceId(),
    revision,
    shotId,
    layerId,
    selected?.id ?? null,
    timeMs,
    suspended,
  ]);
  const field = (value: string, onChange: (next: string) => void, label: string, extra?: {
    scrubLabel?: string;
    step?: number;
    disabled?: boolean;
    committedValue?: string;
    scrubStartValue?: number;
    optional?: boolean;
    fallbackValue?: number;
  }) => {
    const committedText = extra?.committedValue ?? value;
    const trimmedValue = value.trim();
    const parsedDraft = trimmedValue ? Number(trimmedValue) : Number.NaN;
    const effectiveScrubStart =
      value === committedText
        ? extra?.scrubStartValue
        : Number.isFinite(parsedDraft)
          ? parsedDraft
          : undefined;
    return <div className="character-bone-field">
      <span className="character-bone-field-label">{label}</span>
      <NumericField
        label={label}
        scrubLabel={extra?.scrubLabel ?? label}
        value={value}
        committedValue={committedText}
        scrubStartValue={effectiveScrubStart}
        step={extra?.step ?? 1}
        disabled={!editable || extra?.disabled}
        scope={fieldScope}
        fallbackValue={extra?.fallbackValue}
        onTextChange={onChange}
        onCommit={(next) => onChange(formatNumber(next))}
        onEmptyCommit={extra?.optional ? () => onChange('') : undefined}
      />
    </div>;
  };

  if (!tree.ok) {
    return <details className="animation-key-selection" data-testid="character-bone">
      <summary>骨骼</summary>
      <p role="alert">骨骼数据无效：{tree.message}</p>
    </details>;
  }

  return <details className="animation-key-selection" data-testid="character-bone" open={placed?.revealSelectedBone && canvasBoneMode ? true : undefined}>
    <summary>{placed ? '骨骼' : '骨架与绑定'}</summary>
    {bones.length ? <div className="animation-curve-fields">
      <label>当前骨骼<select value={selected?.id ?? ''} disabled={!editable}
        onChange={(event) => { selectBone(event.target.value); setError(''); }}>
        {bones.map((bone, index) => <option key={bone.id} value={bone.id}>{boneDisplayName(bone, index)}</option>)}
      </select></label>
      {placed ? <>
      <Button variant="secondary" disabled={!editable || !selected || !canvasBonePosingSupported}
        aria-pressed={canvasBoneMode}
        title={canvasBonePosingSupported ? undefined : '当前图层动作版本不支持骨骼姿态。'}
        onClick={toggleCanvasBoneMode}>{canvasBoneMode ? '退出画布摆骨骼' : '在画布摆骨骼'}</Button>
      {canvasBonePosingSupported ? null : <p role="note">当前图层动作版本不支持骨骼姿态。</p>}
      </> : null}
    </div> : null}
    {showDefinition && <details className="animation-key-selection" data-testid="character-bone-definition" open={placed ? undefined : true}>
      <summary>{placed ? '编辑共享骨架定义' : '骨骼设置与绑定'}</summary>
      {placed ? <p role="note">影响使用此角色定义的所有实例，不是当前舞台姿态。也可在专业装配中编辑。</p> : null}
      <div className="animation-curve-fields">
        {bones.length ? <>
          <Button variant="secondary" disabled={!editable || !selected}
            onClick={() => createBone(selected?.id ?? null)}>新建子骨骼</Button>
          <Button variant="secondary" disabled={!editable || !selected}
            onClick={deleteBone}>删除骨骼</Button>
        </> : <Button disabled={!editable} onClick={() => createBone(null)}>新建根骨骼</Button>}
      </div>
      {activeSettings && selected ? <>
      <fieldset className="animation-curve-fields">
        <legend>骨骼设置</legend>
        <label>名称<input maxLength={200} disabled={!editable} value={activeSettings.name}
          placeholder={boneDisplayName(selected, bones.indexOf(selected))}
          onChange={(event) => setSettings({ ...activeSettings, name: event.target.value })} /></label>
        <label>绑定部件<select value={activeSettings.partId} disabled={!editable}
          onChange={(event) => setSettings({ ...activeSettings, partId: event.target.value })}>
          <option value="">不绑定</option>
          {bindableParts.map((part) => <option key={part.partId} value={part.partId}>
            {part.displayName ?? part.partId}
          </option>)}
        </select></label>
        <label>骨骼用途<select value={activeSettings.semanticSlot} disabled={!editable}
          onChange={event => setSettings({ ...activeSettings, semanticSlot: event.target.value as BoneSettingsDraft['semanticSlot'] })}>
          <option value="">不指定</option>
          {CHARACTER_SEMANTIC_SLOTS.map(slot => <option key={slot} value={slot}>{semanticSlotLabel(slot)}</option>)}
        </select></label>
        {field(activeSettings.restX, (restX) => setSettings({ ...activeSettings, restX }), '静止位置 X', {
          scrubLabel: 'X',
          committedValue: committedSettings?.restX,
          scrubStartValue: selected.restLocal.x,
        })}
        {field(activeSettings.restY, (restY) => setSettings({ ...activeSettings, restY }), '静止位置 Y', {
          scrubLabel: 'Y',
          committedValue: committedSettings?.restY,
          scrubStartValue: selected.restLocal.y,
        })}
        {field(activeSettings.rotation, (rotation) => setSettings({ ...activeSettings, rotation }), '静止角度 °', {
          scrubLabel: '°',
          committedValue: committedSettings?.rotation,
          scrubStartValue: selected.restLocal.rotationDeg,
        })}
        {field(activeSettings.length, (length) => setSettings({ ...activeSettings, length }), '骨骼长度', {
          scrubLabel: 'px',
          committedValue: committedSettings?.length,
          scrubStartValue: selected.length,
          optional: true,
          fallbackValue: 0,
        })}
        {field(activeSettings.minDeg, (minDeg) => setSettings({ ...activeSettings, minDeg }), '最小角 °', {
          scrubLabel: '°',
          committedValue: committedSettings?.minDeg,
          scrubStartValue: selected.minDeg,
          optional: true,
          fallbackValue: -90,
        })}
        {field(activeSettings.maxDeg, (maxDeg) => setSettings({ ...activeSettings, maxDeg }), '最大角 °', {
          scrubLabel: '°',
          committedValue: committedSettings?.maxDeg,
          scrubStartValue: selected.maxDeg,
          optional: true,
          fallbackValue: 90,
        })}
      </fieldset>
      <div className="animation-curve-fields">
        <Button disabled={!editable} onClick={saveSettings}>保存骨骼设置</Button>
      </div>
      {parentCandidates.length > 1 ? (
        <div className="animation-curve-fields">
          <label>父骨骼<select value={requestedParentId ?? ''} disabled={!editable}
            onChange={(event) => {
              setParentDraft({ revision, boneId: selected.id, parentId: event.target.value });
              setError('');
            }}>
            {parentCandidates.map((candidate) => (
              <option key={candidate.id} value={candidate.id}>{boneDisplayName(candidate, bones.indexOf(candidate))}</option>
            ))}
          </select></label>
          <Button
            disabled={!editable || pendingSettings || requestedParentId === knownParent}
            onClick={reparentSelectedBone}
            title={pendingSettings ? '先保存骨骼设置' : undefined}
            variant="secondary"
          >
            更换父骨骼
          </Button>
        </div>
      ) : null}
      {boundPart ? <p role="note">
        {boundPart.displayName ?? boundPart.partId} 已绑定此骨骼，骨骼动作会带动该部件。
        {boundPartHasKeys ? ' 该部件已有自身动作关键帧，会叠加在骨骼动作之上。' : ''}
      </p> : null}
      </> : null}
    </details>}
    {placed && selected ? <>
      <fieldset className="animation-curve-fields">
        <legend>{autoKey === false ? '姿态（实例基础）' : '姿态（当前帧）'}</legend>
        {activePose ? <>
          {field(activePose.x, (x) => setPose({ ...activePose, x }), '位移 X', {
            scrubLabel: 'X',
            committedValue: formalPose?.draft.x,
            scrubStartValue: formalPose?.raw.x,
          })}
          {field(activePose.y, (y) => setPose({ ...activePose, y }), '位移 Y', {
            scrubLabel: 'Y',
            committedValue: formalPose?.draft.y,
            scrubStartValue: formalPose?.raw.y,
          })}
          {field(activePose.rotation, (rotation) => setPose({ ...activePose, rotation }), '旋转 °', {
            scrubLabel: '°',
            committedValue: formalPose?.draft.rotation,
            scrubStartValue: formalPose?.raw.rotation,
          })}
          {field(activePose.scale, (scale) => setPose({ ...activePose, scale }), '缩放 %', {
            scrubLabel: '%',
            committedValue: formalPose?.draft.scale,
            scrubStartValue: formalPose?.raw.scale,
          })}
        </> : <p>请先将播放头移到镜头内的有效帧。</p>}
      </fieldset>
      <div className="animation-curve-fields">
        <Button disabled={!editable || !activePose} onClick={() => commitPose(false)}>
          {autoKey === false ? '应用基础姿态' : '记录姿态'}
        </Button>
        <Button variant="secondary" disabled={!editable || !activePose} onClick={() => commitPose(true)}>
          {autoKey === false ? '重置基础姿态' : '重置姿态'}
        </Button>
        {autoKey !== false ? <Button variant="secondary" disabled={!editable || !clip || timeMs === 0}
          onClick={deletePoseKey}>删除当前帧关键帧</Button> : null}
      </div>
    </> : null}
    {placed && bones.length ? <details className="animation-key-selection" data-testid="character-end-effector-lock">
      <summary>末端锁定</summary>
      <div className="animation-curve-fields">
        <Button disabled={!canPin || !activePose} onClick={() => pinLock('stage')}>固定当前骨骼（舞台坐标）</Button>
        <Button variant="secondary" disabled={!canPin || !activePose}
          onClick={() => pinLock('character')}>固定当前骨骼（角色坐标）</Button>
      </div>
      {lockDiagnosticsError ? <p role="alert">{lockDiagnosticsError}</p> : null}
      {locks.length === 0
        ? <p>选中骨链末端骨骼后固定它的当前位置。</p>
        : <ul>
          {lockRows.map((status) => {
            const lock = status.lock;
            const residual = residualCopy(status);
            const draft = rangeDraft?.lockId === lock.id
              ? rangeDraft
              : {
                  lockId: lock.id,
                  start: String(lock.activeRange?.startMs ?? 0),
                  end: String(lock.activeRange?.endMs ?? placed.shot.durationMs),
                };
            return <li key={lock.id}>
              <strong>{boneLabel(lock.boneId)}</strong>
              <span>{` · ${lock.space === 'stage' ? '舞台坐标' : '角色坐标'} · 目标 ${formatNumber(lock.target.x)}, ${formatNumber(lock.target.y)}`}</span>
              <span>{` · 生效 ${lock.activeRange ? `${lock.activeRange.startMs}–${lock.activeRange.endMs} 毫秒` : '全段'} · 权重 ${formatNumber(lock.weight ?? 1)}`}</span>
              <div className="animation-curve-fields">
                <Button variant="secondary" disabled={!editable} onClick={() => toggleFootDirection(lock)}>
                  {lock.footRotationDeg === undefined
                    ? '锁定脚掌方向'
                    : `解除脚掌方向（${formatNumber(lock.footRotationDeg)}°）`}
                </Button>
                <Button variant="secondary" disabled={!editable} onClick={() => removeLock(lock.id)}>移除末端锁定</Button>
              </div>
              <div className="animation-curve-fields">
                <label>权重<input type="number" min={0.05} max={1} step={0.05} disabled={!editable}
                  data-testid={`character-end-effector-weight-${lock.id}`}
                  value={weightDraft?.lockId === lock.id
                    ? weightDraft.value
                    : formatNumber(lock.weight ?? 1)}
                  onChange={(event) => setWeightDraft({ lockId: lock.id, value: event.target.value })} /></label>
                <Button variant="secondary" disabled={!editable}
                  data-testid={`character-end-effector-apply-weight-${lock.id}`}
                  onClick={() => applyLockWeight(lock, false)}>应用权重</Button>
                <Button variant="secondary" disabled={!editable || (lock.weight ?? 1) === 1}
                  data-testid={`character-end-effector-reset-weight-${lock.id}`}
                  onClick={() => applyLockWeight(lock, true)}>恢复权重</Button>
              </div>
              <div className="animation-curve-fields">
                <label>开始毫秒<input type="number" step={1} disabled={!editable} value={draft.start}
                  onChange={(event) => setRangeDraft({ ...draft, start: event.target.value })} /></label>
                <label>结束毫秒<input type="number" step={1} disabled={!editable} value={draft.end}
                  onChange={(event) => setRangeDraft({ ...draft, end: event.target.value })} /></label>
                <Button variant="secondary" disabled={!editable}
                  onClick={() => applyActiveRange(lock, false)}>应用区间</Button>
                <Button variant="secondary" disabled={!editable || !lock.activeRange}
                  onClick={() => applyActiveRange(lock, true)}>改为全段</Button>
              </div>
              {residual ? <p role="alert">{residual}</p> : null}
            </li>;
          })}
        </ul>}
      {lockError ? <p role="alert">{lockError}</p> : null}
    </details> : null}
    {error ? <p role="alert">{error}</p> : null}
  </details>;
}

export function CharacterBoneControl(props: CharacterBoneTarget): React.JSX.Element | null {
  const characterId = 'characterId' in props
    ? props.characterId
    : props.layer.source.kind === 'character' ? props.layer.source.characterId : undefined;
  const original = props.snapshot.project.characters.find(({ id }) => id === characterId);
  if (original?.mode !== 'adaptive-parts') return null;
  const supplement = 'layer' in props && props.layer.characterAppearance?.rig &&
    props.layer.characterAppearance.rig.supplementVisibility;
  const character = supplement && 'layer' in props ? resolveEffectiveRig(original, props.layer) : original;
  const target = supplement && 'layer' in props ? { ...props, hideDefinitionControls: true } : props;
  if ((character.bones?.length ?? 0) === 0) {
    const partCount = character.parts.filter((part) => part.visible).length;
    if (partCount === 0) return null;
  }
  if ('layer' in props && props.hideDefinitionControls && !character.bones?.length) return null;
  return <CharacterBoneForm
    key={JSON.stringify([editorProjectStore.getProjectInstanceId(), character.id, 'layer' in props ? props.layer.id : null])}
    {...target} character={character} />;
}
