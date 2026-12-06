import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Pause, Play, RotateCcw, X } from 'lucide-react';
import {
  evaluateFlaGraphicVisual,
  isNativeFlaGraphicDefinition,
  type EvaluatedFlaGraphicVisual,
  type ProjectAnimationDefinition,
  type Project,
  type TalkingAnimationPlayback,
} from '../../../domain';
import { resolveConfiguredAnimationFrameIndex, resolveFlaGraphicPreviewTimeline } from '../../../domain/selectors/animationSourceTimeline';
import {
  createAnimationPlaybackTimeline,
  markAnimationPlaybackFrameVisible,
  sampleAnimationPlaybackTimeline,
  sampleLoopingAnimationFrameIndex,
  type AnimationPlaybackTimeline,
} from './animationPlayback';
import { createAnimationImageBlob } from './animationImageBytes';
import { renderFlaGraphicCanvas } from '../canvas/flaGraphicCanvasRenderer';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { layerStore } from '../../stores/layerStore';
import { shotStore } from '../../stores/shotStore';
import {
  writeAnimationDropContext,
  writeAssetDropPayload,
} from './AssetDropPayload';
import {
  computeAnimationPreviewDisplaySize,
  computePreviewFramePlacement,
  rasterRectToCanvasCoords,
  refineSingleFramePreviewViewport,
  resolveAnimationPreviewSessionViewport,
  type PreviewRect,
} from './animationPreviewGeometry';

export interface AnimationLibraryPanelProps {
  animations: readonly ProjectAnimationDefinition[];
  project: Project;
  projectRoot: string;
  searchQuery: string;
}

function formatDuration(durationMs: number): string {
  return `${(durationMs / 1_000).toFixed(2)} 秒`;
}

function blobUrl(bytes: Uint8Array, mimeType: string): string {
  return URL.createObjectURL(createAnimationImageBlob(bytes, mimeType));
}

async function canvasPngBytes(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((value) => {
      if (value) resolve(value);
      else reject(new Error('FLA Graphic preview could not be encoded.'));
    }, 'image/png');
  });
  return new Uint8Array(await blob.arrayBuffer());
}

