// @vitest-environment happy-dom
import { act, createElement, Fragment } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CharacterBoneService,
  CharacterEndEffectorLockService,
  characterEndEffectorLayerStageMatrix,
  evaluateShotAtTime,
  type Project,
} from '../../src/domain';
import { PendingDialoguePlacementProvider } from '../../src/renderer/features/timeline/PendingDialoguePlacement';
import { TimelineDock } from '../../src/renderer/features/timeline/TimelineDock';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { RightInspector, type RightInspectorProps } from '../../src/renderer/shell/RightInspector';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import {
  LEG_PAIR_BONE_IDS,
  buildLegPairFixture,
  type LegPairFixture,
} from '../helpers/boneTreeFixtures';
import { IDS } from './domain/testProject';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

const { pelvis, leftThigh, leftShin, leftFoot, rightThigh, rightShin, rightFoot } = LEG_PAIR_BONE_IDS;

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

interface LockedTimelineFixture extends LegPairFixture {
  readonly targetBoneIds: readonly string[];
}

function lockedFixture(options: {
  readonly footRotationDeg?: number;
  readonly activeRange?: { startMs: number; endMs: number };
  readonly weight?: number;
  readonly withSolve?: boolean;
} = {}): LockedTimelineFixture {
  const fixture = buildLegPairFixture();
  const service = lockService();
  let project: Project = fixture.project;
  for (const boneId of [leftFoot, rightFoot]) {
    const scene = evaluateAt(project, fixture, 0);
    expect(scene.stageByBone.get(boneId)).toBeDefined();
    project = service.pinFromCurrentPose(project, {
      shotId: fixture.shotId,
      layerId: fixture.layerId,
      timeMs: 0,
    }, {
      boneId,
      space: 'stage',
      ...(options.footRotationDeg === undefined
        ? {}
        : { footRotationDeg: options.footRotationDeg }),
      ...(options.activeRange === undefined ? {} : { activeRange: options.activeRange }),
      ...(options.weight === undefined ? {} : { weight: options.weight }),
    }).project;
  }
  // Formal editing-time solve writes the real leg pose keys at the current frame.
  if (options.withSolve !== false) {
    project = service.solveAtFrame(new CharacterBoneService().applyBonePose(project, {
      shotId: fixture.shotId, layerId: fixture.layerId, boneId: pelvis, timeMs: 0,
    }, { 'transform.offsetY': 40 }), {
      shotId: fixture.shotId, layerId: fixture.layerId, timeMs: 0,
    });
  }
  return {
    ...fixture,
    project,
    targetBoneIds: [leftThigh, leftShin, rightThigh, rightShin],
  };
}

function evaluateAt(project: Project, fixture: LegPairFixture, timeMs: number) {
  const evaluated = evaluateShotAtTime(
    project.shots.find(({ id }) => id === fixture.shotId)!,
    timeMs,
    project,
  ).layers.find(({ id }) => id === fixture.layerId)!;
  const matrix = characterEndEffectorLayerStageMatrix(evaluated, fixture.clipCenter);
  const stageByBone = new Map<string, { x: number; y: number }>();
  for (const pose of evaluated.characterBonePose ?? []) {
    stageByBone.set(pose.boneId, applyPoint(matrix, { x: pose.world.tx, y: pose.world.ty }));
  }
  return { evaluated, stageByBone };
}

function EditorHarness(): React.ReactElement {
  return createElement(
    PendingDialoguePlacementProvider,
    null,
    createElement(
      Fragment,
      null,
      createElement<RightInspectorProps>(RightInspector, {
        embedded: true,
        shellMode: 'landscape',
      }),
      createElement(TimelineDock),
    ),
  );
}

function openFixture(fixture: LockedTimelineFixture): void {
  editorProjectStore.open('D:/test-end-effector-timeline', fixture.project);
  shotStore.select(IDS.shot);
  selectionStore.select(fixture.layerId);
  timelineUiStore.setExpanded(true);
  timelineUiStore.seek(0, 3000);
}

function boneRow(host: HTMLElement, boneId: string): HTMLElement {
  const row = host.querySelector<HTMLElement>(
    `[data-testid="character-bone-lane"][data-bone-id="${boneId}"]`,
  );
  if (!row) throw new Error(`Missing Bone lane ${boneId}`);
  return row;
}

