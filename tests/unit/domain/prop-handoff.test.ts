import { randomUUID } from 'node:crypto';
import { executeDesktopAutomation } from '../../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../../src/shared/desktop-automation-api';
import { characterEndEffectorLayerStageMatrix } from '../../../src/domain/character-end-effector-lock';
import { createCharacterPartAnimationClip } from '../../../src/domain/character-part-animation';
import { pointThroughContactMatrix } from '../../../src/domain/services/LayerContactMarkService';
import { LayerMotionService } from '../../../src/domain/services/LayerMotionService';
import { CharacterBoneService } from '../../../src/domain/services/CharacterBoneService';
import { describe, expect, it } from 'vitest';
import { evaluateShotAtTime } from '../../../src/domain/evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix, resolveLayerParentBindingAtTime } from '../../../src/domain/layer-parent-space';
import { orderedEffectDefaults } from '../../../src/domain/models/layerEffectStack';
import type { Layer } from '../../../src/domain/models/layer';
import { ProjectSchema } from '../../../src/domain/models/project';
import { HandoffReachError, planAuthoredPropCatch, planPropHandoff } from '../../../src/domain/services/PropHandoffService';
import { upsertCharacterActionEvent } from '../../../src/domain/services/CharacterActionEventService';
import { ShotService } from '../../../src/domain/services/ShotService';
import { exportFrameTimeMs, frameTimeMs } from '../../../src/domain/timeline/frame-grid';
import { mapProjectTime } from '../../../src/domain/selectors/projectTime';
import { evaluateFormalExportFrame } from '../../../src/export-renderer/evaluateExportShotAtTime';
import { handoffFixture } from '../../helpers/propHandoffFixture';
import { contactRun, performanceCheckpoints } from '../../../src/domain/scene/performanceReview';

