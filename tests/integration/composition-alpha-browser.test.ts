import { withChromiumPage } from '../fixtures/real-chromium';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it } from 'vitest';

async function canvasReport(url: string, directory: string) {
  return withChromiumPage(url, directory, async page => {
    for (let i = 0; i < 80; i++) {
      const result = await page.call<{ result: { value?: string } }>('Runtime.evaluate',
        { expression: "document.querySelector('pre')?.textContent", returnByValue: true });
      const value = result.result.value;
      if (value && value !== 'pending') return value;
      await delay(100);
    }
    throw new Error('The Chromium canvas did not produce its reported pixels.');
  });
}

it.skipIf(process.env.PANDA_STAGE_REAL_ALPHA !== '1')('flattens a real rendered layer group before applying its half opacity', async () => {
  const { build } = await import('vite');
  const result = await build({
    configFile: false, mode: 'development', logLevel: 'silent', define: { 'process.env.NODE_ENV': JSON.stringify('development') },
    build: { write: false, minify: false, lib: { entry: path.resolve('tests/fixtures/composition-alpha-harness.tsx'),
      name: 'CompositionAlphaHarness', formats: ['iife'] },
    },
  });
  const output = Array.isArray(result) ? result[0] : result;
  if (!output || !('output' in output)) throw new Error('No browser alpha harness.');
  const chunk = output.output.find(item => item.type === 'chunk');
  if (!chunk || chunk.type !== 'chunk') throw new Error('No browser alpha module.');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'panda-composition-alpha-'));
  try {
    const page = path.join(dir, 'alpha.html');
    await writeFile(page, `<!doctype html><div id="mount"></div><pre>pending</pre><script>globalThis.process={env:{NODE_ENV:'development'}};</script><script>${chunk.code.replace(/<\/script/gi, '<\\/script')}</script>`);
    const report = await canvasReport(pathToFileURL(page).href, dir);
    expect(report).toMatch(/^\{/);
    const { pathGlow } = JSON.parse(report!) as { pathGlow: Record<string, { start: number[]; end: number[]; rotatedStart: number[]; rotatedEnd: number[]; rotatedMiddle: number[]; outside: number[]; png: string }> & { sameSeek: boolean; sameFormal: boolean } };
    expect(pathGlow.dark!.start).toEqual([32,16,8,255]);
    expect(pathGlow.growth!.start[0]).toBeGreaterThan(220);
    expect(pathGlow.growth!.end).toEqual(pathGlow.dark!.end);
    expect(pathGlow.full!.end[0]).toBeGreaterThan(220);
    expect(pathGlow.rotated!.rotatedStart[0]).toBeGreaterThan(220);
    expect(pathGlow.rotated!.rotatedEnd).toEqual([0,255,0,255]);
    expect(pathGlow.rotated!.outside).toEqual([0,0,0,0]);
    expect(pathGlow.fade!.rotatedMiddle[0]).toBeLessThan(pathGlow.rotated!.rotatedMiddle[0]!);
    expect(pathGlow.gone!.png).toBe(pathGlow.disabled!.png);
    expect(pathGlow.sameSeek).toBe(true);
    expect(pathGlow.sameFormal).toBe(true);

    const { adjustmentRevision } = JSON.parse(report!) as { adjustmentRevision: {
      original: number[]; middle: number[]; changed: number[]; sameCold: boolean;
      undo: boolean; redo: boolean; reopen: boolean; unrelated: boolean;
    } };
    expect(adjustmentRevision.middle[0]).toBeGreaterThan(adjustmentRevision.original[0]!);
    expect(adjustmentRevision.changed[0]).toBeGreaterThan(adjustmentRevision.middle[0]!);
    expect(adjustmentRevision).toMatchObject({ sameCold: true, undo: true, redo: true, reopen: true, unrelated: true });

    const pixels = JSON.parse(report!) as { bottom: number[]; overlap: number[]; top: number[]; blank: number[]; png: string; nativeWarp: { moved: number[]; vacated: number[] }; nativeTrace: { left: number[]; right: number[]; hole: number[]; elements: number }; nativeSvg: { outer: number[]; hole: number[]; warnings: number; size: number[] }; nativeBoolean: { kept: number[]; removed: number[]; curves: boolean }; nativeArt: { mid: number[]; corner: number[]; noRasterSource: boolean }; adjusted: { halo: number[]; renderedGlow: { png: string; black: number[]; white: number[] }; croppedHalo: number[]; inside: number[]; outside: number[] }; trail: { absent: number[]; historic: number[]; backwards: number[] }; effects: { declared: number[]; swapped: number[]; swapsBlends: number[] }; particles: { same: boolean; differs: boolean; translucent: boolean; corner: number[] } };
    const { portraitCaptions } = JSON.parse(report!) as { portraitCaptions: Record<'horizontal' | 'portrait' | 'hidden', { count: number; minX: number; maxX: number; boxes: { y: number; height: number }[] }> };
    expect(portraitCaptions.horizontal.count).toBeGreaterThan(10);
    expect(portraitCaptions.portrait.count).toBeGreaterThan(10);
    expect(portraitCaptions.portrait.minX).toBeGreaterThan(14);
    expect(portraitCaptions.portrait.maxX).toBeLessThan(256);
    expect(portraitCaptions.portrait.boxes).toHaveLength(2);
    const [first, second] = portraitCaptions.portrait.boxes.sort((a, b) => a.y - b.y);
    expect(first!.y + first!.height).toBeLessThanOrEqual(second!.y);

    expect(portraitCaptions.hidden.count).toBe(0);
    const { watermarkPixels } = JSON.parse(report!) as { watermarkPixels: Record<string,
      { left: number; top: number; right: number; bottom: number; count: number }> };
    const assertMark = (key: string, right: number, bottom: number, count: number) => {
      const mark = watermarkPixels[key]!;
      expect(mark.count).toBeGreaterThan(count * .92);
      expect(mark.count).toBeLessThan(count * 1.08);
      expect(Math.abs(mark.right - right)).toBeLessThan(2);
      expect(Math.abs(mark.bottom - bottom)).toBeLessThan(2);
    };
    for (const key of ['left', 'center', 'right', 'previewLeft']) assertMark(key, 16.2, 28.8, 27 * 27);
    for (const key of ['upper', 'lower']) assertMark(key, 28.8, 9, 27 * 27);
    assertMark('horizontal', 28.8, 16.2, 48 * 48);

    const { actorReport } = JSON.parse(report!) as { actorReport: { count: number; same: boolean; blocked: boolean; width: number; height: number } };
    expect(actorReport.count).toBeGreaterThan(10);
    expect(actorReport.width).toBeLessThan(1920);
    expect(actorReport.height).toBeLessThan(1080);
    expect(actorReport.same).toBe(true);
    expect(actorReport.blocked).toBe(true);
    const { transitions, verticalCut } = JSON.parse(report!) as { transitions: Record<string, number[]>;
      verticalCut: { landscape: number[]; portrait: number[]; center: number[] }[] };
    expect(verticalCut.map(row => row.landscape)).toEqual([[17, 170, 85, 255], [40, 118, 186, 255]]);
    expect(verticalCut.map(row => row.portrait)).toEqual(verticalCut.map(row => row.landscape));
    expect(verticalCut.map(row => row.center)).toEqual([[0, 0, 0, 0], [0, 0, 0, 0]]);
    expect(transitions.dissolve?.[0]).toBeGreaterThan(120);
    expect(transitions.dissolve?.[2]).toBeGreaterThan(120);
    expect(transitions.wipeLeft).toEqual([0, 0, 255, 255]);
    expect(transitions.wipeRight).toEqual([255, 0, 0, 255]);
    expect(transitions.flash).toEqual([255, 255, 255, 255]);
    expect(pixels.nativeWarp).toEqual({ moved: [37, 187, 238, 255], vacated: [0, 0, 0, 0] });
    expect(pixels.nativeTrace).toEqual({ left: [255, 0, 0, 255], right: [0, 0, 255, 255], hole: [0, 0, 0, 0], elements: 2 });
    expect(pixels.nativeSvg).toEqual({ outer: [230, 119, 34, 255], hole: [0, 0, 0, 0], warnings: 1, size: [64, 48] });
    expect(pixels.nativeBoolean).toEqual({ kept: [37, 187, 238, 255], removed: [0, 0, 0, 0], curves: true });
    expect(pixels.nativeArt).toEqual({ mid: [37, 187, 238, 255], corner: [0, 0, 0, 0], noRasterSource: true });
    expect(pixels.adjusted.halo[3]).toBeGreaterThan(0);
    expect(pixels.adjusted.halo[0]).toBeGreaterThan(245);
    expect(pixels.adjusted.croppedHalo).toEqual([0, 0, 0, 0]);
    expect(pixels.adjusted.inside[2]).toBeGreaterThan(245);
    expect(pixels.adjusted.outside).toEqual(pixels.top);
    expect(pixels.trail.absent).toEqual([0, 0, 0, 0]);
    expect(pixels.trail.historic).toEqual(pixels.trail.backwards);
    expect(pixels.trail.historic[2]).toBeGreaterThan(245);
    expect(pixels.trail.historic[3]).toBe(128);
    expect(pixels.effects.declared).not.toEqual(pixels.effects.swapped);
    expect(pixels.effects.declared).not.toEqual(pixels.effects.swapsBlends);
    const { backdropBlend } = JSON.parse(report!) as { backdropBlend: Record<string, Record<string, number[]>> };
    expect(backdropBlend.zero?.exported).toEqual([255, 255, 255, 255]);
    expect(backdropBlend.low?.exported).toEqual([253, 253, 254, 255]);
    expect(backdropBlend.full?.exported).toEqual([32, 64, 128, 255]);
    expect(backdropBlend.ordered?.exported).not.toEqual(backdropBlend.reversed?.exported);
    for (const row of Object.values(backdropBlend)) {
      expect(row.exported).toEqual(row.displayed);
      expect(row.uncovered).toEqual([255, 255, 255, 255]);
    }
    expect(pixels.particles).toEqual({ same: true, differs: true, translucent: true, corner: [0, 0, 0, 0] });
    const { nestedAlpha } = JSON.parse(report!) as { nestedAlpha: Record<string, number[]> };
    expect(nestedAlpha.single?.[3]).toBe(128);
    expect(nestedAlpha.overlap?.[3]).toBe(128);
    expect(nestedAlpha.overlap).toEqual(nestedAlpha.top);
    expect(nestedAlpha.outsideCrop).toEqual([0, 0, 0, 0]);
    const { temporalOrder } = JSON.parse(report!) as { temporalOrder: Record<string, Record<string, number[]>> };
    const temporal = temporalOrder;
    expect(temporal.bare?.inside?.[0]).toBeGreaterThan(230);
    expect(temporal.bare?.inside?.[3]).toBe(128);
    expect(temporal.before?.inside).toEqual(temporal.bare?.inside);
    expect(temporal.before?.current?.[2]).toBe(255);
    expect(temporal.after?.inside?.[2]).toBe(255);
    expect(temporal.after?.inside?.[3]).toBe(128);
    expect(temporal.formal).toEqual(temporal.after);
    expect(temporal.mask?.inside).toEqual(temporal.bare?.inside);
    expect(temporal.mask?.outside).toEqual([0, 0, 0, 0]);
    expect(temporal.adjustment?.inside).toEqual(temporal.after?.inside);
    expect(temporal.adjustment?.outside).toEqual(temporal.bare?.outside);
    const { multiplyTrail, controlTrail, additiveAlpha } = JSON.parse(report!) as {
      multiplyTrail: Record<string, Record<string, number[]>>;
      controlTrail: Record<string, Record<string, number[]>>;
      additiveAlpha: Record<string, Record<string, number[]>>;
    };
    expect(controlTrail.preview?.inside).toEqual([128, 128, 128, 255]);
    expect(multiplyTrail.preview?.inside).toEqual([0, 0, 0, 255]);
    expect(multiplyTrail.preview?.current).toEqual([0, 0, 0, 255]);
    expect(multiplyTrail.exported).toEqual(multiplyTrail.preview);
    for (const row of Object.values(additiveAlpha)) {
      expect(row.displayed).toEqual(row.exported);
      expect(row.exported?.[3]).toBe(255);
      expect(row.uncovered?.[3]).toBe(128);
    }
    const { geometricParticle } = JSON.parse(report!) as { geometricParticle: { fill: number[]; blank: number[]; media: number } };
    expect(geometricParticle).toEqual({ fill: [238, 119, 68, 255], blank: [0, 0, 0, 0], media: 0 });
    expect(pixels.bottom?.[3]).toBe(128);
    expect(pixels.overlap?.[3]).toBe(128);
    expect(pixels.top?.[3]).toBe(128);
    expect(pixels.blank).toEqual([0, 0, 0, 0]);
    expect(pixels.overlap).toEqual(pixels.top);
    const { decodeRgbaPng, StreamingSpriteSheetPacker, trimRgbaImage } = await import('../../src/main/services/sprite-sheet-atlas');
    const png = decodeRgbaPng(Buffer.from(pixels.png.split(',')[1]!, 'base64'));
    const { measureSilhouetteAlpha } = await import('../../src/main/ipc/desktop-automation-silhouette');
    const { silhouette } = JSON.parse(report!) as { silhouette: Record<string, string> };
    const pixelsOf = (id: string) => Buffer.from(silhouette[id]!.split(',')[1]!, 'base64');
    const tip = pixelsOf('tip'), torso = pixelsOf('torso');
    expect(measureSilhouetteAlpha(1920, 1080, tip, torso, pixelsOf('opaqueFront'))).toEqual({
      tipPixels: 480, torsoPixels: 480, outsideTorsoPixels: 240, visibleAlphaFraction: 0,
      visibilityBreakdown: { scope: 'in-stage-alpha-only', stageClipping: 'unknown', fullContourVisibleFraction: null,
        maskLossFraction: 0, foregroundLossFraction: 1, visibleFraction: 0 },
    });
    const translucent = measureSilhouetteAlpha(1920, 1080, tip, torso, pixelsOf('halfFront'), true);
    expect(translucent.protrusionPx).toBe(12);
    expect(translucent.outsideTorsoPixels).toBe(240);
    expect(translucent.visibleAlphaFraction).toBeCloseTo(0.5, 2);
    const clipped = measureSilhouetteAlpha(1920, 1080, pixelsOf('unclippedTip'), torso, undefined, true, pixelsOf('clippedTip'));
    expect(clipped).toMatchObject({ tipPixels: 480, outsideTorsoPixels: 240, protrusionPx: 12, visibleAlphaFraction: 0 });
    expect(measureSilhouetteAlpha(1920, 1080, tip, torso, pixelsOf('clippedForeground')).visibleAlphaFraction).toBe(1);
    const { offstageSilhouette } = JSON.parse(report!) as { offstageSilhouette: {
      offset: { x: number; y: number }; tip: string; complete: string; front: string } };
    const offstageBytes = (key: 'tip' | 'complete' | 'front') => Buffer.from(offstageSilhouette[key].split(',')[1]!, 'base64');
    const full = measureSilhouetteAlpha(1920, 1080, offstageBytes('tip'), torso, offstageBytes('front'), true,
      undefined, { offset: offstageSilhouette.offset, png: offstageBytes('complete'), contributionKnown: true });
    expect(full.visibilityBreakdown).toMatchObject({ scope: 'full-contour-alpha', stageClipping: 'measured',
      fullContourAlpha: 480 * 255, inStageContourAlpha: 360 * 255, outOfStageLossFraction: 0.25,
      selfClipLossFraction: 0, selfOcclusionLossFraction: 0, maskLossFraction: 0 });
    expect(full.visibilityBreakdown?.fullContourVisibleFraction).toBeCloseTo(0.375, 2);
    const { partSilhouette } = JSON.parse(report!) as { partSilhouette: Record<string, string> & { completeOffset?: { x: number; y: number } } };
    const partBytes = (id: string) => Buffer.from(partSilhouette[id]!.split(',')[1]!, 'base64');
    const nativeParts = measureSilhouetteAlpha(1920, 1080, partBytes('tip'), partBytes('torso'), undefined, true);
    expect(nativeParts.tipPixels).toBe(480);
    expect(partSilhouette.completeOffset).toEqual({ x: 0, y: 0 });
    const completePart = measureSilhouetteAlpha(1920, 1080, partBytes('tip'), partBytes('torso'), undefined,
      true, undefined, { offset: partSilhouette.completeOffset!, contributionKnown: false });
    expect(completePart.visibilityBreakdown).toMatchObject({ scope: 'full-contour-alpha', fullContourAlpha: 480 * 255,
      outOfStageLossFraction: 0, fullContourVisibleFraction: null, selfOcclusionLossFraction: null });

    expect(nativeParts.torsoPixels).toBe(240);
    expect(nativeParts.outsideTorsoPixels).toBeGreaterThan(240);
    expect(nativeParts.protrusionPx).toBeGreaterThan(12);
    // Direct pixel oracle over the real native mesh render; the transparent
    // torso notch (inside its bounding box) must count as outside, not as body.
    const { bentSilhouette, nativeMeshParity } = JSON.parse(report!) as {
      bentSilhouette: Record<'tip' | 'torso' | 'straight', string>;
      nativeMeshParity: { same: boolean; changed: boolean; restored: boolean };
    };
    expect(nativeMeshParity).toEqual({ same: true, changed: true, restored: true });
    const bentBytes = (role: keyof typeof bentSilhouette) => Buffer.from(bentSilhouette[role].split(',')[1]!, 'base64');
    const alphaPoints = (role: keyof typeof bentSilhouette) => {
      const image = decodeRgbaPng(bentBytes(role));
      expect([image.width, image.height]).toEqual([1920, 1080]);
      const points: { x: number; y: number; index: number }[] = [];
      for (let pixel = 0; pixel < image.width * image.height; pixel++) if (image.data[pixel * 4 + 3]) {
        points.push({ x: pixel % image.width, y: Math.floor(pixel / image.width), index: pixel });
      }
      return points;
    };
    const bentTip = alphaPoints('tip'), bentTorso = alphaPoints('torso'), straightTip = alphaPoints('straight');
    expect(bentTip).not.toEqual(straightTip);
    expect(bentTip.length).toBeGreaterThan(100); expect(bentTorso.length).toBeGreaterThan(100);
    const torsoIndexes = new Set(bentTorso.map(point => point.index));
    const outside = bentTip.filter(point => !torsoIndexes.has(point.index));
    const [left, right, top, bottom] = [
      Math.min(...bentTorso.map(point => point.x)), Math.max(...bentTorso.map(point => point.x)),
      Math.min(...bentTorso.map(point => point.y)), Math.max(...bentTorso.map(point => point.y)),
    ];
    expect(outside.some(point => point.x > left! && point.x < right! && point.y > top! && point.y < bottom!)).toBe(true);
    const nearestSquared = (point: { x: number; y: number }) => Math.min(...bentTorso.map(torsoPoint =>
      (torsoPoint.x - point.x) ** 2 + (torsoPoint.y - point.y) ** 2));
    const peakSquared = Math.max(...outside.map(nearestSquared));
    const bentMeasurement = measureSilhouetteAlpha(1920, 1080, bentBytes('tip'), bentBytes('torso'), undefined, true);
    expect(bentMeasurement).toMatchObject({ tipPixels: bentTip.length, torsoPixels: bentTorso.length,
      outsideTorsoPixels: outside.length, protrusionPx: Math.sqrt(peakSquared) });
    expect(peakSquared).toBeGreaterThan(0);
    expect(nearestSquared(bentMeasurement.farthestTipPixel!)).toBe(peakSquared);
    const read = (image: typeof png, x: number, y: number) => [...image.data.slice((y * image.width + x) * 4, (y * image.width + x) * 4 + 4)];
    expect(read(png, 16, 8)).toEqual(pixels.top);
    const packer = new StreamingSpriteSheetPacker({ trim: true, scale: 1, padding: 2, extrusion: 1, anchor: { x: 0.5, y: 0.5 } });
    packer.addFrame({ index: 0, name: 'Composition', timeMs: 0, durationMs: 42 }, trimRgbaImage(png, true));
    const atlasPage = packer.flushCurrentPage()!;
    const packed = atlasPage.frames[0]!;
    const sprite = decodeRgbaPng(atlasPage.pngBytes);
    expect(read(sprite, packed.frame.x + 16 - packed.spriteSourceSize.x, packed.frame.y + 8 - packed.spriteSourceSize.y)).toEqual(pixels.top);
    // Pack the rendered effect, not its source PNG. Compare a genuine semi-transparent
    // orange halo against Chromium's white and black background compositing.
    const glowPng = decodeRgbaPng(Buffer.from(pixels.adjusted.renderedGlow.png.split(',')[1]!, 'base64'));
    const sourceHalo = read(glowPng, 29, 10);
    expect(sourceHalo).toEqual(pixels.adjusted.halo);
    expect(sourceHalo[3]).toBeLessThan(255);
    const glowPacker = new StreamingSpriteSheetPacker({ trim: true, scale: 1, padding: 2, extrusion: 1, anchor: { x: 0.5, y: 0.5 } });
    glowPacker.addFrame({ index: 0, name: 'Glow', timeMs: 0, durationMs: 42 }, trimRgbaImage(glowPng, true));
    const glowAtlas = glowPacker.flushCurrentPage()!;
    const glowSprite = decodeRgbaPng(glowAtlas.pngBytes);
    const glowFrame = glowAtlas.frames[0]!;
    const atlasHalo = read(glowSprite, glowFrame.frame.x + 29 - glowFrame.spriteSourceSize.x,
      glowFrame.frame.y + 10 - glowFrame.spriteSourceSize.y);
    expect(atlasHalo).toEqual(sourceHalo);
    for (const [backdrop, level] of [[pixels.adjusted.renderedGlow.black, 0], [pixels.adjusted.renderedGlow.white, 255]] as const) {
      const blend = atlasHalo[3]! / 255;
      expect(backdrop[3]).toBe(255);
      atlasHalo.slice(0, 3).forEach((channel, index) => {
        expect(Math.abs(backdrop[index]! - Math.round(channel * blend + level * (1 - blend)))).toBeLessThanOrEqual(1);
      });
    }
    // A premultiplied dark fringe would make the foreground blue visibly darker on white.
    expect(pixels.top[2]).toBeGreaterThan(195);
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 30000);
