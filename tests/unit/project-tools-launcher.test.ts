// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActionWorkbenchContext, type ActionWorkbench } from '../../src/renderer/features/actions/actionWorkbench';
import { ProjectToolsDrawer } from '../../src/renderer/shell/ProjectToolsDrawer';

let container: HTMLDivElement;
let root: Root;

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

function workbench(overrides: Partial<ActionWorkbench> = {}): ActionWorkbench {
  return {
    openLibrary: vi.fn(),
    openTool: vi.fn(() => true),
    openPreset: vi.fn(() => true),
    previewPreset: vi.fn(),
    quickApply: vi.fn(),
    stagePick: null,
    ...overrides,
  };
}

async function renderTools(api: ActionWorkbench, onClose = vi.fn()) {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(createElement(
      ActionWorkbenchContext.Provider,
      { value: api },
      createElement(ProjectToolsDrawer, { onClose }),
    ));
  });
  return { onClose };
}

describe('ProjectToolsDrawer formal launcher', () => {
  it('keeps one launcher surface and routes action library and tool opens through ActionWorkbench', async () => {
    const api = workbench();
    const { onClose } = await renderTools(api);
    expect(container.querySelector('[data-testid="project-tools-drawer"]')?.className)
      .toContain('creative-tool-launcher');
    expect(container.querySelector('[data-testid="project-tools-home"]')).toBeNull();
    expect(container.querySelector('[data-testid="project-tools-back"]')).toBeNull();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="project-tools-action-presets"]')!.click();
    });
    expect(api.openLibrary).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="project-tools-afterimage"]')!.click();
    });
    expect(api.openTool).toHaveBeenCalledWith('afterimage');
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('keeps the launcher open when the workbench rejects a tool because no valid layer targets it', async () => {
    const api = workbench({ openTool: vi.fn(() => false) });
    const { onClose } = await renderTools(api);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="project-tools-curve-motion"]')!.click();
    });
    expect(api.openTool).toHaveBeenCalledWith('curve-motion');
    expect(onClose).not.toHaveBeenCalled();
  });
});
