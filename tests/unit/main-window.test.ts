import { expect, it, vi } from 'vitest';
import { createMainWindow } from '../../src/main/windows/main-window';

const order = vi.hoisted(() => [] as string[]);
vi.mock('electron', () => ({
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1200, height: 760 } }) },
  BrowserWindow: class {
    once(event: string) { order.push(event); }
    async loadFile() { order.push('navigate'); }
    async loadURL() { order.push('navigate'); }
  },
}));

it('binds the trusted editor and native close guard before renderer navigation starts', async () => {
  const onCreated = vi.fn(() => { order.push('bound'); });
  const window = await createMainWindow({ onCreated });
  expect(onCreated).toHaveBeenCalledWith(window);
  expect(order.indexOf('bound')).toBeLessThan(order.indexOf('navigate'));
});
