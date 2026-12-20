import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { characterEndEffectorLayerStageMatrix } from '../../src/domain/character-end-effector-lock';
import { createCharacterPartAnimationClip } from '../../src/domain/character-part-animation';
import { evaluateShotAtTime } from '../../src/domain/evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix, resolveLayerParentBindingAtTime } from '../../src/domain/layer-parent-space';
import { ProjectSchema, type Project } from '../../src/domain/models/project';
import { resolveLayerVisualParts } from '../../src/domain';
import { CharacterEndEffectorLockService } from '../../src/domain/services/CharacterEndEffectorLockService';
import { pointThroughContactMatrix } from '../../src/domain/services/LayerContactMarkService';
import { LayerMotionService } from '../../src/domain/services/LayerMotionService';
import { LayerService } from '../../src/domain/services/LayerService';
import { planAuthoredPropCatch, planPropHandoff } from '../../src/domain/services/PropHandoffService';
import { planPropRebound } from '../../src/domain/services/PropReboundService';
import { planShotArtworkReturn } from '../../src/domain/services/ShotArtworkReturnService';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { ProjectService } from '../../src/main/services/ProjectService';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { handoffFixture } from '../helpers/propHandoffFixture';
import { IDS } from '../unit/domain/testProject';

it('uses one temporarily fitted hand and support lock for native handoff, airborne catch, and intentional miss in reopened variants', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-combined-stage-'));
  const originalRoot = path.join(folder, '合验原始站位.pandastage');
  try {
    const files = new ProjectService();
    const created = await files.create(originalRoot, { name: '临时装配合验' });
    const f = handoffFixture({ withSupportPart: true });
    if (!f.supportBone) throw new Error('Support chain missing.');
    const foot = f.supportBone, { shotId, input } = f;
    const actorId = input.second.actorId, propId = input.propId, hand = input.second.handId;
    const shot = (p: Project) => p.shots.find(row => row.id === shotId)!;
    const layer = (p: Project, id: string) => shot(p).layers.find(row => row.id === id)!;
    const pose = (p: Project, frame: number, id: string) =>
      evaluateShotAtTime(shot(p), frameTimeMs(frame), p).layers.find(row => row.id === id)!;
    const propMatrix = (p: Project, frame: number) => evaluatedLayerWorldMatrix(pose(p, frame, propId));
    const owner = (p: Project, frame: number) =>
      resolveLayerParentBindingAtTime(layer(p, propId), frameTimeMs(frame)).parentLayerId ?? null;
    const bone = (p: Project, frame: number, id: string, boneId: string) => {
      const row = pose(p, frame, id);
      const at = row.characterBonePose!.find(value => value.boneId === boneId)!.world;
      return pointThroughContactMatrix(characterEndEffectorLayerStageMatrix(row,
        createCharacterPartAnimationClip(p, shotId, id).adaptiveBasis.fixedCharacterCenter), { x: at.tx, y: at.ty });
    };
    const prop = layer(f.project, propId);
    const recipient = layer(f.project, actorId);
    const grip = prop.contactMarks!.find(row => row.id === input.second.markId)!;
    const old = f.project.assets.find(asset => asset.id === IDS.assetChar)!;
    if (old.kind !== 'image' || prop.source.kind !== 'asset') throw new Error('Missing synthetic art.');
    const sleeveAsset = randomUUID(), handAsset = randomUUID();
    const paint = [old.id, sleeveAsset, handAsset].map((id, index) => {
      const bytes = encodeRgbaPng({ width: old.width, height: old.height,
        data: Uint8Array.from({ length: old.width * old.height * 4 }, (_, i) => i % 4 === 3 ? 255 : 30 + 70 * index) });
      return { bytes, asset: { ...old, id, relativePath: 'assets/' + id + '.png',
        sha256: createHash('sha256').update(bytes).digest('hex') } };
    });
    const plateId = randomUUID(), landingMark = randomUUID();
    const point = bone(f.project, 0, actorId, hand);
    const begin = propMatrix(f.project, 0);
    const desiredX = begin.tx + grip.start.x + 50;
    const desiredY = begin.ty + grip.start.y + 20;
    const camera = { mode: 'manual' as const, keys: [{ timeMs: 0, centerX: 700, centerY: 400,
      zoom: 1, rotationDeg: 0, interpolationToNext: 'linear' as const }] };
    const authored = ProjectSchema.parse({ ...f.project, id: created.project.id,
      assets: [...f.project.assets.filter(asset => asset.id !== old.id), ...paint.map(row => row.asset)],
      shots: f.project.shots.map(row => row.id !== shotId ? row : { ...row, camera, layers: [
        ...row.layers.map(item => item.id !== actorId ? item : { ...item, x: recipient.x + desiredX - point.x, y: recipient.y + desiredY - point.y }),
        { ...prop, id: plateId, name: '同一场地的落点', source: { kind: 'asset', assetId: IDS.assetBg },
          x: begin.tx + 100, y: begin.ty, zIndex: 19,
          contactMarks: [{ id: landingMark, name: '落点', kind: 'grip', start: { x: 0, y: 0 } }] },
      ] }),
    });
    const pin = (p: Project) => new CharacterEndEffectorLockService().addLock(p, { shotId, layerId: actorId },
      { boneId: foot, space: 'stage', target: bone(p, 0, actorId, foot),
        activeRange: { startMs: 0, endMs: frameTimeMs(23) } });
    const parenting = new LayerService();
    const held = parenting.setParent(pin(authored), shotId, propId, input.first.actorId, 0,
      { kind: 'character-part', partId: f.handPart });
    const paintPart = (p: Project, partId: string, replacementAssetId: string) => planShotArtworkReturn(p, {
      originalAssetId: old.id, replacementAssetId, targets: [{ layerId: actorId, partId }],
    }, shotId).project;
    const fitted = paintPart(paintPart(held, f.sleevePart, sleeveAsset), f.handPart, handAsset);
    const save = async (root: string, p: Project) => {
      await mkdir(path.join(root, 'assets'), { recursive: true });
      for (const row of paint) await writeFile(path.join(root, row.asset.relativePath), row.bytes);
      await files.save(root, p);
    };
    await save(originalRoot, held);
    const originalBytes = await readFile(path.join(originalRoot, 'project.json'));
    const targetBoot = bone(fitted, 0, actorId, foot);
    expect(targetBoot).toEqual(bone(held, 0, actorId, foot));
    const handoff = planPropHandoff(fitted, shotId, { ...input, releaseMode: 'place', releasePush: { x: 0, y: 0 } });
    const pass = handoff.project;
    const start = 4, catchFrame = 16, releaseFrame = 20;
    const released = parenting.setParentKey(fitted, shotId, propId, frameTimeMs(start), null);
    const launch = propMatrix(released, start);
    const target = bone(released, catchFrame, actorId, hand);
    const launchedGrip = pointThroughContactMatrix(launch, grip.start);
    const endpoint = { x: target.x - launchedGrip.x + launch.tx, y: target.y - launchedGrip.y + launch.ty };
    const flight = new LayerMotionService().applyStagedPositionSamples(released, { shotId, layerId: propId },
      Array.from({ length: catchFrame - start + 1 }, (_, i) => {
        const t = i / (catchFrame - start);
        return { timeMs: frameTimeMs(start + i),
          point: { x: launch.tx + (endpoint.x - launch.tx) * t,
            y: launch.ty + (endpoint.y - launch.ty) * t - 42 * 4 * t * (1 - t) } };
      }), false);
    const catchInput = { propId, receiverId: actorId, handId: hand, markId: grip.id, frame: catchFrame, releaseFrame };
    const caught = planAuthoredPropCatch(flight, shotId, catchInput);
    const missed = planPropRebound(fitted, {
      shotId, layerId: propId, startFrame: 2, releaseDelayFrames: 2, landingFrame: 20,
      plate: { layerId: plateId, markId: landingMark }, reaction: 'pass-through', weight: 0.5, elasticity: 0.5, friction: 0.2, holdFrames: 0,
      intentionalMiss: { receiverLayerId: actorId, handId: hand, gripMarkId: grip.id, passFrame: 12,
        clearancePx: 8, maxApproachPx: 48, releaseFromActorId: input.first.actorId, liftPx: 0 },
    });
    if (missed.status !== 'planned') throw new Error('The synthetic miss did not produce a candidate.');
    expect(missed.missEvidence).toMatchObject({ outcome: 'intentional-miss', ownerAtLanding: null, handId: hand,
      receiverLayerId: actorId, clearance: [{ frame: 11 }, { frame: 12 }, { frame: 13 }] });
    expect([1, 2, 4, 7, 10, 11].map(frame => owner(pass, frame))).toEqual([
      input.first.actorId, input.first.actorId, actorId, actorId, null, null,
    ]);
    expect([3, 4, 15, 16, 17, 19, 20].map(frame => owner(caught.project, frame))).toEqual([
      input.first.actorId, null, null, actorId, actorId, actorId, null,
    ]);
    expect(caught.contactGapPx).toBeLessThan(0.5);
    expect([3, 4, 11, 12, 13, 20, 21].map(frame => owner(missed.project, frame))).toEqual([
      input.first.actorId, null, null, null, null, null, null,
    ]);
    const landed = propMatrix(missed.project, 20);
    expect(Math.hypot(landed.tx - missed.landingPoint.x, landed.ty - missed.landingPoint.y)).toBeLessThan(0.001);
    expect(() => planAuthoredPropCatch(flight, shotId, { ...catchInput, frame: catchFrame + 1 }))
      .toThrow('没有在指定帧首次对上');
    expect(() => planAuthoredPropCatch(caught.project, shotId, { ...catchInput, frame: catchFrame + 1 }))
      .toThrow('接住前须无人持有');
    const material = (p: Project, frame: number, id: string, part: string) =>
      resolveLayerVisualParts(p, shot(p), pose(p, frame, id)).parts.find(row =>
        row.source.kind === 'adaptive-part' && row.source.characterPartId === part)?.assetId;
    for (const [label, candidate] of [['递交', pass], ['抛接', caught.project], ['故意漏接', missed.project]] as const) {
      const root = path.join(folder, label + '.pandastage');
      const destination = await files.create(root, { name: label });
      await save(root, { ...candidate, id: destination.project.id, name: label });
      const reopened = (await files.openReadOnly(root)).project;
      expect(reopened.id).not.toBe(held.id);
      expect(shot(reopened)).toEqual(JSON.parse(JSON.stringify(shot(candidate))));
      expect(reopened.characters).toEqual(held.characters);
      expect(shot(reopened).camera).toEqual(camera);
      expect(layer(reopened, actorId).endEffectorLocks).toContainEqual(
        layer(fitted, actorId).endEffectorLocks!.find(lock => lock.boneId === foot),
      );
      for (const frame of [3, 4, 5, 10, 11, 12, 13, 15, 16, 17, 19, 20, 21]) {
        const actual = bone(reopened, frame, actorId, foot);
        expect(Math.hypot(actual.x - targetBoot.x, actual.y - targetBoot.y)).toBeLessThan(0.01);
        expect(material(reopened, frame, actorId, f.handPart)).toBe(handAsset);
        expect(material(reopened, frame, actorId, f.sleevePart)).toBe(sleeveAsset);
        expect(material(reopened, frame, input.first.actorId, f.handPart)).toBe(old.id);
        expect(pose(reopened, frame, propId).visible).toBe(true);
        const propAssetId = prop.source.assetId;
        const props = shot(reopened).layers.filter(row => row.source.kind === 'asset' &&
          row.source.assetId === propAssetId && pose(reopened, frame, row.id).visible);
        expect(props.map(row => row.id)).toEqual([propId]);
      }
    }
    expect(await readFile(path.join(originalRoot, 'project.json'))).toEqual(originalBytes);
    const reopenedOriginal = (await files.openReadOnly(originalRoot)).project;
    expect(material(reopenedOriginal, 12, actorId, f.handPart)).toBe(old.id);
    expect(owner(reopenedOriginal, 12)).toBe(input.first.actorId);
  } finally { await rm(folder, { recursive: true, force: true }); }
});
