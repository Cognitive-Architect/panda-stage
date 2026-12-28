import { copyFile, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { expect, it, vi } from 'vitest';
import { CharacterService, LayerService, ShotService, type Project } from '../../src/domain';
import { ProjectService } from '../../src/main/services/ProjectService';
import { createDesktopAutomationSeries } from '../../src/main/ipc/desktop-automation-series';
import { createDesktopLibraryDirectoryIndex } from '../../src/main/ipc/desktop-automation-library-index';
import { createArsenalShelf } from '../../src/main/ipc/arsenal-shelf';
import { createFlaSymbolBrowser } from '../../src/main/ipc/fla-symbol-browser';
import { castDesktopLibrary } from '../../src/main/ipc/desktop-library-casting';
import { DesktopLibraryCommandSchema } from '../../src/shared/desktop-automation-api';
import { DesktopSeriesCommandSchema, type DesktopSeriesCommand } from '../../src/shared/desktop-automation-series-api';

async function stage(labels: string[]) {
  const zip = new JSZip();
  zip.file('DOMDocument.xml', '<DOMDocument><timelines><DOMTimeline><layers><DOMLayer><frames>' +
    '<DOMFrame index="0"><elements>' + labels.map(label => '<DOMSymbolInstance libraryItemName="' + label + '"/>').join('') +
    '</elements></DOMFrame></frames></DOMLayer></layers></DOMTimeline></timelines></DOMDocument>');
  return zip.generateAsync({ type: 'nodebuffer' });
}

it('accepts the new story evidence pin without dropping existing closeout commands at the actual command boundary', () => {
  const base = { name: 'series.continuity' as const, seriesId: 's', episodeId: 'e1' };
  const liveQuery = { ...base, action: 'query' as const, openingShotId: randomUUID(), storyEvidencePin: true as const,
    identityIds: ['cast'], storyTime: 0, openingSession: { sessionId: randomUUID(), projectId: randomUUID(), instanceId: 1, expectedRevision: 7 } };
  const savedQuery = { ...liveQuery, openingSession: undefined };
  for (const request of [
    { ...base, action: 'suggest-closeout' },
    { ...base, action: 'decide-closeout', shotId: randomUUID(), token: 'f'.repeat(64), decision: 'keep', recordedBy: 'director' },
    { ...base, action: 'query', storyEvidencePin: true, identityIds: ['cast'], storyTime: 0 },
    liveQuery, { ...savedQuery, castStyleScope: 'shot' },
  ]) expect(DesktopSeriesCommandSchema.parse(request)).toEqual(request);
  expect(DesktopSeriesCommandSchema.safeParse({ ...liveQuery, castStyleScope: 'shot' }).success).toBe(false);
});

it('orders same and variant profiles differently and presents distinct name/source groups for exploration', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-cast-purpose-')));
  const index = createDesktopLibraryDirectoryIndex(root), browser = createFlaSymbolBrowser(() => undefined, undefined, index);
  try {
    await writeFile(path.join(root, 'a.fla'), await stage(['甲/剑客 背面', '甲/剑客 挥剑', '甲/剑客', '乙/剑客 走路']));
    const page = await browser.read(root, { kind: 'search', search: '剑客' });
    if (page?.kind !== 'page') throw Error('Missing page');
    const anchor = page.items.find(row => row.libraryItemName === '甲/剑客 背面')!;
    const request = { kind: 'profile' as const, code: anchor.code, libraryItemName: anchor.libraryItemName,
      relativePath: anchor.relativePath, sourceVersion: anchor.sourceVersion };
    expect(await browser.read(root, { ...request, purpose: 'same' })).toMatchObject({
      kind: 'profile', rankingBasis: 'exact-selected-first', items: [{ code: anchor.code }, {}, {}],
    });
    expect(await browser.read(root, { ...request, purpose: 'variant' })).toMatchObject({
      kind: 'profile', rankingBasis: 'different-author-name-first', items: [
        { libraryItemName: '甲/剑客 挥剑' }, { libraryItemName: '甲/剑客' }, { code: anchor.code },
      ],
    });
    const base = { name: 'library.cast' as const, roots: [root], detail: 'full' as const };
    expect(await castDesktopLibrary({ ...base, roles: [{ id: 'actor', must: ['剑客'], purpose: 'explore' }] }, new AbortController().signal, index))
      .toMatchObject({ ok: true, data: { roles: [{ groups: [
        { label: '甲/剑客', rankingBasis: 'separate-source-name-groups-first', choices: [expect.any(Object)] },
        { label: '乙/剑客', choices: [expect.any(Object)], basis: 'source-and-name', continuity: 'unverified' },
      ] }] } });
    expect(DesktopLibraryCommandSchema.safeParse({ ...base, roles: [{ id: 'actor', must: ['剑客'], purpose: 'same' }] }).success).toBe(false);
    // Structured ordered performance evidence has precedence over merely
    // showing one candidate per exploration group.
    const performance = await castDesktopLibrary({ ...base, roles: [{ id: 'sequence', purpose: 'explore',
      performanceBeats: [{ phrase: '挥剑' }, { phrase: '背面', orientation: 'back' }] }] }, new AbortController().signal, index);
    expect(performance).toMatchObject({ ok: true, data: { roles: [{ groups: [{ label: '甲/剑客',
      choices: [{ libraryItemName: '甲/剑客 挥剑' }, { libraryItemName: '甲/剑客 背面' }],
      performance: { segments: [{ status: 'action-name-match', missingFrames: null },
        { status: 'declared-orientation-match', orientationEvidence: ['背面'], repairFrames: null }] },
    }] }] } });

  } finally { browser.close(); index.close(); await rm(root, { recursive: true, force: true }); }
});