function lockSegments(host: HTMLElement, boneId: string): HTMLElement[] {
  return [...boneRow(host, boneId).querySelectorAll<HTMLElement>(
    '[data-testid="motion-key-lock-segment"]',
  )];
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

let clientWidthSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  // The Timeline measures the dock width from layout; happy-dom has none.
  clientWidthSpy = vi.spyOn(HTMLDivElement.prototype, 'clientWidth', 'get').mockReturnValue(3000);
});

afterEach(() => {
  clientWidthSpy.mockRestore();
});

describe('Bone track lock coverage (#1491)', () => {
  afterEach(() => {
    selectionStore.clear();
    editorProjectStore.clear();
    timelineUiStore.setExpanded(true);
    timelineUiStore.seek(0, 3000);
    document.body.innerHTML = '';
  });

  it('marks only the Bones the formal solver rotates and never the root pelvis or Part rows', async () => {
    const fixture = lockedFixture();
    openFixture(fixture);
    selectionStore.selectBone(pelvis);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(EditorHarness)));
      // Row order: pelvis, left leg, right leg (parent-first authoring order).
      for (const boneId of fixture.targetBoneIds) {
        const segments = lockSegments(host, boneId);
        expect(segments).toHaveLength(1);
        expect(segments[0]!.getAttribute('data-start-ms')).toBe('0');
        expect(segments[0]!.getAttribute('data-end-ms')).toBe('3000');
        expect(Number.parseFloat(segments[0]!.style.width)).toBeGreaterThan(0);
        expect(boneRow(host, boneId).querySelector('[data-testid="motion-key-lock-icon"]'))
          .not.toBeNull();
      }
      // The root pelvis is never solved; the foot leaves only hold the position lock.
      expect(lockSegments(host, pelvis)).toHaveLength(0);
      expect(lockSegments(host, leftFoot)).toHaveLength(0);
      expect(lockSegments(host, rightFoot)).toHaveLength(0);
      // Bone keys still exist on the rows, so "not marked" is not "no rows".
      expect(boneRow(host, pelvis).querySelectorAll('button[data-time-ms]').length)
        .toBeGreaterThan(0);
      await act(async () => root.unmount());
    } finally {
      document.body.innerHTML = '';
    }
  });

  it('marks the foot leaf only for a foot-direction lock and limits the bar to the active range', async () => {
    const fixture = lockedFixture({
      footRotationDeg: 0,
      activeRange: { startMs: 500, endMs: 1500 },
    });
    openFixture(fixture);
    selectionStore.selectBone(pelvis);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(EditorHarness)));
      for (const boneId of [...fixture.targetBoneIds, leftFoot, rightFoot]) {
        const segments = lockSegments(host, boneId);
        expect(segments).toHaveLength(1);
        expect(segments[0]!.getAttribute('data-start-ms')).toBe('500');
        expect(segments[0]!.getAttribute('data-end-ms')).toBe('1500');
        // The bar starts at half of its own width inside the 500–1500ms range.
        const left = Number.parseFloat(segments[0]!.style.left);
        const width = Number.parseFloat(segments[0]!.style.width);
        expect(left / width).toBeCloseTo(0.5, 5);
      }
      await act(async () => root.unmount());
    } finally {
      document.body.innerHTML = '';
    }
  });

  it('shows Bone rows for lock-covered Bones even without a selected Bone or authored keys', async () => {
    const fixture = lockedFixture({ withSolve: false });
    openFixture(fixture);
    // No Bone selection and no authored pose keys at all: the formal lock
    // coverage alone keeps the affected leg rows visible.
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(EditorHarness)));
      expect(host.querySelector(
        `[data-testid="character-bone-lane"][data-bone-id="${leftThigh}"]`,
      )).not.toBeNull();
      expect(lockSegments(host, leftThigh)).toHaveLength(1);
      // Uncovered Bones stay unmarked even when their row exists.
      expect(lockSegments(host, pelvis)).toHaveLength(0);
      expect(lockSegments(host, leftFoot)).toHaveLength(0);
      await act(async () => root.unmount());
    } finally {
      document.body.innerHTML = '';
    }
  });

  it('clears the coverage bars when the lock is released', async () => {
    const fixture = lockedFixture();
    openFixture(fixture);
    selectionStore.selectBone(pelvis);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(EditorHarness)));
      expect(lockSegments(host, leftThigh)).toHaveLength(1);
      const layer = editorProjectStore.getSnapshot()!.project.shots[0]!.layers
        .find(({ id }) => id === fixture.layerId)!;
      let released = editorProjectStore.getSnapshot()!.project;
      for (const lock of layer.endEffectorLocks!) {
        released = lockService().removeLock(
          released,
          { shotId: fixture.shotId, layerId: fixture.layerId },
          lock.id,
        );
      }
      await act(async () => editorProjectStore.updateProject(released, '解除末端锁定'));
      expect(lockSegments(host, leftThigh)).toHaveLength(0);
      expect(host.querySelector('[data-testid="motion-key-lock-icon"]')).toBeNull();
      await act(async () => root.unmount());
    } finally {
      document.body.innerHTML = '';
    }
  });
});

