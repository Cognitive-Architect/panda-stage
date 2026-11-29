import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PROJECT_FPS,
  PROJECT_HEIGHT,
  PROJECT_SCHEMA_VERSION,
  PROJECT_WIDTH,
  ProjectSchema,
  ShotService,
  type Project,
} from '../../src/domain';
import { ProjectService } from '../../src/main/services/ProjectService';
import { ProjectResourceImportService } from '../../src/main/services/ProjectResourceImportService';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const TINY_PNG_BLUE = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

function sha256(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function wavSilence(durationMs: number, sampleRate = 8_000): Buffer {
  const samples = Math.round((sampleRate * durationMs) / 1_000);
  const data = Buffer.alloc(samples, 128);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate, 28);
  header.writeUInt16LE(1, 32);
  header.writeUInt16LE(8, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

const WAV = wavSilence(1_000);

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(
      () => undefined,
    );
  }
});

const NOW = '2026-11-29T03:00:00.000Z';
const ids = {
  project: 'a1553000-0000-4000-8000-000000000001',
  bgAsset: 'a1553000-0000-4000-8000-000000000002',
  charAsset: 'a1553000-0000-4000-8000-000000000003',
  audioAsset: 'a1553000-0000-4000-8000-000000000004',
  character: 'a1553000-0000-4000-8000-000000000005',
  expression: 'a1553000-0000-4000-8000-000000000006',
  voice: 'a1553000-0000-4000-8000-000000000007',
  style: 'a1553000-0000-4000-8000-000000000008',
  shot: 'a1553000-0000-4000-8000-000000000009',
  bgLayer: 'a1553000-0000-4000-8000-00000000000a',
  charLayer: 'a1553000-0000-4000-8000-00000000000b',
  audioClip: 'a1553000-0000-4000-8000-00000000000c',
  override: 'a1553000-0000-4000-8000-00000000000d',
} as const;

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

