import { propCopyOutsideFrame } from '../../src/domain/services/prop-contact-visuals';
import { editorialClock, editorialView } from '../../src/domain/selectors/editorialClock';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow, IpcMain } from 'electron';
import { expect, it, vi } from 'vitest';
import { evaluateShotAtTime, LayerMotionService, LayerService, ProjectSchema, resolveLayerVisualParts, ShotService, type Project } from '../../src/domain';
import { planCharacterAppearance } from '../../src/domain/services/CharacterAppearanceService';
import { evaluatedLayerWorldMatrix } from '../../src/domain/layer-parent-space';
import { planShotArtworkReturn, type ShotArtworkReturnInput } from '../../src/domain/services/ShotArtworkReturnService';
import { editShotApproval } from '../../src/domain/services/ShotFinalService';
import { startDesktopAutomation } from '../../src/main/ipc/desktop-automation';
import { ProjectService } from '../../src/main/services/ProjectService';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { prepareDirectorReview, reverseDirectorReview } from '../../src/renderer/shell/desktopAutomationDirector';
import { applyDesktopBoneKey } from '../../src/renderer/shell/desktopAutomationTimeline';
import { DirectorReceiptSchema } from '../../src/shared/desktop-automation-director-api';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { IPC_CHANNELS } from '../../src/shared/ipc/channels';
import { planPropHandoff } from '../../src/domain/services/PropHandoffService';
import { handoffFixture } from '../helpers/propHandoffFixture';
import { appearanceTurnFixture } from '../helpers/appearanceTurnFixture';
import { desktopAutomationSocket } from '../helpers/desktopAutomationSocket';
import { withBones } from '../helpers/boneTreeFixtures';
import { IDS } from '../unit/domain/testProject';

/** Same authored RGBA bytes as the original per-byte fixture loop, but
 * fill each solid span natively (the background alone has 8M bytes). */
