import { describe, expect, it } from 'vitest';
import {
  CharacterService,
  LayerService,
  ProjectSchema,
  applyCharacterActionEventSourceMapping,
  characterActionSourceFrameShotTime,
  characterActionSourceKeyFrameTimes,
  duplicateCharacterActionForInstance,
  frameTimeMs,
  isCharacterActionSourceFrameEditable,
  previewCharacterActionSourceKeyGroupShift,
  resolveCharacterActionInstanceEditForInput,
  resolveCharacterActionSourceMapping,
  resolveCharacterActionSourceSample,
  resolveShotTimeForCharacterActionSource,
  retimeCharacterActionInstanceKeys,
  upsertCharacterActionEvent,
  type CharacterActionEvent,
  type LayeredCharacterAction,
  type Project,
} from '../../src/domain';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { IDS, buildProject } from './domain/testProject';

const ACTION_ID = '71000000-0000-4000-8000-000000000510';
const COPY_ID = '71000000-0000-4000-8000-000000000511';
const EVENT_ID = '71000000-0000-4000-8000-000000000512';

const PIXELS_PER_MS = 0.2;

interface ReverseRig {
  project: Project;
  characterId: string;
  layerId: string;
  armId: string;
}

interface SourceOptions {
  sourceStartMs?: number;
  sourceEndMs?: number;
  playbackRate?: number;
  loop?: boolean;
  reverse?: boolean;
}

/**
 * One instance-scoped Character action copy whose source window, rate, loop and
 * #1523 direction can be authored directly. The event defaults to a range that
 * leaves room for the reversed hold/multi-pass geometry under test.
 */
function reverseRig(options: {
  keys: readonly { timeMs: number; value: number }[];
  event?: { startMs: number; endMs: number };
  source?: SourceOptions;
}): ReverseRig {
  const parts = adaptivePartsFixture(IDS.assetChar).slice(0, 2).map((part, index) => ({
    ...part,
    restTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
    sourceRestTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
  }));
  const base = new CharacterService().createAdaptiveParts(buildProject(), {
    name: 'Reversed source key rig',
    parts,
  });
  const characterId = base.characters.at(-1)!.id;
  const armId = parts[0]!.partId;
  const placed = new LayerService().createFromAdaptiveCharacter(base, IDS.shot, characterId, {
    x: 650,
    y: 450,
  });
  const project = ProjectSchema.parse({
    ...placed.project,
    characters: placed.project.characters.map((character) => character.id !== characterId ? character : {
      ...character,
      actions: [{
        id: ACTION_ID,
        name: '挥手',
        kind: 'layered' as const,
        tracks: [{
          partId: armId,
          property: 'transform.rotationDeg' as const,
          keys: options.keys.map(({ timeMs, value }) => ({
            timeMs,
            value,
            interpolationToNext: 'linear' as const,
          })),
        }],
      }],
    }),
  });
  const range = options.event ?? { startMs: 2000, endMs: 3000 };
  let next = upsertCharacterActionEvent(project, IDS.shot, placed.layer.id, {
    actionId: ACTION_ID,
    startMs: range.startMs,
    endMs: range.endMs,
  }, () => EVENT_ID);
  next = duplicateCharacterActionForInstance(next, {
    shotId: IDS.shot,
    layerId: placed.layer.id,
    eventId: EVENT_ID,
  }, () => COPY_ID).project;
  if (options.source && Object.keys(options.source).length > 0) {
    next = applyCharacterActionEventSourceMapping(next, {
      shotId: IDS.shot,
      layerId: placed.layer.id,
      eventId: EVENT_ID,
    }, options.source);
  }
  return { project: next, characterId, layerId: placed.layer.id, armId };
}

function eventOf(project: Project): CharacterActionEvent {
  const event = project.shots[0]!.timelineEvents.find(
    (candidate): candidate is CharacterActionEvent =>
      candidate.type === 'character-action' && candidate.id === EVENT_ID,
  );
  if (!event) throw new Error('Missing action event fixture.');
  return event;
}