describe('local prop handoff', () => {
  it('keeps the original pose and identifies the first missed grip or a locked giver', () => {
    const { project, shotId, input } = handoffFixture();
    const shot = project.shots.find(row => row.id === shotId)!;
    const giver = shot.layers.find(row => row.id === input.first.actorId)!;
    giver.locked = true;
    expect(() => planPropHandoff(project, shotId, input)).toThrow('已锁定');
    giver.locked = false;
    giver.x -= 400;
    const original = structuredClone(project);
    try {
      planPropHandoff(project, shotId, input);
      expect.fail('out of reach');
    } catch (error) {
      expect(error).toBeInstanceOf(HandoffReachError);
      expect(error).toMatchObject({ shotId, propId: input.propId, frame: input.first.graspFrame });
    }
    expect(project).toEqual(original);
  });
  it('allows the supporting grip only during the shared hold, including the lead switch', () => {
    const { project, shotId, input } = handoffFixture();
    const { project: trial, checkpoints } = planPropHandoff(project, shotId, input);
    expect(checkpoints.map(row => row.frame)).toEqual([1, 2, 4, 7, 10, 14]);
    const shot = trial.shots.find(row => row.id === shotId)!;
    const cues = performanceCheckpoints(shot, trial.fps);
    for (const step of checkpoints) expect(cues.find(c => c.frame === step.frame)?.labels).toContain(step.label);
    for (const grip of [input.first, input.second]) {
      const actor = shot.layers.find(l => l.id === grip.actorId)!;
      const palm = { kind: 'grip' as const, id: randomUUID(), name: '掌心', anchorBoneId: grip.handId, start: { x: 0, y: 0 } };
      actor.contactMarks = [palm];
      const run = (markId: string) => contactRun(trial, shot, { first: 2, last: 7,
        hand: { layerId: actor.id, markId: palm.id }, prop: { layerId: input.propId, markId } });
      expect(run(grip.markId).slice(0, 5).every(f => f.status === 'confirmed')).toBe(true);
      const other = grip === input.first ? input.second : input.first;
      expect(run(other.markId).some(f => f.reason === 'wrong-owner')).toBe(true);
      if (grip === input.first) expect(run(grip.markId).at(-1)?.reason).toBe('wrong-owner');
    }
  });
  it('preserves the handoff pose then follows the selected receiver support through a leg move, reopen and replan', () => {
    const { project, shotId, input, supportBone, handPart } = handoffFixture({ withSupportPart: true });
    const actor = project.characters.find(row => row.mode === 'adaptive-parts')!;
    if (actor.mode !== 'adaptive-parts') throw Error('expected rig');
    const supportPartId = actor.bones!.find(b => b.id === supportBone)!.partId!;
    const placement = { ...input, releaseMode: 'place' as const, releasePush: undefined, supportPartId };
    const service = new CharacterBoneService();
    const staged = [10, 14].reduce((draft, frame) => service.applyBonePose(draft,
      { shotId, layerId: input.second.actorId, boneId: supportBone!, timeMs: frameTimeMs(frame), autoKey: true },
      { 'transform.offsetX': (frame - 10) * 3 }), project);
    const plan = planPropHandoff(staged, shotId, placement);
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(plan.project)));
    const shot = reopened.shots.find(row => row.id === shotId)!;
    const prop = shot.layers.find(row => row.id === input.propId)!;
    expect(prop.contactPasses?.[0]?.handoffTiming?.supportPartId).toBe(supportPartId);
    expect(resolveLayerParentBindingAtTime(prop, frameTimeMs(9)).parentAttachment).toBeUndefined();
    expect(resolveLayerParentBindingAtTime(prop, frameTimeMs(10))).toMatchObject({
      parentLayerId: input.second.actorId, parentAttachment: { target: { kind: 'character-part', partId: supportPartId } },
    });
    const sample = (frame: number) => evaluatedLayerWorldMatrix(evaluateShotAtTime(shot, frameTimeMs(frame), reopened)
      .layers.find(l => l.id === input.propId)!);
    expect(sample(10).tx).toBeCloseTo(plan.launch.x, 5);
    const center = createCharacterPartAnimationClip(reopened, shotId, input.second.actorId).adaptiveBasis.fixedCharacterCenter;
    const supportAt = (frame: number) => {
      const actor = evaluateShotAtTime(shot, frameTimeMs(frame), reopened).layers.find(l => l.id === input.second.actorId)!;
      const bone = actor.characterBonePose!.find(row => row.boneId === supportBone)!.world;
      return pointThroughContactMatrix(characterEndEffectorLayerStageMatrix(actor, center), { x: bone.tx, y: bone.ty });
    };
    const shift = supportAt(14).x - supportAt(10).x;
    expect(shift).toBeGreaterThan(1);
    expect(sample(14).tx - sample(10).tx).toBeCloseTo(shift, 4);
    expect(planPropHandoff(reopened, shotId, placement).changes.at(-1)?.ownerId).toBe(input.second.actorId);
    expect(() => planPropHandoff(staged, shotId, { ...placement, supportPartId: handPart })).toThrow(/松开的手/);
    expect(() => planPropHandoff(staged, shotId, { ...placement, releaseMode: undefined })).toThrow(/放稳/);
  });
  it('plays two named hand contacts, preserves hand authoring and flies on the native editable track', () => {
    const { project, shotId, input } = handoffFixture();
    const plan = planPropHandoff(project, shotId, input);
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(plan.project)));
    const shot = reopened.shots.find(row => row.id === shotId)!;
    expect(reopened.characters).toEqual(project.characters);
    for (const actorId of [input.first.actorId, input.second.actorId]) {
      expect(shot.layers.find(row => row.id === actorId)?.shotMotion)
        .toEqual(project.shots.find(row => row.id === shotId)?.layers.find(row => row.id === actorId)?.shotMotion);
    }
    expect(plan.maxResidual).toBeLessThanOrEqual(2);
    expect(plan.changes.map(row => row.ownerId)).toEqual([input.first.actorId, input.second.actorId, null]);
    const pose = (frame: number) => evaluateShotAtTime(shot, frameTimeMs(frame), reopened).layers;
    const prop = (frame: number) => evaluatedLayerWorldMatrix(pose(frame).find(row => row.id === input.propId)!);
    expect(prop(11).tx - prop(10).tx).toBeCloseTo(8);
    expect(prop(11).ty - prop(10).ty).toBeCloseTo(-3);
    const released = pose(7).find(layer => layer.id === input.first.actorId);
    expect(released?.endEffectorResiduals).toBeUndefined();
    const swapped = planPropHandoff(project, shotId, { ...input, first: { ...input.first, releaseFrame: 10 },
      second: { ...input.second, releaseFrame: 7 } });
    expect(swapped.changes.map(row => row.ownerId)).toEqual([input.first.actorId, input.second.actorId, input.first.actorId, null]);
  });

  it('rejects different-start overlaps without retracting an accepted ordinary handoff', () => {
    const { project, shotId, input } = handoffFixture();
    const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(planPropHandoff(project, shotId, input).project)));
    const before = JSON.stringify(saved);
    const shifted = (start: number) => ({
      ...input, first: { ...input.first, graspFrame: start, releaseFrame: start + 6 },
      second: { ...input.second, graspFrame: start + 1, releaseFrame: start + 9 },
      leadSwitchFrame: start + 3, flightEndFrame: start + 13,
    });
    expect(() => planPropHandoff(saved, shotId, shifted(13))).toThrow('交接重叠');
    expect(JSON.stringify(saved)).toBe(before);
    const reedit = planPropHandoff(saved, shotId, { ...input, first: { ...input.first, releaseFrame: 10 },
      second: { ...input.second, releaseFrame: 7 } });
    expect(reedit.changes.find(row => row.frame === 7)?.ownerId).toBe(input.first.actorId);
    const sequenceId = crypto.randomUUID(), occurrenceId = crypto.randomUUID();
    const duration = saved.shots.find(row => row.id === shotId)!.durationMs;
    const staged = { ...saved, activeEditorialSequenceId: sequenceId, editorialSequences: [
      { id: sequenceId, name: '原交接', occurrences: [{ id: occurrenceId, shotId, sourceInMs: 0, sourceOutMs: duration }] },
    ] };
    expect(planPropHandoff(staged, shotId, { ...input, editorialCut: { sequenceId, occurrenceId, frame: 8 } }).split)
      .toMatchObject({ sequenceId, leftOccurrenceId: occurrenceId });
  });

  it('refuses unreachable grip instead of recording a successful invented handoff', () => {
    const { project, shotId, input } = handoffFixture();
    const moved = ProjectSchema.parse({ ...project, shots: project.shots.map(shot => shot.id !== shotId ? shot : {
      ...shot, layers: shot.layers.map(row => row.id !== input.second.actorId ? row : { ...row, x: row.x + 1000 }),
    }) });
    expect(() => planPropHandoff(moved, shotId, input)).toThrow('第二握点');
  });
  it('continues a detached flying prop exactly once into the next cut and refuses an unverified first pose', () => {
    const { project, shotId, input } = handoffFixture();
    const bounded = ProjectSchema.parse({ ...project, shots: project.shots.map(row => row.id === shotId
      ? { ...row, durationMs: frameTimeMs(15) } : row) });
    const copied = new ShotService().duplicate(bounded, shotId);
    const source = copied.shots.find(row => row.id === shotId)!;
    const next = copied.shots[copied.shots.indexOf(source) + 1]!;
    const propId = next.layers[source.layers.findIndex(row => row.id === input.propId)]!.id;
    const cut = { shotId: next.id, propId, afterFrame: 14, ownerId: null };
    expect(() => planPropHandoff(copied, shotId, { ...input, cut })).toThrow('不接续');
    const plan = planPropHandoff(copied, shotId, { ...input, cut: { ...cut, carry: true } });
    expect(plan.transfer).toMatchObject({ propId, carried: true });
    const originalProp = source.layers.find(row => row.id === input.propId)!;
    const withCopy = (opacity: number) => {
      const id = randomUUID(), time = frameTimeMs(cut.afterFrame);
      return ProjectSchema.parse({ ...copied, shots: copied.shots.map(row => row !== source ? row : {
        ...row, layers: [...row.layers, { ...originalProp, id, opacity, visible: false }],
        timelineEvents: [...row.timelineEvents, { id: randomUUID(), type: 'visibility', layerId: id,
          startMs: time, endMs: time, visible: true }],
      }) });
    };
    expect(() => planPropHandoff(withCopy(1), shotId, { ...input, cut: { ...cut, carry: true } }))
      .toThrow('切镜前必须只有一个可见的道具实例');
    expect(planPropHandoff(withCopy(0), shotId, { ...input, cut: { ...cut, carry: true } }).transfer)
      .toMatchObject({ propId, carried: true });
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(plan.project)));
    const target = reopened.shots.find(row => row.id === next.id)!;
    const observe = (frame: number) => evaluatedLayerWorldMatrix(evaluateShotAtTime(target, frameTimeMs(frame), reopened)
      .layers.find(row => row.id === propId)!);
    expect(observe(1).tx - observe(0).tx).toBeCloseTo(8);
    expect(observe(1).ty - observe(0).ty).toBeCloseTo(-3);
    expect(target.layers.filter(layer => layer.id !== propId)).toEqual(next.layers.filter(layer => layer.id !== propId));
  });

  it('counts the selected prop at actual hard-cut samples and while both actors are gripping', () => {
    const { project, shotId, input } = handoffFixture();
    const cutMs = 600;
    const bounded = ProjectSchema.parse({ ...project, shots: project.shots.map(shot => shot.id === shotId
      ? { ...shot, durationMs: cutMs } : shot) });
    const copied = new ShotService().duplicate(bounded, shotId);
    const source = copied.shots.find(row => row.id === shotId)!;
    const next = copied.shots[copied.shots.indexOf(source) + 1]!;
    const prop = source.layers.find(row => row.id === input.propId)!;
    const propId = next.layers[source.layers.indexOf(prop)]!.id;
    const cut = { shotId: next.id, propId, afterFrame: 14, ownerId: null, carry: true as const };
    const run = (model: typeof project) => planPropHandoff(model, shotId, { ...input, cut });
    expect(run(copied).transfer).toMatchObject({ propId, carried: true });
    const countPicture = (model: typeof project, frame: number, expectedLocal: number, ids: string[]) => {
      const at = mapProjectTime(model, exportFrameTimeMs(frame, model.fps));
      expect(at.shotLocalTimeMs).toBe(expectedLocal);
      return evaluateFormalExportFrame(model, at.shot!, at.shotLocalTimeMs, []).evaluatedShot.layers
        .filter(row => ids.includes(row.id) && row.opacity > 0.01).length;
    };
    const duplicate = randomUUID();
    const fadeIn = ProjectSchema.parse({ ...copied, shots: copied.shots.map(row => row !== next ? row : {
      ...row, layers: [...row.layers, { ...prop, id: duplicate, opacity: 0 }],
      timelineEvents: [...row.timelineEvents, { id: randomUUID(), layerId: duplicate, type: 'opacity',
        startMs: 0, endMs: 42, from: 0, to: 1, easing: 'linear' }],
    }) });
    expect(countPicture(fadeIn, 15, 25, [propId, duplicate])).toBe(2);
    expect(() => run(fadeIn)).toThrow('切镜后必须只有一个可见的道具实例');

    const withLeadIn = ProjectSchema.parse({ ...copied, shots: [
      { ...source, id: randomUUID(), durationMs: 525, layers: [], backgroundLayerId: null, timelineEvents: [], audioClips: [], dialogues: [] },
      ...copied.shots.map(row => row !== source ? row : { ...row, timelineEvents: [...row.timelineEvents,
        { id: randomUUID(), layerId: prop.id, type: 'visibility', startMs: 551, endMs: 551, visible: false },
        { id: randomUUID(), layerId: prop.id, type: 'visibility', startMs: 570, endMs: 570, visible: true },
      ] }),
    ] });
    expect(countPicture(withLeadIn, 26, 558, [prop.id])).toBe(0);
    expect(() => run(withLeadIn)).toThrow('切镜前必须只有一个可见的道具实例');

    const doubleGrip = ProjectSchema.parse({ ...copied, shots: copied.shots.map(row => row !== source ? row : {
      ...row, layers: [...row.layers, { ...prop, id: duplicate, visible: false }],
      timelineEvents: [...row.timelineEvents,
        { id: randomUUID(), layerId: duplicate, type: 'visibility', startMs: frameTimeMs(4), endMs: frameTimeMs(4), visible: true },
        { id: randomUUID(), layerId: duplicate, type: 'visibility', startMs: frameTimeMs(6), endMs: frameTimeMs(6), visible: false },
      ],
    }) });
    expect(countPicture(doubleGrip, 5, exportFrameTimeMs(5), [prop.id, duplicate])).toBe(2);
    expect(() => run(doubleGrip)).toThrow('共握第 4 帧必须只有一个可见的道具实例');
  });

  it('rejects a second prop on exact output samples of overlap and the frames flanking final release', () => {
    const { project, shotId, input } = handoffFixture();
    const source = project.shots.find(row => row.id === shotId)!;
    const prop = source.layers.find(row => row.id === input.propId)!;
    const duplicate = randomUUID();
    const withVisibleWindow = (startMs: number, endMs: number) => ProjectSchema.parse({
      ...project, shots: project.shots.map(row => row !== source ? row : {
        ...row, layers: [...row.layers, { ...prop, id: duplicate, x: prop.x + 230, visible: false }],
        timelineEvents: [
          ...row.timelineEvents,
          { id: randomUUID(), layerId: duplicate, type: 'visibility', startMs, endMs: startMs, visible: true },
          { id: randomUUID(), layerId: duplicate, type: 'visibility', startMs: endMs, endMs, visible: false },
        ],
      }),
    });
    expect(planPropHandoff(project, shotId, input).changes).toHaveLength(3);
    expect(exportFrameTimeMs(4)).toBe(166);
    expect(frameTimeMs(4)).toBe(167);
    for (const [frame, start, end] of [[4, 150, 167], [9, 374, 376], [11, 457, 459]] as const) {
      const candidate = withVisibleWindow(start, end);
      const before = JSON.stringify(candidate);
      const at = mapProjectTime(candidate, exportFrameTimeMs(frame, candidate.fps));
      const rendered = evaluateFormalExportFrame(candidate, at.shot!, at.shotLocalTimeMs, []).evaluatedShot;
      expect(rendered.layers.find(row => row.id === duplicate)?.visible).toBe(true);
      expect(() => planPropHandoff(candidate, shotId, input)).toThrow(
        new RegExp('成片第 ' + frame + ' 帧必须只有一个可见的道具实例', 'u'));
      expect(JSON.stringify(candidate)).toBe(before);
    }
    const sequenceId = randomUUID();
    const split = ProjectSchema.parse({ ...withVisibleWindow(374, 376), activeEditorialSequenceId: sequenceId,
      editorialSequences: [{ id: sequenceId, name: '同镜头连续剪开', occurrences: [
        { id: randomUUID(), shotId, sourceInMs: 0, sourceOutMs: 417 },
        { id: randomUUID(), shotId, sourceInMs: 417, sourceOutMs: source.durationMs },
      ] }],
    });
    expect(planPropHandoff({ ...split, shots: project.shots }, shotId, input).changes).toHaveLength(3);
    expect(() => planPropHandoff(split, shotId, input)).toThrow('成片第 9 帧必须只有一个可见的道具实例');

    const spike = withVisibleWindow(532, 534);
    const lead = { ...source, id: randomUUID(), durationMs: 525, layers: [], backgroundLayerId: null,
      timelineEvents: [], audioClips: [], dialogues: [] };
    const faster = ProjectSchema.parse({ ...spike, shots: [lead, ...spike.shots], activeEditorialSequenceId: sequenceId,
      editorialSequences: [{ id: sequenceId, name: '松手后加速', occurrences: [
        { id: randomUUID(), shotId: lead.id, sourceInMs: 0, sourceOutMs: lead.durationMs },
        { id: randomUUID(), shotId, sourceInMs: 0, sourceOutMs: 417 },
        { id: randomUUID(), shotId, sourceInMs: 417, sourceOutMs: source.durationMs, rate: 2 },
      ] }],
    });
    const next = mapProjectTime(faster, exportFrameTimeMs(24, faster.fps));
    expect(next.shotLocalTimeMs).toBe(533);
    expect(evaluateFormalExportFrame(faster, next.shot!, next.shotLocalTimeMs, []).evaluatedShot.layers
      .filter(row => row.id === prop.id || row.id === duplicate)).toHaveLength(2);
    expect(() => planPropHandoff(faster, shotId, input)).toThrow('成片第 24 帧必须只有一个可见的道具实例');

    const betweenNativeFrames = withVisibleWindow(199, 201);
    expect(planPropHandoff(betweenNativeFrames, shotId, input).changes).toHaveLength(3);
    for (const outputFps of [30, 60] as const) {
      const frame = outputFps / 5;
      expect(exportFrameTimeMs(frame, outputFps)).toBe(200);
      expect(() => planPropHandoff(betweenNativeFrames, shotId, { ...input, outputFps })).toThrow(
        '成片第 ' + frame + ' 帧必须只有一个可见的道具实例');
    }

  });

  it('ignores an entirely out-of-frame spare, but still rejects a partly framed or zoomed-in duplicate', () => {
    const { project, shotId, input } = handoffFixture();
    const source = project.shots.find(row => row.id === shotId)!;
    const prop = source.layers.find(row => row.id === input.propId)!;
    const duplicate = randomUUID();
    const withSpare = (x: number, camera?: typeof source.camera, appearance?: Partial<Layer>) => ProjectSchema.parse({
      ...project, shots: project.shots.map(row => row !== source ? row : {
        ...row, camera, layers: [...row.layers, { ...prop, id: duplicate, x, ...appearance }],
      }),
    });
    expect(planPropHandoff(withSpare(4000), shotId, input).changes).toHaveLength(3);
    const grade = { effectStack: [{ id: randomUUID(), enabled: true, settings: orderedEffectDefaults.grade }] };
    expect(planPropHandoff(withSpare(4000, undefined, grade), shotId, input).changes).toHaveLength(3);
    expect(() => planPropHandoff(withSpare(prop.x, undefined, grade), shotId, input)).toThrow('只有一个可见的道具');
    const silhouette = { effectStack: [{ id: randomUUID(), enabled: true, settings: orderedEffectDefaults.silhouette }] };
    expect(planPropHandoff(withSpare(4000, undefined, silhouette), shotId, input).changes).toHaveLength(3);
    expect(() => planPropHandoff(withSpare(1100, undefined, silhouette), shotId, input)).toThrow('只有一个可见的道具');
    const rotated = { y: 2000, rotationDeg: -45 };
    expect(planPropHandoff(withSpare(2800, undefined, rotated), shotId, input).changes).toHaveLength(3);
    expect(() => planPropHandoff(withSpare(project.width, undefined, { ...rotated, y: project.height }), shotId, input))
      .toThrow('只有一个可见的道具');
    expect(() => planPropHandoff(withSpare(4000, undefined, {
      effectStack: [{ id: randomUUID(), enabled: true, settings: orderedEffectDefaults.shadow }],
    }), shotId, input)).toThrow('只有一个可见的道具');

    expect(() => planPropHandoff(withSpare(project.width + 20), shotId, input)).toThrow('只有一个可见的道具');
    const key = { timeMs: 0, centerX: 500, centerY: prop.y, zoom: 4, rotationDeg: 0, interpolationToNext: 'linear' as const };
    const camera = { mode: 'manual' as const, keys: [key] };
    expect(planPropHandoff(withSpare(1850, camera), shotId, input).changes).toHaveLength(3);
    expect(() => planPropHandoff(withSpare(1850, { ...camera, keys: [{ ...key, centerX: 1500 }] }), shotId, input))
      .toThrow('只有一个可见的道具');
    const outside = { ...camera, keys: [{ ...key, centerX: 2400 }] };
    expect(() => planPropHandoff(withSpare(4000, outside, grade), shotId, input)).toThrow('只有一个可见的道具');
    expect(() => planPropHandoff(withSpare(2400, outside, grade), shotId, input)).toThrow('只有一个可见的道具');
  });

  it('uses a custom bone name only when the rig explicitly and uniquely maps that leaf to a hand', () => {
    const { project, shotId, input } = handoffFixture();
    const relabel = (label: string, semanticSlot: 'hand.R' | 'foot.R' | undefined) => ProjectSchema.parse({
      ...project, characters: project.characters.map(character => character.mode !== 'adaptive-parts' ? character : {
        ...character, bones: character.bones?.map(bone => bone.id !== input.first.handId ? bone : {
          ...bone, name: label, semanticSlot,
        }),
      }),
    });
    expect(() => planPropHandoff(relabel('左手道具', 'foot.R'), shotId, input)).toThrow('唯一显式');
    expect(() => planPropHandoff(relabel('右手', undefined), shotId, input)).toThrow('唯一显式');
    expect(planPropHandoff(relabel('自定义接点', 'hand.R'), shotId, input).changes).toHaveLength(3);
  });

  it('does not claim contact for a visually absent actor or a different depth plane', () => {
    const { project, shotId, input } = handoffFixture();
    for (const patch of [{ opacity: 0 }, { depth: 5 }]) {
      const changed = ProjectSchema.parse({ ...project, shots: project.shots.map(shot => shot.id !== shotId ? shot : {
        ...shot, layers: shot.layers.map(row => row.id === input.second.actorId ? { ...row, ...patch } : row),
      }) });
      expect(() => planPropHandoff(changed, shotId, input)).toThrow('opacity' in patch ? '没有可用的世界姿态' : '不同层深');
    }
  });

  it('rejects a hidden mapped palm for an otherwise valid placement, retaining legacy bone-only grips', () => {
    const { project, shotId, input, handPart } = handoffFixture();
    const placement = { ...input, releaseMode: 'place' as const, releasePush: undefined };
    const hidden = ProjectSchema.parse({ ...project, shots: project.shots.map(shot => shot.id !== shotId ? shot : {
      ...shot, layers: shot.layers.map(row => row.id !== input.second.actorId ? row : {
        ...row, characterPartOverrides: { ...row.characterPartOverrides, [handPart]: { visible: false } },
      }),
    }) });
    expect(() => planPropHandoff(hidden, shotId, placement)).toThrow(/第 2 帧.*手掌不可见/u);
    const legacy = ProjectSchema.parse({ ...project, characters: project.characters.map(character => character.mode !== 'adaptive-parts' ? character : {
      ...character, bones: character.bones?.map(bone => bone.id === input.second.handId ? { ...bone, partId: undefined } : bone),
    }) });
    expect(planPropHandoff(legacy, shotId, placement).releaseMode).toBe('place');
    expect(planPropHandoff(project, shotId, placement).releaseMode).toBe('place');
    expect(hidden.shots.find(row => row.id === shotId)!.layers.find(row => row.id === input.propId)?.parentKeys).toBeUndefined();
  });

  it('preserves actual instance-private hand work locally but refuses a duplicate that would silently rebind it', () => {
    const { project, shotId, input } = handoffFixture();
    const character = project.characters.find(row => row.mode === 'adaptive-parts')!;
    if (character.mode !== 'adaptive-parts') throw new Error('Fixture must be adaptive');
    const sharedId = crypto.randomUUID(), privateId = crypto.randomUUID();
    const sequenceId = crypto.randomUUID(), occurrenceId = crypto.randomUUID();
    const shot = project.shots.find(row => row.id === shotId)!;
    const hand = character.bones!.find(bone => bone.id === input.second.handId)!;
    const partId = hand.partId!;
    const record = (id: string, name: string, value: number) => ({
      id, name, kind: 'layered', tracks: [{ partId, property: 'transform.rotationDeg',
        keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' }, { timeMs: 1000, value, interpolationToNext: 'linear' }],
      }],
    });
    const setup = ProjectSchema.parse({ ...project, activeEditorialSequenceId: sequenceId,
      editorialSequences: [{ id: sequenceId, name: '原剪辑', occurrences: [{ id: occurrenceId, shotId, sourceInMs: 0, sourceOutMs: shot.durationMs }] }],
      characters: project.characters.map(row => row.id !== character.id ? row : { ...row, actions: [
        record(sharedId, '共享示意', 0), { ...record(privateId, '人物手修', 6), originActionId: sharedId,
          instanceScope: { layerId: input.second.actorId } },
      ] }),
    });
    const edited = upsertCharacterActionEvent(setup, shotId, input.second.actorId, { actionId: privateId, startMs: 0, endMs: 1000 });
    expect(planPropHandoff(edited, shotId, input).project.shots.find(row => row.id === shotId)?.timelineEvents)
      .toEqual(edited.shots.find(row => row.id === shotId)?.timelineEvents);
    expect(() => planPropHandoff(edited, shotId, { ...input, editorialCut: { frame: 6, sequenceId, occurrenceId } }))
      .toThrow('含私有实例动作');
  });

});

