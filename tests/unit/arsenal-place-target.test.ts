// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { CharacterService, LayerService, ShotService, type Project } from '../../src/domain';
import { CharacterPartInstanceService } from '../../src/domain/services/CharacterPartInstanceService';
import type { FlaGraphicInstanceCommitRequest } from '../../src/shared/fla-graphic-instance-api';
import type { FlaLibraryPrepared } from '../../src/shared/fla-library-api';
import { captureTrialPartSelection } from '../../src/renderer/features/assets/arsenalDrag';
import { placeLibrarySymbol } from '../../src/renderer/features/assets/placeLibrarySymbol';
import { editorProjectStore as store } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { adaptivePartsFixture, adaptivePartsSourceRootTransform } from '../helpers/adaptivePartsFixtures';
import { graphicFaceProject, FACE_GRAPHIC_ID } from '../helpers/graphicFaceProject';
import { IDS } from './domain/testProject';

const prepared: FlaLibraryPrepared = { mode: 'graphic', plan: {
  sessionId: crypto.randomUUID(), planId: crypto.randomUUID(), generation: 1, poseIdentity: 'a'.repeat(64), unitId: 'part-0123456789abcdef',
} };

function mainReceipt(change: (request: FlaGraphicInstanceCommitRequest, project: Project) => { project: Project; layerId: string }) {
  const commit = vi.fn(async (request: FlaGraphicInstanceCommitRequest) => ({
    ok: true, status: 'completed', requestId: request.requestId, projectRoot: request.projectRoot,
    projectId: request.projectId, baseRevision: request.baseRevision, openInstanceId: request.openInstanceId,
    savedRevision: request.baseRevision + 1, projectChanged: true, animationId: FACE_GRAPHIC_ID,
    ...change(request, store.getSnapshot()!.project),
  }));
  vi.stubGlobal('pandaStage', { fla: { commitGraphicInstance: commit } });
  return commit;
}
afterEach(() => { store.clear(); vi.unstubAllGlobals(); });
it.each(['back', 'switched', 'adopt'])('requests explicit approval before a full-frame placement (%s)', async choice => {
  const project = new ShotService().create(graphicFaceProject(), { name: '另一镜头', durationMs: 1000 });
  store.open('D:/full-frame.pandastage', project);
  const before = store.getSnapshot()!, first = project.shots[0]!.id;
  shotStore.select(first);
  const save = mainReceipt((request, current) => {
    const { project: changed, layer } = new LayerService().createFromAnimation(current, first, {
      animationId: FACE_GRAPHIC_ID, position: { x: 40, y: 30 }, startTimeMs: request.startTimeMs,
    });
    return { project: changed, layerId: layer.id };
  });
  const message = '第 2 帧的文字无法分开编辑。';
  const submit = vi.fn(async (request: FlaGraphicInstanceCommitRequest) => request.acceptFullFrame
    ? save(request) : { ok: false, error: { code: 'FULL_FRAME_REQUIRED', message } });
  vi.stubGlobal('pandaStage', { fla: { commitGraphicInstance: submit } });
  const decide = vi.fn(async () => {
    expect(store.getSnapshot()).toBe(before);
    if (choice === 'switched') {
      shotStore.select(project.shots.at(-1)!.id);
      shotStore.select(first);
    }
    return choice !== 'back';
  });
  const pending = placeLibrarySymbol(prepared, first, before, async () => undefined,
    undefined, { kind: 'timeline', timeMs: 500 }, decide);
  if (choice === 'adopt') {
    await pending;
    expect(save).toHaveBeenCalledOnce();
    expect(save.mock.calls[0]![0]).toMatchObject({ plan: prepared.plan, shotId: first, acceptFullFrame: true, startTimeMs: 500 });
    expect(store.undo()).toBe(true);
    expect(store.getSnapshot()!.project.shots).toEqual(before.project.shots);
  } else {
    if (choice === 'back') await expect(pending).rejects.toMatchObject({ code: 'FULL_FRAME_CANCELLED' });
    else await expect(pending).rejects.toThrow(/镜头已变化/);
    expect(save).not.toHaveBeenCalled();
    expect(store.getSnapshot()).toBe(before);
    expect(store.undo()).toBe(false);
  }
  expect(decide).toHaveBeenCalledExactlyOnceWith(message);
  expect(submit.mock.calls[0]![0]).not.toHaveProperty('acceptFullFrame');
});
it('commits the previewed timeline time rather than the playhead and one Undo removes the inserted layer', async () => {
  store.open('D:/arsenal-trial.pandastage', graphicFaceProject());
  const before = store.getSnapshot()!, shotId = before.project.shots[0]!.id;
  shotStore.select(shotId);
  const commit = mainReceipt((request, project) => {
    expect(request.insertNewInstance).toBe(true);
    expect(request.startTimeMs).toBe(500);
    const inserted = new LayerService().createFromAnimation(project, shotId, {
      animationId: FACE_GRAPHIC_ID, position: request.placement!.position!, startTimeMs: request.startTimeMs,
    });
    return { project: inserted.project, layerId: inserted.layer.id };
  });
  await placeLibrarySymbol(prepared, shotId, before, async () => undefined,
    { position: { x: 40, y: 30 }, fit: { width: 100, height: 100 } }, { kind: 'timeline', timeMs: 500 });
  expect(commit).toHaveBeenCalledOnce();
  expect(store.getSnapshot()!.project.shots[0]!.layers.at(-1)).toMatchObject({ startTimeMs: 500, x: 40, y: 30 });
  expect(store.undo()).toBe(true);
  expect(store.getSnapshot()!.project.shots).toEqual(before.project.shots);
});
it('adopts the exact actor Part as one undoable command and rejects a stale shot without Main dispatch', async () => {
  const base = graphicFaceProject(), part = adaptivePartsFixture(IDS.assetChar)[0]!;
  const actor = new CharacterService().createAdaptiveParts(base, {
    name: '演员', sourceRootTransform: adaptivePartsSourceRootTransform(), parts: [part],
  });
  const shotId = actor.shots[0]!.id, layer = new LayerService().createFromAdaptiveCharacter(actor, shotId, actor.characters.at(-1)!.id, { x: 30, y: 40 });
  store.open('D:/arsenal-actor.pandastage', layer.project);
  shotStore.select(shotId);
  const before = store.getSnapshot()!, ui = timelineUiStore.getSnapshot();
  const target = { kind: 'part' as const, layerId: layer.layer.id, partId: part.partId, label: '演员 · 手',
    point: { x: 30, y: 40 }, timeMs: ui.currentTimeMs, autoKey: false, selection: captureTrialPartSelection() };
  const commit = mainReceipt((request, project) => {
    expect(request.partReplacement).toEqual({ layerId: layer.layer.id, partId: part.partId, autoKey: false });
    expect(request.placement).toBeUndefined();
    const updated = new CharacterPartInstanceService().replace(project, {
      shotId, layerId: layer.layer.id, partId: part.partId, source: { kind: 'fla-graphic', animationId: FACE_GRAPHIC_ID },
    });
    return { project: updated, layerId: layer.layer.id };
  });
  if (ui.characterMotionAutoKey) timelineUiStore.setCharacterMotionAutoKey(false);
  await placeLibrarySymbol(prepared, shotId, before, async () => undefined, undefined, target);
  expect(commit).toHaveBeenCalledOnce();
  expect(store.getSnapshot()!.project.shots[0]!.layers.find(row => row.id === layer.layer.id)?.characterPartOverrides?.[part.partId])
    .toMatchObject({ visual: { source: { kind: 'fla-graphic', animationId: FACE_GRAPHIC_ID } } });
  expect(store.undo()).toBe(true);
  expect(store.getSnapshot()!.project.shots).toEqual(before.project.shots);
  await expect(placeLibrarySymbol(prepared, shotId, before, async () => undefined, undefined, target)).rejects.toThrow();
  expect(commit).toHaveBeenCalledOnce();
});

