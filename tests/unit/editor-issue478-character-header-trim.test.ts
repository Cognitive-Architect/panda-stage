import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readOrderedStylesheetSource } from '../helpers/read-stylesheet-source';
import exampleProject from '../../demo-project/project-v1.example.json';
import { migrateProject } from '../../src/domain';
import { CharacterList } from '../../src/renderer/features/characters/CharacterList';

const noop = () => undefined;

function source(path: string): string {
  if (path === 'src/renderer/styles.css') return readOrderedStylesheetSource();
  return readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
}

describe('Issue #479 Character header accessibility repair', () => {
  it('removes redundant create-view copy without changing the form rule', () => {
    const project = migrateProject(exampleProject);
    const imageAssets = project.assets.filter(
      (asset) => asset.kind === 'image',
    );
    const markup = renderToStaticMarkup(
      createElement(CharacterList, {
        characters: [],
        imageAssets: imageAssets.slice(0, 1),
        mode: 'create',
        onCreate: noop,
        onSelect: noop,
        presentation: 'landscape',
        selectedCharacterId: null,
        showHeading: false,
      }),
    );

    expect(markup).toContain('角色名称');
    expect(markup).toContain('普通表情');
    expect(markup).toContain('生气表情');
    expect(markup).toContain('张嘴图');
    expect(markup).not.toContain('创建含普通 / 生气表情的角色');
    expect(markup).not.toContain('至少需要两张不同的项目图片素材。');
    expect(markup).toContain('disabled=""');
  });

  it('keeps the character form and existing resource actions connected', () => {
    const dock = source('src/renderer/shell/ResourceActivityDock.tsx');
    const list = source('src/renderer/features/characters/CharacterList.tsx');

    expect(dock).not.toContain('hideLandscapeCharacterListTitle');
    expect(dock).not.toContain('resource-activity-heading-sr-only');
    expect(dock).toContain('icon={CirclePlus}');
    expect(dock).toContain("setCharacterView(characterCreating ? 'list' : 'create')");
    expect(dock).toContain("'新建角色'");
    expect(dock).toContain("'返回角色列表'");
    expect(list).not.toContain('character-empty-state-anchor');
    expect(list).toContain('data-testid="character-create-back"');
    expect(list).toContain('normalAssetId !== angryAssetId');
    expect(list).toContain('onCreate({');
  });

});
