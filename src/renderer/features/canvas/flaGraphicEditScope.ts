import {
  decomposeSvgToEditableShapeRegions,
  resolveInstanceDrawings,
  findFlaExtractedShapeRegionByPath,
  isFlaGraphicEditableSubtreeShapeNode,
  isFlaGraphicNodeTransformable,
  resolveFlaGraphicStructureFrame,
  resolveFlaGraphicSymbolChildren,
  type FlaEditableShapeRegion,
  type FlaGraphicDefinition,
  type FlaGraphicShapeNodeOverride,
  type FlaGraphicShapeOverrides,
  type FlaGraphicStructure,
  type FlaGraphicStructureFrame,
  type FlaGraphicStructureNode,
  type ImageAsset,
  type Layer,
  type Project,
  type Shot,
} from '../../../domain';
import { resolveCharacterPartGraphicOccurrence } from '../../../domain/character-part-graphic-occurrence';
import type { AffineMatrix2D } from '../../../shared/affine-matrix';

export type FlaGraphicEditDrafts = Readonly<
  Record<string, Readonly<Record<string, AffineMatrix2D>>>
>;

export type FlaGraphicEditMode = 'instance' | 'definition';

/**
 * An FLA Graphic edit scope only owns the canvas while no formal camera frame
 * and no playback owns it. Playback suspends the projection instead of
 * discarding the scope, so the same scope resumes when playback stops if its
 * target is still valid.
 */
export function resolveFlaGraphicEditActive(input: {
  readonly cameraViewActive: boolean;
  readonly cameraTool: boolean;
  readonly playbackActive: boolean;
  readonly targetKey: string | null;
  readonly scopeTargetKey: string | null | undefined;
}): boolean {
  return Boolean(
    !input.playbackActive &&
      !input.cameraViewActive &&
      !input.cameraTool &&
      input.targetKey &&
      input.scopeTargetKey === input.targetKey,
  );
}

/**
 * Played/exposure cell requested by the internal timeline. This is deliberately
 * separate from the authored frame ordinal: a played cell may be a held
 * exposure of an earlier authored keyframe (native Graphic authoring), and the
 * canvas/structure/Inspector/write path must follow the authored frame while
 * the exposure control keeps showing the played cell.
 */
export interface FlaGraphicExposureSelection {
  /** Present for production session state; rejects exposure from another session. */
  readonly sessionKey?: string;
  readonly animationId: string;
  readonly exposureFrameOrdinal: number;
}

export interface FlaGraphicPartOccurrenceAddress {
  readonly partId: string;
  readonly sourceIdentity: string;
}

export interface FlaGraphicEditTarget {
  readonly key: string;
  readonly sessionKey: string;
  readonly projectId: string;
  readonly projectRoot: string;
  readonly projectInstanceId: number;
  readonly shotId: string;
  readonly layerId: string;
  readonly layer: Layer;
  readonly animation: FlaGraphicDefinition;
  readonly partOccurrence?: FlaGraphicPartOccurrenceAddress & {
    readonly shotTimeMs: number;
    readonly internalTimeMs?: number;
    readonly rootPath: readonly string[];
  };
  /** Played exposure cell ordinal (the internal timeline selection). */
  readonly exposureFrameOrdinal: number;
  /** Authoritative authored frame ordinal that owns the displayed content. */
  readonly frameOrdinal: number;
  /** True when the played cell holds an earlier authored keyframe. */
  readonly heldExposure: boolean;
  readonly frame: FlaGraphicStructureFrame;
}

export interface FlaGraphicEditScopeState {
  readonly targetKey: string;
  readonly sessionKey?: string;
  readonly editMode: FlaGraphicEditMode;
  readonly partOccurrence?: FlaGraphicPartOccurrenceAddress;
  readonly frameOrdinal: number;
  readonly path: readonly string[];
}

/** Returns the parent scope, or null when the current scope is the instance root. */
export function parentFlaGraphicEditScopePath(
  path: readonly string[],
): readonly string[] | null {
  return path.length === 0 ? null : path.slice(0, -1);
}

export interface FlaGraphicExitScopeTransition {
  readonly nextScopePath: readonly string[] | null;
  readonly nextSelectedNodePath: readonly string[] | null;
}

/**
 * Computes the next scope path and selection continuity when exiting one level
 * of FLA Graphic edit scope: popping to a parent scope re-selects the exited
 * Group/Symbol if it is still selectable; popping from the root scope exits
 * edit mode.
 */
