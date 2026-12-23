// @vitest-environment happy-dom
import { randomUUID } from 'node:crypto';
import { act, createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PROJECT_HEIGHT,
  PROJECT_WIDTH,
  CharacterEndEffectorLockService,
  characterEndEffectorLayerStageMatrix,
  evaluateShotAtTime,
  type AdaptivePartsCharacter,
  type CameraView,
  type EvaluatedLayer,
  type Project,
} from '../../src/domain';
import {
  resolveCharacterBoneCameraDisplayMatrix,
} from '../../src/renderer/features/canvas/characterBoneCanvasOverlay';
import { CharacterBonePoseOverlay } from '../../src/renderer/features/canvas/CharacterBonePoseOverlay';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import {
  LEG_PAIR_BONE_IDS,
  buildLegPairFixture,
  type LegPairFixture,
} from '../helpers/boneTreeFixtures';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

const { pelvis, leftFoot, rightFoot, leftThigh, leftShin } = LEG_PAIR_BONE_IDS;

function lockService(): CharacterEndEffectorLockService {
  let seed = 0;
  return new CharacterEndEffectorLockService({
    createId: () => `90000000-0000-4000-8000-${String(++seed).padStart(12, '0')}`,
  });
}

function applyPoint(
  matrix: { a: number; b: number; c: number; d: number; tx: number; ty: number },
  point: { x: number; y: number },
) {
  return {
    x: matrix.a * point.x + matrix.c * point.y + matrix.tx,
    y: matrix.b * point.x + matrix.d * point.y + matrix.ty,
  };
}

function stagePoint(project: Project, fixture: LegPairFixture, boneId: string) {
  const evaluated = evaluateShotAtTime(
    project.shots.find(({ id }) => id === fixture.shotId)!,
    0,
    project,
  ).layers.find(({ id }) => id === fixture.layerId)!;
  const pose = evaluated.characterBonePose!.find(({ boneId: id }) => id === boneId)!;
  return applyPoint(
    characterEndEffectorLayerStageMatrix(evaluated, fixture.clipCenter),
    { x: pose.world.tx, y: pose.world.ty },
  );
}

interface LockedCanvasFixture extends LegPairFixture {
  readonly character: AdaptivePartsCharacter;
  readonly snapshot: ReturnType<typeof editorProjectStore.getSnapshot> & object;
}

function canvasFixture(options: {
  readonly space?: 'stage' | 'character';
  readonly unreachable?: boolean;
  readonly noLocks?: boolean;
} = {}): LockedCanvasFixture {
  const fixture = buildLegPairFixture();
  const service = lockService();
  let project = fixture.project;
  if (!options.noLocks) {
    for (const boneId of [leftFoot, rightFoot]) {
      const target = options.space === 'character'
        ? (() => {
            const evaluated = evaluateShotAtTime(project.shots[0]!, 0, project)
              .layers.find(({ id }) => id === fixture.layerId)!;
            const pose = evaluated.characterBonePose!.find(({ boneId: id }) => id === boneId)!;
            return { x: pose.world.tx, y: pose.world.ty };
          })()
        : stagePoint(project, fixture, boneId);
      if (options.unreachable) {
        project = service.addLock(project, { shotId: fixture.shotId, layerId: fixture.layerId }, {
          boneId,
          space: 'stage',
          target: { x: target.x + 900, y: target.y },
        });
        continue;
      }
      project = service.pinFromCurrentPose(project, {
        shotId: fixture.shotId,
        layerId: fixture.layerId,
        timeMs: 0,
      }, {
        boneId,
        space: options.space ?? 'stage',
      }).project;
    }
  }
  editorProjectStore.open('D:/test-end-effector-canvas', project);
  shotStore.select(fixture.shotId);
  selectionStore.select(fixture.layerId);
  timelineUiStore.seek(0, 3000);
  const character = project.characters.find(({ id }) => id === fixture.characterId);
  if (character?.mode !== 'adaptive-parts') throw new Error('Expected adaptive-parts Character');
  return {
    ...fixture,
    project,
    character,
    snapshot: editorProjectStore.getSnapshot()!,
  };
}

