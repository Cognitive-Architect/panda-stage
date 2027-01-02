import { MessageChannelMain, type WebContents } from 'electron';
import { IPC_CHANNELS } from '../../shared/ipc/channels';
import { FLA_STATIC_SNAPSHOT_LIMITS } from '../../shared/fla-static-snapshot-api';
import type { FlaStaticTextRenderItem } from '../../shared/fla-static-text';
import type { StaticTextTile } from '../../shared/fla-static-text-canvas';

/** Only the isolated editor preload gets the one-use reply port. */
export function createActorTextPainter(getEditor: () => WebContents | undefined) {
  return async (texts: readonly FlaStaticTextRenderItem[]) => {
    const target = getEditor();
    if (!target || target.isDestroyed()) return;
    const { port1, port2 } = new MessageChannelMain();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<StaticTextTile[] | undefined>(resolve => {
        timeout = setTimeout(() => resolve(undefined), 1500);
        port1.once('close', () => resolve(undefined));
        port1.once('message', ({ data }) => {
          let remaining = FLA_STATIC_SNAPSHOT_LIMITS.maxSnapshotBytes;
          if (!Array.isArray(data) || data.length !== texts.length || !data.every(tile =>
            tile?.bounds && [tile.bounds.x, tile.bounds.y, tile.bounds.width, tile.bounds.height].every(Number.isFinite) &&
            tile.bounds.width > 0 && tile.bounds.height > 0 && typeof tile.dataUri === 'string' &&
            (remaining -= tile.dataUri.length) >= 0 && /^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]+=*$/u.test(tile.dataUri)))
            return resolve(undefined);
          resolve(data);
        });
        port1.start();
        target.postMessage(IPC_CHANNELS.ACTOR_STATIC_TEXT, texts, [port2]);
      });
    } finally {
      clearTimeout(timeout);
      port1.close();
    }
  };
}
