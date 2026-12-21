import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { evaluateShotAtTime, LayerService, ProjectSchema, ShotService } from '../../src/domain';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildBoneFixture, withBones } from '../helpers/boneTreeFixtures';
import { IDS } from '../unit/domain/testProject';

it.each([false, true])('binds exact actors in a native rehearsal, reusing an existing controller if specified (%s)', reuse => {
  const fixture = buildBoneFixture();
  const { shotId } = fixture;
  const boneId = randomUUID();
  const standing = withBones(fixture.project, fixture.characterId, [
    { id: boneId, parentBoneId: null, restLocal: { x: 0, y: 0, rotationDeg: 0 } },
  ]);
  const native = reuse ? new LayerService().createControllerAndBindLayers(standing, shotId, [IDS.layerChar], 0) : undefined;
  const project = native?.project ?? standing;
  const dodge = native?.layer.id ?? randomUUID();
  const kick = randomUUID();
  editorProjectStore.open('episode-stance.pandastage', project);
  const initial = editorProjectStore.getSnapshot()!;
  let preview: typeof project | undefined;
  const sessionId = randomUUID();
  const run = (command: object) => {
    const session = { sessionId, projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    return executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      sessionId: session.sessionId, requestId: randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test',
      command: { ...command, session },
    }), draft => { preview = draft; return true; });
  };
  const rehearsal = (action: unknown) => {
    const answer = run({ name: 'rehearsal', action });
    if (!answer.ok) throw new Error(answer.message);
    return answer.data;
  };
  const bind = (controllerLayerId: string, layerId: string, characterId: string) =>
    ({ name: 'layer.controller.create-and-bind', shotId, controllerLayerId, timeMs: 0, actors: [{ layerId, characterId }] });
  const move = (layerId: string, x: number) => ({ name: 'layer.keyframe', shotId, layerId,
    edit: { kind: 'upsert', timeMs: 500, values: { 'transform.offsetX': x } } });
  const wrist = (value: number) => ({ name: 'character.bone.keyframe', shotId, layerId: fixture.layerId, boneId,
    edit: { kind: 'upsert', timeMs: 500, values: { 'transform.rotationDeg': value } } });
  const first = { ...bind(kick, fixture.layerId, fixture.characterId), pivot: { x: 410, y: 930 } };
  const second = bind(dodge, IDS.layerChar, IDS.character);
  const operations = [first, { ...first, reuseExisting: true }, { ...second, reuseExisting: true },
    move(kick, 40), move(dodge, -30), wrist(25)];
  const start = (steps: unknown[]) => ({ kind: 'start', expectedRevision: initial.revision, goal: '出脚和闪躲',
    shotIds: [shotId], variants: [{ label: '试排', operations: steps }] });
  const failed = run({ name: 'rehearsal', action: start([first, bind(randomUUID(), IDS.layerChar, fixture.characterId)]) });
  expect(failed).toMatchObject({ ok: false, message: expect.stringContaining('第 2 项') });
  expect(run({ name: 'rehearsal', action: start([first, bind(IDS.layerAsset, IDS.layerChar, IDS.character)]) }))
    .toMatchObject({ ok: false, message: expect.stringContaining('already exists') });
  expect(editorProjectStore.getSnapshot()).toBe(initial);

  const build = () => {
    const result = rehearsal(start(operations));
    return { setId: result.setId, candidateId: (result.candidates as Array<{ id: string }>)[0]!.id };
  };
  const staged = build();
  rehearsal({ kind: 'preview', ...staged, shotId });
  expect(preview!.shots[0]!.layers.filter(layer => layer.source.kind === 'control').map(layer => layer.id).sort()).toEqual([kick, dodge].sort());
  expect(preview!.shots[0]!.layers.find(layer => layer.id === fixture.layerId)?.parentLayerId).toBe(kick);
  expect(preview!.shots[0]!.layers.find(layer => layer.id === kick)).toMatchObject(first.pivot);
  expect(preview!.shots[0]!.layers.find(layer => layer.id === IDS.layerChar)?.parentLayerId).toBe(dodge);
  const xAt = (current: typeof project, layerId: string) => {
    const layer = evaluateShotAtTime(current.shots[0]!, 500, current).layers.find(row => row.id === layerId)!;
    const matrix = layer.parentSpace;
    return matrix ? matrix.a * layer.x + matrix.c * layer.y + matrix.tx : layer.x;
  };
  expect(xAt(preview!, fixture.layerId) - xAt(project, fixture.layerId)).toBeCloseTo(40);
  expect(xAt(preview!, IDS.layerChar) - xAt(project, IDS.layerChar)).toBeCloseTo(-30);
  rehearsal({ kind: 'release', setId: staged.setId });
  expect(editorProjectStore.getSnapshot()).toBe(initial);
  expect(initial.dirty).toBe(false);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);

  const rebuilt = build();
  expect(rehearsal({ kind: 'confirm', ...rebuilt, expectedRevision: initial.revision })).toMatchObject({ changed: true });
  const committed = editorProjectStore.getSnapshot()!;
  expect(committed.revision).toBe(initial.revision + 1);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()?.project).toEqual(initial.project);
  expect(editorProjectStore.redo()).toBe(true);
  const serialized = ProjectSchema.parse(JSON.parse(JSON.stringify(editorProjectStore.getSnapshot()!.project)));
  editorProjectStore.open('episode-stance.pandastage', serialized);
  const reopened = editorProjectStore.getSnapshot()!;
  expect(run({ ...wrist(30), expectedRevision: reopened.revision })).toMatchObject({ ok: true });
  expect(editorProjectStore.getSnapshot()!.project.shots[0]!.layers.find(layer => layer.id === fixture.layerId)?.shotMotion
    ?.tracks.flatMap(track => track.keys)).toContainEqual(expect.objectContaining({ timeMs: 500, value: 30 }));
});


