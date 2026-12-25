import { createHash, randomUUID } from 'node:crypto';
import { repairNativeDelta, repairPermits } from '../../src/domain/services/RehearsalRepairPolicy';
import { REPAIR_TIERS, type MainRepairBudget, type RepairScope } from '../../src/shared/rehearsal-repair-api';
import { reverseDirectorReview } from '../../src/renderer/shell/desktopAutomationDirector';
import { DirectorReceiptSchema } from '../../src/shared/desktop-automation-director-api';
import { describe, expect, it } from 'vitest';
import { ProjectSchema, ShotService, characterEndEffectorLayerStageMatrix, evaluateShotAtTime } from '../../src/domain';
import { stableReceiptJson } from '../../src/domain/scene/stable-receipt-json';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { upsertCharacterActionEvent } from '../../src/domain/services/CharacterActionEventService';
import { editLayerContactMark, pointThroughContactMatrix, projectPointOnContactLine } from '../../src/domain/services/LayerContactMarkService';
import { extractSharedSceneFromShot, createShotFromSharedScene } from '../../src/domain/services/SharedSceneService';
import { rehearseFootContact } from '../../src/domain/services/FootContactRehearsalService';
import { adaptiveCharacterOf, buildLegPairFixture, LEG_PAIR_BONE_IDS } from '../helpers/boneTreeFixtures';
import { invertAffineMatrix, multiplyAffineMatrices } from '../../src/shared/affine-matrix';
import type { Project } from '../../src/domain/models/project';
import { IDS } from './domain/testProject';
import { saveAndReopenProject } from '../helpers/saveAndReopenProject';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';

