// @vitest-environment happy-dom
import { act, createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CharacterBoneService,
  PROJECT_HEIGHT,
  PROJECT_WIDTH,
  evaluateCharacterBonePose,
  evaluateShotAtTime,
  type AdaptivePartsCharacter,
  type CharacterBone,
  type EvaluatedCharacterBonePose,
  type EvaluatedLayer,
  type Project,
} from '../../src/domain';
import {
  characterBoneAngleDeltaDeg,
  characterBoneOffsetDelta,
  characterBonePointerAngleDeg,
  resolveCharacterBoneCanvasJoints,
  resolveCharacterBoneCanvasProjection,
  resolveCharacterBoneParentSpace,
} from '../../src/renderer/features/canvas/characterBoneCanvasOverlay';
import { CharacterBonePoseOverlay } from '../../src/renderer/features/canvas/CharacterBonePoseOverlay';
import { buildEditorTemporalCanvasModel } from '../../src/renderer/features/canvas/editorTemporalCanvasModel';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { buildBoneFixture, withBones, withClip } from '../helpers/boneTreeFixtures';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

const BONE_ROOT = '00000000-0000-4000-8000-000000000301';
const BONE_CHILD = '00000000-0000-4000-8000-000000000302';
const BONE_LEAF = '00000000-0000-4000-8000-000000000303';

function rootBone(): CharacterBone {
  return {
    id: BONE_ROOT,
    name: '躯干',
    parentBoneId: null,
    restLocal: { x: 100, y: 100, rotationDeg: 0 },
    length: 80,
  };
}

function childBone(): CharacterBone {
  return {
    id: BONE_CHILD,
    name: '上臂',
    parentBoneId: BONE_ROOT,
    restLocal: { x: 80, y: 0, rotationDeg: 0 },
  };
}

function leafBone(): CharacterBone {
  return {
    id: BONE_LEAF,
    name: '前臂',
    parentBoneId: BONE_CHILD,
    restLocal: { x: 40, y: 0, rotationDeg: 0 },
  };
}

const minimalCharacter = {
  mode: 'adaptive-parts' as const,
  bones: [
    rootBone(),
    childBone(),
    leafBone(),
  ],
};

function posesOf(character: typeof minimalCharacter): EvaluatedCharacterBonePose[] {
  return [...evaluateCharacterBonePose({ character, values: [] }).values()];
}

function layerSpace(overrides: Partial<Parameters<typeof resolveCharacterBoneCanvasProjection>[0]['evaluated']> = {}) {
  return {
    x: 0,
    y: 0,
    scaleX: 1,
    scaleY: 1,
    rotationDeg: 0,
    flipX: false,
    ...overrides,
  };
}

function projectionOf(
  evaluated: ReturnType<typeof layerSpace>,
  clip?: { fixedCharacterCenter: { x: number; y: number } },
  camera?: Parameters<typeof resolveCharacterBoneCanvasProjection>[0]['camera'],
) {
  return resolveCharacterBoneCanvasProjection({
    evaluated: evaluated as never,
    clip,
    ...(camera ? { camera } : {}),
    projectWidth: PROJECT_WIDTH,
    projectHeight: PROJECT_HEIGHT,
  })!;
}

