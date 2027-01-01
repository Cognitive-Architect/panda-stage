// @vitest-environment happy-dom
import { act, createElement, useSyncExternalStore } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildEditorTemporalCanvasModel } from '../../src/renderer/features/canvas/editorTemporalCanvasModel';
import { applyProductPreviewMouthFallback, projectProductPreviewDialogue } from '../../src/renderer/shell/productPreviewModel';
import { resolveTalkingAnimationFace } from '../../src/domain/selectors/characterFaceSource';
import { editorialMixClips } from '../../src/domain/selectors/editorialMix';
import { listShotRuntimeImageAssets } from '../../src/domain/selectors/temporalRender';
import { mapProjectTime } from '../../src/domain/selectors/projectTime';
import { upsertCharacterActionEvent } from '../../src/domain/services/CharacterActionEventService';
import {
  planCharacterAppearanceSwitch, planCharacterMotionTemplate,
} from '../../src/domain/services/CharacterMotionTemplateService';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { ActionPresetPanel } from '../../src/renderer/features/actions/ActionPresetPanel';
import { isAdaptivePartsAssemblySnapshot } from '../../src/renderer/features/characters/characterAssemblyPreview';
import { CharacterAssemblyWorkbench } from '../../src/renderer/features/characters/CharacterAssemblyWorkbench';
import { MouthPoseSetEditor } from '../../src/renderer/features/characters/MouthPoseSetEditor';
import { adoptMouthOpening, mouthOpeningChoices } from '../../src/domain/services/MouthOpeningService';
import { recordPartSourceEvidence } from '../../src/domain/services/PartSourceEvidenceService';
import { ExpressionAtTimeControl } from '../../src/renderer/features/properties/ExpressionAtTimeControl';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { MouthPoseLane } from '../../src/renderer/features/timeline/MouthPoseLane';
import { buildProductPreviewImagePlan } from '../../src/renderer/shell/productPreviewModel';
import { ProductPreviewImageSession } from '../../src/renderer/shell/productPreviewImages';
import { resolveEditorTemporalAssetResolution } from '../../src/renderer/features/canvas/temporalVisualContinuity';
import { characterAssemblySessionStore } from '../../src/renderer/stores/characterAssemblySessionStore';
import { characterStore } from '../../src/renderer/stores/characterStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildStageRenderModel } from '../../src/shared/stage/render-model';
import { collectExportPreparationMedia } from '../../src/domain/export-preparation';
import {
  CharacterService,
  LayerService,
  PROJECT_SCHEMA_VERSION,
  ProjectSchema,
  evaluateShotAtTime,
  projectShotDialogueVisual,
  resolveLayerVisualParts,
  setManualMouthPose,
  upsertExpressionEventAtTime,
  upsertMouthCueEventAtTime,
  validatePresetApplication,
  type AdaptivePartsCharacter,
  type ImageAsset,
  type Project,
} from '../../src/domain';
import { faceSource, graphicFaceProject } from '../helpers/graphicFaceProject';
import { IDS } from './domain/testProject';

const PART_BODY_ASSET = 'c1000000-0000-4000-8000-000000000001';
const PART_FACE_ASSET = 'c1000000-0000-4000-8000-000000000002';
const EXPR_SMILE_ASSET = 'c1000000-0000-4000-8000-000000000003';
const MOUTH_OPEN_ASSET = 'c1000000-0000-4000-8000-000000000004';
const AUDIO_ASSET = 'c1000000-0000-4000-8000-000000000005';
const PART_BODY_ID = 'c2000000-0000-4000-8000-000000000001';
const PART_FACE_ID = 'c2000000-0000-4000-8000-000000000002';

function makeWholePart(
  partId: string,
  displayName: string,
  assetId: string,
  width: number,
  height: number,
  drawOrder: number,
  tx: number,
  ty: number,
) {
  return {
    partId,
    displayName,
    source: { kind: 'manual' as const, sourceId: assetId },
    assetId,
    imageMapping: {
      sourceWidth: width,
      sourceHeight: height,
      crop: { x: 0, y: 0, width, height },
      exportScale: 1,
    },
    drawOrder,
    restTransform: { a: 1, b: 0, c: 0, d: 1, tx, ty },
    sourceRestTransform: { a: 1, b: 0, c: 0, d: 1, tx, ty },
    visible: true,
  };
}

function imageAsset(id: string, name: string, width = 120, height = 100): ImageAsset {
  return {
    id,
    kind: 'image',
    name,
    relativePath: `assets/${name}.png`,
    mimeType: 'image/png',
    width,
    height,
    usage: 'character',
    keywords: [],
  };
}

function buildPhaseBProject(options?: {
  bindFace?: boolean;
  includeMouth?: boolean;
  useGraphicMouth?: boolean;
  withDefaultExpression?: boolean;
}): {
  project: Project;
  characterId: string;
  layerId: string;
  smileExprId: string;
  angryExprId: string;
  shotId: string;
} {
  const base = graphicFaceProject(true);
  const baseShot = base.shots[0]!;
  let project = ProjectSchema.parse({
    ...base,
    schemaVersion: PROJECT_SCHEMA_VERSION,
    assets: [
      ...base.assets,
      imageAsset(PART_BODY_ASSET, 'Body', 200, 300),
      imageAsset(PART_FACE_ASSET, 'OrigFace', 100, 100),
      imageAsset(EXPR_SMILE_ASSET, 'SmilePng', 100, 100),
      imageAsset(MOUTH_OPEN_ASSET, 'MouthOpenPng', 100, 100),
      {
        id: AUDIO_ASSET,
        kind: 'audio',
        name: 'LineAudio',
        sha256: 'b'.repeat(64),
        relativePath: 'assets/line.wav',
        mimeType: 'audio/wav',
        durationMs: 1200,
      },
    ],
    shots: [
      {
        ...baseShot,
        durationMs: 2400,
      },
    ],
  });

  const charSvc = new CharacterService();
  project = charSvc.createAdaptiveParts(project, {
    name: 'AdaptiveHero',
    parts: [
      makeWholePart(PART_BODY_ID, '身体', PART_BODY_ASSET, 200, 300, 0, -100, -150),
      makeWholePart(PART_FACE_ID, '原脸', PART_FACE_ASSET, 100, 100, 1, -50, -90),
    ],
  });
  const char = project.characters.at(-1) as AdaptivePartsCharacter;
  let smileExprId = '';
  let angryExprId = '';
  if (options?.bindFace !== false) {
    project = charSvc.setAdaptivePartsFaceBinding(project, char.id, {
      targetPartId: PART_FACE_ID,
    });
    project = charSvc.addExpression(project, char.id, {
      name: '微笑',
      assetId: EXPR_SMILE_ASSET,
    });
    project = charSvc.addExpression(project, char.id, {
      name: '生气',
      visualSource: faceSource(1),
    });
    const updated = project.characters.find((c) => c.id === char.id) as AdaptivePartsCharacter;
    smileExprId = updated.expressions![0]!.id;
    angryExprId = updated.expressions![1]!.id;
    if (options?.withDefaultExpression !== false) {
      project = charSvc.setDefaultExpression(project, char.id, smileExprId);
    }
    if (options?.includeMouth !== false) {
      project = options?.useGraphicMouth
        ? charSvc.setMouthOpenVisualSource(project, char.id, faceSource(1))
        : charSvc.setMouthOpenAsset(project, char.id, MOUTH_OPEN_ASSET);
    }
  }
  const layerRes = new LayerService().createFromAdaptiveCharacter(
    project,
    IDS.shot,
    char.id,
    { x: 960, y: 540 },
  );
  project = layerRes.project;
  return {
    project,
    characterId: char.id,
    layerId: layerRes.layer.id,
    smileExprId,
    angryExprId,
    shotId: IDS.shot,
  };
}

it('keeps existing body, expression, mouth pose and other instances intact during a bound head action (#1386)', () => {
  const { project, shotId, layerId, characterId, angryExprId } = buildPhaseBProject();
  const headId = 'c2000000-0000-4000-8000-000000000011';
  const configured = ProjectSchema.parse({
    ...project,
    characters: project.characters.map((character) => character.id === characterId && character.mode === 'adaptive-parts'
      ? {
          ...character,
          parts: [...character.parts, makeWholePart(headId, '头部', EXPR_SMILE_ASSET, 100, 100, 2, -50, -110)],
          headMotionBinding: { partIds: [headId] },
        } : character),
  });
  const other = new LayerService().createFromAdaptiveCharacter(configured, shotId, characterId, { x: 480, y: 540 });
  const expression = upsertExpressionEventAtTime(other.project, shotId, layerId, angryExprId, 500);
  const reference = upsertMouthCueEventAtTime(expression, shotId, layerId, 'open', 750);
  const authored = planCharacterMotionTemplate(reference, {
    shotId, layerId, kind: 'nod', templateName: 'Nod', startMs: 500, endMs: 1000, cycles: 1, amplitude: 25, headPartId: headId,
  });
  const visualAt = (candidate: Project, id: string, time: number) => {
    const shot = candidate.shots[0]!;
    const evaluated = projectShotDialogueVisual(candidate, shot, evaluateShotAtTime(shot, time, candidate));
    return resolveLayerVisualParts(candidate, shot, evaluated.layers.find((layer) => layer.id === id)!, time);
  };

  for (const time of [625, 750]) {
    const before = visualAt(reference, layerId, time);
    const during = visualAt(authored, layerId, time);
    const part = (visual: typeof before, id: string) =>
      visual.parts.find(({ source }) => source.kind === 'adaptive-part' && source.characterPartId === id);
    expect(during.activeFace).toEqual(before.activeFace);
    expect(during.activeFace?.source).toBe(time === 750 ? 'mouth' : 'expression');
    expect(part(during, PART_BODY_ID)).toEqual(part(before, PART_BODY_ID));
    expect(part(during, headId)?.imageTransform).not.toEqual(part(before, headId)?.imageTransform);
    expect(visualAt(authored, other.layer.id, time)).toEqual(visualAt(reference, other.layer.id, time));
  }
});

it('keeps a body action and mouth cue through an instance appearance fade (#1386)', () => {
  const { project, shotId, layerId, characterId, smileExprId, angryExprId } = buildPhaseBProject();
  const actionId = crypto.randomUUID();
  const definition = ProjectSchema.parse({
    ...project,
    characters: project.characters.map((character) => character.id === characterId ? {
      ...character,
      actions: [{
        id: actionId, name: 'Existing body move', kind: 'layered', headAnchorPartId: PART_BODY_ID,
        tracks: [{
          partId: PART_BODY_ID, property: 'transform.offsetX',
          keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' },
            { timeMs: 1500, value: 48, interpolationToNext: 'linear' }],
        }],
      }],
    } : character),
  });
  const second = new LayerService().createFromAdaptiveCharacter(definition, shotId, characterId, { x: 480, y: 540 });
  const body = upsertCharacterActionEvent(second.project, shotId, layerId, { actionId, startMs: 0, endMs: 1500 });
  const openedMouth = upsertMouthCueEventAtTime(body, shotId, layerId, 'open', 833);
  const reference = upsertMouthCueEventAtTime(openedMouth, shotId, layerId, 'rest', 1000);
  const switched = planCharacterAppearanceSwitch(reference, {
    shotId, layerId, expressionId: angryExprId, timeMs: 500, fadeFrames: 12,
  });

  expect(switched.characters).toEqual(reference.characters);
  expect(switched.shots[0]!.layers).toEqual(reference.shots[0]!.layers);
  const shot = switched.shots[0]!;
  const visualAt = (candidate: Project, id: string, time: number) => {
    const currentShot = candidate.shots[0]!;
    const state = projectShotDialogueVisual(candidate, currentShot, evaluateShotAtTime(currentShot, time, candidate));
    return resolveLayerVisualParts(candidate, currentShot, state.layers.find((layer) => layer.id === id)!, time);
  };
  for (const [time, expectedExpression, expectedOpacity, expectedFace] of [
    [500, smileExprId, 1, 'expression'], [750, angryExprId, 0, 'expression'],
    [875, angryExprId, 0.5, 'mouth'], [1000, angryExprId, 1, 'expression'],
  ] as const) {
    const current = evaluateShotAtTime(shot, time, switched).layers.find((layer) => layer.id === layerId)!;
    const visual = visualAt(switched, layerId, time);
    const bodyPart = (value: typeof visual) =>
      value.parts.find(({ source }) => source.kind === 'adaptive-part' && source.characterPartId === PART_BODY_ID);
    expect(current.currentExpressionId).toBe(expectedExpression);
    expect(current.opacity).toBeCloseTo(expectedOpacity);
    expect(current.layeredCharacterAction?.action.id).toBe(actionId);
    expect(visual.activeFace?.source).toBe(expectedFace);
    expect(bodyPart(visual)).toEqual(bodyPart(visualAt(reference, layerId, time)));
    expect(visualAt(switched, second.layer.id, time)).toEqual(visualAt(reference, second.layer.id, time));
  }
});

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

