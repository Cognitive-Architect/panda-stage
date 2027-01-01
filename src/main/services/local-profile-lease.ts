import { createHash } from 'node:crypto';
import { createServer } from 'node:net';

/**
 * Local OS ownership only; no commands or data pass through this address.
 * The kernel releases the address if the owner exits, including a crash.
 */
export async function claimLocalProfileLease(namespace: 'queue' | 'series-batch' | 'arsenal-owner' | 'project-save', key: string) {
  const name = 'panda-stage-' + namespace + '-' + createHash('sha256').update(key).digest('hex');
  const address = process.platform === 'win32' ? '\\\\.\\pipe\\' + name : '\0' + name;
  const server = createServer(socket => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(address, () => { server.unref(); resolve(); });
  });
  return () => new Promise<void>(resolve => { server.close(() => resolve()); });
}