const { leftFoot, rightFoot, pelvis } = LEG_PAIR_BONE_IDS;
const times = (frame: number) => frameTimeMs(frame);
function fixture() {
  const fixture = buildLegPairFixture();
  const sourceAction = randomUUID();
  const actor = adaptiveCharacterOf(fixture.project, fixture.characterId);
  const project = ProjectSchema.parse({
    ...fixture.project, characters: fixture.project.characters.map(row => row.id === actor.id
      ? { ...actor, actions: [{ id: sourceAction, kind: 'layered', name: '原版',
        tracks: [], boneTracks: [{ boneId: rightFoot, property: 'transform.rotationDeg',
          keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' }, { timeMs: times(35), value: 40, interpolationToNext: 'linear' }] },
        { boneId: LEG_PAIR_BONE_IDS.leftShin, property: 'transform.rotationDeg',
          keys: [{ timeMs: 0, value: 18, interpolationToNext: 'linear' }, { timeMs: times(35), value: 24, interpolationToNext: 'linear' }] },
        ] }] } : row),
  });
  const withAction = upsertCharacterActionEvent(project, fixture.shotId, fixture.layerId,
    { actionId: sourceAction, startMs: 0, endMs: times(35) });
  const targetShot = withAction.shots.find(row => row.id === fixture.shotId)!;
  const sourceEvent = targetShot.timelineEvents.find(row => row.type === 'character-action' && row.actionId === sourceAction)!;
  const mat = (project: Project, frame: number, boneId: string = leftFoot) => {
    const shot = project.shots.find(row => row.id === fixture.shotId)!;
    const layer = evaluateShotAtTime(shot, times(frame), project).layers.find(row => row.id === fixture.layerId)!;
    const bone = layer.characterBonePose!.find(row => row.boneId === boneId)!;
    return multiplyAffineMatrices(characterEndEffectorLayerStageMatrix(layer, fixture.clipCenter), bone.world);
  };
  const at = mat(withAction, 5), markerId = randomUUID();
  const base = ProjectSchema.parse({ ...withAction, shots: withAction.shots.map(row => row.id === fixture.shotId
    ? { ...row, timelineMarkers: [
      { id: markerId, name: '抬跟', timeMs: times(5), footContact: { layerId: fixture.layerId, occurrence: 1,
        side: 'left', origin: 'manual', source: { version: 'fixture', frame: 5, fps: 24 }, phase: 'heel-lift',
        heel: { x: at.tx - 10 * at.a, y: at.ty - 10 * at.b }, forefoot: { x: at.tx + 32 * at.a, y: at.ty + 32 * at.b } } },
      { id: randomUUID(), name: '落地', timeMs: times(15), footContact: { layerId: fixture.layerId, occurrence: 1,
        side: 'left', origin: 'manual', source: { version: 'fixture', frame: 15, fps: 24 }, phase: 'landing' } },
    ] } : row) });
  return { base, mat, input: { shotId: fixture.shotId, markerId, sourceEventId: sourceEvent.id,
    footBoneId: leftFoot, heelLiftDeg: 10, delayFrames: 0 }, actorId: actor.id };
}

describe('single-contact rehearsal', () => {
  it('pivots on the marked forefoot, holds two extra frames, and saves only one leg', async () => {
    const { base, mat, input, actorId } = fixture();
    const lift = rehearseFootContact(base, input);
    const delayed = await saveAndReopenProject(rehearseFootContact(base, { ...input, delayFrames: 2 }));
    const before = mat(base, 5);
    for (const [project, frame] of [[lift, 6], [delayed, 6], [delayed, 8]] as const) {
      const held = mat(project, frame);
      expect(Math.hypot((held.tx + 32 * held.a) - (before.tx + 32 * before.a),
        (held.ty + 32 * held.b) - (before.ty + 32 * before.b))).toBeLessThan(0.75);
      expect(Math.atan2(held.b, held.a) - Math.atan2(before.b, before.a)).toBeCloseTo(10 * Math.PI / 180, 2);
    }
    expect(mat(lift, 8).tx).not.toBeCloseTo(mat(delayed, 8).tx, 1);
    for (const frame of [4, 5, 15, 16, 29]) {
      expect(mat(delayed, frame)).toEqual(mat(base, frame));
    }
    for (const frame of [6, 8, 10, 14]) {
      expect(mat(delayed, frame, rightFoot)).toEqual(mat(base, frame, rightFoot));
      expect(mat(delayed, frame, pelvis)).toEqual(mat(base, frame, pelvis));
    }
    const actions = adaptiveCharacterOf(delayed, actorId).actions!;
    const short = actions.at(-1)!;
    expect(short).toMatchObject({ instanceScope: { layerId: base.shots.find(s => s.id === IDS.shot)!.timelineMarkers![0]!.footContact!.layerId },
      boneTracks: [expect.any(Object), expect.any(Object), expect.any(Object)], tracks: [] });
    expect(actions.slice(0, -1)).toEqual(adaptiveCharacterOf(base, actorId).actions);
  });

  it('tracks a translated support in the formal display and keeps the endpoint', () => {
    const { base, mat, input } = fixture();
    const shot = base.shots.find(row => row.id === input.shotId)!;
    const platform = shot.layers.find(row => row.id === IDS.layerBg)!;
    const withPlatform = ProjectSchema.parse({ ...base, shots: base.shots.map(row => row === shot
      ? { ...row, timelineEvents: [...row.timelineEvents, { id: randomUUID(), type: 'move', layerId: platform.id,
        startMs: times(5), endMs: times(8), from: { x: platform.x, y: platform.y },
        to: { x: platform.x + 10, y: platform.y - 5 }, easing: 'linear' }] } : row) });
    const old = mat(withPlatform, 5);
    const toe = { x: old.tx + 32 * old.a, y: old.ty + 32 * old.b };
    const marked = editLayerContactMark(withPlatform, shot.id, platform.id, { kind: 'contact.mark', timeMs: times(5),
      mark: { kind: 'ground', name: '平台踏板', start: { x: toe.x - 10, y: toe.y }, end: { x: toe.x + 30, y: toe.y } } });
    const mark = marked.shots.find(row => row.id === shot.id)!.layers.find(row => row.id === platform.id)!.contactMarks![0]!;
    const delayed = rehearseFootContact(marked, { ...input, delayFrames: 2, supportLayerId: platform.id, supportMarkId: mark.id });
    const moved = mat(delayed, 8);
    expect(Math.hypot(moved.tx + 32 * moved.a - old.tx - 32 * old.a - 10,
      moved.ty + 32 * moved.b - old.ty - 32 * old.b + 5)).toBeLessThan(0.75);
    expect(mat(delayed, 15)).toEqual(mat(withPlatform, 15));
  });

  it('retains an unmarked moving platform in the exact scoped repair operation', () => {
    const { base, mat, input } = fixture();
    const shot = base.shots.find(row => row.id === input.shotId)!;
    const platform = shot.layers.find(row => row.id === IDS.layerBg)!;
    const marker = shot.timelineMarkers!.find(row => row.id === input.markerId)!;
    const moving = ProjectSchema.parse({ ...base, shots: base.shots.map(row => row === shot
      ? { ...row, timelineEvents: [...row.timelineEvents, { id: randomUUID(), type: 'move', layerId: platform.id,
        startMs: times(5), endMs: times(8), from: { x: platform.x, y: platform.y },
        to: { x: platform.x + 10, y: platform.y - 5 }, easing: 'linear' }] } : row) });
    editorProjectStore.open('moving-platform-repair.pandastage', moving);
    try {
      const before = editorProjectStore.getSnapshot()!;
      const session = { sessionId: randomUUID(), projectId: moving.id, instanceId: editorProjectStore.getProjectInstanceId()! };
      let preview: Project | undefined;
      const run = (action: object) => {
        const reply = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({ sessionId: session.sessionId, requestId: randomUUID(),
          deadlineMs: Date.now() + 5000, appVersion: 'test', command: { name: 'rehearsal', session, action } }),
        draft => { preview = draft; return true; });
        if (!reply.ok) throw new Error(reply.message);
        return reply.data;
      };
      const scope: RepairScope = { shotId: shot.id, layerId: marker.footContact!.layerId,
        markerId: input.markerId, sourceEventId: input.sourceEventId, footBoneId: input.footBoneId,
        range: { startFrame: 5, endFrame: 15 }, tier: 'trial', maxAttempts: 3, maxElapsedMs: 20_000, maxCostMinor: 0,
        ground: { layerId: platform.id } };
      const open = run({ kind: 'repair-start', expectedRevision: before.revision, scope });
      const outcome = run({ kind: 'repair-derive', setId: open.setId, expectedRevision: before.revision,
        attempt: { cause: 'ground', heelLiftDeg: 12, delayFrames: 2 } });
      expect(outcome).toMatchObject({ status: 'repair-candidate' });
      run({ kind: 'preview', setId: open.setId, candidateId: (outcome.candidate as { id: string }).id, shotId: shot.id });
      const origin = mat(moving, 5), result = mat(preview!, 8);
      expect(Math.hypot(result.tx + 32 * result.a - origin.tx - 32 * origin.a - 10,
        result.ty + 32 * result.b - origin.ty - 32 * origin.b + 5)).toBeLessThan(0.75);
      expect(editorProjectStore.getSnapshot()).toBe(before);
    } finally { editorProjectStore.clear(); }
  });

  it('keeps the transformed toe pinned across animated nonuniform actor scale', () => {
    const { base, mat, input } = fixture();
    const shot = base.shots.find(row => row.id === input.shotId)!;
    const layer = shot.layers.find(row => row.id === shot.timelineMarkers![0]!.footContact!.layerId)!;
    const scaled = ProjectSchema.parse({ ...base, shots: base.shots.map(row => row === shot
      ? { ...row, timelineEvents: [...row.timelineEvents, { id: randomUUID(), type: 'scale', layerId: layer.id,
        startMs: times(5), endMs: times(8), from: { x: layer.scaleX, y: layer.scaleY },
        to: { x: layer.scaleX * 1.025, y: layer.scaleY * 0.985 }, easing: 'linear' }] } : row) });
    const result = rehearseFootContact(scaled, { ...input, delayFrames: 2 });
    const old = mat(scaled, 5), moved = mat(result, 8);
    expect(Math.hypot(moved.tx + 32 * moved.a - old.tx - 32 * old.a,
      moved.ty + 32 * moved.b - old.ty - 32 * old.b)).toBeLessThan(0.75);
    expect(moved.a).not.toBeCloseTo(mat(result, 6).a, 3);
  });

  it('keeps one local material point on an oblique support as it stretches', () => {
    const { base, mat, input } = fixture();
    const shot = base.shots.find(row => row.id === input.shotId)!;
    const layer = shot.layers.find(row => row.id === IDS.layerBg)!;
    const old = mat(base, 5);
    const toe = { x: old.tx + 32 * old.a, y: old.ty + 32 * old.b };
    const scaled = ProjectSchema.parse({ ...base, shots: base.shots.map(row => row === shot
      ? { ...row, timelineEvents: [...row.timelineEvents, { id: randomUUID(), type: 'scale', layerId: layer.id,
        startMs: times(5), endMs: times(8), from: { x: layer.scaleX, y: layer.scaleY },
        to: { x: layer.scaleX * 1.12, y: layer.scaleY * 0.89 }, easing: 'linear' },
        { id: randomUUID(), type: 'move', layerId: layer.id, startMs: times(5), endMs: times(8),
          from: { x: layer.x, y: layer.y },
          to: { x: layer.x - (toe.x - layer.x) * 0.12, y: layer.y + (toe.y - layer.y) * 0.11 }, easing: 'linear' }] } : row) });
    const marked = editLayerContactMark(scaled, shot.id, layer.id, { kind: 'contact.mark', timeMs: times(5),
      mark: { kind: 'ground', name: '斜踏板', start: { x: toe.x - 16, y: toe.y - 25 }, end: { x: toe.x + 34, y: toe.y + 1 } } });
    const editedShot = marked.shots.find(row => row.id === shot.id)!;
    const mark = editedShot.layers.find(row => row.id === layer.id)!.contactMarks![0]!;
    const support = (frame: number) => characterEndEffectorLayerStageMatrix(
      evaluateShotAtTime(editedShot, times(frame), marked).layers.find(row => row.id === layer.id)!, { x: 0, y: 0 });
    const localToe = pointThroughContactMatrix(invertAffineMatrix(support(5))!, toe);
    const localAnchor = projectPointOnContactLine(localToe, mark.start, mark.end!);
    const finalSupport = support(8);
    const unstable = projectPointOnContactLine(pointThroughContactMatrix(finalSupport, localToe),
      pointThroughContactMatrix(finalSupport, mark.start), pointThroughContactMatrix(finalSupport, mark.end!));
    const bound = pointThroughContactMatrix(finalSupport, localAnchor);
    expect(Math.hypot(unstable.x - bound.x, unstable.y - bound.y)).toBeGreaterThan(1.5);
    const variant = rehearseFootContact(marked, { ...input, delayFrames: 2, supportLayerId: layer.id, supportMarkId: mark.id });
    for (const frame of [6, 8]) {
      const result = mat(variant, frame), expected = pointThroughContactMatrix(support(frame), localAnchor);
      expect(Math.hypot(result.tx + 32 * result.a - expected.x, result.ty + 32 * result.b - expected.y)).toBeLessThan(0.75);
    }
  });

  it('pins the toe to the drawn upper stair and preserves scene-local geometry in the next shot', () => {
    const { base, mat, input } = fixture();
    const shot = base.shots.find(row => row.id === input.shotId)!;
    const platform = shot.layers.find(row => row.id === IDS.layerBg)!;
    const old = mat(base, 5);
    const toe = { x: old.tx + 32 * old.a, y: old.ty + 32 * old.b };
    const marked = editLayerContactMark(base, shot.id, platform.id, { kind: 'contact.mark', timeMs: times(5),
      mark: { kind: 'ground', name: '上阶', start: { x: toe.x - 10, y: toe.y - 4 }, end: { x: toe.x + 30, y: toe.y - 4 } } });
    const mark = marked.shots.find(row => row.id === shot.id)!.layers.find(row => row.id === platform.id)!.contactMarks![0]!;
    const variant = rehearseFootContact(marked, { ...input, supportLayerId: platform.id, supportMarkId: mark.id });
    const lifted = mat(variant, 6);
    expect(Math.hypot(lifted.tx + 32 * lifted.a - toe.x, lifted.ty + 32 * lifted.b - toe.y + 4)).toBeLessThan(0.75);
    const extracted = extractSharedSceneFromShot(marked, shot.id, { name: '带上阶的布景', layerIds: [platform.id] });
    const member = extracted.project.sharedScenes!.find(row => row.id === extracted.sharedScene.id)!.members[0]!;
    expect(member.contactMarks).toEqual([mark]);
    const reused = createShotFromSharedScene(extracted.project, extracted.sharedScene.id, { name: '下一镜' });
    expect(reused.project.shots.find(row => row.id === reused.shot.id)?.layers[0]?.contactMarks).toEqual([mark]);
  });

  it('uses the existing rehearsal revision, preview, shared guard and undo for a native action', () => {
    const { base, mat, input } = fixture();
    editorProjectStore.open('foot-rehearsal.pandastage', base);
    try {
      const session = { sessionId: randomUUID(), projectId: base.id, instanceId: editorProjectStore.getProjectInstanceId()! };
      const previews: Project[] = [];
      const run = (action: object, prepare = false) => {
        const request = DesktopAutomationRendererRequestSchema.parse({ sessionId: session.sessionId, requestId: randomUUID(),
          deadlineMs: Date.now() + 5000, appVersion: 'test', command: { name: 'rehearsal', session, action },
          ...(prepare ? { prepareRehearsalConfirmation: true } : {}) });
        const response = executeDesktopAutomation(request, (project) => { previews.push(project); return true; });
        if (!response.ok) throw new Error(response.message);
        return response.data;
      };
      const before = editorProjectStore.getSnapshot();
      const plan = run({ kind: 'start', goal: '试演抬跟', shotIds: [input.shotId], expectedRevision: 0,
        allowSharedDefinitions: true, variants: [
          { label: '只抬跟', operations: [{ name: 'foot-contact.rehearse', ...input }] },
          { label: '无法保留原跨度', operations: [{ name: 'foot-contact.rehearse', ...input, delayFrames: 9 }] },
        ] });
      const candidates = plan.candidates as { id: string; changed: number }[];
      expect(candidates[0]?.changed).toBe(0);
      expect(plan.limitations).toEqual([expect.stringContaining('减量候选')]);
      expect(candidates).toHaveLength(3);
      const candidateId = candidates[1]!.id;
      run({ kind: 'preview', setId: plan.setId, candidateId, shotId: input.shotId });
      expect(previews).toHaveLength(1);
      expect(mat(previews[0]!, 6)).not.toEqual(mat(base, 6));
      expect(editorProjectStore.getSnapshot()).toBe(before);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
      const confirm = { kind: 'confirm', setId: plan.setId, candidateId, expectedRevision: 0 };
      expect(run(confirm)).toMatchObject({ status: 'authorization-required' });
      expect(run({ ...confirm, authorizeSharedImpact: true }, true)).toMatchObject({
        status: 'confirmation-draft-ready', retainedDraft: { retainedForConfirmation: true, changes: expect.any(Array) },
      });
      expect(editorProjectStore.getSnapshot()).toBe(before);
      expect(run({ ...confirm, authorizeSharedImpact: true })).toMatchObject({ status: 'confirmed', changed: true });
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
      expect(editorProjectStore.undo()).toBe(true);
      expect(editorProjectStore.getSnapshot()!.project).toEqual(before!.project);
    } finally {
      editorProjectStore.clear();
    }
  });

  it('does not commit an unreachable support position or a delay past the available swing', () => {
    const { base, input } = fixture();
    const mark = base.shots.find(s => s.id === input.shotId)!.timelineMarkers![0]!;
    const far = ProjectSchema.parse({ ...base, shots: base.shots.map(shot => shot.id === input.shotId
      ? { ...shot, timelineMarkers: [{ ...mark, footContact: { ...mark.footContact!,
        heel: { x: -8000, y: -8000 }, forefoot: { x: -7970, y: -8000 } } }, ...shot.timelineMarkers!.slice(1)] } : shot) });
    const before = JSON.stringify(far);
    expect(() => rehearseFootContact(far, { ...input, heelLiftDeg: 45 })).toThrow(/降低抬跟或缩短延迟/);
    expect(JSON.stringify(far)).toBe(before);
    expect(() => rehearseFootContact(base, { ...input, delayFrames: 9 })).toThrow(/缩短延迟/);
    expect(() => rehearseFootContact(base, { ...input, footBoneId: rightFoot })).toThrow(/左右脚不符/);
  });
});

