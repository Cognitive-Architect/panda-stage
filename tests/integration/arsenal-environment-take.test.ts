import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { ProjectSchema } from '../../src/domain/models/project';
import { DEFAULT_PARTICLE_EMITTER } from '../../src/domain/models/particleEmitter';
import { setAdjustmentLayer } from '../../src/domain/services/AdjustmentLayerService';
import { setParticleEmitter } from '../../src/domain/services/ParticleEmitterService';
import { AudioClipService } from '../../src/domain/services/AudioClipService';
import { editShotTake } from '../../src/domain/services/ShotTakeService';
import { prepareShotCamera, setShotCameraKey } from '../../src/domain/shot-camera';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { buildStageRenderModel } from '../../src/shared/stage/render-model';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { ProjectService } from '../../src/main/services/ProjectService';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { buildProject, IDS } from '../unit/domain/testProject';

// A real local PCM fixture, not an original production recording or a creative
// quality claim. The test checks independent native audio-cue ownership only.
function wavFixture() {
  const samples = 8000, dataSize = samples * 2, wav = Buffer.alloc(44 + dataSize);
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + dataSize, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(samples, 24); wav.writeUInt32LE(samples * 2, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(dataSize, 40);
  return wav;
}

it('reuses native takes, lighting, particle weather and standalone audio across real saved environment variations', async () => {
  const parent = await mkdtemp(path.join(tmpdir(), 'arsenal-environment-'));
  const root = path.join(parent, 'tavern.pandastage');
  const projects = new ProjectService(), editor = new EditorProjectStore();
  try {
    const { project: created } = await projects.create(root, { name: 'Environment fixture' });
    const base = buildProject();
    const images = await Promise.all(base.assets.map(async (asset, index) => {
      if (asset.kind !== 'image') throw Error('Expected fixture image');
      const data = new Uint8Array(8 * 8 * 4).fill(255 - index * 20);
      const png = encodeRgbaPng({ width: 8, height: 8, data });
      const relativePath = `assets/original-${index}.png`;
      await writeFile(path.join(root, relativePath), png);
      return { ...asset, width: 8, height: 8, relativePath, sha256: createHash('sha256').update(png).digest('hex') };
    }));
    const wav = wavFixture(), audioId = randomUUID(), relativePath = 'assets/rain-fixture.wav';
    await writeFile(path.join(root, relativePath), wav);
    const project = setShotCameraKey(ProjectSchema.parse({ ...base, id: created.id, assets: [...images,
      { id: audioId, kind: 'audio', name: 'Rain cue fixture', relativePath, mimeType: 'audio/wav', durationMs: 1000,
        usage: 'sfx', keywords: [], sha256: createHash('sha256').update(wav).digest('hex') }],
    }), IDS.shot, 0, { centerX: 890, centerY: 510, zoom: 1.1, rotationDeg: 2 });
    const saved = (await projects.save(root, project)).project;
    const baseline = saved.shots[0]!;
    const baselineCamera = prepareShotCamera(saved, baseline, 'static')(500);
    expect(baselineCamera?.zoom).toBeCloseTo(1.1);
    editor.open(root, saved);
    const current = () => editor.getSnapshot()!.project;
    editor.editProject(p => editShotTake(p, IDS.shot, { kind: 'fork', name: '雨夜' }));
    const views = current().shotTakes![0]!;
    const night = views.activeId, day = views.takes.find(row => row.id !== night)!.id;
    editor.editProject(p => setAdjustmentLayer(p, IDS.shot, { title: 'Night grade', adjustment: { enabled: true, scope: { kind: 'below' } },
      effectStack: [{ id: randomUUID(), enabled: true, settings: { kind: 'grade', hue: 210, brightness: .72, contrast: 1, saturation: .65 } }],
    }).project);
    editor.editProject(p => setParticleEmitter(p, IDS.shot, { name: 'Rain streaks', position: { x: 980, y: 100 }, emitter: {
      ...DEFAULT_PARTICLE_EMITTER, appearance: { kind: 'streak', color: '#aaccff' }, directionDeg: 90, speed: 350,
    } }).project);
    const audio = new AudioClipService();
    editor.editProject(p => audio.create(p, { shotId: IDS.shot, assetId: audioId, role: 'sfx', startMs: 0, endMs: 1000, name: 'Rain ambience' }));
    const staged = current(), changed = staged.shots[0]!;
    const grade = changed.layers.find(layer => layer.adjustment)!, rain = changed.layers.find(layer => layer.particleEmitter)!;
    const clip = changed.audioClips[0]!;
    expect(changed.layers.filter(layer => baseline.layers.some(original => original.id === layer.id))).toEqual(baseline.layers);
    expect(changed.camera).toEqual(baseline.camera);
    expect(prepareShotCamera(staged, changed, 'static')(500)).toEqual(baselineCamera);
    const stage = (p: typeof project) => buildStageRenderModel(p, evaluateExportShotAtTime(p, p.shots[0]!, 250),
      Object.fromEntries(p.assets.map(asset => [asset.id, asset.relativePath])));
    expect(stage(staged).layers.find(layer => layer.id === rain.id)?.parts[0]?.particleBatch?.appearance).toEqual({ kind: 'streak', color: '#aaccff' });
    expect(stage(staged).layers.find(layer => layer.id === IDS.layerBg)?.visual?.adjustedEffects?.length).toBeGreaterThan(0);
    await projects.save(root, staged);
    editor.open(root, (await new ProjectService().openReadOnly(root)).project);
    editor.editProject(p => editShotTake(p, IDS.shot, { kind: 'switch', takeId: day }));
    expect(current().shots[0]).toEqual(baseline);
    editor.editProject(p => editShotTake(p, IDS.shot, { kind: 'switch', takeId: night }));
    expect(current().shots[0]).toEqual(changed);
    editor.editProject(p => audio.setMuted(p, { shotId: IDS.shot, clipId: clip.id, muted: true }));
    expect(current().shots[0]!.layers).toEqual(changed.layers);
    expect(current().shots[0]!.audioClips[0]!.muted).toBe(true);
    editor.editProject(p => setAdjustmentLayer(p, IDS.shot, { layerId: grade.id, adjustment: { ...grade.adjustment!, enabled: false } }).project);
    expect(current().shots[0]!.layers.find(layer => layer.id === rain.id)).toEqual(rain);
    expect(current().shots[0]!.audioClips[0]!.muted).toBe(true);
    expect(stage(current()).layers.find(layer => layer.id === IDS.layerBg)?.visual?.adjustedEffects).toBeUndefined();
    expect(stage(current()).layers.find(layer => layer.id === rain.id)?.parts[0]?.particleBatch?.appearance).toEqual({ kind: 'streak', color: '#aaccff' });
    const final = (await projects.save(root, current())).project;
    const reopened = (await new ProjectService().openReadOnly(root)).project;
    expect(reopened).toEqual(final);
    expect(editShotTake(reopened, IDS.shot, { kind: 'switch', takeId: day }).shots[0]).toEqual(baseline);
    for (const asset of [...images, { relativePath, sha256: createHash('sha256').update(wav).digest('hex') }]) {
      expect(createHash('sha256').update(await readFile(path.join(root, asset.relativePath))).digest('hex')).toBe(asset.sha256);
    }
  } finally { editor.clear(); await rm(parent, { recursive: true, force: true }); }
});