it('prefers a different author name over a same-name duplicate in a recorded actor group without conflating original sources', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-variant-purpose-')));
  const index = createDesktopLibraryDirectoryIndex(root), shelf = createArsenalShelf(root, async () => Buffer.from([2]));
  const browser = createFlaSymbolBrowser(() => undefined, undefined, index, { shelf });
  try {
    for (const [file, name] of [['a.fla', '甲/剑客 背面'], ['b.fla', '甲/剑客 背面'], ['c.fla', '甲/剑客 挥剑']]) {
      await writeFile(path.join(root, file!), await stage([name!]));
    }
    const page = await browser.read(root, { kind: 'search', search: '剑客' });
    if (page?.kind !== 'page') throw Error('Missing page');
    const ids: string[] = [];
    for (const row of page.items) {
      const sourcePath = path.join(root, row.relativePath), sourceDigest = createHash('sha256').update(await readFile(sourcePath)).digest('hex');
      const kept = await shelf.run(root, { type: 'keep', jobId: randomUUID(), previewId: randomUUID() }, 'director',
        () => ({ ...row, sourcePath, archiveEntry: undefined, sourceDigest,
          frameCount: 30, frameIndex: 0, originalSize: { width: 400, height: 650 }, pngBase64: 'AAAA' }));
      if (kept.kind !== 'shelf') throw Error('Missing card');
      ids.push(kept.items[0]!.id);
    }
    await shelf.run(root, { type: 'batch', edits: ids.map(id => ({ id, expected: { actor: null }, change: { actor: '试镜角色' } })) }, 'director');
    const { code, libraryItemName, relativePath, sourceVersion } = page.items.find(row => row.relativePath === 'a.fla')!;
    const profile = await browser.read(root, { kind: 'profile', code, libraryItemName, relativePath, sourceVersion, purpose: 'variant' });
    expect(profile).toMatchObject({ kind: 'profile', recordedAssignment: true, selectedAssignmentVerified: true, rankingBasis: 'different-author-name-first',
      items: [{ relativePath: 'c.fla', libraryItemName: '甲/剑客 挥剑' }, { relativePath: 'b.fla', libraryItemName }, { relativePath: 'a.fla', code }] });
  } finally { browser.close(); shelf.close(); index.close(); await rm(root, { recursive: true, force: true }); }
});

