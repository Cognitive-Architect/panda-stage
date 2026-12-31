import { upsertCharacterActionEvent } from '../../src/domain/services/CharacterActionEventService';
import { afterEach, expect, it, vi } from 'vitest';
import * as measurement from '../../src/renderer/features/characters/faceBindingImageBounds';
import { prepareDesktopFaceBinding } from '../../src/renderer/shell/desktopFaceBinding';
import { saveAndReopenProject } from '../helpers/saveAndReopenProject';
import { evaluateShotAtTime, resolveLayerVisualParts, CharacterBoneService, CharacterEndEffectorLockService, CharacterMotionService, CharacterVectorSkinService, LayerService, ShotService, characterBoneWorldRestTransforms, type Project } from '../../src/domain';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { adaptiveCharacterOf, buildBoneFixture, buildLegPairFixture, LEG_PAIR_BONE_IDS, withBones } from '../helpers/boneTreeFixtures';
import { buildProject, IDS } from './domain/testProject';
import { buildVectorSkinFixture, VECTOR_SKIN_BONE_A_ID, VECTOR_SKIN_BONE_B_ID } from '../helpers/vectorSkinFixtures';

const sessionId = '13900000-0000-4000-8000-000000000001';
const requestId = '13900000-0000-4000-8000-000000000002';

function run(command: unknown) {
  const request = DesktopAutomationRendererRequestSchema.parse({
    requestId, sessionId, appVersion: '0.1.0', deadlineMs: Date.now() + 5000, command,
  });
  return executeDesktopAutomation(request, () => false);
}

function open(project: Project) {
  editorProjectStore.open('C:/tmp/cli-characters.pandastage', project);
  const current = run({ name: 'state' });
  if (!current.ok) throw new Error(current.message);
  return current.data.session;
}

afterEach(() => { editorProjectStore.clear(); });

it('changes one single-image expression direction by ID and persists it through reopen and source replacement', async () => {
  const project = buildProject(), session = open(project);
  const before = editorProjectStore.getSnapshot()!;
  const characterId = project.characters[0]!.id;
  const command = { name: 'character.definition.edit', session, characterId, expectedRevision: before.revision,
    edit: { kind: 'expression.flip', expressionId: IDS.expressionNormal, flipX: true } };
  expect(run({ ...command, edit: { ...command.edit, expressionId: IDS.unknownExpression } })).toMatchObject({ ok: false });
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(run(command)).toMatchObject({ ok: true, data: { changed: true } });
  const saved = await saveAndReopenProject(editorProjectStore.getSnapshot()!.project);
  const expressions = saved.characters[0]!.expressions!;
  expect(expressions[0]?.flipX).toBe(true);
  expect(run({ name: 'query', target: { kind: 'character', characterId, section: 'expressions', search: '正常' } }))
    .toMatchObject({ ok: true, data: { items: [{ id: IDS.expressionNormal, flipX: true }] } });
  expect(expressions[1]).toEqual(project.characters[0]!.expressions![1]);
  const shot = saved.shots[0]!;
  const evaluated = evaluateShotAtTime(shot, 0, saved).layers.find(l => l.id === IDS.layerChar)!;
  expect(resolveLayerVisualParts(saved, shot, evaluated).parts[0]).toMatchObject({ slot: 'single', flipX: true });
  expect(run(command)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
  expect(run({ ...command, expectedRevision: editorProjectStore.getSnapshot()!.revision,
    edit: { kind: 'expression.source', expressionId: IDS.expressionNormal, source: { kind: 'image', assetId: IDS.assetChar2 } } }))
    .toMatchObject({ ok: true });
  expect(editorProjectStore.getSnapshot()!.project.characters[0]!.expressions![0]?.flipX).toBe(true);
  editorProjectStore.undo();
  editorProjectStore.undo();
  expect(editorProjectStore.getSnapshot()?.project).toEqual(before.project);
});

it('writes an exact vector-skin anchor weight through Animator and rejects a stale revision', () => {
  const fixture = buildVectorSkinFixture();
  const service = new CharacterVectorSkinService();
  const project = service.create(fixture.project, fixture.characterId, {
    partId: fixture.sleevePartId, boneIds: [VECTOR_SKIN_BONE_A_ID, VECTOR_SKIN_BONE_B_ID],
  });
  const skinId = service.list(project, fixture.characterId)[0]!.id;
  const anchor = service.brushSource(project, fixture.characterId, skinId).anchors.find(row => row.legacyKey === '0:0:2')!;
  const session = open(project);
  const command = { name: 'character.vector-skin.weight', session, expectedRevision: editorProjectStore.getSnapshot()!.revision,
    characterId: fixture.characterId, skinId, edit: { anchorKey: anchor.key, boneId: VECTOR_SKIN_BONE_A_ID, weight: 0.25 } };
  expect(run(command)).toMatchObject({ ok: true, data: { skinId, changedAnchors: 1 } });
  const edited = editorProjectStore.getSnapshot()!;
  expect(service.brushSource(edited.project, fixture.characterId, skinId).overrides.get(anchor.key))
    .toEqual([{ boneId: VECTOR_SKIN_BONE_A_ID, weight: 0.25 }, { boneId: VECTOR_SKIN_BONE_B_ID, weight: 0.75 }]);
  expect(run(command)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
  expect(editorProjectStore.getSnapshot()).toBe(edited);
});

it('creates an ordinary Character from current Project art in one editable History entry', () => {
  const project = buildProject();
  const session = open(project);
  const initial = editorProjectStore.getSnapshot()!;
  const command = { name: 'character.create', session, expectedRevision: initial.revision,
    assetId: IDS.assetChar2, title: '漫画角色', expressionName: '平静' };

  const finishDeletion = editorProjectStore.beginAssetDelete(IDS.assetChar2);
  try {
    expect(run(command)).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
    expect(editorProjectStore.getSnapshot()).toBe(initial);
  } finally { finishDeletion(); }
  expect(run({ ...command, assetId: IDS.unknownExpression })).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(editorProjectStore.getSnapshot()).toBe(initial);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);

  const result = run(command);
  if (!result.ok) throw new Error(result.message);
  const { characterId, expressionId } = result.data;
  expect(result.data).toMatchObject({ changed: true, dirty: true, revision: initial.revision + 1 });
  const created = editorProjectStore.getSnapshot()!;
  expect(created.project.characters.find(character => character.id === characterId)).toMatchObject({
    name: '漫画角色', mode: 'single-image', baseAssetId: IDS.assetChar2,
    defaultExpressionId: expressionId, expressions: [{ id: expressionId, name: '平静', assetId: IDS.assetChar2 }],
  });
  expect(created.project.voiceProfiles).toContainEqual(expect.objectContaining({ characterId, locale: 'zh-CN' }));
  expect(created.project.shots).toEqual(project.shots);
  expect(run(command)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
  expect(editorProjectStore.getSnapshot()).toBe(created);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);

  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()?.project.characters).toEqual(project.characters);
  expect(editorProjectStore.getSnapshot()?.project.voiceProfiles).toEqual(project.voiceProfiles);
  expect(editorProjectStore.redo()).toBe(true);
  expect(editorProjectStore.getSnapshot()?.project.characters.at(-1)?.id).toBe(characterId);
});

it('adds a root and a child Bone to the addressed existing rig and uses domain checks for invalid targets', () => {
  const fixture = buildBoneFixture();
  const session = open(fixture.project);
  const edit = (characterId: string, bone: unknown) => run({
    name: 'character.bone.create', session, expectedRevision: editorProjectStore.getSnapshot()!.revision, characterId, bone,
  });
  const initial = editorProjectStore.getSnapshot();
  expect(edit(IDS.character, { parentBoneId: null })).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(editorProjectStore.getSnapshot()).toBe(initial);

  const root = edit(fixture.characterId, { parentBoneId: null, name: '根', length: 40 });
  if (!root.ok) throw new Error(root.message);
  const rootId = root.data.boneId;
  expect(root.data).toMatchObject({ characterId: fixture.characterId, changed: true });
  const withRoot = editorProjectStore.getSnapshot();
  expect(edit(fixture.characterId, { parentBoneId: null })).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(edit(fixture.characterId, { parentBoneId: IDS.unknownExpression })).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(editorProjectStore.getSnapshot()).toBe(withRoot);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);

  const child = edit(fixture.characterId, { parentBoneId: rootId, partId: fixture.partIds[0], name: '臂', minDeg: -75, maxDeg: 80 });
  if (!child.ok) throw new Error(child.message);
  const rig = adaptiveCharacterOf(editorProjectStore.getSnapshot()!.project, fixture.characterId);
  expect(rig.bones).toMatchObject([
    { id: rootId, name: '根', parentBoneId: null, length: 40 },
    { id: child.data.boneId, name: '臂', parentBoneId: rootId, partId: fixture.partIds[0], minDeg: -75, maxDeg: 80 },
  ]);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
  expect(editorProjectStore.undo()).toBe(true);
  expect(adaptiveCharacterOf(editorProjectStore.getSnapshot()!.project, fixture.characterId).bones?.map(({ id }) => id)).toEqual([rootId]);
});

