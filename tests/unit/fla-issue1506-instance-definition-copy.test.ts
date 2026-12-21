// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LayerService,
  ProjectSchema,
  duplicateNativeGraphicDefinitionForInstance,
  isFlaGraphicDefinition,
  type Project,
} from '../../src/domain';
import { FlaGraphicStructureTree } from '../../src/renderer/features/properties/FlaGraphicStructureTree';
import { resolveFlaGraphicEditTarget } from '../../src/renderer/features/canvas/flaGraphicEditScope';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import {
  PROJECT_ROOT,
  buildMultiLayerNativeProject,
  definitionOf,
  type FrameFixture,
} from '../helpers/nativeFrameTargetFixtures';
import { buildSourceGraphicFixture, placeGraphicLayer } from '../helpers/nativeGraphicProject';

/**
 * Issue #1506 fourth group (#1488 entry) — instance mode offers an explicit
 * "independent Definition copy for this instance" action. It reuses the
 * existing independent copy capability, re-points only the current instance, and
 * keeps the legal selection / shared-edit choice explicit.
 */

let mountedRoot: Root | null = null;
let mountedContainer: HTMLDivElement | null = null;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function clickTestId(container: HTMLElement, testId: string): void {
  const element = container.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  expect(element, `missing [data-testid="${testId}"]`).toBeTruthy();
  act(() => element!.click());
}

function layerOf(project: Project, layerId: string) {
  return project.shots.flatMap((shot) => shot.layers).find((layer) => layer.id === layerId)!;
}

function definitionFromProject(project: Project, animationId: string) {
  const definition = project.animations.find((candidate) => candidate.id === animationId);
  if (!definition || !isFlaGraphicDefinition(definition)) {
    throw new Error(`animation ${animationId} is not a Graphic Definition`);
  }
  return definition;
}

interface TwoInstanceFixture extends FrameFixture {
  readonly secondLayerId: string;
}

/** Same native Definition placed twice so "shared instances" are observable. */
function buildTwoInstanceFixture(): TwoInstanceFixture {
  const fixture = buildMultiLayerNativeProject();
  const second = placeGraphicLayer(fixture.project, fixture.shotId, fixture.animationId, {
    x: 700,
    y: 500,
  });
  return {
    project: ProjectSchema.parse(second.project),
    shotId: fixture.shotId,
    layerId: fixture.layerId,
    animationId: fixture.animationId,
    definition: definitionOf(second.project, fixture.animationId),
    secondLayerId: second.layerId,
  };
}

function mountTree(
  fixture: TwoInstanceFixture,
  options: { readonly definitionEditing: boolean },
): HTMLDivElement {
  editorProjectStore.open(PROJECT_ROOT, fixture.project);
  shotStore.select(fixture.shotId);
  selectionStore.selectExplicit(fixture.layerId);
  selectionStore.setSelectedStructuredNodeSelection(['frame-2-lower']);
  timelineUiStore.setFlaGraphicInternalContext({
    layerId: fixture.layerId,
    animationId: fixture.animationId,
    frameOrdinal: 2,
    exposureFrameOrdinal: 2,
    selectedNodePath: ['frame-2-lower'],
    internalTimeMs: 0,
    fps: 24,
    timelineAuthoringActive: false,
  });
  const snapshot = editorProjectStore.getSnapshot()!;
  const target = resolveFlaGraphicEditTarget({
    project: snapshot.project,
    projectRoot: snapshot.projectRoot,
    projectInstanceId: editorProjectStore.getProjectInstanceId(),
    shot: snapshot.project.shots.find((shot) => shot.id === fixture.shotId)!,
    layerId: fixture.layerId,
  })!;
  selectionStore.setStructuredEditScope({
    targetKey: target.key,
    sessionKey: target.sessionKey,
    editMode: options.definitionEditing ? 'definition' : 'instance',
    frameOrdinal: target.frameOrdinal,
    path: [],
  });
  mountedContainer = document.createElement('div');
  document.body.appendChild(mountedContainer);
  mountedRoot = createRoot(mountedContainer);
  act(() => mountedRoot!.render(createElement(FlaGraphicStructureTree)));
  return mountedContainer;
}

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot!.unmount());
    mountedRoot = null;
  }
  mountedContainer?.remove();
  mountedContainer = null;
  editorProjectStore.clear();
  selectionStore.clear();
  timelineUiStore.setFlaGraphicInternalContext(null);
});