describe('character bone Canvas projection', () => {
  it('projects Character space through fixed center and the Layer root transform', () => {
    const projection = projectionOf(layerSpace({ x: 100, y: 200 }), {
      fixedCharacterCenter: { x: 10, y: 20 },
    });
    expect(projection.apply({ x: 10, y: 20 })).toEqual({ x: 100, y: 200 });
    expect(projection.apply({ x: 30, y: 50 })).toEqual({ x: 120, y: 230 });
  });

  it('projects mirror, rotation and non-uniform scale in the documented order', () => {
    const evaluated = layerSpace({
      x: 500,
      y: 400,
      scaleX: 2,
      scaleY: 0.5,
      rotationDeg: 30,
      flipX: true,
    });
    const projection = projectionOf(evaluated, undefined);
    const p = { x: 10, y: 20 };
    const radians = (30 * Math.PI) / 180;
    const cos = Math.cos(radians);
    const sin = Math.sin(radians);
    // signedScaleX = -2, scaleY = 0.5.
    const localX = -2 * p.x;
    const localY = 0.5 * p.y;
    expect(projection.apply(p).x).toBeCloseTo(500 + localX * cos - localY * sin, 6);
    expect(projection.apply(p).y).toBeCloseTo(400 + localX * sin + localY * cos, 6);
  });

  it('composes parent space and the Camera projection on top of the Layer', () => {
    const evaluated = layerSpace({
      x: 0,
      y: 0,
      parentSpace: { a: 1, b: 0, c: 0, d: 1, tx: 50, ty: 60 },
    });
    const withParent = projectionOf(evaluated, undefined);
    expect(withParent.apply({ x: 0, y: 0 })).toEqual({ x: 50, y: 60 });
    const withCamera = projectionOf(evaluated, undefined, {
      centerX: PROJECT_WIDTH / 2,
      centerY: PROJECT_HEIGHT / 2,
      zoom: 2,
    });
    // The Camera zooms around the stage center, so a world point at (50,60)
    // projects to center + 2 * (world - center).
    expect(withCamera.apply({ x: 0, y: 0 })).toEqual({
      x: PROJECT_WIDTH / 2 + 2 * (50 - PROJECT_WIDTH / 2),
      y: PROJECT_HEIGHT / 2 + 2 * (60 - PROJECT_HEIGHT / 2),
    });
  });

  it('draws length Bones with a real line, length-less Bones through child joints, and bare leaves as joints only', () => {
    const projection = projectionOf(
      layerSpace({ x: 0, y: 0 }),
      { fixedCharacterCenter: { x: 0, y: 0 } },
    );
    const poses = posesOf(minimalCharacter);
    const joints = resolveCharacterBoneCanvasJoints({
      character: minimalCharacter,
      poses,
      projection,
    });
    expect(joints.map(({ boneId }) => boneId)).toEqual([BONE_ROOT, BONE_CHILD, BONE_LEAF]);
    const root = joints.find(({ boneId }) => boneId === BONE_ROOT)!;
    expect(root.head).toEqual({ x: 100, y: 100 });
    expect(root.tail).toEqual({ x: 180, y: 100 });
    const child = joints.find(({ boneId }) => boneId === BONE_CHILD)!;
    expect(child.tail).toBeNull();
    expect(child.childHeads).toEqual([{ x: 220, y: 100 }]);
    const leaf = joints.find(({ boneId }) => boneId === BONE_LEAF)!;
    expect(leaf.tail).toBeNull();
    expect(leaf.childHeads).toEqual([]);
    expect(leaf.rotationHandle).not.toEqual(leaf.head);
  });
});

describe('character bone parent-space pointer mapping', () => {
  function spaceFor(overrides: ReturnType<typeof layerSpace>) {
    const projection = projectionOf(overrides, undefined);
    const poses = posesOf(minimalCharacter);
    const space = resolveCharacterBoneParentSpace({
      bone: rootBone(),
      poses,
      projection,
    });
    if (!space) throw new Error('Expected a parent space.');
    return { projection, space };
  }

  it('converts a mirrored pointer drag back into the parent space rotation', () => {
    const { projection, space } = spaceFor(layerSpace({ x: 0, y: 0, flipX: true }));
    const head = projection.apply({
      x: rootBone().restLocal.x,
      y: rootBone().restLocal.y,
    });
    const start = { x: head.x + 10, y: head.y };
    const current = { x: head.x, y: head.y + 10 };
    const startAngle = characterBonePointerAngleDeg(space, start)!;
    const currentAngle = characterBonePointerAngleDeg(space, current)!;
    expect(startAngle).toBeCloseTo(180, 6);
    expect(currentAngle).toBeCloseTo(90, 6);
    expect(characterBoneAngleDeltaDeg(startAngle, currentAngle)).toBeCloseTo(-90, 6);
  });

  it('maps a non-uniform Layer translation pointer delta back into parent offsets', () => {
    const { space } = spaceFor(layerSpace({ x: 0, y: 0, scaleX: 2, scaleY: 0.5 }));
    const head = { x: rootBone().restLocal.x, y: rootBone().restLocal.y };
    const delta = characterBoneOffsetDelta(
      space,
      head,
      { x: head.x + 20, y: head.y + 10 },
    )!;
    expect(delta.x).toBeCloseTo(10, 6);
    expect(delta.y).toBeCloseTo(20, 6);
  });

  it('measures a parent-space gesture through the Layer parent space', () => {
    const projection = projectionOf(layerSpace({
      x: 0,
      y: 0,
      parentSpace: {
        a: 0,
        b: 1,
        c: -1,
        d: 0,
        tx: 0,
        ty: 0,
      },
    }), undefined);
    const poses = posesOf(minimalCharacter);
    const space = resolveCharacterBoneParentSpace({
      bone: rootBone(),
      poses,
      projection,
    })!;
    // Parent space is rotated 90°, so stage +x is parent-space +y.
    const head = projection.apply({
      x: rootBone().restLocal.x,
      y: rootBone().restLocal.y,
    });
    const startAngle = characterBonePointerAngleDeg(space, { x: head.x + 10, y: head.y })!;
    expect(startAngle).toBeCloseTo(-90, 6);
    const delta = characterBoneOffsetDelta(space, head, { x: head.x + 10, y: head.y })!;
    expect(delta.x).toBeCloseTo(0, 6);
    expect(delta.y).toBeCloseTo(-10, 6);
  });
});