export function resolveFlaGraphicExitScopeTransition(
  frame: FlaGraphicStructureFrame,
  currentScopePath: readonly string[],
  structure?: Pick<FlaGraphicStructure, 'symbolDefinitions'> | null,
): FlaGraphicExitScopeTransition {
  const parentPath = parentFlaGraphicEditScopePath(currentScopePath);
  if (!parentPath) {
    return { nextScopePath: null, nextSelectedNodePath: null };
  }
  const exitedNode = getFlaGraphicNodeAtPath(frame, currentScopePath, structure);
  const nextSelectedNodePath = exitedNode && flaGraphicNodeCanSelect(exitedNode)
    ? [...currentScopePath]
    : null;
  return { nextScopePath: parentPath, nextSelectedNodePath };
}

export function recordFlaGraphicEditDraft(
  drafts: FlaGraphicEditDrafts,
  targetKey: string,
  path: readonly string[],
  matrix: AffineMatrix2D,
): FlaGraphicEditDrafts {
  const nodeKey = flaGraphicNodePathKey(path);
  return {
    ...drafts,
    [targetKey]: {
      ...drafts[targetKey],
      [nodeKey]: matrix,
    },
  };
}

export function clearFlaGraphicEditDraft(
  drafts: FlaGraphicEditDrafts,
  targetKey: string,
  path: readonly string[],
): FlaGraphicEditDrafts {
  const nodeKey = flaGraphicNodePathKey(path);
  const targetDraft = drafts[targetKey];
  if (!targetDraft || !(nodeKey in targetDraft)) return drafts;
  const nextTargetDraft = { ...targetDraft };
  delete nextTargetDraft[nodeKey];
  const next = { ...drafts };
  if (Object.keys(nextTargetDraft).length === 0) delete next[targetKey];
  else next[targetKey] = nextTargetDraft;
  return next;
}

export function clearFlaGraphicEditTargetDrafts(
  drafts: FlaGraphicEditDrafts,
  targetKey: string,
): FlaGraphicEditDrafts {
  if (!(targetKey in drafts)) return drafts;
  const next = { ...drafts };
  delete next[targetKey];
  return next;
}

export function retainValidFlaGraphicEditDrafts(
  drafts: FlaGraphicEditDrafts,
  validTargetKeys: ReadonlySet<string>,
): FlaGraphicEditDrafts {
  const entries = Object.entries(drafts).filter(([key]) => validTargetKeys.has(key));
  return entries.length === Object.keys(drafts).length
    ? drafts
    : Object.fromEntries(entries);
}

// As in evaluateFlaGraphicVisual, a new structure snapshot invalidates the
// previous entry. Image decodes, selection redraws and playhead ticks do not.
const structureKeys = new WeakMap<FlaGraphicStructure, string>();
function structureIdentity(structure: FlaGraphicStructure): string {
  const cached = structureKeys.get(structure);
  if (cached) return cached;
  const structureText = JSON.stringify(structure);
  // Two independent 32-bit streams keep the transient target key compact while
  // including every persisted node, transform, fallback reference, and frame.
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (let index = 0; index < structureText.length; index += 1) {
    const code = structureText.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193);
    second = Math.imul(second ^ (code + index), 0x85ebca6b);
  }
  const key = `${structureText.length}:${(first >>> 0).toString(16)}:${(second >>> 0).toString(16)}`;
  structureKeys.set(structure, key);
  return key;
}