it.each([[false, true], [true, true], [true, false]])('replaces one independent mouth or the bound face group, preserving foreground order (keepBase=%s, grouped=%s)', (keepBase, grouped) => {
  const fixture = buildPhaseBProject({ includeMouth: false });
  const mouthPartId = 'c2000000-0000-4000-8000-000000000003';
  const hairPartId = 'c2000000-0000-4000-8000-000000000004';
  const independent = 'c2000000-0000-4000-8000-000000000005';
  const face = 'c2000000-0000-4000-8000-000000000006';
  let project = ProjectSchema.parse({
    ...fixture.project,
    characters: fixture.project.characters.map((character) => {
      if (character.id !== fixture.characterId || character.mode !== 'adaptive-parts' || !character.faceBinding) return character;
      return {
        ...character,
        parts: [...character.parts,
          makeWholePart(mouthPartId, '嘴', MOUTH_OPEN_ASSET, 100, 100, 2, -10, -30),
          makeWholePart(hairPartId, '刘海', EXPR_SMILE_ASSET, 100, 100, 3, -20, -90),
        ],
        faceBinding: { ...character.faceBinding, replacePartIds: grouped ? [mouthPartId] : [], keepBase },
        mouthPoseSet: {
          poses: [
            { id: independent, name: '独立嘴', target: { kind: 'mouth', partId: mouthPartId },
              source: { kind: 'image', assetId: MOUTH_OPEN_ASSET } },
            { id: face, name: '整脸', target: { kind: 'face' }, source: faceSource(1) },
          ],
          restPoseId: independent, analyzerMapping: { rest: independent, open: face, closed: independent, round: face, wide: face },
          driveMode: 'mouth-poses',
        },
      };
    }),
  });
  project = setManualMouthPose(project, fixture.shotId, fixture.layerId, 'c2000000-0000-4000-8000-000000000007',
    { startMs: 300, endMs: 650, poseId: face });
  const shot = project.shots[0]!;
  const visualAt = (time: number) => {
    const evaluated = projectShotDialogueVisual(project, shot, evaluateShotAtTime(shot, time, project));
    return resolveLayerVisualParts(project, shot, evaluated.layers.find(layer => layer.id === fixture.layerId)!, time);
  };
  const before = visualAt(299);
  const during = visualAt(300);
  expect(before.activeFace).toMatchObject({ source: 'mouth', assetId: MOUTH_OPEN_ASSET });
  expect(before.parts.filter(part => part.visible && part.source.kind === 'adaptive-part' &&
    part.source.characterPartId === mouthPartId)).toHaveLength(1);
  expect(before.parts).toHaveLength(keepBase ? 5 : 4);
  expect(during.parts).toHaveLength(keepBase ? 5 : 4);
  expect(during.activeFace).toMatchObject({ source: 'mouth', visualSource: faceSource(1) });
  expect(before.parts.some(part => part.source.kind === 'adaptive-part' && part.source.characterPartId === PART_FACE_ID)).toBe(true);
  expect(during.parts.some(part => part.visible && part.source.kind === 'adaptive-part' && part.source.characterPartId === mouthPartId)).toBe(false);
  expect(during.parts.at(-1)?.source).toMatchObject({ characterPartId: hairPartId });
  expect(visualAt(650)).toEqual(before);
});

it.each([false, true])('uses one independent mouth for open/rest cues and restores a grouped mouth (FLA subtree=%s)', (subtree) => {
  const { project, shotId, layerId, characterId, angryExprId, smileExprId } = buildPhaseBProject({ includeMouth: false });
  const mouthId = crypto.randomUUID(), closedAsset = crypto.randomUUID();
  const open = crypto.randomUUID(), rest = crypto.randomUUID();
  const target = { kind: 'mouth', partId: mouthId };
  const originalMouth = subtree ? {
    partId: mouthId, displayName: '子元件嘴', source: { kind: 'manual', sourceId: closedAsset },
    drawOrder: 2, visible: true, restTransform: { a: 1, b: 0, c: 0, d: 1, tx: -10, ty: -30 },
    visualSource: { kind: 'fla-graphic', animationId: faceSource(0).animationId, nodePath: ['face-0'], poseFrameOrdinal: 0 },
  } : makeWholePart(mouthId, '嘴', closedAsset, 100, 100, 2, -10, -30);
  let edited = ProjectSchema.parse({
    ...project, assets: [...project.assets, imageAsset(closedAsset, '闭嘴', 100, 100)],
    characters: project.characters.map(character => character.id === characterId && character.mode === 'adaptive-parts'
      ? { ...character, faceBinding: { ...character.faceBinding, keepBase: true, replacePartIds: [mouthId] },
        parts: [...character.parts, originalMouth],
        ...(subtree && { mouthOpenVisualSource: faceSource(1) }),
        mouthPoseSet: {
          poses: [
            { id: rest, name: '闭嘴', target, source: { kind: 'image', assetId: closedAsset } },
            { id: open, name: '开口', target, source: { kind: 'image', assetId: MOUTH_OPEN_ASSET } },
            ...(!subtree ? [{ id: crypto.randomUUID(), name: '整脸', target: { kind: 'face' }, source: faceSource(1) }] : []),
          ],
          driveMode: 'mouth-poses', restPoseId: rest,
          analyzerMapping: { rest, open: subtree ? rest : open, wide: open, closed: rest, round: open },
        } } : character),
  });
  edited = upsertMouthCueEventAtTime(edited, shotId, layerId, 'open', 250);
  edited = upsertMouthCueEventAtTime(edited, shotId, layerId, 'rest', 750);
  edited = upsertExpressionEventAtTime(edited, shotId, layerId, angryExprId, 500);
  edited = upsertExpressionEventAtTime(edited, shotId, layerId, smileExprId, 625);
  const shot = edited.shots[0]!;
  const readyAssetIds = new Set(edited.assets.map(asset => asset.id));
  const inspect = (time: number, missing?: string) => {
    const frames = [
      buildEditorTemporalCanvasModel({ project: edited, shot, currentTimeMs: time, readyAssetIds, previousVisuals: new Map() }).evaluatedShot,
      projectProductPreviewDialogue(edited, shot, evaluateShotAtTime(shot, time, edited)),
      evaluateExportShotAtTime(edited, shot, time),
    ];
    const parts = frames.map(frame => resolveLayerVisualParts(edited, shot,
      frame.layers.find(layer => layer.id === layerId)!, time, id => id === missing).parts.filter(part => part.visible));
    expect(parts[0]).toEqual(parts[1]);
    expect(parts[0]).toEqual(parts[2]);
    return parts[0]!.map(part => part.assetId);
  };
  const features = [PART_BODY_ASSET, PART_FACE_ASSET, EXPR_SMILE_ASSET];
  expect(inspect(0)).toEqual([...features, closedAsset]);
  expect(inspect(250)).toEqual([...features, MOUTH_OPEN_ASSET]);
  const restored = [...features, subtree ? undefined : closedAsset];
  expect(inspect(250, MOUTH_OPEN_ASSET)).toEqual(restored);
  expect(inspect(500)).toHaveLength(3);
  expect(inspect(625)).toEqual([...features, MOUTH_OPEN_ASSET]);
  expect(inspect(750)).toEqual([...features, closedAsset]);
  const media = collectExportPreparationMedia(edited);
  expect(media.find(entry => entry.asset.id === MOUTH_OPEN_ASSET)?.optionalExpression).toBe(true);
  if (!subtree) {
    expect(media.find(entry => entry.asset.id === closedAsset)?.optionalExpression).toBeUndefined();
  }
  const frame = projectProductPreviewDialogue(edited, shot, evaluateShotAtTime(shot, 250, edited));
  const missing = new Set([MOUTH_OPEN_ASSET]);
  const preview = applyProductPreviewMouthFallback(edited, shot, frame, missing);
  const fallback = resolveLayerVisualParts(edited, shot, preview.layers.find(layer => layer.id === layerId)!, 250);
  expect(fallback.parts.filter(part => part.visible).map(part => part.assetId)).toEqual(restored);
  if (subtree) expect(fallback.parts.at(-1)?.flaGraphic?.resourceAssetIds).toContain(IDS.assetChar);
  readyAssetIds.delete(MOUTH_OPEN_ASSET);
  const editor = resolveEditorTemporalAssetResolution(edited, shot, frame, readyAssetIds, new Map(), undefined, missing);
  expect(editor.visualsByLayer.get(layerId)?.parts).toEqual(fallback.parts);

  const { project: acting } = withBakedAction(edited, characterId, shotId, layerId);
  const actionShot = acting.shots[0]!;
  const posed = evaluateExportShotAtTime(acting, actionShot, 250).layers.find(layer => layer.id === layerId)!;
  expect(posed).toMatchObject({
    characterAction: { animationId: faceSource(0).animationId }, currentExpressionId: smileExprId,
    mouthPose: { id: open, target },
  });
  expect(posed.assetId).not.toBe(MOUTH_OPEN_ASSET);
  if (subtree) {
    const plan = buildProductPreviewImagePlan(edited, shot, frame);
    const rule = plan.mouthFallbacks.find(entry => entry.sourceAssetId === MOUTH_OPEN_ASSET);
    expect(rule?.partId).toBe(`${layerId}:${mouthId}`);
    expect(rule?.fallbackAssetIds).toContain(IDS.assetChar);
  }
  const wide = crypto.randomUUID(), spare = crypto.randomUUID();
  const alternatives = ProjectSchema.parse({
    ...edited, assets: [...edited.assets, imageAsset(spare, '咧嘴')],
    characters: edited.characters.map(character => character.id === characterId && character.mouthPoseSet
      ? { ...character, mouthPoseSet: { ...character.mouthPoseSet,
        poses: [...character.mouthPoseSet.poses, { id: wide, name: '咧嘴', target, source: { kind: 'image', assetId: spare } }],
        analyzerMapping: { ...character.mouthPoseSet.analyzerMapping, open, wide } } } : character),
  });
  const plan = buildProductPreviewImagePlan(alternatives, shot, frame);
  expect(plan.fallbackAssetIds).toContain(spare);
  expect(plan.mouthFallbacks.find(rule => rule.sourceAssetId === MOUTH_OPEN_ASSET)?.fallbackAssetIds).not.toContain(spare);
  expect(collectExportPreparationMedia(alternatives).find(row => row.asset.id === spare)?.optionalExpression).toBe(true);
  const requested = frame.layers.find(layer => layer.id === layerId)!;
  const substituted = resolveLayerVisualParts(alternatives, shot, requested, 250, id => id === MOUTH_OPEN_ASSET);
  expect(substituted.parts.filter(part => part.visible).map(part => part.assetId)).toEqual([...features, spare]);
  const playback = applyProductPreviewMouthFallback(alternatives, shot, frame, missing);
  expect(resolveLayerVisualParts(alternatives, shot, playback.layers.find(layer => layer.id === layerId)!, 250).parts)
    .toEqual(substituted.parts);
  readyAssetIds.add(spare);
  expect(resolveEditorTemporalAssetResolution(alternatives, shot, frame, readyAssetIds, new Map(), undefined, missing)
    .visualsByLayer.get(layerId)?.parts).toEqual(substituted.parts);
  const bothMissing = resolveLayerVisualParts(alternatives, shot, requested, 250, id => id === MOUTH_OPEN_ASSET || id === spare);
  expect(bothMissing.parts.filter(part => part.visible).map(part => part.assetId)).toEqual(restored);
});

