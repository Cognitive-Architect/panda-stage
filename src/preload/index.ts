import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron';
import { declaredMimeTypeForAssetPath } from '../shared/asset-declared-mime';
import { IPC_CHANNELS } from '../shared/ipc/channels';
import { windowCalls, windowEvents, type WindowPort } from '../shared/ipc/window-port';
import { serveAnimatedImage } from './animated-image';

// Each closure owns one channel. No renderer argument selects an IPC primitive
// or a destination. Main checks the sender and full contract before acting.
function envelope(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.getPrototypeOf(raw) !== Object.prototype) {
    throw new TypeError('Invalid request.');
  }
  return raw;
}

function listen(channel: typeof windowEvents[number]) {
  return (receive: (payload: unknown) => void) => {
    if (typeof receive !== 'function') throw new TypeError('Invalid event listener.');
    const handler = (_event: IpcRendererEvent, payload: unknown) => { receive(payload); };
    ipcRenderer.on(channel, handler);
    return () => { ipcRenderer.removeListener(channel, handler); };
  };
}

const port: WindowPort = {
  calls: Object.fromEntries(windowCalls.map(channel => [
    channel, async (payload: unknown) => ipcRenderer.invoke(channel, envelope(payload)),
  ])) as WindowPort['calls'],
  listen: Object.fromEntries(windowEvents.map(channel => [channel, listen(channel)])) as WindowPort['listen'],
  status: () => ipcRenderer.invoke(IPC_CHANNELS.DESKTOP_AUTOMATION_STATUS),
  projectChanged: () => { ipcRenderer.send(IPC_CHANNELS.DESKTOP_AUTOMATION_CHANGED); },
  respond: payload => { ipcRenderer.send(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, envelope(payload)); },
  respondSync: payload => { ipcRenderer.send(IPC_CHANNELS.NATIVE_CLOSE_SYNC_RESPONSE, envelope(payload)); },
  importDropped: async (raw, files) => {
    const request = envelope(raw);
    if ('candidates' in request || !Array.isArray(files) || !files.length || files.length > 100) {
      throw new TypeError('Invalid dropped files.');
    }
    // Never accept paths from the caller, or return native paths to it.
    const candidates = Array.from(files, file => {
      const sourcePath = webUtils.getPathForFile(file).trim();
      const declaredMimeType = file.type.trim() || declaredMimeTypeForAssetPath(file.name) || 'application/octet-stream';
      if (!sourcePath || sourcePath.length > 32_767 || declaredMimeType.length > 200) {
        throw new TypeError('Invalid dropped file.');
      }
      return { sourcePath, declaredMimeType };
    });
    return ipcRenderer.invoke(IPC_CHANNELS.ASSET_IMPORT_DROPPED, { ...request, candidates });
  },
};

ipcRenderer.on(IPC_CHANNELS.ARSENAL_ANIMATED_IMAGE, (event, payload: unknown) => {
  const [replyPort] = event.ports;
  if (replyPort) void serveAnimatedImage(replyPort, payload);
});

contextBridge.exposeInMainWorld('pandaStagePort', Object.freeze(port));
