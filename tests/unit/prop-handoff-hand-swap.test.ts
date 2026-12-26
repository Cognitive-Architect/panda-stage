import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  CharacterService,
  LayerService,
  ProjectSchema,
  evaluateShotAtTime,
  resolveLayerVisualParts,
  type CharacterBone,
  type Shot,
  type CharacterPart,
} from '../../src/domain';
import { prepareShotCamera, resolveLayerCameraTransform } from '../../src/domain/shot-camera';
import { LayerContactKindSchema } from '../../src/domain/models/layerContactMark';
import { CharacterPartInstanceService } from '../../src/domain/services/CharacterPartInstanceService';
import { editLayerContactMark, resolveLayerContactMarkStagePoint } from '../../src/domain/services/LayerContactMarkService';
import { resolveCharacterPropOcclusionSplits } from '../../src/domain/selectors/propOcclusionSplit';
import { planPropMouthAction } from '../../src/domain/services/PropMouthActionService';
import { buildStageRenderModel, buildStageNestedGroup, splitCharacterHistory } from '../../src/shared/stage/render-model';
import { evaluateFormalExportFrame } from '../../src/export-renderer/evaluateExportShotAtTime';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { CharacterBoneService } from '../../src/domain/services/CharacterBoneService';
import { withBones, withClip } from '../helpers/boneTreeFixtures';
import { hasAdaptiveBasis } from '../../src/domain/models/animationCore';

function hasClipCenter(layer: { shotMotion?: unknown }) {
  return hasAdaptiveBasis(layer.shotMotion as Parameters<typeof hasAdaptiveBasis>[0])
    ? (layer.shotMotion as { adaptiveBasis: { fixedCharacterCenter: { x: number; y: number } } }).adaptiveBasis.fixedCharacterCenter
    : { x: 0, y: 0 };
}
import { DesktopAutomationCommandSchema } from '../../src/shared/desktop-automation-api';
import { applyDesktopCharacterEdit } from '../../src/renderer/shell/desktopAutomationCharacter';
import { saveAndReopenProject } from '../helpers/saveAndReopenProject';
import { IDS, buildProject } from './domain/testProject';
import { evaluatedLayerWorldMatrix } from '../../src/domain/layer-parent-space';
import { mouthFixture } from '../helpers/propMouthFixture';

function contactReader(shot: Shot, rows: ReturnType<typeof evaluateShotAtTime>['layers']) {
  return (id: string) => {
    const layer = shot.layers.find(l => l.id === id)!;
    return resolveLayerContactMarkStagePoint(layer, rows.find(l => l.id === id)!, layer.contactMarks![0]!);
  };
}

it('carries an authored prop on the marked palm until the first free frame, then follows the bite', async () => {
  const { project, input, shotId, palm } = mouthFixture();
  const args = { ...input, palmHold: { markId: palm.id, releaseFrame: 9 } };
  const before = structuredClone(project);
  const plan = planPropMouthAction(project, shotId, args);
  expect(project).toEqual(before);
  expect(plan).toMatchObject({ palmHold: { releaseFrame: 9, maxEditGapPx: expect.closeTo(0, 6) } });
  if (!('palmHold' in plan) || !plan.palmHold) throw new Error('Missing palm check');
  expect(plan.palmHold.maxOriginalGapPx).toBeGreaterThan(8);
  const reopened = await saveAndReopenProject(plan.project);
  const sample = (p: typeof project, frame: number) => {
    const shot = p.shots[0]!, rows = evaluateShotAtTime(shot, frameTimeMs(frame), p).layers;
    const find = (id: string) => rows.find(row => row.id === id)!;
    const contact = contactReader(shot, rows);
    const actor = shot.layers.find(row => row.id === input.actorId)!;
    const hand = resolveLayerContactMarkStagePoint(actor, find(actor.id), palm);
    const grip = contact(input.propId), mouth = contact(actor.id);
    return { offset: [grip.x - hand.x, grip.y - hand.y], mouthGap: Math.hypot(grip.x - mouth.x, grip.y - mouth.y),
      shellGap: find(input.propId).x - find(input.companionIds[0]!).x };
  };
  const start = sample(project, 5);
  for (let frame = 0; frame <= 28; frame++) {
    const left = sample(project, frame), right = sample(reopened, frame);
    if (frame <= 5 || frame >= 22) expect(right).toEqual(left);
    if (frame >= 5 && frame < 9) right.offset.forEach((value, i) => expect(value).toBeCloseTo(start.offset[i]!, 6));
    if (frame === 9) expect(right.offset).not.toEqual(start.offset);
    if (frame >= 12 && frame <= 15) expect(right.mouthGap).toBeCloseTo(0, 6);
    expect(right.shellGap).toBeCloseTo(left.shellGap, 6);
  }
  expect(planPropMouthAction(reopened, shotId, args)).toMatchObject({ unchanged: true });
  const earlier = { ...args, palmHold: { markId: palm.id, releaseFrame: 7 } };
  const shortened = planPropMouthAction(reopened, shotId, earlier);
  expect(shortened).toMatchObject({ unchanged: false, palmHold: { releaseFrame: 7, departure: 'separated' } });
  for (const frame of [5, 6, 7, 8, 9, 10, 12, 22]) {
    const prior = sample(reopened, frame), revised = sample(shortened.project, frame);
    const shift = Math.hypot(...revised.offset.map((v, i) => v - prior.offset[i]!));
    if (frame === 7 || frame === 8) expect(shift).toBeGreaterThan(0.75);
    else expect(shift).toBeCloseTo(0, 6);
  }
  expect(planPropMouthAction(shortened.project, shotId, earlier)).toMatchObject({ unchanged: true });
  for (const releaseFrame of [5, 13, 7.5]) {
    expect(() => planPropMouthAction(project, shotId, { ...args, palmHold: { markId: palm.id, releaseFrame } })).toThrow(/离手/);
  }
  expect(() => planPropMouthAction(project, shotId, {
    ...args, palmHold: { markId: input.mouthMarkId, releaseFrame: 9 },
  })).toThrow(/握点/);
});

it('keeps an intentionally still pose when the character holds the shell at the mouth', () => {
  const { project, input, shotId, palm } = mouthFixture();
  const shot = project.shots[0]!;
  shot.timelineEvents = [];
  const prop = shot.layers.find(row => row.id === input.propId)!;
  prop.shotMotion = undefined;
  const start = structuredClone(project);
  const mark = contactReader(shot, evaluateShotAtTime(start.shots[0]!, 0, start).layers);
  const mouth = mark(input.actorId), rim = mark(prop.id);
  prop.x += mouth.x - rim.x;
  prop.y += mouth.y - rim.y;
  const plan = planPropMouthAction(project, shotId, { ...input, palmHold: { markId: palm.id, releaseFrame: 7 } });
  expect(plan).toMatchObject({ unchanged: true, palmHold: { departure: 'still-touching' } });
});

