import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { DialogueService, ProjectSchema, planScriptPerformance } from '../../src/domain';
import { captureGenesisScriptSource } from '../../src/domain/scene/genesisScriptUpdate';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { buildProject } from '../unit/domain/testProject';

it('previews a saved script link read-only and adopts one line with the original recording still byte-identical across save/reopen', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'script-line-revision-'));
  const root = path.join(dir, 'revision.pandastage');
  try {
    const projects = new ProjectService();
    const empty = (await projects.create(root, { name: '单句改稿' })).project;
    const original = ProjectSchema.parse(captureGenesisScriptSource(planScriptPerformance({ ...buildProject(), id: empty.id, shots: [] },
      '镜头：开场\n背景：背景\n出场：熊猫\n时长：4s\n对白：\n熊猫：原句。\n熊猫：原句。', { bindSpeakerInstances: true })));
    const source = original.genesisScriptSources![0]!;
    const shot = original.shots[0]!;
    const line = shot.dialogues[1]!;
    const assetId = randomUUID();
    const wav = Buffer.alloc(44 + 8000 * 2);
    wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28);
    wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
    for (let i = 0; i < 8000; i++) wav.writeInt16LE(Math.round(3000 * Math.sin(i / 5)), 44 + i * 2);
    await writeFile(path.join(root, 'assets', 'voice.wav'), wav);
    const withAudio = ProjectSchema.parse({ ...original, assets: [...original.assets, {
      id: assetId, kind: 'audio', name: '原录音', relativePath: 'assets/voice.wav', mimeType: 'audio/wav', durationMs: 1000,
      sha256: createHash('sha256').update(wav).digest('hex'),
    }] });
    const project = new DialogueService().bindAudio(withAudio, { shotId: shot.id, dialogueId: line.id, assetId, sourceStartMs: 0, sourceEndMs: 300 });
    await projects.save(root, project);
    editor.open(root, (await projects.openReadOnly(root)).project);
    const before = editor.getSnapshot()!;
    const sessionId = randomUUID();
    const session = { sessionId, projectId: before.project.id, instanceId: editor.getProjectInstanceId()! };
    const call = (command: unknown) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      sessionId, requestId: randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test', command,
    }), () => false);
    const args = { session, expectedRevision: before.revision, shotId: shot.id, dialogueId: line.id, sourceId: source.id, text: '第二句新稿。' };
    expect(call({ name: 'dialogue.script-line.plan', ...args })).toMatchObject({ ok: true, data: { changed: false, originalText: '原句。', currentText: '原句。', nextText: '第二句新稿。', recording: [{ assetId }] } });
    expect(editor.getSnapshot()).toBe(before);
    expect(call({ name: 'dialogue.script-line.apply', ...args, expectedCurrentText: '第一句旧稿。' })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(editor.getSnapshot()).toBe(before);
    expect(call({ name: 'dialogue.script-line.apply', ...args, expectedCurrentText: '原句。' })).toMatchObject({ ok: true, data: { changed: true } });
    expect(call({ name: 'dialogue.script-line.apply', ...args, expectedCurrentText: '原句。' })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    await projects.save(root, editor.getSnapshot()!.project);
    const reopened = (await projects.openReadOnly(root)).project;
    expect(reopened.shots).toEqual(before.project.shots.map(row => row.id === shot.id ? { ...row,
      dialogues: row.dialogues.map(dialogue => dialogue.id === line.id ? { ...dialogue, text: '第二句新稿。' } : dialogue) } : row));
    expect(reopened.genesisScriptSources).toEqual(before.project.genesisScriptSources);
    expect(await readFile(path.join(root, 'assets', 'voice.wav'))).toEqual(wav);
  } finally { editor.clear(); await rm(dir, { recursive: true, force: true }); }
});
