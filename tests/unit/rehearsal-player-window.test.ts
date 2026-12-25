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

function makeEditor() {
  const emitter = new EventEmitter();
  let closed = false;
  emitter.once('closed', () => { closed = true; });
  return Object.assign(emitter, { isDestroyed: () => closed }) as unknown as BrowserWindow;
}

it('reuses one still-authorized viewer for a warm replay and rejects revoked or incompatible sources', async () => {
  windows.instances.length = 0;
  const editor = makeEditor();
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
  const editor = makeEditor();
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


it('revalidates original sound before replay and does not focus a stale warm window', async () => {
  windows.instances.length = 0;
  const editor = makeEditor();
  let currentSound = true;
  const source = Object.assign(vi.fn(async () => null), {
    viewerKey: 'source-pinned', isCurrent: () => true,
    verifyAudioSources: vi.fn(async () => currentSound),
  }) satisfies RehearsalPlaybackSource;
  try {
    expect(await openRehearsalPlayer('/tmp/pin.html', source, editor)).toBe('');
    const viewer = windows.instances[0] as BrowserWindow;
    expect(await openRehearsalPlayer('/tmp/pin.html', source, editor)).toBe('');
    expect(viewer.loadFile).toHaveBeenCalledTimes(1);
    expect(viewer.webContents.send).toHaveBeenCalledWith(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_PLAYBACK_CONTROL, 'replay');
    vi.mocked(viewer.webContents.send).mockClear();
    currentSound = false;
    expect(await openRehearsalPlayer('/tmp/pin.html', source, editor)).toBe('unavailable');
    expect(viewer.webContents.send).toHaveBeenCalledWith(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_PLAYBACK_CONTROL, 'invalidate');
    expect(viewer.webContents.send).not.toHaveBeenCalledWith(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_PLAYBACK_CONTROL, 'replay');
    expect(windows.instances).toHaveLength(1);
  } finally { editor.emit('closed'); }
});


it('does not create a viewer after its editor closes during original source verification', async () => {
  windows.instances.length = 0;
  const editor = makeEditor();
  let finish!: (valid: boolean) => void;
  const source = Object.assign(vi.fn(async () => null), {
    viewerKey: 'closing-editor', isCurrent: () => true,
    verifyAudioSources: () => new Promise<boolean>(resolve => { finish = resolve; }),
  }) satisfies RehearsalPlaybackSource;
  const opening = openRehearsalPlayer('/tmp/closing.html', source, editor);
  editor.emit('closed');
  finish(true);
  expect(await opening).toBe('unavailable');
  expect(windows.instances).toHaveLength(0);
});

it('a superseded verification cannot invalidate a newer replay of the same warm viewer', async () => {
  windows.instances.length = 0;
  const editor = makeEditor();
  let finish!: (valid: boolean) => void;
  let call = 0;
  const source = Object.assign(vi.fn(async () => null), {
    viewerKey: 'superseded-source', isCurrent: () => true,
    verifyAudioSources: () => ++call === 3 ? new Promise<boolean>(resolve => { finish = resolve; }) : Promise.resolve(true),
  }) satisfies RehearsalPlaybackSource;
  try {
    expect(await openRehearsalPlayer('/tmp/race.html', source, editor)).toBe('');
    const old = openRehearsalPlayer('/tmp/race.html', source, editor);
    await Promise.resolve();
    expect(await openRehearsalPlayer('/tmp/race.html', source, editor)).toBe('');
    finish(false);
    expect(await old).toBe('unavailable');
    const viewer = windows.instances[0] as BrowserWindow;
    expect(viewer.webContents.send).not.toHaveBeenCalledWith(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_PLAYBACK_CONTROL, 'invalidate');
  } finally { editor.emit('closed'); }
});

it('rejects a source replaced while the hidden player loads, before presenting it', async () => {
  windows.instances.length = 0;
  const editor = makeEditor();
  let sound = true;
  let release!: () => void;
  windows.loads.set('/tmp/cold-source.html', new Promise<void>(resolve => { release = resolve; }));
  const source = Object.assign(vi.fn(async () => null), {
    viewerKey: 'cold-source', isCurrent: () => true,
    verifyAudioSources: async () => sound,
  }) satisfies RehearsalPlaybackSource;
  try {
    const opening = openRehearsalPlayer('/tmp/cold-source.html', source, editor);
    await vi.waitFor(() => expect(windows.instances).toHaveLength(1));
    sound = false;
    release();
    expect(await opening).toBe('unavailable');
    const viewer = windows.instances[0] as BrowserWindow;
    expect(viewer.show).not.toHaveBeenCalled();
    expect(viewer.webContents.send).toHaveBeenCalledWith(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_PLAYBACK_CONTROL, 'invalidate');
  } finally { release(); windows.loads.clear(); editor.emit('closed'); }
});