it('allows missing Graphic mouth artwork at export but still requires its shared body and original mouth', () => {
  const { project, characterId, layerId } = buildPhaseBProject({ includeMouth: false });
  const graphic = project.animations[0]!;
  if (!('kind' in graphic) || graphic.kind !== 'fla-graphic' || !graphic.structure) throw Error('Missing Graphic fixture');
  const nodes = graphic.structure.frames[1]!.layers[0]!.nodes;
  const bitmap = nodes[0]!;
  if (bitmap.type !== 'bitmap') throw Error('Missing bitmap fixture');
  nodes.push({ ...bitmap, id: 'shared-body', drawOrder: 1, assetId: PART_BODY_ASSET });
  const mouthId = crypto.randomUUID(), rest = crypto.randomUUID();
  const edited = ProjectSchema.parse({
    ...project,
    characters: project.characters.map(character => character.id === characterId && character.mode === 'adaptive-parts'
      ? { ...character, faceBinding: { ...character.faceBinding, keepBase: true },
        parts: [...character.parts, makeWholePart(mouthId, '原嘴', MOUTH_OPEN_ASSET, 100, 100, 2, -10, -30)],
        mouthPoseSet: {
          poses: [{ id: rest, name: '闭口', target: { kind: 'mouth', partId: mouthId }, source: faceSource(1) }],
          driveMode: 'mouth-poses', restPoseId: rest, analyzerMapping: { rest, open: rest, closed: rest, round: rest, wide: rest },
        } } : character),
  });
  const shot = edited.shots[0]!;
  const layer = evaluateExportShotAtTime(edited, shot, 0).layers.find(entry => entry.id === layerId)!;
  const restored = resolveLayerVisualParts(edited, shot, layer, 0, id => id === IDS.assetChar2);
  expect(restored.parts.find(part => part.partId === `${layerId}:${mouthId}`)?.assetId).toBe(MOUTH_OPEN_ASSET);
  const media = collectExportPreparationMedia(edited);
  expect(media.find(entry => entry.asset.id === IDS.assetChar2)?.optionalExpression).toBe(true);
  for (const id of [PART_BODY_ASSET, MOUTH_OPEN_ASSET]) {
    const required = media.find(entry => entry.asset.id === id);
    expect(required).toBeDefined();
    expect(required?.optionalExpression).toBeUndefined();
  }
});

let mountedRoot: Root | null = null;
let mountedContainer: HTMLDivElement | null = null;

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot!.unmount());
    mountedRoot = null;
  }
  mountedContainer?.remove();
  mountedContainer = null;
  characterAssemblySessionStore.getActiveAdaptivePartsAssemblySessionHandle()?.cancel();
  selectionStore.clear();
  editorProjectStore.clear();
  delete (window as { pandaStage?: unknown }).pandaStage;
  vi.restoreAllMocks();
});

it('offers an editable opening only for matching artwork and direction, with approved supplements last', async () => {
  const { project, characterId, shotId, layerId } = buildPhaseBProject({ includeMouth: false });
  const id = () => crypto.randomUUID();
  const partId = id(), rest = id(), dedicated = id(), closed = id();
  const image = (assetId: string) => ({ kind: 'image' as const, assetId });
  const target = { kind: 'mouth' as const, partId };
  const tags = ['画风：水墨', '朝向：右'];
  const side = { ...imageAsset(id(), '右'), sha256: 'd'.repeat(64), keywords: [...tags, '张嘴'] };
  const wrong = { ...imageAsset(id(), '左'), keywords: [tags[0]!, '朝向：左', '张嘴'] };
  const other = { ...imageAsset(id(), '异风格'), keywords: ['画风：素描', tags[1]!, '张嘴'] };
  const supplement = { ...imageAsset(id(), '手修嘴'), sha256: 'c'.repeat(64), keywords: side.keywords };
  const input = ProjectSchema.parse({
    ...project,
    assets: [...project.assets, { ...imageAsset(closed, '静止', 100, 100), sha256: 'a'.repeat(64), keywords: tags },
      wrong, other, supplement, side],
    characters: project.characters.map(actor => actor.id === characterId && actor.mode === 'adaptive-parts'
      ? { ...actor, faceBinding: { ...actor.faceBinding, keepBase: true },
          parts: [...actor.parts, makeWholePart(partId, '嘴', closed, 100, 100, 2, -10, -30)],
          mouthPoseSet: {
            poses: [{ id: rest, name: '静止', source: image(closed), target },
              { id: dedicated, name: '咧嘴', source: image(MOUTH_OPEN_ASSET), target }],
            restPoseId: rest, driveMode: 'mouth-poses',
            analyzerMapping: { rest, closed: rest, open: rest, round: rest, wide: dedicated },
          } } : actor),
  });
  const brief = { shotId, first: 0, last: 12, purpose: 'profile', must: '张嘴', free: '', protect: [], references: [],
    target: { kind: 'part', layerId, characterId, partId, skinId: null, assetId: closed, sha256: 'a'.repeat(64),
      crop: { x: 0, y: 0, width: 100, height: 100 } } };
  const receipt = { id: id(), shotId, layerId, characterId, switches: [],
    sources: [{ applied: brief, dx: 0, dy: 0, feather: 0, candidate: { id: id(), brief,
      reviewId: 'f'.repeat(64), origin: 'manual', layout: 'native', sha256: supplement.sha256, createdAt: project.updatedAt } }],
    slots: [{ partId, assetId: supplement.id, sha256: supplement.sha256, skinId: null }] };
  const pending = ProjectSchema.parse({ ...input, supplementPlacements: [receipt] });
  const kinds = (p: Project) => mouthOpeningChoices(p, characterId).map(item => item.kind);
  expect(kinds(pending)).toEqual(['own', 'compatible']);
  const allowed = recordPartSourceEvidence(pending, supplement.id, supplement.sha256,
    { use: 'project-use', decision: 'allowed', basis: '使用许可' });
  expect(kinds(allowed)).toEqual(['own', 'compatible', 'supplement']);
  const withdrawn = { ...allowed, supplementPlacements: [{ ...pending.supplementPlacements![0]!, withdrawn: true }] };
  expect(kinds(withdrawn)).toEqual(['own', 'compatible']);
  const choices = mouthOpeningChoices(allowed, characterId);
  expect(() => adoptMouthOpening(withdrawn, characterId, choices[2]!)).toThrow();
  const patched = adoptMouthOpening(allowed, characterId, choices[2]!);
  expect(patched.characters.find(item => item.id === characterId)?.mouthPoseSet?.poses.at(-1)?.source)
    .toEqual(image(supplement.id));
  window.pandaStage = { assets: { readThumbnail: vi.fn().mockResolvedValue({ ok: true, status: 'missing' }) } } as unknown as typeof window.pandaStage;
  editorProjectStore.open('C:/temp/missing-opening.pandastage', allowed);
  mountedContainer = document.createElement('div');
  mountedRoot = createRoot(mountedContainer);
  const onPreviewPose = vi.fn();
  const onOpeningTrial = vi.fn();
  act(() => mountedRoot!.render(createElement(MouthPoseSetEditor, { characterId, defaultOpen: true, onPreviewPose, onOpeningTrial })));
  const picker = mountedContainer.querySelector<HTMLSelectElement>('select[aria-label="补齐张嘴"]')!;
  expect([...picker.options].map(item => item.textContent)).toEqual([
    '补齐张嘴', '专属 · 咧嘴', '同风格同向 · 右', '已获准补件 · 手修嘴',
  ]);
  const original = editorProjectStore.getSnapshot()!;
  act(() => { picker.value = '1'; picker.dispatchEvent(new Event('change', { bubbles: true })); });
  expect(editorProjectStore.getSnapshot()).toBe(original);
  const trial = onOpeningTrial.mock.lastCall?.[0];
  expect(trial?.candidate.characters.find((actor: AdaptivePartsCharacter) => actor.id === characterId)?.mouthPoseSet?.poses.at(-1)?.source).toEqual(image(side.id));
  expect(trial?.base).toBe(original.project);
  act(() => mountedContainer!.querySelector<HTMLButtonElement>('[data-testid="mouth-opening-cancel"]')!.click());
  expect(editorProjectStore.getSnapshot()).toBe(original);
  expect(onOpeningTrial.mock.lastCall?.[0]).toBeNull();
  act(() => { picker.value = '1'; picker.dispatchEvent(new Event('change', { bubbles: true })); });
  const selectedTrial = onOpeningTrial.mock.lastCall?.[0];
  act(() => mountedContainer!.querySelector<HTMLButtonElement>('[data-testid="mouth-opening-adopt"]')!.click());
  expect(editorProjectStore.getSnapshot()!.project.characters.find(actor => actor.id === characterId)?.mouthPoseSet)
    .toEqual(selectedTrial.candidate.characters.find((actor: AdaptivePartsCharacter) => actor.id === characterId)?.mouthPoseSet);
  const adopted = ProjectSchema.parse(JSON.parse(JSON.stringify(editorProjectStore.getSnapshot()!.project)));
  const set = adopted.characters.find(actor => actor.id === characterId)!.mouthPoseSet!;
  expect(onPreviewPose).toHaveBeenCalledWith(set.analyzerMapping.open);
  expect(set.poses.find(item => item.id === set.analyzerMapping.open)?.source).toEqual(image(side.id));
  expect(set.poses[0]!.source).toEqual(image(closed));
  const staged = upsertMouthCueEventAtTime(adopted, shotId, layerId, 'open', 0);
  const shot = staged.shots[0]!;
  const frame = evaluateExportShotAtTime(staged, shot, 0);
  const visible = (missing?: string) => resolveLayerVisualParts(staged, shot, frame.layers.find(l => l.id === layerId)!,
    0, assetId => assetId === missing).parts.filter(p => p.visible !== false).map(p => p.assetId);
  expect(visible()).toContain(side.id);
  expect(visible(side.id)).toContain(MOUTH_OPEN_ASSET);
  act(() => { editorProjectStore.undo(); });
  expect(editorProjectStore.getSnapshot()!.project.characters.find(actor => actor.id === characterId)!.mouthPoseSet!.analyzerMapping.open)
    .toBe(rest);

  // The actual assembly workbench must consume the trial's native visual,
  // not merely show a candidate label or mutate the actor to load the image.
  act(() => mountedRoot!.unmount());
  mountedRoot = null;
  mountedContainer.remove();
  mountedContainer = document.createElement('div');
  document.body.append(mountedContainer);
  mountedRoot = createRoot(mountedContainer);
  const tinyImage = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const previewUrl = (assetId: string) => tinyImage + '#' + assetId;
  const displayImage = vi.fn(async ({ assetId }: { assetId: string }) => ({ status: 'ready', url: previewUrl(assetId) }));
  window.pandaStage = { assets: {
    readThumbnail: vi.fn().mockResolvedValue({ ok: true, status: 'missing' }),
    displayImage,
  } } as unknown as typeof window.pandaStage;
  vi.stubGlobal('Image', class {
    naturalWidth = 100;
    naturalHeight = 100;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    private value = '';
    set src(value: string) {
      this.value = value;
      if (value) queueMicrotask(() => this.onload?.());
    }
    get src() { return this.value; }
  });
  if (typeof globalThis.ResizeObserver !== 'function') {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  }
  if (typeof globalThis.IntersectionObserver !== 'function') {
    vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} unobserve() {} });
  }
  try {
    shotStore.select(shotId);
    selectionStore.selectExplicit(layerId);
    expect(characterAssemblySessionStore.beginAdaptiveParts(characterId).ok).toBe(true);
    function Workbench() {
      const snap = useSyncExternalStore(editorProjectStore.subscribe, editorProjectStore.getSnapshot);
      const session = useSyncExternalStore(characterAssemblySessionStore.subscribe, characterAssemblySessionStore.getSnapshot);
      return snap && session && isAdaptivePartsAssemblySnapshot(session) ?
        createElement(CharacterAssemblyWorkbench, { projectSnapshot: snap, session }) : null;
    }
    await act(async () => mountedRoot!.render(createElement(Workbench)));
    await act(async () => mountedContainer!.querySelector<HTMLButtonElement>('[data-testid="adaptive-parts-tab-mouth"]')!.click());
    const snapshot = editorProjectStore.getSnapshot()!;
    const pick = mountedContainer.querySelector<HTMLSelectElement>('select[aria-label="补齐张嘴"]')!;
    const choose = async (index = '1') => await act(async () => {
      pick.value = index; pick.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const canvasMouth = () => [...mountedContainer!.querySelectorAll<HTMLImageElement>(
      '[data-testid="adaptive-parts-assembly-canvas-part"][data-part-id="' + partId + '"] img')].map(img => img.getAttribute('src'));
    // The old actor-specific artwork has no source version in this fixture,
    // so it cannot render on the native canvas and must not be accepted
    // merely because it appeared in the existing local candidate list.
    await choose('0');
    expect(mountedContainer.querySelector<HTMLButtonElement>('[data-testid="mouth-opening-adopt"]')!.disabled).toBe(true);
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    await choose();
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    expect(mountedContainer.querySelector<HTMLButtonElement>('[data-testid="mouth-opening-adopt"]')!.disabled).toBe(false);
    expect(displayImage).toHaveBeenCalledWith(expect.objectContaining({ assetId: side.id, sha256: side.sha256, purpose: 'canvas' }));
    expect(canvasMouth()).toEqual([previewUrl(side.id)]);
    const play = mountedContainer.querySelector<HTMLButtonElement>('[data-testid="mouth-opening-play"]')!;
    let nextFrame: FrameRequestCallback | undefined;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => { nextFrame = callback; return 1; });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => { nextFrame = undefined; });
    act(() => play.click());
    expect(play.getAttribute('aria-pressed')).toBe('true');
    expect(mountedContainer.querySelector<HTMLButtonElement>('[data-testid="mouth-opening-adopt"]')!.disabled).toBe(true);
    const frame = nextFrame!;
    expect(frame).toBeDefined();
    await act(async () => frame(performance.now() + 200));
    expect(canvasMouth()).toEqual([previewUrl(closed)]);
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    // Leaving the mouth view discards a pending trial and releases the
    // alternate render; returning may not silently restore/adopt it.
    const actionTab = [...mountedContainer.querySelectorAll<HTMLButtonElement>('nav[aria-label="角色操作"] button')]
      .find(button => button.textContent?.trim() === '动作')!;
    expect(actionTab).toBeDefined();
    await act(async () => actionTab.click());
    expect(mountedContainer.querySelector('[data-testid="mouth-opening-play"]')).toBeNull();
    await act(async () => mountedContainer!.querySelector<HTMLButtonElement>('[data-testid="adaptive-parts-tab-mouth"]')!.click());
    expect(mountedContainer.querySelector('[data-testid="mouth-opening-adopt"]')).toBeNull();
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    expect(canvasMouth()).toEqual([previewUrl(closed)]);
    await choose();
    await act(async () => mountedContainer!.querySelector<HTMLButtonElement>('[data-testid="adaptive-parts-tab-parts"]')!.click());
    await act(async () => mountedContainer!.querySelector<HTMLButtonElement>('[data-testid="adaptive-parts-tab-mouth"]')!.click());
    expect(mountedContainer.querySelector('[data-testid="mouth-opening-adopt"]')).toBeNull();
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    expect(canvasMouth()).toEqual([previewUrl(closed)]);
  } finally {
    act(() => mountedRoot!.unmount());
    mountedRoot = null;
    vi.unstubAllGlobals();
  }
});