async function decodeCanvasImage(
  bytes: Uint8Array,
  mimeType: string,
): Promise<HTMLImageElement> {
  const objectUrl = URL.createObjectURL(
    new Blob([bytes.buffer as ArrayBuffer], { type: mimeType }),
  );
  try {
    const image = new Image();
    image.decoding = 'async';
    image.src = objectUrl;
    await new Promise<void>((resolve, reject) => {
      if (image.complete && image.naturalWidth > 0) {
        resolve();
        return;
      }
      image.onload = () => resolve();
      image.onerror = () => reject(new Error('FLA Graphic preview image could not be decoded.'));
    });
    return image;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export { resolveFlaGraphicPreviewTimeline } from '../../../domain/selectors/animationSourceTimeline';

export function evaluateFlaGraphicDefinitionPreviewVisual(
  animation: Extract<ProjectAnimationDefinition, { kind: 'fla-graphic' }>,
  frameIndex: number,
): EvaluatedFlaGraphicVisual | null {
  const spec = resolveFlaGraphicPreviewTimeline(animation);
  const sample = spec.sampleAtFrameIndex(frameIndex);
  return evaluateFlaGraphicVisual({
    definition: animation,
    frameOrdinal: sample.frameOrdinal,
    mode: 'definition',
    internalTimeMs: sample.internalTimeMs,
  });
}

async function readFlaGraphicFramePreview(
  animation: Extract<ProjectAnimationDefinition, { kind: 'fla-graphic' }>,
  project: Project,
  projectRoot: string,
  frameOrdinal: number,
  internalTimeMs?: number,
): Promise<{
  bytes: Uint8Array;
  mimeType: string;
  structured: boolean;
  rasterRect?: PreviewRect;
  visibleRect?: PreviewRect | null;
}> {
  const frame = animation.frames.find((candidate) => candidate.ordinal === frameOrdinal);
  if (!frame) throw new Error('The selected FLA Graphic frame is unavailable.');
  const visual = evaluateFlaGraphicVisual({
    definition: animation,
    frameOrdinal,
    mode: 'definition',
    internalTimeMs,
  });
  if (!visual?.structureFrame) {
    const frameAsset = frame.assetId
      ? project.assets.find((asset) => asset.id === frame.assetId)
      : undefined;
    if (
      !frameAsset || frameAsset.kind !== 'image' ||
      frameAsset.sha256 !== frame.sha256
    ) {
      throw new Error('The selected FLA Graphic frame asset is missing or changed.');
    }
    const frameResponse = await window.pandaStage.assets.readCanvasImage({
      projectRoot,
      assetId: frameAsset.id,
      sha256: frame.sha256 ?? '',
    });
    if (!frameResponse.ok) throw new Error(frameResponse.error.message);
    return {
      bytes: frameResponse.bytes,
      mimeType: frameResponse.mimeType,
      structured: false,
    };
  }

  const images = new Map<string, HTMLImageElement>();
  const imageEntries = await Promise.all(visual.resourceAssetIds.map(async (assetId) => {
    const asset = project.assets.find(
      (candidate) => candidate.id === assetId && candidate.kind === 'image',
    );
    if (!asset?.sha256) return null;
    try {
      const response = await window.pandaStage.assets.readCanvasImage({
        projectRoot,
        assetId: asset.id,
        sha256: asset.sha256,
      });
      if (!response.ok) return null;
      return [asset.id, await decodeCanvasImage(response.bytes, response.mimeType)] as const;
    } catch {
      return null;
    }
  }));
  for (const entry of imageEntries) {
    if (entry) images.set(entry[0], entry[1]);
  }
  const canvas = renderFlaGraphicCanvas(visual, images);
  if (!canvas) throw new Error('FLA Graphic structure could not be rendered.');
  return {
    bytes: await canvasPngBytes(canvas.canvas),
    mimeType: 'image/png',
    structured: true,
    rasterRect: canvas.rect,
    visibleRect: canvas.visibleRect,
  };
}

interface AnimationCoverState {
  url: string | null;
  error: boolean;
  loading: boolean;
}

interface AnimationCoverReadResult {
  ok: boolean;
  mimeType?: string;
  bytes?: Uint8Array;
}

export function createAnimationCoverLoader(options: {
  read: () => Promise<AnimationCoverReadResult>;
  createUrl: (bytes: Uint8Array, mimeType: string) => string;
  revokeUrl: (url: string) => void;
  onStateChange: (state: AnimationCoverState) => void;
}): { setVisible: (visible: boolean) => void; dispose: () => void } {
  let visible = false;
  let disposed = false;
  let requestPending = false;
  let requestGeneration = 0;
  let coverUrl: string | null = null;

  const publish = (state: AnimationCoverState): void => {
    if (!disposed) options.onStateChange(state);
  };

  const load = (): void => {
    if (disposed || !visible || requestPending || coverUrl) return;
    requestPending = true;
    const generation = ++requestGeneration;
    publish({ url: null, error: false, loading: true });

    void options.read().then((response) => {
      requestPending = false;
      if (disposed) return;
      if (generation !== requestGeneration || !visible) {
        if (visible) load();
        return;
      }
      if (
        !response.ok ||
        (response.mimeType !== 'image/png' && response.mimeType !== 'image/svg+xml') ||
        !response.bytes
      ) {
        publish({ url: null, error: true, loading: false });
        return;
      }
      coverUrl = options.createUrl(response.bytes, response.mimeType);
      publish({ url: coverUrl, error: false, loading: false });
    }).catch(() => {
      requestPending = false;
      if (disposed) return;
      if (generation !== requestGeneration || !visible) {
        if (visible) load();
        return;
      }
      publish({ url: null, error: true, loading: false });
    });
  };

  return {
    setVisible(nextVisible) {
      if (disposed || visible === nextVisible) return;
      visible = nextVisible;
      if (visible) {
        load();
        return;
      }
      requestGeneration += 1;
      if (coverUrl) options.revokeUrl(coverUrl);
      coverUrl = null;
      publish({ url: null, error: false, loading: false });
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      visible = false;
      requestGeneration += 1;
      if (coverUrl) options.revokeUrl(coverUrl);
      coverUrl = null;
    },
  };
}

export interface AnimationCoverDependencySnapshot {
  key: string;
  valid: boolean;
  structured: boolean;
}

export function resolveAnimationCoverDependency(input: {
  animation: ProjectAnimationDefinition;
  project: Project;
  projectRoot: string;
  projectInstanceId?: number | string | null;
}): AnimationCoverDependencySnapshot {
  const { animation, project, projectRoot } = input;
  const instanceKey =
    input.projectInstanceId ??
    editorProjectStore.getProjectInstanceId() ??
    project.id;
  const firstFrame = animation.frames[0];
  const kind = 'kind' in animation ? animation.kind : 'frame-sequence';

  if (!firstFrame) {
    return {
      key: JSON.stringify({
        v: 1,
        instanceKey,
        projectRoot,
        id: animation.id,
        kind,
        missing: true,
      }),
      valid: false,
      structured: false,
    };
  }

  if (kind === 'fla-graphic') {
    const flaAnimation = animation as Extract<ProjectAnimationDefinition, { kind: 'fla-graphic' }>;
    const visual = evaluateFlaGraphicVisual({
      definition: flaAnimation,
      frameOrdinal: firstFrame.ordinal,
      mode: 'definition',
    });
    if (visual?.structureFrame) {
      const resourceStates = visual.resourceAssetIds.map((assetId) => {
        const asset = project.assets.find(
          (candidate) => candidate.id === assetId && candidate.kind === 'image',
        );
        return asset
          ? [asset.id, asset.sha256 ?? '', asset.metadata?.status ?? null, asset.mimeType]
          : [assetId, null];
      });
      return {
        key: JSON.stringify({
          v: 1,
          instanceKey,
          projectRoot,
          id: animation.id,
          kind,
          structured: true,
          visual,
          resourceStates,
        }),
        valid: true,
        structured: true,
      };
    }
  }

  if (!firstFrame.assetId) {
    return {
      key: JSON.stringify({
        v: 1,
        instanceKey,
        projectRoot,
        id: animation.id,
        kind,
        structured: false,
        frameOrdinal: firstFrame.ordinal,
        missingAssetId: true,
      }),
      valid: false,
      structured: false,
    };
  }

  const asset = project.assets.find((candidate) => candidate.id === firstFrame.assetId);
  const assetValid = Boolean(
    asset && asset.kind === 'image' && asset.sha256 === firstFrame.sha256,
  );
  return {
    key: JSON.stringify({
      v: 1,
      instanceKey,
      projectRoot,
      id: animation.id,
      kind,
      structured: false,
      frameOrdinal: firstFrame.ordinal,
      assetId: firstFrame.assetId,
      sha256: firstFrame.sha256 ?? '',
      assetState: asset
        ? [asset.id, asset.kind, asset.sha256 ?? '', asset.metadata?.status ?? null, asset.mimeType]
        : null,
    }),
    valid: assetValid,
    structured: false,
  };
}

export async function readAnimationCoverFrame(input: {
  animation: ProjectAnimationDefinition;
  project: Project;
  projectRoot: string;
}): Promise<AnimationCoverReadResult> {
  const { animation, project, projectRoot } = input;
  const firstFrame = animation.frames[0];
  if (!firstFrame) return { ok: false };
  if ('kind' in animation && animation.kind === 'fla-graphic') {
    try {
      const preview = await readFlaGraphicFramePreview(
        animation,
        project,
        projectRoot,
        firstFrame.ordinal,
      );
      return { ok: true, mimeType: preview.mimeType, bytes: preview.bytes };
    } catch {
      return { ok: false };
    }
  }
  if (!firstFrame.assetId || !firstFrame.sha256) return { ok: false };
  return window.pandaStage.assets.readCanvasImage({
    projectRoot,
    assetId: firstFrame.assetId,
    sha256: firstFrame.sha256,
  });
}

export function useAnimationCover(input: {
  animation: ProjectAnimationDefinition;
  project: Project;
  projectRoot: string;
  projectInstanceId?: number | string | null;
  stageRef?: React.RefObject<HTMLDivElement | null>;
  lazy?: boolean;
}): { cover: AnimationCoverState; structured: boolean } {
  const { animation, project, projectRoot, projectInstanceId, stageRef, lazy = true } = input;
  const [cover, setCover] = useState<AnimationCoverState>({
    url: null,
    error: false,
    loading: false,
  });
  const dependency = useMemo(
    () =>
      resolveAnimationCoverDependency({
        animation,
        project,
        projectRoot,
        projectInstanceId,
      }),
    [animation, project, projectRoot, projectInstanceId],
  );
  const latestInputsRef = useRef({ animation, project, projectRoot });
  latestInputsRef.current = { animation, project, projectRoot };

  useEffect(() => {
    setCover({ url: null, error: false, loading: false });
    if (!dependency.valid) {
      setCover({ url: null, error: true, loading: false });
      return undefined;
    }
    const stage = lazy ? stageRef?.current ?? null : null;
    if (lazy && !stage) return undefined;
    const loader = createAnimationCoverLoader({
      read: () => readAnimationCoverFrame(latestInputsRef.current),
      createUrl: blobUrl,
      revokeUrl: (url) => URL.revokeObjectURL(url),
      onStateChange: setCover,
    });
    const observer =
      lazy && stage && typeof IntersectionObserver !== 'undefined'
        ? new IntersectionObserver(
            (entries) => {
              const entry = entries.find((candidate) => candidate.target === stage);
              if (entry) loader.setVisible(entry.isIntersecting);
            },
            { rootMargin: '64px 0px' },
          )
        : null;
    if (observer && stage) observer.observe(stage);
    else loader.setVisible(true);
    return () => {
      observer?.disconnect();
      loader.dispose();
    };
  }, [dependency.key, dependency.valid, lazy, stageRef]);

  return { cover, structured: dependency.structured };
}

interface AnimationCardScrollPosition {
  element: HTMLElement;
  top: number;
  left: number;
}

export interface AnimationPreviewDialogProps {
  open: boolean;
  previewAvailable?: boolean;
  animation: ProjectAnimationDefinition;
  project: Project;
  projectRoot: string;
  returnFocusRef?: React.RefObject<HTMLElement | null>;
  onClose: () => void;
}

/**
 * Shared modal shell for AnimationPreview (R02/R05): preserves identical
 * Tab/Shift+Tab focus loop, Escape isolation, body overflow lock, scroll
 * restoration, and focus return across browser cards and unified details.
 */
export function AnimationPreviewDialog({
  open,
  previewAvailable = true,
  animation,
  project,
  projectRoot,
  returnFocusRef,
  onClose: closePreview,
}: AnimationPreviewDialogProps): React.JSX.Element | null {
  const effectiveOpen = open && previewAvailable;
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const scrollPositionsRef = useRef<AnimationCardScrollPosition[]>([]);
  const windowScrollRef = useRef({ top: 0, left: 0 });
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (effectiveOpen) {
      wasOpenRef.current = true;
      const anchor = returnFocusRef?.current ?? null;
      scrollPositionsRef.current = [];
      for (let element = anchor?.parentElement ?? null; element; element = element.parentElement) {
        if (element.scrollHeight > element.clientHeight || element.scrollWidth > element.clientWidth) {
          scrollPositionsRef.current.push({ element, top: element.scrollTop, left: element.scrollLeft });
        }
      }
      windowScrollRef.current = { top: window.scrollY, left: window.scrollX };
      const previousOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
      closeButtonRef.current?.focus();
      return () => {
        document.body.style.overflow = previousOverflow;
      };
    }
    if (!wasOpenRef.current) return undefined;
    wasOpenRef.current = false;
    if (!previewAvailable) return undefined;
    const frame = window.requestAnimationFrame(() => {
      returnFocusRef?.current?.focus({ preventScroll: true });
      for (const position of scrollPositionsRef.current) {
        position.element.scrollTop = position.top;
        position.element.scrollLeft = position.left;
      }
      window.scrollTo(windowScrollRef.current.left, windowScrollRef.current.top);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [effectiveOpen, previewAvailable, returnFocusRef]);

  if (!effectiveOpen) return null;

  const handleDialogKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closePreview();
      return;
    }
    if (event.key !== 'Tab') return;
    const focusable = Array.from(
      dialogRef.current?.querySelectorAll<HTMLElement>(
        'button:not(:disabled), input:not(:disabled)',
      ) ?? [],
    );
    if (focusable.length === 0) return;
    const first = focusable[0]!;
    const last = focusable[focusable.length - 1]!;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const titleId = `animation-preview-title-${animation.id}`;
  const content = (
    <div
      className="animation-preview-backdrop"
      data-testid="animation-preview-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) closePreview();
      }}
    >
      <div
        aria-labelledby={titleId}
        aria-modal="true"
        className="animation-preview-dialog"
        data-testid="animation-preview-dialog"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={handleDialogKeyDown}
        ref={dialogRef}
        role="dialog"
        tabIndex={-1}
      >
        <button
          aria-label="关闭动画预览"
          className="animation-preview-close"
          data-testid="animation-preview-close"
          onClick={closePreview}
          ref={closeButtonRef}
          type="button"
        >
          <X aria-hidden="true" size={20} />
        </button>
        <AnimationPreview
          animation={animation}
          project={project}
          projectRoot={projectRoot}
          titleId={titleId}
        />
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(content, document.body) : null;
}

export interface AnimationLibraryCardProps {
  animation: ProjectAnimationDefinition;
  project: Project;
  projectRoot: string;
  projectInstanceId?: number | string;
  selected?: boolean;
  onSelect?(event?: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): void;
  onActivate?(): void;
  onBrowserDragStart?(transfer: DataTransfer): boolean;
  previewOpen?: boolean;
  previewAvailable?: boolean;
  onClosePreview?(): void;
}

export function AnimationLibraryCard({
  animation,
  project,
  projectRoot,
  projectInstanceId,
  selected, onSelect, onActivate, onBrowserDragStart, previewOpen, previewAvailable = true, onClosePreview,
}: AnimationLibraryCardProps): React.JSX.Element {
  const [localOpen, setLocalOpen] = useState(false);
  const open = previewAvailable && (previewOpen ?? localOpen);
  const closePreview = onClosePreview ?? (() => setLocalOpen(false));
  const coverStageRef = useRef<HTMLDivElement | null>(null);
  const cardRef = useRef<HTMLElement | null>(null);
  const draggedCardRef = useRef(false);
  const interactivePointer = useRef(false);
  const [nativeMessage, setNativeMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const firstFrame = animation.frames[0];
  const nativeDefinition = isNativeFlaGraphicDefinition(animation);
  const { cover, structured: hasStructuredCover } = useAnimationCover({
    animation,
    project,
    projectRoot,
    projectInstanceId,
    stageRef: coverStageRef,
    lazy: true,
  });
  const duplicateNativeDefinition = (): void => {
    try {
      const result = layerStore.duplicateNativeGraphicDefinition(animation.id);
      setNativeMessage({ kind: 'ok', text: `已创建独立副本“${result.name}”` });
    } catch (error) {
      setNativeMessage({
        kind: 'error',
        text: error instanceof Error ? error.message : '创建独立副本失败。',
      });
    }
  };
  const deleteNativeDefinition = (): void => {
    try {
      const released = layerStore.deleteNativeGraphicDefinition(animation.id);
      setNativeMessage({
        kind: 'ok',
        text: released.length > 0
          ? `已删除原生元件；${released.length} 个素材不再被引用，仍保留在素材库。`
          : '已删除原生元件。',
      });
    } catch (error) {
      setNativeMessage({
        kind: 'error',
        text: error instanceof Error ? error.message : '删除原生元件失败。',
      });
    }
  };

  const openPreview = (): void => setLocalOpen(true);

  const chooseCard = onSelect ?? openPreview;
  return (
    <>
      <article
        aria-haspopup={onSelect ? undefined : "dialog"}
        aria-pressed={onSelect ? Boolean(selected) : undefined}
        aria-label={`${animation.name}，${animation.frames.length} 帧，${formatDuration(animation.durationMs)}${onSelect ? "" : "，打开预览"}`}
        className={"asset-card animation-library-card" + (selected ? " asset-card-selected" : "")}
        onDoubleClick={event => { if (!(event.target as Element).closest('button, input, textarea, select, a')) onActivate?.(); }}
        data-asset-browser-target={Boolean(onSelect) || undefined}
        data-animation-id={animation.id}
        data-asset-kind="animation"
        data-category="animation"
        data-testid="animation-library-card"
        draggable
        onPointerDownCapture={event => { interactivePointer.current = Boolean((event.target as Element).closest('button, input, textarea, select, a')); }}
        onClick={event => {
          if (draggedCardRef.current) {
            draggedCardRef.current = false;
            return;
          }
          if (!(event.target as Element).closest('button, input, textarea, select, a')) chooseCard(event);
        }}
        onDragStart={(event) => {
          if (interactivePointer.current || (event.target as Element).closest('button, input, textarea, select, a') ||
            onBrowserDragStart?.(event.dataTransfer) === false) { event.preventDefault(); return; }
          draggedCardRef.current = true;
          event.dataTransfer.effectAllowed = 'copy';
          writeAssetDropPayload(event.dataTransfer, {
            version: 3,
            type: 'animation',
            animationId: animation.id,
          });
          const snapshot = editorProjectStore.getSnapshot();
          const shotId = shotStore.getCurrentShotId();
          const projectInstanceId =
            editorProjectStore.getProjectInstanceId();
          if (
            snapshot?.project.id === project.id &&
            snapshot.projectRoot === projectRoot &&
            snapshot.project.animations.some(
              (candidate) => candidate.id === animation.id,
            ) &&
            shotId &&
            snapshot.project.shots.some((candidate) => candidate.id === shotId) &&
            projectInstanceId !== null
          ) {
            writeAnimationDropContext(event.dataTransfer, {
              version: 1,
              animationId: animation.id,
              projectId: project.id,
              projectInstanceId,
              projectRevision: snapshot.revision,
              shotId,
            });
          }
        }}
        onDragEnd={() => {
          window.setTimeout(() => {
            draggedCardRef.current = false;
          }, 0);
        }}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return;
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            chooseCard();
          }
        }}
        ref={cardRef}
        role="button"
        tabIndex={0}
      >
        <div className="asset-card-preview animation-library-card-preview">
          <div className="animation-library-cover-stage" data-cover-error={cover.error} ref={coverStageRef}>
            {cover.url && firstFrame ? (
              <div
                className="animation-library-cover-canvas"
                style={{
                  aspectRatio: `${animation.source.canvas.width} / ${animation.source.canvas.height}`,
                  width: `min(100%, ${320 * animation.source.canvas.width / animation.source.canvas.height}px)`,
                }}
              >
                <img
                  alt=""
                  className="animation-library-cover-image"
                  draggable={false}
                  src={cover.url}
                  style={{
                    left: hasStructuredCover ? '0%' : `${firstFrame.offset.x / animation.source.canvas.width * 100}%`,
                    top: hasStructuredCover ? '0%' : `${firstFrame.offset.y / animation.source.canvas.height * 100}%`,
                    width: hasStructuredCover ? '100%' : `${firstFrame.sourceViewport.width / animation.source.canvas.width * 100}%`,
                    height: hasStructuredCover ? '100%' : `${firstFrame.sourceViewport.height / animation.source.canvas.height * 100}%`,
                  }}
                />
              </div>
            ) : cover.error ? <span>首帧暂不可用</span> : cover.loading ? <span>读取首帧…</span> : null}
          </div>
        </div>
        <span
          className="asset-card-type-badge asset-card-type-badge-animation"
          data-native-graphic={nativeDefinition ? 'true' : undefined}
        >
          {nativeDefinition ? '原生元件' : '动画'}
        </span>
        <span className="asset-card-copy">
          <strong className="asset-card-name" title={animation.name}>{animation.name}</strong>
          <span className="asset-card-context">{animation.frames.length} 帧 · {formatDuration(animation.durationMs)}</span>
        </span>
        {nativeDefinition ? (
          <div
            className="animation-library-native-actions"
            onClick={(event) => event.stopPropagation()}
            onDragStart={(event) => event.stopPropagation()}
            onKeyDown={(event) => event.stopPropagation()}
          >
            <button
              data-testid="native-graphic-duplicate"
              onClick={duplicateNativeDefinition}
              type="button"
            >
              独立副本
            </button>
            <button
              data-testid="native-graphic-delete"
              onClick={deleteNativeDefinition}
              type="button"
            >
              删除
            </button>
          </div>
        ) : null}
        {nativeMessage ? (
          <p
            className="animation-library-native-message"
            data-result={nativeMessage.kind}
            role={nativeMessage.kind === 'error' ? 'alert' : 'status'}
          >
            {nativeMessage.text}
          </p>
        ) : null}
      </article>
      <AnimationPreviewDialog
        animation={animation}
        onClose={closePreview}
        open={open}
        previewAvailable={previewAvailable}
        project={project}
        projectRoot={projectRoot}
        returnFocusRef={cardRef}
      />
    </>
  );
}

