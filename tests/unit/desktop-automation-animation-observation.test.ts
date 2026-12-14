import { afterEach, expect, it, vi } from 'vitest';
import { readDesktopAnimationFrame } from '../../src/renderer/shell/desktopAutomationAssetImage';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { buildNativeBitmapOnlyProject, UNUSED_MEDIA_ASSET_ID } from '../helpers/nativeGraphicProject';
import { IDS } from './domain/testProject';

const render = vi.hoisted(() => vi.fn());
vi.mock('../../src/renderer/features/canvas/flaGraphicCanvasRenderer', () => ({ renderFlaGraphicCanvas: render }));

const token = 'ca010000-0000-4000-8000-000000000001';
const projectRoot = 'C:/tmp/graphic-visual.pandastage';

function setup(frameIndex = 0) {
  const { project, animationId } = buildNativeBitmapOnlyProject();
  editorProjectStore.open(projectRoot, project);
  const request = DesktopAutomationRendererRequestSchema.parse({
    requestId: token, sessionId: token, deadlineMs: Date.now() + 5000, appVersion: '0.1.0',
    command: { name: 'animation.frame.read', animationId, frameIndex,
      session: { sessionId: token, projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId() } },
  });
  if (request.command.name !== 'animation.frame.read') throw new Error('Unexpected command');
  return { project, animationId, request, command: request.command };
}

afterEach(() => {
  editorProjectStore.clear();
  vi.unstubAllGlobals();
  render.mockReset();
});

it('evaluates the native Graphic and resolves its exact image dependencies without opening or changing the stage', async () => {
  const { project, animationId, request, command } = setup();
  const previousShot = shotStore.getCurrentShotId();
  const previousSelection = selectionStore.getSelectedLayerId();
  shotStore.select(project.shots[0]!.id);
  selectionStore.select(IDS.layerAsset);
  const snapshot = editorProjectStore.getSnapshot();
  const read = vi.fn(async ({ assetId }: { assetId: string }) => ({
    ok: true as const, status: 'ready' as const, assetId, mimeType: 'image/png' as const,
    width: 40, height: 30, bytes: Uint8Array.of(4, 5), byteLength: 2,
  }));
  // Exercise the real evaluator and asset reads. Stub only the DOM image decode and Canvas encode.
  vi.stubGlobal('Image', class { complete = true; naturalWidth = 40; });
  render.mockReturnValue({
    canvas: { width: 48, height: 36, toBlob: (receive: (blob: Blob) => void) => receive(new Blob([Uint8Array.of(1, 2, 3)])) },
    rect: { x: 0, y: 0, width: 48, height: 36 },
  });
  try {
    expect(await readDesktopAnimationFrame(request, command, { readCanvasImage: read })).toMatchObject({
      ok: true, data: { animationId, frameIndex: 0, frameOrdinal: 0, renderKind: 'native-graphic',
        width: 48, height: 36, mimeType: 'image/png', bytesBase64: 'AQID' },
    });
    expect(read).toHaveBeenCalledWith({ projectRoot, assetId: UNUSED_MEDIA_ASSET_ID,
      sha256: project.assets.find(asset => asset.id === UNUSED_MEDIA_ASSET_ID)?.sha256 });
    expect(render).toHaveBeenCalledWith(expect.objectContaining({ resourceAssetIds: [UNUSED_MEDIA_ASSET_ID] }),
      expect.any(Map));
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    expect(shotStore.getCurrentShotId()).toBe(project.shots[0]!.id);
    expect(selectionStore.getSelectedLayerId()).toBe(IDS.layerAsset);
  } finally {
    if (previousShot) shotStore.select(previousShot);
    if (previousSelection) selectionStore.select(previousSelection);
    else selectionStore.clear();
  }
});

it('does not return a partial image if the required Graphic bitmap cannot be read', async () => {
  const { request, command } = setup();
  const read = vi.fn(async () => ({ ok: false as const, error: { code: 'ASSET_CANVAS_IMAGE_ASSET_NOT_FOUND' as const, message: 'Missing', assetId: UNUSED_MEDIA_ASSET_ID } }));
  expect(await readDesktopAnimationFrame(request, command, { readCanvasImage: read })).toMatchObject({
    ok: false, code: 'COMMAND_FAILED', message: expect.stringContaining('required Graphic image'),
  });
  expect(render).not.toHaveBeenCalled();
});

it('rejects unavailable frame indices rather than silently clamping to another frame', async () => {
  const { request, command } = setup(999);
  const readCanvasImage = vi.fn();
  expect(await readDesktopAnimationFrame(request, command, { readCanvasImage })).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
  expect(readCanvasImage).not.toHaveBeenCalled();
});
