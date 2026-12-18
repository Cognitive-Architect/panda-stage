import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ProjectSchema, characterEndEffectorLayerStageMatrix, evaluateShotAtTime } from '../../src/domain';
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
