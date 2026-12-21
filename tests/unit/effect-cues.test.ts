import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { evaluateShotAtTime } from '../../src/domain/evaluate-shot-at-time';
import { ProjectSchema, type Project } from '../../src/domain/models/project';
import { bindEffectCue, effectDrivers, generateLinkedBurst, setEffectMarker, setFootContactMarker, unbindEffectCue, setEffectCueAudioTiming } from '../../src/domain/services/EffectCueService';
import { planEffectCueRetime } from '../../src/domain/services/EffectCueRetimeService';
import { TimelineEventBatchService } from '../../src/domain/services/TimelineEventBatchService';
import { LayerService } from '../../src/domain/services/LayerService';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { EditorProjectStore, editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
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

it('previews a catch at an absolute time, then moves the existing prop and impact while keeping locked and unrelated sounds', () => {
  const fixture = makeFixture();
  const before = fixture.project.shots[0]!;
  const fixed = randomUUID(), unlinked = randomUUID();
  const source = ProjectSchema.parse({ ...fixture.project, shots: [{ ...before,
    audioClips: [...before.audioClips, { ...before.audioClips[0]!, id: fixed, name: '固定笑点', startMs: 620, endMs: 760 },
      { ...before.audioClips[0]!, id: unlinked, name: '布景声音', startMs: 170, endMs: 320 }],
  }] });
  const bound = bindEffectCue(source, IDS.shot, { name: '接住鸡腿', driver: { kind: 'event', id: fixture.actorMotion, edge: 'end' },
    layerIds: [IDS.layerAsset], eventIds: [fixture.legacyFlash], audioClipIds: [fixture.sound, fixed], lockedAudioClipIds: [fixed] });
  editorProjectStore.open('catch-cue-test', bound.project);
  const sessionId = randomUUID();
  const execute = (command: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    requestId: randomUUID(), sessionId, appVersion: '0.1.0', deadlineMs: Date.now() + 5000, command,
  }), () => false);
  try {
    const state = execute({ name: 'state' });
    if (!state.ok) throw new Error(state.message);
    const snapshot = editorProjectStore.getSnapshot()!;
    const request = { session: state.data.session, expectedRevision: snapshot.revision,
      shotId: IDS.shot, cueId: bound.cue.id, targetTimeMs: frameTimeMs(18) };
    const delta = frameTimeMs(18) - frameTimeMs(16);
    const preview = execute({ name: 'effects.retime.plan', ...request });
    expect(preview).toMatchObject({ ok: true, data: { changed: false, wouldChange: true, fromMs: frameTimeMs(16), toMs: frameTimeMs(18), conflicts: [],
      following: [
        { kind: 'layer', id: IDS.layerAsset },
        { kind: 'event', id: fixture.legacyFlash },
        { kind: 'audio', id: fixture.sound, beforeMs: fixture.at, afterMs: fixture.at + delta },
      ], fixed: [{ kind: 'audio', id: fixed, beforeMs: 620, afterMs: 620 }],
    } });
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    for (const action of ['plan', 'apply']) {
      // This end time cannot accommodate the original action duration.
      const blocked = execute({ ...request, name: 'effects.retime.' + action, targetTimeMs: 1 });
      if (action === 'plan') expect(blocked).toMatchObject({ ok: true, data: { changed: false, wouldChange: false, conflicts: [expect.any(String)] } });
      else expect(blocked).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
    }
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    expect(execute({ name: 'effects.retime.apply', ...request })).toMatchObject({ ok: true, data: { changed: true } });
    expect(execute({ name: 'effects.retime.apply', ...request })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    const changed = editorProjectStore.getSnapshot()!.project;
    const after = changed.shots[0]!;
    expect(after.timelineEvents.find(row => row.id === fixture.actorMotion)).toMatchObject({ endMs: request.targetTimeMs });
    expect(after.layers.map(row => row.id)).toEqual(before.layers.map(row => row.id));
    expect(after.timelineEvents.map(row => row.id).sort()).toEqual(before.timelineEvents.map(row => row.id).sort());
    expect(after.audioClips).toMatchObject([{ id: fixture.sound, startMs: fixture.at + delta }, { id: fixed, startMs: 620 }, { id: unlinked, startMs: 170 }]);
    expect(after.effectCues?.[0]?.lastDriverMs).toBe(request.targetTimeMs);
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project).toEqual(bound.project);
    expect(editorProjectStore.redo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project).toEqual(changed);
  } finally { editorProjectStore.clear(); }
});