it('catches an already authored flight without snapping and holds the real hand part until release', () => {
  const { project, shotId, input } = handoffFixture();
  const shot = project.shots.find(row => row.id === shotId)!;
  const prop = shot.layers.find(row => row.id === input.propId)!;
  const grip = prop.contactMarks!.find(row => row.id === input.second.markId)!;
  const frame = 12, releaseFrame = 16, launchFrame = 8;
  const center = createCharacterPartAnimationClip(project, shotId, input.second.actorId).adaptiveBasis.fixedCharacterCenter;
  const getLayer = (at: number, id: string) => evaluateShotAtTime(shot, frameTimeMs(at), project).layers.find(row => row.id === id)!;
  const receiver = getLayer(frame, input.second.actorId), leaf = receiver.characterBonePose!.find(row => row.boneId === input.second.handId)!.world;
  const hand = pointThroughContactMatrix(characterEndEffectorLayerStageMatrix(receiver, center), { x: leaf.tx, y: leaf.ty });
  const original = evaluatedLayerWorldMatrix(getLayer(frame, prop.id));
  const authoredGrip = pointThroughContactMatrix(original, grip.start);
  const start = evaluatedLayerWorldMatrix(getLayer(launchFrame, prop.id));
  const endpoint = { x: hand.x - authoredGrip.x + original.tx, y: hand.y - authoredGrip.y + original.ty };
  const flow = new LayerMotionService().applyStagedPositionSamples(project, { shotId, layerId: prop.id }, [
    { timeMs: frameTimeMs(launchFrame), point: { x: start.tx, y: start.ty } },
    { timeMs: frameTimeMs(frame), point: endpoint },
  ], false);
  const command = { propId: prop.id, receiverId: input.second.actorId, handId: input.second.handId,
    markId: grip.id, frame, releaseFrame };
  expect(() => planAuthoredPropCatch(flow, shotId, { ...command, frame: frame - 1 })).toThrow('没有在指定帧首次对上');
  const pulseAt = frameTimeMs(13) + 5;
  const hiddenPulse = ProjectSchema.parse({ ...flow, shots: flow.shots.map(row => row.id !== shotId ? row : { ...row,
    timelineEvents: [...row.timelineEvents, { id: randomUUID(), type: 'visibility', layerId: prop.id,
      startMs: pulseAt, endMs: pulseAt + 3, visible: false }],
  }) });
  expect(() => planAuthoredPropCatch(hiddenPulse, shotId, command)).toThrow('没有可用的世界姿态');
  expect(hiddenPulse.shots.find(row => row.id === shotId)!.layers.find(row => row.id === prop.id)?.parentKeys).toBeUndefined();
  // The catch frame still has visible art and a solved same-depth wrist, but
  // an existing Character Action hides that exact palm on the next held frame.
  const character = flow.characters.find(row => row.mode === 'adaptive-parts' &&
    row.bones?.some(bone => bone.id === command.handId));
  if (character?.mode !== 'adaptive-parts') throw new Error('Fixture requires a mapped adaptive palm.');
  const actionId = randomUUID(), partId = character.bones!.find(bone => bone.id === command.handId)!.partId!;
  const actionProject = ProjectSchema.parse({ ...flow, characters: flow.characters.map(row => row.id !== character.id ? row : {
    ...row, actions: [{ id: actionId, name: '遮住手掌', kind: 'layered', tracks: [{ partId, property: 'appearance.visible',
      keys: [{ timeMs: 0, value: 1, interpolationToNext: 'step' }, { timeMs: frameTimeMs(13), value: 0, interpolationToNext: 'step' }],
    }] }],
  }) });
  const hiddenPalm = upsertCharacterActionEvent(actionProject, shotId, command.receiverId, {
    actionId, startMs: 0, endMs: 1000,
  });
  expect(() => planAuthoredPropCatch(hiddenPalm, shotId, command)).toThrow(/第 13 帧.*手掌不可见/u);
  expect(hiddenPalm.shots.find(row => row.id === shotId)!.layers.find(row => row.id === prop.id)?.parentKeys).toBeUndefined();
  const result = planAuthoredPropCatch(flow, shotId, command);
  expect(result).toMatchObject({ status: 'planned', frame, releaseFrame, receiverId: command.receiverId });
  expect(result.contactGapPx).toBeCloseTo(0);
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(result.project)));
  const after = reopened.shots.find(row => row.id === shotId)!;
  const nextProp = after.layers.find(row => row.id === prop.id)!;
  expect(after.layers.filter(row => row.id !== prop.id)).toEqual(flow.shots.find(row => row.id === shotId)!.layers.filter(row => row.id !== prop.id));
  expect(nextProp.shotMotion).toEqual(flow.shots.find(row => row.id === shotId)!.layers.find(row => row.id === prop.id)?.shotMotion);
  expect([17, 16, 15, 13, 12, 11].map(at => resolveLayerParentBindingAtTime(nextProp, frameTimeMs(at)).parentLayerId ?? null))
    .toEqual([null, null, command.receiverId, command.receiverId, command.receiverId, null]);
  expect(nextProp.parentKeys?.[0]?.parentAttachment?.target).toMatchObject({ kind: 'character-part' });
  editorProjectStore.open('authored-catch.pandastage', flow);
  try {
    const before = editorProjectStore.getSnapshot()!;
    const session = { sessionId: randomUUID(), projectId: flow.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    let preview: typeof flow | undefined;
    const invoke = (name: 'prop.handoff.catch.plan' | 'prop.handoff.catch.apply') =>
      executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({ sessionId: session.sessionId,
        requestId: randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test',
        command: { name, session, shotId, expectedRevision: before.revision, input: command,
          ...(name.endsWith('.plan') && { previewInEditor: true }) },
      }), candidate => { preview = candidate; return true; });
    expect(invoke('prop.handoff.catch.plan')).toMatchObject({ ok: true, data: { previewed: true } });
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(invoke('prop.handoff.catch.apply')).toMatchObject({ ok: true, data: { status: 'applied' } });
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(preview!.shots);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(flow.shots);
  } finally { editorProjectStore.clear(); }
});

