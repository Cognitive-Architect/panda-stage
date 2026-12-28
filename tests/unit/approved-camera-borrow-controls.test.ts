// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { randomUUID } from 'node:crypto';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { CameraBorrowControl } from '../../src/renderer/features/canvas/CameraBorrowControl';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { cameraBorrowFixture } from '../helpers/cameraBorrowFixture';

it('uses the same approved scene reference in catalog, preview and apply, clearing stale selections when edited', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const { target, old } = cameraBorrowFixture();
  const selection = { seriesId: 'series', sourceEpisodeId: 'source', resourceRecordId: 'resource',
    shotId: old.shots[0]!.id, layerId: randomUUID(), eventId: randomUUID(), startMs: 0, endMs: 500, token: '1'.repeat(64) };
  const entryIds = [randomUUID(), randomUUID(), randomUUID()], marker = randomUUID(), sequenceId = randomUUID();
  editorProjectStore.open('/approved-camera.pandastage', target);
  const snapshot = editorProjectStore.getSnapshot()!;
  const session = { projectId: target.id, instanceId: editorProjectStore.getProjectInstanceId(), sessionId: randomUUID() };
  const invoke = vi.fn().mockImplementation(async request => request.name === 'query' ? { ok: true, data: { session } } :
    request.action.kind === 'source' ? { ok: true, data: { projectName: '原戏', sequences: [{ sequenceId, label: '正式三段',
      eligibleFirstIds: [entryIds[0]], entries: entryIds.map((id, i) => ({ id, label: '原镜', startMs: i * 167,
        endMs: (i + 1) * 167, markers: i === 1 ? [{ id: marker, name: '反应', timeMs: 250 }] : [] })) }],
      approvedHistory: { selection, sourceProjectSha256: '4'.repeat(64), purpose: '门边', reason: '反应近景', conditions: '原速', scope: 'series' } } } :
      request.action.kind === 'plan' ? { ok: true, data: { status: 'planned', planDigest: '2'.repeat(64), targetCuts: [100, 200], previewed: true } } :
      { ok: true, data: { status: 'applied' } });
  vi.stubGlobal('pandaStage', { desktopAutomation: { rehearsal: invoke } });
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const click = (name: string) => act(async () => [...container.querySelectorAll('button')].find(el => el.textContent === name)!.click());
  const select = (prefix: string, value: string) => act(async () => {
    const field = [...container.querySelectorAll('label')].find(el => el.textContent?.startsWith(prefix))!.querySelector('select')!;
    field.value = value; field.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const paste = (value: string) => act(async () => {
    const field = container.querySelector('textarea')!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
  try {
    await act(async () => root.render(createElement(CameraBorrowControl, { snapshot, shot: target.shots[0]!, timeMs: 1500, suspended: false })));
    await select('来源', 'approved');
    await paste(JSON.stringify(selection));
    await click('核对认可范围和连续三段');
    expect(invoke).toHaveBeenLastCalledWith(expect.objectContaining({ action: { kind: 'source', approvedHistory: selection } }));
    expect(container.textContent).toContain('反应近景');
    await select('原戏 · 原顺序', sequenceId);
    await select('连续三段的首段', entryIds[0]!);
    await select('原戏对应事件', entryIds[1] + ':' + marker);
    await click('手动用当前帧对齐');
    await click('检查并原速预览');
    expect(invoke).toHaveBeenLastCalledWith(expect.objectContaining({ action: expect.objectContaining({
      kind: 'plan', source: expect.objectContaining({ approvedHistory: selection, firstId: entryIds[0] }), previewInEditor: true,
    }) }));
    await click('保存为新摄影方案');
    expect(invoke).toHaveBeenLastCalledWith(expect.objectContaining({ action: expect.objectContaining({
      kind: 'apply', source: expect.objectContaining({ approvedHistory: selection }), expectedPlanDigest: '2'.repeat(64),
    }) }));
    invoke.mockResolvedValueOnce({ ok: true, data: { session } }).mockResolvedValueOnce({ ok: false, message: '认可已撤回' });
    await click('核对认可范围和连续三段');
    expect(container.textContent).toContain('认可已撤回');
    expect(container.textContent).not.toContain('反应近景');
    await paste(JSON.stringify({ ...selection, token: '3'.repeat(64) }));
    expect(container.textContent).not.toContain('反应近景');
    expect([...container.querySelectorAll('button')].find(el => el.textContent === '检查并原速预览')?.disabled).toBe(true);
  } finally { await act(async () => root.unmount()); container.remove(); editorProjectStore.clear(); vi.unstubAllGlobals(); }
});
