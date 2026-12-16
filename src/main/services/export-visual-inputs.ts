import { createHash, randomUUID } from 'node:crypto';
import type { Project } from '../../domain/models';
import type { FrozenExportInput } from './ExportPreparationService';
import { isFrozenStill } from './export-still-shot';

// Subtitle rasterization depends on locally installed fonts. Keep these
// entries within this app run. A Windows font change also advances the
// renderer's visual generation (including during a capture).
const fontSession = randomUUID();
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Shared visual dependencies for a frozen video. Preparation already
 * verified each media digest. A mixed soundtrack never bypasses that step. */
export function frozenVisualInputs(input: FrozenExportInput, shots: Project['shots']) {
  const { candidate, media } = input;
  const { project } = candidate;
  if (candidate.dirtyAtCapture !== false || !candidate.projectRoot || candidate.projectId !== project.id ||
      !Array.isArray(candidate.mediaManifest) || !shots.length) return { reason: 'snapshot-ineligible' } as const;
  if (shots.some(shot => shot.sharedSceneLink)) return { reason: 'shared-scene' } as const;
  if (shots.some(shot => shot.layers.some(layer =>
    layer.source.kind !== 'asset' && layer.source.kind !== 'character' && layer.source.kind !== 'control'
  ))) return { reason: 'unsupported-layer' } as const;

  const manifest = new Map(candidate.mediaManifest.map(item => [item.assetId, item]));
  const images = new Map<string, [string, string]>();
  for (const frozen of media) {
    if (frozen.kind === 'audio') continue;
    const item = manifest.get(frozen.assetId);
    if (item?.kind !== 'image' || item.mimeType !== frozen.mimeType ||
        !/^[0-9a-f]{64}$/u.test(item.sha256) || !isFrozenStill(frozen)) return { reason: 'unverified-still' } as const;
    images.set(item.assetId, [item.mimeType, item.sha256]);
  }
  if (shots.some(shot => shot.layers.some(layer => layer.source.kind === 'asset' && !images.has(layer.source.assetId)))) {
    return { reason: 'unverified-still' } as const;
  }

  const { shots: allShots, assets, ...catalog } = project;
  Reflect.deleteProperty(catalog, 'updatedAt');
  // Voice timing, silence analysis and the voice asset can affect lips,
  // head motion and subtitles. BGM and independent SFX only affect the mix.
  const voices = new Set<string>();
  const visualShots = allShots.map(shot => {
    const referenced = new Set(shot.dialogues.map(line => line.audioClipId));
    const audioClips = shot.audioClips.filter(clip => clip.role === 'dialogue' || referenced.has(clip.id));
    for (const clip of audioClips) voices.add(clip.assetId);
    return { ...shot, audioClips };
  });
  const hasDialogue = shots.some(shot => shot.dialogues.length > 0);
  const common = digest([
    'visual-inputs-v2', candidate.projectRoot, catalog, candidate.cameraMode, candidate.dialogueSilence,
    hasDialogue ? fontSession : null,
    assets.filter(asset => asset.kind !== 'audio' || voices.has(asset.id)),
    [...images].sort(([a], [b]) => a.localeCompare(b)),
    [...voices].sort().map(id => [id, manifest.get(id)?.sha256]),
  ]);
  return { common, visualShots, complex: hasDialogue || shots.some(shot =>
    shot.layers.some(layer => layer.source.kind !== 'asset')) };
}