it.each(['unverified', 'actor-follows'])('preserves uncertain departure keys when %s', departure => {
  const { project, input, shotId, palm } = mouthFixture();
  const carry = (releaseFrame: number) => ({ ...input, palmHold: { markId: palm.id, releaseFrame } });
  const held = planPropMouthAction(project, shotId, carry(9)).project;
  const shot = held.shots[0]!;
  const actor = shot.layers.find(row => row.id === input.actorId)!;
  if (departure === 'unverified') {
    for (const frame of [8, 9]) shot.timelineEvents.push({ id: randomUUID(), type: 'visibility', layerId: actor.id,
      startMs: frameTimeMs(frame), endMs: frameTimeMs(frame), visible: frame === 9 });
  } else {
    actor.parentKeys = [
      { timeMs: frameTimeMs(7), parentLayerId: input.propId },
      { timeMs: frameTimeMs(9), parentLayerId: actor.parentLayerId! },
    ];
  }
  const plan = planPropMouthAction(held, shotId, carry(7));
  expect(plan).toMatchObject({ unchanged: true, palmHold: { departure } });
  expect(plan.project).toBe(held);
});

it('does not drag the actor when it temporarily follows a corrected half in flight', () => {
  const { project, input, shotId, palm } = mouthFixture();
  const actor = project.shots[0]!.layers.find(row => row.id === input.actorId)!;
  const left = input.companionIds[0]!;
  actor.parentKeys = [
    { timeMs: frameTimeMs(8), parentLayerId: left },
    { timeMs: frameTimeMs(10), parentLayerId: actor.parentLayerId! },
  ];
  const args = { ...input, palmHold: { markId: palm.id, releaseFrame: 7 } };
  const plan = planPropMouthAction(project, shotId, args);
  for (const frame of [8, 9]) {
    const at = (source: typeof project) => evaluateShotAtTime(source.shots[0]!, frameTimeMs(frame), source)
      .layers.find(row => row.id === actor.id)!;
    expect(evaluatedLayerWorldMatrix(at(plan.project))).toEqual(evaluatedLayerWorldMatrix(at(project)));
  }
  expect(planPropMouthAction(plan.project, shotId, args)).toMatchObject({ unchanged: true });
});

it('reports a parent that would still pull a released shell, never silently detaching it', () => {
  const { project, input, shotId, palm } = mouthFixture();
  const prop = project.shots[0]!.layers.find(row => row.id === input.propId)!;
  prop.parentLayerId = input.actorId;
  const plan = planPropMouthAction(project, shotId, { ...input, palmHold: { markId: palm.id, releaseFrame: 9 } });
  expect(plan).toMatchObject({ palmHold: { attachedAfterRelease: true } });
  expect(plan.project.shots[0]!.layers.find(row => row.id === prop.id)?.parentLayerId).toBe(input.actorId);
});

it('does not accept a hand that moves with the corrected prop instead of staying in place', () => {
  const { project, input, shotId, palm } = mouthFixture();
  const actor = project.shots[0]!.layers.find(row => row.id === input.actorId)!;
  const control = actor.parentLayerId!;
  actor.parentKeys = [
    { timeMs: 0, parentLayerId: input.propId },
    { timeMs: frameTimeMs(9), parentLayerId: control },
  ];
  project.shots[0]!.timelineEvents.push({ id: randomUUID(), type: 'move', layerId: actor.id, startMs: frameTimeMs(5),
    endMs: frameTimeMs(8), from: { x: actor.x, y: actor.y }, to: { x: actor.x + 18, y: actor.y }, easing: 'linear' });
  expect(() => planPropMouthAction(project, shotId, { ...input, palmHold: { markId: palm.id, releaseFrame: 9 } }))
    .toThrow(/手心/);
});

it('fits two authored shell halves under a moving mouth without a hand rig or a new release', async () => {
  const { project, input, shotId } = mouthFixture();
  const before = JSON.stringify(project);
  const result = planPropMouthAction(project, shotId, input);
  expect(JSON.stringify(project)).toBe(before);
  expect(result).toMatchObject({ maxEditGapPx: expect.closeTo(0, 6), maxExportGapPx: expect.closeTo(0.103081, 6) });
  expect(result.maxMouthGapPx).toBeCloseTo(0.103081, 6);
  const reopened = await saveAndReopenProject(result.project);
  const read = (source: typeof project, frame: number) => {
    const shot = source.shots[0]!;
    const rows = evaluateShotAtTime(shot, frameTimeMs(frame), source).layers;
    const [actor, right, left] = [input.actorId, input.propId, input.companionIds[0]!].map(id => rows.find(row => row.id === id)!);
    const contact = contactReader(shot, rows);
    return { actor, right: right!.x, left: left!.x, rotation: [right!.rotationDeg, left!.rotationDeg],
      relative: [right!.x - left!.x, right!.y - left!.y], grip: contact(input.propId), mouth: contact(input.actorId) };
  };
  for (let frame = 0; frame <= 28; frame++) {
    const a = read(project, frame), b = read(reopened, frame);
    if (frame <= 5 || frame >= 22) expect(b).toEqual(a);
    expect(b.actor).toEqual(a.actor);
    expect(b.rotation).toEqual(a.rotation);
    expect(b.relative[0]).toBeCloseTo(a.relative[0]!, 6);
    expect(b.relative[1]).toBeCloseTo(a.relative[1]!, 6);
    if (frame >= 12 && frame <= 15) {
      expect(b.grip.x).toBeCloseTo(b.mouth.x, 6);
      expect(b.grip.y).toBeCloseTo(b.mouth.y, 6);
    }
  }
  expect(reopened.shots[0]!.layers).toHaveLength(4);
  expect(() => planPropMouthAction(project, shotId, { ...input, companionIds: [input.propId] })).toThrow();
  expect(() => planPropMouthAction(project, shotId, { ...input, releaseFrame: 15 })).toThrow();
});

it('keeps a hidden shell on the path until the original reveal and checks duplicates during approach', () => {
  const { project, input, shotId } = mouthFixture();
  const shot = project.shots[0]!, left = shot.layers.find(l => l.id === input.companionIds[0])!;
  left.visible = false;
  const at = frameTimeMs(16);
  shot.timelineEvents.push({ id: randomUUID(), type: 'visibility', layerId: left.id, startMs: at, endMs: at, visible: true });
  const { project: next } = planPropMouthAction(project, shotId, input);
  const pose = (p: typeof project, f: number) => {
    const rows = evaluateShotAtTime(p.shots[0]!, frameTimeMs(f), p).layers;
    const companion = rows.find(l => l.id === left.id)!;
    return { visible: companion.visible, offsetX: companion.x - rows.find(l => l.id === input.propId)!.x };
  };
  expect(pose(next, 15).visible).toBe(false);
  expect(pose(next, 16).visible).toBe(true);
  expect(pose(next, 16).offsetX).toBeCloseTo(pose(project, 16).offsetX, 6);
  const right = shot.layers.find(l => l.id === input.propId)!;
  const copy = { ...right, id: randomUUID(), zIndex: 6, shotMotion: undefined, visible: false };
  shot.layers.push(copy);
  for (const frame of [9, 11]) shot.timelineEvents.push({ id: randomUUID(), type: 'visibility', layerId: copy.id,
    startMs: frameTimeMs(frame), endMs: frameTimeMs(frame), visible: frame === 9 });
  expect(() => planPropMouthAction(project, shotId, input)).toThrow(/第 9 帧/);
});

