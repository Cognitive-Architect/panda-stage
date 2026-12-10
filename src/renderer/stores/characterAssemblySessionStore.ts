import {
  CharacterServiceError,
  DEFAULT_BODY_PLACEMENT,
  cloneAdaptivePartsFaceBinding,
  cloneAdaptivePartsHeadMotionBinding,
  cloneCharacterPart,
  type AdaptivePartsCharacterDefinition,
  type CharacterExpressionDraft,
  type CharacterHead,
  type BodyPlacement,
  type CompositeCharacterDefinition,
  type CompositeCharacterUpdate,
  type CreateCompositeCharacterInput,
  type FacePlacement,
  type Project,
} from '../../domain';
import {
  CharacterStore,
  CharacterStoreStaleError,
  characterStore,
} from './characterStore';
import {
  EditorProjectStore,
  editorProjectStore,
  type EditorProjectSnapshot,
} from './EditorProjectStore';

type Listener = () => void;

export type CharacterAssemblyEditTarget = 'body' | 'head' | 'face';

export type CharacterAssemblyErrorCode =
  | 'project-not-open'
  | 'character-not-found'
  | 'not-composite'
  | 'not-adaptive-parts'
  | 'stale-session'
  | 'project-changed'
  | 'invalid-definition'
  | 'commit-failed';

export class CharacterAssemblyError extends Error {
  constructor(
    readonly code: CharacterAssemblyErrorCode,
    message: string,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'CharacterAssemblyError';
  }
}

export interface CharacterAssemblySnapshot {
  readonly status: 'active';
  readonly kind?: 'edit';
  readonly sessionId: number;
  /** Changes after a successful commit so old callbacks cannot reuse it. */
  readonly generation: number;
  readonly projectId: string;
  readonly projectRoot: string;
  readonly characterId: string;
  /** Session-only target for the Assembly Workbench's placement handles. */
  readonly editTarget: CharacterAssemblyEditTarget;
  readonly draft: CompositeCharacterDefinition;
}

/** The ephemeral form data used while creating a new composite Character. */
export interface CharacterCreationDraftUpdate {
  name?: string;
  expressions?: readonly CharacterExpressionDraft[];
  defaultExpressionIndex?: number | null;
  mouthOpenAssetId?: string | null;
  defaultScale?: number | null;
  defaultFlipX?: boolean | null;
  bodyAssetId?: string;
  bodyPlacement?: BodyPlacement;
  facePlacement?: FacePlacement;
  head?: CharacterHead | null;
}

export interface CharacterCreationSnapshot {
  readonly status: 'active';
  readonly kind: 'create';
  readonly sessionId: number;
  /** Changes after the capability is consumed or invalidated. */
  readonly generation: number;
  readonly projectId: string;
  readonly projectRoot: string;
  /** Session-only target for the Assembly Workbench's placement handles. */
  readonly editTarget: CharacterAssemblyEditTarget;
  readonly draft: CreateCompositeCharacterInput;
}

export interface AdaptivePartsAssemblySnapshot {
  readonly status: 'active';
  readonly kind: 'adaptive-parts';
  /** Non-persisted entry path; the existing adaptive draft is shared by both views. */
  readonly workspace?: 'professional';
  readonly sessionId: number;
  readonly generation: number;
  readonly projectId: string;
  readonly projectRoot: string;
  readonly characterId: string;
  /** Session-only Part selection; changing it never changes Project state. */
  readonly selectedPartId: string | null;
  readonly selectedPartIds: readonly string[];
  readonly draft: AdaptivePartsCharacterDefinition;
}

export interface CharacterAssemblyDraftResult {
  readonly ok: true;
  readonly snapshot: CharacterAssemblySnapshot;
}

export interface CharacterAssemblyDraftRejected {
  readonly ok: false;
  readonly error: CharacterAssemblyError;
}

export type CharacterAssemblyDraftUpdateResult =
  | CharacterAssemblyDraftResult
  | CharacterAssemblyDraftRejected;

export interface AdaptivePartsDraftResult {
  readonly ok: true;
  readonly snapshot: AdaptivePartsAssemblySnapshot;
}

export interface AdaptivePartsDraftRejected {
  readonly ok: false;
  readonly error: CharacterAssemblyError;
}

export type AdaptivePartsDraftUpdateResult =
  | AdaptivePartsDraftResult
  | AdaptivePartsDraftRejected;

export interface CharacterAssemblySessionHandle {
  readonly sessionId: number;
  readonly generation: number;
  getSnapshot(): CharacterAssemblySnapshot | null;
  /** Update only the ephemeral draft; this never touches Project or History. */
  setDraft(
    draft: CompositeCharacterDefinition,
  ): CharacterAssemblyDraftUpdateResult;
  /** Apply a narrow local change without turning it into a Project write. */
  updateDraft(
    update: CompositeCharacterUpdate,
  ): CharacterAssemblyDraftUpdateResult;
  /** Commit the complete local definition as one Character operation. */
  commit(
    draft?: CompositeCharacterDefinition,
  ): CharacterAssemblyCommitResult;
  cancel(): void;
  exit(): void;
}

/**
 * A one-shot, non-persisted capability for S07's new composite Character
 * creator. The baseline is captured before the draft is edited locally.
 */
export interface CharacterCreationSessionHandle {
  readonly sessionId: number;
  readonly generation: number;
  getSnapshot(): CharacterCreationSnapshot | null;
  /** Update only the ephemeral draft; this never touches Project or History. */
  setDraft(
    draft: CreateCompositeCharacterInput,
  ): CharacterCreationDraftResult;
  /** Apply a narrow local change without turning it into a Project write. */
  updateDraft(
    update: CharacterCreationDraftUpdate,
  ): CharacterCreationDraftResult;
  /** Create one Character + Voice Profile through the production write path. */
  commit(
    draft?: CreateCompositeCharacterInput,
  ): CharacterCreationCommitResult;
  cancel(): void;
  exit(): void;
}

export interface AdaptivePartsAssemblySessionHandle {
  readonly sessionId: number;
  readonly generation: number;
  getSnapshot(): AdaptivePartsAssemblySnapshot | null;
  setDraft(draft: AdaptivePartsCharacterDefinition): AdaptivePartsDraftUpdateResult;
  selectPart(partId: string | null): boolean;
  selectParts(partIds: readonly string[], primaryPartId?: string | null): boolean;
  commit(draft?: AdaptivePartsCharacterDefinition): AdaptivePartsAssemblyCommitResult;
  cancel(): void;
  exit(): void;
}

export interface CharacterAssemblyBeginSuccess {
  readonly ok: true;
  readonly session: CharacterAssemblySessionHandle;
  readonly snapshot: CharacterAssemblySnapshot;
}

export interface AdaptivePartsAssemblyBeginSuccess {
  readonly ok: true;
  readonly session: AdaptivePartsAssemblySessionHandle;
  readonly snapshot: AdaptivePartsAssemblySnapshot;
}

export interface CharacterAssemblyBeginFailure {
  readonly ok: false;
  readonly error: CharacterAssemblyError;
}

export type CharacterAssemblyBeginResult =
  | CharacterAssemblyBeginSuccess
  | CharacterAssemblyBeginFailure;

export type AdaptivePartsAssemblyBeginResult =
  | AdaptivePartsAssemblyBeginSuccess
  | CharacterAssemblyBeginFailure;

export interface CharacterCreationBeginSuccess {
  readonly ok: true;
  readonly session: CharacterCreationSessionHandle;
  readonly snapshot: CharacterCreationSnapshot;
}

