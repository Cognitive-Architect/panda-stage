// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it } from 'vitest';
import { lazySurface } from '../../src/renderer/ui/lazySurface';

function mount() {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  return { host, root };
}

afterEach(() => {
  document.body.replaceChildren();
});

it('loads only on opening and reuses the code with the current selection on reopening', async () => {
  let loaded = false;
  const Panel = lazySurface(async () => {
    if (loaded) throw new Error('second fetch unavailable');
    loaded = true;
    return ({ shot }: { shot: string }) => createElement('p', null, shot);
  });
  const { host, root } = mount();
  try {
    const first = createElement(Panel, { shot: '镜头一' });
    expect(loaded).toBe(false);
    await act(async () => root.render(first));
    expect(host.textContent).toBe('镜头一');
    await act(async () => root.render(null));
    await act(async () => root.render(createElement(Panel, { shot: '镜头二' })));
    expect(host.textContent).toBe('镜头二');
  } finally {
    act(() => root.unmount());
  }
});

it('keeps the neighboring draft and focus intact when loading fails, then retries in place', async () => {
  let online = false;
  const Panel = lazySurface(async () => {
    if (!online) throw new Error('file unavailable');
    return () => createElement('p', null, '预览');
  });
  const { host, root } = mount();
  try {
    await act(async () => root.render(createElement('div', null,
      createElement('input'), createElement(Panel))));
    const draft = host.querySelector('input')!;
    draft.value = '未提交';
    draft.focus();
    const retry = host.querySelector('button')!;
    expect(retry.textContent).toBe('重试');
    online = true;
    await act(async () => retry.click());
    expect(host.textContent).toBe('预览');
    expect(document.activeElement).toBe(draft);
    expect(host.querySelector('input')?.value).toBe('未提交');
  } finally {
    act(() => root.unmount());
  }
});

it('lets Escape dismiss a pending modal without a late load stealing focus', async () => {
  const { host, root } = mount();
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const Modal = lazySurface<{ close(): void }>(async () => {
    await pending;
    return () => createElement('input', { autoFocus: true });
  }, props => props.close);
  const close = () => root.render(createElement('button', null, '编辑'));
  try {
    await act(async () => root.render(createElement(Modal, { close })));
    const dialog = host.querySelector('dialog')!;
    expect(dialog.open).toBe(true);
    await act(async () => { dialog.dispatchEvent(new Event('cancel', { cancelable: true })); });
    const edit = host.querySelector('button')!;
    edit.focus();
    await act(async () => finish());
    expect(host.textContent).toBe('编辑');
    expect(document.activeElement).toBe(edit);
  } finally {
    act(() => root.unmount());
  }
});

it('can leave a failed inline tool through its original close action', async () => {
  const { host, root } = mount();
  const Tool = lazySurface<{ onClose(): void }>(async () => { throw new Error('offline'); }, props => props.onClose, 'inline');
  try {
    const onClose = () => root.render(createElement('p', null, '属性'));
    await act(async () => root.render(createElement(Tool, { onClose })));
    expect(host.querySelector('dialog')).toBeNull();
    const cancel = [...host.querySelectorAll('button')].find(button => button.textContent === '取消');
    expect(cancel).toBeDefined();
    await act(async () => cancel!.click());
    expect(host.textContent).toBe('属性');
  } finally {
    act(() => root.unmount());
  }
});
