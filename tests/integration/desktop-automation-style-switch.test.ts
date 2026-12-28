import { randomUUID } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { ProjectSchema, type Project } from '../../src/domain';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { readShotTake } from '../../src/domain/services/RehearsalChanges';
import { DesktopAutomationRendererRequestSchema, DesktopAutomationSocketCommandSchema } from '../../src/shared/desktop-automation-api';
import { DirectorReceiptSchema, type DirectorReceipt } from '../../src/shared/desktop-automation-director-api';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { reverseDirectorReview } from '../../src/renderer/shell/desktopAutomationDirector';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { buildBoneFixture } from '../helpers/boneTreeFixtures';
import { IDS } from '../unit/domain/testProject';

afterEach(() => editor.clear());

function fixture() {
  const f = buildBoneFixture(), [eye, head] = f.partIds;
  const rule = { id: 'look-restraint', name: '克制目光', pace: 1, spacing: 1, cameraZoom: 1, reactionMs: 150,
    intensity: 0.6, tailMs: 200, composition: 'wide' };
  const project = ProjectSchema.parse({ ...f.project, directorStyles: [rule], shots: f.project.shots.map(shot => ({
    ...shot, durationMs: 3200, camera: { mode: 'static', keys: [] },
    layers: shot.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, x: 1300, y: 450,
      source: { kind: 'asset', assetId: IDS.assetChar } } : layer),
  })) });
  const open = (p: Project) => editor.open('local-style.pandastage', ProjectSchema.parse(JSON.parse(JSON.stringify(p))));
  open(project);
  const sessionId = randomUUID(), state = () => editor.getSnapshot()!;
  const start = (offset = 0) => ({ kind: 'style-gaze-start', shotId: f.shotId, layerId: f.layerId,
    targetLayerId: IDS.layerAsset, originPartId: head, headPartIds: [head], eyePartIds: [eye],
    cueFrame: 3 + offset, segment: { startMs: frameTimeMs(offset), endMs: frameTimeMs(offset + 28) },
    holdFrames: 5, headTravel: 5, eyeTravel: 10,
    inheritedStyleId: rule.id, inheritedReactionMs: rule.reactionMs, exceptionDelayMs: 500 });
  let preview: Project | undefined;
  let generation = 0, active: number | undefined;
  function run(action: object, prior?: DirectorReceipt) {
    const session = { sessionId, projectId: project.id, instanceId: editor.getProjectInstanceId() };
    const result = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId,
      ...(prior && { directorReceipt: prior }), command: DesktopAutomationSocketCommandSchema.parse({ name: 'rehearsal', session, action }),
    }), value => { preview = value; active = ++generation; return true; },
    undefined, undefined, undefined, undefined, 'static', () => active, () => { active = undefined; });
    if (!result.ok) throw Error(result.message);
    return result.data;
  }
  function compare(input: object, prior?: DirectorReceipt) {
    const before = state(), expectedRevision = before.revision;
    const { setId, candidates } = run({ ...input, expectedRevision, ...(prior && { replaceReviewId: prior.id }) }, prior);
    const blind = candidates as { id: string; label: string }[];
    expect(blind.map(row => row.label)).toEqual(['盲看 1', '盲看 2', '盲看 3']);
    const seen = new Map<string, Project>();
    for (const { id } of blind) {
      const result = run({ kind: 'preview', setId, candidateId: id, shotId: f.shotId });
      expect(result).toMatchObject({ silent: false, previewGeneration: generation });
      seen.set(id, preview!);
      expect(run({ kind: 'close-preview', setId, expectedRevision, previewGeneration: result.previewGeneration }))
        .toMatchObject({ status: 'preview-closed' });
      run({ kind: 'intent-note', setId, candidateId: id, expectedRevision, saw: '看道具', unclear: '时机待选' });
    }
    const rows = run({ kind: 'intent-reveal', setId, expectedRevision }).candidates as typeof blind;
    expect(state()).toBe(before);
    const pick = (prefix: string) => rows.find(row => row.label.startsWith(prefix))!.id;
    return {
      seen: (prefix: string) => seen.get(pick(prefix))!,
      adopt(prefix: string, extra: object = {}) {
        const response = run({ kind: 'confirm', setId, candidateId: pick(prefix), expectedRevision, directorNote: '测试目光节拍', ...extra });
        expect(response).toMatchObject({ changed: true, revision: expectedRevision + 1 });
        return DirectorReceiptSchema.parse(JSON.parse(JSON.stringify(response.directorReceipt)));
      },
    };
  }
  const actor = (p: Project) => p.shots[0]!.layers.find(row => row.id === f.layerId)!;
  return { project, f, actor, open, start, compare, state, run };
}

