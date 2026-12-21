// @vitest-environment happy-dom
import { randomUUID } from 'node:crypto';
import { act, createElement, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { DialogueService, ProjectSchema, ShotService } from '../../src/domain';
import { editorialClock, editorialSequence } from '../../src/domain/selectors/editorialClock';
import { editorialMixClips } from '../../src/domain/selectors/editorialMix';
import { shotTakeOverrides } from '../../src/domain/services/RehearsalChanges';
import { EditorialVoiceTrimControl } from '../../src/renderer/features/shots/EditorialVoiceTrimControl';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject, IDS } from './domain/testProject';

it('keeps the selected Take voice and caption, refuses destructive cuts and makes only one safe history entry', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const node = document.createElement('div');
  document.body.append(node);
  const root = createRoot(node);
  const shots = new ShotService();
  const base = shots.duplicate(shots.duplicate(buildProject(), IDS.shot), IDS.shot);
  const others = base.shots.filter(row => row.id !== IDS.shot);
  const sequenceId = randomUUID(), assetId = randomUUID(), cueId = randomUUID(), takeId = randomUUID();
  const lead = { id: randomUUID(), shotId: others[0]!.id, sourceInMs: 0, sourceOutMs: 1000 };
  const voiced = { id: randomUUID(), shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1400, dialogueOffsetMs: -200, takeId };
  const tail = { id: randomUUID(), shotId: others[1]!.id, sourceInMs: 0, sourceOutMs: 800 };
  const seeded = ProjectSchema.parse({ ...base, assets: [...base.assets, { id: assetId, kind: 'audio', name: '原始录音',
    relativePath: 'assets/editorial-voice.wav', mimeType: 'audio/wav', durationMs: 1200, sha256: 'a'.repeat(64) }] });
  const adopted = new DialogueService().createManyTimed(seeded, { shotId: IDS.shot, lines: [{
    text: '现场当前演法', speakerType: 'narrator', audioAssetId: assetId, startMs: 300, endMs: 1100, audioEndMs: 1100, offsetMs: 100,
  }] });
  const shot = adopted.project.shots.find(row => row.id === IDS.shot)!;
  const alternative = { ...shot, dialogues: shot.dialogues.map(row => ({ ...row, text: '待保护演法的台词' })) };
  const activeId = randomUUID();
  const project = ProjectSchema.parse({ ...adopted.project, activeEditorialSequenceId: sequenceId,
    shotTakes: [{ shotId: shot.id, activeId, takes: [{ id: activeId, name: '当前', overrides: [] },
      { id: takeId, name: '点名留存', overrides: shotTakeOverrides(shot, alternative) }] }],
    editorialSequences: [{ id: sequenceId, name: '原声改切', occurrences: [lead, voiced, tail],
      subtitleCues: [{ id: cueId, startMs: 1300, endMs: 1950, text: '点名的作品字幕' }] }],
  });
  const Harness = () => {
    const snapshot = useSyncExternalStore(editor.subscribe, editor.getSnapshot)!;
    return createElement(EditorialVoiceTrimControl, { snapshot, sequence: editorialSequence(snapshot.project)!,
      clock: editorialClock(snapshot.project), disabled: false });
  };
  async function choose(label: string, value: string) {
    const select = [...node.querySelectorAll('label')].find(row => row.textContent?.startsWith(label))!.querySelector('select')!;
    await act(async () => { select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })); });
  }
  async function changeNumber(label: string, value: number) {
    const input = [...node.querySelectorAll('label')].find(row => row.textContent?.startsWith(label))!.querySelector('input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, String(value));
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  const applyButton = () => [...node.querySelectorAll('button')].find(row => row.textContent === '保留原声并改切');
  const apply = () => act(async () => applyButton()!.click());
  try {
    editor.open('voice-trim-original.pandastage', project);
    const before = editor.getSnapshot()!;
    const mix = editorialMixClips(before.project);
    await act(async () => root.render(createElement(Harness)));
    const disclosure = node.querySelector('details')!;
    await act(async () => {
      disclosure.open = true;
      disclosure.dispatchEvent(new Event('toggle', { bubbles: true }));
    });
    await choose('改切哪次出镜', voiced.id);
    await choose('保留哪次出镜的原声', voiced.id);
    const line = node.querySelector('option[value="' + adopted.dialogueIds[0] + '"]');
    expect(line?.textContent).toBe('待保护演法的台词');
    expect(node.textContent).not.toContain('现场当前演法');
    await choose('保留哪句对白', adopted.dialogueIds[0]!);
    expect(applyButton()?.disabled).toBe(true); // the sequence subtitle must be explicitly selected
    await choose('保留哪条作品字幕', cueId);
    await apply();
    expect(editor.getSnapshot()).toBe(before);
    expect(editor.history.getSnapshot().undoCount).toBe(0);
    await changeNumber('改切源出点', 900);
    expect(editor.getSnapshot()).toBe(before);
    await apply();
    expect(node.querySelector('[role="alert"]')?.textContent).toContain('应保留源 100–900 ms');
    expect(editor.getSnapshot()).toBe(before);
    expect(editor.history.getSnapshot().undoCount).toBe(0);

    await choose('改切哪次出镜', tail.id);
    await changeNumber('改切源入点', 25);
    await changeNumber('改切源出点', 700);
    expect(editor.getSnapshot()).toBe(before);
    await apply();
    const after = editor.getSnapshot()!;
    expect(after.revision).toBe(before.revision + 1);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editorialSequence(after.project)?.occurrences).toEqual([lead, voiced, { ...tail, sourceInMs: 25, sourceOutMs: 700 }]);
    expect(editorialSequence(after.project)?.subtitleCues).toEqual(editorialSequence(before.project)?.subtitleCues);
    expect(editorialMixClips(after.project)).toEqual(mix);

    await choose('改切哪次出镜', tail.id);
    await choose('保留哪次出镜的原声', voiced.id);
    await choose('保留哪句对白', adopted.dialogueIds[0]!);
    await choose('保留哪条作品字幕', cueId);
    await changeNumber('改切源出点', 675);
    await act(async () => editor.open('same-id-copied-project.pandastage', project));
    expect(node.querySelector('[role="alert"]')?.textContent).toContain('工程已变化');
    expect(applyButton()).toBeUndefined();
    expect(editor.getSnapshot()?.projectRoot).toBe('same-id-copied-project.pandastage');
    expect(editorialSequence(editor.getSnapshot()!.project)?.occurrences).toEqual([lead, voiced, tail]);
    expect(editor.history.getSnapshot().undoCount).toBe(0);
  } finally {
    await act(async () => root.unmount());
    editor.clear();
    node.remove();
    vi.unstubAllGlobals();
  }
});

