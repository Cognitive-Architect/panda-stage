import { withdrawScriptRework } from '../../src/domain/scene/scriptReworkWithdrawal';
import { describe, expect, it } from 'vitest';
import { CharacterService, ProjectSchema, planScriptPerformance, type Project } from '../../src/domain';
import {
  applyGenesisScriptUpdate, captureGenesisScriptSource, planGenesisScriptUpdate,
} from '../../src/domain/scene/genesisScriptUpdate';
import { DialogueService } from '../../src/domain/services/DialogueService';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { buildProject, IDS } from './domain/testProject';

const one = `镜头：开场
背景：背景
出场：熊猫
时长：4s
对白：
熊猫：开门。
熊猫：请进。
表演：
2｜淡出｜偏移=+200ms｜时长=400ms`;
const two = `${one}
---
镜头：转场
背景：背景
出场：熊猫
时长：4s
对白：
熊猫：等会儿见。`;
const dialogue = new DialogueService();

function fresh(project: Project, script: string, spans: Readonly<Record<string, number>> = {}) {
  const copy = { ...project, shots: [] };
  const first = planScriptPerformance(copy, script, { bindSpeakerInstances: true });
  return planScriptPerformance(copy, script, { bindSpeakerInstances: true, previousDialogueRows: first.dialogueDraftRows,
    overrides: { dialogueDurationByDraftRowId: Object.fromEntries(first.dialogues.flatMap(line =>
      spans[String(line.ordinal)] === undefined ? [] : [[line.draftRowId, spans[String(line.ordinal)]!]])) } });
}

function seed(script = two, spans: Readonly<Record<string, number>> = { 1: 600, 2: 700, 3: 700 }) {
  const empty = buildProject();
  const plan = fresh(empty, script, spans);
  if (!plan.candidateProject || plan.hasIssues) throw new Error('Invalid fixture: ' + JSON.stringify(plan.performances));
  const project = ProjectSchema.parse(JSON.parse(JSON.stringify(captureGenesisScriptSource(plan))));
  return { project, source: project.genesisScriptSources![0]! };
}