export interface CharacterCreationBeginFailure {
  readonly ok: false;
  readonly error: CharacterAssemblyError;
}

export type CharacterCreationBeginResult =
  | CharacterCreationBeginSuccess
  | CharacterCreationBeginFailure;

export interface CharacterAssemblyCommitSuccess {
  readonly status: 'committed';
  readonly session: CharacterAssemblySessionHandle;
  readonly snapshot: CharacterAssemblySnapshot;
}

export interface CharacterAssemblyNoOp {
  readonly status: 'no-op';
  readonly snapshot: CharacterAssemblySnapshot;
}

export interface CharacterAssemblyCommitFailure {
  readonly status: 'rejected' | 'stale';
  readonly error: CharacterAssemblyError;
  readonly snapshot: CharacterAssemblySnapshot | null;
}

export type CharacterAssemblyCommitResult =
  | CharacterAssemblyCommitSuccess
  | CharacterAssemblyNoOp
  | CharacterAssemblyCommitFailure;

export interface AdaptivePartsAssemblyCommitSuccess {
  readonly status: 'committed';
  readonly session: AdaptivePartsAssemblySessionHandle;
  readonly snapshot: AdaptivePartsAssemblySnapshot;
}

export interface AdaptivePartsAssemblyNoOp {
  readonly status: 'no-op';
  readonly snapshot: AdaptivePartsAssemblySnapshot;
}

export interface AdaptivePartsAssemblyCommitFailure {
  readonly status: 'rejected' | 'stale';
  readonly error: CharacterAssemblyError;
  readonly snapshot: AdaptivePartsAssemblySnapshot | null;
}

export type AdaptivePartsAssemblyCommitResult =
  | AdaptivePartsAssemblyCommitSuccess
  | AdaptivePartsAssemblyNoOp
  | AdaptivePartsAssemblyCommitFailure;

export interface CharacterCreationDraftSuccess {
  readonly ok: true;
  readonly snapshot: CharacterCreationSnapshot;
}

export interface CharacterCreationDraftRejected {
  readonly ok: false;
  readonly error: CharacterAssemblyError;
}

export type CharacterCreationDraftResult =
  | CharacterCreationDraftSuccess
  | CharacterCreationDraftRejected;

export type CharacterCreationCommitFailure = {
  readonly status: 'rejected' | 'stale';
  readonly error: CharacterAssemblyError;
  readonly snapshot: CharacterCreationSnapshot | null;
};

export interface CharacterCreationCommitSuccess {
  readonly status: 'committed';
  readonly characterId: string;
  readonly voiceProfileId: string;
  /** The single EditorProjectStore snapshot produced by Create. */
  readonly snapshot: EditorProjectSnapshot;
}

export type CharacterCreationCommitResult =
  | CharacterCreationCommitSuccess
  | CharacterCreationCommitFailure;

export interface CharacterAssemblySessionDependencies {
  readonly editorStore: Pick<
    EditorProjectStore,
    'getSnapshot' | 'subscribe' | 'getProjectInstanceId'
  >;
  readonly characterStore: Pick<
    CharacterStore,
    | 'getCompositeDefinition'
    | 'applyCompositeDefinition'
    | 'createComposite'
    | 'getAdaptivePartsDefinition'
    | 'applyAdaptivePartsDefinitionAtSnapshot'
  >;
}

interface ActiveAssemblySession {
  readonly kind: 'edit';
  readonly sessionId: number;
  generation: number;
  baselineSnapshot: EditorProjectSnapshot;
  baselineDefinition: CompositeCharacterDefinition;
  readonly projectId: string;
  readonly projectRoot: string;
  /** Runtime Project lifetime identity captured when the session started. */
  readonly projectInstanceId: number | null;
  readonly characterId: string;
  draft: CompositeCharacterDefinition;
}

interface ActiveCreationSession {
  readonly kind: 'create';
  readonly sessionId: number;
  generation: number;
  baselineSnapshot: EditorProjectSnapshot;
  baselineDraft: CreateCompositeCharacterInput;
  readonly projectId: string;
  readonly projectRoot: string;
  draft: CreateCompositeCharacterInput;
}

interface ActiveAdaptivePartsSession {
  readonly kind: 'adaptive-parts';
  /** Non-persisted entry path; the existing adaptive draft is shared by both views. */
  readonly workspace?: 'professional';
  readonly sessionId: number;
  generation: number;
  baselineSnapshot: EditorProjectSnapshot;
  baselineDefinition: AdaptivePartsCharacterDefinition;
  readonly projectId: string;
  readonly projectRoot: string;
  readonly projectInstanceId: number | null;
  readonly characterId: string;
  draft: AdaptivePartsCharacterDefinition;
  selectedPartId: string | null;
  selectedPartIds: string[];
}

function reconcileAdaptivePartSelection(
  definition: AdaptivePartsCharacterDefinition,
  proposedIds: readonly string[],
  primaryPartId: string | null,
): Pick<ActiveAdaptivePartsSession, 'selectedPartId' | 'selectedPartIds'> {
  const visibleIds = new Set(definition.parts.filter((part) => part.visible !== false).map((part) => part.partId));
  const selectedPartIds = [...new Set(proposedIds)].filter((id) => visibleIds.has(id));
  return {
    selectedPartIds,
    selectedPartId: primaryPartId && selectedPartIds.includes(primaryPartId)
      ? primaryPartId
      : selectedPartIds.at(-1) ?? null,
  };
}

type ActiveSession = ActiveAssemblySession | ActiveCreationSession | ActiveAdaptivePartsSession;

interface CommitContext {
  readonly sessionId: number;
  readonly generation: number;
  editorChangeCount: number;
  contextChanged: boolean;
}

function cloneDefinition(
  definition: CompositeCharacterDefinition,
): CompositeCharacterDefinition {
  return {
    bodyAssetId: definition.bodyAssetId,
    bodyPlacement: { ...definition.bodyPlacement },
    facePlacement: { ...definition.facePlacement },
    ...(definition.head ? { head: cloneHead(definition.head) } : {}),
    expressionAssets: definition.expressionAssets.map((expression) => ({
      expressionId: expression.expressionId,
      assetId: expression.assetId,
      ...(expression.visualSource ? { visualSource: { ...expression.visualSource } } : {}),
    })),
    mouthOpenAssetId: definition.mouthOpenAssetId,
    ...(definition.mouthOpenVisualSource ? { mouthOpenVisualSource: { ...definition.mouthOpenVisualSource } } : {}),
  };
}

function cloneCreationDraft(
  draft: CreateCompositeCharacterInput,
): CreateCompositeCharacterInput {
  return {
    name: draft.name,
    expressions: draft.expressions.map((expression) => ({ ...expression })),
    bodyAssetId: draft.bodyAssetId,
    ...(draft.bodyPlacement
      ? { bodyPlacement: { ...draft.bodyPlacement } }
      : {}),
    facePlacement: { ...draft.facePlacement },
    ...(draft.head ? { head: cloneHead(draft.head) } : {}),
    ...(draft.defaultExpressionIndex === undefined
      ? {}
      : { defaultExpressionIndex: draft.defaultExpressionIndex }),
    ...(draft.mouthOpenAssetId === undefined
      ? {}
      : { mouthOpenAssetId: draft.mouthOpenAssetId }),
    ...(draft.defaultScale === undefined
      ? {}
      : { defaultScale: draft.defaultScale }),
    ...(draft.defaultFlipX === undefined
      ? {}
      : { defaultFlipX: draft.defaultFlipX }),
  };
}

