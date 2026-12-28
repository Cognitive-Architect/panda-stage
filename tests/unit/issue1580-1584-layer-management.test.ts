// @vitest-environment happy-dom
import { randomUUID } from 'node:crypto';
import { act, createElement, useSyncExternalStore } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import demo from '../../demo-project/project-v1.example.json';
import {
  evaluatedLayerWorldMatrix,
  evaluateShotAtTime,
  LayerService,
  migrateProject,
  ProjectSchema,
  type Layer,
  type Project,
} from '../../src/domain';
import { analyzeLayerDeleteImpact, sameLayerDeleteImpact } from '../../src/renderer/features/properties/layerDeleteSafety';
import { BatchLayerControls } from '../../src/renderer/features/properties/BatchLayerControls';
import { LayerOrderControls, shouldDeleteSelectedLayer } from '../../src/renderer/features/properties/LayerOrderControls';
import { RightInspector } from '../../src/renderer/shell/RightInspector';
import {
  encodeLayerDragPayload,
  getContentLayersDescending,
  isLayerDragDisallowedTarget,
  resolveLayerListDropTarget,
  resolveLayerReorderPlan,
  validateLayerReorderCommit,
} from '../../src/renderer/features/properties/layerReorder';
import { buildParentChainViewModel } from '../../src/renderer/features/properties/parentChainModel';
import { ShotLayerListPanel } from '../../src/renderer/features/properties/ShotLayerListPanel';
import { LayerObjectContextMenu, LayerObjectMenuTrigger } from '../../src/renderer/features/properties/LayerObjectMenu';
import { Lock } from 'lucide-react';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { layerListUiStore } from '../../src/renderer/stores/layerListUiStore';
import { layerStore } from '../../src/renderer/stores/layerStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeLayer(
  assetId: string,
  name: string,
  zIndex: number,
  overrides: Partial<Layer> = {},
): Layer {
  return {
    id: randomUUID(),
    source: { kind: 'asset', assetId },
    anchor: 'center',
    x: 500,
    y: 400,
    zIndex,
    name,
    scaleX: 1,
    scaleY: 1,
    rotationDeg: 0,
    opacity: 1,
    locked: false,
    visible: true,
    flipX: false,
    ...overrides,
  };
}

function createLayerFixture() {
  const base = migrateProject(demo);
  const asset = base.assets.find(({ kind }) => kind === 'image')!;
  const bg = makeLayer(asset.id, '正式背景', 0, { locked: true });
  const charA = makeLayer(asset.id, '角色甲', 1);
  const propB = makeLayer(asset.id, '道具乙', 2);
  const ctrlC = makeLayer(asset.id, '控制层丙', 3, { source: { kind: 'control' } });
  const lockedD = makeLayer(asset.id, '锁定丁', 4, { locked: true });

  const shot0 = {
    ...base.shots[0]!,
    layers: [bg, charA, propB, ctrlC, lockedD],
    backgroundLayerId: bg.id,
    dialogues: [],
    audioClips: [],
    timelineEvents: [],
  };
  const emptyShot = {
    ...base.shots[0]!,
    id: randomUUID(),
    name: '空镜头',
    layers: [],
    backgroundLayerId: null,
    dialogues: [],
    audioClips: [],
    timelineEvents: [],
  };
  const project: Project = ProjectSchema.parse({
    ...base,
    shots: [shot0, emptyShot],
  });
  return { project, shotId: shot0.id, emptyShotId: emptyShot.id, bg, charA, propB, ctrlC, lockedD };
}