it.each([false, true])('switches one gaze without erasing a second segment after reopening, existing motion=%s', existing => {
  const { state, actor, start, compare, project, open } = fixture();
  if (existing) {
    const initial = structuredClone(project);
    const motion = actor(compare(start()).seen('继承')).shotMotion!;
    actor(initial).shotMotion = { ...motion, tracks: [] };
    open(initial);
  }
  const first = compare(start()).adopt('继承');
  if (existing) expect(first.changes.some(change => change.path.length === 7)).toBe(true);
  const a = state().project;
  const second = compare(start(36)).adopt('破例');
  open(state().project);
  const ab = state().project;
  const bKeys = (p: Project) => actor(p).shotMotion!.tracks.map(t => t.keys.filter(key => key.timeMs >= frameTimeMs(36)));
  const replacement = compare(start(), first);
  expect(bKeys(replacement.seen('自由'))).toEqual(bKeys(ab));
  expect(actor(replacement.seen('自由')).shotMotion!.tracks.every(t => t.keys.every(key => key.timeMs === 0 ||
    key.timeMs >= frameTimeMs(36)))).toBe(true);
  const swapped = replacement.adopt('破例');
  expect(bKeys(state().project)).toEqual(bKeys(ab));
  expect(actor(state().project)).not.toEqual(actor(ab));
  expect(state().project.directorStyles).toEqual(project.directorStyles);
  const back = reverseDirectorReview(state().project, swapped);
  expect(back.conflicts).toEqual([]);
  expect(actor(back.project)).toEqual(actor(ab));
  expect(editor.undo()).toBe(true);
  expect(state().project).toEqual(ab);
  expect(editor.redo()).toBe(true);
  open(state().project);
  compare(start(36), second).adopt('自由');
  const onlyFirst = state().project;
  expect(bKeys(onlyFirst).flat()).toHaveLength(0);
  compare(start(), swapped).adopt('自由');
  expect(actor(state().project).shotMotion?.tracks.flatMap(row => row.keys.filter(key => key.timeMs > 0)) ?? []).toHaveLength(0);
  expect(state().project.characters).toEqual(project.characters);
  expect(state().project.shots[0]!.audioClips).toEqual(a.shots[0]!.audioClips);
});

it('rejects a stale gaze target, segment, or hand-corrected key before planning any edits', () => {
  const { state, start, compare, actor } = fixture();
  const prior = compare(start()).adopt('继承');
  expect(() => compare(start(36), prior)).toThrow(/原|旧/);
  expect(() => compare({ ...start(), eyePartIds: [] }, prior)).toThrow(/原|旧/);
  editor.editProject(current => {
    const next = structuredClone(current);
    actor(next).shotMotion!.tracks[0]!.keys[2]!.value = 2.25;
    return next;
  }, '保留手修');
  const manual = state();
  expect(() => compare(start(), prior)).toThrow(/手修/);
  expect(state()).toBe(manual);
  editor.editProject(current => {
    const next = structuredClone(current);
    delete actor(next).shotMotion;
    return next;
  }, '手动移除目光');
  expect(() => compare(start(), prior)).toThrow(/手修/);
});

it('switches and reverses only the chosen repeat, with a private Take after reopen and no source or sibling edit', () => {
  const { state, f, start, project, compare, open } = fixture();
  const sequenceId = randomUUID(), first = randomUUID(), occurrenceId = randomUUID();
  const reviewOccurrence = { shotId: f.shotId, sequenceId, occurrenceId };
  open(ProjectSchema.parse({ ...project, activeEditorialSequenceId: sequenceId,
    editorialSequences: [{ id: sequenceId, name: '两次出场', occurrences: [first, occurrenceId].map(id =>
      ({ id, shotId: f.shotId, sourceInMs: 0, sourceOutMs: 3200 })) }] }));
  const before = state().project;
  const plan = (takeId: string | null, offset = 0) => ({ ...start(offset), privateOccurrence: { sequenceId, occurrenceId, takeId } });
  const take = (p: Project) => {
    const id = p.editorialSequences![0]!.occurrences[1]!.takeId;
    const selected = p.shotTakes![0]!.takes.find(row => row.id === id)!;
    return readShotTake(p.shots[0]!, selected.overrides);
  };
  const group = compare(plan(null));
  const chosen = group.seen('继承').shots[0];
  const prior = group.adopt('继承', { reviewOccurrence });
  const adopted = state().project, id = adopted.editorialSequences![0]!.occurrences[1]!.takeId!;
  expect(id).not.toBe(adopted.shotTakes![0]!.activeId);
  expect(prior.styleChoice?.occurrence).toMatchObject({ sequenceId, occurrenceId, takeId: id, nativeTakeId: adopted.shotTakes![0]!.activeId });
  expect(take(adopted)).toEqual(chosen);
  expect(adopted.shots).toEqual(before.shots);
  expect(adopted.editorialSequences![0]!.occurrences[0]).toEqual(before.editorialSequences![0]!.occurrences[0]);
  expect(editor.undo()).toBe(true);
  expect(state().project).toEqual(before);
  open(adopted);
  expect(() => compare(plan(null), prior)).toThrow();
  const otherBeat = compare(plan(id, 36)).adopt('破例', { reviewOccurrence });
  const both = state().project;
  const changed = compare(plan(id), prior).adopt('破例', { reviewOccurrence });
  const current = state().project;
  expect(current.shots).toEqual(before.shots);
  expect(current.editorialSequences).toEqual(adopted.editorialSequences);
  expect(take(current)).not.toEqual(take(both));
  const restored = reverseDirectorReview(current, changed);
  expect(restored.conflicts).toEqual([]);
  expect(take(restored.project)).toEqual(take(both));
  expect(take(reverseDirectorReview(restored.project, otherBeat).project)).toEqual(chosen);
  const repinned = structuredClone(current);
  repinned.editorialSequences![0]!.occurrences[0]!.takeId = id;
  const refused = reverseDirectorReview(repinned, changed);
  expect(refused.conflicts.length).toBeGreaterThan(0);
  expect(refused.project).toBe(repinned);
});
