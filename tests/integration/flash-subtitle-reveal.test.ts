import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { DialogueService, ProjectSchema } from '../../src/domain';
import { evaluateFormalExportFrame } from '../../src/export-renderer/evaluateExportShotAtTime';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { buildProductPreviewCues } from '../../src/renderer/shell/productPreviewModel';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { resolveActiveSubtitleCaptions } from '../../src/shared/preview/dialogue-subtitle';
import { buildProject, IDS } from '../unit/domain/testProject';

it('authors and saves a native subtitle reveal through dialogue edit with the same preview and formal export clocks', () => {
  const { project, dialogueIds: [dialogueId] } = new DialogueService().createManyTimed(buildProject(), {
    shotId: IDS.shot, lines: [{ speakerType: 'narrator', text: '接住！', startMs: 100, endMs: 1100, durationMode: 'manual' }],
  });
  editorProjectStore.open('flash-subtitle.pandastage', project);
  const snapshot = () => editorProjectStore.getSnapshot()!;
  const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  function edit(revealMs: number | null) {
    return executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      sessionId: session.sessionId, requestId: randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test',
      command: { name: 'dialogue.edit', shotId: IDS.shot, dialogueId, session, expectedRevision: snapshot().revision,
        edit: { kind: 'subtitle', revealMs } },
    }), () => false);
  }
  expect(edit(400)).toMatchObject({ ok: true });
  const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(snapshot().project)));
  const shot = saved.shots[0]!, cues = buildProductPreviewCues(shot);
  expect(shot.dialogues[0]).toMatchObject({ text: '接住！', startMs: 100, endMs: 1100, subtitleRevealMs: 400 });
  for (const [time, text] of [[100, '接'], [300, '接住'], [500, '接住！']] as const) {
    expect(resolveActiveSubtitleCaptions(saved.subtitleStyles, cues, time, shot)[0]?.text).toBe(text);
    expect(evaluateFormalExportFrame(saved, shot, time, cues).subtitle?.text).toBe(text);
  }
  const authored = snapshot();
  expect(edit(400).ok).toBe(true);
  expect(snapshot()).toBe(authored);
  expect(edit(null).ok).toBe(true);
  expect(snapshot().project.shots[0]?.dialogues[0]?.subtitleRevealMs).toBeUndefined();
  expect(editorProjectStore.undo()).toBe(true);
  expect(snapshot().project.shots[0]?.dialogues[0]?.subtitleRevealMs).toBe(400);
});