function evaluatedLayer(project: Project, fixture: LegPairFixture, timeMs = 0): EvaluatedLayer {
  return evaluateShotAtTime(
    project.shots.find(({ id }) => id === fixture.shotId)!,
    timeMs,
    project,
  ).layers.find(({ id }) => id === fixture.layerId)!;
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
  fixture: LockedCanvasFixture,
  options: {
    selectedBoneId?: string;
    camera?: CameraView;
    evaluated?: EvaluatedLayer;
    onPreviewProject?: (project: Project | null) => void;
    onStatus?: (message: string) => void;
    onError?: (message: string) => void;
    timeMs?: number;
  } = {},
): React.ReactElement {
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
      evaluated: options.evaluated ?? evaluatedLayer(fixture.project, fixture),
      camera: options.camera,
      scale: 1,
      selectedBoneId: options.selectedBoneId ?? pelvis,
      timeMs: options.timeMs ?? 0,
      onSelectBone: () => undefined,
      onPreviewProject: options.onPreviewProject ?? (() => undefined),
      onStatus: options.onStatus ?? (() => undefined),
      onError: options.onError ?? (() => undefined),
    }),
  );
}

function markerCircle(host: HTMLElement, testId: string, lockId: string): SVGCircleElement {
  const group = host.querySelector<SVGGElement>(
    `[data-testid="${testId}"][data-lock-id="${lockId}"]`,
  );
  if (!group) throw new Error(`Missing ${testId} for ${lockId}`);
  return group as unknown as SVGCircleElement;
}

function targetGroup(host: HTMLElement, lockId: string): SVGGElement {
  const group = host.querySelector<SVGGElement>(
    `[data-testid="character-end-effector-target"][data-lock-id="${lockId}"]`,
  );
  if (!group) throw new Error(`Missing target marker for ${lockId}`);
  return group;
}

