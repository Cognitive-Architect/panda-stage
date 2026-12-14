import { describe, expect, it } from 'vitest';
import {
  ProjectSchema,
  ShotService,
  assignCharacterSkinToTargets,
  replaceCharacterDefinitionInPlace,
  restoreParkedRigDataOnCharacter,
  setLayerControllerKey,
  setLayerControllerValue,
  upsertCharacterController,
  upsertCharacterSkin,
  upsertCharacterSkinEvent,
} from '../../src/domain';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildBoneFixture, withBones } from '../helpers/boneTreeFixtures';

const EXTRA = {
  bone1: '50000000-0000-4000-8000-000000000001',
  ctrl1: '50000000-0000-4000-8000-000000000011',
  skin1: '50000000-0000-4000-8000-000000000021',
  expr1: '50000000-0000-4000-8000-000000000031',
  exprEv1: '50000000-0000-4000-8000-000000000032',
  singleChar: '50000000-0000-4000-8000-000000000041',
  singleExpr: '50000000-0000-4000-8000-000000000042',
  oldBacklogSourceChar: '50000000-0000-4000-8000-000000000099',
  oldBacklogSkin: '50000000-0000-4000-8000-000000000098',
};

describe('R007: Lossless character replacement, backlog preservation & full round-trip restore', () => {
  it('U16/U17: preserves pre-existing parked backlog, parks incompatible controllers/bonePose/skin/events instead of deleting, and restores losslessly on return swap + single Undo', () => {
    const fixture = buildBoneFixture();
    let proj = withBones(fixture.project, fixture.characterId, [
      {
        id: EXTRA.bone1,
        name: 'right-arm',
        parentBoneId: null,
        restLocal: { x: 0, y: 0, rotationDeg: 0 },
      },
    ]);
    const part0 = fixture.partIds[0]!;
    const shotId = proj.shots[0]!.id;
    const layerId = fixture.layerId;
    const assetId = proj.assets[0]!.id;

    const otherSingleCharId = proj.characters.find((c) => c.id !== fixture.characterId)!.id;

    // Add expression on Adaptive Parts char
    proj = ProjectSchema.parse({
      ...proj,
      characters: proj.characters.map((ch) =>
        ch.id !== fixture.characterId || ch.mode !== 'adaptive-parts'
          ? ch
          : {
              ...ch,
              expressions: [
                ...(ch.expressions ?? []),
                { id: EXTRA.expr1, name: 'Happy', assetId },
              ],
            },
      ),
      shots: proj.shots.map((s) => ({
        ...s,
        durationMs: 3000,
        timelineEvents: [
          ...s.timelineEvents,
          {
            id: EXTRA.exprEv1,
            type: 'expression' as const,
            layerId,
            startMs: 200,
            endMs: 800,
            expressionId: EXTRA.expr1,
          },
        ],
        layers: s.layers.map((l) =>
          l.id !== layerId
            ? l
            : {
                ...l,
                characterBoneBasePose: {
                  [EXTRA.bone1]: { offsetX: 5, offsetY: 0, rotationDeg: 25, scaleX: 1, scaleY: 1 },
                },
                // Seed a PRE-EXISTING parkedRigPerformance record that MUST NEVER be overwritten!
                parkedRigPerformance: {
                  sourceCharacterId: EXTRA.oldBacklogSourceChar,
                  events: [],
                  partSemantics: {},
                  partRest: {},
                  boneRest: {},
                  boneParts: {},
                  boneParents: {},
                  skinId: EXTRA.oldBacklogSkin,
                },
              },
        ),
      })),
    });

    proj = upsertCharacterController(proj, fixture.characterId, {
      id: EXTRA.ctrl1,
      name: '抬手控制器',
      dimension: '1d',
      xRange: { min: 0, max: 1, defaultValue: 0 },
      priority: 0,
      samples: [
        { id: '50000000-0000-4000-8000-000000000012', x: 0, parts: { [part0]: { rotationDeg: 0 } } },
        { id: '50000000-0000-4000-8000-000000000013', x: 1, parts: { [part0]: { rotationDeg: 45 } } },
      ],
    });
    proj = setLayerControllerValue(proj, shotId, layerId, EXTRA.ctrl1, { x: 0.6 });
    proj = setLayerControllerKey(proj, shotId, layerId, EXTRA.ctrl1, 'x', 0, 0.2);
    proj = setLayerControllerKey(proj, shotId, layerId, EXTRA.ctrl1, 'x', 1000, 0.8);

    const charA = proj.characters.find((c) => c.id === fixture.characterId)!;
    if (charA.mode !== 'adaptive-parts') throw new Error('expected adaptive-parts');
    const partA0 = charA.parts.find((p) => p.partId === part0)!;
    proj = upsertCharacterSkin(proj, fixture.characterId, {
      id: EXTRA.skin1,
      name: '冬季外套',
      partImages: { [part0]: { kind: 'image', assetId, imageMapping: partA0.imageMapping! } },
    });
    proj = assignCharacterSkinToTargets(proj, [{ shotId, layerId }], EXTRA.skin1).project;
    proj = upsertCharacterSkinEvent(proj, shotId, layerId, 500, EXTRA.skin1).project;

    const store = new EditorProjectStore();
    store.open('D:/tmp/r007.pandastage', proj);

    // 1. Swap to INCOMPATIBLE single-image character in ONE History commit!
    const swapOut = replaceCharacterDefinitionInPlace(store.getSnapshot()!.project, {
      shotId,
      layerId,
      targetCharacterId: otherSingleCharId,
    });
    store.updateProject(swapOut.project, '替换到不兼容单图角色');

    const swappedLayer = store.getSnapshot()!.project.shots[0]!.layers.find((l) => l.id === layerId)!;
    expect(swappedLayer.source).toEqual(
      expect.objectContaining({ kind: 'character', characterId: otherSingleCharId }),
    );
    // CRITICAL R007 CHECK 1: Old pre-existing backlog was PRESERVED in parkedRigBacklog (NEVER overwritten)!
    expect(swappedLayer.parkedRigBacklog).toHaveLength(1);
    expect(swappedLayer.parkedRigBacklog![0]!.skinId).toBe(EXTRA.oldBacklogSkin);
    // CRITICAL R007 CHECK 2: New parked record holds controllers, bonePose, skinId, expression & skin events!
    expect(swappedLayer.parkedRigPerformance!.controllerValues?.[EXTRA.ctrl1]).toEqual({ x: 0.6 });
    expect(swappedLayer.parkedRigPerformance!.controllerTracks).toHaveLength(1);
    expect(swappedLayer.parkedRigPerformance!.bonePose?.[EXTRA.bone1]?.rotationDeg).toBe(25);
    expect(swappedLayer.parkedRigPerformance!.skinId).toBe(EXTRA.skin1);
    expect(swappedLayer.parkedRigPerformance!.expressionEvents).toHaveLength(1);
    expect(swappedLayer.parkedRigPerformance!.skinEvents).toHaveLength(1);

    const sourceWithBacklog = store.getSnapshot()!.project;
    const laterRecord = sourceWithBacklog.shots[0]!.layers.find(layer => layer.id === layerId)!.parkedRigPerformance!;
    const withTwoGenerations = ProjectSchema.parse({ ...sourceWithBacklog, shots: sourceWithBacklog.shots.map(shot => ({
      ...shot, layers: shot.layers.map(layer => layer.id !== layerId ? layer : {
        ...layer, parkedRigBacklog: [...layer.parkedRigBacklog ?? [], { ...laterRecord,
          expressionEvents: laterRecord.expressionEvents?.map(event => ({ ...event, id: '50000000-0000-4000-8000-000000000077' })),
          skinEvents: laterRecord.skinEvents?.map(event => ({ ...event, id: '50000000-0000-4000-8000-000000000078' })),
        }],
      }),
    })) });
    const copy = new ShotService().duplicate(withTwoGenerations, shotId).shots[1]!;
    const cloned = copy.layers.find(layer => layer.parkedRigPerformance)!;
    const generations = [cloned.parkedRigPerformance!, ...cloned.parkedRigBacklog!];
    const expressionEvents = generations.flatMap(record => record.expressionEvents ?? []);
    const skinEvents = generations.flatMap(record => record.skinEvents ?? []);
    expect(expressionEvents).toHaveLength(2);
    expect(skinEvents).toHaveLength(2);
    expect([...expressionEvents, ...skinEvents].every(event => event.layerId === cloned.id)).toBe(true);
    expect(expressionEvents.map(event => event.expressionId)).toEqual([EXTRA.expr1, EXTRA.expr1]);
    expect(skinEvents.map(event => event.skinId)).toEqual([EXTRA.skin1, EXTRA.skin1]);
    expect(new Set([...expressionEvents, ...skinEvents].map(event => event.id)).size).toBe(4);
    expect(expressionEvents.map(event => event.id)).not.toContain(EXTRA.exprEv1);
    expect(cloned.parkedRigPerformance?.sourceCharacterId).toBe(fixture.characterId);


    // 2. Swap BACK to original Adaptive Parts character & restore parked rig data!
    const swapBack = replaceCharacterDefinitionInPlace(store.getSnapshot()!.project, {
      shotId,
      layerId,
      targetCharacterId: fixture.characterId,
    });
    const refined = ProjectSchema.parse({ ...swapBack.project, shots: swapBack.project.shots.map(shot => shot.id !== shotId ? shot : {
      ...shot, layers: shot.layers.map(layer => layer.id === layerId ? { ...layer, controllerValues: { [EXTRA.ctrl1]: { x: 0.2 } } } : layer),
    }) });
    const afterRefinement = restoreParkedRigDataOnCharacter(refined, shotId, layerId);
    const refinedLayer = afterRefinement.project.shots[0]!.layers.find(layer => layer.id === layerId)!;
    expect(refinedLayer.controllerValues?.[EXTRA.ctrl1]).toEqual({ x: 0.2 });
    expect(refinedLayer.parkedRigPerformance?.controllerValues?.[EXTRA.ctrl1]).toEqual({ x: 0.6 });
    const restored = restoreParkedRigDataOnCharacter(swapBack.project, shotId, layerId);
    expect(restored.restoredCount).toBeGreaterThanOrEqual(6);

    const restoredShot = restored.project.shots[0]!;
    const restoredLayer = restoredShot.layers.find((l) => l.id === layerId)!;
    expect(restoredLayer.controllerValues?.[EXTRA.ctrl1]).toEqual({ x: 0.6 });
    expect(restoredLayer.controllerTracks?.[0]?.keys.map((k) => k.timeMs)).toEqual([0, 1000]);
    expect(restoredLayer.characterBoneBasePose?.[EXTRA.bone1]?.rotationDeg).toBe(25);
    expect(restoredLayer.characterAppearance?.skinId).toBe(EXTRA.skin1);
    expect(restoredShot.timelineEvents.some((e) => e.id === EXTRA.exprEv1)).toBe(true);
    expect(restoredShot.timelineEvents.some((e) => e.type === 'character-skin' && e.skinId === EXTRA.skin1)).toBe(true);
    // Unrelated older backlog item MUST STILL BE INTACT!
    expect(restoredLayer.parkedRigPerformance?.skinId).toBe(EXTRA.oldBacklogSkin);

    // 3. Single Undo on store reverts the swap cleanly!
    expect(store.undo()).toBe(true);
    const undoneLayer = store.getSnapshot()!.project.shots[0]!.layers.find((l) => l.id === layerId)!;
    expect(undoneLayer.source).toEqual(
      expect.objectContaining({ kind: 'character', characterId: fixture.characterId }),
    );
    expect(undoneLayer.controllerValues?.[EXTRA.ctrl1]).toEqual({ x: 0.6 });
  });
});
