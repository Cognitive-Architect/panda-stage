// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProjectSchema, migrateProject, type ProjectAnimationDefinition } from '../../src/domain';
import * as previewGeometry from '../../src/renderer/features/assets/animationPreviewGeometry';
import { AnimationPreview } from '../../src/renderer/features/assets/AnimationLibraryPanel';
import * as flaRaster from '../../src/renderer/features/canvas/flaGraphicCanvasRenderer';
import { AnimationDefinitionDetails } from '../../src/renderer/features/assets/AnimationDefinitionDetails';
import { buildNativeBitmapOnlyProject } from '../helpers/nativeGraphicProject';
import exampleProject from '../../demo-project/project-v1.example.json';

const roots: Root[] = [];
const containers: HTMLDivElement[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    act(() => root.unmount());
  }
  for (const container of containers.splice(0)) {
    container.remove();
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function makeMultiFrameTextGraphic() {
  const base = migrateProject(exampleProject);
  const img = base.assets.find((a) => a.kind === 'image')!;
  const sha = 'c'.repeat(64);
  const frameDurationMs = 1000 / 12;
  const animId = '70000000-0000-4000-8000-000000000861';
  const project = ProjectSchema.parse({
    ...base,
    assets: base.assets.map((a) => (a.id === img.id ? { ...a, sha256: sha } : a)),
    animations: [
      {
        id: animId,
        kind: 'fla-graphic',
        name: 'Out-of-Canvas Static Text',
        source: {
          basename: 'text.fla',
          sha256: 'd'.repeat(64),
          renderTargetId: 'fla-render-target-text',
          targetKind: 'graphic-symbol',
          targetName: 'TextSym',
          startFrameIndex: 0,
          endFrameIndex: 1,
          sourceFps: 12,
          canvas: { width: 200, height: 100 },
          documentCanvas: { width: 1920, height: 1080 },
          anchor: { x: 0, y: 0 },
        },
        durationMs: 2 * frameDurationMs,
        frames: [0, 1].map((ordinal) => ({
          ordinal,
          sourceFrameIndex: ordinal,
          assetId: img.id,
          sha256: sha,
          sourceViewport: { x: 0, y: 0, width: 200, height: 100 },
          offset: { x: 0, y: 0 },
          startMs: ordinal * frameDurationMs,
          durationMs: frameDurationMs,
          createdBySequenceImport: false,
        })),
        structure: {
          version: 1,
          frames: [
            {
              ordinal: 0,
              layers: [
                {
                  name: 'TextLayer',
                  nodes: [
                    {
                      type: 'opaque',
                      id: 'txt-0',
                      opaqueKind: 'text',
                      drawOrder: 0,
                      localTransform: { a: 1, b: 0, c: 0, d: 1, tx: -30, ty: 10 },
                      fallbackAssetId: img.id,
                      fallbackScope: 'subtree',
                      fallbackViewBox: { x: 0, y: 0, width: 120, height: 40 },
                      editableText: {
                        left: 0,
                        width: 120,
                        height: 40,
                        runs: [
                          {
                            characters: 'Frame0Text',
                            alignment: 'left',
                            size: 24,
                            lineHeight: 28,
                            lineSpacing: 0,
                            letterSpacing: 0,
                            face: 'Arial',
                            fillColor: '#ffffff',
                            alpha: 1,
                            bold: false,
                            italic: false,
                          },
                        ],
                      },
                    },
                  ],
                },
              ],
            },
            {
              ordinal: 1,
              layers: [
                {
                  name: 'TextLayer',
                  nodes: [
                    {
                      type: 'opaque',
                      id: 'txt-1',
                      opaqueKind: 'text',
                      drawOrder: 0,
                      localTransform: { a: 1, b: 0, c: 0, d: 1, tx: 220, ty: 80 },
                      fallbackAssetId: img.id,
                      fallbackScope: 'subtree',
                      fallbackViewBox: { x: 0, y: 0, width: 140, height: 40 },
                      editableText: {
                        left: 0,
                        width: 140,
                        height: 40,
                        runs: [
                          {
                            characters: 'Frame1Text',
                            alignment: 'left',
                            size: 24,
                            lineHeight: 28,
                            lineSpacing: 0,
                            letterSpacing: 0,
                            face: 'Arial',
                            fillColor: '#ffffff',
                            alpha: 1,
                            bold: false,
                            italic: false,
                          },
                        ],
                      },
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
    ],
  });
  return {
    project,
    animation: project.animations[0] as Extract<ProjectAnimationDefinition, { kind: 'fla-graphic' }>,
  };
}

describe('Issue #1586 review fixes R01, R02, R04, R05, R06', () => {
  it('R04: measures multi-frame staticText exceeding canvas and prevents clipping in unmeasured fallback', () => {
    const { project, animation } = makeMultiFrameTextGraphic();
    const fakeMeasurer = (text: string, run: { size: number }) => ({
      width: text.length * run.size * 0.6,
      ascent: run.size * 0.8,
      descent: run.size * 0.2,
    });

    // With canvas measurer: gets exact fit-content envelope across both frames including negative tx=-30 and tx=220+width
    const measured = previewGeometry.resolveAnimationPreviewSessionViewport({
      animation,
      assets: project.assets,
      measureText: fakeMeasurer,
    });
    expect(measured.mode).toBe('fit-content');
    expect(measured.hasUnmeasuredNodes).toBe(false);
    expect(measured.viewport.x).toBeLessThanOrEqual(-30);
    expect(measured.viewport.x + measured.viewport.width).toBeGreaterThanOrEqual(340);
    expect(measured.viewport.y + measured.viewport.height).toBeGreaterThanOrEqual(110);

    // Without canvas measurer: verify containOverflow guarantees zero clipping inside [0%, 100%]
    const unmeasuredViewport = { x: 0, y: 0, width: 200, height: 100 };
    const extendedRaster = { x: -60, y: -20, width: 420, height: 180 };
    const placement = previewGeometry.computePreviewFramePlacement(
      extendedRaster,
      unmeasuredViewport,
      true,
    );
    const left = Number.parseFloat(placement.left);
    const top = Number.parseFloat(placement.top);
    const width = Number.parseFloat(placement.width);
    const height = Number.parseFloat(placement.height);
    expect(left).toBeGreaterThanOrEqual(-0.01);
    expect(top).toBeGreaterThanOrEqual(-0.01);
    expect(left + width).toBeLessThanOrEqual(100.01);
    expect(top + height).toBeLessThanOrEqual(100.01);
  });

  it('R01: seeks across structured rasters without recomputing the session viewport', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const { project, animation } = makeMultiFrameTextGraphic();
    const viewport = vi.spyOn(previewGeometry, 'resolveAnimationPreviewSessionViewport');
    const frameRects = [
      { x: -30, y: 10, width: 120, height: 40 },
      { x: 220, y: 80, width: 140, height: 40 },
    ];
    const rasterCanvas = document.createElement('canvas');
    vi.spyOn(rasterCanvas, 'toBlob').mockImplementation((callback) => {
      callback(new Blob(['frame'], { type: 'image/png' }));
    });
    const raster = vi.spyOn(flaRaster, 'renderFlaGraphicCanvas').mockImplementation((visual) => {
      const rect = frameRects[visual.frameOrdinal]!;
      return { canvas: rasterCanvas, rect, visibleRect: rect };
    });
    let urlIndex = 0;
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:frame-${++urlIndex}`);
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.stubGlobal('Image', class {
      complete = true;
      naturalWidth = 1;
    });
    vi.stubGlobal('pandaStage', {
      assets: {
        readCanvasImage: vi.fn().mockResolvedValue({
          ok: true,
          mimeType: 'image/png',
          bytes: new Uint8Array([137, 80, 78, 71]),
        }),
      },
    });

    const container = document.body.appendChild(document.createElement('div'));
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(createElement(AnimationPreview, {
        animation,
        project,
        projectRoot: 'D:/demo.pandastage',
        titleId: 'r01-title',
      }));
    });
    const stage = container.querySelector<HTMLElement>('[data-testid="animation-preview-stage"]')!;
    const canvas = stage.querySelector<HTMLElement>('[data-testid="animation-preview-canvas"]')!;
    const readFrame = () => {
      const image = canvas.querySelector('img')!;
      return { frame: stage.dataset.frameIndex, src: image.src, left: image.style.left };
    };
    const first = readFrame();
    const initialViewport = [canvas.style.width, canvas.style.height, canvas.style.aspectRatio];
    expect(first.frame).toBe('0');
    expect(first.left).not.toBe('');
    expect(viewport).toHaveBeenCalledTimes(1);

    const seek = container.querySelector<HTMLInputElement>('[data-testid="animation-preview-seek"]')!;
    const seekTo = async (index: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(seek, index);
        seek.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };

    await seekTo('1');
    const second = readFrame();
    expect(second.frame).toBe('1');
    expect(second.src).not.toBe(first.src);
    expect(Number.parseFloat(second.left)).toBeGreaterThan(Number.parseFloat(first.left));
    expect([canvas.style.width, canvas.style.height, canvas.style.aspectRatio]).toEqual(initialViewport);

    await seekTo('0');
    expect(readFrame()).toMatchObject({ frame: '0', left: first.left });
    expect(raster.mock.calls.map(([visual]) => visual.frameOrdinal)).toEqual([0, 1, 0]);
    expect(viewport).toHaveBeenCalledTimes(1);
  });

  it('R02 + R05 + R06: details preview stops audio, traps Tab focus, preserves draft, and guards native delete', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const { project, animationId } = buildNativeBitmapOnlyProject();
    const nativeAnim = project.animations.find((a) => a.id === animationId)!;

    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: vi.fn().mockReturnValue('blob:cover'),
      revokeObjectURL: vi.fn(),
    });
    Object.defineProperty(window, 'pandaStage', {
      configurable: true,
      value: {
        assets: {
          readCanvasImage: vi.fn().mockResolvedValue({
            ok: true,
            mimeType: 'image/png',
            bytes: new Uint8Array([137, 80, 78, 71]),
          }),
        },
      },
    });

    const onBeforeOpenPreview = vi.fn();
    const onDeleteNative = vi.fn().mockReturnValue({ ok: false, message: '原生元件仍被镜头引用，无法删除。' });
    const onClose = vi.fn();

    const container = document.createElement('div');
    document.body.appendChild(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        createElement(AnimationDefinitionDetails, {
          animation: nativeAnim,
          project,
          projectRoot: 'D:\\demo.pandastage',
          previewAvailable: true,
          onBeforeOpenPreview,
          onClose,
          onSaveMetadata: vi.fn(),
          onDeleteNative,
        }),
      );
      await Promise.resolve();
    });

    // Make draft dirty
    const nameInput = container.querySelector<HTMLInputElement>('[data-testid="asset-author-name"] input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(nameInput, '未保存草稿名称');
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(nameInput.value).toBe('未保存草稿名称');

    // R05: Opening preview from details calls onBeforeOpenPreview (stops shared audio)
    const previewBtn = container.querySelector<HTMLButtonElement>('[data-testid="animation-definition-preview"]')!;
    await act(async () => {
      previewBtn.click();
    });
    expect(onBeforeOpenPreview).toHaveBeenCalledTimes(1);
    const dialog = document.body.querySelector<HTMLElement>('[data-testid="animation-preview-dialog"]');
    expect(dialog).not.toBeNull();

    // R02: Shift+Tab on first focusable wraps to last focusable inside shared dialog
    const focusables = Array.from(dialog!.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled)'));
    expect(focusables.length).toBeGreaterThanOrEqual(2);
    focusables[0]!.focus();
    await act(async () => {
      dialog!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true }));
    });
    expect(document.activeElement).toBe(focusables[focusables.length - 1]);

    // Escape closes preview, preserves draft
    await act(async () => {
      dialog!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.body.querySelector('[data-testid="animation-preview-dialog"]')).toBeNull();
    expect(nameInput.value).toBe('未保存草稿名称');

    // R06: Native delete with dirty draft -> cancel confirm preserves draft & skips delete
    const deleteBtn = container.querySelector<HTMLButtonElement>('[data-testid="animation-details-delete-native"]')!;
    await act(async () => {
      deleteBtn.click();
    });
    const firstDialog = document.body.querySelector<HTMLElement>('[data-testid="confirm-dialog"]');
    expect(firstDialog?.textContent).toContain('确认放弃更改并删除此原生元件');
    expect(onDeleteNative).not.toHaveBeenCalled();
    await act(async () => {
      firstDialog!.querySelector<HTMLButtonElement>('[data-testid="confirm-dialog-cancel"]')!.click();
    });
    expect(onDeleteNative).not.toHaveBeenCalled();
    expect(nameInput.value).toBe('未保存草稿名称');

    // R06: Native delete confirmed, but reference protection fails -> preserves draft & shows error
    await act(async () => {
      deleteBtn.click();
    });
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-testid="confirm-dialog-confirm"]')!.click();
    });
    expect(onDeleteNative).toHaveBeenCalledWith(nativeAnim.id);
    expect(onClose).not.toHaveBeenCalled();
    expect(nameInput.value).toBe('未保存草稿名称');
    expect(container.querySelector('.asset-metadata-form-error')?.textContent).toContain('原生元件仍被镜头引用');
  });
});