export function resolveFlaGraphicEditTarget(input: {
  readonly project: Project | null;
  readonly projectRoot: string | null;
  readonly projectInstanceId: number | null;
  readonly shot: Shot | null;
  readonly layerId: string | null;
  /** Internal-timeline exposure selection; ignored for another Definition. */
  readonly exposure?: FlaGraphicExposureSelection | null;
  readonly partOccurrence?: { readonly partId: string; readonly sourceIdentity?: string } | null;
  readonly shotTimeMs?: number;
}): FlaGraphicEditTarget | null {
  const { project, projectRoot, projectInstanceId, shot, layerId, exposure } = input;
  if (!project || !projectRoot || projectInstanceId === null || !shot || !layerId) {
    return null;
  }
  const layer = shot.layers.find((candidate) => candidate.id === layerId);
  if (!layer) return null;
  const occurrence = input.partOccurrence && input.shotTimeMs !== undefined
    ? resolveCharacterPartGraphicOccurrence(project, shot, layer, input.partOccurrence.partId, input.shotTimeMs)
    : null;
  if (input.partOccurrence && (!occurrence || (input.partOccurrence.sourceIdentity !== undefined &&
    input.partOccurrence.sourceIdentity !== occurrence.sourceIdentity))) return null;
  if (!occurrence && layer.source.kind !== 'animation') return null;
  const animationSource = layer.source.kind === 'animation' ? layer.source : null;
  const animation = occurrence?.definition ?? project.animations.find((candidate) => candidate.id === animationSource?.animationId);
  if (
    !animation ||
    !('kind' in animation) ||
    animation.kind !== 'fla-graphic' ||
    !animation.structure
  ) return null;
  // Played exposure cells, the authored frame, and the internal millisecond
  // clock are three different axes. The edit target identity must not change
  // when only the played cell changes, otherwise switching frames silently
  // drops the active edit scope; the authored frame is validated separately.
  //
  // Only *stable identity* belongs here. Frame copying, blank keyframes and
  // exposure extend/shorten mutate the Definition's mutable frame list
  // (`animation.frames` includes generated source geometry) and its structure
  // content, but they are still the same Definition instance/session: putting
  // either into the session identity would end the active internal edit after
  // every frame-list/content operation (#1506 F1).
  const sessionParts = [
    projectInstanceId,
    project.id,
    projectRoot,
    shot.id,
    layer.id,
    animationSource?.flaOccurrence?.occurrenceId ?? null,
    animationSource?.flaOccurrence?.sourceAddress ?? null,
    animationSource?.flaOccurrence?.adapterIdentity ?? null,
    animation.id,
    animation.source.origin ?? null,
    animation.source.sha256,
    animation.source.targetName,
    animation.source.anchor,
    animation.source.canvas,
    ...(occurrence ? [occurrence.partId, occurrence.sourceIdentity] : []),
  ];
  const sessionKey = JSON.stringify(sessionParts);
  const requestedExposureOrdinal =
    occurrence?.exposureFrameOrdinal ??
      (exposure && exposure.animationId === animation.id &&
        (exposure.sessionKey === undefined || exposure.sessionKey === sessionKey)
        ? exposure.exposureFrameOrdinal
        : layer.animationFirstFrame ?? 0);
  const exposureFrameOrdinal = resolveFlaGraphicExposureFrameOrdinal(
    animation.structure,
    requestedExposureOrdinal,
  );
  const resolved = resolveFlaGraphicStructureFrame(
    animation.structure,
    exposureFrameOrdinal,
  );
  if (!resolved) return null;
  const frame = resolved.frame;
  const frameOrdinal = resolved.authoredOrdinal;
  const key = JSON.stringify([
    ...sessionParts,
    structureIdentity(animation.structure),
  ]);
  return {
    key,
    sessionKey,
    projectId: project.id,
    projectRoot,
    projectInstanceId,
    shotId: shot.id,
    layerId: layer.id,
    layer: occurrence ? {
      ...layer,
      flaGraphicInstanceTransformOverrides: occurrence.source.instanceTransformOverrides,
      flaGraphicInstanceShapeOverrides: undefined,
      flaGraphicInstanceTextOverrides: undefined,
    } : layer,
    ...(occurrence ? { partOccurrence: {
      partId: occurrence.partId, sourceIdentity: occurrence.sourceIdentity, rootPath: occurrence.rootPath,
      internalTimeMs: occurrence.internalTimeMs, shotTimeMs: occurrence.shotTimeMs,
    } } : {}),
    animation,
    exposureFrameOrdinal,
    frameOrdinal,
    heldExposure: frameOrdinal !== exposureFrameOrdinal,
    frame,
  };
}

/**
 * Clamps a requested played/exposure ordinal into the Definition's real,
 * contiguous exposure cells. An out-of-range request (for example after the
 * exposure was shortened) resolves to the nearest legal cell instead of
 * silently falling back to frame 0.
 */
export function resolveFlaGraphicExposureFrameOrdinal(
  structure: Pick<FlaGraphicStructure, 'frames'>,
  requested: number | null | undefined,
): number {
  const lastOrdinal = structure.frames.length - 1;
  if (lastOrdinal < 0) return 0;
  if (requested === null || requested === undefined || !Number.isFinite(requested)) {
    return 0;
  }
  return Math.min(Math.max(0, Math.trunc(requested)), lastOrdinal);
}

/**
 * Re-validates a selected scope/selection path against the authoritative frame
 * after a frame or scope switch. Identity is the persisted node id path, so a
 * path that no longer exists in the new authored frame is dropped rather than
 * kept as a stale write target.
 */
export function revalidateFlaGraphicNodePath(
  frame: FlaGraphicStructureFrame,
  path: readonly string[] | null | undefined,
  structure?: Pick<FlaGraphicStructure, 'symbolDefinitions'> | null,
  shapeOverrides?: {
    readonly shared?: FlaGraphicShapeOverrides;
    readonly instance?: FlaGraphicShapeOverrides;
  },
): readonly string[] | null {
  // Node selections never carry the empty instance-root path; `null` and `[]`
  // both mean "nothing selected" here so a stale path is dropped.
  if (!path || path.length === 0) return null;
  return getFlaGraphicNodeAtPath(frame, path, structure, shapeOverrides)
    ? [...path]
    : null;
}

