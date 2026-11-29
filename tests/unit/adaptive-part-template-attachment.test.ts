import { describe, expect, it } from 'vitest';
import {
  CharacterService,
  LayerService,
  PROJECT_SCHEMA_VERSION,
  ProjectSchema,
  ShotService,
  evaluateShotAtTime,
  evaluatedLayerWorldMatrix,
  migrateProject,
  scanAdaptivePartReferences,
  type Project,
  type Shot,
} from '../../src/domain';
import { adaptivePartsFixture, adaptivePartsSourceRootTransform } from '../helpers/adaptivePartsFixtures';
import { buildProject, buildProjectWithAnimation, IDS } from './domain/testProject';

const P = '71000000-0000-4000-8000-000000000001';
const NOW = '2026-11-29T08:00:00.000Z';
const PROP_ID = 'f1445000-0000-4000-8000-000000000001';
const PROP2_ID = 'f1445000-0000-4000-8000-000000000002';
const OFFSET_STATIC = { a: 1, b: 0, c: 0, d: 1, tx: 20, ty: -10 };
const OFFSET_KEY0 = { a: 1, b: 0.2, c: -0.2, d: 1, tx: 12, ty: 4 };
const OFFSET_KEY1 = { a: 1, b: 0, c: 0, d: 1, tx: -8, ty: 6 };
const FALLBACK = { a: 1, b: 0, c: 0, d: 1, tx: 5, ty: 7 };

function sequentialIds(prefix: string): () => string {
  let counter = 0;
  return () =>
    `${prefix}-0000-4000-8000-${String(++counter).padStart(12, '0')}`;
}

function baseLayer(id: string, name: string, zIndex: number) {
  return {
    id,
    name,
    anchor: 'center' as const,
    x: 0,
    y: 0,
    scaleX: 1,
    scaleY: 1,
    rotationDeg: 0,
    opacity: 1,
    visible: true,
    zIndex,
    locked: false,
    flipX: false,
  };
}

function attachment(partId: string) {
  return {
    target: { kind: 'character-part' as const, partId },
    ownerLocalFallback: FALLBACK,
  };
}

function propLayer(
  id: string,
  name: string,
  parentLayerId: string,
  zIndex: number,
  withDynamicKeys: boolean,
) {
  return {
    ...baseLayer(id, name, zIndex),
    source: { kind: 'asset' as const, assetId: IDS.assetBg },
    parentLayerId,
    parentAttachment: attachment(P),
    parentSpaceOffset: OFFSET_STATIC,
    ...(withDynamicKeys
      ? {
          parentKeys: [
            {
              timeMs: 0,
              parentLayerId,
              parentAttachment: attachment(P),
              parentSpaceOffset: OFFSET_KEY0,
              depthMode: 'inherit' as const,
            },
            {
              timeMs: 1_000,
              parentLayerId: '',
              parentAttachment: attachment(P),
              parentSpaceOffset: OFFSET_KEY1,
              depthMode: 'inherit' as const,
            },
          ],
        }
      : {}),
  };
}

function syntheticShot(template: { id: string; name: string; snapshot: object }): Shot {
  return {
    id: template.id,
    name: template.name,
    ...(template.snapshot as Omit<Shot, 'id' | 'name' | 'dialogues'>),
    dialogues: [],
  };
}

function propWorld(project: Project, shot: Shot, timeMs: number, id: string) {
  const evaluated = evaluateShotAtTime(shot, timeMs, project);
  const layer = evaluated.layers.find((candidate) => candidate.id === id);
  if (!layer) {
    throw new Error(`Missing evaluated prop ${id}.`);
  }
  return evaluatedLayerWorldMatrix(layer);
}

function expectMatrixClose(
  actual: ReturnType<typeof evaluatedLayerWorldMatrix>,
  expected: ReturnType<typeof evaluatedLayerWorldMatrix>,
) {
  for (const key of ['a', 'b', 'c', 'd', 'tx', 'ty'] as const) {
    expect(actual[key]).toBeCloseTo(expected[key], 4);
  }
}

