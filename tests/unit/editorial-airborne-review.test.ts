import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ProjectService } from '../../src/main/services/ProjectService';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { createCharacterPartAnimationClip } from '../../src/domain/character-part-animation';
import { animationTargetIdentity } from '../../src/domain/models/animationCore';
import { ProjectSchema } from '../../src/domain/models/project';
import { editorialView } from '../../src/domain/selectors/editorialClock';
import { bindEffectCue } from '../../src/domain/services/EffectCueService';
import { planEffectCueRetime } from '../../src/domain/services/EffectCueRetimeService';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { EditorialReviewClueSchema, RehearsalAuditReportSchema } from '../../src/shared/rehearsal-observation-audit';
import { captureDirectorReviewLocations, directorReviewOccurrences, editorialDeformationAudit, editorialReviewPosition, editorialTechniqueSamples, liveDirectorKeyOccurrences, locateLiveEditorialReview, matchesLiveEditorialPreview, saveIntentionalAirborne, saveIntentionalDeformation } from '../../src/shared/rehearsal-editorial-observation';
import { rehearsalAuditReport } from '../../src/domain/services/rehearsalObservationAudit';
import { buildProject, IDS } from './domain/testProject';
import { adaptiveCharacterOf, buildBoneFixture, withBones, withClip } from '../helpers/boneTreeFixtures';

