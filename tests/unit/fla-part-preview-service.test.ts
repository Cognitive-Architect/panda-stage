import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import JSZip from 'jszip';
import { deflateSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { projectAffinePoint } from '../../src/shared/affine-matrix';
import { flaPartSemanticReuseKey } from '../../src/main/services/FlaCharacterCreateService';
import { FlaPartPreviewService } from '../../src/main/services/FlaPartPreviewService';
import { prepareFlaStaticSnapshotDisplaySource } from '../../src/main/services/fla-static-snapshot-svg-builder';
import type {
  FlaStaticSnapshotRasterizeInput,
  FlaStaticSnapshotRasterizer,
} from '../../src/main/services/fla-static-snapshot-render-session';
import { stableRenderTargetId } from '../../src/main/services/fla-static-snapshot-svg-builder';
import { FlaImportService } from '../../src/main/services/FlaImportService';
import { FlaStaticSnapshotRenderSession } from '../../src/main/services/fla-static-snapshot-render-session';
import { FlaParserOperationError } from '../../src/main/services/fla-parser-operation-error';
import type { FlaParserWindowManager } from '../../src/main/windows/fla-parser-window-manager';
import { FLA_PARSER_COMMIT, FLA_PARSER_PACKAGE, FLA_PARSER_ENTRYPOINT,
  type FlaBitmapMedia, type FlaInspectionIR, type FlaWorkerStartRequest, type FlaWorkerHydrateRequest } from '../../src/shared/fla-import-api';
import { decodePngBufferToRgba } from '../../src/main/services/autorig/RgbaImageCodec';
import { LayerStore } from '../../src/renderer/stores/layerStore';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { calculateViewportTransform, LayerService, evaluateFlaGraphicVisual, migrateProject, ProjectSchema, evaluateShotAtTime, resolveLayerVisualParts, reconstructFlaGraphicStructure, scanAssetReferences, type Project } from '../../src/domain';
import { AssetReferenceSchema } from '../../src/shared/asset-delete-api';
import { selectAssetLibraryEntries } from '../../src/renderer/stores/assetLibrarySelectors';
import { buildEditorTemporalCanvasModel } from '../../src/renderer/features/canvas/editorTemporalCanvasModel';
import { ProjectService } from '../../src/main/services/ProjectService';
import { AssetCanvasImageService } from '../../src/main/services/AssetCanvasImageService';
import { FlaGraphicInstanceCommitService } from '../../src/main/services/FlaGraphicInstanceCommitService';
import { collectExportPreparationMedia } from '../../src/domain/export-preparation';
import { buildStageRenderModel } from '../../src/shared/stage/render-model';
import { evaluateFlaGraphicProjectionVisual } from '../../src/renderer/features/canvas/FlaGraphicStructureProjection';
import { CanvasToolbar } from '../../src/renderer/features/canvas/CanvasToolbar';
import { getFlaGraphicScopeNodes, resolveFlaGraphicEditTarget } from '../../src/renderer/features/canvas/flaGraphicEditScope';
import exampleProject from '../../demo-project/project-v1.example.json';
import { FLA_PART_PREVIEW_LIMITS, FlaPartPreviewRequestSchema } from '../../src/shared/fla-part-preview-api';

const SESSION_ID = '90600000-0000-4000-8000-000000000001';
const SECOND_SESSION_ID = '90600000-0000-4000-8000-000000000003';
const R05_SOURCE_SHA256 = '98fe84604b01edc3224b52cdcb07c11a3c2916f99ce1a99c224f026ecbc64606';

interface FixtureMatrix {
  readonly a: number;
  readonly b: number;
  readonly c: number;
  readonly d: number;
  readonly tx: number;
  readonly ty: number;
}

const DEFAULT_SCENE_MATRICES: readonly FixtureMatrix[] = [
  { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
  { a: 1, b: 0, c: 0, d: 1, tx: 10, ty: 2 },
];

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(name: string, data: Buffer): Buffer {
  const type = Buffer.from(name, 'ascii');
  const output = Buffer.alloc(12 + data.length);
  output.writeUInt32BE(data.length, 0);
  type.copy(output, 4);
  data.copy(output, 8);
  output.writeUInt32BE(crc32(Buffer.concat([type, data])), 8 + data.length);
  return output;
}

function makePng(width: number, height: number, paint: number): Uint8Array {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const scanlines = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 4 + 1);
    scanlines[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const offset = row + 1 + x * 4;
      scanlines[offset] = paint;
      scanlines[offset + 1] = (paint * 3) % 256;
      scanlines[offset + 2] = (paint * 7) % 256;
      scanlines[offset + 3] = paint ? 255 : 0;
    }
  }
  return new Uint8Array(Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(scanlines)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]));
}

function makePngWithTextChunk(width: number, height: number, paint: number, textByteLength: number): Uint8Array {
  const png = Buffer.from(makePng(width, height, paint));
  const signatureLength = 8;
  const headerChunkLength = 12 + 13;
  const textData = Buffer.alloc(textByteLength, 0x61);
  Buffer.from('preview\0', 'ascii').copy(textData);
  const textChunk = pngChunk('tEXt', textData);
  return new Uint8Array(Buffer.concat([
    png.subarray(0, signatureLength + headerChunkLength),
    textChunk,
    png.subarray(signatureLength + headerChunkLength),
  ]));
}

async function buildTwoPartFla(
  sceneKind: 'parts' | 'visible-text' | 'empty-mask' = 'parts',
  includeSecondScene = false,
  sceneMatrices: readonly FixtureMatrix[] = DEFAULT_SCENE_MATRICES,
  graphicName = 'MyGraphic',
  graphicHasParts = false,
): Promise<Uint8Array> {
  const symbolElements = sceneMatrices.map((matrix) => `<DOMSymbolInstance libraryItemName="${graphicName}" symbolType="graphic" loop="loop" firstFrame="0">
            <matrix><Matrix a="${matrix.a}" b="${matrix.b}" c="${matrix.c}" d="${matrix.d}" tx="${matrix.tx}" ty="${matrix.ty}"/></matrix>
            <transformationPoint><Point x="3" y="5"/></transformationPoint>
          </DOMSymbolInstance>`).join('\n          ');
  const sceneLayers = sceneKind === 'parts'
    ? `<DOMLayer name="Parts"><frames>
        <DOMFrame index="0" duration="1"><elements>${symbolElements}</elements></DOMFrame>
      </frames></DOMLayer>`
    : sceneKind === 'visible-text'
      ? `<DOMLayer name="Visible text"><frames>
          <DOMFrame index="0" duration="1"><elements><DOMText><matrix><Matrix a="1" d="1"/></matrix></DOMText></elements></DOMFrame>
        </frames></DOMLayer>`
      : `<DOMLayer name="Empty mask" layerType="mask"><frames>
          <DOMFrame index="0" duration="1"><elements/></DOMFrame>
        </frames></DOMLayer>
        <DOMLayer name="Masked content" parentLayerIndex="0"><frames>
          <DOMFrame index="0" duration="1"><elements><DOMShape>
            <fills><FillStyle index="1"><SolidColor color="#f03a55" alpha="1"/></FillStyle></fills>
            <edges><Edge fillStyle1="1" cubics="!0 0|12 0|12 12|0 12|0 0"/></edges>
          </DOMShape></elements></DOMFrame>
        </frames></DOMLayer>`;
  const secondScene = includeSecondScene
    ? `<DOMTimeline name="Second Scene"><layers>${sceneLayers}</layers></DOMTimeline>`
    : '';
  const document = `<?xml version="1.0" encoding="UTF-8"?>
<DOMDocument width="32" height="24" xmlns="http://ns.adobe.com/xfl/2008/">
  <timelines><DOMTimeline name="Scene"><layers>${sceneLayers}</layers></DOMTimeline>${secondScene}</timelines>
</DOMDocument>`;
  const graphicArtwork = graphicHasParts
    ? `<DOMShape><fills><FillStyle index="1"><SolidColor color="#f03a55" alpha="1"/></FillStyle></fills>
        <edges><Edge fillStyle1="1" cubics="!0 0|12 0[6 6 12 12 12 12|0 0"/></edges></DOMShape>
       <DOMShape><fills><FillStyle index="1"><SolidColor color="#2555aa" alpha="1"/></FillStyle></fills>
        <edges><Edge fillStyle1="1" cubics="!14 0|26 0[20 6 26 12 26 12|14 0"/></edges></DOMShape>`
    : `<DOMGroup><members><DOMShape>
        <fills><FillStyle index="1"><SolidColor color="#f03a55" alpha="1"/></FillStyle></fills>
        <edges><Edge fillStyle1="1" cubics="!0 0|12 0[6 6 12 12 12 12|0 0"/></edges>
      </DOMShape></members></DOMGroup>`;
  const graphic = `<?xml version="1.0" encoding="UTF-8"?>
<DOMSymbolItem name="${graphicName}" xmlns="http://ns.adobe.com/xfl/2008/">
  <timelines><DOMTimeline name="${graphicName}"><layers><DOMLayer name="Artwork"><frames>
    <DOMFrame index="0" duration="1"><elements>${graphicArtwork}</elements></DOMFrame>
  </frames></DOMLayer></layers></DOMTimeline></timelines>
</DOMSymbolItem>`;
  const zip = new JSZip();
  zip.file('DOMDocument.xml', document);
  zip.file(`LIBRARY/${graphicName}.xml`, graphic);
  return zip.generateAsync({ type: 'uint8array' });
}

async function buildTwoInstanceNestedGraphicFla(
  lastFrame: string | null = null,
  playbackMode = 'loop',
  firstFrame = '8',
): Promise<Uint8Array> {
  const secondLastFrame = lastFrame === null ? '' : ` lastFrame="${lastFrame}"`;
  const scene = `<?xml version="1.0" encoding="UTF-8"?>
<DOMDocument width="32" height="24" xmlns="http://ns.adobe.com/xfl/2008/">
  <timelines><DOMTimeline name="Scene"><layers><DOMLayer name="Parts"><frames>
    <DOMFrame index="0" duration="1"><elements>
      <DOMSymbolInstance libraryItemName="MyGraphic" symbolType="graphic" loop="loop" firstFrame="0">
        <matrix><Matrix a="1" d="1" tx="0" ty="0"/></matrix>
      </DOMSymbolInstance>
      <DOMSymbolInstance libraryItemName="MyGraphic" symbolType="graphic" loop="${playbackMode}" firstFrame="${firstFrame}"${secondLastFrame}>
        <matrix><Matrix a="1" d="1" tx="16" ty="0"/></matrix>
      </DOMSymbolInstance>
    </elements></DOMFrame>
  </frames></DOMLayer></layers></DOMTimeline></timelines>
</DOMDocument>`;
  const frames = Array.from({ length: 9 }, (_, frameIndex) => `
    <DOMFrame index="${frameIndex}" duration="1"><elements><DOMShape>
      <fills><FillStyle index="1"><SolidColor color="#12000${frameIndex}" alpha="1"/></FillStyle></fills>
      <edges><Edge fillStyle1="1" cubics="!0 0|12 0|12 12|0 12|0 0"/></edges>
    </DOMShape></elements></DOMFrame>`).join('');
  const graphic = `<?xml version="1.0" encoding="UTF-8"?>
<DOMSymbolItem name="MyGraphic" symbolType="graphic" xmlns="http://ns.adobe.com/xfl/2008/">
  <timelines><DOMTimeline name="MyGraphic"><layers><DOMLayer name="Artwork"><frames>${frames}
  </frames></DOMLayer></layers></DOMTimeline></timelines>
</DOMSymbolItem>`;
  const zip = new JSZip();
  zip.file('DOMDocument.xml', scene);
  zip.file('LIBRARY/MyGraphic.xml', graphic);
  return zip.generateAsync({ type: 'uint8array' });
}

async function buildOneFrameGroupedGraphicFla(wrapped = false): Promise<Uint8Array> {
  const scene = `<?xml version="1.0" encoding="UTF-8"?>
<DOMDocument width="32" height="24" xmlns="http://ns.adobe.com/xfl/2008/">
  <timelines><DOMTimeline name="Scene"><layers><DOMLayer name="Parts"><frames>
    <DOMFrame index="0" duration="1"><elements>
      <DOMSymbolInstance libraryItemName="MyGraphic" symbolType="graphic" loop="loop" firstFrame="0">
        <matrix><Matrix a="1" d="1" tx="0" ty="0"/></matrix>
      </DOMSymbolInstance>
      <DOMSymbolInstance libraryItemName="MyGraphic" symbolType="graphic" loop="loop" firstFrame="0">
        <matrix><Matrix a="1" d="1" tx="16" ty="0"/></matrix>
      </DOMSymbolInstance>
    </elements></DOMFrame>
  </frames></DOMLayer></layers></DOMTimeline></timelines>
</DOMDocument>`;
  const graphic = `<?xml version="1.0" encoding="UTF-8"?>
<DOMSymbolItem name="MyGraphic" symbolType="graphic" xmlns="http://ns.adobe.com/xfl/2008/">
  <timelines><DOMTimeline name="MyGraphic"><layers><DOMLayer name="Artwork"><frames>
    <DOMFrame index="0" duration="1"><elements>
      <DOMShape><fills><FillStyle index="1"><SolidColor color="#222222" alpha="1"/></FillStyle></fills>
        <edges><Edge fillStyle1="1" cubics="!28 0|32 0|32 4|28 4|28 0"/></edges>
      </DOMShape>
      <DOMGroup><matrix><Matrix a="0" b="2" c="-2" d="0" tx="20" ty="10"/></matrix><members>
        <DOMShape><matrix><Matrix a="0" b="2" c="-2" d="0" tx="14" ty="14"/></matrix>
          <fills><FillStyle index="1"><SolidColor color="#f03a55" alpha="1"/></FillStyle></fills>
          <edges><Edge fillStyle1="1" cubics="!0 0|12 0|12 12|0 12|0 0"/></edges>
        </DOMShape>
        <DOMShape><matrix><Matrix a="0" b="2" c="-2" d="0" tx="18" ty="2"/></matrix>
          <fills><FillStyle index="1"><SolidColor color="#2555aa" alpha="1"/></FillStyle></fills>
          <edges><Edge fillStyle1="1" cubics="!0 0|8 0|8 8|0 8|0 0"/></edges>
        </DOMShape>
      </members></DOMGroup>
    </elements></DOMFrame>
  </frames></DOMLayer></layers></DOMTimeline></timelines>
</DOMSymbolItem>`;
  const zip = new JSZip();
  zip.file('DOMDocument.xml', scene);
  const under = graphic.match(/<DOMShape>[^]*?<\/DOMShape>/u)?.[0] ?? '';
  zip.file('LIBRARY/MyGraphic.xml', wrapped
    ? graphic.replace('<elements>', '<elements><DOMGroup><members>')
      .replace('</elements>', under.replace('222222', '119933') + '</members></DOMGroup></elements>')
    : graphic);
  return zip.generateAsync({ type: 'uint8array' });
}

async function buildMultiGroupWithSymbolGraphicFla(): Promise<Uint8Array> {
  const scene = `<?xml version="1.0" encoding="UTF-8"?>
<DOMDocument width="32" height="24" xmlns="http://ns.adobe.com/xfl/2008/">
  <timelines><DOMTimeline name="Scene"><layers><DOMLayer name="Parts"><frames>
    <DOMFrame index="0" duration="1"><elements>
      <DOMSymbolInstance libraryItemName="MyGraphic" symbolType="graphic" loop="loop" firstFrame="0">
        <matrix><Matrix a="1" d="1" tx="0" ty="0"/></matrix>
      </DOMSymbolInstance>
      <DOMSymbolInstance libraryItemName="MyGraphic" symbolType="graphic" loop="loop" firstFrame="0">
        <matrix><Matrix a="1" d="1" tx="16" ty="0"/></matrix>
      </DOMSymbolInstance>
    </elements></DOMFrame>
  </frames></DOMLayer></layers></DOMTimeline></timelines>
</DOMDocument>`;
  const shape = (color: string, tx: number) => `<DOMShape>
    <matrix><Matrix a="1" d="1" tx="${tx}" ty="0"/></matrix>
    <fills><FillStyle index="1"><SolidColor color="${color}" alpha="1"/></FillStyle></fills>
    <edges><Edge fillStyle1="1" cubics="!0 0|8 0|8 8|0 8|0 0"/></edges>
  </DOMShape>`;
  const graphic = `<?xml version="1.0" encoding="UTF-8"?>
<DOMSymbolItem name="MyGraphic" symbolType="graphic" xmlns="http://ns.adobe.com/xfl/2008/">
  <timelines><DOMTimeline name="MyGraphic"><layers><DOMLayer name="Artwork"><frames>
    <DOMFrame index="0" duration="1"><elements>
      ${shape('#222222', 0)}
      <DOMGroup><members>${shape('#19a45b', 2)}</members></DOMGroup>
      <DOMSymbolInstance libraryItemName="Backdrop" symbolType="graphic" loop="loop" firstFrame="0">
        <matrix><Matrix a="1" d="1" tx="5" ty="1"/></matrix>
      </DOMSymbolInstance>
      <DOMGroup><members>${shape('#f03a55', 4)}${shape('#2555aa', 12)}</members></DOMGroup>
      ${shape('#e8b72a', 20)}
    </elements></DOMFrame>
  </frames></DOMLayer></layers></DOMTimeline></timelines>
</DOMSymbolItem>`;
  const backdrop = `<?xml version="1.0" encoding="UTF-8"?>
<DOMSymbolItem name="Backdrop" symbolType="graphic" xmlns="http://ns.adobe.com/xfl/2008/">
  <timelines><DOMTimeline name="Backdrop"><layers><DOMLayer name="Artwork"><frames>
    <DOMFrame index="0" duration="1"><elements>${shape('#873bb5', 0)}</elements></DOMFrame>
  </frames></DOMLayer></layers></DOMTimeline></timelines>
</DOMSymbolItem>`;
  const zip = new JSZip();
  zip.file('DOMDocument.xml', scene);
  zip.file('LIBRARY/MyGraphic.xml', graphic);
  zip.file('LIBRARY/Backdrop.xml', backdrop);
  return zip.generateAsync({ type: 'uint8array' });
}

