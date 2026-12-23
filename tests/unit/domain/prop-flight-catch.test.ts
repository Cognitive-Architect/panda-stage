import { describe, expect, it } from 'vitest';
import { evaluateShotAtTime } from '../../../src/domain/evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix, resolveLayerParentBindingAtTime } from '../../../src/domain/layer-parent-space';
import { ProjectSchema } from '../../../src/domain/models/project';
import { separateArtworkOccurrence } from '../../../src/domain/services/EditorialArtworkOccurrenceService';
import { saveEditorialSequence } from '../../../src/domain/services/EditorialSequenceService';
import { bindEffectCue, setEffectMarker } from '../../../src/domain/services/EffectCueService';
import { planEffectCueRetime } from '../../../src/domain/services/EffectCueRetimeService';
import { planAuthoredPropCatch } from '../../../src/domain/services/PropHandoffService';
import { DialogueService } from '../../../src/domain/services/DialogueService';
import { LayerMotionService } from '../../../src/domain/services/LayerMotionService';
import { LayerService } from '../../../src/domain/services/LayerService';
import { frameTimeMs } from '../../../src/domain/timeline/frame-grid';
import { handoffFixture } from '../../helpers/propHandoffFixture';

describe('targeted native catch flight', () => {
  it('generates an adjustable free arc between release and real contact and survives reopening', () => {
    const { project, shotId, input } = handoffFixture();
    const command = { propId: input.propId, receiverId: input.second.actorId, handId: input.second.handId,
      markId: input.second.markId, frame: 12, releaseFrame: 16 };
    const settings = { startFrame: 6, liftPx: 60, speedMode: 'constant' as const };
    const planned = planAuthoredPropCatch(project, shotId, { ...command, flight: settings });
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(planned.project)));
    const shot = reopened.shots.find(row => row.id === shotId)!;
    const layer = shot.layers.find(row => row.id === input.propId)!;
    const at = (frame: number) => evaluatedLayerWorldMatrix(evaluateShotAtTime(shot, frameTimeMs(frame), reopened).layers.find(row => row.id === layer.id)!);
    const low = planAuthoredPropCatch(project, shotId, { ...command, flight: { ...settings, liftPx: 10 } });
    const lowShot = low.project.shots.find(row => row.id === shotId)!;
    const lowAt = evaluatedLayerWorldMatrix(evaluateShotAtTime(lowShot, frameTimeMs(9), low.project).layers.find(row => row.id === layer.id)!);
    expect(at(9).ty).toBeLessThan(lowAt.ty);
    expect(planned.contactGapPx).toBeCloseTo(0);
    expect([17, 16, 15, 12, 11, 9, 6].map(frame => resolveLayerParentBindingAtTime(layer, frameTimeMs(frame)).parentLayerId ?? null))
      .toEqual([null, null, command.receiverId, command.receiverId, null, null, null]);
    expect(shot.layers.filter(row => row.id !== layer.id)).toEqual(project.shots.find(row => row.id === shotId)!.layers.filter(row => row.id !== layer.id));
    expect(reopened.characters).toEqual(project.characters);
    expect(layer.shotMotion?.tracks.some(track => track.keys.some(key => key.timeMs === frameTimeMs(9)))).toBe(true);
    // Editing either performer later does not make a free-flight frame chase a hand.
    const movedActors = ProjectSchema.parse({ ...reopened, shots: reopened.shots.map(row => row.id !== shotId ? row : {
      ...row, layers: row.layers.map(item => item.id !== input.first.actorId && item.id !== input.second.actorId ? item : {
        ...item, x: item.x + 35, y: item.y - 20,
      }),
    }) });
    const movedShot = movedActors.shots.find(row => row.id === shotId)!;
    const movedAt = evaluatedLayerWorldMatrix(evaluateShotAtTime(movedShot, frameTimeMs(9), movedActors).layers.find(row => row.id === layer.id)!);
    expect(movedAt.tx).toBeCloseTo(at(9).tx);
    expect(movedAt.ty).toBeCloseTo(at(9).ty);
  });

  it('releases only the declared giver and refuses authored position keys', () => {
    const { project, shotId, input } = handoffFixture();
    const held = new LayerService().setParent(project, shotId, input.propId, input.first.actorId, 0);
    const command = { propId: input.propId, receiverId: input.second.actorId, handId: input.second.handId,
      markId: input.second.markId, frame: 12, releaseFrame: 16 };
    const flight = { startFrame: 6, liftPx: 60, releaseFromActorId: input.first.actorId };
    const result = planAuthoredPropCatch(held, shotId, { ...command, flight });
    const prop = result.project.shots.find(row => row.id === shotId)!.layers.find(row => row.id === input.propId)!;
    expect(resolveLayerParentBindingAtTime(prop, frameTimeMs(5)).parentLayerId).toBe(input.first.actorId);
    expect(resolveLayerParentBindingAtTime(prop, frameTimeMs(6)).parentLayerId).toBeUndefined();
    const withKeys = new LayerMotionService().applyStagedPositionSamples(project, { shotId, layerId: input.propId }, [
      { timeMs: frameTimeMs(7), point: { x: 100, y: 100 } },
      { timeMs: frameTimeMs(8), point: { x: 150, y: 150 } },
    ], false);
    expect(() => planAuthoredPropCatch(withKeys, shotId, { ...command, flight: { startFrame: 6, liftPx: 60 } }))
      .toThrow(/位移键/);
    const lineId = crypto.randomUUID(), anchorId = crypto.randomUUID(), launchMs = frameTimeMs(6);
    const dialogue = new DialogueService({ createId: () => lineId }).create(project, {
      shotId, text: '抛出', pointTimeMs: 0, speakerType: 'narrator',
    });
    const anchored = ProjectSchema.parse({ ...dialogue, shots: dialogue.shots.map(shot => shot.id !== shotId ? shot : {
      ...shot, dialogueAnchors: [{ id: anchorId, dialogueId: lineId, edge: 'start', offsetMs: launchMs,
        target: { kind: 'motion', layerId: input.propId, keyCount: 1 } }],
      layers: shot.layers.map(row => row.id !== input.propId ? row : { ...row, shotMotion: { tracks: [{
        target: { kind: 'layer', layerId: input.propId }, property: 'transform.offsetX', keys: [
          { timeMs: 0, value: 0, interpolationToNext: 'linear' },
          { timeMs: launchMs, value: 0, interpolationToNext: 'linear', dialogueAnchorId: anchorId },
        ],
      }] } }),
    }) });
    expect(anchored.shots.find(row => row.id === shotId)?.dialogueAnchors?.[0]?.id).toBe(anchorId);
    const frozen = JSON.stringify(anchored);
    expect(() => planAuthoredPropCatch(anchored, shotId, { ...command, flight: { startFrame: 6, liftPx: 60 } }))
      .toThrow('对白绑定的位移键');
    expect(JSON.stringify(anchored)).toBe(frozen);
  });
  it('remaps both catch and giver identity on independent repeated occurrence and replans only the duplicate', () => {
    const { project, shotId, input } = handoffFixture();
    const held = new LayerService().setParent(project, shotId, input.propId, input.first.actorId, 0);
    const catchMs = frameTimeMs(12);
    const caught = planAuthoredPropCatch(held, shotId, { propId: input.propId, receiverId: input.second.actorId,
      handId: input.second.handId, markId: input.second.markId, frame: 12, releaseFrame: 16,
      flight: { startFrame: 6, liftPx: 60, releaseFromActorId: input.first.actorId } }).project;
    const marked = setEffectMarker(caught, shotId, { name: '接住', timeMs: catchMs });
    const bound = bindEffectCue(marked.project, shotId, { name: '接住', driver: { kind: 'marker', id: marked.marker.id },
      layerIds: [input.propId], eventIds: [], audioClipIds: [] }).project;
    const original = bound.shots.find(row => row.id === shotId)!;
    const sequenceId = crypto.randomUUID(), secondOccurrenceId = crypto.randomUUID();
    const repeated = saveEditorialSequence(bound, { id: sequenceId, name: '重复出场', occurrences: [
      { id: crypto.randomUUID(), shotId, sourceInMs: 0, sourceOutMs: original.durationMs },
      { id: secondOccurrenceId, shotId, sourceInMs: 0, sourceOutMs: original.durationMs },
    ] });
    const separated = separateArtworkOccurrence(repeated, sequenceId, secondOccurrenceId);
    const copy = separated.shots.find(row => row.id !== shotId)!;
    const remapped = (id: string) => copy.layers[original.layers.findIndex(row => row.id === id)]!;
    const copiedProp = remapped(input.propId), copiedReceiver = remapped(input.second.actorId), copiedGiver = remapped(input.first.actorId);
    expect(copiedProp.contactPasses?.[0]).toMatchObject({ kind: 'catch', shotId: copy.id, layerId: copiedProp.id, catchTiming: {
      receiverId: copiedReceiver.id, handId: input.second.handId, markId: input.second.markId, flight: { releaseFromActorId: copiedGiver.id },
    } });
    expect(copiedReceiver.id).not.toBe(input.second.actorId);
    expect(copiedGiver.id).not.toBe(input.first.actorId);
    const planned = planEffectCueRetime(separated, copy.id, copy.effectCues![0]!.id, frameTimeMs(14));
    expect(planned.receipt.conflicts).toEqual([]);
    expect(planned.project.shots.find(row => row.id === shotId)).toEqual(original);
    const changed = planned.project.shots.find(row => row.id === copy.id)!.layers.find(row => row.id === copiedProp.id)!;
    expect(changed.contactPasses?.[0]?.catchTiming).toMatchObject({ frame: 14, releaseFrame: 18, receiverId: copiedReceiver.id });
    expect(resolveLayerParentBindingAtTime(changed, frameTimeMs(5)).parentLayerId).toBe(copiedGiver.id);
    expect(resolveLayerParentBindingAtTime(changed, frameTimeMs(13)).parentLayerId).toBeUndefined();
    expect(resolveLayerParentBindingAtTime(changed, frameTimeMs(14)).parentLayerId).toBe(copiedReceiver.id);
  });

});
