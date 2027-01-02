// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { CanvasImageResourceSession } from '../../src/renderer/features/canvas/canvasImageResources';
import { ProductPreviewImageSession } from '../../src/renderer/shell/productPreviewImages';
import { StageImageResourceSession } from '../../src/renderer/stage/stageImageResourceSession';
import { buildProject, IDS } from './domain/testProject';

it('shares only live authorized originals between Canvas and Previews, even while decoding', async () => {
  const project = buildProject(), assetId = IDS.assetChar, sha256 = 'b'.repeat(64);
  const asset = project.assets.find(row => row.id === assetId)!;
  asset.sha256 = sha256;
  const readCanvasImage = vi.fn(async () => ({ ok: true, status: 'ready', assetId, mimeType: 'image/png',
    width: 1, height: 1, byteLength: 1, bytes: new Uint8Array([1]) }));
  vi.stubGlobal('pandaStage', { assets: { readCanvasImage } });
  const images: HTMLImageElement[] = [];
  vi.spyOn(HTMLImageElement.prototype, 'src', 'set').mockImplementation(function (this: HTMLImageElement, url) {
    if (url) images.push(this);
  });
  const canvas = new CanvasImageResourceSession();
  const sessions: { dispose(): void }[] = [canvas];
  const open = async (root: string) => {
    const preview = new ProductPreviewImageSession(), stage = new StageImageResourceSession();
    sessions.push(preview, stage);
    const result = await preview.prepare(root, project, [assetId]);
    stage.reconcile([{ id: 'face', assetId, projectId: project.id, sourceUrl: result!.urls[assetId]!, sha256 }], () => {});
    return { preview, stage };
  };
  try {
    canvas.reconcile({ contextKey: 'current', projectId: project.id, projectRoot: '/one', assets: [asset] }, () => {});
    await vi.waitFor(() => expect(images.length).toBe(1));
    images[0]!.dispatchEvent(new Event('load'));
    const first = await open('/one');
    expect(first.stage.getSnapshot().images.get('face')).toBe(images[0]);
    canvas.dispose();
    expect(first.stage.getSnapshot().ready).toBe(true);
    const other = await open('/two');
    const sibling = await open('/two');
    expect(readCanvasImage).toHaveBeenCalledTimes(4);
    expect(images).toHaveLength(2);
    other.preview.dispose();
    other.stage.dispose();
    images[1]!.dispatchEvent(new Event('load'));
    expect(sibling.stage.getSnapshot().images.get('face')).toBe(images[1]);
    expect(sibling.stage.getDiagnostics().imageCreations).toBe(0);
    sibling.stage.dispose();
    const reopened = await open('/two');
    expect(reopened.stage.getSnapshot().ready).toBe(false);
    expect(images).toHaveLength(3);
    images[2]!.dispatchEvent(new Event('error'));
    expect(reopened.stage.getSnapshot().failures[0]?.reason).toBe('decode');
  } finally {
    sessions.forEach(session => session.dispose());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
