import { deflateSync } from 'node:zlib';
import { copyFile, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { setCharacterSemanticSlotRoles, planPartAutoRig, applyAutoRigPlan } from '../../src/domain';
import { ProjectService } from '../../src/main/services/ProjectService';
import { FlaCharacterCreateService, flaPartSemanticReuseKey, type FlaCharacterCreateProjectSnapshot } from '../../src/main/services/FlaCharacterCreateService';
import type { FlaPartPlan } from '../../src/shared/fla-part-preview-api';
import { flaPreparedPartBatchMetadata, type FlaPreparedPartBatch } from '../../src/main/services/FlaPartPreviewService';
import { FlaPartPreviewService } from '../../src/main/services/FlaPartPreviewService';
import { HashService } from '../../src/main/services/HashService';
import { AssetImportFileSystemService } from '../../src/main/services/AssetImportFileSystemService';
import { FlaCharacterCreateJournalService } from '../../src/main/services/FlaCharacterCreateJournalService';
import { ProjectFileSystemService } from '../../src/main/services/ProjectFileSystemService';
import { FlaCharacterCreateRequestSchema, characterUsesFlaCreatedAsset, type FlaCharacterCreateOutcome, type FlaCharacterCreateResult } from '../../src/shared/fla-character-create-api';

const TEMP_DIRS: string[] = [];
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PLAN_ID = '90800000-0000-4000-8000-000000000001';
const SESSION_ID = '90800000-0000-4000-8000-000000000002';
const REQUEST_ID = '90800000-0000-4000-8000-000000000003';
const OPERATION_ID = '90800000-0000-4000-8000-000000000004';
const SECOND_OPERATION_ID = '90800000-0000-4000-8000-000000000005';
const OPEN_INSTANCE_ID = 17;
const RENDER_TARGET_ID = 'fla-render-target-908000000001';

function fullResult(result: FlaCharacterCreateOutcome): FlaCharacterCreateResult {
  if (!('project' in result)) throw new Error('Expected a committed result with its exact Project snapshot.');
  return result as FlaCharacterCreateResult;
}

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, 'ascii');
  const output = Buffer.alloc(12 + data.length);
  output.writeUInt32BE(data.length, 0);
  typeBytes.copy(output, 4);
  data.copy(output, 8);
  output.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 8 + data.length);
  return output;
}