it('separates five scoped permissions and retains a reverted repair across formal save/reopen', async () => {
  expect(REPAIR_TIERS.map(tier => REPAIR_TIERS.map(action => repairPermits(tier, action)))).toEqual([
    [true, false, false, false, false], [true, true, false, false, false], [true, true, true, false, false],
    [true, true, true, true, false], [true, true, true, true, true],
  ]);
  const { base, input } = fixture();
  const shot = base.shots.find(row => row.id === input.shotId)!;
  const marker = shot.timelineMarkers!.find(row => row.id === input.markerId)!;
  const scope: RepairScope = { shotId: shot.id, layerId: marker.footContact!.layerId,
    markerId: input.markerId, sourceEventId: input.sourceEventId, footBoneId: input.footBoneId,
    range: { startFrame: 5, endFrame: 15 }, tier: 'local', maxAttempts: 3, maxElapsedMs: 20_000, maxCostMinor: 0 };
  editorProjectStore.open('bounded-foot-repair.pandastage', base);
  const run = (action: object, prepareRehearsalConfirmation?: true) => {
    const session = { sessionId: '00000000-0000-4000-8000-000000000981', projectId: editorProjectStore.getSnapshot()!.project.id,
      instanceId: editorProjectStore.getProjectInstanceId()! };
    return executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({ sessionId: session.sessionId, requestId: randomUUID(),
      deadlineMs: Date.now() + 5000, appVersion: 'test', command: { name: 'rehearsal', session, action }, prepareRehearsalConfirmation }), () => true);
  };
  const data = (result: ReturnType<typeof run>) => {
    if (!result.ok) throw new Error(result.message);
    return result.data;
  };
  try {
    const before = editorProjectStore.getSnapshot()!;
    const open = (args: Partial<RepairScope> = {}) => run({ kind: 'repair-start', expectedRevision: before.revision, scope: { ...scope, ...args } });
    const attempt = { cause: 'ground', groundLocalYOffset: 1, heelLiftDeg: 10, delayFrames: 0 };
    const sample = (setId: unknown, trial = attempt) => run({ kind: 'repair-derive', setId, expectedRevision: before.revision, attempt: trial });
    expect(open({ range: { startFrame: 6, endFrame: 15 } })).toMatchObject({ ok: false });
    expect(open({ protectedRanges: [{ startFrame: 7, endFrame: 8 }] })).toMatchObject({ ok: false });
    expect(sample(data(open({ tier: 'observe' })).setId)).toMatchObject({ ok: false });
    expect(sample(data(open({ tier: 'suggest' })).setId)).toMatchObject({ ok: false });
    const onlyTrial = data(open({ tier: 'trial' })).setId;
    const trialId = (data(sample(onlyTrial)).candidate as { id: string }).id;
    expect(run({ kind: 'repair-review', setId: onlyTrial, candidateId: trialId, expectedRevision: before.revision, verdict: 'improved' }))
      .toMatchObject({ ok: false, message: expect.stringContaining('先用正式预览') });
    expect(run({ kind: 'preview', setId: onlyTrial, candidateId: trialId, shotId: shot.id })).toMatchObject({ ok: true });
    expect(data(run({ kind: 'repair-review', setId: onlyTrial, candidateId: trialId, expectedRevision: before.revision, verdict: 'improved' })))
      .toMatchObject({ status: 'repair-reviewed' });
    expect(data(run({ kind: 'confirm', setId: onlyTrial, candidateId: trialId, expectedRevision: before.revision,
      repairApproval: true, authorizeSharedImpact: true }))).toMatchObject({ status: 'repair-authorization-required' });
    const setId = data(open()).setId;
    const candidateId = (data(sample(setId)).candidate as { id: string }).id;
    expect(run({ kind: 'derive', setId, variant: { label: '越权', operations: [{ name: 'shot.rename', shotId: shot.id, title: '越权' }] } })).toMatchObject({ ok: false });
    expect(run({ kind: 'preview', setId, candidateId, shotId: shot.id })).toMatchObject({ ok: true, data: { status: 'previewed' } });
    const confirm = { kind: 'confirm', setId, candidateId, expectedRevision: before.revision, repairApproval: true, authorizeSharedImpact: true };
    expect(data(run(confirm))).toMatchObject({ status: 'repair-authorization-required' });
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(data(run({ kind: 'repair-review', setId, candidateId, expectedRevision: before.revision, verdict: 'improved' })))
      .toMatchObject({ status: 'repair-reviewed' });
    expect(data(run(confirm, true))).toMatchObject({ status: 'confirmation-draft-ready', retainedDraft: { repairReadOnly: true } });
    const confirmed = data(run(confirm));
    expect(confirmed).toMatchObject({ status: 'confirmed', changed: true });
    const receipt = DirectorReceiptSchema.parse(confirmed.directorReceipt);
    editorProjectStore.editProject(project => ({ ...project, name: '后续独立手修' }), '独立手修');
    const reopened = await saveAndReopenProject(editorProjectStore.getSnapshot()!.project);
    const reversed = reverseDirectorReview(reopened, receipt);
    expect(reversed.project.name).toBe('后续独立手修');
    expect(reversed.project.shots).toEqual(base.shots);
    expect(reversed.project.characters).toEqual(base.characters);
  } finally { editorProjectStore.clear(); }
});

