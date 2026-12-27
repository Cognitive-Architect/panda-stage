import { buildBoneFixture, withBones } from '../helpers/boneTreeFixtures';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { LayerService, ProjectSchema, ShotService, type Project } from '../../src/domain';
import { FACE_GRAPHIC_ID, graphicFaceProject } from '../helpers/graphicFaceProject';
import { buildProject, IDS } from '../unit/domain/testProject';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { setShotCameraKey } from '../../src/domain/shot-camera';
import { resolveProductPreviewAudios } from '../../src/renderer/shell/productPreviewAudio';
import { resolveCompositionAudioClips } from '../../src/domain/composition-playback';
import { buildFormalExportAudioMixPlan } from '../../src/domain/export-audio-mix-plan';
import * as batchRanking from '../../src/renderer/shell/rehearsalBatchRanking';

it('compares five isolated variants, derives and combines edits, then commits exactly one undoable edit', () => {
  const project = buildProject();
  project.shots[0]!.layers.find(layer => layer.id === IDS.layerChar)!.depth = 0;
  editorProjectStore.open('rehearsal.pandastage', project);
  const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const initial = editorProjectStore.getSnapshot()!;
  let preview: Project | undefined;
  const run = (action: unknown) => {
    const request = DesktopAutomationRendererRequestSchema.parse({ sessionId: session.sessionId, requestId: randomUUID(),
      deadlineMs: Date.now() + 5_000, appVersion: 'test', command: { name: 'rehearsal', session, action } });
    const answer = executeDesktopAutomation(request, candidate => { preview = candidate; return true; });
    if (!answer.ok) throw new Error(answer.message);
    return answer.data;
  };
  const rename = (title: string) => ({ name: 'shot.rename', shotId: IDS.shot, title });
  const keyframe = { name: 'layer.keyframe', shotId: IDS.shot, layerId: IDS.layerChar,
    edit: { kind: 'upsert', timeMs: 500, values: { 'transform.offsetX': 400 } } };
  const start = run({ kind: 'start', expectedRevision: initial.revision, goal: '受惊', shotIds: [IDS.shot],
    variants: [
      { label: 'A', operations: [rename('A')] }, { label: 'B', operations: [keyframe] },
      { label: 'C', operations: [rename('C')] }, { label: 'D', operations: [rename('D')] },
      { label: 'E', operations: [rename('E')] },
    ] });
  const setId = start.setId as string;
  const candidates = start.candidates as Array<{ id: string; paths: unknown[][] }>;
  const [a, b, c] = candidates;
  expect(new Set(candidates.map(row => row.id)).size).toBe(5);
  expect(run({ kind: 'compare', setId, candidateIds: candidates.map(row => row.id) }).candidates).toHaveLength(5);
  expect(editorProjectStore.getSnapshot()).toBe(initial);
  expect(run({ kind: 'preview', setId, candidateId: a!.id, shotId: IDS.shot }).status).toBe('previewed');
  const firstPrepared = preview!;
  expect(run({ kind: 'preview', setId, candidateId: b!.id, shotId: IDS.shot }).status).toBe('previewed');
  const secondPrepared = preview!;
  expect(firstPrepared.assets).toBe(initial.project.assets);
  expect(secondPrepared.assets).toBe(initial.project.assets);
  expect(firstPrepared.characters).toBe(initial.project.characters);
  expect(secondPrepared.characters).toBe(initial.project.characters);
  expect(firstPrepared.animations).toBe(secondPrepared.animations);
  expect(firstPrepared.shots[0]).not.toBe(secondPrepared.shots[0]);
  expect(firstPrepared.shots[0]?.name).toBe('A');
  expect(secondPrepared.shots[0]?.name).toBe(initial.project.shots[0]?.name);
  const derived = run({ kind: 'derive', setId, candidateId: a!.id, variant: { label: 'A2', operations: [rename('A2')] } });
  expect(derived.candidate).toMatchObject({ version: 2, parentIds: [a!.id] });
  const pick = (row: typeof a) => ({ candidateId: row!.id, paths: row!.paths });
  expect(run({ kind: 'combine', setId, label: 'conflict', picks: [pick(a), pick(c)] })).toMatchObject({ status: 'conflict' });
  const combined = run({ kind: 'combine', setId, label: 'A+B', picks: [pick(a), pick(b)] }).candidate as { id: string };
  expect(run({ kind: 'preview', setId, candidateId: combined.id, shotId: IDS.shot }).status).toBe('previewed');
  expect(preview?.shots[0]?.name).toBe('A');
  expect(editorProjectStore.getSnapshot()).toBe(initial);
  editorProjectStore.editProject(value => ({ ...value, name: '无关人工精修' }), 'owner');
  const current = editorProjectStore.getSnapshot()!;
  expect(run({ kind: 'confirm', setId, candidateId: combined.id, expectedRevision: current.revision })).toMatchObject({ changed: true });
  const final = editorProjectStore.getSnapshot()!;
  expect(final.project.name).toBe('无关人工精修');
  expect(final.project.shots[0]?.name).toBe('A');
  expect(final.project.shots[0]?.layers.find(layer => layer.id === IDS.layerChar)?.shotMotion).toBeDefined();
  expect(run({ kind: 'confirm', setId, candidateId: combined.id, expectedRevision: final.revision })).toMatchObject({ changed: false, revision: final.revision });
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()?.project).toEqual(current.project);
  expect(editorProjectStore.redo()).toBe(true);
  run({ kind: 'release', setId });
});

it('extracts an unused candidate into a native preset and recipe without applying its performance', () => {
  const project = buildProject();
  project.shots[0]!.layers.find(layer => layer.id === IDS.layerChar)!.depth = 0;
  editorProjectStore.open('unselected-rehearsal.pandastage', project);
  const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const run = (action: unknown) => {
    const request = DesktopAutomationRendererRequestSchema.parse({ sessionId: session.sessionId, requestId: randomUUID(),
      deadlineMs: Date.now() + 5000, appVersion: 'test', command: { name: 'rehearsal', session, action } });
    const answer = executeDesktopAutomation(request, () => false);
    if (!answer.ok) throw new Error(answer.message);
    return answer.data;
  };
  const before = editorProjectStore.getSnapshot()!;
  const start = run({ kind: 'start', goal: '未采用退步', shotIds: [IDS.shot], expectedRevision: before.revision,
    variants: [{ label: '退一步', operations: [{ name: 'layer.keyframe', shotId: IDS.shot, layerId: IDS.layerChar,
      edit: { kind: 'upsert', timeMs: 500, values: { 'transform.offsetX': -120 } } }] }] });
  const [candidate] = start.candidates as Array<{ id: string }>;
  const extracted = run({ kind: 'extract-motion', setId: start.setId, candidateId: candidate!.id, expectedRevision: before.revision,
    shotId: IDS.shot, layerId: IDS.layerChar, startMs: 0, endMs: 500, title: '退一步' });
  const after = editorProjectStore.getSnapshot()!;
  expect(after.project.shots).toEqual(before.project.shots);
  expect(after.project.userMotionPresets?.at(-1)).toMatchObject({ id: extracted.presetId, name: '退一步' });
  expect(after.project.actionRecipes?.at(-1)).toMatchObject({ id: extracted.recipeId, steps: [{ kind: 'motion', presetId: extracted.presetId }] });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()?.project).toEqual(before.project);
});

it.each(['start', 'start-batch', 'auto-batch'] as const)('rehearses camera and audio across two Shots before confirmation (%s)', async mode => {
  const kind = mode === 'start' ? 'start' : 'start-batch';
  const authored = new ShotService().create(buildProject(), { name: '第二镜', durationMs: 3000 });
  const shotId = authored.shots.at(-1)!.id;
  const assetId = randomUUID(), clipId = randomUUID();
  const project = ProjectSchema.parse({ ...authored, assets: [...authored.assets,
    { id: assetId, name: '脚步', kind: 'audio', relativePath: 'assets/step.wav', mimeType: 'audio/wav', durationMs: 1000,
      metadata: { status: 'ready', warnings: [] } }],
    shots: authored.shots.map(shot => shot.id === IDS.shot ? { ...shot,
      audioClips: [{ id: clipId, name: '原音效', role: 'sfx', assetId, offsetMs: 0, startMs: 0, endMs: 250, volume: 0.7 }],
    } : shot) });
  editorProjectStore.open('camera-audio-rehearsal.pandastage', project);
  const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const initial = editorProjectStore.getSnapshot()!;
  let draft: Project | undefined;
  const run = (action: unknown) => {
    const request = DesktopAutomationRendererRequestSchema.parse({ sessionId: session.sessionId, requestId: randomUUID(),
      deadlineMs: Date.now() + 5_000, appVersion: 'test', command: { name: 'rehearsal', session, action } });
    return executeDesktopAutomation(request, candidate => { draft = candidate; return true; });
  };
  const planId = randomUUID();
  const plan = { kind, expectedRevision: initial.revision, goal: '推镜后加脚步', shotIds: [IDS.shot, shotId],
    variants: [{ label: '先紧后松', operations: [
      { name: 'camera.edit', shotId: IDS.shot, edit: { kind: 'mode', mode: 'manual' } },
      { name: 'camera.edit', shotId: IDS.shot, edit: { kind: 'key.set', timeMs: 500, changes: { zoom: 1.35 } } },
      { name: 'audio.edit', shotId: IDS.shot, clipId, edit: { kind: 'volume', volume: 0.3 } },
      { name: 'audio.place', shotId, assetId, role: 'sfx', startMs: 500, endMs: 900 },
    ] }] };
  let candidateId: string;
  const planned = kind === 'start-batch' ? run({ ...plan, planId, ...(mode === 'auto-batch' && { autoAdvance: true }) }) : run(plan);
  if (!planned.ok) throw new Error(planned.message);
  const setId = planned.data.setId;
  if (kind === 'start-batch') {
    expect(run({ ...plan, planId: randomUUID(), shotIds: [IDS.shot] })).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    const page = run({ kind: 'batch-status', setId });
    if (!page.ok) throw new Error(page.message);
    candidateId = (page.data.rows as Array<{ id: string }>)[0]!.id;
    if (mode === 'auto-batch') {
      expect(page.data).toMatchObject({ pending: 1, autoStatus: 'running' });
      await vi.waitFor(() => expect(run({ kind: 'batch-status', setId })).toMatchObject({
        ok: true, data: { ready: 1, failed: 0, autoStatus: 'completed', rows: [{ id: candidateId, status: 'ready', attempts: 1 }] },
      }));
    } else {
      expect(run({ kind: 'batch-advance', setId, expectedRevision: initial.revision, candidateIds: [candidateId] }))
        .toMatchObject({ ok: true, data: { ready: 1, failed: 0, rows: [{ id: candidateId, status: 'ready', attempts: 1 }] } });
    }
  } else candidateId = (planned.data.candidates as Array<{ id: string }>)[0]!.id;
  expect(run({ kind: 'preview', setId, candidateId, shotId }).ok).toBe(true);
  expect(draft?.shots[0]!.camera).toMatchObject({ mode: 'manual', keys: expect.arrayContaining([expect.objectContaining({ zoom: 1.35 })]) });
  expect(draft?.shots[0]?.audioClips[0]).toMatchObject({ id: clipId, volume: 0.3 });
  expect(initial.project.shots[0]?.audioClips[0]).toMatchObject({ id: clipId, volume: 0.7 });
  const cue = draft?.shots.at(-1)?.audioClips[0];
  if (!cue) throw new Error('Expected the candidate-only audio clip.');
  expect(cue).toMatchObject({ assetId, startMs: 500, endMs: 900 });
  expect(editorProjectStore.getSnapshot()).toBe(initial);
  const variant = { label: '让脚步晚点', operations: [{ name: 'audio.edit', shotId, clipId: cue.id, edit: { kind: 'move', startMs: 750 } }] };
  const derived = run({ kind: 'derive', setId, candidateId, variant });
  if (!derived.ok) throw new Error(derived.message);
  const derivedId = (derived.data.candidate as { id: string }).id;
  expect(run({ kind: 'confirm', setId, candidateId: derivedId, expectedRevision: initial.revision }).ok).toBe(true);
  const saved = editorProjectStore.getSnapshot()!.project;
  expect(saved.shots[0]?.audioClips[0]).toMatchObject({ id: clipId, volume: 0.3 });
  expect(saved.shots[0]!.camera).toEqual(draft?.shots[0]!.camera);
  expect(saved.shots.at(-1)!.audioClips[0]).toMatchObject({ assetId, startMs: 750, endMs: 1150 });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()?.project).toEqual(initial.project);
});

it('combines D and B through the formal command, with a shifted existing event, authored key, and partial grid collision', () => {
  const project = buildProject();
  const layer = project.shots[0]!.layers.find(row => row.id === IDS.layerChar)!;
  const eventId = randomUUID();
  project.shots[0]!.timelineEvents.push({ id: eventId, type: 'flip', layerId: layer.id, startMs: 500, endMs: 500, axis: 'horizontal', flipped: false });
  layer.shotMotion = { tracks: [{ target: { kind: 'layer', layerId: layer.id }, property: 'transform.offsetX', keys: [
    { timeMs: 0, value: 0, interpolationToNext: 'linear' },
    { timeMs: 500, value: 10, interpolationToNext: 'ease-in' },
    { timeMs: 1000, value: 20, interpolationToNext: 'linear' },
  ] }] };
  editorProjectStore.open('retimed-rehearsal.pandastage', project);
  const initial = editorProjectStore.getSnapshot()!;
  const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const run = (action: unknown) => {
    const parsed = DesktopAutomationRendererRequestSchema.parse({
      sessionId: session.sessionId, requestId: randomUUID(), deadlineMs: Date.now() + 5_000, appVersion: 'test',
      command: { name: 'rehearsal', session, action },
    });
    const answer = executeDesktopAutomation(parsed, () => false);
    if (!answer.ok) throw new Error(answer.message);
    return answer.data;
  };
  const started = run({ kind: 'start', goal: '排练定点合成', shotIds: [IDS.shot], expectedRevision: initial.revision,
    variants: [
      { label: 'D', operations: [{ name: 'shot.rename', shotId: IDS.shot, title: '合成后的镜头' }] },
      { label: 'B', operations: [
        { name: 'layer.temporal.edit', shotId: IDS.shot, layerId: layer.id, edit: { kind: 'flip.set', timeMs: 500, flipped: true } },
        { name: 'layer.keyframe', shotId: IDS.shot, layerId: layer.id,
          edit: { kind: 'upsert', timeMs: 500, values: { 'transform.offsetX': 120 } } },
      ] },
    ] });
  const [d, b] = started.candidates as Array<{ id: string; paths: unknown }>;
  const setId = started.setId;
  const pickB = { candidateId: b!.id, scope: { layerIds: [layer.id], timeRange: { startMs: 450, endMs: 650 } } };
  const pickD = { candidateId: d!.id, paths: d!.paths };
  const conflict = run({ kind: 'combine', setId, label: '碰撞', picks: [pickD, { ...pickB, retime: { offsetMs: 500 } }] });
  expect(conflict).toMatchObject({ status: 'conflict', nonConflictingCount: 2 });
  const partial = run({ kind: 'combine', setId, label: '保留无冲突项', conflictPolicy: 'skip-conflicts',
    picks: [pickD, { ...pickB, retime: { offsetMs: 500 } }] });
  expect(partial).toMatchObject({ appliedCount: 2, skippedConflicts: [expect.arrayContaining([{ timeMs: 1000 }])] });
  const compatible = run({ kind: 'combine', setId, label: 'D+B', picks: [pickD, { ...pickB, retime: { offsetMs: 250 } }] });
  const candidate = compatible.candidate as { id: string };
  expect(editorProjectStore.getSnapshot()).toBe(initial);
  expect(run({ kind: 'confirm', setId, candidateId: candidate.id, expectedRevision: initial.revision })).toMatchObject({ changed: true });
  const committed = editorProjectStore.getSnapshot()!.project;
  const shot = committed.shots[0]!;
  expect(shot.name).toBe('合成后的镜头');
  expect(shot.timelineEvents.find(row => row.id === eventId)).toMatchObject({ startMs: 750, endMs: 750, flipped: true });
  expect(shot.layers.find(row => row.id === layer.id)?.shotMotion?.tracks[0]?.keys).toEqual(expect.arrayContaining([
    expect.objectContaining({ timeMs: 500, value: 10 }), expect.objectContaining({ timeMs: 750, value: 120, interpolationToNext: 'ease-in' }),
  ]));
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()).toMatchObject({ project: initial.project });
  expect(editorProjectStore.redo()).toBe(true);
  expect(editorProjectStore.getSnapshot()).toMatchObject({ project: committed });
});