it('reports an authored airborne window only on the exact actor, event and occurrence, following native retime', async () => {
  const base = buildProject(), sequenceId = randomUUID(), opening = randomUUID(), repeated = randomUUID();
  const eventId = randomUUID(), otherActor = randomUUID(), wave = randomUUID(), call = randomUUID(), locked = randomUUID();
  const from = frameTimeMs(12), to = frameTimeMs(22);
  const project = ProjectSchema.parse({ ...base, editorialSequences: [{ id: sequenceId, name: '惊跳两次',
    occurrences: [opening, repeated].map(id => ({ id, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 2000 })) }],
    assets: [...base.assets, { id: wave, name: '声音', kind: 'audio', mimeType: 'audio/wav', durationMs: 1000, relativePath: 'shout.wav' }],
    shots: base.shots.map(shot => ({ ...shot, layers: [...shot.layers,
      { ...shot.layers.find(row => row.id === IDS.layerChar)!, id: otherActor, name: '同场角色', zIndex: 7 }],
      timelineEvents: [{ id: eventId, type: 'move', layerId: IDS.layerChar, startMs: from, endMs: from + 300,
        from: { x: 400, y: 300 }, to: { x: 600, y: 400 }, easing: 'linear' }],
      audioClips: [call, locked].map(id => ({
        id, assetId: wave, name: '同期声', role: 'sfx', startMs: from, endMs: from + 200, offsetMs: 0, volume: 1,
      })),
    })),
  });
  const bound = bindEffectCue(project, IDS.shot, { name: '惊跳', driver: { kind: 'event', id: eventId, edge: 'start' },
    audioClipIds: [call, locked], lockedAudioClipIds: [locked], eventIds: [], layerIds: [] });
  const editor = new EditorProjectStore();
  const folder = await mkdtemp(path.join(tmpdir(), 'airborne-declaration-'));
  const projects = new ProjectService();
  const opened = await projects.createAt(folder, '惊跳原生工程', { name: '惊跳原生工程' });
  editor.open(opened.projectRoot, { ...bound.project, id: opened.project.id });
  try {
    const frameStatus = (frame: number, layerId: string = IDS.layerChar, occurrenceId = opening) => {
      const clue = EditorialReviewClueSchema.parse({ occurrenceId, frame, category: 'timing', expectation: '角色故意腾空',
        note: '同段另一演员和落地仍需检查', layerId, source: { kind: 'timeline-event', id: eventId },
        technique: { kind: 'intentional-airborne', startOffsetMs: 0, endOffsetMs: 125 } });
      return editorialReviewPosition(editorialView(editor.getSnapshot()!.project, sequenceId), IDS.shot, clue);
    };
    expect(frameStatus(11)?.technique?.status).toBe('outside-window');
    expect(frameStatus(12)?.technique).toEqual({ kind: 'intentional-airborne', status: 'declared-in-window', sourceStartMs: 500, sourceEndMs: 625 });
    expect(frameStatus(15)?.technique?.status).toBe('outside-window'); // exact end, half-open
    expect(frameStatus(12, otherActor)?.technique?.status).toBe('unavailable');
    expect(frameStatus(60)).toBeUndefined(); // repeated source Shot is not the original occurrence
    expect(frameStatus(60, IDS.layerChar, repeated)?.technique?.status).toBe('declared-in-window');
    const declaration = EditorialReviewClueSchema.parse({ occurrenceId: opening, frame: 12, category: 'timing',
      expectation: '故意腾空', note: '只指定当前出镜与事件', layerId: IDS.layerChar, source: { kind: 'timeline-event', id: eventId },
      technique: { kind: 'intentional-airborne', startOffsetMs: 0, endOffsetMs: 125 } });
    const recorded = saveIntentionalAirborne(editor.getSnapshot()!.project, sequenceId, IDS.shot, declaration, null);
    editor.editProject(() => recorded, '保存明确腾空意图');
    const savedStatus = (frame: number, occurrenceId = opening, layerId: string = IDS.layerChar) =>
      editorialReviewPosition(editorialView(editor.getSnapshot()!.project, sequenceId), IDS.shot,
        { ...declaration, occurrenceId, layerId, frame, technique: undefined });
    expect(savedStatus(12)?.technique).toMatchObject({ recorded: true, status: 'declared-in-window' });
    const reviewedWindow = editorialTechniqueSamples(editorialView(editor.getSnapshot()!.project, sequenceId), IDS.shot,
      { ...declaration, technique: undefined }, [11, 12, 15, 60]);
    expect(reviewedWindow?.map(row => row.status)).toEqual(['outside-window', 'declared-in-window', 'outside-window', 'outside-occurrence']);
    expect(reviewedWindow?.[1]?.technique).toMatchObject({ recorded: true, reason: declaration.note });
    expect(reviewedWindow?.[3]?.technique).toBeUndefined();

    expect(savedStatus(60, repeated)?.technique).toBeUndefined();
    expect(savedStatus(12, opening, otherActor)?.technique).toBeUndefined();
    const plan = planEffectCueRetime(editor.getSnapshot()!.project, IDS.shot, bound.cue.id, to);
    expect(plan.receipt.changed).toBe(true);
    editor.editProject(() => plan.project, '移动十帧');
    expect(frameStatus(12)?.technique?.status).toBe('outside-window');
    expect(frameStatus(23)?.technique?.status).toBe('declared-in-window');
    expect(editor.getSnapshot()?.project.shots[0]?.audioClips).toMatchObject([{ id: call, startMs: to }, { id: locked, startMs: from }]);
    expect(savedStatus(12)?.technique?.status).toBe('outside-window');
    expect(savedStatus(23)?.technique).toMatchObject({ recorded: true, status: 'declared-in-window' });
    const saved = (await projects.save(opened.projectRoot, editor.getSnapshot()!.project)).project;
    expect(editor.undo()).toBe(true);
    expect(frameStatus(12)?.technique?.status).toBe('declared-in-window');
    expect(savedStatus(12)?.technique?.status).toBe('declared-in-window');
    expect(editor.undo()).toBe(true);
    expect(savedStatus(12)?.technique).toBeUndefined();
    editor.open(opened.projectRoot, (await projects.openReadOnly(opened.projectRoot)).project);
    expect(editor.getSnapshot()!.project).toEqual(saved);
    expect(savedStatus(23)?.technique).toMatchObject({ recorded: true, status: 'declared-in-window' });
    expect(savedStatus(26)?.technique?.status).toBe('outside-window');
    const missing = { ...saved, shots: saved.shots.map(shot => ({ ...shot, timelineEvents: shot.timelineEvents.filter(row => row.id !== eventId) })) };
    const check = { ...declaration, frame: 23, technique: undefined };
    expect(editorialReviewPosition(editorialView(missing, sequenceId), IDS.shot, check)?.technique)
      .toMatchObject({ recorded: true, status: 'unavailable' });
    const replacementCharacter = randomUUID();
    const changedActor = { ...saved, characters: [...saved.characters, { ...saved.characters[0]!, id: replacementCharacter }],
      shots: saved.shots.map(shot => ({ ...shot, layers: shot.layers.map(layer => layer.id === IDS.layerChar && layer.source.kind === 'character'
        ? { ...layer, source: { ...layer.source, characterId: replacementCharacter } } : layer) })) };
    expect(editorialReviewPosition(editorialView(changedActor, sequenceId), IDS.shot, check)?.technique)
      .toMatchObject({ recorded: true, status: 'unavailable' });
    const changedEvent = { ...saved, shots: saved.shots.map(shot => ({ ...shot, timelineEvents: shot.timelineEvents.map(event =>
      event.id === eventId && event.type === 'move' ? { ...event, to: { x: 900, y: 100 } } : event) })) };
    expect(editorialReviewPosition(editorialView(changedEvent, sequenceId), IDS.shot, check)?.technique)
      .toMatchObject({ recorded: true, status: 'unavailable' });
    const alternate = randomUUID();
    const changedTake = { ...saved, shotTakes: [{ shotId: IDS.shot, activeId: alternate,
      takes: [{ id: alternate, name: '新的演法', overrides: [] }] }] };
    expect(editorialReviewPosition(editorialView(changedTake, sequenceId), IDS.shot, check)?.technique)
      .toMatchObject({ recorded: true, status: 'unavailable' });
    expect(frameStatus(12)?.technique?.status).toBe('outside-window');
    expect(frameStatus(23)?.technique?.status).toBe('declared-in-window');
  } finally {
    editor.clear();
    await rm(folder, { recursive: true, force: true });
  }
});

