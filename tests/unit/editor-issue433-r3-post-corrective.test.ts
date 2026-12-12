import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function source(path: string): string {
  return readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
}

describe('Issue #433 R3 post-corrective pending-card layout', () => {
  it('keeps UNTIMED_SELECTED as a full-list state with an intrinsic selected action strip', () => {
    const sheet = source('src/renderer/features/dialogue/DialogueSheet.tsx');
    const pendingList = sheet.indexOf('data-testid="dialogue-pending-tray-list"');
    const list = sheet.slice(pendingList, sheet.indexOf('</ul>', pendingList) + '</ul>'.length);

    expect(sheet).toContain(
      "const showInlineActions = timelineState === 'timeline-untimed-selected'",
    );
    // Issue #443 Correction 01: the pending list is ONE continuous basket.
    // The selected card does NOT collapse the list to a single-item
    // subpage. Selection is selection, not navigation.
    expect(sheet).toContain('const displayedUntimedDialogues = untimedDialogues.filter(matchesSearch);');
    expect(sheet).not.toContain(
      'unifiedTaskTray && !rightWorkspace && selectedUntimedDialogue',
    );
    expect(list).toContain('displayedUntimedDialogues.map');
    expect(list).toContain('data-testid="dialogue-untimed-select"');
    expect(list).toContain('className="dialogue-untimed-text"');
    expect(list).toContain('className="dialogue-untimed-affordance"');
    expect(list).toContain('dialogue.id === selectedDialogueId && showInlineActions');
    expect(list).toContain('data-testid="dialogue-untimed-action-strip"');
    // Issue #443 Correction 01: selected-card action row is
    // 可手动拖入 + 自动加入. The legacy 取消选择 subpage affordance is gone.
    expect(list).toContain('data-testid="dialogue-untimed-action-hint"');
    expect(list).toContain('可手动拖入');
    expect(list).toContain('自动加入');
    expect(list).not.toContain('data-testid="dialogue-untimed-cancel"');
  });

});
