import { describe, expect, it } from 'vitest';
import {
  CharacterMotionService,
  CharacterService,
  LayerService,
  ProjectSchema,
  STALE_CHARACTER_ACTION_EDIT_MESSAGE,
  duplicateCharacterActionForInstance,
  evaluateShotAtTime,
  resolveCharacterActionInstanceEditForInput,
  resolveLayerVisualParts,
  upsertCharacterActionEvent,
  writeCharacterActionInstanceValues,
  type LayeredCharacterAction,
  type Project,
} from '../../src/domain';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { CharacterMotionGesture } from '../../src/renderer/features/canvas/characterMotionGesture';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { IDS, buildProject } from './domain/testProject';

const ACTION_A = '71000000-0000-4000-8000-000000000430';
const ACTION_B = '71000000-0000-4000-8000-000000000431';
const COPY_A = '71000000-0000-4000-8000-000000000432';
const COPY_B = '71000000-0000-4000-8000-000000000433';
const EVENT_A = '71000000-0000-4000-8000-000000000434';
const EVENT_B = '71000000-0000-4000-8000-000000000435';
const EVENT_OTHER_LAYER = '71000000-0000-4000-8000-000000000436';
const UNKNOWN_EVENT = '71000000-0000-4000-8000-0000000004ff';

interface SegmentRig {
  project: Project;
  characterId: string;
  layerId: string;
  otherLayerId: string;
  armId: string;
}

/**
 * #1530 F01: one Character Layer with two overlapping PRIVATE action copies.
 * Segment A drives the arm `[0, 1000)` at priority 0; segment B drives the same
 * arm `[500, 1500)` at priority 1 with its own source keys. A third segment on
 * another Layer keeps referencing the shared origin.
 */
