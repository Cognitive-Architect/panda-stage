import { expect, it } from 'vitest';
import { ProjectSchema } from '../../src/domain/models/project';
import { DEFAULT_PARTICLE_EMITTER, ParticleEmitterSchema } from '../../src/domain/models/particleEmitter';
import { sampleParticleEmitter } from '../../src/domain/particle-emitter';
import { setParticleEmitter } from '../../src/domain/services/ParticleEmitterService';
import { setEffectMarker } from '../../src/domain/services/EffectCueService';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { evaluateShotAtTime } from '../../src/domain/evaluate-shot-at-time';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { buildStageRenderModel } from '../../src/shared/stage/render-model';
import { collectExportPreparationMedia } from '../../src/domain/export-preparation';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject, IDS } from './domain/testProject';

it('eases launch speed, keys direction and gravity at birth, and switches draw blending on the driver clock', () => {
  const marked = setEffectMarker(buildProject(), IDS.shot, { name: '点火', timeMs: 100 });
  const spec = ParticleEmitterSchema.parse({ ...DEFAULT_PARTICLE_EMITTER,
    count: 1, lifetimeMs: 1400, lifetimeVariation: 0, speedVariation: 0, sizeVariation: 0, spreadDeg: 0, delayMs: 0, startMs: 0,
    driver: { kind: 'marker', id: marked.marker.id }, schedule: { kind: 'specific', timesMs: [0, 250, 500] },
    speedKeys: [{ time: 0, value: 100, interpolation: 'ease-in' }, { time: 500, value: 300 }],
    directionKeys: [{ time: 0, value: 0, interpolation: 'step' }, { time: 500, value: 90 }],
    gravityKeys: [{ time: 0, value: 0, interpolation: 'step' }, { time: 500, value: 200 }],
    blend: 'source-over', blendKeys: [{ time: 500, value: 'screen' }],
  });
  const output = setParticleEmitter(marked.project, IDS.shot, { assetId: IDS.assetBg, emitter: spec });
  const open = ProjectSchema.parse(JSON.parse(JSON.stringify(output.project)));
  const urls = Object.fromEntries(open.assets.map(asset => [asset.id, asset.relativePath]));
  const draw = (project: typeof open, time: number, formal: boolean) => {
    const shot = project.shots[0]!;
    const frame = formal ? evaluateExportShotAtTime(project, shot, time) : evaluateShotAtTime(shot, time, project);
    return buildStageRenderModel(project, frame, urls).layers.find(layer => layer.id === output.layer.id)!.parts[0]!.particleBatch!;
  };
  expect(draw(open, 599, false).blend).toBe('source-over');
  expect(draw(open, 600, true).blend).toBe('screen');
  const final = draw(open, 700, true);
  expect(final.sprites.map(sprite => sprite.birthMs)).toEqual([100, 350, 600]);
  expect(final.sprites[0]!.x).toBeCloseTo(60);
  expect(final.sprites[1]!.x).toBeGreaterThan(35);
  expect(final.sprites[1]!.x).toBeLessThan(70);
  expect(final.sprites[1]!.y).toBeCloseTo(0);
  expect(final.sprites[2]!.x).toBeCloseTo(0);
  expect(final.sprites[2]!.y).toBeCloseTo(31);
  expect(final).toEqual(draw(output.project, 700, false));
});

it('places a geometric emitter into a truly empty project without an image or an export media dependency', () => {
  const raw = buildProject();
  const project = ProjectSchema.parse({ ...raw, assets: [], animations: [], characters: [], voiceProfiles: [],
    shots: raw.shots.map(shot => ({ ...shot, layers: [], backgroundLayerId: null, timelineEvents: [] })) });
  const placed = setParticleEmitter(project, IDS.shot, { position: { x: 90, y: 140 },
    emitter: { ...DEFAULT_PARTICLE_EMITTER, appearance: { kind: 'disc', color: '#ee7744' } } });
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(placed.project)));
  expect(reopened.assets).toHaveLength(0);
  expect(reopened.shots[0]?.layers).toMatchObject([{ id: placed.layer.id, source: { kind: 'particle' }, x: 90, y: 140 }]);
  const frame = evaluateExportShotAtTime(reopened, reopened.shots[0]!, 83);
  const row = buildStageRenderModel(reopened, frame, {}).layers[0]!;
  expect(row.render).toMatchObject({ visible: true, x: 90, y: 140 });
  expect(row.parts[0]).toMatchObject({ sourceUrl: '', particleBatch: { appearance: { kind: 'disc', color: '#ee7744' } } });
  expect(row.parts[0]!.particleBatch?.sprites).toHaveLength(DEFAULT_PARTICLE_EMITTER.count);
  expect(collectExportPreparationMedia(reopened)).toEqual([]);
  expect(() => setParticleEmitter(project, IDS.shot, { emitter: DEFAULT_PARTICLE_EMITTER })).toThrow(/纹理外观须选择图片/);
});

