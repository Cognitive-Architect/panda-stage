import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { createArsenalShelf } from '../../src/main/ipc/arsenal-shelf';
import { createFlaSymbolBrowser } from '../../src/main/ipc/fla-symbol-browser';
import { DesktopLibraryCommandSchema } from '../../src/shared/desktop-automation-api';
import { FlaLibraryOperationSchema, FlaLibraryResultSchema, type ArsenalCollectionAction } from '../../src/shared/fla-library-api';

it('persists cross-root references and dynamic membership without duplicating choices or disclosing revoked roots', async () => {
  const profile = await realpath(await mkdtemp(path.join(tmpdir(), 'arsenal-collections-')));
  const a = path.join(profile, 'A-originals'), b = path.join(profile, 'B-originals'), c = path.join(profile, 'C');
  await Promise.all([a, b, c].map(folder => mkdir(folder)));
  const thumbnail = async (value: string) => Buffer.from(value, 'base64');
  let shelf = createArsenalShelf(profile, thumbnail);
  try {
    async function retain(root: string, note: string, favorite: boolean) {
      const folder = path.join(root, 'part');
      await mkdir(folder);
      const file = path.join(folder, 'same.fla');
      await writeFile(file, root);
      const saved = await shelf.run(root, { type: 'keep', jobId: randomUUID(), previewId: randomUUID() }, 'director', () => ({
        sourcePath: file, sourceVersion: 'v1', code: '0000ABCD', libraryItemName: '角色/同名',
        frameIndex: 0, frameCount: 2, originalSize: { width: 10, height: 10 }, archiveEntry: undefined, pngBase64: 'AAAA',
      }));
      if (saved.kind !== 'shelf') throw Error('missing retained card');
      const id = saved.items[0]!.id;
      await shelf.run(root, { type: 'edit', id, change: { note, favorite, tags: ['选材'] } }, 'director');
      return id;
    }
    const first = await retain(a, '秘密来源甲', true);
    const second = await retain(b, '来源乙', true);
    expect(first).not.toBe(second);
    const browser = createFlaSymbolBrowser(() => undefined, undefined, undefined, { shelf });
    const created = FlaLibraryResultSchema.parse(await browser.read(a, FlaLibraryOperationSchema.parse({
      kind: 'shelf', action: { type: 'collection-create', name: '跨库角色', group: 'favorites', query: '选材', membership: { mode: 'explicit', ids: [first] } },
    })));
    if (created.kind !== 'collections' || !created.selected) throw Error('no collection');
    const id = created.selected.id;
    expect(created.rows).toMatchObject([{ root: a, currentRoot: true, card: { id: first }, explicit: true, dynamic: false }]);
    browser.close();
    const run = async (root: string, action: ArsenalCollectionAction) => {
      const command = DesktopLibraryCommandSchema.parse({ name: 'library.shelf', root, action });
      if (command.name !== 'library.shelf') throw Error('not shelf');
      const value = FlaLibraryResultSchema.parse(await shelf.run(command.root, command.action as ArsenalCollectionAction, 'agent'));
      if (value.kind !== 'collections') throw Error('not collection');
      return value;
    };
    await expect(run(c, { type: 'collection-add', id, membership: { mode: 'explicit', ids: [first] } })).rejects.toThrow();
    expect(await run(b, { type: 'collection-add', id, membership: { mode: 'dynamic' } })).toMatchObject({
      rows: [
        { root: a, currentRoot: false, card: { id: first }, explicit: true, dynamic: false },
        { root: b, currentRoot: true, card: { id: second }, explicit: false, dynamic: true },
      ],
    });
    // Dynamic filters respond to live choices, explicit references remain independent.
    await shelf.run(a, { type: 'edit', id: first, change: { favorite: false, decision: 'exclude' } }, 'director');
    await shelf.run(b, { type: 'edit', id: second, change: { favorite: false } }, 'director');
    expect((await run(b, { type: 'collection-read', id })).rows.map(row => row.card.id)).toEqual([first]);
    await shelf.run(b, { type: 'edit', id: second, change: { favorite: true } }, 'director');
    shelf.close();
    shelf = createArsenalShelf(profile, thumbnail);
    expect((await run(b, { type: 'collections' })).collections).toMatchObject([{ id }]);
    expect((await run(b, { type: 'collection-read', id })).rows.map(row => row.card.id)).toEqual([first, second]);
    await shelf.setAgentPreview(path.join(a, 'part'), false);
    expect((await run(b, { type: 'collection-read', id })).rows.map(row => row.card.id)).toEqual([second]);
    const directorRead = await shelf.run(b, { type: 'collection-read', id }, 'director');
    expect(directorRead).toMatchObject({ rows: [{ card: { id: first } }, { card: { id: second } }] });
    // A director can still explicitly maintain collections in that source.
    expect(await shelf.run(a, { type: 'collection-add', id, membership: { mode: 'dynamic' } }, 'director'))
      .toMatchObject({ selected: { id }, rows: [{ card: { id: first } }, { card: { id: second } }] });
    await expect(run(a, { type: 'collection-add', id, membership: { mode: 'explicit', ids: [first] } })).rejects.toThrow();
    await shelf.setAgentPreview(path.join(a, 'part'), true);
    expect((await run(b, { type: 'collection-read', id })).rows.map(row => row.card.id)).toEqual([first, second]);
    const alias = path.join(profile, 'alias');
    await symlink(a, alias, process.platform === 'win32' ? 'junction' : 'dir');
    expect((await run(alias, { type: 'collections' })).collections).toEqual([]);
    await expect(run(alias, { type: 'collection-add', id, membership: { mode: 'dynamic' } })).rejects.toThrow();
    await shelf.setAgentPreview(a, false);
    const revoked = await run(b, { type: 'collection-read', id });
    expect(revoked.rows).toMatchObject([{ root: b, card: { id: second } }]);
    expect(JSON.stringify(revoked)).not.toContain('A-originals');
    expect(JSON.stringify(revoked)).not.toContain('秘密来源甲');
    expect(JSON.stringify(revoked)).not.toContain(first);
    expect(JSON.stringify(revoked)).not.toContain('pngBase64');
    await shelf.setAgentPreview(a, true);
    await shelf.setAgentAccess(a, { level: 1 });
    expect((await run(b, { type: 'collection-read', id })).rows.map(row => row.card.id)).toEqual([second]);
    expect(await shelf.run(a, { type: 'list', group: 'all' }, 'director')).toMatchObject({ items: [{ id: first, decision: 'exclude', favorite: false }] });
    expect(await shelf.run(b, { type: 'list', group: 'favorites' }, 'director')).toMatchObject({ items: [{ id: second, favorite: true }] });
  } finally { shelf.close(); await rm(profile, { recursive: true, force: true }); }
});