function fixturePixels(width: number, height: number, color: number,
  interior?: { x: number; y: number; width: number; height: number }) {
  const opaque = Buffer.from([color, color, color, 255]);
  const pixels = Buffer.alloc(width * height * 4, interior ? Buffer.from([color, color, color, 0]) : opaque);
  if (interior) for (let y = interior.y; y < interior.y + interior.height; y++) {
    pixels.fill(opaque, (y * width + interior.x) * 4, (y * width + interior.x + interior.width) * 4);
  }
  return pixels;
}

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
    const artA = randomUUID(), artB = randomUUID(), padded = randomUUID();
    if (propAsset.kind !== 'image') throw Error('expected prop image');
    assets.push({ ...propAsset, id: artA, relativePath: 'assets/picture-a.png' },
      { ...propAsset, id: artB, relativePath: 'assets/picture-b.png' },
      { ...propAsset, id: padded, width: propAsset.width + 6, height: propAsset.height + 8, relativePath: 'assets/padded.png' });
    assembled = await (async () => {
      const baked = await Promise.all(assets.map(async (asset, i) => {
        if (asset.kind !== 'image') return asset;
        const color = 40 + i * 30;
        const data = fixturePixels(asset.width, asset.height, color, asset.id === padded
          ? { x: 2, y: 3, width: propAsset.width + 2, height: propAsset.height + 3 } : asset.id === artA
            ? {x:1,y:2,width:asset.width - 2,height:asset.height - 3} : undefined);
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
    const grouped = await wire({ kind: 'artwork-return-impact', input, scopeShotIds: [first.id, ids[1]!] });
    expect(grouped).toMatchObject({ ok: true, data: { matchPlan: { status: 'ready', shotIds: [first.id],
      operations: [{ name: 'shot.artwork-return', shotId: first.id, input: {
        ...input, targets: expect.arrayContaining([expect.objectContaining({ layerId: lead.id, partId: rig.parts[0]!.partId })]),
      } }], blockedCount: expect.any(Number) } } });
    expect(grouped.data.rows.every((row: { shotId: string }) => [first.id, ids[1]].includes(row.shotId))).toBe(true);
    expect(grouped.data.matchPlan.operations[0].input.targets.every((target: { layerId: string; partId?: string }) =>
      grouped.data.rows.some((row: { shotId: string; layerId: string; partId?: string; blocked?: string }) => row.shotId === first.id &&
        row.layerId === target.layerId && row.partId === target.partId && !row.blocked))).toBe(true);
    expect(grouped.data.matchPlan.operations[0].input.targets.length).toBeGreaterThan(1);
    const nominated = { layerId: lead.id, partId: rig.parts[0]!.partId };
    const narrowed = await wire({ kind: 'artwork-return-impact', input: { ...input, targets: [nominated] }, scopeShotIds: [first.id] });
    expect(narrowed.data.matchPlan).toMatchObject({ status: 'ready', shotIds: [first.id], matchCount: 1, operations: [
      { name: 'shot.artwork-return', shotId: first.id, input: { ...input, targets: [nominated] } },
    ] });
    await expect(wire({ kind: 'artwork-return-impact', input: { ...input, targets: [{ layerId: randomUUID() }] }, scopeShotIds: [first.id] }))
      .rejects.toThrow('指定位置已不存在');
    const finalized = grouped.data.rows.find((row: { shotId: string; blocked?: string }) => row.shotId === ids[1] && row.blocked);
    const rejected = await wire({ kind: 'artwork-return-impact', input: { ...input, targets: [{ layerId: finalized.layerId,
      ...(finalized.partId && { partId: finalized.partId }) }] }, scopeShotIds: [ids[1]!] });
    expect(rejected.data.matchPlan).toMatchObject({ status: 'no-match', matchCount: 0, blockedCount: 1, operations: [] });
    expect(editor.getSnapshot()!.project).toBe(before);
    const unmatched = await wire({ kind: 'artwork-return-impact', input: { ...input, replacementAssetId: bad } });
    expect(unmatched.data.rows.every((row: { blocked?: string }) => row.blocked)).toBe(true);
    const shotIds = [first.id, ids[0]!];
    const chosenPart = rig.parts[0]!.partId;
    // The Agent's bounded computed match plan is directly executable by the
    // same workbench transaction; a director may narrow any match group.
    const group = (await wire({ kind: 'artwork-return-impact', input, scopeShotIds: [...shotIds, ids[1]!] })).data.matchPlan as {
      shotIds: string[]; operations: { name: string; shotId: string; input: typeof input & { targets: { layerId: string; partId?: string }[] } }[];
    };
    expect(group.shotIds).toEqual(shotIds);
    const from = await wire({ kind: 'start', shotIds: group.shotIds, goal: '旧镜采用独立画稿', variants: [{ label: '新版画稿',
      operations: group.operations.map(operation => operation.shotId === first.id ? {
        ...operation, input: { ...operation.input, targets: operation.input.targets.filter(target =>
          target.layerId === lead.id && target.partId === chosenPart) },
      } : operation) }] }, true);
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
    // A different-sized real transparent PNG, adopted through the same formal route.
    const beforeLocks = editor.getSnapshot()!.project;
    const lockedStage = beforeLocks.shots[0]!.layers.filter(layer => layer.source.kind === 'character' || layer.id === beforeLocks.shots[0]!.backgroundLayerId);
    editor.updateProject(lockedStage.reduce((current, layer) =>
      new LayerService().setLocked(current, first.id, layer.id, true), beforeLocks), '锁定演员与布景');
    const beforeRegistration = editor.getSnapshot()!.project;
    // The same-size candidate has a different silhouette, not just another ID.
    const directInput: ShotArtworkReturnInput = {originalAssetId: propAssetId, replacementAssetId: artA,
      targets: [{layerId: prop.id}]};
    const directImpact = await wire({kind:'artwork-return-impact',scopeShotIds:[first.id],input:directInput});
    expect(await wire({kind:'artwork-return-impact',scopeShotIds:[first.id],input:directInput},true)).toEqual(directImpact);
    const directRow = directImpact.data.rows.find((row: {layerId:string}) => row.layerId === prop.id);
    expect(directRow).toMatchObject({reviewFrames:expect.arrayContaining([
      expect.objectContaining({label:expect.stringContaining('挂接起'),timeMs:0}),
      expect.objectContaining({label:expect.stringContaining('挂接尾')}),
    ])});
    expect(directRow.blocked).toBeUndefined();
    const lockedDirect = new LayerService().setLocked(beforeRegistration,first.id,prop.id,true);
    expect(planShotArtworkReturn(lockedDirect,directInput).rows.find(row=>row.layerId===prop.id)?.blocked).toContain('解锁');
    const direct = await wire({kind:'start',shotIds:[first.id],goal:'同尺寸普通挂手换图',variants:[{label:'新碗',
      operations:[{name:'shot.artwork-return',shotId:first.id,input:directInput}]}]});
    const [originalDirect,candidateDirect]=direct.data.candidates;
    for(const frame of directRow.reviewFrames as {timeMs:number}[]) {
      for(const candidateId of [originalDirect.id,candidateDirect.id]) {
        expect(await wire({kind:'preview',setId:direct.data.setId,candidateId,shotId:first.id,
          auditLocation:{revision:directImpact.data.revision,timeMs:frame.timeMs,layerIds:[prop.id]}},true))
          .toMatchObject({ok:true,data:{status:'previewed'}});
        const sample=evaluateShotAtTime(preview!.shots[0]!,frame.timeMs,preview!).layers.find(row=>row.id===prop.id)!;
        const oldSample=evaluateShotAtTime(beforeRegistration.shots[0]!,frame.timeMs,beforeRegistration).layers.find(row=>row.id===prop.id)!;
        expect(evaluatedLayerWorldMatrix(sample)).toEqual(evaluatedLayerWorldMatrix(oldSample));
        expect(sample.effectiveDepth).toBe(oldSample.effectiveDepth);
        expect(sample.parentAttachmentFallback).toBeUndefined();
      }
    }
    expect(editor.getSnapshot()!.project).toBe(beforeRegistration);
    expect(await wire({kind:'confirm',setId:direct.data.setId,candidateId:candidateDirect.id},true))
      .toMatchObject({ok:true,data:{changed:true,directorReviewStatus:'recorded'}});
    const directlyAdopted=editor.getSnapshot()!.project;
    const oldDirectShot=beforeRegistration.shots[0]!;
    expect(directlyAdopted.shots[0]).toEqual({...oldDirectShot,layers:oldDirectShot.layers.map(layer=>
      layer.id===prop.id?{...layer,source:{kind:'asset',assetId:artA}}:layer)});
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(beforeRegistration);
    const calibratedInput: ShotArtworkReturnInput = { originalAssetId: propAssetId, replacementAssetId: padded,
      calibration: { original: [{ x: 0, y: 0 }, { x: propAsset.width, y: 0 }],
        replacement: [{ x: 2, y: 3 }, { x: propAsset.width + 2, y: 3 }] }, targets: [{ layerId: prop.id }] };
    const affected = await wire({ kind: 'artwork-return-impact', scopeShotIds: [first.id], input: calibratedInput });
    const affectedRow = affected.data.rows.find((row: { layerId: string }) => row.layerId === prop.id);
    expect(affectedRow).toMatchObject({ reviewFrames: expect.arrayContaining([
      expect.objectContaining({ timeMs: 0, label: expect.stringContaining('握点／前后遮挡') }),
    ]) });
    expect(affectedRow.blocked).toBeUndefined();
    const incompatible = { ...calibratedInput, calibration: {
      original: [{ x: 0, y: 0 }, { x: propAsset.width, y: 0 }],
      replacement: [{ x: propAsset.width + 6, y: propAsset.height + 8 }, { x: propAsset.width + 6, y: propAsset.height + 7 }],
    } };
    // Shift the image away from the authored grip using two valid pixels.
    const incompatibleImpact = await wire({ kind: 'artwork-return-impact', scopeShotIds: [first.id], input: incompatible });
    expect(incompatibleImpact.data.rows.find((row: { layerId: string }) => row.layerId === prop.id).blocked).toContain('原握点');
    expect(editor.getSnapshot()!.project).toBe(beforeRegistration);
    const lockedTarget = new LayerService().setLocked(beforeRegistration, first.id, prop.id, true);
    expect(planShotArtworkReturn(lockedTarget, calibratedInput).rows.find(row => row.layerId === prop.id)?.blocked).toContain('解锁');
    const calibrated = await wire({ kind: 'start', shotIds: [first.id], goal: '新画稿握点配准', variants: [{ label: '透明边距', operations: [
      { name: 'shot.artwork-return', shotId: first.id, input: calibratedInput },
    ] }] });
    const calibratedId = calibrated.data.candidates[1].id;
    expect(await wire({ kind: 'preview', setId: calibrated.data.setId, candidateId: calibratedId, shotId: first.id,
      auditLocation: { revision: affected.data.revision, timeMs: 0, layerIds: [prop.id] } })).toMatchObject({ ok: true });
    const previewProp = preview!.shots[0]!.layers.find(layer => layer.id === prop.id)!;
    expect(previewProp.source).toEqual({ kind: 'asset', assetId: padded, artworkRegistration: { scale: 1, rotationDeg: 0,
      x: -propAsset.width / 2 - 2, y: -propAsset.height / 2 - 3 } });
    expect(editor.getSnapshot()!.project).toBe(beforeRegistration);
    const originalSheet = beforeRegistration.shots[0]!;
    const previewSheet = preview!.shots[0]!;
    expect(previewSheet.layers.filter(layer => layer.id !== prop.id)).toEqual(originalSheet.layers.filter(layer => layer.id !== prop.id));
    expect(previewSheet.timelineEvents).toEqual(originalSheet.timelineEvents);
    expect(previewSheet.dialogues).toEqual(originalSheet.dialogues);
    expect(previewSheet.audioClips).toEqual(originalSheet.audioClips);
    expect(previewSheet.camera).toEqual(originalSheet.camera);
    expect(previewProp.parentKeys).toEqual(originalSheet.layers.find(layer => layer.id === prop.id)!.parentKeys);
    expect(previewProp.contactMarks).toEqual(originalSheet.layers.find(layer => layer.id === prop.id)!.contactMarks);
    for (const frame of affectedRow.reviewFrames as { timeMs: number }[]) {
      const oldPose = evaluateShotAtTime(originalSheet, frame.timeMs, beforeRegistration).layers.find(layer => layer.id === prop.id)!;
      const newPose = evaluateShotAtTime(previewSheet, frame.timeMs, preview!).layers.find(layer => layer.id === prop.id)!;
      expect(evaluatedLayerWorldMatrix(newPose)).toEqual(evaluatedLayerWorldMatrix(oldPose));
      expect(newPose.effectiveDepth).toBe(oldPose.effectiveDepth);
      expect(newPose.parentAttachmentFallback).toBeUndefined();
    }
    const calibratedReceipt = await wire({ kind: 'confirm', setId: calibrated.data.setId, candidateId: calibratedId });
    expect(calibratedReceipt).toMatchObject({ ok: true, data: { changed: true, directorReviewStatus: 'recorded' } });
    await projects.save(root, editor.getSnapshot()!.project);
    editor.open(root, (await projects.openReadOnly(root)).project);
    expect(editor.getSnapshot()!.project.shots[0]!.layers.find(layer => layer.id === prop.id)!.source).toEqual(previewProp.source);
    expect(await wire({ kind: 'reverse', reviewId: calibratedReceipt.data.directorReviewId, operationId: randomUUID(),
      groups: [{ shotId: first.id, kind: 'content' }] }, false, 'director.review')).toMatchObject({ ok: true, data: { status: 'reversed', changed: true } });
    expect(editor.getSnapshot()!.project.shots).toEqual(beforeRegistration.shots);
    editor.updateProject(lockedStage.reduce((current, layer) =>
      new LayerService().setLocked(current, first.id, layer.id, layer.locked), editor.getSnapshot()!.project), '恢复独立测试的锁定选择');
    // Repeated editorial use: explicitly separate only the second occurrence,
    // then use the same Main-backed artwork custody, preview and adoption.
    const sequenceId = randomUUID(), firstOccurrence = randomUUID(), secondOccurrence = randomUUID();
    const originalProject = editor.getSnapshot()!.project;
    expect(await wire({ kind: 'save', sequence: { id: sequenceId, name: '重复画稿', occurrences: [
      { id: firstOccurrence, shotId: first.id, sourceInMs: 0, sourceOutMs: first.durationMs },
      { id: secondOccurrence, shotId: first.id, sourceInMs: 0, sourceOutMs: first.durationMs },
    ] } }, false, 'editorial.sequence')).toMatchObject({ ok: true });
    const repeated = editor.getSnapshot()!.project;
    const blockedRepeated = await wire({ kind: 'artwork-return-impact', input: { originalAssetId: propAssetId, replacementAssetId: padded, calibration: calibratedInput.calibration } });
    expect(blockedRepeated.data.rows.find((row: { layerId: string }) => row.layerId === prop.id).blocked).toContain('独立复制');
    const isolation = await wire({ kind: 'separate-artwork-occurrence', sequenceId, occurrenceId: secondOccurrence }, false, 'editorial.sequence');
    expect(isolation).toMatchObject({ ok: true, data: { shotId: expect.any(String) } });
    const copyId = isolation.data.shotId;
    const isolated = editor.getSnapshot()!.project;
    const copy = isolated.shots.find(shot => shot.id === copyId)!;
    const copyProp = copy.layers.find(layer => layer.name === prop.name)!;
    const rehearsal = await wire({ kind: 'start', shotIds: [copyId], goal: '仅第二次出场校准', variants: [{ label: '新稿', operations: [
      { name: 'shot.artwork-return', shotId: copyId, input: { ...calibratedInput, targets: [{ layerId: copyProp.id }] } },
    ] }] });
    const candidateId = rehearsal.data.candidates[1].id;
    expect(await wire({ kind: 'confirm', setId: rehearsal.data.setId, candidateId })).toMatchObject({ ok: true, data: { changed: true } });
    const adoptedOccurrence = editor.getSnapshot()!.project;
    const checkOccurrences = (project: typeof adoptedOccurrence) => {
      const { spans } = editorialClock(editorialView(project, sequenceId));
      expect(spans[0]!.shot).toEqual(repeated.shots[0]);
      expect(spans[1]!.shot.layers.find(row => row.id === copyProp.id)?.source).toEqual(previewProp.source);
      expect(spans.map(span => span.occurrence?.id)).toEqual([firstOccurrence, secondOccurrence]);
    };
    checkOccurrences(adoptedOccurrence);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(isolated);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(repeated);
    await projects.save(root, adoptedOccurrence);
    editor.open(root, (await projects.openReadOnly(root)).project);
    checkOccurrences(editor.getSnapshot()!.project);
    // Continue the pre-existing independent media-retention test from its original state.
    await projects.save(root, originalProject);
    editor.open(root, (await projects.openReadOnly(root)).project);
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
    // Vitest can move to the next test before a timed-out promise unwinds.
    // Only clear this fixture's editor, never a subsequently opened Project.
    if (editor.getSnapshot()?.projectRoot === root) editor.clear();
    stop();
    await rm(directory, { recursive: true, force: true });
  }
});

it('fits a sleeve and three named hand variants on one existing rig and reverses the chosen fit after reopening', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-try-fit-'));
  const root = path.join(directory, 'trial.pandastage');
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const senderFrame = { routingId: 2 };
  let preview: Project | undefined;
  const sender = { id: 24, mainFrame: senderFrame, isLoadingMainFrame: () => false,
    send: (_channel: string, raw: unknown) => {
      const request = DesktopAutomationRendererRequestSchema.parse(raw);
      const result = executeDesktopAutomation(request, (project, _shotId, range) => {
        if (range !== 'shot') return false;
        preview = project;
        return true;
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
    const native = await projects.create(root, { name: '补件试装夹具' });
    const { project, shotId, input } = appearanceTurnFixture();
    const layerId = input.layerId, propId = input.grip.propLayerId, handBoneId = input.grip.handBoneId;
    const layer = project.shots[0]!.layers.find(row => row.id === layerId)!;
    if (layer.source.kind !== 'character') throw new Error('Expected a character instance.');
    const { characterId } = layer.source;
    const rig = project.characters.find(row => row.id === characterId);
    if (rig?.mode !== 'adaptive-parts') throw new Error('Expected an adaptive rig.');
    const hand = rig.bones!.find(row => row.id === handBoneId)!;
    const sleeveId = rig.parts[1]!.partId, wristPartId = hand.partId!, shoulderId = hand.parentBoneId!;
    // The test starts with an existing sleeve slot on the original shoulder.
    // It does not manufacture a replacement rig or add missing topology.
    const rigged = withBones({ ...project, id: native.project.id }, characterId,
      rig.bones!.map(bone => bone.id === shoulderId ? { ...bone, partId: sleeveId } : bone));
    const sibling = new LayerService().createFromAdaptiveCharacter(rigged, shotId, characterId, { x: 360, y: 450 });
    const siblingId = sibling.layer.id;
    const source = sibling.project.assets.find(asset => asset.id === IDS.assetChar)!;
    const variants = ['握持', '摊手', '指人'].map(label => ({ label, id: randomUUID() }));
    const sleeve = { id: randomUUID() };
    const partsArt = [...variants, sleeve].map(item => ({ ...source, id: item.id, relativePath: 'assets/' + item.id + '.png' }));
    const assets = await Promise.all([...sibling.project.assets, ...partsArt].map(async (asset, index) => {
      if (asset.kind !== 'image') return asset;
      const bytes = encodeRgbaPng({ width: asset.width, height: asset.height,
        data: fixturePixels(asset.width, asset.height, (index * 25 + 40) % 255) });
      const relativePath = 'assets/' + path.basename(asset.relativePath);
      const target = path.join(root, relativePath);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, bytes);
      return { ...asset, relativePath, sha256: createHash('sha256').update(bytes).digest('hex') };
    }));
    const authored = ProjectSchema.parse({ ...sibling.project, name: '补件试装夹具', assets });
    await projects.save(root, authored);
    editor.open(root, (await projects.openReadOnly(root)).project);
    const before = editor.getSnapshot()!;
    const getShot = (current: Project) => current.shots.find(row => row.id === shotId)!;
    const getLayer = (current: Project, id: string) => getShot(current).layers.find(row => row.id === id)!;
    const evaluate = (current: Project, id: string, timeMs: number) =>
      evaluateShotAtTime(getShot(current), timeMs, current).layers.find(row => row.id === id)!;
    const part = (current: Project, id: string, partId: string, timeMs: number) =>
      resolveLayerVisualParts(current, getShot(current), evaluate(current, id, timeMs)).parts.find(row =>
        row.source?.kind === 'adaptive-part' &&
        row.source.characterPartId === partId);
    const connection = path.join(directory, (await readdir(directory)).find(file => file.startsWith('desktop-automation-'))!);
    const run = await desktopAutomationSocket(connection);
    const send = async (name: string, payload: object) => {
      const { session, revision: expectedRevision } = (await run('query', { target: { kind: 'project' } })).data;
      return run(name, { session, expectedRevision, ...payload });
    };
    const rehearsal = async (action: { kind: string; [key: string]: unknown }, inWorkbench = false) => {
      const { session, revision: expectedRevision } = (await run('query', { target: { kind: 'project' } })).data;
      const body = { session, action: { ...action, ...(action.kind === 'preview' ? {} : { expectedRevision }) } };
      return inWorkbench
        ? ipc.handle.mock.calls.find(([channel]) => channel === IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL)![1]({ sender, senderFrame },
          { name: 'rehearsal', ...body })
        : run('rehearsal', body);
    };
    const replace = (partId: string, replacementAssetId: string) => ({ name: 'shot.artwork-return', shotId,
      input: { originalAssetId: IDS.assetChar, replacementAssetId, targets: [{ layerId, partId }] } });
    const moveShoulder = { name: 'character.bone.keyframe', shotId, layerId, boneId: shoulderId,
      edit: { kind: 'upsert', timeMs: 500, values: { 'transform.rotationDeg': 18 } } };
    await expect(rehearsal({ kind: 'start', shotIds: [shotId], goal: '校验失效的部件映射',
      variants: [{ label: '错误映射', operations: [replace(randomUUID(), sleeve.id)] }] })).rejects.toThrow();
    expect(editor.getSnapshot()).toBe(before);
    const trial = await rehearsal({ kind: 'start', shotIds: [shotId], goal: '同一个实例试装袖口和三种手势',
      variants: variants.map(({ label, id }) => ({ label, operations: [replace(sleeveId, sleeve.id), replace(wristPartId, id), moveShoulder] })),
    }, true);
    expect(trial).toMatchObject({ ok: true, data: { candidates: [{ changed: 0 }, ...variants.map(({ label }) =>
      ({ label, changed: expect.any(Number) }))] } });
    const { setId, candidates } = trial.data;
    for (const [index, item] of variants.entries()) {
      expect(await rehearsal({ kind: 'preview', setId, candidateId: candidates[index + 1].id, shotId }))
        .toMatchObject({ ok: true, data: { status: 'previewed' } });
      if (!preview) throw new Error('Expected a native variant projection.');
      expect(part(preview, layerId, wristPartId, 0)?.assetId).toBe(item.id);
      expect(part(preview, layerId, wristPartId, 500)?.assetId).toBe(item.id);
      expect(part(preview, layerId, sleeveId, 500)?.assetId).toBe(sleeve.id);
      expect(part(preview, siblingId, wristPartId, 500)).toEqual(part(before.project, siblingId, wristPartId, 500));
      expect(part(preview, layerId, wristPartId, 500)?.imageTransform).not.toEqual(part(preview, layerId, wristPartId, 0)?.imageTransform);
      const propBefore = evaluate(preview, propId, 0), propAfter = evaluate(preview, propId, 500);
      expect(propBefore.parentSpace).toBeDefined();
      expect(propAfter.parentSpace).toBeDefined();
      // The attachment moves inherited stage space, not the prop's local x/y.
      expect(propAfter.parentSpace).not.toEqual(propBefore.parentSpace);
      expect(preview.characters).toEqual(before.project.characters);
      expect(editor.getSnapshot()).toBe(before);
    }

    const selected = assets.find(asset => asset.id === variants[0]!.id)!;
    const selectedPath = path.join(root, selected.relativePath);
    const originalBytes = await readFile(selectedPath);
    const confirm = { kind: 'confirm', setId, candidateId: candidates[1].id };
    await writeFile(selectedPath, 'stale hand bytes');
    await expect(rehearsal(confirm)).rejects.toThrow('新画稿缺失');
    expect(editor.getSnapshot()).toBe(before);
    await writeFile(selectedPath, originalBytes);
    const adopted = await rehearsal(confirm);
    expect(adopted).toMatchObject({ ok: true, data: { changed: true, directorReviewStatus: 'recorded' } });
    const after = editor.getSnapshot()!.project;
    expect(getLayer(after, layerId).characterAppearance?.partImages).toMatchObject({
      [wristPartId]: { assetId: variants[0]!.id }, [sleeveId]: { assetId: sleeve.id },
    });
    expect(getLayer(after, siblingId)).toEqual(getLayer(before.project, siblingId));
    expect(after.characters).toEqual(before.project.characters);
    const facePartId = rig.parts[0]!.partId;
    const manualArt = (base: Project, partId: string, assetId: string) => planCharacterAppearance(base, {
      characterId, scope: { kind: 'instance', shotId, layerId }, choices: [{ slot: { kind: 'part', partId }, assetId }],
    }).project;
    // A manual correction of the very same Part is a conflict and must
    // not restore the appearance or its frozen reference on its own.
    const samePartRevised = manualArt(after, wristPartId, variants[1]!.id);
    await projects.save(root, samePartRevised);
    editor.open(root, (await projects.openReadOnly(root)).project);
    const conflictSnapshot = editor.getSnapshot()!;
    expect(await send('director.review', { action: { kind: 'reverse', reviewId: adopted.data.directorReviewId,
      groups: [{ shotId, kind: 'content' }], operationId: randomUUID() } }))
      .toMatchObject({ ok: true, data: { status: 'conflict' } });
    expect(editor.getSnapshot()).toBe(conflictSnapshot);
    const faceEdited = manualArt(after, facePartId, IDS.assetChar2);
    await projects.save(root, faceEdited);
    editor.open(root, (await projects.openReadOnly(root)).project);
    expect(await send('layer.edit', { shotId, layerId: siblingId, edit: { kind: 'transform', scope: 'base', mode: 'absolute',
      transform: { x: 710 } } })).toMatchObject({ ok: true, data: { changed: true } });
    const undoFit = { kind: 'reverse', reviewId: adopted.data.directorReviewId,
      groups: [{ shotId, kind: 'content' }], operationId: randomUUID() };
    expect(await send('director.review', { action: undoFit })).toMatchObject({ ok: true, data: { status: 'reversed', changed: true } });
    const restored = editor.getSnapshot()!.project;
    expect(getLayer(restored, siblingId).x).toBe(710);
    expect(getLayer(restored, layerId)).toEqual(getLayer(manualArt(before.project, facePartId, IDS.assetChar2), layerId));
    expect(part(restored, layerId, facePartId, 500)?.assetId).toBe(IDS.assetChar2);
    expect(part(restored, layerId, wristPartId, 500)?.assetId).toBe(IDS.assetChar);
    const historyAfter = editor.history.getSnapshot().undoCount;
    expect(await send('director.review', { action: undoFit })).toMatchObject({ ok: true, data: { status: 'reversed' } });
    expect(editor.history.getSnapshot().undoCount).toBe(historyAfter);
    expect(getLayer(restored, propId)).toEqual(getLayer(before.project, propId));
    expect(restored.characters).toEqual(before.project.characters);
  } finally {
    // Vitest can move to the next test before a timed-out promise unwinds.
    // Only clear this fixture's editor, never a subsequently opened Project.
    if (editor.getSnapshot()?.projectRoot === root) editor.clear();
    stop();
    await rm(directory, { recursive: true, force: true });
  }
}, 45_000);

it.each([false, true])('reverses the first fitted shoulder key and hand artwork after reopening with later head edits (prior layer motion: %s)', async walk => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-first-fit-inverse-'));
  try {
    const projects = new ProjectService();
    const native = await projects.createAt(directory, '首个动作', { name: '首个动作' });
    const { project, shotId, input } = appearanceTurnFixture();
    const layerId = input.layerId;
    const readLayer = (value: Project) => value.shots.find(row => row.id === shotId)!.layers.find(row => row.id === layerId)!;
    const owner = readLayer(project).source;
    const actor = owner.kind === 'character' && project.characters.find(row => row.id === owner.characterId);
    if (!actor || actor.mode !== 'adaptive-parts') throw new Error('Expected a native adaptive rig.');
    const hand = actor.bones!.find(bone => bone.id === input.grip.handBoneId)!;
    const shoulderId = hand.parentBoneId!, headId = input.look.headBoneId;
    const sleevePart = actor.parts[1]!.partId, handPart = hand.partId!, facePart = actor.parts[0]!.partId;
    const prior = project.assets.find(asset => asset.id === IDS.assetChar);
    if (prior?.kind !== 'image') throw new Error('Expected native original artwork.');
    const versions = await Promise.all(['旧画稿', '新袖口', '新手势', '后来修脸'].map(async (name, index) => {
      const id = index ? randomUUID() : prior.id, relativePath = 'assets/' + id + '.png';
      const bytes = encodeRgbaPng({ width: prior.width, height: prior.height,
        data: fixturePixels(prior.width, prior.height, index * 37 + 43) });
      await writeFile(path.join(native.projectRoot, relativePath), bytes);
      return { ...prior, name, id, relativePath, sha256: createHash('sha256').update(bytes).digest('hex') };
    }));
    const [original, sleeve, replacement, face] = versions;
    const unanimated = ProjectSchema.parse({ ...project, id: native.project.id,
      assets: [...project.assets.filter(asset => asset.id !== prior.id), ...versions],
      shots: project.shots.map(shot => ({ ...shot, layers: shot.layers.map(layer => layer.id === layerId ? {
        ...layer, shotMotion: undefined,
      } : layer) })),
    });
    const world = (value: Project, timeMs: number) => evaluatedLayerWorldMatrix(
      evaluateShotAtTime(value.shots.find(row => row.id === shotId)!, timeMs, value).layers.find(row => row.id === layerId)!);
    const { tx: x, ty: y } = world(unanimated, 0);
    const before = walk ? new LayerMotionService().applyStagedPositionSamples(unanimated, { shotId, layerId }, [
      { timeMs: 0, point: { x, y } }, { timeMs: 750, point: { x: x + 15, y } },
    ], false) : unanimated;
    if (walk) {
      expect(readLayer(before).shotMotion?.tracks).toContainEqual(expect.objectContaining({
        target: { kind: 'layer', layerId }, property: 'transform.offsetX',
      }));
      expect(readLayer(before).shotMotion?.adaptiveBasis).toBeUndefined();
      expect(world(before, 750).tx - world(unanimated, 750).tx).toBeCloseTo(15);
    }
    const sessionId = randomUUID();
    const key = (base: Project, boneId: string, timeMs: number, angle: number) => applyDesktopBoneKey(base, {
      name: 'character.bone.keyframe', shotId, layerId, boneId, expectedRevision: 0,
      session: { sessionId, projectId: base.id, instanceId: 1 },
      edit: { kind: 'upsert', timeMs, values: { 'transform.rotationDeg': angle } },
    }).project;
    const art = (base: Project, partId: string, replacementAssetId: string) => planShotArtworkReturn(base, {
      originalAssetId: original!.id, replacementAssetId, targets: [{ layerId, partId }],
    }, shotId).project;
    const fitted = key(art(art(before, sleevePart, sleeve!.id), handPart, replacement!.id), shoulderId, 500, 18);
    const receipt = DirectorReceiptSchema.parse(JSON.parse(JSON.stringify({
      ...prepareDirectorReview(before, fitted, [shotId], '首个肩键与手部试装'),
      artworkVersions: [sleeve!, replacement!].map(asset => ({ shotId,
        before: { id: original!.id, sha256: original!.sha256 }, after: { id: asset.id, sha256: asset.sha256 },
      })),
    })));
    expect(receipt.changes).toContainEqual(expect.objectContaining({ path: [
      { field: 'shots' }, { id: shotId }, { field: 'layers' }, { id: layerId }, { field: 'shotMotion' },
      ...(walk ? [{ field: 'adaptiveBasis' }] : []),
    ] }));
    const retouchFace = (value: Project) => planCharacterAppearance(value, { characterId: actor.id,
      scope: { kind: 'instance', shotId, layerId }, choices: [{ slot: { kind: 'part', partId: facePart }, assetId: face!.id }],
    }).project;
    const groups = [{ shotId, kind: 'content' as const }];
    for (const withHeadTrack of [false, true]) {
      const edited = retouchFace(fitted);
      const manual = withHeadTrack ? key(edited, headId, 750, 9) : edited;
      await projects.save(native.projectRoot, manual);
      const reopened = (await projects.openReadOnly(native.projectRoot)).project;
      const inverse = reverseDirectorReview(reopened, receipt, groups);
      expect(inverse.conflicts).toEqual([]);
      const expected = withHeadTrack ? retouchFace(key(before, headId, 750, 9)) : retouchFace(before);
      expect(readLayer(inverse.project)).toEqual(readLayer(expected));
      await projects.save(native.projectRoot, inverse.project);
      const restored = (await projects.openReadOnly(native.projectRoot)).project;
      expect(readLayer(restored)).toEqual(readLayer(expected));
      if (walk) expect(world(restored, 750).tx - world(unanimated, 750).tx).toBeCloseTo(15);
    }
    const conflicting = retouchFace(key(fitted, shoulderId, 500, 27));
    const denied = reverseDirectorReview(conflicting, receipt, groups);
    expect(denied.conflicts).not.toHaveLength(0);
    expect(denied.project).toBe(conflicting);
    const partial = reverseDirectorReview(conflicting, receipt, groups, undefined, true);
    expect(partial.keptConflicts).not.toHaveLength(0);
    expect(readLayer(partial.project)).toEqual(readLayer(conflicting));
  } finally { await rm(directory, { recursive: true, force: true }); }
});


it('calibrates only the bowl without treating its thigh support as a missing palm or changing either locked actor', () => {
  const { project, shotId, input, supportBone } = handoffFixture({ withSupportPart: true });
  const rig = project.characters.find(row => row.mode === 'adaptive-parts')!;
  if (rig.mode !== 'adaptive-parts') throw Error('missing rig');
  const supportPartId = rig.bones!.find(row => row.id === supportBone)!.partId!;
  const held = planPropHandoff(project, shotId, { ...input, releaseMode: 'place', releasePush: undefined, supportPartId }).project;
  const shot = held.shots.find(row => row.id === shotId)!;
  const bowl = shot.layers.find(row => row.id === input.propId)!;
  for (const { actorId } of [input.first, input.second]) shot.layers.find(row => row.id === actorId)!.locked = true;
  const old = held.assets.find(a => bowl.source.kind === 'asset' && a.id === bowl.source.assetId)!;
  if (old.kind !== 'image') throw Error('missing prop');
  const replacementAssetId = randomUUID();
  const base = ProjectSchema.parse({ ...held, assets: [
    ...held.assets.map(a => a.id === old.id ? { ...a, sha256: 'a'.repeat(64) } : a),
    { ...old, id: replacementAssetId, relativePath: 'assets/bowl.png', width: old.width + 100, sha256: 'b'.repeat(64) },
  ] });
  const result = planShotArtworkReturn(base, { originalAssetId: old.id, replacementAssetId,
    targets: [{ layerId: bowl.id }], calibration: { original: [{ x: 0, y: 0 }, { x: 1, y: 0 }],
      replacement: [{ x: 50, y: 0 }, { x: 51, y: 0 }] } }, shotId);
  expect(result.rows[0]?.reviewFrames?.map(row => row.label)).toEqual([
    '起手握住', '接手握住', '换到接手主控', '起手松开', '接手松开 · 转到支撑', '放稳',
  ]);
  const changed = result.project.shots.find(row => row.id === shotId)!;
  expect(changed.layers.find(row => row.id === bowl.id)?.source).toMatchObject({ assetId: replacementAssetId, artworkRegistration: { scale: 1 } });
  expect(changed.layers.map(row => row.id === bowl.id ? { ...row, source: bowl.source } : row)).toEqual(shot.layers);
});

it('preserves the already supported direct same-size source replacement on a native linked handoff', () => {
  const { project, shotId, input } = handoffFixture();
  const sequenceId = randomUUID(), occurrenceId = randomUUID();
  const durationMs = project.shots.find(shot => shot.id === shotId)!.durationMs;
  const staged = ProjectSchema.parse({ ...project, activeEditorialSequenceId: sequenceId,
    editorialSequences: [{ id: sequenceId, name: '真实交接', occurrences: [
      { id: occurrenceId, shotId, sourceInMs: 0, sourceOutMs: durationMs },
    ] }] });
  const handoff = planPropHandoff(staged, shotId, { ...input, editorialCut: { sequenceId, occurrenceId, frame: 8 } }).project;
  const shot = handoff.shots.find(row => row.id === shotId)!;
  const prop = shot.layers.find(row => row.id === input.propId)!;
  expect(prop.contactPasses?.some(pass => pass.handoffLink?.kind === 'editorial')).toBe(true);
  if (prop.source.kind !== 'asset') throw Error('missing linked prop');
  const art = handoff.assets.find(row => prop.source.kind === 'asset' && row.id === prop.source.assetId)!;
  if (art.kind !== 'image') throw Error('missing prop artwork');
  const replacementAssetId = randomUUID();
  const base = ProjectSchema.parse({ ...handoff, assets: [
    ...handoff.assets.map(row => row.id === art.id ? { ...row, sha256: 'a'.repeat(64) } : row),
    { ...art, id: replacementAssetId, relativePath: 'assets/linked-replacement.png', sha256: 'b'.repeat(64) },
  ] });
  const result = planShotArtworkReturn(base, { originalAssetId: art.id, replacementAssetId, targets: [{ layerId: prop.id }] }, shotId);
  expect(result.rows.find(row => row.layerId === prop.id)?.blocked).toBeUndefined();
  const changed = result.project.shots.find(row => row.id === shotId)!;
  expect(changed.layers.find(row => row.id === prop.id)).toEqual({ ...prop, source: { kind: 'asset', assetId: replacementAssetId } });
  expect(changed.layers.filter(row => row.id !== prop.id)).toEqual(shot.layers.filter(row => row.id !== prop.id));
  expect(result.project.shots.filter(row => row.id !== shotId)).toEqual(base.shots.filter(row => row.id !== shotId));
});


it.each(['regular','depth','grip','visibility','opacity','hidden','offscreen','registered-offscreen','registered-offset-outside','owner-transparent'] as const)('keeps the attached actor action intersection and direct swap with %s evidence', condition => {
  const fixture = appearanceTurnFixture();
  const base = fixture.project;
  const shot = base.shots[0]!;
  const actor = shot.layers.find(row => row.id === fixture.input.layerId)!;
  if (actor.source.kind !== 'character') throw Error('expected actor');
  const character = base.characters.find(row => row.id === (actor.source.kind === 'character' && actor.source.characterId))!;
  if (character.mode !== 'adaptive-parts') throw Error('expected rig');
  const actionId = randomUUID(), replacementId = randomUUID();
  const held = shot.layers.find(row => row.id === fixture.input.grip.propLayerId)!;
  if (held.source.kind !== 'asset') throw Error('expected prop');
  const original = base.assets.find(row => row.id === (held.source.kind === 'asset' && held.source.assetId))!;
  if (original.kind !== 'image') throw Error('expected original image');
  const staged = ProjectSchema.parse({...base,
    assets:[...base.assets.map(row=>row.id===original.id?{...row,sha256:'a'.repeat(64)}:row),
      {...original,id:replacementId,relativePath:'assets/new-bowl.png',sha256:'b'.repeat(64)}],
    characters:base.characters.map(row=>row.id===character.id?{...character,actions:[{
      id:actionId,name:'持碗',kind:'layered',tracks:[{partId:character.parts[2]!.partId,
        property:'transform.rotationDeg',keys:[{timeMs:0,value:0,interpolationToNext:'linear'},
          {timeMs:250,value:1,interpolationToNext:'linear'}]}],
    }]}:row),
    shots:base.shots.map(row=>row.id===shot.id?{...row,layers:row.layers.map(layer=>layer.id===actor.id&&(condition==='offscreen'||condition==='registered-offscreen')
      ? {...layer,x:20000} : layer.id===actor.id&&condition==='owner-transparent'
      ? {...layer,opacity:0} : layer.id!==held.id?layer:
        condition==='registered-offscreen'||condition==='registered-offset-outside'?{...layer,source:{...layer.source,artworkRegistration:condition==='registered-offscreen'
          ? {x:-original.width/2,y:-original.height/2,scale:1,rotationDeg:0}
          : {x:20000,y:0,scale:1.5,rotationDeg:45}}}:condition==='depth'?{...layer,depthKeys:[{timeMs:0,value:50,interpolationToNext:'linear'},{timeMs:500,value:75,interpolationToNext:'linear'}]}:
          condition==='grip'?{...layer,contactMarks:layer.contactMarks!.map(mark=>({...mark,start:{x:original.width+100,y:0}}))}:layer),
      timelineEvents:[...row.timelineEvents,
        ...(condition==='visibility'||condition==='hidden'?[[0,false],[292,condition==='visibility'],[417,false]].map(([ms,value])=>({
          type:'visibility',id:randomUUID(),layerId:held.id,startMs:ms,endMs:ms,visible:value,switchClock:'frame',
        })):condition==='opacity'?[{type:'opacity',id:randomUUID(),layerId:held.id,startMs:0,endMs:0,from:0,to:0},
          {type:'opacity',id:randomUUID(),layerId:held.id,startMs:292,endMs:333,from:0,to:1},
          {type:'opacity',id:randomUUID(),layerId:held.id,startMs:375,endMs:417,from:1,to:0}]:[]),
        {
      type:'character-action',id:randomUUID(),layerId:actor.id,actionId,startMs:250,endMs:500,
    }]}:row),
  });
  const input = {originalAssetId:original.id,replacementAssetId:replacementId,targets:[{layerId:held.id}]};
  const plan = planShotArtworkReturn(staged,input,shot.id);
  expect(plan.rows.find(row=>row.layerId===held.id)).toMatchObject({reviewFrames:expect.arrayContaining([
    expect.objectContaining({label:expect.stringContaining('动作起'),timeMs:250}),
    expect.objectContaining({label:expect.stringContaining('动作尾'),timeMs:458}),
  ])});
  expect(plan.rows.find(row=>row.layerId===held.id)?.blocked).toBeUndefined();
  const row = plan.rows.find(row=>row.layerId===held.id)!;
  const visibleAt = (time: number) => evaluateShotAtTime(staged.shots[0]!,time,staged).layers.some(
    layer=>layer.id===held.id && layer.visible && layer.opacity>0);
  if (condition==='visibility'||condition==='opacity') {
    expect(visibleAt(333)).toBe(true);
    expect([0,250,458,2958].some(visibleAt)).toBe(false);
    expect(row.reviewFrames?.some(frame=>frame.timeMs>=250&&frame.timeMs<500&&visibleAt(frame.timeMs))).toBe(true);
  }
  if(condition==='hidden'||condition==='offscreen'||condition==='registered-offscreen'||condition==='registered-offset-outside'||condition==='owner-transparent') {
    if(condition==='hidden') expect(row.reviewFrames?.some(frame=>visibleAt(frame.timeMs))).toBe(false);
    if(condition==='offscreen'||condition==='registered-offscreen'||condition==='registered-offset-outside') {
      const evaluated = evaluateShotAtTime(staged.shots[0]!,333,staged).layers.find(layer=>layer.id===held.id)!;
      expect(evaluated.visible).toBe(true);
      expect(propCopyOutsideFrame(staged,staged.shots[0]!,333,evaluated)).toBe(true);
    }
    if(condition==='owner-transparent') {
      const evaluated = evaluateShotAtTime(staged.shots[0]!,333,staged).layers.find(layer=>layer.id===actor.id)!;
      expect(evaluated.opacity).toBe(0);
    }
    expect(row.reviewNotice).toContain('未找到可核对的道具可见画格');
  }
  expect(row.reviewNotice).toEqual(condition==='regular'||condition==='visibility'||condition==='opacity'?undefined:expect.stringContaining('需人工核对'));
  if(condition === 'depth'||condition==='grip') {
    const calibrated = planShotArtworkReturn(staged,{...input,calibration:{original:[{x:0,y:0},{x:1,y:0}],replacement:[{x:0,y:0},{x:1,y:0}]}});
    expect(calibrated.rows.find(row=>row.layerId===held.id)?.blocked).toBeTruthy();
  }
  const oldProp = staged.shots[0]!.layers.find(row=>row.id===held.id)!;
  expect(plan.project.shots[0]!.layers.find(row=>row.id===held.id)).toEqual({...oldProp,source:{...oldProp.source,assetId:replacementId}});
  for(const time of [0,250,458]) {
    const before=evaluateShotAtTime(staged.shots[0]!,time,staged).layers;
    const after=evaluateShotAtTime(plan.project.shots[0]!,time,plan.project).layers;
    if(condition==='depth')expect(before.find(row=>row.id===held.id)?.effectiveDepth).not.toBe(before.find(row=>row.id===actor.id)?.effectiveDepth);
    expect(after.find(row=>row.id===held.id)?.effectiveDepth).toBe(before.find(row=>row.id===held.id)?.effectiveDepth);
  }
  expect(plan.project.shots[0]!.timelineEvents).toEqual(staged.shots[0]!.timelineEvents);
  expect(plan.project.shots[0]!.layers.filter(row=>row.id!==held.id)).toEqual(staged.shots[0]!.layers.filter(row=>row.id!==held.id));
});