it('uses one editable layer and gives finished playback, direct seek, reopened preview and formal capture the same frame', () => {
  const fixture = buildProject();
  const shot = fixture.shots[0]!;
  const empty = ProjectSchema.parse({ ...fixture, shots: [{ ...shot, durationMs: 6000, layers: [], backgroundLayerId: null }] });
  const definition = { ...DEFAULT_PARTICLE_EMITTER, mode: 'continuous' as const, startMs: 100, delayMs: 200,
    lifetimeMs: 1200, durationMs: 4000, frequency: 5 };
  const placed = setParticleEmitter(empty, IDS.shot, { assetId: IDS.assetBg, emitter: definition });
  expect(placed.project.shots[0]?.layers).toHaveLength(1);
  const url = Object.fromEntries(empty.assets.map(asset => [asset.id, asset.relativePath]));
  const when = frameTimeMs(60);
  const shape = (project: typeof empty, time: number, formal: boolean) => {
    const shot = project.shots[0]!;
    const evaluate = formal ? evaluateExportShotAtTime(project, shot, time) : evaluateShotAtTime(shot, time, project);
    const model = buildStageRenderModel(project, evaluate, url);
    return model.layers[0]?.parts[0]?.particleBatch?.sprites;
  };
  let elapsedFrame;
  for (let frame = 0; frame <= 60; frame++) elapsedFrame = shape(placed.project, frameTimeMs(frame), false);
  const direct = shape(placed.project, when, false)!;
  expect(direct.length).toBeGreaterThan(12);
  expect(direct).toEqual(elapsedFrame);
  expect(direct).toEqual(shape(ProjectSchema.parse(JSON.parse(JSON.stringify(placed.project))), when, true));

  const editor = new EditorProjectStore();
  editor.open('particle-project', placed.project);
  editor.editProject(project => setParticleEmitter(project, IDS.shot, { layerId: placed.layer.id,
    emitter: { ...definition, count: 36, seed: 98 },
  }).project, 'Change the particle seed and count');
  const changed = editor.getSnapshot()!.project;
  expect(changed.shots[0]?.layers).toHaveLength(1);
  expect(shape(changed, when, false)).not.toEqual(direct);
  expect(editor.undo()).toBe(true);
  expect(shape(editor.getSnapshot()!.project, when, false)).toEqual(direct);
  expect(shape(placed.project, 5700, true)).toEqual([]);
});

it('expires each particle at its exact lifetime; burst, continuous drain and immediate cutoff are bounded', () => {
  const burst = { ...DEFAULT_PARTICLE_EMITTER, startMs: 200, delayMs: 100, lifetimeMs: 200,
    lifetimeVariation: 0, durationMs: 40, count: 6 };
  expect(sampleParticleEmitter(burst, 299)).toEqual([]);
  expect(sampleParticleEmitter(burst, 300)).toHaveLength(6);
  expect(sampleParticleEmitter(burst, 499).every(sprite => sprite.ageMs === 199)).toBe(true);
  expect(sampleParticleEmitter(burst, 500)).toEqual([]);
  expect(sampleParticleEmitter({ ...burst, end: 'cut' }, 340)).toEqual([]);
  const continuous = { ...burst, mode: 'continuous' as const, startMs: 0, delayMs: 0, frequency: 10, durationMs: 400, lifetimeMs: 250 };
  expect(sampleParticleEmitter(continuous, 400).map(row => row.ageMs)).toEqual([
    ...Array(6).fill(200), ...Array(6).fill(100),
  ]);
  expect(sampleParticleEmitter(continuous, 550)).toEqual([]);
  expect(ParticleEmitterSchema.safeParse({ ...continuous, durationMs: 9000, count: 256, frequency: 60 }).success).toBe(false);
});

