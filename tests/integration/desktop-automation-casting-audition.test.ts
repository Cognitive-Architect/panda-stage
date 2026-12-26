import { AssetPreviewAudioService } from '../../src/main/services/AssetPreviewAudioService';
import { replaceCharacterDefinitionInPlace } from '../../src/domain/services/CharacterSkinAndMigrationService';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { ProjectSchema, type Project } from '../../src/domain';
import { evaluateShotAtTime } from '../../src/domain/evaluate-shot-at-time';
import { resolveLayerAttachmentLocalMatrix } from '../../src/domain/layer-attachment';
import { layerAttachmentWorldMatrix } from '../../src/domain/layer-parent-space';
import { editLayerContactMark } from '../../src/domain/services/LayerContactMarkService';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { adaptiveCharacterOf, buildBoneFixture } from '../helpers/boneTreeFixtures';

it('places explicit trial actors in the saved scene, shows verified vs untried beats and cannot alter the formal cut (#1859)', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-casting-audition-'));
  const root = path.join(dir, '办公室.pandastage');
  try {
    const projects = new ProjectService(), created = await projects.create(root, { name: '老板受惊' });
    const fixture = buildBoneFixture(3), { shotId, layerId, partIds } = fixture;
    const actor = adaptiveCharacterOf(fixture.project, fixture.characterId), a = randomUUID(), b = randomUUID();
    const hand = partIds[0]!, knee = partIds[1]!, actionHand = randomUUID(), actionKnee = randomUUID();
    const pose = (id: string, name: string, partId: string, property: 'transform.offsetX' | 'transform.offsetY', value: number) => ({
      id, name, kind: 'layered' as const, tracks: [{ partId, property, keys: [
        { timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
        { timeMs: frameTimeMs(4), value, interpolationToNext: 'linear' as const },
      ] }],
    });
    const tableId = randomUUID(), cupId = randomUUID(), mark = randomUUID(), floor = randomUUID(), voice = randomUUID(), clip = randomUUID();
    const scene = fixture.project.shots[0]!;
    const prop = scene.layers.find(row => row.source.kind === 'asset' && row.id !== scene.backgroundLayerId)!;
    const dialogueId = randomUUID(), voiceA = randomUUID(), voiceB = randomUUID(), alternateSourceVoice = randomUUID();
    const recording = Buffer.alloc(44 + 14_400);
    recording.write('RIFF'); recording.writeUInt32LE(recording.length - 8, 4); recording.write('WAVEfmt ', 8);
    recording.writeUInt32LE(16, 16); recording.writeUInt16LE(1, 20); recording.writeUInt16LE(1, 22);
    recording.writeUInt32LE(8000, 24); recording.writeUInt32LE(16000, 28); recording.writeUInt16LE(2, 32);
    recording.writeUInt16LE(16, 34); recording.write('data', 36); recording.writeUInt32LE(recording.length - 44, 40);
    recording.writeInt16LE(321, 44);
    const sha256 = createHash('sha256').update(recording).digest('hex');
    await writeFile(path.join(root, 'assets/office.wav'), recording);
    const originalVoice = fixture.project.voiceProfiles.find(item => item.id === actor.defaultVoiceProfileId)!;
    const staged = ProjectSchema.parse({ ...fixture.project, id: created.project.id,
      voiceProfiles: [...fixture.project.voiceProfiles, { ...originalVoice, id: voiceA, characterId: a },
        { ...originalVoice, id: voiceB, characterId: b }, { ...originalVoice, id: alternateSourceVoice }],
      characters: [...fixture.project.characters,
        { ...actor, id: a, defaultVoiceProfileId: voiceA, name: '实演甲', actions: [pose(actionHand, '拍桌', hand, 'transform.offsetX', 85),
          pose(actionKnee, '下跪', knee, 'transform.offsetY', 110)] },
        { ...actor, id: b, defaultVoiceProfileId: voiceB, name: '仅有名称的乙', actions: [pose(randomUUID(), '能拍桌', hand, 'transform.offsetX', 85)] }],
      assets: [...fixture.project.assets, { id: voice, name: '原录音', kind: 'audio', relativePath: 'assets/office.wav', mimeType: 'audio/wav', sha256, durationMs: 900 }],
      shots: [{ ...scene, layers: [...scene.layers, { ...prop, id: tableId, name: '桌子', zIndex: 9 },
        { ...prop, id: cupId, name: '杯子', zIndex: 10 }],
      dialogues: [{ id: dialogueId, speakerLayerId: layerId, characterId: actor.id, voiceProfileId: alternateSourceVoice,
        text: '发生什么了？', subtitleStyleId: fixture.project.subtitleStyles[0]!.id, startMs: 0, endMs: 900, audioClipId: clip }],
      audioClips: [{ id: clip, name: '原对白', role: 'dialogue', assetId: voice, offsetMs: 0, startMs: 0, endMs: 900, volume: 1 }] }],
    });
    const sample = evaluateShotAtTime(staged.shots[0]!, 0, staged).layers.find(row => row.id === layerId)!;
    const layer = staged.shots[0]!.layers.find(row => row.id === layerId)!;
    const offsetFrom = (partId: string, x: number, y: number) => {
      const basis = resolveLayerAttachmentLocalMatrix(staged, layer, sample, { kind: 'character-part', partId })!;
      const world = layerAttachmentWorldMatrix(sample, basis, sample.parentSpace);
      return { x: world.tx + x, y: world.ty + y };
    };
    let formal = editLayerContactMark(staged, shotId, tableId, { kind: 'contact.mark', timeMs: 0,
      mark: { name: '桌面接触', kind: 'grip', start: offsetFrom(hand, 85, 0) } }, () => mark);
    formal = editLayerContactMark(formal, shotId, tableId, { kind: 'contact.mark', timeMs: 0,
      mark: { name: '地面', kind: 'ground', start: offsetFrom(knee, -10, 110), end: offsetFrom(knee, 10, 110) } }, () => floor);
    const identicalSpeaker = replaceCharacterDefinitionInPlace(formal, {
      shotId, layerId, targetCharacterId: actor.id, migrateDialogues: true,
    }).project;
    expect(identicalSpeaker.shots[0]!.dialogues[0]?.voiceProfileId).toBe(alternateSourceVoice);
    await projects.save(root, formal);
    const disk = await readFile(path.join(root, 'project.json'), 'utf8');
    editor.open(root, (await projects.openReadOnly(root)).project);
    const before = editor.getSnapshot()!;
    const sessionId = randomUUID(), session = { sessionId, projectId: formal.id, instanceId: editor.getProjectInstanceId() };
    let shown: Project | undefined;
    const run = (action: unknown) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId,
      command: { name: 'rehearsal', session, action },
    }), candidate => { shown = candidate; return true; });
    const baseInput = { shotId, actorLayerId: layerId, stylePreference: '西装', dialogueId,
      requiredBeats: [
        { kind: 'table-slam', startMs: 0, contactMs: frameTimeMs(4), endMs: frameTimeMs(8), target: { layerId: tableId, markId: mark } },
        { kind: 'kneel', startMs: frameTimeMs(9), contactMs: frameTimeMs(13), endMs: frameTimeMs(17), target: { layerId: tableId, markId: floor } },
      ],
      candidates: [{ characterId: a, try: [
        { kind: 'table-slam', actionId: actionHand, partId: hand, pointConfirmed: true }, { kind: 'kneel', actionId: actionKnee, partId: knee, pointConfirmed: true },
      ] }, { characterId: b, try: [] }],
    };
    {
      const setId = randomUUID();
      const choices = [{ id: a, characterId: a, action: { actionId: actionHand, startMs: 0, endMs: frameTimeMs(8) } },
        { id: b, characterId: b }];
      const registration = run({ kind: 'start-batch', planId: setId, expectedRevision: before.revision,
        goal: '批准演员的百版方案', shotIds: [shotId],
        grid: { version: 1, labelPrefix: '选角', sampling: { kind: 'random', count: 100, seed: 17 }, axes: [
          { kind: 'casting-role', label: '演员', shotId, layerId, values: [a, b], choices },
          { kind: 'layer-root-key', label: '道具偏移', shotId, layerId: cupId, timeMs: 0,
            property: 'transform.offsetX', values: Array.from({ length: 50 }, (_, i) => i + 1) },
        ] } });
      expect(registration, JSON.stringify(registration)).toMatchObject({ ok: true, data: { total: 100 } });
      const getRow = (number: number) => {
        const page = run({ kind: 'batch-status', setId, offset: number - 1, limit: 1 });
        if (!page.ok) throw Error(page.message);
        return (page.data.rows as { id: string; gridRow: { number: number }; producerVersion?: string }[])[0]!;
      };
      const selectedRows = [1, 50, 100].map(getRow);
      const prepared = run({ kind: 'batch-advance', setId, expectedRevision: before.revision,
        candidateIds: selectedRows.map(row => row.id) });
      expect(prepared, JSON.stringify(prepared)).toMatchObject({ ok: true, data: { ready: 3 } });
      for (const number of [1, 50, 100]) {
        const item = getRow(number);
        expect(item.producerVersion).toMatch(/^[a-f0-9]{64}$/);
        expect(run({ kind: 'release', setId, candidateId: item.id })).toMatchObject({ ok: true });
        const rebuilt = run({ kind: 'batch-rebuild', setId, expectedRevision: before.revision,
          expectedBaseline: registration.ok && registration.data.baselineDigest, number });
        expect(rebuilt, JSON.stringify(rebuilt)).toMatchObject({ ok: true, data: { rows: [expect.objectContaining({
          status: 'ready', gridRow: item.gridRow, producerVersion: item.producerVersion,
        })] } });
        expect(getRow(number).id).not.toBe(item.id);
      }
      const failedSet = randomUUID(), missingRecipe = randomUUID();
      expect(run({ kind: 'start-batch', planId: failedSet, expectedRevision: before.revision,
        goal: '一个不可用配方不能阻断独立演员', shotIds: [shotId],
        grid: { version: 1, labelPrefix: '隔离', axes: [
          { kind: 'casting-role', label: '演员', shotId, layerId, values: [missingRecipe, b],
            choices: [{ id: missingRecipe, characterId: a, action: { actionId: randomUUID(), startMs: 0, endMs: frameTimeMs(8) } },
              { id: b, characterId: b }] },
        ] } })).toMatchObject({ ok: true });
      const failurePage = run({ kind: 'batch-status', setId: failedSet, limit: 2 });
      if (!failurePage.ok) throw Error(failurePage.message);
      const failureRows = failurePage.data.rows as { id: string }[];
      expect(run({ kind: 'batch-advance', setId: failedSet, expectedRevision: before.revision,
        candidateIds: failureRows.map(row => row.id) })).toMatchObject({ ok: true, data: { ready: 1, failed: 1 } });
      expect(run({ kind: 'preview', setId: failedSet, candidateId: failureRows[1]!.id, shotId }))
        .toMatchObject({ ok: true, data: { status: 'previewed' } });
      run({ kind: 'release', setId: failedSet });
      expect(editor.getSnapshot()).toBe(before);
      run({ kind: 'release', setId });
    }
    const receipt = run({ kind: 'casting-audition', expectedRevision: before.revision, input: baseInput });
    if (!receipt.ok) throw new Error(receipt.message);
    if ((receipt.data.audition as { unavailable?: string }[]).some(row => row.unavailable)) throw new Error(JSON.stringify(receipt.data.audition));
    expect(receipt.data).toMatchObject({ readOnly: true, artisticApproval: false, stylePreference: '西装',
      context: { dialogue: { audioClipIds: [clip], status: 'not-tried' } },
      audition: [
        { characterId: a, evidence: [{ kind: 'table-slam', status: 'supported' }, { kind: 'kneel', status: 'supported' }] },
        { characterId: b, evidence: [{ status: 'not-tried' }, { status: 'not-tried' }] },
      ],
    });
    const choices = receipt.data.candidates as { id: string }[];
    expect(choices).toHaveLength(3);
    const setId = receipt.data.setId;
    expect(run({ kind: 'preview', setId, candidateId: choices[1]!.id, shotId })).toMatchObject({ ok: true, data: { status: 'previewed' } });
    expect(shown?.shots[0]!.audioClips).toEqual(before.project.shots[0]!.audioClips);
    const audio = new AssetPreviewAudioService({ getCurrentProjectSnapshot: () => editor.getSnapshot() });
    const sameRecording = await audio.readFromValidatedProject(shown!, { projectRoot: root, assetId: voice, sha256 });
    expect(sameRecording.ok && Buffer.from(sameRecording.bytes).equals(recording)).toBe(true);
    expect(shown?.shots[0]!.dialogues[0]).toMatchObject({ audioClipId: clip, speakerLayerId: layerId,
      characterId: a, voiceProfileId: voiceA, text: '发生什么了？' });
    expect(shown?.shots[0]!.layers.find(row => row.id === layerId)?.source).toMatchObject({ characterId: a });
    expect(shown?.shots[0]!.layers.filter(row => row.id !== layerId)).toEqual(before.project.shots[0]!.layers.filter(row => row.id !== layerId));
    expect(run({ kind: 'preview', setId, candidateId: choices[2]!.id, shotId })).toMatchObject({ ok: true });
    expect(shown?.shots[0]!.layers.find(row => row.id === layerId)?.source).toMatchObject({ characterId: b });
    expect(run({ kind: 'observe', setId, shotId, jobId: randomUUID(), expectedRevision: before.revision,
      candidateIds: choices.map(row => row.id), samples: { kind: 'times', timesMs: [frameTimeMs(4), frameTimeMs(13)] } })).toMatchObject({ ok: true });
    expect(run({ kind: 'confirm', setId, candidateId: choices[1]!.id, expectedRevision: before.revision })).toMatchObject({ ok: false });
    expect(editor.getSnapshot()).toBe(before);
    expect(await readFile(path.join(root, 'project.json'), 'utf8')).toBe(disk);
    const glued = run({ kind: 'casting-audition', expectedRevision: before.revision, input: { ...baseInput,
      table: { backgroundLayerId: scene.backgroundLayerId, propName: '桌子' },
      requiredBeats: [{ ...baseInput.requiredBeats[0], target: undefined }],
      candidates: [{ ...baseInput.candidates[0], try: [baseInput.candidates[0]!.try[0]] }],
    } });
    expect(glued).toMatchObject({ ok: true, data: {
      context: { table: { status: 'needs-alternative', options: expect.any(Array) } },
      audition: [{ evidence: [{ status: 'needs-alternative' }] }],
    } });
    const closedLoop = { ...baseInput, candidates: [{ ...baseInput.candidates[0], try: [
      { ...baseInput.candidates[0]!.try[0], pointConfirmed: undefined },
    ] }] };
    expect(run({ kind: 'casting-audition', expectedRevision: before.revision, input: closedLoop })).toMatchObject({
      ok: true, data: { audition: [{ evidence: [{ status: 'not-tried' }, { status: 'not-tried' }] }] },
    });
    expect(run({ kind: 'casting-audition', expectedRevision: before.revision, input: { ...baseInput, requiredBeats: [
      { ...baseInput.requiredBeats[0], target: { layerId: tableId, markId: floor } }, baseInput.requiredBeats[1],
    ] } })).toMatchObject({ ok: true, data: { audition: [{ evidence: [{ status: 'missing' }, { status: 'supported' }] }, {}] } });
    const readChanged = () => run({ kind: 'casting-audition', expectedRevision: editor.getSnapshot()!.revision, input: baseInput });
    const mapPropLayers = (transform: (layer: typeof scene.layers[number]) => typeof scene.layers[number]) =>
      (project: Project) => ({ ...project, shots: project.shots.map(shot => ({ ...shot, layers: shot.layers.map(transform) })) });
    editor.editProject(mapPropLayers(layer => layer.id === tableId ? { ...layer, depth: 1 } : layer), '试镜不同深度');
    expect(readChanged()).toMatchObject({ ok: true, data: { audition: [
      { evidence: [{ status: 'missing' }, { status: 'missing' }] }, { evidence: [{ status: 'not-tried' }, { status: 'not-tried' }] },
    ] } });
    editor.editProject(mapPropLayers(layer => layer.id === cupId ? { ...layer, x: 0, y: 0, scaleX: 1, scaleY: 1, rotationDeg: 0, flipX: false }
      : layer.id === tableId ? { ...layer, depth: 0, parentLayerId: cupId, parentAttachment: {
        target: { kind: 'character-part', partId: 'missing-parent-attachment' },
        ownerLocalFallback: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
      } } : layer), '试镜降级的父级附件');
    const fallbackScene = editor.getSnapshot()!.project;
    expect(evaluateShotAtTime(fallbackScene.shots[0]!, frameTimeMs(4), fallbackScene).layers
      .find(row => row.id === tableId)?.parentAttachmentFallback).toBe(true);
    expect(readChanged()).toMatchObject({ ok: true, data: { audition: [{ evidence: [{ status: 'missing' }, { status: 'missing' }] }, {}] } });

  } finally { editor.clear(); await rm(dir, { recursive: true, force: true }); }
});
