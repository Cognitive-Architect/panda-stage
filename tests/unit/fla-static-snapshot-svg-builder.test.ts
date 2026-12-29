import { describe, expect, it, vi } from 'vitest';
import JSZip from 'jszip';
import {
  buildRenderableTargetCatalog,
  buildSvgForResolvedDisplayList,
  buildSvgForRenderTarget,
  type BuildCatalogResult,
  type BuildSvgResult,
} from '../../src/main/services/fla-static-snapshot-svg-builder';
import { FlaStaticSnapshotRenderSession } from '../../src/main/services/fla-static-snapshot-render-session';
import type { FlaRenderTarget } from '../../src/shared/fla-static-snapshot-api';
import type { FlaResolvedDisplayList } from '../../src/main/services/fla-display-list-resolver';

// ---- Synthetic FLA fixture builder (repo-safe, generated in-memory) ----
//
// Builds a minimal ZIP/XFL container with:
//   - DOMDocument.xml with one main scene timeline
//   - LIBRARY/<symbolname>.xml with one graphic symbol containing
//     a single DOMShape (a simple rectangle path) on frame 0.
//
// The intent is to give the SVG builder a known input that exercises
// the production edge decoder, matrix, fill, and EOCD paths without
// needing a private or large FLA.

const SIMPLE_RECT_CUBICS = '!0 0|100 0|100 100|0 100|0 0';

interface SyntheticGraphicFrame {
  readonly index: number;
  readonly duration?: number;
  readonly tweenType?: 'none' | 'motion' | 'shape';
  readonly tx?: number;
  readonly color?: string;
  readonly label?: { text: string; type: 'name' | 'comment' | 'anchor' };
  readonly blank?: boolean;
  readonly unsupportedElement?: string;
}

interface SyntheticSceneSymbolInstance {
  readonly libraryItemName: string;
  readonly firstFrame?: string;
  readonly visible?: boolean;
}

async function buildSyntheticFla(
  options: {
    includeLibrary?: boolean;
    symbolName?: string;
    symbolNames?: string[];
    sceneSymbolNames?: string[];
    sceneSymbolInstances?: readonly SyntheticSceneSymbolInstance[];
    sceneLayerVisible?: boolean;
    graphicFrameCount?: number;
    graphicFrames?: readonly SyntheticGraphicFrame[];
    secondaryFrameTag?: boolean;
    includeSceneShape?: boolean;
    includeVectorMask?: boolean;
    includeBitmapMask?: boolean;
    hideMask?: boolean;
    hideMaskedContent?: boolean;
  } = {},
): Promise<Uint8Array> {
  const includeLibrary = options.includeLibrary ?? true;
  const symbolNames = options.symbolNames ?? [options.symbolName ?? 'synthetic-symbol'];
  const sceneSymbolNames = options.sceneSymbolNames ?? symbolNames;
  const sceneSymbolInstances = options.sceneSymbolInstances ?? sceneSymbolNames.map(
    (libraryItemName): SyntheticSceneSymbolInstance => ({ libraryItemName }),
  );
  const graphicFrames: readonly SyntheticGraphicFrame[] = options.graphicFrames ?? Array.from(
    { length: options.graphicFrameCount ?? 1 },
    (_, index): SyntheticGraphicFrame => ({ index, tx: 10 + index, color: '#336699' }),
  );
  const includeSceneShape = options.includeSceneShape ?? true;
  const zip = new JSZip();

  // Main scene: contains a DOMTimeline that places the graphic symbol.
  const sceneBody = includeLibrary
    ? `<elements>
        ${sceneSymbolInstances.map(({ libraryItemName, firstFrame, visible }) => `<DOMSymbolInstance libraryItemName="${libraryItemName}"${firstFrame === undefined ? '' : ` firstFrame="${firstFrame}"`}${visible === false ? ' isVisible="false"' : ''}>
          <matrix a="1" d="1" tx="0" ty="0"/>
        </DOMSymbolInstance>`).join('\n        ')}
      </elements>`
    : (includeSceneShape
        ? `<elements>
             <DOMShape>
               <matrix><Matrix a="1" d="1" tx="0" ty="0"/></matrix>
               <fills>
                 <FillStyle index="1"><SolidColor color="#abcdef"/></FillStyle>
               </fills>
               <edges>
                 <Edge fillStyle1="1" cubics="${SIMPLE_RECT_CUBICS}"/>
               </edges>
             </DOMShape>
           </elements>`
        : '<elements></elements>');

  const docXml = `<?xml version="1.0" encoding="UTF-8"?>
<DOMDocument xmlns="http://ns.adobe.com/xfl/2008/" width="550" height="400" frameRate="24">
  <timelines>
    <DOMTimeline name="scene1">
      <layers>
        <DOMLayer name="layer1"${options.sceneLayerVisible === false ? ' visible="false"' : ''}>
          <frames>
            <DOMFrame index="0">${sceneBody}</DOMFrame>
          </frames>
        </DOMLayer>
      </layers>
    </DOMTimeline>
  </timelines>
</DOMDocument>`;
  zip.file('DOMDocument.xml', docXml);

  if (includeLibrary) {
    for (const currentSymbolName of symbolNames) {
      const frames = graphicFrames.map((frame) => {
        const attributes = `index="${frame.index}"${frame.duration === undefined ? '' : ` duration="${frame.duration}"`}${frame.tweenType === undefined ? '' : ` tweenType="${frame.tweenType}"`}`;
        const label = frame.label ? ` name="${frame.label.text}" labelType="${frame.label.type}"` : '';
        const labelledAttributes = attributes + label;
        if (frame.blank) {
          return `<DOMFrame ${labelledAttributes}>${frame.unsupportedElement ?? '<elements/>'}</DOMFrame>`;
        }
        return `<DOMFrame ${labelledAttributes}>
              <DOMGroup>
                <matrix><Matrix a="2" d="2" tx="${frame.tx ?? 10}" ty="20"/></matrix>
                <members>
                  <DOMShape>
                    <matrix><Matrix a="1" d="1" tx="0" ty="0"/></matrix>
                    <fills>
                      <FillStyle index="1"><SolidColor color="${frame.color ?? '#336699'}" alpha="1"/></FillStyle>
                    </fills>
                    <strokes/>
                    <edges>
                      <Edge fillStyle1="1" cubics="${SIMPLE_RECT_CUBICS}"/>
                    </edges>
                  </DOMShape>
                </members>
              </DOMGroup>
              ${frame.unsupportedElement ?? ''}
            </DOMFrame>`;
      }).join('\n            ');
      const timelineLayers = options.includeVectorMask || options.includeBitmapMask
        ? `<DOMLayer name="mask" layerType="mask"${options.hideMask ? ' visible="false"' : ''}>
            <frames><DOMFrame index="0" duration="1"><elements>
              ${options.includeBitmapMask
                ? `<DOMBitmapInstance libraryItemName="missing-mask-bitmap"><matrix><Matrix a="1" d="1" tx="0" ty="0"/></matrix></DOMBitmapInstance>`
                : `<DOMShape>
                    <matrix><Matrix a="1" d="1" tx="0" ty="0"/></matrix>
                    <fills><FillStyle index="1"><SolidColor color="#FF0000" alpha="1"/></FillStyle></fills>
                    <strokes/><edges><Edge fillStyle1="1" cubics="!0 0|50 0|50 100|0 100|0 0"/></edges>
                  </DOMShape>`}
            </elements></DOMFrame></frames>
          </DOMLayer>
          <DOMLayer name="masked-content" parentLayerIndex="0"${options.hideMaskedContent ? ' isVisible="false"' : ''}>
            <frames><DOMFrame index="0" duration="1"><elements>
              <DOMShape>
                <matrix><Matrix a="1" d="0" tx="0" ty="0"/></matrix>
                <fills><FillStyle index="1"><SolidColor color="#336699" alpha="1"/></FillStyle></fills>
                <strokes/><edges><Edge fillStyle1="1" cubics="${SIMPLE_RECT_CUBICS}"/></edges>
              </DOMShape>
            </elements></DOMFrame></frames>
          </DOMLayer>`
        : `<DOMLayer name="symbolLayer">
            <frames>
              ${frames}
            </frames>
          </DOMLayer>`;
      const libXml = `<?xml version="1.0" encoding="UTF-8"?>
<DOMSymbolItem xmlns="http://ns.adobe.com/xfl/2008/" name="${currentSymbolName}" symbolType="graphic">
  <timeline>
    <DOMTimeline name="symbolTimeline">
      <layers>
        ${timelineLayers}
        ${options.secondaryFrameTag ? '<DOMLayer name="annotations" visible="false"><frames><DOMFrame index="3" name="alternate pose" labelType="name"><elements/></DOMFrame></frames></DOMLayer>' : ''}
      </layers>
    </DOMTimeline>
  </timeline>
</DOMSymbolItem>`;
      zip.file(`LIBRARY/${currentSymbolName}.xml`, libXml);
    }
  }

  return await zip.generateAsync({ type: 'uint8array' });
}

