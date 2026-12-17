import { directorReverseGroups, prepareDirectorReview, reverseDirectorReview } from '../../src/renderer/shell/desktopAutomationDirector';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { ShotService } from '../../src/domain';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { buildProject, IDS } from '../unit/domain/testProject';

it('authorizes real C02 creation, member updates, association and removal without touching unrelated local edits', () => {
  const oneMore = new ShotService().create(buildProject(), { name: '独立镜', durationMs: 3000 });
  const secondId = oneMore.shots.at(-1)!.id;
  const project = new ShotService().create(oneMore, { name: '无关镜', durationMs: 3000 });
  const unrelatedId = project.shots.at(-1)!.id;
  editorProjectStore.open('rehearsal-shared-impact.pandastage', project);
  const initial = editorProjectStore.getSnapshot()!;
  const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const run = (action: unknown) => {
    const request = DesktopAutomationRendererRequestSchema.parse({
      sessionId: session.sessionId, requestId: randomUUID(), deadlineMs: Date.now() + 5000,
      appVersion: 'test', command: { name: 'rehearsal', session, action },
    });
    const answer = executeDesktopAutomation(request, () => false);
    if (!answer.ok) throw new Error(answer.message);
    return answer.data;
  };
  const snapshot = () => editorProjectStore.getSnapshot()!;
  const plan = (variants: { label: string; operations: unknown[] }[], shotIds = [IDS.shot, secondId]) => {
    const planned = run({ kind: 'start', goal: '预演共享布景', shotIds, variants,
      expectedRevision: snapshot().revision, allowSharedDefinitions: true, allowSharedScenes: true });
    return { setId: planned.setId, candidates: planned.candidates as { id: string; sharedImpact?: unknown }[] };
  };
  const confirm = (setId: unknown, candidateId: string, authorizeSharedImpact?: boolean) =>
    run({ kind: 'confirm', setId, candidateId, expectedRevision: snapshot().revision, authorizeSharedImpact });
  const shared = (operation: unknown) => ({ name: 'c02.shared-scene', operation });

  const extraction = plan([{ label: '建立并关联来源', operations: [
    shared({ kind: 'extract', shotId: IDS.shot, name: '共享背景', layerIds: [IDS.layerBg], linkSourceShot: true }),
  ] }]);
  expect(extraction.candidates[0]?.sharedImpact).toMatchObject({
    hasSharedChanges: true, sharedSceneIds: [expect.any(String)], sharedSceneShotIds: [IDS.shot], affectedShotIds: [IDS.shot],
  });
  expect(confirm(extraction.setId, extraction.candidates[0]!.id)).toMatchObject({ status: 'authorization-required' });
  expect(snapshot()).toBe(initial);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  expect(confirm(extraction.setId, extraction.candidates[0]!.id, true)).toMatchObject({ status: 'confirmed', changed: true });
  const scene = snapshot().project.sharedScenes![0]!;
  expect(snapshot().project.shots[0]!.sharedSceneLink?.sharedSceneId).toBe(scene.id);
  expect(confirm(extraction.setId, extraction.candidates[0]!.id)).toMatchObject({ status: 'confirmed', changed: false });

  const association = plan([{ label: '关联第二镜', operations: [
    shared({ kind: 'link', shotId: secondId, sharedSceneId: scene.id }),
  ] }]);
  expect(confirm(association.setId, association.candidates[0]!.id)).toMatchObject({
    status: 'authorization-required',
    sharedImpact: { sharedSceneIds: [scene.id], sharedSceneShotIds: [secondId], affectedShotIds: [secondId] },
  });
  expect(snapshot().project.shots[1]!.sharedSceneLink).toBeUndefined();
  expect(confirm(association.setId, association.candidates[0]!.id, true)).toMatchObject({ status: 'confirmed', changed: true });

  const variants = plan([
    { label: '移动共享成员', operations: [shared({ kind: 'update-member', sharedSceneId: scene.id,
      memberId: scene.members[0]!.memberId, patch: { x: 100 } })] },
    { label: '局部改名', operations: [{ name: 'shot.rename', shotId: IDS.shot, title: '来源镜新名' }] },
  ]);
  const before = snapshot();
  const [global, local] = variants.candidates;
  expect(global!.sharedImpact).toMatchObject({ sharedSceneIds: [scene.id], affectedShotIds: [IDS.shot, secondId] });
  expect(local!.sharedImpact).toBeUndefined();
  expect(confirm(variants.setId, global!.id)).toMatchObject({ status: 'authorization-required' });
  expect(snapshot()).toBe(before);
  expect(confirm(variants.setId, local!.id)).toMatchObject({ status: 'confirmed', changed: true });

  editorProjectStore.editProject(value => ({ ...value, shots: value.shots.map(shot =>
    shot.id === unrelatedId ? { ...shot, name: '保留人工精修' } : shot) }), 'owner edit');
  const prior = snapshot();
  expect(confirm(variants.setId, global!.id, true)).toMatchObject({
    status: 'confirmed', changed: true, sharedImpact: { affectedShotIds: [IDS.shot, secondId] },
  });
  const applied = snapshot();
  expect(applied.project.shots.find(shot => shot.id === unrelatedId)?.name).toBe('保留人工精修');
  expect(applied.project.shots.find(shot => shot.id === IDS.shot)?.name).toBe('来源镜新名');
  for (const shot of applied.project.shots.slice(0, 2)) {
    const item = shot.layers.find(layer => layer.id === shot.sharedSceneLink?.memberLayerIds[scene.members[0]!.memberId]);
    expect(item?.x).toBe(100);
  }
  expect(editorProjectStore.undo()).toBe(true);
  expect(snapshot().project).toEqual(prior.project);
  expect(editorProjectStore.redo()).toBe(true);
  expect(snapshot().project).toEqual(applied.project);

  const removal = plan([{ label: '脱离再删除', operations: [
    shared({ kind: 'detach', shotId: IDS.shot }), shared({ kind: 'detach', shotId: secondId }),
    shared({ kind: 'delete', sharedSceneId: scene.id }),
  ] }]);
  expect(confirm(removal.setId, removal.candidates[0]!.id)).toMatchObject({
    status: 'authorization-required',
    sharedImpact: { sharedSceneIds: [scene.id], sharedSceneShotIds: [IDS.shot, secondId], affectedShotIds: [IDS.shot, secondId] },
  });
  expect(snapshot().project.sharedScenes).toHaveLength(1);
  expect(confirm(removal.setId, removal.candidates[0]!.id, true)).toMatchObject({ status: 'confirmed', changed: true });
  expect(snapshot().project.sharedScenes ?? []).toHaveLength(0);
  expect(snapshot().project.shots.every(shot => !shot.sharedSceneLink)).toBe(true);
  expect(editorProjectStore.undo()).toBe(true);
  expect(snapshot().project).toEqual(applied.project);
});

