import type { CharacterPartVisualSource, ImageAsset, VisualLocalRect } from '../../../domain';
import {
  CharacterPartInstanceService,
  characterPartInstanceBaseVisualSource,
  type CharacterPartInstanceReplaceInput,
} from '../../../domain/services/CharacterPartInstanceService';
import { CharacterPartAttachmentEventService } from '../../../domain/services/CharacterPartAttachmentEventService';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { selectionStore, type CharacterInstanceEditScope } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { CanvasImageResourceSession } from '../canvas/canvasImageResources';
import { timelineUiStore } from '../timeline/timelineUiStore';
import { visibleImageRect } from './characterAssemblyPreview';
import { measureImageVisibleBounds } from './measureImageVisibleBounds';

export interface CharacterPartInstanceEditTarget {
  readonly scope: CharacterInstanceEditScope;
  readonly snapshot: EditorProjectSnapshot;
  readonly partId: string;
  readonly timeMs: number;
  readonly autoKey: boolean;
}

export type CharacterPartAttachmentWriteTarget = 'auto' | 'base' | 'key';

function writesAttachmentKey(target: CharacterPartInstanceEditTarget, writeTarget: CharacterPartAttachmentWriteTarget): boolean {
  return writeTarget === 'key' || (writeTarget === 'auto' && target.autoKey);
}

export interface CharacterPartInstanceReplaceOptions {
  readonly target: CharacterPartInstanceEditTarget;
  readonly source: CharacterPartVisualSource;
  readonly sizeMode?: 'fit' | 'original';
  readonly allowRigidFallback?: boolean;
  readonly visibleBounds?: VisualLocalRect;
  readonly originalVisibleBounds?: VisualLocalRect;
  readonly anchors?: CharacterPartInstanceReplaceInput['anchors'];
  readonly isCurrent?: () => boolean;
  readonly writeTarget?: CharacterPartAttachmentWriteTarget;
}

export function planCharacterPartReplacementPreview(input: {
  readonly target: CharacterPartInstanceEditTarget;
  readonly source: CharacterPartVisualSource;
  readonly sizeMode: 'fit' | 'original';
  readonly visibleBounds?: VisualLocalRect;
  readonly originalVisibleBounds?: VisualLocalRect;
  readonly anchors?: CharacterPartInstanceReplaceInput['anchors'];
}) {
  const { snapshot, scope, partId } = input.target;
  try {
    const planned = new CharacterPartInstanceService().planReplacementWithAnchors(snapshot.project, {
      shotId: scope.shotId,
      layerId: scope.layerId,
      partId,
      source: input.source,
      sizeMode: input.sizeMode,
      ...(input.visibleBounds ? { visibleBounds: input.visibleBounds } : {}),
      ...(input.originalVisibleBounds ? { originalVisibleBounds: input.originalVisibleBounds } : {}),
      ...(input.anchors ? { anchors: input.anchors } : {}),
    });
    return { ok: true as const, visual: planned.visual, effectiveAnchors: planned.effectiveAnchors };
  } catch (error) {
    return { ok: false as const, message: error instanceof Error ? error.message : '无法预览握点对齐。' };
  }
}

export function characterPartInstanceImageSource(asset: ImageAsset): CharacterPartVisualSource {
  return {
    kind: 'image',
    assetId: asset.id,
    imageMapping: {
      sourceWidth: asset.width,
      sourceHeight: asset.height,
      crop: { x: 0, y: 0, width: asset.width, height: asset.height },
      exportScale: 1,
    },
  };
}

export function captureCharacterPartInstanceEditTarget(
  partId = selectionStore.getSelectedCharacterPartId(),
): CharacterPartInstanceEditTarget | null {
  const scope = selectionStore.getCharacterInstanceEditScope();
  const snapshot = editorProjectStore.getSnapshot();
  if (!scope || !snapshot || !partId || partId !== selectionStore.getSelectedCharacterPartId()) return null;
  const ui = timelineUiStore.getSnapshot();
  return { scope, snapshot, partId, timeMs: ui.currentTimeMs, autoKey: ui.characterMotionAutoKey };
}

export function isCharacterPartInstanceEditTargetCurrent(target: CharacterPartInstanceEditTarget): boolean {
  const { scope, snapshot, partId } = target;
  const ui = timelineUiStore.getSnapshot();
  return selectionStore.getCharacterInstanceEditScope() === scope &&
    selectionStore.getSelectedCharacterPartId() === partId &&
    editorProjectStore.getSnapshot() === snapshot &&
    editorProjectStore.getProjectInstanceId() === scope.projectInstanceId &&
    shotStore.getCurrentShotId() === scope.shotId &&
    ui.currentTimeMs === target.timeMs && ui.characterMotionAutoKey === target.autoKey;
}

function imageAsset(snapshot: EditorProjectSnapshot, source: CharacterPartVisualSource | undefined): ImageAsset | undefined {
  return source?.kind === 'image'
    ? snapshot.project.assets.find(
        (asset): asset is ImageAsset => asset.id === source.assetId && asset.kind === 'image',
      )
    : undefined;
}

