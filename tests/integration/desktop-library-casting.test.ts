import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { expect, it } from 'vitest';
import { DesktopLibraryCommandSchema } from '../../src/shared/desktop-automation-api';
import { createHash, randomUUID } from 'node:crypto';
import { createArsenalShelf } from '../../src/main/ipc/arsenal-shelf';
import { createFlaSymbolBrowser } from '../../src/main/ipc/fla-symbol-browser';
import { castDesktopLibrary } from '../../src/main/ipc/desktop-library-casting';
import { createDesktopLibraryDirectoryIndex } from '../../src/main/ipc/desktop-automation-library-index';

async function stage(labels: string[]) {
  const zip = new JSZip();
  zip.file('DOMDocument.xml', '<DOMDocument><timelines><DOMTimeline><layers><DOMLayer><frames>' +
    '<DOMFrame index="0"><elements>' + labels.map(label => '<DOMSymbolInstance libraryItemName="' + label + '"/>').join('') +
    '</elements></DOMFrame></frames></DOMLayer></layers></DOMTimeline></timelines></DOMDocument>');
  return zip.generateAsync({ type: 'nodebuffer' });
}

it('reorders the same cast by preference, distinguishes missing work and avoids colour-only scene directions', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-cast-preference-')));
  const index = createDesktopLibraryDirectoryIndex(root);
  const command = { name: 'library.cast', roots: [root], roles: [
    { id: '演员', must: ['过客'], prefer: ['红衣', '长发'], performanceBeats: [{ phrase: '入座' }, { phrase: '抬头' }] },
    { id: '门口', must: ['门口'] }, { id: '未找到', must: ['手杖'] },
  ] };
  const run = async (preference?: string, limit?: number) => {
    const request = DesktopLibraryCommandSchema.parse({ ...command, preference, limit });
    if (request.name !== 'library.cast') throw Error('Expected casting');
    const response = await castDesktopLibrary(request, new AbortController().signal, index);
    if (!response.ok) throw Error(response.message);
    return response.data as { roles: { groups: { label: string }[] }[]; directions: { direction: string }[] };
  };
  try {
    await writeFile(path.join(root, 'actor.fla'), await stage([
      '过客 红衣 长发 入座', '过客 蓝衣 长发 入座', '过客 蓝衣 长发 抬头',
      '过客 短衫 入座', '门口',
    ]));
    const balanced = await run();
    expect(balanced.roles[0]!.groups[0]).toMatchObject({ label: '过客 蓝衣 长发', missingBeats: [],
      review: { basis: 'name-hints', missingLook: ['红衣'], elapsedMs: null, cost: null } });
    expect(balanced.directions).toMatchObject(['faithful', 'performance', 'explore'].map(direction => ({
      direction, trial: 'unverified', roles: [{ id: '演员' }, { id: '门口', groupIndex: 0 }, { id: '未找到', groupIndex: null }],
    })));
    const look = await run('appearance');
    expect(look.roles[0]!.groups[0]).toMatchObject({ label: '过客 红衣 长发', missingBeats: ['抬头'] });
    expect((await run('performance')).roles[0]!.groups[0]!.label).toBe('过客 蓝衣 长发');
    expect((await run('effort')).roles[0]!.groups[0]!.label).toBe('过客 蓝衣 长发');
    await writeFile(path.join(root, 'second.fla'), await stage(['过客 短发 入座', '过客 短发 抬头']));
    expect((await run('effect', 2)).roles[0]!.groups.map(g => g.label)).toEqual(['过客 蓝衣 长发', '过客 红衣 长发']);
    expect((await run('effect', 1)).roles[0]!.groups.map(g => g.label)).toEqual(['过客 蓝衣 长发']);
    await rm(path.join(root, 'second.fla'));
    expect(DesktopLibraryCommandSchema.safeParse({ ...command, preference: 'forced' }).success).toBe(false);
    await writeFile(path.join(root, 'actor.fla'), await stage([
      '过客 红衣 长发 入座', '过客 绿衣 长发 入座', '门口',
    ]));
    expect((await run()).directions).toHaveLength(1);
  } finally { index.close(); await rm(root, { recursive: true, force: true }); }
});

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