it('plans linked moves as one final native channel layout and refuses collision with a fixed move', () => {
  const fixture = makeFixture();
  const original = fixture.project.shots[0]!;
  const driver = original.timelineEvents.find(event => event.id === fixture.actorMotion)!;
  if (driver.type !== 'move') throw new Error('Expected action fixture.');
  const followerId = randomUUID(), unrelatedId = randomUUID();
  const source = ProjectSchema.parse({ ...fixture.project, shots: [{ ...original,
    timelineEvents: [...original.timelineEvents, { ...driver, id: followerId, startMs: 670, endMs: 788 },
      { ...driver, id: unrelatedId, startMs: 830, endMs: 920 }],
  }] });
  const { project, cue } = bindEffectCue(source, IDS.shot, { name: '连续接住',
    driver: { kind: 'event', id: driver.id, edge: 'end' }, layerIds: [], eventIds: [followerId], audioClipIds: [] });
  const safe = planEffectCueRetime(project, IDS.shot, cue.id, driver.endMs + 40);
  // The driver's final interval overlaps the follower's old interval, not the
  // follower's final interval. An intermediate driver-only edit is incorrect.
  expect(safe.receipt).toMatchObject({ changed: true, conflicts: [], following: [
    { id: followerId, beforeMs: 670, afterMs: 710 },
  ] });
  expect(safe.project.shots[0]!.timelineEvents.find(event => event.id === unrelatedId)).toMatchObject({ startMs: 830, endMs: 920 });
  const blocked = planEffectCueRetime(project, IDS.shot, cue.id, driver.endMs + 83);
  expect(blocked.receipt).toMatchObject({ changed: false, conflicts: [expect.stringContaining('重叠')] });
  expect(blocked.project).toBe(project);
});

