import { expect, it, vi } from 'vitest';
import { createMainWindow } from '../../src/main/windows/main-window';
import { launchEditor, prepareEditor, prepareEpisodeSession } from '../../src/main/windows/start-editor';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';

const order = vi.hoisted(() => [] as string[]);
type RegisterProtocol = (scheme: string, handler: (request: Request) => Promise<Response> | Response) => void;
const handle = vi.hoisted(() => vi.fn<RegisterProtocol>(() => {
  order.push('protocol');
}));
const hasSwitch = vi.hoisted(() => vi.fn(() => false));
const events = vi.hoisted(() => new Map<string, () => void>());
const handshake = vi.hoisted(() => ({ on: vi.fn(), removeListener: vi.fn() }));
const navigate = vi.hoisted(() => vi.fn(async () => { order.push('navigate'); }));
let sender: object;
vi.mock('electron', () => ({
  app: { whenReady: async () => {}, exit: vi.fn(), commandLine: { hasSwitch } },
  Menu: { setApplicationMenu: vi.fn() },
  protocol: { registerSchemesAsPrivileged: vi.fn() },
  session: { defaultSession: { protocol: { handle } } },
  ipcMain: handshake,
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1200, height: 760 } }) },
  BrowserWindow: class {
    constructor() { sender = this.webContents; }
    once(event: string, callback: () => void) { order.push(event); events.set(event, callback); }
    isDestroyed() { return false; }
    show() { order.push('show'); }
    webContents = {
      mainFrame: {},
      on: (event: string, callback: () => void) => events.set(event, callback),
      send: (channel: string) => order.push(channel),
    };
    loadFile = navigate;
    loadURL = navigate;
  },
}));

it('binds the trusted editor and native close guard before renderer navigation starts', async () => {
  const onCreated = vi.fn(() => { order.push('bound'); });
  const window = await createMainWindow({ onCreated });
  expect(onCreated).toHaveBeenCalledWith(window);
  expect(order.indexOf('bound')).toBeLessThan(order.indexOf('navigate'));
});

it.each([true, false])('never releases or shows a speculative page before binding (painted first: %s)', async painted => {
  order.length = 0;
  events.clear();
  const start = prepareEditor(vi.fn());
  const paint = () => { events.get('dom-ready')!(); events.get('ready-to-show')!(); };
  if (painted) paint();
  expect(order).not.toContain('show');
  expect(order).not.toContain(IPC_CHANNELS.EDITOR_SERVICES_READY);
  await start((_window, ready) => {
    expect(ready).toBe(painted);
    order.push('bound');
  });
  if (!painted) paint();
  expect(order.slice(-3)).toEqual(['bound', IPC_CHANNELS.EDITOR_SERVICES_READY, 'show']);
  events.get('dom-ready')!();
  expect(order.at(-1)).toBe(IPC_CHANNELS.EDITOR_SERVICES_READY);
  expect(order.filter(row => row === 'show')).toHaveLength(1);
});

it('only accepts the module notification once from the new main frame without arguments', async () => {
  const received = vi.fn();
  const start = prepareEditor(received);
  const [channel, call] = handshake.on.mock.calls.at(-1)!;
  expect(channel).toBe(IPC_CHANNELS.EDITOR_MODULES_LOADED);
  const event = { sender, senderFrame: (sender as { mainFrame: object }).mainFrame };
  call({ ...event, sender: {} });
  call({ ...event, senderFrame: {} });
  call(event, { unwanted: true });
  expect(received).not.toHaveBeenCalled();
  call(event);
  call(event);
  expect(received).toHaveBeenCalledOnce();
  expect(handshake.removeListener).toHaveBeenCalledWith(channel, call);
  await start(vi.fn());
  expect(received).toHaveBeenCalledOnce();
});

it('registers image requests before the installed editor navigates and denies them until services bind', async () => {
  order.length = 0;
  handle.mockClear();
  const adopt = vi.fn();
  launchEditor(() => () => ({ useStartingEditor: adopt }));
  await Promise.resolve();
  expect(order).toContain('protocol');
  expect(order.indexOf('protocol')).toBeLessThan(order.indexOf('navigate'));
  const [scheme, respond] = handle.mock.calls[0]!;
  expect(scheme).toBe('panda-asset');
  const request = new Request('panda-asset://display/asset');
  expect((await respond(request)).status).toBe(403);
  await vi.waitFor(() => expect(adopt).toHaveBeenCalledOnce());
  const bind = adopt.mock.calls[0]![1];
  const image = new Response('ready');
  bind({ respond: async () => image });
  expect(await respond(request)).toBe(image);
});