it.each([false, true])('keeps a native 500→750 move atomic under +250 retime (destination occupied: %s)', occupied => {
  const project = buildProject();
  const layer = project.shots[0]!.layers.find(row => row.id === IDS.layerChar)!;
  layer.shotMotion = { tracks: [{ target: { kind: 'layer', layerId: layer.id }, property: 'transform.offsetX', keys: [
    { timeMs: 0, value: 0, interpolationToNext: 'linear' },
    { timeMs: 500, value: 70, interpolationToNext: 'ease-in' },
    ...(occupied ? [{ timeMs: 1000, value: 99, interpolationToNext: 'linear' as const }] : []),
  ] }] };
  editorProjectStore.open('atomic-retime.pandastage', project);
  const initial = editorProjectStore.getSnapshot()!;
  const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const run = (action: unknown) => {
    const input = DesktopAutomationRendererRequestSchema.parse({ sessionId: session.sessionId, requestId: randomUUID(),
      deadlineMs: Date.now() + 5_000, appVersion: 'test', command: { name: 'rehearsal', session, action } });
    const answer = executeDesktopAutomation(input, () => false);
    if (!answer.ok) throw new Error(answer.message);
    return answer.data;
  };
  const start = run({ kind: 'start', goal: '原生关键帧移动', expectedRevision: initial.revision, shotIds: [IDS.shot],
    variants: [
      { label: '位移', operations: [{ name: 'layer.keyframe', shotId: IDS.shot, layerId: layer.id,
        edit: { kind: 'move', fromTimeMs: 500, toTimeMs: 750 } }] },
      { label: '无关改名', operations: [{ name: 'shot.rename', shotId: IDS.shot, title: '保留改名' }] },
    ] });
  const [move, other] = start.candidates as Array<{ id: string; paths: unknown }>;
  const half = run({ kind: 'combine', setId: start.setId, label: '只选中原位置', conflictPolicy: 'skip-conflicts',
    picks: [
      { candidateId: move!.id, scope: { timeRange: { startMs: 450, endMs: 650 } } },
      { candidateId: other!.id, paths: other!.paths },
    ] });
  expect(half.appliedCount).toBe(1);
  expect(half.skippedConflicts).toHaveLength(2);
  const merged = run({ kind: 'combine', setId: start.setId, label: '移动与改名', conflictPolicy: 'skip-conflicts',
    picks: [
      { candidateId: move!.id, paths: move!.paths, retime: { offsetMs: 250 } },
      { candidateId: other!.id, paths: other!.paths },
    ] });
  expect(merged.appliedCount).toBe(occupied ? 1 : 3);
  if (occupied) expect(merged.skippedConflicts).toEqual(expect.arrayContaining([
    expect.arrayContaining([{ timeMs: 500 }]), expect.arrayContaining([{ timeMs: 1000 }]),
  ]));
  const candidate = merged.candidate as { id: string; paths: Array<Array<{ timeMs?: number }>> };
  if (!occupied) {
    const destination = candidate.paths.find(path => path.some(step => step.timeMs === 1000));
    expect(destination).toBeDefined();
    const partial = run({ kind: 'combine', setId: start.setId, label: '只选合版的新位置',
      picks: [{ candidateId: candidate.id, paths: [destination] }] });
    expect(partial).toMatchObject({ status: 'conflict', conflicts: expect.arrayContaining([
      expect.arrayContaining([{ timeMs: 500 }]), expect.arrayContaining([{ timeMs: 1000 }]),
    ]) });
    expect(editorProjectStore.getSnapshot()).toBe(initial);
  }
  expect(run({ kind: 'confirm', setId: start.setId, candidateId: candidate.id, expectedRevision: initial.revision })).toMatchObject({ changed: true });
  const shot = editorProjectStore.getSnapshot()!.project.shots[0]!;
  expect(shot.name).toBe('保留改名');
  const keys = shot.layers.find(row => row.id === layer.id)?.shotMotion?.tracks[0]?.keys;
  expect(keys?.map(row => [row.timeMs, row.value])).toEqual(occupied ? [[0, 0], [500, 70], [1000, 99]] : [[0, 0], [1000, 70]]);
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()?.project).toEqual(initial.project);
});

it('reports different Graphic event IDs whose remapped intervals collide, and skips only those intervals', () => {
  const { project, layer } = new LayerService().createFromAnimation(graphicFaceProject(false), IDS.shot, {
    animationId: FACE_GRAPHIC_ID, startTimeMs: 0, position: { x: 200, y: 100 }, playback: { mode: 'loop', endBehavior: 'hold' },
  });
  editorProjectStore.open('overlap-retime.pandastage', project);
  const initial = editorProjectStore.getSnapshot()!;
  const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const run = (action: unknown) => {
    const input = DesktopAutomationRendererRequestSchema.parse({ sessionId: session.sessionId, requestId: randomUUID(),
      deadlineMs: Date.now() + 5_000, appVersion: 'test', command: { name: 'rehearsal', session, action } });
    const answer = executeDesktopAutomation(input, () => false);
    if (!answer.ok) throw new Error(answer.message);
    return answer.data;
  };
  const graphic = (timeMs: number, endMs: number) => ({ name: 'layer.temporal.edit', shotId: IDS.shot, layerId: layer.id,
    edit: { kind: 'graphic-playback.sync', animationId: FACE_GRAPHIC_ID, timeMs, endMs,
      settings: { firstFrame: 1, range: { firstFrame: 0, lastFrame: 2 }, playback: { mode: 'loop', endBehavior: 'hold' } } } });
  const start = run({ kind: 'start', goal: '排练重叠图元', expectedRevision: initial.revision, shotIds: [IDS.shot], variants: [
    { label: '第一段', operations: [graphic(250, 625)] },
    { label: '第二段', operations: [graphic(1000, 1375)] },
    { label: '无关改名', operations: [{ name: 'shot.rename', shotId: IDS.shot, title: '保留改名' }] },
  ] });
  const [a, b, other] = start.candidates as Array<{ id: string; paths: unknown }>;
  const input = { kind: 'combine', setId: start.setId, label: '重叠排练', picks: [
    { candidateId: a!.id, paths: a!.paths, retime: { offsetMs: 500 } },
    { candidateId: b!.id, paths: b!.paths, retime: { offsetMs: -125 } },
    { candidateId: other!.id, paths: other!.paths },
  ] };
  expect(run(input)).toMatchObject({ status: 'conflict', conflicts: [expect.any(Array), expect.any(Array)], nonConflictingCount: 1 });
  const merged = run({ ...input, conflictPolicy: 'skip-conflicts' });
  expect(merged).toMatchObject({ appliedCount: 1, skippedConflicts: [expect.any(Array), expect.any(Array)] });
  const candidate = merged.candidate as { id: string };
  expect(run({ kind: 'confirm', setId: start.setId, candidateId: candidate.id, expectedRevision: initial.revision })).toMatchObject({ changed: true });
  expect(editorProjectStore.getSnapshot()!.project.shots[0]).toMatchObject({ name: '保留改名', timelineEvents: [] });
});

it('previews face, bone and dialogue in one of five native variants without touching the live scene', () => {
  const fixture = buildBoneFixture();
  const boneId = randomUUID(), shotId = fixture.shotId;
  const rigged = withBones(fixture.project, fixture.characterId, [
    { id: boneId, parentBoneId: null, restLocal: { x: 0, y: 0, rotationDeg: 0 } },
  ]);
  const project = ProjectSchema.parse({ ...rigged, characters: rigged.characters.map(actor => actor.id === IDS.character ? {
    ...actor, mode: 'composite', bodyAssetId: IDS.assetChar2, bodyPlacement: { offsetX: 0, offsetY: 50, scale: 1 },
    facePlacement: { offsetX: 10, offsetY: -10, scale: 1, rotationDeg: 0, flipX: false },
  } : actor) });
  editorProjectStore.open('double-act.pandastage', project);
  const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const initial = editorProjectStore.getSnapshot()!;
  let preview: Project | undefined;
  let pausedAt: number | undefined;
  const request = (action: unknown) => ({ sessionId: session.sessionId, requestId: randomUUID(), deadlineMs: Date.now() + 5000,
    appVersion: 'test', command: { name: 'rehearsal', session, action } });
  const run = (action: unknown) => {
    const answer = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse(request(action)),
      (draft, _shot, _range, geometry) => { preview = draft; pausedAt = geometry?.startPaused ? geometry.startTimeMs : undefined; return true; });
    if (!answer.ok) throw new Error(answer.message);
    return answer.data;
  };
  const face = { name: 'character.face.keyframe', shotId, layerId: IDS.layerChar,
    edit: { kind: 'upsert', timeMs: 500, values: { 'transform.offsetX': 15 } } };
  const bone = { name: 'character.bone.keyframe', shotId, layerId: fixture.layerId, boneId,
    edit: { kind: 'upsert', timeMs: 500, values: { 'transform.rotationDeg': 20 } } };
  const dialogue = { name: 'dialogue.create', shotId, pointTimeMs: 500, text: '你瞅啥？',
    speaker: { kind: 'character', characterId: IDS.character } };
  const start = run({ kind: 'start', expectedRevision: initial.revision, goal: '对戏', shotIds: [shotId],
    variants: [[face, bone, dialogue], [face], [bone], [dialogue], [face, bone]].map((operations, i) => ({ label: String(i), operations })) });
  const candidates = start.candidates as Array<{ id: string; paths: unknown[] }>;
  const candidateId = candidates[0]!.id, setId = start.setId;
  const combine = (pick: object) => request({ kind: 'combine', setId, label: '选段', picks: [{ candidateId, ...pick }] });
  expect(DesktopAutomationRendererRequestSchema.safeParse(combine({ scope: { timeRange: { startMs: 500, endMs: 500 } } })).success).toBe(false);
  expect(DesktopAutomationRendererRequestSchema.safeParse(combine({ paths: candidates[0]!.paths, scope: { shotIds: [shotId] } })).success).toBe(false);
  run({ kind: 'preview', setId, candidateId, shotId });
  const shot = preview!.shots[0]!;
  expect(shot.dialogues[0]?.text).toBe('你瞅啥？');
  const location = { revision: initial.revision, timeMs: 500, layerIds: [],
    source: { kind: 'dialogue', id: shot.dialogues[0]!.id } };
  expect(run({ kind: 'preview', setId, candidateId, shotId, auditLocation: location }))
    .toMatchObject({ status: 'previewed', candidateId, auditLocation: location });
  expect(pausedAt).toBe(500);
  expect(preview!.shots[0]!.dialogues[0]!.id).toBe(location.source.id);
  expect(initial.project.shots[0]!.dialogues).toEqual([]);
  expect(() => run({ kind: 'preview', setId, candidateId: candidates[1]!.id, shotId, auditLocation: location }))
    .toThrow(/没有相同的帧或对象/);
  expect(() => run({ kind: 'preview', setId, candidateId, shotId, auditLocation: { ...location, revision: 77 } })).toThrow(/版本已变化/);
  // Face keys store an offset from the authored 10px rest placement.
  for (const [layerId, value] of [[IDS.layerChar, 5], [fixture.layerId, 20]] as const) {
    const motion = shot.layers.find(layer => layer.id === layerId)!.shotMotion;
    expect(motion?.tracks.flatMap(track => track.keys)).toContainEqual(expect.objectContaining({ timeMs: 500, value }));
  }
  run({ kind: 'preview', setId, candidateId: candidates[1]!.id, shotId });
  expect(preview!.shots[0]!.dialogues).toEqual([]);
  expect(editorProjectStore.getSnapshot()).toBe(initial);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
});

