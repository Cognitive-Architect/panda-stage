import { describe, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { ProjectSchema } from '../../src/domain';
import {
  editorialCaptionReuseKey,
  editorialShotPoseProof,
  flatMotionProof,
  flatShotProof,
  observationMotionProof,
  observationShotProof,
} from '../../src/main/ipc/desktop-automation-flat-reuse';
import { prepareRepeatFrame } from '../../src/main/services/export-repeat-frame';
import { buildBoneFixture, withBones } from '../helpers/boneTreeFixtures';
import { buildProject, IDS } from './domain/testProject';

const sha = (label: string) => createHash('sha256').update(label).digest('hex');

function buildComplexShotProject() {
  const base = buildProject();
  const controlId = randomUUID();
  const propAssetId = randomUUID();
  const propLayerId = randomUUID();
  const bodyAssetId = randomUUID();
  const headAssetId = randomUUID();
  const compositeCharId = randomUUID();
  const compositeLayerId = randomUUID();
  const exprA = randomUUID();
  const exprB = randomUUID();
  const voiceAssetId = randomUUID();
  const voiceClipId = randomUUID();
  const sfxAssetId = randomUUID();
  const sfxClipId = randomUUID();
  const compositeVoiceId = randomUUID();

  const assets = base.assets.map((asset, i) => ({ ...asset, sha256: sha(`base-${i}`) }));
  assets.push(
    { id: propAssetId, kind: 'image' as const, name: '麻袋', relativePath: 'bag.png', mimeType: 'image/png' as const, width: 200, height: 200, sha256: sha('bag'), usage: 'uncategorized' as const, keywords: [] },
    { id: bodyAssetId, kind: 'image' as const, name: '身体', relativePath: 'body.png', mimeType: 'image/png' as const, width: 200, height: 300, sha256: sha('body'), usage: 'uncategorized' as const, keywords: [] },
    { id: headAssetId, kind: 'image' as const, name: '头', relativePath: 'head.png', mimeType: 'image/png' as const, width: 150, height: 150, sha256: sha('head'), usage: 'uncategorized' as const, keywords: [] },
    { id: voiceAssetId, kind: 'audio' as const, name: '旁白', relativePath: 'voice.wav', mimeType: 'audio/wav' as const, durationMs: 2000, sha256: sha('voice'), usage: 'uncategorized' as const, keywords: [] },
    { id: sfxAssetId, kind: 'audio' as const, name: '闷响', relativePath: 'thud.wav', mimeType: 'audio/wav' as const, durationMs: 500, sha256: sha('thud'), usage: 'uncategorized' as const, keywords: [] },
  );

  const compositeCharacter = {
    id: compositeCharId,
    mode: 'composite' as const,
    name: '狗蛋',
    baseAssetId: headAssetId,
    bodyAssetId,
    defaultVoiceProfileId: compositeVoiceId,
    expressions: [
      { id: exprA, name: '平静', assetId: headAssetId },
      { id: exprB, name: '惊讶', assetId: IDS.assetChar2 },
    ],
    defaultExpressionId: exprA,
    defaultScale: 1,
    defaultFlipX: false,
    facePlacement: { offsetX: 0, offsetY: -120, scale: 1 },
  };

  const baseShot = base.shots[0]!;
  const bgLayer = baseShot.layers.find(l => l.id === IDS.layerBg)!;
  const shot = {
    ...baseShot,
    durationMs: 2000,
    camera: {
      mode: 'manual' as const,
      keys: [
        { timeMs: 0, centerX: 960, centerY: 540, zoom: 1, rotationDeg: 0, interpolationToNext: 'linear' as const },
        { timeMs: 1208, centerX: 900, centerY: 540, zoom: 1.1, rotationDeg: 0, interpolationToNext: 'linear' as const },
      ],
    },
    layers: [
      bgLayer,
      {
        id: controlId,
        name: '控制层',
        anchor: 'center' as const,
        locked: false,
        source: { kind: 'control' as const },
        x: 500, y: 600, scaleX: 1, scaleY: 1, rotationDeg: 0, opacity: 1, visible: true, flipX: false, zIndex: 1,
        shotMotion: {
          tracks: [{
            target: { kind: 'layer' as const, layerId: controlId },
            property: 'transform.offsetX' as const,
            keys: [
              { timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
              { timeMs: 583, value: 0, interpolationToNext: 'linear' as const },
              { timeMs: 833, value: 20, interpolationToNext: 'linear' as const },
            ],
          }],
        },
      },
      {
        id: compositeLayerId,
        name: '狗蛋层',
        anchor: 'center' as const,
        locked: false,
        parentLayerId: controlId,
        source: { kind: 'character' as const, characterId: compositeCharId, expressionId: exprA },
        x: 0, y: 0, scaleX: 1, scaleY: 1, rotationDeg: 0, opacity: 1, visible: true, flipX: false, zIndex: 2,
      },
      {
        id: propLayerId,
        name: '麻袋',
        anchor: 'center' as const,
        locked: false,
        source: { kind: 'asset' as const, assetId: propAssetId },
        x: 800, y: 600, scaleX: 1, scaleY: 1, rotationDeg: 0, opacity: 1, visible: true, flipX: false, zIndex: 3,
        shotMotion: {
          tracks: [{
            target: { kind: 'layer' as const, layerId: propLayerId },
            property: 'transform.offsetX' as const,
            keys: [
              { timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
              { timeMs: 583, value: 341, interpolationToNext: 'linear' as const },
              { timeMs: 833, value: 372, interpolationToNext: 'linear' as const },
              { timeMs: 1167, value: 378, interpolationToNext: 'linear' as const },
            ],
          }],
        },
      },
    ],
    dialogues: [{
      id: randomUUID(),
      audioClipId: voiceClipId,
      subtitleStyleId: IDS.subtitle,
      startMs: 0,
      endMs: 1500,
      text: '我刚提的新门啊……',
      speakerType: 'narrator' as const,
      subtitleStyleInherits: true,
      audioDurationMode: 'auto' as const,
    }],
    audioClips: [
      { id: voiceClipId, assetId: voiceAssetId, name: '旁白', role: 'dialogue' as const, startMs: 0, endMs: 1500, offsetMs: 0, volume: 1 },
      { id: sfxClipId, assetId: sfxAssetId, name: '闷响', role: 'sfx' as const, startMs: 708, endMs: 1208, offsetMs: 0, volume: 1 },
    ],
    timelineEvents: [
      { id: randomUUID(), layerId: compositeLayerId, startMs: 1000, endMs: 1000, type: 'expression' as const, expressionId: exprB },
    ],
  };

  const project = ProjectSchema.parse({
    ...base,
    assets,
    characters: [...base.characters, compositeCharacter],
    voiceProfiles: [...base.voiceProfiles, { id: compositeVoiceId, name: '狗蛋配音', characterId: compositeCharId, locale: 'zh-CN', rate: 1, pitch: 0 }],
    shots: [shot],
  });
  return { project, shot: project.shots[0]!, propLayerId, controlId, compositeLayerId, sfxClipId };
}

function changedFrames(origKey: (t: number) => string | undefined, nextKey: (t: number) => string | undefined, count = 48): number[] {
  const changed: number[] = [];
  for (let f = 0; f < count; f++) {
    const t = Math.floor(f * 1000 / 24);
    if (origKey(t) !== nextKey(t)) changed.push(f);
  }
  return changed;
}

describe('editorialShotPoseProof keeps flat proofs strict while isolating complex shot edits', () => {
  it('keeps the image inventory stable when a reaction moves past another actor and changes only six frames', () => {
    const { project, shot } = buildComplexShotProject();
    const second = buildProject().shots[0]!.layers.find(layer => layer.id === IDS.layerChar)!;
    const art = { ...project.assets.find(a => a.id === IDS.assetChar2)!, id: randomUUID(), sha256: sha('other face') };
    const other = { id: randomUUID(), layerId: second.id, type: 'expression', expressionId: IDS.expressionAngry,
      startMs: 1125, endMs: 1125 };
    const at = (startMs: number) => {
      const edited = { ...shot.timelineEvents[0], startMs, endMs: startMs };
      const candidate = ProjectSchema.parse({
        ...project, assets: [...project.assets, art],
        characters: project.characters.map(c => c.id !== IDS.character ? c : {
          ...c, expressions: c.expressions!.map(e => e.id === IDS.expressionAngry ? { ...e, assetId: art.id } : e),
        }),
        shots: [{ ...shot, layers: [...shot.layers, { ...second, zIndex: 5 }], timelineEvents: [edited, other] }],
      });
      const activeShot = candidate.shots[0]!;
      const proof = editorialShotPoseProof(candidate, activeShot)!;
      const images = Object.fromEntries(proof.assets.map(a => [a.id, a.sha256!]));
      return { project: candidate, shot: activeShot, proof,
        pose: prepareRepeatFrame({ project: candidate, cameraMode: 'static' }, activeShot, images, 'font-session')! };
    };
    const original = at(1000), later = at(1250);
    expect(later.proof.key).toBe(original.proof.key);
    expect(changedFrames(original.pose, later.pose)).toEqual([24, 25, 26, 27, 28, 29]);
    const replaced = { ...later.project, assets: later.project.assets.map(a => a.id === art.id ? { ...a, sha256: sha('new') } : a) };
    expect(editorialShotPoseProof(replaced, later.shot)?.key).not.toBe(original.proof.key);
  });

  it('binds standalone composite observation to every non-motion input without extending the flat contract', () => {
    const { project, shot, controlId } = buildComplexShotProject();
    const silent = { ...shot, dialogues: [], audioClips: [] };
    const proof = observationMotionProof(project, silent);
    expect(proof?.key).toMatch(/^native-observation:/);
    expect(flatMotionProof(project, silent)).toBeUndefined();
    const edited = { ...silent, layers: silent.layers.map(layer => layer.id !== controlId ? layer : {
      ...layer, shotMotion: undefined,
    }) };
    expect(observationMotionProof(project, edited)?.key).toBe(proof?.key);
    expect(observationShotProof(project, edited)?.key).not.toBe(observationShotProof(project, silent)?.key);
    const changedAsset = { ...project, assets: project.assets.map(asset => ({ ...asset, sha256: sha(asset.id) })) };
    expect(observationMotionProof(changedAsset, edited)?.key).not.toBe(proof?.key);
    expect(observationMotionProof(project, shot)).toBeUndefined();
    const talking = { ...project, characters: project.characters.map(character => character.mode === 'composite'
      ? { ...character, talkingAnimationId: randomUUID() } : character) };
    expect(observationMotionProof(talking, silent)).toBeUndefined();
    expect(observationShotProof(talking, silent)).toBeUndefined();
  });

  it('leaves flatShotProof and flatMotionProof rejecting character/control/camera shots and narrows prop edits to the local key interval', () => {
    const { project, shot, propLayerId, controlId, sfxClipId } = buildComplexShotProject();
    expect(flatShotProof(project, shot)).toBeUndefined();
    expect(flatMotionProof(project, shot)).toBeUndefined();

    const proof = editorialShotPoseProof(project, shot);
    expect(proof).toBeDefined();
    expect(proof!.assets.every(a => a.kind === 'image' && Boolean(a.sha256))).toBe(true);

    const images = Object.fromEntries(proof!.assets.map(a => [a.id, a.sha256!]));
    const origKey = prepareRepeatFrame({ project, cameraMode: 'static' }, shot, images, 'font-session')!;

    // Single-key edit on 麻袋 at 708 ms (between 583 and 833 ms) only changes frames 15..19 (625..791 ms).
    const propEdited = {
      ...shot,
      layers: shot.layers.map(layer => layer.id !== propLayerId ? layer : {
        ...layer,
        shotMotion: {
          tracks: layer.shotMotion!.tracks.map(track => ({
            ...track,
            keys: [
              track.keys[0]!,
              track.keys[1]!,
              { timeMs: 708, value: 440, interpolationToNext: 'linear' as const },
              track.keys[2]!,
              track.keys[3]!,
            ],
          })),
        },
      }),
    };
    const propKey = prepareRepeatFrame({ project: { ...project, shots: [propEdited] }, cameraMode: 'static' }, propEdited, images, 'font-session')!;
    expect(changedFrames(origKey, propKey)).toEqual([15, 16, 17, 18, 19]);

    // Parent control-layer edit at 708 ms changes the linked composite character across the same local interval.
    const ctrlEdited = {
      ...shot,
      layers: shot.layers.map(layer => layer.id !== controlId ? layer : {
        ...layer,
        shotMotion: {
          tracks: layer.shotMotion!.tracks.map(track => ({
            ...track,
            keys: [
              track.keys[0]!,
              track.keys[1]!,
              { timeMs: 708, value: 80, interpolationToNext: 'linear' as const },
              track.keys[2]!,
            ],
          })),
        },
      }),
    };
    const ctrlKey = prepareRepeatFrame({ project: { ...project, shots: [ctrlEdited] }, cameraMode: 'static' }, ctrlEdited, images, 'font-session')!;
    expect(changedFrames(origKey, ctrlKey)).toEqual([15, 16, 17, 18, 19]);

    // SFX-only change leaves every picture pose key identical.
    const sfxEdited = {
      ...shot,
      audioClips: shot.audioClips.map(clip => clip.id === sfxClipId ? { ...clip, volume: 0.5 } : clip),
    };
    const sfxKey = prepareRepeatFrame({ project: { ...project, shots: [sfxEdited] }, cameraMode: 'static' }, sfxEdited, images, 'font-session')!;
    for (let f = 0; f < 48; f++) {
      const t = Math.floor(f * 1000 / 24);
      expect(sfxKey(t)).toBe(origKey(t));
    }

    // Camera key edit invalidates the affected camera curve interval.
    const camEdited = {
      ...shot,
      camera: {
        ...shot.camera!,
        keys: [shot.camera!.keys[0]!, { ...shot.camera!.keys[1]!, zoom: 1.5 }],
      },
    };
    const camKey = prepareRepeatFrame({ project: { ...project, shots: [camEdited] }, cameraMode: 'static' }, camEdited, images, 'font-session')!;
    expect(camKey(0)).toBe(origKey(0));
    expect(camKey(Math.floor(20 * 1000 / 24))).not.toBe(origKey(Math.floor(20 * 1000 / 24)));
  });

  it('keeps adaptive native observation restricted to verified rigid bitmap Parts', () => {
    const f = buildBoneFixture(2);
    const boneId = randomUUID();
    const base = withBones(f.project, f.characterId, [{ id: boneId, parentBoneId: null, partId: f.partIds[1]!,
      restLocal: { x: 120, y: 0, rotationDeg: 0 } }]);
    const shot = { ...base.shots[0]!, backgroundLayerId: null, layers: base.shots[0]!.layers.filter(layer => layer.id === f.layerId) };
    const project = { ...base, shots: [shot], assets: base.assets.map(asset => ({ ...asset, sha256: sha(asset.id) })) };
    const proof = observationMotionProof(project, shot);
    expect(proof?.key).toMatch(/^native-observation:adaptive:/);
    expect(observationShotProof(project, shot)?.key).toMatch(/^native-observation:adaptive:/);
    expect(editorialShotPoseProof(project, shot)).toBeUndefined();
    expect(prepareRepeatFrame({ project, cameraMode: 'static' }, shot, { [IDS.assetChar]: sha(IDS.assetChar) })).toBeUndefined();
    const native = prepareRepeatFrame({ project, cameraMode: 'static' }, shot, { [IDS.assetChar]: sha(IDS.assetChar) }, undefined, true);
    expect(native?.(0)).toMatch(/^local:pose:/);
    expect(observationMotionProof(project, { ...shot, layers: shot.layers.map(layer => ({
      ...layer, parentLayerId: randomUUID(),
    })) })).toBeUndefined();
    expect(observationShotProof(project, { ...shot, layers: shot.layers.map(layer => ({
      ...layer, maskTargets: [randomUUID()],
    })) })).toBeUndefined();
    // An empty target list still declares a mask layer, not ordinary artwork.
    expect(observationShotProof(project, { ...shot, layers: shot.layers.map(layer => ({
      ...layer, maskTargets: [],
    })) })).toBeUndefined();
    expect(observationMotionProof({ ...project, assets: project.assets.map(asset => ({ ...asset, sha256: undefined })) }, shot)).toBeUndefined();
  });

  it('rejects unsupported visual features (effects, adjustment, masks, pinWarp, particles, adaptive-parts)', () => {
    const { project, shot, propLayerId, controlId, compositeLayerId } = buildComplexShotProject();
    expect(editorialShotPoseProof(project, {
      ...shot,
      layers: shot.layers.map(l => l.id === propLayerId ? { ...l, visualEffects: { blend: 'normal', blur: 0, glow: { radius: 0, color: '#000000' }, outline: { radius: 0, color: '#000000' }, feather: 0 } } : l),
    })).toBeUndefined();
    expect(editorialShotPoseProof(project, {
      ...shot,
      layers: shot.layers.map(l => l.id === propLayerId ? { ...l, effectStack: [{ id: randomUUID(), enabled: true, kind: 'opacity', opacity: 0.5 }] as unknown as typeof l.effectStack } : l),
    })).toBeUndefined();
    expect(editorialShotPoseProof(project, {
      ...shot,
      layers: shot.layers.map(l => l.id === controlId ? { ...l, adjustment: { enabled: true, scope: { kind: 'below' } } } : l),
    })).toBeUndefined();
    expect(editorialShotPoseProof(project, {
      ...shot,
      layers: shot.layers.map(l => l.id === propLayerId ? { ...l, maskTargets: [controlId] } : l),
    })).toBeUndefined();
    expect(editorialShotPoseProof(project, {
      ...shot,
      layers: shot.layers.map(l => l.id === propLayerId ? { ...l, proceduralMotion: [{ id: randomUUID(), enabled: true, kind: 'squash', squeeze: 0.2, pivot: { x: 0, y: 0 }, startMs: 0, endMs: 500, strength: 1 }] } : l),
    })).toBeUndefined();
    expect(editorialShotPoseProof(project, {
      ...shot,
      sharedSceneLink: { sharedSceneId: randomUUID(), memberLayerIds: {}, memberOverrides: {} },
    })).toBeUndefined();
    expect(editorialShotPoseProof(project, {
      ...shot,
      layers: shot.layers.map(l => l.id === propLayerId ? { ...l, pinWarp: { pins: [], triangles: [] } as unknown as typeof l.pinWarp } : l),
    })).toBeUndefined();
    expect(editorialShotPoseProof(project, {
      ...shot,
      layers: shot.layers.map(l => l.id === propLayerId ? { ...l, particleEmitter: { enabled: true } as unknown as typeof l.particleEmitter } : l),
    })).toBeUndefined();
    const adaptiveCharId = randomUUID();
    expect(editorialShotPoseProof({
      ...project,
      characters: [...project.characters, { id: adaptiveCharId, mode: 'adaptive-parts', name: '部件角色', defaultVoiceProfileId: project.voiceProfiles[0]!.id, parts: [], defaultScale: 1, defaultFlipX: false } as unknown as typeof project.characters[number]],
    }, {
      ...shot,
      layers: shot.layers.map(l => l.id === compositeLayerId ? { ...l, source: { kind: 'character', characterId: adaptiveCharId } as typeof l.source } : l),
    })).toBeUndefined();
  });

  it('distinguishes native subtitles (undefined), empty overrides ([]), and active captions with font session', () => {
    const native = editorialCaptionReuseKey(undefined, 'font-a');
    const empty = editorialCaptionReuseKey([], 'font-a');
    const activeA = editorialCaptionReuseKey([{ id: 'c1', text: '甲', anchorY: 0.9, style: { fontSize: 32 } }], 'font-a');
    const activeB = editorialCaptionReuseKey([{ id: 'c1', text: '乙', anchorY: 0.9, style: { fontSize: 32 } }], 'font-a');
    const activeFontB = editorialCaptionReuseKey([{ id: 'c1', text: '甲', anchorY: 0.9, style: { fontSize: 32 } }], 'font-b');
    const activeStyleB = editorialCaptionReuseKey([{ id: 'c1', text: '甲', anchorY: 0.9, style: { fontSize: 40 } }], 'font-a');
    const activeAnchorB = editorialCaptionReuseKey([{ id: 'c1', text: '甲', anchorY: 0.5, style: { fontSize: 32 } }], 'font-a');

    expect(native).not.toBe(empty);
    expect(empty).toBe(editorialCaptionReuseKey([], 'font-b'));
    expect(activeA).not.toBe(empty);
    expect(activeA).not.toBe(native);
    expect(activeA).not.toBe(activeB);
    expect(activeA).not.toBe(activeFontB);
    expect(activeA).not.toBe(activeStyleB);
    expect(activeA).not.toBe(activeAnchorB);
    expect(activeA).toBe(editorialCaptionReuseKey([{ id: 'c1', text: '甲', anchorY: 0.9, style: { fontSize: 32 } }], 'font-a'));
  });

  it('accepts settled valid effectCues in editorialShotPoseProof while rejecting unsettled or dangling cues and keeping flat proofs strict', () => {
    const { project, shot, propLayerId, controlId, sfxClipId } = buildComplexShotProject();
    const markerId = randomUUID();
    const cueId = randomUUID();
    const withCue = {
      ...shot,
      timelineMarkers: [{ id: markerId, name: '麻袋砸门板', timeMs: 958 }],
      effectCues: [{
        id: cueId,
        name: '麻袋砸门板',
        driver: { kind: 'marker' as const, id: markerId },
        lastDriverMs: 958,
        sourceLayerId: propLayerId,
        anchorLayerId: controlId,
        layerIds: [propLayerId],
        eventIds: [],
        audioClipIds: [sfxClipId],
      }],
    };

    expect(flatShotProof(project, withCue)).toBeUndefined();
    expect(flatMotionProof(project, withCue)).toBeUndefined();
    expect(editorialShotPoseProof(project, withCue)).toBeDefined();

    // Unsettled driver time (marker moved without settling cue) stays conservative.
    const unsettled = {
      ...withCue,
      timelineMarkers: [{ id: markerId, name: '麻袋砸门板', timeMs: 1083 }],
    };
    expect(editorialShotPoseProof(project, unsettled)).toBeUndefined();

    // Dangling driver or target references stay conservative.
    const missingDriver = {
      ...withCue,
      timelineMarkers: [],
    };
    expect(editorialShotPoseProof(project, missingDriver)).toBeUndefined();

    const missingAudioTarget = {
      ...withCue,
      effectCues: [{ ...withCue.effectCues[0]!, audioClipIds: [randomUUID()] }],
    };
    expect(editorialShotPoseProof(project, missingAudioTarget)).toBeUndefined();

    const missingSourceLayer = {
      ...withCue,
      effectCues: [{ ...withCue.effectCues[0]!, sourceLayerId: randomUUID() }],
    };
    expect(editorialShotPoseProof(project, missingSourceLayer)).toBeUndefined();

    const missingAnchorLayer = {
      ...withCue,
      effectCues: [{ ...withCue.effectCues[0]!, anchorLayerId: randomUUID() }],
    };
    expect(editorialShotPoseProof(project, missingAnchorLayer)).toBeUndefined();

    // Unsupported visual layer bound by the cue stays rejected.
    const withParticleLayer = {
      ...withCue,
      layers: withCue.layers.map(l => l.id === propLayerId ? { ...l, particleEmitter: { enabled: true } as unknown as typeof l.particleEmitter } : l),
    };
    expect(editorialShotPoseProof(project, withParticleLayer)).toBeUndefined();
  });
});
