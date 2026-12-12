import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readOrderedStylesheetSource } from '../helpers/read-stylesheet-source';

const styles = readOrderedStylesheetSource();
const workbench = readFileSync('src/renderer/styles/shell/layout/editor-workbench.css', 'utf8');
const dialogue = '.dialogue-sheet-right-workspace';

function rules(source: string, selector: string): string {
  const pattern = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const found = [...source.matchAll(new RegExp(`^${pattern}\\s*\\{([^}]*)\\}`, 'gmu'))];
  expect(found.length, selector).toBeGreaterThan(0);
  return found.map((rule) => rule[1]).join('\n');
}

describe('Dockview subtitle workspace scroll boundaries', () => {
  it('keeps the subtitle queue and the authoring body internally scrollable', () => {
    for (const slot of ['.dialogue-untimed-queue', '.dialogue-authoring-scroll-body']) {
      const rule = rules(styles, `${dialogue} ${slot}`);
      expect(rule).toContain('min-height: 0;');
      expect(rule).toContain('overflow-y: auto;');
      expect(rule).toContain('overscroll-behavior: contain;');
    }
  });

  it('bounds the editor and lets the workbench overlay scroll within Properties', () => {
    expect(rules(styles, '.editor-body')).toContain('overflow: hidden;');
    expect(rules(styles, '.editor-layout')).toContain('overflow: hidden;');
    const overlay = rules(workbench, '.workbench-properties .right-workspace-surface');
    expect(overlay).toContain('position: absolute;');
    expect(overlay).toContain('overflow: auto;');
  });

  it('keeps pending cards and both primary actions usable within a narrow pane', () => {
    const card = rules(styles, `${dialogue} .dialogue-untimed-select`);
    expect(card).toContain('min-width: 0;');
    expect(card).toContain('width: 100%;');
    for (const action of ['.dialogue-pending-queue-create', '.dialogue-authoring-submit']) {
      expect(rules(styles, `${dialogue} ${action}`)).toContain('width: 100%;');
    }
  });
});
