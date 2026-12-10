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
  deleteNativeGraphicDefinition,
  evaluateShotAtTime,
  migrateProject,
  removeAdaptivePartFromDefinition,
  scanAnimationDefinitionReferences,
  scanAssetReferences,
  upsertCharacterActionEvent,
  type CharacterPartAttachmentEvent,
  type CharacterPartInstanceOverride,
  type FlaGraphicDefinition,
  type ImageAsset,
  type Project,
} from '../../src/domain';
import { AssetReferenceSchema } from '../../src/shared/asset-delete-api';
import { collectExportPreparationMedia } from '../../src/domain/export-preparation';
import { buildStageRenderModel } from '../../src/shared/stage/render-model';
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

const ATTACHMENT_ID = 'a6201400-0000-4000-8000-000000000001';
const LATE_BITMAP = 'a6201400-0000-4000-8000-000000000003';
const LATE_FRAME_ASSET = 'a6201400-0000-4000-8000-000000000004';
const KEYED_IMAGE = 'a6201400-0000-4000-8000-000000000005';

function withAttachment() {
  const { project, a, aId, bId, partId, characterId } = setup();
  const visual = a.characterPartOverrides![partId]!.visual!;
  delete a.characterPartOverrides;
  const event: CharacterPartAttachmentEvent = {
    id: ATTACHMENT_ID, type: 'character-part-attachment',
    layerId: aId, partId, startMs: 500, endMs: 500,
    attachment: { kind: 'source', visual },
  };
  project.shots[0]!.timelineEvents.push(event);
  return { project, event, aId, bId, partId, characterId };
}

