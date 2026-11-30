import { describe, expect, it } from 'vitest';
import {
  DIALOGUE_AUTHORING_TEXT_MAX_LENGTH,
  DialogueAuthoringDraft,
  dialogueDraftIdentityKey,
  validateSingleDialogueDraft,
} from '../../src/renderer/features/dialogue/dialogueAuthoringDraft';

const SHOT_A = { projectRoot: '/p/a.pandastage', shotId: 'shot-a' };
const SHOT_B = { projectRoot: '/p/a.pandastage', shotId: 'shot-b' };
const PROJECT_B = { projectRoot: '/p/b.pandastage', shotId: 'shot-a' };
const EMPTY = {
  singleSpeakerType: 'character',
  singleCharacterId: '',
  singleText: '',
  batchRaw: '',
  batchMapping: {},
};

describe('DialogueAuthoringDraft identity isolation', () => {
  it('starts empty and does not reset when the identity is unchanged', () => {
    const draft = new DialogueAuthoringDraft();
    expect(draft.getSnapshot()).toEqual(EMPTY);
    // The initial bind (null -> identity) is a real change and resets the
    // (already empty) draft; a second bind with the same identity is not.
    expect(draft.bindIdentity(SHOT_A)).toBe(true);
    expect(draft.bindIdentity(SHOT_A)).toBe(false);
  });

  it('suspends a Shot draft and restores it after A -> B -> A', () => {
    const draft = new DialogueAuthoringDraft();
    draft.bindIdentity(SHOT_A);
    draft.setSingleCharacterId('char-1');
    draft.setSingleText('第一句');
    draft.setBatchRaw('角色：台词\n未知：别的');
    draft.setBatchMapping(2, 'char-1');

    expect(draft.bindIdentity(SHOT_B)).toBe(true);
    // Shot B starts from its own (empty) draft, never Shot A's text.
    expect(draft.getSnapshot()).toEqual(EMPTY);
    expect(
      draft.getSnapshotForKey(dialogueDraftIdentityKey(SHOT_A)).singleText,
    ).toBe('第一句');

    expect(draft.bindIdentity(SHOT_A)).toBe(true);
    expect(draft.getSnapshot()).toEqual({
      singleSpeakerType: 'character',
      singleCharacterId: 'char-1',
      singleText: '第一句',
      batchRaw: '角色：台词\n未知：别的',
      batchMapping: { 2: 'char-1' },
    });
  });

  it('keeps each Shot draft independent instead of merging them', () => {
    const draft = new DialogueAuthoringDraft();
    draft.bindIdentity(SHOT_A);
    draft.setSingleText('A 的草稿');
    draft.bindIdentity(SHOT_B);
    draft.setSingleText('B 的草稿');
    draft.setBatchRaw('熊猫：B 的批量');

    draft.bindIdentity(SHOT_A);
    expect(draft.getSnapshot().singleText).toBe('A 的草稿');
    expect(draft.getSnapshot().batchRaw).toBe('');

    draft.bindIdentity(SHOT_B);
    expect(draft.getSnapshot().singleText).toBe('B 的草稿');
    expect(draft.getSnapshot().batchRaw).toBe('熊猫：B 的批量');
  });

  it('drops suspended drafts when the open project changes', () => {
    const draft = new DialogueAuthoringDraft();
    draft.bindIdentity(SHOT_A);
    draft.setBatchRaw('角色：台词');
    draft.setSingleCharacterId('char-1');

    expect(draft.bindIdentity(PROJECT_B)).toBe(true);
    const state = draft.getSnapshot();
    expect(state.batchRaw).toBe('');
    expect(state.singleCharacterId).toBe('');

    // Returning to the original project must not resurrect the old draft.
    draft.bindIdentity(SHOT_A);
    expect(draft.getSnapshot()).toEqual(EMPTY);
  });

  it('keeps the draft while the identity is stable', () => {
    const draft = new DialogueAuthoringDraft();
    draft.bindIdentity(SHOT_A);
    draft.setSingleText('稳定');
    draft.setBatchRaw('熊猫：台词');

    expect(draft.bindIdentity(SHOT_A)).toBe(false);
    const state = draft.getSnapshot();
    expect(state.singleText).toBe('稳定');
    expect(state.batchRaw).toBe('熊猫：台词');
  });

  it('preserves both mode drafts until the whole authoring shell closes', () => {
    const draft = new DialogueAuthoringDraft();
    draft.bindIdentity(SHOT_A);
    draft.setSingleCharacterId('char-1');
    draft.setSingleText('保留单条草稿');
    draft.setBatchRaw('熊猫：批量台词');
    draft.setBatchMapping(1, 'char-1');

    expect(draft.getSnapshot()).toEqual({
      singleSpeakerType: 'character',
      singleCharacterId: 'char-1',
      singleText: '保留单条草稿',
      batchRaw: '熊猫：批量台词',
      batchMapping: { 1: 'char-1' },
    });

    draft.clear();

    expect(draft.getSnapshot()).toEqual(EMPTY);
  });

  it('stashes batch task state per Shot and discards it with an explicit clear', () => {
    const draft = new DialogueAuthoringDraft();
    draft.bindIdentity(SHOT_A);
    const aKey = dialogueDraftIdentityKey(SHOT_A);
    const bKey = dialogueDraftIdentityKey(SHOT_B);
    draft.stashBatchSession(aKey, { rows: ['a'] });
    draft.stashBatchSession(bKey, { rows: ['b'] });

    expect(draft.getBatchSession<{ rows: string[] }>(aKey)?.rows).toEqual(['a']);
    expect(draft.getBatchSession<{ rows: string[] }>(bKey)?.rows).toEqual(['b']);

    draft.clear();
    expect(draft.getBatchSession(aKey)).toBeUndefined();
    // Another Shot's task is untouched by clearing this one.
    expect(draft.getBatchSession<{ rows: string[] }>(bKey)?.rows).toEqual(['b']);
  });

  it('reports the snapshot for an explicit identity without rebinding', () => {
    const draft = new DialogueAuthoringDraft();
    draft.bindIdentity(SHOT_A);
    draft.setSingleText('A');
    draft.bindIdentity(SHOT_B);
    draft.setSingleText('B');

    expect(
      draft.getSnapshotForKey(dialogueDraftIdentityKey(SHOT_A)).singleText,
    ).toBe('A');
    expect(
      draft.getSnapshotForKey(dialogueDraftIdentityKey(SHOT_B)).singleText,
    ).toBe('B');
    // Reading another identity never changes the write target.
    expect(draft.getIdentityKey()).toBe(dialogueDraftIdentityKey(SHOT_B));
    expect(draft.getSnapshot().singleText).toBe('B');
  });

  it('validates blank, stale-speaker and authoritative text-length drafts', () => {
    expect(
      validateSingleDialogueDraft(
        { singleCharacterId: '', singleText: '   ' },
        ['char-1'],
      ),
    ).toEqual({ speaker: '请选择角色。', text: '请输入台词内容。' });
    expect(
      validateSingleDialogueDraft(
        { singleCharacterId: 'deleted', singleText: '有效台词' },
        ['char-1'],
      ).speaker,
    ).toContain('已不存在');
    expect(
      validateSingleDialogueDraft(
        {
          singleCharacterId: 'char-1',
          singleText: 'a'.repeat(DIALOGUE_AUTHORING_TEXT_MAX_LENGTH + 1),
        },
        ['char-1'],
      ).text,
    ).toContain(String(DIALOGUE_AUTHORING_TEXT_MAX_LENGTH));
  });
});