it('ignores selection changes and an inclusive end-frame auto-key before native dispatch', async () => {
  const base = graphicFaceProject(), part = adaptivePartsFixture(IDS.assetChar)[0]!;
  const actor = new CharacterService().createAdaptiveParts(base, {
    name: '演员', sourceRootTransform: adaptivePartsSourceRootTransform(), parts: [part],
  });
  const shotId = actor.shots[0]!.id, layer = new LayerService().createFromAdaptiveCharacter(actor, shotId, actor.characters.at(-1)!.id, { x: 30, y: 40 });
  store.open('D:/arsenal-actor-stale.pandastage', layer.project);
  shotStore.select(shotId);
  const before = store.getSnapshot()!, shot = before.project.shots[0]!;
  timelineUiStore.setCharacterMotionAutoKey(false);
  const commit = vi.fn();
  vi.stubGlobal('pandaStage', { fla: { commitGraphicInstance: commit } });
  const target = { kind: 'part' as const, layerId: layer.layer.id, partId: part.partId, label: '演员 · 手',
    point: { x: 30, y: 40 }, timeMs: timelineUiStore.getSnapshot().currentTimeMs, autoKey: false, selection: captureTrialPartSelection() };
  selectionStore.select(layer.layer.id);
  await expect(placeLibrarySymbol(prepared, shotId, before, async () => undefined, undefined, target)).rejects.toThrow();
  timelineUiStore.setCharacterMotionAutoKey(true);
  timelineUiStore.seek(shot.durationMs, shot.durationMs);
  const endpoint = { ...target, autoKey: true, timeMs: shot.durationMs, selection: captureTrialPartSelection() };
  await expect(placeLibrarySymbol(prepared, shotId, before, async () => undefined, undefined, endpoint)).rejects.toThrow();
  expect(commit).not.toHaveBeenCalled();
  expect(store.getSnapshot()).toBe(before);
});
it('does not jump back to a captured shot after a confirmed native insertion and a later shot switch', async () => {
  const project = new ShotService().create(graphicFaceProject(), { name: '另一镜头', durationMs: 1000 });
  store.open('D:/arsenal-deferred.pandastage', project);
  const before = store.getSnapshot()!, first = before.project.shots[0]!.id, second = before.project.shots.at(-1)!.id;
  shotStore.select(first);
  let release!: () => void, entered!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const commit = vi.fn(async (request: FlaGraphicInstanceCommitRequest) => {
    entered(); await wait;
    const inserted = new LayerService().createFromAnimation(before.project, first, {
      animationId: FACE_GRAPHIC_ID, position: { x: 40, y: 30 }, startTimeMs: request.startTimeMs,
    });
    return { ok: true, status: 'completed', requestId: request.requestId, projectRoot: request.projectRoot, projectId: request.projectId,
      baseRevision: request.baseRevision, openInstanceId: request.openInstanceId, savedRevision: request.baseRevision + 1,
      projectChanged: true, animationId: FACE_GRAPHIC_ID, project: inserted.project, layerId: inserted.layer.id };
  });
  vi.stubGlobal('pandaStage', { fla: { commitGraphicInstance: commit } });
  await expect(placeLibrarySymbol(prepared, first, before, async () => {
    shotStore.select(second); shotStore.select(first);
  }, undefined, { kind: 'timeline', timeMs: 500 })).rejects.toThrow();
  expect(commit).not.toHaveBeenCalled();
  const pending = placeLibrarySymbol(prepared, first, before, async () => undefined, undefined, { kind: 'timeline', timeMs: 500 });
  await started;
  shotStore.select(second);
  release(); await pending;
  expect(shotStore.getCurrentShotId()).toBe(second);
  expect(store.getSnapshot()!.project.shots[0]!.layers.at(-1)).toMatchObject({ startTimeMs: 500 });
  expect(store.getSnapshot()!.project.shots.at(-1)).toEqual(before.project.shots.at(-1));
});
