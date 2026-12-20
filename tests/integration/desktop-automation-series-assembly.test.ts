import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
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
