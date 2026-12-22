import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  CharacterService,
  LayerService,
  ProjectSchema,
  evaluateShotAtTime,
  resolveLayerVisualParts,
  type CharacterPart,
} from '../../src/domain';
import { LayerContactKindSchema } from '../../src/domain/models/layerContactMark';
import { CharacterPartInstanceService } from '../../src/domain/services/CharacterPartInstanceService';
import { editLayerContactMark } from '../../src/domain/services/LayerContactMarkService';
import { DesktopAutomationCommandSchema } from '../../src/shared/desktop-automation-api';
import { applyDesktopCharacterEdit } from '../../src/renderer/shell/desktopAutomationCharacter';
import { saveAndReopenProject } from '../helpers/saveAndReopenProject';
import { IDS, buildProject } from './domain/testProject';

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
});
