import { artworkGripSamples, visibleArtworkFits } from '../../domain/scene/artworkGripReview';
import { registerArtwork, type ShotArtworkReturnInput } from '../../domain/services/ShotArtworkReturnService';
import type { DesktopAutomationResult } from '../../shared/desktop-automation-api';
import type { PandaStageBridge } from '../../shared/ipc/panda-stage-bridge';
import { editorProjectStore } from '../stores/EditorProjectStore';
import { readSourcePixels } from './regionOcclusionSource';

export type ArtworkGripReview = {
  fits?: ReturnType<typeof visibleArtworkFits>;
  rows: { shotId: string; layerId: string; original: ReturnType<typeof artworkGripSamples>;
    replacement: ReturnType<typeof artworkGripSamples> }[];
};

/** Enrich the ordinary impact report for both the workbench and desktop caller.
 * Only the two selected images are decoded. No raster data leaves this renderer. */
export async function readArtworkGrips(input: ShotArtworkReturnInput, result: DesktopAutomationResult,
  api: Pick<PandaStageBridge['assets'], 'readCanvasImage'>): Promise<DesktopAutomationResult> {
  const before = editorProjectStore.getEditingSnapshot();
  if (!result.ok || !before || !Array.isArray(result.data.rows)) return result;
  const { project } = before;
  const original = project.assets.find(asset => asset.id === input.originalAssetId);
  const replacement = project.assets.find(asset => asset.id === input.replacementAssetId);
  if (original?.kind !== 'image' || replacement?.kind !== 'image') return result;
  const targets = result.data.rows.flatMap(({ shotId, layerId }) => {
    const layer = project.shots.find(shot => shot.id === shotId)?.layers.find(row => row.id === layerId);
    if (layer?.source.kind !== 'asset' || layer.source.assetId !== original.id ||
        !layer.contactPasses?.some(pass => pass.handoffTiming)) return [];
    return [{ shotId, layer, previous: layer.source.artworkRegistration }];
  });
  if (!targets.length) return result;
  const [oldPixels, newPixels] = await Promise.all([original, replacement].map(asset =>
    readSourcePixels(before, asset.id, api).catch(() => undefined)));
  if (editorProjectStore.getEditingSnapshot()?.project !== project) return {
    ok: false, code: 'REVISION_CONFLICT', message: '工程已变化，请重新检查握点。',
  };
  const gripReview: ArtworkGripReview = {
    fits: visibleArtworkFits(oldPixels, newPixels),
    rows: targets.map(({ shotId, layer, previous }) => {
      const source = artworkGripSamples(layer, original, previous, oldPixels);
      let fit = previous;
      try { if (input.calibration) fit = registerArtwork(original, replacement, input.calibration, previous); }
      catch { return { shotId, layerId: layer.id, original: source, replacement: [] }; }
      return { shotId, layerId: layer.id, original: source, replacement: artworkGripSamples(layer, replacement, fit, newPixels) };
    }),
  };
  return { ...result, data: { ...result.data, gripReview } };
}
