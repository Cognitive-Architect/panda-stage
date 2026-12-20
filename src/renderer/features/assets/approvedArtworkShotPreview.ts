import { planShotArtworkReturn } from '../../../domain/services/ShotArtworkReturnService';
import type { Project } from '../../../domain/models/project';
import { CANVAS_IMAGE_MAX_BYTES, type AssetCanvasImageReadRequest, type AssetCanvasImageReadResponse } from '../../../shared/asset-canvas-image-api';
import type { ResourceLibraryNativeResponse } from '../../../shared/resource-library-api';
import type { EditorProjectSnapshot } from '../../stores/EditorProjectStore';

type SyncPlan = Extract<ResourceLibraryNativeResponse, { status: 'sync-plan' }>['sync'];
export type ApprovedArtworkProof = NonNullable<SyncPlan['verifiedArtworkProposal']>;
export type ApprovedArtworkBitmap = { sha256: string; response: Extract<AssetCanvasImageReadResponse, { ok: true }> };
export type ApprovedArtworkShotPreview = {
  source: EditorProjectSnapshot; instanceId: number; shotId: string; draft: Project;
  image: (request: AssetCanvasImageReadRequest) => Promise<AssetCanvasImageReadResponse>;
};

export function prepareApprovedArtworkShotPreview(source: EditorProjectSnapshot, instanceId: number, expected: ApprovedArtworkProof,
  fresh: ApprovedArtworkProof, bitmaps: readonly ApprovedArtworkBitmap[], candidate: boolean,
  readOtherImage: ApprovedArtworkShotPreview['image']): ApprovedArtworkShotPreview {
  if (source.revision !== fresh.revision || expected.revision !== fresh.revision || expected.shotId !== fresh.shotId ||
      expected.layerId !== fresh.layerId || expected.sourcePartId !== fresh.sourcePartId || expected.localPartId !== fresh.localPartId ||
      expected.original.id !== fresh.original.id || expected.original.sha256 !== fresh.original.sha256 ||
      expected.replacement.id !== fresh.replacement.id || expected.replacement.sha256 !== fresh.replacement.sha256 ||
      fresh.original.id === fresh.replacement.id || bitmaps.length !== 2 ||
      bitmaps.reduce((sum, row) => sum + row.response.bytes.byteLength, 0) > CANVAS_IMAGE_MAX_BYTES) {
    throw new Error('画稿依据变动或超出试看预算，请重新核对。');
  }
  const images = new Map([fresh.original, fresh.replacement].map(asset => {
    const reply = bitmaps.find(row => row.response.assetId === asset.id && row.sha256 === asset.sha256)?.response;
    const saved = source.project.assets.find(row => row.id === asset.id && row.kind === 'image' && row.sha256 === asset.sha256);
    if (!reply || !saved || reply.mimeType === 'image/svg+xml') throw new Error('未得到两张确切的原始位图。');
    return [asset.id, { sha: asset.sha256, reply }] as const;
  }));
  const { project } = planShotArtworkReturn(source.project, { originalAssetId: fresh.original.id, replacementAssetId: fresh.replacement.id,
    targets: [{ layerId: fresh.layerId, partId: fresh.localPartId }] }, fresh.shotId);
  if (project === source.project) throw new Error('找不到可在旧镜单独试看的认可部件。');
  const selected = candidate ? project : source.project;
  const shot = selected.shots.find(row => row.id === fresh.shotId);
  if (!shot) throw new Error('所选旧镜不在当前工程。');
  return { source, instanceId, shotId: shot.id,
    // This is a private Player model, not a saved Project or a rehearsal.
    draft: { ...selected, shots: [shot], activeEditorialSequenceId: undefined },
    image: request => {
      const pinned = images.get(request.assetId);
      if (request.projectRoot !== source.projectRoot || pinned && pinned.sha !== request.sha256) {
        return Promise.resolve({ ok: false, error: { code: 'ASSET_CANVAS_IMAGE_HASH_MISMATCH', assetId: request.assetId,
          message: '播放器请求了试看范围外的图片版本。' } });
      }
      return pinned ? Promise.resolve(pinned.reply) : readOtherImage(request);
    },
  };
}