function pixelBounds(asset: ImageAsset, image: HTMLImageElement | undefined): VisualLocalRect | undefined {
  const bounds = measureImageVisibleBounds(image);
  return bounds
    ? visibleImageRect({ x: 0, y: 0, width: asset.width, height: asset.height }, bounds)
    : undefined;
}

/** Both Inspector and an explicit Stage Part drop use the same guarded edit. */
export async function replaceCharacterPartInstanceSource({
  target, source, sizeMode, allowRigidFallback, visibleBounds, originalVisibleBounds, anchors, isCurrent, writeTarget = 'auto',
}: CharacterPartInstanceReplaceOptions): Promise<boolean> {
  const active = () => isCharacterPartInstanceEditTargetCurrent(target) && (isCurrent?.() ?? true);
  if (!active()) return false;
  const { snapshot, scope, partId } = target;
  const address = { shotId: scope.shotId, layerId: scope.layerId, partId };
  const next = imageAsset(snapshot, source);
  const original = imageAsset(snapshot, characterPartInstanceBaseVisualSource(snapshot.project, address));
  const requested = [
    ...(!visibleBounds && next?.sha256 ? [next] : []),
    ...(!originalVisibleBounds && original?.sha256 ? [original] : []),
  ];
  if (requested.length > 0) {
    // A short-lived existing Canvas decode session owns and releases its
    // resources. Selection/project/seek cancels the entire async edit.
    const session = new CanvasImageResourceSession();
    const releases: (() => void)[] = [];
    try {
      const settled = await new Promise<ReturnType<typeof session.getSnapshot> | null>((resolve) => {
        const checkCurrent = () => { if (!active()) resolve(null); };
        releases.push(selectionStore.subscribe(checkCurrent), editorProjectStore.subscribe(checkCurrent),
          shotStore.subscribe(checkCurrent), timelineUiStore.subscribe(checkCurrent));
        session.reconcile({
          contextKey: String(scope.projectInstanceId),
          projectRoot: snapshot.projectRoot,
          assets: [...new Map(requested.map((asset) => [asset.id, asset])).values()],
        }, (state) => {
          if (!active()) resolve(null);
          else if (requested.every(({ id }) => state.images.has(id) || state.missing.has(id))) resolve(state);
        });
      });
      if (!settled || !active()) return false;
      if (next && !visibleBounds) {
        if (settled.missing.has(next.id)) throw new Error('无法读取替换素材。');
        visibleBounds = pixelBounds(next, settled.images.get(next.id));
      }
      if (original && !originalVisibleBounds) {
        originalVisibleBounds = pixelBounds(original, settled.images.get(original.id));
      }
    } finally {
      releases.forEach((release) => release());
      session.dispose();
    }
  }
  if (!active()) return false;
  const key = writesAttachmentKey(target, writeTarget);
  const input = {
    ...address,
    source,
    sizeMode,
    allowRigidFallback,
    visibleBounds,
    originalVisibleBounds,
    ...(anchors ? { anchors } : {}),
  };
  return editorProjectStore.editProjectWithResult((project) => ({
    project: key
      ? new CharacterPartAttachmentEventService().setSource(project, { ...input, timeMs: target.timeMs })
      : new CharacterPartInstanceService().replace(project, input),
    value: undefined,
  }), {
    label: key ? '添加部件换件点' : '替换角色实例部件',
    guard: { snapshot, projectInstanceId: scope.projectInstanceId, onStale: () => new Error('部件目标已变化。') },
  }).changed;
}

export function restoreCharacterPartInstanceSource(
  target: CharacterPartInstanceEditTarget,
  writeTarget: CharacterPartAttachmentWriteTarget = 'auto',
): boolean {
  if (!isCharacterPartInstanceEditTargetCurrent(target)) return false;
  const { snapshot, scope, partId } = target;
  const key = writesAttachmentKey(target, writeTarget);
  const address = { shotId: scope.shotId, layerId: scope.layerId, partId };
  return editorProjectStore.editProjectWithResult((project) => ({
    project: key
      ? new CharacterPartAttachmentEventService().setInherit(project, { ...address, timeMs: target.timeMs })
      : new CharacterPartInstanceService().restore(project, address),
    value: undefined,
  }), {
    label: key ? '插入恢复继承点' : '恢复角色实例部件',
    guard: { snapshot, projectInstanceId: scope.projectInstanceId, onStale: () => new Error('部件目标已变化。') },
  }).changed;
}

export function deleteCharacterPartAttachmentAtTarget(
  target: CharacterPartInstanceEditTarget, eventId: string,
): boolean {
  if (!isCharacterPartInstanceEditTargetCurrent(target)) return false;
  const { snapshot, scope, partId } = target;
  const stored = snapshot.project.shots.find(shot => shot.id === scope.shotId)?.timelineEvents.find(event =>
    event.id === eventId && event.type === 'character-part-attachment' && event.layerId === scope.layerId && event.partId === partId);
  if (!stored) return false;
  return editorProjectStore.editProjectWithResult((project) => ({
    project: new CharacterPartAttachmentEventService().delete(project, { shotId: scope.shotId, layerId: scope.layerId, eventId }),
    value: undefined,
  }), {
    label: '删除部件换件点',
    guard: { snapshot, projectInstanceId: scope.projectInstanceId, onStale: () => new Error('换件点目标已变化。') },
  }).changed;
}