const ROOT_BONE_ID = BONE_ROOT;
const CHILD_BONE_ID = BONE_CHILD;
const LEAF_BONE_ID = BONE_LEAF;

interface OverlayFixture {
  project: Project;
  layerId: string;
  character: AdaptivePartsCharacter;
  evaluated: EvaluatedLayer;
  snapshot: ReturnType<typeof editorProjectStore.getSnapshot> & object;
}

function overlayFixture(options: { withClip?: boolean } = {}): OverlayFixture {
  const base = buildBoneFixture(3);
  const withTree = withBones(base.project, base.characterId, [
    { ...rootBone(), length: 80 },
    childBone(),
    leafBone(),
  ]);
  const project = options.withClip === false
    ? withTree
    : withClip(withTree, base.shotId, base.layerId);
  const shot = project.shots.find(({ id }) => id === base.shotId)!;
  const evaluated = evaluateShotAtTime(shot, 0, project)
    .layers.find(({ id }) => id === base.layerId)!;
  editorProjectStore.open('D:/test-bone-overlay', project);
  shotStore.select(base.shotId);
  selectionStore.select(base.layerId);
  timelineUiStore.seek(0, shot.durationMs);
  const character = project.characters.find(
    ({ id }) => id === base.characterId,
  ) as AdaptivePartsCharacter;
  return {
    project,
    layerId: base.layerId,
    character,
    evaluated,
    snapshot: editorProjectStore.getSnapshot()!,
  };
}

function stageRect(): DOMRect {
  return {
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    right: PROJECT_WIDTH,
    bottom: PROJECT_HEIGHT,
    width: PROJECT_WIDTH,
    height: PROJECT_HEIGHT,
    toJSON: () => ({}),
  } as DOMRect;
}

function pointerEvent(
  type: string,
  point: { x: number; y: number },
  pointerId = 7,
): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperties(event, {
    pointerType: { configurable: true, value: 'mouse' },
    pointerId: { configurable: true, value: pointerId },
    isPrimary: { configurable: true, value: true },
    button: { configurable: true, value: 0 },
    clientX: { configurable: true, value: point.x },
    clientY: { configurable: true, value: point.y },
  });
  return event;
}

function overlayElement(
  fixture: OverlayFixture,
  options: {
    selectedBoneId?: string | null;
    disabled?: boolean;
    evaluated?: EvaluatedLayer;
    onPreviewProject?: (project: Project | null) => void;
    onSelectBone?: (boneId: string) => void;
  } = {},
): React.ReactElement {
  const shot = fixture.project.shots[0]!;
  const layer = fixture.project.shots[0]!.layers.find(
    ({ id }) => id === fixture.layerId,
  )!;
  return createElement(
    'div',
    { 'data-testid': 'project-canvas-stage' },
    createElement(CharacterBonePoseOverlay, {
      snapshot: fixture.snapshot,
      shot,
      layer,
      character: fixture.character,
      evaluated: options.evaluated ?? fixture.evaluated,
      scale: 1,
      selectedBoneId: options.selectedBoneId === undefined ? ROOT_BONE_ID : options.selectedBoneId,
      timeMs: 0,
      disabled: options.disabled ?? false,
      onSelectBone: options.onSelectBone ?? (() => undefined),
      onPreviewProject: options.onPreviewProject ?? (() => undefined),
      onStatus: () => undefined,
      onError: () => undefined,
    }),
  );
}