it('does not let two independently previewed Shots claim the same new controller UUID', () => {
  const original = buildBoneFixture();
  const project = new ShotService().duplicate(original.project, original.shotId);
  const [first, second] = project.shots;
  const controllerLayerId = randomUUID();
  editorProjectStore.open('controller-ownership.pandastage', project);
  const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const rehearsal = (action: unknown) => {
    const result = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      sessionId: session.sessionId, requestId: randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test',
      command: { name: 'rehearsal', session, action },
    }), () => true);
    if (!result.ok) throw new Error(result.message);
    return result.data;
  };
  const stage = (shot: (typeof project.shots)[number]) => {
    const actor = shot.layers.find(layer => layer.source.kind === 'character' && layer.source.characterId === IDS.character)!;
    const data = rehearsal({ kind: 'start', expectedRevision: editorProjectStore.getSnapshot()!.revision,
      shotIds: [shot.id], goal: '演员控制层', variants: [{ label: '试排', operations: [{
        name: 'layer.controller.create-and-bind', shotId: shot.id, controllerLayerId, timeMs: 0,
        actors: [{ layerId: actor.id, characterId: IDS.character }],
      }] }] });
    return { setId: data.setId, candidateId: (data.candidates as Array<{ id: string }>)[0]!.id };
  };
  const confirm = (plan: ReturnType<typeof stage>) => rehearsal({ kind: 'confirm', ...plan,
    expectedRevision: editorProjectStore.getSnapshot()!.revision });
  const a = stage(first!), b = stage(second!);
  expect(confirm(a)).toMatchObject({ changed: true });
  const afterFirst = editorProjectStore.getSnapshot();
  expect(confirm(b)).toMatchObject({ status: 'conflict' });
  expect(editorProjectStore.getSnapshot()).toBe(afterFirst);
  expect(confirm(a)).toMatchObject({ changed: false });
  expect(afterFirst?.project.shots.filter(shot => shot.layers.some(layer => layer.id === controllerLayerId)).map(shot => shot.id))
    .toEqual([first!.id]);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
});
