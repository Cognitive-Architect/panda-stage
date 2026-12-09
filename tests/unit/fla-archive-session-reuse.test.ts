import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import {
  indexFlaArchive,
  readFlaArchiveEntryTextAsync,
} from '../../src/main/services/fla-import-preflight-service';
import { prepareFlaStaticSnapshotDisplaySource } from '../../src/main/services/fla-static-snapshot-svg-builder';

async function buildMinimalDeflatedFlaBytes(): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file(
    'DOMDocument.xml',
    `<DOMDocument width="550" height="400" frameRate="24">
      <symbols><Include href="Box.xml"/></symbols>
      <timelines><DOMTimeline name="Scene 1"><layers><DOMLayer name="L1"><frames>
        <DOMFrame index="0" duration="1"><elements>
          <DOMSymbolInstance libraryItemName="Box"/>
        </elements></DOMFrame>
      </frames></DOMLayer></layers></DOMTimeline></timelines>
    </DOMDocument>`,
  );
  zip.file(
    'LIBRARY/Box.xml',
    `<DOMSymbolItem name="Box" symbolType="graphic">
      <timeline><DOMTimeline name="Box"><layers><DOMLayer name="Shape"><frames>
        <DOMFrame index="0" duration="1"><elements>
          <DOMShape><fills><FillStyle index="1"><SolidColor color="#ff0000"/></FillStyle></fills>
            <edges><Edge fillStyle1="1" edges="!0 0|200 0|200 200|0 200|0 0"/></edges>
          </DOMShape>
        </elements></DOMFrame>
      </frames></DOMLayer></layers></DOMTimeline></timeline>
    </DOMSymbolItem>`,
  );
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
}

describe('FLA archive async reader (R001) and session entry-index reuse (R003)', () => {
  it('reads deflated entries asynchronously and enforces the output byte budget', async () => {
    const bytes = await buildMinimalDeflatedFlaBytes();
    const { entries } = indexFlaArchive(bytes);
    const docEntry = entries.find((e) => e.name === 'DOMDocument.xml')!;
    const text = await readFlaArchiveEntryTextAsync(bytes, docEntry);
    expect(text).toContain('<DOMDocument');
    await expect(readFlaArchiveEntryTextAsync(bytes, docEntry, 10)).rejects.toThrow(
      /could not be safely inflated/u,
    );
  });

  it('reuses prevalidated session entries without re-walking the ZIP central directory', async () => {
    const bytes = await buildMinimalDeflatedFlaBytes();
    const { entries } = indexFlaArchive(bytes);

    // Zero out the EOCD signature in a copy whose local entry payloads remain
    // intact: if prepareFlaStaticSnapshotDisplaySource re-walked the central
    // directory via indexFlaArchive, it would fail with EOCD missing.
    const withoutEocd = new Uint8Array(bytes);
    for (let i = withoutEocd.byteLength - 22; i >= 0; i -= 1) {
      if (
        withoutEocd[i] === 0x50 &&
        withoutEocd[i + 1] === 0x4b &&
        withoutEocd[i + 2] === 0x05 &&
        withoutEocd[i + 3] === 0x06
      ) {
        withoutEocd[i] = 0;
        break;
      }
    }

    const fallback = await prepareFlaStaticSnapshotDisplaySource(withoutEocd, 'preview');
    expect(fallback.ok).toBe(false);

    const reused = await prepareFlaStaticSnapshotDisplaySource(
      withoutEocd,
      'preview',
      undefined,
      entries,
    );
    expect(reused.ok).toBe(true);
  });

  it('aborts cleanly when execution.shouldContinue() turns false mid-extraction', async () => {
    const bytes = await buildMinimalDeflatedFlaBytes();
    const { entries } = indexFlaArchive(bytes);
    let checks = 0;
    const cancelled = await prepareFlaStaticSnapshotDisplaySource(
      bytes,
      'preview',
      {
        shouldContinue: () => {
          checks += 1;
          return false;
        },
        yieldToEventLoop: async () => undefined,
      },
      entries,
    );
    expect(cancelled.ok).toBe(false);
    expect(checks).toBeGreaterThan(0);
  });
});
