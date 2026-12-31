/**
 * V2-R1 Static Snapshot — render session orchestration tests (R1-B / R1-D).
 *
 * Exercises the Main-side orchestrator without Electron: a fake rasterizer
 * and a fake source lookup stand in for the sandboxed BrowserWindow and the
 * FLA inspection session. Covers catalog discovery, preview success + confirmed
 * preview bookkeeping, latest-request-wins cancellation, explicit cancel,
 * wall-clock timeout, and session-not-found guards.
 */

import { createHash } from 'node:crypto';
import JSZip from 'jszip';
import { FlaParserOperationError } from '../../src/main/services/fla-parser-operation-error';
import { createFlaSelectedBitmapMediaLoader } from '../../src/main/services/fla-static-snapshot-media-resolver';
import { describe, expect, it, vi } from 'vitest';
import {
  FlaStaticSnapshotRenderSession,
  FlaStaticSnapshotRasterizerError,
  type FlaStaticSnapshotRasterizer,
  type FlaStaticSnapshotSource,
  type FlaStaticSnapshotSourceLookup,
} from '../../src/main/services/fla-static-snapshot-render-session';
import {
  FlaStaticSnapshotCancelRequestSchema,
  FlaStaticSnapshotPreviewRequestSchema,
  type FlaRenderTarget,
} from '../../src/shared/fla-static-snapshot-api';

const SESSION_ID = '27000000-0000-4000-8000-0000000000a1';
const PREVIEW_A = '27000000-0000-4000-8000-0000000000a2';
const PREVIEW_B = '27000000-0000-4000-8000-0000000000a3';
const SOURCE = { basename: 'scene.fla', sha256: 'a'.repeat(64) };

function pngBytes(width: number, height: number): Uint8Array {
  // Minimal valid PNG (8x8 RGBA) — validatePngEncodedImage only needs a
  // decodable PNG of the declared dimensions; the pixel content is irrelevant.
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const idat = Buffer.from([0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01]);
  const chunk = (type: string, data: Buffer): Buffer => {
    const typeBytes = Buffer.from(type, 'ascii');
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    typeBytes.copy(out, 4);
    data.copy(out, 8);
    return out;
  };
  return new Uint8Array(
    Buffer.concat([signature, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]),
  );
}

const FIXED_PNG = pngBytes(8, 8);
const FIXED_PNG_SHA256 = createHash('sha256').update(Buffer.from(FIXED_PNG)).digest('hex');

/** Build a minimal but real FLA (ZIP) with one graphic symbol + a scene shape. */
async function buildMinimalFla(libraryEntryCount = 1): Promise<Uint8Array> {
  const docXml = `<?xml version="1.0" encoding="UTF-8"?>
<DOMDocument width="550" height="400" xmlns="http://ns.adobe.com/xfl/2008/">
  <timelines>
    <DOMTimeline name="1">
      <layers>
        <DOMLayer>
          <frames>
            <DOMFrame index="0">
              <elements>
                <DOMGroup>
                  <members>
                    <DOMShape>
                      <fills><FillStyle index="1"><SolidColor color="#00ff00" alpha="1"/></FillStyle></fills>
                      <edges><Edge fillStyle1="1" cubics="!0 0|200 0[100 100 200 200 200 200|0 0"/></edges>
                    </DOMShape>
                  </members>
                </DOMGroup>
              </elements>
            </DOMFrame>
          </frames>
        </DOMLayer>
      </layers>
    </DOMTimeline>
  </timelines>
</DOMDocument>`;
  const libXml = `<?xml version="1.0" encoding="UTF-8"?>
<DOMSymbolItem name="MyGraphic" xmlns="http://ns.adobe.com/xfl/2008/">
  <timelines>
    <DOMTimeline name="1">
      <layers>
        <DOMLayer>
          <frames>
            <DOMFrame index="0">
              <elements>
                <DOMGroup>
                  <members>
                    <DOMShape>
                      <matrix><Matrix a="1" b="0" c="0" d="1" tx="0" ty="0"/></matrix>
                      <fills><FillStyle index="1"><SolidColor color="#ff0000" alpha="1"/></FillStyle></fills>
                      <edges><Edge fillStyle1="1" cubics="!0 0|100 0[50 50 100 100 100 0|0 0"/></edges>
                    </DOMShape>
                  </members>
                </DOMGroup>
              </elements>
            </DOMFrame>
            <DOMFrame index="1">
              <elements>
                <DOMGroup>
                  <members>
                    <DOMShape>
                      <matrix><Matrix a="1" b="0" c="0" d="1" tx="10" ty="12"/></matrix>
                      <fills><FillStyle index="1"><SolidColor color="#0000ff" alpha="1"/></FillStyle></fills>
                      <edges><Edge fillStyle1="1" cubics="!0 0|100 0[50 50 100 100 100 0|0 0"/></edges>
                    </DOMShape>
                  </members>
                </DOMGroup>
              </elements>
            </DOMFrame>
          </frames>
        </DOMLayer>
      </layers>
    </DOMTimeline>
  </timelines>
</DOMSymbolItem>`;
  const zip = new JSZip();
  zip.file('DOMDocument.xml', docXml);
  for (let index = 0; index < libraryEntryCount; index += 1) {
    const name = libraryEntryCount === 1 ? 'MyGraphic' : `MyGraphic${index}`;
    zip.file(`LIBRARY/${name}.xml`, libXml.replaceAll('MyGraphic', name));
  }
  return zip.generateAsync({ type: 'uint8array' });
}