it('opens the same actor profile from a locked choice and from the editor without crossing source, outfit or namespace', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'panda-actor-'));
  const index = createDesktopLibraryDirectoryIndex(root);
  const browser = createFlaSymbolBrowser(() => undefined, undefined, index);
  try {
    await writeFile(path.join(root, 'a.fla'), await stage([
      '甲/剑客 背面', '甲/剑客', '甲/剑客 打坐 受伤', '甲/剑客 红衣 背面', '乙/剑客 背面', '甲/剑客 皱眉',
    ]));
    await writeFile(path.join(root, 'b.fla'), await stage(['甲/剑客 走路']));
    const page = await browser.read(root, { kind: 'search', search: '剑客', file: 'a.fla' });
    if (page?.kind !== 'page') throw Error('Missing page.');
    const pick = page.items.find(item => item.libraryItemName === '甲/剑客 背面')!;
    const { sourceVersion, relativePath, code, libraryItemName } = pick;
    const result = await castDesktopLibrary({ name: 'library.cast', roots: [root], detail: 'full',
      roles: [{ id: 'guest', lock: code }] }, new AbortController().signal, index);
    const expected = { label: '甲/剑客', total: 4, next: null, items: [
      { libraryItemName, code, variant: '背面' }, { libraryItemName: '甲/剑客', variant: '' },
      { variant: '打坐 受伤' }, { variant: '皱眉' },
    ] };
    expect(result).toMatchObject({ data: { roles: [{ groups: [{ profile: expected, choices: [{ code }] }] }] } });
    const request = { kind: 'profile' as const, code, libraryItemName, relativePath, sourceVersion };
    expect(await browser.read(root, request)).toMatchObject({ kind: 'profile', ...expected });
    await expect(browser.read(root, { ...request, sourceVersion: 'stale' })).rejects.toThrow(/来源/);
    await expect(browser.read(root, { ...request, relativePath: 'b.fla' })).rejects.toThrow(/来源/);
  } finally { browser.close(); index.close(); await rm(root, { recursive: true, force: true }); }
});

it('prevents accidental unconstrained scans and ambiguous role labels', () => {
  const cmd = { name: 'library.cast', roots: ['D:/素材'] };
  expect(DesktopLibraryCommandSchema.safeParse({ ...cmd, roles: [{ id: 'a', beats: ['站', '坐'] }] }).success).toBe(true);
  expect(DesktopLibraryCommandSchema.safeParse({ ...cmd, observePerformanceJoins: true, roles: [{ id: 'a', beats: ['站', '坐'] }] }).success).toBe(false);
  expect(DesktopLibraryCommandSchema.safeParse({ ...cmd, observePerformanceJoins: true, roles: [{ id: 'a', performanceBeats: [{ phrase: '站' }, { phrase: '坐' }] }] }).success).toBe(true);
  expect(DesktopLibraryCommandSchema.safeParse({ ...cmd, roles: [{ id: 'a', exclude: ['坏'] }] }).success).toBe(false);
  expect(DesktopLibraryCommandSchema.safeParse({ ...cmd, roles: Array(2).fill({ id: 'a', must: ['坐'] }) }).success).toBe(false);
});