function buildSourceProject(): Project {
  return ProjectSchema.parse({
    schemaVersion: PROJECT_SCHEMA_VERSION,
    id: ids.project,
    name: '跨工程模板来源',
    width: PROJECT_WIDTH,
    height: PROJECT_HEIGHT,
    fps: PROJECT_FPS,
    assets: [
      {
        id: ids.bgAsset,
        kind: 'image',
        name: '背景',
        relativePath: 'assets/images/bg.png',
        mimeType: 'image/png',
        sha256: sha256(TINY_PNG),
        width: 1,
        height: 1,
        usage: 'background',
        keywords: [],
      },
      {
        id: ids.charAsset,
        kind: 'image',
        name: '角色图',
        relativePath: 'assets/images/char.png',
        mimeType: 'image/png',
        sha256: sha256(TINY_PNG_BLUE),
        width: 1,
        height: 1,
        usage: 'uncategorized',
        keywords: [],
      },
      {
        id: ids.audioAsset,
        kind: 'audio',
        name: 'BGM',
        relativePath: 'assets/audio/bgm.wav',
        mimeType: 'audio/wav',
        sha256: sha256(WAV),
        durationMs: 3_000,
      },
    ],
    animations: [],
    characters: [
      {
        id: ids.character,
        mode: 'single-image',
        name: '主角',
        baseAssetId: ids.charAsset,
        defaultVoiceProfileId: ids.voice,
        defaultExpressionId: ids.expression,
        defaultScale: 1,
        defaultFlipX: false,
        expressions: [
          { id: ids.expression, name: '正常', assetId: ids.charAsset },
        ],
      },
    ],
    voiceProfiles: [
      {
        id: ids.voice,
        name: '默认配音',
        characterId: ids.character,
        locale: 'zh-CN',
        rate: 1,
        pitch: 0,
      },
    ],
    subtitleStyles: [subtitleStyle(ids.style, '来源字幕')],
    shots: [
      {
        id: ids.shot,
        name: '开场',
        durationMs: 3_000,
        defaultSubtitleStyleId: ids.style,
        backgroundLayerId: ids.bgLayer,
        layers: [
          {
            id: ids.bgLayer,
            name: '背景',
            source: { kind: 'asset', assetId: ids.bgAsset },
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
            id: ids.charLayer,
            name: '主角',
            source: {
              kind: 'character',
              characterId: ids.character,
              expressionId: ids.expression,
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
            id: ids.audioClip,
            name: 'BGM',
            assetId: ids.audioAsset,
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
              id: ids.override,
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

async function writeSourceProject(root: string): Promise<Project> {
  await mkdir(path.join(root, 'assets', 'images'), { recursive: true });
  await mkdir(path.join(root, 'assets', 'audio'), { recursive: true });
  const project = new ShotService({
    createId: (() => {
      let counter = 0;
      return () =>
        `a1553100-0000-4000-8000-${String(++counter).padStart(12, '0')}`;
    })(),
    now: () => new Date(NOW),
  }).saveShotTemplate(buildSourceProject(), ids.shot, {
    name: '开场布景模板',
    includeNonDialogueAudio: true,
  });
  await writeFile(path.join(root, 'project.json'), JSON.stringify(project));
  await writeFile(path.join(root, 'assets', 'images', 'bg.png'), TINY_PNG);
  await writeFile(path.join(root, 'assets', 'images', 'char.png'), TINY_PNG_BLUE);
  await writeFile(path.join(root, 'assets', 'audio', 'bgm.wav'), WAV);
  return project;
}

describe('cross-project Shot template import transaction (#1443)', () => {
  it('imports a named template, copies its media and instantiates one independent Shot in one revision', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'panda-template-import-'));
    tempDirs.push(tempDir);
    const sourceRoot = path.join(tempDir, 'source.pandastage');
    await mkdir(sourceRoot, { recursive: true });
    const sourceProject = await writeSourceProject(sourceRoot);
    const templateId = sourceProject.shotTemplates![0]!.id;

    const projectService = new ProjectService({ now: () => new Date(NOW) });
    const targetRoot = path.join(tempDir, 'target.pandastage');
    const created = await projectService.create(targetRoot, {
      name: '跨工程模板目标',
    });
    const targetProject = created.project;
    const service = new ProjectResourceImportService({
      projectService,
      getCurrentProjectSnapshot: () => ({
        project: targetProject,
        revision: 1,
      }),
    });

    const chosen = await service.selectSourceProject(
      {
        projectRoot: targetRoot,
        project: targetProject,
        baseRevision: 1,
      },
      sourceRoot,
    );
    if (!chosen.ok || chosen.status !== 'selected') {
      throw new Error('expected a selected source project');
    }
    const templateOption = chosen.items.find(
      (item) => item.kind === 'shot-template',
    )!;
    expect(templateOption).toMatchObject({
      id: templateId,
      name: '开场布景模板',
      supported: true,
      durationMs: 3_000,
      layerCount: 2,
      audioClipCount: 1,
    });

    const request = {
      projectRoot: targetRoot,
      project: targetProject,
      baseRevision: 1,
      sourceToken: chosen.sourceToken,
      resources: [{ kind: 'shot-template' as const, id: templateId }],
    };

    expect(service.previewImport(request)).toMatchObject({
      ok: true,
      selectedCount: 1,
      templateCount: 1,
      characterCount: 1,
      assetCount: 3,
      subtitleStyleCount: 1,
      issues: [],
    });

    const result = await service.importResources(request);
    expect(result.savedRevision).toBe(2);
    expect(result.createdShotIds).toHaveLength(1);
    const createdShotId = result.createdShotIds[0]!;
    const shot = result.project.shots.find((candidate) => candidate.id === createdShotId)!;
    expect(shot.name).toBe('开场布景模板 镜头');
    expect(shot.durationMs).toBe(3_000);
    expect(shot.audioClips).toHaveLength(1);
    expect(result.project.characters).toHaveLength(1);
    expect(result.project.subtitleStyles).toHaveLength(2);
    expect(shot.defaultSubtitleStyleId).toBe(result.project.subtitleStyles[1]!.id);

    // Source project is untouched; target contains copied media files.
    const sourceAfter = ProjectSchema.parse(
      JSON.parse(await readFile(path.join(sourceRoot, 'project.json'), 'utf8')),
    );
    expect(sourceAfter).toEqual(sourceProject);
    const targetDocument = ProjectSchema.parse(
      JSON.parse(await readFile(path.join(targetRoot, 'project.json'), 'utf8')),
    );
    expect(targetDocument).toEqual(result.project);
    for (const asset of result.project.assets) {
      const file = await readFile(
        path.join(targetRoot, ...asset.relativePath.split('/')),
      );
      expect(file.length).toBeGreaterThan(0);
    }

    // Reopening the target keeps the instantiated Shot playable and validated.
    const reopened = await projectService.open(targetRoot);
    expect(reopened.project.shots.map((candidate) => candidate.id)).toEqual([
      createdShotId,
    ]);

    // Importing the same template again creates a second independent instance.
    const secondService = new ProjectResourceImportService({
      projectService,
      getCurrentProjectSnapshot: () => ({
        project: result.project,
        revision: 2,
      }),
    });
    const secondChosen = await secondService.selectSourceProject(
      {
        projectRoot: targetRoot,
        project: result.project,
        baseRevision: 2,
      },
      sourceRoot,
    );
    if (!secondChosen.ok || secondChosen.status !== 'selected') {
      throw new Error('expected a selected source project');
    }
    const second = await secondService.importResources({
      projectRoot: targetRoot,
      project: result.project,
      baseRevision: 2,
      sourceToken: secondChosen.sourceToken,
      resources: [{ kind: 'shot-template', id: templateId }],
    });
    expect(second.project.shots).toHaveLength(2);
    expect(second.createdShotIds).toHaveLength(1);
    expect(second.createdShotIds[0]).not.toBe(createdShotId);
    expect(second.project.characters).toHaveLength(2);
    const secondShot = second.project.shots[1]!;
    expect(secondShot.layers[0]!.id).not.toBe(shot.layers[0]!.id);
    expect(secondShot.camera?.overrides?.[0]?.id).not.toBe(
      shot.camera?.overrides?.[0]?.id,
    );
  });

  it('rejects a template whose media cannot be imported without writing the target project', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'panda-template-import-'));
    tempDirs.push(tempDir);
    const sourceRoot = path.join(tempDir, 'source.pandastage');
    await mkdir(sourceRoot, { recursive: true });
    const sourceProject = await writeSourceProject(sourceRoot);
    const template = sourceProject.shotTemplates![0]!;
    const missingAssetId = 'a1553000-0000-4000-8000-0000000000ff';
    const brokenProject = ProjectSchema.parse({
      ...sourceProject,
      assets: [
        {
          id: missingAssetId,
          kind: 'image',
          name: '缺失素材',
          relativePath: 'assets/images/missing.png',
          mimeType: 'image/png',
          sha256: '0'.repeat(64),
          width: 1,
          height: 1,
          usage: 'prop',
          keywords: [],
        },
        ...sourceProject.assets,
      ],
      shotTemplates: [
        {
          ...template,
          snapshot: {
            ...template.snapshot,
            layers: [
              ...template.snapshot.layers,
              {
                ...template.snapshot.layers[0]!,
                id: 'a1553000-0000-4000-8000-0000000000fe',
                name: '缺失图层',
                source: { kind: 'asset', assetId: missingAssetId },
              },
            ],
          },
        },
      ],
    });
    await writeFile(path.join(sourceRoot, 'project.json'), JSON.stringify(brokenProject));

    const projectService = new ProjectService({ now: () => new Date(NOW) });
    const targetRoot = path.join(tempDir, 'target.pandastage');
    const created = await projectService.create(targetRoot, {
      name: '缺图目标',
    });
    const targetProject = created.project;
    const before = await readFile(path.join(targetRoot, 'project.json'), 'utf8');
    const service = new ProjectResourceImportService({
      projectService,
      getCurrentProjectSnapshot: () => ({
        project: targetProject,
        revision: 1,
      }),
    });
    const chosen = await service.selectSourceProject(
      {
        projectRoot: targetRoot,
        project: targetProject,
        baseRevision: 1,
      },
      sourceRoot,
    );
    if (!chosen.ok || chosen.status !== 'selected') {
      throw new Error('expected a selected source project');
    }
    const option = chosen.items.find((item) => item.kind === 'shot-template')!;
    expect(option.supported).toBe(true);
    await expect(
      service.importResources({
        projectRoot: targetRoot,
        project: targetProject,
        baseRevision: 1,
        sourceToken: chosen.sourceToken,
        resources: [{ kind: 'shot-template', id: option.id }],
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_RESOURCE_SOURCE_INVALID' });
    expect(await readFile(path.join(targetRoot, 'project.json'), 'utf8')).toBe(before);
  });
});
