import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { describeCrossProjectImportResult } from '../../src/renderer/features/assets/projectResourceImportFlow';

function result(
  overrides: Partial<
    Parameters<typeof describeCrossProjectImportResult>[0]
  > = {},
): Parameters<typeof describeCrossProjectImportResult>[0] {
  return {
    ok: true,
    sourceProjectName: '来源工程',
    importedCharacterCount: 0,
    reusedCharacterCount: 0,
    importedAnimationCount: 0,
    reusedAnimationCount: 0,
    importedAssetCount: 0,
    reusedAssetCount: 0,
    createdShotCount: 0,
    createdShotIds: [],
    degradedReuseCount: 0,
    ...overrides,
  };
}

function source(path: string): string {
  return readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
}

describe('Issue #1529 P3-01: actual cross-project import feedback', () => {
  it('reports a pure reuse instead of a misleading zero-new-assets result', () => {
    expect(
      describeCrossProjectImportResult(
        result({ reusedAssetCount: 3, reusedCharacterCount: 1 }),
      ),
    ).toBe('已从“来源工程”导入：复用 3 个素材、1 个角色。');
  });

  it('reports a pure copy', () => {
    expect(
      describeCrossProjectImportResult(
        result({
          importedAssetCount: 2,
          importedCharacterCount: 1,
          importedAnimationCount: 1,
        }),
      ),
    ).toBe('已从“来源工程”导入：新增 2 个素材、1 个角色、1 个 Graphic/动画。');
  });

  it('reports mixed copy and reuse with created Shots', () => {
    expect(
      describeCrossProjectImportResult(
        result({
          importedAssetCount: 1,
          reusedAssetCount: 2,
          createdShotCount: 1,
        }),
      ),
    ).toBe('已从“来源工程”导入：新增 1 个素材；复用 2 个素材；新建 1 个镜头。');
  });

  it('warns only when a requested reuse actually degraded to a copy', () => {
    expect(
      describeCrossProjectImportResult(
        result({ reusedCharacterCount: 1, degradedReuseCount: 1 }),
      ),
    ).toBe('已从“来源工程”导入：复用 1 个角色；有 1 项复用未成立，已按复制导入。');
    expect(
      describeCrossProjectImportResult(
        result({ reusedCharacterCount: 1 }),
      ),
    ).not.toContain('复用未成立');
  });

  it('preserves definition downgrade count and combines actual asset downgrade once', () => {
    expect(describeCrossProjectImportResult(result({
      importedAssetCount: 2, degradedReuseCount: 1, degradedAssetReuseCount: 1,
    }))).toBe('已从“来源工程”导入：新增 2 个素材；有 2 项复用未成立，已按复制导入。');
  });

  it('keeps the resource library and Shot workspace on the same result wording', () => {
    const library = source(
      'src/renderer/features/assets/AssetLibrary.tsx',
    );
    const shots = source('src/renderer/features/shots/ShotManager.tsx');
    // Both entry points render the same dialog; the report comes from Apply's
    // result, rather than either entry point's preview or estimated counts.
    expect(library).toContain('<ProjectResourceImportDialog');
    expect(shots).toContain('<ProjectResourceImportDialog');
    const dialog = source('src/renderer/features/assets/ProjectResourceImportDialog.tsx');
    expect(dialog).toContain('setReceipt(describeCrossProjectImportResult(result))');
    expect(library).not.toContain('个新素材');
    expect(shots).not.toContain('个镜头模板镜头');
  });
});
