import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { deliveryMedia } from '../../src/main/services/delivery-media';
import { readDeliveryIdentity, sameTargetIdentity } from '../../src/main/services/ExportPreparationService';
import type { VideoProbeResult } from '../../src/shared/ffmpeg-types';

const probe: VideoProbeResult = { width: 640, height: 360, fps: 24, frameCount: 240, durationSeconds: 10,
  videoStartSeconds: 0, hasAudio: true, audioCodecName: 'aac', audioStartSeconds: 0,
  audioDurationSeconds: 10, audioSampleRate: 48000, audioChannels: 2, codecName: 'h264', pixelFormat: 'yuv420p',
  formatDurationSeconds: 10, raw: { private: 'discard' } };

it('only retains delivery metadata and flags audio skew without blocking a valid output', () => {
  expect(deliveryMedia(probe)).toMatchObject({ durationMs: 10000, frames: 240, warnings: [] });
  expect(deliveryMedia(probe)).not.toHaveProperty('raw');
  expect(deliveryMedia({ ...probe, audioStartSeconds: 0.3, audioDurationSeconds: 9.7 }))
    .toMatchObject({ audioOffsetMs: 300, audioLengthDeltaMs: -300, warnings: ['AUDIO_OFFSET', 'AUDIO_LENGTH'] });
  expect(deliveryMedia({ ...probe, hasAudio: false, audioCodecName: null, audioDurationSeconds: null }))
    .toMatchObject({ audio: null, warnings: [] });
  expect(deliveryMedia({ ...probe, durationSeconds: Number.NaN })).toBeUndefined();
});

it('detects a replaced master even when the path still exists', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'delivery-'));
  const file = path.join(dir, randomUUID() + '.mp4');
  try {
    await writeFile(file, 'one');
    const identity = await readDeliveryIdentity(file);
    expect(identity).not.toBeNull();
    expect(sameTargetIdentity(identity, await readDeliveryIdentity(file))).toBe(true);
    await writeFile(file, 'replacement');
    expect(sameTargetIdentity(identity, await readDeliveryIdentity(file))).toBe(false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
