import { spawn } from 'node:child_process';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';

export type ChromiumPage = { call<T>(method: string, params?: Record<string, unknown>): Promise<T> };

/** Real compositor probe on the existing remote-debugging pipe seam. */
export async function withChromiumPage<T>(url: string, directory: string, run: (page: ChromiumPage) => Promise<T>): Promise<T> {
  const processHandle = spawn(process.env.CHROMIUM_PATH ?? 'chromium',
    ['--headless', '--no-sandbox', '--disable-gpu', '--no-proxy-server', '--remote-debugging-pipe',
      '--user-data-dir=' + path.join(directory, 'chromium-profile')],
    { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
      env: { ...process.env, HOME: directory, XDG_CACHE_HOME: directory } });
  const requests = processHandle.stdio[3] as Writable;
  const responses = processHandle.stdio[4] as Readable;
  let sequence = 0, pending = '';
  const waiting = new Map<number, (data: Record<string, unknown>) => void>();
  responses.on('data', (chunk: Buffer) => {
    pending += chunk.toString('utf8');
    const packets = pending.split('\0');
    pending = packets.pop() ?? '';
    for (const packet of packets) {
      if (!packet) continue;
      const message = JSON.parse(packet) as { id?: number; result?: Record<string, unknown>; error?: { message: string } };
      if (message.id === undefined) continue;
      waiting.get(message.id)?.(message.result ?? { failure: message.error?.message });
      waiting.delete(message.id);
    }
  });
  const failed = new Promise<never>((_, reject) => {
    processHandle.once('error', reject);
    requests.on('error', reject);
    responses.on('error', reject);
    processHandle.once('exit', code => reject(new Error(`Chromium probe exited (${code}).`)));
  });
  async function call<T>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    const id = ++sequence;
    const response = new Promise<Record<string, unknown>>(resolve => waiting.set(id, resolve));
    requests.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
    const result = await Promise.race([response, failed]);
    if (result.failure) throw new Error(String(result.failure));
    return result as T;
  }
  try {
    const { targetId } = await call<{ targetId: string }>('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await call<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
    await call('Page.navigate', { url }, sessionId);
    return await run({ call: (method, params) => call(method, params, sessionId) });
  } finally { processHandle.kill(); }
}
