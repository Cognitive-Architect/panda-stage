import { expect, it, vi } from 'vitest';
import { ProjectSchema } from '../../src/domain/models/project';
import type { ResourceLibraryEntry, ResourceLibraryNativeRequest, ResourceLibraryNativeResponse } from '../../src/shared/resource-library-api';
import { autoFollowLibrary, watchAutoFollowLibrary } from '../../src/renderer/features/assets/autoFollowLibrary';
import { commitCrossProjectResourceImport } from '../../src/renderer/features/assets/projectResourceImportFlow';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject, IDS } from './domain/testProject';

function setup() {
  const store = new EditorProjectStore();
  const installs = (['follow', 'frozen', 'independent'] as const).map((mode, index) => ({
    id: crypto.randomUUID(), mode, entryId: crypto.randomUUID(), sourceId: crypto.randomUUID(), versionId: crypto.randomUUID(),
    kind: 'image' as const, targetId: [IDS.assetChar, IDS.assetChar2, IDS.assetBg][index]!, installedSignature: 'f'.repeat(64),
  }));
  const raw = ProjectSchema.parse({ ...buildProject(), libraryInstallations: installs });
  const now = '2026-12-17T00:00:00Z';
  const entries: ResourceLibraryEntry[] = installs.map((row, index) => ({
    id: row.entryId, kind: row.kind, definitionId: row.sourceId, retired: false, name: ['跟随的图片', '冻结的图片', '独立图片'][index]!,
    sourceProjectId: IDS.project, favorite: false, category: 'fixture', tags: [],
    versions: [{ id: row.versionId, publishedAt: now }, { id: crypto.randomUUID(), publishedAt: now }],
  }));
  store.open('/library-project', raw);
  const library = vi.fn(async (request: ResourceLibraryNativeRequest): Promise<ResourceLibraryNativeResponse> =>
    request.kind === 'resume' ? { status: 'catalog', directoryName: 'Fixture', libraryToken: crypto.randomUUID(), entries }
      : { status: 'source', selection: { ok: true, status: 'selected', sourceToken: crypto.randomUUID(), sourceProjectName: 'Fixture',
        items: [], recommendedResource: { kind: 'image', id: installs[0]!.sourceId } } });
  const commit = vi.fn<typeof commitCrossProjectResourceImport>(async () => ({
    ok: true, sourceProjectName: 'Fixture', importedCharacterCount: 0, reusedCharacterCount: 0,
    importedAnimationCount: 0, reusedAnimationCount: 0, importedAssetCount: 1, reusedAssetCount: 0,
    createdShotIds: [], createdShotCount: 0, degradedReuseCount: 0,
  }));
  const synchronize = vi.fn(async () => true);
  const api = { apply: vi.fn(async () => { throw new Error('test commit should handle the approved candidate'); }) };
  return { store, library, commit, synchronize, api, installs, entries, raw };
}

it('automatically hands only an eligible follower to the same formal commit seam', async () => {
  const fixture = setup();
  const result = await autoFollowLibrary({ ...fixture, stillOpen: () => true });
  expect(result).toEqual({ updated: 1, uncertain: false });
  expect(fixture.library.mock.calls.map(([row]) => row.kind)).toEqual(['resume', 'sync-installation']);
  expect(fixture.library.mock.calls[1]![0]).toMatchObject({ installationId: fixture.installs[0]!.id, scope: { baseRevision: 0 } });
  expect(fixture.commit).toHaveBeenCalledOnce();
  expect(fixture.commit.mock.calls[0]![0]).toMatchObject({ resources: [{ kind: 'image', id: fixture.installs[0]!.sourceId }] });
});

it('does not commit a local conflict or commit into a dirty Project which changed during preview', async () => {
  const stale = setup();
  stale.library.mockImplementationOnce(async () => ({ status: 'catalog', libraryToken: crypto.randomUUID(),
    directoryName: 'Fixture', entries: stale.entries }));
  stale.library.mockImplementationOnce(async () => {
    stale.store.editProject(project => ({ ...project, name: 'Unrelated unsaved edit' }));
    return { status: 'error', message: 'revision or local override changed' };
  });
  expect(await autoFollowLibrary({ ...stale, stillOpen: () => true })).toEqual({ updated: 0, uncertain: false });
  expect(stale.commit).not.toHaveBeenCalled();
  expect(stale.store.getSnapshot()!.dirty).toBe(true);
});

it('does not check or save a dirty project, but delegates approved-shot decisions to the formal import', async () => {
  const fixture = setup();
  fixture.store.editProject(project => ({ ...project, name: 'Unrelated edit' }));
  expect(await autoFollowLibrary({ ...fixture, stillOpen: () => true })).toEqual({ updated: 0, uncertain: false });
  expect(fixture.library).not.toHaveBeenCalled();
  expect(fixture.commit).not.toHaveBeenCalled();
  fixture.store.open('/locked', ProjectSchema.parse({ ...fixture.raw, shotFinals: [{ shotId: IDS.shot,
    shot: 'f'.repeat(64), assets: 'f'.repeat(64), cast: 'f'.repeat(64), dialogue: 'f'.repeat(64), scene: 'f'.repeat(64) }] }));
  expect(await autoFollowLibrary({ ...fixture, stillOpen: () => true })).toEqual({ updated: 1, uncertain: false });
  expect(fixture.commit).toHaveBeenCalledOnce();
});

