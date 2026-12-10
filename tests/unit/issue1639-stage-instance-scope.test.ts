import { afterEach, describe, expect, it, vi } from 'vitest';
import { LayerService, ProjectSchema, ShotService } from '../../src/domain';
import {
  captureCharacterPartInstanceEditTarget,
  characterPartInstanceImageSource,
  replaceCharacterPartInstanceSource,
  restoreCharacterPartInstanceSource,
} from '../../src/renderer/features/characters/characterPartInstanceEdit';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore, EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore, LayerSelectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore, ShotStore } from '../../src/renderer/stores/shotStore';
import { buildBoneFixture } from '../helpers/boneTreeFixtures';
import { IDS } from './domain/testProject';

afterEach(() => {
  editorProjectStore.clear();
  selectionStore.clear();
  timelineUiStore.resetForShot();
  timelineUiStore.setCharacterMotionAutoKey(false);
  vi.unstubAllGlobals();
});

describe('#1639 formal instance-scope and swap command', () => {
  it('admits only a real, unlocked Part owner and restores the valid outer layer set', () => {
    const fixture = buildBoneFixture();
    const project = new ShotService().create(fixture.project, { name: '第二镜头', durationMs: 2_000 });
    const editor = new EditorProjectStore();
    const shots = new ShotStore(editor, new ShotService());
    const selection = new LayerSelectionStore(editor, shots);
    try {
      editor.open('D:/instance-edit', project);
      shots.select(fixture.shotId);
      selection.select(IDS.layerAsset);
      selection.toggleLayerSelection(fixture.layerId);
      const outer = selection.getSelectedLayerIds();
      const primary = selection.getSelectedLayerId();
      const anchor = selection.getSelectionAnchorLayerId();
      const before = editor.getSnapshot();
      expect(selection.enterCharacterInstanceEdit(IDS.layerChar)).toBe(false);
      expect(selection.enterCharacterInstanceEdit(fixture.layerId)).toBe(true);
      const scope = selection.getCharacterInstanceEditScope();
      expect(scope).toEqual({
        projectInstanceId: editor.getProjectInstanceId(),
        shotId: fixture.shotId,
        layerId: fixture.layerId,
        characterId: fixture.characterId,
      });
      expect(selection.getSelectedLayerIds()).toEqual([fixture.layerId]);
      selection.selectCharacterPart(fixture.partIds[0]!);
      expect(selection.getSelectedCharacterPartId()).toBe(fixture.partIds[0]);
      expect(selection.exitCharacterInstanceEdit()).toBe(true);
      expect(selection.getSelectedCharacterPartId()).toBeNull();
      expect(selection.getSelectedLayerIds()).toEqual(outer);
      expect(selection.getSelectedLayerId()).toBe(primary);
      expect(selection.getSelectionAnchorLayerId()).toBe(anchor);
      expect(editor.getSnapshot()).toBe(before);
      expect(editor.history.getSnapshot().undoCount).toBe(0);

      selection.enterCharacterInstanceEdit(fixture.layerId);
      shots.select(project.shots.at(-1)!.id);
      expect(selection.getCharacterInstanceEditScope()).toBeNull();
      shots.select(fixture.shotId);
      selection.enterCharacterInstanceEdit(fixture.layerId);
      editor.open('D:/instance-edit', project);
      expect(selection.getCharacterInstanceEditScope()).toBeNull();
      expect(selection.getSelectedCharacterPartId()).toBeNull();

      selection.enterCharacterInstanceEdit(fixture.layerId);
      const locked = ProjectSchema.parse({ ...project, shots: project.shots.map((shot) => ({
        ...shot, layers: shot.layers.map((layer) => layer.id === fixture.layerId ? { ...layer, locked: true } : layer),
      })) });
      editor.updateProject(locked);
      expect(selection.getCharacterInstanceEditScope()).toBeNull();
      expect(selection.enterCharacterInstanceEdit(fixture.layerId)).toBe(false);
    } finally {
      selection.dispose();
      shots.dispose();
    }
  });

  it('commits the selected Part only via the shared command; rapid exit and reentry invalidate a captured target', async () => {
    const fixture = buildBoneFixture();
    const b = new LayerService().createFromAdaptiveCharacter(
      fixture.project, fixture.shotId, fixture.characterId, { x: 1400, y: 520 },
    );
    editorProjectStore.open('D:/instance-drag', b.project);
    shotStore.select(fixture.shotId);
    const initial = editorProjectStore.getSnapshot()!;
    const asset = initial.project.assets.find((entry) => entry.id === IDS.assetChar2 && entry.kind === 'image')!;
    if (asset.kind !== 'image') throw new Error('Expected fixture image');
    const source = characterPartInstanceImageSource(asset);
    const partId = fixture.partIds[0]!;
    selectionStore.enterCharacterInstanceEdit(fixture.layerId);
    selectionStore.selectCharacterPart(partId);
    const stale = captureCharacterPartInstanceEditTarget()!;
    selectionStore.exitCharacterInstanceEdit();
    selectionStore.enterCharacterInstanceEdit(fixture.layerId);
    selectionStore.selectCharacterPart(partId);
    expect(await replaceCharacterPartInstanceSource({ target: stale, source })).toBe(false);
    expect(editorProjectStore.getSnapshot()).toBe(initial);

    expect(await replaceCharacterPartInstanceSource({ target: captureCharacterPartInstanceEditTarget()!, source })).toBe(true);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    const edited = editorProjectStore.getSnapshot()!.project;
    const layers = edited.shots.find(({ id }) => id === fixture.shotId)!.layers;
    expect(layers.find(({ id }) => id === fixture.layerId)?.characterPartOverrides?.[partId]?.visual?.source).toEqual(source);
    expect(layers.find(({ id }) => id === b.layer.id)?.characterPartOverrides).toBeUndefined();
    expect(edited.characters).toEqual(initial.project.characters);

    expect(restoreCharacterPartInstanceSource(captureCharacterPartInstanceEditTarget()!)).toBe(true);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
    editorProjectStore.undo();
    expect(editorProjectStore.getSnapshot()!.project).toEqual(edited);
  });

  it('abandons pending image decode on Part selection change and does not write an earlier target', async () => {
    const fixture = buildBoneFixture();
    const project = ProjectSchema.parse({ ...fixture.project, assets: fixture.project.assets.map((asset) =>
      asset.id === IDS.assetChar2 ? { ...asset, sha256: '1'.repeat(64) } : asset) });
    editorProjectStore.open('D:/instance-drag-stale', project);
    shotStore.select(fixture.shotId);
    const initial = editorProjectStore.getSnapshot()!;
    const asset = project.assets.find((entry) => entry.id === IDS.assetChar2)!;
    if (asset.kind !== 'image') throw new Error('Expected fixture image');
    let complete: ((value: unknown) => void) | undefined;
    const readCanvasImage = vi.fn(() => new Promise((resolve) => { complete = resolve; }));
    vi.stubGlobal('window', { pandaStage: { assets: { readCanvasImage } } });

    selectionStore.enterCharacterInstanceEdit(fixture.layerId);
    selectionStore.selectCharacterPart(fixture.partIds[0]!);
    const target = captureCharacterPartInstanceEditTarget()!;
    const pending = replaceCharacterPartInstanceSource({ target, source: characterPartInstanceImageSource(asset) });
    await Promise.resolve();
    expect(readCanvasImage).toHaveBeenCalledWith({
      projectRoot: initial.projectRoot,
      assetId: asset.id,
      sha256: asset.sha256,
    });
    selectionStore.selectCharacterPart(fixture.partIds[1]!);
    await expect(pending).resolves.toBe(false);
    complete?.({ ok: false });
    await Promise.resolve();
    expect(editorProjectStore.getSnapshot()).toBe(initial);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  });
});
