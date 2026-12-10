import {
  applyDiscretePropertyKeyMove,
  copyDiscretePropertyKeys,
  deleteDiscretePropertyKeys,
  discretePropertyKeyId,
  frameIndexForTimeMs,
  frameTimeMs,
  insertDiscretePropertyKeyAtTime,
  pasteDiscretePropertyKeys,
  planDiscretePropertyKeyMove,
  planDiscretePropertyKeyScale,
  setDiscretePropertyKeysEasing,
  setDiscretePropertyKeysValue,
  type AnimationCurve,
  type AnimationInterpolation,
  type AnimationProperty,
  type AnimationTargetRef,
  type DiscreteKeyConflictPolicy,
  type CharacterPartAttachmentEvent,
  type DiscretePropertyKeyClipboard,
  type DiscretePropertyKeyRef,
  type Project,
} from '../../../domain';
import {
  editorProjectStore,
  type EditorProjectSnapshot,
} from '../../stores/EditorProjectStore';
import {
  selectionStore,
  type TimelineTimeSelectionRef,
} from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';

export interface PartAttachmentClipboard {
  readonly shotId: string;
  readonly events: readonly CharacterPartAttachmentEvent[];
}

type DopeSheetClipboard = { kind: 'property-key'; value: DiscretePropertyKeyClipboard } |
  { kind: 'part-attachment'; value: PartAttachmentClipboard };

let activeClipboard: { readonly projectInstanceId: number | null; readonly clipboard: DopeSheetClipboard } | null = null;
const clipboardListeners = new Set<() => void>();

export function subscribeDopeSheetClipboard(listener: () => void): () => void {
  clipboardListeners.add(listener);
  return () => { clipboardListeners.delete(listener); };
}

function setClipboard(clipboard: DopeSheetClipboard | null): void {
  activeClipboard = clipboard ? { projectInstanceId: editorProjectStore.getProjectInstanceId(), clipboard } : null;
  for (const listener of clipboardListeners) listener();
}

function getClipboard(): DopeSheetClipboard | null {
  if (activeClipboard && activeClipboard.projectInstanceId !== editorProjectStore.getProjectInstanceId()) {
    activeClipboard = null;
  }
  return activeClipboard?.clipboard ?? null;
}

export function getDopeSheetClipboard(): DiscretePropertyKeyClipboard | null {
  const clipboard = getClipboard();
  return clipboard?.kind === 'property-key' ? clipboard.value : null;
}

export function getPartAttachmentClipboard(): PartAttachmentClipboard | null {
  const clipboard = getClipboard();
  return clipboard?.kind === 'part-attachment' ? clipboard.value : null;
}

export function setPartAttachmentClipboard(value: PartAttachmentClipboard): void {
  setClipboard({ kind: 'part-attachment', value });
}

export function clearDopeSheetClipboard(): void {
  setClipboard(null);
}

export function isLiveTransactionValid(
  expectedSnapshot: EditorProjectSnapshot,
  expectedInstanceId: number | null,
  expectedShotId: string,
): boolean {
  const live = editorProjectStore.getSnapshot();
  return Boolean(
    live &&
      live === expectedSnapshot &&
      live.revision === expectedSnapshot.revision &&
      editorProjectStore.getProjectInstanceId() === expectedInstanceId &&
      shotStore.getCurrentShotId() === expectedShotId,
  );
}

function toTimeSelectionRefs(
  keys: readonly DiscretePropertyKeyRef[],
): Extract<TimelineTimeSelectionRef, { kind: 'property-key' }>[] {
  return keys.map((key) => ({
    kind: 'property-key',
    layerId: key.layerId,
    target: key.target,
    property: key.property,
    timeMs: key.timeMs,
  }));
}

/** Replace only processed key identities, retaining filtered keys and selected clips. */
export function selectRemappedDiscreteKeys(
  editedKeys: readonly DiscretePropertyKeyRef[],
  remappedKeys: readonly DiscretePropertyKeyRef[],
): void {
  const editedIds = new Set(editedKeys.map(discretePropertyKeyId));
  const retained = selectionStore.getSelectedTimeItems().filter(
    (item) => item.kind !== 'property-key' || !editedIds.has(discretePropertyKeyId(item)),
  );
  selectionStore.selectTimeItems([...retained, ...toTimeSelectionRefs(remappedKeys)]);
}

/** Pure read-only preview for dragging discrete property keys from an original snapshot. */
export function previewDiscreteKeyMove(
  originalProject: Project,
  shotId: string,
  keys: readonly DiscretePropertyKeyRef[],
  deltaFrames: number,
  conflictPolicy: DiscreteKeyConflictPolicy = 'preserve',
): { readonly ok: true; readonly project: Project; readonly remappedKeys: readonly DiscretePropertyKeyRef[] } | { readonly ok: false; readonly message: string } {
  try {
    const plan = planDiscretePropertyKeyMove(originalProject, {
      shotId,
      keys,
      deltaFrames,
      conflictPolicy,
    });
    const result = applyDiscretePropertyKeyMove(originalProject, plan);
    return { ok: true, project: result.project, remappedKeys: result.remappedKeys };
  } catch (cause) {
    return {
      ok: false,
      message: cause instanceof Error ? cause.message : '无法移动所选关键帧。',
    };
  }
}

