import { randomUUID } from 'node:crypto';
import { DialogueService } from '../../src/domain/services/DialogueService';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { ProjectResourceImportService } from '../../src/main/services/ProjectResourceImportService';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { AssetImportService, type AssetImportRevisionSnapshot } from '../../src/main/services/AssetImportService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { ProjectFileSystemService } from '../../src/main/services/ProjectFileSystemService';
import { commitGenesisActor } from '../../src/main/services/GenesisActorCreation';
import type { GenesisActorRequest } from '../../src/shared/genesis-actor-api';
import { promoteGenesisActor } from '../../src/domain/services/GenesisActorService';
import { resolveCharacterBoneTree } from '../../src/domain/character-bone-pose';
import { resolveShotVisualParts } from '../../src/domain/selectors/visualParts';
import { ShotService } from '../../src/domain/services/ShotService';
import { planCharacterGait } from '../../src/domain/services/CharacterGaitService';
import { LayerService } from '../../src/domain/services/LayerService';
import { upsertCharacterActionEvent } from '../../src/domain/services/CharacterActionEventService';
import { evaluateShotAtTime } from '../../src/domain/evaluate-shot-at-time';

const folders: string[] = [];
afterEach(async () => {
  await Promise.all(folders.splice(0).map(folder => rm(folder, { recursive: true, force: true })));
});

async function harness(options: {
  changeSessionDuringWrite?: boolean;
  prepare?: () => Promise<void>;
  fileSystem?: ProjectFileSystemService;
} = {}) {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-test-genesis-'));
  folders.push(folder);
  const root = path.join(folder, '创世纪.pandastage');
  let current: AssetImportRevisionSnapshot;
  const projects = new ProjectService({
    fileSystem: options.fileSystem,
    onProjectSaved: (_p, project, revision) => {
      if (revision !== undefined) current = { ...current, project, revision };
    },
  });
  const initial = await projects.create(root, { name: '创世纪' });
  current = { project: initial.project, revision: 0, openInstanceId: 12 };
  const snapshot = () => current;
  const importer = new AssetImportService({ projectService: projects, getCurrentProjectSnapshot: snapshot,
    faults: { beforeProjectBuild: async () => {
      await options.prepare?.();
      if (options.changeSessionDuringWrite) current = { ...current, openInstanceId: 99 };
    } },
  });
  const request = (name: string, template: 'rig' | 'image' = 'rig', color: 'jade' | 'coral' = 'jade'): GenesisActorRequest => ({
    projectRoot: root, project: current.project, baseRevision: current.revision,
    openInstanceId: current.openInstanceId!, operationId: randomUUID(),
    actor: { name, template, color, placeholder: true },
  });
  const commit = (value: GenesisActorRequest) => commitGenesisActor(value, importer, projects, snapshot);
  return { folder, root, projects, request, commit };
}

