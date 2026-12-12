import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function readSource(path: string): string {
  return readFileSync(path, 'utf8');
}

describe('Issue 109 adaptive resource workspace contract', () => {
  it('keeps resource panel navigation and primary actions in UI-only state', () => {
    const dock = readSource('src/renderer/shell/ResourceActivityDock.tsx');

    expect(dock).toContain("useState<ResourceActivity>('assets')");
    expect(dock).toContain('data-testid="resource-primary-action"');
    expect(dock).toContain('onViewChange={setShotView}');
    expect(dock).toContain('onViewChange={setAssetView}');
    expect(dock).toContain('onViewChange={setCharacterView}');
    expect(dock).not.toContain('editorProjectStore');
    expect(dock).not.toContain('updateProject');
  });

  it('gives each resource module an explicit non-stacked subview path', () => {
    const shots = readSource('src/renderer/features/shots/ShotManager.tsx');
    const shotCreate = readSource(
      'src/renderer/features/shots/ShotInlineCreateRow.tsx',
    );
    const assets = readSource('src/renderer/features/assets/AssetLibrary.tsx');
    const characters = readSource(
      'src/renderer/features/characters/CharacterManager.tsx',
    );
    const characterList = readSource(
      'src/renderer/features/characters/CharacterList.tsx',
    );
    const characterEditor = readSource(
      'src/renderer/features/characters/CharacterEditor.tsx',
    );

    expect(shots).toContain("export type ShotWorkspaceView = 'list' | 'auto-scene'");
    expect(shots).toContain('<ShotInlineCreateRow');
    expect(shotCreate).toContain('data-testid="shot-inline-create-row"');
    expect(assets).toContain("export type AssetWorkspaceView = 'browser' | 'details'");
    expect(assets).toContain("onViewChange('details')");
    expect(assets).toContain('data-testid="asset-details-view"');
    expect(characters).toContain("| 'create'");
    expect(characters).toContain("| 'detail'");
    expect(characters).toContain("| 'expression'");
    expect(characters).toContain('<CharacterLibraryList');
    expect(characters).toContain('mode="create"');
    expect(characterList).toContain("export type CharacterListMode = 'legacy' | 'list' | 'create'");
    expect(characterEditor).toContain("export type CharacterEditorView = 'full' | 'detail' | 'expression'");
    expect(characterEditor).toContain('character-expression-summary');
    expect(characterEditor).toContain('character-name-edit-row');
  });
});