it('combines on the live edit without claiming already-adopted choices and identifies a later hand edit', () => {
  const project = buildProject();
  project.shots[0]!.layers.find(layer => layer.id === IDS.layerChar)!.depth = 0;
  editorProjectStore.open('fit-live-rehearsal.pandastage', project);
  const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const initial = editorProjectStore.getSnapshot()!;
  let preview: Project | undefined;
  const run = (action: unknown, prepareRehearsalConfirmation?: true) => {
    const request = DesktopAutomationRendererRequestSchema.parse({ sessionId: session.sessionId, requestId: randomUUID(),
      deadlineMs: Date.now() + 5_000, appVersion: 'test', command: { name: 'rehearsal', session, action },
      ...(prepareRehearsalConfirmation ? { prepareRehearsalConfirmation } : {}) });
    const answer = executeDesktopAutomation(request, projection => { preview = projection; return true; });
    if (!answer.ok) throw new Error(answer.message);
    return answer.data;
  };
  const title = (value: string) => ({ name: 'shot.rename', shotId: IDS.shot, title: value });
  const key = (timeMs: number, value: number) => ({ name: 'layer.keyframe', shotId: IDS.shot, layerId: IDS.layerChar,
    edit: { kind: 'upsert', timeMs, values: { 'transform.offsetX': value } } });
  const state = run({ kind: 'start', expectedRevision: initial.revision, goal: '留下已有镜头工作', shotIds: [IDS.shot],
    variants: [
      { label: 'A', operations: [title('同一标题')] }, { label: 'B', operations: [key(500, 400)] },
      { label: 'C', operations: [title('冲突标题')] }, { label: 'D', operations: [key(750, 30)] },
      { label: 'E', operations: [{ name: 'camera.edit', shotId: IDS.shot, edit: { kind: 'mode', mode: 'manual' } }] },
    ] });
  const setId = state.setId;
  type Candidate = { id: string; version: number; paths: unknown[][] };
  const [a, b, c, , e] = state.candidates as Candidate[];
  const author = new ShotService();
  editorProjectStore.editProject(current => ({
    ...author.rename(current, IDS.shot, '同一标题'),
    name: '保留后来手修',
  }), 'later');
  const current = editorProjectStore.getSnapshot()!;
  const candidateId = c!.id;
  const compared = run({ kind: 'compare', setId, candidateIds: [candidateId], includeValues: true });
  expect(compared.candidates).toMatchObject([{ details: [{ before: project.shots[0]!.name,
    current: '同一标题', after: '冲突标题', targetPresent: true }] }]);
  const pick = (row: Candidate) => ({ candidateId: row.id, paths: row.paths });
  expect(run({ kind: 'combine', setId, label: '冲突组', picks: [pick(c!), pick(b!)] }))
    .toMatchObject({ status: 'conflict', currentConflicts: [{ before: project.shots[0]!.name, current: '同一标题', after: '冲突标题' }] });
  const merge = run({ kind: 'combine', setId, label: '第六版', conflictPolicy: 'skip-conflicts', picks: [pick(a!), pick(b!), pick(e!)] });
  const combined = merge.candidate as Candidate;
  const expected = [b!.id, e!.id];
  expect(run({ kind: 'preview', setId, candidateId: combined.id, shotId: IDS.shot })).toMatchObject({ status: 'previewed' });
  expect(preview).toMatchObject({ name: '保留后来手修', shots: [{ name: '同一标题', camera: { mode: 'manual' } }] });
  expect(editorProjectStore.getSnapshot()).toBe(current);
  const confirm = { kind: 'confirm', setId, candidateId: combined.id, expectedRevision: current.revision };
  const prepared = run(confirm, true);
  const changes = (prepared.retainedDraft as { changes: Array<{ sources?: Array<{ candidateId: string }> }> }).changes;
  expect(new Set(changes.flatMap(change => (change.sources ?? []).map(source => source.candidateId)))).toEqual(new Set(expected));
  expect(editorProjectStore.getSnapshot()).toBe(current);
  expect(run(confirm)).toMatchObject({ changed: true, directorReceipt: { title: '第六版',
    changes: expect.arrayContaining(expected.map(id => expect.objectContaining({
      sources: expect.arrayContaining([expect.objectContaining({ candidateId: id, candidateVersion: 1 })]),
    }))) } });
  expect(editorProjectStore.getSnapshot()!.project.shots[0]!.name).toBe('同一标题');
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()!.project).toEqual(current.project);
});

it('attributes only the picked members of a shared collection rebased across unrelated live additions', () => {
  const project = buildProject();
  editorProjectStore.open('shared-picks.pandastage', project);
  const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const run = (action: unknown) => {
    const request = DesktopAutomationRendererRequestSchema.parse({ sessionId: session.sessionId, requestId: randomUUID(),
      deadlineMs: Date.now() + 5_000, appVersion: 'test', command: { name: 'rehearsal', session, action } });
    const reply = executeDesktopAutomation(request, () => true);
    if (!reply.ok) throw new Error(reply.message);
    return reply.data;
  };
  const start = run({ kind: 'start', expectedRevision: 0, goal: '沿用两个独立字幕样式', shotIds: [IDS.shot],
    allowSharedDefinitions: true, variants: [{ label: '候选 A',
      operations: [{ name: 'subtitle.style.duplicate', styleId: IDS.subtitle, title: '样式 A' }] }] });
  const [a] = start.candidates as Array<{ id: string; paths: unknown[][] }>;
  const styleB = { ...project.subtitleStyles[0]!, id: randomUUID(), name: '样式 B' };
  editorProjectStore.editProject(current => ({ ...current, subtitleStyles: [...current.subtitleStyles, styleB] }));
  const merged = run({ kind: 'combine', setId: start.setId, label: '拼合新增样式',
    picks: [{ candidateId: a!.id, paths: a!.paths }] });
  const confirmed = run({ kind: 'confirm', setId: start.setId, candidateId: (merged.candidate as { id: string }).id,
    expectedRevision: editorProjectStore.getSnapshot()!.revision, authorizeSharedImpact: true });
  expect(confirmed).toMatchObject({ status: 'confirmed', changed: true, directorReceipt: { changes: [
    { before: expect.arrayContaining([styleB]), after: expect.arrayContaining([styleB, expect.objectContaining({ name: '样式 A' })]),
      sources: [{ candidateId: a!.id, candidateVersion: 1, label: '候选 A', path: [{ field: 'subtitleStyles' }] }] },
  ] } });
  expect(editorProjectStore.getSnapshot()!.project.subtitleStyles).toEqual(expect.arrayContaining([styleB]));
});

it('auditions the two-frame landing follow before commit, refuses a stale lock, and restores the same clip on undo', () => {
  const base = buildProject();
  base.shots[0]!.layers.find(layer => layer.id === IDS.layerChar)!.depth = 0;
  const audioId = randomUUID(), spareAudioId = randomUUID(), clipId = randomUUID();
  const source = { id: audioId, name: '木面轻步', sha256: 'a'.repeat(64), kind: 'audio' as const, relativePath: 'step.wav', durationMs: 400,
    mimeType: 'audio/wav' as const, metadata: { status: 'ready' as const, warnings: [] } };
  const start = frameTimeMs(12) + 17;
  const fixture = ProjectSchema.parse({ ...base, assets: [...base.assets, source,
    { ...source, id: spareAudioId, name: '地砖重步', sha256: 'b'.repeat(64), relativePath: 'tile.wav' }],
    shots: base.shots.map(shot => ({ ...shot,
      audioClips: [{ id: clipId, name: '右脚', role: 'sfx', assetId: audioId,
        offsetMs: 10, startMs: start, endMs: start + 100, volume: 0.7 }],
    })) });
  editorProjectStore.open('footstep-rehearsal.pandastage', fixture);
  const session = { sessionId: randomUUID(), projectId: fixture.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  let draft: Project | undefined;
  const snap = () => editorProjectStore.getSnapshot()!;
  const run = (command: unknown) => {
    const request = DesktopAutomationRendererRequestSchema.parse({ sessionId: session.sessionId, requestId: randomUUID(),
      deadlineMs: Date.now() + 5000, appVersion: 'test', command: { session, ...(command as object) } });
    const answer = executeDesktopAutomation(request, project => { draft = project; return true; });
    if (!answer.ok) throw Error(answer.message);
    return answer.data;
  };
  const change = (name: string, args: object) => run({ name, shotId: IDS.shot, expectedRevision: snap().revision, ...args });
  const edit = { layerId: IDS.layerChar, side: 'right', occurrence: 2, phase: 'landing', origin: 'manual',
    source: { version: '脚步样例', fps: 24, frame: 12 }, frame: 12, range: { first: 10, last: 20 } };
  const marker = change('effects.marker.foot-contact', { edit }).marker as { id: string };
  const cue = change('effects.bind', { driver: { kind: 'marker', id: marker.id }, title: '脚步', audioClipIds: [clipId] }).cue as { id: string };
  const action = (fields: object) => run({ name: 'rehearsal', action: fields });
  const plan = () => {
    const planned = action({ kind: 'start', expectedRevision: snap().revision, shotIds: [IDS.shot], goal: '原位试听',
      variants: [{ label: '改腿不改落地', operations: [{ name: 'layer.keyframe', shotId: IDS.shot, layerId: IDS.layerChar,
        edit: { kind: 'upsert', timeMs: 250, values: { 'transform.offsetY': 10 } } }] },
      { label: '落地延后两帧', operations: [{ name: 'effects.marker.foot-contact', shotId: IDS.shot,
        edit: { ...edit, markerId: marker.id, frame: 14 } }] }],
    });
    return { setId: planned.setId as string, candidates: planned.candidates as { id: string }[] };
  };
  const before = snap();
  const first = plan();
  expect(first.candidates[0]).not.toHaveProperty('linkedSoundChanges');
  const address = (entry: typeof first, index = 1) => ({ setId: entry.setId, candidateId: entry.candidates[index]!.id });
  action({ kind: 'preview', ...address(first, 0), shotId: IDS.shot });
  expect(draft!.shots[0]!.audioClips[0]!.startMs).toBe(start);
  const shifted = frameTimeMs(14) + 17;
  const landing = first.candidates[1] as { id: string; paths: Array<Array<{ field?: string }>> };
  const markPath = landing.paths.find(path => path[2]?.field === 'timelineMarkers')!;
  const stamp = landing.paths.find(path => path[2]?.field === 'effectCues')!;
  expect(action({ kind: 'combine', setId: first.setId, label: '不能只带联动戳',
    picks: [{ candidateId: landing.id, paths: [markPath, stamp] }] })).toMatchObject({ status: 'conflict' });
  expect(action({ kind: 'combine', setId: first.setId, label: '落脚重新计算声音',
    picks: [{ candidateId: landing.id, paths: [markPath] }] }).candidate).toMatchObject({
      linkedSoundChanges: [{ clipId, beforeMs: start, afterMs: shifted }],
    });
  expect(first.candidates[1]).toMatchObject({ linkedSoundChanges: [{ clipId, beforeMs: start, afterMs: shifted }] });
  const derived = action({ kind: 'derive', ...address(first), variant: { label: '补一个标题',
    operations: [{ name: 'shot.rename', shotId: IDS.shot, title: '带脚步试听' }] } }).candidate as { id: string; paths: unknown[][] };
  expect(derived).toMatchObject({ directEdits: expect.arrayContaining([{ label: '镜头标题', shotId: IDS.shot }]),
    linkedSoundChanges: [{ clipId, beforeMs: start, afterMs: shifted }] });
  const combined = action({ kind: 'combine', setId: first.setId, label: '保留原联动',
    picks: [{ candidateId: derived.id, paths: derived.paths }] }).candidate;
  expect(combined).toMatchObject({ linkedSoundChanges: [{ clipId, beforeMs: start, afterMs: shifted }] });
  const explicit = action({ kind: 'derive', setId: first.setId, candidateId: derived.id, variant: { label: '声音单独再偏移',
    operations: [{ name: 'audio.edit', shotId: IDS.shot, clipId, edit: { kind: 'move', startMs: shifted + 10 } }] } }).candidate;
  expect(explicit).toMatchObject({ linkedSoundChanges: [],
    directEdits: expect.arrayContaining([{ clipId, label: '右脚', beforeMs: start, afterMs: shifted + 10, shotId: IDS.shot }]) });
  action({ kind: 'preview', ...address(first), shotId: IDS.shot });
  const audible = (project: Project, time: number) => resolveProductPreviewAudios(project, project.shots[0]!, time);
  expect(audible(draft!, shifted - 1)).toEqual([]);
  expect(audible(draft!, shifted)[0]?.clip).toMatchObject({ id: clipId, startMs: shifted, offsetMs: 10 });
  action({ kind: 'release', setId: first.setId });
  expect(snap()).toBe(before);

  const stale = plan();
  change('effects.audio.timing', { cueId: cue.id, clipId, mode: 'lock' });
  expect(action({ kind: 'confirm', ...address(stale), expectedRevision: snap().revision })).toMatchObject({ status: 'conflict' });
  expect(snap().project.shots[0]!.audioClips[0]!.startMs).toBe(start);
  change('effects.audio.timing', { cueId: cue.id, clipId, mode: 'follow' });
  const clean = plan();
  expect(action({ kind: 'confirm', ...address(clean), expectedRevision: snap().revision })).toMatchObject({ status: 'confirmed',
    linkedSoundChanges: [{ clipId, beforeMs: start, afterMs: shifted }] });
  const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(snap().project)));
  const shot = saved.shots[0]!;
  const exportPlan = buildFormalExportAudioMixPlan(shot.durationMs, resolveCompositionAudioClips(saved, shot).map(clip => ({
    clipId: clip.id, assetId: clip.assetId, sourcePath: 'step.wav', role: clip.role,
    startMs: clip.startMs, endMs: clip.endMs, offsetMs: clip.offsetMs, volume: clip.volume,
  })));
  expect(exportPlan.clips).toMatchObject([{ clipId, startMs: shifted, endMs: shifted + 100, sourceOffsetMs: 10 }]);
  expect(audible(saved, shifted)[0]?.clip).toMatchObject({ id: clipId, startMs: exportPlan.clips[0]!.startMs });
  expect(editorProjectStore.undo()).toBe(true);
  expect(snap().project.shots[0]!.audioClips[0]!.startMs).toBe(start);
  expect(snap().project.shots[0]!.timelineMarkers?.[0]?.timeMs).toBe(frameTimeMs(12));

  change('audio.edit', { clipId, edit: { kind: 'mute', muted: true } });
  change('audio.edit', { clipId, edit: { kind: 'replace-source', assetId: spareAudioId } });
  expect(audible(snap().project, start)[0]?.clip).toMatchObject({ assetId: spareAudioId, volume: 0 });
  change('audio.edit', { clipId, edit: { kind: 'mute', muted: false } });
  expect(audible(snap().project, start)[0]?.clip).toMatchObject({ assetId: spareAudioId, volume: 0.7 });
  expect(snap().project.shots[0]!.effectCues?.[0]?.audioClipIds).toEqual([clipId]);
});

