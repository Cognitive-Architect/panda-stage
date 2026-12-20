import { snapToFrame } from '../../src/domain/timeline/frame-grid';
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
import { buildProject, IDS } from '../unit/domain/testProject';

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

it('returns the same partial extraction receipt from native plan/save and reopens an independently editable tail', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-extract-pages-'));
  const root = path.join(folder, 'extraction.pandastage');
  try {
    const files = new ProjectService();
    const created = await files.create(root, { name: '独立配方分页' });
    const source = buildProject();
    const shot = source.shots[0]!;
    const actor = shot.layers.find(layer => layer.id === IDS.layerChar)!;
    const otherId = randomUUID();
    const shotBody = { ...shot, durationMs: 7000, layers: [...shot.layers, { ...actor, id: otherId, name: '另一个出镜', zIndex: actor.zIndex + 1 }],
      timelineEvents: Array.from({ length: 50 }, (_, i) => ({
        id: randomUUID(), layerId: i % 2 ? actor.id : otherId, type: 'expression' as const,
        expressionId: IDS.expressionAngry, startMs: i * 100, endMs: i * 100 + 42,
      })),
      camera: { mode: 'manual' as const, keys: Array.from({ length: 49 }, (_, index) => ({
        timeMs: snapToFrame(600 + index * 130, source.fps), centerX: 520, centerY: 300, zoom: 1.6,
        rotationDeg: 0, interpolationToNext: 'linear' as const,
      })) },
    };
    await files.save(root, { ...source, id: created.project.id, shots: [shotBody] });
    editor.open(root, (await files.openReadOnly(root)).project);
    const sessionId = randomUUID();
    const run = (command: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 10_000, sessionId,
      command: { ...command, session: { sessionId, projectId: created.project.id, instanceId: editor.getProjectInstanceId() },
        expectedRevision: editor.getSnapshot()!.revision },
    }), () => false);
    const plan = (selection: object) => {
      const receipt = run({ name: 'recipe.ensemble.extract.plan', ...selection });
      if (!receipt.ok) throw new Error(receipt.message);
      return receipt.data;
    };
    const save = (selection: object) => {
      const result = run({ name: 'recipe.ensemble.extract.apply', ...selection });
      if (!result.ok) throw new Error(result.message);
      return result.data;
    };
    const input = { shotId: shot.id, title: '表情节奏', layerIds: [actor.id, otherId], startMs: 0, endMs: 7000, kinds: ['expression'] };
    let before = editor.getSnapshot()!;
    const first = plan(input);
    type PageToken = { sourceHash: string; offset: number };
    type OmissionRow = { kind: string; objectId: string; fromMs: number; toMs: number; reason: string };
    type ExtractionReceipt = { sourceHash: string; remaining: { continuation: PageToken };
      omissions: OmissionRow[]; omissionsPage: { offset: number; continuation: PageToken | null } };
    const firstReceipt = first.receipt as ExtractionReceipt;
    expect(firstReceipt).toMatchObject({ totalSteps: 50, remaining: { steps: 2, fromMs: 4800 }, omittedCount: 49,
      omissionsPage: { offset: 0, continuation: { offset: 48, sourceHash: firstReceipt.sourceHash } } });
    expect(firstReceipt.omissions).toHaveLength(48);
    const finalOmission = firstReceipt.omissionsPage.continuation!;
    expect(run({ name: 'recipe.ensemble.extract.plan', ...input, omissionContinuation: { ...finalOmission, offset: 47 } }))
      .toMatchObject({ ok: false, message: expect.stringContaining('有效分页边界') });
    const omissionTail = plan({ ...input, omissionContinuation: finalOmission });
    const tailReceipt = omissionTail.receipt as ExtractionReceipt;
    expect(tailReceipt.omissionsPage).toEqual({ offset: 48, continuation: null });
    expect([...firstReceipt.omissions, ...tailReceipt.omissions]).toEqual(shotBody.camera.keys.map(key => ({
      kind: 'camera-key', objectId: shot.id, fromMs: key.timeMs, toMs: key.timeMs, reason: 'unportable-key',
    })));
    expect(tailReceipt.remaining).toEqual(firstReceipt.remaining);
    expect(editor.getSnapshot()).toBe(before);
    expect(save({ ...input, expectedSourceHash: firstReceipt.sourceHash }).receipt).toEqual(first.receipt);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    const tail = { ...input, title: '末次反应', continuation: firstReceipt.remaining.continuation };
    const nativeBefore = editor.getSnapshot()!.project;
    editor.updateProject({ ...nativeBefore, characters: nativeBefore.characters.map(character =>
      character.id === IDS.character && character.mode === 'single-image' ? { ...character, expressions: character.expressions.map(expression =>
        expression.id === IDS.expressionAngry ? { ...expression, assetId: IDS.assetChar } : expression) } : character) },
    '修改原表情图片但保留同名同ID');
    const changed = editor.getSnapshot();
    const beforeRejectedApply = editor.history.getSnapshot().undoCount;
    expect(editor.getSnapshot()?.project.shots).toEqual(nativeBefore.shots);
    expect(run({ name: 'recipe.ensemble.extract.apply', ...tail })).toMatchObject({ ok: false,
      message: expect.stringContaining('来源或提取条件已变化') });
    expect(run({ name: 'recipe.ensemble.extract.plan', ...input, omissionContinuation: finalOmission })).toMatchObject({ ok: false,
      message: expect.stringContaining('来源或提取条件已变化') });
    expect(editor.getSnapshot()).toBe(changed);
    expect(editor.history.getSnapshot().undoCount).toBe(beforeRejectedApply);
    expect(editor.undo()).toBe(true);
    before = editor.getSnapshot()!;
    const remaining = plan(tail);
    expect(plan({ ...tail, omissionContinuation: finalOmission }).receipt).toMatchObject({
      remaining: null, omissionsPage: { offset: 48, continuation: null }, omissions: tailReceipt.omissions,
    });
    expect(remaining.receipt).toMatchObject({ pageStartMs: 4800, remaining: null,
      provenance: [{ ordinal: 48, source: { objectId: shotBody.timelineEvents[48]!.id } },
        { ordinal: 49, source: { objectId: shotBody.timelineEvents[49]!.id } }],
    });
    expect(editor.getSnapshot()).toBe(before);
    const second = save(tail);
    expect(second.receipt).toEqual(remaining.receipt);
    expect(editor.history.getSnapshot().undoCount).toBe(2);
    await files.save(root, editor.getSnapshot()!.project);
    editor.clear();
    const reopened = (await files.openReadOnly(root)).project;
    expect(reopened.shots).toEqual(before.project.shots);
    expect(reopened.actionRecipes?.find(recipe => recipe.id === second.recipeId)?.ensemble?.steps
      .map(step => [step.kind, step.offsetMs])).toEqual([['expression', 0], ['expression', 100]]);
  } finally {
    editor.clear();
    await rm(folder, { recursive: true, force: true });
  }
});