/** Commit an atomic discrete key move (1 EditorProjectStore update = 1 History entry). */
export function commitDiscreteKeyMove(
  capturedSnapshot: EditorProjectSnapshot,
  capturedInstanceId: number | null,
  shotId: string,
  keys: readonly DiscretePropertyKeyRef[],
  deltaFrames: number,
  conflictPolicy: DiscreteKeyConflictPolicy = 'preserve',
): { readonly committed: boolean; readonly remappedKeys: readonly DiscretePropertyKeyRef[] } {
  if (!isLiveTransactionValid(capturedSnapshot, capturedInstanceId, shotId)) {
    return { committed: false, remappedKeys: keys };
  }
  const plan = planDiscretePropertyKeyMove(capturedSnapshot.project, {
    shotId,
    keys,
    deltaFrames,
    conflictPolicy,
  });
  if (!plan.changed) {
    return { committed: false, remappedKeys: keys };
  }
  const result = applyDiscretePropertyKeyMove(capturedSnapshot.project, plan);
  if (result.project === capturedSnapshot.project) {
    return { committed: false, remappedKeys: keys };
  }
  editorProjectStore.updateProject(
    result.project,
    keys.length > 1 ? '批量移动属性关键帧' : '移动属性关键帧',
  );
  selectRemappedDiscreteKeys(keys, result.remappedKeys);
  return { committed: true, remappedKeys: result.remappedKeys };
}

/** Commit proportional retiming/scaling of explicitly selected discrete keys around an anchor. */
export function commitDiscreteKeyScale(
  capturedSnapshot: EditorProjectSnapshot,
  capturedInstanceId: number | null,
  shotId: string,
  keys: readonly DiscretePropertyKeyRef[],
  anchorTimeMs: number,
  scaleFactor: number,
  conflictPolicy: DiscreteKeyConflictPolicy = 'preserve',
): { readonly committed: boolean; readonly remappedKeys: readonly DiscretePropertyKeyRef[] } {
  if (!isLiveTransactionValid(capturedSnapshot, capturedInstanceId, shotId)) {
    return { committed: false, remappedKeys: keys };
  }
  const plan = planDiscretePropertyKeyScale(capturedSnapshot.project, {
    shotId,
    keys,
    anchorTimeMs,
    scaleFactor,
    conflictPolicy,
  });
  if (!plan.changed) {
    return { committed: false, remappedKeys: keys };
  }
  const result = applyDiscretePropertyKeyMove(capturedSnapshot.project, plan);
  if (result.project === capturedSnapshot.project) {
    return { committed: false, remappedKeys: keys };
  }
  editorProjectStore.updateProject(result.project, '缩放属性关键帧选段');
  selectRemappedDiscreteKeys(keys, result.remappedKeys);
  return { committed: true, remappedKeys: result.remappedKeys };
}

/** Commit atomic deletion of selected discrete property keys. */
export function commitDiscreteKeyDelete(
  capturedSnapshot: EditorProjectSnapshot,
  capturedInstanceId: number | null,
  shotId: string,
  keys: readonly DiscretePropertyKeyRef[],
): boolean {
  if (!isLiveTransactionValid(capturedSnapshot, capturedInstanceId, shotId) || keys.length === 0) {
    return false;
  }
  const nextProject = deleteDiscretePropertyKeys(capturedSnapshot.project, {
    shotId,
    keys,
  });
  if (nextProject === capturedSnapshot.project) return false;
  editorProjectStore.updateProject(
    nextProject,
    keys.length > 1 ? '批量删除属性关键帧' : '删除属性关键帧',
  );
  return true;
}

/** Commit atomic easing update across selected discrete keys (deduplicated outgoing segments). */
export function commitDiscreteKeyEasing(
  capturedSnapshot: EditorProjectSnapshot,
  capturedInstanceId: number | null,
  shotId: string,
  keys: readonly DiscretePropertyKeyRef[],
  interpolation: AnimationInterpolation,
  curveToNext?: AnimationCurve,
): { readonly committed: boolean; readonly updatedCount: number; readonly skippedTailCount: number } {
  if (!isLiveTransactionValid(capturedSnapshot, capturedInstanceId, shotId) || keys.length === 0) {
    return { committed: false, updatedCount: 0, skippedTailCount: 0 };
  }
  const result = setDiscretePropertyKeysEasing(capturedSnapshot.project, {
    shotId,
    keys,
    interpolation,
    curveToNext,
  });
  if (result.updatedCount === 0 || result.project === capturedSnapshot.project) {
    return { committed: false, updatedCount: 0, skippedTailCount: result.skippedTailCount };
  }
  editorProjectStore.updateProject(result.project, '设置关键帧插值');
  return {
    committed: true,
    updatedCount: result.updatedCount,
    skippedTailCount: result.skippedTailCount,
  };
}

