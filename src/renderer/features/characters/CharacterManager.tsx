import type { CharacterAppearanceLaunch } from '../actions/actionWorkbench';
import { GenesisScriptContext } from '../shots/GenesisScriptContext';
import { writeCharacterDrop } from '../assets/AssetDropPayload';
import { validateCharacterAppearanceFiles } from './validateCharacterAppearanceFiles';
import { CharacterPlacementFields, defaultCharacterPlacementDraft, parseCharacterPlacementDraft } from './CharacterPlacementFields';
import { CharacterAppearanceSwapDialog } from './CharacterAppearanceSwapDialog';
import {
  assertCharacterAppearanceConfirmed, characterAppearanceSlots, planCharacterAppearance, type CharacterAppearanceInput,
} from '../../../domain/services/CharacterAppearanceService';
import { promoteGenesisActor } from '../../../domain/services/GenesisActorService';
import { useConfirmDialog } from '../../ui';
import type { CreateGenesisActor } from './createGenesisActor';
import {
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  CharacterService,
  CharacterServiceError,
  countLegacyCharacterImageLayers,
  type CreateCharacterInput,
  type CreateCompositeCharacterInput,
  type CharacterHead,
  type CompositeCharacterDefinition,
  type ExpressionCharacter,
  type ImageAsset,
  type Project,
} from '../../../domain';
import {
  editorProjectStore,
  type EditorProjectSnapshot,
} from '../../stores/EditorProjectStore';
import { characterStore } from '../../stores/characterStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { placeCharacterInCurrentShot } from './placeCharacterInCurrentShot';
import {
  characterAssemblySessionStore,
  type CharacterAssemblySessionHandle,
  type CharacterCreationSessionHandle,
} from '../../stores/characterAssemblySessionStore';
import {
  thumbnailStateFromResponse,
  thumbnailStateAfterDecodeError,
  type ThumbnailState,
} from '../assets/AssetCard';
import { CharacterEditor } from './CharacterEditor';
import { CharacterActionLibrary } from './CharacterActionLibrary';
import { CharacterFloatHost } from './characterFloatHost';
import { useGraphicSvgThumbnails } from './useGraphicSvgThumbnails';
import { CharacterList } from './CharacterList';
import { CharacterLibraryList, type CharacterLibraryBrowseState } from './CharacterLibraryList';
import {
  FlaCharacterImportFlow,
  type CreateFlaCharacter,
  type FlaCharacterCreateOperationState,
  type FlaCharacterImportAttempt,
  type QueryFlaCharacterCreateStatus,
} from '../fla-import/FlaCharacterImportFlow';
import type { CreateAdaptiveCharacterFromGraphic } from '../fla-import/createAdaptiveCharacterFromGraphic';
import {
  FlaCharacterCreateRecoveryPanel,
  FlaCharacterCreateRecoveryUnavailable,
} from '../fla-import/FlaCharacterCreateRecoveryPanel';
import type {
  PendingFlaCharacterCreateCredential,
  PendingFlaCharacterCreateRecord,
} from '../fla-import/fla-character-create-recovery';
import type {
  FlaCharacterCreateOutcome,
  FlaCharacterCreateStatusResponse,
} from '../../../shared/fla-character-create-api';
import {
  ASSEMBLY_DISCARD_CONFIRM_MESSAGE,
  isCharacterAssemblyPending,
  isAdaptivePartsAssemblySnapshot,
  isCharacterCreationSnapshot,
  resolveAssemblyExitDecision,
} from './characterAssemblyPreview';

export type CharacterWorkspaceView =
  | 'legacy'
  | 'list'
  | 'create'
  | 'detail'
  | 'expression';

export type CharacterManagerPresentation = 'default' | 'landscape';

const CHARACTER_BINDING_REMINDER_DURATION_MS = 5_500;

export interface CharacterThumbnailEntry {
  resourceKey: string;
  state: ThumbnailState;
}

function characterThumbnailResourceKey(
  projectId: string,
  projectRoot: string,
  asset: ImageAsset,
): string {
  return `${projectId}\u0000${projectRoot}\u0000${asset.id}\u0000${asset.sha256}`;
}

export function reconcileCharacterThumbnailEntries(
  current: Readonly<Record<string, CharacterThumbnailEntry>>,
  projectId: string,
  projectRoot: string,
  assets: readonly ImageAsset[],
): Record<string, CharacterThumbnailEntry> {
  const next: Record<string, CharacterThumbnailEntry> = {};
  for (const asset of assets) {
    const resourceKey = characterThumbnailResourceKey(projectId, projectRoot, asset);
    const previous = current[asset.id];
    next[asset.id] = previous?.resourceKey === resourceKey
      ? previous
      : { resourceKey, state: { status: 'loading' } };
  }
  return Object.keys(next).length === Object.keys(current).length &&
    assets.every((asset) => next[asset.id] === current[asset.id])
    ? current
    : next;
}

export function visibleCharacterThumbnails(
  entries: Readonly<Record<string, CharacterThumbnailEntry>>,
  projectId: string,
  projectRoot: string,
  assets: readonly ImageAsset[],
): Record<string, ThumbnailState> {
  return Object.fromEntries(assets.map((asset) => {
    const resourceKey = characterThumbnailResourceKey(projectId, projectRoot, asset);
    const entry = entries[asset.id];
    return [asset.id, entry?.resourceKey === resourceKey
      ? entry.state
      : { status: 'loading' as const }];
  }));
}

export interface CharacterManagerProps {
  appearanceLaunch?: CharacterAppearanceLaunch;
  onConsumeAppearanceLaunch?: () => void;
  libraryBrowseState?: React.RefObject<CharacterLibraryBrowseState | null>;
  snapshot: EditorProjectSnapshot | null;
  view?: CharacterWorkspaceView;
  onViewChange?: (view: CharacterWorkspaceView) => void;
  /** Keep the landscape drawer's active label as the visible identity. */
  hideHeading?: boolean;
  /** Apply visual-first Character presentation without changing its owners. */
  presentation?: CharacterManagerPresentation;
  /** Portal the landscape Create mode selector into its shared drawer header. */
  modeSwitchTarget?: HTMLElement | null;
  /** Keep drawer close owned by ResourceActivityDock while sharing the detail header. */
  onCloseDrawer?: () => void;
  adaptivePartsActionsRef?: AdaptivePartsAssemblyActionsRef;
  floatEnabled?: boolean;
  flaCharacterImportAttempt?: FlaCharacterImportAttempt | null;
  onCloseFlaCharacterImport?: () => void;
  onCreateGenesisActor?: CreateGenesisActor;
  onCreateFlaCharacter?: CreateFlaCharacter;
  onCreateCharacterFromGraphic?: CreateAdaptiveCharacterFromGraphic;
  onQueryFlaCharacterCreateStatus?: QueryFlaCharacterCreateStatus;
  flaCharacterRecoveryRecord?: PendingFlaCharacterCreateRecord;
  onQueryPendingFlaCharacterCreateStatus?(
    credential: PendingFlaCharacterCreateCredential,
  ): Promise<FlaCharacterCreateStatusResponse>;
  onResolvePendingFlaCharacterRecovery?(
    credential: PendingFlaCharacterCreateCredential,
    result: 'committed' | 'not-committed',
    committedOutcome?: FlaCharacterCreateOutcome,
  ): boolean | Promise<boolean>;
  onFlaCharacterRecoveryCredentialChange?(
    credential: PendingFlaCharacterCreateCredential | null,
  ): void;
  onFlaCharacterOperationStateChange?(
    state: FlaCharacterCreateOperationState,
  ): void;
  onSafeFlaCharacterExit?(operationId: string): void;
  onFlaCharacterCommitStateChange?(committing: boolean): void;
  flaCharacterRecoveryAction?: React.JSX.Element | null;
  flaCharacterRecoveryBusy?: boolean;
  externalCreatedCharacter?: {
    readonly characterId: string;
    readonly notice?: string;
    readonly nonce: number;
  } | null;
  onConsumeExternalCreatedCharacter?: () => void;
  /**
   * Issue #1031 / CHAR-UNI-01 F01: the unified Create entry routes the third
   * creation way into the existing FLA import flow owned by the dock.
   */
  onStartFlaCharacterImport?: () => void;
}

export interface AdaptivePartsAssemblyActionResult {
  ok: boolean;
  message?: string;
}

export type AdaptiveCharacterManagementAction =
  | { kind: 'rename'; name: string }
  | { kind: 'transform'; scale: number; flipX: boolean }
  | { kind: 'delete' };