export function matchesAnimationSearch(animation: ProjectAnimationDefinition, normalizedQuery: string): boolean {
  return [animation.name, animation.source.basename ?? '', animation.source.targetName]
    .some((value) => value.toLocaleLowerCase('zh-CN').includes(normalizedQuery));
}

export function AnimationLibraryPanel({
  animations,
  project,
  projectRoot,
  searchQuery,
}: AnimationLibraryPanelProps): React.JSX.Element {
  const normalizedQuery = searchQuery.trim().toLocaleLowerCase('zh-CN');
  const visibleAnimations = useMemo(
    () => animations.filter((animation) => matchesAnimationSearch(animation, normalizedQuery)),
    [animations, normalizedQuery],
  );

  if (visibleAnimations.length === 0) {
    return (
      <div className="animation-library-empty" data-testid="animation-library-empty">
        <strong>{normalizedQuery ? '没有匹配的动画' : '还没有已导入的动画'}</strong>
        <p>{normalizedQuery ? '清除搜索条件后再试。' : '从 FLA 导入动画后，动画会显示在这里。'}</p>
      </div>
    );
  }

  return (
    <div className="asset-grid" data-testid="animation-library-panel">
      {visibleAnimations.map((animation) => (
        <AnimationLibraryCard
          animation={animation}
          key={animation.id}
          project={project}
          projectRoot={projectRoot}
        />
      ))}
    </div>
  );
}

