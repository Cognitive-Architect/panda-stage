import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import exampleProject from '../../demo-project/project-v1.example.json';
import {
  PROJECT_SCHEMA_VERSION,
  ProjectSchema,
  migrateProject,
  resolveCharacterPartVisualSource,
  type CharacterPartInstanceOverride,
} from '../../src/domain';
import { ProjectService } from '../../src/main/services/ProjectService';
import { RecoveryService } from '../../src/main/services/RecoveryService';
import { RECOVERY_SCHEMA_VERSION } from '../../src/shared/recovery-api';
import { characterPartAnimationFixture } from '../helpers/characterPartAnimationFixture';

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempRoots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

function buildLegacyMotionLayer(layerId: string, baseLayer: Record<string, unknown>) {
  return {
    ...baseLayer,
    id: layerId,
    layerMotionTracks: [
      {
        target: { kind: 'layer', layerId },
        property: 'transform.offsetX',
        keys: [
          { timeMs: 0, value: 0, interpolationToNext: 'linear' },
          { timeMs: 1000, value: 240, interpolationToNext: 'ease-in-out' },
        ],
      },
    ],
  };
}

function buildLegacyProjectEnvelope(
  schemaVersion: 48 | 49,
  withV49Metadata: boolean,
) {
  const base = migrateProject(exampleProject);
  const image = base.assets.find((asset) => asset.kind === 'image')!;
  const audio = base.assets.find((asset) => asset.kind === 'audio')!;
  const raw = JSON.parse(JSON.stringify(base)) as Record<string, unknown>;
  raw.schemaVersion = schemaVersion;

  const animationId = '70000000-0000-4000-8000-000000001632';
  const sha = 'a'.repeat(64);
  const assets = (raw.assets as Record<string, unknown>[]).map((asset) => {
    if (asset.id === image.id) {
      return { ...asset, sha256: sha };
    }
    if (withV49Metadata && asset.id === audio.id) {
      return {
        ...asset,
        usage: 'bgm',
        keywords: ['theme', 'opening'],
      };
    }
    return asset;
  });
  raw.assets = assets;

  const frameDurationMs = 1000 / 24;
  raw.animations = [
    {
      id: animationId,
      name: 'Intro Cycle',
      source: {
        basename: 'intro.fla',
        sha256: 'b'.repeat(64),
        renderTargetId: 'fla-render-target-intro',
        targetKind: 'graphic-symbol',
        targetName: 'Intro',
        startFrameIndex: 0,
        endFrameIndex: 0,
        sourceFps: 24,
        canvas: { width: 1920, height: 1080 },
        documentCanvas: { width: 1920, height: 1080 },
        anchor: { x: 0, y: 0 },
      },
      durationMs: frameDurationMs,
      frames: [
        {
          ordinal: 0,
          sourceFrameIndex: 0,
          assetId: image.id,
          sha256: sha,
          sourceViewport: { x: 0, y: 0, width: 1920, height: 1080 },
          offset: { x: 0, y: 0 },
          startMs: 0,
          durationMs: frameDurationMs,
          createdBySequenceImport: false,
        },
      ],
      ...(withV49Metadata
        ? { usage: 'effect', keywords: ['intro', 'cycle'] }
        : {}),
    },
  ];

  const shots = raw.shots as Array<Record<string, unknown>>;
  const firstShot = shots[0]!;
  const layers = firstShot.layers as Array<Record<string, unknown>>;
  const targetLayer = layers.find((layer) => layer.id !== firstShot.backgroundLayerId) ?? layers[0]!;
  const targetLayerId = String(targetLayer.id);
  const upgradedLayers = layers.map((layer) =>
    layer.id === targetLayerId ? buildLegacyMotionLayer(targetLayerId, layer) : layer,
  );
  firstShot.layers = upgradedLayers;

  const backgroundLayer = layers.find((layer) => layer.id === firstShot.backgroundLayerId)!;
  const templateLayerId = '30000000-0000-4000-8000-000000001632';
  raw.shotTemplates = [
    {
      id: '40000000-0000-4000-8000-000000001632',
      name: 'Legacy Motion Template',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      includeNonDialogueAudio: false,
      snapshot: {
        durationMs: firstShot.durationMs,
        defaultSubtitleStyleId: firstShot.defaultSubtitleStyleId,
        backgroundLayerId: backgroundLayer.id,
        layers: [backgroundLayer, buildLegacyMotionLayer(templateLayerId, targetLayer)],
        timelineEvents: [],
        audioClips: [],
      },
    },
  ];

  return {
    raw,
    audioId: audio.id,
    animationId,
    targetLayerId,
    templateLayerId,
  };
}

