import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { shotTakeOverrides } from '../../src/domain/services/RehearsalChanges';
import { createRehearsalDraftStore } from '../../src/main/ipc/desktop-automation-rehearsal-drafts';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { RehearsalDraftSchema } from '../../src/shared/desktop-automation-rehearsal-api';
import { buildProject, IDS } from './domain/testProject';

function repeatedProp() {
  const project = buildProject();
  const sequenceId = crypto.randomUUID(), occurrenceId = crypto.randomUUID();
  const input = { projectId: project.id, sequenceId, occurrenceId, shotId: IDS.shot, layerId: IDS.layerAsset,
    property: 'transform.offsetX' as const, keyTimeMs: 708, startMs: 500, endMs: 1001, value: 460,
    protectedRanges: [{ startMs: 0, endMs: 330 }] };
  const prop = project.shots[0]!.layers.find(layer => layer.id === input.layerId)!;
  prop.shotMotion = { tracks: [{ target: { kind: 'layer', layerId: prop.id }, property: input.property,
    keys: [0, 500, 708, 1000].map(timeMs => ({ timeMs, value: timeMs === 708 ? 341 : 240, interpolationToNext: 'linear' })) }] };
  const activeId = crypto.randomUUID(), takeId = crypto.randomUUID();
  const shot = project.shots[0]!;
  const renamed = { ...shot, layers: shot.layers.map(layer => layer.id === input.layerId ? { ...layer, name: '第二只袋' } : layer) };
  return { input, project: ProjectSchema.parse({ ...project, activeEditorialSequenceId: sequenceId,
    shotTakes: [{ shotId: input.shotId, activeId, takes: [{ id: activeId, name: '原镜', overrides: [] },
      { id: takeId, name: '摔门', overrides: shotTakeOverrides(shot, renamed) }] }],
    editorialSequences: [{ id: sequenceId, name: '重复出场', occurrences: [crypto.randomUUID(), occurrenceId].map(id =>
      ({ id, shotId: input.shotId, sourceInMs: 0, sourceOutMs: 2000, ...(id === occurrenceId && { takeId }) })) }] }) };
}

it('keeps a return with its reviewed second appearance and protection after reopening (#2247)', async () => {
  const { project, input } = repeatedProp();
  const folder = await mkdtemp(join(tmpdir(), 'panda-return-'));
  const store = createRehearsalDraftStore(folder);
  const sessionId = crypto.randomUUID();
  const revision = () => editorProjectStore.getSnapshot()!.revision;
  const dispatch = (action: object, rehearsalDraft?: unknown) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    requestId: crypto.randomUUID(), sessionId, deadlineMs: Date.now() + 5000, appVersion: 'test', rehearsalDraft,
    command: { name: 'rehearsal', session: { sessionId, projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! },
      action: { expectedRevision: revision(), ...action } },
  }), () => true);
  const run = (action: object, draft?: unknown) => {
    const reply = dispatch(action, draft);
    if (!reply.ok) throw Error(reply.message);
    return reply.data;
  };
  editorProjectStore.open(folder, project);
  try {
    const { setId } = run({ kind: 'occurrence-key-start', input });
    const review = { kind: 'occurrence-key-review', setId };
    const { candidateTakeId } = run({ ...review, preview: 'original' });
    const reason = '保留落点，只试晚两帧';
    const reject = { kind: 'retain', setId, candidateId: setId, returnReview: { candidateTakeId, reason } };
    expect(dispatch(reject)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    const viewed = run({ ...review, preview: 'candidate' });
    expect(dispatch({ ...reject, returnReview: { reason, candidateTakeId: crypto.randomUUID() } })).toMatchObject({ ok: false });
    const draft = RehearsalDraftSchema.parse(run(reject).retainedDraft);
    expect(draft.occurrenceKeyArchive).toMatchObject({ decision: 'returned', input, baselineRevision: revision(),
      returnReview: { candidateTakeId, reason, sample: viewed.comparisonSample, originalValue: 341, layerName: '第二只袋', takeName: '摔门' } });
    expect(draft.occurrenceKeyComparison?.candidateTakeId).toBe(candidateTakeId);
    expect(dispatch({ kind: 'occurrence-key-accept', setId, candidateTakeId, confirm: true })).toMatchObject({ ok: false });
    expect(run(reject).retainedDraft).toEqual(draft);
    expect(editorProjectStore.getSnapshot()!.project).toEqual(project);
    await store.retain(project.id, folder, draft);
    editorProjectStore.clear();
    editorProjectStore.open(folder, structuredClone(project));
    const saved = await store.resume(project.id, folder, draft.id);
    const resume = { kind: 'resume', draftId: draft.id };
    expect(run(resume, saved)).toMatchObject({ status: 'occurrence-key-archive', archive: draft.occurrenceKeyArchive,
      currentTarget: { layerId: input.layerId, layerName: '第二只袋', takeName: '摔门', value: 341, sourceTimeMs: 708 } });
    const keysOf = (model: typeof project) => model.shots[0]!.layers.find(row => row.id === input.layerId)!
      .shotMotion!.tracks.find(track => track.property === input.property)!.keys;
    const changed = structuredClone(project);
    keysOf(changed).find(key => key.timeMs === input.keyTimeMs)!.value = 400;
    editorProjectStore.editProject(() => changed, '改动同一横移键');
    const withPin = editorProjectStore.getSnapshot()!.project;
    expect(run(resume, saved)).toMatchObject({ archive: draft.occurrenceKeyArchive,
      currentTarget: { layerName: '第二只袋', value: 341 }, previewAvailable: false });
    expect(editorProjectStore.getSnapshot()!.project).toBe(withPin);
    const shortened = structuredClone(withPin);
    const sequence = shortened.editorialSequences!.find(row => row.id === input.sequenceId)!;
    delete sequence.occurrences.find(row => row.id === input.occurrenceId)!.takeId;
    keysOf(shortened).pop();
    editorProjectStore.editProject(() => shortened, '切回原镜，删掉后一键');
    expect(run(resume, saved)).toMatchObject({ currentTarget: { layerName: '道具', value: 400, sourceTimeMs: 708 }, previewAvailable: false });
  } finally { editorProjectStore.clear(); await rm(folder, { force: true, recursive: true }); }
});
