import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow, IpcMain } from 'electron';
import { expect, it, vi } from 'vitest';
import { evaluateShotAtTime, LayerService, ProjectSchema, ShotService, type Project } from '../../src/domain';
import { editShotApproval } from '../../src/domain/services/ShotFinalService';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { ProjectService } from '../../src/main/services/ProjectService';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import { appearanceTurnFixture } from '../helpers/appearanceTurnFixture';
import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';
import { IDS } from '../unit/domain/testProject';

it('shares one impact and grouped adoption on the workbench/Agent wire, replaying old motion and reopening one Shot withdrawal', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-artwork-return-'));
  const root = path.join(directory, '舞台.pandastage');
  const otherRoot = path.join(directory, '旧工程.pandastage');
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const senderFrame = { routingId: 2 };
  let preview: Project | undefined;
  const previewedShots: string[] = [];
  const sender = { id: 23, mainFrame: senderFrame, isLoadingMainFrame: () => false,
    send: (_channel: string, raw: unknown) => {
      const request = DesktopAutomationRendererRequestSchema.parse(raw);
      const result = executeDesktopAutomation(request, (next, shotId, range) => {
        if (range !== 'shot') return false;
        preview = next; previewedShots.push(shotId); return true;
      });
      if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
        hasProject: true, dirty: false, paused: false, busy: false, navigationBlocked: false,
        lifecycleAvailable: true, visualAvailable: true,
      };
      ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
    } };
  const stop = await startDesktopAutomation({ ipcMain: ipc as unknown as IpcMain, userData: directory,
    cliFile: 'panda-live.cjs', appVersion: 'test',
    getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as BrowserWindow });
  try {
    const projects = new ProjectService();
    const host = await projects.create(root, { name: '舞台' });
    await projects.create(otherRoot, { name: '旧工程' });
    const otherFile = path.join(otherRoot, 'project.json');
    const otherBefore = await readFile(otherFile);
    const delivery = path.join(directory, '已交付.mp4');
    await writeFile(delivery, 'already-delivered');
    const fixture = appearanceTurnFixture();
    const start = { ...fixture.project, id: host.project.id };
    const first = start.shots[0]!;
    const lead = first.layers.find(layer => layer.id === fixture.input.layerId)!;
    if (lead.source.kind !== 'character') throw Error('rig missing');
    const rig = start.characters.find(character => character.id === (lead.source.kind === 'character' && lead.source.characterId));
    if (rig?.mode !== 'adaptive-parts') throw Error('rig missing');
    const secondProject = ['第二镜', '定稿镜', '未选镜'].reduce((current, name) =>
      new ShotService().create(current, { name, durationMs: first.durationMs }), start);
    const ids = secondProject.shots.slice(1).map(shot => shot.id);
    let assembled = ids.reduce((project, id) => new LayerService().createFromAdaptiveCharacter(project, id, rig.id, { x: 500, y: 540 }).project, secondProject);
    const bad = randomUUID();
    const original = IDS.assetChar, replacement = IDS.assetChar2;
    const input = { originalAssetId: original, replacementAssetId: replacement };
    const assets = [...assembled.assets, { ...assembled.assets.find(asset => asset.id === original)!, id: bad, width: 6, height: 3, relativePath: 'assets/ill.png' }];
    const prop = first.layers.find(layer => layer.id === fixture.input.grip.propLayerId)!;
    if (prop.source.kind !== 'asset') throw Error('ordinary picture missing');
    const propAssetId = prop.source.assetId;
    const propAsset = assets.find(asset => asset.id === propAssetId)!;
    const artA = randomUUID(), artB = randomUUID();
    assets.push({ ...propAsset, id: artA, relativePath: 'assets/picture-a.png' },
      { ...propAsset, id: artB, relativePath: 'assets/picture-b.png' });
    assembled = await (async () => {
      const baked = await Promise.all(assets.map(async (asset, i) => {
        if (asset.kind !== 'image') return asset;
        const color = 40 + i * 30;
        const data = Uint8Array.from({ length: asset.width * asset.height * 4 }, (_, index) => index % 4 === 3 ? 255 : color);
        const bytes = encodeRgbaPng({ width: asset.width, height: asset.height, data });
        const relativePath = 'assets/' + path.basename(asset.relativePath);
        const file = path.join(root, relativePath);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, bytes);
        return { ...asset, relativePath, sha256: createHash('sha256').update(bytes).digest('hex') };
      }));
      return ProjectSchema.parse({ ...assembled, assets: baked });
    })();
    assembled = editShotApproval(assembled, ids[1]!, 'finalize');
    await projects.save(root, assembled);
    editor.open(root, (await projects.openReadOnly(root)).project);
    const before = editor.getSnapshot()!.project;
    const run = await desktopAutomationSocket(path.join(directory, (await readdir(directory)).find(file => file.startsWith('desktop-automation-'))!));
    const wire = async (action: { kind: string; [key: string]: unknown }, workbench = false, name = 'rehearsal') => {
      const { session, revision: expectedRevision } = (await run('query', { target: { kind: 'project' } })).data;
      const command = { session, action: { ...action, ...(['preview', 'batch-status', 'compare', 'derive'].includes(action.kind) || name === 'director.review' ? {} : { expectedRevision }) } };
      if (workbench) return ipc.handle.mock.calls.find(([channel]) => channel === IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL)![1](
        { sender, senderFrame }, { name, ...command, ...(name === 'director.review' ? { expectedRevision } : {}) });
      return run(name, { ...command, ...(name === 'director.review' ? { expectedRevision } : {}) });
    };
    const impact = await wire({ kind: 'artwork-return-impact', input });
    expect(await wire({ kind: 'artwork-return-impact', input }, true)).toEqual(impact);
    expect(impact.data.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ shotId: first.id, partId: expect.any(String) }),
      expect.objectContaining({ shotId: ids[1], blocked: '已定稿' }),
    ]));
    const unmatched = await wire({ kind: 'artwork-return-impact', input: { ...input, replacementAssetId: bad } });
    expect(unmatched.data.rows.every((row: { blocked?: string }) => row.blocked)).toBe(true);
    const shotIds = [first.id, ids[0]!];
    const chosenPart = rig.parts[0]!.partId;
    const from = await wire({ kind: 'start', shotIds, goal: '旧镜采用独立画稿', variants: [{ label: '新版画稿',
      operations: shotIds.map(shotId => ({ name: 'shot.artwork-return', shotId, input: { ...input,
        ...(shotId === first.id && { targets: [{ layerId: lead.id, partId: chosenPart }] }),
      } })) }] }, true);
    expect(from).toMatchObject({ ok: true, data: { candidates: [{ changed: 0 }, { changed: expect.any(Number) }] } });
    const { setId, candidates } = from.data;
    expect(await wire({ kind: 'preview', setId, candidateId: candidates[1].id, shotId: first.id })).toMatchObject({ ok: true, data: { status: 'previewed' } });
    expect(editor.getSnapshot()!.project).toBe(before);
    const posedBefore = evaluateShotAtTime(before.shots[0]!, 250, before);
    const posedAfter = evaluateShotAtTime(preview!.shots[0]!, 250, preview!);
    expect(posedAfter.layers.find(layer => layer.id === lead.id)?.characterBonePose).toEqual(
      posedBefore.layers.find(layer => layer.id === lead.id)?.characterBonePose);
    expect(posedAfter.layers.find(layer => layer.id === fixture.input.grip.propLayerId)).toEqual(
      posedBefore.layers.find(layer => layer.id === fixture.input.grip.propLayerId));
    expect(await wire({ kind: 'preview', setId, candidateId: candidates[1].id, shotId: ids[0] }, true))
      .toMatchObject({ ok: true, data: { status: 'previewed', shotId: ids[0] } });
    expect(previewedShots).toEqual([first.id, ids[0]]);
    expect(editor.getSnapshot()!.project).toBe(before);
    const newFile = path.join(root, before.assets.find(asset => asset.id === replacement)!.relativePath);
    const actual = await readFile(newFile);
    await writeFile(newFile, 'not the accepted pixels');
    await expect(wire({ kind: 'confirm', setId, candidateId: candidates[1].id, acceptPartialMedia: true }))
      .rejects.toThrow('新画稿缺失');
    expect(editor.getSnapshot()!.project).toBe(before);
    await writeFile(newFile, actual);
    const confirmed = await wire({ kind: 'confirm', setId, candidateId: candidates[1].id }, true);
    expect(confirmed).toMatchObject({ ok: true, data: { changed: true, directorReviewStatus: 'recorded' } });
    const adopted = editor.getSnapshot()!.project;
    expect(adopted.characters).toEqual(before.characters);
    expect(adopted.assets).toEqual(before.assets);
    expect(adopted.shots.slice(2)).toEqual(before.shots.slice(2));
    expect(adopted.shots[0]!.layers.find(layer => layer.id === lead.id)?.characterAppearance?.partImages).toEqual({
      [chosenPart]: expect.objectContaining({ assetId: replacement }),
    });
    expect(adopted.shots[0]!.timelineEvents).toEqual(before.shots[0]!.timelineEvents);
    expect(adopted.shots[0]!.layers.find(layer => layer.id === lead.id)?.shotMotion?.tracks).toEqual(
      before.shots[0]!.layers.find(layer => layer.id === lead.id)?.shotMotion?.tracks);
    await projects.save(root, adopted);
    editor.open(root, (await projects.openReadOnly(root)).project);
    const reviewId = confirmed.data.directorReviewId;
    const groups = [{ shotId: first.id, kind: 'content' }];
    const operationId = randomUUID();
    const action = { kind: 'reverse', reviewId, groups };
    const read = await wire({ ...action, preview: true }, true, 'director.review');
    expect(read).toMatchObject({ ok: true, data: { status: 'preview', groups: [{ ...groups[0], status: 'available' }] } });
    const originalFile = path.join(root, before.assets.find(asset => asset.id === original)!.relativePath);
    const originalBytes = await readFile(originalFile);
    await writeFile(originalFile, 'the original just changed');
    await expect(wire({ ...action, operationId }, false, 'director.review')).rejects.toThrow('将恢复的画稿缺失或内容已变');
    expect(editor.getSnapshot()!.project.shots[0]).toEqual(adopted.shots[0]);
    await writeFile(originalFile, originalBytes);
    const result = await wire({ ...action, operationId }, false, 'director.review');
    expect(result).toMatchObject({ ok: true, data: { changed: true, status: 'reversed', directorReviewId: operationId, directorReviewStatus: 'recorded' } });
    await expect(wire({ ...action, groups: [{ shotId: ids[0], kind: 'content' }], operationId }, false, 'director.review'))
      .rejects.toThrow('belongs to another selection');
    await projects.save(root, editor.getSnapshot()!.project);
    const reopened = (await projects.openReadOnly(root)).project;
    expect(reopened.shots[0]).toEqual(before.shots[0]);
    expect(reopened.shots[1]).toEqual(adopted.shots[1]);
    editor.open(root, reopened);
    const restore = { kind: 'restore', reviewId: operationId, operationId: randomUUID() };
    await writeFile(newFile, 'the replacement just changed');
    await expect(wire(restore, false, 'director.review')).rejects.toThrow('将恢复的画稿缺失或内容已变');
    expect(editor.getSnapshot()!.project.shots[0]).toEqual(before.shots[0]);
    await writeFile(newFile, actual);
    expect(await wire(restore, false, 'director.review')).toMatchObject({ ok: true, data: { status: 'restored', changed: true } });
    expect(editor.getSnapshot()!.project.shots[0]).toEqual(adopted.shots[0]);
    expect(editor.getSnapshot()!.project.shots[1]).toEqual(adopted.shots[1]);
    // Use the production socket and Main's two-phase retention, not a renderer-only confirm.
    const initial = editor.getSnapshot()!;
    const set = randomUUID();
    const picture = (replacementAssetId: string, originalAssetId = propAssetId) => ({
      name: 'shot.artwork-return', shotId: first.id,
      input: { originalAssetId, replacementAssetId, targets: [{ layerId: prop.id }] },
    });
    expect(await wire({ kind: 'start-batch', planId: set, shotIds: [first.id], goal: '合版时仅确认选中的画稿',
      variants: [
        { label: 'A', operations: [picture(artA)] },
        { label: 'B', operations: [picture(artB), { name: 'camera.edit', shotId: first.id, edit: { kind: 'mode', mode: 'manual' } }] },
      ] })).toMatchObject({ ok: true, data: { pending: 2 } });
    const batch = await wire({ kind: 'batch-status', setId: set });
    const candidateIds = batch.data.rows.map((row: { id: string }) => row.id);
    expect(await wire({ kind: 'batch-advance', setId: set, candidateIds })).toMatchObject({ ok: true, data: { ready: 2 } });
    const compared = await wire({ kind: 'compare', setId: set, candidateIds });
    const [a, b] = compared.data.candidates as { id: string; paths: { field?: string }[][] }[];
    await expect(wire({ kind: 'derive', setId: set, candidateId: a!.id, variant: {
      label: '在 A 稿上继续换 B 稿', operations: [picture(artB, artA)],
    } })).rejects.toThrow('同一位置不能连续换源');
    const unrelated = first.layers.find(layer => layer.name === '视线目标')!;
    const derived = await wire({ kind: 'derive', setId: set, candidateId: a!.id, variant: {
      label: '保留 A 稿，删无关图层', operations: [{ name: 'layer.edit', shotId: first.id, layerId: unrelated.id,
        edit: { kind: 'delete', timeMs: 0 } }],
    } });
    const propFile = path.join(root, before.assets.find(asset => asset.id === propAssetId)!.relativePath);
    const propBytes = await readFile(propFile);
    await writeFile(propFile, 'not the undo artwork');
    await expect(wire({ kind: 'confirm', setId: set, candidateId: derived.data.candidate.id })).rejects.toThrow('旧画稿不可恢复');
    expect(editor.getSnapshot()).toBe(initial);
    await writeFile(propFile, propBytes);
    const combined = await wire({ kind: 'combine', setId: set, label: 'A稿B运镜', picks: [
      { candidateId: a!.id, paths: a!.paths },
      { candidateId: b!.id, paths: b!.paths.filter(row => row[2]?.field === 'camera') },
    ] });
    expect(combined).toMatchObject({ ok: true, data: { candidate: { id: expect.any(String) } } });
    expect(editor.getSnapshot()).toBe(initial);
    const unusedFile = path.join(root, 'assets/picture-b.png');
    await rm(unusedFile);
    const selectedFile = path.join(root, 'assets/picture-a.png');
    const selectedBytes = await readFile(selectedFile);
    const adoption = { kind: 'confirm', setId: set, candidateId: combined.data.candidate.id };
    await writeFile(selectedFile, 'not the chosen artwork');
    await expect(wire(adoption)).rejects.toThrow('新画稿缺失');
    expect(editor.getSnapshot()).toBe(initial);
    await writeFile(selectedFile, selectedBytes);
    expect(await wire(adoption)).toMatchObject({ ok: true, data: { changed: true, directorReviewStatus: 'recorded' } });
    const composed = editor.getSnapshot()!.project.shots[0]!;
    expect(composed.layers.find(layer => layer.id === prop.id)?.source).toEqual({ kind: 'asset', assetId: artA });
    expect(composed.layers.filter(layer => layer.id !== prop.id)).toEqual(initial.project.shots[0]!.layers.filter(layer => layer.id !== prop.id));
    expect(composed.camera?.mode).toBe('manual');
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(initial.project);

    const fullDraft = await wire({ kind: 'resume', draftId: combined.data.candidate.id });
    expect(await wire({ kind: 'confirm', setId: fullDraft.data.setId, candidateId: fullDraft.data.candidate.id }))
      .toMatchObject({ ok: true, data: { status: 'confirmed', changed: true, directorReviewStatus: 'recorded' } });
    expect(editor.getSnapshot()!.project.shots[0]).toEqual(composed);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(initial.project);

    const resumed = await wire({ kind: 'resume', draftId: combined.data.candidate.id });
    expect(resumed).toMatchObject({ ok: true, data: { status: 'resumed', setId: expect.any(String) } });
    const resumedId = resumed.data.setId, resumedCandidate = resumed.data.candidate.id;
    const resumedComparison = await wire({ kind: 'compare', setId: resumedId, candidateIds: [resumedCandidate] });
    const cameraPaths = (resumedComparison.data.candidates[0].paths as { field?: string }[][])
      .filter(row => row[2]?.field === 'camera');
    const cameraOnly = await wire({ kind: 'combine', setId: resumedId, label: '重开后只取运镜',
      picks: [{ candidateId: resumedCandidate, paths: cameraPaths }] });
    await rm(selectedFile); // A was deliberately dropped; this is only an edit to the camera.
    expect(await wire({ kind: 'confirm', setId: resumedId, candidateId: cameraOnly.data.candidate.id }))
      .toMatchObject({ ok: true, data: { changed: true } });
    expect(editor.getSnapshot()!.project.shots[0]).toEqual({ ...initial.project.shots[0], camera: composed.camera });

    expect(await readFile(otherFile)).toEqual(otherBefore);
    expect(await readFile(delivery, 'utf8')).toBe('already-delivered');
  } finally {
    editor.clear(); stop();
    await rm(directory, { recursive: true, force: true });
  }
});