it('checks retained stage coverage after the final story-context await, not before revocation or source changes', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-cast-coverage-')));
  const index = createDesktopLibraryDirectoryIndex(root), shelf = createArsenalShelf(root, async () => Buffer.from([1]));
  const browser = createFlaSymbolBrowser(() => undefined, undefined, index, { shelf });
  try {
    const file = path.join(root, 'actor.fla'), bytes = await stage(['剑客 蓝衣']);
    await writeFile(file, bytes);
    const page = await browser.read(root, { kind: 'search', search: '剑客' });
    if (page?.kind !== 'page' || !page.items[0]) throw Error('Missing source');
    const kept = await shelf.run(root, { type: 'keep', jobId: randomUUID(), previewId: randomUUID() }, 'director',
      () => ({ ...page.items[0]!, archiveEntry: page.items[0]!.archiveEntry, sourcePath: file, sourceDigest: createHash('sha256').update(bytes).digest('hex'),
        frameCount: 1, frameIndex: 0, originalSize: { width: 1, height: 1 }, pngBase64: 'AAAA' }));
    if (kept.kind !== 'shelf') throw Error('Missing retained card');
    await shelf.run(root, { type: 'edit', id: kept.items[0]!.id, expected: { actor: null }, change: { actor: '剑客' } }, 'director');
    const cmd = DesktopLibraryCommandSchema.parse({ name: 'library.cast', roots: [root],
      continuityContext: { seriesId: 'story', episodeId: 'ep', openingShotId: randomUUID(), storyTime: 200 },
      roles: [{ id: 'lead', must: ['剑客'], purpose: 'continue', continuityIdentityId: 'hero' }] });
    if (cmd.name !== 'library.cast') throw Error('Wrong command');
    const run = (duringFinal: () => Promise<void>) => {
      let calls = 0;
      return castDesktopLibrary(cmd, new AbortController().signal, index, shelf, undefined, async () => {
        if (++calls === 2) await duringFinal();
        return { ok: true, data: { storyEvidenceToken: '1'.repeat(64), boundIdentityIds: ['hero'], facts: [], nextOffset: null } };
      });
    };
    expect(await run(async () => {})).toMatchObject({ ok: true, data: { stageCoverage: { discovered: 1, visualObserved: 1, recognized: 1, evidenceUnknown: 0 } } });
    expect(await run(async () => { await shelf.setAgentPreview(root, false); })).toMatchObject({
      ok: true, data: { stageCoverage: { visualObserved: 0, recognized: 0, evidenceUnknown: 1 } } });
    await shelf.setAgentPreview(root, true);
    expect(await run(async () => { await writeFile(file, await stage(['剑客 不同版本'])); })).toMatchObject({
      ok: true, data: { stageCoverage: { visualObserved: 0, recognized: 0, evidenceUnknown: 1 } } });
  } finally { browser.close(); index.close(); shelf.close(); await rm(root, { recursive: true, force: true }); }
});

