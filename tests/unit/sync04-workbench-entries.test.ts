// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AssetLibrary } from '../../src/renderer/features/assets/AssetLibrary';
import { PendingDialoguePlacementProvider } from '../../src/renderer/features/timeline/PendingDialoguePlacement';
import { TimelineDock, type TimelineDockProps } from '../../src/renderer/features/timeline/TimelineDock';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { RightInspector, type RightInspectorProps } from '../../src/renderer/shell/RightInspector';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import {
  PROJECT_ROOT,
  buildMultiLayerNativeProject,
  definitionOf,
  type FrameFixture,
} from '../helpers/nativeFrameTargetFixtures';

/**
 * Issue #1531 / SYNC-04: the merged native Graphic authoring capability is
 * reachable from the ReShell workbench's real owners (resource library, right
 * inspector and timeline) without a parallel editor or a re-implemented engine.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (window as unknown as { pandaStage: unknown }).pandaStage = {
    assets: {
      readThumbnail: vi.fn().mockResolvedValue({
        ok: false,
        error: { code: 'ASSET_THUMBNAIL_SOURCE_MISSING', message: 'mock' },
      }),
      readCanvasImage: vi.fn().mockResolvedValue({
        ok: false,
        error: { code: 'ASSET_THUMBNAIL_SOURCE_MISSING', message: 'mock' },
      }),
      readFlaGraphicFramePreview: vi.fn().mockResolvedValue({
        ok: false,
        error: { code: 'FLA_GRAPHIC_PREVIEW_UNAVAILABLE', message: 'mock' },
      }),
    },
    project: {
      readAssetBytes: vi.fn().mockResolvedValue({ ok: false }),
    },
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  editorProjectStore.clear();
  selectionStore.clear();
  timelineUiStore.setFlaGraphicInternalContext(null);
});

function byTestId<T extends HTMLElement>(id: string): T | null {
  return container.querySelector<T>(`[data-testid="${id}"]`);
}

function openFixture(fixture: FrameFixture): void {
  editorProjectStore.open(PROJECT_ROOT, fixture.project);
  shotStore.select(fixture.shotId);
  selectionStore.selectExplicit(fixture.layerId);
}

function setInternalContext(fixture: FrameFixture): void {
  timelineUiStore.setFlaGraphicInternalContext({
    layerId: fixture.layerId,
    animationId: fixture.animationId,
    frameOrdinal: 1,
    exposureFrameOrdinal: 1,
    selectedNodePath: null,
    internalTimeMs: 0,
    fps: 24,
    timelineAuthoringActive: false,
  });
}

describe('SYNC-04 native Graphic workbench entries', () => {
  it('offers independent copy and reference-protected delete from the docked resource library', async () => {
    const fixture = buildMultiLayerNativeProject();
    openFixture(fixture);
    await act(async () => {
      root.render(createElement(AssetLibrary, {
        compactImport: true,
        presentation: 'landscape',
        snapshot: editorProjectStore.getSnapshot(),
      }));
    });

    const category = Array.from(container.querySelectorAll<HTMLButtonElement>('nav[aria-label="素材分类"] button'))
      .find(button => button.textContent?.trim() === '动画');
    expect(category).toBeDefined();
    await act(async () => {
      category!.click();
    });

    const duplicate = byTestId<HTMLButtonElement>('native-graphic-duplicate');
    expect(duplicate).not.toBeNull();
    expect(byTestId('native-graphic-delete')).not.toBeNull();

    const before = editorProjectStore.getSnapshot()!;
    await act(async () => duplicate!.click());
    const after = editorProjectStore.getSnapshot()!;
    expect(after.project.animations).toHaveLength(
      before.project.animations.length + 1,
    );
    expect(after.revision).toBe(before.revision + 1);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    // The original Definition is still the one this instance references.
    const layer = after.project.shots
      .find((shot) => shot.id === fixture.shotId)!
      .layers.find((candidate) => candidate.id === fixture.layerId)!;
    expect('animationId' in layer.source && layer.source.animationId).toBe(
      fixture.animationId,
    );

    // Delete is reference-protected: the shared Definition still feeds an
    // instance, so the library reports the real reason and writes nothing.
    const deleteButton = byTestId<HTMLButtonElement>('native-graphic-delete')!;
    const revisions = editorProjectStore.getSnapshot()!.revision;
    await act(async () => deleteButton.click());
    expect(editorProjectStore.getSnapshot()!.revision).toBe(revisions);
    expect(
      container.querySelector('[data-result="error"]')?.textContent,
    ).toBeTruthy();
  });

  it('opens the structure tree from the real inspector and requires explicit shared editing before content edits', async () => {
    const fixture = buildMultiLayerNativeProject();
    openFixture(fixture);
    setInternalContext(fixture);
    await act(async () => {
      root.render(createElement<RightInspectorProps>(RightInspector, {
        drawerOpen: true,
        embedded: true,
        shellMode: 'landscape',
      }));
    });

    expect(byTestId('fla-structure-inspector')).not.toBeNull();
    expect(byTestId('native-content-instance-note')?.textContent).toContain(
      '实例编辑',
    );
    expect(byTestId('native-content-add')).toBeNull();
    expect(byTestId('native-definition-copy-for-instance')).not.toBeNull();
    // The same inspector owner exposes the legal coverage-mask relationship.
    expect(byTestId('layer-coverage-mask')).not.toBeNull();

    const revisionBefore = editorProjectStore.getSnapshot()!.revision;
    await act(async () => byTestId<HTMLButtonElement>('native-enter-shared-edit')!.click());
    expect(byTestId('native-content-add')).not.toBeNull();
    expect(byTestId('native-content-replace')).not.toBeNull();
    expect(byTestId('native-target-layer-0')).not.toBeNull();
    // Entering shared editing is a scope change, not a project write.
    expect(editorProjectStore.getSnapshot()!.revision).toBe(revisionBefore);

    const frameCount = definitionOf(
      editorProjectStore.getSnapshot()!.project,
      fixture.animationId,
    ).structure!.frames.length;
    await act(async () => byTestId<HTMLButtonElement>('native-content-add')!.click());
    expect(
      container.querySelector('[data-testid="native-content-picker"]'),
    ).not.toBeNull();
    // Cancelling the real source picker leaves Project and History untouched.
    const picker = container.querySelector<HTMLElement>(
      '[data-testid="native-content-picker"]',
    )!;
    const cancel = [...picker.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent?.includes('取消'));
    expect(cancel).toBeTruthy();
    await act(async () => cancel!.click());
    expect(editorProjectStore.getSnapshot()!.revision).toBe(revisionBefore);
    expect(
      definitionOf(editorProjectStore.getSnapshot()!.project, fixture.animationId)
        .structure!.frames,
    ).toHaveLength(frameCount);
    const context = byTestId('graphic-structure-context')!;
    expect(context.textContent).toContain('共享定义');
    await act(async () => context.querySelector<HTMLButtonElement>('button')!.click());
    expect(selectionStore.getStructuredEditScope()).toBeNull();
    expect(selectionStore.getSelectedLayerId()).toBe(fixture.layerId);
    expect(byTestId('native-content-add')).toBeNull();
    expect(byTestId('native-content-instance-note')).not.toBeNull();
    expect(editorProjectStore.getSnapshot()!.revision).toBe(revisionBefore);

    // Creating a new native Definition from two staged real nodes is a single
    // formal write, and it stays in the same structure-tree workflow.
    for (let index = 0; index < 8; index += 1) {
      const create = byTestId<HTMLButtonElement>('native-graphic-create');
      if (create && !create.disabled) break;
      const item = container.querySelectorAll<HTMLElement>('[role="treeitem"]')[index];
      if (!item) break;
      await act(async () => item.click());
      const stage = byTestId<HTMLButtonElement>('fla-subtree-stage-toggle');
      if (stage && !stage.disabled) {
        await act(async () => stage.click());
      }
    }
    const create = byTestId<HTMLButtonElement>('native-graphic-create');
    expect(create).not.toBeNull();
    expect(create!.disabled).toBe(false);
    const beforeCreate = editorProjectStore.getSnapshot()!;
    await act(async () => create!.click());
    const afterCreate = editorProjectStore.getSnapshot()!;
    expect(afterCreate.project.animations).toHaveLength(
      beforeCreate.project.animations.length + 1,
    );
    expect(afterCreate.revision).toBe(beforeCreate.revision + 1);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(byTestId('native-graphic-notice')?.textContent).toContain(
      '已创建原生元件',
    );
  });

  it('exposes exposure, frame and layer authoring in the real timeline and suspends it during playback', async () => {
    const fixture = buildMultiLayerNativeProject();
    openFixture(fixture);
    setInternalContext(fixture);
    const renderTimeline = async (playbackStatus: 'idle' | 'playing') => {
      await act(async () => {
        root.render(createElement(PendingDialoguePlacementProvider, {
          desktopWorkbench: true,
          children: createElement<TimelineDockProps>(TimelineDock, {
            docked: true,
            playbackStatus,
            presentation: 'desktop',
          }),
        }));
      });
    };

    await renderTimeline('idle');
    expect(byTestId('fla-internal-timeline-bar')).not.toBeNull();
    for (const id of [
      'fla-internal-authoring-toggle',
      'fla-internal-exposure-frame',
      'fla-internal-insert-blank-frame',
      'fla-internal-copy-frame',
      'fla-internal-exposure-count',
      'fla-internal-extend-exposure',
      'fla-internal-shorten-exposure',
      'fla-internal-exposure-layer',
      'fla-internal-add-layer',
      'fla-internal-remove-layer',
      'fla-internal-move-layer-backward',
      'fla-internal-move-layer-forward',
    ]) {
      expect(byTestId(id), id).not.toBeNull();
    }

    const before = editorProjectStore.getSnapshot()!;
    await act(async () => byTestId<HTMLButtonElement>('fla-internal-insert-blank-frame')!.click());
    const after = editorProjectStore.getSnapshot()!;
    expect(after.revision).toBe(before.revision + 1);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    // A blank keyframe blanks the current authored frame in place; it is not a
    // new frame and it must not disturb the neighbouring frames.
    const blanked = definitionOf(after.project, fixture.animationId);
    const beforeDefinition = definitionOf(before.project, fixture.animationId);
    expect(blanked.structure!.frames.map((frame) => frame.ordinal)).toEqual([0, 1, 2]);
    expect(blanked.structure!.frames[1]!.layers.flatMap((layer) => layer.nodes)).toEqual([]);
    expect(blanked.structure!.frames[0]).toEqual(beforeDefinition.structure!.frames[0]);
    expect(blanked.structure!.frames[2]).toEqual(beforeDefinition.structure!.frames[2]);

    // Playback owns the timeline: the internal authoring view is suspended and
    // its later resume re-reads the same preserved context.
    await renderTimeline('playing');
    expect(byTestId('fla-internal-timeline-bar')).toBeNull();
    expect(timelineUiStore.getSnapshot().flaGraphicInternalContext?.layerId).toBe(
      fixture.layerId,
    );
    await renderTimeline('idle');
    expect(byTestId('fla-internal-timeline-bar')).not.toBeNull();
    expect(
      timelineUiStore.getSnapshot().flaGraphicInternalContext
        ?.exposureFrameOrdinal,
    ).toBe(1);
  });
});
