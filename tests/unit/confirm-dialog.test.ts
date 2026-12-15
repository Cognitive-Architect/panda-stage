// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import {
  useConfirmDialog,
  type ConfirmDialogResult,
  type ConfirmDialogOptions,
} from '../../src/renderer/ui/ConfirmDialog';

function Harness({
  onResult,
  testId = 'ask',
  options,
}: {
  onResult(result: ConfirmDialogResult): void;
  testId?: string;
  options?: Partial<ConfirmDialogOptions>;
}) {
  const { requestConfirmResult, confirmDialog } = useConfirmDialog();
  return createElement(
    'div',
    null,
    createElement(
      'button',
      {
        'data-testid': testId,
        onClick: () => {
          void requestConfirmResult({
            title: '删除素材',
            description: '确认删除素材“示例”？',
            confirmLabel: '删除素材',
            danger: true,
            ...options,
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

async function mountHarness(
  onResult: (result: ConfirmDialogResult) => void,
  options?: Partial<ConfirmDialogOptions>,
  testId?: string,
) {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(createElement(Harness, { onResult, options, ...(testId ? { testId } : {}) }));
  });
  const ask = container.querySelector<HTMLButtonElement>(`[data-testid="${testId ?? 'ask'}"]`)!;
  ask.focus();
  await act(async () => { ask.click(); });
  return ask;
}

describe('useConfirmDialog', () => {
  it('presents one modal, traps Tab, and resolves false on cancel or Escape with focus return', async () => {
    const results: boolean[] = [];
    const ask = await mountHarness((result) => results.push(result.confirmed));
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

  it('isolates background siblings while open and restores their prior inert state', async () => {
    const background = document.createElement('button');
    background.textContent = 'background';
    const preInert = document.createElement('div');
    preInert.setAttribute('inert', '');
    document.body.append(background, preInert);
    try {
      await mountHarness(() => undefined);
      expect(background.hasAttribute('inert')).toBe(true);
      expect(container.hasAttribute('inert')).toBe(true);
      expect(preInert.hasAttribute('inert')).toBe(true);
      const dialog = document.querySelector<HTMLElement>('[data-testid="confirm-dialog"]')!;
      background.focus();
      expect(dialog.contains(document.activeElement)).toBe(true);
      await act(async () => {
        window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      expect(background.hasAttribute('inert')).toBe(false);
      expect(container.hasAttribute('inert')).toBe(false);
      expect(preInert.hasAttribute('inert')).toBe(true);
    } finally {
      background.remove();
      preInert.remove();
    }
  });

  it('settles superseded and unmounted requests with distinct reasons', async () => {
    const results: ConfirmDialogResult[] = [];
    await mountHarness((result) => results.push(result));
    const ask = container.querySelector<HTMLButtonElement>('[data-testid="ask"]')!;
    await act(async () => { ask.click(); });
    expect(results).toEqual([{ confirmed: false, reason: 'superseded' }]);
    expect(document.querySelectorAll('[data-testid="confirm-dialog"]')).toHaveLength(1);
    await act(async () => root.unmount());
    expect(results).toEqual([
      { confirmed: false, reason: 'superseded' },
      { confirmed: false, reason: 'unmounted' },
    ]);
    container.remove();
    container = document.createElement('div');
    root = createRoot(container);
  });

  it('handles Escape only on the topmost confirm dialog', async () => {
    const first: ConfirmDialogResult[] = [];
    const second: ConfirmDialogResult[] = [];
    const firstRootContainer = document.createElement('div');
    const secondRootContainer = document.createElement('div');
    document.body.append(firstRootContainer, secondRootContainer);
    const firstRoot = createRoot(firstRootContainer);
    const secondRoot = createRoot(secondRootContainer);
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await act(async () => {
      firstRoot.render(createElement(Harness, { onResult: (result) => first.push(result), testId: 'first' }));
      secondRoot.render(createElement(Harness, { onResult: (result) => second.push(result), testId: 'second' }));
    });
    const firstAsk = firstRootContainer.querySelector<HTMLButtonElement>('[data-testid="first"]')!;
    firstAsk.focus();
    await act(async () => { firstAsk.click(); });
    const secondAsk = secondRootContainer.querySelector<HTMLButtonElement>('[data-testid="second"]')!;
    secondAsk.focus();
    await act(async () => { secondAsk.click(); });
    expect(document.querySelectorAll('[data-testid="confirm-dialog"]')).toHaveLength(2);
    await act(async () => {
      window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(second).toEqual([{ confirmed: false, reason: 'escape' }]);
    expect(first).toEqual([]);
    expect(document.querySelectorAll('[data-testid="confirm-dialog"]')).toHaveLength(1);
    await act(async () => {
      window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(first).toEqual([{ confirmed: false, reason: 'escape' }]);
    await act(async () => {
      firstRoot.unmount();
      secondRoot.unmount();
    });
    firstRootContainer.remove();
    secondRootContainer.remove();
    container = document.createElement('div');
    root = createRoot(container);
  });

  it('keeps a pending confirm open while busy and ignores background focus programmatically', async () => {
    const results: ConfirmDialogResult[] = [];
    await mountHarness((result) => results.push(result), { busy: true });
    window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(results).toEqual([]);
    expect(document.querySelector('[data-testid="confirm-dialog"]')).not.toBeNull();
    const outside = document.createElement('button');
    document.body.append(outside);
    outside.focus();
    expect(document.querySelector('[data-testid="confirm-dialog"]')!.contains(document.activeElement)).toBe(true);
    outside.remove();
  });

  it('keeps background inert and preserves external inert when a lower confirm unmounts before the topmost closes', async () => {
    const first: ConfirmDialogResult[] = [];
    const second: ConfirmDialogResult[] = [];
    const background = document.createElement('button');
    background.textContent = 'background';
    const preInert = document.createElement('div');
    preInert.setAttribute('inert', '');
    const firstRootContainer = document.createElement('div');
    const secondRootContainer = document.createElement('div');
    document.body.append(background, preInert, firstRootContainer, secondRootContainer);
    const firstRoot = createRoot(firstRootContainer);
    const secondRoot = createRoot(secondRootContainer);
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    try {
      await act(async () => {
        firstRoot.render(createElement(Harness, { onResult: (result) => first.push(result), testId: 'first' }));
        secondRoot.render(createElement(Harness, { onResult: (result) => second.push(result), testId: 'second' }));
      });
      const firstAsk = firstRootContainer.querySelector<HTMLButtonElement>('[data-testid="first"]')!;
      const secondAsk = secondRootContainer.querySelector<HTMLButtonElement>('[data-testid="second"]')!;
      background.focus();
      await act(async () => { firstAsk.click(); });
      expect(background.hasAttribute('inert')).toBe(true);
      expect(preInert.hasAttribute('inert')).toBe(true);

      await act(async () => { secondAsk.click(); });
      const overlays = Array.from(document.querySelectorAll<HTMLElement>('[data-testid="confirm-dialog-overlay"]'));
      expect(overlays).toHaveLength(2);
      expect(overlays[0]!.hasAttribute('inert')).toBe(true);
      expect(overlays[1]!.hasAttribute('inert')).toBe(false);

      // Unmount lower confirm dialog first (non-LIFO).
      await act(async () => { firstRoot.unmount(); });
      expect(first).toEqual([{ confirmed: false, reason: 'unmounted' }]);
      expect(second).toEqual([]);
      expect(background.hasAttribute('inert')).toBe(true);
      expect(preInert.hasAttribute('inert')).toBe(true);
      expect(secondRootContainer.hasAttribute('inert')).toBe(true);
      const survivingOverlay = document.querySelector<HTMLElement>('[data-testid="confirm-dialog-overlay"]')!;
      expect(survivingOverlay.hasAttribute('inert')).toBe(false);
      expect(survivingOverlay.contains(document.activeElement)).toBe(true);

      // Cancel the surviving topmost confirm dialog; background inert restores, pre-existing inert stays.
      const cancelBtn = survivingOverlay.querySelector<HTMLButtonElement>('[data-testid="confirm-dialog-cancel"]')!;
      await act(async () => { cancelBtn.click(); });
      expect(second).toEqual([{ confirmed: false, reason: 'cancel' }]);
      expect(background.hasAttribute('inert')).toBe(false);
      expect(secondRootContainer.hasAttribute('inert')).toBe(false);
      expect(preInert.hasAttribute('inert')).toBe(true);
      expect(document.activeElement).toBe(background);
    } finally {
      await act(async () => {
        firstRoot.unmount();
        secondRoot.unmount();
      });
      background.remove();
      preInert.remove();
      firstRootContainer.remove();
      secondRootContainer.remove();
      container = document.createElement('div');
      root = createRoot(container);
    }
  });
});