describe('UI2 × C01 merge compatibility: V48 / V49 / V52 projects and recovery (#1632)', () => {
  it('opens main V48, UI2 V49, and C01 V52 projects via ProjectService without mutating source files on open, then saves and reopens in the current version', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'panda-stage-1632-compat-'));
    tempRoots.push(dir);
    const service = new ProjectService();

    // 1. Main V48 project with legacy layerMotionTracks in shot & shotTemplate
    const v48Root = join(dir, 'main-v48.pandastage');
    await service.create(v48Root, { name: 'Seed V48' });
    const v48Fixture = buildLegacyProjectEnvelope(48, false);
    const v48Path = join(v48Root, 'project.json');
    const v48DiskBefore = `${JSON.stringify(v48Fixture.raw, null, 2)}\n`;
    await writeFile(v48Path, v48DiskBefore, 'utf8');

    const openedV48 = await service.open(v48Root);
    expect(openedV48.sourceVersion).toBe(48);
    expect(openedV48.migrated).toBe(true);
    expect(openedV48.project.schemaVersion).toBe(PROJECT_SCHEMA_VERSION);
    expect(await readFile(v48Path, 'utf8')).toBe(v48DiskBefore);
    const v48Layer = openedV48.project.shots[0]!.layers.find(
      (layer) => layer.id === v48Fixture.targetLayerId,
    )!;
    expect(v48Layer.shotMotion?.tracks).toHaveLength(1);
    expect(v48Layer.shotMotion?.tracks[0]?.keys[1]?.value).toBe(240);
    expect(
      openedV48.project.shotTemplates?.[0]?.snapshot.layers.find(
        (layer) => layer.id === v48Fixture.templateLayerId,
      )?.shotMotion?.tracks,
    ).toHaveLength(1);

    await service.save(v48Root, openedV48.project);
    const reopenedV48 = await service.open(v48Root);
    expect(reopenedV48.sourceVersion).toBe(PROJECT_SCHEMA_VERSION);
    expect(reopenedV48.migrated).toBe(false);
    expect(reopenedV48.project).toEqual(openedV48.project);

    // 2. UI2 V49 project with audio/animation author metadata + legacy layerMotionTracks
    const v49Root = join(dir, 'ui2-v49.pandastage');
    await service.create(v49Root, { name: 'Seed V49' });
    const v49Fixture = buildLegacyProjectEnvelope(49, true);
    const v49Path = join(v49Root, 'project.json');
    const v49DiskBefore = `${JSON.stringify(v49Fixture.raw, null, 2)}\n`;
    await writeFile(v49Path, v49DiskBefore, 'utf8');

    const openedV49 = await service.open(v49Root);
    expect(openedV49.sourceVersion).toBe(49);
    expect(openedV49.migrated).toBe(true);
    expect(openedV49.project.schemaVersion).toBe(PROJECT_SCHEMA_VERSION);
    // Original V49 project.json on disk is never silently overwritten on read
    expect(await readFile(v49Path, 'utf8')).toBe(v49DiskBefore);

    const v49Audio = openedV49.project.assets.find(
      (asset) => asset.id === v49Fixture.audioId,
    );
    expect(v49Audio?.kind).toBe('audio');
    if (v49Audio?.kind === 'audio') {
      expect(v49Audio.usage).toBe('bgm');
      expect(v49Audio.keywords).toEqual(['theme', 'opening']);
    }
    const v49Anim = openedV49.project.animations.find(
      (animation) => animation.id === v49Fixture.animationId,
    );
    expect(v49Anim?.usage).toBe('effect');
    expect(v49Anim?.keywords).toEqual(['intro', 'cycle']);
    const v49Layer = openedV49.project.shots[0]!.layers.find(
      (layer) => layer.id === v49Fixture.targetLayerId,
    )!;
    expect(v49Layer.shotMotion?.tracks).toHaveLength(1);
    expect(v49Layer.shotMotion?.tracks[0]?.keys[1]?.value).toBe(240);
    expect(
      openedV49.project.shotTemplates?.[0]?.snapshot.layers.find(
        (layer) => layer.id === v49Fixture.templateLayerId,
      )?.shotMotion?.tracks,
    ).toHaveLength(1);

    await service.save(v49Root, openedV49.project);
    const reopenedV49 = await service.open(v49Root);
    expect(reopenedV49.sourceVersion).toBe(PROJECT_SCHEMA_VERSION);
    expect(reopenedV49.migrated).toBe(false);
    expect(reopenedV49.project).toEqual(openedV49.project);

    // 3. Actual C01 V52 bytes with no Part overrides are read unchanged, then
    // the explicit current-version save preserves the full Project.
    const v52Root = join(dir, 'c01-v52.pandastage');
    const createdV52 = await service.create(v52Root, { name: 'Seed V52' });
    const v52Path = join(v52Root, 'project.json');
    const v52DiskBefore = `${JSON.stringify({ ...exampleProject, id: createdV52.project.id, schemaVersion: 52 }, null, 2)}\n`;
    await writeFile(v52Path, v52DiskBefore, 'utf8');
    const openedV52 = await service.open(v52Root);
    expect(openedV52.sourceVersion).toBe(52);
    expect(openedV52.migrated).toBe(true);
    expect(openedV52.project.schemaVersion).toBe(PROJECT_SCHEMA_VERSION);
    expect(openedV52.project.shots.flatMap((shot) => shot.layers)
      .every((layer) => layer.characterPartOverrides === undefined)).toBe(true);
    expect(await readFile(v52Path, 'utf8')).toBe(v52DiskBefore);
    await service.save(v52Root, openedV52.project);
    const reopenedV52 = await service.open(v52Root);
    expect(reopenedV52.sourceVersion).toBe(PROJECT_SCHEMA_VERSION);
    expect(reopenedV52.migrated).toBe(false);
    expect(reopenedV52.project).toEqual(openedV52.project);
  });

  it.each([53, 54, 55] as const)('opens V%s Part edits without inventing Bone poses or writing the original file', async (schemaVersion) => {
    const dir = await mkdtemp(join(tmpdir(), `panda-stage-v${schemaVersion}-part-override-`));
    tempRoots.push(dir);
    const projectRoot = join(dir, `wardrobe-v${schemaVersion}.pandastage`);
    const service = new ProjectService();
    const created = await service.create(projectRoot, { name: `Seed V${schemaVersion}` });
    const { project, layerId, characterId, imagePartId } = characterPartAnimationFixture();
    const definition = project.characters.find(({ id }) => id === characterId)!;
    if (definition.mode !== 'adaptive-parts') throw new Error('Expected an Adaptive Parts fixture');
    const part = definition.parts.find(({ partId }) => partId === imagePartId)!;
    const override: Record<string, CharacterPartInstanceOverride> = {
      [imagePartId]: {
        visual: { source: resolveCharacterPartVisualSource(part),
          alignment: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 } },
      },
    };
    project.shots[0]!.layers.find(({ id }) => id === layerId)!.characterPartOverrides = override;
    if (schemaVersion >= 54) {
      project.shots[0]!.timelineEvents.push({
        id: '70000000-0000-4000-8000-000000001640',
        type: 'character-part-attachment', layerId, partId: imagePartId, startMs: 500, endMs: 500,
        attachment: { kind: 'source', visual: override[imagePartId]!.visual! },
      });
    }
    if (schemaVersion >= 55) override[imagePartId]!.opacity = 0.7;
    const projectPath = join(projectRoot, 'project.json');
    const original = `${JSON.stringify({ ...project, id: created.project.id, schemaVersion }, null, 2)}\n`;
    await writeFile(projectPath, original);
    const opened = await service.open(projectRoot);
    expect(opened.sourceVersion).toBe(schemaVersion);
    expect(opened.migrated).toBe(true);
    const openedLayer = opened.project.shots[0]!.layers.find(({ id }) => id === layerId)!;
    expect(openedLayer.characterPartOverrides).toEqual(override);
    expect(openedLayer.characterBoneBasePose).toBeUndefined();
    expect(opened.project.shots[0]!.timelineEvents).toEqual(project.shots[0]!.timelineEvents);
    expect(await readFile(projectPath, 'utf8')).toBe(original);
    await service.save(projectRoot, opened.project);
    const reopened = await service.open(projectRoot);
    expect(reopened.sourceVersion).toBe(PROJECT_SCHEMA_VERSION);
    expect(reopened.migrated).toBe(false);
    expect(reopened.project).toEqual(opened.project);
  });

  it('detects and restores a UI2 V49 recovery snapshot containing legacy motion and V49 audio/animation metadata', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'panda-stage-1632-recovery-'));
    tempRoots.push(dir);
    const projectRoot = join(dir, 'recover-v49.pandastage');
    const projectService = new ProjectService();
    const recoveryService = new RecoveryService();

    const created = await projectService.create(projectRoot, { name: 'Seed' });
    const v49Fixture = buildLegacyProjectEnvelope(49, true);
    v49Fixture.raw.id = created.project.id;
    const formalProject = ProjectSchema.parse(migrateProject(v49Fixture.raw));
    await projectService.save(projectRoot, formalProject);

    // Write a V49 recovery envelope saved newer than the formal project file
    const seeded = await recoveryService.writeRecovery(projectRoot, formalProject);
    const savedAtMs = Date.now() + 60_000;
    const recoveryDir = dirname(seeded.recoveryFilePath);
    const recoveryPath = join(
      recoveryDir,
      `${formalProject.id}.${savedAtMs}.recovery.json`,
    );
    await writeFile(
      recoveryPath,
      JSON.stringify(
        {
          schemaVersion: RECOVERY_SCHEMA_VERSION,
          projectId: formalProject.id,
          savedAtMs,
          project: {
            ...v49Fixture.raw,
            name: 'Recovered UI2 V49 Draft',
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    const detected = await recoveryService.detectLatest(projectRoot, formalProject);
    expect(detected).not.toBeNull();
    expect(detected?.recoveryFilePath).toBe(recoveryPath);
    expect(detected?.project.schemaVersion).toBe(PROJECT_SCHEMA_VERSION);
    expect(detected?.project.name).toBe('Recovered UI2 V49 Draft');

    const restored = await recoveryService.restore(
      projectRoot,
      recoveryPath,
      formalProject.id,
    );
    expect(restored.project.schemaVersion).toBe(PROJECT_SCHEMA_VERSION);
    const restoredAudio = restored.project.assets.find(
      (asset) => asset.id === v49Fixture.audioId,
    );
    expect(restoredAudio?.kind).toBe('audio');
    if (restoredAudio?.kind === 'audio') {
      expect(restoredAudio.usage).toBe('bgm');
      expect(restoredAudio.keywords).toEqual(['theme', 'opening']);
    }
    const restoredLayer = restored.project.shots[0]!.layers.find(
      (layer) => layer.id === v49Fixture.targetLayerId,
    )!;
    expect(restoredLayer.shotMotion?.tracks).toHaveLength(1);
    expect(restoredLayer.shotMotion?.tracks[0]?.keys[1]?.value).toBe(240);
  });
});