async function buildNestedGraphicFrameSceneFla(firstFrameOverride?: string): Promise<Uint8Array> {
  const zip = new JSZip();
  const symbols = [
    { name: 'nested-child-0', frameCount: 1, firstFrame: undefined },
    { name: 'nested-child-1', frameCount: 7, firstFrame: firstFrameOverride ?? '6' },
    { name: 'nested-child-2', frameCount: 4, firstFrame: '3' },
    { name: 'nested-child-3', frameCount: 7, firstFrame: '6' },
    { name: 'nested-child-4', frameCount: 2, firstFrame: '1' },
  ] as const;
  const emptyGroups = Array.from({ length: 3 }, () => `
    <DOMGroup>
      <matrix><Matrix a="1" d="1" tx="0" ty="0"/></matrix>
      <members/>
    </DOMGroup>`).join('');
  const instances = symbols.map((symbol, index) => `<DOMSymbolInstance
      libraryItemName="${symbol.name}"
      symbolType="graphic"
      loop="loop"${symbol.firstFrame === undefined ? '' : ` firstFrame="${symbol.firstFrame}"`}>
      <matrix><Matrix a="1" d="1" tx="${index * 120}" ty="0"/></matrix>
    </DOMSymbolInstance>`).join('\n');
  zip.file('DOMDocument.xml', `<?xml version="1.0" encoding="UTF-8"?>
<DOMDocument xmlns="http://ns.adobe.com/xfl/2008/" width="800" height="400" frameRate="24">
  <timelines><DOMTimeline name="scene1"><layers><DOMLayer name="layer1"><frames>
    <DOMFrame index="0" duration="1"><elements>
      ${emptyGroups}
      <DOMGroup>
        <matrix><Matrix a="1" d="1" tx="10" ty="15"/></matrix>
        <members>${instances}</members>
      </DOMGroup>
    </elements></DOMFrame>
  </frames></DOMLayer></layers></DOMTimeline></timelines>
</DOMDocument>`);

  for (const [symbolIndex, symbol] of symbols.entries()) {
    const frames = Array.from({ length: symbol.frameCount }, (_, frameIndex) => {
      const color = `#${String(symbolIndex + 1).padStart(2, '0')}${String(frameIndex + 1).padStart(2, '0')}00`;
      return `<DOMFrame index="${frameIndex}" duration="1"><elements>
        <DOMShape>
          <matrix><Matrix a="1" d="1" tx="0" ty="0"/></matrix>
          <fills><FillStyle index="1"><SolidColor color="${color}" alpha="1"/></FillStyle></fills>
          <strokes/><edges><Edge fillStyle1="1" cubics="${SIMPLE_RECT_CUBICS}"/></edges>
        </DOMShape>
      </elements></DOMFrame>`;
    }).join('\n');
    zip.file(`LIBRARY/${symbol.name}.xml`, `<?xml version="1.0" encoding="UTF-8"?>
<DOMSymbolItem xmlns="http://ns.adobe.com/xfl/2008/" name="${symbol.name}" symbolType="graphic">
  <timeline><DOMTimeline name="timeline"><layers><DOMLayer name="layer1"><frames>
    ${frames}
  </frames></DOMLayer></layers></DOMTimeline></timeline>
</DOMSymbolItem>`);
  }

  return zip.generateAsync({ type: 'uint8array' });
}

// ---- Helpers ----
function pickFirst<T>(arr: ReadonlyArray<T> | undefined): T | null {
  return arr && arr.length > 0 ? arr[0] as T : null;
}