it('keeps the chosen reaction and per-clip policies together from planned preview through rehearsal adoption and reopen', () => {
  const fixture = makeFixture();
  const shot = fixture.project.shots[0]!;
  const [follow, fixed, detached, foot] = Array.from({ length: 4 }, () => randomUUID());
  const action = shot.timelineEvents.find(row => row.id === fixture.actorMotion)!;
  const cueTime = frameTimeMs(100), nextTime = frameTimeMs(102), early = frameTimeMs(99), earlyNext = frameTimeMs(101);
  const clip = shot.audioClips[0]!;
  const root = ProjectSchema.parse({ ...fixture.project, shots: [{ ...shot, name: '五湖转身', durationMs: 8000,
    timelineEvents: [{ ...action, startMs: cueTime, endMs: frameTimeMs(105) }],
    audioClips: [follow, fixed, detached, foot].map(id =>
      ({ ...clip, id, name: '同名声', startMs: early, endMs: early + 100, offsetMs: 19 })),
  }] });
  const step = setFootContactMarker(root, shot.id, { layerId: IDS.layerChar, side: 'right', occurrence: 1, phase: 'landing',
    origin: 'manual', source: { version: '本地脚步测试', fps: 24, frame: 110 }, frame: 110, range: { first: 108, last: 115 } });
  const landed = bindEffectCue(step.project, shot.id, { name: '落脚', driver: { kind: 'marker', id: step.marker.id },
    layerIds: [], eventIds: [], audioClipIds: [foot!] });
  const bound = bindEffectCue(landed.project, shot.id, { name: '五湖缩脖子', driver: { kind: 'event', id: action.id, edge: 'start' },
    layerIds: [], eventIds: [], audioClipIds: [follow!, fixed!, detached!], lockedAudioClipIds: [follow!] });
  // Another Shot may have identical titles but it is still a different native address.
  const alternateShot = { ...bound.project.shots[0]!, id: randomUUID() };
  const start = ProjectSchema.parse({ ...bound.project, shots: [...bound.project.shots, alternateShot] });
  const audioPolicy = [{ clipId: follow!, mode: 'follow' as const }, { clipId: fixed!, mode: 'lock' as const },
    { clipId: detached!, mode: 'detach' as const }];
  editorProjectStore.open('cue-policies.pandastage', start);
  try {
    const snapshot = editorProjectStore.getSnapshot()!;
    const session = { sessionId: randomUUID(), projectId: start.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    let shown: Project | undefined;
    const run = (command: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      requestId: randomUUID(), sessionId: session.sessionId, deadlineMs: Date.now() + 5000, appVersion: 'test', command: { session, ...command },
    }), candidate => { shown = candidate; return true; });
    const demand = { shotId: shot.id, cueId: bound.cue.id, targetTimeMs: nextTime, audioPolicy, expectedRevision: snapshot.revision };
    expect(run({ name: 'effects.retime.plan', ...demand, previewInEditor: true })).toMatchObject({
      ok: true, data: { wouldChange: true, previewed: true, audioDecisions: [
        { clipId: follow, mode: 'follow', beforeMs: early, afterMs: earlyNext, beforeOffsetMs: early - cueTime, afterOffsetMs: early - cueTime },
        { clipId: fixed, mode: 'lock', beforeMs: early, afterMs: early },
        { clipId: detached, mode: 'detach', beforeMs: early, afterMs: early, afterOffsetMs: null },
      ] },
    });
    const expected = shown!;
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    for (const change of [{ targetTimeMs: 7900 }, { audioPolicy: [{ clipId: foot!, mode: 'detach' }] }]) {
      expect(run({ name: 'effects.retime.apply', ...demand, ...change })).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
      expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    }
    const rehearsal = (entry: object) => run({ name: 'rehearsal', action: entry });
    const candidateSet = rehearsal({ kind: 'start', expectedRevision: snapshot.revision, goal: '只移选定缩脖子',
      shotIds: [shot.id], variants: [{ label: '同一接点三种声音决定', operations: [
        { name: 'effects.retime', shotId: shot.id, cueId: bound.cue.id, targetTimeMs: nextTime, audioPolicy },
      ] }] });
    if (!candidateSet.ok) throw new Error(candidateSet.message);
    const { setId, candidates } = candidateSet.data;
    const [candidate] = candidates as { id: string; paths: { field?: string }[][] }[];
    if (!candidate) throw new Error('Expected a native rehearsal candidate.');
    const { id: candidateId, paths } = candidate;
    const address = { setId, candidateId };
    expect(candidateSet.data).toMatchObject({ candidates: [{ linkedSoundChanges: [{ clipId: follow, beforeMs: early, afterMs: earlyNext }],
      fixedSoundTimings: [{ clipId: fixed, atMs: early }] }] });
    expect(rehearsal({ kind: 'combine', setId, label: '只摘动作会漏掉声音决定',
      picks: [{ candidateId, paths: paths.filter(path => path[2]?.field === 'timelineEvents') }] }))
      .toMatchObject({ ok: true, data: { status: 'conflict' } });
    expect(rehearsal({ kind: 'preview', ...address, shotId: shot.id })).toMatchObject({ ok: true });
    expect(shown!.shots).toEqual(expected.shots);
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    expect(rehearsal({ kind: 'confirm', ...address, expectedRevision: snapshot.revision }))
      .toMatchObject({ ok: true, data: { changed: true } });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    const after = editorProjectStore.getSnapshot()!.project;
    expect(after.shots[1]).toEqual(alternateShot);
    expect(after.shots[0]!.timelineMarkers).toEqual(start.shots[0]!.timelineMarkers);
    expect(after.shots[0]!.audioClips.map(row => [row.id, row.startMs, row.offsetMs]))
      .toEqual([[follow, earlyNext, 19], [fixed, early, 19], [detached, early, 19], [foot, early, 19]]);
    expect(after.shots[0]!.effectCues?.find(row => row.id === bound.cue.id)).toMatchObject({
      lastDriverMs: nextTime, lockedAudioClipIds: [fixed], audioClipIds: [follow, fixed],
    });
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(start.shots);
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(after)));
    const again = planEffectCueRetime(reopened, shot.id, bound.cue.id, frameTimeMs(104));
    expect(again.receipt.changed).toBe(true);
    expect(again.project.shots[0]!.audioClips.map(row => row.startMs))
      .toEqual([earlyNext + frameTimeMs(104) - nextTime, early, early, early]);
  } finally { editorProjectStore.clear(); }
});

