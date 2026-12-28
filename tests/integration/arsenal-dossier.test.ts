import { mkdtemp, mkdir, lstat, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { createArsenalShelf } from '../../src/main/ipc/arsenal-shelf';
import { selectedSourceVersion } from '../../src/main/services/selected-source-version';
import { DesktopLibraryCommandSchema } from '../../src/shared/desktop-automation-api';

it('keeps unknown typed fields, explicit observed/reported trial and versioned correction history after reopening', async () => {
  const profile = await realpath(await mkdtemp(path.join(tmpdir(), 'arsenal-dossier-')));
  const root = path.join(profile, 'materials');
  await mkdir(root);
  const file = path.join(root, '椅子.png'), original = 'chair artwork';
  await writeFile(file, original);
  const identity = async () => ({ relativePath: '椅子.png', sourceVersion: selectedSourceVersion(await lstat(file, { bigint: true })) });
  const anchor = await identity();
  const query = { type: 'material-dossier', anchor, category: 'prop' } as const;
  const record = { type: 'material-dossier-record', anchor, category: 'prop', entry: { field: 'seatHeightPx', value: 42 },
    note: '导演按原图像素量取，未经试坐', basis: 'observed' } as const;
  let shelf = createArsenalShelf(profile);
  try {
    expect(DesktopLibraryCommandSchema.safeParse({ name: 'library.shelf', root, action: record }).success).toBe(true);
    expect(DesktopLibraryCommandSchema.safeParse({ name: 'library.shelf', root, action: { ...record, entry: { field: 'seatHeightPx', value: '高' } } }).success).toBe(false);
    const read = async () => {
      const value = await shelf.run(root, query, 'director');
      if (value.kind !== 'material-dossier') throw Error('Expected dossier');
      return value;
    };
    const empty = await read();
    expect(empty.fields).toHaveLength(5);
    expect(empty.fields.every(row => row.status === 'unknown' && row.current === undefined)).toBe(true);
    await shelf.run(root, record, 'director');
    const initial = (await read()).fields.find(row => row.field === 'seatHeightPx')!.current!;
    expect(initial).toMatchObject({ entry: { field: 'seatHeightPx', value: 42 }, basis: 'observed', enteredBy: 'director' });
    await expect(shelf.run(root, { ...record, entry: { field: 'seatHeightPx', value: 46 } }, 'director')).rejects.toThrow(/档案已变化/u);
    await shelf.run(root, { ...record, entry: { field: 'seatHeightPx', value: 46 }, priorId: initial.id,
      basis: 'trial-reported', note: '人工试坐后修正；无确认成片' }, 'director');
    await expect(shelf.run(root, { ...record, entry: { field: 'actor', value: '某演员' }, basis: 'trial-reported', relatedUseId: randomUUID() }, 'agent')).rejects.toThrow(/确切/u);
    await shelf.run(root, { ...record, entry: { field: 'orientation', value: 'left' }, note: '助手记录原图方向' }, 'agent');
    shelf.close(); shelf = createArsenalShelf(profile);
    const after = await read();
    expect(after.fields).toMatchObject(expect.arrayContaining([
      expect.objectContaining({ field: 'seatHeightPx', status: 'trial-reported', current: expect.objectContaining({
        entry: { field: 'seatHeightPx', value: 46 }, priorId: initial.id, note: '人工试坐后修正；无确认成片',
      }), history: [initial] }),
      expect.objectContaining({ field: 'orientation', current: expect.objectContaining({ enteredBy: 'agent' }) }),
      { field: 'actor', status: 'unknown', history: [] },
    ]));
    await shelf.setAgentPreview(root, false);
    await expect(shelf.run(root, query, 'agent')).rejects.toThrow();
    await shelf.setAgentPreview(root, true);
    expect(await readFile(file, 'utf8')).toBe(original);
    await writeFile(file, 'updated artwork');
    const changed = await shelf.run(root, { ...query, anchor: await identity() }, 'director');
    expect(changed).toMatchObject({ kind: 'material-dossier', previousVersionRecords: 3,
      previous: expect.arrayContaining([expect.objectContaining({ record: expect.objectContaining({ id: initial.id,
        note: record.note }) })]), fields: expect.arrayContaining([{ field: 'seatHeightPx', status: 'unknown', history: [] }]) });
  } finally { shelf.close(); await rm(profile, { recursive: true, force: true }); }
});