it('previews the exact live repeated occurrence and refuses stale sequence, take and authored target', () => {
  const base = buildProject(), sequenceId = randomUUID(), opening = randomUUID(), repeated = randomUUID();
  const activeId = randomUUID(), takeId = randomUUID(), missingEvent = randomUUID();
  const project = ProjectSchema.parse({
    ...base, activeEditorialSequenceId: sequenceId,
    editorialSequences: [{ id: sequenceId, name: '原生预览',
      occurrences: [
        { id: opening, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 2000 },
        { id: repeated, shotId: IDS.shot, takeId, sourceInMs: 500, sourceOutMs: 2000, rate: 2 },
      ] }],
    shotTakes: [{ shotId: IDS.shot, activeId, takes: [
      { id: activeId, name: '原版', overrides: [] },
      { id: takeId, name: '指定旧方案', overrides: [] },
    ] }],
  });
  const clue = EditorialReviewClueSchema.parse({
    occurrenceId: repeated, frame: 54, category: 'binding', expectation: '核对此次出镜', note: '只看已选版本', layerId: IDS.layerChar,
  });
  expect(locateLiveEditorialReview(project, sequenceId, IDS.shot, clue)).toMatchObject({
    occurrenceId: repeated, shotId: IDS.shot, takeId, frame: 54, timeMs: 2250, sourceTimeMs: 1000,
  });
  expect(locateLiveEditorialReview(project, sequenceId, IDS.shot, { ...clue, occurrenceId: opening })).toBeUndefined();
  expect(locateLiveEditorialReview(project, randomUUID(), IDS.shot, clue)).toBeUndefined();
  expect(locateLiveEditorialReview(project, sequenceId, IDS.shot, clue, activeId)).toBeUndefined();
  expect(locateLiveEditorialReview(project, sequenceId, IDS.shot, clue, null)).toBeUndefined();
  expect(locateLiveEditorialReview({ ...project, shotTakes: [] }, sequenceId, IDS.shot, clue)).toBeUndefined();
  expect(locateLiveEditorialReview(project, sequenceId, IDS.shot, { ...clue, source: { kind: 'timeline-event', id: missingEvent } })).toBeUndefined();
});

it('does not allow warmup handoff if the captured root, instance or revision changes', () => {
  const project = buildProject();
  const snapshot = { project, projectRoot: 'selected.pandastage', revision: 9 };
  const source = { projectId: project.id, projectRoot: snapshot.projectRoot, revision: snapshot.revision, instanceId: 12 };
  expect(matchesLiveEditorialPreview(source, snapshot, 12)).toBe(true);
  expect(matchesLiveEditorialPreview(source, { ...snapshot, projectRoot: 'other.pandastage' }, 12)).toBe(false);
  expect(matchesLiveEditorialPreview(source, { ...snapshot, revision: 10 }, 12)).toBe(false);
  expect(matchesLiveEditorialPreview(source, snapshot, 13)).toBe(false);
  expect(matchesLiveEditorialPreview(source, null, null)).toBe(false);
});