it('keeps manual identity local to the selected versions and gives agent and director the same cross-file actor', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-names-')));
  const index = createDesktopLibraryDirectoryIndex(root);
  const shelf = createArsenalShelf(root, async () => Buffer.from([2]));
  const browser = createFlaSymbolBrowser(() => undefined, undefined, index, { shelf });
  try {
    await writeFile(path.join(root, 'a.fla'), await stage(['甲/剑客 背面', '甲/剑客 挥剑']));
    await writeFile(path.join(root, 'b.fla'), await stage(['乙/剑客 跑步']));
    const page = await browser.read(root, { kind: 'search', search: '剑客' });
    if (page?.kind !== 'page') throw Error('Missing page');
    const back = page.items.find(item => item.libraryItemName.endsWith('背面'))!;
    const run = page.items.find(item => item.libraryItemName.endsWith('跑步'))!;
    const ids: string[] = [];
    for (const row of [back, run]) {
      const sourceDigest = createHash('sha256').update(await readFile(path.join(root, row.relativePath))).digest('hex');
      const kept = await shelf.run(root, { type: 'keep', jobId: randomUUID(), previewId: randomUUID() }, 'director',
        () => ({ ...row, sourcePath: path.join(root, row.relativePath), archiveEntry: undefined, sourceDigest,
          frameCount: 30, frameIndex: 0, originalSize: { width: 400, height: 650 }, pngBase64: 'AAAA' }));
      if (kept.kind !== 'shelf') throw Error('Missing card');
      ids.push(kept.items[0]!.id);
    }
    const { code, relativePath, sourceVersion, libraryItemName } = back;
    const actor = () => browser.read(root, { kind: 'profile', code, relativePath, sourceVersion, libraryItemName });
    expect(await actor()).toMatchObject({ total: 2, items: [{ code }, { libraryItemName: '甲/剑客 挥剑' }] });
    const edits = ids.map(id => ({ id, expected: { actor: null }, change: { actor: '小陆' } }));
    await shelf.run(root, { type: 'batch', edits }, 'director');
    expect(await actor()).toMatchObject({ label: '小陆', recordedAssignment: true, selectedAssignmentVerified: true, total: 2,
      items: [{ code }, { code: run.code, relativePath: 'b.fla' }] });
    const result = await castDesktopLibrary({ name: 'library.cast', roots: [root], detail: 'full',
      roles: [{ id: 'hero', must: ['小陆'], beats: ['背面', '跑步'] }] }, new AbortController().signal, index, shelf);
    expect(result).toMatchObject({ data: { roles: [{ groupCount: 1, groups: [{
      basis: 'recorded-assignment-unverified', missingBeats: [], choices: [
        { code, nextCommand: { params: { relativePath: 'a.fla' } } },
        { code: run.code, nextCommand: { params: { relativePath: 'b.fla' } } },
      ],
    }] }] } });
    const namedBeat = await castDesktopLibrary({ name: 'library.cast', roots: [root],
      roles: [{ id: 'not-an-action', beats: ['小陆'] }] }, new AbortController().signal, index, shelf);
    expect(namedBeat).toMatchObject({ data: { roles: [{ groups: [] }] } });
    await shelf.run(root, { type: 'edit', id: ids[1]!, change: { actor: '另一个演员' } }, 'director');
    expect(await actor()).toMatchObject({ total: 1, label: '小陆', assigned: true, selectedAssignmentVerified: true });
    await shelf.run(root, { type: 'edit', id: ids[1]!, change: { actor: '小陆' } }, 'director');
    await writeFile(path.join(root, 'b.fla'), await stage(['乙/剑客 跑步', '其他人']));
    expect(await actor()).toMatchObject({ total: 1 });
    await shelf.run(root, { type: 'edit', id: ids[0]!, change: { actor: null } }, 'director');
    expect(await actor()).toMatchObject({ label: '甲/剑客', total: 2 });
  } finally { browser.close(); shelf.close(); index.close(); await rm(root, { recursive: true, force: true }); }
});

