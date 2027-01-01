import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AdaptivePartsCharacter } from '../../src/domain';
import {
  classifyActorPoseBuckets,
  compileFlaShapeIrFromSvg,
  flaShapeIrToEditableRegions,
} from '../../src/domain/fla-shape-ir';
import { FlaStructureIRSchema } from '../../src/shared/fla-import-api';
import { preflightFlaBytesAsync } from '../../src/main/services/fla-import-preflight-service';
import { parseFlaStructureSinglePass } from '../../src/main/services/fla-single-pass-structure';
import { FlaImportService } from '../../src/main/services/FlaImportService';
import type { FlaParserWindowManager } from '../../src/main/windows/fla-parser-window-manager';
import { SharedExpressionLibraryCache } from '../../src/main/services/shared-expression-library';
import { createResvgFlaRasterizer } from '../../src/main/services/fla-resvg-rasterizer';
import { ProductionCacheManager } from '../../src/main/services/ProductionCacheManager';

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function buildSampleFlaBytes(options?: {
  readonly omitFrameRate?: boolean;
  readonly symbols?: ReadonlyArray<{ name: string; duration?: number; pathEdges?: string }>;
}): Promise<Uint8Array> {
  const zip = new JSZip();
  const symbols = options?.symbols ?? [{ name: 'HeroStand', duration: 60 }];
  const symbolIncludes = symbols.map((s) => `<Include href="${s.name}.xml"/>`).join('\n');
  const frameRateAttr = options?.omitFrameRate ? '' : ' frameRate="24"';
  zip.file(
    'DOMDocument.xml',
    `<?xml version="1.0" encoding="utf-8"?>
<DOMDocument xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns="http://ns.adobe.com/xfl/2008/"
  creatorInfo="Adobe Animate" versionInfo="Saved by Animate Windows 23.0"
  width="1280" height="720"${frameRateAttr} backgroundColor="#112233">
  <media>
    <DOMBitmapItem name="face.png" href="face.png" frameRight="2000" frameBottom="2000"/>
    <DOMSoundItem name="voice.wav" href="voice.wav" format="48kHz 16bit Stereo"/>
  </media>
  <symbols>
    ${symbolIncludes}
  </symbols>
  <timelines>
    <DOMTimeline name="Scene 1">
      <layers>
        <DOMLayer name="ActorLayer">
          <frames>
            <DOMFrame index="0" duration="1">
              <elements>
                <DOMSymbolInstance libraryItemName="${symbols[0]!.name}" symbolType="graphic" loop="single frame"/>
              </elements>
            </DOMFrame>
          </frames>
        </DOMLayer>
      </layers>
    </DOMTimeline>
  </timelines>
</DOMDocument>`,
  );

  for (const sym of symbols) {
    const dur = sym.duration ?? 1;
    const edges = sym.pathEdges ?? '!0 0|1000 0|1000 1000|0 1000|0 0';
    zip.file(
      `LIBRARY/${sym.name}.xml`,
      `<?xml version="1.0" encoding="utf-8"?>
<DOMSymbolItem xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns="http://ns.adobe.com/xfl/2008/"
  name="${sym.name}" symbolType="graphic">
  <timeline>
    <DOMTimeline name="${sym.name}">
      <layers>
        <DOMLayer name="脸">
          <frames>
            <DOMFrame index="0" duration="${dur}">
              <elements>
                <DOMShape>
                  <fills><FillStyle index="1"><SolidColor color="#FFDDCC"/></FillStyle></fills>
                  <edges><Edge fillStyle1="1" edges="${edges}"/></edges>
                </DOMShape>
              </elements>
            </DOMFrame>
          </frames>
        </DOMLayer>
      </layers>
    </DOMTimeline>
  </timeline>
</DOMSymbolItem>`,
    );
  }
  return Uint8Array.from(await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' }));
}

async function buildExpressionLibraryFla(comment = ''): Promise<Uint8Array> {
  const zip = new JSZip();
  const makeShape = (color: string, x0: number, y0: number, x1: number, y1: number) => `
    <DOMShape>
      <fills><FillStyle index="1"><SolidColor color="${color}"/></FillStyle></fills>
      <edges><Edge fillStyle1="1" edges="!${x0 * 20} ${y0 * 20}|${x1 * 20} ${y0 * 20}|${x1 * 20} ${y1 * 20}|${x0 * 20} ${y1 * 20}|${x0 * 20} ${y0 * 20}"/></edges>
    </DOMShape>`;

  // Build '开心' with 8 distinct shapes on frame 0 and 5 shapes on frame 3, and '狡猾' with 4 shapes on frame 3
  const happyFrame0Shapes = Array.from({ length: 8 }, (_, i) =>
    makeShape(i >= 3 ? '#cc2222' : '#222222', 10 + i * 5, 10 + i * 5, 30 + i * 5, 25 + i * 5),
  ).join('\n');
  const happyFrame3Shapes = Array.from({ length: 5 }, (_, i) =>
    makeShape(i >= 3 ? '#aa1111' : '#111111', 12 + i * 5, 12 + i * 5, 28 + i * 5, 24 + i * 5),
  ).join('\n');
  const slyFrame3Shapes = Array.from({ length: 4 }, (_, i) =>
    makeShape(i < 2 ? '#990000' : '#333333', 10 + i * 6, 10 + i * 6, 26 + i * 6, 22 + i * 6),
  ).join('\n');

  zip.file(
    'DOMDocument.xml',
    `<DOMDocument xmlns="http://ns.adobe.com/xfl/2008/" width="200" height="200" frameRate="24">${comment}
      <symbols>
        <Include href="开心.xml"/>
        <Include href="狡猾.xml"/>
      </symbols>
      <timelines><DOMTimeline name="Scene 1"><layers><DOMLayer name="L1"><frames><DOMFrame index="0" duration="1"><elements/></DOMFrame></frames></DOMLayer></layers></DOMTimeline></timelines>
    </DOMDocument>`,
  );
  zip.file(
    'LIBRARY/开心.xml',
    `<DOMSymbolItem xmlns="http://ns.adobe.com/xfl/2008/" name="开心" symbolType="graphic">
      <timeline><DOMTimeline name="开心"><layers><DOMLayer name="L1"><frames>
        <DOMFrame index="0" duration="3"><elements>${happyFrame0Shapes}</elements></DOMFrame>
        <DOMFrame index="3" duration="3"><elements>${happyFrame3Shapes}</elements></DOMFrame>
      </frames></DOMLayer></layers></DOMTimeline></timeline>
    </DOMSymbolItem>`,
  );
  zip.file(
    'LIBRARY/狡猾.xml',
    `<DOMSymbolItem xmlns="http://ns.adobe.com/xfl/2008/" name="狡猾" symbolType="graphic">
      <timeline><DOMTimeline name="狡猾"><layers><DOMLayer name="L1"><frames>
        <DOMFrame index="0" duration="3"><elements/></DOMFrame>
        <DOMFrame index="3" duration="3"><elements>${slyFrame3Shapes}</elements></DOMFrame>
      </frames></DOMLayer></layers></DOMTimeline></timeline>
    </DOMSymbolItem>`,
  );
  return Uint8Array.from(await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' }));
}

describe('#2728: single-pass FLA parsing, compact FlaShapeIR, pose layering & shared expression cache', () => {
  it('parses FLA structure in a single Main pass without booting FlaParserWindowManager and handles omitted Animate 24fps', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'panda-fla-single-pass-'));
    tempDirs.push(dir);
    const bytes = await buildSampleFlaBytes({ omitFrameRate: true });
    const flaPath = path.join(dir, 'hero.fla');
    await writeFile(flaPath, bytes);

    const preflight = await preflightFlaBytesAsync({ bytes, basename: 'hero.fla', sourcePath: flaPath }, new AbortController().signal);
    const ir = await parseFlaStructureSinglePass(preflight, new AbortController().signal);
    const validated = FlaStructureIRSchema.parse(ir);
    expect(validated.document.width).toBe(1280);
    expect(validated.document.height).toBe(720);
    expect(validated.document.frameRate).toBe(24);
    expect(validated.document.backgroundColor).toBe('#112233');
    expect(validated.symbolTimelines?.map((s) => s.name)).toEqual(['HeroStand']);
    expect(validated.symbolTimelines?.[0]?.totalFrames).toBe(60);
    expect(validated.media.length).toBe(1);
    expect(validated.sounds?.length).toBe(1);

    // FlaImportService with singlePassStructure enabled MUST NOT invoke FlaParserWindowManager.inspect!
    const fakeWindowManager = {
      inspect: vi.fn(async () => { throw new Error('Hidden parser window should not be booted for structure!'); }),
      cancel: vi.fn(),
      dispose: vi.fn(),
    } as unknown as FlaParserWindowManager;
    const service = new FlaImportService(fakeWindowManager, { singlePassStructure: true });
    const res = await service.inspectSource(flaPath, 'req-sp-1');
    expect(res.ok).toBe(true);
    expect(fakeWindowManager.inspect).not.toHaveBeenCalled();
    if (res.ok) {
      expect(res.ir.symbolTimelines?.[0]?.name).toBe('HeroStand');
      service.releaseSession(res.sessionId);
    }
  });

  it('compiles compact FlaShapeIR with editable vector regions and classifies unfamiliar actor poses into back/dynamic/front buckets', () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 80" width="120" height="80">' +
      '<path d="M 10 10 L 90 10 L 90 70 L 10 70 Z" fill="#ffddcc" stroke="#221100" stroke-width="2"/>' +
      '<path d="M 30 30 L 60 30 L 45 50 Z" fill="#cc3333"/>' +
      '</svg>';
    const ir = compileFlaShapeIrFromSvg(svg);
    expect(ir).toBeDefined();
    expect(ir!.viewBox).toEqual({ x: 0, y: 0, width: 120, height: 80 });
    expect(ir!.regions.length).toBe(2);
    expect(ir!.coveragePathData.length).toBe(2);
    const editable = flaShapeIrToEditableRegions(ir!);
    expect(editable.length).toBe(2);
    expect(editable[0]!.fill.kind).toBe('solid');
    expect(editable[0]!.strokes.length).toBe(1);

    // Unfamiliar actor with body, hair-back, head, mouth, front-hat occluder, and raised hand
    const parts: AdaptivePartsCharacter['parts'] = [
      { partId: 'p-hair-back', displayName: '后发', drawOrder: 0, visible: true },
      { partId: 'p-body', displayName: '躯干', drawOrder: 1, visible: true },
      { partId: 'p-face', displayName: '面部', drawOrder: 2, visible: true },
      { partId: 'p-mouth', displayName: '嘴', drawOrder: 3, visible: true },
      { partId: 'p-hand', displayName: '抬手', drawOrder: 4, visible: true },
      { partId: 'p-hat', displayName: '斗笠前檐', drawOrder: 5, visible: true },
    ] as unknown as AdaptivePartsCharacter['parts'];

    const buckets = classifyActorPoseBuckets(parts, { facePartId: 'p-face', mouthPartId: 'p-mouth' });
    expect(buckets.backStatic.map((p) => p.partId)).toEqual(['p-hair-back', 'p-body']);
    expect(buckets.dynamic.map((p) => p.partId)).toEqual(['p-face', 'p-mouth', 'p-hand']);
    expect(buckets.frontOccluders.map((p) => p.partId)).toEqual(['p-hat']);
  });

  it('parses shared expression library FLA once across multiple actors without booting hidden parser window and invalidates on file change', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'panda-expr-lib-'));
    tempDirs.push(dir);
    const libPath = path.join(dir, 'expr.fla');
    await writeFile(libPath, await buildExpressionLibraryFla());

    const cacheDir = path.join(dir, 'prod-cache');
    const prodCache = new ProductionCacheManager({ rootDir: cacheDir, allowTempDirForTests: true });
    const rasterizer = createResvgFlaRasterizer({
      fallback: {
        rasterize: async () => { throw new Error('Should rasterize via resvg'); },
      },
    });
    const exprCache = new SharedExpressionLibraryCache();

    const first = await exprCache.loadCoreExpressions({
      faceLibraryPath: libPath,
      rasterizer,
      productionCache: prodCache,
      cacheOwner: 'owner-1',
    });
    expect(Object.keys(first.images).sort()).toEqual(['开心', '张口', '狡猾', '闭口']);
    expect(exprCache.getStats().archiveParses).toBe(1);
    expect(exprCache.getStats().memoryHits).toBe(0);

    // Second and third actors reuse parsed library & PNGs in memory with 0 additional archive parses!
    const second = await exprCache.loadCoreExpressions({
      faceLibraryPath: libPath,
      rasterizer,
      productionCache: prodCache,
      cacheOwner: 'owner-1',
    });
    expect(second.images['张口']!.sha256).toBe(first.images['张口']!.sha256);
    expect(exprCache.getStats().archiveParses).toBe(1);
    expect(exprCache.getStats().memoryHits).toBe(1);

    // Modifying the source library invalidates cleanly (new SHA-256 -> fresh parse)
    await writeFile(libPath, await buildExpressionLibraryFla('<!-- v2 -->'));
    const third = await exprCache.loadCoreExpressions({
      faceLibraryPath: libPath,
      rasterizer,
      productionCache: prodCache,
      cacheOwner: 'owner-1',
    });
    expect(third.sourceSha256).not.toBe(first.sourceSha256);
    expect(exprCache.getStats().archiveParses).toBe(2);
  });

  it('rejects transformed/non-path SVGs in compileFlaShapeIrFromSvg and classifies omitted MovieClip placements + ActionScript in single-pass structure', async () => {
    expect(
      compileFlaShapeIrFromSvg('<svg viewBox="0 0 100 100"><g transform="scale(2)"><path d="M0 0L10 10Z"/></g></svg>'),
    ).toBeUndefined();
    expect(
      compileFlaShapeIrFromSvg('<svg viewBox="0 0 100 100"><rect x="0" y="0" width="10" height="10"/></svg>'),
    ).toBeUndefined();

    const zip = new JSZip();
    zip.file(
      'DOMDocument.xml',
      `<DOMDocument width="100" height="100">
        <symbols><Include href="ClipA.xml"/></symbols>
        <timelines><DOMTimeline name="Scene 1"><layers><DOMLayer name="L1"><frames>
          <DOMFrame index="0" duration="1"><Actionscript><script>stop();</script></Actionscript><elements>
            <DOMSymbolInstance libraryItemName="ClipA"/>
          </elements></DOMFrame>
        </frames></DOMLayer></layers></DOMTimeline></timelines>
      </DOMDocument>`,
    );
    zip.file(
      'LIBRARY/ClipA.xml',
      `<DOMSymbolItem name="ClipA"><timeline><DOMTimeline name="ClipA"><layers><DOMLayer name="L1"><frames>
        <DOMFrame index="0" duration="1"><elements/></DOMFrame>
      </frames></DOMLayer></layers></DOMTimeline></timeline></DOMSymbolItem>`,
    );
    const bytes = Uint8Array.from(await zip.generateAsync({ type: 'uint8array' }));
    const preflight = await preflightFlaBytesAsync({ bytes, basename: 'mc.fla', sourcePath: 'mc.fla' }, new AbortController().signal);
    const ir = await parseFlaStructureSinglePass(preflight, new AbortController().signal);
    expect(ir.timelines[0]?.layers[0]?.frames[0]?.symbolInstances?.[0]?.symbolType).toBe('movieclip');
    expect(ir.compatibility.some((c) => c.feature === 'actionscript' && c.status === 'unsupported')).toBe(true);
  });
});