function cloneAdaptivePartsDefinition(
  definition: AdaptivePartsCharacterDefinition,
): AdaptivePartsCharacterDefinition {
  return {
    sourceRootTransform: { ...definition.sourceRootTransform },
    parts: definition.parts.map(cloneCharacterPart),
    ...(definition.faceBinding
      ? { faceBinding: cloneAdaptivePartsFaceBinding(definition.faceBinding) }
      : {}),
    ...(definition.headMotionBinding
      ? { headMotionBinding: cloneAdaptivePartsHeadMotionBinding(definition.headMotionBinding) }
      : {}),
  };
}

function adaptivePartsDefinitionsEqual(
  left: AdaptivePartsCharacterDefinition,
  right: AdaptivePartsCharacterDefinition,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function cloneHead(head: CharacterHead): CharacterHead {
  return {
    assetId: head.assetId,
    placement: { ...head.placement },
    pivot: { ...head.pivot },
  };
}

function sameHead(
  left: CharacterHead | null | undefined,
  right: CharacterHead | null | undefined,
): boolean {
  if (left === null || left === undefined || right === null || right === undefined) {
    return (left === null || left === undefined) &&
      (right === null || right === undefined);
  }
  return (
    left.assetId === right.assetId &&
    left.placement.offsetX === right.placement.offsetX &&
    left.placement.offsetY === right.placement.offsetY &&
    left.placement.scale === right.placement.scale &&
    left.placement.rotationDeg === right.placement.rotationDeg &&
    left.placement.flipX === right.placement.flipX &&
    left.pivot.x === right.pivot.x &&
    left.pivot.y === right.pivot.y
  );
}

function creationDraftsEqual(
  left: CreateCompositeCharacterInput,
  right: CreateCompositeCharacterInput,
): boolean {
  return (
    left.name === right.name &&
    left.bodyAssetId === right.bodyAssetId &&
    (left.bodyPlacement?.offsetX ?? DEFAULT_BODY_PLACEMENT.offsetX) ===
      (right.bodyPlacement?.offsetX ?? DEFAULT_BODY_PLACEMENT.offsetX) &&
    (left.bodyPlacement?.offsetY ?? DEFAULT_BODY_PLACEMENT.offsetY) ===
      (right.bodyPlacement?.offsetY ?? DEFAULT_BODY_PLACEMENT.offsetY) &&
    (left.bodyPlacement?.scale ?? DEFAULT_BODY_PLACEMENT.scale) ===
      (right.bodyPlacement?.scale ?? DEFAULT_BODY_PLACEMENT.scale) &&
    left.facePlacement.offsetX === right.facePlacement.offsetX &&
    left.facePlacement.offsetY === right.facePlacement.offsetY &&
    left.facePlacement.scale === right.facePlacement.scale &&
    left.facePlacement.rotationDeg === right.facePlacement.rotationDeg &&
    left.facePlacement.flipX === right.facePlacement.flipX &&
    (left.defaultExpressionIndex ?? 0) ===
      (right.defaultExpressionIndex ?? 0) &&
    (left.mouthOpenAssetId ?? null) === (right.mouthOpenAssetId ?? null) &&
    (left.defaultScale ?? 1) === (right.defaultScale ?? 1) &&
    (left.defaultFlipX ?? false) === (right.defaultFlipX ?? false) &&
    sameHead(left.head, right.head) &&
    left.expressions.length === right.expressions.length &&
    left.expressions.every(
      (expression, index) =>
        expression.name === right.expressions[index]?.name &&
        expression.assetId === right.expressions[index]?.assetId,
    )
  );
}

function definitionsEqual(
  left: CompositeCharacterDefinition,
  right: CompositeCharacterDefinition,
): boolean {
  if (
    left.bodyAssetId !== right.bodyAssetId ||
    left.bodyPlacement.offsetX !== right.bodyPlacement.offsetX ||
    left.bodyPlacement.offsetY !== right.bodyPlacement.offsetY ||
    left.bodyPlacement.scale !== right.bodyPlacement.scale ||
    left.facePlacement.offsetX !== right.facePlacement.offsetX ||
    left.facePlacement.offsetY !== right.facePlacement.offsetY ||
    left.facePlacement.scale !== right.facePlacement.scale ||
    left.facePlacement.rotationDeg !== right.facePlacement.rotationDeg ||
    left.facePlacement.flipX !== right.facePlacement.flipX ||
    !sameHead(left.head, right.head) ||
    left.mouthOpenAssetId !== right.mouthOpenAssetId ||
    JSON.stringify(left.mouthOpenVisualSource) !== JSON.stringify(right.mouthOpenVisualSource) ||
    left.expressionAssets.length !== right.expressionAssets.length
  ) {
    return false;
  }

  const sortExpressionAssets = (
    expressionAssets: readonly CompositeCharacterDefinition['expressionAssets'][number][],
  ) =>
    expressionAssets
      .map((expression) => ({ ...expression }))
      .sort(
        (leftExpression, rightExpression) =>
          leftExpression.expressionId.localeCompare(
            rightExpression.expressionId,
          ) || (leftExpression.assetId ?? '').localeCompare(rightExpression.assetId ?? ''),
      );

  return (
    JSON.stringify(sortExpressionAssets(left.expressionAssets)) ===
    JSON.stringify(sortExpressionAssets(right.expressionAssets))
  );
}

function mergeDefinition(
  current: CompositeCharacterDefinition,
  update: CompositeCharacterUpdate,
): CompositeCharacterDefinition {
  const next: CompositeCharacterDefinition = {
    bodyAssetId: update.bodyAssetId ?? current.bodyAssetId,
    bodyPlacement: update.bodyPlacement
      ? { ...update.bodyPlacement }
      : { ...current.bodyPlacement },
    facePlacement: update.facePlacement
      ? { ...update.facePlacement }
      : { ...current.facePlacement },
    expressionAssets: update.expressionAssets
      ? update.expressionAssets.map((expression) => ({ ...expression }))
      : current.expressionAssets.map((expression) => ({ ...expression })),
    mouthOpenAssetId:
      update.mouthOpenVisualSource ? null : update.mouthOpenAssetId === undefined
        ? current.mouthOpenAssetId
        : update.mouthOpenAssetId,
    mouthOpenVisualSource: update.mouthOpenVisualSource !== undefined
      ? update.mouthOpenVisualSource ?? undefined
      : update.mouthOpenAssetId !== undefined ? undefined : current.mouthOpenVisualSource,
    ...(update.head === undefined
      ? current.head
        ? { head: cloneHead(current.head) }
        : {}
      : update.head
        ? { head: cloneHead(update.head) }
        : {}),
  };
  return next;
}

function mergeCreationDraft(
  current: CreateCompositeCharacterInput,
  update: CharacterCreationDraftUpdate,
): CreateCompositeCharacterInput {
  const next = cloneCreationDraft(current);
  if (update.name !== undefined) next.name = update.name;
  if (update.expressions !== undefined) {
    next.expressions = update.expressions.map((expression) => ({ ...expression }));
  }
  if (update.bodyAssetId !== undefined) next.bodyAssetId = update.bodyAssetId;
  if (update.bodyPlacement !== undefined) {
    next.bodyPlacement = { ...update.bodyPlacement };
  }
  if (update.facePlacement !== undefined) {
    next.facePlacement = { ...update.facePlacement };
  }
  if (update.head !== undefined) {
    if (update.head === null) delete next.head;
    else next.head = cloneHead(update.head);
  }
  if (update.defaultExpressionIndex !== undefined) {
    if (update.defaultExpressionIndex === null) {
      delete next.defaultExpressionIndex;
    } else {
      next.defaultExpressionIndex = update.defaultExpressionIndex;
    }
  }
  if (update.mouthOpenAssetId !== undefined) {
    if (update.mouthOpenAssetId === null) {
      delete next.mouthOpenAssetId;
    } else {
      next.mouthOpenAssetId = update.mouthOpenAssetId;
    }
  }
  if (update.defaultScale !== undefined) {
    if (update.defaultScale === null) {
      delete next.defaultScale;
    } else {
      next.defaultScale = update.defaultScale;
    }
  }
  if (update.defaultFlipX !== undefined) {
    if (update.defaultFlipX === null) {
      delete next.defaultFlipX;
    } else {
      next.defaultFlipX = update.defaultFlipX;
    }
  }
  return next;
}

/**
 * Ephemeral, non-persisted authoring capability for BFM-S02.
 *
 * The session owns only a local CompositeCharacterDefinition draft. The
 * CharacterStore remains the sole production write adapter, and every commit
 * supplies the exact baseline EditorProjectSnapshot so a stale callback is
 * rejected before EditorProjectStore.updateProject() can run.
 */
export class CharacterAssemblySessionStore {
  private readonly unsubscribeEditor: () => void;
  private readonly listeners = new Set<Listener>();
  private active: ActiveSession | null = null;
  private snapshot:
    | CharacterAssemblySnapshot
    | AdaptivePartsAssemblySnapshot
    | CharacterCreationSnapshot
    | null = null;
  private editTarget: CharacterAssemblyEditTarget = 'face';
  private commitContext: CommitContext | null = null;
  private nextSessionId = 0;
  /**
   * The Character the UI is still deliberately editing in assembly. The UI
   * declares it; the store never infers continuity from a path or an ID.
   */
  private continuityOwner: string | null = null;

  constructor(
    private readonly dependencies: CharacterAssemblySessionDependencies,
  ) {
    this.unsubscribeEditor = dependencies.editorStore.subscribe(
      this.handleEditorChange,
    );
  }

  readonly getSnapshot = (): CharacterAssemblySnapshot | AdaptivePartsAssemblySnapshot | CharacterCreationSnapshot | null =>
    this.snapshot;

  readonly subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Update only the active Assembly UI selection, without touching Project or History. */
  setEditTarget(
    target: CharacterAssemblyEditTarget,
    sessionId: number,
    generation: number,
  ): boolean {
    const active = this.activeForToken(sessionId, generation);
    if (
      !active ||
      active.kind === 'adaptive-parts' ||
      (target === 'head' && !active.draft.head)
    ) return false;
    if (this.editTarget === target) return true;
    this.editTarget = target;
    this.emit();
    return true;
  }

  /**
   * Declare which Character the UI is still deliberately editing in assembly.
   * Continuity after an external Project replacement is only allowed for this
   * Character, and an explicit exit clears it before the next invalidation.
   */
  setAssemblyContinuityOwner(characterId: string | null): void {
    this.continuityOwner = characterId;
  }

  begin(characterId: string): CharacterAssemblyBeginResult {
    const hadActiveSession = this.active !== null;
    this.continuityOwner = null;
    this.clearActive();
    if (hadActiveSession) this.emit();

    const snapshot = this.dependencies.editorStore.getSnapshot();
    if (!snapshot) {
      return {
        ok: false,
        error: new CharacterAssemblyError(
          'project-not-open',
          'Open a Project before starting Character assembly.',
        ),
      };
    }

    let definition: CompositeCharacterDefinition;
    try {
      definition = this.dependencies.characterStore.getCompositeDefinition(
        characterId,
      );
    } catch (error) {
      return { ok: false, error: this.mapBeginError(error) };
    }

    const session: ActiveSession = {
      kind: 'edit',
      sessionId: ++this.nextSessionId,
      generation: 0,
      baselineSnapshot: snapshot,
      baselineDefinition: cloneDefinition(definition),
      projectId: snapshot.project.id,
      projectRoot: snapshot.projectRoot,
      projectInstanceId: this.dependencies.editorStore.getProjectInstanceId(),
      characterId,
      draft: cloneDefinition(definition),
    };
    this.active = session;
    this.editTarget = session.draft.head ? 'head' : 'face';
    this.emit();
    return {
      ok: true,
      session: this.createAssemblyHandle(session.sessionId, session.generation),
      snapshot: this.snapshot as CharacterAssemblySnapshot,
    };
  }

  beginAdaptiveParts(characterId: string): AdaptivePartsAssemblyBeginResult {
    return this.beginAdaptivePartsSession(characterId);
  }

  beginProfessionalAdaptiveParts(characterId: string): AdaptivePartsAssemblyBeginResult {
    if (this.active) {
      return {
        ok: false,
        error: new CharacterAssemblyError('stale-session', '请先结束当前角色工作台的编辑。'),
      };
    }
    return this.beginAdaptivePartsSession(characterId, 'professional');
  }

  private beginAdaptivePartsSession(
    characterId: string,
    workspace?: 'professional',
  ): AdaptivePartsAssemblyBeginResult {
    const hadActiveSession = this.active !== null;
    this.continuityOwner = null;
    this.clearActive();
    if (hadActiveSession) this.emit();

    const snapshot = this.dependencies.editorStore.getSnapshot();
    if (!snapshot) {
      return {
        ok: false,
        error: new CharacterAssemblyError(
          'project-not-open',
          'Open a Project before starting Adaptive Parts assembly.',
        ),
      };
    }

    let definition: AdaptivePartsCharacterDefinition;
    try {
      definition = this.dependencies.characterStore.getAdaptivePartsDefinition(characterId);
    } catch (error) {
      return { ok: false, error: this.mapBeginError(error) };
    }

    const session: ActiveAdaptivePartsSession = {
      kind: 'adaptive-parts',
      ...(workspace ? { workspace } : {}),
      sessionId: ++this.nextSessionId,
      generation: 0,
      baselineSnapshot: snapshot,
      baselineDefinition: cloneAdaptivePartsDefinition(definition),
      projectId: snapshot.project.id,
      projectRoot: snapshot.projectRoot,
      projectInstanceId: this.dependencies.editorStore.getProjectInstanceId(),
      characterId,
      draft: cloneAdaptivePartsDefinition(definition),
      selectedPartId: null,
      selectedPartIds: [],
    };
    this.active = session;
    this.emit();
    return {
      ok: true,
      session: this.createAdaptivePartsHandle(session.sessionId, session.generation),
      snapshot: this.snapshot as AdaptivePartsAssemblySnapshot,
    };
  }

  /**
   * Capture the Project lifetime before a new composite draft is edited.
   * Nothing in the draft is validated or persisted at this point; validation
   * and the single Project write happen only in the returned capability's
   * commit().
   */
  beginCreate(
    draft: CreateCompositeCharacterInput,
  ): CharacterCreationBeginResult {
    const hadActiveSession = this.active !== null;
    this.clearActive();
    if (hadActiveSession) this.emit();

    const snapshot = this.dependencies.editorStore.getSnapshot();
    if (!snapshot) {
      return {
        ok: false,
        error: new CharacterAssemblyError(
          'project-not-open',
          'Open a Project before starting Character creation.',
        ),
      };
    }

    const session: ActiveCreationSession = {
      kind: 'create',
      sessionId: ++this.nextSessionId,
      generation: 0,
      baselineSnapshot: snapshot,
      baselineDraft: cloneCreationDraft(draft),
      projectId: snapshot.project.id,
      projectRoot: snapshot.projectRoot,
      draft: cloneCreationDraft(draft),
    };
    this.active = session;
    this.editTarget = session.draft.head ? 'head' : 'face';
    this.emit();
    return {
      ok: true,
      session: this.createCreationHandle(session.sessionId, session.generation),
      snapshot: this.snapshot as CharacterCreationSnapshot,
    };
  }

  getActiveSessionHandle():
    | CharacterAssemblySessionHandle
    | AdaptivePartsAssemblySessionHandle
    | CharacterCreationSessionHandle
    | null {
    if (!this.active) return null;
    if (this.active.kind === 'create') {
      return this.createCreationHandle(
        this.active.sessionId,
        this.active.generation,
      );
    }
    if (this.active.kind === 'adaptive-parts') {
      return this.createAdaptivePartsHandle(
        this.active.sessionId,
        this.active.generation,
      );
    }
    return this.createAssemblyHandle(
      this.active.sessionId,
      this.active.generation,
    );
  }

  getActiveCreationSessionHandle(): CharacterCreationSessionHandle | null {
    if (!this.active || this.active.kind !== 'create') return null;
    return this.createCreationHandle(
      this.active.sessionId,
      this.active.generation,
    );
  }

  getActiveAssemblySessionHandle(): CharacterAssemblySessionHandle | null {
    if (!this.active || this.active.kind !== 'edit') return null;
    return this.createAssemblyHandle(
      this.active.sessionId,
      this.active.generation,
    );
  }

  getActiveAdaptivePartsAssemblySessionHandle(): AdaptivePartsAssemblySessionHandle | null {
    if (!this.active || this.active.kind !== 'adaptive-parts') return null;
    return this.createAdaptivePartsHandle(
      this.active.sessionId,
      this.active.generation,
    );
  }

  dispose(): void {
    this.unsubscribeEditor();
    this.continuityOwner = null;
    this.clearActive();
    this.snapshot = null;
    this.listeners.clear();
  }

  private readonly handleEditorChange = (): void => {
    if (!this.active) return;
    if (this.commitContextMatchesActive()) {
      this.commitContext!.editorChangeCount += 1;
      return;
    }
    const previous = this.active;
    // The old session and its handles always die here; continuity may only
    // build a brand-new session from the latest formal Character definition.
    this.clearActive();
    if (this.canResumeAssembly(previous)) {
      this.resumeAssembly(previous);
    } else {
      this.continuityOwner = null;
    }
    this.emit();
  };

  /**
   * Workspace continuity is allowed only when the replacement is still the
   * same open Project lifetime, the same intended composite Character, the UI
   * still declares that intent, and no unapplied draft would be discarded.
   */
  private canResumeAssembly(
    previous: ActiveSession,
  ): previous is ActiveAssemblySession | ActiveAdaptivePartsSession {
    if (previous.kind === 'create') return false;
    const professional = previous.kind === 'adaptive-parts' && previous.workspace === 'professional';
    if (!professional && this.continuityOwner !== previous.characterId) return false;
    // Never trade a genuinely pending draft for workspace continuity.
    if (
      previous.kind === 'edit'
        ? !definitionsEqual(previous.draft, previous.baselineDefinition)
        : !adaptivePartsDefinitionsEqual(previous.draft, previous.baselineDefinition)
    ) {
      return false;
    }
    const current = this.dependencies.editorStore.getSnapshot();
    if (!current) return false;
    if (current.projectRoot !== previous.projectRoot) return false;
    if (current.project.id !== previous.projectId) return false;
    if (
      this.dependencies.editorStore.getProjectInstanceId() !==
      previous.projectInstanceId
    ) {
      return false;
    }
    const character = current.project.characters.find(
      (candidate) => candidate.id === previous.characterId,
    );
    return Boolean(
      character &&
      (previous.kind === 'edit'
        ? character.mode === 'composite'
        : character.mode === 'adaptive-parts'),
    );
  }

  /** Read-only rebuild: no Project write, no dirty change, no History entry. */
  private resumeAssembly(
    previous: ActiveAssemblySession | ActiveAdaptivePartsSession,
  ): void {
    const current = this.dependencies.editorStore.getSnapshot();
    if (!current) return;
    if (previous.kind === 'adaptive-parts') {
      let definition: AdaptivePartsCharacterDefinition;
      try {
        definition = this.dependencies.characterStore.getAdaptivePartsDefinition(
          previous.characterId,
        );
      } catch {
        return;
      }
      this.active = {
        kind: 'adaptive-parts',
        ...(previous.workspace ? { workspace: previous.workspace } : {}),
        sessionId: ++this.nextSessionId,
        generation: 0,
        baselineSnapshot: current,
        baselineDefinition: cloneAdaptivePartsDefinition(definition),
        projectId: current.project.id,
        projectRoot: current.projectRoot,
        projectInstanceId: this.dependencies.editorStore.getProjectInstanceId(),
        characterId: previous.characterId,
        draft: cloneAdaptivePartsDefinition(definition),
        ...reconcileAdaptivePartSelection(definition, previous.selectedPartIds, previous.selectedPartId),
      };
      return;
    }
    let definition: CompositeCharacterDefinition;
    try {
      definition = this.dependencies.characterStore.getCompositeDefinition(
        previous.characterId,
      );
    } catch {
      return;
    }
    this.active = {
      kind: 'edit',
      sessionId: ++this.nextSessionId,
      generation: 0,
      baselineSnapshot: current,
      baselineDefinition: cloneDefinition(definition),
      projectId: current.project.id,
      projectRoot: current.projectRoot,
      projectInstanceId: this.dependencies.editorStore.getProjectInstanceId(),
      characterId: previous.characterId,
      draft: cloneDefinition(definition),
    };
    this.editTarget = definition.head ? 'head' : 'face';
  }

  private createAssemblyHandle(
    sessionId: number,
    generation: number,
  ): CharacterAssemblySessionHandle {
    return {
      sessionId,
      generation,
      getSnapshot: () => this.snapshotForToken(sessionId, generation),
      setDraft: (draft) =>
        this.setDraft(sessionId, generation, draft),
      updateDraft: (update) =>
        this.updateDraft(sessionId, generation, update),
      commit: (draft) =>
        this.commit(sessionId, generation, draft),
      cancel: () => this.exit(sessionId, generation),
      exit: () => this.exit(sessionId, generation),
    };
  }

  private createAdaptivePartsHandle(
    sessionId: number,
    generation: number,
  ): AdaptivePartsAssemblySessionHandle {
    return {
      sessionId,
      generation,
      getSnapshot: () => this.adaptivePartsSnapshotForToken(sessionId, generation),
      setDraft: (draft) => this.setAdaptivePartsDraft(sessionId, generation, draft),
      selectPart: (partId) => this.selectAdaptivePart(sessionId, generation, partId),
      selectParts: (partIds, primaryPartId = null) =>
        this.selectAdaptiveParts(sessionId, generation, partIds, primaryPartId),
      commit: (draft) => this.commitAdaptiveParts(sessionId, generation, draft),
      cancel: () => this.exit(sessionId, generation),
      exit: () => this.exit(sessionId, generation),
    };
  }

  private createCreationHandle(
    sessionId: number,
    generation: number,
  ): CharacterCreationSessionHandle {
    return {
      sessionId,
      generation,
      getSnapshot: () => this.creationSnapshotForToken(sessionId, generation),
      setDraft: (draft) =>
        this.setCreationDraft(sessionId, generation, draft),
      updateDraft: (update) =>
        this.updateCreationDraft(sessionId, generation, update),
      commit: (draft) =>
        this.commitCreation(sessionId, generation, draft),
      cancel: () => this.exit(sessionId, generation),
      exit: () => this.exit(sessionId, generation),
    };
  }

  private setDraft(
    sessionId: number,
    generation: number,
    draft: CompositeCharacterDefinition,
  ): CharacterAssemblyDraftUpdateResult {
    const active = this.activeAssemblyForToken(sessionId, generation);
    if (!active) return this.staleDraftResult();
    if (!this.baselineIsCurrent(active)) {
      this.invalidate();
      return this.staleDraftResult();
    }
    if (definitionsEqual(active.draft, draft)) {
      return {
        ok: true,
        snapshot: this.snapshot as CharacterAssemblySnapshot,
      };
    }
    this.reconcileEditTargetForHeadChange(active.draft.head, draft.head);
    active.draft = cloneDefinition(draft);
    this.emit();
    return {
      ok: true,
      snapshot: this.snapshot as CharacterAssemblySnapshot,
    };
  }

  private updateDraft(
    sessionId: number,
    generation: number,
    update: CompositeCharacterUpdate,
  ): CharacterAssemblyDraftUpdateResult {
    const active = this.activeAssemblyForToken(sessionId, generation);
    if (!active) return this.staleDraftResult();
    return this.setDraft(
      sessionId,
      generation,
      mergeDefinition(active.draft, update),
    );
  }

  private setAdaptivePartsDraft(
    sessionId: number,
    generation: number,
    draft: AdaptivePartsCharacterDefinition,
  ): AdaptivePartsDraftUpdateResult {
    const active = this.activeAdaptivePartsForToken(sessionId, generation);
    if (!active) return this.staleAdaptivePartsDraftResult();
    if (!this.baselineIsCurrent(active)) {
      this.invalidate();
      return this.staleAdaptivePartsDraftResult();
    }
    if (adaptivePartsDefinitionsEqual(active.draft, draft)) {
      return { ok: true, snapshot: this.snapshot as AdaptivePartsAssemblySnapshot };
    }
    active.draft = cloneAdaptivePartsDefinition(draft);
    Object.assign(active, reconcileAdaptivePartSelection(
      active.draft, active.selectedPartIds, active.selectedPartId,
    ));
    this.emit();
    return { ok: true, snapshot: this.snapshot as AdaptivePartsAssemblySnapshot };
  }

  private selectAdaptivePart(
    sessionId: number,
    generation: number,
    partId: string | null,
  ): boolean {
    const active = this.activeAdaptivePartsForToken(sessionId, generation);
    if (!active) return false;
    const part = active.draft.parts.find((candidate) => candidate.partId === partId);
    if (partId !== null && !part) return false;
    // A hidden Part can still be inspected explicitly from its list row.
    return this.updateAdaptivePartSelection(active, {
      selectedPartId: partId,
      selectedPartIds: partId !== null && part?.visible !== false ? [partId] : [],
    });
  }

  private selectAdaptiveParts(
    sessionId: number,
    generation: number,
    partIds: readonly string[],
    primaryPartId: string | null,
  ): boolean {
    const active = this.activeAdaptivePartsForToken(sessionId, generation);
    if (!active) return false;
    return this.updateAdaptivePartSelection(active, reconcileAdaptivePartSelection(
      active.draft, partIds, primaryPartId,
    ));
  }

  private updateAdaptivePartSelection(
    active: ActiveAdaptivePartsSession,
    next: Pick<ActiveAdaptivePartsSession, 'selectedPartId' | 'selectedPartIds'>,
  ): boolean {
    if (active.selectedPartId === next.selectedPartId &&
        active.selectedPartIds.length === next.selectedPartIds.length &&
        active.selectedPartIds.every((id, index) => id === next.selectedPartIds[index])) return true;
    Object.assign(active, next);
    this.emit();
    return true;
  }

  private commitAdaptiveParts(
    sessionId: number,
    generation: number,
    finalDraft?: AdaptivePartsCharacterDefinition,
  ): AdaptivePartsAssemblyCommitResult {
    const active = this.activeAdaptivePartsForToken(sessionId, generation);
    if (!active) return this.staleAdaptivePartsCommitResult();
    if (finalDraft !== undefined) {
      const draftResult = this.setAdaptivePartsDraft(sessionId, generation, finalDraft);
      if (!draftResult.ok) return this.staleAdaptivePartsCommitResult();
    }
    if (!this.baselineIsCurrent(active)) {
      this.invalidate();
      return this.staleAdaptivePartsCommitResult();
    }
    if (adaptivePartsDefinitionsEqual(active.draft, active.baselineDefinition)) {
      return { status: 'no-op', snapshot: this.snapshot as AdaptivePartsAssemblySnapshot };
    }

    const baseline = active.baselineSnapshot;
    const projectInstanceId = active.projectInstanceId;
    if (projectInstanceId === null) {
      this.invalidate();
      return this.staleAdaptivePartsCommitResult();
    }
    this.commitContext = {
      sessionId: active.sessionId,
      generation: active.generation,
      editorChangeCount: 0,
      contextChanged: false,
    };
    let resultProject: Project;
    try {
      resultProject = this.dependencies.characterStore.applyAdaptivePartsDefinitionAtSnapshot(
        active.characterId,
        cloneAdaptivePartsDefinition(active.draft),
        baseline,
        projectInstanceId,
      );
    } catch (error) {
      this.commitContext = null;
      if (error instanceof CharacterStoreStaleError) {
        this.invalidate();
        return this.staleAdaptivePartsCommitResult();
      }
      if (error instanceof CharacterServiceError) {
        return {
          status: 'rejected',
          error: this.definitionError(error),
          snapshot: this.snapshot as AdaptivePartsAssemblySnapshot,
        };
      }
      this.invalidate();
      return {
        status: 'stale',
        error: new CharacterAssemblyError(
          'commit-failed',
          'Adaptive Parts assembly could not be committed safely.',
          error,
        ),
        snapshot: null,
      };
    }

    const current = this.dependencies.editorStore.getSnapshot();
    const commitState = this.commitContext;
    this.commitContext = null;
    if (
      !current || !commitState ||
      commitState.sessionId !== active.sessionId ||
      commitState.generation !== active.generation ||
      commitState.editorChangeCount !== 1 || commitState.contextChanged ||
      current.projectRoot !== baseline.projectRoot ||
      current.project.id !== baseline.project.id ||
      current.revision !== baseline.revision + 1 ||
      JSON.stringify(current.project) !== JSON.stringify(resultProject)
    ) {
      this.invalidate();
      return this.staleAdaptivePartsCommitResult();
    }

    active.baselineSnapshot = current;
    active.baselineDefinition = cloneAdaptivePartsDefinition(active.draft);
    active.generation += 1;
    this.emit();
    return {
      status: 'committed',
      session: this.createAdaptivePartsHandle(active.sessionId, active.generation),
      snapshot: this.snapshot as AdaptivePartsAssemblySnapshot,
    };
  }

  private commit(
    sessionId: number,
    generation: number,
    finalDraft?: CompositeCharacterDefinition,
  ): CharacterAssemblyCommitResult {
    const active = this.activeAssemblyForToken(sessionId, generation);
    if (!active) return this.staleCommitResult();

    if (finalDraft !== undefined) {
      const draftResult = this.setDraft(sessionId, generation, finalDraft);
      if (!draftResult.ok) return this.staleCommitResult();
    }

    if (!this.baselineIsCurrent(active)) {
      this.invalidate();
      return this.staleCommitResult();
    }
    if (definitionsEqual(active.draft, active.baselineDefinition)) {
      return {
        status: 'no-op',
        snapshot: this.snapshot as CharacterAssemblySnapshot,
      };
    }

    const baseline = active.baselineSnapshot;
    this.commitContext = {
      sessionId: active.sessionId,
      generation: active.generation,
      editorChangeCount: 0,
      contextChanged: false,
    };

    let resultProject;
    try {
      resultProject = this.dependencies.characterStore.applyCompositeDefinition(
        active.characterId,
        cloneDefinition(active.draft),
        baseline,
      );
    } catch (error) {
      this.commitContext = null;
      if (error instanceof CharacterStoreStaleError) {
        this.invalidate();
        return this.staleCommitResult();
      }
      if (error instanceof CharacterServiceError) {
        return {
          status: 'rejected',
          error: this.definitionError(error),
          snapshot: this.snapshot as CharacterAssemblySnapshot,
        };
      }
      this.invalidate();
      return {
        status: 'stale',
        error: new CharacterAssemblyError(
          'commit-failed',
          'Character assembly could not be committed safely.',
          error,
        ),
        snapshot: null,
      };
    }

    const current = this.dependencies.editorStore.getSnapshot();
    const commitState = this.commitContext;
    this.commitContext = null;
    if (
      !current ||
      !commitState ||
      commitState.sessionId !== active.sessionId ||
      commitState.generation !== active.generation ||
      commitState.editorChangeCount !== 1 ||
      commitState.contextChanged ||
      current.projectRoot !== baseline.projectRoot ||
      current.project.id !== baseline.project.id ||
      current.revision !== baseline.revision + 1 ||
      JSON.stringify(current?.project) !== JSON.stringify(resultProject)
    ) {
      this.invalidate();
      return this.staleCommitResult();
    }

    active.baselineSnapshot = current;
    active.baselineDefinition = cloneDefinition(active.draft);
    this.editTarget = active.draft.head ? 'head' : 'face';
    active.generation += 1;
    this.emit();
    return {
      status: 'committed',
      session: this.createAssemblyHandle(active.sessionId, active.generation),
      snapshot: this.snapshot as CharacterAssemblySnapshot,
    };
  }

  private setCreationDraft(
    sessionId: number,
    generation: number,
    draft: CreateCompositeCharacterInput,
  ): CharacterCreationDraftResult {
    const active = this.activeCreationForToken(sessionId, generation);
    if (!active) return this.staleCreationDraftResult();
    if (!this.baselineIsCurrent(active)) {
      this.invalidate();
      return this.staleCreationDraftResult();
    }
    if (creationDraftsEqual(active.draft, draft)) {
      return {
        ok: true,
        snapshot: this.snapshot as CharacterCreationSnapshot,
      };
    }
    this.reconcileEditTargetForHeadChange(active.draft.head, draft.head);
    active.draft = cloneCreationDraft(draft);
    this.emit();
    return {
      ok: true,
      snapshot: this.snapshot as CharacterCreationSnapshot,
    };
  }

  private updateCreationDraft(
    sessionId: number,
    generation: number,
    update: CharacterCreationDraftUpdate,
  ): CharacterCreationDraftResult {
    const active = this.activeCreationForToken(sessionId, generation);
    if (!active) return this.staleCreationDraftResult();
    return this.setCreationDraft(
      sessionId,
      generation,
      mergeCreationDraft(active.draft, update),
    );
  }

  private commitCreation(
    sessionId: number,
    generation: number,
    finalDraft?: CreateCompositeCharacterInput,
  ): CharacterCreationCommitResult {
    const active = this.activeCreationForToken(sessionId, generation);
    if (!active) return this.staleCreationCommitResult();

    if (finalDraft !== undefined) {
      const draftResult = this.setCreationDraft(
        sessionId,
        generation,
        finalDraft,
      );
      if (!draftResult.ok) return this.staleCreationCommitResult();
    }

    if (!this.baselineIsCurrent(active)) {
      this.invalidate();
      return this.staleCreationCommitResult();
    }

    const baseline = active.baselineSnapshot;
    this.commitContext = {
      sessionId: active.sessionId,
      generation: active.generation,
      editorChangeCount: 0,
      contextChanged: false,
    };

    let resultProject;
    try {
      resultProject = this.dependencies.characterStore.createComposite(
        cloneCreationDraft(active.draft),
        baseline,
      );
    } catch (error) {
      this.commitContext = null;
      if (error instanceof CharacterStoreStaleError) {
        this.invalidate();
        return this.staleCreationCommitResult();
      }
      if (error instanceof CharacterServiceError) {
        return {
          status: 'rejected',
          error: this.definitionError(error),
          snapshot: this.snapshot as CharacterCreationSnapshot,
        };
      }
      this.invalidate();
      return {
        status: 'stale',
        error: new CharacterAssemblyError(
          'commit-failed',
          'New Character creation could not be committed safely.',
          error,
        ),
        snapshot: null,
      };
    }

    const current = this.dependencies.editorStore.getSnapshot();
    const commitState = this.commitContext;
    this.commitContext = null;
    if (
      !current ||
      !commitState ||
      commitState.sessionId !== active.sessionId ||
      commitState.generation !== active.generation ||
      commitState.editorChangeCount !== 1 ||
      commitState.contextChanged ||
      current.projectRoot !== baseline.projectRoot ||
      current.project.id !== baseline.project.id ||
      current.revision !== baseline.revision + 1 ||
      JSON.stringify(current.project) !== JSON.stringify(resultProject)
    ) {
      this.invalidate();
      return this.staleCreationCommitResult();
    }

    const baselineCharacterIds = new Set(
      baseline.project.characters.map((character) => character.id),
    );
    const createdCharacters = current.project.characters.filter(
      (character) => !baselineCharacterIds.has(character.id),
    );
    const createdCharacter =
      createdCharacters.length === 1 ? createdCharacters[0] : undefined;
    const baselineVoiceProfileIds = new Set(
      baseline.project.voiceProfiles.map((voiceProfile) => voiceProfile.id),
    );
    const createdVoiceProfiles = current.project.voiceProfiles.filter(
      (voiceProfile) => !baselineVoiceProfileIds.has(voiceProfile.id),
    );
    const createdVoiceProfile =
      createdVoiceProfiles.length === 1 ? createdVoiceProfiles[0] : undefined;
    if (
      !createdCharacter ||
      !createdVoiceProfile ||
      createdCharacter.defaultVoiceProfileId !== createdVoiceProfile.id ||
      createdVoiceProfile.characterId !== createdCharacter.id
    ) {
      this.invalidate();
      return this.staleCreationCommitResult();
    }

    // Creation is a one-shot capability. Invalidate the old callback after
    // the one verified EditorProjectStore write so it cannot create again.
    this.invalidate();
    return {
      status: 'committed',
      characterId: createdCharacter.id,
      voiceProfileId: createdVoiceProfile.id,
      snapshot: current,
    };
  }

  private baselineIsCurrent(active: ActiveSession): boolean {
    const current = this.dependencies.editorStore.getSnapshot();
    return (
      current === active.baselineSnapshot &&
      current.projectRoot === active.projectRoot &&
      current.project.id === active.projectId &&
      current.revision === active.baselineSnapshot.revision &&
      (!('projectInstanceId' in active) ||
        this.dependencies.editorStore.getProjectInstanceId() ===
          active.projectInstanceId)
    );
  }

  private activeForToken(
    sessionId: number,
    generation: number,
  ): ActiveSession | null {
    return this.active?.sessionId === sessionId &&
      this.active.generation === generation
      ? this.active
      : null;
  }

  private activeAssemblyForToken(
    sessionId: number,
    generation: number,
  ): ActiveAssemblySession | null {
    const active = this.activeForToken(sessionId, generation);
    return active?.kind === 'edit' ? active : null;
  }

  private activeCreationForToken(
    sessionId: number,
    generation: number,
  ): ActiveCreationSession | null {
    const active = this.activeForToken(sessionId, generation);
    return active?.kind === 'create' ? active : null;
  }

  private activeAdaptivePartsForToken(
    sessionId: number,
    generation: number,
  ): ActiveAdaptivePartsSession | null {
    const active = this.activeForToken(sessionId, generation);
    return active?.kind === 'adaptive-parts' ? active : null;
  }

  private commitContextMatchesActive(): boolean {
    return (
      this.active !== null &&
      this.commitContext !== null &&
      this.commitContext.sessionId === this.active.sessionId &&
      this.commitContext.generation === this.active.generation
    );
  }

  private snapshotForToken(
    sessionId: number,
    generation: number,
  ): CharacterAssemblySnapshot | null {
    const active = this.activeAssemblyForToken(sessionId, generation);
    return active ? (this.snapshot as CharacterAssemblySnapshot) : null;
  }

  private creationSnapshotForToken(
    sessionId: number,
    generation: number,
  ): CharacterCreationSnapshot | null {
    const active = this.activeCreationForToken(sessionId, generation);
    return active ? (this.snapshot as CharacterCreationSnapshot) : null;
  }

  private adaptivePartsSnapshotForToken(
    sessionId: number,
    generation: number,
  ): AdaptivePartsAssemblySnapshot | null {
    const active = this.activeAdaptivePartsForToken(sessionId, generation);
    return active ? (this.snapshot as AdaptivePartsAssemblySnapshot) : null;
  }

  private snapshotFor(
    active: ActiveSession | null,
  ): CharacterAssemblySnapshot | AdaptivePartsAssemblySnapshot | CharacterCreationSnapshot | null {
    if (!active) return null;
    if (active.kind === 'create') {
      return {
        status: 'active',
        kind: 'create',
        sessionId: active.sessionId,
        generation: active.generation,
        projectId: active.projectId,
        projectRoot: active.projectRoot,
        editTarget: this.currentEditTarget(active),
        draft: cloneCreationDraft(active.draft),
      };
    }
    if (active.kind === 'adaptive-parts') {
      return {
        status: 'active',
        kind: 'adaptive-parts',
        ...(active.workspace ? { workspace: active.workspace } : {}),
        sessionId: active.sessionId,
        generation: active.generation,
        projectId: active.projectId,
        projectRoot: active.projectRoot,
        characterId: active.characterId,
        selectedPartId: active.selectedPartId,
        selectedPartIds: [...active.selectedPartIds],
        draft: cloneAdaptivePartsDefinition(active.draft),
      };
    }
    return {
      status: 'active',
      sessionId: active.sessionId,
      generation: active.generation,
      projectId: active.projectId,
      projectRoot: active.projectRoot,
      characterId: active.characterId,
      editTarget: this.currentEditTarget(active),
      draft: cloneDefinition(active.draft),
    };
  }

  private currentEditTarget(
    active: ActiveAssemblySession | ActiveCreationSession,
  ): CharacterAssemblyEditTarget {
    if (this.editTarget === 'body') return 'body';
    return active.draft.head && this.editTarget === 'head' ? 'head' : 'face';
  }

  private reconcileEditTargetForHeadChange(
    previousHead: CharacterHead | null | undefined,
    nextHead: CharacterHead | null | undefined,
  ): void {
    if (!nextHead && this.editTarget === 'head') this.editTarget = 'face';
    else if (!previousHead && nextHead && this.editTarget === 'face') {
      this.editTarget = 'head';
    }
  }

  private mapBeginError(error: unknown): CharacterAssemblyError {
    if (error instanceof CharacterServiceError) {
      if (error.code === 'CHARACTER_NOT_FOUND') {
        return new CharacterAssemblyError(
          'character-not-found',
          error.message,
          error,
        );
      }
      if (error.code === 'COMPOSITE_CHARACTER_REQUIRED') {
        return new CharacterAssemblyError(
          'not-composite',
          error.message,
          error,
        );
      }
      if (error.code === 'ADAPTIVE_PARTS_CHARACTER_REQUIRED') {
        return new CharacterAssemblyError(
          'not-adaptive-parts',
          error.message,
          error,
        );
      }
      return this.definitionError(error);
    }
    return new CharacterAssemblyError(
      'commit-failed',
      'Character assembly could not start safely.',
      error,
    );
  }

  private definitionError(error: CharacterServiceError): CharacterAssemblyError {
    return new CharacterAssemblyError(
      'invalid-definition',
      error.message,
      error,
    );
  }

  private staleDraftResult(): CharacterAssemblyDraftRejected {
    return {
      ok: false,
      error: new CharacterAssemblyError(
        'stale-session',
        'This Character assembly draft is no longer current.',
      ),
    };
  }

  private staleCreationDraftResult(): CharacterCreationDraftResult {
    return {
      ok: false,
      error: new CharacterAssemblyError(
        'stale-session',
        'This new Character draft is no longer current.',
      ),
    };
  }

  private staleAdaptivePartsDraftResult(): AdaptivePartsDraftRejected {
    return {
      ok: false,
      error: new CharacterAssemblyError(
        'stale-session',
        'This Adaptive Parts assembly draft is no longer current.',
      ),
    };
  }

  private staleCommitResult(): CharacterAssemblyCommitFailure {
    return {
      status: 'stale',
      error: new CharacterAssemblyError(
        'stale-session',
        'This Character assembly callback is no longer current.',
      ),
      snapshot: null,
    };
  }

  private staleCreationCommitResult(): CharacterCreationCommitFailure {
    return {
      status: 'stale',
      error: new CharacterAssemblyError(
        'stale-session',
        'This new Character creation callback is no longer current.',
      ),
      snapshot: null,
    };
  }

  private staleAdaptivePartsCommitResult(): AdaptivePartsAssemblyCommitFailure {
    return {
      status: 'stale',
      error: new CharacterAssemblyError(
        'stale-session',
        'This Adaptive Parts assembly callback is no longer current.',
      ),
      snapshot: null,
    };
  }

  private exit(sessionId: number, generation: number): void {
    if (!this.activeForToken(sessionId, generation)) return;
    // Explicit user exit wins over any continuity intent.
    this.continuityOwner = null;
    this.invalidate();
  }

  private invalidate(): void {
    if (!this.active) return;
    this.continuityOwner = null;
    this.clearActive();
    this.emit();
  }

  private clearActive(): void {
    this.active = null;
    this.commitContext = null;
    this.editTarget = 'face';
  }

  private emit(): void {
    this.snapshot = this.snapshotFor(this.active);
    for (const listener of this.listeners) listener();
  }
}

export const characterAssemblySessionStore =
  new CharacterAssemblySessionStore({
    editorStore: editorProjectStore,
    characterStore,
  });
