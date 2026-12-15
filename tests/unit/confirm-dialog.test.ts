// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { useConfirmDialog } from '../../src/renderer/ui/ConfirmDialog';

function Harness({ onResult }: { onResult(result: boolean): void }) {
  const { requestConfirm, confirmDialog } = useConfirmDialog();
  return createElement(
    'div',
    null,
    createElement(
      'button',
      {
        'data-testid': 'ask',
        onClick: () => {
          void requestConfirm({
            title: '删除素材',
            description: '确认删除素材“示例”？',
            confirmLabel: '删除素材',
            danger: true,
          }).then(onResult);
        },
        type: 'button',
      },
      '询问',
    ),
    confirmDialog,
  );
}

let container: HTMLDivElement;
let root: Root;

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe('useConfirmDialog', () => {
  it('presents one modal, traps Tab, and resolves false on cancel or Escape with focus return', async () => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const results: boolean[] = [];
    await act(async () => {
      root.render(createElement(Harness, { onResult: (result) => results.push(result) }));
    });
    const ask = container.querySelector<HTMLButtonElement>('[data-testid="ask"]')!;
    ask.focus();
    await act(async () => { ask.click(); });
    const dialog = document.querySelector<HTMLElement>('[data-testid="confirm-dialog"]');
    expect(dialog?.getAttribute('role')).toBe('dialog');
    expect(dialog?.getAttribute('aria-modal')).toBe('true');
    expect(document.activeElement?.getAttribute('data-testid')).toBe('confirm-dialog-cancel');
    const cancel = dialog!.querySelector<HTMLButtonElement>('[data-testid="confirm-dialog-cancel"]')!;
    const confirm = dialog!.querySelector<HTMLButtonElement>('[data-testid="confirm-dialog-confirm"]')!;
    act(() => {
      confirm.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(cancel);
    await act(async () => {
      window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(results).toEqual([false]);
    expect(document.querySelector('[data-testid="confirm-dialog"]')).toBeNull();
    expect(document.activeElement).toBe(ask);

    await act(async () => { ask.click(); });
    const confirmAgain = document.querySelector<HTMLButtonElement>('[data-testid="confirm-dialog-confirm"]')!;
    await act(async () => { confirmAgain.click(); });
    expect(results).toEqual([false, true]);
    expect(document.querySelector('[data-testid="confirm-dialog"]')).toBeNull();
    expect(document.activeElement).toBe(ask);
  });
});
