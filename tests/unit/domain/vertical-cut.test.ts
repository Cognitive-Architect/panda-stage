import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { ProjectSchema, ShotService } from '../../../src/domain';
import { saveEditorialSequence } from '../../../src/domain/services/EditorialSequenceService';
import { auditVerticalCut, forkVerticalCut, planVerticalInsert, removeVerticalInsert, verticalCutDigest, verticalCutPreview } from '../../../src/domain/services/VerticalCutService';
import { editorialClock, editorialView } from '../../../src/domain/selectors/editorialClock';
import { DesktopAutomationRendererRequestSchema } from '../../../src/shared/desktop-automation-api';
import { executeDesktopAutomation } from '../../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../../src/renderer/stores/EditorProjectStore';
import { saveAndReopenProject } from '../../helpers/saveAndReopenProject';
import { buildProject, IDS } from './testProject';

function verticalFixture() {
  const base = buildProject();
  let project = ProjectSchema.parse({ ...base, assets: base.assets.map((asset, i) => ({ ...asset, sha256: (i + 1).toString(16).repeat(64) })) });
  for (const [name, durationMs] of [['反应', 1200], ['手里鸡腿（补镜）', 1100], ['其他切口', 2000]] as const)
    project = new ShotService().create(project, { name, durationMs });
  const [left, right, insert, other] = project.shots;
  if (!left || !right || !insert || !other) throw new Error('invalid project');
  const sequenceId = randomUUID(), leftId = randomUUID(), rightId = randomUUID(), otherId = randomUUID();
  const lateCueId = randomUUID(), markerId = randomUUID();
  project = saveEditorialSequence(project, { id: sequenceId, name: '横屏完稿', occurrences: [
    { id: leftId, shotId: left.id, sourceInMs: 1600, sourceOutMs: 2800 },
    { id: rightId, shotId: right.id, sourceInMs: 100, sourceOutMs: 1100, dialogueOffsetMs: 60 },
    { id: otherId, shotId: other.id, sourceInMs: 200, sourceOutMs: 1600 },
  ], markers: [{ id: markerId, occurrenceId: rightId, timeMs: 1420, label: '原剪辑标记' }],
  reveals: [{ id: randomUUID(), name: '揭晓', audienceTargetMs: 1420, happens: { kind: 'frame', occurrenceId: rightId,
    shotId: right.id, sourceTimeMs: 320 }, knowledge: [], evidence: [], reactions: [] }],
  subtitleCues: [{ id: randomUUID(), text: '别看我', startMs: 980, endMs: 1200 }, { id: lateCueId, text: '哥看见没', startMs: 1200, endMs: 1500 }],
  audioMix: { buses: { dialogue: { gain: .95 }, music: { gain: .34 } } }, range: { startMs: 60, endMs: 2600 } });
  const input = { sourceSequenceId: sequenceId, leftId, rightId, name: '竖屏复查', orientation: 'portrait' as const,
    framing: { fit: 'cover' as const, cropPosition: .86, subtitleAnchorY: .86 }, intent: 'ordinary' as const,
    before: { direction: 'right' as const, eyeline: 'left' as const, inOut: 'holds' as const, stage: '发现线索', prop: '手持鸡腿' },
    after: { direction: 'left' as const, eyeline: 'left' as const, inOut: 'enters' as const, stage: '哥哥反应' },
    cues: [{ side: 'before' as const, kind: 'hand' as const, box: { x: .63, y: .5, width: .08, height: .08 } },
      { side: 'before' as const, kind: 'expression' as const, box: { x: .02, y: .2, width: .08, height: .1 } },
      { side: 'after' as const, kind: 'prop' as const, box: { x: .69, y: .5, width: .08, height: .08 } }],
  };
  const { orientation: _orientation, ...request } = input;
  void _orientation;
  return { project, request, insert, lateCueId, markerId, sequenceId };
}