describe('Genesis incremental script generation', () => {
  it('updates explicitly chosen formal rows after reopen, preserves manual work, and follows A anchors in formal output', () => {
    const { project, source } = seed();
    const [first, second] = source.shots;
    const [older, later] = first!.dialogues;
    const current = dialogue.update(project, { shotId: first!.shotId, dialogueId: older!.dialogueId, text: '人工原文。' });
    const unchanged = structuredClone(current);
    const desired = fresh(current, one.replace('开门。', '剧本新词。').replace('请进。', '请进门。'), { 1: 850, 2: 700 });
    const plan = planGenesisScriptUpdate(current, desired, {
      sourceId: source.id, blocks: { 1: first!.shotId }, dialogues: { 1: older!.dialogueId, 2: later!.dialogueId },
      performances: { [desired.performances[0]!.directiveId]: first!.performances[0]!.id },
    });
    expect(current).toEqual(unchanged); // a plan cannot mutate the live Project or its baseline
    expect(plan.hasIssues).toBe(true);
    expect(plan.rows.find(row => row.targetId === older!.dialogueId)).toMatchObject({
      status: 'update', details: ['对白文字也被手改，保留原文。'],
    });
    const next = applyGenesisScriptUpdate(current, plan);
    const opened = ProjectSchema.parse(JSON.parse(JSON.stringify(next)));
    const originalShot = current.shots.find(shot => shot.id === first!.shotId)!;
    const after = opened.shots.find(shot => shot.id === first!.shotId)!;
    const layerId = after.timelineEvents[0]!.layerId;
    expect(after.dialogues.map(line => [line.id, line.text, line.startMs, line.endMs])).toEqual([
      [older!.dialogueId, '人工原文。', 0, 850],
      [later!.dialogueId, '请进门。', 850, 1550],
    ]);
    expect(after.timelineEvents[0]).toMatchObject({ id: originalShot.timelineEvents[0]!.id, startMs: 1050, endMs: 1450 });
    expect(evaluateExportShotAtTime(current, originalShot, 1000).layers.find(layer => layer.id === layerId)!.opacity).toBeLessThan(1);
    expect(evaluateExportShotAtTime(opened, after, 1000).layers.find(layer => layer.id === layerId)!.opacity).toBe(1);
    expect(opened.shots.find(shot => shot.id === second!.shotId)).toEqual(current.shots.find(shot => shot.id === second!.shotId));
    expect(() => applyGenesisScriptUpdate(dialogue.update(current, {
      shotId: first!.shotId, dialogueId: older!.dialogueId, text: '过期测试。',
    }), plan)).toThrow(/重新预览/);
  });

  it('does not reinterpret existing manually arranged time, recording crop or anchors as new script edits', () => {
    const { project, source } = seed(one, { 1: 800, 2: 700 });
    const [old] = source.shots;
    const before = project.shots.find(shot => shot.id === old!.shotId)!;
    const [left, right] = before.dialogues;
    const asset = { id: crypto.randomUUID(), name: '已裁切录音', kind: 'audio' as const,
      relativePath: 'assets/voice.wav', mimeType: 'audio/wav', durationMs: 1000, sha256: 'a'.repeat(64) };
    const voiced = dialogue.bindAudio(ProjectSchema.parse({ ...project, assets: [...project.assets, asset] }), {
      shotId: before.id, dialogueId: left!.id, assetId: asset.id, sourceStartMs: 80, sourceEndMs: 450,
    });
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(voiced)));
    const live = reopened.shots.find(shot => shot.id === before.id)!;
    const desired = fresh(reopened, one.replace('请进。', '请进门，谢谢。'));
    const req = { sourceId: source.id, blocks: { 1: before.id }, dialogues: { 1: left!.id, 2: right!.id },
      performances: { [desired.performances[0]!.directiveId]: old!.performances[0]!.id } };
    const next = applyGenesisScriptUpdate(reopened, planGenesisScriptUpdate(reopened, desired, req));
    const after = next.shots.find(shot => shot.id === before.id)!;
    expect(after.dialogues).toEqual([live.dialogues[0], { ...live.dialogues[1], text: '请进门，谢谢。' }]);
    expect(after.dialogues[0]).toMatchObject({ endMs: 800, audioDurationMode: 'manual' });
    expect(after.audioClips).toEqual(live.audioClips);
    expect(after.audioClips[0]).toMatchObject({ assetId: asset.id, offsetMs: 80, startMs: 0, endMs: 370 });
    expect(after.timelineEvents).toEqual(live.timelineEvents);
    expect(after.dialogueAnchors).toEqual(live.dialogueAnchors);
    expect(planGenesisScriptUpdate(next, fresh(next, desired.rawInput), req).project).toBe(next);
  });

  it('only reestimates eligible silent lines on explicit request and keeps their timing mode', () => {
    const { project, source } = seed(one, { 1: 800 });
    const [base] = source.shots;
    const shot = project.shots.find(item => item.id === base!.shotId)!;
    const [manual, automatic] = shot.dialogues;
    const desired = fresh(project, one.replace('请进。', '请进门慢慢说，等一会儿再把话说完。'));
    const req = { sourceId: source.id, blocks: { 1: shot.id }, dialogues: { 1: manual!.id, 2: automatic!.id },
      performances: { [desired.performances[0]!.directiveId]: base!.performances[0]!.id } };
    const kept = planGenesisScriptUpdate(project, desired, req).project.shots.find(item => item.id === shot.id)!;
    const accepted = planGenesisScriptUpdate(project, desired, { ...req, reestimateDialogueTiming: true }).project
      .shots.find(item => item.id === shot.id)!;
    expect(kept.dialogues[1]!.endMs).toBe(automatic!.endMs);
    expect(accepted.dialogues[1]!.startMs).toBe(automatic!.startMs);
    expect(accepted.dialogues[1]!.endMs).toBeGreaterThan(automatic!.endMs);
    expect(accepted.dialogues[1]!.audioDurationMode).toBe(automatic!.audioDurationMode);
    expect(accepted.dialogues[0]).toEqual(manual);
  });

  it('reports ambiguity instead of matching by row or text, and does not duplicate a confirmed new line', () => {
    const { project, source } = seed(one.split('表演：')[0]!.replace('请进。', '开门。'));
    const [first] = source.shots;
    const [left, right] = first!.dialogues;
    const script = one.split('表演：')[0]!.replace('请进。', '开门。').trim() + '\n熊猫：新台词。';
    const desired = fresh(project, script, { 1: 600, 2: 700, 3: 700 });
    const unconfirmed = planGenesisScriptUpdate(project, desired, { sourceId: source.id, blocks: { 1: first!.shotId } });
    expect(unconfirmed.project).toBe(project);
    expect(unconfirmed.rows.find(row => row.kind === 'dialogue')).toMatchObject({
      status: 'ambiguous', candidates: [{ id: left!.dialogueId, label: '开门。' }, { id: right!.dialogueId, label: '开门。' }],
    });
    const request = { sourceId: source.id, blocks: { 1: first!.shotId },
      dialogues: { 1: left!.dialogueId, 2: right!.dialogueId, 3: null }, revisionKey: 'same-published-script' };
    const applied = applyGenesisScriptUpdate(project, planGenesisScriptUpdate(project, desired, request));
    expect(applied.shots.find(shot => shot.id === first!.shotId)!.dialogues).toHaveLength(3);
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(applied)));
    const repeat = planGenesisScriptUpdate(reopened, fresh(reopened, script, { 1: 600, 2: 700, 3: 700 }), request);
    expect(repeat.changed).toBe(false);
    expect(repeat.project).toBe(reopened);
    expect(repeat.rows.filter(row => row.status === 'add')).toEqual([]);
  });

  it('only automatically reuses an exact confirmed script revision and blocks both duplicate target claims', () => {
    const initial = fresh(buildProject(), one, { 1: 600, 2: 700 });
    const project = captureGenesisScriptSource(initial, crypto.randomUUID(), 'confirmed-original')!;
    const source = project.genesisScriptSources![0]!;
    const [first] = source.shots;
    const [left, right] = first!.dialogues;
    const exact = planGenesisScriptUpdate(project, fresh(project, one, { 1: 600, 2: 700 }), {
      sourceId: source.id, revisionKey: 'confirmed-original',
    });
    expect(exact.hasIssues).toBe(false);
    expect(exact.project).toBe(project);
    expect(exact.rows.map(row => row.targetId)).toEqual([first!.shotId, left!.dialogueId,
      right!.dialogueId, first!.performances[0]!.id]);

    const next = fresh(project, one.replace('开门。', '同一条被两行认领。'), { 1: 600, 2: 700 });
    const conflicts = planGenesisScriptUpdate(project, next, {
      sourceId: source.id, revisionKey: 'new-edit', blocks: { 1: first!.shotId },
      dialogues: { 1: left!.dialogueId, 2: left!.dialogueId },
    });
    expect(conflicts.project).toBe(project);
    expect(conflicts.rows.filter(row => row.kind === 'dialogue').map(row => row.status)).toEqual(['conflict', 'conflict', 'remove-candidate', 'remove-candidate']);
  });

  it('remembers clean unchanged mapped rows when another row is actually adopted, without advancing unselected baselines', () => {
    const { project, source } = seed();
    const [first, second] = source.shots;
    const script = two.replace('等会儿见。', '稍后再见。');
    const desired = fresh(project, script, { 1: 600, 2: 700, 3: 700 });
    const request = { sourceId: source.id, revisionKey: 'updated-sheet',
      blocks: { 1: first!.shotId, 2: second!.shotId },
      dialogues: { 1: first!.dialogues[0]!.dialogueId, 2: first!.dialogues[1]!.dialogueId, 3: second!.dialogues[0]!.dialogueId },
      performances: { [desired.performances[0]!.directiveId]: first!.performances[0]!.id } };
    const result = planGenesisScriptUpdate(project, desired, request);
    expect(result.hasIssues).toBe(false);
    expect(result.changedShotIds).toEqual([second!.shotId]);
    expect(result.project.shots[0]).toEqual(project.shots[0]);
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(result.project)));
    const replay = planGenesisScriptUpdate(reopened, fresh(reopened, script, { 1: 600, 2: 700, 3: 700 }), {
      sourceId: source.id, revisionKey: request.revisionKey,
    });
    expect(replay.hasIssues).toBe(false);
    expect(replay.project).toBe(reopened);
    expect(replay.rows.map(row => row.status)).toEqual(['noop', 'noop', 'noop', 'noop', 'noop', 'noop']);
    expect(replay.rows.map(row => row.targetId)).toEqual(result.rows.map(row => row.targetId));

    const onlyChanged = planGenesisScriptUpdate(project, desired, { ...request,
      selected: [result.rows.find(row => row.targetId === second!.dialogues[0]!.dialogueId)!.key] });
    const onlySource = onlyChanged.project.genesisScriptSources![0]!;
    expect(onlySource.shots.find(row => row.shotId === first!.shotId)).toEqual(first);
    const noContentChange = planGenesisScriptUpdate(project, desired, { ...request, selected: ['block:1'] });
    expect(noContentChange.project).toBe(project);
  });

  it('rejects partial same-revision remaps without stealing an unselected receipt or changing sibling identities', () => {
    const script = two.replace('请进。', '开门。');
    const initial = fresh(buildProject(), script, { 1: 600, 2: 700, 3: 700 });
    const project = captureGenesisScriptSource(initial, crypto.randomUUID(), 'identity-revision')!;
    const source = project.genesisScriptSources![0]!;
    const [first, second] = source.shots;
    const desired = fresh(project, script, { 1: 600, 2: 700, 3: 700 });
    const [left, right] = first!.dialogues;
    const rowKey = 'dialogue:' + desired.dialogues[0]!.draftRowId;
    // Both rows have identical text. The first row is already confirmed; a
    // partial explicit remap may not claim the other formal identity.
    const wrong = planGenesisScriptUpdate(project, desired, { sourceId: source.id, revisionKey: 'identity-revision',
      dialogues: { [desired.dialogues[0]!.draftRowId]: right!.dialogueId }, selected: [rowKey] });
    expect(wrong.rows.find(row => row.key === rowKey)).toMatchObject({ status: 'conflict', targetId: right!.dialogueId });
    expect(wrong.project).toBe(project);

    const wrongShot = planGenesisScriptUpdate(project, desired, { sourceId: source.id, revisionKey: 'identity-revision',
      blocks: { 1: second!.shotId }, selected: ['block:1'] });
    expect(wrongShot.rows.find(row => row.key === 'block:1')).toMatchObject({ status: 'conflict', targetId: second!.shotId });
    expect(wrongShot.project).toBe(project);

    const directiveId = desired.performances[0]!.directiveId;
    const wrongPerformance = planGenesisScriptUpdate(project, desired, { sourceId: source.id, revisionKey: 'identity-revision',
      performances: { [directiveId]: null }, selected: ['performance:' + directiveId] });
    expect(wrongPerformance.rows.find(row => row.key === 'performance:' + directiveId)).toMatchObject({ status: 'conflict' });
    expect(wrongPerformance.project).toBe(project);

    const replay = planGenesisScriptUpdate(project, desired, { sourceId: source.id, revisionKey: 'identity-revision' });
    expect(replay.hasIssues).toBe(false);
    expect(replay.project).toBe(project);
    expect(replay.rows.filter(row => row.kind === 'dialogue')[0]!.targetId).toBe(left!.dialogueId);
  });

  it('preserves an already adopted occurrence when a partial same-revision remap is submitted with a real sibling edit', () => {
    const { project, source } = seed(two.replace('请进。', '开门。'));
    const [first, second] = source.shots;
    const [left, right] = first!.dialogues;
    const script = two.replace('开门。', '请进。').replace('等会儿见。', '稍后再见。');
    const desired = fresh(project, script, { 1: 600, 2: 700, 3: 700 });
    const request = { sourceId: source.id, revisionKey: 'partial-adoption',
      blocks: { 1: first!.shotId, 2: second!.shotId },
      dialogues: { 1: left!.dialogueId, 2: right!.dialogueId, 3: second!.dialogues[0]!.dialogueId } };
    const firstKey = 'dialogue:' + desired.dialogues[0]!.draftRowId;
    const firstAdoption = planGenesisScriptUpdate(project, desired, { ...request, selected: [firstKey] });
    expect(firstAdoption.project.shots[0]!.dialogues[0]!.text).toBe('请进。');
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(firstAdoption.project)));
    const updatedPlan = fresh(reopened, script, { 1: 600, 2: 700, 3: 700 });
    const remap = planGenesisScriptUpdate(reopened, updatedPlan, { ...request,
      dialogues: { 1: right!.dialogueId, 3: second!.dialogues[0]!.dialogueId },
      selected: [firstKey, 'dialogue:' + updatedPlan.dialogues[2]!.draftRowId] });
    expect(remap.rows.find(row => row.key === firstKey)).toMatchObject({ status: 'conflict' });
    expect(remap.changedShotIds).toEqual([second!.shotId]);
    const saved = remap.project.genesisScriptSources![0]!;
    expect(saved.shots[0]).toEqual(reopened.genesisScriptSources![0]!.shots[0]);
    expect(remap.project.shots[0]).toEqual(reopened.shots[0]);
    expect(remap.project.shots[1]!.dialogues[0]!.text).toBe('稍后再见。');
  });

  it('lists removal candidates, refuses to delete hand-edited or unowned content, and only applies the selected legal deletion', () => {
    const base = one.split('表演：')[0]!.trim() + '\n熊猫：需要移除。';
    const { project, source } = seed(base);
    const [first] = source.shots;
    const [left, right, last] = first!.dialogues;
    const current = dialogue.update(project, { shotId: first!.shotId, dialogueId: right!.dialogueId, subtitleHidden: true });
    const without = base.split('\n').slice(0, -2).join('\n');
    const desired = fresh(current, without, { 1: 600 });
    const request = { sourceId: source.id, blocks: { 1: first!.shotId }, dialogues: { 1: left!.dialogueId } };
    const preview = planGenesisScriptUpdate(current, desired, request);
    expect(preview.project).toBe(current);
    expect(preview.rows.filter(row => row.status === 'remove-candidate').map(row => row.targetId)).toEqual([right!.dialogueId, last!.dialogueId]);
    const applied = planGenesisScriptUpdate(current, desired, { ...request, removals: [last!.dialogueId, right!.dialogueId] });
    expect(applied.rows.find(row => row.targetId === right!.dialogueId)?.status).toBe('conflict');
    expect(applied.rows.find(row => row.targetId === last!.dialogueId)?.status).toBe('remove');
    expect(applied.project.shots.find(shot => shot.id === first!.shotId)!.dialogues.map(line => line.id))
      .toEqual([left!.dialogueId, right!.dialogueId]);
  });

  it('replaces an untouched generated image background in place, while preserving a hand-edited background', () => {
    const original = buildProject();
    const image = original.assets.find(asset => asset.kind === 'image' && asset.name === '背景')!;
    const replacement = { ...image, id: crypto.randomUUID(), name: '新背景', sha256: 'b'.repeat(64) };
    const { sourceText, seedText } = { sourceText: one.replace('背景：背景', '背景：新背景'), seedText: one };
    const created = fresh(ProjectSchema.parse({ ...original, assets: [...original.assets, replacement] }), seedText, { 1: 600, 2: 700 });
    const project = captureGenesisScriptSource(created)!;
    const source = project.genesisScriptSources![0]!;
    const [first] = source.shots;
    const req = { sourceId: source.id, blocks: { 1: first!.shotId }, selected: ['block:1'] };
    const before = project.shots.find(shot => shot.id === first!.shotId)!;
    const beforeLayer = before.layers.find(layer => layer.id === before.backgroundLayerId)!;
    const desired = fresh(project, sourceText, { 1: 600, 2: 700 });
    const plan = planGenesisScriptUpdate(project, desired, req);
    const after = plan.project.shots.find(shot => shot.id === before.id)!;
    expect(plan.rows[0]?.status).toBe('update');
    expect(after.backgroundLayerId).toBe(beforeLayer.id);
    expect(after.layers.find(layer => layer.id === beforeLayer.id)).toEqual({ ...beforeLayer, source: { kind: 'asset', assetId: replacement.id } });
    expect(after.layers.filter(layer => layer.id !== beforeLayer.id)).toEqual(before.layers.filter(layer => layer.id !== beforeLayer.id));

    const manual = ProjectSchema.parse({ ...project, shots: project.shots.map(shot => shot.id !== before.id ? shot : {
      ...shot, layers: shot.layers.map(layer => layer.id !== beforeLayer.id ? layer : { ...layer, name: '手动布景' }),
    }) });
    const conflict = planGenesisScriptUpdate(manual, fresh(manual, sourceText, { 1: 600, 2: 700 }), req);
    expect(conflict.project).toBe(manual);
    expect(conflict.rows[0]).toMatchObject({ status: 'conflict', details: ['原背景已手改、结构不兼容或归属不足，保留当前镜头背景。'] });
  });

  it('recomputes a dialogue follow on the current actor while protecting hand-edited camera keys', () => {
    const follow = one.replace('2｜淡出｜偏移=+200ms｜时长=400ms', '1｜运镜｜预设=跟随｜目标=角色1｜偏移=250ms｜时长=500ms');
    const { project, source } = seed(follow);
    const first = source.shots[0]!;
    const before = project.shots.find(shot => shot.id === first.shotId)!;
    const target = before.layers.find(layer => layer.source.kind === 'character')!;
    expect(first.performances[0]?.layerId).toBe(target.id);
    const desired = fresh(project, follow.replace('时长=500ms', '时长=750ms'), { 1: 600, 2: 700 });
    const request = { sourceId: source.id, blocks: { 1: first.shotId }, dialogues: { 1: first.dialogues[0]!.dialogueId, 2: first.dialogues[1]!.dialogueId },
      performances: { [desired.performances[0]!.directiveId]: first.performances[0]!.id } };
    const plan = planGenesisScriptUpdate(project, desired, request);
    expect(plan.rows.find(row => row.kind === 'performance')?.status).toBe('update');
    expect(plan.project.shots.find(shot => shot.id === first.shotId)?.camera?.keys.at(-1)?.timeMs).toBe(1000);
    const edited = structuredClone(project);
    const camera = edited.shots.find(shot => shot.id === first.shotId)!.camera!;
    camera.keys.find(key => key.timeMs === 250)!.centerX += 20;
    const guarded = planGenesisScriptUpdate(edited, desired, request);
    expect(guarded.rows.find(row => row.kind === 'performance')?.status).toBe('conflict');
    expect(guarded.project.shots.find(shot => shot.id === first.shotId)?.camera).toEqual(camera);
  });

  it('replans a leading follow when only the later actor move changes and remains stable on replay', () => {
    const input = one.replace('2｜淡出｜偏移=+200ms｜时长=400ms',
      '1｜跟拍｜目标=角色1｜偏移=250ms｜时长=1500ms\n1｜移动｜目标=角色1｜x=450｜y=540｜偏移=250ms｜时长=1000ms');
    const { project, source } = seed(input);
    const original = source.shots[0]!;
    const next = input.replace('x=450', 'x=1300');
    const desired = fresh(project, next, { 1: 600, 2: 700 });
    const request = { sourceId: source.id, blocks: { 1: original.shotId },
      dialogues: { 1: original.dialogues[0]!.dialogueId, 2: original.dialogues[1]!.dialogueId },
      performances: Object.fromEntries(desired.performances.map((row, i) => [row.directiveId, original.performances[i]!.id])) };
    const plan = planGenesisScriptUpdate(project, desired, request);
    expect(plan.rows.filter(row => row.kind === 'performance').map(row => row.status)).toEqual(['update', 'update']);
    const updated = plan.project.shots.find(shot => shot.id === original.shotId)!;
    const expected = desired.candidateProject!.shots.at(-1)!.camera!.keys;
    expect(updated.camera!.keys.map(key => key.centerX)).toEqual(expected.map(key => key.centerX));
    const edited = structuredClone(project);
    const hand = edited.shots.find(shot => shot.id === original.shotId)!.camera!;
    hand.keys.find(key => key.timeMs === 250)!.centerX += 20;
    const kept = planGenesisScriptUpdate(edited, desired, request);
    expect(kept.rows.filter(row => row.kind === 'performance').map(row => row.status)).toEqual(['retained', 'update']);
    expect(kept.project.shots.find(shot => shot.id === original.shotId)?.camera).toEqual(hand);
    const replay = planGenesisScriptUpdate(plan.project, fresh(plan.project, next, { 1: 600, 2: 700 }), request);
    expect(replay.rows.filter(row => row.kind === 'performance').map(row => row.status)).toEqual(['noop', 'noop']);
  });

  it('moves the held frame with a follow when the director shifts a cut earlier', () => {
    const script = one.replace('2｜淡出｜偏移=+200ms｜时长=400ms',
      '1｜推近｜偏移=250ms｜时长=250ms\n1｜跟拍｜目标=角色1｜偏移=1000ms｜时长=500ms');
    const { project, source } = seed(script);
    const block = source.shots[0]!;
    const desired = fresh(project, script.replace('偏移=1000ms', '偏移=750ms'), { 1: 600, 2: 700 });
    const request = { sourceId: source.id, blocks: { 1: block.shotId },
      dialogues: { 1: block.dialogues[0]!.dialogueId, 2: block.dialogues[1]!.dialogueId },
      performances: Object.fromEntries(desired.performances.map((row, i) => [row.directiveId, block.performances[i]!.id])) };
    const plan = planGenesisScriptUpdate(project, desired, request);
    expect(plan.rows.filter(row => row.kind === 'performance').map(row => row.status)).toEqual(['noop', 'update']);
    const keys = plan.project.shots.find(shot => shot.id === block.shotId)!.camera!.keys;
    expect(keys.map(key => key.timeMs)).toEqual([250, 500, 708, 750, 1250]);
    expect(keys[2]!.dialogueAnchorId).toBeTruthy();
    expect(keys[2]!.dialogueAnchorId).toBe(keys[3]!.dialogueAnchorId);
    const manual = structuredClone(project);
    const hand = manual.shots.find(shot => shot.id === block.shotId)!.camera!;
    hand.keys.find(key => key.timeMs === 958)!.centerX += 20;
    const kept = planGenesisScriptUpdate(manual, desired, request);
    expect(kept.rows.filter(row => row.kind === 'performance').at(-1)?.status).toBe('conflict');
    expect(kept.project.shots.find(shot => shot.id === block.shotId)?.camera).toEqual(hand);
  });

  it('changes only an existing generated camera group and preserves its authoritative anchor identity', () => {
    const camera = one.replace('2｜淡出｜偏移=+200ms｜时长=400ms', '1｜运镜｜预设=推近｜偏移=250ms｜时长=500ms');
    const { project, source } = seed(camera);
    const [first] = source.shots;
    const [left, right] = first!.dialogues;
    const before = project.shots.find(shot => shot.id === first!.shotId)!;
    const oldAnchor = before.dialogueAnchors![0]!;
    const desired = fresh(project, camera.replace('时长=500ms', '时长=750ms'), { 1: 600, 2: 700 });
    const plan = planGenesisScriptUpdate(project, desired, {
      sourceId: source.id, blocks: { 1: first!.shotId }, dialogues: { 1: left!.dialogueId, 2: right!.dialogueId },
      performances: { [desired.performances[0]!.directiveId]: first!.performances[0]!.id },
    });
    expect(plan.rows.find(row => row.kind === 'performance')?.status).toBe('update');
    const after = plan.project.shots.find(shot => shot.id === first!.shotId)!;
    expect(after.camera?.keys.map(key => [key.timeMs, key.dialogueAnchorId])).toEqual([[250, oldAnchor.id], [1000, oldAnchor.id]]);
    expect(after.dialogueAnchors?.map(anchor => [anchor.id, anchor.dialogueId])).toEqual([[oldAnchor.id, left!.dialogueId]]);
  });
});