// ---- Tests ----
describe('R1-B SVG builder: catalog discovery', () => {
  it('hides one occurrence by preview identity above the parts limit and restores the source', async () => {
    const bytes = await buildSyntheticFla({
      symbolName: 'Smile',
      sceneSymbolNames: Array.from({ length: 26 }, () => 'Smile'),
    });
    const catalog = await buildRenderableTargetCatalog(bytes);
    if (!catalog.ok) throw new Error(catalog.message);
    const target = catalog.entries.find((entry) => entry.target.kind === 'scene')!.target;
    const preview = (hiddenId?: string) =>
      buildSvgForRenderTarget(bytes, target, undefined, undefined, { symbolVisibility: { hiddenId } });
    const original = await preview();
    if (!original.ok) throw new Error(original.message);
    const choices = original.symbolChoices!;
    expect(choices?.items).toHaveLength(26);
    expect(choices.items[25]).toMatchObject({ name: 'Smile', occurrence: 26 });
    expect(new Set(choices.items.map((item) => item.id)).size).toBe(26);
    const hidden = await preview(choices.items[25]!.id);
    if (!hidden.ok) throw new Error(hidden.message);
    expect(hidden.svg.match(/<g opacity="0"/gu)).toHaveLength(1);
    expect(hidden).toMatchObject({ width: original.width, height: original.height, symbolChoices: choices });
    expect(await preview('0'.repeat(24))).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    const restored = await buildSvgForRenderTarget(bytes, target);
    expect(restored).toMatchObject({ ok: true, svg: original.svg });
    expect(restored).not.toHaveProperty('symbolChoices');
  });

  it('pages visible occurrences only and keeps text framing when hiding a late symbol', () => {
    const transform = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
    const group = (name: string, x: number) => ({
      kind: 'group' as const, groupId: String(x), symbolLibraryItemName: name, localTransform: transform, worldTransform: transform,
      children: [{ kind: 'shape' as const, shapeId: 'rect', localTransform: transform, worldTransform: transform }],
    });
    const displayList: FlaResolvedDisplayList = {
      kind: 'graphic', sourceName: 'actor', frameIndex: 1, resolvedNodeCount: 517,
      layers: [{ name: 'layer', children: [
        { ...group('invisible', 0), opacity: 0, children: [group('Smile', 1)] },
        ...Array.from({ length: 256 }, (_, i) => group('coat', i + 2)),
        { ...group('Smile', 258), children: [
          { kind: 'text', textId: 'label', localTransform: transform, worldTransform: { ...transform, tx: 300 } },
        ] },
      ] }],
    };
    function render(page: number, hiddenId?: string) {
      const result = buildSvgForResolvedDisplayList({
        displayList, renderTargetId: 'actor', stageWidth: 500, stageHeight: 400,
        shapeBlocks: new Map([['rect', `<DOMShape><fills><FillStyle index="1"><SolidColor color="#336699"/></FillStyle></fills><edges><Edge fillStyle1="1" cubics="${SIMPLE_RECT_CUBICS}"/></edges></DOMShape>`]]),
        staticTextBlocks: new Map([['label', { left: 0, width: 90, height: 30, runs: [
          { characters: 'smile', alignment: 'left', size: 20, lineHeight: 24, lineSpacing: 0, letterSpacing: 0,
            face: 'Arial', fillColor: '#111111', alpha: 1, bold: false, italic: false },
        ] }]]),
        resolveBitmapMedia: () => ({ ok: false, reason: 'missing' }), symbolVisibility: { page, hiddenId },
      });
      if (!result.ok) throw new Error(result.message);
      return result;
    }
    const original = render(0);
    expect(original.symbolChoices?.truncated).toBe(true);
    expect(original.symbolChoices?.items.every((x) => x.name === 'coat')).toBe(true);
    const next = render(1);
    expect(next.symbolChoices).toMatchObject({ items: [{ name: 'Smile', occurrence: 1 }], truncated: false });
    const hidden = render(0, next.symbolChoices!.items[0]!.id);
    expect(hidden.svg.match(/<g opacity="0"/gu)).toHaveLength(2);
    expect(hidden.graphicFraming).toEqual(original.graphicFraming);
    expect(hidden.width).toBe(original.width);
    expect(hidden.height).toBe(original.height);
  });

  it('applies symbol alpha to the composed Graphic as one opacity group', () => {
    const transform = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
    const shape = (shapeId: string) => ({ kind: 'shape' as const, shapeId, localTransform: transform, worldTransform: transform });
    const displayList: FlaResolvedDisplayList = {
      kind: 'graphic',
      sourceName: 'alpha-symbol',
      frameIndex: 3,
      resolvedNodeCount: 4,
      layers: [{
        name: 'layer',
        children: [
          {
            kind: 'group',
            groupId: 'symbol:alpha-symbol',
            symbolLibraryItemName: 'alpha-symbol',
            localTransform: transform,
            worldTransform: transform,
            opacity: 0.5,
            children: [shape('shape-a'), shape('shape-b')],
          },
          shape('shape-c'),
        ],
      }],
    };
    const shapeXml = `<DOMShape><fills><FillStyle index="1"><SolidColor color="#336699" alpha="1"/></FillStyle></fills><edges><Edge fillStyle1="1" cubics="${SIMPLE_RECT_CUBICS}"/></edges></DOMShape>`;
    const result = buildSvgForResolvedDisplayList({
      displayList,
      renderTargetId: 'alpha-symbol-frame-3',
      stageWidth: 100,
      stageHeight: 100,
      shapeBlocks: new Map([
        ['shape-a', shapeXml],
        ['shape-b', shapeXml],
        ['shape-c', shapeXml],
      ]),
      resolveBitmapMedia: () => ({ ok: false, reason: 'missing' }),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.svg.match(/<g opacity="0\.5">/g)).toHaveLength(1);
    expect(result.svg.match(/<\/g>/g)).toHaveLength(1);
    const alphaOpen = result.svg.indexOf('<g opacity="0.5">');
    const alphaClose = result.svg.indexOf('</g>', alphaOpen);
    const thirdShape = result.svg.indexOf('<path', alphaClose);
    expect(alphaOpen).toBeGreaterThan(-1);
    expect(alphaClose).toBeGreaterThan(alphaOpen);
    expect(thirdShape).toBeGreaterThan(alphaClose);
    expect(result.svg.slice(alphaOpen, alphaClose).match(/<path/g)).toHaveLength(2);
  });

  it('applies RGB brightness through a filter scoped to the selected Graphic instance', () => {
    const transform = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
    const shape = (shapeId: string) => ({ kind: 'shape' as const, shapeId, localTransform: transform, worldTransform: transform });
    const displayList: FlaResolvedDisplayList = {
      kind: 'graphic',
      sourceName: 'brightness-symbol',
      frameIndex: 10,
      resolvedNodeCount: 4,
      layers: [{
        name: 'layer',
        children: [
          {
            kind: 'group',
            groupId: 'symbol:brightness-symbol',
            symbolLibraryItemName: 'brightness-symbol',
            localTransform: transform,
            worldTransform: transform,
            opacity: 0.68,
            rgbTransform: { multiplier: 4 / 7, offset: 255 * 3 / 7 },
            children: [shape('shape-a'), shape('shape-b')],
          },
          shape('shape-c'),
        ],
      }],
    };
    const shapeXml = `<DOMShape><fills><FillStyle index="1"><SolidColor color="#336699" alpha="1"/></FillStyle></fills><edges><Edge fillStyle1="1" cubics="${SIMPLE_RECT_CUBICS}"/></edges></DOMShape>`;
    const result = buildSvgForResolvedDisplayList({
      displayList,
      renderTargetId: 'brightness-symbol-frame-10',
      stageWidth: 100,
      stageHeight: 100,
      shapeBlocks: new Map([
        ['shape-a', shapeXml],
        ['shape-b', shapeXml],
        ['shape-c', shapeXml],
      ]),
      resolveBitmapMedia: () => ({ ok: false, reason: 'missing' }),
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const groupOpen = result.svg.match(/<g opacity="0\.68" filter="url\(#(fla-rgb-transform-[a-f0-9]{24})\)">/);
    expect(groupOpen).not.toBeNull();
    const colorMatrix = result.svg.match(/<feColorMatrix in="SourceGraphic" type="matrix" values="([^"]+)"\/>/);
    expect(colorMatrix).not.toBeNull();
    const matrixValues = colorMatrix?.[1]?.split(' ').map(Number);
    expect(matrixValues).toHaveLength(20);
    expect(matrixValues?.[0]).toBeCloseTo(4 / 7, 12);
    expect(matrixValues?.[4]).toBeCloseTo(3 / 7, 12);
    expect(matrixValues?.[19]).toBe(0);
    if (!groupOpen || groupOpen.index === undefined || !groupOpen[1]) return;
    const groupClose = result.svg.indexOf('</g>', groupOpen.index);
    const laterShape = result.svg.indexOf('<path', groupClose + '</g>'.length);
    expect(result.svg.slice(groupOpen.index, groupClose).match(/<path/g)).toHaveLength(2);
    expect(laterShape).toBeGreaterThan(groupClose);
    expect(result.svg.slice(groupClose + '</g>'.length)).toContain('fill="#336699"');
  });

  it('discovers a graphic symbol target with previewSupported=true', async () => {
    const bytes = await buildSyntheticFla({ includeLibrary: true, symbolName: 'sword' });
    const result: BuildCatalogResult = await buildRenderableTargetCatalog(bytes);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const graphic = result.entries.find((e) => e.target.kind === 'graphic-symbol');
    expect(graphic).toBeDefined();
    if (!graphic) return;
    expect(graphic.target.userLabel).toBe('sword');
    expect(graphic.target.frameCount).toBe(1);
    expect(graphic.previewSupported).toBe(true);
  });

  it('keeps logical target ids stable across repeated catalog builds', async () => {
    const bytes = await buildSyntheticFla({
      includeLibrary: true,
      symbolNames: ['sword', 'shield'],
      includeSceneShape: false,
    });
    const first = await buildRenderableTargetCatalog(bytes);
    const second = await buildRenderableTargetCatalog(bytes);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    expect(first.entries.map((entry) => entry.target.userLabel)).toEqual(
      second.entries.map((entry) => entry.target.userLabel),
    );
    expect(first.entries.map((entry) => entry.target.renderTargetId)).toEqual(
      second.entries.map((entry) => entry.target.renderTargetId),
    );
  });

  it('keeps distinct logical targets on distinct stable ids', async () => {
    const bytes = await buildSyntheticFla({
      includeLibrary: true,
      symbolNames: ['sword', 'shield'],
      includeSceneShape: false,
    });
    const result = await buildRenderableTargetCatalog(bytes);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const graphicTargets = result.entries
      .filter((entry) => entry.target.kind === 'graphic-symbol')
      .map((entry) => entry.target);
    expect(graphicTargets).toHaveLength(2);
    expect(graphicTargets[0]?.userLabel).not.toBe(graphicTargets[1]?.userLabel);
    expect(graphicTargets[0]?.renderTargetId).not.toBe(graphicTargets[1]?.renderTargetId);
    expect(new Set(graphicTargets.map((target) => target.renderTargetId)).size).toBe(2);
  });

  it('keeps a visible Scene root selectable when the bounded catalog would omit it', async () => {
    const symbolNames = [
      ...Array.from({ length: 134 }, (_, index) => `filler-${String(index).padStart(2, '0')}`),
      'scene-root',
    ];
    const bytes = await buildSyntheticFla({
      symbolNames,
      sceneSymbolNames: ['scene-root'],
      includeSceneShape: false,
    });

    const catalog = await buildRenderableTargetCatalog(bytes);

    expect(catalog.ok).toBe(true);
    if (!catalog.ok) return;
    expect(catalog.entries).toHaveLength(128);
    expect(catalog.omittedCandidateCount).toBe(8);
    expect(catalog.entries.at(-1)?.target.sourceLibraryItemName).toBe('scene-root');
    expect(catalog.entries.at(-1)?.catalogRole).toBe('scene-referenced-graphic');
    expect(catalog.entries.some((entry) => entry.target.sourceLibraryItemName === 'filler-126')).toBe(false);
  });

  it('prioritizes the exact Scene-referenced authored frame before the Scene and generic states', async () => {
    const symbolNames = [
      ...Array.from({ length: 70 }, (_, index) => `filler-${String(index).padStart(2, '0')}`),
      'scene-root',
    ];
    const bytes = await buildSyntheticFla({
      symbolNames,
      sceneSymbolInstances: [{ libraryItemName: 'scene-root', firstFrame: '2' }],
      graphicFrames: [
        { index: 0, duration: 1, color: '#336699' },
        { index: 2, duration: 1, color: '#cc3355' },
      ],
      includeSceneShape: false,
    });

    const catalog = await buildRenderableTargetCatalog(bytes, undefined, { includeAuthoredStates: true });
    expect(catalog.ok).toBe(true);
    if (!catalog.ok) return;

    expect(catalog.entries).toHaveLength(128);
    expect(catalog.entries[0]).toMatchObject({
      catalogRole: 'scene-referenced-graphic',
      previewSupported: true,
      isBlank: false,
      target: {
        kind: 'graphic-symbol',
        sourceLibraryItemName: 'scene-root',
        selectedFrameIndex: 2,
      },
    });
    expect(catalog.entries[1]?.catalogRole).toBe('scene');
    expect(catalog.omittedCandidateCount).toBe(15);
    expect(new Set(catalog.entries.map((entry) => entry.target.renderTargetId)).size).toBe(128);
  });

  it('deduplicates repeated exact Scene references and keeps authored-frame target IDs distinct', async () => {
    const bytes = await buildSyntheticFla({
      symbolName: 'scene-root',
      sceneSymbolInstances: [
        { libraryItemName: 'scene-root', firstFrame: '2' },
        { libraryItemName: 'scene-root', firstFrame: '2' },
      ],
      graphicFrames: [
        { index: 0, duration: 1, color: '#336699' },
        { index: 2, duration: 1, color: '#cc3355' },
      ],
      includeSceneShape: false,
    });

    const frameZeroCatalog = await buildRenderableTargetCatalog(bytes);
    const authoredCatalog = await buildRenderableTargetCatalog(bytes, undefined, { includeAuthoredStates: true });
    expect(frameZeroCatalog.ok).toBe(true);
    expect(authoredCatalog.ok).toBe(true);
    if (!frameZeroCatalog.ok || !authoredCatalog.ok) return;

    const frameZero = frameZeroCatalog.entries.find((entry) =>
      entry.target.sourceLibraryItemName === 'scene-root' && entry.target.selectedFrameIndex === 0,
    );
    const authoredStates = authoredCatalog.entries.filter((entry) => entry.target.sourceLibraryItemName === 'scene-root');
    const referenced = authoredStates.filter((entry) => entry.catalogRole === 'scene-referenced-graphic');
    const frameTwo = authoredStates.find((entry) => entry.target.selectedFrameIndex === 2);
    expect(referenced).toHaveLength(1);
    expect(frameTwo?.catalogRole).toBe('scene-referenced-graphic');
    expect(frameZero?.target.renderTargetId).not.toBe(frameTwo?.target.renderTargetId);
    expect(new Set(authoredCatalog.entries.map((entry) => entry.target.renderTargetId)).size)
      .toBe(authoredCatalog.entries.length);
  });

  it('does not promote hidden Scene layers, hidden instances, or non-authored referenced frames', async () => {
    const hiddenLayerBytes = await buildSyntheticFla({
      symbolName: 'scene-root',
      sceneLayerVisible: false,
      includeSceneShape: false,
    });
    const hiddenInstanceBytes = await buildSyntheticFla({
      symbolName: 'scene-root',
      sceneSymbolInstances: [{ libraryItemName: 'scene-root', visible: false }],
      includeSceneShape: false,
    });
    const wrongFrameBytes = await buildSyntheticFla({
      symbolName: 'scene-root',
      sceneSymbolInstances: [{ libraryItemName: 'scene-root', firstFrame: '1' }],
      graphicFrames: [
        { index: 0, duration: 1, color: '#336699' },
        { index: 2, duration: 1, color: '#cc3355' },
      ],
      includeSceneShape: false,
    });
    const catalogs = await Promise.all([
      buildRenderableTargetCatalog(hiddenLayerBytes, undefined, { includeAuthoredStates: true }),
      buildRenderableTargetCatalog(hiddenInstanceBytes, undefined, { includeAuthoredStates: true }),
      buildRenderableTargetCatalog(wrongFrameBytes, undefined, { includeAuthoredStates: true }),
    ]);
    expect(catalogs.every((catalog) => catalog.ok)).toBe(true);
    const [hiddenLayerCatalog, hiddenInstanceCatalog, wrongFrameCatalog] = catalogs;
    if (!hiddenLayerCatalog?.ok || !hiddenInstanceCatalog?.ok || !wrongFrameCatalog?.ok) return;

    expect(hiddenLayerCatalog.entries.some((entry) => entry.catalogRole === 'scene')).toBe(false);
    expect(hiddenLayerCatalog.entries.some((entry) => entry.catalogRole === 'scene-referenced-graphic')).toBe(false);
    expect(hiddenInstanceCatalog.entries.some((entry) => entry.catalogRole === 'scene-referenced-graphic')).toBe(false);
    expect(wrongFrameCatalog.entries.some((entry) => entry.catalogRole === 'scene-referenced-graphic')).toBe(false);
  });

  it('renders visible static XFL mask layers as vector clips instead of mask artwork', async () => {
    const bytes = await buildSyntheticFla({
      symbolName: 'masked-root',
      includeSceneShape: false,
      includeVectorMask: true,
    });
    const catalog = await buildRenderableTargetCatalog(bytes);
    expect(catalog.ok).toBe(true);
    if (!catalog.ok) return;

    const candidate = catalog.entries.find((entry) =>
      entry.target.kind === 'graphic-symbol' && entry.target.sourceLibraryItemName === 'masked-root',
    );
    expect(candidate?.previewSupported).toBe(true);
    if (!candidate) return;

    const preview = await buildSvgForRenderTarget(bytes, candidate.target);
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.svg).toContain('<clipPath');
    expect(preview.svg).toContain('clip-path="url(#fla-mask-clip-');
    expect(preview.svg).toContain('fill="#336699"');
    expect(preview.svg).not.toContain('#FF0000');
  });

  it('preserves the vector clip when the source mask layer is hidden', async () => {
    const bytes = await buildSyntheticFla({
      symbolName: 'hidden-mask-root',
      includeSceneShape: false,
      includeVectorMask: true,
      hideMask: true,
    });
    const catalog = await buildRenderableTargetCatalog(bytes);
    expect(catalog.ok).toBe(true);
    if (!catalog.ok) return;

    const candidate = catalog.entries.find((entry) =>
      entry.target.kind === 'graphic-symbol' && entry.target.sourceLibraryItemName === 'hidden-mask-root',
    );
    expect(candidate?.previewSupported).toBe(true);
    if (!candidate) throw new Error('Hidden mask candidate is missing');
    const preview = await buildSvgForRenderTarget(bytes, candidate.target);
    expect(preview.ok).toBe(true);
    if (preview.ok) {
      expect(preview.svg).toContain('clip-path="url(#fla-mask-clip-');
      expect(preview.svg).not.toContain('#FF0000');
    }
  });

  it('respects a hidden masked-content layer while omitting the visible mask fill', async () => {
    const bytes = await buildSyntheticFla({
      symbolName: 'hidden-masked-content-root',
      includeSceneShape: false,
      includeVectorMask: true,
      hideMaskedContent: true,
    });
    const catalog = await buildRenderableTargetCatalog(bytes);
    expect(catalog.ok).toBe(true);
    if (!catalog.ok) return;

    const candidate = catalog.entries.find((entry) =>
      entry.target.kind === 'graphic-symbol' &&
      entry.target.sourceLibraryItemName === 'hidden-masked-content-root',
    );
    expect(candidate?.previewSupported).toBe(true);
    if (!candidate) return;

    const preview = await buildSvgForRenderTarget(bytes, candidate.target);
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.svg).not.toContain('#336699');
    expect(preview.svg).not.toContain('#FF0000');
  });

  it('keeps unsupported bitmap mask items fail-closed in the catalog', async () => {
    const bytes = await buildSyntheticFla({
      symbolName: 'unsupported-bitmap-mask',
      includeSceneShape: false,
      includeBitmapMask: true,
    });
    const catalog = await buildRenderableTargetCatalog(bytes);
    expect(catalog.ok).toBe(true);
    if (!catalog.ok) return;

    const candidate = catalog.entries.find((entry) => entry.target.kind === 'graphic-symbol');
    expect(candidate?.previewSupported).toBe(false);
    expect(candidate?.unsupportedReason).toContain('Only filled vector geometry is supported as mask items');
  });

  it('reports a multi-frame graphic target for the R2 bridge fixture', async () => {
    const bytes = await buildSyntheticFla({
      includeLibrary: true,
      symbolName: 'multi-frame',
      graphicFrameCount: 2,
      includeSceneShape: false,
    });
    const result = await buildRenderableTargetCatalog(bytes);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const graphic = result.entries.find((entry) => entry.target.kind === 'graphic-symbol');
    expect(graphic?.target.frameCount).toBe(2);
  });

  it('lists each visible authored state for snapshot review while keeping blank states explicit', async () => {
    const bytes = await buildSyntheticFla({
      includeLibrary: true,
      symbolName: 'authored-state-catalog',
      graphicFrames: [
        { index: 0, duration: 2, color: '#336699' },
        { index: 2, duration: 1, blank: true },
        { index: 3, duration: 1, color: '#cc3355' },
      ],
      includeSceneShape: false,
    });

    const rootCatalog = await buildRenderableTargetCatalog(bytes);
    const authoredCatalog = await buildRenderableTargetCatalog(bytes, undefined, {
      includeAuthoredStates: true,
    });
    expect(rootCatalog.ok).toBe(true);
    expect(authoredCatalog.ok).toBe(true);
    if (!rootCatalog.ok || !authoredCatalog.ok) return;

    const rootStates = rootCatalog.entries.filter((entry) => entry.target.kind === 'graphic-symbol');
    const authoredStates = authoredCatalog.entries.filter((entry) => entry.target.kind === 'graphic-symbol');
    expect(rootStates.map((entry) => entry.target.selectedFrameIndex)).toEqual([0]);
    expect(authoredStates.map((entry) => entry.target.selectedFrameIndex)).toEqual([0, 2, 3]);
    expect(authoredStates.map((entry) => entry.isBlank)).toEqual([false, true, false]);
    expect(authoredStates.every((entry) => entry.previewSupported)).toBe(true);
    expect(authoredCatalog.omittedCandidateCount).toBe(0);
  });

  it('can inspect a single hidden ordinary drawing by exact name without revealing it in the scene (#2609)', async () => {
    const zip = await JSZip.loadAsync(await buildSyntheticFla({
      symbolNames: ['表情', '表情2'], graphicFrameCount: 2, includeSceneShape: false,
    }));
    const path = 'LIBRARY/表情.xml';
    zip.file(path, (await zip.file(path)!.async('string')).replace('<DOMLayer ', '<DOMLayer visible="false" ')
      .replaceAll('#336699', '#cc3355'));
    const bytes = await zip.generateAsync({ type: 'uint8array' });
    const id = '00000000-0000-4000-8000-000000002609';
    const session = new FlaStaticSnapshotRenderSession({
      sourceLookup: { getSource: () => ({ bytes, basename: 'hidden.fla', sha256: 'a'.repeat(64), loadMedia: vi.fn() }) },
      rasterizer: { rasterize: vi.fn(), cancel: vi.fn(), close: vi.fn() },
    });
    try {
      const read = async (search: string) => {
        const page = await session.catalog(id, { includeAuthoredStates: false, directoryFor: { search, offset: 0 } });
        if (!page.ok || !page.directory) throw new Error('Directory unavailable');
        return page.directory.items.map(row => row.target);
      };
      const normal = await read('');
      expect(normal.some(item => item.sourceLibraryItemName === '表情')).toBe(false);
      const targets = await read('表情');
      const hidden = targets.find(t => t.sourceLibraryItemName === '表情');
      expect(hidden).toMatchObject({ isolatedHiddenLayer: true, frameCount: 2 });
      for (const selectedFrameIndex of [0, 1]) {
        const one = await buildSvgForRenderTarget(bytes, { ...hidden!, selectedFrameIndex });
        if (!one.ok) throw new Error(one.message);
        expect(one.svg).toContain('#cc3355');
        expect(one.svg).not.toContain('#336699');
      }
      const stage = await buildSvgForRenderTarget(bytes, normal.find(t => t.kind === 'scene')!);
      if (!stage.ok) throw new Error(stage.message);
      expect(stage.svg).toContain('#336699');
      expect(stage.svg).not.toContain('#cc3355');
      expect((await read('表')).some(item => item.isolatedHiddenLayer)).toBe(false);
      const execution = { shouldContinue: () => true, yieldToEventLoop: async () => {} };
      const isolated = await session.prepareDisplaySourceForPartPreview(id, execution, '表情');
      const normalAgain = await session.prepareDisplaySourceForPartPreview(id, execution);
      if (!isolated.ok || !normalAgain.ok) throw new Error('Missing definition source');
      const active = isolated.source.graphicSymbols.find(item => item.sourceLibraryItemName === '表情')!;
      expect(active.frameSpanIndex.layers[0]?.visible).toBe(true);
      expect(active.frameContext.layers[0]?.elements.length).toBeGreaterThan(0);
      const authored = normalAgain.source.graphicSymbols.find(item => item.sourceLibraryItemName === '表情')!;
      expect(authored.frameSpanIndex.layers[0]?.visible).toBe(false);
      expect(authored.frameContext.layers[0]?.elements).toHaveLength(0);
    } finally { session.close(); }
  });

  it('pages over all discoverable roots and authored states without checking or rasterizing them', async () => {
    const sessionId = '00000000-0000-4000-8000-000000000196';
    const symbolNames = Array.from({ length: 137 }, (_, index) => `cast-${String(index).padStart(3, '0')}`);
    const bytes = await buildSyntheticFla({
      includeLibrary: true, symbolNames, includeSceneShape: false, secondaryFrameTag: true,
      graphicFrames: [
        { index: 0, duration: 3 },
        { index: 3, duration: 1, label: { text: 'Rare smile', type: 'name' } },
      ],
    });
    const rasterize = vi.fn();
    const loadMedia = vi.fn();
    const source = { bytes, basename: 'catalog.fla', sha256: 'a'.repeat(64), loadMedia };
    const session = new FlaStaticSnapshotRenderSession({
      sourceLookup: { getSource: (id) => id === sessionId ? source : null },
      rasterizer: { rasterize, cancel: vi.fn(), close: vi.fn() },
    });
    const read = async (includeAuthoredStates: boolean, search: string, offset: number) => {
      const response = await session.catalog(sessionId, { includeAuthoredStates, directoryFor: { search, offset } });
      if (!response.ok || !response.directory) throw new Error('Directory request failed');
      expect(response.entries).toEqual([]);
      return response.directory;
    };
    try {
      const first = await read(false, '', 0);
      const second = await read(false, '', 64);
      const last = await read(false, '', 128);
      expect(first.total).toBe(138);
      expect(first.hasMore).toBe(true);
      expect(last.hasMore).toBe(false);
      expect(new Set([...first.items, ...second.items, ...last.items]
        .map(({ target }) => target.renderTargetId)).size).toBe(138);
      const late = await read(false, 'cast-136', 0);
      expect(late.total).toBe(1);
      expect(late.items[0]?.target.sourceLibraryItemName).toBe('cast-136');
      expect(late.items[0]).not.toHaveProperty('previewSupported');
      const named = await read(true, 'rare smile', 128);
      expect(named.total).toBe(137);
      expect(named.items).toHaveLength(9);
      expect(named.items.every(({ target }) => target.selectedFrameIndex === 3)).toBe(true);
      const secondary = await read(true, 'alternate pose', 128);
      expect(secondary.total).toBe(137);
      expect(secondary.items.map(item => item.target.renderTargetId)).toEqual(named.items.map(item => item.target.renderTargetId));
      expect(secondary.items.every(item => item.sourceFrameLabels?.includes('alternate pose'))).toBe(true);
      expect(rasterize).not.toHaveBeenCalled();
      expect(loadMedia).not.toHaveBeenCalled();
    } finally {
      session.close();
    }
  });

  it('defers checks without changing pose order, frame identity or including hidden annotation-only spans', async () => {
    const bytes = await buildSyntheticFla({
      symbolNames: ['Stand', 'Sit'], includeLibrary: true, includeSceneShape: true, secondaryFrameTag: true,
      graphicFrames: [{ index: 0, duration: 2 }, { index: 2, duration: 2 }],
    });
    const checked = await buildRenderableTargetCatalog(bytes, undefined, { includeAuthoredStates: true });
    const listed = await buildRenderableTargetCatalog(bytes, undefined, { includeAuthoredStates: true, deferChecks: true });
    if (!checked.ok || !listed.ok) throw new Error('Missing catalog');
    expect(listed.entries.map(entry => entry.target)).toEqual(checked.entries.map(entry => entry.target));
    expect(listed.entries.filter(entry => entry.target.kind === 'graphic-symbol')).toHaveLength(4);
    expect(listed.entries.every(entry => entry.unchecked && !entry.previewSupported)).toBe(true);
    expect(listed.summary).not.toContain('暂不可预览');
  });

  it('reports the exact number of authored states omitted by the bounded catalog', async () => {
    const symbolNames = Array.from({ length: 134 }, (_, index) => `bounded-symbol-${index}`);
    const bytes = await buildSyntheticFla({
      includeLibrary: true,
      symbolNames,
      graphicFrameCount: 1,
      includeSceneShape: false,
    });

    const catalog = await buildRenderableTargetCatalog(bytes, undefined, {
      includeAuthoredStates: true,
    });

    expect(catalog.ok).toBe(true);
    if (!catalog.ok) return;
    expect(catalog.entries).toHaveLength(128);
    expect(catalog.omittedCandidateCount).toBe(7);
    expect(catalog.summary).toContain('7 个候选尚未检查');
    expect(catalog.omittedDirectory?.map(item => item.descriptor.target.sourceLibraryItemName)).toHaveLength(7);
    expect(catalog.omittedDirectory?.every(item => item.descriptor.omissionReason === 'catalog-limit')).toBe(true);
  });

  it.each([78, 128])('checks the complete bounded directory of %i candidates', async (count) => {
    const bytes = await buildSyntheticFla({
      symbolNames: Array.from({ length: count - 1 }, (_, index) => `pose-${index}`),
      sceneSymbolNames: ['pose-0'],
    });
    for (const includeAuthoredStates of [false, true]) {
      const catalog = await buildRenderableTargetCatalog(bytes, undefined, { includeAuthoredStates });
      expect(catalog.ok).toBe(true);
      if (!catalog.ok) throw new Error(catalog.message);
      expect(catalog.entries).toHaveLength(count);
      expect(catalog.omittedCandidateCount).toBe(0);
      expect(catalog.entries.every(row => row.previewSupported && !row.isBlank)).toBe(true);
    }
  });

  it('lists the exact unchecked long Graphic difference even below the cap, without checking omitted frames', async () => {
    const sessionId = '00000000-0000-4000-8000-000000000197';
    const bytes = await buildSyntheticFla({ symbolName: 'long-pose',
      sceneSymbolInstances: [{ libraryItemName: 'long-pose', firstFrame: '300' }],
      graphicFrames: [
        { index: 0, duration: 200, label: { text: 'Early pose', type: 'name' } },
        { index: 200, duration: 100, blank: true, label: { text: 'Empty pose', type: 'name' } },
        { index: 300, duration: 1, label: { text: 'Cover pose', type: 'name' } },
      ],
    });
    const rasterize = vi.fn();
    const loadMedia = vi.fn();
    const source = { bytes, basename: 'long.fla', sha256: 'a'.repeat(64), loadMedia };
    const session = new FlaStaticSnapshotRenderSession({ sourceLookup: { getSource: id => id === sessionId ? source : null },
      rasterizer: { rasterize, cancel: vi.fn(), close: vi.fn() } });
    try {
      const catalog = await session.catalog(sessionId, { includeAuthoredStates: true });
      if (!catalog.ok) throw new Error(catalog.message);
      expect(catalog.entries.filter(row => row.target.kind === 'graphic-symbol').map(row => row.target.selectedFrameIndex)).toEqual([300]);
      expect(catalog.omittedCandidateCount).toBe(2);
      const omitted = await session.catalog(sessionId, { includeAuthoredStates: true, directoryFor: { onlyOmitted: true, search: '', offset: 0 } });
      if (!omitted.ok || !omitted.directory) throw new Error('Missing remainder');
      expect(omitted.directory.total).toBe(2);
      expect(omitted.directory.items.map(row => ({ frame: row.target.selectedFrameIndex, reason: row.omissionReason, names: row.sourceFrameLabels }))).toEqual([
        { frame: 0, reason: 'graphic-cover', names: ['Early pose'] },
        { frame: 200, reason: 'graphic-cover', names: ['Empty pose'] },
      ]);
      expect(omitted.directory.items.every(row => !('previewSupported' in row) && !('isBlank' in row))).toBe(true);
      const searched = await session.catalog(sessionId, { includeAuthoredStates: true, directoryFor: { onlyOmitted: true, search: 'empty pose', offset: 0 } });
      expect(searched.ok && searched.directory?.items[0]?.target.selectedFrameIndex).toBe(200);
      const full = await session.catalog(sessionId, { includeAuthoredStates: true, directoryFor: { search: 'cover pose', offset: 0 } });
      expect(full.ok && full.directory?.items[0]?.target.selectedFrameIndex).toBe(300);
      expect(rasterize).not.toHaveBeenCalled();
      expect(loadMedia).not.toHaveBeenCalled();
    } finally { session.close(); }
  });

  it('keeps visible unknown content in the catalog as unsupported instead of importing a partial render', async () => {
    const bytes = await buildSyntheticFla({
      includeLibrary: true,
      symbolName: 'unknown-visible-content',
      graphicFrames: [{
        index: 0,
        duration: 1,
        unsupportedElement: '<DOMText isVisible="true"/>',
      }],
      includeSceneShape: false,
    });
    const catalog = await buildRenderableTargetCatalog(bytes);
    expect(catalog.ok).toBe(true);
    if (!catalog.ok) return;

    const candidate = catalog.entries.find((entry) => entry.target.kind === 'graphic-symbol');
    expect(candidate).toBeDefined();
    expect(candidate?.isBlank).toBe(false);
    expect(candidate?.previewSupported).toBe(false);
    expect(candidate?.unsupportedReason).toContain('outside the supported static preview subset');
    if (!candidate) return;

    const preview = await buildSvgForRenderTarget(bytes, candidate.target);
    expect(preview.ok).toBe(false);
    if (!preview.ok) expect(preview.code).toBe('TARGET_UNSUPPORTED');
  });

  it('discovers the main scene target with kind=scene and frameCount=1', async () => {
    const bytes = await buildSyntheticFla({ includeLibrary: false, includeSceneShape: true });
    const result = await buildRenderableTargetCatalog(bytes);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const scene = result.entries.find((e) => e.target.kind === 'scene');
    expect(scene).toBeDefined();
    if (!scene) return;
    expect(scene.target.userLabel).toContain('主场景');
    expect(scene.target.frameCount).toBe(1);
  });

  it('returns 0 entries and a beginner-facing summary when no renderable content', async () => {
    const bytes = await buildSyntheticFla({ includeLibrary: false, includeSceneShape: false });
    const result = await buildRenderableTargetCatalog(bytes);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.entries).toEqual([]);
    expect(result.summary).toContain('没有发现可检查的图形状态');
  });
});

