// @vitest-environment happy-dom
import { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AssetLibrary, type AssetLibraryProps } from '../../src/renderer/features/assets/AssetLibrary';
import { ASSET_DRAG_MIME } from '../../src/renderer/features/assets/AssetDropPayload';
import { CharacterList, type CharacterListProps } from '../../src/renderer/features/characters/CharacterList';
import { LayerTransformPanel, type LayerTransformPanelProps } from '../../src/renderer/features/properties/LayerTransformPanel';
import { ResourceActivityDock, type ResourceActivityDockProps } from '../../src/renderer/shell/ResourceActivityDock';
import { RightInspector, type RightInspectorProps } from '../../src/renderer/shell/RightInspector';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildProject, IDS } from './domain/testProject';

function LegacyAssetLibrary() {
  const [view, setView] = useState<AssetLibraryProps['view']>('details');
  return createElement<AssetLibraryProps>(AssetLibrary, {
    snapshot: editorProjectStore.getSnapshot(),
    view,
    onViewChange: setView,
  });
}

describe('#1637 F002 copy cleanup on actual workbench components', () => {
  let host: HTMLDivElement;
  let root: Root;
  const render = async (child: React.ReactNode) => act(async () => root.render(child));
  const element = (testId: string) => host.querySelector<HTMLElement>(`[data-testid="${testId}"]`)!;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('IntersectionObserver', undefined);
    vi.stubGlobal('pandaStage', {
      assets: { readThumbnail: vi.fn(async ({ assetId }) => ({ ok: true, status: 'missing', assetId })) },
    });
    editorProjectStore.open('D:/issue1637-f002.pandastage', buildProject());
    shotStore.select(IDS.shot);
    selectionStore.clear();
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  });

  it('keeps a specific resource heading, named navigation and its real action in the noncompact host', async () => {
    await render(createElement<ResourceActivityDockProps>(ResourceActivityDock, {
      snapshot: editorProjectStore.getSnapshot()!,
      drawerOpen: true,
    }));
    const dock = element('resource-activity-dock');
    expect(dock.getAttribute('aria-labelledby')).toBe('resource-activity-heading');
    expect(dock.querySelector('#resource-activity-heading')?.textContent).toBe('镜头工作区');
    expect(dock.querySelector('.resource-activity-heading .eyebrow')).toBeNull();
    expect(dock.querySelector('nav[aria-label="编辑资源活动"]')).not.toBeNull();
    expect(element('resource-primary-action')).not.toBeNull();
  });

  it('keeps role creation, examples and navigation while showing a count only for a nonempty list', async () => {
    const project = buildProject();
    const common: CharacterListProps = {
      characters: [],
      imageAssets: project.assets.filter(asset => asset.kind === 'image'),
      mode: 'list',
      presentation: 'landscape',
      selectedCharacterId: null,
      onCreate: vi.fn(),
      onSelect: vi.fn(),
    };
    await render(createElement(CharacterList, common));
    expect(element('character-list-view').textContent).not.toContain('角色资源');
    expect(host.querySelector('.character-list-heading span')).toBeNull();
    expect(element('character-empty-state').querySelectorAll('figure')).toHaveLength(2);
    await render(createElement(CharacterList, { ...common, characters: project.characters }));
    expect(host.querySelector('.character-list-heading span')?.textContent).toBe('1 个角色');
    const back = vi.fn();
    await render(createElement(CharacterList, { ...common, mode: 'create', presentation: 'default', onBack: back }));
    await act(async () => element('character-create-back').click());
    expect(back).toHaveBeenCalledOnce();
  });

  it('preserves the semantic Properties heading and create action while keeping only one selection instruction', async () => {
    await render(createElement<RightInspectorProps>(RightInspector, {
      embedded: true,
      layerListDocked: true,
      shellMode: 'landscape',
    }));
    const inspector = element('right-inspector');
    expect(inspector.getAttribute('aria-labelledby')).toBe('right-inspector-heading');
    const heading = inspector.querySelector('h2#right-inspector-heading');
    expect(heading?.classList.contains('sr-only')).toBe(true);
    expect(heading?.textContent).toBe('属性');
    expect(inspector.querySelector('.right-inspector-heading button')?.textContent).toBe('新建控制层');
    expect(element('right-inspector-empty-state').textContent).toBe('在画布或图层列表中选择对象。');

    await render(createElement<RightInspectorProps>(RightInspector, {
      embedded: true, shellMode: 'landscape', onDrawerOpenChange: vi.fn(),
    }));
    expect(inspector.querySelector('#right-inspector-heading')?.classList.contains('sr-only')).toBe(false);
    expect(element('inspector-inline-close').getAttribute('aria-label')).toBe('关闭属性');

    await render(createElement<LayerTransformPanelProps>(LayerTransformPanel));
    const transform = element('layer-transform-panel');
    expect(transform.querySelector('h3')?.textContent).toBe('图层变换');
    expect(transform.querySelector('.eyebrow')).toBeNull();
    expect(transform.querySelectorAll('p')).toHaveLength(1);
    expect(transform.querySelector('p')?.textContent).toBe('在画布或图层列表中选择图层。');
    expect(element('layer-transform-status').textContent).toBe('');
  });

  it('keeps noncompact Details and Back with quiet no-op dragging and an intact payload', async () => {
    await render(createElement(LegacyAssetLibrary));
    const details = element('asset-details-view');
    expect(details.getAttribute('aria-labelledby')).toBe('asset-details-view-heading');
    expect(details.querySelector('#asset-details-view-heading')?.textContent).toBe('素材详情');
    expect(details.querySelector('.asset-details-view-heading .eyebrow')).toBeNull();
    await act(async () => element('asset-details-back').click());

    const library = element('asset-library');
    const card = library.querySelector<HTMLElement>(`[data-asset-id="${IDS.assetBg}"]`)!;
    const transfer = new DataTransfer();
    const dispatch = async (target: HTMLElement, type: string) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(event, { dataTransfer: transfer });
      await act(async () => target.dispatchEvent(event));
      return event;
    };
    const before = editorProjectStore.getSnapshot();
    const statusBefore = library.querySelector('.asset-library-status')?.textContent;
    await dispatch(card, 'dragstart');
    expect(JSON.parse(transfer.getData(ASSET_DRAG_MIME))).toMatchObject({ assetId: IDS.assetBg });
    expect(library.querySelector('.asset-library-status')?.textContent).toBe(statusBefore);
    expect((await dispatch(library, 'dragover')).defaultPrevented).toBe(true);
    expect(library.classList.contains('asset-library-drag-over')).toBe(true);
    expect((await dispatch(library, 'drop')).defaultPrevented).toBe(true);
    expect(library.classList.contains('asset-library-drag-over')).toBe(false);
    await dispatch(card, 'dragend');
    expect(library.querySelector('.asset-library-status')?.textContent).toBe(statusBefore);
    expect(editorProjectStore.getSnapshot()).toBe(before);
  });
});