it('does not call a different formal performer a noop when the beat itself is unchanged', () => {
  const start = new CharacterService().create(buildProject(), { name: '听众', expressions: [{ name: '默认', assetId: IDS.assetChar }] });
  const script = one.replace('出场：熊猫', '出场：熊猫、听众').replace('偏移=+200ms', '目标=角色1｜偏移=+200ms');
  const live = ProjectSchema.parse(JSON.parse(JSON.stringify(captureGenesisScriptSource(fresh(start, script)))));
  const source = live.genesisScriptSources![0]!;
  const owner = source.shots[0]!;
  const make = (input: string) => {
    const desired = fresh(live, input);
    return planGenesisScriptUpdate(live, desired, {
      sourceId: source.id, blocks: { 1: owner.shotId },
      dialogues: Object.fromEntries(owner.dialogues.map((line, index) => [index + 1, line.dialogueId])),
      performances: { [desired.performances[0]!.directiveId]: owner.performances[0]!.id },
    });
  };
  expect(make(script).rows.find(row => row.kind === 'performance')).toMatchObject({ status: 'noop' });
  const changed = make(script.replace('目标=角色1', '目标=角色2'));
  expect(changed.rows.find(row => row.kind === 'performance')).toMatchObject({
    status: 'conflict', details: [expect.stringContaining('表演目标已改变')],
  });
  expect(changed.project).toEqual(live);
});

