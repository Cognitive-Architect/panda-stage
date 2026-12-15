// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { CloseConfirmDialog } from '../../src/renderer/shell/CloseConfirmDialog';
import { NewProjectDialog, type NewProjectDialogProps } from '../../src/renderer/shell/NewProjectDialog';

function renderDialog(overrides: Partial<NewProjectDialogProps> = {}) {
  const container = document.createElement('div');
  const trigger = document.createElement('button');
  trigger.textContent = 'open dialog';
  document.body.append(trigger, container);
  trigger.focus();
  const root = createRoot(container);
  const props: NewProjectDialogProps = {
    busy: false,
    onCancel: vi.fn(),
    onChooseParentDirectory: vi.fn(async () => undefined),
    onCreateProject: vi.fn(async () => undefined),
    onParentDirectoryChange: vi.fn(),
    onProjectNameChange: vi.fn(),
    parentDirectory: '',
    projectName: '',
    status: '',
    ...overrides,
  };
  act(() => root.render(createElement(NewProjectDialog, props)));
  return { container, trigger, root, props };
}

const pressEscape = () => {
  act(() => {
    window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
};

it('cancels the new-project dialog with Escape and returns focus to the launcher entry', async () => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
    .IS_REACT_ACT_ENVIRONMENT = true;
  const { container, trigger, root, props } = renderDialog();
  try {
    expect(container.querySelector('[data-testid="new-project-dialog"]')).not.toBeNull();
    pressEscape();
    expect(props.onCancel).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
    expect(document.activeElement).toBe(trigger);
  } finally {
    container.remove();
    trigger.remove();
  }
});

it('ignores Escape while the dialog is busy', async () => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
    .IS_REACT_ACT_ENVIRONMENT = true;
  const { container, trigger, root, props } = renderDialog({ busy: true });
  try {
    pressEscape();
    expect(props.onCancel).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    trigger.remove();
  }
});

it('cycles Tab focus inside the new-project dialog and ignores busy Escape', async () => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
    .IS_REACT_ACT_ENVIRONMENT = true;
  const { container, root, props } = renderDialog();
  try {
    const dialog = container.querySelector<HTMLElement>('[data-testid="new-project-dialog"]')!;
    const first = container.querySelector<HTMLInputElement>('[data-testid="new-project-parent-directory"]')!;
    const cancel = container.querySelector<HTMLButtonElement>('[data-testid="new-project-cancel"]')!;
    cancel.focus();
    act(() => {
      cancel.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(first);
    act(() => {
      first.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(cancel);
    expect(props.onCancel).not.toHaveBeenCalled();
    expect(dialog.contains(document.activeElement)).toBe(true);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it('keeps Escape and focus return working for the close confirmation', async () => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
    .IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement('div');
  const trigger = document.createElement('button');
  document.body.append(trigger, container);
  trigger.focus();
  const root = createRoot(container);
  const onChoose = vi.fn();
  try {
    await act(async () => root.render(createElement(CloseConfirmDialog, {
      busy: false,
      dirty: true,
      onChoose,
      projectName: 'Story',
      status: '',
    })));
    pressEscape();
    expect(onChoose).toHaveBeenCalledWith('cancel');
    await act(async () => root.unmount());
    expect(document.activeElement).toBe(trigger);
  } finally {
    container.remove();
    trigger.remove();
  }
});
