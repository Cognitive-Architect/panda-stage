import * as Menu from '@radix-ui/react-dropdown-menu';
import type { CreateGenesisActor } from '../features/characters/createGenesisActor';
import {
  useEffect,
  useImperativeHandle,
  type Ref,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import type { EditorProjectSnapshot } from '../stores/EditorProjectStore';
import { characterAssemblySessionStore } from '../stores/characterAssemblySessionStore';
import { AssetLibrary } from '../features/assets/AssetLibrary';
import type { AssetWorkspaceView } from '../features/assets/AssetLibrary';
import { CharacterManager } from '../features/characters/CharacterManager';
import type { CharacterLibraryBrowseState } from '../features/characters/CharacterLibraryList';
import {
  startFlaCharacterImport,
  type CreateFlaCharacter,
  type FlaCharacterCreateOperationState,
  type FlaCharacterImportAttempt,
  type QueryFlaCharacterCreateStatus,
} from '../features/fla-import/FlaCharacterImportFlow';
import {
  formatFlaGraphicSkippedSummary,
  type CreateAdaptiveCharacterFromGraphic,
  type CreateAdaptiveCharacterFromGraphicResult,
} from '../features/fla-import/createAdaptiveCharacterFromGraphic';
import type { ImportFlaGraphicInstance } from '../features/fla-import/fla-graphic-instance-import';
import type {
  PendingFlaCharacterCreateCredential,
  PendingFlaCharacterCreateRecord,
} from '../features/fla-import/fla-character-create-recovery';
import type {
  FlaCharacterCreateOutcome,
  FlaCharacterCreateStatusResponse,
} from '../../shared/fla-character-create-api';
import type {
  AdaptivePartsAssemblyActionsRef,
  CharacterWorkspaceView,
} from '../features/characters/CharacterManager';
import {
  ASSEMBLY_DISCARD_CONFIRM_MESSAGE,
  hasPendingCharacterAssemblyEdit,
  resolveAssemblyExitDecision,
} from '../features/characters/characterAssemblyPreview';
import { ShotManager } from '../features/shots/ShotManager';
import type {
  ShotEditorPresentation,
  ShotWorkspaceView,
} from '../features/shots/ShotManager';
import {
  ArrowLeft,
  Clapperboard,
  ChevronDown,
  CirclePlus,
  FileArchive,
  FolderInput,
  Images,
  LayoutTemplate,
  Plus,
  Smile,
  Upload,
  WandSparkles,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { DecorativeIcon } from '../ui';

export type ResourceActivity = 'shots' | 'assets' | 'characters';

export type ResourceActivityPresentation = 'default' | 'landscape';

export interface ResourceCommands {
  openAssetLibrary?(): void;
  importAssets(kind: 'files' | 'fla' | 'project'): void;
  openActionLibrary(): void;
  openCharacterAppearance(target: { shotId: string; layerId: string; characterId: string }): void;
}

export interface ResourceActivityDockProps {
  commandsRef?: Ref<ResourceCommands>;
  onPreviewDraft?: (project: EditorProjectSnapshot['project'], startMs?: number) => void;
  snapshot: EditorProjectSnapshot;
  /** Force the existing resource owner into the landscape drawer contract. */
  compact?: boolean;
  /** Re-slot the same owners into the persistent landscape rail + drawer. */
  presentation?: ResourceActivityPresentation;
  /** Optional controlled drawer state for a portrait Canvas-context surface. */
  drawerOpen?: boolean;
  docked?: boolean;
  onDrawerOpenChange?(open: boolean): void;
  /** Optional portrait workspace request; the resource owner remains single. */
  activeActivity?: ResourceActivity;
  onActiveActivityChange?(activity: ResourceActivity): void;
  /** The workbench panel hosting this dock is visible (not closed/folded). */
  panelVisible?: boolean;
  /** The formal editor playback owner is preparing or playing. */
  playbackActive?: boolean;
  adaptivePartsActionsRef?: AdaptivePartsAssemblyActionsRef;
  onCreateFlaCharacter?: CreateFlaCharacter;
  onCreateGenesisActor?: CreateGenesisActor;
  onCreateCharacterFromGraphic?: CreateAdaptiveCharacterFromGraphic;
  onImportGraphicInstance?: ImportFlaGraphicInstance;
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
  flaCharacterRecoveryAction?: React.JSX.Element | null;
  flaCharacterRecoveryBusy?: boolean;
  onFlaCharacterImportStart?(): void;
  onFlaCharacterCommitStateChange?(committing: boolean): void;
  /** Hide redundant section labels only for portrait resource surfaces. */
  hideSectionLabels?: boolean;
}

const ACTIVITIES: readonly {
  id: ResourceActivity;
  label: string;
  icon: LucideIcon;
}[] = [
  { id: 'shots', label: '镜头', icon: Clapperboard },
  { id: 'assets', label: '素材', icon: Images },
  { id: 'characters', label: '角色', icon: Smile },
];

export function isNarrowViewport(): boolean {
  if (typeof window === 'undefined' || !window.matchMedia) return false;
  return window.matchMedia('(max-width: 1100px)').matches;
}

export type NarrowViewportMode = 'auto' | 'compact' | 'expanded';

export function useNarrowViewport(
  mode: NarrowViewportMode = 'auto',
): boolean {
  const [narrow, setNarrow] = useState(() =>
    mode === 'compact' ? true : mode === 'expanded' ? false : isNarrowViewport(),
  );

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    if (mode === 'compact') {
      setNarrow(true);
      return undefined;
    }
    if (mode === 'expanded') {
      setNarrow(false);
      return undefined;
    }
    const media = window.matchMedia('(max-width: 1100px)');
    const update = (): void => setNarrow(media.matches);
    update();
    media.addEventListener?.('change', update);
    media.addListener?.(update);
    return () => {
      media.removeEventListener?.('change', update);
      media.removeListener?.(update);
    };
  }, [mode]);

  return mode === 'compact' ? true : mode === 'expanded' ? false : narrow;
}