it('updates an owned Shot-time event after reopening without inventing a dialogue anchor', () => {
  const script = one.replace('2｜淡出｜偏移=+200ms', '镜头时间=900ms｜淡出｜目标=角色1');
  const { project, source } = seed(script);
  const owned = source.shots[0]!;
  const shot = project.shots.find(item => item.id === owned.shotId)!;
  const baseline = owned.performances[0]!;
  expect(baseline.dialogueId).toBeNull();
  const event = shot.timelineEvents.find(item => item.id === baseline.events[0]!.id)!;
  const wanted = script.replace('900ms', '1300ms');
  const make = (live: Project, input = wanted) => {
    const desired = fresh(live, input);
    return planGenesisScriptUpdate(live, desired, {
      sourceId: source.id, blocks: { 1: shot.id },
      dialogues: Object.fromEntries(owned.dialogues.map((line, index) => [index + 1, line.dialogueId])),
      performances: { [desired.performances[0]!.directiveId]: baseline.id },
    });
  };
  expect(make(project, script).rows.find(row => row.kind === 'performance')).toMatchObject({ status: 'noop' });
  const plan = make(project);
  expect(plan.rows.find(row => row.kind === 'performance')).toMatchObject({ status: 'update', targetId: baseline.id });
  const saved = ProjectSchema.parse(JSON.parse(JSON.stringify(applyGenesisScriptUpdate(project, plan))));
  const changed = saved.shots.find(item => item.id === shot.id)!;
  expect(changed.timelineEvents.find(item => item.id === event.id)).toMatchObject({ startMs: 1300, endMs: 1700, layerId: event.layerId });
  expect(changed.dialogueAnchors ?? []).toEqual(shot.dialogueAnchors ?? []);
  const edited = ProjectSchema.parse({ ...project, shots: project.shots.map(item => item.id !== shot.id ? item :
    { ...item, timelineEvents: item.timelineEvents.map(entry => entry.id !== event.id ? entry : { ...entry, endMs: 1400 }) }) });
  expect(make(edited).rows.find(row => row.kind === 'performance')).toMatchObject({ status: 'conflict' });
  expect(make(edited).project).toEqual(edited);
});

