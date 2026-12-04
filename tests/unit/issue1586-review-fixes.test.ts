// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProjectSchema, migrateProject, type ProjectAnimationDefinition } from '../../src/domain';
import * as previewGeometry from '../../src/renderer/features/assets/animationPreviewGeometry';
import { AnimationPreview } from '../../src/renderer/features/assets/AnimationLibraryPanel';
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

  it('R01: does not recompute multi-frame session viewport when seeking between frames', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const base = migrateProject(exampleProject);
    const img = base.assets.find((a) => a.kind === 'image')!;
    const sha = 'e'.repeat(64);
    const frameDurationMs = 1000 / 12;
    const project = ProjectSchema.parse({
      ...base,
      assets: base.assets.map((a) => (a.id === img.id ? { ...a, sha256: sha } : a)),
      animations: [
        {
          id: '70000000-0000-4000-8000-000000000862',
          name: 'MultiFrame Seq',
          source: {
            basename: 'seq.fla',
            sha256: 'f'.repeat(64),
            renderTargetId: 'fla-render-target-seq-r01',
            targetKind: 'graphic-symbol',
            targetName: 'SeqR01',
            startFrameIndex: 0,
            endFrameIndex: 2,
            sourceFps: 12,
            canvas: { width: 400, height: 300 },
            documentCanvas: { width: 400, height: 300 },
            anchor: { x: 200, y: 150 },
          },
          durationMs: 3 * frameDurationMs,
          frames: [0, 1, 2].map((ordinal) => ({
            ordinal,
            sourceFrameIndex: ordinal,
            assetId: img.id,
            sha256: sha,
            sourceViewport: { x: 200, y: 150, width: 400, height: 300 },
            offset: { x: 0, y: 0 },
            startMs: ordinal * frameDurationMs,
            durationMs: frameDurationMs,
            createdBySequenceImport: true,
          })),
        },
      ],
    });

    const spy = vi.spyOn(previewGeometry, 'resolveAnimationPreviewSessionViewport');
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: vi.fn().mockReturnValue('blob:frame'),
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

    const container = document.createElement('div');
    document.body.appendChild(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        createElement(AnimationPreview, {
          animation: project.animations[0]!,
          project,
          projectRoot: 'D:\\demo.pandastage',
          titleId: 'r01-title',
        }),
      );
      await Promise.resolve();
    });
    expect(spy).toHaveBeenCalledTimes(1);

    // Seek to frame 1 and frame 2 -> session viewport MUST NOT recompute!
    const seek = container.querySelector<HTMLInputElement>('[data-testid="animation-preview-seek"]')!;
    for (const nextVal of ['1', '2', '0']) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(seek, nextVal);
        seek.dispatchEvent(new Event('change', { bubbles: true }));
        await Promise.resolve();
      });
    }
    expect(spy).toHaveBeenCalledTimes(1);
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
    const confirmSpy = vi.fn().mockReturnValue(false);
    Object.defineProperty(window, 'confirm', { configurable: true, value: confirmSpy });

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
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(onDeleteNative).not.toHaveBeenCalled();
    expect(nameInput.value).toBe('未保存草稿名称');

    // R06: Native delete confirmed, but reference protection fails -> preserves draft & shows error
    confirmSpy.mockReturnValue(true);
    await act(async () => {
      deleteBtn.click();
    });
    expect(onDeleteNative).toHaveBeenCalledWith(nativeAnim.id);
    expect(onClose).not.toHaveBeenCalled();
    expect(nameInput.value).toBe('未保存草稿名称');
    expect(container.querySelector('.asset-metadata-form-error')?.textContent).toContain('原生元件仍被镜头引用');
  });
});
