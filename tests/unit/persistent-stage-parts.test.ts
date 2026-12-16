import { describe, expect, it } from 'vitest';
import type { EvaluatedFlaGraphicVisual, LayerVisualHeadGroup } from '../../src/domain';
import { canRetainStagePartNodes } from '../../src/renderer/stage/persistent-stage-parts';
import { buildStageLayerRenderInstruction } from '../../src/shared/stage/layer-render-contract';
import type { StageRenderPart } from '../../src/shared/stage/render-model';
import { buildProject } from './domain/testProject';

const image = {};
const texture = {};
const project = buildProject();
const asset = project.assets.find(asset => asset.kind === 'image')!;
const render = buildStageLayerRenderInstruction({
  id: 'body', assetId: asset.id, assetWidth: 10, assetHeight: 10, x: 0, y: 0,
  scaleX: 1, scaleY: 1, flipX: false, rotationDeg: 0, opacity: 1, visible: true, zIndex: 1,
}, { width: 100, height: 100 }, false);
const visual = { frameOrdinal: 12 } as EvaluatedFlaGraphicVisual;
const headGroup: LayerVisualHeadGroup = { id: 'head', pivot: { x: 4, y: 4 },
  partIds: ['head'], transform: { translateX: 0, translateY: 0, rotationDeg: 0, scaleX: 1, scaleY: 1 } };
const stageParts = () => ({
  ownerLayerId: 'actor',
  composite: true,
  scheduleLayerDraw: false,
  visualBounds: { x: 0, y: 0, width: 10, height: 10 },
  headGroup: structuredClone(headGroup),
  parts: [
    { id: 'body', slot: 'body' as const, drawOrder: 0, asset, sourceUrl: 'body.png', render: { ...render } },
    { id: 'head', slot: 'head' as const, drawOrder: 1, asset, sourceUrl: '', flaGraphic: visual, render: { ...render } },
  ] satisfies StageRenderPart[],
  resources: [{ id: 'tex', asset, sourceUrl: 'tex.png' }],
  images: new Map([['body', image], ['tex', texture]]),
});

describe('persistent formal Stage local visual nodes', () => {
  it('keeps matching parts through fresh evaluated rows and unrelated resource readiness', () => {
    const before = stageParts();
    const after = stageParts();
    after.images.set('different-actor', {});
    expect(canRetainStagePartNodes(before, after)).toBe(true);
  });

  it('rebuilds through actual part deformation, head projection, FLA edits and resource replacement', () => {
    const before = stageParts(), after = stageParts();
    const localChanged = { ...after.parts[0]!, render: { ...render, scaleY: 1.1 } };
    expect(canRetainStagePartNodes(before, { ...after, parts: [localChanged, after.parts[1]!] })).toBe(false);
    after.headGroup.pivot.x++;
    expect(canRetainStagePartNodes(before, after)).toBe(false);
    const recolored = stageParts();
    const changedParts: StageRenderPart[] = recolored.parts.map(part => part.id === 'head' ? { ...part, flaGraphic: { ...visual } } : part);
    expect(canRetainStagePartNodes(before, { ...recolored, parts: changedParts })).toBe(false);
    const decodedAgain = stageParts();
    decodedAgain.images.set('tex', {});
    expect(canRetainStagePartNodes(before, decodedAgain)).toBe(false);
  });
});

it('invalidates native Stage nodes on a particle seek even when local bounds and brush stay the same', () => {
  const baseline = stageParts();
  const at = (frameKey: string) => ({ ...baseline, parts: baseline.parts.map(part =>
    ({ ...part, particleBatch: { frameKey, sprites: [] } })) });
  expect(canRetainStagePartNodes(at('2500'), at('2500'))).toBe(true);
  expect(canRetainStagePartNodes(at('2500'), at('2542'))).toBe(false);
});
