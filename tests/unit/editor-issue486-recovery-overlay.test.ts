import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readOrderedStylesheetSource } from '../helpers/read-stylesheet-source';

function source(path: string): string {
  if (path === 'src/renderer/styles.css') return readOrderedStylesheetSource();
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
}

describe('Issue #486 recovery overlay contract', () => {
  const shell = source('src/renderer/shell/EditorShell.tsx');
  const banner = source('src/renderer/shell/RecoveryCandidateBanner.tsx');
  const drawer = source('src/renderer/shell/WorkbenchCommandBar.tsx');
  const styles = source('src/renderer/styles.css');

  it('makes the dedicated Recovery Card the only recovery announcement owner', () => {
    expect(shell).not.toContain('检测到未保存的恢复内容');
    expect(shell).toContain(
      "setStatus(nextSession.recoveryCandidate ? '' : cleanStatus);",
    );
    expect(banner).toContain('role="alert"');
    expect(drawer).toContain('feedback');
    expect(drawer).toContain('data-testid="editor-action-status"');
  });

  it('keeps the recovery card visible and actionable from the flow region', () => {
    expect(styles).not.toContain('.quick-action-drawer');
    expect(styles).toContain('display: flex;');
    expect(styles).toMatch(/\.recovery-prompt-summary span\s*\{[^}]*color: var\(--ui-color-text-secondary\);/u);
    expect(banner).toContain('发现可恢复内容');
    expect(banner).toContain('onClick={() => void onRestore()}');
    expect(banner).toContain('onClick={() => void onIgnore()}');
    expect(banner).toContain('className="recovery-details-content"');
  });
});
