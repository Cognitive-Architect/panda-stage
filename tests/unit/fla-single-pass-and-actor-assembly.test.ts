import { FLA_STATIC_TEXT_PLACEHOLDER_BASE64 } from '../../src/shared/fla-static-text';
import { ActorPosePreviewRequired, FlaGraphicInstanceCommitService } from '../../src/main/services/FlaGraphicInstanceCommitService';
import { stableReceiptJson } from '../../src/domain/scene/stable-receipt-json';
import { ProjectFileSystemService } from '../../src/main/services/ProjectFileSystemService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { evaluateFlaGraphicVisual, isFlaGraphicDefinition } from '../../src/domain';
import { stableRenderTargetId } from '../../src/main/services/fla-static-snapshot-svg-builder';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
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
import { FLA_IMPORT_LIMITS } from '../../src/shared/fla-import-limits';
import * as sourceReader from '../../src/main/services/fla-import-preflight-service';
import { preflightFlaBytesAsync } from '../../src/main/services/fla-import-preflight-service';
import { parseFlaStructureSinglePass } from '../../src/main/services/fla-single-pass-structure';
import { FlaImportService } from '../../src/main/services/FlaImportService';
import { FlaPartPreviewService } from '../../src/main/services/FlaPartPreviewService';
import { FlaStaticSnapshotRenderSession } from '../../src/main/services/fla-static-snapshot-render-session';
import { assembleT01Actor, episodePosePlan } from '../../src/main/services/EpisodeCastService';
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
    expect(validated.source.parser).toEqual({ package: 'saxes', entrypoint: 'parseFlaStructureSinglePass' });
    expect(validated.compatibility).toContainEqual(expect.objectContaining({ feature: 'single-pass-structure', status: 'degraded' }));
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
    for (const invalid of ['M0 0 Z 1', 'M0 0 L4', 'M0 0 A1 2 3', 'M0 0 @']) {
      expect(compileFlaShapeIrFromSvg('<svg><path d="' + invalid + '"/></svg>')).toBeUndefined();
    }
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
    expect(Object.keys(first.images).sort()).toEqual(['开心', '狡猾']);
    expect(Object.keys(first.mouthPoses).sort()).toEqual(['张口', '闭口']);
    expect(exprCache.getStats().archiveParses).toBe(1);
    expect(exprCache.getStats().memoryHits).toBe(0);

    // Second and third actors reuse parsed library & PNGs in memory with 0 additional archive parses!
    const second = await exprCache.loadCoreExpressions({
      faceLibraryPath: libPath,
      rasterizer,
      productionCache: prodCache,
      cacheOwner: 'owner-1',
    });
    expect(second.mouthPoses['张口']!.sha256).toBe(first.mouthPoses['张口']!.sha256);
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

  it('limits the actor session to the selected poses and their nested dependencies', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'panda-pose-'));
    tempDirs.push(dir);
    const source = path.join(dir, 'poses.fla');
    const zip = await JSZip.loadAsync(await buildSampleFlaBytes({
      symbols: [{ name: 'stand' }, { name: 'arm' }, { name: 'unrelated' }],
    }));
    const root = await zip.file('LIBRARY/stand.xml')!.async('string');
    zip.file('LIBRARY/stand.xml', root.replace('<elements>', '<elements><DOMSymbolInstance libraryItemName="arm" symbolType="graphic"/>'));
    await writeFile(source, await zip.generateAsync({ type: 'uint8array' }));
    const service = new FlaImportService({ cancel: vi.fn() } as unknown as FlaParserWindowManager);
    const inspection = await service.inspectSource(source, 'pose', undefined, undefined, undefined,
      { singlePassStructure: true, actorSymbols: ['stand'] });
    if (!inspection.ok) throw Error(inspection.error.message);
    expect(inspection.ir.symbolTimelines?.map(item => item.name)).toEqual(['stand', 'arm']);
    expect([...(service.getSession(inspection.sessionId)?.actorSource?.xml.keys() ?? [])])
      .toEqual(['DOMDocument.xml', 'LIBRARY/stand.xml', 'LIBRARY/arm.xml']);
    service.releaseSession(inspection.sessionId);
    zip.file('LIBRARY/stand.xml', root.replace('<elements>', '<elements><DOMBitmapInstance libraryItemName="gone.png"/>'));
    const preflight = await preflightFlaBytesAsync({ bytes: await zip.generateAsync({ type: 'uint8array' }), basename: 'poses.fla' });
    await expect(parseFlaStructureSinglePass(preflight)).rejects.toThrow('Unresolved bitmap');
  });

  it('recovers either expression library in memory and separates a new symbol by geometry in either path order', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'panda-mouth-'));
    tempDirs.push(dir);
    const file = path.join(dir, 'unknown.fla');
    const zip = new JSZip();
    const shape = (color: string, edges: string) => '<DOMShape><fills><FillStyle index="1"><SolidColor color="' +
      color + '"/></FillStyle></fills><edges><Edge fillStyle1="1" edges="' + edges + '"/></edges></DOMShape>';
    const eyes = shape('#222222', '!0 0|2000 0|2000 600|0 600|0 0');
    const nose = shape('#777777', '!850 1200|1150 1200|1150 1420|850 1420|850 1200');
    const jaw = shape('#AAAAAA', '!800 2020|1200 2020|1200 2100|800 2100|800 2020');
    const open = shape('#CC0000', '!400 1500|1600 1500|1600 1900|400 1900|400 1500');
    const closed = shape('#000000', '!400 1650|1600 1650|1600 1730|400 1730|400 1650');
    zip.file('DOMDocument.xml', '<DOMDocument><symbols><Include href="Smile.xml"/></symbols></DOMDocument>');
    zip.file('LIBRARY/Smile.xml', '<DOMSymbolItem name="Smile" symbolType="graphic"><timeline><DOMTimeline name="Smile">' +
      '<layers><DOMLayer name="L"><frames><DOMFrame index="0" duration="5"><elements>' + closed + jaw + eyes + nose +
      '</elements></DOMFrame><DOMFrame index="5"><elements>' + eyes + nose + open + jaw +
      '</elements></DOMFrame></frames></DOMLayer></layers></DOMTimeline></timeline></DOMSymbolItem>');
    const bytes = await zip.generateAsync({ type: 'nodebuffer' });
    const size = bytes.length - 22 + 12;
    bytes.writeUInt32LE(bytes.readUInt32LE(size) + 54, size);
    await writeFile(file, bytes);
    const rasterizer = createResvgFlaRasterizer();
    const spy = vi.spyOn(rasterizer, 'rasterize');
    const cache = new SharedExpressionLibraryCache();
    const core = await cache.loadCoreExpressions({ faceLibraryPath: file, rasterizer });
    expect(core.sourceSha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(core.missing).toEqual([]);
    const [brows, rest, opened] = spy.mock.calls.map(([call]) => call.svg);
    expect(rest).toContain('#000000');
    expect(opened).toContain('#CC0000');
    for (const svg of [rest, opened]) expect(svg).not.toMatch(/#777777|#AAAAAA/u);
    expect(brows).toContain('#777777');
    expect(brows).not.toContain('#CC0000');
    const extra = await new SharedExpressionLibraryCache().loadExtraExpressions({
      extraFaceLibraryPath: file, names: ['Smile', 'missing'], rasterizer,
    });
    expect(extra.images.Smile?.sha256).toBe(core.images.Smile?.sha256);
    expect(extra.missing).toEqual(['missing']);
    expect(await readFile(file)).toEqual(bytes);
    const xml = await zip.file('LIBRARY/Smile.xml')!.async('string');
    const middle = shape('#880000', '!400 1550|1600 1550|1600 1850|400 1850|400 1550');
    zip.file('LIBRARY/Smile.xml', xml.replace('duration="5"', 'duration="4"')
      .replace('<DOMFrame index="5">', '<DOMFrame index="4"><elements>' + eyes + nose + middle + '</elements></DOMFrame><DOMFrame index="5">'));
    await writeFile(file, await zip.generateAsync({ type: 'nodebuffer' }));
    const multi = await cache.loadCoreExpressions({ faceLibraryPath: file, rasterizer });
    expect(new Set(Object.values(multi.mouthPoses).map(entry => entry.sha256)).size).toBe(3);
    const triple = await zip.file('LIBRARY/Smile.xml')!.async('string');
    zip.file('DOMDocument.xml', '<DOMDocument><symbols><Include href="Smile.xml"/><Include href="Other.xml"/></symbols></DOMDocument>');
    zip.file('LIBRARY/Smile.xml', xml);
    zip.file('LIBRARY/Other.xml', triple.replaceAll('Smile', 'Other'));
    await writeFile(file, await zip.generateAsync({ type: 'nodebuffer' }));
    const later = await cache.loadCoreExpressions({ faceLibraryPath: file, rasterizer, names: ['Smile'] });
    expect(later.mouthPoses['大张口']?.sha256).toBe(multi.mouthPoses['大张口']!.sha256);
    expect(Object.keys(later.images)).toEqual(['Smile']);
    // Move the only three-state candidate behind repeated layered poses each time.
    for (const count of [8, 9, 10, 12]) {
      zip.remove('LIBRARY/Other.xml');
      const twins = Array.from({ length: count }, (_, i) => 'Alpha' + i);
      const alternating = Array.from({ length: 8 }, (_, i) => '<DOMFrame index="' + i +
        '"><elements>' + eyes + nose + (i % 2 ? open : closed) + jaw + '</elements></DOMFrame>').join('');
      for (const name of twins) zip.file('LIBRARY/' + name + '.xml',
        xml.replace(/<frames>.*?<\/frames>/u, '<frames>' + alternating + '</frames>')
          .replace('</layers>', '<DOMLayer name="Held"><frames><DOMFrame index="0" duration="8"><elements>' +
            eyes + '</elements></DOMFrame></frames></DOMLayer></layers>').replaceAll('Smile', name));
      zip.file('LIBRARY/Other.xml', triple.replaceAll('Smile', 'Other'));
      zip.file('DOMDocument.xml', '<DOMDocument><symbols>' + ['Smile', ...twins, 'Other'].map(
        name => '<Include href="' + name + '.xml"/>').join('') + '</symbols></DOMDocument>');
      await writeFile(file, await zip.generateAsync({ type: 'nodebuffer' }));
      const lateCandidate = await new SharedExpressionLibraryCache().loadCoreExpressions({ faceLibraryPath: file, rasterizer, names: ['Smile'] });
      for (const pose of ['闭口', '张口', '大张口'] as const)
        expect(lateCandidate.mouthPoses[pose]?.sha256).toBe(multi.mouthPoses[pose]!.sha256);
      expect(Object.keys(lateCandidate.images)).toEqual(['Smile']);
      for (const name of twins) zip.remove('LIBRARY/' + name + '.xml');
    }
    zip.remove('LIBRARY/Other.xml');
    zip.file('DOMDocument.xml', '<DOMDocument><symbols><Include href="Smile.xml"/></symbols></DOMDocument>');
    zip.file('LIBRARY/Smile.xml', xml.replace(/<frames>.*?<\/frames>/u, '<frames>' +
      Array.from({ length: 20 }, (_, i) => '<DOMFrame index="' + i + '"><elements>' + eyes + nose +
        (i === 11 ? open : closed) + jaw + '</elements></DOMFrame>').join('') + '</frames>'));
    await writeFile(file, await zip.generateAsync({ type: 'nodebuffer' }));
    const fleeting = await cache.loadCoreExpressions({ faceLibraryPath: file, rasterizer });
    expect(fleeting.mouthPoses['张口']?.sha256).toBe(core.mouthPoses['张口']!.sha256);
    zip.file('LIBRARY/Smile.xml', xml.replace(open, closed).replace('#222222', '#991100'));
    await writeFile(file, await zip.generateAsync({ type: 'nodebuffer' }));
    expect(Object.keys((await cache.loadCoreExpressions({ faceLibraryPath: file, rasterizer })).mouthPoses)).toEqual(['闭口']);
    zip.file('LIBRARY/Smile.xml', xml.replace(/<DOMFrame index="5">.*?<\/DOMFrame>/u, ''));
    await writeFile(file, await zip.generateAsync({ type: 'nodebuffer' }));
    const single = await cache.loadCoreExpressions({ faceLibraryPath: file, rasterizer });
    expect(Object.keys(single.mouthPoses)).toEqual(['闭口']);
    bytes.writeUInt32LE(bytes.readUInt32LE(size) + 1, size);
    await writeFile(file, bytes);
    await expect(cache.loadCoreExpressions({ faceLibraryPath: file, rasterizer })).rejects.toMatchObject({ code: 'MALFORMED_ARCHIVE' });
  });

  it.each([2, 3, 4, 60])('keeps a looping child on a %i frame actor timeline even after a static opening', async count => {
    const dir = await mkdtemp(path.join(tmpdir(), 'panda-animate-'));
    tempDirs.push(dir);
    const sourcePath = path.join(dir, 'source.fla');
    const zip = await JSZip.loadAsync(await buildSampleFlaBytes({ symbols: [{ name: 'pose' }, { name: 'child' }] }));
    const xml = await zip.file('LIBRARY/pose.xml')!.async('string');
    const child = await zip.file('LIBRARY/child.xml')!.async('string');
    const frame = xml.match(/<DOMFrame\b[\s\S]+?<\/DOMFrame>/u)![0];
    const start = count === 4 ? 1 : 0;
    zip.file('LIBRARY/pose.xml', xml.replace(frame, (start ? frame : '') + '<DOMFrame index="' + start +
      '" duration="' + (count - start) + '"><elements><DOMSymbolInstance libraryItemName="child" symbolType="graphic" loop="loop"/></elements></DOMFrame>'));
    zip.file('LIBRARY/child.xml', child.replace(frame, ['#FF0000', '#00AA00', '#0000FF'].map((color, i) =>
      frame.replace('#FFDDCC', color).replace('index="0"', 'index="' + i + '"')).join('')));
    const textRequests: string[] = [];
    let snapshotRequests = 0;
    if (count === 2) {
      const source = await zip.file('LIBRARY/pose.xml')!.async('string');
      zip.file('LIBRARY/pose.xml', source.replace('</layers>',
        '<DOMLayer name="Sign"><frames><DOMFrame index="0" duration="2"><elements>' +
        '<DOMStaticText width="100" height="30"><textRuns><DOMTextRun><characters>Hi</characters>' +
        '<textAttrs><DOMTextAttrs size="18" fillColor="#111111"/></textAttrs></DOMTextRun></textRuns></DOMStaticText>' +
        '</elements></DOMFrame></frames></DOMLayer></layers>'));
    }
    if (count === 3) {
      const source = await zip.file('LIBRARY/pose.xml')!.async('string');
      const text = (label: string, size: number) => '<DOMStaticText width="100" height="30"><textRuns>' +
        '<DOMTextRun><characters>' + label + '</characters><textAttrs><DOMTextAttrs size="' + size +
        '" fillColor="#111111"/></textAttrs></DOMTextRun></textRuns></DOMStaticText>';
      zip.file('LIBRARY/pose.xml', source.replace('</layers>', '<DOMLayer name="Signs"><frames>' +
        [18, 24, 18].map((size, i) => '<DOMFrame index="' + i + '"><elements>' + text('First', size) + text('Second', 14) +
          '</elements></DOMFrame>').join('') + '</frames></DOMLayer></layers>'));
    }
    await writeFile(sourcePath, await zip.generateAsync({ type: 'uint8array' }));
    const rasterizer = createResvgFlaRasterizer(count <= 3 ? { fallback: { async rasterize(input) {
      snapshotRequests++;
      if (input.returnResolvedSvg) textRequests.push(input.svg);
      const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR/0AAAAASUVORK5CYII=';
      const resolvedSvg = input.svg.replaceAll(FLA_STATIC_TEXT_PLACEHOLDER_BASE64, png);
      return { ...await createResvgFlaRasterizer().rasterize({ requestId: input.requestId, svg: resolvedSvg,
        width: input.width, height: input.height, pixelCount: input.pixelCount }), resolvedSvg };
    } } } : {});
    const flaImportService = new FlaImportService({ cancel: vi.fn() } as unknown as FlaParserWindowManager);
    const renderSession = new FlaStaticSnapshotRenderSession({ rasterizer, sourceLookup: { getSource(sessionId) {
      const session = flaImportService.getSession(sessionId);
      return session?.sourceBytes ? { ...session, bytes: session.sourceBytes, sha256: session.ir.source.sha256,
        basename: session.ir.source.basename, media: session.ir.media } : null;
    } } });
    const tileBatches: number[] = [];
    const part = new FlaPartPreviewService({ flaImportService, rasterizer, renderSession,
      paintActorText: async items => {
        if (count !== 3) return undefined;
        tileBatches.push(items.length);
        return items.map(() => ({ bounds: { x: 0, y: 0, width: 100, height: 30 },
          dataUri: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR/0AAAAASUVORK5CYII=' }));
      } });
    try {
      const inspected = await flaImportService.inspectSource(sourcePath, crypto.randomUUID(), undefined, undefined, undefined,
        { singlePassStructure: true, actorSymbols: ['pose'] });
      if (!inspected.ok) throw Error(inspected.error.message);
      const { sessionId } = inspected;
      const preview = await part.preview({ format: 'fla-part-preview', version: 1, requestId: crypto.randomUUID(),
        sessionId, generation: 1, purpose: 'graphic-instance', target: {
          renderTargetId: stableRenderTargetId(flaImportService.getSession(sessionId)!.sourceBytes!, 'scene\u0000timeline\u00000'), selectedFrameIndex: 0 } });
      if (!preview.ok) throw Error(preview.error.message);
      if (preview.capability !== 'GRAPHIC_INSTANCES_READY') throw Error('Expected actor preview');
      const unitId = part.getPlan(preview.planId, sessionId, 1)!.units.find(u => u.sourceSymbolId === 'pose')!.unitId;
      const build = () => part.buildGraphicDefinitionFrameBatch({ sessionId, planId: preview.planId, generation: 1,
        poseIdentity: preview.poseIdentity, unitId }, { sampleSingleHeldFrameZero: true });
      const result = await build();
      if (!result.ok) throw Error(result.message);
      expect(result.batch.frames).toHaveLength(count);
      for (const [index, exposure] of result.batch.frames.slice(start).entries()) {
        const color = ['#FF0000', '#00AA00', '#0000FF'][index % 3]!;
        expect(exposure.svg.toUpperCase()).toContain('FILL="' + color + '"');
      }
      expect(result.batch.structure?.frames).toHaveLength(count);
      if (count === 3) {
        expect(flaImportService.parserWindowRequests).toBe(0);
        expect(rasterizer.snapshotWindowRequests).toBe(snapshotRequests);
        expect(tileBatches).toEqual([2, 2]);
        expect(textRequests.filter(svg => /#FF0000|#00AA00|#0000FF/iu.test(svg))).toHaveLength(0);
        for (const frame of result.batch.frames) {
          expect(frame.svg.match(/<image id="fla-text-/gu)).toHaveLength(2);
          expect(frame.svg).not.toContain(FLA_STATIC_TEXT_PLACEHOLDER_BASE64);
        }
      }
      if (count === 2) {
        expect(flaImportService.parserWindowRequests).toBe(0);
        expect(rasterizer.snapshotWindowRequests).toBe(snapshotRequests);
        expect(textRequests.filter(svg => /#FF0000|#00AA00/iu.test(svg))).toHaveLength(1);
        expect(result.batch.frames.every(frame => !frame.svg.includes(FLA_STATIC_TEXT_PLACEHOLDER_BASE64))).toBe(true);
        const service = new ProjectService();
        const doc = await service.create(path.join(dir, 'text.pandastage'), { name: '文字' });
        const commit = new FlaGraphicInstanceCommitService({
          projectService: service, partPreviewService: part, getCurrentProjectSnapshot: () => null,
        });
        const staged = await service.transact(doc.projectRoot, transaction => commit.stageActorPose(
          transaction, doc.project, { sessionId, planId: preview.planId, generation: 1,
            poseIdentity: preview.poseIdentity, unitId }, {}));
        expect(staged.frameSvgBytes).toBe(0);
        expect(staged.writtenFallbacks.text).toBe(1);
        expect(staged.project.animations[0]!.frames).toMatchObject([{ drawMode: 'local-fallback' }, { drawMode: 'local-fallback' }]);
      }
      if (count === 60) {
        // Simulate an exhausted aggregate node budget after the first pose.
        const service = new ProjectService();
        const doc = await service.create(path.join(dir, 'pending.pandastage'), { name: '待确认' });
        const commit = new FlaGraphicInstanceCommitService({
          projectService: service, partPreviewService: part, getCurrentProjectSnapshot: () => null,
        });
        const tree = result.batch.structure!;
        vi.spyOn(part, 'buildGraphicDefinitionFrameBatch').mockResolvedValueOnce({ ok: true,
          batch: { ...result.batch, structure: { ...tree, frames: tree.frames.slice(0, 1) } } });
        const error: unknown = await service.transact(doc.projectRoot, transaction => commit.stageActorPose(
          transaction, doc.project, { sessionId, planId: preview.planId, generation: 1,
            poseIdentity: preview.poseIdentity, unitId }, {})).catch((cause: unknown) => cause);
        if (!(error instanceof ActorPosePreviewRequired)) throw Error('Missing director preview');
        expect(error.preview).toMatchObject({ symbol: 'pose', frameIndex: 1, frameCount: 60,
          sourceSha256: inspected.ir.source.sha256 });
        expect((await service.openReadOnly(doc.projectRoot)).project.animations).toHaveLength(0);
        // Inject three independent fallback causes at the tail of the real
        // batch. A held cell must also retain its own frame asset.
        const frames = tree.frames.map(frame => {
          if (frame.ordinal < 56) return frame;
          if (frame.ordinal === 57) return { ...frame, holdFromOrdinal: 56, layers: [] };
          const layer = frame.layers[0]!;
          const { id, drawOrder, localTransform } = layer.nodes[0]!;
          const node = frame.ordinal === 58
            ? { id, drawOrder, localTransform, type: 'bitmap' as const, bitmapRef: 'missing.png' }
            : { id, drawOrder, localTransform, type: 'opaque' as const, opaqueKind: 'shape' as const,
              ...(frame.ordinal === 56 && { clipPaths: [{ shapes: [] }] }) };
          return { ...frame, layers: [{ ...layer, nodes: [node] }] };
        });
        vi.mocked(part.buildGraphicDefinitionFrameBatch).mockResolvedValueOnce({ ok: true,
          batch: { ...result.batch, structure: { ...tree, frames } } });
        const staged = await service.transact(doc.projectRoot, transaction => commit.stageActorPose(
          transaction, doc.project, { sessionId, planId: preview.planId, generation: 1,
            poseIdentity: preview.poseIdentity, unitId }, {}));
        const bytes = (i: number) => Buffer.byteLength(result.batch.frames[i]!.svg);
        expect(staged.frameFallbacks).toEqual({
          'missing-mask': { frames: 2, bytes: bytes(56) + bytes(57) },
          'missing-bitmap': { frames: 1, bytes: bytes(58) },
          'non-isolated': { frames: 1, bytes: bytes(59) },
        });
        expect(staged.frameSvgBytes).toBe(bytes(56) + bytes(57) + bytes(58) + bytes(59));
        for (const frame of staged.project.animations[0]!.frames.slice(56))
          expect(frame).toMatchObject({ drawMode: 'cropped', assetId: expect.any(String) });
        flaImportService.releaseSession(sessionId);
        const fresh = await flaImportService.inspectSource(sourcePath, crypto.randomUUID(), undefined, undefined, undefined,
          { singlePassStructure: true, actorSymbols: ['pose'] });
        if (!fresh.ok) throw Error(fresh.error.message);
        const catalog = await renderSession.catalog(fresh.sessionId, { directoryFor: { search: 'pose', offset: 0 } });
        if (!catalog.ok) throw Error(catalog.message);
        const target = catalog.directory?.items.find(item => item.target.renderTargetId === error.preview.candidateId)?.target;
        if (!target) throw Error('Preview target no longer available');
        const rendered = await renderSession.preview({ format: 'fla-static-snapshot-preview', version: 1,
          requestId: crypto.randomUUID(), sessionId: fresh.sessionId, target: { ...target, selectedFrameIndex: error.preview.frameIndex } });
        if (!rendered.ok) throw Error(rendered.error.message);
        expect(rendered.sha256).toMatch(/^[a-f0-9]{64}$/u);
      }
      if (count === 4) {
        // Scale the budget to this fixture instead of inflating a 256 MiB actor.
        const original = FLA_IMPORT_LIMITS.maxSourceBytes;
        try {
          Object.assign(FLA_IMPORT_LIMITS, { maxSourceBytes: Math.min(...result.batch.frames.map(f => f.byteLength)) * count - 1 });
          const compact = await build();
          if (!compact.ok) throw Error(compact.message);
          expect(compact.batch.structure?.frames).toHaveLength(count);
          expect(compact.batch.frames).toHaveLength(count);
          expect(new Set(compact.batch.frames.map(f => f.sha256)).size).toBe(count);
          for (const frame of compact.batch.frames) {
            expect(frame.svg).toContain('data:image/png;base64,');
            const source = result.batch.frames[frame.ordinal]!;
            expect([frame.width, frame.height, frame.sourceViewport]).toEqual([source.width, source.height, source.sourceViewport]);
          }
          const spy = vi.spyOn(rasterizer, 'rasterize').mockRejectedValueOnce(Error('optional raster unavailable'));
          const mixed = await build();
          spy.mockRestore();
          if (!mixed.ok) throw Error(mixed.message);
          expect(mixed.batch.frames[0]!.sha256).toBe(result.batch.frames[0]!.sha256);
          expect(mixed.batch.frames[1]!.svg).toContain('data:image/png;base64,');
        } finally { Object.assign(FLA_IMPORT_LIMITS, { maxSourceBytes: original }); }
      }
    } finally { part.close(); }
  });

  it('allows a still-only role to fall back to its splittable basis without requiring an unused pose', () => {
    const sheet = { shots: [{ id: '1', title: '1', text: 'A', speaker: 'A',
      voice: { rate: 0, pitch: 0 }, pauseMs: 0, background: 'day', camera: [],
      actors: [{ role: 'A', pose: 'front', overlay: 'still', x: 0, floor: 100, height: 50 }] }] };
    const row = { name: '演员', role: 'A', sourcePath: 'source.fla', poses: { front: 'pose', rear: 'turn' } };
    expect(episodePosePlan(sheet, row)).toEqual({ poses: { rear: 'turn', front: 'pose' }, optionalBasisOnly: true });
    expect(episodePosePlan(sheet, { ...row, referencePose: 'front' }).poses).toEqual({ front: 'pose' });
  });

  it('uses the scoped archive for real actor commits, keeping held frames and honoring the requested library binding across aliases', async () => {
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-actor-')));
    tempDirs.push(dir);
    const sourcePath = path.join(dir, 'source.fla'), faceLibraryPath = path.join(dir, 'face.fla');
    const zip = await JSZip.loadAsync(await buildSampleFlaBytes({ symbols: [{ name: 'pose', duration: 2 }, { name: 'turn' },
      { name: 'two' }, { name: 'three' }, { name: 'four' }] }));
    const scene = await zip.file('DOMDocument.xml')!.async('string');
    zip.file('DOMDocument.xml', scene.replace('</elements>', '<DOMSymbolInstance libraryItemName="turn" symbolType="graphic" loop="single frame"/></elements>'));
    const xml = await zip.file('LIBRARY/pose.xml')!.async('string');
    const face = xml.match(/<DOMLayer\b[\s\S]+?<\/DOMLayer>/u)![0];
    zip.file('LIBRARY/pose.xml', xml.replace(face, face.replace('脸', '抬手') + face + face.replace('脸', '身体')));
    await writeFile(sourcePath, await zip.generateAsync({ type: 'uint8array' }));
    await writeFile(faceLibraryPath, await buildExpressionLibraryFla());
    const rasterizer = createResvgFlaRasterizer();
    const flaImportService = new FlaImportService({ cancel: vi.fn() } as unknown as FlaParserWindowManager);
    const renderSession = new FlaStaticSnapshotRenderSession({ rasterizer, sourceLookup: { getSource(sessionId) {
      const session = flaImportService.getSession(sessionId);
      return session?.sourceBytes ? { ...session, bytes: session.sourceBytes, sha256: session.ir.source.sha256,
        basename: session.ir.source.basename, media: session.ir.media } : null;
    } } });
    const forks = [flaImportService.forkActorSession(), flaImportService.forkActorSession()];
    try {
      const inspections = await Promise.all(forks.map(service => service.inspectSource(sourcePath,
        crypto.randomUUID(), undefined, undefined, undefined, { singlePassStructure: true, actorSymbols: ['pose'] })));
      expect(inspections.map(row => row.ok)).toEqual([true, true]);
    } finally { for (const service of forks) service.close(); }
    // Model an expensive first pose without sleeping through the plan lifetime.
    const partPreviewService = new FlaPartPreviewService({ flaImportService, rasterizer, renderSession,
      now: () => new Date(Date.now() - 179_000) });
    const previews = vi.spyOn(partPreviewService, 'preview');
    const expressionLibraryCache = new SharedExpressionLibraryCache();
    const extraFaceLibraryPath = path.join(dir, 'extra.fla');
    const extra = await JSZip.loadAsync(await buildExpressionLibraryFla());
    extra.file('LIBRARY/张口.xml', (await extra.file('LIBRARY/开心.xml')!.async('string')).replaceAll('开心', '张口'));
    extra.file('LIBRARY/不屑.xml', (await extra.file('LIBRARY/开心.xml')!.async('string')).replaceAll('开心', '不屑'));
    await writeFile(extraFaceLibraryPath, await extra.generateAsync({ type: 'uint8array' }));
    const bindings = new Set<string>(), expressionAssets = new Set<string>();
    for (const alias of ['sis_stand', 'unfamiliar', 'backFirst']) {
      const writes = vi.spyOn(ProjectFileSystemService.prototype, 'writeProjectFileAtomically');
      try {
      const actor = await assembleT01Actor({ sourcePath, faceLibraryPath, rasterizer, flaImportService, partPreviewService,
        name: '陌生演员', deferPublication: alias === 'unfamiliar', ...(alias === 'backFirst' ? { poses: { rear: 'turn', front: 'pose' } } :
          episodePosePlan({ shots: [alias, 'alternate'].map(pose => ({ id: pose, title: pose, text: 'A', speaker: 'A',
            voice: { rate: 0, pitch: 0 }, pauseMs: 0, background: 'day', camera: [],
            actors: [{ role: 'A', pose, x: 0, floor: 100, height: 50, ...(alias === 'unfamiliar' && { overlay: 'still' }) },
              { role: 'A', pose: 'unused', overlay: 'substitute', x: 0, floor: 100, height: 50 }] })) },
          { name: '陌生演员', role: 'A', sourcePath, poses: { [alias]: 'pose', unused: 'missing', alternate: 'turn' } })),
        ...(alias === 'backFirst' && { poseViews: { rear: 'back' as const, front: 'front' as const },
          calibrationProfile: { version: 1 as const, poseOverrides: { front: { offsetX: 4, offsetY: 0, scaleMultiplier: 1 } } } }),
        projectRoot: path.join(dir, alias + '.pandastage'),
        expressionLibraryCache, extraFaceLibraryPath, expressionNames: ['f_smug', '张口'] });
      if (alias === 'unfamiliar') {
        expect((await new ProjectService().openReadOnly(actor.projectRoot)).project.characters).toHaveLength(0);
        const published = await new ProjectService().publishEpisode(dir, { ...actor.project, name: '正式演员' },
          actor.projectRoot, normalized => createHash('sha256').update(stableReceiptJson(normalized)).digest('hex'), actor.assertPrepared);
        const reopened = await new ProjectService().openReadOnly(published.projectRoot);
        expect(await readFile(path.join(published.projectRoot, 'episode-receipt.json'), 'utf8')).toBe(
          createHash('sha256').update(stableReceiptJson(reopened.project)).digest('hex'));
        actor.projectRoot = published.projectRoot;
      }
      expect(writes.mock.calls.filter(([, json]) => JSON.parse(json).characters?.length === 1)).toHaveLength(1);
      expect(previews.mock.calls.map(([request]) => (request as { generation: number }).generation)).toEqual([1, 2]);
      previews.mockClear();
      expect(actor.project.animations).toHaveLength(2);
      expect(actor.revision).toBe(1);
      expect(actor.expressionIds.f_smug).toBeTruthy();
      expect(actor.expressionIds['张口']).toBeTruthy();
      const character = actor.project.characters[0]!;
      if (character.mode !== 'adaptive-parts') throw Error('Expected layered actor');
      const open = character.mouthPoseSet!.poses.find(p => p.name === '张口')!;
      const eyes = character.expressions!.find(p => p.name === '张口')!;
      bindings.add(eyes.id);
      if (!eyes.assetId) throw Error('Expected expression image');
      expressionAssets.add(eyes.assetId);
      expect(open.source).not.toMatchObject({ assetId: eyes.assetId });
      expect(character.parts.some(p => p.visualSource?.kind === 'fla-graphic' && p.visualSource.regionVector)).toBe(true);
      expect(actor.mouthPartId).toBeTruthy();
      if (alias === 'backFirst') {
        expect(character.actions?.map(a => a.name)).toEqual(['rear', 'front']);
        expect(character.actions?.[0]).toMatchObject({ preserveOriginalFace: true });
        expect(character.faceCalibration?.installedPose).toBe('front');
        expect(actor.receipt.poseLayers?.rear).toBe('original');
        expect(actor.receipt.referencePose).toBe('front');
      } else expect(actor.project.animations[0]?.frames).toHaveLength(2);
      expect(actor.receipt.inspection).toMatchObject({ parser: 'saxes', symbolCount: 2, fallback: false });
      expect(actor.receipt.windowsCreated).toEqual({ parser: 0, snapshot: 0 });
      expect(actor.receipt.windowRequests).toEqual({ parser: 0, snapshot: 0 });
      expect(actor.receipt.drawing).toMatchObject({ frameSvgBytes: 0,
        frames: { structure: 3, 'local-fallback': 0, cropped: 0 } });
      expect(actor.receipt.drawing?.vectors).toBeGreaterThan(0);
      expect(actor.receipt.drawing?.reused).toBeGreaterThan(0);
      const reopened = (await new ProjectService().openReadOnly(actor.projectRoot)).project;
      expect(reopened.assets.filter(item => item.kind === 'image' && item.flaGraphicFrame)).toHaveLength(0);
      for (const animation of reopened.animations) {
        if (!isFlaGraphicDefinition(animation)) throw Error('Expected editable poses');
        for (const frame of animation.frames) {
          expect(frame.drawMode).toBe('structure');
          expect(frame.assetId).toBeUndefined();
          expect(frame.sha256).toBeUndefined();
          const visual = evaluateFlaGraphicVisual({ definition: animation, frameOrdinal: frame.ordinal, mode: 'instance' });
          expect(visual?.structureFrame?.ordinal).toBe(frame.ordinal);
          expect(visual?.resourceAssetIds.length).toBeGreaterThan(0);
          for (const id of visual!.resourceAssetIds) {
            const asset = reopened.assets.find(item => item.id === id)!;
            const stored = await readFile(path.join(actor.projectRoot, asset.relativePath));
            expect(createHash('sha256').update(stored).digest('hex')).toBe(asset.sha256);
          }
        }
      }
      expect(actor.receipt.sampledPeakRssBytes).toBeGreaterThanOrEqual(actor.receipt.endRssBytes!);
      } finally { writes.mockRestore(); }
    }
    expect(bindings.size).toBe(3);
    expect(expressionAssets.size).toBe(1);
    const reads = vi.spyOn(sourceReader, 'readFlaSourceBytes');
    const stillPath = path.relative(process.cwd(), sourcePath);
    const still = await assembleT01Actor({ sourcePath: stillPath, faceLibraryPath, rasterizer, flaImportService,
      partPreviewService, name: '静图演员', optionalBasisOnly: true,
      poses: { a: 'turn', b: 'two', c: 'three', d: 'four', missing: 'absent', front: 'pose' },
      projectRoot: path.join(dir, 'still.pandastage') });
    const sourceReads = reads.mock.calls.filter(([file]) => file === stillPath).length;
    reads.mockRestore();
    expect(sourceReads).toBe(1);
    expect(still.receipt.referencePose).toBe('front');
    expect(still.project.characters).toHaveLength(1);
    const fallback = await assembleT01Actor({ sourcePath, faceLibraryPath, rasterizer,
      flaImportService, partPreviewService, name: '单件演员', poses: { rear: 'turn' },
      basisCandidates: [['front', 'pose']], projectRoot: path.join(dir, 'basis.pandastage') });
    expect(fallback.receipt.referencePose).toBe('front');
    expect(fallback.actionIds.rear).toBeTruthy();
    // The alternate pose has one drawable leaf: it imports as an editable
    // Graphic, but cannot form an independently operable adaptive actor.
    const pendingRoot = path.join(dir, 'pending.pandastage');
    const pending = await assembleT01Actor({ sourcePath, faceLibraryPath, rasterizer,
      flaImportService, partPreviewService, name: '单件演员', poses: { rear: 'turn' }, projectRoot: pendingRoot })
      .catch((cause: unknown) => cause);
    if (!(pending instanceof ActorPosePreviewRequired)) throw Error('Missing single-part pose preview');
    expect(pending.preview).toMatchObject({ symbol: 'turn', frameIndex: 0, frameCount: 1,
      sourceSha256: createHash('sha256').update(await readFile(sourcePath)).digest('hex') });
    const unpublished = (await new ProjectService().openReadOnly(pendingRoot)).project;
    expect(unpublished.characters).toHaveLength(0);
    expect(unpublished.animations).toHaveLength(0);
    partPreviewService.close();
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
