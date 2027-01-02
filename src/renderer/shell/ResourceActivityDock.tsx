import type { PlaceLibrarySymbol } from '../features/assets/placeLibrarySymbol';
import type { OccurrenceReviewRequest } from '../features/shots/EditorialSequencePanel';
import type { CharacterAppearanceLaunch } from '../features/actions/actionWorkbench';
import * as Menu from '@radix-ui/react-dropdown-menu';
import type { CreateGenesisActor } from '../features/characters/createGenesisActor';
import {
  useEffect,
  useImperativeHandle,
  type Ref,
  useRef,
  useState,
} from 'react';
import type { EditorProjectSnapshot } from '../stores/EditorProjectStore';
import { characterAssemblySessionStore } from '../stores/characterAssemblySessionStore';
import type { ApprovedArtworkShotPreview } from '../features/assets/approvedArtworkShotPreview';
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
} from '../features/characters/characterAssemblyPreview';
import { ShotManager } from '../features/shots/ShotManager';
import type {
  ShotWorkspaceView,
} from '../features/shots/ShotManager';
import {
  ArrowLeft,
  ChevronDown,
  CirclePlus,
  LayoutTemplate,
  Plus,
  WandSparkles,
} from 'lucide-react';
import { DecorativeIcon, useConfirmDialog } from '../ui';

export type ResourceActivity = 'shots' | 'assets' | 'characters';

export interface ResourceCommands {
  openAssetLibrary?(): void;
  openOccurrenceReview?(request: OccurrenceReviewRequest): boolean;
  importAssets(kind: 'files' | 'fla' | 'project'): void;
  openActionLibrary(): void;
  openCharacterAppearance(target: CharacterAppearanceLaunch): void;
}

export interface ResourceActivityDockProps {
  commandsRef?: Ref<ResourceCommands>;
  onUpgradeBeforeImport?: (kind: 'files' | 'fla' | 'project') => void;
  onPreviewApprovedArtwork?: (preview: ApprovedArtworkShotPreview) => boolean;
  onPreviewDraft?: (project: EditorProjectSnapshot['project'], startMs?: number) => void;
  snapshot: EditorProjectSnapshot;
  /** The workbench panel hosting this dock is visible (not closed/folded). */
  panelVisible?: boolean;
  /** The formal editor playback owner is preparing or playing. */
  playbackActive?: boolean;
  adaptivePartsActionsRef?: AdaptivePartsAssemblyActionsRef;
  onCreateFlaCharacter?: CreateFlaCharacter;
  onCreateGenesisActor?: CreateGenesisActor;
  onCreateCharacterFromGraphic?: CreateAdaptiveCharacterFromGraphic;
  onPlaceFlaSymbol?: PlaceLibrarySymbol;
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
}

const ACTIVITIES: readonly {
  id: ResourceActivity;
  label: string;
}[] = [
  { id: 'shots', label: '镜头' },
  { id: 'assets', label: '素材' },
  { id: 'characters', label: '角色' },
];

