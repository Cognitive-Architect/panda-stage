import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { describe, expect, it, vi } from 'vitest';
import type { EvaluatedFlaGraphicVisual } from '../../src/domain';
import {
  fitActorFaceCalibration,
  mergeActorFaceCalibration,
  type ActorFaceCalibrationProfile,
} from '../../src/domain/services/actorFaceCalibration';
import { faceLabel, isFaceOccluder, nativeActionFaceFromVisual } from '../../src/domain/selectors/nativeActionFace';
import { createResvgFlaRasterizer } from '../../src/main/services/fla-resvg-rasterizer';
import { renderSvgPng } from '../../src/main/services/SafeImageConversionService';
import { buildSvgForRenderTarget } from '../../src/main/services/fla-static-snapshot-svg-builder';

function createUnfamiliarActorVisual(faceX: number, faceY: number, faceW: number, faceH: number): EvaluatedFlaGraphicVisual {
  const leaf = {
    id: 'node-face',
    type: 'opaque' as const,
    name: 'CharacterHead',
    opaqueKind: 'shape' as const,
    fallbackAssetId: 'asset-face-1',
    fallbackViewBox: { x: 0, y: 0, width: faceW, height: faceH },
    fallbackScope: 'subtree' as const,
    coveragePathData: [`M 0 0 L ${faceW} 0 L ${faceW} ${faceH} L 0 ${faceH} Z`],
    localTransform: { a: 1, b: 0, c: 0, d: 1, tx: faceX, ty: faceY },
  };
  return {
    assetId: 'asset-fla',
    frameAssetId: 'asset-fla',
    frameOrdinal: 0,
    canvas: { width: 400, height: 600 },
    anchor: { x: 0, y: 0 },
    frameViewport: { x: 0, y: 0, width: 400, height: 600 },
    frameOffset: { x: 0, y: 0 },
    resourceAssetIds: [],
    structureFrame: {
      ordinal: 0,
      layers: [{ name: '面部', nodes: [leaf] }],
    },
    layers: [
      {
        name: '面部',
        nodes: [
          {
            path: ['面部', 'node-face'],
            renderable: true,
            source: leaf,
            worldTransform: { a: 1, b: 0, c: 0, d: 1, tx: faceX, ty: faceY },
            opacity: 1,
            blendMode: 'normal',
            clipPaths: [],
            children: [],
          },
        ],
      },
    ],
  } as unknown as EvaluatedFlaGraphicVisual;
}

