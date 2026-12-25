import { describe, expect, it } from 'vitest';
import { CharacterService, DialogueService, evaluateShotAtTime, ProjectSchema, projectShotDialogueVisual, resolveLayerVisualParts, upsertExpressionEventAtTime } from '../../src/domain';
import { createCharacterPartAnimationClip } from '../../src/domain/character-part-animation';
import { upsertTargetKeyValues } from '../../src/domain/animation-track-ops';
import { replaceLayerAnimation } from '../../src/domain/services/replaceLayerAnimation';
import { DEFAULT_PARTICLE_EMITTER } from '../../src/domain/models/particleEmitter';
import { setParticleEmitter } from '../../src/domain/services/ParticleEmitterService';
import { planGazeFollow } from '../../src/domain/services/GazeFollowService';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { buildBoneFixture } from '../helpers/boneTreeFixtures';
import { IDS } from './domain/testProject';
import { FACE_GRAPHIC_ID, graphicFaceProject } from '../helpers/graphicFaceProject';

function setup() {
  const f = buildBoneFixture();
  const [eye, head, other] = f.partIds;
  const base = ProjectSchema.parse({ ...f.project, shots: f.project.shots.map(shot => ({ ...shot,
    layers: shot.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, x: 1300, y: 450, source: { kind: 'asset', assetId: IDS.assetChar } } : layer),
  })) });
  const clip = createCharacterPartAnimationClip(base, f.shotId, f.layerId);
  clip.tracks = upsertTargetKeyValues(clip.tracks, { kind: 'character-part', layerId: f.layerId, partId: eye! }, frameTimeMs(7), { 'transform.scaleY': 0.1 });
  const project = replaceLayerAnimation(base, f.shotId, f.layerId, clip);
  const input = { layerId: f.layerId, targetLayerId: IDS.layerAsset, originPartId: head!, eyePartIds: [eye!], headPartIds: [head!],
    headStartFrame: 6, endFrame: 14, leadFrames: 2, eyeTravel: 10, headTravel: 5, unavailable: 'hold' as const };
  const values = (p: typeof project, frame: number, partId: string) => evaluateShotAtTime(p.shots[0]!, frameTimeMs(frame), p).layers
    .find(row => row.id === f.layerId)?.animationValues?.filter(v => v.target.kind === 'character-part' && v.target.partId === partId);
  const x = (p: typeof project, frame: number, partId: string) => values(p, frame, partId)?.find(v => v.property === 'transform.offsetX')?.value ?? 0;
  return { ...f, project, input, x, values, eye: eye!, head: head!, other: other! };
}

