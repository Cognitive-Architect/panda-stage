import { FlaOmittedCatalogDetails } from '../../fla-import/FlaOmittedCatalogDetails';
import { shotStore } from '../../stores/shotStore';
import { placeCharacterInCurrentShot } from '../characters/placeCharacterInCurrentShot';
import { X } from 'lucide-react';
import { posePixel } from './pose-pixel';
import { DecorativeIcon, Button } from '../../ui';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { isFlaGraphicDefinition } from '../../../domain';
import type {
  FlaCharacterCreateOutcome,
  FlaCharacterCreateErrorCode,
  FlaCharacterCreateStatusResponse,
} from '../../../shared/fla-character-create-api';
import type {
  FlaInspectionResponse,
} from '../../../shared/fla-import-api';
import {
  type FlaRenderableTargetCatalogEntry,
  type FlaStaticSnapshotPreviewRequest,
} from '../../../shared/fla-static-snapshot-api';
import {
  FLA_PART_PREVIEW_LIMITS,
  type FlaPartPreviewResponse,
} from '../../../shared/fla-part-preview-api';
import {
  FlaInspectionLifecycle,
  isFlaInspectionUserCancelled,
  subscribeToFlaInspection,
} from '../../fla-import/fla-inspection-lifecycle';
import type {
  FlaInspectionOperation,
} from '../../fla-import/fla-inspection-lifecycle';
import { flaStaticSnapshotClient } from '../../fla-import/fla-static-snapshot-render';
import { boundedUnsupportedReason } from '../../fla-import/FlaStageF';
import {
  flaStaticSnapshotPreviewQueue,
  runFlaStaticSnapshotPreviewTransaction,
} from '../../fla-import/fla-static-snapshot-preview-transaction';
import {
  editorProjectStore,
  type EditorProjectSnapshot,
} from '../../stores/EditorProjectStore';
import {
  FlaCharacterCreateOperationError,
  canConfirmFlaCharacterPreview,
  type ConfirmableFlaCharacterPreview,
} from './createCharacterFromPreparedParts';
import {
  clearPendingFlaCharacterCreateCredential,
  decideFlaCharacterCreateCommittedOutcome,
  decideFlaCharacterCreateQueryFailure,
  decideFlaCharacterCreateStatus,
  shouldBlockFlaCharacterImportClose,
  readPendingFlaCharacterCreateRecord,
  samePendingFlaCharacterCreateCredential,
  writePendingFlaCharacterCreateCredential,
  type FlaCharacterCreateOperationState,
  type PendingFlaCharacterCreateCredential,
} from './fla-character-create-recovery';
import {
  getMultiPoseImportEntries,
  getSelectableCharacterImportCandidateCount,
  getUniqueCharacterImportCandidate,
} from './fla-character-import-model';
import {
  formatFlaGraphicSkippedSummary,
  type CreateAdaptiveCharacterFromGraphic,
} from './createAdaptiveCharacterFromGraphic';
import type { EditableFlaGraphicInstancePreview } from './fla-graphic-instance-import';
import { FlaCharacterImportPartsControl } from './FlaCharacterImportPartsControl';
import { VisibleBoundsThumbnail } from '../characters/VisibleBoundsThumbnail';
import '../../styles/features/fla-import/fla-character-import.css';

export interface FlaCharacterImportAttempt {
  lifecycle: FlaInspectionLifecycle;
  operation: FlaInspectionOperation;
}

export type CreateFlaCharacter = (
  preview: ConfirmableFlaCharacterPreview,
  name: string,
  operationId: string,
) => Promise<FlaCharacterCreateOutcome>;

export type QueryFlaCharacterCreateStatus = (
  operationId: string,
  preview: ConfirmableFlaCharacterPreview,
  baseSnapshot: EditorProjectSnapshot,
  openInstanceId: number,
) => Promise<FlaCharacterCreateStatusResponse>;

type CreateOperationOutcome =
  | 'IN_PROGRESS'
  | 'RECOVERY_REQUIRED'
  | 'OPERATION_ID_CONFLICT'
  | 'UNKNOWN'
  | 'FAILED'
  | 'NOT_FOUND'
  | 'COMMITTED'
  | null;

interface PendingCreateOperation {
  operationId: string;
  preview: ConfirmableFlaCharacterPreview;
  baseSnapshot: EditorProjectSnapshot;
  openInstanceId: number;
  credential: PendingFlaCharacterCreateCredential;
}

export type { FlaCharacterCreateOperationState } from './fla-character-create-recovery';

type ImportPhase =
  | 'inspecting'
  | 'selecting'
  | 'preparing'
  | 'preview-ready'
  | 'whole-image-only'
  | 'unsupported'
  | 'error'
  | 'committing'
  | 'created';

interface ProjectIdentity {
  projectRoot: string;
  projectId: string;
  revision: number;
  openInstanceId: number;
}

interface ImportPreviewImages {
  source: string;
  reassembled: string | null;
  parts: readonly {
    unitId: string;
    src: string;
    sha256: string;
    sourceSymbolId: string | null;
    occurrencePath?: readonly string[];
    drawOrder: number;
    pivot?: { readonly x: number; readonly y: number };
    clipping?: { readonly masked: boolean; readonly maskCount: number };
    partStatus?: 'ready' | 'invalidated' | 'error';
    errorMessage?: string;
  }[];
}

interface ActiveRequest {
  requestId: string;
  sessionId: string;
  generation: number;
  poseKey?: string;
}

const MAX_CACHED_POSE_PLANS = 8;

type PoseIndexEntry = { characterId: string; source: string };

function poseSource(character: EditorProjectSnapshot['project']['characters'][number]): string {
  return JSON.stringify(character.mode === 'adaptive-parts'
    ? character.parts.map(({ source }) => [source.sourceId,
        source.kind === 'source-instance' ? source.sourcePoseFrame : null]).sort()
    : character.expressions?.map(expression => expression.assetId).sort());
}

// A copied project may retain its IDs while the underlying pose changes.
function readPoseIndex(key: string): Map<string, PoseIndexEntry> {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(key) ?? '{}');
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      return new Map(Object.entries(data).filter(([, entry]) =>
        typeof entry?.characterId === 'string' && typeof entry.source === 'string'));
    }
  } catch { /* Storage is optional. Fall back to matching prepared parts. */ }
  return new Map();
}

function unsupportedPoseLabel(reason?: string): string {
  if (reason === '未找到可见的源姿势。') return reason;
  if (reason?.startsWith('Shape has no supported path data')) return '图形缺少可用轮廓。';
  if (reason?.startsWith('Bitmap media is ambiguous')) return '有多张同名位图，无法确定使用哪一张。';
  if (reason?.startsWith('Bitmap media')) return '找不到对应的位图素材。';
  return boundedUnsupportedReason(reason);
}

function canPreviewPose(entry: FlaRenderableTargetCatalogEntry): boolean {
  return !entry.isBlank && (entry.previewSupported || entry.unchecked === true);
}

function poseKeyOf(renderTargetId: string, frameIndex: number): string {
  return `${renderTargetId}:${frameIndex}`;
}

function createFlaInspectionAttempt(): FlaCharacterImportAttempt {
  const lifecycle = new FlaInspectionLifecycle({
    chooseAndInspect: (requestId) =>
      window.pandaStage.fla.chooseAndInspect(requestId),
    onInspectionStarted: (callback) =>
      window.pandaStage.fla.onInspectionStarted(callback),
    cancel: (sessionId) => window.pandaStage.fla.cancel(sessionId),
  });
  return { lifecycle, operation: lifecycle.start() };
}

export function startFlaCharacterImport(): FlaCharacterImportAttempt {
  // Called synchronously from the user's explicit “导入角色” action so the
  // native picker is not started by a mount effect or React StrictMode replay.
  return createFlaInspectionAttempt();
}

function pngObjectUrl(bytes: Uint8Array): string {
  const copy = bytes.slice();
  return URL.createObjectURL(new Blob([copy.buffer], { type: 'image/png' }));
}

function getSuggestedName(basename: string): string {
  return basename.replace(/\.(?:fla|xfl)$/iu, '').trim().slice(0, 100);
}

function availablePoseName(label: string, snapshot: EditorProjectSnapshot): string {
  const taken = new Set(snapshot.project.characters.map(c => c.name.trim().toLocaleLowerCase()));
  const base = label.trim() || '角色';
  let name = base.slice(0, 100).trimEnd();
  for (let index = 2; taken.has(name.toLocaleLowerCase()); index++) {
    const suffix = ' (' + index + ')';
    name = base.slice(0, 100 - suffix.length).trimEnd() + suffix;
  }
  return name;
}

interface GraphicCharacterTarget {
  readonly unitId: string;
  readonly sourceSymbolId: string | null;
  readonly label: string;
  readonly frameCount: number;
}

function graphicTarget(
  part: { unitId: string; sourceSymbolId: string | null; layerName?: string; sourceDefinitionFrameCount?: number | null },
  basename: string,
): GraphicCharacterTarget {
  const tail = (part.sourceSymbolId ?? part.layerName ?? '').split(/[\\/]/u).pop()?.trim();
  return {
    unitId: part.unitId,
    sourceSymbolId: part.sourceSymbolId,
    label: (tail || getSuggestedName(basename) || '元件').slice(0, 100),
    frameCount: part.sourceDefinitionFrameCount ?? 1,
  };
}

function importedGraphicActors(snapshot: EditorProjectSnapshot | null, sha: string | null, symbol: string | null) {
  if (!snapshot || !sha || !symbol) return [];
  // This picker splits frame zero. A display name (or the basename of a library path)
  // is not an identity. Retain edits to the actor, but never borrow a mixed-source rig.
  const definitions = new Set(snapshot.project.animations.flatMap(animation =>
    isFlaGraphicDefinition(animation) && animation.source.sha256 === sha &&
    animation.source.targetKind === 'graphic-symbol' && animation.source.sourceLibraryItemName === symbol &&
    animation.source.startFrameIndex === 0 ? [animation.id] : []));
  if (!definitions.size) return [];
  return snapshot.project.characters.filter(actor => {
    if (actor.mode !== 'adaptive-parts') return false;
    const first = actor.parts[0]?.visualSource;
    return first?.kind === 'fla-graphic' && definitions.has(first.animationId) &&
      actor.parts.every(({ visualSource }) => visualSource?.kind === 'fla-graphic' &&
        visualSource.animationId === first.animationId && visualSource.poseFrameOrdinal === 0);
  });
}

function safeCreateErrorMessage(code: FlaCharacterCreateErrorCode | undefined): string {
  switch (code) {
    case 'DUPLICATE_CHARACTER_NAME':
      return '这个角色名已存在，请换一个名称。';
    case 'PLAN_EXPIRED':
      return '预览已过期，请重新准备角色。';
    case 'STALE_PROJECT':
      return '工程状态已变化，请返回角色列表后重新准备。';
    case 'RECOVERY_REQUIRED':
      return '保存结果需要恢复核对。请继续查询本次保存结果；确认结果前不要关闭导入窗口。';
    case 'OPERATION_IN_PROGRESS':
      return '保存仍在进行。本次操作内容已锁定，请查询保存结果。';
    case 'OPERATION_ID_CONFLICT':
      return '保存编号发生冲突，已停止创建。请查询本次保存结果；确认前不要重复创建。';
    case 'UNSUPPORTED_CAPABILITY':
    case 'INVALID_REQUEST':
      return '当前预览无法用于创建，请重新准备角色。';
    case 'COMMIT_FAILED':
      return '角色未能保存，请检查工程状态后重试。';
    default:
      return '无法确认保存结果。再次查询会继续使用本次保存记录。';
  }
}

function sameProjectIdentity(
  expected: ProjectIdentity,
  snapshot: EditorProjectSnapshot | null,
  openInstanceId: number | null,
): boolean {
  return Boolean(
    snapshot &&
      openInstanceId !== null &&
      snapshot.projectRoot === expected.projectRoot &&
      snapshot.project.id === expected.projectId &&
      snapshot.revision === expected.revision &&
      openInstanceId === expected.openInstanceId,
  );
}

export interface FlaCharacterImportFlowProps {
  snapshot: EditorProjectSnapshot | null;
  attempt: FlaCharacterImportAttempt;
  onCreateCharacter: CreateFlaCharacter;
  onCreateCharacterFromGraphic?: CreateAdaptiveCharacterFromGraphic;
  onQueryCharacterCreateStatus: QueryFlaCharacterCreateStatus;
  onCommittingChange?(committing: boolean): void;
  onRecoveryCredentialChange?(credential: PendingFlaCharacterCreateCredential | null): void;
  onOperationStateChange?(state: FlaCharacterCreateOperationState): void;
  onSafeExit?(operationId: string): void;
  recoveryAction?: React.JSX.Element | null;
  recoveryBusy?: boolean;
  onCreatedCharacter: (characterId: string, notice?: string) => boolean;
  onClose: () => void;
}

