import { describe, expect, it } from 'vitest';
import {
  buildImportedProjectCandidate,
  buildProjectResourceImportCatalog,
  buildProjectResourceImportPreview,
  collectProjectResourceClosure,
  PROJECT_FPS,
  PROJECT_HEIGHT,
  PROJECT_SCHEMA_VERSION,
  PROJECT_WIDTH,
  ProjectSchema,
  ShotService,
  type Project,
} from '../../src/domain';
import type { ProjectResourceImportSelection } from '../../src/shared/project-resource-import-api';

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
});
