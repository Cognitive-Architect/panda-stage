import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { ProjectSchema } from '../../src/domain/models/project';
import { editorialView } from '../../src/domain/selectors/editorialClock';
import { bindEffectCue } from '../../src/domain/services/EffectCueService';
import { planEffectCueRetime } from '../../src/domain/services/EffectCueRetimeService';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { EditorialReviewClueSchema } from '../../src/shared/rehearsal-observation-audit';
import { editorialReviewPosition, locateLiveEditorialReview, matchesLiveEditorialPreview } from '../../src/shared/rehearsal-editorial-observation';
import { buildProject, IDS } from './domain/testProject';

it('reports an authored airborne window only on the exact actor, event and occurrence, following native retime', () => {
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
  editor.open('airborne-test.pandastage', bound.project);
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
    const plan = planEffectCueRetime(editor.getSnapshot()!.project, IDS.shot, bound.cue.id, to);
    expect(plan.receipt.changed).toBe(true);
    editor.editProject(() => plan.project, '移动十帧');
    expect(frameStatus(12)?.technique?.status).toBe('outside-window');
    expect(frameStatus(23)?.technique?.status).toBe('declared-in-window');
    expect(editor.getSnapshot()?.project.shots[0]?.audioClips).toMatchObject([{ id: call, startMs: to }, { id: locked, startMs: from }]);
    const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(editor.getSnapshot()!.project)));
    expect(editor.undo()).toBe(true);
    expect(frameStatus(12)?.technique?.status).toBe('declared-in-window');
    editor.open('airborne-test.pandastage', saved);
    expect(frameStatus(12)?.technique?.status).toBe('outside-window');
    expect(frameStatus(23)?.technique?.status).toBe('declared-in-window');
  } finally {
    editor.clear();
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
