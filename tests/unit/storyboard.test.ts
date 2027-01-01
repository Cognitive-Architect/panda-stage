import { planStoryboardQa } from '../../src/main/services/storyboard-qa';
import { DesktopAutomationSocketCommandSchema } from '../../src/shared/desktop-automation-api';
import { describe, expect, it } from 'vitest';
import { DialogueService, ProjectSchema, ShotService, mapProjectTime, scanAssetReferences } from '../../src/domain';
import { editStoryboard, editStoryboardException, planStoryboardDurations, storyboardPlayback } from '../../src/domain/services/StoryboardService';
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
    const [first] = preview.shots;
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

it('persists explicit series exceptions for the reviewed compositions only; revoke and scope changes recheck them', () => {
  const seriesId = crypto.randomUUID();
  const seedProject = buildProject();
  const empty = { ...seedProject.shots[0]!, layers: [], timelineEvents: [], audioClips: [], backgroundLayerId: null };
  const project = ProjectSchema.parse({ ...seedProject,
    seriesTemplate: { kind: 'template', spec: { seriesId, templateId: crypto.randomUUID(), versionId: crypto.randomUUID(),
      version: 1, slots: [], retain: { actors: false, sets: false, recipes: false, director: false, subtitles: false, delivery: false } },
      source: { projectId: seedProject.id, projectName: 'test', updatedAt: seedProject.updatedAt } },
    shots: Array.from({ length: 3 }, () => ({ ...empty, id: crypto.randomUUID(),
      dialogues: ['A', 'B'].map(text => ({ id: crypto.randomUUID(), speakerType: 'narrator', text, startMs: 0, endMs: 300,
        subtitleStyleId: seedProject.subtitleStyles[0]!.id })) })),
  });
  const session = { sessionId: crypto.randomUUID(), projectId: project.id, instanceId: 1 };
  const plan = (p: typeof project, i: number) => planStoryboardQa(p, {
    name: 'observe.frames', session, jobId: crypto.randomUUID(), expectedRevision: 1, shotId: p.shots[i]!.id,
    samples: { kind: 'frames', frameIndexes: [0] },
  }, [0], 'original');
  const targets = project.shots.slice(0, 2).map((shot, i) => ({ shotId: shot.id, inputFingerprint: plan(project, i).inputFingerprint }));
  const grant = { id: crypto.randomUUID(), directorApproved: true as const, reason: '导演指定重叠', issueCode: 'dialogue-overlap', targets };
  const broad = { ...grant, scope: 'series' as const, seriesId };
  const action = (value: object) => DesktopAutomationSocketCommandSchema.safeParse({ name: 'storyboard', session,
    action: { kind: 'qa-exception', expectedRevision: 1, grant: value } }).success;
  expect(action(grant)).toBe(false);
  expect(action({ ...broad, directorApproved: false })).toBe(false);
  expect(action(broad)).toBe(true);
  const matches = (p: typeof project) => p.shots.map((_, i) => plan(p, i).issues.some(row => row.exceptionId === grant.id));
  expect(matches(editStoryboardException(project, { ...grant, targets: targets.slice(0, 1) }))).toEqual([true, false, false]);
  const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(editStoryboardException(project, broad))));
  expect(matches(saved)).toEqual([true, true, false]);
  expect(editStoryboardException(saved, broad)).toBe(saved);
  expect(matches(editStoryboardException(saved, grant.id))).toEqual([false, false, false]);
  expect(matches({ ...saved, seriesTemplate: undefined })).toEqual([false, false, false]);
  saved.shots[1]!.dialogues[0]!.text = '改稿';
  expect(matches(saved)).toEqual([true, false, false]);
});