it('previews a moved cue with one following sound and one locked sound, then commits once', () => {
  const base = buildProject();
  const assetId = randomUUID(), followId = randomUUID(), fixedId = randomUUID(), markerId = randomUUID(), cueId = randomUUID();
  const audio = { id: assetId, name: '音效', kind: 'audio', relativePath: 'assets/cue.wav', mimeType: 'audio/wav',
    durationMs: 1000, metadata: { status: 'ready', warnings: [] } };
  const project = ProjectSchema.parse({ ...base, assets: [...base.assets, audio], shots: base.shots.map(shot => ({
    ...shot,
    timelineMarkers: [{ id: markerId, name: '接住', timeMs: 500 }],
    effectCues: [{ id: cueId, name: '接住', driver: { kind: 'marker', id: markerId }, lastDriverMs: 500,
      layerIds: [], eventIds: [], audioClipIds: [followId, fixedId] }],
    audioClips: [followId, fixedId].map(id => ({ id, assetId, name: id === followId ? '接住' : '巴掌',
      role: 'sfx', startMs: 515, endMs: 615, offsetMs: 0, volume: 1 })),
  })) });
  editorProjectStore.open('flash-cue-rehearsal.pandastage', project);
  const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const initial = editorProjectStore.getSnapshot()!;
  let shown: Project | undefined;
  const run = (action: unknown) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    sessionId: session.sessionId, requestId: randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test',
    command: { name: 'rehearsal', session, action },
  }), candidate => { shown = candidate; return true; });
  const move = { name: 'effects.marker.set', shotId: IDS.shot, markerId, title: '接住', timeMs: 750 };
  const lock = { name: 'effects.audio.timing', shotId: IDS.shot, cueId, clipId: fixedId, mode: 'lock' };
  const start = { kind: 'start', expectedRevision: initial.revision, shotIds: [IDS.shot], goal: '只移接住，巴掌不动' };
  expect(run({ ...start, variants: [{ label: '越界', operations: [{ ...move, timeMs: project.shots[0]!.durationMs + 1 }, lock] }] }))
    .toMatchObject({ ok: false });
  const handEdit = { name: 'audio.edit', shotId: IDS.shot, clipId: fixedId, edit: { kind: 'move', startMs: 575 } };
  const plan = run({ ...start, variants: [
    { label: '巴掌不动', operations: [lock, move] }, { label: '单独手挪巴掌', operations: [lock, move, handEdit] },
  ] });
  if (!plan.ok) throw new Error(plan.message);
  const { setId } = plan.data;
  const [row, handMoved] = plan.data.candidates as { id: string }[];
  expect(handMoved).not.toHaveProperty('fixedSoundTimings');
  expect(handMoved).toMatchObject({ directEdits: expect.arrayContaining([{ label: '巴掌', shotId: IDS.shot,
    clipId: fixedId, beforeMs: 515, afterMs: 575 }]) });
  expect(row).toMatchObject({ linkedSoundChanges: [{ clipId: followId, beforeMs: 515, afterMs: 765 }],
    fixedSoundTimings: [{ shotId: IDS.shot, cueId, clipId: fixedId, label: '巴掌', atMs: 515 }] });
  const address = { setId, candidateId: row!.id };
  expect(run({ kind: 'preview', ...address, shotId: IDS.shot }).ok).toBe(true);
  const audioAt = (scene: Project) => scene.shots[0]!.audioClips.map(clip => [clip.id, clip.startMs]);
  expect(audioAt(shown!)).toEqual([[followId, 765], [fixedId, 515]]);
  expect(editorProjectStore.getSnapshot()).toBe(initial);
  expect(run({ kind: 'confirm', ...address, expectedRevision: initial.revision })).toMatchObject({ ok: true, data: {
    changed: true, fixedSoundTimings: [{ shotId: IDS.shot, cueId, clipId: fixedId, atMs: 515 }],
  } });
  const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(editorProjectStore.getSnapshot()!.project)));
  expect(audioAt(saved)).toEqual([[followId, 765], [fixedId, 515]]);
  expect(saved.shots[0]!.effectCues?.[0]).toMatchObject({ id: cueId, lastDriverMs: 750, lockedAudioClipIds: [fixedId] });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()!.project).toEqual(initial.project);
  run({ kind: 'release', setId });
});

it('rehearses an explicitly bound camera move and prop handoff without claiming unrelated keys', () => {
  const markerId = randomUUID(), at = frameTimeMs(12), shifted = frameTimeMs(14);
  const base = buildProject();
  base.shots[0]!.layers.find(layer => layer.id === IDS.layerChar)!.depth = 0;
  base.shots[0]!.timelineMarkers = [{ id: markerId, name: '接住', timeMs: at }];
  const withParent = new LayerService().setParentKey(base, IDS.shot, IDS.layerAsset, at, IDS.layerChar);
  const project = setShotCameraKey(setShotCameraKey(withParent, IDS.shot, 0, { zoom: 1 }), IDS.shot, at, { zoom: 1.4 });
  editorProjectStore.open('flash-cue-compose.pandastage', project);
  const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const initial = editorProjectStore.getSnapshot()!;
  let shown: Project | undefined;
  const run = (command: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    sessionId: session.sessionId, requestId: randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test',
    command: { session, ...command },
  }), candidate => { shown = candidate; return true; });
  const rehearse = (action: object) => run({ name: 'rehearsal', action });
  const binding = { name: 'effects.bind', shotId: IDS.shot, title: '手接道具同时推镜', driver: { kind: 'marker', id: markerId },
    cameraKeyTimes: [at], parentKeys: [{ layerId: IDS.layerAsset, timeMs: at }] };
  expect(run({ ...binding, cameraKeyTimes: [0], expectedRevision: initial.revision })).toMatchObject({ ok: false });
  expect(editorProjectStore.getSnapshot()).toBe(initial);
  expect(run({ ...binding, expectedRevision: initial.revision })).toMatchObject({ ok: true, data: { cue: {
    cameraKeyTimes: [at], parentKeys: binding.parentKeys,
  } } });
  const saved = editorProjectStore.getSnapshot()!;
  expect(run({ ...binding, expectedRevision: initial.revision })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
  expect(run({ ...binding, expectedRevision: saved.revision })).toMatchObject({ ok: false });
  expect(editorProjectStore.getSnapshot()).toBe(saved);
  const move = { name: 'effects.marker.set', shotId: IDS.shot, markerId, title: '接住', timeMs: shifted };
  const trial = rehearse({ kind: 'start', expectedRevision: saved.revision, shotIds: [IDS.shot], goal: '联动已编辑的交接和运镜',
    variants: [{ label: '接住推镜', operations: [move] }] });
  if (!trial.ok) throw new Error(trial.message);
  const { setId } = trial.data;
  const [row] = trial.data.candidates as { id: string }[];
  const address = { setId, candidateId: row!.id };
  expect(rehearse({ kind: 'preview', ...address, shotId: IDS.shot }).ok).toBe(true);
  expect(shown?.shots[0]?.effectCues?.[0]).toMatchObject({ cameraKeyTimes: [shifted],
    parentKeys: [{ layerId: IDS.layerAsset, timeMs: shifted }] });
  expect(editorProjectStore.getSnapshot()).toBe(saved);
  expect(rehearse({ kind: 'confirm', ...address, expectedRevision: saved.revision })).toMatchObject({ ok: true, data: { changed: true } });
  const shot = editorProjectStore.getSnapshot()!.project.shots[0]!;
  expect(shot.camera?.keys.map(key => [key.timeMs, key.zoom])).toEqual([[0, 1], [shifted, 1.4]]);
  expect(shot.layers.find(layer => layer.id === IDS.layerAsset)?.parentKeys).toMatchObject([{ timeMs: shifted, parentLayerId: IDS.layerChar }]);
  expect(shot.effectCues?.[0]).toMatchObject({ cameraKeyTimes: [shifted],
    parentKeys: [{ layerId: IDS.layerAsset, timeMs: shifted }] });
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()!.project).toEqual(saved.project);
  rehearse({ kind: 'release', setId });
});

it('prepares 100 ordinary-image variations in one bounded set and resolves only requested rows', () => {
  const project = buildProject();
  const secondLayerId = randomUUID();
  const shot = project.shots[0]!;
  const foreground = shot.layers.find(layer => layer.id === IDS.layerAsset)!;
  shot.layers.push({ ...foreground, id: secondLayerId, name: '第二张图', zIndex: shot.layers.length });
  editorProjectStore.open('flash-batch.pandastage', project);
  const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const initial = editorProjectStore.getSnapshot()!;
  let preview: Project | undefined;
  const run = (action: unknown) => {
    const request = DesktopAutomationRendererRequestSchema.parse({ sessionId: session.sessionId, requestId: randomUUID(),
      deadlineMs: Date.now() + 5000, appVersion: 'test', command: { name: 'rehearsal', session, action } });
    return executeDesktopAutomation(request, candidate => { preview = candidate; return true; });
  };
  const data = (reply: ReturnType<typeof run>) => {
    if (!reply.ok) throw new Error(reply.message);
    return reply.data;
  };
  const planId = randomUUID(), expectedRevision = initial.revision;
  const variants = Array.from({ length: 100 }, (_, i) => ({ label: '幅度 ' + (i + 1), operations: [{
    name: 'layer.keyframe', shotId: IDS.shot, layerId: i === 1 ? randomUUID() : i === 98 ? secondLayerId : IDS.layerAsset,
    edit: { kind: 'upsert', timeMs: 500, values: { [i === 98 ? 'transform.rotationDeg' : 'transform.offsetX']: i + 1 } },
  }] }));
  const begin = { kind: 'start-batch', planId, expectedRevision, goal: '同一张图试 100 种幅度', shotIds: [IDS.shot], variants };
  expect(data(run(begin))).toMatchObject({ setId: planId, total: 100, ready: 0, failed: 0, pending: 100 });
  expect(data(run(begin))).toMatchObject({ setId: planId, total: 100, ready: 0 });
  expect(run({ ...begin, goal: '这个计划号不能换意图' })).toMatchObject({ ok: false });
  const head = data(run({ kind: 'batch-status', setId: planId, offset: 0, limit: 2 }));
  const tail = data(run({ kind: 'batch-status', setId: planId, offset: 99, limit: 2 }));
  const [first, broken] = head.rows as { id: string }[];
  const [last] = tail.rows as { id: string }[];
  const work = { kind: 'batch-advance', setId: planId, expectedRevision, candidateIds: [first!.id, broken!.id, last!.id] };
  const prepared = data(run(work));
  expect(prepared).toMatchObject({ total: 100, ready: 2, failed: 1, pending: 97,
    rows: [{ id: first!.id, status: 'ready', attempts: 1 }, { id: broken!.id, status: 'failed', attempts: 1 },
      { id: last!.id, status: 'ready', attempts: 1 }] });
  expect(data(run(work))).toEqual(prepared);
  const fresh = (data(run({ kind: 'batch-status', setId: planId, offset: 2, limit: 1 })).rows as { id: string }[])[0]!;
  expect(data(run({ ...work, candidateIds: [broken!.id, fresh.id], retryFailed: true }))).toMatchObject({
    ready: 2, failed: 1, rows: [{ id: broken!.id, status: 'failed', attempts: 2 }, { id: fresh.id, status: 'pending', attempts: 0 }],
  });
  expect(run({ kind: 'batch-advance', setId: planId, expectedRevision: expectedRevision + 1,
    candidateIds: [last!.id] })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
  expect(run({ kind: 'preview', setId: planId, candidateId: last!.id, shotId: IDS.shot }).ok).toBe(true);
  expect(preview?.shots[0]?.layers.find(layer => layer.id === IDS.layerAsset)?.shotMotion?.tracks[0]?.keys)
    .toEqual(expect.arrayContaining([expect.objectContaining({ timeMs: 500, value: 100 })]));
  expect(editorProjectStore.getSnapshot()).toBe(initial);
  const pending: { id: string }[] = [];
  let acrossBatchesId: string | undefined;
  for (let offset = 0; offset < 100; offset += 16) {
    const page = data(run({ kind: 'batch-status', setId: planId, offset, limit: 16 }));
    const rows = page.rows as { id: string; status: string; label: string }[];
    pending.push(...rows.filter(row => row.status === 'pending'));
    acrossBatchesId ??= rows.find(row => row.label === '幅度 99')?.id;
  }
  expect(pending).toHaveLength(97);
  for (let i = 0; i < pending.length; i += 8) {
    data(run({ kind: 'batch-advance', setId: planId, expectedRevision, candidateIds: pending.slice(i, i + 8).map(row => row.id) }));
  }
  expect(data(run({ kind: 'batch-status', setId: planId }))).toMatchObject({ ready: 99, failed: 1, pending: 0 });
  const compared = data(run({ kind: 'compare', setId: planId, candidateIds: [acrossBatchesId, last!.id], includeValues: true }));
  const picks = (compared.candidates as { id: string; paths: unknown[][] }[]).map(row => ({ candidateId: row.id, paths: row.paths }));
  const combined = data(run({ kind: 'combine', setId: planId, label: '合版', picks })).candidate as { id: string };
  expect(run({ kind: 'preview', setId: planId, candidateId: combined.id, shotId: IDS.shot }).ok).toBe(true);
  expect(preview?.shots[0]?.layers.find(layer => layer.id === IDS.layerAsset)?.shotMotion?.tracks[0]?.property).toBe('transform.offsetX');
  expect(preview?.shots[0]?.layers.find(layer => layer.id === secondLayerId)?.shotMotion?.tracks[0]?.property).toBe('transform.rotationDeg');
  expect(editorProjectStore.getSnapshot()).toBe(initial);
  expect(run({ kind: 'confirm', setId: planId, candidateId: combined.id, expectedRevision }).ok).toBe(true);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()?.project).toEqual(initial.project);
  run({ kind: 'release', setId: planId });
});

it('shortlists prepared batch directions without rendering, repeating an exact edit or discarding other rows', () => {
  const project = buildProject();
  editorProjectStore.open('flash-batch-shortlist.pandastage', project);
  const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const initial = editorProjectStore.getSnapshot()!;
  const run = (action: unknown) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    sessionId: session.sessionId, requestId: randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test',
    command: { name: 'rehearsal', session, action },
  }), () => { throw new Error('Shortlisting must not render.'); });
  const setId = randomUUID(), expectedRevision = initial.revision;
  const variant = (label: string, direction: string | undefined, value: number, layerId: string = IDS.layerAsset) => ({ label, direction, operations: [{
    name: 'layer.keyframe', shotId: IDS.shot, layerId,
    edit: { kind: 'upsert', timeMs: 500, values: { 'transform.offsetX': value } },
  }] });
  expect(run({ kind: 'start-batch', planId: setId, expectedRevision, goal: '五种表演方向', shotIds: [IDS.shot],
    variants: [variant('未标方向', undefined, 5), variant('横向重复未标', undefined, 10), variant('横一', '横移', 10), variant('换名不换戏', '另名', 10), variant('横二', '横移', 20),
      variant('纵向节奏', '停顿', 30), variant('无法准备', '失败版', 40, randomUUID()), variant('未准备', '待生成', 50)] }))
    .toMatchObject({ ok: true, data: { pending: 8 } });
  const page = run({ kind: 'batch-status', setId });
  if (!page.ok) throw new Error(page.message);
  const [untagged, untaggedDuplicate, first, duplicate, alternate, pause, failed] = (page.data.rows as { id: string }[]).map(row => row.id);
  expect(run({ kind: 'batch-advance', setId, expectedRevision, candidateIds: [untagged, untaggedDuplicate, first, duplicate, alternate, pause, failed] }))
    .toMatchObject({ ok: true, data: { ready: 6, failed: 1, pending: 1 } });
  const select = { kind: 'batch-shortlist', setId, preferredDirections: ['停顿'] };
  expect(run({ ...select, limit: 2 })).toMatchObject({ ok: true, data: {
    basis: 'declared-direction-and-exact-native-delta', ready: 6, duplicates: 2, failed: 1, pending: 1,
    recommendations: [
      { id: pause, direction: '停顿', reason: 'preferred-direction' }, { id: first, direction: '横移', reason: 'distinct-direction' },
    ],
  } });
  expect(run({ ...select, limit: 4 })).toMatchObject({ ok: true, data: {
    recommendations: [{ id: pause }, { id: first }, { id: alternate, reason: 'remaining-unique' }, { id: untagged, reason: 'remaining-unique' }],
  } });
  expect(run({ kind: 'batch-status', setId })).toMatchObject({ ok: true, data: { ready: 6, failed: 1, pending: 1 } });
  expect(editorProjectStore.getSnapshot()).toBe(initial);
  run({ kind: 'release', setId });
});