it('does not treat a separate shared definition edited after planning as affected by new collection membership', () => {
  const project = buildProject();
  editorProjectStore.open('rehearsal-unrelated-shared.pandastage', project);
  const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const request = (command: unknown) => {
    const parsed = DesktopAutomationRendererRequestSchema.parse({
      sessionId: session.sessionId, requestId: randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test', command,
    });
    const answer = executeDesktopAutomation(parsed, () => false);
    if (!answer.ok) throw new Error(answer.message);
    return answer.data;
  };
  const extract = (name: string) => ({ name: 'c02.shared-scene', operation: { kind: 'extract', shotId: IDS.shot,
    name, layerIds: [IDS.layerBg], linkSourceShot: false } });
  const revision = () => editorProjectStore.getSnapshot()!.revision;
  const planned = request({ name: 'rehearsal', session, action: { kind: 'start', goal: '新布景',
    shotIds: [IDS.shot], allowSharedDefinitions: true, expectedRevision: revision(),
    variants: [{ label: '新布景', operations: [extract('候选布景')] }] } });
  const [candidate] = planned.candidates as { id: string; sharedImpact: { sharedSceneIds: string[] } }[];
  request({ ...extract('人工独立布景'), session, expectedRevision: revision() });
  const live = editorProjectStore.getSnapshot()!;
  const confirm = (authorizeSharedImpact: boolean) => request({ name: 'rehearsal', session, action: {
    kind: 'confirm', setId: planned.setId, candidateId: candidate!.id, expectedRevision: revision(), authorizeSharedImpact,
  } });
  expect(confirm(false)).toMatchObject({ status: 'authorization-required', sharedImpact: {
    sharedSceneIds: candidate!.sharedImpact.sharedSceneIds, affectedShotIds: [],
  } });
  expect(editorProjectStore.getSnapshot()).toBe(live);
  expect(confirm(true)).toMatchObject({ status: 'confirmed', changed: true });
  expect(editorProjectStore.getSnapshot()?.project.sharedScenes?.map(scene => scene.name)).toEqual([
    '人工独立布景', '候选布景',
  ]);
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()?.project).toEqual(live.project);
});

