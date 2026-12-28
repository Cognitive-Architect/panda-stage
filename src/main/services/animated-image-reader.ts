import { MessageChannelMain, type WebContents } from 'electron';
import { open } from 'node:fs/promises';
import { AnimatedImageReply, type AnimatedImageFrame, type AnimatedImageInfo, type AnimatedImageRequest } from '../../shared/animated-image-api';
import { FLA_IMPORT_LIMITS } from '../../shared/fla-import-api';
import { FLA_FRAME_SEQUENCE_LIMITS } from '../../shared/fla-frame-sequence-api';
import { IPC_CHANNELS } from '../../shared/ipc/channels';
import { selectedSourceVersion, splitSelectedSourceVersion } from './selected-source-version';

type Input = Omit<AnimatedImageRequest, 'bytes'> & { file: string; version: string };
export type AnimatedImageReader = (input: Input, consume: (frame: AnimatedImageFrame) => Promise<void>,
  signal?: AbortSignal) => Promise<AnimatedImageInfo>;

async function readSelected(file: string, version: string, signal: AbortSignal) {
  const source = await open(file, 'r');
  try {
    const stat = await source.stat({ bigint: true });
    if (!stat.isFile() || selectedSourceVersion(stat) !== splitSelectedSourceVersion(version).metadata) {
      throw Error('动图已变化，请重新选择。');
    }
    if (stat.size > FLA_IMPORT_LIMITS.maxSourceBytes) throw Error('动图过大，请选择较小的文件。');
    return await source.readFile({ signal });
  } finally { await source.close(); }
}

export function createAnimatedImageReader(getTarget: () => WebContents | undefined): AnimatedImageReader {
  return async ({ file, version, ...request }, consume, parent) => {
    const limit = FLA_FRAME_SEQUENCE_LIMITS;
    const timeout = AbortSignal.timeout(request.mode === 'frames' ? limit.sequenceTimeoutMs : limit.perFrameTimeoutMs);
    const signal = parent ? AbortSignal.any([parent, timeout]) : timeout;
    const bytes = await readSelected(file, version, signal);
    const target = getTarget();
    if (!target || target.isDestroyed()) throw Error('动图预览暂时不可用。');
    signal.throwIfAborted();
    const { port1, port2 } = new MessageChannelMain();
    let total = 0;
    try {
      return await new Promise<AnimatedImageInfo>((resolve, reject) => {
        port1.on('message', event => {
          void (async () => {
            signal.throwIfAborted();
            const reply = AnimatedImageReply.parse(event.data);
            if (reply.kind === 'done') return resolve(reply.info);
            if (reply.kind === 'error') throw Error(reply.message);
            const frame = reply.frame;
            total += frame.png.byteLength;
            if (total > limit.MAX_SEQUENCE_ENCODED_BYTES) throw Error('动图内容过多，请缩短选段。');
            await consume(frame);
            port1.postMessage('next');
          })().catch(reject);
        });
        port1.once('close', () => reject(Error('动图预览已关闭。')));
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        port1.start();
        target.postMessage(IPC_CHANNELS.ARSENAL_ANIMATED_IMAGE, { ...request, bytes }, [port2]);
      });
    } finally {
      port1.postMessage('stop');
      port1.close();
    }
  };
}
