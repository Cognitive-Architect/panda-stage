import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { evaluateShotAtTime, LayerService, ProjectSchema, type Project } from '../../src/domain';
import { inspectPreviewAudioAsset } from '../../src/domain/audio-contract';
import { planCharacterAppearance } from '../../src/domain/services/CharacterAppearanceService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { executeCharacterAppearanceAutomation } from '../../src/renderer/shell/characterAppearanceAutomation';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { handoffFixture } from '../helpers/propHandoffFixture';
import { IDS } from '../unit/domain/testProject';

it('keeps whole-image entry independent of an incomplete elbow and requires authored grip inputs on a rigged neighbor', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-actor-performance-'));
  const root = path.join(dir, '同场三种结构.pandastage');
  try {
    const service = new ProjectService();
    const { project: created } = await service.create(root, { name: '同场三种结构' });
    const { project, shotId, input } = handoffFixture();
    const shot = (p: Project) => p.shots.find(item => item.id === shotId)!;
    const rigLayer = shot(project).layers.find(item => item.id === input.first.actorId)!;
    if (rigLayer.source.kind !== 'character') throw new Error('fixture not a character');
    const rigId = rigLayer.source.characterId;
    const rig = project.characters.find(item => item.id === rigId);
    if (rig?.mode !== 'adaptive-parts') throw new Error('fixture not a rig');
    const hand = rig.bones!.find(bone => bone.id === input.first.handId)!;
    const elbow = rig.bones!.find(bone => bone.id === hand.parentBoneId)!;
    const voice = project.voiceProfiles.find(item => item.id === rig.defaultVoiceProfileId)!;
    const partialId = randomUUID(), partialVoiceId = randomUUID();
    const partial = { ...rig, id: partialId, defaultVoiceProfileId: partialVoiceId, name: '缺肘配角', bones: rig.bones!.filter(bone => bone !== elbow)
      .map(bone => bone === hand ? { ...bone, parentBoneId: elbow.parentBoneId, restLocal: { x: hand.restLocal.x + elbow.restLocal.x, y: hand.restLocal.y + elbow.restLocal.y, rotationDeg: 0 } } : bone) };
    const place = new LayerService().createFromAdaptiveCharacter(ProjectSchema.parse({
      ...project, id: created.id, characters: [...project.characters, partial],
      voiceProfiles: [...project.voiceProfiles, { ...voice, id: partialVoiceId, characterId: partialId }],
    }), shotId, partial.id, { x: 1200, y: 620 });
    editor.open(root, ProjectSchema.parse({ ...place.project, shots: place.project.shots.map(row => row.id === shotId ?
      { ...row, layers: row.layers.map(layer => layer.id === place.layer.id ? { ...layer, name: rigLayer.name } : layer) } : row) }));
    const sessionId = randomUUID();
    const current = () => editor.getSnapshot()!.project;
    let preview: Project | undefined;
    const execute = (command: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId, command,
    }), candidate => { preview = candidate; return true; });
    const grip = { propLayerId: input.propId, handBoneId: hand.id, markId: input.first.markId };
    const query = (layerId: string, requestedGrip: object | undefined = grip) => execute({ name: 'query',
      target: { kind: 'actor-performance', shotId, layerId, timeMs: 0, grip: requestedGrip } });
    const before = editor.getSnapshot();
    expect(query(IDS.layerChar)).toMatchObject({ ok: true, data: {
      authoredMode: 'single-image', effectiveMode: 'single-image', structure: { boneCount: 0, hands: [] },
      entrance: { status: 'preview-required', presetIds: ['enter-left', 'enter-right'] },
      grip: { status: 'blocked', reasons: ['hand-not-mapped'], contactVerified: false },
    } });
    expect(query(place.layer.id)).toMatchObject({ ok: true, data: { effectiveMode: 'adaptive-parts',
      structure: { boneCount: 3, hands: [{ boneId: hand.id, chain: 'incomplete' }] },
      grip: { status: 'blocked', reasons: ['hand-chain-incomplete'], contactVerified: false },
    } });
    expect(query(rigLayer.id, { propLayerId: input.propId, handBoneId: hand.id })).toMatchObject({ ok: true, data: {
      structure: { boneCount: 4, hands: [{ boneId: hand.id, chain: 'structurally-solvable' }] },
      grip: { status: 'blocked', reasons: ['grip-mark-required'], contactVerified: false },
    } });
    expect(query(rigLayer.id)).toMatchObject({ ok: true, data: { grip: { status: 'preview-required', reasons: [], contactVerified: false } } });
    expect(query(IDS.layerChar)).toMatchObject({ ok: true, data: {
      rehearsalPlan: { status: 'preview-required', shotIds: [shotId], variants: [
        { label: '左侧入场', operations: [{ name: 'preset.apply', layerId: IDS.layerChar, presetId: 'enter-left' }] },
        { label: '右侧入场', operations: [{ name: 'preset.apply', layerId: IDS.layerChar, presetId: 'enter-right' }] },
      ] },
    } });
    expect(query(place.layer.id)).toMatchObject({ ok: true, data: { materialFallback: { contact: 'blocked', reason: 'hand-chain-incomplete' } } });
    const capabilities = (subject: object) => execute({ name: 'query',
      target: { kind: 'instance-capabilities', shotId, timeMs: 0, subject } });
    expect(capabilities({ kind: 'selection', layerIds: [place.layer.id, rigLayer.id, input.propId] })).toMatchObject({ ok: true, data: {
      results: [
        { layerId: place.layer.id, name: rigLayer.name, actor: { structure: { boneCount: 3 } } },
        { layerId: rigLayer.id, name: rigLayer.name, actor: { structure: { boneCount: 4 } } },
        { layerId: input.propId, gripMarks: expect.arrayContaining([expect.objectContaining({ id: input.first.markId })]), contactVerified: false },
      ],
    } });
    expect(capabilities({ kind: 'camera' })).toMatchObject({ ok: true, data: { next: 'camera-preset-plan' } });
    expect(capabilities({ kind: 'audio', clipId: randomUUID() })).toMatchObject({ ok: false, code: 'NOT_FOUND' });

    expect(editor.getSnapshot()).toBe(before);
    expect(editor.history.getSnapshot().undoCount).toBe(0);

    const projection = query(IDS.layerChar);
    if (!projection.ok) throw new Error(projection.message);
    const plan = projection.data.rehearsalPlan as { goal: string; shotIds: string[]; variants: { label: string; operations: object[] }[] };
    const rehearsal = (action: object) => execute({ name: 'rehearsal', action,
      session: { sessionId, projectId: created.id, instanceId: editor.getProjectInstanceId() } });
    const started = rehearsal({ kind: 'start', expectedRevision: before!.revision, goal: plan.goal, shotIds: plan.shotIds,
      variants: plan.variants.map(({ label, operations }) => ({ label, operations })) });
    if (!started.ok) throw new Error(started.message);
    const setId = started.data.setId as string;
    const [left, right] = started.data.candidates as { id: string }[];
    const x = (p: Project, timeMs: number) => evaluateShotAtTime(shot(p), timeMs, p).layers.find(item => item.id === IDS.layerChar)!.x;
    expect(rehearsal({ kind: 'preview', setId, candidateId: left!.id, shotId })).toMatchObject({ ok: true });
    expect(x(preview!, 0)).toBeLessThan(x(preview!, 500));
    expect(rehearsal({ kind: 'preview', setId, candidateId: right!.id, shotId })).toMatchObject({ ok: true });
    expect(x(preview!, 0)).toBeGreaterThan(x(preview!, 500));
    expect(editor.getSnapshot()).toBe(before);
    expect(rehearsal({ kind: 'confirm', setId, candidateId: right!.id, expectedRevision: before!.revision })).toMatchObject({ ok: true, data: { changed: true } });
    expect(x(current(), 0)).toBeGreaterThan(x(current(), 500));
    expect(query(IDS.layerChar)).toMatchObject({ ok: true, data: { rehearsalPlan: { status: 'blocked', reason: 'preserve-authored-motion-or-dependency' } } });
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true);
    expect(current()).toEqual(before!.project);
    expect(editor.redo()).toBe(true);
    rehearsal({ kind: 'release', setId });
    await service.save(root, current());
    editor.clear();
    const saved = (await service.openReadOnly(root)).project;
    expect(x(saved, 0)).toBeGreaterThan(x(saved, 500));
    expect(shot(saved).layers.find(item => item.id === rigLayer.id)).toEqual(rigLayer);
    expect(shot(saved).layers.find(item => item.id === place.layer.id)).toEqual({ ...place.layer, name: rigLayer.name });
    expect(saved.characters).toEqual(place.project.characters);

    // Explicit joint supplement, no borrowed art or shared definition mutation.
    editor.open(root, saved);
    const jointSelection = { characterId: partialId, rigDonorId: rigId, choices: [],
      scope: { kind: 'instance', shotId, layerId: place.layer.id }, rigSupplement: { partIds: [], jointIds: [elbow.id] } };
    const appearance = (name: 'character.appearance.plan' | 'character.appearance.apply', input: object) =>
      executeCharacterAppearanceAutomation(DesktopAutomationRendererRequestSchema.parse({ appVersion: 'test', requestId: randomUUID(),
        deadlineMs: Date.now() + 5000, sessionId, command: { name,
          session: { sessionId, projectId: created.id, instanceId: editor.getProjectInstanceId() },
          ...(name.endsWith('.apply') && { expectedRevision: editor.getSnapshot()!.revision }), ...input } }), () => true);
    const initial = editor.getSnapshot();
    expect(await appearance('character.appearance.plan', jointSelection)).toMatchObject({ ok: true, data: { changed: false, affectedLayers: 1 } });
    expect(editor.getSnapshot()).toBe(initial);
    expect(await appearance('character.appearance.apply', { ...jointSelection, rigSupplement: { partIds: [], jointIds: [hand.id] } })).toMatchObject({ ok: false });
    expect(editor.getSnapshot()).toBe(initial);
    expect(await appearance('character.appearance.apply', jointSelection)).toMatchObject({ ok: true, data: { changed: true } });
    expect(query(place.layer.id)).toMatchObject({ ok: true, data: { structure: { boneCount: 4, hands: [{ chain: 'structurally-solvable' }] },
      grip: { status: 'preview-required', contactVerified: false } } });
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true);
    expect(query(place.layer.id)).toMatchObject({ ok: true, data: { structure: { boneCount: 3 } } });
    expect(editor.redo()).toBe(true);
    await service.save(root, current());
    editor.clear(); editor.open(root, (await service.openReadOnly(root)).project);
    expect(query(place.layer.id)).toMatchObject({ ok: true, data: { structure: { boneCount: 4 } } });
    expect(await appearance('character.appearance.apply', { characterId: partialId, choices: [], scope: jointSelection.scope, rigAppearance: 'restore' })).toMatchObject({ ok: true });
    expect(query(place.layer.id)).toMatchObject({ ok: true, data: { structure: { boneCount: 3 } } });
    expect(current().characters).toEqual(saved.characters);
    expect(shot(current()).layers.find(item => item.id === rigLayer.id)).toEqual(rigLayer);
    expect(shot(current()).layers.find(item => item.id === IDS.layerChar)).toEqual(shot(saved).layers.find(item => item.id === IDS.layerChar));

    // The same authored rig behaves like a whole image only on the instance
    // whose formal appearance plan parked it. Its same-definition peer still has a viable hand.
    const flatBytes = encodeRgbaPng({ width: 32, height: 32, data: new Uint8Array(32 * 32 * 4).fill(255) });
    const assetId = randomUUID(), relativePath = 'alternate.png';
    await writeFile(path.join(root, relativePath), flatBytes);
    const withAlternate = ProjectSchema.parse({ ...saved, assets: [...saved.assets, {
      id: assetId, kind: 'image', name: '整图备选', relativePath, mimeType: 'image/png', width: 32, height: 32,
      sha256: createHash('sha256').update(flatBytes).digest('hex'), usage: 'uncategorized', keywords: [],
    }] });
    const alternate = planCharacterAppearance(withAlternate, { characterId: rigId, rigAppearance: 'whole',
      scope: { kind: 'instance', shotId, layerId: rigLayer.id }, choices: [{ slot: { kind: 'whole' }, assetId }] });
    editor.open(root, alternate.project);
    expect(query(rigLayer.id)).toMatchObject({ ok: true, data: {
      authoredMode: 'adaptive-parts', effectiveMode: 'single-image', structure: { boneCount: 0, hands: [] },
      grip: { status: 'blocked', reasons: ['hand-not-mapped'], contactVerified: false },
    } });
    expect(query(input.second.actorId)).toMatchObject({ ok: true, data: {
      authoredMode: 'adaptive-parts', effectiveMode: 'adaptive-parts',
      grip: { status: 'preview-required', contactVerified: false },
    } });
  } finally {
    editor.clear();
    await rm(dir, { recursive: true, force: true });
  }
});