it('does not treat an old recorded actor assignment as verified when actual FLA bytes changed beneath the retained metadata', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-actor-stale-bytes-')));
  const index = createDesktopLibraryDirectoryIndex(root), shelf = createArsenalShelf(root, async () => Buffer.from([2]));
  const browser = createFlaSymbolBrowser(() => undefined, undefined, index, { shelf });
  try {
    const file = path.join(root, 'same.fla');
    const old = await stage(['同名/剑客 背面']), replacement = await stage(['同名/剑客 背面', '其他不相关']);
    await writeFile(file, replacement);
    const page = await browser.read(root, { kind: 'search', search: '剑客' });
    if (page?.kind !== 'page') throw Error('Missing page');
    const candidate = page.items[0]!;
    // Model a provider/Windows metadata collision while retaining the actual
    // digest of the historical bytes, not the replacement's digest.
    const kept = await shelf.run(root, { type: 'keep', jobId: randomUUID(), previewId: randomUUID() }, 'director', () => ({
      ...candidate, sourcePath: file, sourceDigest: createHash('sha256').update(old).digest('hex'), archiveEntry: undefined,
      frameCount: 2, frameIndex: 0, originalSize: { width: 10, height: 10 }, pngBase64: 'AAAA',
    }));
    if (kept.kind !== 'shelf') throw Error('Missing history');
    await shelf.run(root, { type: 'edit', id: kept.items[0]!.id, change: { actor: '旧演员' } }, 'director');
    const profile = await browser.read(root, { kind: 'profile', code: candidate.code, relativePath: candidate.relativePath,
      sourceVersion: candidate.sourceVersion, libraryItemName: candidate.libraryItemName });
    expect(profile).toMatchObject({ label: '旧演员', recordedAssignment: true });
    expect(profile).not.toHaveProperty('assigned');
    expect(profile).not.toHaveProperty('selectedAssignmentVerified');
    const cast = await castDesktopLibrary({ name: 'library.cast', roots: [root], roles: [{ id: 'selected', must: ['旧演员'] }] },
      new AbortController().signal, index, shelf);
    expect(cast).toMatchObject({ data: { roles: [{ groups: [{ label: '旧演员', basis: 'recorded-assignment-unverified' }] }] } });
  } finally { browser.close(); shelf.close(); index.close(); await rm(root, { recursive: true, force: true }); }
});

