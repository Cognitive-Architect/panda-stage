import type { PlaceLibrarySymbol } from './placeLibrarySymbol';
import { defaultLibraryVersion } from '../../../shared/resource-library-api';
import { verifyPartSourceFile } from './verifyPartSourceFile';
import { PartSourceEvidenceDetails } from './PartSourceEvidenceDetails';
import { recordPartSourceEvidence } from '../../../domain/services/PartSourceEvidenceService';
import type { ApprovedArtworkShotPreview } from './approvedArtworkShotPreview';
import { LocalResourceLibraryDialog } from './LocalResourceLibraryDialog';
import { GenesisCompletionPanel } from './GenesisCompletionPanel';
import { ShotSoundMixer } from './ShotSoundMixer';
import { RecordingFinder } from './RecordingFinder';
import { GenesisVisualControls } from '../properties/GenesisVisualControls';
import { PROJECT_HEIGHT, PROJECT_WIDTH } from '../../../domain';
import { ActionPresetPanel } from '../actions/ActionPresetPanel';
import { layerStore } from '../../stores/layerStore';
import { audioClipStore } from '../../stores/audioClipStore';
import { shotStore } from '../../stores/shotStore';
import { timelineUiStore } from '../timeline/timelineUiStore';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import * as Menu from '@radix-ui/react-dropdown-menu';
import { ArrowDownWideNarrow, Check, ChevronLeft, ChevronRight, Filter, Link2Off, Search, X } from 'lucide-react';
import {
  indexProjectAssetReferences,
  scanAssetReferences,
  updateAnimationDefinitionAuthorMetadata,
  updateAudioAssetAuthorMetadata,
  updateImageAssetAuthorMetadata,
} from '../../../domain';
import type {
  AnimationDefinitionAuthorMetadata,
  Asset,
  AudioAssetAuthorMetadata,
  ImageAsset,
  ImageAssetAuthorMetadata,
} from '../../../domain';
import type { EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import {
  ASSET_LIBRARY_CATEGORIES,
  ASSET_LIBRARY_FILTERS,
  assetLibraryFilterCounts,
  filterAssetLibraryItems,
  type AssetLibraryItem,
  selectAssetLibraryItems,
  selectAssetLibraryEntries,
  type AssetLibraryFilter,
  type AssetLibraryUsageFilter,
} from '../../stores/assetLibrarySelectors';
import {
  applyAssetDeleteResponse,
  applyBatchAssetDeleteResponse,
} from './applyAssetDeleteResponse';
import { applyAssetMetadataResponse } from './applyAssetMetadataResponse';
import { ASSET_DRAG_MIME, writeAssetBrowserDropTarget } from './AssetDropPayload';
import { AssetAudioPreview } from './AssetAudioPreview';
import { AssetImagePreview } from './AssetImagePreview';
import { AnimationDefinitionDetails } from './AnimationDefinitionDetails';
import { AssetDetails } from './AssetDetails';
import { AssetSequenceReference } from './AssetVideoReference';
import { AssetGrid } from './AssetGrid';
import { AssetInlineRename } from './AssetInlineRename';
import type { AssetObjectCommand } from './AssetObjectMenu';
import { type assetSelectionMode, useAssetBrowserSelection } from './useAssetBrowserSelection';
import { BatchImageControls } from './BatchImageControls';
import { useImportFeedbackDismiss } from './useImportFeedbackDismiss';
import {
  AUDIO_ASSET_USAGE_OPTIONS,
  IMAGE_ASSET_USAGE_OPTIONS,
} from './assetUsage';
import {
  thumbnailStateAfterDecodeError,
  thumbnailStateFromResponse,
  type ThumbnailState,
} from './AssetCard';
import { AssetImportPanel, selectImportedAudioAssetIds } from './AssetImportPanel';
import type { AssetDropHandlers } from './useAssetDrop';
import {
  ProjectResourceImportDialog,
  type ProjectResourceImportSessionState,
} from './ProjectResourceImportDialog';
import {
  refreshImportedAudioMetadata,
  type AssetMetadataProjectIdentity,
  type AssetMetadataRefreshOutcome,
} from './assetMetadataQueue';
import {
  assetLibraryPageCount,
  paginateAssetLibraryEntries,
} from './assetLibraryPagination';
import { applyFlaAssetCommitResponse } from './applyFlaAssetCommitResponse';
import { applyAssetImportResponse } from './applyAssetImportResponse';
import { applyFlaFrameSequenceCommitResponse } from './applyFlaFrameSequenceCommitResponse';
import { applyFlaStaticSnapshotCommitResponse } from './applyFlaStaticSnapshotCommitResponse';
import { FlaCompatibilityReviewSession } from '../../fla-import/FlaCompatibilityReviewSession';
import { Button, DecorativeIcon, useConfirmDialog } from '../../ui';
import {
  FlaInspectionLifecycle,
  isFlaInspectionUserCancelled,
  type FlaInspectionOperation,
} from '../../fla-import/fla-inspection-lifecycle';
import type { ImportFlaGraphicInstance } from '../fla-import/fla-graphic-instance-import';
import type {
  CreateAdaptiveCharacterFromGraphic,
  CreateAdaptiveCharacterFromGraphicResult,
} from '../fla-import/createAdaptiveCharacterFromGraphic';

export type AssetWorkspaceView = 'browser' | 'details';
export type AssetLibraryPresentation = 'default' | 'portrait' | 'landscape';

const DEFAULT_ASSET_LIBRARY_STATUS =
  '打开项目后即可分类浏览、拖动和安全删除素材。';

const WORKBENCH_CATEGORIES = [
  { id: 'all', label: '全部' },
  { id: 'character', label: '角色' }, { id: 'prop', label: '其他' },
  { id: 'scenery', label: '背景' }, { id: 'audio', label: '音频' },
  { id: 'actions', label: '动作' }, { id: 'animation', label: '动画' },
] as const;
type WorkbenchAssetFilter = (typeof WORKBENCH_CATEGORIES)[number]['id'];
const supportsWorkbenchUsageFilter = (filter: WorkbenchAssetFilter) =>
  filter !== 'actions';
const VISUAL_USAGE_FILTER_OPTIONS = IMAGE_ASSET_USAGE_OPTIONS.map((option) =>
  option.value === 'character' ? { ...option, label: '人物' } : option,
);
const AUDIO_USAGE_FILTER_OPTIONS = AUDIO_ASSET_USAGE_OPTIONS.map((option) => ({
  value: `audio:${option.value}` as AssetLibraryUsageFilter,
  label: option.label,
}));
function usageFilterOptionsForScope(
  scope: 'all' | 'visual' | 'audio' | 'none',
): readonly { value: AssetLibraryUsageFilter; label: string }[] {
  if (scope === 'none') return [];
  if (scope === 'audio') {
    return [{ value: 'all', label: '全部' }, ...AUDIO_USAGE_FILTER_OPTIONS];
  }
  if (scope === 'visual') {
    return [{ value: 'all', label: '全部' }, ...VISUAL_USAGE_FILTER_OPTIONS];
  }
  return [
    { value: 'all', label: '全部' },
    ...VISUAL_USAGE_FILTER_OPTIONS,
    ...AUDIO_ASSET_USAGE_OPTIONS.map((option) => ({
      value: `audio:${option.value}` as AssetLibraryUsageFilter,
      label: `音频 · ${option.label}`,
    })),
  ];
}
type BrowserDisplay = 'grid' | 'list';
type BrowserSort = 'name' | 'name-descending' | 'type';
interface AssetNameDraft {
  projectIdentity: string;
  itemId: string;
  assetId: string;
  originalName: string;
  value: string;
}

function selectedImages(items: readonly AssetLibraryItem[]): ImageAsset[] | null {
  const unique = new Map<string, ImageAsset>();
  for (const item of items) {
    if (item.kind !== 'asset' || item.entry.asset.kind !== 'image') return null;
    unique.set(item.entry.asset.id, item.entry.asset);
  }
  return Array.from(unique.values());
}

export interface AssetLibraryProps {
  actionLibraryRequest?: number;
  snapshot: EditorProjectSnapshot | null;
  view?: AssetWorkspaceView;
  presentation?: AssetLibraryPresentation;
  onViewChange?: (view: AssetWorkspaceView) => void;
  importRequestToken?: number;
  flaReviewRequestToken?: number;
  crossProjectImportRequestToken?: number;
  localResourceLibraryRequestToken?: number;
  browserRequestToken?: number;
  closeRequestToken?: number;
  onPreviewApprovedArtwork?: (preview: ApprovedArtworkShotPreview) => boolean;
  onPreviewDraft?: (project: EditorProjectSnapshot['project'], startMs?: number, fullProject?: boolean) => void;
  hideHeading?: boolean;
  showFlaAction?: boolean;
  compactImport?: boolean;
  mediaPreviewAvailable?: boolean;
  onPlaceFlaSymbol?: PlaceLibrarySymbol;
  onImportGraphicInstance?: ImportFlaGraphicInstance;
  onCreateCharacterFromGraphic?: CreateAdaptiveCharacterFromGraphic;
  onGraphicCharacterCreated?(
    result: Extract<CreateAdaptiveCharacterFromGraphicResult, { ok: true }>,
  ): void;
}

export function AssetLibrary({
  snapshot,
  view = 'browser',
  presentation,
  onViewChange = () => undefined,
  importRequestToken,
  flaReviewRequestToken,
  crossProjectImportRequestToken,
  localResourceLibraryRequestToken,
  browserRequestToken,
  closeRequestToken,
  onPreviewDraft,
  onPreviewApprovedArtwork,
  actionLibraryRequest = 0,
  hideHeading = false,
  showFlaAction = true,
  compactImport = false,
  mediaPreviewAvailable = true,
  onPlaceFlaSymbol,
  onImportGraphicInstance,
  onCreateCharacterFromGraphic,
  onGraphicCharacterCreated,
}: AssetLibraryProps): React.JSX.Element {
  const liveSnapshot = useSyncExternalStore(
    editorProjectStore.subscribePresentation,
    editorProjectStore.getSnapshot,
    editorProjectStore.getSnapshot,
  );
  const graphicImportDisabledReason = !onImportGraphicInstance
    ? 'Graphic 导入暂不可用。'
    : !liveSnapshot
      ? '请先打开项目。'
      : null;
  const importDropRef = useRef<AssetDropHandlers>(null);
  const resolvedPresentation =
    presentation ?? (hideHeading ? 'portrait' : 'default');
  const [category, setCategory] = useState<AssetLibraryFilter>(() =>
    hideHeading ? 'all' : 'background',
  );
  const [workbenchCategory, setWorkbenchCategory] = useState<WorkbenchAssetFilter>('all');
  useEffect(() => {
    if (actionLibraryRequest && compactImport) {
      setWorkbenchCategory('actions');
      setCategory('all');
    }
  }, [actionLibraryRequest, compactImport]);
  const [browsingPreferences, setBrowsingPreferences] = useState<Partial<Record<WorkbenchAssetFilter, {
    display?: BrowserDisplay;
    sort?: BrowserSort;
  }>>>({});
  const scrollPositions = useRef<Partial<Record<WorkbenchAssetFilter, number>>>({});
  const libraryHost = useRef<HTMLElement>(null);
  const assetContent = useRef<HTMLDivElement>(null);
  const actionContent = useRef<HTMLDivElement>(null);
  const requestVisibleThumbnail = useRef<
    (assetId: string, sha256: string | undefined, force?: boolean) => Promise<ThumbnailState | undefined>
  >(async () => undefined);
  const metadataRefreshes = useRef(new Map<string, { instanceId: number | null }>());
  const preference = browsingPreferences[workbenchCategory];
  const browserSort = preference?.sort ?? 'name';
  const workbenchUsageApplies = supportsWorkbenchUsageFilter(workbenchCategory);
  const usageFilterScope: 'all' | 'visual' | 'audio' | 'none' = compactImport
    ? workbenchCategory === 'actions'
      ? 'none'
      : workbenchCategory === 'all'
        ? 'all'
        : workbenchCategory === 'audio'
          ? 'audio'
          : 'visual'
    : category === 'all'
      ? 'all'
      : category === 'audio'
        ? 'audio'
        : 'visual';
  const usageApplies = compactImport ? workbenchUsageApplies : true;
  const usageFilterOptions = useMemo(
    () => usageFilterOptionsForScope(usageFilterScope),
    [usageFilterScope],
  );
  const updateBrowsingPreferences = (change: { display?: BrowserDisplay; sort?: BrowserSort }) => {
    setBrowsingPreferences(current => ({ ...current, [workbenchCategory]: { ...current[workbenchCategory], ...change } }));
  };
  const rememberScroll = (event: React.UIEvent<HTMLDivElement>) => {
    scrollPositions.current[workbenchCategory] = event.currentTarget.scrollTop;
  };
  useLayoutEffect(() => {
    if (!compactImport || view !== 'browser') return;
    const scroller = workbenchCategory === 'actions' ? actionContent.current : assetContent.current;
    if (scroller) scroller.scrollTop = scrollPositions.current[workbenchCategory] ?? 0;
  }, [compactImport, view, workbenchCategory]);
  const [searchQuery, setSearchQuery] = useState('');
  const [unusedOnly, setUnusedOnly] = useState(false);
  const [renameDraft, setRenameDraft] = useState<AssetNameDraft | null>(null);
  const [batchTarget, setBatchTarget] = useState<string | null>(null);
  const batchInvoker = useRef<string | null>(null);
  const [usageFilter, setUsageFilter] =
    useState<AssetLibraryUsageFilter>('all');
  const [usageFilterMenuOpen, setUsageFilterMenuOpen] = useState(false);
  const [page, setPage] = useState(1);
  const [selectedAssetId, setSelectedAssetId] =
    useState<string | null>(null);
  const [selectedDetailsOpen, setSelectedDetailsOpen] = useState(false);
  const liveDetailsAssetId = useRef<string | null>(null);
  useLayoutEffect(() => {
    liveDetailsAssetId.current = selectedDetailsOpen && (!compactImport || view === 'details') ? selectedAssetId : null;
  }, [compactImport, selectedAssetId, selectedDetailsOpen, view]);
  const [imagePreview, setImagePreview] = useState<{ projectIdentity: string; assetId: string; itemId: string } | null>(null);
  const [audioPreview, setAudioPreview] = useState<{ projectIdentity: string; assetId: string; sha256: string; requestId: number } | null>(null);
  const nextAudioRequest = useRef(0);
  const closeAudioPreview = useCallback(() => setAudioPreview(null), []);
  const [animationDetails, setAnimationDetails] = useState<{
    projectIdentity: string;
    itemId: string;
    definitionId: string;
    scrollTop: number;
  } | null>(null);
  const [animationPreview, setAnimationPreview] = useState<{ projectIdentity: string; itemId: string } | null>(null);
  const [hasUnsavedMetadata, setHasUnsavedMetadata] = useState(false);
  const [hasUnsavedAnimationDraft, setHasUnsavedAnimationDraft] = useState(false);
  const [draggingAssetId, setDraggingAssetId] =
    useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const { requestConfirm, confirmDialog } = useConfirmDialog();
  const [status, setStatus] = useState(
    hideHeading || compactImport ? '' : DEFAULT_ASSET_LIBRARY_STATUS,
  );
  const [briefStatus, setBriefStatus] = useState<{ id: number; text: string } | null>(null);
  const nextBriefStatus = useRef(0);
  const dismissBriefStatus = useCallback(() => setBriefStatus(null), []);
  const briefStatusHandlers = useImportFeedbackDismiss(briefStatus?.id ?? null, 3000, dismissBriefStatus);
  const showBriefStatus = (text: string) => {
    setStatus('');
    setBriefStatus({ id: ++nextBriefStatus.current, text });
  };
  const [authoritativeReferences, setAuthoritativeReferences] =
    useState<readonly { label: string; path: string }[]>([]);
  const [thumbnails, setThumbnails] = useState<
    Record<string, ThumbnailState>
  >({});
  const [rebuildingThumbnails, setRebuildingThumbnails] = useState<ReadonlySet<string>>(() => new Set());
  const [metadataErrors, setMetadataErrors] = useState<Record<string, string>>(
    {},
  );
  const [flaReviewOpen, setFlaReviewOpen] = useState(false);
  const [flaInspection, setFlaInspection] =
    useState<FlaInspectionOperation | null>(null);
  const [localLibraryOpen, setLocalLibraryOpen] = useState(false);
  const [libraryUpdates, setLibraryUpdates] = useState<number>(0);
  const linkedVersionKey = [
    ...(liveSnapshot?.project.characters.flatMap(character => character.importProvenance?.library ? [character.importProvenance.library] : []) ?? []),
    ...(liveSnapshot?.project.libraryInstallations ?? []),
  ].filter(link => link.mode === 'follow').map(link => `${link.entryId}:${link.versionId}`).join('|');
  useEffect(() => {
    let alive = true;
    const current = editorProjectStore.getSnapshot();
    const api = globalThis.window?.pandaStage?.projectResourceImport?.library;
    const followers = [
      ...(current?.project.characters.flatMap(character => {
        const link = character.importProvenance?.library;
        return link?.mode === 'follow' ? [link] : [];
      }) ?? []),
      ...(current?.project.libraryInstallations ?? []).filter(link => link.mode === 'follow'),
    ];
    setLibraryUpdates(0);
    if (api && followers.length) void api({ kind: 'resume' }).then(result => {
      if (!alive || result.status !== 'catalog') return;
      setLibraryUpdates(followers.filter(link => {
        const entry = result.entries.find(item => item.id === link.entryId);
        return entry && !entry.retired && entry.versions.some(version => version.id === link.versionId) && defaultLibraryVersion(entry)?.id !== link.versionId;
      }).length);
    }).catch(() => undefined);
    return () => { alive = false; };
  }, [liveSnapshot?.project.id, liveSnapshot?.projectRoot, linkedVersionKey]);
  const lastLocalLibraryRequest = useRef(localResourceLibraryRequestToken ?? 0);
  useEffect(() => {
    if (localResourceLibraryRequestToken === undefined || localResourceLibraryRequestToken === lastLocalLibraryRequest.current) return;
    lastLocalLibraryRequest.current = localResourceLibraryRequestToken;
    setLocalLibraryOpen(true);
  }, [localResourceLibraryRequestToken]);
  const [crossProjectImportSession, setCrossProjectImportSession] =
    useState<ProjectResourceImportSessionState | null>(null);
  const lastCrossProjectImportRequest = useRef(
    crossProjectImportRequestToken ?? 0,
  );
  const flaInspectionLifecycle = useRef<FlaInspectionLifecycle | null>(null);
  const flaInspectionOperation = useRef<FlaInspectionOperation | null>(null);
  const detailsDialogRef = useRef<HTMLDivElement | null>(null);
  const usageFilterInitialFocus = useRef(false);
  const lastOpenedAssetId = useRef<string | null>(null);
  const pendingFocusReturnAssetId = useRef<string | null>(null);
  const flaReviewFocusReturnTarget = useRef<HTMLElement | null>(null);
  const pendingFlaReviewFocusReturn = useRef(false);
  const lastCloseRequest = useRef(closeRequestToken ?? 0);
  const lastFlaReviewRequest = useRef(flaReviewRequestToken ?? 0);

  const restoreFlaReviewFocus = useCallback((): void => {
    const originalTarget = flaReviewFocusReturnTarget.current;
    if (
      originalTarget &&
      originalTarget !== document.body &&
      originalTarget.isConnected &&
      !originalTarget.hasAttribute('disabled') &&
      originalTarget.getClientRects().length > 0
    ) {
      originalTarget.focus();
      if (document.activeElement === originalTarget) return;
    }

    const fallback = Array.from(
      document.querySelectorAll<HTMLElement>(
        '[data-testid="resource-asset-import-menu"], [data-testid="resource-asset-import-fla"], [data-testid="asset-import-fla"]',
      ),
    ).find(
      (element) =>
        !element.hasAttribute('disabled') &&
        element.getClientRects().length > 0,
    );
    fallback?.focus();
  }, []);

  useEffect(() => {
    if (
      !pendingFlaReviewFocusReturn.current ||
      flaReviewOpen ||
      flaInspection
    ) {
      return;
    }
    pendingFlaReviewFocusReturn.current = false;
    restoreFlaReviewFocus();
  }, [flaInspection, flaReviewOpen, restoreFlaReviewFocus]);

  const closeFlaReview = useCallback((): void => {
    pendingFlaReviewFocusReturn.current =
      flaInspectionOperation.current !== null;
    setFlaReviewOpen(false);
    flaInspectionOperation.current = null;
    setFlaInspection(null);
    void flaInspectionLifecycle.current?.cancel();
  }, []);

  const projectInstanceId = editorProjectStore.getProjectInstanceId();
  const projectIdentity = JSON.stringify([
    liveSnapshot?.projectRoot, liveSnapshot?.project.id, projectInstanceId,
  ]);
  useLayoutEffect(() => {
    if (!mediaPreviewAvailable) {
      setImagePreview(null);
      setAudioPreview(null);
      setAnimationPreview(null);
    }
  }, [mediaPreviewAvailable]);
  const previousProjectIdentity = useRef(projectIdentity);
  useEffect(() => {
    if (previousProjectIdentity.current !== projectIdentity) closeFlaReview();
    previousProjectIdentity.current = projectIdentity;
  }, [closeFlaReview, projectIdentity]);

  useEffect(() => {
    if (
      closeRequestToken === undefined ||
      closeRequestToken === lastCloseRequest.current
    ) {
      return;
    }
    lastCloseRequest.current = closeRequestToken;
    closeFlaReview();
  }, [closeFlaReview, closeRequestToken]);

  useEffect(() => {
    return () => {
      void flaInspectionLifecycle.current?.cancel();
    };
  }, []);

  const entryCategory = compactImport ? 'all' : category;
  const entries = useMemo(
    () =>
      snapshot
        ? selectAssetLibraryEntries(snapshot.project, entryCategory)
        : [],
    [entryCategory, snapshot],
  );
  const sharedImageIds = useMemo(() => {
    const seen = new Set<string>();
    const shared = new Set<string>();
    for (const { asset } of entries) {
      if (asset.kind !== 'image') continue;
      if (seen.has(asset.id)) shared.add(asset.id);
      seen.add(asset.id);
    }
    return shared;
  }, [entries]);
  const thumbnailInputs = useMemo(() => new Map(
    entries.flatMap(({ asset }) => asset.kind === 'image' ? [[asset.id, asset.sha256] as const] : []),
  ), [entries]);
  const audioAsset = mediaPreviewAvailable && audioPreview?.projectIdentity === projectIdentity
    ? liveSnapshot?.project.assets.find(asset => asset.id === audioPreview.assetId &&
        asset.kind === 'audio' && asset.sha256 === audioPreview.sha256 &&
        !editorProjectStore.isAssetDeletePending(asset.id)) : undefined;
  const imageAsset = mediaPreviewAvailable && imagePreview?.projectIdentity === projectIdentity && view === 'browser'
    ? liveSnapshot?.project.assets.find((asset): asset is ImageAsset => asset.id === imagePreview.assetId &&
        asset.kind === 'image' && Boolean(asset.sha256) && !editorProjectStore.isAssetDeletePending(asset.id)) : undefined;
  useLayoutEffect(() => {
    if (audioPreview && !audioAsset) setAudioPreview(null);
    if (imagePreview && !imageAsset) setImagePreview(null);
  }, [audioAsset, audioPreview, imageAsset, imagePreview]);

  const startAudioPreview = (asset: Asset) => {
    if (!mediaPreviewAvailable || asset.kind !== 'audio' || !asset.sha256 ||
      editorProjectStore.isAssetDeletePending(asset.id)) return;
    setAnimationPreview(null);
    setAudioPreview({ projectIdentity, assetId: asset.id, sha256: asset.sha256, requestId: ++nextAudioRequest.current });
  };

  const thumbnailProjectRoot = snapshot?.projectRoot;
  const thumbnailProjectId = snapshot?.project.id;
  const items = useMemo(
    () => {
      if (!snapshot) return [];
      const source = selectAssetLibraryItems(snapshot.project, compactImport ? 'all' : category);
      if (!compactImport || workbenchCategory === 'all') return source;
      const backgroundIds = new Set(snapshot.project.shots.flatMap(shot => {
        const background = shot.layers.find(layer => layer.id === shot.backgroundLayerId)?.source;
        return background?.kind === 'asset' ? [background.assetId] : [];
      }));
      return source.filter(item => {
        if (item.kind === 'animation') return workbenchCategory === 'animation';
        const { asset, category: kind } = item.entry;
        if (asset.kind === 'audio') return workbenchCategory === 'audio';
        if (kind === 'character' || (asset.kind === 'image' && asset.usage === 'character')) return workbenchCategory === 'character';
        if ((asset.kind === 'image' && asset.usage === 'background') || backgroundIds.has(asset.id)) return workbenchCategory === 'scenery';
        return workbenchCategory === 'prop';
      });
    },
    [category, compactImport, snapshot, workbenchCategory],
  );
  const counts = useMemo(
    () =>
      snapshot
        ? assetLibraryFilterCounts(snapshot.project)
        : { all: 0, character: 0, background: 0, audio: 0, animation: 0 },
    [snapshot],
  );
  const filterOptions = hideHeading
    ? ASSET_LIBRARY_FILTERS
    : ASSET_LIBRARY_CATEGORIES;
  const unusedFilterApplies = compactImport && workbenchCategory !== 'animation' && workbenchCategory !== 'actions';
  const unusedAssetIds = useMemo(() => {
    if (!snapshot || !unusedFilterApplies || !unusedOnly) return null;
    const references = indexProjectAssetReferences(snapshot.project);
    return new Set(snapshot.project.assets.filter(asset => !references.has(asset.id)).map(asset => asset.id));
  }, [snapshot, unusedFilterApplies, unusedOnly]);
  const visibleItems = useMemo(() => {
    const matches = filterAssetLibraryItems(items, searchQuery, usageApplies ? usageFilter : 'all');
    const filtered = unusedAssetIds ? matches.filter(item => item.kind === 'asset' && unusedAssetIds.has(item.entry.asset.id)) : matches;
    if (!compactImport || browserSort === 'name') return filtered;
    if (browserSort === 'name-descending') return [...filtered].reverse();
    const typeOf = (item: AssetLibraryItem) => item.kind === 'animation' ? 'animation' : item.entry.asset.kind;
    return [...filtered].sort((left, right) => typeOf(left).localeCompare(typeOf(right)));
  }, [browserSort, compactImport, items, searchQuery, unusedAssetIds, usageApplies, usageFilter]);
  const saveImageMetadata = useCallback(
    (
      assetId: string,
      metadata: ImageAssetAuthorMetadata,
    ): { metadata: ImageAssetAuthorMetadata; changed: boolean } => {
      const current = editorProjectStore.getSnapshot();
      if (
        !snapshot ||
        !current ||
        projectInstanceId !== editorProjectStore.getProjectInstanceId() ||
        current.projectRoot !== snapshot.projectRoot ||
        current.project.id !== snapshot.project.id
      ) {
        throw new Error('项目已切换，请重新选择素材后再编辑。');
      }
      const project = updateImageAssetAuthorMetadata(
        current.project,
        assetId,
        metadata,
      );
      const changed = project !== current.project;
      if (changed) editorProjectStore.updateProject(project, 'Edit image asset details');
      const savedAsset = project.assets.find(
        (candidate) => candidate.id === assetId,
      );
      if (!savedAsset || savedAsset.kind !== 'image') {
        throw new Error('找不到已更新的图片素材。');
      }
      setHasUnsavedMetadata(false);
      return {
        metadata: { name: savedAsset.name, usage: savedAsset.usage, keywords: savedAsset.keywords },
        changed,
      };
    },
    [projectInstanceId, snapshot],
  );
  const saveAudioMetadata = useCallback(
    (
      assetId: string,
      metadata: AudioAssetAuthorMetadata,
    ): { metadata: AudioAssetAuthorMetadata; changed: boolean } => {
      const current = editorProjectStore.getSnapshot();
      if (
        !snapshot ||
        !current ||
        projectInstanceId !== editorProjectStore.getProjectInstanceId() ||
        current.projectRoot !== snapshot.projectRoot ||
        current.project.id !== snapshot.project.id
      ) {
        throw new Error('项目已切换，请重新选择素材后再编辑。');
      }
      const project = updateAudioAssetAuthorMetadata(
        current.project,
        assetId,
        metadata,
      );
      const changed = project !== current.project;
      if (changed) editorProjectStore.updateProject(project, 'Edit audio asset details');
      const savedAsset = project.assets.find(
        (candidate) => candidate.id === assetId,
      );
      if (!savedAsset || savedAsset.kind !== 'audio') {
        throw new Error('找不到已更新的音频素材。');
      }
      setHasUnsavedMetadata(false);
      return {
        metadata: {
          name: savedAsset.name,
          usage: savedAsset.usage ?? 'uncategorized',
          keywords: savedAsset.keywords ?? [],
        },
        changed,
      };
    },
    [projectInstanceId, snapshot],
  );
  const saveAnimationMetadata = useCallback(
    (
      definitionId: string,
      metadata: AnimationDefinitionAuthorMetadata,
    ): { metadata: AnimationDefinitionAuthorMetadata; changed: boolean } => {
      const current = editorProjectStore.getSnapshot();
      if (
        !snapshot ||
        !current ||
        projectInstanceId !== editorProjectStore.getProjectInstanceId() ||
        current.projectRoot !== snapshot.projectRoot ||
        current.project.id !== snapshot.project.id
      ) {
        throw new Error('项目已切换，请重新选择动画后再编辑。');
      }
      const project = updateAnimationDefinitionAuthorMetadata(
        current.project,
        definitionId,
        metadata,
      );
      const changed = project !== current.project;
      if (changed) editorProjectStore.updateProject(project, 'Edit animation definition details');
      const savedAnimation = project.animations.find(
        (candidate) => candidate.id === definitionId,
      );
      if (!savedAnimation) {
        throw new Error('找不到已更新的动画定义。');
      }
      setHasUnsavedAnimationDraft(false);
      return {
        metadata: {
          name: savedAnimation.name,
          usage: savedAnimation.usage ?? 'uncategorized',
          keywords: savedAnimation.keywords ?? [],
        },
        changed,
      };
    },
    [projectInstanceId, snapshot],
  );
  const isPortraitBrowser = hideHeading && !compactImport && view === 'browser';
  const totalPages = isPortraitBrowser
    ? assetLibraryPageCount(visibleItems.length)
    : 1;
  const currentPage = isPortraitBrowser
    ? Math.max(1, Math.min(page, totalPages))
    : 1;
  const pageItems = useMemo(
    () =>
      isPortraitBrowser
        ? paginateAssetLibraryEntries(visibleItems, currentPage)
        : visibleItems,
    [currentPage, isPortraitBrowser, visibleItems],
  );
  const visibleItemIds = useMemo(() => pageItems.map(item => item.id), [pageItems]);
  const browserSelection = useAssetBrowserSelection(projectIdentity, visibleItemIds);
  useLayoutEffect(() => {
    setAnimationPreview(current => current && current.projectIdentity === projectIdentity && view === 'browser' &&
      !flaReviewOpen && visibleItemIds.includes(current.itemId) ? current : null);
  }, [flaReviewOpen, projectIdentity, view, visibleItemIds]);
  const definitionDetailsAnimation =
    animationDetails?.projectIdentity === projectIdentity && view === 'browser'
      ? snapshot?.project.animations.find(
          (candidate) => candidate.id === animationDetails.definitionId,
        ) ?? null
      : null;
  useLayoutEffect(() => {
    if (animationDetails && !definitionDetailsAnimation) {
      setAnimationDetails(null);
      setHasUnsavedAnimationDraft(false);
    }
  }, [animationDetails, definitionDetailsAnimation]);
  const selectedItems = pageItems.filter(item => browserSelection.selectedIds.has(item.id));
  const batchImages = selectedImages(selectedItems);
  const batchKey = JSON.stringify([projectIdentity, selectedItems.map(item => item.id).sort()]);
  const activeRenameDraft = renameDraft?.projectIdentity === projectIdentity ? renameDraft : null;
  useEffect(() => {
    setBatchTarget(current => current === batchKey ? current : null);
  }, [batchKey]);
  useEffect(() => {
    setRenameDraft(current => current && current.projectIdentity === projectIdentity &&
      snapshot?.project.assets.some(asset => asset.id === current.assetId) ? current : null);
  }, [projectIdentity, snapshot]);

  const pageEntries = useMemo(
    () => pageItems.flatMap((item) => item.kind === 'asset' ? [item.entry] : []),
    [pageItems],
  );
  const isSearchActive = searchQuery.trim().length > 0;
  const isUsageFilterActive =
    usageApplies && usageFilter !== 'all';
  const isEntireLibraryEmpty = !isSearchActive && counts.all === 0;
  const selectedAsset = useMemo(
    () =>
      snapshot?.project.assets.find(
        (asset) => asset.id === selectedAssetId,
      ) ?? null,
    [selectedAssetId, snapshot],
  );
  const localReferences = useMemo(
    () =>
      snapshot && selectedAsset
        ? scanAssetReferences(snapshot.project, selectedAsset.id)
        : [],
    [selectedAsset, snapshot],
  );
  const references =
    authoritativeReferences.length > 0
      ? authoritativeReferences
      : localReferences;

  const selectedSourceEvidence = snapshot && selectedAsset?.kind === 'image' ? <PartSourceEvidenceDetails
    key={JSON.stringify([projectIdentity, selectedAsset.id])}
    project={snapshot.project} projectRoot={snapshot.projectRoot} source={{ kind: 'image', assetId: selectedAsset.id }}
    disabled={busy || editorProjectStore.isAssetDeletePending(selectedAsset.id)}
    save={async (assetId, version, input) => {
      const before = editorProjectStore.getSnapshot();
      if (projectInstanceId !== editorProjectStore.getProjectInstanceId() || snapshot.projectRoot !== before?.projectRoot) throw new Error('工程已切换。');
      if (!await verifyPartSourceFile(window.pandaStage?.assets, before.projectRoot, assetId, version)) throw new Error('文件不存在或已换版，未保存记录。');
      editorProjectStore.editProject(project => recordPartSourceEvidence(project, assetId, version, input), {
        label: '记录素材许可依据', guard: { snapshot: before, projectInstanceId, onStale: () => new Error('工程已修改，请重新核对。') },
      });
    }} /> : undefined;

  const latestSelectedAssetIdRef = useRef(selectedAssetId);
  latestSelectedAssetIdRef.current = selectedAssetId;
  const latestAnimationDetailsRef = useRef(animationDetails);
  latestAnimationDetailsRef.current = animationDetails;

  const closeSelectedDetails = useCallback(
    async (returnFocus = true, discardDraft = false): Promise<boolean> => {
      const startingInstance = editorProjectStore.getProjectInstanceId();
      const startingProject = editorProjectStore.getSnapshot();
      const startingAssetId = selectedAssetId;
      if (hasUnsavedMetadata && !discardDraft) {
        const confirmed = await requestConfirm({
          title: '放弃未保存的素材更改',
          description: '放弃尚未保存的素材更改？',
          confirmLabel: '放弃更改',
          danger: true,
        });
        if (!confirmed) return false;
        const currentProject = editorProjectStore.getSnapshot();
        if (
          editorProjectStore.getProjectInstanceId() !== startingInstance ||
          currentProject?.projectRoot !== startingProject?.projectRoot ||
          currentProject?.project.id !== startingProject?.project.id ||
          latestSelectedAssetIdRef.current !== startingAssetId ||
          (startingAssetId !== null &&
            !currentProject?.project.assets.some((asset) => asset.id === startingAssetId))
        ) {
          return false;
        }
      }
      setHasUnsavedMetadata(false);
      pendingFocusReturnAssetId.current = returnFocus
        ? lastOpenedAssetId.current ?? selectedAssetId
        : null;
      setSelectedDetailsOpen(false);
      onViewChange('browser');
      return true;
    },
    [hasUnsavedMetadata, onViewChange, requestConfirm, selectedAssetId],
  );

  const focusAssetCard = useCallback((assetId: string): void => {
    if (typeof document === 'undefined') return;
    const library = document.querySelector<HTMLElement>(
      '[data-testid="asset-library"]',
    );
    const browserItem = Array.from(library?.querySelectorAll<HTMLElement>('[data-asset-browser-item-id]') ?? [])
      .find(candidate => candidate.dataset.assetBrowserItemId === assetId);
    const card = browserItem?.querySelector<HTMLElement>('[data-asset-browser-target]') ?? (library
      ? Array.from(
          library.querySelectorAll<HTMLElement>('[data-asset-id]'),
        ).find((candidate) => candidate.dataset.assetId === assetId)
      : null);
    (card ?? library?.querySelector<HTMLElement>('input[type="search"]'))?.focus({ preventScroll: true });
  }, []);

  const closeAnimationDetails = useCallback(
    async (itemId: string, discardDraft = false): Promise<boolean> => {
      const startingInstance = editorProjectStore.getProjectInstanceId();
      const startingProject = editorProjectStore.getSnapshot();
      const startingDefinitionId = animationDetails?.definitionId ?? null;
      if (hasUnsavedAnimationDraft && !discardDraft) {
        const confirmed = await requestConfirm({
          title: '放弃未保存的动画更改',
          description: '放弃尚未保存的动画更改？',
          confirmLabel: '放弃更改',
          danger: true,
        });
        if (!confirmed) return false;
        const currentProject = editorProjectStore.getSnapshot();
        const latestDetails = latestAnimationDetailsRef.current;
        if (
          editorProjectStore.getProjectInstanceId() !== startingInstance ||
          currentProject?.projectRoot !== startingProject?.projectRoot ||
          currentProject?.project.id !== startingProject?.project.id ||
          latestDetails?.definitionId !== startingDefinitionId ||
          latestDetails?.itemId !== itemId ||
          (startingDefinitionId !== null &&
            !currentProject?.project.animations.some(
              (candidate) => candidate.id === startingDefinitionId,
            ))
        ) {
          return false;
        }
      }
      const position = latestAnimationDetailsRef.current?.scrollTop ?? animationDetails?.scrollTop ?? 0;
      setHasUnsavedAnimationDraft(false);
      setAnimationDetails(null);
      window.requestAnimationFrame(() => {
        if (assetContent.current) assetContent.current.scrollTop = position;
        focusAssetCard(itemId);
      });
      return true;
    },
    [animationDetails?.definitionId, animationDetails?.scrollTop, focusAssetCard, hasUnsavedAnimationDraft, requestConfirm],
  );

  const clearSelectedAsset = useCallback(async (): Promise<boolean> => {
    if (selectedDetailsOpen && !(await closeSelectedDetails(false))) return false;
    if (definitionDetailsAnimation && animationDetails && !(await closeAnimationDetails(animationDetails.itemId))) {
      return false;
    }
    pendingFocusReturnAssetId.current = null;
    setSelectedAssetId(null);
    setSelectedDetailsOpen(false);
    setHasUnsavedMetadata(false);
    setHasUnsavedAnimationDraft(false);
    setAuthoritativeReferences([]);
    return true;
  }, [animationDetails, closeAnimationDetails, closeSelectedDetails, definitionDetailsAnimation, selectedDetailsOpen]);

  const reportMetadataDraftChange = useCallback(
    (assetId: string, dirty: boolean): void => {
      if (assetId === selectedAssetId) setHasUnsavedMetadata(dirty);
    },
    [selectedAssetId],
  );

  const reportAnimationDraftChange = useCallback(
    (definitionId: string, dirty: boolean): void => {
      if (
        animationDetails?.projectIdentity === projectIdentity &&
        animationDetails.definitionId === definitionId
      ) {
        setHasUnsavedAnimationDraft(dirty);
      }
    },
    [animationDetails, projectIdentity],
  );
  const closeAnimationPreview = () => {
    setAnimationPreview(null);
    if (definitionDetailsAnimation) {
      window.requestAnimationFrame(() => {
        document.querySelector<HTMLElement>('[data-testid="animation-definition-preview"]')?.focus({ preventScroll: true });
      });
    }
  };

  const selectCategory = async (nextCategory: AssetLibraryFilter): Promise<void> => {
    if (!(await clearSelectedAsset())) return;
    dismissBriefStatus();
    setCategory(nextCategory);
    const nextScope =
      nextCategory === 'all' ? 'all' : nextCategory === 'audio' ? 'audio' : 'visual';
    const nextAllowed = usageFilterOptionsForScope(nextScope);
    if (usageFilter !== 'all' && !nextAllowed.some((option) => option.value === usageFilter)) {
      setUsageFilter('all');
    }
    setUsageFilterMenuOpen(false);
    setPage(1);
  };

  const chooseWorkbenchCategory = async (next: WorkbenchAssetFilter): Promise<void> => {
    if (!(await clearSelectedAsset())) return;
    dismissBriefStatus();
    setWorkbenchCategory(next);
    setCategory(next === 'audio' || next === 'animation' ? next : 'all');
    if (next === 'animation' || next === 'actions') setUnusedOnly(false);
    const nextScope =
      next === 'actions'
        ? 'none'
        : next === 'all'
          ? 'all'
          : next === 'audio'
            ? 'audio'
            : 'visual';
    const nextAllowed = usageFilterOptionsForScope(nextScope);
    if (usageFilter !== 'all' && !nextAllowed.some((option) => option.value === usageFilter)) {
      setUsageFilter('all');
    }
    setUsageFilterMenuOpen(false);
    setPage(1);
  };

  const updateSearchQuery = async (nextQuery: string): Promise<void> => {
    if (!(await clearSelectedAsset())) return;
    setSearchQuery(nextQuery);
    setPage(1);
  };

  const updateUsageFilter = async (
    nextUsage: AssetLibraryUsageFilter,
  ): Promise<boolean> => {
    if (!usageApplies || !(await clearSelectedAsset())) return false;
    setUsageFilter(nextUsage);
    setPage(1);
    return true;
  };

  const goToPage = async (requestedPage: number): Promise<void> => {
    if (!isPortraitBrowser) return;
    const nextPage = Math.max(1, Math.min(requestedPage, totalPages));
    if (nextPage === currentPage) return;
    const nextItems = paginateAssetLibraryEntries(
      visibleItems,
      nextPage,
    );
    if (selectedDetailsOpen && !(await closeSelectedDetails(false))) return;
    setPage(nextPage);
    if (
      selectedAssetId &&
      !nextItems.some((item) => item.kind === 'asset' && item.entry.asset.id === selectedAssetId)
    ) {
      setSelectedAssetId(null);
      setAuthoritativeReferences([]);
    }
  };

  useEffect(() => {
    if (
      selectedAssetId &&
      (!compactImport || view !== 'details' || !snapshot?.project.assets.some(asset => asset.id === selectedAssetId)) &&
      !pageEntries.some((entry) => entry.asset.id === selectedAssetId)
    ) {
      let cancelled = false;
      void (async () => {
        if (!(await closeSelectedDetails(false)) || cancelled) return;
        setSelectedAssetId(null);
        setSelectedDetailsOpen(false);
        setHasUnsavedMetadata(false);
        setAuthoritativeReferences([]);
      })();
      return () => { cancelled = true; };
    }
    return undefined;
  }, [closeSelectedDetails, compactImport, pageEntries, selectedAssetId, snapshot, view]);

  useEffect(() => {
    if (page <= totalPages) return;
    setPage(totalPages);
  }, [page, totalPages]);

  useEffect(() => {
    if (!selectedDetailsOpen || (compactImport && view !== 'details')) return;
    const firstInput = detailsDialogRef.current?.querySelector<HTMLElement>(
      'input:not(:disabled), select:not(:disabled)',
    );
    const firstButton = detailsDialogRef.current?.querySelector<HTMLElement>(
      'button:not(:disabled), summary',
    );
    (firstInput ?? firstButton ?? detailsDialogRef.current)?.focus();
  }, [compactImport, selectedAssetId, selectedDetailsOpen, view]);

  useEffect(() => {
    if (!selectedDetailsOpen || (compactImport && view !== 'details')) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.key !== 'Escape' || event.isComposing || (compactImport &&
        (!(event.target instanceof Node) || !detailsDialogRef.current?.contains(event.target)))) return;
      event.preventDefault();
      event.stopPropagation();
      void closeSelectedDetails();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [closeSelectedDetails, compactImport, selectedDetailsOpen, view]);

  useEffect(() => {
    if (selectedDetailsOpen || !pendingFocusReturnAssetId.current) return;
    const assetId = pendingFocusReturnAssetId.current;
    pendingFocusReturnAssetId.current = null;
    focusAssetCard(assetId);
  }, [focusAssetCard, selectedDetailsOpen]);

  useEffect(() => {
    let active = true;
    setThumbnails({});
    if (!thumbnailProjectRoot) return;
    const requested = new Map<string, { sha256: string | undefined }>();
    // Bulk thumbnail display is faster on the original reader in the
    // packaged grid. Keep the protocol experiment independent of Canvas.
    const useProtocol = new URLSearchParams(window.location.search).get('protocolThumbnails') === '1';
    const urls = new Map<string, string>();
    const isCurrentInput = (assetId: string, sha256: string | undefined) => {
      if (!active || editorProjectStore.getProjectInstanceId() !== projectInstanceId) return false;
      const current = editorProjectStore.getSnapshot();
      return current?.projectRoot !== thumbnailProjectRoot || current.project.id !== thumbnailProjectId ||
        current.project.assets.some(asset => asset.id === assetId && asset.sha256 === sha256);
    };
    requestVisibleThumbnail.current = async (assetId, sha256, force) => {
      if (!isCurrentInput(assetId, sha256)) return;
      const previous = requested.get(assetId);
      if (!force && previous && previous.sha256 === sha256) return;
      const request = { sha256 };
      requested.set(assetId, request);
      const previousUrl = urls.get(assetId);
      if (previousUrl) {
        urls.delete(assetId);
        URL.revokeObjectURL(previousUrl);
      }
      setThumbnails(current => ({ ...current, [assetId]: { status: 'loading' } }));
      let thumbnail: ThumbnailState;
      try {
        const assets = window.pandaStage.assets;
        const source = { projectRoot: thumbnailProjectRoot, assetId, sha256 };
        const display = useProtocol && sha256 && assets.displayImage
          ? await assets.displayImage({ ...source, sha256, purpose: 'thumbnail' }) : undefined;
        if (display?.status === 'ready') {
          // The grid can unmount and later re-show this card. Consume its
          // single-use ticket now and keep just a browser-owned Blob URL.
          const response = await fetch(display.url, { credentials: 'omit' });
          if (response.ok) {
            const blob = await response.blob();
            if (requested.get(assetId) !== request || !isCurrentInput(assetId, sha256)) return;
            const url = URL.createObjectURL(blob);
            urls.set(assetId, url);
            thumbnail = { status: 'ready', dataUrl: url };
          } else if (response.status === 404) {
            thumbnail = thumbnailStateFromResponse(await response.json());
          } else thumbnail = { status: 'missing', reason: 'error' };
        } else if (display?.status === 'stale') thumbnail = { status: 'missing', reason: 'error' };
        else thumbnail = thumbnailStateFromResponse(await assets.readThumbnail(source));
      } catch {
        thumbnail = { status: 'missing', reason: 'error' };
      }
      if (requested.get(assetId) !== request || !isCurrentInput(assetId, sha256)) return;
      setThumbnails(existing => ({ ...existing, [assetId]: thumbnail }));
      return thumbnail;
    };
    return () => {
      active = false;
      for (const url of urls.values()) URL.revokeObjectURL(url);
      requestVisibleThumbnail.current = async () => undefined;
    };
  }, [projectIdentity, projectInstanceId, thumbnailProjectId, thumbnailProjectRoot]);

  const hasSnapshot = Boolean(snapshot);
  useEffect(() => {
    if (!hasSnapshot) return;
    const requestThumbnail = (assetId: string) => {
      if (thumbnailInputs.has(assetId)) void requestVisibleThumbnail.current(assetId, thumbnailInputs.get(assetId));
    };
    if (!compactImport) {
      thumbnailInputs.forEach((_hash, assetId) => requestThumbnail(assetId));
      return;
    }
    if (selectedAssetId) requestThumbnail(selectedAssetId);
    const scroller = assetContent.current;
    if (!scroller) return;
    const cards = scroller.querySelectorAll<HTMLElement>('[data-asset-kind="image"]');
    const requestCardThumbnail = (card: Element) => {
      const assetId = card.getAttribute('data-asset-id');
      if (assetId) requestThumbnail(assetId);
    };
    const observer = typeof IntersectionObserver !== 'undefined'
      ? new IntersectionObserver(observations => {
          for (const observation of observations) {
            if (!observation.isIntersecting) continue;
            observer?.unobserve(observation.target);
            requestCardThumbnail(observation.target);
          }
        }, { root: scroller, rootMargin: '96px 0px' })
      : null;
    if (observer) cards.forEach(card => observer.observe(card));
    else cards.forEach(requestCardThumbnail);
    return () => observer?.disconnect();
  }, [compactImport, hasSnapshot, pageItems, projectIdentity, selectedAssetId, thumbnailInputs, view]);

  const openAssetDetails = (assetId: string, itemId?: string): void => {
    setSelectedAssetId(assetId);
    setAnimationPreview(null);
    setSelectedDetailsOpen(true);
    setHasUnsavedMetadata(false);
    setAuthoritativeReferences([]);
    lastOpenedAssetId.current = itemId ?? assetId;
    pendingFocusReturnAssetId.current = null;
    if (compactImport || !hideHeading) onViewChange('details');
    else onViewChange('browser');
  };

  const selectAsset = (assetId: string, itemId?: string): boolean => {
    if (editorProjectStore.isAssetDeletePending(assetId)) return false;
    if (selectedDetailsOpen && selectedAssetId !== assetId) {
      if (hasUnsavedMetadata) {
        const target = {
          instance: editorProjectStore.getProjectInstanceId(),
          projectRoot: editorProjectStore.getSnapshot()?.projectRoot ?? null,
          projectId: editorProjectStore.getSnapshot()?.project.id ?? null,
          assetId,
          itemId,
        };
        void (async () => {
          const confirmed = await requestConfirm({
            title: '放弃未保存的素材更改',
            description: '放弃尚未保存的素材更改并打开所选素材？',
            confirmLabel: '放弃并打开',
            danger: true,
          });
          if (!confirmed) return;
          const current = editorProjectStore.getSnapshot();
          if (
            target.instance === null ||
            target.projectRoot === null ||
            target.projectId === null ||
            editorProjectStore.getProjectInstanceId() !== target.instance ||
            !current ||
            current.projectRoot !== target.projectRoot ||
            current.project.id !== target.projectId
          ) {
            return;
          }
          if (
            !current.project.assets.some((asset) => asset.id === target.assetId) ||
            editorProjectStore.isAssetDeletePending(target.assetId)
          ) {
            setStatus('该素材已变更，请重新选择。');
            return;
          }
          openAssetDetails(target.assetId, target.itemId);
        })();
        return false;
      }
      void closeSelectedDetails(false, true);
    }
    openAssetDetails(assetId, itemId);
    return true;
  };

  const playheadAtStart = useSyncExternalStore(
    timelineUiStore.subscribeTime,
    () => !compactImport || timelineUiStore.getSnapshot().currentTimeMs === 0,
    () => true,
  );

  const display = preference?.display ?? (workbenchCategory === 'audio' || workbenchCategory === 'actions' ? 'list' : 'grid');
  const isCurrentLibraryProject = () => {
    const current = editorProjectStore.getSnapshot();
    return current && snapshot && current.projectRoot === snapshot.projectRoot &&
      current.project.id === snapshot.project.id && editorProjectStore.getProjectInstanceId() === projectInstanceId;
  };
  const findCurrentItem = (itemId: string) => view === 'browser' && isCurrentLibraryProject() && editorProjectStore.getSnapshot()?.project === snapshot?.project
    ? pageItems.find(candidate => candidate.id === itemId) : undefined;
  const placementReason = (item: AssetLibraryItem, atStart = playheadAtStart): string | undefined => {
    if (item.kind === 'asset' && editorProjectStore.isAssetDeletePending(item.entry.asset.id)) return '正在删除此素材';
    if (!shotStore.getCurrentShotId()) return '请先选择镜头';
    if (item.kind === 'asset' && item.entry.asset.kind === 'video') return '视频可在素材详情中查看';
    if (item.kind === 'asset' && item.entry.asset.kind === 'image' && !atStart) return '请先将播放头移到镜头开头';
    return undefined;
  };
  const activateItem = (target: AssetLibraryItem, explicitImage = false) => {
    const item = findCurrentItem(target.id);
    if (busy || !item) return;
    if (item.kind === 'asset' && item.entry.asset.kind === 'video') { selectAsset(item.entry.asset.id, item.id); return; }
    const currentTimeMs = timelineUiStore.getSnapshot().currentTimeMs;
    const disabledReason = placementReason(item, currentTimeMs === 0);
    if (disabledReason) { setStatus(disabledReason); return; }
    try {
      if (item.kind === 'asset' && item.entry.asset.kind === 'audio') {
        audioClipStore.create(item.entry.asset.id, 'sfx', currentTimeMs);
      } else if (explicitImage && item.kind === 'asset' && item.entry.asset.kind === 'image') {
        layerStore.createExplicitImage(item.entry.asset.id, { x: PROJECT_WIDTH / 2, y: PROJECT_HEIGHT / 2 });
      } else {
        layerStore.createFromAsset({
          ...(item.kind === 'animation'
            ? { version: 3 as const, type: 'animation' as const, animationId: item.animation.id, startTimeMs: currentTimeMs }
            : item.entry.dropPayload),
          position: { x: PROJECT_WIDTH / 2, y: PROJECT_HEIGHT / 2 },
        });
      }
      setStatus('');
    } catch (error) {
      setStatus(error instanceof Error ? error.message : '无法放入镜头。');
    }
  };

  const itemCommands = (item: AssetLibraryItem): AssetObjectCommand[] => {
    const commands: AssetObjectCommand[] = [];
    if (item.kind === 'animation') {
      commands.push({ id: 'preview-animation', label: '预览动画', reason: mediaPreviewAvailable ? undefined : '请先停止舞台播放',
        run: () => {
          if (!mediaPreviewAvailable || !findCurrentItem(item.id)) return false;
          closeAudioPreview();
          setAnimationPreview({ projectIdentity, itemId: item.id });
          return true;
        } });
      commands.push({ id: 'details', label: '动画详情', run: () => {
        if (!findCurrentItem(item.id)) return false;
        setAnimationPreview(null);
        setAnimationDetails({
          projectIdentity,
          itemId: item.id,
          definitionId: item.animation.id,
          scrollTop: assetContent.current?.scrollTop ?? 0,
        });
        return true;
      } });
    } else if (item.entry.asset.kind !== 'video') {
      const asset = item.entry.asset;
      commands.push({ id: 'preview-media', label: item.entry.asset.kind === 'audio' ? '试听' : '查看原图',
        reason: !asset.sha256 ? '缺少文件校验信息，请先在素材详情中恢复' :
          mediaPreviewAvailable && !editorProjectStore.isAssetDeletePending(asset.id) ? undefined : '暂时无法预览此素材',
        run: () => {
          const current = findCurrentItem(item.id);
          if (current?.kind !== 'asset' || !mediaPreviewAvailable) return false;
          const target = current.entry.asset;
          if (!target.sha256 || editorProjectStore.isAssetDeletePending(target.id)) return false;
          if (target.kind === 'audio') {
            startAudioPreview(target);
            return false;
          }
          if (target.kind !== 'image') return false;
          closeAudioPreview();
          setAnimationPreview(null);
          setImagePreview({ projectIdentity, assetId: target.id, itemId: current.id });
          return true;
        } });
    }
    if (item.kind !== 'asset' || item.entry.asset.kind !== 'video') {
      commands.push({ id: 'place', label: '放入镜头', reason: busy ? '等待当前操作完成' : placementReason(item), run: () => activateItem(item) });
    }
    if (item.kind === 'asset') {
      if (item.entry.dropPayload.type === 'character-expression' && item.entry.asset.kind === 'image') {
        commands.push({ id: 'place-image', label: '作为普通图片放入镜头', reason: busy ? '等待当前操作完成' : placementReason(item),
          run: () => activateItem(item, true) });
      }
      commands.push({ id: 'details', label: '素材详情', reason: editorProjectStore.isAssetDeletePending(item.entry.asset.id) ? '正在删除此素材' : undefined, run: () => {
        const current = findCurrentItem(item.id);
        if (current?.kind !== 'asset') return false;
        return selectAsset(current.entry.asset.id, current.id);
      } });
      const selection = browserSelection.selectedIds.has(item.id) ? selectedItems : [item];
      const images = selectedImages(selection);
      const targetCount = images?.length ?? selection.length;
      const deleting = editorProjectStore.isAssetDeletePending(item.entry.asset.id);
      if (targetCount === 1 && item.entry.asset.kind === 'image') {
        commands.push({ id: 'rename', label: '重命名', reason: deleting ? '正在删除此素材' : undefined, run: () => openInlineRename(item.id) });
      }
      if (images && targetCount > 1) {
        commands.push({ id: 'batch', label: '批量整理…', run: () => {
          if (!findCurrentItem(item.id)) return false;
          batchInvoker.current = item.id;
          setBatchTarget(batchKey);
          return true;
        } });
      }
      const selectionAssets = selection
        .filter((entry): entry is Extract<typeof entry, { kind: 'asset' }> => entry.kind === 'asset')
        .map((entry) => entry.entry.asset);
      if (targetCount === 1) {
        commands.push({ id: 'delete', label: '删除素材…', danger: true, reason: busy || editorProjectStore.getPendingAssetDeleteId() !== null ? '等待当前操作完成' : undefined,
          run: () => { if (findCurrentItem(item.id)) void deleteSelected(item.entry.asset.id); } });
      } else if (selectionAssets.length > 1) {
        commands.push({
          id: 'batch-delete',
          label: `批量删除 ${selectionAssets.length} 项素材…`,
          danger: true,
          reason:
            busy || editorProjectStore.getPendingAssetDeleteId() !== null
              ? '等待当前操作完成'
              : !window.pandaStage?.assets?.deleteBatch ? '当前环境不支持批量删除' : undefined,
          run: () => {
            void deleteSelectedBatch(selectionAssets.map((asset) => asset.id));
          },
        });
      }
    }
    return commands;
  };

  const openInlineRename = (itemId: string): boolean => {
    const item = findCurrentItem(itemId);
    if (item?.kind !== 'asset' || item.entry.asset.kind !== 'image' || selectedDetailsOpen ||
      editorProjectStore.isAssetDeletePending(item.entry.asset.id)) return false;
    if (activeRenameDraft?.itemId === itemId) {
      assetContent.current?.querySelector<HTMLInputElement>('[data-testid="asset-inline-rename"]')?.focus();
      return true;
    }
    if (activeRenameDraft && activeRenameDraft.value !== activeRenameDraft.originalName) {
      const targetIdentity = projectIdentity;
      void (async () => {
        const confirmed = await requestConfirm({
          title: '放弃未保存的素材名称',
          description: '放弃尚未保存的素材名称？',
          confirmLabel: '放弃名称更改',
          danger: true,
        });
        if (!confirmed) return;
        const currentProject = editorProjectStore.getSnapshot();
        const currentIdentity = currentProject
          ? JSON.stringify([currentProject.projectRoot, currentProject.project.id, editorProjectStore.getProjectInstanceId()])
          : null;
        if (currentIdentity !== targetIdentity) return;
        const latestItem = findCurrentItem(itemId);
        if (latestItem?.kind !== 'asset' || latestItem.entry.asset.kind !== 'image' ||
          editorProjectStore.isAssetDeletePending(latestItem.entry.asset.id)) return;
        const { id, name } = latestItem.entry.asset;
        setRenameDraft({ projectIdentity: targetIdentity, itemId, assetId: id, originalName: name, value: name });
      })();
      return false;
    }
    const { id, name } = item.entry.asset;
    setRenameDraft({ projectIdentity, itemId, assetId: id, originalName: name, value: name });
    return true;
  };

  const finishInlineRename = (draft: AssetNameDraft) => {
    setRenameDraft(null);
    window.requestAnimationFrame(() => { if (isCurrentLibraryProject()) focusAssetCard(draft.itemId); });
  };

  const saveInlineRename = (draft: AssetNameDraft) => {
    const item = findCurrentItem(draft.itemId);
    if (draft.projectIdentity !== projectIdentity || item?.kind !== 'asset' || item.entry.asset.kind !== 'image' ||
      item.entry.asset.id !== draft.assetId) throw new Error('素材已变更，请重新选择。');
    const asset = item.entry.asset;
    if (asset.name !== draft.originalName) throw new Error('素材名称已变更，请取消后重新编辑。');
    if (!draft.value.trim()) throw new Error('请输入素材名称。');
    saveImageMetadata(asset.id, { name: draft.value, usage: asset.usage, keywords: asset.keywords });
    finishInlineRename(draft);
  };

  const refreshAssetMetadata = useCallback(async (
    assetId: string,
    expected?: AssetMetadataProjectIdentity,
  ): Promise<AssetMetadataRefreshOutcome> => {
    const current = editorProjectStore.getSnapshot();
    if (
      !current ||
      (expected &&
        (current.projectRoot !== expected.projectRoot ||
          current.project.id !== expected.projectId))
    ) {
      return { status: 'stopped', applied: false };
    }
    const asset = current.project.assets.find(
      (candidate) => candidate.id === assetId,
    );
    if (!asset || editorProjectStore.isAssetDeletePending(assetId)) return { status: 'stopped', applied: false };
    const instanceId = editorProjectStore.getProjectInstanceId();
    if (metadataRefreshes.current.get(assetId)?.instanceId === instanceId) {
      return { status: 'stopped', applied: false };
    }
    const request = { instanceId };
    metadataRefreshes.current.set(assetId, request);
    const isCurrent = () => editorProjectStore.getProjectInstanceId() === instanceId &&
      metadataRefreshes.current.get(assetId) === request;
    setBusy(true);
    if (asset.kind === 'image') setRebuildingThumbnails(existing => new Set(existing).add(assetId));
    setMetadataErrors((existing) => {
      if (!(assetId in existing)) return existing;
      const next = { ...existing };
      delete next[assetId];
      return next;
    });
    if (asset.kind === 'audio') setStatus('正在准备配音…');
    try {
      const response =
        await window.pandaStage.assets.refreshMetadata({
          projectRoot: current.projectRoot,
          project: current.project,
          baseRevision: current.revision,
          assetId,
          requestId: crypto.randomUUID(),
        });
      if (!isCurrent()) {
        return { status: 'stopped', applied: false };
      }
      if (!response.ok && asset.kind === 'image') {
        setThumbnails((existing) => ({
          ...existing,
          [assetId]: {
            status: 'missing',
            reason:
              response.error.code === 'ASSET_METADATA_SOURCE_MISSING'
                ? 'source'
                : 'error',
            message: response.error.message,
            ...(response.error.relativePath ?? asset?.relativePath
              ? {
                  relativePath:
                    response.error.relativePath ?? asset?.relativePath,
                }
              : {}),
          },
        }));
      }
      const outcome = applyAssetMetadataResponse(
        response,
        editorProjectStore,
      );
      const ready =
        response.ok && response.result.status === 'ready' && outcome.applied;
      if (asset.kind === 'audio') {
        setMetadataErrors((existing) => {
          if (ready) {
            if (!(assetId in existing)) return existing;
            const next = { ...existing };
            delete next[assetId];
            return next;
          }
          return { ...existing, [assetId]: outcome.status };
        });
      }
      if (ready && asset.kind === 'image') {
        const refreshed = editorProjectStore.getSnapshot()?.project.assets.find(candidate => candidate.id === assetId);
        if (!refreshed) return { status: 'stopped', applied: false };
        const thumbnail = await requestVisibleThumbnail.current(assetId, refreshed.sha256, true);
        if (!isCurrent()) return { status: 'stopped', applied: false };
        if (thumbnail?.status === 'missing' && thumbnail.reason === 'cache') {
          setThumbnails(existing => ({ ...existing, [assetId]: { ...thumbnail, reason: 'error', message: '无法读取重建后的缩略图。' } }));
        }
      } else if (asset.kind === 'audio') {
        setStatus(ready ? '' : outcome.status);
      } else if (response.ok) {
        setThumbnails(existing => ({ ...existing, [assetId]: { status: 'missing', reason: 'error', message: outcome.status } }));
      }
      return {
        status: ready ? 'ready' : 'error',
        applied: outcome.applied,
        ...(ready ? {} : { message: outcome.status }),
      };
    } catch (error) {
      if (!isCurrent()) return { status: 'stopped', applied: false };
      const message =
        error instanceof Error
          ? error.message
          : asset.kind === 'audio'
            ? '无法读取配音。'
            : '缩略图重建失败。';
      if (asset.kind === 'audio') {
        setMetadataErrors((existing) => ({
          ...existing,
          [assetId]: message,
        }));
        setStatus(message);
      } else {
        setThumbnails(existing => ({ ...existing, [assetId]: { status: 'missing', reason: 'error', message } }));
      }
      return { status: 'error', applied: false, message };
    } finally {
      if (metadataRefreshes.current.get(assetId) === request) {
        metadataRefreshes.current.delete(assetId);
        if (asset.kind === 'image' && editorProjectStore.getProjectInstanceId() === instanceId) {
          setRebuildingThumbnails(existing => {
            const next = new Set(existing);
            next.delete(assetId);
            return next;
          });
        }
        if (editorProjectStore.getProjectInstanceId() === instanceId &&
          !Array.from(metadataRefreshes.current.values()).some(operation => operation.instanceId === instanceId)) {
          setBusy(false);
        }
      }
    }
  }, []);

  const refreshAudioMetadataBatch = useCallback(
    (assetIds: readonly string[]) =>
      refreshImportedAudioMetadata(assetIds, {
        getSnapshot: () => editorProjectStore.getSnapshot(),
        refresh: refreshAssetMetadata,
      }),
    [refreshAssetMetadata],
  );

  const deleteSelected = async (targetId = selectedAssetId): Promise<void> => {
    const current = editorProjectStore.getSnapshot();
    const instance = editorProjectStore.getProjectInstanceId();
    const asset = current?.project.assets.find(
      (candidate) => candidate.id === targetId,
    );
    if (busy || editorProjectStore.getPendingAssetDeleteId() !== null || !current || !asset || instance !== projectInstanceId) return;
    const confirmed = await requestConfirm({
      title: '删除素材',
      description: `确认删除素材“${asset.name}”？文件删除后无法撤销。${asset.id === selectedAssetId && hasUnsavedMetadata ? '未保存的编辑也会丢弃。' : ''}`,
      confirmLabel: '删除素材',
      danger: true,
    });
    if (!confirmed) return;
    if (editorProjectStore.getProjectInstanceId() !== instance || editorProjectStore.getSnapshot() !== current) {
      setStatus('素材状态已变更，请重新确认删除。');
      return;
    }
    let release: (() => void) | undefined;
    try {
      release = editorProjectStore.beginAssetDelete(asset.id);
      setStatus('正在删除素材…');
      const response = await window.pandaStage.assets.delete({
        projectRoot: current.projectRoot,
        project: current.project,
        baseRevision: current.revision,
        assetId: asset.id,
      });
      if (editorProjectStore.getProjectInstanceId() !== instance) return;
      const outcome = applyAssetDeleteResponse(
        response,
        editorProjectStore,
      );
      const activeDetails = liveDetailsAssetId.current === asset.id;
      if (activeDetails) setAuthoritativeReferences(outcome.references);
      if (outcome.references.length) {
        setStatus(activeDetails ? '请先解除引用，再删除素材。'
          : `${outcome.status} ${outcome.references.map(reference => reference.label).join('、')}`);
      } else {
        setStatus(response.ok && !response.cleanupResidualPaths.length ? '' : outcome.status);
      }
      if (outcome.applied && activeDetails) {
        setSelectedAssetId(null);
        void closeSelectedDetails(false, true);
      }
    } catch (error) {
      if (editorProjectStore.getProjectInstanceId() !== instance) return;
      setStatus(
        error instanceof Error ? error.message : '素材删除失败。',
      );
    } finally {
      release?.();
    }
  };

  const deleteSelectedBatch = async (assetIds: readonly string[]): Promise<void> => {
    const current = editorProjectStore.getSnapshot();
    const instance = editorProjectStore.getProjectInstanceId();
    const deleteBatch = window.pandaStage?.assets?.deleteBatch;
    const uniqueIds = [...new Set(assetIds)].filter((id) =>
      current?.project.assets.some((candidate) => candidate.id === id),
    );
    if (
      busy ||
      editorProjectStore.getPendingAssetDeleteId() !== null ||
      !current ||
      !deleteBatch ||
      uniqueIds.length === 0 ||
      instance !== projectInstanceId
    ) {
      return;
    }
    const confirmed = await requestConfirm({
      title: '批量删除素材',
      description: `确认批量删除所选 ${uniqueIds.length} 项素材？仍被引用的素材会自动保留，已删除文件无法撤销。`,
      confirmLabel: '批量删除',
      danger: true,
    });
    if (!confirmed) return;
    if (
      editorProjectStore.getProjectInstanceId() !== instance ||
      editorProjectStore.getSnapshot() !== current
    ) {
      setStatus('素材状态已变更，请重新确认批量删除。');
      return;
    }
    let release: (() => void) | undefined;
    try {
      release = editorProjectStore.beginAssetDeleteBatch(uniqueIds);
      setStatus(`正在批量删除 ${uniqueIds.length} 项素材…`);
      const response = await deleteBatch({
        projectRoot: current.projectRoot,
        project: current.project,
        baseRevision: current.revision,
        assetIds: uniqueIds,
      });
      if (editorProjectStore.getProjectInstanceId() !== instance) return;
      const outcome = applyBatchAssetDeleteResponse(response, editorProjectStore);
      setStatus(outcome.status);
      if (outcome.applied) {
        browserSelection.clear();
        if (selectedAssetId && outcome.deletedAssetIds.includes(selectedAssetId)) {
          setSelectedAssetId(null);
          void closeSelectedDetails(false, true);
        }
      }
    } catch (error) {
      if (editorProjectStore.getProjectInstanceId() !== instance) return;
      setStatus(error instanceof Error ? error.message : '批量素材删除失败。');
    } finally {
      release?.();
    }
  };

  const openFlaReview = (): void => {
    if (flaInspectionOperation.current || busy) return;
    if (!snapshot) {
      setStatus('Open a Panda Stage project before reviewing an FLA.');
      return;
    }
    const activeElement = document.activeElement;
    flaReviewFocusReturnTarget.current =
      activeElement instanceof HTMLElement && activeElement !== document.body
        ? activeElement
        : null;
    const lifecycle =
      flaInspectionLifecycle.current ??
      (flaInspectionLifecycle.current = new FlaInspectionLifecycle(
        window.pandaStage.fla,
      ));
    const operation = lifecycle.start();
    flaInspectionOperation.current = operation;
    setFlaInspection(operation);
    // Keep the Asset Library as the background while the native chooser owns
    // the interaction. Main resolves this only after a source is selected.
    setFlaReviewOpen(false);
    void operation.inspectionStarted.then(() => {
      if (flaInspectionOperation.current === operation) {
        setFlaReviewOpen(true);
      }
    });
    void operation.response.then(
      (nextResponse) => {
        if (
          isFlaInspectionUserCancelled(nextResponse) &&
          flaInspectionOperation.current === operation
        ) {
          closeFlaReview();
        }
      },
      () => undefined,
    );
  };

  const openCrossProjectImport = useCallback(async (): Promise<void> => {
    const current = editorProjectStore.getSnapshot();
    const openInstanceId = editorProjectStore.getProjectInstanceId();
    if (!current || openInstanceId === null) {
      setStatus('请先打开一个 Panda Stage 项目。');
      return;
    }
    try {
      const response =
        await window.pandaStage.projectResourceImport.chooseSource({
          projectRoot: current.projectRoot,
          project: current.project,
          baseRevision: current.revision,
          openInstanceId,
        });
      if (!response.ok) {
        setStatus(response.error.message);
        return;
      }
      if (response.status === 'cancelled') return;
      setCrossProjectImportSession({
        sourceToken: response.sourceToken,
        sourceProjectName: response.sourceProjectName,
        items: response.items,
      });
    } catch (error) {
      setStatus(
        error instanceof Error ? error.message : '选择来源工程失败。',
      );
    }
  }, []);

  useEffect(() => {
    if (
      crossProjectImportRequestToken === undefined ||
      crossProjectImportRequestToken === lastCrossProjectImportRequest.current
    ) {
      return;
    }
    lastCrossProjectImportRequest.current = crossProjectImportRequestToken;
    void openCrossProjectImport();
  }, [crossProjectImportRequestToken, openCrossProjectImport]);

  useEffect(() => {
    if (
      flaReviewRequestToken === undefined ||
      flaReviewRequestToken === lastFlaReviewRequest.current
    ) {
      return;
    }
    lastFlaReviewRequest.current = flaReviewRequestToken;
    openFlaReview();
  }, [flaReviewRequestToken, openFlaReview]);

  useEffect(() => {
    if (!compactImport && view !== 'browser' && flaReviewOpen) closeFlaReview();
  }, [closeFlaReview, compactImport, flaReviewOpen, view]);

  const lastBrowserRequest = useRef(browserRequestToken ?? 0);
  useEffect(() => {
    if (browserRequestToken === undefined || browserRequestToken === lastBrowserRequest.current) return;
    lastBrowserRequest.current = browserRequestToken;
    void (async () => {
      if (selectedDetailsOpen && !(await closeSelectedDetails(true))) return;
      if (definitionDetailsAnimation && animationDetails) {
        if (!(await closeAnimationDetails(animationDetails.itemId))) return;
      }
      onViewChange('browser');
    })();
  }, [
    animationDetails,
    browserRequestToken,
    closeAnimationDetails,
    closeSelectedDetails,
    definitionDetailsAnimation,
    onViewChange,
    selectedDetailsOpen,
  ]);

  // Portrait Assets keeps operation results and errors visible, but does not
  // reserve a row for the generic steady-state guidance copy.
  useEffect(() => {
    if (!hideHeading) return;
    setStatus((current) =>
      current === DEFAULT_ASSET_LIBRARY_STATUS ? '' : current,
    );
  }, [hideHeading]);

  const previousHideHeading = useRef(hideHeading);
  useEffect(() => {
    const previousPortraitAssets = previousHideHeading.current;
    previousHideHeading.current = hideHeading;
    if (previousPortraitAssets === hideHeading) return;

    setPage(1);
    pendingFocusReturnAssetId.current = null;
    setSelectedAssetId(null);
    setSelectedDetailsOpen(false);
    setAuthoritativeReferences([]);
    setSearchQuery('');
    setCategory(hideHeading ? 'all' : 'background');
  }, [hideHeading]);

  const detailsProjectIdentity = useRef(projectIdentity);
  useEffect(() => {
    if (detailsProjectIdentity.current !== projectIdentity) {
      detailsProjectIdentity.current = projectIdentity;
      setBusy(false);
      setStatus('');
      dismissBriefStatus();
      setCategory(hideHeading ? 'all' : 'background');
      setSearchQuery('');
      setUsageFilter('all');
      setPage(1);
      pendingFocusReturnAssetId.current = null;
      setSelectedAssetId(null);
      setSelectedDetailsOpen(false);
      setAnimationPreview(null);
      setAuthoritativeReferences([]);
      setHasUnsavedMetadata(false);
      setMetadataErrors({});
      setRebuildingThumbnails(new Set());
      lastOpenedAssetId.current = null;
      onViewChange('browser');
    }
  }, [dismissBriefStatus, hideHeading, onViewChange, projectIdentity, projectInstanceId]);

  const gridActionsRef = useRef<{
    findCurrentItem: typeof findCurrentItem;
    selectItem: typeof browserSelection.select;
    activateItem: typeof activateItem;
    itemCommands: typeof itemCommands;
    closeAnimationPreview: typeof closeAnimationPreview;
    refreshAssetMetadata: typeof refreshAssetMetadata;
    selectAsset: typeof selectAsset;
    projectInstanceId: number | null;
  } | null>(null);
  gridActionsRef.current = {
    findCurrentItem,
    selectItem: browserSelection.select,
    activateItem,
    itemCommands,
    closeAnimationPreview,
    refreshAssetMetadata,
    selectAsset,
    projectInstanceId,
  };
  const handleGridItemSelect = useCallback((item: AssetLibraryItem, mode?: ReturnType<typeof assetSelectionMode> | 'context') => {
    const actions = gridActionsRef.current;
    if (actions?.findCurrentItem(item.id)) actions.selectItem(item.id, mode);
  }, []);
  const handleGridItemActivate = useCallback((item: AssetLibraryItem) => {
    gridActionsRef.current?.activateItem(item);
  }, []);
  const handleGridItemDragStart = useCallback((item: AssetLibraryItem, dataTransfer: DataTransfer) => {
    const actions = gridActionsRef.current;
    if (!actions?.findCurrentItem(item.id)) return false;
    const current = editorProjectStore.getSnapshot();
    const targetShot = shotStore.getCurrentShotId();
    actions.selectItem(item.id);
    if (current && actions.projectInstanceId !== null && targetShot) {
      writeAssetBrowserDropTarget(dataTransfer, {
        projectId: current.project.id,
        projectInstanceId: actions.projectInstanceId,
        projectRevision: current.revision,
        shotId: targetShot,
      });
    }
    return Boolean(current && actions.projectInstanceId !== null && targetShot);
  }, []);
  const handleGridItemCommands = useCallback((item: AssetLibraryItem) => {
    return (gridActionsRef.current?.itemCommands(item) ?? []).map((command) => ({
      ...command,
      run: () => {
        const latest = gridActionsRef.current?.itemCommands(item).find((candidate) => candidate.id === command.id);
        return latest?.run();
      },
    }));
  }, []);
  const handleGridCloseAnimationPreview = useCallback(() => {
    gridActionsRef.current?.closeAnimationPreview();
  }, []);
  const handleGridCanDragAsset = useCallback((assetId: string) => !editorProjectStore.isAssetDeletePending(assetId), []);
  const handleGridDragEnd = useCallback(() => {
    setDraggingAssetId(null);
    setDragOver(false);
  }, []);
  const handleGridRebuildThumbnail = useCallback((assetId: string) => {
    void gridActionsRef.current?.refreshAssetMetadata(assetId);
  }, []);
  const handleGridSelectAsset = useCallback((assetId: string) => {
    gridActionsRef.current?.selectAsset(assetId);
  }, []);
  const handleGridThumbnailError = useCallback((assetId: string, attempted: ThumbnailState) => {
    setThumbnails(current => current[assetId] === attempted
      ? { ...current, [assetId]: thumbnailStateAfterDecodeError(attempted) }
      : current);
  }, []);
  const assetGridCommandsKey = `${busy}:${playheadAtStart}:${mediaPreviewAvailable}:${editorProjectStore.getPendingAssetDeleteId() ?? ''}:${shotStore.getCurrentShotId() ?? ''}`;

  return (
    <section
      className={[
        'asset-library',
        `asset-library-presentation-${resolvedPresentation}`,
        dragOver ? 'asset-library-drag-over' : '',
      ].filter(Boolean).join(' ')}
      ref={libraryHost}
      aria-labelledby="asset-library-heading"
      data-testid="asset-library"
      data-asset-library-presentation={resolvedPresentation}
      data-definition-details-open={Boolean(definitionDetailsAnimation) || undefined}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node)) {
          setDragOver(false);
        }
      }}
      onDragOver={(event) => {
        if (compactImport && importDropRef.current && event.dataTransfer.types.includes('Files')) {
          importDropRef.current.onDragOver(event);
          return;
        }
        if (
          draggingAssetId ||
          Array.from(event.dataTransfer.types).includes(
            ASSET_DRAG_MIME,
          )
        ) {
          event.preventDefault();
          event.dataTransfer.dropEffect = 'copy';
          setDragOver(true);
        }
      }}
      onDrop={(event) => {
        if (compactImport && importDropRef.current && event.dataTransfer.files.length > 0) {
          importDropRef.current.onDrop(event);
          return;
        }
        if (draggingAssetId) event.preventDefault();
        setDraggingAssetId(null);
        setDragOver(false);
      }}
    >
      <div
        className="asset-library-heading asset-library-heading-visually-hidden"
      >
        <div>
          <p className="eyebrow">项目素材</p>
          <h2 id="asset-library-heading">项目素材库</h2>
        </div>
        <output>
          {snapshot
            ? `共 ${snapshot.project.assets.length} 项`
            : '尚未打开项目'}
        </output>
      </div>
      {compactImport || (view === 'browser' && !flaReviewOpen) ? (
      <AssetImportPanel
        ref={compactImport ? importDropRef : undefined}
        compact={hideHeading || compactImport}
        showFlaAction={showFlaAction}
        importRequestToken={importRequestToken}
        onImportFla={openFlaReview}
        onImportFromProject={() => void openCrossProjectImport()}
        onOpenLocalLibrary={globalThis.window?.pandaStage?.projectResourceImport?.library ? () => setLocalLibraryOpen(true) : undefined}
        onImportedAudioAssets={refreshAudioMetadataBatch}
        snapshot={snapshot}
      />
      ) : null}
      {snapshot && view === 'browser' && !flaReviewOpen && <><GenesisVisualControls key={snapshot.projectRoot} /><RecordingFinder key={snapshot.projectRoot+':recordings'}/><ShotSoundMixer snapshot={snapshot}/><GenesisCompletionPanel key={snapshot.projectRoot + ':completion'} /></>}
      {flaReviewOpen && flaInspection ? (
        <FlaCompatibilityReviewSession
          inspection={flaInspection}
          onClose={closeFlaReview}
          onImportGraphicInstance={onImportGraphicInstance}
          onCreateCharacterFromGraphic={onCreateCharacterFromGraphic}
          onGraphicCharacterCreated={(result) => {
            closeFlaReview();
            onGraphicCharacterCreated?.(result);
          }}
          graphicImportDisabledReason={graphicImportDisabledReason}
          snapshot={snapshot}
          onSoundImported={async (response) => {
            const outcome = applyAssetImportResponse(response, editorProjectStore);
            if (!response.ok || outcome.results?.some(result => result.status === 'failed') ||
              editorProjectStore.getSnapshot()?.dirty) setStatus(outcome.status);
            else if (response.status === 'completed') showBriefStatus(outcome.status);
            const metadata = await refreshAudioMetadataBatch(selectImportedAudioAssetIds(response));
            const failure = metadata.failures[0];
            if (failure) setStatus(failure.message);
          }}
          onSceneSoundTimelineImported={(response) => {
            if (!response.ok) {
              setStatus(response.error.message);
              return;
            }
            if (!response.projectChanged) return;
            const currentSnapshot = editorProjectStore.getSnapshot();
            if (!currentSnapshot || currentSnapshot.project.id !== response.project.id ||
                currentSnapshot.revision !== response.baseRevision) {
              throw new Error('已保存场景原声，但当前编辑会话无法同步，请先核对工程。');
            }
            const importedSet = new Set(response.importedAssetIds);
            const importedAssets = response.project.assets.filter((asset) => importedSet.has(asset.id));
            if (importedAssets.length > 0) {
              const assetsOnlyProject = {
                ...currentSnapshot.project,
                assets: response.project.assets,
              };
              editorProjectStore.applyAssetImport(
                assetsOnlyProject,
                importedAssets,
                response.baseRevision,
                response.savedRevision,
              );
            }
            if (response.createdClipIds.length > 0) {
              editorProjectStore.updateProject(response.project, 'Recover FLA Scene audio');
              const updated = editorProjectStore.getSnapshot();
              if (updated) {
                editorProjectStore.markSaved(response.project, updated.revision);
              }
            }
          }}
          onCommit={(response) => {
            const outcome = applyFlaAssetCommitResponse(
              response,
              editorProjectStore,
            );
            if (!response.ok || editorProjectStore.getSnapshot()?.dirty) setStatus(outcome.status);
            else if (response.status === 'completed') showBriefStatus(outcome.status);
          }}
          onSnapshotImported={(response) => {
            const outcome = applyFlaStaticSnapshotCommitResponse(
              response,
              editorProjectStore,
            );
            if (!response.ok || editorProjectStore.getSnapshot()?.dirty) setStatus(outcome.status);
            else showBriefStatus(outcome.status);
          }}
          onSequenceImported={(response) => {
            const outcome = applyFlaFrameSequenceCommitResponse(
              response,
              editorProjectStore,
            );
            setStatus(response.ok ? '' : outcome.status);
          }}
        />
      ) : null}
      {snapshot && !localLibraryOpen && view === 'browser' && libraryUpdates > 0 && <Button variant="secondary"
        onClick={() => setLocalLibraryOpen(true)}>资源库：{libraryUpdates} 项资源有新版</Button>}
      {snapshot && localLibraryOpen ? <LocalResourceLibraryDialog key={snapshot.project.id} snapshot={snapshot}
        dockTarget={compactImport ? libraryHost : undefined}
        onPlaceFlaSymbol={onPlaceFlaSymbol}
        onClose={() => setLocalLibraryOpen(false)}
        onSelect={(session) => { setLocalLibraryOpen(false); setCrossProjectImportSession(session); }}
        onPreviewApprovedArtwork={onPreviewApprovedArtwork ? preview => {
          if (!onPreviewApprovedArtwork(preview)) return false;
          setLocalLibraryOpen(false);
          return true;
        } : undefined}
      /> : null}
      {snapshot && crossProjectImportSession ? (
        <ProjectResourceImportDialog
          onClose={() => setCrossProjectImportSession(null)}
          onImported={(result) => {
            const firstCreatedShotId = result.createdShotIds[0];
            if (firstCreatedShotId) shotStore.select(firstCreatedShotId);
          }}
          session={crossProjectImportSession}
          snapshot={snapshot}
        />
      ) : null}
      {view === 'browser' ? !flaReviewOpen && (
        <>

            {compactImport ? <nav aria-label="素材分类" className="workbench-asset-categories">
              {WORKBENCH_CATEGORIES.map(tab => <Button key={tab.id} variant="secondary"
                aria-pressed={workbenchCategory === tab.id} onClick={() => void chooseWorkbenchCategory(tab.id)}>{tab.label}</Button>)}
            </nav> : null}
          <div
            className="asset-library-filter-controls"
            data-testid="asset-library-filter-controls"
          >
            <div className="asset-library-search">
              <label className="asset-library-search-label-compact" htmlFor="asset-library-search-input">
                搜索素材
              </label>
              <div className="asset-library-search-control">
                <DecorativeIcon
                  className="asset-library-search-icon"
                  icon={Search}
                  size={18}
                />
                <input
                  aria-label="搜索素材"
                  id="asset-library-search-input"
                  onChange={(event) => void updateSearchQuery(event.target.value)}
                  placeholder="搜索素材"
                  type="search"
                  value={searchQuery}
                />
                {searchQuery ? (
                  <button
                    aria-label="清除搜索"
                    className="asset-library-search-clear"
                    data-testid="asset-library-search-clear"
                    onClick={() => void updateSearchQuery('')}
                    title="清除搜索"
                    type="button"
                  >
                    <DecorativeIcon icon={X} size={18} />
                  </button>
                ) : null}
              </div>
            </div>
            {(!compactImport || usageApplies) && <div className="asset-library-usage-filter">
              <Menu.Root
                open={usageApplies && usageFilterMenuOpen}
                modal={false}
                onOpenChange={(open) => {
                  if (!usageApplies) {
                    setUsageFilterMenuOpen(false);
                    return;
                  }
                  usageFilterInitialFocus.current = open;
                  setUsageFilterMenuOpen(open);
                }}
              >
                <Menu.Trigger
                  aria-label="按用途筛选"
                  aria-pressed={usageFilter !== 'all'}
                  className="asset-library-usage-filter-trigger"
                  data-active={usageFilter !== 'all'}
                  data-testid="asset-library-usage-filter"
                  disabled={!usageApplies}
                  type="button"
                >
                  <Filter aria-hidden="true" size={18} />
                  {usageFilter !== 'all' ? (
                    <span aria-hidden="true" className="asset-library-usage-filter-active-dot" />
                  ) : null}
                </Menu.Trigger>
                <Menu.Portal>
                  <Menu.Content
                    aria-label="按用途筛选"
                    className="workbench-menu asset-library-usage-filter-menu"
                    data-compact={compactImport || undefined}
                    data-testid="asset-library-usage-filter-menu"
                    align="end"
                    sideOffset={6}
                    collisionPadding={12}
                    loop
                    onFocus={(event) => {
                      if (!usageFilterInitialFocus.current || event.target !== event.currentTarget) return;
                      usageFilterInitialFocus.current = false;
                      const selected = event.currentTarget.querySelector<HTMLElement>('[data-state="checked"]');
                      // Let Radix finish its entry focus before choosing the checked item.
                      queueMicrotask(() => { if (selected?.isConnected) selected.focus(); });
                    }}
                  >
                    <Menu.RadioGroup value={usageFilter}>
                      {usageFilterOptions.map((option) => (
                        <Menu.RadioItem
                          className="asset-library-usage-filter-option"
                          data-usage-filter-value={option.value}
                          key={option.value}
                          value={option.value}
                          onSelect={(event) => {
                            event.preventDefault();
                            void updateUsageFilter(option.value).then((applied) => { if (applied) setUsageFilterMenuOpen(false); });
                          }}
                        >
                          <span>{option.label}</span>
                          <span
                            aria-hidden="true"
                            className="asset-library-usage-filter-check-slot"
                          >
                            <Menu.ItemIndicator>
                              <Check size={17} />
                            </Menu.ItemIndicator>
                          </span>
                        </Menu.RadioItem>
                      ))}
                    </Menu.RadioGroup>
                  </Menu.Content>
                </Menu.Portal>
              </Menu.Root>
            </div>}
            {compactImport && (
              <div className="workbench-asset-sort-control">
                <DecorativeIcon className="workbench-asset-sort-icon" icon={ArrowDownWideNarrow} size={16} />
                <select aria-label="素材排序" title="素材排序" className="workbench-asset-sort" value={browserSort}
                  onChange={event => updateBrowsingPreferences({ sort: event.target.value as BrowserSort })}>
                  <option value="name">名称 ↑</option>
                  <option value="name-descending">名称 ↓</option>
                  {workbenchCategory !== 'actions' && <option value="type">类型</option>}
                </select>
              </div>
            )}
            {unusedFilterApplies && <button type="button" className="asset-browser-unused-filter"
              aria-label="仅显示未引用素材" aria-pressed={unusedOnly} title="仅显示未引用素材" onClick={() => {
                void clearSelectedAsset().then((cleared) => { if (cleared) setUnusedOnly(value => !value); });
              }}>
              <DecorativeIcon icon={Link2Off} size={16} />
            </button>}
          </div>
          <div
            className="asset-library-browser"
            data-testid="asset-browser-view"
          >
            {!compactImport ? <nav aria-label="素材分类" className="asset-category-tabs">
              {filterOptions.map((item) => (
                <button
                  aria-pressed={category === item.id}
                  className={
                    category === item.id
                      ? 'asset-category-active'
                      : ''
                  }
                  key={item.id}
                  onClick={() => void selectCategory(item.id)}
                  type="button"
                >
                  <span>{item.label}</span>
                  <strong>{counts[item.id]}</strong>
                </button>
              ))}
            </nav> : null}
            {compactImport && workbenchCategory === 'actions' ? <ActionPresetPanel compact query={searchQuery} onPreview={onPreviewDraft ? (draft, startMs, fullProject) => {
              closeAudioPreview();
              onPreviewDraft(draft, startMs, fullProject);
            } : undefined}
              nameDescending={browserSort === 'name-descending'} contentRef={actionContent} onScroll={rememberScroll} /> : <div className="asset-library-content" ref={assetContent} onScroll={compactImport ? rememberScroll : undefined}
                onKeyDown={compactImport ? event => {
                  const target = event.target;
                  if (!(target instanceof HTMLElement) || !event.currentTarget.contains(target)) return;
                  const itemId = target.closest<HTMLElement>('[data-asset-browser-item-id]')?.dataset.assetBrowserItemId;
                  if (!itemId) return;
                  browserSelection.onKeyDown(event);
                  if (event.defaultPrevented || event.key !== 'F2' || event.nativeEvent.isComposing || event.keyCode === 229 ||
                    target.closest('input, textarea, select, [contenteditable], [role="menu"]')) return;
                  if (itemId && openInlineRename(itemId)) { event.preventDefault(); event.stopPropagation(); }
                } : undefined}
                onClick={compactImport ? event => {
                  if (!(event.target as Element).closest('.asset-browser-item, .asset-browser-batch, details, button, input, select, textarea, [role="menu"]')) browserSelection.clear();
                } : undefined}>
              {snapshot && !compactImport ? <BatchImageControls key={JSON.stringify([projectIdentity, category, usageFilter, searchQuery])}
                snapshot={snapshot} images={visibleItems.flatMap((item) =>
                  item.kind === 'asset' && item.entry.asset.kind === 'image' ? [item.entry.asset] : [],
                )} /> : null}
              {snapshot && compactImport && mediaPreviewAvailable && batchImages && batchImages.length >= 2 && (
                <AssetSequenceReference key={JSON.stringify([projectIdentity, batchImages.map(asset => asset.id)])}
                  assets={batchImages} projectRoot={snapshot.projectRoot} />
              )}
              {snapshot && compactImport && batchTarget === batchKey && batchImages?.length ?
                <BatchImageControls key={batchKey} snapshot={snapshot} images={batchImages} onClose={() => {
                  setBatchTarget(null);
                  if (batchInvoker.current) focusAssetCard(batchInvoker.current);
                }} /> : null}
              {snapshot ? (
  <AssetGrid
                key={compactImport ? projectIdentity : undefined}
                project={snapshot.project}
                projectRoot={snapshot.projectRoot}
                display={compactImport ? display : undefined}
                selectedItemIds={browserSelection.selectedIds}
                onItemSelect={compactImport ? handleGridItemSelect : undefined}
                onItemActivate={compactImport ? handleGridItemActivate : undefined}
                sharedImageIds={sharedImageIds}
                canDragAsset={handleGridCanDragAsset}
                onItemDragStart={compactImport ? handleGridItemDragStart : undefined}
                itemCommands={compactImport ? handleGridItemCommands : undefined}
                commandsKey={assetGridCommandsKey}
                animationPreviewItemId={animationPreview?.projectIdentity === projectIdentity ? animationPreview.itemId : null}
                previewAvailable={compactImport ? mediaPreviewAvailable : undefined}
                onCloseAnimationPreview={compactImport ? handleGridCloseAnimationPreview : undefined}
                itemEditor={activeRenameDraft ? item => item.id === activeRenameDraft.itemId ? (
                  <AssetInlineRename name={activeRenameDraft.originalName} draft={activeRenameDraft.value}
                    onChange={value => setRenameDraft(current => current ? { ...current, value } : null)}
                    onSave={() => saveInlineRename(activeRenameDraft)} onCancel={() => finishInlineRename(activeRenameDraft)} />
                ) : null : undefined}
                draggingAssetId={draggingAssetId}
                onDragEnd={handleGridDragEnd}
                onDragStart={setDraggingAssetId}
                onRebuildThumbnail={handleGridRebuildThumbnail}
                onSelect={handleGridSelectAsset}
                onThumbnailError={handleGridThumbnailError}
                emptyMessage={
                  isSearchActive
                    ? '没有匹配的素材'
                    : unusedAssetIds
                      ? '没有未引用素材'
                    : category === 'animation'
                      ? '还没有已导入的动画'
                    : isUsageFilterActive
                      ? '没有符合用途的图片'
                      : isEntireLibraryEmpty
                      ? '素材库还是空的'
                      : undefined
                }
                emptyDescription={
                  isSearchActive
                    ? '清除搜索或换一个用途、分类试试。'
                    : category === 'animation'
                      ? '从 FLA 导入动画后会显示在这里。'
                    : isUsageFilterActive
                      ? '选择其他用途，或恢复“全部用途”。'
                      : isEntireLibraryEmpty
                      ? '拖进图片或音频，或者点上面的「导入素材」。'
                      : undefined
                }
                selectedAssetId={selectedAssetId}
                metadataErrors={metadataErrors}
                thumbnails={thumbnails}
                rebuildingThumbnails={rebuildingThumbnails}
                items={pageItems}
              />
) : (
  <div className="animation-library-empty" data-testid="animation-library-empty">
    <strong>尚未打开项目</strong>
  </div>
)}
              {isPortraitBrowser && totalPages > 1 ? (
                <nav
                  aria-label="绱犳潗鍒嗛〉"
                  className="asset-library-pagination"
                  data-page={currentPage}
                  data-testid="asset-library-pagination"
                  data-total-pages={totalPages}
                >
                  <button
                    aria-label="上一页"
                    disabled={currentPage === 1}
                    onClick={() => void goToPage(currentPage - 1)}
                    type="button"
                  >
                    <DecorativeIcon icon={ChevronLeft} size={18} />
                  </button>
                  <span
                    aria-live="polite"
                    data-testid="asset-library-page-status"
                  >
                    <strong>{currentPage}</strong>
                    <span aria-hidden="true"> / </span>
                    <strong>{totalPages}</strong>
                  </span>
                  <button
                    aria-label="下一页"
                    disabled={currentPage === totalPages}
                    onClick={() => void goToPage(currentPage + 1)}
                    type="button"
                  >
                    <DecorativeIcon icon={ChevronRight} size={18} />
                  </button>
                </nav>
              ) : null}
            </div>}
            {compactImport && workbenchCategory !== "actions" && <div className="workbench-asset-footer">
              <Button variant="secondary" aria-label="切换素材视图" onClick={() => updateBrowsingPreferences({ display: display === 'grid' ? 'list' : 'grid' })}>
                {display === "grid" ? "列表" : "网格"}
              </Button>
            </div>}
          </div>
        </>
      ) : (
        <section
          aria-labelledby="asset-details-view-heading"
          className={`asset-details-view${compactImport ? ' asset-details-view-compact' : ''}`}
          data-testid="asset-details-view"
          ref={compactImport ? detailsDialogRef : undefined}
        >
          {compactImport ? <h3 id="asset-details-view-heading" className="asset-library-heading-visually-hidden">素材详情</h3> : (
            <div className="asset-details-view-heading">
              <h3 id="asset-details-view-heading">素材详情</h3>
              <button data-testid="asset-details-back" onClick={() => onViewChange('browser')} type="button">
                返回素材库
              </button>
            </div>
          )}
          {compactImport || !selectedDetailsOpen ? (
            <AssetDetails
              key={`${projectIdentity}:${selectedAsset?.id ?? 'empty'}`}
              asset={selectedAsset}
              sourceEvidence={selectedSourceEvidence}
              busy={busy || (selectedAsset !== null && editorProjectStore.isAssetDeletePending(selectedAsset.id))}
              metadataEditingDisabled={selectedAsset !== null && editorProjectStore.isAssetDeletePending(selectedAsset.id)}
              onCancelEdit={() => void closeSelectedDetails(true, true)}
              onDelete={() => void deleteSelected()}
              metadataError={
                selectedAsset ? metadataErrors[selectedAsset.id] : undefined
              }
              onDraftChange={reportMetadataDraftChange}
              onBack={compactImport ? () => void closeSelectedDetails() : undefined}
              onRequestClose={compactImport ? undefined : () => void closeSelectedDetails()}
              mediaPreview={compactImport && snapshot && selectedAsset ? {
                projectRoot: snapshot.projectRoot, enabled: mediaPreviewAvailable,
                onPlayAudio: () => { if (isCurrentLibraryProject()) startAudioPreview(selectedAsset); },
                onOpenImage: closeAudioPreview,
              } : undefined}
              onSaveImageMetadata={saveImageMetadata}
              onSaveAudioMetadata={saveAudioMetadata}
              onRefreshMetadata={
                selectedAsset
                  ? () => void refreshAssetMetadata(selectedAsset.id)
                  : undefined
              }
              references={references}
              thumbnail={selectedAsset ? thumbnails[selectedAsset.id] : undefined}
              thumbnailRebuilding={selectedAsset ? rebuildingThumbnails.has(selectedAsset.id) : undefined}
            />
          ) : null}
        </section>
      )}
      {!compactImport && selectedAsset && selectedDetailsOpen ? (
        <section
          role="presentation"
          className="asset-details-overlay"
          data-selected-asset-id={selectedAsset.id}
          data-testid="asset-details-overlay"
          onClick={(event) => {
            if (event.target === event.currentTarget) {
              void closeSelectedDetails();
            }
          }}
        >
          <div
            aria-label="素材详情"
            aria-modal="true"
            aria-labelledby="asset-details-title"
            className="asset-details-dialog"
            data-testid="asset-details-dialog"
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              if (event.key !== 'Tab') return;
              const dialog = detailsDialogRef.current;
              if (!dialog) return;
              const focusable = Array.from(
                dialog.querySelectorAll<HTMLElement>(
                  'button:not(:disabled), input:not(:disabled), select:not(:disabled), summary',
                ),
              ).filter(
                (element) =>
                  !element.closest('details:not([open])') ||
                  element.matches('summary'),
              );
              if (focusable.length === 0) {
                event.preventDefault();
                dialog.focus();
                return;
              }
              const first = focusable[0];
              const last = focusable[focusable.length - 1];
              if (
                event.shiftKey &&
                (document.activeElement === first ||
                  !dialog.contains(document.activeElement))
              ) {
                event.preventDefault();
                last?.focus();
              } else if (
                !event.shiftKey &&
                (document.activeElement === last ||
                  !dialog.contains(document.activeElement))
              ) {
                event.preventDefault();
                first?.focus();
              }
            }}
            ref={detailsDialogRef}
            role="dialog"
            tabIndex={-1}
          >
            <div
              className="asset-details-dialog-body"
              id={`asset-details-dialog-body-${selectedAsset.id}`}
            >
              <AssetDetails
                key={selectedAsset.id}
                asset={selectedAsset}
                sourceEvidence={selectedSourceEvidence}
                busy={busy || (selectedAsset !== null && editorProjectStore.isAssetDeletePending(selectedAsset.id))}
                metadataEditingDisabled={editorProjectStore.isAssetDeletePending(selectedAsset.id)}
                onCancelEdit={() => void closeSelectedDetails(true, true)}
                onDelete={() => void deleteSelected()}
                metadataError={metadataErrors[selectedAsset.id]}
                onDraftChange={reportMetadataDraftChange}
                onRequestClose={() => void closeSelectedDetails()}
                onSaveImageMetadata={saveImageMetadata}
                onSaveAudioMetadata={saveAudioMetadata}
                onRefreshMetadata={() =>
                  void refreshAssetMetadata(selectedAsset.id)
                }
                presentation={resolvedPresentation}
                references={references}
                thumbnail={thumbnails[selectedAsset.id]}
              />
            </div>
          </div>
        </section>
      ) : null}
      {definitionDetailsAnimation && animationDetails && snapshot && (
        <AnimationDefinitionDetails
          key={`${projectIdentity}:${definitionDetailsAnimation.id}`}
          animation={definitionDetailsAnimation}
          project={snapshot.project}
          projectRoot={snapshot.projectRoot}
          projectInstanceId={projectInstanceId}
          previewAvailable={mediaPreviewAvailable}
          onBeforeOpenPreview={closeAudioPreview}
          onClose={() => void closeAnimationDetails(animationDetails.itemId, true)}
          onDraftChange={reportAnimationDraftChange}
          onSaveMetadata={saveAnimationMetadata}
          onDuplicateNative={(definitionId) => {
            try {
              const duplicated = layerStore.duplicateNativeGraphicDefinition(definitionId);
              showBriefStatus(`已创建独立副本“${duplicated.name}”`);
            } catch (error) {
              setStatus(error instanceof Error ? error.message : '创建独立副本失败。');
            }
          }}
          onDeleteNative={(definitionId) => {
            try {
              const released = layerStore.deleteNativeGraphicDefinition(definitionId);
              setHasUnsavedAnimationDraft(false);
              setAnimationDetails(null);
              showBriefStatus(
                released.length > 0
                  ? `已删除原生元件；${released.length} 个素材仍保留在素材库。`
                  : '已删除原生元件。',
              );
              return { ok: true };
            } catch (error) {
              const message = error instanceof Error ? error.message : '删除原生元件失败。';
              return { ok: false, message };
            }
          }}
        />
      )}
      {imagePreview && imageAsset && liveSnapshot && (
        <AssetImagePreview asset={imageAsset} projectRoot={liveSnapshot.projectRoot} onClose={() => {
          setImagePreview(null);
          focusAssetCard(imagePreview.itemId);
        }} />
      )}
      {audioPreview && audioAsset && liveSnapshot && (
        <AssetAudioPreview key={audioPreview.requestId} projectRoot={liveSnapshot.projectRoot}
          assetId={audioAsset.id} sha256={audioPreview.sha256} name={audioAsset.name} onClose={closeAudioPreview} />
      )}
      {confirmDialog}
      {status ? <output className="asset-library-status">{status}</output> : null}
      {!status && briefStatus ? <output className="asset-library-status" {...briefStatusHandlers}>{briefStatus.text}</output> : null}
    </section>
  );
}
