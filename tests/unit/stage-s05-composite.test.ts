import { describe, expect, it } from 'vitest';
import {
  buildEditorStageRenderModel,
  evaluateShotAtTime,
  ProjectSchema,
  type Project,
} from '../../src/domain';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildStageRenderModel } from '../../src/shared/stage/render-model';
import { editorialClock } from '../../src/domain/selectors/editorialClock';
import { shotTakeOverrides } from '../../src/domain/services/RehearsalChanges';
import { evaluateFormalExportFrame } from '../../src/export-renderer/evaluateExportShotAtTime';
import { buildProject, IDS } from './domain/testProject';

const SECOND_LAYER_ID = '60000000-0000-4000-8000-000000000004';
const EXPRESSION_EVENT_ID = '90000000-0000-4000-8000-000000000004';
const HEAD_ID = '10000000-0000-4000-8000-000000000009';

function compositeProject(options: { head?: boolean } = {}): Project {
  const base = buildProject();
  const hasHead = options.head ?? false;
  const character = base.characters[0]!;
  const characterLayer = base.shots[0]!.layers.find(
    (layer) => layer.id === IDS.layerChar,
  )!;
  return ProjectSchema.parse({
    ...base,
    assets: hasHead
      ? [
          ...base.assets,
          {
            id: HEAD_ID,
            kind: 'image' as const,
            name: 'head',
            relativePath: 'assets/head.png',
            mimeType: 'image/png',
            width: 400,
            height: 600,
            usage: 'uncategorized' as const,
            keywords: [],
          },
        ]
      : base.assets,
    characters: [
      {
        ...character,
        mode: 'composite' as const,
        baseAssetId: IDS.assetChar2,
        expressions: [
          {
            id: IDS.expressionNormal,
            name: 'normal-face',
            assetId: IDS.assetChar2,
          },
          {
            id: IDS.expressionAngry,
            name: 'angry-face',
            assetId: IDS.assetChar,
          },
        ],
        defaultExpressionId: IDS.expressionNormal,
        bodyAssetId: IDS.assetChar,
        facePlacement: { offsetX: 120, offsetY: -40, scale: 0.5 },
        ...(hasHead
          ? {
              head: {
                assetId: HEAD_ID,
                placement: { offsetX: 18, offsetY: -380, scale: 0.7 },
                pivot: { x: 16, y: -300 },
              },
            }
          : {}),
      },
    ],
    shots: base.shots.map((shot) => ({
      ...shot,
      layers: [
        ...shot.layers.map((layer) =>
          layer.id === IDS.layerChar
            ? {
                ...layer,
                opacity: 0.5,
                source: {
                  kind: 'character' as const,
                  characterId: IDS.character,
                  expressionId: IDS.expressionNormal,
                },
              }
            : layer,
        ),
        {
          ...characterLayer,
          id: SECOND_LAYER_ID,
          name: 'second composite character',
          x: 900,
          zIndex: 3,
          opacity: 0.75,
          source: {
            kind: 'character' as const,
            characterId: IDS.character,
            expressionId: IDS.expressionNormal,
          },
        },
      ],
      timelineEvents: [
        {
          id: EXPRESSION_EVENT_ID,
          type: 'expression' as const,
          layerId: IDS.layerChar,
          startMs: 1_000,
          endMs: 1_000,
          expressionId: IDS.expressionAngry,
        },
      ],
    })),
  });
}

const assetUrls = {
  [IDS.assetBg]: 'blob:bg',
  [IDS.assetChar]: 'blob:body-or-angry-face',
  [IDS.assetChar2]: 'blob:normal-face',
  [HEAD_ID]: 'blob:head',
};