function sourceLookup(bytes: Uint8Array): FlaStaticSnapshotSourceLookup {
  return {
    getSource: (id) =>
      id === SESSION_ID ? ({ bytes, basename: SOURCE.basename, sha256: SOURCE.sha256 } as FlaStaticSnapshotSource) : null,
  };
}

function resolvingRasterizer(): FlaStaticSnapshotRasterizer {
  return {
    async rasterize() {
      return { pngBytes: FIXED_PNG, width: 8, height: 8, pixelCount: 64 };
    },
    cancel() {
      return false;
    },
    close() {},
  };
}

function stallingRasterizer(): FlaStaticSnapshotRasterizer {
  return {
    // Never resolves within the test's wall-clock budget.
    rasterize() {
      return new Promise(() => undefined);
    },
    cancel() {
      return false;
    },
    close() {},
  };
}

// Records cancelled request ids so tests can prove bounded cancellation
// actually propagated to the rasterizer (Corrective C). When `stall` is
// true the rasterize promise never resolves, so a request stays in flight
// until an explicit cancel / latest-request-wins / timeout stops it.
function trackingRasterizer(stall = false): FlaStaticSnapshotRasterizer & {
  cancelled: Set<string>;
  rasterizeCalls: string[];
} {
  const cancelled = new Set<string>();
  const rasterizeCalls: string[] = [];
  return {
    cancelled,
    rasterizeCalls,
    rasterize(input) {
      rasterizeCalls.push(input.requestId);
      if (stall) return new Promise(() => undefined);
      return Promise.resolve({ pngBytes: FIXED_PNG, width: 8, height: 8, pixelCount: 64 });
    },
    cancel(requestId: string) {
      cancelled.add(requestId);
      return true;
    },
    close() {},
  };
}

function firstTarget(entries: ReadonlyArray<{ target: FlaRenderTarget }>): FlaRenderTarget {
  return entries[0]!.target;
}

