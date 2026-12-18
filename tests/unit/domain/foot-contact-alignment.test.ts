import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { referenceContactPlayback } from '../../../src/domain/services/ReferenceContactPlayback';
import { alignFootContacts, footContactObservation } from '../../../src/domain/services/FootContactAlignment';
import { ProjectSchema, type LayeredCharacterAction } from '../../../src/domain';
import { adaptivePartsFixture, adaptivePartsSourceRootTransform } from '../../helpers/adaptivePartsFixtures';
import { buildProject, IDS } from './testProject';

const part = adaptivePartsFixture(IDS.assetChar)[0]!;
const actionId = randomUUID(), slow = randomUUID(), fast = randomUUID();
const action: LayeredCharacterAction = {
  id: actionId, name: 'Borrowed gait', kind: 'layered', tracks: [{
    partId: part.partId, property: 'transform.rotationDeg',
    keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' }, { timeMs: 167, value: 12, interpolationToNext: 'linear' }, { timeMs: 500, value: 0, interpolationToNext: 'linear' }],
  }],
};
const contact = (timeMs: number, occurrence: number, side: 'left' | 'right' = 'left') => ({
  id: randomUUID(), name: 'Heel contact', timeMs,
  footContact: { layerId: IDS.layerChar, side, occurrence, phase: 'landing' as const, origin: 'observed' as const,
    source: { version: 'reference-30fps', frame: occurrence * 5, fps: 30 } },
});
const event = (id: string, startMs: number, playbackRate: number) => ({
  id, name: 'Placed walk', type: 'character-action', layerId: IDS.layerChar, startMs, endMs: startMs + 500, actionId,
  sourceStartMs: 83, sourceEndMs: 500, playbackRate,
});