it('reports every lost voice in the desktop command and asks before trimming a different line in the protected workbench', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const node = document.createElement('div');
  document.body.append(node);
  const root = createRoot(node);
  const shots = new ShotService();
  const base = shots.duplicate(shots.setDuration(buildProject(), IDS.shot, 1000), IDS.shot);
  const sequenceId = randomUUID(), assetId = randomUUID(), sessionId = randomUUID();
  const voice = { id: randomUUID(), shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1000, dialogueOffsetMs: 750 };
  const tail = { id: randomUUID(), shotId: base.shots.find(row => row.id !== IDS.shot)!.id, sourceInMs: 0, sourceOutMs: 800 };
  const created = new DialogueService().createManyTimed(ProjectSchema.parse({ ...base, assets: [...base.assets, {
    id: assetId, kind: 'audio', name: '原始录音', relativePath: 'assets/editorial-voice.wav', mimeType: 'audio/wav',
    durationMs: 1200, sha256: 'a'.repeat(64),
  }] }), { shotId: IDS.shot, lines: [
    { text: '受保护的第一句', speakerType: 'narrator', audioAssetId: assetId, startMs: 100, endMs: 500, audioEndMs: 500, offsetMs: 0 },
    { text: '也须提示的第二句', speakerType: 'narrator', audioAssetId: assetId, startMs: 600, endMs: 1000, audioEndMs: 1000, offsetMs: 500 },
  ] });
  const project = ProjectSchema.parse({ ...created.project, activeEditorialSequenceId: sequenceId,
    editorialSequences: [{ id: sequenceId, name: '两句原声', occurrences: [voice, tail] }],
  });
  const Harness = () => {
    const snapshot = useSyncExternalStore(editor.subscribe, editor.getSnapshot)!;
    return createElement(EditorialVoiceTrimControl, { snapshot, sequence: editorialSequence(snapshot.project)!,
      clock: editorialClock(snapshot.project), disabled: false });
  };
  const click = (selector: string) => act(async () => document.querySelector<HTMLButtonElement>(selector)!.click());
  async function choose(label: string, value: string) {
    const select = [...node.querySelectorAll('label')].find(row => row.textContent?.startsWith(label))!.querySelector('select')!;
    await act(async () => { select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })); });
  }
  try {
    editor.open('two-voice-trim.pandastage', project);
    const before = editor.getSnapshot()!;
    const session = { sessionId, projectId: project.id, instanceId: editor.getProjectInstanceId()! };
    const cli = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      requestId: randomUUID(), sessionId, deadlineMs: Date.now() + 5000, appVersion: 'test',
      command: { name: 'editorial.sequence', session, action: { kind: 'occurrences', sequenceId,
        expectedRevision: before.revision, occurrences: [voice, { ...tail, sourceOutMs: 249 }] } },
    }), () => false);
    expect(cli).toMatchObject({ ok: false, message: expect.stringMatching(/受保护的第一句.*1249–1250 ms[\s\S]*也须提示的第二句.*1350–1750 ms/u) });
    expect(editor.getSnapshot()).toBe(before);
    expect(editor.history.getSnapshot().undoCount).toBe(0);

    await act(async () => root.render(createElement(Harness)));
    const details = node.querySelector('details')!;
    await act(async () => { details.open = true; details.dispatchEvent(new Event('toggle', { bubbles: true })); });
    await choose('改切哪次出镜', tail.id);
    await choose('保留哪次出镜的原声', voice.id);
    await choose('保留哪句对白', created.dialogueIds[0]!);
    const input = [...node.querySelectorAll('label')].find(row => row.textContent?.startsWith('改切源出点'))!.querySelector('input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '500');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const apply = () => act(async () => [...node.querySelectorAll('button')].find(row => row.textContent === '保留原声并改切')!.click());
    await apply();
    expect(document.querySelector('[data-testid="confirm-dialog"]')?.textContent).toMatch(/也须提示的第二句.*1500–1750 ms/u);
    expect(document.querySelector('[data-testid="confirm-dialog-confirm"]')?.getAttribute('data-ui-variant')).toBe('danger');
    await click('[data-testid="confirm-dialog-cancel"]');
    expect(editor.getSnapshot()).toBe(before);
    expect(editor.history.getSnapshot().undoCount).toBe(0);
    await apply();
    await click('[data-testid="confirm-dialog-confirm"]');
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editorialMixClips(editor.getSnapshot()!.project)).toMatchObject([
      { startMs: 850, endMs: 1250, offsetMs: 0 }, { startMs: 1350, endMs: 1500, offsetMs: 500 },
    ]);
  } finally {
    await act(async () => root.unmount());
    editor.clear();
    node.remove();
    vi.unstubAllGlobals();
  }
});