export function FlaCharacterImportFlow({
  snapshot,
  attempt,
  onCreateCharacter,
  onCreateCharacterFromGraphic,
  onQueryCharacterCreateStatus,
  onCommittingChange,
  onRecoveryCredentialChange,
  onOperationStateChange,
  onSafeExit,
  recoveryAction,
  recoveryBusy = false,
  onCreatedCharacter,
  onClose,
}: FlaCharacterImportFlowProps): React.JSX.Element | null {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const currentOpenInstanceId = editorProjectStore.getProjectInstanceId();
  const initialIdentity: ProjectIdentity | null =
    snapshot && currentOpenInstanceId !== null
      ? {
          projectRoot: snapshot.projectRoot,
          projectId: snapshot.project.id,
          revision: snapshot.revision,
          openInstanceId: currentOpenInstanceId,
        }
      : null;
  const baselineRef = useRef<ProjectIdentity | null>(initialIdentity);
  const baselineSnapshotRef = useRef<EditorProjectSnapshot | null>(snapshot);
  const baselineOpenInstanceIdRef = useRef<number | null>(currentOpenInstanceId);
  const [inspectionAttempt, setInspectionAttempt] = useState(attempt);
  const inspectionLifecycleRef = useRef(attempt.lifecycle);
  const [phase, setPhaseState] = useState<ImportPhase>('inspecting');
  const phaseRef = useRef<ImportPhase>('inspecting');
  const [statusMessage, setStatusMessage] = useState('正在读取角色…');
  const sessionIdRef = useRef<string | null>(null);
  const [sourceBasename, setSourceBasename] = useState('');
  const [candidateEntries, setCandidateEntries] = useState<readonly FlaRenderableTargetCatalogEntry[]>([]);
  const [graphicTargets, setGraphicTargets] = useState<readonly GraphicCharacterTarget[]>([]);
  const [activeGraphicTargetId, setActiveGraphicTargetId] = useState<string | null>(null);
  const [graphicActorChoice, setGraphicActorChoice] = useState<string | null>(null);
  const [graphicThumbnailUrls, setGraphicThumbnailUrls] = useState<Readonly<Record<string, string>>>({});
  const graphicThumbnailUrlsRef = useRef(new Map<string, string>());
  const graphicPreviewRef = useRef<EditableFlaGraphicInstancePreview | null>(null);
  const graphicPlanHeldRef = useRef(false);
  const sceneRenderTargetIdRef = useRef<string | null>(null);
  const committedGraphicAnimationsRef = useRef(new Map<string, string>());
  const [graphicErrorRetryable, setGraphicErrorRetryable] = useState(false);
  const onCreateCharacterFromGraphicRef = useRef(onCreateCharacterFromGraphic);
  onCreateCharacterFromGraphicRef.current = onCreateCharacterFromGraphic;
  const nameTouchedRef = useRef(false);
  const [omittedCandidateCount, setOmittedCandidateCount] = useState(0);
  const [thumbnailFailures, setThumbnailFailures] = useState<Record<string, { label: string; reason: string }>>({});
  const [selectedTargetId, setSelectedTargetId] = useState<string | null>(null);
  const selectedTargetIdRef = useRef<string | null>(null);
  selectedTargetIdRef.current = selectedTargetId;
  const [selectedFrameIndex, setSelectedFrameIndex] = useState(0);
  const selectedFrameIndexRef = useRef(0);
  const sourceSha256Ref = useRef<string | null>(null);
  const poseIndexRef = useRef(new Map<string, PoseIndexEntry>());
  const poseStorageKey = useRef('');
  const rememberPose = (poseKey: string, characterId: string) => {
    const index = poseIndexRef.current;
    const character = editorProjectStore.getSnapshot()?.project.characters.find(c => c.id === characterId);
    if (!character) return;
    index.set(poseKey, { characterId, source: poseSource(character) });
    try {
      localStorage.setItem(poseStorageKey.current, JSON.stringify(Object.fromEntries(index)));
    } catch { /* In-memory reuse still works when local storage is full. */ }
  };
  const [checkedPoseKeys, setCheckedPoseKeys] = useState<ReadonlySet<string>>(() => new Set());
  const poseCacheRef = useRef(new Map<string, FlaPartPreviewResponse>());
  const poseCachedAtRef = useRef(new Map<string, number>());
  const posePlanGenerationRef = useRef(new Map<string, number>());
  // Mirror every server-held plan slot (both whole poses and picked partial plans)
  // so picking a part or adding an 8th+ plan evicts the exact oldest cached pose.
  const retainedServerSlotKeysRef = useRef<string[]>([]);
  const batchPrepTokenRef = useRef(0);
  const cancelledRequestIdsRef = useRef(new Set<string>());
  const compareModeByPoseRef = useRef(new Map<string, 'reassembled' | 'source' | 'split'>());
  const isPoseCacheFresh = (key: string): boolean => {
    const cachedAt = poseCachedAtRef.current.get(key);
    return cachedAt !== undefined && Date.now() - cachedAt < FLA_PART_PREVIEW_LIMITS.planLifetimeMs;
  };
  const clearPoseCache = (): void => {
    poseCacheRef.current.clear();
    poseCachedAtRef.current.clear();
    posePlanGenerationRef.current.clear();
    retainedServerSlotKeysRef.current = [];
  };
  const dropCachedWholePose = (key: string): void => {
    poseCacheRef.current.delete(key);
    poseCachedAtRef.current.delete(key);
    posePlanGenerationRef.current.delete(key);
  };
  const evictPoseCacheKey = (key: string): void => {
    const pickSlotKey = `${key}#pick`;
    dropCachedWholePose(key);
    retainedServerSlotKeysRef.current = retainedServerSlotKeysRef.current.filter(
      (item) => item !== key && item !== pickSlotKey,
    );
  };
  const recordRetainedServerPlanSlot = (poseKey: string, isPicked: boolean): void => {
    const slotKey = isPicked ? `${poseKey}#pick` : poseKey;
    const pickSlotKey = `${poseKey}#pick`;
    const slots = retainedServerSlotKeysRef.current.filter(
      (item) => item !== poseKey && item !== pickSlotKey,
    );
    while (slots.length >= MAX_CACHED_POSE_PLANS) {
      const oldest = slots.shift();
      if (oldest && !oldest.endsWith('#pick')) {
        poseCacheRef.current.delete(oldest);
        poseCachedAtRef.current.delete(oldest);
        posePlanGenerationRef.current.delete(oldest);
      }
    }
    slots.push(slotKey);
    retainedServerSlotKeysRef.current = slots;
  };
  const [inspectUnitId, setInspectUnitId] = useState<string>('');
  const [refetchingUnitId, setRefetchingUnitId] = useState<string | null>(null);
  const refetchGenerationRef = useRef(0);
  const frameInteractionRef = useRef(false);
  const [preview, setPreview] = useState<FlaPartPreviewResponse | null>(null);
  const [previewImages, setPreviewImages] = useState<ImportPreviewImages | null>(null);
  const [partsExpanded, setPartsExpanded] = useState(false);
  const lastPreviewRequestIdRef = useRef<string | null>(null);
  const [compareMode, setCompareModeState] = useState<'reassembled' | 'source' | 'split'>('reassembled');
  const activePoseKey = selectedTargetId ? poseKeyOf(selectedTargetId, selectedFrameIndex) : '';
  const setCompareMode = useCallback((mode: 'reassembled' | 'source' | 'split') => {
    if (activePoseKey) compareModeByPoseRef.current.set(activePoseKey, mode);
    setCompareModeState(mode);
  }, [activePoseKey]);
  useEffect(() => {
    if (!activePoseKey) {
      setCompareModeState('reassembled');
      return;
    }
    setCompareModeState(compareModeByPoseRef.current.get(activePoseKey) ?? 'reassembled');
  }, [activePoseKey]);
  const [pickedRequest, setPickedRequest] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [thumbnailUrls, setThumbnailUrls] = useState<Readonly<Record<string, string>>>({});
  const thumbnailUrlsRef = useRef(new Map<string, string>());
  const activeThumbnailRequestRef = useRef<ActiveRequest | null>(null);
  const activePartRequestRef = useRef<ActiveRequest | null>(null);
  const pendingGraphicRef = useRef<Promise<FlaPartPreviewResponse> | null>(null);
  const flowGenerationRef = useRef(0);
  const previewGenerationRef = useRef(0);
  const operationIdRef = useRef<string | null>(null);
  const pendingCreateOperationRef = useRef<PendingCreateOperation | null>(null);
  const [operationOutcome, setOperationOutcome] = useState<CreateOperationOutcome>(null);
  const [safeExitAvailable, setSafeExitAvailable] = useState(false);
  const [receiptCopied, setReceiptCopied] = useState(false);
  const sourceReplacementGenerationRef = useRef(0);
  const invalidatedRef = useRef(false);
  const mountedRef = useRef(false);
  const mountGenerationRef = useRef(0);

  const transition = useCallback((next: ImportPhase): void => {
    phaseRef.current = next;
    setPhaseState(next);
  }, []);

  const revokeThumbnails = useCallback((clearState = true): void => {
    for (const url of thumbnailUrlsRef.current.values()) URL.revokeObjectURL(url);
    thumbnailUrlsRef.current.clear();
    for (const url of graphicThumbnailUrlsRef.current.values()) URL.revokeObjectURL(url);
    graphicThumbnailUrlsRef.current.clear();
    if (clearState) {
      setThumbnailUrls({});
      setGraphicThumbnailUrls({});
    }
  }, []);

  const cancelActiveThumbnail = useCallback(async (): Promise<void> => {
    const active = activeThumbnailRequestRef.current;
    activeThumbnailRequestRef.current = null;
    if (!active) return;
    await flaStaticSnapshotClient.cancel({
      format: 'fla-static-snapshot-cancel',
      version: 1,
      requestId: active.requestId,
    }).catch(() => undefined);
  }, []);

  const cancelActivePartPreview = useCallback(async (): Promise<void> => {
    const active = activePartRequestRef.current;
    activePartRequestRef.current = null;
    if (!active) return;
    cancelledRequestIdsRef.current.add(active.requestId);
    await window.pandaStage.fla.partPreviewCancel({
      format: 'fla-part-preview-cancel',
      version: 1,
      requestId: active.requestId,
      sessionId: active.sessionId,
      generation: active.generation,
    }).catch(() => undefined);
  }, []);

  const releaseSessionPlans = useCallback(async (): Promise<void> => {
    const ownedSessionId = sessionIdRef.current;
    if (!ownedSessionId || previewGenerationRef.current < 1) return;
    clearPoseCache();
    await window.pandaStage.fla.partPreviewCancel({
      format: 'fla-part-preview-cancel',
      version: 1,
      sessionId: ownedSessionId,
    }).catch(() => undefined);
  }, []);

  const cancelOwnedWork = useCallback(async (): Promise<void> => {
    const ownedSessionId = sessionIdRef.current;
    flowGenerationRef.current += 1;
    await Promise.all([
      cancelActiveThumbnail(),
      cancelActivePartPreview(),
      releaseSessionPlans(),
      inspectionLifecycleRef.current.cancel(),
    ]);
    if (sessionIdRef.current === ownedSessionId) {
      sessionIdRef.current = null;
    }
    if (ownedSessionId) {
      await window.pandaStage.fla.cancel(ownedSessionId).catch(() => undefined);
    }
  }, [cancelActivePartPreview, cancelActiveThumbnail, releaseSessionPlans]);

  const prepareTarget = useCallback(async (
    entry: FlaRenderableTargetCatalogEntry,
    frameIndex: number,
    ownedSessionId: string,
    pick?: { x: number; y: number },
    options?: { bypassCache?: boolean },
  ): Promise<FlaPartPreviewResponse | null> => {
    if (
      invalidatedRef.current ||
      !ownedSessionId ||
      phaseRef.current === 'committing' ||
      pendingCreateOperationRef.current
    ) return null;
    const currentIdentity = baselineRef.current;
    if (!currentIdentity || !sameProjectIdentity(
      currentIdentity,
      editorProjectStore.getSnapshot(),
      editorProjectStore.getProjectInstanceId(),
    )) {
      invalidatedRef.current = true;
      transition('error');
      setStatusMessage('工程已变化，这次预览已作废。请返回角色列表后重新准备。');
      return null;
    }

    const poseKey = poseKeyOf(entry.target.renderTargetId, frameIndex);
    if (options?.bypassCache || pick) {
      evictPoseCacheKey(poseKey);
    }
    const flowGeneration = ++flowGenerationRef.current;
    setPreview(null);
    setSelectedTargetId(entry.target.renderTargetId);
    setSelectedFrameIndex(frameIndex);
    selectedFrameIndexRef.current = frameIndex;
    operationIdRef.current = null;
    setOperationOutcome(null);
    setStatusMessage('正在准备角色…');
    transition('preparing');
    if (pendingGraphicRef.current && poseCacheRef.current.has(poseKey)) {
      // Only a completed scene plan replaces a slot. A successful cancellation leaves
      // the earlier pose (including its pending part repairs) available for reuse.
      await Promise.all([pendingGraphicRef.current.catch(() => undefined), cancelActivePartPreview()]);
      if (!mountedRef.current || flowGenerationRef.current !== flowGeneration || invalidatedRef.current) return null;
    }
    const cached = !pick && !options?.bypassCache ? poseCacheRef.current.get(poseKey) : undefined;
    if (cached && cached.ok && cached.status === 'PREVIEW_READY') {
      if (isPoseCacheFresh(poseKey)) {
        setPreview(cached);
        setCompareModeState(compareModeByPoseRef.current.get(poseKey) ?? 'reassembled');
        if (flowGenerationRef.current !== flowGeneration) return null;
        if (cached.capability === 'EDITABLE_PARTS_READY') {
          setStatusMessage(`${cached.partPreviews.length} 个零件已沿用现有预览。`);
          transition('preview-ready');
        } else {
          setStatusMessage('已沿用现有整图预览。');
          transition('whole-image-only');
        }
        return cached;
      }
      evictPoseCacheKey(poseKey);
    }

    // Keep sibling retained pose plans alive while switching preview; only cancel
    // an active thumbnail or in-flight part preview request.
    await Promise.all([cancelActiveThumbnail(), cancelActivePartPreview()]);
    if (flowGenerationRef.current !== flowGeneration || invalidatedRef.current) return null;

    const generation = ++previewGenerationRef.current;
    const requestId = crypto.randomUUID();
    setPickedRequest(pick ? requestId : null);
    activePartRequestRef.current = {
      requestId,
      sessionId: ownedSessionId,
      generation,
      poseKey,
    };
    const request = {
      format: 'fla-part-preview' as const,
      version: 1 as const,
      requestId,
      sessionId: ownedSessionId,
      generation,
      ...(pick ? { pick } : {}),
      ...(entry.unchecked ? { checkCandidate: true as const } : {}),
      target: {
        renderTargetId: entry.target.renderTargetId,
        selectedFrameIndex: frameIndex,
      },
    };
    try {
      const response = await window.pandaStage.fla.partPreview(request);
      const wasCancelled = cancelledRequestIdsRef.current.delete(requestId);
      const isActiveRequest = activePartRequestRef.current?.requestId === requestId && activePartRequestRef.current?.poseKey === poseKey;
      if (!wasCancelled && mountedRef.current && sessionIdRef.current === ownedSessionId && response.ok && response.status === 'PREVIEW_READY') {
        // Mirror Main's retained plan slot even if the user switched back to a
        // cached pose while this slow request was in flight (T2 #2120).
        recordRetainedServerPlanSlot(poseKey, Boolean(pick));
        if (pick && (isActiveRequest || (posePlanGenerationRef.current.get(poseKey) ?? 0) < generation)) {
          dropCachedWholePose(poseKey);
        }
      }
      if (
        !mountedRef.current ||
        flowGenerationRef.current !== flowGeneration ||
        sessionIdRef.current !== ownedSessionId ||
        !isActiveRequest
      ) return null;
      activePartRequestRef.current = null;
      if (invalidatedRef.current || !sameProjectIdentity(
        currentIdentity, editorProjectStore.getSnapshot(), editorProjectStore.getProjectInstanceId(),
      )) return null;
      if (response.ok && response.status === 'PREVIEW_READY' && !pick) {
        poseCacheRef.current.set(poseKey, response);
        poseCachedAtRef.current.set(poseKey, Date.now());
        posePlanGenerationRef.current.set(poseKey, generation);
      }
      setPreview(response);
      if (response.ok && response.status === 'PREVIEW_READY') {
        if (response.capability === 'EDITABLE_PARTS_READY') {
          setStatusMessage(`${response.partPreviews.length} 个零件已准备好。`);
          transition('preview-ready');
        } else {
          setStatusMessage(response.capability === 'WHOLE_IMAGE_ONLY' && response.nativePreviewIncomplete
            ? '预览省略了暂不支持的内容，请选择可独立呈现的元件或其他文件。'
            : canConfirmFlaCharacterPreview(response)
            ? '此元件可创建为整图角色。'
            : '此画面需要按静态图或帧序列导入。也可选择独立元件创建角色。');
          transition('whole-image-only');
        }
        return response;
      }
      if (!response.ok && 'capability' in response && response.capability === 'UNSUPPORTED') {
        if (entry.unchecked && !pick) {
          const isBlank = response.error.code === 'TARGET_EMPTY';
          const unsupportedReason = response.error.code === 'TARGET_NOT_FOUND' ? '未找到可见的源姿势。' : response.error.message;
          setCandidateEntries(current => current.map(candidate =>
            poseKeyOf(candidate.target.renderTargetId, candidate.target.selectedFrameIndex ?? 0) === poseKey
              ? { ...candidate, unchecked: undefined, previewSupported: false, isBlank, unsupportedReason }
              : candidate));
        }
        setStatusMessage(response.error.code === 'TARGET_EMPTY' ? '这个姿势是空白画格，请选择其他姿势。'
          : '这个对象暂时无法完整还原。请选择其他对象或文件。');
        transition('unsupported');
        return response;
      }
      setStatusMessage(response.ok
        ? '无法准备这个整体姿势，请重新选择。'
        : response.error.code === 'PLAN_EXPIRED'
          ? '预览已过期，请重新准备角色。'
          : '无法准备这个整体姿势，请重试或选择其他对象。');
      transition('error');
      return response;
    } catch {
      if (!mountedRef.current || flowGenerationRef.current !== flowGeneration) return null;
      activePartRequestRef.current = null;
      setStatusMessage('无法准备这个整体姿势，请重试或选择其他对象。');
      transition('error');
      return null;
    }
  }, [cancelActivePartPreview, cancelActiveThumbnail, transition]);

  const loadCandidateThumbnail = useCallback((entry: FlaRenderableTargetCatalogEntry): void => {
    const ownedSessionId = sessionIdRef.current;
    if (
      !ownedSessionId ||
      !canPreviewPose(entry) ||
      thumbnailUrlsRef.current.has(entry.target.renderTargetId) ||
      activeThumbnailRequestRef.current?.requestId
    ) return;
    const requestId = crypto.randomUUID();
    const flowGeneration = flowGenerationRef.current;
    const request: FlaStaticSnapshotPreviewRequest = {
      format: 'fla-static-snapshot-preview',
      version: 1,
      requestId,
      sessionId: ownedSessionId,
      target: {
        ...entry.target,
        selectedFrameIndex: entry.target.selectedFrameIndex ?? 0,
      },
    };
    activeThumbnailRequestRef.current = {
      requestId,
      sessionId: ownedSessionId,
      generation: flowGeneration,
    };
    void (async () => {
      const outcome = await runFlaStaticSnapshotPreviewTransaction(
        flaStaticSnapshotClient,
        request,
        flaStaticSnapshotPreviewQueue,
        undefined,
        {
          shouldRun: () =>
            mountedRef.current &&
            flowGenerationRef.current === flowGeneration &&
            activeThumbnailRequestRef.current?.requestId === requestId,
          profileLabel: 'character-import-candidate-thumbnail',
        },
      );
      if (
        !mountedRef.current ||
        flowGenerationRef.current !== flowGeneration ||
        activeThumbnailRequestRef.current?.requestId !== requestId
      ) return;
      activeThumbnailRequestRef.current = null;
      if (outcome.skipped) return;
      if (!outcome.response?.ok || outcome.cleanupError || outcome.operationError) {
        const error = outcome.response && !outcome.response.ok ? outcome.response.error : undefined;
        if (error?.code === 'RENDER_CANCELLED') return;
        setThumbnailFailures(current => ({ ...current, [entry.target.renderTargetId]: {
          label: error?.code === 'TARGET_EMPTY' ? '空白状态' : error?.code === 'TARGET_UNSUPPORTED' ? '不支持' : '加载失败',
          reason: error?.message ?? outcome.operationError?.message ?? outcome.cleanupError?.message ?? '预览失败。',
        } }));
        return;
      }
      setThumbnailFailures(current => {
        const next = { ...current }; delete next[entry.target.renderTargetId]; return next;
      });
      const url = pngObjectUrl(outcome.response.bytes);
      if (!mountedRef.current || flowGenerationRef.current !== flowGeneration) {
        URL.revokeObjectURL(url);
        return;
      }
      thumbnailUrlsRef.current.set(entry.target.renderTargetId, url);
      setThumbnailUrls((current) => ({
        ...current,
        [entry.target.renderTargetId]: url,
      }));
    })();
  }, []);

  const loadGraphicInstanceTargets = useCallback(async (
    ownedSessionId: string,
    sceneTargetId: string,
    basename: string,
    expectedFlowGeneration: number,
    deferMultiple = false,
  ): Promise<{
    preview: EditableFlaGraphicInstancePreview | null;
    targets: GraphicCharacterTarget[];
    urls: Record<string, string>;
  }> => {
    const generation = ++previewGenerationRef.current;
    const requestId = crypto.randomUUID();
    activePartRequestRef.current = {
      requestId,
      sessionId: ownedSessionId,
      generation,
    };
    try {
      const pending = window.pandaStage.fla.partPreview({
        format: 'fla-part-preview',
        version: 1,
        requestId,
        sessionId: ownedSessionId,
        generation,
        purpose: 'graphic-instance',
        ...(deferMultiple ? { deferMultiple: true as const } : {}),
        target: {
          renderTargetId: sceneTargetId,
          selectedFrameIndex: 0,
        },
      });
      pendingGraphicRef.current = pending;
      let response: FlaPartPreviewResponse;
      try {
        response = await pending;
      } finally {
        if (pendingGraphicRef.current === pending) pendingGraphicRef.current = null;
      }
      const wasCancelled = cancelledRequestIdsRef.current.delete(requestId);
      const key = poseKeyOf(sceneTargetId, 0);
      if (mountedRef.current && sessionIdRef.current === ownedSessionId && response.ok &&
          response.status === 'PREVIEW_READY' && (posePlanGenerationRef.current.get(key) ?? 0) < generation) {
        // Main may have completed and evicted a pose before the cancel reached it.
        dropCachedWholePose(key);
        recordRetainedServerPlanSlot(key, false);
        if (wasCancelled) evictPoseCacheKey(key);
      }
      if (
        !mountedRef.current ||
        flowGenerationRef.current !== expectedFlowGeneration ||
        sessionIdRef.current !== ownedSessionId ||
        activePartRequestRef.current?.requestId !== requestId
      ) {
        return { preview: null, targets: [], urls: {} };
      }
      activePartRequestRef.current = null;
      if (deferMultiple && response.ok && response.status === 'CHOICES_READY') {
        return {
          preview: null,
          targets: response.choices.map(choice => graphicTarget(choice, basename)),
          urls: {},
        };
      }
      if (
        !response.ok ||
        response.status !== 'PREVIEW_READY' ||
        response.capability !== 'GRAPHIC_INSTANCES_READY'
      ) {
        return { preview: null, targets: [], urls: {} };
      }
      const validatedPreview: EditableFlaGraphicInstancePreview = {
        ...response,
        sessionId: ownedSessionId,
        generation,
      };
      const importable = validatedPreview.partPreviews.filter(
        (part) =>
          part.sourceKind === 'graphic-symbol-occurrence' &&
          part.graphicInstanceImportable === true,
      );
      const urls: Record<string, string> = {};
      const targets: GraphicCharacterTarget[] = importable.map((part) => {
        const url = pngObjectUrl(part.image.bytes);
        urls[part.unitId] = url;
        return graphicTarget(part, basename);
      });
      return { preview: validatedPreview, targets, urls };
    } catch {
      cancelledRequestIdsRef.current.delete(requestId);
      if (activePartRequestRef.current?.requestId === requestId) {
        activePartRequestRef.current = null;
      }
      return { preview: null, targets: [], urls: {} };
    }
  }, []);

  const replaceSourceFile = useCallback(async (): Promise<void> => {
    if (
      phaseRef.current === 'committing' ||
      phaseRef.current === 'created' ||
      pendingCreateOperationRef.current
    ) return;
    const replacementGeneration = ++sourceReplacementGenerationRef.current;
    invalidatedRef.current = true;
    flowGenerationRef.current += 1;
    setPreview(null);
    setSelectedTargetId(null);
    setActiveGraphicTargetId(null);
    setCheckedPoseKeys(new Set());
    clearPoseCache();
    compareModeByPoseRef.current.clear();
    sourceSha256Ref.current = null;
    setInspectUnitId('');
    setRefetchingUnitId(null);
    setGraphicTargets([]);
    graphicPreviewRef.current = null;
    graphicPlanHeldRef.current = false;
    sceneRenderTargetIdRef.current = null;
    committedGraphicAnimationsRef.current.clear();
    setGraphicErrorRetryable(false);
    nameTouchedRef.current = false;
    setSelectedFrameIndex(0);
    selectedFrameIndexRef.current = 0;
    setOperationOutcome(null);
    operationIdRef.current = null;
    revokeThumbnails();
    setCandidateEntries([]);
    setSourceBasename('');
    setName('');
    setOmittedCandidateCount(0);
    setThumbnailFailures({});
    setStatusMessage('正在读取角色…');
    transition('inspecting');
    await cancelOwnedWork();
    if (
      !mountedRef.current ||
      sourceReplacementGenerationRef.current !== replacementGeneration
    ) return;
    invalidatedRef.current = false;
    const nextAttempt = createFlaInspectionAttempt();
    inspectionLifecycleRef.current = nextAttempt.lifecycle;
    setInspectionAttempt(nextAttempt);
  }, [cancelOwnedWork, revokeThumbnails, transition]);

  useEffect(() => {
    const mountGeneration = ++mountGenerationRef.current;
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      queueMicrotask(() => {
        // React StrictMode replays effects synchronously after cleanup. Let
        // the replacement setup claim the same import attempt before deciding
        // that this was a real unmount and cancelling its native picker.
        if (
          mountedRef.current ||
          mountGenerationRef.current !== mountGeneration ||
          phaseRef.current === 'committing'
        ) return;
        void cancelOwnedWork();
      });
      revokeThumbnails(false);
    };
  }, [cancelOwnedWork, revokeThumbnails]);

  useEffect(() => {
    const generation = ++flowGenerationRef.current;
    setGraphicActorChoice(null);
    sessionIdRef.current = null;
    setCandidateEntries([]);
    setGraphicTargets([]);
    setSelectedTargetId(null);
    setActiveGraphicTargetId(null);
    graphicPreviewRef.current = null;
    graphicPlanHeldRef.current = false;
    sceneRenderTargetIdRef.current = null;
    committedGraphicAnimationsRef.current.clear();
    setGraphicErrorRetryable(false);
    nameTouchedRef.current = false;
    setPreview(null);
    setSourceBasename('');
    setName('');
    setStatusMessage('正在读取角色…');
    transition('inspecting');
    const unsubscribe = subscribeToFlaInspection(
      inspectionAttempt.operation,
      (response: FlaInspectionResponse) => {
        if (!mountedRef.current || flowGenerationRef.current !== generation) return;
        if (isFlaInspectionUserCancelled(response)) {
          onCloseRef.current();
          return;
        }
        if (!response.ok) {
          setStatusMessage('无法读取这个 FLA 文件，请检查文件后重试。');
          transition('error');
          return;
        }
        sessionIdRef.current = response.sessionId;
        // Match the original bytes used in persisted part IDs, including compatibility-recovered FLA files.
        sourceSha256Ref.current = response.trace?.originalSourceSha256 ?? response.ir.source.sha256;
        poseStorageKey.current = 'panda-stage:fla-poses:v1:' + baselineRef.current?.projectId + ':' + sourceSha256Ref.current;
        poseIndexRef.current = readPoseIndex(poseStorageKey.current);
        setSourceBasename(response.ir.source.basename);
        setName(getSuggestedName(response.ir.source.basename));
        void (async () => {
          const stillOpen = () => mountedRef.current && flowGenerationRef.current === generation;
          const readCatalog = async (deferChecks: boolean) => {
            const result = await flaStaticSnapshotClient.catalog(response.sessionId, {
              includeAuthoredStates: true,
              ...(deferChecks ? { deferChecks: true } : {}),
            }).catch(() => null);
            if (!stillOpen()) return null;
            if (result?.ok) return result;
            setStatusMessage('无法读取这个文件中的角色候选，请重试或选择其他文件。');
            transition('error');
            return null;
          };
          let catalog = await readCatalog(Boolean(onCreateCharacterFromGraphicRef.current));
          if (!catalog) return;
          const sceneEntry = catalog.entries.find((entry) => entry.target.kind === 'scene');
          sceneRenderTargetIdRef.current = sceneEntry?.target.renderTargetId ?? null;
          let loadedGraphics: GraphicCharacterTarget[] = [];
          if (sceneEntry && onCreateCharacterFromGraphicRef.current) {
            const graphicResult = await loadGraphicInstanceTargets(
              response.sessionId,
              sceneEntry.target.renderTargetId,
              response.ir.source.basename,
              generation,
              true,
            );
            if (!mountedRef.current || flowGenerationRef.current !== generation) return;
            loadedGraphics = graphicResult.targets;
            if (graphicResult.preview && graphicResult.targets.length > 0) {
              graphicPreviewRef.current = graphicResult.preview;
              graphicPlanHeldRef.current = true;
              for (const url of graphicThumbnailUrlsRef.current.values()) {
                URL.revokeObjectURL(url);
              }
              graphicThumbnailUrlsRef.current.clear();
              for (const [unitId, url] of Object.entries(graphicResult.urls)) {
                graphicThumbnailUrlsRef.current.set(unitId, url);
              }
              setGraphicThumbnailUrls(graphicResult.urls);
            }
          }
          setGraphicTargets(loadedGraphics);

          if (!loadedGraphics.length && catalog.entries.some(entry => entry.unchecked)) {
            catalog = await readCatalog(false);
            if (!catalog) return;
          }
          const candidates = getMultiPoseImportEntries(catalog.entries);
          setCandidateEntries(candidates);
          setOmittedCandidateCount(catalog.omittedCandidateCount);

          if (loadedGraphics.length === 1) {
            const singleGraphic = loadedGraphics[0]!;
            setActiveGraphicTargetId(singleGraphic.unitId);
            setSelectedTargetId(null);
            if (!nameTouchedRef.current && singleGraphic.label) {
              setName(singleGraphic.label);
            }
            setStatusMessage('已选定 Graphic 元件，将自动拆分为可编辑零件。');
            transition('preview-ready');
            return;
          }
          if (loadedGraphics.length >= 2) {
            setStatusMessage('请选择要导入的角色对象。');
            transition('selecting');
            return;
          }

          const uniqueCandidate = getUniqueCharacterImportCandidate(candidates);
          if (uniqueCandidate) {
            const entry = uniqueCandidate;
            const frameIndex = entry.target.selectedFrameIndex ?? 0;
            setSelectedTargetId(entry.target.renderTargetId);
            setSelectedFrameIndex(frameIndex);
            selectedFrameIndexRef.current = frameIndex;
            void prepareTarget(entry, frameIndex, response.sessionId);
            return;
          }
          if (getSelectableCharacterImportCandidateCount(candidates) === 0) {
            setStatusMessage('没有可安全准备的完整姿势。请选择其他文件。');
            transition('unsupported');
            return;
          }
          setStatusMessage('请选择要导入的角色对象。');
          transition('selecting');
        })();
      },
      () => {
        if (!mountedRef.current || flowGenerationRef.current !== generation) return;
        setStatusMessage('无法读取这个 FLA 文件，请检查文件后重试。');
        transition('error');
      },
    );
    return unsubscribe;
  }, [inspectionAttempt, loadGraphicInstanceTargets, prepareTarget, transition]);

  useEffect(() => {
    const baseline = baselineRef.current;
    if (
      !baseline ||
      phaseRef.current === 'committing' ||
      phaseRef.current === 'created' ||
      invalidatedRef.current ||
      sameProjectIdentity(baseline, snapshot, currentOpenInstanceId) ||
      (snapshot &&
        snapshot.project.id === baseline.projectId &&
        snapshot.projectRoot === baseline.projectRoot &&
        snapshot.revision < baseline.revision &&
        sameProjectIdentity(baseline, editorProjectStore.getSnapshot(), currentOpenInstanceId))
    ) return;
    invalidatedRef.current = true;
    flowGenerationRef.current += 1;
    void cancelOwnedWork();
    setPreview(null);
    transition('error');
    setStatusMessage('工程已变化，这次预览已作废。请返回角色列表后重新准备。');
  }, [
    cancelOwnedWork,
    currentOpenInstanceId,
    phase,
    snapshot?.project.id,
    snapshot?.projectRoot,
    snapshot?.revision,
    transition,
  ]);

  const previewUrls = useRef(new Map<Uint8Array, string>());
  useEffect(() => () => {
    for (const url of previewUrls.current.values()) URL.revokeObjectURL(url);
    previewUrls.current.clear();
  }, []);
  useEffect(() => {
    // Single-part repairs retain the byte buffers of all untouched images.
    const previous = previewUrls.current;
    const next = new Map<Uint8Array, string>();
    const imageUrl = (bytes: Uint8Array) => {
      const url = next.get(bytes) ?? previous.get(bytes) ?? pngObjectUrl(bytes);
      next.set(bytes, url);
      return url;
    };
    const releaseUnused = () => {
      for (const [bytes, url] of previous) if (!next.has(bytes)) URL.revokeObjectURL(url);
      previewUrls.current = next;
    };
    if (!preview?.ok || preview.status !== 'PREVIEW_READY') {
      // Keep the last pixels only. The previous plan must no longer be actionable.
      if (!preview && (phase === 'preparing' || frameInteractionRef.current) && !invalidatedRef.current) return;
      releaseUnused();
      setPreviewImages(null);
      return undefined;
    }
    const previewRequestChanged = lastPreviewRequestIdRef.current !== (preview.requestId ?? null);
    lastPreviewRequestIdRef.current = preview.requestId ?? null;
    if (previewRequestChanged) {
      setPartsExpanded(preview.capability === 'EDITABLE_PARTS_READY' && pickedRequest === preview.requestId);
    }
    const source = imageUrl(preview.nativePreview.bytes);
    const reassembled = preview.capability === 'EDITABLE_PARTS_READY'
      ? imageUrl(preview.reassembledPreview.bytes)
      : null;
    const parts = preview.capability === 'EDITABLE_PARTS_READY'
      ? preview.partPreviews.map((part) => ({
          unitId: part.unitId,
          src: imageUrl(part.image.bytes),
          sha256: part.image.sha256,
          sourceSymbolId: part.sourceSymbolId,
          occurrencePath: part.occurrencePath,
          drawOrder: part.drawOrder,
          pivot: part.pivot,
          clipping: part.clipping,
          partStatus: part.partStatus,
          errorMessage: part.errorMessage,
        }))
      : [];
    setPreviewImages({ source, reassembled, parts });
    releaseUnused();
  }, [preview, pickedRequest, phase]);

  const selectedTarget = candidateEntries.find(
    (entry) => entry.target.renderTargetId === selectedTargetId && (entry.target.selectedFrameIndex ?? 0) === selectedFrameIndex,
  ) ?? candidateEntries.find(
    (entry) => entry.target.renderTargetId === selectedTargetId,
  ) ?? null;
  const activeGraphicTarget = graphicTargets.find(
    (target) => target.unitId === activeGraphicTargetId,
  ) ?? null;

  const chooseGraphicTarget = (target: GraphicCharacterTarget): void => {
    if (
      invalidatedRef.current ||
      phaseRef.current === 'committing' ||
      pendingCreateOperationRef.current
    ) return;
    setSelectedTargetId(null);
    setPreview(null);
    setActiveGraphicTargetId(target.unitId);
    setGraphicActorChoice(null);
    setGraphicErrorRetryable(false);
    if (!nameTouchedRef.current && target.label) {
      setName(target.label);
    }
    if (graphicPlanHeldRef.current && graphicPreviewRef.current) {
      setStatusMessage('已选定 Graphic 元件，将自动拆分为可编辑零件。');
      transition('preview-ready');
      return;
    }
    const ownedSessionId = sessionIdRef.current;
    const sceneTargetId = sceneRenderTargetIdRef.current;
    if (!ownedSessionId || !sceneTargetId) {
      setStatusMessage('FLA 会话已失效，请重新选择文件。');
      transition('error');
      return;
    }
    const flowGeneration = ++flowGenerationRef.current;
    transition('preparing');
    setStatusMessage('正在准备角色…');
    void (async () => {
      batchPrepTokenRef.current += 1;
      await Promise.all([cancelActiveThumbnail(), cancelActivePartPreview()]);
      if (!mountedRef.current || flowGenerationRef.current !== flowGeneration) return;
      const refreshed = await loadGraphicInstanceTargets(
        ownedSessionId,
        sceneTargetId,
        sourceBasename,
        flowGeneration,
      );
      if (!mountedRef.current || flowGenerationRef.current !== flowGeneration) return;
      if (!refreshed.preview || !refreshed.targets.some((candidate) => candidate.unitId === target.unitId)) {
        setStatusMessage('无法准备这个元件，请重试或选择其他对象。');
        transition('error');
        return;
      }
      graphicPreviewRef.current = refreshed.preview;
      graphicPlanHeldRef.current = true;
      for (const url of graphicThumbnailUrlsRef.current.values()) {
        URL.revokeObjectURL(url);
      }
      graphicThumbnailUrlsRef.current.clear();
      for (const [unitId, url] of Object.entries(refreshed.urls)) {
        graphicThumbnailUrlsRef.current.set(unitId, url);
      }
      setGraphicThumbnailUrls(refreshed.urls);
      setGraphicTargets(refreshed.targets);
      setStatusMessage('已选定 Graphic 元件，将自动拆分为可编辑零件。');
      transition('preview-ready');
    })();
  };

  const clearGraphicSelectionState = (): void => {
    setActiveGraphicTargetId(null);
    graphicPlanHeldRef.current = false;
    setGraphicErrorRetryable(false);
  };

  const chooseTarget = (entry: FlaRenderableTargetCatalogEntry): void => {
    batchPrepTokenRef.current += 1;
    clearGraphicSelectionState();
    const frameIndex = entry.target.selectedFrameIndex ?? 0;
    setStatusMessage('正在准备角色…');
    void prepareTarget(entry, frameIndex, sessionIdRef.current ?? '');
  };

  const beginFrameAdjustment = (): void => {
    if (
      frameInteractionRef.current ||
      phaseRef.current === 'committing' ||
      pendingCreateOperationRef.current
    ) return;
    frameInteractionRef.current = true;
    flowGenerationRef.current += 1;
    void cancelActivePartPreview();
    void cancelActiveThumbnail();
    setPreview(null);
    operationIdRef.current = null;
    setOperationOutcome(null);
    transition('selecting');
    setStatusMessage('选择一个完整源姿势。');
  };

  const finishFrameAdjustment = (): void => {
    if (!frameInteractionRef.current) return;
    frameInteractionRef.current = false;
    if (
      !selectedTarget ||
      !sessionIdRef.current ||
      invalidatedRef.current ||
      pendingCreateOperationRef.current ||
      phaseRef.current === 'committing'
    ) return;
    void prepareTarget(
      selectedTarget,
      selectedFrameIndexRef.current,
      sessionIdRef.current,
    );
  };

  const changeFrame = (rawValue: string): void => {
    if (phaseRef.current === 'committing' || pendingCreateOperationRef.current) return;
    beginFrameAdjustment();
    const next = Number(rawValue);
    selectedFrameIndexRef.current = next;
    setSelectedFrameIndex(next);
  };

  const closeFlow = useCallback(async (): Promise<void> => {
    if (shouldBlockFlaCharacterImportClose(
      phaseRef.current,
      Boolean(pendingCreateOperationRef.current),
    )) return;
    await cancelOwnedWork();
    onCloseRef.current();
  }, [cancelOwnedWork]);

  const setOperationSafetyState = (
    state: FlaCharacterCreateOperationState,
  ): void => {
    setSafeExitAvailable(state === 'safe-to-close');
    onOperationStateChange?.(state);
  };

  const clearRecoveryCredential = (
    credential: PendingFlaCharacterCreateCredential,
  ): boolean => {
    const cleared = clearPendingFlaCharacterCreateCredential(
      credential,
    );
    if (cleared) onRecoveryCredentialChange?.(null);
    return cleared;
  };

  const copyOperationReceipt = async (
    credential: PendingFlaCharacterCreateCredential,
  ): Promise<void> => {
    const receipt = [
      `operationId=${credential.operationId}`,
      `projectId=${credential.projectId}`,
      `projectRoot=${credential.projectRoot}`,
      `baseRevision=${credential.baseRevision}`,
      `openInstanceId=${credential.openInstanceId}`,
    ].join('\n');
    try {
      await navigator.clipboard.writeText(receipt);
      setReceiptCopied(true);
    } catch {
      setReceiptCopied(false);
    }
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      if (shouldBlockFlaCharacterImportClose(
        phaseRef.current,
        Boolean(pendingCreateOperationRef.current),
      )) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      event.preventDefault();
      void closeFlow();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [closeFlow]);

  const verifyCommittedOperation = (
    result: FlaCharacterCreateOutcome,
  ) => {
    const pending = pendingCreateOperationRef.current;
    if (!pending || pending.openInstanceId !== editorProjectStore.getProjectInstanceId()) {
      setOperationOutcome('OPERATION_ID_CONFLICT');
      setStatusMessage(safeCreateErrorMessage('OPERATION_ID_CONFLICT'));
      setOperationSafetyState('unknown');
      transition('error');
      onCommittingChange?.(true);
      return null;
    }

    const current = editorProjectStore.getSnapshot();
    const persisted = readPendingFlaCharacterCreateRecord();
    const hasVerifiedReentryCredential = persisted.kind === 'valid' &&
      samePendingFlaCharacterCreateCredential(persisted.credential, pending.credential);
    const decision = decideFlaCharacterCreateCommittedOutcome(
      pending.credential,
      result,
      current
        ? { projectRoot: current.projectRoot, project: current.project, revision: current.revision }
        : null,
      hasVerifiedReentryCredential,
    );
    if (decision.kind === 'conflict') {
      setOperationOutcome('OPERATION_ID_CONFLICT');
      setStatusMessage(safeCreateErrorMessage('OPERATION_ID_CONFLICT'));
      setOperationSafetyState('unknown');
      transition('error');
      onCommittingChange?.(true);
      return null;
    }
    if (decision.kind === 'committed-project-not-current') {
      setOperationOutcome('COMMITTED');
      setOperationSafetyState(decision.operationState);
      setStatusMessage(decision.canClose
        ? 'Main 已确认保存，但当前工程快照尚未同步。核对记录已保留；请在项目中心重新打开工程核对，不要重复创建。'
        : 'Main 已确认保存，但当前工程快照尚未同步且本机核对信息无法验证。请复制编号并保持窗口打开。');
      transition('error');
      onCommittingChange?.(true);
      return null;
    }

    return pending;
  };

  const completeCommittedOperation = (result: FlaCharacterCreateOutcome): void => {
    const pending = verifyCommittedOperation(result);
    if (!pending) return;
    if (pending.preview.requestId !== pickedRequest) {
      rememberPose(poseKeyOf(pending.preview.target.renderTargetId, pending.preview.target.selectedFrameIndex), result.characterId);
    }
    const opened = onCreatedCharacter(result.characterId);
    if (!clearRecoveryCredential(pending.credential)) {
      setOperationOutcome('COMMITTED');
      setOperationSafetyState('unknown');
      setStatusMessage('角色已保存，但本机核对信息未能清理。请复制编号并重试查询；当前不能再次创建。');
      transition('error');
      onCommittingChange?.(true);
      return;
    }

    pendingCreateOperationRef.current = null;
    operationIdRef.current = null;
    setOperationOutcome('COMMITTED');
    setOperationSafetyState('terminal');
    transition('created');
    void cancelOwnedWork();
    onCommittingChange?.(false);
    if (opened) {
      onCloseRef.current();
      return;
    }
    setStatusMessage('角色已保存，可从角色列表打开。');
  };

  const queryCharacterStatus = async (): Promise<void> => {
    const pending = pendingCreateOperationRef.current;
    if (!pending || phaseRef.current === 'committing' || recoveryBusy) return;
    transition('committing');
    setOperationSafetyState('in-progress');
    setStatusMessage('正在查询保存结果…');
    onCommittingChange?.(true);
    try {
      const status = await onQueryCharacterCreateStatus(
        pending.operationId,
        pending.preview,
        pending.baseSnapshot,
        pending.openInstanceId,
      );
      const persisted = readPendingFlaCharacterCreateRecord();
      const hasVerifiedReentryCredential = persisted.kind === 'valid' &&
        samePendingFlaCharacterCreateCredential(persisted.credential, pending.credential);
      const decision = decideFlaCharacterCreateStatus(
        pending.credential,
        status,
        { hasVerifiedReentryCredential },
      );
      if (decision.kind === 'committed' || decision.kind === 'committed-project-not-current') {
        if (!status.ok || status.status !== 'COMMITTED') {
          setOperationOutcome('UNKNOWN');
          setOperationSafetyState('unknown');
          setStatusMessage('保存结果无法与本次操作对应。请保留编号并继续查询。');
          transition('error');
          return;
        }
        completeCommittedOperation(status.result);
        return;
      }
      if (decision.kind === 'in-progress') {
        setOperationOutcome('IN_PROGRESS');
        setOperationSafetyState(decision.operationState);
        setStatusMessage(safeCreateErrorMessage('OPERATION_IN_PROGRESS'));
        transition('error');
        return;
      }
      if (decision.kind === 'failed' || decision.kind === 'not-found') {
        if (!decision.shouldClearCredential || !clearRecoveryCredential(pending.credential)) {
          setOperationOutcome(decision.kind === 'failed' ? 'FAILED' : 'NOT_FOUND');
          setOperationSafetyState('unknown');
          setStatusMessage('保存结果已核对，但本机核对信息未能清理。请保持窗口打开并重试查询。');
          transition('error');
          return;
        }
        pendingCreateOperationRef.current = null;
        operationIdRef.current = null;
        setOperationOutcome(decision.kind === 'failed' ? 'FAILED' : 'NOT_FOUND');
        setOperationSafetyState('terminal');
        setStatusMessage(decision.kind === 'failed' && status.ok && status.status === 'FAILED'
          ? safeCreateErrorMessage(status.error.code)
          : '没有找到本次保存记录。确认角色列表后，可以重新创建。');
        if (status.ok && status.status === 'FAILED' &&
            (status.error.code === 'PLAN_EXPIRED' || status.error.code === 'STALE_PROJECT')) {
          setPreview(null);
          if (status.error.code === 'STALE_PROJECT') invalidatedRef.current = true;
          transition('error');
          return;
        }
        transition('preview-ready');
        return;
      }
      const code = status.ok
        ? status.status === 'FAILED'
          ? status.error.code
          : status.status === 'RECOVERY_REQUIRED'
            ? 'RECOVERY_REQUIRED'
            : undefined
        : status.error.code;
      const outcome = decision.kind === 'conflict'
        ? 'OPERATION_ID_CONFLICT'
        : decision.kind === 'recovery-required'
          ? 'RECOVERY_REQUIRED'
          : 'UNKNOWN';
      setOperationOutcome(outcome);
      setOperationSafetyState(decision.operationState);
      setStatusMessage(code
        ? safeCreateErrorMessage(code)
        : '无法查询保存结果。请重试查询，不要重复创建。');
      transition('error');
    } catch (error) {
      const operationError = error instanceof FlaCharacterCreateOperationError
        ? error
        : null;
      const code = operationError?.code;
      const decision = decideFlaCharacterCreateQueryFailure(code);
      if (decision.kind === 'in-progress') {
        setOperationSafetyState(decision.operationState);
        setOperationOutcome('IN_PROGRESS');
        setStatusMessage(safeCreateErrorMessage(code));
      } else {
        setOperationSafetyState('unknown');
        setOperationOutcome(decision.kind === 'conflict'
          ? 'OPERATION_ID_CONFLICT'
          : decision.kind === 'recovery-required'
            ? 'RECOVERY_REQUIRED'
            : 'UNKNOWN');
        setStatusMessage(code
          ? safeCreateErrorMessage(code)
          : '无法查询保存结果。请重试查询，不要重复创建。');
      }
      transition('error');
    } finally {
      onCommittingChange?.(Boolean(pendingCreateOperationRef.current));
    }
  };

  const syncBaselineFromStore = (): boolean => {
    const updatedSnapshot = editorProjectStore.getSnapshot();
    const updatedOpenInstanceId = editorProjectStore.getProjectInstanceId();
    if (!updatedSnapshot || updatedOpenInstanceId === null) return false;
    baselineSnapshotRef.current = updatedSnapshot;
    baselineOpenInstanceIdRef.current = updatedOpenInstanceId;
    baselineRef.current = {
      projectRoot: updatedSnapshot.projectRoot,
      projectId: updatedSnapshot.project.id,
      revision: updatedSnapshot.revision,
      openInstanceId: updatedOpenInstanceId,
    };
    return true;
  };

  const findPersistedPose = (
    entry: FlaRenderableTargetCatalogEntry,
    frame: number,
    liveSnap: EditorProjectSnapshot | null,
    sha: string | null,
    cachedEntry?: FlaPartPreviewResponse,
  ): string | undefined => {
    if (!liveSnap || !sha) return undefined;
    const poseKey = poseKeyOf(entry.target.renderTargetId, frame);
    const indexed = poseIndexRef.current.get(poseKey);
    if (indexed) {
      const character = liveSnap.project.characters.find(c => c.id === indexed.characterId);
      if (character && poseSource(character) === indexed.source) return character.id;
    }
    // Occurrence IDs include the source, render target, frame and instance path. Labels are not unique.
    if (!cachedEntry?.ok || cachedEntry.status !== 'PREVIEW_READY' ||
        cachedEntry.capability !== 'EDITABLE_PARTS_READY' || !cachedEntry.partPreviews.length) return undefined;
    const expected = cachedEntry.partPreviews.map(part => 'fla:' + sha + ':' + part.occurrenceId);
    return liveSnap.project.characters.find(character => {
      if (character.mode !== 'adaptive-parts' || character.parts.length !== expected.length) return false;
      const remaining = new Set(expected);
      return character.parts.every(({ source }) => source.kind === 'source-instance' &&
        source.sourcePoseFrame === frame && remaining.delete(source.sourceId)) && remaining.size === 0;
    })?.id;
  };

  const placePose = (characterId: string) => {
    const baseline = baselineRef.current;
    if (!baseline || pendingCreateOperationRef.current || phaseRef.current === 'committing' ||
        !sameProjectIdentity(baseline, editorProjectStore.getSnapshot(), editorProjectStore.getProjectInstanceId())) return;
    batchPrepTokenRef.current += 1;
    const placed = placeCharacterInCurrentShot({
      characterId, getCurrentCharacterId: () => characterId,
      expectedProjectInstanceId: baseline.openInstanceId,
      expectedShotId: shotStore.getCurrentShotId(),
      defaultTransformPending: false, leaveAssembly: () => true,
      reportStatus: message => {
        if (message) { setStatusMessage(message); transition('error'); }
      },
    });
    if (placed) {
      transition('created');
      void cancelOwnedWork();
      onCloseRef.current();
    }
  };

  const handleBatchPrepareChecked = async (eligibleCheckedTargets: readonly FlaRenderableTargetCatalogEntry[]): Promise<void> => {
    const ownedSessionId = sessionIdRef.current;
    if (!ownedSessionId) return;
    clearGraphicSelectionState();
    const token = ++batchPrepTokenRef.current;
    for (const entry of eligibleCheckedTargets) {
      const expectedFlowGen = flowGenerationRef.current;
      if (!mountedRef.current || sessionIdRef.current !== ownedSessionId || batchPrepTokenRef.current !== token) break;
      await prepareTarget(entry, entry.target.selectedFrameIndex ?? 0, ownedSessionId);
      if (flowGenerationRef.current > expectedFlowGen + 1) break;
    }
  };

  const handleBatchImportChecked = async (eligibleCheckedTargets: readonly FlaRenderableTargetCatalogEntry[]): Promise<void> => {
    const ownedSessionId = sessionIdRef.current;
    const sha = sourceSha256Ref.current;
    if (!ownedSessionId || !sha || currentOpenInstanceId === null || pendingCreateOperationRef.current || phaseRef.current === 'committing') return;
    clearGraphicSelectionState();
    const token = ++batchPrepTokenRef.current;
    let imported = 0;
    let skipped = 0;
    let failed = 0;
    let needsRepair = 0;
    onCommittingChange?.(true);
    try {
      for (const entry of eligibleCheckedTargets) {
        if (!mountedRef.current || sessionIdRef.current !== ownedSessionId || batchPrepTokenRef.current !== token) break;
        const frame = entry.target.selectedFrameIndex ?? 0;
        const poseKey = poseKeyOf(entry.target.renderTargetId, frame);
        if (findPersistedPose(entry, frame, editorProjectStore.getSnapshot(), sha, poseCacheRef.current.get(poseKey))) {
          skipped += 1;
          continue;
        }
        const ready = await prepareTarget(entry, frame, ownedSessionId);
        if (!mountedRef.current || sessionIdRef.current !== ownedSessionId || batchPrepTokenRef.current !== token) break;
        const editable = ready?.ok && ready.capability === 'EDITABLE_PARTS_READY';
        if (!canConfirmFlaCharacterPreview(ready)) {
          if (editable) needsRepair += 1;
          else failed += 1;
          continue;
        }
        const existing = findPersistedPose(entry, frame, editorProjectStore.getSnapshot(), sha, ready);
        if (existing) {
          rememberPose(poseKey, existing);
          skipped += 1;
          continue;
        }
        const baseline = baselineRef.current;
        const baseSnapshot = baselineSnapshotRef.current;
        const openInstanceId = baselineOpenInstanceIdRef.current;
        if (!baseline || !baseSnapshot || openInstanceId === null || !sameProjectIdentity(
          baseline,
          editorProjectStore.getSnapshot(),
          editorProjectStore.getProjectInstanceId(),
        )) {
          invalidatedRef.current = true;
          setStatusMessage('工程状态已变化，批量导入已停止。请返回角色列表后重新准备。');
          transition('error');
          return;
        }
        const operationId = crypto.randomUUID();
        const credential: PendingFlaCharacterCreateCredential = {
          version: 1,
          operationId,
          projectRoot: baseline.projectRoot,
          projectId: baseline.projectId,
          openInstanceId,
          baseRevision: baseline.revision,
          planId: ready.planId,
          poseIdentity: ready.poseIdentity,
        };
        if (!writePendingFlaCharacterCreateCredential(credential)) {
          setOperationOutcome('UNKNOWN');
          setOperationSafetyState('terminal');
          setStatusMessage('无法保存本机核对信息，批量导入已停止。');
          transition('error');
          return;
        }
        onRecoveryCredentialChange?.(credential);
        operationIdRef.current = operationId;
        pendingCreateOperationRef.current = { operationId, preview: ready, baseSnapshot, openInstanceId, credential };
        setOperationOutcome(null);
        setOperationSafetyState('in-progress');
        transition('committing');
        setStatusMessage(`正在批量保存角色「${entry.target.userLabel}」…`);
        try {
          const created = await onCreateCharacter(ready, availablePoseName(entry.target.userLabel, baseSnapshot), operationId);
          if (!verifyCommittedOperation(created)) return;
          if (!clearRecoveryCredential(credential)) {
            setOperationOutcome('COMMITTED');
            setOperationSafetyState('unknown');
            setStatusMessage('角色已保存，但本机核对信息未能清理。请复制编号并重试查询；当前不能继续导入。');
            transition('error');
            return;
          }
          pendingCreateOperationRef.current = null;
          operationIdRef.current = null;
          setOperationOutcome('COMMITTED');
          setOperationSafetyState('terminal');
          transition('preview-ready');
          if (created.characterId) {
            rememberPose(
              poseKeyOf(ready.target.renderTargetId, ready.target.selectedFrameIndex),
              created.characterId,
            );
            imported += 1;
          } else {
            failed += 1;
          }
          syncBaselineFromStore();
        } catch (error) {
          const operationError = error instanceof FlaCharacterCreateOperationError ? error : null;
          const decision = decideFlaCharacterCreateQueryFailure(operationError?.code);
          setOperationOutcome(decision.kind === 'conflict'
            ? 'OPERATION_ID_CONFLICT'
            : decision.kind === 'recovery-required'
              ? 'RECOVERY_REQUIRED'
              : decision.kind === 'in-progress'
                ? 'IN_PROGRESS'
                : 'UNKNOWN');
          setOperationSafetyState(decision.operationState);
          setStatusMessage(decision.kind === 'in-progress'
            ? safeCreateErrorMessage('OPERATION_IN_PROGRESS')
            : '批量导入中有请求尚未得到最终确认。请查询保存结果，不要重新创建。');
          transition('error');
          return;
        }
      }
      if (mountedRef.current) {
        if (imported > 0) transition('preview-ready');
        setStatusMessage(`批量导入完成：新建 ${imported} 套，跳过 ${skipped} 套已创建角色${needsRepair ? '，待补取 ' + needsRepair + ' 套' : ''}${failed > 0 ? `，未完成 ${failed} 套` : ''}。`);
      }
    } finally {
      onCommittingChange?.(Boolean(pendingCreateOperationRef.current));
    }
  };

  const createGraphicCharacter = async (): Promise<void> => {
    const createFromGraphic = onCreateCharacterFromGraphicRef.current;
    const graphicPreview = graphicPreviewRef.current;
    if (
      !createFromGraphic ||
      !graphicPreview ||
      !activeGraphicTarget ||
      (phaseRef.current !== 'preview-ready' && !(phaseRef.current === 'error' && graphicErrorRetryable)) ||
      !name.trim() ||
      invalidatedRef.current
    ) return;

    const baseline = baselineRef.current;
    const liveSnapshot = editorProjectStore.getSnapshot();
    const liveOpenInstanceId = editorProjectStore.getProjectInstanceId();
    const reusedAnimationId = committedGraphicAnimationsRef.current.get(activeGraphicTarget.unitId);
    const projectIdentityMatches = Boolean(
      baseline &&
        liveSnapshot &&
        liveOpenInstanceId !== null &&
        liveSnapshot.projectRoot === baseline.projectRoot &&
        liveSnapshot.project.id === baseline.projectId &&
        liveOpenInstanceId === baseline.openInstanceId &&
        (liveSnapshot.revision === baseline.revision || Boolean(reusedAnimationId)),
    );
    if (!projectIdentityMatches) {
      invalidatedRef.current = true;
      setGraphicErrorRetryable(false);
      setStatusMessage('工程状态已变化，请返回角色列表后重新准备。');
      transition('error');
      return;
    }

    setGraphicErrorRetryable(false);
    transition('committing');
    setStatusMessage('正在保存元件并拆分可编辑零件…');
    onCommittingChange?.(true);
    try {
      const result = await createFromGraphic({
        preview: graphicPreview,
        unitId: activeGraphicTarget.unitId,
        characterName: name.trim(),
        poseFrameOrdinal: 0,
        ...(reusedAnimationId ? { reusedAnimationId } : {}),
      });
      const updatedSnapshot = editorProjectStore.getSnapshot();
      const updatedOpenInstanceId = editorProjectStore.getProjectInstanceId();
      if (updatedSnapshot && updatedOpenInstanceId !== null) {
        baselineSnapshotRef.current = updatedSnapshot;
        baselineOpenInstanceIdRef.current = updatedOpenInstanceId;
        baselineRef.current = {
          projectRoot: updatedSnapshot.projectRoot,
          projectId: updatedSnapshot.project.id,
          revision: updatedSnapshot.revision,
          openInstanceId: updatedOpenInstanceId,
        };
      }
      if (!result.ok) {
        if (result.animationId) {
          committedGraphicAnimationsRef.current.set(
            activeGraphicTarget.unitId,
            result.animationId,
          );
        }
        setGraphicErrorRetryable(result.kind === 'character-create-failed');
        setStatusMessage(result.message);
        transition('error');
        return;
      }
      committedGraphicAnimationsRef.current.delete(activeGraphicTarget.unitId);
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
      transition('created');
      onCommittingChange?.(false);
      const opened = onCreatedCharacter(result.characterId, notice);
      void cancelOwnedWork();
      if (opened) {
        onCloseRef.current();
        return;
      }
      setStatusMessage(notice ?? '角色已保存，可从角色列表打开。');
    } catch (error) {
      setGraphicErrorRetryable(true);
      setStatusMessage(error instanceof Error ? error.message : '创建角色失败，请重试。');
      transition('error');
    } finally {
      onCommittingChange?.(false);
    }
  };

  const createCharacter = async (): Promise<void> => {
    if (pendingCreateOperationRef.current) {
      await queryCharacterStatus();
      return;
    }
    if (activeGraphicTarget && onCreateCharacterFromGraphicRef.current) {
      batchPrepTokenRef.current += 1;
      await createGraphicCharacter();
      return;
    }
    batchPrepTokenRef.current += 1;
    if (
      (phaseRef.current !== 'preview-ready' && phaseRef.current !== 'whole-image-only') ||
      !canConfirmFlaCharacterPreview(preview) ||
      !name.trim() ||
      invalidatedRef.current
    ) return;
    const baseline = baselineRef.current;
    if (!baseline || !sameProjectIdentity(
      baseline,
      editorProjectStore.getSnapshot(),
      editorProjectStore.getProjectInstanceId(),
    )) {
      invalidatedRef.current = true;
      setStatusMessage('工程状态已变化，请返回角色列表后重新准备。');
      transition('error');
      return;
    }

    const baseSnapshot = baselineSnapshotRef.current;
    const openInstanceId = baselineOpenInstanceIdRef.current;
    if (!baseSnapshot || openInstanceId === null) {
      invalidatedRef.current = true;
      setStatusMessage('工程已变化，请返回角色列表后重新准备。');
      transition('error');
      return;
    }
    const operationId = crypto.randomUUID();
    const credential: PendingFlaCharacterCreateCredential = {
      version: 1,
      operationId,
      projectRoot: baseline.projectRoot,
      projectId: baseline.projectId,
      openInstanceId,
      baseRevision: baseline.revision,
      planId: preview.planId,
      poseIdentity: preview.poseIdentity,
    };
    if (!writePendingFlaCharacterCreateCredential(credential)) {
      setOperationOutcome('UNKNOWN');
      setOperationSafetyState('terminal');
      setStatusMessage('无法保存本机核对信息，本次创建没有开始。');
      transition('error');
      return;
    }
    onRecoveryCredentialChange?.(credential);
    operationIdRef.current = operationId;
    pendingCreateOperationRef.current = {
      operationId,
      preview,
      baseSnapshot,
      openInstanceId,
      credential,
    };
    setOperationOutcome(null);
    setOperationSafetyState('in-progress');
    transition('committing');
    setStatusMessage('正在保存角色…');
    onCommittingChange?.(true);
    try {
      const result = await onCreateCharacter(preview, name.trim(), operationId);
      completeCommittedOperation(result);
    } catch (error) {
      const operationError = error instanceof FlaCharacterCreateOperationError
        ? error
        : null;
      const code = operationError?.code;
      const decision = decideFlaCharacterCreateQueryFailure(code);
      setOperationOutcome(decision.kind === 'conflict'
        ? 'OPERATION_ID_CONFLICT'
        : decision.kind === 'recovery-required'
          ? 'RECOVERY_REQUIRED'
          : decision.kind === 'in-progress'
            ? 'IN_PROGRESS'
            : 'UNKNOWN');
      setOperationSafetyState(decision.operationState);
      setStatusMessage(decision.kind === 'in-progress'
        ? safeCreateErrorMessage('OPERATION_IN_PROGRESS')
        : '创建请求尚未得到最终确认。请查询保存结果，不要重新创建。');
      transition('error');
    } finally {
      onCommittingChange?.(Boolean(pendingCreateOperationRef.current));
    }
  };

  if (typeof document === 'undefined') return null;

  const visibleTargets = candidateEntries;
  const multipleTargets = graphicTargets.length + visibleTargets.length > 1 || omittedCandidateCount > 0 ||
    visibleTargets.some(entry => !canPreviewPose(entry));
  const editablePreview = preview?.ok &&
    preview.status === 'PREVIEW_READY' &&
    preview.capability === 'EDITABLE_PARTS_READY'
    ? preview
    : null;
  const partCount = previewImages?.parts.length ?? editablePreview?.partPreviews.length ?? 0;
  const hasPendingOperation = Boolean(pendingCreateOperationRef.current);
  const picked = editablePreview && pickedRequest === editablePreview.requestId;
  const pickable = !hasPendingOperation && selectedTarget && preview?.ok && preview.status === 'PREVIEW_READY' &&
    ((phase === 'whole-image-only' && preview.capability === 'WHOLE_IMAGE_ONLY' && preview.canPickPart) ||
      (phase === 'preview-ready' && picked));
  const pendingCredential = pendingCreateOperationRef.current?.credential ?? null;
  const activeGraphicPreviewUrl = activeGraphicTarget
    ? graphicThumbnailUrls[activeGraphicTarget.unitId] ?? null
    : null;
  const canCreateGraphic = !hasPendingOperation &&
    Boolean(activeGraphicTarget && onCreateCharacterFromGraphic) &&
    (phase === 'preview-ready' || (phase === 'error' && graphicErrorRetryable)) &&
    name.trim().length > 0 &&
    !invalidatedRef.current;
  const importedActors = activeGraphicTarget && phase === 'preview-ready' && !hasPendingOperation
    ? importedGraphicActors(baselineSnapshotRef.current, sourceSha256Ref.current, activeGraphicTarget.sourceSymbolId)
    : [];
  const chosenActor = graphicActorChoice === null && importedActors.length === 1
    ? importedActors[0]
    : importedActors.find(actor => actor.id === graphicActorChoice);
  const existingPose = selectedTarget && !activeGraphicTarget && !picked && !hasPendingOperation
    ? findPersistedPose(selectedTarget, selectedFrameIndex, baselineSnapshotRef.current,
        sourceSha256Ref.current, preview ?? undefined)
    : chosenActor?.id;
  const canCreate = (!hasPendingOperation && !refetchingUnitId &&
    (phase === 'preview-ready' || phase === 'whole-image-only') &&
    canConfirmFlaCharacterPreview(preview) &&
    name.trim().length > 0 &&
    !invalidatedRef.current) || canCreateGraphic;
  const canQueryStatus = hasPendingOperation && phase !== 'committing' && !recoveryBusy;
  const centerLoading = phase === 'inspecting' || phase === 'preparing';
  const showPreviewStatus =
    !centerLoading &&
    (phase !== 'preview-ready' || statusMessage.startsWith('批量导入完成：')) &&
    Boolean(statusMessage) &&
      !(operationOutcome === 'RECOVERY_REQUIRED' && recoveryAction);
  const createLabel = hasPendingOperation
    ? '查询保存结果'
    : (activeGraphicTarget && phase === 'error' && graphicErrorRetryable) ||
        operationOutcome === 'FAILED' ||
        operationOutcome === 'NOT_FOUND'
      ? '重新创建角色'
      : preview?.ok && preview.capability === 'WHOLE_IMAGE_ONLY' && canConfirmFlaCharacterPreview(preview)
        ? '创建整图角色'
        : '创建角色';

  return createPortal(
    <div
      className="fla-character-import-backdrop"
      data-testid="fla-character-import-overlay"
      onMouseDown={(event) => {
        if (
          event.target === event.currentTarget &&
          !shouldBlockFlaCharacterImportClose(
            phaseRef.current,
            Boolean(pendingCreateOperationRef.current),
          )
        ) {
          void closeFlow();
        }
      }}
    >
      <section
        aria-label="导入角色"
        aria-modal="true"
        className="fla-character-import-dialog"
        data-import-phase={phase}
        data-testid="fla-character-import-dialog"
        role="dialog"
      >
        <header className="fla-character-import-header">
          <div className="fla-character-import-header-copy">
            <h1 data-testid="fla-character-import-title" title={sourceBasename || '选择 FLA 文件'}>
              {sourceBasename || '选择 FLA 文件'}
            </h1>
          </div>
          <div className="fla-character-import-header-actions">
            {phase === 'error' && selectedTarget && sessionIdRef.current && !invalidatedRef.current ? (
              <button
                className="fla-character-import-change-file"
                data-testid="fla-character-import-reprepare"
                disabled={hasPendingOperation}
                onClick={() => void prepareTarget(selectedTarget, selectedFrameIndex, sessionIdRef.current!, undefined, { bypassCache: true })}
                type="button"
              >
                重新准备
              </button>
            ) : null}
            {phase !== 'committing' && phase !== 'created' && !hasPendingOperation ? (
              <button
                className="fla-character-import-change-file"
                data-testid="fla-character-import-change-file"
                onClick={() => void replaceSourceFile()}
                type="button"
              >
                更换文件
              </button>
            ) : null}
            <button
              aria-label={
                phase === 'committing'
                  ? '正在保存角色'
                  : hasPendingOperation
                    ? '保存结果待核对，暂不能关闭'
                    : '关闭'
              }
              className="fla-character-import-close"
              data-testid="fla-character-import-close"
              disabled={phase === 'committing' || hasPendingOperation}
              onClick={() => void closeFlow()}
              type="button"
            >
              <DecorativeIcon icon={X} />
            </button>
          </div>
        </header>

        <div className={`fla-character-import-body${multipleTargets ? ' has-multiple-targets' : ''}`}>
          {multipleTargets ? (
            <aside className="fla-character-import-targets" aria-label="角色对象">
              <h2>选择角色对象</h2>
              {(() => {
                const eligibleCheckedTargets = visibleTargets.filter(entry =>
                  canPreviewPose(entry) &&
                  checkedPoseKeys.has(poseKeyOf(entry.target.renderTargetId, entry.target.selectedFrameIndex ?? 0)),
                );
                if (eligibleCheckedTargets.length === 0 || !sessionIdRef.current || hasPendingOperation || phase === 'committing') return null;
                return (
                  <div className="fla-character-import-batch-actions">
                    <button
                      className="fla-character-import-change-file"
                      data-testid="fla-batch-prepare-checked"
                      onClick={() => void handleBatchPrepareChecked(eligibleCheckedTargets)}
                      type="button"
                    >
                      批量准备已选（{eligibleCheckedTargets.length}）
                    </button>
                    <button
                      className="fla-character-import-change-file"
                      data-testid="fla-batch-import-checked"
                      onClick={() => void handleBatchImportChecked(eligibleCheckedTargets)}
                      type="button"
                    >
                      批量导入已选（{eligibleCheckedTargets.length}）
                    </button>
                  </div>
                );
              })()}
              {omittedCandidateCount > 0 && sessionIdRef.current ? (
                <div className="fla-character-import-omitted">
                  <FlaOmittedCatalogDetails key={sessionIdRef.current} sessionId={sessionIdRef.current} count={omittedCandidateCount} />
                </div>
              ) : null}
              <div className="fla-character-import-target-list">
                {graphicTargets.map((target, index) => {
                  const duplicate = graphicTargets.some(other => other.unitId !== target.unitId && other.label === target.label);
                  const selected = activeGraphicTargetId === target.unitId;
                  const image = graphicThumbnailUrls[target.unitId];
                  return (
                    <button
                      aria-pressed={selected}
                      className="fla-character-import-target"
                      data-candidate-mode="graphic"
                      data-testid="fla-character-import-target"
                      disabled={phase === 'committing' || hasPendingOperation}
                      key={`graphic:${target.unitId}`}
                      onClick={() => chooseGraphicTarget(target)}
                      type="button"
                    >
                      <span className="fla-character-import-target-thumb">
                        {image ? <img alt="" loading="lazy" src={image} /> : <span aria-hidden="true">预览</span>}
                      </span>
                      <span className="fla-character-import-target-copy">
                        <strong>{target.label}{duplicate ? ` · ${index + 1}` : ''}</strong>
                        <small>
                          {target.frameCount > 1
                            ? 'Graphic 元件 · 可编辑零件（首帧）'
                            : 'Graphic 元件 · 可编辑零件'}
                        </small>
                      </span>
                    </button>
                  );
                })}
                {visibleTargets.map((entry) => {
                  const targetId = entry.target.renderTargetId;
                  const entryFrame = entry.target.selectedFrameIndex ?? 0;
                  const entryPoseKey = poseKeyOf(targetId, entryFrame);
                  const selected = !activeGraphicTargetId && targetId === selectedTargetId && entryFrame === selectedFrameIndex;
                  const enabled = canPreviewPose(entry);
                  const checked = checkedPoseKeys.has(entryPoseKey);
                  const cachedEntry = poseCacheRef.current.get(entryPoseKey);
                  const cachedReady = Boolean(
                    cachedEntry?.ok &&
                    cachedEntry.status === 'PREVIEW_READY' &&
                    isPoseCacheFresh(entryPoseKey),
                  );
                  const repairNeeded = cachedReady && cachedEntry?.ok &&
                    cachedEntry.capability === 'EDITABLE_PARTS_READY' && !canConfirmFlaCharacterPreview(cachedEntry);
                  const snapshotMatch = Boolean(
                    sourceSha256Ref.current &&
                    snapshot?.project.assets.some(asset =>
                      asset.kind === 'image' &&
                      asset.flaSnapshot?.sourceSha256 === sourceSha256Ref.current &&
                      asset.flaSnapshot.renderTargetId === targetId &&
                      asset.flaSnapshot.selectedFrameIndex === entryFrame),
                  );
                  const completedCharacterOnReopen = findPersistedPose(
                    entry,
                    entryFrame,
                    baselineSnapshotRef.current,
                    sourceSha256Ref.current,
                    cachedEntry,
                  );
                  const image = selected && previewImages
                    ? previewImages.source
                    : thumbnailUrls[targetId];
                  return (
                    <div className="fla-character-import-target-row" key={entryPoseKey}>
                      <input
                        aria-label={`勾选姿势 ${entry.target.userLabel}`}
                        checked={checked}
                        className="fla-character-import-pose-check"
                        data-testid={`fla-pose-check-${entryPoseKey}`}
                        disabled={(!enabled && !checked) || phase === 'committing' || hasPendingOperation}
                        onChange={(event) => {
                          const nextChecked = event.currentTarget.checked;
                          setCheckedPoseKeys((prev) => {
                            const next = new Set(prev);
                            if (nextChecked) next.add(entryPoseKey);
                            else next.delete(entryPoseKey);
                            return next;
                          });
                        }}
                        type="checkbox"
                      />
                      <button
                        aria-pressed={selected}
                        className="fla-character-import-target"
                        data-candidate-mode="png"
                        data-testid="fla-character-import-target"
                        disabled={!enabled || phase === 'committing' || hasPendingOperation}
                        onClick={() => chooseTarget(entry)}
                        onFocus={() => loadCandidateThumbnail(entry)}
                        onPointerEnter={() => loadCandidateThumbnail(entry)}
                        type="button"
                      >
                        <span className="fla-character-import-target-thumb">
                          {image ? <img alt="" loading="lazy" src={image} /> : <span aria-hidden="true">预览</span>}
                        </span>
                        <span className="fla-character-import-target-copy">
                          <strong>{entry.target.userLabel}</strong>
                          <small>第 {entryFrame + 1} 帧</small>
                          <small>{entry.target.kind === 'graphic-symbol'
                            ? '独立 Graphic 姿势'
                            : enabled ? `${entry.target.frameCount} 个整体姿势` : '暂不可用'}</small>
                          {completedCharacterOnReopen
                            ? <span className="fla-character-import-pose-badge">已导入</span>
                            : repairNeeded
                              ? <span className="fla-character-import-pose-badge">待补取</span>
                              : snapshotMatch
                                ? <span className="fla-character-import-pose-badge">已存快照</span>
                                : cachedReady
                                  ? <span className="fla-character-import-pose-badge">已保留预览</span>
                                  : null}
                          {!enabled ? <small>{entry.unchecked ? '未检查' : entry.isBlank ? '空白状态' : `不支持：${unsupportedPoseLabel(entry.unsupportedReason)}`}</small> :
                            thumbnailFailures[targetId] ? <small>{thumbnailFailures[targetId].label}：{thumbnailFailures[targetId].reason}</small> : null}
                        </span>
                      </button>
                      {completedCharacterOnReopen && !hasPendingOperation && (
                        <Button className="fla-character-import-place" variant="secondary" type="button" data-testid="fla-place-pose"
                          disabled={phase === 'committing' || phase === 'preparing' || invalidatedRef.current}
                          onClick={() => placePose(completedCharacterOnReopen)}>
                          装到新出场
                        </Button>
                      )}
                    </div>
                  );
                })}
              </div>
            </aside>
          ) : null}

          <main className="fla-character-import-preview-area">
            <div className="fla-character-import-preview-toolbar">
              {pickable && picked ? (
                <button type="button" className="fla-character-import-change-file"
                  onClick={() => void prepareTarget(selectedTarget, selectedFrameIndex, sessionIdRef.current!, undefined, { bypassCache: true })}>
                  恢复整图
                </button>
              ) : null}
              {activeGraphicTarget ? (
                <span className="fla-character-import-pose-control" data-testid="fla-character-import-graphic-badge">
                  Graphic 元件 · 创建时自动拆分为可编辑零件
                </span>
              ) : selectedTarget && selectedTarget.target.kind === 'scene' && selectedTarget.target.frameCount > 1 ? (
                <label className="fla-character-import-pose-control">
                  <span>整体姿势 · {selectedFrameIndex + 1}/{selectedTarget.target.frameCount}</span>
                  <input
                    aria-label="整体姿势"
                    data-testid="fla-character-import-frame"
                    max={selectedTarget.target.frameCount - 1}
                    min={0}
                    onBlur={finishFrameAdjustment}
                    onChange={(event) => changeFrame(event.currentTarget.value)}
                    onKeyDown={beginFrameAdjustment}
                    onKeyUp={finishFrameAdjustment}
                    onPointerDown={beginFrameAdjustment}
                    onPointerUp={finishFrameAdjustment}
                    step={1}
                    type="range"
                    value={selectedFrameIndex}
                    disabled={phase === 'committing' || hasPendingOperation}
                  />
                </label>
              ) : null}
            </div>

            <div
              className="fla-character-import-preview-workspace"
              data-parts-expanded={partsExpanded}
              data-preview-mode="assembled"
            >
              <div className="fla-character-import-preview-surface">
                {editablePreview && !partsExpanded ? (
                  <FlaCharacterImportPartsControl
                    disabled={hasPendingOperation}
                    expanded={false}
                    onToggle={() => setPartsExpanded(true)}
                    partCount={partCount}
                  />
                ) : null}
                <div className="fla-character-import-preview-canvas" data-testid="fla-character-import-preview">
                  {activeGraphicTarget && activeGraphicPreviewUrl && phase !== 'inspecting' && phase !== 'selecting' && phase !== 'preparing' ? (
                    <img
                      alt={activeGraphicTarget.label}
                      className="fla-character-import-reassembled"
                      data-testid="fla-character-import-graphic-preview"
                      src={activeGraphicPreviewUrl}
                    />
                  ) : previewImages && (phase === 'preparing' || (phase === 'selecting' && frameInteractionRef.current)) ? (
                    <img
                      alt="上一个姿势（正在加载新姿势）"
                      className="fla-character-import-reassembled"
                      src={compareMode === 'source' ? previewImages.source : previewImages.reassembled ?? previewImages.source}
                    />
                  ) : pickable && previewImages ? (
                    <input
                      type="image"
                      alt="点取零件"
                      title="点取零件"
                      className="fla-character-import-reassembled"
                      data-testid="fla-character-import-pick"
                      src={previewImages.reassembled ?? previewImages.source}
                      onClick={event => {
                        event.preventDefault();
                        const rect = event.currentTarget.getBoundingClientRect();
                        const point = event.detail === 0
                          ? posePixel(rect, preview.stage, rect.left + rect.width / 2, rect.top + rect.height / 2)
                          : posePixel(rect, preview.stage, event.clientX, event.clientY);
                        if (point && sessionIdRef.current) {
                          void prepareTarget(selectedTarget, selectedFrameIndex, sessionIdRef.current, point);
                        }
                      }}
                    />
                  ) : previewImages && phase !== 'inspecting' && phase !== 'selecting' && phase !== 'preparing' ? (
                    <div className="fla-character-import-compare-wrap">
                      {phase !== 'whole-image-only' && previewImages.reassembled && previewImages.source && (
                        <div className="fla-character-import-compare-toggle" role="group" aria-label="原画与可编辑部件对照">
                          {([['reassembled', '可编辑部件'], ['source', '原画'], ['split', '并排对照']] as const).map(([mode, label]) => (
                            <Button
                              key={mode}
                              variant={compareMode === mode ? 'primary' : 'secondary'}
                              aria-pressed={compareMode === mode}
                              onClick={() => setCompareMode(mode)}
                            >
                              {label}
                            </Button>
                          ))}
                        </div>
                      )}
                      {phase === 'whole-image-only' || !previewImages.reassembled || compareMode === 'source' ? (
                        <img
                          alt="FLA 整图预览"
                          className="fla-character-import-reassembled"
                          data-testid="fla-character-import-source"
                          src={previewImages.source}
                        />
                      ) : compareMode === 'split' ? (
                        <div className="fla-character-import-compare-split">
                          <img
                            alt="FLA 整图预览"
                            className="fla-character-import-reassembled"
                            data-testid="fla-character-import-source"
                            src={previewImages.source}
                          />
                          <img
                            alt="角色组装预览"
                            className="fla-character-import-reassembled"
                            data-testid="fla-character-import-reassembled"
                            src={previewImages.reassembled}
                          />
                        </div>
                      ) : (
                        <img
                          alt="角色组装预览"
                          className="fla-character-import-reassembled"
                          data-testid="fla-character-import-reassembled"
                          src={previewImages.reassembled}
                        />
                      )}
                    </div>
                  ) : phase === 'preparing' ? (
                    <p>正在准备角色…</p>
                  ) : phase === 'inspecting' ? (
                    <p>正在读取角色…</p>
                  ) : phase === 'selecting' || selectedTarget ? (
                    <p>选择一个完整源姿势以查看角色预览。</p>
                  ) : (
                    <p>选择一个 FLA 文件以开始。</p>
                  )}
                </div>
              </div>
              {partsExpanded && previewImages && editablePreview ? (
                <aside
                  aria-label="角色零件"
                  className="fla-character-import-parts-panel"
                  id="fla-character-import-parts"
                  data-testid="fla-character-import-parts-panel"
                >
                  <FlaCharacterImportPartsControl
                    disabled={hasPendingOperation}
                    expanded
                    onToggle={() => setPartsExpanded(false)}
                    partCount={partCount}
                  />
                  <ol className="fla-character-import-parts-list">
                    {previewImages.parts.map((part, index) => {
                      const pathLabel = part.occurrencePath?.length ? part.occurrencePath.join(' / ') : part.sourceSymbolId ?? '—';
                      const pivotLabel = part.pivot ? `${part.pivot.x.toFixed(0)}, ${part.pivot.y.toFixed(0)}` : '0, 0';
                      const clipLabel = part.clipping?.masked ? `裁切(${part.clipping.maskCount})` : '无裁切';
                      return (
                      <li
                        key={`${part.unitId}-${part.sha256}-${index}`}
                        data-unit-id={part.unitId}
                        data-part-status={part.partStatus ?? 'ready'}
                      >
                        <span className="fla-character-import-part-thumb">
                          <VisibleBoundsThumbnail
                            alt={`零件 ${index + 1}`}
                            cacheKey={`sha256:${part.sha256}`}
                            src={part.src}
                          />
                        </span>
                        <span className="fla-character-import-part-meta">
                          <strong>零件 {index + 1}{part.partStatus === 'invalidated' ? '（待补取）' : part.partStatus === 'error' ? '（异常）' : ''}</strong>
                          <span title={pathLabel}>{pathLabel}</span>
                          <span>支点 {pivotLabel} · 序 {part.drawOrder} · {clipLabel}</span>
                        </span>
                      </li>
                      );
                    })}
                  </ol>
                  {preview?.ok && preview.status === 'PREVIEW_READY' && preview.capability === 'EDITABLE_PARTS_READY' && (() => {
                    const selectedPart = previewImages.parts.find(p => p.unitId === inspectUnitId)
                      ?? previewImages.parts.find(p => p.partStatus === 'invalidated' || p.partStatus === 'error')
                      ?? previewImages.parts[0];
                    if (!selectedPart) return null;
                    const refetchTargetPoseKey = activePoseKey;
                    const isSelectedPose = () => selectedTargetIdRef.current &&
                      poseKeyOf(selectedTargetIdRef.current, selectedFrameIndexRef.current) === refetchTargetPoseKey;
                    const applyPartChange = (updated: FlaPartPreviewResponse) => {
                      const existing = poseCacheRef.current.get(refetchTargetPoseKey);
                      if (existing?.ok && existing.status === 'PREVIEW_READY' && existing.planId === preview.planId) {
                        poseCacheRef.current.set(refetchTargetPoseKey, updated);
                      }
                      if (!isSelectedPose()) return;
                      setPreview(current => current?.ok && current.status === 'PREVIEW_READY' &&
                        current.planId === preview.planId ? updated : current);
                    };
                    const handleRefetch = async () => {
                      const ownedSessionId = sessionIdRef.current;
                      const expectedBaseline = baselineRef.current;
                      if (!ownedSessionId || !expectedBaseline || refetchingUnitId) return;
                      const gen = ++refetchGenerationRef.current;
                      const expectedPlanId = preview.planId;
                      setRefetchingUnitId(selectedPart.unitId);
                      try {
                        const result = await window.pandaStage.fla.partRefetch({
                          format: 'fla-part-refetch',
                          version: 1,
                          requestId: crypto.randomUUID(),
                          sessionId: ownedSessionId,
                          planId: expectedPlanId,
                          unitId: selectedPart.unitId,
                          generation: gen,
                        });
                        if (
                          !mountedRef.current ||
                          refetchGenerationRef.current !== gen ||
                          sessionIdRef.current !== ownedSessionId ||
                          !sameProjectIdentity(expectedBaseline, editorProjectStore.getSnapshot(), editorProjectStore.getProjectInstanceId())
                        ) return;
                        if (result.ok) {
                          applyPartChange({
                            ...preview,
                            partPreviews: preview.partPreviews.map(part =>
                              part.unitId === result.unitId ? result.partPreview : part) as typeof preview.partPreviews,
                            reassembledPreview: result.reassembledPreview ?? preview.reassembledPreview,
                          });
                          if (isSelectedPose()) setStatusMessage(`已单独补取零件并刷新受影响预览。`);
                        } else {
                          if (result.error.code === 'PLAN_EXPIRED') {
                            const existing = poseCacheRef.current.get(refetchTargetPoseKey);
                            if (existing?.ok && existing.status === 'PREVIEW_READY' && existing.planId === expectedPlanId) {
                              evictPoseCacheKey(refetchTargetPoseKey);
                            }
                          }
                          if (isSelectedPose()) setStatusMessage(`补取失败：${result.error.message}`);
                        }
                      } catch {
                        if (mountedRef.current && sessionIdRef.current === ownedSessionId && isSelectedPose()) {
                          setStatusMessage('补取失败，请重试。');
                        }
                      } finally {
                        if (refetchGenerationRef.current === gen) setRefetchingUnitId(null);
                      }
                    };
                    return (
                      <div className="fla-character-import-part-refetch" data-testid="fla-part-refetch-panel">
                        <select
                          aria-label="定位嵌套元件"
                          value={selectedPart.unitId}
                          onChange={(event) => setInspectUnitId(event.currentTarget.value)}
                        >
                          {previewImages.parts.map((part, idx) => (
                            <option key={part.unitId} value={part.unitId}>
                              零件 {idx + 1} · {part.sourceSymbolId ?? part.unitId}
                            </option>
                          ))}
                        </select>
                        <Button
                          type="button"
                          variant="secondary"
                          data-testid="fla-part-invalidate-button"
                          disabled={Boolean(refetchingUnitId) || hasPendingOperation}
                          onClick={() => void (async () => {
                            const ownedSessionId = sessionIdRef.current;
                            const expectedBaseline = baselineRef.current;
                            if (!ownedSessionId || !expectedBaseline || refetchingUnitId) return;
                            const expectedPlanId = preview.planId;
                            const gen = ++refetchGenerationRef.current;
                            setRefetchingUnitId(selectedPart.unitId);
                            try {
                              const result = await window.pandaStage.fla.partInvalidate({
                                format: 'fla-part-invalidate',
                                version: 1,
                                sessionId: ownedSessionId,
                                planId: expectedPlanId,
                                unitId: selectedPart.unitId,
                                errorMessage: '已标记待补取',
                              });
                              if (
                                !mountedRef.current ||
                                refetchGenerationRef.current !== gen ||
                                sessionIdRef.current !== ownedSessionId ||
                                !sameProjectIdentity(expectedBaseline, editorProjectStore.getSnapshot(), editorProjectStore.getProjectInstanceId())
                              ) return;
                              if (result.ok) {
                                applyPartChange({
                                  ...preview,
                                  partPreviews: preview.partPreviews.map(part =>
                                    part.unitId === selectedPart.unitId
                                      ? { ...part, partStatus: 'invalidated' as const, errorMessage: '已标记待补取' }
                                      : part) as typeof preview.partPreviews,
                                });
                                if (isSelectedPose()) setStatusMessage('已将此部件标记为待补取，其他姿势不受影响。');
                              } else {
                                if (isSelectedPose()) setStatusMessage('未能将此部件标记为待补取，请刷新预览后重试。');
                              }
                            } catch {
                              if (!mountedRef.current || sessionIdRef.current !== ownedSessionId) return;
                              if (isSelectedPose()) setStatusMessage('标记待补取失败，请重试。');
                            } finally {
                              if (refetchGenerationRef.current === gen) setRefetchingUnitId(null);
                            }
                          })()}
                        >
                          标为失效
                        </Button>
                        <Button
                          type="button"
                          variant="secondary"
                          data-testid="fla-part-refetch-button"
                          disabled={Boolean(refetchingUnitId) || hasPendingOperation}
                          onClick={() => void handleRefetch()}
                        >
                          {refetchingUnitId === selectedPart.unitId ? '正在补取…' : '补取此部件'}
                        </Button>
                        {statusMessage ? (
                          <span className="fla-part-refetch-status" role="status" aria-live="polite">
                            {statusMessage}
                          </span>
                        ) : null}
                      </div>
                    );
                  })()}
                </aside>
              ) : null}
            </div>

            <div className="fla-character-import-preview-feedback">
              {operationOutcome === 'RECOVERY_REQUIRED' && recoveryAction ? recoveryAction : null}
              {showPreviewStatus ? (
                <output
                  aria-live="polite"
                  className="fla-character-import-preview-status"
                  data-testid="fla-character-import-status"
                  role={phase === 'error' || phase === 'unsupported' ? 'alert' : 'status'}
                >
                  {statusMessage}
                </output>
              ) : null}
            </div>
          </main>
        </div>

        <footer className="fla-character-import-footer">
          <div className="fla-character-import-fields">
            {importedActors.length > 0 && (
              <label className="fla-character-import-name">
                <span>已导入角色</span>
                <select
                  aria-label="已导入角色"
                  value={chosenActor?.id ?? ''}
                  onChange={event => setGraphicActorChoice(event.currentTarget.value)}
                >
                  {importedActors.map(actor => <option key={actor.id} value={actor.id}>{actor.name}</option>)}
                  <option value="">另建角色</option>
                </select>
              </label>
            )}
            {!chosenActor && <label className="fla-character-import-name">
              <span>角色名称</span>
              <input
                aria-label="角色名称"
                data-testid="fla-character-import-name"
                disabled={phase === 'committing' || phase === 'created' || hasPendingOperation}
                maxLength={100}
                onChange={(event) => {
                  if (phaseRef.current !== 'committing' && !pendingCreateOperationRef.current) {
                    nameTouchedRef.current = true;
                    setName(event.currentTarget.value);
                  }
                }}
                value={name}
              />
            </label>}
          </div>
          <div className="fla-character-import-footer-actions">
            {pendingCredential && operationOutcome !== 'IN_PROGRESS' ? (
              <div className="fla-character-import-recovery-receipt" data-testid="fla-character-import-recovery-receipt">
                <code>{pendingCredential.operationId}</code>
                <button
                  data-testid="fla-character-import-copy-receipt"
                  onClick={() => void copyOperationReceipt(pendingCredential)}
                  type="button"
                >
                  {receiptCopied ? '已复制核对信息' : '复制核对信息'}
                </button>
                {safeExitAvailable ? (
                  <button
                    data-testid="fla-character-import-safe-exit"
                    onClick={() => {
                      onSafeExit?.(pendingCredential.operationId);
                      setStatusMessage('已允许安全关闭。请点击应用窗口右上角关闭按钮；核对记录会保留。');
                    }}
                    type="button"
                  >
                    允许安全关闭并保留核对记录
                  </button>
                ) : null}
              </div>
            ) : null}
            {hasPendingOperation ? null : (
              <button
                className="fla-character-import-cancel"
                data-testid="fla-character-import-cancel"
                disabled={phase === 'committing'}
                onClick={() => void closeFlow()}
                type="button"
              >
                {phase === 'created' ? '返回角色列表' : '取消'}
              </button>
            )}
            <button
              className="fla-character-import-create"
              data-testid="fla-character-import-create"
              disabled={existingPose ? phase === 'committing' : !canCreate && !canQueryStatus}
              onClick={() => existingPose ? placePose(existingPose) : void createCharacter()}
              type="button"
            >
              {phase === 'committing'
                ? hasPendingOperation
                  ? '正在查询保存结果…'
                  : '正在保存角色…'
                : existingPose ? '装到新出场' : createLabel}
            </button>
          </div>
        </footer>
      </section>
    </div>,
    document.body,
  );
}
