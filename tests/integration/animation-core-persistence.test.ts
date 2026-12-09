import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PROJECT_SCHEMA_VERSION, ShotService, evaluateAnimationClipAtTime } from '../../src/domain';
import { ProjectService } from '../../src/main/services/ProjectService';
import { RecoveryService } from '../../src/main/services/RecoveryService';
import { RecoveryFileSystemService } from '../../src/main/services/RecoveryFileSystemService';
import { RECOVERY_SCHEMA_VERSION } from '../../src/shared/recovery-api';
import { ProjectOperationResponseSchema } from '../../src/shared/project-api';
import { animationCoreFixture } from '../helpers/animationCoreFixture';
import { graphicFaceProject, FACE_GRAPHIC_ID } from '../helpers/graphicFaceProject';

describe('Animation Core file persistence', () => {
  it('upgrades V48 root and Part tracks in shots, templates and recovery without touching the source', async () => {
    const parent = await mkdtemp(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'panda-v48-motion-'));
    try {
      const root = path.join(parent, 'motion.pandastage');
      await mkdir(root);
      const { project, clip, layerId } = animationCoreFixture();
      const shot = project.shots[0]!;
      const layer = shot.layers.find(({ id }) => id === layerId)!;
      const rootTrack = {
        target: { kind: 'layer' as const, layerId },
        property: 'transform.offsetX' as const,
        keys: [
          { timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
          { timeMs: 500, value: 21.25, interpolationToNext: 'step' as const },
        ],
      };
      layer.shotMotion = { ...clip, tracks: [...clip.tracks, rootTrack] };
      const expected = new ShotService().saveShotTemplate(project, shot.id, { name: 'Motion' });
      const toV48 = ({ shotMotion, ...source }: typeof layer) => !shotMotion?.adaptiveBasis ? source : ({
        ...source,
        animationClip: {
          version: 1,
          fixedCharacterCenter: shotMotion.adaptiveBasis.fixedCharacterCenter,
          targetBases: shotMotion.adaptiveBasis.parts,
          tracks: shotMotion.tracks.filter(({ target }) => target.kind !== 'layer'),
        },
        layerMotionTracks: shotMotion.tracks.filter(({ target }) => target.kind === 'layer'),
      });
      const legacy = {
        ...expected,
        schemaVersion: 48,
        shots: expected.shots.map((content) => ({ ...content, layers: content.layers.map(toV48) })),
        shotTemplates: expected.shotTemplates!.map((template) => ({
          ...template,
          snapshot: { ...template.snapshot, layers: template.snapshot.layers.map(toV48) },
        })),
      };
      const file = path.join(root, 'project.json');
      const serialized = JSON.stringify(legacy);
      await writeFile(file, serialized, 'utf8');
      const service = new ProjectService();
      const opened = await service.openReadOnly(root);
      expect(opened).toMatchObject({ migrated: true, sourceVersion: 48, project: expected });
      expect(ProjectOperationResponseSchema.safeParse({ ok: true, value: opened }).success).toBe(true);
      expect(await readFile(file, 'utf8')).toBe(serialized);

      const recoveryFileSystem = new RecoveryFileSystemService();
      const savedAtMs = Date.now() + 60_000;
      const recoveryPath = await recoveryFileSystem.writeRecoveryAtomically(
        root, project.id + "." + savedAtMs + ".recovery.json",
        JSON.stringify({ schemaVersion: RECOVERY_SCHEMA_VERSION, projectId: project.id, savedAtMs, project: legacy }),
      );
      const recovery = await new RecoveryService().restore(root, recoveryPath, project.id);
      expect(recovery.project).toEqual(expected);

      await service.save(root, recovery.project, 1);
      expect(await service.openReadOnly(root)).toMatchObject({ migrated: false, sourceVersion: PROJECT_SCHEMA_VERSION, project: expected });
      expect(await readFile(file, 'utf8')).not.toMatch(/animationClip|layerMotionTracks/);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });
  it('saves and reopens image and Graphic bases with identical seek results', async () => {
    const parent = await mkdtemp(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'panda-core-'));
    try {
      const root = path.join(parent, 'core.pandastage');
      await mkdir(root);
      const { project, clip, layerId } = animationCoreFixture();
      const graphic = graphicFaceProject();
      project.assets = graphic.assets;
      project.animations = graphic.animations;
      const layer = project.shots[0]!.layers.find(l => l.id === layerId)!;
      delete layer.shotMotion;
      const file = path.join(root, 'project.json');
      await writeFile(file, JSON.stringify(project));
      const opened = await new ProjectService().open(root);
      expect(opened.sourceVersion).toBe(PROJECT_SCHEMA_VERSION);
      expect(opened.migrated).toBe(false);
      expect(opened.project).toEqual(project);
      expect(ProjectOperationResponseSchema.safeParse({ ok: true, value: opened }).success).toBe(true);
      const target = { ...clip.adaptiveBasis!.parts[0]!.target, partId: '71000000-0000-4000-8000-000000000002' };
      clip.adaptiveBasis!.parts.push({ ...clip.adaptiveBasis!.parts[0]!, target, drawOrder: 1,
        visualSource: { kind: 'fla-graphic', animationId: FACE_GRAPHIC_ID, instanceTransformOverrides: {
          '0': { '["face-0"]': { a: 1, b: 0, c: 0, d: 1, tx: 12, ty: 5 } },
        } },
      });
      clip.tracks.push({ ...clip.tracks[0]!, target, property: 'transform.scaleX', keys: [
        { timeMs: 0, value: 1, interpolationToNext: 'ease-in-out' },
        { timeMs: 1000, value: 2, interpolationToNext: 'linear' },
      ] });
      opened.project.shots[0]!.layers.find(l => l.id === layerId)!.shotMotion = clip;
      const expected = [0, 250, 500, 900, 1000, 2000].map(time => evaluateAnimationClipAtTime(clip, time));
      await new ProjectService().save(root, opened.project, 1);
      const reopened = await new ProjectService().open(root);
      expect(reopened.sourceVersion).toBe(PROJECT_SCHEMA_VERSION);
      expect(reopened.migrated).toBe(false);
      expect(reopened.project).toEqual(opened.project);
      const persisted = reopened.project.shots[0]!.layers.find(l => l.id === layerId)!.shotMotion!;
      expect(persisted).toEqual(clip);
      expect([0, 250, 500, 900, 1000, 2000].map(time => evaluateAnimationClipAtTime(persisted, time))).toEqual(expected);
      expect(JSON.parse(await readFile(file, 'utf8')).schemaVersion).toBe(PROJECT_SCHEMA_VERSION);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });
});
