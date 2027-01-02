import type { ActionPresetId } from '../../../domain';
import { dropTrial, hasCurrentTrialDrag, hasTrialDrag, isSoundTrial, subscribeTrialInvalidation, type TrialDestination } from '../assets/arsenalDrag';
import { hasActionPresetDrag, readActionPresetDrag } from '../actions/actionWorkbench';
import {
  useLayoutEffect, useRef, useState,
  type DragEvent,
  type RefObject,
} from 'react';
import {
  clampLayerPosition,
  screenToStage,
  type Point,
  type ViewportTransform,
} from '../../../domain';
import {
  ASSET_DRAG_MIME,
  CHARACTER_DRAG_MIME,
  readCharacterDrop,
  isCurrentAnimationDropContext,
  isCurrentAssetBrowserDrop,
  parseAssetDropPayload,
  readAnimationDropContext,
  type AnimationDropTarget,
  type AssetDropPayload,
} from '../assets/AssetDropPayload';

export interface CanvasDropPreview {
  payload: AssetDropPayload | null;
  point: Point;
  trial?: true;
  trialLabel?: string;
  replacementLabel?: string;
}

export interface CanvasDropHandlers {
  dragOver: boolean;
  onDragEnter: (event: DragEvent<HTMLDivElement>) => void;
  onDragLeave: (event: DragEvent<HTMLDivElement>) => void;
  onDragOver: (event: DragEvent<HTMLDivElement>) => void;
  onDrop: (event: DragEvent<HTMLDivElement>) => void;
}

export interface CanvasDropOptions {
  viewportRef: RefObject<HTMLDivElement | null>;
  transform: ViewportTransform;
  disabled: boolean;
  interactionDisabled: boolean;
  animationDropTarget: AnimationDropTarget | null;
  onPreview: (preview: CanvasDropPreview | null) => void;
  replacementSession?: object | null;
  onDropAsset: (
    payload: AssetDropPayload,
    point: Point,
    partId?: string,
  ) => void;
  onError: (message: string) => void;
  onCharacterDrop?: (characterId: string, point: Point) => void;
  onActionDrop?: (presetId: ActionPresetId, point: Point) => void;
  resolveTrialDestination?: (point: Point) => Exclude<TrialDestination, { kind: 'timeline' }> | null;
}

export interface CanvasClientPointInput {
  client: Point;
  viewportOrigin: Point;
  scroll: Point;
  transform: ViewportTransform;
}

export function mapClientPointToLayerPosition(
  input: CanvasClientPointInput,
): Point | null {
  const point = screenToStage(
    {
      x:
        input.client.x -
        input.viewportOrigin.x +
        input.scroll.x,
      y:
        input.client.y -
        input.viewportOrigin.y +
        input.scroll.y,
    },
    input.transform,
  );
  return point ? clampLayerPosition(point) : null;
}

function hasAssetType(event: DragEvent<HTMLDivElement>): boolean {
  return Array.from(event.dataTransfer.types).includes(ASSET_DRAG_MIME);
}

function readPayload(
  event: DragEvent<HTMLDivElement>,
): AssetDropPayload | null {
  const serialized = event.dataTransfer.getData(ASSET_DRAG_MIME);
  if (!serialized) return null;
  try {
    return parseAssetDropPayload(serialized);
  } catch {
    return null;
  }
}