export interface FlaGraphicNodePathFallback {
  /** Longest still-valid prefix, or null when even the first node is gone. */
  readonly path: readonly string[] | null;
  /** True when the exact authored path no longer exists and an ancestor was kept. */
  readonly fellBack: boolean;
}

/**
 * Re-resolves a persisted node path after the Definition content/frame list
 * changed (copy frame, blank keyframe, exposure resize, replacement, …).
 *
 * Only nodes that no longer exist fall back, locally, to their still-valid
 * parent. Everything legal is preserved verbatim so the author keeps editing the
 * same selection/path instead of losing it to a transient frame-list change
 * (#1506 F1).
 */
export function revalidateFlaGraphicNodePathWithParentFallback(
  frame: FlaGraphicStructureFrame,
  path: readonly string[] | null | undefined,
  structure?: Pick<FlaGraphicStructure, 'symbolDefinitions'> | null,
  shapeOverrides?: {
    readonly shared?: FlaGraphicShapeOverrides;
    readonly instance?: FlaGraphicShapeOverrides;
  },
): FlaGraphicNodePathFallback {
  if (!path || path.length === 0) return { path: null, fellBack: false };
  for (let length = path.length; length > 0; length -= 1) {
    const candidate = path.slice(0, length);
    if (getFlaGraphicNodeAtPath(frame, candidate, structure, shapeOverrides)) {
      return { path: candidate, fellBack: length !== path.length };
    }
  }
  return { path: null, fellBack: true };
}

export interface FlaGraphicEditScopeRecoveryResult {
  /** Scope to keep (with its live target key/frame), or null when it ended. */
  readonly scope: FlaGraphicEditScopeState | null;
  /** True when the active scope must be ended (real project/shot/instance/Definition switch). */
  readonly ended: boolean;
  /** Selected node path to keep, with a local parent fallback when needed. */
  readonly selectedPath: readonly string[] | null;
}

/**
 * Reconciles the active internal edit scope with the freshly resolved edit
 * target (#1506 F1).
 *
 * A changed `targetKey` alone is not a reason to end the session: the target key
 * intentionally includes the mutable Structure identity so transient previews
 * cannot leak across edits. The stable `sessionKey` (project instance, project,
 * shot, layer/occurrence, Definition identity) decides whether this is still the
 * same edit session. When it is, the scope is re-keyed to the live target, its
 * authored frame is refreshed, and its path/selection falls back only where the
 * persisted node identity disappeared. A real project/shot/instance/Definition
 * switch changes the session key and ends the scope.
 */
export function recoverFlaGraphicEditScope(input: {
  readonly scope: FlaGraphicEditScopeState | null;
  readonly target: FlaGraphicEditTarget | null;
  readonly validTargetKeys: ReadonlySet<string>;
  readonly selectedPath?: readonly string[] | null;
  readonly shapeOverrides?: {
    readonly shared?: FlaGraphicShapeOverrides;
    readonly instance?: FlaGraphicShapeOverrides;
  };
}): FlaGraphicEditScopeRecoveryResult {
  const { scope, target, validTargetKeys } = input;
  const selectedPathFor = (
    frame: FlaGraphicStructureFrame,
    structure: Pick<FlaGraphicStructure, 'symbolDefinitions'> | null | undefined,
  ): readonly string[] | null => {
    if (input.selectedPath === undefined) return null;
    return revalidateFlaGraphicNodePathWithParentFallback(
      frame,
      input.selectedPath,
      structure,
      input.shapeOverrides,
    ).path;
  };
  if (!scope) {
    return {
      scope: null,
      ended: false,
      selectedPath:
        target && input.selectedPath
          ? selectedPathFor(target.frame, target.animation.structure)
          : (input.selectedPath ?? null),
    };
  }
  const sameSession = Boolean(
    target && scope.sessionKey && target.sessionKey === scope.sessionKey,
  );
  if (!sameSession) {
    // A target key that is still legal (for example the resolver's own
    // dependency list has not caught up yet) keeps the scope untouched.
    if (validTargetKeys.has(scope.targetKey)) {
      return {
        scope,
        ended: false,
        selectedPath: input.selectedPath ?? null,
      };
    }
    return { scope: null, ended: true, selectedPath: null };
  }
  const structure = target!.animation.structure;
  const scopePath =
    scope.path.length === 0
      ? []
      : (revalidateFlaGraphicNodePathWithParentFallback(
          target!.frame,
          scope.path,
          structure,
        ).path ?? target!.partOccurrence?.rootPath ?? []);
  const root = target!.partOccurrence?.rootPath ?? [];
  const ownsPath = (path: readonly string[] | null) => Boolean(path &&
    root.every((segment, index) => path[index] === segment));
  const selectedPath = selectedPathFor(target!.frame, structure);
  return {
    scope: {
      ...scope,
      targetKey: target!.key,
      frameOrdinal: target!.frameOrdinal,
      path: ownsPath(scopePath) ? scopePath : root,
    },
    ended: false,
    selectedPath: ownsPath(selectedPath) ? selectedPath : null,
  };
}