it('emits the exact integral crossing before a zero-frequency gap without a duplicate on restart', () => {
  const stopped = ParticleEmitterSchema.parse({ ...DEFAULT_PARTICLE_EMITTER, mode: 'continuous', startMs: 0, delayMs: 0,
    count: 1, durationMs: 1500, lifetimeMs: 1800, lifetimeVariation: 0,
    frequencyKeys: [{ time: 0, value: 10, interpolation: 'step' }, { time: 100, value: 0, interpolation: 'step' }] });
  expect(sampleParticleEmitter(stopped, 99)).toEqual([]);
  expect(sampleParticleEmitter(stopped, 500).map(row => row.birthMs)).toEqual([expect.closeTo(100, 6)]);
  const resumed = ParticleEmitterSchema.parse({ ...stopped, frequencyKeys: [
    ...stopped.frequencyKeys!, { time: 1000, value: 10, interpolation: 'step' },
  ] });
  expect(sampleParticleEmitter(resumed, 1100).map(row => row.birthMs)).toEqual([expect.closeTo(100, 6), expect.closeTo(1100, 6)]);
  expect(sampleParticleEmitter(resumed, 1500).some(row => row.birthMs >= 1499.99)).toBe(false);
});

it('leaves world particles at the moving target birth point and lets local particles follow the current target', async () => {
  const { sampleAttachedParticles } = await import('../../src/domain/particle-attachment');
  const { setEffectMarker } = await import('../../src/domain/services/EffectCueService');
  const raw = buildProject();
  const shot = raw.shots[0]!;
  const moving = ProjectSchema.parse({ ...raw, shots: [{ ...shot, layers: shot.layers.map(layer => layer.id === IDS.layerChar ? { ...layer, x: 500, y: 600 } : layer),
    timelineEvents: [{ id: '11111111-1111-4111-8111-111111111123', type: 'move', layerId: IDS.layerChar, startMs: 0, endMs: 1600,
      from: { x: 500, y: 600 }, to: { x: 900, y: 600 }, easing: 'linear' }],
  }] });
  const marked = setEffectMarker(moving, IDS.shot, { name: 'At wrist', timeMs: 400 });
  const base = { ...DEFAULT_PARTICLE_EMITTER, lifetimeMs: 1800, lifetimeVariation: 0, speed: 0, count: 1,
    driver: { kind: 'marker' as const, id: marked.marker.id }, anchor: { layerId: IDS.layerChar, target: { kind: 'object' as const }, offset: { x: 20, y: 0 } },
  };
  const placed = setParticleEmitter(marked.project, IDS.shot, { assetId: IDS.assetBg, emitter: { ...base, space: 'world' } });
  const reference = placed.layer;
  const firstShot = placed.project.shots[0]!;
  const time = 1000;
  const sample = (project: typeof raw) => {
    const shot = project.shots[0]!;
    const evaluated = evaluateShotAtTime(shot, time, project).layers.find(row => row.id === reference.id)!;
    const layer = shot.layers.find(row => row.id === reference.id)!;
    return sampleAttachedParticles(project, shot, layer, evaluated, time)[0];
  };
  const before = sample(placed.project)!;
  expect(before.ageMs).toBe(600);
  expect(before.x + reference.x).toBeCloseTo(610);
  const local = setParticleEmitter(placed.project, IDS.shot, { layerId: reference.id, emitter: { ...base, space: 'local' } });
  expect(sample(local.project)!.x + reference.x).toBeCloseTo(760);
  expect(sample(ProjectSchema.parse(JSON.parse(JSON.stringify(placed.project))))).toEqual(before);
  expect(firstShot.layers.filter(layer => layer.particleEmitter)).toHaveLength(1);
});

