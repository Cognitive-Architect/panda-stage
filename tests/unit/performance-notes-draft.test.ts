// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { PerformanceNotesDialog } from '../../src/renderer/shell/PerformanceNotesDialog';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject } from './domain/testProject';

it('keeps the private draft on Escape and failed save until the author explicitly discards it', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const project = buildProject();
  const session = { sessionId: crypto.randomUUID(), projectId: project.id, instanceId: 1 };
  const rehearsal = vi.fn().mockResolvedValueOnce({ ok: true, data: { session } })
    .mockResolvedValueOnce({ ok: false, message: '私稿保存冲突' });
  vi.stubGlobal('pandaStage', { project: { seriesPerformance: async () => ({ ok: true, data: { links: [] } }) },
    desktopAutomation: { rehearsal } });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const close = vi.fn();
  const click = (text: string) => act(async () => {
    [...document.querySelectorAll('button')].find(button => button.textContent === text)!.click();
  });
  const edit = (label: string, value: string) => act(async () => {
    const field = [...host.querySelectorAll('label')].find(item => item.textContent?.startsWith(label))!
      .querySelector('input, textarea')!;
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
  try {
    editorProjectStore.open('notes.pandastage', project);
    await act(async () => root.render(createElement(PerformanceNotesDialog, {
      snapshot: editorProjectStore.getSnapshot()!, openInstanceId: 1, shotId: null, onClose: close,
    })));
    await click('关闭');
    expect(close).toHaveBeenCalledOnce();
    close.mockClear();
    await edit('这次操作编号', crypto.randomUUID());
    await edit('希望怎么做', '保留这一句');
    await edit('实际发生了什么', '试拍失败');
    await act(async () => { host.querySelector('dialog')!.dispatchEvent(new Event('cancel', { cancelable: true })); });
    await click('继续编辑');
    expect(host.querySelector('dialog')!.open).toBe(true);
    await click('保存本机私稿');
    expect(host.textContent).toContain('私稿保存冲突');
    await click('关闭');
    expect(close).not.toHaveBeenCalled();
    expect([...host.querySelectorAll('textarea')].some(field => field.value === '保留这一句')).toBe(true);
    await click('放弃并关闭');
    expect(close).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});
