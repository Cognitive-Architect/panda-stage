import { BrowserWindow, shell } from 'electron';
import path from 'node:path';
import { preloadDir } from '../runtime-paths';
import { IPC_CHANNELS } from '../../shared/ipc/channels';
import { parseRehearsalPlaybackTail, type RehearsalPlaybackSource, type RehearsalPlaybackTail } from '../../shared/rehearsal-playback';

type WarmViewer = {
  file: string; window: BrowserWindow; source: RehearsalPlaybackSource; ready: Promise<boolean>; invalid: boolean;
};
// Existing local viewers retain their own bounded decoded pool; never share
// decoder state or raw file access across different observation documents.
const warmViewers = new WeakMap<BrowserWindow, Map<string, WarmViewer>>();
const latestOpenIntent = new WeakMap<BrowserWindow, number>();
const MAX_WARM_VIEWERS = 2;
function invalidateViewer(viewer: WarmViewer) {
  if (viewer.invalid) return;
  viewer.invalid = true;
  if (!viewer.window.isDestroyed()) {
    try { viewer.window.webContents.send(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_PLAYBACK_CONTROL, 'invalidate'); }
    catch { viewer.window.destroy(); }
  }
}

export async function openRehearsalPlayer(file: string, tail?: RehearsalPlaybackSource, editor?: BrowserWindow): Promise<string> {
  if (!tail) return shell.openPath(file);
  if (editor?.isDestroyed()) return 'unavailable';
  const key = tail.viewerKey;
  const warm = editor && key && tail.isCurrent ? warmViewers.get(editor) ?? new Map<string, WarmViewer>() : undefined;
  if (warm && editor) warmViewers.set(editor, warm);
  const prior = key ? warm?.get(key) : undefined;
  if (tail.isCurrent && !tail.isCurrent()) {
    if (prior) invalidateViewer(prior);
    return 'unavailable';
  }
  // A later validated open replaces only focus/replay intent. Earlier valid
  // loading windows may still become warm, but cannot present themselves.
  const intent = editor ? (latestOpenIntent.get(editor) ?? 0) + 1 : 0;
  if (editor) latestOpenIntent.set(editor, intent);
  const latest = () => !editor || !editor.isDestroyed() && latestOpenIntent.get(editor) === intent;
  const verifyAudio = async (source: RehearsalPlaybackSource) => {
    try { return !source.verifyAudioSources || await source.verifyAudioSources(); }
    catch { return false; }
  };
  function pauseOthers(selected?: WarmViewer) {
    for (const other of warm?.values() ?? []) if (other !== selected && !other.invalid && !other.window.isDestroyed()) {
      try { other.window.webContents.send(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_PLAYBACK_CONTROL, 'pause'); }
      catch { other.window.destroy(); }
    }
  }
  if (prior && !prior.window.isDestroyed() && prior.file === file && !prior.invalid) {
    const ready = await prior.ready;
    if (!latest()) return 'unavailable';
    if (!ready || prior.invalid || !prior.source.isCurrent?.() || !tail.isCurrent?.()) {
      invalidateViewer(prior);
      return 'unavailable';
    }
    const audioValid = await verifyAudio(prior.source);
    if (!latest()) return 'unavailable';
    if (!audioValid) { invalidateViewer(prior); return 'unavailable'; }
    if (prior.invalid || prior.window.isDestroyed() || !prior.source.isCurrent?.() || !tail.isCurrent?.()) return 'unavailable';
    pauseOthers(prior);
    warm!.delete(key!); warm!.set(key!, prior); // touch LRU
    prior.window.show(); prior.window.focus();
    prior.window.webContents.send(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_PLAYBACK_CONTROL, 'replay');
    return '';
  }
  const audioValid = !tail.verifyAudioSources || await verifyAudio(tail);
  if (!latest()) return 'unavailable';
  if (!audioValid) { if (prior) invalidateViewer(prior); return 'unavailable'; }
  if (tail.isCurrent && !tail.isCurrent()) return 'unavailable';
  if (warm && key) {
    if (prior && !prior.window.isDestroyed()) prior.window.destroy();
    while (warm.size >= MAX_WARM_VIEWERS) {
      const oldest = warm.values().next().value as WarmViewer;
      if (oldest.window.isDestroyed()) {
        for (const [id, entry] of warm) if (entry === oldest) warm.delete(id);
      } else oldest.window.destroy();
    }
  }
  const window = new BrowserWindow({
    width: 1120, height: 780, show: false,
    webPreferences: {
      preload: path.join(preloadDir, 'rehearsal-player.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
    },
  });
  // Narrow local player, not a general browser or a second editor.
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-frame-navigate', event => event.preventDefault());
  window.webContents.on('will-redirect', event => event.preventDefault());
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  window.removeMenu();
  const closePlayer = () => { if (!window.isDestroyed()) window.destroy(); };
  editor?.once('closed', closePlayer);
  const lifetime = new AbortController();
  let viewer: WarmViewer | undefined;
  let observer: ReturnType<typeof setInterval> | undefined;
  window.once('closed', () => {
    lifetime.abort();
    if (observer) clearInterval(observer);
    editor?.removeListener('closed', closePlayer);
    if (warm && key && warm.get(key) === viewer) warm.delete(key);
  });
  const ready = Promise.resolve().then(() => window.loadFile(file))
    .then(() => !window.isDestroyed() && (!tail.isCurrent || tail.isCurrent()), () => false);
  if (warm && key) {
    viewer = { file, window, source: tail, ready, invalid: false };
    warm.set(key, viewer);
  }
  if (!await ready) {
    if (!window.isDestroyed()) window.destroy();
    return 'unavailable';
  }
  if (window.isDestroyed()) return 'unavailable';
  if (viewer && tail.isLive) {
    const watch = viewer;
    observer = setInterval(() => {
      if (watch.invalid || window.isDestroyed() || !tail.isLive!()) {
        if (observer) clearInterval(observer);
        if (!window.isDestroyed()) invalidateViewer(watch);
      }
    }, 250);
    observer.unref();
  }
  // A closed viewer never cancels the job or affects another open viewer.
  let finished = false;
  const deliver = (update: RehearsalPlaybackTail | null) => {
    if (finished || viewer?.invalid || window.isDestroyed()) return;
    const parsed = parseRehearsalPlaybackTail(update);
    finished = !parsed?.more;
    window.webContents.send(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_PLAYBACK_TAIL, parsed);
  };
  // Complete initialization once even if a newer intent superseded this
  // opening: a later explicit request can use its already-loaded warm page.
  void tail(deliver, lifetime.signal).catch(() => null).then(deliver).catch(() => { /* Closed while delivering. */ });
  if (!latest() || viewer?.invalid || (tail.isCurrent && !tail.isCurrent())) return 'unavailable';
  // The hidden page may take time to load; recheck at its first presentation.
  const presentAudioValid = !tail.verifyAudioSources || await verifyAudio(tail);
  if (!latest() || window.isDestroyed() || viewer?.invalid) return 'unavailable';
  if (!presentAudioValid || (tail.isCurrent && !tail.isCurrent())) {
    if (viewer) invalidateViewer(viewer);
    else window.destroy();
    return 'unavailable';
  }
  pauseOthers(viewer);
  window.show();
  return '';
}