it('edits, binds, reparents and deletes explicit Bones without losing the native History and dependency cleanup', () => {
  const fixture = buildBoneFixture();
  const root = '13900000-0000-4000-8000-000000000010';
  const left = '13900000-0000-4000-8000-000000000011';
  const right = '13900000-0000-4000-8000-000000000012';
  const tip = '13900000-0000-4000-8000-000000000013';
  const assembled = withBones(fixture.project, fixture.characterId, [
    { id: root, parentBoneId: null, restLocal: { x: 30, y: 40, rotationDeg: 25 } },
    { id: left, parentBoneId: root, restLocal: { x: -50, y: 40, rotationDeg: 30 } },
    { id: right, parentBoneId: root, restLocal: { x: 50, y: 40, rotationDeg: -30 } },
    { id: tip, parentBoneId: left, restLocal: { x: 20, y: 30, rotationDeg: 12 }, minDeg: -45, maxDeg: 60 },
  ]);
  const posed = new CharacterBoneService().applyBonePose(assembled,
    { shotId: fixture.shotId, layerId: fixture.layerId, boneId: tip, timeMs: 0, autoKey: false },
    { 'transform.rotationDeg': 12 });
  const session = open(posed);
  const read = () => editorProjectStore.getSnapshot()!;
  const rest = () => characterBoneWorldRestTransforms(adaptiveCharacterOf(read().project, fixture.characterId))!.get(tip)!;
  const edit = (boneId: string, changes: unknown, expectedRevision = read().revision) => run({
    name: 'character.bone.edit', session, expectedRevision, characterId: fixture.characterId, boneId, edit: changes,
  });
  const initial = read();
  expect(edit(tip, { kind: 'update', changes: { minDeg: 70 } })).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(edit(left, { kind: 'reparent', parentBoneId: tip })).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(read()).toBe(initial);

  expect(edit(tip, { kind: 'update', changes: { name: '端点', minDeg: null, restLocal: { x: 25 } } }))
    .toMatchObject({ ok: true, data: { changed: true, bone: {
      id: tip, name: '端点', maxDeg: 60, restLocal: { x: 25, y: 30, rotationDeg: 12 },
    } } });
  expect(adaptiveCharacterOf(read().project, fixture.characterId).bones?.at(-1)?.minDeg).toBeUndefined();
  expect(edit(tip, { kind: 'bind-part', partId: fixture.partIds[1] })).toMatchObject({
    ok: true, data: { bone: { id: tip, partId: fixture.partIds[1] }, changed: true },
  });
  expect(edit(tip, { kind: 'bind-part', partId: fixture.partIds[1] })).toMatchObject({ ok: true, data: { changed: false } });

  const beforeReparent = rest();
  expect(edit(tip, { kind: 'reparent', parentBoneId: right }, initial.revision)).toMatchObject({
    ok: false, code: 'REVISION_CONFLICT',
  });
  expect(edit(tip, { kind: 'reparent', parentBoneId: right })).toMatchObject({
    ok: true, data: { bone: { id: tip, parentBoneId: right, partId: fixture.partIds[1] }, changed: true },
  });
  const afterReparent = rest();
  for (const key of ['a', 'b', 'c', 'd', 'tx', 'ty'] as const) expect(afterReparent[key]).toBeCloseTo(beforeReparent[key], 9);

  const beforeDelete = read().project;
  expect(edit(right, { kind: 'delete' })).toMatchObject({ ok: true, data: { changed: true, removedBoneIds: [right, tip] } });
  expect(adaptiveCharacterOf(read().project, fixture.characterId).bones?.map(({ id }) => id)).toEqual([root, left]);
  const layer = read().project.shots.find(({ id }) => id === fixture.shotId)!.layers.find(({ id }) => id === fixture.layerId)!;
  expect(layer.characterBoneBasePose).toBeUndefined();
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(4);
  expect(editorProjectStore.undo()).toBe(true);
  expect(read().project).toEqual(beforeDelete);
});

it('preserves calibrated end-effector bindings when a CLI reparent would alter their chain', () => {
  const fixture = buildLegPairFixture();
  const project = new CharacterEndEffectorLockService().addLock(fixture.project,
    { shotId: fixture.shotId, layerId: fixture.layerId },
    { boneId: LEG_PAIR_BONE_IDS.leftFoot, space: 'character', target: { x: 420, y: 540 } });
  const session = open(project);
  const initial = editorProjectStore.getSnapshot()!;
  expect(run({
    name: 'character.bone.edit', session, expectedRevision: initial.revision,
    characterId: fixture.characterId, boneId: LEG_PAIR_BONE_IDS.leftShin,
    edit: { kind: 'reparent', parentBoneId: LEG_PAIR_BONE_IDS.rightThigh },
  })).toMatchObject({ ok: false, code: 'COMMAND_FAILED', message: expect.stringContaining('末端锁定') });
  expect(editorProjectStore.getSnapshot()).toBe(initial);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
});

it('creates a composite with actual face and voice resources and blocks pending deletion without a partial write', () => {
  const project = buildProject();
  const session = open(project);
  const before = editorProjectStore.getSnapshot()!;
  const command = { name: 'character.composite.create', session, expectedRevision: before.revision, title: '身体与脸',
    bodyAssetId: IDS.assetChar, facePlacement: { offsetX: 18, offsetY: -22, scale: 0.75 },
    expressions: [{ name: '默认', assetId: IDS.assetChar }, { name: '开心', assetId: IDS.assetChar2 }],
    defaultExpressionIndex: 1, mouthOpenAssetId: IDS.assetChar2 };
  const endDeletion = editorProjectStore.beginAssetDelete(IDS.assetChar2);
  try {
    expect(run(command)).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
    expect(editorProjectStore.getSnapshot()).toBe(before);
  } finally { endDeletion(); }
  const result = run(command);
  if (!result.ok) throw new Error(result.message);
  const after = editorProjectStore.getSnapshot()!;
  expect(after.project.characters.at(-1)).toMatchObject({
    id: result.data.characterId, mode: 'composite', bodyAssetId: IDS.assetChar,
    facePlacement: { offsetX: 18, offsetY: -22, scale: 0.75 }, mouthOpenAssetId: IDS.assetChar2,
    defaultExpressionId: result.data.expressionId,
  });
  expect(after.project.shots).toEqual(before.project.shots);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  const characterId = result.data.characterId;
  const edit = (value: unknown) => run({ name: 'character.definition.edit', session, characterId,
    expectedRevision: editorProjectStore.getSnapshot()!.revision, edit: value });
  const head = { assetId: IDS.assetChar, placement: { offsetX: 4, offsetY: 5, scale: 1 }, pivot: { x: 11, y: 8 } };
  expect(edit({ kind: 'head.set', head })).toMatchObject({ ok: true });
  expect(edit({ kind: 'head.intensity', percent: 75 })).toMatchObject({ ok: true });
  expect(run({ name: 'asset.replacement.apply', session, expectedRevision: editorProjectStore.getSnapshot()!.revision,
    sourceAssetId: IDS.assetChar, replacementAssetId: IDS.assetChar2,
    scope: { kind: 'selected', targets: [{ kind: 'character-head', characterId }] } })).toMatchObject({ ok: true });
  expect(run({ name: 'query', target: { kind: 'character', characterId, section: 'assembly' } })).toMatchObject({
    ok: true, data: { head: { ...head, assetId: IDS.assetChar2 }, talkingHeadMotionIntensityPercent: 75,
      character: { bodyAssetId: IDS.assetChar } },
  });
  for (let i = 0; i < 3; i++) expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()?.project).toEqual(before.project);
});

