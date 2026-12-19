import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { ProjectSchema, type Project } from '../../src/domain';
import type { CharacterActionEvent } from '../../src/domain/models/timeline-event';
import type { FootContact } from '../../src/domain/models/effectCue';
import type { ReferencePhasePick } from '../../src/domain/models/referencePhase';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { evaluateShotAtTime } from '../../src/domain/evaluate-shot-at-time';
import { duplicateCharacterActionForInstance, resolveCharacterActionInstanceEditForInput, writeCharacterActionInstanceValues } from '../../src/domain/services/CharacterActionCopyService';
import { referencePhaseStillUsable, spliceReferencePhase } from '../../src/domain/services/ReferencePhaseSpliceService';
import { CharacterMotionService } from '../../src/domain/services/CharacterMotionService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { DesktopRehearsalSchema } from '../../src/shared/desktop-automation-api';
import { executeDesktopRehearsal } from '../../src/renderer/shell/desktopAutomationRehearsal';
import { adaptivePartsFixture, adaptivePartsSourceRootTransform } from '../helpers/adaptivePartsFixtures';
import { buildProject, IDS } from '../unit/domain/testProject';

const part = adaptivePartsFixture(IDS.assetChar)[0]!, upper = adaptivePartsFixture(IDS.assetChar)[1]!;
const actionA = randomUUID(), actionB = randomUUID(), actionC = randomUUID();
const mediaB = randomUUID(), mediaC = randomUUID();
const hashB = 'a'.repeat(64), hashC = 'b'.repeat(64);

function fixture(projectId: string) {
  const base = buildProject(), native = base.shots[0]!;
  const shotB = randomUUID(), shotC = randomUUID(), layerB = randomUUID(), layerC = randomUUID();
  const rotation = (partId: string, middle: number, head = 0) => ({
    partId, property: 'transform.rotationDeg' as const,
    keys: [head, middle, head].map((value, index) => ({ value, timeMs: frameTimeMs(index * 6), interpolationToNext: 'linear' as const })),
  });
  const sourceAction = (id: string, name: string, shotId: string, layerId: string, assetId: string, hash: string, degrees: number, fps: number) => ({
    id, name, kind: 'layered' as const, tracks: [rotation(part.partId, degrees), rotation(upper.partId, 140)],
    captureSource: { projectId, shotId, layerId, mode: 'bake', startFrame: 0, endFrame: 12,
      media: { selection: { kind: 'video', assetId, startMs: 0 }, sourceHashes: [hash], firstFrame: 0, lastFrame: fps / 2 } },
  });
  const video = (id: string, sha256: string, fps: number) => ({
    id, name: id, kind: 'video', sha256, relativePath: `assets/${id}.mp4`, width: 32, height: 32,
    mimeType: 'video/mp4', videoTiming: { codec: 'h264', streamIndex: 0, timeBase: { numerator: 1, denominator: fps * 1000 },
      startTick: 0, endTick: fps * 1000, presentationTicks: Array.from({ length: fps }, (_, i) => i * 1000), hasAudio: false },
  });
  const event = (actionId: string, layerId: string, endMs: number): CharacterActionEvent => ({
    id: randomUUID(), type: 'character-action', layerId, actionId, startMs: 0, endMs,
  });
  const a = event(actionA, IDS.layerChar, 1000);
  const b = event(actionB, layerB, 500), c = event(actionC, layerC, 500);
  const marker = (e: CharacterActionEvent, timeMs: number, phase: FootContact['phase'], frame: number, fps: number, hash: string) => ({
    id: randomUUID(), name: phase, timeMs, footContact: { layerId: e.layerId, occurrence: 1,
      side: 'left', phase, origin: 'manual', source: { version: hash, frame, fps } },
  });
  const aMarks = [marker(a, 83, 'heel-lift', 2, 24, hashB), marker(a, 417, 'lift-off', 10, 24, hashB),
    marker(a, 500, 'landing', 12, 24, hashB), marker(a, 917, 'pause', 22, 24, hashB)];
  const bMarks = [marker(b, 0, 'heel-lift', 0, 24, hashB), marker(b, 500, 'lift-off', 12, 24, hashB)];
  const cMarks = [marker(c, 0, 'landing', 0, 30, hashC), marker(c, 500, 'pause', 15, 30, hashC)];
  const makeShot = (id: string, name: string, layerId: string, action: CharacterActionEvent, timelineMarkers: typeof aMarks) => ({
    ...native, id, name, durationMs: 1200, backgroundLayerId: null, layers: native.layers.filter(row => row.id === IDS.layerChar)
      .map(row => ({ ...row, id: layerId, source: { kind: 'character', characterId: IDS.character } })),
    timelineEvents: [action], timelineMarkers, dialogues: [], audioClips: [],
  });
  const project = ProjectSchema.parse({ ...base, id: projectId, assets: [...base.assets, video(mediaB, hashB, 24), video(mediaC, hashC, 30)],
    characters: [{ id: IDS.character, mode: 'adaptive-parts', name: '演员', parts: [part, upper],
      sourceRootTransform: adaptivePartsSourceRootTransform(), defaultVoiceProfileId: IDS.voiceProfile, defaultScale: 1, defaultFlipX: false,
      actions: [{ id: actionA, name: 'A 原版', kind: 'layered', tracks: [rotation(part.partId, 7), rotation(upper.partId, 20, 20)] },
        sourceAction(actionB, 'B 抬跟', shotB, layerB, mediaB, hashB, 53, 24),
        sourceAction(actionC, 'C 收势', shotC, layerC, mediaC, hashC, -32, 30)] }],
    shots: [makeShot(IDS.shot, '原版', IDS.layerChar, a, aMarks), makeShot(shotB, '参考 24 fps', layerB, b, bMarks),
      makeShot(shotC, '参考 30 fps', layerC, c, cMarks)] });
  const address = (shotId: string, event: CharacterActionEvent, from: { id: string }, through: { id: string }) =>
    ({ shotId, layerId: event.layerId, eventId: event.id, startMarkerId: from.id, endMarkerId: through.id });
  const picks: ReferencePhasePick[] = [
    { stage: 'heel', source: address(shotB, b, bMarks[0]!, bMarks[1]!), target: address(IDS.shot, a, aMarks[0]!, aMarks[1]!), partIds: [part.partId], boneIds: [] },
    { stage: 'settle', source: address(shotC, c, cMarks[0]!, cMarks[1]!), target: address(IDS.shot, a, aMarks[2]!, aMarks[3]!), partIds: [part.partId], boneIds: [] },
  ];
  return { project, picks, a };
}