function copyAction(project: Project, characterId: string): LayeredCharacterAction {
  const character = project.characters.find((candidate) => candidate.id === characterId);
  const action = character && character.mode === 'adaptive-parts'
    ? (character.actions ?? []).find((candidate) => candidate.id === COPY_ID)
    : undefined;
  if (!action || !('kind' in action)) throw new Error('Missing instance copy fixture.');
  return action;
}

function rotationKeys(project: Project, characterId: string) {
  return copyAction(project, characterId).tracks.find(
    (candidate) => candidate.property === 'transform.rotationDeg')!.keys;
}

function previewShift(
  rig: ReverseRig,
  input: {
    fromShotTimesMs: readonly number[];
    fromSourceFrameTimesMs: readonly number[];
    unselectedSourceFrameTimesMs?: readonly number[];
    deltaPx: number;
    loopIndex?: number;
  },
) {
  const event = eventOf(rig.project);
  const mapping = resolveCharacterActionSourceMapping(
    event,
    copyAction(rig.project, rig.characterId),
  );
  if (!mapping.supported) throw new Error(mapping.reason);
  return {
    event,
    mapping: mapping.mapping,
    preview: previewCharacterActionSourceKeyGroupShift({
      event,
      mapping: mapping.mapping,
      loopIndex: input.loopIndex ?? 0,
      fromShotTimesMs: input.fromShotTimesMs,
      fromSourceFrameTimesMs: input.fromSourceFrameTimesMs,
      anchorShotTimeMs: input.fromShotTimesMs[0]!,
      unselectedSourceFrameTimesMs: input.unselectedSourceFrameTimesMs ?? [],
      deltaPx: input.deltaPx,
      pixelsPerMs: PIXELS_PER_MS,
    }),
  };
}