it('reports the actual export contact on a fast move and never claims to add an uncorrected companion', () => {
  const { project, input, shotId } = mouthFixture();
  const move = project.shots[0]!.timelineEvents[0]!;
  move.startMs = frameTimeMs(12);
  move.endMs = frameTimeMs(13);
  const result = planPropMouthAction(project, shotId, { ...input, companionIds: [] });
  const shot = result.project.shots[0]!;
  const rows = evaluateFormalExportFrame(result.project, shot, 541, []).evaluatedShot.layers;
  const contact = contactReader(shot, rows);
  const a = contact(input.actorId), b = contact(input.propId);
  const gap = Math.hypot(a.x - b.x, a.y - b.y);
  expect(result).toMatchObject({ maxExportGapPx: expect.closeTo(gap, 6) });
  expect(result.maxMouthGapPx).toBeGreaterThanOrEqual(gap - 1e-6);
  const repeated = planPropMouthAction(result.project, shotId, input);
  expect(repeated).toMatchObject({ alignedLayerIds: [], unchanged: true });
  expect(repeated.project).toBe(result.project);
});

it('preserves the on-screen distance of shell halves on different depth planes', () => {
  const { project, input, shotId } = mouthFixture();
  const shot = project.shots[0]!;
  shot.camera = { mode: 'manual', keys: [{ timeMs: 0, centerX: 500, centerY: 540, zoom: 2,
    rotationDeg: 0, interpolationToNext: 'linear' }] };
  const left = shot.layers.find(l => l.id === input.companionIds[0])!;
  left.depth = 500;
  const spacing = (p: typeof project) => {
    const view = p.shots[0]!, camera = prepareShotCamera(p, view, 'static')(500);
    const rows = evaluateFormalExportFrame(p, view, 500, []).evaluatedShot.layers;
    const projected = (id: string) => {
      const row = rows.find(l => l.id === id)!;
      const t = resolveLayerCameraTransform(row, camera, p.width, p.height)!;
      return { x: t.x + (row.x - t.offsetX) * t.scaleX, y: t.y + (row.y - t.offsetY) * t.scaleY };
    };
    const a = projected(input.propId), b = projected(left.id);
    return { x: a.x - b.x, y: a.y - b.y };
  };
  const before = spacing(project), after = spacing(planPropMouthAction(project, shotId, input).project);
  expect(after.x).toBeCloseTo(before.x, 6);
  expect(after.y).toBeCloseTo(before.y, 6);
});

function handFixture() {
  const base = buildProject();
  const baseAsset = base.assets.find(a => a.id === IDS.assetChar);
  if (baseAsset?.kind !== 'image') throw new Error('Missing fixture image');
  const closeUpAssetId = randomUUID();
  const assets = [
    ...base.assets,
    {
      ...baseAsset,
      id: closeUpAssetId,
      name: 'Close-up hand',
      relativePath: 'assets/closeup-hand.png',
      width: 200,
      height: 120,
    },
  ];
  const parts: CharacterPart[] = [
    {
      partId: randomUUID(),
      assetId: baseAsset.id,
      source: { kind: 'manual', sourceId: 'hand:right' },
      drawOrder: 0,
      visible: true,
      imageMapping: { sourceWidth: 640, sourceHeight: 640, crop: { x: 0, y: 0, width: 640, height: 640 }, exportScale: 1 },
      restTransform: { a: 1, b: 0, c: 0, d: 1, tx: 10, ty: 20 },
    },
    {
      partId: randomUUID(),
      assetId: baseAsset.id,
      source: { kind: 'manual', sourceId: 'body:torso' },
      drawOrder: 1,
      visible: true,
      imageMapping: { sourceWidth: 640, sourceHeight: 640, crop: { x: 0, y: 0, width: 640, height: 640 }, exportScale: 1 },
      restTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
    },
  ];
  const created = new CharacterService().createAdaptiveParts({ ...base, assets }, {
    name: 'Whole-hand actor', parts, sourceRootTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
  });
  const characterId = created.characters.at(-1)!.id;
  const placed = new LayerService().createFromAdaptiveCharacter(created, IDS.shot, characterId, { x: 500, y: 400 });
  return { ...placed, characterId, handPart: parts[0]!, bodyPart: parts[1]!, closeUpAssetId };
}

