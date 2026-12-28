import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { expect, it } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { editArsenalNote } from '../../src/domain/services/ArsenalNotes';
import { ShotService } from '../../src/domain/services/ShotService';
import { createArsenalShelf } from '../../src/main/ipc/arsenal-shelf';
import { createDesktopAutomationSeries } from '../../src/main/ipc/desktop-automation-series';
import { ProjectService } from '../../src/main/services/ProjectService';
import { sealPortableProject } from '../../src/main/services/portable-project-seal';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject, IDS } from '../unit/domain/testProject';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

it('inspects carried creative records and separate shelf/grant boundaries in an isolated local continuation', async () => {
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'arsenal-continuation-')));
  const sender = path.join(folder, 'sender'), recipient = path.join(folder, 'recipient');
  const sourceProfile = path.join(sender, 'profile'), targetProfile = path.join(recipient, 'profile');
  const sourceLibrary = path.join(sender, 'library'), targetLibrary = path.join(recipient, 'library');
  await Promise.all([sourceProfile, targetProfile, sourceLibrary, targetLibrary].map(directory => mkdir(directory, { recursive: true })));
  const sourceShelf = createArsenalShelf(sourceProfile, async value => Buffer.from(value, 'base64'));
  const targetShelf = createArsenalShelf(targetProfile, async value => Buffer.from(value, 'base64'));
  try {
    const projects = new ProjectService();
    const source = await projects.create(path.join(sender, 'Origin.pandastage'), { name: '原夜戏' });
    const fixture = buildProject();
    let project = ProjectSchema.parse({ ...fixture, id: source.project.id,
      assets: fixture.assets.map(asset => ({ ...asset, relativePath: 'assets/' + asset.relativePath, sha256: digest(asset.id) })) });
    for (const asset of project.assets) await writeFile(path.join(source.projectRoot, asset.relativePath), asset.id);
    project = new ShotService().create(project, { name: '接戏空镜', durationMs: 1000 });
    const blank = project.shots.at(-1)!;
    const withFirst = editArsenalNote(project, IDS.shot, { kind: 'add', category: 'repair', layerId: IDS.layerChar,
      text: '导演私有修正证据', timeMs: 0 }, 'director');
    const withSecond = editArsenalNote(withFirst.project, blank.id, { kind: 'add', category: 'next', text: '接着拍夜戏', timeMs: 0 }, 'director');
    const saved = await projects.save(source.projectRoot, withSecond.project);
    const sourceBytes = await readFile(path.join(source.projectRoot, 'project.json'));
    const originSeries = createDesktopAutomationSeries({ userData: sourceProfile });
    expect(await originSeries({ name: 'series.continuity', seriesId: 'night-series', action: 'link-episode', episode: {
      episodeId: 'old', projectRoot: source.projectRoot, projectId: saved.project.id, label: '原夜戏', productionOrder: 1,
      story: { start: 0, end: 1000 },
    } })).toMatchObject({ ok: true });
    expect(await originSeries({ name: 'series.continuity', seriesId: 'night-series', action: 'save-resource', resource: {
      id: 'old-candidate', episodeId: 'old', resourceId: IDS.shot, kind: 'whole-shot', recordedBy: '导演',
      status: 'unused-candidate', suitability: '只在旧资料库有记录',
    } })).toMatchObject({ ok: true });

    const copy = await projects.saveAsCopy({ projectRoot: saved.projectRoot, parentDirectory: sender,
      projectName: 'Portable', project: saved.project, revision: 3, openInstanceId: 1 }, () => undefined);
    const seal = await sealPortableProject(copy.projectRoot, copy.project, source.projectRoot, saved.project, 3);
    const packagePath = path.join(recipient, 'incoming.json');
    await writeFile(packagePath, seal.bytes);
    const boundary = {
      shelf: 'separate-package-required', crossWorkExperience: 'separate-local-grant-required',
      noteProof: 'authored-inputs-only', secondPhysicalMachine: 'not-verified',
    };
    const checked = await projects.inspectPortableCopy(packagePath, seal.sha256);
    expect(checked).toMatchObject({ authorization: 'not-established', creativeKnowledge: {
      ...boundary, notes: { sealed: 2, exactRetained: 2, changedLocally: 0, missingLocally: 0, localOnly: 0,
        current: 1, review: 1, unavailableLocation: 0 },
    } });
    expect(JSON.stringify(checked)).not.toContain('导演私有修正证据');
    const received = await projects.receivePortableCopy({ packagePath, sha256: seal.sha256, parentDirectory: recipient, projectName: '续作' });
    const request = { projectRoot: received.projectRoot, projectId: received.projectId, sha256: seal.sha256 };
    expect(received.projectId).not.toBe(saved.project.id);
    const initial = await new ProjectService().inspectReceivedPortableCopy(request);
    expect(initial).toMatchObject({ authorization: 'not-established', creativeKnowledge: {
      ...boundary, notes: { sealed: 2, exactRetained: 2, changedLocally: 0, missingLocally: 0, localOnly: 0,
        current: 1, review: 1, unavailableLocation: 0 },
    } });
    const receiver = createDesktopAutomationSeries({ userData: targetProfile });
    const linkContext = () => receiver({ name: 'series.continuity', seriesId: 'local', action: 'performance-context', projectId: received.projectId });
    expect(await linkContext()).toMatchObject({ ok: true, data: { links: [] } });
    expect(await receiver({ name: 'series.continuity', seriesId: 'night-series', action: 'link-episode', episode: {
      episodeId: 'new', projectRoot: received.projectRoot, projectId: received.projectId, label: '续作', productionOrder: 2,
      story: { start: 1000, end: 2000 },
    } })).toMatchObject({ ok: true });
    expect(await receiver({ name: 'series.continuity', seriesId: 'night-series', action: 'query', episodeId: 'new', recommendResources: true }))
      .toMatchObject({ ok: true, data: { resources: [], recommendations: [] } });

    const sourcePath = path.join(sourceLibrary, '夜戏.fla');
    await writeFile(sourcePath, 'synthetic original not handed over');
    const kept = await sourceShelf.run(sourceLibrary, { type: 'keep', previewId: randomUUID(), jobId: randomUUID() }, 'director', () => ({
      sourcePath, archiveEntry: undefined, libraryItemName: '夜戏参考', frameIndex: 0, frameCount: 1, sourceVersion: 'old', code: '11112222',
      sourceDigest: digest('synthetic original not handed over'), pngBase64: png, originalSize: { width: 1, height: 1 },
    }));
    if (kept.kind !== 'shelf') throw Error('Missing shelf record');
    const cardId = kept.items[0]!.id;
    const backupFile = path.join(recipient, 'notes.arsenal');
    const backup = { type: 'backup' as const, file: backupFile, ids: [cardId] };
    const reviewBackup = await sourceShelf.transfer(sourceLibrary, backup);
    await sourceShelf.transfer(sourceLibrary, { ...backup, apply: true, expectedSourceVersion: reviewBackup.sourceVersion });
    const restore = { type: 'restore' as const, file: backupFile };
    const reviewRestore = await targetShelf.transfer(targetLibrary, restore);
    expect(await targetShelf.transfer(targetLibrary, { ...restore, apply: true, expectedSourceVersion: reviewRestore.sourceVersion, expectedDestinationVersion: reviewRestore.destinationVersion }))
      .toMatchObject({ added: 1, detached: 1 });
    expect(await targetShelf.run(targetLibrary, { type: 'list' }, 'director')).toMatchObject({ kind: 'shelf', items: [{
      candidate: { libraryItemName: '夜戏参考', sourceVersion: expect.stringMatching(/^shelf:/u) },
    }] });
    expect(await readdir(targetLibrary)).toEqual([]);

    const editor = new EditorProjectStore();
    editor.open(received.projectRoot, (await new ProjectService().openReadOnly(received.projectRoot)).project);
    const taken = editor.editProject(current => {
      const changed = editArsenalNote(current, IDS.shot, { kind: 'revise', category: 'repair', id: withFirst.value, text: '续作手修后的场记' }, 'director').project;
      const next = new ShotService().create(changed, { name: '夜戏下一镜', durationMs: 1000 });
      return editArsenalNote(next, next.shots.at(-1)!.id, { kind: 'add', category: 'next', text: '新增场记', timeMs: 0 }, 'director').project;
    }, '续作下一镜');
    await projects.save(received.projectRoot, taken);
    editor.clear();
    editor.open(received.projectRoot, (await new ProjectService().openReadOnly(received.projectRoot)).project);
    expect(editor.getSnapshot()!.project.shots.at(-1)?.name).toBe('夜戏下一镜');
    const resumed = await new ProjectService().inspectReceivedPortableCopy(request);
    expect(resumed).toMatchObject({ creativeKnowledge: { ...boundary, notes: {
      sealed: 2, exactRetained: 1, changedLocally: 1, missingLocally: 0, localOnly: 1,
      current: 2, review: 1, unavailableLocation: 0,
    } } });
    expect(JSON.stringify(resumed)).not.toContain('续作手修后的场记');
    // The receipt separates an explicitly removed sealed note from a local
    // note whose former Shot has gone, without re-creating either.
    const withoutLocations = editor.editProject(current => new ShotService().remove(
      editArsenalNote(current, blank.id, { kind: 'remove', id: withSecond.value }, 'director').project,
      current.shots.at(-1)!.id), '清理续作');
    await projects.save(received.projectRoot, withoutLocations);
    expect(await new ProjectService().inspectReceivedPortableCopy(request)).toMatchObject({ creativeKnowledge: {
      ...boundary, notes: { sealed: 2, exactRetained: 0, changedLocally: 1, missingLocally: 1, localOnly: 1,
        current: 0, review: 1, unavailableLocation: 1 },
    } });
    expect(await readFile(path.join(source.projectRoot, 'project.json'))).toEqual(sourceBytes);
  } finally {
    targetShelf.close(); sourceShelf.close();
    await rm(folder, { recursive: true, force: true });
  }
});

