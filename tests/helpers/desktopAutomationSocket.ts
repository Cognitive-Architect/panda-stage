import { readFile } from 'node:fs/promises';
import { createConnection } from 'node:net';

/** Exercise the installed CLI's authenticated wire protocol without launching a fresh Node process per poll. */
export async function desktopAutomationSocket(file: string, timeoutMs = 3000) {
  const { port, protocol, credential } = JSON.parse(await readFile(file, 'utf8')) as {
    port: number; protocol: number; credential: string;
  };
  return async (name: string, params?: object) => JSON.parse(await new Promise<string>((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    socket.setEncoding('utf8');
    socket.setTimeout(timeoutMs, () => socket.destroy(new Error('Desktop test request timed out')));
    let response = '';
    socket.on('connect', () => socket.write(JSON.stringify({ protocol, credential, command: { ...params, name } }) + '\n'));
    socket.on('data', data => { response += data; });
    socket.on('error', reject);
    socket.on('end', () => {
      try {
        const value = JSON.parse(response);
        if (value.ok) resolve(response);
        else reject(Object.assign(new Error(value.message), { stdout: response }));
      } catch (error) { reject(error); }
    });
  }));
}