describe('character bone Canvas overlay', () => {
  afterEach(() => {
    selectionStore.clear();
    editorProjectStore.clear();
    document.body.innerHTML = '';
  });

  it('renders one joint per evaluated Bone with a visible selected state', () => {
    const fixture = overlayFixture();
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);

    return act(async () => root.render(overlayElement(fixture))).then(async () => {
      expect(host.querySelector('[data-testid="character-bone-pose"]')).not.toBeNull();
      expect(host.querySelectorAll('[data-testid^="character-bone-joint-"]')).toHaveLength(3);
      expect(host.querySelector(`[data-testid="character-bone-joint-${ROOT_BONE_ID}"]`)!
        .getAttribute('data-selected')).toBe('true');
      expect(host.querySelectorAll('[data-bone-segment]').length).toBeGreaterThan(0);
      // Only the root Bone exposes a translation handle.
      expect(host.querySelector(`[data-testid="character-bone-translate-${ROOT_BONE_ID}"]`)).not.toBeNull();
      expect(host.querySelector(`[data-testid="character-bone-translate-${CHILD_BONE_ID}"]`)).toBeNull();
      await act(async () => root.unmount());
    });
  });

  it('previews a formal evaluation candidate and commits one Undo on release', async () => {
    const fixture = overlayFixture();
    const previews: (Project | null)[] = [];
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(stageRect());
    const revisionBefore = editorProjectStore.getSnapshot()!.revision;
    try {
      await act(async () => root.render(overlayElement(fixture, {
        onPreviewProject: (project) => previews.push(project),
      })));
      const shot = fixture.project.shots[0]!;
      const layer = shot.layers.find(({ id }) => id === fixture.layerId)!;
      const evaluatedLayer = evaluateShotAtTime(shot, 0, fixture.project)
        .layers.find(({ id }) => id === fixture.layerId)!;
      const canvasProjection = resolveCharacterBoneCanvasProjection({
        evaluated: evaluatedLayer,
        clip: layer.shotMotion?.adaptiveBasis,
        projectWidth: PROJECT_WIDTH,
        projectHeight: PROJECT_HEIGHT,
      })!;
      const poses = evaluatedLayer.characterBonePose!;
      const joints = resolveCharacterBoneCanvasJoints({
        character: fixture.character,
        poses,
        projection: canvasProjection,
      });
      const rootJoint = joints.find(({ boneId }) => boneId === ROOT_BONE_ID)!;
      const jointButton = host.querySelector<HTMLElement>(
        `[data-testid="character-bone-joint-${ROOT_BONE_ID}"]`,
      )!;
      await act(async () => jointButton.dispatchEvent(
        pointerEvent('pointerdown', rootJoint.head),
      ));
      // Rotate 90 degrees: the pointer target is perpendicular to the Bone.
      await act(async () => jointButton.dispatchEvent(
        pointerEvent('pointermove', {
          x: rootJoint.head.x,
          y: rootJoint.head.y + Math.hypot(
            rootJoint.tail!.x - rootJoint.head.x,
            rootJoint.tail!.y - rootJoint.head.y,
          ),
        }),
      ));
      expect(editorProjectStore.getSnapshot()!.revision).toBe(revisionBefore);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
      const candidate = previews.at(-1);
      expect(candidate).not.toBeNull();
      expect(candidate).not.toBe(fixture.project);
      await act(async () => jointButton.dispatchEvent(pointerEvent('pointerup', rootJoint.head)));
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
      expect(editorProjectStore.getSnapshot()!.revision).toBe(revisionBefore + 1);
      const committed = evaluateShotAtTime(
        editorProjectStore.getSnapshot()!.project.shots[0]!,
        0,
        editorProjectStore.getSnapshot()!.project,
      ).layers.find(({ id }) => id === fixture.layerId)!.characterBonePose!;
      const rootPose = committed.find(({ boneId }) => boneId === ROOT_BONE_ID)!;
      expect(rootPose.values.rotationDeg).toBeCloseTo(90, 0);
      // The child joint follows the parent FK rotation around the root origin.
      const childPose = committed.find(({ boneId }) => boneId === CHILD_BONE_ID)!;
      expect(childPose.world.tx).toBeCloseTo(100, 0);
      expect(childPose.world.ty).toBeCloseTo(180, 0);
      await act(async () => root.unmount());
    } finally {
      rect.mockRestore();
    }
  });

  it('commits a root Bone translation once through the translate handle', async () => {
    const fixture = overlayFixture();
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(stageRect());
    try {
      await act(async () => root.render(overlayElement(fixture)));
      const translateHandle = host.querySelector<HTMLElement>(
        `[data-testid="character-bone-translate-${ROOT_BONE_ID}"]`,
      )!;
      const start = {
        x: Number.parseFloat(translateHandle.style.left),
        y: Number.parseFloat(translateHandle.style.top),
      };
      await act(async () => translateHandle.dispatchEvent(
        pointerEvent('pointerdown', start),
      ));
      await act(async () => translateHandle.dispatchEvent(
        pointerEvent('pointermove', { x: start.x + 30, y: start.y + 20 }),
      ));
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
      await act(async () => translateHandle.dispatchEvent(
        pointerEvent('pointerup', { x: start.x + 30, y: start.y + 20 }),
      ));
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
      const committed = evaluateShotAtTime(
        editorProjectStore.getSnapshot()!.project.shots[0]!,
        0,
        editorProjectStore.getSnapshot()!.project,
      ).layers.find(({ id }) => id === fixture.layerId)!.characterBonePose!
        .find(({ boneId }) => boneId === ROOT_BONE_ID)!;
      expect(committed.values.offsetX).toBeCloseTo(30, 0);
      expect(committed.values.offsetY).toBeCloseTo(20, 0);
      await act(async () => root.unmount());
    } finally {
      rect.mockRestore();
    }
  });

  it.each(['Escape', 'blur', 'visibilitychange'])('cancels with %s and rejects late release without writing Project, revision, dirty or History', async (reason) => {
    const fixture = overlayFixture();
    const previews: (Project | null)[] = [];
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(stageRect());
    const revisionBefore = editorProjectStore.getSnapshot()!.revision;
    try {
      await act(async () => root.render(overlayElement(fixture, {
        onPreviewProject: (project) => previews.push(project),
      })));
      const shot = fixture.project.shots[0]!;
      const layer = shot.layers.find(({ id }) => id === fixture.layerId)!;
      const canvasProjection = resolveCharacterBoneCanvasProjection({
        evaluated: fixture.evaluated,
        clip: layer.shotMotion?.adaptiveBasis,
        projectWidth: PROJECT_WIDTH,
        projectHeight: PROJECT_HEIGHT,
      })!;
      const joints = resolveCharacterBoneCanvasJoints({
        character: fixture.character,
        poses: fixture.evaluated.characterBonePose!,
        projection: canvasProjection,
      });
      const rootJoint = joints.find(({ boneId }) => boneId === ROOT_BONE_ID)!;
      const jointButton = host.querySelector<HTMLElement>(
        `[data-testid="character-bone-joint-${ROOT_BONE_ID}"]`,
      )!;
      await act(async () => jointButton.dispatchEvent(
        pointerEvent('pointerdown', rootJoint.head),
      ));
      await act(async () => jointButton.dispatchEvent(
        pointerEvent('pointermove', {
          x: rootJoint.head.x,
          y: rootJoint.head.y + 60,
        }),
      ));
      expect(previews.at(-1)).not.toBeNull();
      await act(async () => {
        if (reason === 'visibilitychange') document.dispatchEvent(new Event(reason));
        else window.dispatchEvent(reason === 'blur'
          ? new Event('blur')
          : new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      await act(async () => jointButton.dispatchEvent(pointerEvent('pointerup', rootJoint.head)));
      expect(editorProjectStore.getSnapshot()!.revision).toBe(revisionBefore);
      expect(editorProjectStore.getSnapshot()!.dirty).toBe(false);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
      expect(previews.at(-1)).toBeNull();
      await act(async () => root.unmount());
    } finally {
      rect.mockRestore();
    }
  });

  it('does not start a gesture when the overlay is disabled (locked Layer)', async () => {
    const fixture = overlayFixture();
    const previews: (Project | null)[] = [];
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(stageRect());
    try {
      await act(async () => root.render(overlayElement(fixture, {
        disabled: true,
        onPreviewProject: (project) => previews.push(project),
      })));
      const jointButton = host.querySelector<HTMLElement>(
        `[data-testid="character-bone-joint-${ROOT_BONE_ID}"]`,
      )!;
      await act(async () => jointButton.dispatchEvent(
        pointerEvent('pointerdown', { x: 500, y: 500 }),
      ));
      await act(async () => jointButton.dispatchEvent(
        pointerEvent('pointermove', { x: 560, y: 500 }),
      ));
      expect(previews).toHaveLength(0);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
      await act(async () => root.unmount());
    } finally {
      rect.mockRestore();
    }
  });

  it('keeps the formal FK pose in the 0:00 Base Edit View Canvas model', () => {
    const base = buildBoneFixture(3);
    const project = withClip(
      withBones(base.project, base.characterId, [rootBone(), childBone()]),
      base.shotId,
      base.layerId,
    );
    const shot = project.shots.find(({ id }) => id === base.shotId)!;
    const posed = new CharacterBoneService().applyBonePose(project, {
      shotId: base.shotId,
      layerId: base.layerId,
      boneId: ROOT_BONE_ID,
      timeMs: 1000,
    }, { 'transform.rotationDeg': 30 });
    const posedShot = posed.shots.find(({ id }) => id === base.shotId)!;
    const model = buildEditorTemporalCanvasModel({
      project: posed,
      shot: posedShot,
      currentTimeMs: 0,
      activeDialogueId: null,
      readyAssetIds: new Set(),
      previousVisuals: new Map(),
    });
    const evaluated = model.evaluatedShot.layers.find(({ id }) => id === base.layerId)!;
    expect(evaluated.characterBonePose).toBeDefined();
    expect(evaluated.characterBonePose!.find(({ boneId }) => boneId === ROOT_BONE_ID)!
      .delta).toEqual({ a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 });
    expect(shot.durationMs).toBeGreaterThan(0);
  });

  it('supports the first direct Bone pose before any Character Clip exists', async () => {
    const fixture = overlayFixture({ withClip: false });
    expect(fixture.evaluated.characterBonePose).toBeUndefined();
    const previews: (Project | null)[] = [];
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(stageRect());
    const revisionBefore = editorProjectStore.getSnapshot()!.revision;
    try {
      await act(async () => root.render(overlayElement(fixture, {
        onPreviewProject: (project) => previews.push(project),
      })));
      // The rest bone tree is visible before the Clip exists.
      expect(host.querySelectorAll('[data-testid^="character-bone-joint-"]')).toHaveLength(3);
      const jointButton = host.querySelector<HTMLElement>(
        `[data-testid="character-bone-joint-${ROOT_BONE_ID}"]`,
      )!;
      const headRect = jointButton.style.left;
      const headTop = jointButton.style.top;
      const head = { x: Number.parseFloat(headRect), y: Number.parseFloat(headTop) };
      await act(async () => jointButton.dispatchEvent(pointerEvent('pointerdown', head)));
      await act(async () => jointButton.dispatchEvent(
        pointerEvent('pointermove', { x: head.x, y: head.y + 80 }),
      ));
      expect(previews.at(-1)).not.toBeNull();
      expect(editorProjectStore.getSnapshot()!.revision).toBe(revisionBefore);
      await act(async () => jointButton.dispatchEvent(pointerEvent('pointerup', head)));
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
      const committed = editorProjectStore.getSnapshot()!.project.shots[0]!.layers
        .find(({ id }) => id === fixture.layerId)!;
      expect(committed.shotMotion?.adaptiveBasis).toBeDefined();
      const pose = evaluateShotAtTime(
        editorProjectStore.getSnapshot()!.project.shots[0]!,
        0,
        editorProjectStore.getSnapshot()!.project,
      ).layers.find(({ id }) => id === fixture.layerId)!.characterBonePose!
        .find(({ boneId }) => boneId === ROOT_BONE_ID)!;
      expect(pose.values.rotationDeg).toBeCloseTo(90, 0);
      await act(async () => root.unmount());
    } finally {
      rect.mockRestore();
    }
  });

  it('cancels a live gesture when the frame changes and never writes a key', async () => {
    const fixture = overlayFixture();
    const previews: (Project | null)[] = [];
    function FrameSwitchHarness(): React.ReactElement {
      const [timeMs, setTimeMs] = useState(0);
      const shot = fixture.project.shots[0]!;
      const layer = shot.layers.find(({ id }) => id === fixture.layerId)!;
      return createElement(
        'div',
        { 'data-testid': 'project-canvas-stage' },
        createElement(CharacterBonePoseOverlay, {
          snapshot: fixture.snapshot,
          shot,
          layer,
          character: fixture.character,
          evaluated: fixture.evaluated,
          scale: 1,
          selectedBoneId: ROOT_BONE_ID,
          timeMs,
          onSelectBone: () => undefined,
          onPreviewProject: (project) => previews.push(project),
          onStatus: () => undefined,
          onError: () => undefined,
        }),
        createElement(
          'button',
          {
            'data-testid': 'switch-frame',
            onClick: () => setTimeMs(1000),
          },
          'switch',
        ),
      );
    }
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(stageRect());
    const revisionBefore = editorProjectStore.getSnapshot()!.revision;
    try {
      await act(async () => root.render(createElement(FrameSwitchHarness)));
      const jointButton = host.querySelector<HTMLElement>(
        `[data-testid="character-bone-joint-${ROOT_BONE_ID}"]`,
      )!;
      const head = {
        x: Number.parseFloat(jointButton.style.left),
        y: Number.parseFloat(jointButton.style.top),
      };
      await act(async () => jointButton.dispatchEvent(pointerEvent('pointerdown', head)));
      await act(async () => jointButton.dispatchEvent(
        pointerEvent('pointermove', { x: head.x, y: head.y + 60 }),
      ));
      expect(previews.at(-1)).not.toBeNull();
      await act(async () => host.querySelector<HTMLButtonElement>(
        '[data-testid="switch-frame"]',
      )!.click());
      expect(previews.at(-1)).toBeNull();
      expect(editorProjectStore.getSnapshot()!.revision).toBe(revisionBefore);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
      await act(async () => root.unmount());
    } finally {
      rect.mockRestore();
    }
  });

  it('renders nothing for an evaluated Layer without a Bone pose', () => {
    const fixture = overlayFixture();
    const withoutPose = { ...fixture.evaluated, characterBonePose: undefined } as EvaluatedLayer;
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    return act(async () => root.render(overlayElement(fixture, {
      evaluated: withoutPose as EvaluatedLayer,
    }))).then(async () => {
      expect(host.querySelector('[data-testid="character-bone-pose"]')).toBeNull();
      await act(async () => root.unmount());
    });
  });

  it('keeps the same Bone tree isolated per Layer instance', () => {
    const fixture = overlayFixture();
    const shot = fixture.project.shots[0]!;
    const layer = shot.layers.find(({ id }) => id === fixture.layerId)!;
    const projection = resolveCharacterBoneCanvasProjection({
      evaluated: fixture.evaluated,
      clip: layer.shotMotion?.adaptiveBasis,
      projectWidth: PROJECT_WIDTH,
      projectHeight: PROJECT_HEIGHT,
    })!;
    const first = resolveCharacterBoneCanvasJoints({
      character: fixture.character,
      poses: fixture.evaluated.characterBonePose!,
      projection,
    });
    const secondPoses = [...evaluateCharacterBonePose({
      character: fixture.character,
      values: [],
      layerId: '20000000-0000-4000-8000-000000000099',
    }).values()];
    const secondJoints = resolveCharacterBoneCanvasJoints({
      character: fixture.character,
      poses: secondPoses,
      projection,
    });
    expect(secondJoints.map(({ head }) => head)).toEqual(first.map(({ head }) => head));
    expect(LEAF_BONE_ID).toBeTruthy();
  });
});