export function ResourceActivityDock({
  commandsRef,
  onPreviewDraft,
  snapshot,
  compact,
  presentation = 'default',
  drawerOpen: requestedDrawerOpen,
  docked = false,
  onDrawerOpenChange,
  activeActivity: requestedActivity,
  onActiveActivityChange,
  panelVisible = true,
  playbackActive = false,
  adaptivePartsActionsRef,
  onCreateFlaCharacter,
  onCreateGenesisActor,
  onCreateCharacterFromGraphic,
  onImportGraphicInstance,
  onQueryFlaCharacterCreateStatus,
  flaCharacterRecoveryRecord,
  onQueryPendingFlaCharacterCreateStatus,
  onResolvePendingFlaCharacterRecovery,
  onFlaCharacterRecoveryCredentialChange,
  onFlaCharacterOperationStateChange,
  onSafeFlaCharacterExit,
  flaCharacterRecoveryAction,
  flaCharacterRecoveryBusy,
  onFlaCharacterImportStart,
  onFlaCharacterCommitStateChange,
  hideSectionLabels = false,
}: ResourceActivityDockProps): React.JSX.Element {
  const landscapePresentation = presentation === 'landscape';
  const [internalActivity, setInternalActivity] =
    useState<ResourceActivity>(docked ? 'assets' : 'shots');
  const activeActivity = requestedActivity ?? internalActivity;
  const previousActivity = useRef(activeActivity);
  const characterLibraryBrowseState = useRef<CharacterLibraryBrowseState | null>(null);
  const approvedPendingExit = useRef(false);
  const [shotView, setShotView] = useState<ShotWorkspaceView>('list');
  // The Shot workspace is mounted on first visit and then kept alive (hidden)
  // while another activity shows, so the auto-scene script/config/preview-shot
  // draft survives an activity switch. Return/取消 still unmounts it.
  const [shotsMounted, setShotsMounted] = useState(
    activeActivity === 'shots',
  );
  useEffect(() => {
    if (activeActivity === 'shots') setShotsMounted(true);
  }, [activeActivity]);
  const [assetView, setAssetView] =
    useState<AssetWorkspaceView>('browser');
  const [appearanceLaunch, setAppearanceLaunch] = useState<{ shotId: string; layerId: string; characterId: string }>();
  const [characterView, setCharacterView] =
    useState<CharacterWorkspaceView>('list');
  const [flaCharacterImportAttempt, setFlaCharacterImportAttempt] =
    useState<FlaCharacterImportAttempt | null>(null);
  const flaCharacterImportAttemptRef = useRef(flaCharacterImportAttempt);
  flaCharacterImportAttemptRef.current = flaCharacterImportAttempt;
  const [flaCharacterImportCommitting, setFlaCharacterImportCommitting] =
    useState(false);
  const flaCharacterImportCommittingRef = useRef(false);
  const [characterCreateModeSwitchTarget, setCharacterCreateModeSwitchTarget] =
    useState<HTMLDivElement | null>(null);
  const [assetImportRequest, setAssetImportRequest] = useState(0);
  const [assetFlaReviewRequest, setAssetFlaReviewRequest] = useState(0);
  const [assetCrossProjectImportRequest, setAssetCrossProjectImportRequest] =
    useState(0);
  const [assetReviewCloseRequest, setAssetReviewCloseRequest] = useState(0);
  const [shotInlineCreateRequest, setShotInlineCreateRequest] = useState(0);
  const [shotTemplateCreateRequest, setShotTemplateCreateRequest] = useState(0);
  const [pendingExternalAdaptiveCharacter, setPendingExternalAdaptiveCharacter] = useState<{
    readonly characterId: string;
    readonly notice?: string;
    readonly nonce: number;
  } | null>(null);
  const externalAdaptiveNonceRef = useRef(0);
  const narrow = useNarrowViewport(
    compact === undefined ? 'auto' : compact ? 'compact' : 'expanded',
  );
  const [internalDrawerOpen, setInternalDrawerOpen] = useState(() => !narrow);
  const drawerOpen = requestedDrawerOpen ?? internalDrawerOpen;
  const surfaceOpen = drawerOpen;
  const previousRequestedDrawerOpen = useRef(requestedDrawerOpen);

  const confirmLeavingCharacterActivity = (): boolean => {
    if (activeActivity !== 'characters' || !snapshot) return true;
    const session = characterAssemblySessionStore.getSnapshot();
    const hasPendingEdit = Boolean(
      session &&
        session.projectRoot === snapshot.projectRoot &&
        hasPendingCharacterAssemblyEdit(snapshot.project, session),
    );
    if (!hasPendingEdit) return true;
    const decision = resolveAssemblyExitDecision(
      true,
      window.confirm(ASSEMBLY_DISCARD_CONFIRM_MESSAGE),
    );
    if (decision === 'stay') return false;
    approvedPendingExit.current = true;
    return true;
  };

  const setDrawerOpen = (open: boolean): boolean => {
    if (!open && (flaCharacterImportCommittingRef.current || !confirmLeavingCharacterActivity())) {
      return false;
    }
    if (requestedDrawerOpen === undefined) {
      setInternalDrawerOpen(open);
    }
    onDrawerOpenChange?.(open);
    return true;
  };
  const setDrawerOpenRef = useRef(setDrawerOpen);
  setDrawerOpenRef.current = setDrawerOpen;
  const setFlaCharacterCommitState = (committing: boolean): void => {
    flaCharacterImportCommittingRef.current = committing;
    setFlaCharacterImportCommitting(committing);
    onFlaCharacterCommitStateChange?.(committing);
  };
  const closeFlaCharacterImport = (): void => {
    if (flaCharacterImportCommittingRef.current) return;
    setFlaCharacterImportAttempt(null);
    setFlaCharacterCommitState(false);
  };
  const handleGraphicCharacterCreated = (
    result: Extract<CreateAdaptiveCharacterFromGraphicResult, { ok: true }>,
  ): void => {
    const notice = formatFlaGraphicSkippedSummary(
      result.partCount,
      result.skipped,
      result.warnings,
      {
        autoPlacedCount: result.autoPlacedCount,
        authorPosePlacedCount: result.authorPosePlacedCount,
        savedLayoutPlacedCount: result.savedLayoutPlacedCount,
        availableSavedLayoutCount: result.availableSavedLayoutCount,
        autoPlacedOrigin: result.autoPlacedOrigin,
      },
    );
    setPendingExternalAdaptiveCharacter({
      characterId: result.characterId,
      ...(notice ? { notice } : {}),
      nonce: ++externalAdaptiveNonceRef.current,
    });
    setCharacterView('list');
    if (requestedActivity === undefined) {
      setInternalActivity('characters');
    } else {
      onActiveActivityChange?.('characters');
    }
    if (!drawerOpen) {
      setDrawerOpen(true);
    }
  };
  /**
   * Issue #1031 / CHAR-UNI-01 F01: the unified Create entry is the single FLA
   * character entry. It forwards straight into the existing import flow and
   * returns the workspace to the list view that owns that flow.
   */
  const startCharacterImportFromCreate = (): void => {
    onFlaCharacterImportStart?.();
    setFlaCharacterImportAttempt(startFlaCharacterImport());
    setCharacterView('list');
  };

  useEffect(() => {
    const wasDrawerOpenControlled =
      previousRequestedDrawerOpen.current !== undefined;
    previousRequestedDrawerOpen.current = requestedDrawerOpen;
    // Returning from a temporarily forced-open assembly must preserve the
    // drawer state the user had before the shell took control.
    if (wasDrawerOpenControlled && requestedDrawerOpen === undefined) return;
    if (requestedDrawerOpen === undefined) {
      const nextOpen = !narrow;
      const session = characterAssemblySessionStore.getSnapshot();
      const keepOpenForPendingAssembly = Boolean(
        !nextOpen &&
          activeActivity === 'characters' &&
          snapshot &&
          session &&
          session.projectRoot === snapshot.projectRoot &&
          hasPendingCharacterAssemblyEdit(snapshot.project, session),
      );
      const keepOpenForFlaCharacterImport = Boolean(
        activeActivity === 'characters' &&
          flaCharacterImportAttemptRef.current,
      );
      if (!keepOpenForPendingAssembly && !keepOpenForFlaCharacterImport) {
        setInternalDrawerOpen(nextOpen);
      }
    }
  }, [
    narrow,
    requestedDrawerOpen,
    snapshot.project.id,
    snapshot.projectRoot,
  ]);

  useLayoutEffect(() => {
    const previous = previousActivity.current;
    if (activeActivity === previous) return;
    if (flaCharacterImportCommittingRef.current) {
      if (requestedActivity === undefined) {
        setInternalActivity(previous);
      } else {
        onActiveActivityChange?.(previous);
      }
      return;
    }

    if (previous === 'characters' && activeActivity !== 'characters') {
      const session = characterAssemblySessionStore.getSnapshot();
      const hasPendingEdit = Boolean(
        snapshot &&
          session &&
          session.projectRoot === snapshot.projectRoot &&
          hasPendingCharacterAssemblyEdit(snapshot.project, session),
      );
      if (hasPendingEdit && !approvedPendingExit.current) {
        const decision = resolveAssemblyExitDecision(
          true,
          window.confirm(ASSEMBLY_DISCARD_CONFIRM_MESSAGE),
        );
        if (decision === 'stay') {
          if (requestedActivity === undefined) {
            setInternalActivity(previous);
          } else {
            onActiveActivityChange?.(previous);
          }
          return;
        }
        approvedPendingExit.current = true;
      }
    } else {
      approvedPendingExit.current = false;
    }

    previousActivity.current = activeActivity;
  }, [
    activeActivity,
    flaCharacterImportCommitting,
    onActiveActivityChange,
    requestedActivity,
    snapshot.project.id,
    snapshot.projectRoot,
  ]);

  useEffect(() => {
    if (!narrow) return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        if (flaCharacterImportCommittingRef.current) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        setDrawerOpenRef.current(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [narrow]);

  useEffect(() => {
    if (
      (!drawerOpen || activeActivity !== 'characters') &&
      !flaCharacterImportCommittingRef.current
    ) {
      setFlaCharacterImportAttempt(null);
    }
  }, [activeActivity, drawerOpen, flaCharacterImportCommitting]);

  useEffect(() => {
    if (activeActivity === 'characters' && drawerOpen) return;
    const session = characterAssemblySessionStore.getSnapshot();
    const hasPendingEdit = Boolean(
      session &&
        session.projectRoot === snapshot.projectRoot &&
        hasPendingCharacterAssemblyEdit(snapshot.project, session),
    );
    if (hasPendingEdit && !approvedPendingExit.current) return;
    characterAssemblySessionStore.getActiveSessionHandle()?.cancel();
    approvedPendingExit.current = false;
  }, [activeActivity, drawerOpen, snapshot.project, snapshot.projectRoot]);

  const activeLabel =
    landscapePresentation && activeActivity === 'assets'
      ? '素材库'
      : ACTIVITIES.find((activity) => activity.id === activeActivity)?.label ??
        '资源';
  const hideAssetBrowserHeading =
    activeActivity === 'assets' && assetView === 'browser';
  const hideLocalActivityTabs =
    landscapePresentation ||
    (hideSectionLabels &&
      (activeActivity === 'shots' || activeActivity === 'assets'));
  const hidePortraitAssetsChrome =
    hideSectionLabels && activeActivity === 'assets';
  const showPortraitAssetActionGroup =
    hidePortraitAssetsChrome && assetView === 'browser';
  const showLandscapeAssetActionGroup =
    (landscapePresentation || docked) &&
    activeActivity === 'assets' &&
    assetView === 'browser';
  const hideLandscapeCharacterPrimaryAction =
    landscapePresentation &&
    activeActivity === 'characters' &&
    (characterView === 'detail' || characterView === 'expression');
  const collapseLandscapeCharacterDetailHeader =
    landscapePresentation &&
    activeActivity === 'characters' &&
    (characterView === 'detail' || characterView === 'expression');
  const showLandscapeCharacterListHeader =
    landscapePresentation &&
    activeActivity === 'characters' &&
    !collapseLandscapeCharacterDetailHeader;
  const useDirectLandscapeShotWorkspaceLabel =
    landscapePresentation &&
    activeActivity === 'shots';
  const landscapeShotHeaderLayout = useDirectLandscapeShotWorkspaceLabel
    ? shotView === 'list'
      ? 'shot-list-landscape'
      : 'shot-create-landscape'
    : undefined;
  const useDirectCharacterWorkspaceLabel =
    landscapePresentation &&
    activeActivity === 'characters' &&
    (characterView === 'list' || characterView === 'create');
  const showCreateIcon =
    (activeActivity === 'shots' && shotView === 'list') ||
    (activeActivity === 'characters' && characterView === 'list');
  const showLandscapeCharacterEntryActions =
    landscapePresentation &&
    activeActivity === 'characters' &&
    characterView === 'list';
  const showCharacterCreateModeSelector =
    landscapePresentation &&
    activeActivity === 'characters' &&
    characterView === 'create';
  const hidePortraitShotChrome =
    hideSectionLabels && activeActivity === 'shots' && !landscapePresentation;
  const shotEditorPresentation: ShotEditorPresentation =
    hidePortraitShotChrome ? 'portrait' : 'default';

  const startImport = (kind: 'files' | 'fla' | 'project') => {
    if (flaCharacterImportCommittingRef.current) return;
    if (kind === 'files') setAssetImportRequest(value => value + 1);
    else if (kind === 'fla') setAssetFlaReviewRequest(value => value + 1);
    else setAssetCrossProjectImportRequest(value => value + 1);
  };

  const primaryAction =
    activeActivity === 'shots'
      ? shotView !== 'list'
        ? {
            label: shotView === 'auto-scene' ? '暂挂草稿并返回镜头列表' : '返回镜头列表',
            onClick: () => setShotView('list'),
          }
        : {
            label: '新建镜头',
            onClick: () => {
              if (docked) {
                setShotInlineCreateRequest((token) => token + 1);
              } else {
                setShotView('create');
              }
            },
          }
      : activeActivity === 'assets'
        ? assetView === 'details'
          ? {
              label: '返回素材库',
              onClick: () => setAssetView('browser'),
            }
          : {
              label: '导入素材',
              onClick: () => startImport('files'),
            }
        : characterView === 'create'
          ? {
              label: '返回角色列表',
              onClick: () => setCharacterView('list'),
            }
          : {
              label: '新建角色',
              onClick: () => setCharacterView('create'),
            };

  const selectActivity = (activity: ResourceActivity): void => {
    if (flaCharacterImportCommittingRef.current) return;
    if (
      activity !== activeActivity &&
      !confirmLeavingCharacterActivity()
    ) {
      return;
    }
    if (!docked && narrow && drawerOpen && activity === activeActivity) {
      setDrawerOpen(false);
      return;
    }
    if (activity !== 'characters') setFlaCharacterImportAttempt(null);
    setInternalActivity(activity);
    onActiveActivityChange?.(activity);
    setDrawerOpen(true);
  };

  const [actionLibraryRequest, setActionLibraryRequest] = useState(0);
  useImperativeHandle(commandsRef, () => ({
    openAssetLibrary() {
      if (flaCharacterImportCommittingRef.current ||
        (activeActivity !== 'assets' && !confirmLeavingCharacterActivity())) return;
      setInternalActivity('assets');
      onActiveActivityChange?.('assets');
      setAssetView('browser');
      setDrawerOpen(true);
    },
    openCharacterAppearance(target) {
      if (flaCharacterImportCommittingRef.current || !confirmLeavingCharacterActivity()) return;
      setInternalActivity('characters');
      onActiveActivityChange?.('characters');
      setCharacterView('list');
      setDrawerOpen(true);
      setAppearanceLaunch(target);
    },
    openActionLibrary() {
      if (flaCharacterImportCommittingRef.current ||
        (activeActivity !== 'assets' && !confirmLeavingCharacterActivity())) return;
      setInternalActivity('assets');
      onActiveActivityChange?.('assets');
      setAssetView('browser');
      setDrawerOpen(true);
      setActionLibraryRequest((value) => value + 1);
    },
    importAssets(kind) {
      if (flaCharacterImportCommittingRef.current) return;
      if (activeActivity !== 'assets' && !confirmLeavingCharacterActivity()) return;
      if (activeActivity !== 'assets') {
        setInternalActivity('assets');
        onActiveActivityChange?.('assets');
      }
      if (!docked) setAssetView('browser');
      startImport(kind);
    },
  }));

  return (
    <section
      aria-label={
        hidePortraitShotChrome ||
        collapseLandscapeCharacterDetailHeader ||
        useDirectLandscapeShotWorkspaceLabel ||
        useDirectCharacterWorkspaceLabel ||
        hideAssetBrowserHeading
          ? activeLabel
          : undefined
      }
      aria-labelledby={
        hidePortraitShotChrome ||
        collapseLandscapeCharacterDetailHeader ||
        useDirectLandscapeShotWorkspaceLabel ||
        useDirectCharacterWorkspaceLabel ||
        hideAssetBrowserHeading
          ? undefined
          : 'resource-activity-heading'
      }
      className={`resource-activity-dock${surfaceOpen ? ' resource-activity-dock-open' : ''}${landscapePresentation ? ' resource-activity-dock-landscape' : ''}`}
      data-resource-drawer-open={drawerOpen}
      data-resource-mode={narrow ? 'narrow' : 'wide'}
      data-resource-presentation={presentation}
      data-resource-docked={docked}
      data-resource-shot-view={activeActivity === 'shots' ? shotView : undefined}
      data-active-activity={activeActivity}
      data-testid="resource-activity-dock"
    >
      {landscapePresentation ? (
        <nav
          aria-label="资源"
          className="resource-activity-rail"
          data-testid="resource-activity-rail"
        >
          {ACTIVITIES.map((activity) => {
            const active = activity.id === activeActivity;
            return (
              <button
                aria-controls="resource-activity-drawer"
                aria-expanded={active && drawerOpen}
                aria-label={`${active && drawerOpen ? '关闭' : '打开'}${activity.label}抽屉`}
                aria-pressed={active}
                className={active ? 'resource-activity-rail-active' : ''}
                disabled={flaCharacterImportCommitting}
                data-activity={activity.id}
                data-testid={`resource-activity-rail-${activity.id}`}
                onClick={() => selectActivity(activity.id)}
                type="button"
              >
                <DecorativeIcon icon={activity.icon} size={20} />
                <strong>{activity.label}</strong>
              </button>
            );
          })}
        </nav>
      ) : docked ? null : (
        <button
          aria-controls="resource-activity-drawer"
          aria-expanded={drawerOpen}
          aria-label={drawerOpen ? '收起资源工作区' : '打开资源工作区'}
          className="resource-workspace-handle"
          disabled={flaCharacterImportCommitting}
          data-testid="resource-workspace-handle"
          onClick={() => setDrawerOpen(!drawerOpen)}
          type="button"
        >
          <span>{drawerOpen ? '‹' : '›'}</span>
          <strong>资源</strong>
        </button>
      )}
      <div
        className="resource-activity-surface"
        data-testid="resource-activity-drawer"
        id="resource-activity-drawer"
      >
        {docked && activeActivity === 'shots' ? (
          <div className="workbench-resource-bar workbench-shot-bar">
            <nav className="workbench-resource-views" aria-label="编辑资源活动" data-testid="resource-activity-tabs">
              {ACTIVITIES.map(activity => <button type="button" key={activity.id} data-activity={activity.id}
                aria-pressed={activeActivity === activity.id} onClick={() => selectActivity(activity.id)}>{activity.label}</button>)}
            </nav>
            <button type="button" aria-label={primaryAction.label} title={primaryAction.label}
              data-testid="resource-primary-action" onClick={primaryAction.onClick}>
              <DecorativeIcon icon={shotView === 'list' ? CirclePlus : ArrowLeft} size={16} />
            </button>
            {shotView === 'list' ? <button type="button" aria-label="从模板新建镜头" title="从模板新建镜头"
              data-testid="resource-shot-from-template" disabled={flaCharacterImportCommitting}
              onClick={() => {
                if (!flaCharacterImportCommittingRef.current) {
                  setShotTemplateCreateRequest((token) => token + 1);
                }
              }}>
              <DecorativeIcon icon={LayoutTemplate} size={16} />
            </button> : null}
            {shotView === 'list' ? <button type="button" aria-label="快速创作" title="快速创作"
              data-testid="resource-shot-auto-scene" onClick={() => setShotView('auto-scene')}>
              <DecorativeIcon icon={WandSparkles} size={16} />
            </button> : null}
          </div>
        ) : docked && activeActivity === 'assets' ? (
          <div className="workbench-resource-bar">
            <nav className="workbench-resource-views" aria-label="编辑资源活动" data-testid="resource-activity-tabs">
              {ACTIVITIES.map(activity => <button type="button" key={activity.id} data-activity={activity.id}
                aria-pressed={activeActivity === activity.id} onClick={() => selectActivity(activity.id)}>{activity.label}</button>)}
            </nav>
            {assetView === 'browser' && <><button type="button" aria-label="导入素材" title="导入素材" data-testid="resource-primary-action" onClick={() => startImport('files')}>
              <DecorativeIcon icon={Plus} size={15} />
            </button>
            <Menu.Root>
              <Menu.Trigger asChild>
                <button type="button" aria-label="导入方式" title="导入方式" data-testid="resource-asset-import-menu">
                  <DecorativeIcon icon={ChevronDown} size={15} />
                </button>
              </Menu.Trigger>
              <Menu.Portal>
                <Menu.Content className="workbench-menu" align="end" sideOffset={4}>
                  <Menu.Item data-testid="resource-asset-import-fla" onSelect={() => startImport('fla')}>导入 FLA / XFL</Menu.Item>
                  <Menu.Item data-testid="resource-asset-import-project" onSelect={() => startImport('project')}>从其他工程导入</Menu.Item>
                </Menu.Content>
              </Menu.Portal>
            </Menu.Root></>}
          </div>
        ) : !collapseLandscapeCharacterDetailHeader ? (
          <div className="resource-activity-header">
          <div
            className="resource-activity-heading"
            data-resource-header-layout={
              showLandscapeCharacterListHeader
                ? 'character-list-landscape'
                : landscapeShotHeaderLayout
                  ? landscapeShotHeaderLayout
                  : undefined
            }
          >
            {hidePortraitShotChrome ||
            hideAssetBrowserHeading ||
            useDirectLandscapeShotWorkspaceLabel ||
            useDirectCharacterWorkspaceLabel ? null : (
              <div>
                {hideSectionLabels || landscapePresentation ? (
                  <h2 id="resource-activity-heading">{activeLabel}</h2>
                ) : (
                  <h2 id="resource-activity-heading">{activeLabel}工作区</h2>
                )}
              </div>
            )}
            <div
              className="resource-activity-header-actions"
              data-resource-action-group={
                showLandscapeAssetActionGroup
                  ? 'asset-browser-landscape'
                  : hideLandscapeCharacterPrimaryAction
                      ? 'character-detail-landscape'
                      : showLandscapeCharacterListHeader
                        ? 'character-list-landscape'
                      : landscapeShotHeaderLayout
                        ? landscapeShotHeaderLayout
                        : showPortraitAssetActionGroup
                          ? 'asset-browser-portrait'
                          : undefined
              }
            >
              {showCharacterCreateModeSelector ? (
                <div
                  className="character-create-mode-switch-slot"
                  data-testid="character-create-mode-switch-slot"
                  ref={setCharacterCreateModeSwitchTarget}
                />
              ) : hideLandscapeCharacterPrimaryAction ? null : (
                  <button
                    className={showLandscapeCharacterEntryActions
                      ? 'resource-activity-character-entry'
                      : 'resource-activity-primary-action'}
                    data-resource-action={`${activeActivity}-${assetView === 'details' ? 'back' : primaryAction.label}`}
                    data-resource-action-layout={
                      showLandscapeAssetActionGroup
                        ? 'asset-browser-landscape'
                        : showPortraitAssetActionGroup
                          ? 'asset-browser'
                          : undefined
                    }
                    data-testid="resource-primary-action"
                    disabled={flaCharacterImportCommitting}
                    onClick={() => {
                      if (!flaCharacterImportCommittingRef.current) {
                        primaryAction.onClick();
                      }
                    }}
                    type="button"
                  >
                    {showLandscapeCharacterEntryActions ? (
                      <DecorativeIcon icon={Plus} size={16} />
                    ) : showCreateIcon ? (
                      <DecorativeIcon icon={CirclePlus} size={18} />
                    ) : null}
                    {activeActivity === 'assets' && assetView === 'browser' ? (
                      <DecorativeIcon icon={Upload} size={18} />
                    ) : null}
                    <span>{primaryAction.label}</span>
                  </button>
                )}
              {activeActivity === 'shots' && shotView === 'list' ? (
                <button
                  aria-label="快速创作"
                  className="resource-activity-fla-action"
                  data-resource-action="shots-auto-scene"
                  data-testid="resource-shot-auto-scene"
                  disabled={flaCharacterImportCommitting}
                  onClick={() => {
                    if (!flaCharacterImportCommittingRef.current) setShotView('auto-scene');
                  }}
                  type="button"
                >
                  <span>快速创作</span>
                </button>
              ) : null}
              {showLandscapeAssetActionGroup ? (
                <>
                  <button
                    aria-label="导入 FLA"
                    className="resource-activity-fla-action"
                    data-resource-action="assets-import-fla"
                    data-testid="resource-asset-import-fla"
                    disabled={flaCharacterImportCommitting}
                    onClick={() => startImport('fla')}
                    type="button"
                  >
                    <DecorativeIcon icon={FileArchive} size={18} />
                    <span>导入 FLA</span>
                  </button>
                  <button
                    aria-label="从其他工程导入"
                    className="resource-activity-fla-action"
                    data-resource-action="assets-import-project"
                    data-testid="resource-asset-import-project"
                    disabled={flaCharacterImportCommitting}
                    onClick={() => startImport('project')}
                    type="button"
                  >
                    <DecorativeIcon icon={FolderInput} size={18} />
                    <span>从其他工程导入</span>
                  </button>
                </>
              ) : null}
              {showPortraitAssetActionGroup ? (
                <>
                  <button
                    aria-label="导入 FLA"
                    className="resource-activity-fla-action"
                    data-resource-action="assets-import-fla"
                    data-testid="resource-asset-import-fla"
                    disabled={flaCharacterImportCommitting}
                    onClick={() => startImport('fla')}
                    type="button"
                  >
                    <DecorativeIcon icon={FileArchive} size={18} />
                    <span>导入 FLA</span>
                  </button>
                  <button
                    aria-label="从其他工程导入"
                    className="resource-activity-fla-action"
                    data-resource-action="assets-import-project"
                    data-testid="resource-asset-import-project"
                    disabled={flaCharacterImportCommitting}
                    onClick={() => startImport('project')}
                    type="button"
                  >
                    <DecorativeIcon icon={FolderInput} size={18} />
                    <span>从其他工程导入</span>
                  </button>
                </>
              ) : null}
              {docked || hidePortraitAssetsChrome || hidePortraitShotChrome ? null : (
                <button
                  aria-label="关闭资源工作区"
                  className={`resource-activity-close${showCharacterCreateModeSelector ? ' resource-activity-create-close' : ''}`}
                  data-testid="resource-activity-close"
                  disabled={flaCharacterImportCommitting}
                  onClick={() => {
                    if (flaCharacterImportCommittingRef.current) return;
                    if (activeActivity === 'assets') {
                      setAssetReviewCloseRequest((value) => value + 1);
                    }
                    if (!setDrawerOpen(false)) return;
                    setFlaCharacterImportAttempt(null);
                    setFlaCharacterCommitState(false);
                  }}
                  type="button"
                >
                  {landscapePresentation ? '×' : '关闭'}
                </button>
              )}
            </div>
          </div>
          {hideLocalActivityTabs ? null : (
            <nav
              aria-label="编辑资源活动"
              className="resource-activity-tabs"
              data-testid="resource-activity-tabs"
            >
              {ACTIVITIES.map((activity) => (
                <button
                  aria-controls="resource-activity-panel"
                  aria-pressed={activeActivity === activity.id}
                  disabled={flaCharacterImportCommitting}
                  className={
                    activeActivity === activity.id
                      ? 'resource-activity-tab-active'
                      : ''
                  }
                  data-activity={activity.id}
                  key={activity.id}
                  onClick={() => selectActivity(activity.id)}
                  type="button"
                >
                  {activity.label}
                </button>
              ))}
            </nav>
          )}
          </div>
        ) : null}
        <div className="resource-activity-body">
          <div
            aria-live="polite"
            className="resource-activity-panel"
            data-active-activity={activeActivity}
            data-active-subview={
              activeActivity === 'shots'
                ? shotView
                : activeActivity === 'assets'
                  ? assetView
                  : characterView
            }
            data-testid="resource-activity-panel"
            id="resource-activity-panel"
          >
            {(docked || activeActivity === 'assets') && (
              <div className={docked ? 'workbench-asset-owner' : undefined} hidden={activeActivity !== 'assets'}>
              <AssetLibrary
                actionLibraryRequest={actionLibraryRequest}
                closeRequestToken={assetReviewCloseRequest}
                compactImport={docked}
                mediaPreviewAvailable={activeActivity === 'assets' && surfaceOpen && panelVisible && !playbackActive}
                onPreviewDraft={onPreviewDraft}
                crossProjectImportRequestToken={assetCrossProjectImportRequest}
                flaReviewRequestToken={assetFlaReviewRequest}
                hideHeading={hideLocalActivityTabs}
                importRequestToken={assetImportRequest}
                onImportGraphicInstance={onImportGraphicInstance}
                onCreateCharacterFromGraphic={onCreateCharacterFromGraphic}
                onGraphicCharacterCreated={handleGraphicCharacterCreated}
                onViewChange={setAssetView}
                presentation={
                  landscapePresentation
                    ? 'landscape'
                    : hidePortraitAssetsChrome
                      ? 'portrait'
                      : 'default'
                }
                snapshot={snapshot}
                view={assetView}
                showFlaAction={
                  !docked && !hidePortraitAssetsChrome && !landscapePresentation
                }
              />
              </div>
            )}
            {shotsMounted ? (
              <div
                className="resource-shots-host"
                data-testid="resource-shots-host"
                hidden={activeActivity !== 'shots'}
              >
                <ShotManager
                  active={activeActivity === 'shots'}
                  hideHeading={docked || hideLocalActivityTabs}
                  onViewChange={setShotView}
                  panelVisible={panelVisible}
                  playbackActive={playbackActive}
                  presentation={
                    docked ? 'docked' : landscapePresentation ? 'landscape' : 'default'
                  }
                  inlineCreateRequestToken={shotInlineCreateRequest}
                  shotEditorPresentation={shotEditorPresentation}
                  snapshot={snapshot}
                  templateCreateRequestToken={shotTemplateCreateRequest}
                  view={shotView}
                />
              </div>
            ) : null}
            {activeActivity === 'characters' ? (
              <CharacterManager
                libraryBrowseState={characterLibraryBrowseState}
                floatEnabled={drawerOpen && panelVisible}
                adaptivePartsActionsRef={adaptivePartsActionsRef}
                flaCharacterImportAttempt={flaCharacterImportAttempt}
                hideHeading={landscapePresentation}
                onCreateGenesisActor={onCreateGenesisActor}
                onCloseFlaCharacterImport={closeFlaCharacterImport}
                onCreateFlaCharacter={onCreateFlaCharacter}
                onCreateCharacterFromGraphic={onCreateCharacterFromGraphic}
                onQueryFlaCharacterCreateStatus={onQueryFlaCharacterCreateStatus}
                flaCharacterRecoveryRecord={flaCharacterRecoveryRecord}
                onQueryPendingFlaCharacterCreateStatus={onQueryPendingFlaCharacterCreateStatus}
                onResolvePendingFlaCharacterRecovery={onResolvePendingFlaCharacterRecovery}
                onFlaCharacterRecoveryCredentialChange={onFlaCharacterRecoveryCredentialChange}
                onFlaCharacterOperationStateChange={onFlaCharacterOperationStateChange}
                onSafeFlaCharacterExit={onSafeFlaCharacterExit}
                flaCharacterRecoveryAction={flaCharacterRecoveryAction}
                flaCharacterRecoveryBusy={flaCharacterRecoveryBusy}
                appearanceLaunch={appearanceLaunch}
                onConsumeAppearanceLaunch={() => setAppearanceLaunch(undefined)}
                externalCreatedCharacter={pendingExternalAdaptiveCharacter}
                onConsumeExternalCreatedCharacter={() => setPendingExternalAdaptiveCharacter(null)}
                onFlaCharacterCommitStateChange={setFlaCharacterCommitState}
                onViewChange={setCharacterView}
                presentation={
                  landscapePresentation ? 'landscape' : 'default'
                }
                snapshot={snapshot}
                view={characterView}
                modeSwitchTarget={
                  showCharacterCreateModeSelector
                    ? characterCreateModeSwitchTarget
                    : null
                }
                onStartFlaCharacterImport={
                  onCreateFlaCharacter
                    ? startCharacterImportFromCreate
                    : undefined
                }
                onCloseDrawer={() => {
                  // This is the character owner's approved exit, not the
                  // Dockview tab close (which is guarded during editing).
                  if (docked) setCharacterView('list');
                  else setDrawerOpen(false);
                }}
              />
            ) : null}
          </div>
        </div>
      </div>
    </section>
  );
}
