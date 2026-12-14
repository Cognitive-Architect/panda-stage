import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ProjectSchema,
  createControllerFromBodyPoses,
  resizeShotDurationNonDestructive,
  resolveLayerVisualParts,
  scanAssetReferences,
  setLayerControllerKey,
  upsertCharacterSkin,
  upsertCharacterSkinEvent,
  type Project,
} from '../../src/domain';
import { collectExportPreparationMedia } from '../../src/domain/export-preparation';
import { evaluateFormalExportFrame } from '../../src/export-renderer/evaluateExportShotAtTime';
import { createDesktopExportJobs } from '../../src/main/ipc/desktop-automation-export';
import { ExportPreparationService } from '../../src/main/services/ExportPreparationService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { repeatCommandStore } from '../../src/renderer/stores/repeatCommandStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import {
  DesktopAutomationRendererRequestSchema,
  DesktopExportCommandSchema,
} from '../../src/shared/desktop-automation-api';
import { buildDialogueSubtitleCues } from '../../src/shared/preview/dialogue-subtitle';
import { buildBoneFixture, withBones } from '../helpers/boneTreeFixtures';

const SESSION_ID = '22900000-0000-4000-8000-000000000001';
const REQUEST_ID = '22900000-0000-4000-8000-000000000002';
const BONE_ARM = '22900000-0000-4000-8000-000000000011';
const POSE_DOWN = '22900000-0000-4000-8000-000000000012';
const POSE_UP = '22900000-0000-4000-8000-000000000013';
const SKIN_WINTER = '22900000-0000-4000-8000-000000000021';
const ASSET_WINTER = '22900000-0000-4000-8000-000000000022';
const ASSET_BGM = '22900000-0000-4000-8000-000000000023';
const ASSET_RETAINED_SFX = '22900000-0000-4000-8000-000000000024';
const CLIP_BGM = '22900000-0000-4000-8000-000000000025';
const CLIP_RETAINED_SFX = '22900000-0000-4000-8000-000000000026';
const RULE_ALIAS = '22900000-0000-4000-8000-000000000031';
const DIALOGUE_1 = '22900000-0000-4000-8000-000000000041';

const pngCache = new Map<string, Buffer>();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function makeSolidPng(width: number, height: number): Buffer {
  const key = `${width}x${height}`;
  const cached = pngCache.get(key);
  if (cached) return cached;
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  // 1 filter byte + 4 bytes/px per row, all zeros (transparent)
  const raw = Buffer.alloc(height * (1 + width * 4));
  const idat = deflateSync(raw);
  const out = Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
  pngCache.set(key, out);
  return out;
}