it('screens every prepared batch beyond twelve and does not rename near-identical measurements into missing directions', () => {
  const project = buildProject();
  editorProjectStore.open('flash-whole-batch.pandastage', project);
  const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const initial = editorProjectStore.getSnapshot()!, expectedRevision = initial.revision, setId = randomUUID();
  const run = (action: unknown) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    sessionId: session.sessionId, requestId: randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test',
    command: { name: 'rehearsal', session, action },
  }), () => { throw new Error('Geometry shortlist must never render.'); });
  const variant = (direction: string, x: number, layerId: string = IDS.layerAsset) => ({ label: direction + x, direction, operations: [{
    name: 'layer.keyframe', shotId: IDS.shot, layerId,
    edit: { kind: 'upsert', timeMs: 500, values: { 'transform.offsetX': x } },
  }] });
  const variants = [
    ...Array.from({ length: 12 }, (_, index) => variant(index === 1 ? '仅改名近似' : '同方向', 10 + index)),
    variant('方向二', 50), variant('方向三', 90), variant('方向四', 130), variant('方向五', 170),
    variant('完全重复', 10), variant('生成失败', 200, randomUUID()), variant('尚待生成', 220),
  ];
  expect(run({ kind: 'start-batch', planId: setId, expectedRevision, goal: '跨批五方向', shotIds: [IDS.shot], variants }))
    .toMatchObject({ ok: true, data: { pending: 19 } });
  const page = run({ kind: 'batch-status', setId });
  if (!page.ok) throw Error(page.message);
  const ids = (page.data.rows as { id: string }[]).map(row => row.id);
  for (let offset = 0; offset < 18; offset += 8)
    expect(run({ kind: 'batch-advance', setId, expectedRevision, candidateIds: ids.slice(offset, Math.min(18, offset + 8)) })).toMatchObject({ ok: true });
  const ranking = { allPrepared: true, geometry: { shotId: IDS.shot, layerId: IDS.layerAsset, frameIndex: 12,
    target: { x: 500, y: 600 }, scalePx: 10, weight: 1 }, diversity: { minimumDistancePx: 25 } };
  const action = { kind: 'batch-shortlist', setId, ranking };
  const observed = vi.spyOn(batchRanking, 'measureRehearsalBatchCandidate');
  try {
    expect(run({ ...action, ranking: { ...ranking, maxNewMeasurements: 3 } })).toMatchObject({ ok: true, data: {
      ranking: { candidatesMeasured: 3, measurement: { status: 'paused-budget', provisional: true, newMeasurements: 3,
        reusedMeasurements: 0, remainingIds: ids.slice(3, 16) },
        screening: expect.arrayContaining([expect.objectContaining({ id: ids[12], decision: 'not-measured-budget' })]) } } });
    expect(observed).toHaveBeenCalledTimes(3);
    expect(run({ ...action, ranking: { ...ranking, maxNewMeasurements: 4 } })).toMatchObject({ ok: true, data: {
      ranking: { candidatesMeasured: 7, measurement: { status: 'paused-budget', newMeasurements: 4, reusedMeasurements: 3,
        remainingIds: ids.slice(7, 16) } } } });
    expect(observed).toHaveBeenCalledTimes(7);
    expect(run({ ...action, ranking: { ...ranking, geometry: { ...ranking.geometry, target: { x: 600, y: 600 }, weight: 3 },
      maxNewMeasurements: 0 } })).toMatchObject({ ok: true, data: { ranking: { candidatesMeasured: 7,
        measurement: { newMeasurements: 0, reusedMeasurements: 7, status: 'paused-budget' } } } });
    expect(observed).toHaveBeenCalledTimes(7);
    expect(run({ ...action, ranking: { ...ranking, geometry: { ...ranking.geometry, frameIndex: 13 },
      maxNewMeasurements: 0 } })).toMatchObject({ ok: true, data: { recommendations: [], ranking: { candidatesMeasured: 0,
        measurement: { basisReset: true, newMeasurements: 0, reusedMeasurements: 0, remainingIds: ids.slice(0, 16) } } } });
    expect(observed).toHaveBeenCalledTimes(7);
  } finally { observed.mockRestore(); }
  const slate = run(action);
  expect(slate).toMatchObject({ ok: true, data: { ready: 17, failed: 1, pending: 1, duplicates: 1,
    recommendations: [0, 12, 13, 14, 15].map(i => ({ id: ids[i], reason: 'measured-distinct-direction' })),
    ranking: { scope: 'all-prepared-in-plan', pixelCapture: false, candidatesRequested: 19, candidatesReady: 17,
      candidatesMeasured: 16, candidatesScored: 16, measurement: { newMeasurements: 16, reusedMeasurements: 0, basisReset: true, remainingIds: [] }, diversity: { selectedDirections: 5, missingDirections: 0 },
      notReadyIds: ids.slice(17), screening: expect.arrayContaining([
        { id: ids[1], status: 'ready', decision: 'near-measured-direction', separation: { status: 'near-measured-direction', against: ids[0], distancePx: 1 }, label: variants[1]!.label, direction: variants[1]!.direction, attempts: 1 },
        expect.objectContaining({ id: ids[16], decision: 'duplicate' }),
        expect.objectContaining({ id: ids[17], status: 'failed', decision: 'not-ready', error: expect.any(String) }),
        expect.objectContaining({ id: ids[18], status: 'pending', decision: 'not-ready' }),
      ]) } } });
  if (!slate.ok) throw Error(slate.message);
  const proposal = (slate.data.ranking as { observationProposal: { nextKeyframe: { action: Record<string, unknown> } } }).observationProposal;
  expect(proposal).toMatchObject({ stages: {
    preparation: { failedIds: [ids[17]], pendingIds: [ids[18]] },
    measurement: { measuredIds: ids.slice(0, 16) },
    observation: { status: 'not-requested', retainedIds: [0,12,13,14,15].map(i => ids[i]),
      pixelCheckedIds: [], audioListenedIds: [] },
  }, nextKeyframe: { requiresNewJobId: true, maximumPictures: 5,
    action: { kind: 'observe', setId, expectedRevision, shotId: IDS.shot, samples: { kind: 'frames', frameIndexes: [12] } } } });
  expect(DesktopAutomationRendererRequestSchema.safeParse({
    sessionId: session.sessionId, requestId: randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test',
    command: { name: 'rehearsal', session, action: { ...proposal.nextKeyframe.action, jobId: randomUUID() } },
  }).success).toBe(true);
  expect(run({ ...proposal.nextKeyframe.action, jobId: randomUUID() })).toMatchObject({ ok: true, data: { status: 'observation-ready', variants: [0,12,13,14,15].map(i => ({ id: ids[i] })) } });
  // An omitted candidate remains in the same native batch and can be reviewed again.
  expect(run({ kind: 'compare', setId, candidateIds: [ids[1]] })).toMatchObject({ ok: true });
  for (const id of [ids[14], ids[15]]) expect(run({ kind: 'release', setId, candidateId: id })).toMatchObject({ ok: true });
  const incomplete = run(action);
  expect(incomplete).not.toHaveProperty('data.ranking.diversity.missingDirections');
  expect(incomplete).toMatchObject({ ok: true, data: { recommendations: [0, 12, 13].map(i => ({ id: ids[i] })),
    ranking: { diversity: { selectedDirections: 3, unfilledSlots: 2, status: 'incomplete-evidence' },
      screening: expect.arrayContaining([expect.objectContaining({ id: ids[14], status: 'released', decision: 'not-ready' })]) } } });
  expect(editorProjectStore.getSnapshot()).toBe(initial);
  run({ kind: 'release', setId });
});

it('finds five compatible measured directions by replacing the locally best near-neighbor', () => {
  const project = buildProject();
  editorProjectStore.open('flash-diverse-combination.pandastage', project);
  const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const initial = editorProjectStore.getSnapshot()!, expectedRevision = initial.revision, setId = randomUUID();
  const run = (action: unknown) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    sessionId: session.sessionId, requestId: randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test',
    command: { name: 'rehearsal', session, action },
  }), () => { throw Error('Shortlisting must not render.'); });
  // Target offset 20 blocks both 10 and 30 at threshold 15; those two
  // otherwise coexist, and three more directions are far enough apart.
  const variants = [20, 10, 30, 70, 110, 150].map((offset, index) => ({
    label: '演法' + index, direction: '方向' + index, operations: [{
      name: 'layer.keyframe', shotId: IDS.shot, layerId: IDS.layerAsset,
      edit: { kind: 'upsert', timeMs: 500, values: { 'transform.offsetX': offset } },
    }],
  }));
  try {
    expect(run({ kind: 'start-batch', planId: setId, expectedRevision, goal: '五种有效方向', shotIds: [IDS.shot], variants }))
      .toMatchObject({ ok: true, data: { pending: 6 } });
    const page = run({ kind: 'batch-status', setId });
    if (!page.ok) throw Error(page.message);
    const ids = (page.data.rows as { id: string }[]).map(row => row.id);
    expect(run({ kind: 'batch-advance', setId, expectedRevision, candidateIds: ids }))
      .toMatchObject({ ok: true, data: { ready: 6 } });
    const action = { kind: 'batch-shortlist', setId, limit: 5, ranking: {
      allPrepared: true, geometry: { shotId: IDS.shot, layerId: IDS.layerAsset, frameIndex: 12,
        target: { x: 520, y: 600 }, scalePx: 10, weight: 1 }, diversity: { minimumDistancePx: 15 },
    } };
    const result = run(action);
    expect(result).toMatchObject({ ok: true, data: {
      recommendations: ids.slice(1).map(id => ({ id, reason: 'measured-distinct-direction' })),
      ranking: { diversity: { selectedDirections: 5, missingDirections: 0, unfilledSlots: 0, status: 'full-slate' },
        screening: expect.arrayContaining([expect.objectContaining({ id: ids[0], decision: 'near-measured-direction' })]),
        rows: expect.arrayContaining([expect.objectContaining({ id: ids[0], geometry: { point: { x: 520, y: 600 }, distancePx: 0, status: 'checked' } })]),
      },
    } });
    expect(run({ kind: 'compare', setId, candidateIds: [ids[0]] })).toMatchObject({ ok: true });
    for (const id of ids.slice(4)) expect(run({ kind: 'release', setId, candidateId: id })).toMatchObject({ ok: true });
    expect(run(action)).toMatchObject({ ok: true, data: { recommendations: ids.slice(1, 4).map(id => ({ id })),
      ranking: { diversity: { selectedDirections: 3, missingDirections: 2, unfilledSlots: 2, status: 'measured-exhausted' } } } });
    expect(editorProjectStore.getSnapshot()).toBe(initial);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  } finally { run({ kind: 'release', setId }); editorProjectStore.clear(); }
});

it('keeps exact measured native duplicate evidence when a new label becomes preferred on zero budget', () => {
  const project = buildProject();
  editorProjectStore.open('flash-duplicate-measurement-rank.pandastage', project);
  const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const initial = editorProjectStore.getSnapshot()!, expectedRevision = initial.revision, setId = randomUUID();
  const run = (action: unknown) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    sessionId: session.sessionId, requestId: randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test',
    command: { name: 'rehearsal', session, action },
  }), () => { throw Error('Measurement reranking must not render.'); });
  const variant = (direction: string, offset: number) => ({ label: direction, direction, operations: [{
    name: 'layer.keyframe', shotId: IDS.shot, layerId: IDS.layerAsset,
    edit: { kind: 'upsert', timeMs: 500, values: { 'transform.offsetX': offset } },
  }] });
  const observed = vi.spyOn(batchRanking, 'measureRehearsalBatchCandidate');
  try {
    expect(run({ kind: 'start-batch', planId: setId, expectedRevision, goal: '重复演法重排', shotIds: [IDS.shot],
      variants: [variant('新偏好', 25), variant('原偏好', 25), variant('另一种', 75)] }))
      .toMatchObject({ ok: true, data: { pending: 3 } });
    const page = run({ kind: 'batch-status', setId });
    if (!page.ok) throw Error(page.message);
    const [duplicate, representative, other] = (page.data.rows as { id: string }[]).map(row => row.id);
    const ranking = { allPrepared: true, geometry: { shotId: IDS.shot, layerId: IDS.layerAsset, frameIndex: 12,
      target: { x: 500, y: 600 }, scalePx: 10, weight: 1 } };
    const action = { kind: 'batch-shortlist', setId, ranking };
    expect(run({ kind: 'batch-advance', setId, expectedRevision, candidateIds: [representative, other] })).toMatchObject({ ok: true });
    expect(run({ ...action, preferredDirections: ['原偏好'], ranking: { ...ranking, maxNewMeasurements: 2 } }))
      .toMatchObject({ ok: true, data: { recommendations: [{ id: representative }, { id: other }],
        ranking: { measurement: { newMeasurements: 2, reusedMeasurements: 0 } } } });
    expect(observed).toHaveBeenCalledTimes(2);
    expect(run({ kind: 'batch-advance', setId, expectedRevision, candidateIds: [duplicate] })).toMatchObject({ ok: true });
    const reversed = { ...action, preferredDirections: ['新偏好'], ranking: { ...ranking, maxNewMeasurements: 0 } };
    for (const preferredDirections of [['新偏好'], ['原偏好'], ['新偏好']]) {
      expect(run({ ...reversed, preferredDirections })).toMatchObject({ ok: true, data: {
        recommendations: [{ id: representative }, { id: other }],
        ranking: { candidatesMeasured: 2, candidatesScored: 2, measurement: { newMeasurements: 0, reusedMeasurements: 2, remainingIds: [] },
          rows: expect.arrayContaining([expect.objectContaining({ id: duplicate, status: 'duplicate', duplicateOf: representative }),
            expect.objectContaining({ id: representative, status: 'scored', geometry: { point: { x: 525, y: 600 }, distancePx: 25, status: 'checked' } })]) },
      } });
    }
    expect(observed).toHaveBeenCalledTimes(2);
    // Releasing the measured representative invalidates its receipt: an
    // equivalent remaining candidate must get its own current-version proof.
    expect(run({ kind: 'release', setId, candidateId: representative })).toMatchObject({ ok: true });
    expect(run(reversed)).toMatchObject({ ok: true, data: {
      recommendations: [{ id: other }], ranking: { measurement: { newMeasurements: 0, reusedMeasurements: 1, remainingIds: [duplicate] } },
    } });
    expect(run({ ...reversed, ranking: { ...ranking, maxNewMeasurements: 1 } })).toMatchObject({ ok: true, data: {
      recommendations: [{ id: duplicate }, { id: other }], ranking: { measurement: { newMeasurements: 1, reusedMeasurements: 1, remainingIds: [] } },
    } });
    expect(observed).toHaveBeenCalledTimes(3);
    expect(editorProjectStore.getSnapshot()).toBe(initial);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  } finally { observed.mockRestore(); run({ kind: 'release', setId }); editorProjectStore.clear(); }
});

