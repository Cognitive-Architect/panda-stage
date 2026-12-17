import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { evaluateShotAtTime } from '../../src/domain/evaluate-shot-at-time';
import { ProjectSchema, type Project } from '../../src/domain/models/project';
import { bindEffectCue, effectDrivers, generateLinkedBurst, setEffectMarker, unbindEffectCue } from '../../src/domain/services/EffectCueService';
import { TimelineEventBatchService } from '../../src/domain/services/TimelineEventBatchService';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { buildProject, IDS } from './domain/testProject';

function makeFixture() {
  const original = buildProject();
  const actorMotion = randomUUID(), legacyFlash = randomUUID(), wave = randomUUID(), sound = randomUUID();
  const at = frameTimeMs(12);
  const project = ProjectSchema.parse({ ...original, assets: [...original.assets, { id: wave, name: 'Impact', kind: 'audio',
    mimeType: 'audio/wav', durationMs: 200, relativePath: 'sound.wav', sha256: 'b'.repeat(64) }],
    shots: original.shots.map(shot => ({ ...shot,
      timelineEvents: [{ id: actorMotion, type: 'move', layerId: IDS.layerChar, startMs: at, endMs: frameTimeMs(16),
        from: { x: 620, y: 600 }, to: { x: 670, y: 600 }, easing: 'linear' },
      { id: legacyFlash, type: 'visibility', layerId: IDS.layerAsset, startMs: 100, endMs: 100, visible: true }],
      audioClips: [{ id: sound, assetId: wave, name: 'Impact', startMs: at, endMs: at + 150, offsetMs: 0, volume: 1, role: 'sfx' }],
    })),
  });
  return { project, actorMotion, legacyFlash, sound, at };
}

it('moves native burst events, motion tracks and impact sound with a two-frame actor change and undoes the edit once', () => {
  const fixture = makeFixture();
  const editor = new EditorProjectStore();
  editor.open('effect-cue-test', fixture.project);
  const authored = editor.editProjectWithResult(project => {
    const linked = generateLinkedBurst(project, { shotId: IDS.shot, sourceLayerId: IDS.layerAsset, anchorLayerId: IDS.layerChar,
      driver: { kind: 'event', id: fixture.actorMotion, edge: 'start' }, radius: 70, durationFrames: 6,
      seed: 22, count: 4, shakeStrength: 12, audioClipIds: [fixture.sound] });
    return { project: linked.project, value: linked.cue };
  }, 'Generate and bind');
  const ids = new Set(authored.value.layerIds);
  expect(ids.size).toBe(4);
  const stage = authored.project.shots[0]!.layers.find(layer => ids.has(layer.id))!;
  expect(stage.shotMotion?.tracks[0]?.keys[1]?.timeMs).toBe(fixture.at);
  const shifted = frameTimeMs(14);
  const batch = new TimelineEventBatchService();
  editor.editProject(project => batch.apply(project, { shotId: IDS.shot, eventIds: [fixture.actorMotion],
    edit: { action: 'shift', deltaMs: shifted - fixture.at } }), 'Move actor two frames');
  const changed = editor.getSnapshot()!.project;
  const nextShot = changed.shots[0]!;
  expect(nextShot.effectCues?.[0]?.lastDriverMs).toBe(shifted);
  expect(nextShot.timelineEvents.find(row => row.id === fixture.legacyFlash)?.startMs).toBe(100);
  expect(nextShot.audioClips[0]).toMatchObject({ startMs: shifted, endMs: shifted + 150 });
  expect(nextShot.effectCues?.[0]?.cameraKeyTimes?.[0]).toBe(shifted);
  expect(nextShot.camera?.keys[1]?.timeMs).toBe(shifted);
  expect(nextShot.layers.find(layer => layer.id === stage.id)?.shotMotion?.tracks[0]?.keys[1]?.timeMs).toBe(shifted);
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(changed)));
  const readVisible = (project: Project, timeMs: number, formal: boolean) => (formal
    ? evaluateExportShotAtTime(project, project.shots[0]!, timeMs)
    : evaluateShotAtTime(project.shots[0]!, timeMs, project)).layers.filter(row => ids.has(row.id) && row.visible).length;
  expect(readVisible(reopened, fixture.at, false)).toBe(0);
  expect(readVisible(reopened, shifted, false)).toBe(4);
  expect(readVisible(reopened, shifted, true)).toBe(4);
  expect(editor.undo()).toBe(true);
  expect(editor.getSnapshot()!.project.shots[0]!.audioClips[0]?.startMs).toBe(fixture.at);
  editor.editProject(project => unbindEffectCue(project, IDS.shot, authored.value.id), 'Unlink');
  editor.editProject(project => batch.apply(project, { shotId: IDS.shot, eventIds: [fixture.actorMotion],
    edit: { action: 'shift', deltaMs: shifted - fixture.at } }), 'Move independent actor');
  expect(editor.getSnapshot()!.project.shots[0]!.audioClips[0]?.startMs).toBe(fixture.at);
});

