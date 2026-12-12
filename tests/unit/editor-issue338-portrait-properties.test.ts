import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  formatScalePercent,
  parseScalePercentDraft,
} from '../../src/renderer/features/properties/LayerTransformPanel';
import { readOrderedStylesheetSource } from '../helpers/read-stylesheet-source';

function source(path: string): string {
  if (path === 'src/renderer/styles.css') return readOrderedStylesheetSource();
  return readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
}

describe('Issue #338 portrait Properties refinement', () => {
  it('keeps scale editing in the existing domain range while presenting percentages', () => {
    expect(formatScalePercent(2)).toBe('200');
    expect(formatScalePercent(0.05)).toBe('5');
    expect(formatScalePercent(0.333333333333)).toBe('33.3');
    expect(formatScalePercent(1.79986731171)).toBe('180');
    expect(parseScalePercentDraft('200')).toBe('2');
  });

  it('integrates the portrait close action and keeps lock/order ownership singular', () => {
    const inspector = source('src/renderer/shell/RightInspector.tsx');
    const transform = source(
      'src/renderer/features/properties/LayerTransformPanel.tsx',
    );

    expect(inspector).toContain('data-testid="inspector-inline-close"');
    expect(inspector).toContain('aria-label="关闭属性"');
    expect(inspector).not.toContain('inspector-drawer-close');
    expect(inspector).toContain(
      'showLockControl={!layerListDocked && !compact && !landscapePresentation}',
    );
    expect(inspector).toContain(
      'showLockControl={Boolean(compact) || landscapePresentation}',
    );
    expect(inspector.match(/<LayerTransformPanel/gu)).toHaveLength(1);
    expect(inspector.match(/<LayerOrderControls/gu)).toHaveLength(1);
    expect(transform).toContain('layerStore.updateTransform');
    expect(transform).toContain('layerStore.toggleFlipX');
    expect(transform).toContain('data-testid="layer-transform-scale"');
    expect(transform).toContain('data-testid="layer-transform-rotation"');
    expect(transform).not.toContain('setProject');
  });

});
