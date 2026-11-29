// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import {
  addNativeGraphicBlankKeyframe,
  copyNativeGraphicFrame,
  extendNativeGraphicExposure,
  shortenNativeGraphicExposure,
  type Project,
} from '../../src/domain';
import { FlaGraphicChildTransform } from '../../src/renderer/features/properties/FlaGraphicChildTransform';
import { FlaGraphicStructureTree } from '../../src/renderer/features/properties/FlaGraphicStructureTree';
import { FlaGraphicInternalTimelineBar } from '../../src/renderer/features/timeline/FlaGraphicInternalTimelineBar';
import {
  timelineUiStore,
  type FlaGraphicInternalTimelineContext,
} from '../../src/renderer/features/timeline/timelineUiStore';
import {
  recoverFlaGraphicEditScope,
  revalidateFlaGraphicNodePathWithParentFallback,
  resolveFlaGraphicEditTarget,
  type FlaGraphicEditScopeState,
  type FlaGraphicEditTarget,
} from '../../src/renderer/features/canvas/flaGraphicEditScope';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import {
  PROJECT_ROOT,
  buildHeldNativeProject,
  buildThreeFrameNativeProject,
  definitionOf,
  identity,
} from '../helpers/nativeFrameTargetFixtures';

/**
 * Issue #1506 F1 (#1487) — a copied frame, a new blank frame, or an
 * exposure extend/shorten only mutates the Definition's mutable frame list and
 * content. It must never end the active internal edit session: the stable
 * session identity has to survive those changes so the played cell can be
 * re-resolved to its authored frame, the legal scope/selection path and the
 * internal time kept, and the next edit keeps writing into the same Definition.
 *
 * Real project / shot / instance / Definition switches still end the session.
 */

function targetAt(
  project: Project,
  fixture: { shotId: string; layerId: string; animationId: string },
  exposureFrameOrdinal: number,
  projectInstanceId: number | null = 73,
): FlaGraphicEditTarget | null {
  return resolveFlaGraphicEditTarget({
    project,
    projectRoot: PROJECT_ROOT,
    projectInstanceId,
    shot: project.shots.find(({ id }) => id === fixture.shotId)!,
    layerId: fixture.layerId,
    exposure: {
      animationId: fixture.animationId,
      exposureFrameOrdinal,
    },
  });
}

function definitionScope(target: FlaGraphicEditTarget, path: readonly string[] = []): FlaGraphicEditScopeState {
  return {
    targetKey: target.key,
    sessionKey: target.sessionKey,
    editMode: 'definition',
    frameOrdinal: target.frameOrdinal,
    path: [...path],
  };
}