it('creates real scoped characters from a blank project, reuses art, and reopens after moving the folder', async () => {
  const { root, folder, request, commit, projects } = await harness();
  const pending = request('张三');
  expect(await readdir(path.join(root, 'assets'))).toEqual([]);
  const first = await commit(pending);
  if (!first.ok) throw new Error(first.message);
  expect(first.savedRevision).toBe(1);
  const store = new EditorProjectStore();
  store.open(root, pending.project);
  const lease = store.acquireProjectOperationLease({ projectRoot: root, projectId: pending.project.id,
    revision: 0, openInstanceId: store.getProjectInstanceId()! });
  store.acceptSavedProjectCommand(lease, first.project, first.savedRevision, '创建内置角色');
  store.releaseProjectOperationLease(lease);
  expect(store.undo()).toBe(true);
  expect(store.getSnapshot()?.project.assets).toEqual([]);
  expect(store.undo()).toBe(false);
  expect(store.redo()).toBe(true);
  expect(store.getSnapshot()?.project.characters).toEqual(first.project.characters);

  const recovered = await commit({ ...pending, checkOnly: true });
  expect(recovered).toEqual(first);
  const second = await commit(request('李四', 'rig', 'coral'));
  if (!second.ok) throw new Error(second.message);
  const [a, b] = second.project.characters;
  if (a?.mode !== 'adaptive-parts' || b?.mode !== 'adaptive-parts') throw new Error('Expected two rigs');
  expect(a.appearanceStatus).toBe('placeholder');
  expect(a.parts).toHaveLength(16);
  expect(resolveCharacterBoneTree(a)).toMatchObject({ ok: true, rootIds: [expect.any(String)] });
  expect(a.bones).toHaveLength(16);
  expect(a.faceBinding?.targetPartId).toBe(a.parts.find(p => p.displayName === '头部')?.partId);
  expect(a.expressions?.map(e => e.name)).toEqual(['默认', '高兴']);
  expect(a.mouthPoseSet?.poses.map(p => p.name)).toEqual(['闭嘴', '张嘴']);
  expect(a.defaultVoiceProfileId).not.toBe(b.defaultVoiceProfileId);
  expect(a.parts[0]?.partId).not.toBe(b.parts[0]?.partId);
  const part = (character: typeof a, name: string) => character.parts.find(p => p.displayName === name);
  expect(part(a, '左前臂')?.assetId).toBe(part(b, '左前臂')?.assetId);
  expect(part(a, '躯干')?.assetId).not.toBe(part(b, '躯干')?.assetId);
  const promoted = promoteGenesisActor(second.project, a.id);
  expect(promoted.characters[0]).toEqual({ ...a, appearanceStatus: undefined });
  expect(promoted.characters[1]).toEqual(b);

  const light = await commit(request('轻量', 'image'));
  if (!light.ok) throw new Error(light.message);
  expect(light.project.characters.at(-1)).toMatchObject({ mode: 'single-image', name: '轻量' });
  const moved = path.join(folder, '移动后.pandastage');
  await rename(root, moved);
  const reopened = await projects.openReadOnly(moved);
  expect(reopened.project.characters).toEqual(light.project.characters);
  expect(await readdir(path.join(moved, 'assets'))).toHaveLength(light.project.assets.length);

  const targetRoot = path.join(folder, '拷贝目标.pandastage');
  const target = await projects.create(targetRoot, { name: '拷贝目标' });
  const context = { projectRoot: targetRoot, project: target.project, baseRevision: 0, openInstanceId: 17 };
  const importer = new ProjectResourceImportService({
    projectService: projects,
    getCurrentProjectSnapshot: () => ({ project: context.project, revision: 0, openInstanceId: 17 }),
  });
  const selection = await importer.selectSourceProject(context, moved);
  if (!selection.ok || selection.status !== 'selected') throw new Error('Cannot choose source');
  await importer.importResources({ ...context, sourceToken: selection.sourceToken,
    resources: [{ kind: 'character', id: a.id }] });
  const copied = (await projects.openReadOnly(targetRoot)).project.characters[0];
  if (copied?.mode !== 'adaptive-parts') throw new Error('Expected copied rig');
  expect(copied.id).not.toBe(a.id);
  expect(copied.appearanceStatus).toBe('placeholder');
  expect(copied.parts).toHaveLength(16);
  expect(resolveCharacterBoneTree(copied).ok).toBe(true);
  expect(copied.actions?.[0]?.name).toBe('挥手');
  expect(copied.mouthPoseSet?.poses).toHaveLength(2);
});

it('preserves saved data and owned files when the session changes before commit', async () => {
  const { root, request, commit, projects } = await harness({ changeSessionDuringWrite: true });
  expect(await commit(request('不能落盘'))).toMatchObject({ ok: false });
  expect((await projects.openReadOnly(root)).project.characters).toEqual([]);
  expect(await readdir(path.join(root, 'assets'))).toEqual([]);
});

it('puts a real editable layered wave on the selected shot occurrence, not on its shared actor', async () => {
  const { request, commit } = await harness();
  const result = await commit(request('挥手人'));
  if (!result.ok) throw new Error(result.message);
  const character = result.project.characters[0]!;
  if (character.mode !== 'adaptive-parts') throw new Error('Expected a rig');
  const shots = new ShotService();
  const staged = shots.create(shots.create(result.project, { name: '一', durationMs: 3000 }), { name: '二', durationMs: 3000 });
  const [shot, otherShot] = staged.shots;
  const layers = new LayerService();
  const a = layers.createFromAdaptiveCharacter(staged, shot!.id, character.id, { x: 220, y: 480 });
  const placed = layers.createFromAdaptiveCharacter(a.project, otherShot!.id, character.id, { x: 420, y: 480 });
  const wave = character.actions?.find(a => a.name === '挥手');
  expect(wave).toBeDefined();
  const animated = upsertCharacterActionEvent(placed.project, shot!.id, a.layer.id, { actionId: wave!.id, startMs: 0, endMs: 1000 });
  const rest = evaluateShotAtTime(animated.shots[0]!, 0, animated);
  const middle = evaluateShotAtTime(animated.shots[0]!, 250, animated);
  expect(middle.layers[0]?.layeredCharacterAction?.action.id).toBe(wave!.id);
  const visual = (state: typeof rest) => resolveShotVisualParts(animated, animated.shots[0]!, state)[0]!.parts;
  const hand = visual(middle).find(p => p.source.kind === 'adaptive-part' &&
    p.source.characterPartId === character.parts.find(part => part.displayName === '左手')?.partId);
  const restHand = visual(rest).find(p => p.partId === hand?.partId);
  expect(hand?.imageTransform).toBeDefined();
  expect(hand?.imageTransform).not.toEqual(restHand?.imageTransform);
  expect(animated.shots[1]?.layers[0]?.source).toEqual(animated.shots[0]?.layers[0]?.source);
  expect(animated.shots[1]?.timelineEvents).toEqual([]);
  const leg = (side: string) => {
    const id = (segment: string) => character.parts.find(p => p.source.sourceId === `genesis:v1:${side}-${segment}`)!.partId;
    return { thigh: id('thigh'), shin: id('shin'), foot: id('foot') };
  };
  const gait = planCharacterGait(placed.project, { shotId: otherShot!.id, layerId: placed.layer.id,
    gait: 'walk', startMs: 0, endMs: 1000, cycles: 1, travel: false, direction: 1,
    parts: { left: leg('left'), right: leg('right') },
  });
  expect(gait.shots[1]!.timelineEvents).toHaveLength(1);
  expect(animated.characters[0]).toEqual(character);
});

