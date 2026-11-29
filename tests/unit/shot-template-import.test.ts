import { describe, expect, it } from 'vitest';
import {
  buildImportedProjectCandidate,
  buildProjectResourceImportCatalog,
  buildProjectResourceImportPreview,
  collectEffectiveImportScope,
  collectProjectResourceClosure,
  evaluateShotAtTime,
  projectShotMouth,
  PROJECT_FPS,
  PROJECT_HEIGHT,
  PROJECT_SCHEMA_VERSION,
  PROJECT_WIDTH,
  ProjectSchema,
  ShotService,
  type Project,
} from '../../src/domain';
import type { ProjectResourceImportSelection } from '../../src/shared/project-resource-import-api';
import { buildProject, buildProjectWithAnimation, IDS } from './domain/testProject';

const SRC = {
  project: 'a1443000-0000-4000-8000-000000000001',
  bgAsset: 'a1443000-0000-4000-8000-000000000002',
  charAsset: 'a1443000-0000-4000-8000-000000000003',
  audioAsset: 'a1443000-0000-4000-8000-000000000004',
  character: 'a1443000-0000-4000-8000-000000000005',
  expression: 'a1443000-0000-4000-8000-000000000006',
  voice: 'a1443000-0000-4000-8000-000000000007',
  style: 'a1443000-0000-4000-8000-000000000008',
  shot: 'a1443000-0000-4000-8000-000000000009',
  bgLayer: 'a1443000-0000-4000-8000-00000000000a',
  charLayer: 'a1443000-0000-4000-8000-00000000000b',
  bgmClip: 'a1443000-0000-4000-8000-00000000000c',
  override: 'a1443000-0000-4000-8000-00000000000d',
} as const;

const TARGET = {
  project: 'b1443000-0000-4000-8000-000000000001',
  style: 'b1443000-0000-4000-8000-000000000002',
} as const;

const NOW = '2026-11-29T02:00:00.000Z';

function sequentialIds(prefix: string): () => string {
  let counter = 0;
  return () =>
    `${prefix}-0000-4000-8000-${String(++counter).padStart(12, '0')}`;
}

function subtitleStyle(id: string, name: string) {
  return {
    id,
    name,
    fontFamily: 'Microsoft YaHei',
    fontSize: 44,
    textColor: '#ffffff',
    backgroundColor: '#00000080',
    position: 'bottom' as const,
    align: 'center' as const,
    maxWidth: 1600,
  };
}

