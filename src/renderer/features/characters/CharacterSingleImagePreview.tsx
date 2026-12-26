import { useEffect, useMemo, useRef, useState } from 'react';
import type { ImageAsset } from '../../../domain';
import type { ThumbnailState } from '../assets/AssetCard';
import { CanvasImageResourceSession, EMPTY_CANVAS_IMAGE_STATE } from '../canvas/canvasImageResources';
import { getThumbnailFallbackIconKind, ThumbnailStateIcon } from './ThumbnailStateIcon';

const EMPTY_PRELOAD_ASSETS: readonly ImageAsset[] = [];

export function CharacterSingleImagePreview({
  asset,
  preloadAssets = EMPTY_PRELOAD_ASSETS,
  projectRoot,
  label,
  flipX,
  thumbnail,
}: {
  asset: ImageAsset;
  preloadAssets?: readonly ImageAsset[];
  projectRoot: string;
  label: string;
  flipX?: boolean;
  thumbnail?: ThumbnailState;
}): React.JSX.Element {
  const sessionRef = useRef<CanvasImageResourceSession | null>(null);
  const [imageResult, setImageResult] = useState<{
    projectRoot: string;
    state: typeof EMPTY_CANVAS_IMAGE_STATE;
  }>({ projectRoot: '', state: EMPTY_CANVAS_IMAGE_STATE });
  const assets = useMemo(() => {
    const byId = new Map<string, ImageAsset>([[asset.id, asset]]);
    for (const candidate of preloadAssets) {
      if (!byId.has(candidate.id)) byId.set(candidate.id, candidate);
    }
    return [...byId.values()];
  }, [asset, preloadAssets]);
  const assetsKey = JSON.stringify([projectRoot, assets.map(({ id, sha256 }) => [id, sha256])]);

  useEffect(() => {
    const session = new CanvasImageResourceSession();
    sessionRef.current = session;
    return () => {
      sessionRef.current = null;
      session.dispose();
    };
  }, []);

  useEffect(() => {
    sessionRef.current?.reconcile(
      { contextKey: projectRoot, projectRoot, assets },
      (state) => setImageResult({ projectRoot, state }),
    );
  }, [assets, assetsKey, projectRoot]);

  const decoded = imageResult.projectRoot === projectRoot ? imageResult.state.images.get(asset.id) : undefined;
  const src = decoded?.src ?? (thumbnail?.status === 'ready' ? thumbnail.dataUrl : null);
  return src ? <img alt={label} draggable={false} src={src} style={flipX ? { transform: 'scaleX(-1)' } : undefined} /> :
    <ThumbnailStateIcon kind={getThumbnailFallbackIconKind(thumbnail)} />;
}
