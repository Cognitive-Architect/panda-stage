import { describe, expect, it } from 'vitest';
import { DialogueService, ProjectSchema, ShotService, mapProjectTime, scanAssetReferences } from '../../src/domain';
import { editStoryboard, planStoryboardDurations, storyboardPlayback } from '../../src/domain/services/StoryboardService';
import { resolveExportScope } from '../../src/shared/export-types';
import { buildProject, IDS } from './domain/testProject';

const sketch = 'a1000000-0000-4000-8000-000000000001';
const voice = 'a1000000-0000-4000-8000-000000000002';
const event = 'a1000000-0000-4000-8000-000000000003';
const shots = new ShotService();
function seed() {
  const doc = buildProject();
  const file = ProjectSchema.parse({ ...doc, assets: [...doc.assets, { kind: 'image', id: sketch, name: '草图',
    relativePath: 'assets/rough.png', mimeType: 'image/png', width: 640, height: 360, usage: 'background', keywords: [] },
  { kind: 'audio', id: voice, name: '录音', relativePath: 'assets/voice.wav', mimeType: 'audio/wav', durationMs: 600 }],
  shots: doc.shots.map(shot => ({ ...shot, timelineEvents: [{ id: event, type: 'opacity', layerId: IDS.layerChar,
    startMs: 2100, endMs: 2400, from: 0, to: 1 }] })) });
  return new DialogueService().createManyTimed(file, { shotId: IDS.shot, lines: [{
    text: '门卫开场。', speakerType: 'character', characterId: IDS.character, speakerLayerId: IDS.layerChar,
    startMs: 100, endMs: 700, audioAssetId: voice, audioEndMs: 700,
  }] }).project;
}

describe('formal shot storyboards', () => {
  it('preview plays the same ordered, voiced shots with draft artwork and preserves formal IDs on promotion', () => {
    const original = seed();
    const rough = editStoryboard(original, IDS.shot, { phase: 'rough', brief: '先听再换成正式图。',
      sketchAssetId: sketch, referenceAssetIds: [IDS.assetBg], intent: '压住停顿', castPlan: '熊猫', actionPlan: '抬手' });
    const duplicate = shots.duplicate(rough, IDS.shot);
    const copy = duplicate.shots[1]!;
    expect(copy.storyboard).toEqual(duplicate.shots[0]!.storyboard);
    expect(copy.dialogues[0]?.id).not.toBe(duplicate.shots[0]!.dialogues[0]?.id);
    const reversed = shots.move(duplicate, copy.id, 0);
    const preview = storyboardPlayback(reversed);
    const [first, second] = preview.shots;
    expect(first?.layers.find(layer => layer.id === first.backgroundLayerId)?.source).toEqual({ kind: 'asset', assetId: sketch });
    expect(reversed.shots[0]?.backgroundLayerId).toBe(copy.backgroundLayerId);
    expect(preview.shots.map(row => row.audioClips.map(clip => clip.assetId))).toEqual([[voice], [voice]]);
    expect(mapProjectTime(preview, 3000)).toMatchObject({ shot: { id: IDS.shot }, shotLocalTimeMs: 0 });
    const finished = editStoryboard(reversed, IDS.shot, { ...rough.shots[0]!.storyboard!, phase: 'formal' });
    const opened = ProjectSchema.parse(JSON.parse(JSON.stringify(finished)));
    expect(opened.shots.find(row => row.id === IDS.shot)).toMatchObject({
      id: IDS.shot, dialogues: original.shots[0]!.dialogues, timelineEvents: original.shots[0]!.timelineEvents,
      storyboard: { phase: 'formal', sketchAssetId: sketch },
    });
    expect(scanAssetReferences(opened, sketch)).toContainEqual(expect.objectContaining({ kind: 'shot-storyboard' }));
    expect(resolveExportScope(opened, { kind: 'project' })).toMatchObject({ durationMs: 6000 });
  });

  it('previews recoverable duration changes, preserves dialogue and restores parked events', () => {
    const first = seed();
    const original = shots.duplicate(first, IDS.shot);
    const second = original.shots[1]!;
    const preview = planStoryboardDurations(original, [{ shotId: IDS.shot, durationMs: 1800 }, { shotId: second.id, durationMs: 600 }]);
    expect(preview.rows).toMatchObject([{ retainedCount: 1, beyond: [{ id: event, timeMs: 2100 }] }, { message: expect.stringContaining('对白') }]);
    expect(original.shots[0]?.timelineEvents.map(row => row.id)).toEqual([event]);
    expect(preview.project.shots[0]?.timelineEvents).toEqual([]);
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(preview.project)));
    const restored = planStoryboardDurations(reopened, [{ shotId: IDS.shot, durationMs: 3000 }]);
    expect(restored.rows[0]).toMatchObject({ restoredCount: 1 });
    expect(restored.project.shots[0]?.timelineEvents.map(row => row.id)).toEqual([event]);
    expect(restored.project.shots[1]).toEqual(original.shots[1]);
  });
});
