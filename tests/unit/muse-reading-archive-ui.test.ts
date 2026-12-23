// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { MuseReadingArchiveControl } from '../../src/renderer/features/shots/MuseReadingArchiveControl';
import { buildProject } from './domain/testProject';

it('requires explicit segment permission, reads only selected text and keeps restricted citations distinct', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  editorProjectStore.open('C:/test/source.pandastage', buildProject());
  const snapshot = editorProjectStore.getSnapshot()!, workId = crypto.randomUUID();
  const at = { chapter: '第一章', start: 1, end: 3 };
  const source = { workId, title: '原著', version: 'v1', readThrough: at,
    excerpts: [{ key: 'first', at, text: '旧怀表' }], claims: [], clues: [], links: [] };
  const session = { sessionId: crypto.randomUUID(), projectId: snapshot.project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const list = { workId, version: 'v1', title: '正式阅读原著', count: 1, revision: 1, readThrough: at,
    rows: [{ key: 'segment-1', at, retain: 'citation' }], nextOffset: null };
  const bridge = vi.fn(async (command: { name: string; action?: { kind: string } }) => {
    if (command.name === 'query') return { ok: true, data: { session } };
    if (command.action?.kind === 'list') return { ok: true, data: list };
    if (command.action?.kind === 'append') return { ok: true, data: { ...list, count: 2, revision: 2, readThrough: { chapter: '第二章', start: 4, end: 5 } } };
    return { ok: true, data: { ...list, excerpts: [], citations: [{ key: 'segment-1', at, citation: '许可引用' }] } };
  });
  vi.stubGlobal('pandaStage', { desktopAutomation: { rehearsal: bridge } });
  const button = (label: string) => [...host.querySelectorAll('button')].find(row => row.textContent?.startsWith(label))!;
  const label = (text: string) => [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith(text))!;
  const enter = (name: string, value: string) => act(async () => {
    const control = label(name).querySelector('input,textarea')!;
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(control), 'value')!.set!.call(control, value);
    control.dispatchEvent(new Event('input', { bubbles: true }));
  });
  try {
    await act(async () => root.render(createElement(MuseReadingArchiveControl, { snapshot, source, disabled: false })));
    await act(async () => button('查看目录').click());
    expect(host.textContent).toContain('仅获准引用');
    expect(host.querySelector('textarea[aria-label="所选原著依据"]')).toBeNull();
    await act(async () => label('第一章').querySelector('input')!.click());
    await act(async () => button('取所选').click());
    const selected = JSON.parse(host.querySelector<HTMLTextAreaElement>('textarea[aria-label="所选原著依据"]')!.value);
    expect(selected).toMatchObject({ workId, version: 'v1', title: '正式阅读原著', citations: [{ citation: '许可引用' }] });
    await enter('章', '第二章'); await enter('此段获准原文', '怀表');
    expect(button('保存此段').disabled).toBe(true);
    await act(async () => label('确认本段').querySelector('input')!.click());
    expect(button('保存此段').disabled).toBe(false);
    await act(async () => button('保存此段').click());
    expect(bridge).toHaveBeenCalledWith(expect.objectContaining({
      name: 'source.archive', expectedRevision: snapshot.revision,
      action: { kind: 'append', expectedRevision: 1, title: '原著',
        segment: { retain: 'excerpt', authorized: true, at: { chapter: '第二章', start: 4, end: 5 }, text: '怀表' } },
    }));
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
  } finally { act(() => root.unmount()); editorProjectStore.clear(); host.remove(); vi.unstubAllGlobals(); }
});