it('projects native audio audition prerequisites without claiming bytes or audibility', () => {
  const { project, shotId } = handoffFixture();
  const id = randomUUID(), clipId = randomUUID(), sessionId = randomUUID();
  const asset = { id, kind: 'audio' as const, name: '测试提示音', relativePath: 'assets/test.wav',
    mimeType: 'audio/wav', sha256: 'c'.repeat(64), durationMs: 1000 };
  const clip = { id: clipId, assetId: id, name: '测试提示音', role: 'sfx' as const, startMs: 0, endMs: 500, offsetMs: 0, volume: 1 };
  const query = (changes: Partial<typeof asset>, clipChanges: Partial<typeof clip> & { muted?: true } = {}, timeMs = 0) => {
    const fixture = ProjectSchema.parse({ ...project, assets: [...project.assets, { ...asset, ...changes }],
      shots: project.shots.map(shot => shot.id === shotId ? { ...shot, audioClips: [{ ...clip, ...clipChanges }] } : shot) });
    editor.open('/instance-audio', fixture);
    return executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({ sessionId, requestId: randomUUID(),
      appVersion: 'test', deadlineMs: Date.now() + 5000, command: { name: 'query',
        target: { kind: 'instance-capabilities', shotId, timeMs, subject: { kind: 'audio', clipId } } } }), () => false);
  };
  try {
    expect(query({})).toMatchObject({ ok: true, data: { status: 'preview-required', active: true,
      reason: null, next: 'audition-native-clip', bytesVerified: false } });
    for (const [change, reason] of [
      [{ sha256: undefined }, 'audio-hash-required'],
      [{ mimeType: 'audio/ogg' }, 'audio-format-not-supported'],
    ] as const) expect(query(change)).toMatchObject({ ok: true, data: { status: 'blocked', active: true, reason, bytesVerified: false } });
    // Current Project validation does not permit a placed clip without duration.
    expect(() => query({ durationMs: undefined })).toThrow('until its duration metadata is available');
    expect(inspectPreviewAudioAsset({ ...asset, durationMs: undefined })).toMatchObject({ ok: false, reason: 'audio-duration-required' });
    expect(query({}, { muted: true })).toMatchObject({ ok: true, data: { status: 'blocked', active: true, reason: 'audio-muted', bytesVerified: false } });
    expect(query({}, { volume: 0 })).toMatchObject({ ok: true, data: { status: 'blocked', active: true, reason: 'audio-zero-volume', bytesVerified: false } });
    expect(query({}, {}, 500)).toMatchObject({ ok: true, data: { status: 'blocked', active: false, reason: 'audio-outside-range', bytesVerified: false } });
  } finally { editor.clear(); }
});
