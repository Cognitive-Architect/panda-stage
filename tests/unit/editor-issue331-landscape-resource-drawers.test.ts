import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function source(path: string): string {
  return readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
}

describe('Docked resource activity ownership', () => {
  it('uses a single accessible activity navigator and one owner per resource', () => {
    const dock = source('src/renderer/shell/ResourceActivityDock.tsx');

    expect(dock.match(/aria-label="编辑资源活动"/gu)).toHaveLength(1);
    expect(dock).toContain('aria-pressed={activeActivity === id}');
    expect(dock).toContain('aria-controls="resource-activity-panel"');
    for (const owner of ['ShotManager', 'AssetLibrary', 'CharacterManager']) {
      expect(dock.match(new RegExp(`<${owner}\\b`, 'gu'))).toHaveLength(1);
    }
    expect(dock).toContain("hidden={activeActivity !== 'assets'}");
    expect(dock).toContain("hidden={activeActivity !== 'shots'}");
  });

  it('keeps Shot, Asset and Character behavior on their existing owners', () => {
    const shots = source('src/renderer/features/shots/ShotManager.tsx');
    const assets = source('src/renderer/features/assets/AssetLibrary.tsx');
    const characters = source('src/renderer/features/characters/CharacterManager.tsx');

    expect(shots).toContain('shotStore.getCurrentShotId');
    expect(shots).toContain('shotStore.create');
    expect(shots).toContain('shotStore.select');
    expect(assets).toContain('selectAssetLibraryEntries');
    expect(assets).toContain('filterAssetLibraryItems');
    expect(assets).toContain('onImportFla={openFlaReview}');
    expect(characters).toContain('characterStore.create');
  });

  it('protects busy imports and unconfirmed pending edits during activity changes without writing Project', () => {
    const dock = source('src/renderer/shell/ResourceActivityDock.tsx');
    const start = dock.indexOf('const hasPendingAssemblyExit');
    const end = dock.indexOf('const [actionLibraryRequest', start);
    const changeActivity = dock.slice(start, end);

    expect(changeActivity).toContain('flaCharacterImportCommittingRef.current');
    expect(changeActivity).toContain('await requestConfirm({');
    const selectBody = changeActivity.slice(changeActivity.indexOf('const selectActivity'));
    const commitIndex = selectBody.indexOf('const commit');
    const callIndex = selectBody.indexOf('leaveCharacterActivity(commit)');
    expect(commitIndex).toBeGreaterThanOrEqual(0);
    expect(callIndex).toBeGreaterThan(commitIndex);
    expect(selectBody.slice(commitIndex, callIndex)).toContain('setActiveActivity(activity)');
    expect(selectBody.slice(0, commitIndex)).toContain('flaCharacterImportCommittingRef.current');
    expect(changeActivity.indexOf('await requestConfirm({')).toBeGreaterThan(
      changeActivity.indexOf('if (!hasPendingAssemblyExit()) return true;'),
    );
    expect(dock).not.toContain('window.confirm');
    expect(dock).not.toContain('updateProject');
    expect(dock).not.toContain('new HistoryStore');
  });
});