interface AnimationPreviewProps {
  animation: ProjectAnimationDefinition;
  project: Project;
  projectRoot: string;
  titleId: string;
  playback?: TalkingAnimationPlayback;
  stillFrame?: number;
  active?: boolean;
}

type FrameLoadResult = 'loaded' | 'stale' | 'error';

function previewSourceFrame(
  offset: number, totalFrames: number, playback?: TalkingAnimationPlayback, stillFrame?: number,
): number {
  return stillFrame ?? (playback && resolveConfiguredAnimationFrameIndex(playback, totalFrames, offset)) ?? offset;
}

export function AnimationPreview({
  animation,
  project,
  projectRoot,
  titleId,
  playback,
  stillFrame,
  active = true,
}: AnimationPreviewProps): React.JSX.Element {
  const [frameIndex, setFrameIndex] = useState(0);
  const [frameUrl, setFrameUrl] = useState<string | null>(null);
  const [frameRasterBounds, setFrameRasterBounds] = useState<{
    rect: PreviewRect;
    visibleRect: PreviewRect | null;
  } | null>(null);
  const [windowSize, setWindowSize] = useState<{ width: number; height: number }>(() => ({
    width: typeof window === 'undefined' || !Number.isFinite(window.innerWidth) ? 1280 : window.innerWidth,
    height: typeof window === 'undefined' || !Number.isFinite(window.innerHeight) ? 800 : window.innerHeight,
  }));
  const [playing, setPlaying] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const frameIndexRef = useRef(0);
  const frameUrlRef = useRef<string | null>(null);
  const loadRequestRef = useRef(0);
  const playingRef = useRef(false);
  const playbackTimelineRef = useRef<AnimationPlaybackTimeline | null>(null);
  const pendingFrameIndexRef = useRef<number | null>(null);
  const configured = playback !== undefined || stillFrame !== undefined;
  const previewTimelineSpec = resolveFlaGraphicPreviewTimeline(animation, configured);
  const animationFrameRef = useRef<number | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;
  const wasActiveRef = useRef(active);
  const totalPreviewFrames = stillFrame !== undefined || playback?.mode === 'single frame' ? 1
    : playback ? playback.lastFrame - playback.firstFrame + 1 : previewTimelineSpec.totalFrames;
  const repeats = playback?.mode === 'loop' || playback?.mode === 'loop reverse';
  const displayedSourceFrame = previewSourceFrame(frameIndex, previewTimelineSpec.totalFrames, playback, stillFrame);
  const lastFrameIndex = Math.max(0, totalPreviewFrames - 1);

  const replaceFrameUrl = useCallback((nextUrl: string | null): void => {
    if (frameUrlRef.current) URL.revokeObjectURL(frameUrlRef.current);
    frameUrlRef.current = nextUrl;
    setFrameUrl(nextUrl);
  }, []);

  const loadFrame = useCallback(async (
    requestedIndex: number,
    shouldApply?: () => boolean,
  ): Promise<FrameLoadResult> => {
    const requestId = ++loadRequestRef.current;
    const spec = resolveFlaGraphicPreviewTimeline(animation, configured);
    const sample = spec.sampleAtFrameIndex(previewSourceFrame(requestedIndex, spec.totalFrames, playback, stillFrame));
    const frame = animation.frames.find(
      (candidate) => candidate.ordinal === sample.frameOrdinal,
    ) ?? animation.frames[requestedIndex];
    if (!frame) return 'error';
    setLoading(true);
    setError(null);
    try {
      const structuredFrame = 'kind' in animation && animation.kind === 'fla-graphic' &&
        Boolean(animation.structure?.frames.some((candidate) => candidate.ordinal === frame.ordinal));
      if (!structuredFrame) {
        const asset = frame.assetId
          ? project.assets.find((candidate) => candidate.id === frame.assetId)
          : undefined;
        if (!asset || asset.kind !== 'image' || asset.sha256 !== frame.sha256) {
          throw new Error('项目中的帧图片缺失或哈希不匹配。');
        }
      }
      let previewBytes: Uint8Array;
      let previewMimeType: string;
      let nextRasterBounds: { rect: PreviewRect; visibleRect: PreviewRect | null } | null = null;
      if ('kind' in animation && animation.kind === 'fla-graphic') {
        const preview = await readFlaGraphicFramePreview(
          animation,
          project,
          projectRoot,
          frame.ordinal,
          sample.internalTimeMs,
        );
        previewBytes = preview.bytes;
        previewMimeType = preview.mimeType;
        if (preview.structured && preview.rasterRect) {
          nextRasterBounds = {
            rect: preview.rasterRect,
            visibleRect: preview.visibleRect ?? null,
          };
        }
      } else {
        if (!frame.assetId) throw new Error('项目中的帧图片缺失或哈希不匹配。');
        const response = await window.pandaStage.assets.readCanvasImage({
          projectRoot,
          assetId: frame.assetId,
          sha256: frame.sha256 ?? '',
        });
        if (!response.ok) throw new Error(response.error.message);
        previewBytes = response.bytes;
        previewMimeType = response.mimeType;
      }
      if (requestId !== loadRequestRef.current) return 'stale';
      if (!['image/png', 'image/jpeg', 'image/svg+xml'].includes(previewMimeType)) {
        throw new Error('Frame image MIME type is invalid.');
      }      if (shouldApply && !shouldApply()) {
        setLoading(false);
        return 'stale';
      }
      const nextUrl = blobUrl(previewBytes, previewMimeType);
      replaceFrameUrl(nextUrl);
      setFrameRasterBounds(nextRasterBounds);
      frameIndexRef.current = requestedIndex;
      setFrameIndex(requestedIndex);
      setLoading(false);
      return 'loaded';
    } catch (loadError) {
      if (requestId !== loadRequestRef.current) return 'stale';
      replaceFrameUrl(null);
      setFrameRasterBounds(null);
      setLoading(false);
      setError(
        `第 ${requestedIndex + 1} 帧缺失或损坏，预览已停止：${
          loadError instanceof Error ? loadError.message : String(loadError)
        }`,
      );
      return 'error';
    }
  }, [animation, project, projectRoot, replaceFrameUrl, playback, stillFrame, configured]);

  useEffect(() => {
    playingRef.current = false;
    playbackTimelineRef.current = null;
    pendingFrameIndexRef.current = null;
    frameIndexRef.current = 0;
    setFrameIndex(0);
    setPlaying(false);
    replaceFrameUrl(null);
    if (activeRef.current) {
      void loadFrame(0, () => activeRef.current);
    } else {
      setLoading(false);
    }
    return () => {
      loadRequestRef.current += 1;
      playingRef.current = false;
      playbackTimelineRef.current = null;
      pendingFrameIndexRef.current = null;
      if (animationFrameRef.current !== null) {
        window.cancelAnimationFrame(animationFrameRef.current);
        animationFrameRef.current = null;
      }
      if (frameUrlRef.current) URL.revokeObjectURL(frameUrlRef.current);
      frameUrlRef.current = null;
    };
  }, [loadFrame, replaceFrameUrl]);

  useEffect(() => {
    if (active) {
      const becameActive = !wasActiveRef.current;
      wasActiveRef.current = true;
      if (becameActive && !frameUrlRef.current) {
        void loadFrame(frameIndexRef.current, () => activeRef.current);
      }
      return;
    }
    wasActiveRef.current = false;
    loadRequestRef.current += 1;
    playingRef.current = false;
    playbackTimelineRef.current = null;
    pendingFrameIndexRef.current = null;
    setPlaying(false);
    setLoading(false);
    if (animationFrameRef.current !== null) {
      window.cancelAnimationFrame(animationFrameRef.current);
      animationFrameRef.current = null;
    }
  }, [active, loadFrame]);

  const startPlayback = useCallback((fromIndex: number): void => {
    if (!activeRef.current) return;
    playbackTimelineRef.current = createAnimationPlaybackTimeline(
      previewTimelineSpec.fps,
      totalPreviewFrames,
      performance.now(),
      fromIndex,
    );
    pendingFrameIndexRef.current = null;
    playingRef.current = true;
    setPlaying(true);
  }, [previewTimelineSpec.fps, totalPreviewFrames]);

  const pausePlayback = (): void => {
    playingRef.current = false;
    playbackTimelineRef.current = null;
    pendingFrameIndexRef.current = null;
    setPlaying(false);
  };

  const play = (): void => {
    if (!activeRef.current || loading || error) return;
    if (!repeats && frameIndex >= lastFrameIndex) {
      void loadFrame(0, () => activeRef.current).then((loaded) => {
        if (loaded === 'loaded' && activeRef.current) startPlayback(0);
      });
      return;
    }
    startPlayback(frameIndex);
  };

  const replay = (): void => {
    if (!activeRef.current) return;
    pausePlayback();
    void loadFrame(0, () => activeRef.current).then((loaded) => {
      if (loaded === 'loaded' && activeRef.current) startPlayback(0);
    });
  };

  useEffect(() => {
    if (!playing || !active) return undefined;
    let disposed = false;
    const stop = (): void => {
      playingRef.current = false;
      playbackTimelineRef.current = null;
      pendingFrameIndexRef.current = null;
      setPlaying(false);
    };
    const tick = (now: number): void => {
      if (disposed || !playingRef.current || !activeRef.current) return;
      const timeline = playbackTimelineRef.current;
      if (!timeline) {
        stop();
        return;
      }
      const sample = sampleAnimationPlaybackTimeline(timeline, now);
      const nextIndex = repeats
        ? sampleLoopingAnimationFrameIndex(sample.elapsedMs, timeline.sourceFps, timeline.frameCount)
        : sample.frameIndex;
      if (!repeats && sample.complete) {
        stop();
        return;
      }
      if (
        nextIndex !== frameIndexRef.current &&
        pendingFrameIndexRef.current === null
      ) {
        const requestedIndex = nextIndex;
        pendingFrameIndexRef.current = requestedIndex;
        void loadFrame(requestedIndex, () => {
          const currentTimeline = playbackTimelineRef.current;
          return activeRef.current && playingRef.current && currentTimeline !== null &&
            (repeats
              ? sampleLoopingAnimationFrameIndex(performance.now() - currentTimeline.startedAtMs, currentTimeline.sourceFps, currentTimeline.frameCount)
              : sampleAnimationPlaybackTimeline(currentTimeline, performance.now()).frameIndex) === requestedIndex;
        }).then((result) => {
          if (pendingFrameIndexRef.current === requestedIndex) {
            pendingFrameIndexRef.current = null;
          }
          if (!disposed && activeRef.current && playingRef.current && result === 'error') stop();
        });
      }
      animationFrameRef.current = window.requestAnimationFrame(tick);
    };
    animationFrameRef.current = window.requestAnimationFrame(tick);
    return () => {
      disposed = true;
      if (animationFrameRef.current !== null) {
        window.cancelAnimationFrame(animationFrameRef.current);
        animationFrameRef.current = null;
      }
    };
  }, [active, loadFrame, playing, repeats]);

  useEffect(() => {
    const timeline = playbackTimelineRef.current;
    if (playing && frameUrl && timeline) {
      markAnimationPlaybackFrameVisible(timeline, frameIndex, performance.now());
    }
  }, [frameIndex, frameUrl, playing]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined;
    const handleResize = (): void => {
      setWindowSize({ width: window.innerWidth, height: window.innerHeight });
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener?.('resize', handleResize);
  }, []);

  const seek = (requestedIndex: number): void => {
    if (!activeRef.current) return;
    pausePlayback();
    void loadFrame(requestedIndex, () => activeRef.current);
  };

  const displayedFrameIndex = Math.min(
    displayedSourceFrame,
    Math.max(0, animation.frames.length - 1),
  );
  const displayedFrame = animation.frames[displayedFrameIndex];
  const displayedFrameIsStructured = Boolean(
    'kind' in animation && animation.kind === 'fla-graphic' &&
    displayedFrame &&
    animation.structure?.frames.some(
      (candidate) => candidate.ordinal === displayedFrame.ordinal,
    ),
  );
  const baseSessionViewport = useMemo(
    () =>
      resolveAnimationPreviewSessionViewport({
        animation,
        assets: project.assets,
        playback,
        stillFrame,
      }),
    [animation, project.assets, playback, stillFrame],
  );
  const sessionViewport = useMemo(
    () =>
      totalPreviewFrames === 1 && frameRasterBounds
        ? refineSingleFramePreviewViewport(
            baseSessionViewport,
            animation.source.canvas,
            frameRasterBounds,
          )
        : baseSessionViewport,
    [baseSessionViewport, animation.source.canvas, totalPreviewFrames, frameRasterBounds],
  );
  const displaySize = useMemo(
    () => computeAnimationPreviewDisplaySize(sessionViewport.viewport, windowSize),
    [sessionViewport.viewport, windowSize],
  );
  const frameImageRect: PreviewRect =
    displayedFrameIsStructured && frameRasterBounds
      ? rasterRectToCanvasCoords(frameRasterBounds.rect, animation.source.canvas)
      : displayedFrame
        ? {
            x: displayedFrame.offset.x,
            y: displayedFrame.offset.y,
            width: displayedFrame.sourceViewport.width,
            height: displayedFrame.sourceViewport.height,
          }
        : sessionViewport.viewport;
  const framePlacement = computePreviewFramePlacement(
    frameImageRect,
    sessionViewport.viewport,
    sessionViewport.mode === 'fit-canvas' && sessionViewport.hasUnmeasuredNodes,
  );

  return (
    <section className="animation-preview" data-animation-id={animation.id} data-testid="animation-preview">
      <header className="animation-preview-header">
        <div title={animation.name}>
          <strong id={titleId}>{animation.name}</strong>
        </div>
      </header>
      <div
        aria-busy={loading}
        className="animation-preview-stage"
        data-fit-mode={sessionViewport.mode}
        data-frame-index={displayedSourceFrame}
        data-testid="animation-preview-stage"
      >
        {frameUrl ? (
          <div
            className="animation-preview-canvas"
            data-fit-mode={sessionViewport.mode}
            data-testid="animation-preview-canvas"
            style={{
              aspectRatio: `${sessionViewport.viewport.width} / ${sessionViewport.viewport.height}`,
              width: `${displaySize.width}px`,
              height: `${displaySize.height}px`,
            }}
          >
            <img
              alt={`${animation.name}，第 ${displayedSourceFrame + 1} 帧`}
              src={frameUrl}
              style={framePlacement}
            />
          </div>
        ) : loading ? (
          <span>正在读取第 {displayedSourceFrame + 1} 帧…</span>
        ) : (
          <span>帧图片不可用</span>
        )}
      </div>
      {error ? <p className="animation-preview-error" role="alert">{error}</p> : null}
      <div className="animation-preview-controls">
        <button
          aria-label={playing ? '暂停动画' : '播放动画'}
          data-testid="animation-preview-play"
          disabled={(loading && !frameUrl) || animation.frames.length === 0 || Boolean(error)}
          onClick={() => {
            if (playing) {
              pausePlayback();
            } else {
              play();
            }
          }}
          type="button"
        >
          {playing ? <Pause aria-hidden="true" size={16} /> : <Play aria-hidden="true" size={16} />}
          {playing ? '暂停' : '播放'}
        </button>
        <button
          aria-label="从头重播动画"
          data-testid="animation-preview-replay"
          disabled={loading && !frameUrl}
          onClick={replay}
          type="button"
        >
          <RotateCcw aria-hidden="true" size={16} />
          重播
        </button>
        <label className="animation-preview-seek">
          <input
            aria-label="选择动画帧"
            data-testid="animation-preview-seek"
            max={lastFrameIndex}
            min={0}
            onChange={(event) => seek(Number(event.target.value))}
            type="range"
            value={frameIndex}
          />
          <output>{displayedSourceFrame + 1} / {previewTimelineSpec.totalFrames}</output>
        </label>
      </div>
    </section>
  );
}
