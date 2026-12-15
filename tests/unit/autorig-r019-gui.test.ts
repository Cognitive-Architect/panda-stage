// @vitest-environment happy-dom
import { randomUUID } from 'node:crypto';
import { createRoot } from 'react-dom/client';
import { act, createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CharacterBitmapSkinService,
  extractForegroundMask,
  generateBitmapSkinMesh,
  PROJECT_SCHEMA_VERSION,
  ProjectSchema,
  type AdaptivePartsCharacter,
  type CharacterBone,
  type Project,
} from '../../src/domain';
import { CharacterAutoRigControl } from '../../src/renderer/features/properties/CharacterAutoRigControl';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';

function buildSkinnedGuiProject(): Project {
  const now = '2026-12-15T00:00:00.000Z';
  const styleId = '10000000-0000-4000-8000-000000000001';
  const shotId = '10000000-0000-4000-8000-000000000002';
  const layerId = '10000000-0000-4000-8000-000000000003';
  const assetId = '10000000-0000-4000-8000-000000000010';
  const charId = '10000000-0000-4000-8000-000000000020';
  const voiceId = '10000000-0000-4000-8000-000000000030';
  const partId = '10000000-0000-4000-8000-000000000040';
  const bone1 = '10000000-0000-4000-8000-00000000b001';
  const bone2 = '10000000-0000-4000-8000-00000000b002';

  const w = 120;
  const h = 160;
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 20; y < 140; y += 1) {
    for (let x = 30; x < 90; x += 1) {
      const i = (y * w + x) * 4;
      data[i] = 80; data[i + 1] = 140; data[i + 2] = 220; data[i + 3] = 255;
    }
  }
  const { mask } = extractForegroundMask({ width: w, height: h, data });
  const bones: CharacterBone[] = [
    { id: bone1, name: '骨盆', semanticSlot: 'hips', parentBoneId: null, restLocal: { x: 0, y: 20, rotationDeg: -90 }, length: 45, inheritRotation: true },
    { id: bone2, name: '躯干', semanticSlot: 'torso', parentBoneId: bone1, restLocal: { x: 45, y: 0, rotationDeg: 0 }, length: 45, inheritRotation: true },
  ];
  const restTransform = { a: 1, b: 0, c: 0, d: 1, tx: -w / 2, ty: -h / 2 };
  const skin = generateBitmapSkinMesh(mask, w, h, bones, {
    partId,
    imageToCharacter: restTransform,
    gridSpacingPx: 24,
  });

  const base = ProjectSchema.parse({
    schemaVersion: PROJECT_SCHEMA_VERSION,
    id: randomUUID(),
    name: 'R019 GUI Test',
    width: 1920,
    height: 1080,
    fps: 24,
    assets: [
      {
        id: assetId,
        kind: 'image',
        name: 'hero.png',
        relativePath: 'assets/hero.png',
        mimeType: 'image/png',
        width: w,
        height: h,
        usage: 'character',
        keywords: [],
        sha256: 'a'.repeat(64),
      },
    ],
    animations: [],
    characters: [
      {
        id: charId,
        name: 'GUI Skinned Hero',
        mode: 'adaptive-parts',
        defaultVoiceProfileId: voiceId,
        defaultScale: 1,
        defaultFlipX: false,
        sourceRootTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
        parts: [
          {
            partId,
            displayName: 'Body',
            assetId,
            imageMapping: { sourceWidth: w, sourceHeight: h, crop: { x: 0, y: 0, width: w, height: h }, exportScale: 1 },
            source: { kind: 'manual', sourceId: 'manual:body' },
            restTransform,
            visible: true,
            drawOrder: 0,
          },
        ],
        bones,
        bindPose: {
          [bone1]: { x: 0, y: 20, rotationDeg: -90 },
          [bone2]: { x: 45, y: 0, rotationDeg: 0 },
        },
      },
    ],
    voiceProfiles: [{ id: voiceId, name: 'Voice', characterId: charId, locale: 'zh-CN', rate: 1, pitch: 0 }],
    subtitleStyles: [
      {
        id: styleId,
        name: 'Default',
        fontFamily: 'Microsoft YaHei',
        fontSize: 44,
        textColor: '#ffffff',
        backgroundColor: '#00000000',
        position: 'bottom',
        align: 'center',
        maxWidth: 1600,
      },
    ],
    shots: [
      {
        id: shotId,
        name: 'Shot 1',
        durationMs: 2000,
        defaultSubtitleStyleId: styleId,
        backgroundLayerId: null,
        layers: [
          {
            id: layerId,
            name: 'Hero Layer',
            source: { kind: 'character', characterId: charId },
            anchor: 'center',
            x: 960,
            y: 540,
            scaleX: 1,
            scaleY: 1,
            flipX: false,
            rotationDeg: 0,
            opacity: 1,
            visible: true,
            zIndex: 0,
            locked: false,
          },
        ],
        audioClips: [],
        dialogues: [],
        timelineEvents: [],
      },
    ],
    createdAt: now,
    updatedAt: now,
  });

  return new CharacterBitmapSkinService().attachSkin(base, charId, skin);
}

