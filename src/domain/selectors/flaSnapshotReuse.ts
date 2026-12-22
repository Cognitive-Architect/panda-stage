import type { ImageAsset } from '../models/asset';
import type { Project } from '../models/project';
import type { FlaRenderTarget } from '../../shared/fla-static-snapshot-api';

/** Find an already-imported image asset produced from the exact same FLA target & frame. */
export function findMatchingFlaSnapshotAsset(
  project: Pick<Project, 'assets'>,
  sourceSha256: string,
  target: Pick<FlaRenderTarget, 'renderTargetId' | 'selectedFrameIndex'>,
  previewSha256: string,
): ImageAsset | undefined {
  const selectedFrameIndex = target.selectedFrameIndex ?? 0;
  return project.assets.find((asset): asset is ImageAsset =>
    asset.kind === 'image' &&
    asset.sha256 === previewSha256 &&
    asset.flaSnapshot !== undefined &&
    asset.flaSnapshot.sourceSha256 === sourceSha256 &&
    asset.flaSnapshot.renderTargetId === target.renderTargetId &&
    asset.flaSnapshot.selectedFrameIndex === selectedFrameIndex,
  );
}
