import { recordingVoiceProfileMatches, voiceProfileHash } from '../../src/domain/selectors/dialogueVoiceProfile';
import { lstatSync, realpathSync } from 'node:fs';
import { HashService } from '../../src/main/services/HashService';
import { AssetCanvasImageService } from '../../src/main/services/AssetCanvasImageService';
import { readDesktopPartSource } from '../../src/renderer/shell/desktopAutomationPartSource';
import { CharacterPartInstanceService } from '../../src/domain/services/CharacterPartInstanceService';
import { readImageSourceEvidence, readInstancePartSourceEvidence, recordPartSourceEvidence } from '../../src/domain/services/PartSourceEvidenceService';
import { createDesktopAutomationSeries } from '../../src/main/ipc/desktop-automation-series';
import { upsertCharacterActionEvent } from '../../src/domain/services/CharacterActionEventService';
import type { DesktopSeriesCommand } from '../../src/shared/desktop-automation-series-api';
import { applyCharacterActionEventSourceMapping, duplicateCharacterActionForInstance, resolveCharacterActionInstanceEdit, writeCharacterActionInstanceValues } from '../../src/domain/services/CharacterActionCopyService';
import { planCharacterBodyPose } from '../../src/domain/services/CharacterBodyPoseService';
import { setResourceLibraryCharacterMode } from '../../src/domain/services/ResourceLibraryCharacterSync';
import { ExportQueueStore } from '../../src/main/services/ExportQueueStore';
import { ExportPreparationService, readFrozenMediaBytes } from '../../src/main/services/ExportPreparationService';
import { AudioClipService } from '../../src/domain/services/AudioClipService';
import { captureBorrowedGaitRhythms } from '../../src/domain/services/CharacterGaitRhythm';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore, EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { commitCrossProjectResourceImport } from '../../src/renderer/features/assets/projectResourceImportFlow';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { bindEffectCue, followEffectCues, setFootContactMarker } from '../../src/domain/services/EffectCueService';
import { frameIndexForTimeMs, frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { evaluateAnimationTrackAtTime } from '../../src/domain/evaluate-animation-core';
import { runDesktopLibraryOperation, runLibraryOperation } from '../../src/main/ipc/resource-library-access';
import { createHash, randomUUID } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CharacterService,
  CharacterMotionService,
  DialogueService,
  LayerService,
  ShotService,
  PROJECT_FPS,
  PROJECT_HEIGHT,
  PROJECT_SCHEMA_VERSION,
  PROJECT_WIDTH,
  ProjectSchema,
  analyzeProjectResourceReuse,
  applyActionRecipe,
  collectProjectResourceClosure,
  createCharacterPartAnimationClip,
  evaluateFlaGraphicInstanceTransform,
  evaluateShotAtTime,
  findFlaGraphicStructureNodeAtPath,
  resolveLayerVisualParts,
  resizeShotDurationNonDestructive,
  upsertCharacterSkinEvent,
  type Character,
  type FlaGraphicDefinition,
  type Project,
} from '../../src/domain';
import { createShotFromSharedScene, extractSharedSceneFromShot, updateSharedSceneMember } from '../../src/domain/services/SharedSceneService';
import { applyRecurringPerformanceRule } from '../../src/domain/services/TimelineIntelligenceService';
import { BUILTIN_UNIVERSAL_MOTIONS } from '../../src/domain/universal-motion-library';
import { applyUniversalMotionRetarget } from '../../src/domain/services/UniversalMotionService';
import { editShotTake, preserveShotTakes } from '../../src/domain/services/ShotTakeService';
import { editShotApproval, shotApproval } from '../../src/domain/services/ShotFinalService';
import { scanAssetReferences } from '../../src/domain/validators/referenceScanner';
import { readDesktopActionSource } from '../../src/renderer/shell/desktopAutomationActionSource';
import { evaluateFormalExportFrame } from '../../src/export-renderer/evaluateExportShotAtTime';
import { ProjectResourceImportApplyResponseSchema } from '../../src/shared/project-resource-import-api';
import { buildStageRenderModel } from '../../src/shared/stage/render-model';
import { AssetImportFileSystemService } from '../../src/main/services/AssetImportFileSystemService';
import { ProjectFileSystemService } from '../../src/main/services/ProjectFileSystemService';
import { ProjectOperationCoordinator } from '../../src/main/services/ProjectOperationCoordinator';
import { LocalResourceLibraryService } from '../../src/main/services/LocalResourceLibraryService';
import { ProjectService, type ProjectServiceOptions } from '../../src/main/services/ProjectService';
import { AutosaveService } from '../../src/main/services/AutosaveService';
import { RecoveryService } from '../../src/main/services/RecoveryService';
import {
  ProjectResourceImportService,
  ProjectResourceImportServiceError,
  type ProjectResourceImportOperation,
} from '../../src/main/services/ProjectResourceImportService';

// Minimal valid 1x1 RGBA PNG buffer
const TINY_PNG_A = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
// Distinct valid 1x1 RGBA PNG buffer (blue pixel)
const TINY_PNG_B = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const TINY_SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="#0f0"/></svg>',
  'utf8',
);

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

const tempRoots: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function createSourceFixture(parentDir: string): Promise<{
  sourceRoot: string;
  sourceProject: Project;
  characterId: string;
  graphicId: string;
  bgAssetId: string;
  propAssetId: string;
}> {
  const sourceRoot = path.join(parentDir, 'source.pandastage');
  await mkdir(path.join(sourceRoot, 'assets'), { recursive: true });
  await writeFile(path.join(sourceRoot, 'assets', 'body.png'), TINY_PNG_A);
  await writeFile(path.join(sourceRoot, 'assets', 'frame-0.svg'), TINY_SVG);
  await writeFile(path.join(sourceRoot, 'assets', 'bg.png'), TINY_PNG_B);
  await writeFile(path.join(sourceRoot, 'assets', 'prop.png'), TINY_PNG_A);

  const graphicId = randomUUID();
  const bitmapAssetId = randomUUID();
  const frameSvgAssetId = randomUUID();
  const bgAssetId = randomUUID();
  const propAssetId = randomUUID();
  const characterId = randomUUID();
  const voiceProfileId = randomUUID();
  const partId = randomUUID();
  const exprId = randomUUID();
  const now = '2026-11-27T00:00:00.000Z';

  const graphicDef: FlaGraphicDefinition = {
    id: graphicId,
    name: 'HeroGraphic',
    kind: 'fla-graphic',
    durationMs: 1000 / 24,
    source: {
      basename: 'hero.fla',
      sha256: sha256(Buffer.from('hero.fla')),
      renderTargetId: 'symbol:Hero',
      targetKind: 'graphic-symbol',
      targetName: 'Hero',
      startFrameIndex: 0,
      endFrameIndex: 0,
      sourceFps: 24,
      canvas: { width: 100, height: 100 },
      anchor: { x: 0, y: 0 },
      documentCanvas: { width: 1920, height: 1080 },
    },
    frames: [
      {
        ordinal: 0,
        sourceFrameIndex: 0,
        assetId: frameSvgAssetId,
        sha256: sha256(TINY_SVG),
        sourceViewport: { x: 0, y: 0, width: 100, height: 100 },
        offset: { x: 0, y: 0 },
        startMs: 0,
        durationMs: 1000 / 24,
        createdBySequenceImport: false,
      },
    ],
    structure: {
      version: 1,
      frames: [
        {
          ordinal: 0,
          layers: [
            {
              name: 'Body',
              nodes: [
                {
                  type: 'bitmap',
                  id: 'node-body-bitmap',
                  sourceAddress: 'L0/F0/Body',
                  drawOrder: 0,
                  localTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
                  bitmapRef: 'body.png',
                  assetId: bitmapAssetId,
                },
              ],
            },
          ],
        },
      ],
    },
  };

  const character: Character = {
    id: characterId,
    name: '大侠熊猫',
    mode: 'adaptive-parts',
    defaultVoiceProfileId: voiceProfileId,
    defaultScale: 1,
    defaultFlipX: false,
    sourceRootTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
    parts: [
      {
        partId,
        source: {
          kind: 'source-instance',
          sourceId: 'src-part-body',
          sourcePoseFrame: 0,
          effectiveFrame: 0,
        },
        restTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
        drawOrder: 0,
        visible: true,
        displayName: '身体',
        visualSource: { kind: 'fla-graphic', animationId: graphicId },
      },
    ],
    expressions: [
      {
        id: exprId,
        name: '开心',
        visualSource: { kind: 'fla-graphic', animationId: graphicId, firstFrame: 0 },
      },
    ],
    defaultExpressionId: exprId,
  };

  const sourceProject = ProjectSchema.parse({
    schemaVersion: PROJECT_SCHEMA_VERSION,
    id: randomUUID(),
    name: 'Source Project A',
    width: PROJECT_WIDTH,
    height: PROJECT_HEIGHT,
    fps: PROJECT_FPS,
    assets: [
      {
        id: bitmapAssetId,
        name: 'BodyBitmap',
        kind: 'image',
        relativePath: 'assets/body.png',
        mimeType: 'image/png',
        width: 1,
        height: 1,
        usage: 'character',
        keywords: [],
        sha256: sha256(TINY_PNG_A),
      },
      {
        id: frameSvgAssetId,
        name: 'HeroFrame0',
        kind: 'image',
        relativePath: 'assets/frame-0.svg',
        mimeType: 'image/svg+xml',
        width: 100,
        height: 100,
        usage: 'character',
        keywords: [],
        sha256: sha256(TINY_SVG),
        flaGraphicFrame: { definitionId: graphicId, ordinal: 0 },
      },
      {
        id: bgAssetId,
        name: 'MountainBg',
        kind: 'image',
        relativePath: 'assets/bg.png',
        mimeType: 'image/png',
        width: 1,
        height: 1,
        usage: 'background',
        keywords: [],
        sha256: sha256(TINY_PNG_B),
      },
      {
        id: propAssetId,
        name: 'SwordProp',
        kind: 'image',
        relativePath: 'assets/prop.png',
        mimeType: 'image/png',
        width: 1,
        height: 1,
        usage: 'prop',
        keywords: [],
        sha256: sha256(TINY_PNG_A),
      },
    ],
    animations: [graphicDef],
    characters: [character],
    voiceProfiles: [
      {
        id: voiceProfileId,
        name: '大侠配音',
        characterId,
        locale: 'zh-CN',
        rate: 1,
        pitch: 0,
      },
    ],
    subtitleStyles: [
      {
        id: randomUUID(),
        name: 'Default',
        fontFamily: 'Microsoft YaHei',
        fontSize: 44,
        textColor: '#fffdf6',
        backgroundColor: '#0a141100',
        position: 'bottom',
        align: 'center',
        maxWidth: 1600,
      },
    ],
    shots: [],
    createdAt: now,
    updatedAt: now,
  });

  await writeFile(
    path.join(sourceRoot, 'project.json'),
    JSON.stringify(sourceProject, null, 2),
    'utf8',
  );

  return { sourceRoot, sourceProject, characterId, graphicId, bgAssetId, propAssetId };
}

describe('ProjectResourceImportService integration', () => {
  it('imports just a shared action onto different Part identities, rejecting incomplete maps and remapping conflicts', async () => {
    const source = await createSourceFixture(await makeTempDir('panda-action-source-'));
    const target = await createSourceFixture(await makeTempDir('panda-action-target-'));
    const owner = source.sourceProject.characters[0]!;
    const actor = target.sourceProject.characters[0]!;
    if (owner.mode !== 'adaptive-parts' || actor.mode !== 'adaptive-parts') throw new Error('Expected part characters');
    const sourcePart = owner.parts[0]!.partId;
    const targetPart = actor.parts[0]!.partId;
    expect(targetPart).not.toBe(sourcePart);
    const actionId = randomUUID(), sourceBone = randomUUID(), targetBone = randomUUID();
    const bone = (id: string, partId: string) => ({ id, name: '腕骨', partId, parentBoneId: null,
      restLocal: { x: 0, y: 0, rotationDeg: 0 }, length: 30 });
    owner.bones = [bone(sourceBone, sourcePart)];
    actor.bones = [bone(targetBone, targetPart)];
    const action = (id: string, partId: string, boneId: string) => ({ id, kind: 'layered' as const, name: 'Wave',
      tracks: [{ partId, property: 'transform.rotationDeg' as const,
        keys: [{ timeMs: 0, value: 0 }, { timeMs: 500, value: 20 }].map(key => ({ ...key, interpolationToNext: 'linear' as const })) }],
      boneTracks: [{ boneId, property: 'transform.rotationDeg' as const,
        keys: [{ timeMs: 0, value: 0 }, { timeMs: 500, value: 25 }].map(key => ({ ...key, interpolationToNext: 'linear' as const })) }] });
    owner.actions = [action(actionId, sourcePart, sourceBone), { ...action(randomUUID(), sourcePart, sourceBone), name: 'Other' }];
    actor.actions = [action(randomUUID(), targetPart, targetBone)];
    for (const item of [source, target]) {
      await writeFile(path.join(item.sourceRoot, 'project.json'), JSON.stringify(ProjectSchema.parse(item.sourceProject)));
    }
    const projectService = new ProjectService();
    const projectRoot = target.sourceRoot;
    const { project } = await projectService.openReadOnly(projectRoot);
    const importer = new ProjectResourceImportService({ projectService,
      getCurrentProjectSnapshot: () => ({ project, revision: 0, openInstanceId: 8 }) });
    const scope = { projectRoot, project, baseRevision: 0, openInstanceId: 8 };
    const catalog = await makeTempDir('panda-action-library-');
    const library = new LocalResourceLibraryService(projectService);
    const release = await library.publishResource({ libraryDirectory: catalog, sourceProjectRoot: source.sourceRoot,
      resource: { kind: 'character-action', id: actionId } });
    const selection = await runLibraryOperation({ library, resources: importer, readSnapshot: () => ({ ...scope, revision: 0 }) },
      catalog, { kind: 'select', entryId: release.entry.id }, scope);
    const chosen = selection.selection;
    if (!chosen?.ok || chosen.status !== 'selected') throw new Error('Expected a source token');
    expect(chosen.items).toHaveLength(1);
    expect(chosen.items).toContainEqual(expect.objectContaining({ kind: 'character-action', id: actionId, requiredPartIds: [sourcePart], requiredBoneIds: [sourceBone] }));
    const request = (partMap: Record<string, string>, boneMap?: Record<string, string>) => ({ ...scope, sourceToken: chosen.sourceToken,
      resources: [{ kind: 'character-action' as const, id: actionId, actionTarget: { characterId: actor.id, partMap, boneMap } }] });
    expect(importer.previewImport(request({}))).toMatchObject({ issues: [expect.any(String)] });
    expect(importer.previewImport(request({ [sourcePart]: targetPart }))).toMatchObject({ issues: [expect.stringContaining('骨骼')] });
    const input = request({ [sourcePart]: targetPart }, { [sourceBone]: targetBone });
    expect(importer.previewImport(input)).toMatchObject({ issues: [], newFileCount: 0, actionPlans: [{ name: 'Wave (2)' }] });
    const result = await importer.importResources(input);
    const copied = result.importedActions![0]!;
    expect(copied.actionId).not.toBe(actionId);
    const reopened = (await projectService.openReadOnly(projectRoot)).project;
    expect(reopened.characters).toHaveLength(1);
    expect(reopened.characters[0]!.actions![1]).toMatchObject({ ...action(copied.actionId, targetPart, targetBone), name: 'Wave (2)' });
    expect(reopened.assets).toEqual(project.assets);
  });

  it.each(['channel', 'pivot', 'crossfade', 'neutral'] as const)('ties approval to the effective overlap (%s)', async (kind) => {
    const work = await createSourceFixture(await makeTempDir('panda-mix-scene-'));
    const actor = work.sourceProject.characters[0]!;
    if (actor.mode !== 'adaptive-parts') throw new Error('Expected a Parts character.');
    const part = actor.parts[0]!.partId;
    const body = work.sourceProject.assets.find(asset => asset.name === 'BodyBitmap')!;
    actor.parts[0] = { ...actor.parts[0]!, visualSource: { kind: 'image', assetId: body.id,
      imageMapping: { sourceWidth: 1, sourceHeight: 1, crop: { x: 0, y: 0, width: 1, height: 1 }, exportScale: 1 } } };
    actor.expressions = undefined;
    actor.defaultExpressionId = undefined;
    const actionA = randomUUID(), actionB = randomUUID(), disjoint = randomUUID();
    const disjointPart = randomUUID(), disjointAction = randomUUID();
    actor.parts.push({ ...actor.parts[0]!, partId: disjointPart, drawOrder: 1, displayName: '无关道具', source: { kind: 'source-instance', sourceId: 'unrelated-prop', sourcePoseFrame: 0, effectiveFrame: 0 } });
    actor.actions = [{
      id: actionA, name: '原演法', kind: 'layered',
      partPivotOffsets: kind === 'neutral' ? [{ partId: part, offset: { x: 100, y: 0 } }] : undefined,
      tracks: [{ partId: part, property: 'transform.rotationDeg',
        keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' }, { timeMs: 500, value: 30, interpolationToNext: 'linear' }] }],
    }, {
      id: actionB, name: '叠加', kind: 'layered',
      tracks: [{ partId: part, property: kind === 'channel' ? 'transform.rotationDeg' : 'transform.scaleX',
        keys: [0, 250].map(timeMs => ({ timeMs, value: kind === 'channel' ? 90 : 1, interpolationToNext: 'linear' })) }],
    }, {
      id: disjoint, name: '另一通道', kind: 'layered',
      tracks: [{ partId: part, property: 'transform.offsetX',
        keys: [{ timeMs: 0, value: 20, interpolationToNext: 'linear' }, { timeMs: 250, value: 20, interpolationToNext: 'linear' }] }],
    }, {
      id: disjointAction, name: '无关部件', kind: 'layered',
      tracks: [{ partId: kind === 'crossfade' ? part : disjointPart, property: 'transform.scaleX',
        keys: [0, 250].map(timeMs => ({ timeMs, value: 1, interpolationToNext: 'linear' })) }],
    }];
    const shotProject = new ShotService().create(work.sourceProject, { name: '落脚', durationMs: 1000 });
    const shotId = shotProject.shots[0]!.id;
    const first = new LayerService().createFromAdaptiveCharacter(shotProject, shotId, actor.id, { x: 300, y: 300 }).project;
    const layerId = first.shots[0]!.layers[0]!.id;
    const project = new LayerService().createFromAdaptiveCharacter(first, shotId, actor.id, { x: 600, y: 300 }).project;
    const otherLayer = project.shots[0]!.layers.find(layer => layer.id !== layerId)!.id;
    const original = upsertCharacterActionEvent(project, shotId, layerId, { actionId: actionA, startMs: 0, endMs: 500,
      blend: kind === 'neutral' ? { fadeInMs: 100 } : undefined });
    const event = original.shots[0]!.timelineEvents.find(item => item.type === 'character-action')!;
    const selection = { shotId, layerId, eventId: event.id, startMs: kind === 'neutral' ? 0 : 100, endMs: 300 };
    const projects = new ProjectService();
    const file = path.join(work.sourceRoot, 'project.json');
    await writeFile(file, JSON.stringify(original));
    const series = createDesktopAutomationSeries({ userData: await makeTempDir('panda-mix-app-') });
    type Command = DesktopSeriesCommand extends infer C ? C extends DesktopSeriesCommand ? Omit<C, 'name' | 'seriesId'> : never : never;
    const run = (command: Command) => series({ name: 'series.continuity', seriesId: 'muse-mix', ...command });
    const call = async (command: Command) => {
      const result = await run(command);
      if (!result.ok) throw new Error(result.message);
      return result.data;
    };
    await call({ action: 'link-episode', episode: { episodeId: 'e1', projectId: original.id,
      projectRoot: work.sourceRoot, label: '一集', productionOrder: 0, story: { start: 0, end: 1000 } } });
    const resource = { id: 'heel', episodeId: 'e1', resourceId: actionA, kind: 'character-action' as const,
      status: 'unused-candidate' as const, recordedBy: 'Director', suitability: '先抬跟', selection };
    await call({ action: 'save-resource', resource });
    const review = () => call({ action: 'review-performance', resourceRecordId: 'heel' });
    const recommendations = () => call({ action: 'query', episodeId: 'e1', recommendResources: true });
    const reviewed = await review();
    const approval = (note: string, token = reviewed) => run({ action: 'approve-resource', resourceRecordId: 'heel',
      expectedDefinitionHash: token.definitionHash as string, expectedPerformanceHash: token.performanceHash as string,
      approval: { director: 'Director', scope: { kind: 'series' }, note,
        performance: { ...selection, usage: 'example', reasonAuthor: 'Director', conditions: '普通戏' } } });
    expect(await approval('原认可')).toMatchObject({ ok: true });

    const apply = (base: Project, actionId: string, target: string, startMs: number, endMs: number,
      mask?: { properties: Array<'transform.offsetX'> }) =>
      upsertCharacterActionEvent(base, shotId, target, { actionId, startMs, endMs, blend: { priority: 5, mask } });
    let unchanged = apply(original, actionB, otherLayer, 125, 375);
    unchanged = apply(unchanged, actionB, layerId, 500, 750);
    unchanged = apply(unchanged, disjoint, layerId, 125, 375);
    unchanged = apply(unchanged, actionB, layerId, 100, 400, { properties: ['transform.offsetX'] });
    await projects.save(work.sourceRoot, unchanged);
    expect((await review()).performanceHash).toBe(reviewed.performanceHash);
    expect(await recommendations()).toMatchObject({ recommendations: [{ resourceRecordId: 'heel' }] });

    const visiblePose = async (timeMs = 250) => {
      const saved = (await projects.openReadOnly(work.sourceRoot)).project;
      const shot = saved.shots[0]!;
      const layer = evaluateShotAtTime(shot, timeMs, saved).layers.find(item => item.id === layerId)!;
      const matrix = resolveLayerVisualParts(saved, shot, layer, timeMs).parts[0]!.imageTransform!;
      return { rotation: Math.atan2(matrix.b, matrix.a) * 180 / Math.PI, position: [matrix.tx, matrix.ty] };
    };
    const withPivot = (base: Project, x: number): Project => ({
      ...base, characters: base.characters.map(character => character.id !== actor.id || character.mode !== 'adaptive-parts' ? character : {
        ...character, actions: character.actions?.map(action => action.id !== actionB || !('kind' in action) ? action :
          { ...action, partPivotOffsets: [{ partId: part, offset: { x, y: 0 } }] }),
      }),
    });

    if (kind === 'neutral') {
      // At the first instant of A's fade its authored pivot is inactive.
      const before = await visiblePose(0);
      for (const start of [125, 0]) {
        await projects.save(work.sourceRoot, apply(original, actionB, layerId, start, start + 250));
        expect(await visiblePose(0)).toEqual(before);
        expect((await review()).performanceHash).toBe(reviewed.performanceHash);
        expect(await recommendations()).toMatchObject({ recommendations: [{ resourceRecordId: 'heel' }] });
      }
      expect(await approval('中性缩放不改变演法')).toMatchObject({ ok: true });
      return;
    }
    if (kind === 'crossfade') {
      // The upper overrides expose the lower pivot only between the 24 fps
      // probes at 125 and 166 ms. A 60 fps export samples 150 ms.
      let blend = apply(original, actionB, layerId, 0, 300);
      for (const fade of [{ fadeInMs: 300, fadeInCurve: { interpolation: 'ease-in' } },
        { fadeOutMs: 300, fadeOutCurve: { interpolation: 'ease-in' } }] as const) {
        blend = upsertCharacterActionEvent(blend, shotId, layerId, {
          actionId: disjointAction, startMs: 0, endMs: 300, blend: { priority: 10, ...fade },
        });
      }
      blend = upsertCharacterActionEvent(blend, shotId, layerId, {
        actionId: disjointAction, startMs: 0, endMs: 300, weight: 0.495, blend: { priority: 10 },
      });
      await projects.save(work.sourceRoot, blend);
      expect((await review()).performanceHash).toBe(reviewed.performanceHash);
      const before = await visiblePose(150);
      await projects.save(work.sourceRoot, withPivot(blend, 100));
      expect((await visiblePose(150)).position).not.toEqual(before.position);
      expect((await review()).performanceHash).not.toBe(reviewed.performanceHash);
      expect(await recommendations()).toMatchObject({ recommendations: [] });
      expect(await approval('短时改变后拒绝旧凭证')).toMatchObject({ ok: false });
      return;
    }
    const before = await visiblePose();
    expect(before.rotation).toBeCloseTo(15);
    if (kind === 'pivot') {
      // A neutral scaling contributor alone neither moves the Part nor ages the approval.
      const neutral = apply(unchanged, actionB, layerId, 125, 375);
      await projects.save(work.sourceRoot, neutral);
      expect(await visiblePose()).toEqual(before);
      expect((await review()).performanceHash).toBe(reviewed.performanceHash);
      expect(await recommendations()).toMatchObject({ recommendations: [{ resourceRecordId: 'heel' }] });

      await projects.save(work.sourceRoot, withPivot(unchanged, 100));
      expect(await visiblePose()).toEqual(before); // Another layer, outside scope, or excluded by the mask.
      expect((await review()).performanceHash).toBe(reviewed.performanceHash);
      await projects.save(work.sourceRoot, withPivot(neutral, 0));
      expect((await review()).performanceHash).toBe(reviewed.performanceHash);
      await projects.save(work.sourceRoot, withPivot(neutral, 100));
      const after = await visiblePose();
      expect(after.rotation).toBeCloseTo(15);
      expect(after.position).not.toEqual(before.position);
    } else {
      await projects.save(work.sourceRoot, apply(unchanged, actionB, layerId, 125, 375));
      expect((await visiblePose()).rotation).toBeCloseTo(90);
    }
    expect((await review()).performanceHash).not.toBe(reviewed.performanceHash);
    expect(await recommendations()).toMatchObject({ recommendations: [] });
    expect(await approval('不应被旧凭证覆盖')).toMatchObject({ ok: false });
    const staleApproval = await call({ action: 'query', resourceRecordId: 'heel' });
    expect(staleApproval).toMatchObject({
      resources: [{ scopedApprovals: [{ performanceHash: reviewed.performanceHash }] }],
    });
    expect(JSON.stringify(staleApproval)).not.toContain('原认可');
    await call({ action: 'save-resource', resource });
    expect(await approval('新演法', await review())).toMatchObject({ ok: true });
    expect(await recommendations()).toMatchObject({ recommendations: [{ approval: { note: '新演法' } }] });
    const replacedApproval = await call({ action: 'query', resourceRecordId: 'heel' });
    expect(replacedApproval).toMatchObject({
      resources: [{ approvalHistory: [{ outcome: 'source-replaced', performanceHash: reviewed.performanceHash }] }],
    });
    expect(JSON.stringify(replacedApproval)).not.toContain('原认可');
    if (kind === 'pivot') {
      const saved = (await projects.openReadOnly(work.sourceRoot)).project;
      const overlap = saved.shots[0]!.timelineEvents.find(item => item.type === 'character-action'
        && item.layerId === layerId && item.actionId === actionB && item.startMs === 125)!;
      const faded = upsertCharacterActionEvent(saved, shotId, layerId, {
        eventId: overlap.id, actionId: actionB, startMs: 125, endMs: 375, blend: { priority: 5, fadeInMs: 167 },
      });
      await projects.save(work.sourceRoot, faded);
      await call({ action: 'save-resource', resource });
      const fadeReview = await review();
      expect(await approval('带淡入的轴心', fadeReview)).toMatchObject({ ok: true });
      const fadePose = await visiblePose();
      await projects.save(work.sourceRoot, apply(faded, disjointAction, layerId, 150, 375));
      expect(await visiblePose()).toEqual(fadePose);
      expect((await review()).performanceHash).toBe(fadeReview.performanceHash);
      expect(await recommendations()).toMatchObject({ recommendations: [{ approval: { note: '带淡入的轴心' } }] });
      expect(await approval('无关部件不应撤销旧凭证', fadeReview)).toMatchObject({ ok: true });
    }
  });

  it('borrows motion only across works without carrying story names in the action or landing labels', async () => {
    const src = await createSourceFixture(await makeTempDir('arsenal-source-'));
    const dst = await createSourceFixture(await makeTempDir('arsenal-cast-'));
    const actor = src.sourceProject.characters[0]!, receiver = dst.sourceProject.characters[0]!;
    if (actor.mode !== 'adaptive-parts' || receiver.mode !== 'adaptive-parts') throw Error('Expected editable Parts');
    const from = actor.parts[0]!.partId, to = receiver.parts[0]!.partId, actionId = randomUUID();
    const bakedId = randomUUID();
    actor.name = '密使甲';
    actor.actions = [{ id: actionId, name: '隐藏身份 · 找到密信', kind: 'layered', tracks: [{
      partId: from, property: 'transform.rotationDeg',
      keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' }, { timeMs: 250, value: 35, interpolationToNext: 'linear' }],
    }] }, { id: bakedId, name: '原片', animationId: src.graphicId, placement: { offsetX: 0, offsetY: 0, scale: 1 } }];
    const draft = new ShotService().create(src.sourceProject, { name: '泄露密令', durationMs: 1000 });
    const shotId = draft.shots[0]!.id;
    const placed = new LayerService().createFromAdaptiveCharacter(draft, shotId, actor.id, { x: 450, y: 300 });
    const layerId = placed.layer.id;
    const withEvent = upsertCharacterActionEvent(placed.project, shotId, layerId, { actionId, startMs: 0, endMs: 250 });
    const withBeat = setFootContactMarker(withEvent, shotId, { layerId, side: 'left', occurrence: 1,
      phase: 'landing', origin: 'manual', source: { version: actionId, fps: 24, frame: 6 },
      frame: 6, range: { first: 0, last: 6 } }).project;
    expect(captureBorrowedGaitRhythms(withBeat, actor.id, actionId)[0]?.label).toContain('泄露密令');
    await writeFile(path.join(src.sourceRoot, 'project.json'), JSON.stringify(ProjectSchema.parse(withBeat)));
    const scope = { projectRoot: dst.sourceRoot, project: dst.sourceProject, baseRevision: 0, openInstanceId: 2 };
    const importer = new ProjectResourceImportService({ projectService: new ProjectService(),
      getCurrentProjectSnapshot: () => ({ project: scope.project, revision: 0, openInstanceId: 2 }) });
    const chosen = await importer.selectSourceProject(scope, src.sourceRoot, true);
    if (!chosen.ok || chosen.status !== 'selected') throw Error('Expected selectable source');
    const selection = { kind: 'character-action' as const, id: actionId, actionTarget: { characterId: receiver.id, partMap: { [from]: to } } };
    const normal = { ...scope, sourceToken: chosen.sourceToken, resources: [selection] };
    const baked = { ...selection, id: bakedId, actionTarget: { characterId: receiver.id, partMap: {} } };
    expect(importer.previewImport({ ...normal, resources: [baked] })).toMatchObject({ issues: [] });
    expect(importer.previewImport({ ...normal, resources: [{ ...baked, motionOnly: true }] }))
      .toMatchObject({ assetCount: 0, issues: [expect.stringContaining('原画')] });
    expect(importer.previewImport(normal)).toMatchObject({ actionPlans: [{ name: '隐藏身份 · 找到密信' }] });
    const command = { ...normal, resources: [{ ...selection, motionOnly: true }] };
    expect(importer.previewImport(command)).toMatchObject({ actionPlans: [{ name: '借入动作' }] });
    const imported = await importer.importResources(command);
    expect(imported.project.assets).toEqual(dst.sourceProject.assets);
    expect(imported.project.animations).toEqual(dst.sourceProject.animations);
    expect(imported.project.shots).toEqual(dst.sourceProject.shots);
    const action = imported.project.characters[0]!.actions![0]!;
    expect(action).toMatchObject({ name: '借入动作', kind: 'layered', tracks: [{ partId: to, keys: [{ value: 0 }, { value: 35 }] }],
      borrowedAction: { sourceActionId: actionId, gaitRhythms: [{ label: '落脚节奏 · 1 步', landings: [{ frame: 6 }] }] } });
    expect(JSON.stringify(imported.project)).not.toMatch(/密使甲|泄露密令|隐藏身份|找到密信/u);
    const { buildProjectResourceImportPreview } = await import('../../src/domain/services/ProjectResourceImportPlanner');
    action.name = '本地改过的动作';
    const repeat = buildProjectResourceImportPreview(ProjectSchema.parse(withBeat), imported.project, command.resources);
    expect(repeat.actionPlans).toMatchObject([{ name: '本地改过的动作', reusedActionId: action.id }]);
  });

  it('resumes a single borrowed action by saved ID and records only a real placement', async () => {
    const source = await createSourceFixture(await makeTempDir('panda-borrow-source-'));
    const target = await createSourceFixture(await makeTempDir('panda-borrow-target-'));
    const sourceActor = source.sourceProject.characters[0]!;
    const targetActor = target.sourceProject.characters[0]!;
    if (sourceActor.mode !== 'adaptive-parts' || targetActor.mode !== 'adaptive-parts') throw new Error('Expected part characters');
    const sourcePart = sourceActor.parts[0]!.partId, targetPart = targetActor.parts[0]!.partId;
    const actionId = randomUUID();
    const retainedAsset = source.sourceProject.assets.find(asset => asset.name === 'BodyBitmap')!;
    sourceActor.parts[0] = { ...sourceActor.parts[0]!, visualSource: { kind: 'image', assetId: retainedAsset.id,
      imageMapping: { sourceWidth: 1, sourceHeight: 1, crop: { x: 0, y: 0, width: 1, height: 1 }, exportScale: 1 } } };
    sourceActor.expressions = undefined;
    sourceActor.defaultExpressionId = undefined;
    sourceActor.actions = [{
      id: actionId, name: '抬跟', kind: 'layered',
      tracks: [{ partId: sourcePart, property: 'transform.rotationDeg',
        keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' }, { timeMs: 500, value: 45, interpolationToNext: 'linear' }] }],
    }];
    for (const item of [source, target]) {
      const draft = new ShotService().create(item.sourceProject, { name: '落脚', durationMs: 1000 });
      item.sourceProject = new LayerService().createFromAdaptiveCharacter(draft, draft.shots[0]!.id,
        item.sourceProject.characters[0]!.id, { x: 400, y: 300 }).project;
      await writeFile(path.join(item.sourceRoot, 'project.json'), JSON.stringify(ProjectSchema.parse(item.sourceProject)));
    }
    const projects = new ProjectService(), userData = await makeTempDir('panda-borrow-app-');
    let series = createDesktopAutomationSeries({ userData });
    type Command = DesktopSeriesCommand extends infer C ? C extends DesktopSeriesCommand ? Omit<C, 'name' | 'seriesId'> : never : never;
    const call = async (command: Command) => {
      const result = await series({ name: 'series.continuity', seriesId: 'muse', ...command });
      if (!result.ok) throw new Error(result.message);
      return result.data;
    };
    for (const [index, work] of [source, target].entries()) {
      await call({ action: 'link-episode', episode: { episodeId: 'episode-' + index, projectId: work.sourceProject.id,
        projectRoot: work.sourceRoot, label: 'Episode ' + index, productionOrder: index,
        story: { start: index * 1000, end: (index + 1) * 1000 } } });
    }
    const sourceShot = source.sourceProject.shots[0]!;
    const resource = { id: 'heel', episodeId: 'episode-0', resourceId: actionId, kind: 'character-action' as const,
      status: 'unused-candidate' as const, recordedBy: 'Director', suitability: '先抬跟' };
    const sourceLayerId = sourceShot.layers[0]!.id;
    const withUse = upsertCharacterActionEvent(source.sourceProject, sourceShot.id, sourceLayerId,
      { actionId, startMs: 0, endMs: 500 });
    const occurrence = withUse.shots[0]!.timelineEvents.find(item => item.type === 'character-action')!;
    await projects.save(source.sourceRoot, withUse);
    const selection = { shotId: sourceShot.id, layerId: sourceLayerId, eventId: occurrence.id, startMs: 0, endMs: 500 };
    await call({ action: 'save-resource', sourceLocation: { shotId: sourceShot.id, timeMs: 0 }, resource: { ...resource, selection } });
    const review = () => call({ action: 'review-performance', resourceRecordId: 'heel' });
    const reviewed = await review();
    const recommend = () => call({ action: 'query', episodeId: 'episode-0', recommendResources: true });
    const approve = () => series({ name: 'series.continuity', seriesId: 'muse', action: 'approve-resource', resourceRecordId: 'heel',
      expectedDefinitionHash: reviewed.definitionHash as string, expectedPerformanceHash: reviewed.performanceHash as string,
      approval: { director: 'Director', scope: { kind: 'series' }, note: '先抬跟',
        performance: { ...selection, usage: 'example', reasonAuthor: 'Director', conditions: '普通戏' } } });
    expect(await approve()).toMatchObject({ ok: true });
    expect(await recommend()).toMatchObject({ recommendations: [{ resourceRecordId: 'heel' }] });
    const oldAppearance = (await projects.openReadOnly(source.sourceRoot)).project;
    const changeTexture = async (assetId: string, bytes: Buffer) => {
      const asset = oldAppearance.assets.find(item => item.id === assetId)!;
      const filename = path.join(source.sourceRoot, asset.relativePath);
      const original = await readFile(filename);
      await writeFile(filename, bytes);
      await projects.save(source.sourceRoot, { ...oldAppearance, assets: oldAppearance.assets.map(item =>
        item.id === assetId ? { ...item, sha256: sha256(bytes) } : item) });
      return () => writeFile(filename, original);
    };
    const restoreProp = await changeTexture(source.propAssetId, TINY_PNG_B);
    expect((await review()).performanceHash).toBe(reviewed.performanceHash);
    await restoreProp();
    const restorePart = await changeTexture(retainedAsset.id, TINY_PNG_B);
    expect((await review()).performanceHash).not.toBe(reviewed.performanceHash);
    expect(await recommend()).toMatchObject({ recommendations: [] });
    expect(await approve()).toMatchObject({ ok: false });
    expect(await call({ action: 'query', resourceRecordId: 'heel' })).toMatchObject({
      resources: [{ scopedApprovals: [{ performanceHash: reviewed.performanceHash }] }],
    });
    await call({ action: 'save-resource', resource: { ...resource, selection } });
    expect(await call({ action: 'query', resourceRecordId: 'heel' })).toMatchObject({
      resources: [{ approvalHistory: [{ performanceHash: reviewed.performanceHash, outcome: 'source-replaced' }] }],
    });
    await restorePart();
    const skinId = randomUUID();
    const sourcePartVisual = sourceActor.parts[0]!.visualSource;
    if (sourcePartVisual?.kind !== 'image') throw new Error('Expected a visible bitmap Part.');
    const skinProject = ProjectSchema.parse({ ...oldAppearance, characters: oldAppearance.characters.map(actor =>
      actor.id === sourceActor.id ? { ...actor, skins: [{ id: skinId, name: '换装',
        partImages: { [sourcePart]: { ...sourcePartVisual, assetId: source.bgAssetId } } }] } : actor) });
    const skinAt = (timeMs: number) => upsertCharacterSkinEvent(skinProject, selection.shotId, selection.layerId, timeMs, skinId).project;
    const timed = skinAt(125);
    await projects.save(source.sourceRoot, timed);
    const timingReview = await review();
    expect(await series({ name: 'series.continuity', seriesId: 'muse', action: 'approve-resource', resourceRecordId: 'heel',
      expectedDefinitionHash: timingReview.definitionHash as string, expectedPerformanceHash: timingReview.performanceHash as string,
      approval: { director: 'Director', scope: { kind: 'series' }, note: '提前换装',
        performance: { ...selection, usage: 'example', reasonAuthor: 'Director', conditions: '普通戏' } } })).toMatchObject({ ok: true });
    const afterReviewRange = upsertCharacterSkinEvent(timed, selection.shotId, selection.layerId, 625, null).project;
    await projects.save(source.sourceRoot, afterReviewRange);
    expect((await review()).performanceHash).toBe(timingReview.performanceHash);
    await projects.save(source.sourceRoot, skinAt(250));
    expect((await review()).performanceHash).not.toBe(timingReview.performanceHash);
    expect(await recommend()).toMatchObject({ recommendations: [] });
    await projects.save(source.sourceRoot, oldAppearance);
    await call({ action: 'save-resource', resource: { ...resource, selection } });
    const locate = () => call({ action: 'locate-resource', resourceRecordId: 'heel',
      target: { episodeId: 'episode-1', characterId: targetActor.id } });
    // Restoring the saved source does not restore an approval invalidated by an
    // intervening edit. Reapprove the exact restored occurrence before borrowing.
    expect(await locate()).toEqual({ evidenceStatus: 'not-approved' });
    const restoredReview = await review();
    expect(restoredReview.performanceHash).toBe(reviewed.performanceHash);
    expect(await series({ name: 'series.continuity', seriesId: 'muse', action: 'approve-resource', resourceRecordId: 'heel',
      expectedDefinitionHash: restoredReview.definitionHash as string, expectedPerformanceHash: restoredReview.performanceHash as string,
      approval: { director: 'Director', scope: { kind: 'series' }, note: '重核原演法',
        performance: { ...selection, usage: 'example', reasonAuthor: 'Director', conditions: '普通戏' } } })).toMatchObject({ ok: true });
    expect(await locate()).toMatchObject({ evidenceStatus: 'verified', target: { status: 'not-imported' } });
    const projectRoot = target.sourceRoot;
    const { project } = await projects.openReadOnly(projectRoot);
    const scope = { projectRoot, project, baseRevision: 0, openInstanceId: 8 };
    const importer = new ProjectResourceImportService({ projectService: projects,
      getCurrentProjectSnapshot: () => ({ project, revision: 0, openInstanceId: 8 }) });
    const chosen = await importer.selectSourceProject(scope, source.sourceRoot, true);
    if (!chosen.ok || chosen.status !== 'selected') throw new Error('Expected source selection');
    const imported = await importer.importResources({ ...scope, sourceToken: chosen.sourceToken,
      resources: [{ kind: 'character-action', id: actionId,
        actionTarget: { characterId: targetActor.id, partMap: { [sourcePart]: targetPart } } }] });
    const targetId = imported.importedActions![0]!.actionId;
    series = createDesktopAutomationSeries({ userData });
    expect(await locate()).toMatchObject({ target: { status: 'imported-not-placed',
      actions: [{ actionId: targetId, characterId: targetActor.id, adaptation: 'as-imported', placements: [] }] } });
    const importedProject = (await projects.openReadOnly(projectRoot)).project;
    const shot = importedProject.shots[0]!;
    const layer = shot.layers.find(item => item.source.kind === 'character' && item.source.characterId === targetActor.id)!;
    const placed = upsertCharacterActionEvent(importedProject, shot.id, layer.id, { actionId: targetId, startMs: 0, endMs: 500 });
    const event = placed.shots[0]!.timelineEvents.find(item => item.type === 'character-action' && item.actionId === targetId)!;
    const use = { episodeId: 'episode-1', shotId: shot.id, layerId: layer.id, eventId: event.id };
    const settings = { playbackRate: 2, reverse: true, sourceStartMs: 42, sourceEndMs: 500, sourceEndBehavior: 'release' as const };
    await projects.save(projectRoot, applyCharacterActionEventSourceMapping(placed, use, settings));
    const playback = { basis: 'authored', ...settings, loop: false };
    expect(await locate()).toMatchObject({ target: { status: 'placed',
      actions: [{ actionId: targetId, placements: [{ shotId: shot.id, layerId: layer.id, eventId: event.id, playback }] }] } });
    // Updating the present-day location cannot retroactively relabel the imported version.
    await call({ action: 'save-resource', sourceLocation: { shotId: sourceShot.id, timeMs: 250 }, resource });
    const recorded = await call({ action: 'record-resource-use', resourceRecordId: 'heel', use });
    expect(recorded).toMatchObject({
      status: 'recorded', use: { actionId: targetId, characterId: targetActor.id, adaptation: 'as-imported', sourceActionId: actionId, playback },
    });
    expect(recorded.use).not.toHaveProperty('sourceLocation');
    expect(await call({ action: 'record-resource-use', resourceRecordId: 'heel', use })).toMatchObject({ status: 'already-recorded' });
    expect(await call({ action: 'query', resourceRecordId: 'heel' })).toMatchObject({
      resources: [{ id: 'heel', status: 'director-approved', useStatus: 'recorded-from-native', actualUses: [{ actionId: targetId, evidenceStatus: 'verified', playback }] }],
    });

    const reloaded = (await projects.openReadOnly(projectRoot)).project;
    const retryScope = { ...scope, project: reloaded, baseRevision: 1 };
    const retry = new ProjectResourceImportService({ projectService: projects,
      getCurrentProjectSnapshot: () => ({ project: reloaded, revision: 1, openInstanceId: 8 }) });
    const secondSource = await retry.selectSourceProject(retryScope, source.sourceRoot, true);
    if (!secondSource.ok || secondSource.status !== 'selected') throw new Error('Expected source selection');
    const retryRequest = { ...retryScope, sourceToken: secondSource.sourceToken,
      resources: [{ kind: 'character-action' as const, id: actionId,
        actionTarget: { characterId: targetActor.id, partMap: { [sourcePart]: targetPart } } }] };
    const savedPath = path.join(projectRoot, 'project.json');
    const beforeRetry = await readFile(savedPath, 'utf8');
    expect(retry.previewImport(retryRequest)).toMatchObject({ actionPlans: [{ reusedActionId: targetId }] });
    expect(await retry.importResources(retryRequest)).toMatchObject({
      savedRevision: retryScope.baseRevision, importedActions: [{ actionId: targetId, reused: true }],
    });
    expect(await readFile(savedPath, 'utf8')).toBe(beforeRetry);

    const duplicate = duplicateCharacterActionForInstance(reloaded, use);
    const edit = resolveCharacterActionInstanceEdit(duplicate.project, shot.id, layer.id, 125);
    if (!edit) throw new Error('Expected an editable borrowed action copy');
    await projects.save(projectRoot, writeCharacterActionInstanceValues(duplicate.project, edit, targetPart,
      { 'transform.rotationDeg': 60 }));
    expect(await locate()).toMatchObject({ target: { status: 'placed', actions: [{ actionId: targetId,
      placements: [{ eventId: event.id, actionId: duplicate.actionId, adaptation: 'modified' }] }] } });
    expect(await call({ action: 'query', resourceRecordId: 'heel' })).toMatchObject({
      resources: [{ id: 'heel', status: 'director-approved', useStatus: 'recorded-from-native', actualUses: [{ actionId: targetId, evidenceStatus: 'stale' }] }],
    });

    // Same ID and name, edited track: a new version is not an interrupted import.
    const sourceSave = (await projects.openReadOnly(source.sourceRoot)).project;
    const revised = ProjectSchema.parse({ ...sourceSave, characters: sourceSave.characters.map(actor =>
      actor.id !== sourceActor.id ? actor : { ...actor, actions: actor.actions?.map(action =>
        action.id !== actionId || !('kind' in action) ? action : { ...action, tracks: action.tracks.map(track =>
          ({ ...track, keys: track.keys.map(key => ({ ...key, value: key.value + 5 })) })) }) }) });
    await projects.save(source.sourceRoot, revised);
    const newest = (await projects.openReadOnly(projectRoot)).project;
    const newestScope = { ...retryScope, project: newest, baseRevision: 2 };
    const newestImport = new ProjectResourceImportService({ projectService: projects,
      getCurrentProjectSnapshot: () => ({ project: newest, revision: 2, openInstanceId: 8 }) });
    const thirdSource = await newestImport.selectSourceProject(newestScope, source.sourceRoot, true);
    if (!thirdSource.ok || thirdSource.status !== 'selected') throw new Error('Expected updated source selection');
    const versionRequest = { ...retryRequest, ...newestScope, sourceToken: thirdSource.sourceToken };
    const versionPlan = newestImport.previewImport(versionRequest);
    expect(versionPlan.ok).toBe(true);
    if (!versionPlan.ok) throw new Error('Expected a new version import plan');
    expect(versionPlan.actionPlans?.[0]?.reusedActionId).toBeUndefined();
    const newVersion = await newestImport.importResources(versionRequest);
    const nextId = newVersion.importedActions![0]!.actionId;
    expect(nextId).not.toBe(targetId);
    const afterVersion = (await projects.openReadOnly(projectRoot)).project;
    expect(afterVersion.characters.find(item => item.id === targetActor.id)?.actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: targetId, name: '抬跟' }),
      expect.objectContaining({ id: nextId, name: '抬跟 (2)', tracks: [expect.objectContaining({
        keys: [expect.objectContaining({ value: 5 }), expect.objectContaining({ value: 50 })],
      })] }),
    ]));
    expect(await locate()).toMatchObject({ evidenceStatus: 'stale' });

    // Adding another selection preserves the standard copy semantics for mixed imports.
    const mixedScope = { ...retryScope, project: afterVersion, baseRevision: 3 };
    const mixedImporter = new ProjectResourceImportService({ projectService: projects,
      getCurrentProjectSnapshot: () => ({ project: afterVersion, revision: 3, openInstanceId: 8 }) });
    const mixedSource = await mixedImporter.selectSourceProject(mixedScope, source.sourceRoot, true);
    if (!mixedSource.ok || mixedSource.status !== 'selected') throw new Error('Expected mixed source selection');
    const image = mixedSource.items.find(item => item.kind === 'image' && item.supported)!;
    const mixedRequest = { ...mixedScope, sourceToken: mixedSource.sourceToken,
      resources: [...retryRequest.resources, { kind: 'image' as const, id: image.id }] };
    const mixedPlan = mixedImporter.previewImport(mixedRequest);
    expect(mixedPlan.ok).toBe(true);
    if (!mixedPlan.ok) throw new Error('Expected mixed import plan');
    expect(mixedPlan.actionPlans?.[0]?.reusedActionId).toBeUndefined();
    const mixed = await mixedImporter.importResources(mixedRequest);
    const mixedId = mixed.importedActions![0]!.actionId;
    expect(mixedId).not.toBe(nextId);
    expect(mixed.project.characters.find(item => item.id === targetActor.id)?.actions?.find(item => item.id === mixedId))
      .not.toHaveProperty('borrowedAction');
  });

  it('bridges a selected version and its reason into a separate saved editable scene and formal sound snapshot (#1842 fixture)', async () => {
    const original = await createSourceFixture(await makeTempDir('panda-muse-original-'));
    const sequel = await createSourceFixture(await makeTempDir('panda-muse-sequel-'));
    const projects = new ProjectService();
    const userData = await makeTempDir('panda-muse-series-');
    const sourceActor = original.sourceProject.characters[0]!;
    const targetActor = sequel.sourceProject.characters[0]!;
    if (sourceActor.mode !== 'adaptive-parts' || targetActor.mode !== 'adaptive-parts') throw Error('Expected editable Parts');
    const sourcePart = sourceActor.parts[0]!.partId, targetPart = targetActor.parts[0]!.partId, actionId = randomUUID();
    sourceActor.actions = [{ id: actionId, name: '试片 · 抬跟', kind: 'layered', tracks: [{
      partId: sourcePart, property: 'transform.rotationDeg',
      keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' }, { timeMs: 250, value: 35, interpolationToNext: 'linear' }],
    }] }];
    const stage = (work: typeof original, durationMs: number, name: string) => {
      const project = new ShotService().create(work.sourceProject, { name, durationMs });
      const shotId = project.shots[0]!.id;
      const layers = new LayerService();
      const art = layers.createFromAsset(project, shotId, { version: 2, type: 'asset-image', assetId: work.bgAssetId,
        position: { x: 0, y: 0 } });
      const stage = layers.setBackground(art.project, shotId, art.layer.id);
      const placed = layers.createFromAdaptiveCharacter(stage, shotId, work.characterId, { x: 400, y: 300 });
      return { project: placed.project, shotId, layerId: placed.layer.id };
    };
    // Small genuine textures, transformed into measured fixture limb sizes.
    // The first mapped Part remains a separate source-action witness.
    const bitmap = sequel.sourceProject.assets.find(asset => asset.name === 'BodyBitmap')!;
    const limbs = Array.from({ length: 6 }, (_, index) => {
      const segment = index % 3;
      return {
        partId: randomUUID(), source: { kind: 'manual' as const, sourceId: 'fixture leg ' + index },
        visualSource: { kind: 'image' as const, assetId: bitmap.id,
          imageMapping: { sourceWidth: 1, sourceHeight: 1, crop: { x: 0, y: 0, width: 1, height: 1 }, exportScale: 1 } },
        restTransform: { a: 24, b: 0, c: 0, d: segment === 2 ? 20 : 70,
          tx: index < 3 ? -22 : 23, ty: [0, 59, 119][segment]! },
        drawOrder: index + 1, visible: true,
      };
    });
    targetActor.parts.push(...limbs);
    const leg = (index: number) => ({ thigh: limbs[index]!.partId, shin: limbs[index + 1]!.partId, foot: limbs[index + 2]!.partId });
    const source = stage(original, 3250, '八步结构试片');
    const firstTarget = stage(sequel, 2500, '五步结构试片');
    // Use the cross-project Action in its own witness shot; the five planned
    // legs use borrowed timing and never claim the imported tracks as their own.
    const withWitnessShot = new ShotService().create(firstTarget.project, { name: '原动作来源', durationMs: 1000 });
    const witnessShotId = withWitnessShot.shots.at(-1)!.id;
    const witnessLayer = new LayerService().createFromAdaptiveCharacter(withWitnessShot, witnessShotId, targetActor.id, { x: 400, y: 300 });
    const target = { ...firstTarget, project: witnessLayer.project };
    // Authored eight source beats are explicit fixture data; this is not a
    // claim of automatically recognizing those beats in external footage.
    const sourceSpans = [12, 6, 6, 6, 6, 8, 8, 8];
    let currentFrame = 0;
    let performed = source.project;
    for (const [index, duration] of sourceSpans.entries()) {
      const startMs = frameTimeMs(currentFrame), endMs = frameTimeMs(currentFrame + duration);
      performed = upsertCharacterActionEvent(performed, source.shotId, source.layerId, { actionId, startMs, endMs });
      performed = setFootContactMarker(performed, source.shotId, { layerId: source.layerId,
        side: index % 2 ? 'right' : 'left', occurrence: Math.floor(index / 2) + 1,
        phase: 'landing', origin: 'manual', source: { version: actionId, fps: 24, frame: currentFrame + duration },
        frame: currentFrame + duration, range: { first: currentFrame, last: currentFrame + duration } }).project;
      currentFrame += duration;
    }
    // This shared Action has other, longer takes, so its default shortlist
    // does not contain the approved occurrence. Select the exact one.
    const primary = performed.shots.find(row => row.id === source.shotId)!;
    const sourceLayer = primary.layers.find(row => row.id === source.layerId)!;
    const sourceEvents = primary.timelineEvents.filter(row => row.type === 'character-action');
    const sourceEvent = sourceEvents[0]!;
    if (sourceEvent.type !== 'character-action') throw new Error('Expected a source Action event');
    performed = duplicateCharacterActionForInstance(performed, { shotId: source.shotId, layerId: source.layerId,
      eventId: sourceEvents[1]!.id }).project;
    const alternatives = Array.from({ length: 9 }, (_, index) => {
      const layerId = randomUUID(), id = randomUUID();
      return { ...primary, id, name: '独立试拍 ' + index, layers: [{ ...sourceLayer, id: layerId }], backgroundLayerId: null,
        timelineEvents: Array.from({ length: 9 }, (_, beat) => ({ ...sourceEvent, layerId, id: randomUUID(),
          startMs: frameTimeMs(beat * 6), endMs: frameTimeMs((beat + 1) * 6) })),
        timelineMarkers: Array.from({ length: 9 }, (_, beat) => ({
          id: randomUUID(), name: '落脚 ' + (beat + 1), timeMs: frameTimeMs((beat + 1) * 6),
          footContact: { ...primary.timelineMarkers![0]!.footContact!, layerId, side: (beat % 2 ? 'right' : 'left') as 'left' | 'right',
            occurrence: Math.floor(beat / 2) + 1, source: { version: actionId, fps: 24, frame: (beat + 1) * 6 } },
        })),
      };
    });
    performed = ProjectSchema.parse({ ...performed, shots: [...performed.shots, ...alternatives] });
    expect(captureBorrowedGaitRhythms(performed, sourceActor.id, actionId).map(row => row.eventId))
      .not.toContain(sourceEvent.id);
    await projects.save(original.sourceRoot, performed);
    await projects.save(sequel.sourceRoot, target.project);
    const originals = await readFile(path.join(original.sourceRoot, 'project.json'));
    let series = createDesktopAutomationSeries({ userData });
    type Command = DesktopSeriesCommand extends infer C ? C extends DesktopSeriesCommand ? Omit<C, 'name' | 'seriesId'> : never : never;
    const run = async (action: Command) => {
      const result = await series({ name: 'series.continuity', seriesId: 'muse-fixture', ...action });
      if (!result.ok) throw Error(result.message);
      return result.data;
    };
    for (const [index, work] of [original, sequel].entries()) {
      await run({ action: 'link-episode', episode: { episodeId: 'episode-' + index, projectId: work.sourceProject.id,
        projectRoot: work.sourceRoot, label: '结构试片 ' + index, productionOrder: index,
        story: { start: index * 3000, end: (index + 1) * 3000 } } });
    }
    const event = (await projects.openReadOnly(original.sourceRoot)).project.shots[0]!.timelineEvents
      .find(item => item.type === 'character-action' && item.startMs === 0)!;
    const selection = { shotId: source.shotId, layerId: source.layerId, eventId: event.id, startMs: 0, endMs: 250 };
    const note = '先抬跟，保留停顿';
    await run({ action: 'save-resource', resource: { id: 'heel', episodeId: 'episode-0', resourceId: actionId,
      kind: 'character-action', status: 'unused-candidate', recordedBy: 'Director', suitability: note, selection } });
    const reviewed = await run({ action: 'review-performance', resourceRecordId: 'heel' });
    await run({ action: 'approve-resource', resourceRecordId: 'heel', expectedDefinitionHash: String(reviewed.definitionHash),
      expectedPerformanceHash: String(reviewed.performanceHash), approval: { director: 'Director', scope: { kind: 'series' }, note,
        performance: { ...selection, usage: 'example', reasonAuthor: 'Director', conditions: '结构试片' } } });
    series = createDesktopAutomationSeries({ userData });
    const recommend = () => run({ action: 'query', episodeId: 'episode-1', recommendResources: true });
    const recalled = await recommend();
    expect(recalled).toMatchObject({ recommendations: [{ resourceRecordId: 'heel', approval: { performance: selection } }] });
    const [recommendation] = recalled.recommendations as { sourcePin: { projectUpdatedAt: string }; approval: { performance: typeof selection } }[];
    const { shotId, layerId, eventId } = recommendation!.approval.performance;
    const gaitRhythmSource = { shotId, layerId, eventId };
    expect(JSON.stringify(recalled.recommendations)).toContain(note);
    const locate = () => run({ action: 'locate-resource', resourceRecordId: 'heel',
      target: { episodeId: 'episode-1', characterId: targetActor.id } });
    expect(await locate()).toMatchObject({ target: { status: 'not-imported' } });

    const scope = { projectRoot: sequel.sourceRoot, project: target.project, baseRevision: 0, openInstanceId: 2 };
    const importer = new ProjectResourceImportService({ projectService: projects,
      getCurrentProjectSnapshot: () => ({ project: target.project, revision: 0, openInstanceId: 2 }) });
    const chosen = await importer.selectSourceProject(scope, original.sourceRoot, true);
    if (!chosen.ok || chosen.status !== 'selected') throw Error('Expected selectable source');
    const command = { ...scope, sourceToken: chosen.sourceToken, resources: [{ kind: 'character-action' as const,
      id: actionId, gaitRhythmSource, actionTarget: { characterId: targetActor.id, partMap: { [sourcePart]: targetPart } } }] };
    expect(importer.previewImport({ ...command, resources: [{ ...command.resources[0]!,
      gaitRhythmSource: { ...gaitRhythmSource, eventId: randomUUID() },
    }] })).toMatchObject({ ok: true, issues: expect.arrayContaining([expect.stringContaining('指定动作实例')]) });
    expect(importer.previewImport(command)).toMatchObject({ ok: true });
    const imported = await importer.importResources(command);
    const borrowed = imported.importedActions![0]!.actionId;
    expect(await locate()).toMatchObject({ target: { status: 'imported-not-placed' } });

    const witnessed = upsertCharacterActionEvent(imported.project, witnessShotId, witnessLayer.layer.id,
      { actionId: borrowed, startMs: 0, endMs: 250 });
    const borrowedEventId = witnessed.shots.find(shot => shot.id === witnessShotId)!.timelineEvents.find(item => item.type === 'character-action')!.id;
    // The new editor sees only the saved target. Its official query resolves
    // the same rhythm option as the inspector from the borrowed Action stamp.
    await projects.save(sequel.sourceRoot, witnessed);
    const newSession = (await projects.openReadOnly(sequel.sourceRoot)).project;
    const prePlan = newSession.shots.find(item => item.id === target.shotId)!;
    editorProjectStore.open(sequel.sourceRoot, newSession);
    const session = { sessionId: randomUUID(), projectId: newSession.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    const beforePlan = editorProjectStore.getSnapshot()!;
    const revision = beforePlan.revision;
    const execute = (command: unknown) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      requestId: randomUUID(), sessionId: session.sessionId, deadlineMs: Date.now() + 5000, appVersion: 'test', command,
    }), () => false);
    const rhythmSource = { projectId: performed.id, shotId: selection.shotId, layerId: selection.layerId,
      eventId: selection.eventId, projectUpdatedAt: recommendation!.sourcePin.projectUpdatedAt, startFrame: 0, borrowedActionId: borrowed };
    let planned: Project;
    try {
      const queried = execute({ name: 'query', target: { kind: 'gait-rhythms', steps: 5 },
        snapshot: { ...session, revision } });
      expect(queried).toMatchObject({ ok: true, data: { items: expect.arrayContaining([
        expect.objectContaining({ source: rhythmSource, rhythm: [12, 6, 6, 6, 6] }),
      ]) } });
      if (!queried.ok) throw new Error(queried.message);
      const sourceOption = (queried.data.items as { id: string; source: typeof rhythmSource }[]).find(row =>
        row.source.eventId === selection.eventId && row.source.borrowedActionId === borrowed)!;
      const input = { name: 'character.steps.apply', session, expectedRevision: revision, shotId: target.shotId,
        layerId: target.layerId, gait: 'walk', startMs: 0, endMs: 2000, firstSide: 'left', direction: 1, distance: 100,
        steps: 5, parts: { left: leg(0), right: leg(3) } };
      expect(execute({ ...input, rhythmSourceId: 'missing' })).toMatchObject({ ok: false });
      expect(editorProjectStore.getSnapshot()).toBe(beforePlan);
      expect(execute({ ...input, rhythmSourceId: sourceOption.id })).toMatchObject({
        ok: true, data: { rhythmBasis: 'borrowed-timing', rhythmSourceId: sourceOption.id },
      });
      planned = editorProjectStore.getSnapshot()!.project;
    } finally {
      editorProjectStore.clear();
    }
    const dancing = planned.shots[0]!;
    expect(dancing.layers).toEqual(prePlan.layers);
    const appearances = dancing.timelineEvents.filter(item => item.type === 'character-action');
    expect(appearances.map(item => item.startMs)).toEqual([0, 667, 1000, 1333, 1667]);
    expect(new Set(appearances.map(item => item.actionId)).size).toBe(5);
    const landings = dancing.timelineMarkers!.filter(item => item.footContact?.phase === 'landing');
    expect(landings.map(marker => [marker.timeMs, marker.footContact?.side, marker.footContact?.occurrence,
      marker.footContact?.origin, marker.footContact?.source.version])).toEqual(
      appearances.map((event, index) => [event.endMs, index % 2 ? 'right' : 'left', Math.floor(index / 2) + 1, 'inferred', event.actionId]));
    const lastLanding = landings[4]!;
    const cueMs = lastLanding.timeMs;
    const use = { episodeId: 'episode-1', shotId: witnessShotId, layerId: witnessLayer.layer.id, eventId: borrowedEventId };
    const fifthUse = { shotId: target.shotId, layerId: target.layerId, eventId: appearances[4]!.id };
    // The generated pulse is test content, not an original reference recording.
    const sampleRate = 8000, pcm = Buffer.alloc(44 + sampleRate * 2);
    pcm.write('RIFF'); pcm.writeUInt32LE(pcm.length - 8, 4); pcm.write('WAVEfmt ', 8);
    pcm.writeUInt32LE(16, 16); pcm.writeUInt16LE(1, 20); pcm.writeUInt16LE(1, 22);
    pcm.writeUInt32LE(sampleRate, 24); pcm.writeUInt32LE(2 * sampleRate, 28);
    pcm.writeUInt16LE(2, 32); pcm.writeUInt16LE(16, 34); pcm.write('data', 36); pcm.writeUInt32LE(pcm.length - 44, 40);
    for (let i = 0; i < sampleRate; i++) pcm.writeInt16LE(Math.round(4000 * Math.sin(i / 4)), 44 + i * 2);
    const soundId = randomUUID(), relativePath = 'assets/fixture-pulse.wav';
    await writeFile(path.join(sequel.sourceRoot, relativePath), pcm);
    const stagedSound = new AudioClipService().create({ ...planned, assets: [...planned.assets, {
      id: soundId, kind: 'audio', relativePath, name: '试片脉冲', mimeType: 'audio/wav',
      sha256: sha256(pcm), durationMs: 1000, metadata: { status: 'ready', warnings: [] },
    }] }, { shotId: target.shotId, assetId: soundId, role: 'sfx', startMs: cueMs, endMs: cueMs + 250 });
    const soundClip = stagedSound.shots[0]!.audioClips[0]!;
    const withSound = bindEffectCue(stagedSound, target.shotId, { name: '第五次落地测试声',
      driver: { kind: 'marker', id: lastLanding.id }, layerIds: [], eventIds: [], audioClipIds: [soundClip.id] }).project;
    await projects.save(sequel.sourceRoot, withSound);
    expect(await run({ action: 'record-resource-use', resourceRecordId: 'heel', use })).toMatchObject({
      status: 'recorded', use: { sourceProjectId: original.sourceProject.id, sourceActionId: actionId, actionId: borrowed },
    });

    const reopened = (await projects.openReadOnly(sequel.sourceRoot)).project;
    const privateAction = duplicateCharacterActionForInstance(reopened, fifthUse);
    const address = resolveCharacterActionInstanceEdit(privateAction.project, target.shotId, target.layerId, 1792);
    if (!address) throw Error('Expected an editable fifth placement');
    const adjusted = writeCharacterActionInstanceValues(privateAction.project, address, leg(0).shin, { 'transform.rotationDeg': 54 });
    await projects.save(sequel.sourceRoot, adjusted);
    const saved = (await projects.openReadOnly(sequel.sourceRoot)).project;
    expect(saved.shots[0]!.timelineEvents.filter(item => item.type === 'character-action').slice(0, 4)).toEqual(appearances.slice(0, 4));
    expect(saved.shots[0]!.timelineEvents.find(event => event.id === fifthUse.eventId))
      .toMatchObject({ actionId: privateAction.actionId });
    const steady = (timeMs: number) => evaluateShotAtTime(saved.shots[0]!, timeMs, saved).layers.find(layer => layer.id === target.layerId)!;
    const readFifth = readDesktopActionSource(saved, fifthUse);
    const shin = readFifth.source?.tracks.find(track => track.partId === leg(0).shin && track.property === 'transform.rotationDeg');
    const performedFifth = steady(1792).layeredCharacterAction;
    if (!shin || !performedFifth) throw Error('Expected a persisted and evaluated fifth shin track');
    expect(performedFifth.action.id).toBe(privateAction.actionId);
    expect(shin.keys.find(key => key.timeMs === address.sourceFrameTimeMs)?.value).toBe(54);
    expect(evaluateAnimationTrackAtTime(shin, performedFifth.localTimeMs)).toBeCloseTo(54);
    expect(steady(2000).x).toBeCloseTo(steady(2499).x);
    expect(steady(2000).layeredCharacterAction).toBeUndefined();
    expect(saved.shots[0]!.audioClips).toEqual(withSound.shots[0]!.audioClips);
    expect(saved.shots[0]!.effectCues).toEqual(withSound.shots[0]!.effectCues);
    // Independently verify the formal audio link, without writing the
    // alternate marker move into the deliverable.
    const frame = frameIndexForTimeMs(cueMs) + 2, contact = lastLanding.footContact!;
    const moved = setFootContactMarker(saved, target.shotId, { ...contact, markerId: lastLanding.id, frame,
      range: { first: frame - 2, last: frame } }).project;
    const followed = followEffectCues(saved, moved);
    expect(followed.shots[0]!.audioClips).toEqual([expect.objectContaining({ id: soundClip.id,
      startMs: frameTimeMs(frame), endMs: frameTimeMs(frame) + 250 })]);
    expect(followEffectCues(saved, followed)).toBe(followed);
    expect(await locate()).toMatchObject({ target: { status: 'placed', actions: [{
      actionId: borrowed, adaptation: 'as-imported', placements: [expect.objectContaining({ shotId: witnessShotId,
        eventId: borrowedEventId, actionId: borrowed })],
    }] } });

    const prep = new ExportPreparationService({ getCurrentProjectSnapshot: root => root === sequel.sourceRoot
      ? { project: saved, revision: 1, dirty: false, openInstanceId: 2 } : null });
    const output = path.join(await makeTempDir('panda-muse-delivery-'), 'structural-fixture.mp4');
    const selected = await prep.selectOutput({ projectRoot: sequel.sourceRoot, projectId: saved.id,
      projectName: saved.name, openInstanceId: 2, videoFormat: 'mp4' }, output);
    if (selected.status !== 'selected') throw Error(JSON.stringify(selected));
    const prepared = await prep.prepare({ selectionId: selected.selectionId, attemptId: randomUUID(),
      projectRoot: sequel.sourceRoot, projectId: saved.id, openInstanceId: 2, revision: 1, dirty: false, cameraMode: 'static',
      videoOutput: { width: 1280, fps: 24 }, scope: { kind: 'shot', shotId: target.shotId }, project: saved });
    if (prepared.status !== 'PREPARATION_READY') throw Error(JSON.stringify(prepared));
    try {
      const frozen = await prep.acquireCandidateForExport(prepared.candidate.snapshotId);
      const media = frozen.media.find(item => item.assetId === soundId);
      expect(media).toMatchObject({ kind: 'audio', mimeType: 'audio/wav' });
      expect(await readFrozenMediaBytes(media!)).toEqual(new Uint8Array(pcm));
      expect(frozen.candidate.project.shots[0]!.audioClips).toEqual(saved.shots[0]!.audioClips);
      expect(frozen.candidate.project.shots[0]!.timelineEvents).toEqual(saved.shots[0]!.timelineEvents);
    } finally {
      await prep.finalizeCandidateExport(prepared.candidate.snapshotId);
    }
    await run({ action: 'withdraw-approval', resourceRecordId: 'heel', approvalScope: { kind: 'series' }, performanceUsage: 'example' });
    expect(await recommend()).toMatchObject({ recommendations: [] });
    expect(await readFile(path.join(original.sourceRoot, 'project.json'))).toEqual(originals);
  });

  it('publishes native body poses and skins and attaches each to a corresponding part on the target rig', async () => {
    const source = await createSourceFixture(await makeTempDir('panda-pose-skin-source-'));
    const target = await createSourceFixture(await makeTempDir('panda-pose-skin-target-'));
    const sourceActor = source.sourceProject.characters[0]!, targetActor = target.sourceProject.characters[0]!;
    if (sourceActor.mode !== 'adaptive-parts' || targetActor.mode !== 'adaptive-parts') throw new Error('Expected adaptive actors.');
    const sourcePart = sourceActor.parts[0]!.partId, targetPart = targetActor.parts[0]!.partId;
    const poseId = randomUUID(), skinId = randomUUID();
    sourceActor.bodyPoses = [{ id: poseId, name: 'Tilt', parts: [{ partId: sourcePart, properties: { 'transform.rotationDeg': 15 } }] }];
    sourceActor.skins = [{ id: skinId, name: 'Blue', partImages: { [sourcePart]: { kind: 'image', assetId: source.bgAssetId,
      imageMapping: { sourceWidth: 1, sourceHeight: 1, crop: { x: 0, y: 0, width: 1, height: 1 }, exportScale: 1 } } } }];
    sourceActor.defaultSkinId = skinId;
    const sourceFile = path.join(source.sourceRoot, 'project.json');
    const original = JSON.stringify(ProjectSchema.parse(source.sourceProject));
    await writeFile(sourceFile, original);
    const projects = new ProjectService(), library = new LocalResourceLibraryService(projects);
    const catalog = await makeTempDir('panda-pose-skin-library-');
    let scope = { projectRoot: target.sourceRoot, project: (await projects.openReadOnly(target.sourceRoot)).project,
      baseRevision: 0, openInstanceId: 8 };
    const readSnapshot = () => ({ ...scope, revision: scope.baseRevision });
    const importer = new ProjectResourceImportService({ projectService: projects, getCurrentProjectSnapshot: readSnapshot });
    for (const resource of [{ id: poseId, kind: 'character-pose' }, { id: skinId, kind: 'character-skin' }] as const) {
      const { entry } = await library.publishResource({ libraryDirectory: catalog, sourceProjectRoot: source.sourceRoot, resource });
      const picked = await runLibraryOperation({ library, resources: importer, readSnapshot }, catalog,
        { kind: 'select', entryId: entry.id }, scope);
      if (!picked.selection?.ok || picked.selection.status !== 'selected') throw new Error('Expected native resource.');
      expect(picked.selection.items).toMatchObject([{ ...resource, requiredPartIds: [sourcePart] }]);
      expect(picked.selection.items).toHaveLength(1);
      const request = { ...scope, sourceToken: picked.selection.sourceToken, resources: [{ ...resource,
        actionTarget: { characterId: targetActor.id, partMap: { [sourcePart]: targetPart } } }] };
      expect(importer.previewImport(request)).toMatchObject({ ok: true, issues: [] });
      const result = await importer.importResources(request);
      scope = { ...scope, project: result.project, baseRevision: result.savedRevision };
    }
    const reopened = (await projects.openReadOnly(target.sourceRoot)).project;
    const actor = reopened.characters[0]!;
    if (actor.mode !== 'adaptive-parts') throw new Error('Expected adaptive actor.');
    expect(actor.bodyPoses?.[0]).toMatchObject({ name: 'Tilt', parts: [{ partId: targetPart }] });
    const appliedSkin = actor.skins?.[0];
    expect(appliedSkin?.id).not.toBe(skinId);
    expect(appliedSkin?.partImages?.[sourcePart]).toBeUndefined();
    const skinAsset = reopened.assets.find(asset => asset.id === appliedSkin?.partImages?.[targetPart]?.assetId)!;
    expect(await readFile(path.join(target.sourceRoot, skinAsset.relativePath))).toEqual(TINY_PNG_B);
    const shotProject = new ShotService().create(reopened, { name: 'Pose output', durationMs: 2000 });
    const shotId = shotProject.shots[0]!.id;
    const scene = new LayerService().createFromAdaptiveCharacter(shotProject, shotId, actor.id, { x: 400, y: 300 });
    const applied = planCharacterBodyPose(scene.project, { shotId, layerId: scene.layer.id, timeMs: 500, autoKey: false }, actor.bodyPoses![0]!.id);
    expect(applied.targetPartIds).toEqual([targetPart]);
    expect(applied.project.shots).not.toEqual(scene.project.shots);
    const saved = await projects.save(target.sourceRoot, applied.project);
    const exportDirectory = await makeTempDir('panda-pose-skin-output-');
    const storage = new ExportQueueStore(path.join(exportDirectory, 'queue'), {
      encryptStringAsync: async value => Buffer.from(value),
      decryptStringAsync: async value => ({ result: value.toString(), shouldReEncrypt: false }),
    }, { getCurrentProjectSnapshot: () => null });
    const jobId = randomUUID();
    const candidate = await storage.freeze(target.sourceRoot, { project: saved.project, revision: 2,
      openInstanceId: 8, dirty: false }, { jobId, outputPath: path.join(exportDirectory, 'result.mp4'),
      target: { format: 'mp4', scope: { kind: 'project' } } }, new AbortController().signal);
    expect((await storage.acquire(candidate.snapshotId, jobId)).candidate.project.shots).toEqual(saved.project.shots);
    expect(await readFile(sourceFile, 'utf8')).toBe(original);
  });

  it('publishes, versions, and imports both named wardrobes of an actor for offline editing', async () => {
    const dir = await makeTempDir('panda-dual-skin-actor-');
    const { sourceRoot, sourceProject, characterId, bgAssetId, propAssetId } = await createSourceFixture(dir);
    const actor = sourceProject.characters.find(row => row.id === characterId)!;
    if (actor.mode !== 'adaptive-parts') throw new Error('Missing actor');
    const part = actor.parts[0]!, summer = randomUUID(), winter = randomUUID();
    const imageMapping = { sourceWidth: 1, sourceHeight: 1, crop: { x: 0, y: 0, width: 1, height: 1 }, exportScale: 1 };
    const bitmap = sourceProject.assets.find(asset => asset.name === 'BodyBitmap')!;
    const source = ProjectSchema.parse({ ...sourceProject, characters: [{ ...actor,
      parts: [{ ...part, visualSource: { kind: 'image', assetId: bitmap.id, imageMapping } }],
      defaultSkinId: summer, semanticSlotRoles: { [part.partId]: 'body' },
      skins: [
        { id: summer, name: '夏装', partImages: { [part.partId]: { kind: 'image', assetId: bgAssetId, imageMapping } } },
        { id: winter, name: '冬装', partImages: { [part.partId]: { kind: 'image', assetId: propAssetId, imageMapping } } },
      ],
    }] });
    await writeFile(path.join(sourceRoot, 'project.json'), JSON.stringify(source));
    const projectService = new ProjectService();
    const catalogueDirectory = path.join(dir, 'artist-library');
    const movedLibrary = path.join(dir, 'renamed-library');
    await mkdir(catalogueDirectory);
    const library = new LocalResourceLibraryService(projectService);
    const publication = { libraryDirectory: catalogueDirectory, sourceProjectRoot: sourceRoot, characterId };
    const a = await library.publishCharacter({ ...publication, category: '演员', tags: ['双皮肤'] });
    await library.editEntry(catalogueDirectory, a.entry.id, { name: '邮差', favorite: true });
    const b = await library.publishCharacter({ ...publication, entryId: a.entry.id });
    expect(b.entry).toMatchObject({ name: '邮差', id: a.entry.id, versions: [a.version, b.version], favorite: true });
    expect(await library.list(catalogueDirectory, { search: '邮差', tag: '双皮肤', favoriteOnly: true })).toEqual([b.entry]);
    const winterFile = path.join(sourceRoot, 'assets/prop.png');
    await rename(winterFile, path.join(sourceRoot, 'assets/offline-prop.png'));
    await expect(library.publishCharacter({ ...publication, entryId: a.entry.id })).rejects.toThrow();
    expect((await library.resolveVersion(catalogueDirectory, a.entry.id)).version).toEqual(b.version);
    expect((await library.resolveVersion(catalogueDirectory, a.entry.id, a.version.id)).version).toEqual(a.version);
    await rename(catalogueDirectory, movedLibrary);
    const packaged = await library.resolveVersion(movedLibrary, a.entry.id);
    expect(packaged.version).toEqual(b.version);
    await rename(sourceRoot, path.join(dir, 'source-now-offline'));
    const targetRoot = path.join(dir, 'target.pandastage');
    const { project } = await projectService.create(targetRoot, { name: '演员与换装' });
    const scope = { projectRoot: targetRoot, project, baseRevision: 0, openInstanceId: 6 };
    const importer = new ProjectResourceImportService({ projectService,
      getCurrentProjectSnapshot: () => ({ project, revision: 0, openInstanceId: 6 }) });
    const service = { library, resources: importer, readSnapshot: () => ({
      projectRoot: targetRoot, project, revision: 0, openInstanceId: 6,
    }) };
    const response = await runLibraryOperation(service, movedLibrary, { kind: 'select', entryId: a.entry.id }, scope);
    const sourceChoice = response.selection;
    if (!sourceChoice?.ok || sourceChoice.status !== 'selected') throw new Error('No actor source.');
    await importer.importResources({ ...scope, sourceToken: sourceChoice.sourceToken,
      resources: [{ kind: 'character', id: packaged.characterId }] });
    await rename(movedLibrary, path.join(dir, 'library-now-offline'));
    const imported = (await projectService.openReadOnly(targetRoot)).project;
    const definition = imported.characters[0]!;
    if (definition.mode !== 'adaptive-parts') throw new Error('Missing imported actor.');
    const partId = definition.parts[0]!.partId;
    expect(partId).not.toBe(part.partId);
    expect(definition).toMatchObject({ defaultSkinId: summer, semanticSlotRoles: { [partId]: 'body' },
      importProvenance: { library: { entryId: a.entry.id, versionId: b.version.id, mode: 'follow' } } });
    expect(definition.skins?.map(skin => skin.name)).toEqual(['夏装', '冬装']);
    const images = definition.skins!.map(skin => skin.partImages![partId]!.assetId);
    expect(images).not.toContain(bgAssetId);
    expect(images).not.toContain(propAssetId);
    expect(images.every(id => imported.assets.some(asset => asset.id === id))).toBe(true);
    const withShot = new ShotService().create(imported, { name: '换装镜头', durationMs: 2000 });
    const shotId = withShot.shots[0]!.id;
    const staged = new LayerService().createFromAdaptiveCharacter(withShot, shotId, definition.id, { x: 400, y: 300 });
    const animated = new CharacterMotionService().apply(staged.project, { shotId, layerId: staged.layer.id,
      partId, timeMs: 500, autoKey: true }, { 'transform.rotationDeg': 20 });
    const withSwitch = upsertCharacterSkinEvent(animated, shotId, staged.layer.id, 1000, winter).project;
    await projectService.save(targetRoot, withSwitch);
    const copy = await projectService.saveAsCopy({ projectRoot: targetRoot, parentDirectory: dir, projectName: '离线归档',
      project: withSwitch, revision: 0, openInstanceId: 6 }, () => undefined);
    const reopened = (await projectService.openReadOnly(copy.projectRoot)).project;
    const shot = reopened.shots[0]!;
    const assetAt = (timeMs: number) => {
      const layer = evaluateShotAtTime(shot, timeMs, reopened).layers.find(item => item.id === staged.layer.id)!;
      return resolveLayerVisualParts(reopened, shot, layer, timeMs).parts[0]?.assetId;
    };
    expect(assetAt(0)).toBe(images[0]);
    expect(assetAt(1000)).toBe(images[1]);
    for (const id of images) await expect(readFile(path.join(copy.projectRoot, reopened.assets.find(asset => asset.id === id)!.relativePath))).resolves.toBeInstanceOf(Buffer);
  });

  it('reuses one proven library actor with distinct portable speech and thought voices without merging a same-name actor', async () => {
    const dir = await makeTempDir('panda-library-multivoice-');
    const { sourceRoot, sourceProject, characterId } = await createSourceFixture(path.join(dir, 'original'));
    const other = await createSourceFixture(path.join(dir, 'other'));
    const actor = sourceProject.characters[0]!;
    const ordinary = sourceProject.voiceProfiles[0]!;
    const thought = { ...ordinary, id: randomUUID(), name: '心声', thoughtDefault: true as const,
      rate: 0.8, source: { kind: 'system' as const, voiceId: 'fixture-local-voice' }, settingsEdited: true as const };
    const source = ProjectSchema.parse({ ...sourceProject,
      characters: [{ ...actor, defaultSpeechPerformance: 'angry' }],
      voiceProfiles: [ordinary, thought] });
    await writeFile(path.join(sourceRoot, 'project.json'), JSON.stringify(source));
    const projects = new ProjectService();
    const library = new LocalResourceLibraryService(projects);
    const libraryDirectory = path.join(dir, 'library');
    await mkdir(libraryDirectory);
    const published = await library.publishCharacter({ libraryDirectory, sourceProjectRoot: sourceRoot, characterId });
    const packaged = await library.resolveVersion(libraryDirectory, published.entry.id);
    await rename(sourceRoot, path.join(dir, 'original-offline'));
    let snapshot = { project: other.sourceProject, revision: 0, openInstanceId: 7, dirty: false };
    const importer = new ProjectResourceImportService({ projectService: projects, getCurrentProjectSnapshot: () => snapshot });
    const scope = () => ({ projectRoot: other.sourceRoot, project: snapshot.project, baseRevision: snapshot.revision, openInstanceId: 7 });
    const select = async () => {
      const selected = (await runLibraryOperation({ library, resources: importer, readSnapshot: () => ({ ...snapshot, projectRoot: other.sourceRoot }) },
        libraryDirectory, { kind: 'select', entryId: published.entry.id }, scope())).selection;
      if (!selected?.ok || selected.status !== 'selected') throw new Error('missing native library selection');
      return { ...scope(), sourceToken: selected.sourceToken, resources: [{ kind: 'character' as const, id: packaged.characterId }] };
    };
    const first = await importer.importResources(await select());
    snapshot = { ...snapshot, project: first.project, revision: first.savedRevision };
    const installed = first.importedCharacters[0]!;
    expect(installed.id).not.toBe(other.characterId);
    expect(installed.name).not.toBe(other.sourceProject.characters[0]!.name);
    expect(installed.defaultSpeechPerformance).toBe('angry');
    const profiles = first.project.voiceProfiles.filter(row => row.characterId === installed.id);
    expect(profiles).toHaveLength(2);
    const thoughtId = profiles.find(row => row.thoughtDefault)!.id;
    expect(profiles.find(row => row.id === thoughtId)).toMatchObject({ name: '心声', rate: 0.8, source: thought.source, settingsEdited: true });
    expect(thoughtId).not.toBe(thought.id);
    expect(installed.defaultVoiceProfileId).not.toBe(ordinary.id);
    const repeat = await select();
    const choice = { kind: 'character' as const, sourceId: packaged.characterId, targetId: installed.id };
    const preview = importer.previewImport(repeat);
    if (!preview.ok) throw new Error('Could not preview definition reuse.');
    expect(preview.reusableDefinitions).toContainEqual(expect.objectContaining(choice));
    const reused = await importer.importResources({ ...repeat, reuseDefinitions: [choice] });
    expect(reused.reusedCharacterIds).toEqual([installed.id]);
    expect(reused.importedCharacters).toEqual([]);
    expect(reused.importedVoiceProfiles).toEqual([]);
    expect(reused.importedAssets).toEqual([]);
    expect(reused.project.characters).toEqual(first.project.characters);
    expect(reused.project.voiceProfiles).toEqual(first.project.voiceProfiles);
    expect(reused.savedRevision).toBe(snapshot.revision);

    // An otherwise identical actor with changed voice role, recording-settings
    // evidence or default performance is not an exact definition match.
    const packedProject = (await projects.openReadOnly(packaged.projectRoot)).project;
    const closure = collectProjectResourceClosure(packedProject, repeat.resources);
    const reusable = (targetProject: Project, sourceProject = packedProject) =>
      analyzeProjectResourceReuse({ sourceProject, targetProject, closure }).reusableDefinitions
        .some(row => row.kind === 'character' && row.targetId === installed.id);
    expect(reusable(reused.project)).toBe(true);
    for (const edit of [
      (p: Project) => { delete p.voiceProfiles.find(row => row.id === thoughtId)!.thoughtDefault; },
      (p: Project) => { delete p.voiceProfiles.find(row => row.id === thoughtId)!.settingsEdited; },
      (p: Project) => { p.characters.find(row => row.id === installed.id)!.defaultSpeechPerformance = 'quiet'; },
    ]) {
      const changed = structuredClone(reused.project);
      edit(changed);
      expect(reusable(ProjectSchema.parse(changed))).toBe(false);
    }
    // Two indistinguishable alternate choices cannot be matched one-to-one
    // without recording a real identity; never guess based on array order.
    const ambiguousSource = structuredClone(packedProject), ambiguousTarget = structuredClone(reused.project);
    const duplicateSource = { ...ambiguousSource.voiceProfiles.find(row => row.id === thought.id)!, thoughtDefault: undefined };
    const duplicateTarget = { ...ambiguousTarget.voiceProfiles.find(row => row.id === thoughtId)!, thoughtDefault: undefined };
    for (const copy of [ambiguousSource, ambiguousTarget]) delete copy.voiceProfiles.find(row => row.thoughtDefault &&
      row.characterId === (copy === ambiguousSource ? characterId : installed.id))!.thoughtDefault;
    ambiguousSource.voiceProfiles.push({ ...duplicateSource, id: randomUUID() });
    ambiguousTarget.voiceProfiles.push({ ...duplicateTarget, id: randomUUID() });
    expect(reusable(ProjectSchema.parse(ambiguousTarget), ProjectSchema.parse(ambiguousSource))).toBe(false);
    await rename(libraryDirectory, path.join(dir, 'library-offline'));
    const reopened = (await projects.openReadOnly(other.sourceRoot)).project;
    const shots = new ShotService(), dialogue = new DialogueService();
    const withShot = shots.create(reopened, { name: '后续录音', durationMs: 8000 });
    const shotId = withShot.shots[0]!.id;
    const placed = new LayerService().createFromAdaptiveCharacter(withShot, shotId, installed.id, { x: 100, y: 100 });
    const speech = dialogue.create(placed.project, { shotId, characterId: installed.id, text: '正说。', pointTimeMs: 500 });
    const inner = dialogue.create(speech, { shotId, characterId: installed.id, text: '心声。', pointTimeMs: 4000, voiceContext: 'thought' });
    expect(inner.shots[0]!.dialogues).toMatchObject([
      { characterId: installed.id, voiceProfileId: installed.defaultVoiceProfileId, speechPerformance: 'angry' },
      { characterId: installed.id, voiceProfileId: thoughtId, voiceContext: 'thought', autoSpeechDisabled: true },
    ]);
    await projects.save(other.sourceRoot, inner);
    expect((await projects.openReadOnly(other.sourceRoot)).project.shots[0]!.dialogues).toEqual(inner.shots[0]!.dialogues);
  });

  it('publishes native sound, artwork and Graphic resources through a shared catalog and deduplicates a retried publication', async () => {
    const dir = await makeTempDir('panda-library-types-');
    const { sourceRoot, sourceProject, graphicId, bgAssetId, propAssetId } = await createSourceFixture(dir);
    const libraryDirectory = path.join(dir, 'catalog');
    await mkdir(libraryDirectory);
    const bytes = Buffer.alloc(44 + 8000 * 2);
    bytes.write('RIFF', 0); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8);
    bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
    bytes.writeUInt32LE(8000, 24); bytes.writeUInt32LE(16000, 28); bytes.writeUInt16LE(2, 32);
    bytes.writeUInt16LE(16, 34); bytes.write('data', 36); bytes.writeUInt32LE(bytes.length - 44, 40);
    const audioId = randomUUID(), alternateSoundId = randomUUID();
    await writeFile(path.join(sourceRoot, 'assets', 'cue.wav'), bytes);
    await writeFile(path.join(sourceRoot, 'assets', 'cue-other.wav'), bytes);
    const source = ProjectSchema.parse({ ...sourceProject, assets: [...sourceProject.assets.map(asset =>
      asset.id === bgAssetId || asset.id === propAssetId ? { ...asset, name: '同名图' } : asset), {
      id: audioId, name: '提示音', kind: 'audio', durationMs: 1000, relativePath: 'assets/cue.wav',
      mimeType: 'audio/wav', sha256: sha256(bytes),
    }, { id: alternateSoundId, name: '提示音', kind: 'audio', durationMs: 1000,
      relativePath: 'assets/cue-other.wav', mimeType: 'audio/wav', sha256: sha256(bytes) }] });
    const sourceFile = path.join(sourceRoot, 'project.json');
    const original = JSON.stringify(source);
    await writeFile(sourceFile, original);
    const projects = new ProjectService();
    const library = new LocalResourceLibraryService(projects);
    const input = { libraryDirectory, sourceProjectRoot: sourceRoot };
    const requestId = randomUUID();
    const [sound, retry] = await Promise.all([1, 2].map(() => library.publishResource({
      ...input, resource: { kind: 'audio', id: audioId }, requestId,
    })));
    expect(sound!.version.id).toBe(retry!.version.id);
    expect(retry!.entry.versions).toHaveLength(1);
    const frozenSound = await library.publishResource({ ...input, resource: { kind: 'audio', id: alternateSoundId } });
    const graphic = await library.publishResource({ ...input, resource: { kind: 'animation', id: graphicId } });
    const firstImage = await library.publishResource({ ...input, resource: { kind: 'image', id: bgAssetId } });
    const secondImage = await library.publishResource({ ...input, resource: { kind: 'image', id: propAssetId } });
    expect(firstImage.entry.id).not.toBe(secondImage.entry.id);
    expect((await library.list(libraryDirectory)).map(entry => entry.kind)).toEqual(['audio', 'audio', 'animation', 'image', 'image']);
    const doc = await projects.createAt(dir, 'target', { name: '目标' });
    let scope = { projectRoot: doc.projectRoot, project: doc.project, baseRevision: 0, openInstanceId: 44 };
    const readSnapshot = () => ({ ...scope, revision: scope.baseRevision });
    const importer = new ProjectResourceImportService({ projectService: projects, getCurrentProjectSnapshot: readSnapshot });
    for (const { entry } of [sound!, frozenSound, graphic, firstImage, secondImage]) {
      const result = await runLibraryOperation({ library, resources: importer, readSnapshot },
        libraryDirectory, { kind: 'select', entryId: entry.id, ...(entry.id === sound!.entry.id ? {} :
          { mode: entry.kind === 'audio' || entry.kind === 'image' ? 'frozen' : 'independent' }) }, scope);
      if (!result.selection?.ok || result.selection.status !== 'selected') throw new Error('No selected package.');
      expect(result.selection.items).toMatchObject([{ id: entry.definitionId, kind: entry.kind }]);
      expect(result.selection.items).toHaveLength(1);
      const receipt = await importer.importResources({ ...scope, sourceToken: result.selection.sourceToken,
        resources: [{ kind: entry.kind, id: entry.definitionId }] });
      scope = { ...scope, project: receipt.project, baseRevision: receipt.savedRevision };
    }
    const opened = (await projects.openReadOnly(doc.projectRoot)).project;
    expect(opened.assets.find(asset => asset.kind === 'audio')?.sha256).toBe(sha256(bytes));
    const images = opened.libraryInstallations?.filter(row => row.kind === 'image') ?? [];
    expect(images).toHaveLength(2);
    expect(images.map(row => opened.assets.find(asset => asset.id === row.targetId)?.sha256)).toEqual([sha256(TINY_PNG_B), sha256(TINY_PNG_A)]);
    expect(opened.animations[0]).toMatchObject({ kind: 'fla-graphic', name: 'HeroGraphic' });
    const soundBinding = opened.libraryInstallations?.find(row => row.entryId === sound!.entry.id);
    const frozenBinding = opened.libraryInstallations?.find(row => row.entryId === frozenSound.entry.id);
    expect(frozenBinding).toMatchObject({ mode: 'frozen', versionId: frozenSound.version.id });
    expect(frozenBinding?.targetId).not.toBe(soundBinding?.targetId);
    expect(soundBinding).toMatchObject({ targetId: opened.assets.find(asset => asset.kind === 'audio')?.id, mode: 'follow' });
    expect(opened.libraryInstallations?.map(row => row.mode)).toEqual(['follow', 'frozen', 'independent', 'frozen', 'frozen']);
    const updatedAudio = Buffer.from(bytes);
    updatedAudio.writeInt16LE(1400, 44);
    await writeFile(path.join(sourceRoot, 'assets', 'cue.wav'), updatedAudio);
    await writeFile(sourceFile, JSON.stringify(ProjectSchema.parse({ ...source, assets: source.assets.map(asset =>
      asset.id === audioId ? { ...asset, sha256: sha256(updatedAudio) } : asset),
    })));
    const nextSound = await library.publishResource({ ...input, resource: { kind: 'audio', id: audioId } });
    const access = { library, resources: importer, readSnapshot };
    const inspect = await runLibraryOperation(access, libraryDirectory,
      { kind: 'inspect-installation', installationId: soundBinding!.id }, scope);
    expect(inspect.installation).toMatchObject({ canUpgrade: true, localChanged: false });
    const requested = await runLibraryOperation(access, libraryDirectory,
      { kind: 'sync-installation', installationId: soundBinding!.id }, scope);
    if (!requested.selection?.ok || requested.selection.status !== 'selected' || !requested.selection.recommendedResource) {
      throw new Error('Expected published update.');
    }
    const following = await importer.importResources({ ...scope, sourceToken: requested.selection.sourceToken,
      resources: [requested.selection.recommendedResource] });
    expect(following.project.assets.filter(item => item.kind === 'audio')).toMatchObject([
      { id: soundBinding!.targetId, sha256: sha256(updatedAudio) },
      { id: frozenBinding!.targetId, sha256: sha256(bytes) },
    ]);
    const frozenAsset = following.project.assets.find(asset => asset.id === frozenBinding!.targetId)!;
    expect(await readFile(path.join(doc.projectRoot, frozenAsset.relativePath))).toEqual(bytes);
    expect(following.project.libraryInstallations?.find(row => row.id === frozenBinding!.id)).toEqual(frozenBinding);
    expect(following.project.libraryInstallations?.find(row => row.id === soundBinding!.id)?.versionId).toBe(nextSound.version.id);
    scope = { ...scope, project: following.project, baseRevision: following.savedRevision };

    await writeFile(path.join(sourceRoot, 'assets', 'cue.wav'), bytes);
    await writeFile(sourceFile, original);
    await library.publishResource({ ...input, resource: { kind: 'audio', id: audioId } });
    const edited = await projects.save(doc.projectRoot, { ...scope.project, assets: scope.project.assets.map(asset =>
      asset.id === soundBinding?.targetId ? { ...asset, name: '手改提示音' } : asset) }, scope.baseRevision + 1);
    scope = { ...scope, project: edited.project, baseRevision: scope.baseRevision + 1 };
    const changed = await runLibraryOperation({ library, resources: importer, readSnapshot }, libraryDirectory,
      { kind: 'inspect-installation', installationId: soundBinding!.id }, scope);
    expect(changed.installation).toMatchObject({ name: '手改提示音', localChanged: true,
      installedVersionId: nextSound.version.id, sourceAvailable: true, canUpgrade: false });
    await expect(runLibraryOperation(access, libraryDirectory, { kind: 'sync-installation', installationId: soundBinding!.id }, scope))
      .rejects.toThrow(/本地有修改/);
    expect(await readFile(sourceFile, 'utf8')).toBe(original);
  });

  it('uses the canonical preferences parent without trusting redirected library children', async () => {
    const dir = await makeTempDir('panda-library-preferences-');
    const stable = path.join(dir, 'preferences');
    const alias = path.join(dir, 'preferences-alias');
    const catalog = path.join(dir, 'catalog');
    await mkdir(stable);
    await mkdir(catalog);
    await symlink(stable, alias, 'junction');
    const library = new LocalResourceLibraryService(new ProjectService(), undefined, undefined, undefined, alias);
    await library.rememberDirectory(catalog);
    expect(await library.knownDirectory()).toBe(await realpath(catalog));
    const entryId = randomUUID();
    await library.rememberProject(entryId, catalog);
    const registry = path.join(stable, 'resource-library-projects-v1');
    expect(JSON.parse(await readFile(path.join(registry, entryId, 'project.json'), 'utf8'))).toEqual([await realpath(catalog)]);

    const outside = path.join(dir, 'outside');
    await mkdir(outside);
    const otherId = randomUUID();
    await symlink(outside, path.join(registry, otherId), 'junction');
    await expect(library.rememberProject(otherId, catalog)).rejects.toThrow(/不是可信的本地目录/);
    expect(await readdir(outside)).toEqual([]);
  });

  async function prepareLibraryTargets() {
    const phase = resourceImportPhaseTrace('three-library-modes');
    const dir = await makeTempDir('panda-library-follow-');
    const { sourceRoot, sourceProject, characterId, bgAssetId, propAssetId } = await createSourceFixture(dir);
    const catalog = path.join(dir, 'library');
    await mkdir(catalog);
    const base = sourceProject.characters.find(row => row.id === characterId)!;
    if (base.mode !== 'adaptive-parts') throw new Error('Missing actor');
    const first = base.parts[0]!, second = randomUUID();
    const imageMapping = { sourceWidth: 1, sourceHeight: 1, crop: { x: 0, y: 0, width: 1, height: 1 }, exportScale: 1 };
    const part = (id: string, name: string, assetId: string) => ({ ...first, partId: id, displayName: name,
      drawOrder: id === second ? 1 : 0, source: { ...first.source, sourceId: id },
      visualSource: { kind: 'image' as const, assetId, imageMapping } });
    const sourceAt = (hat: string, coat: string, coatMapping = imageMapping) => ProjectSchema.parse({ ...sourceProject, characters: [
      { ...base, parts: [part(first.partId, '帽子', hat), { ...part(second, '外套', coat),
        visualSource: { kind: 'image', assetId: coat, imageMapping: coatMapping } }] },
    ] });
    const projects = new ProjectService();
    const preferences = path.join(dir, 'preferences');
    await mkdir(preferences);
    const library = new LocalResourceLibraryService(projects, undefined, undefined, undefined, preferences);
    const old = sourceAt(bgAssetId, propAssetId);
    await writeFile(path.join(sourceRoot, 'project.json'), JSON.stringify(old));
    const issued = await library.publishCharacter({ libraryDirectory: catalog, sourceProjectRoot: sourceRoot, characterId });

    phase('publish');
    const openTarget = async (name: string) => {
      const doc = await projects.createAt(dir, name, { name });
      let scope = { projectRoot: doc.projectRoot, project: doc.project, baseRevision: 0, openInstanceId: 41 };
      const read = () => ({ ...scope, revision: scope.baseRevision });
      const importer = new ProjectResourceImportService({ projectService: projects, getCurrentProjectSnapshot: read });
      const access = { library, resources: importer, readSnapshot: read,
        readLibraryProject: async (root: string) => (await projects.openReadOnly(root)).project };
      const loaded = await runLibraryOperation(access, catalog, { kind: 'select', entryId: issued.entry.id }, scope);
      if (!loaded.selection?.ok || loaded.selection.status !== 'selected') throw new Error('No selected version.');
      const receipt = await importer.importResources({ ...scope, sourceToken: loaded.selection.sourceToken,
        resources: [{ kind: 'character', id: characterId }] });
      const installed = receipt.project.characters[0]!;
      if (installed.mode !== 'adaptive-parts') throw new Error('Not adaptive parts.');
      scope = { ...scope, project: receipt.project, baseRevision: receipt.savedRevision };
      const replace = async (project: Project) => {
        const revision = scope.baseRevision + 1;
        const saved = await projects.save(doc.projectRoot, project, revision);
        scope = { ...scope, project: saved.project, baseRevision: revision };
      };
      return { doc, installed, importer, access, scope: () => scope, replace };
    };
    // All three importers read the same published version but write separate
    // projects. Drain every writer before fixture cleanup, even on failure.
    const installs = [openTarget('跟随'), openTarget('冻结'), openTarget('独立')] as const;
    await Promise.allSettled(installs);
    const [follower, frozen, independent] = await Promise.all(installs);
    phase('install-three-projects');
    await frozen.replace(setResourceLibraryCharacterMode(frozen.scope().project, frozen.installed.id, issued.entry.id, issued.version.id, 'frozen'));
    await independent.replace(setResourceLibraryCharacterMode(independent.scope().project, independent.installed.id, issued.entry.id, issued.version.id, 'independent'));
    phase('save-independent-modes');
    return { dir, sourceRoot, sourceProject, characterId, bgAssetId, propAssetId, catalog, first, second,
      part, sourceAt, projects, library, issued, follower, frozen, independent };
  }

  describe('published actor with three installed library modes', () => {
    let targets: Awaited<ReturnType<typeof prepareLibraryTargets>>;
    // Bound real project creation/import separately from the sync and retirement lifecycle.
    beforeEach(async () => { targets = await prepareLibraryTargets(); }, 5000);

    it('syncs a following actor in place and keeps frozen and independent projects offline-safe', async () => {
      await verifyLibrarySync(targets);
    });
  });

  async function verifyLibrarySync(targets: Awaited<ReturnType<typeof prepareLibraryTargets>>) {
    const { dir, sourceRoot, sourceProject, characterId, bgAssetId, propAssetId, catalog, first, second,
      part, sourceAt, projects, library, issued, follower, frozen, independent } = targets;
    const known = follower.scope().project;
    const hatId = follower.installed.parts[0]!.partId, coatId = follower.installed.parts[1]!.partId;
    const originalHat = follower.installed.parts[0]!.visualSource;
    const localClothAsset = known.assets.find(asset => asset.name === 'HeroFrame0')!;
    const localCloth = { kind: 'image' as const, assetId: localClothAsset.id, imageMapping: {
      sourceWidth: 100, sourceHeight: 100, crop: { x: 0, y: 0, width: 100, height: 100 }, exportScale: 1,
    } };
    const shotService = new ShotService();
    const scene = shotService.create(known, { name: '主演', durationMs: 2000 });
    const shotId = scene.shots[0]!.id;
    const staged = new LayerService().createFromAdaptiveCharacter(scene, shotId, follower.installed.id, { x: 400, y: 300 });
    const animated = new CharacterMotionService().apply(staged.project, { shotId, layerId: staged.layer.id,
      partId: hatId, timeMs: 500, autoKey: true }, { 'transform.rotationDeg': 20 });
    const handmade = ProjectSchema.parse({ ...animated, characters: animated.characters.map(row => row.mode !== 'adaptive-parts' ? row : {
      ...row, parts: row.parts.map(part => part.partId === coatId ? { ...part, visualSource: localCloth } : part),
    }) });
    const bothShots = shotService.create(handmade, { name: '无关镜头', durationMs: 1000 });
    const unrelatedShot = bothShots.shots.find(row => !handmade.shots.some(earlier => earlier.id === row.id))!;
    const finalized = editShotApproval(editShotApproval(bothShots, shotId, 'finalize'), unrelatedShot.id, 'finalize');
    await follower.replace(finalized);
    expect(shotApproval(follower.scope().project, unrelatedShot.id)?.status).toBe('approved');
    expect(shotApproval(follower.scope().project, shotId)?.status).toBe('approved');
    const queueStorage = () => new ExportQueueStore(path.join(dir, 'queue'), {
      encryptStringAsync: async content => Buffer.from(content),
      decryptStringAsync: async bytes => ({ result: bytes.toString(), shouldReEncrypt: false }),
    }, { getCurrentProjectSnapshot: () => null });
    const jobId = randomUUID();
    const exportTicket = await queueStorage().freeze(follower.doc.projectRoot, {
      project: follower.scope().project, revision: follower.scope().baseRevision, dirty: false, openInstanceId: follower.scope().openInstanceId,
    }, { jobId, outputPath: path.join(dir, 'old-costume.mp4'), target: { format: 'mp4', scope: { kind: 'project' } } },
    new AbortController().signal);


    const equalCoat = sourceProject.assets.find(asset => asset.name === localClothAsset.name)!;
    const newer = sourceAt(propAssetId, equalCoat.id, localCloth.imageMapping);
    await writeFile(path.join(sourceRoot, 'project.json'), JSON.stringify(newer));
    const published = await library.publishCharacter({ libraryDirectory: catalog, sourceProjectRoot: sourceRoot, characterId });
    const frozenPreview = await runLibraryOperation(frozen.access, catalog, { kind: 'sync', characterId: frozen.installed.id }, frozen.scope());
    expect(frozenPreview).toMatchObject({ sync: { mode: 'frozen', availableVersionId: published.version.id } });
    expect(frozenPreview.selection).toBeUndefined();
    await expect(runLibraryOperation(independent.access, catalog, { kind: 'sync', characterId: independent.installed.id }, independent.scope()))
      .rejects.toThrow(/独立/);
    const requested = await runLibraryOperation(follower.access, catalog,
      { kind: 'sync', characterId: follower.installed.id }, follower.scope());
    expect(requested.sync?.changes).toMatchObject([
      { localPartId: hatId, status: 'update' }, { localPartId: coatId, status: 'local-override' },
    ]);
    if (!requested.selection?.ok || requested.selection.status !== 'selected') throw new Error('No sync source');
    const scope = { ...follower.scope(), sourceToken: requested.selection.sourceToken, resources: [{ kind: 'character' as const, id: characterId }] };
    const result = await follower.importer.importResources(scope);
    expect(result.project.shots).toEqual(follower.scope().project.shots);
    const reopened = (await projects.openReadOnly(follower.doc.projectRoot)).project;
    expect(reopened.characters).toHaveLength(1);
    const current = reopened.characters[0]!;
    if (current.mode !== 'adaptive-parts') throw new Error('Missing following actor.');
    expect(current.id).toBe(follower.installed.id);
    expect(current.parts.find(row => row.partId === hatId)?.visualSource).not.toEqual(originalHat);
    expect(current.parts.find(row => row.partId === coatId)?.visualSource).toEqual(localCloth);
    expect(current.importProvenance?.library?.versionId).toBe(published.version.id);
    const shot = reopened.shots[0]!;
    const layer = evaluateShotAtTime(shot, 500, reopened).layers.find(item => item.id === staged.layer.id)!;
    expect(resolveLayerVisualParts(reopened, shot, layer, 500).parts.find(item => item.partId.endsWith(hatId))?.assetId)
      .toBe(current.parts.find(row => row.partId === hatId)?.assetId);
    expect(shotApproval(reopened, shotId)?.status).toBe('review');
    expect(shotApproval(reopened, unrelatedShot.id)?.status).toBe('approved');
    expect((await projects.openReadOnly(frozen.doc.projectRoot)).project.characters[0])
      .toMatchObject({ importProvenance: { library: { versionId: issued.version.id, mode: 'frozen' } } });
    expect((await projects.openReadOnly(independent.doc.projectRoot)).project.characters[0])
      .toMatchObject({ importProvenance: { library: { versionId: issued.version.id, mode: 'independent' } } });
    await follower.replace(reopened);

    // The second release happened to match the local coat exactly; this must not
    // turn the local choice into an ordinary follow slot when a third release arrives.
    await writeFile(path.join(sourceRoot, 'project.json'), JSON.stringify(sourceAt(bgAssetId, propAssetId)));
    const sourcePublished = (await projects.openReadOnly(sourceRoot)).project;
    const onPublished = vi.fn();
    const publicationScope = { projectRoot: sourceRoot, project: sourcePublished, baseRevision: 0, openInstanceId: 41 };
    const publishedThird = await runLibraryOperation({ ...follower.access, onPublished,
      readSnapshot: () => ({ ...publicationScope, revision: 0 }) }, catalog, { kind: 'publish', characterId }, publicationScope);
    expect(onPublished).toHaveBeenCalledOnce();
    if (!publishedThird.entry) throw new Error('Missing publication result.');
    const thirdVersionId = publishedThird.entry.versions.at(-1)!.id;
    const thirdSync = await runLibraryOperation(follower.access, catalog,
      { kind: 'sync', characterId: follower.installed.id }, follower.scope());
    expect(thirdSync.sync?.changes).toMatchObject([
      { localPartId: hatId, status: 'update' }, { localPartId: coatId, status: 'local-override' },
    ]);
    if (!thirdSync.selection?.ok || thirdSync.selection.status !== 'selected') throw new Error('No third sync source.');
    await follower.importer.importResources({ ...follower.scope(), sourceToken: thirdSync.selection.sourceToken,
      resources: [{ kind: 'character', id: characterId }] });
    const afterThird = (await projects.openReadOnly(follower.doc.projectRoot)).project;
    const afterThirdActor = afterThird.characters[0]!;
    if (afterThirdActor.mode !== 'adaptive-parts') throw new Error('Missing following actor.');
    expect(afterThirdActor.parts.find(row => row.partId === coatId)?.visualSource).toEqual(localCloth);
    expect(afterThirdActor.importProvenance?.library?.versionId).toBe(thirdVersionId);
    await follower.replace(afterThird);

    const reset = await runLibraryOperation(follower.access, catalog, {
      kind: 'sync', characterId: follower.installed.id, resetSlots: [{ sourcePartId: second }],
    }, follower.scope());
    expect(reset.sync?.changes).toMatchObject([
      { localPartId: hatId, status: 'unchanged' }, { localPartId: coatId, status: 'update' },
    ]);
    if (!reset.selection?.ok || reset.selection.status !== 'selected') throw new Error('No override reset source.');
    const resetResult = await follower.importer.importResources({ ...follower.scope(),
      sourceToken: reset.selection.sourceToken, resources: [{ kind: 'character', id: characterId }] });
    const resetActor = resetResult.project.characters[0]!;
    if (resetActor.mode !== 'adaptive-parts') throw new Error('Missing reset actor.');
    expect(resetActor.parts.find(row => row.partId === coatId)?.visualSource).not.toEqual(localCloth);
    await follower.replace(resetResult.project);

    // Upstream replaces a part identity. Other changes still proceed, and the old baseline remains available to remap.
    const replacementId = randomUUID();
    const reordered = sourceAt(propAssetId, bgAssetId);
    const sourceActor = reordered.characters.find(row => row.id === characterId)!;
    if (sourceActor.mode !== 'adaptive-parts') throw new Error('Missing source actor.');
    const replaced = ProjectSchema.parse({ ...reordered, characters: [{ ...sourceActor, parts: [
      sourceActor.parts[0], { ...part(replacementId, '新外套', bgAssetId), drawOrder: 1 },
    ] }] });
    await writeFile(path.join(sourceRoot, 'project.json'), JSON.stringify(replaced));
    const replacedRelease = await library.publishCharacter({ libraryDirectory: catalog, sourceProjectRoot: sourceRoot, characterId });
    const partial = await runLibraryOperation(follower.access, catalog, { kind: 'sync', characterId: follower.installed.id }, follower.scope());
    expect(partial.sync?.changes).toMatchObject([
      { sourcePartId: first.partId, status: 'update' }, { sourcePartId: second, status: 'conflict' },
      { sourcePartId: replacementId, status: 'conflict' },
    ]);
    if (!partial.selection?.ok || partial.selection.status !== 'selected') throw new Error('No partial source.');
    const savedPartial = await follower.importer.importResources({ ...follower.scope(),
      sourceToken: partial.selection.sourceToken, resources: [{ kind: 'character', id: characterId }] });
    await follower.replace(savedPartial.project);
    expect(savedPartial.project.characters[0]?.importProvenance?.library?.pendingSlots?.[second]).toBe(thirdVersionId);

    const remap = await runLibraryOperation(follower.access, catalog, { kind: 'sync', characterId: follower.installed.id,
      partMap: { [replacementId]: coatId } }, follower.scope());
    expect(remap.sync?.changes).toMatchObject([
      { sourcePartId: first.partId, status: 'unchanged' }, { sourcePartId: replacementId, status: 'update', localPartId: coatId },
    ]);
    if (!remap.selection?.ok || remap.selection.status !== 'selected') throw new Error('No remapped source.');
    const savedRemap = await follower.importer.importResources({ ...follower.scope(),
      sourceToken: remap.selection.sourceToken, resources: [{ kind: 'character', id: characterId }] });
    await follower.replace(savedRemap.project);
    expect(savedRemap.project.characters[0]?.importProvenance?.partIdMap?.[replacementId]).toBe(coatId);
    expect(savedRemap.project.characters[0]?.importProvenance?.library?.pendingSlots).toBeUndefined();

    const spare = await library.publishCharacter({ libraryDirectory: catalog, sourceProjectRoot: sourceRoot, characterId });
    const beforeRetireFrozen = await readFile(path.join(frozen.doc.projectRoot, 'project.json'));
    await library.editEntry(catalog, issued.entry.id, { retired: true });
    expect(await library.list(catalog)).toEqual([]);
    expect(await library.list(catalog, { includeRetired: true })).toMatchObject([{ retired: true }]);
    await expect(runLibraryOperation(follower.access, catalog, { kind: 'select', entryId: issued.entry.id }, follower.scope()))
      .rejects.toThrow(/退役/);
    const retired = await runLibraryOperation(follower.access, catalog, { kind: 'sync', characterId: follower.installed.id }, follower.scope());
    expect(retired).toMatchObject({ retired: true, sync: { availableVersionId: spare.version.id } });
    expect(retired.selection).toBeUndefined();
    const frozenPlan = await runLibraryOperation(follower.access, catalog, {
      kind: 'purge-plan', entryId: issued.entry.id, versionId: issued.version.id,
    }, follower.scope());
    expect(frozenPlan.plan).toMatchObject({ canPurge: false, knownProjectCount: 4,
      references: [{ projectName: '冻结', mode: 'frozen' }] });
    const followingPlan = await library.planPurge(catalog, issued.entry.id, replacedRelease.version.id);
    expect(followingPlan).toMatchObject({ canPurge: false, references: [{ projectName: '跟随', mode: 'follow' }] });
    await expect(library.purgeVersion(catalog, issued.entry.id, issued.version.id)).rejects.toThrow(/未永久清理/);
    const unavailablePath = `${independent.doc.projectRoot}.offline`;
    await rename(independent.doc.projectRoot, unavailablePath);
    expect(await library.planPurge(catalog, issued.entry.id, spare.version.id)).toMatchObject({
      canPurge: false, unavailableProjectCount: 1,
    });
    await rename(unavailablePath, independent.doc.projectRoot);
    expect(await library.planPurge(catalog, issued.entry.id, spare.version.id)).toMatchObject({ canPurge: true, references: [] });
    const removed = await runLibraryOperation(follower.access, catalog, {
      kind: 'purge', entryId: issued.entry.id, versionId: spare.version.id, confirmPermanent: true,
    }, follower.scope());
    expect(removed.purged).toMatchObject({ entryId: issued.entry.id, residual: false });
    await expect(library.resolveVersion(catalog, issued.entry.id, spare.version.id)).rejects.toThrow(/找不到/);
    expect(await readFile(path.join(frozen.doc.projectRoot, 'project.json'))).toEqual(beforeRetireFrozen);
    const oldExport = await queueStorage().acquire(exportTicket.snapshotId, jobId);
    const oldShot = oldExport.candidate.project.shots[0]!;
    const oldLayer = evaluateShotAtTime(oldShot, 500, oldExport.candidate.project).layers.find(item => item.id === staged.layer.id)!;
    const oldHatId = resolveLayerVisualParts(oldExport.candidate.project, oldShot, oldLayer, 500).parts
      .find(item => item.partId.endsWith(hatId))?.assetId;
    expect(oldHatId).not.toBe(current.parts.find(row => row.partId === hatId)?.assetId);
    const oldHatMedia = oldExport.media.find(item => item.assetId === oldHatId);
    expect(oldHatMedia).toBeDefined();
    expect(sha256(Buffer.from(await readFrozenMediaBytes(oldHatMedia!)))).toBe(sha256(TINY_PNG_B));
  }

  it('imports a mixed ordered template batch and preserves audio referenced only by hidden tails', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'template-retained-audio-'));
    tempRoots.push(dir);
    const { sourceRoot, sourceProject, characterId, propAssetId } = await createSourceFixture(dir);
    const wav = Buffer.alloc(44 + 8000 * 2);
    wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
    const assetId = randomUUID();
    await writeFile(path.join(sourceRoot, 'assets', 'hidden.wav'), wav);
    const shots = new ShotService();
    const empty = shots.create(sourceProject, { name: 'Retained SFX', durationMs: 3000 });
    const { project: original, layer } = new LayerService().createFromAdaptiveCharacter(empty, empty.shots[0]!.id, characterId, { x: 100, y: 150 });
    const character = original.characters.find(item => item.id === characterId)!;
    if (character.mode !== 'adaptive-parts') throw new Error('Adaptive actor missing');
    const part = character.parts[0]!;
    const skinId = randomUUID(), eventId = randomUUID();
    const shot = original.shots[0]!;
    const candidate = ProjectSchema.parse({ ...original,
      assets: [...original.assets, { id: assetId, name: 'Hidden SFX', kind: 'audio', durationMs: 1000,
        relativePath: 'assets/hidden.wav', mimeType: 'audio/wav', sha256: sha256(wav) }],
      characters: [{ ...character, skins: [{ id: skinId, name: 'Hidden skin', partImages: {
        [part.partId]: { kind: 'image', assetId: propAssetId, imageMapping: { sourceWidth: 1, sourceHeight: 1, crop: { x: 0, y: 0, width: 1, height: 1 }, exportScale: 1 } },
      } }] }],
      shots: [{ ...shot, timelineEvents: [{ id: eventId, type: 'character-skin', layerId: layer.id,
        startMs: 2100, endMs: 2100, skinId }], audioClips: [{ id: randomUUID(), assetId, name: 'Hidden SFX',
        startMs: 1800, endMs: 2600, offsetMs: 0, volume: 0.6, role: 'sfx' }] }],
    });
    const shorter = resizeShotDurationNonDestructive(candidate, shot.id, 1200).project;
    const saved = shots.saveShotTemplate(shorter, shot.id, { name: 'Retained SFX', includeNonDialogueAudio: true });
    const template = saved.shotTemplates![0]!;
    const retainedSource = shots.saveShotTemplate(saved, shot.id, { name: 'Retained copy', includeNonDialogueAudio: true });
    const retainedTemplate = retainedSource.shotTemplates![1]!;
    const sourceDocument = JSON.stringify({ ...retainedSource, shots: [] });
    await writeFile(path.join(sourceRoot, 'project.json'), sourceDocument);
    const projectService = new ProjectService();
    const targetRoot = path.join(dir, 'target.pandastage');
    const { project } = await projectService.create(targetRoot, { name: 'Target' });
    const importer = new ProjectResourceImportService({ projectService,
      getCurrentProjectSnapshot: () => ({ project, revision: 0, openInstanceId: 8 }) });
    const scope = { projectRoot: targetRoot, project, baseRevision: 0, openInstanceId: 8 };
    const choice = await importer.selectSourceProject(scope, sourceRoot);
    if (!choice.ok || choice.status !== 'selected') throw new Error('Expected template source');
    const request = { ...scope, sourceToken: choice.sourceToken, resources: [
      { kind: 'shot-template' as const, id: retainedTemplate.id, templateMode: 'retain' as const },
      { kind: 'shot-template' as const, id: template.id },
    ] };
    expect(importer.previewImport(request)).toMatchObject({ ok: true, retainedTemplateCount: 1, instantiatedShotCount: 1 });
    const receipt = await importer.importResources(request);
    expect(receipt.importedAssets.filter(asset => asset.kind === 'audio')).toHaveLength(1);
    expect(ProjectResourceImportApplyResponseSchema.parse({ ...receipt, ok: true, status: 'completed' })).toMatchObject({
      shotTemplateResults: [
        { sourceId: retainedTemplate.id, targetId: receipt.importedShotTemplateIds![0], mode: 'retain' },
        { sourceId: template.id, targetId: receipt.createdShotIds[0], mode: 'instantiate' },
      ],
    });
    const reopened = (await projectService.openReadOnly(targetRoot)).project;
    const target = reopened.shots[0]!;
    const hidden = target.retainedBeyondDuration!.audioClips[0]!;
    const media = reopened.assets.find(asset => asset.id === hidden.assetId)!;
    expect(hidden.assetId).not.toBe(assetId);
    expect(await readFile(path.join(targetRoot, media.relativePath))).toEqual(wav);
    const retained = reopened.shotTemplates!.find(item => item.id === receipt.importedShotTemplateIds![0])!;
    expect(retained.snapshot.retainedBeyondDuration?.audioClips[0]).toMatchObject({ assetId: media.id, startMs: 1800 });
    const fromRetained = shots.createShotFromTemplate(reopened, retained.id);
    const newShot = fromRetained.shots.at(-1)!;
    const extended = resizeShotDurationNonDestructive(fromRetained, newShot.id, 3000).project.shots.at(-1)!;
    expect(extended.audioClips[0]).toMatchObject({ assetId: media.id, startMs: 1800 });
    expect(extended.audioClips[0]?.id).not.toBe(hidden.id);
    const restored = resizeShotDurationNonDestructive(reopened, target.id, 3000).project;
    expect(restored.shots[0]!.audioClips).toEqual([hidden]);
    const actor = restored.characters[0]!;
    if (actor.mode !== 'adaptive-parts') throw new Error('Imported actor missing');
    const savedSkin = actor.skins?.find(skin => skin.id === skinId);
    if (!savedSkin) throw new Error('Imported skin missing');
    expect(savedSkin.partImages?.[actor.parts[0]!.partId]?.assetId).not.toBe(propAssetId);
    expect(restored.assets.some(asset => asset.id === savedSkin.partImages?.[actor.parts[0]!.partId]?.assetId)).toBe(true);
    const switched = restored.shots[0]!.timelineEvents.find(event => event.type === 'character-skin');
    expect(switched).toMatchObject({ skinId, layerId: target.layers[0]!.id, startMs: 2100 });
    expect(switched?.id).not.toBe(eventId);
    expect(await readFile(path.join(sourceRoot, 'project.json'), 'utf8')).toBe(sourceDocument);
  });

  it('keeps each instance Bone base and saved Bone pose through layer/Shot copy and real template import', async () => {
    const dir = await makeTempDir('panda-p62-bone-pose-import-');
    const { sourceRoot, sourceProject, characterId } = await createSourceFixture(dir);
    const character = sourceProject.characters.find(({ id }) => id === characterId)!;
    if (character.mode !== 'adaptive-parts') throw new Error('Expected an Adaptive Parts fixture');
    const boneId = randomUUID();
    const poseId = randomUUID();
    const pose = { offsetX: 12, offsetY: -4, rotationDeg: 26, scaleX: 1.2, scaleY: 0.8 };
    character.bones = [
      { id: boneId, parentBoneId: null, restLocal: { x: 0, y: 0, rotationDeg: 0 }, partId: character.parts[0]!.partId },
    ];
    character.bodyPoses = [{ id: poseId, name: 'Root only', parts: [], bones: [{ boneId, pose }] }];
    const shots = new ShotService();
    const layers = new LayerService();
    const initial = shots.create(ProjectSchema.parse(sourceProject), { name: 'Bone base', durationMs: 2000 });
    const shotId = initial.shots[0]!.id;
    const first = layers.createFromAdaptiveCharacter(initial, shotId, characterId, { x: 300, y: 300 });
    const second = layers.createFromAdaptiveCharacter(first.project, shotId, characterId, { x: 600, y: 300 });
    const firstLayer = second.project.shots[0]!.layers.find(({ id }) => id === first.layer.id)!;
    firstLayer.characterBoneBasePose = { [boneId]: pose };
    const source = shots.saveShotTemplate(ProjectSchema.parse(second.project), shotId, { name: 'Bone base' });
    const template = source.shotTemplates![0]!;
    const sourceBase = source.shots[0]!.layers.find(({ id }) => id === firstLayer.id)!.characterBoneBasePose!;
    const copiedLayer = layers.duplicateLayer(source, shotId, firstLayer.id).layer;
    expect(copiedLayer.id).not.toBe(firstLayer.id);
    expect(copiedLayer.characterBoneBasePose).toEqual(sourceBase);
    expect(copiedLayer.characterBoneBasePose![boneId]).not.toBe(sourceBase[boneId]);
    const copiedShot = shots.duplicate(source, shotId).shots[1]!;
    const copiedA = copiedShot.layers.find(({ characterBoneBasePose }) => characterBoneBasePose)!;
    expect(copiedA.characterBoneBasePose).toEqual(sourceBase);
    expect(copiedShot.layers.filter(({ characterBoneBasePose }) => characterBoneBasePose)).toHaveLength(1);

    const document = JSON.stringify(source);
    await writeFile(path.join(sourceRoot, 'project.json'), document);
    const projectService = new ProjectService();
    const targetRoot = path.join(dir, 'target.pandastage');
    const { project } = await projectService.create(targetRoot, { name: 'Bone import target' });
    const snapshot = { project, revision: 0, openInstanceId: 8 };
    const importer = new ProjectResourceImportService({ projectService, getCurrentProjectSnapshot: () => snapshot });
    const scope = { projectRoot: targetRoot, project, baseRevision: 0, openInstanceId: 8 };
    const choice = await importer.selectSourceProject(scope, sourceRoot);
    if (!choice.ok || choice.status !== 'selected') throw new Error('Could not select template source');
    await importer.importResources({
      ...scope, sourceToken: choice.sourceToken, resources: [{ kind: 'shot-template', id: template.id }],
    });
    const { project: reopened } = await projectService.openReadOnly(targetRoot);
    expect(reopened.schemaVersion).toBe(PROJECT_SCHEMA_VERSION);
    const imported = reopened.characters[0]!;
    if (imported.mode !== 'adaptive-parts') throw new Error('Expected an Adaptive Parts import');
    expect(imported.id).not.toBe(characterId);
    expect(imported.bones).toMatchObject([{ id: boneId, partId: imported.parts[0]!.partId }]);
    expect(imported.parts[0]!.partId).not.toBe(character.parts[0]!.partId);
    expect(imported.bodyPoses).toEqual([{ id: expect.any(String), name: 'Root only', parts: [], bones: [{ boneId, pose }] }]);
    expect(imported.bodyPoses![0]!.id).not.toBe(poseId);
    const importedLayers = reopened.shots[0]!.layers.filter(({ source }) => source.kind === 'character');
    expect(importedLayers).toHaveLength(2);
    expect(importedLayers.map(({ source }) => source)).toEqual([
      { kind: 'character', characterId: imported.id }, { kind: 'character', characterId: imported.id },
    ]);
    const importedA = importedLayers.find(({ characterBoneBasePose }) => characterBoneBasePose)!;
    const importedB = importedLayers.find(({ id }) => id !== importedA.id)!;
    expect(importedA.id).not.toBe(firstLayer.id);
    expect(importedA.characterBoneBasePose).toEqual(sourceBase);
    expect(importedB.characterBoneBasePose).toBeUndefined();
    const sourceShot = source.shots[0]!;
    const sourceEval = evaluateShotAtTime(sourceShot, 1000, source).layers.find(({ id }) => id === firstLayer.id)!;
    const sourcePose = sourceEval.characterBonePose?.find((entry) => entry.boneId === boneId);
    expect(sourcePose?.delta).toMatchObject({ tx: pose.offsetX, ty: pose.offsetY });
    const importedShot = reopened.shots[0]!;
    const evalImported = evaluateShotAtTime(importedShot, 1000, reopened);
    const evalA = evalImported.layers.find(({ id }) => id === importedA.id)!;
    const evalB = evalImported.layers.find(({ id }) => id === importedB.id)!;
    expect(evalA.characterBonePose?.find((entry) => entry.boneId === boneId)).toEqual(sourcePose);
    expect(evalB.characterBonePose).toBeUndefined();
    const sourceVisual = resolveLayerVisualParts(source, sourceShot, sourceEval, 1000).parts[0]!;
    const visualA = resolveLayerVisualParts(reopened, importedShot, evalA, 1000).parts[0]!;
    const visualB = resolveLayerVisualParts(reopened, importedShot, evalB, 1000).parts[0]!;
    expect(visualA.imageTransform).toMatchObject({ a: sourcePose!.delta.a, b: sourcePose!.delta.b });
    expect(visualA.imageTransform).toEqual(sourceVisual.imageTransform);
    expect(visualB.imageTransform).not.toEqual(visualA.imageTransform);
    const assetUrls = Object.fromEntries(reopened.assets.map(({ id }) => [id, `fixture:${id}`]));
    const renderedA = (frame: ReturnType<typeof evaluateShotAtTime>) =>
      buildStageRenderModel(reopened, frame, assetUrls).layers.find(({ id }) => id === importedA.id)?.parts?.[0]?.render;
    expect(renderedA(evalImported)).toBeDefined();
    expect(renderedA(evaluateFormalExportFrame(reopened, importedShot, 1000, []).evaluatedShot))
      .toEqual(renderedA(evalImported));
    expect(await readFile(path.join(sourceRoot, 'project.json'), 'utf8')).toBe(document);

    // A changed Bone-only preset must prevent reuse of an otherwise identical definition.
    const changed = structuredClone(reopened);
    const changedCharacter = changed.characters[0]!;
    if (changedCharacter.mode !== 'adaptive-parts') throw new Error('Expected an Adaptive Parts import');
    changedCharacter.bodyPoses![0]!.bones![0]!.pose = { ...pose, rotationDeg: 47 };
    const closure = collectProjectResourceClosure(source, [{ kind: 'character', id: characterId }]);
    expect(analyzeProjectResourceReuse({ sourceProject: source, targetProject: reopened, closure }).reusableDefinitions)
      .toContainEqual(expect.objectContaining({ kind: 'character', sourceId: characterId, targetId: imported.id }));
    expect(analyzeProjectResourceReuse({ sourceProject: source, targetProject: changed, closure }).diagnostics)
      .toContainEqual(expect.objectContaining({ kind: 'character', sourceId: characterId, targetId: imported.id, code: 'TARGET_MODIFIED' }));
  });

  it.each(['instance override', 'attachment key'] as const)('copies a Graphic used only by an %s and its nested pixels from a Shot template onto disk', async (owner) => {
    const dir = await makeTempDir('panda-p62-part-override-import-');
    const { sourceRoot, sourceProject, characterId } = await createSourceFixture(dir);
    const graphic = sourceProject.animations[0] as FlaGraphicDefinition;
    const character = sourceProject.characters.find(({ id }) => id === characterId)!;
    if (character.mode !== 'adaptive-parts') throw new Error('Expected an Adaptive Parts fixture');
    const replacementId = randomUUID();
    const leafId = randomUUID();
    const frameId = randomUUID();
    const framePath = 'assets/replacement.svg';
    const leafPath = 'assets/replacement.png';
    await writeFile(path.join(sourceRoot, leafPath), TINY_PNG_B);
    await writeFile(path.join(sourceRoot, framePath), TINY_SVG);
    const frame = graphic.frames[0]!;
    const replacement: FlaGraphicDefinition = {
      ...graphic, id: replacementId, name: 'Replacement',
      source: { ...graphic.source, renderTargetId: 'symbol:Replacement' },
      frames: [{ ...frame, assetId: frameId }],
      structure: {
        version: 1,
        frames: [{
          ordinal: 0, layers: [{
            name: 'Replacement', nodes: [{
              type: 'symbol', id: 'nested-replacement', symbolRef: 'Replacement', drawOrder: 0,
              localTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
              children: [{
                type: 'bitmap', id: 'replacement-bitmap', drawOrder: 0,
                bitmapRef: 'replacement.png', assetId: leafId,
                localTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
              }],
            }],
          }],
        }],
      },
    };
    const shots = new ShotService();
    const layerService = new LayerService();
    const withShot = shots.create(ProjectSchema.parse({
      ...sourceProject,
      animations: [...sourceProject.animations, replacement],
      assets: [
        ...sourceProject.assets,
        {
          id: leafId, kind: 'image', name: 'Replacement bitmap',
          relativePath: leafPath, mimeType: 'image/png', width: 1, height: 1,
          sha256: sha256(TINY_PNG_B), usage: 'prop', keywords: [],
        }, {
          id: frameId, kind: 'image', name: 'Replacement frame',
          relativePath: framePath, mimeType: 'image/svg+xml', width: 100, height: 100,
          sha256: frame.sha256, usage: 'character', keywords: [],
          flaGraphicFrame: { definitionId: replacementId, ordinal: 0 },
        },
      ],
    }), { name: 'Painted Part', durationMs: 3000 });
    const shotId = withShot.shots[0]!.id;
    const first = layerService.createFromAdaptiveCharacter(withShot, shotId, characterId, { x: 300, y: 300 });
    const second = layerService.createFromAdaptiveCharacter(first.project, shotId, characterId, { x: 600, y: 300 });
    const partId = character.parts[0]!.partId;
    const draft = structuredClone(second.project);
    const a = draft.shots[0]!.layers.find(({ id }) => id === first.layer.id)!;
    const nestedPath = ['nested-replacement', 'replacement-bitmap'];
    const editedMatrix = { a: 1, b: 0, c: 0, d: 1, tx: 34, ty: 21 };
    const transforms = { 0: { [JSON.stringify(nestedPath)]: editedMatrix } };
    const visual = {
      source: { kind: 'fla-graphic' as const, animationId: replacementId, instanceTransformOverrides: transforms },
      alignment: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
    };
    const opacityKeys = [
      { timeMs: 0, value: 0.75, interpolationToNext: 'linear' as const },
      { timeMs: 1000, value: 0.4, interpolationToNext: 'linear' as const },
    ];
    const visibilityKeys = [
      { timeMs: 0, value: 0, interpolationToNext: 'step' as const },
      { timeMs: 1000, value: 1, interpolationToNext: 'step' as const },
    ];
    const appearanceTracks = (layerId: string, partId: string) => [
      { target: { kind: 'character-part' as const, layerId, partId },
        property: 'appearance.opacity' as const, keys: opacityKeys },
      { target: { kind: 'character-part' as const, layerId, partId },
        property: 'appearance.visible' as const, keys: visibilityKeys },
    ];
    a.shotMotion = createCharacterPartAnimationClip(draft, shotId, a.id);
    a.shotMotion.tracks.push(...appearanceTracks(a.id, partId));
    const sourceKeyId = randomUUID();
    const inheritKeyId = randomUUID();
    if (owner === 'instance override') {
      a.characterPartOverrides = { [partId]: { visual, visible: false, opacity: 0.75 } };
    } else {
      draft.shots[0]!.timelineEvents.push(
        { type: 'character-part-attachment', id: sourceKeyId, layerId: a.id, partId,
          startMs: 500, endMs: 500, attachment: { kind: 'source', visual } },
        { type: 'character-part-attachment', id: inheritKeyId, layerId: a.id, partId,
          startMs: 1500, endMs: 1500, attachment: { kind: 'inherit' } },
      );
    }
    const source = shots.saveShotTemplate(ProjectSchema.parse(draft), shotId, { name: 'Painted Part' });
    const template = source.shotTemplates![0]!;
    const sameProjectCopy = shots.createShotFromTemplate(source, template.id).shots.at(-1)!;
    const sameProjectA = sameProjectCopy.layers.find((layer) => !!layer.shotMotion)!;
    expect(sameProjectA.id).not.toBe(a.id);
    expect(sameProjectA.shotMotion?.tracks).toEqual(appearanceTracks(sameProjectA.id, partId));
    expect(sameProjectA.characterPartOverrides).toEqual(a.characterPartOverrides);
    expect(sameProjectA.shotMotion?.tracks[0]?.keys).not.toBe(a.shotMotion.tracks[0]?.keys);

    const sourceDocument = JSON.stringify(source);
    await writeFile(path.join(sourceRoot, 'project.json'), sourceDocument);

    const projectService = new ProjectService();
    const targetRoot = path.join(dir, 'target.pandastage');
    const target = await projectService.create(targetRoot, { name: 'Part import target' });
    const snapshot = { project: target.project, revision: 0, openInstanceId: 8 };
    const importer = new ProjectResourceImportService({ projectService, getCurrentProjectSnapshot: () => snapshot });
    const scope = { projectRoot: targetRoot, project: target.project, baseRevision: 0, openInstanceId: 8 };
    const choice = await importer.selectSourceProject(scope, sourceRoot);
    if (!choice.ok || choice.status !== 'selected') throw new Error('Could not select template source');
    const output = await importer.importResources({
      ...scope, sourceToken: choice.sourceToken, resources: [{ kind: 'shot-template', id: template.id }],
    });
    const reopened = await projectService.openReadOnly(targetRoot);
    expect(reopened.project).toEqual(output.project);
    const pastedShot = reopened.project.shots[0]!;
    const pastedLayers = pastedShot.layers;
    const attachmentKeys = pastedShot.timelineEvents.filter((event) => event.type === 'character-part-attachment');
    const sourceKey = attachmentKeys.find((event) => event.attachment.kind === 'source');
    const pastedA = pastedLayers.find((layer) =>
      owner === 'attachment key' ? layer.id === sourceKey?.layerId : !!layer.characterPartOverrides)!;
    const pastedB = pastedLayers.find((layer) => layer.source.kind === 'character' && layer.id !== pastedA.id)!;
    expect(pastedA.id).not.toBe(first.layer.id);
    expect(pastedB.id).not.toBe(second.layer.id);
    expect(pastedB.source).toEqual(pastedA.source);
    expect(pastedB.characterPartOverrides).toBeUndefined();
    let newPartId;
    let nestedSource;
    if (owner === 'attachment key') {
      if (sourceKey?.attachment.kind !== 'source') throw new Error('Missing remapped attachment key');
      expect(attachmentKeys).toHaveLength(2);
      expect(sourceKey.id).not.toBe(sourceKeyId);
      const inheritKey = attachmentKeys.find((event) => event.attachment.kind === 'inherit')!;
      expect(inheritKey.id).not.toBe(inheritKeyId);
      expect(inheritKey).toMatchObject({ layerId: pastedA.id, partId: sourceKey.partId, startMs: 1500, endMs: 1500 });
      expect(sourceKey).toMatchObject({ startMs: 500, endMs: 500, attachment: { visual: { alignment: visual.alignment } } });
      expect(pastedA.characterPartOverrides).toBeUndefined();
      newPartId = sourceKey.partId;
      nestedSource = sourceKey.attachment.visual.source;
    } else {
      const [partId, override] = Object.entries(pastedA.characterPartOverrides!)[0]!;
      newPartId = partId;
      nestedSource = override.visual?.source;
      expect(override).toMatchObject({ opacity: 0.75, visible: false });
    }
    expect(newPartId).not.toBe(partId);
    expect(pastedA.shotMotion?.tracks).toEqual(appearanceTracks(pastedA.id, newPartId));
    expect(pastedB.shotMotion?.tracks).toBeUndefined();
    const project = reopened.project;
    const assetUrls = Object.fromEntries(project.assets.map(({ id }) => [id, 'fixture:' + id]));
    const partRenderAt = (layerId: string, timeMs: number) =>
      buildStageRenderModel(project, evaluateShotAtTime(pastedShot, timeMs, project), assetUrls)
        .layers.find(({ id }) => id === layerId)?.parts?.find(({ id }) => id.endsWith(newPartId))?.render;
    expect(partRenderAt(pastedA.id, 0)).toMatchObject({ opacity: 0.75, visible: false });
    expect(partRenderAt(pastedA.id, 1000)).toMatchObject({ opacity: 0.4, visible: true });
    expect(partRenderAt(pastedB.id, 0)).toMatchObject({ opacity: 1, visible: true });
    expect(partRenderAt(pastedB.id, 1000)).toMatchObject({ opacity: 1, visible: true });

    const pastedCharacter = reopened.project.characters.find(({ id }) => pastedA.source.kind === 'character' && id === pastedA.source.characterId);
    expect(pastedCharacter?.mode === 'adaptive-parts' && pastedCharacter.parts.some(({ partId }) => partId === newPartId)).toBe(true);
    if (nestedSource?.kind !== 'fla-graphic') throw new Error('Missing remapped Graphic instance source');
    expect(nestedSource.animationId).not.toBe(replacementId);
    expect(nestedSource.instanceTransformOverrides).toEqual(transforms);
    const nestedBitmap = reopened.project.assets.find(({ name }) => name === 'Replacement bitmap')!;
    expect(nestedBitmap.id).not.toBe(leafId);
    expect(await readFile(path.join(targetRoot, nestedBitmap.relativePath))).toEqual(TINY_PNG_B);
    const nestedGraphic = reopened.project.animations.find(({ id }) => id === nestedSource.animationId);
    expect(nestedGraphic).toMatchObject({
      name: 'Replacement',
      structure: { frames: [{ layers: [{ nodes: [{ children: [{ assetId: nestedBitmap.id }] }] }] }] },
    });
    if (!nestedGraphic || !('kind' in nestedGraphic) || nestedGraphic.kind !== 'fla-graphic' || !nestedGraphic.structure) throw new Error('Missing remapped Graphic structure');
    const remappedNode = findFlaGraphicStructureNodeAtPath(nestedGraphic.structure, 0, nestedPath);
    if (remappedNode?.type !== 'bitmap') throw new Error('Sparse transform lost its original occurrence path');
    expect(remappedNode.localTransform).not.toEqual(editedMatrix);
    expect(evaluateFlaGraphicInstanceTransform(remappedNode.localTransform, nestedSource.instanceTransformOverrides, 0, nestedPath))
      .toEqual(editedMatrix);
    expect(await readFile(path.join(sourceRoot, 'project.json'), 'utf8')).toBe(sourceDocument);
  });

  it('rebinds only proven recording voice associations when importing complete Shots', async () => {
    const dir = await makeTempDir('panda-whole-shot-recording-profile-');
    const { sourceRoot, sourceProject, characterId } = await createSourceFixture(dir);
    const shots = new ShotService(), voices = new DialogueService();
    const voiceAsset = randomUUID();
    const audio = await readFile(path.resolve('tests/fixtures/assets/熊猫 声音.wav'));
    await writeFile(path.join(sourceRoot, 'assets/voice.wav'), audio);
    const initial = shots.create({ ...sourceProject, assets: [...sourceProject.assets, {
      id: voiceAsset, kind: 'audio', name: '短录音', relativePath: 'assets/voice.wav',
      mimeType: 'audio/wav', durationMs: 250, sha256: sha256(audio),
    }] }, { name: '原镜', durationMs: 2000 });
    const shotId = initial.shots[0]!.id;
    const pending = voices.create(initial, { shotId, characterId, pointTimeMs: 500, text: '原生对白。' });
    const dialogueId = pending.shots[0]!.dialogues[0]!.id;
    const timed = voices.setTiming(pending, { shotId, dialogueId, startMs: 500, endMs: 660 });
    const spoken = voices.bindAudio(timed, { shotId, dialogueId, assetId: voiceAsset, sourceStartMs: 40, sourceEndMs: 200 });
    const profile = spoken.voiceProfiles.find(row => row.id === spoken.shots[0]!.dialogues[0]!.voiceProfileId)!;
    const sourceHash = voiceProfileHash(profile);
    expect(spoken.shots[0]!.dialogues[0]!.recordedVoiceProfileHash).toBe(sourceHash);
    const historicalHash = voiceProfileHash({ ...profile, rate: profile.rate === 1 ? 0.8 : 1 });
    const copies = shots.duplicate(shots.duplicate(shots.duplicate(spoken, shotId), shotId), shotId);
    const expectedPins = [sourceHash, historicalHash, 'unknown', undefined];
    const source = ProjectSchema.parse({ ...copies, shots: copies.shots.map((shot, index) => ({
      ...shot, dialogues: shot.dialogues.map(line => ({ ...line, recordedVoiceProfileHash: expectedPins[index] })),
    })) });
    await writeFile(path.join(sourceRoot, 'project.json'), JSON.stringify(source));
    const projectService = new ProjectService();
    const targetRoot = path.join(dir, 'target.pandastage');
    const { project } = await projectService.create(targetRoot, { name: '录音目标' });
    const scope = { projectRoot: targetRoot, project, baseRevision: 0, openInstanceId: 8 };
    const importer = new ProjectResourceImportService({ projectService,
      getCurrentProjectSnapshot: () => ({ project, revision: 0, openInstanceId: 8 }) });
    const selected = await importer.selectSourceProject(scope, sourceRoot, true, true);
    if (!selected.ok || selected.status !== 'selected') throw new Error('No formal source.');
    const resources = source.shots.map(shot => ({ kind: 'whole-shot' as const, id: shot.id }));
    await importer.importResources({ ...scope, sourceToken: selected.sourceToken, resources });
    const reopened = (await projectService.openReadOnly(targetRoot)).project;
    const first = reopened.shots[0]!.dialogues[0]!;
    const targetProfile = reopened.voiceProfiles.find(row => row.id === first.voiceProfileId)!;
    expect(targetProfile.id).not.toBe(profile.id);
    expect(targetProfile.characterId).not.toBe(profile.characterId);
    expect(first.recordedVoiceProfileHash).toBe(voiceProfileHash(targetProfile));
    expect(recordingVoiceProfileMatches(first, targetProfile)).toBe(true);
    expect(reopened.shots.slice(1).map(shot => shot.dialogues[0]!.recordedVoiceProfileHash)).toEqual(expectedPins.slice(1));
    expect(reopened.shots.slice(1, 3).every(shot => !recordingVoiceProfileMatches(shot.dialogues[0]!, targetProfile))).toBe(true);
    expect(reopened.shots.every(shot => shot.audioClips.some(clip => clip.id === shot.dialogues[0]!.audioClipId))).toBe(true);
    expect(JSON.parse(await readFile(path.join(sourceRoot, 'project.json'), 'utf8')).shots.map((shot: Project['shots'][number]) => shot.dialogues[0]!.recordedVoiceProfileHash)).toEqual(expectedPins);
  });

  it('copies ordered complete Shots through the formal import without losing dialogue or sharing source IDs', async () => {
    const dir = await makeTempDir('panda-whole-shot-import-');
    const { sourceRoot, sourceProject, characterId } = await createSourceFixture(dir);
    const shots = new ShotService(), voices = new DialogueService(), layers = new LayerService();
    const voiceAsset = randomUUID();
    const audio = await readFile(path.resolve('tests/fixtures/assets/熊猫 声音.wav'));
    await writeFile(path.join(sourceRoot, 'assets/voice.wav'), audio);
    const initial = shots.create({ ...sourceProject, assets: [...sourceProject.assets, {
      id: voiceAsset, kind: 'audio', name: '短录音', relativePath: 'assets/voice.wav',
      mimeType: 'audio/wav', durationMs: 250, sha256: sha256(audio),
    }] }, { name: '头一镜', durationMs: 2000 });
    const original = initial.shots[0]!;
    const staged = layers.createFromAdaptiveCharacter(initial, original.id, characterId, { x: 300, y: 300 });
    const pending = voices.create(staged.project, {
      shotId: original.id, characterId, pointTimeMs: 500, text: '原生对白与配音。',
    });
    const dialogueId = pending.shots[0]!.dialogues[0]!.id;
    const timed = voices.setTiming(pending, { shotId: original.id, dialogueId, startMs: 500, endMs: 660 });
    const spoken = voices.bindAudio(timed, { shotId: original.id, dialogueId, assetId: voiceAsset,
      sourceStartMs: 40, sourceEndMs: 200 });
    const anchorId = randomUUID();
    const withCamera = ProjectSchema.parse({ ...spoken, shots: spoken.shots.map(shot => ({
      ...shot, dialogueAnchors: [{ id: anchorId, dialogueId, edge: 'start', offsetMs: -shot.dialogues[0]!.startMs,
        target: { kind: 'camera', keyCount: 1 } }],
      camera: { mode: 'manual', keys: [{ timeMs: 0, centerX: 960, centerY: 540, zoom: 1, rotationDeg: 0,
        interpolationToNext: 'linear', dialogueAnchorId: anchorId }] },
    })) });
    const source = shots.duplicate(withCamera, original.id);
    const [first, second] = source.shots;
    const document = JSON.stringify(source);
    await writeFile(path.join(sourceRoot, 'project.json'), document);
    const projectService = new ProjectService();
    const targetRoot = path.join(dir, 'target.pandastage');
    const { project } = await projectService.create(targetRoot, { name: '整镜目标' });
    const scope = { projectRoot: targetRoot, project, baseRevision: 0, openInstanceId: 8 };
    const importer = new ProjectResourceImportService({ projectService,
      getCurrentProjectSnapshot: () => ({ project, revision: 0, openInstanceId: 8 }) });
    const sourceChoice = await importer.selectSourceProject(scope, sourceRoot, true, true);
    if (!sourceChoice.ok || sourceChoice.status !== 'selected') throw new Error('No formal source.');
    expect(sourceChoice.items.filter(item => item.kind === 'whole-shot')).toMatchObject([
      { id: first!.id, supported: true }, { id: second!.id, supported: true },
    ]);
    const input = { ...scope, sourceToken: sourceChoice.sourceToken,
      resources: [{ kind: 'whole-shot' as const, id: second!.id }, { kind: 'whole-shot' as const, id: first!.id }] };
    expect(importer.previewImport(input)).toMatchObject({ ok: true, templateCount: 0, wholeShotCount: 2, issues: [] });
    const receipt = await importer.importResources(input);
    expect(receipt.wholeShotResults?.map(item => item.sourceId)).toEqual([second!.id, first!.id]);
    const reopened = (await projectService.openReadOnly(targetRoot)).project;
    expect(reopened.shots.map(shot => shot.id)).toEqual(receipt.wholeShotResults!.map(item => item.targetId));
    expect(reopened.shots.map(shot => shot.name)).toEqual([second!.name, first!.name]);
    expect(reopened.shotTemplates ?? []).toEqual([]);
    const transferredAudio = receipt.importedAssets.filter(asset => asset.kind === 'audio');
    expect(transferredAudio).toHaveLength(1);
    expect(await readFile(path.join(targetRoot, transferredAudio[0]!.relativePath))).toEqual(audio);
    for (const [n, shot] of reopened.shots.entries()) {
      const sourceShot = [second, first][n]!;
      expect(shot.id).not.toBe(sourceShot.id);
      expect(shot.camera).toMatchObject({ mode: 'manual', keys: [{ timeMs: 0, centerX: 960, centerY: 540,
        zoom: 1, dialogueAnchorId: shot.dialogueAnchors![0]!.id }] });
      expect(shot.dialogueAnchors![0]).toMatchObject({ dialogueId: shot.dialogues[0]!.id, target: { kind: 'camera', keyCount: 1 } });
      expect(shot.dialogueAnchors![0]!.id).not.toBe(sourceShot.dialogueAnchors![0]!.id);
      const line = shot.dialogues[0]!;
      expect(line.text).toBe(sourceShot.dialogues[0]!.text);
      expect(line.id).not.toBe(sourceShot.dialogues[0]!.id);
      expect(line.characterId).not.toBe(characterId);
      expect(reopened.voiceProfiles.find(item => item.id === line.voiceProfileId)?.characterId).toBe(line.characterId);
      expect(reopened.subtitleStyles.some(item => item.id === line.subtitleStyleId)).toBe(true);
      expect(shot.audioClips[0]).toMatchObject({ id: line.audioClipId, role: 'dialogue', assetId: transferredAudio[0]!.id, offsetMs: 40 });
      expect(shot.audioClips[0]!.id).not.toBe(sourceShot.audioClips[0]!.id);
    }
    // A separate target copy can replace an addressed line without changing
    // the original, and can explicitly remove its old voice without losing camera timing.
    const retargetRoot = path.join(dir, 'retarget.pandastage');
    const retarget = (await projectService.create(retargetRoot, { name: '新台词' })).project;
    const retargetScope = { projectRoot: retargetRoot, project: retarget, baseRevision: 0, openInstanceId: 9 };
    const retargetImporter = new ProjectResourceImportService({ projectService,
      getCurrentProjectSnapshot: () => ({ project: retarget, revision: 0, openInstanceId: 9 }) });
    const retargetChoice = await retargetImporter.selectSourceProject(retargetScope, sourceRoot, false, true);
    if (!retargetChoice.ok || retargetChoice.status !== 'selected') throw new Error('No formal retarget source.');
    const retargetInput = { ...retargetScope, sourceToken: retargetChoice.sourceToken, resources: [{
      kind: 'whole-shot' as const, id: first!.id,
      dialogueOverrides: [{ dialogueId: first!.dialogues[0]!.id, text: '新一集台词。', voice: 'clear' as const }],
    }] };
    expect(retargetImporter.previewImport({ ...retargetInput, resources: [{
      ...retargetInput.resources[0]!,
      dialogueOverrides: [{ dialogueId: second!.dialogues[0]!.id, text: '不能写到别的镜头', voice: 'clear' as const }],
    }] })).toMatchObject({ ok: true, issues: [expect.stringContaining('找不到对白')] });
    expect(retargetImporter.previewImport(retargetInput)).toMatchObject({ ok: true, issues: [] });
    const retargetReceipt = await retargetImporter.importResources(retargetInput);
    expect(retargetReceipt.importedAssets.some(asset => asset.kind === 'audio')).toBe(false);
    const edited = (await projectService.openReadOnly(retargetRoot)).project.shots[0]!;
    expect(edited.dialogues[0]).toMatchObject({ text: '新一集台词。', startMs: 500, endMs: 660 });
    expect(edited.dialogues[0]!.audioClipId).toBeUndefined();
    expect(edited.audioClips).toEqual([]);
    expect(edited.dialogueAnchors![0]).toMatchObject({ dialogueId: edited.dialogues[0]!.id });
    expect(edited.camera!.keys[0]!.dialogueAnchorId).toBe(edited.dialogueAnchors![0]!.id);
    expect(await readFile(path.join(sourceRoot, 'project.json'), 'utf8')).toBe(document);
  });

  it('round-trips both v63 writers and imports editable takes with their own assets and universal motions', async () => {
    const dir = await makeTempDir('panda-whole-shot-takes-');
    const { sourceRoot, sourceProject, characterId, bgAssetId } = await createSourceFixture(dir);
    const projectService = new ProjectService();
    const shotService = new ShotService();
    const layers = new LayerService();
    const actor = sourceProject.characters[0]!;
    if (actor.mode !== 'adaptive-parts') throw new Error('Rig fixture is missing.');
    const boneId = randomUUID();
    const rigged = ProjectSchema.parse({ ...sourceProject, characters: [{ ...actor,
      bones: [{ id: boneId, name: 'Torso', partId: actor.parts[0]!.partId, parentBoneId: null,
        semanticSlot: 'torso', restLocal: { x: 0, y: 0, rotationDeg: 0 }, length: 76 }],
      bindPose: { [boneId]: { x: 0, y: 0, rotationDeg: 0 } },
    }] });
    const original = shotService.create(rigged, { name: '同一场戏', durationMs: 3000 });
    const shotId = original.shots[0]!.id;
    const lead = layers.createFromAdaptiveCharacter(original, shotId, characterId, { x: 300, y: 300 });
    const { builtInKey, ...idle } = BUILTIN_UNIVERSAL_MOTIONS[0]!;
    expect(builtInKey).toBe('builtin:idle');
    const motion = { ...idle, id: randomUUID(), name: '自定义呼吸', channels: idle.channels.filter(channel => channel.slot === 'torso') };
    const primary = applyUniversalMotionRetarget({ ...lead.project, universalMotions: [motion] }, motion.id,
      { shotId, layerId: lead.layer.id, startMs: 0, rules: [{ sourceSlot: 'torso', targetBoneId: boneId, mirror: false, translationScale: 1, translationScaleMode: 'auto-proportion', amplitudeScale: 1 }] }).project;
    const fork = editShotTake(primary, shotId, { kind: 'fork', name: '换背景的演法' });
    const forkId = fork.shotTakes![0]!.activeId;
    const originalId = fork.shotTakes![0]!.takes.find(take => take.id !== forkId)!.id;
    const withAsset = layers.createFromAsset(fork, shotId, { version: 2, type: 'asset-image', assetId: bgAssetId,
      position: { x: 240, y: 240 } }).project;
    const acted = applyUniversalMotionRetarget(withAsset, motion.id,
      { shotId, layerId: lead.layer.id, startMs: 1000, weight: 0.5 }).project;
    const secondPlacement = acted.shots[0]!.timelineEvents.find(event => event.type === 'character-action' && event.startMs === 1000)!;
    const privateCopy = duplicateCharacterActionForInstance(acted, { shotId, layerId: lead.layer.id, eventId: secondPlacement.id });
    const privateEvent = privateCopy.project.shots[0]!.timelineEvents.find(event => event.id === secondPlacement.id)!;
    if (privateEvent.type !== 'character-action') throw new Error('Expected a private bone action.');
    const retuned = ProjectSchema.parse({ ...privateCopy.project, characters: privateCopy.project.characters.map(owner =>
      owner.mode === 'adaptive-parts' ? { ...owner, actions: owner.actions?.map(action =>
        action.id === privateEvent.actionId && 'kind' in action ? { ...action, boneTracks: action.boneTracks?.map(track => ({
          ...track, keys: track.keys.map(frame => track.property === 'transform.rotationDeg' ? { ...frame, value: 65 } : frame),
        })) } : action) } : owner) });
    const alternate = preserveShotTakes(fork, retuned);
    const mixed = editShotTake(alternate, shotId, { kind: 'switch', takeId: originalId });
    const locked = editShotApproval(mixed, shotId, 'finalize');
    const fixtures = [
      { ...lead.project, schemaVersion: 62 },
      { ...primary, schemaVersion: 63 },
      { ...fork, characters: lead.project.characters, shots: lead.project.shots, universalMotions: undefined, schemaVersion: 63 },
      { ...editShotApproval(lead.project, shotId, 'finalize'), schemaVersion: 64 },
    ];
    for (const fixture of fixtures) {
      const bytes = JSON.stringify(fixture);
      await writeFile(path.join(sourceRoot, 'project.json'), bytes);
      const migrated = (await projectService.openReadOnly(sourceRoot)).project;
      expect(migrated.schemaVersion).toBe(PROJECT_SCHEMA_VERSION);
      expect(migrated.universalMotions).toEqual(fixture.universalMotions);
      expect(migrated.shotTakes).toEqual('shotTakes' in fixture ? fixture.shotTakes : undefined);
      expect(migrated.shotFinals).toEqual(fixture.shotFinals);
      expect(await readFile(path.join(sourceRoot, 'project.json'), 'utf8')).toBe(bytes);
    }

    const sourceBytes = JSON.stringify(locked);
    await writeFile(path.join(sourceRoot, 'project.json'), sourceBytes);
    const reloaded = (await projectService.openReadOnly(sourceRoot)).project;
    expect(shotApproval(reloaded, shotId)?.status).toBe('approved');
    expect(() => editShotTake(reloaded, shotId, { kind: 'switch', takeId: forkId })).toThrow(/解除定稿/);
    const targetRoot = path.join(dir, 'target.pandastage');
    const { project } = await projectService.create(targetRoot, { name: '异项目演法' });
    const scope = { projectRoot: targetRoot, project, baseRevision: 0, openInstanceId: 8 };
    const importer = new ProjectResourceImportService({ projectService,
      getCurrentProjectSnapshot: () => ({ project, revision: 0, openInstanceId: 8 }) });
    const library = new LocalResourceLibraryService(projectService);
    const catalog = path.join(dir, 'scene-library');
    await mkdir(catalog);
    const published = await library.publishResource({ libraryDirectory: catalog, sourceProjectRoot: sourceRoot,
      resource: { kind: 'whole-shot', id: shotId } });
    const selected = await runLibraryOperation({ library, resources: importer,
      readSnapshot: () => ({ ...scope, revision: 0 }) }, catalog, { kind: 'select', entryId: published.entry.id }, scope);
    const choice = selected.selection;
    if (!choice?.ok || choice.status !== 'selected') throw new Error('No formal library source.');
    const input = { ...scope, sourceToken: choice.sourceToken, resources: [{ kind: 'whole-shot' as const, id: shotId }] };
    expect(importer.previewImport(input)).toMatchObject({ ok: true, wholeShotCount: 1, issues: [] });
    const receipt = await importer.importResources(input);
    const reopened = (await projectService.openReadOnly(targetRoot)).project;
    const copied = reopened.shots[0]!;
    const copySet = reopened.shotTakes![0]!;
    const copyAlternate = copySet.takes.find(take => take.id !== copySet.activeId)!;
    expect(copyAlternate.name).toBe('换背景的演法');
    expect(copyAlternate.id).not.toBe(forkId);
    expect(copied.id).not.toBe(shotId);
    expect(copied.layers).toHaveLength(1);
    const outActor = reopened.characters[0]!;
    const outMotion = reopened.universalMotions![0]!;
    expect(outActor.id).not.toBe(characterId);
    expect(outMotion.id).not.toBe(motion.id);
    expect(outActor).toMatchObject({ bones: [{ id: boneId, semanticSlot: 'torso' }],
      bindPose: { [boneId]: { x: 0, y: 0, rotationDeg: 0 } },
      universalMotionMappings: [{ universalMotionId: outMotion.id }] });
    const switched = editShotTake(reopened, copied.id, { kind: 'switch', takeId: copyAlternate.id });
    const changed = switched.shots[0]!;
    const importedBg = receipt.importedAssets.find(asset => asset.name === 'MountainBg')!;
    expect(importedBg.id).not.toBe(bgAssetId);
    expect(scanAssetReferences(reopened, importedBg.id)).toEqual([expect.objectContaining({ path: expect.stringContaining('shotTakes') })]);
    expect(changed.layers).toMatchObject([copied.layers[0], { source: { kind: 'asset', assetId: importedBg.id } }]);
    expect(changed.timelineEvents[0]?.id).toBe(copied.timelineEvents[0]?.id);
    const evt = changed.timelineEvents.find(event => event.startMs === 1000)!;
    expect(readDesktopActionSource(switched, { shotId: changed.id, layerId: changed.layers[0]!.id, eventId: evt.id }))
      .toMatchObject({ characterId: outActor.id, editable: true, shotRange: { startMs: 1000 },
        action: { instanceScope: { layerId: changed.layers[0]!.id } },
        source: { boneTracks: expect.arrayContaining([expect.objectContaining({ boneId, property: 'transform.rotationDeg',
          keys: expect.arrayContaining([expect.objectContaining({ value: 65 })]) })]) } });
    expect(copied.timelineEvents).not.toContainEqual(expect.objectContaining({ startMs: 1000 }));
    await projectService.save(targetRoot, switched);
    const saved = (await projectService.openReadOnly(targetRoot)).project;
    expect(editShotTake(saved, copied.id, { kind: 'switch', takeId: copySet.activeId }).shots[0]).toEqual(copied);
    expect(await readFile(path.join(sourceRoot, 'project.json'), 'utf8')).toBe(sourceBytes);
  });

  it('copies editable recurring expression and action rules to disk with independent complete Shot identities', async () => {
    const dir = await makeTempDir('panda-whole-shot-recurring-');
    const { sourceRoot, sourceProject, characterId } = await createSourceFixture(dir);
    const actor = sourceProject.characters[0]!;
    if (actor.mode !== 'adaptive-parts' || !actor.defaultExpressionId) throw new Error('Expected an expressive parts actor');
    const initialExpression = actor.expressions![0]!;
    const closedExpression = { ...initialExpression, id: randomUUID(), name: '闭眼' };
    const actionId = randomUUID();
    const prepared = ProjectSchema.parse({
      ...sourceProject, characters: [{
        ...actor, expressions: [...actor.expressions!, closedExpression],
        faceBinding: { targetPartId: actor.parts[0]!.partId, replacePartIds: [],
          anchorRect: { x: 0, y: 0, width: 100, height: 100 },
          placement: { offsetX: 0, offsetY: 0, scale: 1, rotationDeg: 0, flipX: false } },
        actions: [{
          id: actionId, kind: 'layered', name: '待机动作',
          tracks: [{ partId: actor.parts[0]!.partId, property: 'transform.rotationDeg',
            keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' },
              { timeMs: 500, value: 20, interpolationToNext: 'linear' }] }],
        }],
      }],
    });
    const shots = new ShotService(), layers = new LayerService();
    let fixture = prepared;
    for (const name of ['眨眼与待机 A', '眨眼与待机 B', '旧规则残留']) {
      fixture = shots.create(fixture, { name, durationMs: 2000 });
      fixture = layers.createFromAdaptiveCharacter(fixture, fixture.shots.at(-1)!.id, characterId, { x: 300, y: 300 }).project;
    }
    const missingReturn = randomUUID();
    for (const shot of fixture.shots) {
      const layerId = shot.layers[0]!.id;
      fixture = applyRecurringPerformanceRule(fixture, shot.id, {
        id: randomUUID(), layerId, name: '周期眨眼', kind: 'expression', expressionId: closedExpression.id,
        returnExpressionId: initialExpression.id, startMs: 0, endMs: 200, intervalMs: 200, holdMs: 40, enabled: true,
      }).project;
      fixture = applyRecurringPerformanceRule(fixture, shot.id, {
        id: randomUUID(), layerId, name: '周期待机', kind: 'action', actionId,
        startMs: 0, endMs: 1000, intervalMs: 400, holdMs: 100, enabled: false,
      }).project;
    }
    const [first, second, invalid] = fixture.shots;
    const source = ProjectSchema.parse({ ...fixture, shots: [first, second, {
      ...invalid!, recurringRules: invalid!.recurringRules!.map(rule => rule.kind === 'expression'
        ? { ...rule, returnExpressionId: missingReturn } : rule),
    }] });
    const document = JSON.stringify(source);
    await writeFile(path.join(sourceRoot, 'project.json'), document);
    const projectService = new ProjectService();
    const targetRoot = path.join(dir, 'target.pandastage');
    const { project } = await projectService.create(targetRoot, { name: '周期表演目标' });
    const scope = { projectRoot: targetRoot, project, baseRevision: 0, openInstanceId: 8 };
    const importer = new ProjectResourceImportService({ projectService,
      getCurrentProjectSnapshot: () => ({ project, revision: 0, openInstanceId: 8 }) });
    const choice = await importer.selectSourceProject(scope, sourceRoot, false, true);
    if (!choice.ok || choice.status !== 'selected') throw new Error('No formal source.');
    expect(choice.items.filter(item => item.kind === 'whole-shot')).toMatchObject([
      { id: first!.id, supported: true }, { id: second!.id, supported: true }, {
        id: invalid!.id, supported: false, reason: expect.stringContaining('周期眨眼'),
      },
    ]);
    const input = { ...scope, sourceToken: choice.sourceToken };
    const incompatible = { ...input, resources: [{ kind: 'whole-shot' as const, id: invalid!.id }] };
    const before = await readFile(path.join(targetRoot, 'project.json'));
    expect(importer.previewImport(incompatible)).toMatchObject({ issues: [
      expect.stringContaining(`不存在的表情（${missingReturn}）。请在来源镜头修复该规则，或跳过这个镜头`),
    ] });
    await expect(importer.importResources(incompatible)).rejects.toThrow(/周期眨眼/);
    expect(await readFile(path.join(targetRoot, 'project.json'))).toEqual(before);

    const valid = { ...input, resources: [first!, second!].map(shot => ({ kind: 'whole-shot' as const, id: shot.id })) };
    expect(importer.previewImport(valid)).toMatchObject({ issues: [], templateCount: 0, wholeShotCount: 2 });
    const receipt = await importer.importResources(valid);
    const reopened = (await projectService.openReadOnly(targetRoot)).project;
    expect(reopened.characters).toHaveLength(1);
    const targetActor = reopened.characters[0]!;
    const targetClosed = targetActor.expressions!.find(expression => expression.name === '闭眼')!;
    const targetAction = targetActor.actions![0]!;
    expect(targetActor.id).not.toBe(characterId);
    expect(targetClosed.id).not.toBe(closedExpression.id);
    expect(targetActor.defaultExpressionId).not.toBe(initialExpression.id);
    expect(targetAction.id).not.toBe(actionId);
    const allTargetRuleIds = new Set<string>();
    for (const [index, transferred] of reopened.shots.entries()) {
      const authored = [first!, second!][index]!;
      const [blink, idle] = transferred.recurringRules!;
      expect(transferred.id).toBe(receipt.wholeShotResults![index]!.targetId);
      expect(transferred.id).not.toBe(authored.id);
      expect(transferred.layers[0]!.id).not.toBe(authored.layers[0]!.id);
      expect(transferred.layers[0]!.source).toMatchObject({ kind: 'character', characterId: targetActor.id });
      expect(transferred.recurringRules).toEqual([
        { ...authored.recurringRules![0], id: blink!.id, layerId: transferred.layers[0]!.id,
          expressionId: targetClosed.id, returnExpressionId: targetActor.defaultExpressionId },
        { ...authored.recurringRules![1], id: idle!.id, layerId: transferred.layers[0]!.id, actionId: targetAction.id },
      ]);
      expect(transferred.timelineEvents).toEqual(authored.timelineEvents.map((event, i) => ({
        ...event, id: transferred.timelineEvents[i]!.id, layerId: transferred.layers[0]!.id,
        expressionId: i === 0 ? targetClosed.id : targetActor.defaultExpressionId,
      })));
      expect(evaluateShotAtTime(transferred, 0, reopened).layers[0]!.currentExpressionId).toBe(targetClosed.id);
      expect(evaluateShotAtTime(transferred, 80, reopened).layers[0]!.currentExpressionId).toBe(targetActor.defaultExpressionId);
      for (const [ruleIndex, rule] of transferred.recurringRules!.entries()) {
        expect(rule.id).not.toBe(authored.recurringRules![ruleIndex]!.id);
        allTargetRuleIds.add(rule.id);
      }
      const edited = applyRecurringPerformanceRule(reopened, transferred.id, { ...idle!, enabled: true, startMs: 200 });
      const changed = edited.project.shots[index]!;
      expect(changed.recurringRules).toContainEqual({ ...idle, enabled: true, startMs: 200 });
      expect(changed.timelineEvents.filter(event => edited.createdEventIds.includes(event.id))).toMatchObject([
        { type: 'character-action', actionId: targetAction.id, layerId: idle!.layerId, startMs: 200, endMs: 300 },
        { type: 'character-action', actionId: targetAction.id, layerId: idle!.layerId, startMs: 600, endMs: 700 },
      ]);
      expect(evaluateShotAtTime(transferred, 250, reopened).layers[0]!.layeredCharacterAction).toBeUndefined();
      expect(evaluateShotAtTime(changed, 250, edited.project).layers[0]!.layeredCharacterAction?.action.id).toBe(targetAction.id);
    }
    expect(allTargetRuleIds.size).toBe(4);
    expect(await readFile(path.join(sourceRoot, 'project.json'), 'utf8')).toBe(document);
  });

  it('replaces a compatible plain character only in a complete Shot copy and keeps the original performance', async () => {
    const dir = await makeTempDir('panda-whole-shot-actor-');
    const { sourceRoot, sourceProject, characterId: rigId, bgAssetId, propAssetId } = await createSourceFixture(dir);
    const characters = new CharacterService();
    const first = characters.create(sourceProject, { name: '原来演员', expressions: [{ name: '默认', assetId: bgAssetId }] });
    const second = characters.create(first, { name: '客串演员', expressions: [{ name: '默认', assetId: propAssetId }] });
    const oldActor = first.characters.at(-1)!, newActor = second.characters.at(-1)!;
    if (oldActor.mode !== 'single-image') throw Error('Expected a plain character.');
    const seeded = new ShotService().create(second, { name: '原来演出', durationMs: 2400 });
    const shotId = seeded.shots[0]!.id;
    const placed = new LayerService().createFromAsset(seeded, shotId, {
      version: 2, type: 'character-expression', characterId: oldActor.id, expressionId: oldActor.defaultExpressionId,
      assetId: bgAssetId, position: { x: 350, y: 450 },
    });
    const voices = new DialogueService();
    const pending = voices.create(placed.project, {
      shotId, characterId: oldActor.id, pointTimeMs: 620, text: '还没结束。',
    });
    const authored = voices.update(pending, { shotId, dialogueId: pending.shots[0]!.dialogues[0]!.id, speakerLayerId: placed.layer.id });
    const recording = await readFile(path.resolve('tests/fixtures/assets/熊猫 声音.wav'));
    const audioId = randomUUID(), lineId = authored.shots[0]!.dialogues[0]!.id;
    await writeFile(path.join(sourceRoot, 'assets', 'actor.wav'), recording);
    const ready = voices.setTiming({ ...authored, assets: [...authored.assets, {
      id: audioId, name: '旧演员录音', kind: 'audio', relativePath: 'assets/actor.wav',
      mimeType: 'audio/wav', durationMs: 250, sha256: sha256(recording),
    }] }, { shotId, dialogueId: lineId, startMs: 620, endMs: 780 });
    const withVoice = voices.bindAudio(ready, { shotId, dialogueId: lineId, assetId: audioId, sourceStartMs: 40, sourceEndMs: 200 });
    const source = ProjectSchema.parse({ ...withVoice, shots: withVoice.shots.map(shot => ({
      ...shot, timelineEvents: [{ type: 'move', id: randomUUID(), layerId: placed.layer.id, startMs: 300, endMs: 550,
        from: { x: 350, y: 450 }, to: { x: 530, y: 470 }, easing: 'linear' }],
    })) });
    const sourceDocument = JSON.stringify(source);
    await writeFile(path.join(sourceRoot, 'project.json'), sourceDocument);
    const projectService = new ProjectService(), targetRoot = path.join(dir, 'target.pandastage');
    const { project } = await projectService.create(targetRoot, { name: '客串实验场' });
    const scope = { projectRoot: targetRoot, project, baseRevision: 0, openInstanceId: 8 };
    const importer = new ProjectResourceImportService({ projectService,
      getCurrentProjectSnapshot: () => ({ project, revision: 0, openInstanceId: 8 }) });
    const choice = await importer.selectSourceProject(scope, sourceRoot, false, true);
    if (!choice.ok || choice.status !== 'selected') throw Error('Expected a source selection.');
    const input = { ...scope, sourceToken: choice.sourceToken, resources: [{ kind: 'whole-shot' as const, id: shotId,
      actorOverrides: [{ layerId: placed.layer.id, characterId: newActor.id, voice: 'clear' as const }],
    }] };
    expect(importer.previewImport({ ...input, resources: [{ ...input.resources[0]!,
      actorOverrides: [{ ...input.resources[0]!.actorOverrides[0]!, characterId: rigId }],
    }] })).toMatchObject({ ok: true, issues: [expect.stringContaining('找不到')] });
    expect(importer.previewImport(input)).toMatchObject({ ok: true, wholeShotCount: 1, issues: [] });
    await importer.importResources(input);
    const reopened = (await projectService.openReadOnly(targetRoot)).project;
    const after = reopened.shots[0]!, imported = reopened.characters[0]!;
    expect(reopened.characters.map(actor => actor.name)).toEqual([newActor.name]);
    const layer = after.layers[0]!;
    expect(layer).toMatchObject({ source: { kind: 'character', characterId: imported.id }, x: 350, y: 450 });
    expect(layer.id).not.toBe(placed.layer.id);
    expect(after.timelineEvents).toMatchObject([{ type: 'move', layerId: layer.id, startMs: 300, endMs: 550,
      to: { x: 530, y: 470 } }]);
    expect(after.dialogues[0]).toMatchObject({ characterId: imported.id, speakerLayerId: layer.id,
      voiceProfileId: imported.defaultVoiceProfileId, text: '还没结束。', startMs: 620, endMs: 780 });
    expect(after.audioClips).toEqual([]);
    expect(reopened.assets.some(asset => asset.kind === 'audio')).toBe(false);
    expect(await readFile(path.join(sourceRoot, 'project.json'), 'utf8')).toBe(sourceDocument);
  });

  it('copies one independent shared scene for complete Shots and keeps per-Shot overrides live', async () => {
    const dir = await makeTempDir('panda-whole-shared-scene-');
    const { sourceRoot, sourceProject, bgAssetId, propAssetId } = await createSourceFixture(dir);
    const shots = new ShotService(), layers = new LayerService();
    const seeded = shots.create(sourceProject, { name: '继承镜', durationMs: 2000 });
    const firstId = seeded.shots[0]!.id;
    const withLayer = layers.createFromAsset(seeded, firstId, {
      version: 2, type: 'asset-image', assetId: bgAssetId, position: { x: 340, y: 240 },
    }).project;
    const localId = withLayer.shots[0]!.layers[0]!.id;
    const extracted = extractSharedSceneFromShot(withLayer, firstId, { name: '片场', layerIds: [localId] }).project;
    const duplicated = shots.duplicate(extracted, firstId, { preserveSharedSceneLink: true });
    const scene = duplicated.sharedScenes![0]!;
    const member = scene.members[0]!;
    // Both local sources override the shared source. The shared-only image
    // still has to be transferred, even though no current shot uses it.
    const source = ProjectSchema.parse({ ...duplicated, shots: duplicated.shots.map((shot, index) => ({
      ...shot,
      layers: shot.layers.map(layer => ({
        ...layer, ...(index ? { x: 810 } : {}), source: { ...layer.source, assetId: propAssetId },
      })),
      sharedSceneLink: { ...shot.sharedSceneLink!,
        memberOverrides: { [member.memberId]: index ? ['source', 'transform'] : ['source'] },
        ...(index ? { cameraOverridden: true } : {}),
      },
    })) });
    const original = JSON.stringify(source);
    await writeFile(path.join(sourceRoot, 'project.json'), original);
    const projectService = new ProjectService(), targetRoot = path.join(dir, 'target.pandastage');
    const { project } = await projectService.create(targetRoot, { name: '另一剧组' });
    const scope = { projectRoot: targetRoot, project, baseRevision: 0, openInstanceId: 8 };
    const importer = new ProjectResourceImportService({ projectService,
      getCurrentProjectSnapshot: () => ({ project, revision: 0, openInstanceId: 8 }) });
    const choice = await importer.selectSourceProject(scope, sourceRoot, false, true);
    if (!choice.ok || choice.status !== 'selected') throw new Error('No formal source.');
    const input = { ...scope, sourceToken: choice.sourceToken,
      resources: source.shots.map(shot => ({ kind: 'whole-shot' as const, id: shot.id })) };
    expect(importer.previewImport(input)).toMatchObject({ ok: true, wholeShotCount: 2, issues: [] });
    await importer.importResources(input);
    const reopened = (await projectService.openReadOnly(targetRoot)).project;
    expect(reopened.sharedScenes).toHaveLength(1);
    const targetScene = reopened.sharedScenes![0]!, targetMember = targetScene.members[0]!;
    expect(targetScene.id).not.toBe(scene.id);
    expect(targetMember.memberId).not.toBe(member.memberId);
    const bg = reopened.assets.find(asset => asset.name === 'MountainBg')!;
    const prop = reopened.assets.find(asset => asset.name === 'SwordProp')!;
    expect(targetMember.source).toMatchObject({ kind: 'asset', assetId: bg.id });
    expect(bg.id).not.toBe(bgAssetId);
    expect(await readFile(path.join(targetRoot, bg.relativePath))).toEqual(TINY_PNG_B);
    expect(reopened.shots.map(shot => shot.layers[0]!.id)).not.toEqual(source.shots.map(shot => shot.layers[0]!.id));
    for (const shot of reopened.shots) {
      expect(shot.sharedSceneLink).toMatchObject({
        sharedSceneId: targetScene.id, memberLayerIds: { [targetMember.memberId]: shot.layers[0]!.id },
      });
      expect(shot.layers[0]!.source).toMatchObject({ kind: 'asset', assetId: prop.id });
    }
    expect(reopened.shots[1]!.sharedSceneLink).toMatchObject({ cameraOverridden: true,
      memberOverrides: { [targetMember.memberId]: ['source', 'transform'] } });
    const updated = updateSharedSceneMember(reopened, targetScene.id, targetMember.memberId, { x: 540 });
    expect(updated.project.shots.map(shot => shot.layers[0]!.x)).toEqual([540, 810]);
    const library = new LocalResourceLibraryService(projectService);
    const catalog = path.join(dir, 'library');
    await mkdir(catalog);
    const published = await library.publishResource({ libraryDirectory: catalog, sourceProjectRoot: sourceRoot,
      resource: { kind: 'shared-scene', id: scene.id } });
    const standalone = await projectService.createAt(dir, 'standalone', { name: '独立片场' });
    let libraryScope = { projectRoot: standalone.projectRoot, project: standalone.project, baseRevision: 0, openInstanceId: 9 };
    const readSnapshot = () => ({ ...libraryScope, revision: libraryScope.baseRevision });
    const libraryImporter = new ProjectResourceImportService({ projectService, getCurrentProjectSnapshot: readSnapshot });
    const picked = await runLibraryOperation({ library, resources: libraryImporter, readSnapshot }, catalog,
      { kind: 'select', entryId: published.entry.id, mode: 'follow' }, libraryScope);
    if (!picked.selection?.ok || picked.selection.status !== 'selected') throw new Error('No standalone scene.');
    const sceneInput = { ...libraryScope, sourceToken: picked.selection.sourceToken, resources: [{ kind: 'shared-scene' as const, id: scene.id }] };
    expect(libraryImporter.previewImport(sceneInput)).toMatchObject({ ok: true, assetCount: 1 });
    const imported = await libraryImporter.importResources(sceneInput);
    const standaloneScene = (await projectService.openReadOnly(standalone.projectRoot)).project;
    expect(standaloneScene.shots).toEqual([]);
    const standaloneArt = standaloneScene.assets[0]!;
    expect(standaloneArt.name).toBe('MountainBg');
    expect(standaloneScene.sharedScenes?.[0]?.members[0]?.source).toMatchObject({ kind: 'asset', assetId: standaloneArt.id });
    expect(standaloneScene.sharedScenes?.[0]?.id).not.toBe(scene.id);
    const fresh = standaloneScene.sharedScenes![0]!;
    const linked = createShotFromSharedScene(standaloneScene, fresh.id, { name: '实例' });
    const editedSource = updateSharedSceneMember(source, scene.id, member.memberId, { x: 620 }).project;
    await writeFile(path.join(sourceRoot, 'project.json'), JSON.stringify(editedSource));
    const newer = await library.publishResource({ libraryDirectory: catalog, sourceProjectRoot: sourceRoot,
      resource: { kind: 'shared-scene', id: scene.id } });
    const localRevision = imported.savedRevision + 1;
    const stored = await projectService.save(standalone.projectRoot, linked.project, localRevision);
    libraryScope = { ...libraryScope, baseRevision: localRevision, project: stored.project };
    const lease = stored.project.libraryInstallations?.find(item => item.kind === 'shared-scene');
    if (!lease) throw new Error('Missing persisted scene installation.');
    const update = await runLibraryOperation({ library, resources: libraryImporter, readSnapshot }, catalog,
      { kind: 'sync-installation', installationId: lease.id }, libraryScope);
    if (!update.selection?.ok || update.selection.status !== 'selected' || !update.selection.recommendedResource)
      throw new Error('No compatible scene update.');
    const upgraded = await libraryImporter.importResources({ ...libraryScope, sourceToken: update.selection.sourceToken,
      resources: [update.selection.recommendedResource] });
    expect(upgraded.project.sharedScenes).toMatchObject([{ id: fresh.id, members: [{ memberId: fresh.members[0]!.memberId, x: 620 }] }]);
    expect(upgraded.project.shots[0]?.layers[0]).toMatchObject({ id: linked.shot.layers[0]!.id, x: 620 });
    expect(upgraded.project.assets).toHaveLength(1);
    expect(upgraded.project.libraryInstallations?.[0]?.versionId).toBe(newer.version.id);
    await writeFile(path.join(sourceRoot, 'project.json'), original);
    expect(await readFile(path.join(sourceRoot, 'project.json'), 'utf8')).toBe(original);
  });

  it('imports a template as a reusable structure without creating a Shot, with remapped local dependencies', async () => {
    const dir = await makeTempDir('panda-retain-shot-template-');
    const { sourceRoot, sourceProject, bgAssetId } = await createSourceFixture(dir);
    const shots = new ShotService();
    const seeded = shots.create(sourceProject, { name: 'Sample', durationMs: 2600 });
    const shotId = seeded.shots[0]!.id;
    const layerService = new LayerService();
    const layer = layerService.createFromAsset(seeded, shotId, { version: 2, type: 'asset-image', assetId: bgAssetId, position: { x: 200, y: 300 } });
    const source = shots.saveShotTemplate(layer.project, shotId, { name: 'Workshop structure' });
    const template = source.shotTemplates![0]!;
    const sourceDocument = JSON.stringify(source);
    await writeFile(path.join(sourceRoot, 'project.json'), sourceDocument);
    const projectService = new ProjectService();
    const targetRoot = path.join(dir, 'target.pandastage');
    const { project } = await projectService.create(targetRoot, { name: 'Retained template test' });
    const scope = { projectRoot: targetRoot, project, baseRevision: 0, openInstanceId: 8 };
    const importer = new ProjectResourceImportService({
      projectService, getCurrentProjectSnapshot: () => ({ project, revision: 0, openInstanceId: 8 }),
    });
    const selection = await importer.selectSourceProject(scope, sourceRoot);
    if (!selection.ok || selection.status !== 'selected') throw new Error('No source selection.');
    const request = { ...scope, sourceToken: selection.sourceToken,
      resources: [{ kind: 'shot-template' as const, id: template.id, templateMode: 'retain' as const }] };
    const beforeFiles = await readdir(path.join(targetRoot, 'assets'));
    expect(importer.previewImport(request)).toMatchObject({
      ok: true, selectedCount: 1, retainedTemplateCount: 1, instantiatedShotCount: 0,
      retainedTemplates: [{ sourceId: template.id, sourceName: 'Workshop structure', proposedName: 'Workshop structure' }],
    });
    expect(await readdir(path.join(targetRoot, 'assets'))).toEqual(beforeFiles);
    const result = await importer.importResources(request);
    expect(result.createdShotIds).toEqual([]);
    expect(result.importedShotTemplateIds).toHaveLength(1);
    expect(ProjectResourceImportApplyResponseSchema.parse({ ...result, ok: true, status: 'completed' }))
      .toMatchObject({ importedShotTemplateIds: result.importedShotTemplateIds });
    const reopened = (await projectService.openReadOnly(targetRoot)).project;
    expect(reopened.shots).toEqual(project.shots);
    const retained = reopened.shotTemplates?.find(item => item.id === result.importedShotTemplateIds![0]);
    expect(retained).toMatchObject({ name: template.name, snapshot: { durationMs: 2600 } });
    expect(retained?.id).not.toBe(template.id);
    expect(retained?.snapshot.layers[0]!.id).not.toBe(template.snapshot.layers[0]!.id);
    const importedAsset = result.importedAssets.find(asset => asset.sha256 === sha256(TINY_PNG_B));
    expect(importedAsset?.id).not.toBe(bgAssetId);
    expect(retained?.snapshot.layers[0]?.source).toEqual({ kind: 'asset', assetId: importedAsset?.id });
    expect(await readFile(path.join(targetRoot, importedAsset!.relativePath))).toEqual(TINY_PNG_B);
    const used = shots.createShotFromTemplate(reopened, retained!.id).shots.at(-1)!;
    expect(used.layers[0]?.id).not.toBe(retained?.snapshot.layers[0]!.id);
    expect(used.layers[0]?.source).toEqual({ kind: 'asset', assetId: importedAsset?.id });
    expect(await readFile(path.join(sourceRoot, 'project.json'), 'utf8')).toBe(sourceDocument);
  });

  it('imports a standalone animation segment with its remapped definition and no source Shot or unrelated Character', async () => {
    const dir = await makeTempDir('panda-animation-segment-import-');
    const { sourceRoot, sourceProject, graphicId } = await createSourceFixture(dir);
    const layer = new LayerService();
    const range = { firstFrame: 0, lastFrame: 0 };
    const playback = { mode: 'loop' as const, endBehavior: 'hold' as const };
    const source = layer.saveAnimationSegment(sourceProject, { animationId: graphicId, name: 'Reusable segment', range, playback,
      position: { x: 220, y: 280 } });
    const segment = source.animationSegments![0]!;
    const frozenSource = JSON.stringify(source);
    await writeFile(path.join(sourceRoot, 'project.json'), frozenSource);
    const projectService = new ProjectService();
    const targetRoot = path.join(dir, 'target.pandastage');
    const { project } = await projectService.create(targetRoot, { name: 'Standalone segment target' });
    const scope = { projectRoot: targetRoot, project, baseRevision: 0, openInstanceId: 8 };
    const importer = new ProjectResourceImportService({
      projectService, getCurrentProjectSnapshot: () => ({ project, revision: 0, openInstanceId: 8 }),
    });
    const choice = await importer.selectSourceProject(scope, sourceRoot);
    if (!choice.ok || choice.status !== 'selected') throw new Error('No source selection.');
    expect(choice.items).toContainEqual(expect.objectContaining({
      id: segment.id, kind: 'animation-segment', dependencyAnimationCount: 1, supported: true,
    }));
    const request = { ...scope, sourceToken: choice.sourceToken, resources: [{ kind: 'animation-segment' as const, id: segment.id }] };
    expect(importer.previewImport(request)).toMatchObject({ ok: true, animationSegmentCount: 1, animationCount: 1, characterCount: 0 });
    const result = await importer.importResources(request);
    expect(result.importedAnimationSegmentIds).toHaveLength(1);
    expect(ProjectResourceImportApplyResponseSchema.parse({ ...result, ok: true, status: 'completed' }))
      .toMatchObject({ importedAnimationSegmentIds: result.importedAnimationSegmentIds });
    expect(result.createdShotIds).toEqual([]);
    const reopened = (await projectService.openReadOnly(targetRoot)).project;
    expect(reopened.shots).toEqual(project.shots);
    expect(reopened.characters).toEqual(project.characters);
    const copied = reopened.animationSegments?.[0];
    const definition = result.importedAnimations[0]!;
    expect(definition.id).not.toBe(graphicId);
    expect(copied).toMatchObject({ id: result.importedAnimationSegmentIds![0], range, playback, animationId: definition.id,
      position: { x: 220, y: 280 } });
    expect(copied?.id).not.toBe(segment.id);
    const svg = result.importedAssets.find(asset => asset.sha256 === sha256(TINY_SVG));
    expect(await readFile(path.join(targetRoot, svg!.relativePath))).toEqual(TINY_SVG);
    const withShot = new ShotService().create(reopened, { name: 'Using imported segment', durationMs: 2000 });
    const placed = layer.placeAnimationSegment(withShot, withShot.shots.at(-1)!.id, copied!.id, 500);
    expect(placed.layer).toMatchObject({ source: { kind: 'animation', animationId: definition.id }, startTimeMs: 500,
      animationSourceRange: range, animationPlayback: playback, x: 220, y: 280 });
    expect(await readFile(path.join(sourceRoot, 'project.json'), 'utf8')).toBe(frozenSource);
  });

  it('imports a recipe and its motion dependency once, retaining target bindings and unrelated media policy', async () => {
    const dir = await makeTempDir('panda-recipe-import-');
    const { sourceRoot, sourceProject, propAssetId } = await createSourceFixture(dir);
    const preset = { id: randomUUID(), name: 'Orbit nudge', durationFrames: 12,
      tracks: [{ property: 'transform.offsetX' as const,
        keys: [{ frameOffset: 0, value: 0, interpolationToNext: 'linear' as const },
          { frameOffset: 12, value: 45, interpolationToNext: 'linear' as const }] }] };
    const motion = { id: randomUUID(), kind: 'motion' as const, offsetMs: 125, presetId: preset.id };
    const expression = { id: randomUUID(), kind: 'expression' as const, offsetMs: 750, durationMs: 250, preferredName: '惊讶' };
    const recipe = { id: randomUUID(), name: 'Reveal reaction', steps: [motion, expression] };
    const missing = randomUUID();
    const brokenRecipe = { id: randomUUID(), name: 'Missing dependency', steps: [{ ...motion, id: randomUUID(), presetId: missing }] };
    const source = ProjectSchema.parse({ ...sourceProject, userMotionPresets: [preset], actionRecipes: [recipe, brokenRecipe] });
    const sourceDocument = JSON.stringify(source);
    await writeFile(path.join(sourceRoot, 'project.json'), sourceDocument);
    const projectService = new ProjectService();
    const targetRoot = path.join(dir, 'target.pandastage');
    const target = await projectService.create(targetRoot, { name: 'Standalone recipe target' });
    // Same names and a different payload: target must not be mistaken for the source dependency.
    const targetPreset = { ...preset, id: randomUUID(), durationFrames: 18,
      tracks: preset.tracks.map(track => ({ ...track, keys: [track.keys[0]!, { ...track.keys[1]!, frameOffset: 18, value: 88 }] })) };
    const targetRecipe = { ...recipe, id: randomUUID(), steps: [{ ...motion, id: randomUUID(), presetId: targetPreset.id }] };
    const project = ProjectSchema.parse({ ...target.project, userMotionPresets: [targetPreset], actionRecipes: [targetRecipe] });
    await writeFile(path.join(targetRoot, 'project.json'), JSON.stringify(project));
    const scope = { projectRoot: targetRoot, project, baseRevision: 0, openInstanceId: 10 };
    const importer = new ProjectResourceImportService({
      projectService, getCurrentProjectSnapshot: () => ({ project, revision: 0, openInstanceId: 10 }),
    });
    const selected = await importer.selectSourceProject(scope, sourceRoot);
    if (!selected.ok || selected.status !== 'selected') throw new Error('No selectable source.');
    expect(selected.items).toContainEqual(expect.objectContaining({ id: recipe.id, kind: 'action-recipe', supported: true,
      hasNameConflict: true, dependencyMotionPresetCount: 1, requiredTargetBindingCount: 1 }));
    expect(selected.items).toContainEqual(expect.objectContaining({ id: brokenRecipe.id, supported: false, reason: expect.stringContaining(missing) }));
    const base = { ...scope, sourceToken: selected.sourceToken };
    const recipeRow = { kind: 'action-recipe' as const, id: recipe.id };
    expect(importer.previewImport({ ...base, resources: [recipeRow] })).toMatchObject({
      ok: true, actionRecipeCount: 1, motionPresetCount: 1, newFileCount: 0,
    });
    const brokenRequest = { ...base, resources: [{ ...recipeRow, id: brokenRecipe.id }] };
    expect(importer.previewImport(brokenRequest)).toMatchObject({ ok: true, issues: [expect.stringContaining(missing)] });
    await expect(importer.importResources(brokenRequest)).rejects.toMatchObject({ code: 'PROJECT_RESOURCE_SELECTION_UNSUPPORTED' });
    expect((await projectService.openReadOnly(targetRoot)).project).toEqual(project);
    const resources = [recipeRow, { kind: 'motion-preset' as const, id: preset.id }, { kind: 'image' as const, id: propAssetId }];
    expect(importer.previewImport({ ...base, resources })).toMatchObject({ ok: true, actionRecipeCount: 1, motionPresetCount: 1, newFileCount: 1 });
    const result = await importer.importResources({ ...base, resources });
    const parsed = ProjectResourceImportApplyResponseSchema.parse({ ...result, ok: true, status: 'completed' });
    expect(parsed).toMatchObject({ importedMotionPresetIds: [expect.any(String)], importedActionRecipeIds: [expect.any(String)] });
    expect(result.createdShotIds).toEqual([]);
    const reopened = (await projectService.openReadOnly(targetRoot)).project;
    expect(reopened.userMotionPresets).toHaveLength(2);
    expect(reopened.actionRecipes).toHaveLength(2);
    expect(reopened.userMotionPresets![0]).toEqual(targetPreset);
    expect(reopened.actionRecipes![0]).toEqual(targetRecipe);
    const imported = reopened.userMotionPresets![1]!;
    const copied = reopened.actionRecipes![1]!;
    expect(imported).toMatchObject({ id: result.importedMotionPresetIds![0], tracks: preset.tracks, durationFrames: 12 });
    expect(imported.id).not.toBe(preset.id);
    expect(imported.name).not.toBe(preset.name);
    expect(copied.name).not.toBe(recipe.name);
    expect(copied.id).toBe(result.importedActionRecipeIds![0]);
    expect(copied.steps).toEqual([
      { ...motion, id: expect.not.stringMatching(motion.id), presetId: imported.id },
      { ...expression, id: expect.not.stringMatching(expression.id) },
    ]);
    expect(reopened.characters).toEqual(project.characters);
    expect(reopened.shots).toEqual(project.shots);
    const asset = result.importedAssets.find(item => item.kind === 'image' && item.usage === 'prop')!;
    expect(await readFile(path.join(targetRoot, asset.relativePath))).toEqual(
      await readFile(path.join(sourceRoot, source.assets.find(item => item.id === propAssetId)!.relativePath)));
    const withShot = new ShotService().create(reopened, { name: 'Apply imported recipe', durationMs: 3000 });
    const shotId = withShot.shots.at(-1)!.id;
    const made = new LayerService().createFromAsset(withShot, shotId, { version: 2, type: 'asset-image', assetId: asset.id, position: { x: 300, y: 200 } });
    const animation = applyActionRecipe(made.project, copied.id, { shotId, layerId: made.layer.id, startMs: 0 }, { [copied.steps[1]!.id]: null });
    const layerAfter = animation.shots.at(-1)!.layers.find(item => item.id === made.layer.id)!;
    expect(layerAfter).not.toEqual(made.layer);
    expect(await readFile(path.join(sourceRoot, 'project.json'), 'utf8')).toBe(sourceDocument);
  });

  it('U5 previews and atomically imports one Graphic character with 301 dependencies', async () => {
    const tempDir = await makeTempDir('panda-wf05-capacity-');
    const source = await createSourceFixture(tempDir);
    const character = source.sourceProject.characters.find((entry) => entry.id === source.characterId)!;
    const body = source.sourceProject.assets.find((asset) => asset.name === 'BodyBitmap')!;
    const extras = Array.from({ length: 299 }, (_, index) => ({
      ...body,
      id: randomUUID(),
      name: `Expression ${index + 1}`,
      relativePath: `assets/expr-${index + 1}.png`,
      sha256: sha256(TINY_PNG_B),
    }));
    for (const asset of extras) {
      await writeFile(path.join(source.sourceRoot, asset.relativePath), TINY_PNG_B);
    }
    const expandedSource = ProjectSchema.parse({
      ...source.sourceProject,
      assets: [...source.sourceProject.assets, ...extras],
      characters: [{
        ...character,
        expressions: [
          ...character.expressions!,
          ...extras.map((asset) => ({ id: randomUUID(), name: asset.name, assetId: asset.id })),
        ],
      }],
    });
    const sourceDocumentPath = path.join(source.sourceRoot, 'project.json');
    const sourceDocument = JSON.stringify(expandedSource);
    await writeFile(sourceDocumentPath, sourceDocument);

    const projectService = new ProjectService();
    const projectRoot = path.join(tempDir, 'target.pandastage');
    const target = await projectService.create(projectRoot, { name: 'Capacity target' });
    const existingBody = { ...body, id: randomUUID(), relativePath: 'assets/existing.png',
      importedImageOrigin: { projectId: source.sourceProject.id, assetId: body.id, version: sha256(TINY_PNG_A) } };
    const existingPath = path.join(projectRoot, existingBody.relativePath);
    await writeFile(existingPath, TINY_PNG_A);
    const project = ProjectSchema.parse({ ...target.project, assets: [existingBody] });
    const service = new ProjectResourceImportService({
      projectService,
      getCurrentProjectSnapshot: () => ({ project, revision: 1 }),
    });
    const targetDocument = path.join(projectRoot, 'project.json');
    const before = await readFile(targetDocument, 'utf8');
    const choose = () => service.selectSourceProject({ projectRoot, project, baseRevision: 1 }, source.sourceRoot);
    const chosen = await choose();
    if (!chosen.ok || chosen.status !== 'selected') throw new Error('expected selected');
    const request = {
      projectRoot, project, baseRevision: 1, sourceToken: chosen.sourceToken,
      resources: [{ kind: 'character' as const, id: source.characterId }],
      reuseIdenticalAssets: true,
    };
    expect(service.previewImport(request)).toMatchObject({
      ok: true, selectedCount: 1, characterCount: 1, assetCount: 301,
      reusableAssetCount: 1, newFileCount: 300, issues: [],
    });
    expect(service.previewImport({ ...request, reuseIdenticalAssets: false }))
      .toMatchObject({ ok: true, newFileCount: 301, issues: [] });
    const assetDir = path.join(projectRoot, 'assets');
    expect(await readdir(assetDir)).toEqual(['existing.png']);
    expect(await readFile(targetDocument, 'utf8')).toBe(before);

    const changedSourcePath = path.join(source.sourceRoot, extras.at(-1)!.relativePath);
    await writeFile(changedSourcePath, TINY_PNG_A);
    await expect(service.importResources(request))
      .rejects.toMatchObject({ code: 'PROJECT_RESOURCE_SOURCE_INVALID', message: expect.stringContaining('重新预览') });
    expect(await readdir(assetDir)).toEqual(['existing.png']);
    expect(await readFile(targetDocument, 'utf8')).toBe(before);

    await writeFile(changedSourcePath, TINY_PNG_B);
    const refreshed = await choose();
    if (!refreshed.ok || refreshed.status !== 'selected') throw new Error('expected refreshed selection');
    const result = await service.importResources({
      ...request, sourceToken: refreshed.sourceToken,
    });
    expect(result.importedAssets).toHaveLength(300);
    expect(result.reusedAssetIds).toEqual([existingBody.id]);
    expect(result.importedCharacters).toHaveLength(1);
    const imported = result.project.characters[0]!;
    expect(imported.id).not.toBe(source.characterId);
    expect(imported.expressions).toHaveLength(300);
    expect(await readdir(assetDir)).toHaveLength(301);
    expect(await readFile(existingPath)).toEqual(TINY_PNG_A);
    expect(await readFile(sourceDocumentPath, 'utf8')).toBe(sourceDocument);
    expect(ProjectSchema.parse(JSON.parse(await readFile(targetDocument, 'utf8')))).toEqual(result.project);
  }, 30_000);

  it('previews only selected-source visuals and renews the session for two consecutive imports', async () => {
    const tempDir = await makeTempDir('panda-p71-renew-');
    const source = await createSourceFixture(tempDir);
    const projectService = new ProjectService();
    const projectRoot = path.join(tempDir, 'target.pandastage');
    const { project } = await projectService.create(projectRoot, { name: 'Target' });
    let current = { project, revision: 0, openInstanceId: 42 };
    const service = new ProjectResourceImportService({ projectService, getCurrentProjectSnapshot: () => current });
    const context = () => ({ projectRoot, project: current.project, baseRevision: current.revision, openInstanceId: current.openInstanceId });
    const chosen = await service.selectSourceProject(context(), source.sourceRoot);
    if (!chosen.ok || chosen.status !== 'selected') throw new Error('expected source selection');
    const background = { kind: 'image' as const, id: source.bgAssetId };
    const prop = { kind: 'image' as const, id: source.propAssetId };
    const sourceFile = path.join(source.sourceRoot, 'project.json');
    const sourceBefore = await readFile(sourceFile, 'utf8');
    const backgroundFile = source.sourceProject.assets.find((asset) => asset.id === background.id)!;
    const image = await service.readResourceVisual({ projectRoot, sourceToken: chosen.sourceToken, resource: background });
    expect(image).toMatchObject({ ok: true, visual: 'direct' });
    if (!image.ok) throw new Error(image.message);
    expect(Buffer.from(image.bytes)).toEqual(await readFile(path.join(source.sourceRoot, backgroundFile.relativePath)));
    await expect(service.readResourceVisual({
      projectRoot, sourceToken: chosen.sourceToken, resource: { kind: 'image', id: randomUUID() },
    })).resolves.toMatchObject({ ok: false });
    expect(await readdir(path.join(projectRoot, 'assets'))).toEqual([]);

    const first = await service.importResources({ ...context(), sourceToken: chosen.sourceToken, resources: [background], continueSource: true });
    expect(first.importedAssets).toHaveLength(1);
    expect(first.continuation?.sourceToken).toBeDefined();
    expect(first.continuation?.sourceToken).not.toBe(chosen.sourceToken);
    current = { ...current, project: first.project, revision: first.savedRevision };
    const next = { ...context(), sourceToken: first.continuation!.sourceToken, resources: [prop] };
    expect(() => service.previewImport({ ...next, sourceToken: chosen.sourceToken })).toThrow();
    expect(service.previewImport(next)).toMatchObject({ ok: true, issues: [] });
    const second = await service.importResources({ ...next, continueSource: true });
    expect(second.importedAssets).toHaveLength(1);
    expect(second.project.assets).toHaveLength(2);
    expect(await readFile(sourceFile, 'utf8')).toBe(sourceBefore);
    expect((await projectService.openReadOnly(projectRoot)).project.assets).toHaveLength(2);
  });

  it('imports Graphic character + background + prop, deduplicates shared Graphic, preserves unsaved target edits, and keeps source immutable', async () => {
    const tempDir = await makeTempDir('panda-wf05-');
    const source = await createSourceFixture(tempDir);
    const sourceJsonBefore = await readFile(
      path.join(source.sourceRoot, 'project.json'),
      'utf8',
    );

    const onProjectOpened = vi.fn();
    const projectService = new ProjectService({ onProjectOpened });
    const targetRoot = path.join(tempDir, 'target.pandastage');
    const targetDoc = await projectService.create(targetRoot, {
      name: 'Target Project B',
    });

    // Simulate an unsaved renderer edit on Target Project B (not yet written to disk!)
    const unsavedTargetProject = ProjectSchema.parse({
      ...targetDoc.project,
      name: 'Target Project B (Unsaved Rename)',
    });
    const currentSnapshot = {
      project: unsavedTargetProject,
      revision: 3,
      openInstanceId: 7,
    };

    const importService = new ProjectResourceImportService({
      projectService,
      getCurrentProjectSnapshot: (root) =>
        path.resolve(root) === path.resolve(targetRoot) ? currentSnapshot : null,
    });

    // 1. Choose source project (read-only)
    const chosen = await importService.selectSourceProject(
      {
        projectRoot: targetRoot,
        project: currentSnapshot.project,
        baseRevision: currentSnapshot.revision,
        openInstanceId: currentSnapshot.openInstanceId,
      },
      source.sourceRoot,
    );
    expect(chosen.ok).toBe(true);
    if (!chosen.ok || chosen.status !== 'selected') throw new Error('expected selected');
    expect(onProjectOpened).not.toHaveBeenCalled();

    // 2. Preview performs zero disk writes
    const targetAssetsBeforePreview = await readdir(
      path.join(targetRoot, 'assets'),
    );
    const preview = importService.previewImport({
      projectRoot: targetRoot,
      project: currentSnapshot.project,
      baseRevision: currentSnapshot.revision,
      openInstanceId: currentSnapshot.openInstanceId,
      sourceToken: chosen.sourceToken,
      resources: [
        { kind: 'character', id: source.characterId },
        { kind: 'animation', id: source.graphicId },
        { kind: 'image', id: source.bgAssetId },
        { kind: 'image', id: source.propAssetId },
      ],
    });
    expect(preview.ok).toBe(true);
    if (preview.ok) {
      expect(preview.characterCount).toBe(1);
      expect(preview.animationCount).toBe(1); // deduplicated!
      expect(preview.assetCount).toBe(4);
    }
    expect(await readdir(path.join(targetRoot, 'assets'))).toEqual(
      targetAssetsBeforePreview,
    );

    // 3. Apply import
    const applied = await importService.importResources({
      projectRoot: targetRoot,
      project: currentSnapshot.project,
      baseRevision: currentSnapshot.revision,
      openInstanceId: currentSnapshot.openInstanceId,
      sourceToken: chosen.sourceToken,
      resources: [
        { kind: 'character', id: source.characterId },
        { kind: 'animation', id: source.graphicId },
        { kind: 'image', id: source.bgAssetId },
        { kind: 'image', id: source.propAssetId },
      ],
    });

    expect(applied.savedRevision).toBe(4);
    expect(applied.importedCharacters).toHaveLength(1);
    expect(applied.importedAnimations).toHaveLength(1);
    expect(applied.importedAssets).toHaveLength(4);
    // Unsaved renderer edit was preserved!
    expect(applied.project.name).toBe('Target Project B (Unsaved Rename)');

    // Target project re-opens cleanly from disk
    const reopened = await projectService.openReadOnly(targetRoot);
    expect(reopened.project.name).toBe('Target Project B (Unsaved Rename)');
    expect(reopened.project.characters).toHaveLength(1);
    expect(reopened.project.animations).toHaveLength(1);
    expect(reopened.project.assets).toHaveLength(4);

    // Source project was never modified and onProjectOpened was never invoked for it
    const sourceJsonAfter = await readFile(
      path.join(source.sourceRoot, 'project.json'),
      'utf8',
    );
    expect(sourceJsonAfter).toBe(sourceJsonBefore);
    expect(onProjectOpened).not.toHaveBeenCalledWith(
      source.sourceRoot,
      expect.anything(),
    );
  });

  it('rolls back ONLY newly copied files on save failure and preserves existing files', async () => {
    const tempDir = await makeTempDir('panda-wf05-rollback-');
    const source = await createSourceFixture(tempDir);

    let failAtomicWrite = false;
    const baseFs = new ProjectFileSystemService();
    const faultyFs = Object.assign(
      Object.create(ProjectFileSystemService.prototype) as ProjectFileSystemService,
      baseFs,
      {
        writeProjectFileAtomically: async (
          projectRoot: string,
          serialized: string,
          guard?: () => void,
        ) => {
          if (failAtomicWrite) {
            throw new Error('Simulated disk full during project.json save');
          }
          return baseFs.writeProjectFileAtomically(projectRoot, serialized, guard);
        },
      },
    );

    const projectService = new ProjectService({ fileSystem: faultyFs });
    const targetRoot = path.join(tempDir, 'target.pandastage');
    const targetDoc = await projectService.create(targetRoot, {
      name: 'Target Rollback Test',
    });

    // Place a pre-existing file in target assets that must NOT be deleted on rollback
    const preExistingPath = path.join(targetRoot, 'assets', 'existing.png');
    await writeFile(preExistingPath, TINY_PNG_B);

    const targetJsonBefore = await readFile(
      path.join(targetRoot, 'project.json'),
      'utf8',
    );

    const importService = new ProjectResourceImportService({
      projectService,
      getCurrentProjectSnapshot: () => ({
        project: targetDoc.project,
        revision: 0,
      }),
    });

    const chosen = await importService.selectSourceProject(
      {
        projectRoot: targetRoot,
        project: targetDoc.project,
        baseRevision: 0,
      },
      source.sourceRoot,
    );
    if (!chosen.ok || chosen.status !== 'selected') throw new Error('expected selected');

    failAtomicWrite = true;
    await expect(
      importService.importResources({
        projectRoot: targetRoot,
        project: targetDoc.project,
        baseRevision: 0,
        sourceToken: chosen.sourceToken,
        resources: [{ kind: 'character', id: source.characterId }],
      }),
    ).rejects.toThrow(ProjectResourceImportServiceError);

    // Newly copied files were rolled back; ONLY pre-existing file remains
    const remainingFiles = await readdir(path.join(targetRoot, 'assets'));
    expect(remainingFiles).toEqual(['existing.png']);
    expect(await readFile(path.join(targetRoot, 'project.json'), 'utf8')).toBe(
      targetJsonBefore,
    );
  });

  it('rejects same-project import and unsafe source asset traversal paths', async () => {
    const tempDir = await makeTempDir('panda-wf05-sec-');
    const source = await createSourceFixture(tempDir);
    const projectService = new ProjectService();
    const targetRoot = path.join(tempDir, 'target.pandastage');
    const targetDoc = await projectService.create(targetRoot, {
      name: 'Target Security Test',
    });

    const importService = new ProjectResourceImportService({
      projectService,
      getCurrentProjectSnapshot: (root) =>
        path.resolve(root) === path.resolve(targetRoot)
          ? { project: targetDoc.project, revision: 0 }
          : null,
    });

    // Same-project import rejected
    await expect(
      importService.selectSourceProject(
        {
          projectRoot: targetRoot,
          project: targetDoc.project,
          baseRevision: 0,
        },
        targetRoot,
      ),
    ).rejects.toMatchObject({
      code: 'PROJECT_RESOURCE_SOURCE_EQUALS_TARGET',
    });

    // Missing/escaped asset file on disk rejected during preflight
    await rm(path.join(source.sourceRoot, 'assets', 'bg.png'));
    const chosen = await importService.selectSourceProject(
      {
        projectRoot: targetRoot,
        project: targetDoc.project,
        baseRevision: 0,
      },
      source.sourceRoot,
    );
    if (!chosen.ok || chosen.status !== 'selected') throw new Error('expected selected');

    await expect(
      importService.importResources({
        projectRoot: targetRoot,
        project: targetDoc.project,
        baseRevision: 0,
        sourceToken: chosen.sourceToken,
        resources: [{ kind: 'image', id: source.bgAssetId }],
      }),
    ).rejects.toMatchObject({
      code: 'PROJECT_RESOURCE_SOURCE_INVALID',
    });
  });

  it('R4: verifies target reuse candidates on disk — reuses intact match, falls back to safe copy when target file is missing or replaced', async () => {
    const tempDir = await makeTempDir('panda-wf05-r4-');
    const source = await createSourceFixture(tempDir);
    const projectService = new ProjectService();

    // Case 1: Intact target file with matching hash -> reused cleanly (no extra copy)
    const intactRoot = path.join(tempDir, 'target-intact.pandastage');
    const intactDoc = await projectService.create(intactRoot, { name: 'Intact Target' });
    await writeFile(path.join(intactRoot, 'assets', 'existing-bg.png'), TINY_PNG_B);
    const existingBgId = randomUUID();
    const intactProject = ProjectSchema.parse({
      ...intactDoc.project,
      assets: [
        {
          id: existingBgId,
          name: 'ExistingBg',
          kind: 'image',
          relativePath: 'assets/existing-bg.png',
          mimeType: 'image/png',
          width: 1,
          height: 1,
          usage: 'background',
          keywords: [],
          sha256: sha256(TINY_PNG_B),
          importedImageOrigin: { projectId: source.sourceProject.id, assetId: source.bgAssetId, version: sha256(TINY_PNG_B) },
        },
      ],
    });
    const intactService = new ProjectResourceImportService({
      projectService,
      getCurrentProjectSnapshot: () => ({ project: intactProject, revision: 1 }),
    });
    const chosenIntact = await intactService.selectSourceProject(
      { projectRoot: intactRoot, project: intactProject, baseRevision: 1 },
      source.sourceRoot,
    );
    if (!chosenIntact.ok || chosenIntact.status !== 'selected') throw new Error('expected selected');
    const intactResult = await intactService.importResources({
      projectRoot: intactRoot,
      project: intactProject,
      baseRevision: 1,
      sourceToken: chosenIntact.sourceToken,
      resources: [{ kind: 'image', id: source.bgAssetId }],
      reuseIdenticalAssets: true,
    });
    expect(intactResult.reusedAssetIds).toEqual([existingBgId]);
    expect(intactResult.importedAssets).toHaveLength(0);
    expect(intactResult.degradedAssetReuseCount).toBe(0);
    expect(await readdir(path.join(intactRoot, 'assets'))).toEqual(['existing-bg.png']);

    // Case 2: Target JSON claims matching sha256, but file on disk is MISSING -> falls back to copying source file
    const missingRoot = path.join(tempDir, 'target-missing.pandastage');
    const missingDoc = await projectService.create(missingRoot, { name: 'Missing Target' });
    const missingAssetId = randomUUID();
    const missingProject = ProjectSchema.parse({
      ...missingDoc.project,
      assets: [
        {
          id: missingAssetId,
          name: 'MissingBgRecord',
          kind: 'image',
          relativePath: 'assets/ghost-bg.png',
          mimeType: 'image/png',
          width: 1,
          height: 1,
          usage: 'background',
          keywords: [],
          sha256: sha256(TINY_PNG_B),
          importedImageOrigin: { projectId: source.sourceProject.id, assetId: source.bgAssetId, version: sha256(TINY_PNG_B) },
        },
      ],
    });
    const missingService = new ProjectResourceImportService({
      projectService,
      getCurrentProjectSnapshot: () => ({ project: missingProject, revision: 1 }),
    });
    const chosenMissing = await missingService.selectSourceProject(
      { projectRoot: missingRoot, project: missingProject, baseRevision: 1 },
      source.sourceRoot,
    );
    if (!chosenMissing.ok || chosenMissing.status !== 'selected') throw new Error('expected selected');
    const missingResult = await missingService.importResources({
      projectRoot: missingRoot,
      project: missingProject,
      baseRevision: 1,
      sourceToken: chosenMissing.sourceToken,
      resources: [{ kind: 'image', id: source.bgAssetId }],
      reuseIdenticalAssets: true,
    });
    expect(missingResult.reusedAssetIds).toEqual([]);
    expect(missingResult.importedAssets).toHaveLength(1);
    expect(missingResult.degradedAssetReuseCount).toBe(1);
    const copiedMissingAsset = missingResult.importedAssets[0]!;
    expect(copiedMissingAsset.id).not.toBe(missingAssetId);
    const copiedMissingBytes = await readFile(
      path.join(missingRoot, copiedMissingAsset.relativePath),
    );
    expect(copiedMissingBytes.equals(TINY_PNG_B)).toBe(true);

    // Case 3: Target JSON claims matching sha256, but file on disk was REPLACED with different bytes -> safe copy without overwriting target file!
    const replacedRoot = path.join(tempDir, 'target-replaced.pandastage');
    const replacedDoc = await projectService.create(replacedRoot, { name: 'Replaced Target' });
    await writeFile(path.join(replacedRoot, 'assets', 'bg.png'), TINY_PNG_B);
    const replacedAssetId = randomUUID();
    const replacedProject = ProjectSchema.parse({
      ...replacedDoc.project,
      assets: [
        {
          id: replacedAssetId,
          name: 'TamperedBgRecord',
          kind: 'image',
          relativePath: 'assets/bg.png',
          mimeType: 'image/png',
          width: 1,
          height: 1,
          usage: 'background',
          keywords: [],
          sha256: sha256(TINY_PNG_B),
          importedImageOrigin: { projectId: source.sourceProject.id, assetId: source.bgAssetId, version: sha256(TINY_PNG_B) },
        },
      ],
    });
    const replacedService = new ProjectResourceImportService({
      projectService,
      getCurrentProjectSnapshot: () => ({ project: replacedProject, revision: 1 }),
    });
    const chosenReplaced = await replacedService.selectSourceProject(
      { projectRoot: replacedRoot, project: replacedProject, baseRevision: 1 },
      source.sourceRoot,
    );
    if (!chosenReplaced.ok || chosenReplaced.status !== 'selected') throw new Error('expected selected');
    const replacedRequest = {
      projectRoot: replacedRoot,
      project: replacedProject,
      baseRevision: 1,
      sourceToken: chosenReplaced.sourceToken,
      resources: [{ kind: 'image' as const, id: source.bgAssetId }],
      reuseIdenticalAssets: true,
    };
    // A legitimate preview can become invalid on disk while its revision and
    // selection stay identical. The actual commit receipt must explain the copy.
    expect(replacedService.previewImport(replacedRequest)).toMatchObject({
      ok: true, reusableAssetCount: 1, newFileCount: 0,
    });
    await writeFile(path.join(replacedRoot, 'assets', 'bg.png'), TINY_PNG_A);
    const replacedResult = await replacedService.importResources(replacedRequest);
    expect(replacedResult.reusedAssetIds).toEqual([]);
    expect(replacedResult.importedAssets).toHaveLength(1);
    expect(replacedResult.degradedAssetReuseCount).toBe(1);
    const copiedReplacedAsset = replacedResult.importedAssets[0]!;
    expect(copiedReplacedAsset.relativePath).not.toBe('assets/bg.png');
    // Original target file on disk is untouched!
    expect(
      (await readFile(path.join(replacedRoot, 'assets', 'bg.png'))).equals(TINY_PNG_A),
    ).toBe(true);
    // Newly copied file contains true source bytes (TINY_PNG_B)!
    expect(
      (await readFile(path.join(replacedRoot, copiedReplacedAsset.relativePath))).equals(
        TINY_PNG_B,
      ),
    ).toBe(true);
  });

  it.each([
    { name: 'explicit copy', reuse: false, target: 'both', added: 2, reused: 0, degraded: 0 },
    { name: 'no matching records', reuse: true, target: 'none', added: 2, reused: 0, degraded: 0 },
    { name: 'all valid', reuse: true, target: 'both', added: 0, reused: 2, degraded: 0 },
    { name: 'one new file', reuse: true, target: 'bg-only', added: 1, reused: 1, degraded: 0 },
    { name: 'one asset with two failed candidates', reuse: true, target: 'failed-bg', added: 1, reused: 1, degraded: 1 },
    { name: 'another candidate remains intact', reuse: true, target: 'alternate-bg', added: 0, reused: 2, degraded: 0 },
  ])('reports actual per-asset copy and reuse counts: $name', async ({ reuse, target, added, reused, degraded }) => {
    const dir = await makeTempDir('panda-import-reuse-receipt-');
    const source = await createSourceFixture(dir);
    const projectService = new ProjectService();
    const projectRoot = path.join(dir, 'target.pandastage');
    const doc = await projectService.create(projectRoot, { name: 'Target' });
    const makeTarget = (sourceId: string, name: string) => {
      const asset = source.sourceProject.assets.find((row) => row.id === sourceId)!;
      if (asset.kind !== 'image') throw new Error('expected fixture image');
      return { ...asset, id: randomUUID(), relativePath: `assets/${name}.png`,
        importedImageOrigin: { projectId: source.sourceProject.id, assetId: sourceId, version: asset.sha256! } };
    };
    const bg = makeTarget(source.bgAssetId, 'bg-existing');
    const alternate = makeTarget(source.bgAssetId, 'bg-alternate');
    const prop = makeTarget(source.propAssetId, 'prop-existing');
    const candidates = target === 'none' ? [] : target === 'bg-only' ? [bg] :
      target === 'failed-bg' || target === 'alternate-bg' ? [bg, alternate, prop] : [bg, prop];
    for (const asset of candidates) {
      await writeFile(path.join(projectRoot, asset.relativePath), asset.id === prop.id ? TINY_PNG_A : TINY_PNG_B);
    }
    const project = ProjectSchema.parse({ ...doc.project, assets: candidates });
    const service = new ProjectResourceImportService({
      projectService, getCurrentProjectSnapshot: () => ({ project, revision: 1 }),
    });
    const context = { projectRoot, project, baseRevision: 1 };
    const chosen = await service.selectSourceProject(context, source.sourceRoot);
    if (!chosen.ok || chosen.status !== 'selected') throw new Error('expected selection');
    const request = { ...context, sourceToken: chosen.sourceToken, reuseIdenticalAssets: reuse,
      resources: [source.bgAssetId, source.propAssetId].map(id => ({ kind: 'image' as const, id })) };
    expect(service.previewImport(request).ok).toBe(true);
    if (target === 'failed-bg' || target === 'alternate-bg')
      await writeFile(path.join(projectRoot, bg.relativePath), TINY_PNG_A);
    if (target === 'failed-bg') await rm(path.join(projectRoot, alternate.relativePath));
    const result = await service.importResources(request);
    const response = ProjectResourceImportApplyResponseSchema.parse({ ok: true, status: 'completed', ...result });
    if (!response.ok) throw new Error('expected successful receipt');
    expect(response.degradedAssetReuseCount).toBe(degraded);
    expect(response.importedAssets).toHaveLength(added);
    expect(response.reusedAssetIds).toHaveLength(reused);
    for (const asset of response.importedAssets) {
      expect(await readFile(path.join(projectRoot, asset.relativePath)))
        .toEqual(asset.kind === 'image' && asset.usage === 'background' ? TINY_PNG_B : TINY_PNG_A);
    }
    const existingCount = candidates.length - (target === 'failed-bg' ? 1 : 0);
    expect(await readdir(path.join(projectRoot, 'assets'))).toHaveLength(existingCount + added);
    if (target === 'failed-bg' || target === 'alternate-bg') {
      expect(await readFile(path.join(projectRoot, bg.relativePath))).toEqual(TINY_PNG_A);
    }
  });

  it('R5: rolls back previously copied batch files and aggregates all residual paths when a later copy throws AssetImportFileSystemCleanupError', async () => {
    const tempDir = await makeTempDir('panda-wf05-r5-');
    const source = await createSourceFixture(tempDir);
    const projectService = new ProjectService();

    // Scenario A: File 1 succeeds, File 2 fails AND its temp cleanup fails -> File 1 is STILL rolled back cleanly!
    const targetRootA = path.join(tempDir, 'target-r5a.pandastage');
    const docA = await projectService.create(targetRootA, { name: 'R5A Target' });
    await writeFile(path.join(targetRootA, 'assets', 'keep-me.png'), TINY_PNG_A);
    const jsonBeforeA = await readFile(path.join(targetRootA, 'project.json'), 'utf8');

    let copyCallA = 0;
    const fsA = new AssetImportFileSystemService({
      beforeFinalize: () => {
        copyCallA += 1;
        if (copyCallA === 2) {
          throw new Error('simulated finalize failure on second file');
        }
      },
      beforeCopyCleanupRemove: () => {
        throw new Error('simulated temp cleanup EPERM on second file');
      },
    });
    const serviceA = new ProjectResourceImportService({
      projectService,
      fileSystem: fsA,
      getCurrentProjectSnapshot: () => ({ project: docA.project, revision: 0 }),
    });
    const chosenA = await serviceA.selectSourceProject(
      { projectRoot: targetRootA, project: docA.project, baseRevision: 0 },
      source.sourceRoot,
    );
    if (!chosenA.ok || chosenA.status !== 'selected') throw new Error('expected selected');

    let caughtA: unknown;
    try {
      await serviceA.importResources({
        projectRoot: targetRootA,
        project: docA.project,
        baseRevision: 0,
        sourceToken: chosenA.sourceToken,
        resources: [
          { kind: 'image', id: source.bgAssetId },
          { kind: 'image', id: source.propAssetId },
        ],
      });
    } catch (error) {
      caughtA = error;
    }
    expect(caughtA).toBeInstanceOf(ProjectResourceImportServiceError);
    const errA = caughtA as ProjectResourceImportServiceError;
    expect(errA.code).toBe('PROJECT_RESOURCE_ROLLBACK_FAILED');
    // Only file 2's temp file remains; file 1 was rolled back and pre-existing keep-me.png is intact!
    expect(errA.residualPaths).toHaveLength(1);
    expect(path.basename(errA.residualPaths[0]!)).toMatch(/^\.asset-import\./u);
    const filesAfterA = await readdir(path.join(targetRootA, 'assets'));
    expect(filesAfterA).toContain('keep-me.png');
    expect(filesAfterA.some((f) => f.includes('bg'))).toBe(false);
    expect(filesAfterA.some((f) => f.includes('prop'))).toBe(false);
    expect(await readFile(path.join(targetRootA, 'project.json'), 'utf8')).toBe(
      jsonBeforeA,
    );

    // Scenario B: File 1's outer rollback ALSO fails -> residualPaths aggregates BOTH inner temp AND outer file 1!
    const targetRootB = path.join(tempDir, 'target-r5b.pandastage');
    const docB = await projectService.create(targetRootB, { name: 'R5B Target' });
    let copyCallB = 0;
    const fsB = new AssetImportFileSystemService({
      beforeFinalize: () => {
        copyCallB += 1;
        if (copyCallB === 2) {
          throw new Error('simulated finalize failure on second file');
        }
      },
      beforeCopyCleanupRemove: () => {
        throw new Error('simulated inner cleanup failure');
      },
      beforeRollbackRemove: () => {
        throw new Error('simulated outer rollback failure on file 1');
      },
    });
    const serviceB = new ProjectResourceImportService({
      projectService,
      fileSystem: fsB,
      getCurrentProjectSnapshot: () => ({ project: docB.project, revision: 0 }),
    });
    const chosenB = await serviceB.selectSourceProject(
      { projectRoot: targetRootB, project: docB.project, baseRevision: 0 },
      source.sourceRoot,
    );
    if (!chosenB.ok || chosenB.status !== 'selected') throw new Error('expected selected');

    let caughtB: unknown;
    try {
      await serviceB.importResources({
        projectRoot: targetRootB,
        project: docB.project,
        baseRevision: 0,
        sourceToken: chosenB.sourceToken,
        resources: [
          { kind: 'image', id: source.bgAssetId },
          { kind: 'image', id: source.propAssetId },
        ],
      });
    } catch (error) {
      caughtB = error;
    }
    expect(caughtB).toBeInstanceOf(ProjectResourceImportServiceError);
    const errB = caughtB as ProjectResourceImportServiceError;
    expect(errB.code).toBe('PROJECT_RESOURCE_ROLLBACK_FAILED');
    expect(errB.residualPaths).toHaveLength(2);
    expect(
      errB.residualPaths.some((p) => path.basename(p).startsWith('.asset-import.')),
    ).toBe(true);
    expect(
      errB.residualPaths.some((p) => path.basename(p).includes('bg')),
    ).toBe(true);
  });
});

it('publishes a real reusable composition package once even when retry arrives after a later save', async () => {
  const { createBlankComposition, saveCompositionContent } = await import('../../src/domain/services/CompositionService');
  const { LayerSchema } = await import('../../src/domain/models/layer');
  const { DEFAULT_PARTICLE_EMITTER } = await import('../../src/domain/models/particleEmitter');
  const dir = await makeTempDir('panda-publish-effect-preset-');
  const source = await createSourceFixture(dir);
  const folder = path.join(dir, 'library');
  await mkdir(folder);
  const blank = createBlankComposition(source.sourceProject, { name: 'Smoke preset', durationMs: 2400, width: 600, height: 400 });
  const particle = LayerSchema.parse({ id: randomUUID(), name: 'Smoke', source: { kind: 'asset', assetId: source.propAssetId },
    x: 120, y: 200, anchor: 'center', zIndex: 0, locked: false, flipX: false,
    particleEmitter: { ...DEFAULT_PARTICLE_EMITTER, mode: 'continuous', seed: 71 },
  });
  const snapshot = saveCompositionContent(blank.project, blank.definition.id, { ...blank.definition.content, layers: [particle] });
  const file = path.join(source.sourceRoot, 'project.json');
  await writeFile(file, JSON.stringify(snapshot));
  const projects = new ProjectService(), library = new LocalResourceLibraryService(projects);
  const operation = { libraryDirectory: folder, sourceProjectRoot: source.sourceRoot,
    resource: { kind: 'composition' as const, id: blank.definition.id }, requestId: randomUUID(), expectedProject: snapshot };
  const published = await library.publishResource(operation);
  const edited = saveCompositionContent(snapshot, blank.definition.id, {
    ...snapshot.compositions![0]!.content, layers: [{ ...particle, opacity: 0.4 }],
  });
  await writeFile(file, JSON.stringify(edited));
  const retry = await library.publishResource(operation);
  expect(retry.version.id).toBe(published.version.id);
  expect(retry.entry.versions).toHaveLength(1);
  await expect(library.publishResource({ ...operation, requestId: randomUUID() })).rejects.toThrow(/保存当前工程/);

  const destination = await projects.create(path.join(dir, 'episode-two.pandastage'), { name: 'Episode two' });
  const scope = { projectRoot: destination.projectRoot, project: destination.project, baseRevision: 0, openInstanceId: 44 };
  const readSnapshot = () => ({ ...scope, revision: scope.baseRevision });
  const importer = new ProjectResourceImportService({ projectService: projects, getCurrentProjectSnapshot: readSnapshot });
  const selected = await runLibraryOperation({ library, resources: importer, readSnapshot }, folder,
    { kind: 'select', entryId: published.entry.id, mode: 'follow' }, scope);
  if (!selected.selection?.ok || selected.selection.status !== 'selected') throw new Error('No selected composition package.');
  const receipt = await importer.importResources({ ...scope, sourceToken: selected.selection.sourceToken,
    resources: [{ kind: 'composition', id: blank.definition.id }] });
  const reopened = (await projects.openReadOnly(destination.projectRoot)).project;
  expect(reopened.compositions?.[0]?.content.layers[0]).toMatchObject({ opacity: 1, particleEmitter: { seed: 71 } });
  expect(receipt.compositionResults).toMatchObject([{ sourceId: blank.definition.id }]);
  expect(reopened.libraryInstallations?.[0]).toMatchObject({ kind: 'composition', mode: 'follow', versionId: published.version.id });
  const media = reopened.assets.find(row => row.name === source.sourceProject.assets.find(asset => asset.id === source.propAssetId)?.name)!;
  expect(await readFile(path.join(destination.projectRoot, media.relativePath))).toEqual(TINY_PNG_A);
});

it('publishes the same ensemble recipe operation only once and transfers effect media independently', async () => {
  const { saveActionRecipe } = await import('../../src/domain/actions/action-recipe');
  const { EnsembleRecipeSchema } = await import('../../src/domain/models/actionRecipe');
  const dir = await makeTempDir('panda-publish-ensemble-');
  const source = await createSourceFixture(dir);
  const folder = path.join(dir, 'library');
  await mkdir(folder);
  const ensemble = EnsembleRecipeSchema.parse({
    roles: [{ id: 'first', label: '递出者', kind: 'actor' }, { id: 'second', label: '接收者', kind: 'actor' }],
    markers: [{ id: 'hit', label: '交接', offsetMs: 500 }],
    steps: [{ id: randomUUID(), slot: 'second', kind: 'effect', style: 'flash', templateAssetId: source.propAssetId,
      durationMs: 250, radius: 22, syncId: 'hit' }],
  });
  const snapshot = saveActionRecipe(source.sourceProject, { name: 'Portable ensemble', steps: [], ensemble });
  const definition = snapshot.actionRecipes!.at(-1)!;
  await writeFile(path.join(source.sourceRoot, 'project.json'), JSON.stringify(snapshot));
  const projects = new ProjectService(), library = new LocalResourceLibraryService(projects);
  const operation = { libraryDirectory: folder, sourceProjectRoot: source.sourceRoot,
    resource: { kind: 'action-recipe' as const, id: definition.id }, requestId: randomUUID(), expectedProject: snapshot };
  const published = await library.publishResource(operation);
  const retry = await library.publishResource(operation);
  expect(retry.version.id).toBe(published.version.id);
  expect(retry.entry.versions).toHaveLength(1);
  const destination = await projects.create(path.join(dir, 'next-ensemble.pandastage'), { name: 'Next ensemble' });
  const scope = { projectRoot: destination.projectRoot, project: destination.project, baseRevision: 0, openInstanceId: 45 };
  const readSnapshot = () => ({ ...scope, revision: scope.baseRevision });
  const resources = new ProjectResourceImportService({ projectService: projects, getCurrentProjectSnapshot: readSnapshot });
  const selected = await runLibraryOperation({ library, resources, readSnapshot }, folder,
    { kind: 'select', entryId: published.entry.id, mode: 'independent' }, scope);
  if (!selected.selection?.ok || selected.selection.status !== 'selected') throw new Error('No selected ensemble package.');
  await resources.importResources({ ...scope, sourceToken: selected.selection.sourceToken, resources: [operation.resource] });
  const reopened = (await projects.openReadOnly(destination.projectRoot)).project;
  const imported = reopened.actionRecipes?.find(row => row.name === definition.name);
  if (!imported) throw new Error('No imported ensemble recipe.');
  const effect = imported.ensemble?.steps[0];
  if (effect?.kind !== 'effect') throw new Error('No imported ensemble effect.');
  expect(effect.templateAssetId).not.toBe(source.propAssetId);
  const media = reopened.assets.find(row => row.id === effect.templateAssetId)!;
  expect(await readFile(path.join(destination.projectRoot, media.relativePath))).toEqual(TINY_PNG_A);
});

it('traces a used hand to the actual imported file and keeps local evidence versioned and out of portable releases (#1858)', async () => {
  const source = await createSourceFixture(await makeTempDir('panda-rights-source-'));
  const targetRoot = path.join(await makeTempDir('panda-rights-target-'), 'target.pandastage');
  const projects = new ProjectService();
  const target = await projects.create(targetRoot, { name: '第二集' });
  const actor = source.sourceProject.characters[0]!;
  if (actor.mode !== 'adaptive-parts') throw new Error('Missing adaptive actor');
  const originalPartId = actor.parts[0]!.partId;
  const image = (assetId: string) => ({ kind: 'image' as const, assetId, imageMapping: {
    sourceWidth: 1, sourceHeight: 1, crop: { x: 0, y: 0, width: 1, height: 1 }, exportScale: 1,
  } });
  actor.parts[0] = { ...actor.parts[0]!, displayName: '右手', visualSource: image(source.propAssetId) };
  const originalVersion = sha256(TINY_PNG_A);
  await projects.save(source.sourceRoot, recordPartSourceEvidence(source.sourceProject, source.propAssetId, originalVersion,
    { use: 'project-use', decision: 'allowed', author: '甲', basis: '本集保密协议', attribution: '原画：甲' }));
  const library = new LocalResourceLibraryService(projects);
  const catalog = await makeTempDir('panda-rights-library-');
  const release = await library.publishCharacter({ libraryDirectory: catalog, sourceProjectRoot: source.sourceRoot, characterId: actor.id });
  const packageRoot = path.join(catalog, '.panda-resources', 'versions', release.version.id + '.pandastage');
  expect(await readFile(path.join(packageRoot, 'project.json'), 'utf8')).not.toContain('本集保密协议');

  // Local A has the same bytes as published B, but neither side has an
  // applicable permission record in this Project yet. They may not alias.
  const identical = await resourcesTestImage(projects, targetRoot, target.project, TINY_PNG_A);
  const scope = { projectRoot: targetRoot, project: identical.project, baseRevision: 0, openInstanceId: 4 };
  const readSnapshot = () => ({ ...scope, revision: 0 });
  const resources = new ProjectResourceImportService({ projectService: projects, getCurrentProjectSnapshot: readSnapshot });
  const picked = await runLibraryOperation({ library, resources, readSnapshot }, catalog, { kind: 'select', entryId: release.entry.id }, scope);
  if (!picked.selection?.ok || picked.selection.status !== 'selected') throw new Error('Expected formal source');
  const imported = await resources.importResources({ ...scope, sourceToken: picked.selection.sourceToken, resources: [{ kind: 'character', id: actor.id }], reuseIdenticalAssets: true });
  const installed = imported.project.characters[0]!;
  if (installed.mode !== 'adaptive-parts') throw new Error('Missing imported actor');
  const partId = installed.parts[0]!.partId;
  const withShot = new ShotService().create(imported.project, { name: '测试镜头', durationMs: 1000 });
  const shotId = withShot.shots.at(-1)!.id;
  const scene = new LayerService().createFromAdaptiveCharacter(withShot, shotId, installed.id, { x: 400, y: 300 });
  const address = { shotId, layerId: scene.layer.id, partId, timeMs: 0 };
  const initial = readInstancePartSourceEvidence(scene.project, address, 'project-use');
  expect(initial).toMatchObject({ status: 'unknown', source: { projectId: source.sourceProject.id, assetId: source.propAssetId,
    version: originalVersion }, partOrigin: { partId: originalPartId, library: { versionId: release.version.id } } });
  if (!('assetId' in initial) || !initial.assetId) throw new Error('Expected live image source');
  const assetId = initial.assetId;
  expect(assetId).not.toBe(identical.assetId);
  const localApproved = recordPartSourceEvidence(scene.project, identical.assetId, originalVersion,
    { use: 'project-use', decision: 'allowed', basis: '仅授权本地原件' });
  expect(readInstancePartSourceEvidence(localApproved, address, 'project-use').status).toBe('unknown');
  const scoped = recordPartSourceEvidence(localApproved, assetId, originalVersion,
    { use: 'external-distribution', decision: 'restricted', author: '甲', basis: '仅供内测' });
  expect(readImageSourceEvidence(scoped, assetId, 'project-use').status).toBe('unknown');
  const permitted = recordPartSourceEvidence(scoped, assetId, originalVersion,
    { use: 'project-use', decision: 'allowed', basis: '第二集许可', conditions: '先署名' });
  expect(readImageSourceEvidence(permitted, assetId, 'external-distribution').status).toBe('restricted');
  expect(() => recordPartSourceEvidence(permitted, assetId, originalVersion, { use: 'adaptation', decision: 'allowed' })).toThrow(/依据/);
  const replacement = await resourcesTestImage(projects, targetRoot, permitted);
  const next = new CharacterPartInstanceService().replace(replacement.project, { ...address, source: image(replacement.assetId) });
  await projects.save(targetRoot, next);
  const reopened = (await projects.openReadOnly(targetRoot)).project;
  const sameRead = readInstancePartSourceEvidence(reopened, address, 'project-use');
  expect(sameRead).toMatchObject({ name: '下一个版本', status: 'unknown', alternatives: expect.arrayContaining([expect.objectContaining({ id: assetId })]) });
  expect(readImageSourceEvidence(reopened, assetId, 'project-use')).toMatchObject({ status: 'allowed' });
  const copy = await projects.saveAsCopy({ projectRoot: targetRoot, project: reopened, projectName: '交接副本',
    parentDirectory: await makeTempDir('panda-rights-copy-'), revision: 0, openInstanceId: 1 }, () => {});
  expect(copy.project.partSourceEvidence).toBeUndefined();
  expect(readImageSourceEvidence(copy.project, assetId, 'project-use')).toMatchObject({ status: 'unknown' });
  expect(await readFile(path.join(copy.projectRoot, 'project.json'), 'utf8')).not.toContain('第二集许可');
  const changedSameId = { ...reopened, assets: reopened.assets.map(item => item.id === assetId ? { ...item, sha256: sha256(TINY_PNG_B) } : item) };
  expect(readImageSourceEvidence(changedSameId, assetId, 'project-use')).toMatchObject({ status: 'unknown', history: [{ version: originalVersion }] });
  editorProjectStore.open(targetRoot, reopened);
  try {
    const sessionId = randomUUID();
    const reader = new AssetCanvasImageService({ getCurrentProjectSnapshot: () => editorProjectStore.getSnapshot() });
    const requestFor = (target: { kind: 'part' } & typeof address | { kind: 'asset'; assetId: string }) => DesktopAutomationRendererRequestSchema.parse({
      appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId,
      command: { name: 'resource.part-source', session: { sessionId, projectId: reopened.id, instanceId: editorProjectStore.getProjectInstanceId() },
        expectedRevision: editorProjectStore.getSnapshot()!.revision, use: 'project-use', target },
    });
    const read = async (target: Parameters<typeof requestFor>[0]) => {
      const request = requestFor(target);
      if (request.command.name !== 'resource.part-source') throw new Error('Expected native read command');
      return readDesktopPartSource(request, request.command, { readCanvasImage: input => reader.read(input) });
    };
    expect(await read({ kind: 'part', ...address })).toMatchObject({ ok: true, data: { ...sameRead, fileVerified: true } });
    const importedFile = reopened.assets.find(asset => asset.id === assetId)!;
    const importedPath = path.join(targetRoot, importedFile.relativePath);
    expect(await read({ kind: 'asset', assetId })).toMatchObject({ ok: true, data: { status: 'allowed', fileVerified: true } });
    await rm(importedPath);
    expect(await read({ kind: 'asset', assetId })).toMatchObject({ ok: true, data: { status: 'unknown', fileVerified: false, catalogDeclaration: {
      declaration: { decision: 'allowed' },
    } } });
    await writeFile(importedPath, TINY_PNG_B);
    const replaced = await read({ kind: 'asset', assetId });
    expect(replaced).toMatchObject({ ok: true, data: { status: 'unknown', fileVerified: false } });
    if (replaced.ok) expect(replaced.data.evidence).toBeUndefined();
    expect(editorProjectStore.getSnapshot()?.dirty).toBe(false);
  } finally { editorProjectStore.clear(); }
});

async function resourcesTestImage(projects: ProjectService, projectRoot: string, project: Project, bytes = TINY_PNG_B) {
  const assetId = randomUUID(), relativePath = `assets/${assetId}.png`;
  await writeFile(path.join(projectRoot, relativePath), bytes);
  const next = ProjectSchema.parse({ ...project, assets: [...project.assets, {
    id: assetId, relativePath, kind: 'image', name: '下一个版本', width: 1, height: 1,
    mimeType: 'image/png', sha256: sha256(bytes), usage: 'character', keywords: [],
  }] });
  await projects.save(projectRoot, next);
  return { project: next, assetId };
}

it.each(['direct part', 'nested Graphic'] as const)('keeps restricted %s artwork out of a portable library version', async (kind) => {
  const directory = await makeTempDir('panda-library-artwork-permission-');
  const source = await createSourceFixture(directory);
  const libraryDirectory = path.join(directory, 'library');
  await mkdir(libraryDirectory);
  const projects = new ProjectService();
  const library = new LocalResourceLibraryService(projects);
  const originalActor = source.sourceProject.characters.find(actor => actor.id === source.characterId);
  if (originalActor?.mode !== 'adaptive-parts') throw new Error('missing adaptive actor');
  const image = kind === 'direct part'
    ? source.sourceProject.assets.find(asset => asset.id === source.propAssetId)
    : source.sourceProject.assets.find(asset => asset.relativePath === 'assets/body.png');
  if (!image?.sha256) throw new Error('missing artwork fixture');
  const actor = kind === 'direct part' ? {
    ...originalActor, expressions: [], defaultExpressionId: undefined,
    parts: originalActor.parts.map(part => ({ ...part, visualSource: { kind: 'image' as const, assetId: image.id,
      imageMapping: { sourceWidth: 1, sourceHeight: 1, crop: { x: 0, y: 0, width: 1, height: 1 }, exportScale: 1 } } })),
  } : originalActor;
  let project = ProjectSchema.parse({ ...source.sourceProject, characters: [actor] });
  const unused = project.assets.find(asset => asset.id === source.bgAssetId)!;
  project = recordPartSourceEvidence(project, unused.id, unused.sha256!, {
    use: 'external-distribution', decision: 'restricted', basis: '此闲置原图仅供原工程。',
  });
  project = recordPartSourceEvidence(project, image.id, image.sha256, {
    use: 'adaptation', decision: 'restricted', basis: '禁止重绘，不代表禁止原图转交。',
  });
  await projects.save(source.sourceRoot, project);
  const input = { libraryDirectory, sourceProjectRoot: source.sourceRoot, characterId: source.characterId };
  // Unknown for distribution (including old projects without a declaration)
  // does not block the existing path or inherit another use's decision.
  const previous = await library.publishCharacter(input);
  const packages = path.join(libraryDirectory, '.panda-resources', 'versions');
  const priorPackages = await readdir(packages);
  expect(priorPackages).toEqual([`${previous.version.id}.pandastage`]);

  const restricted = recordPartSourceEvidence(project, image.id, image.sha256, {
    use: 'external-distribution', decision: 'restricted', basis: '拟议角色版本不得转交这张原图。',
    conditions: '仅限原工程。',
  });
  await projects.save(source.sourceRoot, restricted);
  await expect(library.publishCharacter({ ...input, pendingReview: true })).rejects.toThrow('当前版本已注明限制转交');
  await expect(library.publishCharacter(input)).rejects.toThrow('当前版本已注明限制转交');
  expect(await readdir(packages)).toEqual(priorPackages);
  expect((await library.list(libraryDirectory))[0]?.versions).toEqual([previous.version]);

  const allowed = recordPartSourceEvidence(restricted, image.id, image.sha256, {
    use: 'external-distribution', decision: 'allowed', basis: '原图许可已明确允许在本地角色资源库复用。',
  });
  await projects.save(source.sourceRoot, allowed);
  const pending = await library.publishCharacter({ ...input, pendingReview: true });
  const released = await library.resolveVersion(libraryDirectory, pending.entry.id, pending.version.id);
  const snapshot = (await projects.openReadOnly(released.projectRoot)).project;
  expect(pending.version).toMatchObject({ review: 'pending', previousVersionId: previous.version.id });
  expect(snapshot.assets.some(asset => asset.id === image.id)).toBe(true);
  expect(snapshot.assets.some(asset => asset.id === unused.id)).toBe(false);
  expect(snapshot.partSourceEvidence).toBeUndefined();
  expect((await projects.openReadOnly(source.sourceRoot)).project.partSourceEvidence).toEqual(allowed.partSourceEvidence);
});

it('checks packaged artwork against version-specific transfer decisions', async () => {
  const { checkPackagedImageTransfer, sealReviewedLibraryMedia } = await import('../../src/main/services/resource-library-review-seal');
  const source = await createSourceFixture(await realpath(await makeTempDir('panda-package-artwork-decision-')));
  const image = source.sourceProject.assets.find(asset => asset.id === source.propAssetId)!;
  const other = source.sourceProject.assets.find(asset => asset.id === source.bgAssetId)!;
  const project = recordPartSourceEvidence(source.sourceProject, image.id, image.sha256!, {
    use: 'external-distribution', decision: 'restricted', basis: '此版本不可随角色转交。',
  });
  const known = { ...project, assets: [image] };
  const legacy = { ...known, assets: [{ ...image, sha256: undefined }] };
  await expect(checkPackagedImageTransfer(source.sourceRoot, project, known, false)).rejects.toThrow('当前版本已注明限制转交');
  const sealed = await sealReviewedLibraryMedia(source.sourceRoot, legacy);
  await expect(checkPackagedImageTransfer(source.sourceRoot, project, sealed, true)).rejects.toThrow('当前版本已注明限制转交');
  await expect(checkPackagedImageTransfer(source.sourceRoot, project, { ...known, assets: [other] }, false)).resolves.toBeUndefined();
});

it('keeps a pending native character version out of default production until explicit review, without updating old installations', async () => {
  const { automaticLibraryVersion } = await import('../../src/shared/resource-library-api');
  const directory = await makeTempDir('panda-character-review-');
  const source = await createSourceFixture(directory);
  const folder = path.join(directory, 'library');
  await mkdir(folder);
  const projects = new ProjectService();
  const library = new LocalResourceLibraryService(projects);
  const handId = randomUUID();
  const projectWithGrip = (x: number) => ProjectSchema.parse({ ...source.sourceProject, characters: source.sourceProject.characters.map(row =>
    row.id !== source.characterId || row.mode !== 'adaptive-parts' ? row : { ...row, bones: [{
      id: handId, parentBoneId: null, partId: row.parts[0]!.partId, semanticSlot: 'hand.R', name: '接物腕骨',
      restLocal: { x, y: 3, rotationDeg: 0 }, length: 10,
    }] }) });
  const sourceFile = path.join(source.sourceRoot, 'project.json');
  const publish = async (x: number, pendingReview?: true) => {
    const saved = projectWithGrip(x);
    await writeFile(sourceFile, JSON.stringify(saved));
    return library.publishCharacter({ libraryDirectory: folder, sourceProjectRoot: source.sourceRoot,
      characterId: source.characterId, pendingReview });
  };
  const first = await publish(12);
  const trial = await publish(42, true);
  const rejected = await publish(83, true);
  expect(trial.version).toMatchObject({ review: 'pending', previousVersionId: first.version.id, reviewedDigest: expect.stringMatching(/^[a-f0-9]{64}$/u) });
  const trialRoot = (await library.resolveVersion(folder, first.entry.id, trial.version.id)).projectRoot;
  const packagedFile = path.join(trialRoot, 'project.json');
  const exact = await readFile(packagedFile);
  const changed = JSON.parse(exact.toString()) as Project;
  const trialActor = changed.characters[0]!;
  if (trialActor.mode !== 'adaptive-parts') throw new Error('native trial lacked adaptive hand');
  trialActor.bones![0]!.restLocal.x = 177;
  await writeFile(packagedFile, JSON.stringify(changed));
  await expect(library.decideVersion(folder, first.entry.id, trial.version.id, 'approved')).rejects.toThrow('结构已变化');
  expect((await library.resolveVersion(folder, first.entry.id)).version.id).toBe(first.version.id);
  await writeFile(packagedFile, exact);
  expect((await library.resolveVersion(folder, first.entry.id)).version.id).toBe(first.version.id);
  const mode = (await library.list(folder))[0];
  expect(automaticLibraryVersion(mode)?.id).toBe(first.version.id);
  const openEpisode = async (name: string) => {
    const episode = await projects.create(path.join(directory, name + '.pandastage'), { name });
    const scope = { projectRoot: episode.projectRoot, project: episode.project, baseRevision: 0, openInstanceId: 9 };
    const readSnapshot = () => ({ ...scope, revision: 0 });
    const resources = new ProjectResourceImportService({ projectService: projects, getCurrentProjectSnapshot: readSnapshot });
    const access = { library, resources, readSnapshot };
    const install = async (versionId?: string) => {
      const opened = await runLibraryOperation(access, folder, { kind: 'select', entryId: first.entry.id, versionId, mode: 'follow' }, scope);
      if (!opened.selection?.ok || opened.selection.status !== 'selected') throw new Error('missing native character package');
      await resources.importResources({ ...scope, sourceToken: opened.selection.sourceToken,
        resources: [{ kind: 'character', id: source.characterId }] });
      return (await projects.openReadOnly(episode.projectRoot)).project.characters[0];
    };
    return { access, scope, install, root: episode.projectRoot };
  };
  const historical = await openEpisode('older episode');
  await expect(historical.install(trial.version.id)).rejects.toThrow('尚未认可');
  const priorActor = await historical.install();
  expect(priorActor).toMatchObject({ bones: [{ name: '接物腕骨', restLocal: { x: 12, y: 3 } }],
    importProvenance: { library: { versionId: first.version.id, mode: 'follow' } } });
  const next = await openEpisode('next episode');
  for (const [versionId, decision] of [[rejected.version.id, 'rejected'], [trial.version.id, 'approved']] as const) {
    await runLibraryOperation(next.access, folder, { kind: 'decide-version', entryId: first.entry.id, versionId, decision }, next.scope);
  }
  await expect(next.install(rejected.version.id)).rejects.toThrow('尚未认可');
  const mediaPath = path.join(trialRoot, changed.assets[0]!.relativePath);
  const exactAsset = await readFile(mediaPath), tamperedAsset = Buffer.from(exactAsset);
  tamperedAsset[0] = tamperedAsset[0]! ^ 1;
  await writeFile(mediaPath, tamperedAsset);
  await expect(library.decideVersion(folder, first.entry.id, trial.version.id, 'approved')).rejects.toThrow('依赖已变化');
  await expect(next.install()).rejects.toThrow('依赖已变化');
  await writeFile(mediaPath, exactAsset);
  const newActor = await next.install();
  expect(newActor).toMatchObject({ bones: [{ name: '接物腕骨', restLocal: { x: 42, y: 3 } }],
    importProvenance: { library: { versionId: trial.version.id, mode: 'follow' } } });
  expect(automaticLibraryVersion((await library.list(folder))[0])).toBeUndefined();
  expect((await projects.openReadOnly(historical.root)).project.characters[0]).toEqual(priorActor);
  expect(await (await openEpisode('explicit older')).install(first.version.id)).toMatchObject({ bones: [{ restLocal: { x: 12 } }] });

  const newer = await publish(52, true);
  await library.decideVersion(folder, first.entry.id, newer.version.id, 'approved');
  const current = (await projects.openReadOnly(next.root)).project;
  const currentScope = { projectRoot: next.root, project: current, baseRevision: 0, openInstanceId: 10 };
  const readCurrent = () => ({ ...currentScope, revision: 0 });
  // Simulate reopening the same on-disk version yielding a different Project.
  // Both reviewed comparisons must consume the exact checked snapshots instead.
  const readUnchecked = vi.fn(async () => projectWithGrip(999));
  const access = { library, resources: new ProjectResourceImportService({ projectService: projects,
    getCurrentProjectSnapshot: readCurrent }), readSnapshot: readCurrent, readLibraryProject: readUnchecked };
  const plannedSync = await runLibraryOperation(access, folder,
    { kind: 'sync', characterId: newActor!.id }, currentScope);
  expect(plannedSync.sync).toMatchObject({ installedVersionId: trial.version.id, availableVersionId: newer.version.id });
  expect(readUnchecked).not.toHaveBeenCalled();
  expect((await projects.openReadOnly(next.root)).project).toEqual(current);
});

it('discloses a same-id Graphic dependency revision on an exact old mirror without blocking independent artwork', async () => {
  const { ResourceLibraryOperationSchema, ResourceLibraryNativeResponseSchema } = await import('../../src/shared/resource-library-api');
  const directory = await makeTempDir('panda-vector-mirror-impact-');
  const source = await createSourceFixture(directory);
  const folder = path.join(directory, 'library');
  await mkdir(folder);
  const projects = new ProjectService();
  const library = new LocalResourceLibraryService(projects, undefined, undefined, undefined, directory);
  const sourceActor = source.sourceProject.characters.find(row => row.id === source.characterId)!;
  if (sourceActor.mode !== 'adaptive-parts') throw new Error('missing source actor');
  const originalPart = sourceActor.parts[0]!;
  const vectorPartId = randomUUID();
  const vectorBitmap = source.sourceProject.assets.find(asset => asset.relativePath === 'assets/body.png')!;
  const publish = async (incoming: boolean) => {
    const imageMapping = { sourceWidth: 1, sourceHeight: 1, crop: { x: 0, y: 0, width: 1, height: 1 }, exportScale: 1 };
    const character = { ...sourceActor, parts: [
      { ...originalPart, visualSource: { kind: 'image', assetId: incoming ? source.bgAssetId : source.propAssetId, imageMapping } },
      { ...originalPart, displayName: '矢量帽檐', partId: vectorPartId, drawOrder: 1,
        source: { ...originalPart.source, sourceId: 'vector-brim' }, visualSource: { kind: 'fla-graphic', animationId: source.graphicId } },
    ] };
    // Keep Graphic and Part identities, changing actual dependency bytes only.
    const vectorBytes = incoming ? TINY_PNG_B : TINY_PNG_A;
    await writeFile(path.join(source.sourceRoot, vectorBitmap.relativePath), vectorBytes);
    const saved = ProjectSchema.parse({ ...source.sourceProject, characters: [character],
      assets: source.sourceProject.assets.map(asset => asset.id === vectorBitmap.id ? { ...asset, sha256: sha256(vectorBytes) } : asset) });
    await projects.save(source.sourceRoot, saved);
    return library.publishCharacter({ libraryDirectory: folder, sourceProjectRoot: source.sourceRoot,
      characterId: source.characterId, ...(incoming ? { pendingReview: true } : {}) });
  };
  const old = await publish(false);
  const next = await publish(true);
  await library.decideVersion(folder, old.entry.id, next.version.id, 'approved');
  const host = await projects.create(path.join(directory, 'old.pandastage'), { name: '旧集' });
  let snapshot = { projectRoot: host.projectRoot, project: host.project, baseRevision: 0, revision: 0, openInstanceId: 3 };
  const read = () => structuredClone(snapshot);
  const service = new ProjectResourceImportService({ projectService: projects, getCurrentProjectSnapshot: read });
  const access = { library, resources: service, readSnapshot: read, readLibraryProject: async (root: string) => (await projects.openReadOnly(root)).project };
  const picked = await runLibraryOperation(access, folder, { kind: 'select', entryId: old.entry.id, versionId: old.version.id }, snapshot);
  if (!picked.selection?.ok || picked.selection.status !== 'selected') throw new Error('missing installed version');
  const imported = await service.importResources({ projectRoot: snapshot.projectRoot, project: snapshot.project,
    baseRevision: snapshot.baseRevision, openInstanceId: snapshot.openInstanceId, sourceToken: picked.selection.sourceToken,
    resources: [{ kind: 'character', id: source.characterId }] });
  const character = imported.project.characters[0]!;
  const withShot = new ShotService().create(imported.project, { name: '待试旧镜', durationMs: 1000 });
  const shot = withShot.shots.at(-1)!;
  const active = new LayerService().createFromAdaptiveCharacter(withShot, shot.id, character.id, { x: 40, y: 30 });
  const motion = createCharacterPartAnimationClip(active.project, shot.id, active.layer.id);
  const withMotion = ProjectSchema.parse({ ...active.project, shots: active.project.shots.map(item => item.id !== shot.id ? item : {
    ...item, layers: item.layers.map(layer => layer.id === active.layer.id ? { ...layer, shotMotion: motion } : layer),
  }) });
  const local = await resourcesTestImage(projects, host.projectRoot, withMotion);
  await projects.save(host.projectRoot, local.project);
  snapshot = { ...snapshot, project: (await projects.openReadOnly(host.projectRoot)).project };
  const originals = await readFile(path.join(host.projectRoot, 'project.json'));
  const scope = { kind: 'instance', shotId: shot.id, layerId: active.layer.id };
  const inspect = async (proposalPartId?: string) => {
    const result = await runLibraryOperation(access, folder, ResourceLibraryOperationSchema.parse({
      kind: 'sync', characterId: character.id, versionId: next.version.id, impactScope: scope, proposalPartId,
    }), snapshot);
    const reply = ResourceLibraryNativeResponseSchema.parse({ status: 'sync-plan', sync: result.sync });
    if (reply.status !== 'sync-plan') throw new Error('incomplete reply');
    return reply.sync;
  };
  const result = await inspect();
  expect(result.occurrenceImpact?.rows).toMatchObject([{ shotId: shot.id, layerId: active.layer.id, parts: [
    { sourcePartId: originalPart.partId, status: 'available', artwork: { replacementAssetId: local.assetId } },
    { sourcePartId: vectorPartId, status: 'blocked', reason: 'Graphic 内容或依赖版本已变化；保留本地矢量精修，需单独核对。' },
  ] }]);
  await expect(inspect(vectorPartId)).rejects.toThrow('没有经过认可版本核对');
  expect((await inspect(originalPart.partId)).verifiedArtworkProposal).toBeDefined();
  expect(await readFile(path.join(host.projectRoot, 'project.json'))).toEqual(originals);
  const reopened = (await projects.openReadOnly(host.projectRoot)).project;
  expect(reopened.animations).toEqual(local.project.animations);
  expect(reopened.characters).toEqual(local.project.characters);
  expect(reopened.shots).toEqual(local.project.shots);
});

it('reports exact approved-version reach on nominated old mirrors without offering a shared synchronization', async () => {
  const [{ ResourceLibraryOperationSchema, ResourceLibraryNativeResponseSchema }, { planShotArtworkReturn,
    planReadOnlyShotArtworkComparison }] = await Promise.all([
    import('../../src/shared/resource-library-api'), import('../../src/domain/services/ShotArtworkReturnService'),
  ]);
  const directory = await makeTempDir('panda-old-mirror-impact-');
  const source = await createSourceFixture(directory);
  const folder = path.join(directory, 'library');
  await mkdir(folder);
  const projects = new ProjectService();
  const library = new LocalResourceLibraryService(projects, undefined, undefined, undefined, directory);
  const firstAsset = source.propAssetId;
  const secondAsset = source.bgAssetId;
  const sourceActor = source.sourceProject.characters.find(row => row.id === source.characterId)!;
  if (sourceActor.mode !== 'adaptive-parts') throw new Error('missing source actor');
  const one = sourceActor.parts[0]!;
  const conflictId = randomUUID();
  const handId = randomUUID(), conflictBoneId = randomUUID(), facePartId = randomUUID(), sourceTransformPartId = randomUUID();
  const patchSource = async (incoming: boolean, pendingReview?: true, restricted = false) => {
    const mapping = { sourceWidth: 1, sourceHeight: 1, crop: { x: 0, y: 0, width: 1, height: 1 }, exportScale: 1 };
    const character = { ...sourceActor, parts: [
      { ...one, displayName: '手势', visualSource: { kind: 'image', assetId: incoming ? secondAsset : firstAsset, imageMapping: mapping } },
      { ...one, displayName: '手势', partId: conflictId, drawOrder: 1, source: { ...one.source, sourceId: 'other-hand' },
        restTransform: { ...one.restTransform },
        visualSource: { kind: 'image', assetId: incoming ? secondAsset : firstAsset, imageMapping: mapping } },
      { ...one, displayName: '手势', partId: sourceTransformPartId, drawOrder: 2, source: { ...one.source, sourceId: 'source-registration-hand' },
        sourceRestTransform: { ...one.restTransform, tx: incoming ? 25 : 0 },
        staticAdjustment: { offsetX: incoming ? -25 : 0, offsetY: 0, scale: 1, rotationDeg: 0 },
        visualSource: { kind: 'image', assetId: incoming ? secondAsset : firstAsset, imageMapping: mapping } },
      { ...one, displayName: '脸', partId: facePartId, drawOrder: 3, source: { ...one.source, sourceId: 'face-part' },
        visualSource: { kind: 'image', assetId: firstAsset, imageMapping: mapping } },
    ], bones: [{ id: handId, parentBoneId: null, partId: one.partId, semanticSlot: 'hand.R', name: '腕骨',
      restLocal: { x: 12, y: 3, rotationDeg: 0 }, length: 10 },
      { id: conflictBoneId, parentBoneId: handId, partId: conflictId, name: '另一只手', restLocal: { x: incoming ? 25 : 0, y: 0, rotationDeg: 0 } }] };
    const assets = source.sourceProject.assets.map(asset => incoming && asset.id === secondAsset
      ? { ...asset, flaSnapshot: { sourceBasename: 'actor.fla', sourceSha256: (restricted ? 'b' : 'a').repeat(64),
        sourceLibraryItemName: 'Actor/Back', targetName: 'Back', renderTargetId: 'Back', selectedFrameIndex: 0,
        previewSha256: asset.sha256 } } : asset);
    let saved = ProjectSchema.parse({ ...source.sourceProject, assets, characters: [character] });
    if (restricted) saved = recordPartSourceEvidence(saved, secondAsset, saved.assets.find(asset => asset.id === secondAsset)!.sha256!, {
      use: 'adaptation', decision: 'restricted', basis: '新手势画稿只供原稿查看，不授权改编。',
    });
    await projects.save(source.sourceRoot, saved);
    return library.publishCharacter({ libraryDirectory: folder, sourceProjectRoot: source.sourceRoot,
      characterId: source.characterId, pendingReview });
  };
  const old = await patchSource(false);
  const incoming = await patchSource(true, true);
  const host = await projects.create(path.join(directory, 'older.pandastage'), { name: '旧集' });
  let snapshot = { projectRoot: host.projectRoot, project: host.project, baseRevision: 0, revision: 0, openInstanceId: 3 };
  const read = () => structuredClone(snapshot);
  const service = new ProjectResourceImportService({ projectService: projects, getCurrentProjectSnapshot: read });
  const access = { library, resources: service, readSnapshot: read, readLibraryProject: async (root: string) => (await projects.openReadOnly(root)).project };
  const picked = await runLibraryOperation(access, folder, { kind: 'select', entryId: old.entry.id, versionId: old.version.id }, snapshot);
  if (!picked.selection?.ok || picked.selection.status !== 'selected') throw new Error('missing installed version');
  const imported = await service.importResources({ projectRoot: snapshot.projectRoot, project: snapshot.project,
    baseRevision: snapshot.baseRevision, openInstanceId: snapshot.openInstanceId, sourceToken: picked.selection.sourceToken,
    resources: [{ kind: 'character', id: source.characterId }] });
  const character = imported.project.characters[0]!;
  const shots = new ShotService();
  const oneMirror = shots.create(imported.project, { name: '待试旧镜', durationMs: 1000 });
  let edited = shots.create(oneMirror, { name: '未选旧镜', durationMs: 1000 });
  const first = oneMirror.shots.at(-1)!, second = edited.shots.at(-1)!;
  const active = new LayerService().createFromAdaptiveCharacter(edited, first.id, character.id, { x: 40, y: 30 });
  const untouched = new LayerService().createFromAdaptiveCharacter(active.project, second.id, character.id, { x: 100, y: 80 });
  const motion = createCharacterPartAnimationClip(untouched.project, first.id, active.layer.id);
  const withMotion = ProjectSchema.parse({ ...untouched.project, shots: untouched.project.shots.map(shot => shot.id !== first.id ? shot : {
    ...shot, layers: shot.layers.map(layer => layer.id === active.layer.id ? { ...layer, shotMotion: motion } : layer),
  }) });
  edited = editShotApproval(withMotion, second.id, 'finalize');
  await projects.save(host.projectRoot, edited);
  snapshot = { ...snapshot, project: edited };
  const inspectReport = async (impactScope: unknown, proposalPartId?: string) => {
    const operation = ResourceLibraryOperationSchema.parse({ kind: 'sync', characterId: character.id,
      versionId: incoming.version.id, impactScope, proposalPartId });
    const result = await runLibraryOperation(access, folder, operation, snapshot);
    expect(result).not.toHaveProperty('selection');
    const reply = ResourceLibraryNativeResponseSchema.parse({ status: 'sync-plan', sync: result.sync });
    if (reply.status !== 'sync-plan') throw new Error('incomplete reply');
    return reply.sync;
  };
  const inspect = async (impactScope: unknown) => (await inspectReport(impactScope)).occurrenceImpact;
  const exactInstance = { kind: 'instance' as const, shotId: first.id, layerId: active.layer.id };
  await expect(inspectReport(exactInstance, one.partId)).rejects.toThrow('尚未认可');
  await expect(inspect({ kind: 'episode' })).rejects.toThrow('尚未认可');
  await library.decideVersion(folder, old.entry.id, incoming.version.id, 'approved');
  expect((await inspect({ kind: 'episode' }))?.rows[0]?.parts[0]).toMatchObject({ status: 'missing-local-image', reason: '需先将认可版画稿导入当前工程' });
  await expect(inspectReport(exactInstance, one.partId)).rejects.toThrow('没有经过认可版本核对的本地画稿');
  const local = await resourcesTestImage(projects, host.projectRoot, edited);
  snapshot = { ...snapshot, project: local.project };
  const originals = await readFile(path.join(host.projectRoot, 'project.json'));
  const spec = { seriesId: randomUUID(), templateId: randomUUID(), versionId: randomUUID(), version: 1,
    retain: { actors: true, sets: true, recipes: true, director: true, subtitles: true, delivery: true }, slots: [] };
  const seriesProject = ProjectSchema.parse({ ...local.project, seriesTemplate: { kind: 'episode', spec,
    source: { projectId: local.project.id, projectName: local.project.name, updatedAt: local.project.updatedAt },
    episode: { episodeId: randomUUID(), operationId: randomUUID(), productionOrder: 1, storyStart: 0, storyEnd: 1, resourceMode: 'frozen' }, resolved: {} } });
  const historical = await projects.saveAsCopy({ projectRoot: host.projectRoot, parentDirectory: directory, projectName: '已登记旧集',
    project: seriesProject, revision: 0, openInstanceId: 3 }, () => {});
  await library.rememberProject(old.entry.id, historical.projectRoot);
  const historicBytes = await readFile(path.join(historical.projectRoot, 'project.json'));
  snapshot = { ...snapshot, project: seriesProject };
  const seriesImpact = await inspect({ kind: 'series' });
  expect(seriesImpact).toMatchObject({ scope: { kind: 'series' }, registryAvailable: true, knownProjectCount: 3, unavailableProjectCount: 0 });
  expect(seriesImpact?.rows.filter(row => row.currentProject === false)).toMatchObject([{ projectId: historical.project.id }, { projectId: historical.project.id }]);
  expect(await readFile(path.join(historical.projectRoot, 'project.json'))).toEqual(historicBytes);
  snapshot = { ...snapshot, project: local.project };
  const noGlobalSelection = vi.spyOn(service, 'selectSourceProject');
  const noRemember = vi.spyOn(library, 'rememberProject');
  const current = await inspect({ kind: 'instance', shotId: first.id, layerId: active.layer.id });
  expect(current?.rows).toMatchObject([{ shotId: first.id, layerId: active.layer.id, parts: [
    { sourcePartId: one.partId, status: 'available', artwork: { replacementAssetId: local.assetId } },
    { sourcePartId: conflictId, status: 'blocked', reason: '此部件的握点或骨骼连接已变化；不按同名手势替代' },
    { sourcePartId: sourceTransformPartId, status: 'blocked', reason: '部件的原始注册或静态调整已变化；保留原握点。' },
  ] }]);
  expect((await inspect({ kind: 'selected-shots', shotIds: [second.id] }))?.rows).toMatchObject([{ shotId: second.id, block: '已定稿' }]);
  await expect(inspect({ kind: 'instance', shotId: first.id, layerId: untouched.layer.id })).rejects.toThrow('不是选定角色');
  expect(noGlobalSelection).not.toHaveBeenCalled();
  expect(noRemember).not.toHaveBeenCalled();
  expect(await readFile(path.join(host.projectRoot, 'project.json'))).toEqual(originals);
  const candidate = current?.rows[0]?.parts[0];
  if (!candidate?.artwork || !candidate.localPartId) throw new Error('missing exact old-mirror candidate');
  await expect(inspectReport({ kind: 'episode' }, one.partId)).rejects.toThrow('一个旧镜实例');
  await expect(inspectReport(exactInstance, conflictId)).rejects.toThrow('没有经过认可版本核对');
  const proof = await inspectReport(exactInstance, one.partId);
  // Windows may enter a project through a junction in a parent directory.
  // The exact two assets must still verify against the same opened project.
  const parentAlias = path.join(await makeTempDir('panda-old-mirror-alias-'), 'project-parent-alias');
  await symlink(path.dirname(host.projectRoot), parentAlias, 'junction');
  const originalSnapshot = snapshot;
  snapshot = { ...snapshot, projectRoot: path.join(parentAlias, path.basename(host.projectRoot)) };
  try {
    expect((await inspectReport(exactInstance, one.partId)).verifiedArtworkProposal).toEqual(proof.verifiedArtworkProposal);
  } finally {
    snapshot = originalSnapshot;
  }
  expect(proof.verifiedArtworkProposal).toMatchObject({
    status: 'verified-read-only', revision: snapshot.revision, shotId: first.id, layerId: active.layer.id,
    sourcePartId: one.partId, localPartId: candidate.localPartId,
    original: { id: candidate.artwork.originalAssetId, sha256: expect.stringMatching(/^[a-f0-9]{64}$/u) },
    replacement: { id: local.assetId, sha256: expect.stringMatching(/^[a-f0-9]{64}$/u) },
  });
  // A local expression sharing the Part's original image would also be
  // rewritten by the proposal. The impact list and paused comparison agree
  // that this particular Part requires attention instead of offering a button.
  const expressionId = randomUUID();
  const sharedFace = ProjectSchema.parse({ ...local.project, characters: local.project.characters.map(row => row.id !== character.id ? row : {
    ...row, faceBinding: { targetPartId: candidate.localPartId, anchorRect: { x: 0, y: 0, width: 1, height: 1 } },
    expressions: [{ id: expressionId, name: '共享默认表情', assetId: candidate.artwork!.originalAssetId }],
    defaultExpressionId: expressionId,
  }) });
  snapshot = { ...snapshot, project: sharedFace };
  const problem = '该画稿会牵连动作或其他部件，不能单独试演。原镜保留。';
  expect((await inspect(exactInstance))?.rows[0]?.parts[0]).toMatchObject({ status: 'blocked', reason: problem });
  expect(() => planReadOnlyShotArtworkComparison(sharedFace, first.id,
    { layerId: active.layer.id, partId: candidate.localPartId! }, candidate.artwork!)).toThrow(problem);
  await expect(inspectReport(exactInstance, one.partId)).rejects.toThrow('没有经过认可版本核对');
  expect(await readFile(path.join(host.projectRoot, 'project.json'))).toEqual(originals);
  snapshot = originalSnapshot;
  const localReplacement = local.project.assets.find(asset => asset.id === local.assetId)!;
  const localReplacementFile = path.join(host.projectRoot, localReplacement.relativePath);
  const replacementBytes = await readFile(localReplacementFile);
  await writeFile(localReplacementFile, Buffer.from('not the sealed artwork'));
  await expect(inspectReport(exactInstance, one.partId)).rejects.toThrow('本地原画或认可版画稿已变化');
  await writeFile(localReplacementFile, replacementBytes);
  snapshot = { ...snapshot, project: recordPartSourceEvidence(local.project, local.assetId, localReplacement.sha256!, {
    use: 'project-use', decision: 'restricted', basis: '旧集不授权采用该画稿。',
  }) };
  expect((await inspect(exactInstance))?.rows[0]?.parts[0]).toMatchObject({ status: 'blocked', reason: '此版画稿在本工程的使用或改编受到限制。' });
  await expect(inspectReport(exactInstance, one.partId)).rejects.toThrow('没有经过认可版本核对');
  snapshot = originalSnapshot;
  expect(await readFile(path.join(host.projectRoot, 'project.json'))).toEqual(originals);
  // The package's source-side denial must not disappear merely because the
  // same verified image was obtained locally without any permission note.
  const deniedVersion = await patchSource(true, true, true);
  expect(deniedVersion.version.restrictedArtworkUses).toMatchObject([{ assetId: secondAsset, use: 'adaptation' }]);
  await library.decideVersion(folder, old.entry.id, deniedVersion.version.id, 'approved');
  expect(readImageSourceEvidence(local.project, local.assetId, 'adaptation').status).toBe('unknown');
  const selected = (sha256: string, libraryItemName: string) => runLibraryOperation(access, folder, {
    kind: 'sync', characterId: character.id, selectedArtwork: { sha256, libraryItemName }, impactScope: { kind: 'episode' },
  }, snapshot);
  expect((await selected('a'.repeat(64), 'Actor/Back')).sync?.availableVersionId).toBe(incoming.version.id);
  const latest = await library.resolveVersion(folder, old.entry.id, deniedVersion.version.id);
  const versionFile = path.join(latest.projectRoot, 'project.json');
  await rename(versionFile, versionFile + '.moved');
  try { expect((await selected('a'.repeat(64), 'Actor/Back')).sync?.availableVersionId).toBe(incoming.version.id); }
  finally { await rename(versionFile + '.moved', versionFile); }
  await expect(selected('c'.repeat(64), 'Actor/Back')).rejects.toThrow('所选元件');
  await expect(selected('a'.repeat(64), 'Actor/Front')).rejects.toThrow('所选元件');
  expect(await readFile(path.join(host.projectRoot, 'project.json'))).toEqual(originals);
  const deniedScope = await runLibraryOperation(access, folder, { kind: 'sync', characterId: character.id,
    versionId: deniedVersion.version.id, impactScope: exactInstance }, snapshot);
  const deniedReport = ResourceLibraryNativeResponseSchema.parse({ status: 'sync-plan', sync: deniedScope.sync });
  if (deniedReport.status !== 'sync-plan') throw Error('missing report');
  expect(deniedReport.sync.occurrenceImpact?.rows[0]?.parts[0]).toMatchObject({ sourcePartId: one.partId,
    status: 'blocked', reason: '此版画稿在本工程的使用或改编受到限制。' });
  await expect(runLibraryOperation(access, folder, { kind: 'sync', characterId: character.id, versionId: deniedVersion.version.id,
    impactScope: exactInstance, proposalPartId: one.partId }, snapshot)).rejects.toThrow('没有经过认可版本核对');
  const proposed = planShotArtworkReturn(local.project, { ...candidate.artwork,
    targets: [{ layerId: active.layer.id, partId: candidate.localPartId }] }, first.id).project;
  expect(proposed.shots.find(shot => shot.id === first.id)?.layers.find(layer => layer.id === active.layer.id)?.characterAppearance?.partImages?.[candidate.localPartId])
    .toMatchObject({ kind: 'image', assetId: local.assetId });
  expect(proposed.shots.at(-1)).toEqual(local.project.shots.at(-1));
  expect(proposed.characters).toEqual(local.project.characters);
  // The existing formal adoption path writes an instance override. A later
  // approved-version check must not mistake that local edit for shared art.
  snapshot = { ...snapshot, project: proposed, baseRevision: 1, revision: 1 };
  expect((await inspect({ kind: 'shot', shotId: first.id }))?.rows[0]?.parts[0])
    .toMatchObject({ status: 'blocked', reason: '保留此镜后来手修的画稿' });
  const template = local.project.shots.find(shot => shot.id === first.id)!;
  const largeEpisode = ProjectSchema.parse({ ...local.project, shots: [...local.project.shots,
    ...Array.from({ length: 40 }, (_, index) => ({ ...template, id: randomUUID(), name: '旧镜 ' + index,
      layers: template.layers.map(layer => ({ ...layer, id: randomUUID(), shotMotion: undefined })) })),
  ] });
  snapshot = { ...snapshot, project: largeEpisode };
  await expect(inspect({ kind: 'episode' })).rejects.toThrow('请选择一个镜头或单个实例');
  const narrowed = await inspect({ kind: 'shot', shotId: first.id });
  expect(narrowed?.rows.map(shot => shot.shotId)).toEqual([first.id]);
  expect(narrowed?.rows[0]?.parts[0]?.status).toBe('available');
  const late = vi.fn().mockReturnValueOnce(structuredClone(snapshot))
    .mockReturnValueOnce({ ...snapshot, revision: 2 });
  await expect(runLibraryOperation({ ...access, readSnapshot: late }, folder, {
    kind: 'sync', characterId: character.id, versionId: incoming.version.id,
    impactScope: { kind: 'instance', shotId: first.id, layerId: active.layer.id }, proposalPartId: one.partId,
  }, snapshot)).rejects.toThrow('工程已变化');
  expect((await projects.openReadOnly(host.projectRoot)).project).toEqual(local.project);

  // The same actual formal Main/renderer path used by the library UI writes
  // a durable narrowly scoped director receipt, not a global library sync.
  const [{ EventEmitter }, { startDesktopAutomation }, { IPC_CHANNELS }, { adoptApprovedArtwork }, { planCharacterAppearance }] = await Promise.all([
    import('node:events'), import('../../src/main/ipc/desktop-automation'), import('../../src/shared/ipc/channels'),
    import('../../src/renderer/features/assets/adoptApprovedArtwork'), import('../../src/domain/services/CharacterAppearanceService'),
  ]);
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() });
  const senderFrame = { routingId: 2 };
  const sender = { id: 12, mainFrame: senderFrame, isLoadingMainFrame: () => false, send: (_: string, raw: unknown) => {
    const request = DesktopAutomationRendererRequestSchema.parse(raw);
    const result = executeDesktopAutomation(request, () => true);
    if (result.ok && request.command.name === 'query') result.data.desktopAvailability = {
      hasProject: true, dirty: false, paused: false, busy: false, navigationBlocked: false, lifecycleAvailable: true, visualAvailable: true,
    };
    ipc.emit(IPC_CHANNELS.DESKTOP_AUTOMATION_RESPONSE, { sender, senderFrame }, { requestId: request.requestId, result });
  } };
  const connect = () => startDesktopAutomation({ ipcMain: ipc as unknown as import('electron').IpcMain, cliFile: 'panda-live.cjs',
    userData: directory, appVersion: 'test', getWindow: () => ({ isDestroyed: () => false, webContents: sender }) as unknown as import('electron').BrowserWindow });
  let close = await connect();
  const run = (command: import('../../src/shared/desktop-automation-api').DesktopRehearsalWorkbenchCommand) =>
    ipc.handle.mock.calls.filter(([name]) => name === IPC_CHANNELS.DESKTOP_AUTOMATION_REHEARSAL).at(-1)![1]({ sender, senderFrame }, command);
  try {
    editorProjectStore.open(host.projectRoot, local.project);
    const baseSnapshot = editorProjectStore.getSnapshot()!;
    snapshot = { ...snapshot, project: baseSnapshot.project, revision: baseSnapshot.revision, baseRevision: baseSnapshot.revision,
      openInstanceId: editorProjectStore.getProjectInstanceId()! };
    const refreshProof = async () => (await inspectReport(exactInstance, one.partId)).verifiedArtworkProposal!;
    const verified = await refreshProof();
    const adopted = await adoptApprovedArtwork({ proof: verified, projectId: local.project.id, instanceId: snapshot.openInstanceId,
      stillCurrent: () => editorProjectStore.getSnapshot() === baseSnapshot, refreshProof, run, allowPartial: async () => true });
    expect(adopted).toMatchObject({ status: 'adopted', directorReviewId: expect.any(String) });
    if (adopted.status !== 'adopted') throw Error('missing review');
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    const after = editorProjectStore.getSnapshot()!.project;
    expect(after.characters).toEqual(local.project.characters);
    expect(after.shots.find(shot => shot.id === second.id)).toEqual(local.project.shots.find(shot => shot.id === second.id));
    expect(editorProjectStore.undo()).toBe(true); expect(editorProjectStore.getSnapshot()!.project).toEqual(local.project);
    expect(editorProjectStore.redo()).toBe(true);
    await projects.save(host.projectRoot, editorProjectStore.getSnapshot()!.project);
    close();
    editorProjectStore.clear(); editorProjectStore.open(host.projectRoot, (await projects.openReadOnly(host.projectRoot)).project);
    close = await connect();
    const localFace = character.importProvenance!.partIdMap![facePartId]!;
    const thirdBytes = Buffer.concat([TINY_PNG_A, Buffer.from('manual edit')]);
    const third = { ...localReplacement, id: randomUUID(), name: '后来手修', relativePath: 'assets/later-manual.png', sha256: sha256(thirdBytes) };
    await writeFile(path.join(host.projectRoot, third.relativePath), thirdBytes);
    const chosen = { kind: 'instance' as const, shotId: first.id, layerId: active.layer.id };
    editorProjectStore.editProject(project => planCharacterAppearance(ProjectSchema.parse({ ...project, assets: [...project.assets, third] }), {
      characterId: character.id, scope: chosen, choices: [{ slot: { kind: 'part', partId: localFace }, assetId: third.id }],
    }).project);
    const manualFace = editorProjectStore.getSnapshot()!.project;
    await projects.save(host.projectRoot, manualFace);
    const current = (await run({ name: 'query', target: { kind: 'project' } })).data;
    const reverse = (preview: boolean) => run({ name: 'director.review', session: current.session, expectedRevision: editorProjectStore.getSnapshot()!.revision,
      action: { kind: 'reverse', reviewId: adopted.directorReviewId as string, ...(preview ? { preview: true } : { operationId: randomUUID() }) } });
    // Editing the same hand after the approved adoption must disclose a conflict.
    editorProjectStore.editProject(project => planCharacterAppearance(project, { characterId: character.id, scope: chosen,
      choices: [{ slot: { kind: 'part', partId: candidate.localPartId! }, assetId: third.id }],
    }).project);
    const handConflict = await reverse(true);
    expect(handConflict.ok).toBe(true);
    expect(handConflict.data.conflicts?.length).toBeGreaterThan(0);
    expect(editorProjectStore.undo()).toBe(true);
    const preview = await reverse(true);
    expect(preview.ok).toBe(true); expect(preview.data.conflicts).toEqual([]);
    expect(editorProjectStore.getSnapshot()!.project).toEqual(manualFace);
    const withdrawn = await reverse(false);
    expect(withdrawn).toMatchObject({ ok: true, data: { directorReviewStatus: 'recorded' } });
    const reversed = editorProjectStore.getSnapshot()!.project;
    const changedLayer = reversed.shots.find(shot => shot.id === first.id)!.layers.find(layer => layer.id === active.layer.id)!;
    expect(changedLayer.characterAppearance?.partImages?.[candidate.localPartId!]).toBeUndefined();
    expect(changedLayer.characterAppearance?.partImages?.[localFace]).toMatchObject({ assetId: third.id });
    expect(changedLayer.shotMotion?.tracks).toEqual(motion.tracks);
    expect(reversed.shots.find(shot => shot.id === second.id)).toEqual(local.project.shots.find(shot => shot.id === second.id));
    expect(reversed.characters).toEqual(local.project.characters);
    await projects.save(host.projectRoot, reversed);
    expect((await projects.openReadOnly(host.projectRoot)).project.shots).toEqual(reversed.shots);
  } finally { close(); editorProjectStore.clear(); }
});

it('finds approved story-time flashback, imports an independent old look and exact action, and retains usable action if old image is missing', async () => {
  const old = await createSourceFixture(await makeTempDir('panda-flashback-old-'));
  const next = await createSourceFixture(await makeTempDir('panda-flashback-new-'));
  const autosave=new AutosaveService({recoveryService:new RecoveryService(),
    clock:{setInterval:()=>0 as unknown as ReturnType<typeof setInterval>,clearInterval:()=>undefined}});
  const savedNotification=vi.fn<NonNullable<ProjectServiceOptions['onProjectSaved']>>((root,project,revision,context)=>{
    if(revision!==undefined)autosave.markFormalSaved(context?.editorRoot??root,project,revision);
  });
  const coordinator=new ProjectOperationCoordinator();
  const locks=vi.spyOn(coordinator,'runExclusive');
  const projects = new ProjectService({onProjectSaved:savedNotification,coordinator});
  const oldActor = old.sourceProject.characters[0]!;
  const nextActor = next.sourceProject.characters[0]!;
  if(oldActor.mode!=='adaptive-parts'||nextActor.mode!=='adaptive-parts')throw Error('fixture actors');
  const part=oldActor.parts[0]!, actionId=randomUUID(), skinId=randomUUID();
  const bitmap=old.sourceProject.assets.find(row=>row.name==='BodyBitmap')!;
  oldActor.parts[0]={...part,visualSource:{kind:'image',assetId:bitmap.id,
    imageMapping:{sourceWidth:1,sourceHeight:1,crop:{x:0,y:0,width:1,height:1},exportScale:1}}};
  oldActor.skins=[{id:skinId,name:'旧造型',partImages:{[part.partId]:{kind:'image',assetId:old.bgAssetId,
    imageMapping:{sourceWidth:1,sourceHeight:1,crop:{x:0,y:0,width:1,height:1},exportScale:1}}}}];
  oldActor.defaultSkinId=skinId;
  const poseId=randomUUID(), mouthPartId=randomUUID();
  oldActor.parts.push({...oldActor.parts[0]!,partId:mouthPartId,displayName:'嘴',drawOrder:1,
    source:{kind:'source-instance',sourceId:'src-part-mouth',sourcePoseFrame:0,effectiveFrame:0}});
  oldActor.mouthPoseSet={driveMode:'mouth-poses',restPoseId:poseId,poses:[{id:poseId,name:'静止',source:{kind:'image',assetId:bitmap.id},target:{kind:'mouth',partId:mouthPartId}}],
    analyzerMapping:{rest:poseId,open:poseId,round:poseId,wide:poseId,closed:poseId}};
  oldActor.actions=[{id:actionId,name:'见蛇',kind:'layered',tracks:[{partId:part.partId,property:'transform.rotationDeg',
    keys:[{timeMs:0,value:0,interpolationToNext:'linear'},{timeMs:500,value:50,interpolationToNext:'linear'},{timeMs:1000,value:100,interpolationToNext:'linear'}]}]}];
  const stage=(fixture:typeof old)=>{
    const project=new ShotService().create(fixture.sourceProject,{durationMs:2000,name:'试拍'});
    const shotId=project.shots[0]!.id;
    const placed=new LayerService().createFromAdaptiveCharacter(project,shotId,fixture.characterId,{x:400,y:300});
    return {...placed,shotId};
  };
  const source=stage(old),target=stage(next);
  const twoReceiverProject=new CharacterService().createAdaptiveParts(target.project,{name:'新接收角色',parts:nextActor.parts});
  const secondReceiver=twoReceiverProject.characters.at(-1)!;
  if(secondReceiver.mode!=='adaptive-parts')throw Error('second receiver fixture');
  let oldProject=upsertCharacterActionEvent(source.project,source.shotId,source.layer.id,{actionId,startMs:500,endMs:1500});
  oldProject=ProjectSchema.parse({...oldProject,shots:oldProject.shots.map(shot=>shot.id===source.shotId?{...shot,timelineEvents:[
    ...shot.timelineEvents,{id:randomUUID(),type:'mouth-pose',origin:'manual',layerId:source.layer.id,poseId,startMs:0,endMs:250}]}:shot)});
  const voices=new DialogueService(),recording=await readFile(path.resolve('tests/fixtures/assets/熊猫 声音.wav'));
  const oldVoice=randomUUID();
  await writeFile(path.join(old.sourceRoot,'assets','old-voice.wav'),recording);
  oldProject=voices.create({...oldProject,assets:[...oldProject.assets,{id:oldVoice,kind:'audio',name:'旧录音',durationMs:250,
    relativePath:'assets/old-voice.wav',mimeType:'audio/wav',sha256:sha256(recording)}]},
    {shotId:source.shotId,characterId:oldActor.id,pointTimeMs:800,text:'旧台词'});
  oldProject=voices.setTiming(oldProject,{shotId:source.shotId,dialogueId:oldProject.shots[0]!.dialogues[0]!.id,startMs:800,endMs:1000});
  oldProject=voices.bindAudio(oldProject,{shotId:source.shotId,dialogueId:oldProject.shots[0]!.dialogues[0]!.id,assetId:oldVoice});
  oldProject=voices.create(oldProject,{shotId:source.shotId,characterId:oldActor.id,pointTimeMs:600,text:'跨越范围的私下说法'});
  const crossing=oldProject.shots[0]!.dialogues.find(line=>line.text==='跨越范围的私下说法')!;
  oldProject=voices.setTiming(oldProject,{shotId:source.shotId,dialogueId:crossing.id,startMs:700,endMs:800});

  const event=oldProject.shots[0]!.timelineEvents.find(row=>row.type==='character-action')!;
  await projects.save(old.sourceRoot,oldProject);
  let live={project:(await projects.save(next.sourceRoot,twoReceiverProject)).project,revision:0,openInstanceId:8,dirty:false};
  const canonicalRoot=await realpath(next.sourceRoot);
  const alias=path.join(await makeTempDir('panda-flashback-alias-'),'opening.pandastage');
  await symlink(canonicalRoot,alias,'junction');
  let activeRoot=canonicalRoot;
  const readActive=(root:string)=>root===activeRoot?live:null;
  let copyBarrier:(()=>Promise<void>)|undefined;
  const copyLocations:string[]=[],rollbackLocations:string[]=[];
  const fileSystem=new AssetImportFileSystemService({
    beforeCopy:async()=>{if(copyBarrier){const run=copyBarrier;copyBarrier=undefined;await run();}},
    afterTemporarySync:async context=>{copyLocations.push(await realpath(context.temporaryPath));},
    beforeRollbackRemove:async file=>{rollbackLocations.push(await realpath(file));},
  });
  const importer=new ProjectResourceImportService({projectService:projects,getCurrentProjectSnapshot:readActive,fileSystem});
  const series=createDesktopAutomationSeries({userData:await makeTempDir('panda-flashback-series-'),projectService:projects,
    readLiveOpeningSnapshot:readActive,selectFlashback:(...args)=>importer.selectSourceProject(...args)});
  const send=async(command:DistributedOmitFlashback)=>{
    const result=await series({name:'series.continuity',seriesId:'series',...command} as DesktopSeriesCommand);
    if(!result.ok)throw Error(result.message);
    return result.data;
  };
  await send({action:'link-episode',episode:{episodeId:'old',projectId:oldProject.id,projectRoot:old.sourceRoot,productionOrder:1,label:'第一集',story:{start:0,end:1000}}});
  await send({action:'link-episode',episode:{episodeId:'new',projectId:live.project.id,projectRoot:next.sourceRoot,productionOrder:2,label:'第二集',story:{start:1000,end:2000}}});
  const range={shotId:source.shotId,layerId:source.layer.id,eventId:event.id,startMs:750,endMs:1250};
  await send({action:'save-resource',resource:{id:'snake',episodeId:'old',resourceId:actionId,kind:'character-action',
    status:'unused-candidate',recordedBy:'作者',suitability:'见蛇',selection:range}});
  const review=await send({action:'review-performance',resourceRecordId:'snake'});
  await send({action:'approve-resource',resourceRecordId:'snake',expectedDefinitionHash:review.definitionHash as string,expectedPerformanceHash:review.performanceHash as string,
    approval:{director:'作者',scope:{kind:'series'},note:'旧回忆',performance:{...range,usage:'example',purpose:'见蛇',conditions:'只借演员',reasonAuthor:'作者'}}});
  const search={action:'search-performances',episodeId:'new',terms:['见蛇']} as const;
  expect((await send({...search,terms:['见蛇'],storyTime:1500})).rows).toEqual([]);
  const rows=(await send({...search,terms:['见蛇'],storyTime:500})).rows as import('../../src/shared/desktop-automation-series-api').SeriesPerformanceSearchRow[];
  const occurrence=rows[0]?.source?.borrowOccurrence;
  if(!occurrence)throw Error('approved locator missing');
  const negativeSearch={...search,terms:['旧台词','走得像机器人'],performanceUsage:'counterexample' as const};
  const negativeApproval={director:'作者',scope:{kind:'series' as const},note:'走得像机器人',retainCounterexampleEvidence:true as const,
    performance:{...range,usage:'counterexample' as const,purpose:'不适用自然戏',conditions:'只在特定戏再试',reasonAuthor:'作者'}};
  await send({action:'approve-resource',resourceRecordId:'snake',expectedDefinitionHash:review.definitionHash as string,
    expectedPerformanceHash:review.performanceHash as string,approval:negativeApproval});
  // Neither private scene dialogue nor action borrowing is granted by a negative reason alone.
  expect((await send(negativeSearch)).rows).toEqual([]);
  const negativeReason=await send({...negativeSearch,terms:['走得像机器人']});
  expect(negativeReason.rows).toMatchObject([{performanceUsage:'counterexample',reason:'走得像机器人',status:'verified'}]);
  expect((negativeReason.rows as import('../../src/shared/desktop-automation-series-api').SeriesPerformanceSearchRow[])[0]!.source!.borrowOccurrence).toBeUndefined();
  await send({action:'approve-resource',resourceRecordId:'snake',expectedDefinitionHash:review.definitionHash as string,
    expectedPerformanceHash:review.performanceHash as string,expectedSceneContextHash:review.sceneContextHash as string,
    approval:{...negativeApproval,allowCounterexampleBorrow:true}});
  const negativeRows=(await send(negativeSearch)).rows as import('../../src/shared/desktop-automation-series-api').SeriesPerformanceSearchRow[];
  expect(negativeRows).toMatchObject([{performanceUsage:'counterexample',reason:'走得像机器人',source:{startMs:750,endMs:1250,
    dialogueEvidence:[{text:'旧台词',startMs:800,endMs:1000}]}}]);
  expect((await send({...negativeSearch,terms:['跨越范围的私下说法','走得像机器人']})).rows).toEqual([]);
  const negativeOccurrence=negativeRows[0]!.source!.borrowOccurrence!;
  expect(negativeOccurrence.performanceUsage).toBe('counterexample');
  const negativeRequest={action:'prepare-flashback',episodeId:'new',occurrence:negativeOccurrence,currentCharacterId:secondReceiver.id,
    counterexampleIntent:'机器人戏'} as const;
  expect(await series({name:'series.continuity',seriesId:'series',...negativeRequest,counterexampleIntent:undefined})).toMatchObject({ok:false});
  expect(await series({name:'series.continuity',seriesId:'series',...negativeRequest,currentCharacterId:undefined})).toMatchObject({ok:false});
  expect(await series({name:'series.continuity',seriesId:'series',...negativeRequest,occurrence:{...negativeOccurrence,performanceUsage:undefined}})).toMatchObject({ok:false});
  expect((await send({...search,terms:['走得像机器人']})).rows).toEqual([]);
  const missingSource=old.sourceRoot+'.missing';
  await rename(old.sourceRoot,missingSource);
  try {
    const unavailable=(await send({...negativeSearch,terms:['走得像机器人']})).rows as import('../../src/shared/desktop-automation-series-api').SeriesPerformanceSearchRow[];
    expect(unavailable).toMatchObject([{status:'unavailable',reason:'走得像机器人'}]);
    expect(unavailable[0]!.source).toBeUndefined();
    expect((await send(negativeSearch)).rows).toEqual([]);
  } finally { await rename(missingSource,old.sourceRoot); }
  const request={action:'prepare-flashback',episodeId:'new',occurrence} as const;
  const prepared=await send(request);
  expect(prepared).toMatchObject({sourceSkinName:'旧造型',sourceRange:{startMs:750,endMs:1250},items:[{supported:true}]});
  const sourceFile=path.join(old.sourceRoot,'project.json');
  const originalBytes=await readFile(sourceFile);
  const scope=()=>({projectRoot:alias,project:live.project,baseRevision:live.revision,openInstanceId:live.openInstanceId});
  const { ProjectResourceImportSelectionSchema }=await import('../../src/shared/project-resource-import-api');
  const selection=ProjectResourceImportSelectionSchema.parse(prepared.selection);
  const apply={...scope(),sourceToken:prepared.sourceToken as string,resources:[selection],reuseIdenticalAssets:false};
  const other=path.join(await makeTempDir('panda-flashback-same-id-other-'),'copy.pandastage');
  await mkdir(path.join(other,'assets'),{recursive:true});
  await writeFile(path.join(other,'project.json'),await readFile(path.join(canonicalRoot,'project.json')));
  for(const file of await readdir(path.join(canonicalRoot,'assets')))
    await writeFile(path.join(other,'assets',file),await readFile(path.join(canonicalRoot,'assets',file)));
  const otherBytes=await readFile(path.join(other,'project.json'));
  await expect(importer.importResources({...apply,projectRoot:other})).rejects.toMatchObject({code:'PROJECT_RESOURCE_SELECTION_STALE'});
  expect(await readFile(path.join(other,'project.json'))).toEqual(otherBytes);
  expect(importer.previewImport(apply)).toMatchObject({ok:true,issues:[]});
  await expect(importer.importResources({...apply,openInstanceId:live.openInstanceId+1})).rejects.toMatchObject({code:'PROJECT_RESOURCE_TARGET_STALE'});
  await expect(importer.importResources({...apply,baseRevision:live.revision+1})).rejects.toMatchObject({code:'PROJECT_RESOURCE_TARGET_STALE'});
  // Retarget the live alias after transaction entry, while an actual asset
  // copy is in progress. The independent same-ID copy must never be written
  // to or rolled back, even temporarily.
  activeRoot=alias;
  const localPrepared=await series({name:'series.continuity',seriesId:'series',...request},{
    projectRoot:alias,projectId:live.project.id,openInstanceId:live.openInstanceId,revision:live.revision,episodeId:'new'});
  if(!localPrepared.ok)throw Error(localPrepared.message);
  const localApply={...scope(),sourceToken:localPrepared.data.sourceToken as string,
    resources:[ProjectResourceImportSelectionSchema.parse(localPrepared.data.selection)],reuseIdenticalAssets:false};
  const assetSnapshot=async(root:string)=>Object.fromEntries(await Promise.all((await readdir(path.join(root,'assets'))).map(async name=>
    [name,await readFile(path.join(root,'assets',name))])));
  const originalAssets=await assetSnapshot(canonicalRoot),otherAssets=await assetSnapshot(other);
  const targetOriginalBytes=await readFile(path.join(canonicalRoot,'project.json'));
  copyBarrier=async()=>{
    await rm(alias,{force:true});
    await symlink(other,alias,'junction');
  };
  // A normal save on the lexical editor alias must serialize with this
  // physical-root transaction. Keep its lock until the import has queued.
  let pendingImport:Promise<ProjectResourceImportOperation>|undefined;
  await coordinator.runExclusive(alias,async()=>{
    locks.mockClear();
    pendingImport=importer.importResources(localApply);
    // Attach the rejection observer before allowing the I/O to start.
    void pendingImport.catch(()=>undefined);
    await vi.waitFor(()=>expect(locks.mock.calls.some(([root])=>root===alias)).toBe(true));
    expect(copyLocations).toEqual([]);
    expect(copyBarrier).toBeDefined();
  });
  await expect(pendingImport).rejects.toMatchObject({code:'PROJECT_RESOURCE_SELECTION_STALE'});
  expect(locks.mock.calls.some(([root])=>root===canonicalRoot)).toBe(true);
  expect(copyLocations.length).toBeGreaterThan(0);
  expect(rollbackLocations.length).toBeGreaterThan(0);
  const physicalAssets=await realpath(path.join(canonicalRoot,'assets'));
  expect([...copyLocations,...rollbackLocations].every(file=>path.dirname(file)===physicalAssets)).toBe(true);
  expect(await assetSnapshot(other)).toEqual(otherAssets);
  expect(await assetSnapshot(canonicalRoot)).toEqual(originalAssets);
  expect(await readFile(path.join(other,'project.json'))).toEqual(otherBytes);
  expect(await readFile(path.join(canonicalRoot,'project.json'))).toEqual(targetOriginalBytes);
  await rm(alias,{force:true});
  await symlink(canonicalRoot,alias,'junction');
  activeRoot=canonicalRoot;
  // Also retain the original native temp-root spelling (8.3 alias on Windows CI).
  expect(realpathSync.native(next.sourceRoot)).toBe(canonicalRoot);
  const result=await importer.importResources({...apply,projectRoot:next.sourceRoot});
  expect(result.projectRoot).toBe(canonicalRoot);
  expect(result.project.shots[0]).toEqual(live.project.shots[0]);
  const flash=result.project.shots.at(-1)!;
  expect(flash.id).not.toBe(source.shotId);
  expect(flash.durationMs).toBe(500);
  expect(flash.audioClips).toEqual([]);
  expect(flash.timelineMarkers?.map(row=>row.name).join(' ')).toContain(event.id);
  const copied=flash.layers[0]!, copiedActor=result.project.characters.find(row=>copied.source.kind==='character'&&row.id===copied.source.characterId);
  if(copiedActor?.mode!=='adaptive-parts')throw Error('copied actor missing');
  expect(copiedActor.id).not.toBe(nextActor.id);
  expect(copiedActor.actions?.[0]).toMatchObject({tracks:[{keys:[{timeMs:0,value:25},{timeMs:250,value:50},{timeMs:500,value:75}]}]});
  expect(await readFile(sourceFile)).toEqual(originalBytes);
  live={...live,project:result.project,revision:result.savedRevision};
  const newEvent=flash.timelineEvents[0]!;
  if(newEvent.type!=='character-action')throw Error('independent action missing');
  let revised=resizeShotDurationNonDestructive(live.project,flash.id,1000).project;
  revised=upsertCharacterActionEvent(revised,flash.id,copied.id,{actionId:newEvent.actionId,eventId:newEvent.id,startMs:250,endMs:1000});
  const newVoice=randomUUID();
  await writeFile(path.join(next.sourceRoot,'assets','new-voice.wav'),recording);
  revised=voices.create({...revised,assets:[...revised.assets,{id:newVoice,kind:'audio',name:'新录音',durationMs:250,
    relativePath:'assets/new-voice.wav',mimeType:'audio/wav',sha256:sha256(recording)}]},
    {shotId:flash.id,characterId:copiedActor.id,pointTimeMs:500,text:'新台词'});
  revised=voices.setTiming(revised,{shotId:flash.id,dialogueId:revised.shots.at(-1)!.dialogues[0]!.id,startMs:500,endMs:700});
  revised=voices.bindAudio(revised,{shotId:flash.id,dialogueId:revised.shots.at(-1)!.dialogues[0]!.id,assetId:newVoice});
  const reread=(await projects.save(next.sourceRoot,revised)).project;
  live={...live,project:reread,revision:live.revision+1};
  const reopened=(await projects.openReadOnly(next.sourceRoot)).project;
  expect(reopened.shots).toEqual(live.project.shots);
  expect(reopened.shots[0]).toEqual(result.project.shots[0]);
  expect(reopened.shots.at(-1)?.timelineEvents[0]).toMatchObject({startMs:250,endMs:1000});
  expect(reopened.shots.at(-1)?.dialogues[0]).toMatchObject({text:'新台词'});
  expect(await readFile(sourceFile)).toEqual(originalBytes);
  expect(await readFile(path.join(old.sourceRoot,'assets','old-voice.wav'))).toEqual(recording);
  await rename(path.join(old.sourceRoot,'assets/bg.png'),path.join(old.sourceRoot,'assets/bg.missing'));
  const incomplete=await send(request);
  expect(incomplete.items).toMatchObject([{supported:false,reason:expect.stringContaining('MountainBg')}]);
  // Actual workbench may be opened on a junction/short-path spelling, while
  // series records retain the canonical path. Prepare must use that editor.
  activeRoot=alias;
  const store=new EditorProjectStore();
  store.open(alias,reopened);
  // Reopening creates a new editor instance/revision with the saved document.
  live={...live,project:store.getSnapshot()!.project,revision:store.getSnapshot()!.revision,openInstanceId:store.getProjectInstanceId()!};
  autosave.track({projectRoot:alias,...live});
  const prepareLocal=async(receiverId:string)=>{
    const response=await series({name:'series.continuity',seriesId:'series',...request,currentCharacterId:receiverId},{
      projectRoot:alias,projectId:live.project.id,openInstanceId:live.openInstanceId,revision:live.revision,episodeId:'new'});
    if(!response.ok)throw Error(response.message);
    return response.data;
  };
  // A prepared token cannot be redirected from the first receiver to the second.
  const priorReceiver=await prepareLocal(nextActor.id);
  const priorSelection=ProjectResourceImportSelectionSchema.parse(priorReceiver.selection);
  expect(priorSelection.actionTarget?.characterId).toBe(nextActor.id);
  await expect(importer.importResources({...scope(),sourceToken:priorReceiver.sourceToken as string,
    resources:[{...priorSelection,actionTarget:{...priorSelection.actionTarget!,characterId:secondReceiver.id}}],
    reuseIdenticalAssets:false})).rejects.toMatchObject({code:'PROJECT_RESOURCE_SELECTION_UNSUPPORTED'});
  const firstReceiverBefore=live.project.characters.find(row=>row.id===nextActor.id);
  const negativeWorkbench=await series({name:'series.continuity',seriesId:'series',...negativeSearch}, {
    projectRoot:alias,projectId:live.project.id,openInstanceId:live.openInstanceId,revision:live.revision,episodeId:'new'});
  expect(negativeWorkbench).toMatchObject({ok:true,data:{rows:[{reason:'走得像机器人',source:{borrowOccurrence:negativeOccurrence}}]}});
  const negativePrepared=await series({name:'series.continuity',seriesId:'series',...negativeRequest},{
    projectRoot:alias,projectId:live.project.id,openInstanceId:live.openInstanceId,revision:live.revision,episodeId:'new'});
  if(!negativePrepared.ok)throw Error(negativePrepared.message);
  const actionOnly=negativePrepared.data;
  expect(actionOnly.note).toContain('原否决状态不变');
  expect(actionOnly.items).toMatchObject([{supported:true}]);
  expect(ProjectResourceImportSelectionSchema.parse(actionOnly.selection).actionTarget?.characterId).toBe(secondReceiver.id);
  const actionApply={...scope(),sourceToken:actionOnly.sourceToken as string,
    resources:[ProjectResourceImportSelectionSchema.parse(actionOnly.selection)],reuseIdenticalAssets:false};
  const targetBytes=await readFile(path.join(canonicalRoot,'project.json'));
  await rm(alias,{force:true});
  await symlink(other,alias,'junction');
  expect(()=>importer.previewImport(actionApply)).toThrow('来源选择已过期');
  await expect(importer.importResources(actionApply)).rejects.toMatchObject({code:'PROJECT_RESOURCE_SELECTION_STALE'});
  expect(await readFile(path.join(other,'project.json'))).toEqual(otherBytes);
  expect(await readFile(path.join(canonicalRoot,'project.json'))).toEqual(targetBytes);
  await rm(alias,{force:true});
  await symlink(canonicalRoot,alias,'junction');
  let partial:ProjectResourceImportOperation|undefined;
  const adopted=await commitCrossProjectResourceImport({store,sourceToken:actionApply.sourceToken,
    resources:actionApply.resources,reuseIdenticalAssets:false,api:{apply:async input=>{
      partial=await importer.importResources(input);
      return ProjectResourceImportApplyResponseSchema.parse({ok:true,status:'completed',...partial});
    }}});
  expect(adopted).toMatchObject({ok:true,borrowedActionCount:1});
  if(!partial)throw Error('formal import receipt missing');
  expect(partial.projectRoot).toBe(alias);
  expect(store.getSnapshot()).toMatchObject({projectRoot:alias,project:partial.project,revision:partial.savedRevision,dirty:false});
  expect(autosave.getProjectSnapshot(alias)).toMatchObject({projectRoot:alias,project:partial.project,revision:partial.savedRevision,dirty:false,openInstanceId:live.openInstanceId});
  expect(savedNotification).toHaveBeenLastCalledWith(canonicalRoot,partial.project,partial.savedRevision,expect.objectContaining({source:'transaction',editorRoot:alias}));
  expect(partial.project.shots).toEqual(live.project.shots);
  expect(partial.importedActions).toEqual([expect.objectContaining({characterId:secondReceiver.id})]);
  expect(partial.project.characters.find(row=>row.id===nextActor.id)).toEqual(firstReceiverBefore);
  expect(await readFile(sourceFile)).toEqual(originalBytes);
  live={...live,project:partial.project,revision:partial.savedRevision};
  const borrowedId=partial.importedActions![0]!.actionId;
  const borrowed=live.project.characters.find(row=>row.id===secondReceiver.id)?.actions?.find(row=>row.id===borrowedId);
  const sourceOccurrence={seriesId:'series',resourceRecordId:'snake',...range};
  expect(borrowed).toMatchObject({captureSource:{projectId:oldProject.id,shotId:source.shotId,layerId:source.layer.id,startFrame:18,endFrame:30},
    borrowedAction:{sourceActionId:actionId,sourceDefinitionHash:review.definitionHash,sourceOccurrence}});
  const extra=new ShotService().create(live.project,{name:'现时造型的回忆动作例外',durationMs:800});
  const extraId=extra.shots.at(-1)!.id;
  const placed=new LayerService().createFromAdaptiveCharacter(extra,extraId,secondReceiver.id,{x:440,y:300});
  const used=upsertCharacterActionEvent(placed.project,extraId,placed.layer.id,{actionId:borrowedId,startMs:0,endMs:500});
  const usedEvent=used.shots.at(-1)!.timelineEvents[0]!;
  live={...live,project:(await projects.save(next.sourceRoot,used)).project,revision:live.revision+1};
  expect((await projects.openReadOnly(next.sourceRoot)).project.characters.find(row=>row.id===secondReceiver.id)?.actions?.find(row=>row.id===borrowedId))
    .toMatchObject({borrowedAction:{sourceDefinitionHash:review.definitionHash,sourceOccurrence}});
  expect(await send({action:'locate-resource',resourceRecordId:'snake',target:{episodeId:'new',characterId:secondReceiver.id}}))
    .toMatchObject({target:{status:'placed',actions:[{actionId:borrowedId,sourceDefinitionHash:review.definitionHash,sourceOccurrence}]}});
  expect(await send({action:'record-resource-use',resourceRecordId:'snake',use:{episodeId:'new',shotId:extraId,layerId:placed.layer.id,eventId:usedEvent.id}}))
    .toMatchObject({status:'recorded',use:{sourceDefinitionHash:review.definitionHash,sourceOccurrence}});
  const resourceAfter=await send({action:'query',resourceRecordId:'snake'});
  expect(resourceAfter.resources).toMatchObject([{scopedApprovals:expect.arrayContaining([
    expect.objectContaining({performance:{...negativeApproval.performance},note:'走得像机器人'}),
    expect.objectContaining({performance:expect.objectContaining({usage:'example'})})
  ])}]);
  await send({action:'exclude-resource',resourceRecordId:'snake',scope:{kind:'series'},excluded:true});
  expect((await send(negativeSearch)).rows).toEqual([]);
  expect(await readFile(sourceFile)).toEqual(originalBytes);
  await send({action:'exclude-resource',resourceRecordId:'snake',scope:{kind:'series'},excluded:false});
  const pending=await prepareLocal(secondReceiver.id);
  await send({action:'withdraw-approval',resourceRecordId:'snake'});
  await expect(importer.importResources({...scope(),sourceToken:pending.sourceToken as string,
    resources:[ProjectResourceImportSelectionSchema.parse(pending.selection)],reuseIdenticalAssets:false})).rejects.toThrow('不再获准');
});
type DistributedOmitFlashback=DesktopSeriesCommand extends infer C?C extends DesktopSeriesCommand?Omit<C,'name'|'seriesId'>:never:never;

// Observe phase cost in the original end-to-end integration (no timeout
// changes, fixture mocking or moving work out of the measured case).
function resourceImportPhaseTrace(example: string) {
  const start = performance.now();
  let previous = start;
  return (phase: string) => {
    const now = performance.now();
    console.info('CI phase #2201', JSON.stringify({ example, phase, elapsedMs: Math.round(now - previous), totalMs: Math.round(now - start) }));
    previous = now;
  };
}

it('publishes only explicitly selected saved trial parts as pending version without rewriting the source or old episode', async () => {
  const phase = resourceImportPhaseTrace('selected-trial');
  const directory = await makeTempDir('panda-selected-trial-');
  const source = await createSourceFixture(directory);
  const folder = path.join(directory, 'library'); await mkdir(folder);
  const projects = new ProjectService(), library = new LocalResourceLibraryService(projects, undefined, undefined, undefined, directory);
  await library.rememberDirectory(folder);
  phase('initialize');
  const original = source.sourceProject.characters[0]!;
  if (original.mode !== 'adaptive-parts') throw Error('fixture');
  const imageAsset = source.sourceProject.assets.find(a => a.id === source.propAssetId)!;
  const body = { ...original.parts[0]!, visualSource: undefined, assetId: imageAsset.id,
    imageMapping: { sourceWidth: 1, sourceHeight: 1, crop: { x: 0, y: 0, width: 1, height: 1 }, exportScale: 1 } };
  const rootBone = { id: randomUUID(), parentBoneId: null, partId: body.partId, restLocal: { x: 0, y: 0, rotationDeg: 0 } };
  const arm = { ...body, partId: randomUUID(), source: { kind: 'manual' as const, sourceId: 'trial-arm' }, displayName: '试装右臂', drawOrder: 1 };
  const spare = { ...arm, partId: randomUUID(), source: { kind: 'manual' as const, sourceId: 'trial-unselected' }, displayName: '未选饰物', drawOrder: 2, assetId: source.bgAssetId };
  const armBone = { id: randomUUID(), parentBoneId: rootBone.id, partId: arm.partId, semanticSlot: 'hand.R' as const, restLocal: { x: 25, y: 0, rotationDeg: 0 } };
  const spareBone = { id: randomUUID(), parentBoneId: rootBone.id, partId: spare.partId, restLocal: { x: 9, y: 0, rotationDeg: 0 } };
  const donorBody = { ...body, partId: randomUUID() }, donorRoot = { ...rootBone, id: randomUUID(), partId: donorBody.partId };
  let base = ProjectSchema.parse({ ...source.sourceProject, characters: [{ ...original, parts: [body], bones: [rootBone] }], shots: [] });
  base = new CharacterService().createAdaptiveParts(base, { name: '补件来源', parts: [donorBody, arm, spare] });
  const donor = base.characters.at(-1)!;
  base = ProjectSchema.parse({ ...base, characters: base.characters.map(row => row.id !== donor.id ? row :
    { ...row, bones: [donorRoot, { ...armBone, parentBoneId: donorRoot.id }, { ...spareBone, parentBoneId: donorRoot.id }] }) });
  base = new ShotService().create(base, { name: '试装镜', durationMs: 1000 });
  const shotId = base.shots[0]!.id;
  const created = new LayerService().createFromAdaptiveCharacter(base, shotId, original.id, { x: 100, y: 100 });
  const layerId = created.layer.id;
  const input = { libraryDirectory: folder, sourceProjectRoot: source.sourceRoot, characterId: original.id };
  await projects.save(source.sourceRoot, created.project);
  const first = await library.publishCharacter(input);
  const { planCharacterAppearance } = await import('../../src/domain/services/CharacterAppearanceService');
  const { applyDesktopCharacterEdit } = await import('../../src/renderer/shell/desktopAutomationCharacter');
  let trial = planCharacterAppearance(created.project, { characterId: original.id, rigDonorId: donor.id, choices: [],
    scope: { kind: 'instance', shotId, layerId }, rigSupplement: { partIds: [arm.partId, spare.partId] } }).project;
  const gesture = source.sourceProject.assets.find(asset => asset.name === 'BodyBitmap')!;
  trial = applyDesktopCharacterEdit(trial, { name: 'character.part.instance.edit', shotId, layerId, partId: arm.partId,
    edit: { kind: 'attachment-key', mode: 'source', timeMs: 250,
      source: { kind: 'image', assetId: gesture.id, imageMapping: body.imageMapping } } }, () => {}).project;
  await projects.save(source.sourceRoot, trial);
  const sourceBytes = await readFile(path.join(source.sourceRoot, 'project.json'));
  phase('saved-trial');
  const scope = { projectRoot: source.sourceRoot, project: (await projects.openReadOnly(source.sourceRoot)).project, baseRevision: 1, openInstanceId: 9 };
  const readSnapshot = () => ({ ...scope, revision: 1 });
  const access = { library, resources: new ProjectResourceImportService({ projectService: projects, getCurrentProjectSnapshot: readSnapshot }), readSnapshot };
  const selection = { shotId, layerId, partIds: [arm.partId], hidePartIds: [], frameMs: 250 };
  const result = await runLibraryOperation(access, folder, { kind: 'trial-preview', characterId: original.id, selection }, scope);
  expect(result.trialPreview).toMatchObject({ previousVersionId: first.version.id, addedParts: [{ partId: arm.partId, name: arm.displayName, assetId: gesture.id }] });
  await expect(runLibraryOperation(access, folder, { kind: 'publish', characterId: original.id, pendingReview: true,
    trial: { selection: { ...selection, frameMs: 0 }, expectedDigest: result.trialPreview!.digest } }, scope)).rejects.toThrow('重新预览');
  const gestureFile = path.join(source.sourceRoot, gesture.relativePath);
  const gestureBytes = await readFile(gestureFile);
  await writeFile(gestureFile, Buffer.from('changed after preview'));
  await expect(runLibraryOperation(access, folder, { kind: 'publish', characterId: original.id, pendingReview: true,
    trial: { selection, expectedDigest: result.trialPreview!.digest } }, scope)).rejects.toThrow('依赖已变化');
  await expect(runLibraryOperation(access, folder, { kind: 'trial-preview', characterId: original.id, selection }, scope)).rejects.toThrow('依赖已变化');
  await writeFile(gestureFile, gestureBytes);
  phase('preview-and-dependency-refusals');
  const command = DesktopAutomationRendererRequestSchema.parse({ appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000,
    sessionId: randomUUID(), command: { name: 'resource.library', session: { sessionId: randomUUID(), projectId: scope.project.id, instanceId: 9 },
      expectedRevision: 1, libraryDirectory: folder, operation: { kind: 'publish', characterId: original.id, pendingReview: true,
        trial: { selection, expectedDigest: result.trialPreview!.digest } } } }).command;
  if (command.name !== 'resource.library') throw Error('command');
  const pending = await runDesktopLibraryOperation(access, source.sourceRoot, command);
  expect(pending.ok).toBe(true);
  const trialVersion = (await library.list(folder))[0]!.versions.at(-1)!;
  expect(trialVersion.review).toBe('pending');
  expect((await library.resolveVersion(folder, first.entry.id)).version.id).toBe(first.version.id);
  phase('pending-publication');
  const openEpisode = async (name: string, versionId?: string) => {
    const episode = await projects.create(path.join(directory, name + '.pandastage'), { name });
    const target = { projectRoot: episode.projectRoot, project: episode.project, baseRevision: 0, openInstanceId: 12 };
    const read = () => ({ ...target, revision: 0 });
    const resources = new ProjectResourceImportService({ projectService: projects, getCurrentProjectSnapshot: read });
    const chosen = await runLibraryOperation({ library, resources, readSnapshot: read }, folder,
      { kind: 'select', entryId: first.entry.id, versionId, mode: 'follow' }, target);
    if (!chosen.selection?.ok || chosen.selection.status !== 'selected') throw Error('selection');
    await resources.importResources({ ...target, sourceToken: chosen.selection.sourceToken, resources: [{ kind: 'character', id: original.id }] });
    return episode.projectRoot;
  };
  const oldEpisode = await openEpisode('old');
  const oldActor = (await projects.openReadOnly(oldEpisode)).project.characters[0];
  const oldBytes = await readFile(path.join(oldEpisode, 'project.json'));
  expect(oldActor).toMatchObject({ parts: [{ displayName: body.displayName }], bones: [{ restLocal: { x: 0 } }] });
  const { castApprovedTrials } = await import('../../src/main/services/SeriesApprovedTrialCasting');
  const seriesProjects = new ProjectService({ castNewSeriesEpisode: (document, template, recognizedDefault) => castApprovedTrials(document, template, projects, library, recognizedDefault) });
  const installed = (await projects.openReadOnly(oldEpisode)).project;
  const slotId = randomUUID();
  const spec = { seriesId: randomUUID(), templateId: randomUUID(), versionId: randomUUID(), version: 1,
    retain: { actors: true, sets: false, recipes: false, director: false, subtitles: true, delivery: false },
    slots: [{ id: slotId, label: '新集演员', kind: 'actor' as const, defaultId: oldActor!.id, required: true }] };
  const template = await seriesProjects.saveAsTemplate({ projectRoot: oldEpisode, project: installed, revision: 0,
    parentDirectory: directory, templateName: 'series', series: spec });
  phase('old-episode-and-template');
  const { DesktopAutomationSocketCommandSchema } = await import('../../src/shared/desktop-automation-api');
  const create = (name: string, bindings?: Record<string, string>, resourceMode?: 'follow' | 'frozen' | 'independent') => {
    const parsed = DesktopAutomationSocketCommandSchema.parse({ name: 'series.template', sessionId: randomUUID(),
      action: { kind: 'episode.create', name, parentDirectory: directory, templateRoot: template.projectRoot,
        episode: { episodeId: randomUUID(), operationId: randomUUID(), templateVersionId: spec.versionId,
          productionOrder: 1, storyStart: 0, storyEnd: 1, ...(resourceMode && { resourceMode }), bindings } } });
    if (parsed.name !== 'series.template' || parsed.action.kind !== 'episode.create') throw Error('command');
    expect(parsed.action.episode.resourceMode).toBe(resourceMode);
    return seriesProjects.createAt(parsed.action.parentDirectory, parsed.action.name, { name }, parsed.action.templateRoot, parsed.action.episode);
  };
  const cast = (project: Project) => project.characters.find(row => row.id === project.seriesTemplate?.resolved?.[slotId]);
  const beforePromotion = await create('before-promotion');
  expect(cast(beforePromotion.project)?.importProvenance?.library?.versionId).toBe(first.version.id);
  await library.decideVersion(folder, first.entry.id, trialVersion.id, 'approved');
  const afterPromotion = await create('after-promotion');
  expect(cast(afterPromotion.project)).toMatchObject({ name: '新集演员', parts: [{ displayName: body.displayName }, { displayName: arm.displayName }],
    bones: [{ restLocal: { x: 0 } }, { semanticSlot: 'hand.R', restLocal: { x: 25 } }],
    importProvenance: { library: { versionId: trialVersion.id, mode: 'frozen' } } });
  expect(afterPromotion.project.seriesTemplate?.episode?.resourceMode).toBe('frozen');
  const followingEpisode = await create('follow-template-actor', undefined, 'follow');
  expect(cast(followingEpisode.project)?.importProvenance?.library).toMatchObject({ versionId: trialVersion.id, mode: 'follow' });
  const independentEpisode = await create('independent-template-actor', undefined, 'independent');
  expect(cast(independentEpisode.project)).toMatchObject({ parts: [{ displayName: body.displayName }] });
  expect(cast(independentEpisode.project)?.importProvenance?.library).toBeUndefined();
  const explicitlyOld = await create('explicit-template-actor', { [slotId]: oldActor!.id });
  expect(cast(explicitlyOld.project)?.importProvenance?.library?.versionId).toBe(first.version.id);
  const frozenEpisode = await create('frozen-template-actor', undefined, 'frozen');
  expect(cast(frozenEpisode.project)?.importProvenance?.library?.versionId).toBe(first.version.id);
  phase('all-version-modes');
  expect(await seriesProjects.readSeriesTemplate(template.projectRoot)).toEqual(template.project);
  expect((await projects.openReadOnly(beforePromotion.projectRoot)).project).toEqual(beforePromotion.project);
  const approved = await library.resolveVersion(folder, first.entry.id);
  expect(approved.version.id).toBe(trialVersion.id);
  const packageProject = (await projects.openReadOnly(approved.projectRoot)).project;
  const actor = packageProject.characters[0]!;
  expect(actor).toMatchObject({ parts: [{ partId: body.partId }, { partId: arm.partId, assetId: gesture.id }], bones: [rootBone, armBone] });
  expect(packageProject.assets.some(asset => asset.id === source.bgAssetId)).toBe(false);
  const publishedFile = path.join(approved.projectRoot, packageProject.assets.find(asset => asset.id === gesture.id)!.relativePath);
  const publishedBytes = await readFile(publishedFile);
  await writeFile(publishedFile, Buffer.from('invalid approved dependency'));
  await expect(create('blocked-cast')).rejects.toThrow('依赖已变化');
  expect(await readdir(directory)).not.toContain('blocked-cast.pandastage');
  await writeFile(publishedFile, publishedBytes);
  expect((await projects.openReadOnly(source.sourceRoot)).project).toEqual(scope.project);
  const newEpisode = await openEpisode('new');
  expect((await projects.openReadOnly(newEpisode)).project.characters[0]).toMatchObject({ parts: [{ displayName: body.displayName }, { displayName: arm.displayName }], bones: [{ restLocal: { x: 0 } }, { restLocal: { x: 25 } }] });
  expect((await projects.openReadOnly(oldEpisode)).project.characters[0]).toEqual(oldActor);
  const explicitOld = await openEpisode('explicit-old', first.version.id);
  expect((await projects.openReadOnly(explicitOld)).project.characters[0]).toMatchObject({ parts: [{ displayName: body.displayName }] });
  expect(await readFile(path.join(source.sourceRoot, 'project.json'))).toEqual(sourceBytes);
  expect(await readFile(path.join(oldEpisode, 'project.json'))).toEqual(oldBytes);
  // A director may also publish an entire approved assembly, not just trial
  // parts. A later ordinary release is not an approval of that release.
  const full = await library.publishCharacter({ ...input, pendingReview: true });
  await library.decideVersion(folder, first.entry.id, full.version.id, 'approved');
  await library.publishCharacter(input);
  const recast = await create('approved-full-assembly');
  expect(cast(recast.project)?.importProvenance?.library).toMatchObject({ versionId: full.version.id, mode: 'frozen' });
  expect(cast((await projects.openReadOnly(afterPromotion.projectRoot)).project)?.importProvenance?.library?.versionId).toBe(trialVersion.id);
  phase('reopen-and-source-integrity');
});

it('imports only a verified handoff item through two isolated continuity stores, then reopens and edits a native action without changing its source', async () => {
  const phase = resourceImportPhaseTrace('isolated-handoff');
  const { SeriesPerformanceHandoffPacketSchema, WorkbenchPerformanceRequestSchema } = await import('../../src/shared/desktop-automation-series-api');
  const { ProjectResourceImportSelectionSchema } = await import('../../src/shared/project-resource-import-api');
  const original = await createSourceFixture(await makeTempDir('panda-handoff-original-'));
  const receiving = await createSourceFixture(await makeTempDir('panda-handoff-receiver-'));
  const third = await createSourceFixture(await makeTempDir('panda-handoff-other-receiver-'));
  phase('initialize');
  const projects = new ProjectService(), actor = original.sourceProject.characters[0]!, receiver = receiving.sourceProject.characters[0]!;
  if (actor.mode !== 'adaptive-parts' || receiver.mode !== 'adaptive-parts') throw Error('fixture actors');
  original.sourceProject.name = '保密工程标题';
  actor.name = '保密演员标题';
  const actionId = randomUUID(), part = actor.parts[0]!;
  actor.actions = [{ id: actionId, name: '保密动作标题', kind: 'layered', tracks: [{ partId: part.partId, property: 'transform.rotationDeg',
    keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' }, { timeMs: 500, value: 50, interpolationToNext: 'linear' },
      { timeMs: 1000, value: 100, interpolationToNext: 'linear' }] }] }];
  const staged = (fixture: typeof original) => {
    const project = new ShotService().create(fixture.sourceProject, { name: '试步', durationMs: 2000 });
    const shot = project.shots[0]!;
    return new LayerService().createFromAdaptiveCharacter(project, shot.id, fixture.characterId, { x: 400, y: 300 });
  };
  const source = staged(original), destination = staged(receiving);
  const sourceShotId = source.project.shots[0]!.id, targetShotId = destination.project.shots[0]!.id;
  const sourceProject = upsertCharacterActionEvent(source.project, sourceShotId, source.layer.id, { actionId, startMs: 500, endMs: 1500 });
  await projects.save(original.sourceRoot, sourceProject);
  const sourceBytes = await readFile(path.join(original.sourceRoot, 'project.json'));
  let live = { project: (await projects.save(receiving.sourceRoot, destination.project)).project, revision: 0, openInstanceId: 10, dirty: false };
  phase('saved-projects');
  const targetRoot = await realpath(receiving.sourceRoot), readLive = (root: string) => root === targetRoot ? live : null;
  const importer = new ProjectResourceImportService({ projectService: projects, getCurrentProjectSnapshot: readLive });
  const senderData = await makeTempDir('panda-handoff-sender-data-'), receiverData = await makeTempDir('panda-handoff-receiver-data-');
  const sourceRoot = await realpath(original.sourceRoot);
  const sourceLive = { project: sourceProject, revision: 0, openInstanceId: 11, dirty: false };
  const thirdRoot = await realpath(third.sourceRoot);
  let activeSenderRoot = sourceRoot;
  const senderSnapshots = new Map([[sourceRoot, sourceLive], [targetRoot, live],
    [thirdRoot, { project: third.sourceProject, revision: 0, openInstanceId: 12, dirty: false }]]);
  const sender = createDesktopAutomationSeries({ userData: senderData, projectService: projects,
    readLiveOpeningSnapshot: root => root === activeSenderRoot ? senderSnapshots.get(root) ?? null : null });
  const receiverApp = () => createDesktopAutomationSeries({ userData: receiverData, projectService: projects,
    readLiveOpeningSnapshot: readLive, selectFlashback: (...args) => importer.selectSourceProject(...args) });
  const receiverSeries = receiverApp();
  const call = async (service: typeof sender, command: DistributedOmitFlashback) => {
    const result = await service({ name: 'series.continuity', seriesId: 'handoff', ...command } as DesktopSeriesCommand);
    if (!result.ok) throw Error(result.message);
    return result.data;
  };
  const event = sourceProject.shots[0]!.timelineEvents.find(row => row.type === 'character-action')!;
  const range = { shotId: sourceShotId, layerId: source.layer.id, eventId: event.id, startMs: 750, endMs: 1250 };
  const register = async (app: typeof sender, permitted: boolean) => {
    for (const [id, root, projectId, order] of [
      ['old', original.sourceRoot, sourceProject.id, 1], ['new', targetRoot, live.project.id, 2],
      ['third', third.sourceRoot, third.sourceProject.id, 3],
    ] as const) await call(app, { action: 'link-episode', episode: { episodeId: id, projectRoot: root, projectId, label: id,
      productionOrder: order, story: { start: order * 1000, end: order * 1000 + 500 } } });
    await call(app, { action: 'bind', binding: { episodeId: 'old', identityId: 'actor', objectId: actor.id, label: '角色', kind: 'character' } });
    await call(app, { action: 'bind', binding: { episodeId: 'new', identityId: 'actor', objectId: receiver.id, label: '接收角色', kind: 'character' } });
    await call(app, { action: 'save-resource', resource: { id: 'stride', episodeId: 'old', resourceId: actionId, kind: 'character-action',
      status: 'unused-candidate', recordedBy: '作者', suitability: '步态', selection: range } });
    if (!permitted) return;
    const proof = await call(app, { action: 'review-performance', resourceRecordId: 'stride' });
    await call(app, { action: 'approve-resource', resourceRecordId: 'stride', expectedDefinitionHash: proof.definitionHash as string,
      expectedPerformanceHash: proof.performanceHash as string, approval: { director: '作者', scope: { kind: 'series' }, note: '脚跟先着地',
        performance: { ...range, usage: 'example', conditions: '稳走', reasonAuthor: '作者' } } });
  };
  // Each freshly saved work starts unlinked. Only its own live saved editor
  // may add the binding; no pre-seeded episode records or foreign roots.
  const director = async (root: string, command: DistributedOmitFlashback, episodeId?: string) => {
    const snapshot = senderSnapshots.get(root)!;
    const request = WorkbenchPerformanceRequestSchema.parse({
      editor: { projectRoot: root, projectId: snapshot.project.id, openInstanceId: snapshot.openInstanceId,
        revision: snapshot.revision, episodeId },
      command: { name: 'series.continuity', seriesId: 'handoff', ...command },
    });
    return sender(request.command, request.editor);
  };
  for (const [id, root, order] of [['old', sourceRoot, 1], ['new', targetRoot, 2], ['third', thirdRoot, 3]] as const) {
    activeSenderRoot = root;
    const snapshot = senderSnapshots.get(root)!;
    expect(await director(root, { action: 'performance-context', projectId: snapshot.project.id }))
      .toMatchObject({ ok: true, data: { links: [] } });
    const command = { action: 'link-episode' as const, episode: { episodeId: id, projectRoot: root, projectId: snapshot.project.id,
      label: id === 'old' ? id : '开场', productionOrder: order, story: { start: order * 1000, end: order * 1000 + 500 } } };
    expect(await director(root, { ...command, episode: { ...command.episode, projectRoot: root === sourceRoot ? targetRoot : sourceRoot } }))
      .toMatchObject({ ok: false });
    snapshot.dirty = true;
    expect(await director(root, command)).toMatchObject({ ok: false });
    snapshot.dirty = false;
    expect(await director(root, command)).toMatchObject({ ok: true, data: { episodeId: id } });
    expect(await director(root, command)).toMatchObject({ ok: false });
    expect(await director(root, { action: 'bind-appearance', episodeId: id,
      objectId: id === 'old' ? actor.id : id === 'new' ? receiver.id : third.characterId, identityId: 'actor', label: '角色' }, id))
      .toMatchObject({ ok: true });
  }
  activeSenderRoot = sourceRoot;
  expect(await director(sourceRoot, { action: 'performance-context', projectId: sourceProject.id }))
    .toMatchObject({ ok: true, data: { links: [{ seriesId: 'handoff', episodeId: 'old',
      handoffRecipients: [{ episodeId: 'new', label: '开场 · 制作顺序 2' }, { episodeId: 'third', label: '开场 · 制作顺序 3' }] }] } });
  const fourth = await createSourceFixture(await makeTempDir('panda-handoff-label-'));
  const fourthRoot = await realpath(fourth.sourceRoot);
  senderSnapshots.set(fourthRoot, { project: fourth.sourceProject, revision: 0, openInstanceId: 13, dirty: false });
  activeSenderRoot = fourthRoot;
  const fourthLink = { episodeId: 'fourth', projectId: fourth.sourceProject.id, projectRoot: fourthRoot,
    label: '开场 · 制作顺序 2', productionOrder: 4, story: { start: 4000, end: 4500 } };
  expect(await director(fourthRoot, { action: 'link-episode', episode: { ...fourthLink, productionOrder: 2 } }))
    .toMatchObject({ ok: false, message: expect.stringContaining('制作顺序 2') });
  expect(await director(fourthRoot, { action: 'link-episode', episode: fourthLink })).toMatchObject({ ok: true });
  activeSenderRoot = sourceRoot;
  expect(await director(sourceRoot, { action: 'performance-context', projectId: sourceProject.id }))
    .toMatchObject({ ok: true, data: { links: [{ handoffRecipients: [
      { episodeId: 'new', label: '开场 · 制作顺序 2' }, { episodeId: 'third', label: '开场 · 制作顺序 3' },
      { episodeId: 'fourth', label: '开场 · 制作顺序 2 · 制作顺序 4' },
    ] }] } });
  // Retain the original independent receiver store and broad-grant coverage.
  await call(sender, { action: 'save-resource', resource: { id: 'stride', episodeId: 'old', resourceId: actionId, kind: 'character-action',
    status: 'unused-candidate', recordedBy: '作者', suitability: '步态', selection: range } });
  const originalProof = await call(sender, { action: 'review-performance', resourceRecordId: 'stride' });
  await call(sender, { action: 'approve-resource', resourceRecordId: 'stride', expectedDefinitionHash: originalProof.definitionHash as string,
    expectedPerformanceHash: originalProof.performanceHash as string, approval: { director: '作者', scope: { kind: 'series' }, note: '脚跟先着地',
      performance: { ...range, usage: 'example', conditions: '稳走', reasonAuthor: '作者' } } });
  await register(receiverSeries, false);
  const manifest = await call(sender, { action: 'prepare-performance-handoff', episodeId: 'old', resourceRecordIds: ['stride'], shareMetadata: true });
  const packet = SeriesPerformanceHandoffPacketSchema.parse(manifest.packet);
  expect(JSON.stringify(packet)).not.toContain('脚跟先着地'); expect(JSON.stringify(packet)).not.toContain(original.sourceRoot);
  const check = { action: 'preview-performance-handoff' as const, episodeId: 'new', packet };
  expect(await call(receiverSeries, check)).toMatchObject({ rows: [{ status: 'stale-or-not-approved', reasonCode: 'not-approved' }] });
  const proof = await call(receiverSeries, { action: 'review-performance', resourceRecordId: 'stride' });
  await call(receiverSeries, { action: 'approve-resource', resourceRecordId: 'stride', expectedDefinitionHash: proof.definitionHash as string,
    expectedPerformanceHash: proof.performanceHash as string, approval: { director: '作者', scope: { kind: 'series' }, note: '脚跟先着地',
      performance: { ...range, usage: 'example', conditions: '稳走', reasonAuthor: '作者' } } });
  const invalid = { ...packet, performances: [...packet.performances, { ...packet.performances[0]!, performanceHash: 'f'.repeat(64) }] };
  const preview = await call(receiverSeries, { ...check, packet: invalid });
  expect(preview).toMatchObject({ rows: [{ status: 'mapping-ready', editableAction: true, reason: '脚跟先着地', reasonAuthor: '作者' },
    { status: 'stale-or-not-approved', reasonCode: 'version-or-identity-mismatch' }] });
  phase('independent-store-verification');
  // A different record of the same Actor/range is approved for this exact
  // receiving work only. A series-wide packet cannot substitute that permission.
  const workRecord = async (service: typeof sender, grant: boolean, kind: 'work-motion' | 'work' = 'work-motion') => {
    await call(service, { action: 'save-resource', resource: { id: 'private-stride', episodeId: 'old', resourceId: actionId,
      kind: 'character-action', status: 'unused-candidate', recordedBy: '私人批注', suitability: '保密剧情', selection: { ...range, comparisonId: '私密对照标签' } } });
    if (grant) {
      const reviewed = await call(service, { action: 'review-performance', resourceRecordId: 'private-stride' });
      await call(service, { action: 'approve-resource', resourceRecordId: 'private-stride', expectedDefinitionHash: reviewed.definitionHash as string,
        expectedPerformanceHash: reviewed.performanceHash as string, approval: { director: '私人姓名', scope: { kind, episodeId: 'new' },
          note: '隐藏剧情秘密', performance: { ...range, usage: 'example', conditions: '私人意见', reasonAuthor: '私人作者' } } });
    }
  };
  await workRecord(sender, false); await workRecord(receiverSeries, false);
  const onlyActionPacket = { action: 'prepare-performance-handoff' as const, episodeId: 'old', recipientEpisodeId: 'new',
    resourceRecordIds: ['private-stride'], shareMetadata: true as const };
  const sourceCommand = async (command: DistributedOmitFlashback) => {
    const response = await director(sourceRoot, command, 'old');
    if (!response.ok) throw Error(response.message);
    return response.data;
  };
  const directorProof = await sourceCommand({ action: 'review-performance', resourceRecordId: 'private-stride' });
  const grantTo = (episodeId: string) => sourceCommand({ action: 'approve-resource', resourceRecordId: 'private-stride',
    expectedDefinitionHash: directorProof.definitionHash as string, expectedPerformanceHash: directorProof.performanceHash as string,
    approval: { director: '私人姓名', scope: { kind: 'work-motion', episodeId }, note: '隐藏剧情秘密',
      performance: { ...range, usage: 'example', conditions: '私人意见', reasonAuthor: '私人作者' } } });
  // No approval of any kind exists for this record before the director's first grant.
  expect(await sourceCommand(onlyActionPacket)).toMatchObject({ packet: null, blocked: ['private-stride'] });
  await grantTo('new');
  expect(await sourceCommand({ action: 'prepare-performance-handoff', episodeId: 'old', resourceRecordIds: ['private-stride'], shareMetadata: true }))
    .toMatchObject({ packet: null, blocked: ['private-stride'] });
  const workManifest = await sourceCommand({ action: 'prepare-performance-handoff', episodeId: 'old',
    recipientEpisodeId: 'new', resourceRecordIds: ['private-stride'], shareMetadata: true });
  const workPacket = SeriesPerformanceHandoffPacketSchema.parse(workManifest.packet);
  // Switch to a second explicitly chosen recipient. Revocation must affect
  // the selected grant alone, with every preview scoped to its live editor.
  await grantTo('third');
  const thirdPacket = SeriesPerformanceHandoffPacketSchema.parse((await sourceCommand({
    action: 'prepare-performance-handoff', episodeId: 'old', recipientEpisodeId: 'third',
    resourceRecordIds: ['private-stride'], shareMetadata: true })).packet);
  expect(thirdPacket.performances[0]!.recipientRef).not.toBe(workPacket.performances[0]!.recipientRef);
  await sourceCommand({ action: 'withdraw-approval', resourceRecordId: 'private-stride',
    approvalScope: { kind: 'work-motion', episodeId: 'third' }, performanceUsage: 'example' });
  for (const [root, episodeId, packet, status] of [[targetRoot, 'new', workPacket, 'mapping-ready'],
    [thirdRoot, 'third', thirdPacket, 'stale-or-not-approved']] as const) {
    activeSenderRoot = root;
    const preview = await director(root, { action: 'preview-performance-handoff', episodeId, packet }, episodeId);
    expect(preview).toMatchObject({ ok: true, data: { rows: [{ status }] } });
    expect(await director(root, { action: 'query', episodeId, resourceRecordId: 'private-stride', recommendResources: true }, episodeId))
      .toMatchObject({ ok: true, data: { resources: [], recommendations: [expect.objectContaining({ resourceRecordId: 'stride' })] } });
    for (const secret of ['私人姓名', '私人意见', '隐藏剧情秘密', original.sourceRoot]) expect(JSON.stringify(preview)).not.toContain(secret);
  }
  activeSenderRoot = sourceRoot;
  expect(workPacket.performances[0]!.recipientRef).toMatch(/^[0-9a-f]{64}$/);
  const workCheck = { action: 'preview-performance-handoff' as const, episodeId: 'new', packet: workPacket };
  expect(await call(receiverSeries, workCheck)).toMatchObject({ rows: [{ status: 'stale-or-not-approved' }] });
  await workRecord(receiverSeries, true, 'work');
  // Broad work access is not an independently opted-in action-only grant.
  expect(await call(receiverSeries, onlyActionPacket)).toMatchObject({ packet: null, blocked: ['private-stride'] });
  expect(await call(receiverSeries, workCheck)).toMatchObject({ rows: [{ status: 'stale-or-not-approved' }] });
  await workRecord(receiverSeries, true);
  // The separate full approval still works, then withdrawing it leaves only
  // the directed action permission, not the previously disclosed review.
  expect(await call(receiverSeries, { action: 'search-performances', episodeId: 'new', terms: ['隐藏剧情秘密'] }))
    .toMatchObject({ rows: [expect.objectContaining({ resourceRecordId: 'private-stride' })] });
  await call(receiverSeries, { action: 'withdraw-approval', resourceRecordId: 'private-stride',
    approvalScope: { kind: 'work', episodeId: 'new' }, performanceUsage: 'example' });
  const ordinarySearch = await call(receiverSeries, { action: 'search-performances', episodeId: 'new', terms: ['角色'] });
  expect(ordinarySearch.rows).not.toEqual(expect.arrayContaining([expect.objectContaining({ resourceRecordId: 'private-stride' })]));
  const ordinaryRecommendation = await call(receiverSeries, { action: 'query', episodeId: 'new', recommendResources: true, resourceRecordId: 'private-stride' });
  expect(ordinaryRecommendation.recommendations).not.toEqual(expect.arrayContaining([expect.objectContaining({ resourceRecordId: 'private-stride' })]));
  expect(ordinaryRecommendation.resources).toEqual([]);
  // A known exact record ID and claimed ownership are not permission to
  // publish the private source's review through a generic CLI record query.
  for (const episodeId of [undefined, 'old']) {
    const hidden = await call(receiverSeries, { action: 'query', episodeId, resourceRecordId: 'private-stride' });
    expect(hidden.resources).toEqual([]);
    for (const secret of ['保密动作标题', '私人批注', '保密剧情', '私人姓名', '隐藏剧情秘密', '私人意见', '私人作者'])
      expect(JSON.stringify(hidden)).not.toContain(secret);
  }
  expect(await receiverSeries({ name: 'series.continuity', seriesId: 'handoff', action: 'query', episodeId: 'old',
    resourceRecordId: 'private-stride', recommendResources: true },
    { episodeId: 'old', projectRoot: targetRoot, projectId: live.project.id, revision: live.revision, openInstanceId: live.openInstanceId }))
    .toMatchObject({ ok: false });
  const restrictedReview = await call(receiverSeries, { action: 'review-performance', resourceRecordId: 'private-stride' });
  expect(restrictedReview.selection).toEqual(range);
  expect(JSON.stringify(restrictedReview)).not.toContain('私密对照标签');
  expect(await sender({ name: 'series.continuity', seriesId: 'handoff', action: 'review-performance', resourceRecordId: 'private-stride' },
    { episodeId: 'old', projectRoot: sourceRoot, projectId: sourceProject.id, revision: 0, openInstanceId: 11 }))
    .toMatchObject({ ok: true, data: { selection: { ...range, comparisonId: '私密对照标签' } } });
  expect(await sender({ name: 'series.continuity', seriesId: 'handoff', action: 'query', episodeId: 'old',
    resourceRecordId: 'private-stride', recommendResources: true },
    { episodeId: 'old', projectRoot: sourceRoot, projectId: sourceProject.id, revision: 0, openInstanceId: 11 }))
    .toMatchObject({ ok: true, data: { resources: [{ id: 'private-stride',
      scopedApprovals: expect.arrayContaining([expect.objectContaining({ note: '隐藏剧情秘密',
        scope: { kind: 'work-motion', episodeId: 'new' } })]) }] } });
  const ordinaryLocate = await call(receiverSeries, { action: 'locate-resource', resourceRecordId: 'private-stride',
    target: { episodeId: 'new', characterId: receiver.id } });
  expect(ordinaryLocate).toMatchObject({ evidenceStatus: 'not-approved' });
  const workPreview = await call(receiverSeries, workCheck);
  expect(workPreview).toMatchObject({ rows: [{ status: 'mapping-ready', editableAction: true }] });
  for (const secret of ['私人批注', '保密剧情', '私人姓名', '隐藏剧情秘密', '私人意见', '私人作者', original.sourceRoot])
    expect(JSON.stringify([workPacket, workPreview])).not.toContain(secret);
  expect(await call(receiverSeries, { ...workCheck, episodeId: 'old' })).toMatchObject({ rows: [{ status: 'stale-or-not-approved' }] });
  expect(await call(receiverSeries, { ...workCheck, episodeId: 'third' })).toMatchObject({ rows: [{ status: 'stale-or-not-approved' }] });
  expect(await call(receiverSeries, { action: 'query', episodeId: 'third', recommendResources: true, resourceRecordId: 'private-stride' }))
    .toMatchObject({ resources: [], recommendations: [expect.objectContaining({ resourceRecordId: 'stride' })] });
  const downgraded = { ...workPacket, performances: workPacket.performances.map(({ recipientRef, ...rest }) => { void recipientRef; return rest; }) };
  expect(await call(receiverSeries, { ...workCheck, packet: downgraded })).toMatchObject({ rows: [{ status: 'stale-or-not-approved' }] });
  const row = (workPreview.rows as { borrowOccurrence: Extract<DesktopSeriesCommand, { action: 'prepare-flashback' }>['occurrence']; characterId: string }[])[0]!;
  const before = await readFile(path.join(targetRoot, 'project.json'));
  const prepare = { action: 'prepare-flashback' as const, episodeId: 'new', occurrence: row.borrowOccurrence, currentCharacterId: row.characterId,
    handoffReference: workPacket.performances[0] };
  // The handoff token cannot be replayed through the generic whole-shot borrower
  // or stripped of its exact receiver/selected-action binding.
  expect(await receiverSeries({ name: 'series.continuity', seriesId: 'handoff', action: prepare.action, episodeId: 'new',
    occurrence: row.borrowOccurrence })).toMatchObject({ ok: false });
  expect(await receiverSeries({ name: 'series.continuity', seriesId: 'handoff', action: prepare.action, episodeId: 'new',
    occurrence: row.borrowOccurrence, currentCharacterId: row.characterId })).toMatchObject({ ok: false });
  const pending = await call(receiverSeries, prepare);
  await call(receiverSeries, { action: 'withdraw-approval', resourceRecordId: 'private-stride',
    approvalScope: { kind: 'work-motion', episodeId: 'new' }, performanceUsage: 'example' });
  expect(await receiverSeries({ name: 'series.continuity', seriesId: 'handoff', ...prepare })).toMatchObject({ ok: false });
  expect(await call(receiverSeries, { action: 'query', episodeId: 'new', recommendResources: true, resourceRecordId: 'private-stride' }))
    .toMatchObject({ resources: [], recommendations: [expect.objectContaining({ resourceRecordId: 'stride' })] });
  const pendingSelection = ProjectResourceImportSelectionSchema.parse(pending.selection);
  await expect(importer.importResources({ projectRoot: targetRoot, project: live.project, baseRevision: live.revision,
    openInstanceId: live.openInstanceId, sourceToken: pending.sourceToken as string,
    resources: [pendingSelection], reuseIdenticalAssets: false })).rejects.toThrow();
  await workRecord(receiverSeries, true);
  const restored = await call(receiverSeries, workCheck);
  const restoredRow = (restored.rows as typeof row[])[0]!;
  const late = await call(receiverSeries, { ...prepare, occurrence: restoredRow.borrowOccurrence });
  const lateSelection = ProjectResourceImportSelectionSchema.parse(late.selection);
  const hashFile = HashService.prototype.hashFile;
  let mediaReads = 0;
  const watched = await realpath(path.join(original.sourceRoot, 'assets', 'body.png'));
  const spy = vi.spyOn(HashService.prototype, 'hashFile').mockImplementation(async function (this: HashService, file, signal, version) {
    const digest = await hashFile.call(this, file, signal, version);
    if (file === watched && ++mediaReads === 2) {
      // The initial import check completed; withdraw during the final
      // native authorize media await, rather than before the operation.
      await call(receiverSeries, { action: 'withdraw-approval', resourceRecordId: 'private-stride',
        approvalScope: { kind: 'work-motion', episodeId: 'new' }, performanceUsage: 'example' });
    }
    return digest;
  });
  try {
    await expect(importer.importResources({ projectRoot: targetRoot, project: live.project, baseRevision: live.revision,
      openInstanceId: live.openInstanceId, sourceToken: late.sourceToken as string, resources: [lateSelection], reuseIdenticalAssets: false }))
      .rejects.toThrow('不再获准');
    expect(mediaReads).toBe(2);
    expect(await readFile(path.join(targetRoot, 'project.json'))).toEqual(before);
  } finally { spy.mockRestore(); }
  await workRecord(receiverSeries, true);
  const reapproved = await call(receiverSeries, workCheck);
  const ready = await call(receiverSeries, { ...prepare, occurrence: (reapproved.rows as typeof row[])[0]!.borrowOccurrence });
  expect(JSON.stringify(ready)).not.toContain('保密动作标题');
  expect(ready).not.toHaveProperty('sourceSkinName');
  expect(ready).not.toHaveProperty('sourceEpisode');
  expect(await readFile(path.join(targetRoot, 'project.json'))).toEqual(before);
  const selected = ProjectResourceImportSelectionSchema.parse(ready.selection);
  expect(selected.actionTarget?.characterId).toBe(receiver.id);
  expect(selected.motionOnly).toBe(true);
  const scope = () => ({ projectRoot: targetRoot, project: live.project, baseRevision: live.revision, openInstanceId: live.openInstanceId });
  const nativePreview = importer.previewImport({ ...scope(), sourceToken: ready.sourceToken as string, resources: [selected], reuseIdenticalAssets: false });
  for (const secret of ['保密工程标题', '保密动作标题', '保密演员标题', original.sourceRoot])
    expect(JSON.stringify(nativePreview)).not.toContain(secret);
  const result = await importer.importResources({ ...scope(), sourceToken: ready.sourceToken as string, resources: [selected], reuseIdenticalAssets: false });
  expect(result.sourceProjectName).toBe('获准动作交接');
  for (const secret of ['保密工程标题', '保密动作标题', '保密演员标题', original.sourceRoot])
    expect(JSON.stringify(result)).not.toContain(secret);
  expect(result.importedActions).toMatchObject([{ characterId: receiver.id }]);
  expect(result.project.shots).toEqual(live.project.shots);
  live = { ...live, project: result.project, revision: result.savedRevision };
  phase('approved-import');
  const imported = result.importedActions![0]!.actionId;
  expect(result.project.assets).toEqual(destination.project.assets);
  expect(result.project.characters.find(row => row.id === receiver.id)?.actions?.find(row => row.id === imported)?.name).toBe('借入动作');
  const reopened = (await projects.openReadOnly(targetRoot)).project;
  const placed = upsertCharacterActionEvent(reopened, targetShotId, destination.layer.id, { actionId: imported, startMs: 0, endMs: 500 });
  const placedEvent = placed.shots[0]!.timelineEvents.find(row => row.type === 'character-action')!;
  const copied = duplicateCharacterActionForInstance(placed, { shotId: targetShotId, layerId: destination.layer.id, eventId: placedEvent.id });
  const edit = resolveCharacterActionInstanceEdit(copied.project, targetShotId, destination.layer.id, 250);
  if (!edit) throw Error('Expected independent editable source key');
  const changed = writeCharacterActionInstanceValues(copied.project, edit, receiver.parts[0]!.partId, { 'transform.rotationDeg': 61 });
  await projects.save(targetRoot, changed);
  const final = (await projects.openReadOnly(targetRoot)).project;
  const action = final.characters.find(row => row.id === receiver.id)?.actions?.find(row => row.id === copied.actionId);
  expect(action).toMatchObject({ tracks: [{ keys: expect.arrayContaining([expect.objectContaining({ timeMs: 250, value: 61 })]) }] });
  expect(await readFile(path.join(original.sourceRoot, 'project.json'))).toEqual(sourceBytes);
  live = { ...live, project: final, revision: live.revision + 1 };
  const recheck = await call(receiverApp(), check);
  expect(recheck).toMatchObject({ rows: [{ status: 'mapping-ready', reason: '脚跟先着地' }] });
  const legacyRow = (recheck.rows as typeof row[])[0]!;
  const legacyReady = await call(receiverSeries, { ...prepare, occurrence: legacyRow.borrowOccurrence,
    currentCharacterId: legacyRow.characterId, handoffReference: packet.performances[0] });
  expect(legacyReady).toMatchObject({ sourceEpisode: 'old', sourceSkinName: '原始造型' });
  const legacySelection = ProjectResourceImportSelectionSchema.parse(legacyReady.selection);
  expect(legacySelection.motionOnly).toBeUndefined();
  const legacyImport = await importer.importResources({ ...scope(), sourceToken: legacyReady.sourceToken as string,
    resources: [legacySelection], reuseIdenticalAssets: false });
  expect(legacyImport.importedActions).toMatchObject([{ characterId: receiver.id }]);
  expect(legacyImport.project.shots).toEqual(final.shots);
  expect(await readFile(path.join(original.sourceRoot, 'project.json'))).toEqual(sourceBytes);
  await call(receiverSeries, { action: 'withdraw-approval', resourceRecordId: 'private-stride' });
  const impact = await call(receiverSeries, { action: 'preview-performance-removal', resourceRecordId: 'private-stride' });
  await call(receiverSeries, { action: 'clear-performance-history', resourceRecordId: 'private-stride',
    expectedHistoryHash: impact.historyHash as string });
  expect(await call(receiverSeries, { action: 'query', resourceRecordId: 'private-stride' })).toMatchObject({ resources: [] });
  expect(await call(receiverSeries, { action: 'query', episodeId: 'new', resourceRecordId: 'private-stride' })).toMatchObject({ resources: [] });
  phase('reopen-edit-and-source-integrity');
});

it('relocates one source library’s actual published result while keeping exact version and project identities', async () => {
  const { createArsenalStorage } = await import('../../src/main/services/arsenal-storage');
  const dir = await makeTempDir('arsenal-result-location-');
  const { sourceRoot, characterId } = await createSourceFixture(dir);
  const catalog = await realpath(await makeTempDir('arsenal-result-catalog-'));
  const other = await realpath(await makeTempDir('arsenal-other-catalog-'));
  const profile = await realpath(await makeTempDir('arsenal-result-profile-'));
  const destination = await realpath(await makeTempDir('arsenal-result-target-'));
  const windowsVolume = await import('../../src/main/services/windows-volume');
  // These freshly-created local fixture roots contain only files written by
  // this test. The Windows helper's separate native lifecycle tests cover
  // provider observations; this case checks the real migration, published
  // package bytes and exact application decisions across repeat probes.
  const fixtureLocal = async (file: string, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    expect([catalog, destination].some(root => {
      const relative = path.relative(root, file);
      return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
    })).toBe(true);
    const info = lstatSync(file, { throwIfNoEntry: false });
    return info && !info.isSymbolicLink() && (info.isFile() || info.isDirectory()) ? 'local' as const : 'unknown' as const;
  };
  const locality = vi.spyOn(windowsVolume, 'queryWindowsFileAvailability').mockImplementation(fixtureLocal);
  try {
    const service = new ProjectService();
    const publication = { libraryDirectory: catalog, sourceProjectRoot: sourceRoot, characterId };
    let storage = await createArsenalStorage(profile);
    let library = new LocalResourceLibraryService(service, undefined, undefined, undefined, profile, storage.resultDirectory);
    const published = await library.publishCharacter(publication);
    const independent = await library.publishCharacter({ ...publication, libraryDirectory: other });
    const previous = await library.resolveVersion(catalog, published.entry.id, published.version.id);
    const original = await readFile(path.join(previous.projectRoot, 'project.json'));
    await storage.changeDurable('results', catalog, destination);
    expect(storage.resultDirectory(catalog)).toBe(catalog);
    storage = await createArsenalStorage(profile);
    library = new LocalResourceLibraryService(service, undefined, undefined, undefined, profile, storage.resultDirectory);
    const moved = storage.resultDirectory(catalog);
    expect(path.dirname(moved)).toBe(destination);
    expect(locality).toHaveBeenCalledWith(path.join(catalog, '.panda-resources', 'project.json'));
    expect(locality).toHaveBeenCalledWith(path.join(moved, '.panda-arsenal-data.json'));
    expect(storage.resultDirectory(other)).toBe(other);
    expect(await library.list(other)).toEqual([independent.entry]);
    expect(await library.list(catalog)).toEqual([published.entry]);
    const resolved = await library.resolveVersion(catalog, published.entry.id, published.version.id);
    expect(resolved.projectRoot).toContain(moved);
    expect(await readFile(path.join(resolved.projectRoot, 'project.json'))).toEqual(original);
    const movedProject = (await service.openReadOnly(resolved.projectRoot)).project;
    expect(movedProject.id).toBe(published.version.id);
    const indexFile = path.join(moved, '.panda-resources', 'project.json');
    const open = vi.spyOn(service, 'openReadOnly');
    try {
      locality.mockImplementation(async file => file === indexFile ? 'cloud-only' : fixtureLocal(file));
      await expect(library.list(catalog)).rejects.toThrow('不可用');
      expect(await library.list(other)).toEqual([independent.entry]);
      locality.mockImplementation(async file => file === path.join(resolved.projectRoot, 'project.json') ? 'unknown' : fixtureLocal(file));
      await expect(library.resolveVersion(catalog, published.entry.id, published.version.id)).rejects.toThrow('不可用');
      expect(open).not.toHaveBeenCalled();
      const asset = path.resolve(resolved.projectRoot, movedProject.assets[0]!.relativePath);
      locality.mockImplementation(async file => file === asset ? 'cloud-only' : fixtureLocal(file));
      await expect(library.resolveVersion(catalog, published.entry.id, published.version.id)).rejects.toThrow('不可用');
      expect(locality).toHaveBeenCalledWith(asset);
    } finally { locality.mockImplementation(fixtureLocal); open.mockRestore(); }
    expect(await library.knownProjectRoots(published.entry.id)).toEqual([await realpath(sourceRoot)]);
    await library.editEntry(catalog, published.entry.id, { name: '新位置成果', favorite: true });
    const updated = await library.publishCharacter({ ...publication, entryId: published.entry.id });
    expect(updated.entry.versions).toHaveLength(2);
    expect(await new LocalResourceLibraryService(service).list(catalog)).toEqual([published.entry]);
    await storage.change({ clear: true });
    storage = await createArsenalStorage(profile);
    library = new LocalResourceLibraryService(service, undefined, undefined, undefined, profile, storage.resultDirectory);
    expect(await library.list(catalog)).toEqual([updated.entry]);
    await rename(moved, moved + '-offline');
    expect(storage.status(catalog)).toMatchObject({ resultDirectory: moved, resultUnavailable: true });
    await expect(library.list(catalog)).rejects.toThrow('不可用');
  } finally { locality.mockRestore(); }
});

it('P7 previews a single native resource with exact dependencies, missing bytes and separate distribution rights without writing a package', async () => {
  const dir = await makeTempDir('panda-native-package-preview-');
  const fixture = await createSourceFixture(dir);
  const folder = path.join(dir, 'library'); await mkdir(folder);
  const asset = fixture.sourceProject.assets.find(row => row.id === fixture.propAssetId)!;
  if (asset.kind !== 'image') throw Error('expected artwork');
  const updated = recordPartSourceEvidence(fixture.sourceProject, asset.id, asset.sha256!, {
    use: 'external-distribution', decision: 'restricted', basis: 'PRIVATE restrictive reason',
  });
  await writeFile(path.join(fixture.sourceRoot, 'project.json'), JSON.stringify(updated));
  const projects = new ProjectService();
  const project = (await projects.openReadOnly(fixture.sourceRoot)).project;
  const library = new LocalResourceLibraryService(projects);
  const scope = { projectRoot: fixture.sourceRoot, project, baseRevision: 1, openInstanceId: 9 };
  const access = { library, resources: { selectSourceProject: vi.fn() }, readSnapshot: () => ({ projectRoot: fixture.sourceRoot,
    project, revision: 1, openInstanceId: 9, dirty: false }) };
  const operation = { kind: 'resource-preview', resource: { kind: 'image', id: asset.id } } as const;
  const preview = await runLibraryOperation(access, folder, operation, scope);
  expect(preview).toMatchObject({ resourcePreview: { total: 1, missing: 0, restricted: 1, assets: [{
    assetId: asset.id, relativePath: asset.relativePath, availability: 'available', distribution: 'restricted',
  }] } });
  expect(JSON.stringify(preview)).not.toContain('PRIVATE restrictive reason');
  expect(await readdir(folder)).toEqual([]);
  await rm(path.join(fixture.sourceRoot, asset.relativePath));
  const missing = await runLibraryOperation(access, folder, operation, scope);
  expect(missing).toMatchObject({ resourcePreview: { total: 1, missing: 1, availableAssetBytes: 0,
    assets: [{ assetId: asset.id, availability: 'missing', distribution: 'restricted' }] } });
  expect(await readdir(folder)).toEqual([]);
});