it('keeps ordered authored performance name and orientation evidence distinct from missing frames and actual continuity', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-performance-segments-')));
  const index = createDesktopLibraryDirectoryIndex(root);
  try {
    await writeFile(path.join(root, 'first.fla'), await stage(['甲/演员 正面 起步']));
    await writeFile(path.join(root, 'wrong.fla'), await stage(['乙/演员 背面 起步', '乙/演员 背面 落脚', '乙/演员 背面 坐下']));
    await writeFile(path.join(root, 'unknown.fla'), await stage(['丙/演员 正面 起步', '丙/演员 落脚', '丙/演员 正面 背面 坐下']));
    await writeFile(path.join(root, 'matching.fla'), await stage(['丁/演员 正面 起步', '丁/演员 正面 落脚', '丁/演员 正面 坐下',
      '丁/演员 红衣 背面 起步']));
    await writeFile(path.join(root, 'shared.fla'), await stage(['戊/演员 正面 起步 落脚 坐下']));
    const parsed = DesktopLibraryCommandSchema.parse({ name: 'library.cast', roots: [root], detail: 'full', roles: [{
      id: 'sequence', performanceBeats: ['起步', '落脚', '坐下'].map(phrase => ({ phrase, orientation: 'front' })),
    }], limit: 12 });
    if (parsed.name !== 'library.cast') throw Error('Expected cast');
    expect(DesktopLibraryCommandSchema.safeParse({ ...parsed,
      roles: [{ ...parsed.roles[0], beats: ['起步'] }] }).success).toBe(false);
    const result = await castDesktopLibrary(parsed, new AbortController().signal, index);
    if (!result.ok) throw Error(result.message);
    const role = (result.data.roles as Array<{ groups: Array<{ label: string }> }>)[0]!;
    const group = (label: string) => role.groups.find(row => row.label === label);
    expect(group('甲/演员')).toMatchObject({ status: 'partial', missingBeats: ['落脚', '坐下'], continuity: 'unverified',
      performance: { nameConditions: 'partial', appearanceContinuity: 'unverified', contactContinuity: 'unverified',
        segments: [
          { phrase: '起步', status: 'declared-orientation-match', orientationEvidence: ['正面'], missingFrames: null, repairFrames: null,
            candidate: { libraryItemName: '甲/演员 正面 起步', relativePath: 'first.fla' } },
          { phrase: '落脚', status: 'missing-action-name', missingFrames: null, repairFrames: null },
          { phrase: '坐下', status: 'missing-action-name', missingFrames: null, repairFrames: null },
        ] } });
    expect(group('乙/演员')).toMatchObject({ status: 'partial', missingBeats: [], performance: { nameConditions: 'partial', segments:
      ['起步', '落脚', '坐下'].map(phrase => ({ phrase, status: 'declared-orientation-mismatch', orientationEvidence: ['背面'],
        candidate: { relativePath: 'wrong.fla', libraryItemName: '乙/演员 背面 ' + phrase,
          nextCommand: { name: 'library.inspect', params: { relativePath: 'wrong.fla', libraryItemName: '乙/演员 背面 ' + phrase } } },
        missingFrames: null, repairFrames: null })) } });
    expect(group('丙/演员')).toMatchObject({ status: 'partial', performance: { segments: [
      { status: 'declared-orientation-match' }, { status: 'declared-orientation-unknown', orientationEvidence: [] },
      { status: 'declared-orientation-unknown', orientationEvidence: ['正面', '背面'] },
    ] } });
    expect(group('丁/演员')).toMatchObject({ status: 'name-match', continuity: 'unverified', performance: {
      nameConditions: 'complete', appearanceContinuity: 'unverified', contactContinuity: 'unverified',
      segments: ['起步', '落脚', '坐下'].map(phrase => ({ phrase, status: 'declared-orientation-match', missingFrames: null, repairFrames: null })),
    } });
    expect(role.groups[0]?.label).toBe('丁/演员');
    expect(group('丁/演员 红衣')).toMatchObject({ status: 'partial' });
    expect(group('戊/演员')).toMatchObject({ continuity: 'unverified', performance: { nameConditions: 'complete', distinctNamedCandidates: 1 } });
  } finally { index.close(); await rm(root, { recursive: true, force: true }); }
});