function batchClockFixture(syncPointSourceMs?: number) {
  const base = buildProject();
  const assetId = randomUUID(), clipId = randomUUID(), markerId = randomUUID(), cueId = randomUUID();
  const asset = { id: assetId, name: '接住声', kind: 'audio', relativePath: 'assets/catch.wav', mimeType: 'audio/wav',
    durationMs: 1000, metadata: { status: 'ready', warnings: [] } };
  const project = ProjectSchema.parse({ ...base, assets: [...base.assets, asset], shots: base.shots.map(shot => ({
    ...shot, timelineMarkers: [{ id: markerId, name: '接住', timeMs: 500 }],
    effectCues: [{ id: cueId, name: '接住', driver: { kind: 'marker', id: markerId }, lastDriverMs: 500,
      layerIds: [], eventIds: [], audioClipIds: [clipId] }],
    audioClips: [{ id: clipId, assetId, name: '接住声', role: 'sfx', startMs: 525, endMs: 625, offsetMs: 0, volume: 1,
      ...(syncPointSourceMs !== undefined && { syncPointSourceMs }) }],
  })) });
  return { project, clipId, cueId };
}

it('preserves old rankings as history when the marked sound disagrees with a retained clip-start measurement', () => {
  const { project, cueId, clipId } = batchClockFixture(30);
  editorProjectStore.open('marked-batch.pandastage', project);
  const sessionId = randomUUID(), receiptId = randomUUID(), setId = randomUUID(), shotId = IDS.shot;
  const expectedRevision = editorProjectStore.getSnapshot()!.revision;
  const run = (action: unknown, retainedScreening?: unknown) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    sessionId, requestId: randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test', retainedScreening,
    command: { name: 'rehearsal', session: { sessionId, projectId: project.id,
      instanceId: editorProjectStore.getProjectInstanceId()! }, action },
  }), () => false);
  const grid = { version: 1, labelPrefix: '机位', axes: [
    { kind: 'camera-zoom', label: '大小', shotId, timeMs: 500, values: [1.1, 1.2] },
  ] };
  const ranking = { allPrepared: true, maxNewMeasurements: 1,
    geometry: { shotId, layerId: IDS.layerAsset, frameIndex: 12, target: { x: 500, y: 600 }, scalePx: 100, weight: 1 },
    sound: { shotId, cueId, clipId, expectedOffsetMs: 40, scaleMs: 10, weight: 1 } };
  try {
    expect(run({ kind: 'start-batch', planId: setId, goal: '旧响点', shotIds: [shotId], grid, expectedRevision }).ok).toBe(true);
    const page = run({ kind: 'batch-status', setId });
    if (!page.ok) throw Error(page.message);
    const candidateIds = (page.data.rows as { id: string }[]).map(row => row.id);
    expect(run({ kind: 'batch-advance', setId, candidateIds, expectedRevision }).ok).toBe(true);
    const measured = run({ kind: 'batch-shortlist', setId, ranking, retainScreening: { receiptId, expectedRevision } });
    if (!measured.ok) throw Error(measured.message);
    const scores = measured.data.ranking as { rows: { sound?: { actualOffsetMs: number } }[]; measurement: unknown;
      observationProposal: { stages: { preparation: unknown } } };
    const saved = { setId, receiptId, projectId: project.id, sourceRevision: expectedRevision, ranking, shotIds: [shotId],
      requestDigest: '0'.repeat(64), baseline: measured.data.baselineDigest, grid, checkpoint: measured.data.checkpoint,
      rows: scores.rows, measurement: scores.measurement, preparation: scores.observationProposal.stages.preparation,
      recommendedIds: [candidateIds[0]] };
    expect(saved.rows[0]!.sound?.actualOffsetMs).toBe(55);
    run({ kind: 'release', setId });
    editorProjectStore.open('marked-batch.pandastage', project);
    const restore = { kind: 'batch-shortlist', setId, ranking: { ...ranking, maxNewMeasurements: 0 }, verifyCachedBasis: true };
    // The errors are both 15 ms. A comparison of ranking score alone would miss this.
    const old = structuredClone(saved);
    old.rows[0]!.sound!.actualOffsetMs = 25;
    expect(run(restore, old).ok).toBe(false);
    expect(run(restore, saved).ok).toBe(true);
  } finally { editorProjectStore.clear(); }
});

it('reranks only the requested prepared batch candidates by a real cue-to-clip offset without rendering or listening', () => {
  const { project, clipId, cueId } = batchClockFixture();
  editorProjectStore.open('flash-batch-clock.pandastage', project);
  const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const initial = editorProjectStore.getSnapshot()!, expectedRevision = initial.revision, setId = randomUUID();
  const run = (action: unknown) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    sessionId: session.sessionId, requestId: randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test',
    command: { name: 'rehearsal', session, action },
  }), () => { throw new Error('Timing triage must not render.'); });
  const audioEdit = (edit: unknown) => ({ name: 'audio.edit', shotId: IDS.shot, clipId, edit });
  const move = (startMs: number) => audioEdit({ kind: 'move', startMs });
  const catchPoint = (x: number) => ({ name: 'layer.keyframe', shotId: IDS.shot, layerId: IDS.layerAsset,
    edit: { kind: 'upsert', timeMs: 500, values: { 'transform.offsetX': x } } });
  expect(run({ kind: 'start-batch', planId: setId, expectedRevision, goal: '只核对接住时钟', shotIds: [IDS.shot], variants: [
    { label: '偏晚', direction: '导演偏好', operations: [move(600)] },
    { label: '对时', direction: '另一方向', operations: [move(550), catchPoint(40)] },
    { label: '同向也对时', direction: '另一方向', operations: [move(555), catchPoint(30)] },
    { label: '静音', direction: '静音方向', operations: [audioEdit({ kind: 'mute', muted: true })] },
    { label: '未送检', direction: '也对时', operations: [move(545)] },
    { label: '未生成', direction: '还在排队', operations: [move(551)] },
  ] })).toMatchObject({ ok: true, data: { pending: 6 } });
  const page = run({ kind: 'batch-status', setId });
  if (!page.ok) throw new Error(page.message);
  const [late, onTime, sameDirection, muted, unselected, pending] = (page.data.rows as { id: string }[]).map(row => row.id);
  expect(run({ kind: 'batch-advance', setId, expectedRevision, candidateIds: [late, onTime, sameDirection, muted, unselected] }))
    .toMatchObject({ ok: true, data: { ready: 5, pending: 1 } });
  const select = { kind: 'batch-shortlist', setId, preferredDirections: ['导演偏好'], limit: 4 };
  expect(run({ ...select, limit: 1 })).toMatchObject({ ok: true, data: { recommendations: [{ id: late }] } });
  const contactSound = { shotId: IDS.shot, cueId, clipId, expectedOffsetMs: 50, toleranceMs: 5,
    candidateIds: [late, onTime, sameDirection, muted, pending] };
  expect(run({ ...select, contactSound })).toMatchObject({ ok: true, data: {
    basis: 'declared-direction-exact-native-delta-and-authored-clock', ready: 5, pending: 1,
    timing: { basis: 'authored-clock', soundReview: 'not-listened', expectedOffsetMs: 50, entries: [
      { id: late, status: 'outside-tolerance', actualOffsetMs: 100, toleranceMs: 5 },
      { id: onTime, status: 'within-tolerance', actualOffsetMs: 50, timeMs: 500, toleranceMs: 5 },
      { id: sameDirection, status: 'within-tolerance', actualOffsetMs: 55, toleranceMs: 5 },
      { id: muted, status: 'unavailable' },
    ], notReadyIds: [pending] },
    recommendations: [{ id: onTime }, { id: sameDirection }, { id: muted }, { id: late }],
  } });
  expect(run({ ...select, contactSound: { ...contactSound, shotId: randomUUID() } }))
    .toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
  expect(run({ ...select, contactSound: { ...contactSound, candidateIds: [randomUUID()] } }))
    .toMatchObject({ ok: false, code: 'NOT_FOUND' });
  const geometry = { shotId: IDS.shot, layerId: IDS.layerAsset, frameIndex: 12, target: { x: 500, y: 600 }, scalePx: 10, weight: 10 };
  const sound = { shotId: IDS.shot, cueId, clipId, expectedOffsetMs: 50, scaleMs: 10, weight: 1 };
  const ranking = { geometry, sound, candidateIds: contactSound.candidateIds };
  expect(run({ ...select, ranking })).toMatchObject({ ok: true, data: {
    basis: 'weighted-stage-point-and-optional-authored-clock',
    recommendations: [{ id: late }, { id: sameDirection }, { id: onTime }],
    ranking: { pixelCapture: false, soundReview: 'not-listened', candidatesRequested: 5, candidatesReady: 4,
      candidatesMeasured: 4, candidatesScored: 3, notReadyIds: [pending], rows: [
        { id: late, status: 'scored', geometry: { distancePx: 0 }, sound: { errorMs: 50 } },
        { id: onTime, status: 'scored', geometry: { point: { x: 540, y: 600 }, distancePx: 40 }, sound: { errorMs: 0 } },
        { id: sameDirection, status: 'scored', geometry: { distancePx: 30 }, sound: { errorMs: 5 } },
        { id: muted, status: 'insufficient-evidence', geometry: { status: 'checked' }, sound: { status: 'unavailable' } },
      ] },
  } });
  expect(run({ ...select, ranking: { ...ranking, geometry: { ...geometry, weight: 1 }, sound: { ...sound, weight: 10 } }, limit: 1 }))
    .toMatchObject({ ok: true, data: { recommendations: [{ id: onTime }] } });
  expect(run({ ...select, ranking: { ...ranking, sound: undefined, candidateIds: [muted] } })).toMatchObject({ ok: true, data: {
    recommendations: [{ id: muted, error: 0 }], ranking: { soundReview: 'not-requested', candidatesScored: 1 },
  } });
  expect(run({ ...select, ranking: { ...ranking, geometry: { ...geometry, boneId: randomUUID() } } }))
    .toMatchObject({ ok: true, data: { recommendations: [], ranking: { candidatesScored: 0,
      rows: [expect.objectContaining({ status: 'insufficient-evidence', geometry: { status: 'unavailable' } }),
        expect.anything(), expect.anything(), expect.anything()] } } });
  expect(run({ ...select, ranking: { ...ranking, geometry: { ...geometry, frameIndex: 1000 } } }))
    .toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
  expect(run({ ...select, ranking: { ...ranking, candidateIds: [unselected, randomUUID()] } }))
    .toMatchObject({ ok: false, code: 'NOT_FOUND' });
  const soundSlate = run({ ...select, ranking: { allPrepared: true, geometry, sound, diversity: { minimumDistancePx: 1 } } });
  if (!soundSlate.ok) throw Error(soundSlate.message);
  const proposalSound = (soundSlate.data.ranking as { observationProposal: { continuousSound: { action: Record<string, unknown> } } }).observationProposal.continuousSound;
  expect(proposalSound).toMatchObject({ status: 'window-and-audition-not-requested', requiresNewJobId: true,
    action: { kind: 'observe', shotId: IDS.shot, setId, expectedRevision, candidateVersions: expect.any(Array),
      continuous: { startFrame: 11, endFrame: 14, audit: { contactSound: { cueId, clipId, expectedOffsetMs: 50 } } } } });
  expect(run({ ...proposalSound.action, jobId: randomUUID() })).toMatchObject({ ok: true, data: { status: 'observation-ready' } });
  expect(run({ ...select, ranking: { allPrepared: true, geometry, sound, diversity: { minimumDistancePx: 100, minimumOffsetMs: 10 } } }))
    .toMatchObject({ ok: true, data: { ranking: { candidatesRequested: 6, candidatesReady: 5, candidatesMeasured: 5, candidatesScored: 4,
      rows: expect.arrayContaining([expect.objectContaining({ id: unselected, status: 'scored' }),
        expect.objectContaining({ id: muted, status: 'insufficient-evidence' })]),
      screening: expect.arrayContaining([expect.objectContaining({ id: muted, decision: 'insufficient-evidence' })]),
      diversity: { algorithm: 'bounded-target-error-combinations', minimumOffsetMs: 10 } } } });
  const scoreSpy = vi.spyOn(batchRanking, 'measureRehearsalBatchCandidate');
  try {
    expect(run({ ...select, ranking: { allPrepared: true, geometry: { ...geometry, weight: 1 },
      sound: { ...sound, weight: 10, expectedOffsetMs: 55 }, maxNewMeasurements: 0 } })).toMatchObject({ ok: true, data: {
      ranking: { candidatesMeasured: 5, measurement: { reusedMeasurements: 5, newMeasurements: 0, basisReset: false },
        rows: expect.arrayContaining([expect.objectContaining({ id: onTime, status: 'scored', geometry: { point: { x: 540, y: 600 }, distancePx: 40, status: 'checked' }, sound: {
          status: 'checked', actualOffsetMs: 50, errorMs: 5, frame: 12, cueTimeMs: 500 } })]) } } });
    expect(scoreSpy).not.toHaveBeenCalled();
  } finally { scoreSpy.mockRestore(); }
  expect(editorProjectStore.getSnapshot()).toBe(initial);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  run({ kind: 'release', setId });
});