describe('Inspector end-effector weight control (#1491)', () => {
  afterEach(() => {
    selectionStore.clear();
    editorProjectStore.clear();
    timelineUiStore.setExpanded(true);
    timelineUiStore.seek(0, 3000);
    document.body.innerHTML = '';
  });

  function currentLocks(fixture: LegPairFixture) {
    return editorProjectStore.getSnapshot()!.project.shots[0]!.layers
      .find(({ id }) => id === fixture.layerId)!.endEffectorLocks!;
  }

  it('applies a (0,1] weight as one Undo and restores the default', async () => {
    const fixture = lockedFixture();
    openFixture(fixture);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(EditorHarness)));
      const lockId = currentLocks(fixture)[0]!.id;
      const input = () => host.querySelector<HTMLInputElement>(
        `[data-testid="character-end-effector-weight-${lockId}"]`,
      )!;
      const apply = () => host.querySelector<HTMLButtonElement>(
        `[data-testid="character-end-effector-apply-weight-${lockId}"]`,
      )!;
      const reset = () => host.querySelector<HTMLButtonElement>(
        `[data-testid="character-end-effector-reset-weight-${lockId}"]`,
      )!;
      expect(input().value).toBe('1');
      expect(reset().disabled).toBe(true);
      await act(async () => setInputValue(input(), '0.5'));
      await act(async () => apply().click());
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
      expect(currentLocks(fixture).find(({ id }) => id === lockId)!.weight).toBe(0.5);
      expect(reset().disabled).toBe(false);
      // The formal evaluation keeps the weight: a partial-authority lock leaves a residual.
      await act(async () => reset().click());
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
      expect(currentLocks(fixture).find(({ id }) => id === lockId)!.weight).toBeUndefined();
      await act(async () => root.unmount());
    } finally {
      document.body.innerHTML = '';
    }
  });

  it('rejects an out-of-range weight with a clear message and no project write', async () => {
    const fixture = lockedFixture();
    openFixture(fixture);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(EditorHarness)));
      const lockId = currentLocks(fixture)[0]!.id;
      const before = editorProjectStore.getSnapshot()!.project;
      await act(async () => setInputValue(
        host.querySelector<HTMLInputElement>(
          `[data-testid="character-end-effector-weight-${lockId}"]`,
        )!,
        '1.5',
      ));
      await act(async () => host.querySelector<HTMLButtonElement>(
        `[data-testid="character-end-effector-apply-weight-${lockId}"]`,
      )!.click());
      expect(editorProjectStore.getSnapshot()!.project).toBe(before);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
      expect(host.querySelector('[data-testid="character-end-effector-lock"]')?.textContent)
        .toContain('末端锁定权重必须大于 0 且不超过 1。');
      await act(async () => root.unmount());
    } finally {
      document.body.innerHTML = '';
    }
  });

  it('removing a lock from the Inspector keeps the pose editable again', async () => {
    const fixture = lockedFixture();
    openFixture(fixture);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(EditorHarness)));
      const removeButtons = [...host.querySelectorAll<HTMLButtonElement>(
        '[data-testid="character-end-effector-lock"] button',
      )].filter((button) => button.textContent === '移除末端锁定');
      expect(removeButtons.length).toBe(2);
      await act(async () => removeButtons[0]!.click());
      expect(currentLocks(fixture)).toHaveLength(1);
      await act(async () => root.unmount());
    } finally {
      document.body.innerHTML = '';
    }
  });
});
