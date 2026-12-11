// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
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