it('sends compatible character changes through formal slot sync even when another slot conflicts', async () => {
  const fixture = setup();
  const entryId = crypto.randomUUID(), versionId = crypto.randomUUID(), latestId = crypto.randomUUID(), definitionId = crypto.randomUUID();
  const [character, ...others] = fixture.raw.characters;
  if (!character) throw new Error('missing character fixture');
  fixture.store.open('/library-project', ProjectSchema.parse({ ...fixture.raw, libraryInstallations: [], characters: [
    { ...character, importProvenance: { sourceProjectId: IDS.project, sourceDefinitionId: definitionId,
      library: { entryId, versionId, mode: 'follow' } } }, ...others,
  ] }));
  fixture.library.mockResolvedValueOnce({ status: 'catalog', directoryName: 'Fixture', libraryToken: crypto.randomUUID(),
    entries: [{ ...fixture.entries[0]!, id: entryId, kind: 'character', definitionId, versions: [
      { id: versionId, publishedAt: '2026-12-17T00:00:00Z' }, { id: latestId, publishedAt: '2026-12-17T00:01:00Z' },
    ] }] });
  fixture.library.mockResolvedValueOnce({ status: 'source', selection: { ok: true, status: 'selected', sourceToken: crypto.randomUUID(),
    sourceProjectName: 'Fixture', items: [], recommendedResource: { kind: 'character', id: definitionId } },
    sync: { characterId: character.id, entryId, installedVersionId: versionId, availableVersionId: latestId,
      mode: 'follow', structuralChange: true, changes: (['update', 'conflict'] as const).map(status => ({
        name: status, sourcePartId: crypto.randomUUID(), localPartId: null, baselineVersionId: versionId, status,
      })) } });
  expect(await autoFollowLibrary({ ...fixture, stillOpen: () => true })).toEqual({ updated: 1, uncertain: false });
  expect(fixture.library.mock.calls[1]?.[0]).toMatchObject({ kind: 'sync', characterId: character.id, versionId: latestId });
  expect(fixture.commit.mock.calls[0]?.[0].resources).toEqual([{ kind: 'character', id: definitionId }]);
});


it('does not automatically retry a rollback with residual files until the project is reopened', async () => {
  const fixture = setup();
  fixture.commit.mockResolvedValueOnce({ ok: false, message: '清理失败',
    recovery: { reason: 'rollback', residualPaths: ['assets/residual.png'] } });
  const poll = () => autoFollowLibrary({ ...fixture, stillOpen: () => true });
  expect(await poll()).toEqual({ updated: 0, uncertain: true });
  expect(await poll()).toEqual({ updated: 0, uncertain: false });
  expect(fixture.commit).toHaveBeenCalledOnce();
  expect(fixture.library.mock.calls.map(([row]) => row.kind)).toEqual(['resume', 'sync-installation']);
  fixture.store.open('/library-project', fixture.raw);
  expect(await poll()).toEqual({ updated: 1, uncertain: false });
  expect(fixture.commit).toHaveBeenCalledTimes(2);
});

it('blocks manual and automatic resource submissions after a manual rollback until a real reopen', async () => {
  const fixture = setup();
  const fail = vi.fn<import('../../src/renderer/features/assets/projectResourceImportFlow').ProjectResourceImportApi['apply']>();
  fail.mockResolvedValue({ ok: false, error: { code: 'PROJECT_RESOURCE_ROLLBACK_FAILED',
    message: '清理失败', projectRoot: '/library-project', residualPaths: ['assets/residue.png'] } });
  const manual = () => commitCrossProjectResourceImport({ store: fixture.store, api: { apply: fail }, sourceToken: crypto.randomUUID(),
    resources: [{ kind: 'image', id: fixture.installs[0]!.sourceId }], reuseIdenticalAssets: false });
  expect(await manual()).toMatchObject({ ok: false, recovery: { reason: 'rollback' } });
  const unrelated = setup();
  expect(await autoFollowLibrary({ ...fixture, stillOpen: () => true })).toEqual({ updated: 0, uncertain: false });
  expect(fixture.library).not.toHaveBeenCalled();
  expect(fixture.commit).not.toHaveBeenCalled();
  expect(await manual()).toMatchObject({ ok: false, message: expect.stringContaining('重开') });
  expect(fail).toHaveBeenCalledOnce();
  expect(await autoFollowLibrary({ ...unrelated, stillOpen: () => true })).toMatchObject({ updated: 1 });
  fixture.store.open('/library-project', fixture.raw);
  expect(await autoFollowLibrary({ ...fixture, stillOpen: () => true })).toMatchObject({ updated: 1 });
});

it('defers an open or publication check until a user save, coalescing publications without polling', async () => {
  vi.useFakeTimers();
  let clean = false;
  let changed = () => {};
  let published = () => {};
  const follow = vi.fn(async () => undefined);
  const stop = watchAutoFollowLibrary({
    canFollow: () => clean, follow,
    onProjectChange: listener => { changed = listener; return () => { changed = () => {}; }; },
    onPublication: listener => { published = listener; return () => { published = () => {}; }; },
  });
  try {
    published(); published();
    await vi.advanceTimersByTimeAsync(1000);
    expect(follow).not.toHaveBeenCalled();
    clean = true; changed();
    await vi.advanceTimersByTimeAsync(1000);
    expect(follow).toHaveBeenCalledOnce();
    clean = false; changed(); published();
    await vi.advanceTimersByTimeAsync(1000);
    expect(follow).toHaveBeenCalledOnce();
    clean = true; changed();
    await vi.advanceTimersByTimeAsync(1000);
    expect(follow).toHaveBeenCalledTimes(2);
    changed();
    await vi.advanceTimersByTimeAsync(1000);
    expect(follow).toHaveBeenCalledTimes(2);
  } finally {
    stop(); vi.useRealTimers();
  }
});