describe('moving-prop gaze through native Part motion', () => {
  it('advances eyes two frames, carries them with the delayed head, keeps blink and unrelated tracks, and restores outside the interval after reopen', () => {
    const f = setup();
    const result = planGazeFollow(f.project, f.shotId, f.input);
    const next = ProjectSchema.parse(JSON.parse(JSON.stringify(result.project)));
    expect(f.x(next, 3, f.eye)).toBe(0);
    expect(f.x(next, 4, f.eye)).toBeGreaterThan(9);
    expect(f.x(next, 4, f.head)).toBe(0);
    expect(f.x(next, 6, f.head)).toBeGreaterThan(4);
    expect(f.x(next, 6, f.eye)).toBeGreaterThan(14);
    expect(f.values(next, 7, f.eye)?.find(v => v.property === 'transform.scaleY')?.value).toBe(0.1);
    expect(f.values(next, 7, f.other)).toEqual(f.values(f.project, 7, f.other));
    expect(f.x(next, 14, f.eye)).toBe(0);
    expect(f.x(next, 14, f.head)).toBe(0);
    expect(next.characters).toEqual(f.project.characters);
    expect(next.shots[0]!.timelineEvents).toEqual(f.project.shots[0]!.timelineEvents);
    expect(next.shots[0]!.layers.find(l => l.id === IDS.layerAsset)).toEqual(f.project.shots[0]!.layers.find(l => l.id === IDS.layerAsset));
  });

  it('places two separate gaze segments on the same eye/head tracks while keeping outside hand keys and blink, and names conflicts at either recovery boundary', () => {
    const f = setup();
    const clip = createCharacterPartAnimationClip(f.project, f.shotId, f.layerId);
    // Independent hand-authored movement after both gaze windows. The step hold leaves
    // the gaze ranges free; neither generated segment may alter that earlier hold.
    const target = { kind: 'character-part' as const, layerId: f.layerId, partId: f.eye };
    clip.tracks = upsertTargetKeyValues(clip.tracks, target, frameTimeMs(35), { 'transform.offsetX': 20 });
    clip.tracks = clip.tracks.map(track => track.target.kind === 'character-part' && track.target.partId === f.eye && track.property === 'transform.offsetX'
      ? { ...track, keys: track.keys.map(key => key.timeMs === 0 ? { ...key, interpolationToNext: 'step' as const } : key) } : track);
    const initial = replaceLayerAnimation(f.project, f.shotId, f.layerId, clip);
    const a = planGazeFollow(initial, f.shotId, f.input).project;
    const b = planGazeFollow(a, f.shotId, { ...f.input, headStartFrame: 21, endFrame: 28 }).project;
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(b)));
    expect(f.x(reopened, 6, f.eye)).toBeCloseTo(f.x(a, 6, f.eye), 8);
    expect(f.x(reopened, 19, f.eye)).toBeGreaterThan(9);
    expect(f.x(reopened, 21, f.head)).toBeGreaterThan(4);
    for (const frame of [3, 14, 15, 18, 28, 29, 34, 35, 36]) expect(f.x(reopened, frame, f.eye)).toBe(f.x(initial, frame, f.eye));
    expect(f.values(reopened, 7, f.eye)?.find(v => v.property === 'transform.scaleY')?.value).toBe(0.1);
    expect(() => planGazeFollow(a, f.shotId, { ...f.input, headStartFrame: 17, endFrame: 21 })).toThrow(/第\s*14\s*帧/);
    expect(() => planGazeFollow(a, f.shotId, { ...f.input, headStartFrame: 5, endFrame: 6 })).toThrow(/第\s*3\s*帧/);
    expect(() => planGazeFollow(a, f.shotId, { ...f.input, headStartFrame: 13, endFrame: 17 })).toThrow(/已有位移关键帧/);
  });

  it('preserves nonzero held authored offsets and rejects moving interpolation that spans both recovery keys', () => {
    const f = setup(), target = { kind: 'character-part' as const, layerId: f.layerId, partId: f.eye };
    const clip = createCharacterPartAnimationClip(f.project, f.shotId, f.layerId);
    clip.tracks = upsertTargetKeyValues(clip.tracks, target, 0, { 'transform.offsetX': 7 });
    const held = replaceLayerAnimation(f.project, f.shotId, f.layerId, clip);
    const moved = planGazeFollow(held, f.shotId, f.input).project;
    expect(f.x(moved, 3, f.eye)).toBe(7);
    expect(f.x(moved, 6, f.eye)).toBeGreaterThan(20);
    expect(f.x(moved, 14, f.eye)).toBe(7);
    const moving = replaceLayerAnimation(held, f.shotId, f.layerId, { ...clip,
      tracks: upsertTargetKeyValues(clip.tracks, target, frameTimeMs(20), { 'transform.offsetX': 40 }) });
    expect(() => planGazeFollow(moving, f.shotId, f.input)).toThrow(/第\s*0\s*帧.*20\s*帧/);
  });

  it('follows an actual moving prop across the actor and detects an off-camera anchor; the adopted keys drive the shared visual model', () => {
    const f = setup();
    const project = ProjectSchema.parse({ ...f.project, shots: f.project.shots.map(shot => ({ ...shot, timelineEvents: [...shot.timelineEvents,
      { id: crypto.randomUUID(), type: 'move', layerId: IDS.layerAsset, startMs: frameTimeMs(4), endMs: frameTimeMs(8),
        from: { x: 1300, y: 450 }, to: { x: 200, y: 450 }, easing: 'linear' },
      { id: crypto.randomUUID(), type: 'move', layerId: IDS.layerAsset, startMs: frameTimeMs(10), endMs: frameTimeMs(11),
        from: { x: 200, y: 450 }, to: { x: -500, y: 450 }, easing: 'linear' },
    ] })) });
    const result = planGazeFollow(project, f.shotId, { ...f.input, unavailable: 'release' });
    expect(f.x(result.project, 4, f.eye)).toBeGreaterThan(9);
    expect(f.x(result.project, 8, f.eye)).toBeLessThan(-4);
    expect(result.unavailableFrames).toContain(11);
    expect(f.x(result.project, 13, f.eye)).toBe(0);
    const visualX = (p: typeof project, frame: number) => {
      const shot = p.shots[0]!, at = frameTimeMs(frame);
      const evaluated = projectShotDialogueVisual(p, shot, evaluateShotAtTime(shot, at, p)).layers.find(l => l.id === f.layerId)!;
      return resolveLayerVisualParts(p, shot, evaluated, at).parts.find(part => part.source.kind === 'adaptive-part' && part.source.characterPartId === f.eye)!.imageTransform!.tx;
    };
    expect(visualX(result.project, 4) - visualX(project, 4)).toBeGreaterThan(9);
    expect(visualX(result.project, 8) - visualX(project, 8)).toBeLessThan(-4);
    expect(visualX(result.project, 14)).toBeCloseTo(visualX(project, 14), 7);
    const early = planGazeFollow(project, f.shotId, { ...f.input, leadFrames: 4 });
    expect(f.x(early.project, 2, f.eye)).toBeGreaterThan(9);
    expect(f.x(early.project, 4, f.head)).toBe(0);
    expect(f.x(early.project, 6, f.head)).toBeGreaterThan(4);
  });

  it('protects an unselected particle emitter attached to a moving eye but allows unrelated Part anchors', () => {
    const f = setup();
    const withEmitter = (partId: string) => setParticleEmitter(f.project, f.shotId, { emitter: {
      ...DEFAULT_PARTICLE_EMITTER, appearance: { kind: 'disc', color: '#ff0000' }, space: 'world',
      startMs: frameTimeMs(8), lifetimeMs: 1200, anchor: { layerId: f.layerId, target: { kind: 'part', partId } },
    } }).project;
    const linked = withEmitter(f.eye);
    const original = structuredClone(linked);
    expect(() => planGazeFollow(linked, f.shotId, f.input)).toThrow(/粒子.*部件/);
    expect(linked).toEqual(original);
    const unrelated = withEmitter(f.other);
    const result = planGazeFollow(unrelated, f.shotId, f.input).project;
    expect(result.shots[0]!.layers.filter(layer => layer.id !== f.layerId))
      .toEqual(unrelated.shots[0]!.layers.filter(layer => layer.id !== f.layerId));
    expect(f.x(result, 6, f.eye)).toBeGreaterThan(14);
  });

  it('retains a target whose image remains visible with its anchor outside the camera, but treats an empty structured FLA cell as unavailable', () => {
    const f = setup();
    const offAnchor = ProjectSchema.parse({ ...f.project, shots: f.project.shots.map(shot => ({ ...shot,
      layers: shot.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, x: -100, y: 450, source: { kind: 'asset', assetId: IDS.assetBg } } : layer),
    })) });
    const visible = planGazeFollow(offAnchor, f.shotId, f.input);
    expect(visible.unavailableFrames).toEqual([]);
    expect(f.x(visible.project, 4, f.eye)).toBeLessThan(-9);
    const graphic = graphicFaceProject(true);
    const definitions = graphic.animations.map(animation => 'kind' in animation && animation.kind === 'fla-graphic' ? { ...animation,
      structure: { ...animation.structure!, frames: animation.structure!.frames.map(frame => ({ ...frame, layers: [{ name: 'empty', nodes: [] }] })) } } : animation);
    const blank = ProjectSchema.parse({ ...f.project, assets: [...f.project.assets, ...graphic.assets.filter(asset => !f.project.assets.some(a => a.id === asset.id))],
      animations: definitions, shots: f.project.shots.map(shot => ({ ...shot, layers: shot.layers.map(layer => layer.id === IDS.layerAsset ? {
        ...layer, source: { kind: 'animation', animationId: FACE_GRAPHIC_ID }, startTimeMs: 0, animationPlayback: { mode: 'loop', endBehavior: 'hold' }, x: 1300, y: 450,
      } : layer) })) });
    expect(() => planGazeFollow(blank, f.shotId, f.input)).toThrow('整个区段均无法定位目标');
    const content = ProjectSchema.parse({ ...blank, animations: graphic.animations });
    expect(planGazeFollow(content, f.shotId, f.input).unavailableFrames).toEqual([]);
  });

  it('uses the currently selected playback camera mode instead of silently planning through static framing', () => {
    const f = setup();
    const located = ProjectSchema.parse({ ...f.project, shots: f.project.shots.map(shot => ({ ...shot,
      layers: shot.layers.map(layer => layer.id === f.layerId ? { ...layer, x: 200 } : layer.id === IDS.layerAsset ? { ...layer, x: 1800, scaleX: 0.1, scaleY: 0.1 } : layer),
    })) });
    const talking = new DialogueService().createManyTimed(located, { shotId: f.shotId, lines: [{ characterId: f.characterId, speakerLayerId: f.layerId,
      text: '说话人', startMs: frameTimeMs(8), endMs: 1000 }] }).project;
    const wide = planGazeFollow(talking, f.shotId, { ...f.input, cameraMode: 'static' });
    expect(wide.unavailableFrames).toEqual([]);
    const focused = planGazeFollow(talking, f.shotId, { ...f.input, cameraMode: 'speaker-focus' });
    expect(focused.unavailableFrames).toContain(12);
    expect(focused.unavailableFrames.length).toBeGreaterThan(wide.unavailableFrames.length);
  });

  it('keeps the exact expression events and inner-voice presentation while rejecting authored gaze-channel conflicts', () => {
    const f = setup();
    const normal = crypto.randomUUID(), expr = crypto.randomUUID();
    const project = ProjectSchema.parse({ ...f.project, assets: [...f.project.assets,
      { id: 'e1000000-0000-4000-8000-000000000001', kind: 'audio', name: '心声.wav', relativePath: 'assets/inner.wav', mimeType: 'audio/wav', durationMs: 1200 }],
      characters: f.project.characters.map(character => character.id === f.characterId ? { ...character,
        expressions: [{ id: normal, name: '原脸', assetId: IDS.assetChar }, { id: expr, name: '切换脸', assetId: IDS.assetChar2 }], defaultExpressionId: normal } : character) });
    const bound = new CharacterService().setAdaptivePartsFaceBinding(project, f.characterId, { targetPartId: f.head });
    let voiced = new DialogueService().createManyTimedWithAudio(bound, { shotId: f.shotId, lines: [{ characterId: f.characterId,
      speakerLayerId: f.layerId, text: '心声', audioAssetId: 'e1000000-0000-4000-8000-000000000001', startMs: 0, endMs: 1000,
      presentation: { autoSpeechDisabled: true } }] }).project;
    voiced = upsertExpressionEventAtTime(voiced, f.shotId, f.layerId, expr, frameTimeMs(6), () => crypto.randomUUID(), 'frame');
    const result = planGazeFollow(voiced, f.shotId, f.input);
    const before = voiced.shots[0]!, after = result.project.shots[0]!;
    expect(after.dialogues).toEqual(before.dialogues);
    expect(after.dialogues[0]!.autoSpeechDisabled).toBe(true);
    expect(after.audioClips).toEqual(before.audioClips);
    expect(after.timelineEvents).toEqual(before.timelineEvents);
    expect(() => planGazeFollow(result.project, f.shotId, f.input)).toThrow('已有位移关键帧');
  });

  it('explicitly chooses hold or release for covered and offscreen target samples, and supports a whole-face alternative', () => {
    const f = setup();
    const changed = { ...f.input, covered: [{ fromFrame: 8, toFrame: 10 }] };
    const held = planGazeFollow(f.project, f.shotId, changed);
    const released = planGazeFollow(f.project, f.shotId, { ...changed, unavailable: 'release' });
    expect(held.unavailableFrames).toEqual([8, 9]);
    expect(f.x(held.project, 8, f.eye)).toBeGreaterThan(14);
    expect(f.x(released.project, 8, f.eye)).toBeCloseTo(5, 0);
    const face = planGazeFollow(f.project, f.shotId, { ...f.input, eyePartIds: [], leadFrames: 0 });
    expect(f.x(face.project, 6, f.head)).toBeGreaterThan(4);
    expect(f.x(face.project, 6, f.eye)).toBe(0);
  });
});
