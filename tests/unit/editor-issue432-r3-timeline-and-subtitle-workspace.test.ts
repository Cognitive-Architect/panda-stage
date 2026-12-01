import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readOrderedStylesheetSource } from '../helpers/read-stylesheet-source';

function source(path: string): string {
  if (path === 'src/renderer/styles.css') return readOrderedStylesheetSource();
  return readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
}

describe('Issue #432 R3 Timeline vertical resize and Subtitle Workspace height responsiveness', () => {
  describe('R3-B: Right Subtitle Workspace is height-responsive', () => {
    it('uses a flex column shell with stable header and flexible body', () => {
      const styles = source('src/renderer/styles.css');
      const start = styles.lastIndexOf('/* Issue #432 R3-B:');
      const end = styles.indexOf('/* Issue #405:', start);
      const block = styles.slice(start, end < 0 ? undefined : end);
      expect(start).toBeGreaterThanOrEqual(0);

      const sheetRule = block.match(
        /\.dialogue-sheet-right-workspace\s*\{[^}]*\}/u,
      );
      expect(sheetRule).toBeTruthy();
      expect(sheetRule?.[0]).toContain('display: flex;');
      expect(sheetRule?.[0]).toContain('min-height: 0;');
      expect(sheetRule?.[0]).toContain('overflow: hidden;');
      expect(sheetRule?.[0]).toContain('flex-direction: column;');
    });

    it('keeps the DEFAULT_PENDING queue as a flex column with stable heading and footer', () => {
      const styles = source('src/renderer/styles.css');
      const start = styles.lastIndexOf('/* Issue #432 R3-B:');
      const end = styles.indexOf('/* Issue #405:', start);
      const block = styles.slice(start, end < 0 ? undefined : end);

      const queueRule = block.match(
        /\.timeline-subtitle-queue\s*\{[^}]*\}/u,
      );
      expect(queueRule).toBeTruthy();
      expect(queueRule?.[0]).toContain('display: flex;');
      expect(queueRule?.[0]).toContain('min-height: 0;');
      expect(queueRule?.[0]).toContain('overflow: hidden;');
      expect(queueRule?.[0]).toContain('flex: 1 1 0;');
      expect(queueRule?.[0]).toContain('flex-direction: column;');

      // Heading is flex: 0 0 auto so it never compresses. The R3 block
      // groups the heading + intro + authoring heading into a single rule.
      const headingRule = block.match(
        /\.dialogue-pending-queue-heading[\s\S]*?flex: 0 0 auto;/u,
      );
      expect(headingRule).toBeTruthy();
      expect(headingRule?.[0]).toContain('.dialogue-pending-queue-heading');
      expect(headingRule?.[0]).toContain('flex: 0 0 auto;');

      // The pending list keeps its internal scroll owner so cards do not
      // continuously shrink to keep all items visible.
      expect(block).toContain('overscroll-behavior: contain;');
    });

    it('keeps DEFAULT_PENDING cards readable in one internally consistent vertical flex list', () => {
      // The corrective round requires that when the available right-rail
      // height shrinks, the cards keep their readable size and the queue
      // becomes internally scrollable, instead of crushing the cards.
      const styles = source('src/renderer/styles.css');
      const start = styles.lastIndexOf('/* Issue #432 R3-B:');
      const end = styles.indexOf('/* Issue #405:', start);
      const block = styles.slice(start, end < 0 ? undefined : end);

      // The pending list is the only internal scroll owner and fills the
      // available queue area so cards keep their readable size.
      const listRule = block.match(
        /\.timeline-subtitle-queue\s+>\s+\.dialogue-untimed-queue\s*\{[^}]*\}/u,
      );
      expect(listRule).toBeTruthy();
      expect(listRule?.[0]).toContain('display: flex;');
      expect(listRule?.[0]).toContain('flex: 1 1 0;');
      expect(listRule?.[0]).toContain('min-height: 0;');
      expect(listRule?.[0]).toContain('overflow-y: auto;');
      expect(listRule?.[0]).toContain('flex-direction: column;');

      // The direct cards are actual flex items and own the readable minimum.
      // Selected cards retain intrinsic growth for their action strip.
      const itemRule = block.match(
        /\.dialogue-untimed-queue\s+>\s+\.dialogue-untimed-item\s*\{[^}]*\}/u,
      );
      expect(itemRule).toBeTruthy();
      expect(itemRule?.[0]).toContain('min-height: 76px;');
      expect(itemRule?.[0]).toContain('overflow: visible;');
      expect(itemRule?.[0]).toContain('flex: 0 0 auto;');

      // The + 新建字幕 footer stays reachable.
      const footerRule = block.match(
        /\.dialogue-pending-queue-footer\s*\{[^}]*\}/u,
      );
      expect(footerRule).toBeTruthy();
      expect(footerRule?.[0]).toContain('flex: 0 0 auto;');
      expect(footerRule?.[0]).toContain('position: sticky;');
    });

    it('keeps the AUTHORING form footer reachable via sticky positioning inside the scroll-body', () => {
      const styles = source('src/renderer/styles.css');
      const start = styles.lastIndexOf('/* Issue #432 R3-B:');
      const end = styles.indexOf('/* Issue #405:', start);
      const block = styles.slice(start, end < 0 ? undefined : end);

      const shellRule = block.match(
        /\.dialogue-authoring-shell\s*\{[^}]*\}/u,
      );
      expect(shellRule).toBeTruthy();
      expect(shellRule?.[0]).toContain('display: flex;');
      expect(shellRule?.[0]).toContain('min-height: 0;');
      expect(shellRule?.[0]).toContain('overflow: hidden;');
      expect(shellRule?.[0]).toContain('flex: 1 1 0;');
      expect(shellRule?.[0]).toContain('flex-direction: column;');

      const headerRule = block.match(
        /\.dialogue-authoring-shell\s+>\s+\.dialogue-drawer-header\s*\{[^}]*\}/u,
      );
      expect(headerRule).toBeTruthy();
      expect(headerRule?.[0]).toContain('flex: 0 0 auto;');

      const scrollBodyRule = block.match(
        /\.dialogue-authoring-shell\s+>\s+\.dialogue-authoring-scroll-body\s*\{[^}]*\}/u,
      );
      expect(scrollBodyRule).toBeTruthy();
      expect(scrollBodyRule?.[0]).toContain('flex: 1 1 0;');
      expect(scrollBodyRule?.[0]).toContain('overflow-y: auto;');

      // Form footer is sticky so the primary CTA stays reachable.
      const footerRule = block.match(
        /\.dialogue-authoring-footer\s*\{[^}]*\}/u,
      );
      expect(footerRule).toBeTruthy();
      expect(footerRule?.[0]).toContain('position: sticky;');
      expect(footerRule?.[0]).toContain('bottom: -12px;');

      const submitRule = block.match(
        /\.dialogue-authoring-footer\s*>\s*\.dialogue-authoring-submit\s*\{[^}]*\}/u,
      );
      expect(submitRule).toBeTruthy();
      expect(submitRule?.[0]).toContain('width: 100%;');
    });

    it('does not introduce page-level editor vertical scrolling', () => {
      const styles = source('src/renderer/styles.css');

      // Editor body is bounded by overflow: hidden and min-height: 0.
      expect(styles).toMatch(
        /\.editor-body\s*\{[\s\S]*?min-height: 0;[\s\S]*?overflow: hidden;/u,
      );
      // Editor layout is bounded by overflow: hidden.
      expect(styles).toMatch(/\.editor-layout\s*\{[\s\S]*?overflow: hidden;/u);
      // Dialogue sheet right workspace has overflow: hidden so it cannot
      // reintroduce page-level scroll.
      const sheetRule = styles.match(
        /\.dialogue-sheet-right-workspace\s*\{[^}]*\}/u,
      );
      expect(sheetRule).toBeTruthy();
      expect(sheetRule?.[0]).toContain('overflow: hidden;');
    });

    it('keeps the existing R2 #428 right-rail slice free of editor / body outer selectors', () => {
      const styles = source('src/renderer/styles.css');
      const start = styles.indexOf('/* Issue #428 R2:');
      const r2 = styles.slice(
        start,
        styles.indexOf('@media (max-width: 1050px)', start),
      );
      expect(start).toBeGreaterThanOrEqual(0);
      expect(r2).toContain('.dialogue-sheet-right-workspace');
      expect(r2).toContain('.dialogue-untimed-queue');
      expect(r2).toContain('.dialogue-authoring-shell');
      expect(r2).toContain('overflow-y: auto;');
      expect(r2).toContain('overscroll-behavior: contain;');
      expect(r2).not.toContain('.editor-layout {');
      expect(r2).not.toContain('.editor-body {');
    });
  });
});
