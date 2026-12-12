import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readOrderedStylesheetSource } from '../helpers/read-stylesheet-source';

function source(path: string): string {
  if (path === 'src/renderer/styles.css') return readOrderedStylesheetSource();
  return readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
}

describe('Issue #329 portrait Properties first pass', () => {
  it('retires the Cloud Touch workspace switcher with its label mapping', () => {
    expect(existsSync('src/renderer/shell/AdaptiveWorkspaceSwitcher.tsx')).toBe(
      false,
    );
  });

  it('keeps selection, thumbnail projection, and existing panel owners single', () => {
    const inspector = source('src/renderer/shell/RightInspector.tsx');

    expect(inspector).toContain('selectionStore');
    expect(inspector).toContain('getRightInspectorLayerSummary');
    expect(inspector).toContain('readThumbnail');
    expect(inspector).toContain('thumbnailStateFromResponse');
    expect(inspector).toContain('data-testid="right-inspector-selection-summary"');
    expect(inspector.match(/<LayerTransformPanel/gu)).toHaveLength(1);
    expect(inspector.match(/<LayerBackgroundControl/gu)).toHaveLength(1);
    expect(inspector.match(/<LayerOrderControls/gu)).toHaveLength(1);
    expect(inspector).not.toContain('updateProject');
    expect(inspector).not.toContain('history');
  });

  it('makes transform primary and keeps lower-frequency controls collapsed', () => {
    const inspector = source('src/renderer/shell/RightInspector.tsx');
    const transform = source(
      'src/renderer/features/properties/LayerTransformPanel.tsx',
    );
    const styles = source('src/renderer/styles/shell/layout/editor-workbench.css');

    const sections = source('src/renderer/shell/PortraitPropertiesSections.tsx');
    expect(sections).toContain('<summary>变换</summary>');
    expect(sections).toContain('<summary>外观</summary>');
    expect(sections).toContain('图层操作');
    expect(sections).toContain('right-inspector-compact-sections');
    expect(inspector).toContain('<PortraitPropertiesSections');
    expect(transform).toContain('compact?: boolean');
    expect(transform).toContain('data-compact={String(compact)}');
    expect(styles).toMatch(/\.workbench-properties \.right-inspector-compact-sections\s*\{[^}]*display: grid;/u);
  });

  it('does not invent staged Apply/Cancel or project-state ownership', () => {
    const inspector = source('src/renderer/shell/RightInspector.tsx');
    const transform = source(
      'src/renderer/features/properties/LayerTransformPanel.tsx',
    );

    // Only inspect the transform surface: unrelated object confirmations
    // legitimately have their own Apply/Cancel actions.
    const transformPanel = inspector.match(
      /const transformPanel = \(\n([\s\S]*?)\n {2}\);/u,
    )?.[1];
    expect(transformPanel).toBeDefined();
    expect(transformPanel).toContain('<LayerTransformPanel');
    expect(transformPanel).not.toMatch(/<(?:form|button|Button)\b|\bon(?:Submit|Apply|Cancel)=/u);
    expect(inspector).not.toContain('layerStore.updateTransform');
    expect(transform).toContain('layerStore.updateTransform');
    expect(transform).toContain('commitPendingDraft');
  });
});
