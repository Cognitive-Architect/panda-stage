// @vitest-environment happy-dom
import { characterPartVisibleBoundsInSource } from '../../src/domain/character-part-instance';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  CharacterService,
  LayerService,
  type CharacterPart,
  type ImageAsset,
} from '../../src/domain';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { CharacterPartInstanceSourceControl } from '../../src/renderer/features/properties/CharacterPartInstanceSourceControl';
import { CharacterPartInstanceService } from '../../src/domain/services/CharacterPartInstanceService';
import { HandGripAnchorEditor } from '../../src/renderer/features/characters/HandGripAnchorEditor';
import { IDS, buildProject } from './domain/testProject';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

function setupHandInstance() {
  const base = buildProject();
  const baseAsset = base.assets.find((a): a is ImageAsset => a.id === IDS.assetChar && a.kind === 'image')!;
  const closeUpAsset: ImageAsset = {
    ...baseAsset,
    id: randomUUID(),
    name: '近景握拳',
    relativePath: 'assets/closeup-hand.png',
    width: 300,
    height: 180,
    sha256: undefined,
  };
  const handPart: CharacterPart = {
    partId: randomUUID(),
    assetId: baseAsset.id,
    source: { kind: 'manual', sourceId: 'hand:right' },
    drawOrder: 0,
    visible: true,
    imageMapping: { sourceWidth: 160, sourceHeight: 160, crop: { x: 0, y: 0, width: 160, height: 160 }, exportScale: 1 },
    restTransform: { a: 1, b: 0, c: 0, d: 1, tx: 10, ty: 20 },
  };
  const originalNoHash = { ...baseAsset, width: 160, height: 160, sha256: undefined };
  const created = new CharacterService().createAdaptiveParts({
    ...base,
    assets: base.assets.map(a => a.id === baseAsset.id ? originalNoHash : a).concat(closeUpAsset),
  }, {
    name: 'Hand swap actor',
    parts: [handPart],
    sourceRootTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
  });
  const characterId = created.characters.at(-1)!.id;
  const placed = new LayerService().createFromAdaptiveCharacter(created, IDS.shot, characterId, { x: 400, y: 360 });
  editorProjectStore.open('hand-swap-anchor-editor', placed.project);
  shotStore.select(IDS.shot);
  timelineUiStore.seek(0, placed.project.shots[0]!.durationMs);
  expect(selectionStore.enterCharacterInstanceEdit(placed.layer.id)).toBe(true);
  selectionStore.selectCharacterInstanceItem('part', handPart.partId);
  return {
    layerId: placed.layer.id,
    handPart,
    originalAsset: originalNoHash,
    closeUpAsset,
  };
}