describe('R1-B SVG builder: SVG for a renderable target', () => {
  it('renders a graphic-symbol target into a valid SVG with a <path>', async () => {
    const bytes = await buildSyntheticFla({ includeLibrary: true, symbolName: 'sword' });
    const catalog = await buildRenderableTargetCatalog(bytes);
    if (!catalog.ok) throw new Error('catalog failed');
    const target = pickFirst<FlaRenderTarget>(catalog.entries.filter((e) => e.target.kind === 'graphic-symbol').map((e) => e.target));
    if (!target) throw new Error('no graphic target');
    const result: BuildSvgResult = await buildSvgForRenderTarget(bytes, target);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.svg).toMatch(/^<\?xml version="1\.0" encoding="UTF-8"\?>/);
    expect(result.svg).toContain('<svg');
    expect(result.svg).toContain('<path');
    expect(result.svg).toContain('d="');
    expect(result.svg).toContain('fill="#336699"');
    expect(result.pathCommandCount).toBeGreaterThan(0);
    expect(result.hasRenderablePath).toBe(true);
    expect(result.firstFillColor).toBe('#336699');
  });

  it('renders a scene-kind target with the same code path', async () => {
    const bytes = await buildSyntheticFla({ includeLibrary: false, includeSceneShape: true });
    const catalog = await buildRenderableTargetCatalog(bytes);
    if (!catalog.ok) throw new Error('catalog failed');
    const target = pickFirst<FlaRenderTarget>(catalog.entries.filter((e) => e.target.kind === 'scene').map((e) => e.target));
    if (!target) throw new Error('no scene target');
    const result = await buildSvgForRenderTarget(bytes, target);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.svg).toContain('<path');
    expect(result.svg).toContain('fill="#abcdef"');
  });

  it('selects Graphic display states by authored spans and uses their true frame count', async () => {
    const bytes = await buildSyntheticFla({
      includeLibrary: true,
      symbolName: 'authored-span-symbol',
      graphicFrames: [
        { index: 0, duration: 3, tx: 10, color: '#336699' },
        { index: 3, duration: 2, tx: 30, color: '#cc3355' },
      ],
      includeSceneShape: false,
    });
    const catalog = await buildRenderableTargetCatalog(bytes);
    expect(catalog.ok).toBe(true);
    if (!catalog.ok) return;
    const target = catalog.entries.find((entry) => entry.target.kind === 'graphic-symbol')?.target;
    expect(target?.frameCount).toBe(5);
    if (!target) return;

    const first = await buildSvgForRenderTarget(bytes, { ...target, selectedFrameIndex: 0 });
    const held = await buildSvgForRenderTarget(bytes, { ...target, selectedFrameIndex: 2 });
    const second = await buildSvgForRenderTarget(bytes, { ...target, selectedFrameIndex: 3 });
    expect(first.ok).toBe(true);
    expect(held.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !held.ok || !second.ok) return;

    const visiblePath = (svg: string) => svg.match(/<path[^>]*\/>/u)?.[0];
    expect(visiblePath(held.svg)).toBe(visiblePath(first.svg));
    expect(held.width).toBe(first.width);
    expect(held.height).toBe(first.height);
    expect(visiblePath(second.svg)).not.toBe(visiblePath(first.svg));
    expect(second.svg).not.toBe(first.svg);
    expect({ ...target, selectedFrameIndex: 3 }.renderTargetId).toBe(target.renderTargetId);
    expect(first.svg).toContain('fill="#336699"');
    expect(second.svg).toContain('fill="#cc3355"');

    const outOfRange = await buildSvgForRenderTarget(bytes, { ...target, selectedFrameIndex: 5 });
    expect(outOfRange.ok).toBe(false);
    if (!outOfRange.ok) expect(outOfRange.code).toBe('TARGET_OUT_OF_RANGE');

    const targetRange = await buildSvgForRenderTarget(bytes, {
      ...target,
      frameCount: 3,
      selectedFrameIndex: 3,
    });
    expect(targetRange.ok).toBe(false);
    if (!targetRange.ok) expect(targetRange.code).toBe('TARGET_OUT_OF_RANGE');
  });

  it('keeps a blank-first Graphic discoverable and renders its later authored state', async () => {
    const bytes = await buildSyntheticFla({
      includeLibrary: true,
      symbolName: 'blank-first-symbol',
      graphicFrames: [
        { index: 0, duration: 2, blank: true },
        { index: 2, duration: 2, color: '#cc3355' },
      ],
      includeSceneShape: false,
    });
    const catalog = await buildRenderableTargetCatalog(bytes);
    expect(catalog.ok).toBe(true);
    if (!catalog.ok) return;
    const entry = catalog.entries.find((candidate) => candidate.target.kind === 'graphic-symbol');
    expect(entry).toBeDefined();
    expect(entry?.previewSupported).toBe(true);
    expect(entry?.target.frameCount).toBe(4);
    if (!entry) return;
    const target = entry.target;

    const blank0 = await buildSvgForRenderTarget(bytes, { ...target, selectedFrameIndex: 0 });
    const blank1 = await buildSvgForRenderTarget(bytes, { ...target, selectedFrameIndex: 1 });
    const visible2 = await buildSvgForRenderTarget(bytes, { ...target, selectedFrameIndex: 2 });
    const visible3 = await buildSvgForRenderTarget(bytes, { ...target, selectedFrameIndex: 3 });
    expect(blank0.ok).toBe(true);
    expect(blank1.ok).toBe(true);
    expect(visible2.ok).toBe(true);
    expect(visible3.ok).toBe(true);
    if (!blank0.ok || !blank1.ok || !visible2.ok || !visible3.ok) return;

    const visiblePath = (svg: string) => svg.match(/<path[^>]*\/>/u)?.[0];
    expect(blank0.svg).not.toContain('<path');
    expect(blank0.width).toBe(1);
    expect(blank0.height).toBe(1);
    expect(blank0.composition.framing.contentBounds).toBeNull();
    expect(blank1.svg).not.toContain('<path');
    expect(blank1.width).toBe(blank0.width);
    expect(blank1.height).toBe(blank0.height);
    expect(visiblePath(visible2.svg)).toContain('fill="#cc3355"');
    expect(visiblePath(visible3.svg)).toBe(visiblePath(visible2.svg));
    expect(visible2.width).toBe(visible3.width);
    expect(visible2.height).toBe(visible3.height);
    expect(visiblePath(blank0.svg)).not.toBe(visiblePath(visible2.svg));
    expect({ ...target, selectedFrameIndex: 0 }.renderTargetId)
      .toBe({ ...target, selectedFrameIndex: 2 }.renderTargetId);
  });

  it('does not add a wholly blank Graphic timeline to the renderable catalog', async () => {
    const bytes = await buildSyntheticFla({
      includeLibrary: true,
      symbolName: 'wholly-blank-symbol',
      graphicFrames: [{ index: 0, duration: 4, blank: true }],
      includeSceneShape: false,
    });
    const catalog = await buildRenderableTargetCatalog(bytes);
    expect(catalog.ok).toBe(true);
    if (!catalog.ok) return;
    expect(catalog.entries.some((entry) => entry.target.kind === 'graphic-symbol')).toBe(false);
  });

  it('rejects a Graphic tween interior instead of repeating the keyframe state', async () => {
    const bytes = await buildSyntheticFla({
      includeLibrary: true,
      symbolName: 'tween-symbol',
      graphicFrames: [{ index: 0, duration: 3, tweenType: 'motion' }],
      includeSceneShape: false,
    });
    const catalog = await buildRenderableTargetCatalog(bytes);
    expect(catalog.ok).toBe(true);
    if (!catalog.ok) return;
    const target = catalog.entries.find((entry) => entry.target.kind === 'graphic-symbol')?.target;
    expect(target?.frameCount).toBe(3);
    if (!target) return;

    const keyframe = await buildSvgForRenderTarget(bytes, { ...target, selectedFrameIndex: 0 });
    const tweenInterior = await buildSvgForRenderTarget(bytes, { ...target, selectedFrameIndex: 1 });
    expect(keyframe.ok).toBe(true);
    expect(tweenInterior.ok).toBe(false);
    if (!tweenInterior.ok) {
      expect(tweenInterior.code).toBe('RENDER_FAILED');
      expect(tweenInterior.message).toContain('unsupported motion tween interpolation');
    }
  });

  it('honors a non-zero selectedFrameIndex on a scene target', async () => {
    // The synthetic FLA only has frame 0, so selectedFrameIndex=1
    // must reject with TARGET_OUT_OF_RANGE.
    const bytes = await buildSyntheticFla({ includeLibrary: false, includeSceneShape: true });
    const catalog = await buildRenderableTargetCatalog(bytes);
    if (!catalog.ok) throw new Error('catalog failed');
    const target = pickFirst<FlaRenderTarget>(catalog.entries.filter((e) => e.target.kind === 'scene').map((e) => e.target));
    if (!target) throw new Error('no scene target');
    const oob = { ...target, selectedFrameIndex: 99 };
    const result = await buildSvgForRenderTarget(bytes, oob);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('TARGET_OUT_OF_RANGE');
  });

  it('rejects an unknown target kind with TARGET_UNSUPPORTED', async () => {
    const bytes = await buildSyntheticFla({ includeLibrary: true, symbolName: 'sword' });
    const catalog = await buildRenderableTargetCatalog(bytes);
    if (!catalog.ok) throw new Error('catalog failed');
    const target = pickFirst<FlaRenderTarget>(catalog.entries.map((e) => e.target));
    if (!target) throw new Error('no target');
    const bad = { ...target, kind: 'unknown' as const };
    const result = await buildSvgForRenderTarget(bytes, bad);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('TARGET_UNSUPPORTED');
  });

  it('rejects a graphic-symbol target whose library item is missing', async () => {
    const bytes = await buildSyntheticFla({ includeLibrary: true, symbolName: 'sword' });
    const target: FlaRenderTarget = {
      renderTargetId: 'fla-render-target-badcafebabe000000',
      kind: 'graphic-symbol',
      userLabel: 'ghost',
      sourceLibraryItemName: 'does-not-exist',
      frameCount: 1,
      compatibility: [],
    };
    const result = await buildSvgForRenderTarget(bytes, target);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('TARGET_UNSUPPORTED');
  });

  it('rejects an over-size source with BUDGET_EXCEEDED', async () => {
    // Build a 256 MiB+1 byte zip; the function rejects before jszip.
    const huge = new Uint8Array(256 * 1024 * 1024 + 1);
    const result = await buildRenderableTargetCatalog(huge);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('BUDGET_EXCEEDED');
  });

  it('rejects a non-ZIP file with RENDER_FAILED (EOCD not found)', async () => {
    const garbage = new TextEncoder().encode('not a zip file at all');
    const result = await buildRenderableTargetCatalog(garbage);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('RENDER_FAILED');
  });
});