it('checks raw half-open contact sound clocks before rounding an off-grid Shot tail', () => {
  const base = buildProject();
  const assetId = randomUUID(), clipId = randomUUID(), markerId = randomUUID(), cueId = randomUUID();
  const project = ProjectSchema.parse({ ...base, assets: [...base.assets, {
    id: assetId, name: '短音', kind: 'audio', relativePath: 'assets/short.wav', mimeType: 'audio/wav', durationMs: 1000,
  }], shots: base.shots.map(shot => ({
    ...shot, durationMs: 975, dialogues: [], timelineEvents: [],
    timelineMarkers: [{ id: markerId, name: '末尾', timeMs: 950 }],
    effectCues: [{ id: cueId, name: '末尾', driver: { kind: 'marker', id: markerId }, lastDriverMs: 950,
      layerIds: [], eventIds: [], audioClipIds: [clipId] }],
    audioClips: [{ id: clipId, assetId, name: '短音', role: 'sfx', startMs: 950, endMs: 975, offsetMs: 0, volume: 1 }],
  })) });
  editorProjectStore.open('shortlist-off-grid-tail.pandastage', project);
  const initial = editorProjectStore.getSnapshot()!, expectedRevision = initial.revision, setId = randomUUID();
  const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const run = (action: unknown) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    sessionId: session.sessionId, requestId: randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test',
    command: { name: 'rehearsal', session, action },
  }), () => { throw Error('Read-only ranking must not render.'); });
  expect(run({ kind: 'start-batch', planId: setId, expectedRevision, goal: '末尾钟', shotIds: [IDS.shot], variants: [
    { label: '有效', operations: [{ name: 'layer.keyframe', shotId: IDS.shot, layerId: IDS.layerAsset,
      edit: { kind: 'upsert', timeMs: 500, values: { 'transform.offsetX': 10 } } }] },
  ] })).toMatchObject({ ok: true });
  const page = run({ kind: 'batch-status', setId });
  if (!page.ok) throw Error(page.message);
  const id = (page.data.rows as { id: string }[])[0]!.id;
  expect(run({ kind: 'batch-advance', setId, expectedRevision, candidateIds: [id] })).toMatchObject({ ok: true });
  const screen = (expectedOffsetMs: number) => run({ kind: 'batch-shortlist', setId, ranking: { allPrepared: true,
    geometry: { shotId: IDS.shot, layerId: IDS.layerAsset, frameIndex: 12, target: { x: 510, y: 600 }, scalePx: 10, weight: 1 },
    sound: { shotId: IDS.shot, cueId, clipId, expectedOffsetMs, scaleMs: 10, weight: 1 },
  } });
  const allowed = screen(24); // 974ms is inside the exact 975ms Shot.
  expect(allowed).toMatchObject({ ok: true, data: { ranking: { observationProposal: { continuousSound: {
    status: 'window-and-audition-not-requested', action: { continuous: { endFrame: 23 } },
  } } } } });
  for (const offset of [25, 26]) {
    const blocked = screen(offset);
    expect(blocked).toMatchObject({ ok: true, data: { ranking: { observationProposal: { continuousSound: { status: 'sound-clock-outside-shot' } } } } });
    if (blocked.ok) expect((blocked.data.ranking as { observationProposal: { continuousSound: { action?: unknown } } }).observationProposal.continuousSound.action).toBeUndefined();
  }
  expect(editorProjectStore.getSnapshot()).toBe(initial);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  run({ kind: 'release', setId });
});

it('keeps director-locked paths unchanged across batch generation, derivation and application', () => {
  const project = buildProject();
  editorProjectStore.open('flash-locked-batch.pandastage', project);
  const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const initial = editorProjectStore.getSnapshot()!;
  let shown: Project | undefined;
  const run = (action: unknown) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    sessionId: session.sessionId, requestId: randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test',
    command: { name: 'rehearsal', session, action },
  }), candidate => { shown = candidate; return true; });
  const planId = randomUUID(), expectedRevision = initial.revision;
  const layerPath = [{ field: 'shots' }, { id: IDS.shot }, { field: 'layers' }, { id: IDS.layerAsset }];
  const otherLayerId = randomUUID();
  const edit = { name: 'layer.keyframe', shotId: IDS.shot, layerId: IDS.layerAsset,
    edit: { kind: 'upsert', timeMs: 500, values: { 'transform.offsetX': 30 } } };
  const camera = { name: 'camera.edit', shotId: IDS.shot, edit: { kind: 'mode', mode: 'manual' } };
  const plan = { kind: 'start-batch', planId, expectedRevision, goal: '锁前景图，允许改镜头',
    shotIds: [IDS.shot], lockedPaths: [layerPath], variants: [
      { label: '非法改锁定图', operations: [edit] }, { label: '合法改镜头', operations: [camera] },
    ] };
  expect(run({ ...plan, planId: randomUUID(), lockedPaths: [[...layerPath.slice(0, -1), { id: otherLayerId }]] }))
    .toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
  expect(run(plan)).toMatchObject({ ok: true, data: { lockedPaths: [layerPath], pending: 2 } });
  const page = run({ kind: 'batch-status', setId: planId });
  if (!page.ok) throw new Error(page.message);
  const [locked, allowed] = page.data.rows as { id: string }[];
  expect(run({ kind: 'batch-advance', setId: planId, expectedRevision, candidateIds: [locked!.id, allowed!.id] }))
    .toMatchObject({ ok: true, data: { ready: 1, failed: 1, rows: [
      { id: locked!.id, status: 'failed', error: expect.stringContaining('锁定') }, { id: allowed!.id, status: 'ready' },
    ] } });
  expect(run({ kind: 'derive', setId: planId, candidateId: allowed!.id, variant: { label: '仍不能改锁定图', operations: [edit] } }))
    .toMatchObject({ ok: false, message: expect.stringContaining('锁定') });
  expect(run({ kind: 'preview', setId: planId, candidateId: allowed!.id, shotId: IDS.shot }).ok).toBe(true);
  expect(shown?.shots[0]?.camera?.mode).toBe('manual');
  expect(editorProjectStore.getSnapshot()).toBe(initial);
  expect(run({ kind: 'confirm', setId: planId, candidateId: allowed!.id, expectedRevision }).ok).toBe(true);
  expect(editorProjectStore.getSnapshot()!.project.shots[0]?.layers).toEqual(initial.project.shots[0]?.layers);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  run({ kind: 'release', setId: planId });
});

it('advances a registered batch without further requests and stops before crossing a live revision', async () => {
  vi.useFakeTimers();
  const project = buildProject();
  editorProjectStore.open('flash-auto-batch.pandastage', project);
  const initial = editorProjectStore.getSnapshot()!;
  const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const run = (action: unknown) => {
    const request = DesktopAutomationRendererRequestSchema.parse({ sessionId: session.sessionId, requestId: randomUUID(),
      deadlineMs: Date.now() + 5000, appVersion: 'test', command: { name: 'rehearsal', session, action } });
    const answer = executeDesktopAutomation(request, () => false);
    if (!answer.ok) throw new Error(answer.message);
    return answer.data;
  };
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  const register = (planId: string) => run({ kind: 'start-batch', planId, autoAdvance: true,
    expectedRevision: initial.revision, goal: '用户断线后仍完成已登记的普通图尝试', shotIds: [IDS.shot],
    variants: Array.from({ length: 6 }, (_, index) => ({ label: '第 ' + index + ' 版', operations: [{
      name: 'layer.keyframe', shotId: IDS.shot, layerId: IDS.layerAsset,
      edit: { kind: 'upsert', timeMs: 500, values: { 'transform.offsetX': index + 1 } },
    }] })),
  });
  const status = (setId: string) => run({ kind: 'batch-status', setId });
  try {
    expect(register(ids[0]!)).toMatchObject({ autoStatus: 'running', pending: 6, ready: 0 });
    expect(register(ids[0]!)).toMatchObject({ autoStatus: 'running', pending: 6, ready: 0 });
    expect(register(ids[1]!)).toMatchObject({ autoStatus: 'running', pending: 6, ready: 0 });
    await vi.advanceTimersByTimeAsync(24);
    expect(status(ids[0]!)).toMatchObject({ autoStatus: 'running', pending: 4, ready: 2 });
    expect(status(ids[1]!)).toMatchObject({ autoStatus: 'running', pending: 6, ready: 0 });
    await vi.advanceTimersByTimeAsync(24);
    expect(status(ids[1]!)).toMatchObject({ autoStatus: 'running', pending: 4, ready: 2 });
    await vi.advanceTimersByTimeAsync(400);
    expect(status(ids[0]!)).toMatchObject({ autoStatus: 'completed', pending: 0, ready: 6 });
    expect(status(ids[1]!)).toMatchObject({ autoStatus: 'completed', pending: 0, ready: 6 });
    expect(editorProjectStore.getSnapshot()).toBe(initial);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);

    expect(register(ids[2]!)).toMatchObject({ autoStatus: 'running', pending: 6 });
    await vi.advanceTimersByTimeAsync(24);
    editorProjectStore.editProject(value => ({ ...value, name: '导演先继续编辑了' }), '保留新修订');
    await vi.advanceTimersByTimeAsync(400);
    expect(status(ids[2]!)).toMatchObject({ autoStatus: 'stopped-revision', pending: 4, ready: 2 });
    expect(editorProjectStore.getSnapshot()?.project.name).toBe('导演先继续编辑了');
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  } finally {
    for (const setId of ids) {
      try { run({ kind: 'release', setId }); } catch { /* Registration may not have completed. */ }
    }
    vi.useRealTimers();
  }
});

it.each(['explicit', 'grid'])('uses distinct verified picture choices in one bounded batch without replacing other instances (%s)', planKind => {
  const initialFixture = buildProject();
  const shot = initialFixture.shots[0]!;
  const layer = shot.layers.find(row => row.id === IDS.layerAsset)!;
  if (layer.source.kind !== 'asset') throw new Error('Expected an ordinary image layer.');
  const originalAssetId = layer.source.assetId;
  const image = initialFixture.assets.find(row => row.id === originalAssetId)!;
  const extras = [randomUUID(), randomUUID()];
  const otherLayerId = randomUUID();
  shot.layers.push({ ...layer, id: otherLayerId, name: '未选中的同素材实例', zIndex: shot.layers.length });
  const project = ProjectSchema.parse({ ...initialFixture, assets: [
    ...initialFixture.assets.map(row => row.id === originalAssetId ? { ...row, sha256: 'a'.repeat(64) } : row),
    ...extras.map((id, i) => ({ ...image, id, relativePath: 'assets/asset-' + i + '.png', sha256: (i ? 'c' : 'b').repeat(64) })),
  ] });
  editorProjectStore.open('flash-artwork-batch.pandastage', project);
  const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const initial = editorProjectStore.getSnapshot()!;
  let preview: Project | undefined;
  const run = (action: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    sessionId: session.sessionId, requestId: randomUUID(), deadlineMs: Date.now() + 5000, appVersion: 'test',
    command: { name: 'rehearsal', session, action },
  }), candidate => { preview = candidate; return true; });
  const setId = randomUUID(), expectedRevision = initial.revision;
  const picture = (replacementAssetId: string, targets?: { layerId: string }[]) => ({
    name: 'shot.artwork-return', shotId: IDS.shot, input: { originalAssetId, replacementAssetId, targets },
  });
  const begin = { kind: 'start-batch', planId: setId, shotIds: [IDS.shot], expectedRevision, goal: '同一位置试两张画' };
  expect(run({ ...begin, variants: [{ label: '不声明具体位置', operations: [picture(extras[0]!)] }] })).toMatchObject({ ok: false });
  const values = [...extras, randomUUID()];
  expect(run({ ...begin, ...(planKind === 'grid' ? { grid: { version: 1, labelPrefix: '画稿', axes: [
    { kind: 'artwork-source', label: '换画稿', shotId: IDS.shot, layerId: layer.id, originalAssetId, values },
  ] } } : { variants: values.map((id, i) => ({
    label: '画稿 ' + i, operations: [picture(id, [{ layerId: layer.id }])],
  })) }) })).toMatchObject({ ok: true, data: { pending: 3 } });
  const page = run({ kind: 'batch-status', setId });
  if (!page.ok) throw new Error(page.message);
  const ids = (page.data.rows as { id: string }[]).map(row => row.id);
  expect(run({ kind: 'batch-advance', setId, expectedRevision, candidateIds: ids })).toMatchObject({ ok: true, data: { ready: 2, failed: 1 } });
  expect(run({ kind: 'batch-advance', setId, expectedRevision, candidateIds: ids, retryFailed: true }))
    .toMatchObject({ ok: true, data: { rows: [{ id: ids[0], attempts: 1 }, { id: ids[1], attempts: 1 }, { id: ids[2], attempts: 2 }] } });
  for (let i = 0; i < extras.length; i++) {
    expect(run({ kind: 'preview', setId, candidateId: ids[i], shotId: IDS.shot }).ok).toBe(true);
    expect(preview?.shots[0]?.layers.find(row => row.id === layer.id)?.source).toEqual({ kind: 'asset', assetId: extras[i] });
    expect(preview?.shots[0]?.layers.find(row => row.id === otherLayerId)?.source).toEqual({ kind: 'asset', assetId: originalAssetId });
  }
  expect(editorProjectStore.getSnapshot()).toBe(initial);
  expect(run({ kind: 'confirm', setId, candidateId: ids[0], expectedRevision })).toMatchObject({ ok: true, data: { changed: true } });
  expect(editorProjectStore.getSnapshot()?.project.shots[0]?.layers.find(row => row.id === layer.id)?.source)
    .toEqual({ kind: 'asset', assetId: extras[0] });
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()?.project).toEqual(initial.project);
  run({ kind: 'release', setId });
});

