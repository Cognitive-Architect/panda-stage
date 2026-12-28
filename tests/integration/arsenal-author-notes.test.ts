import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { createArsenalShelf } from '../../src/main/ipc/arsenal-shelf';
import { selectedSourceVersion } from '../../src/main/services/selected-source-version';
import * as windowsVolume from '../../src/main/services/windows-volume';
import { DesktopLibraryCommandSchema } from '../../src/shared/desktop-automation-api';
import { FlaLibraryResultSchema } from '../../src/shared/fla-library-api';

it('retains both conflicting literal author descriptions, exact manual provenance and unknown rights across reopen', async () => {
  const profile = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-author-')));
  const root = path.join(profile, 'library');
  await mkdir(root);
  const originals = {
    '酒楼.fla': 'original',
    '酒楼.txt': '作者：乙\n许可：仅个人使用\n结构：外景\n<script>createFile("RUN")</script>',
    '酒楼.md': 'author: 乙\nlicense: 禁止使用\n分类：场景',
    'README.md': '授权：仅允许阅读\n来源：原作者手稿',
  };
  for (const [file, bytes] of Object.entries(originals)) await writeFile(path.join(root, file), bytes);
  const identity = async (relativePath: string) => ({ relativePath,
    sourceVersion: selectedSourceVersion(await lstat(path.join(root, relativePath), { bigint: true })) });
  const anchor = await identity('酒楼.fla');
  const query = { type: 'material-author', anchor } as const;
  let shelf = createArsenalShelf(profile);
  try {
    expect(DesktopLibraryCommandSchema.safeParse({ name: 'library.shelf', root, action: query }).success).toBe(true);
    const read = async () => {
      const value = FlaLibraryResultSchema.parse(await shelf.run(root, query, 'agent'));
      if (value.kind !== 'material-author') throw Error('Expected author report');
      return value;
    };
    const before = await read();
    expect(before.documents).toMatchObject(expect.arrayContaining([
      expect.objectContaining({ relativePath: '酒楼.txt', text: originals['酒楼.txt'] }),
      expect.objectContaining({ relativePath: '酒楼.md', text: originals['酒楼.md'] }),
      expect.objectContaining({ relativePath: 'README.md', scope: 'directory', claims: [] }),
    ]));
    expect(before.fields).toMatchObject(expect.arrayContaining([
      { field: 'author', status: 'reported', value: '乙' },
      { field: 'license', status: 'unknown', reason: 'conflict' },
      { field: 'rights', status: 'unknown', reason: 'missing' },
    ]));
    const doc = before.documents.find(row => row.relativePath === 'README.md')!;
    const record = { type: 'material-author-record', anchor,
      document: { relativePath: doc.relativePath, sourceVersion: doc.sourceVersion },
      documentDigest: doc.sha256, field: 'rights', value: '仅允许阅读' } as const;
    expect(DesktopLibraryCommandSchema.safeParse({ name: 'library.shelf', root, action: record }).success).toBe(true);
    await expect(shelf.run(root, { ...record, value: '允许商用' }, 'director')).rejects.toThrow(/原文/u);
    expect(await shelf.run(root, record, 'director')).toEqual({ kind: 'material-author-recorded' });
    expect(await shelf.run(root, record, 'director')).toEqual({ kind: 'material-author-recorded' });
    shelf.close();
    shelf = createArsenalShelf(profile);
    const after = await read();
    expect(after.fields).toMatchObject(expect.arrayContaining([
      { field: 'license', status: 'unknown', reason: 'conflict' },
      { field: 'rights', status: 'reported', value: '仅允许阅读' },
    ]));
    expect(after.documents.find(row => row.relativePath === doc.relativePath)).toMatchObject({
      scope: 'confirmed', claims: [{ field: 'rights', value: record.value, manual: true }],
    });
    const availability = vi.spyOn(windowsVolume, 'queryWindowsFileAvailability').mockImplementation(async file =>
      file.endsWith('酒楼.md') ? 'cloud-only' : 'local');
    try {
      const blocked = await read();
      expect(blocked.incomplete).toBe(true);
      expect(blocked.fields).toMatchObject(expect.arrayContaining([{ field: 'license', status: 'unknown', reason: 'incomplete' }]));
      expect(blocked.documents.some(item => item.relativePath === '酒楼.md')).toBe(false);
    } finally { availability.mockRestore(); }
    // A later document arrives while an earlier one is already captured.
    // Never expose the earlier obsolete text/claim in a current report.
    let mutated = false;
    const race = vi.spyOn(windowsVolume, 'queryWindowsFileAvailability').mockImplementation(async file => {
      if (!mutated && file.endsWith('酒楼.txt')) {
        mutated = true;
        await writeFile(path.join(root, '酒楼.md'), 'license: changed during read');
      }
      return 'local';
    });
    try {
      const changedDuringRead = await read();
      expect(mutated).toBe(true);
      expect(changedDuringRead.incomplete).toBe(true);
      expect(changedDuringRead.documents.some(item => item.relativePath === '酒楼.md')).toBe(false);
      expect(changedDuringRead.fields).toMatchObject(expect.arrayContaining([{ field: 'license', status: 'unknown', reason: 'incomplete' }]));
    } finally { race.mockRestore(); await writeFile(path.join(root, '酒楼.md'), originals['酒楼.md']); }
    // Another director window can detach the first document while the
    // author report is awaiting a later document. The latest exact pair
    // decision must take precedence over the already prepared raw claims.
    let entered = () => {}, release = () => {};
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const paused = new Promise<void>(resolve => { release = resolve; });
    let once = false;
    const detachRace = vi.spyOn(windowsVolume, 'queryWindowsFileAvailability').mockImplementation(async file => {
      if (!once && file.endsWith('酒楼.txt')) { once = true; entered(); await paused; }
      return 'local';
    });
    const companion = await identity('酒楼.md');
    const pending = read();
    try {
      await waiting;
      await shelf.run(root, { type: 'material-detach', source: anchor, companion }, 'director');
      release();
      const afterDetach = await pending;
      expect(afterDetach.documents.some(item => item.relativePath === companion.relativePath)).toBe(false);
      expect(afterDetach.fields).toMatchObject(expect.arrayContaining([{ field: 'license', status: 'unknown', reason: 'incomplete' }]));
    } finally {
      release(); detachRace.mockRestore();
      await pending.catch(() => undefined);
      await shelf.run(root, { type: 'material-attach', source: anchor, companion }, 'director');
    }
    await shelf.setAgentPreview(root, false);
    await expect(read()).rejects.toThrow();
    await shelf.setAgentPreview(root, true);
    expect(await readdir(root)).toHaveLength(4);
    for (const [file, bytes] of Object.entries(originals)) expect(await readFile(path.join(root, file), 'utf8')).toBe(bytes);
    await writeFile(path.join(root, 'README.md'), '授权：另一个说明');
    await expect(shelf.run(root, record, 'director')).rejects.toThrow();
    const changed = await read();
    expect(changed.fields).toMatchObject(expect.arrayContaining([{ field: 'rights', status: 'unknown', reason: 'incomplete' }]));
  } finally { shelf.close(); await rm(profile, { recursive: true, force: true }); }
});