describe('Issue #1982 hand swap grip preservation, mouth anchor, and occlusion clock parity', () => {
  it('matches character-part-order events at floored export samples using graphicFrameTimeMs', () => {
    const { project: base, layer, handPart } = handFixture();
    const project = ProjectSchema.parse({
      ...base,
      shots: base.shots.map(shot => shot.id !== IDS.shot ? shot : {
        ...shot,
        timelineEvents: [
          ...shot.timelineEvents,
          {
            id: randomUUID(),
            type: 'character-part-order' as const,
            layerId: layer.id,
            partId: handPart.partId,
            startMs: 42,
            endMs: 42,
            drawOrder: 10,
          },
        ],
      }),
    });
    const shot = project.shots[0]!;
    const evalAuthored = evaluateShotAtTime(shot, 42, project, { graphicFrameTimeMs: 42 }).layers.find(l => l.id === layer.id)!;
    const evalExport = evaluateShotAtTime(shot, 41, project, { graphicFrameTimeMs: 42 }).layers.find(l => l.id === layer.id)!;
    const orderAt = (evaluated: typeof evalAuthored, t: number) =>
      resolveLayerVisualParts(project, shot, evaluated, t).parts.find(p => p.source.kind === 'adaptive-part' && p.source.characterPartId === handPart.partId)?.drawOrder;
    expect(orderAt(evalAuthored, 42)).toBe(10);
    expect(orderAt(evalExport, 41)).toBe(10);
  });

  it('aligns replacement close-up whole-hand artwork directly by explicit grip anchors', () => {
    const { project, layer, handPart, closeUpAssetId } = handFixture();
    const service = new CharacterPartInstanceService();
    const originalAnchor = { x: 20, y: 30 };
    const replacementAnchor = { x: 160, y: 90 };
    const visual = service.planReplacement(project, {
      shotId: IDS.shot,
      layerId: layer.id,
      partId: handPart.partId,
      source: {
        kind: 'image', assetId: closeUpAssetId,
        imageMapping: { sourceWidth: 200, sourceHeight: 120, crop: { x: 0, y: 0, width: 200, height: 120 }, exportScale: 1 },
      },
      sizeMode: 'original',
      anchors: { original: originalAnchor, replacement: replacementAnchor },
    });
    const mappedX = visual.alignment.a * replacementAnchor.x + visual.alignment.c * replacementAnchor.y + visual.alignment.tx;
    const mappedY = visual.alignment.b * replacementAnchor.x + visual.alignment.d * replacementAnchor.y + visual.alignment.ty;
    expect(mappedX).toBeCloseTo(originalAnchor.x, 4);
    expect(mappedY).toBeCloseTo(originalAnchor.y, 4);
  });

  it('supports formal mouth contact marks alongside grip marks', () => {
    expect(LayerContactKindSchema.safeParse('mouth').success).toBe(true);
    const { project: base, layer } = handFixture();
    const next = editLayerContactMark(base, IDS.shot, layer.id, {
      kind: 'contact.mark',
      timeMs: 0,
      mark: {
        name: '嘴边',
        kind: 'mouth',
        start: { x: 12, y: -40 },
      },
    });
    expect(next.shots[0]!.layers.find(l => l.id === layer.id)!.contactMarks).toEqual([
      expect.objectContaining({ name: '嘴边', kind: 'mouth', start: { x: -488, y: -440 } }),
    ]);
  });

  it('edits timed character-part-attachment keys via desktop automation and preserves unrelated motion across save/reopen', async () => {
    const { project: base, layer, handPart, closeUpAssetId } = handFixture();
    const command = {
      name: 'character.part.instance.edit' as const,
      shotId: IDS.shot,
      layerId: layer.id,
      partId: handPart.partId,
      edit: {
        kind: 'attachment-key' as const,
        timeMs: 250,
        mode: 'source' as const,
        source: {
          kind: 'image' as const, assetId: closeUpAssetId,
          imageMapping: { sourceWidth: 200, sourceHeight: 120, crop: { x: 0, y: 0, width: 200, height: 120 }, exportScale: 1 },
        },
        sizeMode: 'original' as const,
        anchors: { original: { x: 20, y: 30 }, replacement: { x: 160, y: 90 } },
      },
    };
    const parsed = DesktopAutomationCommandSchema.safeParse({
      ...command,
      session: { sessionId: randomUUID(), projectId: base.id, instanceId: 1 },
      expectedRevision: 1,
    });
    expect(parsed.success).toBe(true);
    const applied = applyDesktopCharacterEdit(base, command, () => {});
    const reopened = await saveAndReopenProject(applied.project);
    const events = reopened.shots[0]!.timelineEvents.filter(e => e.type === 'character-part-attachment' && e.partId === handPart.partId);
    expect(events).toHaveLength(1);
    expect(events[0]!.startMs).toBe(250);
    // Stray source on delete must be rejected by strict discriminatedUnion.
    expect(DesktopAutomationCommandSchema.safeParse({
      ...command,
      edit: { kind: 'attachment-key', timeMs: 250, mode: 'delete', source: command.edit.source },
      session: { sessionId: randomUUID(), projectId: base.id, instanceId: 1 },
      expectedRevision: 1,
    }).success).toBe(false);
    // Delete timed hand-shape key cleanly without touching rest of project (including snapped lookup).
    const removed = applyDesktopCharacterEdit(reopened, {
      ...command,
      edit: { kind: 'attachment-key', timeMs: 250, mode: 'delete' },
    }, () => {});
    expect(removed.value).toMatchObject({ attachmentEvent: null });
    expect(removed.project.shots[0]!.timelineEvents.filter(e => e.type === 'character-part-attachment')).toHaveLength(0);
  });

  it('splits palm behind prop and thumb in front with whole-hand fallback, dynamic part-order flip, and release continuity', async () => {
    const base = buildProject();
    const baseAsset = base.assets.find(a => a.id === IDS.assetChar);
    if (baseAsset?.kind !== 'image') throw new Error('Missing fixture image');
    const palmId = randomUUID();
    const thumbId = randomUUID();
    const bodyId = randomUUID();
    const propAssetId = randomUUID();
    const parts: CharacterPart[] = [
      {
        partId: bodyId,
        assetId: baseAsset.id,
        source: { kind: 'manual', sourceId: 'body:torso' },
        drawOrder: 0,
        visible: true,
        imageMapping: { sourceWidth: 640, sourceHeight: 640, crop: { x: 0, y: 0, width: 640, height: 640 }, exportScale: 1 },
        restTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
      },
      {
        partId: palmId,
        assetId: baseAsset.id,
        source: { kind: 'manual', sourceId: 'hand:palm:right' },
        drawOrder: 1,
        visible: true,
        imageMapping: { sourceWidth: 640, sourceHeight: 640, crop: { x: 0, y: 0, width: 640, height: 640 }, exportScale: 1 },
        restTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
      },
      {
        partId: thumbId,
        assetId: baseAsset.id,
        source: { kind: 'manual', sourceId: 'hand:thumb:right' },
        drawOrder: 2,
        visible: true,
        imageMapping: { sourceWidth: 640, sourceHeight: 640, crop: { x: 0, y: 0, width: 640, height: 640 }, exportScale: 1 },
        restTransform: { a: 1, b: 0, c: 0, d: 1, tx: 5, ty: 0 },
      },
    ];
    const withPropAsset = {
      ...base,
      assets: [
        ...base.assets,
        { ...baseAsset, id: propAssetId, name: '瓜子壳', relativePath: 'assets/shell.png', width: 40, height: 40 },
      ],
    };
    const withChar = new CharacterService().createAdaptiveParts(withPropAsset, {
      name: 'Split-hand actor', parts, sourceRootTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
    });
    const characterId = withChar.characters.at(-1)!.id;
    const placedChar = new LayerService().createFromAdaptiveCharacter(withChar, IDS.shot, characterId, { x: 500, y: 400 });
    const propLayerId = randomUUID();
    const layers = new LayerService();
    let project = ProjectSchema.parse({
      ...placedChar.project,
      shots: placedChar.project.shots.map(s => s.id !== IDS.shot ? s : {
        ...s,
        layers: [
          ...s.layers,
          {
            id: propLayerId,
            name: '瓜子壳',
            source: { kind: 'asset' as const, assetId: propAssetId },
            x: 500, y: 400, scaleX: 1, scaleY: 1, rotationDeg: 0, opacity: 1, visible: true, locked: false,
            anchor: 'center' as const, flipX: false,
            zIndex: 99,
          },
        ],
      }),
    });
    // Attach prop to palm at F0, flip thumb behind palm at F4 via character-part-order, release at F8.
    project = layers.setParentKey(project, IDS.shot, propLayerId, frameTimeMs(0), placedChar.layer.id, {
      target: { kind: 'character-part', partId: palmId }, depthMode: 'preserve',
    });
    project = layers.setParentKey(project, IDS.shot, propLayerId, frameTimeMs(8), null, { depthMode: 'preserve' });
    project = ProjectSchema.parse({
      ...project,
      shots: project.shots.map(s => s.id !== IDS.shot ? s : {
        ...s,
        timelineEvents: [
          ...s.timelineEvents,
          {
            id: randomUUID(),
            type: 'character-part-order' as const,
            layerId: placedChar.layer.id,
            partId: thumbId,
            startMs: frameTimeMs(4),
            endMs: frameTimeMs(4),
            drawOrder: 0,
          },
        ],
      }),
    });
    const reopened = await saveAndReopenProject(project);
    const shot = reopened.shots[0]!;
    const assetUrls = Object.fromEntries(reopened.assets.filter(a => a.kind === 'image').map(a => [a.id, `asset://${a.id}`]));
    const splitAt = (timeMs: number, exportMode = false) => {
      const evaluated = exportMode
        ? evaluateFormalExportFrame(reopened, shot, timeMs, []).evaluatedShot
        : evaluateShotAtTime(shot, timeMs, reopened);
      const model = buildStageRenderModel(reopened, evaluated, assetUrls);
      return resolveCharacterPropOcclusionSplits({
        project: reopened,
        shot,
        timeMs,
        layers: model.layers.flatMap(stageLayer => {
          const sourceLayer = shot.layers.find(r => r.id === stageLayer.id);
          if (!sourceLayer) return [];
          return [{
            id: stageLayer.id,
            layer: sourceLayer,
            effectiveDepth: stageLayer.effectiveDepth,
            visible: stageLayer.render.visible,
            opacity: stageLayer.render.opacity,
            parts: stageLayer.parts.map(p => ({ characterPartId: p.characterPartId, drawOrder: p.drawOrder })),
          }];
        }),
      });
    };

    // At F2 (holding, thumb drawOrder 30 > palm 10): thumb is hidden from base char and rendered after prop!
    const heldAuthoring = splitAt(frameTimeMs(2));
    const heldExport = splitAt(frameTimeMs(2), true);
    expect([...heldAuthoring.hiddenPartIdsByCharacterId.get(placedChar.layer.id) ?? []]).toEqual([thumbId]);
    expect(heldAuthoring.frontOverlaysAfterPropId.get(propLayerId)?.[0]?.characterPartIds.has(thumbId)).toBe(true);
    expect([...heldExport.hiddenPartIdsByCharacterId.get(placedChar.layer.id) ?? []]).toEqual([thumbId]);

    const visual = buildStageRenderModel(reopened, evaluateShotAtTime(shot, frameTimeMs(2), reopened), assetUrls)
      .layers.find(layer => layer.id === placedChar.layer.id)!.visual!;
    const trail = buildStageNestedGroup(reopened, {
      id: 'trail', sourceMs: 0, opacity: 0.4, visual, prefix: [],
      matrix: { a: 1, b: 0, c: 0, d: 1, tx: 5, ty: 8 },
    });
    const thumbs = heldExport.hiddenPartIdsByCharacterId.get(placedChar.layer.id)!;
    const front = splitCharacterHistory([trail], thumbs)[0]!;
    const behind = splitCharacterHistory([trail], undefined, thumbs)[0]!;
    expect(front.parts.map(part => part.characterPartId)).toEqual([thumbId]);
    expect(behind.parts.map(part => part.characterPartId)).toContain(palmId);
    expect(behind.parts.map(part => part.characterPartId)).not.toContain(thumbId);
    expect(front.sample).toBe(behind.sample);

    // At F4 (thumb flipped to drawOrder 5 <= palm 10): no front-thumb overlay!
    const flipped = splitAt(frameTimeMs(4));
    expect(flipped.hiddenPartIdsByCharacterId.size).toBe(0);
    expect(flipped.frontOverlaysAfterPropId.size).toBe(0);

    // At F10 (released): prop detached, no split overlay, thumb renders cleanly inside character.
    const released = splitAt(frameTimeMs(10));
    expect(released.hiddenPartIdsByCharacterId.size).toBe(0);
    expect(released.frontOverlaysAfterPropId.size).toBe(0);

    // Whole-hand rig without a thumb part yields no split and continues cleanly.
    const whole = handFixture();
    const wholeSplit = resolveCharacterPropOcclusionSplits({
      project: whole.project,
      shot: whole.project.shots[0]!,
      timeMs: 0,
      layers: [{
        id: whole.layer.id,
        layer: whole.layer,
        effectiveDepth: 0,
        visible: true,
        opacity: 1,
        parts: [{ characterPartId: whole.handPart.partId, drawOrder: 0 }],
      }],
    });
    expect(wholeSplit.frontOverlaysAfterPropId.size).toBe(0);
  });

  it('never hoists the opposite hand thumb, splits both hands independently, and skips non-hand attachments (R3 #2118)', () => {
    const base = buildProject();
    const baseAsset = base.assets.find(a => a.id === IDS.assetChar);
    if (baseAsset?.kind !== 'image') throw new Error('Missing fixture image');
    const makePart = (sourceId: string, drawOrder: number): CharacterPart => ({
      partId: randomUUID(),
      assetId: baseAsset.id,
      source: { kind: 'manual', sourceId },
      drawOrder,
      visible: true,
      imageMapping: { sourceWidth: 640, sourceHeight: 640, crop: { x: 0, y: 0, width: 640, height: 640 }, exportScale: 1 },
      restTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
    });
    const torso = makePart('body:torso', 0);
    const palmL = makePart('hand:palm:left', 1);
    const thumbL = makePart('hand.L.thumb', 2);
    const palmR = makePart('hand:palm:right', 3);
    const thumbR = makePart('thumb.right', 4);
    const created = new CharacterService().createAdaptiveParts(base, {
      name: 'Two-hand actor',
      parts: [torso, palmL, thumbL, palmR, thumbR],
      sourceRootTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
    });
    const characterId = created.characters.at(-1)!.id;
    const layers = new LayerService();
    const placedChar = layers.createFromAdaptiveCharacter(created, IDS.shot, characterId, { x: 500, y: 400 });
    const propL = randomUUID();
    const propR = randomUUID();
    const propTorso = randomUUID();
    let project = ProjectSchema.parse({
      ...placedChar.project,
      shots: placedChar.project.shots.map(s => s.id !== IDS.shot ? s : {
        ...s,
        layers: [
          ...s.layers,
          ...[propL, propR, propTorso].map((id, i) => ({
            id, name: `Prop-${i}`, source: { kind: 'asset' as const, assetId: baseAsset.id },
            x: 500, y: 400, scaleX: 1, scaleY: 1, rotationDeg: 0, opacity: 1, visible: true, locked: false,
            anchor: 'center' as const, flipX: false, zIndex: 10 + i,
          })),
        ],
      }),
    });
    const shotParts = [torso, palmL, thumbR, palmR, thumbL].map(p => ({ characterPartId: p.partId, drawOrder: p.drawOrder }));

    // Case 1: Left palm holding propL ONLY while right thumb is higher drawOrder -> splits ONLY thumbL, NEVER thumbR!
    let p1 = layers.setParentKey(project, IDS.shot, propL, 0, placedChar.layer.id, {
      target: { kind: 'character-part', partId: palmL.partId }, depthMode: 'preserve',
    });
    const l1 = p1.shots[0]!.layers.find(l => l.id === propL)!;
    const splitLeftOnly = resolveCharacterPropOcclusionSplits({
      project: p1, shot: p1.shots[0]!, timeMs: 0,
      layers: [
        { id: placedChar.layer.id, layer: placedChar.layer, effectiveDepth: 0, visible: true, opacity: 1, parts: shotParts },
        { id: propL, layer: l1, effectiveDepth: 0, visible: true, opacity: 1, parts: [] },
      ],
    });
    expect([...splitLeftOnly.hiddenPartIdsByCharacterId.get(placedChar.layer.id) ?? []]).toEqual([thumbL.partId]);
    expect(splitLeftOnly.frontOverlaysAfterPropId.get(propL)?.[0]?.characterPartIds.has(thumbR.partId)).toBe(false);

    // Case 2: Non-hand attachment (torso) -> NO split!
    p1 = layers.setParentKey(project, IDS.shot, propTorso, 0, placedChar.layer.id, {
      target: { kind: 'character-part', partId: torso.partId }, depthMode: 'preserve',
    });
    const lt = p1.shots[0]!.layers.find(l => l.id === propTorso)!;
    const splitTorso = resolveCharacterPropOcclusionSplits({
      project: p1, shot: p1.shots[0]!, timeMs: 0,
      layers: [
        { id: placedChar.layer.id, layer: placedChar.layer, effectiveDepth: 0, visible: true, opacity: 1, parts: shotParts },
        { id: propTorso, layer: lt, effectiveDepth: 0, visible: true, opacity: 1, parts: [] },
      ],
    });
    expect(splitTorso.hiddenPartIdsByCharacterId.size).toBe(0);
    expect(splitTorso.frontOverlaysAfterPropId.size).toBe(0);

    // Case 3: Both hands hold separate props -> each prop splits ONLY its own thumb (no duplicate, no leak)!
    project = layers.setParentKey(project, IDS.shot, propL, 0, placedChar.layer.id, {
      target: { kind: 'character-part', partId: palmL.partId }, depthMode: 'preserve',
    });
    project = layers.setParentKey(project, IDS.shot, propR, 0, placedChar.layer.id, {
      target: { kind: 'character-part', partId: palmR.partId }, depthMode: 'preserve',
    });
    const dualChar = project.shots[0]!.layers.find(l => l.id === placedChar.layer.id)!;
    const dualLeft = project.shots[0]!.layers.find(l => l.id === propL)!;
    const dualRight = project.shots[0]!.layers.find(l => l.id === propR)!;
    const splitDual = resolveCharacterPropOcclusionSplits({
      project, shot: project.shots[0]!, timeMs: 0,
      layers: [
        { id: dualChar.id, layer: dualChar, effectiveDepth: 0, visible: true, opacity: 1, parts: shotParts },
        { id: dualLeft.id, layer: dualLeft, effectiveDepth: 0, visible: true, opacity: 1, parts: [] },
        { id: dualRight.id, layer: dualRight, effectiveDepth: 0, visible: true, opacity: 1, parts: [] },
      ],
    });
    expect([...splitDual.frontOverlaysAfterPropId.get(propL)?.[0]?.characterPartIds ?? []]).toEqual([thumbL.partId]);
    expect([...splitDual.frontOverlaysAfterPropId.get(propR)?.[0]?.characterPartIds ?? []]).toEqual([thumbR.partId]);

    // Case 4: Ambiguous non-part binding with both left & right palms -> whole-hand fallback (no guess)!
    const pAmb = layers.setParentKey(project, IDS.shot, propL, 0, placedChar.layer.id, { depthMode: 'preserve' });
    const lAmb = pAmb.shots[0]!.layers.find(l => l.id === propL)!;
    const splitAmb = resolveCharacterPropOcclusionSplits({
      project: pAmb, shot: pAmb.shots[0]!, timeMs: 0,
      layers: [
        { id: placedChar.layer.id, layer: placedChar.layer, effectiveDepth: 0, visible: true, opacity: 1, parts: shotParts },
        { id: propL, layer: lAmb, effectiveDepth: 0, visible: true, opacity: 1, parts: [] },
      ],
    });
    expect(splitAmb.hiddenPartIdsByCharacterId.size).toBe(0);
    expect(splitAmb.frontOverlaysAfterPropId.size).toBe(0);
  });

  it('prefers explicit hand-bone branch ancestry over reused opposite-side artwork names (F2 #2119)', async () => {
    const base = buildProject();
    const baseAsset = base.assets.find(a => a.id === IDS.assetChar);
    if (baseAsset?.kind !== 'image') throw new Error('Missing fixture image');
    const makePart = (sourceId: string, drawOrder: number): CharacterPart => ({
      partId: randomUUID(),
      assetId: baseAsset.id,
      source: { kind: 'manual', sourceId },
      drawOrder,
      visible: true,
      imageMapping: { sourceWidth: 640, sourceHeight: 640, crop: { x: 0, y: 0, width: 640, height: 640 }, exportScale: 1 },
      restTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
    });
    const palmL = makePart('hand:palm:left', 0);
    const thumbL = makePart('hand:thumb:left', 1);
    const palmR = makePart('hand:palm:right', 2);
    // Reused left-thumb artwork attached to the RIGHT hand bone branch!
    const thumbR = makePart('thumb.left', 3);
    let project = new CharacterService().createAdaptiveParts(base, {
      name: 'Branch priority actor',
      parts: [palmL, thumbL, palmR, thumbR],
      sourceRootTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
    });
    const characterId = project.characters.at(-1)!.id;
    const rootId = '00000000-0000-4000-8000-000000000901';
    const palmLBoneId = '00000000-0000-4000-8000-000000000902';
    const thumbLBoneId = '00000000-0000-4000-8000-000000000903';
    const palmRBoneId = '00000000-0000-4000-8000-000000000904';
    const thumbRBoneId = '00000000-0000-4000-8000-000000000905';
    const bones: CharacterBone[] = [
      { id: rootId, name: '躯干', parentBoneId: null, restLocal: { x: 0, y: 0, rotationDeg: 0 } },
      { id: palmLBoneId, name: '左掌', semanticSlot: 'hand.L', parentBoneId: rootId, restLocal: { x: -40, y: 0, rotationDeg: 0 }, partId: palmL.partId },
      { id: thumbLBoneId, name: '拇指A', parentBoneId: palmLBoneId, restLocal: { x: -10, y: -10, rotationDeg: 0 }, partId: thumbL.partId },
      { id: palmRBoneId, name: '右掌', semanticSlot: 'hand.R', parentBoneId: rootId, restLocal: { x: 40, y: 0, rotationDeg: 0 }, partId: palmR.partId },
      { id: thumbRBoneId, name: '拇指B', parentBoneId: palmRBoneId, restLocal: { x: 10, y: -10, rotationDeg: 0 }, partId: thumbR.partId },
    ];
    project = withBones(project, characterId, bones);
    const layers = new LayerService();
    const placedChar = layers.createFromAdaptiveCharacter(project, IDS.shot, characterId, { x: 500, y: 400 });
    const propL = randomUUID();
    project = ProjectSchema.parse({
      ...placedChar.project,
      shots: placedChar.project.shots.map(s => s.id !== IDS.shot ? s : {
        ...s,
        layers: [
          ...s.layers,
          {
            id: propL, name: 'Left prop', source: { kind: 'asset' as const, assetId: baseAsset.id },
            x: 500, y: 400, scaleX: 1, scaleY: 1, rotationDeg: 0, opacity: 1, visible: true, locked: false,
            anchor: 'center' as const, flipX: false, zIndex: 99,
          },
        ],
      }),
    });
    project = layers.setParentKey(project, IDS.shot, propL, 0, placedChar.layer.id, {
      target: { kind: 'character-part', partId: palmL.partId }, depthMode: 'preserve',
    });
    const reopened = await saveAndReopenProject(project);
    const shot = reopened.shots[0]!;
    const assetUrls = Object.fromEntries(reopened.assets.filter(a => a.kind === 'image').map(a => [a.id, `asset://${a.id}`]));
    for (const exportMode of [false, true]) {
      const evaluated = exportMode
        ? evaluateFormalExportFrame(reopened, shot, frameTimeMs(2), []).evaluatedShot
        : evaluateShotAtTime(shot, frameTimeMs(2), reopened);
      const model = buildStageRenderModel(reopened, evaluated, assetUrls);
      const split = resolveCharacterPropOcclusionSplits({
        project: reopened, shot, timeMs: frameTimeMs(2),
        layers: model.layers.flatMap(stageLayer => {
          const sourceLayer = shot.layers.find(r => r.id === stageLayer.id);
          if (!sourceLayer) return [];
          return [{
            id: stageLayer.id, layer: sourceLayer, effectiveDepth: stageLayer.effectiveDepth,
            visible: stageLayer.render.visible, opacity: stageLayer.render.opacity,
            parts: stageLayer.parts.map(p => ({ characterPartId: p.characterPartId, drawOrder: p.drawOrder })),
          }];
        }),
      });
      expect([...split.hiddenPartIdsByCharacterId.get(placedChar.layer.id) ?? []]).toEqual([thumbL.partId]);
      expect(split.frontOverlaysAfterPropId.get(propL)?.[0]?.characterPartIds.has(thumbR.partId)).toBe(false);
    }
  });

  it('tracks mouth contact mark with head/body motion, aligns prop at shell-open, and detaches cleanly on release', async () => {
    const base = buildProject();
    const baseAsset = base.assets.find(a => a.id === IDS.assetChar);
    if (baseAsset?.kind !== 'image') throw new Error('Missing fixture image');
    const rootBoneId = '00000000-0000-4000-8000-000000000801';
    const headBoneId = '00000000-0000-4000-8000-000000000802';
    const shoulderId = '00000000-0000-4000-8000-000000000803';
    const forearmId = '00000000-0000-4000-8000-000000000804';
    const handBoneId = '00000000-0000-4000-8000-000000000805';
    const handPartId = randomUUID();
    const propAssetId = randomUUID();
    const propLayerId = randomUUID();
    const handPart: CharacterPart = {
      partId: handPartId,
      assetId: baseAsset.id,
      source: { kind: 'manual', sourceId: 'hand:right' },
      drawOrder: 0,
      visible: true,
      imageMapping: { sourceWidth: 640, sourceHeight: 640, crop: { x: 0, y: 0, width: 640, height: 640 }, exportScale: 1 },
      restTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
    };
    const bones: CharacterBone[] = [
      { id: rootBoneId, name: '根骨', parentBoneId: null, restLocal: { x: 0, y: 0, rotationDeg: 0 } },
      { id: headBoneId, name: '头部', parentBoneId: rootBoneId, restLocal: { x: 0, y: -90, rotationDeg: 0 } },
      { id: shoulderId, name: '右大臂', parentBoneId: rootBoneId, restLocal: { x: 30, y: -60, rotationDeg: 0 } },
      { id: forearmId, name: '右小臂', parentBoneId: shoulderId, restLocal: { x: 0, y: 80, rotationDeg: 0 } },
      { id: handBoneId, name: '右手', semanticSlot: 'hand.R', parentBoneId: forearmId, restLocal: { x: 0, y: 80, rotationDeg: 0 }, partId: handPartId, length: 30 },
    ];
    let project = new CharacterService().createAdaptiveParts({
      ...base,
      assets: [
        ...base.assets,
        { ...baseAsset, id: propAssetId, name: '花生壳', relativePath: 'assets/peanut.png', width: 32, height: 32 },
      ],
    }, {
      name: 'Mouth actor', parts: [handPart], sourceRootTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
    });
    const characterId = project.characters.at(-1)!.id;
    project = withBones(project, characterId, bones);
    const placed = new LayerService().createFromAdaptiveCharacter(project, IDS.shot, characterId, { x: 640, y: 560 });
    project = withClip(placed.project, IDS.shot, placed.layer.id);
    project = ProjectSchema.parse({
      ...project,
      shots: project.shots.map(s => s.id !== IDS.shot ? s : {
        ...s,
        layers: [
          ...s.layers,
          {
            id: propLayerId, name: '花生壳',
            source: { kind: 'asset' as const, assetId: propAssetId },
            x: 540, y: 420, scaleX: 1, scaleY: 1, rotationDeg: 0, opacity: 1, visible: true, locked: false,
            anchor: 'center' as const, flipX: false,
            zIndex: 99,
          },
        ],
      }),
    });
    // Author mouth mark directly on the evaluated head bone in stage space (should bind anchorBoneId === headBoneId!).
    const initialActorEval = evaluateShotAtTime(project.shots[0]!, 0, project).layers.find(l => l.id === placed.layer.id)!;
    const initialHeadWorld = initialActorEval.characterBonePose!.find(b => b.boneId === headBoneId)!.world;
    const clipCenter = hasClipCenter(project.shots[0]!.layers.find(l => l.id === placed.layer.id)!);
    const initialMouthStage = {
      x: initialActorEval.x + initialHeadWorld.tx - clipCenter.x + 8,
      y: initialActorEval.y + initialHeadWorld.ty - clipCenter.y + 5,
    };
    project = editLayerContactMark(project, IDS.shot, placed.layer.id, {
      kind: 'contact.mark',
      timeMs: 0,
      mark: { name: '嘴边', kind: 'mouth', start: initialMouthStage },
    });
    project = editLayerContactMark(project, IDS.shot, propLayerId, {
      kind: 'contact.mark',
      timeMs: 0,
      mark: { name: '握点', kind: 'grip', start: { x: 554, y: 412 } },
    });
    const actorLayerBefore = project.shots[0]!.layers.find(l => l.id === placed.layer.id)!;
    const mouthMark = actorLayerBefore.contactMarks!.find(m => m.kind === 'mouth')!;
    const gripMark = project.shots[0]!.layers.find(l => l.id === propLayerId)!.contactMarks!.find(m => m.kind === 'grip')!;
    expect(mouthMark.anchorBoneId).toBe(headBoneId);

    // Move head bone and verify mouth mark follows it!
    const poseService = new CharacterBoneService();
    const headRotated = poseService.applyBonePose(project, {
      shotId: IDS.shot, layerId: placed.layer.id, boneId: headBoneId, timeMs: 0,
    }, { 'transform.rotationDeg': 20 });
    const evalBefore = evaluateShotAtTime(project.shots[0]!, 0, project).layers.find(l => l.id === placed.layer.id)!;
    const evalAfter = evaluateShotAtTime(headRotated.shots[0]!, 0, headRotated).layers.find(l => l.id === placed.layer.id)!;
    const mouthBefore = resolveLayerContactMarkStagePoint(actorLayerBefore, evalBefore, mouthMark);
    const mouthAfter = resolveLayerContactMarkStagePoint(
      headRotated.shots[0]!.layers.find(l => l.id === placed.layer.id)!, evalAfter, mouthMark,
    );
    expect(Math.hypot(mouthAfter.x - mouthBefore.x, mouthAfter.y - mouthBefore.y)).toBeGreaterThan(1);

    // Plan mouth action: grasp F0 -> align mouth F4..F6 -> release F8 -> independent flight F8..F12.
    const action = {
      propId: propLayerId,
      actorId: placed.layer.id,
      handId: handBoneId,
      gripMarkId: gripMark.id,
      mouthMarkId: mouthMark.id,
      graspFrame: 0,
      mouthFrame: 4,
      openEndFrame: 6,
      releaseFrame: 8,
      flightEndFrame: 12,
      releasePush: { x: 10, y: -2 },
    };
    const withRebind = (frame: number) => new LayerService().setParentKey(
      headRotated, IDS.shot, propLayerId, frameTimeMs(frame, headRotated.fps), placed.layer.id, { depthMode: 'preserve' },
    );
    expect(() => planPropMouthAction(withRebind(9), IDS.shot, action)).toThrow(/第 9 帧/);
    expect(() => planPropMouthAction(withRebind(7), IDS.shot, action)).toThrow(/第 7 帧/);
    const later = planPropMouthAction(withRebind(13), IDS.shot, action);
    expect(later.project.shots[0]!.layers.find(l => l.id === propLayerId)?.parentKeys)
      .toContainEqual(expect.objectContaining({ timeMs: frameTimeMs(13, headRotated.fps), parentLayerId: placed.layer.id }));
    const planned = planPropMouthAction(headRotated, IDS.shot, action);
    expect(planned.shellOpenFrame).toBe(4);
    expect(planned.maxMouthGapPx).toBeLessThanOrEqual(2);

    // Save/reopen and verify prop position at F12 stays identical even if the actor moves after release!
    const reopened = await saveAndReopenProject(planned.project);
    const propAt12Before = evaluateFormalExportFrame(reopened, reopened.shots[0]!, frameTimeMs(12), [])
      .evaluatedShot.layers.find(l => l.id === propLayerId)!;
    const actorMovedAfterRelease = new LayerService().updatePosition(reopened, IDS.shot, placed.layer.id, { x: 700, y: 400 });
    const propAt12After = evaluateShotAtTime(actorMovedAfterRelease.shots[0]!, frameTimeMs(12), actorMovedAfterRelease)
      .layers.find(l => l.id === propLayerId)!;
    expect(propAt12After.x).toBeCloseTo(propAt12Before.x, 3);
    expect(propAt12After.y).toBeCloseTo(propAt12Before.y, 3);

    // Delayed grasp (F1 #2119): graspFrame = 2 must leave F0 and F1 untouched at (540, 420)!
    const delayed = planPropMouthAction(headRotated, IDS.shot, {
      propId: propLayerId,
      actorId: placed.layer.id,
      handId: handBoneId,
      gripMarkId: gripMark.id,
      mouthMarkId: mouthMark.id,
      graspFrame: 2,
      mouthFrame: 4,
      openEndFrame: 6,
      releaseFrame: 8,
      flightEndFrame: 12,
      releasePush: { x: 10, y: -2 },
    });
    const delayedReopened = await saveAndReopenProject(delayed.project);
    const propAt0 = evaluateShotAtTime(delayedReopened.shots[0]!, frameTimeMs(0), delayedReopened).layers.find(l => l.id === propLayerId)!;
    const propAt1 = evaluateShotAtTime(delayedReopened.shots[0]!, frameTimeMs(1), delayedReopened).layers.find(l => l.id === propLayerId)!;
    expect(propAt0.x).toBeCloseTo(540, 3);
    expect(propAt0.y).toBeCloseTo(420, 3);
    expect(propAt1.x).toBeCloseTo(540, 3);
    expect(propAt1.y).toBeCloseTo(420, 3);
    expect(delayed.maxMouthGapPx).toBeLessThanOrEqual(2);

    // T1 #2120: F1 rotation (1 deg, ease-in-out) and F7 rotation (3 deg) must NOT become step!
    const withRot = ProjectSchema.parse({
      ...headRotated,
      shots: headRotated.shots.map(s => s.id !== IDS.shot ? s : {
        ...s,
        layers: s.layers.map(l => l.id !== propLayerId ? l : {
          ...l,
          shotMotion: {
            tracks: [{
              target: { kind: 'layer' as const, layerId: propLayerId },
              property: 'transform.rotationDeg' as const,
              keys: [
                { timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
                { timeMs: frameTimeMs(1, headRotated.fps), value: 1, interpolationToNext: 'ease-in-out' as const },
                { timeMs: frameTimeMs(7, headRotated.fps), value: 3, interpolationToNext: 'linear' as const },
              ],
            }],
          },
        }),
      }),
    });
    const rotDelayed = planPropMouthAction(withRot, IDS.shot, {
      propId: propLayerId,
      actorId: placed.layer.id,
      handId: handBoneId,
      gripMarkId: gripMark.id,
      mouthMarkId: mouthMark.id,
      graspFrame: 2,
      mouthFrame: 4,
      openEndFrame: 6,
      releaseFrame: 8,
      flightEndFrame: 12,
      releasePush: { x: 10, y: -2 },
    });
    const rotReopened = await saveAndReopenProject(rotDelayed.project);
    const rotProp = rotReopened.shots[0]!.layers.find(l => l.id === propLayerId)!;
    const rotTrack = rotProp.shotMotion!.tracks.find(t => t.property === 'transform.rotationDeg')!;
    const rotKeyF1 = rotTrack.keys.find(k => k.timeMs === frameTimeMs(1, rotReopened.fps))!;
    expect(rotKeyF1.value).toBe(1);
    expect(rotKeyF1.interpolationToNext).toBe('ease-in-out');
  });
});
