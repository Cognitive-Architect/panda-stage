import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { RightInspectorEmptyState } from '../../src/renderer/shell/RightInspector';
import { readOrderedStylesheetSource } from '../helpers/read-stylesheet-source';

function source(path: string): string {
  if (path === 'src/renderer/styles.css') return readOrderedStylesheetSource();
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
}

describe('Issue #346 portrait Properties empty state', () => {
  it('renders one visible instruction and keeps an accessible empty-state label', () => {
    const markup = renderToStaticMarkup(
      createElement(RightInspectorEmptyState),
    );
    const inspector = source('src/renderer/shell/RightInspector.tsx');

    expect(markup).toContain('data-testid="right-inspector-empty-state"');
    expect(markup).toContain('data-selection-state="empty"');
    expect(markup).toContain('aria-labelledby="right-inspector-empty-state-title"');
    expect(markup).toContain('<h3 class="sr-only" id="right-inspector-empty-state-title">未选择对象</h3>');
    expect(markup).toContain(
      '<p id="right-inspector-empty-state-description">在画布或图层列表中选择对象。</p>',
    );
    expect(markup).not.toContain('right-inspector-empty-state-capabilities');
    expect(inspector).toContain('SquareDashedMousePointer');
    expect(markup).not.toContain('滤镜');
    expect(markup).not.toContain('可见性');
    expect(markup).not.toContain('<button');
  });

  it('preserves the portrait empty selection alongside the docked empty state', () => {
    const inspector = source('src/renderer/shell/RightInspector.tsx');

    expect(inspector).toContain(
      "compact === true && !dialogueMode && selection.state === 'empty'",
    );
    expect(inspector).toContain(
      "const inspectorSelection = embedded && selection.state === 'empty' ? (",
    );
    expect(inspector).toContain(
      ') : portraitEmptyState ? (\n    <RightInspectorEmptyState />',
    );
    expect(inspector).toContain(
      '{!portraitEmptyState && compactSections ? (',
    );
    expect(inspector).toContain(
      ") : !portraitEmptyState ? (",
    );
    expect(inspector).toContain('<LayerTransformPanel');
    expect(inspector).toContain('<LayerBackgroundControl');
    expect(inspector).toContain('<LayerOrderControls');
  });

  it('keeps the close action accessible and replaces the Unicode glyph with Lucide X', () => {
    const inspector = source('src/renderer/shell/RightInspector.tsx');
    const styles = source('src/renderer/styles.css');

    expect(inspector).toContain('import {');
    expect(inspector).toContain('X,');
    expect(inspector).toContain('aria-label="关闭属性"');
    expect(inspector).toContain('icon={X}');
    expect(inspector).not.toContain('>×</button>');
    expect(styles).toContain('right-inspector-selection-empty');
    expect(styles).toContain('var(--ui-color-surface-panel)');
    expect(styles).toContain('var(--ui-color-separator)');
    expect(styles).toContain('right-inspector-empty-state-copy');
  });
});
