import { BrowserWindow, shell } from 'electron';
import path from 'node:path';
import { IPC_CHANNELS } from '../../shared/ipc/channels';
import { parseRehearsalPlaybackTail, type RehearsalPlaybackSource, type RehearsalPlaybackTail } from '../../shared/rehearsal-playback';

export async function openRehearsalPlayer(file: string, tail?: RehearsalPlaybackSource, editor?: BrowserWindow): Promise<string> {
  if (!tail) return shell.openPath(file);
  if (tail.isCurrent && !tail.isCurrent()) return 'unavailable';
  const window = new BrowserWindow({
    width: 1120, height: 780, show: false,
    webPreferences: {
      preload: path.join(__dirname, '../../preload/rehearsal-player.js'),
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
  window.once('closed', () => { lifetime.abort(); editor?.removeListener('closed', closePlayer); });
  try {
    await window.loadFile(file);
  } catch {
    if (!window.isDestroyed()) window.destroy();
    return 'unavailable';
  }
  if (window.isDestroyed()) return '';
  if (tail.isCurrent && !tail.isCurrent()) { window.destroy(); return 'unavailable'; }
  window.show();
  // A closed viewer never cancels the job or affects another open viewer.
  let finished = false;
  const deliver = (update: RehearsalPlaybackTail | null) => {
    if (finished || window.isDestroyed()) return;
    const parsed = parseRehearsalPlaybackTail(update);
    finished = !parsed?.more;
    window.webContents.send(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_PLAYBACK_TAIL, parsed);
  };
  void tail(deliver, lifetime.signal).catch(() => null).then(deliver).catch(() => { /* Closed while delivering. */ });
  return '';
}
