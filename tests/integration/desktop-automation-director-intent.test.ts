import { randomUUID, createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { ProjectSchema, type Project } from '../../src/domain';
import { evaluateShotAtTime } from '../../src/domain/evaluate-shot-at-time';
import { resolveLayerAttachmentLocalMatrix } from '../../src/domain/layer-attachment';
import { planDirectorIntentTrials } from '../../src/domain/services/DirectorIntentRehearsal';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema, DesktopAutomationSocketCommandSchema } from '../../src/shared/desktop-automation-api';
import { IntentRehearsalStart, DirectorIntentLabels } from '../../src/shared/director-intent-rehearsal-api';
import { adaptiveCharacterOf, buildBoneFixture } from '../helpers/boneTreeFixtures';

it('keeps real recording and camera, renders anonymous silent previews, requires blind notes, then adopts only an editable timing candidate', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-director-intent-'));
  const root = path.join(folder, 'dining.pandastage');
  try {
    const projects = new ProjectService();
    const created = await projects.create(root, { name: '你先吃' });
    const { project, shotId, layerId, characterId, partIds } = buildBoneFixture();
    const actor = adaptiveCharacterOf(project, characterId);
    const [actionId, quietId, eventId, laterId, microId, lineId, clipId, assetId, siblingId, propAlternative] =
      Array.from({ length: 10 }, () => randomUUID()) as [string, string, string, string, string, string, string, string, string, string];
    const recording = Buffer.alloc(44 + 32000);
    recording.write('RIFF'); recording.writeUInt32LE(recording.length - 8, 4); recording.write('WAVEfmt ', 8);
    recording.writeUInt32LE(16, 16); recording.writeUInt16LE(1, 20); recording.writeUInt16LE(1, 22);
    recording.writeUInt32LE(8000, 24); recording.writeUInt32LE(16000, 28); recording.writeUInt16LE(2, 32);
    recording.writeUInt16LE(16, 34); recording.write('data', 36); recording.writeUInt32LE(32000, 40); recording.writeInt16LE(123, 44);
    const digest = createHash('sha256').update(recording).digest('hex');
    await writeFile(path.join(root, 'assets/fixed.wav'), recording);
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aGapAAAAASUVORK5CYII=', 'base64');
    const pngHash = createHash('sha256').update(png).digest('hex');
    const images = project.assets.map(asset => ({ ...asset, relativePath: `assets/${asset.id}.png`, sha256: pngHash }));
    for (const item of [...images, { relativePath: 'assets/alternate.png' }]) await writeFile(path.join(root, item.relativePath), png);
    const shot = project.shots[0]!;
    const fixedExpression = shot.layers.find(row => row.source.kind === 'character' && row.id !== layerId)!;
    const prop = shot.layers.find(row => row.source.kind === 'asset' && row.id !== shot.backgroundLayerId)!;
    const action = (id: string, amount: number) => ({ id, name: '手部动作 ' + amount, kind: 'layered', tracks: [
      { partId: partIds[0], property: 'transform.offsetX', keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' },
        { timeMs: 83, value: amount, interpolationToNext: 'linear' }] },
    ] });
    const formal = ProjectSchema.parse({ ...project, id: created.project.id,
      characters: project.characters.map(row => row.id === actor.id ? { ...actor, actions: [action(actionId, 45), action(quietId, 14)] } : row),
      assets: [...images, { ...images[0], id: propAlternative, usage: 'prop', relativePath: 'assets/alternate.png' }, {
        id: assetId, name: '原声', kind: 'audio', relativePath: 'assets/fixed.wav', mimeType: 'audio/wav', durationMs: 2000, sha256: digest,
      }],
      shots: [{ ...shot, name: '固定机位', durationMs: 4500,
        timelineEvents: [
          { id: siblingId, type: 'move', layerId: fixedExpression.id, startMs: 100, endMs: 4200, from: { x: 0, y: 0 }, to: { x: 30, y: 0 }, easing: 'linear' },
          { id: microId, type: 'character-action', layerId, actionId: quietId, startMs: 100, endMs: 400 },
          { id: eventId, type: 'character-action', layerId, actionId, startMs: 450, endMs: 700 },
          { id: laterId, type: 'character-action', layerId, actionId, startMs: 3800, endMs: 4150 },
        ],
        dialogues: [{ id: lineId, speakerLayerId: layerId, characterId: actor.id, voiceProfileId: actor.defaultVoiceProfileId,
          subtitleStyleId: project.subtitleStyles[0]!.id, text: '你说什么？', startMs: 0, endMs: 2000, audioClipId: clipId }],
        audioClips: [{ id: clipId, assetId, name: '固定原声', startMs: 0, endMs: 2000, offsetMs: 0, role: 'dialogue', volume: 1 }],
      }],
    });
    await projects.save(root, formal);
    const saved = (await projects.openReadOnly(root)).project;
    editor.open(root, saved);
    const session = { sessionId: randomUUID(), projectId: saved.id, instanceId: editor.getProjectInstanceId() };
    const original = editor.getSnapshot()!;
    let preview: Project | undefined;
    function run(action: object) {
      const command = DesktopAutomationSocketCommandSchema.parse({ name: 'rehearsal', session, action });
      return executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
        appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId: session.sessionId, command,
      }), value => { preview = value; return true; });
    }
    const base = { kind: 'intent-start', expectedRevision: original.revision, shotId, dialogueId: lineId, eventId };
    const beat = { layerId, purpose: '装作礼让', concealment: '假装没看见点心', revealMs: 460,
      curve: [{ timeMs: 450, mood: 'suspicion', intensity: 1 }, { timeMs: 540, mood: 'comedy', intensity: 0.7 }] };
    const five = Object.keys(DirectorIntentLabels).map((intent, index) => ({ intent, beat: { ...beat, purpose: '真实目的 ' + intent },
      actionId: index % 2 ? quietId : actionId,
      ...(index === 1 ? { micro: { kind: 'slower', eventId: microId, playbackRate: 0.5 } } :
        index === 2 ? { micro: { kind: 'still', eventId: microId } } :
          index === 3 ? { micro: { kind: 'prop', layerId: prop.id, assetId: propAlternative } } :
            index === 4 ? { delayMs: 200 } : {}),
    }));
    const direct = IntentRehearsalStart.parse({ ...base, plan: { kind: 'intent', variants: five }, borrow: [{ startMs: 700, endMs: 1000 }] });
    const marker = { shotId, layerId, eventId, startMarkerId: randomUUID(), endMarkerId: randomUUID() };
    const phase = { stage: 'heel' as const, source: marker, sourceActionId: actionId, sourceActionHash: digest,
      installedPolicyHash: digest, targetChannelsHash: digest, target: marker,
      originalStart: { markerId: marker.startMarkerId, timeMs: 0, frame: 0, sourceTimeMs: 0, version: digest },
      originalEnd: { markerId: marker.endMarkerId, timeMs: 83, frame: 2, sourceTimeMs: 83, version: digest },
      targetStartMs: 450, targetEndMs: 700, sourceStartMs: 0, sourceEndMs: 83, playbackRate: 1, partIds: [partIds[0]!], boneIds: [] };
    const phaseProject = { ...saved, shots: saved.shots.map(shotRow => ({ ...shotRow, timelineEvents: shotRow.timelineEvents.map(row =>
      row.type === 'character-action' && row.id === eventId ? { ...row, referencePhase: phase } : row) })) };
    const noteOnly = IntentRehearsalStart.parse({ ...base, plan: { kind: 'intent', variants: five.map(row => ({ intent: row.intent, beat: row.beat })) } });
    const annotated = planDirectorIntentTrials(phaseProject, noteOnly);
    for (const row of annotated.trials) expect(row.project.shots[0]!.timelineEvents.find(item => item.id === eventId))
      .toEqual(phaseProject.shots[0]!.timelineEvents.find(item => item.id === eventId));
    expect(() => planDirectorIntentTrials(phaseProject, direct)).toThrow('参考阶段证据');
    expect(() => planDirectorIntentTrials(phaseProject, IntentRehearsalStart.parse({ ...base, plan: { kind: 'wait', beat },
      borrow: [{ startMs: 700, endMs: 1400 }] }))).toThrow('参考阶段');
    const trial = planDirectorIntentTrials(saved, direct);
    expect(trial.trials.map(row => row.title)).toEqual(Object.values(DirectorIntentLabels));
    expect(trial.trials[1]!.project.shots[0]!.timelineEvents.find(row => row.id === microId)).toMatchObject({ playbackRate: 0.5 });
    expect(trial.trials[2]!.project.shots[0]!.timelineEvents.find(row => row.id === microId)).toMatchObject({ weight: 0 });
    expect(trial.trials[3]!.project.shots[0]!.layers.find(row => row.id === prop.id)).toMatchObject({ source: { assetId: propAlternative } });
    for (const row of trial.trials) {
      const candidate = row.project.shots[0]!;
      expect(candidate.audioClips).toEqual(saved.shots[0]!.audioClips);
      expect(candidate.dialogues).toEqual(saved.shots[0]!.dialogues);
      expect(candidate.camera).toEqual(saved.shots[0]!.camera);
      expect(candidate.timelineEvents.find(item => item.id === siblingId)).toEqual(saved.shots[0]!.timelineEvents.find(item => item.id === siblingId));
    }
    const started = run({ ...base, plan: { kind: 'wait', beat }, borrow: [{ startMs: 700, endMs: 1400 }] });
    if (!started.ok) throw new Error(started.message);
    const { setId } = started.data;
    const choices = started.data.candidates as { id: string; label: string }[];
    expect(choices.map(row => row.label)).toEqual(['盲看 1', '盲看 2']);
    expect(JSON.stringify(started.data)).not.toMatch(/礼让|点心|0\.2 秒|0\.5 秒/u);
    expect(run({ kind: 'compare', setId, candidateIds: [choices[0]!.id] }).ok).toBe(false);
    expect(run({ kind: 'intent-reveal', setId, expectedRevision: original.revision }).ok).toBe(false);
    expect(run({ kind: 'intent-note', setId, candidateId: choices[0]!.id, expectedRevision: original.revision, saw: '装', unclear: '停顿' }).ok).toBe(false);
    expect(run({ kind: 'preview', setId, candidateId: choices[0]!.id, shotId,
      auditLocation: { revision: original.revision + 1, timeMs: 450, layerIds: [layerId] } }))
      .toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    expect(preview).toBeUndefined();
    expect(run({ kind: 'intent-note', setId, candidateId: choices[0]!.id, expectedRevision: original.revision,
      saw: '装', unclear: '停顿' })).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    for (const choice of choices) {
      expect(run({ kind: 'preview', setId, candidateId: choice.id, shotId })).toMatchObject({ ok: true, data: { silent: true, subtitlesHidden: true } });
      expect(preview?.shots[0]!.audioClips[0]?.volume).toBe(0);
      expect(preview?.shots[0]!.dialogues[0]).toMatchObject({ subtitleHidden: true, audioClipId: clipId });
      expect(preview?.shots[0]!.camera).toEqual(saved.shots[0]!.camera);
      expect(run({ kind: 'intent-note', setId, candidateId: choice.id, expectedRevision: original.revision, saw: '哥哥装作礼让', unclear: '手伸出去的前一拍' }).ok).toBe(true);
    }
    const revealed = run({ kind: 'intent-reveal', setId, expectedRevision: original.revision });
    expect(revealed).toMatchObject({ ok: true, data: { unavailableWaitsMs: [1000, 2000, 3000], directorChoiceRequired: true } });
    if (!revealed.ok) throw new Error(revealed.message);
    expect(run({ kind: 'derive', setId, candidateId: choices[0]!.id, variant: { label: '未盲看版',
      operations: [{ name: 'shot.rename', shotId, title: '未盲看' }] } }).ok).toBe(false);
    expect(run({ kind: 'combine', setId, label: '未盲看合版',
      picks: [{ candidateId: choices[0]!.id, scope: { shotIds: [shotId] } }] }).ok).toBe(false);
    expect(run({ kind: 'extract-motion', setId, candidateId: choices[0]!.id, expectedRevision: original.revision,
      title: '未复审提取', shotId, layerId, startMs: 0, endMs: 2000 }).ok).toBe(false);
    expect(run({ kind: 'confirm', setId, candidateId: randomUUID(), expectedRevision: original.revision,
      directorNote: '不能采纳未盲评版本' }).ok).toBe(false);
    const candidate = (revealed.data.candidates as { id: string; label: string }[]).find(row => row.label === '对视 0.5 秒')!;
    expect(run({ kind: 'preview', setId, candidateId: candidate.id, shotId }).ok).toBe(true);
    const viewed = preview!;
    expect(viewed.shots[0]!.audioClips[0]?.volume).toBe(1);
    expect(viewed.shots[0]!.timelineEvents.find(row => row.id === eventId)).toMatchObject({ startMs: 950, endMs: 1200 });
    expect(viewed.shots[0]!.timelineEvents.filter(row => row.id !== eventId)).toEqual(saved.shots[0]!.timelineEvents.filter(row => row.id !== eventId));
    const renderedPlacement = (snapshot: Project) => {
      const owner = snapshot.shots[0]!;
      const evaluated = evaluateShotAtTime(owner, 1033, snapshot).layers.find(row => row.id === layerId)!;
      return resolveLayerAttachmentLocalMatrix(snapshot, owner.layers.find(row => row.id === layerId)!, evaluated,
        { kind: 'character-part', partId: partIds[0]! });
    };
    expect(renderedPlacement(viewed)).not.toEqual(renderedPlacement(saved));
    expect(run({ kind: 'confirm', setId, candidateId: candidate.id, expectedRevision: original.revision }).ok).toBe(false);
    const confirm = run({ kind: 'confirm', setId, candidateId: candidate.id, expectedRevision: original.revision, directorNote: '导演原速选择 0.5 秒' });
    expect(confirm).toMatchObject({ ok: true, data: { status: 'confirmed', changed: true } });
    expect(editor.getSnapshot()?.project.shots[0]!.audioClips).toEqual(saved.shots[0]!.audioClips);
    expect(await readFile(path.join(root, 'assets/fixed.wav'))).toEqual(recording);
    expect((await projects.openReadOnly(root)).project.shots[0]!.timelineEvents.find(row => row.id === eventId)).toMatchObject({ startMs: 450 });
  } finally { await rm(folder, { recursive: true, force: true }); }
});

