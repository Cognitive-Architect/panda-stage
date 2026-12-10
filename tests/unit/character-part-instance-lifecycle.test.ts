import { describe, expect, it } from 'vitest';
import {
  CharacterService,
  LayerService,
  ProjectSchema,
  ShotService,
  buildImportedProjectCandidate,
  collectEffectiveImportScope,
  collectProjectResourceClosure,
  createCharacterPartAnimationClip,
  migrateProject,
  removeAdaptivePartFromDefinition,
  scanAnimationDefinitionReferences,
  scanAssetReferences,
  type CharacterPartInstanceOverride,
  type FlaGraphicDefinition,
  type ImageAsset,
  type Project,
} from '../../src/domain';
import { AssetReferenceSchema } from '../../src/shared/asset-delete-api';
import { characterPartAnimationFixture } from '../helpers/characterPartAnimationFixture';
import { buildProject, IDS } from './domain/testProject';

const NESTED_IMAGE = 'a6201000-0000-4000-8000-000000000001';
const REPLACEMENT_GRAPHIC = 'a6201000-0000-4000-8000-000000000002';
const GRAPHIC_FRAME_ASSET = 'a6201000-0000-4000-8000-000000000003';
const TRANSFORM = { a: 0.75, b: 0, c: 0, d: 0.75, tx: 12, ty: 16 };
const AT = '2026-12-10T05:00:00.000Z';
const nestedImage: ImageAsset = {
  id: NESTED_IMAGE, kind: 'image', name: 'Replacement bitmap',
  relativePath: 'assets/replacement.png', mimeType: 'image/png',
  sha256: '9'.repeat(64), width: 128, height: 96, usage: 'prop', keywords: [],
};
const imageOverride: CharacterPartInstanceOverride = {
  visual: {
    source: {
      kind: 'image', assetId: NESTED_IMAGE,
      imageMapping: {
        sourceWidth: 128, sourceHeight: 96,
        crop: { x: 0, y: 0, width: 128, height: 96 }, exportScale: 1,
      },
    },
    alignment: TRANSFORM,
  },
};

function setup() {
  const fixture = characterPartAnimationFixture();
  const layers = new LayerService();
  const placedB = layers.createFromAdaptiveCharacter(
    fixture.project, IDS.shot, fixture.characterId, { x: 700, y: 620 },
  );
  const project = structuredClone(placedB.project);
  const originalGraphic = project.animations[0] as FlaGraphicDefinition;
  const originalFrame = originalGraphic.frames[0]!;
  const replacement: FlaGraphicDefinition = {
    ...originalGraphic,
    id: REPLACEMENT_GRAPHIC, name: 'Replacement Graphic',
    source: {
      ...originalGraphic.source, sha256: '6'.repeat(64), renderTargetId: 'replacement',
      startFrameIndex: originalFrame.sourceFrameIndex, endFrameIndex: originalFrame.sourceFrameIndex,
    },
    frames: [{ ...originalFrame, assetId: GRAPHIC_FRAME_ASSET }],
    durationMs: originalFrame.durationMs,
    structure: {
      version: 1, frames: [{
        ordinal: 0, layers: [{
          name: 'Nested graphic content', nodes: [{
            type: 'symbol', id: 'replacement-group', drawOrder: 0, symbolRef: 'Part',
            localTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
            children: [{
              type: 'bitmap', id: 'replacement-child', drawOrder: 0, bitmapRef: 'Replacement',
              assetId: NESTED_IMAGE, localTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
            }],
          }],
        }],
      }],
    },
  };
  project.animations.push(replacement);
  project.assets.push(
    structuredClone(nestedImage),
    {
      id: GRAPHIC_FRAME_ASSET, kind: 'image', name: 'Replacement Graphic frame',
      relativePath: 'assets/replacement-frame.svg', mimeType: 'image/svg+xml',
      sha256: originalFrame.sha256, width: originalFrame.sourceViewport.width, height: originalFrame.sourceViewport.height,
      usage: 'character', keywords: [], flaGraphicFrame: { definitionId: replacement.id, ordinal: 0 },
    },
  );
  const a = project.shots[0]!.layers.find(({ id }) => id === fixture.layerId)!;
  a.characterPartOverrides = {
    [fixture.imagePartId]: {
      visual: { source: { kind: 'fla-graphic', animationId: replacement.id }, alignment: TRANSFORM },
    },
  };
  return {
    project, a, aId: a.id, bId: placedB.layer.id, partId: fixture.imagePartId, characterId: fixture.characterId,
  };
}

function freshId() {
  let index = 0;
  return () => 'a6201200-0000-4000-8000-' + String(++index).padStart(12, '0');
}

