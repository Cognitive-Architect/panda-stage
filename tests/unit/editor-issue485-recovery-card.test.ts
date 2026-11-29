import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { formatRecoveryTime } from '../../src/renderer/shell/RecoveryCandidateBanner';
import { readOrderedStylesheetSource } from '../helpers/read-stylesheet-source';

function readSource(path: string): string {
  if (path === 'src/renderer/styles.css') return readOrderedStylesheetSource();
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
}

describe('Issue #485 recovery card contract', () => {
  it('uses a compact same-day time and a short localized date otherwise', () => {
    const now = new Date(2026, 8, 11, 7, 54, 12);

    expect(
      formatRecoveryTime(new Date(2026, 8, 11, 7, 54).getTime(), now),
    ).toBe('今天 07:54');
    expect(
      formatRecoveryTime(new Date(2026, 8, 10, 7, 54).getTime(), now),
    ).toMatch(/10.*07:54/u);
  });

  it('keeps the recovery actions, alert semantics, and progressive details affordance', () => {
    const banner = readSource('src/renderer/shell/RecoveryCandidateBanner.tsx');
    const styles = readSource('src/renderer/styles.css');

    expect(banner).toContain('发现可恢复内容');
    expect(banner).not.toContain('检测到未保存的恢复内容');
    expect(banner).toContain('role="alert"');
    expect(banner).toContain('onClick={() => void onRestore()}');
    expect(banner).toContain('onClick={() => void onIgnore()}');
    expect(banner).toContain('aria-label="查看恢复详情"');
    expect(banner).toContain('<DecorativeIcon icon={Ellipsis}');
    expect(banner).toContain('className="recovery-details-content"');
    expect(styles).toContain('width: fit-content;');
    expect(styles).toMatch(/\.recovery-prompt\s*\{[^}]*max-width: calc\(100vw - 32px\);/u);
    expect(styles).toContain(
      '.recovery-details[open] .recovery-details-content',
    );
  });
});
