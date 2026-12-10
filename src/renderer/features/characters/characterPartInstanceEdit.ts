import type { CharacterPartVisualSource, ImageAsset, VisualLocalRect } from '../../../domain';
import {
  CharacterPartInstanceService,
  characterPartInstanceBaseVisualSource,
} from '../../../domain/services/CharacterPartInstanceService';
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

export interface CharacterPartInstanceReplaceOptions {
  readonly target: CharacterPartInstanceEditTarget;
  readonly source: CharacterPartVisualSource;
  readonly sizeMode?: 'fit' | 'original';
  readonly allowRigidFallback?: boolean;
  readonly visibleBounds?: VisualLocalRect;
  readonly originalVisibleBounds?: VisualLocalRect;
  readonly isCurrent?: () => boolean;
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

function targetCurrent(target: CharacterPartInstanceEditTarget): boolean {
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
  target, source, sizeMode, allowRigidFallback, visibleBounds, originalVisibleBounds, isCurrent,
}: CharacterPartInstanceReplaceOptions): Promise<boolean> {
  const active = () => targetCurrent(target) && (isCurrent?.() ?? true);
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
  return editorProjectStore.editProjectWithResult((project) => ({
    project: new CharacterPartInstanceService().replace(project, {
      ...address, source, sizeMode, allowRigidFallback, visibleBounds, originalVisibleBounds,
    }),
    value: undefined,
  }), {
    label: '替换角色实例部件',
    guard: { snapshot, projectInstanceId: scope.projectInstanceId, onStale: () => new Error('部件目标已变化。') },
  }).changed;
}

export function restoreCharacterPartInstanceSource(target: CharacterPartInstanceEditTarget): boolean {
  if (!targetCurrent(target)) return false;
  const { snapshot, scope, partId } = target;
  return editorProjectStore.editProjectWithResult((project) => ({
    project: new CharacterPartInstanceService().restore(project, {
      shotId: scope.shotId, layerId: scope.layerId, partId,
    }),
    value: undefined,
  }), {
    label: '恢复角色实例部件',
    guard: { snapshot, projectInstanceId: scope.projectInstanceId, onStale: () => new Error('部件目标已变化。') },
  }).changed;
}