it('keeps horizontal output, two cuts and all sound offsets independent, and removes only the native insert after reopening', async () => {
  const { project, request, insert, lateCueId, markerId, sequenceId } = verticalFixture();
  const fork = forkVerticalCut(project, request);
  expect(fork.project.shots).toEqual(project.shots);
  expect(fork.project.characters).toEqual(project.characters);
  expect(fork.project.editorialSequences![0]).toEqual(project.editorialSequences![0]);
  expect(fork.audit).toMatchObject({ cutMs: 1200, before: { timeMs: 2799, notes: request.before }, after: { timeMs: 100 } });
  expect(fork.audit.regions).toEqual(expect.arrayContaining([
    { side: 'before', kind: 'hand', evidence: 'authored-region-inside' },
    { side: 'before', kind: 'expression', evidence: 'authored-region-clipped' },
    { side: 'after', kind: 'prop', evidence: 'authored-region-inside' },
    { side: 'after', kind: 'subtitle', evidence: 'caption-present-layout-unverified' },
    { side: 'after', kind: 'expression', evidence: 'unverified' },
  ]));
  const staged = planVerticalInsert(fork.project, { sequenceId: fork.sequenceId, shotId: insert.id,
    sourceInMs: 100, sourceOutMs: 500, clarifies: '只交代手里拿着鸡腿', approved: true });
  const reopened = await saveAndReopenProject(staged.project);
  const result = reopened.editorialSequences!.find(row => row.id === fork.sequenceId)!;
  expect(result.occurrences).toHaveLength(4);
  expect(result.occurrences[2]?.dialogueOffsetMs).toBe(60);
  expect(result.subtitleCues?.find(row => row.id === lateCueId)).toMatchObject({ startMs: 1600, endMs: 1900 });
  expect(result.markers?.find(row => row.id === markerId)?.timeMs).toBe(1820);
  expect(result.reveals?.[0]).toEqual({ ...project.editorialSequences![0]!.reveals![0], audienceTargetMs: 1820 });
  expect(result.audioMix).toEqual(project.editorialSequences![0]!.audioMix);
  const landscape = verticalCutPreview(reopened, fork.sequenceId, false), portrait = verticalCutPreview(reopened, fork.sequenceId, true);
  expect(landscape.project.activeEditorialSequenceId).toBe(sequenceId);
  expect(portrait.geometry).toEqual({ width: 1080, height: 1920, fit: 'cover', cropPosition: .86, startTimeMs: 200 });
  expect(landscape.range).toEqual({ startMs: 200, endMs: 2200 });
  expect(portrait.range).toEqual({ startMs: 200, endMs: 2600 });
  expect(editorialClock(editorialView(reopened, fork.sequenceId)).spans.map(row => row.startMs)).toEqual([0, 1200, 1600, 2600]);
  const edited = saveEditorialSequence(reopened, { ...result, name: '后续重命名保留' });
  const inside = saveEditorialSequence(edited, { ...result, reveals: result.reveals!.map(row => ({ ...row, audienceTargetMs: 1300 })) });
  expect(() => removeVerticalInsert(inside, fork.sequenceId, staged.occurrenceId)).toThrow('揭晓点在补镜里');
  const linked = saveEditorialSequence(edited, { ...result, reveals: result.reveals!.map(row => ({ ...row, happens: {
    kind: 'frame', occurrenceId: staged.occurrenceId, shotId: insert.id, sourceTimeMs: 200,
  }})) });
  expect(() => removeVerticalInsert(linked, fork.sequenceId, staged.occurrenceId)).toThrow('补镜仍用于线索证据');
  const removed = removeVerticalInsert(edited, fork.sequenceId, staged.occurrenceId);
  const compare = removed.editorialSequences!.find(row => row.id === fork.sequenceId)!;
  expect(compare.name).toBe('后续重命名保留');
  expect(compare.occurrences).toEqual(fork.project.editorialSequences![1]!.occurrences);
  expect(compare.subtitleCues).toEqual(fork.project.editorialSequences![1]!.subtitleCues);
  expect(compare.reveals).toEqual(project.editorialSequences![0]!.reveals);
  expect(compare.markers).toEqual(fork.project.editorialSequences![1]!.markers);
  expect(removed.editorialSequences![0]).toEqual(project.editorialSequences![0]);
  expect(removed.shots).toEqual(project.shots);
});

it('keeps a deliberate axis break and refuses unapproved or seam-crossing edits', () => {
  const { project, request, insert } = verticalFixture();
  const preserved = forkVerticalCut(project, { ...request, intent: 'preserve-axis-break' });
  const attempt = { sequenceId: preserved.sequenceId, shotId: insert.id, sourceInMs: 0, sourceOutMs: 500,
    clarifies: '加入一镜', approved: true as const };
  expect(preserved.audit.intent).toBe('preserve-axis-break');
  expect(() => planVerticalInsert(preserved.project, attempt)).toThrow('故意越轴');
  const draft = forkVerticalCut(project, request);
  const seq = draft.project.editorialSequences!.at(-1)!;
  const across = saveEditorialSequence(draft.project, { ...seq, subtitleCues: [
    { id: randomUUID(), text: '跨切字幕', startMs: 1100, endMs: 1290 },
  ] });
  expect(() => planVerticalInsert(across, { ...attempt, sequenceId: draft.sequenceId })).toThrow('跨界');
  expect(across.editorialSequences!.at(-1)!.occurrences).toHaveLength(3);
  const moved = ProjectSchema.parse({ ...draft.project, shots: draft.project.shots.map((row, i) => i ? row : { ...row, name: '源已改' }) });
  const review = auditVerticalCut(moved, moved.editorialSequences!.at(-1)!, seq.presentations![0]!);
  expect(review.regions).toContainEqual({ side: 'before', kind: 'hand', evidence: 'stale-authored-region' });
});