/**
 * A pointer gesture started on one edit target/frame must never commit into a
 * different one. The session records the authoritative target identity at
 * gesture start; a late pointer-up after a frame/scope switch is rejected
 * without writing.
 */
export interface FlaGraphicEditGestureSession {
  readonly targetKey: string;
  readonly layerId: string;
  readonly exposureFrameOrdinal: number;
  readonly frameOrdinal: number;
  readonly nodePathKey: string;
  /** Edit mode pinned at gesture start (instance vs shared Definition). */
  readonly editMode?: FlaGraphicEditMode;
  /**
   * Internal Graphic time pinned at gesture start (definition authoring only).
   * `null` is a legal authored base-pose state, not "unknown": a 120ms -> base
   * pose switch is a different gesture and must cancel, never commit.
   */
  readonly internalTimeMs?: number | null;
  /** Project snapshot identity pinned at gesture start when available. */
  readonly snapshotKey?: string;
  /** Monotonic per-gesture owner id; late events from an older gesture never claim the new one. */
  readonly gestureId?: number;
}

export interface FlaGraphicEditGestureLiveState {
  readonly editMode?: FlaGraphicEditMode;
  readonly internalTimeMs?: number | null;
  readonly snapshotKey?: string;
}

function sameGestureAxis<T>(pinned: T | undefined, live: T | undefined): boolean {
  // An axis that was not pinned is not compared; a pinned axis (including an
  // explicit `null` base pose) must match the live value exactly.
  if (pinned === undefined) return true;
  return pinned === live;
}

export function createFlaGraphicEditGestureSession(
  target: FlaGraphicEditTarget,
  nodePath: readonly string[],
  state?: FlaGraphicEditGestureLiveState,
  gestureId?: number,
): FlaGraphicEditGestureSession {
  return {
    targetKey: target.key,
    layerId: target.layerId,
    exposureFrameOrdinal: target.exposureFrameOrdinal,
    frameOrdinal: target.frameOrdinal,
    nodePathKey: flaGraphicNodePathKey(nodePath),
    ...(state?.editMode ? { editMode: state.editMode } : {}),
    ...(state && 'internalTimeMs' in state
      ? { internalTimeMs: state.internalTimeMs ?? null }
      : {}),
    ...(state?.snapshotKey ? { snapshotKey: state.snapshotKey } : {}),
    ...(gestureId !== undefined ? { gestureId } : {}),
  };
}

/**
 * True when a gesture event belongs to the pinned session. A session created
 * with a real gesture id only accepts events carrying that exact id, so a late
 * move/end from an already-cancelled gesture can never claim a newer session.
 */
export function isFlaGraphicGestureEventOwner(
  session: FlaGraphicEditGestureSession | null | undefined,
  gestureId: number | undefined,
): boolean {
  if (!session || session.gestureId === undefined) return true;
  return session.gestureId === gestureId;
}

export function isFlaGraphicEditGestureSessionCurrent(
  session: FlaGraphicEditGestureSession,
  target: FlaGraphicEditTarget,
  nodePath: readonly string[],
  state?: FlaGraphicEditGestureLiveState,
): boolean {
  if (
    session.targetKey !== target.key ||
    session.layerId !== target.layerId ||
    session.exposureFrameOrdinal !== target.exposureFrameOrdinal ||
    session.frameOrdinal !== target.frameOrdinal ||
    session.nodePathKey !== flaGraphicNodePathKey(nodePath)
  ) {
    return false;
  }
  if (!state) return true;
  // Every live axis that was pinned at gesture start must still match. An
  // explicit `null` (base pose, no internal timeline) is a real value: a
  // 120ms -> null switch cancels instead of silently committing into the base
  // pose.
  if (
    session.editMode !== undefined &&
    state.editMode !== undefined &&
    session.editMode !== state.editMode
  ) {
    return false;
  }
  if (
    session.internalTimeMs !== undefined &&
    'internalTimeMs' in state &&
    !sameGestureAxis(session.internalTimeMs, state.internalTimeMs)
  ) {
    return false;
  }
  if (
    session.snapshotKey !== undefined &&
    'snapshotKey' in state &&
    !sameGestureAxis(session.snapshotKey, state.snapshotKey)
  ) {
    return false;
  }
  return true;
}

