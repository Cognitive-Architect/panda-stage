import { museSearchJump } from '../../src/renderer/features/assets/museSearchNavigation';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { ProjectSchema } from '../../src/domain/models';
import { createMuseResourceSearch } from '../../src/main/ipc/muse-resource-search';
import { runLibraryOperation, type ResourceLibraryAccess } from '../../src/main/ipc/resource-library-access';
import { LocalResourceLibraryService } from '../../src/main/services/LocalResourceLibraryService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { encodeRgbaToPngBuffer, decodePngBufferToRgba } from '../../src/main/services/autorig/RgbaImageCodec';
import { DesktopAutomationCommandSchema } from '../../src/shared/desktop-automation-api';
import { MuseSearchResultSchema, type MuseSearchRequest } from '../../src/shared/muse-search-api';
import { ResourceLibraryNativeRequestSchema, ResourceLibraryNativeResponseSchema, ResourceLibraryOperationSchema } from '../../src/shared/resource-library-api';
import { adaptiveCharacterOf, buildBoneFixture } from '../helpers/boneTreeFixtures';

it('keeps artwork and footfall comparisons separate, retains exact uses and exclusions, and does not merge same-byte sources (#1857)', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-muse-search-'));
  try {
    const projects = new ProjectService();
    const root = path.join(folder, 'work.pandastage'), directory = path.join(folder, 'library');
    await mkdir(directory);
    const doc = await projects.create(root, { name: '办公室' });
    const fixture = buildBoneFixture(2), actor = adaptiveCharacterOf(fixture.project, fixture.characterId);
    const skinId = randomUUID();
    const actionId = randomUUID(), otherAction = randomUUID(), useA = randomUUID(), useB = randomUUID();
    const portraitA = randomUUID(), portraitB = randomUUID();
    const pixel = encodeRgbaToPngBuffer({ width: 4, height: 4, data: new Uint8ClampedArray(Array(16).fill([28, 29, 30, 255]).flat()) });
    const sha256 = createHash('sha256').update(pixel).digest('hex');
    const media = (id: string, name: string, filename: string) => ({ id, name, kind: 'image' as const, width: 4, height: 4,
      relativePath: 'assets/' + filename, mimeType: 'image/png', usage: 'prop' as const, keywords: ['西装', '手工标签'], sha256 });
    const one = media(portraitA, '老板西装', 'same-a.png'), two = media(portraitB, '老板西装 排除色', 'same-b.png');
    await Promise.all([one, two].map(asset => writeFile(path.join(root, asset.relativePath), pixel)));
    const actorPart = fixture.partIds[0]!;
    const timelineEvent = (id: string, actionId: string, startMs: number, endMs: number) =>
      ({ id, type: 'character-action' as const, layerId: fixture.layerId, actionId, startMs, endMs });
    const action = (id: string, name: string) => ({ id, name, kind: 'layered' as const, tracks: [{
      partId: actorPart, property: 'transform.offsetX' as const, keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
        { timeMs: 500, value: 10, interpolationToNext: 'linear' as const }],
    }] });
    const seed = ProjectSchema.parse({ ...fixture.project, id: doc.project.id, assets: [...fixture.project.assets, one, two],
      characters: fixture.project.characters.map(row => row.id === actor.id
        ? { ...actor, parts: actor.parts.map(part => part.partId === actorPart ? { ...part, displayName: '西装老板右手',
          assetId: portraitA, imageMapping: { sourceWidth: 4, sourceHeight: 4, crop: { x: 0, y: 0, width: 4, height: 4 }, exportScale: 1 },
          visualSource: { kind: 'image', assetId: portraitA, imageMapping: {
            sourceWidth: 4, sourceHeight: 4, crop: { x: 0, y: 0, width: 4, height: 4 }, exportScale: 1,
          } } } : part),
          defaultSkinId: skinId,
          skins: [{ id: skinId, name: '实际穿着', partImages: { [actorPart]: {
            kind: 'image', assetId: portraitB, imageMapping: { sourceWidth: 4, sourceHeight: 4,
              crop: { x: 0, y: 0, width: 4, height: 4 }, exportScale: 1 },
          } } }],
          actions: [action(actionId, '西装走路'), action(otherAction, '西装慢步 排除色')] } : row),
      shots: fixture.project.shots.map(shot => ({ ...shot, timelineEvents: [timelineEvent(useA, actionId, 0, 500), timelineEvent(useB, otherAction, 500, 1000)],
        timelineMarkers: [100, 200, 600, 850].map((timeMs, index) => ({ id: randomUUID(), name: '原落脚',
          timeMs, footContact: { layerId: fixture.layerId, side: index % 2 ? 'right' : 'left', occurrence: 1, phase: 'landing',
            origin: 'manual', source: { version: '手工锚', frame: index, fps: 24 } },
        })) })),
    });
    await projects.save(root, seed);
    const project = (await projects.openReadOnly(root)).project;
    const current = { projectRoot: root, project, revision: 2, openInstanceId: 9 };
    const library = new LocalResourceLibraryService(projects);
    const published = await library.publishResource({ libraryDirectory: directory, sourceProjectRoot: root, resource: { kind: 'image', id: portraitA }, tags: ['库标签'] });
    const readImage = async (source: typeof project, sourceRoot: string, assetId: string) => {
      const asset = source.assets.find(row => row.id === assetId);
      if (!asset?.sha256) return undefined;
      try {
        const pixels = await readFile(path.join(sourceRoot, asset.relativePath));
        if (createHash('sha256').update(pixels).digest('hex') !== asset.sha256) return undefined;
        return { verified: true as const, feature: [...decodePngBufferToRgba(pixels).data.slice(0, 3)] };
      } catch { return undefined; }
    };
    const search = createMuseResourceSearch({ appearance: readImage });
    const access = { library, readSnapshot: () => current, museSearch: search,
      readLibraryProject: async (root: string) => (await projects.openReadOnly(root)).project,
      resources: { selectSourceProject: async () => { throw new Error('Search must not import or change source'); } } } satisfies ResourceLibraryAccess;
    const scope = { projectRoot: root, project, openInstanceId: current.openInstanceId, baseRevision: current.revision };
    const invoke = async (request: MuseSearchRequest) => {
      const nativeRequest = ResourceLibraryNativeRequestSchema.parse({ kind: 'muse-search', scope,
        libraryToken: randomUUID(), search: request });
      if (nativeRequest.kind !== 'muse-search') throw new Error('Expected native library operation');
      const data = await runLibraryOperation(access, directory, nativeRequest, scope);
      if (!('museSearch' in data)) throw new Error('Expected search result');
      expect(ResourceLibraryNativeResponseSchema.parse({ status: 'muse-search', museSearch: data.museSearch }).status).toBe('muse-search');
      return MuseSearchResultSchema.parse(data.museSearch);
    };
    const start = await invoke({ kind: 'start', filters: { include: ['西装'], exclude: [], order: 'rhythm' }, basis: {
      appearance: { assetId: portraitA, sha256 },
      rhythm: { shotId: fixture.shotId, layerId: fixture.layerId, startMs: 0, endMs: 500 },
    } });
    expect(start.rows[0]).toMatchObject({ name: '西装走路', rhythm: { mode: 'marked-gaps', score: 1 },
      locator: { uses: [{ eventId: useA, startMs: 0, endMs: 500 }] } });
    const located = start.rows[0]!.locator;
    if (located.scope !== 'project') throw new Error('Expected native location');
    const editor = new EditorProjectStore();
    editor.open(root, project);
    const original = editor.getSnapshot()!;
    const binding = { projectId: project.id, projectRoot: root, revision: original.revision, openInstanceId: editor.getProjectInstanceId()! };
    expect(museSearchJump(binding, original, editor.getProjectInstanceId(), located, located.uses[0]!)).toMatchObject({
      shotId: fixture.shotId, layerId: fixture.layerId, timeMs: 0,
    });
    expect(museSearchJump(binding, original, editor.getProjectInstanceId(), located, { ...located.uses[0]!, eventId: randomUUID() })).toBeNull();
    expect(museSearchJump(binding, original, editor.getProjectInstanceId(), located, { ...located.uses[0]!, layerKind: 'asset' })).toBeNull();
    editor.open(root, project);
    expect(editor.getSnapshot()?.revision).toBe(binding.revision);
    expect(museSearchJump(binding, editor.getSnapshot(), editor.getProjectInstanceId(), located, located.uses[0]!)).toBeNull();
    expect(start.rows.find(row => row.name === '西装慢步 排除色')).toMatchObject({ rhythm: { mode: 'marked-gaps', score: expect.any(Number) } });
    expect(start.rows.filter(row => row.kind === 'image' && row.appearance.mode === 'same-file-version')).toHaveLength(3);
    expect(start.rows.filter(row => row.name === '西装老板右手')).toEqual(expect.arrayContaining([
      expect.objectContaining({ labels: expect.arrayContaining(['老板西装']), locator: expect.objectContaining({ uses: [] }) }),
      expect.objectContaining({ labels: expect.arrayContaining(['老板西装 排除色']), locator: expect.objectContaining({
        uses: expect.arrayContaining([expect.objectContaining({ layerId: fixture.layerId, frameMs: 0 })]),
      }) }),
    ]));
    expect(start.rows).toContainEqual(expect.objectContaining({ locator: expect.objectContaining({ scope: 'library', entryId: published.entry.id }) }));
    const refined = await invoke({ kind: 'continue', searchId: start.searchId, filters: { include: ['西装'],
      exclude: ['排除色'], order: 'appearance' } });
    expect(refined.searchId).toBe(start.searchId);
    expect(refined.rows).toHaveLength(4);
    expect(refined.rows.every(row => !row.name.includes('排除色'))).toBe(true);
    expect(refined.rows[0]?.appearance.mode).toBe('same-file-version');
    expect((await projects.openReadOnly(root)).project.assets.find(row => row.id === portraitA)).toMatchObject({ keywords: ['西装', '手工标签'] });
    await expect(search(access, directory, { ...current, revision: 3 }, { kind: 'continue', searchId: start.searchId,
      filters: { include: [], exclude: [], order: 'text' } })).rejects.toThrow(/变更/);
  } finally { await rm(folder, { recursive: true, force: true }); }
});