it('stops only the selected item for no gain, disagreement, repeated curves, elapsed time or attempt budget', () => {
  const { base: unmarked, input, mat } = fixture();
  const original = unmarked.shots.find(row => row.id === input.shotId)!;
  const mark = original.timelineMarkers!.find(row => row.id === input.markerId)!;
  const shifted = mat(unmarked, 18);
  const secondMarker = randomUUID();
  let base: Project = ProjectSchema.parse({ ...unmarked, shots: unmarked.shots.map(shot => shot.id !== input.shotId ? shot : {
    ...shot, timelineMarkers: [...shot.timelineMarkers!,
      { ...mark, id: secondMarker, name: '独立第二段', timeMs: times(18), footContact: { ...mark.footContact!, occurrence: 2,
        heel: { x: shifted.tx - 10 * shifted.a, y: shifted.ty - 10 * shifted.b },
        forefoot: { x: shifted.tx + 32 * shifted.a, y: shifted.ty + 32 * shifted.b } } },
      { id: randomUUID(), name: '独立第二次落地', timeMs: times(28), footContact: { ...mark.footContact!, occurrence: 2, phase: 'landing' } },
    ],
  }) });
  const supportMarkId = randomUUID(), toe = mark.footContact!.forefoot!;
  base = editLayerContactMark(base, input.shotId, IDS.layerBg, { kind: 'contact.mark', timeMs: times(5), mark: {
    kind: 'ground', name: '另一个支点', start: { x: toe.x - 40, y: toe.y + 1 }, end: { x: toe.x + 40, y: toe.y + 1 },
  } }, () => supportMarkId);
  editorProjectStore.open('repair-stops.pandastage', base);
  const originalNow = Date.now;
  const session = { sessionId: randomUUID(), projectId: base.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const expectedRevision = editorProjectStore.getSnapshot()!.revision;
  const run = (action: object) => {
    const result = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      sessionId: session.sessionId, requestId: randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test',
      command: { name: 'rehearsal', session, action },
    }), () => true);
    if (!result.ok) throw new Error(result.message);
    return result.data;
  };
  const args = { markerId: input.markerId, sourceEventId: input.sourceEventId, footBoneId: input.footBoneId,
    shotId: input.shotId, layerId: mark.footContact!.layerId, range: { startFrame: 5, endFrame: 15 },
    tier: 'continuous', maxAttempts: 4, maxElapsedMs: 60_000, maxCostMinor: 0,
    alternate: { layerId: IDS.layerBg, markId: supportMarkId } } as const;
  const open = (changes: object = {}) => run({ kind: 'repair-start', expectedRevision, scope: { ...args, ...changes } }).setId;
  const ground = { cause: 'ground', groundLocalYOffset: 2, delayFrames: 0, heelLiftDeg: 10 }, alternate =
    { cause: 'alternate-support', delayFrames: 0, heelLiftDeg: 10 };
  const attempt = (setId: unknown, motion = ground) => run({ kind: 'repair-derive', setId, expectedRevision, attempt: motion });
  try {
    const first = open(), independent = open({ markerId: secondMarker, range: { startFrame: 18, endFrame: 28 } });
    const grouped = run({ kind: 'repair-batch', expectedRevision,
      items: [{ setId: first, attempt: ground }, { setId: first, attempt: alternate }] });
    expect(grouped).toMatchObject({ items: [
      { result: { data: { status: 'repair-candidate', candidate: { label: '校地面' } } } },
      { result: { data: { status: 'repair-candidate', candidate: { label: '换支点' } } } },
    ] });
    const invalid = { ...alternate, groundLocalYOffset: 1 };
    const firstFailure = open(), lastFailure = open();
    const mixed = (setId: unknown, attempts: (typeof ground | typeof invalid)[]) =>
      run({ kind: 'repair-batch', expectedRevision, items: attempts.map(attempt => ({ setId, attempt })) });
    expect(mixed(firstFailure, [invalid, ground])).toMatchObject({ items: [
      { cause: 'alternate-support', attempts: 0, result: { ok: false } },
      { cause: 'ground', attempts: 1, result: { ok: true, data: { status: 'repair-candidate' } } },
    ] });
    expect(mixed(lastFailure, [ground, invalid])).toMatchObject({ items: [
      { cause: 'ground', attempts: 1, result: { ok: true, data: { status: 'repair-candidate' } } },
      { cause: 'alternate-support', attempts: 1, result: { ok: false } },
    ] });
    expect(mixed(lastFailure, [invalid])).toMatchObject({ items: [
      { cause: 'alternate-support', attempts: 1, result: { ok: false } },
    ] });
    expect(attempt(first)).toMatchObject({ status: 'repair-stopped', reason: 'oscillation', attempts: 3 });
    expect(attempt(independent)).toMatchObject({ status: 'repair-candidate', attempts: 1 });
    for (const reason of ['no-gain', 'worse', 'uncertain']) {
      const item = open();
      const selected = (attempt(item).candidate as { id: string }).id;
      expect(run({ kind: 'repair-review', setId: item, expectedRevision, candidateId: selected, verdict: reason }))
        .toMatchObject({ status: 'repair-stopped', reason });
      expect(attempt(item)).toMatchObject({ status: 'repair-stopped', reason, attempts: 1 });
    }
    const limited = open({ maxAttempts: 1 });
    expect(attempt(limited)).toMatchObject({ status: 'repair-candidate' });
    expect(attempt(limited)).toMatchObject({ status: 'repair-stopped', reason: 'attempt-cap', attempts: 1, spentMinor: 0 });
    const timed = open({ maxElapsedMs: 1000 });
    Date.now = () => originalNow() + 1500;
    expect(attempt(timed)).toMatchObject({ status: 'repair-stopped', reason: 'time-cap', attempts: 0 });
    expect(editorProjectStore.getSnapshot()!.revision).toBe(expectedRevision);
  } finally { Date.now = originalNow; editorProjectStore.clear(); }
});