function buildTinyWav(): Buffer {
  const sampleRate = 8000;
  const numSamples = 800; // 100ms
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

const TINY_WAV = buildTinyWav();

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

const tempRoots: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

const preview = vi.fn<(project: Project, shotId: string) => boolean>(() => true);

function runCommand(command: unknown) {
  return executeDesktopAutomation(
    DesktopAutomationRendererRequestSchema.parse({
      requestId: REQUEST_ID,
      sessionId: SESSION_ID,
      deadlineMs: Date.now() + 5_000,
      appVersion: '0.1.0',
      command,
    }),
    preview,
  );
}

afterEach(async () => {
  editorProjectStore.clear();
  repeatCommandStore.clear();
  selectionStore.clear();
  preview.mockClear();
  for (const fn of cleanups.splice(0)) await fn();
  for (const root of tempRoots.splice(0)) await rm(root, { recursive: true, force: true });
});

function buildC02Fixture() {
  const fixture = buildBoneFixture();
  const baseWithBones = withBones(fixture.project, fixture.characterId, [
    { id: BONE_ARM, name: 'right-arm', parentBoneId: null, restLocal: { x: 0, y: 0, rotationDeg: 0 } },
  ]);
  const char = baseWithBones.characters.find((c) => c.id === fixture.characterId)!;
  if (char.mode !== 'adaptive-parts') throw new Error('Expected adaptive-parts');
  const part0 = char.parts[0]!;
  const origPartAsset = baseWithBones.assets.find((a) => a.id === part0.assetId)!;
  if (origPartAsset.kind !== 'image') throw new Error('Expected image asset');

  const shot1 = baseWithBones.shots[0]!;
  const bgLayerId = shot1.backgroundLayerId!;
  const propLayer = shot1.layers.find((l) => l.source.kind === 'asset' && l.id !== bgLayerId)!;

  const project = ProjectSchema.parse({
    ...baseWithBones,
    assets: [
      ...baseWithBones.assets.map((asset) =>
        asset.kind === 'image'
          ? {
              ...asset,
              relativePath: `assets/${asset.id}.png`,
              mimeType: 'image/png' as const,
              sha256: sha256(makeSolidPng(asset.width, asset.height)),
            }
          : asset,
      ),
      {
        ...origPartAsset,
        id: ASSET_WINTER,
        name: 'Winter Part',
        relativePath: `assets/${ASSET_WINTER}.png`,
        mimeType: 'image/png' as const,
        sha256: sha256(makeSolidPng(origPartAsset.width, origPartAsset.height)),
      },
      {
        id: ASSET_BGM,
        kind: 'audio' as const,
        name: 'School BGM',
        usage: 'bgm' as const,
        keywords: [],
        relativePath: `assets/${ASSET_BGM}.wav`,
        mimeType: 'audio/wav' as const,
        durationMs: 5000,
        sha256: sha256(TINY_WAV),
      },
      {
        id: ASSET_RETAINED_SFX,
        kind: 'audio' as const,
        name: 'Late Bell SFX',
        usage: 'sfx' as const,
        keywords: [],
        relativePath: `assets/${ASSET_RETAINED_SFX}.wav`,
        mimeType: 'audio/wav' as const,
        durationMs: 1000,
        sha256: sha256(TINY_WAV),
      },
    ],
    characters: baseWithBones.characters.map((c) =>
      c.id !== fixture.characterId || c.mode !== 'adaptive-parts'
        ? c
        : {
            ...c,
            bodyPoses: [
              {
                id: POSE_DOWN,
                name: 'Down',
                parts: [{ partId: part0.partId, properties: { 'transform.rotationDeg': 0 } }],
                bones: [{ boneId: BONE_ARM, pose: { offsetX: 0, offsetY: 0, rotationDeg: 0, scaleX: 1, scaleY: 1 } }],
              },
              {
                id: POSE_UP,
                name: 'Up',
                parts: [{ partId: part0.partId, properties: { 'transform.rotationDeg': -40 } }],
                bones: [{ boneId: BONE_ARM, pose: { offsetX: 0, offsetY: 0, rotationDeg: -80, scaleX: 1, scaleY: 1 } }],
              },
            ],
          },
    ),
    shots: [
      {
        ...shot1,
        durationMs: 5000,
        dialogues: [
          {
            id: DIALOGUE_1,
            characterId: fixture.characterId,
            voiceProfileId: char.defaultVoiceProfileId,
            speakerLayerId: fixture.layerId,
            text: '上课铃响啦！',
            startMs: 0,
            endMs: 1200,
            subtitleStyleId: baseWithBones.subtitleStyles[0]!.id,
          },
        ],
        audioClips: [
          {
            id: CLIP_BGM,
            name: 'BGM',
            assetId: ASSET_BGM,
            startMs: 0,
            endMs: 4500,
            offsetMs: 0,
            volume: 0.4,
            role: 'bgm' as const,
          },
          {
            id: CLIP_RETAINED_SFX,
            name: 'Late Bell',
            assetId: ASSET_RETAINED_SFX,
            startMs: 3200,
            endMs: 4200,
            offsetMs: 0,
            volume: 0.8,
            role: 'sfx' as const,
          },
        ],
      },
    ],
  });

  const withCtrl = createControllerFromBodyPoses(project, fixture.characterId, {
    name: '举手',
    dimension: '1d',
    poseBindings: [
      { bodyPoseId: POSE_DOWN, x: 0 },
      { bodyPoseId: POSE_UP, x: 1 },
    ],
  });
  const withSkin = upsertCharacterSkin(withCtrl.project, fixture.characterId, {
    id: SKIN_WINTER,
    name: '冬季校服',
    partImages: {
      [part0.partId]: {
        kind: 'image',
        assetId: ASSET_WINTER,
        imageMapping: part0.imageMapping!,
      },
    },
  });

  return {
    project: withSkin,
    shot1Id: shot1.id,
    bgLayerId,
    propLayerId: propLayer.id,
    charLayerId: fixture.layerId,
    characterId: fixture.characterId,
    part0,
    controllerId: withCtrl.controller.id,
  };
}

describe('R008: Formal Animator C02 Command Dispatch & U20 Formal Export Pipeline', () => {
  it('routes c02.* and repeat.last through formal Animator with revision guard, SharedScene auto-override, and atomic undo/redo', () => {
    const f = buildC02Fixture();
    editorProjectStore.open('D:/r008-animator.pandastage', f.project);
    shotStore.select(f.shot1Id);

    const st0 = runCommand({ name: 'state' });
    if (!st0.ok) throw new Error(st0.message);
    const session = st0.data.session;
    const rev = () => editorProjectStore.getSnapshot()!.revision;

    // 1. Stale revision rejected with zero History mutation
    const stale = runCommand({
      name: 'c02.config',
      session,
      expectedRevision: rev() + 99,
      operation: { kind: 'update-defaults', patch: { shotDurationMs: 6000 } },
    });
    expect(stale).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);

    // 2. c02.config: defaults + alias rule
    expect(
      runCommand({
        name: 'c02.config',
        session,
        expectedRevision: rev(),
        operation: { kind: 'update-defaults', patch: { shotDurationMs: 6000 } },
      }),
    ).toMatchObject({ ok: true });
    expect(
      runCommand({
        name: 'c02.config',
        session,
        expectedRevision: rev(),
        operation: {
          kind: 'upsert-rule',
          rule: {
            id: RULE_ALIAS,
            kind: 'character-alias',
            matchText: '班长',
            targetKind: 'character',
            targetId: f.characterId,
          },
        },
      }),
    ).toMatchObject({ ok: true });

    // 3. c02.shared-scene: extract + create linked shot + ordinary layer.edit auto-registers override!
    const extracted = runCommand({
      name: 'c02.shared-scene',
      session,
      expectedRevision: rev(),
      operation: {
        kind: 'extract',
        shotId: f.shot1Id,
        name: '共享教室',
        layerIds: [f.bgLayerId, f.propLayerId, f.charLayerId],
        includeDefaultCamera: true,
        linkSourceShot: true,
      },
    });
    if (!extracted.ok) throw new Error(extracted.message);
    const sharedSceneId = String(extracted.data.sharedSceneId);

    const createdShot = runCommand({
      name: 'c02.shared-scene',
      session,
      expectedRevision: rev(),
      operation: { kind: 'create-shot', sharedSceneId, name: '镜头 2' },
    });
    if (!createdShot.ok) throw new Error(createdShot.message);
    const shot2Id = String(createdShot.data.shotId);

    const projectAfterLink = editorProjectStore.getSnapshot()!.project;
    const sharedScene = projectAfterLink.sharedScenes!.find((s) => s.id === sharedSceneId)!;
    const propMember = sharedScene.members.find((m) => m.role === 'prop')!;
    const shot2 = projectAfterLink.shots.find((s) => s.id === shot2Id)!;
    const shot2PropId = shot2.sharedSceneLink!.memberLayerIds[propMember.memberId]!;

    // Ordinary Animator layer.edit on Shot 2 prop -> automatically registers 'transform' override!
    expect(
      runCommand({
        name: 'layer.edit',
        session,
        expectedRevision: rev(),
        shotId: shot2Id,
        layerId: shot2PropId,
        edit: { kind: 'transform', scope: 'base', mode: 'absolute', transform: { x: 321, y: 222 } },
      }),
    ).toMatchObject({ ok: true });
    expect(
      editorProjectStore.getSnapshot()!.project.shots.find((s) => s.id === shot2Id)!.sharedSceneLink
        ?.memberOverrides[propMember.memberId],
    ).toContain('transform');

    // Propagate SharedScene member update -> Shot 1 moves to x=777, Shot 2 keeps x=321 & inherits opacity=0.6!
    expect(
      runCommand({
        name: 'c02.shared-scene',
        session,
        expectedRevision: rev(),
        operation: {
          kind: 'update-member',
          sharedSceneId,
          memberId: propMember.memberId,
          patch: { x: 777, opacity: 0.6 },
        },
      }),
    ).toMatchObject({ ok: true });
    const afterProp = editorProjectStore.getSnapshot()!.project;
    expect(afterProp.shots[0]!.layers.find((l) => l.id === f.propLayerId)!.x).toBe(777);
    expect(afterProp.shots[1]!.layers.find((l) => l.id === shot2PropId)!.x).toBe(321);
    expect(afterProp.shots[1]!.layers.find((l) => l.id === shot2PropId)!.opacity).toBeCloseTo(0.6, 5);

    // 4. c02.batch + c02.controller + c02.skin + c02.timeline
    expect(
      runCommand({
        name: 'c02.batch',
        session,
        expectedRevision: rev(),
        operation: {
          kind: 'scoped-property',
          targets: [{ shotId: f.shot1Id, layerId: f.charLayerId }],
          patch: { scale: { mode: 'factor', value: 1.2 } },
        },
      }),
    ).toMatchObject({ ok: true, data: { appliedCount: 1 } });

    expect(
      runCommand({
        name: 'c02.controller',
        session,
        expectedRevision: rev(),
        operation: {
          kind: 'set-key',
          shotId: f.shot1Id,
          layerId: f.charLayerId,
          controllerId: f.controllerId,
          axis: 'x',
          timeMs: 1000,
          value: 1,
        },
      }),
    ).toMatchObject({ ok: true });

    expect(
      runCommand({
        name: 'c02.skin',
        session,
        expectedRevision: rev(),
        operation: {
          kind: 'event',
          shotId: f.shot1Id,
          layerId: f.charLayerId,
          timeMs: 1000,
          skinId: SKIN_WINTER,
        },
      }),
    ).toMatchObject({ ok: true });

    expect(
      runCommand({
        name: 'c02.timeline',
        session,
        expectedRevision: rev(),
        operation: { kind: 'resize-non-destructive', shotId: f.shot1Id, durationMs: 2500 },
      }),
    ).toMatchObject({ ok: true });
    expect(
      editorProjectStore.getSnapshot()!.project.shots[0]!.retainedBeyondDuration?.audioClips.some(
        (c) => c.id === CLIP_RETAINED_SFX,
      ),
    ).toBe(true);

    // 5. repeat.last via Animator applies recorded command onto newly selected target
    expect(runCommand({ name: 'c02.batch', session, expectedRevision: rev(),
      operation: { kind: 'scoped-property', targets: [{ shotId: f.shot1Id, layerId: f.charLayerId }],
        patch: { opacity: { mode: 'absolute', value: 0.45 } } } })).toMatchObject({ ok: true, data: { changed: true } });
    shotStore.select(f.shot1Id);
    selectionStore.select(f.propLayerId);
    expect(
      runCommand({ name: 'repeat.last', session, expectedRevision: rev() }),
    ).toMatchObject({ ok: true });
    expect(
      editorProjectStore.getSnapshot()!.project.shots[0]!.layers.find((l) => l.id === f.propLayerId)!.opacity,
    ).toBeCloseTo(0.45, 5);

    // 6. state exposes sharedScenes, projectRules, controllers, skins summary
    const st1 = runCommand({ name: 'state' });
    if (!st1.ok) throw new Error(st1.message);
    expect(st1.data.sharedScenes).toHaveLength(1);
    expect(st1.data.projectRules).toHaveLength(1);
    const chars = st1.data.characters as Array<{ id: string; controllers?: unknown[]; skins?: unknown[] }>;
    const charInfo = chars.find((c) => c.id === f.characterId)!;
    expect(charInfo.controllers).toHaveLength(1);
    expect(charInfo.skins).toHaveLength(1);

    // 7. Undo reverts repeat.last atomically
    expect(runCommand({ name: 'undo', session })).toMatchObject({ ok: true });
    expect(
      editorProjectStore.getSnapshot()!.project.shots[0]!.layers.find((l) => l.id === f.propLayerId)!.opacity,
    ).toBeCloseTo(0.6, 5);
  });

  it('U20: freezes C02 skin-switch & active BGM media while excluding retained-beyond-duration audio via formal ExportPreparationService + Animator export.prepare/start', async () => {
    const f = buildC02Fixture();
    // Set controller animation (0 -> 1 over 0..1000ms), skin switch at 1000ms, and non-destructive trim to 2500ms
    let project = setLayerControllerKey(f.project, f.shot1Id, f.charLayerId, f.controllerId, 'x', 0, 0);
    project = setLayerControllerKey(project, f.shot1Id, f.charLayerId, f.controllerId, 'x', 1000, 1);
    project = upsertCharacterSkinEvent(project, f.shot1Id, f.charLayerId, 1000, SKIN_WINTER).project;
    project = resizeShotDurationNonDestructive(project, f.shot1Id, 2500).project;

    // Retained SFX (3200..4200ms) is protected by referenceScanner, yet excluded from active formal export media!
    expect(scanAssetReferences(project, ASSET_RETAINED_SFX).length).toBeGreaterThan(0);
    const collected = collectExportPreparationMedia(project);
    const collectedIds = new Set(collected.map((entry) => entry.asset.id));
    expect(collectedIds.has(ASSET_WINTER)).toBe(true);
    expect(collectedIds.has(ASSET_BGM)).toBe(true);
    expect(collectedIds.has(ASSET_RETAINED_SFX)).toBe(false);

    // Persist real project + media files to disk so ExportPreparationService runs end-to-end with real SHA-256 verification!
    const root = await mkdtemp(path.join(os.tmpdir(), 'panda-c02-u20-'));
    tempRoots.push(root);
    const projectService = new ProjectService();
    const projectRoot = path.join(root, 'c02-u20.pandastage');
    const createdDoc = await projectService.create(projectRoot, { name: project.name });
    const savedProject = ProjectSchema.parse({ ...project, id: createdDoc.project.id });
    await mkdir(path.join(projectRoot, 'assets'), { recursive: true });
    for (const asset of savedProject.assets) {
      const bytes = asset.kind === 'audio' ? TINY_WAV : asset.kind === 'image' ? makeSolidPng(asset.width, asset.height) : TINY_WAV;
      await writeFile(path.join(projectRoot, asset.relativePath), bytes);
    }
    await projectService.save(projectRoot, savedProject);
    const reopened = (await projectService.open(projectRoot)).project;

    const snapshot = () => ({ project: reopened, revision: 5, dirty: false, openInstanceId: 7 });
    const preparation = new ExportPreparationService({ getCurrentProjectSnapshot: snapshot });
    cleanups.push(() => preparation.dispose());

    let frozenCandidateProject: Project | null = null;
    let frozenMediaAssetIds: string[] = [];
    const start = vi.fn(async ({ snapshotId }: { snapshotId: string }) => {
      const input = await preparation.acquireCandidateForExport(snapshotId);
      frozenCandidateProject = input.candidate.project;
      frozenMediaAssetIds = input.media.map((m) => m.assetId);
      await preparation.finalizeCandidateExport(snapshotId);
      return { jobId: randomUUID(), status: 'running' as const };
    });

    const jobs = createDesktopExportJobs(
      preparation,
      { getActiveJobId: () => null, getJob: () => null, cancelJob: () => false, getCompletedOutputPath: () => null },
      start,
      snapshot,
    );

    const session = { sessionId: randomUUID(), projectId: reopened.id, instanceId: 7 };
    const jobId = randomUUID();
    const outputPath = path.join(root, 'c02-u20-output.mp4');

    const prepareCmd = DesktopExportCommandSchema.parse({
      name: 'export.prepare',
      session,
      expectedRevision: 5,
      jobId,
      outputPath,
      target: { format: 'mp4', scope: { kind: 'project' } },
    });
    if (prepareCmd.name === 'job.status' || prepareCmd.name === 'job.cancel') {
      throw new Error('Unexpected job control command');
    }
    expect(jobs.request(prepareCmd, projectRoot)).toMatchObject({ ok: true, data: { jobId, phase: 'preparing' } });
    await vi.waitFor(() => {
      const st = jobs.inspect({ name: 'job.status', jobId });
      expect(st).toMatchObject({ ok: true });
      if (st.ok && st.data.status === 'failed') {
        throw new Error(`export.prepare failed: ${JSON.stringify(st.data.issues ?? st.data)}`);
      }
      expect(st).toMatchObject({
        ok: true,
        data: { jobId, status: 'pending', snapshotId: expect.any(String), revision: 5 },
      });
    });

    const startCmd = DesktopExportCommandSchema.parse({ name: 'export.start', session, jobId });
    if (startCmd.name === 'job.status' || startCmd.name === 'job.cancel') {
      throw new Error('Unexpected job control command');
    }
    jobs.request(startCmd, projectRoot);
    await vi.waitFor(() =>
      expect(jobs.inspect({ name: 'job.status', jobId })).toMatchObject({
        ok: true,
        data: { phase: 'running', nativeJobId: expect.any(String) },
      }),
    );
    expect(start).toHaveBeenCalledTimes(1);
    expect(frozenMediaAssetIds).toContain(ASSET_WINTER);
    expect(frozenMediaAssetIds).toContain(ASSET_BGM);
    expect(frozenMediaAssetIds).not.toContain(ASSET_RETAINED_SFX);
    expect(frozenCandidateProject).not.toBeNull();

    // Evaluate formal export frames directly on the frozen export candidate project!
    const frozenShot = frozenCandidateProject!.shots[0]!;
    expect(frozenShot.durationMs).toBe(2500);
    const cues = buildDialogueSubtitleCues(frozenShot.dialogues);
    const frame500 = evaluateFormalExportFrame(frozenCandidateProject!, frozenShot, 500, cues);
    const frame1500 = evaluateFormalExportFrame(frozenCandidateProject!, frozenShot, 1500, cues);

    const char500 = frame500.evaluatedShot.layers.find((l) => l.id === f.charLayerId)!;
    const char1500 = frame1500.evaluatedShot.layers.find((l) => l.id === f.charLayerId)!;

    expect(
      char500.animationValues?.find((v) => v.target.kind === 'character-bone' && v.target.boneId === BONE_ARM)?.value,
    ).toBeCloseTo(-40, 2);
    expect(
      char1500.animationValues?.find((v) => v.target.kind === 'character-bone' && v.target.boneId === BONE_ARM)?.value,
    ).toBeCloseTo(-80, 2);
    expect(char500.activeSkinId).toBeNull();
    expect(char1500.activeSkinId).toBe(SKIN_WINTER);
    expect(
      resolveLayerVisualParts(frozenCandidateProject!, frozenShot, char1500, 1500).parts.find((p) =>
        p.partId.includes(f.part0.partId),
      )?.assetId,
    ).toBe(ASSET_WINTER);
    expect(frame500.subtitle?.text).toBe('上课铃响啦！');
    expect(frame1500.subtitle).toBeNull();
  });
});