it.each(['character.definition.edit', 'asset.replacement.apply'])(
  '%s keeps the exact registration of same-size mouth artwork for library updates', (name) => {
    const { project, characterId } = buildBoneFixture(1);
    const part = adaptiveCharacterOf(project, characterId).parts[0]!;
    for (const asset of project.assets) {
      if (asset.id === IDS.assetChar || asset.id === IDS.assetChar2) Object.assign(asset, { width: 144, height: 76 });
    }
    part.imageMapping = { sourceWidth: 144, sourceHeight: 76, crop: { x: 0, y: 0, width: 144, height: 76 }, exportScale: 1 };
    part.restTransform = part.sourceRestTransform = { a: 0.395, b: 0, c: 0, d: 0.395, tx: 247.09, ty: 348.8 };
    const session = open(project);
    const before = editorProjectStore.getSnapshot()!;
    const command = name === 'character.definition.edit'
      ? { characterId, edit: { kind: 'part.source', partId: part.partId, source: { kind: 'image', assetId: IDS.assetChar2 } } }
      : { sourceAssetId: IDS.assetChar, replacementAssetId: IDS.assetChar2,
        scope: { kind: 'selected', targets: [{ kind: 'character-part', characterId, partId: part.partId }] } };
    expect(run({ name, session, expectedRevision: before.revision, ...command })).toMatchObject({ ok: true, data: { changed: true } });
    const actor = adaptiveCharacterOf(editorProjectStore.getSnapshot()!.project, characterId);
    expect(actor.parts[0]).toEqual({ ...part, assetId: IDS.assetChar2 });
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project).toEqual(before.project);
  },
);

it('keeps a cropped part and its manual controls when replacing artwork on the same pixel grid', () => {
  const { project, characterId } = buildBoneFixture(1);
  const part = adaptiveCharacterOf(project, characterId).parts[0]!;
  const imageMapping = { sourceWidth: 800, sourceHeight: 800, crop: { x: 15, y: 25, width: 640, height: 640 }, exportScale: 1 };
  part.visualSource = { kind: 'image', assetId: IDS.assetChar, imageMapping };
  delete part.assetId;
  delete part.imageMapping;
  const session = open(project);
  const edit = (value: unknown) => run({ name: 'character.definition.edit', session, characterId,
    expectedRevision: editorProjectStore.getSnapshot()!.revision, edit: value });
  const adjustment = { offsetX: 3, offsetY: -7, scale: 1.2, rotationDeg: 15 };
  expect(edit({ kind: 'part.adjust', partId: part.partId, adjustment })).toMatchObject({ ok: true });
  const adjusted = adaptiveCharacterOf(editorProjectStore.getSnapshot()!.project, characterId).parts[0]!;
  expect(edit({ kind: 'part.source', partId: part.partId, source: { kind: 'image', assetId: IDS.assetChar2 } }))
    .toMatchObject({ ok: true, data: { changed: true } });
  expect(adaptiveCharacterOf(editorProjectStore.getSnapshot()!.project, characterId).parts[0])
    .toEqual({ ...adjusted, staticAdjustment: adjustment, visualSource: { kind: 'image', assetId: IDS.assetChar2, imageMapping } });
});

it('still fits a different-size image to the original part width and center', () => {
  const { project, characterId, partIds } = buildBoneFixture(1);
  const session = open(project);
  expect(run({ name: 'character.definition.edit', characterId, session, expectedRevision: 0,
    edit: { kind: 'part.source', partId: partIds[0], source: { kind: 'image', assetId: IDS.assetBg } } }))
    .toMatchObject({ ok: true, data: { changed: true } });
  const part = adaptiveCharacterOf(editorProjectStore.getSnapshot()!.project, characterId).parts[0]!;
  expect(part.imageMapping?.crop).toEqual({ x: 0, y: 0, width: 1920, height: 1080 });
  expect(part.restTransform).toEqual({ a: 1 / 3, b: 0, c: 0, d: 1 / 3, tx: 0, ty: 140 });
});

it('measures original face pixels for single, sequence and newly created batch references without stale commits', async () => {
  const fixture = buildBoneFixture();
  const { characterId } = fixture;
  const session = open(fixture.project);
  const before = editorProjectStore.getSnapshot()!;
  const actor = adaptiveCharacterOf(before.project, characterId);
  const part = actor.parts[0]!;
  const edit = { kind: 'face.binding', binding: { targetPartId: part.partId } };
  const op = { name: 'character.definition.edit', characterId, edit };
  const create = { name: 'character.parts.create', title: '新分件', parts: actor.parts,
    sourceRootTransform: actor.sourceRootTransform, as: 'new-actor' };
  const request = (input: object) => DesktopAutomationRendererRequestSchema.parse({
    requestId, sessionId, appVersion: '0.1.0', deadlineMs: Date.now() + 5000,
    command: { ...input, session, ...('action' in input ? {} : { expectedRevision: editorProjectStore.getSnapshot()!.revision }) },
  });
  const measure = vi.spyOn(measurement, 'measureFaceBindingImages')
    .mockImplementation(async () => new Map([[part.assetId!, { x: 2, y: 3, width: 4, height: 5 }]]));
  const execute = vi.fn((r: ReturnType<typeof request>) => executeDesktopAutomation(r, () => false));
  try {
    const batch = { name: 'batch', operations: [create, { ...op, characterId: { ref: 'new-actor' } }] };
    const prepared = prepareDesktopFaceBinding(request(batch), () => true, execute);
    expect(prepared).toBeDefined();
    expect(await prepared).toMatchObject({ ok: true });
    const created = editorProjectStore.getSnapshot()!.project.characters.at(-1)!;
    expect(created).toMatchObject({ faceBinding: { anchorRect: { x: 2, y: 3, width: 4, height: 5 } } });
    editorProjectStore.undo();
    expect(editorProjectStore.getSnapshot()!.project).toEqual(before.project);
    const source = { ...op, edit: { kind: 'part.source', partId: part.partId,
      source: { kind: 'image', assetId: IDS.assetChar2 } } };
    const newer = { x: 12, y: 8, width: 44, height: 55 };
    measure.mockImplementation(async (_snapshot, ids) => {
      expect([...ids]).toContain(IDS.assetChar2);
      return new Map([[IDS.assetChar2, newer]]);
    });
    const replacement = request({ name: 'sequence', operations: [source, op] });
    expect(await prepareDesktopFaceBinding(replacement, () => true, execute))
      .toMatchObject({ ok: true, data: { allSucceeded: true } });
    expect(adaptiveCharacterOf(editorProjectStore.getSnapshot()!.project, characterId).faceBinding?.anchorRect)
      .toEqual(newer);
    editorProjectStore.undo();
    editorProjectStore.undo();
    const rehearsal = request({ name: 'rehearsal', action: { kind: 'start', goal: '先换图再装脸',
      shotIds: before.project.shots.map(s => s.id), expectedRevision: editorProjectStore.getSnapshot()!.revision,
      allowSharedDefinitions: true, variants: [{ label: '新脸', operations: [source, op] }] } });
    const trial = await prepareDesktopFaceBinding(rehearsal, () => true, execute);
    if (!trial?.ok) throw new Error(trial?.message ?? 'Expected candidate');
    expect(editorProjectStore.getSnapshot()!.project).toEqual(before.project);
    const candidate = (trial.data.candidates as { id: string; label: string }[]).find(c => c.label === '新脸')!;
    const accepted = run({ name: 'rehearsal', session, action: { kind: 'confirm', setId: trial.data.setId,
      candidateId: candidate.id, expectedRevision: editorProjectStore.getSnapshot()!.revision, authorizeSharedImpact: true } });
    expect(accepted).toMatchObject({ ok: true });
    expect(adaptiveCharacterOf(editorProjectStore.getSnapshot()!.project, characterId).faceBinding?.anchorRect)
      .toEqual(newer);
    editorProjectStore.undo();
    measure.mockResolvedValue(new Map());
    execute.mockClear();
    const sequence = { name: 'sequence', operations: [op] };
    const pause = prepareDesktopFaceBinding(request(sequence), () => false, execute);
    expect(await pause).toMatchObject({ ok: false, code: 'PAUSED' });
    const stale = prepareDesktopFaceBinding(request(op), () => true, execute);
    editorProjectStore.open('C:/tmp/new-session.pandastage', fixture.project);
    expect(await stale).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(execute).not.toHaveBeenCalled();
  } finally {
    measure.mockRestore();
  }
});

