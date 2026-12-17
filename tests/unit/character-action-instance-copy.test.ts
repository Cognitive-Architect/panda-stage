import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CharacterMotionService,
  CharacterService,
  LayerService,
  ProjectSchema,
  ShotService,
  migrateProject,
  characterArmTipOnStage,
  characterMotionValues,
  duplicateCharacterActionForInstance,
  evaluateShotAtTime,
  planCharacterArmIk,
  resolveCharacterActionInstanceEditForInput,
  resolveCharacterArmAssemblyParts,
  resolveLayerVisualParts,
  revertCharacterActionForInstance,
  saveCharacterArmChain,
  upsertCharacterActionEvent,
  type CharacterActionEvent,
  type LayeredCharacterAction,
  type Project,
} from '../../src/domain';
import { characterPartAnimationFixture } from '../helpers/characterPartAnimationFixture';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { ProjectService } from '../../src/main/services/ProjectService';
import { IDS, buildProject } from './domain/testProject';

const ACTION_ID = '71000000-0000-4000-8000-000000000010';
const COPY_ID = '71000000-0000-4000-8000-000000000011';
const EVENT_A = '71000000-0000-4000-8000-000000000012';
const EVENT_B = '71000000-0000-4000-8000-000000000013';

interface InstanceRig {
  project: Project;
  characterId: string;
  layerA: string;
  layerB: string;
  armId: string;
  foreArmId: string;
  facePartId: string;
}

/**
 * One Adaptive Parts Character with a shared layered wave action placed on two
 * independent Character Layers. The wave drives only the shoulder Part.
 */
function instanceRig(options: { withFaceBinding?: boolean } = {}): InstanceRig {
  const parts = adaptivePartsFixture(IDS.assetChar).slice(0, 3).map((part, index) => ({
    ...part,
    restTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
    sourceRestTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
  }));
  const base = new CharacterService().createAdaptiveParts(buildProject(), {
    name: 'Instance action rig',
    parts,
  });
  const characterId = base.characters.at(-1)!.id;
  const [armId, foreArmId, facePartId] = parts.map((part) => part.partId) as [string, string, string];
  const first = new LayerService().createFromAdaptiveCharacter(base, IDS.shot, characterId, { x: 650, y: 450 });
  const second = new LayerService().createFromAdaptiveCharacter(first.project, IDS.shot, characterId, { x: 1400, y: 450 });
  let project = ProjectSchema.parse({
    ...second.project,
    characters: second.project.characters.map((character) => character.id !== characterId ? character : {
      ...character,
      ...(options.withFaceBinding ? {
        faceBinding: {
          targetPartId: facePartId,
          replacePartIds: [],
          anchorRect: { x: 0, y: 0, width: 10, height: 10 },
          placement: { offsetX: 0, offsetY: 0, scale: 1, rotationDeg: 0, flipX: false },
        },
      } : {}),
      actions: [{
        id: ACTION_ID,
        name: '招手',
        kind: 'layered' as const,
        tracks: [{
          partId: armId,
          property: 'transform.rotationDeg' as const,
          keys: [0, 1000].map((timeMs) => ({ timeMs, value: timeMs / 50, interpolationToNext: 'linear' as const })),
        }],
      }],
    }),
  });
  project = upsertCharacterActionEvent(project, IDS.shot, first.layer.id, {
    actionId: ACTION_ID, startMs: 0, endMs: 1000,
  }, () => EVENT_A);
  project = upsertCharacterActionEvent(project, IDS.shot, second.layer.id, {
    actionId: ACTION_ID, startMs: 0, endMs: 1000,
  }, () => EVENT_B);
  return {
    project,
    characterId,
    layerA: first.layer.id,
    layerB: second.layer.id,
    armId,
    foreArmId,
    facePartId,
  };
}

function actionEvent(project: Project, layerId: string): CharacterActionEvent {
  const event = project.shots[0]!.timelineEvents.find(
    (candidate): candidate is CharacterActionEvent =>
      candidate.type === 'character-action' && candidate.layerId === layerId,
  );
  if (!event) throw new Error('Missing action event fixture.');
  return event;
}

function layeredActions(project: Project, characterId: string): LayeredCharacterAction[] {
  const character = project.characters.find((candidate) => candidate.id === characterId)!;
  return (character.actions ?? []).filter(
    (action): action is LayeredCharacterAction => 'kind' in action,
  );
}

