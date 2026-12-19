import { contextBridge, ipcRenderer } from 'electron';
import { IPC_CHANNELS } from '../shared/ipc/channels';
import type { RehearsalPlaybackTail } from '../shared/rehearsal-playback';

contextBridge.exposeInMainWorld('rehearsalPlayback', {
  onTail: (receive: (tail: RehearsalPlaybackTail | null) => void) => {
    ipcRenderer.once(IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL_PLAYBACK_TAIL, (_event, tail: RehearsalPlaybackTail | null) => receive(tail));
  },
});