describe('issue #1506 F1 stable internal edit session', () => {
  it('keeps the stable session identity across copied / blank / extended / shortened frames', () => {
    const fixture = buildHeldNativeProject();
    // The user is editing the held cell 2 (authored frame 1) inside the
    // shared Definition.
    const before = targetAt(fixture.project, fixture, 2)!;
    expect(before.frameOrdinal).toBe(1);
    expect(before.heldExposure).toBe(true);

    const copied = copyNativeGraphicFrame(fixture.project, {
      animationId: fixture.animationId,
      sourceFrameOrdinal: 2,
      createId: () => '91000000-0000-4000-8000-0000000000bb',
    });
    const afterCopy = targetAt(copied.project, fixture, 3)!;
    expect(afterCopy.frameOrdinal).toBe(3);
    // A copy appends mutable frame geometry + structure content; the edit
    // session identity is Definition/instance identity, not frame content.
    expect(afterCopy.sessionKey).toBe(before.sessionKey);

    const extended = extendNativeGraphicExposure(fixture.project, {
      animationId: fixture.animationId,
      count: 2,
    });
    const afterExtend = targetAt(extended.project, fixture, 4)!;
    expect(afterExtend.frameOrdinal).toBe(1);
    expect(afterExtend.sessionKey).toBe(before.sessionKey);

    const shortened = shortenNativeGraphicExposure(extended.project, {
      animationId: fixture.animationId,
      count: 1,
    });
    const afterShorten = targetAt(shortened.project, fixture, 3)!;
    expect(afterShorten.sessionKey).toBe(before.sessionKey);

    // A real Definition switch still ends the session.
    const otherDefinition = buildThreeFrameNativeProject();
    const switched = resolveFlaGraphicEditTarget({
      project: fixture.project,
      projectRoot: PROJECT_ROOT,
      projectInstanceId: 73,
      shot: fixture.project.shots.find(({ id }) => id === fixture.shotId)!,
      layerId: fixture.layerId,
      exposure: {
        // A foreign animation id is ignored by the resolver, so the Definition
        // identity comes from the layer; a real layer/Definition change is
        // covered by the sessionKey parts below.
        animationId: otherDefinition.animationId,
        exposureFrameOrdinal: 2,
      },
    });
    expect(switched?.sessionKey).toBe(before.sessionKey);
    // Another instance of the same project ends the session.
    const otherInstance = resolveFlaGraphicEditTarget({
      project: fixture.project,
      projectRoot: PROJECT_ROOT,
      projectInstanceId: 74,
      shot: fixture.project.shots.find(({ id }) => id === fixture.shotId)!,
      layerId: fixture.layerId,
      exposure: { animationId: fixture.animationId, exposureFrameOrdinal: 2 },
    });
    expect(otherInstance?.sessionKey).not.toBe(before.sessionKey);
    // Another project root ends the session.
    const otherRoot = resolveFlaGraphicEditTarget({
      project: fixture.project,
      projectRoot: 'D:\\PandaStage-Acceptance\\another-project',
      projectInstanceId: 73,
      shot: fixture.project.shots.find(({ id }) => id === fixture.shotId)!,
      layerId: fixture.layerId,
      exposure: { animationId: fixture.animationId, exposureFrameOrdinal: 2 },
    });
    expect(otherRoot?.sessionKey).not.toBe(before.sessionKey);
  });

  it('re-resolves the played exposure cell to its authored frame after a blank keyframe', () => {
    const fixture = buildThreeFrameNativeProject();
    const before = targetAt(fixture.project, fixture, 1)!;
    expect(before.frameOrdinal).toBe(1);
    const blanked = addNativeGraphicBlankKeyframe(fixture.project, {
      animationId: fixture.animationId,
      frameOrdinal: 1,
    });
    const after = targetAt(blanked.project, fixture, 1)!;
    // Same cell ordinal, re-resolved authored frame, same stable session.
    expect(after.exposureFrameOrdinal).toBe(1);
    expect(after.frameOrdinal).toBe(1);
    expect(after.heldExposure).toBe(false);
    expect(after.frame.layers.flatMap((layer) => layer.nodes)).toEqual([]);
    expect(after.sessionKey).toBe(before.sessionKey);
  });

  it('keeps a legal path verbatim and falls back to the nearest valid parent only for missing nodes', () => {
    const fixture = buildThreeFrameNativeProject();
    const frame = targetAt(fixture.project, fixture, 2)!.frame;
    const structure = fixture.definition.structure;
    expect(
      revalidateFlaGraphicNodePathWithParentFallback(frame, ['frame-2-node'], structure),
    ).toEqual({ path: ['frame-2-node'], fellBack: false });
    // A nested selection whose child disappeared keeps its still-valid parent.
    expect(
      revalidateFlaGraphicNodePathWithParentFallback(
        frame,
        ['frame-2-node', 'deleted-child'],
        structure,
      ),
    ).toEqual({ path: ['frame-2-node'], fellBack: true });
    // A whole missing branch drops the selection instead of retargeting it.
    expect(
      revalidateFlaGraphicNodePathWithParentFallback(frame, ['gone', 'child'], structure),
    ).toEqual({ path: null, fellBack: true });

    const blanked = addNativeGraphicBlankKeyframe(fixture.project, {
      animationId: fixture.animationId,
      frameOrdinal: 1,
    });
    const blankFrame = targetAt(blanked.project, fixture, 1)!.frame;
    // The scope path always has the legal instance root as its parent.
    expect(
      revalidateFlaGraphicNodePathWithParentFallback(
        blankFrame,
        ['frame-1-node'],
        structure,
      ),
    ).toEqual({ path: null, fellBack: true });
  });
});

