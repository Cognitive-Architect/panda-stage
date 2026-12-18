import { expect, it, vi } from 'vitest';
import { createRetainedProductPreviewAudioSource } from '../../src/renderer/shell/productPreviewAudio';
import type { AssetPreviewAudioReadRequest, AssetPreviewAudioReadResponse } from '../../src/shared/asset-preview-audio-api';

it('routes newly selected live audio through the formal reader, but never falls back from old or unknown media', async () => {
  const historical = crypto.randomUUID();
  const unavailable = crypto.randomUUID();
  const liveId = crypto.randomUUID();
  const unlisted = crypto.randomUUID();
  const request = (assetId: string): AssetPreviewAudioReadRequest => ({ projectRoot: '/project', assetId, sha256: 'a'.repeat(64) });
  const readHistorical = vi.fn(async ({ assetId }: AssetPreviewAudioReadRequest): Promise<AssetPreviewAudioReadResponse> =>
    assetId === unavailable
      ? { ok: false, error: { code: 'ASSET_PREVIEW_AUDIO_ASSET_NOT_FOUND', assetId, message: 'Archived bytes missing' } }
      : { ok: true, status: 'ready', assetId, mimeType: 'audio/wav', byteLength: 1, bytes: new Uint8Array([4]) });
  const readAudio = vi.fn(async ({ assetId }: AssetPreviewAudioReadRequest): Promise<AssetPreviewAudioReadResponse> =>
    ({ ok: true, status: 'ready', assetId, mimeType: 'audio/wav', byteLength: 1, bytes: new Uint8Array([8]) }));
  const getAudioInfo = vi.fn(async () => null);
  const source = createRetainedProductPreviewAudioSource({
    historicalAudioIds: new Set([historical, unavailable]), liveAudioIds: new Set([liveId, unavailable]),
    readHistorical, live: { getAudioInfo, readAudio },
  });
  expect(await source.readAudio(request(historical))).toMatchObject({ ok: true, bytes: new Uint8Array([4]) });
  expect(await source.readAudio(request(unavailable))).toMatchObject({ ok: false });
  expect(await source.readAudio(request(unlisted))).toMatchObject({ ok: false });
  expect(await source.readAudio(request(liveId))).toMatchObject({ ok: true, bytes: new Uint8Array([8]) });
  await source.getAudioInfo(request(historical));
  await source.getAudioInfo(request(unavailable));
  await source.getAudioInfo(request(unlisted));
  await source.getAudioInfo(request(liveId));
  expect(readHistorical.mock.calls).toEqual([[request(historical)], [request(unavailable)]]);
  expect(readAudio.mock.calls).toEqual([[request(liveId)]]);
  expect(getAudioInfo.mock.calls).toEqual([[request(liveId)]]);
});