describe('#2708 windowless resvg rasterizer, linear gradient stroke lifting, and unfamiliar actor face calibration', () => {
  it('rasterizes standard vector SVGs via @resvg/resvg-wasm without invoking hidden Chromium fallback', async () => {
    const fallbackRasterize = vi.fn(async () => ({
      pngBytes: new Uint8Array([1, 2, 3]),
      width: 64,
      height: 64,
      pixelCount: 4096,
    }));
    const rasterizer = createResvgFlaRasterizer({ fallback: { rasterize: fallbackRasterize } });

    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64"><circle cx="32" cy="32" r="24" fill="#ff9900"/></svg>';
    const res = await rasterizer.rasterize({
      requestId: 'req-1',
      svg,
      width: 64,
      height: 64,
      pixelCount: 4096,
    });

    expect(fallbackRasterize).not.toHaveBeenCalled();
    expect(res.pngBytes.byteLength).toBeGreaterThan(32);
    // PNG magic header: 89 50 4E 47
    expect(Array.from(res.pngBytes.subarray(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);

    // Ordinary SVG import and FLA rendering share the process-wide WASM runtime.
    const dir = await mkdtemp(path.join(tmpdir(), 'panda-resvg-'));
    try {
      const source = path.join(dir, 'still.svg');
      const target = path.join(dir, 'still.png');
      await writeFile(source, svg);
      await expect(renderSvgPng(source, target, 64)).resolves.toEqual({ width: 64, height: 64 });
      expect(await readFile(target)).toEqual(Buffer.from(res.pngBytes));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }

    // SVG with <text> cleanly delegates to Chromium fallback (preserving font fidelity)
    const textSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64"><text x="4" y="32">Hi</text></svg>';
    await rasterizer.rasterize({
      requestId: 'req-2',
      svg: textSvg,
      width: 64,
      height: 64,
      pixelCount: 4096,
    });
    expect(fallbackRasterize).toHaveBeenCalledTimes(1);
  });

  it.runIf(process.platform === 'win32' && process.arch === 'x64')('falls back on a missing native renderer and keeps ordinary drawings on WASM (#2728)', async () => {
    const renderAsync = vi.fn().mockRejectedValue(new Error('missing binary'));
    vi.doMock('@resvg/resvg-js', () => ({ renderAsync }));
    const rasterizer = createResvgFlaRasterizer();
    const input = { svg: '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8"/></svg>',
      width: 8, height: 8, pixelCount: 64 };
    try {
      const plain = await rasterizer.rasterize({ ...input, requestId: 'plain' });
      expect(renderAsync).not.toHaveBeenCalled();
      const compact = await rasterizer.rasterize({ ...input, requestId: 'dense', actorFallback: true });
      expect(renderAsync).toHaveBeenCalledOnce();
      expect(compact).toEqual(plain);
    } finally {
      rasterizer.close();
      vi.doUnmock('@resvg/resvg-js');
    }
  });

  it('auto-fits an unfamiliar actor face & mouth from evaluated geometry without hardcoded pose names, and preserves manual calibration overrides', () => {
    expect(faceLabel('面部')).toBeGreaterThan(0);
    expect(isFaceOccluder('斗笠前檐')).toBe(true);

    const visual = createUnfamiliarActorVisual(120, 80, 140, 150);
    const located = nativeActionFaceFromVisual(visual, []);
    expect(located).toBeDefined();

    const fitted = fitActorFaceCalibration({
      visual,
      assets: [],
      poseKey: 'unfamiliar_scholar_idle',
    });
    expect(fitted).toBeDefined();
    expect(fitted!.scale).toBeGreaterThan(0.5);
    expect(fitted!.scale).toBeLessThan(2.5);
    // Face center should land near (120 + 70, 80 + 75) = (190, 155)
    expect(fitted!.centerX).toBeGreaterThan(150);
    expect(fitted!.centerX).toBeLessThan(230);
    expect(fitted!.centerY).toBeGreaterThan(115);
    expect(fitted!.centerY).toBeLessThan(195);
    expect(fitted!.anchorRect.width).toBeGreaterThan(60);
    expect(fitted!.mouthRestTransform.ty).toBeGreaterThan(fitted!.anchorRect.y);

    // Persisted manual calibration overrides win over auto-fit across save/reopen
    const savedProfile: ActorFaceCalibrationProfile = {
      version: 1,
      sourceFingerprint: 'sha-scholar',
      base: { offsetX: 6, offsetY: -4, scaleMultiplier: 1.08 },
      poseOverrides: {
        unfamiliar_scholar_idle: { offsetX: 12, offsetY: 3, scaleMultiplier: 1.12 },
      },
    };
    const merged = mergeActorFaceCalibration(fitted!, savedProfile, 'unfamiliar_scholar_idle');
    expect(merged.centerX).toBeCloseTo(fitted!.centerX + 12, 5);
    expect(merged.centerY).toBeCloseTo(fitted!.centerY + 3, 5);
    expect(merged.scale).toBeCloseTo(fitted!.scale * 1.12, 5);
  });

  it('reconstructs linear-gradient SolidStroke on arbitrary FLA shapes without hitting the 3-sample allowlist', async () => {
    const domDoc = `<?xml version="1.0" encoding="UTF-8"?>
<DOMDocument xmlns="http://ns.adobe.com/xfl/2008/" width="200" height="200" frameRate="24">
  <symbols><Include href="UnfamiliarProp.xml"/></symbols>
  <timelines><DOMTimeline name="Scene 1"><layers><DOMLayer name="L1"><frames><DOMFrame index="0" duration="1"><elements>
    <DOMSymbolInstance libraryItemName="UnfamiliarProp" symbolType="graphic"/>
  </elements></DOMFrame></frames></DOMLayer></layers></DOMTimeline></timelines>
</DOMDocument>`;
    const symbolXml = `<?xml version="1.0" encoding="UTF-8"?>
<DOMSymbolItem xmlns="http://ns.adobe.com/xfl/2008/" name="UnfamiliarProp" symbolType="graphic">
  <timeline><DOMTimeline name="UnfamiliarProp"><layers><DOMLayer name="StrokeLayer"><frames><DOMFrame index="0" duration="1"><elements>
    <DOMShape>
      <strokes>
        <StrokeStyle index="1">
          <SolidStroke weight="2.5" caps="round" joints="round">
            <fill>
              <LinearGradient>
                <matrix><Matrix a="0.06" d="0.06" tx="50" ty="50"/></matrix>
                <GradientEntry color="#336699" ratio="0"/>
                <GradientEntry color="#99CCFF" ratio="1"/>
              </LinearGradient>
            </fill>
          </SolidStroke>
        </StrokeStyle>
      </strokes>
      <edges><Edge strokeStyle="1" edges="!200 200|1800 200|1800 1800"/></edges>
    </DOMShape>
  </elements></DOMFrame></frames></DOMLayer></layers></DOMTimeline></timeline>
</DOMSymbolItem>`;
    const zip = new JSZip();
    zip.file('DOMDocument.xml', domDoc);
    zip.file('LIBRARY/UnfamiliarProp.xml', symbolXml);
    const flaBytes = new Uint8Array(await zip.generateAsync({ type: 'uint8array' }));
    const res = await buildSvgForRenderTarget(flaBytes, {
      kind: 'graphic-symbol',
      sourceLibraryItemName: 'UnfamiliarProp',
      userLabel: 'UnfamiliarProp',
      renderTargetId: 'rt-unfamiliar-grad',
      selectedFrameIndex: 0,
      frameCount: 1,
      compatibility: ['exact'],
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.svg).toContain('linearGradient');
  });
});