it('uses the surviving source after Undo or a failed swap and measures a derived rehearsal from its parent', async () => {
  const { project, characterId } = buildBoneFixture();
  const session = open(project);
  const current = () => editorProjectStore.getSnapshot()!;
  const actor = () => adaptiveCharacterOf(current().project, characterId);
  const partId = actor().parts[0]!.partId;
  const op = { name: 'character.definition.edit', characterId };
  const bind = { ...op, edit: { kind: 'face.binding', binding: { targetPartId: partId } } };
  const swap = (assetId: string) => ({ ...op, edit: { kind: 'part.source', partId, source: { kind: 'image', assetId } } });
  const prepare = (command: object) => prepareDesktopFaceBinding(DesktopAutomationRendererRequestSchema.parse({
    requestId, sessionId, appVersion: '0.1.0', deadlineMs: Date.now() + 5000, command: { ...command, session },
  }), () => true, r => executeDesktopAutomation(r, () => false));
  const original = { x: 20, y: 30, width: 40, height: 50 };
  const swapped = { ...original, width: 90 };
  const measure = vi.spyOn(measurement, 'measureFaceBindingImages').mockImplementation(async (_snapshot, ids) =>
    new Map([...ids].map(id => [id, id === IDS.assetChar ? original : swapped])));
  try {
    for (const operations of [[swap(IDS.assetChar2), { name: 'undo' }, bind], [swap(requestId), bind]]) {
      const result = await prepare({ name: 'sequence', expectedRevision: current().revision, operations });
      expect(result).toMatchObject({ ok: true });
      expect(actor().faceBinding?.anchorRect).toEqual(original);
      editorProjectStore.undo();
    }
    expect(run({ ...swap(IDS.assetChar2), session, expectedRevision: current().revision })).toMatchObject({ ok: true });
    const undoPrevious = await prepare({
      name: 'sequence', expectedRevision: current().revision, operations: [{ name: 'undo' }, bind],
    });
    expect(undoPrevious).toMatchObject({ ok: true });
    expect(actor().faceBinding?.anchorRect).toEqual(original);
    editorProjectStore.undo();
    const trial = run({ name: 'rehearsal', session, action: { kind: 'start', goal: '试换图',
      shotIds: project.shots.map(s => s.id), expectedRevision: current().revision, allowSharedDefinitions: true,
      variants: [{ label: '只换图', operations: [swap(IDS.assetChar2)] }] } });
    if (!trial.ok) throw new Error(trial.message);
    const parent = (trial.data.candidates as { id: string; label: string }[]).find(c => c.label === '只换图')!;
    const derived = await prepare({ name: 'rehearsal', action: { kind: 'derive', setId: trial.data.setId,
      candidateId: parent.id, variant: { label: '装脸', operations: [bind] } } });
    if (!derived?.ok) throw new Error(derived?.message ?? 'Missing derived face');
    expect(actor().faceBinding).toBeUndefined();
    const accepted = run({ name: 'rehearsal', session, action: { kind: 'confirm', setId: trial.data.setId,
      candidateId: (derived.data.candidate as { id: string }).id, expectedRevision: current().revision, authorizeSharedImpact: true } });
    expect(accepted).toMatchObject({ ok: true });
    expect(actor().faceBinding?.anchorRect).toEqual(swapped);
  } finally {
    measure.mockRestore();
  }
});

it('creates editable Parts from registered art with one undo, preserving authored transforms and painter order', () => {
  const fixture = buildBoneFixture();
  const session = open(fixture.project);
  const before = editorProjectStore.getSnapshot()!;
  const target = adaptiveCharacterOf(fixture.project, fixture.characterId);
  const command = { name: 'character.parts.create', session, expectedRevision: before.revision, title: '新分件',
    parts: target.parts, sourceRootTransform: target.sourceRootTransform };
  const result = run(command);
  if (!result.ok) throw new Error(result.message);
  const after = editorProjectStore.getSnapshot()!;
  const created = after.project.characters.at(-1)!;
  expect(result.data).toMatchObject({ characterId: created.id, partIds: target.parts.map(({ partId }) => partId), changed: true });
  expect(created).toMatchObject({ mode: 'adaptive-parts', parts: target.parts, sourceRootTransform: target.sourceRootTransform });
  expect(after.project.characters.slice(0, -1)).toEqual(before.project.characters);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()?.project).toEqual(before.project);
});

it('edits only the named Bone’s native pose keys with revision protection and one undo per edit', () => {
  const fixture = buildBoneFixture();
  const boneId = '13900000-0000-4000-8000-000000000031';
  const project = withBones(fixture.project, fixture.characterId, [{ id: boneId, parentBoneId: null, restLocal: { x: 0, y: 0, rotationDeg: 0 }, minDeg: -35, maxDeg: 30 }]);
  const session = open(project);
  const runBone = (edit: unknown) => run({ name: 'character.bone.keyframe', session,
    expectedRevision: editorProjectStore.getSnapshot()!.revision, shotId: fixture.shotId, layerId: fixture.layerId, boneId, edit });
  expect(runBone({ kind: 'upsert', timeMs: 125, values: { 'transform.rotationDeg': 50 } }))
    .toMatchObject({ ok: true, data: { keyValues: { 'transform.rotationDeg': 30 }, timeDomain: 'shot-local' } });
  const beforeMove = editorProjectStore.getSnapshot()!;
  expect(runBone({ kind: 'copy', fromTimeMs: 125, toTimeMs: 500 }))
    .toMatchObject({ ok: true, data: { keyValues: { 'transform.rotationDeg': 30 } } });
  expect(editorProjectStore.undo()).toBe(true);
  expect(runBone({ kind: 'move', fromTimeMs: 125, toTimeMs: 250 }))
    .toMatchObject({ ok: true, data: { keyValues: { 'transform.rotationDeg': 30 } } });
  const layer = editorProjectStore.getSnapshot()?.project.shots.find(shot => shot.id === fixture.shotId)?.layers
    .find(entry => entry.id === fixture.layerId);
  expect(layer?.characterBoneBasePose).toBeUndefined();
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()?.project).toEqual(beforeMove.project);
});

it('keeps an explicit Bone hold when a later pose is added without filling other channels or duplicating history', () => {
  const fixture = buildBoneFixture();
  const boneId = '13900000-0000-4000-8000-000000000031';
  const project = withBones(fixture.project, fixture.characterId, [
    { id: boneId, parentBoneId: null, restLocal: { x: 0, y: 0, rotationDeg: 0 }, minDeg: -35, maxDeg: 30 },
  ]);
  const session = open(project);
  const key = (timeMs: number, rotation: number) => run({ name: 'character.bone.keyframe', session,
    expectedRevision: editorProjectStore.getSnapshot()!.revision, shotId: fixture.shotId, layerId: fixture.layerId, boneId,
    edit: { kind: 'upsert', timeMs, values: { 'transform.rotationDeg': rotation } } });
  expect(key(125, 30)).toMatchObject({ ok: true });
  expect(key(500, 50)).toMatchObject({ ok: true, data: { changed: true, keyValues: { 'transform.rotationDeg': 30 } } });
  const held = editorProjectStore.getSnapshot()!;
  const undoCount = editorProjectStore.history.getSnapshot().undoCount;
  expect(key(500, 30)).toMatchObject({ ok: true, data: { changed: false } });
  expect(editorProjectStore.getSnapshot()!.revision).toBe(held.revision);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoCount);
  expect(key(750, 0)).toMatchObject({ ok: true });
  const result = editorProjectStore.getSnapshot()!.project;
  const shot = result.shots.find(row => row.id === fixture.shotId)!;
  const tracks = shot.layers.find(row => row.id === fixture.layerId)!.shotMotion!.tracks
    .filter(track => track.target.kind === 'character-bone' && track.target.boneId === boneId);
  expect(tracks.map(track => track.property)).toEqual(['transform.rotationDeg']);
  expect(tracks[0]!.keys.map(row => row.timeMs)).toEqual([0, 125, 500, 750]);
  const rotation = (timeMs: number) => evaluateShotAtTime(shot, timeMs, result).layers
    .find(layer => layer.id === fixture.layerId)?.characterBonePose?.find(bone => bone.boneId === boneId)?.values.rotationDeg;
  expect(rotation(375)).toBeCloseTo(30);
  expect(rotation(625)).toBeCloseTo(15);
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()?.project).toEqual(held.project);
});