describe('adaptive part removal: spatial compensation and ownership (#1486 P2-03/P3-01)', () => {
  it('preserves attachment world space and only cleans the owning character', () => {
    const base = buildProject();
    const service = new CharacterService({
      createId: sequentialIds('f1445100'),
      now: () => new Date(NOW),
    });
    const partsA = adaptivePartsFixture(IDS.assetChar);
    partsA[0] = {
      ...partsA[0]!,
      restTransform: { a: 0.8660254, b: 0.5, c: -0.5, d: 0.8660254, tx: 37, ty: 23 },
    };
    let project = service.createAdaptiveParts(base, {
      name: '角色 A',
      sourceRootTransform: { a: 1, b: 0.1, c: -0.1, d: 1, tx: 120, ty: 40 },
      parts: partsA,
    });
    project = service.createAdaptiveParts(project, {
      name: '角色 B',
      sourceRootTransform: adaptivePartsSourceRootTransform(),
      parts: adaptivePartsFixture(IDS.assetChar),
    });
    const characterA = project.characters.find((candidate) => candidate.name === '角色 A')!;
    const characterB = project.characters.find((candidate) => candidate.name === '角色 B')!;

    const placedA = new LayerService().createFromAdaptiveCharacter(
      project,
      IDS.shot,
      characterA.id,
      { x: 900, y: 500 },
    );
    const placedB = new LayerService().createFromAdaptiveCharacter(
      placedA.project,
      IDS.shot,
      characterB.id,
      { x: 1100, y: 500 },
    );
    const shotService = new ShotService({
      createId: sequentialIds('f1445200'),
      now: () => new Date(NOW),
    });
    const withSecondShot = shotService.create(placedB.project, {
      name: '第二镜头',
      durationMs: 2_000,
    });
    const shot2Id = withSecondShot.shots.at(-1)!.id;
    const placedB2 = new LayerService().createFromAdaptiveCharacter(
      withSecondShot,
      shot2Id,
      characterB.id,
      { x: 1000, y: 600 },
    );
    const prop1 = propLayer(PROP_ID, '手持道具', placedA.layer.id, 20, true);
    prop1.parentKeys![1]!.parentLayerId = placedB.layer.id;
    const prop2 = propLayer(PROP2_ID, '第二道具', placedB2.layer.id, 20, false);
    const authored = ProjectSchema.parse({
      ...placedB2.project,
      shots: placedB2.project.shots.map((shot) => {
        if (shot.id === IDS.shot) {
          return { ...shot, layers: [...shot.layers, prop1] };
        }
        if (shot.id === shot2Id) {
          return { ...shot, layers: [...shot.layers, prop2] };
        }
        return shot;
      }),
    });
    const withTemplates = shotService
      .remove(
        shotService.remove(
          shotService.saveShotTemplate(
            shotService.saveShotTemplate(authored, IDS.shot, { name: '主模板' }),
            shot2Id,
            { name: '无关模板' },
          ),
          shot2Id,
        ),
        IDS.shot,
      );
    expect(withTemplates.shots).toEqual([]);
    const mainTemplate = withTemplates.shotTemplates!.find(
      (template) => template.name === '主模板',
    )!;
    const unrelatedTemplate = withTemplates.shotTemplates!.find(
      (template) => template.name === '无关模板',
    )!;
    expect(unrelatedTemplate.snapshot.layers).toHaveLength(2);

    const mainTemplatePropId = mainTemplate.snapshot.layers.find(
      (layer) => layer.name === '手持道具',
    )!.id;
    const before0 = propWorld(
      withTemplates,
      syntheticShot(mainTemplate),
      0,
      mainTemplatePropId,
    );
    const before1000 = propWorld(
      withTemplates,
      syntheticShot(mainTemplate),
      1_000,
      mainTemplatePropId,
    );

    expect(scanAdaptivePartReferences(withTemplates, characterA.id, P)).toMatchObject({
      templateCount: 1,
      templateAttachmentCount: 2,
    });
    expect(scanAdaptivePartReferences(withTemplates, characterB.id, P)).toMatchObject({
      templateAttachmentCount: 2,
    });

    const definition = service.getAdaptivePartsDefinition(
      withTemplates,
      characterA.id,
    );
    const updated = service.applyAdaptivePartsDefinition(
      withTemplates,
      characterA.id,
      {
        sourceRootTransform: definition.sourceRootTransform,
        parts: definition.parts
          .filter((part) => part.partId !== P)
          .sort((left, right) => left.drawOrder - right.drawOrder)
          .map((part, drawOrder) => ({ ...part, drawOrder })),
      },
    );
    const updatedTemplate = updated.shotTemplates!.find(
      (template) => template.name === '主模板',
    )!;
    const updatedUnrelated = updated.shotTemplates!.find(
      (template) => template.name === '无关模板',
    )!;
    expect(updatedUnrelated).toEqual(unrelatedTemplate);

    const prop = updatedTemplate.snapshot.layers.find(
      (layer) => layer.name === '手持道具',
    )!;
    expect(prop.parentAttachment).toBeUndefined();
    expect(prop.parentSpaceOffset).not.toEqual(OFFSET_STATIC);
    expect(prop.parentKeys?.[0]?.parentAttachment).toBeUndefined();
    expect(prop.parentKeys?.[0]?.parentSpaceOffset).not.toEqual(OFFSET_KEY0);
    // The dynamic key owned by the other Character keeps its attachment.
    expect(prop.parentKeys?.[1]?.parentAttachment).toEqual(attachment(P));

    const after0 = propWorld(updated, syntheticShot(updatedTemplate), 0, mainTemplatePropId);
    const after1000 = propWorld(
      updated,
      syntheticShot(updatedTemplate),
      1_000,
      mainTemplatePropId,
    );
    expectMatrixClose(after0, before0);
    expectMatrixClose(after1000, before1000);

    const instantiated = shotService.createShotFromTemplate(
      updated,
      updatedTemplate.id,
      { name: '主模板实例' },
    );
    expect(instantiated.shots).toHaveLength(1);
    expect(() =>
      ProjectSchema.parse(JSON.parse(JSON.stringify(instantiated))),
    ).not.toThrow();
    expect(migrateProject({ ...instantiated, schemaVersion: PROJECT_SCHEMA_VERSION })).toBeTruthy();
  });

  it('preserves static and keyed attachment space during a placed baked action', () => {
    const service = new CharacterService({
      createId: sequentialIds('f1445300'),
      now: () => new Date(NOW),
    });
    const project = service.createAdaptiveParts(buildProjectWithAnimation(), {
      name: '角色动作',
      sourceRootTransform: adaptivePartsSourceRootTransform(),
      parts: adaptivePartsFixture(IDS.assetChar),
    });
    const character = project.characters.find((candidate) => candidate.name === '角色动作')!;
    const placement = { offsetX: 40, offsetY: -25, scale: 1.5 };
    const withAction = service.setAction(project, character.id, {
      name: '烘焙动作',
      animationId: IDS.animation,
      placement,
    });
    const actionId = withAction.characters.find((candidate) => candidate.id === character.id)!.actions![0]!.id;
    const placed = new LayerService().createFromAdaptiveCharacter(
      withAction,
      IDS.shot,
      character.id,
      { x: 900, y: 500 },
    );
    const staticProp = propLayer(PROP_ID, '静态道具', placed.layer.id, 20, false);
    const keyedProp = propLayer(PROP2_ID, '动态道具', placed.layer.id, 21, true);
    keyedProp.parentKeys![1]!.parentLayerId = placed.layer.id;
    keyedProp.parentKeys![1]!.timeMs = 500;
    const authored = ProjectSchema.parse({
      ...placed.project,
      shots: placed.project.shots.map((shot) => shot.id !== IDS.shot ? shot : {
        ...shot,
        layers: [
          ...shot.layers.map((layer) => layer.id === placed.layer.id
            ? { ...layer, rotationDeg: 30, scaleX: 1.2, scaleY: 0.8 }
            : layer),
          staticProp,
          keyedProp,
        ],
        timelineEvents: [...shot.timelineEvents, {
          id: 'f1445300-0000-4000-8000-000000000100',
          type: 'character-action',
          layerId: placed.layer.id,
          actionId,
          startMs: 0,
          endMs: 840,
        }],
      }),
    });
    const shotService = new ShotService({
      createId: sequentialIds('f1445400'),
      now: () => new Date(NOW),
    });
    const withTemplate = shotService.remove(
      shotService.saveShotTemplate(authored, IDS.shot, { name: '动作挂接模板' }),
      IDS.shot,
    );
    const template = withTemplate.shotTemplates![0]!;
    const beforeShot = syntheticShot(template);
    const staticId = beforeShot.layers.find((layer) => layer.name === '静态道具')!.id;
    const keyedId = beforeShot.layers.find((layer) => layer.name === '动态道具')!.id;
    const samples = [
      { id: staticId, timeMs: 0 },
      { id: keyedId, timeMs: 0 },
      { id: keyedId, timeMs: 500 },
    ].map(({ id, timeMs }) => {
      const evaluated = evaluateShotAtTime(beforeShot, timeMs, withTemplate);
      expect(evaluated.layers.find((layer) => layer.characterAction?.id === actionId)
        ?.characterAction?.placement).toEqual(placement);
      const prop = evaluated.layers.find((layer) => layer.id === id)!;
      // During baked playback the formal attachment resolver uses its saved fallback.
      expect(prop.parentAttachmentFallback).toBe(true);
      return { id, timeMs, world: evaluatedLayerWorldMatrix(prop) };
    });

    const definition = service.getAdaptivePartsDefinition(withTemplate, character.id);
    const updated = service.applyAdaptivePartsDefinition(withTemplate, character.id, {
      ...definition,
      parts: definition.parts
        .filter((part) => part.partId !== P)
        .map((part, drawOrder) => ({ ...part, drawOrder })),
    });
    const afterShot = syntheticShot(updated.shotTemplates![0]!);
    expect(afterShot.layers.find((layer) => layer.id === staticId)!.parentAttachment).toBeUndefined();
    expect(afterShot.layers.find((layer) => layer.id === keyedId)!.parentKeys
      ?.every((key) => !key.parentAttachment)).toBe(true);
    for (const { id, timeMs, world } of samples) {
      expectMatrixClose(propWorld(updated, afterShot, timeMs, id), world);
    }
  });
});