it('exports the speaking state of the bound stand-in occurrence only, without a fake clip', async () => {
  const { request, commit } = await harness();
  const actor = await commit(request('张三'));
  if (!actor.ok) throw new Error(actor.message);
  const stage = new ShotService().create(actor.project, { name: '试演', durationMs: 3000 });
  const shotId = stage.shots[0]!.id;
  const placement = new LayerService();
  const left = placement.createFromAdaptiveCharacter(stage, shotId, actor.characterId, { x: 440, y: 540 });
  const right = placement.createFromAdaptiveCharacter(left.project, shotId, actor.characterId, { x: 1400, y: 540 });
  const scheduled = new DialogueService().createManyTimed(right.project, { shotId, lines: [{
    characterId: actor.characterId, speakerLayerId: right.layer.id, text: '只有右边的替身在说话。',
    startMs: 1000, endMs: 2000, durationMode: 'manual',
  }] });
  const shot = scheduled.project.shots[0]!;
  expect(shot.audioClips).toEqual([]);
  const visuals = (timeMs: number) => resolveShotVisualParts(scheduled.project, shot,
    evaluateExportShotAtTime(scheduled.project, shot, timeMs));
  const open = visuals(1042);
  expect(open.find(layer => layer.ownerLayerId === left.layer.id)?.activeFace?.source).toBe('expression');
  expect(open.find(layer => layer.ownerLayerId === right.layer.id)?.activeFace?.source).toBe('mouth');
  expect(visuals(1208).find(layer => layer.ownerLayerId === right.layer.id)?.activeFace?.source).toBe('expression');
});


it('uses a read-only status request while Main is still saving, even before the lock settles', async () => {
  let finish!: () => void;
  let started!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const preparing = new Promise<void>(resolve => { started = resolve; });
  const { request, commit } = await harness({ prepare: () => { started(); return gate; } });
  const input = request('正在保存的角色');
  const writing = commit(input);
  await preparing;
  try {
    expect(await commit({ ...input, checkOnly: true })).toMatchObject({ ok: false, uncertain: true });
  } finally {
    finish();
  }
  const saved = await writing;
  expect(saved).toMatchObject({ ok: true, characterId: input.operationId });
  expect(await commit({ ...input, checkOnly: true })).toEqual(saved);
});

it.each([true, false])('reconciles uncertain disk writes without replaying creation (written: %s)', async (written) => {
  class LostDiskAck extends ProjectFileSystemService {
    loseNextWrite = false;
    failNextRead = false;

    override async writeProjectFileAtomically(root: string, serialized: string, guard?: () => void): Promise<void> {
      if (!this.loseNextWrite) return super.writeProjectFileAtomically(root, serialized, guard);
      this.loseNextWrite = false;
      if (written) await super.writeProjectFileAtomically(root, serialized, guard);
      this.failNextRead = true;
      throw new Error('atomic write acknowledgement lost');
    }

    override async readProjectFile(root: string): Promise<string> {
      if (this.failNextRead) {
        this.failNextRead = false;
        throw new Error('temporary read failure after write');
      }
      return super.readProjectFile(root);
    }
  }
  const fileSystem = new LostDiskAck();
  const { root, projects, request, commit } = await harness({ fileSystem });
  const input = request('待确认角色');
  fileSystem.loseNextWrite = true;
  expect(await commit(input)).toMatchObject({ ok: false, uncertain: true });
  expect((await readdir(path.join(root, 'assets'))).length).toBeGreaterThan(0);
  const result = await commit({ ...input, checkOnly: true });
  if (written) {
    expect(result).toMatchObject({ ok: true, operationId: input.operationId, savedRevision: 1 });
    const project = (await projects.openReadOnly(root)).project;
    expect(project.characters.map(c => c.id)).toEqual([input.operationId]);
    expect(await readdir(path.join(root, 'assets'))).toHaveLength(project.assets.length);
  } else {
    expect(result).toEqual({ ok: false, message: '确认未保存替身，可以重试创建。' });
    expect((await projects.openReadOnly(root)).project.characters).toEqual([]);
    expect(await readdir(path.join(root, 'assets'))).toEqual([]);
  }
  expect(await commit({ ...input, checkOnly: true })).toEqual(result);
});
