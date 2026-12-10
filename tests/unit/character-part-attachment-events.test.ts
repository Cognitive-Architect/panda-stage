import { describe, expect, it } from 'vitest';
import {
  CharacterPartAttachmentEventService, DialogueService, LayerMotionService, LayerService,
  ProjectSchema, TimelineEventBatchService, evaluateShotAtTime, frameTimeMs,
  exportFrameTimeMs,
  resolveCharacterPartAttachmentAtTime, resolveLayerVisualParts,
  type CharacterPartAttachmentEvent, type CharacterPartVisualSource, type Project,
} from '../../src/domain';
import { CharacterPartInstanceService } from '../../src/domain/services/CharacterPartInstanceService';
import { listShotRuntimeImageAssets } from '../../src/domain/selectors/temporalRender';
import { collectExportPreparationMedia } from '../../src/domain/export-preparation';
import { evaluateFormalExportFrame } from '../../src/export-renderer/evaluateExportShotAtTime';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { characterPartAnimationFixture } from '../helpers/characterPartAnimationFixture';
import { FACE_GRAPHIC_ID } from '../helpers/graphicFaceProject';
import { IDS } from './domain/testProject';

const IMAGE_A = 'a6400100-0000-4000-8000-000000000001';
const IMAGE_B = 'a6400100-0000-4000-8000-000000000002';

function image(id: string): CharacterPartVisualSource {
  return {
    kind: 'image', assetId: id,
    imageMapping: { crop: { x: 0, y: 0, width: 640, height: 640 }, sourceWidth: 640, sourceHeight: 640, exportScale: 1 },
  };
}
function fixture() {
  let count = 0;
  const built = characterPartAnimationFixture();
  const asset = built.project.assets.find(item => item.id === IDS.assetChar)!;
  const project = ProjectSchema.parse({
    ...built.project,
    assets: [...built.project.assets, ...[IMAGE_A, IMAGE_B].map((id, index) => ({
      ...asset, id, name: 'Alternate costume ' + index, relativePath: 'assets/costume-' + index + '.png',
    }))],
  });
  return {
    ...built, project, service: new CharacterPartAttachmentEventService({
      createId: () => 'a6400200-0000-4000-8000-' + String(++count).padStart(12, '0'),
    }),
    target: { shotId: IDS.shot, layerId: built.layerId, partId: built.imagePartId },
  };
}
function attachmentRows(project: Project): CharacterPartAttachmentEvent[] {
  return project.shots[0]!.timelineEvents.filter((event): event is CharacterPartAttachmentEvent =>
    event.type === 'character-part-attachment');
}
function assetAt(project: Project, eventTarget: { layerId: string; partId: string }, timeMs: number,
  unavailable?: (id: string) => boolean): string | undefined {
  const shot = project.shots[0]!;
  const evaluated = evaluateShotAtTime(shot, timeMs, project).layers.find(layer => layer.id === eventTarget.layerId)!;
  return resolveLayerVisualParts(project, shot, evaluated, timeMs, unavailable).parts
    .find(part => part.partId.endsWith(':' + eventTarget.partId))?.assetId;
}