describe('Canvas end-effector feedback under pelvis posing (#1491)', () => {
  afterEach(() => {
    selectionStore.clear();
    editorProjectStore.clear();
    timelineUiStore.seek(0, 3000);
    document.body.innerHTML = '';
  });

  it('renders the Stage target and achieved foot position of every active lock', async () => {
    const fixture = canvasFixture();
    const layer = fixture.project.shots[0]!.layers.find(({ id }) => id === fixture.layerId)!;
    const locks = layer.endEffectorLocks!;
    expect(locks).toHaveLength(2);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(overlayElement(fixture)));
      expect(host.querySelector('[data-testid="character-bone-pose"]')
        ?.getAttribute('data-end-effector-lock-count')).toBe('2');
      for (const lock of locks) {
        const group = targetGroup(host, lock.id);
        expect(group.getAttribute('data-space')).toBe('stage');
        expect(Number(group.getAttribute('data-distance'))).toBeLessThanOrEqual(0.75);
        expect(group.getAttribute('data-reason')).toBeNull();
        const ring = group.querySelector('circle')!;
        expect(Number(ring.getAttribute('cx'))).toBeCloseTo(lock.target.x, 3);
        expect(Number(ring.getAttribute('cy'))).toBeCloseTo(lock.target.y, 3);
        const actual = markerCircle(host, 'character-end-effector-actual', lock.id);
        expect(Number(actual.getAttribute('cx'))).toBeCloseTo(lock.target.x, 1);
        expect(Number(actual.getAttribute('cy'))).toBeCloseTo(lock.target.y, 1);
      }
      // No residual label on a reached lock: success is already visible.
      expect(host.querySelector('[data-testid^="character-end-effector-residual-"]')).toBeNull();
      await act(async () => root.unmount());
    } finally {
      document.body.innerHTML = '';
    }
  });

  it('moves only the displayed marker when the Camera pans/zooms and never rewrites the target', async () => {
    const fixture = canvasFixture();
    const layer = fixture.project.shots[0]!.layers.find(({ id }) => id === fixture.layerId)!;
    const lock = layer.endEffectorLocks![0]!;
    const camera: CameraView = {
      centerX: 300,
      centerY: 200,
      zoom: 2,
      rotationDeg: 15,
    };
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(stageRect());
    try {
      await act(async () => root.render(overlayElement(fixture, { camera })));
      const expected = applyPoint(
        resolveCharacterBoneCameraDisplayMatrix({
          camera,
          projectWidth: PROJECT_WIDTH,
          projectHeight: PROJECT_HEIGHT,
        }),
        lock.target,
      );
      const group = targetGroup(host, lock.id);
      const ring = group.querySelector('circle')!;
      expect(Number(ring.getAttribute('cx'))).toBeCloseTo(expected.x, 2);
      expect(Number(ring.getAttribute('cy'))).toBeCloseTo(expected.y, 2);
      // The Camera only changes the display projection; the authored target stays.
      const stored = editorProjectStore.getSnapshot()!.project.shots[0]!.layers
        .find(({ id }) => id === fixture.layerId)!.endEffectorLocks![0]!;
      expect(stored.target).toEqual(lock.target);
      expect(evaluateShotAtTime(
        editorProjectStore.getSnapshot()!.project.shots[0]!,
        0,
        editorProjectStore.getSnapshot()!.project,
      ).layers.find(({ id }) => id === fixture.layerId)!.characterBonePose)
        .toEqual(evaluatedLayer(fixture.project, fixture).characterBonePose);
      await act(async () => root.unmount());
    } finally {
      rect.mockRestore();
    }
  });

  it('projects a character-space target onto the moved Layer instance', async () => {
    const fixture = canvasFixture({ space: 'character' });
    const layer = fixture.project.shots[0]!.layers.find(({ id }) => id === fixture.layerId)!;
    const lock = layer.endEffectorLocks![0]!;
    expect(lock.space).toBe('character');
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(overlayElement(fixture)));
      const before = Number(
        targetGroup(host, lock.id).querySelector('circle')!.getAttribute('cx'),
      );
      // Re-render the same overlay after moving the Layer: the character target follows.
      const moved = {
        ...fixture,
        project: {
          ...fixture.project,
          shots: fixture.project.shots.map((shot) => ({
            ...shot,
            layers: shot.layers.map((candidate) => candidate.id === fixture.layerId
              ? { ...candidate, x: candidate.x + 200 }
              : candidate),
          })),
        },
      };
      editorProjectStore.updateProject(moved.project, '移动实例');
      await act(async () => root.render(overlayElement({
        ...moved,
        snapshot: editorProjectStore.getSnapshot()!,
      })));
      const after = Number(
        targetGroup(host, lock.id).querySelector('circle')!.getAttribute('cx'),
      );
      expect(after - before).toBeCloseTo(200, 0);
      expect(lock.target).toEqual(
        editorProjectStore.getSnapshot()!.project.shots[0]!.layers
          .find(({ id }) => id === fixture.layerId)!.endEffectorLocks![0]!.target,
      );
      await act(async () => root.unmount());
    } finally {
      document.body.innerHTML = '';
    }
  });

  it('shows an honest residual and a visible gap when a foot is unreachable', async () => {
    const fixture = canvasFixture({ unreachable: true });
    const layer = fixture.project.shots[0]!.layers.find(({ id }) => id === fixture.layerId)!;
    const lock = layer.endEffectorLocks![0]!;
    const evaluated = evaluatedLayer(fixture.project, fixture);
    expect(evaluated.endEffectorResiduals?.length).toBeGreaterThan(0);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(overlayElement(fixture, { evaluated })));
      const group = targetGroup(host, lock.id);
      expect(group.getAttribute('data-reason')).toBe('unreachable');
      expect(Number(group.getAttribute('data-distance'))).toBeGreaterThan(0.75);
      expect(host.querySelector('[data-testid="character-end-effector-gap"]')).not.toBeNull();
      const label = host.querySelector(
        `[data-testid="character-end-effector-residual-${lock.id}"]`,
      );
      expect(label?.textContent).toContain('残差');
      expect(label?.getAttribute('data-reason')).toBe('unreachable');
      await act(async () => root.unmount());
    } finally {
      document.body.innerHTML = '';
    }
  });

  it('previews and commits one pelvis drag with both feet locked as a single Undo', async () => {
    const fixture = canvasFixture();
    const layer = fixture.project.shots[0]!.layers.find(({ id }) => id === fixture.layerId)!;
    const locks = layer.endEffectorLocks!;
    const previews: (Project | null)[] = [];
    const statuses: string[] = [];
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(stageRect());
    const revisionBefore = editorProjectStore.getSnapshot()!.revision;
    try {
      await act(async () => root.render(overlayElement(fixture, {
        onPreviewProject: (project) => previews.push(project),
        onStatus: (message) => statuses.push(message),
      })));
      const handle = host.querySelector<HTMLElement>(
        `[data-testid="character-bone-translate-${pelvis}"]`,
      )!;
      const start = {
        x: Number.parseFloat(handle.style.left),
        y: Number.parseFloat(handle.style.top),
      };
      await act(async () => handle.dispatchEvent(pointerEvent('pointerdown', start)));
      await act(async () => handle.dispatchEvent(
        pointerEvent('pointermove', { x: start.x, y: start.y + 40 }),
      ));
      expect(editorProjectStore.getSnapshot()!.revision).toBe(revisionBefore);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
      const candidate = previews.at(-1)!;
      expect(candidate).not.toBeNull();
      // The live preview already contains the formal solved leg keys and locked feet.
      for (const lock of locks) {
        const stage = stagePoint(candidate, fixture, lock.boneId);
        expect(stage.x).toBeCloseTo(lock.target.x, 1);
        expect(stage.y).toBeCloseTo(lock.target.y, 1);
      }
      const candidateClip = candidate.shots[0]!.layers
        .find(({ id }) => id === fixture.layerId)!.shotMotion!;
      expect(candidateClip.adaptiveBasis).toBeDefined();
      if (!candidateClip.adaptiveBasis) throw new Error('Expected Clip v1');
      for (const boneId of [leftThigh, leftShin]) {
        expect(candidateClip.tracks.some((track) =>
          track.target.kind === 'character-bone' &&
          track.target.boneId === boneId &&
          track.property === 'transform.rotationDeg' &&
          track.keys.some(({ timeMs }) => timeMs === 0))).toBe(true);
      }
      await act(async () => handle.dispatchEvent(
        pointerEvent('pointerup', { x: start.x, y: start.y + 40 }),
      ));
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
      expect(statuses.at(-1)).toBe('骨骼姿态已记录。');
      const committed = editorProjectStore.getSnapshot()!.project;
      for (const lock of locks) {
        const stage = stagePoint(committed, fixture, lock.boneId);
        expect(stage.x).toBeCloseTo(lock.target.x, 1);
        expect(stage.y).toBeCloseTo(lock.target.y, 1);
      }
      await act(async () => root.unmount());
    } finally {
      rect.mockRestore();
    }
  });

  it('cancels a locked pelvis drag with Escape and never writes a key', async () => {
    const fixture = canvasFixture();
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
      const handle = host.querySelector<HTMLElement>(
        `[data-testid="character-bone-translate-${pelvis}"]`,
      )!;
      const start = {
        x: Number.parseFloat(handle.style.left),
        y: Number.parseFloat(handle.style.top),
      };
      await act(async () => handle.dispatchEvent(pointerEvent('pointerdown', start)));
      await act(async () => handle.dispatchEvent(
        pointerEvent('pointermove', { x: start.x, y: start.y + 40 }),
      ));
      expect(previews.at(-1)).not.toBeNull();
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      // A late pointer-up after the cancel must not commit anything.
      await act(async () => handle.dispatchEvent(
        pointerEvent('pointerup', { x: start.x, y: start.y + 40 }),
      ));
      expect(editorProjectStore.getSnapshot()!.revision).toBe(revisionBefore);
      expect(editorProjectStore.getSnapshot()!.dirty).toBe(false);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
      expect(previews.at(-1)).toBeNull();
      await act(async () => root.unmount());
    } finally {
      rect.mockRestore();
    }
  });

  it('pins and releases a foot lock directly on the Canvas as one Undo each', async () => {
    const fixture = canvasFixture({ noLocks: true });
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(stageRect());
    const lockedFootStage = stagePoint(fixture.project, fixture, leftFoot);
    try {
      await act(async () => root.render(overlayElement(fixture, { selectedBoneId: leftFoot })));
      const toggle = () => host.querySelector<HTMLButtonElement>(
        `[data-testid="character-bone-lock-${leftFoot}"]`,
      )!;
      expect(toggle().getAttribute('data-locked')).toBe('false');
      await act(async () => toggle().click());
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
      const stored = editorProjectStore.getSnapshot()!.project.shots[0]!.layers
        .find(({ id }) => id === fixture.layerId)!.endEffectorLocks!;
      expect(stored).toHaveLength(1);
      expect(stored[0]!.space).toBe('stage');
      expect(stored[0]!.boneId).toBe(leftFoot);
      expect(stored[0]!.target.x).toBeCloseTo(lockedFootStage.x, 1);
      expect(stored[0]!.target.y).toBeCloseTo(lockedFootStage.y, 1);
      // Re-render from the new Project: the same control is now latched.
      await act(async () => root.render(overlayElement({
        ...fixture,
        project: editorProjectStore.getSnapshot()!.project,
        snapshot: editorProjectStore.getSnapshot()!,
      }, { selectedBoneId: leftFoot })));
      expect(toggle().getAttribute('data-locked')).toBe('true');
      expect(toggle().getAttribute('aria-pressed')).toBe('true');
      await act(async () => toggle().click());
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
      expect(editorProjectStore.getSnapshot()!.project.shots[0]!.layers
        .find(({ id }) => id === fixture.layerId)!.endEffectorLocks).toBeUndefined();
      // The root pelvis is never itself a lock target.
      await act(async () => root.render(overlayElement({
        ...fixture,
        project: editorProjectStore.getSnapshot()!.project,
        snapshot: editorProjectStore.getSnapshot()!,
      }, { selectedBoneId: pelvis })));
      expect(host.querySelector(`[data-testid="character-bone-lock-${pelvis}"]`)).toBeNull();
      await act(async () => root.unmount());
    } finally {
      rect.mockRestore();
    }
  });

  it('cancels a locked drag when the frame changes and never writes a key', async () => {
    const fixture = canvasFixture();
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
          evaluated: evaluatedLayer(fixture.project, fixture),
          scale: 1,
          selectedBoneId: pelvis,
          timeMs,
          onSelectBone: () => undefined,
          onPreviewProject: (project) => previews.push(project),
          onStatus: () => undefined,
          onError: () => undefined,
        }),
        createElement(
          'button',
          { 'data-testid': 'switch-frame', onClick: () => setTimeMs(1000) },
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
      const handle = host.querySelector<HTMLElement>(
        `[data-testid="character-bone-translate-${pelvis}"]`,
      )!;
      const start = {
        x: Number.parseFloat(handle.style.left),
        y: Number.parseFloat(handle.style.top),
      };
      await act(async () => handle.dispatchEvent(pointerEvent('pointerdown', start)));
      await act(async () => handle.dispatchEvent(
        pointerEvent('pointermove', { x: start.x, y: start.y + 40 }),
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

  it('never reports a plain success when the committed pose cannot reach a foot lock', async () => {
    const fixture = canvasFixture({ unreachable: true });
    const statuses: string[] = [];
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(stageRect());
    try {
      await act(async () => root.render(overlayElement(fixture, {
        evaluated: evaluatedLayer(fixture.project, fixture),
        onStatus: (message) => statuses.push(message),
      })));
      const handle = host.querySelector<HTMLElement>(
        `[data-testid="character-bone-translate-${pelvis}"]`,
      )!;
      const start = {
        x: Number.parseFloat(handle.style.left),
        y: Number.parseFloat(handle.style.top),
      };
      await act(async () => handle.dispatchEvent(pointerEvent('pointerdown', start)));
      await act(async () => handle.dispatchEvent(
        pointerEvent('pointermove', { x: start.x, y: start.y + 20 }),
      ));
      await act(async () => handle.dispatchEvent(
        pointerEvent('pointerup', { x: start.x, y: start.y + 20 }),
      ));
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
      expect(statuses.at(-1)).toContain('残差');
      expect(statuses.at(-1)).not.toBe('骨骼姿态已记录。');
      await act(async () => root.unmount());
    } finally {
      rect.mockRestore();
    }
  });

  it('renders no end-effector chrome for a Layer without locks', async () => {
    const fixture = canvasFixture({ noLocks: true });
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(overlayElement(fixture, { selectedBoneId: leftFoot })));
      expect(host.querySelector('[data-testid="character-end-effector-target"]')).toBeNull();
      expect(host.querySelector('[data-testid="character-end-effector-actual"]')).toBeNull();
      expect(host.querySelector('[data-testid="character-bone-pose"]')
        ?.getAttribute('data-end-effector-lock-count')).toBe('0');
      await act(async () => root.unmount());
    } finally {
      document.body.innerHTML = '';
    }
  });
});