async function fixture(
  withAddresses = true,
  sceneKind: 'parts' | 'visible-text' | 'empty-mask' = 'parts',
  includeSecondScene = false,
  sceneMatrices: readonly FixtureMatrix[] = DEFAULT_SCENE_MATRICES,
  graphicName = 'MyGraphic',
  originalSourceSha256?: string,
  graphicHasParts = false,
  sourceBytesOverride?: Uint8Array,
) {
  const bytes = sourceBytesOverride ?? await buildTwoPartFla(sceneKind, includeSecondScene, sceneMatrices, graphicName, graphicHasParts);
  const prepared = await prepareFlaStaticSnapshotDisplaySource(bytes, 'preview');
  if (!prepared.ok) throw new Error(prepared.message);
  const rawSha256 = createHash('sha256').update(bytes).digest('hex');
  let displaySource = prepared.source;
  if (!withAddresses) {
    const scene = displaySource.sceneTimelines[0];
    if (!scene) throw new Error('Fixture Scene missing');
    const frameContext = {
      ...scene.frameContext,
      layers: scene.frameContext.layers.map((layer) => layer && ({
        ...layer,
        elements: layer.elements.map((element, index) => index === 0
          ? { ...element, sourceAddress: undefined }
          : element),
      })),
    };
    displaySource = {
      ...displaySource,
      sceneTimelines: [{ ...scene, frameContext }, ...displaySource.sceneTimelines.slice(1)],
    };
  }
  const inspectionSession = {
    sessionId: SESSION_ID,
    ir: {
      source: { basename: 'parts.fla', sha256: rawSha256 },
      document: { width: 32, height: 24, frameRate: 12 },
      media: [],
    },
    originalSourceSha256: originalSourceSha256 ?? rawSha256,
    sourceBytes: bytes,
  };
  const registeredSessionIds = new Set([SESSION_ID]);
  const flaImportService = {
    getSession: vi.fn((sessionId: string) => registeredSessionIds.has(sessionId)
      ? { ...inspectionSession, sessionId }
      : null),
  } as unknown as FlaImportService;
  const renderSession = {
    prepareDisplaySourceForPartPreview: vi.fn(async () => ({
      ok: true as const,
      source: displaySource,
      xmlByteLength: 1,
      cacheHit: false,
    })),
  };
  const scene = displaySource.sceneTimelines[0];
  if (!scene) throw new Error('Fixture Scene missing');
  const targetId = stableRenderTargetId(bytes, `scene\u0000timeline\u0000${scene.index}`);
  const graphic = displaySource.graphicSymbols.find((symbol) => symbol.sourceLibraryItemName === graphicName);
  const secondScene = displaySource.sceneTimelines[1];
  return {
    bytes,
    rawSha256,
    displaySource,
    inspectionSession,
    flaImportService,
    registerSession: (sessionId: string) => registeredSessionIds.add(sessionId),
    renderSession,
    targetId,
    graphicTargetId: graphic
      ? stableRenderTargetId(bytes, `graphic-symbol\u0000${graphic.sourceLibraryItemName}\u0000${graphic.userLabel}`)
      : null,
    secondTargetId: secondScene
      ? stableRenderTargetId(bytes, `scene\u0000timeline\u0000${secondScene.index}`)
      : null,
  };
}

function request(
  generation = 1,
  sessionId = SESSION_ID,
  requestId = `90600000-0000-4000-8000-${String(generation).padStart(12, '0')}`,
) {
  return FlaPartPreviewRequestSchema.parse({
    format: 'fla-part-preview',
    version: 1,
    requestId,
    sessionId,
    generation,
    target: {
      renderTargetId: 'fla-render-target-placeholder0000',
      selectedFrameIndex: 0,
    },
  });
}

function rasterizerFor(fixtureData: Awaited<ReturnType<typeof fixture>>) {
  const calls: FlaStaticSnapshotRasterizeInput[] = [];
  const outputs: Uint8Array[] = [];
  const rasterizer: FlaStaticSnapshotRasterizer = {
    async rasterize(input) {
      calls.push(input);
      const pngBytes = makePng(input.width, input.height, calls.length * 31);
      outputs.push(pngBytes);
      return { pngBytes, width: input.width, height: input.height, pixelCount: input.pixelCount };
    },
    cancel: vi.fn(() => true),
    close: vi.fn(),
  };
  const previewService = new FlaPartPreviewService({
    flaImportService: fixtureData.flaImportService,
    renderSession: fixtureData.renderSession as never,
    rasterizer,
    wallTimeMs: 10_000,
  });
  return { calls, outputs, rasterizer, previewService };
}

function projectStateSnapshot(store: EditorProjectStore) {
  const snapshot = store.getSnapshot();
  if (!snapshot) throw new Error('Expected a current EditorProjectStore snapshot');
  const history = store.history.getSnapshot();
  return {
    projectInstanceId: store.getProjectInstanceId(),
    projectId: snapshot.project.id,
    revision: snapshot.revision,
    dirty: snapshot.dirty,
    historyUndoCount: history.undoCount,
    historyRedoCount: history.redoCount,
    characterCount: snapshot.project.characters.length,
    assetCount: snapshot.project.assets.length,
    imageAssetCount: snapshot.project.assets.filter((asset) => asset.kind === 'image').length,
  };
}

function heldPartPreviewStorage(service: FlaPartPreviewService) {
  const heldResults = (service as unknown as {
    heldResultsByPlanId: Map<string, {
      parts: readonly { image: { bytes: Uint8Array } }[] | null;
      partPngBytes: number;
    }>;
  }).heldResultsByPlanId;
  return heldResults.size === 0 ? null : [...heldResults.values()].at(-1) ?? null;
}

