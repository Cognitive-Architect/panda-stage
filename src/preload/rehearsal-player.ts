import { contextBridge, ipcRenderer } from 'electron';
import { IPC_CHANNELS } from '../shared/ipc/channels';
import { parseRehearsalPlaybackTail, type RehearsalPlaybackTail } from '../shared/rehearsal-playback';

contextBridge.exposeInMainWorld('rehearsalPlayback', {
  onTail: (receive: (tail: RehearsalPlaybackTail | null) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, update: unknown) => {
      const tail = parseRehearsalPlaybackTail(update);
      if (!tail?.more) ipcRenderer.removeListener(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_PLAYBACK_TAIL, listener);
      receive(tail);
    };
    ipcRenderer.on(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_PLAYBACK_TAIL, listener);
  },
});
