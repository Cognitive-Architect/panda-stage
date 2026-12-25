import { contextBridge, ipcRenderer } from 'electron';
import { IPC_CHANNELS } from '../shared/ipc/channels';
import { parseRehearsalPlaybackTail, type RehearsalPlaybackTail, type RehearsalPlaybackControl } from '../shared/rehearsal-playback';

contextBridge.exposeInMainWorld('rehearsalPlayback', {
  onControl: (receive: (control: RehearsalPlaybackControl) => void) => {
    ipcRenderer.on(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_PLAYBACK_CONTROL, (_event, value: unknown) => {
      if (value === 'replay' || value === 'pause' || value === 'invalidate') receive(value);
    });
  },
  onTail: (receive: (tail: RehearsalPlaybackTail | null) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, update: unknown) => {
      const tail = parseRehearsalPlaybackTail(update);
      if (!tail?.more) ipcRenderer.removeListener(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_PLAYBACK_TAIL, listener);
      receive(tail);
    };
    ipcRenderer.on(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_PLAYBACK_TAIL, listener);
  },
});
