import { projectActorDelivery, actorOutput } from '../../src/shared/actor-delivery';
import { DEFAULT_EXPORT_OUTPUT_CONFIGURATION, configureFormalOutput, withPresentationViewport } from '../../src/shared/export-output-profile';
import { saveEditorialSequence } from '../../src/domain/services/EditorialSequenceService';
import { projectEditorialPresentation, saveSequencePresentation, sequenceSubtitleCaptions } from '../../src/domain/services/EditorialPresentationService';
import { editLayerEffectStack } from '../../src/domain/services/LayerEffectStackService';
import { setAdjustmentLayer } from '../../src/domain/services/AdjustmentLayerService';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { LayerMotionService } from '../../src/domain/services/LayerMotionService';
import { captureExportStageCanvas, resizeExportOutputCanvas, composeCapturedExportOutput, ExportOutputSurfaces } from '../../src/export-renderer/stage-capture';
import { ProjectSchema } from '../../src/domain/models/project';
import { LayerSchema } from '../../src/domain/models/layer';
import { addCompositionInstance, createBlankComposition, saveCompositionContent, setCompositionCrop } from '../../src/domain/services/CompositionService';
import { evaluateShotAtTime } from '../../src/domain/evaluate-shot-at-time';
import { CharacterBitmapSkinService } from '../../src/domain/services/CharacterBitmapSkinService';
import { CharacterBoneService } from '../../src/domain/services/CharacterBoneService';
import { prepareShotCamera } from '../../src/domain/shot-camera';
import { evaluateExportShotAtTime, evaluateFormalExportFrame } from '../../src/export-renderer/evaluateExportShotAtTime';
import { setParticleEmitter } from '../../src/domain/services/ParticleEmitterService';
import { resolveLayerVisualParts } from '../../src/domain/selectors/visualParts';
import { buildStageNestedGroup } from '../../src/shared/stage/render-model';
import { compositeEditorialCanvases } from '../../src/export-renderer/editorial-transition-canvas';
import { addPinWarpHandle, createPinWarp, evaluatePinWarpAtTime, pinWarpRectForGraphic, setPinWarpPinAtTime } from '../../src/domain/pin-warp';
import { createStructuredWarpTexture, drawPinWarpImage } from '../../src/renderer/stage/pinWarpCanvas';
import { traceBitmapToNativeGraphic } from '../../src/domain/native-bitmap-trace';
import { exportNativeGraphicSvg, planEditableSvg } from '../../src/domain/native-graphic-svg';
import { createBlankNativeGraphicDefinition, createNativeGraphicFromSvgPlan, setNativeGraphicDrawing } from '../../src/domain/services/NativeGraphicDefinitionService';
import { nativeGraphicBoolean } from '../../src/domain/native-graphic-geometry';
import { evaluateFlaGraphicVisual } from '../../src/domain/evaluate-fla-graphic';
import { renderFlaGraphicCanvas } from '../../src/renderer/features/canvas/flaGraphicCanvasRenderer';
import { buildProject } from '../unit/domain/testProject';
import { isNativeFlaGraphicDefinition } from '../../src/domain/models/animation';
import { processOrderedLayerEffects } from '../../src/renderer/stage/layerVisualEffects';
import type { EvaluatedLayerEffect } from '../../src/domain/models/layerEffectStack';
import { defaultLayerVisualEffects } from '../../src/domain/models/layerVisualEffects';
import { DEFAULT_PARTICLE_EMITTER } from '../../src/domain/models/particleEmitter';
import { sampleParticleEmitter } from '../../src/domain/particle-emitter';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { Group, Layer, Rect, Stage } from 'react-konva';
import type Konva from 'konva';
import { StageHistoryImages, StagePartImages, StageRenderer } from '../../src/renderer/stage/StageRenderer';
import { flatSilhouetteProjection, planFlatSilhouette } from '../../src/domain/services/FlatSilhouetteObservation';
import type { StageRenderPart } from '../../src/shared/stage/render-model';

const output = document.querySelector('pre')!;