function visualParts(project: Project, layerId: string, timeMs: number) {
  const shot = project.shots[0]!;
  const evaluated = evaluateShotAtTime(shot, timeMs, project).layers.find((layer) => layer.id === layerId)!;
  return resolveLayerVisualParts(project, shot, evaluated, timeMs).parts;
}

function partVisual(project: Project, layerId: string, partId: string, timeMs: number) {
  return visualParts(project, layerId, timeMs).find((part) => part.partId === `${layerId}:${partId}`)!;
}

function copyForA(rig: InstanceRig, project = rig.project) {
  const event = actionEvent(project, rig.layerA);
  return duplicateCharacterActionForInstance(project, {
    shotId: IDS.shot,
    layerId: rig.layerA,
    eventId: event.id,
  }, () => COPY_ID);
}

describe('instance-scoped editable action copy (#1449)', () => {
  it('routes a released private action back to the ordinary clip and rejects stale explicit source edits', () => {
    const rig = instanceRig();
    const staged = (mode: 'hold' | 'release') => copyForA(rig, ProjectSchema.parse({
      ...rig.project, shots: rig.project.shots.map(shot => ({ ...shot, timelineEvents: shot.timelineEvents.map(event =>
        event.id === EVENT_A ? { ...event, endMs: 1500, sourceStartMs: 0, sourceEndMs: 1000, sourceEndBehavior: mode } : event) })),
    })).project;
    const release = staged('release');
    const input = { shotId: IDS.shot, layerId: rig.layerA, partId: rig.armId, timeMs: 1250, autoKey: true };
    const service = new CharacterMotionService();
    const untouched = layeredActions(release, rig.characterId).find(row => row.id === COPY_ID);
    expect(resolveCharacterActionInstanceEditForInput(release, input)).toBeUndefined();
    const applied = service.apply(release, input, { 'transform.rotationDeg': 90 });
    expect(layeredActions(applied, rig.characterId).find(row => row.id === COPY_ID)).toEqual(untouched);
    expect(applied.shots[0]?.layers.find(layer => layer.id === rig.layerA)?.shotMotion?.tracks)
      .toContainEqual(expect.objectContaining({ property: 'transform.rotationDeg', keys: expect.arrayContaining([
        expect.objectContaining({ timeMs: 1250, value: 90 }),
      ]) }));
    expect(() => service.apply(release, { ...input, actionEdit: { eventId: EVENT_A, actionId: COPY_ID, localTimeMs: 1000 } },
      { 'transform.rotationDeg': 90 })).toThrow(/编辑目标已失效/);
    const hold = staged('hold');
    expect(resolveCharacterActionInstanceEditForInput(hold, input)).toMatchObject({ actionId: COPY_ID, holding: true });
    expect(layeredActions(service.apply(hold, input, { 'transform.rotationDeg': 90 }), rig.characterId)
      .find(row => row.id === COPY_ID)?.tracks[0]?.keys.at(-1)).toMatchObject({ timeMs: 1000, value: 90 });
  });

  it.each(['weight', 'part mask', 'channel mask', 'fade', 'contributing', 'override', 'override reversed'] as const)(
    'auto-keys the live channel owner, not a silent overlapping copy (%s)',
    (kind) => {
      const rig = instanceRig();
      const override = kind === 'override' || kind === 'override reversed';
      const released = copyForA(rig, ProjectSchema.parse({
        ...rig.project, shots: rig.project.shots.map(shot => ({ ...shot, timelineEvents: shot.timelineEvents.map(event =>
          event.id === EVENT_A ? { ...event, endMs: 1500, sourceEndMs: 1000, sourceEndBehavior: override ? 'hold' : 'release' } : event) })),
      })).project;
      const eventId = '71000000-0000-4000-8000-000000000051';
      const secondId = '71000000-0000-4000-8000-000000000052';
      const overlapped = upsertCharacterActionEvent(released, IDS.shot, rig.layerA, {
        actionId: ACTION_ID, startMs: kind === 'fade' ? 1250 : 750, endMs: 1750,
      }, () => eventId);
      const copy = duplicateCharacterActionForInstance(overlapped, {
        shotId: IDS.shot, layerId: rig.layerA, eventId,
      }, () => secondId);
      const project = ProjectSchema.parse({
        ...copy.project, shots: copy.project.shots.map(shot => ({ ...shot, timelineEvents: (kind === 'override reversed'
          ? [...shot.timelineEvents].reverse() : shot.timelineEvents).map(event =>
          event.id !== eventId ? event : {
            ...event,
            ...(kind === 'weight' ? { weight: 0 } : {}),
            ...(override ? { priority: 1 } : {}),
            ...(kind === 'part mask' ? { mask: { partIds: [rig.foreArmId] } } : {}),
            ...(kind === 'channel mask' ? { mask: { properties: ['transform.offsetY'] } } : {}),
            ...(kind === 'fade' ? { fadeInMs: 250 } : {}),
          }) })),
      });
      const input = { shotId: IDS.shot, layerId: rig.layerA, partId: rig.armId, timeMs: 1250, autoKey: true };
      const before = layeredActions(project, rig.characterId);
      const changed = new CharacterMotionService().apply(project, input, { 'transform.rotationDeg': 90 });
      const after = layeredActions(changed, rig.characterId);
      if (kind === 'contributing' || override) {
        expect(after.find(row => row.id === COPY_ID)).toEqual(before.find(row => row.id === COPY_ID));
        expect(after.find(row => row.id === secondId)?.tracks[0]?.keys)
          .toContainEqual(expect.objectContaining({ timeMs: 500, value: 90 }));
      } else {
        expect(after).toEqual(before);
        expect(changed.shots[0]?.layers.find(layer => layer.id === rig.layerA)?.shotMotion?.tracks)
          .toContainEqual(expect.objectContaining({ property: 'transform.rotationDeg', keys: expect.arrayContaining([
            expect.objectContaining({ timeMs: 1250, value: 90 }),
          ]) }));
      }
    },
  );

  it('reads each implicit gesture channel from its owner without rewriting the untouched axis', () => {
    const rig = instanceRig();
    const first = copyForA(rig).project;
    const eventB = crypto.randomUUID(), actionB = crypto.randomUUID();
    const placed = upsertCharacterActionEvent(first, IDS.shot, rig.layerA, {
      actionId: ACTION_ID, startMs: 0, endMs: 1000,
    }, () => eventB);
    const copied = duplicateCharacterActionForInstance(placed, { shotId: IDS.shot, layerId: rig.layerA, eventId: eventB }, () => actionB).project;
    const project = ProjectSchema.parse({ ...copied, characters: copied.characters.map(ch =>
      ch.id !== rig.characterId || ch.mode !== 'adaptive-parts' ? ch : { ...ch, actions: ch.actions?.map(action =>
        !('kind' in action) || action.id !== COPY_ID && action.id !== actionB ? action : { ...action, tracks: [{
          partId: rig.armId, property: action.id === COPY_ID ? 'transform.offsetX' : 'transform.offsetY',
          keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' },
            { timeMs: 1000, value: action.id === COPY_ID ? 20 : 60, interpolationToNext: 'linear' }],
        }] }) }) });
    const address = { shotId: IDS.shot, layerId: rig.layerA, partId: rig.armId, timeMs: 500, autoKey: true };
    const values = characterMotionValues(project, address);
    expect(values).toMatchObject({ 'transform.offsetX': 10, 'transform.offsetY': 30 });
    const service = new CharacterMotionService();
    const updated = service.apply(project, address, { 'transform.offsetX': values['transform.offsetX'] + 1,
      'transform.offsetY': values['transform.offsetY'] });
    expect(characterMotionValues(updated, address)).toMatchObject({ 'transform.offsetX': 11, 'transform.offsetY': 30 });
    expect(layeredActions(updated, rig.characterId).find(row => row.id === actionB))
      .toEqual(layeredActions(project, rig.characterId).find(row => row.id === actionB));
  });

  it('rebinds private segments when saving and instantiating a named template', () => {
    const rig = instanceRig();
    const original = copyForA(rig).project;
    const service = new ShotService();
    const saved = service.saveShotTemplate(original, IDS.shot, { name: 'Shared action template' });
    const template = saved.shotTemplates![0]!;
    expect(template.snapshot.timelineEvents.flatMap((event) =>
      event.type === 'character-action' ? [event.actionId] : [],
    )).toEqual([ACTION_ID, ACTION_ID]);
    const first = service.createShotFromTemplate(saved, template.id);
    const second = service.createShotFromTemplate(first, template.id);
    const reopened = migrateProject(JSON.parse(JSON.stringify(second)) as unknown);
    expect(actionEvent(reopened, rig.layerA).actionId).toBe(COPY_ID);
    expect(reopened.shots.slice(1).map((shot) =>
      shot.timelineEvents.flatMap((event) => event.type === 'character-action' ? [event.actionId] : []),
    )).toEqual([[ACTION_ID, ACTION_ID], [ACTION_ID, ACTION_ID]]);
    expect(new Set(reopened.shots.flatMap((shot) => shot.layers.map(({ id }) => id))).size)
      .toBe(reopened.shots.reduce((total, shot) => total + shot.layers.length, 0));
  });

  it('creates a new action, repoints only that event and leaves the source plus other layers intact', () => {
    const rig = instanceRig();
    const before = rig.project;
    const sourceAction = layeredActions(before, rig.characterId)[0]!;
    const result = copyForA(rig);

    expect(result.actionId).toBe(COPY_ID);
    expect(result.project).not.toBe(before);
    expect(result.project.shots[0]!.layers).toEqual(before.shots[0]!.layers);
    const character = result.project.characters.find((candidate) => candidate.id === rig.characterId)!;
    const actions = character.actions ?? [];
    expect(actions).toHaveLength(2);
    expect(actions.find((action) => action.id === ACTION_ID)).toEqual(sourceAction);
    const copy = layeredActions(result.project, rig.characterId).find((action) => action.id === COPY_ID)!;
    expect(copy).toMatchObject({
      kind: 'layered',
      originActionId: ACTION_ID,
      instanceScope: { layerId: rig.layerA },
    });
    expect(copy.name).toBe('招手 副本');
    expect(copy.tracks).toEqual(sourceAction.tracks);
    expect(actionEvent(result.project, rig.layerA).actionId).toBe(COPY_ID);
    expect(actionEvent(result.project, rig.layerB).actionId).toBe(ACTION_ID);
    // The original project snapshot is never mutated.
    expect(before.shots[0]!.timelineEvents.find((event) => event.id === EVENT_A)).toMatchObject({ actionId: ACTION_ID });

    // Duplicating the same already-copied segment is idempotent.
    const again = duplicateCharacterActionForInstance(result.project, {
      shotId: IDS.shot,
      layerId: rig.layerA,
      eventId: eventAId(result.project, rig),
    }, () => '71000000-0000-4000-8000-000000000099');
    expect(again.project).toBe(result.project);
    expect(again.actionId).toBe(COPY_ID);
  });

  it('rejects a baked full-image action with a clear message', () => {
    const fixture = characterPartAnimationFixture();
    const bakedActionId = '71000000-0000-4000-8000-000000000031';
    const bakedProject = ProjectSchema.parse({
      ...fixture.project,
      characters: fixture.project.characters.map((character) => character.id !== fixture.characterId ? character : {
        ...character,
        actions: [{
          id: bakedActionId,
          name: '整图挥手',
          animationId: fixture.project.animations[0]!.id,
          placement: { offsetX: 0, offsetY: 0, scale: 1 },
        }],
      }),
    });
    const withEvent = upsertCharacterActionEvent(bakedProject, IDS.shot, fixture.layerId, {
      actionId: bakedActionId, startMs: 0, endMs: 500,
    }, () => '71000000-0000-4000-8000-000000000032');
    const event = actionEvent(withEvent, fixture.layerId);
    expect(() => duplicateCharacterActionForInstance(withEvent, {
      shotId: IDS.shot,
      layerId: fixture.layerId,
      eventId: event.id,
    })).toThrow(/整图动作不支持局部修改/);
  });

  it('lets only the copied layer diverge across three edited frames, and persists that playback data', async () => {
    const rig = instanceRig();
    const copy = copyForA(rig);
    const editTimes = [250, 500, 750] as const;
    const beforeB = new Map(editTimes.map((timeMs) => [timeMs, partVisual(copy.project, rig.layerB, rig.armId, timeMs)]));
    const beforeA = new Map(editTimes.map((timeMs) => [timeMs, partVisual(copy.project, rig.layerA, rig.armId, timeMs)]));
    const layerABefore = copy.project.shots[0]!.layers.find((layer) => layer.id === rig.layerA)!;
    const motion = new CharacterMotionService();
    let edited = copy.project;
    for (const [index, timeMs] of editTimes.entries()) {
      edited = motion.apply(edited, {
        shotId: IDS.shot,
        layerId: rig.layerA,
        partId: rig.armId,
        timeMs,
        autoKey: true,
      }, { 'transform.rotationDeg': [15, 45, 10][index]!, 'transform.offsetY': 30 });
    }

    expect(edited).not.toBe(copy.project);
    // Playback data changed: the layer clip stays untouched (no competing keys).
    expect(edited.shots[0]!.layers.find((layer) => layer.id === rig.layerA)).toEqual(layerABefore);
    expect(edited.shots[0]!.layers.find((layer) => layer.id === rig.layerB))
      .toEqual(copy.project.shots[0]!.layers.find((layer) => layer.id === rig.layerB));
    for (const timeMs of editTimes) {
      expect(partVisual(edited, rig.layerB, rig.armId, timeMs)).toEqual(beforeB.get(timeMs));
      expect(partVisual(edited, rig.layerA, rig.armId, timeMs)).not.toEqual(beforeA.get(timeMs));
      expect(characterMotionValues(edited, {
        shotId: IDS.shot, layerId: rig.layerA, partId: rig.armId, timeMs, autoKey: true,
      })['transform.offsetY']).toBe(30);
    }
    // The shared action definition was never mutated.
    expect(layeredActions(edited, rig.characterId).find((action) => action.id === ACTION_ID))
      .toEqual(layeredActions(rig.project, rig.characterId)[0]!);
    // Persisted JSON stays valid and round-trips.
    expect(ProjectSchema.parse(JSON.parse(JSON.stringify(edited)))).toEqual(edited);

    // Formal Save / Reopen keeps the instance copy and its playback data.
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'panda-1449-copy-'));
    try {
      const root = path.join(tempDir, 'instance-copy.pandastage');
      await mkdir(root);
      await writeFile(path.join(root, 'project.json'), JSON.stringify(edited));
      await new ProjectService().save(root, edited, 1);
      const reopened = (await new ProjectService().open(root)).project;
      expect(reopened).toEqual(edited);
      expect(partVisual(reopened, rig.layerA, rig.armId, 500)).toEqual(
        partVisual(edited, rig.layerA, rig.armId, 500),
      );
      expect(partVisual(reopened, rig.layerB, rig.armId, 500)).toEqual(beforeB.get(500));
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('anchors edits in action-local time so retiming the segment preserves the pose', () => {
    const rig = instanceRig();
    const copy = copyForA(rig);
    const edited = new CharacterMotionService().apply(copy.project, {
      shotId: IDS.shot,
      layerId: rig.layerA,
      partId: rig.armId,
      timeMs: 500,
      autoKey: true,
    }, { 'transform.rotationDeg': 60 });
    const beforeMove = partVisual(edited, rig.layerA, rig.armId, 500);

    const moved = upsertCharacterActionEvent(edited, IDS.shot, rig.layerA, {
      actionId: COPY_ID,
      startMs: 500,
      endMs: 1500,
      eventId: actionEvent(edited, rig.layerA).id,
    });
    // Shot time 1500 maps to the same local time 1000? No: 1500 - 500 = 1000.
    // The authored frame was local 500, so the matching shot time is 1000.
    expect(actionEvent(moved, rig.layerA)).toMatchObject({ startMs: 500, endMs: 1500 });
    expect(partVisual(moved, rig.layerA, rig.armId, 1000)).toEqual(beforeMove);
    expect(partVisual(moved, rig.layerA, rig.armId, 0)).toEqual(
      partVisual(rig.project, rig.layerA, rig.armId, 0),
    );
    // Outside the retimed action segment the base pose returns.
    expect(partVisual(moved, rig.layerA, rig.armId, 2000)).toEqual(
      partVisual(rig.project, rig.layerA, rig.armId, 2000),
    );
  });

  it('never modifies face or mouth Parts from an instance copy', () => {
    const rig = instanceRig({ withFaceBinding: true });
    const copy = copyForA(rig);
    const beforeFaceA = partVisual(copy.project, rig.layerA, rig.facePartId, 500);
    const edited = new CharacterMotionService().apply(copy.project, {
      shotId: IDS.shot,
      layerId: rig.layerA,
      partId: rig.armId,
      timeMs: 500,
      autoKey: true,
    }, { 'transform.rotationDeg': 45 });
    expect(partVisual(edited, rig.layerA, rig.facePartId, 500)).toEqual(beforeFaceA);
    expect(() => new CharacterMotionService().apply(copy.project, {
      shotId: IDS.shot,
      layerId: rig.layerA,
      partId: rig.facePartId,
      timeMs: 500,
      autoKey: true,
    }, { 'transform.rotationDeg': 30 })).toThrow(/脸部和嘴型部件/);
  });

  it('restores the shared action reference on revert', () => {
    const rig = instanceRig();
    const copy = copyForA(rig);
    const edited = new CharacterMotionService().apply(copy.project, {
      shotId: IDS.shot,
      layerId: rig.layerA,
      partId: rig.armId,
      timeMs: 500,
      autoKey: true,
    }, { 'transform.rotationDeg': 45 });
    const reverted = revertCharacterActionForInstance(edited, {
      shotId: IDS.shot,
      layerId: rig.layerA,
      eventId: actionEvent(edited, rig.layerA).id,
    });
    expect(actionEvent(reverted, rig.layerA).actionId).toBe(ACTION_ID);
    const character = reverted.characters.find((candidate) => candidate.id === rig.characterId)!;
    expect(character.actions).toHaveLength(1);
    expect(character.actions![0]).toEqual(
      rig.project.characters.find((candidate) => candidate.id === rig.characterId)!.actions![0]!,
    );
    expect(partVisual(reverted, rig.layerA, rig.armId, 500).imageTransform).toEqual(
      partVisual(rig.project, rig.layerA, rig.armId, 500).imageTransform,
    );
    expect(partVisual(reverted, rig.layerA, rig.armId, 500).imageTransform).toEqual(
      partVisual(reverted, rig.layerB, rig.armId, 500).imageTransform,
    );
  });

  it('retimes an explicit overlapping copy in its own clock and will not leave its occurrence', () => {
    const rig = instanceRig();
    const first = copyForA(rig);
    const secondEvent = crypto.randomUUID();
    const twoEvents = upsertCharacterActionEvent(first.project, IDS.shot, rig.layerA,
      { actionId: ACTION_ID, startMs: 125, endMs: 1000 }, () => secondEvent);
    const second = duplicateCharacterActionForInstance(twoEvents, { shotId: IDS.shot, layerId: rig.layerA, eventId: secondEvent });
    const address = { shotId: IDS.shot, layerId: rig.layerA, partId: rig.armId, timeMs: 500, autoKey: true };
    const actionEdit = resolveCharacterActionInstanceEditForInput(second.project, { ...address, eventId: secondEvent })!;
    const motion = new CharacterMotionService();
    const seeded = motion.apply(second.project, { ...address, actionEdit }, { 'transform.rotationDeg': 40 });
    const property = 'transform.rotationDeg';
    const keys = (project: Project, id: string) => layeredActions(project, rig.characterId).find(action => action.id === id)!
      .tracks.find(track => track.partId === rig.armId && track.property === property)!.keys;
    const after = motion.retimeCompositeKey(seeded, { ...address, fromTimeMs: 500, toTimeMs: 583, actionEdit });
    expect(keys(after, second.actionId)).toEqual(expect.arrayContaining([expect.objectContaining({ timeMs: 458, value: 40 })]));
    expect(keys(after, COPY_ID)).toEqual(keys(seeded, COPY_ID));
    expect(() => motion.retimeCompositeKey(seeded,
      { ...address, fromTimeMs: 500, toTimeMs: 1000, actionEdit })).toThrow(/目标时间不在当前动作段内/);
  });

  it('does not give the pivot to a higher-priority action whose mask only passes translation', () => {
    const rig = instanceRig();
    const copy = copyForA(rig);
    const offset = 'transform.offsetX';
    const withPivots = ProjectSchema.parse({ ...copy.project, characters: copy.project.characters.map(character =>
      character.id !== rig.characterId ? character : { ...character, actions: character.actions?.map(action => {
        if (!('kind' in action)) return action;
        return { ...action, partPivotOffsets: [{ partId: rig.armId, offset: { x: action.id === COPY_ID ? 20 : 90, y: 0 } }],
          tracks: action.id === COPY_ID ? action.tracks : [...action.tracks, {
            partId: rig.armId, property: offset, keys: [
              { timeMs: 0, value: 0, interpolationToNext: 'linear' },
              { timeMs: 1000, value: 20, interpolationToNext: 'linear' },
            ],
          }] };
      }) }) });
    const project = upsertCharacterActionEvent(withPivots, IDS.shot, rig.layerA, {
      actionId: ACTION_ID, startMs: 0, endMs: 1000,
      blend: { priority: 10, mask: { partIds: [rig.armId], properties: [offset] } },
    });
    const displayed = evaluateShotAtTime(project.shots[0]!, 500, project, { observeActionMix: true })
      .layers.find(entry => entry.id === rig.layerA)!;
    expect(displayed.layeredCharacterAction?.mixedPartActions?.get(rig.armId)?.id).toBe(COPY_ID);
    expect(displayed.layeredCharacterAction?.channelMix).toEqual(expect.arrayContaining([
      expect.objectContaining({ property: offset, contributors: [expect.objectContaining({ actionId: ACTION_ID })] }),
    ]));
  });

  it('routes an overlapped wrist solve by Part and channel, ignoring masked and zero-fade owners', () => {
    const rig = instanceRig();
    const address = { shotId: IDS.shot, layerId: rig.layerA, timeMs: 500 };
    const chain = {
      segments: [
        { partId: rig.armId, joint: { x: 0, y: 0 }, minDeg: -180, maxDeg: 180 },
        { partId: rig.foreArmId, joint: { x: 65, y: 0 }, minDeg: 0, maxDeg: 145 },
      ],
      tip: { x: 120, y: 0 },
    };
    const copy = copyForA(rig, saveCharacterArmChain(rig.project, address, chain));
    const rotation = 'transform.rotationDeg';
    let project = upsertCharacterActionEvent(copy.project, IDS.shot, rig.layerA, {
      eventId: EVENT_A, actionId: COPY_ID, startMs: 0, endMs: 1000,
      blend: { mask: { partIds: [rig.armId], properties: [rotation] } },
    });
    project = upsertCharacterActionEvent(project, IDS.shot, rig.layerA, {
      actionId: ACTION_ID, startMs: 0, endMs: 1000, blend: { mask: { partIds: [rig.facePartId] } },
    });
    const withoutFade = characterArmTipOnStage(project, address);
    const fadedAction = {
      ...layeredActions(project, rig.characterId).find(action => action.id === ACTION_ID)!,
      id: crypto.randomUUID(), name: 'Higher priority fade',
      partPivotOffsets: [{ partId: rig.armId, offset: { x: 90, y: 20 } }],
    };
    project = ProjectSchema.parse({ ...project, characters: project.characters.map(character =>
      character.id === rig.characterId ? { ...character, actions: [...character.actions!, fadedAction] } : character) });
    project = upsertCharacterActionEvent(project, IDS.shot, rig.layerA, {
      actionId: fadedAction.id, startMs: 500, endMs: 1000, blend: { fadeInMs: 250, priority: 10 },
    });
    const neutral = characterArmTipOnStage(project, address);
    expect(neutral).toEqual(withoutFade);
    const goal = { x: neutral.x + 18, y: neutral.y + 22 };
    const plan = planCharacterArmIk(project, address, goal);
    const displayed = evaluateShotAtTime(plan.project.shots[0]!, address.timeMs, plan.project).layers.find(entry => entry.id === rig.layerA)!;
    const actual = resolveCharacterArmAssemblyParts(plan.project, address, displayed).get(rig.foreArmId)!.toStage(chain.tip);
    expect(Math.hypot(actual.x - goal.x, actual.y - goal.y)).toBeLessThan(0.5);
    const edited = layeredActions(plan.project, rig.characterId);
    expect(edited.find(action => action.id === COPY_ID)?.tracks.map(({ partId, property }) => ({ partId, property })))
      .toEqual([{ partId: rig.armId, property: rotation }]);
    expect(edited.find(action => action.id === ACTION_ID)).toEqual(layeredActions(project, rig.characterId).find(action => action.id === ACTION_ID));
    const layer = plan.project.shots[0]!.layers.find(entry => entry.id === rig.layerA)!;
    expect(layer.shotMotion?.tracks).toEqual(expect.arrayContaining([
      expect.objectContaining({ target: expect.objectContaining({ partId: rig.armId }), property: 'transform.offsetX' }),
      expect.objectContaining({ target: expect.objectContaining({ partId: rig.foreArmId }), property: rotation }),
    ]));
    expect(partVisual(plan.project, rig.layerB, rig.armId, 500)).toEqual(partVisual(project, rig.layerB, rig.armId, 500));
  });

  it.each([[false, 42], [true, 42], [true, 208]] as const)(
    'reaches the wrist while writing half-speed keys (both joints: %s, time: %i)', (both, timeMs) => {
    const rig = instanceRig();
    const address = { shotId: IDS.shot, layerId: rig.layerA, timeMs };
    const chain = {
      segments: [
        { partId: rig.armId, joint: { x: 0, y: 0 }, minDeg: -180, maxDeg: 180 },
        { partId: rig.foreArmId, joint: { x: 65, y: 0 }, minDeg: 0, maxDeg: 145 },
      ],
      tip: { x: 120, y: 0 },
    };
    const copied = copyForA(rig, saveCharacterArmChain(rig.project, address, chain)).project;
    const half = ProjectSchema.parse({ ...copied, characters: copied.characters.map(character =>
      character.id !== rig.characterId || character.mode !== 'adaptive-parts' || !both ? character : { ...character,
        actions: character.actions?.map(action => action.id !== COPY_ID || !('kind' in action) ? action : { ...action,
          tracks: [...action.tracks, { ...action.tracks[0]!, partId: rig.foreArmId }],
        }),
      }), shots: copied.shots.map(shot => ({
      ...shot, timelineEvents: shot.timelineEvents.map(event => event.id !== EVENT_A ? event : {
        ...event, playbackRate: 0.5, sourceEndMs: 1000,
        mask: { partIds: both ? [rig.armId, rig.foreArmId] : [rig.armId], properties: ['transform.rotationDeg'] },
      }),
    })) });
    const from = characterArmTipOnStage(half, address);
    const goal = { x: from.x - 45, y: from.y + 30 };
    const plan = planCharacterArmIk(half, address, goal);
    if (timeMs === 208) {
      const tracks = layeredActions(plan.project, rig.characterId).find(action => action.id === COPY_ID)!.tracks;
      expect(tracks.filter(track => track.property === 'transform.rotationDeg').map(track => track.keys.map(key => key.timeMs)))
        .toEqual([[0, 125, 1000], [0, 125, 1000]]);
    }
    const displayed = evaluateShotAtTime(plan.project.shots[0]!, address.timeMs, plan.project).layers.find(row => row.id === rig.layerA)!;
    const rotation = displayed.layeredCharacterAction?.mixedPartValues?.find(row =>
      row.target.kind === 'character-part' && row.target.partId === rig.armId && row.property === 'transform.rotationDeg');
    expect(rotation?.value).toBeCloseTo(plan.jointAnglesDeg[0]!, 6);
    if (both) expect(displayed.layeredCharacterAction?.mixedPartValues?.find(row =>
      row.target.kind === 'character-part' && row.target.partId === rig.foreArmId && row.property === 'transform.rotationDeg')?.value)
      .toBeCloseTo(plan.jointAnglesDeg[0]! + plan.jointAnglesDeg[1]!, 6);
    const actual = characterArmTipOnStage(plan.project, address);
    expect(Math.hypot(actual.x - plan.tip.x, actual.y - plan.tip.y)).toBeLessThan(0.01);
    expect(Math.hypot(actual.x - goal.x, actual.y - goal.y)).toBeLessThan(0.5);
  });

  it('opens the existing arm IK tools only inside the instance copy', () => {
    const rig = instanceRig();
    const armChain = {
      segments: [
        { partId: rig.armId, joint: { x: 0, y: 0 }, minDeg: -180, maxDeg: 180 },
        { partId: rig.foreArmId, joint: { x: 65, y: 0 }, minDeg: 0, maxDeg: 145 },
      ],
      tip: { x: 120, y: 0 },
    };
    const address = { shotId: IDS.shot, layerId: rig.layerA, timeMs: 500 };
    let project = saveCharacterArmChain(rig.project, address, armChain);
    // Shared action still owns the arm.
    expect(() => planCharacterArmIk(project, address, { x: 0, y: 0 })).toThrow(/当前动作段控制该?骨链/);

    const copy = copyForA(rig, project);
    project = copy.project;
    const bBefore = partVisual(project, rig.layerB, rig.armId, 500);
    const neutral = characterArmTipOnStage(project, address);
    const goal = { x: neutral.x + 18, y: neutral.y + 22 };
    const plan = planCharacterArmIk(project, address, goal);
    expect(plan.project).not.toBe(project);
    // The edit is persisted on the instance copy, not on the layer clip.
    expect(plan.project.shots[0]!.layers.find((layer) => layer.id === rig.layerA)?.shotMotion).toBeUndefined();
    const actual = characterArmTipOnStage(plan.project, address);
    expect(Math.hypot(actual.x - goal.x, actual.y - goal.y)).toBeLessThan(0.5);
    expect(partVisual(plan.project, rig.layerB, rig.armId, 500)).toEqual(bBefore);
  });
});

function eventAId(project: Project, rig: InstanceRig): string {
  return actionEvent(project, rig.layerA).id;
}