function sourceProject(): Project {
  return ProjectSchema.parse({
    schemaVersion: PROJECT_SCHEMA_VERSION,
    id: SRC.project,
    name: '来源工程',
    width: PROJECT_WIDTH,
    height: PROJECT_HEIGHT,
    fps: PROJECT_FPS,
    assets: [
      {
        id: SRC.bgAsset,
        kind: 'image',
        name: '背景',
        relativePath: 'assets/images/bg.png',
        mimeType: 'image/png',
        sha256: '1'.repeat(64),
        width: 1920,
        height: 1080,
        usage: 'background',
        keywords: [],
      },
      {
        id: SRC.charAsset,
        kind: 'image',
        name: '角色图',
        relativePath: 'assets/images/char.png',
        mimeType: 'image/png',
        sha256: '2'.repeat(64),
        width: 640,
        height: 640,
        usage: 'uncategorized',
        keywords: [],
      },
      {
        id: SRC.audioAsset,
        kind: 'audio',
        name: 'BGM 音频',
        relativePath: 'assets/audio/bgm.mp3',
        mimeType: 'audio/mpeg',
        sha256: '3'.repeat(64),
        durationMs: 10_000,
      },
    ],
    animations: [],
    characters: [
      {
        id: SRC.character,
        mode: 'single-image',
        name: '主角',
        baseAssetId: SRC.charAsset,
        defaultVoiceProfileId: SRC.voice,
        defaultExpressionId: SRC.expression,
        defaultScale: 1,
        defaultFlipX: false,
        expressions: [
          { id: SRC.expression, name: '正常', assetId: SRC.charAsset },
        ],
      },
    ],
    voiceProfiles: [
      {
        id: SRC.voice,
        name: '默认配音',
        characterId: SRC.character,
        locale: 'zh-CN',
        rate: 1,
        pitch: 0,
      },
    ],
    subtitleStyles: [subtitleStyle(SRC.style, '默认字幕')],
    shots: [
      {
        id: SRC.shot,
        name: '开场',
        durationMs: 3_000,
        defaultSubtitleStyleId: SRC.style,
        backgroundLayerId: SRC.bgLayer,
        layers: [
          {
            id: SRC.bgLayer,
            name: '背景',
            source: { kind: 'asset', assetId: SRC.bgAsset },
            anchor: 'center',
            x: 960,
            y: 540,
            scaleX: 1,
            scaleY: 1,
            rotationDeg: 0,
            opacity: 1,
            visible: true,
            locked: false,
            flipX: false,
            zIndex: 0,
          },
          {
            id: SRC.charLayer,
            name: '主角',
            source: {
              kind: 'character',
              characterId: SRC.character,
              expressionId: SRC.expression,
            },
            anchor: 'center',
            x: 800,
            y: 600,
            scaleX: 0.5,
            scaleY: 0.5,
            rotationDeg: 0,
            opacity: 1,
            visible: true,
            locked: false,
            flipX: false,
            zIndex: 1,
          },
        ],
        audioClips: [
          {
            id: SRC.bgmClip,
            name: 'BGM',
            assetId: SRC.audioAsset,
            role: 'bgm',
            startMs: 0,
            endMs: 3_000,
            offsetMs: 0,
            volume: 0.8,
          },
        ],
        dialogues: [],
        timelineEvents: [],
        camera: {
          mode: 'manual',
          keys: [
            {
              timeMs: 0,
              centerX: 960,
              centerY: 540,
              zoom: 1.2,
              rotationDeg: 0,
              interpolationToNext: 'linear',
            },
          ],
          overrides: [
            {
              id: SRC.override,
              startMs: 500,
              endMs: 1_500,
              blendInMs: 200,
              blendOutMs: 200,
            },
          ],
        },
      },
    ],
    createdAt: NOW,
    updatedAt: NOW,
  });
}

function sourceProjectWithTemplate(): { project: Project; templateId: string } {
  const project = new ShotService({
    createId: sequentialIds('a1443100'),
    now: () => new Date(NOW),
  }).saveShotTemplate(sourceProject(), SRC.shot, {
    name: '开场布景模板',
    includeNonDialogueAudio: true,
  });
  return { project, templateId: project.shotTemplates![0]!.id };
}

function targetProject(): Project {
  return ProjectSchema.parse({
    schemaVersion: PROJECT_SCHEMA_VERSION,
    id: TARGET.project,
    name: '目标工程',
    width: PROJECT_WIDTH,
    height: PROJECT_HEIGHT,
    fps: PROJECT_FPS,
    assets: [],
    animations: [],
    characters: [],
    voiceProfiles: [],
    subtitleStyles: [subtitleStyle(TARGET.style, '默认字幕')],
    shots: [],
    createdAt: NOW,
    updatedAt: NOW,
  });
}

const selection = (templateId: string): ProjectResourceImportSelection => ({
  kind: 'shot-template',
  id: templateId,
});

