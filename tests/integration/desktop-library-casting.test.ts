import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { expect, it } from 'vitest';
import { DesktopLibraryCommandSchema } from '../../src/shared/desktop-automation-api';
import { castDesktopLibrary } from '../../src/main/ipc/desktop-library-casting';
import { createDesktopLibraryDirectoryIndex } from '../../src/main/ipc/desktop-automation-library-index';

async function stage(labels: string[]) {
  const zip = new JSZip();
  zip.file('DOMDocument.xml', '<DOMDocument><timelines><DOMTimeline><layers><DOMLayer><frames>' +
    '<DOMFrame index="0"><elements>' + labels.map(label => '<DOMSymbolInstance libraryItemName="' + label + '"/>').join('') +
    '</elements></DOMFrame></frames></DOMLayer></layers></DOMTimeline></timelines></DOMDocument>');
  return zip.generateAsync({ type: 'nodebuffer' });
}

it('reads one stage per source for a scene and separates missing combinations, preferred poses and ordered beats', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-cast-'));
  const index = createDesktopLibraryDirectoryIndex(root);
  const scan = (fileOffset?: number, fileLimit?: number) => castDesktopLibrary({
    name: 'library.cast', roots: [root], fileOffset, fileLimit, roles: [
      { id: 'guest', must: ['老祖'], any: ['背面', '受伤'], prefer: ['打坐'], exclude: ['少年'] },
      { id: 'hurtBack', must: ['老祖', '受伤', '背面'] },
      { id: 'walk', any: ['老人', '乞丐'], beats: ['走路', '坐'], exclude: ['男孩'] },
      { id: 'bowl', must: ['碗'] },
    ],
  }, new AbortController().signal, index);
  try {
    await writeFile(path.join(root, 'a.fla'), await stage([
      '老祖 背面', '老祖 打坐 受伤', '少年老祖 背面', '乞丐 坐', '乞丐 走路', '乞丐男孩 坐', '老人 走路',
    ]));
    await writeFile(path.join(root, 'b.fla'), await stage(['老人 坐']));
    expect(await scan(0, 1)).toMatchObject({ data: { scan: { filesScanned: 1, nextFileOffset: 1 },
      roles: [{}, {}, {}, { status: 'unsearched' }] } });
    expect(await scan()).toMatchObject({ ok: true, data: { scan: { filesScanned: 2, nextFileOffset: null },
      roles: [
        { id: 'guest', groups: [{ label: '老祖', status: 'name-match', choices: [
          { libraryItemName: '老祖 打坐 受伤', preferred: ['打坐'], nextCommand: { name: 'library.inspect' } },
          { libraryItemName: '老祖 背面' },
        ] }] },
        { id: 'hurtBack', groups: [{ label: '老祖', status: 'split', choices: [{}, {}] }] },
        { id: 'walk', groups: [
          { label: '乞丐', status: 'name-match', beats: [{ phrase: '走路', code: expect.any(String) },
            { phrase: '坐', code: expect.any(String) }], continuity: 'unverified' },
          { label: '老人', status: 'partial' }, { label: '老人', status: 'partial' },
        ] },
        { id: 'bowl', status: 'no-name-match', groups: [] },
      ],
    } });
    expect(await scan(1)).toMatchObject({ data: { roles: [{ status: 'unsearched' }, {}, {}, {}] } });
    const result = await scan();
    if (!result.ok) throw Error(result.message);
    const rows = result.data.roles as Array<{ groups: Array<{ choices: Array<{ code: string }> }> }>;
    const lock = rows[0]!.groups[0]!.choices[1]!.code;
    expect(await castDesktopLibrary({ name: 'library.cast', roots: [root], roles: [{ id: 'selected', lock }] },
      new AbortController().signal, index)).toMatchObject({ data: {
      roles: [{ groups: [{ choices: [{ code: lock, libraryItemName: '老祖 背面' }] }] }],
    } });
  } finally { index.close(); await rm(root, { recursive: true, force: true }); }
});

it('prevents accidental unconstrained scans and ambiguous role labels', () => {
  const cmd = { name: 'library.cast', roots: ['D:/素材'] };
  expect(DesktopLibraryCommandSchema.safeParse({ ...cmd, roles: [{ id: 'a', beats: ['站', '坐'] }] }).success).toBe(true);
  expect(DesktopLibraryCommandSchema.safeParse({ ...cmd, roles: [{ id: 'a', exclude: ['坏'] }] }).success).toBe(false);
  expect(DesktopLibraryCommandSchema.safeParse({ ...cmd, roles: Array(2).fill({ id: 'a', must: ['坐'] }) }).success).toBe(false);
});