function cancelRequest(
  requestId?: string,
  sessionId?: string,
  generation?: number,
) {
  return {
    format: 'fla-part-preview-cancel',
    version: 1,
    ...(requestId ? { requestId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(generation === undefined ? {} : { generation }),
  };
}

describe('F1-02 Main part preview service', () => {
  it('lifts the picked member of a wrapped pose and keeps both sibling stacks in painter order', async () => {
    const data = await fixture(true, 'parts', false, undefined, 'MyGraphic', undefined, false,
      await buildOneFrameGroupedGraphicFla(true));
    const { previewService, rasterizer, calls } = rasterizerFor(data);
    const target = { renderTargetId: data.graphicTargetId!, selectedFrameIndex: 0 };
    expect(await previewService.preview({ ...request(), target })).toMatchObject({
      ok: true, capability: 'WHOLE_IMAGE_ONLY', canPickPart: true,
    });
    const draw = rasterizer.rasterize.bind(rasterizer);
    rasterizer.rasterize = async input => {
      if (input.width !== 1 || input.height !== 1) return draw(input);
      // The chosen pixel lies on the arm behind a transparent area of the top layer.
      return { pngBytes: makePng(1, 1, input.svg.includes('fill="#f03a55"') ? 1 : 0),
        width: 1, height: 1, pixelCount: 1 };
    };
    const result = await previewService.preview({ ...request(2), target, pick: { x: 2, y: 2 } });
    expect(result).toMatchObject({ ok: true, capability: 'EDITABLE_PARTS_READY' });
    if (!result.ok || result.capability !== 'EDITABLE_PARTS_READY') throw Error('Expected editable stacks');
    expect(result.partPreviews.map(part => part.drawOrder)).toEqual([0, 1, 2]);
    expect(new Set(result.partPreviews.map(part => part.occurrenceId)).size).toBe(3);
    const [below, arm, above] = calls.slice(-4);
    expect(below?.svg).toContain('fill="#222222"');
    expect(arm?.svg).toContain('fill="#f03a55"');
    expect(arm?.svg).toContain('fill="#2555aa"');
    expect(arm?.svg).not.toContain('fill="#119933"');
    expect(above?.svg).toContain('fill="#119933"');
    expect(above?.svg).not.toContain('fill="#f03a55"');
    expect(await previewService.preview({ ...request(3), target, pick: { x: 500, y: 0 } }))
      .toMatchObject({ ok: true, capability: 'WHOLE_IMAGE_ONLY', canPickPart: true });
    previewService.close();
  });
  it('retains distinct authored role identities through a held Scene span with changing Graphic poses', async () => {
    const archive = await JSZip.loadAsync(await buildTwoInstanceNestedGraphicFla());
    const xml = await archive.file('DOMDocument.xml')!.async('string');
    archive.file('DOMDocument.xml', xml.replace('duration="1"', 'duration="3"'));
    const data = await fixture(true, 'parts', false, DEFAULT_SCENE_MATRICES, 'MyGraphic', undefined, false,
      await archive.generateAsync({ type: 'uint8array' }));
    const { previewService } = rasterizerFor(data);
    try {
      const inspect = async (frame: number, generation: number) => {
        const result = await previewService.preview({ ...request(generation), target: { renderTargetId: data.targetId, selectedFrameIndex: frame } });
        if (!result.ok || result.capability !== 'EDITABLE_PARTS_READY') throw Error('Expected source-addressed parts');
        const plan = previewService.getPlan(result.planId, SESSION_ID, generation)!;
        return { key: plan.units.map(unit => flaPartSemanticReuseKey(plan, unit)), occurrences: plan.units.map(unit => unit.occurrenceId),
          poses: plan.units.map(unit => unit.sourceFrame.effectiveChildFrameIndex) };
      };
      const first = await inspect(0,1), second = await inspect(1,2);
      expect(first.key.every(Boolean)).toBe(true);
      expect(new Set(first.key).size).toBe(2);
      expect(second.key).toEqual(first.key);
      expect(second.occurrences).not.toEqual(first.occurrences);
      expect(second.poses).not.toEqual(first.poses);
    } finally { previewService.close(); }
  });

  it('keeps a source-addressed plan in Main and reassembles from emitted PNG bytes', async () => {
    const data = await fixture();
    const { calls, outputs, previewService } = rasterizerFor(data);
    const previewRequest = { ...request(1), target: { renderTargetId: data.targetId, selectedFrameIndex: 0 } };

    const response = await previewService.preview(previewRequest);

    expect(response.ok).toBe(true);
    if (!response.ok || response.capability !== 'EDITABLE_PARTS_READY') {
      throw new Error('Expected independently addressable parts');
    }
    expect(response.partPreviews).toHaveLength(2);
    expect(response.partPreviews.map(part => part.pivot)).toEqual([{ x: 3, y: 5 }, { x: 13, y: 7 }]);
    expect(response.metrics.sourcePreparationCountForRequest).toBe(1);
    expect(response.metrics.rasterCount).toBe(4);
    expect(calls).toHaveLength(4); // native, two parts, reassembly
    const reassembly = calls.at(-1)?.svg ?? '';
    expect(reassembly.match(/<image /gu)).toHaveLength(2);
    for (const emittedPartPng of outputs.slice(1, 3)) {
      const encoded = Buffer.from(emittedPartPng).toString('base64');
      expect(reassembly).toContain(`href="data:image/png;base64,${encoded}"`);
    }
    const plan = previewService.getPlan(response.planId, SESSION_ID, 1);
    expect(plan?.capability).toBe('EDITABLE_PARTS_READY');
    expect(plan?.units.map((unit) => unit.sourceSymbolId)).toEqual(['MyGraphic', 'MyGraphic']);
    expect(new Set(plan?.units.map((unit) => unit.occurrenceId)).size).toBe(2);
    expect(plan?.units.every((unit) => unit.sourceAddress && unit.occurrencePath.length > 0)).toBe(true);
    // The renderer response carries only an opaque plan id and PNGs.
    expect(response).not.toHaveProperty('plan');
    previewService.close();
  });

  it('prepares editable Parts for the source-bound, visible Scene Graphic root', async () => {
    const data = await fixture(
      true,
      'parts',
      false,
      DEFAULT_SCENE_MATRICES,
      'Independent Graphic',
      '0'.repeat(64),
      true,
    );
    const { previewService } = rasterizerFor(data);
    if (!data.graphicTargetId) throw new Error('Expected the approved Graphic fixture target');

    const response = await previewService.preview({
      ...request(1),
      target: { renderTargetId: data.graphicTargetId, selectedFrameIndex: 0 },
    });

    if (!response.ok) throw new Error(`Approved Graphic preview failed: ${response.error.code}: ${response.error.message}`);
    if (response.status !== 'PREVIEW_READY' || response.capability !== 'EDITABLE_PARTS_READY') {
      throw new Error('Expected an editable Part plan for the approved Graphic root');
    }
    const plan = previewService.getPlan(response.planId, SESSION_ID, 1);
    expect(plan?.target).toMatchObject({
      renderTargetId: data.graphicTargetId,
      kind: 'graphic-symbol',
      sceneIndex: null,
      sourceLibraryItemName: 'Independent Graphic',
      selectedFrameIndex: 0,
      frameSelectionBasis: 'approved Graphic root frame selected through Main prepared source',
    });
    expect(plan?.stage.coordinateSpace).toBe('root-graphic-local-pixels');
    expect(plan?.units.length).toBeGreaterThanOrEqual(2);
    expect(plan?.units.every((unit) => unit.stageMapping.coordinateSpace === 'root-graphic-local-pixels')).toBe(true);
    previewService.close();
  });

  it.each([undefined, { x: -5.12348, y: 0.6707, width: 9.70012, height: 8.09988 }])(
    'uses the original viewport for Parts and refetch with measured text bounds %j', async (measured) => {
      const data = await fixture(true, 'parts', false, DEFAULT_SCENE_MATRICES, 'Independent Graphic', undefined, true);
      const { calls, previewService, rasterizer } = rasterizerFor(data);
      if (measured) {
        const rasterize = rasterizer.rasterize.bind(rasterizer);
        vi.spyOn(rasterizer, 'rasterize').mockImplementationOnce(async input => ({
          ...await rasterize(input), sourceViewport: measured,
        }));
      }
      const response = await previewService.preview({
        ...request(1),
        target: { renderTargetId: data.graphicTargetId!, selectedFrameIndex: 0 },
      });
      if (!response.ok || response.status !== 'PREVIEW_READY' || response.capability !== 'EDITABLE_PARTS_READY') {
        throw new Error('Expected an editable Graphic with two isolated shapes');
      }
      const native = calls[0]!;
      const viewport = measured ? '-5.123 0.671 9.7 8.1'
        : /viewBox="([^"]+)"/u.exec(native.svg)![1]!;
      const [x, y, width, height] = viewport.split(' ').map(Number) as [number, number, number, number];
      expect(native.width / width).not.toBeCloseTo(native.height / height);
      const isolated = calls.slice(1, -1);
      expect(isolated).toHaveLength(2);
      const unit = previewService.getPlan(response.planId, SESSION_ID, 1)!.units[0]!;
      const beforeRefetch = calls.length;
      const refetch = await previewService.refetchPart({
        format: 'fla-part-refetch', version: 1, requestId: randomUUID(), sessionId: SESSION_ID,
        planId: response.planId, unitId: unit.unitId, generation: 2,
      });
      expect(refetch.ok).toBe(true);
      expect(calls.length - beforeRefetch).toBe(2);
      for (const part of [...isolated, calls[beforeRefetch]!]) {
        expect(part.svg).toContain(`viewBox="${viewport}"`);
        expect([part.width, part.height]).toEqual([native.width, native.height]);
      }
      const transform = unit.worldTransform;
      const center = projectAffinePoint(transform, { x: x + width / 2, y: y + height / 2 });
      expect(center.x).toBeCloseTo(native.width / 2);
      expect(center.y).toBeCloseTo(native.height / 2);
      expect(transform.a).toBeCloseTo(transform.d);
      const topLeft = projectAffinePoint(transform, { x, y });
      expect(Math.min(topLeft.x, topLeft.y)).toBeCloseTo(0);
      expect(transform.a).toBeGreaterThan(0);
      previewService.close();
    },
  );

  it('retains the native image for explicit whole-image creation only on a standalone Graphic preview', async () => {
    const data = await fixture();
    const { previewService, outputs } = rasterizerFor(data);
    if (!data.graphicTargetId) throw new Error('Expected a Graphic fixture target');
    const response = await previewService.preview({
      ...request(),
      target: { renderTargetId: data.graphicTargetId, selectedFrameIndex: 0 },
    });
    expect(response).toMatchObject({ ok: true, capability: 'WHOLE_IMAGE_ONLY', canCreateWholeImageCharacter: true });
    if (!response.ok || response.capability !== 'WHOLE_IMAGE_ONLY') throw new Error('Expected a whole-image preview');
    const batch = previewService.getPreparedBatch(response.planId, SESSION_ID, 1);
    expect(batch?.parts).toEqual([]);
    expect(batch?.wholeImage?.bytes).toEqual(outputs[0]);
    previewService.close();
  });

  it.each([
    { graphicName: '修仙男-cilisucai.com1/修仙男-cilisucai.com2', originalSourceSha256: R05_SOURCE_SHA256, sceneKind: 'visible-text', selectedFrameIndex: 0 },
    { graphicName: '修仙男-cilisucai.com1/修仙男-cilisucai.com2', originalSourceSha256: R05_SOURCE_SHA256, sceneKind: 'parts', selectedFrameIndex: 1 },
  ] as const)(
    'rejects an unproven Graphic Part plan for $graphicName',
    async ({ graphicName, originalSourceSha256, sceneKind, selectedFrameIndex }) => {
      const data = await fixture(
        true,
        sceneKind,
        false,
        DEFAULT_SCENE_MATRICES,
        graphicName,
        originalSourceSha256,
        true,
      );
      const { previewService } = rasterizerFor(data);
      if (!data.graphicTargetId) throw new Error('Expected a Graphic fixture target');

      const response = await previewService.preview({
        ...request(1),
        target: { renderTargetId: data.graphicTargetId, selectedFrameIndex },
      });

      expect(response.ok).toBe(false);
      if (response.ok) throw new Error('Expected unsafe Graphic root rejection');
      expect(response.error.code).toBe('TARGET_NOT_FOUND');
      expect(previewService.getPlan('any-plan-id', SESSION_ID, 1)).toBeNull();
      expect(heldPartPreviewStorage(previewService)).toBeNull();
      previewService.close();
    },
  );

  it('retains editable nested poses throughout an ordinary looping walk with one held parent frame', async () => {
    const archive = await JSZip.loadAsync(await buildTwoInstanceNestedGraphicFla());
    const inner = await archive.file('LIBRARY/MyGraphic.xml')!.async('string');
    // The last foot pose uses the same art as the first one. It must
    // still be separately addressable without another copy of the SVG.
    archive.file('LIBRARY/Foot.xml', inner.replaceAll('MyGraphic', 'Foot').replace('#120008', '#120000'));
    archive.file('LIBRARY/MyGraphic.xml', inner.replace(/<frames>[\s\S]*?<\/frames>/u,
      '<frames><DOMFrame index="0" duration="9"><elements>' +
      '<DOMSymbolInstance libraryItemName="Foot" symbolType="graphic" loop="loop" firstFrame="0"/>' +
      '</elements></DOMFrame></frames>'));
    const bytes = await archive.generateAsync({ type: 'uint8array' });
    const data = await fixture(true, 'parts', false, DEFAULT_SCENE_MATRICES, 'MyGraphic', undefined, false, bytes);
    const { previewService } = rasterizerFor(data);
    try {
      const response = await previewService.preview({ ...request(1), purpose: 'graphic-instance',
        target: { renderTargetId: data.targetId, selectedFrameIndex: 0 } });
      if (!response.ok || response.capability !== 'GRAPHIC_INSTANCES_READY') throw new Error('Expected walk');
      const built = await previewService.buildGraphicDefinitionFrameBatch({
        sessionId: SESSION_ID, planId: response.planId, generation: 1, poseIdentity: response.poseIdentity,
        unitId: response.partPreviews[0]!.unitId,
      });
      if (!built.ok) throw new Error(built.message);
      expect(built.batch.frames).toHaveLength(9);
      const structure = built.batch.structure!;
      expect(structure.frames).toHaveLength(9);
      const poses = structure.frames.map(frame => {
        const node = frame.layers[0]!.nodes[0]!;
        if (node.type !== 'symbol' || !node.nestedDefinitionId) throw new Error('Missing editable foot');
        expect(structure.symbolDefinitions?.[node.nestedDefinitionId]?.children).toHaveLength(1);
        return node.nestedDefinitionId;
      });
      expect(new Set(poses).size).toBe(9);
      expect(new Set(built.batch.fallbacks?.map(item => item.sha256)).size).toBe(8);
    } finally { previewService.close(); }
  });

  it('uses each explicit nested Graphic firstFrame in native, isolated, and PartPlan output', async () => {
    const sourceBytes = await buildTwoInstanceNestedGraphicFla();
    const data = await fixture(true, 'parts', false, DEFAULT_SCENE_MATRICES, 'MyGraphic', undefined, false, sourceBytes);
    const { calls, previewService } = rasterizerFor(data);
    const previewRequest = { ...request(1), target: { renderTargetId: data.targetId, selectedFrameIndex: 0 } };

    const response = await previewService.preview(previewRequest);

    expect(response.ok).toBe(true);
    if (!response.ok || response.capability !== 'EDITABLE_PARTS_READY') {
      throw new Error('Expected two independently addressable nested Graphic instances');
    }
    expect(response.partPreviews).toHaveLength(2);
    const plan = previewService.getPlan(response.planId, SESSION_ID, 1);
    expect(response.partPreviews.map((part) => ({
      unitId: part.unitId,
      occurrenceId: part.occurrenceId,
      sourceKind: part.sourceKind,
      sourceSymbolId: part.sourceSymbolId,
      sourceAddress: part.sourceAddress,
      adapterIdentity: part.adapterIdentity,
      sourceDefinitionFrameCount: part.sourceDefinitionFrameCount,
      layerName: part.layerName,
    }))).toEqual(plan?.units.map((unit) => ({
      unitId: unit.unitId,
      occurrenceId: unit.occurrenceId,
      sourceKind: unit.sourceKind,
      sourceSymbolId: unit.sourceSymbolId,
      sourceAddress: unit.sourceAddress,
      adapterIdentity: unit.adapterIdentity,
      sourceDefinitionFrameCount: unit.sourceDefinitionFrameCount,
      layerName: unit.layer.name,
    })));
    expect(new Set(response.partPreviews.map((part) => part.sourceAddress)).size).toBe(2);
    expect(plan?.units.map((unit) => unit.selectedEffectiveChildFrameIndex)).toEqual([0, 8]);
    expect(plan?.units.map((unit) => unit.sourceFrame.effectiveChildFrameIndex)).toEqual([0, 8]);
    expect(response.poseIdentity).toBe(plan?.poseIdentity);

    expect(calls).toHaveLength(4); // native, two isolated parts, reassembly
    expect(calls[0]?.svg).toContain('fill="#120000"');
    expect(calls[0]?.svg).toContain('fill="#120008"');
    expect(calls[1]?.svg).toContain('fill="#120000"');
    expect(calls[1]?.svg).not.toContain('fill="#120008"');
    expect(calls[2]?.svg).toContain('fill="#120008"');
    expect(calls[2]?.svg).not.toContain('fill="#120000"');
    expect(calls[3]?.svg.match(/<image /gu)).toHaveLength(2);
    previewService.close();
  });

  it('admits a fresh one-frame Graphic through batch, commit, root scope and toolbar, and upgrades its legacy occurrence on reimport (#1092 A)', async () => {
    const archive = await JSZip.loadAsync(await buildOneFrameGroupedGraphicFla());
    const documentXml = await archive.file('DOMDocument.xml')!.async('string');
    // Keep the imported instance within the editor's supported placement scale.
    archive.file('DOMDocument.xml', documentXml
      .replace('width="32" height="24"', 'width="320" height="240"')
      .replace(/<DOMSymbolInstance[^>]*>\s*<matrix><Matrix a="1" d="1" tx="16" ty="0"\/><\/matrix>\s*<\/DOMSymbolInstance>/u, ''));
    const sourceBytes = await archive.generateAsync({ type: 'uint8array' });
    const data = await fixture(true, 'parts', false, DEFAULT_SCENE_MATRICES, 'MyGraphic', undefined, false, sourceBytes);
    const { previewService } = rasterizerFor(data);
    const parent = await mkdtemp(path.join(os.tmpdir(), 'panda-issue1092-single-'));
    const projectRoot = path.join(parent, 'single.pandastage');
    try {
      const targetRequest = { renderTargetId: data.targetId, selectedFrameIndex: 0 };
      const parts = await previewService.preview({ ...request(1), target: targetRequest });
      expect(parts).toMatchObject({ ok: true, capability: 'WHOLE_IMAGE_ONLY', partPreviews: [] });
      const response = await previewService.preview({ ...request(2), purpose: 'graphic-instance', target: targetRequest });
      if (!response.ok || response.capability !== 'GRAPHIC_INSTANCES_READY') throw new Error('Expected fresh Graphic preview');
      expect(response.partPreviews).toHaveLength(1);
      expect(response.reassembledPreview).toBeNull();
      expect(previewService.getPreparedBatch(response.planId, SESSION_ID, 2)).toBeNull();
      const unit = previewService.getPlan(response.planId, SESSION_ID, 2)!.units[0]!;
      expect(unit.sourceDefinitionFrameCount).toBe(1);
      const plan = { sessionId: SESSION_ID, planId: response.planId, generation: 2, poseIdentity: response.poseIdentity, unitId: unit.unitId };
      const built = await previewService.buildGraphicDefinitionFrameBatch(plan);
      if (!built.ok) throw new Error(built.message);
      expect(built.batch.frames).toHaveLength(1);
      expect(built.batch.structure?.frames).toHaveLength(1);
      expect(built.batch.fallbacks).toHaveLength(3);
      const colors = ['#222222', '#f03a55', '#2555aa'];
      for (const fallback of built.batch.fallbacks!) {
        expect(colors.filter((color) => fallback.svg.includes(color))).toHaveLength(1);
      }
      expect(colors.every((color) => built.batch.frames[0]!.svg.includes(color))).toBe(true);

      const current = { project: undefined as unknown as Project, revision: 0, openInstanceId: 1 };
      const projectService = new ProjectService({ onProjectSaved: (_root, project, revision) => {
        current.project = project;
        if (revision !== undefined) current.revision = revision;
      } });
      const created = await projectService.create(projectRoot, { name: 'Fresh single-frame Graphic' });
      const shotId = randomUUID();
      const project = ProjectSchema.parse({ ...created.project, shots: [{
        id: shotId, name: 'Shot', durationMs: 5000,
        defaultSubtitleStyleId: created.project.subtitleStyles[0]!.id,
        dialogues: [], audioClips: [], timelineEvents: [], layers: [], backgroundLayerId: null,
      }] });
      await projectService.save(projectRoot, project, 0);
      const commit = new FlaGraphicInstanceCommitService({ projectService, partPreviewService: previewService, getCurrentProjectSnapshot: () => current });
      const commitRequest = (baseRevision: number) => ({
        format: 'fla-graphic-instance-commit', version: 1, requestId: randomUUID(),
        projectRoot, projectId: current.project.id, baseRevision, openInstanceId: 1,
        shotId, startTimeMs: 0, plan,
      });
      const imported = await commit.commit(commitRequest(0));
      if (!imported.ok) throw new Error(imported.error.message);
      const targetFor = (saved: Project) => resolveFlaGraphicEditTarget({
        project: saved, projectRoot, projectInstanceId: 1,
        shot: saved.shots[0]!, layerId: imported.layerId,
      });
      const reopened = await projectService.open(projectRoot);
      const target = targetFor(reopened.project);
      expect(target?.animation.kind).toBe('fla-graphic');
      expect(target?.animation.frames).toHaveLength(1);
      expect(getFlaGraphicScopeNodes(target!.frame, [], target!.animation.structure).length).toBeGreaterThan(0);
      expect(renderToStaticMarkup(createElement(CanvasToolbar, {
        mode: 'fit', point: null, transform: calculateViewportTransform({ width: 1200, height: 700 }, 'fit'),
        flaGraphicEditAvailable: Boolean(target),
      }))).toContain('编辑元件');
      const opaqueShapes = reconstructFlaGraphicStructure(target!.animation.structure!).filter(({ node }) => node.type === 'opaque');
      expect(opaqueShapes).toHaveLength(3);
      for (const { node } of opaqueShapes) {
        if (node.type !== 'opaque') throw new Error('Expected opaque Shape');
        expect(node.fallbackScope).toBe('subtree');
        expect(node.fallbackAssetId).not.toBe(target!.animation.frames[0]!.assetId);
        const asset = reopened.project.assets.find((item) => item.id === node.fallbackAssetId)!;
        const svg = await readFile(path.join(projectRoot, asset.relativePath), 'utf8');
        expect(colors.filter((color) => svg.includes(color))).toHaveLength(1);
        const references = scanAssetReferences(reopened.project, asset.id);
        expect(references.some((reference) => reference.kind === 'animation-structure')).toBe(true);
        expect(references.every((reference) => AssetReferenceSchema.safeParse(reference).success)).toBe(true);
        expect(selectAssetLibraryEntries(reopened.project, 'all').some((entry) => entry.asset.id === asset.id)).toBe(false);
        const canvasImages = new AssetCanvasImageService({ getCurrentProjectSnapshot: () => ({ project: reopened.project }) });
        expect((await canvasImages.read({ projectRoot, assetId: asset.id, sha256: asset.sha256 })).ok).toBe(true);
      }
      const unbound = structuredClone(reopened.project);
      const unboundDefinition = unbound.animations[0]!;
      if ('kind' in unboundDefinition && unboundDefinition.kind === 'fla-graphic') delete unboundDefinition.structure;
      const unboundImages = new AssetCanvasImageService({ getCurrentProjectSnapshot: () => ({ project: unbound }) });
      const unboundAsset = unbound.assets.find((asset) => asset.kind === 'image' && asset.mimeType === 'image/svg+xml' && !asset.flaGraphicFrame)!;
      expect((await unboundImages.read({ projectRoot, assetId: unboundAsset.id, sha256: unboundAsset.sha256 })).ok).toBe(false);
      const visual = evaluateFlaGraphicVisual({ definition: target!.animation, frameOrdinal: 0, mode: 'definition' })!;
      expect(visual.resourceAssetIds).not.toContain(target!.animation.frames[0]!.assetId);
      const ready = new Set(visual.resourceAssetIds);
      const canvasModel = buildEditorTemporalCanvasModel({
        project: reopened.project, shot: reopened.project.shots[0]!, currentTimeMs: 0,
        readyAssetIds: ready, previousVisuals: new Map(),
        readyAssetSourceKeys: new Map(reopened.project.assets.filter((asset) => ready.has(asset.id)).map((asset) => [asset.id, asset.sha256!])),
      });
      expect(canvasModel.targetReadyLayerIds.has(imported.layerId!)).toBe(true);
      // Tight isolated artwork can have a non-zero SVG origin (including its
      // renderer-owned antialias margin); preserve that origin in local space.
      const firstShape = visual.layers![0]!.nodes[0]!;
      if (firstShape.source.type !== 'opaque') throw new Error('Expected Shape');
      expect(firstShape.source.fallbackViewBox!.x).not.toBe(0);
      expect(firstShape.localTransform.tx).toBe(firstShape.source.fallbackViewBox!.x);

      // Existing reimport upgrades the same Definition/Layer; no single-frame
      // exception button, extra migration or project-wide scan is needed.
      const legacy = structuredClone(imported.project);
      const definition = legacy.animations.find((item) => item.id === imported.animationId)!;
      if (!('kind' in definition) || definition.kind !== 'fla-graphic') throw new Error('Expected Graphic');
      delete definition.structure;
      await projectService.save(projectRoot, legacy, 2);
      expect(targetFor(legacy)).toBeNull();
      const buildBatch = previewService.buildGraphicDefinitionFrameBatch.bind(previewService);
      vi.spyOn(previewService, 'buildGraphicDefinitionFrameBatch').mockImplementationOnce(async (identity) => {
        const result = await buildBatch(identity);
        if (!result.ok) return result;
        return { ...result, batch: { ...result.batch, frames: result.batch.frames.map((frame) => {
          const svg = frame.svg.replace('<svg ', '<svg  ');
          return { ...frame, svg, sha256: createHash('sha256').update(svg).digest('hex'), byteLength: Buffer.byteLength(svg) };
        }) } };
      });
      const upgraded = await commit.commit(commitRequest(2));
      if (!upgraded.ok) throw new Error(upgraded.error.message);
      expect(upgraded.animationId).toBe(imported.animationId);
      expect(upgraded.layerId).toBe(imported.layerId);
      expect(upgraded.project.shots[0]!.layers).toHaveLength(1);
      expect(targetFor((await projectService.open(projectRoot)).project)).not.toBeNull();

      // Upgrade the real legacy frame-crop representation without replacing
      // user-authored shared transforms, timelines, or instance-local edits.
      const oldCropProject = structuredClone(upgraded.project);
      const oldDefinition = oldCropProject.animations[0]!;
      if (!('kind' in oldDefinition) || oldDefinition.kind !== 'fla-graphic') throw new Error('Expected Graphic');
      for (const { node } of reconstructFlaGraphicStructure(oldDefinition.structure!)) {
        if (node.type !== 'opaque') continue;
        node.fallbackScope = 'frame-crop';
        node.fallbackAssetId = oldDefinition.frames[0]!.assetId;
        node.fallbackViewBox = { x: 12, y: 17, width: 20, height: 20 };
      }
      const group = oldDefinition.structure!.frames[0]!.layers[0]!.nodes.find((node) => node.type === 'group')!;
      group.localTransform = { ...group.localTransform, tx: 27 };
      const timeline = { tracks: [{ trackId: `addr:${group.sourceAddress}`, keyframes: [{ timeMs: 0, easing: 'linear' as const,
        transform: { tx: 27, ty: 10, rotationDeg: 90, scaleX: 2, scaleY: 2 },
      }] }] };
      oldDefinition.structure!.timeline = timeline;
      const overrides = { '0': { [JSON.stringify([group.id])]: { a: 1, b: 0, c: 0, d: 1, tx: 70, ty: -20 } } };
      oldCropProject.shots[0]!.layers[0]!.flaGraphicInstanceTransformOverrides = overrides;
      await projectService.save(projectRoot, oldCropProject, 4);
      const refreshed = await commit.commit(commitRequest(4));
      if (!refreshed.ok) throw new Error(refreshed.error.message);
      expect(refreshed.animationId).toBe(imported.animationId);
      expect(refreshed.layerId).toBe(imported.layerId);
      expect(refreshed.project.assets).toHaveLength(oldCropProject.assets.length);
      const refreshedTarget = targetFor((await projectService.open(projectRoot)).project)!;
      expect(refreshedTarget.animation.structure?.timeline).toEqual(timeline);
      expect(refreshedTarget.frame.layers[0]!.nodes.find((node) => node.id === group.id)?.localTransform.tx).toBe(27);
      expect(refreshedTarget.layer.flaGraphicInstanceTransformOverrides).toEqual(overrides);
      expect(reconstructFlaGraphicStructure(refreshedTarget.animation.structure!).filter(({ node }) => node.type === 'opaque').every(({ node }) => node.type === 'opaque' && node.fallbackScope === 'subtree' && node.fallbackAssetId !== oldDefinition.frames[0]!.assetId)).toBe(true);

      const editingProject = structuredClone(refreshed.project);
      const instance = editingProject.shots[0]!.layers[0]!;
      delete instance.flaGraphicInstanceTransformOverrides;
      const sibling = { ...structuredClone(instance), id: randomUUID() };
      editingProject.shots[0]!.layers.push(sibling);
      const editor = new EditorProjectStore();
      const layerStore = new LayerStore(editor, { getCurrentShotId: () => shotId }, new LayerService());
      editor.open(projectRoot, editingProject);
      const groupPath = [group.id];
      const moved = { ...group.localTransform, tx: group.localTransform.tx + 11 };
      const overridesFor = () => editor.getSnapshot()!.project.shots[0]!.layers[0]!.flaGraphicInstanceTransformOverrides;
      layerStore.updateFlaGraphicInstanceTransform(imported.layerId!, 0, groupPath, moved);
      expect(overridesFor()).toEqual({ '0': { [JSON.stringify(groupPath)]: moved } });
      expect(editor.undo()).toBe(true);
      expect(overridesFor()).toBeUndefined();
      expect(editor.redo()).toBe(true);
      expect(overridesFor()?.['0']?.[JSON.stringify(groupPath)]).toEqual(moved);
      expect(editor.getSnapshot()!.project.shots[0]!.layers[1]).toEqual(sibling);
      await projectService.save(projectRoot, editor.getSnapshot()!.project, current.revision + 1);
      const editedReopened = (await projectService.open(projectRoot)).project;
      expect(editedReopened.shots[0]!.layers[0]!.flaGraphicInstanceTransformOverrides).toEqual(overridesFor());
      expect(editedReopened.shots[0]!.layers[1]!.flaGraphicInstanceTransformOverrides).toBeUndefined();
      expect(editedReopened.animations).toEqual(refreshed.project.animations);
      const editOptions = { definition: refreshedTarget.animation, frameOrdinal: 0, mode: 'instance' as const };
      const originalNodes = evaluateFlaGraphicVisual(editOptions)!.layers![0]!.nodes;
      const movedNodes = evaluateFlaGraphicVisual({
        ...editOptions,
        instanceTransformOverrides: editedReopened.shots[0]!.layers[0]!.flaGraphicInstanceTransformOverrides,
      })!.layers![0]!.nodes;
      const editedIndex = originalNodes.findIndex((node) => node.source.id === group.id);
      expect(editedIndex).toBeGreaterThanOrEqual(0);
      expect(movedNodes.map((node) => node.source.id)).toEqual(originalNodes.map((node) => node.source.id));
      expect(movedNodes[editedIndex]!.worldTransform.tx).toBe(moved.tx);
      expect(movedNodes.filter((_, index) => index !== editedIndex))
        .toEqual(originalNodes.filter((_, index) => index !== editedIndex));
    } finally {
      previewService.close();
      await rm(parent, { recursive: true, force: true });
    }
  });


  it('imports differently colored occurrences of one uncolored editable Definition', async () => {
    const cases = [
      { x: 0, attributes: '', effect: undefined },
      { x: 10, attributes: 'alphaMultiplier="0.5"', effect: { opacity: 0.5 } },
      { x: 20, attributes: 'tintMultiplier="0.5" tintColor="#8040c0"',
        effect: { rgbTransform: { multiplier: 0.5, offset: 0, channelOffsets: [64, 32, 96] } } },
      { x: 30, attributes: 'brightness="0.4"', effect: { rgbTransform: { multiplier: 0.6, offset: 102 } } },
      { x: 40, attributes: 'brightness="-0.4"', effect: { rgbTransform: { multiplier: 0.6, offset: 0 } } },
    ];
    const matrices = cases.map(({ x }) => ({ ...DEFAULT_SCENE_MATRICES[0]!, tx: x }));
    const archive = await JSZip.loadAsync(await buildTwoPartFla('parts', false, matrices));
    const xml = await archive.file('DOMDocument.xml')!.async('string');
    let instanceIndex = 0;
    archive.file('DOMDocument.xml', xml.replace('width="32" height="24"', 'width="320" height="240"').replaceAll('</DOMSymbolInstance>', (end) => {
      const { attributes } = cases[instanceIndex++]!;
      return (attributes ? `<color><Color ${attributes}/></color>` : '') + end;
    }));
    const bytes = await archive.generateAsync({ type: 'uint8array' });
    const data = await fixture(true, 'parts', false, matrices, 'MyGraphic', undefined, false, bytes);
    const { calls, previewService } = rasterizerFor(data);
    const parent = await mkdtemp(path.join(os.tmpdir(), 'panda-issue1291-'));
    try {
      const response = await previewService.preview({
        ...request(1), purpose: 'graphic-instance',
        target: { renderTargetId: data.targetId, selectedFrameIndex: 0 },
      });
      if (!response.ok || response.capability !== 'GRAPHIC_INSTANCES_READY') {
        throw new Error(response.ok ? response.capability : response.error.message);
      }
      const held = previewService.getPlan(response.planId, SESSION_ID, 1)!;
      expect(held.units).toHaveLength(cases.length);
      expect(calls[0]!.svg).toContain('opacity="0.5"');
      expect(calls.slice(1).filter(({ svg }) => svg.includes('<feColorMatrix'))).toHaveLength(3);

      const root = path.join(parent, 'color.pandastage');
      let current: Project;
      let revision = 0;
      const projectService = new ProjectService({ onProjectSaved: (_root, project, savedRevision) => {
        current = project;
        revision = savedRevision ?? 0;
      } });
      const created = await projectService.create(root, { name: 'Occurrence colors' });
      const shotId = randomUUID();
      await projectService.save(root, ProjectSchema.parse({ ...created.project, shots: [{
        id: shotId, name: 'Shot', durationMs: 5000, defaultSubtitleStyleId: created.project.subtitleStyles[0]!.id,
        dialogues: [], audioClips: [], timelineEvents: [], layers: [], backgroundLayerId: null,
      }] }), 0);
      const commit = new FlaGraphicInstanceCommitService({
        projectService, partPreviewService: previewService,
        getCurrentProjectSnapshot: () => ({ project: current, revision, openInstanceId: 1 }),
      });
      const importUnit = (unitId: string) => commit.commit({
        format: 'fla-graphic-instance-commit', version: 1, requestId: randomUUID(),
        projectRoot: root, projectId: created.project.id, baseRevision: revision, openInstanceId: 1,
        shotId, startTimeMs: 0,
        plan: { sessionId: SESSION_ID, planId: response.planId, generation: 1,
          poseIdentity: response.poseIdentity, unitId },
      });
      const importedLayers = new Map<string, (typeof cases)[number]>();
      for (const unit of held.units) {
        const matching = cases.find(({ x }) => x === unit.worldTransform.tx)!;
        const imported = await importUnit(unit.unitId);
        if (!imported.ok || !imported.layerId) throw new Error(imported.ok ? 'No layer' : imported.error.message);
        importedLayers.set(imported.layerId, matching);
      }
      const reopened = (await projectService.open(root)).project;
      expect(reopened.animations).toHaveLength(1);
      const definition = reopened.animations[0]!;
      if (!('kind' in definition) || definition.kind !== 'fla-graphic') throw new Error('Expected Graphic definition');
      expect(definition.structure).toBeDefined();
      expect(evaluateFlaGraphicVisual({ definition, frameOrdinal: 0, mode: 'definition' })?.instanceColor).toBeUndefined();
      const shot = reopened.shots[0]!;
      const evaluated = evaluateShotAtTime(shot, 0, reopened);
      for (const layer of evaluated.layers) {
        const effect = importedLayers.get(layer.id)!.effect;
        expect(resolveLayerVisualParts(reopened, shot, layer).flaGraphic?.instanceColor).toEqual(effect);
      }

      // A v41 project saved before occurrence colors existed can recover them on reimport.
      const legacy = structuredClone(reopened);
      for (const { source } of legacy.shots[0]!.layers) {
        if (source.kind === 'animation' && source.flaOccurrence) delete source.flaOccurrence.instanceColor;
      }
      const legacyDefinition = legacy.animations[0]!;
      if (!('kind' in legacyDefinition) || legacyDefinition.kind !== 'fla-graphic') throw new Error('Expected Graphic definition');
      const editedNode = legacyDefinition.structure!.frames[0]!.layers[0]!.nodes[0]!;
      editedNode.localTransform = { ...editedNode.localTransform, tx: editedNode.localTransform.tx + 9 };
      const legacyProject = ProjectSchema.parse(legacy);
      await projectService.save(root, legacyProject, revision + 1);
      const alphaUnit = held.units.find((unit) => unit.worldTransform.tx === 10)!;
      const alphaLayer = legacyProject.shots[0]!.layers.find((layer) =>
        layer.source.kind === 'animation' && layer.source.flaOccurrence?.occurrenceId === alphaUnit.occurrenceId)!;
      const restored = await importUnit(alphaUnit.unitId);
      expect(restored).toMatchObject({ ok: true, layerId: alphaLayer.id, animationId: definition.id });
      const restoredProject = (await projectService.open(root)).project;
      const restoredLayer = restoredProject.shots[0]!.layers.find((layer) => layer.id === alphaLayer.id)!;
      expect(restoredLayer).toMatchObject({ ...alphaLayer, source: { flaOccurrence: { instanceColor: cases[1]!.effect } } });
      expect(restoredProject.shots[0]!.layers).toHaveLength(cases.length);
      expect(restoredProject.animations).toEqual(legacyProject.animations);
      expect(restoredProject.assets).toEqual(legacyProject.assets);

      const editInput = { definition, frameOrdinal: 0, draftMatrices: {},
        instanceColor: { opacity: 0.5 } };
      expect(evaluateFlaGraphicProjectionVisual({ ...editInput, editMode: 'instance' })?.instanceColor)
        .toEqual(editInput.instanceColor);
      expect(evaluateFlaGraphicProjectionVisual({ ...editInput, editMode: 'definition' })?.instanceColor)
        .toBeUndefined();

      // Hidden Export receives only the assets frozen into its export snapshot.
      const exportUrls = Object.fromEntries(collectExportPreparationMedia(reopened)
        .map(({ asset }) => [asset.id, 'export-asset:' + asset.id]));
      expect(exportUrls[definition.frames[0]!.assetId ?? '']).toBeUndefined();
      const exportStage = buildStageRenderModel(reopened, evaluated, exportUrls);
      for (const layer of exportStage.layers) {
        expect(layer.visual?.flaGraphic?.instanceColor).toEqual(importedLayers.get(layer.id)!.effect);
      }
    } finally {
      previewService.close();
      await rm(parent, { recursive: true, force: true });
    }
  });

  it.each(['missing-loop', 'unrelated-mask', 'dependent-mask'] as const)(
    'handles a single source-addressed Graphic with %s',
    async (scenario) => {
      const archive = await JSZip.loadAsync(await buildTwoPartFla('parts', false, DEFAULT_SCENE_MATRICES.slice(0, 1)));
      let documentXml = (await archive.file('DOMDocument.xml')!.async('string'))
        .replace('width="32" height="24"', 'width="320" height="240"');
      if (scenario === 'missing-loop') {
        documentXml = documentXml.replace(' loop="loop" firstFrame="0"', ' firstFrame="1"');
        const graphicXml = await archive.file('LIBRARY/MyGraphic.xml')!.async('string');
        archive.file('LIBRARY/MyGraphic.xml', graphicXml.replace('duration="1"', 'duration="2"'));
      } else {
        const shape = (color: string) => `<DOMShape>
          <fills><FillStyle index="1"><SolidColor color="${color}" alpha="1"/></FillStyle></fills>
          <edges><Edge fillStyle1="1" cubics="!0 0|12 0|12 12|0 12|0 0"/></edges>
        </DOMShape>`;
        const layer = (attrs: string, artwork: string) => `<DOMLayer ${attrs}><frames>
          <DOMFrame index="0" duration="1"><elements>${artwork}</elements></DOMFrame>
        </frames></DOMLayer>`;
        const program = layer('name="Mask" layerType="mask"', shape('#111111')) +
          layer('name="Masked artwork" parentLayerIndex="0"', shape('#2468ab'));
        documentXml = documentXml.replace('<layers>', '<layers>' + program);
        if (scenario === 'dependent-mask') {
          documentXml = documentXml.replace('name="Parts"', 'name="Parts" parentLayerIndex="0"');
        }
      }
      archive.file('DOMDocument.xml', documentXml);
      const bytes = await archive.generateAsync({ type: 'uint8array' });
      const data = await fixture(true, 'parts', false, DEFAULT_SCENE_MATRICES, 'MyGraphic', undefined, false, bytes);
      const { calls, previewService } = rasterizerFor(data);
      try {
        const response = await previewService.preview({
          ...request(1),
          purpose: 'graphic-instance',
          target: { renderTargetId: data.targetId, selectedFrameIndex: 0 },
        });
        if (scenario !== 'missing-loop') {
          expect(calls[0]?.svg).toContain('<clipPath');
          expect(calls[0]?.svg).toContain('#2468ab');
        }
        if (scenario === 'dependent-mask') {
          expect(response).toMatchObject({ ok: true, capability: 'WHOLE_IMAGE_ONLY', partPreviews: [] });
          expect(calls).toHaveLength(1);
          return;
        }
        if (!response.ok || response.capability !== 'GRAPHIC_INSTANCES_READY') {
          throw new Error(response.ok ? response.capability : response.error.message);
        }
        expect(response.partPreviews).toHaveLength(1);
        expect(calls).toHaveLength(2);
        const isolated = calls[1]!.svg;
        expect(isolated).toContain('#f03a55');
        expect(isolated).not.toContain('#2468ab');
        expect(isolated).not.toContain('<clipPath');
        const unit = previewService.getPlan(response.planId, SESSION_ID, 1)!.units[0]!;
        expect(unit.sourceAddress).toBe(response.partPreviews[0]!.sourceAddress);
        expect(unit.sourceFrame.playbackMode).toBe(scenario === 'missing-loop' ? null : 'loop');
        expect(unit.selectedEffectiveChildFrameIndex).toBe(scenario === 'missing-loop' ? 1 : 0);
        const plan = {
          sessionId: SESSION_ID, planId: response.planId, generation: 1,
          poseIdentity: response.poseIdentity, unitId: unit.unitId,
        };
        const built = await previewService.buildGraphicDefinitionFrameBatch(plan);
        if (!built.ok) throw new Error(built.message);
        expect(built.batch.unit.occurrenceId).toBe(unit.occurrenceId);
        expect(built.batch.structure?.frames).toHaveLength(scenario === 'missing-loop' ? 2 : 1);
        expect(built.batch.frames).toHaveLength(scenario === 'missing-loop' ? 2 : 1);
        for (const { svg } of built.batch.frames) {
          expect(svg).toContain('#f03a55');
          expect(svg).not.toContain('#2468ab');
          expect(svg).not.toContain('<clipPath');
        }

        const parent = await mkdtemp(path.join(os.tmpdir(), 'panda-issue1191-'));
        try {
          const root = path.join(parent, 'graphic.pandastage');
          let current: Project;
          const projectService = new ProjectService({ onProjectSaved: (_root, project) => { current = project; } });
          const created = await projectService.create(root, { name: 'Single Graphic' });
          const shotId = randomUUID();
          await projectService.save(root, ProjectSchema.parse({ ...created.project, shots: [{
            id: shotId, name: 'Shot', durationMs: 5000,
            defaultSubtitleStyleId: created.project.subtitleStyles[0]!.id,
            dialogues: [], audioClips: [], timelineEvents: [], layers: [], backgroundLayerId: null,
          }] }), 0);
          const commit = new FlaGraphicInstanceCommitService({
            projectService, partPreviewService: previewService,
            getCurrentProjectSnapshot: () => ({ project: current, revision: 0, openInstanceId: 1 }),
          });
          const imported = await commit.commit({
            format: 'fla-graphic-instance-commit', version: 1, requestId: randomUUID(),
            projectRoot: root, projectId: created.project.id, baseRevision: 0, openInstanceId: 1,
            shotId, startTimeMs: 0, plan,
          });
          if (!imported.ok) throw new Error(imported.error.message);
          const reopened = (await projectService.open(root)).project;
          expect(reopened.shots[0]!.layers[0]).toMatchObject({
            id: imported.layerId,
            animationFirstFrame: scenario === 'missing-loop' ? 1 : 0,
            animationPlayback: { mode: 'loop', endBehavior: 'hold' },
          });
        } finally {
          await rm(parent, { recursive: true, force: true });
        }
      } finally {
        previewService.close();
      }
    },
  );

  it.each([
    ['unknown mode', 'loop="not-a-mode" firstFrame="0"'],
    ['empty mode', 'loop="" firstFrame="0"'],
    ['out-of-range first frame', 'firstFrame="1"'],
    ['out-of-range last frame', 'firstFrame="0" lastFrame="1"'],
    ['invalid first frame', 'firstFrame="0e0"'],
  ])('keeps an invalid Graphic with %s out of the import candidates', async (_label, timing) => {
    const archive = await JSZip.loadAsync(await buildTwoPartFla('parts', false, DEFAULT_SCENE_MATRICES.slice(0, 1)));
    const document = await archive.file('DOMDocument.xml')!.async('string');
    archive.file('DOMDocument.xml', document.replace('loop="loop" firstFrame="0"', timing));
    const data = await fixture(true, 'parts', false, DEFAULT_SCENE_MATRICES, 'MyGraphic', undefined, false,
      await archive.generateAsync({ type: 'uint8array' }));
    const { previewService } = rasterizerFor(data);
    try {
      const response = await previewService.preview({
        ...request(1),
        purpose: 'graphic-instance',
        target: { renderTargetId: data.targetId, selectedFrameIndex: 0 },
      });
      if (response.ok) {
        expect(response).toMatchObject({ capability: 'WHOLE_IMAGE_ONLY', partPreviews: [] });
      } else {
        expect(response.error.code).toBe('UNSUPPORTED_SOURCE');
      }
    } finally {
      previewService.close();
    }
  });

  it('imports every selected Graphic frame with only its nested bitmap dependencies from a preflighted FLA', async () => {
    const zip = new JSZip();
    const bitmap = (name: string) => `<DOMBitmapInstance libraryItemName="${name}"/>`;
    const symbol = (name: string) => `<DOMSymbolInstance libraryItemName="${name}" symbolType="graphic" firstFrame="0" loop="loop"/>`;
    const frame = (index: number, elements: string) => `<DOMFrame index="${index}"><elements>${elements}</elements></DOMFrame>`;
    const graphic = (name: string, frames: string) =>
      `<DOMSymbolItem name="${name}" symbolType="graphic"><timeline><DOMTimeline name="${name}"><layers><DOMLayer name="Art"><frames>${frames}</frames></DOMLayer></layers></DOMTimeline></timeline></DOMSymbolItem>`;
    const names = ['shared.png', 'later.png', 'paint.png', 'unrelated.png'];
    zip.file('DOMDocument.xml', `<DOMDocument width="320" height="240" frameRate="24"><media>${names.map(name =>
      `<DOMBitmapItem name="${name}" href="${name}"/>`).join('')}</media><timelines><DOMTimeline name="Scene"><layers>
      <DOMLayer name="Host"><frames>${frame(0, symbol('MyGraphic'))}</frames></DOMLayer>
      </layers></DOMTimeline></timelines></DOMDocument>`);
    const painted = '<DOMShape><fills><FillStyle index="1"><BitmapFill bitmapPath="paint.png"/></FillStyle></fills>' +
      '<edges><Edge fillStyle1="1" edges="!0 0|160 0|160 160|0 160|0 0"/></edges></DOMShape>';
    const maskShape = '<DOMShape><fills><FillStyle index="1"><SolidColor color="#ffffff"/></FillStyle></fills>' +
      '<edges><Edge fillStyle1="1" edges="!0 0|320 0|320 320|0 320|0 0"/></edges></DOMShape>';
    zip.file('LIBRARY/MyGraphic.xml', graphic('MyGraphic', frame(0, symbol('Shared')) +
      frame(1, symbol('Shared') + bitmap('later.png') + painted)).replace('<DOMLayer name="Art">',
        `<DOMLayer name="Mask" layerType="mask"><frames>${frame(0, maskShape)}${frame(1, maskShape)}</frames></DOMLayer><DOMLayer name="Art" parentLayerIndex="0">`));
    zip.file('LIBRARY/Shared.xml', graphic('Shared', frame(0, bitmap('shared.png'))));
    zip.file('LIBRARY/Unrelated.xml', graphic('Unrelated', frame(0, bitmap('unrelated.png'))));
    for (const [index, name] of names.entries()) {
      zip.file('LIBRARY/' + name, index === 3 ? Buffer.from('not a PNG') : makePng(8, 8, 20 + index * 40));
    }
    let bytes = await zip.generateAsync({ type: 'uint8array' });
    const metadata = names.map((name, index) => ({
      id: 'fla-media-selected-' + index, name, sourceReference: name, bitmapDataReference: null, sourceFormat: 'png' as const,
      width: 8, height: 8,
    }));
    const parent = await mkdtemp(path.join(os.tmpdir(), 'panda-graphic-selected-media-'));
    const sourcePath = path.join(parent, 'selected.fla');
    await writeFile(sourcePath, bytes);
    const decode = async (source: Uint8Array, bitmap: FlaWorkerHydrateRequest['bitmap']): Promise<FlaBitmapMedia> => {
      reads.push(bitmap.name);
      const archive = await JSZip.loadAsync(source);
      const pngBytes = await archive.file('LIBRARY/' + bitmap.name)!.async('uint8array');
      try {
        const image = decodePngBufferToRgba(Buffer.from(pngBytes));
        return { ...bitmap, width: image.width, height: image.height,
          payload: { mimeType: 'image/png', width: image.width, height: image.height, bytes: pngBytes,
            alpha: { kind: 'opaque', zeroAlphaPixels: 0, partialAlphaPixels: 0 } } };
      } catch {
        throw new FlaParserOperationError('MEDIA_DECODE_FAILED', 'The selected bitmap could not be decoded.');
      }
    };
    const reads: string[] = [];
    const inspect = vi.fn(async (worker: FlaWorkerStartRequest): Promise<FlaInspectionIR> => {
      const media = worker.mode === 'raster-compatibility'
        ? (await Promise.all(metadata.map(async item => {
            try { return await decode(worker.source.bytes, item); }
            catch (error) {
              if (error instanceof FlaParserOperationError && error.code === 'MEDIA_DECODE_FAILED') return null;
              throw error;
            }
          }))).filter((entry): entry is FlaBitmapMedia => entry !== null) : metadata;
      return { source: { format: 'fla', basename: worker.source.basename, byteLength: worker.source.byteLength,
          sha256: worker.source.sha256, parser: { package: FLA_PARSER_PACKAGE, entrypoint: FLA_PARSER_ENTRYPOINT, commit: FLA_PARSER_COMMIT } },
        document: { width: 320, height: 240, frameRate: 24, backgroundColor: '#fff' },
        media, timelines: [], compatibility: [], summary: { placedInstanceCount: 0, libraryOnlyMediaCount: names.length } };
    });
    const hydrate = vi.fn((worker: FlaWorkerHydrateRequest) => decode(worker.source.bytes, worker.bitmap));
    const manager = { inspect, hydrate, cancel: vi.fn() } as unknown as FlaParserWindowManager;
    const build = async (legacy: boolean) => {
      const importService = new FlaImportService(manager);
      const authorizedPaths = new Set([sourcePath, await realpath(sourcePath)]);
      const response = await importService.inspectSource(sourcePath, randomUUID(), undefined, undefined, source => {
        if (!authorizedPaths.has(source)) throw new Error('Out-of-scope source');
      });
      if (!response.ok) throw new Error(response.error.message);
      expect(response.trace?.originalStrictResult).toBe('pass');
      const nativeGetSession = importService.getSession.bind(importService);
      if (legacy) {
        vi.spyOn(importService, 'getSession').mockImplementation(id => {
          const session = nativeGetSession(id);
          return session && { ...session, hydrateMedia: undefined };
        });
      }
      const rasterizer: FlaStaticSnapshotRasterizer = {
        async rasterize(input) {
          return { pngBytes: makePng(input.width, input.height, 31), width: input.width,
            height: input.height, pixelCount: input.pixelCount };
        }, cancel: vi.fn(() => true), close: vi.fn(),
      };
      const renderSession = new FlaStaticSnapshotRenderSession({ rasterizer,
        sourceLookup: { getSource: id => {
          const session = importService.getSession(id);
          return session?.sourceBytes ? { bytes: session.sourceBytes, basename: session.ir.source.basename,
            sha256: session.ir.source.sha256, archiveEntries: session.archiveEntries, media: session.ir.media,
            loadMedia: session.loadMedia, hydrateMedia: session.hydrateMedia } : null;
        } },
      });
      const previewService = new FlaPartPreviewService({ flaImportService: importService, renderSession,
        rasterizer, wallTimeMs: 10_000 });
      try {
        const targetId = stableRenderTargetId(bytes, 'scene\u0000timeline\u00000');
        const preview = await previewService.preview({ ...request(1, response.sessionId), purpose: 'graphic-instance',
          target: { renderTargetId: targetId, selectedFrameIndex: 0 } });
        if (!preview.ok || preview.capability !== 'GRAPHIC_INSTANCES_READY') throw new Error(JSON.stringify(preview));
        const unit = previewService.getPlan(preview.planId, response.sessionId, 1)!.units[0]!;
        const identity = { sessionId: response.sessionId, planId: preview.planId, generation: 1,
          poseIdentity: preview.poseIdentity, unitId: unit.unitId };
        const result = await previewService.buildGraphicDefinitionFrameBatch(identity);
        if (!result.ok) throw new Error(result.message);
        expect(result.batch.frames).toHaveLength(2);
        expect(result.batch.frames.map(({ sourceFrameIndex }) => sourceFrameIndex)).toEqual([0, 1]);
        expect(result.batch.structure?.frames).toHaveLength(2);
        expect(result.batch.bitmaps?.map(({ libraryItemName }) => libraryItemName).sort()).toEqual(['later.png', 'shared.png']);
        expect(result.batch.frames[1]?.svg).toContain('<pattern');
        expect(result.batch.frames.every(({ svg }) => svg.includes('<clipPath'))).toBe(true);
        if (!legacy) {
          const current = { project: undefined as unknown as Project, revision: 0, openInstanceId: 1 };
          const projectRoot = path.join(parent, 'selected.pandastage');
          const projectService = new ProjectService({ onProjectSaved: (_root, project, revision) => {
            current.project = project;
            if (revision !== undefined) current.revision = revision;
          } });
          const created = await projectService.create(projectRoot, { name: 'Selected Graphic' });
          const shotId = randomUUID();
          await projectService.save(projectRoot, ProjectSchema.parse({ ...created.project, shots: [{
            id: shotId, name: 'Shot', durationMs: 5000, defaultSubtitleStyleId: created.project.subtitleStyles[0]!.id,
            dialogues: [], audioClips: [], timelineEvents: [], layers: [], backgroundLayerId: null,
          }] }), 0);
          const commit = new FlaGraphicInstanceCommitService({
            projectService, partPreviewService: previewService, getCurrentProjectSnapshot: () => current,
          });
          const imported = await commit.commit({
            format: 'fla-graphic-instance-commit', version: 1, requestId: randomUUID(), projectRoot,
            projectId: current.project.id, baseRevision: current.revision, openInstanceId: 1,
            shotId, startTimeMs: 0, plan: identity,
          });
          if (!imported.ok) throw new Error(imported.error.message);
          const reopened = (await projectService.open(projectRoot)).project;
          const bitmapAssets = reopened.assets.filter(asset => asset.kind === 'image' && asset.mimeType === 'image/png');
          expect(bitmapAssets.map(asset => asset.sha256).sort()).toEqual(result.batch.bitmaps!.map(item => item.sha256).sort());
          expect(reopened.shots[0]!.layers[0]?.id).toBe(imported.layerId);
        }
        return result.batch;
      } finally {
        previewService.close();
        renderSession.close();
        importService.releaseSession(response.sessionId);
      }
    };
    try {
      const selected = await build(false);
      expect(reads).toEqual(['shared.png', 'later.png', 'paint.png']);
      expect(inspect.mock.calls.map(([worker]) => worker.mode)).toEqual(['structure']);
      const full = await build(true);
      expect(reads).toContain('unrelated.png');
      expect(selected.frames.map(frame => frame.svg)).toEqual(full.frames.map(frame => frame.svg));
      expect(selected.frames.map(frame => frame.sha256)).toEqual(full.frames.map(frame => frame.sha256));
      expect(selected.structure).toEqual(full.structure);
      expect(selected.bitmaps).toEqual(full.bitmaps);

      // A bad dependency in frame 1 must not be hidden by a successful frame 0
      // preview, nor cause the unaffected archive entry to be decoded.
      reads.length = 0;
      zip.file('LIBRARY/later.png', Buffer.from('broken selected bitmap'));
      bytes = await zip.generateAsync({ type: 'uint8array' });
      await writeFile(sourcePath, bytes);
      await expect(build(false)).rejects.toThrow('Graphic frame 1 could not be rendered');
      expect(reads).toEqual(['shared.png', 'later.png', 'paint.png']);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  it('retains a selected Scene Graphic instance and renders every bounded Definition frame', async () => {
    const sourceBytes = await buildTwoInstanceNestedGraphicFla();
    const data = await fixture(true, 'parts', false, DEFAULT_SCENE_MATRICES, 'MyGraphic', undefined, false, sourceBytes);
    const { previewService } = rasterizerFor(data);

    const response = await previewService.preview({
      ...request(1),
      target: { renderTargetId: data.targetId, selectedFrameIndex: 0 },
    });

    expect(response.ok).toBe(true);
    if (!response.ok || response.capability !== 'EDITABLE_PARTS_READY') {
      throw new Error('Expected a source-addressed Scene Graphic instance preview');
    }
    expect(response.partPreviews.map((part) => part.graphicInstanceImportable)).toEqual([true, true]);
    const plan = previewService.getPlan(response.planId, SESSION_ID, 1);
    const secondUnit = plan?.units[1];
    expect(secondUnit?.sourceFrame.firstFrame).toBe('8');
    if (!plan || !secondUnit) throw new Error('Expected a held Graphic occurrence plan');

    const result = await previewService.buildGraphicDefinitionFrameBatch({
      sessionId: SESSION_ID,
      planId: response.planId,
      generation: 1,
      poseIdentity: response.poseIdentity,
      unitId: secondUnit.unitId,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.batch.frames).toHaveLength(9);
    expect(result.batch.unit.occurrenceId).toBe(secondUnit.occurrenceId);
    expect(result.batch.frames.map((frame) => frame.sourceFrameIndex)).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7, 8,
    ]);
    expect(result.batch.frames.every((frame) =>
      createHash('sha256').update(frame.svg).digest('hex') === frame.sha256,
    )).toBe(true);
    previewService.close();
  });

  it('isolates nested Scale9Grid with parent scale already applied to its corners', async () => {
    const zip = new JSZip();
    const libraryGraphic = (name: string, elements: string, attributes = '') =>
      `<DOMSymbolItem name="${name}" symbolType="graphic" ${attributes}><timeline><DOMTimeline name="${name}">
        <layers><DOMLayer name="Art"><frames><DOMFrame index="0"><elements>${elements}</elements></DOMFrame>
        </frames></DOMLayer></layers></DOMTimeline></timeline></DOMSymbolItem>`;
    zip.file('DOMDocument.xml', `<DOMDocument width="640" height="480" frameRate="24"><timelines>
      <DOMTimeline name="Scene 1"><layers><DOMLayer name="Host"><frames><DOMFrame index="0"><elements>
        <DOMSymbolInstance libraryItemName="MyGraphic" symbolType="graphic"/>
        <DOMSymbolInstance libraryItemName="MyGraphic" symbolType="graphic">
          <matrix><Matrix a="0.25" d="0.25" tx="460" ty="20"/></matrix>
        </DOMSymbolInstance>
      </elements></DOMFrame></frames></DOMLayer></layers></DOMTimeline></timelines></DOMDocument>`);
    zip.file('LIBRARY/MyGraphic.xml', libraryGraphic('MyGraphic', `<DOMGroup>
      <matrix><Matrix a="2" d="2"/></matrix><members>
        <DOMSymbolInstance libraryItemName="Tile" symbolType="graphic">
          <matrix><Matrix a="4" d="2" tx="20" ty="30"/></matrix>
        </DOMSymbolInstance>
      </members></DOMGroup>`));
    zip.file('LIBRARY/Tile.xml', libraryGraphic('Tile', `<DOMShape>
      <fills><FillStyle index="1"><SolidColor color="#123456"/></FillStyle></fills>
      <edges><Edge fillStyle0="1" edges="!0 0|2000 0|2000 2000|0 2000|0 0"/></edges>
      </DOMShape>`, 'scalingGrid="true" scalingGridRect="200 200 1800 1800"'));
    const sourceBytes = await zip.generateAsync({ type: 'uint8array' });
    const data = await fixture(true, 'parts', false, DEFAULT_SCENE_MATRICES, 'MyGraphic', undefined, false, sourceBytes);
    const { previewService } = rasterizerFor(data);
    try {
      const preview = await previewService.preview({ ...request(1), target: { renderTargetId: data.targetId, selectedFrameIndex: 0 } });
      if (!preview.ok || preview.status !== 'PREVIEW_READY') throw new Error('Expected a prepared preview');
      const plan = previewService.getPlan(preview.planId, SESSION_ID, 1);
      const unit = plan?.units[0];
      if (!unit) throw new Error('Expected a source-addressed Graphic');
      const result = await previewService.buildGraphicDefinitionFrameBatch({
        sessionId: SESSION_ID, planId: preview.planId, generation: 1, poseIdentity: preview.poseIdentity, unitId: unit.unitId,
      });
      if (!result.ok) throw new Error(result.message);
      const isolated = result.batch.fallbacks?.find((entry) => entry.svg.includes('overflow="hidden"'));
      expect(isolated?.svg.match(/overflow="hidden"/gu)).toHaveLength(9);
      expect(isolated?.svg).toContain('width="20" height="20"');
      const group = result.batch.structure?.frames[0]?.layers[0]?.nodes[0];
      const fallback = group?.type === 'group' ? group.children[0] : undefined;
      expect(fallback).toMatchObject({
        type: 'opaque', fallbackScope: 'subtree',
        localTransform: { a: 0.5, b: 0, c: 0, d: 0.5, tx: 10, ty: 15 },
      });
    } finally {
      previewService.close();
    }
  });

  it('keeps one real XFL Group and its source-addressed direct vector children interactive before full-frame baking', async () => {
    const sourceBytes = await buildOneFrameGroupedGraphicFla();
    const data = await fixture(true, 'parts', false, DEFAULT_SCENE_MATRICES, 'MyGraphic', undefined, false, sourceBytes);
    const { previewService } = rasterizerFor(data);
    const response = await previewService.preview({
      ...request(1),
      target: { renderTargetId: data.targetId, selectedFrameIndex: 0 },
    });
    expect(response.ok).toBe(true);
    if (!response.ok || response.capability !== 'EDITABLE_PARTS_READY') {
      throw new Error('Expected a source-addressed Graphic instance');
    }
    const plan = previewService.getPlan(response.planId, SESSION_ID, 1);
    const unit = plan?.units[0];
    if (!unit) throw new Error('Expected one source Graphic instance');

    const result = await previewService.buildGraphicDefinitionFrameBatch({
      sessionId: SESSION_ID,
      planId: response.planId,
      generation: 1,
      poseIdentity: response.poseIdentity,
      unitId: unit.unitId,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    const editPreview = result.batch.groupEditPreview;
    expect(editPreview).toBeDefined();
    if (!editPreview) throw new Error('Expected a transient Group edit preview');
    expect(editPreview.source.outerOccurrenceId).toBe(unit.occurrenceId);
    expect(editPreview.source.outerSourceAddress).toBe(unit.sourceAddress);
    expect(editPreview.children).toHaveLength(2);
    expect(editPreview.children.map((child) => child.kind)).toEqual(['shape', 'shape']);
    expect(editPreview.children[0]?.sourceAddress).not.toBe(editPreview.children[1]?.sourceAddress);
    expect(editPreview.children[0]?.localTransform).toEqual({ a: 1, b: 0, c: 0, d: 1, tx: 2, ty: 3 });
    expect(editPreview.children[1]?.localTransform).toEqual({ a: 1, b: 0, c: 0, d: 1, tx: -4, ty: 1 });
    expect(editPreview.children[0]?.artwork.svg).toContain('#f03a55');
    expect(editPreview.children[0]?.artwork.svg).not.toContain('#2555aa');
    expect(editPreview.children[1]?.artwork.svg).toContain('#2555aa');
    expect(editPreview.children[1]?.artwork.svg).not.toContain('#f03a55');
    expect(editPreview.background?.artwork.svg).toContain('#222222');
    expect(editPreview.background?.artwork.svg).not.toContain('#f03a55');
    expect(editPreview.background?.artwork.svg).not.toContain('#2555aa');
    previewService.close();
  });

  it('selects the topmost eligible Group among multiple Groups and preserves sibling Symbol painter order', async () => {
    const sourceBytes = await buildMultiGroupWithSymbolGraphicFla();
    const data = await fixture(true, 'parts', false, DEFAULT_SCENE_MATRICES, 'MyGraphic', undefined, false, sourceBytes);
    const { previewService } = rasterizerFor(data);
    const response = await previewService.preview({
      ...request(1),
      target: { renderTargetId: data.targetId, selectedFrameIndex: 0 },
    });
    expect(response.ok).toBe(true);
    if (!response.ok || response.capability !== 'EDITABLE_PARTS_READY') {
      throw new Error(`Expected a source-addressed Graphic instance: ${JSON.stringify(response)}`);
    }
    const plan = previewService.getPlan(response.planId, SESSION_ID, 1);
    const unit = plan?.units[0];
    if (!unit) throw new Error('Expected one source Graphic instance');
    const result = await previewService.buildGraphicDefinitionFrameBatch({
      sessionId: SESSION_ID,
      planId: response.planId,
      generation: 1,
      poseIdentity: response.poseIdentity,
      unitId: unit.unitId,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    const editPreview = result.batch.groupEditPreview;
    expect(editPreview).toBeDefined();
    if (!editPreview) throw new Error('Expected a transient multi-Group edit preview');
    expect(editPreview.children).toHaveLength(2);
    expect(editPreview.group.sourceAddress).toBe(editPreview.children[0]?.parentGroupSourceAddress);
    expect(editPreview.children[0]?.artwork.svg).toContain('#f03a55');
    expect(editPreview.children[0]?.artwork.svg).not.toContain('#19a45b');
    expect(editPreview.children[1]?.artwork.svg).toContain('#2555aa');
    expect(editPreview.background?.artwork.svg).toContain('#222222');
    expect(editPreview.background?.artwork.svg).toContain('#19a45b');
    expect(editPreview.background?.artwork.svg).toContain('#873bb5');
    expect(editPreview.background?.artwork.svg).not.toContain('#e8b72a');
    expect(editPreview.foreground?.artwork.svg).toContain('#e8b72a');
    expect(editPreview.foreground?.artwork.svg).not.toContain('#f03a55');
    const backgroundSvg = editPreview.background?.artwork.svg ?? '';
    expect(backgroundSvg.indexOf('#222222')).toBeLessThan(backgroundSvg.indexOf('#19a45b'));
    expect(backgroundSvg.indexOf('#19a45b')).toBeLessThan(backgroundSvg.indexOf('#873bb5'));
    previewService.close();
  });

  it('keeps the Group edit preview fail-closed when the selected Group layer owns a frame filter', async () => {
    const data = await fixture(true, 'parts', false, DEFAULT_SCENE_MATRICES, 'MyGraphic', undefined, false,
      await buildOneFrameGroupedGraphicFla());
    const filteredDisplaySource = {
      ...data.displaySource,
      graphicSymbols: data.displaySource.graphicSymbols.map((symbol) =>
        symbol.sourceLibraryItemName === 'MyGraphic'
          ? {
            ...symbol,
            frameContext: {
              ...symbol.frameContext,
              layers: symbol.frameContext.layers.map((layer, index) => index === 0 && layer
                ? {
                  ...layer,
                  frameFilter: {
                    kind: 'blur' as const,
                    blurX: 2,
                    blurY: 2,
                    quality: 'low' as const,
                    enabled: true as const,
                  },
                }
                : layer),
            },
          }
          : symbol),
    };
    data.renderSession.prepareDisplaySourceForPartPreview.mockResolvedValue({
      ok: true,
      source: filteredDisplaySource,
      xmlByteLength: 1,
      cacheHit: false,
    });
    const { previewService } = rasterizerFor(data);
    const response = await previewService.preview({
      ...request(1),
      target: { renderTargetId: data.targetId, selectedFrameIndex: 0 },
    });
    expect(response.ok).toBe(true);
    if (!response.ok || response.capability !== 'EDITABLE_PARTS_READY') {
      throw new Error('Expected a source-addressed Graphic instance');
    }
    const plan = previewService.getPlan(response.planId, SESSION_ID, 1);
    const unit = plan?.units[0];
    if (!unit) throw new Error('Expected one source Graphic instance');
    const result = await previewService.buildGraphicDefinitionFrameBatch({
      sessionId: SESSION_ID,
      planId: response.planId,
      generation: 1,
      poseIdentity: response.poseIdentity,
      unitId: unit.unitId,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.batch.groupEditPreview).toBeUndefined();
    previewService.close();
  });

  it.each([
    ['omitted lastFrame with nonzero loop firstFrame', null, 'loop', '8', true],
    ['explicit terminal frame', '8', 'loop', '8', true],
    ['truncated loop range', '4', 'loop', '1', false],
    ['wrapped loop range', '1', 'loop', '8', false],
    ['nonzero firstFrame single-frame playback', '7', 'single frame', '8', true],
  ] as const)('classifies %s at preview and Main frame-batch boundaries', async (_label, lastFrame, playbackMode, firstFrame, importable) => {
    const sourceBytes = await buildTwoInstanceNestedGraphicFla(lastFrame, playbackMode, firstFrame);
    const data = await fixture(true, 'parts', false, DEFAULT_SCENE_MATRICES, 'MyGraphic', undefined, false, sourceBytes);
    const { previewService } = rasterizerFor(data);
    const response = await previewService.preview({
      ...request(1),
      target: { renderTargetId: data.targetId, selectedFrameIndex: 0 },
    });

    expect(response.ok).toBe(true);
    if (!response.ok || response.capability !== 'EDITABLE_PARTS_READY') {
      throw new Error('Expected a source-addressed Scene Graphic instance preview');
    }
    expect(response.partPreviews.map((part) => part.graphicInstanceImportable)).toEqual([true, importable]);
    const plan = previewService.getPlan(response.planId, SESSION_ID, 1);
    const unit = plan?.units[1];
    if (!plan || !unit) throw new Error('Expected a held Graphic occurrence plan');

    const result = await previewService.buildGraphicDefinitionFrameBatch({
      sessionId: SESSION_ID,
      planId: response.planId,
      generation: 1,
      poseIdentity: response.poseIdentity,
      unitId: unit.unitId,
    });
    expect(result.ok).toBe(importable);
    if (importable) {
      if (!result.ok) throw new Error(result.message);
      expect(result.batch.frames).toHaveLength(9);
    } else if (result.ok) {
      throw new Error('A restricted Graphic range must fail closed before frame rendering.');
    } else {
      expect(result.code).toBe('UNSUPPORTED_SOURCE');
    }
    previewService.close();
  });

  it('retains the exact successful Part PNG batch with its matching Main-held plan', async () => {
    const data = await fixture();
    const { calls, outputs, previewService } = rasterizerFor(data);
    const previewRequest = { ...request(1), target: { renderTargetId: data.targetId, selectedFrameIndex: 0 } };

    const response = await previewService.preview(previewRequest);

    expect(response.ok).toBe(true);
    if (!response.ok || response.capability !== 'EDITABLE_PARTS_READY') {
      throw new Error('Expected a successful editable Part preview');
    }
    const batch = previewService.getPreparedBatch(response.planId, SESSION_ID, 1);
    expect(batch).not.toBeNull();
    if (!batch) throw new Error('Expected Main to retain the generated Part batch');
    const metadata = previewService.getPreparedBatchMetadata(response.planId, SESSION_ID, 1);
    expect(metadata).not.toBeNull();
    if (!metadata) throw new Error('Expected Main to expose metadata for final commit revalidation');
    expect(metadata.plan).toEqual(batch.plan);
    expect(metadata.identity).toEqual(batch.identity);
    expect(metadata.parts.map((part) => part.image)).toEqual(batch.parts.map(({ image }) => ({
      width: image.width,
      height: image.height,
      pixelCount: image.pixelCount,
      sha256: image.sha256,
      byteLength: image.byteLength,
    })));
    expect(metadata.parts[0]?.image).not.toHaveProperty('bytes');
    expect(metadata.partPngBytes).toBe(batch.partPngBytes);
    expect(batch.identity).toEqual({
      planId: response.planId,
      sessionId: SESSION_ID,
      requestId: previewRequest.requestId,
      generation: 1,
      rawSourceSha256: data.rawSha256,
      normalizedSourceSha256: batch.plan.source.normalizedSha256,
      poseIdentity: response.poseIdentity,
      target: {
        renderTargetId: data.targetId,
        kind: batch.plan.target.kind,
        sceneIndex: batch.plan.target.sceneIndex,
        sourceLibraryItemName: batch.plan.target.sourceLibraryItemName,
        selectedFrameIndex: 0,
      },
    });
    expect(batch.plan).toEqual(previewService.getPlan(response.planId, SESSION_ID, 1));
    expect(batch.parts.map((part) => ({
      unitId: part.unitId,
      occurrenceId: part.occurrenceId,
      drawOrder: part.drawOrder,
      sha256: part.image.sha256,
      byteLength: part.image.byteLength,
    }))).toEqual(response.partPreviews.map((part) => ({
      unitId: part.unitId,
      occurrenceId: part.occurrenceId,
      drawOrder: part.drawOrder,
      sha256: part.image.sha256,
      byteLength: part.image.byteLength,
    })));
    expect(batch.parts.map((part) => part.stageMapping)).toEqual(
      batch.plan.units.map((unit) => unit.stageMapping),
    );
    const expectedPartPngs = outputs.slice(1, 3).map((bytes) => Buffer.from(bytes));
    expect(batch.parts.map((part) => createHash('sha256').update(part.image.bytes).digest('hex')))
      .toEqual(response.partPreviews.map((part) => part.image.sha256));
    expect(batch.parts.map((part) => Buffer.from(part.image.bytes)))
      .toEqual(expectedPartPngs);
    expect(batch.partPngBytes).toBe(batch.parts.reduce((sum, part) => sum + part.image.byteLength, 0));
    expect(batch.partPngBytes).toBeLessThanOrEqual(FLA_PART_PREVIEW_LIMITS.maxCompositionInputBytes);
    expect(heldPartPreviewStorage(previewService)?.parts).toHaveLength(2);

    const originalWorldTx = batch.plan.units[0]?.worldTransform.tx;
    batch.parts[0]!.image.bytes[0] = batch.parts[0]!.image.bytes[0]! ^ 0xff;
    batch.plan.units[0]!.worldTransform.tx += 999;
    response.partPreviews[0]!.image.bytes[0] = response.partPreviews[0]!.image.bytes[0]! ^ 0xff;
    const freshBatch = previewService.getPreparedBatch(response.planId, SESSION_ID, 1);
    expect(freshBatch?.parts.map((part) => Buffer.from(part.image.bytes)))
      .toEqual(expectedPartPngs);
    expect(freshBatch?.parts.map((part) => part.image.sha256)).toEqual(
      response.partPreviews.map((part) => part.image.sha256),
    );
    expect(freshBatch?.plan.units[0]?.worldTransform.tx).toBe(originalWorldTx);
    expect(calls).toHaveLength(4);
    expect(data.renderSession.prepareDisplaySourceForPartPreview).toHaveBeenCalledTimes(1);
    previewService.close();
  });

  it.each([
    ['negative translation', { a: 1, b: 0, c: 0, d: 1, tx: -4, ty: 3 }, { x: -1, y: 8 }],
    ['mirror', { a: -1, b: 0, c: 0, d: 1, tx: 12, ty: 0 }, { x: 9, y: 5 }],
    ['skew', { a: 1, b: 0.25, c: 0.1, d: 1, tx: 2, ty: -1 }, { x: 5.5, y: 4.75 }],
  ] as const)('preserves %s in the full-stage PartPlan contract', async (_label, firstMatrix, pivot) => {
    const data = await fixture(true, 'parts', false, [firstMatrix, DEFAULT_SCENE_MATRICES[1]!]);
    const { previewService } = rasterizerFor(data);
    const previewRequest = { ...request(1), target: { renderTargetId: data.targetId, selectedFrameIndex: 0 } };

    const response = await previewService.preview(previewRequest);

    expect(response.ok).toBe(true);
    if (!response.ok || response.capability !== 'EDITABLE_PARTS_READY') {
      throw new Error('Expected transformed occurrences to remain independently previewable');
    }
    const plan = previewService.getPlan(response.planId, SESSION_ID, 1);
    expect(response.partPreviews[0]?.pivot).toEqual(pivot);
    expect(plan?.units[0]?.worldTransform).toEqual(firstMatrix);
    expect(plan?.units[0]?.drawOrder).toBe(0);
    expect(plan?.stage).toMatchObject({
      width: 32,
      height: 24,
      coordinateSpace: 'root-scene-stage-pixels',
    });
    expect(plan?.units.every((unit) => unit.stageMapping.crop === null &&
      unit.stageMapping.outputScale === 1 &&
      unit.stageMapping.stageOrigin.x === 0 &&
      unit.stageMapping.stageOrigin.y === 0)).toBe(true);
    expect(response.stage).toMatchObject({ width: 32, height: 24 });
    expect(response.partPreviews).toHaveLength(2);
    expect(response.partPreviews.every((part) => part.image.width === 32 && part.image.height === 24)).toBe(true);
    expect(response.reassembledPreview).toMatchObject({ width: 32, height: 24 });
    previewService.close();
  });

  it('lists multiple Graphic occurrences without pixels or a commit plan until an explicit preview', async () => {
    const data = await fixture();
    const { calls, previewService } = rasterizerFor(data);
    const target = { renderTargetId: data.targetId, selectedFrameIndex: 0 };
    const listed = await previewService.preview({ ...request(1), purpose: 'graphic-instance', target, deferMultiple: true });
    expect(listed).toMatchObject({ ok: true, status: 'CHOICES_READY', capability: 'GRAPHIC_CHOICES' });
    if (!listed.ok || listed.status !== 'CHOICES_READY') throw new Error('Expected source choices');
    expect(calls).toHaveLength(0);
    expect(listed).not.toHaveProperty('planId');
    expect(listed).not.toHaveProperty('nativePreview');
    expect(listed.choices.map(c => c.sourceSymbolId)).toEqual(['MyGraphic', 'MyGraphic']);
    expect(new Set(listed.choices.map(c => c.unitId)).size).toBe(2);

    const selected = await previewService.preview({ ...request(2), purpose: 'graphic-instance', target });
    if (!selected.ok || selected.capability !== 'GRAPHIC_INSTANCES_READY') throw new Error('Expected full preview');
    expect(selected.partPreviews.map(part => part.unitId)).toEqual(listed.choices.map(c => c.unitId));
    expect(calls).toHaveLength(3);
    expect(previewService.getPlan(selected.planId, SESSION_ID, 2)).not.toBeNull();
    previewService.close();
  });

  it('returns an empty list without drawing an ineligible scene', async () => {
    const data = await fixture(true, 'parts', false, []);
    const { calls, previewService } = rasterizerFor(data);
    const target = { renderTargetId: data.targetId, selectedFrameIndex: 0 };
    const listed = await previewService.preview({ ...request(1), purpose: 'graphic-instance', target, deferMultiple: true });
    expect(listed).toMatchObject({ ok: true, status: 'CHOICES_READY', choices: [] });
    expect(calls).toHaveLength(0);
    previewService.close();
  });

  it('still prepares a single Graphic automatically when the picker allows deferral', async () => {
    const data = await fixture(true, 'parts', false, [DEFAULT_SCENE_MATRICES[0]!]);
    const { calls, previewService } = rasterizerFor(data);
    const target = { renderTargetId: data.targetId, selectedFrameIndex: 0 };
    const selected = await previewService.preview({ ...request(1), purpose: 'graphic-instance', target, deferMultiple: true });
    expect(selected).toMatchObject({ ok: true, status: 'PREVIEW_READY', capability: 'GRAPHIC_INSTANCES_READY' });
    expect(calls).toHaveLength(2);
    previewService.close();
  });

  it('offers a camera-attached Graphic independently of a projected sibling', async () => {
    const zip = await JSZip.loadAsync(await buildTwoPartFla());
    const document = await zip.file('DOMDocument.xml')!.async('string');
    const attached = document.match(/<DOMLayer name="Parts">[\s\S]*?<\/DOMLayer>/u)![0]!
      .replace('name="Parts"', 'name="Attached" attachedToCamera="true"');
    const camera = '<DOMLayer name="Camera" layerType="camera"><frames><DOMFrame index="0" duration="1"><elements>' +
      '<DOMSymbolInstance libraryItemName="__Camera__"><matrix><Matrix a="1" d="1" tx="20" ty="12"/></matrix></DOMSymbolInstance>' +
      '</elements></DOMFrame></frames></DOMLayer>';
    zip.file('DOMDocument.xml', document.replace('</layers>', `${attached}${camera}</layers>`));
    const bytes = await zip.generateAsync({ type: 'uint8array' });
    const data = await fixture(true, 'parts', false, DEFAULT_SCENE_MATRICES, 'MyGraphic', undefined, false, bytes);
    const { previewService } = rasterizerFor(data);
    const target = { renderTargetId: data.targetId, selectedFrameIndex: 0 };

    const whole = await previewService.preview({ ...request(), target });
    expect(whole).toMatchObject({ ok: true, capability: 'WHOLE_IMAGE_ONLY' });
    const independent = await previewService.preview({ ...request(2), purpose: 'graphic-instance', target });
    expect(independent).toMatchObject({
      ok: true,
      capability: 'GRAPHIC_INSTANCES_READY',
      partPreviews: [expect.objectContaining({ layerName: 'Attached' }), expect.objectContaining({ layerName: 'Attached' })],
    });
  });

  it('uses whole-image-only for a singular occurrence transform without emitting a false Part', async () => {
    const singular: FixtureMatrix = { a: 0, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
    const data = await fixture(true, 'parts', false, [singular, DEFAULT_SCENE_MATRICES[1]!]);
    const { calls, previewService } = rasterizerFor(data);
    const previewRequest = { ...request(1), target: { renderTargetId: data.targetId, selectedFrameIndex: 0 } };

    const response = await previewService.preview(previewRequest);

    expect(response.ok).toBe(true);
    if (!response.ok || response.capability !== 'WHOLE_IMAGE_ONLY') {
      throw new Error('Expected singular transforms to fall back to a whole-image preview');
    }
    expect(response.reason).toContain('non-invertible world transform');
    expect(response.partPreviews).toEqual([]);
    expect(response.reassembledPreview).toBeNull();
    expect(calls).toHaveLength(1);
    expect(previewService.getPlan(response.planId, SESSION_ID, 1)?.units).toEqual([]);
    expect(previewService.getPreparedBatch(response.planId, SESSION_ID, 1)).toBeNull();
    expect(heldPartPreviewStorage(previewService)).toMatchObject({ parts: null, partPngBytes: 0 });
    previewService.close();
  });

  it('falls back to whole-image-only when a visible occurrence lacks a source address', async () => {
    const data = await fixture(false);
    const { calls, previewService } = rasterizerFor(data);
    const previewRequest = { ...request(1), target: { renderTargetId: data.targetId, selectedFrameIndex: 0 } };

    const response = await previewService.preview(previewRequest);

    expect(response.ok).toBe(true);
    if (!response.ok || response.capability !== 'WHOLE_IMAGE_ONLY') {
      throw new Error('Expected whole-image-only fallback');
    }
    expect(response.partPreviews).toEqual([]);
    expect(response.reassembledPreview).toBeNull();
    expect(calls).toHaveLength(1);
    expect(previewService.getPlan(response.planId)?.units).toEqual([]);
    expect(previewService.getPreparedBatch(response.planId, SESSION_ID, 1)).toBeNull();
    expect(heldPartPreviewStorage(previewService)).toMatchObject({ parts: null, partPngBytes: 0 });
    previewService.close();
  });

  it('fails closed for visible text in the production display-source path', async () => {
    const data = await fixture(true, 'visible-text');
    const { calls, previewService } = rasterizerFor(data);
    const previewRequest = { ...request(1), target: { renderTargetId: data.targetId, selectedFrameIndex: 0 } };

    const response = await previewService.preview(previewRequest);

    expect(response.ok).toBe(false);
    if (response.ok) throw new Error('Expected unsupported display content to be rejected');
    expect(response).toMatchObject({ capability: 'UNSUPPORTED' });
    expect(response.error.code).toBe('UNSUPPORTED_SOURCE');
    expect(response.error.message).toContain('Visible display content is outside the supported static preview subset');
    expect(response).not.toHaveProperty('partPreviews');
    expect(calls).toHaveLength(0);
    expect(previewService.getPlan('any-plan-id', SESSION_ID, 1)).toBeNull();
    previewService.close();
  });

  it('previews the content of an authored blank mask as Animate exports it', async () => {
    const data = await fixture(true, 'empty-mask');
    const { calls, previewService } = rasterizerFor(data);
    const response = await previewService.preview({
      ...request(1), target: { renderTargetId: data.targetId, selectedFrameIndex: 0 },
    });
    expect(response.ok).toBe(true);
    expect(calls[0]?.svg).toContain('#f03a55');
    expect(calls[0]?.svg).not.toContain('<clipPath');
    previewService.close();
  });

  it('returns a typed failure when the native preview raster fails', async () => {
    const data = await fixture();
    const rasterize = vi.fn<FlaStaticSnapshotRasterizer['rasterize']>(async () => {
      throw new Error('controlled raster failure');
    });
    const previewService = new FlaPartPreviewService({
      flaImportService: data.flaImportService,
      renderSession: data.renderSession as never,
      rasterizer: { rasterize, cancel: vi.fn(() => true), close: vi.fn() },
      wallTimeMs: 10_000,
    });
    const previewRequest = { ...request(1), target: { renderTargetId: data.targetId, selectedFrameIndex: 0 } };

    const response = await previewService.preview(previewRequest);

    expect(response.ok).toBe(false);
    if (response.ok) throw new Error('Expected raster failure');
    expect(response.error.code).toBe('RENDER_FAILED');
    expect(response.error.message).toBe('controlled raster failure');
    expect(rasterize).toHaveBeenCalledTimes(1);
    expect(response).not.toHaveProperty('partPreviews');
    expect(heldPartPreviewStorage(previewService)).toBeNull();
    previewService.close();
  });

  it('does not retain a partial independent PNG batch when a later Part raster fails', async () => {
    const data = await fixture();
    let rasterCount = 0;
    const rasterizer: FlaStaticSnapshotRasterizer = {
      async rasterize(input) {
        rasterCount += 1;
        if (rasterCount === 3) throw new Error('controlled second-Part raster failure');
        const pngBytes = makePng(input.width, input.height, rasterCount * 23);
        return { pngBytes, width: input.width, height: input.height, pixelCount: input.pixelCount };
      },
      cancel: vi.fn(() => true),
      close() {},
    };
    const service = new FlaPartPreviewService({
      flaImportService: data.flaImportService,
      renderSession: data.renderSession as never,
      rasterizer,
      wallTimeMs: 10_000,
    });

    const response = await service.preview({
      ...request(1),
      target: { renderTargetId: data.targetId, selectedFrameIndex: 0 },
    });

    expect(response.ok).toBe(true);
    if (!response.ok || response.capability !== 'WHOLE_IMAGE_ONLY') {
      throw new Error('Expected partial Part rasterization to fall back to a whole image');
    }
    expect(response.partPreviews).toEqual([]);
    expect(response.reassembledPreview).toBeNull();
    expect(service.getPlan(response.planId)?.capability).toBe('WHOLE_IMAGE_ONLY');
    expect(service.getPreparedBatch(response.planId, SESSION_ID, 1)).toBeNull();
    expect(heldPartPreviewStorage(service)).toMatchObject({ parts: null, partPngBytes: 0 });
    expect(rasterCount).toBe(3);
    service.close();
  });

  it('does not hold a plan or batch for an invalid Scene target', async () => {
    const data = await fixture();
    const { previewService } = rasterizerFor(data);

    const response = await previewService.preview({
      ...request(1),
      target: { renderTargetId: 'fla-render-target-missing000000', selectedFrameIndex: 0 },
    });

    expect(response.ok).toBe(false);
    if (response.ok) throw new Error('Expected invalid target rejection');
    expect(response.error.code).toBe('TARGET_NOT_FOUND');
    expect(heldPartPreviewStorage(previewService)).toBeNull();
    previewService.close();
  });

  it.each(['scene', 'graphic'] as const)('returns the native image when %s Part PNGs exceed the reassembly budget', async (kind) => {
    const data = await fixture(true, 'parts', false, DEFAULT_SCENE_MATRICES, 'MyGraphic', undefined, true);
    const renderTargetId = kind === 'graphic' ? data.graphicTargetId : data.targetId;
    if (!renderTargetId) throw new Error('Expected a fixture target');
    const calls: FlaStaticSnapshotRasterizeInput[] = [];
    const rasterizer: FlaStaticSnapshotRasterizer = {
      async rasterize(input) {
        calls.push(input);
        const pngBytes = calls.length === 2
          ? makePngWithTextChunk(
              input.width,
              input.height,
              29,
              FLA_PART_PREVIEW_LIMITS.maxCompositionInputBytes + 1,
            )
          : makePng(input.width, input.height, calls.length * 31);
        return { pngBytes, width: input.width, height: input.height, pixelCount: input.pixelCount };
      },
      cancel: vi.fn(() => true),
      close: vi.fn(),
    };
    const previewService = new FlaPartPreviewService({
      flaImportService: data.flaImportService,
      renderSession: data.renderSession as never,
      rasterizer,
      wallTimeMs: 10_000,
    });
    const previewRequest = { ...request(1), target: { renderTargetId, selectedFrameIndex: 0 } };

    const response = await previewService.preview(previewRequest);

    expect(response.ok).toBe(true);
    if (!response.ok || response.capability !== 'WHOLE_IMAGE_ONLY') {
      throw new Error('Expected bounded PNG output to fall back to the native whole image');
    }
    expect(response.reason).toContain('independent PNGs exceed the bounded reassembly input budget');
    expect(response.partPreviews).toEqual([]);
    expect(response.reassembledPreview).toBeNull();
    expect(response.metrics.unitCount).toBe(0);
    expect(response.metrics.rasterCount).toBe(2);
    expect(calls).toHaveLength(2);
    const retained = previewService.getPreparedBatch(response.planId, SESSION_ID, 1);
    if (kind === 'graphic') {
      expect(response.canCreateWholeImageCharacter).toBe(true);
      expect(retained?.wholeImage?.sha256).toBe(response.nativePreview.sha256);
    } else {
      expect(response.canCreateWholeImageCharacter).toBeUndefined();
      expect(retained).toBeNull();
    }
    expect(heldPartPreviewStorage(previewService)).toMatchObject({ parts: null, partPngBytes: 0 });
    previewService.close();
  }, 15_000);

  it('keeps an open EditorProjectStore snapshot unchanged after success, cancellation, and failure', async () => {
    const projectStore = new EditorProjectStore();
    const project = migrateProject(exampleProject);
    projectStore.open('D:\\PandaStage-Acceptance\\issue906-f1-02-project-fixture', project);
    projectStore.updateProject({ ...project, name: `${project.name} with a pending edit` });
    const before = projectStateSnapshot(projectStore);
    expect(before).toMatchObject({
      projectInstanceId: 1,
      revision: 1,
      dirty: true,
      historyUndoCount: 1,
      historyRedoCount: 0,
      characterCount: 1,
      assetCount: 4,
      imageAssetCount: 3,
    });

    const data = await fixture();
    const rasterCounter = { count: 0, cancellationReject: null as ((error: Error) => void) | null };
    const rasterizer: FlaStaticSnapshotRasterizer = {
      rasterize(input) {
        rasterCounter.count += 1;
        if (rasterCounter.count === 5) {
          return new Promise((_resolve, reject) => { rasterCounter.cancellationReject = reject; });
        }
        const pngBytes = makePng(input.width, input.height, rasterCounter.count * 19);
        return Promise.resolve({ pngBytes, width: input.width, height: input.height, pixelCount: input.pixelCount });
      },
      cancel() {
        rasterCounter.cancellationReject?.(new Error('controlled project-state cancellation'));
        return true;
      },
      close() {},
    };
    const previewService = new FlaPartPreviewService({
      flaImportService: data.flaImportService,
      renderSession: data.renderSession as never,
      rasterizer,
      wallTimeMs: 10_000,
    });
    const sourceHashBefore = createHash('sha256').update(data.bytes).digest('hex');

    const success = await previewService.preview({
      ...request(1),
      target: { renderTargetId: data.targetId, selectedFrameIndex: 0 },
    });
    expect(success.ok).toBe(true);
    if (!success.ok || success.capability !== 'EDITABLE_PARTS_READY') {
      throw new Error('Expected a completed editable preview for the project-state fixture');
    }
    expect(previewService.getPreparedBatch(success.planId, SESSION_ID, 1)).not.toBeNull();
    expect(projectStateSnapshot(projectStore)).toEqual(before);
    expect(previewService.cancel(cancelRequest(success.requestId))).toMatchObject({
      accepted: true,
      cancelledRequestId: success.requestId,
    });
    expect(previewService.getPlan(success.planId, SESSION_ID, 1)).toBeNull();
    expect(previewService.getPreparedBatch(success.planId, SESSION_ID, 1)).toBeNull();
    expect(heldPartPreviewStorage(previewService)).toBeNull();
    expect(projectStateSnapshot(projectStore)).toEqual(before);

    const cancellationRequest = {
      ...request(2),
      target: { renderTargetId: data.targetId, selectedFrameIndex: 0 },
    };
    const cancellationPromise = previewService.preview(cancellationRequest);
    await vi.waitFor(() => expect(rasterCounter.cancellationReject).not.toBeNull());
    expect(previewService.cancel({
      format: 'fla-part-preview-cancel',
      version: 1,
      requestId: cancellationRequest.requestId,
      sessionId: SESSION_ID,
      generation: 2,
    }).accepted).toBe(true);
    const cancelled = await cancellationPromise;
    expect(cancelled.ok).toBe(false);
    if (cancelled.ok) throw new Error('Expected cancelled preview');
    expect(cancelled.error.code).toBe('RENDER_CANCELLED');
    expect(heldPartPreviewStorage(previewService)).toBeNull();
    expect(projectStateSnapshot(projectStore)).toEqual(before);
    previewService.close();

    const failureData = await fixture(true, 'visible-text');
    const failedPreview = rasterizerFor(failureData).previewService;
    const failure = await failedPreview.preview({
      ...request(1),
      target: { renderTargetId: failureData.targetId, selectedFrameIndex: 0 },
    });
    expect(failure.ok).toBe(false);
    if (failure.ok) throw new Error('Expected unsupported-content failure');
    expect(failure.error.code).toBe('UNSUPPORTED_SOURCE');
    expect(projectStateSnapshot(projectStore)).toEqual(before);
    expect(createHash('sha256').update(data.bytes).digest('hex')).toBe(sourceHashBefore);
    failedPreview.close();
  });

  it('rejects stale generations and cancels the active sandbox raster job', async () => {
    const data = await fixture();
    const pending = new Map<string, (error: Error) => void>();
    const cancelled: string[] = [];
    const rasterizer: FlaStaticSnapshotRasterizer = {
      rasterize(input) {
        return new Promise((_resolve, reject) => pending.set(input.requestId, reject));
      },
      cancel(requestId) {
        cancelled.push(requestId);
        pending.get(requestId)?.(new Error('cancelled by test'));
        return true;
      },
      close() {},
    };
    const previewService = new FlaPartPreviewService({
      flaImportService: data.flaImportService,
      renderSession: data.renderSession as never,
      rasterizer,
      wallTimeMs: 10_000,
    });
    const firstRequest = { ...request(1), target: { renderTargetId: data.targetId, selectedFrameIndex: 0 } };
    const firstPromise = previewService.preview(firstRequest);
    await vi.waitFor(() => expect(pending.size).toBe(1));
    const cancelResult = previewService.cancel({
      format: 'fla-part-preview-cancel',
      version: 1,
      requestId: firstRequest.requestId,
      sessionId: SESSION_ID,
      generation: 1,
    });
    expect(cancelResult.accepted).toBe(true);
    const cancelledResponse = await firstPromise;
    expect(cancelledResponse.ok).toBe(false);
    if (cancelledResponse.ok) throw new Error('Expected cancelled response');
    expect(cancelledResponse.status).toBe('CANCELLED');
    expect(cancelled).toHaveLength(1);
    expect(heldPartPreviewStorage(previewService)).toBeNull();

    const stale = await previewService.preview(firstRequest);
    expect(stale.ok).toBe(false);
    if (stale.ok) throw new Error('Expected stale generation rejection');
    expect(stale.error.code).toBe('STALE_GENERATION');
    previewService.close();
  });

  it('cancels a completed held batch by request ID alone and rejects stale identity', async () => {
    const data = await fixture();
    const { previewService } = rasterizerFor(data);
    const previewRequest = { ...request(1), target: { renderTargetId: data.targetId, selectedFrameIndex: 0 } };
    const response = await previewService.preview(previewRequest);
    expect(response.ok).toBe(true);
    if (!response.ok || response.capability !== 'EDITABLE_PARTS_READY') {
      throw new Error('Expected a completed editable preview');
    }
    expect(previewService.getPreparedBatch(response.planId, SESSION_ID, 1)).not.toBeNull();

    expect(previewService.cancel(cancelRequest('90700000-0000-4000-8000-000000000001', SESSION_ID, 1)))
      .toEqual({ accepted: false });
    expect(previewService.cancel(cancelRequest(previewRequest.requestId, SESSION_ID, 2)))
      .toEqual({ accepted: false });
    expect(previewService.cancel(cancelRequest(previewRequest.requestId, SECOND_SESSION_ID, 1)))
      .toEqual({ accepted: false });
    expect(previewService.getPreparedBatch(response.planId, SESSION_ID, 1)).not.toBeNull();

    expect(previewService.cancel(cancelRequest(previewRequest.requestId))).toEqual({
      accepted: true,
      cancelledRequestId: previewRequest.requestId,
    });
    expect(previewService.getPlan(response.planId, SESSION_ID, 1)).toBeNull();
    expect(previewService.getPreparedBatch(response.planId, SESSION_ID, 1)).toBeNull();
    expect(heldPartPreviewStorage(previewService)).toBeNull();
    expect(previewService.cancel(cancelRequest(previewRequest.requestId))).toEqual({ accepted: false });
    previewService.close();
  });

  it('replaces completed batches on same-session and cross-session previews', async () => {
    const data = await fixture();
    data.registerSession(SECOND_SESSION_ID);
    const { calls, previewService } = rasterizerFor(data);

    const firstRequest = { ...request(1), target: { renderTargetId: data.targetId, selectedFrameIndex: 0 } };
    const first = await previewService.preview(firstRequest);
    expect(first.ok).toBe(true);
    if (!first.ok || first.capability !== 'EDITABLE_PARTS_READY') throw new Error('Expected first Part batch');
    expect(previewService.getPreparedBatch(first.planId, SESSION_ID, 1)).not.toBeNull();

    const sameSessionRequest = { ...request(2), target: firstRequest.target };
    const sameSession = await previewService.preview(sameSessionRequest);
    expect(sameSession.ok).toBe(true);
    if (!sameSession.ok || sameSession.capability !== 'EDITABLE_PARTS_READY') {
      throw new Error('Expected same-session replacement Part batch');
    }
    expect(previewService.getPreparedBatch(first.planId, SESSION_ID, 1)).toBeNull();
    expect(previewService.getPreparedBatch(sameSession.planId, SESSION_ID, 2)).not.toBeNull();
    expect(heldPartPreviewStorage(previewService)?.parts).toHaveLength(2);

    const crossSessionRequest = {
      ...request(1, SECOND_SESSION_ID, '90700000-0000-4000-8000-000000000002'),
      target: firstRequest.target,
    };
    const crossSession = await previewService.preview(crossSessionRequest);
    expect(crossSession.ok).toBe(true);
    if (!crossSession.ok || crossSession.capability !== 'EDITABLE_PARTS_READY') {
      throw new Error('Expected cross-session replacement Part batch');
    }
    expect(previewService.getPreparedBatch(sameSession.planId, SESSION_ID, 2)).toBeNull();
    expect(previewService.getPreparedBatch(crossSession.planId, SECOND_SESSION_ID, 1)?.identity).toMatchObject({
      requestId: crossSessionRequest.requestId,
      sessionId: SECOND_SESSION_ID,
      generation: 1,
    });
    expect(heldPartPreviewStorage(previewService)?.parts).toHaveLength(2);
    expect(calls).toHaveLength(12);
    previewService.close();
    expect(heldPartPreviewStorage(previewService)).toBeNull();
  });

  it('replaces an active generation across Scene targets and ignores its late raster result', async () => {
    const data = await fixture(true, 'parts', true);
    if (!data.secondTargetId) throw new Error('Expected second Scene target');
    const staleRaster = { complete: null as (() => void) | null };
    const cancelled: string[] = [];
    const rasterizer: FlaStaticSnapshotRasterizer = {
      rasterize(input) {
        if (!staleRaster.complete) {
          return new Promise((resolve) => {
            staleRaster.complete = () => resolve({
              pngBytes: makePng(input.width, input.height, 11),
              width: input.width,
              height: input.height,
              pixelCount: input.pixelCount,
            });
          });
        }
        const pngBytes = makePng(input.width, input.height, 17);
        return Promise.resolve({ pngBytes, width: input.width, height: input.height, pixelCount: input.pixelCount });
      },
      cancel(requestId) {
        cancelled.push(requestId);
        return true;
      },
      close() {},
    };
    const previewService = new FlaPartPreviewService({
      flaImportService: data.flaImportService,
      renderSession: data.renderSession as never,
      rasterizer,
      wallTimeMs: 10_000,
    });
    const firstRequest = { ...request(1), target: { renderTargetId: data.targetId, selectedFrameIndex: 0 } };
    const stalePromise = previewService.preview(firstRequest);
    await vi.waitFor(() => expect(staleRaster.complete).not.toBeNull());

    const replacementRequest = {
      ...request(2),
      target: { renderTargetId: data.secondTargetId, selectedFrameIndex: 0 },
    };
    const replacementPromise = previewService.preview(replacementRequest);
    const staleResponse = await stalePromise;
    expect(staleResponse.ok).toBe(false);
    if (staleResponse.ok) throw new Error('Expected superseded Scene response');
    expect(staleResponse.error.code).toBe('RENDER_CANCELLED');
    expect(cancelled).toHaveLength(1);

    const replacement = await replacementPromise;
    expect(replacement.ok).toBe(true);
    if (!replacement.ok || replacement.status !== 'PREVIEW_READY') throw new Error('Expected replacement preview');
    expect(previewService.getPlan(replacement.planId, SESSION_ID, 2)).not.toBeNull();
    expect(previewService.getPreparedBatch(replacement.planId, SESSION_ID, 2)).not.toBeNull();

    staleRaster.complete?.();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(previewService.getPlan(replacement.planId, SESSION_ID, 2)).not.toBeNull();
    expect(previewService.getPreparedBatch(replacement.planId, SESSION_ID, 2)).not.toBeNull();
    previewService.close();
  });

  it('settles a batch timeout and cancels its current raster request', async () => {
    const data = await fixture();
    const pending = new Map<string, (error: Error) => void>();
    const cancelled: string[] = [];
    const rasterizer: FlaStaticSnapshotRasterizer = {
      rasterize(input) {
        return new Promise((_resolve, reject) => pending.set(input.requestId, reject));
      },
      cancel(requestId) {
        cancelled.push(requestId);
        pending.get(requestId)?.(new Error('cancelled by timeout'));
        return true;
      },
      close() {},
    };
    const previewService = new FlaPartPreviewService({
      flaImportService: data.flaImportService,
      renderSession: data.renderSession as never,
      rasterizer,
      wallTimeMs: 30,
    });
    const previewRequest = { ...request(1), target: { renderTargetId: data.targetId, selectedFrameIndex: 0 } };

    const response = await previewService.preview(previewRequest);

    expect(response.ok).toBe(false);
    if (response.ok) throw new Error('Expected timeout response');
    expect(response.error.code).toBe('RENDER_TIMEOUT');
    expect(cancelled).toHaveLength(1);
    expect(heldPartPreviewStorage(previewService)).toBeNull();
    previewService.close();
  });

  it('expires the Main-held plan', async () => {
    const data = await fixture();
    let now = new Date('2026-10-31T00:00:00.000Z');
    const service = new FlaPartPreviewService({
      flaImportService: data.flaImportService,
      renderSession: data.renderSession as never,
      rasterizer: {
        async rasterize(input) {
          const pngBytes = makePng(input.width, input.height, 7);
          return { pngBytes, width: input.width, height: input.height, pixelCount: input.pixelCount };
        },
        cancel: vi.fn(() => true),
        close() {},
      },
      now: () => now,
      wallTimeMs: 10_000,
    });
    const previewRequest = { ...request(1), target: { renderTargetId: data.targetId, selectedFrameIndex: 0 } };
    const response = await service.preview(previewRequest);
    expect(response.ok).toBe(true);
    if (!response.ok || response.status !== 'PREVIEW_READY') throw new Error('Expected preview plan');
    if (response.capability !== 'EDITABLE_PARTS_READY') throw new Error('Expected retained Parts');
    expect(service.getPlan(response.planId)).not.toBeNull();
    expect(service.getPreparedBatch(response.planId, SESSION_ID, 1)).not.toBeNull();
    expect(heldPartPreviewStorage(service)?.partPngBytes).toBeGreaterThan(0);
    now = new Date(now.getTime() + 6 * 60_000);
    expect(service.getPlan(response.planId)).toBeNull();
    expect(service.getPreparedBatch(response.planId, SESSION_ID, 1)).toBeNull();
    expect(heldPartPreviewStorage(service)).toBeNull();
    service.close();
  });

  it.each(['inspection-session release', 'project context change', 'service close'] as const)(
    'releases the Main-held Part PNG bytes on %s',
    async (invalidation) => {
      const data = await fixture();
      const { previewService } = rasterizerFor(data);
      const response = await previewService.preview({
        ...request(1),
        target: { renderTargetId: data.targetId, selectedFrameIndex: 0 },
      });
      expect(response.ok).toBe(true);
      if (!response.ok || response.capability !== 'EDITABLE_PARTS_READY') {
        throw new Error('Expected a completed editable Part batch');
      }
      expect(previewService.getPreparedBatch(response.planId, SESSION_ID, 1)).not.toBeNull();
      expect(heldPartPreviewStorage(previewService)?.partPngBytes).toBeGreaterThan(0);

      if (invalidation === 'inspection-session release') previewService.invalidateSession(SESSION_ID);
      else if (invalidation === 'project context change') previewService.invalidateAll();
      else previewService.close();

      expect(previewService.getPlan(response.planId, SESSION_ID, 1)).toBeNull();
      expect(previewService.getPreparedBatch(response.planId, SESSION_ID, 1)).toBeNull();
      expect(heldPartPreviewStorage(previewService)).toBeNull();
      previewService.close();
    },
  );
});
