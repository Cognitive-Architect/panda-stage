import { describe, expect, it } from 'vitest';
import { readOrderedStylesheetSource } from '../helpers/read-stylesheet-source';

describe('Issue #469 Subtitle Properties identity and heading polish', () => {

  it('preserves the accepted #468 full-width textarea structure', () => {
    const styles = readOrderedStylesheetSource();
    const issue468 = styles.slice(styles.lastIndexOf('/* Issue #468:'));

    expect(issue468).toContain('grid-template-columns: minmax(0, 1fr);');
    expect(issue468).toContain('grid-column: 1;');
    expect(issue468).not.toContain('margin-left: -');
    expect(issue468).not.toContain('margin-right: -');
  });
});