function segmentRig(): SegmentRig {
  const parts = adaptivePartsFixture(IDS.assetChar).slice(0, 3).map((part, index) => ({
    ...part,
    restTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
    sourceRestTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
  }));
  const base = new CharacterService().createAdaptiveParts(buildProject(), {
    name: 'Selected segment edit rig',
    parts,
  });
  const characterId = base.characters.at(-1)!.id;
  const [armId] = parts.map((part) => part.partId) as [string, string, string];
  const first = new LayerService().createFromAdaptiveCharacter(base, IDS.shot, characterId, { x: 650, y: 450 });
  const second = new LayerService().createFromAdaptiveCharacter(first.project, IDS.shot, characterId, { x: 1400, y: 450 });
  let project = ProjectSchema.parse({
    ...second.project,
    characters: second.project.characters.map((character) => character.id !== characterId ? character : {
      ...character,
      actions: [{
        id: ACTION_A,
        name: '走路',
        kind: 'layered' as const,
        tracks: [{
          partId: armId,
          property: 'transform.rotationDeg' as const,
          keys: [
            { timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
            { timeMs: 1000, value: 20, interpolationToNext: 'linear' as const },
          ],
        }],
      }, {
        id: ACTION_B,
        name: '挥手',
        kind: 'layered' as const,
        tracks: [{
          partId: armId,
          property: 'transform.rotationDeg' as const,
          keys: [
            { timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
            { timeMs: 500, value: 60, interpolationToNext: 'linear' as const },
            { timeMs: 1000, value: 30, interpolationToNext: 'linear' as const },
          ],
        }],
      }],
    }),
  });
  project = upsertCharacterActionEvent(project, IDS.shot, first.layer.id, {
    actionId: ACTION_A, startMs: 0, endMs: 1000,
  }, () => EVENT_A);
  project = duplicateCharacterActionForInstance(project, {
    shotId: IDS.shot,
    layerId: first.layer.id,
    eventId: EVENT_A,
  }, () => COPY_A).project;
  project = upsertCharacterActionEvent(project, IDS.shot, first.layer.id, {
    actionId: ACTION_B, startMs: 500, endMs: 1500, priority: 1,
  }, () => EVENT_B);
  project = duplicateCharacterActionForInstance(project, {
    shotId: IDS.shot,
    layerId: first.layer.id,
    eventId: EVENT_B,
  }, () => COPY_B).project;
  project = upsertCharacterActionEvent(project, IDS.shot, second.layer.id, {
    actionId: ACTION_A, startMs: 0, endMs: 1000,
  }, () => EVENT_OTHER_LAYER);
  return { project, characterId, layerId: first.layer.id, otherLayerId: second.layer.id, armId };
}

function layeredAction(project: Project, characterId: string, actionId: string): LayeredCharacterAction {
  const character = project.characters.find((candidate) => candidate.id === characterId);
  if (!character || character.mode !== 'adaptive-parts') throw new Error('Missing adaptive Character.');
  const action = (character.actions ?? []).find((candidate) => candidate.id === actionId);
  if (!action || !('kind' in action)) throw new Error(`Missing layered action ${actionId}.`);
  return action;
}

function rotationKeyTimes(project: Project, characterId: string, actionId: string, partId: string): number[] {
  return layeredAction(project, characterId, actionId).tracks
    .find((track) => track.partId === partId && track.property === 'transform.rotationDeg')!
    .keys.map((key) => key.timeMs);
}

function layerClipTrackTimes(project: Project, layerId: string): number[] {
  const clip = project.shots[0]!.layers.find((layer) => layer.id === layerId)?.animationClip;
  if (!clip || clip.version !== 1) return [];
  return clip.tracks.flatMap((track) => track.keys.map((key) => key.timeMs));
}

function armRotation(project: Project, layerId: string, partId: string, timeMs: number): number {
  const shot = project.shots[0]!;
  const evaluated = evaluateShotAtTime(shot, timeMs, project).layers.find((layer) => layer.id === layerId)!;
  const part = resolveLayerVisualParts(project, shot, evaluated, timeMs)
    .parts.find((entry) => entry.partId === `${layerId}:${partId}`)!;
  const transform = part.imageTransform!;
  return Math.atan2(transform.b, transform.a) * 180 / Math.PI;
}

describe('explicit segment selection in the edit call chain (#1530 F01)', () => {
  it('samples the named segment instead of the playhead-first default', () => {
    const rig = segmentRig();
    // Shot 750 is inside both segments; B's own source clock is 250ms, A's 750ms.
    const selected = resolveCharacterActionInstanceEditForInput(rig.project, {
      shotId: IDS.shot,
      layerId: rig.layerId,
      timeMs: 750,
      actionEdit: { eventId: EVENT_B, actionId: COPY_B },
    });
    expect(selected?.event.id).toBe(EVENT_B);
    expect(selected?.action.id).toBe(COPY_B);
    expect(selected?.localTimeMs).toBe(250);
    expect(selected?.sourceFrameIndex).toBe(6);
    // Without an explicit identity the compatible playhead-first default stays.
    const fallback = resolveCharacterActionInstanceEditForInput(rig.project, {
      shotId: IDS.shot,
      layerId: rig.layerId,
      timeMs: 750,
    });
    expect(fallback?.event.id).toBe(EVENT_A);
    expect(fallback?.action.id).toBe(COPY_A);
  });

  it('writes the selected overlapping segment and leaves the other copy untouched', () => {
    const rig = segmentRig();
    const motion = new CharacterMotionService();
    const beforeA = rotationKeyTimes(rig.project, rig.characterId, COPY_A, rig.armId);
    const sharedBefore = layeredAction(rig.project, rig.characterId, ACTION_B);
    const next = motion.apply(rig.project, {
      shotId: IDS.shot,
      layerId: rig.layerId,
      partId: rig.armId,
      timeMs: 750,
      autoKey: true,
      actionEdit: { eventId: EVENT_B, actionId: COPY_B, localTimeMs: 250 },
    }, { 'transform.rotationDeg': 55 });
    expect(next).not.toBe(rig.project);
    // B's source key is the edit target; A keeps its own keys and the Layer Clip stays empty.
    expect(rotationKeyTimes(next, rig.characterId, COPY_B, rig.armId)).toContain(250);
    expect(rotationKeyTimes(next, rig.characterId, COPY_A, rig.armId)).toEqual(beforeA);
    expect(layerClipTrackTimes(next, rig.layerId)).toEqual([]);
    expect(layeredAction(next, rig.characterId, COPY_A)).toEqual(
      layeredAction(rig.project, rig.characterId, COPY_A));
    expect(layeredAction(next, rig.characterId, ACTION_B)).toEqual(sharedBefore);
    // The formal mixed pose shows the written value: B is the higher-priority override.
    expect(armRotation(next, rig.layerId, rig.armId, 750)).toBeCloseTo(55, 6);
    // Save/reopen keeps the private copy's new key.
    expect(resolveCharacterActionInstanceEditForInput(
      ProjectSchema.parse(JSON.parse(JSON.stringify(next))), {
        shotId: IDS.shot, layerId: rig.layerId, timeMs: 750,
        actionEdit: { eventId: EVENT_B, actionId: COPY_B },
      })?.localTimeMs).toBe(250);
  });

  it('uses the selected copy in a Part gesture and cancels a gesture when the segment changes', () => {
    const rig = segmentRig();
    const editor = new EditorProjectStore();
    editor.open('D:/test-selected-part-gesture', rig.project);
    const before = editor.getSnapshot()!.project;
    const input = { shotId: IDS.shot, layerId: rig.layerId, partId: rig.armId, timeMs: 750, autoKey: true };
    timelineUiStore.selectCharacterActionSegment({ layerId: rig.layerId, eventId: EVENT_B, actionId: COPY_B });
    try {
      const gesture = new CharacterMotionGesture(editor, input, () => true);
      expect(gesture.values['transform.rotationDeg']).toBeCloseTo(30, 6);
      gesture.commit({ 'transform.rotationDeg': 55 });
      expect(editor.history.getSnapshot().undoCount).toBe(1);
      const next = editor.getSnapshot()!.project;
      expect(rotationKeyTimes(next, rig.characterId, COPY_B, rig.armId)).toContain(250);
      expect(layeredAction(next, rig.characterId, COPY_A)).toEqual(layeredAction(before, rig.characterId, COPY_A));
      expect(layeredAction(next, rig.characterId, ACTION_B)).toEqual(layeredAction(before, rig.characterId, ACTION_B));
      expect(next.shots).toEqual(before.shots);
      expect(armRotation(next, rig.layerId, rig.armId, 750)).toBeCloseTo(55, 6);
      editor.undo();
      expect(editor.getSnapshot()!.project).toEqual(before);

      expect(() => new CharacterMotionGesture(editor, { ...input, timeMs: 250 }, () => true))
        .toThrow(STALE_CHARACTER_ACTION_EDIT_MESSAGE);
      const stale = new CharacterMotionGesture(editor, input, () => true);
      timelineUiStore.selectCharacterActionSegment({ layerId: rig.layerId, eventId: EVENT_A, actionId: COPY_A });
      expect(() => stale.commit({ 'transform.rotationDeg': 70 })).toThrow(/变化/);
      expect(editor.getSnapshot()!.project).toEqual(before);
      expect(editor.history.getSnapshot().undoCount).toBe(0);
    } finally {
      timelineUiStore.selectCharacterActionSegment(null);
    }
  });

  it('keeps the historical playhead-first default when no segment is selected', () => {
    const rig = segmentRig();
    const next = new CharacterMotionService().apply(rig.project, {
      shotId: IDS.shot,
      layerId: rig.layerId,
      partId: rig.armId,
      timeMs: 750,
      autoKey: true,
    }, { 'transform.rotationDeg': 44 });
    // The compatible default still edits the first active copy (A) at source 750ms.
    expect(rotationKeyTimes(next, rig.characterId, COPY_A, rig.armId)).toContain(750);
    expect(rotationKeyTimes(next, rig.characterId, COPY_B, rig.armId))
      .toEqual(rotationKeyTimes(rig.project, rig.characterId, COPY_B, rig.armId));
  });

  it('cancels every stale explicit edit instead of downgrading the write', () => {
    const rig = segmentRig();
    const motion = new CharacterMotionService();
    const staleEdits = [
      // Unknown event id.
      { eventId: UNKNOWN_EVENT, actionId: COPY_B },
      // The event exists but on another Layer.
      { eventId: EVENT_OTHER_LAYER, actionId: ACTION_A },
      // The event exists but no longer references the named copy.
      { eventId: EVENT_B, actionId: COPY_A },
      // Valid identity, but the playhead is outside the segment.
      { eventId: EVENT_B, actionId: COPY_B },
    ];
    const times = [750, 750, 750, 100];
    const before = JSON.parse(JSON.stringify(rig.project));
    staleEdits.forEach((actionEdit, index) => {
      const timeMs = times[index]!;
      const input = { shotId: IDS.shot, layerId: rig.layerId, partId: rig.armId, timeMs };
      expect(() => motion.apply(rig.project, { ...input, autoKey: true, actionEdit: { ...actionEdit, localTimeMs: 250 } },
        { 'transform.rotationDeg': 77 })).toThrow(STALE_CHARACTER_ACTION_EDIT_MESSAGE);
      expect(() => motion.deleteCompositeKey(rig.project, { ...input, actionEdit }))
        .toThrow(STALE_CHARACTER_ACTION_EDIT_MESSAGE);
      expect(() => motion.retimeCompositeKey(rig.project, { ...input, fromTimeMs: timeMs, toTimeMs: timeMs + 42, actionEdit }))
        .toThrow(STALE_CHARACTER_ACTION_EDIT_MESSAGE);
      expect(() => motion.pasteCompositePose(rig.project, { ...input, targetTimeMs: timeMs,
        actionEdit,
        pose: { 'transform.offsetX': 0, 'transform.offsetY': 0, 'transform.rotationDeg': 12,
          'transform.scaleX': 1, 'transform.scaleY': 1 } }))
        .toThrow(STALE_CHARACTER_ACTION_EDIT_MESSAGE);
    });
    // The rejected operations produced no partial write.
    expect(rig.project).toEqual(ProjectSchema.parse(before));
  });

  it('retimes the selected segment through its own source mapping', () => {
    const rig = segmentRig();
    const motion = new CharacterMotionService();
    // Seed B's source 250ms key so the retime has a real target.
    const seeded = writeCharacterActionInstanceValues(
      rig.project,
      resolveCharacterActionInstanceEditForInput(rig.project, {
        shotId: IDS.shot, layerId: rig.layerId, timeMs: 750,
        actionEdit: { eventId: EVENT_B, actionId: COPY_B, localTimeMs: 250 },
      })!,
      rig.armId,
      { 'transform.rotationDeg': 40 },
    );
    const aBefore = rotationKeyTimes(seeded, rig.characterId, COPY_A, rig.armId);
    const moved = motion.retimeCompositeKey(seeded, {
      shotId: IDS.shot,
      layerId: rig.layerId,
      partId: rig.armId,
      fromTimeMs: 750,
      toTimeMs: 833,
      actionEdit: { eventId: EVENT_B, actionId: COPY_B },
    });
    // 833ms inside B is source 333ms -> frame 8, so source 250ms (frame 6) moves +2 frames.
    expect(rotationKeyTimes(moved, rig.characterId, COPY_B, rig.armId)).toContain(333);
    expect(rotationKeyTimes(moved, rig.characterId, COPY_A, rig.armId)).toEqual(aBefore);
    expect(layerClipTrackTimes(moved, rig.layerId)).toEqual([]);
  });

  it('cancels a retime whose explicit target leaves the selected segment', () => {
    const rig = segmentRig();
    const motion = new CharacterMotionService();
    // Nothing was written and no other segment was consulted.
    const before = JSON.parse(JSON.stringify(rig.project));
    expect(() => motion.retimeCompositeKey(rig.project, {
      shotId: IDS.shot,
      layerId: rig.layerId,
      partId: rig.armId,
      fromTimeMs: 750,
      toTimeMs: 1600,
      actionEdit: { eventId: EVENT_B, actionId: COPY_B },
    })).toThrow('目标时间不在当前动作段内，无法按该段源时间改时。');
    expect(rig.project).toEqual(ProjectSchema.parse(before));
  });

  it('writes the ordinary Layer Clip when the edit target is explicitly the base pose', () => {
    const rig = segmentRig();
    const privateBBefore = layeredAction(rig.project, rig.characterId, COPY_B);
    const next = new CharacterMotionService().apply(rig.project, {
      shotId: IDS.shot,
      layerId: rig.layerId,
      partId: rig.armId,
      timeMs: 750,
      autoKey: true,
      actionEdit: null,
    }, { 'transform.rotationDeg': 33 });
    // The base Layer Clip is the write target even inside an active private segment.
    expect(layerClipTrackTimes(next, rig.layerId)).toContain(750);
    expect(layeredAction(next, rig.characterId, COPY_B)).toEqual(privateBBefore);
    expect(rotationKeyTimes(next, rig.characterId, COPY_A, rig.armId))
      .toEqual(rotationKeyTimes(rig.project, rig.characterId, COPY_A, rig.armId));
  });
});
