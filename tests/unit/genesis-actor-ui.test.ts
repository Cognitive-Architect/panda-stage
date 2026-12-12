// @vitest-environment happy-dom
import { act, createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { GenesisActorCreationController } from '../../src/renderer/features/characters/createGenesisActor';
import { GenesisActorCreationFeedback } from '../../src/renderer/features/characters/GenesisActorCreationFeedback';
import type { GenesisActorResponse } from '../../src/shared/genesis-actor-api';
import { buildProject } from './domain/testProject';
import { CharacterList } from '../../src/renderer/features/characters/CharacterList';

it('starts the existing create form in zero-asset mode and only commits on confirmation', async () => {
  const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
  env.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const createFromImage = vi.fn();
  const createBuiltin = vi.fn(async () => undefined);
  const back = vi.fn();
  try {
    act(() => root.render(createElement(CharacterList, {
      mode: 'create', characters: [], imageAssets: [], selectedCharacterId: null,
      onCreate: createFromImage, onCreateGenesisActor: createBuiltin, onSelect: vi.fn(), onBack: back,
    })));
    const labels = [...host.querySelectorAll('label')];
    const rig = labels.find(label => label.textContent === '标准骨骼')?.querySelector('input');
    const image = labels.find(label => label.textContent === '轻量整图')?.querySelector('input');
    expect(rig?.checked).toBe(true);
    expect(createBuiltin).not.toHaveBeenCalled();
    act(() => host.querySelector<HTMLButtonElement>('[data-testid=character-create-back]')?.click());
    expect(back).toHaveBeenCalledOnce();
    expect(createBuiltin).not.toHaveBeenCalled();
    act(() => image?.click());
    act(() => host.querySelector<HTMLButtonElement>('[aria-label=珊瑚]')?.click());
    await act(async () => {
      host.querySelector('form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(createBuiltin).toHaveBeenCalledExactlyOnceWith({
      template: 'image', name: '新角色', color: 'coral', placeholder: true,
    });
    expect(createFromImage).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    host.remove();
    delete env.IS_REACT_ACT_ENVIRONMENT;
  }
});


it('keeps real result feedback visible after the author returns from the create form', async () => {
  const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
  env.IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const store = new EditorProjectStore();
  store.open('D:/genesis.pandastage', buildProject());
  const controller = new GenesisActorCreationController(store);
  let resolve!: (reply: GenesisActorResponse) => void;
  const pending = new Promise<GenesisActorResponse>(done => { resolve = done; });
  function Surface() {
    const [show, setShow] = useState(true);
    return createElement('div', null,
      createElement(GenesisActorCreationFeedback, { controller, openInstanceId: store.getProjectInstanceId() }),
      show ? createElement(CharacterList, { mode: 'create', characters: [], imageAssets: [],
        selectedCharacterId: null, onSelect: () => undefined, onCreate: () => undefined,
        onBack: () => setShow(false),
        onCreateGenesisActor: input => controller.start(input, async () => undefined, () => pending, () => false),
      }) : null,
    );
  }
  try {
    act(() => root.render(createElement(Surface)));
    await act(async () => { host.querySelector('form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    act(() => host.querySelector<HTMLButtonElement>('[data-testid=character-create-back]')?.click());
    expect(host.querySelector('form')).toBeNull();
    await act(async () => resolve({ ok: false, message: '本次替身没有保存。' }));
    expect(host.querySelector('[data-testid=genesis-create-feedback][role=alert]')?.textContent)
      .toContain('本次替身没有保存。');
    expect(store.history.getSnapshot().undoCount).toBe(0);
    expect(() => store.assertProjectOperationIdle()).not.toThrow();
  } finally {
    act(() => root.unmount());
    host.remove();
    delete env.IS_REACT_ACT_ENVIRONMENT;
  }
});
