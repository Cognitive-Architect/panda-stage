import { resolveCharacterPartVisualSource, type CharacterPart, type ImageAsset, type VisualLocalRect } from '../../../domain';
import type { EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { CanvasImageResourceSession, type CanvasImageState } from '../canvas/canvasImageResources';
import { getAdaptivePartAlphaHitMap } from './adaptivePartHitTesting';
import { visibleImageRect } from './characterAssemblyPreview';

export type FaceImageBounds = ReadonlyMap<string, VisualLocalRect>;

export function facePartImageId(part: CharacterPart): string | undefined {
  const source = resolveCharacterPartVisualSource(part);
  return source.kind === 'image' ? source.assetId : undefined;
}

/** Bind the original Part, even if the stage is currently displaying an expression. */
export function measureFaceBindingImages(
  snapshot: EditorProjectSnapshot,
  ids: ReadonlySet<string>,
  decoded?: CanvasImageState,
  timeoutMs = 3000,
): FaceImageBounds | Promise<FaceImageBounds> {
  const measured = new Map<string, VisualLocalRect>();
  const measure = (asset: ImageAsset, image: HTMLImageElement) => {
    const { visibleBounds } = getAdaptivePartAlphaHitMap(image);
    if (visibleBounds) measured.set(asset.id,
      visibleImageRect({ x: 0, y: 0, width: asset.width, height: asset.height }, visibleBounds));
  };
  const requested: ImageAsset[] = [];
  for (const asset of snapshot.project.assets) {
    if (asset.kind !== 'image' || !ids.has(asset.id) || !asset.sha256) continue;
    const current = decoded?.sourceKeys.get(asset.id) === asset.sha256 && decoded.images.get(asset.id);
    if (current) measure(asset, current);
    else requested.push(asset);
  }
  if (!requested.length) return measured;

  // Hidden originals may not be in the current preview. Only a missing or
  // unreadable member falls back to its crop, without holding the edit queue.
  const session = new CanvasImageResourceSession();
  let timer: ReturnType<typeof setTimeout>;
  return new Promise<FaceImageBounds>((resolve) => {
    timer = setTimeout(() => resolve(measured), timeoutMs);
    session.reconcile({
      contextKey: snapshot.project.id, projectRoot: snapshot.projectRoot, assets: requested,
    }, state => {
      for (const asset of requested) {
        const image = state.images.get(asset.id);
        if (image && !measured.has(asset.id)) measure(asset, image);
      }
      if (requested.every(a => state.images.has(a.id) || state.missing.has(a.id))) resolve(measured);
    });
  }).finally(() => {
    clearTimeout(timer);
    session.dispose();
  });
}
