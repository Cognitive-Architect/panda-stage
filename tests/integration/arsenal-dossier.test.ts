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

it('writes only explicitly selected verified dossier chains to a redacted knowledge handoff, preserving personal backup and receiver edits', async () => {
  const profile = await realpath(await mkdtemp(path.join(tmpdir(), 'arsenal-dossier-handoff-')));
  const root = path.join(profile, 'materials'), dest = path.join(profile, 'recipient');
  await mkdir(root); await mkdir(dest);
  const privateNote = '私人样本，请勿交接';
  const visibleFile = 'approved.png', excludedFile = 'ungranted.png', missingFile = 'missing.png';
  const shelf = createArsenalShelf(profile);
  const receiver = createArsenalShelf(dest);
  const file = path.join(profile, 'share.arsenal');
  const mode = { type: 'backup', file, includeKnowledge: true, knowledgeOnly: true, knowledgeHandoff: true } as const;
  const identity = async (directory: string, relativePath: string) => ({ relativePath,
    sourceVersion: selectedSourceVersion(await lstat(path.join(directory, relativePath), { bigint: true })) });
  const record = async (relativePath: string, value: string) => {
    await writeFile(path.join(root, relativePath), relativePath);
    await shelf.run(root, { type: 'material-dossier-record', anchor: await identity(root, relativePath),
      category: 'prop', entry: { field: 'usage', value }, note: privateNote, basis: 'observed' }, 'director');
  };
  try {
    await record(visibleFile, '可交接用途');
    await record(excludedFile, '未授资料内容');
    await record(missingFile, '原件缺失');
    await rm(path.join(root, missingFile));
    const backup = path.join(profile, 'private.arsenal');
    await shelf.transfer(root, { type: 'backup', file: backup, includeKnowledge: true, knowledgeOnly: true, apply: true });
    expect(await readFile(backup, 'utf8')).toContain(privateNote);
    const inventory = await shelf.transfer(root, mode);
    expect(inventory.knowledgeDossiers?.total).toBe(3);
    expect(JSON.stringify(inventory)).not.toContain(privateNote);
    expect(inventory.knowledge?.dossiers).toBe(0);
    await expect(shelf.transfer(root, { ...mode, apply: true, expectedSourceVersion: inventory.sourceVersion })).rejects.toThrow(/先选定/u);
    const sensitiveId = inventory.knowledgeDossiers!.samples.find(row => row.relativePath === excludedFile)!.id;
    const sensitive = await shelf.transfer(root, { ...mode, knowledgeDossierIds: [sensitiveId] });
    expect(sensitive.knowledgeDossiers?.samples).toMatchObject([{ handoffValues: [
      { value: '未授资料内容', basis: 'observed', enteredBy: 'director', recordedAt: expect.any(Number) },
    ] }]);
    expect(JSON.stringify(sensitive)).not.toContain(privateNote);
    const ids = inventory.knowledgeDossiers!.samples.filter(row => row.relativePath !== excludedFile).map(row => row.id);
    const selected = { ...mode, knowledgeDossierIds: ids };
    const preview = await shelf.transfer(root, selected);
    expect(preview.knowledge).toMatchObject({ dossiers: 2, pending: 1 });
    expect(preview.knowledgeDossiers?.samples).toMatchObject([
      { relativePath: visibleFile, handoffValues: [{ value: '可交接用途', basis: 'observed', enteredBy: 'director' }] },
      { relativePath: missingFile, handoffValues: [] },
    ]);
    await expect(shelf.transfer(root, { ...selected, apply: true, expectedSourceVersion: sensitive.sourceVersion }))
      .rejects.toThrow(/重新预览/u);
    expect(preview.knowledgeSources?.samples).toMatchObject([
      { relativePath: visibleFile, availability: 'verified', rights: 'separate-authorization' },
      { relativePath: missingFile, availability: 'pending', rights: 'separate-authorization' },
    ]);
    expect(JSON.stringify(preview)).not.toContain(excludedFile);
    // Native picker binds purpose and selected chain IDs to the exact
    // preview. A private backup request cannot reuse its handoff plan.
    const { createShelfPicker } = await import('../../src/main/ipc/arsenal-shelf-picker');
    const picker = createShelfPicker({ transfer: shelf.transfer, chooseFile: async () => file });
    const request = { kind: 'shelf-transfer', mode: 'backup', libraryToken: randomUUID(), includeKnowledge: true,
      knowledgeOnly: true, knowledgeHandoff: true } as const;
    const window = {} as Parameters<typeof picker.start>[0], choose = async () => null;
    const initial = await picker.start(window, root, choose, request);
    if (initial.status !== 'shelf-transfer') throw Error('Expected handoff inventory');
    await expect(picker.start(window, root, choose, { ...request, plan: initial.plan, apply: true }))
      .resolves.toMatchObject({ status: 'error' });
    const plan = { ...request, plan: initial.plan, knowledgeDossierIds: ids };
    const chosen = await picker.start(window, root, choose, plan);
    if (chosen.status !== 'shelf-transfer') throw Error('Expected selected handoff preview');
    expect(chosen.report.sourceVersion).toBe(preview.sourceVersion);
    await expect(picker.start(window, root, choose, { ...plan, knowledgeHandoff: undefined, knowledgeDossierIds: undefined }))
      .resolves.toMatchObject({ status: 'error' });
    await expect(picker.start(window, root, choose, { ...plan, knowledgeDossierIds: [ids[0]!], apply: true }))
      .resolves.toMatchObject({ status: 'error' });
    const applied = await picker.start(window, root, choose, { ...plan, apply: true });
    if (applied.status !== 'shelf-transfer') throw Error('Expected saved handoff');
    const saved = applied.report;
    const packageText = await readFile(file, 'utf8');
    expect(saved.bytes).toBe(preview.bytes);
    expect(Buffer.byteLength(packageText)).toBe(preview.bytes);
    expect(packageText).toContain('可交接用途');
    expect(packageText).not.toContain(privateNote);
    expect(packageText).not.toContain(excludedFile);
    expect(packageText).not.toContain('未授资料内容');
    expect(packageText).not.toContain(missingFile);
    expect(packageText).not.toContain(root);
    const restore = { type: 'restore', file, includeKnowledge: true, knowledgeOnly: true } as const;
    expect(await receiver.transfer(dest, restore)).toMatchObject({ knowledge: { pending: 1 } });
    await writeFile(path.join(dest, visibleFile), visibleFile);
    // Separate receiving store, new original bytes, no automatic grant data.
    await receiver.setAgentAccess(dest, { level: 1 });
    const imported = await receiver.transfer(dest, { ...restore, apply: true });
    expect(imported.knowledge).toMatchObject({ added: 1, conflicts: 0 });
    expect(await receiver.transfer(dest, { ...restore, apply: true })).toMatchObject({ knowledge: { existing: 1, added: 0 } });
    const query = { type: 'material-dossier', anchor: await identity(dest, visibleFile), category: 'prop' } as const;
    const result = await receiver.run(dest, query, 'director');
    if (result.kind !== 'material-dossier') throw Error('Expected dossier');
    const current = result.fields.find(row => row.field === 'usage')!.current!;
    expect(current.note).not.toBe(privateNote);
    await receiver.run(dest, { ...query, type: 'material-dossier-record', entry: { field: 'usage', value: '目标已修正' },
      priorId: current.id, note: '目标私人备注', basis: 'observed' }, 'director');
    expect(await receiver.transfer(dest, { ...restore, apply: true })).toMatchObject({ knowledge: { conflicts: 1, added: 0 } });
    expect(await receiver.run(dest, query, 'director')).toMatchObject({ fields: expect.arrayContaining([
      expect.objectContaining({ current: expect.objectContaining({ note: '目标私人备注', entry: { field: 'usage', value: '目标已修正' } }) }),
    ]) });
    expect(await receiver.run(dest, { type: 'access' }, 'director')).toMatchObject({ agentAccess: { level: 1 } });
  } finally { shelf.close(); receiver.close(); await rm(profile, { recursive: true, force: true }); }
}, 15_000);