it('splices differently clocked heel and settle into one native rehearsal without altering A or inventing the missing interval (#1844)', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'muse-phase-'));
  try {
    const service = new ProjectService(), root = path.join(dir, 'phase.pandastage');
    const doc = await service.create(root, { name: '阶段拼接' });
    const { project, picks, a } = fixture(doc.project.id);
    let revision = 0, current = project, shown: Project | undefined;
    const session = { sessionId: randomUUID(), projectId: project.id, instanceId: 0 };
    type Action = ReturnType<typeof DesktopRehearsalSchema.parse>['action'];
    const execute = (action: Action) => {
      const result = executeDesktopRehearsal(DesktopRehearsalSchema.parse({ name: 'rehearsal', session, action }), {
        current: { project: current, revision }, edit: () => { throw Error('Do not use a detached editor path.'); },
        preview: candidate => { shown = candidate; return true; },
        commit: next => { current = next; return ++revision; },
      });
      if (!result.ok) throw Error(result.message);
      return result.data;
    };
    const start = (picks: ReferencePhasePick[]) => execute({ kind: 'combine-reference-phases', expectedRevision: revision, label: '拼接', picks });
    const confirm = (proposal: Record<string, unknown>) => {
      const variants = proposal.candidates as { id: string; label: string }[];
      const combined = variants.find(candidate => candidate.label === '拼接')!;
      const setId = String(proposal.setId);
      expect(execute({ kind: 'preview', setId, candidateId: combined.id, shotId: IDS.shot })).toMatchObject({ status: 'previewed' });
      return execute({ kind: 'confirm', setId, candidateId: combined.id, expectedRevision: revision });
    };
    const missing = start([picks[0]!, { ...picks[1]!, source: { ...picks[1]!.source, endMarkerId: randomUUID() } }]);
    expect(missing).toMatchObject({ limitations: [expect.stringMatching(/收势.*缺少/)], phases: [{ stage: 'heel' }] });
    expect(current).toBe(project);
    // Enforce overlap through the existing combine path, not a separate copy of its conflict policy.
    const overlap = start([picks[0]!, picks[0]!, picks[1]!]);
    expect(overlap).toMatchObject({ conflicts: expect.any(Array), limitations: [expect.stringMatching(/重叠.*原版/)] });
    const overlapCombined = (overlap.candidates as { id: string; label: string }[]).find(row => row.label === '拼接')!;
    execute({ kind: 'preview', setId: String(overlap.setId), candidateId: overlapCombined.id, shotId: IDS.shot });
    expect(shown?.shots[0]!.timelineEvents.filter(row => row.type === 'character-action').map(row => row.referencePhase?.stage)).toEqual([undefined, 'settle']);
    const actionAtOverlap = (candidate: Project) => evaluateShotAtTime(candidate.shots[0]!, 250, candidate).layers
      .find(layer => layer.id === IDS.layerChar)?.layeredCharacterAction;
    expect(actionAtOverlap(project)).toBeDefined();
    expect(actionAtOverlap(shown!)).toEqual(actionAtOverlap(project));
    const proposal = start(picks);
    expect(proposal).toMatchObject({ phases: [
      { stage: 'heel', originalEnd: { frame: 12, sourceTimeMs: 500, version: hashB } },
      { stage: 'settle', originalEnd: { frame: 15, sourceTimeMs: 500, version: hashC } },
    ], limitations: [] });
    expect(current).toBe(project);
    const changedAfterReview = new CharacterMotionService().apply(current, { shotId: IDS.shot, layerId: IDS.layerChar,
      partId: part.partId, timeMs: 250, autoKey: true, actionEdit: null }, { 'transform.rotationDeg': 78 });
    current = changedAfterReview; revision++;
    const variants = proposal.candidates as { id: string; label: string }[];
    const combined = variants.find(candidate => candidate.label === '拼接')!;
    expect(execute({ kind: 'confirm', setId: String(proposal.setId), candidateId: combined.id, expectedRevision: revision }))
      .toMatchObject({ status: 'conflict' });
    expect(current).toBe(changedAfterReview);
    current = project; revision++;
    expect(confirm(start(picks))).toMatchObject({ status: 'confirmed', changed: true });
    expect(shown?.characters).toEqual(project.characters);
    expect(current.characters).toEqual(project.characters);
    expect(current.shots.slice(1)).toEqual(project.shots.slice(1));
    const result = current.shots[0]!;
    expect(result.timelineEvents[0]).toEqual(a);
    const phases = result.timelineEvents.filter((row): row is CharacterActionEvent => row.type === 'character-action' && !!row.referencePhase);
    expect(phases).toHaveLength(2);
    expect(phases.every(event => event.mask?.partIds?.length === 1 && event.mask.partIds[0] === part.partId)).toBe(true);
    const mixed = evaluateShotAtTime(result, 250, current).layers.find(layer => layer.id === IDS.layerChar)?.layeredCharacterAction?.mixedPartValues;
    expect(mixed?.find(row => row.target.kind === 'character-part' && row.target.partId === upper.partId && row.property === 'transform.rotationDeg')?.value).toBe(20);
    await service.save(root, current);
    const reopened = (await service.openReadOnly(root)).project;
    expect(reopened.shots[0]!.timelineEvents).toEqual(result.timelineEvents);
    const last = phases.find(phase => phase.referencePhase?.stage === 'settle')!;
    expect(referencePhaseStillUsable(reopened, reopened.shots[0]!, last)).toBe(true);
    expect(referencePhaseStillUsable(reopened, reopened.shots[0]!, { ...last, name: '新名称' })).toBe(true);
    for (const edit of [
      { mask: { ...last.mask, partIds: [upper.partId], includeBoneDescendants: true } },
      { fadeInMs: (last.fadeInMs ?? 0) + 1 },
      { playbackRate: (last.playbackRate ?? 1) * 1.1 },
      { weight: 0.25, reverse: true },
    ]) expect(referencePhaseStillUsable(reopened, reopened.shots[0]!, { ...last, ...edit })).toBe(false);
    const privateCopy = duplicateCharacterActionForInstance(reopened, { shotId: IDS.shot, layerId: IDS.layerChar, eventId: last.id });
    const copied = privateCopy.project.characters[0]!.actions!.find(row => row.id === privateCopy.actionId)!;
    expect(copied).toMatchObject({ instanceScope: { layerId: IDS.layerChar } });
    const edit = resolveCharacterActionInstanceEditForInput(privateCopy.project, { shotId: IDS.shot, layerId: IDS.layerChar,
      eventId: last.id, timeMs: 708 });
    if (!edit) throw new Error('Expected a private editable source placement.');
    const patched = writeCharacterActionInstanceValues(privateCopy.project, edit, part.partId, { 'transform.rotationDeg': -48 });
    const editedEvent = patched.shots[0]!.timelineEvents.find((row): row is CharacterActionEvent => row.type === 'character-action' && row.id === last.id)!;
    expect(editedEvent.referencePhase).toEqual(last.referencePhase);
    expect(referencePhaseStillUsable(patched, patched.shots[0]!, editedEvent)).toBe(false);
    expect(patched.characters[0]!.actions?.find(row => row.id === privateCopy.actionId)).toMatchObject({
      tracks: expect.arrayContaining([expect.objectContaining({ partId: part.partId, keys: expect.arrayContaining([expect.objectContaining({ value: -48 })]) })]),
    });
    expect(patched.characters[0]!.actions?.find(row => row.id === actionC)).toEqual(project.characters[0]!.actions?.find(row => row.id === actionC));
  } finally { await rm(dir, { recursive: true, force: true }); }
});


