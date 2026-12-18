// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { AnimationDefinitionDetails } from '../../src/renderer/features/assets/AnimationDefinitionDetails';
import { buildNativeBitmapOnlyProject } from '../helpers/nativeGraphicProject';
import { containers, registerRegressionCleanup, roots } from './fla-graphic-animation-preview-fixtures';

registerRegressionCleanup();

describe("Animation resource details, preview cleanup and delete confirmation", () => {
  it('R02 + R05 + R06: details preview stops audio, traps Tab focus, preserves draft, and guards native delete', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const { project, animationId } = buildNativeBitmapOnlyProject();
    const nativeAnim = project.animations.find((a) => a.id === animationId)!;

    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: vi.fn().mockReturnValue('blob:cover'),
      revokeObjectURL: vi.fn(),
    });
    Object.defineProperty(window, 'pandaStage', {
      configurable: true,
      value: {
        assets: {
          readCanvasImage: vi.fn().mockResolvedValue({
            ok: true,
            mimeType: 'image/png',
            bytes: new Uint8Array([137, 80, 78, 71]),
          }),
        },
      },
    });

    const onBeforeOpenPreview = vi.fn();
    const onDeleteNative = vi.fn().mockReturnValue({ ok: false, message: '原生元件仍被镜头引用，无法删除。' });
    const onClose = vi.fn();

    const container = document.createElement('div');
    document.body.appendChild(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        createElement(AnimationDefinitionDetails, {
          animation: nativeAnim,
          project,
          projectRoot: 'D:\\demo.pandastage',
          previewAvailable: true,
          onBeforeOpenPreview,
          onClose,
          onSaveMetadata: vi.fn(),
          onDeleteNative,
        }),
      );
      await Promise.resolve();
    });

    // Make draft dirty
    const nameInput = container.querySelector<HTMLInputElement>('[data-testid="asset-author-name"] input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(nameInput, '未保存草稿名称');
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(nameInput.value).toBe('未保存草稿名称');

    // R05: Opening preview from details calls onBeforeOpenPreview (stops shared audio)
    const previewBtn = container.querySelector<HTMLButtonElement>('[data-testid="animation-definition-preview"]')!;
    await act(async () => {
      previewBtn.click();
    });
    expect(onBeforeOpenPreview).toHaveBeenCalledTimes(1);
    const dialog = document.body.querySelector<HTMLElement>('[data-testid="animation-preview-dialog"]');
    expect(dialog).not.toBeNull();

    // R02: Shift+Tab on first focusable wraps to last focusable inside shared dialog
    const focusables = Array.from(dialog!.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled)'));
    expect(focusables.length).toBeGreaterThanOrEqual(2);
    focusables[0]!.focus();
    await act(async () => {
      dialog!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true }));
    });
    expect(document.activeElement).toBe(focusables[focusables.length - 1]);

    // Escape closes preview, preserves draft
    await act(async () => {
      dialog!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.body.querySelector('[data-testid="animation-preview-dialog"]')).toBeNull();
    expect(nameInput.value).toBe('未保存草稿名称');

    // R06: Native delete with dirty draft -> cancel confirm preserves draft & skips delete
    const deleteBtn = container.querySelector<HTMLButtonElement>('[data-testid="animation-details-delete-native"]')!;
    await act(async () => {
      deleteBtn.click();
    });
    const firstDialog = document.body.querySelector<HTMLElement>('[data-testid="confirm-dialog"]');
    expect(firstDialog?.textContent).toContain('确认放弃更改并删除此原生元件');
    expect(onDeleteNative).not.toHaveBeenCalled();
    await act(async () => {
      firstDialog!.querySelector<HTMLButtonElement>('[data-testid="confirm-dialog-cancel"]')!.click();
    });
    expect(onDeleteNative).not.toHaveBeenCalled();
    expect(nameInput.value).toBe('未保存草稿名称');

    // R06: Native delete confirmed, but reference protection fails -> preserves draft & shows error
    await act(async () => {
      deleteBtn.click();
    });
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-testid="confirm-dialog-confirm"]')!.click();
    });
    expect(onDeleteNative).toHaveBeenCalledWith(nativeAnim.id);
    expect(onClose).not.toHaveBeenCalled();
    expect(nameInput.value).toBe('未保存草稿名称');
    expect(container.querySelector('.asset-metadata-form-error')?.textContent).toContain('原生元件仍被镜头引用');
  });
});