function withTemplate(project: Project) {
  return new ShotService().saveShotTemplate(project, IDS.shot, { name: 'Painted Part' });
}

describe('RF-P6.2 S01 Part source persistence and resource ownership', () => {
  it('protects instance-only image and Graphic dependencies in live shots and saved templates', () => {
    const { project, a, partId } = setup();
    const graphicProject = withTemplate(ProjectSchema.parse(project));
    const graphics = scanAnimationDefinitionReferences(graphicProject, REPLACEMENT_GRAPHIC);
    expect(graphics.map(({ path }) => path)).toEqual(expect.arrayContaining([
      expect.stringMatching(/^shots\[0\]\.layers\[\d+\]\.characterPartOverrides\..*\.visual\.source\.animationId$/u),
      expect.stringMatching(/^shotTemplates\[0\]\.snapshot\.layers\[\d+\]\.characterPartOverrides\..*\.visual\.source\.animationId$/u),
    ]));
    expect(scanAssetReferences(graphicProject, NESTED_IMAGE).map(({ kind }) => kind)).toContain('animation-structure');

    a.characterPartOverrides = { [partId]: structuredClone(imageOverride) };
    const imageProject = withTemplate(ProjectSchema.parse(project));
    const imageReferences = scanAssetReferences(imageProject, NESTED_IMAGE);
    expect(imageReferences.map(({ path }) => path)).toEqual(expect.arrayContaining([
      expect.stringMatching(/^shots\[0\]\..*\.characterPartOverrides\..*\.assetId$/u),
      expect.stringMatching(/^shotTemplates\[0\]\..*\.characterPartOverrides\..*\.assetId$/u),
    ]));
    for (const reference of imageReferences) expect(AssetReferenceSchema.safeParse(reference).success).toBe(true);
  });

  it('rejects invalid instance part identities and missing visual definitions with the owning path', () => {
    const { project, a, partId } = setup();
    a.characterPartOverrides = { [NESTED_IMAGE]: structuredClone(imageOverride) };
    let failed = ProjectSchema.safeParse(project);
    expect(failed.success).toBe(false);
    if (failed.success) throw new Error('Invalid Part remapped silently');
    expect(failed.error.issues.some(({ path }) => path.includes(NESTED_IMAGE) && path.includes('characterPartOverrides'))).toBe(true);

    a.characterPartOverrides = { [partId]: structuredClone(imageOverride) };
    project.assets = project.assets.filter(({ id }) => id !== NESTED_IMAGE);
    failed = ProjectSchema.safeParse(project);
    expect(failed.success).toBe(false);
    if (failed.success) throw new Error('Missing asset must be rejected');
    expect(failed.error.issues.some(({ path }) => path.includes(partId) && path.at(-1) === 'assetId')).toBe(true);
    a.characterPartOverrides[partId]!.visual!.source = { kind: 'fla-graphic', animationId: NESTED_IMAGE };
    failed = ProjectSchema.safeParse(project);
    expect(failed.success).toBe(false);
    if (failed.success) throw new Error('Missing Graphic must be rejected');
    expect(failed.error.issues.some(({ path }) => path.includes(partId) && path.at(-1) === 'animationId')).toBe(true);
  });

  it('deep-copies independent overrides and prunes only removed stable Part references', () => {
    const { project, aId, bId, partId, characterId } = setup();
    const source = withTemplate(ProjectSchema.parse(project));
    const sourceOverride = source.shots[0]!.layers.find(({ id }) => id === aId)!.characterPartOverrides!;
    const copy = new LayerService().duplicateLayer(source, IDS.shot, aId);
    expect(copy.layer.characterPartOverrides).toEqual(sourceOverride);
    expect(copy.layer.characterPartOverrides).not.toBe(sourceOverride);
    expect(copy.layer.characterPartOverrides![partId]!.visual!.alignment)
      .not.toBe(sourceOverride[partId]!.visual!.alignment);
    expect(copy.project.shots[0]!.layers.find(({ id }) => id === bId)!.characterPartOverrides).toBeUndefined();

    const withShotCopy = new ShotService().duplicate(copy.project, IDS.shot);
    const copiedLayer = withShotCopy.shots[1]!.layers.find((layer) => layer.characterPartOverrides)!;
    expect(copiedLayer.characterPartOverrides).toEqual(sourceOverride);
    expect(copiedLayer.characterPartOverrides).not.toBe(sourceOverride);

    const service = new CharacterService();
    const definition = service.getAdaptivePartsDefinition(withShotCopy, characterId);
    const changed = service.applyAdaptivePartsDefinition(
      withShotCopy, characterId, removeAdaptivePartFromDefinition(definition, partId),
    );
    expect(scanAnimationDefinitionReferences(changed, REPLACEMENT_GRAPHIC)).toEqual([]);
    expect(changed.shotTemplates![0]!.snapshot.layers.some(({ characterPartOverrides }) => characterPartOverrides)).toBe(false);
    expect(scanAnimationDefinitionReferences(withShotCopy, REPLACEMENT_GRAPHIC).length).toBeGreaterThan(0);
  });

  it.each(['live', 'frozen'] as const)(
    'transfers and remaps an override-only Graphic and nested assets for a %s Part',
    (basis) => {
      const { project, a: originalA, aId, bId, partId, characterId } = setup();
      if (basis === 'frozen') {
        originalA.shotMotion = createCharacterPartAnimationClip(project, IDS.shot, aId);
        const definition = project.characters.find(({ id }) => id === characterId)!;
        if (definition.mode !== 'adaptive-parts') throw new Error('Expected an Adaptive Parts Character');
        // Also exercise a valid retained frozen Part whose ID is absent from the
        // live definition. It gets an independent mapped identity on import
        // rather than being resurrected as a live Character Part.
        definition.parts = definition.parts.filter((part) => part.partId !== partId)
          .map((part, drawOrder) => ({ ...part, drawOrder }));
      }
      const source = withTemplate(ProjectSchema.parse(project));
      const selections = [{ kind: 'shot-template' as const, id: source.shotTemplates![0]!.id }];
      const closure = collectProjectResourceClosure(source, selections);
      expect(closure.issues).toEqual([]);
      expect(closure.animationIds).toContain(REPLACEMENT_GRAPHIC);
      expect(closure.assetIds).toContain(NESTED_IMAGE);
      const effective = collectEffectiveImportScope(source, selections, closure);
      expect(effective.animationsToCreate.map(({ id }) => id)).toContain(REPLACEMENT_GRAPHIC);
      expect(effective.assetsToTransfer.map(({ id }) => id)).toContain(NESTED_IMAGE);

      const target = ProjectSchema.parse({
        ...buildProject(), id: 'a6201300-0000-4000-8000-000000000001',
        assets: [], characters: [], animations: [], voiceProfiles: [], shots: [],
      });
      const createId = freshId();
      const imported = buildImportedProjectCandidate({
        targetProject: target, sourceProject: source, closure, selections, createId, updatedAtIso: AT,
        plannedAssets: effective.assetsToTransfer.map((sourceAsset, index) => ({
          sourceAsset, targetId: createId(), reused: false, targetRelativePath: `assets/copy-${index}`,
          ...(sourceAsset.sha256 ? { sha256: sourceAsset.sha256 } : {}),
        })),
      });
      const reopened = migrateProject(JSON.parse(JSON.stringify(imported.project)));
      const characters = reopened.shots[0]!.layers.filter((layer) =>
        layer.source.kind === 'character' && layer.source.characterId === imported.characterIdMap.get(characterId));
      expect(characters).toHaveLength(2);
      const a = characters.find((layer) => layer.characterPartOverrides)!;
      const b = characters.find((layer) => !layer.characterPartOverrides)!;
      expect(a.id).not.toBe(aId);
      expect(b.id).not.toBe(bId);
      expect(a.source).toEqual(b.source);
      const nextCharacter = reopened.characters.find(({ id }) => a.source.kind === 'character' && id === a.source.characterId)!;
      if (nextCharacter.mode !== 'adaptive-parts') throw new Error('Expected ref remap to an Adaptive Parts Character');
      const remappedPartId = Object.keys(a.characterPartOverrides!)[0]!;
      expect(remappedPartId).not.toBe(partId);
      if (basis === 'frozen') {
        expect(nextCharacter.parts.some(({ partId }) => partId === remappedPartId)).toBe(false);
        expect(a.shotMotion?.adaptiveBasis?.parts.some(({ target }) => target.partId === remappedPartId)).toBe(true);
      } else {
        expect(remappedPartId).toBe(nextCharacter.parts[0]!.partId);
      }
      expect(a.characterPartOverrides![remappedPartId]?.visual?.source).toEqual({
        kind: 'fla-graphic', animationId: imported.animationIdMap.get(REPLACEMENT_GRAPHIC),
      });
      const remappedBitmapId = imported.assetIdMap.get(NESTED_IMAGE)!;
      expect(scanAssetReferences(reopened, remappedBitmapId).map(({ kind }) => kind)).toContain('animation-structure');
    },
  );
});
