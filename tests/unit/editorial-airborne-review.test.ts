import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { ProjectSchema } from '../../src/domain/models/project';
import { editorialView } from '../../src/domain/selectors/editorialClock';
import { bindEffectCue } from '../../src/domain/services/EffectCueService';
import { planEffectCueRetime } from '../../src/domain/services/EffectCueRetimeService';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { EditorialReviewClueSchema } from '../../src/shared/rehearsal-observation-audit';
import { editorialReviewPosition } from '../../src/shared/rehearsal-editorial-observation';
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