function png(fill: number): Uint8Array {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(2, 0);
  header.writeUInt32BE(2, 4);
  header[8] = 8;
  header[9] = 6;
  const scanlines = Buffer.alloc(2 * (1 + 2 * 4));
  for (let row = 0; row < 2; row += 1) {
    scanlines[row * 9] = 0;
    scanlines.fill(fill, row * 9 + 1, (row + 1) * 9);
  }
  return Buffer.concat([
    PNG_SIGNATURE,
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(scanlines)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function posedPng(box: { x: number; y: number; width: number; height: number }, fill: number): Uint8Array {
  const width = 64, height = 48, stride = 1 + width * 4;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4);
  header[8] = 8; header[9] = 6;
  const scanlines = Buffer.alloc(height * stride);
  for (let y = box.y; y < box.y + box.height; y++) for (let x = box.x; x < box.x + box.width; x++) {
    const offset = y * stride + 1 + x * 4;
    scanlines[offset] = fill; scanlines[offset + 3] = 255;
  }
  return Buffer.concat([PNG_SIGNATURE, chunk('IHDR', header), chunk('IDAT', deflateSync(scanlines)), chunk('IEND', Buffer.alloc(0))]);
}

function id(prefix: string, index: number): string {
  return `${prefix}-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

function partUnit(index: number) {
  return {
    unitId: `part-unit-test-${String(index + 1).padStart(4, '0')}`,
    occurrenceId: `occ-${String(index + 1).padStart(24, '0')}`,
    drawOrder: index,
    stageMapping: {
      coordinateSpace: 'root-scene-stage-pixels' as const,
      stageOrigin: { x: 0 as const, y: 0 as const },
      crop: null,
      outputScale: 1 as const,
      transformApplication: 'resolved-once-in-main; reassembly-uses-stage-identity' as const,
    },
    layer: { name: index < 2 ? '脚' : '头' },
    sourceFrame: { effectiveChildFrameIndex: index + 3 },
  };
}

function plan(partCount: number, capability: 'EDITABLE_PARTS_READY' | 'WHOLE_IMAGE_ONLY' = 'EDITABLE_PARTS_READY'): FlaPartPlan {
  const units = Array.from({ length: partCount }, (_, index) => partUnit(index));
  return {
    format: 'panda-fla-part-plan',
    version: 1,
    planId: PLAN_ID,
    sessionId: SESSION_ID,
    requestId: REQUEST_ID,
    generation: 1,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    source: { basename: 'sample-a.fla', rawSha256: 'a'.repeat(64), normalizedSha256: 'b'.repeat(64) },
    target: {
      renderTargetId: RENDER_TARGET_ID,
      kind: 'scene',
      userLabel: 'Scene 1',
      sceneIndex: 0,
      sourceLibraryItemName: null,
      frameCount: 20,
      selectedFrameIndex: 2,
      frameSelectionBasis: 'authored Scene frame selected through Main prepared source',
    },
    poseIdentity: 'c'.repeat(64),
    stage: { width: 2, height: 2, pixelCount: 4, coordinateSpace: 'root-scene-stage-pixels' },
    capability,
    capabilityReason: capability === 'EDITABLE_PARTS_READY' ? null : 'Only one native image is available.',
    units,
  } as unknown as FlaPartPlan;
}

function preparedBatch(rawPlan: FlaPartPlan, partsBytes: readonly Uint8Array[]): FlaPreparedPartBatch {
  const parts = partsBytes.map((bytes, index) => {
    const unit = rawPlan.units[index]!;
    const image = Buffer.from(bytes);
    return {
      unitId: unit.unitId,
      occurrenceId: unit.occurrenceId,
      drawOrder: index,
      stageMapping: structuredClone(unit.stageMapping),
      image: {
        width: rawPlan.stage.width,
        height: rawPlan.stage.height,
        pixelCount: rawPlan.stage.width * rawPlan.stage.height,
        sha256: new HashService().hashBytes(image).hex,
        byteLength: image.byteLength,
        bytes: Uint8Array.from(image),
      },
    };
  });
  return {
    plan: rawPlan,
    identity: {
      planId: rawPlan.planId,
      sessionId: rawPlan.sessionId,
      requestId: rawPlan.requestId,
      generation: rawPlan.generation,
      rawSourceSha256: rawPlan.source.rawSha256,
      normalizedSourceSha256: rawPlan.source.normalizedSha256,
      poseIdentity: rawPlan.poseIdentity,
      target: {
        renderTargetId: rawPlan.target.renderTargetId,
        kind: rawPlan.target.kind,
        sceneIndex: rawPlan.target.sceneIndex,
        sourceLibraryItemName: rawPlan.target.sourceLibraryItemName,
        selectedFrameIndex: rawPlan.target.selectedFrameIndex,
      },
    },
    parts,
    partPngBytes: parts.reduce((sum, part) => sum + part.image.byteLength, 0),
  } as FlaPreparedPartBatch;
}

interface Harness {
  projectRoot: string;
  projectService: ProjectService;
  current: FlaCharacterCreateProjectSnapshot;
  setPreviewAvailable: (available: boolean) => void;
  invalidateAtNextAtomicReplace: () => void;
  createService: (options?: {
    files?: AssetImportFileSystemService;
    faults?: ConstructorParameters<typeof FlaCharacterCreateService>[0]['faults'];
    plan?: FlaPartPlan;
    batch?: FlaPreparedPartBatch;
  }) => FlaCharacterCreateService;
  request: (changes?: Partial<{ operationId: string; name: string; baseRevision: number; openInstanceId: number }>) => unknown;
}

async function harness(options: {
  bytes?: readonly Uint8Array[];
  planCapability?: 'EDITABLE_PARTS_READY' | 'WHOLE_IMAGE_ONLY';
} = {}): Promise<Harness> {
  const parent = await mkdtemp(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), 'panda-fla-character-create-'));
  TEMP_DIRS.push(parent);
  const projectRoot = path.join(parent, 'Character Create.pandastage');
  const current = { projectRoot, project: undefined as never, revision: 0, openInstanceId: OPEN_INSTANCE_ID } as FlaCharacterCreateProjectSnapshot;
  let projectIdIndex = 0;
  let serviceIdIndex = 0;
  const activePlan = plan(options.bytes?.length ?? 2, options.planCapability);
  const batch = preparedBatch(activePlan, options.bytes ?? [png(1), png(2)]);
  let activeService: FlaCharacterCreateService | null = null;
  let previewAvailable = true;
  let invalidatePreviewAtAtomicReplace = false;
  const projectService = new ProjectService({
    fileSystem: new ProjectFileSystemService({
      beforeAtomicReplace: () => {
        if (invalidatePreviewAtAtomicReplace) {
          invalidatePreviewAtAtomicReplace = false;
          previewAvailable = false;
        }
      },
    }),
    createId: () => id('90810000', ++projectIdIndex),
    now: () => new Date('2026-11-01T00:00:00.000Z'),
    onProjectSaved: (_root, project, revision) => {
      current.project = project;
      if (revision !== undefined) current.revision = revision;
    },
    onProjectOpened: async (root, project) => {
      await activeService?.recoverProjectArtifacts(root, project);
    },
  });
  const created = await projectService.create(projectRoot, { name: 'Character Create' });
  current.project = created.project;
  const createService: Harness['createService'] = (overrides = {}) => {
    const service = new FlaCharacterCreateService({
      projectService,
      partPreviewService: {
        getPlan: () => previewAvailable ? overrides.plan ?? activePlan : null,
        getPreparedBatch: () => previewAvailable ? overrides.batch ?? batch : null,
        getPreparedBatchMetadata: () => previewAvailable
          ? flaPreparedPartBatchMetadata(overrides.batch ?? batch)
          : null,
      } as unknown as FlaPartPreviewService,
      getCurrentProjectSnapshot: (root) => root.toLocaleLowerCase() === projectRoot.toLocaleLowerCase() ? current : null,
      createId: () => id('90820000', ++serviceIdIndex),
      now: () => new Date('2026-11-01T00:00:00.000Z'),
      ...(overrides.files ? { fileSystem: overrides.files } : {}),
      ...(overrides.faults ? { faults: overrides.faults } : {}),
    });
    activeService = service;
    return service;
  };
  return {
    projectRoot,
    projectService,
    current,
    setPreviewAvailable: (available) => { previewAvailable = available; },
    invalidateAtNextAtomicReplace: () => { invalidatePreviewAtAtomicReplace = true; },
    createService,
    request: (changes: Partial<{ operationId: string; name: string; baseRevision: number; openInstanceId: number }> = {}) => ({
      format: 'panda-fla-character-create',
      version: 1,
      operationId: changes.operationId ?? OPERATION_ID,
      projectRoot,
      projectId: current.project.id,
      baseRevision: changes.baseRevision ?? current.revision,
      openInstanceId: changes.openInstanceId ?? current.openInstanceId,
      name: changes.name ?? 'Sample Character',
      confirmation: {
        confirmed: true,
        capability: 'EDITABLE_PARTS_READY',
        planId: activePlan.planId,
        sessionId: activePlan.sessionId,
        requestId: activePlan.requestId,
        generation: activePlan.generation,
        poseIdentity: activePlan.poseIdentity,
        target: {
          renderTargetId: activePlan.target.renderTargetId,
          selectedFrameIndex: activePlan.target.selectedFrameIndex,
        },
      },
    }),
  };
}

afterEach(async () => {
  await Promise.all(TEMP_DIRS.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('F1-03 FLA Part Character commit', () => {
  it('commits a confirmed Graphic snapshot as one single-image Character and recovers the same result', async () => {
    const h = await harness();
    const original = plan(0, 'WHOLE_IMAGE_ONLY');
    const graphicPlan: FlaPartPlan = {
      ...original,
      target: {
        ...original.target,
        kind: 'graphic-symbol',
        sceneIndex: null,
        sourceLibraryItemName: 'Library/Whole Character',
        selectedFrameIndex: 0,
        frameSelectionBasis: 'approved Graphic root frame selected through Main prepared source',
      },
      stage: { ...original.stage, coordinateSpace: 'root-graphic-local-pixels' },
    };
    const image = preparedBatch(plan(1), [png(7)]).parts[0]!.image;
    const batch = { ...preparedBatch(graphicPlan, []), wholeImage: image };
    const service = h.createService({ plan: graphicPlan, batch });
    const baseline = FlaCharacterCreateRequestSchema.parse(h.request());
    const request = {
      ...baseline,
      confirmation: {
        ...baseline.confirmation,
        capability: 'WHOLE_IMAGE_ONLY',
        target: { ...baseline.confirmation.target, selectedFrameIndex: 0 },
      },
    };

    const result = fullResult(await service.commit(request));
    expect(result.project.characters).toEqual([expect.objectContaining({ mode: 'single-image', id: result.characterId })]);
    expect(result.assets).toEqual([expect.objectContaining({ sha256: image.sha256, expressionId: expect.any(String) })]);
    const character = result.project.characters[0];
    if (character?.mode !== 'single-image') throw new Error('Expected a whole-image role');
    const newDefault = { ...character.expressions[0]!, id: 'later-expression', name: 'later' };
    expect(characterUsesFlaCreatedAsset({
      ...character,
      expressions: [...character.expressions, newDefault],
      defaultExpressionId: newDefault.id,
    }, result.assets[0]!)).toBe(true);
    expect(result.project.shots).toEqual(h.current.project.shots);
    expect(result.project.voiceProfiles).toEqual([expect.objectContaining({ characterId: result.characterId })]);
    expect(h.current.revision).toBe(1);
    expect(await readdir(path.join(h.projectRoot, 'assets'))).toHaveLength(1);

    const restarted = h.createService();
    h.setPreviewAvailable(false);
    expect((await h.projectService.open(h.projectRoot)).project).toEqual(result.project);
    expect(await restarted.getStatus({
      operationId: OPERATION_ID, projectRoot: h.projectRoot, projectId: h.current.project.id,
    })).toMatchObject({ ok: true, status: 'COMMITTED', result: { characterId: result.characterId } });
    expect(await restarted.commit(request)).toMatchObject({ characterId: result.characterId, savedRevision: 1 });
  });

  it('keeps authored layer names on re-open and distinguishes parts sharing both artwork and layer', async () => {
    const h = await harness({ bytes: [png(7), png(7), png(8)] });
    await h.createService().commit(h.request());
    const saved = await h.projectService.open(h.projectRoot);
    const actor = saved.project.characters[0];
    if (actor?.mode !== 'adaptive-parts') throw new Error('Expected editable parts');
    expect(actor.parts.map(part => part.displayName)).toEqual(['脚 1', '脚 2', '头']);
    expect(actor.parts[0]?.assetId).toBe(actor.parts[1]?.assetId);
  });

  it('keeps explicit hand-role corrections across a new pose in the exact same authored source span, not same-name other sources', async () => {
    const h = await harness();
    function authored(frame: number, digest = 'a'.repeat(64), span = 0): FlaPartPlan {
      const original = plan(2);
      return {
        ...original, source: { ...original.source, rawSha256: digest },
        target: { ...original.target, selectedFrameIndex: frame },
        poseIdentity: String(frame).repeat(64),
        units: original.units.map((unit, index) => ({ ...unit, occurrenceId: `occ-${String(frame * 10 + index).padStart(24,'0')}`,
          sourceKind: 'graphic-symbol-occurrence', sourceSymbolId: index === 0 ? '左手' : '右手', traceability: 'source-address-and-parent-chain',
          layer: { ...unit.layer, name: index === 0 ? '左手' : '右手' },
          occurrencePath: [{ contextPath: 'scene:0', layerIndex: index, elementIndex: 0, sourceSymbolId: index === 0 ? '左手' : '右手',
            sourceAddress: `scene:0/layer-${index}-frame-${frame}/0`, parentFrameIndex: frame, parentFrameSpanStart: span,
            parentSpanTweenType: 'motion', playbackMode: null, firstFrame: null, lastFrame: null }],
        })),
      } as FlaPartPlan;
    }
    const first = authored(2), later = authored(3), unrelated = authored(4, 'd'.repeat(64));
    expect(flaPartSemanticReuseKey(first, first.units[0]!)).toBe(flaPartSemanticReuseKey(later, later.units[0]!));
    expect(flaPartSemanticReuseKey(first, first.units[0]!)).not.toBe(flaPartSemanticReuseKey(unrelated, unrelated.units[0]!));
    expect(flaPartSemanticReuseKey(first, first.units[0]!)).not.toBe(flaPartSemanticReuseKey(authored(4, 'a'.repeat(64), 4), authored(4, 'a'.repeat(64), 4).units[0]!));
    const commit = async (source: FlaPartPlan, name: string, operationId: string) => {
      const service = h.createService({ plan: source, batch: preparedBatch(source, [png(7),png(8)]) });
      const request = FlaCharacterCreateRequestSchema.parse(h.request({ name, operationId }));
      return fullResult(await service.commit({ ...request, confirmation: { ...request.confirmation, poseIdentity: source.poseIdentity,
        target: { ...request.confirmation.target, selectedFrameIndex: source.target.selectedFrameIndex } } }));
    };
    const original = await commit(first, 'Pose A', OPERATION_ID);
    const owner = original.project.characters.find(row => row.id === original.characterId);
    if (owner?.mode !== 'adaptive-parts') throw Error('Expected editable parts');
    const left = owner.parts[0]!;
    expect(left.source).toMatchObject({ semanticReuseKey: expect.any(String), semanticBounds: { x:0,y:0,width:2,height:2 } });
    const proposed = planPartAutoRig(original.project, owner.id);
    expect(proposed.parts[0]?.slot).toBe('hand.L');
    const rigged = applyAutoRigPlan(original.project, owner.id, proposed.bones).project;
    const correctedRig = setCharacterSemanticSlotRoles(rigged, owner.id, { [left.partId]: 'hand.R', [owner.parts[1]!.partId]: 'hand.L' });
    expect(planPartAutoRig(correctedRig, owner.id).parts[0]?.slot).toBe('hand.L');
    expect(planPartAutoRig(correctedRig, owner.id, { mode: 'rebind' }).parts[0]?.slot).toBe('hand.R');
    const corrected = setCharacterSemanticSlotRoles(original.project, owner.id, { [left.partId]: 'hand.R', [owner.parts[1]!.partId]: 'hand.L' });
    expect(corrected.characters[0]).toMatchObject({ parts: owner.parts });
    await h.projectService.save(h.projectRoot, corrected, h.current.revision + 1);
    await h.projectService.open(h.projectRoot);
    const again = await commit(later, 'Pose B', SECOND_OPERATION_ID);
    const retained = again.project.characters.find(row => row.id === again.characterId);
    if (retained?.mode !== 'adaptive-parts') throw Error('Expected editable parts');
    expect(retained.parts[0]!.source.sourceId).not.toBe(left.source.sourceId);
    expect(retained.parts[0]!.displayName).toBe('左手');
    expect(retained.semanticSlotRoles).toEqual({ [retained.parts[0]!.partId]: 'hand.R', [retained.parts[1]!.partId]: 'hand.L' });
    expect(planPartAutoRig(again.project, retained.id).parts[0]?.slot).toBe('hand.R');
    const divergent = setCharacterSemanticSlotRoles(again.project, retained.id, { [retained.parts[0]!.partId]: 'hand.L' });
    await h.projectService.save(h.projectRoot, divergent, h.current.revision + 1);
    const ambiguous = await commit(authored(4), 'Conflicting pose', id('90830000',1));
    const conflicted = ambiguous.project.characters.find(row => row.id === ambiguous.characterId);
    if (conflicted?.mode !== 'adaptive-parts') throw Error('Expected editable parts');
    expect(conflicted.semanticSlotRoles).toEqual({ [conflicted.parts[1]!.partId]: 'hand.L' });
    const next = await commit(unrelated, 'Other structure', id('90830000',2));
    expect(next.project.characters.find(row => row.id === next.characterId)).not.toHaveProperty('semanticSlotRoles');
  });

  it('offers a weak hand co-motion clue from three retained native source PNG poses, without changing names or binding', async () => {
    const h = await harness();
    const names = ['躯干', '前臂', '前臂', '左手', '左手'];
    function authored(frame: number, digest = 'a'.repeat(64)): FlaPartPlan {
      const original = plan(names.length);
      return { ...original, source: { ...original.source, rawSha256: digest },
        target: { ...original.target, selectedFrameIndex: frame },
        stage: { ...original.stage, width: 64, height: 48, pixelCount: 64 * 48 },
        poseIdentity: String(frame).repeat(64),
        units: original.units.map((unit, index) => ({ ...unit,
          occurrenceId: `occ-${String(frame * 10 + index).padStart(24,'0')}`,
          sourceKind: 'graphic-symbol-occurrence', sourceSymbolId: names[index]!, traceability: 'source-address-and-parent-chain',
          layer: { ...unit.layer, name: names[index]! },
          occurrencePath: [{ contextPath: 'scene:0', layerIndex: index, elementIndex: 0, sourceSymbolId: names[index]!,
            sourceAddress: `scene:0/layer-${index}-frame-${frame}/0`, parentFrameIndex: frame, parentFrameSpanStart: 0,
            parentSpanTweenType: 'motion', playbackMode: null, firstFrame: null, lastFrame: null }],
        })) } as FlaPartPlan;
    }
    const commit = async (frame: number, digest = 'a'.repeat(64), serial = frame) => {
      const source = authored(frame, digest);
      // Real isolated alpha samples: all parts shift by one stage pixel per
      // frame, while the right arm + mislabeled part travel 6 pixels relative
      // to the torso; the identically labelled static near-body part does not.
      const x = frame;
      const boxes = [
        { x: 26 + x, y: 18, width: 11, height: 20 },
        { x: 18 + x, y: 22, width: 8, height: 5 },
        { x: 36 + 7 * frame, y: 22, width: 8, height: 5 },
        { x: 44 + 7 * frame, y: 22, width: 4, height: 4 },
        { x: 21 + x, y: 27, width: 4, height: 4 },
      ];
      // Frame 3 still fits the source stage by using a smaller movement for
      // the last pose; this frame is used only for corrected source reuse.
      if (frame >= 3) { boxes[2]!.x = 48; boxes[3]!.x = 56; }
      const batch = preparedBatch(source, boxes.map((box, i) => posedPng(box, 20 + i)));
      const service = h.createService({ plan: source, batch });
      const request = FlaCharacterCreateRequestSchema.parse(h.request({ name: 'Pose ' + serial, operationId: id('90840000', serial + 1) }));
      const created = fullResult(await service.commit({ ...request, confirmation: { ...request.confirmation,
        poseIdentity: source.poseIdentity, target: { ...request.confirmation.target, selectedFrameIndex: frame } } }));
      const owner = created.project.characters.find(part => part.id === created.characterId);
      if (owner?.mode !== 'adaptive-parts') throw Error('Expected editable parts');
      return owner;
    };

    const first = await commit(0);
    const withAnchors = setCharacterSemanticSlotRoles(h.current.project, first.id, {
      [first.parts[0]!.partId]: 'torso', [first.parts[1]!.partId]: 'lowerArm.L', [first.parts[2]!.partId]: 'lowerArm.R',
    });
    await h.projectService.save(h.projectRoot, withAnchors, h.current.revision + 1);
    await commit(1);
    const two = planPartAutoRig(h.current.project, h.current.project.characters.at(-1)!.id);
    expect(two.parts[3]?.motionEvidence).toMatchObject({ status: 'unknown' });
    const third = await commit(2);
    const reopened = (await h.projectService.open(h.projectRoot)).project;
    const before = structuredClone(reopened);
    const proposed = planPartAutoRig(reopened, third.id);
    const target = proposed.parts[3]!;
    // Wrong authored name is preserved in the existing suggestion; the
    // co-motion clue is separate and cannot silently choose a hand bone.
    expect(target).toMatchObject({ displayName: '左手 1', slot: 'hand.L', source: 'name',
      motionEvidence: { status: 'co-motion-hypothesis', candidateSlot: 'hand.R', sourceFrames: [0,1,2],
        anchorPartId: third.parts[2]!.partId, armMotionRelativeToTorsoPx: 12, relativeMotionResidualPx: 0, otherArmResidualPx: 12 } });
    expect(proposed.parts[4]?.motionEvidence).toMatchObject({ status: 'unknown', sourceFrames: [0,1,2] });
    expect(reopened).toEqual(before);
    const missing = { ...reopened, characters: reopened.characters.filter(row => row.id !== first.id) };
    expect(planPartAutoRig(missing, third.id).parts[3]?.motionEvidence).toMatchObject({ status: 'unknown' });
    const wrong = setCharacterSemanticSlotRoles(reopened, third.id, { [third.parts[3]!.partId]: 'hand.L' });
    expect(planPartAutoRig(wrong, third.id).parts[3]).toMatchObject({ slot: 'hand.L', source: 'semantic-role',
      motionEvidence: { status: 'correction-conflict', candidateSlot: 'hand.R' } });
    const accessory = setCharacterSemanticSlotRoles(reopened, third.id, { [third.parts[3]!.partId]: 'clothing' });
    expect(planPartAutoRig(accessory, third.id).parts[3]?.motionEvidence).toMatchObject({ status: 'correction-conflict' });
    const duplicate = { ...reopened, characters: [...reopened.characters, { ...first, id: id('90840001', 1) }] };
    expect(planPartAutoRig(duplicate, third.id).parts[3]?.motionEvidence).toMatchObject({ status: 'unknown' });
    const staleAssetId = third.parts[3]!.assetId;
    const stale = { ...reopened, assets: reopened.assets.map(asset => asset.id === staleAssetId ? { ...asset, sha256: 'e'.repeat(64) } : asset) };
    expect(planPartAutoRig(stale, third.id).parts[3]?.motionEvidence).toMatchObject({ status: 'unknown' });
    const corrected = setCharacterSemanticSlotRoles(reopened, third.id, { [third.parts[3]!.partId]: 'hand.R' });
    await h.projectService.save(h.projectRoot, corrected, h.current.revision + 1);
    const later = await commit(3);
    expect(later.semanticSlotRoles?.[later.parts[3]!.partId]).toBe('hand.R');
    expect(later.parts[3]!.displayName).toBe('左手 1');
    const other = await commit(2, 'd'.repeat(64), 9);
    expect(other.semanticSlotRoles).toBeUndefined();
    expect(planPartAutoRig(h.current.project, other.id).parts[3]?.motionEvidence).toMatchObject({ status: 'unknown' });
  });

  it('persists the Main-held batch once, deduplicates bytes, and returns the same outcome on retry', async () => {
    const h = await harness({ bytes: [png(7), png(7)] });
    const service = h.createService();
    const request = h.request();

    const result = fullResult(await service.commit(request));

    expect(result.savedRevision).toBe(1);
    expect(result.project.characters).toHaveLength(1);
    expect(result.project.characters[0]).toMatchObject({ mode: 'adaptive-parts', name: 'Sample Character' });
    expect(result.project.voiceProfiles).toHaveLength(1);
    expect(result.project.voiceProfiles[0]?.characterId).toBe(result.characterId);
    expect(result.project.shots).toEqual(h.current.project.shots);
    expect(result.assets).toHaveLength(2);
    expect(result.createdAssetCount).toBe(1);
    expect(result.reusedAssetCount).toBe(1);
    expect(result.assets[0]?.assetId).toBe(result.assets[1]?.assetId);
    const character = result.project.characters[0];
    expect(character?.mode).toBe('adaptive-parts');
    if (character?.mode !== 'adaptive-parts') throw new Error('Expected adaptive-parts Character.');
    expect(new Set(character.parts.map((part) => part.partId)).size).toBe(2);
    expect(new Set(character.parts.map((part) => part.source.sourceId)).size).toBe(2);
    expect(h.current.revision).toBe(1);
    const files = await readdir(path.join(h.projectRoot, 'assets'));
    expect(files).toHaveLength(1);
    const saved = await h.projectService.open(h.projectRoot);
    expect(saved.project).toEqual(result.project);
    expect(await service.commit(request)).toEqual(result);
    expect(h.current.revision).toBe(1);

    const recoveredByFreshService = h.createService();
    const status = await recoveredByFreshService.getStatus({
      format: 'panda-fla-character-create-status',
      version: 1,
      operationId: OPERATION_ID,
      projectRoot: h.projectRoot,
      projectId: result.projectId,
    });
    if (!status.ok) throw new Error(JSON.stringify(status));
    expect(status).toMatchObject({ ok: true, status: 'COMMITTED', result: { operationId: OPERATION_ID, savedRevision: 1 } });
  });

  it('revalidates the held batch at the atomic Project replacement boundary and rolls back owned files', async () => {
    const h = await harness();
    const service = h.createService();
    h.invalidateAtNextAtomicReplace();

    await expect(service.commit(h.request())).rejects.toMatchObject({ code: 'PLAN_EXPIRED' });

    expect(h.current.revision).toBe(0);
    expect(h.current.project.characters).toHaveLength(0);
    expect(h.current.project.voiceProfiles).toHaveLength(0);
    expect(await readdir(path.join(h.projectRoot, 'assets'))).toEqual([]);
    const journal = new FlaCharacterCreateJournalService();
    expect(await journal.read(h.projectRoot, OPERATION_ID)).toBeNull();
    expect(await service.getStatus({ operationId: OPERATION_ID, projectRoot: h.projectRoot, projectId: h.current.project.id }))
      .toMatchObject({ ok: true, status: 'FAILED', error: { code: 'PLAN_EXPIRED' } });
  });

  it('keeps committed history queryable after a later Project edit without returning the old Project snapshot', async () => {
    const h = await harness();
    const service = h.createService();
    const request = h.request();
    const result = fullResult(await service.commit(request));
    const editedProject = { ...h.current.project, name: 'Character Create Edited' };
    await h.projectService.save(h.projectRoot, editedProject, h.current.revision + 1);
    const editedRevision = h.current.revision;

    const restartedService = h.createService();
    const status = await restartedService.getStatus({
      operationId: OPERATION_ID,
      projectRoot: h.projectRoot,
      projectId: result.projectId,
    });
    expect(status).toMatchObject({
      ok: true,
      status: 'COMMITTED',
      result: { operationId: OPERATION_ID, characterId: result.characterId, savedRevision: result.savedRevision },
    });
    if (!status.ok || status.status !== 'COMMITTED') throw new Error('Expected the committed operation history.');
    expect('project' in status.result).toBe(false);
    expect(h.current.project.name).toBe('Character Create Edited');
    expect(h.current.revision).toBe(editedRevision);

    const replay = await restartedService.commit(request);
    expect('project' in replay).toBe(false);
    expect(h.current.project.name).toBe('Character Create Edited');
    expect(h.current.revision).toBe(editedRevision);
    expect(h.current.project.characters).toHaveLength(1);
  });

  it('keeps uncertain non-committed journals recovery-required when their Project SHA no longer matches', async () => {
    const h = await harness();
    const service = h.createService();
    const result = fullResult(await service.commit(h.request()));
    const editedProject = { ...h.current.project, name: 'Changed before recovery' };
    await h.projectService.save(h.projectRoot, editedProject, h.current.revision + 1);
    const journalStore = new FlaCharacterCreateJournalService();
    const journal = await journalStore.read(h.projectRoot, OPERATION_ID);
    if (!journal) throw new Error('Expected a durable Character creation journal.');
    await journalStore.write(h.projectRoot, { ...journal, phase: 'saving' });

    const status = await service.getStatus({
      operationId: OPERATION_ID,
      projectRoot: h.projectRoot,
      projectId: result.projectId,
    });
    expect(status).toMatchObject({ ok: false, status: 'ERROR', error: { code: 'RECOVERY_REQUIRED' } });
    expect(h.current.project.name).toBe('Changed before recovery');
  });

  it('keeps the successful-operation cache empty while durable status remains queryable across many commits', async () => {
    const h = await harness();
    const service = h.createService();
    const firstOperationId = '90930000-0000-4000-8000-000000000001';
    for (let index = 1; index <= 20; index += 1) {
      const operationId = `90930000-0000-4000-8000-${String(index).padStart(12, '0')}`;
      await service.commit(h.request({ operationId, name: `Character ${index}` }));
      expect((service as unknown as { activeOperations: Map<string, unknown> }).activeOperations.size).toBe(0);
    }

    const status = await service.getStatus({
      operationId: firstOperationId,
      projectRoot: h.projectRoot,
      projectId: h.current.project.id,
    });
    expect(status).toMatchObject({ ok: true, status: 'COMMITTED', result: { operationId: firstOperationId } });
    if (!status.ok || status.status !== 'COMMITTED') throw new Error('Expected the first operation to remain queryable.');
    expect('project' in status.result).toBe(false);
    expect(h.current.project.characters).toHaveLength(20);
  }, 15_000);

  it('rejects a stale or unsupported confirmation before creating files', async () => {
    const stale = await harness();
    const staleService = stale.createService();
    stale.current.revision = 1;
    await expect(staleService.commit(stale.request({ baseRevision: 0 }))).rejects.toMatchObject({ code: 'STALE_PROJECT' });
    expect(await readdir(path.join(stale.projectRoot, 'assets'))).toEqual([]);
    expect(await staleService.getStatus({ operationId: OPERATION_ID, projectRoot: stale.projectRoot, projectId: stale.current.project.id }))
      .toMatchObject({ ok: true, status: 'FAILED', error: { code: 'STALE_PROJECT' } });

    const wrongInstance = await harness();
    const wrongInstanceService = wrongInstance.createService();
    await expect(wrongInstanceService.commit(wrongInstance.request({ openInstanceId: OPEN_INSTANCE_ID + 1 })))
      .rejects.toMatchObject({ code: 'STALE_PROJECT' });
    expect(await readdir(path.join(wrongInstance.projectRoot, 'assets'))).toEqual([]);

    const unsupported = await harness({ planCapability: 'WHOLE_IMAGE_ONLY' });
    const unsupportedService = unsupported.createService();
    await expect(unsupportedService.commit(unsupported.request())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(await readdir(path.join(unsupported.projectRoot, 'assets'))).toEqual([]);
    expect(unsupported.current.revision).toBe(0);
  });

  it('rejects an expired plan before writing any Project Assets', async () => {
    const expired = await harness();
    const expiredPlan = { ...plan(2), expiresAt: '2026-10-31T23:59:00.000Z' } as FlaPartPlan;
    const expiredBatch = preparedBatch(expiredPlan, [png(1), png(2)]);
    const expiredService = expired.createService({ plan: expiredPlan, batch: expiredBatch });
    await expect(expiredService.commit(expired.request())).rejects.toMatchObject({ code: 'PLAN_EXPIRED' });
    expect(await readdir(path.join(expired.projectRoot, 'assets'))).toEqual([]);
  });

  it.each([
    ['source bytes', (identity: FlaPreparedPartBatch['identity']) => ({
      ...identity, rawSourceSha256: 'd'.repeat(64),
    })],
    ['normalized source bytes', (identity: FlaPreparedPartBatch['identity']) => ({
      ...identity, normalizedSourceSha256: 'd'.repeat(64),
    })],
    ['render target', (identity: FlaPreparedPartBatch['identity']) => ({
      ...identity, target: { ...identity.target, renderTargetId: `fla-render-target-${'d'.repeat(64)}` },
    })],
    ['source object', (identity: FlaPreparedPartBatch['identity']) => ({
      ...identity, target: { ...identity.target, sceneIndex: (identity.target.sceneIndex ?? 0) + 1 },
    })],
    ['held preview frame', (identity: FlaPreparedPartBatch['identity']) => ({
      ...identity, target: { ...identity.target, selectedFrameIndex: identity.target.selectedFrameIndex + 1 },
    })],
  ] as const)('rejects a Main-held batch with mismatched %s before making a character', async (_label, changeIdentity) => {
    const h = await harness();
    const held = preparedBatch(plan(2), [png(1), png(2)]);
    const service = h.createService({ batch: { ...held, identity: changeIdentity(held.identity) } });
    const baseline = await readFile(path.join(h.projectRoot, 'project.json'));
    await expect(service.commit(h.request())).rejects.toMatchObject({ code: 'PLAN_EXPIRED' });
    expect(await readdir(path.join(h.projectRoot, 'assets'))).toEqual([]);
    expect(await readFile(path.join(h.projectRoot, 'project.json'))).toEqual(baseline);
    expect(h.current.revision).toBe(0);
  });

  it('uses one asset file but distinct occurrence Parts across two operation IDs', async () => {
    const h = await harness({ bytes: [png(7), png(7)] });
    const service = h.createService();
    const first = await service.commit(h.request({ name: 'First Character' }));
    const second = await service.commit(h.request({ operationId: SECOND_OPERATION_ID, name: 'Second Character' }));

    expect(first.createdAssetCount).toBe(1);
    expect(first.reusedAssetCount).toBe(1);
    expect(second.createdAssetCount).toBe(0);
    expect(second.reusedAssetCount).toBe(2);
    expect(second.assets.map((asset) => asset.assetId)).toEqual(first.assets.map((asset) => asset.assetId));
    expect(h.current.project.characters).toHaveLength(2);
    expect(h.current.project.voiceProfiles).toHaveLength(2);
    expect(h.current.project.assets).toHaveLength(1);
    const firstCharacter = h.current.project.characters.find((item) => item.id === first.characterId);
    const secondCharacter = h.current.project.characters.find((item) => item.id === second.characterId);
    expect(firstCharacter?.name).toBe('First Character');
    expect(secondCharacter?.name).toBe('Second Character');
    if (firstCharacter?.mode !== 'adaptive-parts' || secondCharacter?.mode !== 'adaptive-parts') throw new Error('Expected two adaptive-parts Characters.');
    expect(new Set(firstCharacter.parts.map((part) => part.partId)).size).toBe(2);
    expect(new Set(secondCharacter.parts.map((part) => part.partId)).size).toBe(2);
    expect(firstCharacter.parts.map((part) => part.partId)).not.toEqual(secondCharacter.parts.map((part) => part.partId));
    expect(await readdir(path.join(h.projectRoot, 'assets'))).toHaveLength(1);
  });

  it('returns a durable FAILED receipt for a duplicate Character name without changing the Project', async () => {
    const h = await harness();
    const service = h.createService();
    const first = await service.commit(h.request({ name: 'Existing Name' }));

    await expect(service.commit(h.request({ operationId: SECOND_OPERATION_ID, name: 'Existing Name' })))
      .rejects.toMatchObject({ code: 'DUPLICATE_CHARACTER_NAME' });
    expect(h.current.revision).toBe(first.savedRevision);
    expect(h.current.project.characters.map((item) => item.id)).toEqual([first.characterId]);
    expect(h.current.project.voiceProfiles).toHaveLength(1);
    expect(await readdir(path.join(h.projectRoot, 'assets'))).toHaveLength(2);

    const restartedService = h.createService();
    const status = await restartedService.getStatus({
      format: 'panda-fla-character-create-status',
      version: 1,
      operationId: SECOND_OPERATION_ID,
      projectRoot: h.projectRoot,
      projectId: h.current.project.id,
    });
    expect(status).toMatchObject({ ok: true, status: 'FAILED', error: { code: 'DUPLICATE_CHARACTER_NAME' } });
    await expect(restartedService.commit(h.request({ operationId: SECOND_OPERATION_ID, name: 'Existing Name' })))
      .rejects.toMatchObject({ code: 'DUPLICATE_CHARACTER_NAME' });
  });

  it('keeps a truthful FAILED status after an Nth PNG write or pre-save failure', async () => {
    const h = await harness();
    const secondWriteFailure = h.createService({
      faults: {
        beforeAssetTemporaryWrite(index) {
          if (index === 1) throw new Error('injected second PNG write failure');
        },
      },
    });
    await expect(secondWriteFailure.commit(h.request())).rejects.toMatchObject({ code: 'COMMIT_FAILED' });
    expect(await readdir(path.join(h.projectRoot, 'assets'))).toEqual([]);
    expect((await h.projectService.open(h.projectRoot)).project.characters).toHaveLength(0);
    expect(await secondWriteFailure.getStatus({ operationId: OPERATION_ID, projectRoot: h.projectRoot, projectId: h.current.project.id }))
      .toMatchObject({ ok: true, status: 'FAILED', error: { code: 'COMMIT_FAILED' } });

    const beforeSave = await harness();
    const saveFailure = beforeSave.createService({
      faults: {
        beforeProjectSave() {
          throw new Error('injected project save failure');
        },
      },
    });
    await expect(saveFailure.commit(beforeSave.request())).rejects.toMatchObject({ code: 'COMMIT_FAILED' });
    expect(await readdir(path.join(beforeSave.projectRoot, 'assets'))).toEqual([]);
    expect((await beforeSave.projectService.open(beforeSave.projectRoot)).project.characters).toHaveLength(0);
    expect(await saveFailure.getStatus({ operationId: OPERATION_ID, projectRoot: beforeSave.projectRoot, projectId: beforeSave.current.project.id }))
      .toMatchObject({ ok: true, status: 'FAILED', error: { code: 'COMMIT_FAILED' } });
  });

  it('rolls back finalized Part files when Project saving has not started', async () => {
    const h = await harness();
    const service = h.createService({
      faults: {
        beforeAssetFinalize(index) {
          if (index === 0) throw new Error('injected finalize failure');
        },
      },
    });

    await expect(service.commit(h.request())).rejects.toMatchObject({ code: 'COMMIT_FAILED' });
    expect(h.current.revision).toBe(0);
    expect((await h.projectService.open(h.projectRoot)).project.characters).toHaveLength(0);
    expect(await readdir(path.join(h.projectRoot, 'assets'))).toEqual([]);
    const status = await service.getStatus({ operationId: OPERATION_ID, projectRoot: h.projectRoot, projectId: h.current.project.id });
    expect(status).toMatchObject({ ok: true, status: 'FAILED', error: { code: 'COMMIT_FAILED' } });
  });

  it('keeps the committed Project when preview cancellation and response loss happen after the atomic save', async () => {
    const h = await harness();
    const service = h.createService({
      faults: {
        afterProjectSave() {
          h.setPreviewAvailable(false);
          throw new Error('injected response-loss window');
        },
      },
    });

    const result = fullResult(await service.commit(h.request()));
    expect(result.savedRevision).toBe(1);
    expect(h.current.project.characters).toHaveLength(1);
    expect(await readdir(path.join(h.projectRoot, 'assets'))).toHaveLength(2);
    const status = await service.getStatus({
      format: 'panda-fla-character-create-status',
      version: 1,
      operationId: OPERATION_ID,
      projectRoot: h.projectRoot,
      projectId: h.current.project.id,
    });
    expect(status).toMatchObject({ ok: true, status: 'COMMITTED', result: { project: result.project } });
  });

  it.each([2, 25])('recovers all %i character parts after interruption before the journal commit marker', async count => {
    const h = await harness({ bytes: Array.from({ length: count }, (_, i) => png(i + 1)) });
    const result = fullResult(await h.createService().commit(h.request()));
    const journalStore = new FlaCharacterCreateJournalService();
    const committedJournal = await journalStore.read(h.projectRoot, OPERATION_ID);
    if (!committedJournal) throw new Error('Expected a durable Character creation journal.');
    expect(committedJournal.files).toHaveLength(count);
    const actor = result.project.characters[0];
    if (actor?.mode !== 'adaptive-parts') throw new Error('Expected editable parts');
    expect(actor.parts).toHaveLength(count);
    await journalStore.write(h.projectRoot, { ...committedJournal, phase: 'saving' });

    const restartedService = h.createService();
    const reopened = await h.projectService.open(h.projectRoot);
    expect(reopened.project).toEqual(result.project);
    expect(await journalStore.read(h.projectRoot, OPERATION_ID)).toMatchObject({ phase: 'committed' });
    expect(await restartedService.getStatus({
      operationId: OPERATION_ID,
      projectRoot: h.projectRoot,
      projectId: result.projectId,
    })).toMatchObject({ ok: true, status: 'COMMITTED', result: { project: result.project } });
  });

  it('removes finalized orphan files after a process interruption before Project save', async () => {
    const source = await harness();
    await source.createService().commit(source.request());
    const journalStore = new FlaCharacterCreateJournalService();
    const committedJournal = await journalStore.read(source.projectRoot, OPERATION_ID);
    if (!committedJournal) throw new Error('Expected a durable Character creation journal.');

    const reopenedProject = await harness();
    expect(reopenedProject.current.project.id).toBe(committedJournal.projectId);
    await Promise.all(committedJournal.files.map((file) => copyFile(
      path.join(source.projectRoot, 'assets', file.targetFileName),
      path.join(reopenedProject.projectRoot, 'assets', file.targetFileName),
    )));
    await journalStore.write(reopenedProject.projectRoot, { ...committedJournal, phase: 'finalized' });

    reopenedProject.createService();
    const reopened = await reopenedProject.projectService.open(reopenedProject.projectRoot);
    expect(reopened.project.characters).toHaveLength(0);
    expect(await readdir(path.join(reopenedProject.projectRoot, 'assets'))).toEqual([]);
    expect(await journalStore.read(reopenedProject.projectRoot, OPERATION_ID)).toBeNull();
  });

  it('rejects reuse of an operation ID with a different request identity', async () => {
    const h = await harness();
    const service = h.createService();
    await service.commit(h.request());
    await expect(service.commit(h.request({ name: 'A different name' }))).rejects.toMatchObject({ code: 'OPERATION_ID_CONFLICT' });
  });
});