it('offers only a real current frame for the same authored key and explicitly distinct repeat IDs', () => {
  const base = buildProject();
  const [sequenceId, first, repeat, cropped, alternate, activeId, alternateId, gap, reverse, overlap] = Array.from({ length: 10 }, () => randomUUID());
  const target = { kind: 'layer' as const, layerId: IDS.layerAsset };
  const property = 'transform.offsetX';
  const exact = { shotId: IDS.shot, layerId: IDS.layerAsset, timeMs: 500,
    track: animationTargetIdentity(target) + '/' + property };
  const authored = ProjectSchema.parse({ ...base, activeEditorialSequenceId: sequenceId,
    shots: base.shots.map(shot => ({ ...shot, layers: shot.layers.map(layer => layer.id !== exact.layerId ? layer : {
      ...layer, shotMotion: { tracks: [{ target, property, keys: [
        { timeMs: 0, value: 0, interpolationToNext: 'linear' },
        { timeMs: 417, value: 30, interpolationToNext: 'linear' },
        { timeMs: 500, value: 40, interpolationToNext: 'linear' },
      ] }] },
    }) })),
    shotTakes: [{ shotId: IDS.shot, activeId, takes: [
      { id: activeId, name: '当前演法', overrides: [] }, { id: alternateId, name: '另一套演法', overrides: [] },
    ] }],
    editorialSequences: [{ id: sequenceId, name: '两次同镜头', occurrences: [
      { id: first, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 2000 },
      { id: repeat, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 2000, rate: 2, takeId: activeId },
      { id: cropped, shotId: IDS.shot, sourceInMs: 750, sourceOutMs: 2250 },
      { id: alternate, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 2000, takeId: alternateId },
      { id: gap, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 2000, exchange: { gap: true } },
      { id: reverse, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 2000, reverse: true },
      { id: overlap, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 2000, transitionIn: { kind: 'dissolve', durationMs: 600 } },
    ] }],
  });
  // This empty pinned alternate still resolves the same root key/time in
  // the generic Player. It must not qualify as the receipt's active take.
  expect(locateLiveEditorialReview(authored, sequenceId!, IDS.shot, {
    occurrenceId: alternate!, frame: 120, layerId: IDS.layerAsset, category: 'timing',
    expectation: '核对独立演法', note: '空差异也是独立演法',
  }, alternateId)).toMatchObject({ occurrenceId: alternate, timeMs: 5000, sourceTimeMs: 500 });
  const options = liveDirectorKeyOccurrences(authored, exact);
  expect(options).toMatchObject([
    { sequenceId, clue: { occurrenceId: first, frame: 12 }, takeId: null },
    { sequenceId, clue: { occurrenceId: repeat, frame: 54 }, takeId: activeId },
  ]);
  const chosen = options.find(row => row.clue.occurrenceId === repeat)!;
  expect(locateLiveEditorialReview(authored, chosen.sequenceId, exact.shotId, chosen.clue, chosen.takeId))
    .toMatchObject({ occurrenceId: repeat, timeMs: 2250, sourceTimeMs: 500 });
  expect(liveDirectorKeyOccurrences(authored, { ...exact, timeMs: 417 })).toEqual([]); // output-grid floor isn't a live source key
  expect(liveDirectorKeyOccurrences(authored, { ...exact, timeMs: 750 })).toEqual([]); // removed / never entered
  expect(liveDirectorKeyOccurrences(authored, { ...exact, layerId: IDS.layerChar })).toEqual([]);
  expect(liveDirectorKeyOccurrences({ ...authored, activeEditorialSequenceId: undefined }, exact)).toEqual([]);
  expect(liveDirectorKeyOccurrences({ ...authored, shotTakes: [] }, exact)).toMatchObject([
    { clue: { occurrenceId: first }, takeId: null },
  ]);
});