it('Agent plan uses the same scoped profile and prevents changing the authorized crop when applying', () => {
  const { project, request } = verticalFixture();
  editorProjectStore.open('vertical-review.pandastage', project);
  try {
    const before = editorProjectStore.getSnapshot()!, sessionId = randomUUID();
    const session = { sessionId, projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    const run = (action: object) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({ sessionId, requestId: randomUUID(),
      deadlineMs: Date.now() + 5000, command: { name: 'editorial.vertical-cut', session, expectedRevision: before.revision, action }, appVersion: 'test',
    }), (_project, _shot, range, geometry) => range === 'project' && geometry?.cropPosition === .86);
    expect(run({ kind: 'fork.plan', request, preview: true })).toMatchObject({ ok: true, data: { status: 'planned', previewed: true } });
    expect(editorProjectStore.getSnapshot()).toBe(before);
    const expectedPlanDigest = verticalCutDigest(before.revision, request, session);
    expect(run({ kind: 'fork.apply', request: { ...request, framing: { ...request.framing, cropPosition: .4 } }, expectedPlanDigest }))
      .toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(run({ kind: 'fork.apply', request, expectedPlanDigest })).toMatchObject({ ok: false, message: expect.stringContaining('需保留') });
    const safe = { ...request, framing: { ...request.framing, fit: 'contain' as const } };
    expect(run({ kind: 'fork.apply', request: safe, expectedPlanDigest: verticalCutDigest(before.revision, safe, { ...session, instanceId: session.instanceId + 1 }) }))
      .toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(run({ kind: 'fork.apply', request: safe, expectedPlanDigest: verticalCutDigest(before.revision, safe, { ...session, projectId: randomUUID() }) }))
      .toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(run({ kind: 'fork.apply', request: safe, expectedPlanDigest: verticalCutDigest(before.revision, safe, session) }))
      .toMatchObject({ ok: true, data: { status: 'applied' } });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project).toEqual(before.project);
  } finally { editorProjectStore.clear(); }
});

it('treats source dependency changes, not just Shot edits, as stale annotations', () => {
  const { project, request } = verticalFixture();
  const fork = forkVerticalCut(project, request);
  const sequence = fork.project.editorialSequences!.at(-1)!, profile = sequence.presentations![0]!;
  const inspect = (next: typeof project) => auditVerticalCut(next, sequence, profile).regions
    .find(row => row.side === 'before' && row.kind === 'hand')?.evidence;
  expect(inspect(fork.project)).toBe('authored-region-inside');
  const unused = ProjectSchema.parse({ ...fork.project, assets: [...fork.project.assets, {
    ...fork.project.assets[0]!, id: randomUUID(), relativePath: 'assets/unrelated.png',
  }] });
  expect(inspect(unused)).toBe('authored-region-inside');
  const asset = fork.project.shots[0]!.layers.find(row => row.source.kind === 'asset')!.source;
  if (asset.kind !== 'asset') throw new Error('missing cue asset');
  const changedAsset = ProjectSchema.parse({ ...fork.project, assets: fork.project.assets.map(row => row.id !== asset.assetId ? row : {
    ...row, relativePath: 'assets/relinked.png', sha256: 'f'.repeat(64),
  }) });
  expect(changedAsset.shots[0]).toEqual(fork.project.shots[0]);
  expect(inspect(changedAsset)).toBe('stale-authored-region');
  const changedRig = ProjectSchema.parse({ ...fork.project, characters: fork.project.characters.map(row => row.mode !== 'single-image' ? row : ({
    ...row, baseAssetId: IDS.assetChar2, expressions: row.expressions.map(expression => expression.id === row.defaultExpressionId
      ? { ...expression, assetId: IDS.assetChar2 } : expression),
  })) });
  expect(changedRig.shots[0]).toEqual(fork.project.shots[0]);
  expect(inspect(changedRig)).toBe('stale-authored-region');
  const missingVersion = ProjectSchema.parse({ ...project, assets: project.assets.map(row => ({ ...row, sha256: undefined })) });
  const unknown = forkVerticalCut(missingVersion, request);
  expect(unknown.audit.regions).toContainEqual({ side: 'before', kind: 'hand', evidence: 'unverified-visual-source' });
});

it('rejects a later synthetic placeholder at the insertion instead of claiming a verified cut', () => {
  const { project, request, insert } = verticalFixture();
  const fork = forkVerticalCut(project, request);
  const withInsert = planVerticalInsert(fork.project, { sequenceId: fork.sequenceId, shotId: insert.id,
    sourceInMs: 0, sourceOutMs: 500, clarifies: '确认手里鸡腿', approved: true });
  const old = withInsert.project.editorialSequences!.at(-1)!;
  const altered = saveEditorialSequence(withInsert.project, { ...old, occurrences: old.occurrences.map(row =>
    row.id === withInsert.occurrenceId ? { ...row, exchange: { gap: true } } : row) });
  expect(() => verticalCutPreview(altered, withInsert.sequenceId, true)).toThrow('占位');
  expect(() => removeVerticalInsert(altered, withInsert.sequenceId, withInsert.occurrenceId)).toThrow('占位');
});