describe('R019: CharacterAutoRigControl direct interactive canvas editing & single-gesture history', () => {
  let container: HTMLDivElement | null = null;
  let root: ReturnType<typeof createRoot> | null = null;

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    container?.remove();
    container = null;
    editorProjectStore.clear();
  });

  it('renders selectable bone/brush/topology tools (no arrow-nudge buttons) and commits a multi-point brush stroke in ONE Undo entry', () => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const project = buildSkinnedGuiProject();
    editorProjectStore.open('/tmp/r019-gui-project', project);
    const snap = editorProjectStore.getSnapshot()!;
    const shot = snap.project.shots[0]!;
    const layer = shot.layers[0]!;
    const charBefore = snap.project.characters[0] as AdaptivePartsCharacter;
    const weightsBefore = JSON.stringify(charBefore.bitmapSkins![0]!.weights);
    const revBefore = snap.revision;

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(createElement(CharacterAutoRigControl, { snapshot: snap, shot, layer }));
    });

    const skinCanvas = container.querySelector('[data-testid="autorig-skin-canvas"]') as SVGSVGElement | null;
    expect(skinCanvas).not.toBeNull();
    const boneSelect = container.querySelector('select[aria-label="目标权重骨骼"]') as HTMLSelectElement | null;
    expect(boneSelect).not.toBeNull();
    expect(container.querySelector('input[aria-label="权重笔刷半径"]')).not.toBeNull();
    expect(container.querySelector('input[aria-label="权重笔刷强度"]')).not.toBeNull();
    const allButtonTexts = Array.from(container.querySelectorAll('button')).map((b) => b.textContent?.trim());
    expect(allButtonTexts).not.toContain('←');
    expect(allButtonTexts).not.toContain('→');
    expect(allButtonTexts).not.toContain('微调权重');

    // Select the second bone (`躯干`), mock bounding rect, and perform a real multi-point pointer brush stroke!
    act(() => {
      boneSelect!.value = charBefore.bones![1]!.id;
      boneSelect!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    skinCanvas!.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 200, height: 200, right: 200, bottom: 200, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;

    act(() => {
      skinCanvas!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 100, clientY: 90, pointerId: 1 }));
    });
    act(() => {
      skinCanvas!.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 100, clientY: 130, pointerId: 1 }));
    });
    act(() => {
      skinCanvas!.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: 100, clientY: 130, pointerId: 1 }));
    });

    const afterSnap = editorProjectStore.getSnapshot()!;
    const charAfter = afterSnap.project.characters[0] as AdaptivePartsCharacter;
    const weightsAfter = JSON.stringify(charAfter.bitmapSkins![0]!.weights);
    expect(weightsAfter).not.toBe(weightsBefore);
    expect(afterSnap.revision).toBe(revBefore + 1);

    // Undo cleanly restores exact original weights in ONE step!
    let undone = false;
    act(() => {
      undone = editorProjectStore.undo();
    });
    expect(undone).toBe(true);
    const afterUndoChar = editorProjectStore.getSnapshot()!.project.characters[0] as AdaptivePartsCharacter;
    expect(JSON.stringify(afterUndoChar.bitmapSkins![0]!.weights)).toBe(weightsBefore);
  });
});