it('adds a selected Shot-time event once, with a generated ownership receipt and no dialogue', () => {
  const initial = one.split('对白：')[0]!.trim();
  const { project, source } = seed(initial, {});
  const shotId = source.shots[0]!.shotId;
  const desired = fresh(project, initial + '\n表演：\n镜头时间=800ms｜淡入｜目标=角色1｜时长=400ms');
  const request = { sourceId: source.id, blocks: { 1: shotId }, revisionKey: 'same absolute beat',
    performances: { [desired.performances[0]!.directiveId]: null } };
  const plan = planGenesisScriptUpdate(project, desired, request);
  expect(plan.rows.find(row => row.kind === 'performance')).toMatchObject({ status: 'add' });
  const saved = applyGenesisScriptUpdate(project, plan);
  const shot = saved.shots.find(item => item.id === shotId)!;
  expect(shot.dialogues).toHaveLength(0);
  expect(shot.timelineEvents).toHaveLength(1);
  expect(shot.dialogueAnchors ?? []).toEqual([]);
  expect(planGenesisScriptUpdate(saved, fresh(saved, desired.rawInput), request).project).toBe(saved);
});

it('does not replay relative preview positions over an already authored Shot', () => {
  const script = '镜头：走位\n出场：熊猫、熊猫\n时长：2s\n表演：\n镜头时间=250ms｜移动｜x=30｜y=0｜目标=草稿角色1｜参考=草稿角色2';
  const { project, source } = seed(script, {});
  const block = source.shots[0]!;
  const desired = fresh(project, script.replace('x=30', 'x=90'));
  const plan = planGenesisScriptUpdate(project, desired, {
    sourceId: source.id, blocks: { 1: block.shotId },
    performances: { [desired.performances[0]!.directiveId]: block.performances[0]!.id },
  });
  expect(plan.rows).toContainEqual(expect.objectContaining({ kind: 'performance', status: 'conflict',
    details: [expect.stringContaining('不会用剧本预览位置覆盖')] }));
  expect(plan.project.shots[0]!.timelineEvents).toEqual(project.shots[0]!.timelineEvents);
});

