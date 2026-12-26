// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { CharacterAvatar } from '../../src/renderer/features/characters/CharacterIdentity';
import { ExpressionEditor } from '../../src/renderer/features/characters/ExpressionEditor';
import { buildProject, IDS } from './domain/testProject';

it('flips the selected expression from its row menu and shows its own direction', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  try {
    const project = buildProject(), actor = project.characters[0]!;
    if (actor.mode !== 'single-image') throw new Error('missing expression');
    const onFlip = vi.fn();
    const render = async (disabled = false) => {
      await act(() => root.render(createElement(ExpressionEditor, {
        character: actor, presentation: 'landscape', onRequestResourceSwap: vi.fn(), onFlip, disabled,
        imageAssets: project.assets.filter(asset => asset.kind === 'image'), warnings: [], isAddOpen: false,
        onAddOpenChange: vi.fn(), onAdd: vi.fn(), onRename: vi.fn(), onRemove: vi.fn(),
        onSetDefault: vi.fn(), onThumbnailError: vi.fn(), onSetAsset: vi.fn(),
        thumbnails: { [IDS.assetChar2]: { status: 'ready', dataUrl: 'data:image/png;base64,AAAA' } },
      })));
    };
    const button = (id: string) => document.querySelector<HTMLButtonElement>('[data-testid="expression-' + id + '-' + IDS.expressionAngry + '"]')!;
    await render();
    await act(() => button('overflow-trigger').click());
    expect(button('flip')?.textContent).toContain('水平翻转');
    await act(() => button('flip').click());
    expect(onFlip).toHaveBeenCalledWith(IDS.expressionAngry, true);
    actor.expressions[1]!.flipX = true;
    await render();
    const thumb = container.querySelector<HTMLImageElement>('img[alt="生气 表情缩略图"]')!;
    expect(thumb.style.transform).toBe('scaleX(-1)');
    await act(() => button('overflow-trigger').click());
    expect(button('flip')?.textContent).toContain('恢复方向');
    await act(() => button('flip').click());
    expect(onFlip).toHaveBeenLastCalledWith(IDS.expressionAngry, false);
    await render(true);
    expect(button('overflow-trigger').disabled).toBe(true);
  } finally {
    await act(() => root.unmount()); container.remove(); vi.unstubAllGlobals();
  }
});

it('mirrors the default expression avatar without replacing the avatar asset', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  try {
    const actor = buildProject().characters[0]!;
    if (actor.mode !== 'single-image') throw new Error('missing expression');
    const thumbnail = { status: 'ready' as const, dataUrl: 'data:image/png;base64,AAAA' };
    const render = async (flipX: boolean) => {
      const character = { ...actor, expressions: actor.expressions.map(e => ({ ...e, flipX })) };
      await act(() => root.render(createElement(CharacterAvatar, { character, thumbnail })));
      return container.querySelector('img')!;
    };
    expect((await render(true)).style.transform).toBe('scaleX(-1)');
    expect((await render(false)).style.transform).toBe('');
  } finally {
    await act(() => root.unmount()); container.remove(); vi.unstubAllGlobals();
  }
});
