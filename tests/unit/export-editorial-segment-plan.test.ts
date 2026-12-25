import { createHash, randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { ExportService, type FrameRenderer } from '../../src/main/services/ExportService';
import { FileSystemService } from '../../src/main/services/FileSystemService';
import { ProjectSchema } from '../../src/domain';
import { planEditorialSegmentQualification } from '../../src/main/services/export-editorial-segment-plan';
import { planEditorialMp4Segments } from '../../src/main/services/export-independent-mp4';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { shotTakeOverrides } from '../../src/domain/services/RehearsalChanges';
import type { FrozenExportInput } from '../../src/main/services/ExportPreparationService';
import { configureFormalOutput, DEFAULT_EXPORT_OUTPUT_CONFIGURATION, ExportRenderSettingsSchema } from '../../src/shared/export-output-profile';
import { ExportReuseEstimateSchema } from '../../src/shared/export-production-check';
import { iterateScopedExportFrames } from '../../src/shared/export-types';
import { mapProjectTime } from '../../src/domain/selectors/projectTime';
import { buildProject } from './domain/testProject';

it('qualifies exact global output samples across repeated source, reverse trim and transition, without authorizing reuse', async () => {
  const base = buildProject(), sequenceId = randomUUID();
  const shot = { ...base.shots[0]!, durationMs: 4000, dialogues: [], audioClips: [], timelineEvents: [],
    layers: base.shots[0]!.layers.filter(layer => layer.source.kind === 'asset') };
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  const project = ProjectSchema.parse({ ...base, shots: [shot], activeEditorialSequenceId: sequenceId,
    editorialSequences: [{ id: sequenceId, name: 'Test sequence', occurrences: [
      { id: ids[0], shotId: shot.id, sourceInMs: 17, sourceOutMs: 1111 },
      { id: ids[1], shotId: shot.id, sourceInMs: 31, sourceOutMs: 1511, reverse: true, rate: 1.25,
        transitionIn: { kind: 'dissolve', durationMs: 301 } },
      { id: ids[2], shotId: shot.id, sourceInMs: 17, sourceOutMs: 1111 },
    ] }] });
  const scope = { kind: 'sequence', sequenceId } as const;
  const candidate = { project, projectId: project.id, projectRoot: '/test', dirtyAtCapture: false,
    cameraMode: 'static', scope, renderSettings: configureFormalOutput({ ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, fps: 24 }, 'mp4'),
    mediaManifest: project.assets.filter(asset => asset.kind === 'image').map(asset =>
      ({ kind: 'image', assetId: asset.id, mimeType: asset.mimeType, sha256: 'a'.repeat(64) })),
  } as unknown as FrozenExportInput['candidate'];
  const plan = async (input = candidate) => {
    const result = await planEditorialSegmentQualification(input, 'renderer', 'encoder', 'fonts');
    if (result?.status !== 'planned') throw new Error(JSON.stringify(result));
    expect(ExportReuseEstimateSchema.safeParse({ status: 'unavailable', reason: 'no-segment-plan', editorialPlan: result }).success).toBe(true);
    return result;
  };
  const result = await plan();
  const frames = [...iterateScopedExportFrames(project, scope, 24)];
  expect(result.totalFrames).toBe(frames.length);
  expect(result.rows.flatMap(row => frames.slice(row.fromFrame, row.endFrameExclusive))).toEqual(frames);
  expect(result.rows.map(row => row.occurrenceId)).toEqual([ids[0], ids[1], ids[1], ids[2]]);
  for (const row of result.rows) {
    expect(row.firstSourceMs).toBe(frames[row.fromFrame]!.shotLocalTimeMs);
    expect(row.lastSourceMs).toBe(frames[row.endFrameExclusive - 1]!.shotLocalTimeMs);
    expect(row.reason).toBe('editorial-route-unverified');
  }
  const blend = result.rows[1]!;
  expect(blend.outgoingOccurrenceId).toBe(ids[0]);
  expect(blend.reverse).toBe(true);
  expect(blend.firstSourceMs).toBeGreaterThan(blend.lastSourceMs);
  expect(mapProjectTime(project, frames[blend.fromFrame]!.sourceTimeMs!).transition?.outgoingOccurrenceId).toBe(ids[0]);
  expect(result.rows[0]!.dependencyKey).not.toBe(result.rows[3]!.dependencyKey);
  const resized = await plan({ ...candidate, renderSettings: ExportRenderSettingsSchema.parse({ ...candidate.renderSettings, width: candidate.renderSettings.width + 2 }) });
  expect(resized.rows[0]!.dependencyKey).not.toBe(result.rows[0]!.dependencyKey);
  const changed = structuredClone(candidate);
  changed.mediaManifest[0]!.sha256 = 'b'.repeat(64);
  expect((await plan(changed)).rows[1]!.dependencyKey).not.toBe(blend.dependencyKey);
  const neverRender = async () => { throw new Error('preflight must not render'); };
  const service = new ExportService({ loadProbe: neverRender, loadFormal: neverRender, renderFrame: neverRender, cancelJob: () => false } satisfies FrameRenderer,
    new FileSystemService('/test/never-written'));
  const receipt = await service.estimateReuse(candidate);
  expect(receipt).toMatchObject({ status: 'unavailable', editorialPlan: { status: 'planned', totalFrames: frames.length,
    rows: result.rows.map(row => ({ fromFrame: row.fromFrame, endFrameExclusive: row.endFrameExclusive,
      eligibility: 'not-eligible', reason: 'missing-route-identity' })) } });
  const unverified = await plan({ ...candidate, dirtyAtCapture: true });
  expect(unverified.rows.every(row => row.eligibility === 'not-eligible' && !row.dependencyKey)).toBe(true);
});


it('retains qualified picture dependencies across an audio-only take but not changed pictures or frozen bytes', async () => {
  const base = buildProject(), sequenceId = randomUUID(), clipId = randomUUID(), soundId = randomUUID();
  const activeId = randomUUID(), alternateId = randomUUID();
  const shot = { ...base.shots[0]!, durationMs: 4000, dialogues: [], timelineEvents: [],
    layers: base.shots[0]!.layers.filter(layer => layer.source.kind === 'asset'),
    audioClips: [{ id: clipId, name: 'Sound', role: 'sfx' as const, assetId: soundId, startMs: 200, endMs: 500, offsetMs: 0, volume: 1 }] };
  const sound = { ...shot, audioClips: [{ ...shot.audioClips[0]!, startMs: 325, endMs: 625 }] };
  const source = ProjectSchema.parse({ ...base, shots: [shot], assets: [...base.assets, {
    id: soundId, name: 'Sound', kind: 'audio', mimeType: 'audio/wav', relativePath: 'assets/sound.wav',
    durationMs: 300, metadata: { status: 'ready', warnings: [] },
  }], activeEditorialSequenceId: sequenceId, editorialSequences: [{ id: sequenceId, name: 'Cut', occurrences: [
    { id: randomUUID(), shotId: shot.id, sourceInMs: 0, sourceOutMs: 1500 },
    { id: randomUUID(), shotId: shot.id, sourceInMs: 100, sourceOutMs: 3600 },
  ] }] });
  const picture = { ...sound, layers: sound.layers.map((layer, i) => i === 1 ? { ...layer, x: layer.x + 12 } : layer) };
  const selected = (alternate: typeof sound) => ProjectSchema.parse({ ...source,
    shotTakes: [{ shotId: shot.id, activeId, takes: [{ id: activeId, name: 'Base', overrides: [] },
      { id: alternateId, name: 'Alternate', overrides: shotTakeOverrides(shot, alternate) }] }],
    editorialSequences: source.editorialSequences!.map(sequence => ({ ...sequence, occurrences: sequence.occurrences.map((occurrence, i) =>
      i === 1 ? { ...occurrence, takeId: alternateId } : occurrence) })) });
  const png = Uint8Array.from(encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16) }));
  const images = source.assets.filter(asset => asset.kind === 'image').map(asset => ({ assetId: asset.id,
    kind: 'image' as const, mimeType: 'image/png', bytes: png }));
  const mediaManifest = images.map(image => ({ assetId: image.assetId, kind: image.kind, mimeType: image.mimeType,
    sha256: createHash('sha256').update(image.bytes).digest('hex') }));
  const scope = { kind: 'sequence', sequenceId } as const;
  const frozen = (project: typeof source) => ({ media: images, candidate: { project, projectId: project.id,
    projectRoot: '/test', dirtyAtCapture: false, cameraMode: 'static', scope, mediaManifest,
    renderSettings: configureFormalOutput({ ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, fps: 24 }, 'mp4'),
  } } as unknown as FrozenExportInput);
  const layout = async (project = source) => {
    const plan = await planEditorialMp4Segments(frozen(project), 120, 'renderer', 'encoder', undefined, 'fonts');
    expect(plan).toHaveLength(3);
    return plan!.map(row => row.cacheKey);
  };
  const original = await layout();
  expect(await layout(selected(sound))).toEqual(original);
  const revised = await layout(selected(picture));
  expect(revised[0]).toBe(original[0]);
  expect(revised.slice(1).every((key, i) => key !== original[i + 1])).toBe(true);
  const proof = async (input = frozen(source), renderer = 'renderer', encoder = 'encoder') => {
    const plan = await planEditorialMp4Segments(input, 120, renderer, encoder, undefined, 'fonts');
    expect(plan).toHaveLength(3);
    return plan![0]!.editorialDependencies!;
  };
  const initialProof = await proof();
  expect(initialProof.visualSources).toMatch(/^[a-f0-9]{24}$/u);
  const same = await proof(frozen(selected(sound)));
  expect(same.visualSources).toBe(initialProof.visualSources);
  expect((await proof(frozen(source), 'renderer-changed')).renderer).not.toBe(initialProof.renderer);
  expect((await proof(frozen(source), 'renderer', 'encoder-changed')).encoder).not.toBe(initialProof.encoder);
  const changedBytes = frozen(selected(sound));
  expect(changedBytes.media[0]?.kind).toBe('image');
  const replaced = { ...changedBytes, media: changedBytes.media.map((image, i) => i === 0 && image.kind === 'image' ? { ...image,
    bytes: Uint8Array.from(encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16).fill(1) })) } : image) };
  expect(await planEditorialMp4Segments(replaced, 120, 'renderer', 'encoder', undefined, 'fonts')).toBeUndefined();
  // Same media count but a verified replacement image must have a different
  // source proof. A stale manifest was rejected above, not cosmetically relabelled.
  const image = replaced.media[0]!;
  if (image.kind !== 'image') throw Error('expected image fixture');
  const verified = { ...replaced, candidate: { ...replaced.candidate,
    mediaManifest: replaced.candidate.mediaManifest.map(row => row.assetId === image.assetId
      ? { ...row, sha256: createHash('sha256').update(image.bytes).digest('hex') } : row) } };
  const replacedProof = await proof(verified);
  expect(replacedProof.visualSources).not.toBe(initialProof.visualSources);
  expect(replacedProof.renderer).toBe(initialProof.renderer);
  expect(replacedProof.encoder).toBe(initialProof.encoder);
  // The planner receives an already frozen input. Identical audio counts
  // with different frozen source digests distinguish real source changes.
  const frozenSound = (sample: number) => {
    const input = frozen(source);
    const wave = Buffer.alloc(44 + 14400 * 2);
    wave.write('RIFF'); wave.writeUInt32LE(wave.length - 8, 4); wave.write('WAVEfmt ', 8);
    wave.writeUInt32LE(16, 16); wave.writeUInt16LE(1, 20); wave.writeUInt16LE(1, 22);
    wave.writeUInt32LE(48000, 24); wave.writeUInt32LE(96000, 28); wave.writeUInt16LE(2, 32); wave.writeUInt16LE(16, 34);
    wave.write('data', 36); wave.writeUInt32LE(wave.length - 44, 40); wave.writeInt16LE(sample, 44);
    input.media.push({ assetId: soundId, kind: 'audio', mimeType: 'audio/wav', bytes: Uint8Array.from(wave) });
    input.candidate.mediaManifest.push({ assetId: soundId, kind: 'audio', mimeType: 'audio/wav',
      sha256: createHash('sha256').update(wave).digest('hex') } as FrozenExportInput['candidate']['mediaManifest'][number]);
    return input;
  };
  const audioA = await proof(frozenSound(1000)), audioB = await proof(frozenSound(2000));
  expect(audioA.soundSources).not.toBe(audioB.soundSources);
  expect(audioA.visualSources).toBe(audioB.visualSources);
  // Planner-only calls don't have the actual prepared mixer plan.
  expect(audioA.soundMix).toBeUndefined();
});