describe('T05 C02: nested Graphic frame selection in the formal builder path', () => {
  it('renders selected frames for five Group members in source order', async () => {
    const bytes = await buildNestedGraphicFrameSceneFla();
    const catalog = await buildRenderableTargetCatalog(bytes);
    expect(catalog.ok).toBe(true);
    if (!catalog.ok) return;
    const sceneEntry = catalog.entries.find((entry) => entry.target.kind === 'scene');
    expect(sceneEntry).toBeDefined();
    if (!sceneEntry) return;
    expect(sceneEntry.previewSupported).toBe(true);
    expect(sceneEntry.unsupportedReason).toBeUndefined();

    const preview = await buildSvgForRenderTarget(bytes, sceneEntry.target);
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;

    const selectedColors = ['#010100', '#020700', '#030400', '#040700', '#050200'];
    const frameZeroColors = ['#020100', '#030100', '#040100', '#050100'];
    const fillPositions = selectedColors.map((color) => preview.svg.indexOf(`fill="${color}"`));
    expect(fillPositions.every((position) => position >= 0)).toBe(true);
    expect(fillPositions).toEqual([...fillPositions].sort((left, right) => left - right));
    for (const color of frameZeroColors) expect(preview.svg).not.toContain(`fill="${color}"`);
  });

  it('rejects an out-of-range nested firstFrame with its source address', async () => {
    const bytes = await buildNestedGraphicFrameSceneFla('7');
    const catalog = await buildRenderableTargetCatalog(bytes);
    expect(catalog.ok).toBe(true);
    if (!catalog.ok) return;
    const sceneEntry = catalog.entries.find((entry) => entry.target.kind === 'scene');
    expect(sceneEntry).toBeDefined();
    if (!sceneEntry) return;
    expect(sceneEntry.previewSupported).toBe(false);
    expect(sceneEntry.unsupportedReason).toContain('UNSUPPORTED_TIMING');
    expect(sceneEntry.unsupportedReason).toContain('firstFrame=7');
    expect(sceneEntry.unsupportedReason).toContain('scene:0/layer-0-frame-0/3/1');

    const preview = await buildSvgForRenderTarget(bytes, sceneEntry.target);
    expect(preview.ok).toBe(false);
    if (preview.ok) return;
    expect(preview.message).toContain('UNSUPPORTED_TIMING');
    expect(preview.message).toContain('firstFrame=7');
    expect(preview.message).toContain('scene:0/layer-0-frame-0/3/1');
  });
});

