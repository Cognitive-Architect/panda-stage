// @vitest-environment happy-dom
import Konva from 'konva';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, onTestFinished, vi } from 'vitest';
import { ProjectSchema, ShotService, upsertMouthCueEventAtTime } from '../../src/domain';
import { ProductPreviewOverlay } from '../../src/renderer/shell/ProductPreviewOverlay';
import type { AssetCanvasImageReadResponse } from '../../src/shared/asset-canvas-image-api';
import { buildProject, IDS } from './domain/testProject';

it.each([950, 1050])('retains only the sequence subtitle at %i ms with a missing mouth and clears it on a seek to a missing shot', async initialTimeMs => {
  const base = new ShotService().create(buildProject(), { name: '前镜', durationMs: 1000 });
  const [listener, speaker] = base.shots;
  const sequenceId = crypto.randomUUID();
  const project = upsertMouthCueEventAtTime(ProjectSchema.parse({
    ...base, activeEditorialSequenceId: sequenceId,
    assets: base.assets.map(asset => ({ ...asset, sha256: 'a'.repeat(64) })),
    characters: base.characters.map(character => ({ ...character, mouthOpenAssetId: IDS.assetChar2 })),
    shots: [
      { ...listener, backgroundLayerId: null, layers: listener!.layers.filter(layer => layer.id === IDS.layerChar),
        dialogues: [{ id: crypto.randomUUID(), speakerType: 'narrator', text: '原镜字幕', startMs: 0, endMs: 500, subtitleStyleId: IDS.subtitle }] },
      { ...speaker, layers: [listener!.layers[0]], backgroundLayerId: IDS.layerBg },
    ],
    editorialSequences: [{ id: sequenceId, name: '作品', occurrences: [
      { id: crypto.randomUUID(), shotId: speaker!.id, sourceInMs: 0, sourceOutMs: 1000 },
      { id: crypto.randomUUID(), shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 800, transitionIn: { kind: 'dissolve', durationMs: 100 } },
    ], subtitleCues: [{ id: crypto.randomUUID(), text: '作品字幕', startMs: 850, endMs: 1250 }] }],
  }), IDS.shot, IDS.layerChar, 'open', 0);

  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', { assets: {
    async readCanvasImage({ assetId }: { assetId: string }): Promise<AssetCanvasImageReadResponse> {
      if (assetId === IDS.assetBg) return new Promise(() => {});
      if (assetId === IDS.assetChar2) return { ok: false, error: { code: 'ASSET_CANVAS_IMAGE_SOURCE_MISSING', message: '缺少口型', assetId } };
      return { ok: true, status: 'ready', assetId, mimeType: 'image/png', width: 1, height: 1, byteLength: 1, bytes: new Uint8Array([1]) };
    },
  } });
  vi.spyOn(HTMLImageElement.prototype, 'src', 'set').mockImplementation(function (this: HTMLImageElement) {
    queueMicrotask(() => this.dispatchEvent(new Event('load')));
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((() => new Proxy({
    measureText: () => ({ width: 0 }), getImageData: () => ({ data: new Uint8ClampedArray(4) }),
  }, { get: (target, prop) => Reflect.get(target, prop) ?? (() => undefined) })) as unknown as typeof HTMLCanvasElement.prototype.getContext);
  const mount = document.createElement('div');
  document.body.append(mount);
  const root = createRoot(mount);
  onTestFinished(async () => {
    await act(async () => root.unmount());
    mount.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  });
  const subtitles = () => Konva.stages.flatMap(stage => stage.find<Konva.Text>('.subtitle-text').map(node => node.text()));
  await act(async () => root.render(createElement(ProductPreviewOverlay, {
    projectRoot: '/preview', project, shotId: IDS.shot, initialRange: 'project', initialTimeMs, autoCameraEnabled: false,
    surfaceActive: true, onAutoCameraChange: vi.fn(), onHandoffReady: vi.fn(), onClose: vi.fn(),
  })));
  await act(async () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  expect(mount.querySelector('[data-testid="product-preview-mouth-degraded-warning"]')).toBeTruthy();
  expect(subtitles()).toEqual(['作品字幕']);
  await act(async () => mount.querySelector<HTMLButtonElement>('button[aria-label="首帧"]')!.click());
  expect(mount.querySelector('[data-preview-visual-state]')?.getAttribute('data-preview-visual-state')).toBe('loading');
  expect(subtitles()).toEqual([]);
});