it('does not attach newly authored camera keys to deleted shake bindings', () => {
  const fixture = makeFixture();
  const linked = generateLinkedBurst(fixture.project, { shotId: IDS.shot, sourceLayerId: IDS.layerAsset, anchorLayerId: IDS.layerChar,
    driver: { kind: 'event', id: fixture.actorMotion, edge: 'start' }, radius: 70, durationFrames: 6,
    seed: 22, count: 4, shakeStrength: 12, audioClipIds: [fixture.sound] });
  const editor = new EditorProjectStore();
  editor.open('effect-shake-test', linked.project);
  editor.editProject(project => ({ ...project, shots: project.shots.map(shot => ({ ...shot, camera: undefined })) }));
  expect(editor.getSnapshot()?.project.shots[0]?.effectCues?.[0]?.cameraKeyTimes).toBeUndefined();
  const manual = { mode: 'manual' as const, keys: [{ timeMs: fixture.at, centerX: 123, centerY: 456, zoom: 1,
    rotationDeg: 0, interpolationToNext: 'linear' as const }] };
  editor.editProject(project => ({ ...project, shots: project.shots.map(shot => ({ ...shot, camera: manual })) }));
  const shifted = frameTimeMs(14);
  editor.editProject(project => new TimelineEventBatchService().apply(project, { shotId: IDS.shot, eventIds: [fixture.actorMotion],
    edit: { action: 'shift', deltaMs: shifted - fixture.at } }));
  const shot = editor.getSnapshot()!.project.shots[0]!;
  expect(shot.camera).toEqual(manual);
  expect(shot.audioClips[0]?.startMs).toBe(shifted);
});

it('retimes a manually editable flash with a saved marker and refuses a recursive audio driver', () => {
  const fixture = makeFixture();
  const initial = setEffectMarker(fixture.project, IDS.shot, { name: 'Landing', timeMs: 100 });
  const bound = bindEffectCue(initial.project, IDS.shot, { name: 'Flash', driver: { kind: 'marker', id: initial.marker.id },
    layerIds: [], eventIds: [fixture.legacyFlash], audioClipIds: [] });
  expect(effectDrivers(bound.project.shots[0]!).map(row => row.driver.kind)).toContain('marker');
  const editor = new EditorProjectStore();
  editor.open('effect-marker-test', bound.project);
  editor.editProject(project => setEffectMarker(project, IDS.shot, { ...initial.marker, timeMs: 250 }).project);
  const shot = editor.getSnapshot()!.project.shots[0]!;
  expect(shot.timelineEvents.find(row => row.id === fixture.legacyFlash)?.startMs).toBe(250);
  expect(() => bindEffectCue(fixture.project, IDS.shot, { name: 'Cycle', driver: { kind: 'audio', id: fixture.sound, edge: 'start' },
    layerIds: [], eventIds: [], audioClipIds: [fixture.sound] })).toThrow(/循环/);
});