it('edits shared expression and mouth sources, protects references, and deletes only unused definitions', () => {
  const project = buildProject();
  const session = open(project);
  const def = (characterId: string, edit: Record<string, unknown>) =>
    run({ name: 'character.definition.edit', session, expectedRevision: editorProjectStore.getSnapshot()!.revision, characterId, edit });
  expect(run({ name: 'query', target: { kind: 'character-references', characterId: IDS.character } })).toMatchObject({
    ok: true, data: { referenceCount: expect.any(Number), items: expect.arrayContaining([expect.objectContaining({ kind: 'shot-layer-character' })]) },
  });
  const before = editorProjectStore.getSnapshot();
  expect(def(IDS.character, { kind: 'delete', confirm: true })).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(editorProjectStore.getSnapshot()).toBe(before);
  const added = def(IDS.character, { kind: 'expression.add', name: '惊讶', source: { kind: 'image', assetId: IDS.assetChar2 } });
  expect(added).toMatchObject({ ok: true, data: { expressionId: expect.any(String), scope: 'definition' } });
  if (!added.ok) throw new Error(added.message);
  expect(def(IDS.character, { kind: 'expression.default', expressionId: added.data.expressionId })).toMatchObject({ ok: true });
  expect(def(IDS.character, { kind: 'expression.remove', expressionId: added.data.expressionId })).toMatchObject({ ok: false });
  expect(def(IDS.character, { kind: 'mouth.source', source: { kind: 'image', assetId: IDS.assetChar2 } })).toMatchObject({ ok: true });
  expect(run({ name: 'query', target: { kind: 'character', characterId: IDS.character, section: 'mouth' } })).toMatchObject({
    ok: true, data: { mouthOpenAssetId: IDS.assetChar2, section: 'mouth' },
  });
  const poseId = '13900000-0000-4000-8000-0000000000af';
  const poseSet = { poses: [{ id: poseId, name: '静止', target: { kind: 'face' }, source: { kind: 'image', assetId: IDS.assetChar2 } }],
    restPoseId: poseId, analyzerMapping: { rest: poseId, open: poseId, wide: poseId, round: poseId, closed: poseId },
    driveMode: 'mouth-poses' };
  expect(def(IDS.character, { kind: 'mouth.poses', poseSet })).toMatchObject({ ok: true, data: { changed: true } });
  expect(def(IDS.character, { kind: 'mouth.poses', poseSet })).toMatchObject({ ok: true, data: { changed: false } });
  expect(run({ name: 'query', target: { kind: 'character', characterId: IDS.character, section: 'mouth' } })).toMatchObject({
    ok: true, data: { driveMode: 'mouth-poses', restPoseId: poseId, total: 1 },
  });
  const created = run({ name: 'character.create', session, expectedRevision: editorProjectStore.getSnapshot()!.revision,
    title: 'Unused actor', assetId: IDS.assetChar2 });
  if (!created.ok) throw new Error(created.message);
  const id = String(created.data.characterId);
  expect(def(id, { kind: 'rename', name: '未使用角色' })).toMatchObject({ ok: true });
  expect(def(id, { kind: 'delete', confirm: true })).toMatchObject({ ok: true, data: { deleted: true } });
  expect(editorProjectStore.getSnapshot()?.project.assets).toEqual(project.assets);
});

it('keeps private part edits in the exact Shot occurrence and retains the shared definition and other occurrence', () => {
  const fixture = buildBoneFixture();
  const addedShot = new ShotService().create(fixture.project, { name: '第二镜', durationMs: 1500 });
  const secondShotId = addedShot.shots.at(-1)!.id;
  const second = new LayerService().createFromAdaptiveCharacter(addedShot, secondShotId, fixture.characterId, { x: 250, y: 450 });
  const session = open(second.project);
  const current = editorProjectStore.getSnapshot()!;
  const params = { name: 'character.part.instance.edit', session, expectedRevision: current.revision,
    shotId: secondShotId, layerId: second.layer.id, partId: fixture.partIds[0], edit: { kind: 'appearance', visible: false, opacity: 0.5 } };
  expect(run({ ...params, expectedRevision: current.revision + 1 })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
  expect(run(params)).toMatchObject({ ok: true, data: { changed: true, scope: 'instance', override: { visible: false, opacity: 0.5 } } });
  const updated = editorProjectStore.getSnapshot()!;
  expect(updated.project.characters).toEqual(current.project.characters);
  expect(updated.project.shots.find(shot => shot.id === fixture.shotId)).toEqual(current.project.shots.find(shot => shot.id === fixture.shotId));
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()?.project).toEqual(current.project);
});


it('captures a native Body Pose, plans without History, and applies to only one explicitly addressed instance', () => {
  const fixture = buildBoneFixture(2);
  const partId = fixture.partIds[0]!;
  const second = new LayerService().createFromAdaptiveCharacter(fixture.project, fixture.shotId, fixture.characterId, { x: 830, y: 510 });
  const project = new CharacterMotionService().apply(second.project,
    { shotId: fixture.shotId, layerId: fixture.layerId, partId, timeMs: 500, autoKey: false, editScope: 'instance' },
    { 'transform.offsetX': 34, 'transform.rotationDeg': 26 });
  const session = open(project);
  const base = { session, shotId: fixture.shotId, timeMs: 500 };
  const initial = editorProjectStore.getSnapshot()!;
  const saved = run({ name: 'character.body-pose.save', ...base, expectedRevision: initial.revision,
    layerId: fixture.layerId, title: '喜剧起手', partIds: [partId, IDS.unknownExpression] });
  if (!saved.ok) throw new Error(saved.message);
  expect(saved.data).toMatchObject({ partIds: [partId], omittedPartIds: [IDS.unknownExpression], revision: initial.revision + 1 });
  const poseId = saved.data.poseId;
  expect(run({ name: 'query', target: { kind: 'character', characterId: fixture.characterId, section: 'body-poses' } }))
    .toMatchObject({ ok: true, data: { section: 'body-poses', items: [{ id: poseId, name: '喜剧起手', partIds: [partId] }] } });
  const before = editorProjectStore.getSnapshot()!;
  const selection = { ...base, layerId: second.layer.id, poseId, editMode: 'base', expectedRevision: before.revision };
  expect(run({ name: 'character.body-pose.plan', ...selection })).toMatchObject({
    ok: true, data: { changed: true, revision: before.revision, missingPartIds: [], unrepresentablePartIds: [] },
  });
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  expect(run({ name: 'character.body-pose.apply', ...selection })).toMatchObject({
    ok: true, data: { changed: true, revision: before.revision + 1 },
  });
  const after = editorProjectStore.getSnapshot()!;
  const layer = (value: Project, id: string) => value.shots[0]!.layers.find(item => item.id === id);
  expect(layer(after.project, fixture.layerId)).toEqual(layer(before.project, fixture.layerId));
  const adjustment = layer(after.project, second.layer.id)?.characterPartOverrides?.[partId]?.adjustment;
  expect(adjustment?.offsetX).toBeCloseTo(34, 9);
  expect(adjustment?.rotationDeg).toBeCloseTo(26, 9);
  expect(layer(after.project, second.layer.id)?.shotMotion).toEqual(layer(before.project, second.layer.id)?.shotMotion);
  expect(run({ name: 'character.body-pose.apply', ...selection })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
  expect(run({ name: 'character.body-pose.apply', ...selection, expectedRevision: after.revision })).toMatchObject({
    ok: true, data: { changed: false, revision: after.revision },
  });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()?.project).toEqual(before.project);

  const undoRevision = editorProjectStore.getSnapshot()!.revision;
  expect(run({ name: 'character.body-pose.apply', ...selection, editMode: 'keyframe', expectedRevision: undoRevision }))
    .toMatchObject({ ok: true, data: { changed: true, editMode: 'keyframe' } });
  const keyed = editorProjectStore.getSnapshot()!;
  const nativeKey = layer(keyed.project, second.layer.id)?.shotMotion?.tracks.find(track =>
    track.target.kind === 'character-part' && track.target.partId === partId && track.property === 'transform.offsetX')
    ?.keys.find(key => key.timeMs === 500);
  expect(nativeKey?.value).toBeCloseTo(34, 9);
  expect(run({ name: 'character.body-pose.delete', ...base, expectedRevision: keyed.revision, layerId: second.layer.id, poseId }))
    .toMatchObject({ ok: true, data: { changed: true } });
  const deleted = editorProjectStore.getSnapshot()!;
  expect(adaptiveCharacterOf(deleted.project, fixture.characterId).bodyPoses).toEqual([]);
  expect(layer(deleted.project, second.layer.id)).toEqual(layer(keyed.project, second.layer.id));
});