export function useCanvasDrop({
  viewportRef,
  transform,
  disabled,
  interactionDisabled,
  animationDropTarget,
  onPreview,
  onDropAsset,
  replacementSession = null,
  onActionDrop,
  onCharacterDrop,
  resolveTrialDestination = point => ({ kind: 'canvas', point }),
  onError,
}: CanvasDropOptions): CanvasDropHandlers {
  const [dragOver, setDragOver] = useState(false);
  const trialMarker = useRef(false);
  const { projectId, projectInstanceId, projectRevision, shotId } = animationDropTarget ?? {};
  useLayoutEffect(() => {
    const clear = () => {
      if (!trialMarker.current) return;
      trialMarker.current = false;
      setDragOver(false);
      onPreview(null);
    };
    clear();
    const unsubscribe = subscribeTrialInvalidation(clear);
    window.addEventListener('dragend', clear);
    window.addEventListener('blur', clear);
    return () => {
      unsubscribe();
      window.removeEventListener('dragend', clear);
      window.removeEventListener('blur', clear);
    };
  }, [projectId, projectInstanceId, projectRevision, shotId, disabled, onPreview]);

  // An explicit part drag must not turn into a layer drop when the user
  // exits the tool, even if dragover fires again in the same shot.
  const origin = useRef<object | null | undefined>(undefined);
  useLayoutEffect(() => {
    const start = () => { origin.current = replacementSession; };
    const clear = () => {
      if (origin.current !== undefined) {
        setDragOver(false);
        onPreview(null);
      }
    };
    const end = () => { clear(); origin.current = undefined; };
    const cancel = () => { if (origin.current !== undefined) { clear(); origin.current = {}; } };
    if (origin.current !== replacementSession) clear();
    window.addEventListener('dragstart', start, true);
    window.addEventListener('dragend', end);
    window.addEventListener('blur', cancel);
    return () => {
      window.removeEventListener('dragstart', start, true);
      window.removeEventListener('dragend', end);
      window.removeEventListener('blur', cancel);
    };
  }, [replacementSession, onPreview]);

  const pointFor = (
    event: DragEvent<HTMLDivElement>,
  ): Point | null => {
    const viewport = viewportRef.current;
    if (!viewport) return null;
    const rect = viewport.getBoundingClientRect();
    return mapClientPointToLayerPosition({
      client: { x: event.clientX, y: event.clientY },
      viewportOrigin: { x: rect.left + viewport.clientLeft, y: rect.top + viewport.clientTop },
      scroll: {
        x: viewport.scrollLeft,
        y: viewport.scrollTop,
      },
      transform,
    });
  };

  const preview = (event: DragEvent<HTMLDivElement>): void => {
    const point = pointFor(event);
    const payload = readPayload(event);
    if (hasAssetType(event)) {
      if (origin.current === undefined) origin.current = replacementSession;
      if (replacementSession || origin.current !== replacementSession) {
        const part = point && !interactionDisabled && origin.current === replacementSession &&
          (!payload || payload.type === 'asset-image' || payload.type === 'animation')
          ? resolveTrialDestination(point) : null;
        const valid = part?.kind === 'part';
        event.dataTransfer.dropEffect = valid ? 'copy' : 'none';
        setDragOver(valid);
        onPreview(valid ? { payload, point: part.point, replacementLabel: '换件 · ' + part.label } : null);
        return;
      }
    }
    if (!point || (interactionDisabled && payload && payload.type !== 'animation')) {
      onPreview(null);
      return;
    }
    onPreview({ payload, point });
  };

  function previewTrial(event: DragEvent<HTMLDivElement>) {
    const point = !isSoundTrial() && hasCurrentTrialDrag(event.dataTransfer, animationDropTarget) ? pointFor(event) : null;
    const destination = point && resolveTrialDestination(point);
    event.preventDefault();
    event.dataTransfer.dropEffect = destination ? 'copy' : 'none';
    trialMarker.current = !!destination;
    setDragOver(!!destination);
    onPreview(destination ? { payload: null, point: destination.point, trial: true,
      ...(destination.kind === 'part' && { trialLabel: '换件 · ' + destination.label }),
      ...(destination.kind === 'canvas' && destination.prop && { trialLabel: '道具试装 · ' + destination.prop.label }) } : null);
  }

  const characterDrag = (event: DragEvent<HTMLDivElement>) =>
    Boolean(onCharacterDrop && event.dataTransfer.types.includes(CHARACTER_DRAG_MIME));
  return {
    dragOver,
    onDragEnter: (event) => {
      if (disabled) return;
      if (hasTrialDrag(event.dataTransfer)) { previewTrial(event); return; }
      if (onActionDrop && hasActionPresetDrag(event.dataTransfer)) {
        event.preventDefault();
        return;
      }
      if (!hasAssetType(event) && !(characterDrag(event) && !interactionDisabled)) return;
      event.preventDefault();
      setDragOver(true);
      preview(event);
    },
    onDragLeave: (event) => {
      if (
        event.relatedTarget instanceof Node &&
        event.currentTarget.contains(event.relatedTarget)
      ) {
        return;
      }
      trialMarker.current = false;
      setDragOver(false);
      onPreview(null);
    },
    onDragOver: (event) => {
      if (disabled) return;
      if (hasTrialDrag(event.dataTransfer)) { previewTrial(event); return; }
      if (onActionDrop && hasActionPresetDrag(event.dataTransfer)) {
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
        return;
      }
      if (!hasAssetType(event) && !(characterDrag(event) && !interactionDisabled)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
      setDragOver(true);
      preview(event);
    },
    onDrop: (event) => {
      if (disabled) return;
      if (hasTrialDrag(event.dataTransfer)) {
        event.preventDefault();
        event.stopPropagation();
        trialMarker.current = false;
        setDragOver(false);
        onPreview(null);
        if (isSoundTrial()) return;
        const point = pointFor(event);
        const destination = point && resolveTrialDestination(point);
        if (!destination || !dropTrial(event.dataTransfer, animationDropTarget, destination)) {
          onError('请从百宝阁重新拖入当前画布。');
        }
        return;
      }
      if (onActionDrop && hasActionPresetDrag(event.dataTransfer)) {
        event.preventDefault();
        event.stopPropagation();
        const id = readActionPresetDrag(event.dataTransfer);
        const point = pointFor(event);
        if (!id || !point) { onError('动作拖放已过期或不在舞台内。'); return; }
        onActionDrop(id, point);
        return;
      }
      if (onCharacterDrop && characterDrag(event)) {
        event.preventDefault();
        event.stopPropagation();
        setDragOver(false);
        onPreview(null);
        const id = readCharacterDrop(event.dataTransfer, animationDropTarget);
        const point = pointFor(event);
        if (interactionDisabled || !id || !point) {
          onError('角色拖放已过期或不可用，请回到当前镜头的起始帧重试。');
          return;
        }
        onCharacterDrop(id, point);
        return;
      }
      if (!hasAssetType(event)) return;
      event.preventDefault();
      const payload = readPayload(event);
      const point = pointFor(event);
      setDragOver(false);
      onPreview(null);
      const session = origin.current;
      origin.current = undefined;
      if (session !== undefined && session !== replacementSession) return;
      if (!payload) {
        onError('拖放载荷无效；未创建图层。');
        return;
      }
      if (!isCurrentAssetBrowserDrop(event.dataTransfer, animationDropTarget)) {
        onError('素材拖放已过期，请从当前镜头重新拖入。');
        return;
      }
      if (
        payload.type === 'animation' &&
        !isCurrentAnimationDropContext(
          readAnimationDropContext(event.dataTransfer),
          animationDropTarget,
          payload.animationId,
        )
      ) {
        onError('动画拖放请求已过期，请从当前工程的当前镜头重新拖入。');
        return;
      }
      if (interactionDisabled && payload.type !== 'animation') {
        onError('时间轴预览中只能添加动画实例；其他图层请回到 0:00。');
        return;
      }
      if (payload.type === 'audio') {
        onError('音频素材不能放入画布。');
        return;
      }
      if (!point) {
        onError('无法把落点转换为画布坐标。');
        return;
      }
      if (replacementSession) {
        if (interactionDisabled || (payload.type !== 'asset-image' && payload.type !== 'animation')) return;
        const part = resolveTrialDestination(point);
        if (part?.kind === 'part') onDropAsset(payload, point, part.partId);
        return;
      }
      onDropAsset(payload, point);
    },
  };
}