async function fill(color: string) {
  const image = new Image();
  image.src = 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="24" height="20"><rect width="24" height="20" fill="${color}"/></svg>`);
  await image.decode();
  return image;
}

async function verify() {
  const images = new Map([['bottom', await fill('#ee2211')], ['top', await fill('#1122cc')]]);
  const parts: StageRenderPart[] = ['bottom', 'top'].map((id, index) => ({
    id, slot: 'single', drawOrder: index, asset: { id, kind: 'image', name: id,
      relativePath: '', mimeType: 'image/png', width: 24, height: 20 }, sourceUrl: '',
    render: { id, assetId: id, isBackground: false, listening: false, x: 2 + index * 12, y: 2, width: 24,
      height: 20, offsetX: 0, offsetY: 0, scaleX: 1, scaleY: 1, rotationDeg: 0, opacity: 1,
      visible: true, zIndex: 0, coverScale: null },
  }));
  let stage: Konva.Stage | null = null;
  const tree = createRoot(document.querySelector('#mount')!);
  flushSync(() => tree.render(<Stage width={48} height={27} ref={node => { stage = node; }}>
    <Layer><Group opacity={0.5}>
      <StagePartImages ownerLayerId="precomposition" parts={parts} images={images} composite={true}
        scheduleLayerDraw={false} headGroup={null} visualBounds={{ x: 0, y: 0, width: 48, height: 27 }} />
    </Group></Layer>
  </Stage>));
  const site = stage as Konva.Stage | null;
  if (!site) throw new Error('No formal canvas.');
  const canvas = site.toCanvas({ pixelRatio: 1 });
  const pixels = canvas.getContext('2d')!;
  const at = (x: number, y: number) => [...pixels.getImageData(x, y, 1, 1).data];
  const alpha = { bottom: at(6, 8), overlap: at(16, 8), top: at(29, 8), blank: at(47, 26), png: canvas.toDataURL('image/png') };
  // Real reusable definitions rather than a hand-assembled Konva group.
  const fixture = buildProject();
  const mediaIds = [crypto.randomUUID(), crypto.randomUUID()];
  const media = mediaIds.map((id, index) => ({ id, kind: 'image', name: index ? 'Top tile' : 'Bottom tile',
    relativePath: `tile-${index}.png`, mimeType: 'image/png', width: 24, height: 20, usage: 'prop', keywords: [] }));
  const base = ProjectSchema.parse({ ...fixture, assets: [...fixture.assets, ...media],
    shots: fixture.shots.map(shot => ({ ...shot, layers: [], backgroundLayerId: null })) });
  const shotId = base.shots[0]!.id, durationMs = base.shots[0]!.durationMs;
  const blankInner = createBlankComposition(base, { name: 'Inner tile overlap', durationMs, width: 48, height: 27 });
  const populated = saveCompositionContent(blankInner.project, blankInner.definition.id, {
    ...blankInner.definition.content, layers: mediaIds.map((assetId, index) => LayerSchema.parse({
      id: crypto.randomUUID(), name: 'Tile', source: { kind: 'asset', assetId }, anchor: 'center',
      x: 14 + index * 12, y: 12, zIndex: index, locked: false, flipX: false,
    })),
  });
  const cropped = setCompositionCrop(populated, blankInner.definition.id, { x: 0, y: 0, width: 32, height: 27 });
  const blankOuter = createBlankComposition(cropped, { name: 'Outer comp', durationMs, width: 48, height: 27 });
  const innerPlaced = addCompositionInstance(blankOuter.project, blankOuter.definition.content.id, blankInner.definition.id);
  const outerSource = innerPlaced.project.compositions!.find(definition => definition.id === blankOuter.definition.id)!;
  const translucent = saveCompositionContent(innerPlaced.project, outerSource.id, {
    ...outerSource.content, layers: outerSource.content.layers.map(layer => ({ ...layer, opacity: 0.5 })),
  });
  const showing = addCompositionInstance(translucent, shotId, outerSource.id);
  const owner = evaluateShotAtTime(showing.project.shots[0]!, 0, showing.project).layers.find(layer => layer.id === showing.layer.id)!;
  const outputVisual = resolveLayerVisualParts(showing.project, showing.project.shots[0]!, owner, 0);
  const nestedImages = new Map([[mediaIds[0]!, images.get('bottom')!], [mediaIds[1]!, images.get('top')!]]);
  const group = buildStageNestedGroup(showing.project, { id: 'nested-alpha-evidence', visual: outputVisual,
    matrix: { a: 1, b: 0, c: 0, d: 1, tx: 24, ty: 13.5 }, sourceMs: 0, opacity: 1, prefix: [] });
  flushSync(() => tree.render(<Stage width={48} height={27} ref={node => { stage = node; }}>
    <Layer><StageHistoryImages groups={[group]} images={nestedImages} /></Layer>
  </Stage>));
  const nestedOutput = (stage as Konva.Stage | null)!.toCanvas({ pixelRatio: 1 }).getContext('2d')!;
  const nestedAt = (x: number, y: number) => [...nestedOutput.getImageData(x, y, 1, 1).data];
  const nestedAlpha = { single: nestedAt(6, 8), overlap: nestedAt(16, 8), top: nestedAt(29, 8), outsideCrop: nestedAt(34, 8) };
  const trailActor = crypto.randomUUID(), trailMask = crypto.randomUUID(), adjustId = crypto.randomUUID(), hiddenTarget = crypto.randomUUID();
  const trailEffect = { id: crypto.randomUUID(), enabled: true, settings: { kind: 'trail' as const, count: 1,
    offsetMs: 400, intervalMs: 100, strength: 0.5, decay: 1, tint: false, color: '#000000' } };
  const tintEffect = { id: crypto.randomUUID(), enabled: true,
    settings: { kind: 'silhouette' as const, color: '#1166ff' },
    keys: [{ timeMs: 0, property: 'enabled', value: false, interpolation: 'step' },
      { timeMs: 250, property: 'enabled', value: true, interpolation: 'step' }] };
  const trailScene = createBlankComposition(base, { name: 'Temporal owner', durationMs, width: 48, height: 27 });
  const trailNested = createBlankComposition(trailScene.project, { name: 'Temporal parent', durationMs, width: 48, height: 27 });
  const childUse = addCompositionInstance(trailNested.project, trailNested.definition.content.id, trailScene.definition.id);
  const trailPlaced = addCompositionInstance(childUse.project, shotId, trailNested.definition.id);
  const renderTemporal = (mode: 'bare' | 'before' | 'after' | 'nested-mask' | 'adjustment', formal = false) => {
    const stack = mode === 'before' ? [tintEffect, trailEffect] : (mode === 'after' ? [trailEffect, tintEffect] : [trailEffect]);
    const content = saveCompositionContent(trailPlaced.project, trailScene.definition.id, {
      ...trailScene.definition.content,
      layers: [
        LayerSchema.parse({ id: trailActor, name: 'Moving red tile', source: { kind: 'asset', assetId: mediaIds[0] },
          x: 13, y: 11, anchor: 'center', zIndex: 0, locked: false, flipX: false, effectStack: stack }),
        ...(mode === 'nested-mask' || mode === 'adjustment' ? [
          LayerSchema.parse({ id: trailMask, name: 'Stencil', source: { kind: 'asset', assetId: mediaIds[1] },
            x: 15, y: 8, anchor: 'center', zIndex: 1, locked: false, flipX: false,
            maskTargets: [mode === 'nested-mask' ? trailActor : hiddenTarget] }),
        ] : []),
        ...(mode === 'adjustment' ? [
          LayerSchema.parse({ id: hiddenTarget, name: 'Hidden mask target', source: { kind: 'asset', assetId: mediaIds[0] },
            x: 0, y: 0, anchor: 'center', zIndex: 3, locked: false, flipX: false, visible: false }),
          LayerSchema.parse({ id: adjustId, name: 'Masked grade', source: { kind: 'control' },
            x: 0, y: 0, anchor: 'center', zIndex: 2, locked: false, flipX: false, effectStack: [tintEffect],
            adjustment: { enabled: true, scope: { kind: 'mask', maskLayerId: trailMask, layerIds: [trailActor] } } }),
        ] : []),
      ],
      timelineEvents: [{ id: crypto.randomUUID(), type: 'move', layerId: trailActor, startMs: 0, endMs: 400,
        from: { x: 13, y: 11 }, to: { x: 37, y: 11 }, easing: 'linear' }],
    });
    const reopened = formal ? ProjectSchema.parse(JSON.parse(JSON.stringify(content))) : content;
    const shot = reopened.shots[0]!;
    const frame = formal ? evaluateExportShotAtTime(reopened, shot, 400) : evaluateShotAtTime(shot, 400, reopened);
    const layer = frame.layers.find(row => row.id === trailPlaced.layer.id)!;
    const visual = resolveLayerVisualParts(reopened, shot, layer, 400);
    const nested = buildStageNestedGroup(reopened, { id: 'trail-wrap', visual, matrix: { a: 1, b: 0, c: 0, d: 1, tx: 24, ty: 13.5 },
      sourceMs: 400, opacity: 1, prefix: [] });
    flushSync(() => tree.render(<Stage width={48} height={27} ref={node => { stage = node; }}>
      <Layer><StageHistoryImages groups={[nested]} images={nestedImages} /></Layer>
    </Stage>));
    const out = (stage as Konva.Stage | null)!.toCanvas({ pixelRatio: 1 }).getContext('2d')!;
    const read = (x: number, y: number) => [...out.getImageData(x, y, 1, 1).data];
    return { inside: read(11, 8), outside: read(11, 20), current: read(38, 8) };
  };
  const temporalOrder = { bare: renderTemporal('bare'), before: renderTemporal('before'), after: renderTemporal('after'),
    formal: renderTemporal('after', true), mask: renderTemporal('nested-mask'), adjustment: renderTemporal('adjustment') };
  const empty = ProjectSchema.parse({ ...base, assets: [], animations: [], characters: [], voiceProfiles: [] });
  const geometric = setParticleEmitter(empty, shotId, { position: { x: 18, y: 13 }, emitter: {
    ...DEFAULT_PARTICLE_EMITTER, count: 1, size: 0.3, sizeVariation: 0, speed: 0, speedVariation: 0,
    appearance: { kind: 'disc', color: '#ee7744' },
  } });
  const geometricShot = geometric.project.shots[0]!;
  const evaluatedShape = evaluateExportShotAtTime(geometric.project, geometricShot, 0).layers[0]!;
  const shapeVisual = resolveLayerVisualParts(geometric.project, geometricShot, evaluatedShape, 0);
  const shapeGroup = buildStageNestedGroup(geometric.project, { id: 'assetless-emitter', visual: shapeVisual,
    matrix: { a: 1, b: 0, c: 0, d: 1, tx: evaluatedShape.x, ty: evaluatedShape.y }, opacity: 1, sourceMs: 0, prefix: [] });
  flushSync(() => tree.render(<Stage width={48} height={27} ref={node => { stage = node; }}>
    <Layer><StageHistoryImages groups={[shapeGroup]} images={new Map()} /></Layer>
  </Stage>));
  const geometryCanvas = (stage as Konva.Stage | null)!.toCanvas({ pixelRatio: 1 }).getContext('2d')!;
  const geometricParticle = { fill: [...geometryCanvas.getImageData(18, 13, 1, 1).data],
    blank: [...geometryCanvas.getImageData(2, 2, 1, 1).data], media: geometric.project.assets.length };
  const emitter = { ...DEFAULT_PARTICLE_EMITTER, mode: 'continuous' as const, durationMs: 3800,
    count: 2, frequency: 3, speed: 16, size: 0.27, lifetimeMs: 900 };
  const captureParticles = (timeMs: number, seed = emitter.seed) => {
    const part = { ...parts[0]!, particleBatch: { frameKey: `${timeMs}:${seed}`,
      sprites: sampleParticleEmitter({ ...emitter, seed }, timeMs) } };
    flushSync(() => tree.render(<Stage width={48} height={27} ref={node => { stage = node; }}>
      <Layer><StagePartImages ownerLayerId="particle-batch" parts={[part]} images={images} composite={false}
        scheduleLayerDraw={false} headGroup={null} visualBounds={{ x: 0, y: 0, width: 48, height: 27 }} /></Layer>
    </Stage>));
    const painted = (stage as Konva.Stage | null)!.toCanvas({ pixelRatio: 1 });
    const bytes = painted.getContext('2d')!.getImageData(0, 0, 48, 27).data;
    return { encoded: painted.toDataURL(), translucent: [...bytes].some((value, i) => i % 4 === 3 && value > 0 && value < 255),
      corner: [...bytes.slice((27 * 48 - 1) * 4)] };
  };
  for (const time of [0, 42, 80, 450, 1200, 2000]) captureParticles(time);
  const throughPlayback = captureParticles(2500);
  captureParticles(30);
  const throughSeek = captureParticles(2500);
  const source = canvas.getContext('2d')!;
  const before = source.getImageData(0, 0, 48, 27);
  const effectOrder: EvaluatedLayerEffect[] = [
    { id: 'warm', settings: { kind: 'glow', radius: 4, color: '#e83d24' } },
    { id: 'grade', settings: { kind: 'grade', hue: 95, saturation: 1.15, brightness: 0.8, contrast: 1.2 } },
    { id: 'cold', settings: { kind: 'glow', radius: 3, color: '#4584ff' } },
    { id: 'multiply', settings: { kind: 'blend', mode: 'multiply', strength: 0.8 } },
    { id: 'screen', settings: { kind: 'blend', mode: 'screen', strength: 0.7 } },
    { id: 'overlay', settings: { kind: 'blend', mode: 'overlay', strength: 0.8 } },
  ];
  const renderEffectOrder = (order: EvaluatedLayerEffect[]) => {
    const pixels = new ImageData(new Uint8ClampedArray(before.data), before.width, before.height);
    const backdrop = new ImageData(pixels.width, pixels.height);
    for (let channel = 0; channel < backdrop.data.length; channel += 4) backdrop.data.set([32, 64, 128, 255], channel);
    processOrderedLayerEffects(pixels, order, { x: 0, y: 0, width: 48, height: 27 }, undefined, backdrop);
    return [...pixels.data.slice((8 * 48 + 16) * 4, (8 * 48 + 16) * 4 + 4)];
  };
  const effects = { declared: renderEffectOrder(effectOrder), swapped: renderEffectOrder([effectOrder[2]!, effectOrder[1]!, effectOrder[0]!, ...effectOrder.slice(3)]),
    swapsBlends: renderEffectOrder([...effectOrder.slice(0, 3), ...effectOrder.slice(3).reverse()]) };
  const whiteImages = new Map([['bottom', await fill('#ffffff')]]);
  const drawBackdrop = (stack: EvaluatedLayerEffect[], additive = false) => {
    // A translated owner over a lower Stage layer, with part of the same
    // foreground also visible over fully transparent pixels.
    flushSync(() => tree.render(<Stage width={48} height={27} ref={node => { stage = node; }}>
      <Layer><Rect width={20} height={27} fill={additive ? "#ffffff" : "#204080"} opacity={additive ? 0.5 : 1} />
        <Group x={3} opacity={additive ? 0.5 : 1}>
          <StagePartImages ownerLayerId="backdrop-effect" parts={[parts[0]!]} images={whiteImages}
            composite={false} scheduleLayerDraw={false} headGroup={null} visualBounds={{ x: 2, y: 2, width: 24, height: 20 }}
            effectStack={stack} effects={additive ? { ...defaultLayerVisualEffects, blend: "add" } : undefined} />
        </Group>
      </Layer>
    </Stage>));
    const target = (stage as Konva.Stage | null)!;
    target.draw();
    const read = (canvas: HTMLCanvasElement, x: number) => [...canvas.getContext('2d')!.getImageData(x, 8, 1, 1).data];
    const clip = target.toCanvas({ pixelRatio: 1 });
    return { exported: read(clip, 10), displayed: read(target.getLayers()[0]!.getCanvas()._canvas, 10), uncovered: read(clip, 24) };
  };
  const multiply = (strength: number): EvaluatedLayerEffect => ({ id: 'test-multiply', settings: { kind: 'blend', mode: 'multiply', strength } });
  const backdropBlend = { zero: drawBackdrop([multiply(0)]), low: drawBackdrop([multiply(0.01)]), full: drawBackdrop([multiply(1)]),
    ordered: drawBackdrop(effectOrder.slice(3)), reversed: drawBackdrop(effectOrder.slice(3).reverse()) };
  const additiveAlpha = { zero: drawBackdrop([multiply(0)], true), low: drawBackdrop([multiply(0.01)], true) };
  const historyVisual = { ownerLayerId: 'bottom', kind: 'ordinary-image' as const,
    ownerTransform: { anchor: 'center' as const, x: 0, y: 0, scaleX: 1, scaleY: 1, flipX: false,
      rotationDeg: 0, opacity: 1, visible: true, zIndex: 0 },
    combinedLocalBounds: { x: 0, y: 0, width: 26, height: 24 }, headGroup: null,
    parts: [], facePlacement: null, activeFace: null, resources: { required: [], candidates: [], fallback: [] },
  };
  const drawBlendTrail = (strength: number) => {
    const historyBounds = { x: 2, y: 2, width: 24, height: 20 };
    const motionBlur = { id: 'backdrop-trail', settings: { kind: 'trail' as const, count: 1,
      offsetMs: 400, intervalMs: 100, strength: 0.5, decay: 1, tint: false, color: '#000000' } };
    const current = { ...parts[0]!, render: { ...parts[0]!.render, x: 26 } };
    const history = [{ sample: { id: 'old-position', effectId: motionBlur.id, sourceMs: 0,
      visual: historyVisual, opacity: 0.5, prefix: [multiply(strength)],
      matrix: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 } }, parts: [parts[0]!], resources: [] }];
    flushSync(() => tree.render(<Stage width={52} height={27} ref={node => { stage = node; }}>
      <Layer><Rect width={52} height={27} fill="#000000" />
        <StagePartImages ownerLayerId="physical-history" parts={[current]} images={whiteImages}
          composite={true} scheduleLayerDraw={false} headGroup={null}
          visualBounds={{ ...historyBounds, x: 26 }} effectStack={[multiply(strength), motionBlur]} historyGroups={history} />
      </Layer>
    </Stage>));
    const target = (stage as Konva.Stage | null)!;
    target.draw();
    const read = (canvas: HTMLCanvasElement) => {
      const ctx = canvas.getContext('2d')!;
      return { inside: [...ctx.getImageData(10, 8, 1, 1).data], current: [...ctx.getImageData(38, 8, 1, 1).data] };
    };
    return { preview: read(target.getLayers()[0]!.getCanvas()._canvas), exported: read(target.toCanvas({ pixelRatio: 1 })) };
  };
  const multiplyTrail = drawBlendTrail(1);
  const controlTrail = drawBlendTrail(0);
  const captureTrail = (sourceMs: number) => {
    const history = sourceMs < 0 ? [] : [{
      sample: { id: 'history', sourceMs, visual: historyVisual, opacity: 0.5, prefix: [
        { id: 'tint', settings: { kind: 'silhouette' as const, color: '#1166ff' } },
      ], matrix: { a: 1, b: 0, c: 0, d: 1, tx: sourceMs / 40, ty: 0 } },
      parts: [parts[0]!], resources: [],
    }];
    flushSync(() => tree.render(<Stage width={48} height={27} ref={node => { stage = node; }}>
      <Layer><StageHistoryImages groups={history} images={images} /></Layer>
    </Stage>));
    const ctx = (stage as Konva.Stage | null)!.toCanvas({ pixelRatio: 1 }).getContext('2d')!;
    return [...ctx.getImageData(20, 8, 1, 1).data];
  };
  const absent = captureTrail(-1);
  const historic = captureTrail(400);
  captureTrail(700);
  const backwards = captureTrail(400);
  const trail = { absent, historic, backwards };
  const captureGlow = (explicit: boolean) => {
    const sourceClip = { x: 2, y: 2, width: 24, height: 20 };
    flushSync(() => tree.render(<Stage width={48} height={32} ref={node => { stage = node; }}>
      <Layer><Group {...(explicit ? { clipX: 2, clipY: 2, clipWidth: 24, clipHeight: 20 } : {})}>
        <StagePartImages ownerLayerId="glow-aperture" parts={[parts[0]!]} images={images} composite={false}
          scheduleLayerDraw={false} headGroup={null} visualBounds={sourceClip} sourceClip={sourceClip}
          effectStack={[{ id: 'halo', settings: { kind: 'glow', radius: 7, color: '#ffb52e' } }]} />
      </Group></Layer>
    </Stage>));
    const surface = (stage as Konva.Stage | null)!.toCanvas({ pixelRatio: 1 });
    const rgba = [...surface.getContext('2d')!.getImageData(29, 10, 1, 1).data];
    const on = (color: string) => {
      const backdrop = document.createElement('canvas'); backdrop.width = 48; backdrop.height = 32;
      const ctx = backdrop.getContext('2d')!;
      ctx.fillStyle = color; ctx.fillRect(0, 0, backdrop.width, backdrop.height);
      ctx.drawImage(surface, 0, 0);
      return [...ctx.getImageData(29, 10, 1, 1).data];
    };
    return { rgba, png: surface.toDataURL('image/png'), black: on('black'), white: on('white') };
  };
  const renderedGlow = captureGlow(false);
  const halo = renderedGlow.rgba;
  const croppedHalo = captureGlow(true).rgba;
  const maskedCanvas = new ImageData(new Uint8ClampedArray(before.data), before.width, before.height);
  processOrderedLayerEffects(maskedCanvas, [{ id: 'local-grade', settings: { kind: 'silhouette', color: '#22ccff' },
    coverage: { clip: { maskLayerId: 'stencil', paths: [{ d: 'M 4 2 L 15 2 L 15 15 L 4 15 Z' }], empty: false,
      issues: [], fillRule: 'nonzero' }, local: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 } } }],
    { x: 0, y: 0, width: 48, height: 27 });
  const maskSample = (x: number) => [...maskedCanvas.data.slice((8 * 48 + x) * 4, (8 * 48 + x) * 4 + 4)];
  const adjusted = { halo, croppedHalo, renderedGlow, inside: maskSample(6), outside: maskSample(29) };
  const native = createBlankNativeGraphicDefinition(buildProject(), { name: 'Eye', width: 60, height: 45 });
  const painted = setNativeGraphicDrawing(native.project, { animationId: native.animationId, frameOrdinal: 0, drawing: {
    geometry: { kind: 'ellipse', x: 10, y: 10, width: 40, height: 25 }, fill: '#25bbee', stroke: null, opacity: 1,
  } });
  const authored = painted.project.animations.find(item => item.id === native.animationId);
  if (!authored || !isNativeFlaGraphicDefinition(authored)) throw new Error('No native source.');
  const visual = evaluateFlaGraphicVisual({ definition: authored, frameOrdinal: 0, mode: 'definition' });
  const result = visual && renderFlaGraphicCanvas(visual, new Map());
  if (!result) throw new Error('Native outline did not draw.');
  const ctx = result.canvas.getContext('2d')!;
  const nativeArt = { mid: [...ctx.getImageData(Math.floor(result.canvas.width / 2), Math.floor(result.canvas.height / 2), 1, 1).data],
    corner: [...ctx.getImageData(0, 0, 1, 1).data], noRasterSource: authored.frames[0]?.assetId === undefined };
  const nativeWarp = (() => {
    const rect = pinWarpRectForGraphic(authored);
    const texture = rect && createStructuredWarpTexture(result, rect);
    if (!rect || !texture) throw new Error('Missing native vector texture for Pin Warp.');
    let warp = createPinWarp(rect, 0);
    warp = warp.restPins.reduce((draft, p, pinIndex) =>
      setPinWarpPinAtTime({ pinWarp: draft, timeMs: 0, pinIndex, point: { x: p.x + 10, y: p.y } }), warp);
    warp = addPinWarpHandle(warp, { x: 0, y: 0 }, 'neutral-cuff');
    const moved = evaluatePinWarpAtTime(warp, 0, rect);
    if (moved.status !== 'valid') throw new Error('Native structured warp did not evaluate.');
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 80;
    const target = canvas.getContext('2d')!;
    target.translate(40, 40);
    drawPinWarpImage(target, texture, moved.mesh);
    return { moved: [...target.getImageData(52, 40, 1, 1).data], vacated: [...target.getImageData(24, 40, 1, 1).data] };
  })();
  const cutter = setNativeGraphicDrawing(painted.project, { animationId: native.animationId, frameOrdinal: 0, drawing: {
    geometry: { kind: 'rectangle', x: 30, y: 0, width: 30, height: 45 }, fill: '#ffffff', stroke: null, opacity: 1,
  } });
  const cut = nativeGraphicBoolean(cutter.project, { animationId: native.animationId, frameOrdinal: 0,
    leftPath: painted.nodePath, rightPath: cutter.nodePath, operation: 'difference', apply: true });
  const cutDef = cut.project.animations.find(item => item.id === native.animationId);
  if (!cutDef || !isNativeFlaGraphicDefinition(cutDef)) throw new Error('No saved Boolean curve.');
  const cutVisual = evaluateFlaGraphicVisual({ definition: cutDef, frameOrdinal: 0, mode: 'definition' });
  const cutRaster = cutVisual && renderFlaGraphicCanvas(cutVisual, new Map());
  if (!cutVisual || !cutRaster) throw new Error('Boolean path did not rasterize.');
  const cutCtx = cutRaster.canvas.getContext('2d')!;
  const cutPixel = (x: number, y: number) => [...cutCtx.getImageData(
    Math.floor(x - cutVisual.anchor.x - cutVisual.canvas.width / 2 - cutRaster.rect.x),
    Math.floor(y - cutVisual.anchor.y - cutVisual.canvas.height / 2 - cutRaster.rect.y), 1, 1).data];
  const nativeBoolean = { kept: cutPixel(18, 22), removed: cutPixel(42, 22),
    curves: cut.regions[0]?.contours.some(row => row.commands.some(command => command.type === 'C')) };
  const sourceSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="48"><script>void 0</script>' +
    '<path transform="translate(4 0)" fill="#1688cc" fill-rule="evenodd" d="M6 6H50V42H6Z M22 16H38V32H22Z"/></svg>';
  const svgPlan = planEditableSvg(sourceSvg);
  const svgArt = createNativeGraphicFromSvgPlan(native.project, svgPlan);
  const svgArtDef = svgArt.project.animations.find(item => item.id === svgArt.animationId);
  if (!svgArtDef || !isNativeFlaGraphicDefinition(svgArtDef)) throw new Error('Missing SVG author definition.');
  const sourceRegion = svgPlan.shapes[0]!.region;
  const recolored = setNativeGraphicDrawing(svgArt.project, { animationId: svgArt.animationId, frameOrdinal: 0,
    nodePath: [svgArtDef.structure!.frames[0]!.layers[0]!.nodes[0]!.id], regionRef: sourceRegion.regionRef, paintEdits: ['fill'],
    drawing: { geometry: { kind: 'pen', contours: sourceRegion.contours }, fill: '#e67722', stroke: null, opacity: 1 } });
  const recoloredDef = recolored.project.animations.find(item => item.id === svgArt.animationId);
  if (!recoloredDef || !isNativeFlaGraphicDefinition(recoloredDef)) throw new Error('Missing recolored SVG definition.');
  const reread = createNativeGraphicFromSvgPlan(native.project, planEditableSvg(exportNativeGraphicSvg(recoloredDef, 0).svg));
  const rereadDef = reread.project.animations.find(item => item.id === reread.animationId);
  if (!rereadDef || !isNativeFlaGraphicDefinition(rereadDef)) throw new Error('Missing round-trip SVG author definition.');
  const svgVisual = evaluateFlaGraphicVisual({ definition: rereadDef, frameOrdinal: 0, mode: 'definition' });
  const svgPixels = svgVisual && renderFlaGraphicCanvas(svgVisual, new Map());
  if (!svgVisual || !svgPixels) throw new Error('Round-trip SVG did not render.');
  const svgContext = svgPixels.canvas.getContext('2d')!;
  const svgPixel = (x: number, y: number) => [...svgContext.getImageData(
    Math.floor(x - svgVisual.anchor.x - svgVisual.canvas.width / 2 - svgPixels.rect.x),
    Math.floor(y - svgVisual.anchor.y - svgVisual.canvas.height / 2 - svgPixels.rect.y), 1, 1).data];
  const nativeSvg = { outer: svgPixel(15, 24), hole: svgPixel(30, 24),
    warnings: svgPlan.warnings.length, size: [rereadDef.source.canvas.width, rereadDef.source.canvas.height] };
  const rgba = new Uint8ClampedArray(48 * 32 * 4);
  for (let y = 4; y < 28; y++) for (let x = 4; x < 44; x++) {
    if (x >= 12 && x < 18 && y >= 10 && y < 20) continue;
    rgba.set(x < 27 ? [255, 0, 0, 255] : [0, 0, 255, 255], 4 * (y * 48 + x));
  }
  const bitmapTrace = traceBitmapToNativeGraphic({ data: rgba, width: 48, height: 32 }, { width: 48, height: 32 },
    { colors: 2, precision: 0.65, smoothing: 0.4 });
  const tracedArt = createNativeGraphicFromSvgPlan(native.project, bitmapTrace);
  const tracedDef = tracedArt.project.animations.find(item => item.id === tracedArt.animationId);
  if (!tracedDef || !isNativeFlaGraphicDefinition(tracedDef)) throw new Error('Missing traced path definition.');
  const tracedVisual = evaluateFlaGraphicVisual({ definition: tracedDef, frameOrdinal: 0, mode: 'definition' });
  const tracedRaster = tracedVisual && renderFlaGraphicCanvas(tracedVisual, new Map());
  if (!tracedVisual || !tracedRaster) throw new Error('Traced native path did not render.');
  const tracedContext = tracedRaster.canvas.getContext('2d')!;
  const tracedPixel = (x: number, y: number) => [...tracedContext.getImageData(
    Math.floor(x - tracedVisual.anchor.x - tracedVisual.canvas.width / 2 - tracedRaster.rect.x),
    Math.floor(y - tracedVisual.anchor.y - tracedVisual.canvas.height / 2 - tracedRaster.rect.y), 1, 1).data];
  const nativeTrace = { left: tracedPixel(8, 15), right: tracedPixel(38, 15), hole: tracedPixel(15, 15), elements: bitmapTrace.shapes.length };
  const solid = (color: string) => {
    const surface = document.createElement('canvas'); surface.width = 8; surface.height = 4;
    const context = surface.getContext('2d')!; context.fillStyle = color; context.fillRect(0, 0, 8, 4);
    return surface;
  };
  const previous = solid('red'), incoming = solid('blue');
  const dissolve = compositeEditorialCanvases(previous, incoming, { kind: 'dissolve', progress: 0.5 });
  const wipe = compositeEditorialCanvases(previous, incoming, { kind: 'wipe', progress: 0.5 });
  const flash = compositeEditorialCanvases(previous, incoming, { kind: 'flash', progress: 0.5 });
  const get = (surface: HTMLCanvasElement, x: number) => [...surface.getContext('2d')!.getImageData(x, 0, 1, 1).data];
  const transitions = { dissolve: get(dissolve, 2), wipeLeft: get(wipe, 1), wipeRight: get(wipe, 7), flash: get(flash, 1) };
  const cropFrame = (fill: string) => {
    const landscape = document.createElement('canvas'); landscape.width = 16; landscape.height = 8;
    const context = landscape.getContext('2d')!; context.fillStyle = '#ff3939'; context.fillRect(1, 1, 3, 6);
    context.fillStyle = fill; context.fillRect(11, 1, 3, 6);
    const portrait = resizeExportOutputCanvas(landscape, 8, 16, 'crop', true, undefined, undefined, .86);
    const centered = resizeExportOutputCanvas(landscape, 8, 16, 'crop', true, undefined, undefined, .5);
    return { landscape: [...context.getImageData(12, 4, 1, 1).data], portrait: [...portrait.getContext('2d')!.getImageData(4, 8, 1, 1).data],
      center: [...centered.getContext('2d')!.getImageData(4, 8, 1, 1).data] };
  };
  const verticalCut = [cropFrame('#11aa55'), cropFrame('#2876ba')];
  const pixel = document.createElement('canvas');
  pixel.width = 24; pixel.height = 20;
  const pixelContext = pixel.getContext('2d')!;
  pixelContext.fillStyle = '#ff3939';
  pixelContext.fillRect(0, 0, 24, 20);
  const redPng = pixel.toDataURL('image/png');
  const [tip, torso, front, background] = [80, 68, 80, 80].map((x, zIndex) => LayerSchema.parse({
    id: crypto.randomUUID(), name: '同色图层 ' + zIndex, source: { kind: 'asset', assetId: mediaIds[0] },
    x, y: 50, anchor: 'center', zIndex: [2, 1, 3, 0][zIndex], locked: true, flipX: false,
  }));
  const flat = ProjectSchema.parse({ ...base, shots: [{ ...base.shots[0], backgroundLayerId: background!.id,
    layers: [background, tip, torso, front], timelineEvents: [{ id: crypto.randomUUID(), type: 'opacity',
      layerId: front!.id, startMs: 0, endMs: 500, from: 1, to: 0.5, easing: 'linear' }] }] });
  const probe = { tipLayerId: tip!.id, torsoLayerId: torso!.id };
  const lanes = planFlatSilhouette(flat, flat.shots[0]!, probe)!;
  const plane = (plan: typeof lanes, role: typeof lanes.lanes[number]['role']) => plan.lanes.find(lane => lane.role === role)!.layers;
  let captureIndex = 0;
  async function captureFlat(model: typeof flat, layerIds: Set<string>, time: number, partIds?: ReadonlySet<string>, urls = { [mediaIds[0]!]: redPng }, offset?: { x: number; y: number }) {
    const project = flatSilhouetteProjection(model, shotId, layerIds, partIds, offset);
    const { evaluatedShot } = evaluateFormalExportFrame(project, project.shots[0]!, time, []);
    return new Promise<string>((resolve, reject) => flushSync(() => tree.render(<StageRenderer
      project={project} evaluatedShot={evaluatedShot} camera={prepareShotCamera(project, project.shots[0]!, 'static')(time)} caption={null} assetUrls={urls}
      drawMode="explicit-sync" showStageLabel={false} onError={reject} renderToken={'silhouette-' + ++captureIndex}
      onReady={ready => resolve(captureExportStageCanvas(ready).canvas.toDataURL('image/png'))} />)));
  }
  const masked = (target: string, showForeground = true) => ProjectSchema.parse({ ...flat,
    shots: flat.shots.map(shot => ({ ...shot, timelineEvents: [], layers: [
      ...shot.layers.map(layer => layer.id === front!.id ? { ...layer, visible: showForeground } : layer),
      { ...tip!, id: crypto.randomUUID(), x: 20, zIndex: 4, maskTargets: [target] },
    ] })),
  });
  const maskedTip = masked(tip!.id, false), maskedFront = masked(front!.id);
  const tipLanes = planFlatSilhouette(maskedTip, maskedTip.shots[0]!, probe)!;
  const frontLanes = planFlatSilhouette(maskedFront, maskedFront.shots[0]!, probe)!;
  const silhouette = { tip: await captureFlat(flat, plane(lanes, 'tip'), 0), torso: await captureFlat(flat, plane(lanes, 'torso'), 0),
    opaqueFront: await captureFlat(flat, plane(lanes, 'front'), 0), halfFront: await captureFlat(flat, plane(lanes, 'front'), 500),
    clippedTip: await captureFlat(maskedTip, plane(tipLanes, 'clipped-tip'), 0),
    unclippedTip: await captureFlat(maskedTip, plane(tipLanes, 'tip'), 0),
    clippedForeground: await captureFlat(maskedFront, plane(frontLanes, 'front'), 0) };
  const offstage = ProjectSchema.parse({ ...flat, shots: [{ ...flat.shots[0]!, timelineEvents: [],
    layers: flat.shots[0]!.layers.map(layer => layer.id === tip!.id || layer.id === front!.id ? { ...layer, x: 6,
      ...(layer.id === front!.id && { opacity: 0.5 }) } : layer) }] });
  const offstagePlan = planFlatSilhouette(offstage, offstage.shots[0]!, { ...probe, includeVisibilityBreakdown: true }, [0])!;
  const completeLane = offstagePlan.lanes.find(lane => lane.role === 'full-tip')!;
  if (!completeLane?.offset) throw new Error('Bounded native full contour pan unavailable.');
  const offstageSilhouette = { offset: completeLane.offset,
    tip: await captureFlat(offstage, plane(offstagePlan, 'tip'), 0),
    complete: await captureFlat(offstage, completeLane.layers, 0, undefined, undefined, completeLane.offset),
    front: await captureFlat(offstage, plane(offstagePlan, 'front'), 0) };
  // Two explicit Parts in one native Character, equal RGB and a recessed
  // torso alpha contour. No geometry rectangle may stand in for these pixels.
  const actor = fixture.shots[0]!.layers.find(layer => layer.source.kind === 'character')!;
  const partIds = [crypto.randomUUID(), crypto.randomUUID()];
  const partProject = ProjectSchema.parse({ ...base, characters: [{
    id: fixture.characters[0]!.id, name: 'Contour actor', mode: 'adaptive-parts',
    defaultVoiceProfileId: fixture.characters[0]!.defaultVoiceProfileId, defaultScale: 1, defaultFlipX: false,
    parts: partIds.map((partId, index) => ({ partId, source: { kind: 'source-instance', sourceId: partId, sourcePoseFrame: 0, effectiveFrame: 0 },
      assetId: mediaIds[index], imageMapping: { sourceWidth: 24, sourceHeight: 20, crop: { x: 0, y: 0, width: 24, height: 20 }, exportScale: 1 },
      restTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 12, ty: 0 },
      staticAdjustment: { offsetX: 0, offsetY: 0, scale: 1, rotationDeg: 0 }, drawOrder: index, visible: true })),
  }], shots: [{ ...base.shots[0], backgroundLayerId: null, timelineEvents: [],
    layers: [{ ...actor, x: 80, y: 50, scaleX: 1, scaleY: 1, source: { kind: 'character', characterId: fixture.characters[0]!.id } }] }] });
  pixelContext.clearRect(0, 0, 24, 20);
  pixelContext.fillRect(0, 0, 24, 4); pixelContext.fillRect(0, 16, 24, 4); pixelContext.fillRect(0, 4, 4, 12);
  const concavePng = pixel.toDataURL('image/png');
  const partProbe = { tipLayerId: actor.id, torsoLayerId: actor.id, tipPartId: partIds[1]!, torsoPartIds: [partIds[0]!], includeProtrusion: true as const };
  const partPlan = planFlatSilhouette(partProject, partProject.shots[0]!, { ...partProbe, includeVisibilityBreakdown: true }, [0])!;
  if (!partPlan?.verifiedPartTimes?.has(0)) throw Error('Native part isolation is not proven');
  const partUrls = { [mediaIds[0]!]: concavePng, [mediaIds[1]!]: redPng };
  const partSilhouette = { completeOffset: partPlan.fullContourOffset, tip: await captureFlat(partProject, partPlan.lanes[0]!.layers, 0, partPlan.lanes[0]!.parts, partUrls),
    torso: await captureFlat(partProject, partPlan.lanes[1]!.layers, 0, partPlan.lanes[1]!.parts, partUrls) };
  // A real two-bone bitmap wrist, with authored source alpha retained through
  // the formal native mesh painter and the same raw/isolated evaluation path.
  const [rootBone, wristBone, armPartId] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  let bent = ProjectSchema.parse({ ...partProject, characters: partProject.characters.map(character => character.mode !== 'adaptive-parts' ? character : ({
    ...character, parts: [...character.parts, { ...character.parts[1]!, partId: armPartId,
      source: { kind: 'source-instance', sourceId: armPartId, sourcePoseFrame: 0, effectiveFrame: 0 },
      restTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 8 }, drawOrder: 2 }], bones: [
      { id: rootBone, name: 'Wrist base', parentBoneId: null, restLocal: { x: 12, y: 0, rotationDeg: 0 } },
      { id: wristBone, name: 'Wrist bend', parentBoneId: rootBone, restLocal: { x: 12, y: 10, rotationDeg: 0 } },
    ],
  })), shots: [{ ...partProject.shots[0]!, durationMs: 6000, camera: { mode: 'manual', keys: [
    { timeMs: 0, centerX: 80, centerY: 50, zoom: 2, rotationDeg: 0, interpolationToNext: 'linear' },
  ] } }] });
  const vertices = [0, 12, 24].flatMap(u => [0, 20].map(v => ({ x: 12 + u, y: v, u, v })));
  bent = new CharacterBitmapSkinService().attachSkin(bent, bent.characters[0]!.id, {
    id: crypto.randomUUID(), partId: partIds[1]!, mode: 'flexible', vertices,
    triangles: [[0, 2, 3], [0, 3, 1], [2, 4, 5], [2, 5, 3]],
    weights: vertices.map(({ u }, vertexIndex) => ({ vertexIndex, influences: [
      { boneId: u === 24 ? wristBone! : rootBone!, weight: 1 },
    ] })),
    bindBones: [{ boneId: rootBone!, restWorld: { a: 1, b: 0, c: 0, d: 1, tx: 12, ty: 0 } },
      { boneId: wristBone!, restWorld: { a: 1, b: 0, c: 0, d: 1, tx: 24, ty: 10 } }],
  });
  bent = new CharacterBoneService().applyBonePose(bent, { shotId, layerId: actor.id, boneId: wristBone!,
    timeMs: 5000 }, { 'transform.rotationDeg': 40 });
  const bentAt = 5000, bentShot = bent.shots[0]!;
  const bentOwner = evaluateFormalExportFrame(bent, bentShot, bentAt, []).evaluatedShot.layers.find(layer => layer.id === actor.id)!;
  const bentPart = resolveLayerVisualParts(bent, bentShot, bentOwner, bentAt).parts.find(part =>
    part.source.kind === 'adaptive-part' && part.source.characterPartId === partIds[1]!)!;
  if (!bentPart.bitmapSkinStatus?.deformed || !bentPart.bitmapSkin || bentPart.bitmapSkinStatus.fallback || bentPart.bitmapSkin.flippedTriangleCount) {
    throw new Error('Bent bitmap mesh fixture did not reach the real deformed path.');
  }
  const bentPlan = planFlatSilhouette(bent, bentShot, partProbe, [bentAt]);
  if (!bentPlan?.verifiedPartTimes?.has(bentAt)) throw new Error('Bent wrist native fixed-camera isolation is not proven.');
  for (const lane of bentPlan.lanes) {
    const projected = flatSilhouetteProjection(bent, shotId, lane.layers, lane.parts);
    if (projected.shots[0]!.layers[0]!.characterPartOverrides?.[armPartId!]?.visible !== false) {
      throw new Error('Unselected arm was retained in the contour lane.');
    }
  }
  // A singular bind matrix still has a known source image, but the native
  // evaluator falls back to rigid art. Never present that as a skinned contour.
  const fallback = ProjectSchema.parse({ ...bent, characters: bent.characters.map(character =>
    character.mode !== 'adaptive-parts' ? character : { ...character,
      bitmapSkins: character.bitmapSkins?.map(skin => ({ ...skin,
        bindBones: skin.bindBones.map(bind => bind.boneId !== wristBone ? bind : { ...bind,
          restWorld: { ...bind.restWorld, a: 0, b: 0, c: 0, d: 0 } }) })),
    }) });
  if (planFlatSilhouette(fallback, fallback.shots[0]!, partProbe, [bentAt])) {
    throw new Error('Rigid fallback was accepted as native bitmap skin contour evidence.');
  }

  const bentSilhouette = {
    tip: await captureFlat(bent, bentPlan.lanes[0]!.layers, bentAt, bentPlan.lanes[0]!.parts, partUrls),
    torso: await captureFlat(bent, bentPlan.lanes[1]!.layers, bentAt, bentPlan.lanes[1]!.parts, partUrls),
    straight: await captureFlat(bent, bentPlan.lanes[0]!.layers, 0, bentPlan.lanes[0]!.parts, partUrls),
  };
  // The exact full-mesh cache must reach the same native pixels independent
  // of a previously drawn pose. Compare an ordinary cold mount with a warmed
  // mount after the neighboring changed frame (not an approximate contour).
  const nativeMeshAt = async (model: typeof bent, time: number, cold = false) => {
    const project = ProjectSchema.parse({ ...model, shots: model.shots.map(shot => ({ ...shot, camera: undefined })) });
    const { evaluatedShot } = evaluateFormalExportFrame(project, project.shots[0]!, time, []);
    return new Promise<string>((resolve, reject) => flushSync(() => tree.render(<StageRenderer
      key={cold ? 'mesh-cold-' + ++captureIndex : 'mesh-warm'} project={project} evaluatedShot={evaluatedShot}
      camera={prepareShotCamera(project, project.shots[0]!, 'static')(time)} caption={null} assetUrls={partUrls}
      drawMode="explicit-sync" showStageLabel={false} onError={reject} renderToken={'mesh-' + ++captureIndex}
      onReady={ready => resolve(captureExportStageCanvas(ready).canvas.toDataURL('image/png'))} />)));
  };
  const meshCold = await nativeMeshAt(bent, bentAt, true);
  await nativeMeshAt(bent, 0);
  const meshWarm = await nativeMeshAt(bent, bentAt);
  const meshRest = await nativeMeshAt(bent, 0);
  const nativeMeshParity = {
    same: meshCold === meshWarm,
    changed: meshRest !== meshWarm,
    restored: await nativeMeshAt(bent, bentAt) === meshCold,
  };
  // Real shared StageRenderer caption pixels followed by the same output crop.
  const origin = buildProject(), firstShot = origin.shots[0]!, bg = firstShot.layers.find(layer => layer.id === firstShot.backgroundLayerId)!;
  const id = crypto.randomUUID(), spec = crypto.randomUUID();
  const clean = ProjectSchema.parse({ ...origin, shots: [{ ...firstShot, layers: [bg], dialogues: [], timelineEvents: [] }] });
  const movie = saveSequencePresentation(saveEditorialSequence(clean, { id, name: 'Same cut',
    occurrences: [{ id: crypto.randomUUID(), shotId: firstShot.id, sourceInMs: 0, sourceOutMs: 1000 }],
    subtitleCues: [{ id: crypto.randomUUID(), text: 'Hands meet', startMs: 0, endMs: 1000 },
      { id: crypto.randomUUID(), text: 'Other voice', startMs: 0, endMs: 1000 }] }),
    id, { id: spec, name: 'Portrait', width: 1080, height: 1920, fit: 'cover', cropPosition: .86, subtitleFit: 'viewport', subtitleAnchorY: .85 });
  const captureCaption = async (view: typeof movie, portrait: boolean) => {
    const shot = view.shots[0]!;
    const evaluated = evaluateShotAtTime(shot, 0, view);
    return new Promise<{ count: number; minX: number; maxX: number; boxes: { y: number; height: number }[] }>((resolve, reject) => flushSync(() => tree.render(<StageRenderer
      project={view} evaluatedShot={evaluated} caption={null} captions={sequenceSubtitleCaptions(view, 0)}
      assetUrls={{ [origin.assets.find(asset => asset.kind === 'image')!.id]: redPng }}
      drawMode="explicit-sync" showStageLabel={false} onError={reject} renderToken={'portrait-caption-' + ++captureIndex}
      onReady={ready => {
        const source = captureExportStageCanvas(ready).canvas;
        const surface = portrait ? resizeExportOutputCanvas(source, 270, 480, 'crop', true, undefined, undefined, .86)
          : resizeExportOutputCanvas(source, 480, 270, 'fit', true);
        const { width, height } = surface;
        const bytes = surface.getContext('2d')!.getImageData(0, 0, width, height).data;
        let count = 0, minX = width, maxX = -1;
        for (let y = Math.round(height * .6); y < height; y++) for (let x = 0; x < width; x++) {
          const offset = (y * width + x) * 4;
          if (bytes[offset]! > 190 && bytes[offset + 1]! > 190 && bytes[offset + 2]! > 190 && bytes[offset + 3]! > 100) {
            count++; minX = Math.min(minX, x); maxX = Math.max(maxX, x);
          }
        }
        const boxes = ready.find('.subtitle-renderer').map(group => { const { y, height } = group.getClientRect(); return { y, height }; });
        resolve({ count, minX, maxX, boxes });
      }} />)));
  };
  const active = { ...movie, activeEditorialSequenceId: id };
  const portraitCaptions = { horizontal: await captureCaption(active, false),
    portrait: await captureCaption(projectEditorialPresentation(active, id, spec).project, true),
    hidden: await captureCaption(projectEditorialPresentation(saveSequencePresentation(active, id,
      { ...active.editorialSequences![0]!.presentations![0]!, hideSubtitles: true }), id, spec).project, true) };
  // Capture actual watermark pixels under the formal output crop, not just
  // the authored coordinates. Different crop positions must preserve the
  // same bottom/right margin and complete mark.
  const watermarkAsset = origin.assets.filter(asset => asset.kind === 'image')[1]!;
  const markCanvas = document.createElement('canvas'); markCanvas.width = 640; markCanvas.height = 640;
  const markContext = markCanvas.getContext('2d')!; markContext.fillStyle = '#00ff00'; markContext.fillRect(0, 0, 640, 640);
  const greenPng = markCanvas.toDataURL('image/png');
  const captureWatermark = async (width: number, height: number, cropPosition: number, formal = true) => {
    const withMark = saveSequencePresentation(active, id, { id: spec, name: 'Watermarked', width, height,
      fit: 'cover', cropPosition, hideSubtitles: true, watermark: { assetId: watermarkAsset.id, scale: .1, opacity: 1 } });
    const { project: view, profile } = projectEditorialPresentation(withMark, id, spec);
    const shot = view.shots[0]!;
    const evaluated = formal ? evaluateFormalExportFrame(view, shot, 0, []).evaluatedShot : evaluateShotAtTime(shot, 0, view);
    const settings = configureFormalOutput(withPresentationViewport(DEFAULT_EXPORT_OUTPUT_CONFIGURATION, profile), 'mp4');
    return new Promise<{ left: number; top: number; right: number; bottom: number; count: number }>((resolve, reject) =>
      flushSync(() => tree.render(<StageRenderer project={view} evaluatedShot={evaluated} caption={null}
        assetUrls={{ [origin.assets.find(asset => asset.kind === 'image')!.id]: redPng, [watermarkAsset.id]: greenPng }}
        drawMode="explicit-sync" showStageLabel={false} onError={reject} renderToken={'watermark-' + ++captureIndex}
        onReady={ready => {
          const source = captureExportStageCanvas(ready).canvas;
          const surface = formal ? composeCapturedExportOutput(source, new ExportOutputSurfaces(), {
            authorWidth: view.width, authorHeight: view.height, settings,
          }) : resizeExportOutputCanvas(source, width, height, 'crop', true, undefined, undefined, cropPosition);
          const bytes = surface.getContext('2d')!.getImageData(0, 0, width, height).data;
          let count = 0, minX = width, maxX = -1, minY = height, maxY = -1;
          for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
            const offset = (y * width + x) * 4;
            if (bytes[offset]! < 40 && bytes[offset + 1]! > 220 && bytes[offset + 2]! < 40 && bytes[offset + 3]! > 240) {
              count++; minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y);
            }
          }
          resolve({ left: minX, top: minY, right: width - 1 - maxX, bottom: height - 1 - maxY, count });
        }} />)));
  };
  const watermarkPixels = {
    left: await captureWatermark(270, 480, 0), center: await captureWatermark(270, 480, .5),
    right: await captureWatermark(270, 480, 1), upper: await captureWatermark(480, 150, 0),
    lower: await captureWatermark(480, 150, 1), horizontal: await captureWatermark(480, 270, 1),
    previewLeft: await captureWatermark(270, 480, 0, false),
  };
  // Actual StageRenderer and formal evaluation share the evolving local light surface.
  const doorId = crypto.randomUUID(), blockerId = crypto.randomUUID();
  const door = LayerSchema.parse({ id: doorId, name: 'door', source: { kind: 'asset', assetId: mediaIds[0] },
    x: 30, y: 30, anchor: 'center', zIndex: 0, locked: false, flipX: false });
  const blocker = LayerSchema.parse({ id: blockerId, name: 'foreground', source: { kind: 'asset', assetId: mediaIds[1] },
    x: 60, y: 70, scaleX: .25, scaleY: .25, anchor: 'center', zIndex: 1, locked: false, flipX: false });
  let doorProject = ProjectSchema.parse({ ...base, shots: [{ ...base.shots[0]!, layers: [door, blocker],
    timelineEvents: [], backgroundLayerId: null }] });
  const doorMotion = new LayerMotionService();
  doorProject = doorMotion.applyTransform(doorProject, { shotId, layerId: doorId, timeMs: 500, autoKey: true }, { x: 31, y: 31, rotationDeg: 1 });
  doorProject = doorMotion.applyTransform(doorProject, { shotId, layerId: doorId, timeMs: 750, autoKey: true }, { x: 60, y: 60, rotationDeg: 90 });
  doorProject = editLayerEffectStack(doorProject, shotId, [doorId], { kind: 'path-glow.schedule',
    settings: { kind: 'path-glow', points: [{ x: .1, y: .5 }, { x: .9, y: .5 }], progress: 0, strength: 0, width: 3, radius: 2, color: '#ffffff' },
    startMs: 100, fullMs: 500, fadeMs: 800, endMs: 1000 });
  const effectId = doorProject.shots[0]!.layers[0]!.effectStack![0]!.id;
  const disabledDoor = editLayerEffectStack(doorProject, shotId, [doorId], { kind: 'enable', effectIds: [effectId], enabled: false });
  const png = (color: string) => { pixelContext.fillStyle = color; pixelContext.fillRect(0,0,24,20); return pixel.toDataURL('image/png'); };
  const doorUrls = { [mediaIds[0]!]: png('#201008'), [mediaIds[1]!]: png('#00ff00') };
  const probePath = async (time: number, formal: boolean, disabled = false) => {
    const source = disabled ? disabledDoor : doorProject;
    const project = formal ? ProjectSchema.parse(JSON.parse(JSON.stringify(source))) : source;
    const shot = project.shots[0]!;
    const evaluatedShot = formal ? evaluateFormalExportFrame(project, shot, time, []).evaluatedShot : evaluateShotAtTime(shot,time,project);
    const canvas = await new Promise<HTMLCanvasElement>((resolve,reject) => flushSync(() => tree.render(<StageRenderer
      project={project} stageSize={{ width: 100, height: 100 }} evaluatedShot={evaluatedShot} caption={null}
      assetUrls={doorUrls} drawMode="explicit-sync" showStageLabel={false} onError={reject}
      renderToken={'path-glow-' + ++captureIndex} onReady={ready => resolve(captureExportStageCanvas(ready).canvas)} />)));
    const read = (x: number,y: number) => [...canvas.getContext('2d')!.getImageData(x,y,1,1).data];
    return { start: read(22,30), end: read(38,30), rotatedStart: read(60,52), rotatedEnd: read(60,68),
      rotatedMiddle: read(60,60), outside: read(48,52), png: canvas.toDataURL('image/png') };
  };
  const dark = await probePath(0,false), growth = await probePath(300,false), full = await probePath(500,false);
  const rotated = await probePath(750,false), fade = await probePath(900,false), gone = await probePath(1000,false);
  const noEffect = await probePath(1000,false,true), revisit = await probePath(300,false);
  const pathGlow = { dark, growth, full, rotated, fade, gone, disabled: noEffect,
    sameSeek: revisit.png === growth.png, sameFormal: (await probePath(750,true)).png === rotated.png };
  // The bitmap's own pose stays held while an external adjustment changes
  // with the clock and native edits. Compare the same real visible Stage
  // against a newly parsed Project, not against another shared pose cache.
  const held = LayerSchema.parse({ ...door, x: 30, y: 30, scaleX: 1, scaleY: 1 });
  const untouched = LayerSchema.parse({ ...blocker, x: 70, y: 30, scaleX: 1, scaleY: 1 });
  const heldBase = ProjectSchema.parse({ ...base, shots: [{ ...base.shots[0]!, layers: [held, untouched],
    timelineEvents: [], backgroundLayerId: null }] });
  const gradeId = crypto.randomUUID();
  const adjustment = setAdjustmentLayer(heldBase, shotId, { adjustment: { enabled: true,
    scope: { kind: 'objects', layerIds: [held.id] } }, effectStack: [{
    id: gradeId, enabled: true, settings: { kind: 'grade', hue: 0, saturation: 1, brightness: 1, contrast: 1 },
    keys: [{ property: 'brightness', timeMs: 0, value: 1, interpolation: 'linear' },
      { property: 'brightness', timeMs: 1000, value: 2, interpolation: 'linear' }],
  }] });
  const editor = new EditorProjectStore();
  editor.open('/tmp/held-adjustment.pandastage', adjustment.project);
  const readAdjustment = async (project: typeof heldBase, time: number) => {
    const evaluatedShot = evaluateFormalExportFrame(project, project.shots[0]!, time, []).evaluatedShot;
    const canvas = await new Promise<HTMLCanvasElement>((resolve, reject) => flushSync(() => tree.render(<StageRenderer
      project={project} stageSize={{ width: 100, height: 100 }} evaluatedShot={evaluatedShot} caption={null}
      assetUrls={doorUrls} drawMode="explicit-sync" showStageLabel={false} onError={reject}
      renderToken={'held-adjustment-' + ++captureIndex} onReady={ready => resolve(captureExportStageCanvas(ready).canvas)} />)));
    const context = canvas.getContext('2d')!;
    return { target: [...context.getImageData(30, 30, 1, 1).data],
      unrelated: [...context.getImageData(70, 30, 1, 1).data], png: canvas.toDataURL('image/png') };
  };
  const firstRevision = editor.getSnapshot()!.project;
  const originalGrade = await readAdjustment(firstRevision, 0);
  const middleGrade = await readAdjustment(firstRevision, 500);
  const coldMiddle = await readAdjustment(ProjectSchema.parse(JSON.parse(JSON.stringify(firstRevision))), 500);
  editor.updateProject(editLayerEffectStack(firstRevision, shotId, [adjustment.layer.id], {
    kind: 'key.set', effectId: gradeId, key: { property: 'brightness', timeMs: 1000, value: 3, interpolation: 'linear' },
  }), 'Edit adjustment grade');
  const changedRevision = editor.getSnapshot()!.project;
  const changedGrade = await readAdjustment(changedRevision, 500);
  const coldChanged = await readAdjustment(ProjectSchema.parse(JSON.parse(JSON.stringify(changedRevision))), 500);
  if (!editor.undo()) throw Error('Expected native adjustment undo.');
  const undoneGrade = await readAdjustment(editor.getSnapshot()!.project, 500);
  if (!editor.redo()) throw Error('Expected native adjustment redo.');
  const redoneGrade = await readAdjustment(editor.getSnapshot()!.project, 500);
  editor.open('/tmp/reopened-held-adjustment.pandastage', ProjectSchema.parse(JSON.parse(JSON.stringify(editor.getSnapshot()!.project))));
  const reopenedGrade = await readAdjustment(editor.getSnapshot()!.project, 500);
  const adjustmentRevision = { original: originalGrade.target, middle: middleGrade.target, changed: changedGrade.target,
    sameCold: middleGrade.png === coldMiddle.png && changedGrade.png === coldChanged.png,
    undo: undoneGrade.png === middleGrade.png, redo: redoneGrade.png === changedGrade.png,
    reopen: reopenedGrade.png === changedGrade.png,
    unrelated: [middleGrade, changedGrade, undoneGrade, redoneGrade, reopenedGrade].every(row =>
      JSON.stringify(row.unrelated) === JSON.stringify(originalGrade.unrelated)) };
  editor.clear();
  // Render the actual isolated actor through the normal StageRenderer,
  // crop only transparent author-space pixels, then paste at the recorded
  // stage coordinate and compare actual alpha and color bytes.
  const actorOrigin = buildProject();
  const actorShot = actorOrigin.shots[0]!;
  const selectedActor = actorShot.layers.find(row => row.source.kind === 'character')!;
  const actorView = projectActorDelivery(actorOrigin, { shotId: actorShot.id, layerId: selectedActor.id,
    audio: false, subtitle: false, range: { startMs: 0, endMs: 500 } });
  const actorProject = actorView.project;
  const actorUrls = Object.fromEntries(actorProject.assets.filter(row => row.kind === 'image').map(row => [row.id, redPng]));
  const actorReport = await new Promise<{ count: number; same: boolean; blocked: boolean; width: number; height: number }>((resolve, reject) =>
    flushSync(() => tree.render(<StageRenderer project={actorProject} evaluatedShot={evaluateShotAtTime(actorProject.shots[0]!, 0, actorProject)}
      caption={null} assetUrls={actorUrls} drawMode="explicit-sync" showStageLabel={false} onError={reject} renderToken={'actor-' + ++captureIndex}
      onReady={ready => {
        try {
          const source = captureExportStageCanvas(ready).canvas, { width, height } = source;
          const original = source.getContext('2d')!.getImageData(0, 0, width, height).data;
          let minX = width, minY = height, maxX = -1, maxY = -1, count = 0;
          for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (original[(y * width + x) * 4 + 3]) {
            minX = Math.min(minX, x); minY = Math.min(minY, y); maxX = Math.max(maxX, x); maxY = Math.max(maxY, y); count++;
          }
          if (!count) throw new Error('Actor unavailable');
          const box = { x: minX, y: minY, width: Math.ceil((maxX - minX + 1) / 2) * 2, height: Math.ceil((maxY - minY + 1) / 2) * 2 };
          const settings = configureFormalOutput(actorOutput(DEFAULT_EXPORT_OUTPUT_CONFIGURATION, actorOrigin, { ...actorView.selection, crop: box }), 'webm');
          const cropped = composeCapturedExportOutput(source, new ExportOutputSurfaces(), { authorWidth: width, authorHeight: height, settings, actorCrop: box });
          const reconstructed = document.createElement('canvas'); reconstructed.width = width; reconstructed.height = height;
          const context = reconstructed.getContext('2d')!; context.drawImage(cropped, box.x, box.y);
          const replay = context.getImageData(0, 0, width, height).data;
          const same = original.every((byte, i) => byte === replay[i]);
          let blocked = false;
          try { composeCapturedExportOutput(source, new ExportOutputSurfaces(), { authorWidth: width, authorHeight: height, settings,
            actorCrop: { ...box, x: box.x + 1, width: box.width - 1 } }); } catch (error) { blocked = String(error).includes('ACTOR_CROP_NONEMPTY'); }
          resolve({ count, same, blocked, width: box.width, height: box.height });
        } catch (error) { reject(error); }
      }} />)));
  output.textContent = JSON.stringify({ ...alpha, pathGlow, adjustmentRevision, silhouette, offstageSilhouette, partSilhouette, bentSilhouette, nativeMeshParity, nestedAlpha, temporalOrder, multiplyTrail, controlTrail, additiveAlpha, geometricParticle, transitions, verticalCut, portraitCaptions, watermarkPixels, actorReport, effects, backdropBlend, trail, adjusted, nativeArt, nativeBoolean, nativeSvg, nativeTrace, nativeWarp, particles: { same: throughPlayback.encoded === throughSeek.encoded,
    differs: throughSeek.encoded !== captureParticles(2500, 89).encoded, translucent: throughSeek.translucent, corner: throughSeek.corner } });
  tree.unmount();
}
void verify().catch(error => { output.textContent = 'ERROR ' + String(error); });