it('pins the actual leaf position, reads an instance lock, and edits its lawful half-open range', () => {
  const fixture = buildLegPairFixture();
  const second = new LayerService().createFromAdaptiveCharacter(fixture.project, fixture.shotId, fixture.characterId, { x: 880, y: 480 });
  const session = open(second.project);
  const address = { shotId: fixture.shotId, layerId: fixture.layerId };
  const edit = (payload: unknown, expectedRevision = editorProjectStore.getSnapshot()!.revision) =>
    run({ name: 'character.end-effector.edit', session, expectedRevision, ...address, edit: payload });
  const timeMs = 500;
  const initial = editorProjectStore.getSnapshot()!;
  const pinned = edit({ kind: 'pin', timeMs, lock: { boneId: LEG_PAIR_BONE_IDS.leftFoot, space: 'character',
    weight: 0.025, activeRange: { startMs: 0, endMs: 1000 } } });
  if (!pinned.ok) throw new Error(pinned.message);
  expect(pinned.data).toMatchObject({ changed: true, lock: {
    boneId: LEG_PAIR_BONE_IDS.leftFoot, target: { x: 420, y: 540 }, weight: 0.025, activeRange: { startMs: 0, endMs: 1000 },
  } });
  const lockId = pinned.data.lockId;
  const afterPin = editorProjectStore.getSnapshot();
  const query = (layerId: string) => run({ name: 'query', target: { kind: 'character-locks', shotId: fixture.shotId, layerId, timeMs } });
  expect(query(fixture.layerId)).toMatchObject({ ok: true, data: { locks: [{ lock: { id: lockId, weight: 0.025 } }] } });
  expect(query(second.layer.id)).toMatchObject({ ok: true, data: { locks: [] } });
  expect(editorProjectStore.getSnapshot()).toBe(afterPin);
  expect(edit({ kind: 'update', lockId, patch: { activeRange: null } }, initial.revision))
    .toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
  expect(edit({ kind: 'update', lockId, patch: { weight: null, activeRange: null } }))
    .toMatchObject({ ok: true, data: { changed: true, lock: { id: lockId, target: { x: 420, y: 540 } } } });
  const full = editorProjectStore.getSnapshot()!;
  const currentLock = full.project.shots[0]!.layers.find(layer => layer.id === fixture.layerId)?.endEffectorLocks?.[0];
  expect(currentLock).not.toHaveProperty('activeRange');
  expect(currentLock).not.toHaveProperty('weight');
  expect(edit({ kind: 'remove', lockId })).toMatchObject({ ok: true, data: { changed: true, lock: null } });
  expect(query(fixture.layerId)).toMatchObject({ ok: true, data: { locks: [] } });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(3);
  expect(editorProjectStore.undo()).toBe(true);
  expect(query(fixture.layerId)).toMatchObject({ ok: true, data: { locks: [{ lock: { id: lockId } }] } });
});

it('commits the authored solve to native keys without altering the shared rest rig or root motion', () => {
  const fixture = buildLegPairFixture();
  const session = open(fixture.project);
  const address = { shotId: fixture.shotId, layerId: fixture.layerId };
  const edit = (payload: unknown) => run({ name: 'character.end-effector.edit', session,
    expectedRevision: editorProjectStore.getSnapshot()!.revision, ...address, edit: payload });
  expect(edit({ kind: 'add', lock: { boneId: LEG_PAIR_BONE_IDS.leftFoot, space: 'character',
    target: { x: 460, y: 515 } } })).toMatchObject({ ok: true, data: { changed: true } });
  const before = editorProjectStore.getSnapshot()!;
  expect(edit({ kind: 'solve', timeMs: 501 })).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
  expect(editorProjectStore.getSnapshot()).toBe(before);
  expect(edit({ kind: 'solve', timeMs: 500 })).toMatchObject({ ok: true, data: { changed: true } });
  const updated = editorProjectStore.getSnapshot()!.project;
  expect(updated.characters).toEqual(before.project.characters);
  const layer = updated.shots[0]!.layers.find(item => item.id === fixture.layerId)!;
  const oldLayer = before.project.shots[0]!.layers.find(item => item.id === fixture.layerId)!;
  expect([layer.x, layer.y, layer.rotationDeg]).toEqual([oldLayer.x, oldLayer.y, oldLayer.rotationDeg]);
  const tracks = layer.shotMotion!.tracks.filter(track => track.keys.some(key => key.timeMs === 500));
  expect(tracks.length).toBeGreaterThan(0);
  expect(tracks.every(track => track.target.kind === 'character-bone' &&
    (track.target.boneId === LEG_PAIR_BONE_IDS.leftThigh || track.target.boneId === LEG_PAIR_BONE_IDS.leftShin))).toBe(true);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
});

it('adjusts a shared part from its source pose and rejects unknown bindings without changing the draft', () => {
  const fixture = buildBoneFixture(2);
  const session = open(fixture.project);
  const before = editorProjectStore.getSnapshot()!;
  const characterId = fixture.characterId;
  const partId = fixture.partIds[0]!;
  const edit = (value: unknown) => run({ name: 'character.definition.edit', session, characterId,
    expectedRevision: editorProjectStore.getSnapshot()!.revision, edit: value });
  const adjustment = { offsetX: 13, offsetY: 4, scale: 1.2, rotationDeg: 15 };
  expect(edit({ kind: 'part.adjust', partId, adjustment })).toMatchObject({ ok: true, data: { changed: true } });
  const after = editorProjectStore.getSnapshot()!;
  const part = adaptiveCharacterOf(after.project, characterId).parts.find(item => item.partId === partId)!;
  expect(part.staticAdjustment).toEqual(adjustment);
  expect(part.restTransform).not.toEqual(part.sourceRestTransform);
  expect(edit({ kind: 'head.binding', partIds: [IDS.unknownExpression] })).toMatchObject({ ok: false });
  expect(editorProjectStore.getSnapshot()).toBe(after);
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()?.project).toEqual(before.project);
});

it('captures authored part tracks and places the returned shared action as a real timeline event', () => {
  const fixture = buildBoneFixture(2);
  const { shotId, layerId, characterId } = fixture;
  const partId = fixture.partIds[0]!;
  const project = new CharacterMotionService().apply(fixture.project,
    { shotId, layerId, partId, timeMs: 500, autoKey: true, editScope: 'instance' },
    { 'transform.offsetX': 34, 'transform.rotationDeg': 26 });
  const session = open(project);
  const apply = (edit: unknown) => run({ name: 'action.edit', session, shotId, layerId,
    expectedRevision: editorProjectStore.getSnapshot()!.revision, edit });
  const saved = apply({ kind: 'capture', name: 'Wave', partIds: [partId], startMs: 0, endMs: 500 });
  if (!saved.ok) throw new Error(saved.message);
  expect(saved.data).toMatchObject({ changed: true, characterId, actionId: expect.any(String) });
  const placed = apply({ kind: 'place', actionId: saved.data.actionId, startMs: 500, endMs: 1000, weight: 0.5, playbackRate: 2,
    blend: { blendMode: 'additive', priority: 6, referenceTimeMs: 0, mask: { partIds: [partId] } } });
  if (!placed.ok) throw new Error(placed.message);
  expect(editorProjectStore.getSnapshot()!.project.shots[0]!.timelineEvents).toContainEqual(
    expect.objectContaining({ id: placed.data.eventId, layerId, actionId: saved.data.actionId, weight: 0.5, playbackRate: 2,
      blendMode: 'additive', priority: 6, referenceTimeMs: 0, mask: { partIds: [partId] } }));
  expect(placed.data.source).toMatchObject({ supported: true, mapping: { playbackRate: 2 } });
  expect(apply({ kind: 'remove', eventId: placed.data.eventId })).toMatchObject({ ok: true, data: { changed: true } });
});

