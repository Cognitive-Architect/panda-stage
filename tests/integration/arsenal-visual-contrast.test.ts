import { copyFile, mkdir, mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createDesktopLibraryDirectoryIndex } from '../../src/main/ipc/desktop-automation-library-index';
import { createLibraryVisualSearch } from '../../src/main/ipc/desktop-library-visual';
import { createFlaSymbolBrowser } from '../../src/main/ipc/fla-symbol-browser';
import { selectedSourceVersion } from '../../src/main/services/selected-source-version';
import { createArsenalShelf } from '../../src/main/ipc/arsenal-shelf';
import { FlaLibraryOperationSchema, FlaLibraryResultSchema, type LibraryVisualContrast } from '../../src/shared/fla-library-api';
import { DesktopLibraryCommandSchema } from '../../src/shared/desktop-automation-api';

const face = { x: 0, y: 0, width: 1, height: 0.5 };
const clothing = { x: 0, y: 0.5, width: 1, height: 0.5 };
const contrast: LibraryVisualContrast[] = [
  { aspect: 'appearance', region: face, candidateRegion: face, weight: 2 },
  { aspect: 'color', region: clothing, candidateRegion: clothing, avoid: true },
];

it('separates retained face-area appearance from changed clothing color, with native GUI receipts and one admission per file', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-contrast-')));
  const candidates = path.join(root, 'candidates');
  const index = createDesktopLibraryDirectoryIndex(root), shelf = createArsenalShelf(root);
  const bitmap = (side: number, rgb: readonly number[]) => Buffer.from(Array.from({ length: side * side }, () => rgb).flat());
  const red = [0, 0, 255, 255], blue = [255, 0, 0, 255], green = [0, 255, 0, 255], black = [0, 0, 0, 255];
  // Controlled decoded BGRA patches: three visually distinguishable variants.
  // The real file identity, independent crop request, cache, grant and score paths are not mocked.
  const decode = vi.fn(async (source: string, side: number, _framing: unknown, region?: typeof face) => {
    const name = path.basename(source);
    const sameFace = name !== 'different-face.png';
    const sameClothing = name !== 'changed-clothing.png';
    return bitmap(side, region?.y === 0 ? sameFace ? red : black : region?.y === 0.5 ? sameClothing ? blue : green : black);
  });
  const visual = createLibraryVisualSearch(root, index, decode);
  const browser = createFlaSymbolBrowser(() => undefined, undefined, index, { visual });
  try {
    await mkdir(candidates);
    const fixture = 'tests/fixtures/fla-object-motion/animate-5.png';
    for (const name of ['reference.png', 'candidates/same.png', 'candidates/changed-clothing.png', 'candidates/different-face.png']) {
      await copyFile(fixture, path.join(root, name));
    }
    const version = selectedSourceVersion(await stat(path.join(root, 'reference.png'), { bigint: true }));
    const references = contrast.map(condition => ({ root, relativePath: 'reference.png', expectedSource: version, ...condition }));
    const request = DesktopLibraryCommandSchema.parse({ name: 'library.visual', method: 'color-layout', roots: [candidates], references });
    if (request.name !== 'library.visual') throw Error('Unexpected command.');
    expect(DesktopLibraryCommandSchema.safeParse({ ...request, references: [{ ...references[0], expectedSource: undefined }] }).success).toBe(false);
    const charge = vi.fn((source: string) => source.startsWith(candidates));
    const result = await visual.search(request, new AbortController().signal, undefined, undefined, { mayPreview: shelf.mayPreview, takeVisual: charge });
    expect(result).toMatchObject({ ok: true, data: { method: 'color-layout',
      candidates: [{ relativePath: 'changed-clothing.png', comparisons: [
        { kind: 'reference', referenceIndex: 0, basis: 'whole-appearance', region: face, candidateRegion: face, avoid: false, similarity: 1 },
        { kind: 'reference', referenceIndex: 1, basis: 'palette', region: clothing, candidateRegion: clothing, avoid: true, similarity: 0 },
      ] }, { relativePath: 'same.png' }, { relativePath: 'different-face.png' }] } });
    expect(charge).toHaveBeenCalledTimes(3);
    expect(decode.mock.calls.filter(row => row[0].endsWith('changed-clothing.png')).map(row => row[3])).toEqual([undefined, face, clothing]);
    decode.mockClear();
    const changed = await visual.search({ ...request, references: [references[1]!, references[0]!].map(row => ({ ...row, avoid: !row.avoid })) },
      new AbortController().signal);
    expect(changed).toMatchObject({ data: { candidates: [{ relativePath: 'different-face.png' }, { relativePath: 'same.png' }, { relativePath: 'changed-clothing.png' }] } });
    expect(decode).not.toHaveBeenCalled();
    const native = FlaLibraryOperationSchema.parse({ kind: 'visual', pathFilter: 'candidates/', reference: { relativePath: 'reference.png', sourceVersion: version }, contrast });
    expect(FlaLibraryResultSchema.parse(await browser.read(root, native))).toMatchObject({ kind: 'pictures',
      items: [{ relativePath: 'candidates/changed-clothing.png', comparisons: [
        { similarity: 1, avoid: false }, { similarity: 0, avoid: true },
      ] }, { relativePath: 'candidates/same.png' }, { relativePath: 'candidates/different-face.png' }] });
    // Revocation from inside a new candidate's first crop must stop its
    // remaining crop and prevent any partial scored result from escaping.
    const locked = path.join(candidates, 'locked.png');
    await copyFile(fixture, locked);
    const originalDecode = decode.getMockImplementation()!;
    decode.mockImplementation(async (source, side, framing, region) => {
      if (source === locked && region?.y === 0) await shelf.setAgentPreview(candidates, false);
      return originalDecode(source, side, framing, region);
    });
    decode.mockClear();
    expect(await visual.search({ ...request, search: 'locked.png' }, new AbortController().signal,
      undefined, undefined, shelf)).toMatchObject({ ok: true, data: { candidates: [] } });
    expect(decode.mock.calls.filter(row => row[0] === locked).map(row => row[3])).toEqual([undefined, face]);
    await shelf.setAgentPreview(candidates, true);
    expect(await visual.search({ ...request, references: references.map(row => ({ ...row, expectedSource: 'stale' })) },
      new AbortController().signal)).toMatchObject({ ok: false });
  } finally { browser.close(); await visual.close(); index.close(); shelf.close(); await rm(root, { recursive: true, force: true }); }
});
