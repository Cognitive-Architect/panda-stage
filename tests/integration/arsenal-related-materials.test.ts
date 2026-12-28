import { copyFile, lstat, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { createArsenalShelf } from '../../src/main/ipc/arsenal-shelf';
import { createVerifiedRelatedUse } from '../../src/main/ipc/arsenal-related-use';
import { HashService } from '../../src/main/services/HashService';
import * as windowsVolume from '../../src/main/services/windows-volume';
import { selectedSourceVersion } from '../../src/main/services/selected-source-version';
import { DesktopLibraryCommandSchema } from '../../src/shared/desktop-automation-api';
import { ProjectService } from '../../src/main/services/ProjectService';
import { AssetImportService } from '../../src/main/services/AssetImportService';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { ShotService } from '../../src/domain/services/ShotService';
import { LayerService } from '../../src/domain/services/LayerService';
import { AudioClipService } from '../../src/domain/services/AudioClipService';

it('keeps author evidence, rejected suggestions, and actual saved-shot direct media uses separate', async () => {
  const profile = await realpath(await mkdtemp(path.join(tmpdir(), 'arsenal-related-')));
  const root = path.join(profile, 'library');
  await mkdir(root);
  const image = 'tests/fixtures/fla-object-motion/animate-5.png';
  for (const name of ['酒楼.png','桌椅.png','另一套.png','内景.png']) await copyFile(image, path.join(root, name));
  const audio = path.join(root, '街声.wav');
  const ffmpegPath = process.env.PANDA_TEST_FFMPEG ?? (process.platform === 'win32' ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe') : 'ffmpeg');
  await promisify(execFile)(ffmpegPath, ['-loglevel','error','-f','lavfi','-i','anoisesrc=color=pink:duration=1:seed=3','-c:a','pcm_s16le',audio]);
  const original = '清单：桌椅.png 内景.png\n<script>erase()</script>';
  await writeFile(path.join(root, '酒楼.txt'), original);
  const identity = async (relativePath: string) => ({ relativePath,
    sourceVersion: selectedSourceVersion(await lstat(path.join(root, relativePath), { bigint: true })) });
  const anchor = await identity('酒楼.png'), chair = await identity('桌椅.png'), other = await identity('另一套.png'),
    interior = await identity('内景.png'), sound = await identity('街声.wav');
  const projectService = new ProjectService();
  const doc = await projectService.createAt(profile, '酒楼工程', { name: '酒楼工程' });
  const scene = new ShotService().create(doc.project, { name: '街景', durationMs: 2000 });
  const openInstanceId = 1;
  const snapshot = { projectRoot: doc.projectRoot, project: scene, revision: 0, openInstanceId };
  const media = new FFmpegAdapter({ ffmpegPath, ffprobePath: process.platform === 'win32' ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe') : 'ffprobe' });
  const importer = new AssetImportService({ projectService, audioProbe: media, getCurrentProjectSnapshot: () => snapshot });
  const imported = await importer.importCandidates({ projectRoot: doc.projectRoot, project: scene, baseRevision: 0,
    candidates: [{ sourcePath: path.join(root,anchor.relativePath), declaredMimeType: 'image/png' }, { sourcePath: audio, declaredMimeType: 'audio/wav' }] });
  const [imageAsset, audioAsset] = imported.results.map(row => row.asset!);
  const shotId = scene.shots[0]!.id;
  const placed = new LayerService().createFromAsset(imported.project, shotId,
    { version: 2, type: 'asset-image', assetId: imageAsset!.id, position: { x: 10, y: 20 } });
  const withAudio = new AudioClipService().create(placed.project, { shotId, assetId: audioAsset!.id, role: 'sfx', startMs: 100, endMs: 500 });
  const revision = imported.savedRevision + 1;
  await projectService.save(doc.projectRoot, withAudio, revision);
  const saved = (await projectService.openReadOnly(doc.projectRoot)).project;
  const scope = { projectRoot: doc.projectRoot, projectId: saved.id, openInstanceId, revision, shotId };
  let tracked = { project: saved, revision, openInstanceId, dirty: false };
  const proof = createVerifiedRelatedUse(projectService, root => root === doc.projectRoot ? tracked : null);
  const open = () => createArsenalShelf(profile, undefined, proof);
  let shelf = open();
  try {
    const query = { type: 'material-related', anchor } as const;
    expect(DesktopLibraryCommandSchema.safeParse({ name: 'library.shelf', root, action: query }).success).toBe(true);
    const report = await shelf.run(root, { type: 'material-author', anchor }, 'director');
    if (report.kind !== 'material-author') throw Error('Expected author report');
    const author = report.documents[0]!;
    const origin = { kind: 'author', document: { relativePath: author.relativePath, sourceVersion: author.sourceVersion },
      documentDigest: author.sha256, quote: '清单：桌椅.png 内景.png' } as const;
    await expect(shelf.run(root, { type: 'material-related-add', anchor, target: other, origin }, 'agent')).rejects.toThrow(/明确/u);
    await shelf.run(root, { type: 'material-related-add', anchor, target: chair, origin }, 'director');
    await shelf.run(root, { type: 'material-related-add', anchor, target: interior, origin }, 'director');
    await shelf.run(root, { type: 'material-related-add', anchor, target: other, origin: { kind: 'suggestion', reason: '外观类似，待试' } }, 'agent');
    await expect(shelf.run(root, { type: 'material-related-add', anchor, target: other, origin: { kind: 'used', scope } }, 'director')).rejects.toThrow(/确切/u);
    const actualAudio = path.join(doc.projectRoot, audioAsset!.relativePath);
    const actualBytes = await readFile(actualAudio);
    const used = { type: 'material-related-add', anchor, target: sound, origin: { kind: 'used', scope } } as const;
    await writeFile(actualAudio, 'damaged');
    await expect(shelf.run(root, used, 'director')).rejects.toThrow(/确切/u);
    await rm(actualAudio);
    await expect(shelf.run(root, used, 'director')).rejects.toThrow(/确切/u);
    await writeFile(actualAudio, actualBytes);
    tracked = { ...tracked, project: { ...saved, name: 'same-ID uncommitted substitute' } };
    await expect(shelf.run(root, used, 'director')).rejects.toThrow(/确切/u);
    tracked = { ...tracked, project: saved };
    const hashFile = HashService.prototype.hashFile;
    const late = vi.spyOn(HashService.prototype, 'hashFile').mockImplementation(async function (this: HashService, file, signal, expected) {
      const result = await hashFile.call(this, file, signal, expected);
      if (file === actualAudio) tracked = { ...tracked, dirty: true };
      return result;
    });
    try { await expect(shelf.run(root, used, 'director')).rejects.toThrow(/确切/u); }
    finally { late.mockRestore(); tracked = { ...tracked, dirty: false }; }
    const availability = vi.spyOn(windowsVolume, 'queryWindowsFileAvailability').mockImplementation(async file =>
      file === actualAudio ? 'cloud-only' : 'local');
    const readHash = vi.spyOn(HashService.prototype, 'hashFile');
    try {
      await expect(shelf.run(root, used, 'director')).rejects.toThrow(/确切/u);
      expect(readHash.mock.calls.some(([file]) => file === actualAudio)).toBe(false);
    } finally { readHash.mockRestore(); availability.mockRestore(); }
    expect(await shelf.run(root, query, 'director')).toMatchObject({ items: expect.not.arrayContaining([expect.objectContaining({ origin: 'used' })]) });
    await shelf.run(root, { type: 'material-related-add', anchor, target: sound, origin: { kind: 'used', scope } }, 'director');
    shelf.close(); shelf = open();
    const read = async () => {
      const value = await shelf.run(root, query, 'director');
      if (value.kind !== 'material-related') throw Error('Expected related report');
      return value;
    };
    const reportAfter = await read();
    expect(reportAfter.items).toMatchObject(expect.arrayContaining([
      expect.objectContaining({ target: chair, origin: 'author', author: expect.objectContaining({ relativePath: author.relativePath, quote: origin.quote }) }),
      expect.objectContaining({ target: other, origin: 'suggestion', reason: '外观类似，待试' }),
      expect.objectContaining({ target: sound, origin: 'used', use: expect.objectContaining({ projectId: saved.id, shotId, sourceAssetId: imageAsset!.id, targetAssetId: audioAsset!.id }) }),
    ]));
    const usedReceipt = reportAfter.items.find(row => row.origin === 'used')!;
    const dossier = { type: 'material-dossier-record', anchor, category: 'scene',
      entry: { field: 'usage', value: '街景共用原画与街声' }, basis: 'trial-reported',
      note: '人工试演观察；只附同镜头保存共用依据', relatedUseId: usedReceipt.id } as const;
    await shelf.run(root, dossier, 'director');
    expect(await shelf.run(root, { type: 'material-dossier', anchor, category: 'scene' }, 'director')).toMatchObject({
      kind: 'material-dossier', fields: expect.arrayContaining([expect.objectContaining({
        field: 'usage', status: 'trial-reported', current: expect.objectContaining({
          enteredBy: 'director', relatedUseId: usedReceipt.id, useEvidence: 'saved-co-use',
        }),
      })]),
    });
    await shelf.setAgentAccess(root, { level: 2 });
    const agent = await shelf.run(root, query, 'agent');
    expect(agent).toMatchObject({ kind: 'material-related', items: expect.not.arrayContaining([expect.objectContaining({ origin: 'used' })]) });
    const restrictedDossier = await shelf.run(root, { type: 'material-dossier', anchor, category: 'scene' }, 'agent');
    expect(restrictedDossier).toMatchObject({ fields: expect.arrayContaining([expect.objectContaining({
      field: 'usage', current: expect.objectContaining({ useEvidence: 'unavailable' }),
    })]) });
    expect(JSON.stringify(restrictedDossier)).not.toContain(usedReceipt.id);
    await shelf.setAgentAccess(root, { level: 5 });
    const suggestion = reportAfter.items.find(row => row.origin === 'suggestion')!;
    await shelf.run(root, { type: 'material-related-reject', anchor, id: suggestion.id, rejected: true }, 'director');
    await rm(path.join(root, interior.relativePath));
    expect((await read()).items).toMatchObject(expect.arrayContaining([
      expect.objectContaining({ target: interior, status: 'unavailable' }),
      expect.objectContaining({ target: chair, status: 'available' }),
      expect.objectContaining({ target: other, status: 'rejected' }),
    ]));
    expect(await readFile(path.join(root, '酒楼.txt'), 'utf8')).toBe(original);
    expect(await readFile(path.join(root, anchor.relativePath))).toEqual(await readFile(image));
    expect((await projectService.openReadOnly(doc.projectRoot)).project).toEqual(saved);
  } finally { shelf.close(); await rm(profile, { recursive: true, force: true }); }
}, 15000);