test('maps each placed gait to its own occurrence and original key clock with media links', () => {
  const base = buildProject(), markers = [contact(83, 1), contact(542, 2)];
  const clipId = randomUUID(), audioAssetId = randomUUID(), cueId = randomUUID();
  const project = ProjectSchema.parse({
    ...base, assets: [...base.assets, { id: audioAssetId, kind: 'audio', name: 'Footstep', relativePath: 'foot.wav',
      mimeType: 'audio/wav', durationMs: 1000 }],
    characters: [{ id: IDS.character, name: 'Rig', mode: 'adaptive-parts', parts: [part],
      defaultVoiceProfileId: IDS.voiceProfile, defaultScale: 1, defaultFlipX: false,
      sourceRootTransform: adaptivePartsSourceRootTransform(), actions: [action] }],
    shots: [{ ...base.shots[0], layers: base.shots[0]!.layers.map(layer => layer.id === IDS.layerChar ?
      { ...layer, source: { kind: 'character', characterId: IDS.character } } : layer),
      timelineEvents: [event(slow, 0, 1), event(fast, 500, 2)], timelineMarkers: markers,
      camera: { mode: 'manual', keys: [{ timeMs: 542, centerX: 960, centerY: 540, zoom: 1,
        rotationDeg: 0, interpolationToNext: 'linear' }] },
      audioClips: [{ id: clipId, name: 'Footstep', assetId: audioAssetId, role: 'sfx', startMs: 550, endMs: 590, offsetMs: 0, volume: 1 }],
      effectCues: [{ id: cueId, name: 'Foley', driver: { kind: 'marker', id: markers[1]!.id }, lastDriverMs: 542,
        layerIds: [], eventIds: [], audioClipIds: [clipId] }],
    }],
  });
  const [a, b] = footContactObservation(project, project.shots[0]!, IDS.layerChar, 0, 1000);
  expect(a).toMatchObject({ occurrence: 1, source: { frame: 5, fps: 30 }, placements: [{
    eventId: slow, actionId, sourceFrameTimeMs: 167, keyedPartIds: [part.partId],
  }], audio: [] });
  expect(b).toMatchObject({ occurrence: 2, source: { frame: 10, fps: 30 }, placements: [{
    eventId: fast, actionId, sourceFrameTimeMs: 167, keyedPartIds: [part.partId],
  }], audio: [{ id: clipId, timeMs: 550 }], camera: [] });

  const videoId = randomUUID(), sha256 = 'a'.repeat(64);
  const imported = ProjectSchema.parse({
    ...project, assets: [...project.assets, { id: videoId, name: 'Approved reference', kind: 'video',
      relativePath: 'assets/ref.gif', mimeType: 'image/gif', width: 16, height: 16, sha256,
      videoTiming: { codec: 'gif', timeBase: { numerator: 1, denominator: 1000 }, startTick: 10,
        endTick: 1020, presentationTicks: [10, 120, 250, 450, 600], hasAudio: false } }],
    characters: [{ ...project.characters[0], actions: [{ ...action, captureSource: {
      projectId: IDS.project, shotId: IDS.shot, layerId: IDS.layerChar, mode: 'bake', startFrame: 0, endFrame: 12,
      media: { selection: { kind: 'video', assetId: videoId, startMs: 0 }, sourceHashes: [sha256], firstFrame: 0, lastFrame: 4 },
    } }] }],
    shots: [{ ...project.shots[0], timelineMarkers: markers.map((marker, i) => ({ ...marker, footContact: {
      ...marker.footContact, origin: i === 0 ? 'manual' : 'observed',
      source: { version: sha256, frame: i === 0 ? 1 : 3, fps: 30 },
    } })) }],
  });
  const currentShot = imported.shots[0]!;
  const playback = referenceContactPlayback(imported, currentShot, IDS.layerChar,
    footContactObservation(imported, currentShot, IDS.layerChar, 0, 583), [0, 83, 542, 583]);
  expect(playback?.real).toMatchObject([{ sampleIndex: 0, sourceTimeMs: 0 }, { sampleIndex: 1, sourceTimeMs: 110 },
    { sampleIndex: 4, sourceTimeMs: 590 }, { sampleIndex: 4, sourceTimeMs: 590 }]);
  expect(playback?.aligned).toMatchObject([null, { sampleIndex: 1, sourceTimeMs: 110, deltaMs: -56 },
    { sampleIndex: 3, sourceTimeMs: 440, deltaMs: -185 }, null]);
  expect(referenceContactPlayback({ ...imported, assets: imported.assets.map(asset =>
    asset.id === videoId ? { ...asset, sha256: 'b'.repeat(64) } : asset) }, currentShot, IDS.layerChar, [], [0])).toBeUndefined();


  // Legacy reference video detection uses the asset UUID when there is no
  // content hash. Its inferred 24 fps contact is not a gait action endpoint.
  const legacy = { ...imported, assets: imported.assets.map(asset =>
    asset.id === videoId ? { ...asset, sha256: undefined } : asset) };
  const legacyShot = { ...currentShot, timelineMarkers: [{
    ...markers[1]!, footContact: { ...markers[1]!.footContact, origin: 'inferred' as const,
      source: { version: videoId, frame: 3, fps: 24 } },
  }] };
  expect(footContactObservation(legacy, legacyShot, IDS.layerChar, 542, 542)).toMatchObject([{
    placements: [{ eventId: fast, actionId, sourceFrameTimeMs: 167 }],
  }]);

  const opaqueShot = { ...legacyShot, timelineMarkers: legacyShot.timelineMarkers.map(marker => ({
    ...marker, footContact: { ...marker.footContact, source: { ...marker.footContact.source, version: randomUUID() } },
  })) };
  expect(footContactObservation(legacy, opaqueShot, IDS.layerChar, 542, 542)).toMatchObject([{
    placements: [{ eventId: fast, actionId, sourceFrameTimeMs: 167 }],
  }]);

});

test('aligns genuine contact deltas but does not hide a missing step or stretch unpaired ends', () => {
  const from = [contact(83, 1), contact(167, 2, 'right'), contact(333, 3), contact(500, 4, 'right')];
  const to = [contact(125, 1), contact(250, 2, 'right'), contact(458, 4, 'right')];
  const timings = (rows: typeof from) => rows.map(({ timeMs, footContact }) => ({ timeMs, ...footContact }));
  const times = [0, 83, 125, 167, 250, 333, 417, 500, 542];
  const result = alignFootContacts(timings(from), timings(to), times, Array.from({length: 14}, (_, i) => i), 24);
  expect(result.alignedFrames).toEqual([
    null, { frameIndex: 3, timeMs: 125, deltaMs: 42 }, { frameIndex: 5, timeMs: 188, deltaMs: 63 },
    { frameIndex: 6, timeMs: 250, deltaMs: 83 }, null, null, null,
    { frameIndex: 11, timeMs: 458, deltaMs: -42 }, null,
  ]);
  expect(result.unmatchedReference).toMatchObject([{ occurrence: 3 }]);
  expect(result.unmatchedCandidate).toEqual([]);
});
