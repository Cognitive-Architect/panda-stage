import { afterEach, expect, it } from 'vitest';
import { AudioClipService, DialogueService, ProjectSchema, upsertCharacterActionEvent } from '../../src/domain';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { buildProjectWithAnimation, IDS } from './domain/testProject';

const audioId = '93400000-0000-4000-8000-000000000001';
const actionId = '93400000-0000-4000-8000-000000000002';
const sessionId = '93400000-0000-4000-8000-000000000003';
afterEach(() => editorProjectStore.clear());

function setup() {
  const base = buildProjectWithAnimation();
  const action = { id: actionId, name: '挥手', animationId: base.animations[0]!.id, placement: { offsetX: 0, offsetY: 0, scale: 1 } };
  let project = ProjectSchema.parse({ ...base,
    assets: [...base.assets, { id: audioId, kind: 'audio', name: '配乐', relativePath: 'assets/bgm.wav', mimeType: 'audio/wav', durationMs: 2000 }],
    characters: base.characters.map(character => character.id === IDS.character ? { ...character, actions: [action] } : character),
  });
  project = upsertCharacterActionEvent(project, IDS.shot, IDS.layerChar, { actionId, startMs: 400, endMs: 1200 });
  const dialogue = new DialogueService();
  project = dialogue.create(project, { shotId: IDS.shot, characterId: IDS.character, text: '你好！', pointTimeMs: 500 });
  const dialogueId = project.shots[0]!.dialogues[0]!.id;
  project = dialogue.setTiming(project, { shotId: IDS.shot, dialogueId, startMs: 500, endMs: 1500 });
  project = new AudioClipService().create(project, {
    shotId: IDS.shot, assetId: audioId, role: 'bgm', startMs: 600, endMs: 1800, offsetMs: 200,
  });
  const shot = project.shots[0]!;
  const actionClipId = shot.timelineEvents.find(event => event.type === 'character-action')!.id;
  const bgmId = shot.audioClips[0]!.id;
  const clips = [{ kind: 'character-action', clipId: actionClipId, layerId: IDS.layerChar },
    { kind: 'dialogue', clipId: dialogueId }, { kind: 'bgm', clipId: bgmId }];
  editorProjectStore.open('C:/verify/clip-group.pandastage', project);
  const session = { sessionId, instanceId: editorProjectStore.getProjectInstanceId()!, projectId: project.id };
  function run(name: 'plan' | 'apply', inputs: Record<string, unknown> = {}) {
    return executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      requestId: sessionId, appVersion: '0.1.0', sessionId, deadlineMs: Date.now() + 5000,
      command: { name: `timeline.clip-group.${name}`, session, shotId: IDS.shot, clips,
        expectedRevision: editorProjectStore.getSnapshot()!.revision, requestedDeltaMs: 5000, ...inputs },
    }), () => false);
  }
  return { actionClipId, dialogueId, bgmId, run };
}

it('moves linked action, dialogue and BGM by the same bounded offset with one guarded Undo', () => {
  const { run, actionClipId, dialogueId, bgmId } = setup();
  const original = editorProjectStore.getSnapshot()!;
  expect(run('plan')).toMatchObject({ ok: true, data: { revision: original.revision, changed: true, clamped: true,
    commonMaxDeltaMs: 1200, effectiveDeltaMs: 1200, includedDialogueIds: [] } });
  expect(run('apply')).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(run('apply', { expectedEffectiveDeltaMs: 1199 })).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(editorProjectStore.getSnapshot()).toBe(original);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  expect(run('apply', { expectedEffectiveDeltaMs: 1200 })).toMatchObject({ ok: true, data: {
    changed: true, revision: original.revision + 1, createdAudioClipIds: [], plan: { effectiveDeltaMs: 1200 },
  } });
  const result = editorProjectStore.getSnapshot()!.project.shots[0]!;
  expect(result.timelineEvents).toContainEqual(expect.objectContaining({ id: actionClipId, startMs: 1600, endMs: 2400 }));
  expect(result.dialogues).toContainEqual(expect.objectContaining({ id: dialogueId, startMs: 1700, endMs: 2700 }));
  expect(result.audioClips).toContainEqual(expect.objectContaining({ id: bgmId, startMs: 1800, endMs: 3000, offsetMs: 200 }));
  expect(run('apply', { expectedRevision: original.revision, expectedEffectiveDeltaMs: 1200 }))
    .toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
  expect(run('apply', { requestedDeltaMs: 0 })).toMatchObject({ ok: true, data: { changed: false } });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()?.project).toEqual(original.project);
});
