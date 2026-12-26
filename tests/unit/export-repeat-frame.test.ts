import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { DialogueService, ProjectSchema, type Project } from '../../src/domain';
import type { FrozenExportInput } from '../../src/main/services/ExportPreparationService';
import { ExportVisualCache, prepareFrozenVisualReuse } from '../../src/main/services/export-still-shot';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { configureFormalOutput, DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../src/shared/export-output-profile';
import { buildProject, IDS } from './domain/testProject';

function frozen(project: Project) {
  const png = encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16) });
  const media = project.assets.filter(asset => asset.kind === 'image').map(asset =>
    ({ assetId: asset.id, kind: 'image', mimeType: 'image/png', bytes: png }));
  return { media, candidate: { project, cameraMode: 'static',
    renderSettings: configureFormalOutput(DEFAULT_EXPORT_OUTPUT_CONFIGURATION, 'mp4'),
  } } as unknown as FrozenExportInput;
}

const reuse = (input: FrozenExportInput, cache = new ExportVisualCache(), path = () => 'gpu') =>
  prepareFrozenVisualReuse(input, input.candidate.project.shots, 'rgba', true, cache, undefined, path);

it('finds held and recurring character drawings without publishing job-local rasters', async () => {
  const project = buildProject();
  const target = project.shots[0]!.layers.find(layer => layer.id === IDS.layerChar)!;
  target.shotMotion = { tracks: [{
    target: { kind: 'layer', layerId: target.id }, property: 'transform.offsetX',
    keys: [0, 90, 0].map((value, index) => ({ timeMs: index * 500, value, interpolationToNext: 'step' })),
  }] };
  const input = frozen(ProjectSchema.parse(project));
  const cache = new ExportVisualCache();
  let route = 'original';
  const job = reuse(input, cache, () => route);
  const a = job.keyFor(IDS.shot, 0)!;
  expect(a).toBeDefined();
  expect(job.keyFor(IDS.shot, 499)).toEqual(a);
  const bytes = new Uint8Array(16).fill(12);
  job.retain(a, bytes);
  const b = job.keyFor(IDS.shot, 500)!;
  expect(b).toBeDefined();
  expect(b).not.toBe(a);
  job.retain(b, new Uint8Array(16).fill(13));
  expect(job.read(job.keyFor(IDS.shot, 1000)!)).toBe(bytes);
  await job.publish();
  expect(cache.get(a)).toBeUndefined();
  expect(reuse(input, cache).read(a)).toBeUndefined();
  route = 'new-fonts';
  expect(job.keyFor(IDS.shot, 1000)).toBeUndefined();
});

it('does not reuse the first bitmap of an enabled image spring', () => {
  const p = buildProject();
  const shot = p.shots[0]!;
  const prop = shot.layers.find(layer => layer.id === IDS.layerAsset)!;
  const make = (enabled: boolean) => ProjectSchema.parse({ ...p, shots: [{ ...shot, backgroundLayerId: null, layers: [{
    ...prop, proceduralMotion: [{ id: randomUUID(), kind: 'spring', enabled, strength: 1,
      startMs: 0, endMs: 1000, displacement: { x: 0, y: -80 }, cycles: 1.5, decay: 2 }],
  }] }] });
  const moving = reuse(frozen(make(true)));
  expect(moving.keyFor(IDS.shot, 0)).toBeUndefined();
  expect(moving.keyFor(IDS.shot, 500)).toBeUndefined();
  const still = reuse(frozen(make(false)));
  expect(still.keyFor(IDS.shot, 0)).toBeDefined();
  expect(still.keyFor(IDS.shot, 500)).toBe(still.keyFor(IDS.shot, 0));
});

it('observes subtitle-only changes and manual mouth cues even when the body holds', () => {
  const base = buildProject();
  base.characters[0]!.mouthOpenAssetId = IDS.assetChar2;
  const project = new DialogueService().createMany(base, { shotId: IDS.shot, pointTimeMs: 0,
    lines: [{ characterId: IDS.character, text: '快递到了！' }] });
  const shot = project.shots[0]!;
  Object.assign(shot.dialogues[0]!, { endMs: 1000, autoSpeechDisabled: true, subtitleWindow: { startMs: 100, endMs: 500 } });
  shot.timelineEvents.push({ id: randomUUID(), type: 'mouth-cue', layerId: IDS.layerChar,
    startMs: 300, endMs: 300, state: 'open' });
  const job = reuse(frozen(ProjectSchema.parse(project)));
  const keys = [99, 100, 299, 300, 499, 500].map(time => job.keyFor(IDS.shot, time));
  expect(keys.every(Boolean)).toBe(true);
  expect(keys[0]).not.toBe(keys[1]);
  expect(keys[1]).toBe(keys[2]);
  expect(keys[2]).not.toBe(keys[3]);
  expect(keys[3]).toBe(keys[4]);
  expect(keys[4]).not.toBe(keys[5]);
});

it('keeps camera movement and rejects unproven single-frame images', () => {
  const project = buildProject();
  project.shots[0]!.camera = { mode: 'manual', keys: [0, 1000].map(timeMs => ({
    timeMs, centerX: 960 + timeMs / 10, centerY: 540, zoom: 2, rotationDeg: 0, interpolationToNext: 'linear',
  })) };
  const input = frozen(ProjectSchema.parse(project));
  const job = reuse(input);
  const a = job.keyFor(IDS.shot, 200);
  expect(a).toBeDefined();
  expect(job.keyFor(IDS.shot, 300)).not.toBe(a);
  input.media[0]!.bytes!.fill(0);
  expect(reuse(input).keyFor(IDS.shot, 200)).toBeUndefined();
});

it('drops one-use pixels without extending the lifetime of older drawings', () => {
  const input = frozen(buildProject());
  const job = prepareFrozenVisualReuse(input, input.candidate.project.shots, 'rgba', true,
    new ExportVisualCache(), undefined, undefined, { memoryBytes: 32, writable: true });
  job.planPose(IDS.shot, 0, 'opening');
  job.planPose(IDS.shot, 40, 'unique-1');
  job.planPose(IDS.shot, 80, 'unique-2');
  job.planPose(IDS.shot, 120, 'opening');
  job.applyPlan();
  const opening = job.keyFor(IDS.shot, 0)!;
  const bytes = new Uint8Array(16);
  job.retain(opening, bytes);
  expect(job.keyFor(IDS.shot, 120)).toEqual(opening);
  const first = job.keyFor(IDS.shot, 40)!;
  job.retain(first, new Uint8Array(16));
  expect(job.read(first)).toBeUndefined();
  job.retain(job.keyFor(IDS.shot, 80)!, new Uint8Array(16));
  expect(job.read(opening)).toBeUndefined();
});
