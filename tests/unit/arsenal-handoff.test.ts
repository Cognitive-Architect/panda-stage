import { afterEach, expect, it } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { editShotApproval } from '../../src/domain/services/ShotFinalService';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { buildProject, IDS } from './domain/testProject';

function query(options: Record<string, unknown> = {}) {
  const request = DesktopAutomationRendererRequestSchema.parse({
    requestId: crypto.randomUUID(), sessionId: crypto.randomUUID(), appVersion: '0.1.0', deadlineMs: Date.now() + 5000,
    command: { name: 'query', target: { kind: 'arsenal-handoff', shotId: IDS.shot, ...options } },
  });
  return executeDesktopAutomation(request, () => false);
}

afterEach(() => editorProjectStore.clear());

it('recovers actual cast, camera, unfinished work and recorded choices without changing a reopened shot', () => {
  const project = buildProject();
  const shot = project.shots[0]!;
  shot.storyboard = { phase: 'formal', castPlan: '保留掌柜的算盘', actionPlan: '先看一眼再转身' };
  shot.creativeIntents = [{ id: crypto.randomUUID(), kind: 'sfx', name: '门外巨响', startMs: 500, endMs: 1000 }];
  shot.layers[1]!.locked = true;
  shot.layers[2]!.name = '掌柜';
  shot.timelineEvents.push({ id: crypto.randomUUID(), type: 'visibility', layerId: IDS.layerChar,
    startMs: 500, endMs: 500, visible: false, switchClock: 'frame' });
  const original = ProjectSchema.parse(JSON.parse(JSON.stringify(project)));
  editorProjectStore.open('D:/handoff.pandastage', original);
  const before = editorProjectStore.getSnapshot();
  expect(query({ timeMs: 500, search: '掌柜' })).toMatchObject({ ok: true, data: {
    dirty: false, shotId: IDS.shot, timeMs: 500, frameIndex: 12, approval: null,
    camera: { mode: 'static' }, backgroundLayerId: IDS.layerBg,
    storyboard: { castPlan: '保留掌柜的算盘' },
    counts: { lockedLayers: 1, pending: 1, actors: 1 }, total: 1,
    items: [{ kind: 'layer', layerId: IDS.layerChar, characterId: IDS.character, name: '掌柜', visible: false }],
  } });
  expect(query({ search: '巨响' })).toMatchObject({ ok: true, data: {
    items: [{ kind: 'pending', name: '门外巨响', startMs: 500, endMs: 1000 }],
  } });
  expect(query({ limit: 2 })).toMatchObject({ ok: true, data: { total: 4, nextOffset: 2 } });
  expect(query({ timeMs: shot.durationMs })).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
  expect(editorProjectStore.getSnapshot()).toBe(before);
});

it('uses the existing approval status and distinguishes a changed input from a current final shot', () => {
  const project = editShotApproval(buildProject(), IDS.shot, 'finalize');
  editorProjectStore.open('D:/first.pandastage', project);
  expect(query()).toMatchObject({ ok: true, data: { approval: { status: 'approved' } } });
  const revised = structuredClone(project);
  revised.characters[0]!.name = '另一位演员';
  editorProjectStore.open('D:/second.pandastage', revised);
  expect(query()).toMatchObject({ ok: true, data: { approval: { status: 'review', changed: ['cast'] } } });
  expect(query({ shotId: crypto.randomUUID() })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
});