it('keeps identical action names in selected directory and ZIP members distinct through manual correction and reopen', async () => {
  const parent = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-flashcut-a01-')));
  const root = path.join(parent, 'selected');
  await mkdir(root);
  const index = createDesktopLibraryDirectoryIndex(parent);
  let shelf = createArsenalShelf(parent, async () => Buffer.from([2]));
  let browser = createFlaSymbolBrowser(() => undefined, undefined, index, { shelf });
  const action = '角色/小渔 皱眉';
  const same = await stage([action]);
  const pack = new JSZip();
  pack.file('甲/动作.fla', same);
  pack.file('乙/动作.fla', same);
  try {
    await writeFile(path.join(parent, 'unselected.fla'), same);
    await writeFile(path.join(root, 'directory.fla'), same);
    await writeFile(path.join(root, 'pack.zip'), await pack.generateAsync({ type: 'nodebuffer' }));
    await writeFile(path.join(root, 'broken.zip'), 'corrupt archive');
    const result = await castDesktopLibrary({ name: 'library.cast', roots: [root], roles: [{ id: 'actor', must: ['小渔'] }], limit: 12 },
      new AbortController().signal, index, shelf);
    expect(result).toMatchObject({ ok: true, data: { diagnostics: [expect.objectContaining({ relativePath: 'broken.zip', code: 'ZIP_UNAVAILABLE' })],
      roles: [{ groupCount: 3 }] } });
    const page = await browser.read(root, { kind: 'search', search: '小渔', file: 'pack.zip' });
    if (page?.kind !== 'page') throw Error('Expected scoped search page');
    expect(page.items).toHaveLength(2);
    expect(new Set(page.items.map(row => row.archiveEntry))).toEqual(new Set(['甲/动作.fla', '乙/动作.fla']));
    expect(new Set(page.items.map(row => row.code)).size).toBe(2);
    const [first, second] = page.items;
    const sourceDigest = createHash('sha256').update(same).digest('hex');
    const ids: string[] = [];
    for (const row of [first!, second!]) {
      if (!row.archiveEntry) throw Error('Expected exact ZIP member identity.');
      const archiveEntry = row.archiveEntry;
      const kept = await shelf.run(root, { type: 'keep', jobId: randomUUID(), previewId: randomUUID() }, 'director', () => ({
        ...row, archiveEntry, sourcePath: path.join(root, 'pack.zip'), sourceDigest, frameCount: 1, frameIndex: 0,
        originalSize: { width: 4, height: 4 }, pngBase64: 'AAAA',
      }));
      if (kept.kind !== 'shelf') throw Error('Expected retained candidate');
      ids.push(kept.items.find(card => card.candidate.archiveEntry === row.archiveEntry)!.id);
    }
    await shelf.run(root, { type: 'batch', edits: ids.map(id => ({ id, change: { actor: '小渔' } })) }, 'director');
    await shelf.run(root, { type: 'edit', id: ids[1]!, change: { actor: '另一演员' } }, 'director');
    browser.close(); shelf.close();
    shelf = createArsenalShelf(parent, async () => Buffer.from([2]));
    browser = createFlaSymbolBrowser(() => undefined, undefined, index, { shelf });
    for (const [row, label] of [[first!, '小渔'], [second!, '另一演员']] as const) {
      const { code, relativePath, sourceVersion, libraryItemName, archiveEntry } = row;
      expect(await browser.read(root, { kind: 'profile', code, relativePath, sourceVersion, libraryItemName, archiveEntry }))
        .toMatchObject({ label, total: 1, selectedAssignmentVerified: true,
          items: [{ code, relativePath, sourceVersion, libraryItemName, archiveEntry }] });
    }
  } finally { browser.close(); shelf.close(); index.close(); await rm(parent, { recursive: true, force: true }); }
});