export function ResourceActivityDock({
  commandsRef, onUpgradeBeforeImport,
  onPreviewDraft,
  onPreviewApprovedArtwork,
  snapshot,
  panelVisible = true,
  playbackActive = false,
  adaptivePartsActionsRef,
  onCreateFlaCharacter,
  onCreateGenesisActor,
  onCreateCharacterFromGraphic,
  onPlaceFlaSymbol,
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
}: ResourceActivityDockProps): React.JSX.Element {
  const [activeActivity, setActiveActivity] = useState<ResourceActivity>('assets');
  const characterLibraryBrowseState = useRef<CharacterLibraryBrowseState | null>(null);
  const approvedPendingExit = useRef(false);
  const [shotView, setShotView] = useState<ShotWorkspaceView>('list');
  const [occurrenceReview, setOccurrenceReview] = useState<OccurrenceReviewRequest>();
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
  const [appearanceLaunch, setAppearanceLaunch] = useState<CharacterAppearanceLaunch>();
  const [characterView, setCharacterView] =
    useState<CharacterWorkspaceView>('list');
  const [flaCharacterImportAttempt, setFlaCharacterImportAttempt] =
    useState<FlaCharacterImportAttempt | null>(null);
  const [flaCharacterImportCommitting, setFlaCharacterImportCommitting] =
    useState(false);
  const flaCharacterImportCommittingRef = useRef(false);
  const [assetImportRequest, setAssetImportRequest] = useState(0);
  const [assetFlaReviewRequest, setAssetFlaReviewRequest] = useState(0);
  const [assetBrowserRequest, setAssetBrowserRequest] = useState(0);
  const [localResourceLibraryRequest, setLocalResourceLibraryRequest] = useState(0);
  const [assetCrossProjectImportRequest, setAssetCrossProjectImportRequest] =
    useState(0);
  const [shotInlineCreateRequest, setShotInlineCreateRequest] = useState(0);
  const [shotTemplateCreateRequest, setShotTemplateCreateRequest] = useState(0);
  const [pendingExternalAdaptiveCharacter, setPendingExternalAdaptiveCharacter] = useState<{
    readonly characterId: string;
    readonly notice?: string;
    readonly nonce: number;
  } | null>(null);
  const externalAdaptiveNonceRef = useRef(0);
  const { requestConfirm, confirmDialog } = useConfirmDialog();
  const latestSnapshotRef = useRef(snapshot);
  latestSnapshotRef.current = snapshot;
  const latestActivityRef = useRef(activeActivity);
  latestActivityRef.current = activeActivity;
  const hasPendingAssemblyExit = (): boolean => {
    if (activeActivity !== 'characters' || !snapshot) return false;
    const session = characterAssemblySessionStore.getSnapshot();
    return Boolean(
      session &&
        session.projectRoot === snapshot.projectRoot &&
        hasPendingCharacterAssemblyEdit(snapshot.project, session),
    );
  };
  const confirmLeavingCharacterActivity = async (): Promise<boolean> => {
    if (!hasPendingAssemblyExit()) return true;
    const targetSnapshot = snapshot!;
    const targetRoot = targetSnapshot.projectRoot;
    const confirmed = await requestConfirm({
      title: '放弃未应用的组装更改',
      description: ASSEMBLY_DISCARD_CONFIRM_MESSAGE,
      confirmLabel: '放弃并离开',
      danger: true,
    });
    if (!confirmed) return false;
    const latestSnapshot = latestSnapshotRef.current;
    const latestSession = characterAssemblySessionStore.getSnapshot();
    if (
      latestActivityRef.current !== 'characters' ||
      !latestSnapshot ||
      latestSnapshot !== targetSnapshot ||
      latestSnapshot.projectRoot !== targetRoot ||
      latestSession?.projectRoot !== targetRoot
    ) {
      return false;
    }
    approvedPendingExit.current = true;
    return true;
  };
  const leaveCharacterActivity = (action: () => void): void => {
    if (!hasPendingAssemblyExit()) {
      action();
      return;
    }
    void confirmLeavingCharacterActivity().then((confirmed) => {
      if (confirmed) action();
    });
  };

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
    setActiveActivity('characters');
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
    if (
      activeActivity !== 'characters' &&
      !flaCharacterImportCommittingRef.current
    ) {
      setFlaCharacterImportAttempt(null);
    }
  }, [activeActivity, flaCharacterImportCommitting]);

  useEffect(() => {
    if (activeActivity === 'characters') return;
    const session = characterAssemblySessionStore.getSnapshot();
    const hasPendingEdit = Boolean(
      session &&
        session.projectRoot === snapshot.projectRoot &&
        hasPendingCharacterAssemblyEdit(snapshot.project, session),
    );
    if (hasPendingEdit && !approvedPendingExit.current) return;
    characterAssemblySessionStore.getActiveSessionHandle()?.cancel();
    approvedPendingExit.current = false;
  }, [activeActivity, snapshot.project, snapshot.projectRoot]);

  const startImport = (kind: 'files' | 'fla' | 'project') => {
    if (flaCharacterImportCommittingRef.current) return;
    if (onUpgradeBeforeImport) { onUpgradeBeforeImport(kind); return; }
    if (kind === 'files') setAssetImportRequest(value => value + 1);
    else if (kind === 'fla') setAssetFlaReviewRequest(value => value + 1);
    else setAssetCrossProjectImportRequest(value => value + 1);
  };

  const shotAction = shotView === 'list'
    ? { label: '新建镜头', run: () => setShotInlineCreateRequest(token => token + 1) }
    : {
        label: shotView === 'auto-scene' ? '暂挂草稿并返回镜头列表' : '返回镜头列表',
        run: () => setShotView('list'),
      };
  const characterCreating = characterView === 'create';

  const selectActivity = (activity: ResourceActivity): void => {
    if (flaCharacterImportCommittingRef.current) return;
    if (activity === activeActivity) return;
    const commit = (): void => {
      if (flaCharacterImportCommittingRef.current) return;
      if (activity !== 'characters') setFlaCharacterImportAttempt(null);
      setActiveActivity(activity);
    };
    if (activity !== activeActivity) leaveCharacterActivity(commit);
  };

  const [actionLibraryRequest, setActionLibraryRequest] = useState(0);
  useImperativeHandle(commandsRef, () => ({
    openOccurrenceReview(request) {
      // Never discard an unsaved character-assembly or scene draft merely
      // because a review requested a different resource activity.
      if (flaCharacterImportCommittingRef.current || hasPendingAssemblyExit() || shotView !== 'list') return false;
      setOccurrenceReview(request);
      setActiveActivity('shots');
      return true;
    },
    openAssetLibrary() {
      if (flaCharacterImportCommittingRef.current) return;
      leaveCharacterActivity(() => {
        if (flaCharacterImportCommittingRef.current) return;
        setActiveActivity('assets');
        setAssetBrowserRequest((value) => value + 1);
      });
    },
    openCharacterAppearance(target) {
      if (flaCharacterImportCommittingRef.current) return;
      leaveCharacterActivity(() => {
        if (flaCharacterImportCommittingRef.current || target.wholeFallback?.isCurrent() === false) return;
        setActiveActivity('characters');
        setCharacterView('list');
        setAppearanceLaunch(target);
      });
    },
    openActionLibrary() {
      if (flaCharacterImportCommittingRef.current) return;
      const open = (): void => {
        if (flaCharacterImportCommittingRef.current) return;
        setActiveActivity('assets');
        setAssetView('browser');
        setActionLibraryRequest((value) => value + 1);
      };
      if (activeActivity === 'assets') open();
      else leaveCharacterActivity(open);
    },
    importAssets(kind) {
      if (flaCharacterImportCommittingRef.current) return;
      const commit = (): void => {
        if (flaCharacterImportCommittingRef.current) return;
        if (activeActivity !== 'assets') setActiveActivity('assets');
        startImport(kind);
      };
      if (activeActivity === 'assets') commit();
      else leaveCharacterActivity(commit);
    },
  }));

  const activityTabs = (
    <nav className={activeActivity === 'characters' ? 'resource-activity-tabs' : 'workbench-resource-views'}
      aria-label="编辑资源活动" data-testid="resource-activity-tabs">
      {ACTIVITIES.map(({ id, label }) => (
        <button type="button" key={id} data-activity={id} aria-pressed={activeActivity === id}
          aria-controls="resource-activity-panel" disabled={flaCharacterImportCommitting}
          className={activeActivity === 'characters' && id === activeActivity ? 'resource-activity-tab-active' : undefined}
          onClick={() => selectActivity(id)}>{label}</button>
      ))}
    </nav>
  );

  return (
    <section
      aria-label={activeActivity === 'assets' ? '素材' : activeActivity === 'shots' ? '镜头工作区' : undefined}
      aria-labelledby={activeActivity === 'characters' ? 'resource-activity-heading' : undefined}
      className="resource-activity-dock resource-activity-dock-open"
      data-resource-shot-view={activeActivity === 'shots' ? shotView : undefined}
      data-active-activity={activeActivity}
      data-testid="resource-activity-dock"
    >
      <div
        className="resource-activity-surface"
        data-testid="resource-activity-drawer"
        id="resource-activity-drawer"
      >
        {activeActivity === 'shots' ? (
          <div className="workbench-resource-bar workbench-shot-bar">
            {activityTabs}
            <button type="button" aria-label={shotAction.label} title={shotAction.label}
              data-testid="resource-primary-action" onClick={shotAction.run}>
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
        ) : activeActivity === 'assets' ? (
          <div className="workbench-resource-bar">
            {activityTabs}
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
                  {snapshot && globalThis.window?.pandaStage?.projectResourceImport?.library &&
                    <Menu.Item onSelect={() => setLocalResourceLibraryRequest(value => value + 1)}>本地资源库…</Menu.Item>}
                </Menu.Content>
              </Menu.Portal>
            </Menu.Root></>}
          </div>
        ) : (
          <div className="resource-activity-header">
            <div className="resource-activity-heading">
              <h2 id="resource-activity-heading">角色工作区</h2>
              <div className="resource-activity-header-actions">
                <button className="resource-activity-primary-action" data-testid="resource-primary-action"
                  disabled={flaCharacterImportCommitting} type="button"
                  onClick={() => {
                    if (!flaCharacterImportCommittingRef.current) setCharacterView(characterCreating ? 'list' : 'create');
                  }}>
                  {characterView === 'list' ? <DecorativeIcon icon={CirclePlus} size={18} /> : null}
                  <span>{characterCreating ? '返回角色列表' : '新建角色'}</span>
                </button>
              </div>
            </div>
            {activityTabs}
          </div>
        )}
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
            <div className="workbench-asset-owner" hidden={activeActivity !== 'assets'}>
              <AssetLibrary
                actionLibraryRequest={actionLibraryRequest}
                browserRequestToken={assetBrowserRequest}
                compactImport
                mediaPreviewAvailable={activeActivity === 'assets' && panelVisible && !playbackActive}
                onPreviewDraft={onPreviewDraft}
                onPreviewApprovedArtwork={onPreviewApprovedArtwork}
                crossProjectImportRequestToken={assetCrossProjectImportRequest}
                localResourceLibraryRequestToken={localResourceLibraryRequest}
                flaReviewRequestToken={assetFlaReviewRequest}
                importRequestToken={assetImportRequest}
                onPlaceFlaSymbol={onPlaceFlaSymbol}
                onImportGraphicInstance={onImportGraphicInstance}
                onCreateCharacterFromGraphic={onCreateCharacterFromGraphic}
                onGraphicCharacterCreated={handleGraphicCharacterCreated}
                onViewChange={setAssetView}
                snapshot={snapshot}
                view={assetView}
                showFlaAction={false}
              />
            </div>
            {shotsMounted ? (
              <div
                className="resource-shots-host"
                data-testid="resource-shots-host"
                hidden={activeActivity !== 'shots'}
              >
                <ShotManager
                  active={activeActivity === 'shots'}
                  occurrenceReview={occurrenceReview}
                  hideHeading
                  onViewChange={setShotView}
                  panelVisible={panelVisible}
                  playbackActive={playbackActive}
                  inlineCreateRequestToken={shotInlineCreateRequest}
                  snapshot={snapshot}
                  templateCreateRequestToken={shotTemplateCreateRequest}
                  view={shotView}
                />
              </div>
            ) : null}
            {activeActivity === 'characters' ? (
              <CharacterManager
                libraryBrowseState={characterLibraryBrowseState}
                floatEnabled={panelVisible}
                adaptivePartsActionsRef={adaptivePartsActionsRef}
                flaCharacterImportAttempt={flaCharacterImportAttempt}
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
                snapshot={snapshot}
                view={characterView}
                onStartFlaCharacterImport={
                  onCreateFlaCharacter
                    ? startCharacterImportFromCreate
                    : undefined
                }
                onCloseDrawer={() => {
                  // This is the character owner's approved exit, not the
                  // Dockview tab close (which is guarded during editing).
                  setCharacterView('list');
                }}
              />
            ) : null}
          </div>
        </div>
      </div>
      {confirmDialog}
    </section>
  );
}
