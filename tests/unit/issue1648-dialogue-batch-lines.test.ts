import { describe, expect, it } from 'vitest';
import { editBatchSourceLines } from '../../src/renderer/features/dialogue/dialogueBatchLineEdits';
import { reconcileDialogueDraftRows, type StableDialogueDraftRow } from '../../src/domain';

describe('structured batch dialogue edits', () => {
  it('moves identical text without swapping or stealing stable audio identity', () => {
    const raw = '旁白：你好\n\n旁白：你好';
    const edit = editBatchSourceLines(raw, { kind: 'move', line: 3, direction: -1 })!;
    expect(edit.raw).toBe(raw);
    const rows: StableDialogueDraftRow[] = [
      { draftRowId: 'A', sourceLineNumber: 1, lineKey: 'line-a', speakerType: 'narrator', speakerName: '旁白', text: '你好', confirmedAudioAssetId: 'asset-a' },
      { draftRowId: 'B', sourceLineNumber: 3, lineKey: 'line-b', speakerType: 'narrator', speakerName: '旁白', text: '你好', confirmedAudioAssetId: 'asset-b' },
    ];
    const newSeeds = rows.map((row) => ({
      sourceLineNumber: edit.newPosition.get(row.sourceLineNumber)!,
      lineKey: row.lineKey, speakerType: row.speakerType, speakerName: row.speakerName, text: row.text,
    })).sort((a, b) => a.sourceLineNumber - b.sourceLineNumber);
    expect(reconcileDialogueDraftRows(rows, newSeeds).map(({ draftRowId, confirmedAudioAssetId }) =>
      [draftRowId, confirmedAudioAssetId])).toEqual([['B', 'asset-b'], ['A', 'asset-a']]);
  });

  it('removes and inserts without recycling positional mapping for the deleted row', () => {
    const removal = editBatchSourceLines('熊猫：一\n未知：二\n熊猫：三', { kind: 'remove', line: 2 })!;
    expect(removal.raw).toBe('熊猫：一\n熊猫：三');
    expect([...removal.newPosition]).toEqual([[1, 1], [3, 2]]);
    const added = editBatchSourceLines(removal.raw, { kind: 'insert', after: 1, text: '旁白：' })!;
    expect(added.raw).toBe('熊猫：一\n旁白：\n熊猫：三');
    expect([...added.newPosition]).toEqual([[1, 1], [2, 3]]);
  });
});
