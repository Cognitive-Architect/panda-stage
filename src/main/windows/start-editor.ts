import { app, ipcMain, Menu, protocol, session, type BrowserWindow, type IpcMainEvent } from 'electron';
import { IPC_CHANNELS } from '../../shared/ipc/channels';
import { registerAssetDisplay, type BindAssetDisplay } from '../services/AssetDisplayProtocol';
import { createMainWindow } from './main-window';

export function registerAssetScheme(): void {
  protocol.registerSchemesAsPrivileged([{ scheme: 'panda-asset',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
  }]);
}

export type StartingEditor = (bind: (window: BrowserWindow, painted: boolean) => void) => Promise<void>;

// Only the installed Windows editor uses this overlap. It loads the same local
// document as normal. The hidden page has no trusted sender or working calls
// until the registered services and the native close guard own this window.
export function prepareEditor(modulesLoaded: () => void): StartingEditor {
  let editor: BrowserWindow;
  let bound = false;
  let painted = false;
  let pageReady = false;
  let started = false;
  const signal = () => editor.webContents.send(IPC_CHANNELS.EDITOR_SERVICES_READY);
  const onModules = (event: IpcMainEvent, ...args: unknown[]) => {
    if (!args.length && !editor.isDestroyed() && event.sender === editor.webContents &&
        event.senderFrame === editor.webContents.mainFrame) finish();
  };
  const loaded = createMainWindow({
    show: false,
    waitForServices: true,
    onCreated(window) {
      editor = window;
      ipcMain.on(IPC_CHANNELS.EDITOR_MODULES_LOADED, onModules);
      window.webContents.on('dom-ready', () => {
        pageReady = true;
        if (bound) signal();
      });
      window.once('ready-to-show', () => {
        painted = true;
        if (bound) window.show();
      });
    },
  });
  // The load completion also starts Main if the early notification is absent.
  // Adoption below propagates a navigation failure to normal startup handling.
  function finish() {
    if (started) return;
    started = true;
    ipcMain.removeListener(IPC_CHANNELS.EDITOR_MODULES_LOADED, onModules);
    modulesLoaded();
  }
  void loaded.then(finish, finish);
  return async bind => {
    if (editor && !editor.isDestroyed()) {
      bind(editor, painted);
      bound = true;
      if (pageReady) signal();
      if (painted) editor.show();
    }
    await loaded;
  };
}

type StartMain = () => { useStartingEditor: (start: StartingEditor, bindDisplay: BindAssetDisplay | null) => void };

export function launchEditor(readBundle: () => StartMain): void {
  registerAssetScheme();
  void app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    if (app.commandLine.hasSwitch('episode-worker')) {
      readBundle()();
      return;
    }
    // Parse the bundle while Chromium starts. Running the services now would
    // block Chromium's remaining page requests against the same ASAR.
    const bindDisplay = registerAssetDisplay(session.defaultSession);
    let start!: StartingEditor;
    const modulesReady = new Promise<void>(resolve => { start = prepareEditor(resolve); });
    const startMain = readBundle();
    await modulesReady;
    startMain().useStartingEditor(start, bindDisplay);
  }).catch(error => {
    console.error('Panda Stage failed to start.', error);
    app.exit(1);
  });
}
