// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import exampleProject from '../../demo-project/project-v1.example.json';
import { migrateProject } from '../../src/domain';
import { ResourceActivityDock } from '../../src/renderer/shell/ResourceActivityDock';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';

const PROJECT_ROOT = 'D:/sync02-target.pandastage';

describe('SYNC-02 docked resource bar import entries', () => {
  let root: Root;
  let container: HTMLDivElement;
  const chooseSource = vi.fn(async () => ({
    ok: true as const,
    status: 'cancelled' as const,
  }));

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    editorProjectStore.open(
      PROJECT_ROOT,
      migrateProject(exampleProject as never),
    );
    (window as unknown as Record<string, unknown>).pandaStage = {
      projectResourceImport: {
        chooseSource,
        preview: vi.fn(),
        apply: vi.fn(),
      },
      assets: {
        readThumbnail: vi.fn(async () => ({
          ok: false,
          error: { message: 'no thumbnail in this test' },
        })),
      },
    };
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    chooseSource.mockClear();
  });

  function renderDocked(): void {
    const snapshot = editorProjectStore.getSnapshot();
    if (!snapshot) throw new Error('expected an open project');
    act(() => {
      root.render(
        createElement(ResourceActivityDock, {
          docked: true,
          drawerOpen: true,
          snapshot,
        }),
      );
    });
  }

  it('exposes the cross-project import next to the other docked import entries', () => {
    renderDocked();

    const bar = document.querySelector('.workbench-resource-bar');
    expect(bar).not.toBeNull();
    const labels = Array.from(
      bar!.querySelectorAll<HTMLButtonElement>('.workbench-resource-bar > button'),
    ).map((button) => button.getAttribute('aria-label'));
    expect(labels).toEqual(['导入素材', '导入 FLA', '从其他工程导入']);
  });

  it('opens the source-project chooser without writing to the project', async () => {
    renderDocked();
    const before = editorProjectStore.getSnapshot()!;

    const button = document.querySelector<HTMLButtonElement>(
      '.workbench-resource-bar [data-testid="resource-asset-import-project"]',
    );
    expect(button).not.toBeNull();

    await act(async () => {
      button!.click();
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(chooseSource).toHaveBeenCalledTimes(1);
    expect(chooseSource).toHaveBeenCalledWith(
      expect.objectContaining({ projectRoot: PROJECT_ROOT }),
    );
    const after = editorProjectStore.getSnapshot()!;
    expect(after.revision).toBe(before.revision);
    expect(after.dirty).toBe(false);
  });
});