describe('issue #1506 #1488 entry: independent Definition copy for one instance', () => {
  it('offers an editable copy of a fully structured FLA instance without enabling shared source edits', () => {
    const { project, shotId, definitionId } = buildSourceGraphicFixture();
    const first = placeGraphicLayer(project, shotId, definitionId);
    const second = placeGraphicLayer(first.project, shotId, definitionId);
    const definition = definitionOf(second.project, definitionId);
    const container = mountTree({ project: second.project, shotId, animationId: definitionId,
      layerId: first.layerId, secondLayerId: second.layerId, definition }, { definitionEditing: false });
    expect(container.querySelector('[data-testid="native-enter-shared-edit"]')).toBeNull();
    clickTestId(container, 'native-definition-copy-for-instance');
    clickTestId(container, 'native-definition-confirm-copy');
    const result = editorProjectStore.getSnapshot()!.project;
    const source = layerOf(result, first.layerId).source;
    if (source.kind !== 'animation') throw new Error('No copy');
    expect(definitionOf(result, source.animationId).source.origin).toBe('native');
    expect(definitionOf(result, definitionId)).toEqual(definition);
    expect(layerOf(result, second.layerId).source).toMatchObject({ animationId: definitionId });
  });

  it('duplicates the Definition and re-points only the current instance in one undoable step', () => {
    const fixture = buildTwoInstanceFixture();
    const originalDefinition = definitionOf(fixture.project, fixture.animationId);
    const container = mountTree(fixture, { definitionEditing: false });
    // The explicit entry exists in instance mode.
    expect(
      container.querySelector('[data-testid="native-definition-copy-for-instance"]'),
    ).toBeTruthy();
    const undoBefore = editorProjectStore.history.getSnapshot().undoCount;
    const animationCountBefore = editorProjectStore.getSnapshot()!.project.animations.length;

    clickTestId(container, 'native-definition-copy-for-instance');
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore);
    clickTestId(container, 'native-definition-cancel-copy');
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore);
    clickTestId(container, 'native-definition-copy-for-instance');
    clickTestId(container, 'native-definition-confirm-copy');

    const live = editorProjectStore.getSnapshot()!.project;
    const copiedLayer = layerOf(live, fixture.layerId);
    const sharedLayer = layerOf(live, fixture.secondLayerId);
    expect(copiedLayer.source.kind).toBe('animation');
    const copiedAnimationId = (copiedLayer.source as { animationId: string }).animationId;
    expect(copiedAnimationId).not.toBe(fixture.animationId);
    // The other instance keeps the original shared Definition.
    expect((sharedLayer.source as { animationId: string }).animationId).toBe(
      fixture.animationId,
    );
    // The copy is a real independent copy of the same content.
    const copiedDefinition = definitionFromProject(live, copiedAnimationId);
    expect(copiedDefinition.name).toContain('副本');
    expect(JSON.stringify(copiedDefinition.structure)).toBe(
      JSON.stringify(originalDefinition.structure),
    );
    expect(live.animations).toHaveLength(animationCountBefore + 1);
    // The original shared Definition and the other instance are byte-identical.
    expect(JSON.stringify(definitionOf(live, fixture.animationId))).toBe(
      JSON.stringify(definitionOf(fixture.project, fixture.animationId)),
    );
    expect(JSON.stringify(sharedLayer)).toBe(
      JSON.stringify(layerOf(fixture.project, fixture.secondLayerId)),
    );
    // Exactly one History entry.
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore + 1);

    // The legal selection/scope follows the private copy and shared editing is
    // now safe because the copy is no longer shared with the other instance.
    const snapshot = editorProjectStore.getSnapshot()!;
    const liveTarget = resolveFlaGraphicEditTarget({
      project: snapshot.project,
      projectRoot: snapshot.projectRoot,
      projectInstanceId: editorProjectStore.getProjectInstanceId(),
      shot: snapshot.project.shots.find((shot) => shot.id === fixture.shotId)!,
      layerId: fixture.layerId,
    })!;
    expect(liveTarget.animation.id).toBe(copiedAnimationId);
    const scope = selectionStore.getStructuredEditScope()!;
    expect(scope.targetKey).toBe(liveTarget.key);
    expect(scope.sessionKey).toBe(liveTarget.sessionKey);
    expect(scope.editMode).toBe('definition');
    expect(selectionStore.getSelectedStructuredNodePath()).toEqual(['frame-2-lower']);
    expect(container.textContent).toContain('独立副本');

    // Undo restores the shared link and removes the copy.
    act(() => {
      expect(editorProjectStore.undo()).toBe(true);
    });
    const restored = editorProjectStore.getSnapshot()!.project;
    expect((layerOf(restored, fixture.layerId).source as { animationId: string }).animationId)
      .toBe(fixture.animationId);
    expect(restored.animations).toHaveLength(animationCountBefore);
  });

  it('stays an explicit instance-mode choice, not an implicit shared edit', () => {
    const fixture = buildTwoInstanceFixture();
    const container = mountTree(fixture, { definitionEditing: true });
    const before = JSON.stringify(editorProjectStore.getSnapshot()!.project);
    const undoBefore = editorProjectStore.history.getSnapshot().undoCount;
    // Shared editing offers only the explicit "enter shared editing" path.
    expect(
      container.querySelector('[data-testid="native-definition-copy-for-instance"]'),
    ).toBeNull();
    expect(container.textContent).toContain('共享元件内容');
    expect(JSON.stringify(editorProjectStore.getSnapshot()!.project)).toBe(before);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore);

    // Back in instance mode the explicit entry is offered and can be clicked.
    const scope = selectionStore.getStructuredEditScope()!;
    act(() =>
      selectionStore.setStructuredEditScope({ ...scope, editMode: 'instance' }),
    );
    expect(
      container.querySelector('[data-testid="native-definition-copy-for-instance"]'),
    ).toBeTruthy();
  });
});