it('brings a hand in front of the face in one edit, shifting its neighbors and undoing together', () => {
  const { project, characterId } = buildBoneFixture(4);
  const session = open(project);
  const parts = () => adaptiveCharacterOf(editorProjectStore.getSnapshot()!.project, characterId).parts;
  const original = parts();
  const move = (drawOrder: number) => run({ name: 'character.definition.edit', session, characterId,
    expectedRevision: editorProjectStore.getSnapshot()!.revision,
    edit: { kind: 'part.edit', partId: original[1]!.partId, changes: { drawOrder, displayName: '手' } } });
  expect(move(3)).toMatchObject({ ok: true });
  expect(parts().map(p => p.partId)).toEqual([0, 2, 3, 1].map(i => original[i]!.partId));
  expect(parts().map(p => p.drawOrder)).toEqual([0, 1, 2, 3]);
  expect(parts().at(-1)?.displayName).toBe('手');
  expect(move(4)).toMatchObject({ ok: false });
  expect(editorProjectStore.undo()).toBe(true);
  expect(parts()).toEqual(original);
});

it('uses a source-local elbow for one actor without changing the library or silently moving animated keys', () => {
  const { project, shotId, layerId, partIds } = buildBoneFixture(2);
  const session = open(project);
  const target = { shotId, layerId, partId: partIds[0]! };
  const apply = (edit: unknown) => run({ name: 'character.part.keyframe', session, ...target,
    expectedRevision: editorProjectStore.getSnapshot()!.revision, edit });
  const pivot = { space: 'target-local', x: 162, y: 403 };
  const read = () => run({ name: 'query', target: { kind: 'part-motion', ...target, timeMs: 0 } });
  expect(apply({ kind: 'pivot', pivot })).toMatchObject({ ok: true });
  expect(read()).toMatchObject({ ok: true, data: { pivot } });
  expect(apply({ kind: 'upsert', timeMs: 500, values: { 'transform.rotationDeg': 79 } })).toMatchObject({ ok: true });
  expect(apply({ kind: 'pivot', pivot: { ...pivot, x: 130 } })).toMatchObject({ ok: false });
  expect(read()).toMatchObject({ ok: true, data: { pivot } });
  expect(editorProjectStore.getSnapshot()!.project.characters).toEqual(project.characters);
});

it('authors a whole leg tremor in one undoable part edit and rolls back a bad late frame', () => {
  const { project, shotId, layerId, partIds } = buildBoneFixture(2);
  const session = open(project);
  const snapshot = () => editorProjectStore.getSnapshot()!;
  const before = snapshot();
  const target = { shotId, layerId, partId: partIds[0]! };
  const write = (keys: unknown[]) => run({ name: 'character.part.keyframe', session, ...target,
    expectedRevision: snapshot().revision, edit: { kind: 'upsert-many', keys } });
  const key = (timeMs: number, x: number) => ({ timeMs, values: { 'transform.offsetX': x, 'transform.rotationDeg': x / 2 } });
  const keys = [key(0, 0), key(125, -5), key(250, 4), key(375, 0)];
  expect(write([...keys, key(410, -4)])).toMatchObject({ ok: false });
  expect(snapshot()).toBe(before);
  expect(() => write([...keys, key(125, 3)])).toThrow(/unique/);
  expect(write(keys)).toMatchObject({ ok: true, data: { changed: true, requestedKeyCount: 4, revision: before.revision + 1 } });
  expect(run({ name: 'query', target: { kind: 'part-motion', ...target, timeMs: 125 } })).toMatchObject({
    ok: true, data: { timesMs: [0, 125, 250, 375], values: keys[1]!.values },
  });
  expect(snapshot().project.characters).toEqual(project.characters);
  expect(write(keys)).toMatchObject({ ok: true, data: { changed: false } });
  expect(editorProjectStore.undo()).toBe(true);
  expect(snapshot().project).toEqual(before.project);
});

it.each(['range', 'keys'])('shifts synchronized limbs together by %s, keeping repeat selections and untouched parts stable', mode => {
  const { project, shotId, layerId, partIds } = buildBoneFixture(3);
  const session = open(project);
  const snapshot = () => editorProjectStore.getSnapshot()!;
  for (const partId of partIds) {
    expect(run({ name: 'character.part.keyframe', session, shotId, layerId, partId, expectedRevision: snapshot().revision,
      edit: { kind: 'upsert-many', keys: [125, 250].map(timeMs => ({ timeMs, values: { 'transform.offsetX': timeMs / 25 } })) },
    })).toMatchObject({ ok: true });
  }
  const before = snapshot();
  const spans = [0, 1, 0].map((index, i) => ({ layerId, id: 'part-' + i, startMs: 125, endMs: 250,
    trackTarget: { kind: 'character-part', layerId, partId: partIds[index] },
    ...(mode === 'keys' ? { keyTimesMs: [125, 250] } : {}) }));
  const params = { session, shotId, expectedRevision: before.revision, deltaMs: 500, layerMotionSpans: spans };
  const planned = run({ name: 'timeline.shift.plan', ...params });
  if (!planned.ok) throw new Error(planned.message);
  expect(planned.data).toMatchObject({ deltaMs: 500 });
  expect(snapshot()).toBe(before);
  expect(run({ name: 'timeline.shift.apply', ...params })).toMatchObject({ ok: true, data: { changed: true } });
  const read = (partId: string) => run({ name: 'query', target: { kind: 'part-motion', shotId, layerId, partId, timeMs: 625 } });
  for (const partId of partIds.slice(0, 2)) {
    expect(read(partId)).toMatchObject({ ok: true, data: { timesMs: expect.arrayContaining([625, 750]) } });
  }
  expect(read(partIds[2]!)).toMatchObject({ ok: true, data: { timesMs: expect.arrayContaining([125, 250]) } });
  expect(editorProjectStore.undo()).toBe(true);
  expect(snapshot().project).toEqual(before.project);
});

it('keeps an explicitly held half-second pose still until the next part movement begins', () => {
  const { project, shotId, layerId, partIds } = buildBoneFixture(2);
  const session = open(project);
  const target = { shotId, layerId, partId: partIds[0]! };
  const key = (timeMs: number, x: number) => ({ timeMs, values: { 'transform.offsetX': x } });
  const write = () => run({ name: 'character.part.keyframe', session, ...target,
    expectedRevision: editorProjectStore.getSnapshot()!.revision,
    edit: { kind: 'upsert-many', keys: [key(125, 8), key(625, 8), key(750, -8)] } });
  expect(write()).toMatchObject({ ok: true, data: { changed: true } });
  const read = (timeMs: number) => run({ name: 'query', target: { kind: 'part-motion', ...target, timeMs } });
  expect(read(500)).toMatchObject({ ok: true, data: {
    timesMs: [0, 125, 625, 750], values: { 'transform.offsetX': 8 },
  } });
  expect(write()).toMatchObject({ ok: true, data: { changed: false } });
});