describe('FootSupportCanvasOverlay (#1981 / #2032)', () => {
  it('shows matching support-foot verdicts for left, right, double, intentional airborne, and unknown without bone selection, and stays out of export stage', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { FootSupportCanvasOverlay } = await import('../../src/renderer/features/canvas/FootSupportCanvasOverlay');
    const { setFootContactMarker } = await import('../../src/domain/services/EffectCueService');
    const { summarizeFootSupportTimeline } = await import('../../src/domain/services/FootContactAlignment');
    const fixture = canvasFixture({ noLocks: true });
    const range = { first: 0, last: 30 };
    const source = (frame: number) => ({ version: 'trial', frame, fps: fixture.project.fps });
    let project = setFootContactMarker(fixture.project, fixture.shotId, {
      layerId: fixture.layerId, side: 'left', occurrence: 1, phase: 'support', origin: 'manual', frame: 2, range,
      heel: { x: 400, y: 600 }, forefoot: { x: 420, y: 600 }, source: source(2),
    }).project;
    project = setFootContactMarker(project, fixture.shotId, {
      layerId: fixture.layerId, side: 'right', occurrence: 1, phase: 'landing', origin: 'manual', frame: 4, range,
      heel: { x: 460, y: 600 }, forefoot: { x: 480, y: 600 }, source: source(4),
    }).project;
    project = setFootContactMarker(project, fixture.shotId, {
      layerId: fixture.layerId, side: 'left', occurrence: 1, phase: 'lift-off', origin: 'manual', frame: 6, range,
      source: source(6),
    }).project;
    project = setFootContactMarker(project, fixture.shotId, {
      layerId: fixture.layerId, side: 'right', occurrence: 1, phase: 'lift-off', origin: 'manual', frame: 8, range,
      intentionalAirborne: true, source: source(8),
    }).project;
    project = setFootContactMarker(project, fixture.shotId, {
      layerId: fixture.layerId, side: 'right', occurrence: 2, phase: 'landing', origin: 'manual', frame: 12, range,
      heel: { x: 500, y: 600 }, forefoot: { x: 520, y: 600 }, source: source(12),
    }).project;
    const shot = project.shots.find(s => s.id === fixture.shotId)!;
    const layer = shot.layers.find(l => l.id === fixture.layerId)!;
    const evaluated = evaluatedLayer(project, fixture);
    const summary = summarizeFootSupportTimeline(shot, layer.id, project.fps);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      for (const frame of [0, 2, 4, 6, 8, 10, 12]) {
        await act(async () => root.render(createElement(FootSupportCanvasOverlay, {
          shot, layer, evaluated, scale: 1, frame, fps: project.fps,
        })));
        const overlay = host.querySelector('[data-testid="canvas-foot-support-overlay"]')!;
        const expected = summary.describeAtFrame(frame);
        expect(overlay.getAttribute('data-support')).toBe(expected.support);
        expect(overlay.getAttribute('data-intentional-airborne')).toBe(String(expected.intentionalAirborne));
      }
      expect(host.querySelector('[data-testid="canvas-foot-support-badge"]')?.textContent).toBe('右脚撑地');
      expect(host.querySelector('[data-testid="canvas-foot-support-right"]')?.getAttribute('data-foot-state')).toBe('supporting');
      await act(async () => root.render(createElement(FootSupportCanvasOverlay, {
        shot, layer, evaluated, scale: 1, frame: 10, fps: project.fps,
      })));
      expect(host.querySelector('[data-testid="canvas-foot-support-badge"]')?.textContent).toContain('有意离地');
      // Without reliable foot locator at frame 10, render status badge only (no fake circle).
      expect(host.querySelector('[data-testid="canvas-foot-support-left"]')).toBeNull();
      expect(host.querySelector('[data-testid="canvas-foot-support-right"]')).toBeNull();
      await act(async () => root.render(createElement(FootSupportCanvasOverlay, {
        shot, layer, evaluated, scale: 1, frame: 4, fps: project.fps,
      })));
      expect(host.querySelector('[data-testid="canvas-foot-support-badge"]')?.textContent).toBe('双脚支撑');
      expect(host.querySelector('[data-testid="canvas-foot-support-left"]')).toBeNull();
      expect(host.querySelector('[data-testid="canvas-foot-support-right"]')?.getAttribute('data-foot-state')).toBe('supporting');
      await act(async () => root.render(createElement(FootSupportCanvasOverlay, {
        shot, layer, evaluated, scale: 1, frame: 2, fps: project.fps,
      })));
      expect(host.querySelector('[data-testid="canvas-foot-support-badge"]')?.textContent).toBe('左脚撑地');
      expect(host.querySelector('[data-testid="canvas-foot-support-left"]')?.getAttribute('data-foot-state')).toBe('supporting');
      await act(async () => root.render(createElement(FootSupportCanvasOverlay, {
        shot, layer, evaluated, scale: 1, frame: 0, fps: project.fps,
      })));
      expect(host.querySelector('[data-testid="canvas-foot-support-badge"]')?.textContent).toBe('未标定');
      await act(async () => root.unmount());
    } finally {
      document.body.innerHTML = '';
    }

    // A1 #2120: unique evaluated foot.L / foot.R bone positions override static marker coordinates.
    const footBoneL = randomUUID();
    const footBoneR = randomUUID();
    const rootBone = randomUUID();
    const actorDef = project.characters.find(c => c.mode === 'adaptive-parts' && layer.source.kind === 'character' && c.id === layer.source.characterId);
    expect(actorDef?.mode).toBe('adaptive-parts');
    if (actorDef?.mode !== 'adaptive-parts') throw new Error('Expected adaptive-parts character');
    const charWithFeet = {
      ...actorDef,
      bones: [
        { id: rootBone, name: '躯干', parentBoneId: null, restLocal: { x: 0, y: 0, rotationDeg: 0 } },
        { id: footBoneL, name: '左脚', semanticSlot: 'foot.L' as const, parentBoneId: rootBone, restLocal: { x: -30, y: 60, rotationDeg: 0 } },
        { id: footBoneR, name: '右脚', semanticSlot: 'foot.R' as const, parentBoneId: rootBone, restLocal: { x: 30, y: 60, rotationDeg: 0 } },
      ],
    };
    const poseEntry = (boneId: string, parentBoneId: string | null, tx: number, ty: number) => {
      const m = { a: 1, b: 0, c: 0, d: 1, tx, ty };
      return {
        boneId,
        parentBoneId,
        values: { offsetX: 0, offsetY: 0, rotationDeg: 0, scaleX: 1, scaleY: 1 },
        local: m,
        world: m,
        restWorld: m,
        delta: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
      };
    };
    const evalWithFeet = {
      ...evaluated,
      x: 820,
      y: 460,
      characterBonePose: [
        poseEntry(rootBone, null, 0, 0),
        poseEntry(footBoneL, rootBone, -35, 72),
        poseEntry(footBoneR, rootBone, 38, 74),
      ],
    };
    const host2 = document.createElement('div');
    document.body.append(host2);
    const root2 = createRoot(host2);
    try {
      await act(async () => root2.render(createElement(FootSupportCanvasOverlay, {
        shot, layer, character: charWithFeet, evaluated: evalWithFeet, scale: 1, frame: 10, fps: project.fps,
      })));
      const leftCircle = host2.querySelector('[data-testid="canvas-foot-support-left"] circle')!;
      const rightCircle = host2.querySelector('[data-testid="canvas-foot-support-right"] circle')!;
      expect(leftCircle).not.toBeNull();
      expect(rightCircle).not.toBeNull();
      const stageMatrix = characterEndEffectorLayerStageMatrix(evalWithFeet, fixture.clipCenter);
      const expectedL = applyPoint(stageMatrix, { x: -35, y: 72 });
      const expectedR = applyPoint(stageMatrix, { x: 38, y: 74 });
      expect(Number(leftCircle.getAttribute('cx'))).toBeCloseTo(expectedL.x, 2);
      expect(Number(leftCircle.getAttribute('cy'))).toBeCloseTo(expectedL.y, 2);
      expect(Number(rightCircle.getAttribute('cx'))).toBeCloseTo(expectedR.x, 2);
      expect(Number(rightCircle.getAttribute('cy'))).toBeCloseTo(expectedR.y, 2);
      // Confirm rendered bone coordinates override static foot markers (500, 600).
      expect(expectedL.x).not.toBeCloseTo(500, 0);
      expect(expectedR.x).not.toBeCloseTo(500, 0);
      expect(host2.querySelector('[data-testid="canvas-foot-support-badge"]')?.textContent).toContain('有意离地');
    } finally {
      await act(async () => root2.unmount());
      host2.remove();
    }

    // Export stage must never reference the editor-only support-foot overlay or footContact markers.
    const exportStage = fs.readFileSync(path.resolve('src/renderer/stage/CanvasStage.tsx'), 'utf8');
    const stageRenderer = fs.readFileSync(path.resolve('src/renderer/stage/StageRenderer.tsx'), 'utf8');
    for (const sourceText of [exportStage, stageRenderer]) {
      expect(sourceText).not.toMatch(/FootSupportCanvasOverlay|footContact|canvas-foot-support/);
    }
  });
});
