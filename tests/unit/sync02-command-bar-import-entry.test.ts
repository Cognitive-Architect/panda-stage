// @vitest-environment happy-dom
import { renderWorkbenchCommands } from '../helpers/render-workbench-commands';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import exampleProject from '../../demo-project/project-v1.example.json';
import { migrateProject } from '../../src/domain';
import { WorkbenchCommandBar } from '../../src/renderer/shell/WorkbenchCommandBar';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';

const PROJECT_ROOT = 'D:/sync02-command-bar.pandastage';

function menuItems(): HTMLElement[] {
  return Array.from(
    document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  );
}

describe('SYNC-02 command bar import entries', () => {
  let root: Root;
  let container: HTMLDivElement;
  const onImport = vi.fn();

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    editorProjectStore.open(
      PROJECT_ROOT,
      migrateProject(exampleProject as never),
    );
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    onImport.mockClear();
  });

  it('offers a safe copy directly on recovery write failure without offering to discard edits', () => {
    const snapshot = editorProjectStore.getSnapshot()!;
    const markup = renderWorkbenchCommands(snapshot, { recoveryWriteFailed: true, status: '保护失败' });
    expect(markup).toContain('另存当前副本');
    expect(markup).not.toContain('重开磁盘稿');
    expect(renderWorkbenchCommands(snapshot, { status: 'Ready' })).not.toContain('另存当前副本');
  });

  it('offers cross-project import from the File menu', async () => {
    const snapshot = editorProjectStore.getSnapshot();
    if (!snapshot) throw new Error('expected an open project');
    const noop = (): void => undefined;
    act(() => {
      root.render(
        createElement(WorkbenchCommandBar, {
          windowMenu: null,
          snapshot,
          shotId: snapshot.project.shots[0]?.id ?? null,
          busy: false,
          navigationBlocked: false,
          modalOpen: false,
          previewOpen: false,
          exportBusy: false,
          exportOpen: false,
          saveState: 'saved',
          status: '',
          onShotChange: noop,
          onNew: noop,
          onOpen: noop,
          onSave: noop,
          onSaveCopy: noop,
          onClose: noop,
          onProjectCenter: noop,
          onFolder: noop,
          onImport,
          onPreview: noop,
          onExport: noop,
          onExportSettings: noop,
          onCanvasView: noop,
        }),
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="workbench-file-menu"]',
    );
    expect(trigger).not.toBeNull();
    trigger!.focus();
    await act(async () => {
      trigger!.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          button: 0,
          isPrimary: true,
          pointerType: 'mouse',
        }),
      );
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });

    const item = menuItems().find((candidate) =>
      candidate.textContent?.includes('从其他工程导入'),
    );
    expect(item).toBeTruthy();

    await act(async () => {
      item!.click();
      await Promise.resolve();
    });
    expect(onImport).toHaveBeenCalledWith('project');
  });
});