describe('RF-P3 Layer Management (#1580–#1584)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    layerListUiStore.setParentChainVisible(false);
    timelineUiStore.seek(0, 3000);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    selectionStore.clear();
  });

  it.each(['more', 'context'])('builds commands only for the open %s menu and keeps actions current across edits', mode => {
    const reads: string[] = [];
    let applied = '';
    const render = (label: string) => act(() => {
      const trigger = createElement(LayerObjectMenuTrigger, { layerId: 'layer', layerName: '角色' });
      root.render(createElement(LayerObjectContextMenu, {
        layerName: '角色',
        children: createElement('div', null, trigger),
        getCommands: () => {
          reads.push(label);
          return [{ id: 'lock', label, group: 'state' as const, icon: Lock, run: () => { applied = label; } }];
        },
      }));
    });
    render('旧操作');
    render('锁定');
    expect(reads).toEqual([]);
    const more = container.querySelector<HTMLButtonElement>('[data-testid="layer-row-more-trigger"]')!;
    act(() => {
      if (mode === 'context') {
        more.parentElement!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, button: 2 }));
        return;
      }
      more.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
      more.click();
    });
    const action = () => document.body.querySelector<HTMLButtonElement>('[data-testid="layer-menu-lock"]')!;
    expect(action().textContent).toBe('锁定');
    render('解锁');
    act(() => action().click());
    expect(applied).toBe('解锁');
  });

  it('#1580 S01: renders empty legal shot with toolbar and standalone createControl (1 History + undoable)', () => {
    const { project, emptyShotId } = createLayerFixture();
    editorProjectStore.open('D:/p3-s01-empty.pandastage', project);
    shotStore.select(emptyShotId);

    act(() => {
      root.render(createElement(ShotLayerListPanel));
    });

    expect(container.querySelector('[data-testid="shot-layer-list-panel"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="layer-list-empty-state"]')).not.toBeNull();

    const createBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="layer-create-control-button"]',
    );
    expect(createBtn).not.toBeNull();

    const undoBefore = editorProjectStore.history.getSnapshot().undoCount;
    act(() => {
      createBtn!.click();
    });

    const liveShot = editorProjectStore
      .getSnapshot()!
      .project.shots.find((s) => s.id === emptyShotId)!;
    expect(liveShot.layers).toHaveLength(1);
    expect(liveShot.layers[0]!.source.kind).toBe('control');
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore + 1);
    expect(selectionStore.getSelectedLayerId()).toBe(liveShot.layers[0]!.id);

    // Undo removes the created control layer cleanly
    act(() => {
      editorProjectStore.undo();
    });
    const undoneShot = editorProjectStore
      .getSnapshot()!
      .project.shots.find((s) => s.id === emptyShotId)!;
    expect(undoneShot.layers).toHaveLength(0);
  });

  it('#1580/#1581 S01+S02: renders compact rows in zIndex desc order without permanent checkboxes and supports Ctrl/Shift/Ctrl+A selection', () => {
    const { project, shotId, bg, charA, propB, ctrlC, lockedD } = createLayerFixture();
    editorProjectStore.open('D:/p3-s02-gestures.pandastage', project);
    shotStore.select(shotId);

    act(() => {
      root.render(createElement(ShotLayerListPanel));
    });

    // No permanent row checkboxes
    expect(container.querySelectorAll('.workbench-layer-row input[type="checkbox"]')).toHaveLength(0);

    // Rows ordered by zIndex descending
    const rowIds = Array.from(
      container.querySelectorAll<HTMLElement>('.workbench-layer-row'),
    ).map((el) => el.dataset.layerId);
    expect(rowIds).toEqual([lockedD.id, ctrlC.id, propB.id, charA.id, bg.id]);

    const nameBtn = (id: string) =>
      container.querySelector<HTMLButtonElement>(
        `[data-testid="layer-list-row-${id}"] .workbench-layer-name`,
      )!;

    // Single click selects charA
    act(() => {
      nameBtn(charA.id).click();
    });
    expect(selectionStore.getSelectedLayerId()).toBe(charA.id);
    expect(selectionStore.getSelectedLayerIds()).toEqual([charA.id]);

    // Ctrl+Click adds lockedD (locked layer is selectable)
    act(() => {
      nameBtn(lockedD.id).dispatchEvent(
        new MouseEvent('click', { bubbles: true, ctrlKey: true }),
      );
    });
    expect(selectionStore.getSelectedLayerIds()).toEqual([charA.id, lockedD.id]);
    expect(selectionStore.getSelectedLayerId()).toBe(lockedD.id);
    expect(layerListUiStore.getSnapshot().batchSelectedLayerIds).toEqual([charA.id, lockedD.id]);

    // Shift+Click from anchor selects range [ctrlC, propB, charA]
    act(() => {
      nameBtn(charA.id).click();
    });
    act(() => {
      nameBtn(ctrlC.id).dispatchEvent(
        new MouseEvent('click', { bubbles: true, shiftKey: true }),
      );
    });
    expect(selectionStore.getSelectedLayerIds()).toEqual([ctrlC.id, propB.id, charA.id]);
    expect(selectionStore.getSelectedLayerId()).toBe(ctrlC.id);

    // Ctrl+A selects all visible content layers (excludes formal background)
    const panel = container.querySelector<HTMLElement>('[data-testid="shot-layer-list-panel"]')!;
    act(() => {
      panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true }));
    });
    expect(selectionStore.getSelectedLayerIds()).toEqual([lockedD.id, ctrlC.id, propB.id, charA.id]);
    expect(selectionStore.getSelectedLayerIds()).not.toContain(bg.id);
  });

  it('#1582 S03: supports target isolation, inline rename with IME/Esc/error retention, search with hidden-selection count, and dependency-safe delete', () => {
    const { project, shotId, charA, propB, ctrlC } = createLayerFixture();
    const service = new LayerService();
    // Bind propB -> ctrlC so deleting ctrlC has a real base-parent dependency
    const withParent = service.setParent(project, shotId, propB.id, ctrlC.id, 0);
    editorProjectStore.open('D:/p3-s03-ops.pandastage', withParent);
    shotStore.select(shotId);
    selectionStore.select(charA.id);

    act(() => {
      root.render(createElement(ShotLayerListPanel));
    });

    // Target isolation: toggling visibility on non-primary propB does NOT change primary charA
    const propVisBtn = container.querySelector<HTMLButtonElement>(
      `[data-testid="layer-list-row-${propB.id}"] button[aria-label="隐藏图层"]`,
    )!;
    act(() => {
      propVisBtn.click();
    });
    expect(selectionStore.getSelectedLayerId()).toBe(charA.id);
    const updatedPropB = editorProjectStore
      .getSnapshot()!
      .project.shots[0]!.layers.find((l) => l.id === propB.id)!;
    expect(updatedPropB.visible).toBe(false);

    // Double-click non-primary propB name opens inline rename without losing charA as primary
    const propNameBtn = container.querySelector<HTMLButtonElement>(
      `[data-testid="layer-list-row-${propB.id}"] .workbench-layer-name`,
    )!;
    act(() => {
      propNameBtn.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    const renameInput = container.querySelector<HTMLInputElement>(
      '[data-testid="layer-inline-rename-input"]',
    )!;
    expect(renameInput).not.toBeNull();
    expect(renameInput.value).toBe('道具乙');

    // Empty name submission retains draft and displays error without writing Project
    const revBeforeRename = editorProjectStore.getSnapshot()!.revision;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(renameInput, '   ');
      renameInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="layer-inline-rename-apply"]')!
        .click();
    });
    expect(container.querySelector('[data-testid="layer-inline-rename-error"]')).not.toBeNull();
    expect(editorProjectStore.getSnapshot()!.revision).toBe(revBeforeRename);

    // IME composing Enter does NOT commit
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(renameInput, '新道具名');
      renameInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      const imeEvent = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true });
      Object.defineProperty(imeEvent, 'isComposing', { value: true });
      renameInput.dispatchEvent(imeEvent);
    });
    expect(editorProjectStore.getSnapshot()!.revision).toBe(revBeforeRename);

    // Confirm button commits once (1 History)
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="layer-inline-rename-apply"]')!
        .click();
    });
    expect(
      editorProjectStore.getSnapshot()!.project.shots[0]!.layers.find((l) => l.id === propB.id)!
        .name,
    ).toBe('新道具名');

    // Search filters by name/type and preserves hidden selection
    act(() => {
      selectionStore.select(charA.id);
    });
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="layer-search-toggle"]')!.click();
    });
    const searchInput = container.querySelector<HTMLInputElement>(
      '[data-testid="layer-search-input"]',
    )!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(searchInput, '控制层');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.querySelectorAll('.workbench-layer-row')).toHaveLength(1);
    expect(selectionStore.getSelectedLayerId()).toBe(charA.id);
    expect(container.querySelector('[data-testid="layer-hidden-selection-notice"]')).not.toBeNull();

    // Clear search
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="layer-search-clear"]')!.click();
    });
    expect(container.querySelectorAll('.workbench-layer-row')).toHaveLength(5);

    // Dependency-safe delete: ctrlC has child propB -> requires confirmation
    const impact = analyzeLayerDeleteImpact(editorProjectStore.getSnapshot()!.project.shots[0]!, ctrlC.id)!;
    expect(impact.requiresConfirmation).toBe(true);
    expect(impact.baseParentChildren.map((l) => l.id)).toEqual([propB.id]);

    // Press Delete inside layer list while ctrlC is selected -> opens confirm bar, does NOT trigger LayerOrderControls
    act(() => {
      selectionStore.select(ctrlC.id);
    });
    const panel = container.querySelector<HTMLElement>('[data-testid="shot-layer-list-panel"]')!;
    const deleteEvent = new KeyboardEvent('keydown', { key: 'Delete', bubbles: true });
    Object.defineProperty(deleteEvent, 'target', { value: panel });
    expect(shouldDeleteSelectedLayer(deleteEvent, ctrlC.id, false)).toBe(false);

    act(() => {
      panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
    });
    expect(container.querySelector(`[data-testid="layer-delete-confirm-${ctrlC.id}"]`)).not.toBeNull();

    // Confirm deletes ctrlC ONLY (propB survives with parentLayerId cleared)
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="layer-delete-confirm-apply"]')!.click();
    });
    const afterDeleteLayers = editorProjectStore.getSnapshot()!.project.shots[0]!.layers;
    expect(afterDeleteLayers.some((l) => l.id === ctrlC.id)).toBe(false);
    const survivingPropB = afterDeleteLayers.find((l) => l.id === propB.id)!;
    expect(survivingPropB).toBeDefined();
    expect(survivingPropB.parentLayerId).toBeUndefined();
  });

  it('#1583 S04: resolves descending insertion plans accurately across edges, net-zero, filtered lists, and 1-step History undo', () => {
    const { project, shotId, bg, charA, propB, ctrlC, lockedD } = createLayerFixture();
    const service = new LayerService();
    const withParent = service.setParent(project, shotId, propB.id, ctrlC.id, 0);
    editorProjectStore.open('D:/p3-s04-reorder.pandastage', withParent);
    shotStore.select(shotId);

    const shot = editorProjectStore.getSnapshot()!.project.shots[0]!;
    // Descending order: [lockedD, ctrlC, propB, charA]
    expect(getContentLayersDescending(shot).map((l) => l.id)).toEqual([
      lockedD.id,
      ctrlC.id,
      propB.id,
      charA.id,
    ]);

    // Move charA (bottom) BEFORE lockedD (top) -> new desc: [charA, lockedD, ctrlC, propB]
    const moveTopPlan = resolveLayerReorderPlan(shot, charA.id, lockedD.id, 'before')!;
    expect(moveTopPlan.isNoOp).toBe(false);
    const undoBefore = editorProjectStore.history.getSnapshot().undoCount;
    layerStore.reorder(moveTopPlan.sourceId, { toLayerId: moveTopPlan.toLayerId });
    expect(
      getContentLayersDescending(editorProjectStore.getSnapshot()!.project.shots[0]!).map(
        (l) => l.id,
      ),
    ).toEqual([charA.id, lockedD.id, ctrlC.id, propB.id]);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore + 1);

    // Parent binding is untouched by reorder
    const reorderedPropB = editorProjectStore
      .getSnapshot()!
      .project.shots[0]!.layers.find((l) => l.id === propB.id)!;
    expect(reorderedPropB.parentLayerId).toBe(ctrlC.id);

    // Undo restores exact order
    editorProjectStore.undo();
    expect(
      getContentLayersDescending(editorProjectStore.getSnapshot()!.project.shots[0]!).map(
        (l) => l.id,
      ),
    ).toEqual([lockedD.id, ctrlC.id, propB.id, charA.id]);

    // Adjacent net-zero: propB AFTER ctrlC is already there
    const noopPlan = resolveLayerReorderPlan(shot, propB.id, ctrlC.id, 'after')!;
    expect(noopPlan.isNoOp).toBe(true);

    // Locked source or background target rejected
    expect(resolveLayerReorderPlan(shot, lockedD.id, charA.id, 'after')).toBeNull();
    expect(resolveLayerReorderPlan(shot, charA.id, bg.id, 'before')).toBeNull();

    // Hit testing covers upper/lower halves, inter-row gap, and out-of-bounds null
    const bounds = [
      { id: 'a', top: 0, bottom: 28 },
      { id: 'b', top: 30, bottom: 58 },
    ];
    expect(resolveLayerListDropTarget(5, bounds)).toEqual({ targetId: 'a', edge: 'before' });
    expect(resolveLayerListDropTarget(22, bounds)).toEqual({ targetId: 'a', edge: 'after' });
    expect(resolveLayerListDropTarget(29.5, bounds)).toEqual({ targetId: 'b', edge: 'before' });
    expect(resolveLayerListDropTarget(100, bounds)).toBeNull();

    // Commit validation rejects stale projectInstanceId or altered order
    const liveInstanceId = editorProjectStore.getProjectInstanceId()!;
    const validSession = {
      sourceId: charA.id,
      projectInstanceId: liveInstanceId,
      shotId,
      initialContentOrder: [lockedD.id, ctrlC.id, propB.id, charA.id],
    };
    const payload = encodeLayerDragPayload(liveInstanceId, shotId, charA.id);
    expect(
      validateLayerReorderCommit(
        {
          getSnapshot: editorProjectStore.getSnapshot,
          getProjectInstanceId: editorProjectStore.getProjectInstanceId,
          getCurrentShotId: shotStore.getCurrentShotId,
        },
        { ...validSession, projectInstanceId: liveInstanceId + 99 },
        lockedD.id,
        'before',
        payload,
      ),
    ).toBeNull();

    // Disallowed drag targets
    const inputEl = document.createElement('input');
    expect(isLayerDragDisallowedTarget(inputEl)).toBe(true);
  });

  it('#1584 S05: distinguishes filter-hidden parent from real missing parent and exposes contextual batch toolbar on multi-select', () => {
    const { project, shotId, charA, propB, ctrlC, lockedD } = createLayerFixture();
    const service = new LayerService();
    const withParent = service.setParent(project, shotId, propB.id, ctrlC.id, 0);
    editorProjectStore.open('D:/p3-s05-parent-batch.pandastage', withParent);
    shotStore.select(shotId);

    // Filter out ctrlC so propB's parent is hidden by search (NOT missing!)
    const shot = editorProjectStore.getSnapshot()!.project.shots[0]!;
    const filteredVm = buildParentChainViewModel(shot, 0, propB.id, {
      visibleLayerIds: new Set([propB.id, charA.id]),
    });
    const propRow = filteredVm.rows.find((r) => r.layer.id === propB.id)!;
    expect(propRow.parentHiddenByFilter).toBe(true);
    expect(propRow.parentMissing).toBe(false);
    expect(propRow.tooltip).toContain('父级已筛选隐藏');
    expect(filteredVm.edges).toHaveLength(0);

    // Render panel: batch toolbar hidden when only 1 layer selected
    selectionStore.select(charA.id);
    act(() => {
      root.render(createElement(ShotLayerListPanel));
    });
    expect(container.querySelector('[data-testid="batch-parent-toolbar"]')).toBeNull();

    // Multi-select charA + propB + lockedD -> contextual batch toolbar appears with real counts
    act(() => {
      selectionStore.setSelectedLayerIds([charA.id, propB.id, lockedD.id], charA.id);
    });
    const batchBar = container.querySelector('[data-testid="batch-parent-toolbar"]');
    expect(batchBar).not.toBeNull();
    expect(container.querySelector('[data-testid="layer-batch-count"]')?.textContent).toContain('已选 3 项');
    expect(container.querySelector('[data-testid="layer-batch-count"]')?.textContent).toContain('1 项锁定');

    // Switch to Align and Rename tabs inside compact contextual batch toolbar
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="layer-batch-tab-layout"]')!.click();
    });
    expect(container.querySelector('[data-testid="layer-batch-layout-section"]')).not.toBeNull();

    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="layer-batch-tab-rename"]')!.click();
    });
    expect(container.querySelector('[data-testid="layer-batch-rename-section"]')).not.toBeNull();

    // Back to Parent tab: createControllerAndBindLayers binds editable layers in 1 History
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="layer-batch-tab-parent"]')!.click();
    });
    const undoBefore = editorProjectStore.history.getSnapshot().undoCount;
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="batch-parent-create-control"]')!
        .click();
    });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore + 1);
    const updatedLayers = editorProjectStore.getSnapshot()!.project.shots[0]!.layers;
    const newControllerId = selectionStore.getSelectedLayerId()!;
    expect(updatedLayers.find((l) => l.id === charA.id)!.parentLayerId).toBe(newControllerId);
    expect(updatedLayers.find((l) => l.id === propB.id)!.parentLayerId).toBe(newControllerId);
    // Locked layer was NOT modified
    expect(updatedLayers.find((l) => l.id === lockedD.id)!.parentLayerId).toBeUndefined();
  });

  it('#1634 R01+R03: RightInspector and LayerOrderControls enforce dependency confirmation, re-check changed impact, and preserve remaining multi-selection', () => {
    const { project, shotId, charA, propB, ctrlC } = createLayerFixture();
    const service = new LayerService();
    const withParent = service.setParent(project, shotId, propB.id, ctrlC.id, 0);
    editorProjectStore.open('D:/p3-1634-r01-r03.pandastage', withParent);
    shotStore.select(shotId);
    selectionStore.setSelectedLayerIds([charA.id, propB.id, ctrlC.id], ctrlC.id);

    // 1) LayerOrderControls delete of primary ctrlC (has child propB) -> opens confirm, preserves {charA, propB} after confirm
    act(() => {
      root.render(createElement(() => LayerOrderControls({ compact: false })));
    });
    const revBefore = editorProjectStore.getSnapshot()!.revision;
    act(() => {
      container.querySelector<HTMLButtonElement>('.layer-delete-button')!.click();
    });
    const confirmBar = container.querySelector('[data-testid="layer-order-delete-confirm"]');
    expect(confirmBar).not.toBeNull();
    expect(editorProjectStore.getSnapshot()!.revision).toBe(revBefore);

    // Mutate relationship while confirm is open (add charA -> ctrlC) -> confirming must re-prompt instead of deleting!
    act(() => {
      layerStore.setParent(charA.id, ctrlC.id, 0);
    });
    const revAfterRelationChange = editorProjectStore.getSnapshot()!.revision;
    act(() => {
      confirmBar!.querySelector<HTMLButtonElement>('[data-ui-variant="danger"]')!.click();
    });
    expect(editorProjectStore.getSnapshot()!.revision).toBe(revAfterRelationChange);
    expect(
      container.querySelector('[data-testid="layer-order-delete-confirm"]')?.textContent,
    ).toContain('2 个子图层');

    // Second confirm against latest real impact succeeds, removes ONLY ctrlC, and preserves {charA, propB} selection!
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="layer-order-delete-confirm"] [data-ui-variant="danger"]',
        )!
        .click();
    });
    const remainingIds = editorProjectStore.getSnapshot()!.project.shots[0]!.layers.map((l) => l.id);
    expect(remainingIds).not.toContain(ctrlC.id);
    expect(remainingIds).toContain(charA.id);
    expect(remainingIds).toContain(propB.id);
    expect(selectionStore.getSelectedLayerIds()).toEqual([charA.id, propB.id]);
    expect(selectionStore.getSelectedLayerId()).toBe(propB.id);

    // 2) Multi-object Properties no longer exposes the primary single-object menu. The singleton menu still confirms real dependencies.
    act(() => {
      layerStore.setParent(charA.id, propB.id, 0);
    });
    expect(
      sameLayerDeleteImpact(
        analyzeLayerDeleteImpact(editorProjectStore.getSnapshot()!.project.shots[0]!, propB.id)!,
        analyzeLayerDeleteImpact(editorProjectStore.getSnapshot()!.project.shots[0]!, propB.id)!,
      ),
    ).toBe(true);
    act(() => {
      root.render(createElement(() => RightInspector({ layerListDocked: true })));
    });
    expect(container.querySelector('[data-testid="batch-property-controls"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="right-inspector-object-menu-trigger"]')).toBeNull();
    expect(selectionStore.getSelectedLayerIds()).toEqual([charA.id, propB.id]);
    act(() => selectionStore.select(propB.id));
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="right-inspector-object-menu-trigger"]',
    );
    expect(trigger).not.toBeNull();
    act(() => {
      trigger!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
      trigger!.click();
    });
    const deleteMenuItem = Array.from(document.body.querySelectorAll('[role="menuitem"]')).find(
      (el) => el.textContent?.includes('删除图层'),
    ) as HTMLElement | undefined;
    expect(deleteMenuItem).toBeDefined();
    const revBeforeInspectorDelete = editorProjectStore.getSnapshot()!.revision;
    act(() => {
      deleteMenuItem!.click();
    });
    // Must show confirmation instead of deleting directly!
    expect(container.querySelector('[data-testid="right-inspector-delete-confirm"]')).not.toBeNull();
    expect(editorProjectStore.getSnapshot()!.revision).toBe(revBeforeInspectorDelete);

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="right-inspector-delete-confirm-apply"]')!
        .click();
    });
    expect(
      editorProjectStore.getSnapshot()!.project.shots[0]!.layers.some((l) => l.id === propB.id),
    ).toBe(false);
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.layers.some((l) => l.id === charA.id)).toBe(true);
    expect(selectionStore.getSelectedLayerIds()).toEqual([]);
    expect(selectionStore.getSelectedLayerId()).toBeNull();
  });

  it('#1635: batch deletion confirms relationship changes, preserves the current pose, and undoes once', () => {
    const { project, shotId, bg, charA, propB, ctrlC, lockedD } = createLayerFixture();
    const service = new LayerService();
    const mask = makeLayer(project.assets.find(({ kind }) => kind === 'image')!.id, '遮罩', 5, {
      maskTargets: [charA.id],
    });
    const start = ProjectSchema.parse({
      ...project,
      shots: project.shots.map((shot) => shot.id === shotId ? {
        ...shot,
        layers: [...shot.layers, mask],
        timelineEvents: [{
          id: randomUUID(), layerId: charA.id, type: 'move',
          startMs: 0, endMs: 2000, easing: 'linear',
          from: { x: 500, y: 400 }, to: { x: 900, y: 400 },
        }],
      } : shot),
    });
    const withParent = service.setParent(start, shotId, propB.id, charA.id, 0);
    const linked = service.setParentKey(withParent, shotId, ctrlC.id, 500, charA.id);
    editorProjectStore.open('D:/p3-1635-batch-delete.pandastage', linked);
    shotStore.select(shotId);
    timelineUiStore.seek(1000, 3000);
    selectionStore.setSelectedLayerIds([charA.id, lockedD.id], charA.id);

    const before = editorProjectStore.getSnapshot()!;
    const undoBefore = editorProjectStore.history.getSnapshot().undoCount;
    const shotOf = (value: Project) => value.shots.find(({ id }) => id === shotId)!;
    const childX = (value: Project, timeMs: number) => evaluatedLayerWorldMatrix(
      evaluateShotAtTime(shotOf(value), timeMs, value).layers.find(({ id }) => id === propB.id)!,
    ).tx;
    expect(childX(before.project, 1000) - childX(before.project, 0)).toBeCloseTo(200);

    function MountedBatchControls() {
      const snapshot = useSyncExternalStore(editorProjectStore.subscribe, editorProjectStore.getSnapshot)!;
      return createElement(BatchLayerControls, {
        snapshot,
        shotId,
        layers: shotOf(snapshot.project).layers.filter(({ id }) => id !== bg.id),
      });
    }
    act(() => root.render(createElement(MountedBatchControls)));
    const controls = container.querySelector<HTMLDetailsElement>('[data-testid="batch-layer-controls"]')!;
    act(() => { controls.open = true; });
    const click = (text: string) => {
      const button = [...controls.querySelectorAll('button')].find((el) => el.textContent === text);
      expect(button).toBeDefined();
      act(() => button!.click());
    };
    const expectUnchanged = () => {
      expect(editorProjectStore.getSnapshot()).toBe(before);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore);
    };

    click('删除图层（1）');
    const impact = controls.querySelector('[role="alert"]')?.textContent;
    expect(impact).toContain(charA.name);
    expect(impact).not.toContain(lockedD.name);
    expect(impact).toContain('1 个子图层将解除基础父级');
    expect(impact).toContain('1 个图层的动态交接段将冻结姿态');
    expect(impact).toContain('1 个遮罩图层将移除失效遮罩引用');
    expect(impact).toContain('不会删除素材文件');
    expectUnchanged();

    click('取消删除');
    expect(controls.querySelector('[role="alert"]')).toBeNull();
    expectUnchanged();

    click('删除图层（1）');
    click('确认删除图层（1）');
    const after = editorProjectStore.getSnapshot()!;
    const remaining = shotOf(after.project).layers;
    expect(remaining.map(({ id }) => id)).toEqual(shotOf(before.project).layers
      .filter(({ id }) => id !== charA.id).map(({ id }) => id));
    expect(remaining.find(({ id }) => id === propB.id)?.parentLayerId).toBeUndefined();
    expect(remaining.find(({ id }) => id === ctrlC.id)?.parentKeys?.[0]?.parentLayerId).toBeNull();
    expect(remaining.find(({ id }) => id === mask.id)?.maskTargets).toEqual([]);
    expect(remaining.find(({ id }) => id === lockedD.id)?.locked).toBe(true);
    expect(after.project.assets).toEqual(before.project.assets);
    expect(childX(after.project, 1000)).toBeCloseTo(childX(before.project, 1000));
    expect(selectionStore.getSelectedLayerIds()).toEqual([lockedD.id]);
    expect(after.revision).toBe(before.revision + 1);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore + 1);
    expect([...controls.querySelectorAll('button')].find((el) => el.textContent === '删除图层（0）')?.disabled)
      .toBe(true);

    act(() => editorProjectStore.undo());
    expect(shotOf(editorProjectStore.getSnapshot()!.project)).toEqual(shotOf(before.project));
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore);
  });

  it('#1634 R02: collapsing BatchLayerControls preserves formal selection, primary, and range anchor', () => {
    const { project, shotId, charA, propB, ctrlC } = createLayerFixture();
    editorProjectStore.open('D:/p3-1634-r02-collapse.pandastage', project);
    shotStore.select(shotId);
    selectionStore.select(charA.id);
    selectionStore.selectLayerRange(ctrlC.id, [ctrlC.id, propB.id, charA.id]);
    expect(selectionStore.getSelectedLayerIds()).toEqual([ctrlC.id, propB.id, charA.id]);
    expect(selectionStore.getSelectionAnchorLayerId()).toBe(charA.id);

    const snapshot = editorProjectStore.getSnapshot()!;
    const contentLayers = snapshot.project.shots[0]!.layers.filter(
      (l) => l.id !== snapshot.project.shots[0]!.backgroundLayerId,
    );

    act(() => {
      root.render(
        createElement(BatchLayerControls, {
          snapshot,
          shotId,
          layers: contentLayers,
        }),
      );
    });

    const details = container.querySelector<HTMLDetailsElement>(
      '[data-testid="batch-layer-controls"]',
    )!;
    act(() => {
      details.open = true;
      details.dispatchEvent(new Event('toggle'));
    });
    act(() => {
      details.open = false;
      details.dispatchEvent(new Event('toggle'));
    });

    // Formal selection, primary, and range anchor remain intact after collapsing details!
    expect(selectionStore.getSelectedLayerIds()).toEqual([ctrlC.id, propB.id, charA.id]);
    expect(selectionStore.getSelectedLayerId()).toBe(ctrlC.id);
    expect(selectionStore.getSelectionAnchorLayerId()).toBe(charA.id);
  });

  it('#1634 R04: preserves active rename draft on A while operating on B, and never resurrects stale draft after delete + Undo', () => {
    const { project, shotId, charA, propB, ctrlC } = createLayerFixture();
    const service = new LayerService();
    const withParent = service.setParent(project, shotId, propB.id, ctrlC.id, 0);
    editorProjectStore.open('D:/p3-1634-r04-draft.pandastage', withParent);
    shotStore.select(shotId);
    selectionStore.select(charA.id);

    act(() => {
      root.render(createElement(ShotLayerListPanel));
    });

    // Start inline rename on charA and type a draft
    const charNameBtn = container.querySelector<HTMLButtonElement>(
      `[data-testid="layer-list-row-${charA.id}"] .workbench-layer-name`,
    )!;
    act(() => {
      charNameBtn.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    const renameInput = container.querySelector<HTMLInputElement>(
      '[data-testid="layer-inline-rename-input"]',
    )!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(renameInput, '未提交草稿名');
      renameInput.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // Trigger dependency-delete confirmation on ctrlC (different layer B) via Delete key after selecting ctrlC
    act(() => {
      selectionStore.select(ctrlC.id);
    });
    const panel = container.querySelector<HTMLElement>('[data-testid="shot-layer-list-panel"]')!;
    act(() => {
      panel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
    });
    expect(container.querySelector(`[data-testid="layer-delete-confirm-${ctrlC.id}"]`)).not.toBeNull();
    // charA's rename draft is STILL open and preserves user's text!
    expect(
      container.querySelector<HTMLInputElement>('[data-testid="layer-inline-rename-input"]')?.value,
    ).toBe('未提交草稿名');

    // Cancel ctrlC's delete confirmation -> charA's rename draft is still intact!
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="layer-delete-confirm-cancel"]')!.click();
    });
    expect(
      container.querySelector<HTMLInputElement>('[data-testid="layer-inline-rename-input"]')?.value,
    ).toBe('未提交草稿名');

    // Now delete charA itself -> draft is cleared; Undo restoring charA must NOT resurrect old draft!
    act(() => {
      layerStore.deleteLayer(charA.id, 0);
    });
    expect(container.querySelector('[data-testid="layer-inline-rename-input"]')).toBeNull();
    act(() => {
      editorProjectStore.undo();
    });
    expect(
      editorProjectStore.getSnapshot()!.project.shots[0]!.layers.some((l) => l.id === charA.id),
    ).toBe(true);
    expect(container.querySelector('[data-testid="layer-inline-rename-input"]')).toBeNull();
  });

  it('#1634 R05: uses time-domain validLayerParentTargets for dynamic handoff and preserves attachment with 0 History on unchanged base parent confirm', () => {
    const { project, shotId, charA, propB, ctrlC } = createLayerFixture();
    const service = new LayerService();
    // Set base parent propB -> charA with a synthetic attachment, and dynamically detach propB at 500ms
    let nextProject = service.setParent(project, shotId, propB.id, charA.id, 0);
    nextProject = service.setParentKey(nextProject, shotId, propB.id, 500, null);
    const attachmentStub = {
      target: { kind: 'character-part' as const, partId: 'hand-right' },
      ownerLocalFallback: { a: 1, b: 0, c: 0, d: 1, tx: 10, ty: 5 },
    };
    nextProject = ProjectSchema.parse({
      ...nextProject,
      shots: nextProject.shots.map((s) =>
        s.id !== shotId
          ? s
          : {
              ...s,
              layers: s.layers.map((l) =>
                l.id === propB.id ? { ...l, parentAttachment: attachmentStub } : l,
              ),
            },
      ),
    });

    editorProjectStore.open('D:/p3-1634-r05-parent.pandastage', nextProject);
    shotStore.select(shotId);
    timelineUiStore.seek(600, 3000);

    act(() => {
      root.render(createElement(ShotLayerListPanel));
    });

    // 1) Open dynamic parent picker on charA at t=600ms: propB is detached at 500ms+,
    // so propB IS a valid dynamic parent target for charA at 600ms (would be rejected by static batch targets!)
    const charMore = container.querySelector<HTMLButtonElement>(
      `[data-testid="layer-list-row-${charA.id}"] [data-testid="layer-row-more-trigger"]`,
    )!;
    act(() => {
      charMore.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
      charMore.click();
    });
    const dynamicItem = document.body.querySelector<HTMLElement>(
      '[data-testid="layer-menu-set-dynamic-parent"]',
    )!;
    expect(dynamicItem).not.toBeNull();
    act(() => {
      dynamicItem.click();
    });
    const select = container.querySelector<HTMLSelectElement>(
      '[data-testid="layer-inline-parent-select"]',
    )!;
    const optionValues = Array.from(select.options).map((opt) => opt.value);
    expect(optionValues).toContain(propB.id);
    expect(optionValues).toContain(ctrlC.id);
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="layer-inline-parent-cancel"]')!.click();
    });

    // 2) Open base parent picker on propB (already bound to charA with parentAttachment) and confirm unchanged -> 0 History & attachment preserved!
    const propMore = container.querySelector<HTMLButtonElement>(
      `[data-testid="layer-list-row-${propB.id}"] [data-testid="layer-row-more-trigger"]`,
    )!;
    act(() => {
      propMore.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
      propMore.click();
    });
    const baseItem = document.body.querySelector<HTMLElement>(
      '[data-testid="layer-menu-set-base-parent"]',
    )!;
    act(() => {
      baseItem.click();
    });
    const undoBefore = editorProjectStore.history.getSnapshot().undoCount;
    const revBefore = editorProjectStore.getSnapshot()!.revision;
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="layer-inline-parent-apply"]')!.click();
    });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore);
    expect(editorProjectStore.getSnapshot()!.revision).toBe(revBefore);
    const livePropB = editorProjectStore
      .getSnapshot()!
      .project.shots[0]!.layers.find((l) => l.id === propB.id)!;
    expect(livePropB.parentAttachment).toEqual(attachmentStub);
  });
});