it('rejects a stale materialized scene update when a new Shot links after rehearsal, then safely replans both', () => {
  const project = new ShotService().create(buildProject(), { name: '独立镜', durationMs: 3000 });
  const otherId = project.shots.at(-1)!.id;
  editorProjectStore.open('rehearsal-new-inheritance.pandastage', project);
  const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const snapshot = () => editorProjectStore.getSnapshot()!;
  const run = (command: unknown) => {
    const request = DesktopAutomationRendererRequestSchema.parse({
      sessionId: session.sessionId, requestId: randomUUID(), deadlineMs: Date.now() + 5000,
      appVersion: 'test', command,
    });
    const answer = executeDesktopAutomation(request, () => false);
    if (!answer.ok) throw new Error(answer.message);
    return answer.data;
  };
  const shared = (operation: unknown) => ({ name: 'c02.shared-scene', operation });
  const apply = (operation: unknown) => run({ ...shared(operation), session, expectedRevision: snapshot().revision });
  apply({ kind: 'extract', shotId: IDS.shot, name: '复用布景', layerIds: [IDS.layerBg], linkSourceShot: true });
  const scene = snapshot().project.sharedScenes![0]!;
  const memberId = scene.members[0]!.memberId;
  const operation = shared({ kind: 'update-member', sharedSceneId: scene.id, memberId, patch: { x: 340 } });
  const plan = (shotIds: string[]) => {
    const draft = run({ name: 'rehearsal', session, action: {
      kind: 'start', expectedRevision: snapshot().revision, goal: '移动已关联布景', shotIds,
      allowSharedDefinitions: true, allowSharedScenes: true, variants: [{ label: '候选位置', operations: [operation] }],
    } });
    return { setId: draft.setId, candidateId: (draft.candidates as { id: string }[])[0]!.id };
  };
  const confirm = (ids: ReturnType<typeof plan>) => run({ name: 'rehearsal', session, action: {
    kind: 'confirm', ...ids, expectedRevision: snapshot().revision, authorizeSharedImpact: true,
  } });
  const stale = plan([IDS.shot]);
  apply({ kind: 'link', shotId: otherId, sharedSceneId: scene.id });
  editorProjectStore.editProject(value => ({ ...value, name: '保留人工修改' }), 'owner');
  const linked = snapshot();
  const historyCount = editorProjectStore.history.getSnapshot().undoCount;
  expect(confirm(stale)).toMatchObject({ status: 'conflict',
    conflicts: [[{ field: 'shots' }, { id: otherId }, { field: 'sharedSceneLink' }]],
  });
  expect(snapshot()).toBe(linked);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(historyCount);

  expect(confirm(plan([IDS.shot, otherId]))).toMatchObject({ status: 'confirmed', changed: true,
    sharedImpact: { affectedShotIds: [IDS.shot, otherId] },
  });
  expect(snapshot().project.name).toBe('保留人工修改');
  expect(snapshot().project.shots.map(shot =>
    shot.layers.find(layer => layer.id === shot.sharedSceneLink?.memberLayerIds[memberId])?.x)).toEqual([340, 340]);
  expect(editorProjectStore.undo()).toBe(true);
  expect(snapshot().project).toEqual(linked.project);
});

