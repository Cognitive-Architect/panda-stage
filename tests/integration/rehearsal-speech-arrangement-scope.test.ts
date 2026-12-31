// @vitest-environment happy-dom
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { act, createElement, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { DialogueService, ProjectSchema, ShotService, type Project } from '../../src/domain';
import { editShotApproval } from '../../src/domain/services/ShotFinalService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { RehearsalWorkbench } from '../../src/renderer/shell/RehearsalWorkbench';
import { createDirectorReceiptChecks } from '../../src/renderer/shell/directorReceiptChecks';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { buildProject, IDS } from '../unit/domain/testProject';

it('compares and adopts one shot or selected character’s automatic lines as a single undo, retaining authored and protected content', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const temp = await mkdtemp(path.join(os.tmpdir(), 'speech-arrangement-scope-'));
  const projectRoot = path.join(temp, 'arrangement.pandastage');
  const projects = new ProjectService();
  const created = await projects.create(projectRoot, { name: '演法范围' });
  const original = buildProject();
  const voiceId = randomUUID(), characterId = randomUUID(), expressionId = randomUUID(), otherLayerId = randomUUID(), lockedLayerId = randomUUID();
  const actor = original.characters[0]!, layer = original.shots[0]!.layers.find(row => row.id === IDS.layerChar)!;
  const audioId = randomUUID();
  let project = ProjectSchema.parse({
    ...original, id: created.project.id,
    assets: [...original.assets, { id: audioId, kind: 'audio', name: '录音', relativePath: 'assets/original.wav', mimeType: 'audio/wav', durationMs: 2000 }],
    characters: [...original.characters, { ...actor, id: characterId, name: '另一个角色', defaultVoiceProfileId: voiceId, baseAssetId: IDS.assetChar2,
      expressions: [{ id: expressionId, name: '常态', assetId: IDS.assetChar2 }], defaultExpressionId: expressionId }],
    voiceProfiles: [...original.voiceProfiles, { ...original.voiceProfiles[0], id: voiceId, characterId }],
    shots: [{ ...original.shots[0], layers: [...original.shots[0]!.layers,
      { ...layer, id: lockedLayerId, name: '锁定角色', locked: true, zIndex: 3 },
      { ...layer, id: otherLayerId, name: '另一个角色', source: { kind: 'character', characterId, expressionId }, zIndex: 4 }],
      timelineEvents: [{ id: randomUUID(), layerId: IDS.layerChar, type: 'mouth-cue', state: 'rest', startMs: 200, endMs: 200 }],
    }],
  });
  const service = new DialogueService();
  project = service.createManyTimed(project, { shotId: IDS.shot, lines: [
    { text: '第一句', characterId: IDS.character, speakerLayerId: IDS.layerChar, startMs: 0, endMs: 400, audioAssetId: audioId },
    { text: '第二句', characterId: IDS.character, speakerLayerId: IDS.layerChar, startMs: 400, endMs: 800, audioAssetId: audioId, offsetMs: 400 },
    { text: '导演已指定', characterId: IDS.character, speakerLayerId: IDS.layerChar, startMs: 800, endMs: 1200 },
    { text: '关闭自动', characterId: IDS.character, speakerLayerId: IDS.layerChar, startMs: 1200, endMs: 1600, presentation: { autoSpeechDisabled: true } },
    { text: '锁定句', characterId: IDS.character, speakerLayerId: lockedLayerId, startMs: 1600, endMs: 2000 },
    { text: '另外角色', characterId, speakerLayerId: otherLayerId, startMs: 2000, endMs: 2400 },
    { text: '心声', characterId, speakerLayerId: otherLayerId, startMs: 2400, endMs: 2800, voiceContext: 'thought' },
  ] }).project;
  const explicitId = project.shots[0]!.dialogues[2]!.id;
  project = service.update(project, { shotId: IDS.shot, dialogueId: explicitId, speechPerformance: 'angry' });
  project = new ShotService().duplicate(project, IDS.shot);
  project = editShotApproval(project, project.shots[1]!.id, 'finalize');
  editor.open(projectRoot, project);
  shotStore.select(IDS.shot);
  const before = editor.getSnapshot()!;
  const shotBefore = before.project.shots[0]!;
  const undoBefore = editor.history.getSnapshot().undoCount;
  const sessionId = randomUUID();
  const previews: Project[] = [];
  const requests: Record<string, unknown>[] = [];
  vi.stubGlobal('pandaStage', { desktopAutomation: { rehearsal: async (command: { name: string; action?: Record<string, unknown> }) => {
    if (command.action?.kind === 'list-drafts') return { ok: true, data: { summaries: [], total: 0 } };
    if (command.action) requests.push(command.action);
    const request = { sessionId, requestId: randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test', command };
    let confirmationId: unknown;
    if (command.action?.kind === 'confirm') {
      const ready = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({ ...request,
        prepareRehearsalConfirmation: true }), () => false);
      if (!ready.ok) throw Error(ready.message);
      confirmationId = ready.data.confirmationId;
    }
    const result = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({ ...request,
      ...(typeof confirmationId === 'string' && { rehearsalConfirmationId: confirmationId }) }), preview => {
      previews.push(preview); return true;
    });
    return result;
  } } });
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const checks = createDirectorReceiptChecks(editor.getProjectInstanceId()!);
  const Harness = () => {
    const snapshot = useSyncExternalStore(editor.subscribe, editor.getSnapshot)!;
    return createElement(RehearsalWorkbench, { projectId: snapshot.project.id, shot: snapshot.project.shots[0]!,
      characters: snapshot.project.characters, assets: snapshot.project.assets, shots: snapshot.project.shots,
      revision: snapshot.revision, visible: true, onClose: () => {}, receiptChecks: checks });
  };
  const button = (label: string, scope: ParentNode = container) => [...scope.querySelectorAll('button')].find(row => row.textContent === label);
  const click = async (label: string, scope: ParentNode = container) => {
    const control = button(label, scope);
    expect(control, label).toBeDefined();
    expect(control!.disabled).toBe(false);
    await act(async () => control!.click());
  };
  const candidate = (label: string) => [...container.querySelectorAll('[aria-label="当前候选"] .rehearsal-workbench-row')].find(row => row.textContent?.includes(label))!;
  const expected = (indices: number[], arrangement: 'classic' | 'natural' | 'refined') => ({
    ...shotBefore, dialogues: shotBefore.dialogues.map((line, index) => indices.includes(index) ? { ...line, speechArrangement: arrangement } : line),
  });
  try {
    await act(async () => root.render(createElement(Harness)));
    await click('试演三档（本镜该角色）');
    expect(editor.getSnapshot()).toBe(before);
    expect(editor.history.getSnapshot().undoCount).toBe(undoBefore);
    const roleCandidate = candidate('经典沙雕');
    expect(roleCandidate?.textContent).toContain('本镜 · 熊猫 · 2 句');
    await click('预览', roleCandidate);
    expect(previews.at(-1)?.shots[0]).toEqual(expected([0, 1], 'classic'));
    expect(previews.at(-1)?.shots[1]).toEqual(before.project.shots[1]);
    expect(editor.getSnapshot()).toBe(before);

    await click('试演三档（本镜）');
    expect(editor.getSnapshot()).toBe(before);
    for (const [label, arrangement] of [['经典沙雕', 'classic'], ['自然表演', 'natural'], ['精细演出', 'refined']] as const) {
      const row = candidate(label);
      expect(row).toBeDefined();
      await click('预览', row);
      expect(previews.at(-1)?.shots[0]).toEqual(expected([0, 1, 5], arrangement));
      expect(previews.at(-1)?.shots[1]).toEqual(before.project.shots[1]);
      expect(editor.getSnapshot()).toBe(before);
    }
    await click('采纳', candidate('精细演出'));
    const accepted = editor.getSnapshot()!;
    expect(accepted.project.shots[0]).toEqual(expected([0, 1, 5], 'refined'));
    expect(accepted.project.shots[1]).toEqual(before.project.shots[1]);
    expect(accepted.project.shotFinals).toEqual(before.project.shotFinals);
    expect(editor.history.getSnapshot().undoCount).toBe(undoBefore + 1);
    await act(async () => { expect(editor.undo()).toBe(true); });
    expect(editor.getSnapshot()!.project).toEqual(before.project);
    await act(async () => { expect(editor.redo()).toBe(true); });
    expect(editor.getSnapshot()!.project).toEqual(accepted.project);
    await projects.save(projectRoot, accepted.project, accepted.revision);
    const saved = await projects.open(projectRoot);
    expect(saved.project.shots[0]).toEqual(accepted.project.shots[0]);
    expect(saved.project.shots[1]).toEqual(accepted.project.shots[1]);

    await click('试演三档（本镜）');
    await click('预览', candidate('恢复原有演法'));
    expect(previews.at(-1)?.shots[0]).toEqual(shotBefore);
    expect(editor.getSnapshot()!.project).toEqual(accepted.project);
    expect(requests.filter(action => action.kind === 'start')).toHaveLength(3);
    await click('采纳', candidate('恢复原有演法'));
    expect(editor.getSnapshot()!.project.shots[0]).toEqual(shotBefore);
    expect(editor.history.getSnapshot().undoCount).toBe(undoBefore + 2);
    await act(async () => { editor.editProject(value => editShotApproval(value, IDS.shot, 'finalize')); });
    expect(button('试演三档（本镜）')!.disabled).toBe(true);
    expect(button('试演三档（本镜该角色）')!.disabled).toBe(true);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    editor.clear();
    vi.unstubAllGlobals();
    await rm(temp, { recursive: true, force: true });
  }
});
