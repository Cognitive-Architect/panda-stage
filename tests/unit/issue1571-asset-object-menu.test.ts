// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import exampleProject from '../../demo-project/project-v1.example.json';
import { migrateProject, ProjectSchema } from '../../src/domain';
import { AssetLibrary } from '../../src/renderer/features/assets/AssetLibrary';
import { selectAssetLibraryItems } from '../../src/renderer/stores/assetLibrarySelectors';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { asExpressionCharacter } from '../helpers/characterAssertions';

describe('asset object commands for shared images', () => {
  let container: HTMLDivElement;
  let root: Root;
  let sharedRows: HTMLElement[];
  let otherImage: HTMLElement;
  let audio: HTMLElement;

  const target = (row: HTMLElement) => row.querySelector<HTMLElement>('[data-asset-browser-target]')!;
  const select = (row: HTMLElement, ctrlKey = false) =>
    act(() => target(row).dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey })));
  const contextMenu = (row: HTMLElement) => act(() => target(row).dispatchEvent(new MouseEvent(
    'contextmenu', { bubbles: true, cancelable: true },
  )));
  const command = (id: string) => document.querySelector<HTMLElement>(`[data-asset-command="${id}"]`);

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const project = migrateProject(exampleProject);
    const character = asExpressionCharacter(project.characters[0]!);
    const shared = character.expressions[0]!;
    const fixture = ProjectSchema.parse({
      ...project,
      characters: [{ ...character, expressions: [
        ...character.expressions,
        { ...shared, id: '15710000-0000-4000-8000-000000000001', name: 'Alternate neutral' },
      ] }],
    });
    editorProjectStore.open('D:/issue1571/project.pandastage', fixture);
    container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
    act(() => root.render(createElement(AssetLibrary, {
      snapshot: editorProjectStore.getSnapshot(),
      compactImport: true,
    })));
    const items = selectAssetLibraryItems(fixture, 'all');
    const row = (id: string) => container.querySelector<HTMLElement>(`[data-asset-browser-item-id="${id}"]`)!;
    sharedRows = items.flatMap(item => item.kind === 'asset' && item.entry.asset.id === shared.assetId ? [row(item.id)] : []);
    otherImage = row(items.find(item => item.kind === 'asset' && item.entry.asset.id === character.expressions[1]!.assetId)!.id);
    audio = row(items.find(item => item.kind === 'asset' && item.entry.asset.kind === 'audio')!.id);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  });

  it.each(['context', 'more'] as const)('offers single image commands from the %s menu', entry => {
    expect(sharedRows).toHaveLength(2);
    const [first, second] = sharedRows as [HTMLElement, HTMLElement];
    select(first);
    select(second, true);
    if (entry === 'context') contextMenu(second);
    else act(() => second.querySelector('button.asset-browser-more')!.dispatchEvent(new KeyboardEvent(
      'keydown', { key: 'Enter', bubbles: true, cancelable: true },
    )));

    expect(sharedRows.map(row => target(row).getAttribute('aria-pressed'))).toEqual(['true', 'true']);
    expect(command('rename')).not.toBeNull();
    expect(command('delete')).not.toBeNull();
    expect(command('batch')).toBeNull();
    act(() => command('rename')!.click());
    expect(first.querySelector('[data-testid="asset-inline-rename"]')).toBeNull();
    expect(second.querySelector<HTMLInputElement>('[data-testid="asset-inline-rename"]')?.value).toBe('Panda neutral');
  });

  it('confirms irreversible file deletion once for the shared image and preserves the project on cancel', async () => {
    select(sharedRows[0]!);
    select(sharedRows[1]!, true);
    contextMenu(sharedRows[1]!);
    const before = editorProjectStore.getSnapshot();
    await act(async () => { command('delete')!.click(); });
    const dialog = document.querySelector('[data-testid="confirm-dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toMatch(/Panda neutral.*文件删除后无法撤销/u);
    expect(dialog?.getAttribute('aria-modal')).toBe('true');
    expect(editorProjectStore.getSnapshot()).toBe(before);
    await act(async () => {
      dialog!.querySelector<HTMLButtonElement>('[data-testid="confirm-dialog-cancel"]')!.click();
    });
    expect(document.querySelector('[data-testid="confirm-dialog"]')).toBeNull();
    expect(editorProjectStore.getSnapshot()).toBe(before);
  });

  it('opens batch organization for two distinct images despite the extra expression', () => {
    select(sharedRows[1]!);
    select(sharedRows[0]!, true);
    select(otherImage, true);
    contextMenu(otherImage);

    expect(command('rename')).toBeNull();
    expect(command('delete')).toBeNull();
    expect(command('batch-delete')?.getAttribute('title')).toBe('当前环境不支持批量删除');
    act(() => command('batch')!.click());
    const batch = container.querySelector('[data-testid="batch-image-controls"]')!;
    expect(batch.querySelector('strong')?.textContent).toBe('批量整理（2）');
    expect(Array.from(batch.querySelectorAll('ol li'), item => item.textContent)).toEqual([
      'Panda happy → Panda happy',
      'Panda neutral → Panda neutral',
    ]);
    const before = editorProjectStore.getSnapshot()!;
    act(() => batch.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    act(() => Array.from(batch.querySelectorAll('button')).find(button => button.textContent === '确认改名')!.click());
    const after = editorProjectStore.getSnapshot()!;
    expect(after.revision).toBe(before.revision + 1);
    expect(after.project.assets.map(asset => asset.name)).toEqual([
      'Bamboo background', 'Panda neutral 2', 'Panda happy 1', 'Opening dialogue',
    ]);
    act(() => { expect(editorProjectStore.undo()).toBe(true); });
    expect(editorProjectStore.getSnapshot()!.project).toEqual(before.project);
  });

  it('keeps image-only and single-target commands out of a mixed selection', () => {
    select(sharedRows[0]!);
    select(sharedRows[1]!, true);
    select(audio, true);
    contextMenu(sharedRows[0]!);

    expect(command('details')).not.toBeNull();
    expect(command('rename')).toBeNull();
    expect(command('delete')).toBeNull();
    expect(command('batch')).toBeNull();
  });
});