describe('FlaStaticSnapshotRenderSession', () => {
  it.each(['RENDER_CANCELLED', 'RENDER_TIMEOUT', 'RENDER_FAILED', 'RENDERER_CRASH'] as const)(
    'keeps %s distinct at the real rasterizer/session boundary (#1107)', async (code) => {
      const fla = await buildMinimalFla();
      const rasterizer = resolvingRasterizer();
      vi.spyOn(rasterizer, 'rasterize').mockRejectedValueOnce(new FlaStaticSnapshotRasterizerError(code, 'raster lifecycle detail'));
      const session = new FlaStaticSnapshotRenderSession({ rasterizer, sourceLookup: sourceLookup(fla) });
      try {
        const catalog = await session.catalog(SESSION_ID);
        if (!catalog.ok) throw new Error('Expected catalog');
        const request = { format: 'fla-static-snapshot-preview' as const, version: 1 as const,
          requestId: PREVIEW_A, sessionId: SESSION_ID, target: firstTarget(catalog.entries) };
        const failure = await session.preview(request);
        expect(failure.ok).toBe(false);
        if (failure.ok) throw new Error('Expected lifecycle failure');
        expect(failure.error.code).toBe(code);
        expect(failure.error.message).toContain('raster lifecycle detail');
        expect(session.getConfirmedPreview(PREVIEW_A)).toBeNull();
        const latest = await session.preview({ ...request, requestId: PREVIEW_B });
        expect(latest.ok).toBe(true);
        expect(session.isLatestAcceptedPreview(SESSION_ID, PREVIEW_B)).toBe(true);
      } finally { session.close(); }
    },
  );
  it.each([
    ['scene', 'Panda Stage', true, false],
    ['graphic-symbol', 'Panda Stage', true, false],
    ['scene', '   ', false, false],
    ['graphic-symbol', '', false, false],
    ['scene', 'Hidden by its parent', false, true],
  ] as const)(
    'checks drawable content in a %s containing only "%s"',
    async (kind, characters, drawable, transparent) => {
      const zip = await JSZip.loadAsync(await buildMinimalFla());
      const text = '<DOMStaticText width="100" height="30"><textRuns><DOMTextRun>' +
        `<characters>${characters}</characters><textAttrs><DOMTextAttrs size="16"/></textAttrs>` +
        '</DOMTextRun></textRuns></DOMStaticText>';
      for (const name of ['DOMDocument.xml', 'LIBRARY/MyGraphic.xml']) {
        const xml = await zip.file(name)!.async('string');
        const content = transparent && name === 'DOMDocument.xml'
          ? '<DOMSymbolInstance libraryItemName="MyGraphic" symbolType="graphic"><color><Color alphaMultiplier="0"/></color></DOMSymbolInstance>'
          : text;
        zip.file(name, xml.replace(/<DOMGroup>[\s\S]*?<\/DOMGroup>/gu, content));
      }
      const rasterizer = resolvingRasterizer();
      const rasterize = vi.spyOn(rasterizer, 'rasterize');
      const session = new FlaStaticSnapshotRenderSession({
        rasterizer,
        sourceLookup: sourceLookup(await zip.generateAsync({ type: 'uint8array' })),
      });
      try {
        const catalog = await session.catalog(SESSION_ID);
        if (!catalog.ok) throw new Error(catalog.message);
        const target = catalog.entries.find((entry) => entry.target.kind === kind)!.target;
        const result = await session.preview({
          format: 'fla-static-snapshot-preview', version: 1, requestId: PREVIEW_A, sessionId: SESSION_ID, target,
        });
        if (drawable) {
          expect(result.ok).toBe(true);
          expect(rasterize.mock.calls[0]?.[0].staticTexts).toHaveLength(1);
          expect(session.getConfirmedPreview(PREVIEW_A)).not.toBeNull();
        } else {
          expect(result).toMatchObject({ ok: false, error: { code: 'TARGET_UNSUPPORTED' } });
          expect(rasterize).not.toHaveBeenCalled();
        }
      } finally {
        session.close();
      }
    },
  );

  it('discovers renderable targets from a zero-raster FLA', async () => {
    const session = new FlaStaticSnapshotRenderSession({
      rasterizer: resolvingRasterizer(),
      sourceLookup: sourceLookup(await buildMinimalFla()),
    });
    const catalog = await session.catalog(SESSION_ID);
    expect(catalog.ok).toBe(true);
    if (!catalog.ok) throw new Error('catalog should succeed');
    expect(catalog.entries.length).toBeGreaterThan(0);
    expect(catalog.summary.length).toBeGreaterThan(0);
    session.close();
  });

  it('stops an in-flight catalog when its inspection session is cancelled', async () => {
    const session = new FlaStaticSnapshotRenderSession({
      rasterizer: resolvingRasterizer(),
      sourceLookup: sourceLookup(await buildMinimalFla(32)),
    });
    const catalogPromise = session.catalog(SESSION_ID);
    await new Promise<void>((resolve) => {
      setImmediate(() => {
        session.cancel({
          format: 'fla-static-snapshot-cancel',
          version: 1,
          sessionId: SESSION_ID,
        });
        resolve();
      });
    });

    const catalog = await catalogPromise;
    expect(catalog.ok).toBe(false);
    if (!catalog.ok) expect(catalog.code).toBe('SESSION_NOT_FOUND');
    session.close();
  });

  it('keeps one complex character after reading the directory, releasing it when the folder closes', async () => {
    const zip = await JSZip.loadAsync(await buildMinimalFla());
    zip.file('bin/texture.dat', new Uint8Array(8 * 1024 * 1024));
    const fla = await zip.generateAsync({ type: 'uint8array' });
    const session = new FlaStaticSnapshotRenderSession({
      rasterizer: resolvingRasterizer(), sourceLookup: sourceLookup(fla),
    });
    expect((await session.catalog(SESSION_ID)).ok).toBe(true);
    const get = () => session.prepareDisplaySourceForPartPreview(SESSION_ID, {
      shouldContinue: () => true, yieldToEventLoop: async () => {},
    });
    expect(await get()).toMatchObject({ ok: true, cacheHit: true });
    session.cancel({ format: 'fla-static-snapshot-cancel', version: 1, sessionId: SESSION_ID });
    expect(await get()).toMatchObject({ ok: true, cacheHit: false });
    session.close();
  });

  it('reuses the prepared source across authored frames until the inspection session is cancelled', async () => {
    const fla = await buildMinimalFla();
    const session = new FlaStaticSnapshotRenderSession({
      rasterizer: resolvingRasterizer(),
      sourceLookup: sourceLookup(fla),
    });
    const profileGlobal = globalThis as typeof globalThis & {
      __pandaStageIssue762ProfileSink?: (event: {
        readonly stage: string;
        readonly durationMs: number;
        readonly details?: Readonly<Record<string, string | number | boolean | null>>;
      }) => void;
    };
    const previousSink = profileGlobal.__pandaStageIssue762ProfileSink;
    const events: Array<{ readonly stage: string; readonly durationMs: number }> = [];
    profileGlobal.__pandaStageIssue762ProfileSink = (event) => events.push(event);
    try {
      const catalog = await session.catalog(SESSION_ID, { includeAuthoredStates: true });
      if (!catalog.ok) throw new Error('catalog should succeed');
      const target = catalog.entries.find(
        (entry) => entry.target.kind === 'graphic-symbol' && entry.target.selectedFrameIndex === 1,
      )?.target;
      if (!target) throw new Error('catalog should include the authored second Graphic frame');
      const first = await session.preview(
        FlaStaticSnapshotPreviewRequestSchema.parse({
          format: 'fla-static-snapshot-preview',
          version: 1,
          requestId: PREVIEW_A,
          sessionId: SESSION_ID,
          target,
        }),
      );
      expect(first.ok).toBe(true);
      expect(events.filter((event) => event.stage === 'fla.snapshot.prepared-source.cache-hit')).toHaveLength(1);
      expect(events.filter((event) => event.stage === 'fla.preview.display-source-adapt')).toHaveLength(0);

      session.cancel({
        format: 'fla-static-snapshot-cancel',
        version: 1,
        sessionId: SESSION_ID,
      });
      const second = await session.preview(
        FlaStaticSnapshotPreviewRequestSchema.parse({
          format: 'fla-static-snapshot-preview',
          version: 1,
          requestId: PREVIEW_B,
          sessionId: SESSION_ID,
          target,
        }),
      );
      expect(second.ok).toBe(true);
      expect(events.filter((event) => event.stage === 'fla.preview.display-source-adapt')).toHaveLength(1);
    } finally {
      session.close();
      if (previousSink) profileGlobal.__pandaStageIssue762ProfileSink = previousSink;
      else delete profileGlobal.__pandaStageIssue762ProfileSink;
    }
  });

  it('hydrates only the selected pose dependencies, keeping the full name index for ambiguity', async () => {
    const zip = new JSZip();
    zip.file('DOMDocument.xml', '<DOMDocument width="100" height="100"><timelines><DOMTimeline name="Scene"><layers><DOMLayer><frames><DOMFrame index="0"><elements/></DOMFrame></frames></DOMLayer></layers></DOMTimeline></timelines></DOMDocument>');
    const graphic = (name: string, content: string) => `<DOMSymbolItem name="${name}" symbolType="graphic"><timeline><DOMTimeline name="${name}"><layers><DOMLayer><frames><DOMFrame index="0"><elements>${content}</elements></DOMFrame></frames></DOMLayer></layers></DOMTimeline></timeline></DOMSymbolItem>`;
    const bitmap = (name: string) => `<DOMBitmapInstance libraryItemName="${name}"/>`;
    const shared = '<DOMSymbolInstance libraryItemName="Shared" symbolType="graphic" firstFrame="0" loop="single frame"/>';
    zip.file('LIBRARY/Stand.xml', graphic('Stand', shared));
    const painted = '<DOMShape><fills><FillStyle index="1"><BitmapFill bitmapPath="paint.png"/></FillStyle></fills>' +
      '<edges><Edge fillStyle1="1" edges="!0 0|160 0|160 160|0 160|0 0"/></edges></DOMShape>';
    zip.file('LIBRARY/Slouch.xml', graphic('Slouch', shared + bitmap('second.png') + painted));
    zip.file('LIBRARY/Shared.xml', graphic('Shared', bitmap('shared.png')));
    zip.file('LIBRARY/Unrelated.xml', graphic('Unrelated', bitmap('broken.png')));
    zip.file('LIBRARY/FillFallback.xml', graphic('FillFallback', shared + painted.replace('paint.png', 'broken.png')));
    zip.file('LIBRARY/Ambiguous.xml', graphic('Ambiguous', bitmap('duplicate.png')));
    const bytes = await zip.generateAsync({ type: 'uint8array' });
    const media = ['shared.png', 'second.png', 'paint.png', 'broken.png', 'a/duplicate.png', 'b/duplicate.png'].map((name, index) => ({
      id: `fla-media-${index}`, name, sourceReference: name, bitmapDataReference: null,
      width: 8, height: 8, sourceFormat: 'png' as const,
    }));
    const loadMedia = vi.fn(async () => { throw new Error('Unrelated broken bitmap should not be hydrated'); });
    const decode = vi.fn(async (id: string) => {
      const item = media.find(entry => entry.id === id)!;
      if (item.name === 'broken.png') throw new FlaParserOperationError('MEDIA_DECODE_FAILED', 'The selected bitmap is corrupt');
      return { ...item, payload: { mimeType: 'image/png' as const, width: 8, height: 8, bytes: FIXED_PNG,
        alpha: { kind: 'opaque' as const, zeroAlphaPixels: 0, partialAlphaPixels: 0 } } };
    });
    const retained = new Map<string, ReturnType<typeof decode>>();
    const hydrateMedia = (id: string) => {
      const existing = retained.get(id);
      if (existing) return existing;
      const pending = decode(id);
      retained.set(id, pending);
      return pending;
    };
    const rasterizer = resolvingRasterizer();
    const rasterize = vi.spyOn(rasterizer, 'rasterize');
    const session = new FlaStaticSnapshotRenderSession({ rasterizer,
      sourceLookup: { getSource: id => id === SESSION_ID ? { bytes, basename: SOURCE.basename,
        sha256: SOURCE.sha256, media, loadMedia, hydrateMedia } : null },
    });
    try {
      const catalog = await session.catalog(SESSION_ID, { directoryFor: { search: '', offset: 0 } });
      if (!catalog.ok || !catalog.directory) throw new Error('Expected pose directory');
      const preview = (name: string, requestId: string) => {
        const target = catalog.directory!.items.find(({ target }) => target.sourceLibraryItemName === name)?.target;
        if (!target) throw new Error('Missing pose ' + name);
        return session.preview({ format: 'fla-static-snapshot-preview', version: 1, requestId, sessionId: SESSION_ID, target });
      };
      expect(await preview('Stand', PREVIEW_A)).toMatchObject({ ok: true });
      expect(decode.mock.calls.map(([id]) => id)).toEqual(['fla-media-0']);
      expect(await preview('Slouch', PREVIEW_B)).toMatchObject({ ok: true });
      expect(decode.mock.calls.map(([id]) => id)).toEqual(['fla-media-0', 'fla-media-1', 'fla-media-2']);
      expect(await preview('Stand', '27000000-0000-4000-8000-0000000000a4')).toMatchObject({ ok: true });
      expect(decode.mock.calls.map(([id]) => id)).toEqual(['fla-media-0', 'fla-media-1', 'fla-media-2']);
      expect(await preview('Ambiguous', '27000000-0000-4000-8000-0000000000a5')).toMatchObject({ ok: false });
      expect(decode.mock.calls.map(([id]) => id)).toEqual(['fla-media-0', 'fla-media-1', 'fla-media-2']);
      expect(loadMedia).not.toHaveBeenCalled();
      expect(rasterize.mock.calls[0]?.[0].svg).toContain('data:image/png;base64,');
      expect(rasterize.mock.calls[1]?.[0].svg).toContain('<pattern');
      // Preserve the full compatibility path's distinction: an unavailable
      // fill is disclosed and skipped, but an unavailable bitmap instance
      // cannot masquerade as a successful preview.
      expect(await preview('FillFallback', '27000000-0000-4000-8000-0000000000a6')).toMatchObject({ ok: true });
      expect(rasterize.mock.calls.at(-1)?.[0].svg).toContain('skippedBitmapFills=1');
      expect(await preview('Unrelated', '27000000-0000-4000-8000-0000000000a7')).toMatchObject({
        ok: false, error: { code: 'TARGET_UNSUPPORTED' },
      });
      expect(await preview('Stand', '27000000-0000-4000-8000-0000000000a8')).toMatchObject({ ok: true });
    } finally { session.close(); }
  });

  it.each(['MEDIA_LIMIT_EXCEEDED', 'USER_CANCELLED', 'PARSER_CRASH'] as const)(
    'does not convert %s to a missing optional bitmap', async code => {
      const media = [{ id: 'fla-media-failure', name: 'fill.png', sourceReference: 'fill.png',
        bitmapDataReference: null, width: 8, height: 8, sourceFormat: 'png' as const }];
      const failure = new FlaParserOperationError(code, 'Worker failed');
      const loader = createFlaSelectedBitmapMediaLoader({ media, hydrateMedia: async () => { throw failure; } });
      await expect(loader.prepare(new Set(['fill.png']))).rejects.toBe(failure);
      expect(loader.lookup('fill.png')).toMatchObject({ ok: true, media: { id: 'fla-media-failure' } });
    },
  );

  it('rejects incorrect hydrated identity and stops after cancellation instead of decoding another part', async () => {
    const media = ['first.png', 'second.png'].map((name, index) => ({
      id: 'fla-media-' + index, name, sourceReference: name, bitmapDataReference: null,
      width: 8, height: 8, sourceFormat: 'png' as const,
    }));
    const decoded = { ...media[0]!, id: 'wrong-id', payload: { mimeType: 'image/png' as const,
      width: 8, height: 8, bytes: FIXED_PNG, alpha: { kind: 'opaque' as const, zeroAlphaPixels: 0, partialAlphaPixels: 0 } } };
    const badIdentity = createFlaSelectedBitmapMediaLoader({ media, hydrateMedia: async () => decoded });
    await expect(badIdentity.prepare(new Set(['first.png']))).rejects.toThrow('identity');
    let continueWork = true;
    const hydrateMedia = vi.fn(async () => {
      continueWork = false;
      return { ...decoded, id: media[0]!.id };
    });
    const cancelled = createFlaSelectedBitmapMediaLoader({ media, hydrateMedia }, () => continueWork);
    await expect(cancelled.prepare(new Set(['first.png', 'second.png']))).rejects.toThrow('cancelled');
    expect(hydrateMedia).toHaveBeenCalledExactlyOnceWith(media[0]!.id);
  });

  it('records a confirmed, latest-accepted preview on success', async () => {
    const fla = await buildMinimalFla();
    const session = new FlaStaticSnapshotRenderSession({
      rasterizer: resolvingRasterizer(),
      sourceLookup: sourceLookup(fla),
    });
    const catalog = await session.catalog(SESSION_ID);
    if (!catalog.ok) throw new Error('catalog should succeed');
    const target = firstTarget(catalog.entries);
    const response = await session.preview(
      FlaStaticSnapshotPreviewRequestSchema.parse({
        format: 'fla-static-snapshot-preview',
        version: 1,
        requestId: PREVIEW_A,
        sessionId: SESSION_ID,
        target,
      }),
    );
    expect(response.ok).toBe(true);
    if (!response.ok) throw new Error('preview should succeed');
    expect(response.requestId).toBe(PREVIEW_A);
    expect(response.sha256).toBe(FIXED_PNG_SHA256);
    expect(session.isLatestAcceptedPreview(SESSION_ID, PREVIEW_A)).toBe(true);
    expect(session.getConfirmedPreview(PREVIEW_A)?.pngBytes.byteLength).toBe(FIXED_PNG.length);
    session.close();
  });

  it('releases a completed preview when snapshot review finishes scanning that candidate', async () => {
    const fla = await buildMinimalFla();
    const session = new FlaStaticSnapshotRenderSession({
      rasterizer: resolvingRasterizer(),
      sourceLookup: sourceLookup(fla),
    });
    const catalog = await session.catalog(SESSION_ID);
    if (!catalog.ok) throw new Error('catalog should succeed');
    const target = firstTarget(catalog.entries);
    const response = await session.preview(
      FlaStaticSnapshotPreviewRequestSchema.parse({
        format: 'fla-static-snapshot-preview',
        version: 1,
        requestId: PREVIEW_A,
        sessionId: SESSION_ID,
        target,
      }),
    );
    expect(response.ok).toBe(true);
    expect(session.getConfirmedPreview(PREVIEW_A)).not.toBeNull();

    const cancel = session.cancel({
      format: 'fla-static-snapshot-cancel',
      version: 1,
      requestId: PREVIEW_A,
    });

    expect(cancel.accepted).toBe(true);
    expect(session.getConfirmedPreview(PREVIEW_A)).toBeNull();
    expect(session.isLatestAcceptedPreview(SESSION_ID, PREVIEW_A)).toBe(false);
    session.close();
  });

  it('treats the most recent preview as the latest accepted (latest-request-wins)', async () => {
    const fla = await buildMinimalFla();
    const session = new FlaStaticSnapshotRenderSession({
      rasterizer: resolvingRasterizer(),
      sourceLookup: sourceLookup(fla),
    });
    const catalog = await session.catalog(SESSION_ID);
    if (!catalog.ok) throw new Error('catalog should succeed');
    const target = firstTarget(catalog.entries);
    await session.preview(
      FlaStaticSnapshotPreviewRequestSchema.parse({
        format: 'fla-static-snapshot-preview',
        version: 1,
        requestId: PREVIEW_A,
        sessionId: SESSION_ID,
        target,
      }),
    );
    await session.preview(
      FlaStaticSnapshotPreviewRequestSchema.parse({
        format: 'fla-static-snapshot-preview',
        version: 1,
        requestId: PREVIEW_B,
        sessionId: SESSION_ID,
        target,
      }),
    );
    // Only B is "latest", and (Corrective D) the previously accepted
    // preview A is released so retained PNG buffers stay bounded.
    expect(session.isLatestAcceptedPreview(SESSION_ID, PREVIEW_A)).toBe(false);
    expect(session.isLatestAcceptedPreview(SESSION_ID, PREVIEW_B)).toBe(true);
    expect(session.getConfirmedPreview(PREVIEW_A)).toBeNull();
    expect(session.getConfirmedPreview(PREVIEW_B)).not.toBeNull();
    session.close();
  });

  it('resolves a cancelled preview with RENDER_CANCELLED', async () => {
    const fla = await buildMinimalFla();
    const session = new FlaStaticSnapshotRenderSession({
      rasterizer: resolvingRasterizer(),
      sourceLookup: sourceLookup(fla),
    });
    const catalog = await session.catalog(SESSION_ID);
    if (!catalog.ok) throw new Error('catalog should succeed');
    const target = firstTarget(catalog.entries);
    const pending = session.preview(
      FlaStaticSnapshotPreviewRequestSchema.parse({
        format: 'fla-static-snapshot-preview',
        version: 1,
        requestId: PREVIEW_A,
        sessionId: SESSION_ID,
        target,
      }),
    );
    const cancel = session.cancel(
      FlaStaticSnapshotCancelRequestSchema.parse({
        format: 'fla-static-snapshot-cancel',
        version: 1,
        sessionId: SESSION_ID,
      }),
    );
    expect(cancel.accepted).toBe(true);
    const response = await pending;
    expect(response.ok).toBe(false);
    if (response.ok) throw new Error('cancelled preview must fail');
    expect(response.error.code).toBe('RENDER_CANCELLED');
    session.close();
  });

  it('times out a preview that exceeds the wall-clock budget', async () => {
    const fla = await buildMinimalFla();
    const session = new FlaStaticSnapshotRenderSession({
      rasterizer: stallingRasterizer(),
      sourceLookup: sourceLookup(fla),
      wallTimeMs: 10,
    });
    const catalog = await session.catalog(SESSION_ID);
    if (!catalog.ok) throw new Error('catalog should succeed');
    const target = firstTarget(catalog.entries);
    const response = await session.preview(
      FlaStaticSnapshotPreviewRequestSchema.parse({
        format: 'fla-static-snapshot-preview',
        version: 1,
        requestId: PREVIEW_A,
        sessionId: SESSION_ID,
        target,
      }),
    );
    expect(response.ok).toBe(false);
    if (response.ok) throw new Error('timed-out preview must fail');
    expect(response.error.code).toBe('RENDER_TIMEOUT');
    session.close();
  });

  it('rejects catalog/preview for an unknown session', async () => {
    const session = new FlaStaticSnapshotRenderSession({
      rasterizer: resolvingRasterizer(),
      sourceLookup: sourceLookup(await buildMinimalFla()),
    });
    const catalog = await session.catalog('27000000-0000-4000-8000-00000000dead');
    expect(catalog.ok).toBe(false);
    if (catalog.ok) throw new Error('catalog must fail');
    expect(catalog.code).toBe('SESSION_NOT_FOUND');
    const unknown = await session.preview(
      FlaStaticSnapshotPreviewRequestSchema.parse({
        format: 'fla-static-snapshot-preview',
        version: 1,
        requestId: PREVIEW_A,
        sessionId: '27000000-0000-4000-8000-00000000dead',
        target: {
          renderTargetId: 'fla-render-target-deadbeef0001',
          kind: 'scene',
          userLabel: 'x',
          frameCount: 1,
          compatibility: ['degraded'],
        },
      }),
    );
    expect(unknown.ok).toBe(false);
    if (unknown.ok) throw new Error('preview must fail');
    expect(unknown.error.code).toBe('SESSION_NOT_FOUND');
    session.close();
  });

  it('stops in-flight raster work on a session-scoped cancel (Corrective C + B)', async () => {
    const fla = await buildMinimalFla();
    const rasterizer = trackingRasterizer(true);
    const session = new FlaStaticSnapshotRenderSession({
      rasterizer,
      sourceLookup: sourceLookup(fla),
    });
    const catalog = await session.catalog(SESSION_ID);
    if (!catalog.ok) throw new Error('catalog should succeed');
    const target = firstTarget(catalog.entries);
    // A is in flight (rasterizer stalls), so it stays registered as active.
    void session.preview(
      FlaStaticSnapshotPreviewRequestSchema.parse({
        format: 'fla-static-snapshot-preview',
        version: 1,
        requestId: PREVIEW_A,
        sessionId: SESSION_ID,
        target,
      }),
    );
    for (let i = 0; i < 50 && !session.getActiveRequestIds(SESSION_ID).includes(PREVIEW_A); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(session.getActiveRequestIds(SESSION_ID)).toContain(PREVIEW_A);
    // A selection change / supersede issues a session-scoped cancel, which
    // must cancel the still-in-flight raster work (latest-request-wins).
    session.cancel(
      FlaStaticSnapshotCancelRequestSchema.parse({
        format: 'fla-static-snapshot-cancel',
        version: 1,
        sessionId: SESSION_ID,
      }),
    );
    expect(rasterizer.cancelled.has(PREVIEW_A)).toBe(true);
    expect(session.getActiveRequestIds(SESSION_ID)).not.toContain(PREVIEW_A);
    session.close();
  });

  it('propagates an explicit cancel to the rasterizer (Corrective C)', async () => {
    const fla = await buildMinimalFla();
    const rasterizer = trackingRasterizer(true);
    const session = new FlaStaticSnapshotRenderSession({
      rasterizer,
      sourceLookup: sourceLookup(fla),
    });
    const catalog = await session.catalog(SESSION_ID);
    if (!catalog.ok) throw new Error('catalog should succeed');
    const target = firstTarget(catalog.entries);
    void session.preview(
      FlaStaticSnapshotPreviewRequestSchema.parse({
        format: 'fla-static-snapshot-preview',
        version: 1,
        requestId: PREVIEW_A,
        sessionId: SESSION_ID,
        target,
      }),
    );
    for (let i = 0; i < 50 && !session.getActiveRequestIds(SESSION_ID).includes(PREVIEW_A); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    session.cancel(
      FlaStaticSnapshotCancelRequestSchema.parse({
        format: 'fla-static-snapshot-cancel',
        version: 1,
        requestId: PREVIEW_A,
      }),
    );
    expect(rasterizer.cancelled.has(PREVIEW_A)).toBe(true);
    session.close();
  });

  it('invalidates a settled preview in Main on selection change (Corrective B)', async () => {
    const fla = await buildMinimalFla();
    const session = new FlaStaticSnapshotRenderSession({
      rasterizer: resolvingRasterizer(),
      sourceLookup: sourceLookup(fla),
    });
    const catalog = await session.catalog(SESSION_ID);
    if (!catalog.ok) throw new Error('catalog should succeed');
    const target = firstTarget(catalog.entries);
    const response = await session.preview(
      FlaStaticSnapshotPreviewRequestSchema.parse({
        format: 'fla-static-snapshot-preview',
        version: 1,
        requestId: PREVIEW_A,
        sessionId: SESSION_ID,
        target,
      }),
    );
    expect(response.ok).toBe(true);
    // Selection change sends a session-scoped cancel, which must invalidate
    // the already-completed preview in Main (not only clear React state).
    session.cancel(
      FlaStaticSnapshotCancelRequestSchema.parse({
        format: 'fla-static-snapshot-cancel',
        version: 1,
        sessionId: SESSION_ID,
      }),
    );
    expect(session.isLatestAcceptedPreview(SESSION_ID, PREVIEW_A)).toBe(false);
    expect(session.getConfirmedPreview(PREVIEW_A)).toBeNull();
    session.close();
  });

  it('releases previous confirmed bytes when a new preview is accepted (Corrective D)', async () => {
    const fla = await buildMinimalFla();
    const session = new FlaStaticSnapshotRenderSession({
      rasterizer: resolvingRasterizer(),
      sourceLookup: sourceLookup(fla),
    });
    const catalog = await session.catalog(SESSION_ID);
    if (!catalog.ok) throw new Error('catalog should succeed');
    const target = firstTarget(catalog.entries);
    await session.preview(
      FlaStaticSnapshotPreviewRequestSchema.parse({
        format: 'fla-static-snapshot-preview',
        version: 1,
        requestId: PREVIEW_A,
        sessionId: SESSION_ID,
        target,
      }),
    );
    await session.preview(
      FlaStaticSnapshotPreviewRequestSchema.parse({
        format: 'fla-static-snapshot-preview',
        version: 1,
        requestId: PREVIEW_B,
        sessionId: SESSION_ID,
        target,
      }),
    );
    // Only B's bytes remain; A's PNG buffer was released.
    expect(session.getConfirmedPreview(PREVIEW_A)).toBeNull();
    expect(session.getConfirmedPreview(PREVIEW_B)).not.toBeNull();
    session.close();
  });

  it('clears all confirmed state on session invalidation (Corrective D)', async () => {
    const fla = await buildMinimalFla();
    const session = new FlaStaticSnapshotRenderSession({
      rasterizer: resolvingRasterizer(),
      sourceLookup: sourceLookup(fla),
    });
    const catalog = await session.catalog(SESSION_ID);
    if (!catalog.ok) throw new Error('catalog should succeed');
    const target = firstTarget(catalog.entries);
    await session.preview(
      FlaStaticSnapshotPreviewRequestSchema.parse({
        format: 'fla-static-snapshot-preview',
        version: 1,
        requestId: PREVIEW_A,
        sessionId: SESSION_ID,
        target,
      }),
    );
    session.invalidateSession(SESSION_ID);
    expect(session.isLatestAcceptedPreview(SESSION_ID, PREVIEW_A)).toBe(false);
    expect(session.getConfirmedPreview(PREVIEW_A)).toBeNull();
    session.close();
  });

  it('keeps retained preview state bounded across repeated preview/cancel cycles (Corrective D)', async () => {
    const fla = await buildMinimalFla();
    const session = new FlaStaticSnapshotRenderSession({
      rasterizer: resolvingRasterizer(),
      sourceLookup: sourceLookup(fla),
    });
    const catalog = await session.catalog(SESSION_ID);
    if (!catalog.ok) throw new Error('catalog should succeed');
    const target = firstTarget(catalog.entries);
    // 10 cycles of preview -> cancel; retained confirmed map must never
    // grow beyond a single entry per session.
    for (let i = 0; i < 10; i += 1) {
      const requestId = `27000000-0000-4000-8000-0000000000${(i + 10).toString(16).padStart(2, '0')}`;
      await session.preview(
        FlaStaticSnapshotPreviewRequestSchema.parse({
          format: 'fla-static-snapshot-preview',
          version: 1,
          requestId,
          sessionId: SESSION_ID,
          target,
        }),
      );
      session.cancel(
        FlaStaticSnapshotCancelRequestSchema.parse({
          format: 'fla-static-snapshot-cancel',
          version: 1,
          sessionId: SESSION_ID,
        }),
      );
    }
    expect(session.getConfirmedPreviewCount(SESSION_ID)).toBe(0);
    session.close();
  });

  it('cancels the underlying rasterizer work when the wall-clock timeout fires (Corrective C)', async () => {
    const fla = await buildMinimalFla();
    const rasterizer = trackingRasterizer(true);
    const session = new FlaStaticSnapshotRenderSession({
      rasterizer,
      sourceLookup: sourceLookup(fla),
      wallTimeMs: 10,
    });
    const catalog = await session.catalog(SESSION_ID);
    if (!catalog.ok) throw new Error('catalog should succeed');
    const target = firstTarget(catalog.entries);
    await session.preview(
      FlaStaticSnapshotPreviewRequestSchema.parse({
        format: 'fla-static-snapshot-preview',
        version: 1,
        requestId: PREVIEW_A,
        sessionId: SESSION_ID,
        target,
      }),
    );
    // The stalling rasterizer never resolves; the timeout must both settle
    // the caller and stop the underlying work.
    expect(rasterizer.cancelled.has(PREVIEW_A)).toBe(true);
    session.close();
  });
});
