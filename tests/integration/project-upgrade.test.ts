import { AutosaveService } from '../../src/main/services/AutosaveService';
import { AssetFolderRelinkService } from '../../src/main/services/AssetFolderRelinkService';
import { createHash } from 'node:crypto';
import { ShotService } from '../../src/domain/services/ShotService';
import { mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { ProjectService } from '../../src/main/services/ProjectService';
import { ProjectFileSystemService } from '../../src/main/services/ProjectFileSystemService';
import { RecentProjectsService } from '../../src/main/services/RecentProjectsService';
import { RecoveryService } from '../../src/main/services/RecoveryService';
import { RecoveryFileSystemService } from '../../src/main/services/RecoveryFileSystemService';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { ProjectSessionController } from '../../src/renderer/features/recovery/ProjectSessionController';

const parents: string[] = [];
afterEach(async () => { for (const directory of parents.splice(0)) await rm(directory, { recursive: true, force: true }); });

async function legacy() {
  const parent = await realpath(await mkdtemp(path.join(os.tmpdir(), 'upgrade-')));
  parents.push(parent);
  const root = path.join(parent, '旧稿.pandastage');
  const initial = await new ProjectService().create(root, { name: '旧稿' });
  const text = JSON.stringify({ ...new ShotService().create(initial.project, { name: '老镜', durationMs: 1000 }), schemaVersion: 64 });
  await writeFile(initial.projectFilePath, text);
  return { parent, root, file: initial.projectFilePath, text };
}

it('recovers unsaved trial outside the source, upgrades the exact current edit once and keeps live history', async () => {
  const { parent, root, file, text } = await legacy();
  const files = new RecoveryFileSystemService({}, path.join(parent, 'trials'));
  const store = new EditorProjectStore();
  const service = new ProjectService({ onTrialOpen: (source, version) => files.trackTrial(source, version),
    getCurrentProjectSnapshot: source => {
      const snapshot = store.getSnapshot();
      return snapshot?.projectRoot === source ? { ...snapshot, openInstanceId: store.getProjectInstanceId() } : null;
    } });
  const controller = new ProjectSessionController({
    open: async source => ({ ok: true, value: await service.open(source) }),
    openRecent: async () => { throw Error(); },
    track: async () => ({ ok: true }), stop: async () => ({ ok: true }),
    detect: async () => ({ ok: true, candidate: null }), confirmSwitch: async () => { throw Error('second prompt'); },
  }, store);
  const opened = await controller.switchProject(root);
  const upgradeSourceVersion = opened.upgradeSourceVersion!;
  expect(upgradeSourceVersion).toMatch(/^[a-f0-9]{64}$/u);
  store.editProject(project => ({ ...project, name: '试改' }));
  store.editProject(project => ({ ...project, name: '后改' }));
  store.history.undo();
  const trial = store.getSnapshot()!;
  const recovery = new RecoveryService({ fileSystem: files, nowMs: () => Date.now() + 5000 });
  const original = await service.openReadOnly(root);
  const { candidate: saved } = await recovery.writeSessionRecovery(root, trial.project, new Set(), undefined,
    { shotId: trial.project.shots[0]!.id, scopeKey: 'trial', timeMs: 0, selectedLayerIds: [], primaryLayerId: null,
      trialHistory: store.history.trialHistory(trial.project) }, original.project);
  expect(saved.recoveryFilePath.startsWith(path.join(parent, 'trials'))).toBe(true);
  const restart = new RecoveryFileSystemService({}, path.join(parent, 'trials'));
  restart.trackTrial(root, upgradeSourceVersion);
  const retrieved = await new RecoveryService({ fileSystem: restart }).restore(root, saved.recoveryFilePath, trial.project.id);
  expect(retrieved.project.name).toBe('试改');
  const recovered = new EditorProjectStore();
  recovered.open(root, original.project);
  recovered.restore(retrieved.project, retrieved.editingContext?.trialHistory);
  expect(recovered.getSnapshot()?.dirty).toBe(true);
  expect(recovered.redo()).toBe(true);
  expect(recovered.getSnapshot()?.project.name).toBe('后改');
  recovered.undo(); recovered.undo();
  expect(recovered.getSnapshot()?.project.name).toBe('旧稿');
  let entered = false;
  await expect(service.transact(root, async () => { entered = true; })).rejects.toThrow('新版');
  expect(entered).toBe(false);
  expect(await readdir(path.join(root, 'recovery'))).toEqual([]);
  const request = { projectRoot: root, upgradeSourceVersion, project: trial.project,
    editor: { openInstanceId: store.getProjectInstanceId()!, revision: trial.revision } };
  const { document, reused } = await service.upgradeProject(request);
  expect(reused).toBe(false);
  const recents = new RecentProjectsService({ configurationFilePath: path.join(parent, 'recent.json') });
  await recents.recordEntry(original);
  await recents.recordUpgrade(document, root, upgradeSourceVersion);
  await recents.recordEntry(document);
  expect(await recents.continuation(original)).toBe(document.projectRoot);
  expect((await recents.list('known')).map(row => row.projectRoot)).toEqual([document.projectRoot]);
  expect(await recents.continuation({ ...original, upgradeSourceVersion: '0'.repeat(64) })).toBeUndefined();
  expect(document.projectRoot).toBe(path.join(parent, '旧稿-新版.pandastage'));
  expect(document.project.id).toBe(trial.project.id);
  expect((await service.upgradeProject(request)).reused).toBe(true);
  await controller.switchProject(document.projectRoot, { check: () => {}, publishedUpgrade: {
    projectRoot: document.projectRoot, sourceVersion: upgradeSourceVersion } });
  expect(store.getSnapshot()?.dirty).toBe(false);
  store.history.redo();
  expect(store.getSnapshot()?.project.name).toBe('后改');
  store.history.undo();
  expect(store.getSnapshot()?.project.name).toBe('试改');
  expect(await readFile(file, 'utf8')).toBe(text);
  const independent = await new ProjectService().saveAsCopy({ ...request, parentDirectory: parent,
    projectName: '独立', revision: trial.revision, openInstanceId: 1 }, () => {});
  expect(independent.project.id).not.toBe(trial.project.id);
});

it('fails closed on full disk, changed source and changed target without replacing either', async () => {
  const { root, parent, file, text } = await legacy();
  const service = new ProjectService();
  const original = await service.openReadOnly(root);
  const request = { projectRoot: root, project: original.project, upgradeSourceVersion: original.upgradeSourceVersion! };
  const failed = new ProjectService({ fileSystem: new ProjectFileSystemService({
    beforeAtomicReplace: () => { throw Object.assign(Error('disk full'), { code: 'ENOSPC' }); },
  }) });
  await expect(failed.upgradeProject(request)).rejects.toThrow();
  expect(await readdir(parent)).toEqual([path.basename(root)]);
  await writeFile(file, text + ' ');
  await expect(service.upgradeProject(request)).rejects.toThrow();
  await writeFile(file, text);
  const { document } = await service.upgradeProject(request);
  await service.save(document.projectRoot, { ...document.project, name: '独立后改' });
  await expect(service.upgradeProject(request)).rejects.toThrow();
  expect((await service.open(document.projectRoot)).project.name).toBe('独立后改');
  expect(await readFile(file, 'utf8')).toBe(text);
});

it('refuses a damaged installed asset on a repeated upgrade even if only undo needs it', async () => {
  const { root, file, text } = await legacy();
  const relativePath = 'assets/image.png';
  const asset = { id: '90000000-0000-4000-8000-000000000003', kind: 'image', name: '试改', relativePath,
    mimeType: 'image/png', width: 128, height: 128, usage: 'uncategorized', keywords: [] };
  await writeFile(file, JSON.stringify({ ...JSON.parse(text), assets: [asset] }));
  await writeFile(path.join(root, relativePath), 'original');
  const original = await new ProjectService().openReadOnly(root);
  const project = { ...original.project, assets: [] };
  const service = new ProjectService({ getCurrentProjectSnapshot: () => ({ project, revision: 1, openInstanceId: 1 }) });
  const request = { projectRoot: root, project, upgradeSourceVersion: original.upgradeSourceVersion!,
    editor: { revision: 1, openInstanceId: 1 } };
  const result = await service.upgradeProject(request);
  const target = path.join(result.document.projectRoot, relativePath);
  expect(await readFile(target, 'utf8')).toBe('original');
  await writeFile(target, 'tampered');
  await expect(service.upgradeProject(request)).rejects.toThrow();
  expect(await readFile(path.join(root, relativePath), 'utf8')).toBe('original');
});

it('allows a relink preview but never installs a file in the original legacy directory', async () => {
  const { root, parent, file, text } = await legacy();
  const relativePath = 'assets/old.png';
  const bytes = await readFile('tests/fixtures/assets/熊猫 图片.png');
  const asset = { id: '90000000-0000-4000-8000-000000000004', kind: 'image', name: '原件', relativePath,
    mimeType: 'image/png', width: 128, height: 128, usage: 'uncategorized', keywords: [],
    sha256: createHash('sha256').update(bytes).digest('hex') };
  const original = JSON.stringify({ ...JSON.parse(text), assets: [asset] });
  await writeFile(file, original);
  await writeFile(path.join(parent, 'old.png'), bytes);
  const projects = new ProjectService();
  const { project } = await projects.openReadOnly(root);
  const service = new AssetFolderRelinkService(projects, () => ({ project, revision: 1, openInstanceId: 1 }));
  const scope = { projectRoot: root, projectId: project.id, revision: 1, openInstanceId: 1 };
  const preview = await service.plan(scope, parent);
  if (!preview.ok) throw Error(preview.message);
  const candidateId = preview.rows[0]!.candidates[0]!.id;
  await expect(service.apply({ ...scope, token: preview.token, choices: [{ assetId: asset.id, candidateId }] }))
    .resolves.toMatchObject({ ok: false, message: expect.stringContaining('新版') });
  expect(await readdir(path.join(root, 'assets'))).toEqual([]);
  expect(await readFile(file, 'utf8')).toBe(original);
  const upgrade = new ProjectService({ getCurrentProjectSnapshot: () => ({ project, revision: 1, openInstanceId: 1 }) });
  const { document } = await upgrade.upgradeProject({ projectRoot: root, project,
    upgradeSourceVersion: (await upgrade.openReadOnly(root)).upgradeSourceVersion!,
    editor: { revision: 1, openInstanceId: 1 } });
  const next = { ...scope, projectRoot: document.projectRoot };
  const retry = await service.plan(next, parent);
  if (!retry.ok) throw Error(retry.message);
  await expect(service.apply({ ...next, token: retry.token, choices: [{ assetId: asset.id, candidateId: retry.rows[0]!.candidates[0]!.id }] }))
    .resolves.toMatchObject({ ok: true, rows: [{ status: 'restored' }] });
  expect(await readFile(path.join(document.projectRoot, relativePath))).toEqual(bytes);
  expect(await readdir(path.join(root, 'assets'))).toEqual([]);
});

it('routes an alias-opened trial and its restored adoption to the same private recovery owner across restart', async () => {
  const { parent, root, file, text } = await legacy();
  const alias = path.join(parent, 'alias.pandastage');
  await symlink(root, alias, 'junction');
  const privateRoot = path.join(parent, 'trials');
  const files = new RecoveryFileSystemService({}, privateRoot);
  const service = new ProjectService({ onTrialOpen: (source, version) => files.trackTrial(source, version) });
  const opened = await service.open(alias);
  const recovery = new RecoveryService({ fileSystem: files, nowMs: () => Date.now() + 5000 });
  const autosave = new AutosaveService({ recoveryService: recovery });
  let saved;
  try {
    autosave.track({ projectRoot: alias, project: opened.project, revision: 0, dirty: false });
    autosave.update({ projectRoot: alias, project: { ...opened.project, name: '别名试改' }, revision: 1, dirty: true });
    await autosave.tick(alias);
    saved = await recovery.detectLatest(root, opened.project);
    expect(saved?.project.name).toBe('别名试改');
    expect(saved?.recoveryFilePath.startsWith(privateRoot)).toBe(true);
    expect(await readdir(path.join(root, 'recovery'))).toEqual([]);
  } finally { await autosave.stopAll(); }
  const restart = new RecoveryFileSystemService({}, privateRoot);
  const reopened = await new ProjectService({ onTrialOpen: (source, version) => restart.trackTrial(source, version) }).open(root);
  const restartedRecovery = new RecoveryService({ fileSystem: restart, nowMs: () => Date.now() + 10000 });
  const restartedAutosave = new AutosaveService({ recoveryService: restartedRecovery });
  try {
    const candidate = await restartedRecovery.restore(alias, saved!.recoveryFilePath, reopened.project.id);
    restartedAutosave.track({ projectRoot: alias, project: reopened.project, revision: 0, dirty: false });
    const token = restartedAutosave.issueRestoreAdoptionToken(alias, candidate);
    expect(token).toMatch(/^[a-f0-9-]{36}$/u);
    restartedAutosave.update({ projectRoot: alias, project: candidate.project, revision: 1, dirty: true,
      adoptedRecoveryToken: token!, adoptedRecoveryFilePath: candidate.recoveryFilePath });
    expect(restartedAutosave.getSettledRecoveryFileNames(alias, 'explicit-save')).toContain(path.basename(candidate.recoveryFilePath));
    await restartedAutosave.discard(alias, reopened.project.id);
    expect((await restartedRecovery.detectLatest(root, reopened.project))?.recoveryFilePath).toBe(candidate.recoveryFilePath);
    expect(await readdir(path.join(root, 'recovery'))).toEqual([]);
    expect(await readFile(file, 'utf8')).toBe(text);
  } finally { await restartedAutosave.stopAll(); }
});

it('canonicalizes the upgrade recent mapping across aliases and removes the old alias entry', async () => {
  const { parent, root } = await legacy();
  const alias = path.join(parent, 'alias.pandastage');
  await symlink(root, alias, 'junction');
  const service = new ProjectService();
  const original = await service.openReadOnly(alias);
  const recents = new RecentProjectsService({ configurationFilePath: path.join(parent, 'recent.json') });
  await recents.recordEntry(original);
  const result = await service.upgradeProject({ projectRoot: alias,
    project: original.project, upgradeSourceVersion: original.upgradeSourceVersion! });
  await recents.recordUpgrade(result.document, alias, original.upgradeSourceVersion!);
  const restart = new RecentProjectsService({ configurationFilePath: path.join(parent, 'recent.json') });
  expect(await restart.continuation(await service.openReadOnly(root))).toBe(result.document.projectRoot);
  expect((await restart.list('known')).map(row => row.projectRoot)).toEqual([result.document.projectRoot]);
});

it('cancels already staged native publication, preserving the original bytes and live edit', async () => {
  const { parent, root, file, text } = await legacy();
  const original = await new ProjectService().openReadOnly(root);
  const project = { ...original.project, name: '保留该试改' };
  let cancelled = false;
  const service = new ProjectService({
    getCurrentProjectSnapshot: () => ({ project, revision: 2, openInstanceId: 1 }),
    fileSystem: new ProjectFileSystemService({
      beforeAtomicReplace: () => { cancelled = true; },
    }),
  });
  await expect(service.upgradeProject({ projectRoot: root, project, upgradeSourceVersion: original.upgradeSourceVersion!,
    editor: { revision: 2, openInstanceId: 1 } }, () => { if (cancelled) throw Error('用户取消'); }))
    .rejects.toThrow('用户取消');
  expect(cancelled).toBe(true);
  expect(await readdir(parent)).toEqual([path.basename(root)]);
  expect(await readFile(file, 'utf8')).toBe(text);
  expect(project.name).toBe('保留该试改');
});

it('protects a current-schema inline original when desktop structural files and private trial recovery are enabled', async () => {
  const { parent, root, file } = await legacy();
  const currentSchema = (await new ProjectService().openReadOnly(root)).project;
  const text = JSON.stringify(currentSchema);
  await writeFile(file, text);
  expect((await new ProjectService().openReadOnly(root)).upgradeSourceVersion).toBeUndefined();
  const files = new RecoveryFileSystemService({}, path.join(parent, 'trials'));
  const desktop = new ProjectService({ structureFiles: true, onTrialOpen: (source, version) => files.trackTrial(source, version) });
  const opened = await desktop.open(root);
  expect(opened.migrated).toBe(false);
  expect(opened.upgradeSourceVersion).toMatch(/^[a-f0-9]{64}$/u);
  expect(files.recoveryDirectory(root)).toContain(path.join(parent, 'trials'));
  await expect(desktop.save(root, { ...opened.project, name: '试改' })).rejects.toThrow('新版');
  let entered = false;
  await expect(desktop.transact(root, async () => { entered = true; })).rejects.toThrow('新版');
  await expect(desktop.seriesWriter().transact(root, async () => { entered = true; })).rejects.toThrow('新版');
  expect(entered).toBe(false);
  expect(await readFile(file, 'utf8')).toBe(text);
  const fresh = await desktop.create(path.join(parent, 'new.pandastage'), { name: '新稿' });
  expect((await desktop.open(fresh.projectRoot)).upgradeSourceVersion).toBeUndefined();
});