describe('scoped script rework', () => {
  it('changes only the selected reaction, rejects stale edits and withdraws safely after reopen', () => {
    const script = one.replace('2｜淡出', '1｜淡出｜偏移=+0ms｜时长=200ms\n2｜淡出');
    const { project, source } = seed(script);
    const shot = project.shots[0]!;
    const base = source.shots[0]!;
    const [first, last] = shot.timelineEvents;
    const operationId = crypto.randomUUID();
    const desired = fresh(project, script.replace('时长=200ms', '时长=300ms')
      .replace('请进。', '不要改这句对白。').replace('+200ms｜时长=400ms', '+240ms｜时长=420ms'), { 1: 600, 2: 700 });
    const request = { sourceId: source.id, blocks: { 1: shot.id },
      dialogues: { 1: base.dialogues[0]!.dialogueId, 2: base.dialogues[1]!.dialogueId },
      performances: Object.fromEntries(desired.performances.map((row, index) => [row.directiveId, base.performances[index]!.id])),
      scope: { shotIds: [shot.id], layerIds: [last!.layerId], dialogueIds: [base.dialogues[1]!.dialogueId],
        properties: ['opacity'], window: { startMs: 700, endMs: 1400 }, operationId } };
    const preview = planGenesisScriptUpdate(project, desired, request);
    expect(preview.rows.map(row => row.status)).toContain('retained');
    expect(preview.receiptId).toEqual(operationId);
    expect(preview.project.shots[0]?.dialogues).toEqual(shot.dialogues);
    expect(preview.project.shots[0]?.timelineEvents).toEqual([first,
      { ...last, startMs: last!.startMs + 40, endMs: last!.endMs + 60 }]);
    const manualEdit = (value: Project, eventId = last!.id) => ProjectSchema.parse({ ...value, shots: value.shots.map(row => row.id !== shot.id ? row :
      { ...row, timelineEvents: row.timelineEvents.map(event => event.id === eventId
        ? { ...event, endMs: event.endMs + 100 } : event) }) });
    expect(() => applyGenesisScriptUpdate(manualEdit(project), preview)).toThrow(/重新预览/);
    const manuallyEdited = manualEdit(project);
    const conflict = planGenesisScriptUpdate(manuallyEdited, desired, request);
    expect(conflict.changed).toBe(false);
    expect(conflict.rows).toContainEqual(expect.objectContaining({ status: 'conflict', targetId: base.performances[1]!.id }));
    const opened = ProjectSchema.parse(JSON.parse(JSON.stringify(applyGenesisScriptUpdate(project, preview))));
    expect(planGenesisScriptUpdate(opened, desired, request)).toMatchObject({ replayed: true, changed: false, receiptId: operationId });
    const withManualChange = manualEdit(opened, first!.id);
    const reversed = withdrawScriptRework(withManualChange, source.id, operationId);
    expect(reversed).toMatchObject({ applied: 3, conflicts: [] });
    expect(reversed.project.shots[0]?.timelineEvents).toEqual([{ ...first, endMs: first!.endMs + 100 }, last]);
    const sameEventChanged = manualEdit(opened);
    expect(withdrawScriptRework(sameEventChanged, source.id, operationId)).toMatchObject({ project: sameEventChanged,
      applied: 0, conflicts: expect.arrayContaining([expect.any(Array)]) });
    expect(withdrawScriptRework(reversed.project, source.id, operationId).project).toBe(reversed.project);
  });
});