it('requires a new shared scope when an actor gets a new Shot between rehearsal and confirmation', () => {
  const project = buildProject();
  editorProjectStore.open('actor.pandastage', project);
  const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const run = (action: unknown) => {
    const command = { name: 'rehearsal', session, action };
    const answer = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      sessionId: session.sessionId, requestId: randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test', command,
    }), () => false);
    if (!answer.ok) throw new Error(answer.message);
    return answer.data;
  };
  const start = run({ kind: 'start', goal: '共享角色', expectedRevision: editorProjectStore.getSnapshot()!.revision,
    shotIds: [IDS.shot], allowSharedDefinitions: true, variants: [{ label: 'A', operations: [
      { name: 'character.definition.edit', characterId: IDS.character, edit: { kind: 'rename', name: '受惊主角' } },
    ] }] });
  editorProjectStore.editProject(p => new ShotService().duplicate(p, IDS.shot), '新镜头');
  const live = editorProjectStore.getSnapshot()!;
  expect(run({ kind: 'confirm', setId: start.setId, candidateId: (start.candidates as { id: string }[])[0]!.id,
    expectedRevision: live.revision, authorizeSharedImpact: true })).toMatchObject({
    status: 'conflict', sharedImpact: { affectedShotIds: live.project.shots.map(s => s.id) },
  });
  expect(editorProjectStore.getSnapshot()).toBe(live);
});

it('rehearses creation and removal of a character with its voice and a new subtitle style', () => {
  const project = buildProject();
  editorProjectStore.open('definitions.pandastage', project);
  const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const run = (action: unknown) => {
    const answer = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({ sessionId: session.sessionId,
      requestId: randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test', command: { name: 'rehearsal', session, action } }), () => false);
    if (!answer.ok) throw new Error(answer.message);
    return answer.data;
  };
  const commit = (operations: unknown[]) => {
    const expectedRevision = editorProjectStore.getSnapshot()!.revision;
    const start = run({ kind: 'start', goal: '新定义', shotIds: [IDS.shot], allowSharedDefinitions: true,
      expectedRevision, variants: [{ label: '试演', operations }] });
    const candidateId = (start.candidates as { id: string }[])[0]!.id;
    const action = { kind: 'confirm', setId: start.setId, candidateId, expectedRevision };
    expect(run(action)).toMatchObject({ status: 'authorization-required' });
    expect(run({ ...action, authorizeSharedImpact: true })).toMatchObject({ changed: true });
    return editorProjectStore.getSnapshot()!.project;
  };
  const next = commit([
    { name: 'character.create', title: '新演员', assetId: IDS.assetChar2 },
    { name: 'subtitle.style.duplicate', styleId: IDS.subtitle, title: '新字幕' },
  ]);
  const characterId = next.characters.find(actor => actor.name === '新演员')!.id;
  expect(next.voiceProfiles.some(voice => voice.characterId === characterId)).toBe(true);
  const restored = commit([
    { name: 'character.definition.edit', characterId, edit: { kind: 'delete', confirm: true } },
    { name: 'subtitle.style.delete', styleId: next.subtitleStyles.find(style => style.name === '新字幕')!.id, confirm: true },
  ]);
  expect(restored).toMatchObject({ characters: project.characters, voiceProfiles: project.voiceProfiles, subtitleStyles: project.subtitleStyles });
});

it('tracks off-screen speakers and separates shared reversal from titles and independent shots', () => {
  const shots = new ShotService();
  const before = shots.create(shots.create(buildProject(), { name: '画外音', durationMs: 3000 }), { name: '独立', durationMs: 3000 });
  const [, offscreen, independent] = before.shots;
  offscreen!.dialogues.push({ id: randomUUID(), characterId: IDS.character, voiceProfileId: IDS.voiceProfile, speakerLayerId: null,
    text: '我在门外', startMs: 500, endMs: 1000, subtitleStyleId: IDS.subtitle });
  const after = structuredClone(before);
  after.characters[0]!.name = '新演员名';
  after.shots[0]!.name = '保留标题';
  after.shots[2]!.durationMs = 4000;
  const receipt = prepareDirectorReview(before, after, [independent!.id, IDS.shot], '改名和换角', { allowSharedDefinitions: true });
  expect(receipt.sharedShotIds).toEqual([IDS.shot, offscreen!.id]);
  const groups = directorReverseGroups(receipt);
  expect(groups).toContainEqual({ kind: 'title', shotId: IDS.shot });
  expect(groups).toContainEqual({ kind: 'content', shotId: independent!.id });
  const reversed = reverseDirectorReview(after, receipt, groups.filter(group => group.kind === 'shared'));
  expect(reversed.project.characters).toEqual(before.characters);
  expect(reversed.project.shots).toEqual(after.shots);
  const expanded = shots.duplicate(after, IDS.shot);
  expect(reverseDirectorReview(expanded, receipt).conflicts.length).toBeGreaterThan(0);
});