it('repairs only an explicitly authorised one-hand hold, preserving release and the free trajectory', () => {
  const { project, shotId, input } = handoffFixture();
  const shot = project.shots.find(row => row.id === shotId)!;
  const object = shot.layers.find(row => row.id === input.propId)!;
  const mark = object.contactMarks!.find(row => row.id === input.second.markId)!;
  const frame = 12, releaseFrame = 16;
  const center = createCharacterPartAnimationClip(project, shotId, input.second.actorId).adaptiveBasis.fixedCharacterCenter;
  const at = (source: typeof project, timeMs: number, id: string) => evaluateShotAtTime(source.shots.find(row => row.id === shotId)!, timeMs, source).layers.find(row => row.id === id)!;
  const align = (f: number) => {
    const t = frameTimeMs(f), actor = at(project, t, input.second.actorId), leaf = actor.characterBonePose!.find(row => row.boneId === input.second.handId)!.world;
    const hand = pointThroughContactMatrix(characterEndEffectorLayerStageMatrix(actor, center), { x: leaf.tx, y: leaf.ty });
    const world = evaluatedLayerWorldMatrix(at(project, t, object.id)), grip = pointThroughContactMatrix(world, mark.start);
    return { x: world.tx + hand.x - grip.x, y: world.ty + hand.y - grip.y };
  };
  const launch = evaluatedLayerWorldMatrix(at(project, frameTimeMs(8), object.id));
  const contact = align(frame), tail = align(releaseFrame);
  const authored = new LayerMotionService().applyStagedPositionSamples(project, { shotId, layerId: object.id }, [
    { timeMs: frameTimeMs(8), point: { x: launch.tx, y: launch.ty } },
    { timeMs: frameTimeMs(frame), point: contact },
    { timeMs: frameTimeMs(frame + 2), point: { x: contact.x + 22, y: contact.y + 11 } },
    { timeMs: frameTimeMs(releaseFrame), point: tail },
    { timeMs: frameTimeMs(releaseFrame + 3), point: { x: tail.x + 31, y: tail.y + 22 } },
  ], false);
  const command = { propId: object.id, receiverId: input.second.actorId, handId: input.second.handId,
    markId: mark.id, frame, releaseFrame, holdRepair: { intent: 'continuous-grip' as const } };
  // A formal receipt lives on the door, not on the actor or candidate prop.
  // Use an independent asset so no same-asset visibility guard can mask this regression.
  const doorAsset = { ...authored.assets.find(row => object.source.kind === 'asset' && row.id === object.source.assetId)!, id: randomUUID(), name: '门' };
  const doorId = randomUUID();
  const doorGrip = { actorLayerId: command.receiverId, sourceEventId: randomUUID(), hingeMarkId: randomUUID(), gripMarkId: randomUUID(),
    handBoneId: command.handId, gripFrame: 13, handoffFrame: 14, releaseFrame: 15, recoveryFrame: 17,
    actionId: randomUUID(), eventId: randomUUID(), releaseMarkerId: randomUUID(), restoreKeyAdded: false, generatedDigest: '0'.repeat(64) };
  const withDoor = (receipt: typeof doorGrip) => ProjectSchema.parse({ ...authored, assets: [...authored.assets, doorAsset],
    shots: authored.shots.map(row => row.id !== shotId ? row : { ...row, layers: [...row.layers,
      { ...object, id: doorId, name: '门', source: { kind: 'asset', assetId: doorAsset.id }, contactMarks: undefined, doorGrip: receipt }] }) });
  expect(() => planAuthoredPropCatch(withDoor(doorGrip), shotId, command)).toThrow(/所选手.*门/u);
  expect(planAuthoredPropCatch(withDoor({ ...doorGrip, gripFrame: 9, handoffFrame: 10, releaseFrame: frame }), shotId, command).holdRepair).toBeDefined();
  expect(planAuthoredPropCatch(withDoor({ ...doorGrip, gripFrame: releaseFrame, handoffFrame: 17, releaseFrame: 18, recoveryFrame: 19 }), shotId, command).holdRepair).toBeDefined();
  expect(planAuthoredPropCatch(withDoor({ ...doorGrip, actorLayerId: input.first.actorId }), shotId, command).holdRepair).toBeDefined();
  expect(planAuthoredPropCatch(withDoor({ ...doorGrip, handBoneId: randomUUID() }), shotId, command).holdRepair).toBeDefined();
  const plan = planAuthoredPropCatch(authored, shotId, command);
  expect(plan.holdRepair).toMatchObject({ basis: 'native-geometry', requiresVisualReview: true, preservedFreeTrajectory: true });
  expect(plan.maxHoldGapPx).toBeLessThanOrEqual(2);
  expect(plan.project.shots.find(row => row.id === shotId)!.layers.filter(row => row.id !== object.id))
    .toEqual(authored.shots.find(row => row.id === shotId)!.layers.filter(row => row.id !== object.id));
  const matrix = (source: typeof authored, ms: number) => evaluatedLayerWorldMatrix(at(source, ms, object.id));
  for (const ms of [frameTimeMs(10), frameTimeMs(frame) - 1, frameTimeMs(releaseFrame), frameTimeMs(releaseFrame) + 1,
    frameTimeMs(releaseFrame + 1), frameTimeMs(releaseFrame + 3)]) expect(matrix(plan.project, ms)).toEqual(matrix(authored, ms));
  expect(matrix(plan.project, frameTimeMs(frame + 2)).tx).not.toBeCloseTo(matrix(authored, frameTimeMs(frame + 2)).tx);
  expect(() => planAuthoredPropCatch(authored, shotId, { ...command, holdRepair: { ...command.holdRepair, occludedFrames: [14] } })).toThrow(/遮挡/u);
  expect(() => planAuthoredPropCatch(authored, shotId, { ...command, holdRepair: { ...command.holdRepair, intentionalSlipFrames: [14] } })).toThrow(/有意/u);
  editorProjectStore.open('hold-repair.pandastage', authored);
  try {
    const before = editorProjectStore.getSnapshot()!;
    const session = { sessionId: randomUUID(), projectId: authored.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    let preview: typeof authored | undefined;
    const invoke = (name: 'prop.handoff.catch.plan' | 'prop.handoff.catch.apply', reviewedVisible?: true) =>
      executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({ sessionId: session.sessionId,
        requestId: randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test',
        command: { name, session, shotId, expectedRevision: before.revision,
          input: { ...command, holdRepair: { ...command.holdRepair, reviewedVisible } },
          ...(name.endsWith('.plan') && { previewInEditor: true }) },
      }), candidate => { preview = candidate; return true; });
    expect(invoke('prop.handoff.catch.plan')).toMatchObject({ ok: true, data: { previewed: true } });
    expect(invoke('prop.handoff.catch.apply')).toMatchObject({ ok: false });
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(invoke('prop.handoff.catch.apply', true)).toMatchObject({ ok: true, data: { status: 'applied' } });
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(preview!.shots);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(authored.shots);
  } finally { editorProjectStore.clear(); }
});