it('captures one expressly chosen appearance and joins plot/event/actor/frame without names or repeat inference', () => {
  const base = buildProject();
  const [sequenceId, first, repeated, eventId, sameNameEvent, sameActorId, overlappingEvent] = Array.from({ length: 7 }, () => randomUUID());
  const key = { shotId: IDS.shot, layerId: IDS.layerChar, timeMs: 500,
    track: animationTargetIdentity({ kind: 'layer', layerId: IDS.layerChar }) + '/transform.offsetX' };
  const project = ProjectSchema.parse({ ...base, activeEditorialSequenceId: sequenceId,
    editorialSequences: [{ id: sequenceId, name: '两次同镜头', occurrences: [first, repeated].map(id =>
      ({ id, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 2000 })) }],
    shots: base.shots.map(shot => ({ ...shot, layers: [...shot.layers.map(layer => layer.id !== IDS.layerChar ? layer : {
      ...layer, shotMotion: { tracks: [{ target: { kind: 'layer', layerId: IDS.layerChar }, property: 'transform.offsetX',
        keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' }, { timeMs: 500, value: 40, interpolationToNext: 'linear' }] }] },
    }), { ...shot.layers.find(layer => layer.id === IDS.layerChar)!, id: sameActorId, zIndex: 9 }],
      timelineEvents: [eventId, sameNameEvent, overlappingEvent].map((id, i) => ({ id, type: 'move', layerId: i === 1 ? sameActorId : IDS.layerChar,
        startMs: 500, endMs: 750, from: { x: 400, y: 300 }, to: { x: 600, y: 400 }, easing: 'linear' })) })),
  });
  const recorded = captureDirectorReviewLocations(project, [key], { shotId: IDS.shot, sequenceId: sequenceId!, occurrenceId: repeated! });
  expect(recorded).toMatchObject([{ occurrenceId: repeated, frame: 60, contextEventIds: [eventId, overlappingEvent] }]);
  const actual = directorReviewOccurrences(project, key, recorded[0]!);
  expect(actual).toMatchObject([{ clue: { occurrenceId: repeated, frame: 60 }, entries: [
    { kind: 'plot' }, { kind: 'character' }, { kind: 'event', source: { id: eventId } }, { kind: 'event', source: { id: overlappingEvent } }, { kind: 'frame' },
  ] }]);
  expect(actual[0]!.entries!.filter(entry => entry.kind === 'event').map(entry => entry.label)).toEqual([expect.stringContaining(eventId!), expect.stringContaining(overlappingEvent!)]);
  expect(directorReviewOccurrences(project, key)).toHaveLength(2); // legacy current-only choice
  const removed = ProjectSchema.parse({ ...project, editorialSequences: [{ ...project.editorialSequences![0],
    occurrences: project.editorialSequences![0]!.occurrences.filter(row => row.id !== repeated) }] });
  expect(directorReviewOccurrences(removed, key, recorded[0]!)).toEqual([]);
});

it('qualifies an instance-private rig key and refuses the same parked key under a rigless effective appearance', () => {
  const fixture = buildBoneFixture();
  const actor = adaptiveCharacterOf(fixture.project, fixture.characterId);
  const [sequenceId, occurrenceId, privatePart, privateBone] = Array.from({ length: 4 }, () => randomUUID());
  const part = { ...actor.parts[0]!, partId: privatePart! };
  const rig = { parts: [...actor.parts, part], bones: [{ id: privateBone!, partId: privatePart!,
    name: '私有小腿', parentBoneId: null, restLocal: { x: 0, y: 0, rotationDeg: 0 } }],
    sourceRootTransform: actor.sourceRootTransform };
  const targets = [
    { kind: 'character-bone' as const, layerId: fixture.layerId, boneId: privateBone! },
    { kind: 'character-part' as const, layerId: fixture.layerId, partId: privatePart! },
  ];
  const property = 'transform.rotationDeg' as const;
  const borrowed = ProjectSchema.parse({ ...fixture.project, activeEditorialSequenceId: sequenceId,
    editorialSequences: [{ id: sequenceId, name: '私有补件', occurrences: [
      { id: occurrenceId, shotId: fixture.shotId, sourceInMs: 0, sourceOutMs: 2000 },
    ] }], shots: fixture.project.shots.map(shot => ({ ...shot, layers: shot.layers.map(layer => layer.id !== fixture.layerId ? layer : {
      ...layer, characterAppearance: { rig },
    }) })) });
  const clip = createCharacterPartAnimationClip(borrowed, fixture.shotId, fixture.layerId);
  const project = ProjectSchema.parse({ ...borrowed, shots: borrowed.shots.map(shot => ({ ...shot, layers: shot.layers.map(layer =>
    layer.id !== fixture.layerId ? layer : { ...layer, shotMotion: { ...clip, tracks: targets.map(target => ({ target, property, keys: [
      { timeMs: 0, value: 0, interpolationToNext: 'linear' }, { timeMs: 500, value: 40, interpolationToNext: 'linear' },
    ] })) } }) })) });
  const keys = targets.map(target => ({ shotId: fixture.shotId, layerId: fixture.layerId, timeMs: 500,
    track: animationTargetIdentity(target) + '/' + property }));
  expect(actor.parts.some(row => row.partId === privatePart)).toBe(false);
  expect(actor.bones?.some(row => row.id === privateBone)).not.toBe(true);
  for (const key of keys) expect(liveDirectorKeyOccurrences(project, key)).toMatchObject([{ clue: { occurrenceId, frame: 12 } }]);
  const rigless = ProjectSchema.parse({ ...project, shots: project.shots.map(shot => ({ ...shot, layers: shot.layers.map(layer =>
    layer.id !== fixture.layerId ? layer : { ...layer, characterAppearance: { ...layer.characterAppearance,
      rigless: { assetId: IDS.assetChar, framing: { width: 640, height: 640, scale: 1, offsetX: 0, offsetY: 0 } } } }) })) });
  expect(rigless.shots[0]!.layers.find(row => row.id === fixture.layerId)?.shotMotion?.tracks).toHaveLength(2);
  for (const key of keys) expect(liveDirectorKeyOccurrences(rigless, key)).toEqual([]);
});

it('never inherits saved airborne intent across same-ID action substitution or an edited action definition', () => {
  const fixture = buildBoneFixture();
  const { shotId, layerId, characterId } = fixture;
  const sequenceId = randomUUID(), occurrenceId = randomUUID(), eventId = randomUUID();
  const first = randomUUID(), second = randomUUID();
  const action = (id: string, name: string, value: number) => ({
    id, name, kind: 'layered', tracks: [{ partId: fixture.partIds[0], property: 'transform.rotationDeg',
      keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' }, { timeMs: 500, value, interpolationToNext: 'linear' }] }],
  });
  const project = ProjectSchema.parse({ ...fixture.project, activeEditorialSequenceId: sequenceId,
    editorialSequences: [{ id: sequenceId, name: '有意动作', occurrences: [{ id: occurrenceId, shotId, sourceInMs: 0, sourceOutMs: 2000 }] }],
    characters: fixture.project.characters.map(row => row.id !== characterId ? row : {
      ...row, actions: [action(first, '故意惊跳', 5), action(second, '无意腾空', 20)],
    }),
    shots: fixture.project.shots.map(row => row.id !== shotId ? row : { ...row,
      timelineEvents: [...row.timelineEvents, { id: eventId, type: 'character-action', layerId, actionId: first, startMs: 500, endMs: 1000 }] }),
  });
  const clue = EditorialReviewClueSchema.parse({ occurrenceId, frame: 12, category: 'timing', expectation: '故意惊跳',
    note: '固定指定动作', layerId, source: { kind: 'timeline-event', id: eventId }, technique: { kind: 'intentional-airborne' } });
  const declared = saveIntentionalAirborne(project, sequenceId, shotId, clue, null);
  const check = (candidate: typeof declared, frame = 12) => editorialReviewPosition(candidate, shotId, { ...clue, frame, technique: undefined })?.technique;
  expect(check(declared)).toMatchObject({ recorded: true, status: 'declared-in-window' });
  const retimed = ProjectSchema.parse({ ...declared, shots: declared.shots.map(row => ({ ...row,
    timelineEvents: row.timelineEvents.map(event => event.id === eventId ? { ...event, startMs: 1000, endMs: 1500 } : event) })) });
  expect(check(retimed, 24)).toMatchObject({ recorded: true, status: 'declared-in-window' });
  const substituted = ProjectSchema.parse({ ...declared, shots: declared.shots.map(row => ({ ...row,
    timelineEvents: row.timelineEvents.map(event => event.id === eventId ? { ...event, actionId: second } : event) })) });
  expect(check(substituted)).toMatchObject({ recorded: true, status: 'unavailable' });
  const actionEdited = ProjectSchema.parse({ ...declared, characters: declared.characters.map(row =>
    row.id !== characterId ? row : { ...row, actions: [action(first, '故意惊跳', 30), action(second, '无意腾空', 20)] }) });
  expect(check(actionEdited)).toMatchObject({ recorded: true, status: 'unavailable' });
  const actorEdited = ProjectSchema.parse({ ...declared, characters: declared.characters.map(row =>
    row.id !== characterId || row.mode !== 'adaptive-parts' ? row : { ...row, parts: row.parts.map((part, index) =>
      index !== 0 ? part : { ...part, restTransform: { ...part.restTransform, tx: part.restTransform.tx + 10 } }) }) });
  expect(check(actorEdited)).toMatchObject({ recorded: true, status: 'unavailable' });

});

it('retains measured joint steps and limits the intentional exception to one exact rule, occurrence and source window', async()=>{
  const fixture=buildBoneFixture(), boneId=randomUUID(), otherBone=randomUUID(), sequenceId=randomUUID(), occurrenceId=randomUUID(), repeated=randomUUID(), eventId=randomUUID();
  const bones=withBones(fixture.project,fixture.characterId,[{id:boneId,name:'关节',parentBoneId:null,restLocal:{x:0,y:0,rotationDeg:0},partId:fixture.partIds[0]},
    {id:otherBone,name:'另一关节',parentBoneId:boneId,restLocal:{x:120,y:0,rotationDeg:0},partId:fixture.partIds[1]}]);
  const rig=withClip(bones,fixture.shotId,fixture.layerId);
  const project=ProjectSchema.parse({...rig,activeEditorialSequenceId:sequenceId,editorialSequences:[{id:sequenceId,name:'夸张',occurrences:[occurrenceId,repeated].map(id=>({id,shotId:fixture.shotId,sourceInMs:0,sourceOutMs:2000}))}],
    shots:rig.shots.map(shot=>({...shot,timelineEvents:[{id:eventId,type:'move',layerId:fixture.layerId,startMs:500,endMs:1000,from:{x:650,y:450},to:{x:950,y:450},easing:'linear'}]}))});
  const clue=EditorialReviewClueSchema.parse({occurrenceId,frame:14,category:'timing',expectation:'故意夸张',note:'仅此关节',layerId:fixture.layerId,source:{kind:'timeline-event',id:eventId},
    technique:{kind:'intentional-deformation',rule:{kind:'joint-step',boneId,maxStepPx:1},startOffsetMs:0,endOffsetMs:125}});
  const read=(p:typeof project,c=clue)=>editorialReviewPosition(p,fixture.shotId,c)?.technique;
  const raw=read(project)?.deformation;
  expect(raw).toMatchObject({status:'difference'});
  expect(raw!.distancePx).toBeGreaterThan(1);
  const declared=saveIntentionalDeformation(project,sequenceId,fixture.shotId,clue,null);
  expect(read(declared)).toMatchObject({recorded:true,status:'declared-in-window',deformation:{...raw,status:'intentional'}});
  expect(read(declared,{...clue,frame:15})?.deformation?.status).toBe('difference');
  expect(read(declared,{...clue,frame:62,occurrenceId:repeated})?.deformation?.status).toBe('difference');
  expect(read(declared,EditorialReviewClueSchema.parse({...clue,technique:{...clue.technique,rule:{kind:'joint-step',boneId:otherBone,maxStepPx:1}}}))?.deformation?.status).toBe('difference');
  // Moving the intact event ten frames keeps the same relative intent. The old
  // window, a speed change and another occurrence of the shot receive no exception.
  const retime = (endMs: number, source = declared) => ProjectSchema.parse({ ...source, shots: source.shots.map(shot => ({
    ...shot, timelineEvents: shot.timelineEvents.map(event => event.id === eventId
      ? { ...event, startMs: 917, endMs } : event),
  })) });
  const shifted = retime(1417);
  const later = { ...clue, frame: 24 };
  expect(read(shifted, later)).toMatchObject({ recorded: true, status: 'declared-in-window',
    sourceStartMs: 917, sourceEndMs: 1042, deformation: { status: 'intentional', distancePx: expect.any(Number) } });
  expect(read(shifted)?.status).toBe('outside-window');
  expect(read(shifted, { ...later, frame: 26 })?.deformation?.status).toBe('difference');
  expect(read(shifted, { ...later, frame: 72, occurrenceId: repeated })?.deformation?.status).toBe('difference');
  expect(read(retime(1717), later)?.deformation?.status).toBe('difference');
  // The flip stays at a fixed shot time. Moving only the event across it must
  // not carry an exception into a different combined pose.
  const layered = ProjectSchema.parse({ ...project, shots: project.shots.map(shot => ({ ...shot,
    timelineEvents: [...shot.timelineEvents, { id: randomUUID(), layerId: fixture.layerId,
      type: 'flip', axis: 'horizontal', flipped: true, startMs: 800, endMs: 800 }],
  })) });
  const pinned = saveIntentionalDeformation(layered, sequenceId, fixture.shotId, clue, null);
  expect(read(pinned)?.deformation?.status).toBe('intentional');
  expect(read(retime(1417, pinned), later)?.deformation?.status).toBe('difference');
  // Legacy single-event declarations used the same absolute event proof as
  // the layered case above. Keep the original actor identity isolated.
  const legacy = structuredClone(declared);
  legacy.editorialSequences![0]!.occurrences[0]!.intentionalDeformations![0]!.eventIdentity =
    pinned.editorialSequences![0]!.occurrences[0]!.intentionalDeformations![0]!.eventIdentity;
  expect(read(legacy)?.deformation?.status).toBe('intentional');
  expect(read(retime(1417, legacy), later)?.deformation?.status).toBe('difference');
  // A constant controller also has an independent clock if its binding stops.
  const controllerId = randomUUID();
  const controlled = ProjectSchema.parse({ ...project,
    characters: project.characters.map(row => row.id !== fixture.characterId ? row : { ...row,
      controllers: [{ id: controllerId, name: 'Raise', dimension: '1d', xRange: { min: 0, max: 1, defaultValue: 0 },
        samples: [0, 1].map(x => ({ id: randomUUID(), x, bones: { [boneId]: { offsetY: x * 100 } } })) }] }),
    shots: project.shots.map(shot => ({ ...shot, layers: shot.layers.map(row => row.id !== fixture.layerId ? row : {
      ...row, controllerValues: { [controllerId]: { x: 1 } }, controllerUnboundRanges: [{ controllerId, startMs: 1000, endMs: 1200 }],
    }) })),
  });
  const bound = saveIntentionalDeformation(controlled, sequenceId, fixture.shotId, clue, null);
  expect(read(bound)?.deformation?.status).toBe('intentional');
  const released = read(retime(1417, bound), later)?.deformation;
  expect(released?.distancePx).toBeGreaterThan(100);
  expect(released?.status).toBe('difference');
  const changed=ProjectSchema.parse({...declared,shots:declared.shots.map(shot=>({...shot,timelineEvents:shot.timelineEvents.map(event=>event.type==='move'?{...event,to:{x:1000,y:450}}:event)}))});
  expect(read(changed)?.deformation?.status).toBe('difference');
  const report=(p:typeof project)=>{
    const frames=[13,14,15], native=editorialDeformationAudit(p,fixture.shotId,clue,frames)!;
    const rule={layerId:fixture.layerId,boneId,maxStepPx:1,startFrame:13,endFrame:15};
    return RehearsalAuditReportSchema.parse(rehearsalAuditReport({shotId:fixture.shotId,requestedFrames:frames,finalShotFrame:47,
      rules:{jointContinuity:[rule]},soundtrack:false,samples:frames.map(frame=>({frameIndex:frame,shotTimeMs:frameTimeMs(frame),anomalies:[],
        layerIds:[fixture.layerId],truncated:false,jointPoints:{[native.key]:native.points.get(frame)?.point}})),
      jointIntent:(r,frame)=>native.key===r.layerId+':'+r.boneId?native.intentional.get(frame):undefined}));
  };
  const evidence=report(declared);
  expect(evidence.jointContinuityEvidence?.[0]?.checked.map(pair=>[pair.after.frame,pair.intentional??null])).toEqual([[14,clue.note],[15,null]]);
  expect(evidence.findings.map(f=>[f.frame,f.intentional??null])).toEqual([[14,clue.note],[15,null]]);
  expect(report(changed).findings.every(f=>!f.intentional)).toBe(true);

  const editor=new EditorProjectStore(); const folder=await mkdtemp(path.join(tmpdir(),'joint-declaration-'));
  try{
    editor.open(folder,project); editor.editProject(()=>declared,'关节声明');
    expect(editor.getSnapshot()!.project.shots).toEqual(project.shots);
    expect(editor.undo()).toBe(true); expect(read(editor.getSnapshot()!.project)?.deformation?.status).toBe('difference');
    expect(editor.redo()).toBe(true); expect(read(editor.getSnapshot()!.project)?.deformation?.status).toBe('intentional');
    expect(read(ProjectSchema.parse(JSON.parse(JSON.stringify(declared))))?.deformation?.status).toBe('intentional');
  }finally{await rm(folder,{recursive:true,force:true});}
});
