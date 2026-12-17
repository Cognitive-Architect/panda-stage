import { describe, expect, it } from 'vitest';
import { changeQuickSceneField, joinQuickSceneDrafts, moveQuickSceneDraft, readQuickSceneDrafts, rebaseQuickSceneDirectives, reconcileQuickSceneDirectives } from '../../src/renderer/features/shots/quickSceneDraft';

describe('quick creation draft identity', () => {
  it('retains a uniquely identified scene across text insertion and preserves unknown and advanced text during GUI edits', () => {
    let n = 0;
    const id = () => String(++n);
    const source = '镜头：甲\n背景：无\n道具：无\n出场：无\n未知：原文\n---\n镜头：乙\n背景：无\n出场：无\n对白：\n旁白：片头。';
    const rows = readQuickSceneDrafts(source, [], id);
    const edited = changeQuickSceneField(rows[1]!.text, '时长', '1234ms');
    const next = readQuickSceneDrafts(`${edited}\n---\n镜头：新镜头\n---\n${rows[0]!.text}`, rows, id);
    expect(next.map(row => row.id)).toEqual(['2', '3', '1']);
    expect(joinQuickSceneDrafts(moveQuickSceneDraft(next, '1', '2', false)))
      .toBe(`${rows[0]!.text}\n---\n${edited}\n---\n镜头：新镜头`);
    expect(edited).toContain('对白：\n旁白：片头。');
  });

  it('never treats an ordinal or ambiguous duplicate as a known prior identity', () => {
    let n = 0;
    const id = () => String(++n);
    const rows = readQuickSceneDrafts('镜头：甲', [], id);
    expect(readQuickSceneDrafts('镜头：乙', rows, id)[0]?.id).not.toBe(rows[0]?.id);
    expect(readQuickSceneDrafts('镜头：甲\n---\n镜头：甲', rows, id).map(row => row.id)).not.toContain(rows[0]?.id);
  });
});

it('keeps each action attached to its dialogue when drafts are reordered', () => {
  const first = { id: 'a', text: '镜头：甲\n对白：旁白：甲。\n表演：1｜抖动' };
  const second = { id: 'b', text: '镜头：乙\n对白：旁白：乙。\n表演：2｜抖动' };
  const [reorderedSecond, reorderedFirst] = rebaseQuickSceneDirectives([first, second], [second, first]);
  expect(reorderedSecond?.text).toContain('表演：1｜抖动');
  expect(reorderedFirst?.text).toContain('表演：2｜抖动');
});

it('preserves the original second cue on insertion elsewhere and makes deleted cues explicit', () => {
  const a = { id: 'a', text: '镜头：甲\n对白：旁白：甲。' };
  const b = { id: 'b', text: '镜头：乙\n对白：\n旁白：第一句。\n旁白：第二句。\n表演：3｜抖动' };
  const withLine = { ...a, text: a.text + '\n旁白：新的一句。' };
  const expanded = rebaseQuickSceneDirectives([a, b], [withLine, b]);
  expect(expanded[1]?.text).toContain('表演：4｜抖动');
  const reduced = rebaseQuickSceneDirectives(expanded, [withLine, { ...expanded[1]!, text: expanded[1]!.text.replace('旁白：第二句。\n', '') }]);
  expect(reduced[1]?.text).toContain('已移除对白 4｜抖动');
});

it('rebases authored-slot targets independently of inherited template slots', () => {
  const prior = { id: 'scene', text: '镜头：甲\n模板：酒馆\n出场：老周\n表演：镜头时间=500ms｜淡入｜目标=草稿角色1' };
  const next = { ...prior, text: prior.text.replace('老周', '新人、老周') };
  const slots = new Map([['scene', {
    cast: new Map([[0, 0], [1, 2]]), prop: new Map(), draftCast: new Map([[0, 1]]),
  }]]);
  expect(reconcileQuickSceneDirectives([prior], [next], undefined, slots).rows[0]?.text).toContain('目标=草稿角色2');
});

it.each(['槽', 'slot', 'SLOT', 'sLoT'])('rebases %s ensemble roles and refuses to redirect a removed prop', keyword => {
  const prior = { id: 'scene', text: `镜头：甲\n出场：甲、乙\n道具：包裹\n表演：镜头时间=500ms｜配方｜交接｜${keyword}=giver:角色1｜${keyword}=receiver:角色2｜${keyword}=parcel:道具1` };
  const next = { ...prior, text: prior.text.replace('甲、乙', '乙、甲').replace('道具：包裹\n', '') };
  const slots = new Map([['scene', { cast: new Map([[0, 1], [1, 0]]), prop: new Map<number, number>() }]]);
  const remapped = reconcileQuickSceneDirectives([prior], [next], undefined, slots).rows[0]?.text;
  expect(remapped).toContain(`${keyword}=giver:角色2｜${keyword}=receiver:角色1｜${keyword}=parcel:已移除道具1`);
});

it('preserves the moving actor and the distinct position reference across cast reorder', () => {
  const prior = { id: 'scene', text: '镜头：走位\n出场：甲、乙、丙\n表演：镜头时间=500ms｜移动｜目标=角色1｜参考=角色2' };
  const next = { ...prior, text: prior.text.replace('甲、乙、丙', '甲、丙、乙') };
  const slots = new Map([['scene', { cast: new Map([[0, 0], [1, 2], [2, 1]]), prop: new Map<number, number>() }]]);
  expect(reconcileQuickSceneDirectives([prior], [next], undefined, slots).rows[0]?.text)
    .toContain('目标=角色1｜参考=角色3');
});