it('switches between two precisely aligned authored primary grips, without adding hand locks or changing free motion', () => {
  const { project, shotId, input } = handoffFixture();
  const shot = project.shots.find(row => row.id === shotId)!;
  const object = shot.layers.find(row => row.id === input.propId)!;
  const first = input.first, second = input.second;
  const frame = 12, switchFrame = 14, releaseFrame = 16;
  const at = (source: typeof project, f: number, layerId: string) =>
    evaluateShotAtTime(source.shots.find(row => row.id === shotId)!, frameTimeMs(f), source).layers.find(row => row.id === layerId)!;
  const align = (source: typeof project, f: number, grip: typeof first) => {
    const center = createCharacterPartAnimationClip(source, shotId, grip.actorId).adaptiveBasis.fixedCharacterCenter;
    const actor = at(source, f, grip.actorId), leaf = actor.characterBonePose!.find(row => row.boneId === grip.handId)!.world;
    const hand = pointThroughContactMatrix(characterEndEffectorLayerStageMatrix(actor, center), { x: leaf.tx, y: leaf.ty });
    const world = evaluatedLayerWorldMatrix(at(source, f, object.id));
    const mark = object.contactMarks!.find(row => row.id === grip.markId)!;
    const point = pointThroughContactMatrix(world, mark.start);
    return { x: world.tx + hand.x - point.x, y: world.ty + hand.y - point.y };
  };
  const out = align(project, switchFrame, first), inc = align(project, switchFrame, second);
  const stationary = ProjectSchema.parse({ ...project, shots: project.shots.map(row => row.id !== shotId ? row : {
    ...row, layers: row.layers.map(layer => layer.id !== second.actorId ? layer : {
      ...layer, x: layer.x + out.x - inc.x, y: layer.y + out.y - inc.y,
    }),
  }) });
  const receiverWorld = evaluatedLayerWorldMatrix(at(stationary, switchFrame, second.actorId));
  const aligned = new LayerMotionService().applyStagedPositionSamples(stationary, { shotId, layerId: second.actorId }, [
    { timeMs: frameTimeMs(switchFrame), point: { x: receiverWorld.tx, y: receiverWorld.ty } },
    { timeMs: frameTimeMs(releaseFrame), point: { x: receiverWorld.tx + 12, y: receiverWorld.ty + 4 } },
  ], false);
  const start = align(aligned, frame, first), tail = align(aligned, releaseFrame, second);
  const authored = new LayerMotionService().applyStagedPositionSamples(aligned, { shotId, layerId: object.id }, [
    { timeMs: frameTimeMs(8), point: { x: start.x - 100, y: start.y - 50 } },
    { timeMs: frameTimeMs(frame - 1), point: { x: start.x - 20, y: start.y - 10 } },
    { timeMs: frameTimeMs(frame), point: start },
    { timeMs: frameTimeMs(switchFrame), point: { x: out.x + 20, y: out.y + 10 } },
    { timeMs: frameTimeMs(releaseFrame), point: tail },
    { timeMs: frameTimeMs(19), point: { x: tail.x + 40, y: tail.y - 30 } },
  ], false);
  const primarySwitch = { receiverId: second.actorId, handId: second.handId, markId: second.markId, frame: switchFrame };
  const command = { propId: object.id, receiverId: first.actorId, handId: first.handId, markId: first.markId, frame, releaseFrame,
    holdRepair: { intent: 'continuous-grip' as const, primarySwitch } };
  expect(() => planAuthoredPropCatch(authored, shotId, { ...command, holdRepair: { ...command.holdRepair,
    primarySwitch: { ...primarySwitch, markId: first.markId } } })).toThrow(/交接.*不连续/u);
  expect(() => planAuthoredPropCatch(authored, shotId, { ...command, holdRepair: { ...command.holdRepair,
    primarySwitch: { ...primarySwitch, frame: releaseFrame } } })).toThrow(/中间帧/u);
  const doorAsset = { ...authored.assets.find(row => object.source.kind === 'asset' && row.id === object.source.assetId)!, id: randomUUID(), name: '门' };
  const receipt = { actorLayerId: second.actorId, sourceEventId: randomUUID(), hingeMarkId: randomUUID(), gripMarkId: randomUUID(),
    handBoneId: second.handId, gripFrame: switchFrame, handoffFrame: switchFrame + 1, releaseFrame, recoveryFrame: releaseFrame + 1,
    actionId: randomUUID(), eventId: randomUUID(), releaseMarkerId: randomUUID(), restoreKeyAdded: false, generatedDigest: '0'.repeat(64) };
  const withDoor = ProjectSchema.parse({ ...authored, assets: [...authored.assets, doorAsset], shots: authored.shots.map(row =>
    row.id !== shotId ? row : { ...row, layers: [...row.layers, { ...object, id: randomUUID(), name: '门',
      source: { kind: 'asset', assetId: doorAsset.id }, contactMarks: undefined, doorGrip: receipt }] }) });
  expect(() => planAuthoredPropCatch(withDoor, shotId, command)).toThrow(/所选手.*门/u);
  const result = planAuthoredPropCatch(authored, shotId, command);
  expect(result.holdRepair).toMatchObject({ primarySwitch, outgoingReleasedAtFrame: switchFrame, requiresVisualReview: true });
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(result.project)));
  const matrix = (source: typeof project, f: number) => evaluatedLayerWorldMatrix(at(source, f, object.id));
  for (const f of [10, 11, 12, 16, 17, 19]) expect(matrix(reopened, f)).toEqual(matrix(authored, f));
  expect(reopened.shots.find(row => row.id === shotId)!.layers.filter(row => row.id !== object.id))
    .toEqual(authored.shots.find(row => row.id === shotId)!.layers.filter(row => row.id !== object.id));
  expect(align(aligned, 15, first).x).not.toBeCloseTo(align(aligned, 15, second).x);
  for (const f of [13, 14, 15]) {
    const expected = align(aligned, f, f < switchFrame ? first : second);
    const actual = matrix(reopened, f);
    expect(actual.tx).toBeCloseTo(expected.x);
    expect(actual.ty).toBeCloseTo(expected.y);
  }
  editorProjectStore.open('primary-switch.pandastage', authored);
  try {
    const before = editorProjectStore.getSnapshot()!;
    const session = { sessionId: randomUUID(), projectId: authored.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    let preview: typeof authored | undefined;
    const invoke = (name: 'prop.handoff.catch.plan' | 'prop.handoff.catch.apply', reviewedVisible?: true) =>
      executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({ sessionId: session.sessionId,
        requestId: randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test',
        command: { name, session, shotId, expectedRevision: before.revision,
          input: { ...command, holdRepair: { ...command.holdRepair, reviewedVisible } },
          ...(name.endsWith('.plan') && { previewInEditor: true }) },
      }), candidate => { preview = candidate; return true; });
    expect(invoke('prop.handoff.catch.plan')).toMatchObject({ ok: true, data: { previewed: true } });
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(invoke('prop.handoff.catch.apply')).toMatchObject({ ok: false });
    expect(invoke('prop.handoff.catch.apply', true)).toMatchObject({ ok: true });
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(preview!.shots);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(authored.shots);
  } finally { editorProjectStore.clear(); }
});