it('starts episode production without creating an editor window', async () => {
  hasSwitch.mockReturnValueOnce(true);
  const calls = navigate.mock.calls.length;
  const adopt = vi.fn();
  const initialize = vi.fn(() => ({ useStartingEditor: adopt }));
  launchEditor(() => initialize);
  await Promise.resolve();
  expect(hasSwitch).toHaveBeenCalledWith('episode-worker');
  expect(initialize).toHaveBeenCalledOnce();
  expect(adopt).not.toHaveBeenCalled();
  expect(navigate).toHaveBeenCalledTimes(calls);
});

it('parses the main bundle during navigation but only initializes services after the renderer signal', async () => {
  order.length = 0;
  let complete!: () => void;
  navigate.mockImplementationOnce(() => {
    order.push('navigate');
    return new Promise<void>(resolve => { complete = resolve; });
  });
  const adopt = vi.fn();
  const initialize = vi.fn(() => ({ useStartingEditor: adopt }));
  launchEditor(() => {
    order.push('parse');
    return initialize;
  });
  await Promise.resolve();
  expect(order.slice(-2)).toEqual(['navigate', 'parse']);
  expect(initialize).not.toHaveBeenCalled();
  const [channel, notify] = handshake.on.mock.calls.at(-1)!;
  notify({ sender, senderFrame: (sender as { mainFrame: object }).mainFrame });
  await Promise.resolve();
  expect(adopt).toHaveBeenCalledOnce();
  expect(handshake.removeListener).toHaveBeenCalledWith(channel, notify);
  complete();
  await adopt.mock.calls[0]![0](vi.fn());
  expect(initialize).toHaveBeenCalledOnce();
});

it('starts Main after navigation when the early renderer signal is missing', async () => {
  const received = vi.fn();
  const start = prepareEditor(received);
  const [channel, call] = handshake.on.mock.calls.at(-1)!;
  await start(vi.fn());
  expect(received).toHaveBeenCalledOnce();
  expect(handshake.removeListener).toHaveBeenCalledWith(channel, call);
});

it('propagates a missing page through the normal application startup failure path', async () => {
  navigate.mockRejectedValueOnce(new Error('missing page'));
  const received = vi.fn();
  const start = prepareEditor(received);
  await expect(start(vi.fn())).rejects.toThrow('missing page');
  expect(received).toHaveBeenCalledOnce();
});

it('opens browser storage before signaling Main and still starts if storage is blocked', async () => {
  const calls: string[] = [];
  vi.stubGlobal('window', {
    localStorage: { get length() { calls.push('storage'); throw new Error('blocked'); } },
    pandaStagePort: { modulesLoaded: () => calls.push('ready') },
  });
  try {
    await import('../../src/renderer/start-main');
    expect(calls).toEqual(['storage', 'ready']);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('lazily binds an invisible production session and waits for its own subscribed main frame', async () => {
  order.length = 0;
  const bound = vi.fn();
  const ready = vi.fn();
  const opening = prepareEpisodeSession(bound).then(ready);
  expect(bound).toHaveBeenCalledOnce();
  expect(order).not.toContain('ready-to-show');
  expect(order).not.toContain('show');
  expect(navigate.mock.calls.at(-1)).toEqual([expect.any(String), { query: expect.objectContaining({ productionSession: '1' }) }]);
  const [channel, call] = handshake.on.mock.calls.at(-1)!;
  expect(channel).toBe(IPC_CHANNELS.DESKTOP_AUTOMATION_CHANGED);
  const event = { sender, senderFrame: (sender as { mainFrame: object }).mainFrame };
  call({ ...event, sender: {} });
  call({ ...event, senderFrame: {} });
  call(event, { unwanted: true });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(ready).not.toHaveBeenCalled();
  call(event);
  await opening;
  expect(ready).toHaveBeenCalledOnce();
  expect(handshake.removeListener).toHaveBeenCalledWith(channel, call);
  expect(order).not.toContain('show');
});
