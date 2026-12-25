import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import type { RehearsalPlaybackSource } from '../../src/shared/rehearsal-playback';

const windows = vi.hoisted(() => ({ instances: [] as unknown[], loads: new Map<string, Promise<void>>() }));
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    BrowserWindow: class extends EventEmitter {
      destroyed = false;
      webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn(), send: vi.fn() });
      loadFile = vi.fn(async (file: string) => windows.loads.get(file));
      show = vi.fn();
      focus = vi.fn();
      removeMenu = vi.fn();
      constructor() { super(); windows.instances.push(this); }
      destroy() { this.destroyed = true; this.emit('closed'); }
      isDestroyed() { return this.destroyed; }
    },
    shell: { openPath: vi.fn(async () => '') },
  };
});
import { BrowserWindow } from 'electron';
import { openRehearsalPlayer } from '../../src/main/windows/rehearsal-player';

it('reuses one still-authorized viewer for a warm replay and rejects revoked or incompatible sources', async () => {
  windows.instances.length = 0;
  const editor = new EventEmitter() as unknown as BrowserWindow;
  let current = true;
  const source = Object.assign(vi.fn(async () => null), {
    viewerKey: 'exact-1', isCurrent: () => current, isLive: () => current,
  }) satisfies RehearsalPlaybackSource;
  try {
    expect(await openRehearsalPlayer('/tmp/exact.wav.html', source, editor)).toBe('');
    const first = windows.instances.at(-1) as BrowserWindow;
    await openRehearsalPlayer('/tmp/exact.wav.html', source, editor);
    expect(windows.instances).toHaveLength(1);
    expect(first.loadFile).toHaveBeenCalledTimes(1);
    expect(source).toHaveBeenCalledTimes(1);
    expect(first.webContents.send).toHaveBeenCalledWith(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_PLAYBACK_CONTROL, 'replay');
    current = false;
    expect(await openRehearsalPlayer('/tmp/exact.wav.html', source, editor)).toBe('unavailable');
    expect(first.webContents.send).toHaveBeenCalledWith(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_PLAYBACK_CONTROL, 'invalidate');
    const next = Object.assign(vi.fn(async () => null), {
      viewerKey: 'exact-2', isCurrent: () => true, isLive: () => true,
    }) satisfies RehearsalPlaybackSource;
    expect(await openRehearsalPlayer('/tmp/exact.wav.html', next, editor)).toBe('');
    expect(windows.instances).toHaveLength(2);
    expect(first.loadFile).toHaveBeenCalledTimes(1);
    const second = windows.instances.at(-1) as BrowserWindow;
    const thirdSource = Object.assign(vi.fn(async () => null), {
      viewerKey: 'exact-3', isCurrent: () => true, isLive: () => true,
    }) satisfies RehearsalPlaybackSource;
    expect(await openRehearsalPlayer('/tmp/third.html', thirdSource, editor)).toBe('');
    expect(windows.instances).toHaveLength(3);
    expect(first.isDestroyed()).toBe(true);
    expect(second.webContents.send).toHaveBeenCalledWith(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_PLAYBACK_CONTROL, 'pause');
    expect(second.isDestroyed()).toBe(false);
  } finally { editor.emit('closed'); }
});

it('does not show or replay an older loading viewer after a newer open is ready', async () => {
  windows.instances.length = 0;
  const editor = new EventEmitter() as unknown as BrowserWindow;
  const source = (id: string) => Object.assign(vi.fn(async () => null), {
    viewerKey: id, isCurrent: () => true, isLive: () => true,
  }) satisfies RehearsalPlaybackSource;
  let releaseA!: () => void;
  windows.loads.set('/tmp/a.html', new Promise<void>(resolve => { releaseA = resolve; }));
  try {
    const a = source('a'), b = source('b');
    const firstA = openRehearsalPlayer('/tmp/a.html', a, editor);
    const reopenA = openRehearsalPlayer('/tmp/a.html', a, editor);
    expect(await openRehearsalPlayer('/tmp/b.html', b, editor)).toBe('');
    const [old, current] = windows.instances as BrowserWindow[];
    expect(current!.show).toHaveBeenCalledTimes(1);
    releaseA();
    expect(await firstA).not.toBe('');
    expect(await reopenA).not.toBe('');
    expect(old!.show).not.toHaveBeenCalled();
    expect(old!.focus).not.toHaveBeenCalled();
    expect(old!.webContents.send).not.toHaveBeenCalledWith(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_PLAYBACK_CONTROL, 'replay');
    expect(current!.webContents.send).not.toHaveBeenCalledWith(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_PLAYBACK_CONTROL, 'pause');
    // A valid, explicit later request can reuse the already-loaded hidden A.
    expect(await openRehearsalPlayer('/tmp/a.html', a, editor)).toBe('');
    expect(old!.loadFile).toHaveBeenCalledTimes(1);
    expect(old!.show).toHaveBeenCalledTimes(1);
    expect(a).toHaveBeenCalledTimes(1);
    expect(current!.webContents.send).toHaveBeenCalledWith(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_PLAYBACK_CONTROL, 'pause');
  } finally { releaseA(); windows.loads.clear(); editor.emit('closed'); }
});