export type FlaGraphicGestureOwnership = 'record' | 'cancel' | 'ignore';

/**
 * Who owns one gesture preview frame (#1506 F2).
 *
 * Only a gesture that pinned its session at `dragStart`/`transformStart` may
 * record a transient draft. A late preview from an already-cancelled gesture
 * (`session === null`) must not re-claim ownership, and a preview whose pinned
 * target/frame/mode/internal time/snapshot no longer matches must cancel the
 * gesture instead of silently retargeting it.
 */
export function resolveFlaGraphicGestureOwnership(input: {
  readonly session: FlaGraphicEditGestureSession | null;
  readonly target: FlaGraphicEditTarget | null;
  readonly nodePath: readonly string[];
  readonly state?: FlaGraphicEditGestureLiveState;
  readonly gestureId?: number;
}): FlaGraphicGestureOwnership {
  const { session, target, nodePath, state, gestureId } = input;
  if (!session) return 'ignore';
  if (!isFlaGraphicGestureEventOwner(session, gestureId)) return 'ignore';
  if (!target) return 'cancel';
  return isFlaGraphicEditGestureSessionCurrent(session, target, nodePath, state)
    ? 'record'
    : 'cancel';
}

export type FlaGraphicGestureCommitDecision =
  | { readonly status: 'missing-session' }
  | { readonly status: 'stale' }
  | { readonly status: 'commit'; readonly target: FlaGraphicEditTarget };

/**
 * Decides whether a pointer-up may write its gesture (#1506 F2). A real
 * commit needs the session pinned at gesture start to still own the *current*
 * target, node, edit mode, internal time and snapshot; otherwise nothing is
 * written and the caller only reverts the transient preview. A late event from
 * an older gesture is rejected by `isFlaGraphicGestureEventOwner` before this
 * decision is applied (#1507 G4).
 */
export function resolveFlaGraphicGestureCommit(input: {
  readonly session: FlaGraphicEditGestureSession | null;
  readonly target: FlaGraphicEditTarget | null;
  readonly nodePath: readonly string[];
  readonly state?: FlaGraphicEditGestureLiveState;
}): FlaGraphicGestureCommitDecision {
  const { session, target, nodePath, state } = input;
  if (!session) return { status: 'missing-session' };
  if (!target) return { status: 'stale' };
  if (!isFlaGraphicEditGestureSessionCurrent(session, target, nodePath, state)) {
    return { status: 'stale' };
  }
  return { status: 'commit', target };
}

export function getFlaGraphicScopeNodes(
  frame: FlaGraphicStructureFrame,
  path: readonly string[],
  structure?: Pick<FlaGraphicStructure, 'symbolDefinitions'> | null,
): readonly FlaGraphicStructureNode[] {
  if (path.length === 0) {
    return frame.layers.flatMap((layer) =>
      [...layer.nodes].sort((left, right) => left.drawOrder - right.drawOrder),
    );
  }
  const parent = getFlaGraphicNodeAtPath(frame, path, structure);
  if (parent?.type === 'group') {
    return [...parent.children].sort((left, right) => left.drawOrder - right.drawOrder);
  }
  if (parent?.type === 'symbol') {
    return [...resolveFlaGraphicSymbolChildren(parent, structure)].sort(
      (left, right) => left.drawOrder - right.drawOrder,
    );
  }
  return [];
}