describe('source frame suggestions', () => {
  it('lists selected source spans without expanding held frames or merging repeated names', async () => {
    const bytes = await buildSyntheticFla({
      symbolName: 'Head',
      graphicFrames: [
        { index: 0, duration: 600, label: { text: '生气', type: 'name' } },
        { index: 600, duration: 400, label: { text: '作者注释', type: 'comment' } },
        { index: 1000, duration: 400, label: { text: '动作锚点', type: 'anchor' } },
        { index: 1400, duration: 400 },
        { index: 1800, duration: 60, label: { text: '生气', type: 'name' } },
      ],
    });
    const query = { sourceLibraryItemName: 'Head', search: '', offset: 0 };
    const result = await buildRenderableTargetCatalog(bytes, undefined, { frameSuggestionsFor: query });
    expect(result).toMatchObject({
      ok: true, entries: [],
      frameSuggestions: { hasMore: false, items: [
        { sourceFrameIndex: 0, label: { text: '生气', type: 'name' } },
        { sourceFrameIndex: 1800, label: { text: '生气', type: 'name' } },
        { sourceFrameIndex: 600, label: { text: '作者注释', type: 'comment' } },
        { sourceFrameIndex: 1000, label: { text: '动作锚点', type: 'anchor' } },
        { sourceFrameIndex: 1400 },
      ] },
    });
    const filtered = await buildRenderableTargetCatalog(bytes, undefined, {
      frameSuggestionsFor: { ...query, search: '1801' },
    });
    expect(filtered).toMatchObject({ frameSuggestions: { items: [
      { sourceFrameIndex: 1800, label: { text: '生气', type: 'name' } },
    ] } });
  });
});
