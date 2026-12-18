import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { evaluateShotAtTime } from '../../src/domain/evaluate-shot-at-time';
import { ProjectSchema, type Project } from '../../src/domain/models/project';
import { bindEffectCue, effectDrivers, generateLinkedBurst, setEffectMarker, setFootContactMarker, unbindEffectCue, setEffectCueAudioTiming } from '../../src/domain/services/EffectCueService';
import { TimelineEventBatchService } from '../../src/domain/services/TimelineEventBatchService';
import { LayerService } from '../../src/domain/services/LayerService';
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


it('locks one landing sound without detaching, then resumes from its manual offset and can detach only that sound', () => {
  const fixture = makeFixture();
  const second = randomUUID();
  const sourceShot = fixture.project.shots[0]!;
  const base = ProjectSchema.parse({ ...fixture.project, shots: [{ ...sourceShot, audioClips: [
    sourceShot.audioClips[0]!, { ...sourceShot.audioClips[0]!, id: second, startMs: fixture.at + 15, endMs: fixture.at + 165 },
  ] }] });
  const contact = { layerId: IDS.layerChar, side: 'right' as const, occurrence: 2, phase: 'landing' as const,
    origin: 'manual' as const, source: { version: 'steps', frame: 12, fps: 24 }, frame: 12, range: { first: 10, last: 22 } };
  const placed = setFootContactMarker(base, IDS.shot, contact);
  const bound = bindEffectCue(placed.project, IDS.shot, { name: 'Landing',
    driver: { kind: 'marker', id: placed.marker.id }, layerIds: [], eventIds: [], audioClipIds: [fixture.sound, second] });
  const editor = new EditorProjectStore();
  editor.open('effect-footsteps', bound.project);
  const edit = (frame: number) => editor.editProject(project =>
    setFootContactMarker(project, IDS.shot, { ...contact, markerId: placed.marker.id, frame }).project);
  const starts = () => editor.getSnapshot()!.project.shots[0]!.audioClips.map(clip => clip.startMs);
  const timing = (change: Parameters<typeof setEffectCueAudioTiming>[4]) => editor.editProject(project =>
    setEffectCueAudioTiming(project, IDS.shot, bound.cue.id, second, change));
  timing('lock');
  edit(14);
  expect(starts()).toEqual([frameTimeMs(14), fixture.at + 15]);
  timing('follow');
  edit(16);
  expect(starts()).toEqual([frameTimeMs(16), fixture.at + 15 + frameTimeMs(16) - frameTimeMs(14)]);
  timing('detach');
  const detached = starts()[1];
  edit(18);
  expect(starts()).toEqual([frameTimeMs(18), detached]);
  expect(editor.getSnapshot()!.project.shots[0]!.effectCues?.[0]?.audioClipIds).toEqual([fixture.sound]);
  expect(editor.undo()).toBe(true);
  expect(starts()).toEqual([frameTimeMs(16), detached]);
});

it('moves a linked handoff through the same world-position compensation as a direct timeline move', () => {
  const fixture = makeFixture();
  const placed = setEffectMarker(fixture.project, IDS.shot, { name: 'Give prop', timeMs: fixture.at });
  const service = new LayerService();
  const parented = service.setParentKey(placed.project, IDS.shot, IDS.layerAsset, fixture.at, IDS.layerChar);
  const bound = bindEffectCue(parented, IDS.shot, { name: 'Handoff', driver: { kind: 'marker', id: placed.marker.id },
    layerIds: [], eventIds: [], audioClipIds: [], parentKeys: [{ layerId: IDS.layerAsset, timeMs: fixture.at }] });
  const editor = new EditorProjectStore();
  editor.open('effect-handoff', bound.project);
  const toTime = frameTimeMs(14);
  editor.editProject(project => setEffectMarker(project, IDS.shot, { ...placed.marker, timeMs: toTime }).project);
  const moved = editor.getSnapshot()!.project;
  const expected = service.moveParentKey(parented, IDS.shot, IDS.layerAsset, fixture.at, toTime);
  const key = (project: Project) => project.shots[0]!.layers.find(layer => layer.id === IDS.layerAsset)?.parentKeys?.[0];
  expect(key(moved)).toMatchObject({ timeMs: toTime, parentLayerId: IDS.layerChar });
  expect(key(moved)?.parentSpaceOffset).not.toEqual(key(parented)?.parentSpaceOffset);
  expect(key(moved)).toEqual(key(expected));
});
