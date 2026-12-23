import { randomUUID } from 'node:crypto';
import { DialogueService, ProjectSchema, ShotService } from '../../src/domain';
import { bindEffectCue, setEffectMarker } from '../../src/domain/services/EffectCueService';
import { exportFrameTimeMs } from '../../src/domain/timeline/frame-grid';
import type { EditorialCueRetimeBatch } from '../../src/domain/models/editorialCueRetimeBatch';
import { buildProject, IDS } from '../unit/domain/testProject';

export function editorialSecondaryRetimeFixture(projectId?: string, freePause = false) {
  const base = new ShotService().duplicate(buildProject(), IDS.shot);
  const [assetId, firstMove, secondMove, secondary, firstSfx, secondSfx, fixedSfx, sequenceId, occurrenceId] =
    Array.from({ length: 9 }, () => randomUUID()) as [string, string, string, string, string, string, string, string, string];
  const nextScene = base.shots[1]!.id;
  const frame = (entry: number) => exportFrameTimeMs(entry, base.fps);
  const seed = ProjectSchema.parse({ ...base, ...(projectId && { id: projectId }), activeEditorialSequenceId: sequenceId,
    assets: [...base.assets, { id: assetId, name: '原录音与效果声素材', kind: 'audio', mimeType: 'audio/wav', relativePath: 'audio.wav', durationMs: 1200 }],
    shots: base.shots.map(shot => shot.id !== IDS.shot ? shot : { ...shot,
      timelineEvents: [[firstMove, 2, 4], [secondMove, 10, 12], [secondary, freePause ? 16 : 13, 18]].map(([id, start, end]) => ({
        id, type: 'move', layerId: IDS.layerChar, startMs: frame(Number(start)), endMs: frame(Number(end)),
        from: { x: 0, y: 0 }, to: { x: 20, y: 0 },
      })),
      audioClips: [{ id: firstSfx, startMs: 75, endMs: 110 }, { id: secondSfx, startMs: 370, endMs: 420 },
        { id: fixedSfx, startMs: 780, endMs: 805 }].map(row => ({
        ...row, assetId, role: 'sfx', name: '固定及跟随声', volume: 1, offsetMs: 0,
      })),
    }),
    editorialSequences: [{ id: sequenceId, name: '双接点与原停顿', occurrences: [
      { id: occurrenceId, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1000 },
      { id: randomUUID(), shotId: nextScene, sourceInMs: 0, sourceOutMs: 1000 },
    ] }],
  });
  const spoken = new DialogueService().createManyTimed(seed, { shotId: IDS.shot, lines: [{
    text: '原声保持。', speakerType: 'character', characterId: IDS.character,
    audioAssetId: assetId, startMs: 810, endMs: 890, audioEndMs: 890, offsetMs: 500,
  }] });
  const marked = setEffectMarker(spoken.project, IDS.shot, { name: '固定支撑落脚', timeMs: 795 });
  const one = bindEffectCue(marked.project, IDS.shot, { name: '晚躲', driver: { kind: 'event', id: firstMove, edge: 'start' },
    layerIds: [], eventIds: [], audioClipIds: [firstSfx] });
  const two = bindEffectCue(one.project, IDS.shot, { name: '停后收腿', driver: { kind: 'event', id: secondMove, edge: 'start' },
    layerIds: [], eventIds: [], audioClipIds: [secondSfx, fixedSfx], lockedAudioClipIds: [fixedSfx] });
  const input: EditorialCueRetimeBatch = { sequenceId, steps: [
    { occurrenceId, cueId: one.cue.id, deltaFrames: 2 },
    { occurrenceId, cueId: two.cue.id, deltaFrames: 3 },
  ], protectedFrames: [{ startFrame: 24, endFrame: 25, reason: 'approved-cut' },
    { startFrame: 19, endFrame: 22, reason: 'original-voice' }, { startFrame: 19, endFrame: 20, reason: 'support' }] };
  return { project: two.project, input, occurrenceId, firstMove, secondMove, secondary, firstSfx, secondSfx, fixedSfx, nextScene,
    frame, originalVoiceId: spoken.audioClipIds[0]!, assetId };
}