describe('#1528 R05 reversed source-key drag direction', () => {
  it('previews/commits a 1x reversed drag to the right as a leftward source move', () => {
    const rig = reverseRig({
      keys: [
        { timeMs: 0, value: 0 },
        { timeMs: 42, value: 10 },
        { timeMs: 250, value: 18 },
        { timeMs: 1000, value: 20 },
      ],
      event: { startMs: 2000, endMs: 3000 },
      source: { sourceStartMs: 0, sourceEndMs: 1000, reverse: true },
    });
    const { event, mapping, preview } = previewShift(rig, {
      // Source 250ms (frame 6) projects to Shot 2750 under a 1x reversed pass.
      fromShotTimesMs: [2750],
      fromSourceFrameTimesMs: [250],
      unselectedSourceFrameTimesMs: [0, 42, 1000],
      // 42 Shot ms to the RIGHT.
      deltaPx: 42 * PIXELS_PER_MS,
    });
    expect(characterActionSourceFrameShotTime(event, mapping, 6, 0)).toBe(2750);
    // The Shot clock moves right, so the reversed source clock moves LEFT.
    expect(preview.sourceDeltaFrames).toBe(-1);
    expect(preview.previewSourceFrameTimesByOrigin.get(2750)).toBe(208);
    expect(preview.previewShotTimesByOrigin.get(2750)).toBe(2792);
    expect(preview.previewShotTimesByOrigin.get(2750)!).toBeGreaterThan(2750);
    // The committed retime consumes the same source delta and lands where the
    // preview projected the key.
    const edit = resolveCharacterActionInstanceEditForInput(rig.project, {
      shotId: IDS.shot,
      layerId: rig.layerId,
      timeMs: 2750,
    })!;
    const committed = retimeCharacterActionInstanceKeys(
      rig.project,
      edit,
      rig.armId,
      [2750],
      0,
      preview.sourceDeltaFrames,
    );
    expect(rotationKeys(committed, rig.characterId).map((key) => key.timeMs))
      .toEqual([0, 42, 208, 1000]);
    expect(resolveShotTimeForCharacterActionSource(event, mapping, 208, 0)!.shotTimeMs)
      .toBe(preview.previewShotTimesByOrigin.get(2750));
  });

  it('scales the reversed drag through a non-1x playback rate', () => {
    const rig = reverseRig({
      keys: [
        { timeMs: 0, value: 0 },
        { timeMs: 42, value: 10 },
        { timeMs: 250, value: 18 },
        { timeMs: 1000, value: 20 },
      ],
      event: { startMs: 2000, endMs: 3000 },
      source: { sourceStartMs: 0, sourceEndMs: 1000, playbackRate: 2, reverse: true },
    });
    const { mapping, preview } = previewShift(rig, {
      // 2x reversed: source 250ms projects to Shot 2000 + (1000 - 250) / 2 = 2375.
      fromShotTimesMs: [2375],
      fromSourceFrameTimesMs: [250],
      unselectedSourceFrameTimesMs: [0, 42, 1000],
      // 21 Shot ms to the right == 42 reversed source ms == one source frame.
      deltaPx: 21 * PIXELS_PER_MS,
    });
    expect(preview.sourceDeltaFrames).toBe(-1);
    expect(preview.previewSourceFrameTimesByOrigin.get(2375)).toBe(208);
    expect(preview.previewShotTimesByOrigin.get(2375)).toBe(2396);
    expect(preview.previewShotTimesByOrigin.get(2375)!).toBeGreaterThan(2375);
    const edit = resolveCharacterActionInstanceEditForInput(rig.project, {
      shotId: IDS.shot,
      layerId: rig.layerId,
      timeMs: 2375,
    })!;
    const committed = retimeCharacterActionInstanceKeys(
      rig.project,
      edit,
      rig.armId,
      [2375],
      0,
      preview.sourceDeltaFrames,
    );
    expect(rotationKeys(committed, rig.characterId).map((key) => key.timeMs))
      .toEqual([0, 42, 208, 1000]);
    expect(resolveShotTimeForCharacterActionSource(eventOf(rig.project), mapping, 208, 0)!.shotTimeMs)
      .toBe(2396);
  });

  it('keeps frame-grid rounding, neighbour and window clamps on a reversed drag', () => {
    const rig = reverseRig({
      keys: [
        { timeMs: 0, value: 0 },
        { timeMs: 42, value: 10 },
        { timeMs: 250, value: 18 },
        { timeMs: 1000, value: 20 },
      ],
      event: { startMs: 2000, endMs: 3000 },
      source: { sourceStartMs: 0, sourceEndMs: 1000, reverse: true },
    });
    const farRight = previewShift(rig, {
      fromShotTimesMs: [2750],
      fromSourceFrameTimesMs: [250],
      unselectedSourceFrameTimesMs: [0, 42, 1000],
      deltaPx: 5000 * PIXELS_PER_MS,
    }).preview;
    // The neighbour at source 42ms (frame 1) stops the leftward source move at
    // frame 2 (83ms); the source window start is not the limit here.
    expect(farRight.sourceDeltaFrames).toBe(-4);
    expect(farRight.previewSourceFrameTimesByOrigin.get(2750)).toBe(83);
    const farLeft = previewShift(rig, {
      fromShotTimesMs: [2750],
      fromSourceFrameTimesMs: [250],
      unselectedSourceFrameTimesMs: [0, 42, 1000],
      deltaPx: -5000 * PIXELS_PER_MS,
    }).preview;
    // Non-loop: the persisted terminal frame (24 = 1000ms) is the last editable
    // target, so the rightward source move stops at frame 23 (958ms).
    expect(farLeft.sourceDeltaFrames).toBe(17);
    expect(farLeft.previewSourceFrameTimesByOrigin.get(2750)).toBe(958);
    expect(frameTimeMs(23)).toBe(958);
  });

  it('mirrors the Shot fallback delta for a reversed projection outside the event', () => {
    const rig = reverseRig({
      keys: [
        { timeMs: 0, value: 0 },
        { timeMs: 42, value: 10 },
        { timeMs: 208, value: 18 },
        { timeMs: 500, value: 20 },
      ],
      // The second reversed pass is cut short by the event end, so source keys
      // near the window start have no in-event projection (fallback branch).
      event: { startMs: 2000, endMs: 2900 },
      source: { sourceStartMs: 0, sourceEndMs: 500, loop: true, reverse: true },
    });
    const { preview } = previewShift(rig, {
      // Source 208ms (frame 5) in the truncated second pass projects to 2792.
      fromShotTimesMs: [2792],
      fromSourceFrameTimesMs: [208],
      unselectedSourceFrameTimesMs: [0, 42, 500],
      loopIndex: 1,
      // 125 Shot ms right == three reversed source frames.
      deltaPx: 125 * PIXELS_PER_MS,
    });
    expect(preview.sourceDeltaFrames).toBe(-3);
    expect(preview.previewSourceFrameTimesByOrigin.get(2792)).toBe(83);
    // Without an in-event projection the fallback must still mirror the source
    // delta (rightward Shot change) instead of reusing the forward formula.
    expect(preview.previewShotTimesByOrigin.get(2792)).toBe(2917);
    expect(preview.previewShotTimesByOrigin.get(2792)!).toBeGreaterThan(2792);
  });

  it('leaves a forward (non-reversed) drag byte-identical', () => {
    const rig = reverseRig({
      keys: [
        { timeMs: 0, value: 0 },
        { timeMs: 42, value: 10 },
        { timeMs: 250, value: 18 },
        { timeMs: 1000, value: 20 },
      ],
      event: { startMs: 2000, endMs: 3000 },
      source: { sourceStartMs: 0, sourceEndMs: 1000 },
    });
    const { mapping, preview } = previewShift(rig, {
      fromShotTimesMs: [2250],
      fromSourceFrameTimesMs: [250],
      unselectedSourceFrameTimesMs: [0, 42, 1000],
      deltaPx: 42 * PIXELS_PER_MS,
    });
    expect(characterActionSourceFrameShotTime(eventOf(rig.project), mapping, 6, 0)).toBe(2250);
    expect(preview.sourceDeltaFrames).toBe(1);
    expect(preview.previewSourceFrameTimesByOrigin.get(2250)).toBe(292);
    expect(preview.previewShotTimesByOrigin.get(2250)).toBe(2292);
    const edit = resolveCharacterActionInstanceEditForInput(rig.project, {
      shotId: IDS.shot,
      layerId: rig.layerId,
      timeMs: 2250,
    })!;
    const committed = retimeCharacterActionInstanceKeys(
      rig.project,
      edit,
      rig.armId,
      [2250],
      0,
      preview.sourceDeltaFrames,
    );
    expect(rotationKeys(committed, rig.characterId).map((key) => key.timeMs))
      .toEqual([0, 42, 292, 1000]);
  });
});

