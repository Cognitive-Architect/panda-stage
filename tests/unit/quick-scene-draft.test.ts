import { describe, expect, it } from 'vitest';
import { changeQuickSceneField, joinQuickSceneDrafts, moveQuickSceneDraft, readQuickSceneDrafts, rebaseQuickSceneDirectives } from '../../src/renderer/features/shots/quickSceneDraft';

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