export interface AdaptivePartsAssemblyActions {
  backToCharacterList: () => boolean | Promise<boolean>;
  joinCurrentShot: () => AdaptivePartsAssemblyActionResult | Promise<AdaptivePartsAssemblyActionResult>;
  manage: (action: AdaptiveCharacterManagementAction) => AdaptivePartsAssemblyActionResult | Promise<AdaptivePartsAssemblyActionResult>;
}

export interface AdaptivePartsAssemblyActionsRef {
  current: AdaptivePartsAssemblyActions | null;
}

export { placeCharacterInCurrentShot };

export function CharacterManager({
  snapshot,
  libraryBrowseState,
  appearanceLaunch, onConsumeAppearanceLaunch,
  view = 'legacy',
  onViewChange = () => undefined,
  hideHeading = false,
  presentation = 'default',
  modeSwitchTarget = null,
  onCloseDrawer = () => undefined,
  adaptivePartsActionsRef,
  floatEnabled,
  flaCharacterImportAttempt = null,
  onCloseFlaCharacterImport = () => undefined,
  onCreateFlaCharacter,
  onCreateGenesisActor,
  onCreateCharacterFromGraphic,
  onQueryFlaCharacterCreateStatus,
  flaCharacterRecoveryRecord = { kind: 'none' },
  onQueryPendingFlaCharacterCreateStatus = async () => ({
    ok: false,
    status: 'ERROR',
    error: { code: 'RECOVERY_REQUIRED', message: 'Recovery status is unavailable.' },
  }),
  onResolvePendingFlaCharacterRecovery = () => false,
  onFlaCharacterRecoveryCredentialChange = () => undefined,
  onFlaCharacterOperationStateChange = () => undefined,
  onSafeFlaCharacterExit = () => undefined,
  onFlaCharacterCommitStateChange,
  flaCharacterRecoveryAction,
  flaCharacterRecoveryBusy = false,
  externalCreatedCharacter = null,
  onConsumeExternalCreatedCharacter,
  onStartFlaCharacterImport,
}: CharacterManagerProps): React.JSX.Element {
  const { requestConfirm, confirmDialog } = useConfirmDialog();
  const floatTarget = useContext(CharacterFloatHost)?.target;
  const service = useMemo(() => new CharacterService(), []);
  const project = snapshot?.project ?? null;
  const characters = project?.characters ?? [];
  const libraryProjectKey = JSON.stringify([snapshot?.projectRoot, project?.id, editorProjectStore.getProjectInstanceId()]);
  const [selectedCharacterId, setSelectedCharacterId] = useState<
    string | null
  >(() => {
    const activeSession = characterAssemblySessionStore.getSnapshot();
    const resumableCharacterId =
      activeSession &&
      !isCharacterCreationSnapshot(activeSession) &&
      activeSession.projectId === snapshot?.project.id &&
      activeSession.projectRoot === snapshot?.projectRoot &&
      snapshot.project.characters.some(
        (character) => character.id === activeSession.characterId,
      )
        ? activeSession.characterId
        : null;
    const savedBrowse =
      libraryBrowseState?.current?.projectKey === libraryProjectKey
        ? libraryBrowseState.current
        : null;
    const savedSelectedId =
      savedBrowse?.selectedId &&
      snapshot?.project.characters.some(
        (character) => character.id === savedBrowse.selectedId,
      )
        ? savedBrowse.selectedId
        : null;
    return resumableCharacterId ?? savedSelectedId ?? snapshot?.project.characters[0]?.id ?? null;
  });
  const selectedCharacterIdRef = useRef(selectedCharacterId);
  selectedCharacterIdRef.current = selectedCharacterId;
  const previousLibraryProjectKeyRef = useRef(libraryProjectKey);
  const currentShotId = useSyncExternalStore(
    shotStore.subscribe,
    shotStore.getCurrentShotId,
    shotStore.getCurrentShotId,
  );
  const [status, setStatus] = useState('');
  const [appearanceSwap, setAppearanceSwap] = useState<{
    characterId: string; snapshot: EditorProjectSnapshot; instanceId: number; returnFocusTo: HTMLElement | null;
    shotId: string | null; layerId: string | null; fromStage?: boolean; wholeFallback?: CharacterAppearanceLaunch['wholeFallback'];
  } | null>(null);
  const appearanceSwapRef = useRef(appearanceSwap);
  const closeAppearanceSwap = (): void => {
    appearanceSwapRef.current = null;
    setAppearanceSwap(null);
  };
  useEffect(() => {
    if (appearanceSwapRef.current && (view !== 'list' || snapshot !== appearanceSwapRef.current.snapshot)) {
      closeAppearanceSwap();
    }
  }, [snapshot, view]);
  useEffect(() => () => { appearanceSwapRef.current = null; }, []);
  useEffect(() => {
    if (!appearanceLaunch || view !== 'list') return;
    onConsumeAppearanceLaunch?.();
    const current = editorProjectStore.getSnapshot();
    const instanceId = editorProjectStore.getProjectInstanceId();
    const { shotId, layerId, characterId, wholeFallback } = appearanceLaunch;
    if (wholeFallback && !wholeFallback.isCurrent()) return;
    const layer = current?.project.shots.find(shot => shot.id === shotId)?.layers.find(layer => layer.id === layerId);
    const character = current?.project.characters.find(item => item.id === characterId);
    if (!current || current !== snapshot || instanceId === null || layer?.source.kind !== 'character' ||
        layer.source.characterId !== characterId || layer.locked || !character ||
        (wholeFallback ? character.mode !== 'adaptive-parts' : !characterAppearanceSlots(character).length)) return;
    const returnFocusTo = wholeFallback?.returnFocusTo ?? document.querySelector<HTMLElement>('[data-testid="canvas-object-toolbar"] [aria-label="更换角色外观"], [data-testid="canvas-object-toolbar"] [aria-label="对象操作"]');
    const attempt = { characterId, shotId, layerId, snapshot: current, instanceId, returnFocusTo, fromStage: true, wholeFallback };
    appearanceSwapRef.current = attempt;
    setAppearanceSwap(attempt);
  }, [appearanceLaunch, onConsumeAppearanceLaunch, snapshot, view]);
  const genesis = useContext(GenesisScriptContext);
  const chooseAppearanceProject = genesis?.chooseAppearance ? async () => {
    const attempt = appearanceSwapRef.current;
    if (!attempt) throw new Error('换源窗口已关闭。');
    if (attempt.wholeFallback) throw new Error('请先将整图导入当前工程，再用于这次出场。');
    return genesis.chooseAppearance!({ projectRoot: attempt.snapshot.projectRoot, project: attempt.snapshot.project,
      openInstanceId: attempt.instanceId, baseRevision: attempt.snapshot.revision, forAppearance: true });
  } : undefined;
  const confirmAppearanceSwap = async (input: CharacterAppearanceInput, sourceToken?: string): Promise<void> => {
    const attempt = appearanceSwapRef.current;
    const changed = () => new Error('项目或替换目标已变化，请重新打开兼容换源。');
    if (!attempt || attempt.characterId !== input.characterId) throw changed();
    const guard = { snapshot: attempt.snapshot, projectInstanceId: attempt.instanceId, onStale: changed };
    const assertLive = () => {
      if (appearanceSwapRef.current !== attempt || attempt.wholeFallback?.isCurrent() === false) throw changed();
      editorProjectStore.assertSnapshotCurrent(guard);
    };
    if (attempt.wholeFallback && (sourceToken || input.rigAppearance !== 'whole' || input.scope?.kind !== 'instance' ||
        input.scope.shotId !== attempt.shotId || input.scope.layerId !== attempt.layerId)) throw changed();
    assertLive();
    if (sourceToken) {
      if (!genesis?.applyAppearance) throw new Error('此环境不支持跨项目换源。');
      const reply = await genesis.applyAppearance({ projectRoot: attempt.snapshot.projectRoot, project: attempt.snapshot.project,
        openInstanceId: attempt.instanceId, baseRevision: attempt.snapshot.revision, operationId: crypto.randomUUID(), sourceToken,
        input: { ...input, choices: [...input.choices] },
      });
      if (!reply.ok && !reply.uncertain) throw new Error(reply.message);
      // Unknown outcomes retain the shared Genesis lease and query button.
      closeAppearanceSwap();
      if (attempt.returnFocusTo?.isConnected) attempt.returnFocusTo.focus({ preventScroll: true });
      return;
    }
    const plan = planCharacterAppearance(attempt.snapshot.project, input);
    assertCharacterAppearanceConfirmed(plan);
    await validateCharacterAppearanceFiles(attempt.snapshot, input, assertLive);
    assertLive();
    editorProjectStore.editProject(() => plan.project, {
      label: '角色兼容换源', guard,
    });
    closeAppearanceSwap();
    if (attempt.returnFocusTo?.isConnected) attempt.returnFocusTo.focus({ preventScroll: true });
  };
  const appearanceCharacter = appearanceSwap?.snapshot.project.characters.find(
    character => character.id === appearanceSwap.characterId,
  );

  const [pendingImportedCharacterId, setPendingImportedCharacterId] = useState<string | null>(null);
  const [bindingReminderCount, setBindingReminderCount] = useState<
    number | null
  >(null);
  const [thumbnailEntries, setThumbnailEntries] = useState<
    Record<string, CharacterThumbnailEntry>
  >({});
  const thumbnailReadsInFlight = useRef(new Set<string>());
  const assemblySnapshot = useSyncExternalStore(
    characterAssemblySessionStore.subscribe,
    characterAssemblySessionStore.getSnapshot,
    characterAssemblySessionStore.getSnapshot,
  );
  const creationHandleRef = useRef<CharacterCreationSessionHandle | null>(null);
  const ownedSessionIdRef = useRef<number | null>(null);
  const creationBaselineIdsRef = useRef<Set<string> | null>(null);
  const creationStartViewRef = useRef<CharacterWorkspaceView | null>(null);
  const expressionCharacters = characters.filter(
    (character): character is ExpressionCharacter =>
      character.mode !== 'adaptive-parts',
  );
  const imageAssets = useMemo(
    () =>
      (project?.assets.filter(
        (asset): asset is ImageAsset => asset.kind === 'image',
      ) ?? []),
    [project],
  );
  const svgThumbnails = useGraphicSvgThumbnails(snapshot?.projectRoot ?? null, project, imageAssets);
  const thumbnails = useMemo(() => {
    if (!project || !snapshot) return {};
    return { ...visibleCharacterThumbnails(
      thumbnailEntries, project.id, snapshot.projectRoot, imageAssets,
    ), ...svgThumbnails.thumbnails };
  }, [imageAssets, project, snapshot, thumbnailEntries, svgThumbnails.thumbnails]);
  const selectedCharacter =
    expressionCharacters.find(
      (character) => character.id === selectedCharacterId,
      ) ?? null;
  const selectedDisplayCharacter =
    characters.find((character) => character.id === selectedCharacterId) ?? null;
  const editAssemblySnapshot =
    assemblySnapshot &&
    !isCharacterCreationSnapshot(assemblySnapshot) &&
    !(isAdaptivePartsAssemblySnapshot(assemblySnapshot) && assemblySnapshot.workspace === 'professional') &&
    assemblySnapshot.characterId === selectedDisplayCharacter?.id
      ? assemblySnapshot
      : null;
  const assemblyDraft: CompositeCharacterDefinition | null =
    editAssemblySnapshot && !isAdaptivePartsAssemblySnapshot(editAssemblySnapshot)
      ? editAssemblySnapshot.draft
      : null;
  const adaptiveAssemblyActive = Boolean(
    editAssemblySnapshot && isAdaptivePartsAssemblySnapshot(editAssemblySnapshot),
  );
  const assemblyPending = Boolean(
    editAssemblySnapshot &&
      project &&
      isCharacterAssemblyPending(project, editAssemblySnapshot),
  );
  const createAssemblySnapshot =
    assemblySnapshot &&
    isCharacterCreationSnapshot(assemblySnapshot) &&
    assemblySnapshot.sessionId === ownedSessionIdRef.current
      ? assemblySnapshot
      : null;
  const warnings =
    project && selectedCharacter
      ? service.dimensionWarnings(project, selectedCharacter.id)
      : [];

  useEffect(() => {
    if (bindingReminderCount === null) return undefined;
    const timeoutId = window.setTimeout(
      () => setBindingReminderCount(null),
      CHARACTER_BINDING_REMINDER_DURATION_MS,
    );
    return () => window.clearTimeout(timeoutId);
  }, [bindingReminderCount]);

  useEffect(() => {
    setBindingReminderCount(null);
  }, [snapshot?.projectRoot]);

  useEffect(() => {
    if (previousLibraryProjectKeyRef.current === libraryProjectKey) return;
    previousLibraryProjectKeyRef.current = libraryProjectKey;
    if (libraryBrowseState?.current && libraryBrowseState.current.projectKey !== libraryProjectKey) {
      libraryBrowseState.current = null;
    }
    setSelectedCharacterId(characters[0]?.id ?? null);
  }, [characters, libraryBrowseState, libraryProjectKey]);

  useEffect(() => {
    if (
      selectedCharacterId &&
      characters.some(
        (character) => character.id === selectedCharacterId,
      )
    ) {
      return;
    }
    setSelectedCharacterId(characters[0]?.id ?? null);
  }, [characters, selectedCharacterId]);

  useEffect(() => {
    if (!snapshot) {
      if (Object.keys(thumbnailEntries).length > 0) setThumbnailEntries({});
      return;
    }
    const projectId = snapshot.project.id;
    const projectRoot = snapshot.projectRoot;
    const next = reconcileCharacterThumbnailEntries(
      thumbnailEntries, projectId, projectRoot, imageAssets,
    );
    if (next !== thumbnailEntries) {
      setThumbnailEntries(next);
      return;
    }
    for (const asset of imageAssets) {
      if (svgThumbnails.assetIds.has(asset.id)) continue;
      const resourceKey = next[asset.id]!.resourceKey;
      if (next[asset.id]!.state.status !== 'loading') continue;
      if (thumbnailReadsInFlight.current.has(resourceKey)) continue;
      thumbnailReadsInFlight.current.add(resourceKey);
      void window.pandaStage.assets
        .readThumbnail({
          projectRoot,
          assetId: asset.id,
          sha256: asset.sha256,
        })
        .then((response) => {
          setThumbnailEntries((current) => current[asset.id]?.resourceKey === resourceKey
            ? { ...current, [asset.id]: { resourceKey, state: thumbnailStateFromResponse(response) } }
            : current);
        })
        .catch(() => {
          setThumbnailEntries((current) => current[asset.id]?.resourceKey === resourceKey
            ? { ...current, [asset.id]: { resourceKey, state: { status: 'missing', reason: 'error' } } }
            : current);
        })
        .finally(() => thumbnailReadsInFlight.current.delete(resourceKey));
    }
  }, [imageAssets, snapshot, thumbnailEntries, svgThumbnails.assetIds]);

  const describeError = (error: unknown): string => {
    if (error instanceof CharacterServiceError) {
      const locations = error.references
        .map((reference) => reference.label)
        .join('；');
      return locations ? `${error.message} ${locations}` : error.message;
    }
    return error instanceof Error ? error.message : '角色修改失败。';
  };
  const reportError = (error: unknown): void => setStatus(describeError(error));

  const markThumbnailError = (assetId: string): void => {
    if (svgThumbnails.assetIds.has(assetId)) {
      svgThumbnails.onThumbnailError(assetId);
      return;
    }
    if (!project || !snapshot) return;
    const asset = imageAssets.find((candidate) => candidate.id === assetId);
    if (!asset) return;
    const resourceKey = characterThumbnailResourceKey(
      project.id, snapshot.projectRoot, asset,
    );
    setThumbnailEntries((current) => current[assetId]?.resourceKey === resourceKey
      ? { ...current, [assetId]: { resourceKey, state: thumbnailStateAfterDecodeError(current[assetId]!.state, asset.relativePath) } }
      : current);
  };

  const mutate = (action: () => Project): Project | null => {
    try {
      const next = action();
      setStatus('');
      return next;
    } catch (error) {
      reportError(error);
      return null;
    }
  };

  const showBindingReminder = (
    next: Project,
    boundAssetIds: Iterable<string>,
  ): void => {
    const count = countLegacyCharacterImageLayers(next, boundAssetIds);
    setBindingReminderCount(count > 0 ? count : null);
  };

  const createCharacter = (input: CreateCharacterInput): void => {
    const next = mutate(() => characterStore.create(input));
    if (next) {
      const createdCharacter = next.characters.at(-1);
      if (!createdCharacter || createdCharacter.mode === 'adaptive-parts') return;
      showBindingReminder(
        next,
        createdCharacter.expressions.flatMap((expression) => expression.assetId ? [expression.assetId] : []),
      );
      setSelectedCharacterId(createdCharacter.id);
      onViewChange('detail');
    }
  };

  const beginCompositeCreation = (
    initialDraft: CreateCompositeCharacterInput,
  ): boolean => {
    const result = characterAssemblySessionStore.beginCreate(initialDraft);
    if (!result.ok) {
      setStatus(result.error.message);
      return false;
    }
    creationHandleRef.current = result.session;
    ownedSessionIdRef.current = result.session.sessionId;
    creationBaselineIdsRef.current = new Set(
      project?.characters.map((character) => character.id) ?? [],
    );
    creationStartViewRef.current = view;
    setStatus('');
    return true;
  };

  const updateCompositeCreation = (
    draft: CreateCompositeCharacterInput,
  ): void => {
    const result = creationHandleRef.current?.setDraft(draft);
    if (!result) {
      setStatus('角色创建草稿已失效，请重新开始。');
      return;
    }
    if (!result.ok) setStatus(result.error.message);
  };

  const commitCompositeCreation = (): void => {
    const result = creationHandleRef.current?.commit();
    if (!result) {
      setStatus('角色创建草稿已失效，请重新开始。');
      return;
    }
    if (result.status === 'rejected' || result.status === 'stale') {
      setStatus(result.error.message);
      return;
    }
    setStatus('');
  };

  const cancelOwnedSession = (): void => {
    if (creationHandleRef.current) {
      creationHandleRef.current.cancel();
      creationHandleRef.current = null;
    } else {
      const current = characterAssemblySessionStore.getSnapshot();
      if (
        current &&
        current.sessionId === ownedSessionIdRef.current
      ) {
        characterAssemblySessionStore
          .getActiveSessionHandle()
          ?.cancel();
      }
    }
    ownedSessionIdRef.current = null;
    creationBaselineIdsRef.current = null;
    creationStartViewRef.current = null;
  };

  const openAssembly = (characterId: string | null = selectedCharacterId): boolean => {
    const currentProject = editorProjectStore.getSnapshot()?.project;
    const character =
      characters.find((candidate) => candidate.id === characterId) ??
      currentProject?.characters.find((candidate) => candidate.id === characterId);
    if (!character) return false;
    const result = character.mode === 'adaptive-parts'
      ? characterAssemblySessionStore.beginAdaptiveParts(character.id)
      : character.mode === 'composite'
        ? characterAssemblySessionStore.begin(character.id)
        : null;
    if (!result) {
      setStatus('无法打开角色工作台，请返回角色列表后重试。');
      return false;
    }
    if (!result.ok) {
      setStatus(result.error.message);
      return false;
    }
    ownedSessionIdRef.current = result.session.sessionId;
    setStatus('');
    return true;
  };

  /**
   * One dirty-exit contract for every route that truly leaves the assembly
   * context. Clean leaves immediately; dirty asks before discarding.
   */
  const latestAssemblyStateRef = useRef({
    assemblyPending,
    editAssemblySnapshot,
    projectRoot: snapshot?.projectRoot ?? null,
    projectId: snapshot?.project.id ?? null,
  });
  latestAssemblyStateRef.current = {
    assemblyPending,
    editAssemblySnapshot,
    projectRoot: snapshot?.projectRoot ?? null,
    projectId: snapshot?.project.id ?? null,
  };
  const assemblySessionTarget = () => ({
    projectRoot: snapshot?.projectRoot ?? null,
    projectId: snapshot?.project.id ?? null,
    instanceId: editorProjectStore.getProjectInstanceId(),
    sessionId: editAssemblySnapshot?.sessionId ?? null,
    generation: editAssemblySnapshot?.generation ?? null,
    characterId: editAssemblySnapshot?.characterId ?? null,
  });
  const isSameAssemblyTarget = (
    target: ReturnType<typeof assemblySessionTarget>,
  ): boolean => {
    if (
      target.projectRoot === null ||
      target.projectId === null ||
      target.instanceId === null ||
      target.sessionId === null ||
      target.generation === null ||
      target.characterId === null
    ) {
      return false;
    }
    const live = characterAssemblySessionStore.getSnapshot();
    const liveProject = editorProjectStore.getSnapshot();
    if (
      !live ||
      isCharacterCreationSnapshot(live) ||
      live.sessionId !== target.sessionId ||
      live.generation !== target.generation ||
      live.projectRoot !== target.projectRoot ||
      live.projectId !== target.projectId ||
      live.characterId !== target.characterId ||
      !liveProject ||
      liveProject.projectRoot !== target.projectRoot ||
      liveProject.project.id !== target.projectId ||
      editorProjectStore.getProjectInstanceId() !== target.instanceId
    ) {
      return false;
    }
    return isCharacterAssemblyPending(liveProject.project, live);
  };
  const confirmAssemblyDiscard = async (): Promise<boolean> => {
    // Clean exits must not raise a prompt, so never open a dialog first.
    if (!assemblyPending) return true;
    const target = assemblySessionTarget();
    const confirmed = await requestConfirm({
      title: '放弃未应用的组装更改',
      description: ASSEMBLY_DISCARD_CONFIRM_MESSAGE,
      confirmLabel: '放弃并离开',
      danger: true,
    });
    if (!confirmed) return false;
    if (!isSameAssemblyTarget(target)) return false;
    return (
      resolveAssemblyExitDecision(true, true) === 'leave'
    );
  };
  const leaveAssemblyAsync = async (): Promise<boolean> => {
    if (!editAssemblySnapshot) return true;
    if (assemblyPending) {
      if (!(await confirmAssemblyDiscard())) return false;
    }
    discardAssemblySession();
    return true;
  };
  const leaveAssemblySync = (): boolean => {
    if (!editAssemblySnapshot) return true;
    if (assemblyPending) return false;
    discardAssemblySession();
    return true;
  };

  const discardAssemblySession = (
    resumedAdaptiveCharacterId?: string,
  ): void => {
    const active = adaptiveAssemblyActive
      ? characterAssemblySessionStore.getActiveAdaptivePartsAssemblySessionHandle()
      : characterAssemblySessionStore.getActiveAssemblySessionHandle();
    const currentAssembly = characterAssemblySessionStore.getSnapshot();
    const isResumedAdaptiveSession = Boolean(
      resumedAdaptiveCharacterId &&
        currentAssembly &&
        isAdaptivePartsAssemblySnapshot(currentAssembly) &&
        currentAssembly.characterId === resumedAdaptiveCharacterId,
    );
    if (
      active &&
      ((editAssemblySnapshot &&
        active.sessionId === editAssemblySnapshot.sessionId) ||
        isResumedAdaptiveSession)
    ) {
      active.cancel();
    }
    ownedSessionIdRef.current = null;
    setStatus('');
  };

  const joinAdaptivePartsCurrentShot = (): AdaptivePartsAssemblyActionResult | Promise<AdaptivePartsAssemblyActionResult> => {
    const activeSession = characterAssemblySessionStore.getSnapshot();
    const targetCharacterId =
      activeSession?.kind === 'adaptive-parts'
        ? activeSession.characterId
        : selectedCharacterIdRef.current;
    const expectedShotId = shotStore.getCurrentShotId();
    const expectedProjectInstanceId = editorProjectStore.getProjectInstanceId();
    const place = (
      lockedShotId?: string | null,
      lockedProjectInstanceId?: number | null,
    ): AdaptivePartsAssemblyActionResult => {
      let message = '';
      const joined = placeCharacterInCurrentShot({
        characterId: targetCharacterId,
        getCurrentCharacterId: () => targetCharacterId,
        defaultTransformPending: false,
        // Keep the editable assembly draft alive until placement itself has succeeded.
        leaveAssembly: () => true,
        reportStatus: (nextMessage) => {
          message = nextMessage;
          setStatus(nextMessage);
        },
        ...(lockedShotId !== undefined ? { expectedShotId: lockedShotId } : {}),
        ...(lockedProjectInstanceId !== undefined
          ? { expectedProjectInstanceId: lockedProjectInstanceId }
          : {}),
      });
      if (!joined) return { ok: false, ...(message ? { message } : {}) };
      discardAssemblySession(targetCharacterId ?? undefined);
      onViewChange('list');
      return { ok: true };
    };
    if (!editAssemblySnapshot || !assemblyPending) return place();
    const target = assemblySessionTarget();
    return (async () => {
      if (!(await confirmAssemblyDiscard())) return { ok: false };
      if (!isSameAssemblyTarget(target)) {
        const message = '组装草稿已变化，请重新确认加入镜头。';
        setStatus(message);
        return { ok: false, message };
      }
      const liveSnapshot = editorProjectStore.getSnapshot();
      if (
        expectedProjectInstanceId === null ||
        editorProjectStore.getProjectInstanceId() !== expectedProjectInstanceId ||
        !expectedShotId ||
        shotStore.getCurrentShotId() !== expectedShotId ||
        !liveSnapshot?.project.shots.some((shot) => shot.id === expectedShotId)
      ) {
        const message = '当前镜头已变化，未加入镜头，请重新确认。';
        setStatus(message);
        return { ok: false, message };
      }
      return place(expectedShotId, expectedProjectInstanceId);
    })();
  };

  const adaptivePartsActions: AdaptivePartsAssemblyActions = {
    backToCharacterList: () => {
      if (!editAssemblySnapshot) {
        onViewChange('list');
        return true;
      }
      if (!assemblyPending) {
        discardAssemblySession();
        onViewChange('list');
        return true;
      }
      const target = assemblySessionTarget();
      void (async () => {
        if (!(await confirmAssemblyDiscard()) || !isSameAssemblyTarget(target)) return;
        discardAssemblySession();
        onViewChange('list');
      })();
      return false;
    },
    joinCurrentShot: joinAdaptivePartsCurrentShot,
    manage: (action) => {
      const current = editorProjectStore.getSnapshot();
      const active = characterAssemblySessionStore.getSnapshot();
      const targetCharacterId =
        active?.kind === 'adaptive-parts'
          ? active.characterId
          : selectedCharacterIdRef.current;
      const character = current?.project.characters.find(
        (candidate) => candidate.id === targetCharacterId,
      );
      if (!current || character?.mode !== 'adaptive-parts' ||
          active?.kind !== 'adaptive-parts' || active.characterId !== character.id) {
        return { ok: false, message: '请重新打开角色工作台。' };
      }
      if (isCharacterAssemblyPending(current.project, active)) {
        return { ok: false, message: '请先应用或取消零件组装更改。' };
      }
      try {
        switch (action.kind) {
          case 'rename':
            characterStore.renameCharacter(character.id, action.name);
            break;
          case 'transform':
            characterStore.setDefaultTransform(character.id, action.scale, action.flipX);
            break;
          case 'delete': {
            const target = {
              projectRoot: current.projectRoot,
              projectId: current.project.id,
              instanceId: editorProjectStore.getProjectInstanceId(),
              characterId: character.id,
              characterName: character.name,
              sessionId: active.sessionId,
              generation: active.generation,
            };
            return (async () => {
              const confirmed = await requestConfirm({
                title: '删除角色',
                description: `确认删除角色“${character.name}”？`,
                confirmLabel: '删除角色',
                danger: true,
              });
              if (!confirmed) return { ok: false };
              const liveProject = editorProjectStore.getSnapshot();
              const liveSession = characterAssemblySessionStore.getSnapshot();
              if (
                !liveProject ||
                liveProject.projectRoot !== target.projectRoot ||
                liveProject.project.id !== target.projectId ||
                editorProjectStore.getProjectInstanceId() !== target.instanceId ||
                !liveSession ||
                liveSession.kind !== 'adaptive-parts' ||
                liveSession.sessionId !== target.sessionId ||
                liveSession.generation !== target.generation ||
                liveProject.project.characters.find(
                  (candidate) => candidate.id === target.characterId,
                )?.name !== target.characterName
              ) {
                return { ok: false, message: '角色或工程会话已变化，请重新确认删除。' };
              }
              try {
                const next = characterStore.deleteCharacter(target.characterId);
                setSelectedCharacterId(next.characters[0]?.id ?? null);
                onViewChange('list');
                setStatus('');
                return { ok: true };
              } catch (error) {
                return { ok: false, message: describeError(error) };
              }
            })();
          }
        }
        setStatus('');
        return { ok: true };
      } catch (error) {
        return { ok: false, message: describeError(error) };
      }
    },
  };
  const latestAdaptivePartsActionsRef = useRef<AdaptivePartsAssemblyActions | null>(null);
  latestAdaptivePartsActionsRef.current = adaptivePartsActions;
  if (adaptivePartsActionsRef) adaptivePartsActionsRef.current = adaptivePartsActions;
  useEffect(() => () => {
    if (
      adaptivePartsActionsRef?.current ===
      latestAdaptivePartsActionsRef.current
    ) {
      adaptivePartsActionsRef.current = null;
    }
  }, [adaptivePartsActionsRef]);

  const selectCharacter = (characterId: string): boolean => {
    if (editAssemblySnapshot && assemblyPending) {
      const target = assemblySessionTarget();
      void (async () => {
        if (!(await confirmAssemblyDiscard()) || !isSameAssemblyTarget(target)) return;
        discardAssemblySession();
        setSelectedCharacterId(characterId);
      })();
      return false;
    }
    if (!leaveAssemblySync()) return false;
    setSelectedCharacterId(characterId);
    return true;
  };

  const editLibraryCharacter = (characterId: string): boolean => {
    const character = characters.find((candidate) => candidate.id === characterId);
    if (!character) return false;
    const openNow = (): boolean => {
      if (character.mode === 'adaptive-parts' && !openAssembly(characterId)) return false;
      setSelectedCharacterId(characterId);
      if (character.mode !== 'adaptive-parts') onViewChange('detail');
      return true;
    };
    if (editAssemblySnapshot && assemblyPending) {
      const target = assemblySessionTarget();
      void (async () => {
        if (!(await confirmAssemblyDiscard()) || !isSameAssemblyTarget(target)) return;
        const liveCharacter = editorProjectStore.getSnapshot()?.project.characters.find(
          (candidate) => candidate.id === characterId,
        );
        if (!liveCharacter) {
          setStatus('角色已变化，请重新选择。');
          return;
        }
        discardAssemblySession();
        if (liveCharacter.mode === 'adaptive-parts' && !openAssembly(characterId)) return;
        setSelectedCharacterId(characterId);
        if (liveCharacter.mode !== 'adaptive-parts') onViewChange('detail');
      })();
      return false;
    }
    if (!leaveAssemblySync()) return false;
    return openNow();
  };

  const genesisPresentation = useRef<symbol | null>(null);
  useLayoutEffect(() => {
    genesisPresentation.current = view === 'create' && floatEnabled !== false ? Symbol('genesis-create-view') : null;
    return () => { genesisPresentation.current = null; };
  }, [view, floatEnabled]);

  const pendingImportedNoticeRef = useRef<string | undefined>(undefined);

  const openImportedCharacter = (
    characterId: string,
    notice?: string,
  ): boolean => {
    const currentProject = editorProjectStore.getSnapshot()?.project;
    const character = currentProject?.characters.find(
      (candidate) => candidate.id === characterId,
    );
    if (!character) {
      pendingImportedNoticeRef.current = notice;
      setPendingImportedCharacterId(characterId);
      return false;
    }
    setSelectedCharacterId(characterId);
    if (character.mode !== 'adaptive-parts') {
      onViewChange('detail');
      setStatus(notice ?? '');
      return true;
    }
    onViewChange('list');
    if (!openAssembly(characterId)) {
      setStatus('角色已保存，可从角色列表打开。');
      return false;
    }
    setStatus(notice ?? '');
    return true;
  };

  useEffect(() => {
    if (!pendingImportedCharacterId) return;
    const character = characters.find(
      (candidate) => candidate.id === pendingImportedCharacterId,
    );
    if (!character) return;
    const notice = pendingImportedNoticeRef.current;
    pendingImportedNoticeRef.current = undefined;
    setSelectedCharacterId(character.id);
    onViewChange(character.mode === 'adaptive-parts' ? 'list' : 'detail');
    if (character.mode !== 'adaptive-parts' || openAssembly(character.id)) {
      onCloseFlaCharacterImport();
      if (notice) setStatus(notice);
    } else setStatus('角色已保存，可从角色列表打开。');
    setPendingImportedCharacterId(null);
  }, [
    characters,
    onCloseFlaCharacterImport,
    onViewChange,
    openAssembly,
    pendingImportedCharacterId,
  ]);

  const consumedExternalNonceRef = useRef<number | null>(null);
  useEffect(() => {
    if (!externalCreatedCharacter) return;
    if (consumedExternalNonceRef.current === externalCreatedCharacter.nonce) return;
    consumedExternalNonceRef.current = externalCreatedCharacter.nonce;
    openImportedCharacter(
      externalCreatedCharacter.characterId,
      externalCreatedCharacter.notice,
    );
    onConsumeExternalCreatedCharacter?.();
  });

  const updateAssembly = (
    update: Parameters<CharacterAssemblySessionHandle['updateDraft']>[0],
  ): void => {
    const active = characterAssemblySessionStore.getActiveAssemblySessionHandle();
    if (
      !active ||
      !editAssemblySnapshot ||
      active.sessionId !== editAssemblySnapshot?.sessionId ||
      active.generation !== editAssemblySnapshot.generation
    ) {
      setStatus('角色组装草稿已失效，请重新打开组装。');
      return;
    }
    const result = active.updateDraft(update);
    if (!result.ok) setStatus(result.error.message);
    else setStatus('');
  };

  const requestCloseDrawer = (): void => {
    if (editAssemblySnapshot && assemblyPending) {
      const target = assemblySessionTarget();
      void (async () => {
        if (!(await confirmAssemblyDiscard()) || !isSameAssemblyTarget(target)) return;
        cancelOwnedSession();
        onCloseDrawer();
      })();
      return;
    }
    if (editAssemblySnapshot) discardAssemblySession();
    cancelOwnedSession();
    onCloseDrawer();
  };

  useEffect(() => {
    if (
      !assemblySnapshot ||
      !isCharacterCreationSnapshot(assemblySnapshot)
    ) {
      return;
    }
    if (
      assemblySnapshot.sessionId === ownedSessionIdRef.current &&
      creationStartViewRef.current !== null &&
      creationStartViewRef.current !== view
    ) {
      cancelOwnedSession();
    }
  }, [assemblySnapshot, view]);

  useEffect(() => {
    if (
      !assemblySnapshot ||
      isCharacterCreationSnapshot(assemblySnapshot) ||
      (isAdaptivePartsAssemblySnapshot(assemblySnapshot) && assemblySnapshot.workspace === 'professional')
    ) {
      return;
    }
    if (assemblySnapshot.characterId === selectedCharacterId) {
      ownedSessionIdRef.current = assemblySnapshot.sessionId;
    }
    const active = isAdaptivePartsAssemblySnapshot(assemblySnapshot)
      ? characterAssemblySessionStore.getActiveAdaptivePartsAssemblySessionHandle()
      : characterAssemblySessionStore.getActiveAssemblySessionHandle();
    if (active && active.sessionId === ownedSessionIdRef.current) {
      // Keep the latest generation for safe cleanup after an Apply.
      ownedSessionIdRef.current = active.sessionId;
    }
  }, [assemblySnapshot, selectedCharacterId]);

  /**
   * Declare which Character the UI is still deliberately editing in assembly so
   * Undo / Redo can rebuild a fresh session without auto-reopening assembly
   * after an explicit exit, a Character switch, or a Project lifecycle change.
   */
  useEffect(() => {
    characterAssemblySessionStore.setAssemblyContinuityOwner(
      editAssemblySnapshot?.characterId ?? null,
    );
  }, [editAssemblySnapshot?.characterId]);

  useEffect(() => {
    const baselineIds = creationBaselineIdsRef.current;
    if (!baselineIds) return;
    if (assemblySnapshot && isCharacterCreationSnapshot(assemblySnapshot)) return;
    if (assemblySnapshot?.sessionId === ownedSessionIdRef.current) return;
    const currentSnapshot = editorProjectStore.getSnapshot();
    const currentProject =
      currentSnapshot &&
      snapshot &&
      currentSnapshot.projectRoot === snapshot.projectRoot
        ? currentSnapshot.project
        : null;
    const created = currentProject?.characters.find(
      (character) => !baselineIds.has(character.id),
    );
    creationBaselineIdsRef.current = null;
    creationHandleRef.current = null;
    ownedSessionIdRef.current = null;
    creationStartViewRef.current = null;
    if (created) {
      setSelectedCharacterId(created.id);
      onViewChange('detail');
    }
  }, [assemblySnapshot, onViewChange, snapshot?.projectRoot]);

  const hideLandscapeCreateHeading =
    hideHeading && presentation === 'landscape' && view === 'create';

  return (
    <section
      className="character-manager"
      aria-label={hideLandscapeCreateHeading ? '创建角色' : undefined}
      aria-labelledby={
        hideLandscapeCreateHeading ? undefined : 'character-manager-heading'
      }
      data-character-presentation={presentation}
      data-testid="character-manager"
    >
      {!hideLandscapeCreateHeading ? (
        <div
          className={
            hideHeading
              ? 'character-manager-heading character-manager-heading-visually-hidden'
              : 'character-manager-heading'
          }
        >
          <div>
            <p className="eyebrow">角色定义</p>
            <h2 id="character-manager-heading">角色与表情</h2>
          </div>
          <div>
            <span>
              {snapshot
                ? `${characters.length} 个角色`
                : '尚未打开项目'}
            </span>
          </div>
        </div>
      ) : null}
      {view === 'list' && appearanceSwap && appearanceCharacter && appearanceSwap.snapshot === snapshot ? (
        <CharacterAppearanceSwapDialog key={appearanceSwap.characterId} snapshot={appearanceSwap.snapshot}
          character={appearanceCharacter} thumbnails={thumbnails} assets={imageAssets}
          initialShotId={appearanceSwap.shotId} initialLayerId={appearanceSwap.layerId}
          preferInstance={appearanceSwap.fromStage} wholeFallback={!!appearanceSwap.wholeFallback} returnFocusTo={appearanceSwap.returnFocusTo}
          onThumbnailError={markThumbnailError} onCancel={closeAppearanceSwap} onApply={confirmAppearanceSwap}
          onChooseProject={appearanceSwap.wholeFallback ? undefined : chooseAppearanceProject} />
      ) : null}
      {view === 'list' &&
      flaCharacterImportAttempt &&
      onCreateFlaCharacter &&
      onQueryFlaCharacterCreateStatus ? (
        <FlaCharacterImportFlow
          attempt={flaCharacterImportAttempt}
          onClose={onCloseFlaCharacterImport}
          onCommittingChange={onFlaCharacterCommitStateChange}
          onCreateCharacter={onCreateFlaCharacter}
          onCreateCharacterFromGraphic={onCreateCharacterFromGraphic}
          onQueryCharacterCreateStatus={onQueryFlaCharacterCreateStatus}
          onRecoveryCredentialChange={onFlaCharacterRecoveryCredentialChange}
          onOperationStateChange={onFlaCharacterOperationStateChange}
          onSafeExit={onSafeFlaCharacterExit}
          recoveryAction={flaCharacterRecoveryAction}
          recoveryBusy={flaCharacterRecoveryBusy}
          onCreatedCharacter={openImportedCharacter}
          snapshot={snapshot}
        />
      ) : null}
      <div
        className="character-workspace"
        data-project-revision={snapshot?.revision ?? 0}
      >
        {view === 'list' && !flaCharacterImportAttempt &&
        flaCharacterRecoveryRecord.kind === 'valid' &&
        flaCharacterRecoveryRecord.credential.projectRoot === snapshot?.projectRoot &&
        flaCharacterRecoveryRecord.credential.projectId === snapshot?.project.id ? (
          <FlaCharacterCreateRecoveryPanel
            credential={flaCharacterRecoveryRecord.credential}
            onOperationStateChange={onFlaCharacterOperationStateChange}
            onQuery={onQueryPendingFlaCharacterCreateStatus}
            onResolved={onResolvePendingFlaCharacterRecovery}
            onSafeExit={onSafeFlaCharacterExit}
          />
        ) : null}
        {view === 'list' && !flaCharacterImportAttempt &&
        flaCharacterRecoveryRecord.kind === 'invalid' ? (
          <FlaCharacterCreateRecoveryUnavailable />
        ) : null}
        {view !== 'legacy' && snapshot ? (
          <CharacterLibraryList
            key={libraryProjectKey}
            projectKey={libraryProjectKey}
            browseState={libraryBrowseState}
            characters={characters}
            hasCurrentShot={Boolean(currentShotId && project?.shots.some((shot) => shot.id === currentShotId))}
            onDragCharacter={(characterId, dataTransfer) => {
              const live = editorProjectStore.getSnapshot();
              const projectInstanceId = editorProjectStore.getProjectInstanceId();
              const shotId = shotStore.getCurrentShotId();
              if (live !== snapshot || !live || projectInstanceId === null || !shotId ||
                !live.project.characters.some(character => character.id === characterId)) return false;
              writeCharacterDrop(dataTransfer, characterId, { projectId: live.project.id,
                projectInstanceId, projectRevision: live.revision, shotId });
              return true;
            }}
            onPromote={(characterId) => {
              const current = editorProjectStore.getSnapshot();
              if (!current) return;
              try {
                editorProjectStore.updateProject(promoteGenesisActor(current.project, characterId), '将替身转为正式角色');
                setStatus('');
              } catch (error) {
                setStatus(describeError(error));
              }
            }}
            onReplaceAppearance={(characterId) => {
              const current = editorProjectStore.getSnapshot();
              const instanceId = editorProjectStore.getProjectInstanceId();
              if (!current || current !== snapshot || instanceId === null) return false;
              const character = current.project.characters.find(character => character.id === characterId);
              if (!character || !characterAppearanceSlots(character).length) {
                setStatus('此角色没有可直接兼容替换的图片部件。');
                return false;
              }
              const returnFocusTo = document.querySelector<HTMLElement>(`[data-character-id="${characterId}"]`);
              const attempt = { characterId, snapshot: current, instanceId, returnFocusTo,
                shotId: currentShotId, layerId: selectionStore.getSelectedLayerId() };
              appearanceSwapRef.current = attempt;
              setAppearanceSwap(attempt);
              return true;
            }}
            onDelete={(characterId) => {
              const target = characters.find((character) => character.id === characterId);
              if (!target) return;
              const identity = {
                projectRoot: snapshot?.projectRoot ?? null,
                projectId: snapshot?.project.id ?? null,
                instanceId: editorProjectStore.getProjectInstanceId(),
                characterId: target.id,
                name: target.name,
              };
              void (async () => {
                const confirmed = await requestConfirm({
                  title: '删除角色',
                  description: `确认删除角色“${target.name}”？被镜头或对白引用时会阻止删除。`,
                  confirmLabel: '删除角色',
                  danger: true,
                });
                if (!confirmed) return;
                const live = editorProjectStore.getSnapshot();
                if (
                  !live ||
                  identity.instanceId === null ||
                  live.projectRoot !== identity.projectRoot ||
                  live.project.id !== identity.projectId ||
                  editorProjectStore.getProjectInstanceId() !== identity.instanceId ||
                  live.project.characters.find(
                    (character) => character.id === identity.characterId,
                  )?.name !== identity.name
                ) {
                  setStatus('项目已变化，请重试。');
                  return;
                }
                mutate(() => characterStore.deleteCharacter(identity.characterId));
              })();
            }}
            onEdit={editLibraryCharacter}
            onPlace={(characterId) => {
              placeCharacterInCurrentShot({
                characterId,
                getCurrentCharacterId: () => characterId,
                defaultTransformPending: false,
                leaveAssembly: () => true,
                reportStatus: setStatus,
              });
            }}
            onPlaceWithOptions={(characterId) => {
              const expectedSnapshot = editorProjectStore.getSnapshot();
              const expectedShotId = shotStore.getCurrentShotId();
              const expectedProjectInstanceId = editorProjectStore.getProjectInstanceId();
              const target = expectedSnapshot?.project.shots.find(shot => shot.id === expectedShotId);
              const character = expectedSnapshot?.project.characters.find(row => row.id === characterId);
              if (!expectedSnapshot || !target || !character) { setStatus('请先选择镜头和角色。'); return false; }
              let draft = defaultCharacterPlacementDraft(expectedSnapshot.project, character);
              void (async () => {
                const confirmed = await requestConfirm({ title: `摆放 ${character.name}`, confirmLabel: '加入镜头',
                  description: <CharacterPlacementFields initial={draft} shot={target} onChange={next => { draft = next; }} /> });
                if (!confirmed) return;
                try {
                  placeCharacterInCurrentShot({ characterId, getCurrentCharacterId: () => characterId,
                    defaultTransformPending: false, leaveAssembly: () => true, reportStatus: setStatus,
                    expectedSnapshot, expectedShotId, expectedProjectInstanceId, placement: parseCharacterPlacementDraft(draft) });
                } catch (error) { setStatus(describeError(error)); }
              })();
              return true;
            }}
            onRename={(characterId, name) => {
              try {
                characterStore.renameCharacter(characterId, name);
                setStatus('');
              } catch (error) {
                throw new Error(describeError(error), { cause: error });
              }
            }}
            onSelect={setSelectedCharacterId}
            onThumbnailError={markThumbnailError}
            selectedId={previousLibraryProjectKeyRef.current === libraryProjectKey ? selectedCharacterId : (characters[0]?.id ?? null)}
            thumbnails={thumbnails}
            visible={view === 'list' && !adaptiveAssemblyActive}
          />
        ) : null}
        {view === 'legacy' ? (
          <CharacterList
            characters={characters}
            disabled={!snapshot}
            imageAssets={imageAssets}
            mode="legacy"
            compositeDraft={createAssemblySnapshot?.draft ?? null}
            onBeginCompositeCreate={beginCompositeCreation}
            onCommitCompositeCreate={commitCompositeCreation}
            onCancelCompositeCreate={cancelOwnedSession}
            onCompositeDraftChange={updateCompositeCreation}
            onCreate={createCharacter}
            onSelect={selectCharacter}
            onStartFlaCharacterImport={onStartFlaCharacterImport}
            onThumbnailError={markThumbnailError}
            presentation={presentation}
            selectedCharacterId={selectedCharacterId}
            showHeading={!hideHeading}
            thumbnails={thumbnails}
          />
        ) : view === 'create' ? (
          <CharacterList
            characters={characters}
            disabled={!snapshot}
            imageAssets={imageAssets}
            mode="create"
            onCreateGenesisActor={onCreateGenesisActor ? async (input) => {
              const projectInstance = editorProjectStore.getProjectInstanceId();
              const opener = genesisPresentation.current;
              await onCreateGenesisActor(input, (characterId) => {
                if (opener === null || genesisPresentation.current !== opener ||
                  editorProjectStore.getProjectInstanceId() !== projectInstance) return false;
                openImportedCharacter(characterId);
                return true; // The character workspace owns any assembly fallback notice.
              });
            } : undefined}
            compositeDraft={createAssemblySnapshot?.draft ?? null}
            modeSwitchTarget={modeSwitchTarget}
            onBack={() => {
              cancelOwnedSession();
              onViewChange('list');
            }}
            onBeginCompositeCreate={beginCompositeCreation}
            onCommitCompositeCreate={commitCompositeCreation}
            onCancelCompositeCreate={cancelOwnedSession}
            onCompositeDraftChange={updateCompositeCreation}
            onCreate={createCharacter}
            onSelect={selectCharacter}
            onStartFlaCharacterImport={onStartFlaCharacterImport}
            onThumbnailError={markThumbnailError}
            presentation={presentation}
            selectedCharacterId={selectedCharacterId}
            showHeading={!hideHeading}
            thumbnails={thumbnails}
          />
        ) : null}
        {view === 'legacy' || view === 'detail' || view === 'expression' ? (
          <CharacterEditor
          character={selectedCharacter}
          project={project ?? undefined}
          disabled={!snapshot}
          imageAssets={imageAssets}
          key={selectedDisplayCharacter?.id ?? 'empty'}
          onAddExpression={(name, assetId) => {
            if (!selectedCharacter) return false;
            const next = mutate(
              () =>
                characterStore.addExpression(selectedCharacter.id, {
                  name,
                  assetId,
                }),
            );
            if (next) showBindingReminder(next, [assetId]);
            return Boolean(next);
          }}
          onDeleteCharacter={() => {
            if (!selectedDisplayCharacter) return;
            const identity = {
              projectRoot: snapshot?.projectRoot ?? null,
              projectId: snapshot?.project.id ?? null,
              instanceId: editorProjectStore.getProjectInstanceId(),
              characterId: selectedDisplayCharacter.id,
              name: selectedDisplayCharacter.name,
            };
            void (async () => {
              const confirmed = await requestConfirm({
                title: '删除角色',
                description: `确认删除角色“${selectedDisplayCharacter.name}”？被镜头或对白引用时会阻止删除。`,
                confirmLabel: '删除角色',
                danger: true,
              });
              if (!confirmed) return;
              const live = editorProjectStore.getSnapshot();
              if (
                !live ||
                identity.instanceId === null ||
                live.projectRoot !== identity.projectRoot ||
                live.project.id !== identity.projectId ||
                editorProjectStore.getProjectInstanceId() !== identity.instanceId ||
                live.project.characters.find(
                  (character) => character.id === identity.characterId,
                )?.name !== identity.name
              ) {
                setStatus('项目已变化，请重试。');
                return;
              }
              const next = mutate(
                () => characterStore.deleteCharacter(identity.characterId),
              );
              if (next) {
                discardAssemblySession();
                setSelectedCharacterId(next.characters[0]?.id ?? null);
                onViewChange('list');
              }
            })();
          }}
          onRemoveExpression={(expressionId) => {
            if (!selectedCharacter) return;
            mutate(
              () =>
                characterStore.removeExpression(
                  selectedCharacter.id,
                  expressionId,
                ),
            );
          }}
          onRenameCharacter={(name) => {
            if (!selectedDisplayCharacter) return;
            mutate(
              () =>
                characterStore.renameCharacter(
                  selectedDisplayCharacter.id,
                  name,
                ),
            );
          }}
          onRenameExpression={(expressionId, name) => {
            if (!selectedCharacter) return false;
            return Boolean(mutate(
              () =>
                characterStore.renameExpression(
                  selectedCharacter.id,
                  expressionId,
                  name,
                ),
            ));
          }}
          onSetDefaultExpression={(expressionId) => {
            if (!selectedCharacter) return;
            mutate(
              () =>
                characterStore.setDefaultExpression(
                  selectedCharacter.id,
                  expressionId,
                ),
            );
          }}
          onSetExpressionAsset={(expressionId, assetId) => {
            if (!selectedCharacter) return;
            const next = mutate(
              () =>
                characterStore.setExpressionAsset(
                  selectedCharacter.id,
                  expressionId,
                  assetId,
                ),
            );
            if (next) showBindingReminder(next, [assetId]);
          }}
          onSetExpressionSource={(expressionId, source) => {
            if (selectedCharacter) mutate(() => characterStore.setExpressionVisualSource(selectedCharacter.id, expressionId, source));
          }}
          onAddGraphicExpression={(name, source) => {
            if (!selectedCharacter) return false;
            return Boolean(
              mutate(() =>
                characterStore.addExpression(selectedCharacter.id, {
                  name,
                  visualSource: source,
                }),
              ),
            );
          }}
          onSetTalkingAnimation={(animationId, playback) => {
            if (selectedCharacter) mutate(() => characterStore.setTalkingAnimation(selectedCharacter.id, animationId, playback));
          }}
          onSetExpressionTalkingAnimation={(expressionId, animationId, playback) => {
            if (selectedCharacter && !assemblyPending) mutate(() =>
              characterStore.setExpressionTalkingAnimation(selectedCharacter.id, expressionId, animationId, playback));
          }}
          onSetMouthSource={(source) => {
            if (selectedCharacter) mutate(() => characterStore.setMouthOpenVisualSource(selectedCharacter.id, source));
          }}
          onSetDefaultTransform={(scale, flipX) => {
            if (!selectedDisplayCharacter) return;
            mutate(
              () =>
                characterStore.setDefaultTransform(
                  selectedDisplayCharacter.id,
                  scale,
                  flipX,
                ),
            );
          }}
          onSetTalkingHeadMotionIntensityPercent={(intensityPercent) => {
            if (!selectedCharacter) return;
            mutate(() =>
              characterStore.setTalkingHeadMotionIntensityPercent(
                selectedCharacter.id,
                intensityPercent,
              ),
            );
          }}
          hasCurrentShot={Boolean(
            snapshot && currentShotId && project?.shots.some(
              (shot) => shot.id === currentShotId,
            ),
          )}
          onPlaceInCurrentShot={(defaultTransformPending) => {
            const targetCharacterId = selectedCharacterId;
            const expectedShotId = shotStore.getCurrentShotId();
            const expectedProjectInstanceId = editorProjectStore.getProjectInstanceId();
            const finish = (placed: boolean): void => {
              if (placed && floatEnabled && floatTarget && view === 'detail') {
                onViewChange('list');
                onCloseDrawer();
              }
            };
            const place = (
              lockedShotId?: string | null,
              lockedProjectInstanceId?: number | null,
            ): void => {
              const placed = placeCharacterInCurrentShot({
                characterId: targetCharacterId,
                getCurrentCharacterId: () => selectedCharacterIdRef.current,
                defaultTransformPending,
                leaveAssembly: () => true,
                reportStatus: setStatus,
                ...(lockedShotId !== undefined ? { expectedShotId: lockedShotId } : {}),
                ...(lockedProjectInstanceId !== undefined
                  ? { expectedProjectInstanceId: lockedProjectInstanceId }
                  : {}),
              });
              if (placed && editAssemblySnapshot) discardAssemblySession();
              finish(placed);
            };
            if (editAssemblySnapshot && assemblyPending) {
              const target = assemblySessionTarget();
              void (async () => {
                if (!(await confirmAssemblyDiscard())) return;
                if (!isSameAssemblyTarget(target)) {
                  setStatus('组装草稿已变化，请重新确认加入镜头。');
                  return;
                }
                const liveSnapshot = editorProjectStore.getSnapshot();
                if (
                  expectedProjectInstanceId === null ||
                  editorProjectStore.getProjectInstanceId() !== expectedProjectInstanceId ||
                  !expectedShotId ||
                  shotStore.getCurrentShotId() !== expectedShotId ||
                  !liveSnapshot?.project.shots.some((shot) => shot.id === expectedShotId) ||
                  selectedCharacterIdRef.current !== targetCharacterId
                ) {
                  setStatus('当前镜头或角色已变化，未加入镜头，请重新确认。');
                  return;
                }
                place(expectedShotId, expectedProjectInstanceId);
              })();
              return;
            }
            place();
          }}
          onSetMouthOpenAsset={(assetId) => {
            if (!selectedCharacter) return;
            mutate(
              () =>
                characterStore.setMouthOpenAsset(
                  selectedCharacter.id,
                  assetId,
                ),
            );
          }}
          status={status}
          floatEnabled={floatEnabled}
          projectSnapshot={snapshot ?? undefined}
          assemblySession={editAssemblySnapshot && !isAdaptivePartsAssemblySnapshot(editAssemblySnapshot) ? editAssemblySnapshot : undefined}
          assemblyPending={assemblyPending}
          assemblyDraft={assemblyDraft}
          assemblyEditTarget={
            editAssemblySnapshot && !isAdaptivePartsAssemblySnapshot(editAssemblySnapshot)
              ? editAssemblySnapshot.editTarget
              : 'face'
          }
          onSelectAssemblyEditTarget={(target) => {
            if (!editAssemblySnapshot) return;
            characterAssemblySessionStore.setEditTarget(
              target,
              editAssemblySnapshot.sessionId,
              editAssemblySnapshot.generation,
            );
          }}
          onOpenAssembly={openAssembly}
          onLeaveAssembly={leaveAssemblyAsync}
          onSetAssemblyHeadAsset={(assetId) => {
            const currentHead = assemblyDraft?.head;
            const head: CharacterHead | null = assetId
              ? currentHead
                ? { ...currentHead, assetId }
                : {
                    assetId,
                    placement: {
                      offsetX: 0,
                      offsetY: 0,
                      scale: 1,
                      rotationDeg: 0,
                      flipX: false,
                    },
                    pivot: { x: 0, y: 0 },
                  }
              : null;
            updateAssembly({ head });
          }}
          onSetAssemblyBodyAsset={(assetId) =>
            updateAssembly({ bodyAssetId: assetId })
          }
          onSetAssemblyMouthAsset={(assetId) =>
            updateAssembly({ mouthOpenAssetId: assetId })
          }
          onSetAssemblyMouthSource={source => updateAssembly(source?.kind === 'fla-graphic' ? { mouthOpenVisualSource: source, mouthOpenAssetId: null } : { mouthOpenAssetId: source?.assetId ?? null, mouthOpenVisualSource: null })}
          onThumbnailError={markThumbnailError}
          presentation={presentation}
          thumbnails={thumbnails}
          view={
            view === 'legacy'
              ? 'full'
              : view === 'expression'
                ? 'expression'
                : 'detail'
          }
          warnings={warnings}
          onBackToDetail={() => onViewChange('detail')}
          onBackToList={() => {
            if (editAssemblySnapshot && assemblyPending) {
              const target = assemblySessionTarget();
              void (async () => {
                if (!(await confirmAssemblyDiscard()) || !isSameAssemblyTarget(target)) return;
                discardAssemblySession();
                onViewChange('list');
              })();
              return;
            }
            if (editAssemblySnapshot) discardAssemblySession();
            onViewChange('list');
          }}
          onCloseDrawer={requestCloseDrawer}
          onOpenExpressions={() => onViewChange('expression')}
          />
        ) : null}
      </div>
      {snapshot && selectedDisplayCharacter && (view === 'legacy' || view === 'detail' || view === 'expression') ? (
        <CharacterActionLibrary snapshot={snapshot} characterId={selectedDisplayCharacter.id} />
      ) : null}
      {bindingReminderCount !== null ? (
        <output
          aria-atomic="true"
          aria-live="polite"
          className="character-binding-reminder"
          data-testid="character-binding-reminder"
          role="status"
        >
          ⓘ {bindingReminderCount} 个已有图层仍是普通图片
        </output>
      ) : null}
      {status ? (
        <output aria-live="polite" className="character-manager-status">{status}</output>
      ) : null}
      {confirmDialog}
    </section>
  );
}
