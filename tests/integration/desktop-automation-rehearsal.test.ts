import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { ProjectSchema, ShotService, type Project } from '../../src/domain';
import { buildProject, IDS } from '../unit/domain/testProject';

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

it('rehearses a formal camera and an existing audio clip across two Shots without editing the formal Project before confirmation', () => {
  const authored = new ShotService().create(buildProject(), { name: '第二镜', durationMs: 3000 });
  const shotId = authored.shots.at(-1)!.id;
  const assetId = randomUUID();
  const project = ProjectSchema.parse({ ...authored, assets: [...authored.assets,
    { id: assetId, name: '脚步', kind: 'audio', relativePath: 'assets/step.wav', mimeType: 'audio/wav', durationMs: 1000,
      metadata: { status: 'ready', warnings: [] } }] });
  editorProjectStore.open('camera-audio-rehearsal.pandastage', project);
  const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const initial = editorProjectStore.getSnapshot()!;
  let draft: Project | undefined;
  const run = (action: unknown) => {
    const request = DesktopAutomationRendererRequestSchema.parse({ sessionId: session.sessionId, requestId: randomUUID(),
      deadlineMs: Date.now() + 5_000, appVersion: 'test', command: { name: 'rehearsal', session, action } });
    return executeDesktopAutomation(request, candidate => { draft = candidate; return true; });
  };
  const planned = run({ kind: 'start', expectedRevision: initial.revision, goal: '推镜后加脚步', shotIds: [IDS.shot, shotId],
    variants: [{ label: '先紧后松', operations: [
      { name: 'camera.edit', shotId: IDS.shot, edit: { kind: 'mode', mode: 'manual' } },
      { name: 'camera.edit', shotId: IDS.shot, edit: { kind: 'key.set', timeMs: 500, changes: { zoom: 1.35 } } },
      { name: 'audio.place', shotId, assetId, role: 'sfx', startMs: 500, endMs: 900 },
    ] }] });
  if (!planned.ok) throw new Error(planned.message);
  const setId = planned.data.setId;
  const candidateId = (planned.data.candidates as Array<{ id: string }>)[0]!.id;
  expect(run({ kind: 'preview', setId, candidateId, shotId }).ok).toBe(true);
  expect(draft?.shots[0]!.camera).toMatchObject({ mode: 'manual', keys: expect.arrayContaining([expect.objectContaining({ zoom: 1.35 })]) });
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
  expect(saved.shots[0]!.camera).toEqual(draft?.shots[0]!.camera);
  expect(saved.shots.at(-1)!.audioClips[0]).toMatchObject({ assetId, startMs: 750, endMs: 1150 });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()?.project).toEqual(initial.project);
});