it('moves a cue and detaches its only sound without deleting the sound or leaving a phantom relationship', () => {
  const fixture = makeFixture();
  const { project, cue } = bindEffectCue(fixture.project, IDS.shot, { name: '只绑定一个音效',
    driver: { kind: 'event', id: fixture.actorMotion, edge: 'start' }, layerIds: [], eventIds: [], audioClipIds: [fixture.sound] });
  const plan = planEffectCueRetime(project, IDS.shot, cue.id, frameTimeMs(14), [{ clipId: fixture.sound, mode: 'detach' }]);
  expect(plan.receipt).toMatchObject({ changed: true, cueRetained: false,
    audioDecisions: [{ clipId: fixture.sound, mode: 'detach', afterMs: fixture.at, afterOffsetMs: null }] });
  expect(plan.project.shots[0]!.timelineEvents.find(row => row.id === fixture.actorMotion)?.startMs).toBe(frameTimeMs(14));
  expect(plan.project.shots[0]!.effectCues ?? []).toEqual([]);
  expect(plan.project.shots[0]!.audioClips).toEqual(project.shots[0]!.audioClips);
  const stale = { ...project, shots: project.shots.map(shot => ({ ...shot, effectCues: [{
    ...cue, audioClipIds: [...cue.audioClipIds, randomUUID()],
  }] })) };
  const refused = planEffectCueRetime(stale, IDS.shot, cue.id, frameTimeMs(14), [{ clipId: fixture.sound, mode: 'lock' }]);
  expect(refused.project).toBe(stale);
  expect(refused.receipt).toMatchObject({ changed: false, conflicts: [expect.stringContaining('已有失效目标')] });
});

it('does not rebase an unchanged explicit lock over a later follow edit, even after derive, combine, or resume', () => {
  const fixture = makeFixture();
  const { project, cue } = bindEffectCue(fixture.project, IDS.shot, { name: '已锁定的手调声',
    driver: { kind: 'event', id: fixture.actorMotion, edge: 'start' }, layerIds: [], eventIds: [],
    audioClipIds: [fixture.sound], lockedAudioClipIds: [fixture.sound] });
  editorProjectStore.open('cue-policy-rebase.pandastage', project);
  try {
    const snapshot = editorProjectStore.getSnapshot()!;
    const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    const run = (action: object, rehearsalDraft?: unknown) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      requestId: randomUUID(), sessionId: session.sessionId, deadlineMs: Date.now() + 5000, appVersion: 'test', rehearsalDraft,
      command: { name: 'rehearsal', session, action },
    }), () => true);
    const data = (action: object, draft?: unknown) => {
      const result = run(action, draft);
      if (!result.ok) throw new Error(result.message);
      return result.data;
    };
    const stage = data({ kind: 'start', expectedRevision: snapshot.revision, goal: '保持这段声音固定',
      shotIds: [IDS.shot], variants: [{ label: '确认已有锁定', operations: [{
        name: 'effects.retime', cueId: cue.id, shotId: IDS.shot, targetTimeMs: frameTimeMs(14),
        audioPolicy: [{ clipId: fixture.sound, mode: 'lock' }],
      }] }] });
    const setId = stage.setId;
    const [original] = stage.candidates as { id: string; paths: unknown[] }[];
    const address = { setId, candidateId: original!.id };
    expect(data({ ...address, kind: 'preview', shotId: IDS.shot }).status).toBe('previewed');
    const derived = data({ ...address, kind: 'derive', variant: { label: '派生',
      operations: [{ name: 'shot.rename', shotId: IDS.shot, title: '派生标题' }] } }).candidate as { id: string };
    const combined = data({ kind: 'combine', setId, label: '整组承接',
      picks: [{ candidateId: original!.id, paths: original!.paths }] }).candidate as { id: string };
    const draftId = randomUUID();
    const retained = data({ ...address, kind: 'retain', draftId, expectedRevision: snapshot.revision });
    expect(retained.retainedDraft).toMatchObject({ retimeBaseline: [{ shotId: IDS.shot, digest: expect.any(String) }] });

    editorProjectStore.editProject(live => setEffectCueAudioTiming(live, IDS.shot, cue.id, fixture.sound, 'follow'));
    const current = editorProjectStore.getSnapshot()!;
    const resumed = data({ kind: 'resume', draftId, expectedRevision: current.revision }, retained.retainedDraft);
    expect(resumed.status).toBe('resumed');
    for (const target of [address, { setId, candidateId: derived.id }, { setId, candidateId: combined.id },
      { setId: resumed.setId, candidateId: (resumed.candidate as { id: string }).id }]) {
      expect(data({ ...target, kind: 'confirm', expectedRevision: current.revision }))
        .toMatchObject({ status: 'conflict', message: expect.stringContaining('声音关系已变') });
    }
    expect(editorProjectStore.getSnapshot()).toBe(current);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  } finally { editorProjectStore.clear(); }
});
