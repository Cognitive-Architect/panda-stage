import { EventEmitter } from 'node:events';
import type { WebContents } from 'electron';
import { afterEach, expect, it, vi } from 'vitest';
import { ArsenalForegroundActivity, bindArsenalForegroundWindowActivity } from '../../src/main/services/ArsenalForegroundActivity';

afterEach(() => { vi.useRealTimers(); });

it('ignores the submission click only while playback and further interaction still take priority', () => {
  vi.useFakeTimers();
  const gate = new ArsenalForegroundActivity();
  gate.setWindowOpen(true);
  const submitted = performance.now();
  expect(gate.foregroundWork(submitted)).toBeUndefined();
  expect(gate.foregroundWork()).toBe('editing');
  const identity = { root: 'D:/A', projectId: 'p1', instanceId: 1 };
  gate.setPlayback(identity, true);
  expect(gate.foregroundWork(submitted)).toBe('playback');
  gate.setPlayback(identity, false);
  vi.advanceTimersByTime(10);
  gate.activity();
  expect(gate.foregroundWork(submitted)).toBe('editing');
  gate.stop();
});

it('warms once at a short pause after first paint without releasing the inspection queue', () => {
  vi.useFakeTimers();
  const gate = new ArsenalForegroundActivity();
  const blocked = vi.fn(), warm = vi.fn();
  gate.connect(blocked);
  gate.setWindowOpen(true);
  vi.advanceTimersByTime(500);
  expect(warm).not.toHaveBeenCalled();
  expect(gate.foregroundWork()).toBe('editing');
  gate.warmOnIdle(warm);
  vi.advanceTimersByTime(150);
  gate.activity();
  vi.advanceTimersByTime(150);
  expect(warm).not.toHaveBeenCalled();
  gate.setCaptureActive(true);
  vi.advanceTimersByTime(500);
  expect(warm).not.toHaveBeenCalled();
  gate.setCaptureActive(false);
  vi.advanceTimersByTime(250);
  expect(warm).toHaveBeenCalledOnce();
  expect(blocked.mock.calls).toEqual([[true]]);
  vi.advanceTimersByTime(4_000);
  expect(blocked.mock.calls.at(-1)).toEqual([false]);
  expect(gate.foregroundWork()).toBeUndefined();
  expect(warm).toHaveBeenCalledOnce();

  gate.warmOnIdle(warm);
  gate.setWindowOpen(false);
  gate.setWindowOpen(true);
  vi.advanceTimersByTime(500);
  expect(warm).toHaveBeenCalledOnce();
  gate.stop();
});

it('only releases the existing batch queue when all actual foreground owners have released', () => {
  vi.useFakeTimers();
  const gate = new ArsenalForegroundActivity();
  const setBlocked = vi.fn();
  gate.connect(setBlocked);
  // No active window yet: a restored queue must not dispatch during app startup.
  expect(setBlocked.mock.calls).toEqual([[true]]);
  gate.setWindowOpen(true);
  const first = { root: 'D:/A', projectId: 'p1', instanceId: 1 };
  const another = { root: 'D:/B', projectId: 'p2', instanceId: 2 };
  gate.setPlayback(first, true);
  const releasePreparation = gate.holdExportPreparation();
  const releaseOther = gate.holdExportPreparation();
  gate.exportChanged('export1', 'running');
  releasePreparation();
  releasePreparation();
  gate.setDeliveryQueueActive(true);
  gate.setCaptureActive(true);
  gate.activity();
  gate.setPlayback(first, false);
  gate.exportChanged('old-export', 'completed');
  gate.setCaptureActive(false);
  vi.advanceTimersByTime(30_000);
  expect(setBlocked.mock.calls.at(-1)).toEqual([true]);
  gate.exportChanged('export1', 'completed');
  expect(setBlocked.mock.calls.at(-1)).toEqual([true]);
  gate.setDeliveryQueueActive(false);
  expect(setBlocked.mock.calls.at(-1)).toEqual([true]);
  releaseOther();
  expect(setBlocked.mock.calls.at(-1)).toEqual([false]);

  gate.setPlayback(another, true);
  expect(gate.foregroundWork()).toBe('playback');
  gate.setPlayback(first, false); // a late stop from the old renderer
  gate.projectChanged(another.root, another.projectId, another.instanceId);
  expect(setBlocked.mock.calls.at(-1)).toEqual([true]);
  gate.projectChanged(another.root, another.projectId, null);
  expect(setBlocked.mock.calls.at(-1)).toEqual([false]);

  gate.activity();
  expect(setBlocked.mock.calls.at(-1)).toEqual([true]);
  vi.advanceTimersByTime(3_000);
  expect(setBlocked.mock.calls.at(-1)).toEqual([true]);
  gate.activity(); // subsequent input extends the same idle deadline.
  vi.advanceTimersByTime(3_000);
  expect(setBlocked.mock.calls.at(-1)).toEqual([true]);
  vi.advanceTimersByTime(1_000);
  expect(setBlocked.mock.calls.at(-1)).toEqual([false]);
  gate.setWindowOpen(false);
  gate.setPlayback(another, false);
  vi.advanceTimersByTime(30_000);
  expect(setBlocked.mock.calls.at(-1)).toEqual([true]);
  gate.stop();
});

it('clears only the old renderer hold on cross-document reload and ignores events of a superseded window', () => {
  vi.useFakeTimers();
  const gate = new ArsenalForegroundActivity();
  const blocked = vi.fn(), oldRendererGone = vi.fn(), currentRendererGone = vi.fn();
  gate.connect(blocked);
  const former = new EventEmitter(), next = new EventEmitter();
  let current = former;
  const bind = (window: EventEmitter, gone: () => void) => bindArsenalForegroundWindowActivity(
    window as unknown as WebContents, () => current === window, gate, () => gate.activity(), gone);
  bind(former, oldRendererGone);
  vi.advanceTimersByTime(4_000);
  const identity = { root: 'D:/old', projectId: 'p', instanceId: 1 };
  gate.setPlayback(identity, true);
  gate.exportChanged('ongoing-delivery', 'running');
  former.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
  former.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
  gate.exportChanged('ongoing-delivery', 'completed');
  expect(blocked.mock.calls.at(-1)).toEqual([true]); // old playback remains on same-document or subframe changes.
  gate.exportChanged('ongoing-delivery', 'running');
  former.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
  former.emit('did-finish-load');
  vi.advanceTimersByTime(4_000);
  expect(blocked.mock.calls.at(-1)).toEqual([true]); // actual export outlives the renderer.
  gate.exportChanged('ongoing-delivery', 'completed');
  expect(blocked.mock.calls.at(-1)).toEqual([false]); // obsolete playback did not persist.

  current = next; bind(next, currentRendererGone);
  const replacement = { root: 'D:/new', projectId: 'q', instanceId: 2 };
  gate.setPlayback(replacement, true);
  former.emit('render-process-gone');
  former.emit('before-input-event');
  former.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
  former.emit('did-finish-load');
  expect(oldRendererGone).not.toHaveBeenCalled();
  vi.advanceTimersByTime(4_000);
  expect(blocked.mock.calls.at(-1)).toEqual([true]);
  gate.setPlayback(replacement, false);
  expect(blocked.mock.calls.at(-1)).toEqual([false]);
  former.emit('before-input-event');
  former.emit('media-started-playing');
  expect(blocked.mock.calls.at(-1)).toEqual([false]);
  next.emit('render-process-gone');
  expect(currentRendererGone).toHaveBeenCalledOnce();
  expect(blocked.mock.calls.at(-1)).toEqual([true]);
  gate.stop();
});