it.each(['whole image', 'cropped image', 'bound face'])('preserves the first independent mouth from a %s', (sourceKind) => {
  const bound = sourceKind === 'bound face';
  const setup = buildPhaseBProject({ bindFace: bound });
  const mouthId = 'c2000000-0000-4000-8000-000000000009';
  const mouth = makeWholePart(mouthId, '嘴', MOUTH_OPEN_ASSET, 100, 100, 2, -50, -25);
  if (sourceKind === 'cropped image') {
    mouth.imageMapping = { sourceWidth: 240, sourceHeight: 180,
      crop: { x: 40, y: 30, width: 50, height: 50 }, exportScale: 2 };
  }
  const project = ProjectSchema.parse({
    ...setup.project,
    characters: setup.project.characters.map(character => character.id === setup.characterId && character.mode === 'adaptive-parts'
      ? { ...character, parts: [...character.parts, mouth],
        ...(bound && { faceBinding: { ...character.faceBinding, keepBase: true } }) }
      : character),
  });
  editorProjectStore.open('C:/temp/unbound-mouth.pandastage', project);
  const before = editorProjectStore.getSnapshot();
  mountedContainer = document.createElement('div');
  mountedRoot = createRoot(mountedContainer);
  const previewMouthPose = vi.fn();
  act(() => mountedRoot!.render(createElement(MouthPoseSetEditor, { characterId: setup.characterId, onPreviewPose: previewMouthPose })));
  const details = mountedContainer.querySelector('details')!;
  const add = [...details.querySelectorAll('button')].find(button => button.textContent === '添加姿态')!;
  const target = details.querySelector('select')!;
  expect(target.value).toBe(bound ? 'face' : '');
  expect([...target.options].some(option => option.value === PART_FACE_ID)).toBe(!bound);
  expect(target.options[1]?.value).toBe(PART_BODY_ID);
  expect(add.disabled).toBe(!bound);
  if (!bound) act(() => add.click());
  expect(editorProjectStore.getSnapshot()).toBe(before);
  act(() => {
    target.value = mouthId;
    target.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(add.disabled).toBe(false);
  act(() => add.click());
  const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(editorProjectStore.getSnapshot()!.project)));
  const character = saved.characters.find(item => item.id === setup.characterId) as AdaptivePartsCharacter;
  expect(Boolean(character.faceBinding)).toBe(bound);
  expect(character.mouthPoseSet?.poses[0]).toMatchObject({
    target: { kind: 'mouth', partId: mouthId }, source: { kind: 'image', assetId: MOUTH_OPEN_ASSET },
  });
  const afterCreate = editorProjectStore.getSnapshot();
  window.pandaStage = { assets: { readThumbnail: vi.fn().mockResolvedValue({ ok: true, status: 'missing' }) } } as unknown as typeof window.pandaStage;
  act(() => {
    details.open = true;
    details.dispatchEvent(new Event('toggle'));
  });
  const poseRow = details.querySelector<HTMLButtonElement>('[aria-label="口型姿态"] button');
  expect(poseRow).not.toBeNull();
  act(() => poseRow!.click());
  expect(previewMouthPose).toHaveBeenCalledWith(character.mouthPoseSet?.poses[0]?.id);
  expect(editorProjectStore.getSnapshot()).toBe(afterCreate);
  expect(character.parts[0]?.partId).toBe(PART_BODY_ID);
  const shot = saved.shots[0]!;
  const evaluated = projectShotDialogueVisual(saved, shot, evaluateShotAtTime(shot, 0, saved));
  const visual = resolveLayerVisualParts(saved, shot, evaluated.layers.find(layer => layer.id === setup.layerId)!, 0);
  expect(visual.parts.find(part => part.assetId === PART_BODY_ASSET)?.visible).toBe(true);
  expect(visual.parts.filter(part => part.visible && part.assetId === MOUTH_OPEN_ASSET)).toHaveLength(1);
  const beforeShot = project.shots[0]!;
  const beforeFrame = evaluateShotAtTime(beforeShot, 0, project);
  const beforeVisual = resolveLayerVisualParts(project, beforeShot, beforeFrame.layers.find(layer => layer.id === setup.layerId)!, 0);
  expect(visual.parts.find(part => part.assetId === MOUTH_OPEN_ASSET)).toMatchObject({
    imageTransform: beforeVisual.parts.find(part => part.assetId === MOUTH_OPEN_ASSET)?.imageTransform,
    localRect: beforeVisual.parts.find(part => part.assetId === MOUTH_OPEN_ASSET)?.localRect,
  });
  if (bound) {
    const register = details.querySelector<HTMLSelectElement>('[aria-label="添加自带嘴表情"]')!;
    act(() => {
      register.value = setup.smileExprId;
      register.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const marked = editorProjectStore.getSnapshot()!.project;
    const updated = marked.characters.find(item => item.id === setup.characterId)!;
    expect(updated.mouthPoseSet?.poses[1]).toMatchObject({
      target: { kind: 'face' }, source: { kind: 'image', assetId: EXPR_SMILE_ASSET },
    });
    expect(updated.mouthPoseSet?.analyzerMapping).toEqual(character.mouthPoseSet?.analyzerMapping);
    const whole = resolveLayerVisualParts(marked, shot, evaluated.layers.find(layer => layer.id === setup.layerId)!, 0);
    expect(whole.parts.filter(part => part.visible).map(part => part.assetId))
      .toEqual([PART_BODY_ASSET, PART_FACE_ASSET, EXPR_SMILE_ASSET]);
  }
});

it('blocks a scoped Graphic from becoming a whole-Graphic pose and waits for an independent source', () => {
  const setup = buildPhaseBProject({ bindFace: false });
  const id = 'c2000000-0000-4000-8000-000000000009';
  const mouth = {
    partId: id, displayName: '子元件嘴', source: { kind: 'manual', sourceId: MOUTH_OPEN_ASSET },
    drawOrder: 2, visible: true, restTransform: { a: 1, b: 0, c: 0, d: 1, tx: -50, ty: -25 },
  };
  const project = ProjectSchema.parse({
    ...setup.project,
    characters: setup.project.characters.map(character => character.id === setup.characterId && character.mode === 'adaptive-parts'
      ? { ...character, parts: [...character.parts, { ...mouth, visualSource: {
        kind: 'fla-graphic', animationId: faceSource(0).animationId, nodePath: ['face-0'], poseFrameOrdinal: 0,
      } }] } : character),
  });
  editorProjectStore.open('C:/temp/scoped-mouth.pandastage', project);
  Object.defineProperty(window, 'pandaStage', { configurable: true, value: {
    assets: { readThumbnail: vi.fn().mockResolvedValue({ ok: false }) },
  } });
  const before = editorProjectStore.getSnapshot();
  mountedContainer = document.createElement('div');
  mountedRoot = createRoot(mountedContainer);
  act(() => mountedRoot!.render(createElement(MouthPoseSetEditor, { characterId: setup.characterId })));
  const details = mountedContainer.querySelector('details')!;
  const add = [...details.querySelectorAll('button')].find(button => button.textContent === '添加姿态')!;
  const target = details.querySelector('select')!;
  act(() => {
    details.open = true;
    details.dispatchEvent(new Event('toggle'));
    target.value = id;
    target.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(details.textContent).toContain('独立的嘴部');
  expect(details.querySelector('[data-testid="mouth-pose-source-graphic-toggle"]')).toBeNull();
  expect(add.disabled).toBe(true);
  act(() => add.click());
  expect(editorProjectStore.getSnapshot()).toBe(before);
  act(() => details.querySelector<HTMLButtonElement>('button[aria-label^="姿态图片"]')!.click());
  act(() => details.querySelector<HTMLButtonElement>(`button[data-asset-id="${MOUTH_OPEN_ASSET}"]`)!.click());
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(add.disabled).toBe(false);
  act(() => add.click());
  const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(editorProjectStore.getSnapshot()!.project)));
  const character = saved.characters.find(item => item.id === setup.characterId) as AdaptivePartsCharacter;
  expect(character.mouthPoseSet?.poses[0]).toMatchObject({
    target: { kind: 'mouth', partId: id }, source: { kind: 'image', assetId: MOUTH_OPEN_ASSET },
  });
  expect(character.parts.at(-1)?.visualSource).toMatchObject({ nodePath: ['face-0'] });
});

it('uses an accessible Plus for timeline mouth poses and retains the disabled behavior', () => {
  const setup = buildPhaseBProject();
  const restId = 'c2000000-0000-4000-8000-000000000010';
  const project = ProjectSchema.parse({
    ...setup.project,
    characters: setup.project.characters.map(character => character.id === setup.characterId ? {
      ...character, mouthPoseSet: {
        poses: [{ id: restId, name: '静止', target: { kind: 'face' }, source: { kind: 'image', assetId: EXPR_SMILE_ASSET } }],
        restPoseId: restId, driveMode: 'mouth-poses',
        analyzerMapping: { rest: restId, open: restId, wide: restId, round: restId, closed: restId },
      },
    } : character),
  });
  editorProjectStore.open('C:/temp/mouth-timeline.pandastage', project);
  const snapshot = editorProjectStore.getSnapshot()!;
  const props = { project: snapshot.project, shot: snapshot.project.shots[0]!, layerId: setup.layerId,
    currentTimeMs: 200, pixelsPerMs: 1, trackWidth: 2400 };
  mountedContainer = document.createElement('div');
  document.body.appendChild(mountedContainer);
  mountedRoot = createRoot(mountedContainer);
  act(() => mountedRoot!.render(createElement(MouthPoseLane, { ...props, disabled: true })));
  const button = mountedContainer.querySelector<HTMLButtonElement>('button[aria-label="在播放位置添加口型段"]')!;
  expect(button.querySelector('svg.lucide-plus[aria-hidden="true"]')).not.toBeNull();
  expect(button.textContent?.trim()).toBe('');
  expect(button.disabled).toBe(true);
  act(() => button.click());
  expect(editorProjectStore.getSnapshot()).toBe(snapshot);
  act(() => mountedRoot!.render(createElement(MouthPoseLane, { ...props, disabled: false })));
  button.focus();
  expect(document.activeElement).toBe(button);
  act(() => button.click());
  expect(editorProjectStore.getSnapshot()!.project.shots[0]!.timelineEvents).toContainEqual(expect.objectContaining({
    type: 'mouth-pose', layerId: setup.layerId, origin: 'manual', startMs: 200, poseId: restId,
  }));
});

it('loops a shared talking animation on the clip clock and restores the current static face', () => {
  const setup = buildPhaseBProject();
  const base = setup.project;
  const clipId = 'c3000000-0000-4000-8000-000000000041';
  const voiceId = 'c3000000-0000-4000-8000-000000000042';
  const animationId = 'c3000000-0000-4000-8000-000000000043';
  const source = base.animations[0]!.source;
  const secondFrameAsset = 'c3000000-0000-4000-8000-000000000045';
  const frames = [PART_FACE_ASSET, secondFrameAsset].map((assetId, ordinal) => ({
    assetId, ordinal, sourceFrameIndex: ordinal + 3, sha256: 'a'.repeat(64),
    sourceViewport: { x: ordinal * 10, y: 0, width: 100, height: 100 },
    offset: { x: ordinal * 10, y: 0 }, startMs: ordinal * 100,
    durationMs: 100, createdBySequenceImport: true,
  }));
  let project = ProjectSchema.parse({
    ...base,
    assets: [...base.assets, imageAsset(secondFrameAsset, 'TalkingFrame', 100, 100)].map(asset => frames.some(frame => frame.assetId === asset.id)
      ? { ...asset, sha256: 'a'.repeat(64) } : asset),
    animations: [...base.animations, {
      id: animationId, name: 'Talking sequence', durationMs: 200, frames,
      source: { ...source, targetKind: 'scene', sourceFps: 10, startFrameIndex: 3, endFrameIndex: 4,
        canvas: { width: 110, height: 100 }, anchor: { x: 0, y: 0 } },
    }],
    voiceProfiles: [...base.voiceProfiles, { ...base.voiceProfiles[0], id: voiceId, name: 'Talking Voice', characterId: setup.characterId }],
    shots: base.shots.map(shot => ({
      ...shot,
      audioClips: [{ id: clipId, name: 'Voice', assetId: AUDIO_ASSET, role: 'dialogue', startMs: 100, endMs: 700, offsetMs: 600 }],
      dialogues: [{ id: 'c3000000-0000-4000-8000-000000000044', characterId: setup.characterId,
        voiceProfileId: voiceId, subtitleStyleId: IDS.subtitle, audioClipId: clipId,
        text: '你好', startMs: 100, endMs: 700 }],
    })),
  });
  editorProjectStore.open('C:/temp/talking-animation.pandastage', project);
  characterStore.setTalkingAnimation(setup.characterId, animationId);
  const configured = editorProjectStore.getSnapshot()!.project;
  editorProjectStore.undo();
  expect(editorProjectStore.getSnapshot()!.project).toEqual(project);
  editorProjectStore.redo();
  project = ProjectSchema.parse(JSON.parse(JSON.stringify(editorProjectStore.getSnapshot()!.project)));
  expect(project).toEqual(configured);
  expect(() => new CharacterService().setTalkingAnimation(project, setup.characterId, 'missing')).toThrow();
  expect(ProjectSchema.safeParse({
    ...project, characters: project.characters.map(character =>
      character.id === setup.characterId ? { ...character, talkingAnimationId: clipId } : character),
  }).success).toBe(false);

  project = upsertExpressionEventAtTime(project, setup.shotId, setup.layerId, setup.angryExprId, 150);
  project = upsertMouthCueEventAtTime(project, setup.shotId, setup.layerId, 'rest', 340);
  project = upsertMouthCueEventAtTime(project, setup.shotId, setup.layerId, 'open', 440);
  const shot = project.shots[0]!;
  const visualAt = (time: number, unavailable?: string, shotWithoutCues = false) => {
    const activeShot = shotWithoutCues ? { ...shot, timelineEvents: shot.timelineEvents.filter(event => event.type !== 'mouth-cue') } : shot;
    const evaluated = projectShotDialogueVisual(project, activeShot, evaluateShotAtTime(activeShot, time, project));
    return resolveLayerVisualParts(project, activeShot, evaluated.layers.find(layer => layer.id === setup.layerId)!,
      time, id => id === unavailable);
  };
  expect(visualAt(99).activeFace?.source).toBe('expression');
  expect(visualAt(100).activeFace).toMatchObject({ source: 'mouth', assetId: PART_FACE_ASSET });
  expect(visualAt(200).activeFace).toMatchObject({ source: 'mouth', assetId: secondFrameAsset });
  expect(visualAt(300).activeFace).toMatchObject({ source: 'mouth', assetId: PART_FACE_ASSET });
  expect(visualAt(200).parts[1]?.imageTransform?.tx).toBeGreaterThan(visualAt(100).parts[1]!.imageTransform!.tx);
  expect(visualAt(200, secondFrameAsset).activeFace).toMatchObject({ source: 'expression', currentExpressionId: setup.angryExprId });
  expect(visualAt(360).activeFace?.source).toBe('expression');
  expect(visualAt(460).activeFace).toMatchObject({ source: 'mouth', assetId: MOUTH_OPEN_ASSET });
  expect(visualAt(540, undefined, true).activeFace?.source).toBe('mouth');
  expect(visualAt(700, undefined, true).activeFace).toMatchObject({ source: 'expression', currentExpressionId: setup.angryExprId });
  expect(collectExportPreparationMedia(project).find(({ asset }) => asset.id === secondFrameAsset))
    .toMatchObject({ optionalExpression: true });
  const previewAt200 = projectShotDialogueVisual(project, shot, evaluateShotAtTime(shot, 200, project));
  expect(buildProductPreviewImagePlan(project, shot, previewAt200).requiredAssetIds).toContain(secondFrameAsset);
  const urls = Object.fromEntries(project.assets.filter(asset => asset.kind === 'image')
    .map(asset => [asset.id, `blob:${asset.id}`]));
  const exported = evaluateExportShotAtTime(project, shot, 200);
  expect(buildStageRenderModel(project, exported, urls).layers)
    .toEqual(buildStageRenderModel(project, previewAt200, urls).layers);
  delete urls[secondFrameAsset];
  expect(buildStageRenderModel(project, exported, urls).layers.find(layer => layer.id === setup.layerId)?.visual?.activeFace)
    .toMatchObject({ source: 'expression', currentExpressionId: setup.angryExprId });

  const graphicId = base.animations[0]!.id;
  project = new CharacterService().setTalkingAnimation(project, setup.characterId, graphicId);
  expect(visualAt(100).parts[1]?.source).toMatchObject({ kind: 'adaptive-part-fla-graphic', animationId: graphicId });

  const service = new CharacterService();
  const continuous = service.setTalkingAnimation(project, setup.characterId, animationId);
  const configuredRest = service.setTalkingAnimation(continuous, setup.characterId, animationId, {
    mode: 'loop', firstFrame: 0, lastFrame: 1, restFrame: 0,
  });
  const silence: import('../../src/shared/dialogue-silence').DialogueSilence = {
    [AUDIO_ASSET]: { sha256: 'b'.repeat(64), intervals: [[850, 1_100]] },
  };
  const automatic = { ...shot, timelineEvents: shot.timelineEvents.filter(event => event.type !== 'mouth-cue') };
  const at = (time: number, activeShot: typeof shot = automatic, activeProject = configuredRest, analysis = silence) => {
    const result = evaluateExportShotAtTime(activeProject, activeShot, time, undefined, analysis);
    const preview = projectProductPreviewDialogue(activeProject, activeShot, evaluateShotAtTime(activeShot, time, activeProject), undefined, analysis);
    const editor = buildEditorTemporalCanvasModel({
      project: activeProject, shot: activeShot, currentTimeMs: time, dialogueSilence: analysis,
      readyAssetIds: new Set(activeProject.assets.map(asset => asset.id)), previousVisuals: new Map(),
    }).evaluatedShot;
    const fetchLayer = (frame: typeof result) => frame.layers.find(layer => layer.id === setup.layerId)!;
    const state = fetchLayer(result);
    expect(fetchLayer(preview).talkingAnimationElapsedMs).toBe(state.talkingAnimationElapsedMs);
    expect(fetchLayer(editor).talkingAnimationElapsedMs).toBe(state.talkingAnimationElapsedMs);
    return state;
  };
  expect(at(349).talkingAnimationElapsedMs).toBe(249);
  expect(at(350).talkingAnimationElapsedMs).toBe('rest');
  expect(at(599).talkingAnimationElapsedMs).toBe('rest');
  expect(at(600).talkingAnimationElapsedMs).toBe(500);
  expect(resolveLayerVisualParts(configuredRest, automatic, at(450), 450).activeFace?.assetId).toBe(PART_FACE_ASSET);
  expect(resolveLayerVisualParts(configuredRest, automatic, at(600), 600).activeFace?.assetId).toBe(secondFrameAsset);
  expect(at(450, automatic, continuous).talkingAnimationElapsedMs).toBeUndefined();
  expect(at(450, automatic, continuous, {}).talkingAnimationElapsedMs).toBe(350);
  expect(at(450, automatic, continuous, { [AUDIO_ASSET]: { ...silence[AUDIO_ASSET]!, sha256: 'e'.repeat(64) } }).talkingAnimationElapsedMs).toBe(350);
  expect(at(380, shot).talkingAnimationElapsedMs).toBe('rest');
  expect(at(480, shot).mouthOverrideAssetId).toBe(MOUTH_OPEN_ASSET);

  const stepped = { ...automatic, dialogues: automatic.dialogues.map(line => ({ ...line,
    speechSteps: { kind: 'recording' as const, sha256: 'b'.repeat(64), steps: '0'.repeat(20) + '2'.repeat(10) },
  })) };
  expect(at(150, stepped, configuredRest, {}).talkingAnimationElapsedMs).toBe('rest');
  expect(at(450, stepped, configuredRest, {}).talkingAnimationElapsedMs).toBe(350);
  const muted = { ...stepped, audioClips: stepped.audioClips.map(clip => ({ ...clip, muted: true as const })) };
  expect(at(450, muted, configuredRest, {}).talkingAnimationElapsedMs).toBe('rest');
  const zero = { ...stepped, audioClips: stepped.audioClips.map(clip => ({ ...clip, volume: 0 })) };
  expect(at(450, zero, configuredRest, {}).talkingAnimationElapsedMs).toBe('rest');
  expect(at(480, { ...muted, timelineEvents: shot.timelineEvents }, configuredRest, {}).mouthOverrideAssetId).toBe(MOUTH_OPEN_ASSET);
  const expressionOnly = { ...configuredRest, characters: configuredRest.characters.map(c => c.id !== setup.characterId ? c :
    { ...c, talkingAnimationId: undefined, talkingAnimationPlayback: undefined,
      expressionTalkingSources: { [setup.angryExprId]: { animationId, playback: { mode: 'loop' as const, firstFrame: 0, lastFrame: 1, restFrame: 0 } } } }) };
  expect(at(190, stepped, expressionOnly, {}).talkingAnimationElapsedMs).toBe('rest');
  expect(at(450, stepped, expressionOnly, {}).talkingAnimationElapsedMs).toBe(350);
  const shifted = { ...automatic, audioClips: automatic.audioClips.map(clip => ({
    ...clip, startMs: 400, endMs: 1_200, offsetMs: 400,
  })) };
  expect(at(849, shifted).talkingAnimationElapsedMs).toBe(449);
  expect(at(850, shifted).talkingAnimationElapsedMs).toBe('rest');
  expect(at(1_100, shifted).talkingAnimationElapsedMs).toBe(700);

  // This is a reopened cut that accepted dropping the head of the original
  // recording. The projected talking character must check actual WAV sample
  // 950 at output time zero, not the original native clip's sample 600.
  const sequenceId = crypto.randomUUID(), occurrenceId = crypto.randomUUID();
  const savedCut = ProjectSchema.parse(JSON.parse(JSON.stringify({ ...configuredRest,
    shots: configuredRest.shots.map(row => row.id === automatic.id ? automatic : row),
    activeEditorialSequenceId: sequenceId, editorialSequences: [{ id: sequenceId, name: '裁掉录音开头',
      occurrences: [{ id: occurrenceId, shotId: automatic.id, sourceInMs: 400, sourceOutMs: 1_100, dialogueOffsetMs: -50 }] }],
  })));
  expect(editorialMixClips(savedCut)).toMatchObject([{ assetId: AUDIO_ASSET, offsetMs: 950, startMs: 0, endMs: 250 }]);
  for (const [time, state] of [[0, 'rest'], [149, 'rest'], [150, 150]] as const) {
    const sample = mapProjectTime(savedCut, time);
    const nativeShot = sample.shot!, localTime = sample.shotLocalTimeMs;
    const preview = projectProductPreviewDialogue(savedCut, nativeShot, evaluateShotAtTime(nativeShot, localTime, savedCut),
      undefined, silence, occurrenceId);
    const exported = evaluateExportShotAtTime(savedCut, nativeShot, localTime, undefined, silence, undefined, undefined, occurrenceId);
    for (const frame of [preview, exported]) {
      expect(frame.layers.find(layer => layer.id === setup.layerId)?.talkingAnimationElapsedMs).toBe(state);
    }
  }
});

it('samples a six-frame talking source in a custom inclusive range and restores the chosen frame', () => {
  const setup = buildPhaseBProject();
  const source = setup.project.animations[0]!;
  const animationId = crypto.randomUUID();
  const frames = Array.from({ length: 6 }, (_, ordinal) => ({
    ...source.frames[ordinal % source.frames.length]!,
    assetId: PART_FACE_ASSET, ordinal, sourceFrameIndex: ordinal + 7, sha256: 'a'.repeat(64),
    sourceViewport: { x: ordinal, y: 0, width: 100, height: 100 },
    offset: { x: ordinal, y: 0 }, startMs: ordinal * 100, durationMs: 100, createdBySequenceImport: true,
  }));
  const project = ProjectSchema.parse({
    ...setup.project,
    assets: setup.project.assets.map(asset => asset.id === PART_FACE_ASSET ? { ...asset, sha256: 'a'.repeat(64) } : asset),
    animations: [...setup.project.animations, {
      id: animationId, name: 'Six frames', durationMs: 600, frames,
      source: { ...source.source, sourceFps: 10, startFrameIndex: 7, endFrameIndex: 12,
        canvas: { width: 110, height: 100 }, anchor: { x: 0, y: 0 } },
    }],
  });
  const range = { firstFrame: 1, lastFrame: 4, restFrame: 5 };
  const times = [0, 100, 200, 399, 400, 500];
  for (const [mode, expected] of [
    ['loop', [1, 2, 3, 4, 1, 2]],
    ['play once', [1, 2, 3, 4, 4, 4]],
    ['loop reverse', [4, 3, 2, 1, 4, 3]],
    ['play once reverse', [4, 3, 2, 1, 1, 1]],
    ['single frame', [1, 1, 1, 1, 1, 1]],
  ] as const) {
    expect(times.map(time => resolveTalkingAnimationFace(project, animationId, time, { ...range, mode })?.asset.rasterFrame?.ordinal)).toEqual(expected);
  }

  const playback = { ...range, mode: 'loop reverse' as const };
  editorProjectStore.open('C:/temp/talking-range.pandastage', project);
  characterStore.setTalkingAnimation(setup.characterId, animationId, playback);
  const configured = editorProjectStore.getSnapshot()!.project;
  expect(configured.animations).toEqual(project.animations);
  expect(() => new CharacterService().setTalkingAnimation(project, setup.characterId, animationId, { ...playback, lastFrame: 6 })).toThrow();
  editorProjectStore.undo();
  expect(editorProjectStore.getSnapshot()!.project).toEqual(project);
  editorProjectStore.redo();
  expect(editorProjectStore.getSnapshot()!.project).toEqual(configured);

  const shot = configured.shots[0]!;
  const resolve = (time: number) => {
    const layer = (shotResult: ReturnType<typeof evaluateShotAtTime>) =>
      shotResult.layers.find(candidate => candidate.id === setup.layerId)!;
    const readyAssetIds = new Set(project.assets.map(asset => asset.id));
    const editor = layer(buildEditorTemporalCanvasModel({
      project: configured, shot, currentTimeMs: time, readyAssetIds, previousVisuals: new Map(),
    }).evaluatedShot);
    const preview = layer(projectProductPreviewDialogue(configured, shot, evaluateShotAtTime(shot, time, configured)));
    const exported = layer(evaluateExportShotAtTime(configured, shot, time));
    expect(editor.talkingAnimationElapsedMs).toBe('rest');
    expect(preview.talkingAnimationElapsedMs).toBe('rest');
    expect(exported.talkingAnimationElapsedMs).toBe('rest');
    const visual = resolveLayerVisualParts(configured, shot, exported);
    expect(resolveLayerVisualParts(configured, shot, editor).parts).toEqual(visual.parts);
    expect(resolveLayerVisualParts(configured, shot, preview).parts).toEqual(visual.parts);
    return visual;
  };
  expect(resolve(0).activeFace?.assetId).toBe(PART_FACE_ASSET);
  expect(resolve(250).activeFace?.assetId).toBe(PART_FACE_ASSET);
  expect(collectExportPreparationMedia(configured).some(entry => entry.asset.id === PART_FACE_ASSET)).toBe(true);
  const graphic = resolveTalkingAnimationFace(project, source.id, 50, {
    firstFrame: 1, lastFrame: 3, mode: 'loop reverse',
  });
  expect(graphic?.asset.flaGraphic?.frameOrdinal).toBe(2);
});

describe('Phase B: AdaptiveParts Timeline Expressions, MouthCue & Simple Mouth (#1211)', () => {
  it('keeps authored face events in two shots through unbind, undo, redo and rebind', () => {
    const setup = buildPhaseBProject();
    const originalShot = setup.project.shots[0]!;
    const secondShot = { ...originalShot, id: 'c3000000-0000-4000-8000-000000000010' };
    let project = ProjectSchema.parse({ ...setup.project, shots: [originalShot, secondShot] });
    for (const shot of project.shots) {
      project = upsertExpressionEventAtTime(project, shot.id, setup.layerId, setup.angryExprId, 320);
      project = upsertMouthCueEventAtTime(project, shot.id, setup.layerId, 'open', 800);
    }
    project = upsertExpressionEventAtTime(
      project, secondShot.id, IDS.layerChar, project.characters[0]!.expressions![0]!.id, 500,
    );
    editorProjectStore.open('C:/temp/phase-b.pandastage', project);
    characterStore.setAdaptivePartsFaceBinding(setup.characterId, null);
    const unbound = editorProjectStore.getSnapshot()!.project;
    expect(unbound.shots).toEqual(project.shots);
    for (const shot of unbound.shots) {
      const layer = evaluateShotAtTime(shot, 800, unbound).layers.find(({ id }) => id === setup.layerId)!;
      expect(resolveLayerVisualParts(unbound, shot, layer, 800).activeFace).toBeNull();
    }
    editorProjectStore.undo();
    expect(editorProjectStore.getSnapshot()!.project).toEqual(project);
    editorProjectStore.redo();
    expect(editorProjectStore.getSnapshot()!.project).toEqual(unbound);
    characterStore.setAdaptivePartsFaceBinding(setup.characterId, { targetPartId: PART_BODY_ID });
    const rebound = editorProjectStore.getSnapshot()!.project;
    expect(rebound.shots).toEqual(project.shots);
    const shot = rebound.shots[1]!;
    const layer = evaluateShotAtTime(shot, 800, rebound).layers.find(({ id }) => id === setup.layerId)!;
    expect(resolveLayerVisualParts(rebound, shot, layer, 800).activeFace?.assetId).toBe(MOUTH_OPEN_ASSET);
  });

  it('renders the original parts when the active PNG has a Project record but fails read or decode', async () => {
    const setup = buildPhaseBProject();
    let project = new CharacterService().setAdaptivePartsFaceBinding(setup.project, setup.characterId, {
      targetPartId: PART_FACE_ID,
      replacePartIds: [PART_BODY_ID],
    });
    const second = new LayerService().createFromAdaptiveCharacter(project, IDS.shot, setup.characterId, { x: 400, y: 400 });
    project = upsertExpressionEventAtTime(second.project, IDS.shot, second.layer.id, setup.angryExprId, 0);
    project = ProjectSchema.parse({
      ...project,
      assets: project.assets.map((asset) => ({ ...asset, sha256: asset.sha256 ?? 'a'.repeat(64) })),
    });
    const shot = project.shots[0]!;
    const frame = evaluateShotAtTime(shot, 0, project);
    const urls = Object.fromEntries(project.assets.filter(({ kind }) => kind === 'image')
      .map(({ id }) => [id, `blob:${id}`]));
    expect(project.assets.some(({ id }) => id === EXPR_SMILE_ASSET)).toBe(true);
    const healthy = buildStageRenderModel(project, frame, urls).layers.find(({ id }) => id === setup.layerId)!;
    expect(healthy.parts.map(({ asset, render }) => [asset.id, render.visible])).toEqual([
      [PART_BODY_ASSET, false], [EXPR_SMILE_ASSET, true],
    ]);
    const plan = buildProductPreviewImagePlan(project, shot, frame);
    let missing = true;
    const session = new ProductPreviewImageSession({
      readCanvasImage: async ({ assetId }) => {
        if (missing && assetId === EXPR_SMILE_ASSET) return {
          ok: false,
          error: { code: 'ASSET_CANVAS_IMAGE_READ_FAILED', message: 'File missing', assetId },
        };
        const asset = project.assets.find((candidate) => candidate.id === assetId)! as ImageAsset;
        if (asset.mimeType !== 'image/png' && asset.mimeType !== 'image/svg+xml') {
          throw new Error(`Unexpected fixture image type: ${asset.mimeType}`);
        }
        return {
          ok: true, status: 'ready', assetId, mimeType: asset.mimeType,
          width: asset.width, height: asset.height, byteLength: 4, bytes: new Uint8Array(4),
        };
      },
      createObjectUrl: () => 'blob:preview-image',
      revokeObjectUrl: () => {},
    });
    const failedRead = await session.load('C:/temp/phase-b.pandastage', project, plan);
    expect(failedRead).toMatchObject({ status: 'degraded', degradedAssetIds: [EXPR_SMILE_ASSET], fatalAssetIds: [] });
    const fromReadFailure = buildStageRenderModel(project, frame, failedRead!.urls);
    const fromDecodeFailure = buildStageRenderModel(project, frame, urls, new Set([EXPR_SMILE_ASSET]));
    const assetVisibility = (model: ReturnType<typeof buildStageRenderModel>) =>
      model.layers.find(({ id }) => id === setup.layerId)!.parts.map(({ asset, render }) => [asset.id, render.visible]);
    expect(assetVisibility(fromReadFailure)).toEqual([
      [PART_BODY_ASSET, true], [PART_FACE_ASSET, true],
    ]);
    expect(assetVisibility(fromDecodeFailure)).toEqual(assetVisibility(fromReadFailure));
    expect(fromReadFailure.layers.find(({ id }) => id === second.layer.id)!.visual?.parts[1]!.flaGraphic?.frameOrdinal).toBe(1);
    const editor = resolveEditorTemporalAssetResolution(
      project, shot, frame, new Set(plan.requiredAssetIds.concat(plan.fallbackAssetIds).filter((id) => id !== EXPR_SMILE_ASSET)),
      new Map(), undefined, new Set([EXPR_SMILE_ASSET]),
    );
    expect(editor.visualStatusByLayer.get(setup.layerId)).toBe('expression-original-fallback');
    expect(editor.visualsByLayer.get(setup.layerId)?.parts).toEqual(fromReadFailure.layers.find(({ id }) => id === setup.layerId)!.visual?.parts);
    missing = false;
    expect(session.clearFailedExpressions('C:/temp/phase-b.pandastage', project, plan)).toBe(true);
    const ready = await session.load('C:/temp/phase-b.pandastage', project, plan);
    expect(ready?.status).toBe('ready');
    expect(assetVisibility(buildStageRenderModel(project, frame, ready!.urls))).toEqual(assetVisibility(buildStageRenderModel(project, frame, urls)));
    session.dispose();
  });

  it('evaluates ExpressionEvent across seek, enforces MouthCue > SimpleMouth > expression/original priority, and clears cleanly on rest without defaultExpression', () => {
    const setup = buildPhaseBProject({ withDefaultExpression: false });
    const AUDIO_CLIP_ID = 'c3000000-0000-4000-8000-000000000001';
    const DIALOGUE_ID = 'c3000000-0000-4000-8000-000000000002';
    const VOICE_ID = 'c3000000-0000-4000-8000-000000000003';
    const baseVoice = setup.project.voiceProfiles[0]!;
    let project = ProjectSchema.parse({
      ...setup.project,
      voiceProfiles: [
        ...setup.project.voiceProfiles,
        {
          ...baseVoice,
          id: VOICE_ID,
          characterId: setup.characterId,
          name: 'HeroVoice',
        },
      ],
      shots: setup.project.shots.map((shot) => ({
        ...shot,
        audioClips: [
          {
            id: AUDIO_CLIP_ID,
            name: '对白',
            assetId: AUDIO_ASSET,
            role: 'dialogue' as const,
            startMs: 0,
            endMs: 1200,
            offsetMs: 0,
            volume: 1,
          },
        ],
        dialogues: [
          {
            id: DIALOGUE_ID,
            characterId: setup.characterId,
            voiceProfileId: VOICE_ID,
            subtitleStyleId: IDS.subtitle,
            audioClipId: AUDIO_CLIP_ID,
            text: '你好呀',
            startMs: 0,
            endMs: 1200,
          },
        ],
      })),
    });

    // Author ExpressionEvent at 320ms -> Angry (FLA Graphic), then MouthCue rest at 600ms, open at 800ms
    project = upsertExpressionEventAtTime(project, setup.shotId, setup.layerId, setup.angryExprId, 320);
    project = upsertMouthCueEventAtTime(project, setup.shotId, setup.layerId, 'rest', 600);
    project = upsertMouthCueEventAtTime(project, setup.shotId, setup.layerId, 'open', 800);
    // Validate new candidate expression & mouth-cue events against shot
    expect(
      validatePresetApplication(project, setup.shotId, setup.layerId, [
        {
          id: 'c3000000-0000-4000-8000-000000000099',
          type: 'expression',
          layerId: setup.layerId,
          startMs: 900,
          endMs: 900,
          expressionId: setup.smileExprId,
        },
        {
          id: 'c3000000-0000-4000-8000-000000000098',
          type: 'mouth-cue',
          layerId: setup.layerId,
          startMs: 950,
          endMs: 950,
          state: 'open',
        },
      ]).ok,
    ).toBe(true);

    const shot = project.shots[0]!;
    const evalProjected = (timeMs: number) =>
      projectShotDialogueVisual(project, shot, evaluateShotAtTime(shot, timeMs, project));
    const facePartAt = (timeMs: number) =>
      resolveLayerVisualParts(
        project,
        shot,
        evalProjected(timeMs).layers.find((l) => l.id === setup.layerId)!,
        timeMs,
      ).parts.find((p) => p.partId === `${setup.layerId}:${PART_FACE_ID}`)!;

    // At 50ms: SimpleMouth is inside open phase (50 % 320 < 160ms), no MouthCue -> shows MouthOpenPng!
    expect(facePartAt(50).assetId).toBe(MOUTH_OPEN_ASSET);
    // Dialogue must not borrow an opening registered to another mouth slot.
    const rest = crypto.randomUUID(), open = crypto.randomUUID();
    const first = crypto.randomUUID(), second = crypto.randomUUID(), sideAsset = crypto.randomUUID();
    const mixed = ProjectSchema.parse({
      ...project, assets: [...project.assets, imageAsset(sideAsset, '侧面嘴', 100, 100)],
      characters: project.characters.map(actor => actor.id === setup.characterId && actor.mode === 'adaptive-parts'
        ? { ...actor, faceBinding: { ...actor.faceBinding, keepBase: true },
          parts: [...actor.parts, makeWholePart(first, '正面嘴', MOUTH_OPEN_ASSET, 100, 100, 2, 0, 0),
            makeWholePart(second, '侧面嘴', sideAsset, 100, 100, 3, 0, 0)],
          mouthPoseSet: {
            poses: [{ id: rest, name: '正面', target: { kind: 'mouth', partId: first }, source: { kind: 'image', assetId: PART_FACE_ASSET } },
              { id: open, name: '侧面', target: { kind: 'mouth', partId: second }, source: { kind: 'image', assetId: sideAsset } }],
            driveMode: 'mouth-poses', restPoseId: rest, analyzerMapping: { rest, open, wide: rest, closed: rest, round: rest },
          } } : actor),
    });
    const speaking = evaluateExportShotAtTime(mixed, mixed.shots[0]!, 50).layers.find(l => l.id === setup.layerId)!;
    expect(speaking.mouthPose?.id).toBe(rest);
    const visible = resolveLayerVisualParts(mixed, mixed.shots[0]!, speaking, 50).parts.filter(p => p.visible !== false);
    expect(visible.some(p => p.assetId === sideAsset)).toBe(false);
    expect(visible.some(p => p.partId === setup.layerId + ':' + first)).toBe(true);
    // At 200ms: SimpleMouth is closed phase (200 % 320 >= 160ms), no defaultExpression -> original part PNG!
    expect(facePartAt(200).assetId).toBe(PART_FACE_ASSET);
    // At 340ms: SimpleMouth open phase (340 % 320 = 20 < 160ms) STILL overrides ExpressionEvent when cue=none!
    expect(facePartAt(340).assetId).toBe(MOUTH_OPEN_ASSET);
    // At 660ms (660 % 320 = 20 < 160ms SimpleMouth open): MouthCue 'rest' (since 600ms) overrides SimpleMouth -> shows Angry Expression (FLA Graphic)!
    expect(facePartAt(660).flaGraphic?.frameOrdinal).toBe(1);
    // At 800ms (800 % 320 = 160 >= 160ms SimpleMouth closed): MouthCue 'open' overrides closed phase!
    expect(facePartAt(800).assetId).toBe(MOUTH_OPEN_ASSET);

    // Export preparation includes MOUTH_OPEN_ASSET and FLA graphic resources; ProductPreview links mouthFallback!
    const exportMedia = collectExportPreparationMedia(project);
    expect(exportMedia.some((entry) => entry.asset.id === MOUTH_OPEN_ASSET)).toBe(true);
    const previewPlan = buildProductPreviewImagePlan(project, shot, evalProjected(800));
    expect(
      previewPlan.mouthFallbacks.some((m) => m.partId === `${setup.layerId}:${PART_FACE_ID}`),
    ).toBe(true);

    // Stage render parity check at 660ms (rest -> Angry Graphic frameOrdinal 1)
    const stage660 = buildStageRenderModel(
      project,
      evalProjected(660),
      Object.fromEntries(project.assets.filter((a) => a.kind === 'image').map((a) => [a.id, `file:///assets/${a.id}.png`])),
    );
    expect(
      stage660.layers.find((l) => l.id === setup.layerId)!.parts.find((p) => p.id === `${setup.layerId}:${PART_FACE_ID}`)!.flaGraphic?.frameOrdinal,
    ).toBe(1);
  });

  it('restores original face cleanly on MouthCue rest before any ExpressionEvent when defaultExpressionId is unset, and falls back safely if mouth asset missing', () => {
    const setup = buildPhaseBProject({ withDefaultExpression: false, useGraphicMouth: false });
    let project = setup.project;
    project = upsertMouthCueEventAtTime(project, setup.shotId, setup.layerId, 'open', 0);
    project = upsertMouthCueEventAtTime(project, setup.shotId, setup.layerId, 'rest', 400);

    const shot = project.shots[0]!;
    const evalAt = (timeMs: number) =>
      projectShotDialogueVisual(project, shot, evaluateShotAtTime(shot, timeMs, project));
    const layerRest = resolveLayerVisualParts(
      project,
      shot,
      evalAt(450).layers.find((l) => l.id === setup.layerId)!,
      450,
    );
    expect(layerRest.parts.find((p) => p.partId === `${setup.layerId}:${PART_FACE_ID}`)!.assetId).toBe(PART_FACE_ASSET);

    // Missing mouth image asset falls back locally to expression or original face without throwing
    const brokenProject: Project = {
      ...project,
      assets: project.assets.filter((a) => a.id !== MOUTH_OPEN_ASSET),
    };
    const brokenEval = projectShotDialogueVisual(
      brokenProject,
      shot,
      evaluateShotAtTime(shot, 100, brokenProject),
    );
    const fallbackVisual = resolveLayerVisualParts(
      brokenProject,
      shot,
      brokenEval.layers.find((l) => l.id === setup.layerId)!,
      100,
    );
    expect(fallbackVisual.parts.find((p) => p.partId === `${setup.layerId}:${PART_FACE_ID}`)!.assetId).toBe(PART_FACE_ASSET);
  });

  it('keeps two independent AdaptivePartsCharacter instances isolated across Expression & MouthCue playback', () => {
    const setup = buildPhaseBProject({ useGraphicMouth: false });
    const charSvc = new CharacterService();
    let project = charSvc.createAdaptiveParts(setup.project, {
      name: 'AdaptiveClone',
      parts: (setup.project.characters.find((c) => c.id === setup.characterId) as AdaptivePartsCharacter).parts,
    });
    const clone = project.characters.at(-1) as AdaptivePartsCharacter;
    const layer2Res = new LayerService().createFromAdaptiveCharacter(
      project,
      setup.shotId,
      clone.id,
      { x: 640, y: 540 },
    );
    project = layer2Res.project;
    project = upsertMouthCueEventAtTime(project, setup.shotId, setup.layerId, 'open', 0);

    const shot = project.shots[0]!;
    const evaluated = projectShotDialogueVisual(
      project,
      shot,
      evaluateShotAtTime(shot, 100, project),
    );
    const v1 = resolveLayerVisualParts(project, shot, evaluated.layers.find((l) => l.id === setup.layerId)!, 100);
    const v2 = resolveLayerVisualParts(project, shot, evaluated.layers.find((l) => l.id === layer2Res.layer.id)!, 100);
    expect(v1.parts.find((p) => p.partId === `${setup.layerId}:${PART_FACE_ID}`)!.assetId).toBe(MOUTH_OPEN_ASSET);
    // Unbound clone keeps its own original face asset untouched
    expect(v2.parts.find((p) => p.partId === `${layer2Res.layer.id}:${clone.parts[1]!.partId}`)!.assetId).toBe(PART_FACE_ASSET);
  });

  it('supports MouthOpen PNG/Graphic configuration & preview in AdaptivePartsAssemblyWorkbench plus ExpressionAtTimeControl & ActionPresetPanel UI', () => {
    const setup = buildPhaseBProject({ includeMouth: false });
    if (typeof globalThis.IntersectionObserver !== 'function') {
      globalThis.IntersectionObserver = class {
        observe() {}
        disconnect() {}
        unobserve() {}
      } as unknown as typeof IntersectionObserver;
    }
    if (typeof globalThis.ResizeObserver !== 'function') {
      globalThis.ResizeObserver = class {
        observe() {}
        disconnect() {}
        unobserve() {}
      } as unknown as typeof ResizeObserver;
    }
    const stubDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    (window as { pandaStage?: unknown }).pandaStage = {
      assets: {
        readThumbnail: async () => ({
          ok: true,
          value: { kind: 'thumbnail', status: 'ready', dataUrl: stubDataUrl },
        }),
        readAssetUrl: async () => ({ ok: true, value: stubDataUrl }),
      },
    };
    editorProjectStore.open('C:/temp/phase-b.pandastage', setup.project);
    shotStore.select(setup.shotId);
    selectionStore.selectExplicit(setup.layerId);
    const began = characterAssemblySessionStore.beginAdaptiveParts(setup.characterId);
    expect(began.ok).toBe(true);
    characterAssemblySessionStore.setAssemblyContinuityOwner(setup.characterId);
    timelineUiStore.seek(200, 2400);

    mountedContainer = document.createElement('div');
    document.body.appendChild(mountedContainer);
    mountedRoot = createRoot(mountedContainer);

    function Harness() {
      const snap = useSyncExternalStore(
        (l) => editorProjectStore.subscribe(l),
        () => editorProjectStore.getSnapshot(),
      );
      const rawSession = useSyncExternalStore(
        characterAssemblySessionStore.subscribe,
        characterAssemblySessionStore.getSnapshot,
        characterAssemblySessionStore.getSnapshot,
      );
      if (!snap || !rawSession || !isAdaptivePartsAssemblySnapshot(rawSession)) {
        return null;
      }
      const currentShot = snap.project.shots[0]!;
      const currentLayer = currentShot.layers.find((l) => l.id === setup.layerId)!;
      return createElement(
        'div',
        null,
        createElement(CharacterAssemblyWorkbench, {
          projectSnapshot: snap,
          session: rawSession,
        }),
        createElement(ExpressionAtTimeControl, {
          layer: currentLayer,
          project: snap.project,
          projectRoot: 'C:/temp/phase-b.pandastage',
          shot: currentShot,
        }),
        createElement(ActionPresetPanel),
      );
    }

    act(() => {
      mountedRoot!.render(createElement(Harness));
    });

    // Configure the opening pose through the mouth workspace.
    const mouthTab = mountedContainer.querySelector(
      '[data-testid="adaptive-parts-tab-mouth"]',
    ) as HTMLButtonElement;
    act(() => mouthTab.click());
    expect(mountedContainer.querySelector('[data-testid="adaptive-mouth-visual-picker"]')).not.toBeNull();
    const swapBtn = mountedContainer.querySelector('[data-testid="adaptive-mouth-swap-button"]') as HTMLButtonElement;
    act(() => swapBtn.click());
    const dialog = document.body.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).not.toBeNull();
    const pngOption = [...dialog.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('MouthOpenPng'),
    ) as HTMLButtonElement;
    act(() => pngOption.click());
    const confirmBtn = dialog.querySelector('[data-testid="character-swap-confirm"]') as HTMLButtonElement;
    act(() => confirmBtn.click());

    let charAfter = editorProjectStore.getSnapshot()!.project.characters.find(
      (c) => c.id === setup.characterId,
    ) as AdaptivePartsCharacter;
    expect(charAfter.mouthOpenAssetId).toBe(MOUTH_OPEN_ASSET);

    // Preview button activates canvas replacement with MOUTH_OPEN_ASSET
    const previewBtn = mountedContainer.querySelector('[data-testid="adaptive-mouth-preview-button"]') as HTMLButtonElement;
    act(() => previewBtn.click());
    expect(previewBtn.getAttribute('aria-pressed')).toBe('true');

    // Clear mouth open -> clears config -> History Undo restores MOUTH_OPEN_ASSET!
    const clearBtn = mountedContainer.querySelector('[data-testid="adaptive-mouth-clear-button"]') as HTMLButtonElement;
    act(() => clearBtn.click());
    charAfter = editorProjectStore.getSnapshot()!.project.characters.find(
      (c) => c.id === setup.characterId,
    ) as AdaptivePartsCharacter;
    expect(charAfter.mouthOpenAssetId).toBeUndefined();
    expect(charAfter.mouthOpenVisualSource).toBeUndefined();

    act(() => {
      editorProjectStore.undo();
    });
    charAfter = editorProjectStore.getSnapshot()!.project.characters.find(
      (c) => c.id === setup.characterId,
    ) as AdaptivePartsCharacter;
    expect(charAfter.mouthOpenAssetId).toBe(MOUTH_OPEN_ASSET);

    // Also test switching Mouth Open via store to FLA Graphic SingleFrame
    act(() => {
      characterStore.setMouthOpenVisualSource(setup.characterId, faceSource(1));
    });
    charAfter = editorProjectStore.getSnapshot()!.project.characters.find(
      (c) => c.id === setup.characterId,
    ) as AdaptivePartsCharacter;
    expect(charAfter.mouthOpenVisualSource?.kind).toBe('fla-graphic');

    // Verify ActionPresetPanel enables expression-switch for bound adaptive-parts
    const exprPresetBtn = mountedContainer.querySelector(
      '[data-testid="preset-expression-switch"]',
    ) as HTMLButtonElement;
    expect(exprPresetBtn.disabled).toBe(false);
    // Verify ExpressionAtTimeControl renders Expression & Mouth Cue controls
    expect(
      mountedContainer.querySelector('[data-testid="mouth-cue-at-time"]'),
    ).not.toBeNull();
    expect(
      mountedContainer.querySelector('[data-testid="mouth-cue-open-button"]'),
    ).not.toBeNull();
  });
});

function withBakedAction(project: Project, characterId: string, shotId: string, layerId: string) {
  const actionId = crypto.randomUUID();
  const animationId = faceSource(0).animationId;
  const placement = { offsetX: 5, offsetY: -10, scale: 0.8 };
  const definition = ProjectSchema.parse({
    ...project,
    characters: project.characters.map(character => character.id === characterId && character.mode === 'adaptive-parts'
      ? { ...character, faceBinding: { ...character.faceBinding, keepBase: true },
        actions: [{ id: actionId, name: '动作', animationId, placement }] } : character),
  });
  return {
    project: upsertCharacterActionEvent(definition, shotId, layerId, { actionId, startMs: 0, endMs: 500 }),
    actionId, animationId, placement,
  };
}

it('keeps baked action frames separate from expression and mouth images across playback paths', () => {
  const { project, shotId, layerId, characterId, angryExprId } = buildPhaseBProject();
  const { project: acting, actionId, animationId, placement } = withBakedAction(project, characterId, shotId, layerId);
  let edited = acting;
  edited = upsertMouthCueEventAtTime(edited, shotId, layerId, 'open', 42);
  edited = upsertExpressionEventAtTime(edited, shotId, layerId, angryExprId, 83);
  edited = upsertMouthCueEventAtTime(edited, shotId, layerId, 'rest', 250);
  const shot = edited.shots[0]!;
  const readyAssetIds = new Set(edited.assets.map(asset => asset.id));
  const animation = edited.animations.find(entry => entry.id === animationId)!;
  for (const time of [125, 300]) {
    const raw = evaluateShotAtTime(shot, time, edited);
    const base = raw.layers.find(layer => layer.id === layerId)!;
    expect(base.assetId).toBe(animation.frames[base.animationFrame!.frameOrdinal]!.assetId);
    for (const frame of [
      buildEditorTemporalCanvasModel({ project: edited, shot, currentTimeMs: time, readyAssetIds, previousVisuals: new Map() }).evaluatedShot,
      projectProductPreviewDialogue(edited, shot, raw),
      evaluateExportShotAtTime(edited, shot, time),
    ]) {
      expect(frame.layers.find(layer => layer.id === layerId)).toMatchObject({
        characterAction: { id: actionId, placement }, assetId: base.assetId, animationFrame: base.animationFrame,
        currentExpressionId: angryExprId, mouthOverrideAssetId: time === 125 ? MOUTH_OPEN_ASSET : null,
      });
    }
  }
  expect(evaluateExportShotAtTime(edited, shot, 500).layers.find(layer => layer.id === layerId)?.characterAction).toBeUndefined();
  expect(collectExportPreparationMedia(edited).map(entry => entry.asset.id)).toContain(PART_BODY_ASSET);
  expect(listShotRuntimeImageAssets(edited, shot).map(asset => asset.id)).toContain(PART_BODY_ASSET);
});

it.each([1, 2, 3])('projects recorded silence, ordinary and stressed speech on %i native mouths', count => {
  const { project, characterId, layerId } = buildPhaseBProject({ includeMouth: false });
  const part = crypto.randomUUID(), rest = crypto.randomUUID(), open = crypto.randomUUID(), wide = crypto.randomUUID();
  const target = { kind: 'mouth', partId: part };
  const voice = crypto.randomUUID(), closed = crypto.randomUUID(), fringe = crypto.randomUUID();
  const steps = '0000111122220000';
  const current = ProjectSchema.parse({ ...project,
    assets: [...project.assets, imageAsset(closed, '闭嘴', 100, 100), imageAsset(fringe, '前景', 200, 300)],
    characters: project.characters.map(c => c.id !== characterId || c.mode !== 'adaptive-parts' ? c :
      { ...c, faceBinding: { ...c.faceBinding, keepBase: true, replacePartIds: [part] },
        parts: [...c.parts, makeWholePart(part, '嘴', closed, 100, 100, 2, 0, -15),
          makeWholePart(crypto.randomUUID(), '前景', fringe, 200, 300, 3, 0, 0)],
        mouthPoseSet: { driveMode: 'mouth-poses', restPoseId: rest, analyzerMapping: { rest, closed: rest,
          open: count >= 2 ? open : rest, wide: count === 3 ? wide : rest, round: rest },
          poses: [rest, open, wide].slice(0, count).map((id, i) => ({ id, target, name: '嘴' + i,
            source: { kind: 'image', assetId: [closed, MOUTH_OPEN_ASSET, EXPR_SMILE_ASSET][i] } })) } }),
    shots: project.shots.map(s => ({ ...s, dialogues: [{ id: crypto.randomUUID(), characterId, speakerLayerId: layerId,
      voiceProfileId: project.characters.find(c => c.id === characterId)!.defaultVoiceProfileId, text: '快看', startMs: 0, endMs: 640, subtitleStyleId: s.defaultSubtitleStyleId,
      audioClipId: voice, speechSteps: { kind: 'recording', steps, sha256: 'b'.repeat(64) } }],
      audioClips: [{ id: voice, assetId: AUDIO_ASSET, name: '快看', startMs: 0, endMs: 640, role: 'dialogue' }] })),
  });
  const shot = current.shots[0]!;
  const inspect = (time: number) => {
    const frame = evaluateExportShotAtTime(current, shot, time);
    const layer = frame.layers.find(l => l.id === layerId)!;
    const preview = projectProductPreviewDialogue(current, shot, evaluateShotAtTime(shot, time, current));
    expect(layer.mouthPose).toEqual(preview.layers.find(l => l.id === layerId)?.mouthPose);
    const parts = resolveLayerVisualParts(current, shot, layer, time).parts;
    const mouth = parts.find(p => p.partId === layerId + ':' + part)!;
    expect(mouth.drawOrder).toBeLessThan(parts.at(-1)!.drawOrder);
    return { id: layer.mouthPose?.id, height: mouth.imageTransform!.d };
  };
  const [a, b, c, d] = [40, 200, 360, 520].map(inspect);
  expect([a!.id, b!.id, c!.id, d!.id]).toEqual([rest, count === 1 ? rest : open, count === 3 ? wide : count === 2 ? open : rest, rest]);
  if (count === 1) {
    expect(b!.height).toBeGreaterThan(a!.height);
    expect(c!.height).toBeGreaterThan(b!.height);
  }
  if (count >= 2) expect(collectExportPreparationMedia(current).some(m => m.asset.id === MOUTH_OPEN_ASSET)).toBe(true);
});