it('finds a uniquely named native shot past the initial visual budget on start and refinement', async () => {
  const fixture = buildBoneFixture(2);
  const base = fixture.project.shots[0]!;
  const project = ProjectSchema.parse({ ...fixture.project, shots: Array.from({ length: 62 }, (_, i) => ({
    ...base, id: randomUUID(), name: i === 60 ? '晚镜独有标题' : '普通镜头 ' + i,
    layers: [], timelineEvents: [], timelineMarkers: [], backgroundLayerId: null,
  })) });
  const wanted = project.shots[60]!;
  const library = new LocalResourceLibraryService(new ProjectService());
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-muse-search-late-'));
  try {
    const current = { projectRoot: folder, project, revision: 7, openInstanceId: 1 };
    const search = createMuseResourceSearch();
    const access = { library, readSnapshot: () => current, museSearch: search,
      resources: { selectSourceProject: async () => { throw Error('Search must not import'); } } } satisfies ResourceLibraryAccess;
    const query = (text: string) => ({ include: [text], exclude: [], order: 'text' as const });
    const start = await search(access, folder, current, { kind: 'start', basis: {}, filters: query('普通镜头') });
    expect(start.truncated).toBe(true);
    for (const result of [
      await search(access, folder, current, { kind: 'start', basis: {}, filters: query(wanted.name) }),
      await search(access, folder, current, { kind: 'continue', searchId: start.searchId, filters: query(wanted.name) }),
    ]) {
      expect(result.rows).toEqual([expect.objectContaining({ name: wanted.name, kind: 'whole-shot',
        locator: expect.objectContaining({ objectId: wanted.id, uses: [expect.objectContaining({ shotId: wanted.id })] }),
      })]);
      expect(result.truncated).toBe(false);
    }
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

it('matches the eleventh real action use and the twenty-first layer name before applying caps', async () => {
  const fixture = buildBoneFixture(2);
  const base = fixture.project.shots[0]!;
  const actor = adaptiveCharacterOf(fixture.project, fixture.characterId);
  const actionId = randomUUID(), distractorId = randomUUID(), wantedEventId = randomUUID();
  const track = { partId: fixture.partIds[0]!, property: 'transform.offsetX' as const,
    keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' }, { timeMs: 500, value: 10, interpolationToNext: 'linear' }] };
  const actions = [{ id: actionId, name: '拍桌', kind: 'layered', tracks: [track] },
    { id: distractorId, name: '餐厅走路', kind: 'layered', tracks: [track] }];
  const sourceLayer = base.layers.find(layer => layer.id === fixture.layerId)!;
  const shotList = Array.from({ length: 11 }, (_, index) => ({
    ...base, id: randomUUID(), name: index === 10 ? '餐厅' : '办公室 ' + index,
    backgroundLayerId: null,
    layers: index === 10 ? [sourceLayer, ...Array.from({ length: 20 }, (_, layerIndex) => ({
      ...sourceLayer, id: randomUUID(), zIndex: sourceLayer.zIndex + layerIndex + 1,
      name: layerIndex === 19 ? '红色杯子' : '普通图层 ' + layerIndex,
    }))] : [sourceLayer],
    timelineEvents: [{ id: index === 10 ? wantedEventId : randomUUID(), type: 'character-action',
      layerId: fixture.layerId, actionId, startMs: 0, endMs: 500 }],
  }));
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-muse-search-exact-'));
  try {
    const service = new ProjectService();
    const root = path.join(folder, 'work.pandastage');
    const doc = await service.create(root, { name: '检索验收' });
    const project = ProjectSchema.parse({ ...fixture.project, id: doc.project.id, shots: shotList,
      characters: fixture.project.characters.map(row => row.id === actor.id ? { ...actor, actions } : row) });
    await service.save(root, project);
    const current = { projectRoot: root, project: (await service.openReadOnly(root)).project, revision: 7, openInstanceId: 1 };
    const search = createMuseResourceSearch();
    const access = { library: new LocalResourceLibraryService(service), readSnapshot: () => current, museSearch: search,
      resources: { selectSourceProject: async () => { throw Error('Search must not import'); } } } satisfies ResourceLibraryAccess;
    const filters = (include: string[]) => ({ include, exclude: [], order: 'text' as const });
    const initial = await search(access, folder, current, { kind: 'start', basis: {}, filters: filters(['拍桌']) });
    expect(initial.rows).toHaveLength(11);
    for (const query of [['拍桌', '餐厅'], ['红色杯子']]) {
      for (const request of [
        { kind: 'start' as const, basis: {}, filters: filters(query) },
        { kind: 'continue' as const, searchId: initial.searchId, filters: filters(query) },
      ]) {
        const result = MuseSearchResultSchema.parse(await search(access, folder, current, request));
        expect(result.rows).toEqual([expect.objectContaining(query.length === 2
          ? { name: '拍桌', kind: 'character-action', locator: expect.objectContaining({
            uses: [expect.objectContaining({ eventId: wantedEventId, shotId: shotList[10]!.id })],
          }) }
          : { name: '餐厅', kind: 'whole-shot', labels: expect.arrayContaining(['红色杯子']),
            locator: expect.objectContaining({ objectId: shotList[10]!.id }) })]);
      }
    }
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

it('finds a portable part past 24 action uses and discloses unopened library versions', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-muse-library-search-'));
  try {
    const projects = new ProjectService();
    const library = new LocalResourceLibraryService(projects);
    const sourceRoot = path.join(folder, 'source.pandastage');
    const workRoot = path.join(folder, 'current.pandastage');
    const directory = path.join(folder, 'library');
    await mkdir(directory);
    const source = await projects.create(sourceRoot, { name: '历史分镜' });
    const { project } = await projects.create(workRoot, { name: '当前工程' });
    const fixture = buildBoneFixture(2);
    const actor = adaptiveCharacterOf(fixture.project, fixture.characterId);
    const partId = fixture.partIds[0]!;
    const actionId = randomUUID();
    const marks = [0, Math.round(23 * 1000 / fixture.project.fps)].map(timeMs => ({ id: randomUUID(), name: '触发记号', timeMs }));
    const lastEventId = randomUUID();
    const sceneId = fixture.shotId;
    const originalScene = fixture.project.shots.find(shot => shot.id === sceneId)!;
    const portableSource = ProjectSchema.parse({
      ...fixture.project, id: source.project.id,
      assets: fixture.project.assets.map(asset => ({ ...asset, relativePath: 'assets/' + asset.relativePath })),
      characters: fixture.project.characters.map(character => character.id !== actor.id ? character : {
        ...actor, parts: actor.parts.map(part => part.partId === partId ? { ...part, displayName: '红领带' } : part),
        actions: [{ id: actionId, name: '普通拍桌', kind: 'layered', tracks: [
          { partId, property: 'transform.offsetX', keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' }, { timeMs: 500, value: 1, interpolationToNext: 'linear' }] },
        ] }],
      }),
      shots: [{ ...originalScene, durationMs: 1000, name: '旧镜条目', timelineMarkers: marks, effectCues: [...marks.map(mark => ({
        id: randomUUID(), name: '拍桌联动', driver: { kind: 'marker', id: mark.id }, lastDriverMs: mark.timeMs,
        anchorLayerId: fixture.layerId, layerIds: [fixture.layerId], eventIds: [], audioClipIds: [],
      })), {
        id: randomUUID(), name: '片尾联动', driver: { kind: 'event', id: lastEventId, edge: 'end' }, lastDriverMs: 1000,
        anchorLayerId: fixture.layerId, layerIds: [fixture.layerId], eventIds: [], audioClipIds: [],
      }], timelineEvents: Array.from({ length: 24 }, (_, index) => ({
        id: index === 23 ? lastEventId : randomUUID(), type: 'character-action', layerId: fixture.layerId, actionId,
        startMs: Math.round(index * 1000 / fixture.project.fps), endMs: Math.round((index + 1) * 1000 / fixture.project.fps),
      })) }],
    });
    const pixel = encodeRgbaToPngBuffer({ width: 1, height: 1, data: new Uint8ClampedArray([50, 10, 10, 255]) });
    await Promise.all(portableSource.assets.map(asset => writeFile(path.join(sourceRoot, asset.relativePath), pixel)));
    await projects.save(sourceRoot, portableSource);
    const { entry } = await library.publishResource({ libraryDirectory: directory, sourceProjectRoot: sourceRoot,
      resource: { kind: 'whole-shot', id: sceneId }, tags: ['旧季授权'] });
    const current = { projectRoot: workRoot, project, revision: 1, openInstanceId: 1 };
    const search = createMuseResourceSearch();
    const access = { library, readSnapshot: () => current, museSearch: search,
      readLibraryProject: async (root: string) => (await projects.openReadOnly(root)).project,
      resources: { selectSourceProject: async () => { throw Error('Search must remain read-only'); } } } satisfies ResourceLibraryAccess;
    const filters = { include: ['旧季授权', '红领带'], exclude: [], order: 'text' as const };
    const initial = await search(access, directory, current, { kind: 'start', basis: {}, filters });
    const refined = await search(access, directory, current, { kind: 'continue', searchId: initial.searchId, filters });
    for (const result of [initial, refined]) {
      expect(MuseSearchResultSchema.parse(result).rows).toEqual([expect.objectContaining({
        name: '红领带', kind: 'part', locator: expect.objectContaining({ scope: 'library', entryId: entry.id,
          uses: expect.arrayContaining([expect.objectContaining({ shotId: sceneId, layerId: fixture.layerId })]) }),
      })]);
      expect(result.libraryVersionsUnsearched).toBe(0);
    }

    // Real catalog and saved packages above exercise portable identity; clone
    // metadata here to exercise the bounded scan without publishing 16 copies.
    const originalList = library.list.bind(library);
    const [stored] = await originalList(directory);
    const distractors = Array.from({ length: 16 }, () => ({ ...stored!, id: randomUUID(), name: '重复条目', tags: [] }));
    library.list = async () => [...distractors, ...await originalList(directory)];
    const limited = await search(access, directory, current, { kind: 'start', basis: {}, filters });
    expect(limited).toMatchObject({ rows: [], libraryVersionsUnsearched: 1, truncated: true });
    const narrowed = await search(access, directory, current, { kind: 'continue', searchId: limited.searchId,
      filters: { ...filters, exclude: ['重复条目'] } });
    expect(narrowed.rows).toEqual(refined.rows);
    expect(narrowed.libraryVersionsUnsearched).toBe(0);

    const audioRows = Array.from({ length: 480 }, () =>
      ({ ...stored!, id: randomUUID(), kind: 'audio' as const, name: '排除这批音频', tags: [] }));
    library.list = async () => [...audioRows, ...await originalList(directory)];
    const crowded = await search(access, directory, current, { kind: 'start', basis: {}, filters });
    expect(crowded).toMatchObject({ rows: [], truncated: true });
    const filtered = await search(access, directory, current, { kind: 'continue', searchId: crowded.searchId,
      filters: { ...filters, exclude: ['排除这批音频'] } });
    expect(filtered.rows).toEqual(refined.rows);
    expect(filtered).toMatchObject({ libraryVersionsUnavailable: 0, libraryVersionsUnsearched: 0 });

    library.list = originalList;
    const resolved = await library.resolveVersion(directory, entry.id, entry.versions[0]!.id);
    const offline = resolved.projectRoot + '-offline';
    await rename(resolved.projectRoot, offline);
    try {
      const unavailable = await search(access, directory, current, { kind: 'start', basis: {}, filters });
      expect(unavailable).toMatchObject({ rows: [], libraryVersionsUnavailable: 1, libraryVersionsUnsearched: 0 });
      const parent = await search(access, directory, current, { kind: 'start', basis: {},
        filters: { ...filters, include: ['旧季授权'] } });
      expect(parent.rows).toEqual([expect.objectContaining({ name: '旧镜条目' })]);
      await rename(offline, resolved.projectRoot);
      const restored = await search(access, directory, current, { kind: 'continue', searchId: unavailable.searchId, filters });
      expect(restored.rows).toEqual(refined.rows);
      expect(restored.libraryVersionsUnavailable).toBe(0);

      const actionResult = await search(access, directory, current, { kind: 'start', basis: {},
        filters: { ...filters, include: ['旧季授权', '普通拍桌'] } });
      const timed = actionResult.rows
        .filter(row => row.locator.scope === 'library' && row.locator.uses.length > 0)
        .sort((a, b) => a.locator.scope === 'library' && b.locator.scope === 'library'
          ? a.locator.uses[0]!.startMs - b.locator.uses[0]!.startMs : 0);
      expect(timed).toHaveLength(24);
      const observed: number[] = [];
      const inspectAccess: ResourceLibraryAccess = { ...access, readMuseLibraryUse: async (input, assertCurrent) => {
        expect(input).toMatchObject({ root: resolved.projectRoot, project: { id: entry.versions[0]!.id }, shotId: sceneId });
        await assertCurrent();
        observed.push(input.timeMs);
        return `data:image/png;base64,${pixel.toString('base64')}`;
      } };
      const scope = { projectRoot: workRoot, project, baseRevision: current.revision, openInstanceId: current.openInstanceId };
      const operation = (rowKey: string, searchId = actionResult.searchId, useIndex = 0) => ({
        kind: 'muse-open-library-use' as const, searchId, rowKey, useIndex,
      });
      const interaction = await search(access, directory, current, { kind: 'start', basis: {},
        filters: { ...filters, include: ['旧季授权', '拍桌联动'] } });
      const interactionRows = interaction.rows.sort((a, b) => a.locator.scope === 'library' && b.locator.scope === 'library'
        ? a.locator.uses[0]!.startMs - b.locator.uses[0]!.startMs : 0);
      expect(interactionRows).toHaveLength(2);
      const ending = await search(access, directory, current, { kind: 'start', basis: {},
        filters: { ...filters, include: ['旧季授权', '片尾联动'] } });
      expect(ending.rows).toMatchObject([{ kind: 'interaction', locator: { scope: 'library',
        uses: [{ startMs: 1000, endMs: 1000, frameMs: 958 }] } }]);
      const partRow = restored.rows[0]!;
      if (partRow.locator.scope !== 'library') throw new Error('expected library part');
      for (const request of [
        operation(timed[0]!.key), operation(timed.at(-1)!.key),
        operation(partRow.key, restored.searchId), operation(partRow.key, restored.searchId, partRow.locator.uses.length - 1),
        operation(interactionRows[0]!.key, interaction.searchId), operation(interactionRows[1]!.key, interaction.searchId),
        operation(ending.rows[0]!.key, ending.searchId),
      ]) {
        ResourceLibraryNativeRequestSchema.parse({ ...request, libraryToken: randomUUID(), scope });
        const agent = ResourceLibraryOperationSchema.parse(request);
        expect(DesktopAutomationCommandSchema.safeParse({
          name: 'resource.library', expectedRevision: current.revision, libraryDirectory: directory,
          session: { sessionId: randomUUID(), projectId: current.project.id, instanceId: current.openInstanceId }, operation: agent,
        }).success).toBe(true);
        await expect(runLibraryOperation(inspectAccess, directory, agent, scope)).resolves.toEqual({ museFrame: `data:image/png;base64,${pixel.toString('base64')}` });
      }
      expect(observed).toEqual([0, marks[1]!.timeMs, 0, marks[1]!.timeMs, 0, marks[1]!.timeMs, 958]);
      await expect(runLibraryOperation(inspectAccess, directory, operation(timed[0]!.key, randomUUID()), scope))
        .rejects.toThrow('使用位置已变化');
      await expect(runLibraryOperation(inspectAccess, directory, operation(timed[0]!.key, actionResult.searchId, 1), scope))
        .rejects.toThrow('使用位置已变化');
      await expect(runLibraryOperation(inspectAccess, folder, operation(timed[0]!.key), scope))
        .rejects.toThrow('使用位置已变化');
      const disappearing: ResourceLibraryAccess = { ...inspectAccess,
        library: Object.assign(Object.create(library) as LocalResourceLibraryService, { resolveVersion: async () => {
          const source = await library.resolveVersion(directory, entry.id, entry.versions[0]!.id);
          await rename(source.projectRoot, offline);
          return source;
        } }),
      };
      try {
        await expect(runLibraryOperation(disappearing, directory, operation(timed[0]!.key), scope))
          .rejects.toThrow(/^库中原帧暂不可用，请恢复库版本后重试。$/u);
      } finally { await rename(offline, resolved.projectRoot); }
      const staleAccess: ResourceLibraryAccess = { ...inspectAccess, readMuseLibraryUse: async (_input, assertCurrent) => {
        await rename(resolved.projectRoot, offline);
        try { await assertCurrent(); return `data:image/png;base64,${pixel.toString('base64')}`; } finally { await rename(offline, resolved.projectRoot); }
      } };
      await expect(runLibraryOperation(staleAccess, directory, operation(timed[0]!.key), scope)).rejects.toThrow('库中原帧暂不可用');
      const retiredAccess: ResourceLibraryAccess = { ...inspectAccess, readMuseLibraryUse: async (_input, assertCurrent) => {
        await library.editEntry(directory, entry.id, { retired: true });
        try { await assertCurrent(); return `data:image/png;base64,${pixel.toString('base64')}`; }
        finally { await library.editEntry(directory, entry.id, { retired: false }); }
      } };
      await expect(runLibraryOperation(retiredAccess, directory, operation(timed[0]!.key), scope)).rejects.toThrow('库中原帧暂不可用');
      const packageFile = path.join(resolved.projectRoot, 'project.json');
      const before = JSON.parse(await readFile(packageFile, 'utf8')) as object;
      await writeFile(packageFile, JSON.stringify({ ...before, name: '同版本号的另一份原画' }));
      await expect(runLibraryOperation(inspectAccess, directory, operation(timed[0]!.key), scope))
        .rejects.toThrow('库版本已变化，请重新联查');
      expect(observed).toHaveLength(7);
      const refreshed = await search(access, directory, current, { kind: 'continue', searchId: actionResult.searchId,
        filters: { ...filters, include: ['旧季授权', '普通拍桌'] } });
      expect(refreshed.rows).toEqual(actionResult.rows);
      await expect(runLibraryOperation(inspectAccess, directory, operation(timed[0]!.key), scope))
        .resolves.toMatchObject({ museFrame: expect.any(String) });
      expect((await projects.openReadOnly(workRoot)).project).toEqual(project);
    } finally {
      await rename(offline, resolved.projectRoot).catch(() => undefined);
    }
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