describe('#1640 formal Character Part attachment points', () => {
  it('uses exact Shot time, keeps explicit source and inherit distinct, and restores the current base after reopening', () => {
    const { project, target, service } = fixture();
    const instance = new CharacterPartInstanceService();
    const frame30 = frameTimeMs(30);
    const frame60 = frameTimeMs(60);
    const keyA = service.setSource(project, { ...target, timeMs: frame30, source: image(IMAGE_A) });
    const withInherit = service.setInherit(keyA, { ...target, timeMs: frame60 });
    const viewed = ProjectSchema.parse(JSON.parse(JSON.stringify(withInherit)));
    for (const [time, expected] of [[frame60, IDS.assetChar], [frame30, IMAGE_A], [frame30 - 1, IDS.assetChar], [frame60 - 1, IMAGE_A]] as const) {
      expect(assetAt(viewed, target, time)).toBe(expected);
    }
    expect(resolveCharacterPartAttachmentAtTime(viewed.shots[0]!.timelineEvents, target.layerId, target.partId, frame60)?.attachment)
      .toEqual({ kind: 'inherit' });

    const alternateBase = instance.replace(viewed, { ...target, source: image(IMAGE_B) });
    expect(assetAt(alternateBase, target, 0)).toBe(IMAGE_B);
    expect(assetAt(alternateBase, target, frame30)).toBe(IMAGE_A);
    expect(assetAt(alternateBase, target, frame30, id => id === IMAGE_A)).toBe(IMAGE_B);
    expect(assetAt(alternateBase, target, frame60)).toBe(IMAGE_B);
    const event60 = attachmentRows(alternateBase)[1]!;
    const withoutReset = service.delete(alternateBase, { shotId: target.shotId, layerId: target.layerId, eventId: event60.id });
    expect(assetAt(withoutReset, target, frame60)).toBe(IMAGE_A);

    const explicitSameSource = service.setSource(alternateBase, { ...target, timeMs: frame60, source: image(IMAGE_B) });
    expect(attachmentRows(explicitSameSource)[1]).toMatchObject({ id: event60.id, attachment: { kind: 'source' } });
    const rebased = instance.restore(explicitSameSource, target);
    expect(assetAt(rebased, target, frame60)).toBe(IMAGE_B);
    expect(attachmentRows(rebased)).toHaveLength(2);
    expect(service.setSource(rebased, { ...target, timeMs: frame60, source: image(IMAGE_B) })).toBe(rebased);
    expect(rebased.shots[0]!.layers.find(layer => layer.id === target.layerId)?.shotMotion).toBeUndefined();
  });

  it('prepares a future-only image for preview and export, and refuses the end boundary', () => {
    const { project, target, service } = fixture();
    const shot = project.shots[0]!;
    expect(() => service.setInherit(project, { ...target, timeMs: shot.durationMs })).toThrow(/有效帧/u);
    const next = service.setSource(project, { ...target, timeMs: shot.durationMs - 1, source: image(IMAGE_A) });
    const [event] = attachmentRows(next);
    expect(event!.startMs).toBeLessThan(shot.durationMs);
    expect(event!.startMs).toBe(event!.endMs);
    expect(assetAt(next, target, 0)).not.toBe(IMAGE_A);
    expect(listShotRuntimeImageAssets(next, next.shots[0]!).map(asset => asset.id)).toContain(IMAGE_A);
    expect(collectExportPreparationMedia(next, target.layerId).map(item => item.asset.id)).toContain(IMAGE_A);
  });

  it('switches on the same authored frame for editor seek and a floored actual export sample', () => {
    const { project, target, service } = fixture();
    const next = service.setSource(project, { ...target, timeMs: frameTimeMs(1), source: image(IMAGE_A) });
    const shot = next.shots[0]!;
    const sample = exportFrameTimeMs(1);
    expect(sample).toBe(41);
    expect(assetAt(next, target, sample)).toBe(IDS.assetChar);
    expect(assetAt(next, target, frameTimeMs(1))).toBe(IMAGE_A);
    const exportFrame = evaluateFormalExportFrame(next, shot, sample, []).evaluatedShot;
    const layer = exportFrame.layers.find(item => item.id === target.layerId)!;
    expect(resolveLayerVisualParts(next, shot, layer, sample).parts[0]?.assetId).toBe(IMAGE_A);
  });

  it('shifts selected Parts on one frame grid without inter-Part collisions or ms drift', () => {
    const { project, target, graphicPartId, service } = fixture();
    const other = { ...target, partId: graphicPartId };
    const initial = service.setInherit(
      service.setInherit(service.setInherit(project, { ...target, timeMs: 42 }), { ...other, timeMs: 83 }),
      { ...other, timeMs: 42 },
    );
    const [a, b, c] = attachmentRows(initial);
    const batch = new TimelineEventBatchService();
    const command = {
      shotId: target.shotId, eventIds: [a!.id, b!.id, c!.id],
      edit: { action: 'shift' as const, deltaMs: 42 },
    };
    const plan = batch.plan(initial, command);
    expect(plan.deltaFrames).toBe(1);
    expect(plan.entries.map(entry => entry.nextStartMs)).toEqual([83, 125, 83]);
    const moved = batch.apply(initial, command);
    expect(attachmentRows(moved).map(({ id, startMs }) => [id, startMs]))
      .toEqual([[a!.id, 83], [b!.id, 125], [c!.id, 83]]);
    expect(() => batch.apply(moved, {
      shotId: target.shotId, eventIds: [c!.id], edit: { action: 'shift', deltaMs: 42 },
    })).toThrow(/重合/u);
    expect(batch.apply(moved, {
      shotId: target.shotId, eventIds: [a!.id], edit: { action: 'shift', deltaMs: 20 },
    })).toBe(moved);
    const clamped = batch.plan(moved, {
      shotId: target.shotId, eventIds: [a!.id, b!.id], boundaryMode: 'clamp',
      edit: { action: 'shift', deltaMs: 99999 },
    });
    expect(Math.max(...clamped.entries.map(entry => entry.nextStartMs))).toBeLessThan(moved.shots[0]!.durationMs);
  });

  it('aligns a mixed Dialogue, root key and attachment shift through the same formal batch plan', () => {
    const { project, target, service } = fixture();
    const keyed = service.setInherit(project, { ...target, timeMs: frameTimeMs(1) });
    const [attachment] = attachmentRows(keyed);
    const at = frameTimeMs(2);
    const graphic = new LayerService().createFromAnimation(keyed, target.shotId, {
      animationId: FACE_GRAPHIC_ID, startTimeMs: 0, position: { x: 960, y: 540 },
    });
    const animated = new LayerMotionService().applyTransform(graphic.project, {
      shotId: target.shotId, layerId: graphic.layer.id, timeMs: at, autoKey: true,
    }, { x: 123 });
    const dialogues = new DialogueService();
    const authored = dialogues.create(animated, {
      shotId: target.shotId, speakerType: 'narrator', text: 'First line', pointTimeMs: 500,
    });
    const id = authored.shots[0]!.dialogues[0]!.id;
    const initial = dialogues.setTiming(authored, { shotId: target.shotId, dialogueId: id, startMs: 500, endMs: 700 });
    const batch = new TimelineEventBatchService();
    const input = {
      shotId: target.shotId, dialogueIds: [id], eventIds: [attachment!.id], deltaMs: 42,
      layerMotionSpans: [{ id: 'key-selection', layerId: graphic.layer.id, startMs: at, endMs: at }],
    };
    const plan = batch.planCrossTypeShift(initial, input);
    expect(plan.deltaFrames).toBe(1);
    expect(plan.deltaMs).toBe(41);
    expect(plan.actionPlan?.entries[0]?.nextStartMs).toBe(frameTimeMs(2));
    expect(plan.actionPlan?.motionSpanEntries[0]?.keyMoves).toEqual([{ fromTimeMs: 83, toTimeMs: 125 }]);
    const after = batch.applyCrossTypeShift(initial, input);
    expect(after.shots[0]!.dialogues[0]).toMatchObject({ startMs: 541, endMs: 741 });
    expect(attachmentRows(after)[0]).toMatchObject({ id: attachment!.id, startMs: 83, endMs: 83 });
  });

  it('pastes calibrated source and inherit together with fresh independent IDs and one History entry', () => {
    const { project, target, service } = fixture();
    const initial = service.setInherit(
      service.setSource(project, { ...target, timeMs: 0, source: image(IMAGE_A), sizeMode: 'original' }),
      { ...target, timeMs: 125 },
    );
    const editor = new EditorProjectStore();
    editor.open('/tmp/part-attachment-test', initial);
    const before = editor.getSnapshot()!.project;
    const points = attachmentRows(before);
    const paste = points.map(point => ({ ...target, origin: target, timeMs: point.startMs + 500, attachment: point.attachment }));
    const next = service.pasteMany(before, paste);
    const added = attachmentRows(next).slice(2);
    expect(added.map(point => point.attachment)).toEqual(points.map(point => point.attachment));
    expect(new Set(attachmentRows(next).map(point => point.id)).size).toBe(4);
    expect(() => service.pasteMany(next, paste)).toThrow(/已有换件键/u);
    editor.updateProject(next, '粘贴换件键');
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    editor.undo();
    expect(attachmentRows(editor.getSnapshot()!.project)).toEqual(points);
    editor.redo();
    expect(attachmentRows(editor.getSnapshot()!.project)).toEqual(attachmentRows(next));
    const removed = service.removeMany(next, { shotId: target.shotId, eventIds: added.map(point => point.id) });
    expect(attachmentRows(removed)).toEqual(points);
  });
});
