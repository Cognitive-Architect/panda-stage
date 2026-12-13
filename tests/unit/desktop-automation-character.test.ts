import { afterEach, expect, it } from 'vitest';
import { type Project } from '../../src/domain';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { adaptiveCharacterOf, buildBoneFixture } from '../helpers/boneTreeFixtures';
import { buildProject, IDS } from './domain/testProject';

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