it('expands a compact parameter grid to 100 stable native rehearsal rows without applying them', () => {
  const project = buildProject();
  editorProjectStore.open('flash-parameter-grid.pandastage', project);
  const initial = editorProjectStore.getSnapshot()!;
  const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const expectedRevision = initial.revision, planId = randomUUID();
  let preview: Project | undefined;
  const raw = (action: unknown) => ({ sessionId: session.sessionId, requestId: randomUUID(),
    deadlineMs: Date.now() + 5000, appVersion: 'test', command: { name: 'rehearsal', session, action } });
  const run = (action: unknown) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse(raw(action)),
    candidate => { preview = candidate; return true; });
  const data = (action: unknown) => {
    const reply = run(action);
    if (!reply.ok) throw new Error(reply.message);
    return reply.data;
  };
  const x = { kind: 'layer-root-key', label: '前景位移', shotId: IDS.shot, layerId: IDS.layerAsset,
    timeMs: 500, property: 'transform.offsetX', values: Array.from({ length: 10 }, (_, i) => (i + 1) * 10) };
  const zoom = { kind: 'camera-zoom', label: '摄影机放大', shotId: IDS.shot, timeMs: 500,
    values: Array.from({ length: 10 }, (_, i) => (i + 1) / 5) };
  const grid = { version: 1, labelPrefix: '不同时机位移', axes: [x, zoom] };
  const plan = { kind: 'start-batch', planId, expectedRevision, shotIds: [IDS.shot], goal: '图层和运镜并排试', grid };
  const rawVariant = { label: '旧式显式候选', operations: [{ name: 'layer.keyframe', shotId: IDS.shot, layerId: IDS.layerAsset,
    edit: { kind: 'upsert', timeMs: 500, values: { 'transform.offsetX': 10 } } }] };
  expect(DesktopAutomationRendererRequestSchema.safeParse(raw({ ...plan, variants: [rawVariant] })).success).toBe(false);
  expect(DesktopAutomationRendererRequestSchema.safeParse(raw({ ...plan, grid: { ...grid, axes: [x, zoom, {
    ...zoom, label: '次镜运镜', timeMs: 1000, values: [1, 2],
  }] } })).success).toBe(false);
  expect(DesktopAutomationRendererRequestSchema.safeParse(raw({ ...plan, grid: { ...grid, axes: [x, {
    ...x, label: '冲突的位移',
  }] } })).success).toBe(false);
  expect(run({ ...plan, grid: { ...grid, axes: [x, { ...zoom, timeMs: 501 }] } }))
    .toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
  expect(run({ ...plan, grid: { ...grid, axes: [x, { ...zoom, shotId: randomUUID() }] } }))
    .toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
  try {
    expect(data(plan)).toMatchObject({ setId: planId, total: 100, pending: 100 });
    const status = (offset: number) => data({ kind: 'batch-status', setId: planId, offset, limit: 1 });
    const first = status(0).rows as { id: string }[];
    const last = status(99).rows as { id: string }[];
    expect(first).toMatchObject([{ gridRow: { number: 1, parameters: [
      { label: '前景位移', value: 10 }, { label: '摄影机放大', value: 0.2 },
    ] } }]);
    expect(status(1).rows).toMatchObject([{ gridRow: { number: 2, parameters: [
      { label: '前景位移', value: 10 }, { label: '摄影机放大', value: 0.4 },
    ] } }]);
    expect(last).toMatchObject([{ gridRow: { number: 100, parameters: [
      { label: '前景位移', value: 100 }, { label: '摄影机放大', value: 2 },
    ] } }]);
    expect(data(plan)).toMatchObject({ setId: planId, total: 100, pending: 100 });
    expect(status(99).rows).toEqual(last);
    expect(run({ ...plan, grid: { ...grid, axes: [zoom, x] } })).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    const alter = { kind: 'batch-advance', expectedRevision, setId: planId, candidateIds: [last[0]!.id] };
    expect(data(alter)).toMatchObject({ ready: 1, pending: 99, rows: [{ id: last[0]!.id, attempts: 1,
      gridRow: { number: 100 } }] });
    expect(data({ ...alter, retryFailed: true })).toMatchObject({ ready: 1, pending: 99, rows: [{ attempts: 1 }] });
    data({ kind: 'preview', setId: planId, candidateId: last[0]!.id, shotId: IDS.shot });
    expect(preview?.shots[0]?.camera?.keys).toEqual(expect.arrayContaining([expect.objectContaining({ timeMs: 500, zoom: 2 })]));
    expect(preview?.shots[0]?.layers.find(layer => layer.id === IDS.layerAsset)?.shotMotion?.tracks[0]?.keys)
      .toEqual(expect.arrayContaining([expect.objectContaining({ timeMs: 500, value: 100 })]));
    const all = Array.from({ length: 100 }, (_, i) => (status(i).rows as { id: string }[])[0]!.id);
    for (let offset = 0; offset < 99; offset += 8)
      data({ ...alter, candidateIds: all.slice(offset, Math.min(99, offset + 8)) });
    const ranking = { allPrepared: true, geometry: { shotId: IDS.shot, layerId: IDS.layerAsset, frameIndex: 12,
      target: { x: 500, y: 600 }, scalePx: 10, weight: 1 } };
    const allMeasured = data({ kind: 'batch-shortlist', setId: planId, ranking });
    expect(allMeasured).toMatchObject({ ready: 100, ranking: { candidatesRequested: 100, candidatesMeasured: 100,
      observationProposal: { stages: { preparation: { readyIds: all }, measurement: { measuredIds: all, unmeasuredIds: [] },
        observation: { pixelCheckedIds: [], audioListenedIds: [] } } } } });
    expect(data({ kind: 'batch-shortlist', setId: planId, ranking: { ...ranking,
      geometry: { ...ranking.geometry, weight: 2 }, maxNewMeasurements: 0 } })).toMatchObject({
      ranking: { measurement: { newMeasurements: 0, reusedMeasurements: 100 } } });
    expect(editorProjectStore.getSnapshot()).toBe(initial);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  } finally {
    run({ kind: 'release', setId: planId });
  }
});

it('reconstructs seeded native grid numbers after release without changing the original or reusing a stale candidate identity', () => {
  const project = buildProject();
  editorProjectStore.open('rehearsal-seeded-grid.pandastage', project);
  const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const initial = editorProjectStore.getSnapshot()!;
  let preview: Project | undefined;
  const run = (action: unknown) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    sessionId: session.sessionId, requestId: randomUUID(), deadlineMs: Date.now() + 5000,
    appVersion: 'test', command: { name: 'rehearsal', session, action },
  }), candidate => { preview = candidate; return true; });
  const data = (action: unknown) => {
    const response = run(action);
    if (!response.ok) throw new Error(response.message);
    return response.data;
  };
  const axes = ['transform.offsetX', 'transform.offsetY'].map((property, i) => ({
    kind: 'layer-root-key', label: property, shotId: IDS.shot, layerId: IDS.layerAsset,
    timeMs: 500, property, values: Array.from({ length: 10 }, (_, value) => (value + 1) * (i ? 2 : 10)),
  }));
  const lockedPaths = [[{ field: 'shots' }, { id: IDS.shot }, { field: 'audioClips' }],
    [{ field: 'shots' }, { id: IDS.shot }, { field: 'layers' }, { id: IDS.layerChar }]];
  const expectedRevision = initial.revision;
  const create = (sampling?: unknown) => {
    const setId = randomUUID();
    const plan = { kind: 'start-batch', planId: setId, expectedRevision, shotIds: [IDS.shot], goal: '试验种子',
      grid: { version: 1, labelPrefix: '位移', axes, sampling }, lockedPaths };
    const status = data(plan);
    const rows = (offset: number) => data({ kind: 'batch-status', setId, offset, limit: 1 }).rows as {
      id: string; status: string; gridRow: { number: number; sourceNumber?: number; parameters: unknown[] } }[];
    return { setId, plan, status, rows };
  };
  const a = create({ kind: 'random', count: 100, seed: 42 });
  const b = create({ kind: 'random', count: 100, seed: 42 });
  const c = create({ kind: 'random', count: 100, seed: 43 });
  const uniform = create({ kind: 'uniform', count: 4 });
  const focus = create({ kind: 'focus', count: 4, seed: 42, focusRow: 55 });
  try {
    expect(a.status).toMatchObject({ total: 100, pending: 100, baselineDigest: expect.stringMatching(/^[0-9a-f]{64}$/), mediaEvidence: 'catalog-only' });
    const requested = [99, 0, 49];
    const originalRows = requested.map(offset => a.rows(offset)[0]!);
    expect(originalRows.map(row => row.gridRow)).toEqual(requested.map(offset => b.rows(offset)[0]!.gridRow));
    expect(originalRows.map(row => row.gridRow)).not.toEqual(requested.map(offset => c.rows(offset)[0]!.gridRow));
    expect([0, 1, 2, 3].map(offset => uniform.rows(offset)[0]!.gridRow.sourceNumber)).toEqual([13, 38, 63, 88]);
    expect(focus.rows(0)[0]!.gridRow.sourceNumber).toBe(55);
    expect(new Set([0, 1, 2, 3].map(offset => focus.rows(offset)[0]!.gridRow.sourceNumber)).size).toBe(4);
    data({ kind: 'batch-advance', setId: a.setId, expectedRevision, candidateIds: originalRows.map(row => row.id) });
    const rankGrid = { kind: 'batch-shortlist', setId: a.setId, ranking: { allPrepared: true,
      geometry: { shotId: IDS.shot, layerId: IDS.layerAsset, frameIndex: 12, target: { x: 500, y: 600 }, scalePx: 10, weight: 1 } } };
    const measured = data(rankGrid);
    expect(measured).toMatchObject({ ranking: { measurement: { newMeasurements: originalRows.length, reusedMeasurements: 0 } } });
    for (const row of originalRows) {
      data({ kind: 'preview', setId: a.setId, candidateId: row.id, shotId: IDS.shot });
      const before = preview!.shots[0]!;
      expect(before.audioClips).toEqual(project.shots[0]!.audioClips);
      expect(before.layers.find(layer => layer.id === IDS.layerChar)).toEqual(project.shots[0]!.layers.find(layer => layer.id === IDS.layerChar));
      const rebuild = { kind: 'batch-rebuild', setId: a.setId, expectedRevision, expectedBaseline: a.status.baselineDigest, number: row.gridRow.number };
      expect(run(rebuild)).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
      data({ kind: 'release', setId: a.setId, candidateId: row.id });
      expect(run({ ...rebuild, expectedBaseline: '0'.repeat(64) })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
      const recovered = (data(rebuild).rows as { id: string; gridRow: unknown; status: string }[])[0]!;
      expect(recovered).toMatchObject({ gridRow: row.gridRow, status: 'ready' });
      expect(recovered.id).not.toBe(row.id);
      expect(data({ ...rankGrid, ranking: { ...rankGrid.ranking, maxNewMeasurements: 0 } })).toMatchObject({ ranking: {
        measurement: { newMeasurements: 0, reusedMeasurements: originalRows.length - 1, remainingIds: [recovered.id] } } });
      expect(data({ ...rankGrid, ranking: { ...rankGrid.ranking, maxNewMeasurements: 1 } })).toMatchObject({ ranking: {
        measurement: { newMeasurements: 1, reusedMeasurements: originalRows.length - 1, remainingIds: [] } } });

      expect(run({ kind: 'preview', setId: a.setId, candidateId: row.id, shotId: IDS.shot })).toMatchObject({ ok: false });
      data({ kind: 'preview', setId: a.setId, candidateId: recovered.id, shotId: IDS.shot });
      expect(preview!.shots[0]).toEqual(before);
    }
    expect(editorProjectStore.getSnapshot()).toBe(initial);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    const row = a.rows(99)[0]!;
    data({ kind: 'release', setId: a.setId, candidateId: row.id });
    editorProjectStore.editProject(value => ({ ...value, name: '手工更改' }), 'human');
    expect(run(rankGrid)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(run({ kind: 'batch-rebuild', setId: a.setId, expectedRevision: editorProjectStore.getSnapshot()!.revision,
      expectedBaseline: a.status.baselineDigest, number: 100 })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(a.rows(99)[0]!.status).toBe('released');
  } finally {
    for (const batch of [a, b, c, uniform, focus]) run({ kind: 'release', setId: batch.setId });
  }
});

it('combines exact ready native candidates from distinct batches with union locks and one history entry', () => {
  const assetId = randomUUID(), clipId = randomUUID();
  const base = buildProject();
  const project = ProjectSchema.parse({ ...base, assets: [...base.assets, {
    id: assetId, name: '锁定巴掌声', kind: 'audio', relativePath: 'assets/slap.wav', mimeType: 'audio/wav', durationMs: 1000,
  }], shots: base.shots.map(shot => shot.id === IDS.shot ? { ...shot, audioClips: [{ id: clipId, assetId,
    name: '锁定巴掌声', role: 'sfx', offsetMs: 0, startMs: 0, endMs: 250, volume: 1 }] } : shot) });
  editorProjectStore.open('cross-batch.pandastage', project);
  const initial = editorProjectStore.getSnapshot()!;
  const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  let preview: Project | undefined;
  const run = (action: unknown) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    sessionId: session.sessionId, requestId: randomUUID(), deadlineMs: Date.now() + 5_000, appVersion: 'test',
    command: { name: 'rehearsal', session, action },
  }), candidate => { preview = candidate; return true; });
  const data = (answer: ReturnType<typeof run>) => { if (!answer.ok) throw Error(answer.message); return answer.data; };
  const expectedRevision = initial.revision;
  const lock = [{ field: 'shots' }, { id: IDS.shot }, { field: 'audioClips' }, { id: clipId }];
  const start = (label: string, operations: unknown[], lockedPaths?: unknown[][]) => {
    const setId = randomUUID();
    data(run({ kind: 'start-batch', planId: setId, expectedRevision, goal: label, shotIds: [IDS.shot],
      variants: [{ label, operations }], ...(lockedPaths && { lockedPaths }) }));
    const candidateId = (data(run({ kind: 'batch-status', setId })).rows as { id: string }[])[0]!.id;
    expect(run({ kind: 'batch-advance', setId, expectedRevision, candidateIds: [candidateId] }))
      .toMatchObject({ ok: true, data: { ready: 1 } });
    return { setId, candidateVersion: 1, pick: { candidateId, scope: { shotIds: [IDS.shot] } } };
  };
  const position = start('位移', [{ name: 'layer.keyframe', shotId: IDS.shot, layerId: IDS.layerAsset,
    edit: { kind: 'upsert', timeMs: 500, values: { 'transform.offsetX': 72 } } }], [lock]);
  const camera = start('机位', [{ name: 'camera.edit', shotId: IDS.shot, edit: { kind: 'mode', mode: 'manual' } },
    { name: 'camera.edit', shotId: IDS.shot, edit: { kind: 'key.set', timeMs: 500, changes: { zoom: 1.35 } } }]);
  const sound = start('独立有声候选', [{ name: 'audio.edit', shotId: IDS.shot, clipId, edit: { kind: 'volume', volume: 0.4 } }]);
  const combine = (picks: unknown[]) => run({ kind: 'combine-batches', expectedRevision, label: '跨批合版', picks });
  expect(combine([{ ...position, candidateVersion: 2 }, camera])).toMatchObject({ ok: false });
  expect(combine([position, sound])).toMatchObject({ ok: false });
  expect(editorProjectStore.getSnapshot()).toBe(initial);
  const merged = data(combine([position, camera]));
  expect(merged.sourceBatches).toMatchObject([position, camera].map(({ setId, candidateVersion, pick }) =>
    ({ setId, candidateVersion, candidateId: pick.candidateId })));
  const candidate = merged.candidate as { id: string };
  expect(run({ kind: 'preview', setId: merged.setId, candidateId: candidate.id, shotId: IDS.shot })).toMatchObject({ ok: true });
  expect(preview?.shots[0]?.camera).toMatchObject({ mode: 'manual', keys: expect.arrayContaining([expect.objectContaining({ zoom: 1.35 })]) });
  expect(preview?.shots[0]?.audioClips).toEqual(project.shots[0]?.audioClips);
  expect(editorProjectStore.getSnapshot()).toBe(initial);
  for (const source of [position, camera, sound]) expect(run({ kind: 'batch-status', setId: source.setId })).toMatchObject({ ok: true, data: { ready: 1 } });
  expect(run({ kind: 'confirm', setId: merged.setId, candidateId: candidate.id, expectedRevision })).toMatchObject({ ok: true, data: { changed: true } });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  expect(editorProjectStore.getSnapshot()?.project.shots[0]?.audioClips).toEqual(project.shots[0]?.audioClips);
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()?.project).toEqual(initial.project);
  expect(combine([position, camera])).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
  for (const setId of [merged.setId, position.setId, camera.setId, sound.setId]) run({ kind: 'release', setId });
});