it('uses real saved series story declarations and explicit prior time for weak name hints without certifying asset state or removing exceptions', async () => {
  const folder = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-cast-series-')));
  const root = path.join(folder, 'episode.pandastage'), index = createDesktopLibraryDirectoryIndex(folder);
  try {
    const projects = new ProjectService(), initial = await projects.create(root, { name: '当前集' });
    const assetId = randomUUID();
    await copyFile('tests/fixtures/fla-object-motion/animate-5.png', path.join(root, 'assets', 'actor.png'));
    const assetProject: Project = { ...initial.project, assets: [{ id: assetId, name: '参考形象', kind: 'image',
      relativePath: 'assets/actor.png', mimeType: 'image/png', width: 10, height: 10, usage: 'character', keywords: [] }] };
    const character = new CharacterService().create(assetProject, { name: '剑客', expressions: [{ name: '默认', assetId }] });
    const actor = character.characters[0]!;
    if (actor.mode !== 'single-image') throw Error('Expected fixture actor');
    const withShot = new ShotService().create(character, { name: '开镜', durationMs: 1000 });
    const shotId = withShot.shots.at(-1)!.id;
    const placed = new LayerService().createFromAsset(withShot, shotId, { version: 2, type: 'character-expression',
      characterId: actor.id, expressionId: actor.defaultExpressionId, assetId, position: { x: 120, y: 180 } });
    const saved = await projects.save(root, placed.project);
    const readLiveOpeningSnapshot = vi.fn(() => ({ project: saved.project, revision: 7, openInstanceId: 1, dirty: true }));
    const series = createDesktopAutomationSeries({ userData: path.join(folder, 'data'), projectService: projects, readLiveOpeningSnapshot });
    type Action = DesktopSeriesCommand extends infer C ? C extends DesktopSeriesCommand ? Omit<C, 'name' | 'seriesId'> : never : never;
    const send = async (action: Action) => {
      const result = await series({ name: 'series.continuity', seriesId: 'story', ...action });
      if (!result.ok) throw Error(result.message);
      return result.data;
    };
    await send({ action: 'link-episode', episode: { episodeId: 'ep', projectId: saved.project.id, projectRoot: root,
      label: '当前集', productionOrder: 1, story: { start: 0, end: 500 } } });
    await send({ action: 'bind', binding: { identityId: 'hero', label: '剑客', kind: 'character', episodeId: 'ep', objectId: actor.id } });
    for (const [topic, old, next] of [['服装', '红衣', '蓝衣'], ['伤势', '健康', '受伤'], ['道具', '持剑', '空手']]) {
      await send({ action: 'record', factId: topic + '-old', kind: 'story-declaration', declaredBy: '导演', value: old!,
        context: { identityId: 'hero', episodeId: 'ep', topic: topic!, story: { start: 0, end: 150 } } });
      await send({ action: 'record', factId: topic + '-new', kind: 'story-declaration', declaredBy: '导演', value: next!,
        context: { identityId: 'hero', episodeId: 'ep', topic: topic!, story: { start: 150, end: 500 } } });
    }
    await send({ action: 'record', factId: '猜测', kind: 'creative-inference', declaredBy: '提示', value: '黄金衣',
      context: { identityId: 'hero', episodeId: 'ep', topic: '服装', story: { start: 150, end: 500 } } });
    await writeFile(path.join(folder, 'candidate.fla'), await stage(['剑客 红衣 健康 持剑', '剑客 未知造型', '剑客 蓝衣 受伤 空手', '剑客 黄金衣']));
    const cmd = DesktopLibraryCommandSchema.parse({ name: 'library.cast', roots: [folder], detail: 'full', limit: 12,
      continuityContext: { seriesId: 'story', episodeId: 'ep', openingShotId: shotId, storyTime: 200, priorStoryTime: 100 },
      roles: [{ id: 'lead', must: ['剑客'], purpose: 'continue', continuityIdentityId: 'hero' }] });
    if (cmd.name !== 'library.cast') throw Error('Unexpected command');
    const result = await castDesktopLibrary(cmd, new AbortController().signal, index, undefined, undefined, series);
    expect(result).toMatchObject({ ok: true, data: { continuityEvidence: 'declared-facts-and-author-name-hints-only',
      storyContext: { status: 'declared', current: expect.arrayContaining([expect.objectContaining({ id: '服装-new' })]),
        prior: expect.arrayContaining([expect.objectContaining({ id: '伤势-old' })]) },
      roles: [{ groups: [
        { continuity: 'unverified', choices: [{ libraryItemName: '剑客 蓝衣 受伤 空手', storyNameHint: { status: 'name-support', matched: expect.arrayContaining([
          expect.objectContaining({ id: '服装-new' }), expect.objectContaining({ id: '伤势-new' }),
          expect.objectContaining({ id: '道具-new' }),
        ]) } }] },
        { choices: [{ libraryItemName: '剑客 未知造型', storyNameHint: { status: 'unknown' } }] },
        { choices: [{ libraryItemName: '剑客 黄金衣', storyNameHint: { status: 'unknown' } }] },
        { choices: [{ libraryItemName: '剑客 红衣 健康 持剑', nextCommand: { name: 'library.inspect' },
          storyNameHint: { status: 'potential-name-conflict', conflicting: expect.arrayContaining([
            { expected: expect.objectContaining({ id: '服装-new' }), prior: expect.objectContaining({ id: '服装-old' }) },
            { expected: expect.objectContaining({ id: '伤势-new' }), prior: expect.objectContaining({ id: '伤势-old' }) },
          ]) } }] },
      ] }] } });
    if (!result.ok) throw Error('Missing declared report');
    const declaredRoles = result.data.roles as Array<{ groups: Array<{ choices: Array<{ storyNameHint: { matched: { id: string }[] } }> }> }>;
    expect(declaredRoles[0]!.groups[0]!.choices[0]!.storyNameHint.matched.map(fact => fact.id).sort())
      .toEqual(['服装-new', '伤势-new', '道具-new'].sort());
    // An overlapping contradictory story declaration disqualifies that topic
    // from weak name ranking, regardless of candidate file names.
    await send({ action: 'record', factId: '另一衣着', kind: 'story-declaration', declaredBy: '导演', value: '黄衣',
      context: { identityId: 'hero', episodeId: 'ep', topic: '服装', story: { start: 150, end: 500 } } });
    const contradictory = await castDesktopLibrary(cmd, new AbortController().signal, index, undefined, undefined, series);
    expect(contradictory).toMatchObject({ data: { storyContext: { current: expect.arrayContaining([
      expect.objectContaining({ id: '服装-new', conflicts: ['另一衣着'] }),
    ]) } } });
    if (!contradictory.ok) throw Error('Missing current report');
    const roles = contradictory.data.roles as Array<{ groups: Array<{ choices: Array<{ storyNameHint: { matched: { id: string }[] } }> }> }>;
    expect(roles[0]!.groups[0]!.choices[0]!.storyNameHint.matched.map(fact => fact.id).sort())
      .toEqual(['伤势-new', '道具-new'].sort());
    // The existing Main scanner pauses after the initial real series query.
    // Change the actual saved declaration while scanning; stale facts and
    // their former ranking must not leave the cast query.
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const originalRead = index.read;
    let stopped = false;
    const pause = vi.spyOn(index, 'read').mockImplementation(async (...args) => {
      if (!stopped) { stopped = true; enter(); await waiting; }
      return originalRead(...args);
    });
    const stale = castDesktopLibrary(cmd, new AbortController().signal, index, undefined, undefined, series);
    await entered;
    try {
      await send({ action: 'record', factId: '伤势-new', kind: 'story-declaration', declaredBy: '导演', value: '康复',
        context: { identityId: 'hero', episodeId: 'ep', topic: '伤势', story: { start: 150, end: 500 } } });
    } finally { release(); }
    expect(await stale).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    pause.mockRestore();
    const fresh = await castDesktopLibrary(cmd, new AbortController().signal, index, undefined, undefined, series);
    expect(fresh).toMatchObject({ ok: true, data: { storyContext: { current: expect.arrayContaining([
      expect.objectContaining({ id: '伤势-new', state: expect.objectContaining({ value: '康复' }) }),
    ]) } } });

    // The same candidate pool can now switch scoped style evidence without
    // converting author labels into observed art or plot facts.
    for (const [factId, value, start, end] of [['style-early', '水墨', 0, 150], ['style-current', '像素', 150, 500]] as const) {
      await send({ action: 'record', factId, kind: 'story-declaration', declaredBy: '导演', value,
        context: { identityId: 'hero', episodeId: 'ep', topic: '画风', story: { start, end } } });
    }
    const otherRoot = path.join(folder, 'other.pandastage');
    const other = await projects.create(otherRoot, { name: '另一集' });
    await copyFile('tests/fixtures/fla-object-motion/animate-5.png', path.join(otherRoot, 'assets', 'actor.png'));
    const otherActorProject = new CharacterService().create({ ...other.project, assets: assetProject.assets },
      { name: '剑客', expressions: [{ name: '默认', assetId }] });
    await projects.save(otherRoot, otherActorProject);
    await send({ action: 'link-episode', episode: { episodeId: 'others', projectId: other.project.id,
      projectRoot: path.join(folder, 'other.pandastage'), label: '另一集', productionOrder: 2, story: { start: 150, end: 900 } } });
    await send({ action: 'bind', binding: { identityId: 'hero', label: '剑客', kind: 'character', episodeId: 'others', objectId: otherActorProject.characters[0]!.id } });
    await send({ action: 'record', factId: 'series-conflict', kind: 'story-declaration', declaredBy: '导演', value: '水墨',
      context: { identityId: 'hero', episodeId: 'others', topic: '美术风格', story: { start: 150, end: 900 } } });
    await writeFile(path.join(folder, 'candidate.fla'), await stage(['剑客 水墨', '剑客 像素', '剑客 非像素']));
    const liveQuery = { name: 'series.continuity' as const, action: 'query' as const, seriesId: 'story', episodeId: 'ep',
      storyEvidencePin: true as const, identityIds: ['hero'], storyTime: 200, openingShotId: shotId,
      openingSession: { sessionId: randomUUID(), projectId: saved.project.id, instanceId: 1, expectedRevision: 7 } };
    for (const scope of ['shot', 'episode', 'series'] as const) {
      expect(await series({ ...liveQuery, castStyleScope: scope })).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    }
    expect(readLiveOpeningSnapshot).not.toHaveBeenCalled();
    expect(await series(liveQuery)).toMatchObject({ ok: true, data: { opening: { currentSource: { kind: 'live', revision: 7 } } } });
    expect(readLiveOpeningSnapshot).toHaveBeenCalled();
    const scoped = async (styleScope: 'shot' | 'episode' | 'series', storyTime = 200, openingShotId = shotId) =>
      castDesktopLibrary({ ...cmd, continuityContext: { ...cmd.continuityContext!, styleScope, storyTime, openingShotId,
        priorStoryTime: undefined } }, new AbortController().signal, index, undefined, undefined, series);
    const first = (result: Awaited<ReturnType<typeof scoped>>) => {
      if (!result.ok) throw Error(result.message);
      const groups = (result.data.roles as Array<{ groups: Array<{ continuity: string; choices: Array<{ libraryItemName: string; styleNameHint: unknown }> }> }>)[0]!.groups;
      expect(groups).toHaveLength(3);
      expect(groups.every(group => group.continuity === 'unverified')).toBe(true);
      return groups[0]!.choices[0];
    };
    for (const scope of ['shot', 'episode'] as const) expect(first(await scoped(scope))).toMatchObject({
      libraryItemName: '剑客 像素', styleNameHint: { status: 'declared-style-name-support', basis: 'authored-name-only', scope, factIds: ['style-current'] },
    });
    expect(first(await scoped('series'))).toMatchObject({ libraryItemName: '剑客 水墨', styleNameHint: { status: 'unknown' } });
    expect(first(await scoped('shot', 100))).toMatchObject({ libraryItemName: '剑客 水墨',
      styleNameHint: { status: 'declared-style-name-support', factIds: ['style-early'] } });
    expect(first(await scoped('shot', 200, randomUUID()))).toMatchObject({ styleNameHint: { status: 'unknown' } });
    const free = await castDesktopLibrary({ ...cmd, continuityContext: undefined, roles: [{ id: 'lead', must: ['剑客'] }] },
      new AbortController().signal, index, undefined, undefined, series);
    expect(first(free)).toMatchObject({ libraryItemName: '剑客 水墨' });
    expect(first(free)?.styleNameHint).toBeUndefined();
    await send({ action: 'withdraw', factId: 'style-current' });
    expect(first(await scoped('episode'))).toMatchObject({ styleNameHint: { status: 'unknown' } });

  } finally { index.close(); await rm(folder, { recursive: true, force: true }); }
});