export function getFlaGraphicNodeAtPath(
  frame: FlaGraphicStructureFrame,
  path: readonly string[],
  structure?: Pick<FlaGraphicStructure, 'symbolDefinitions'> | null,
  shapeOverrides?: {
    readonly shared?: FlaGraphicShapeOverrides;
    readonly instance?: FlaGraphicShapeOverrides;
  },
): FlaGraphicStructureNode | null {
  if (path.length === 0) return null;
  let nodes: readonly FlaGraphicStructureNode[] = frame.layers.flatMap(
    (layer) => layer.nodes,
  );
  let current: FlaGraphicStructureNode | undefined;
  for (const nodeId of path) {
    current = nodes.find((node) => node.id === nodeId);
    if (!current) {
      current = undefined;
      break;
    }
    nodes = current.type === 'group'
      ? current.children
      : current.type === 'symbol'
        ? resolveFlaGraphicSymbolChildren(current, structure)
        : [];
  }
  if (current) return current;
  if (!shapeOverrides) return null;
  const frameKey = String(frame.ordinal);
  const extracted =
    findFlaExtractedShapeRegionByPath(
      resolveInstanceDrawings(shapeOverrides.instance)?.[frameKey],
      path,
    ) ??
    findFlaExtractedShapeRegionByPath(
      shapeOverrides.shared?.[frameKey],
      path,
    );
  if (!extracted) return null;
  const ownerNode = getFlaGraphicNodeAtPath(frame, extracted.ownerPath, structure);
  return {
    id: extracted.entry.id,
    type: 'opaque',
    drawOrder: ownerNode?.drawOrder ?? 0,
    localTransform: extracted.entry.localTransform,
    opaqueKind: 'shape',
    fallbackScope: 'subtree',
    ...(ownerNode?.type === 'opaque' && ownerNode.sourceRef
      ? { sourceRef: ownerNode.sourceRef }
      : {}),
    ...(ownerNode?.type === 'opaque' && ownerNode.fallbackAssetId
      ? { fallbackAssetId: ownerNode.fallbackAssetId }
      : {}),
    fallbackViewBox: {
      x: extracted.entry.baseViewBox.x,
      y: extracted.entry.baseViewBox.y,
      width: Math.max(1e-6, extracted.entry.baseViewBox.width),
      height: Math.max(1e-6, extracted.entry.baseViewBox.height),
    },
  };
}

export function flaGraphicNodePathKey(path: readonly string[]): string {
  return JSON.stringify(path);
}

export function isFlaGraphicNodeEnterable(
  node: FlaGraphicStructureNode,
  structure?: Pick<FlaGraphicStructure, 'symbolDefinitions'> | null,
): node is Extract<FlaGraphicStructureNode, { type: 'group' | 'symbol' }> {
  if (node.type === 'group') return node.children.length > 0;
  if (node.type === 'symbol') return resolveFlaGraphicSymbolChildren(node, structure).length > 0;
  return false;
}

export function collectFlaGraphicStructureAssetIds(
  frame: FlaGraphicStructureFrame,
  structure?: Pick<FlaGraphicStructure, 'symbolDefinitions'> | null,
): string[] {
  const assetIds = new Set<string>();
  const visit = (nodes: readonly FlaGraphicStructureNode[]): void => {
    for (const node of nodes) {
      if (node.type === 'bitmap' && node.assetId) assetIds.add(node.assetId);
      if (node.type === 'opaque' && node.fallbackAssetId && node.fallbackViewBox && node.fallbackScope) {
        assetIds.add(node.fallbackAssetId);
      }
      if (node.type === 'group') visit(node.children);
      else if (node.type === 'symbol') visit(resolveFlaGraphicSymbolChildren(node, structure));
    }
  };
  for (const layer of frame.layers) visit(layer.nodes);
  return [...assetIds];
}

export function flaGraphicNodeCanSelect(
  node: FlaGraphicStructureNode,
): boolean {
  return node.type !== 'opaque' || Boolean(
    (node.fallbackAssetId && node.fallbackScope && node.fallbackViewBox) ||
    // Authored-native Shapes own editable vector regions instead of a fallback asset.
    (node.authored === 'native' && node.opaqueKind === 'shape' && node.fallbackViewBox),
  );
}

export function flaGraphicNodeCanTransform(
  node: FlaGraphicStructureNode,
): boolean {
  return isFlaGraphicNodeTransformable(node);
}

export function flaGraphicNodeHasReadyVisual(
  node: FlaGraphicStructureNode,
  images: ReadonlyMap<string, HTMLImageElement>,
  assets: ReadonlyMap<string, Pick<ImageAsset, 'width' | 'height'>>,
  structure?: Pick<FlaGraphicStructure, 'symbolDefinitions'> | null,
): boolean {
  if (node.type === 'bitmap') {
    return Boolean(node.assetId && images.has(node.assetId) && assets.has(node.assetId));
  }
  if (node.type === 'opaque') {
    // Authored-native Shapes render from editable vector regions, not from a
    // fallback SVG asset, so their content is ready without one.
    if (node.authored === 'native') return Boolean(node.fallbackViewBox);
    return Boolean(
      node.fallbackAssetId &&
        node.fallbackScope &&
        node.fallbackViewBox &&
        images.has(node.fallbackAssetId) &&
        assets.has(node.fallbackAssetId),
    );
  }
  const children = node.type === 'group'
    ? node.children
    : resolveFlaGraphicSymbolChildren(node, structure);
  return children.some((child) => flaGraphicNodeHasReadyVisual(child, images, assets, structure));
}