describe('cross-project named Shot template import (#1443)', () => {
  it('lists a template with its real dependencies and marks unsupported content explicitly', () => {
    const { project, templateId } = sourceProjectWithTemplate();
    const catalog = buildProjectResourceImportCatalog(project, targetProject());
    const option = catalog.find((item) => item.kind === 'shot-template')!;

    expect(option).toMatchObject({
      id: templateId,
      name: '开场布景模板',
      supported: true,
      durationMs: 3_000,
      layerCount: 2,
      audioClipCount: 1,
      dependencyAssetCount: 3,
      dependencyAnimationCount: 0,
    });

    const closure = collectProjectResourceClosure(project, [selection(templateId)]);
    expect(closure.issues).toEqual([]);
    expect(closure.shotTemplateIds).toEqual([templateId]);
    expect(closure.characters.map((character) => character.id)).toEqual([SRC.character]);
    expect(closure.assets.map((asset) => asset.kind).sort()).toEqual([
      'audio',
      'image',
      'image',
    ]);
    expect(closure.subtitleStyles.map((style) => style.id)).toEqual([SRC.style]);
  });

  it('previews template dependencies and reports the created Shot and subtitle style counts', () => {
    const { project, templateId } = sourceProjectWithTemplate();
    const preview = buildProjectResourceImportPreview(
      project,
      targetProject(),
      [selection(templateId)],
    );

    expect(preview.issues).toEqual([]);
    expect(preview.templateCount).toBe(1);
    expect(preview.subtitleStyleCount).toBe(1);
    expect(preview.characterCount).toBe(1);
    expect(preview.assetCount).toBe(3);
    expect(preview.selectedCount).toBe(1);
  });

  it('builds one candidate with mapped definitions, fresh instance IDs and one new Shot', () => {
    const { project, templateId } = sourceProjectWithTemplate();
    const target = targetProject();
    const selections = [selection(templateId)];
    const closure = collectProjectResourceClosure(project, selections);
    const plannedAssets = closure.assets.map((asset, index) => ({
      sourceAsset: asset,
      targetId: `c1443000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
      reused: false,
      targetRelativePath: `assets/${asset.name}`,
      ...(asset.sha256 ? { sha256: asset.sha256 } : {}),
    }));

    const candidate = buildImportedProjectCandidate({
      targetProject: target,
      sourceProject: project,
      closure,
      plannedAssets,
      createId: sequentialIds('d1443000'),
      updatedAtIso: NOW,
      selections,
    });

    expect(candidate.project.shots).toHaveLength(1);
    expect(candidate.createdShotIds).toEqual([candidate.project.shots[0]!.id]);
    const shot = candidate.project.shots[0]!;
    expect(shot.name).toBe('开场布景模板 镜头');
    expect(shot.durationMs).toBe(3_000);

    const importedCharacter = candidate.project.characters[0]!;
    expect(importedCharacter.id).toBe(candidate.characterIdMap.get(SRC.character));
    const importedStyle = candidate.project.subtitleStyles[1]!;
    expect(shot.defaultSubtitleStyleId).toBe(importedStyle.id);
    expect(importedStyle.name).toBe('默认字幕 (2)');

    const characterLayer = shot.layers.find((layer) => layer.source.kind === 'character')!;
    expect(characterLayer.source).toMatchObject({
      kind: 'character',
      characterId: importedCharacter.id,
      expressionId: importedCharacter.expressions?.[0]?.id,
    });
    const backgroundLayer = shot.layers.find((layer) => layer.source.kind === 'asset')!;
    expect(candidate.project.assets.map((asset) => asset.id)).toContain(
      backgroundLayer.source.kind === 'asset' ? backgroundLayer.source.assetId : '',
    );
    const audioClip = shot.audioClips[0]!;
    expect(audioClip.role).toBe('bgm');
    expect(candidate.project.assets.map((asset) => asset.id)).toContain(audioClip.assetId);
    expect(shot.camera?.overrides?.[0]?.id).toBeDefined();
    expect(shot.camera?.overrides?.[0]?.id).not.toBe(SRC.override);

    // Instance identities never reuse the template snapshot's identities.
    const templateSnapshotLayerIds = new Set(
      project.shotTemplates![0]!.snapshot.layers.map((layer) => layer.id),
    );
    for (const layer of shot.layers) {
      expect(templateSnapshotLayerIds.has(layer.id)).toBe(false);
    }
    expect(project.shotTemplates![0]!.snapshot.layers).toHaveLength(2);
  });

  it('keeps unrelated character reuse while template characters are copied (#1484 P2-04)', () => {    const { project, templateId } = sourceProjectWithTemplate();
    const sourceCharacter = project.characters[0]!;
    const characterB = {
      ...structuredClone(sourceCharacter),
      id: 'a1443200-0000-4000-8000-000000000001',
      name: '无关配角',
      defaultVoiceProfileId: 'a1443200-0000-4000-8000-000000000002',
    } as typeof sourceCharacter;
    const voiceB = {
      ...project.voiceProfiles[0]!,
      id: 'a1443200-0000-4000-8000-000000000002',
      characterId: characterB.id,
      name: '配角配音',
    };
    const source = ProjectSchema.parse({
      ...project,
      characters: [...project.characters, characterB],
      voiceProfiles: [...project.voiceProfiles, voiceB],
    });

    const targetCharacter = {
      ...structuredClone(characterB),
      id: 'b1443200-0000-4000-8000-000000000001',
      defaultVoiceProfileId: 'b1443200-0000-4000-8000-000000000002',
      importProvenance: {
        sourceProjectId: source.id,
        sourceDefinitionId: characterB.id,
        importedName: characterB.name,
      },
    } as typeof characterB;
    const targetVoice = {
      ...structuredClone(voiceB),
      id: 'b1443200-0000-4000-8000-000000000002',
      characterId: targetCharacter.id,
    };
    const target = ProjectSchema.parse({
      ...targetProject(),
      assets: source.assets,
      characters: [targetCharacter],
      voiceProfiles: [targetVoice],
    });

    const selections = [
      selection(templateId),
      { kind: 'character' as const, id: characterB.id },
    ];
    const preview = buildProjectResourceImportPreview(
      source,
      target,
      selections,
      false,
      [
        {
          kind: 'character',
          sourceId: characterB.id,
          targetId: targetCharacter.id,
        },
      ],
    );
    expect(preview.characterCount).toBe(1);
    expect(preview.reusedCharacterCount).toBe(1);
    expect(
      preview.reusableDefinitions?.some(
        (candidate) => candidate.sourceId === characterB.id,
      ),
    ).toBe(true);
    expect(
      preview.reusableDefinitions?.some(
        (candidate) => candidate.sourceId === sourceCharacter.id,
      ),
    ).toBe(false);

    const closure = collectProjectResourceClosure(source, selections);
    expect(closure.templateCharacterIds).toEqual([sourceCharacter.id]);
    expect(
      collectEffectiveImportScope(
        source,
        selections,
        closure,
        new Map(),
        new Map([
          [
            characterB.id,
            {
              kind: 'character',
              sourceId: characterB.id,
              sourceName: characterB.name,
              targetId: targetCharacter.id,
              targetName: targetCharacter.name,
              voiceProfileId: targetVoice.id,
              dependencyAnimationIds: [],
              dependencyAssetIds: [],
            },
          ],
        ]),
      ).charactersToCreate.map((character) => character.id),
    ).toEqual([sourceCharacter.id]);

    const plannedAssets = closure.assets.map((asset, index) => ({
      sourceAsset: asset,
      targetId: `c1443200-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
      reused: false,
      targetRelativePath: `assets/${asset.name}`,
    }));
    const reusedCharacters = new Map([
      [
        characterB.id,
        {
          kind: 'character' as const,
          sourceId: characterB.id,
          sourceName: characterB.name,
          targetId: targetCharacter.id,
          targetName: targetCharacter.name,
          voiceProfileId: targetVoice.id,
          dependencyAnimationIds: [],
          dependencyAssetIds: [],
        },
      ],
    ]);
    const candidate = buildImportedProjectCandidate({
      targetProject: target,
      sourceProject: source,
      closure,
      plannedAssets,
      createId: sequentialIds('d1443200'),
      updatedAtIso: NOW,
      selections,
      reusedCharacters,
    });

    expect(candidate.reusedCharacterIds).toEqual([targetCharacter.id]);
    expect(candidate.importedCharacters).toHaveLength(1);
    expect(candidate.importedCharacters[0]!.id).not.toBe(sourceCharacter.id);
    expect(
      candidate.project.characters.map((character) => character.id).sort(),
    ).toEqual(
      [targetCharacter.id, candidate.importedCharacters[0]!.id].sort(),
    );
    expect(candidate.createdShotIds).toHaveLength(1);
    expect(() => ProjectSchema.parse(candidate.project)).not.toThrow();
  });

  it('remaps standalone manual mouth-pose events to the imported pose identity (#1484 P2-03)', () => {
    const sourcePoseId = '90000000-0000-4000-8000-0000000000c1';
    const eventId = '90000000-0000-4000-8000-0000000000c2';
    const base = buildProject();
    const character = base.characters[0]!;
    const mouthPoseSet = {
      poses: [
        {
          id: sourcePoseId,
          name: '闭嘴',
          source: { kind: 'image' as const, assetId: IDS.assetChar },
          target: { kind: 'face' as const },
        },
      ],
      restPoseId: sourcePoseId,
      analyzerMapping: {
        rest: sourcePoseId,
        open: sourcePoseId,
        wide: sourcePoseId,
        round: sourcePoseId,
        closed: sourcePoseId,
      },
      driveMode: 'mouth-poses' as const,
    };
    const source = ProjectSchema.parse({
      ...base,
      characters: [{ ...character, mouthPoseSet }],
      shots: [
        {
          ...base.shots[0]!,
          timelineEvents: [
            {
              id: eventId,
              type: 'mouth-pose',
              layerId: IDS.layerChar,
              startMs: 0,
              endMs: 500,
              origin: 'manual',
              poseId: sourcePoseId,
            },
          ],
        },
      ],
    });
    const service = new ShotService({
      createId: sequentialIds('e1444500'),
      now: () => new Date(NOW),
    });
    const withTemplate = service.saveShotTemplate(source, IDS.shot, {
      name: '独立口型模板',
    });
    expect(
      withTemplate.shotTemplates![0]!.snapshot.timelineEvents,
    ).toHaveLength(1);
    const templateId = withTemplate.shotTemplates![0]!.id;
    const selections: ProjectResourceImportSelection[] = [
      { kind: 'shot-template', id: templateId },
    ];
    const closure = collectProjectResourceClosure(withTemplate, selections);
    const candidate = buildImportedProjectCandidate({
      targetProject: targetProject(),
      sourceProject: withTemplate,
      closure,
      plannedAssets: closure.assets.map((asset, index) => ({
        sourceAsset: asset,
        targetId: `e1444600-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
        reused: false,
        targetRelativePath: `assets/${asset.name}`,
      })),
      createId: sequentialIds('e1444700'),
      updatedAtIso: NOW,
      selections,
    });
    const validated = ProjectSchema.parse(candidate.project);
    const shot = validated.shots[0]!;
    const mouthPoseEvent = shot.timelineEvents.find(
      (event) => event.type === 'mouth-pose',
    );
    expect(mouthPoseEvent).toMatchObject({ startMs: 0, endMs: 500 });
    const importedCharacter = validated.characters[0]!;
    const importedPoseId =
      importedCharacter.mouthPoseSet?.poses[0]?.id;
    expect(importedPoseId).toBeDefined();
    expect(importedPoseId).not.toBe(sourcePoseId);
    expect(
      mouthPoseEvent && 'poseId' in mouthPoseEvent
        ? mouthPoseEvent.poseId
        : undefined,
    ).toBe(importedPoseId);
    const evaluated = projectShotMouth(
      validated,
      shot,
      evaluateShotAtTime(shot, 250, validated),
      null,
    );
    const characterLayer = shot.layers.find(
      (layer) => layer.name === '角色',
    )!;
    const evaluatedCharacter = evaluated.layers.find(
      (layer) => layer.id === characterLayer.id,
    )!;
    expect(evaluatedCharacter.mouthPose?.id).toBe(importedPoseId);
  });

  it('does not create or copy dependency definitions unique to a reused unrelated character (#1486 P2-02)', () => {
    const { project, templateId } = sourceProjectWithTemplate();
    const uniqueAssetId = 'e1444800-0000-4000-8000-000000000001';
    const uniqueAnimationId = 'e1444800-0000-4000-8000-000000000002';
    const characterBId = 'e1444800-0000-4000-8000-000000000003';
    const voiceBId = 'e1444800-0000-4000-8000-000000000004';
    const templateAnimation = buildProjectWithAnimation().animations[0]!;
    const uniqueAnimation = {
      ...structuredClone(templateAnimation),
      id: uniqueAnimationId,
      name: '配角专属动画',
      frames: templateAnimation.frames.map((frame) => ({
        ...frame,
        assetId: uniqueAssetId,
      })),
    };
    const characterB = {
      ...structuredClone(project.characters[0]!),
      id: characterBId,
      name: '无关配角',
      defaultVoiceProfileId: voiceBId,
      talkingAnimationId: uniqueAnimationId,
    };
    const voiceB = {
      ...structuredClone(project.voiceProfiles[0]!),
      id: voiceBId,
      characterId: characterBId,
      name: '配角配音',
    };
    const source = ProjectSchema.parse({
      ...project,
      assets: [
        ...project.assets,
        {
          id: uniqueAssetId,
          kind: 'image',
          name: '配角专属素材',
          relativePath: 'assets/images/b-unique.png',
          mimeType: 'image/png',
          sha256: 'a'.repeat(64),
          width: 640,
          height: 640,
          usage: 'uncategorized',
          keywords: [],
        },
      ],
      animations: [...project.animations, uniqueAnimation],
      characters: [...project.characters, characterB],
      voiceProfiles: [...project.voiceProfiles, voiceB],
    });
    const selections = [
      selection(templateId),
      { kind: 'character' as const, id: characterBId },
    ];
    const closure = collectProjectResourceClosure(source, selections);
    expect(closure.animationIds).toContain(uniqueAnimationId);
    expect(closure.assetIds).toContain(uniqueAssetId);

    const reusedCharacters = new Map([
      [
        characterBId,
        {
          kind: 'character' as const,
          sourceId: characterBId,
          sourceName: characterB.name,
          targetId: 'e1444800-0000-4000-8000-000000000005',
          targetName: characterB.name,
          voiceProfileId: 'e1444800-0000-4000-8000-000000000006',
          dependencyAnimationIds: [],
          dependencyAssetIds: [],
        },
      ],
    ]);
    const scope = collectEffectiveImportScope(
      source,
      selections,
      closure,
      new Map(),
      reusedCharacters,
    );
    expect(scope.charactersToCreate.map((character) => character.id)).toEqual([
      source.characters[0]!.id,
    ]);
    expect(scope.animationsToCreate.map((animation) => animation.id)).not.toContain(
      uniqueAnimationId,
    );
    expect(scope.assetsToTransfer.map((asset) => asset.id)).not.toContain(
      uniqueAssetId,
    );
    expect(scope.subtitleStylesToCreate).toHaveLength(1);

    const candidate = buildImportedProjectCandidate({
      targetProject: targetProject(),
      sourceProject: source,
      closure,
      plannedAssets: scope.assetsToTransfer.map((asset, index) => ({
        sourceAsset: asset,
        targetId: `e1444900-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
        reused: false,
        targetRelativePath: `assets/${asset.name}`,
      })),
      createId: sequentialIds('e1444a00'),
      updatedAtIso: NOW,
      selections,
      reusedCharacters,
    });
    expect(
      candidate.project.animations.some(
        (animation) => animation.id === uniqueAnimationId,
      ),
    ).toBe(false);
    expect(
      candidate.project.assets.some((asset) => asset.id === uniqueAssetId),
    ).toBe(false);
    expect(candidate.createdShotIds).toHaveLength(1);
    expect(() => ProjectSchema.parse(candidate.project)).not.toThrow();
  });
});
