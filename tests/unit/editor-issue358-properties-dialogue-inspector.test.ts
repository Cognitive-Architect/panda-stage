import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readOrderedStylesheetSource } from '../helpers/read-stylesheet-source';

function source(path: string): string {
  if (path === 'src/renderer/styles.css') return readOrderedStylesheetSource();
  return readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
}

describe('Issue #358 portrait Properties dialogue inspector', () => {
  it('routes docked subtitle Properties through the existing single inspector owner', () => {
    const shell = source('src/renderer/shell/EditorShell.tsx');
    const inspector = source('src/renderer/shell/RightInspector.tsx');
    const dialogue = source(
      'src/renderer/features/dialogue/DialogueInspector.tsx',
    );

    expect(shell.match(/<RightInspector/gu)).toHaveLength(1);
    expect(inspector).toContain('dialogueSelectionStore');
    expect(inspector).toContain('dialogueMode');
    expect(inspector).toContain("'properties'");
    expect(inspector).toContain('presentation="landscape"');
    expect(inspector).toContain('<DialogueInspector');
    expect(dialogue).toContain("| 'properties'");
    expect(dialogue).toContain('data-testid="dialogue-properties-header"');
    expect(dialogue).not.toContain('new DialogueSelectionStore');
    expect(dialogue).not.toContain('editorProjectStore.update');
  });

  it('keeps the approved precision hierarchy and authoritative mutation paths', () => {
    const dialogue = source(
      'src/renderer/features/dialogue/DialogueInspector.tsx',
    );
    const properties = dialogue.slice(dialogue.indexOf('if (propertiesPresentation)'));

    for (const marker of [
      '编辑字幕',
      'dialogue-properties-identity',
      'dialogue-inspector-copy-section',
      'dialogue-inspector-speaker-section',
      'dialogue-inspector-time-section',
      'dialogue-inspector-audio-section',
      'dialogue-inspector-apply-timing',
      'dialogue-inspector-delete',
      'MessageSquareText',
      'UserRound',
      'Clock3',
      'Volume2',
      'Trash2',
    ]) {
      expect(properties).toContain(marker);
    }

    expect(properties.indexOf('data-testid="dialogue-inspector-copy-section"')).toBeLessThan(
      properties.indexOf('data-testid="dialogue-inspector-time-section"'),
    );
    expect(properties.indexOf('data-testid="dialogue-inspector-time-section"')).toBeLessThan(
      properties.indexOf('data-testid="dialogue-inspector-speaker-section"'),
    );
    expect(properties.indexOf('data-testid="dialogue-inspector-speaker-section"')).toBeLessThan(
      properties.indexOf('data-testid="dialogue-inspector-audio-section"'),
    );
    expect(properties.indexOf('data-testid="dialogue-inspector-audio-section"')).toBeLessThan(
      properties.indexOf('data-testid="dialogue-inspector-delete"'),
    );
    expect(dialogue).toContain('dialogueStore.update');
    expect(dialogue).toContain('dialogueStore.setTiming');
    expect(dialogue).toContain('dialogueStore.arrange');
    expect(dialogue).toContain('dialogueStore.remove');
  });

});