/** Resolves effective per-frame Shape overrides respecting instance vs definition edit mode. */
export function resolveEffectiveFlaShapeFrameOverrides(
  definition: FlaGraphicDefinition,
  layer: Layer,
  frameOrdinal: number,
  editMode: FlaGraphicEditMode,
): Readonly<Record<string, FlaGraphicShapeNodeOverride>> | undefined {
  const frameKey = String(frameOrdinal);
  const shared = definition.flaGraphicSharedShapeOverrides?.[frameKey];
  if (editMode === 'definition') return shared;
  const instance = resolveInstanceDrawings(layer.flaGraphicInstanceShapeOverrides)?.[frameKey];
  if (!shared) return instance;
  if (!instance) return shared;
  return { ...shared, ...instance };
}

export interface FlaGraphicNodeShapeEditInfo {
  readonly node: FlaGraphicStructureNode;
  readonly isExtractedSibling: boolean;
  readonly regions: readonly FlaEditableShapeRegion[];
  readonly activeRegion: FlaEditableShapeRegion | null;
  readonly hasUnrenderableResidue: boolean;
  readonly ambiguousRegionRefs: ReadonlySet<string>;
  readonly bitmapFillRegionRefs: ReadonlySet<string>;
}

/** Resolves decomposed/overridden regions for an editable subtree Shape or extracted sibling. */
export function resolveFlaGraphicNodeShapeInfo(input: {
  readonly target: FlaGraphicEditTarget;
  readonly editMode: FlaGraphicEditMode;
  readonly path: readonly string[];
  readonly regionRef: string | null;
  readonly svgText?: string;
}): FlaGraphicNodeShapeEditInfo | null {
  const { target, editMode, path, regionRef, svgText } = input;
  const node = getFlaGraphicNodeAtPath(
    target.frame,
    path,
    target.animation.structure,
    {
      shared: target.animation.flaGraphicSharedShapeOverrides,
      instance:
        editMode === 'definition'
          ? undefined
          : target.layer.flaGraphicInstanceShapeOverrides,
    },
  );
  if (!node || !isFlaGraphicEditableSubtreeShapeNode(node)) return null;

  const frameOverrides = resolveEffectiveFlaShapeFrameOverrides(
    target.animation,
    target.layer,
    target.frameOrdinal,
    editMode,
  );
  const extracted = findFlaExtractedShapeRegionByPath(frameOverrides, path);
  if (extracted) {
    return {
      node,
      isExtractedSibling: true,
      regions: [extracted.entry.region],
      activeRegion: extracted.entry.region,
      hasUnrenderableResidue: false,
      ambiguousRegionRefs: new Set(),
      bitmapFillRegionRefs: new Set(),
    };
  }

  const nodeOverride = frameOverrides?.[JSON.stringify(path)];
  if (nodeOverride) {
    const excluded = new Set(nodeOverride.excludedRegionRefs);
    const regions = nodeOverride.regions.filter((r) => !excluded.has(r.regionRef));
    const activeRegion =
      (regionRef
        ? regions.find((r) => r.regionRef === regionRef)
        : regions.length === 1
          ? regions[0]
          : undefined) ?? null;
    const hasUnrenderableResidue = Boolean(
      nodeOverride.hasUnrenderableResidue ||
        (nodeOverride.bitmapFillRegionRefs?.length ?? 0) > 0 ||
        nodeOverride.regions.some((r) => r.fill.kind === 'preserved'),
    );
    return {
      node,
      isExtractedSibling: false,
      regions,
      activeRegion,
      hasUnrenderableResidue,
      ambiguousRegionRefs: new Set(nodeOverride.ambiguousRegionRefs ?? []),
      bitmapFillRegionRefs: new Set(nodeOverride.bitmapFillRegionRefs ?? []),
    };
  }

  if (!svgText) {
    return {
      node,
      isExtractedSibling: false,
      regions: [],
      activeRegion: null,
      hasUnrenderableResidue: false,
      ambiguousRegionRefs: new Set(),
      bitmapFillRegionRefs: new Set(),
    };
  }

  const decomposed = decomposeSvgToEditableShapeRegions(svgText, {
    ...(node.sourceRef ? { sourceShapeRef: node.sourceRef } : {}),
    ...(node.fallbackViewBox ? { baseViewBox: node.fallbackViewBox } : {}),
  });
  const activeRegion =
    (regionRef
      ? decomposed.regions.find((r) => r.regionRef === regionRef)
      : decomposed.regions.length === 1
        ? decomposed.regions[0]
        : undefined) ?? null;
  return {
    node,
    isExtractedSibling: false,
    regions: decomposed.regions,
    activeRegion,
    hasUnrenderableResidue: decomposed.hasUnrenderableResidue,
    ambiguousRegionRefs: decomposed.ambiguousRegionRefs,
    bitmapFillRegionRefs: decomposed.bitmapFillRegionRefs,
  };
}
