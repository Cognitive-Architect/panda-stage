import { affectedAssetPathIds } from '../../src/shared/asset-path-identity';
import { GenesisCompletionService } from '../../src/main/services/GenesisCompletionService';
import { AssetImportService } from '../../src/main/services/AssetImportService';
import { HashService } from '../../src/main/services/HashService';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { ProjectService } from '../../src/main/services/ProjectService';
import { AssetFolderRelinkService } from '../../src/main/services/AssetFolderRelinkService';
import { buildProject, IDS } from '../unit/domain/testProject';

const hash = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');

it('previews only missing assets, restores exact bytes without replacing approved references, and leaves unmatched assets alone', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-relink-'));
  try {
    const root = path.join(dir, 'moved.pandastage'), source = path.join(dir, 'old-assets');
    await mkdir(path.join(root, 'assets'), { recursive: true });
    await mkdir(path.join(source, 'parts'), { recursive: true });
    const bag = await readFile('tests/fixtures/assets/熊猫 图片.png');
    const voice = await readFile('tests/fixtures/assets/熊猫 声音.wav');
    const project = buildProject();
    project.assets.forEach(asset => { asset.relativePath = `assets/${asset.relativePath}`; });
    const image = project.assets.find(asset => asset.id === IDS.assetChar)!;
    Object.assign(image, { relativePath: 'assets/bag.png', sha256: hash(bag) });
    const audioId = crypto.randomUUID(), missingId = crypto.randomUUID();
    project.assets.push({ id: audioId, name: '录音', kind: 'audio', relativePath: 'assets/voice.wav', mimeType: 'audio/wav', sha256: hash(voice), durationMs: 1000 });
    project.assets.push({ ...image, id: missingId, name: '手型', relativePath: 'assets/hand.png', sha256: hash('missing-hand') });
    project.shots[0]!.audioClips.push({ id: crypto.randomUUID(), name: '录音', role: 'dialogue', assetId: audioId, startMs: 0, endMs: 1000, offsetMs: 0, volume: 1 });
    for (const asset of project.assets.filter(row => ![image.id, audioId, missingId].includes(row.id))) {
      await writeFile(path.join(root, asset.relativePath), 'present');
    }
    await writeFile(path.join(root, 'project.json'), JSON.stringify(project));
    await writeFile(path.join(source, 'bag.png'), 'wrong bag');
    await writeFile(path.join(source, 'parts', 'renamed.png'), bag);
    await writeFile(path.join(source, 'voice.wav'), voice);
    const projects = new ProjectService();
    const service = new AssetFolderRelinkService(projects, () => ({ project, revision: 4, openInstanceId: 1 }));
    const scope = { projectRoot: root, projectId: project.id, revision: 4, openInstanceId: 1 };
    const preview = await service.plan(scope, source);
    expect(preview.ok).toBe(true);
    if (!preview.ok) throw Error(preview.message);
    expect(preview.rows).toMatchObject([
      { assetId: image.id, status: 'matched', sameNameConflicts: 1 },
      { assetId: audioId, status: 'matched' }, { assetId: missingId, status: 'missing' },
    ]);
    await expect(readFile(path.join(root, image.relativePath))).rejects.toThrow();
    const result = await service.apply({ ...scope, token: preview.token, choices: preview.rows.flatMap(row => row.status === 'matched' ? [{ assetId: row.assetId, candidateId: row.candidates[0]!.id }] : []) });
    expect(result.ok && result.rows.map(row => row.status)).toEqual(['restored', 'restored']);
    expect(await readFile(path.join(root, image.relativePath))).toEqual(bag);
    expect(await readFile(path.join(root, 'assets/voice.wav'))).toEqual(voice);
    expect(await readFile(path.join(source, 'bag.png'), 'utf8')).toBe('wrong bag');
    await expect(readFile(path.join(root, 'assets/hand.png'))).rejects.toThrow();
    expect((await projects.open(root)).project.assets).toEqual(project.assets);
    expect((await projects.open(root)).project.shots).toEqual(project.shots);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('requires an exact chosen copy and rejects a stale candidate or newly occupied target without replacing bytes', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-relink-conflict-'));
  try {
    const root = path.join(dir, 'work.pandastage'), source = path.join(dir, 'source');
    await mkdir(path.join(root, 'assets'), { recursive: true });
    await mkdir(path.join(source, 'z-copy'), { recursive: true });
    await mkdir(path.join(source, 'a-copy'), { recursive: true });
    const project = buildProject();
    project.assets.forEach(asset => { asset.relativePath = `assets/${asset.relativePath}`; });
    const first = project.assets[0]!, second = project.assets[1]!, existing = project.assets[2]!;
    first.relativePath = 'assets/first.png';
    first.sha256 = hash('original-first'); second.sha256 = hash('original-second');
    await writeFile(path.join(root, existing.relativePath), 'present');
    await writeFile(path.join(root, 'project.json'), JSON.stringify(project));
    await writeFile(path.join(source, 'first.png'), 'wrong-first');
    await writeFile(path.join(source, 'z-copy', 'first.png'), 'original-first');
    await writeFile(path.join(source, 'a-copy', 'first.png'), 'original-first');
    await writeFile(path.join(source, 'second.png'), 'original-second');
    const projects = new ProjectService();
    const service = new AssetFolderRelinkService(projects, () => ({ project, revision: 3, openInstanceId: 1 }));
    const scope = { projectRoot: root, projectId: project.id, revision: 3, openInstanceId: 1 };
    const preview = await service.plan(scope, source);
    if (!preview.ok) throw Error(preview.message);
    expect(preview.rows.map(row => row.status)).toEqual(['matched', 'matched']);
    expect(preview.rows[0]!.sameNameConflicts).toBe(1);
    expect(preview.rows[0]!.candidates.map(row => row.label)).toEqual([path.join('a-copy', 'first.png'), path.join('z-copy', 'first.png')]);
    const repeated = await service.plan(scope, source);
    if (!repeated.ok) throw Error(repeated.message);
    expect(repeated.rows[0]!.candidates.map(row => row.label)).toEqual(preview.rows[0]!.candidates.map(row => row.label));
    expect((await service.apply({ ...scope, openInstanceId: 2, token: repeated.token, choices: [] })).ok).toBe(false);
    expect((await service.apply({ ...scope, token: repeated.token, choices: [{ assetId: first.id, candidateId: repeated.rows[1]!.candidates[0]!.id }] })).ok).toBe(false);
    const selected = repeated.rows[0]!.candidates[0]!;
    await writeFile(path.join(source, selected.label), 'changed-after-preview');
    await writeFile(path.join(root, second.relativePath), 'newly-occupied');
    const result = await service.apply({ ...scope, token: repeated.token, choices: [{ assetId: first.id, candidateId: selected.id },
      { assetId: second.id, candidateId: repeated.rows[1]!.candidates[0]!.id }] });
    expect(result.ok && result.rows.map(row => row.status)).toEqual(['unavailable', 'unavailable']);
    await expect(readFile(path.join(root, first.relativePath))).rejects.toThrow();
    expect(await readFile(path.join(root, second.relativePath), 'utf8')).toBe('newly-occupied');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('keeps a moved-away assets directory absent during preview and recreates it only on exact-file confirmation', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-relink-moved-'));
  try {
    const root = path.join(dir, 'work.pandastage'), source = path.join(dir, 'old-assets');
    await mkdir(root); await mkdir(source);
    const project = buildProject();
    project.assets.forEach(asset => { asset.relativePath = `assets/${asset.relativePath}`; });
    const first = project.assets[0]!;
    const contents = await readFile('tests/fixtures/assets/熊猫 图片.png');
    first.sha256 = hash(contents);
    const alias = { ...first, id: crypto.randomUUID(), name: '同路径原图' };
    project.assets.push(alias);
    await writeFile(path.join(root, 'project.json'), JSON.stringify(project));
    await writeFile(path.join(source, 'bg.png'), contents);
    const projects = new ProjectService();
    const scope = { projectRoot: root, projectId: project.id, revision: 1, openInstanceId: 1 };
    const notify = vi.fn();
    const service = new AssetFolderRelinkService(projects, () => ({ project, revision: 1, openInstanceId: 1 }), notify);
    const preview = await service.plan(scope, source);
    if (!preview.ok) throw Error(preview.message);
    await expect(readFile(path.join(root, first.relativePath))).rejects.toThrow();
    const result = await service.apply({ ...scope, token: preview.token, choices: [{ assetId: first.id, candidateId: preview.rows[0]!.candidates[0]!.id }] });
    expect(result.ok && result.rows).toEqual([{ assetId: first.id, status: 'restored' }]);
    expect(await readFile(path.join(root, first.relativePath))).toEqual(contents);
    expect(await readFile(path.join(source, 'bg.png'))).toEqual(contents);
    expect((await projects.open(root)).project).toEqual(project);
    expect(notify).toHaveBeenCalledExactlyOnceWith([
      { projectRoot: root, assetId: first.id, sha256: first.sha256 },
      { projectRoot: root, assetId: alias.id, sha256: alias.sha256 },
    ]);
    const getSnapshot = () => ({ project, revision: 1, openInstanceId: 1 });
    const completion = new GenesisCompletionService({ projects,
      importer: new AssetImportService({ projectService: projects, getCurrentProjectSnapshot: getSnapshot }),
      getSnapshot, getSavedProject: () => project, settleRecoveredSave: () => false });
    const hashSpy = vi.spyOn(HashService.prototype, 'hashFile');
    try {
      const ids = affectedAssetPathIds(project.assets, result.ok ? result.rows.map(row => row.assetId) : []);
      expect(ids).toEqual([first.id, alias.id]);
      const health = await completion.health({ projectRoot: root, projectId: project.id, openInstanceId: 1, assetIds: ids });
      expect(health).toEqual({ ok: true, health: { [first.id]: 'ready', [alias.id]: 'ready' } });
      // Health hashes the canonical file; Windows temp roots may have an 8.3 alias.
      const canonicalAssetPath = await realpath(path.join(root, first.relativePath));
      expect(hashSpy.mock.calls.map(call => call[0])).toEqual([canonicalAssetPath, canonicalAssetPath]);
    } finally { hashSpy.mockRestore(); }
    // An externally restored file can become available while the original
    // absent-directory watch was never attached. Publish it and its aliases.
    await rm(path.join(root, first.relativePath));
    const second = await service.plan(scope, source);
    if (!second.ok) throw Error(second.message);
    await writeFile(path.join(root, first.relativePath), contents);
    notify.mockClear();
    const already = await service.apply({ ...scope, token: second.token, choices: [{ assetId: first.id, candidateId: second.rows[0]!.candidates[0]!.id }] });
    expect(already.ok && already.rows).toEqual([{ assetId: first.id, status: 'already-available' }]);
    expect(notify).toHaveBeenCalledExactlyOnceWith([
      { projectRoot: root, assetId: first.id, sha256: first.sha256 },
      { projectRoot: root, assetId: alias.id, sha256: alias.sha256 },
    ]);

  } finally { await rm(dir, { recursive: true, force: true }); }
});

it.each(['assets/bg.png', 'assets/./bg.png', 'assets\\bg.png', 'assets/BG.PNG', 'assets./bg.png', 'assets/bg.png.', 'assets/BG~1.PNG'])('does not restore one of several contradictory saved references to the same physical file (%s)', async (aliasPath) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-relink-alias-'));
  try {
    const root = path.join(dir, 'work.pandastage'), source = path.join(dir, 'old-assets');
    await mkdir(path.join(root, 'assets'), { recursive: true }); await mkdir(source);
    const project = buildProject();
    project.assets.forEach(asset => { asset.relativePath = `assets/${asset.relativePath}`; });
    const first = project.assets[0]!, alias = project.assets[1]!;
    first.sha256 = hash('first'); alias.sha256 = hash('other-approved-version'); alias.relativePath = aliasPath;
    await writeFile(path.join(root, project.assets[2]!.relativePath), 'present');
    await writeFile(path.join(root, 'project.json'), JSON.stringify(project));
    await writeFile(path.join(source, 'bg.png'), 'first');
    const projects = new ProjectService();
    const scope = { projectRoot: root, projectId: project.id, revision: 1, openInstanceId: 1 };
    const service = new AssetFolderRelinkService(projects, () => ({ project, revision: 1, openInstanceId: 1 }));
    const preview = await service.plan(scope, source);
    expect(preview.ok && preview.rows.map(row => [row.assetId, row.status, row.candidates.length])).toEqual([
      [first.id, 'unverified', 0], [alias.id, 'unverified', 0],
    ]);
    await expect(readFile(path.join(root, first.relativePath))).rejects.toThrow();
  } finally { await rm(dir, { recursive: true, force: true }); }
});