describe('RF-P6.2 S02 Part attachment key lifecycle', () => {
  it('rejects orphan, off-grid, duplicate and shot-end keys without blocking a second Layer', () => {
    const { project, aId, bId, event } = withAttachment();
    const check = (patch: Partial<CharacterPartAttachmentEvent>, field: string, durationMs = 3000) => {
      const invalid = structuredClone(project);
      const shot = invalid.shots[0]!;
      shot.durationMs = durationMs;
      shot.timelineEvents = [{ ...event, ...patch }];
      const result = ProjectSchema.safeParse(invalid);
      if (result.success) throw new Error(`Invalid attachment unexpectedly accepted: ${field}`);
      expect(result.error.issues.some(({ path }) =>
        path.includes('timelineEvents') && path.at(-1) === field)).toBe(true);
    };
    check({ layerId: NESTED_IMAGE }, 'layerId');
    check({ partId: NESTED_IMAGE }, 'partId');
    check({ startMs: 501, endMs: 501 }, 'startMs');
    check({}, 'startMs', 500);
    check({ attachment: { kind: 'source', visual: {
      source: { kind: 'fla-graphic', animationId: NESTED_IMAGE }, alignment: TRANSFORM,
    } } }, 'animationId');

    const nextId = freshId();
    project.shots[0]!.timelineEvents.push({ ...event, id: nextId(), layerId: bId, attachment: { kind: 'inherit' } });
    expect(ProjectSchema.safeParse(project).success).toBe(true);
    project.shots[0]!.timelineEvents.push({ ...event, id: nextId(), layerId: aId, attachment: { kind: 'inherit' } });
    const duplicate = ProjectSchema.safeParse(project);
    if (duplicate.success) throw new Error('Duplicate key silently accepted');
    expect(duplicate.error.issues).toEqual(expect.arrayContaining([expect.objectContaining({
      path: ['shots', 0, 'timelineEvents', 2, 'startMs'],
      message: 'Only one Part attachment key per layer, Part and time.',
    })]));
  });

  it('copies keys independently and protects source assets until live and template owners are removed', () => {
    const { project, event, aId } = withAttachment();
    event.attachment = { kind: 'source', visual: imageOverride.visual! };
    const source = withTemplate(ProjectSchema.parse(project));
    const before = source.shots[0]!.timelineEvents[0]!;
    const shots = new ShotService();
    const layerCopy = new LayerService().duplicateLayer(source, IDS.shot, aId);
    expect(layerCopy.project.shots[0]!.timelineEvents[1]).toEqual({
      ...before, id: expect.any(String), layerId: layerCopy.layer.id,
    });
    expect(layerCopy.project.shots[0]!.timelineEvents[1]!.id).not.toBe(before.id);
    const shotCopy = shots.duplicate(source, IDS.shot);
    expect(shotCopy.shots[1]!.timelineEvents[0]!.id).not.toBe(before.id);
    const templateId = source.shotTemplates![0]!.id;
    expect(() => shots.setDuration(source, IDS.shot, 500)).toThrow(expect.objectContaining({
      code: 'SHOT_CONTENT_OUT_OF_RANGE',
    }));
    expect(() => shots.createShotFromTemplate(source, templateId, { durationMs: 500 })).toThrow(expect.objectContaining({
      code: 'SHOT_CONTENT_OUT_OF_RANGE',
    }));
    expect(shots.setDuration(source, IDS.shot, 501).shots[0]!.timelineEvents).toEqual([before]);

    const referencePaths = (current: Project) => scanAssetReferences(current, NESTED_IMAGE)
      .filter(({ kind }) => kind === 'character-part-attachment')
      .map((reference) => AssetReferenceSchema.parse(reference).path);
    expect(referencePaths(source)).toEqual([
      'shots[0].timelineEvents[0].attachment.visual.source.assetId',
      'shotTemplates[0].snapshot.timelineEvents[0].attachment.visual.source.assetId',
    ]);
    const withoutLayer = new LayerService().deleteLayer(source, IDS.shot, aId);
    expect(withoutLayer.shots[0]!.timelineEvents).toEqual([]);
    expect(referencePaths(withoutLayer)).toEqual([
      'shotTemplates[0].snapshot.timelineEvents[0].attachment.visual.source.assetId',
    ]);
    expect(referencePaths(shots.deleteShotTemplate(withoutLayer, templateId))).toEqual([]);
  });

  it('releases attachment-only Graphic references after removing the named Part from the definition', () => {
    const { project, partId, characterId } = withAttachment();
    const graphic = project.animations.find(({ id }) => id === REPLACEMENT_GRAPHIC) as FlaGraphicDefinition;
    const { targetKind, targetName, canvas, anchor, documentCanvas, startFrameIndex, endFrameIndex, sourceFps } = graphic.source;
    graphic.source = { origin: 'native', targetKind, targetName, canvas, anchor, documentCanvas, startFrameIndex, endFrameIndex, sourceFps };
    graphic.frames = graphic.frames.map((frame) => {
      const nativeFrame = { ...frame };
      delete nativeFrame.assetId;
      delete nativeFrame.sha256;
      return nativeFrame;
    });
    project.assets = project.assets.filter(({ id }) => id !== GRAPHIC_FRAME_ASSET);
    const source = withTemplate(ProjectSchema.parse(project));
    expect(scanAnimationDefinitionReferences(source, REPLACEMENT_GRAPHIC)).toMatchObject([
      { kind: 'character-part-attachment', path: 'shots[0].timelineEvents[0].attachment.visual.source.animationId' },
      { kind: 'character-part-attachment', path: 'shotTemplates[0].snapshot.timelineEvents[0].attachment.visual.source.animationId' },
    ]);
    expect(() => deleteNativeGraphicDefinition(source, { animationId: REPLACEMENT_GRAPHIC })).toThrow(expect.objectContaining({
      code: 'NATIVE_GRAPHIC_IN_USE',
      message: expect.stringContaining('timelineEvents[0].attachment.visual.source.animationId'),
    }));
    const service = new CharacterService();
    const withoutPart = service.applyAdaptivePartsDefinition(
      source, characterId, removeAdaptivePartFromDefinition(service.getAdaptivePartsDefinition(source, characterId), partId),
    );
    expect(withoutPart.shots[0]!.timelineEvents).toEqual([]);
    expect(withoutPart.shotTemplates![0]!.snapshot.timelineEvents).toEqual([]);
    expect(scanAnimationDefinitionReferences(withoutPart, REPLACEMENT_GRAPHIC)).toEqual([]);
    const deleted = deleteNativeGraphicDefinition(withoutPart, { animationId: REPLACEMENT_GRAPHIC });
    expect(deleted.project.animations.some(({ id }) => id === REPLACEMENT_GRAPHIC)).toBe(false);
  });

  it('prepares a keyed bitmap that first becomes visible after a baked action ends', () => {
    const { project, event, aId, bId, partId, characterId } = withAttachment();
    const bakedActionId = freshId()();
    const character = project.characters.find(({ id }) => id === characterId)!;
    character.actions = [{
      id: bakedActionId, name: 'Baked pose', animationId: project.animations[0]!.id,
      placement: { offsetX: 0, offsetY: 0, scale: 1 },
    }];
    const bitmap = { ...nestedImage, id: KEYED_IMAGE, name: 'Keyed image after action', relativePath: 'assets/after-action.png' };
    project.assets.push(bitmap);
    const visual = structuredClone(imageOverride.visual!);
    if (visual.source.kind !== 'image') throw new Error('Expected image fixture');
    visual.source.assetId = bitmap.id;
    Object.assign(event, { startMs: 1250, endMs: 1250, attachment: { kind: 'source', visual } });
    const ready = upsertCharacterActionEvent(ProjectSchema.parse(project), IDS.shot, aId, {
      actionId: bakedActionId, startMs: 1000, endMs: 2000,
    });
    const shot = ready.shots[0]!;
    const urls = Object.fromEntries(ready.assets.map(({ id }) => [id, 'fixture:' + id]));
    const renderedAt = (timeMs: number) => buildStageRenderModel(ready, evaluateShotAtTime(shot, timeMs, ready), urls)
      .layers.find(({ id }) => id === aId);
    expect(renderedAt(1250)?.visual?.parts.some(({ assetId }) => assetId === bitmap.id)).toBe(false);
    expect(renderedAt(2000)?.visual?.parts.find((part) => part.partId.endsWith(partId))?.assetId).toBe(bitmap.id);
    expect(collectExportPreparationMedia(ready, aId).map(({ asset }) => asset.id)).toContain(bitmap.id);
    expect(collectExportPreparationMedia(ready, bId).map(({ asset }) => asset.id)).not.toContain(bitmap.id);

    const neverVisible = structuredClone(ready);
    neverVisible.shots[0]!.timelineEvents.push({
      ...event, id: crypto.randomUUID(), startMs: 1750, endMs: 1750, attachment: { kind: 'inherit' },
    });
    expect(collectExportPreparationMedia(ProjectSchema.parse(neverVisible), aId).map(({ asset }) => asset.id)).not.toContain(bitmap.id);
  });

  it('prepares a delayed Graphic key including its later nested frame for only the exported Layer', () => {
    const { project, event, aId, bId } = withAttachment();
    const graphic = project.animations.find(({ id }) => id === REPLACEMENT_GRAPHIC) as FlaGraphicDefinition;
    const first = graphic.frames[0]!;
    graphic.source.endFrameIndex += 1;
    graphic.durationMs = first.durationMs * 2;
    graphic.frames.push({ ...first, ordinal: 1, sourceFrameIndex: first.sourceFrameIndex + 1, startMs: first.durationMs,
      assetId: LATE_FRAME_ASSET });
    graphic.structure!.frames.push({
      ordinal: 1, layers: [{ name: 'Later nested frame', nodes: [{
        type: 'group', groupId: 'late', id: 'late-group', drawOrder: 0, localTransform: TRANSFORM,
        children: [{
          type: 'bitmap', bitmapRef: 'Late source', id: 'late-bitmap', drawOrder: 0, assetId: LATE_BITMAP, localTransform: TRANSFORM,
        }],
      }] }],
    });
    const firstFrameAsset = project.assets.find(({ id }) => id === GRAPHIC_FRAME_ASSET) as ImageAsset;
    project.assets.push(
      { ...nestedImage, id: LATE_BITMAP, name: 'Late bitmap', relativePath: 'assets/late.png' },
      { ...nestedImage, id: KEYED_IMAGE, name: 'Keyed image', relativePath: 'assets/keyed-image.png' },
      { ...firstFrameAsset, id: LATE_FRAME_ASSET, name: 'Later SVG frame', relativePath: 'assets/late.svg',
        flaGraphicFrame: { definitionId: graphic.id, ordinal: 1 } },
    );
    const newId = freshId();
    const keyedImage = structuredClone(imageOverride.visual!);
    if (keyedImage.source.kind !== 'image') throw new Error('Expected image fixture');
    keyedImage.source.assetId = KEYED_IMAGE;
    project.shots[0]!.timelineEvents.push(
      { ...event, id: newId(), startMs: 1500, endMs: 1500, attachment: { kind: 'source', visual: keyedImage } },
      { ...event, id: newId(), startMs: 2000, endMs: 2000, attachment: { kind: 'inherit' } },
    );
    const parsed = ProjectSchema.parse(project);
    const aAssets = collectExportPreparationMedia(parsed, aId).map(({ asset }) => asset.id);
    const bAssets = collectExportPreparationMedia(parsed, bId).map(({ asset }) => asset.id);
    expect(aAssets).toEqual(expect.arrayContaining([NESTED_IMAGE, LATE_BITMAP, KEYED_IMAGE]));
    expect(bAssets).not.toContain(NESTED_IMAGE);
    expect(bAssets).not.toContain(LATE_BITMAP);
    expect(bAssets).not.toContain(KEYED_IMAGE);
  });
});