it('integrates frequency keys and applies shapes, rotation, fade, and texture progress without needing previous frames', async () => {
  const { applyParticleTextures, particleTextures } = await import('../../src/domain/particle-attachment');
  const emitter = ParticleEmitterSchema.parse({ ...DEFAULT_PARTICLE_EMITTER, mode: 'continuous', count: 2,
    durationMs: 1400, lifetimeMs: 800, lifetimeVariation: 0, gravity: 100, acceleration: 90, drag: 0.8,
    frequencyKeys: [{ time: 0, value: 0, interpolation: 'step' }, { time: 400, value: 10, interpolation: 'linear' }],
    shape: { kind: 'line', from: { x: -40, y: 0 }, to: { x: 40, y: 0 } },
    spin: 45, opacityKeys: [{ time: 0, value: 1 }, { time: 1, value: 0 }],
    colorKeys: [{ time: 0, color: '#ffffff' }, { time: 1, color: '#ff0000' }],
    appearance: { kind: 'sequence', assetIds: [IDS.assetBg, IDS.assetChar2], fps: 10, playback: 'loop' },
  });
  expect(sampleParticleEmitter(emitter, 480)).toEqual([]);
  expect(sampleParticleEmitter(emitter, 550).map(row => row.birthMs)).toEqual([expect.closeTo(500, 4), expect.closeTo(500, 4)]);
  const direct = sampleParticleEmitter(emitter, 1000);
  for (const time of [4, 20, 60, 500, 550, 999, 1500]) sampleParticleEmitter(emitter, time);
  expect(sampleParticleEmitter(emitter, 1000)).toEqual(direct);
  expect(direct[0]).toMatchObject({ opacity: expect.any(Number), rotationDeg: expect.any(Number), color: expect.stringMatching(/^#ff/) });
  const selected = applyParticleTextures(direct, particleTextures(buildProject(), emitter), true);
  expect(new Set(selected.map(row => row.assetId))).toEqual(new Set([IDS.assetBg, IDS.assetChar2]));
});

it('follows an actual authored wrist bone in local space and leaves world smoke at the original wrist pose', async () => {
  const { buildBoneFixture, withBones } = await import('../helpers/boneTreeFixtures');
  const { CharacterBoneService } = await import('../../src/domain/services/CharacterBoneService');
  const { sampleAttachedParticles } = await import('../../src/domain/particle-attachment');
  const { captureCharacterPartAnimationBasis } = await import('../../src/domain/character-part-animation');
  const fixture = buildBoneFixture(3);
  const shoulder = 'c1230000-1111-4111-8111-111111111100', wrist = 'c1230000-1111-4111-8111-111111111101';
  const rigged = withBones(fixture.project, fixture.characterId, [
    { id: shoulder, parentBoneId: null, restLocal: { x: 320, y: 320, rotationDeg: 0 }, partId: fixture.partIds[0] },
    { id: wrist, parentBoneId: shoulder, restLocal: { x: 95, y: 0, rotationDeg: 0 }, partId: fixture.partIds[1] },
  ]);
  const edited = new CharacterBoneService().applyBonePose(rigged,
    { shotId: fixture.shotId, layerId: fixture.layerId, boneId: shoulder, timeMs: 1000, autoKey: true },
    { 'transform.rotationDeg': 70, 'transform.offsetY': 25 });
  const emitter = { ...DEFAULT_PARTICLE_EMITTER, startMs: 0, count: 1, speed: 0, lifetimeMs: 2200, lifetimeVariation: 0,
    anchor: { layerId: fixture.layerId, target: { kind: 'bone' as const, boneId: wrist } } };
  const local = setParticleEmitter(edited, fixture.shotId, { assetId: IDS.assetBg, emitter: { ...emitter, space: 'local' } });
  const world = setParticleEmitter(local.project, fixture.shotId, { layerId: local.layer.id, emitter: { ...emitter, space: 'world' } });
  const get = (project: typeof edited, when: number, formal: boolean) => {
    const shot = project.shots[0]!;
    const view = formal ? evaluateExportShotAtTime(project, shot, when) : evaluateShotAtTime(shot, when, project);
    const source = shot.layers.find(row => row.id === local.layer.id)!;
    const evaluated = view.layers.find(row => row.id === source.id)!;
    return sampleAttachedParticles(project, shot, source, evaluated, when)[0]!;
  };
  const atBirth = get(world.project, 0, false);
  const worldAtUse = get(world.project, 1000, true);
  const localAtUse = get(local.project, 1000, true);
  expect(worldAtUse.x).toBeCloseTo(atBirth.x);
  expect(worldAtUse.y).toBeCloseTo(atBirth.y);
  expect(Math.hypot(localAtUse.x - atBirth.x, localAtUse.y - atBirth.y)).toBeGreaterThan(30);
  expect(get(ProjectSchema.parse(JSON.parse(JSON.stringify(local.project))), 1000, false)).toEqual(localAtUse);
  const actor = edited.characters.find(row => row.id === fixture.characterId);
  if (actor?.mode !== 'adaptive-parts') throw new Error('missing rig');
  const fixed = captureCharacterPartAnimationBasis(edited, actor, fixture.layerId).adaptiveBasis.fixedCharacterCenter;
  expect(Number.isFinite(fixed.x)).toBe(true);
});
