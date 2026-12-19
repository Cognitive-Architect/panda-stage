import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { ensembleExchangeFixture } from '../helpers/ensembleExchangeFixture';

it('retains an approved reusable exchange, previews late release, applies one history entry and reopens one native cue', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-exchange-'));
  const root = path.join(dir, '争抢工资条.pandastage');
  try {
    const service = new ProjectService();
    const created = await service.create(root, { name: '争抢' });
    const f = ensembleExchangeFixture();
    await service.save(root, { ...f.project, id: created.project.id });
    editor.open(root, (await service.openReadOnly(root)).project);
    const sessionId = randomUUID(), preview = vi.fn(() => true);
    const run = (command: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 10_000, sessionId,
      command: { ...command, session: { sessionId, projectId: created.project.id, instanceId: editor.getProjectInstanceId() },
        expectedRevision: editor.getSnapshot()!.revision },
    }), preview);
    const captured = run({ name: 'recipe.ensemble.exchange.capture', shotId: f.shotId, title: '鸡腿局部', input: f.capture });
    if (!captured.ok) throw new Error(captured.message);
    const acceptedSource = editor.getSnapshot()!.project.shots.find(row => row.id === f.shotId)!;
    const runInput = { shotId: f.targetId, recipeId: captured.data.recipeId, startMs: frameTimeMs(1),
      slotBindings: f.slotBindings, exchange: f.config };
    const before = editor.getSnapshot()!;
    expect(run({ name: 'recipe.ensemble.preview', run: runInput })).toMatchObject({ ok: true,
      data: { previewed: true, exchangeReceipt: { kind: 'full', releaseFrame: 12, landingFrame: f.capture.landingFrame } },
    });
    expect(preview).toHaveBeenCalledOnce();
    expect(editor.getSnapshot()).toBe(before);
    expect(run({ name: 'recipe.ensemble.apply', run: runInput })).toMatchObject({ ok: true });
    expect(editor.history.getSnapshot().undoCount).toBe(2);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots).toEqual(before.project.shots);
    expect(editor.redo()).toBe(true);
    await service.save(root, editor.getSnapshot()!.project);
    editor.clear();
    const reopened = (await service.openReadOnly(root)).project;
    const target = reopened.shots.find(row => row.id === f.targetId)!;
    expect(reopened.shots.find(row => row.id === f.shotId)).toEqual(acceptedSource);
    expect(target.effectCues).toHaveLength(1);
    expect(target.audioClips.map(row => row.assetId)).toEqual([f.config.soundId]);
    expect(reopened.actionRecipes?.[0]?.ensemble?.exchange).toBeDefined();
  } finally {
    editor.clear();
    await rm(dir, { recursive: true, force: true });
  }
});