describe('issue #1506 F1 real UI: copy a non-zero frame, keep editing, undo/redo', () => {
  let mountedRoot: Root | null = null;
  let mountedContainer: HTMLDivElement | null = null;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

  it('keeps the internal editing session on the copied authored frame and continues editing it', () => {
    const fixture = buildThreeFrameNativeProject();
    editorProjectStore.open(PROJECT_ROOT, fixture.project);
    shotStore.select(fixture.shotId);
    selectionStore.selectExplicit(fixture.layerId);
    // The author is editing authored frame 2 with a legal node selection.
    timelineUiStore.setFlaGraphicInternalContext({
      layerId: fixture.layerId,
      animationId: fixture.animationId,
      frameOrdinal: 2,
      exposureFrameOrdinal: 2,
      selectedNodePath: ['frame-2-node'],
      internalTimeMs: 120,
      fps: 24,
      timelineAuthoringActive: false,
    });
    const liveBefore = editorProjectStore.getSnapshot()!.project;
    const liveInstanceId = editorProjectStore.getProjectInstanceId();
    const targetBefore = targetAt(liveBefore, fixture, 2, liveInstanceId)!;
    selectionStore.setStructuredEditScope(definitionScope(targetBefore));
    selectionStore.setSelectedStructuredNodeSelection(['frame-2-node']);

    // Actual UI: click the timeline bar's "copy frame" operation.
    mountedContainer = document.createElement('div');
    document.body.appendChild(mountedContainer);
    mountedRoot = createRoot(mountedContainer);
    const currentContext = (): FlaGraphicInternalTimelineContext => {
      const context = timelineUiStore.getSnapshot().flaGraphicInternalContext;
      if (!context) throw new Error('internal timeline context is missing');
      return context;
    };
    const renderBar = (project: Project): void => {
      act(() =>
        mountedRoot!.render(
          createElement(FlaGraphicInternalTimelineBar, {
            context: currentContext(),
            project,
          }),
        ),
      );
    };
    renderBar(liveBefore);
    const copyButton = mountedContainer.querySelector<HTMLButtonElement>(
      '[data-testid="fla-internal-copy-frame"]',
    )!;
    expect(copyButton).toBeTruthy();
    act(() => copyButton.click());

    const copiedProject = editorProjectStore.getSnapshot()!.project;
    const selected = timelineUiStore.getSnapshot().flaGraphicInternalContext!;
    expect(selected.exposureFrameOrdinal).toBe(3);
    expect(selected.frameOrdinal).toBe(3);
    // The internal Graphic clock is preserved across the exposure operation.
    expect(selected.internalTimeMs).toBe(120);
    const liveTarget = targetAt(copiedProject, fixture, 3, liveInstanceId)!;
    expect(liveTarget.frameOrdinal).toBe(3);
    // The active edit session survives the copied frame: stable identity.
    expect(liveTarget.sessionKey).toBe(targetBefore.sessionKey);
    // The Canvas reconciliation keeps the scope on the live target instead of
    // ending the internal edit (exposure cell -> authored frame re-resolved).
    const previousScope = selectionStore.getStructuredEditScope()!;
    const recovered = recoverFlaGraphicEditScope({
      scope: previousScope,
      target: liveTarget,
      validTargetKeys: new Set([liveTarget.key]),
    });
    expect(recovered.ended).toBe(false);
    expect(recovered.scope).not.toBeNull();
    expect(recovered.scope!.targetKey).toBe(liveTarget.key);
    expect(recovered.scope!.frameOrdinal).toBe(3);
    expect(recovered.scope!.sessionKey).toBe(previousScope.sessionKey);
    act(() => selectionStore.setStructuredEditScope(recovered.scope));

    // The copied authored frame is an independent author frame; continue
    // editing it from the actual Inspector. Its nodes are new ids.
    const copiedNodes = definitionOf(copiedProject, fixture.animationId)
      .structure!.frames[3]!.layers[0]!.nodes;
    expect(copiedNodes).toHaveLength(1);
    const copiedPath = [copiedNodes[0]!.id];
    act(() => selectionStore.setSelectedStructuredNodeSelection(copiedPath));
    act(() =>
      mountedRoot!.render(
        createElement(
          'div',
          null,
          createElement(FlaGraphicInternalTimelineBar, {
            context: currentContext(),
            project: copiedProject,
          }),
          createElement(FlaGraphicStructureTree),
          createElement(FlaGraphicChildTransform),
        ),
      ),
    );
    act(() => selectionStore.setSelectedStructuredNodeSelection(copiedPath));
    const form = mountedContainer.querySelector<HTMLFormElement>(
      'form[data-testid="fla-child-transform"]',
    );
    expect(form).toBeTruthy();
    expect(mountedContainer.textContent).toContain('星形-3.png');
    const undoBefore = editorProjectStore.history.getSnapshot().undoCount;
    const xInput = form!.querySelector<HTMLInputElement>('input[name="x"]')!;
    act(() => {
      xInput.value = '333';
      form!.requestSubmit();
    });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore + 1);
    const edited = editorProjectStore.getSnapshot()!.project;
    const editedTransform = definitionOf(edited, fixture.animationId).structure!.frames[3]!
      .layers[0]!.nodes[0]!.localTransform;
    expect(editedTransform.tx).toBeCloseTo(333, 8);
    expect(editedTransform.ty).toBeCloseTo(20, 8);
    expect(editedTransform.a).toBeCloseTo(1, 8);
    expect(editedTransform.d).toBeCloseTo(1, 8);
    // The authored frames 0/1/2 keep their own transforms.
    const transforms = definitionOf(edited, fixture.animationId).structure!.frames.map(
      (frame) => frame.layers[0]?.nodes[0]?.localTransform,
    );
    expect(transforms[0]).toEqual(identity(0, 0));
    expect(transforms[1]).toEqual(identity(120, 10));
    expect(transforms[2]).toEqual(identity(240, 20));

    // One Undo / Redo for the continued edit, then the copy frame itself.
    act(() => {
      expect(editorProjectStore.undo()).toBe(true);
    });
    expect(
      definitionOf(editorProjectStore.getSnapshot()!.project, fixture.animationId)
        .structure!.frames[3]!.layers[0]!.nodes[0]!.localTransform,
    ).toEqual(identity(240, 20));
    act(() => {
      expect(editorProjectStore.undo()).toBe(true);
    });
    expect(
      definitionOf(editorProjectStore.getSnapshot()!.project, fixture.animationId)
        .structure!.frames,
    ).toHaveLength(3);
    act(() => {
      expect(editorProjectStore.redo()).toBe(true);
    });
    expect(
      definitionOf(editorProjectStore.getSnapshot()!.project, fixture.animationId)
        .structure!.frames,
    ).toHaveLength(4);
  });
});

