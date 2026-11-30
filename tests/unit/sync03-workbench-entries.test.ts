// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import exampleProject from '../../demo-project/project-v1.example.json';
import { migrateProject } from '../../src/domain';
import { BatchLayerControls } from '../../src/renderer/features/properties/BatchLayerControls';
import { PendingDialoguePlacementProvider } from '../../src/renderer/features/timeline/PendingDialoguePlacement';
import { ResourceActivityDock } from '../../src/renderer/shell/ResourceActivityDock';
import { RightWorkspace } from '../../src/renderer/shell/RightWorkspace';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';

const PROJECT_ROOT = 'D:/sync03-workbench.pandastage';

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
  await act(async () => {
    await Promise.resolve();
  });
}

describe('SYNC-03 workbench entries', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    editorProjectStore.open(
      PROJECT_ROOT,
      migrateProject(exampleProject as never),
    );
    shotStore.select(editorProjectStore.getSnapshot()!.project.shots[0]!.id);
    (window as unknown as Record<string, unknown>).pandaStage = {
      assets: {
        // Cards stay in their loading state; this test locks entries, not thumbnails.
        readThumbnail: vi.fn(() => new Promise(() => undefined)),
      },
    };
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('opens the script/auto-scene workspace from the docked Shot activity and cancels with zero writes', async () => {
    const before = editorProjectStore.getSnapshot()!;
    act(() => {
      root.render(
        createElement(ResourceActivityDock, {
          docked: true,
          drawerOpen: true,
          snapshot: before,
        }),
      );
    });

    const shotsTab = container.querySelector<HTMLButtonElement>(
      '.workbench-resource-views button[data-activity="shots"]',
    );
    expect(shotsTab).not.toBeNull();
    await act(async () => {
      shotsTab!.click();
    });
    await flush();

    const autoScene = container.querySelector<HTMLButtonElement>(
      '[data-testid="resource-shot-auto-scene"]',
    );
    expect(autoScene).not.toBeNull();
    await act(async () => {
      autoScene!.click();
    });
    await flush();

    expect(
      container.querySelector('[data-testid="auto-scene-panel"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="auto-scene-input"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="auto-scene-fill-script-example"]'),
    ).not.toBeNull();

    const cancel = container.querySelector<HTMLButtonElement>(
      '[data-testid="auto-scene-cancel"]',
    );
    expect(cancel).not.toBeNull();
    await act(async () => {
      cancel!.click();
    });
    await flush();

    expect(
      container.querySelector('[data-testid="auto-scene-panel"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="shot-manager"]'),
    ).not.toBeNull();
    const after = editorProjectStore.getSnapshot()!;
    expect(after.revision).toBe(before.revision);
    expect(after.dirty).toBe(false);
  });

  it('opens the subtitle and tools surfaces from the docked right rail', async () => {
    const before = editorProjectStore.getSnapshot()!;
    act(() => {
      root.render(
        createElement(
          PendingDialoguePlacementProvider,
          null,
          createElement(
            RightWorkspace,
            {
              docked: true,
              autoCameraEnabled: false,
              onAutoCameraChange: () => undefined,
            },
            createElement('div', { 'data-testid': 'inspector-slot-child' }),
          ),
        ),
      );
    });

    expect(
      container.querySelector('[data-testid="right-activity-rail-properties"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="inspector-slot-child"]'),
    ).not.toBeNull();

    const subtitles = container.querySelector<HTMLButtonElement>(
      '[data-testid="right-activity-rail-subtitles"]',
    );
    expect(subtitles).not.toBeNull();
    await act(async () => {
      subtitles!.click();
    });
    await flush();
    expect(
      container.querySelector('[data-testid="dialogue-sheet"]'),
    ).not.toBeNull();
    expect(
      container
        .querySelector('[data-testid="right-workspace-surface"]')
        ?.getAttribute('data-active-activity'),
    ).toBe('subtitles');

    await act(async () => {
      subtitles!.click();
    });
    await flush();
    const closedSurface = container.querySelector(
      '[data-testid="right-workspace-surface"]',
    );
    expect(closedSurface?.hasAttribute('hidden')).toBe(true);
    expect(closedSurface?.getAttribute('data-active-activity')).toBe('none');
    // The subtitle task surface stays mounted while hidden so an uncommitted
    // draft or a partially committed batch task is not discarded by navigation.
    expect(
      container.querySelector('[data-testid="right-workspace-subtitles-host"]')
        ?.hasAttribute('hidden'),
    ).toBe(true);
    expect(
      container.querySelector('[data-testid="dialogue-sheet"]'),
    ).not.toBeNull();

    const tools = container.querySelector<HTMLButtonElement>(
      '[data-testid="right-activity-rail-tools"]',
    );
    expect(tools).not.toBeNull();
    await act(async () => {
      tools!.click();
    });
    await flush();
    expect(
      container.querySelector('[data-testid="desktop-automation-card"]'),
    ).not.toBeNull();

    const after = editorProjectStore.getSnapshot()!;
    expect(after.revision).toBe(before.revision);
    expect(after.dirty).toBe(false);
  });

  it('exposes six-way align, distribute, equal height and staging in the multi-layer inspector', async () => {
    // Two content layers: the background layer is not a batch target.
    const base = migrateProject(exampleProject as never);
    const baseShot = base.shots[0]!;
    const characterLayer = baseShot.layers.find(
      (layer) => layer.source.kind === 'character',
    )!;
    const secondLayer = {
      ...characterLayer,
      id: '60000000-0000-4000-8000-0000000000aa',
      name: 'Panda 2',
      x: 900,
      zIndex: characterLayer.zIndex + 1,
    };
    editorProjectStore.open(PROJECT_ROOT, {
      ...base,
      shots: [
        { ...baseShot, layers: [...baseShot.layers, secondLayer] },
        ...base.shots.slice(1),
      ],
    });
    shotStore.select(baseShot.id);

    const snapshot = editorProjectStore.getSnapshot()!;
    const shot = snapshot.project.shots[0]!;
    const layers = shot.layers
      .filter((layer) => layer.id !== shot.backgroundLayerId)
      .sort((left, right) => left.zIndex - right.zIndex);
    expect(layers).toHaveLength(2);

    act(() => {
      root.render(
        createElement(BatchLayerControls, {
          snapshot,
          shotId: shot.id,
          layers,
        }),
      );
    });

    const details = container.querySelector<HTMLElement>(
      '[data-testid="batch-layer-controls"]',
    );
    expect(details).not.toBeNull();
    details!.querySelector('summary')!.click();
    const checkboxes = Array.from(
      container.querySelectorAll<HTMLInputElement>(
        '[data-testid="batch-layer-controls"] input[type="checkbox"]',
      ),
    );
    expect(checkboxes).toHaveLength(2);
    await act(async () => {
      checkboxes[0]!.closest('label')!.click();
      checkboxes[1]!.closest('label')!.click();
    });
    expect(checkboxes[0]!.checked).toBe(true);
    expect(checkboxes[1]!.checked).toBe(true);

    const alignGroup = container.querySelector(
      '[data-testid="batch-layer-controls"] [aria-label="六向对齐"]',
    );
    const distributeGroup = container.querySelector(
      '[data-testid="batch-layer-controls"] [aria-label="均分、等高与站位"]',
    );
    expect(alignGroup?.querySelectorAll('button')).toHaveLength(6);
    expect(distributeGroup?.querySelectorAll('button')).toHaveLength(4);
    expect(distributeGroup?.textContent).toContain('等高');
    expect(distributeGroup?.textContent).toContain('落地站位');

    const alignLeft = Array.from(alignGroup!.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('左对齐'),
    )!;
    const revisionBefore = editorProjectStore.getSnapshot()!.revision;
    expect(alignLeft.disabled).toBe(false);
    await act(async () => {
      alignLeft.click();
    });
    await flush();
    // Preview only: no Project revision or History yet.
    expect(editorProjectStore.getSnapshot()!.revision).toBe(revisionBefore);
    expect(
      container.querySelector('[data-testid="batch-layout-preview-bar"]'),
    ).not.toBeNull();

    const applyButton = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="batch-layout-preview-bar"] button',
      ),
    ).find((button) => button.textContent?.startsWith('应用'))!;
    await act(async () => {
      applyButton.click();
    });
    await flush();

    const after = editorProjectStore.getSnapshot()!;
    expect(after.revision).toBe(revisionBefore + 1);
    expect(after.dirty).toBe(true);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  });

  it('keeps the auto-scene workspace inside narrow dock hosts', () => {
    const css = readFileSync(
      'src/renderer/styles/features/shots/wf03-auto-scene.css',
      'utf8',
    ).replaceAll('\r\n', '\n');
    expect(css).toMatch(
      /\.auto-scene-panel\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/u,
    );
    expect(css).toMatch(
      /\.auto-scene-toolbar\s*\{[^}]*flex-wrap:\s*wrap/u,
    );
    expect(css).toMatch(
      /\.auto-scene-input\s*\{[^}]*max-width:\s*100%/u,
    );
  });
});
