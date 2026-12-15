// @vitest-environment happy-dom
import { act, createElement, useSyncExternalStore } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { AutoScenePanel } from '../../src/renderer/features/shots/AutoScenePanel';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject } from './domain/testProject';

let host: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(async () => {
  if (root) {
    const current = root;
    root = null;
    await act(async () => current.unmount());
  }
  host?.remove();
  host = null;
  editorProjectStore.clear();
});

function setText(element: HTMLTextAreaElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(element, value);
  element.dispatchEvent(new Event('input', { bubbles: true }));
}

function dispatchPaste(element: HTMLTextAreaElement, text: string): void {
  element.setSelectionRange(0, element.value.length);
  const event = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
  Object.defineProperty(event, 'clipboardData', {
    value: { getData: (type: string) => (type === 'text/plain' ? text : '') },
  });
  element.dispatchEvent(event);
}

async function mountQuickAutoScene(initialProps: {
  active?: boolean;
  panelVisible?: boolean;
  playbackActive?: boolean;
} = {}) {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const project = buildProject();
  const projectRoot = 'D:/quick-scene-paste.pandastage';
  editorProjectStore.open(projectRoot, project);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  let currentProps = { active: true, panelVisible: true, playbackActive: false, ...initialProps };

  function Workspace({ active, panelVisible, playbackActive }: typeof currentProps) {
    const snapshot = useSyncExternalStore(editorProjectStore.subscribe, editorProjectStore.getSnapshot);
    return createElement(AutoScenePanel, {
      snapshot,
      quick: true,
      active,
      panelVisible,
      playbackActive,
      onBack: () => {},
    });
  }

  const rerender = async (patch: Partial<typeof currentProps>) => {
    currentProps = { ...currentProps, ...patch };
    await act(async () => root!.render(createElement(Workspace, currentProps)));
  };

  await rerender({});
  const textTab = [...host.querySelectorAll('button')].find((btn) => btn.textContent?.trim() === '剧本文本')!;
  await act(async () => textTab.click());
  const input = () => host!.querySelector<HTMLTextAreaElement>('[data-testid="auto-scene-input"]')!;
  const author = async (value: string) => {
    await act(async () => setText(input(), value));
  };
  const pasteAll = async (text: string) => {
    await act(async () => dispatchPaste(input(), text));
  };
  return { project, projectRoot, input, author, pasteAll, rerender };
}

describe('AutoScenePanel paste confirmation draft guards (R014)', () => {
  it('supports normal replace on confirm and explicit append on cancel', async () => {
    const ui = await mountQuickAutoScene();
    await ui.author('镜头：甲\n对白：旁白：开场。');
    await ui.pasteAll('镜头：乙\n对白：旁白：新稿。');

    const confirmBtn = document.querySelector<HTMLButtonElement>('[data-testid="confirm-dialog-confirm"]')!;
    await act(async () => confirmBtn.click());
    expect(ui.input().value).toContain('镜头：乙');
    expect(ui.input().value).not.toContain('镜头：甲');

    await ui.pasteAll('镜头：丙\n对白：旁白：追加。');
    const appendBtn = document.querySelector<HTMLButtonElement>('[data-testid="confirm-dialog-cancel"]')!;
    await act(async () => appendBtn.click());
    expect(ui.input().value).toContain('镜头：乙');
    expect(ui.input().value).toContain('镜头：丙');
  });

  it('rejects equal-length draft edits during confirmation without overwriting the newer draft', async () => {
    const ui = await mountQuickAutoScene();
    const initial = '镜头：甲一\n对白：旁白：初始台词。';
    const equalLengthEdited = '镜头：甲二\n对白：旁白：修改台词。';
    expect(equalLengthEdited.length).toBe(initial.length);

    await ui.author(initial);
    await ui.pasteAll('镜头：新\n对白：旁白：粘贴内容。');
    // Simulate draft changing to equal-length different text before confirmation settles.
    await ui.author(equalLengthEdited);

    const confirmBtn = document.querySelector<HTMLButtonElement>('[data-testid="confirm-dialog-confirm"]')!;
    await act(async () => confirmBtn.click());
    expect(ui.input().value).toBe(equalLengthEdited);
    expect(host!.textContent).toContain('工程会话或草稿内容已变化，未应用粘贴内容，请重新粘贴。');

    // Also guard explicit append when equal-length draft changed before cancel/append settles.
    const equalLengthEdited2 = '镜头：甲三\n对白：旁白：再次修改。';
    expect(equalLengthEdited2.length).toBe(equalLengthEdited.length);
    await ui.pasteAll('镜头：附\n对白：旁白：不要覆盖。');
    await ui.author(equalLengthEdited2);
    const appendBtn = document.querySelector<HTMLButtonElement>('[data-testid="confirm-dialog-cancel"]')!;
    await act(async () => appendBtn.click());
    expect(ui.input().value).toBe(equalLengthEdited2);
    expect(ui.input().value).not.toContain('不要覆盖');
  });

  it('leaves the draft untouched on Escape, superseded paste, and unmount', async () => {
    const ui = await mountQuickAutoScene();
    const initial = '镜头：保留\n对白：旁白：原文。';
    await ui.author(initial);

    await ui.pasteAll('镜头：忽略\n对白：旁白：取消。');
    await act(async () => {
      window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(ui.input().value).toBe(initial);

    // Trigger first paste, then supersede with a second paste; only the second confirmation applies.
    await ui.pasteAll('镜头：旧粘贴\n对白：旁白：一。');
    await ui.pasteAll('镜头：新粘贴\n对白：旁白：二。');
    const confirmBtn = document.querySelector<HTMLButtonElement>('[data-testid="confirm-dialog-confirm"]')!;
    await act(async () => confirmBtn.click());
    expect(ui.input().value).toContain('镜头：新粘贴');
    expect(ui.input().value).not.toContain('镜头：旧粘贴');

    // Trigger paste then unmount cleanly.
    await ui.pasteAll('镜头：卸载\n对白：旁白：三。');
    const current = root!;
    root = null;
    await act(async () => current.unmount());
    expect(document.querySelector('[data-testid="confirm-dialog"]')).toBeNull();
  });

  it('rejects paste confirmation after reopening the same project or suspending the workspace', async () => {
    const ui = await mountQuickAutoScene();
    const initial = '镜头：会话\n对白：旁白：原工程。';
    await ui.author(initial);
    await ui.pasteAll('镜头：外部\n对白：旁白：迟到。');

    // Reopen the exact same projectRoot & projectId (new openInstanceId).
    await act(async () => {
      editorProjectStore.open(ui.projectRoot, ui.project);
    });
    const confirmBtn = document.querySelector<HTMLButtonElement>('[data-testid="confirm-dialog-confirm"]')!;
    await act(async () => confirmBtn.click());
    expect(ui.input().value).toBe(initial);
    expect(host!.textContent).toContain('工程会话或草稿内容已变化，未应用粘贴内容，请重新粘贴。');

    // Workspace becomes suspended (playback starts) before paste confirmation settles.
    await ui.pasteAll('镜头：播放\n对白：旁白：迟到。');
    await ui.rerender({ playbackActive: true });
    const confirmBtn2 = document.querySelector<HTMLButtonElement>('[data-testid="confirm-dialog-confirm"]')!;
    await act(async () => confirmBtn2.click());
    expect(ui.input().value).toBe(initial);
    expect(host!.textContent).toContain('工程会话或草稿内容已变化，未应用粘贴内容，请重新粘贴。');
  });
});
