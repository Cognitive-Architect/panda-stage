import { describe, expect, it } from 'vitest';
import { ProjectSchema, planScriptPerformance, type Project } from '../../src/domain';
import {
  applyGenesisScriptUpdate, captureGenesisScriptSource, planGenesisScriptUpdate,
} from '../../src/domain/scene/genesisScriptUpdate';
import { DialogueService } from '../../src/domain/services/DialogueService';
import { evaluateExportShotAtTime } from '../../src/export-renderer/evaluateExportShotAtTime';
import { buildProject } from './domain/testProject';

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

function seed(script = two, spans = { 1: 600, 2: 700, 3: 700 }) {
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
