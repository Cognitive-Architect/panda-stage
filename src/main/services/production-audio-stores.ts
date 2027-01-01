import type { DecodedStereoClip, PersistentAudioClipStore } from './audio-incremental-mix';
import type { PersistentAacSegmentStore } from './export-aac-segments';
import type { ProductionCacheManager } from './ProductionCacheManager';

/**
 * Strongly typed adapter connecting incremental decoded PCM clips and encoded AAC
 * soundtrack segments to the machine-wide ProductionCacheManager (#2721/#2722).
 */
export function createProductionAudioStores(cache: ProductionCacheManager): {
  readonly clips: PersistentAudioClipStore;
  readonly aacSegments: PersistentAacSegmentStore;
} {
  return {
    clips: {
      async get(key: string, isPreview = false): Promise<DecodedStereoClip | null> {
        const hit = await cache
          .get({
            key: `audio-clip:${key}`,
            projectId: 'machine-audio',
            authorizationScope: 'local-audio', isPreview,
            deliverySpecHash: 'pcm-f32le-48k-stereo',
            dependencyHash: key,
            pipelineVersion: 'audio-clip-v1',
          })
          .catch(() => undefined);
        if (!hit?.hit || hit.bytes.byteLength < 8) return null;
        const frameCount = hit.bytes.readUInt32LE(0);
        const payloadBytes = hit.bytes.byteLength - 4;
        if (payloadBytes !== frameCount * 8) return null;
        const copy = new ArrayBuffer(payloadBytes);
        new Uint8Array(copy).set(hit.bytes.subarray(4));
        return {
          sampleRate: 48_000,
          frameCount,
          stereo: new Float32Array(copy),
        };
      },
      async set(key: string, clip: DecodedStereoClip, isPreview = false): Promise<void> {
        const pcmBytes = new Uint8Array(
          clip.stereo.buffer,
          clip.stereo.byteOffset,
          clip.stereo.byteLength,
        );
        const packed = Buffer.allocUnsafe(4 + pcmBytes.byteLength);
        packed.writeUInt32LE(clip.frameCount, 0);
        packed.set(pcmBytes, 4);
        await cache
          .put(
            {
              key: `audio-clip:${key}`,
              category: 'audio-pcm',
              projectId: 'machine-audio',
              authorizationScope: 'local-audio', isPreview,
              deliverySpecHash: 'pcm-f32le-48k-stereo',
              dependencyHash: key,
              pipelineVersion: 'audio-clip-v1',
              recomputeCostMs: 400,
              allowCrossEpisodeReuse: true,
              extension: 'pcm',
            },
            packed,
          )
          .catch(() => undefined);
      },
    },
    aacSegments: {
      async get(key: string, isPreview = false): Promise<Buffer | undefined> {
        const hit = await cache
          .get({
            key: `aac-seg:${key}`,
            projectId: 'machine-audio',
            authorizationScope: 'local-audio', isPreview,
            deliverySpecHash: 'aac-m4a-48k',
            dependencyHash: key,
            pipelineVersion: 'aac-seg-v1',
          })
          .catch(() => undefined);
        return hit?.hit ? Buffer.from(hit.bytes) : undefined;
      },
      async set(key, bytes) {
        await this.setMany!([{ key, bytes }]);
      },
      async setMany(entries, isPreview = false) {
        await cache.putMany(entries.map(({ key, bytes }) => ({
          descriptor: {
            key: `aac-seg:${key}`, category: 'edition-mix', projectId: 'machine-audio',
            authorizationScope: 'local-audio', isPreview, deliverySpecHash: 'aac-m4a-48k',
            dependencyHash: key, pipelineVersion: 'aac-seg-v1', recomputeCostMs: 600,
            allowCrossEpisodeReuse: true, extension: 'm4a',
          },
          payload: bytes,
        }))).catch(() => undefined);
      },
    },
  };
}