it('prefers actual catalog composites on tied names, retaining exact competing members and explicit leaf selection', async () => {
  const parent = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-flashcut-a01-structure-')));
  const root = path.join(parent, 'selected');
  await mkdir(root);
  const index = createDesktopLibraryDirectoryIndex(parent);
  const action = '角色/剑客 皱眉';
  const make = async (children: string[]) => {
    const archive = await JSZip.loadAsync(await stage([action]));
    const xml = (name: string, refs: string[]) => '<DOMSymbolItem name="' + name + '">' +
      '<timeline><DOMTimeline><layers><DOMLayer><frames><DOMFrame><elements>' +
      refs.map(ref => '<DOMSymbolInstance libraryItemName="' + ref + '"/>').join('') +
      '</elements></DOMFrame></frames></DOMLayer></layers></DOMTimeline></timeline></DOMSymbolItem>';
    archive.file('LIBRARY/' + action + '.xml', xml(action, children));
    for (const child of children) archive.file('LIBRARY/' + child + '.xml', xml(child, []));
    return archive.generateAsync({ type: 'nodebuffer' });
  };
  const pack = new JSZip();
  const leaf = await make([]);
  const composite = await make(['共用身体', '表情/眉眼']);
  pack.file('甲/动作.fla', leaf);
  pack.file('乙/动作.fla', composite);
  pack.file('坏/动作.fla', 'not a FLA');
  try {
    await writeFile(path.join(root, 'a-leaf.fla'), leaf);
    await writeFile(path.join(root, 'z-pack.zip'), await pack.generateAsync({ type: 'nodebuffer' }));
    await writeFile(path.join(parent, 'unselected.fla'), composite);
    const scan = async (options: { file?: string; lock?: string; prefer?: string[] } = {}) => {
      const request = DesktopLibraryCommandSchema.parse({ name: 'library.cast', roots: [root], scope: 'fla-library',
        detail: 'standard', limit: 12, file: options.file,
        roles: [{ id: 'actor', must: ['剑客'], beats: ['皱眉'], lock: options.lock, prefer: options.prefer }] });
      if (request.name !== 'library.cast') throw Error('Expected casting');
      const result = await castDesktopLibrary(request, new AbortController().signal, index);
      if (!result.ok) throw Error(result.message);
      return result.data as { diagnostics: object[]; roles: { groupCount: number; groups: Array<{
        relativePath: string; archiveEntry?: string; choices: Array<{ code: string; libraryItemName: string }>
      }> }[] };
    };
    const all = await scan();
    const groups = all.roles[0]!.groups;
    expect(groups).toHaveLength(3);
    expect(groups[0]).toMatchObject({ relativePath: 'z-pack.zip', archiveEntry: '乙/动作.fla', continuity: 'unverified',
      choices: [{ libraryItemName: action, structuralHint: { basis: 'catalog-symbol-graph', placement: 'stage',
        directSymbolReferences: 2, samples: ['共用身体', '表情/眉眼'] },
        nextCommand: { params: { relativePath: 'z-pack.zip', archiveEntry: '乙/动作.fla', expectedSource: expect.any(String), libraryItemName: action } } }] });
    expect(groups.slice(1)).toEqual([
      expect.objectContaining({ relativePath: 'a-leaf.fla' }),
      expect.objectContaining({ relativePath: 'z-pack.zip', archiveEntry: '甲/动作.fla' }),
    ]);
    expect(new Set(groups.map(group => group.choices[0]!.code)).size).toBe(3);
    expect(all.diagnostics).toContainEqual(expect.objectContaining({ relativePath: 'z-pack.zip', archiveEntry: '坏/动作.fla', code: 'FLA_STAGE_UNAVAILABLE' }));
    const scoped = await scan({ file: 'z-pack.zip' });
    expect(scoped.roles[0]!.groups.map(group => group.archiveEntry)).toEqual(['乙/动作.fla', '甲/动作.fla']);
    const selected = await scan({ file: 'z-pack.zip', lock: groups[2]!.choices[0]!.code });
    expect(selected.roles[0]!.groups).toMatchObject([{ archiveEntry: '甲/动作.fla',
      choices: [{ code: groups[2]!.choices[0]!.code, structuralHint: { basis: 'catalog-symbol-graph', directSymbolReferences: 0 } }] }]);
    // Same-source pose alternatives also keep their own exact symbol references.
    // A named preference is deliberately stronger than the structural tie-break.
    const otherAction = '角色/剑客 背面 皱眉';
    const multi = await JSZip.loadAsync(composite);
    const otherStage = await JSZip.loadAsync(await stage([otherAction, action]));
    multi.file('DOMDocument.xml', await otherStage.file('DOMDocument.xml')!.async('nodebuffer'));
    multi.file('LIBRARY/' + otherAction + '.xml', '<DOMSymbolItem name="' + otherAction + '"/>');
    await writeFile(path.join(root, 'multi.fla'), await multi.generateAsync({ type: 'nodebuffer' }));
    const alternatives = await scan({ file: 'multi.fla' });
    expect(alternatives.roles[0]!.groups).toMatchObject([{ choices: [
      { libraryItemName: action }, { libraryItemName: otherAction },
    ] }]);
    expect((await scan({ file: 'multi.fla', prefer: ['背面'] })).roles[0]!.groups).toMatchObject([{ choices: [
      { libraryItemName: otherAction }, { libraryItemName: action },
    ] }]);
  } finally { index.close(); await rm(parent, { recursive: true, force: true }); }
});