describe('BFM-S05 shared Stage composite Character model', () => {
  it('renders the body of the selected take in preview and export even when the original shares its layer ID', () => {
    const base = compositeProject();
    const actor = crypto.randomUUID(), voice = crypto.randomUUID();
    const take = crypto.randomUUID(), original = crypto.randomUUID(), sequence = crypto.randomUUID();
    const shot = { ...base.shots[0]!, backgroundLayerId: null,
      layers: base.shots[0]!.layers.filter(layer => layer.id === IDS.layerChar) };
    const alternate = { ...shot, layers: shot.layers.map(layer => ({ ...layer,
      source: { kind: 'character' as const, characterId: actor, expressionId: IDS.expressionNormal } })) };
    const project = ProjectSchema.parse({ ...base, shots: [shot],
      assets: [...base.assets, { ...base.assets[1]!, id: HEAD_ID, name: '接演造型', relativePath: 'new-body.png' }],
      characters: [...base.characters, { ...base.characters[0]!, id: actor, name: '接演', defaultVoiceProfileId: voice, bodyAssetId: HEAD_ID }],
      voiceProfiles: [...base.voiceProfiles, { ...base.voiceProfiles[0]!, id: voice, name: '接演配音', characterId: actor }],
      shotTakes: [{ shotId: shot.id, activeId: original, takes: [{ id: original, name: '原版', overrides: [] },
        { id: take, name: '接演', overrides: shotTakeOverrides(shot, alternate) }] }],
      activeEditorialSequenceId: sequence, editorialSequences: [{ id: sequence, name: '对照',
        occurrences: [take,original].map(takeId => ({ takeId, id: crypto.randomUUID(), shotId: shot.id, sourceInMs: 0, sourceOutMs: 900 })) }],
    });
    for (const span of editorialClock(project).spans) {
      const bodyId = span.index ? IDS.assetChar : HEAD_ID;
      const urls = { [bodyId]: 'blob:body', [IDS.assetChar2]: 'blob:face' };
      for (const frame of [evaluateShotAtTime(span.shot, 0, project),
        evaluateFormalExportFrame(project, span.shot, 0, [], undefined, undefined, undefined, span.occurrence!.id).evaluatedShot]) {
        const model = buildStageRenderModel(project, frame, urls);
        expect(model.layers[0]!.parts.find(part => part.slot === 'body')?.asset.id).toBe(bodyId);
      }
    }
  });

  it('keeps Body and Face under one logical Layer with stable part ids', () => {
    const project = compositeProject();
    const shot = project.shots[0]!;
    const atStart = buildStageRenderModel(
      project,
      evaluateShotAtTime(shot, 0, project),
      assetUrls,
    );
    const atExpression = buildStageRenderModel(
      project,
      evaluateShotAtTime(shot, 1_000, project),
      assetUrls,
    );
    const firstStart = atStart.layers.find(
      (layer) => layer.id === IDS.layerChar,
    )!;
    const firstExpression = atExpression.layers.find(
      (layer) => layer.id === IDS.layerChar,
    )!;
    const second = atStart.layers.find(
      (layer) => layer.id === SECOND_LAYER_ID,
    )!;

    expect(firstStart.visual?.kind).toBe('composite-character');
    expect(firstStart.parts.map((part) => [part.id, part.slot])).toEqual([
      [`${IDS.layerChar}:body`, 'body'],
      [`${IDS.layerChar}:face`, 'face'],
    ]);
    expect(firstExpression.parts[1]?.id).toBe(`${IDS.layerChar}:face`);
    expect(firstExpression.parts[1]?.asset.id).toBe(IDS.assetChar);
    expect(firstStart.parts[1]?.asset.id).toBe(IDS.assetChar2);
    expect(firstStart.render.opacity).toBe(0.5);
    expect(firstStart.parts.every((part) => part.render.opacity === 1)).toBe(
      true,
    );
    expect(second.parts.map((part) => part.id)).toEqual([
      `${SECOND_LAYER_ID}:body`,
      `${SECOND_LAYER_ID}:face`,
    ]);
    expect(second.parts[0]?.id).not.toBe(firstStart.parts[0]?.id);
  });

  it('maps Head and Face static transforms to center-based Stage geometry while Body stays unchanged', () => {
    const base = compositeProject({ head: true });
    const original = base.characters[0]!;
    if (original.mode !== 'composite' || !original.head) {
      throw new Error('Expected a headed composite Character.');
    }
    const project = ProjectSchema.parse({
      ...base,
      characters: [
        {
          ...original,
          facePlacement: {
            ...original.facePlacement,
            rotationDeg: 90,
            flipX: true,
          },
          head: {
            ...original.head,
            placement: {
              ...original.head.placement,
              rotationDeg: -12,
              flipX: true,
            },
          },
        },
      ],
    });
    const shot = project.shots[0]!;
    const evaluated = evaluateShotAtTime(shot, 750, project);
    const editor = buildEditorStageRenderModel(project, shot, evaluated);
    const stage = buildStageRenderModel(project, evaluated, assetUrls);
    const stageLayer = stage.layers.find((layer) => layer.id === IDS.layerChar)!;
    const editorLayer = editor.layers.find(
      (layer) => layer.layer.id === IDS.layerChar,
    )!;
    const body = stageLayer.parts.find((part) => part.slot === 'body')!;
    const head = stageLayer.parts.find((part) => part.slot === 'head')!;
    const face = stageLayer.parts.find((part) => part.slot === 'face')!;
    const bodyPart = stageLayer.visual?.parts.find(
      (part) => part.slot === 'body',
    );
    const facePart = stageLayer.visual?.parts.find(
      (part) => part.slot === 'face',
    );
    if (!bodyPart) throw new Error('Expected a mapped Body part.');
    if (!facePart) throw new Error('Expected a mapped Face part.');

    expect(body.render).toMatchObject({
      x: bodyPart.localRect.x,
      y: bodyPart.localRect.y,
      offsetX: 0,
      offsetY: 0,
      rotationDeg: 0,
      scaleX: 1,
      scaleY: 1,
    });
    expect(head.render).toMatchObject({
      x: head.render.x,
      y: head.render.y,
      offsetX: head.render.width / 2,
      offsetY: head.render.height / 2,
      rotationDeg: -12,
      scaleX: -1,
      scaleY: 1,
    });
    expect(face.render).toMatchObject({
      x: facePart.localRect.x + facePart.localRect.width / 2,
      y: facePart.localRect.y + facePart.localRect.height / 2,
      offsetX: facePart.localRect.width / 2,
      offsetY: facePart.localRect.height / 2,
      rotationDeg: 90,
      scaleX: -1,
      scaleY: 1,
    });
    expect(stageLayer.visual?.headGroup?.transform.rotationDeg).toBe(0);
    expect(stageLayer.visual?.parts.map(({ rotationDeg, flipX }) => ({
      rotationDeg,
      flipX,
    }))).toEqual(editorLayer.visual.parts.map(({ rotationDeg, flipX }) => ({
      rotationDeg,
      flipX,
    })));
    expect(stageLayer.visual?.headGroup).toEqual(editorLayer.visual.headGroup);
  });

  it('shares the Head Group and requested-time root pose across editor and Stage consumers', () => {
    const base = compositeProject({ head: true });
    const bodyPlacement = { offsetX: 64, offsetY: -36, scale: 0.62 };
    const project = ProjectSchema.parse({
      ...base,
      characters: base.characters.map((character) =>
        character.id === IDS.character
          ? { ...character, bodyPlacement }
          : character,
      ),
      shots: base.shots.map((shot) => ({
        ...shot,
        layers: shot.layers.map((layer) =>
          layer.id === IDS.layerChar
            ? {
                ...layer,
                scaleX: 1.25,
                scaleY: 0.8,
                flipX: true,
                rotationDeg: 12,
              }
            : layer,
        ),
        timelineEvents: [
          ...shot.timelineEvents,
          {
            id: '90000000-0000-4000-8000-000000000014',
            type: 'move' as const,
            layerId: IDS.layerChar,
            startMs: 0,
            endMs: 1_000,
            from: { x: 500, y: 600 },
            to: { x: 640, y: 720 },
            easing: 'linear' as const,
          },
        ],
      })),
    });
    const editorStore = new EditorProjectStore();
    editorStore.open('D:\\H03.pandastage', project);
    const projectSnapshot = editorStore.getSnapshot()!;
    const historySnapshot = editorStore.history.getSnapshot();
    const renderProject = projectSnapshot.project;
    const shot = renderProject.shots[0]!;
    const evaluated = evaluateShotAtTime(shot, 1_000, renderProject);
    const before = JSON.stringify(renderProject);
    const editor = buildEditorStageRenderModel(renderProject, shot, evaluated);
    const stage = buildStageRenderModel(renderProject, evaluated, assetUrls);
    const editorLayer = editor.layers.find(
      (layer) => layer.layer.id === IDS.layerChar,
    )!;
    const stageLayer = stage.layers.find((layer) => layer.id === IDS.layerChar)!;
    const evaluatedLayer = evaluated.layers.find(
      (layer) => layer.id === IDS.layerChar,
    )!;
    const body = editorLayer.visual.parts.find((part) => part.slot === 'body')!;
    const bodyAsset = renderProject.assets.find(
      (asset) => asset.id === IDS.assetChar,
    );
    if (!bodyAsset || bodyAsset.kind !== 'image') {
      throw new Error('Expected an image asset for the composite Body.');
    }

    expect(stage.timeMs).toBe(1_000);
    expect(stage.layers).toHaveLength(shot.layers.length);
    expect(stageLayer.parts.map((part) => [part.id, part.slot])).toEqual([
      [`${IDS.layerChar}:body`, 'body'],
      [`${IDS.layerChar}:head`, 'head'],
      [`${IDS.layerChar}:face`, 'face'],
    ]);
    expect(stageLayer.visual?.headGroup).toEqual(editorLayer.visual.headGroup);
    expect(stageLayer.visual?.headGroup?.partIds).toEqual([
      `${IDS.layerChar}:head`,
      `${IDS.layerChar}:face`,
    ]);
    expect(stageLayer.parts.map((part) => part.render.x)).toEqual(
      editorLayer.visual.parts.map((part) => part.localRect.x),
    );
    expect(stageLayer.parts.map((part) => part.render.y)).toEqual(
      editorLayer.visual.parts.map((part) => part.localRect.y),
    );
    expect(body.localRect).toEqual({
      x: bodyPlacement.offsetX - (bodyAsset.width! * bodyPlacement.scale) / 2,
      y: bodyPlacement.offsetY - (bodyAsset.height! * bodyPlacement.scale) / 2,
      width: bodyAsset.width! * bodyPlacement.scale,
      height: bodyAsset.height! * bodyPlacement.scale,
    });
    expect(stageLayer.parts[0]?.render).toMatchObject({
      x: body.localRect.x,
      y: body.localRect.y,
      width: body.localRect.width,
      height: body.localRect.height,
    });
    expect(stageLayer.render).toMatchObject({
      x: evaluatedLayer.x,
      y: evaluatedLayer.y,
      scaleX: -evaluatedLayer.scaleX,
      scaleY: evaluatedLayer.scaleY,
      rotationDeg: evaluatedLayer.rotationDeg,
      opacity: evaluatedLayer.opacity,
    });
    expect(stageLayer.parts.every((part) => part.render.opacity === 1)).toBe(
      true,
    );
    expect(stageLayer.visual?.ownerLayerId).toBe(IDS.layerChar);
    expect(stageLayer.parts.every((part) =>
      part.id.startsWith(`${IDS.layerChar}:`),
    )).toBe(true);
    expect(shot.layers.map((layer) => layer.id)).toEqual(
      base.shots[0]!.layers.map((layer) => layer.id),
    );
    expect(JSON.stringify(renderProject)).toBe(before);
    expect(editorStore.getSnapshot()).toBe(projectSnapshot);
    expect(editorStore.history.getSnapshot()).toBe(historySnapshot);
    expect(projectSnapshot).toMatchObject({ dirty: false, revision: 0 });
  });
});
