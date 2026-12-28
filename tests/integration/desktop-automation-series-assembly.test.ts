import { assemblyHandRepairFixture } from '../helpers/assemblyHandRepairFixture';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { DesktopAutomationRendererRequestSchema, DesktopRehearsalOperationSchema } from '../../src/shared/desktop-automation-api';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { recordPartSourceEvidence } from '../../src/domain/services/PartSourceEvidenceService';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { compareAssembly, inspectSavedAssembly } from '../../src/main/ipc/desktop-automation-series-assembly';
import { createDesktopAutomationSeries } from '../../src/main/ipc/desktop-automation-series';
import { ProjectService } from '../../src/main/services/ProjectService';
import { DesktopAutomationSocketCommandSchema } from '../../src/shared/desktop-automation-api';
import { DesktopSeriesCommandSchema, WorkbenchPerformanceRequestSchema } from '../../src/shared/desktop-automation-series-api';
import { adaptiveCharacterOf, buildBoneFixture } from '../helpers/boneTreeFixtures';
import { createArsenalStorage } from '../../src/main/services/arsenal-storage';
import { LocalResourceLibraryService } from '../../src/main/services/LocalResourceLibraryService';
import * as windowsVolume from '../../src/main/services/windows-volume';

it('reopens real native office/restaurant assemblies, scopes retries, retains history on withdrawal, and never updates either work', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-muse-assembly-'));
  try {
    const userData = path.join(directory, 'profile');
    await mkdir(userData);
    const service = new ProjectService();
    const officeRoot = path.join(directory, 'office.pandastage');
    const restaurantRoot = path.join(directory, 'restaurant.pandastage');
    const office = await service.create(officeRoot, { name: '办公室' });
    const restaurant = await service.create(restaurantRoot, { name: '餐厅' });
    const fixture = buildBoneFixture();
    const { project, shotId, layerId } = fixture;
    const actor = adaptiveCharacterOf(project, fixture.characterId);
    const prop = project.shots[0]!.layers.find(row => row.source.kind === 'asset' && row.id !== project.shots[0]!.backgroundLayerId)!;
    const [actionId, eventId, dialogueId, clipId, audioId] = Array.from({ length: 5 }, () => randomUUID()) as [string, string, string, string, string];
    const selection = { shotId, actorLayerId: layerId, propLayerId: prop.id, eventId, dialogueId,
      startMs: 0, contactMs: frameTimeMs(4), endMs: frameTimeMs(12) };
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aGapAAAAASUVORK5CYII=', 'base64');
    const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
    const recording = Buffer.alloc(44 + 8000);
    recording.write('RIFF'); recording.writeUInt32LE(recording.length - 8, 4); recording.write('WAVEfmt ', 8);
    recording.writeUInt32LE(16, 16); recording.writeUInt16LE(1, 20); recording.writeUInt16LE(1, 22);
    recording.writeUInt32LE(8000, 24); recording.writeUInt32LE(16000, 28); recording.writeUInt16LE(2, 32);
    recording.writeUInt16LE(16, 34); recording.write('data', 36); recording.writeUInt32LE(8000, 40); recording.writeInt16LE(123, 44);
    const altShotId = randomUUID(), sequenceId = randomUUID(), firstOccurrence = randomUUID();
    const repeatOccurrence = randomUUID(), alternativeOccurrence = randomUUID();
    async function setup(root: string, id: string, restaurantScene: boolean) {
      const assets = project.assets.map(asset => ({ ...asset, relativePath: `assets/${asset.id}.png`, sha256: hash(png),
        ...(restaurantScene ? { importedImageOrigin: { projectId: office.project.id, assetId: asset.id, version: hash(png) } } : {}) }));
      for (const asset of assets) await writeFile(path.join(root, asset.relativePath), png);
      await writeFile(path.join(root, 'assets/voice.wav'), recording);
      const take = { ...project.shots[0]!, name: restaurantScene ? '餐厅桌椅' : '办公室桌椅',
        layers: project.shots[0]!.layers.map(row => row.id === prop.id ? { ...row, y: row.y + (restaurantScene ? 48 : 0) } : row),
        timelineEvents: [{ id: eventId, type: 'character-action', actionId, layerId, startMs: 0, endMs: frameTimeMs(12) }],
        dialogues: [{ id: dialogueId, speakerLayerId: layerId, characterId: actor.id, voiceProfileId: actor.defaultVoiceProfileId,
          text: '怎么了？', subtitleStyleId: project.subtitleStyles[0]!.id, startMs: 0, endMs: 500, audioClipId: clipId }],
        audioClips: [{ id: clipId, name: '原声', role: 'dialogue', assetId: audioId, offsetMs: 0, startMs: 0, endMs: 500, volume: 1 }],
      };
      let stored = ProjectSchema.parse({ ...project, id,
        assets: [...assets, { id: audioId, name: '原声', kind: 'audio', relativePath: 'assets/voice.wav',
          mimeType: 'audio/wav', durationMs: 500, sha256: hash(recording) }],
        characters: project.characters.map(row => row.id === actor.id ? { ...actor,
          ...(restaurantScene ? { importProvenance: { sourceProjectId: office.project.id, sourceDefinitionId: actor.id } } : {}),
          actions: [{ id: actionId, name: '拍桌', kind: 'layered', tracks: [{
            partId: fixture.partIds[0], property: 'transform.offsetX', keys: [{ timeMs: 0, value: 1, interpolationToNext: 'linear' },
              { timeMs: frameTimeMs(4), value: 12, interpolationToNext: 'linear' }],
          }] }],
        } : row),
        shots: restaurantScene ? [take] : [take, { ...take, id: altShotId, name: '落选走位',
          layers: take.layers.map(row => row.id === layerId ? { ...row, x: row.x + 35 } : row) }],
        ...(restaurantScene ? {} : { activeEditorialSequenceId: sequenceId, editorialSequences: [{ id: sequenceId, name: '夜戏', occurrences: [
          { id: firstOccurrence, shotId, sourceInMs: 0, sourceOutMs: 1000 },
          { id: repeatOccurrence, shotId, sourceInMs: 0, sourceOutMs: 750 },
          { id: alternativeOccurrence, shotId: altShotId, sourceInMs: 0, sourceOutMs: 750 },
        ] }] }),
      });
      for (const item of assets) stored = recordPartSourceEvidence(stored, item.id, item.sha256,
        { use: 'project-use', decision: 'allowed', basis: `Local project permission ${id}` });
      await service.save(root, stored);
      return stored;
    }
    const source = await setup(officeRoot, office.project.id, false);
    const target = await setup(restaurantRoot, restaurant.project.id, true);
    const [markA, markB] = [randomUUID(), randomUUID()];
    const marked = ProjectSchema.parse({ ...source, shots: source.shots.map(shot => ({ ...shot,
      layers: shot.layers.map(layer => layer.id !== prop.id ? layer : { ...layer, contactMarks: [
        { id: markA, name: '桌面 A', kind: 'ground', start: { x: 0, y: 0 }, end: { x: 10, y: 0 } },
        { id: markB, name: '桌面 B', kind: 'ground', start: { x: 10, y: 0 }, end: { x: 20, y: 0 } },
      ] }),
    })) });
    await service.save(officeRoot, marked);
    const reopenedMarked = (await service.openReadOnly(officeRoot)).project;
    const left = fixture.partIds[0]!, right = fixture.partIds[1]!;
    const contact = (markId: string, partId: string) => inspectSavedAssembly(reopenedMarked, officeRoot,
      { ...selection, calibration: { kind: 'table-slam', markId, partId, humanConfirmed: true } }, () => 'available');
    const firstContact = await contact(markA!, left);
    if (!firstContact) throw Error('Expected assembly with two real marks');
    expect(compareAssembly(firstContact, firstContact, true)).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'action', status: 'retain' }),
    ]));
    for (const changed of [await contact(markB!, left), await contact(markA!, right)]) {
      if (!changed) throw Error('Expected the same assembly with a new selected calibration');
      expect(compareAssembly(firstContact, changed, true)).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'action', status: 'retest' }),
        expect.objectContaining({ kind: 'actor', status: 'retain' }),
        expect.objectContaining({ kind: 'voice', status: 'retain' }),
      ]));
    }
    await service.save(officeRoot, source);
    const badVoice = { ...source, shots: source.shots.map(shot => ({ ...shot,
      dialogues: shot.dialogues.map(row => ({ ...row, characterId: source.characters.find(item => item.id !== actor.id)!.id,
        voiceProfileId: source.voiceProfiles.find(item => item.characterId !== actor.id)!.id })),
    })) };
    expect(await inspectSavedAssembly(badVoice, officeRoot, selection, () => 'available')).toBeNull();
    const unrelatedLine = { ...source, shots: source.shots.map(shot => ({ ...shot,
      audioClips: shot.audioClips.map(row => ({ ...row, startMs: 500, endMs: 1000 })),
      dialogues: shot.dialogues.map(row => ({ ...row, startMs: 500, endMs: 1000 })),
    })) };
    expect(await inspectSavedAssembly(unrelatedLine, officeRoot, selection, () => 'available')).toBeNull();
    const originals = await Promise.all([officeRoot, restaurantRoot].map(root => readFile(path.join(root, 'project.json'))));
    let live = { project: source, revision: 1, openInstanceId: 1, dirty: false };
    const requestSaved = vi.fn(({ shotId: observed, timeMs }: { shotId: string; timeMs: number }) => ({ ok: true as const, data: { shotId: observed, timeMs } }));
    const make = () => createDesktopAutomationSeries({ userData, projectService: service,
      readLiveOpeningSnapshot: () => live, frameObservation: { requestSaved, readSavedStill: async () => 'data:image/png;base64,fixture' } });
    let run = make();
    const send = async (command: object, episodeId = 'office', gui = false) => {
      const request = { name: 'series.continuity', seriesId: 'cast', ...command };
      const editor = { projectRoot: episodeId === 'office' ? officeRoot : restaurantRoot,
        projectId: live.project.id, revision: live.revision, openInstanceId: live.openInstanceId, episodeId };
      if (gui) {
        const parsed = WorkbenchPerformanceRequestSchema.parse({ editor, command: request });
        return run(parsed.command, parsed.editor);
      }
      return run(DesktopSeriesCommandSchema.parse(DesktopAutomationSocketCommandSchema.parse(request)));
    };
    async function data(command: object, episodeId?: string, gui?: boolean) {
      const result = await send(command, episodeId, gui);
      if (!result.ok) throw new Error(result.message);
      return result.data;
    }
    for (const [index, [root, saved, episodeId]] of ([[officeRoot, source, 'office'], [restaurantRoot, target, 'restaurant']] as const).entries()) {
      await data({ action: 'link-episode', episode: { episodeId, projectId: saved.id, projectRoot: root,
        label: episodeId, productionOrder: index, story: { start: index * 100, end: index * 100 + 99 } } });
    }
    const pinned = { ...selection, occurrence: { sequenceId, occurrenceId: repeatOccurrence }, standIn: 'offscreen-handoff' };
    expect((await send({ action: 'inspect-assembly', episodeId: 'office', selection: {
      ...pinned, occurrence: { sequenceId, occurrenceId: alternativeOccurrence },
    } })).ok).toBe(false);
    const inspect = await data({ action: 'inspect-assembly', episodeId: 'office', selection: pinned }, 'office', true);
    const save = { action: 'save-assembly', episodeId: 'office', selection: pinned, recordId: 'office-cast', reviewHash: inspect.reviewHash,
      director: 'creator', reason: '保留原声和表演节奏', conditions: '只用于上述场景及获许可部件', approve: true,
      alternatives: [{ selection: { ...selection, shotId: altShotId,
        occurrence: { sequenceId, occurrenceId: alternativeOccurrence }, standIn: 'occlusion' }, reason: '碰不到桌边' }] };
    expect(await data(save, 'office', true)).toMatchObject({ wroteProject: false });
    expect((await send(save, 'office', true)).ok).toBe(false);
    run = make(); // process continuity reopens from disk
    live = { project: target, revision: 1, openInstanceId: 2, dirty: false };
    expect(await data({ action: 'list-assemblies', episodeId: 'restaurant' })).toMatchObject({ assemblies: [
      { id: 'office-cast', status: 'approved', alternatives: [{ reason: '碰不到桌边' }] },
    ] });
    const locator = { action: 'locate-assembly', episodeId: 'restaurant', recordId: 'office-cast' };
    expect(await data(locator, 'restaurant', true)).toMatchObject({ locationStatus: 'located', evidenceStatus: 'matching',
      episodeId: 'office', projectId: source.id, standIn: 'offscreen-handoff', wroteProject: false,
      location: { shotId, actorLayerId: layerId, propLayerId: prop.id, timeMs: selection.contactMs,
        occurrence: { sequenceId, occurrenceId: repeatOccurrence, projectTimeMs: 1000 + selection.contactMs } } });
    expect(await data({ ...locator, alternativeIndex: 0 })).toMatchObject({ locationStatus: 'located', standIn: 'occlusion',
      reason: '碰不到桌边', location: { shotId: altShotId,
        occurrence: { sequenceId, occurrenceId: alternativeOccurrence, projectTimeMs: 1750 + selection.contactMs } } });
    expect((await send({ ...locator, timeMs: selection.endMs })).ok).toBe(false);
    expect(requestSaved).not.toHaveBeenCalled();
    const comparison = { action: 'inspect-assembly', episodeId: 'restaurant', selection, recordId: 'office-cast' };
    const pending = await data(comparison, 'restaurant', true);
    expect(pending).toMatchObject({ conditionsHash: expect.any(String),
      recommendation: [{ kind: 'actor', status: 'confirm-conditions' }, { kind: 'scene', status: 'confirm-conditions' },
        { kind: 'prop', status: 'confirm-conditions' }, { kind: 'action', status: 'retest' }, { kind: 'voice', status: 'confirm-conditions' }],
    });
    expect(await data({ ...comparison, confirmedConditionsHash: pending.conditionsHash }, 'restaurant', true)).toMatchObject({
      recommendation: [{ kind: 'actor', status: 'retain' }, { kind: 'scene', status: 'retain' },
        { kind: 'prop', status: 'retain' }, { kind: 'action', status: 'retest' }, { kind: 'voice', status: 'retain' }],
    });
    // Current office joins restaurant at the same new table coordinate. The
    // original approval nevertheless covered different measured geometry.
    const mutatedOffice = { ...source, shots: source.shots.map(shot => ({ ...shot, layers: shot.layers.map(row =>
      row.id === prop.id ? { ...row, y: row.y + 48 } : row) })) };
    await service.save(officeRoot, mutatedOffice);
    expect(await data({ ...comparison, confirmedConditionsHash: pending.conditionsHash }, 'restaurant', true)).toMatchObject({
      recommendation: expect.arrayContaining([
        expect.objectContaining({ kind: 'action', status: 'retest', reason: expect.stringContaining('旧场几何') }),
        expect.objectContaining({ kind: 'voice', status: 'confirm-conditions' }),
      ]),
    });
    await writeFile(path.join(officeRoot, 'project.json'), originals[0]!);
    expect(await data({ action: 'observe-assembly', episodeId: 'restaurant', recordId: 'office-cast',
      alternativeIndex: 0, timeMs: selection.contactMs, jobId: randomUUID() }, 'restaurant', true)).toMatchObject({ png: expect.stringMatching(/^data:/) });
    expect(requestSaved.mock.calls[0]?.[0]).toMatchObject({ shotId: altShotId, root: await realpath(officeRoot) });
    expect(await data({ ...comparison, selection: { ...selection, calibration: { kind: 'table-slam',
      partId: fixture.partIds[0], markId: randomUUID(), humanConfirmed: true } } }, 'restaurant', true)).toMatchObject({
      trial: { status: 'missing', reason: expect.stringContaining('接触标记') },
      recommendation: expect.arrayContaining([expect.objectContaining({ kind: 'voice', status: 'confirm-conditions' }), expect.objectContaining({ kind: 'action', status: 'retest' })]),
    });
    const restaurantReview = await data(comparison, 'restaurant', true);
    await data({ ...save, episodeId: 'restaurant', selection, recordId: 'restaurant-cast', reviewHash: restaurantReview.reviewHash, alternatives: [] }, 'restaurant');
    expect((await send({ action: 'withdraw-assembly', episodeId: 'restaurant', recordId: 'office-cast' }, 'restaurant', true)).ok).toBe(false);
    await data({ action: 'withdraw-assembly', episodeId: 'office', recordId: 'office-cast' });
    run = make();
    expect(await data(comparison, 'restaurant', true)).toMatchObject({ historical: { status: 'withdrawn', alternatives: [{ reason: '碰不到桌边' }] },
      recommendation: expect.arrayContaining([{ kind: 'voice', status: 'retest', reason: expect.stringContaining('不主动推荐') }]) });
    expect((await data({ action: 'list-assemblies', episodeId: 'restaurant' })).assemblies).toHaveLength(2);
    expect(await Promise.all([officeRoot, restaurantRoot].map(root => readFile(path.join(root, 'project.json'))))).toEqual(originals);
    expect(await readFile(path.join(restaurantRoot, 'assets/voice.wav'))).toEqual(recording);
    expect(await data(locator)).toMatchObject({ recordStatus: 'withdrawn', locationStatus: 'located' });
    const pinnedSequence = source.editorialSequences![0]!;
    await service.save(officeRoot, ProjectSchema.parse({ ...source, editorialSequences: [{ ...pinnedSequence,
      occurrences: pinnedSequence.occurrences.filter(item => item.id !== repeatOccurrence) }] }));
    const missing = await data(locator);
    expect(missing).toMatchObject({ locationStatus: 'location-unavailable' });
    expect(missing).not.toHaveProperty('location'); // Same Shot still has a different occurrence; never substitute it.
    await writeFile(path.join(officeRoot, 'project.json'), originals[0]!);
    const officeImage = source.assets.find(row => prop.source.kind === 'asset' && row.id === prop.source.assetId)!;
    await writeFile(path.join(officeRoot, officeImage.relativePath), Buffer.from('changed'));
    expect(await data(locator)).toMatchObject({ locationStatus: 'located', evidenceStatus: 'media-unavailable' });
    const image = target.assets.find(row => prop.source.kind === 'asset' && row.id === prop.source.assetId)!;
    await writeFile(path.join(restaurantRoot, image.relativePath), Buffer.from('changed'));
    expect(await data(comparison, 'restaurant', true)).toMatchObject({ recommendation: expect.arrayContaining([
      { kind: 'prop', status: 'retest', reason: '此项当前原件或精确部件无法核对。' },
    ]) });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it('returns to the exact saved stand-in, rechecks legal files after reopen and adopts one native attachment edit', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'panda-assembly-hand-repair-'));
  const service = new ProjectService();
  const userData = path.join(directory, 'profile');
  const root = path.join(directory, 'episode.pandastage');
  await mkdir(userData);
  const created = await service.create(root, { name: '借手补拍' });
  const fixture = assemblyHandRepairFixture();
  const { project: source, guard: raw } = fixture;
  const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
  const assets = await Promise.all(source.assets.map(async asset => {
    if (asset.kind !== 'image') throw Error('fixture image');
    const buffer = encodeRgbaPng({ width: asset.width, height: asset.height, data:
      new Uint8Array(asset.width * asset.height * 4).fill(asset.id === raw.replacementAssetId ? 180 : 255) });
    const relativePath = 'assets/' + asset.id + '.png';
    await writeFile(path.join(root, relativePath), buffer);
    return { ...asset, relativePath, sha256: hash(buffer) };
  }));
  const audioId = randomUUID(), clipId = randomUUID();
  const recording = Buffer.alloc(44 + 16000);
  recording.write('RIFF'); recording.writeUInt32LE(recording.length - 8, 4); recording.write('WAVEfmt ', 8);
  recording.writeUInt32LE(16, 16); recording.writeUInt16LE(1, 20); recording.writeUInt16LE(1, 22);
  recording.writeUInt32LE(8000, 24); recording.writeUInt32LE(16000, 28); recording.writeUInt16LE(2, 32);
  recording.writeUInt16LE(16, 34); recording.write('data', 36); recording.writeUInt32LE(16000, 40);
  await writeFile(path.join(root, 'assets/voice.wav'), recording);
  let project = ProjectSchema.parse({ ...source, id: created.project.id, partSourceEvidence: [],
    assets: [...assets, { id: audioId, name: '原声', kind: 'audio', relativePath: 'assets/voice.wav',
      mimeType: 'audio/wav', durationMs: 1000, sha256: hash(recording) }],
    shots: source.shots.map(shot => shot.id === fixture.shotId ? { ...shot,
      dialogues: shot.dialogues.map(line => ({ ...line, audioClipId: clipId })),
      audioClips: [{ id: clipId, assetId: audioId, name: '原声', role: 'dialogue', startMs: 0, endMs: 667, offsetMs: 0, volume: 1 }],
    } : shot) });
  for (const asset of assets) project = recordPartSourceEvidence(project, asset.id, asset.sha256,
    { use: 'project-use', decision: 'allowed', basis: '获准本地合成验收素材' });
  await service.save(root, project);
  const reopen = async () => { editorProjectStore.clear(); editorProjectStore.open(root, (await service.openReadOnly(root)).project); };
  await reopen();
  const make = () => createDesktopAutomationSeries({ userData, projectService: service,
    readLiveOpeningSnapshot: () => { const current = editorProjectStore.getSnapshot(); return current && {
      project: current.project, revision: current.revision, openInstanceId: editorProjectStore.getProjectInstanceId()!, dirty: current.dirty };
    } });
  let run = make();
  const base = { name: 'series.continuity', seriesId: 'repair' };
  const submit = async (action: { action: string; [key: string]: unknown }, gui = false) => {
    const command = DesktopSeriesCommandSchema.parse(DesktopAutomationSocketCommandSchema.parse({ ...base, ...(action.action !== 'link-episode' && { episodeId: 'episode' }), ...action }));
    const current = editorProjectStore.getSnapshot()!;
    return gui ? run(command, { projectRoot: root, projectId: current.project.id, revision: current.revision,
      openInstanceId: editorProjectStore.getProjectInstanceId()!, episodeId: 'episode' }) : run(command);
  };
  const data = async (action: { action: string; [key: string]: unknown }, gui = false) => {
    const result = await submit(action, gui);
    if (!result.ok) throw Error(result.message);
    return result.data;
  };
  try {
    await data({ action: 'link-episode', episode: { episodeId: 'episode', projectId: project.id, projectRoot: root,
      label: '本集', productionOrder: 1, story: { start: 0, end: 1 } } });
    const inspected = await data({ action: 'inspect-assembly', selection: raw.selection }, true);
    await data({ action: 'save-assembly', recordId: 'borrow', selection: raw.selection, reviewHash: inspected.reviewHash,
      director: 'creator', reason: '缺正式手势，借手试演', conditions: '同一注册', approve: false, alternatives: [] }, true);
    // A separate saved hand edit while waiting must survive, not invalidate the exact stand-in key.
    const manual = ProjectSchema.parse({ ...editorProjectStore.getSnapshot()!.project, shots: editorProjectStore.getSnapshot()!.project.shots.map(shot =>
      shot.id === fixture.shotId ? { ...shot, name: '完成无关手修' } : shot) });
    await service.save(root, manual); await reopen(); run = make();
    let initial = editorProjectStore.getSnapshot()!;
    const request = { action: 'prepare-assembly-hand-repair', recordId: 'borrow', attachmentEventId: raw.attachmentEventId,
      replacementAssetId: raw.replacementAssetId, expectedRevision: initial.revision };
    let planned = await data(request, true);
    expect(planned.review).toMatchObject({ contactVerified: false, authoredHandoffs: expect.any(Array) });
    expect(await data(request)).toEqual(planned); // the Agent and GUI resolve the exact same formal operation.
    // Reuse of the same attachment UUID must not reinterpret a subsequent hand-authored source swap.
    const changedKey = ProjectSchema.parse({ ...initial.project, shots: initial.project.shots.map(shot =>
      shot.id !== fixture.shotId ? shot : { ...shot, timelineEvents: shot.timelineEvents.map(event =>
        event.id !== raw.attachmentEventId || event.type !== 'character-part-attachment' ||
        event.attachment.kind !== 'source' || event.attachment.visual.source.kind !== 'image' ? event : {
          ...event, attachment: { ...event.attachment, visual: { ...event.attachment.visual, source: {
            ...event.attachment.visual.source, assetId: raw.replacementAssetId,
          } } },
        }) }) });
    await service.save(root, changedKey); await reopen(); run = make();
    expect(await submit({ ...request, expectedRevision: editorProjectStore.getSnapshot()!.revision }))
      .toMatchObject({ ok: false, message: expect.stringContaining('手工修改') });
    await service.save(root, initial.project); await reopen(); run = make();
    initial = editorProjectStore.getSnapshot()!;
    request.expectedRevision = initial.revision;
    planned = await data(request, true);
    const newFile = path.join(root, assets.find(asset => asset.id === raw.replacementAssetId)!.relativePath);
    const bytes = await readFile(newFile);
    await writeFile(newFile, Buffer.from('changed'));
    expect(await submit({ ...request, expectedDigest: planned.digest })).toMatchObject({ ok: false, message: expect.stringContaining('实际文件') });
    await writeFile(newFile, bytes);
    expect(await data({ ...request, expectedDigest: planned.digest })).toEqual(planned);
    expect(editorProjectStore.getSnapshot()).toBe(initial);
    const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    const native = (action: object, extra: object = {}) => {
      const response = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({ appVersion: 'test', requestId: randomUUID(),
        sessionId: session.sessionId, deadlineMs: Date.now() + 5000, command: { name: 'rehearsal', session, action }, ...extra }), () => true);
      if (!response.ok) throw Error(response.message);
      return response.data;
    };
    const opened = native({ kind: 'start', expectedRevision: initial.revision, goal: '场记正式回填', shotIds: [fixture.shotId],
      variants: [{ label: '正式手势', operations: [planned.operation] }] });
    const candidate = (opened.candidates as { id: string; changed: number }[]).find(row => row.changed > 0)!;
    expect(native({ kind: 'preview', setId: opened.setId, candidateId: candidate.id, shotId: fixture.shotId }).status).toBe('previewed');
    const confirm = { kind: 'confirm', setId: opened.setId, candidateId: candidate.id, expectedRevision: initial.revision };
    const operation = DesktopRehearsalOperationSchema.parse(planned.operation);
    if (operation.name !== 'character.part.instance.edit' || operation.edit.kind !== 'attachment-key' ||
        operation.edit.mode !== 'source' || !operation.edit.assemblyRepair) throw Error('Missing original hand repair guard');
    const prepared = native(confirm, { prepareRehearsalConfirmation: true });
    expect(prepared).toMatchObject({ status: 'confirmation-draft-ready', retainedDraft: {
      assemblyHandRepair: operation.edit.assemblyRepair,
      artworkVersions: [{ before: { id: raw.originalAssetId }, after: { id: raw.replacementAssetId } }],
    } });
    expect(editorProjectStore.getSnapshot()).toBe(initial);
    expect(native(confirm, { rehearsalConfirmationId: prepared.confirmationId })).toMatchObject({ status: 'confirmed', changed: true });
    const final = editorProjectStore.getSnapshot()!.project;
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(final.shots[0]!.name).toBe('完成无关手修');
    expect(final.shots[0]!.layers).toEqual(initial.project.shots[0]!.layers);
    expect(final.shots[0]!.audioClips).toEqual(initial.project.shots[0]!.audioClips);
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(initial.project.shots);
    expect(editorProjectStore.redo()).toBe(true);
    await service.save(root, editorProjectStore.getSnapshot()!.project);
    await reopen();
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.timelineEvents.find(event => event.id === raw.attachmentEventId))
      .toMatchObject({ attachment: { visual: { source: { assetId: raw.replacementAssetId } } } });
  } finally { editorProjectStore.clear(); await rm(directory, { recursive: true, force: true }); }
});

