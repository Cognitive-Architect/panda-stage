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
import { DEFAULT_PARTICLE_EMITTER } from '../../src/domain/models/particleEmitter';
import { bindEffectCue, setEffectMarker } from '../../src/domain/services/EffectCueService';
import { buildProject, IDS } from './domain/testProject';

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
  const frozen = (project: typeof source) => ({ media: images.map(row => ({ ...row })), candidate: { project, projectId: project.id,
    projectRoot: '/test', dirtyAtCapture: false, cameraMode: 'static', scope, mediaManifest: mediaManifest.map(row => ({ ...row })),
    renderSettings: configureFormalOutput({ ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, fps: 24 }, 'mp4'),
  } } as unknown as FrozenExportInput);
  const layout = async (project = source) => {
    const plan = await planEditorialMp4Segments(frozen(project), 120, 'renderer', 'encoder', undefined, 'fonts');
    expect(plan).toHaveLength(3);
    return plan!.map(row => row.cacheKey);
  };
  const original = await layout();
  // A later hard cut with an independent still must not own the earlier
  // shot's picture, even when the replacement changes the asset catalog.
  const tailId = randomUUID();
  const variantKeys = async (color: number, sourceOutMs: number) => {
    const bytes = Uint8Array.from(encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16).fill(color) }));
    const digest = createHash('sha256').update(bytes).digest('hex');
    const project = ProjectSchema.parse({ ...source,
      assets: source.assets.map(row => row.id === IDS.assetChar2 ? { ...row, sha256: digest } : row),
      shots: [shot, { ...shot, id: tailId, backgroundLayerId: null, layers: [
        { ...shot.layers[0]!, source: { kind: 'asset', assetId: IDS.assetChar2 } },
      ] }],
      editorialSequences: source.editorialSequences!.map(sequence => ({ ...sequence, occurrences:
        sequence.occurrences.map((row, i) => i === 1 ? { ...row, shotId: tailId, sourceOutMs } : row) })),
    });
    const input = frozen(project);
    input.media.find(row => row.assetId === IDS.assetChar2)!.bytes = bytes;
    input.candidate.mediaManifest.find(row => row.assetId === IDS.assetChar2)!.sha256 = digest;
    const plan = await planEditorialMp4Segments(input, 36 + (sourceOutMs - 100) * 24 / 1000, 'renderer', 'encoder', undefined, 'fonts');
    expect(plan).toHaveLength(3);
    return plan!.map(row => row.cacheKey);
  };
  const beforeTail = await variantKeys(32, 3600);
  const newTail = await variantKeys(90, 3600);
  expect(newTail.map((key, i) => key !== beforeTail[i])).toEqual([false, true, true]);
  const shorterTail = await variantKeys(90, 3100);
  expect(shorterTail[0]).toBe(newTail[0]);
  expect(shorterTail.at(-1)).not.toBe(newTail.at(-1));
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

  // Full-document proof keeps complex, resolved authored visuals and the
  // real voice data, while only proven non-voice sync timing is stripped.
  const voiceId = randomUUID(), dialogueId = randomUUID(), mouthId = randomUUID(), captionId = randomUUID();
  const complex = ProjectSchema.parse({ ...source,
    shots: [{ ...source.shots[0]!, layers: base.shots[0]!.layers,
      dialogues: [{ id: dialogueId, speakerType: 'character', characterId: IDS.character, speakerLayerId: IDS.layerChar,
        voiceProfileId: IDS.voiceProfile, text: 'Original line', subtitleStyleId: IDS.subtitle,
        audioClipId: voiceId, startMs: 650, endMs: 950 }],
      audioClips: [...source.shots[0]!.audioClips,
        { id: voiceId, name: 'Voice', role: 'dialogue', assetId: soundId, startMs: 650, endMs: 950, offsetMs: 0, volume: 1 }],
      timelineEvents: [{ id: mouthId, type: 'mouth-cue', layerId: IDS.layerChar, startMs: 700, endMs: 700, state: 'open' }],
      camera: { mode: 'manual', keys: [{ timeMs: 0, centerX: 960, centerY: 540, rotationDeg: 0, zoom: 1, interpolationToNext: 'linear' }] },
    }],
    editorialSequences: source.editorialSequences!.map(seq => ({ ...seq,
      subtitleCues: [{ id: captionId, startMs: 650, endMs: 950, text: 'Original caption' }] })),
  });
  const marked = setEffectMarker(complex, shot.id, { name: 'impact', timeMs: 300 });
  const bound = bindEffectCue(marked.project, shot.id, { name: 'impact', driver: { kind: 'marker', id: marked.marker.id },
    layerIds: [IDS.layerAsset], eventIds: [], audioClipIds: [clipId] });
  const settled = bound.project;
  const exact = settled.shots[0]!;
  const pinned = (alternate: typeof exact) => ProjectSchema.parse({ ...settled,
    shotTakes: [{ shotId: shot.id, activeId, takes: [{ id: activeId, name: 'Original', overrides: [] },
      { id: alternateId, name: 'Alternate', overrides: shotTakeOverrides(exact, alternate) }] }],
    editorialSequences: settled.editorialSequences!.map(seq => ({ ...seq, occurrences: seq.occurrences.map((row, i) =>
      i === 1 ? { ...row, takeId: alternateId } : row) })),
  });
  const frozenComplex = (project: typeof settled) => {
    const input = frozenSound(1000);
    input.candidate.project = project;
    return input;
  };
  const rows = async (project: typeof settled, input = frozenComplex(project), renderer = 'renderer', encoder = 'encoder') => {
    const plan = await planEditorialMp4Segments(input, 120, renderer, encoder, undefined, 'fonts');
    expect(plan).toHaveLength(3);
    return plan!;
  };
  const keys = (plan: Awaited<ReturnType<typeof rows>>) => plan.map(row => row.cacheKey);
  const unchanged = await rows(settled);
  expect(unchanged.every(row => row.editorial?.identityBasis === 'resolved-sequence-picture')).toBe(true);
  const captions = (startMs: number, endMs: number, text: string) => ProjectSchema.parse({
    ...settled, editorialSequences: settled.editorialSequences!.map(sequence => ({
      ...sequence, subtitleCues: text ? [{ id: captionId, startMs, endMs, text }] : [],
    })),
  });
  const captionRevision = keys(await rows(captions(650, 950, 'Revised')));
  const clearedCaptions = keys(await rows(captions(0, 0, '')));
  expect(captionRevision[0]).not.toBe(keys(unchanged)[0]);
  expect(captionRevision.slice(1)).toEqual(keys(unchanged).slice(1));
  expect(clearedCaptions[0]).not.toBe(captionRevision[0]);
  expect(clearedCaptions.slice(1)).toEqual(captionRevision.slice(1));
  // The second appearance spans two encoded chunks. A caption that
  // crosses the cut must affect both sides, but never the later tail.
  const acrossCut = keys(await rows(captions(1450, 2000, 'Across the cut')));
  expect(acrossCut.map((key, i) => key !== clearedCaptions[i])).toEqual([true, true, false]);
  const lastCaption = keys(await rows(captions(3500, 3900, 'Tail only')));
  expect(lastCaption.map((key, i) => key !== clearedCaptions[i])).toEqual([false, false, true]);
  // A hard cut with native characters, captions from ordinary dialogue and a
  // manual camera. Only the second appearance has a four-frame reaction.
  const cut = (project: typeof settled) => ProjectSchema.parse({ ...project, editorialSequences:
    project.editorialSequences!.map(seq => ({ ...seq, subtitleCues: undefined })) });
  const face = pinned({ ...exact, timelineEvents: [...exact.timelineEvents,
    { id: randomUUID(), type: 'expression', layerId: IDS.layerChar, startMs: 1083, endMs: 1083, expressionId: IDS.expressionAngry },
    { id: randomUUID(), type: 'expression', layerId: IDS.layerChar, startMs: 1250, endMs: 1250, expressionId: IDS.expressionNormal },
  ] });
  const unpicked = await rows(cut(settled));
  const reaction = await rows(cut(face));
  expect(reaction[0]!.cacheKey).toBe(unpicked[0]!.cacheKey);
  expect(reaction[1]!.cacheKey).not.toBe(unpicked[1]!.cacheKey);
  expect(reaction.every(row => row.editorial?.identityBasis === 'resolved-occurrence-picture')).toBe(true);
  expect(keys(await rows(cut(face), frozenComplex(cut(face)), 'renderer-v2'))[0]).not.toBe(unpicked[0]!.cacheKey);
  const shifted = { ...exact, audioClips: exact.audioClips.map(row => row.id === clipId
    ? { ...row, startMs: row.startMs + 125, endMs: row.endMs + 125 } : row),
    effectCues: exact.effectCues!.map(cue => ({ ...cue, audioSyncOffsets: [{ clipId, offsetMs: 125 }] })) };
  expect(keys(await rows(pinned(shifted)))).toEqual(keys(unchanged));

  // Different source/Take data for a speaker, mouth controller, authored cue,
  // camera, caption or cut cannot inherit an old qualified encoded picture.
  const variants = [
    pinned({ ...shifted, audioClips: shifted.audioClips.map(row => row.id === voiceId
      ? { ...row, startMs: 675, endMs: 975 } : row) }),
    pinned({ ...shifted, timelineEvents: shifted.timelineEvents.map(row => row.type === 'mouth-cue'
      ? { ...row, state: 'rest' as const } : row) }),
    pinned({ ...shifted, camera: { ...shifted.camera!, keys: shifted.camera!.keys.map(key => ({ ...key, zoom: 1.5 })) } }),
    pinned({ ...shifted, layers: shifted.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, x: layer.x + 10 } : layer) }),
    ProjectSchema.parse({ ...settled, editorialSequences: settled.editorialSequences!.map(seq => ({ ...seq,
      subtitleCues: seq.subtitleCues!.map(caption => ({ ...caption, text: 'Revised caption' })) })) }),
    ProjectSchema.parse({ ...settled, editorialSequences: settled.editorialSequences!.map(seq => ({ ...seq,
      occurrences: seq.occurrences.map((row, i) => i === 1 ? { ...row, sourceInMs: 125, sourceOutMs: 3625 } : row) })) }),
  ];
  for (const variant of variants) expect(keys(await rows(variant))).not.toEqual(keys(unchanged));

  const stale = pinned({ ...shifted, timelineMarkers: shifted.timelineMarkers!.map(marker => ({ ...marker, timeMs: 325 })) });
  expect((await rows(stale)).every(row => row.editorial?.identityBasis === 'conservative-document')).toBe(true);
  const driven = bindEffectCue(complex, shot.id, { name: 'Audio driver', driver: { kind: 'audio', id: clipId, edge: 'start' },
    layerIds: [IDS.layerAsset], eventIds: [], audioClipIds: [] }).project;
  const drivenRows = await rows(driven);
  expect(drivenRows.every(row => row.editorial?.identityBasis === 'conservative-document')).toBe(true);
  const shiftedDriver = ProjectSchema.parse({ ...driven, shots: driven.shots.map(row => ({ ...row,
    audioClips: row.audioClips.map(clip => clip.id === clipId ? { ...clip, startMs: 325, endMs: 625 } : clip),
    effectCues: row.effectCues?.map(cue => ({ ...cue, lastDriverMs: 325 })),
    layers: row.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, x: layer.x + 10 } : layer),
  })) });
  expect(keys(await rows(shiftedDriver))).not.toEqual(keys(drivenRows));

  // An ordinary bitmap's emitter can read an audio clip directly, without
  // any EffectCue. Changing only its recording time is a visual edit.
  const particle = ProjectSchema.parse({ ...complex, shots: complex.shots.map(row => ({ ...row,
    layers: row.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer,
      particleEmitter: { ...DEFAULT_PARTICLE_EMITTER, driver: { kind: 'audio', id: clipId, edge: 'start' } } } : layer),
  })) });
  const particleRows = await rows(particle);
  const particleShift = ProjectSchema.parse({ ...particle, shots: particle.shots.map(row => ({ ...row,
    audioClips: row.audioClips.map(clip => clip.id === clipId ? { ...clip, startMs: 325, endMs: 625 } : clip),
  })) });
  expect(keys(await rows(particleShift))).not.toEqual(keys(particleRows));
  expect(particleRows.every(row => row.editorial?.identityBasis === 'conservative-document' &&
    row.editorial.conservativeReasons.includes('audio-driven-particle'))).toBe(true);
  // The Stage also resolves the original source layer. A private Take that
  // replaces the emitter declaration must not escape the source-clock guard,
  // even when all resolved appearances satisfy the formerly plain local proof.
  const rawParticle = ProjectSchema.parse({ ...source, shots: source.shots.map(row => ({ ...row,
    layers: row.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, particleEmitter: {
      ...DEFAULT_PARTICLE_EMITTER, driver: { kind: 'audio', id: clipId, edge: 'start' },
    } } : layer),
  })) });
  const rawShot = rawParticle.shots[0]!;
  const withoutEmitter = { ...rawShot, layers: rawShot.layers.map(layer => ({ ...layer, particleEmitter: undefined })) };
  const allPinned = ProjectSchema.parse({ ...rawParticle,
    shotTakes: [{ shotId: rawShot.id, activeId, takes: [{ id: activeId, name: 'Original', overrides: [] },
      { id: alternateId, name: 'Override', overrides: shotTakeOverrides(rawShot, withoutEmitter) }] }],
    editorialSequences: rawParticle.editorialSequences!.map(seq => ({ ...seq,
      occurrences: seq.occurrences.map(row => ({ ...row, takeId: alternateId })) })),
  });
  const pinnedParticleRows = await rows(allPinned);
  const pinnedParticleShift = ProjectSchema.parse({ ...allPinned, shots: allPinned.shots.map(row => ({ ...row,
    audioClips: row.audioClips.map(clip => clip.id === clipId ? { ...clip, startMs: 325, endMs: 625 } : clip),
  })) });
  expect(keys(await rows(pinnedParticleShift))).not.toEqual(keys(pinnedParticleRows));
  expect(pinnedParticleRows.every(row => row.editorial?.identityBasis === 'conservative-document' &&
    row.editorial.conservativeReasons.includes('audio-driven-particle'))).toBe(true);

  // An omitted-scope freeze can contain only the raw source bitmap, while
  // a pinned private Take has an additional actual character resource.
  // The legacy route must not qualify independent encoded segments.
  const privateCharacter = ProjectSchema.parse({ ...source,
    shotTakes: [{ shotId: shot.id, activeId, takes: [
      { id: activeId, name: 'Base', overrides: [] },
      { id: alternateId, name: 'Private character', overrides: shotTakeOverrides(source.shots[0]!,
        { ...source.shots[0]!, layers: base.shots[0]!.layers }) },
    ] }],
    editorialSequences: source.editorialSequences!.map(seq => ({ ...seq,
      occurrences: seq.occurrences.map((row, i) => i === 1 ? { ...row, takeId: alternateId } : row) })),
  });
  const sourceOnly = frozen(privateCharacter);
  delete sourceOnly.candidate.scope;
  sourceOnly.media = sourceOnly.media.filter(row => row.assetId === IDS.assetBg);
  sourceOnly.candidate.mediaManifest = sourceOnly.candidate.mediaManifest.filter(row => row.assetId === IDS.assetBg);
  expect(await planEditorialMp4Segments(sourceOnly, 120, 'renderer', 'encoder', undefined, 'fonts')).toBeUndefined();
  const omittedComplete = frozen(privateCharacter);
  delete omittedComplete.candidate.scope;
  expect(await planEditorialMp4Segments(omittedComplete, 120, 'renderer', 'encoder', undefined, 'fonts')).toHaveLength(3);

  const changedImage = frozenComplex(settled);
  const changedImageAsset = changedImage.media[0]!;
  if (changedImageAsset.kind !== 'image') throw Error('expected image fixture');
  changedImageAsset.bytes = Uint8Array.from(encodeRgbaPng({ width: 2, height: 2, data: new Uint8Array(16).fill(2) }));
  changedImage.candidate.mediaManifest.find(row => row.assetId === changedImageAsset.assetId)!.sha256 =
    createHash('sha256').update(changedImageAsset.bytes).digest('hex');
  expect(keys(await rows(settled, changedImage))).not.toEqual(keys(unchanged));
  const resizedComplex = frozenComplex(settled);
  resizedComplex.candidate.renderSettings = ExportRenderSettingsSchema.parse({ ...resizedComplex.candidate.renderSettings,
    width: resizedComplex.candidate.renderSettings.width + 2 });
  expect(keys(await rows(settled, resizedComplex))).not.toEqual(keys(unchanged));
  expect(keys(await rows(settled, frozenComplex(settled), 'renderer-changed'))).not.toEqual(keys(unchanged));
  expect(keys(await rows(settled, frozenComplex(settled), 'renderer', 'encoder-changed'))).not.toEqual(keys(unchanged));
});
