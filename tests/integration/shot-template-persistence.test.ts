import { mkdtemp, rm } from 'node:fs/promises';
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
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { ShotStore } from '../../src/renderer/stores/shotStore';

const temporaryParents: string[] = [];

async function tempProjectRoot(): Promise<string> {
  const parent = await mkdtemp(
    path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'panda-stage-templates-'),
  );
  temporaryParents.push(parent);
  return path.join(parent, '镜头模板.pandastage');
}

function shotService(prefix: string): ShotService {
  let counter = 0;
  return new ShotService({
    createId: () =>
      `${prefix}-0000-4000-8000-${String(++counter).padStart(12, '0')}`,
    now: () => new Date('2026-11-29T02:00:00.000Z'),
  });
}

afterEach(async () => {
  await Promise.all(
    temporaryParents.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

function projectWithBackgroundShot(projectId: string): Project {
  const now = '2026-11-29T02:00:00.000Z';
  const backgroundAssetId = 'e1442000-0000-4000-8000-000000000001';
  const subtitleStyleId = 'e1442000-0000-4000-8000-000000000002';
  const shotId = 'e1442000-0000-4000-8000-000000000003';
  const backgroundLayerId = 'e1442000-0000-4000-8000-000000000004';
  const cameraOverrideId = 'e1442000-0000-4000-8000-000000000005';
  return ProjectSchema.parse({
    schemaVersion: PROJECT_SCHEMA_VERSION,
    id: projectId,
    name: '镜头模板持久化',
    width: PROJECT_WIDTH,
    height: PROJECT_HEIGHT,
    fps: PROJECT_FPS,
    assets: [
      {
        id: backgroundAssetId,
        kind: 'image',
        name: '背景',
        relativePath: 'assets/images/bg.png',
        mimeType: 'image/png',
        sha256: '3'.repeat(64),
        width: 1920,
        height: 1080,
        usage: 'background',
        keywords: [],
      },
    ],
    animations: [],
    characters: [],
    voiceProfiles: [],
    subtitleStyles: [
      {
        id: subtitleStyleId,
        name: '默认',
        fontFamily: 'Microsoft YaHei',
        fontSize: 42,
        textColor: '#ffffff',
        backgroundColor: '#00000080',
        position: 'bottom',
        align: 'center',
        maxWidth: 1600,
      },
    ],
    shots: [
      {
        id: shotId,
        name: '开场',
        durationMs: 3_000,
        defaultSubtitleStyleId: subtitleStyleId,
        backgroundLayerId,
        layers: [
          {
            id: backgroundLayerId,
            name: '背景',
            source: { kind: 'asset', assetId: backgroundAssetId },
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
        ],
        dialogues: [],
        audioClips: [],
        timelineEvents: [],
        camera: {
          mode: 'manual',
          keys: [
            {
              timeMs: 0,
              centerX: 960,
              centerY: 540,
              zoom: 1.1,
              rotationDeg: 0,
              interpolationToNext: 'linear',
            },
          ],
          overrides: [
            {
              id: cameraOverrideId,
              startMs: 500,
              endMs: 1_500,
              blendInMs: 200,
              blendOutMs: 200,
            },
          ],
        },
      },
    ],
    createdAt: now,
    updatedAt: now,
  });
}

describe('named Shot template persistence (#1442)', () => {
  it('persists templates across save and reopen and instantiates from a reopened template', async () => {
    const root = await tempProjectRoot();
    const projectService = new ProjectService({
      now: () => new Date('2026-11-29T02:00:00.000Z'),
    });
    const created = await projectService.create(root, { name: '镜头模板持久化' });
    const initialProject = projectWithBackgroundShot(created.project.id);

    const editor = new EditorProjectStore();
    const store = new ShotStore(editor, shotService('e1442100'));
    editor.open(root, initialProject);
    store.saveShotTemplate(initialProject.shots[0]!.id, '背景开场模板');
    const saved = editor.getSnapshot()!.project;
    await projectService.save(root, saved, editor.getSnapshot()!.revision);

    const reopened = await projectService.open(root);
    expect(reopened.project.shotTemplates).toEqual(saved.shotTemplates);
    expect(reopened.project.shotTemplates![0]!.name).toBe('背景开场模板');
    expect(reopened.project.shotTemplates![0]!.snapshot.layers).toHaveLength(1);

    const editor2 = new EditorProjectStore();
    const store2 = new ShotStore(editor2, shotService('e1443100'));
    editor2.open(root, reopened.project);
    const templateId = reopened.project.shotTemplates![0]!.id;
    const withInstance = store2.createFromTemplate(templateId, '模板镜头');
    expect(withInstance.shots).toHaveLength(2);
    const templateShot = withInstance.shots[1]!;
    expect(templateShot.layers[0]!.id).not.toBe(
      reopened.project.shots[0]!.layers[0]!.id,
    );
    expect(templateShot.layers[0]!.source).toEqual(
      reopened.project.shots[0]!.layers[0]!.source,
    );
    expect(templateShot.camera?.overrides?.[0]?.id).not.toBe(
      reopened.project.shots[0]!.camera?.overrides?.[0]?.id,
    );
    await projectService.save(root, withInstance, editor2.getSnapshot()!.revision);

    const reopenedAgain = await projectService.open(root);
    expect(reopenedAgain.project.shots).toEqual(withInstance.shots);
    expect(reopenedAgain.project.shotTemplates).toHaveLength(1);
    expect(reopenedAgain.project.assets).toEqual(initialProject.assets);

    // Deleting the template leaves the instantiated Shot playable and persisted.
    const finalProject = store2.deleteShotTemplate(templateId);
    await projectService.save(root, finalProject, editor2.getSnapshot()!.revision);
    const afterDelete = await projectService.open(root);
    expect(afterDelete.project.shotTemplates ?? []).toEqual([]);
    expect(afterDelete.project.shots).toHaveLength(2);
    store.dispose();
    store2.dispose();
  });
});