it('lets an authored second emotion switch visible native expression without shifting the action or audio', async () => {
  const { resolveLayerVisualParts } = await import('../../src/domain/selectors/visualParts');
  const fixture = buildBoneFixture(2);
  const { project, layerId, characterId, partIds, shotId } = fixture;
  const actor = adaptiveCharacterOf(project, characterId);
  const [normal, secondA, secondB, eventId, actionId, lineId, clipId, audioId] = Array.from({ length: 8 }, randomUUID);
  const artwork = project.assets.filter(asset => asset.kind === 'image').slice(0, 3);
  expect(artwork).toHaveLength(3);
  const scene = ProjectSchema.parse({ ...project, assets: [...project.assets, {
    id: audioId, kind: 'audio', name: '固定原声', mimeType: 'audio/wav', relativePath: 'assets/fixed.wav',
    durationMs: 2000, sha256: '9'.repeat(64),
  }], characters: project.characters.map(row => row.id === characterId ? { ...actor,
    defaultExpressionId: normal,
    expressions: [normal, secondA, secondB].map((id, i) => ({ id, name: '情绪 ' + i, assetId: artwork[i]!.id })),
    faceBinding: { targetPartId: partIds[1], replacePartIds: [], anchorRect: { x: 0, y: 0, width: 80, height: 80 },
      placement: { offsetX: 0, offsetY: 0, scale: 1, rotationDeg: 0, flipX: false } },
    actions: [{ id: actionId, name: '同一个身体动作', kind: 'layered', tracks: [{ partId: partIds[0],
      property: 'transform.offsetX', keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' },
        { timeMs: 500, value: 20, interpolationToNext: 'linear' }] }] }],
  } : row), shots: project.shots.map(shot => shot.id !== shotId ? shot : {
    ...shot, layers: shot.layers.map(layer => layer.id === layerId ? { ...layer, source: {
      kind: 'character', characterId, expressionId: normal,
    } } : layer),
    timelineEvents: [{ id: eventId, type: 'character-action', layerId, actionId, startMs: 400, endMs: 800 }],
    dialogues: [{ id: lineId, speakerLayerId: layerId, characterId, voiceProfileId: actor.defaultVoiceProfileId,
      subtitleStyleId: project.subtitleStyles[0]!.id, text: '还是原声', startMs: 0, endMs: 1500, audioClipId: clipId }],
    audioClips: [{ id: clipId, assetId: audioId, name: '原声', role: 'dialogue', startMs: 0, endMs: 1500, offsetMs: 0, volume: 1 }],
  }) });
  const started = IntentRehearsalStart.parse({ kind: 'intent-start', expectedRevision: 0, shotId, dialogueId: lineId, eventId,
    plan: { kind: 'intent', variants: Object.keys(DirectorIntentLabels).map((intent, i) => ({
      intent, beat: { layerId, purpose: '保留前段', concealment: '', revealMs: 440,
        curve: [{ timeMs: 440, mood: intent, intensity: 1 },
          { timeMs: 550, mood: i === 0 ? 'shock' : 'fear', intensity: .6, expressionId: i === 0 ? secondA : secondB }] },
    })) },
  });
  const rendered = (candidate: Project, time: number) => {
    const shot = candidate.shots.find(row => row.id === shotId)!;
    const view = evaluateShotAtTime(shot, time, candidate).layers.find(row => row.id === layerId)!;
    return { expressionId: view.currentExpressionId,
      assets: resolveLayerVisualParts(candidate, shot, view, time).parts.map(part => part.assetId) };
  };
  const two = planDirectorIntentTrials(scene, started).trials.slice(0, 2).map(trial => trial.project);
  expect(rendered(two[0]!, 500)).toEqual(rendered(two[1]!, 500));
  expect(rendered(two[0]!, 625)).toMatchObject({ expressionId: secondA });
  expect(rendered(two[1]!, 625)).toMatchObject({ expressionId: secondB });
  expect(rendered(two[0]!, 625).assets).not.toEqual(rendered(two[1]!, 625).assets);
  expect(rendered(two[0]!, 830)).toEqual(rendered(scene, 830));
  for (const candidate of two) {
    expect(candidate.shots[0]!.timelineEvents.find(row => row.id === eventId)).toEqual(scene.shots[0]!.timelineEvents[0]);
    expect(candidate.shots[0]!.audioClips).toEqual(scene.shots[0]!.audioClips);
    expect(candidate.shots[0]!.camera).toEqual(scene.shots[0]!.camera);
  }
});