it('does not delete an unclaimed original-work bound shot without an explicit legal migration', () => {
  const { project, source } = seed();
  const [first, second] = source.shots;
  const at = { chapter: '第35章', start: 35, end: 35 };
  const protectedProject = ProjectSchema.parse({ ...project, genesisScriptSources: [{ ...source,
    adaptation: { workId: crypto.randomUUID(), version: 'v1', title: '原著', readThrough: at,
      excerpts: [{ key: 'watch', at, text: '见过怀表' }], claims: [], clues: [],
      links: [{ block: 2, sourceKeys: ['watch'], action: 'keep', reason: '保留因果' }] },
    adaptationBindings: [{ index: 0, shotId: second!.shotId }],
  }] });
  const plan = planGenesisScriptUpdate(protectedProject, fresh(protectedProject, one, { 1: 600, 2: 700 }), {
    sourceId: source.id, blocks: { 1: first!.shotId }, removals: [second!.shotId], selected: ['remove:' + second!.shotId],
  });
  expect(plan.rows.find(row => row.targetId === second!.shotId)).toMatchObject({ status: 'conflict', details: [expect.stringContaining('原著依据')] });
  expect(plan.project.shots).toEqual(protectedProject.shots);
  expect(plan.project.genesisScriptSources).toEqual(protectedProject.genesisScriptSources);
});