it('retains unrelated upper-body controls while guarding active controllers that write the selected phase', () => {
  const { project, picks } = fixture(randomUUID());
  const controllerId = randomUUID();
  const controlled = (controlledPart: string, unbound = false) => ProjectSchema.parse({
    ...project, characters: project.characters.map(actor => ({ ...actor, controllers: [{
      id: controllerId, name: '上身控制', dimension: '1d', xRange: { min: 0, max: 1, defaultValue: 0 }, priority: 0,
      samples: [
        { id: randomUUID(), x: 0, parts: { [controlledPart]: { offsetY: 12 } } },
        { id: randomUUID(), x: 1, parts: { [controlledPart]: { offsetY: 44 } } },
      ],
    }] })), shots: project.shots.map(shot => shot.id !== IDS.shot ? shot : { ...shot, layers: shot.layers.map(layer => ({
      ...layer, controllerTracks: [{ controllerId, axis: 'x', keys: [
        // A controller holds beyond its first/last authored key: this key
        // comes later than the phase but it still controls the selected time.
        { timeMs: 500, value: 1, interpolationToNext: 'linear' },
      ] }], ...(unbound ? { controllerUnboundRanges: [{ controllerId, startMs: 83, endMs: 417 }] } : {}),
    })) }),
  });
  const upperControl = controlled(upper.partId);
  const variant = spliceReferencePhase(upperControl, picks[0]!);
  if (!('project' in variant)) throw new Error(variant.reason);
  const evaluate = (value: Project) => evaluateShotAtTime(value.shots[0]!, 250, value).layers.find(row => row.id === IDS.layerChar);
  const moved = (value: Project) => evaluate(value)?.animationValues?.find(row =>
    row.target.kind === 'character-part' && row.target.partId === upper.partId && row.property === 'transform.offsetY')?.value;
  expect(moved(upperControl)).toBe(44);
  expect(moved(variant.project)).toBe(44);
  expect(variant.project.shots[0]!.layers[0]!.controllerTracks).toEqual(upperControl.shots[0]!.layers[0]!.controllerTracks);
  expect(spliceReferencePhase(controlled(part.partId), picks[0]!)).toMatchObject({ reason: expect.stringMatching(/控制器/) });
  expect(spliceReferencePhase(controlled(part.partId, true), picks[0]!)).toHaveProperty('project');
});