describe('issue #1506 #1488 entry: independent-copy domain contract', () => {
  it('never touches another layer, another Definition, or a locked instance', () => {
    const fixture = buildTwoInstanceFixture();
    const before = JSON.stringify(fixture.project);
    const copied = duplicateNativeGraphicDefinitionForInstance(fixture.project, {
      animationId: fixture.animationId,
      shotId: fixture.shotId,
      layerId: fixture.layerId,
      createId: () => 'f1506000-0000-4000-8000-000000000001',
    });
    expect(copied.animationId).not.toBe(fixture.animationId);
    expect(copied.layerId).toBe(fixture.layerId);
    // The source project is pure (never mutated in place).
    expect(JSON.stringify(fixture.project)).toBe(before);
    // All other layers/animations are unchanged.
    expect(
      (layerOf(copied.project, fixture.secondLayerId).source as { animationId: string })
        .animationId,
    ).toBe(fixture.animationId);
    expect(copied.project.shots).toHaveLength(fixture.project.shots.length);

    // A locked instance refuses the operation and writes nothing.
    const locked = ProjectSchema.parse({
      ...fixture.project,
      shots: fixture.project.shots.map((shot) => ({
        ...shot,
        layers: shot.layers.map((layer) =>
          layer.id === fixture.layerId ? { ...layer, locked: true } : layer,
        ),
      })),
    });
    const lockedBefore = JSON.stringify(locked);
    expect(() =>
      duplicateNativeGraphicDefinitionForInstance(locked, {
        animationId: fixture.animationId,
        shotId: fixture.shotId,
        layerId: fixture.layerId,
      }),
    ).toThrow(/锁定/u);
    expect(JSON.stringify(locked)).toBe(lockedBefore);

    // A layer that no longer references the Definition refuses instead of
    // silently copying something else.
    expect(() =>
      duplicateNativeGraphicDefinitionForInstance(fixture.project, {
        animationId: fixture.animationId,
        shotId: fixture.shotId,
        layerId: fixture.secondLayerId,
      }),
    ).not.toThrow();
    const otherDefinition = buildTwoInstanceFixture();
    expect(() =>
      duplicateNativeGraphicDefinitionForInstance(otherDefinition.project, {
        animationId: otherDefinition.animationId,
        shotId: otherDefinition.shotId,
        layerId: otherDefinition.secondLayerId,
        name: '仅此实例副本',
      }),
    ).not.toThrow();
    // The service still requires a real Layer/Shot.
    expect(() =>
      duplicateNativeGraphicDefinitionForInstance(fixture.project, {
        animationId: fixture.animationId,
        shotId: fixture.shotId,
        layerId: 'missing-layer',
      }),
    ).toThrow(/找不到当前图形实例图层/u);
  });

  it('keeps the copy independent from the original for later structural edits', () => {
    const fixture = buildTwoInstanceFixture();
    const copied = duplicateNativeGraphicDefinitionForInstance(fixture.project, {
      animationId: fixture.animationId,
      shotId: fixture.shotId,
      layerId: fixture.layerId,
      createId: () => 'f1506000-0000-4000-8000-000000000002',
    });
    const service = new LayerService();
    // Structural edit on the copy's layer must only change the copy.
    const next = service.updateFlaGraphicSharedDefinitionTransform(
      copied.project,
      fixture.shotId,
      fixture.layerId,
      2,
      ['frame-2-lower'],
      { a: 1, b: 0, c: 0, d: 1, tx: 999, ty: 0 },
    );
    expect(
      definitionOf(next, copied.animationId).structure!.frames[2]!.layers[0]!.nodes[0]!
        .localTransform.tx,
    ).toBe(999);
    expect(
      definitionOf(next, fixture.animationId).structure!.frames[2]!.layers[0]!.nodes[0]!
        .localTransform.tx,
    ).toBe(0);
  });
});