describe('#1528 R05 reversed-loop inverse boundary', () => {
  it('projects the reversed-loop source start to an in-pass instant that samples it', () => {
    const rig = reverseRig({
      keys: [
        { timeMs: 0, value: 0 },
        { timeMs: 42, value: 10 },
        { timeMs: 250, value: 18 },
        { timeMs: 500, value: 20 },
      ],
      event: { startMs: 2000, endMs: 3000 },
      source: { sourceStartMs: 0, sourceEndMs: 500, loop: true, reverse: true },
    });
    const event = eventOf(rig.project);
    const action = copyAction(rig.project, rig.characterId);
    const resolved = resolveCharacterActionSourceMapping(event, action);
    expect(resolved.supported).toBe(true);
    if (!resolved.supported) return;
    const { mapping } = resolved;
    expect(mapping.loop).toBe(true);
    expect(mapping.reverse).toBe(true);
    expect(mapping.passDurationMs).toBe(500);

    // The source start must not land on the pass boundary that the next reversed
    // pass owns: that instant samples the source END.
    const startInverse = resolveShotTimeForCharacterActionSource(event, mapping, 0, 0)!;
    expect(startInverse.shotTimeMs).toBe(2499);
    const startSample = resolveCharacterActionSourceSample(event, action, startInverse.shotTimeMs)!;
    expect(startSample.loopIndex).toBe(0);
    expect(startSample.sourceFrameIndex).toBe(0);
    expect(startSample.continuousSourceTimeMs).toBe(1);
    const boundarySample = resolveCharacterActionSourceSample(event, action, 2500)!;
    expect(boundarySample.loopIndex).toBe(1);
    expect(boundarySample.continuousSourceTimeMs).toBeGreaterThan(499);

    // Every editable frame round-trips through the inverse to an in-pass Shot
    // instant that samples the same source frame (within one frame).
    for (let frameIndex = 0; frameIndex <= mapping.lastEditableFrameIndex; frameIndex += 1) {
      const shotTimeMs = characterActionSourceFrameShotTime(event, mapping, frameIndex, 0);
      expect(shotTimeMs).not.toBeNull();
      expect(shotTimeMs!).toBeLessThan(2500);
      const sample = resolveCharacterActionSourceSample(event, action, shotTimeMs!)!;
      expect(sample.loopIndex).toBe(0);
      expect(sample.sourceFrameIndex).toBe(frameIndex);
      expect(Math.abs(sample.continuousSourceTimeMs - frameTimeMs(frameIndex)))
        .toBeLessThanOrEqual(1_000 / 24);
    }
    // The same rule applies in a later cycle.
    expect(resolveShotTimeForCharacterActionSource(event, mapping, 0, 1)!.shotTimeMs).toBe(2999);
  });

  it('keeps a trimmed reversed-loop window-start key editable at a sampling instant', () => {
    const rig = reverseRig({
      keys: [
        { timeMs: 0, value: 0 },
        { timeMs: 42, value: 10 },
        { timeMs: 250, value: 18 },
        { timeMs: 1000, value: 20 },
      ],
      event: { startMs: 2000, endMs: 3000 },
      source: { sourceStartMs: 42, sourceEndMs: 1000, loop: true, reverse: true },
    });
    const event = eventOf(rig.project);
    const action = copyAction(rig.project, rig.characterId);
    const resolved = resolveCharacterActionSourceMapping(event, action);
    expect(resolved.supported).toBe(true);
    if (!resolved.supported) return;
    const { mapping } = resolved;
    expect(mapping.sourceStartFrameIndex).toBe(1);
    expect(mapping.passDurationMs).toBe(958);
    // The window-start key (frame 1) still projects, and it projects to the last
    // integer Shot ms of the pass instead of the boundary instant 2958.
    expect(isCharacterActionSourceFrameEditable(mapping, 1)).toBe(true);
    expect(characterActionSourceKeyFrameTimes(action, rig.armId, mapping)).toContain(42);
    expect(characterActionSourceFrameShotTime(event, mapping, 1, 0)).toBe(2957);
    const sample = resolveCharacterActionSourceSample(event, action, 2957)!;
    expect(sample.loopIndex).toBe(0);
    expect(sample.sourceFrameIndex).toBe(1);
    expect(sample.continuousSourceTimeMs).toBe(43);
    // The boundary itself belongs to the next pass and shows the source end.
    const boundary = resolveCharacterActionSourceSample(event, action, 2958)!;
    expect(boundary.loopIndex).toBe(1);
    expect(boundary.continuousSourceTimeMs).toBeGreaterThan(999);
  });

  it('leaves the forward loop inverse on its half-open boundary contract', () => {
    const rig = reverseRig({
      keys: [
        { timeMs: 0, value: 0 },
        { timeMs: 83, value: 10 },
        { timeMs: 500, value: 20 },
      ],
      event: { startMs: 0, endMs: 1500 },
      source: { sourceStartMs: 0, sourceEndMs: 500, loop: true },
    });
    const event = eventOf(rig.project);
    const resolved = resolveCharacterActionSourceMapping(
      event,
      copyAction(rig.project, rig.characterId),
    );
    expect(resolved.supported).toBe(true);
    if (!resolved.supported) return;
    const { mapping } = resolved;
    expect(mapping.reverse).toBe(false);
    expect(resolveShotTimeForCharacterActionSource(event, mapping, 100, 0)!.shotTimeMs).toBe(100);
    expect(resolveShotTimeForCharacterActionSource(event, mapping, 100, 1)!.shotTimeMs).toBe(600);
    expect(resolveShotTimeForCharacterActionSource(event, mapping, 0, 0)!.shotTimeMs).toBe(0);
    expect(resolveShotTimeForCharacterActionSource(event, mapping, 500, 0)).toBeNull();
    expect(characterActionSourceFrameShotTime(event, mapping, 0, 0)).toBe(0);
  });
});
