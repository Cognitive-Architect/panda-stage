import { expect, it } from 'vitest';
import { ProjectSchema } from '../../src/domain/models/project';
import { DEFAULT_PARTICLE_EMITTER, ParticleEmitterSchema } from '../../src/domain/models/particleEmitter';
import { sampleParticleEmitter } from '../../src/domain/particle-emitter';
import { setParticleEmitter } from '../../src/domain/services/ParticleEmitterService';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { evaluateShotAtTime } from '../../src/domain/evaluate-shot-at-time';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { buildStageRenderModel } from '../../src/shared/stage/render-model';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject, IDS } from './domain/testProject';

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