it('authors a shot-local part transform and copies a pose without addressing an action source', () => {
  const fixture = buildBoneFixture(2);
  const { shotId, layerId } = fixture;
  const session = open(fixture.project);
  const target = { shotId, layerId, partId: fixture.partIds[0]! };
  const apply = (edit: unknown) => run({ name: 'character.part.keyframe', session, ...target,
    expectedRevision: editorProjectStore.getSnapshot()!.revision, edit });
  expect(apply({ kind: 'upsert', timeMs: 500, values: { 'transform.offsetX': 34 } })).toMatchObject({ ok: true });
  expect(apply({ kind: 'copy', fromTimeMs: 500, toTimeMs: 1000 })).toMatchObject({ ok: true });
  const trackTarget = { kind: 'character-part', layerId, partId: target.partId };
  const bezier = { x1: 0.2, y1: 0.1, x2: 0.75, y2: 0.95 };
  const curve = (timeMs: number, addressedLayer = layerId) => run({ name: 'layer.keyframe', session, shotId, layerId,
    expectedRevision: editorProjectStore.getSnapshot()!.revision, edit: { kind: 'easing', timeMs,
      trackTarget: { ...trackTarget, layerId: addressedLayer }, property: 'transform.offsetX', curve: { kind: 'bezier', bezier } } });
  expect(curve(500, fixture.partIds[1]!)).toMatchObject({ ok: false });
  expect(curve(1000)).toMatchObject({ ok: false });
  expect(curve(500)).toMatchObject({ ok: true, data: { trackTarget, key: { curveToNext: { bezier } } } });
  expect(run({ name: 'query', target: { kind: 'part-motion', ...target, timeMs: 1000 } })).toMatchObject({
    ok: true, data: { clock: 'shot', timesMs: expect.arrayContaining([500, 1000]), values: { 'transform.offsetX': 34 } },
  });
});

it('addresses private Bone keys in the selected overlapping reverse loop and preserves the shared action', () => {
  const fixture = buildBoneFixture(2);
  const { shotId, layerId, characterId } = fixture;
  const boneId = '13900000-0000-4000-8000-000000000061';
  const actionId = '13900000-0000-4000-8000-000000000062';
  const rig = withBones(fixture.project, characterId, [{ id: boneId, name: 'Head', parentBoneId: null,
    partId: fixture.partIds[0], restLocal: { x: 0, y: 0, rotationDeg: 0 } }]);
  const shared = { id: actionId, kind: 'layered' as const, name: 'Nod', tracks: [],
    boneTracks: [{ boneId, property: 'transform.rotationDeg' as const, keys: [
      { timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
      { timeMs: 500, value: 15, interpolationToNext: 'linear' as const },
      { timeMs: 1000, value: 25, interpolationToNext: 'linear' as const },
    ] }] };
  const project = { ...rig, characters: rig.characters.map(character => character.id === characterId
    ? { ...character, actions: [shared] } : character) };
  const session = open(project);
  const current = () => editorProjectStore.getSnapshot()!;
  const place = { name: 'action.edit', session, shotId, layerId };
  for (let index = 0; index < 2; index += 1) {
    expect(run({ ...place, expectedRevision: current().revision,
      edit: { kind: 'place', actionId, startMs: 0, endMs: 2500 } })).toMatchObject({ ok: true });
  }
  const events = current().project.shots[0]!.timelineEvents.filter(event => event.type === 'character-action' && event.layerId === layerId);
  const [first, second] = events;
  const edit = (expectedActionId: string, edit: object) => run({ name: 'action.source.edit', session, shotId, layerId,
    eventId: second!.id, expectedActionId, expectedRevision: current().revision, edit });
  const copied = edit(actionId, { kind: 'instance.copy' });
  if (!copied.ok) throw new Error(copied.message);
  const privateId = current().project.shots[0]!.timelineEvents.find(event => event.id === second!.id && event.type === 'character-action')!;
  if (privateId.type !== 'character-action') throw new Error('Missing private action.');
  const expected = privateId.actionId;
  expect(edit(expected, { kind: 'mapping.set', sourceStartMs: 0, sourceEndMs: 1000, reverse: true, loop: true, loopCount: 2 })).toMatchObject({ ok: true });
  expect(edit(expected, { kind: 'key.upsert', boneId, sourceTimeMs: 500, loopIndex: 1, values: { 'transform.rotationDeg': 42 } })).toMatchObject({ ok: true });
  expect(edit(expected, { kind: 'key.easing', boneId, sourceTimeMs: 500, loopIndex: 1, easing: 'ease-in' })).toMatchObject({ ok: true });
  expect(edit(expected, { kind: 'key.copy', boneId, fromSourceTimeMs: 500, sourceTimeMs: 750, loopIndex: 1 })).toMatchObject({ ok: true });
  expect(edit(expected, { kind: 'keys.move', boneId, sourceTimesMs: [500, 750], deltaFrames: 1, loopIndex: 1 })).toMatchObject({ ok: true });
  expect(edit(expected, { kind: 'key.delete', boneId, sourceTimeMs: 792, loopIndex: 1 })).toMatchObject({ ok: true });
  const beforeStale = current();
  expect(edit(expected, { kind: 'key.delete', boneId, sourceTimeMs: 542, loopIndex: 3 })).toMatchObject({ ok: false });
  expect(current()).toBe(beforeStale);
  const actions = adaptiveCharacterOf(current().project, characterId).actions!;
  expect(actions.find(action => action.id === actionId)).toEqual(shared);
  expect(actions.find(action => action.id === expected)).toMatchObject({ boneTracks: [{ boneId, keys: expect.arrayContaining([
    expect.objectContaining({ timeMs: 542, value: 42, interpolationToNext: 'ease-in' }),
  ]) }] });
  expect(current().project.shots[0]!.timelineEvents.find(event => event.id === first!.id)).toEqual(first);
  expect(current().project.shots[0]!.layers).toEqual(rig.shots[0]!.layers);
  expect(edit(expected, { kind: 'mapping.set', sourceStartMs: 0, sourceEndMs: 1000,
    reverse: false, loop: true, loopCount: 2 })).toMatchObject({ ok: true });
  const shortened = upsertCharacterActionEvent(current().project, shotId, layerId, {
    eventId: second!.id, actionId: expected, startMs: 0, endMs: 1500,
  });
  editorProjectStore.updateProject(shortened);
  const beforeMove = current();
  for (const sourceTimesMs of [[0, 542], [542, 0]]) {
    expect(edit(expected, { kind: 'keys.move', boneId, sourceTimesMs, deltaFrames: 1, loopIndex: 1 })).toMatchObject({ ok: false });
    expect(current()).toBe(beforeMove);
  }
  expect(edit(expected, { kind: 'instance.restore' })).toMatchObject({ ok: true });
  expect(edit(expected, { kind: 'key.upsert', boneId, sourceTimeMs: 500, loopIndex: 1, values: { 'transform.rotationDeg': 20 } })).toMatchObject({ ok: false });
});

it('plans a selected mirrored body pose and saves it as a reusable action through Animator', () => {
  const fixture = buildBoneFixture(2);
  const { project, shotId, layerId, characterId } = fixture;
  const [a, b] = fixture.partIds;
  const posed = new CharacterMotionService().apply(project, { shotId, layerId, partId: a!, timeMs: 500, autoKey: true },
    { 'transform.offsetX': 10, 'transform.offsetY': 20 });
  const session = open(posed);
  const state = () => editorProjectStore.getSnapshot()!;
  const body = { session, shotId, layerId, timeMs: 500 };
  const saved = run({ name: 'character.body-pose.save', ...body, expectedRevision: state().revision, title: 'One Wrist', partIds: [a] });
  if (!saved.ok) throw new Error(saved.message);
  const selection = { mirrorX: true, partIds: [a], partMap: { [a!]: b } };
  const before = state();
  expect(run({ name: 'character.body-pose.plan', ...body, expectedRevision: state().revision, poseId: saved.data.poseId,
    editMode: 'keyframe', ...selection })).toMatchObject({ ok: true, data: { changed: true, targetPartIds: [b] } });
  expect(state()).toBe(before);
  const action = run({ name: 'character.body-pose.action', ...body, expectedRevision: state().revision, title: 'Reflected Wrist',
    source: { kind: 'pose', poseId: saved.data.poseId, durationMs: 500, ...selection } });
  if (!action.ok) throw new Error(action.message);
  expect(adaptiveCharacterOf(state().project, characterId).actions?.find(row => row.id === action.data.actionId))
    .toMatchObject({ tracks: expect.arrayContaining([
      expect.objectContaining({ partId: b, property: 'transform.offsetX', keys: expect.arrayContaining([expect.objectContaining({ value: -10 })]) }),
      expect.objectContaining({ partId: b, property: 'transform.offsetY', keys: expect.arrayContaining([expect.objectContaining({ value: 20 })]) }),
    ]) });
  expect(state().project.shots).toEqual(posed.shots);
});