it('offers only the selected local disagreement and appends its correction without losing edits or reviving access', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'arsenal-conflict-')));
  const source = path.join(root, 'source'), dest = path.join(root, 'dest'), file = path.join(root, 'two.arsenal');
  const shelf = createArsenalShelf(root);
  const anchor = async (directory: string) => ({ relativePath: 'box.png',
    sourceVersion: selectedSourceVersion(await lstat(path.join(directory, 'box.png'), { bigint: true })) });
  const fields = async (directory: string) => {
    const result = await shelf.run(directory, { type: 'material-dossier', anchor: await anchor(directory), category: 'prop' }, 'director');
    if (result.kind !== 'material-dossier') throw Error('Missing dossier');
    return result.fields;
  };
  const usage = async (directory: string) => (await fields(directory)).find(row => row.field === 'usage')!;
  const edit = async (directory: string, value: string) => shelf.run(directory, { type: 'material-dossier-record',
    anchor: await anchor(directory), category: 'prop', entry: { field: 'usage', value }, priorId: (await usage(directory)).current?.id,
    note: '私人备注', basis: 'observed' }, 'director');
  try {
    for (const dir of [source, dest]) { await mkdir(dir); await writeFile(path.join(dir, 'box.png'), 'box'); }
    await edit(source, '定位块');
    await edit(source, '起点');
    await shelf.transfer(source, { type: 'backup', file, includeKnowledge: true, knowledgeOnly: true, apply: true });
    const { createShelfPicker } = await import('../../src/main/ipc/arsenal-shelf-picker');
    const picker = createShelfPicker({ transfer: shelf.transfer, chooseFile: async () => file });
    const window = {} as Parameters<typeof picker.start>[0];
    const request = { kind: 'shelf-transfer', mode: 'restore', includeKnowledge: true, knowledgeOnly: true, libraryToken: randomUUID() } as const;
    const run = (extra = {}) => picker.start(window, dest, async () => null, { ...request, ...extra });
    const selected = async () => {
      const inventory = await run();
      if (inventory.status !== 'shelf-transfer') throw Error('Missing inventory');
      const row = inventory.report.knowledgeDossiers!.samples[0]!;
      expect(row.comparison).toBeUndefined();
      const params = { plan: inventory.plan, knowledgeDossierIds: [row.id] };
      const result = await run(params);
      if (result.status !== 'shelf-transfer') throw Error('Missing preview');
      return { params, report: result.report };
    };
    await shelf.run(dest, { type: 'material-dossier-record', anchor: await anchor(dest), category: 'prop',
      entry: { field: 'support', value: '下沿' }, note: '本机私有', basis: 'observed' }, 'director');
    await run({ ...(await selected()).params, apply: true });
    await edit(dest, '终点');
    await shelf.setAgentAccess(dest, { level: 1 });
    const before = await selected();
    expect(before.report.knowledgeDossiers?.samples[0]?.comparison).toMatchObject({ local: '终点', incoming: ['定位块', '起点'] });
    expect(JSON.stringify(before.report)).not.toContain('私人');
    await run({ ...before.params, apply: true });
    expect((await usage(dest)).current?.entry.value).toBe('终点');
    const stale = await selected();
    await edit(dest, '后来手改');
    const staleId = stale.report.knowledgeDossiers!.samples[0]!.comparison!.priorId;
    expect(await run({ ...stale.params, apply: true, adoptDossier: staleId })).toMatchObject({ status: 'error' });
    const last = (await usage(dest)).current!;
    const accept = { ...(await selected()).params, apply: true, adoptDossier: last.id };
    expect(await run({ ...accept, adoptDossier: staleId })).toMatchObject({ status: 'error' });
    expect(await run(accept)).toMatchObject({ status: 'shelf-transfer', report: { knowledge: { added: 1 } } });
    expect(await run(accept)).toMatchObject({ status: 'error' });
    const merged = await usage(dest);
    expect(merged.current).toMatchObject({ priorId: last.id, entry: { value: '起点' } });
    expect(merged.history.map(row => row.entry.value)).toEqual(['后来手改', '终点', '起点', '定位块']);
    expect((await fields(dest)).find(row => row.field === 'support')?.current?.entry.value).toBe('下沿');
    expect((await selected()).report.knowledge).toMatchObject({ conflicts: 0, existing: 2, added: 0 });
    expect(await shelf.run(dest, { type: 'access' }, 'director')).toMatchObject({ agentAccess: { level: 1 } });
  } finally { shelf.close(); await rm(root, { recursive: true, force: true }); }
});