/** Commit atomic value update across compatible selected discrete keys. */
export function commitDiscreteKeyValues(
  capturedSnapshot: EditorProjectSnapshot,
  capturedInstanceId: number | null,
  shotId: string,
  keys: readonly DiscretePropertyKeyRef[],
  mode: 'set' | 'delta',
  value: number,
): boolean {
  if (!isLiveTransactionValid(capturedSnapshot, capturedInstanceId, shotId) || keys.length === 0) {
    return false;
  }
  const nextProject = setDiscretePropertyKeysValue(capturedSnapshot.project, {
    shotId,
    keys,
    mode,
    value,
  });
  if (nextProject === capturedSnapshot.project) return false;
  editorProjectStore.updateProject(nextProject, '编辑关键帧数值');
  return true;
}

/** Copy selected discrete property keys into the session clipboard. */
export function copySelectedDiscreteKeys(
  project: Project,
  shotId: string,
  keys: readonly DiscretePropertyKeyRef[],
): DiscretePropertyKeyClipboard {
  const clipboard = copyDiscretePropertyKeys(project, { shotId, keys });
  setClipboard({ kind: 'property-key', value: clipboard });
  return clipboard;
}

/** Paste copied discrete property keys at `targetTimeMs` in one formal commit. */
export function commitPasteDiscreteKeys(
  capturedSnapshot: EditorProjectSnapshot,
  capturedInstanceId: number | null,
  shotId: string,
  targetTimeMs: number,
  options: {
    readonly targetLayerId?: string;
    readonly conflictPolicy?: DiscreteKeyConflictPolicy;
  } = {},
): { readonly committed: boolean; readonly remappedKeys: readonly DiscretePropertyKeyRef[] } {
  const clipboard = getDopeSheetClipboard();
  if (!clipboard || !isLiveTransactionValid(capturedSnapshot, capturedInstanceId, shotId)) {
    return { committed: false, remappedKeys: [] };
  }
  const result = pasteDiscretePropertyKeys(capturedSnapshot.project, {
    shotId,
    clipboard,
    targetTimeMs,
    targetLayerId: options.targetLayerId,
    conflictPolicy: options.conflictPolicy ?? 'preserve',
  });
  if (result.project === capturedSnapshot.project) {
    return { committed: false, remappedKeys: [] };
  }
  editorProjectStore.updateProject(result.project, '粘贴属性关键帧');
  selectionStore.selectTimeItems(toTimeSelectionRefs(result.remappedKeys));
  return { committed: true, remappedKeys: result.remappedKeys };
}

/** Duplicate selected discrete keys shifted forward by `offsetFrames` (defaults to span + 1 frame). */
export function commitDuplicateDiscreteKeys(
  capturedSnapshot: EditorProjectSnapshot,
  capturedInstanceId: number | null,
  shotId: string,
  keys: readonly DiscretePropertyKeyRef[],
  conflictPolicy: DiscreteKeyConflictPolicy = 'preserve',
): { readonly committed: boolean; readonly remappedKeys: readonly DiscretePropertyKeyRef[] } {
  if (!isLiveTransactionValid(capturedSnapshot, capturedInstanceId, shotId) || keys.length === 0) {
    return { committed: false, remappedKeys: [] };
  }
  const clipboard = copyDiscretePropertyKeys(capturedSnapshot.project, { shotId, keys });
  const maxRelFrames = Math.max(0, ...clipboard.entries.map((e) => e.relativeFrames));
  const anchorFrame = frameIndexForTimeMs(clipboard.anchorTimeMs);
  const targetTimeMs = frameTimeMs(anchorFrame + maxRelFrames + 1);
  const result = pasteDiscretePropertyKeys(capturedSnapshot.project, {
    shotId,
    clipboard,
    targetTimeMs,
    conflictPolicy,
  });
  if (result.project === capturedSnapshot.project) {
    return { committed: false, remappedKeys: [] };
  }
  editorProjectStore.updateProject(result.project, '创建属性关键帧副本');
  selectRemappedDiscreteKeys(keys, result.remappedKeys);
  return { committed: true, remappedKeys: result.remappedKeys };
}

/** Insert an evaluated property keyframe on a single property track at `timeMs`. */
export function commitInsertPropertyKeyAtTime(
  capturedSnapshot: EditorProjectSnapshot,
  capturedInstanceId: number | null,
  shotId: string,
  layerId: string,
  target: AnimationTargetRef,
  property: AnimationProperty,
  timeMs: number,
): boolean {
  if (!isLiveTransactionValid(capturedSnapshot, capturedInstanceId, shotId)) {
    return false;
  }
  const nextProject = insertDiscretePropertyKeyAtTime(capturedSnapshot.project, {
    shotId,
    layerId,
    target,
    property,
    timeMs,
  });
  if (nextProject === capturedSnapshot.project) return false;
  editorProjectStore.updateProject(nextProject, '插入属性关键帧');
  selectionStore.selectTimeItems([
    { kind: 'property-key', layerId, target, property, timeMs },
  ]);
  return true;
}