it('keeps durable repeated-motion evidence after display renames while retaining actual motion inputs', async () => {
  const { base: original, input, actorId } = fixture();
  const toe = original.shots.find(row => row.id === input.shotId)!.timelineMarkers![0]!.footContact!.forefoot!;
  const base = editLayerContactMark(original, input.shotId, IDS.layerBg, { kind: 'contact.mark', timeMs: times(5),
    mark: { kind: 'ground', name: '平台地面', start: { x: toe.x - 10, y: toe.y }, end: { x: toe.x + 30, y: toe.y } } });
  const shot = base.shots.find(row => row.id === input.shotId)!;
  const ground = { layerId: IDS.layerBg, markId: shot.layers.find(row => row.id === IDS.layerBg)!.contactMarks![0]!.id };
  const layerId = shot.timelineMarkers!.find(row => row.id === input.markerId)!.footContact!.layerId;
  const scope: RepairScope = { ground, shotId: input.shotId, layerId, markerId: input.markerId, sourceEventId: input.sourceEventId,
    footBoneId: input.footBoneId, range: { startFrame: 5, endFrame: 15 }, tier: 'continuous',
    maxAttempts: 3, maxElapsedMs: 60_000, maxCostMinor: 0, durableLocalBudget: true };
  const attempt = { cause: 'ground', heelLiftDeg: input.heelLiftDeg, delayFrames: input.delayFrames };
  const run = (project: Project, previous?: string) => {
    editorProjectStore.clear();
    editorProjectStore.open('durable-repair-rename.pandastage', project);
    const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    const expectedRevision = editorProjectStore.getSnapshot()!.revision;
    const invoke = (action: object, mainRepairBudget: MainRepairBudget) => {
      const reply = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
        requestId: randomUUID(), sessionId: session.sessionId, appVersion: 'test', deadlineMs: Date.now() + 5000,
        command: { name: 'rehearsal', session, action: { ...action, expectedRevision } }, mainRepairBudget,
      }), () => true);
      if (!reply.ok) throw new Error(reply.message);
      return reply.data;
    };
    const prior = previous ? 1 : 0;
    const ready = invoke({ kind: 'repair-start', scope }, { kind: 'start', consumed: prior, known: prior, limit: 3 });
    return invoke({ kind: 'repair-derive', setId: ready.setId, attempt }, { kind: 'reserved', setId: ready.setId as string,
      consumed: prior + 1, known: prior, limit: 3, curveFingerprints: previous ? [previous] : [] });
  };
  try {
    const first = run(base);
    expect(first).toMatchObject({ status: 'repair-candidate', curveFingerprint: expect.stringMatching(/^v1:/u) });
    const fingerprint = first.curveFingerprint as string;
    const renameShot = new ShotService().rename(base, shot.id, '只是镜头改名');
    const renameActor = { ...base, characters: base.characters.map(actor => actor.id === actorId ? { ...actor, name: '只是演员改名' } : actor) };
    const renameLayer = { ...base, shots: base.shots.map(row => row.id !== shot.id ? row : {
      ...row, layers: row.layers.map(layer => layer.id === scope.layerId ? { ...layer, name: '只是图层标签改名' } : layer),
    }) };
    const renameBackground = { ...base, shots: base.shots.map(row => row.id !== shot.id ? row : {
      ...row, layers: row.layers.map(layer => layer.id === scope.layerId ? layer : { ...layer, name: '旁边图层改名' }),
    }) };
    const renameMarkers = { ...base, shots: base.shots.map(row => row.id !== shot.id ? row : {
      ...row, timelineMarkers: row.timelineMarkers?.map(marker => ({ ...marker, name: '支撑标签改名' })),
    }) };
    const renameGround = { ...base, shots: base.shots.map(row => row.id !== shot.id ? row : {
      ...row, layers: row.layers.map(layer => layer.id !== ground.layerId ? layer : { ...layer,
        contactMarks: layer.contactMarks?.map(mark => ({ ...mark, name: '同一平台改名' })) }),
    }) };
    const renameAction = { ...base, characters: base.characters.map(actor => actor.id === actorId && actor.mode === 'adaptive-parts'
      ? { ...actor, actions: actor.actions?.map(action => ({ ...action, name: '同一动作改名' })) } : actor) };
    for (const variant of [base, renameShot, renameActor, renameLayer, renameBackground, renameMarkers, renameGround, renameAction]) {
      expect(run(await saveAndReopenProject(variant), fingerprint)).toMatchObject({
        status: 'repair-stopped', reason: 'oscillation', attempts: 2,
      });
    }
    const changedTiming = new ShotService().setDuration(base, shot.id, shot.durationMs + 100);
    expect(run(changedTiming, fingerprint)).toMatchObject({ status: 'repair-candidate', attempts: 2 });
    const digest = (value: unknown) => createHash('sha256').update(stableReceiptJson(value)).digest('hex');
    const legacyBasis = digest([shot, base.characters.find(actor => actor.id === actorId),
      scope.sourceEventId, scope.footBoneId, base.fps, base.width, base.height]);
    const legacyNative = repairNativeDelta(base, rehearseFootContact(base, {
      ...input, supportLayerId: ground.layerId, supportMarkId: ground.markId,
    }), scope);
    expect(run(base, 'v1:' + digest([legacyBasis, legacyNative]))).toMatchObject({ status: 'repair-stopped', reason: 'oscillation' });
  } finally { editorProjectStore.clear(); }
});