it('preserves ordinary copy notes, but an explicit empty or stale handoff selection cannot leak unselected notes', async () => {
  const parent = await realpath(await mkdtemp(path.join(os.tmpdir(), 'private-note-handoff-')));
  try {
    const projects = new ProjectService();
    const origin = await projects.create(path.join(parent, 'Origin.pandastage'), { name: '原工程' });
    const blank = new ShotService().create(origin.project, { name: '续拍', durationMs: 1000 });
    const withPrivate = editArsenalNote(blank, blank.shots[0]!.id, { kind: 'add', category: 'next',
      text: '不交接的私人场记', timeMs: 0 }, 'director').project;
    const saved = await projects.save(origin.projectRoot, withPrivate);
    const original = await readFile(path.join(saved.projectRoot, 'project.json'));
    const request = { projectRoot: saved.projectRoot, parentDirectory: parent, project: saved.project, revision: 0, openInstanceId: 1 };
    const ordinary = await projects.saveAsCopy({ ...request, projectName: 'Personal' }, () => undefined);
    expect(ordinary.project.arsenalNotes).toEqual(saved.project.arsenalNotes);
    const excluded = await projects.saveAsCopy({ ...request, projectName: 'NoNotes', handoffNoteIds: [] }, () => undefined);
    expect(excluded.project.arsenalNotes).toBeUndefined();
    const seal = await sealPortableProject(excluded.projectRoot, excluded.project, saved.projectRoot, saved.project, 0);
    const sealedFile = path.join(parent, 'incoming.json');
    await writeFile(sealedFile, seal.bytes);
    const checked = await projects.inspectPortableCopy(sealedFile, seal.sha256);
    expect(checked).toMatchObject({ authorization: 'not-established', creativeKnowledge: { notes: { sealed: 0 }, crossWorkExperience: 'separate-local-grant-required' } });
    const received = await projects.receivePortableCopy({ packagePath: sealedFile, sha256: seal.sha256, parentDirectory: parent, projectName: 'Receiver' });
    expect((await projects.openReadOnly(received.projectRoot)).project.arsenalNotes).toBeUndefined();
    await expect(projects.saveAsCopy({ ...request, projectName: 'Stale', handoffNoteIds: [randomUUID()] }, () => undefined)).rejects.toThrow();
    expect(await readdir(parent)).not.toContain('Stale.pandastage');
    expect(await readFile(path.join(saved.projectRoot, 'project.json'))).toEqual(original);
  } finally { await rm(parent, { recursive: true, force: true }); }
});
