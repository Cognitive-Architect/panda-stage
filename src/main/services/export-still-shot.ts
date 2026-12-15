import type { Project } from '../../domain/models';
import type { FrozenExportInput, FrozenExportMedia } from './ExportPreparationService';

function isFrozenStill(media: FrozenExportMedia | undefined): boolean {
  if (media?.kind !== 'image') return false;
  const { bytes } = media;
  if (media.mimeType === 'image/jpeg') return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (media.mimeType !== 'image/png' || bytes.length < 33 ||
      ![137, 80, 78, 71, 13, 10, 26, 10].every((value, index) => bytes[index] === value)) return false;
  // APNG's acTL precedes IDAT. Inspect bounded chunk headers, never the pixels.
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  for (let i = 0; i < 64 && offset <= bytes.length - 12; i++) {
    const length = view.getUint32(offset);
    const type = view.getUint32(offset + 4);
    if (length > bytes.length - offset - 12) return false;
    if (type === 0x6163544c) return false; // acTL
    if (type === 0x49444154) return true; // IDAT
    offset += 12 + length;
  }
  return false;
}

/** Only prove equivalence for plain, frozen bitmap Shots, never complex or unknown data. */
export function findFrozenStillShots(
  project: Pick<Project, 'shots'>,
  media: readonly FrozenExportMedia[],
): ReadonlySet<string> {
  const byId = new Map(media.map(item => [item.assetId, item] as const));
  const stillById = new Map<string, boolean>();
  const still = new Set<string>();
  for (const shot of project.shots) {
    if (!shot.layers?.length || shot.camera || shot.sharedSceneLink ||
        shot.retainedBeyondDuration || shot.dialogues?.length !== 0 ||
        shot.timelineEvents?.length !== 0) continue;
    if (shot.layers.every(layer => {
      if (layer.source.kind !== 'asset' || layer.startTimeMs || layer.shotMotion || layer.pinWarp ||
          layer.parentLayerId || layer.parentSpaceOffset || layer.parentKeys?.length || layer.depthKeys?.length ||
          layer.visualEffects) return false;
      const { assetId } = layer.source;
      let safe = stillById.get(assetId);
      if (safe === undefined) {
        safe = isFrozenStill(byId.get(assetId));
        stillById.set(assetId, safe);
      }
      return safe;
    })) still.add(shot.id);
  }
  return still;
}

/** Project-local visual equivalence, using only authoritative frozen manifest hashes. */
export function frozenStillKeys(input: FrozenExportInput, eligible: ReadonlySet<string>): ReadonlyMap<string, string> {
  const { candidate } = input;
  const { project } = candidate;
  const keys = new Map<string, string>();
  if (eligible.size === 0 || !candidate.mediaManifest || !candidate.projectRoot ||
      project.id !== candidate.projectId || !Number.isSafeInteger(candidate.openInstanceId)) return keys;
  const manifest = new Map(candidate.mediaManifest.filter(item => item.kind === 'image').map(item => [item.assetId, item]));
  const assets = new Map(project.assets.map(item => [item.id, item]));
  for (const shot of project.shots) {
    if (!eligible.has(shot.id)) continue;
    const sources = shot.layers.map(({ source }) => {
      if (source.kind !== 'asset') return null;
      const item = manifest.get(source.assetId);
      const asset = assets.get(source.assetId);
      return item && asset?.kind === 'image' ? [item.sha256, item.mimeType, asset] : null;
    });
    if (sources.some(source => source === null)) continue;
    // Audio clips and output destinations do not affect proven static pixels.
    // Each new job still muxes, verifies and safely publishes its own output.
    keys.set(shot.id, JSON.stringify([
      candidate.projectRoot, candidate.projectId, candidate.openInstanceId,
      project.width, project.height, candidate.renderSettings, candidate.cameraMode,
      shot.id, shot.backgroundLayerId, shot.layers, sources,
    ]));
  }
  return keys;
}
