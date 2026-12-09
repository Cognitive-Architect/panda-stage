import { describe, expect, it, vi } from 'vitest';
import {
  commitDialogueGesture,
  hasDialogueGestureMoved,
  isolateDialoguePointerEvent,
  shouldClearDialogueSelectionOnClick,
  type DialogueGestureContext,
  type DialogueGestureIdentity,
} from '../../src/renderer/features/timeline/dialogueGesture';
import { takeClipPointerSession } from '../../src/renderer/features/timeline/useClipPointerSession';

const identity: DialogueGestureIdentity = {
  projectRoot: 'D:\\project-a',
  shotId: 'shot-a',
  dialogueId: 'dialogue-a',
};

const current: DialogueGestureContext = {
  projectRoot: identity.projectRoot,
  shotId: identity.shotId,
  selectedDialogueId: identity.dialogueId,
  dialogueIds: [identity.dialogueId],
};

it('ends a clip pointer session once, ignoring an older release and capture reentry', () => {
  const pointer = { pointerId: 1, timeStamp: 200 };
  const listeners = new AbortController();
  const draft = { endMs: 300 };
  const releasePointerCapture = vi.fn(() => {
    expect(listeners.signal.aborted).toBe(true);
    expect(takeClipPointerSession(ref, pointer)).toBeUndefined();
  });
  const ref = {
    current: {
      pointer, listeners, draft, projectInstanceId: 1, revision: 1,
      capture: { hasPointerCapture: () => true, releasePointerCapture } as unknown as HTMLElement,
    },
  };
  expect(takeClipPointerSession(ref, { ...pointer, pointerId: 2 })).toBeUndefined();
  expect(takeClipPointerSession(ref, { ...pointer, timeStamp: 100 })).toBeUndefined();
  expect(releasePointerCapture).not.toHaveBeenCalled();
  expect(takeClipPointerSession(ref, pointer)).toBe(draft);
  expect(takeClipPointerSession(ref, pointer)).toBeUndefined();
  expect(releasePointerCapture).toHaveBeenCalledExactlyOnceWith(pointer.pointerId);
});

describe('Dialogue gesture target identity', () => {
  it('allows one normal pointerup against the same target identity', () => {
    const commit = vi.fn();
    expect(
      commitDialogueGesture(identity, current, 'pointerup', commit),
    ).toBe(true);
    expect(commit).toHaveBeenCalledOnce();
  });

  it.each([
    [
      'project switch',
      { ...current, projectRoot: 'D:\\project-b' },
    ],
    ['shot switch', { ...current, shotId: 'shot-b' }],
    ['dialogue deletion', { ...current, dialogueIds: [] }],
    [
      'selection change',
      { ...current, selectedDialogueId: 'dialogue-b' },
    ],
  ])('rejects a stale pointerup after %s', (_label, context) => {
    const commit = vi.fn();
    expect(
      commitDialogueGesture(identity, context, 'pointerup', commit),
    ).toBe(false);
    expect(commit).not.toHaveBeenCalled();
  });

  it.each(['pointercancel', 'escape', 'unmount'] as const)(
    'never commits on %s',
    (completion) => {
      const commit = vi.fn();
      expect(
        commitDialogueGesture(identity, current, completion, commit),
      ).toBe(false);
      expect(commit).not.toHaveBeenCalled();
    },
  );
});

describe('Dialogue pointer isolation', () => {
  it('stops clip/handle input before it can reach ruler seeking', () => {
    const event = {
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    };
    isolateDialoguePointerEvent(event);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(event.stopPropagation).toHaveBeenCalledOnce();
  });

  it.each([
    [true, false, true],
    [true, true, false],
    [false, false, false],
  ])(
    'clears only a selected genuine click (wasSelected=%s, moved=%s)',
    (wasSelected, moved, expected) => {
      expect(shouldClearDialogueSelectionOnClick(wasSelected, moved)).toBe(
        expected,
      );
    },
  );

  it('uses a small horizontal threshold to distinguish a tap from a drag', () => {
    expect(hasDialogueGestureMoved(100, 103)).toBe(false);
    expect(hasDialogueGestureMoved(100, 104)).toBe(true);
    expect(hasDialogueGestureMoved(100, 96)).toBe(true);
  });
});