describe('CharacterPartInstanceSourceControl interactive grip anchors (#1982 / #2032)', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    selectionStore.clear();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  });

  it('lets the author pick/adjust grip anchors on original & replacement artwork, previews alignment, cancels cleanly, and commits one undoable hand swap', async () => {
    vi.stubGlobal('pandaStage', {
      assets: {
        readThumbnail: vi.fn(async () => ({ ok: true, status: 'ready', dataUrl: 'data:image/png;base64,iVBORw0KGgo=' })),
      },
    });
    const { layerId, handPart, originalAsset, closeUpAsset } = setupHandInstance();
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    const snapshot = editorProjectStore.getSnapshot()!;
    const source = {
      kind: 'image' as const,
      assetId: originalAsset.id,
      imageMapping: handPart.imageMapping!,
    };

    const render = (disabled = false) => act(async () => {
      root.render(createElement(CharacterPartInstanceSourceControl, {
        snapshot: editorProjectStore.getSnapshot() ?? snapshot,
        partId: handPart.partId,
        partName: '右手',
        source,
        baseSource: source,
        autoKey: false,
        legalKeyFrame: true,
        overridden: false,
        disabled,
      }));
    });

    try {
      await render();
      // Open original-size replacement picker so close-up margins stay exact.
      const trigger = host.querySelector<HTMLButtonElement>('[data-testid="character-instance-source-original"]')!;
      await act(async () => trigger.click());

      // Select close-up hand asset in the swap dialog.
      const assetBtn = [...document.body.querySelectorAll('button')]
        .find(btn => btn.textContent?.includes(closeUpAsset.name));
      expect(assetBtn, 'close-up hand asset button').toBeDefined();
      await act(async () => assetBtn!.click());

      // Expand the grip anchor calibration section and adjust both anchors.
      const anchorEditor = document.body.querySelector('[data-testid="hand-grip-anchor-editor"]')!;
      expect(anchorEditor, 'hand-grip-anchor-editor').not.toBeNull();
      await vi.waitFor(() => {
        const imgs = anchorEditor.querySelectorAll<HTMLImageElement>('.hand-grip-image-frame img');
        expect(imgs.length).toBeGreaterThanOrEqual(2);
        expect(imgs[0]!.getAttribute('src')).toContain('data:image/png;base64,');
        expect(imgs[1]!.getAttribute('src')).toContain('data:image/png;base64,');
      });
      const setNumber = async (label: string, value: string) => {
        const input = document.body.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
        expect(input, label).not.toBeNull();
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        });
      };
      // Clearing NumericField must NOT overwrite anchor with 0!
      await setNumber('原手型握点 X', '');
      expect(document.body.querySelector<HTMLInputElement>('input[aria-label="原手型握点 X"]')!.value).not.toBe('0');
      await setNumber('原手型握点 X', '32');
      await setNumber('原手型握点 Y', '48');
      await setNumber('新手型握点 X', '210');
      await setNumber('新手型握点 Y', '126');
      const preview = document.body.querySelector('[data-testid="hand-grip-anchor-preview"]')!;
      expect(preview).not.toBeNull();
      expect(preview.getAttribute('data-gap-px')).toBe('0.000');

      // Cancel must NOT write the project or add history.
      const cancelBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="character-swap-cancel"]')!;
      await act(async () => cancelBtn.click());
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
      expect(editorProjectStore.getSnapshot()!.project.shots[0]!.layers.find(l => l.id === layerId)?.characterPartOverrides).toBeUndefined();

      // Re-open, select close-up hand, set anchors, and confirm.
      await act(async () => trigger.click());
      const assetBtn2 = [...document.body.querySelectorAll('button')]
        .find(btn => btn.textContent?.includes(closeUpAsset.name))!;
      await act(async () => assetBtn2.click());
      await setNumber('原手型握点 X', '44');
      await setNumber('原手型握点 Y', '48');
      await setNumber('新手型握点 X', '210');
      await setNumber('新手型握点 Y', '126');
      await render(true);
      await render();
      const confirmBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="character-swap-confirm"]')!;
      await act(async () => confirmBtn.click());

      await vi.waitFor(() => {
        const override = editorProjectStore.getSnapshot()!.project.shots[0]!.layers
          .find(l => l.id === layerId)?.characterPartOverrides?.[handPart.partId]?.visual;
        expect(override).toBeDefined();
      });
      const visual = editorProjectStore.getSnapshot()!.project.shots[0]!.layers
        .find(l => l.id === layerId)!.characterPartOverrides![handPart.partId]!.visual!;
      const mappedX = visual.alignment.a * 210 + visual.alignment.c * 126 + visual.alignment.tx;
      const mappedY = visual.alignment.b * 210 + visual.alignment.d * 126 + visual.alignment.ty;
      expect(visual.source).toMatchObject({ kind: 'image', assetId: closeUpAsset.id });
      expect(mappedX).toBeCloseTo(44, 3);
      expect(mappedY).toBeCloseTo(48, 3);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);

      // Single undo reverts ONLY the hand swap.
      await act(async () => { editorProjectStore.undo(); });
      expect(editorProjectStore.getSnapshot()!.project.shots[0]!.layers
        .find(l => l.id === layerId)?.characterPartOverrides).toBeUndefined();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('keeps preview and committed alignment identical for default visible-bounds centers (R4 #2118)', () => {
    const base = buildProject();
    const baseAsset = base.assets.find((a): a is ImageAsset => a.id === IDS.assetChar && a.kind === 'image')!;
    const origAsset: ImageAsset = { ...baseAsset, width: 100, height: 100, sha256: undefined };
    const nextAsset: ImageAsset = { ...origAsset, id: randomUUID(), name: 'Shifted hand', relativePath: 'assets/shifted.png' };
    const handPart: CharacterPart = {
      partId: randomUUID(),
      assetId: origAsset.id,
      source: { kind: 'manual', sourceId: 'hand:right' },
      drawOrder: 0,
      visible: true,
      imageMapping: { sourceWidth: 100, sourceHeight: 100, crop: { x: 0, y: 0, width: 100, height: 100 }, exportScale: 1 },
      restTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
    };
    const created = new CharacterService().createAdaptiveParts({
      ...base,
      assets: base.assets.map(a => a.id === origAsset.id ? origAsset : a).concat(nextAsset),
    }, { name: 'R4 actor', parts: [handPart], sourceRootTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 } });
    const placed = new LayerService().createFromAdaptiveCharacter(created, IDS.shot, created.characters.at(-1)!.id, { x: 0, y: 0 });
    const svc = new CharacterPartInstanceService();
    const planned = svc.planReplacementWithAnchors(placed.project, {
      shotId: IDS.shot,
      layerId: placed.layer.id,
      partId: handPart.partId,
      source: {
        kind: 'image',
        assetId: nextAsset.id,
        imageMapping: { sourceWidth: 100, sourceHeight: 100, crop: { x: 0, y: 0, width: 100, height: 100 }, exportScale: 1 },
      },
      sizeMode: 'fit',
      originalVisibleBounds: { x: 0, y: 30, width: 40, height: 40 },
      visibleBounds: { x: 60, y: 30, width: 40, height: 40 },
    });
    expect(planned.effectiveAnchors).toEqual({
      original: { x: 20, y: 50 },
      replacement: { x: 80, y: 50 },
    });
    expect(planned.visual.alignment.tx).toBe(-60);
    expect(planned.visual.alignment.ty).toBe(0);
    const committed = svc.replace(placed.project, {
      shotId: IDS.shot,
      layerId: placed.layer.id,
      partId: handPart.partId,
      source: {
        kind: 'image',
        assetId: nextAsset.id,
        imageMapping: { sourceWidth: 100, sourceHeight: 100, crop: { x: 0, y: 0, width: 100, height: 100 }, exportScale: 1 },
      },
      sizeMode: 'fit',
      originalVisibleBounds: { x: 0, y: 30, width: 40, height: 40 },
      visibleBounds: { x: 60, y: 30, width: 40, height: 40 },
    }).shots[0]!.layers.find(l => l.id === placed.layer.id)!.characterPartOverrides![handPart.partId]!.visual!;
    expect(committed.alignment).toEqual(planned.visual.alignment);
  });

  it('cancels an in-flight slow decode with Escape without mutating the project and keeps reopening usable (S1 #2119)', async () => {
    const base = buildProject();
    const baseAsset = base.assets.find((a): a is ImageAsset => a.id === IDS.assetChar && a.kind === 'image')!;
    const closeUpAsset: ImageAsset = {
      ...baseAsset,
      id: randomUUID(),
      name: '慢图手型',
      relativePath: 'assets/slow-hand.png',
      width: 240,
      height: 160,
      sha256: 'a'.repeat(64),
    };
    const handPart: CharacterPart = {
      partId: randomUUID(),
      assetId: baseAsset.id,
      source: { kind: 'manual', sourceId: 'hand:right' },
      drawOrder: 0,
      visible: true,
      imageMapping: { sourceWidth: 160, sourceHeight: 160, crop: { x: 0, y: 0, width: 160, height: 160 }, exportScale: 1 },
      restTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
    };
    const originalNoHash = { ...baseAsset, width: 160, height: 160, sha256: undefined };
    const created = new CharacterService().createAdaptiveParts({
      ...base,
      assets: base.assets.map(a => a.id === baseAsset.id ? originalNoHash : a).concat(closeUpAsset),
    }, { name: 'Slow decode actor', parts: [handPart], sourceRootTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 } });
    const placed = new LayerService().createFromAdaptiveCharacter(created, IDS.shot, created.characters.at(-1)!.id, { x: 300, y: 300 });
    editorProjectStore.open('s1-slow-decode', placed.project);
    shotStore.select(IDS.shot);
    timelineUiStore.seek(0, placed.project.shots[0]!.durationMs);
    expect(selectionStore.enterCharacterInstanceEdit(placed.layer.id)).toBe(true);
    selectionStore.selectCharacterInstanceItem('part', handPart.partId);

    let resolveSlowImage!: (res: unknown) => void;
    const readCanvasImage = vi.fn(() => new Promise((resolve) => { resolveSlowImage = resolve; }));
    vi.stubGlobal('pandaStage', {
      assets: {
        readThumbnail: vi.fn(async () => ({ ok: true, status: 'ready', dataUrl: 'data:image/png;base64,iVBORw0KGgo=' })),
        readCanvasImage,
      },
    });
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    const snapshot = editorProjectStore.getSnapshot()!;
    const source = { kind: 'image' as const, assetId: originalNoHash.id, imageMapping: handPart.imageMapping! };
    try {
      await act(async () => {
        root.render(createElement(CharacterPartInstanceSourceControl, {
          snapshot, partId: handPart.partId, partName: '右手', source, baseSource: source,
          autoKey: false, legalKeyFrame: true, overridden: false, disabled: false,
        }));
      });
      await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="character-instance-source-replace"]')!.click());
      const assetBtn = [...document.body.querySelectorAll('button')].find(b => b.textContent?.includes(closeUpAsset.name))!;
      await act(async () => assetBtn.click());
      await act(async () => document.body.querySelector<HTMLButtonElement>('[data-testid="character-swap-confirm"]')!.click());
      await vi.waitFor(() => expect(readCanvasImage).toHaveBeenCalledTimes(1));

      // Press Escape via dialog cancel button while slow decode is pending.
      await act(async () => document.body.querySelector<HTMLButtonElement>('[data-testid="character-swap-cancel"]')!.click());
      const afterCancelRev = editorProjectStore.getSnapshot()!.revision;
      await act(async () => {
        resolveSlowImage({ ok: true, status: 'missing' });
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(editorProjectStore.getSnapshot()!.revision).toBe(afterCancelRev);
      expect(editorProjectStore.getSnapshot()!.dirty).toBe(false);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
      expect(editorProjectStore.getSnapshot()!.project.shots[0]!.layers.find(l => l.id === placed.layer.id)?.characterPartOverrides).toBeUndefined();
      // Reopen dialog still works cleanly.
      await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="character-instance-source-replace"]')!.click());
      expect(document.body.querySelector('[data-testid="character-swap-confirm"]')).not.toBeNull();

      // T6 #2120: temporary suspend (disabled true -> false) preserves selected asset & grip draft!
      const assetBtn2 = [...document.body.querySelectorAll('button')].find(b => b.textContent?.includes(closeUpAsset.name))!;
      await act(async () => assetBtn2.click());
      const xInput = document.body.querySelector<HTMLInputElement>('input[aria-label="原手型握点 X"]')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(xInput, '44');
        xInput.dispatchEvent(new Event('input', { bubbles: true }));
        xInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      });
      await act(async () => {
        root.render(createElement(CharacterPartInstanceSourceControl, {
          snapshot, partId: handPart.partId, partName: '右手', source, baseSource: source,
          autoKey: false, legalKeyFrame: true, overridden: false, disabled: true,
        }));
      });
      expect(document.body.querySelector('[data-testid="character-swap-confirm"]')).toBeNull();
      await act(async () => {
        root.render(createElement(CharacterPartInstanceSourceControl, {
          snapshot, partId: handPart.partId, partName: '右手', source, baseSource: source,
          autoKey: false, legalKeyFrame: true, overridden: false, disabled: false,
        }));
      });
      expect(document.body.querySelector('[data-testid="character-swap-confirm"]')).not.toBeNull();
      expect(document.body.querySelector<HTMLInputElement>('input[aria-label="原手型握点 X"]')!.value).toBe('44');
      await act(async () => document.body.querySelector<HTMLButtonElement>('[data-testid="character-swap-confirm"]')!.click());
      expect(readCanvasImage).toHaveBeenCalledTimes(2);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('keeps measured Graphic ink in unscaled source coordinates for fitting and grip defaults', () => {
    const ink = { x: -18, y: 7, width: 42, height: 38 };
    expect(characterPartVisibleBoundsInSource(
      { kind: 'fla-graphic', animationId: randomUUID() }, ink, { x: -50, y: -20, width: 100, height: 80 },
    )).toEqual(ink);
  });

  it('respects non-zero Graphic origin bounds in HandGripAnchorEditor (S3 #2119)', async () => {
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    const changes: Array<{ original: { x: number; y: number }; replacement: { x: number; y: number } }> = [];
    const bounds = { x: -50, y: -50, width: 100, height: 100 };
    try {
      await act(async () => {
        root.render(createElement(HandGripAnchorEditor, {
          originalLabel: '原 Graphic',
          originalSrc: null,
          originalBounds: bounds,
          replacementLabel: '新 Graphic',
          replacementSrc: null,
          replacementBounds: bounds,
          anchors: { original: { x: 0, y: 0 }, replacement: { x: 0, y: 0 } },
          alignment: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
          onChange: (next) => changes.push(next),
          onReset: () => {},
        }));
      });
      const surface = host.querySelector<HTMLDivElement>('[data-testid="hand-grip-pick-original"]')!;
      const crosshair = surface.querySelector<HTMLElement>('.hand-grip-crosshair')!;
      expect(crosshair.style.left).toBe('50%');
      expect(crosshair.style.top).toBe('50%');
      vi.spyOn(surface, 'getBoundingClientRect').mockReturnValue({
        left: 0, top: 0, width: 100, height: 100, right: 100, bottom: 100, x: 0, y: 0, toJSON: () => ({}),
      });
      await act(async () => surface.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 50, clientY: 50 })));
      expect(changes.at(-1)?.original).toEqual({ x: 0, y: 0 });
      await act(async () => surface.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 0, clientY: 0 })));
      expect(changes.at(-1)?.original).toEqual({ x: -50, y: -50 });
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