it('rejects a hand retired in the migrated library during actual series hand repair', async () => {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), 'arsenal-series-directory-')));
  const probe = vi.spyOn(windowsVolume, 'queryWindowsFileAvailability').mockResolvedValue('local');
  try {

  const service = new ProjectService();
  const userData = path.join(directory, 'profile');
  const root = path.join(directory, 'episode.pandastage');
  await mkdir(userData);
  const created = await service.create(root, { name: '借手补拍' });
  const fixture = assemblyHandRepairFixture();
  const { project: source, guard: raw } = fixture;
  const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
  const assets = await Promise.all(source.assets.map(async asset => {
    if (asset.kind !== 'image') throw Error('fixture image');
    const buffer = encodeRgbaPng({ width: asset.width, height: asset.height, data:
      new Uint8Array(asset.width * asset.height * 4).fill(asset.id === raw.replacementAssetId ? 180 : 255) });
    const relativePath = 'assets/' + asset.id + '.png';
    await writeFile(path.join(root, relativePath), buffer);
    return { ...asset, relativePath, sha256: hash(buffer) };
  }));
  const audioId = randomUUID(), clipId = randomUUID();
  const recording = Buffer.alloc(44 + 16000);
  recording.write('RIFF'); recording.writeUInt32LE(recording.length - 8, 4); recording.write('WAVEfmt ', 8);
  recording.writeUInt32LE(16, 16); recording.writeUInt16LE(1, 20); recording.writeUInt16LE(1, 22);
  recording.writeUInt32LE(8000, 24); recording.writeUInt32LE(16000, 28); recording.writeUInt16LE(2, 32);
  recording.writeUInt16LE(16, 34); recording.write('data', 36); recording.writeUInt32LE(16000, 40);
  await writeFile(path.join(root, 'assets/voice.wav'), recording);
  let project = ProjectSchema.parse({ ...source, id: created.project.id, partSourceEvidence: [],
    assets: [...assets, { id: audioId, name: '原声', kind: 'audio', relativePath: 'assets/voice.wav',
      mimeType: 'audio/wav', durationMs: 1000, sha256: hash(recording) }],
    shots: source.shots.map(shot => shot.id === fixture.shotId ? { ...shot,
      dialogues: shot.dialogues.map(line => ({ ...line, audioClipId: clipId })),
      audioClips: [{ id: clipId, assetId: audioId, name: '原声', role: 'dialogue', startMs: 0, endMs: 667, offsetMs: 0, volume: 1 }],
    } : shot) });
  for (const asset of assets) project = recordPartSourceEvidence(project, asset.id, asset.sha256,
    { use: 'project-use', decision: 'allowed', basis: '获准本地合成验收素材' });
  const catalog = path.join(directory, 'catalog'), destination = path.join(directory, 'moved');
  await mkdir(destination);
  await mkdir(path.join(catalog, '.panda-resources'), {recursive: true});
  const entryId = randomUUID(), versionId = randomUUID(), sourceId = randomUUID();
  await writeFile(path.join(catalog, '.panda-resources', 'project.json'), JSON.stringify({ format: 'panda-resource-library-v1',
    entries: [{ id: entryId, kind: 'image', name: '手势', category: '', tags: [], favorite: false,
      sourceProjectId: randomUUID(), definitionId: sourceId, versions: [{ id: versionId, publishedAt: new Date().toISOString() }] }] }));
  project = ProjectSchema.parse({ ...project, libraryInstallations: [{ id: randomUUID(), entryId, versionId,
    mode: 'follow', kind: 'image', sourceId, targetId: raw.replacementAssetId, installedSignature: 'a'.repeat(64) }] });
  const storage = await createArsenalStorage(userData);
  const old = new LocalResourceLibraryService(service, undefined, undefined, undefined, userData, storage.resultDirectory);
  await old.rememberDirectory(catalog);
  expect(await old.list(catalog)).toHaveLength(1);
  await service.save(root, project);
  const reopen = async () => { editorProjectStore.clear(); editorProjectStore.open(root, (await service.openReadOnly(root)).project); };
  await reopen();
  const make = (resourceLibrary?: LocalResourceLibraryService) => createDesktopAutomationSeries({ userData, projectService: service, resourceLibrary,
    readLiveOpeningSnapshot: () => { const current = editorProjectStore.getSnapshot(); return current && {
      project: current.project, revision: current.revision, openInstanceId: editorProjectStore.getProjectInstanceId()!, dirty: current.dirty };
    } });
  let run = make();
  const base = { name: 'series.continuity', seriesId: 'repair' };
  const submit = async (action: { action: string; [key: string]: unknown }, gui = false) => {
    const command = DesktopSeriesCommandSchema.parse(DesktopAutomationSocketCommandSchema.parse({ ...base, ...(action.action !== 'link-episode' && { episodeId: 'episode' }), ...action }));
    const current = editorProjectStore.getSnapshot()!;
    return gui ? run(command, { projectRoot: root, projectId: current.project.id, revision: current.revision,
      openInstanceId: editorProjectStore.getProjectInstanceId()!, episodeId: 'episode' }) : run(command);
  };
  const data = async (action: { action: string; [key: string]: unknown }, gui = false) => {
    const result = await submit(action, gui);
    if (!result.ok) throw Error(result.message);
    return result.data;
  };
    await data({ action: 'link-episode', episode: { episodeId: 'episode', projectId: project.id, projectRoot: root,
      label: '本集', productionOrder: 1, story: { start: 0, end: 1 } } });
    const inspected = await data({ action: 'inspect-assembly', selection: raw.selection }, true);
    await data({ action: 'save-assembly', recordId: 'borrow', selection: raw.selection, reviewHash: inspected.reviewHash,
      director: 'creator', reason: '缺正式手势，借手试演', conditions: '同一注册', approve: false, alternatives: [] }, true);
    // A separate saved hand edit while waiting must survive, not invalidate the exact stand-in key.
    const manual = ProjectSchema.parse({ ...editorProjectStore.getSnapshot()!.project, shots: editorProjectStore.getSnapshot()!.project.shots.map(shot =>
      shot.id === fixture.shotId ? { ...shot, name: '完成无关手修' } : shot) });
    await service.save(root, manual); await reopen(); run = make();
    const initial = editorProjectStore.getSnapshot()!;
    const request = { action: 'prepare-assembly-hand-repair', recordId: 'borrow', attachmentEventId: raw.attachmentEventId,
      replacementAssetId: raw.replacementAssetId, expectedRevision: initial.revision };
    expect(await submit(request, true)).toMatchObject({ ok: true });
    const oldCatalog = await readFile(path.join(catalog, '.panda-resources', 'project.json'));
    await storage.changeDurable('results', catalog, destination);
    const moved = await createArsenalStorage(userData);
    expect(path.dirname(moved.resultDirectory(catalog))).toBe(destination);
    const library = new LocalResourceLibraryService(service, undefined, undefined, undefined, userData, moved.resultDirectory);
    await library.editEntry(catalog, entryId, { retired: true });
    expect(await library.list(catalog, { includeRetired: true })).toMatchObject([{ id: entryId, retired: true }]);
    run = make();
    expect(await submit(request, true)).toMatchObject({ ok: false, message: expect.stringContaining('已退役') });
    expect(await submit(request)).toMatchObject({ ok: false, message: expect.stringContaining('已退役') });
    run = make(library);
    expect(await submit(request, true)).toMatchObject({ ok: false, message: expect.stringContaining('已退役') });
    expect(await submit(request)).toMatchObject({ ok: false, message: expect.stringContaining('已退役') });
    // The original catalog is kept, not a fallback authorization source.
    expect(await readFile(path.join(catalog, '.panda-resources', 'project.json'))).toEqual(oldCatalog);
    await expect(old.list(catalog, { includeRetired: true })).rejects.toThrow('制作成果位置不可用');
    const publishRoot = path.join(directory, 'published.pandastage');
    const fresh = (await service.create(publishRoot, { name: '正式手势库源' })).project;
    const hand = assets.find(row => row.id === raw.replacementAssetId)!;
    await writeFile(path.join(publishRoot, hand.relativePath), await readFile(path.join(root, hand.relativePath)));
    await service.save(publishRoot, ProjectSchema.parse({ ...fresh, assets: [{ ...hand, usage: 'prop' }] }));
    const published = await library.publishResource({ libraryDirectory: catalog, sourceProjectRoot: publishRoot,
      resource: { kind: 'image', id: hand.id } });
    expect(await library.list(catalog)).toMatchObject([{ id: published.entry.id, versions: [{ id: published.version.id }] }]);
    const live = editorProjectStore.getSnapshot()!.project;
    await service.save(root, ProjectSchema.parse({ ...live, libraryInstallations: live.libraryInstallations?.map(row =>
      row.targetId === raw.replacementAssetId ? { ...row, entryId: published.entry.id, versionId: published.version.id,
        sourceId: published.entry.definitionId } : row) }));
    await reopen();
    const currentRequest = { ...request, expectedRevision: editorProjectStore.getSnapshot()!.revision };
    run = make();
    const prepared = await data(currentRequest, true);
    expect(await data(currentRequest)).toEqual(prepared);
    run = make(library);
    expect(await data(currentRequest, true)).toEqual(prepared);
    expect(await data(currentRequest)).toEqual(prepared);
    expect(editorProjectStore.getSnapshot()!.project.shots.find(row => row.id === fixture.shotId)?.name).toBe('完成无关手修');
    expect(await readFile(path.join(catalog, '.panda-resources', 'project.json'))).toEqual(oldCatalog);
    // Pause the real catalog's locality read and invalidate its authority
    // during that await. Both shared production-style and standalone owners
    // must fail closed, including a changed selected library pointer.
    const movedRoot = moved.resultDirectory(catalog);
    const catalogFile = path.join(movedRoot, '.panda-resources', 'project.json');
    const marker = path.join(movedRoot, '.panda-arsenal-data.json');
    const settingsPath = path.join(userData, 'arsenal-cache-settings-v1.json');
    const alternate = path.join(directory, 'other-catalog');
    await mkdir(alternate);
    for (const invalidation of [marker, settingsPath, 'selection']) {
      for (const gui of [true, false]) {
        const restarted = await createArsenalStorage(userData);
        const selected = new LocalResourceLibraryService(service, undefined, undefined, undefined, userData, restarted.resultDirectory);
        // Production style uses shared owner; the independent Agent instance
        // must use the same verified placement without launching migrations.
        run = make(gui ? selected : undefined);
        let triggered = false;
        probe.mockImplementation(async file => {
          if (file === catalogFile && !triggered) {
            triggered = true;
            if (invalidation === 'selection') await selected.rememberDirectory(alternate);
            else await rename(invalidation, invalidation + '.held');
          }
          return 'local';
        });
        try {
          expect(await submit(currentRequest, gui)).toMatchObject({ ok: false });
          expect(triggered).toBe(true);
        } finally {
          probe.mockResolvedValue('local');
          if (triggered) {
            if (invalidation === 'selection') await selected.rememberDirectory(catalog);
            else await rename(invalidation + '.held', invalidation);
          }
          await restarted.close();
        }
      }
    }
    const recovered = await createArsenalStorage(userData);
    const sameOwner = new LocalResourceLibraryService(service, undefined, undefined, undefined, userData, recovered.resultDirectory);
    run = make(sameOwner);
    expect(await data(currentRequest, true)).toEqual(prepared);
    run = make();
    expect(await data(currentRequest)).toEqual(prepared);
    expect(await readFile(path.join(catalog, '.panda-resources', 'project.json'))).toEqual(oldCatalog);
    await recovered.close();
  } finally {
    editorProjectStore.clear();
    probe.mockRestore();
    await rm(directory, { recursive: true, force: true });
  }
});
