import { FLA_SOURCE_LAYER_EVIDENCE_FRAME_LIMIT, type FlaGraphicSourceLayerRow, type FlaGraphicSourceLayerEvidence } from '../../domain/models/flaGraphicSourceEvidence';
import { multiplyAffineMatrices } from '../../shared/affine-matrix';
import { decodeFlaEdgeData, FLA_EDGE_COORDINATE_SCALE } from '../../shared/fla-edge-decoder';
/**
 * P0-C03 narrow Main-side adapter from the existing bounded XFL archive
 * reader's DOMTimeline/DOMLayer/DOMFrame display elements to the Panda-owned
 * C01 resolver input. XFL layer arrays are authored front/top to back/bottom;
 * this adapter converts them once to Panda's back-to-front painter order.
 * Within-layer elements retain their authored order. Graphic frame selection
 * adds Classic Motion interpolation and bounded solid-fill Shape Tween
 * interpolation. Masks use the same source frame and the bounded vector resolver.
 */

import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { FlaInstanceProjection } from '../../shared/fla-instance-projection';
import { invertAffineMatrix } from '../../shared/affine-matrix';
import { flaRgbaAttributeNames, readFlaRgbaTransform, type FlaRgbaTransform } from '../../shared/fla-instance-color';
import { readFlaScale9Grid, type FlaScale9Rect } from '../../shared/fla-scale9';
import {
  buildFlaTimelineFrameSpanIndex,
  findCoveringSpan,
  resolveFlaTimelineFrameSpan,
  type FlaNormalizedFrameSpan,
  type FlaTimelineFrameSpanMetadata,
  type FlaTimelineFrameSelection,
  type FlaTimelineFrameSpanIndex,
} from './fla-timeline-frame-span-resolver';
import {
  interpolateFlaClassicMotionInstanceTransform,
  type FlaMotionTweenRotation,
} from './fla-motion-tween-transform-interpolator';
import { evaluateFlaObjectMotion, parseFlaObjectMotion, type ObjectMotionPose } from './fla-object-motion';
import {
  analyzeMovieClipFrameScript,
  extractFlaXflScriptText,
  type MovieClipSymbolScriptAnalysis,
} from './fla-movieclip-script-analyzer';
import {
  evaluateFlaViewerClassicTweenProgress,
  type FlaViewerEasePoint,
  type FlaViewerTweenEase,
} from './fla-viewer-tween-evaluator';
import {
  FLA_DISPLAY_LIST_IDENTITY_MATRIX,
  type FlaDisplayListElement,
  type FlaDisplayListFrameFilter,
  type FlaInstanceFilter,
  type FlaDisplayListFrameContext,
  type FlaDisplayListMatrix,
  type FlaDisplayListRgbTransform,
  type FlaGraphicSymbolDefinition,
} from './fla-display-list-resolver';
import { localizeAbsoluteLeafMatrix as localizeSharedAbsoluteLeafMatrix } from '../../shared/affine-matrix';
import { parseXflBlendMode } from '../../shared/fla-blend-mode';
import { isSameXflMovieClip, xflPlacementSymbolType } from '../../shared/fla-xfl-symbol-type';
import { libraryItemKey, makeSymbolAliasIndex, resolveSymbolAlias, type SymbolAliasIndex } from '../../shared/fla-xfl-symbol-aliases';
import {
  FLA_STATIC_TEXT_LIMITS,
  type FlaStaticTextAlignment,
  type FlaStaticTextDescriptor,
  type FlaStaticTextRun,
} from '../../shared/fla-static-text';
import { ikContainerPlaybackLength, selectFlaGraphicFrameIndex } from './fla-nested-graphic-frame-selector';

const MAX_SOURCE_DISPLAY_NODES = 100_000;
const MAX_SOURCE_GROUP_DEPTH = 64;
const MAX_SHAPE_TWEEN_CURVES = 8_192;
const MAX_RIG_PARENT_DEPTH = 8;
const MAX_CLASSIC_MOTION_ROTATION_TURNS = 1_000_000;
const CLASSIC_MOTION_FRAME_ATTRIBUTES = new Set([
  'index',
  'duration',
  'tweenType',
  'motionTweenSnap',
  'keyMode',
  'motionTweenSync',
  'acceleration',
  'motionTweenRotate',
  'motionTweenRotateTimes',
  'parentLayerIndex',
  'rigPropagationMatrix',
  'frameZDepth',
]);
const CLASSIC_MOTION_INSTANCE_ATTRIBUTES = new Set([
  'libraryItemName',
  'selected',
  'symbolType',
  'centerPoint3DX',
  'centerPoint3DY',
  'centerPoint3DZ',
  'loop',
  'firstFrame',
  'lastFrame',
  'name',
  'blendMode',
]);
const UNSUPPORTED_MOTION_METADATA_TAGS = new Set([
  'motionobject',
  'motionpath',
  'domtween',
  'animationcore',
  'motionobjectxml',
]);
const UNSUPPORTED_MOTION_METADATA_ATTRIBUTES = new Set([
  'easein',
  'easeout',
  'motionpath',
  'orienttopath',
  'rotate',
  'rotatedirection',
  'rotationdirection',
  'tweeneasing',
]);

interface XmlToken {
  readonly start: number;
  readonly end: number;
  readonly name: string;
  readonly closing: boolean;
  readonly selfClosing: boolean;
  readonly attributes: Readonly<Record<string, string>>;
}

export interface FlaXflElementBlock {
  readonly name: string;
  readonly attributes: Readonly<Record<string, string>>;
  readonly xml: string;
}

export interface FlaXflTimelineDescriptor {
  readonly index: number;
  readonly name: string;
  readonly frameCount: number;
  /** Additional playback samples while a one-frame scene stays on frame zero. */
  readonly playbackFrameCount?: number;
  readonly firstObjectMotionFrameIndex?: number;
  readonly laterCoverFrameIndices?: readonly number[];
  readonly frameSpanIndex?: FlaTimelineFrameSpanIndex<FlaXflElementBlock>;
  readonly xml: string;
  readonly frameContext: FlaDisplayListFrameContext;
}

export interface FlaXflGraphicSymbolDescriptor extends FlaGraphicSymbolDefinition {
  readonly sourceLibraryItemName: string;
  readonly userLabel: string;
  readonly frameCount: number;
  readonly frameSpanIndex: FlaTimelineFrameSpanIndex<FlaXflElementBlock>;
  readonly hasNestedSymbol: boolean;
  readonly hasPotentialDisplayElements: boolean;
  readonly isolatedHiddenLayer?: true;
  readonly timelineXml: string;
  readonly movieClipHasScript?: boolean;
  readonly movieClipStopFrames?: readonly number[];
}

export interface FlaStaticSnapshotDisplaySource {
  readonly sourceFrameRate?: number;
  readonly stageWidth: number;
  readonly stageHeight: number;
  readonly sceneTimelines: readonly FlaXflTimelineDescriptor[];
  readonly graphicSymbols: readonly FlaXflGraphicSymbolDescriptor[];
  readonly movieClipSymbols?: ReadonlyMap<string, FlaXflGraphicSymbolDescriptor>;
  readonly symbols: ReadonlyMap<string, FlaGraphicSymbolDefinition>;
  readonly shapeBlocks: ReadonlyMap<string, string>;
  readonly staticTextBlocks?: ReadonlyMap<string, FlaStaticTextDescriptor>;
  /** Restore base-source parsing state before resolving a cached frame-zero context. */
  resetFrameBuildState(): void;
  /** Build an already-selected Scene frame without changing symbol frame semantics. */
  buildSceneFrameContext(
    timelineXml: string,
    frameIndex: number,
    scope: string,
  ): FlaStaticSnapshotDisplaySourceResult<FlaDisplayListFrameContext>;
  /** Resolve a Graphic's authored frame span before the P0 display-list path. */
  buildGraphicFrameContext(
    timelineXml: string,
    frameSpanIndex: FlaTimelineFrameSpanIndex<FlaXflElementBlock>,
    frameIndex: number,
    scope: string,
    options?: { readonly onRigMatrixComputed?: (layerIndex: number, frameIndex: number) => void },
  ): FlaStaticSnapshotDisplaySourceResult<FlaDisplayListFrameContext>;
}

export type FlaStaticSnapshotDisplaySourceFailure = {
  readonly ok: false;
  readonly code: 'BUDGET_EXCEEDED' | 'RENDER_FAILED';
  readonly message: string;
};

export type FlaStaticSnapshotDisplaySourceResult<T> =
  | { readonly ok: true; readonly value: T }
  | FlaStaticSnapshotDisplaySourceFailure;

type IkPoseFailure = { readonly ok: false; readonly code: 'UNSUPPORTED_IK_POSE'; readonly message: string };
type LayerSampleResult<T> = FlaStaticSnapshotDisplaySourceResult<T> | IkPoseFailure;

export type FlaStaticSnapshotDisplaySourceBuildResult =
  | { readonly ok: true; readonly source: FlaStaticSnapshotDisplaySource }
  | FlaStaticSnapshotDisplaySourceFailure;

interface SourceBuildState {
  readonly shapeBlocks: Map<string, string>;
  readonly staticTextBlocks: Map<string, FlaStaticTextDescriptor>;
  readonly sourceFps: number;
  readonly perspective: Pick<FlaInstanceProjection, 'focalLength' | 'vanishingX' | 'vanishingY'>;
  readonly objectMotionCurves: WeakMap<FlaXflElementBlock, ReturnType<typeof parseFlaObjectMotion>>;
  readonly ikPoses: WeakMap<FlaXflElementBlock, LayerSampleResult<readonly FlaDisplayListMatrix[]>>;
  symbolAliases: SymbolAliasIndex;
  readonly movieClipNames: Set<string>;
  readonly ikContainerNames: Set<string>;
  visitedNodeCount: number;
}

interface MatrixReadResult {
  readonly ok: true;
  readonly present: boolean;
  readonly matrix: FlaDisplayListMatrix;
}

type MatrixReadFailure = FlaStaticSnapshotDisplaySourceFailure;

function fail<Code extends FlaStaticSnapshotDisplaySourceFailure['code'] | IkPoseFailure['code']>(
  code: Code,
  message: string,
): { readonly ok: false; readonly code: Code; readonly message: string } {
  return { ok: false, code, message };
}

function decodeXmlEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/giu, (entity, name: string) => {
    const normalized = name.toLowerCase();
    if (normalized === 'amp') return '&';
    if (normalized === 'lt') return '<';
    if (normalized === 'gt') return '>';
    if (normalized === 'quot') return '"';
    if (normalized === 'apos') return "'";
    const codePoint = normalized.startsWith('#x')
      ? Number.parseInt(normalized.slice(2), 16)
      : Number.parseInt(normalized.slice(1), 10);
    if (!Number.isSafeInteger(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) return entity;
    try {
      return String.fromCodePoint(codePoint);
    } catch {
      return entity;
    }
  });
}

function findTagEnd(xml: string, start: number): number {
  for (let index = start + 1; index < xml.length; index += 1) {
    const char = xml[index];
    if (char === '"' || char === "'") {
      // Edge paths can occupy most of the document. Skip quoted values in
      // one native scan, preserving literal '>' and the opposite quotation.
      index = xml.indexOf(char, index + 1);
      if (index < 0) return -1;
      continue;
    }
    if (char === '>') return index + 1;
  }
  return -1;
}

function parseTagToken(xml: string, start: number, readAttributes = true): XmlToken | null {
  if (xml[start] !== '<') return null;
  if (xml.startsWith('<!--', start)) {
    const end = xml.indexOf('-->', start + 4);
    return end < 0 ? null : {
      start,
      end: end + 3,
      name: '',
      closing: false,
      selfClosing: true,
      attributes: {},
    };
  }
  if (xml.startsWith('<![CDATA[', start)) {
    const end = xml.indexOf(']]>', start + 9);
    return end < 0 ? null : {
      start,
      end: end + 3,
      name: '',
      closing: false,
      selfClosing: true,
      attributes: {},
    };
  }
  if (xml.startsWith('<?', start)) {
    const end = xml.indexOf('?>', start + 2);
    return end < 0 ? null : {
      start,
      end: end + 2,
      name: '',
      closing: false,
      selfClosing: true,
      attributes: {},
    };
  }
  if (xml.startsWith('<!', start)) {
    const end = findTagEnd(xml, start);
    return end < 0 ? null : {
      start,
      end,
      name: '',
      closing: false,
      selfClosing: true,
      attributes: {},
    };
  }

  const end = findTagEnd(xml, start);
  if (end < 0) return null;
  const body = xml.slice(start + 1, end - 1).trim();
  const closing = body.startsWith('/');
  const content = closing ? body.slice(1).trim() : body;
  const nameMatch = content.match(/^([^\s/>]+)/u);
  if (!nameMatch) return null;
  const name = nameMatch[1] as string;
  const selfClosing = !closing && content.endsWith('/');
  // Subtree-boundary scans need only structural tokens. Re-decoding every
  // descendant's attributes for each ancestor dominates large gradient inputs.
  // Keep quote-aware tag boundaries and nesting checks identical in both paths.
  if (!readAttributes) return { start, end, name, closing, selfClosing, attributes: {} };
  const attributeText = content.slice(name.length, selfClosing ? -1 : undefined);
  const attributes: Record<string, string> = {};
  const attributePattern = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu;
  for (const match of attributeText.matchAll(attributePattern)) {
    const key = match[1];
    if (!key) continue;
    attributes[key] = decodeXmlEntities((match[2] ?? match[3] ?? '') as string);
  }
  return { start, end, name, closing, selfClosing, attributes };
}

function nextTagToken(xml: string, from: number, readAttributes = true): XmlToken | null {
  let cursor = from;
  for (;;) {
    const start = xml.indexOf('<', cursor);
    if (start < 0) return null;
    const token = parseTagToken(xml, start, readAttributes);
    if (!token) return null;
    if (token.name) return token;
    cursor = token.end;
  }
}

function matchingElementEnd(xml: string, opening: XmlToken): number {
  if (opening.selfClosing) return opening.end;
  let depth = 1;
  let cursor = opening.end;
  while (cursor < xml.length) {
    const token = nextTagToken(xml, cursor, false);
    if (!token) return -1;
    if (token.name === opening.name) {
      if (token.closing) depth -= 1;
      else if (!token.selfClosing) depth += 1;
      if (depth === 0) return token.end;
    }
    cursor = token.end;
  }
  return -1;
}

function firstElementToken(xml: string, name?: string): XmlToken | null {
  let cursor = 0;
  while (cursor < xml.length) {
    const token = nextTagToken(xml, cursor);
    if (!token) return null;
    if (!token.closing && (!name || token.name === name)) return token;
    cursor = token.end;
  }
  return null;
}

// Nested timelines commonly read the very same XML for every pose, both
// for painting and for authoring. Reuse immutable children for one batch
// only. No display state, transforms, frame indices or failures are shared.
type XflFrameCache = {
  rows: Map<string, { parent: string; children: readonly FlaXflElementBlock[] }>;
  slices: Map<string, string>;
  chars: number;
  nodes: number;
};
const frameCache = new AsyncLocalStorage<XflFrameCache>();

// Separate IPC calls for the same hover may share a bounded, short-lived batch.
export function createFlaFrameCache() {
  const cache: XflFrameCache = { rows: new Map(), slices: new Map(), chars: 0, nodes: 0 };
  return <T>(work: () => T): T => frameCache.run(cache, work);
}

export function currentFlaFrameBatch(): object | undefined {
  return frameCache.getStore();
}

/** Exact child XML already charged to this frame batch, if any. */
export function retainedFlaXflSlice(xml: string): string | undefined {
  return frameCache.getStore()?.slices.get(xml);
}

export async function withFlaFrameCache<T>(work: () => Promise<T>): Promise<T> {
  const cache: XflFrameCache = { rows: new Map(), slices: new Map(), chars: 0, nodes: 0 };
  try { return await frameCache.run(cache, work); }
  finally { cache.rows.clear(); cache.slices.clear(); }
}

/** Returns up to maxChildren immediate children, skipping each complete subtree. */
export function getFlaXflDirectChildren(
  elementXml: string,
  parentName: string,
  maxChildren = Infinity,
): readonly FlaXflElementBlock[] {
  const cache = maxChildren === Infinity ? frameCache.getStore() : undefined;
  if (!cache) return scanDirectChildren(elementXml, parentName, maxChildren);
  const held = cache.rows.get(elementXml);
  if (held?.parent === parentName) return held.children;
  // Each child is already retained as a slice of its parent's XML. Parse
  // that exact slice again without charging its bytes at every group depth.
  const slice = cache.slices.get(elementXml);
  const xml = slice ?? elementXml;
  const chars = slice === undefined ? xml.length : 0;
  const children = scanDirectChildren(xml, parentName, maxChildren);
  // When full, keep scanning normally. Explicit limits always use the scanner.
  if (!held && children.length && cache.chars + chars <= 16 * 1024 * 1024 &&
    cache.nodes + children.length <= 32_768) {
    cache.chars += chars;
    cache.nodes += children.length;
    cache.rows.set(xml, { parent: parentName, children });
    for (const child of children) cache.slices.set(child.xml, child.xml);
  }
  return children;
}

function scanDirectChildren(elementXml: string, parentName: string, maxChildren: number): readonly FlaXflElementBlock[] {
  const opening = firstElementToken(elementXml, parentName);
  if (!opening) return [];
  const parentEnd = matchingElementEnd(elementXml, opening);
  if (parentEnd < 0) return [];
  const children: FlaXflElementBlock[] = [];
  let cursor = opening.end;
  while (cursor < parentEnd && children.length < maxChildren) {
    const token = nextTagToken(elementXml, cursor);
    if (!token || token.start >= parentEnd) break;
    if (token.closing) {
      cursor = token.end;
      continue;
    }
    const childEnd = matchingElementEnd(elementXml, token);
    if (childEnd < 0 || childEnd > parentEnd) return [];
    children.push({
      name: token.name,
      attributes: token.attributes,
      xml: elementXml.slice(token.start, childEnd),
    });
    cursor = childEnd;
  }
  return children;
}

function directChild(elementXml: string, parentName: string, childName: string): FlaXflElementBlock | undefined {
  return getFlaXflDirectChildren(elementXml, parentName).find((child) => child.name === childName);
}

function timelineBlocks(parentXml: string, parentName: string): readonly FlaXflElementBlock[] {
  const wrappers = getFlaXflDirectChildren(parentXml, parentName)
    .filter((child) => child.name === 'timelines' || child.name === 'timeline');
  const blocks = wrappers.flatMap((wrapper) =>
    getFlaXflDirectChildren(wrapper.xml, wrapper.name).filter((child) => child.name === 'DOMTimeline'),
  );
  return blocks;
}

function layersForTimeline(timelineXml: string): readonly FlaXflElementBlock[] {
  const wrapper = directChild(timelineXml, 'DOMTimeline', 'layers');
  return wrapper ? getFlaXflDirectChildren(wrapper.xml, 'layers').filter((child) => child.name === 'DOMLayer') : [];
}

function framesForLayer(layerXml: string): readonly FlaXflElementBlock[] {
  const wrapper = directChild(layerXml, 'DOMLayer', 'frames');
  return wrapper ? getFlaXflDirectChildren(wrapper.xml, 'frames').filter((child) => child.name === 'DOMFrame') : [];
}

function sourceLayerIsHidden(attributes: FlaXflElementBlock['attributes']): boolean {
  return attributes.visible === 'false' || attributes.isVisible === 'false';
}

function sourceLayerIsVisible(layer: FlaXflElementBlock, hierarchy: SourceLayerHierarchy): boolean {
  const layerType = layer.attributes.layerType?.toLowerCase();
  return !hierarchy.hiddenByFolder && !sourceLayerIsHidden(layer.attributes) &&
    layerType !== 'guide' && layerType !== 'folder' && layerType !== 'camera';
}

function nativeCameraEnabled(timelineXml: string): boolean {
  return !['false', '0'].includes(nextTagToken(timelineXml, 0)?.attributes.cameraLayerEnabled ?? '');
}

// The span index already owns the source frames. Keep the corresponding
// immutable layer list with it, without retaining a separate global XML key.
const indexedLayers = new WeakMap<FlaTimelineFrameSpanIndex<FlaXflElementBlock>,
  { xml: string; layers: readonly FlaXflElementBlock[] }>();

function timelineFrameSpanIndex(
  timelineXml: string,
): FlaStaticSnapshotDisplaySourceResult<FlaTimelineFrameSpanIndex<FlaXflElementBlock>> {
  const cameraEnabled = nativeCameraEnabled(timelineXml);
  const layers = layersForTimeline(timelineXml);
  const result = buildFlaTimelineFrameSpanIndex(
    layers.map((layer, index) => ({
      visible: sourceLayerIsVisible(layer, sourceLayerHierarchy(layers, index)),
      timingOnly: !cameraEnabled && layer.attributes.layerType?.toLowerCase() === 'camera',
      frames: framesForLayer(layer.xml).map((frame) => ({
        index: frame.attributes.index,
        duration: frame.attributes.duration,
        tweenType: frame.attributes.tweenType,
        sourceFrame: frame,
      })),
    })),
  );
  if (result.ok) {
    indexedLayers.set(result.index, { xml: timelineXml, layers });
    return { ok: true, value: result.index };
  }
  const code = result.code === 'FRAME_COUNT_LIMIT_EXCEEDED' ||
      result.code === 'FRAME_SPAN_BUDGET_EXCEEDED'
    ? 'BUDGET_EXCEEDED'
    : 'RENDER_FAILED';
  return fail(code, `Invalid XFL timeline frame spans: ${result.message}`);
}

function frameCountForTimeline(timelineXml: string): number {
  return Math.max(0, ...layersForTimeline(timelineXml).map((layer) => framesForLayer(layer.xml).length));
}

function readDirectMatrix(element: FlaXflElementBlock): MatrixReadResult | MatrixReadFailure {
  const matrixWrapper = directChild(element.xml, element.name, 'matrix');
  if (!matrixWrapper) {
    return { ok: true, present: false, matrix: FLA_DISPLAY_LIST_IDENTITY_MATRIX };
  }
  const matrixElement = getFlaXflDirectChildren(matrixWrapper.xml, 'matrix')
    .find((child) => child.name === 'Matrix');
  const attributes = matrixElement?.attributes ?? matrixWrapper.attributes;
  if (!matrixElement && Object.keys(attributes).length === 0) {
    return fail('RENDER_FAILED', `Malformed ${element.name} matrix`);
  }
  const parse = (key: string, fallback: number): number => {
    const raw = attributes[key];
    return raw === undefined ? fallback : Number(raw);
  };
  const matrix: FlaDisplayListMatrix = {
    a: parse('a', 1),
    b: parse('b', 0),
    c: parse('c', 0),
    d: parse('d', 1),
    tx: parse('tx', 0),
    ty: parse('ty', 0),
  };
  if (![matrix.a, matrix.b, matrix.c, matrix.d, matrix.tx, matrix.ty].every(Number.isFinite)) {
    return fail('RENDER_FAILED', `Non-finite ${element.name} matrix`);
  }
  return { ok: true, present: true, matrix };
}

function readDirectTransformationPoint(
  element: FlaXflElementBlock,
): { readonly x: number; readonly y: number } | null {
  const wrapper = directChild(element.xml, element.name, 'transformationPoint');
  if (!wrapper) return { x: 0, y: 0 };
  const point = getFlaXflDirectChildren(wrapper.xml, 'transformationPoint')
    .find((child) => child.name === 'Point');
  if (!point) return null;
  const x = Number(point.attributes.x ?? 0);
  const y = Number(point.attributes.y ?? 0);
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}

function inverse(matrix: FlaDisplayListMatrix): FlaDisplayListMatrix | null {
  const determinant = matrix.a * matrix.d - matrix.b * matrix.c;
  if (!Number.isFinite(determinant) || Math.abs(determinant) < 1e-12) return null;
  const a = matrix.d / determinant;
  const b = -matrix.b / determinant;
  const c = -matrix.c / determinant;
  const d = matrix.a / determinant;
  return {
    a,
    b,
    c,
    d,
    tx: -(a * matrix.tx + c * matrix.ty),
    ty: -(b * matrix.tx + d * matrix.ty),
  };
}

/** XFL leaf matrices are already absolute within their owning timeline. */
function localizeAbsoluteLeafMatrix(
  parentWorld: FlaDisplayListMatrix,
  sourceAbsolute: FlaDisplayListMatrix,
): FlaStaticSnapshotDisplaySourceResult<FlaDisplayListMatrix> {
  const localized = localizeSharedAbsoluteLeafMatrix(parentWorld, sourceAbsolute);
  return localized.ok
    ? { ok: true, value: localized.value }
    : fail('RENDER_FAILED', localized.message);
}

function elementIsVisible(attributes: Readonly<Record<string, string>>): boolean {
  return attributes.isVisible !== 'false' && attributes.visible !== 'false';
}

interface ElementParseContext {
  readonly scope: string;
  readonly parentWorld: FlaDisplayListMatrix;
  readonly depth: number;
  readonly path: string;
  readonly sourceParentFrameIndex: number;
  readonly sourceParentFrameSpanStart: number;
  readonly layerSpans?: readonly FlaNormalizedFrameSpan<FlaXflElementBlock>[];
  readonly sourceParentSpanTweenType?: string;
  readonly sourceParentMotionTweenSync?: boolean;
  readonly motionTweenEndpoint?: boolean;
  readonly unsupportedDisplayReasons: string[];
  readonly state: SourceBuildState;
}

interface ClassicMotionColorTransform {
  readonly alphaMultiplier?: number;
  readonly rgbTransform?: FlaDisplayListRgbTransform;
  readonly rgbaTransform?: FlaRgbaTransform;
  readonly tintRgb?: readonly [number, number, number];
}

type ClassicMotionColorParseResult =
  | { readonly ok: true; readonly transform: ClassicMotionColorTransform | null }
  | { readonly ok: false; readonly message: string };

function readSymbolColorTransform(
  target: FlaXflElementBlock,
  mode: 'classic-motion' | 'object-motion' | 'static' | 'frame',
): ClassicMotionColorParseResult {
  const supportsTint = mode === 'object-motion' || mode === 'static';
  const wrapperName = mode === 'frame' ? 'frameColor' : 'color';
  const colorWrappers = getFlaXflDirectChildren(target.xml, target.name)
    .filter((child) => child.name === wrapperName);
  if (colorWrappers.length === 0) return { ok: true, transform: null };
  const unsupported = (reason: string): ClassicMotionColorParseResult => ({
    ok: false,
    message: mode === 'object-motion' ? `对象补间的初始色彩无法读取（${reason}）`
      : `${mode === 'static' ? 'Static symbol' : 'Classic Motion'} contains unsupported Color data: ${reason}`,
  });
  if (colorWrappers.length !== 1) return unsupported('multiple color wrappers');
  const wrapper = colorWrappers[0]!;
  if (Object.keys(wrapper.attributes).length > 0) return unsupported('color wrapper has attributes');
  const values = getFlaXflDirectChildren(wrapper.xml, wrapper.name);
  const color = values[0];
  if (values.length !== 1 || color?.name !== 'Color' ||
      getFlaXflDirectChildren(color.xml, color.name).length !== 0) {
    return unsupported('malformed Color element structure');
  }

  const attributes = color.attributes;
  const names = Object.keys(attributes);
  if (mode === 'static' && names.some((name) => name !== 'alphaMultiplier' && flaRgbaAttributeNames.has(name))) {
    if (names.some((name) => !flaRgbaAttributeNames.has(name))) return unsupported('mixed explicit RGBA and legacy color modes');
    const rgbaTransform = readFlaRgbaTransform(attributes);
    return rgbaTransform ? { ok: true, transform: { rgbaTransform } } : unsupported('invalid RGBA color channels');
  }
  if (names.some((name) => name !== 'alphaMultiplier' && name !== 'brightness' &&
      !(supportsTint && (name === 'tintMultiplier' || name === 'tintColor')))) {
    return unsupported(`unsupported Color attribute combination: ${names.join(', ')}`);
  }
  let alphaMultiplier: number | undefined;
  if (attributes.alphaMultiplier !== undefined) {
    const rawAlpha = attributes.alphaMultiplier;
    alphaMultiplier = rawAlpha.trim() === '' ? Number.NaN : Number(rawAlpha);
    if (!Number.isFinite(alphaMultiplier) || alphaMultiplier < 0 || alphaMultiplier > 1) {
      return unsupported('alphaMultiplier must be finite and within 0..1');
    }
  }
  let rgbTransform: FlaDisplayListRgbTransform | undefined;
  let tintRgb: ClassicMotionColorTransform['tintRgb'];
  if (attributes.brightness !== undefined) {
    const rawBrightness = attributes.brightness;
    const brightness = rawBrightness === undefined || rawBrightness.trim() === ''
      ? Number.NaN
      : Number(rawBrightness);
    if (!Number.isFinite(brightness) || brightness < -1 || brightness > 1) {
      return unsupported('brightness must be finite and within -1..1');
    }
    rgbTransform = brightness >= 0
      ? { multiplier: 1 - brightness, offset: brightness * 255 }
      : { multiplier: 1 + brightness, offset: 0 };
  }
  if (supportsTint && (attributes.tintMultiplier !== undefined || attributes.tintColor !== undefined)) {
    const rawAmount = attributes.tintMultiplier?.trim();
    const amount = rawAmount ? Number(rawAmount) : Number.NaN;
    const tint = attributes.tintColor;
    if (rgbTransform || !Number.isFinite(amount) || amount < 0 || amount > 1 || !/^#[\da-f]{6}$/iu.test(tint ?? '')) {
      return unsupported('invalid tint');
    }
    const rgb = Number.parseInt(tint!.slice(1), 16);
    tintRgb = [rgb >>> 16, (rgb >>> 8) & 255, rgb & 255];
    rgbTransform = {
      multiplier: 1 - amount, offset: 0,
      channelOffsets: [tintRgb[0] * amount, tintRgb[1] * amount, tintRgb[2] * amount],
    };
  }
  if (mode === 'classic-motion' && names.length === 0) return unsupported('Color has no supported attributes');
  const effectiveAlpha = alphaMultiplier === 1 ? undefined : alphaMultiplier;
  const effectiveRgb = rgbTransform?.multiplier === 1 && rgbTransform.offset === 0
    ? undefined
    : rgbTransform;
  return {
    ok: true,
    transform: effectiveAlpha === undefined && effectiveRgb === undefined && tintRgb === undefined
      ? null
      : {
          ...(effectiveAlpha !== undefined ? { alphaMultiplier: effectiveAlpha } : {}),
          ...(effectiveRgb ? { rgbTransform: effectiveRgb } : {}),
          ...(tintRgb ? { tintRgb } : {}),
        },
  };
}

function extractElementInnerText(blockXml: string, tagName: string): string {
  const openEnd = blockXml.indexOf('>');
  if (openEnd < 0 || blockXml[openEnd - 1] === '/') return '';
  const closeToken = `</${tagName}>`;
  const closeStart = blockXml.lastIndexOf(closeToken);
  if (closeStart <= openEnd) return '';
  const raw = blockXml.slice(openEnd + 1, closeStart);
  const cdataMatch = /^\s*<!\[CDATA\[([\s\S]*)\]\]>\s*$/u.exec(raw);
  if (cdataMatch) return cdataMatch[1] ?? '';
  return decodeXmlEntities(raw);
}

function parseStaticTextColor(rawColor: string | undefined, rawAlpha: string | undefined): {
  readonly fillColor: string;
  readonly alpha: number;
} | null {
  let fillColor = '#000000';
  let alpha = 1;
  if (rawColor !== undefined && rawColor.trim() !== '') {
    const trimmed = rawColor.trim();
    if (/^#[0-9a-f]{6}$/iu.test(trimmed)) {
      fillColor = trimmed.toLowerCase();
    } else if (/^#[0-9a-f]{8}$/iu.test(trimmed)) {
      fillColor = trimmed.slice(0, 7).toLowerCase();
      alpha = Number.parseInt(trimmed.slice(7, 9), 16) / 255;
    } else if (/^#[0-9a-f]{3}$/iu.test(trimmed)) {
      fillColor = `#${trimmed[1]}${trimmed[1]}${trimmed[2]}${trimmed[2]}${trimmed[3]}${trimmed[3]}`.toLowerCase();
    } else {
      return null;
    }
  }
  if (rawAlpha !== undefined && rawAlpha.trim() !== '') {
    const parsedAlpha = Number(rawAlpha);
    if (!Number.isFinite(parsedAlpha) || parsedAlpha < 0 || parsedAlpha > 1) return null;
    alpha *= parsedAlpha;
  }
  return { fillColor, alpha: Math.max(0, Math.min(1, alpha)) };
}

function parseStaticTextDescriptor(
  element: FlaXflElementBlock,
): { readonly ok: true; readonly value: FlaStaticTextDescriptor | null } | { readonly ok: false; readonly reason: string } {
  const orientation = element.attributes.orientation?.trim().toLowerCase();
  if (orientation && orientation !== 'horizontal') {
    return { ok: false, reason: 'Vertical or non-horizontal static text is not supported yet' };
  }
  const left = element.attributes.left !== undefined ? Number(element.attributes.left) : 0;
  const width = element.attributes.width !== undefined ? Number(element.attributes.width) : 100;
  const height = element.attributes.height !== undefined ? Number(element.attributes.height) : 20;
  if (
    !Number.isFinite(left) || Math.abs(left) > FLA_STATIC_TEXT_LIMITS.maxBoxDimension ||
    !Number.isFinite(width) || width <= 0 || width > FLA_STATIC_TEXT_LIMITS.maxBoxDimension ||
    !Number.isFinite(height) || height <= 0 || height > FLA_STATIC_TEXT_LIMITS.maxBoxDimension
  ) {
    return { ok: false, reason: 'Static text box dimensions are invalid or exceed supported bounds' };
  }

  const textRunsContainer = directChild(element.xml, element.name, 'textRuns');
  const runNodes = textRunsContainer
    ? getFlaXflDirectChildren(textRunsContainer.xml, textRunsContainer.name).filter((n) => n.name === 'DOMTextRun')
    : [];
  if (runNodes.length > FLA_STATIC_TEXT_LIMITS.maxRunsPerText) {
    return { ok: false, reason: `Static text exceeds ${FLA_STATIC_TEXT_LIMITS.maxRunsPerText} runs` };
  }

  const runs: FlaStaticTextRun[] = [];
  let totalChars = 0;
  for (const runNode of runNodes) {
    const charactersNode = directChild(runNode.xml, runNode.name, 'characters');
    const characters = charactersNode ? extractElementInnerText(charactersNode.xml, charactersNode.name) : '';
    totalChars += characters.length;
    if (totalChars > FLA_STATIC_TEXT_LIMITS.maxCharsPerText) {
      return { ok: false, reason: `Static text exceeds ${FLA_STATIC_TEXT_LIMITS.maxCharsPerText} characters` };
    }

    const attrsContainer = directChild(runNode.xml, runNode.name, 'textAttrs');
    const attrsNode = attrsContainer ? directChild(attrsContainer.xml, attrsContainer.name, 'DOMTextAttrs') : undefined;
    const attrs = attrsNode?.attributes ?? {};

    const rawAlign = attrs.alignment?.trim().toLowerCase() ?? 'left';
    const alignment: FlaStaticTextAlignment =
      rawAlign === 'center' || rawAlign === 'right' || rawAlign === 'justify' ? rawAlign : 'left';

    const size = attrs.size !== undefined ? Number(attrs.size) : 12;
    if (!Number.isFinite(size) || size < FLA_STATIC_TEXT_LIMITS.minFontSize || size > FLA_STATIC_TEXT_LIMITS.maxFontSize) {
      return { ok: false, reason: 'Static text font size is invalid or exceeds supported bounds' };
    }
    const lineHeight = attrs.lineHeight !== undefined ? Number(attrs.lineHeight) : size * 1.2;
    if (!Number.isFinite(lineHeight) || lineHeight <= 0 || lineHeight > FLA_STATIC_TEXT_LIMITS.maxLineHeight) {
      return { ok: false, reason: 'Static text lineHeight is invalid or exceeds supported bounds' };
    }
    const lineSpacing = attrs.lineSpacing !== undefined ? Number(attrs.lineSpacing) : 0;
    if (!Number.isFinite(lineSpacing) || Math.abs(lineSpacing) > FLA_STATIC_TEXT_LIMITS.maxLineSpacing) {
      return { ok: false, reason: 'Static text lineSpacing is invalid or exceeds supported bounds' };
    }
    const letterSpacing = attrs.letterSpacing !== undefined ? Number(attrs.letterSpacing) : 0;
    if (!Number.isFinite(letterSpacing) || Math.abs(letterSpacing) > FLA_STATIC_TEXT_LIMITS.maxLetterSpacing) {
      return { ok: false, reason: 'Static text letterSpacing is invalid or exceeds supported bounds' };
    }
    const characterPosition = attrs.characterPosition;
    if (characterPosition !== undefined && characterPosition !== 'normal' &&
        characterPosition !== 'superscript' && characterPosition !== 'subscript') {
      return { ok: false, reason: 'Unsupported static text character position' };
    }
    const rotation = attrs.rotation === undefined || !attrs.rotation.trim() ? undefined : Number(attrs.rotation);
    if (rotation !== undefined && (!Number.isFinite(rotation) || Math.abs(rotation) > 360)) {
      return { ok: false, reason: 'Static text character rotation is out of bounds' };
    }

    const color = parseStaticTextColor(attrs.fillColor, attrs.alpha);
    if (!color) {
      return { ok: false, reason: 'Static text fill color or alpha is invalid' };
    }

    const parseOptionalBound = (raw: string | undefined): number | undefined | null => {
      if (raw === undefined || raw.trim() === '') return undefined;
      const n = Number(raw);
      return Number.isFinite(n) && Math.abs(n) <= FLA_STATIC_TEXT_LIMITS.maxBoxDimension ? n : null;
    };
    const leftMargin = parseOptionalBound(attrs.leftMargin);
    const rightMargin = parseOptionalBound(attrs.rightMargin);
    const indent = parseOptionalBound(attrs.indent);
    if (leftMargin === null || rightMargin === null || indent === null) {
      return { ok: false, reason: 'Static text margin or indent is invalid' };
    }

    const rawFace = attrs.face?.trim();
    runs.push({
      characters,
      alignment,
      size,
      lineHeight,
      lineSpacing,
      letterSpacing,
      ...(characterPosition ? { characterPosition } : {}),
      ...(rotation ? { rotation } : {}),
      ...(rawFace ? { face: rawFace.slice(0, FLA_STATIC_TEXT_LIMITS.maxFontFaceLength) } : {}),
      fillColor: color.fillColor,
      alpha: color.alpha,
      bold: attrs.bold === 'true',
      italic: attrs.italic === 'true',
      ...(attrs.underline === 'true' ? { underline: true } : {}),
      ...(leftMargin !== undefined ? { leftMargin } : {}),
      ...(rightMargin !== undefined ? { rightMargin } : {}),
      ...(indent !== undefined ? { indent } : {}),
    });
  }

  if (totalChars === 0) {
    return { ok: true, value: null };
  }
  return { ok: true, value: { left, width, height, runs } };
}

function readInstanceFilters(instance: FlaXflElementBlock, containerName = 'filters'): readonly FlaInstanceFilter[] | null {
  const container = directChild(instance.xml, instance.name, containerName);
  if (!container) return [];
  const nodes = getFlaXflDirectChildren(container.xml, container.name);
  if (nodes.length > 8) return null;
  const filters: FlaInstanceFilter[] = [];
  for (const node of nodes) {
    const kind = node.name === 'BlurFilter' ? 'blur' : node.name === 'GlowFilter' ? 'glow'
      : node.name === 'DropShadowFilter' ? 'dropShadow'
        : node.name === 'ColorMatrixFilter' || node.name === 'AdjustColorFilter' ? 'colorMatrix' : undefined;
    const attributes = node.attributes;
    const enabledValue = attributes.isEnabled ?? attributes.enabled;
    if (![undefined, 'true', '1', 'false', '0'].includes(enabledValue)) return null;
    const enabled = enabledValue !== 'false' && enabledValue !== '0';
    if (!kind) {
      if (enabled) return null;
      continue;
    }
    if (!enabled) {
      filters.push({ kind, enabled, blurX: 0, blurY: 0, color: '#000000', alpha: 0, strength: 0, distance: 0, angle: 0 });
      continue;
    }
    if (kind === 'colorMatrix') {
      const values = attributes.matrix?.trim().split(/[\s,]+/u).map(Number);
      if (Object.keys(attributes).some((name) => !['matrix', 'enabled', 'isEnabled'].includes(name)) ||
          getFlaXflDirectChildren(node.xml, node.name).length > 0 ||
          values?.length !== 20 || !values.every((value) => Number.isFinite(value) && Math.abs(value) <= 1024) ||
          values[19]! > 0) return null;
      filters.push({ kind, enabled, blurX: 0, blurY: 0, color: '#000000', alpha: 0, strength: 0, distance: 0, angle: 0, matrix: values });
      continue;
    }
    const allowed = ['isEnabled', 'enabled', 'blurX', 'blurY', 'quality'];
    if (kind !== 'blur') allowed.push('color', 'alpha', 'strength', 'inner', 'knockout');
    if (kind === 'dropShadow') allowed.push('distance', 'angle', 'hideObject');
    if (Object.keys(attributes).some((key) => !allowed.includes(key)) ||
        ['inner', 'knockout', 'hideObject'].some((key) =>
          ![undefined, 'false', '0', ...(kind === 'glow' && key !== 'hideObject' ? ['true', '1'] : [])].includes(attributes[key])) ||
        ![undefined, '1'].includes(attributes.quality) ||
        getFlaXflDirectChildren(node.xml, node.name).length > 0) return null;
    const numeric = (key: string, fallback: number) => {
      const raw = attributes[key];
      return raw === undefined ? fallback :
        /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(raw) ? Number(raw) : Number.NaN;
    };
    const blurX = numeric('blurX', 5);
    const blurY = numeric('blurY', 5);
    const alpha = numeric('alpha', 1);
    const strength = numeric('strength', 1);
    const distance = numeric('distance', kind === 'dropShadow' ? 5 : 0);
    const angle = numeric('angle', 45);
    const color = attributes.color ?? (kind === 'glow' ? '#FF0000' : '#000000');
    if (![blurX, blurY, alpha, strength, distance, angle].every(Number.isFinite) ||
        blurX < 0 || blurX > 255 || blurY < 0 || blurY > 255 ||
        alpha < 0 || alpha > 1 || strength < 0 || strength > 255 ||
        distance < 0 || distance > 255 || Math.abs(angle) > 360 ||
        !/^#[0-9a-f]{6}$/iu.test(color)) return null;
    const inner = kind === 'glow' && ['true', '1'].includes(attributes.inner ?? '');
    const knockout = kind === 'glow' && ['true', '1'].includes(attributes.knockout ?? '');
    filters.push({ kind, enabled, blurX, blurY, color, alpha, strength, distance, angle,
      ...(inner ? { inner } : {}), ...(knockout ? { knockout } : {}) });
  }
  return filters;
}

function readInstanceProjection(
  instance: FlaXflElementBlock, context: ElementParseContext,
  local: FlaDisplayListMatrix,
): FlaInstanceProjection | null | undefined {
  const attrs = instance.attributes;
  // centerPoint3DX/Y are ordinary 2D pivot metadata written by Animate on normal
  // 2D instances (including Classic Motion); only explicit 3D transform attributes
  // or a <matrix3D> child indicate a 3D instance projection.
  const transform3DNames = ['rotationX', 'rotationY', 'rotationZ', 'z', 'centerPoint3DZ'] as const;
  const hasMatrix3D = Boolean(directChild(instance.xml, instance.name, 'matrix3D'));
  if (!transform3DNames.some((key) => attrs[key] !== undefined)) return hasMatrix3D ? null : undefined;
  if (hasMatrix3D) return null;
  const read = (key: string, fallback: number) => {
    const value = attrs[key];
    return value === undefined ? fallback : value.trim() ? Number(value) : NaN;
  };
  const rotationX = read('rotationX', 0);
  const rotationY = read('rotationY', 0);
  const rotationZ = read('rotationZ', 0);
  // Explicit z takes precedence, including an authored zero.
  const depth = attrs.z !== undefined ? read('z', 0) : read('centerPoint3DZ', 0);
  if (![rotationX, rotationY, rotationZ].every((value) => Number.isFinite(value) && Math.abs(value) <= 36000) ||
      !Number.isFinite(depth)) return null;
  if (rotationX === 0 && rotationY === 0 && rotationZ === 0 && depth === 0) return undefined;
  if (context.motionTweenEndpoint) return null;
  let pivot: { pivotX: number; pivotY: number } | undefined;
  if (attrs.centerPoint3DX !== undefined || attrs.centerPoint3DY !== undefined) {
    const matrix = context.parentWorld;
    const inverse = invertAffineMatrix(matrix);
    if (!inverse) return null;
    const x = read('centerPoint3DX', matrix.a * local.tx + matrix.c * local.ty + matrix.tx);
    const y = read('centerPoint3DY', matrix.b * local.tx + matrix.d * local.ty + matrix.ty);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    pivot = { pivotX: inverse.a * x + inverse.c * y + inverse.tx, pivotY: inverse.b * x + inverse.d * y + inverse.ty };
  }
  return { ...context.state.perspective, depth, rotationX, rotationY, rotationZ, ...pivot };
}

function parseDisplayElements(
  container: FlaXflElementBlock,
  context: ElementParseContext,
): FlaStaticSnapshotDisplaySourceResult<readonly FlaDisplayListElement[]> {
  const children: FlaDisplayListElement[] = [];
  const sourceChildren = getFlaXflDirectChildren(container.xml, container.name);
  for (let index = 0; index < sourceChildren.length; index += 1) {
    const child = sourceChildren[index];
    if (!child) continue;
    if (!child.name.startsWith('DOM')) continue;
    context.state.visitedNodeCount += 1;
    if (context.state.visitedNodeCount > MAX_SOURCE_DISPLAY_NODES) {
      return fail('BUDGET_EXCEEDED', `XFL display source exceeds ${MAX_SOURCE_DISPLAY_NODES} nodes`);
    }
    if (!elementIsVisible(child.attributes)) continue;

    const path = `${context.path}/${index}`;
    if (child.name === 'DOMDynamicText' || child.name === 'DOMInputText' || child.name === 'DOMTLFText') {
      if (context.unsupportedDisplayReasons.length === 0) {
        context.unsupportedDisplayReasons.push(
          `Static preview does not support ${child.name} yet`,
        );
      }
      continue;
    }
    if (child.name !== 'DOMGroup' && child.name !== 'DOMShape' && child.name !== 'DOMStaticText' &&
        child.name !== 'DOMBitmapInstance' && child.name !== 'DOMSymbolInstance') {
      if (context.unsupportedDisplayReasons.length === 0) {
        context.unsupportedDisplayReasons.push(
          'Visible display content is outside the supported static preview subset',
        );
      }
      continue;
    }
    const matrixResult = readDirectMatrix(child);
    if (!matrixResult.ok) return matrixResult;
    if (child.name === 'DOMGroup') {
      const nextDepth = context.depth + 1;
      if (nextDepth > MAX_SOURCE_GROUP_DEPTH) {
        return fail('BUDGET_EXCEEDED', `XFL groups exceed recursion depth ${MAX_SOURCE_GROUP_DEPTH}`);
      }
      let groupLocalTransform = matrixResult.matrix;
      let groupWorld = context.parentWorld;
      if (matrixResult.present) {
        const localized = localizeAbsoluteLeafMatrix(context.parentWorld, matrixResult.matrix);
        if (!localized.ok) return localized;
        groupLocalTransform = localized.value;
        groupWorld = matrixResult.matrix;
      }
      const members = directChild(child.xml, child.name, 'members');
      const parsedChildren = members
        ? parseDisplayElements(members, {
            scope: context.scope,
            parentWorld: groupWorld,
            depth: nextDepth,
            path,
            sourceParentFrameIndex: context.sourceParentFrameIndex,
            sourceParentFrameSpanStart: context.sourceParentFrameSpanStart,
            ...(context.layerSpans ? { layerSpans: context.layerSpans } : {}),
            ...(context.sourceParentSpanTweenType !== undefined
              ? { sourceParentSpanTweenType: context.sourceParentSpanTweenType }
              : {}),
            ...(context.sourceParentMotionTweenSync !== undefined
              ? { sourceParentMotionTweenSync: context.sourceParentMotionTweenSync }
              : {}),
            ...(context.motionTweenEndpoint ? { motionTweenEndpoint: true } : {}),
            unsupportedDisplayReasons: context.unsupportedDisplayReasons,
            state: context.state,
          })
        : { ok: true as const, value: [] as readonly FlaDisplayListElement[] };
      if (!parsedChildren.ok) return parsedChildren;
      children.push({
        kind: 'group',
        groupId: `fla-group-${crypto.createHash('sha256').update(`${context.scope}\u0000${path}`).digest('hex').slice(0, 24)}`,
        sourceAddress: `${context.scope}/${path}`,
        sourceParentFrameIndex: context.sourceParentFrameIndex,
        sourceParentFrameSpanStart: context.sourceParentFrameSpanStart,
        ...(context.sourceParentSpanTweenType !== undefined
          ? { sourceParentSpanTweenType: context.sourceParentSpanTweenType }
          : {}),
        localTransform: groupLocalTransform,
        elements: parsedChildren.value,
      });
      continue;
    }

    let localTransform: FlaDisplayListMatrix | undefined;
    if (matrixResult.present) {
      const localized = localizeAbsoluteLeafMatrix(context.parentWorld, matrixResult.matrix);
      if (!localized.ok) return localized;
      localTransform = localized.value;
    }

    if (child.name === 'DOMShape') {
      const shapeId = `fla-shape-${crypto.createHash('sha256').update(`${context.scope}\u0000${path}`).digest('hex').slice(0, 24)}`;
      context.state.shapeBlocks.set(shapeId, child.xml);
      children.push({
        kind: 'shape',
        shapeId,
        sourceAddress: `${context.scope}/${path}`,
        sourceParentFrameIndex: context.sourceParentFrameIndex,
        sourceParentFrameSpanStart: context.sourceParentFrameSpanStart,
        ...(context.sourceParentSpanTweenType !== undefined
          ? { sourceParentSpanTweenType: context.sourceParentSpanTweenType }
          : {}),
        ...(localTransform ? { localTransform } : {}),
      });
      continue;
    }

    if (child.name === 'DOMStaticText') {
      const parsedText = parseStaticTextDescriptor(child);
      if (!parsedText.ok) {
        if (context.unsupportedDisplayReasons.length === 0) {
          context.unsupportedDisplayReasons.push(parsedText.reason);
        }
        continue;
      }
      if (!parsedText.value) {
        // Empty static text produces no drawable ink and no error.
        continue;
      }
      const textFilters = readInstanceFilters(child);
      if (!textFilters || (textFilters.some((filter) => filter.enabled) &&
          child.attributes.blendMode && child.attributes.blendMode !== 'normal')) {
        context.unsupportedDisplayReasons.push('Unsupported or out-of-budget XFL static text filters');
        continue;
      }
      const textId = `fla-text-${crypto.createHash('sha256').update(`${context.scope}\u0000${path}`).digest('hex').slice(0, 24)}`;
      context.state.staticTextBlocks.set(textId, parsedText.value);
      children.push({
        kind: 'text',
        textId,
        sourceAddress: `${context.scope}/${path}`,
        sourceParentFrameIndex: context.sourceParentFrameIndex,
        sourceParentFrameSpanStart: context.sourceParentFrameSpanStart,
        ...(context.sourceParentSpanTweenType !== undefined
          ? { sourceParentSpanTweenType: context.sourceParentSpanTweenType }
          : {}),
        ...(textFilters.length ? { instanceFilters: textFilters } : {}),
        ...(localTransform ? { localTransform } : {}),
      });
      continue;
    }

    const libraryItemName = child.attributes.libraryItemName?.trim();
    if (!libraryItemName) {
      return fail('RENDER_FAILED', `${child.name} is missing libraryItemName`);
    }
    const transformationPoint = readDirectTransformationPoint(child);
    if (child.name === 'DOMBitmapInstance') {
      children.push({
        ...(transformationPoint ? { transformationPoint } : {}),
        kind: 'bitmap',
        libraryItemName,
        sourceAddress: `${context.scope}/${path}`,
        sourceParentFrameIndex: context.sourceParentFrameIndex,
        sourceParentFrameSpanStart: context.sourceParentFrameSpanStart,
        ...(context.sourceParentSpanTweenType !== undefined
          ? { sourceParentSpanTweenType: context.sourceParentSpanTweenType }
          : {}),
        ...(localTransform ? { localTransform } : {}),
      });
      continue;
    }

    const resolvedName = resolveSymbolAlias(context.state.symbolAliases, libraryItemName) ?? libraryItemName;
    const symbolType = displaySymbolType(child, resolvedName, context.state);
    const movieClipRun = symbolType === 'movieclip' && context.layerSpans
      ? findMovieClipRun(context, path, child, resolvedName)
      : undefined;
    const blendResult = parseXflBlendMode(child.attributes.blendMode);
    if (!blendResult.ok) {
      context.unsupportedDisplayReasons.push(blendResult.reason);
      continue;
    }
    const instanceFilters = readInstanceFilters(child);
    if (!instanceFilters) {
      context.unsupportedDisplayReasons.push('Unsupported or out-of-budget XFL instance filters');
      continue;
    }
    const colorResult = readSymbolColorTransform(child, context.motionTweenEndpoint ? 'classic-motion' : 'static');
    if (!colorResult.ok) {
      if (context.motionTweenEndpoint) return fail('RENDER_FAILED', colorResult.message);
      context.unsupportedDisplayReasons.push(colorResult.message);
      continue;
    }
    const { alphaMultiplier, rgbTransform, rgbaTransform } = colorResult.transform ?? {};
    const projection3D = readInstanceProjection(child, context, localTransform ?? FLA_DISPLAY_LIST_IDENTITY_MATRIX);
    children.push({
      kind: 'symbol',
      ...(transformationPoint ? { transformationPoint } : {}),
      libraryItemName: resolvedName,
      symbolType,
      ...(child.attributes.name?.trim() && { instanceName: child.attributes.name }),
      ...(projection3D !== undefined ? { projection3D } : {}),
      ...(movieClipRun ? { movieClipRun } : {}),
      ...(child.attributes.loop !== undefined ? { playbackMode: child.attributes.loop } : {}),
      ...(child.attributes.firstFrame !== undefined ? { firstFrame: child.attributes.firstFrame } : {}),
      ...(child.attributes.lastFrame !== undefined ? { lastFrame: child.attributes.lastFrame } : {}),
      ...(alphaMultiplier !== undefined ? { alphaMultiplier } : {}),
      ...(rgbTransform ? { rgbTransform } : {}),
      ...(rgbaTransform ? { rgbaTransform } : {}),
      ...(blendResult.blendMode ? { blendMode: blendResult.blendMode } : {}),
      ...(instanceFilters.length ? { instanceFilters } : {}),
      sourceParentFrameIndex: context.sourceParentFrameIndex,
      sourceParentFrameSpanStart: context.sourceParentFrameSpanStart,
      ...(context.sourceParentSpanTweenType !== undefined
        ? { sourceParentSpanTweenType: context.sourceParentSpanTweenType }
        : {}),
      ...(context.sourceParentMotionTweenSync !== undefined
        ? { sourceParentMotionTweenSync: context.sourceParentMotionTweenSync }
        : {}),
      ...(context.motionTweenEndpoint ? { motionTweenEndpoint: true } : {}),
      sourceAddress: `${context.scope}/${path}`,
      ...(localTransform ? { localTransform } : {}),
    });
  }
  return { ok: true, value: children };
}

interface SourceLayerHierarchy {
  readonly hiddenByFolder: boolean;
  readonly parentMaskIndex?: number | 'unresolved';
}

/**
 * The nearest mask is reached through folders only. Continue through the
 * mask group to inherit outer folder visibility while ignoring mask visibility.
 */
function sourceLayerHierarchy(
  layers: readonly FlaXflElementBlock[],
  layerIndex: number,
): SourceLayerHierarchy {
  const layer = layers[layerIndex]!;
  const type = layer.attributes.layerType?.toLowerCase();
  if (type === 'guide' || type === 'folder' || type === 'camera') return { hiddenByFolder: false };

  let rawParent = layer.attributes.parentLayerIndex;
  let parentMaskIndex: SourceLayerHierarchy['parentMaskIndex'] = type === 'masked' ? 'unresolved' : undefined;
  if (rawParent === undefined) return { hiddenByFolder: false, parentMaskIndex };

  const visited = new Set([layerIndex]);
  while (rawParent !== undefined) {
    const parentIndex: number = /^\d+$/u.test(rawParent) ? Number(rawParent) : -1;
    const parent: FlaXflElementBlock | undefined = layers[parentIndex];
    if (!parent || visited.has(parentIndex) || visited.size > MAX_SOURCE_GROUP_DEPTH) {
      return { hiddenByFolder: false, parentMaskIndex: parentMaskIndex ?? 'unresolved' };
    }
    const parentType = parent.attributes.layerType?.toLowerCase();
    if (parentType === 'mask') {
      if (typeof parentMaskIndex !== 'number') parentMaskIndex = parentIndex;
    } else if (parentType === 'folder') {
      if (sourceLayerIsHidden(parent.attributes)) return { hiddenByFolder: true, parentMaskIndex };
    } else {
      break;
    }
    visited.add(parentIndex);
    rawParent = parent.attributes.parentLayerIndex;
  }
  return { hiddenByFolder: false, parentMaskIndex };
}

function buildFrameContext(
  timelineXml: string,
  frameIndex: number,
  scope: string,
  state: SourceBuildState,
): FlaStaticSnapshotDisplaySourceResult<FlaDisplayListFrameContext> {
  if (!Number.isSafeInteger(frameIndex) || frameIndex < 0) {
    return fail('RENDER_FAILED', 'Selected frame index must be a non-negative integer');
  }
  const layers = layersForTimeline(timelineXml);
  const resolvedLayers: FlaDisplayListFrameContext['layers'][number][] = [];
  const unsupportedDisplayReasons: string[] = [];
  for (let layerIndex = 0; layerIndex < layers.length; layerIndex += 1) {
    const layer = layers[layerIndex];
    if (!layer) continue;
    const hierarchy = sourceLayerHierarchy(layers, layerIndex);
    const { parentMaskIndex } = hierarchy;
    const visible = sourceLayerIsVisible(layer, hierarchy);
    const isMask = layer.attributes.layerType?.toLowerCase() === 'mask' && !hierarchy.hiddenByFolder;
    const frame = (visible || isMask) && parentMaskIndex !== 'unresolved'
      ? framesForLayer(layer.xml)[frameIndex]
      : undefined;
    let elements: readonly FlaDisplayListElement[] = [];
    if (frame) {
      const declaredFrameIndex = Number(frame.attributes.index ?? frameIndex);
      const sourceParentFrameSpanStart = Number.isSafeInteger(declaredFrameIndex) && declaredFrameIndex >= 0
        ? declaredFrameIndex
        : frameIndex;
      const elementContainer = directChild(frame.xml, 'DOMFrame', 'elements') ?? frame;
      if (elementContainer) {
        const parsed = parseDisplayElements(elementContainer, {
          scope,
          parentWorld: FLA_DISPLAY_LIST_IDENTITY_MATRIX,
          depth: 0,
          path: `layer-${layerIndex}-frame-${frameIndex}`,
          sourceParentFrameIndex: frameIndex,
          sourceParentFrameSpanStart,
          // Preserve the Scene keyframe's source span metadata just like the
          // Graphic path; nested playback is evaluated relative to this keyframe.
          sourceParentSpanTweenType: frame.attributes.tweenType ?? 'none',
          unsupportedDisplayReasons,
          state,
        });
        if (!parsed.ok) return parsed;
        elements = parsed.value;
      }
    }
    const maskedBy = parentMaskIndex === 'unresolved' ? `${scope}/missing-mask-layer`
      : parentMaskIndex !== undefined ? `${scope}/mask-layer-${parentMaskIndex}` : undefined;
    resolvedLayers.push({
      name: layer.attributes.name?.trim() || `Layer ${layerIndex + 1}`,
      sourceLayerIndex: layerIndex,
      visible,
      elements,
      ...(isMask ? { maskLayerId: `${scope}/mask-layer-${layerIndex}` } : {}),
      ...(maskedBy ? { maskedBy } : {}),
    });
  }
  return {
    ok: true,
    value: {
      frameIndex,
      layers: normalizeXflTimelineLayersForPainterOrder(resolvedLayers),
      ...(unsupportedDisplayReasons[0]
        ? { unsupportedDisplayReason: unsupportedDisplayReasons[0] }
        : {}),
    },
  };
}

function containsUnsupportedMotionMetadata(xml: string): boolean {
  let cursor = 0;
  while (cursor < xml.length) {
    const token = nextTagToken(xml, cursor);
    if (!token) return xml.slice(cursor).trim().length > 0;
    const lowerTagName = token.name.toLocaleLowerCase('en-US');
    if (UNSUPPORTED_MOTION_METADATA_TAGS.has(lowerTagName) ||
        Object.keys(token.attributes).some((name) =>
          UNSUPPORTED_MOTION_METADATA_ATTRIBUTES.has(name.toLocaleLowerCase('en-US')))) {
      return true;
    }
    cursor = token.end;
  }
  return false;
}

type ClassicMotionRotationResult =
  | { readonly ok: true; readonly rotation?: FlaMotionTweenRotation }
  | { readonly ok: false; readonly message: string };

function classicMotionRotationForFrame(frame: FlaXflElementBlock): ClassicMotionRotationResult {
  const direction = frame.attributes.motionTweenRotate;
  const rawTurns = frame.attributes.motionTweenRotateTimes;
  if (direction === undefined && rawTurns === undefined) return { ok: true };
  if (direction !== undefined && !['clockwise', 'counter-clockwise', 'cw', 'ccw', 'auto', 'none'].includes(direction)) {
    return { ok: false, message: `Unsupported motionTweenRotate value: ${direction}` };
  }
  let turns = 0;
  if (rawTurns !== undefined) {
    if (!/^\d+$/u.test(rawTurns.trim())) {
      return { ok: false, message: 'motionTweenRotateTimes must be a non-negative whole number' };
    }
    turns = Number(rawTurns.trim());
  }
  if (!Number.isSafeInteger(turns) || turns < 0 || turns > MAX_CLASSIC_MOTION_ROTATION_TURNS) {
    return {
      ok: false,
      message: `motionTweenRotateTimes must be a whole number from 0 to ${MAX_CLASSIC_MOTION_ROTATION_TURNS}`,
    };
  }
  const normalizedDirection = direction === 'clockwise' || direction === 'cw'
    ? 'clockwise'
    : direction === 'counter-clockwise' || direction === 'ccw'
      ? 'counter-clockwise'
      : undefined;
  return normalizedDirection
    ? { ok: true, rotation: { direction: normalizedDirection, turns } }
    : { ok: true };
}

type ClassicMotionEaseParseResult =
  | { readonly ok: true; readonly acceleration?: number; readonly eases: readonly FlaViewerTweenEase[] }
  | { readonly ok: false; readonly message: string };

function classicMotionEasesForFrame(frame: FlaXflElementBlock): ClassicMotionEaseParseResult {
  let acceleration: number | undefined;
  if (frame.attributes.acceleration !== undefined) {
    const raw = frame.attributes.acceleration.trim();
    if (!/^-?\d+$/u.test(raw)) {
      return { ok: false, message: 'DOMFrame acceleration must be a whole number' };
    }
    acceleration = Number(raw);
    if (!Number.isSafeInteger(acceleration) || acceleration < -100 || acceleration > 100) {
      return { ok: false, message: 'DOMFrame acceleration must be between -100 and 100' };
    }
  }
  const containers = getFlaXflDirectChildren(frame.xml, frame.name)
    .filter((child) => child.name === 'tweens');
  if (containers.length > 1) return { ok: false, message: 'DOMFrame contains multiple tweens containers' };
  if (containers.length === 0) return { ok: true, ...(acceleration !== undefined ? { acceleration } : {}), eases: [] };
  const container = containers[0]!;
  if (Object.keys(container.attributes).length > 0) {
    return { ok: false, message: 'tweens container has unsupported attributes' };
  }
  const easeResults: FlaViewerTweenEase[] = [];
  for (const child of getFlaXflDirectChildren(container.xml, container.name)) {
    const target = child.attributes.target ?? 'all';
    if (child.name === 'Ease') {
      const allowedAttributes = new Set(['target', 'intensity', 'method']);
      if (Object.keys(child.attributes).some((name) => !allowedAttributes.has(name)) ||
          getFlaXflDirectChildren(child.xml, child.name).length > 0) {
        return { ok: false, message: 'Ease contains unsupported attributes or child elements' };
      }
      let intensity: number | undefined;
      if (child.attributes.intensity !== undefined) {
        const raw = child.attributes.intensity.trim();
        if (!/^-?\d+$/u.test(raw)) return { ok: false, message: 'Ease intensity must be a whole number' };
        intensity = Number(raw);
        if (!Number.isSafeInteger(intensity) || intensity < -100 || intensity > 100) {
          return { ok: false, message: 'Ease intensity must be between -100 and 100' };
        }
      }
      easeResults.push({
        target,
        ...(child.attributes.method !== undefined ? { method: child.attributes.method } : {}),
        ...(intensity !== undefined ? { intensity } : {}),
      });
      continue;
    }
    if (child.name === 'CustomEase') {
      if (Object.keys(child.attributes).some((name) => name !== 'target')) {
        return { ok: false, message: 'CustomEase contains unsupported attributes' };
      }
      const points: FlaViewerEasePoint[] = [];
      for (const point of getFlaXflDirectChildren(child.xml, child.name)) {
        if (point.name !== 'Point' || Object.keys(point.attributes).some((name) => name !== 'x' && name !== 'y') ||
            point.attributes.x === undefined || point.attributes.y === undefined ||
            getFlaXflDirectChildren(point.xml, point.name).length > 0) {
          return { ok: false, message: 'CustomEase contains malformed Point data' };
        }
        const x = Number(point.attributes.x);
        const y = Number(point.attributes.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) {
          return { ok: false, message: 'CustomEase Point coordinates must be finite' };
        }
        points.push({ x, y });
      }
      easeResults.push({ target, customPoints: points });
      continue;
    }
    return { ok: false, message: `Unsupported tweens element: ${child.name}` };
  }
  return { ok: true, ...(acceleration !== undefined ? { acceleration } : {}), eases: easeResults };
}

function frameDisplayElements(frame: FlaXflElementBlock): readonly FlaXflElementBlock[] {
  const container = directChild(frame.xml, 'DOMFrame', 'elements') ?? frame;
  return getFlaXflDirectChildren(container.xml, container.name);
}

function displaySymbolType(
  element: FlaXflElementBlock,
  libraryItemName: string,
  state: SourceBuildState,
): Extract<FlaDisplayListElement, { kind: 'symbol' }>['symbolType'] {
  const attrs = element.attributes;
  const type = attrs.symbolType?.trim().toLowerCase();
  if (type === 'ik container' || state.ikContainerNames.has(libraryItemName)) return 'ik container';
  return xflPlacementSymbolType(
    type,
    attrs.loop !== undefined || attrs.firstFrame !== undefined || attrs.lastFrame !== undefined,
    state.movieClipNames.has(libraryItemName),
  );
}

function findMovieClipRun(
  context: ElementParseContext,
  path: string,
  current: FlaXflElementBlock,
  libraryItemName: string,
): { start: number; end: number } | undefined {
  const spans = context.layerSpans!;
  const position = spans.findIndex((span) => span.index === context.sourceParentFrameSpanStart);
  const currentSpan = spans[position];
  if (!currentSpan) return undefined;
  const address = path.split('/').slice(1).map(Number);
  const matches = (frame: FlaXflElementBlock): boolean => {
    let elements = frameDisplayElements(frame);
    for (const index of address.slice(0, -1)) {
      const group = elements[index];
      if (group?.name !== 'DOMGroup' || !elementIsVisible(group.attributes)) return false;
      const members = directChild(group.xml, group.name, 'members');
      if (!members) return false;
      elements = getFlaXflDirectChildren(members.xml, members.name);
    }
    const element = elements[address.at(-1)!];
    const rawName = element?.attributes.libraryItemName?.trim();
    if (!rawName || element?.name !== 'DOMSymbolInstance' || !elementIsVisible(element.attributes)) return false;
    const name = resolveSymbolAlias(context.state.symbolAliases, rawName) ?? rawName;
    return isSameXflMovieClip(name, element.attributes.name, libraryItemName, current.attributes.name) &&
      displaySymbolType(element, name, context.state) === 'movieclip';
  };
  let start = currentSpan.index;
  let end = currentSpan.endExclusive;
  for (let i = position - 1; i >= 0; i -= 1) {
    const span = spans[i]!;
    if (span.endExclusive !== start || !matches(span.sourceFrame)) break;
    start = span.index;
  }
  for (let i = position + 1; i < spans.length; i += 1) {
    const span = spans[i]!;
    if (span.index !== end || !matches(span.sourceFrame)) break;
    end = span.endExclusive;
  }
  return { start, end };
}

// MorphShape stores these points in units of 256 twips. In the authored sample,
// 2.75 corresponds to the DOMShape edge coordinate 704, and #4.5 to 1104.
function morphCoordinateInTwips(value: string): number {
  const fixed = /^#([0-9a-f]{1,6})(?:\.([0-9a-f]{1,2}))?$/iu.exec(value);
  if (fixed) {
    const integer = Number.parseInt(fixed[1]!, 16);
    const signed = integer >= 0x800000 ? integer - 0x1000000 : integer;
    const fraction = Number.parseInt((fixed[2] ?? '').padEnd(2, '0'), 16);
    return signed * 256 + fraction;
  }
  if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/u.test(value)) return NaN;
  const twips = Number(value) * 256;
  return Math.abs(twips) <= 0x80000000 ? twips : NaN;
}

function readMorphPoint(raw: string | undefined): readonly [number, number] | null {
  const coordinates = raw?.split(',');
  if (coordinates?.length !== 2) return null;
  const x = morphCoordinateInTwips(coordinates[0]!.trim());
  const y = morphCoordinateInTwips(coordinates[1]!.trim());
  return Number.isFinite(x) && Number.isFinite(y) ? [x, y] : null;
}

function readMorphFill(shape: FlaXflElementBlock, mask: boolean): readonly number[] | null {
  const fills = directChild(shape.xml, shape.name, 'fills');
  const strokes = directChild(shape.xml, shape.name, 'strokes');
  if (!fills || (!mask && strokes && getFlaXflDirectChildren(strokes.xml, strokes.name).length > 0)) return null;
  const styles = getFlaXflDirectChildren(fills.xml, fills.name);
  const style = styles[0];
  if (styles.length !== 1 || style?.name !== 'FillStyle' || style.attributes.index !== '1') return null;
  const paints = getFlaXflDirectChildren(style.xml, style.name);
  const paint = paints[0];
  if (paints.length !== 1 || paint?.name !== 'SolidColor') return null;
  return readMorphSolidColor(paint);
}

function readRgbChannels(value: string) {
  const color = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/iu.exec(value);
  return color?.slice(1).map((hex) => Number.parseInt(hex, 16));
}

function readMorphSolidColor(paint: FlaXflElementBlock): readonly number[] | null {
  const color = readRgbChannels(paint.attributes.color ?? '#000000');
  const alpha = Number(paint.attributes.alpha ?? '1');
  if (!color || !Number.isFinite(alpha) || alpha < 0 || alpha > 1) return null;
  return [...color, alpha];
}

type MorphPoint = readonly [number, number];
type MorphEdgeStyles = readonly [fill0: number, fill1: number, stroke: number];
type MorphContour = { contour: FlaXflElementBlock; curves: readonly FlaXflElementBlock[] };

function morphEdgeKey(start: MorphPoint, control: MorphPoint | null, end: MorphPoint): string {
  return JSON.stringify([start, control, end]);
}

type MorphPoses = readonly [FlaDisplayListMatrix, FlaDisplayListMatrix];

// A floating drawing's Edge coordinates are local. Its paired MorphCurves are
// already in layer twips. Account for rounding at both ends without changing
// the authored tween geometry or choosing between ambiguous nearby points.
function floatingMorphPoint(contours: readonly MorphContour[], side: 'A' | 'B', pose: FlaDisplayListMatrix) {
  const points = new Map<string, MorphPoint>();
  const add = (raw?: string) => {
    const point = readMorphPoint(raw);
    if (point) points.set(point.join(','), point);
  };
  for (const { contour, curves } of contours) {
    add(contour.attributes['startPoint' + side]);
    for (const curve of curves) {
      add(curve.attributes['anchorPoint' + side]);
      if (curve.attributes.isLine !== 'true') add(curve.attributes['controlPoint' + side]);
    }
  }
  return (x: number, y: number): MorphPoint | null => {
    const tx = Math.round((pose.a * x + pose.tx) * FLA_EDGE_COORDINATE_SCALE);
    const ty = Math.round((pose.d * y + pose.ty) * FLA_EDGE_COORDINATE_SCALE);
    let match: MorphPoint | null = null;
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      const point = points.get((tx + dx) + ',' + (ty + dy));
      if (!point) continue;
      if (match) return null;
      match = point;
    }
    return match;
  };
}

/** Read exact authored quadratic/line geometry so style sides come from the
 * endpoint Edge, not from interpreting a MorphSegment index as a fill side. */
function readMorphEndpointEdges(shape: FlaXflElementBlock, project?: ReturnType<typeof floatingMorphPoint>) {
  const readPoint = project ?? ((x: number, y: number): MorphPoint => [x * FLA_EDGE_COORDINATE_SCALE, y * FLA_EDGE_COORDINATE_SCALE]);
  const edges = directChild(shape.xml, shape.name, 'edges');
  if (!edges) return null;
  const blocks = getFlaXflDirectChildren(edges.xml, edges.name, MAX_SHAPE_TWEEN_CURVES + 1);
  if (blocks.length > MAX_SHAPE_TWEEN_CURVES) return null;
  const result = new Map<string, { styles: MorphEdgeStyles; id: number }>();
  let count = 0;
  for (const block of blocks) {
    if (block.name !== 'Edge') return null;
    const raw = block.attributes.edges;
    if (!raw || raw.length > MAX_SHAPE_TWEEN_CURVES * 96) return null;
    const styles = ['fillStyle0', 'fillStyle1', 'strokeStyle'].map((key) => Number(block.attributes[key] ?? '0'));
    if (styles.some((index) => !Number.isSafeInteger(index) || index < 0)) return null;
    const [left, right, stroke] = styles as [number, number, number];
    if (project && stroke) return null;
    const { commands, error } = decodeFlaEdgeData(raw, { maxCommands: MAX_SHAPE_TWEEN_CURVES * 2 + 1 });
    if (error) return null;
    let current: MorphPoint | null = null;
    for (const command of commands) {
      if (command.type === 'Z') continue; // The explicit return edge has already been paired.
      if (command.type === 'C') return null;
      const next = readPoint(command.x, command.y);
      const control = command.type === 'Q' ? readPoint(command.cx, command.cy) : null;
      if (!next || (command.type === 'Q' && !control)) return null;
      if (command.type !== 'M') {
        if (!current || count >= MAX_SHAPE_TWEEN_CURVES) return null;
        const forward = morphEdgeKey(current, control, next);
        const reverse = morphEdgeKey(next, control, current);
        if (forward === reverse || result.has(forward) || result.has(reverse)) return null;
        result.set(forward, { id: count, styles: [left, right, stroke] });
        result.set(reverse, { id: count, styles: [right, left, stroke] });
        count += 1;
      }
      current = next;
    }
  }
  return { result, count };
}

function readMorphStyleBlocks(shape: FlaXflElementBlock, wrapper: 'fills' | 'strokes') {
  const tag = wrapper === 'fills' ? 'FillStyle' : 'StrokeStyle';
  const container = directChild(shape.xml, shape.name, wrapper);
  const styles = new Map<number, FlaXflElementBlock>();
  if (!container) return styles;
  const entries = getFlaXflDirectChildren(container.xml, container.name, 257);
  if (entries.length > 256) return null;
  for (const entry of entries) {
    const index = Number(entry.attributes.index);
    if (entry.name !== tag || !Number.isSafeInteger(index) || index <= 0 || styles.has(index)) return null;
    styles.set(index, entry);
  }
  return styles;
}

function sampleMorphSolidPaint(a: FlaXflElementBlock, b: FlaXflElementBlock, lerp: (a: number, b: number) => number) {
  if (a.name !== 'SolidColor' || b.name !== 'SolidColor') return null;
  const channels = sampleMorphColorChannels(a, b, lerp);
  return channels ? `<SolidColor ${channels}/>` : null;
}

function sampleMorphColorChannels(a: FlaXflElementBlock, b: FlaXflElementBlock, lerp: (a: number, b: number) => number) {
  const left = readMorphSolidColor(a);
  const right = readMorphSolidColor(b);
  if (!left || !right) return null;
  return `color="${sampleRgb(left, right, lerp)}" alpha="${lerp(left[3]!, right[3]!)}"`;
}

function sampleRgb(left: readonly number[], right: readonly number[], lerp: (a: number, b: number) => number) {
  return '#' + left.slice(0, 3).map((value, i) =>
    Math.round(lerp(value, right[i]!)).toString(16).padStart(2, '0')).join('');
}

function sampleMorphFillPaint(a: FlaXflElementBlock, b: FlaXflElementBlock, lerp: (a: number, b: number) => number, poses?: MorphPoses) {
  if (a.name === 'SolidColor') return sampleMorphSolidPaint(a, b, lerp);
  if (a.name !== b.name || (a.name !== 'LinearGradient' && a.name !== 'RadialGradient')) return null;
  const radial = a.name === 'RadialGradient';
  const isAllowed = (key: string) => ['spreadMethod', 'interpolationMethod'].includes(key) || (radial && key === 'focalPointRatio');
  if ([...Object.keys(a.attributes), ...Object.keys(b.attributes)].some((key) => !isAllowed(key))) return null;
  const spread = a.attributes.spreadMethod ?? 'pad';
  const interpolation = a.attributes.interpolationMethod ?? 'rgb';
  if (spread !== (b.attributes.spreadMethod ?? 'pad') || !['pad', 'reflect', 'repeat'].includes(spread) ||
      interpolation !== (b.attributes.interpolationMethod ?? 'rgb') || !['rgb', 'linearRGB'].includes(interpolation)) return null;
  const focalA = Number(a.attributes.focalPointRatio ?? '0');
  const focalB = Number(b.attributes.focalPointRatio ?? '0');
  if (![focalA, focalB].every((value) => Number.isFinite(value) && Math.abs(value) <= 1)) return null;
  const matrixA = readDirectMatrix(a);
  const matrixB = readDirectMatrix(b);
  if (!matrixA.ok || !matrixB.ok || !matrixA.present || !matrixB.present) return null;
  const keys = ['a', 'b', 'c', 'd', 'tx', 'ty'] as const;
  const leftMatrix = poses ? multiplyAffineMatrices(poses[0], matrixA.matrix) : matrixA.matrix;
  const rightMatrix = poses ? multiplyAffineMatrices(poses[1], matrixB.matrix) : matrixB.matrix;
  if (keys.some((key) => !Number.isFinite(leftMatrix[key]) || !Number.isFinite(rightMatrix[key]) ||
      Math.abs(leftMatrix[key]) > 1_000_000 || Math.abs(rightMatrix[key]) > 1_000_000)) return null;
  const matrix = keys.map((key) => `${key}="${lerp(leftMatrix[key], rightMatrix[key])}"`).join(' ');
  const readStops = (gradient: FlaXflElementBlock) => {
    const children = getFlaXflDirectChildren(gradient.xml, gradient.name, 34);
    const stops = children.filter((entry) => entry.name === 'GradientEntry');
    const matrices = children.filter((entry) => entry.name === 'matrix');
    if (stops.length < 2 || stops.length > 32 || matrices.length !== 1 || stops.length + matrices.length !== children.length) return null;
    const ratios = stops.map((stop) => Number(stop.attributes.ratio ?? '0'));
    return ratios.every((ratio, i) => Number.isFinite(ratio) && ratio >= (ratios[i - 1] ?? 0) && ratio <= 1) ? { stops, ratios } : null;
  };
  const left = readStops(a);
  const right = readStops(b);
  if (!left || !right || left.stops.length !== right.stops.length) return null;
  const stops: string[] = [];
  for (let i = 0; i < left.stops.length; i += 1) {
    const channels = sampleMorphColorChannels(left.stops[i]!, right.stops[i]!, lerp);
    if (!channels) return null;
    stops.push(`<GradientEntry ratio="${lerp(left.ratios[i]!, right.ratios[i]!)}" ${channels}/>`);
  }
  const focal = radial ? ` focalPointRatio="${lerp(focalA, focalB)}"` : '';
  return `<${a.name} spreadMethod="${spread}" interpolationMethod="${interpolation}"${focal}>` +
    `<matrix><Matrix ${matrix}/></matrix>${stops.join('')}</${a.name}>`;
}

function sampleMorphSolidStroke(a: FlaXflElementBlock, b: FlaXflElementBlock, lerp: (a: number, b: number) => number) {
  if (a.name !== 'SolidStroke' || b.name !== 'SolidStroke') return null;
  const discrete = (stroke: FlaXflElementBlock) => ({
    caps: stroke.attributes.caps ?? 'round',
    joints: stroke.attributes.joints ?? 'round',
    scaleMode: stroke.attributes.scaleMode ?? 'normal',
    miterLimit: Number(stroke.attributes.miterLimit ?? '3'),
    pixelHinting: stroke.attributes.pixelHinting ?? 'false',
  });
  const props = discrete(a);
  if (JSON.stringify(props) !== JSON.stringify(discrete(b)) ||
      !['none', 'butt', 'round', 'square'].includes(props.caps) ||
      !['miter', 'round', 'bevel'].includes(props.joints) ||
      props.scaleMode !== 'normal' ||
      !Number.isFinite(props.miterLimit) || props.miterLimit < 1 ||
      !['true', 'false'].includes(props.pixelHinting)) return null;
  const readStroke = (stroke: FlaXflElementBlock) => {
    const children = getFlaXflDirectChildren(stroke.xml, stroke.name);
    if (children.length !== 1 || children[0]?.name !== 'fill') return null;
    const fills = getFlaXflDirectChildren(children[0].xml, 'fill');
    const weight = Number(stroke.attributes.weight ?? '1');
    return fills.length === 1 && Number.isFinite(weight) && weight > 0 ? { fill: fills[0]!, weight } : null;
  };
  const left = readStroke(a);
  const right = readStroke(b);
  if (!left || !right) return null;
  const paint = sampleMorphSolidPaint(left.fill, right.fill, lerp);
  if (!paint) return null;
  const attrs = Object.entries(props).map(([key, value]) => `${key}="${value}"`).join(' ');
  return `<SolidStroke ${attrs} weight="${lerp(left.weight, right.weight)}"><fill>${paint}</fill></SolidStroke>`;
}

function sampleMorphContour(
  contour: FlaXflElementBlock,
  curves: readonly FlaXflElementBlock[],
  interpolatePoint: (a: readonly [number, number], b: readonly [number, number]) => string,
): string | null {
  const originA = readMorphPoint(contour.attributes.startPointA);
  const originB = readMorphPoint(contour.attributes.startPointB);
  if (!originA || !originB) return null;
  const commands = ['!' + interpolatePoint(originA, originB)];
  let lastA = originA;
  let lastB = originB;
  for (const curve of curves) {
    if (curve.name !== 'MorphCurves') return null;
    const anchorA = readMorphPoint(curve.attributes.anchorPointA);
    const anchorB = readMorphPoint(curve.attributes.anchorPointB);
    if (!anchorA || !anchorB) return null;
    const anchor = interpolatePoint(anchorA, anchorB);
    if (curve.attributes.isLine === 'true') {
      commands.push('|' + anchor);
    } else {
      if (curve.attributes.isLine !== undefined && curve.attributes.isLine !== 'false') return null;
      const controlA = readMorphPoint(curve.attributes.controlPointA);
      const controlB = readMorphPoint(curve.attributes.controlPointB);
      if (!controlA || !controlB) return null;
      commands.push('[' + interpolatePoint(controlA, controlB) + ' ' + anchor);
    }
    lastA = anchorA;
    lastB = anchorB;
  }
  if (lastA[0] !== originA[0] || lastA[1] !== originA[1] ||
      lastB[0] !== originB[0] || lastB[1] !== originB[1]) return null;
  return commands.join('');
}

type ShapeTweenSampleResult =
  | { readonly ok: true; readonly xml: string }
  | { readonly ok: false; readonly reason: string };

function samplePairedMorphStyles(
  start: FlaXflElementBlock,
  end: FlaXflElementBlock,
  contours: readonly MorphContour[],
  lerp: (a: number, b: number) => number,
  interpolatePoint: (a: MorphPoint, b: MorphPoint) => string,
  poses?: MorphPoses,
): ShapeTweenSampleResult {
  const startEdges = readMorphEndpointEdges(start, poses && floatingMorphPoint(contours, 'A', poses[0]));
  const endEdges = readMorphEndpointEdges(end, poses && floatingMorphPoint(contours, 'B', poses[1]));
  if (!startEdges || !endEdges || startEdges.count !== endEdges.count) {
    return { ok: false, reason: 'contour/edge pairing mismatch' };
  }
  const startFills = readMorphStyleBlocks(start, 'fills');
  const endFills = readMorphStyleBlocks(end, 'fills');
  const startStrokes = readMorphStyleBlocks(start, 'strokes');
  const endStrokes = readMorphStyleBlocks(end, 'strokes');
  if (!startFills || !endFills || !startStrokes || !endStrokes) {
    return { ok: false, reason: 'fill/stroke style definition invalid' };
  }
  const usedStart = new Set<number>();
  const usedEnd = new Set<number>();
  const fillIds = new Map<string, number>();
  const strokeIds = new Map<string, number>();
  const fills: string[] = [];
  const strokes: string[] = [];
  const edges: string[] = [];
  const pairedStyle = (a: number, b: number, stroke: boolean): { readonly ok: true; readonly id: number } | { readonly ok: false; readonly reason: string } => {
    if (!a || !b) return a === b ? { ok: true, id: 0 } : { ok: false, reason: stroke ? 'stroke pairing mismatch' : 'fill pairing mismatch' };
    const ids = stroke ? strokeIds : fillIds;
    const key = `${a}/${b}`;
    const prior = ids.get(key);
    if (prior) return { ok: true, id: prior };
    const first = (stroke ? startStrokes : startFills).get(a);
    const last = (stroke ? endStrokes : endFills).get(b);
    if (!first || !last) return { ok: false, reason: stroke ? 'stroke style reference missing' : 'fill style reference missing' };
    const firstChildren = getFlaXflDirectChildren(first.xml, first.name, 2);
    const lastChildren = getFlaXflDirectChildren(last.xml, last.name, 2);
    if (firstChildren.length !== 1 || lastChildren.length !== 1) {
      return { ok: false, reason: stroke ? 'stroke style structure unsupported' : 'fill style structure unsupported' };
    }
    const firstChild = firstChildren[0]!;
    const lastChild = lastChildren[0]!;
    const paint = stroke ? sampleMorphSolidStroke(firstChild, lastChild, lerp)
      : sampleMorphFillPaint(firstChild, lastChild, lerp, poses);
    if (!paint || ids.size >= 256) {
      const detail = stroke
        ? 'stroke style mismatch'
        : firstChild.name !== lastChild.name
          ? `fill/gradient type mismatch (${firstChild.name} vs ${lastChild.name})`
          : firstChild.name === 'LinearGradient' || firstChild.name === 'RadialGradient'
            ? 'gradient stop/parameter mismatch'
            : 'fill style mismatch';
      return { ok: false, reason: detail };
    }
    const id = ids.size + 1;
    ids.set(key, id);
    const tag = stroke ? 'StrokeStyle' : 'FillStyle';
    (stroke ? strokes : fills).push(`<${tag} index="${id}">${paint}</${tag}>`);
    return { ok: true, id };
  };
  for (const { contour, curves } of contours) {
    let pointA = readMorphPoint(contour.attributes.startPointA);
    let pointB = readMorphPoint(contour.attributes.startPointB);
    if (!pointA || !pointB) return { ok: false, reason: 'contour start point pairing mismatch' };
    for (const curve of curves) {
      if (curve.name !== 'MorphCurves' || ![undefined, 'true', 'false'].includes(curve.attributes.isLine)) {
        return { ok: false, reason: 'contour curve pairing invalid' };
      }
      const isLine = curve.attributes.isLine === 'true';
      const endA = readMorphPoint(curve.attributes.anchorPointA);
      const endB = readMorphPoint(curve.attributes.anchorPointB);
      const controlA = isLine ? null : readMorphPoint(curve.attributes.controlPointA);
      const controlB = isLine ? null : readMorphPoint(curve.attributes.controlPointB);
      if (!endA || !endB || (!isLine && (!controlA || !controlB))) {
        return { ok: false, reason: 'contour anchor/control point pairing mismatch' };
      }
      const a = startEdges.result.get(morphEdgeKey(pointA, controlA, endA));
      const b = endEdges.result.get(morphEdgeKey(pointB, controlB, endB));
      if (!a || !b || usedStart.has(a.id) || usedEnd.has(b.id)) {
        return { ok: false, reason: 'contour/edge pairing mismatch' };
      }
      usedStart.add(a.id);
      usedEnd.add(b.id);
      const [fill0Res, fill1Res, strokeRes] = a.styles.map((style, i) => pairedStyle(style, b.styles[i]!, i === 2)) as [
        ReturnType<typeof pairedStyle>,
        ReturnType<typeof pairedStyle>,
        ReturnType<typeof pairedStyle>,
      ];
      if (!fill0Res.ok) return fill0Res;
      if (!fill1Res.ok) return fill1Res;
      if (!strokeRes.ok) return strokeRes;
      const attributes = [
        fill0Res.id ? `fillStyle0="${fill0Res.id}"` : '',
        fill1Res.id ? `fillStyle1="${fill1Res.id}"` : '',
        strokeRes.id ? `strokeStyle="${strokeRes.id}"` : '',
      ].filter(Boolean).join(' ');
      const origin = interpolatePoint(pointA, pointB);
      const target = interpolatePoint(endA, endB);
      const command = controlA && controlB ? '[' + interpolatePoint(controlA, controlB) + ' ' + target : '|' + target;
      edges.push(`<Edge ${attributes} edges="!${origin}${command}"/>`);
      pointA = endA;
      pointB = endB;
    }
  }
  if (usedStart.size !== startEdges.count || usedEnd.size !== endEdges.count) {
    return { ok: false, reason: 'contour/edge pairing incomplete' };
  }
  const matrix = poses ? '' : directChild(start.xml, start.name, 'matrix')?.xml ?? '';
  return {
    ok: true,
    xml: `<DOMShape>${matrix}${fills.length ? `<fills>${fills.join('')}</fills>` : ''}` +
      `${strokes.length ? `<strokes>${strokes.join('')}</strokes>` : ''}<edges>${edges.join('')}</edges></DOMShape>`,
  };
}

function sampleSolidShapeTween(
  startFrame: FlaXflElementBlock,
  start: FlaXflElementBlock,
  end: FlaXflElementBlock,
  linearProgress: number,
  mask = false,
): ShapeTweenSampleResult {
  const startFill = readMorphFill(start, mask);
  const endFill = readMorphFill(end, mask);
  const startMatrix = readDirectMatrix(start);
  const endMatrix = readDirectMatrix(end);
  if (!startMatrix.ok || !endMatrix.ok) return { ok: false, reason: 'endpoint shape transform mismatch' };
  const matrices: MorphPoses = [startMatrix.matrix, endMatrix.matrix];
  const poses = Object.entries(startMatrix.matrix).every(([key, value]) =>
    endMatrix.matrix[key as keyof FlaDisplayListMatrix] === value) ? undefined : matrices;
  const canProject = !mask && (start.attributes.isFloating === 'true' || end.attributes.isFloating === 'true') &&
    matrices.every(m => m.b === 0 && m.c === 0 && m.a > 0 && m.d > 0);
  if (poses && !canProject) {
    return { ok: false, reason: 'endpoint shape transform mismatch' };
  }

  const ease = classicMotionEasesForFrame(startFrame);
  if (!ease.ok) return { ok: false, reason: 'unsupported shape tween easing' };
  const timing = evaluateFlaViewerClassicTweenProgress(linearProgress, ease.acceleration, ease.eases);
  if (!timing.ok) return { ok: false, reason: 'shape tween easing evaluation failed' };
  const lerp = (a: number, b: number) => a + (b - a) * timing.progress;
  const morph = directChild(startFrame.xml, startFrame.name, 'MorphShape');
  const segments = morph && directChild(morph.xml, morph.name, 'morphSegments');
  if (!segments) return { ok: false, reason: 'missing MorphShape segment pairing' };
  const contours = getFlaXflDirectChildren(segments.xml, segments.name, MAX_SHAPE_TWEEN_CURVES + 1);
  if (contours.length === 0 || contours.length > MAX_SHAPE_TWEEN_CURVES) {
    return { ok: false, reason: contours.length === 0 ? 'empty morph segment list' : 'shape tween curve budget exceeded' };
  }

  // Every segment needs at least one curve. Budget the entire tween before
  // interpolating any geometry or constructing the compound path.
  let remainingCurves = MAX_SHAPE_TWEEN_CURVES;
  const boundedContours: MorphContour[] = [];
  for (const contour of contours) {
    if (contour.name !== 'MorphSegment') return { ok: false, reason: 'invalid morph segment structure' };
    const curves = getFlaXflDirectChildren(contour.xml, contour.name, remainingCurves + 1);
    if (curves.length === 0 || curves.length > remainingCurves) {
      return { ok: false, reason: curves.length === 0 ? 'empty morph contour curves' : 'shape tween curve budget exceeded' };
    }
    remainingCurves -= curves.length;
    boundedContours.push({ contour, curves });
  }

  const interpolatePoint = (a: readonly [number, number], b: readonly [number, number]) =>
    lerp(a[0], b[0]) + ' ' + lerp(a[1], b[1]);
  const hasLegacyIndices = contours.every(({ attributes }) => attributes.fillIndex1 === '0' &&
    attributes.fillIndex2 === '0' && (mask || (attributes.strokeIndex1 === '0' && attributes.strokeIndex2 === '0')));
  if (poses || !startFill || !endFill || !hasLegacyIndices) {
    if (mask) return { ok: false, reason: 'unsupported mask shape tween style' };
    const paired = samplePairedMorphStyles(start, end, boundedContours, lerp, interpolatePoint, poses);
    // Equal poses may still have layer-space curves. Prefer exact local pairs
    // and only try the shared transform if edge matching failed.
    const m = startMatrix.matrix;
    if (!paired.ok && paired.reason === 'contour/edge pairing mismatch' && !poses && canProject &&
        (m.a !== 1 || m.d !== 1 || m.tx !== 0 || m.ty !== 0)) {
      return samplePairedMorphStyles(start, end, boundedContours, lerp, interpolatePoint, matrices);
    }
    return paired;
  }
  const commands: string[] = [];
  for (const { contour, curves } of boundedContours) {
    const sampled = sampleMorphContour(contour, curves, interpolatePoint);
    if (sampled === null) return { ok: false, reason: 'contour/curve pairing mismatch' };
    commands.push(sampled);
  }

  const color = startFill.slice(0, 3).map((value, i) =>
    Math.round(lerp(value, endFill[i]!)).toString(16).padStart(2, '0')).join('');
  const alpha = lerp(startFill[3]!, endFill[3]!);
  const matrix = directChild(start.xml, start.name, 'matrix')?.xml ?? '';
  return {
    ok: true,
    xml: '<DOMShape>' + matrix +
      '<fills><FillStyle index="1"><SolidColor color="#' + color + '" alpha="' + alpha +
      '"/></FillStyle></fills><edges><Edge fillStyle0="1" edges="' + commands.join('') +
      '"/></edges></DOMShape>',
  };
}

type ClassicMotionFrameFilterResult =
  | { readonly ok: true; readonly filter?: FlaDisplayListFrameFilter }
  | { readonly ok: false; readonly message: string };

function parseClassicMotionBlurValue(raw: string | undefined): number | null {
  const value = raw?.trim();
  if (!value || !/^[+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/u.test(value)) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 255 ? parsed : null;
}

function classicMotionFrameFilter(
  frame: FlaXflElementBlock,
  endpoint: 'start' | 'end',
): ClassicMotionFrameFilterResult {
  const frameChildren = getFlaXflDirectChildren(frame.xml, 'DOMFrame');
  const frameFilterContainers = frameChildren.filter((child) => child.name === 'frameFilters');
  if (frameFilterContainers.length > 1) {
    return { ok: false, message: `${endpoint} frame contains multiple frameFilters containers` };
  }
  const filters = frameFilterContainers.flatMap((container) =>
    getFlaXflDirectChildren(container.xml, container.name));
  if (filters.length === 0) return { ok: true };

  const describeFilter = (filter: FlaXflElementBlock): string => {
    if (filter.name !== 'BlurFilter') return filter.name;
    const blurX = filter.attributes.blurX?.slice(0, 32) ?? 'default';
    const blurY = filter.attributes.blurY?.slice(0, 32) ?? 'default';
    return `BlurFilter (blurX=${blurX}, blurY=${blurY})`;
  };
  const unsupported = (detail?: string): ClassicMotionFrameFilterResult => ({
    ok: false,
    message: `${endpoint} frame contains unsupported frame filter interpolation: ${filters
      .map(describeFilter).join(', ')}${detail ? `; ${detail}` : ''}`,
  });
  if (filters.length === 1 && filters[0]?.name === 'GlowFilter') {
    const glow = readInstanceFilters(frame, 'frameFilters')?.[0];
    if (glow?.kind !== 'glow' || !glow.enabled) return unsupported();
    return { ok: true, filter: { ...glow, kind: 'glow', enabled: true } };
  }
  if (filters.length !== 1 || filters[0]?.name !== 'BlurFilter') return unsupported();

  const filter = filters[0]!;
  const attributes = Object.keys(filter.attributes).sort();
  if (attributes.length !== 2 || attributes[0] !== 'blurX' || attributes[1] !== 'blurY') {
    return unsupported('BlurFilter must author only blurX and blurY');
  }
  if (getFlaXflDirectChildren(filter.xml, filter.name).length !== 0) {
    return unsupported('BlurFilter child nodes are unsupported');
  }
  const blurX = parseClassicMotionBlurValue(filter.attributes.blurX);
  const blurY = parseClassicMotionBlurValue(filter.attributes.blurY);
  if (blurX === null || blurY === null) {
    return unsupported('blurX and blurY must be finite decimal values in 0..255');
  }
  return {
    ok: true,
    filter: { kind: 'blur', blurX, blurY, quality: 'low', enabled: true },
  };
}

// Sample the frame and its Graphic independently before composing them.
function frameColor(frame: FlaXflElementBlock): ClassicMotionColorTransform | null {
  if (!frame.xml.includes('<frameColor')) return {};
  const parsed = readSymbolColorTransform(frame, 'frame');
  return parsed.ok ? parsed.transform ?? {} : null;
}

function tweenBrightness(
  start: FlaDisplayListRgbTransform | undefined, end: FlaDisplayListRgbTransform | undefined, progress: number,
): FlaDisplayListRgbTransform | undefined {
  if (!start && !end) return undefined;
  const multiplier = (start?.multiplier ?? 1) + ((end?.multiplier ?? 1) - (start?.multiplier ?? 1)) * progress;
  const offset = (start?.offset ?? 0) + ((end?.offset ?? 0) - (start?.offset ?? 0)) * progress;
  return multiplier === 1 && offset === 0 ? undefined : { multiplier, offset };
}

function classicMotionFrameStructureRejectionReason(
  frame: FlaXflElementBlock,
  endpoint: 'start' | 'end',
): string | null {
  const frameChildren = getFlaXflDirectChildren(frame.xml, 'DOMFrame');
  const elementContainers = frameChildren.filter((child) => child.name === 'elements');
  if (elementContainers.length !== 1) {
    return `${endpoint} frame must contain exactly one elements container`;
  }
  const unsupportedFrameChildren = frameChildren.filter((child) =>
    child.name !== 'elements' && child.name !== 'frameFilters' && child.name !== 'tweens' &&
      !(child.name === 'frameColor' && frameColor(frame) !== null));
  if (unsupportedFrameChildren.length > 0) {
    return `${endpoint} frame contains unsupported direct child: ${unsupportedFrameChildren
      .map((child) => child.name).join(', ')}`;
  }

  const filterResult = classicMotionFrameFilter(frame, endpoint);
  return filterResult.ok ? null : filterResult.message;
}

function interpolateClassicMotionFrameFilter(
  startFrame: FlaXflElementBlock,
  endFrame: FlaXflElementBlock,
  progress: number,
): ClassicMotionFrameFilterResult {
  const startFilter = classicMotionFrameFilter(startFrame, 'start');
  if (!startFilter.ok) return startFilter;
  const endFilter = classicMotionFrameFilter(endFrame, 'end');
  if (!endFilter.ok) return endFilter;
  if (!startFilter.filter && !endFilter.filter) return { ok: true };
  if (!Number.isFinite(progress) || progress < 0 || progress > 1) {
    return { ok: false, message: 'motion filter progress must be finite and within 0..1' };
  }
  const lerp = (a: number, b: number) => a + (b - a) * progress;
  const glow = startFilter.filter?.kind === 'glow' ? startFilter.filter : endFilter.filter;
  if (glow?.kind === 'glow') {
    // A missing outer glow key is Animate's matching no-effect endpoint.
    // A knockout key cannot safely stand in for the unchanged picture.
    const neutral = { ...glow, blurX: 0, blurY: 0, strength: 0 };
    const a = startFilter.filter ?? neutral, b = endFilter.filter ?? neutral;
    if (a.kind !== 'glow' || b.kind !== 'glow' ||
        !!a.inner !== !!b.inner || !!a.knockout !== !!b.knockout ||
        ((a === neutral || b === neutral) && (glow.knockout || glow.inner))) {
      return { ok: false, message: 'unsupported frame filter interpolation: changing GlowFilter' };
    }
    const left = readRgbChannels(a.color), right = readRgbChannels(b.color);
    if (!left || !right) return { ok: false, message: 'invalid glow color' };
    return { ok: true, filter: {
      ...b,
      blurX: lerp(a.blurX, b.blurX), blurY: lerp(a.blurY, b.blurY),
      strength: lerp(a.strength, b.strength), alpha: lerp(a.alpha, b.alpha),
      color: a.color === b.color ? b.color : sampleRgb(left, right, lerp),
    } };
  }
  const from = startFilter.filter ?? { blurX: 0, blurY: 0, quality: 'low' as const, enabled: true as const, kind: 'blur' as const };
  const to = endFilter.filter ?? { blurX: 0, blurY: 0, quality: 'low' as const, enabled: true as const, kind: 'blur' as const };
  return {
    ok: true,
    filter: {
      ...to,
      blurX: lerp(from.blurX, to.blurX),
      blurY: lerp(from.blurY, to.blurY),
    },
  };
}

function rigPropagationMatrixRejectionReason(frame: FlaXflElementBlock): string | null {
  const raw = frame.attributes.rigPropagationMatrix;
  if (raw === undefined) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return 'rigPropagationMatrix is not valid JSON';
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return 'rigPropagationMatrix must be a matrix object';
  }
  const matrix = value as Record<string, unknown>;
  const names = ['a', 'b', 'c', 'd', 'tx', 'ty'];
  if (Object.keys(matrix).some((name) => !names.includes(name)) ||
      names.some((name) => typeof matrix[name] !== 'number' || !Number.isFinite(matrix[name]))) {
    return 'rigPropagationMatrix must contain finite a, b, c, d, tx, and ty values';
  }
  return null;
}

function classicMotionStaticFiltersMatch(
  startFilters: readonly FlaInstanceFilter[],
  endFilters: readonly FlaInstanceFilter[],
): boolean {
  if (startFilters.length !== endFilters.length) return false;
  return startFilters.every((start, index) => {
    const end = endFilters[index]!;
    if (start.kind !== end.kind || start.enabled !== end.enabled) return false;
    if (!start.enabled) return true;
    return !!start.inner === !!end.inner && !!start.knockout === !!end.knockout &&
      start.blurX === end.blurX &&
      start.blurY === end.blurY &&
      start.color.toLowerCase() === end.color.toLowerCase() &&
      start.alpha === end.alpha &&
      start.strength === end.strength &&
      start.distance === end.distance &&
      start.angle === end.angle;
  });
}

function classicMotionFramePairRejectionReason(
  startFrame: FlaXflElementBlock,
  endFrame: FlaXflElementBlock,
  startIndex: number,
  duration: number,
): string | null {
  type ParsedKeyMode =
    | { readonly kind: 'missing' }
    | { readonly kind: 'invalid' }
    | { readonly kind: 'integer'; readonly value: number };
  type MotionKeyModeFamily = 'motion' | 'sync-motion';
  const parseKeyMode = (raw: string | undefined): ParsedKeyMode => {
    if (raw === undefined) return { kind: 'missing' };
    if (!/^-?\d+$/u.test(raw)) return { kind: 'invalid' };
    const value = Number(raw);
    return Number.isSafeInteger(value) ? { kind: 'integer', value } : { kind: 'invalid' };
  };
  const rawKeyMode = (frame: FlaXflElementBlock): string => frame.attributes.keyMode ?? '(missing)';
  const motionKeyModeFamily = (frame: FlaXflElementBlock): MotionKeyModeFamily | null => {
    if (frame.attributes.tweenType !== 'motion') return null;
    const parsed = parseKeyMode(frame.attributes.keyMode);
    if (parsed.kind !== 'integer') return null;
    // Flare classifies Classic Motion from tweenType and treats Snap separately.
    // 17921 is also present on the failing ordinary, Snap-disabled source span.
    if ((parsed.value === 17921 || parsed.value === 22017) && frame.attributes.motionTweenSync === undefined) {
      return 'motion';
    }
    if (parsed.value === 24065 && frame.attributes.motionTweenSync === 'true') return 'sync-motion';
    return null;
  };
  const isSupportedTerminalKeyMode = (frame: FlaXflElementBlock): boolean => {
    const tweenType = frame.attributes.tweenType;
    if ((tweenType !== undefined && tweenType !== 'none') ||
        frame.attributes.motionTweenSnap !== undefined || frame.attributes.motionTweenSync !== undefined) {
      return false;
    }
    const parsed = parseKeyMode(frame.attributes.keyMode);
    return parsed.kind === 'integer' && (parsed.value === 15872 || parsed.value === 9728);
  };
  const unsupportedFrameAttributes = (frame: FlaXflElementBlock): string[] =>
    Object.keys(frame.attributes).filter((name) =>
      !CLASSIC_MOTION_FRAME_ATTRIBUTES.has(name));
  const validBooleanMetadata = (frame: FlaXflElementBlock): boolean => {
    for (const name of ['motionTweenSync', 'motionTweenSnap']) {
      const value = frame.attributes[name];
      if (value !== undefined && value !== 'true' && value !== 'false') return false;
    }
    return true;
  };
  const unsupportedStartAttributes = unsupportedFrameAttributes(startFrame);
  if (unsupportedStartAttributes.length > 0) {
    return `start frame contains unsupported attributes: ${unsupportedStartAttributes.join(', ')}`;
  }
  const unsupportedEndAttributes = unsupportedFrameAttributes(endFrame);
  if (unsupportedEndAttributes.length > 0) {
    return `end frame contains unsupported attributes: ${unsupportedEndAttributes.join(', ')}`;
  }
  if (!validBooleanMetadata(startFrame) || !validBooleanMetadata(endFrame)) {
    return 'motionTweenSync or motionTweenSnap has an invalid authored value';
  }
  const startRigPropagationRejection = rigPropagationMatrixRejectionReason(startFrame);
  if (startRigPropagationRejection) return startRigPropagationRejection;
  const endRigPropagationRejection = rigPropagationMatrixRejectionReason(endFrame);
  if (endRigPropagationRejection) return endRigPropagationRejection;
  for (const [role, frame] of [['start', startFrame], ['end', endFrame]] as const) {
    if (parseKeyMode(frame.attributes.keyMode).kind === 'invalid') {
      return `${role} frame keyMode=${rawKeyMode(frame)} is not a valid safe integer`;
    }
  }
  const startRotation = classicMotionRotationForFrame(startFrame);
  if (!startRotation.ok) return startRotation.message;
  const startEase = classicMotionEasesForFrame(startFrame);
  if (!startEase.ok) return startEase.message;
  if (!Number.isSafeInteger(duration) || duration <= 0) return 'span duration must be a positive safe integer';
  if (Number(startFrame.attributes.index) !== startIndex) return 'start frame index does not match the selected span';
  if (Number(endFrame.attributes.index) !== startIndex + duration) return 'end frame is not the exact authored span endpoint';
  if (startFrame.attributes.tweenType !== 'motion') return 'start frame is not a motion tween keyframe';
  const startKeyModeFamily = motionKeyModeFamily(startFrame);
  if (!startKeyModeFamily) {
    return `start frame keyMode=${rawKeyMode(startFrame)} is unsupported for Classic Motion; expected 17921 or 22017 without motionTweenSync, or 24065 with motionTweenSync=true`;
  }
  if (endFrame.attributes.tweenType === 'motion') {
    if (!motionKeyModeFamily(endFrame)) {
      return `end frame keyMode=${rawKeyMode(endFrame)} is unsupported for a Classic Motion key; expected 17921 or 22017 without motionTweenSync, or 24065 with motionTweenSync=true`;
    }
  } else if (!isSupportedTerminalKeyMode(endFrame)) {
    return `end frame keyMode=${rawKeyMode(endFrame)} is unsupported for this Classic Motion endpoint role`;
  }
  if (containsUnsupportedMotionMetadata(startFrame.xml) || containsUnsupportedMotionMetadata(endFrame.xml)) {
    return 'frame XML contains unsupported motion metadata';
  }

  const startStructureRejectionReason = classicMotionFrameStructureRejectionReason(startFrame, 'start');
  if (startStructureRejectionReason) return startStructureRejectionReason;
  const endStructureRejectionReason = classicMotionFrameStructureRejectionReason(endFrame, 'end');
  if (endStructureRejectionReason) return endStructureRejectionReason;

  const startElements = frameDisplayElements(startFrame);
  const endElements = frameDisplayElements(endFrame);
  if (startElements.length === 0 || startElements.length !== endElements.length) {
    return 'Classic Motion endpoints must preserve the same non-empty display element count';
  }
  const allowedInstanceAttributes = (target: FlaXflElementBlock): boolean =>
    Object.keys(target.attributes).every((name) => CLASSIC_MOTION_INSTANCE_ATTRIBUTES.has(name));
  for (let index = 0; index < startElements.length; index += 1) {
    const startTarget = startElements[index]!;
    const endTarget = endElements[index]!;
    if (startTarget.name !== 'DOMSymbolInstance' || endTarget.name !== 'DOMSymbolInstance' ||
        !elementIsVisible(startTarget.attributes) || !elementIsVisible(endTarget.attributes)) {
      return `Classic Motion display element ${index} must remain a visible symbol instance`;
    }
    if (!allowedInstanceAttributes(startTarget) || !allowedInstanceAttributes(endTarget)) {
      return `Classic Motion symbol instance ${index} contains unsupported attributes`;
    }
    const startBlend = parseXflBlendMode(startTarget.attributes.blendMode);
    if (!startBlend.ok) return startBlend.reason;
    const endBlend = parseXflBlendMode(endTarget.attributes.blendMode);
    if (!endBlend.ok) return endBlend.reason;
    if (startBlend.blendMode !== endBlend.blendMode) {
      return `Classic Motion symbol instance ${index} changes blendMode between keyframes`;
    }
    if (startTarget.attributes.libraryItemName !== endTarget.attributes.libraryItemName ||
        startTarget.attributes.symbolType !== endTarget.attributes.symbolType) {
      return `Classic Motion symbol identity changes at source order ${index}`;
    }
    if (startTarget.attributes.symbolType !== 'graphic') {
      return `Classic Motion symbol ${index} is not a Graphic instance`;
    }
    for (const name of ['centerPoint3DX', 'centerPoint3DY']) {
      for (const target of [startTarget, endTarget]) {
        const raw = target.attributes[name];
        if (raw !== undefined && !Number.isFinite(Number(raw))) {
          return `symbol instance ${name} must be finite`;
        }
      }
    }
    for (const target of [startTarget, endTarget]) {
      const rawDepth = target.attributes.centerPoint3DZ;
      // Animate also writes the native depth field on ordinary 2D keys.
      if (rawDepth !== undefined && (!rawDepth.trim() || Number(rawDepth) !== 0)) {
        return 'symbol instance centerPoint3DZ must be a numeric zero for Classic Motion';
      }
    }
    const startColor = readSymbolColorTransform(startTarget, 'classic-motion');
    if (!startColor.ok) return startColor.message;
    const endColor = readSymbolColorTransform(endTarget, 'classic-motion');
    if (!endColor.ok) return endColor.message;
    const startFilters = readInstanceFilters(startTarget);
    if (!startFilters) return `Classic Motion symbol instance ${index} contains unsupported filters`;
    const endFilters = readInstanceFilters(endTarget);
    if (!endFilters) return `Classic Motion symbol instance ${index} contains unsupported filters`;
    if (!classicMotionStaticFiltersMatch(startFilters, endFilters)) {
      return `Classic Motion symbol instance ${index} filters must remain identical in type, order, and values between endpoint keyframes`;
    }
  }

  const hasSupportedTransformChildren = (
    target: FlaXflElementBlock,
    allowColorTransform: boolean,
  ): boolean => {
    const children = getFlaXflDirectChildren(target.xml, target.name);
    const matrices = children.filter((child) => child.name === 'matrix');
    const points = children.filter((child) => child.name === 'transformationPoint');
    const colors = children.filter((child) => child.name === 'color');
    const filters = children.filter((child) => child.name === 'filters');
    if (matrices.length > 1 || points.length > 1 || colors.length > 1 || filters.length > 1 ||
        children.some((child) => child.name !== 'matrix' && child.name !== 'transformationPoint' &&
          child.name !== 'filters' && !(allowColorTransform && child.name === 'color'))) {
      return false;
    }
    const matrixWrapper = matrices[0];
    if (matrixWrapper) {
      const matrixValues = getFlaXflDirectChildren(matrixWrapper.xml, 'matrix');
      const matrix = matrixValues[0];
      if (matrixValues.length !== 1 || matrix?.name !== 'Matrix' ||
          getFlaXflDirectChildren(matrix.xml, 'Matrix').length !== 0 ||
          Object.entries(matrix.attributes).some(([name, value]) =>
            !['a', 'b', 'c', 'd', 'tx', 'ty'].includes(name) ||
            value.trim() === '' || !Number.isFinite(Number(value)))) return false;
    }
    if (points.length === 1) {
      const pointValues = getFlaXflDirectChildren(points[0]!.xml, 'transformationPoint');
      if (pointValues.length !== 1 || pointValues[0]?.name !== 'Point' ||
          Object.keys(pointValues[0].attributes).some((name) => name !== 'x' && name !== 'y') ||
          Object.values(pointValues[0].attributes).some((value) => !Number.isFinite(Number(value)))) {
        return false;
      }
    }
    if (colors.length > 0 && !allowColorTransform) return false;
    return true;
  };
  for (let index = 0; index < startElements.length; index += 1) {
    const startTarget = startElements[index]!;
    const endTarget = endElements[index]!;
    if (!hasSupportedTransformChildren(startTarget, true) || !hasSupportedTransformChildren(endTarget, true)) {
      return `symbol instance ${index} matrix, color, or transformation point is outside the supported structure`;
    }
  }
  return null;
}

type RigCalculationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly message: string; readonly fromObjectMotion?: true; readonly budgetExceeded?: true };

interface RigEvaluationContext {
  readonly parentLocalKeys: boolean;
  readonly timelineXml: string;
  readonly state: SourceBuildState;
  readonly frameSpanIndex: FlaTimelineFrameSpanIndex<FlaXflElementBlock>;
  readonly layers: readonly FlaXflElementBlock[];
  /** Scoped to one Graphic frame build; never shared across timelines or requests. */
  readonly matrixCache: Map<string, RigLayerMatrixEvaluation>;
  readonly onMatrixComputed?: (layerIndex: number, frameIndex: number) => void;
}

// Advanced-layer XFL stores each child in the parent's coordinate system.
// Removing the parent pose again detaches a held child as well as a tweened
// one. Preserve the original absolute-key handling on ordinary timelines.
function rigKeyToParentSpace(context: RigEvaluationContext, parent: FlaDisplayListMatrix) {
  return context.parentLocalKeys ? FLA_DISPLAY_LIST_IDENTITY_MATRIX : inverse(parent);
}

interface RigLayerMatrixEvaluation {
  readonly matrix: FlaDisplayListMatrix;
  /** Layers visited while producing this pose, used to retain ancestry checks on cache hits. */
  readonly dependencies: readonly number[];
  /** Longest additional parent chain below this layer for depth checks on cache hits. */
  readonly maxParentDepth: number;
}

interface RigMotionParentPoses {
  readonly parentLayerIndex: number;
  readonly start: RigLayerMatrixEvaluation;
  readonly end: RigLayerMatrixEvaluation;
  readonly current: RigLayerMatrixEvaluation;
  readonly dependencies: readonly number[];
  readonly maxParentDepth: number;
}

function isRigDisplayLayer(layer: FlaXflElementBlock | undefined): boolean {
  const layerType = (layer?.attributes.layerType ?? '').trim().toLocaleLowerCase('en-US');
  return layerType === '' || layerType === 'normal' || layerType === 'mask' || layerType === 'masked';
}

/**
 * DOMFrame.parentLayerIndex is the keyframe's Rig id. DOMLayer.parentLayerIndex
 * remains the separate folder/mask/guide hierarchy field.
 */
function rigParentLayerForFrame(
  frame: FlaXflElementBlock,
  childLayerIndex: number,
  layers: readonly FlaXflElementBlock[],
): RigCalculationResult<number | null> {
  const rawRigId = frame.attributes.parentLayerIndex;
  if (rawRigId === undefined) return { ok: true, value: null };
  if (!/^\d+$/u.test(rawRigId) || !Number.isSafeInteger(Number(rawRigId))) {
    return { ok: false, message: `DOMFrame parentLayerIndex=${rawRigId} is not a numeric Rig id` };
  }
  if (!isRigDisplayLayer(layers[childLayerIndex])) {
    return { ok: false, message: 'Rig parenting requires a display layer' };
  }
  const matches = layers.flatMap((layer, layerIndex) =>
    layer.attributes.layerRiggingIndex === rawRigId ? [layerIndex] : [],
  );
  if (matches.length === 0) {
    return { ok: false, message: `DOMFrame Rig parent id ${rawRigId} has no DOMLayer.layerRiggingIndex match` };
  }
  if (matches.length !== 1) {
    return { ok: false, message: `DOMLayer.layerRiggingIndex ${rawRigId} is ambiguous` };
  }
  const parentLayerIndex = matches[0]!;
  if (parentLayerIndex === childLayerIndex) {
    return { ok: false, message: `DOMFrame Rig parent id ${rawRigId} points to its own layer` };
  }
  if (!isRigDisplayLayer(layers[parentLayerIndex])) {
    return { ok: false, message: `DOMFrame Rig parent id ${rawRigId} does not resolve to a display layer` };
  }
  return { ok: true, value: parentLayerIndex };
}

function motionGuideLayerFor(
  layerIndex: number,
  layers: readonly FlaXflElementBlock[],
): RigCalculationResult<number | null> {
  const layer = layers[layerIndex];
  if (!layer) return { ok: false, message: `XFL layer ${layerIndex} is missing` };
  const rawParent = layer.attributes.parentLayerIndex;
  if (rawParent === undefined) return { ok: true, value: null };
  if (!/^\d+$/u.test(rawParent) || !Number.isSafeInteger(Number(rawParent))) {
    return { ok: false, message: `DOMLayer parentLayerIndex=${rawParent} is not a valid layer ordinal` };
  }
  const parentLayerIndex = Number(rawParent);
  if (parentLayerIndex >= layerIndex) return { ok: true, value: null };
  const parentLayer = layers[parentLayerIndex];
  if (!parentLayer) return { ok: true, value: null };
  const parentType = (parentLayer.attributes.layerType ?? '').trim().toLocaleLowerCase('en-US');
  return { ok: true, value: parentType === 'guide' ? parentLayerIndex : null };
}

interface SoleGraphicFrameObject {
  readonly instance: FlaXflElementBlock;
  readonly matrix: FlaDisplayListMatrix;
}

function soleGraphicFrameObject(
  frame: FlaXflElementBlock,
  role: string,
): RigCalculationResult<SoleGraphicFrameObject> {
  const elements = frameDisplayElements(frame);
  if (elements.length !== 1) {
    return { ok: false, message: `${role} parent frame must contain exactly one display object` };
  }
  const instance = elements[0];
  if (!instance || instance.name !== 'DOMSymbolInstance' || !elementIsVisible(instance.attributes)) {
    return { ok: false, message: `${role} parent object must be one visible Graphic instance` };
  }
  const symbolType = (instance.attributes.symbolType ?? 'graphic').trim().toLocaleLowerCase('en-US');
  if (symbolType !== 'graphic') {
    return { ok: false, message: `${role} parent object is not a Graphic instance` };
  }
  const matrix = readDirectMatrix(instance);
  return matrix.ok
    ? { ok: true, value: { instance, matrix: matrix.matrix } }
    : { ok: false, message: matrix.message };
}

function soleGraphicFrameMatrix(
  frame: FlaXflElementBlock,
  role: string,
): RigCalculationResult<FlaDisplayListMatrix> {
  const object = soleGraphicFrameObject(frame, role);
  return object.ok
    ? { ok: true, value: object.value.matrix }
    : object;
}

function sampleObjectMotion(
  frame: FlaXflElementBlock,
  offset: number,
  state: SourceBuildState,
): RigCalculationResult<{
  readonly color: ClassicMotionColorParseResult;
  readonly pose: ObjectMotionPose;
}> {
  const target = readObjectMotionTarget(frame);
  if (!target.ok) return { ...target, fromObjectMotion: true };
  const { instance, matrix } = target.value;
  const pivot = readDirectTransformationPoint(instance);
  if (!pivot) return { ok: false, message: '此帧的对象补间转轴无效', fromObjectMotion: true };
  let core = state.objectMotionCurves.get(frame);
  if (!core) {
    const authoredFilters = readInstanceFilters(instance);
    if (!authoredFilters) return { ok: false, message: 'Unsupported or out-of-budget XFL instance filters', fromObjectMotion: true };
    core = parseFlaObjectMotion(frame, getFlaXflDirectChildren, authoredFilters);
    state.objectMotionCurves.set(frame, core);
  }
  const color = readSymbolColorTransform(instance, 'object-motion');
  const sampled = core.ok
    ? evaluateFlaObjectMotion(core.value, offset, state.sourceFps, matrix, pivot, color.ok ? color.transform?.tintRgb : undefined)
    : core;
  return sampled.ok ? { ok: true, value: { color, pose: sampled.value } }
    : { ...sampled, fromObjectMotion: true };
}

function readObjectMotionTarget(frame: FlaXflElementBlock): RigCalculationResult<SoleGraphicFrameObject> {
  const elements = frameDisplayElements(frame);
  const instance = elements[0];
  if (elements.length !== 1 || instance?.name !== 'DOMSymbolInstance' ||
      !elementIsVisible(instance.attributes)) {
    return { ok: false, message: '此帧的对象补间需要一个可见的元件实例' };
  }
  if (directChild(instance.xml, instance.name, 'matrix3D')) {
    return { ok: false, message: '此帧的对象补间包含暂未支持的三维变换' };
  }
  const blend = parseXflBlendMode(instance.attributes.blendMode);
  if (!blend.ok) return { ok: false, message: blend.reason };
  const matrix = readDirectMatrix(instance);
  return matrix.ok ? { ok: true, value: { instance, matrix: matrix.matrix } }
    : { ok: false, message: '此帧的对象补间起始位置无效' };
}

function rigMotionParentPoses(
  context: RigEvaluationContext,
  childLayerIndex: number,
  startFrame: FlaXflElementBlock,
  endFrame: FlaXflElementBlock,
  frameIndex: number,
  ancestry: readonly number[],
): RigCalculationResult<RigMotionParentPoses | null> {
  const startParent = rigParentLayerForFrame(startFrame, childLayerIndex, context.layers);
  if (!startParent.ok) return startParent;
  const endParent = rigParentLayerForFrame(endFrame, childLayerIndex, context.layers);
  if (!endParent.ok) return endParent;
  if (startParent.value !== endParent.value) {
    return { ok: false, message: 'Classic Motion Rig parent id changes between endpoint keyframes' };
  }
  const parentLayerIndex = startParent.value;
  if (parentLayerIndex === null) return { ok: true, value: null };
  if (ancestry.length > MAX_RIG_PARENT_DEPTH) {
    return { ok: false, budgetExceeded: true, message: `Rig parent chain exceeds depth ${MAX_RIG_PARENT_DEPTH}` };
  }
  const start = evaluateRigLayerObjectMatrix(context, parentLayerIndex, Number(startFrame.attributes.index), ancestry);
  if (!start.ok) return start;
  const end = evaluateRigLayerObjectMatrix(context, parentLayerIndex, Number(endFrame.attributes.index), ancestry);
  if (!end.ok) return end;
  const current = evaluateRigLayerObjectMatrix(context, parentLayerIndex, frameIndex, ancestry);
  if (!current.ok) return current;
  const dependencies = [...new Set([
    ...start.value.dependencies,
    ...end.value.dependencies,
    ...current.value.dependencies,
  ])];
  return {
    ok: true,
    value: {
      parentLayerIndex,
      start: start.value,
      end: end.value,
      current: current.value,
      dependencies,
      maxParentDepth: Math.max(
        start.value.maxParentDepth,
        end.value.maxParentDepth,
        current.value.maxParentDepth,
      ),
    },
  };
}

function classicMotionProgress(
  frame: FlaXflElementBlock,
  frameIndex: number,
  spanIndex: number,
  duration: number,
): RigCalculationResult<{ readonly progress: number; readonly rotation?: FlaMotionTweenRotation }> {
  const rotation = classicMotionRotationForFrame(frame);
  if (!rotation.ok) return { ok: false, message: rotation.message };
  const ease = classicMotionEasesForFrame(frame);
  if (!ease.ok) return { ok: false, message: ease.message };
  const evaluated = evaluateFlaViewerClassicTweenProgress(
    (frameIndex - spanIndex) / duration,
    ease.acceleration,
    ease.eases,
  );
  if (!evaluated.ok) return { ok: false, message: evaluated.message };
  return {
    ok: true,
    value: {
      progress: evaluated.progress,
      ...(rotation.rotation ? { rotation: rotation.rotation } : {}),
    },
  };
}

function evaluateRigLayerObjectMatrix(
  context: RigEvaluationContext,
  layerIndex: number,
  frameIndex: number,
  ancestry: readonly number[] = [],
): RigCalculationResult<RigLayerMatrixEvaluation> {
  if (ancestry.includes(layerIndex)) {
    return { ok: false, message: `Rig parent cycle detected at layer ${layerIndex}` };
  }
  const cacheKey = `${layerIndex}:${frameIndex}`;
  const cached = context.matrixCache.get(cacheKey);
  if (cached) {
    const cyclicDependency = cached.dependencies.find((dependency) => ancestry.includes(dependency));
    if (cyclicDependency !== undefined) {
      return { ok: false, message: `Rig parent cycle detected at layer ${cyclicDependency}` };
    }
    if (cached.maxParentDepth > 0 && ancestry.length + cached.maxParentDepth > MAX_RIG_PARENT_DEPTH) {
      return { ok: false, budgetExceeded: true, message: `Rig parent chain exceeds depth ${MAX_RIG_PARENT_DEPTH}` };
    }
    return { ok: true, value: cached };
  }
  const evaluated = computeRigLayerObjectMatrix(context, layerIndex, frameIndex, ancestry);
  if (evaluated.ok) {
    context.matrixCache.set(cacheKey, evaluated.value);
    context.onMatrixComputed?.(layerIndex, frameIndex);
  }
  return evaluated;
}

function computeRigLayerObjectMatrix(
  context: RigEvaluationContext,
  layerIndex: number,
  frameIndex: number,
  ancestry: readonly number[],
): RigCalculationResult<RigLayerMatrixEvaluation> {
  const layer = context.layers[layerIndex];
  const indexedLayer = context.frameSpanIndex.layers[layerIndex];
  if (!layer || !indexedLayer) return { ok: false, message: `Rig parent layer ${layerIndex} has no frame spans` };
  if (!isRigDisplayLayer(layer)) return { ok: false, message: `Rig parent layer ${layerIndex} is not a display layer` };
  const span = indexedLayer.spans.find((candidate) =>
    candidate.index <= frameIndex && frameIndex < candidate.endExclusive);
  if (!span) return { ok: false, message: `Rig parent layer ${layerIndex} has no authored pose at frame ${frameIndex}` };
  const nextAncestry = [...ancestry, layerIndex];

  if (span.tweenType === 'shape' && frameIndex > span.index) {
    return { ok: false, message: `Rig parent layer ${layerIndex} uses unsupported Shape Tween interpolation` };
  }
  // Animate can leave the Motion flag on the final one-frame key. It supplies
  // the authored endpoint for a child tween, with no outgoing interval to sample.
  const terminalKey = span.duration === 1 && span === indexedLayer.spans.at(-1);
  if (span.tweenType === 'motion' && !terminalKey) {
    const endSpan = indexedLayer.spans.find((candidate) => candidate.index === span.endExclusive);
    if (!endSpan) return { ok: false, message: `Rig parent layer ${layerIndex} is missing its Motion endpoint` };
    const pairRejection = classicMotionFramePairRejectionReason(
      span.sourceFrame,
      endSpan.sourceFrame,
      span.index,
      span.duration,
    );
    if (pairRejection) {
      return { ok: false, message: `Rig parent Classic Motion is unsupported: ${pairRejection}` };
    }
    const guide = motionGuideLayerFor(layerIndex, context.layers);
    if (!guide.ok) return guide;
    if (guide.value !== null) {
      return { ok: false, message: `Rig parent Motion Guide on layer ${guide.value} requires unsupported path evaluation` };
    }
    const startObject = soleGraphicFrameObject(span.sourceFrame, 'start');
    if (!startObject.ok) return startObject;
    const endObject = soleGraphicFrameObject(endSpan.sourceFrame, 'end');
    if (!endObject.ok) return endObject;
    const startPivot = readDirectTransformationPoint(startObject.value.instance);
    const endPivot = readDirectTransformationPoint(endObject.value.instance);
    if (!startPivot || !endPivot) {
      return { ok: false, message: 'Rig parent transformation point is invalid' };
    }
    const parentPoses = rigMotionParentPoses(
      context,
      layerIndex,
      span.sourceFrame,
      endSpan.sourceFrame,
      frameIndex,
      nextAncestry,
    );
    if (!parentPoses.ok) return parentPoses;
    const tween = classicMotionProgress(span.sourceFrame, frameIndex, span.index, span.duration);
    if (!tween.ok) return tween;
    let from = startObject.value.matrix;
    let to = endObject.value.matrix;
    if (parentPoses.value) {
      const parentStartInverse = rigKeyToParentSpace(context, parentPoses.value.start.matrix);
      const parentEndInverse = rigKeyToParentSpace(context, parentPoses.value.end.matrix);
      if (!parentStartInverse || !parentEndInverse) {
        return { ok: false, message: 'Rig parent endpoint matrix is singular' };
      }
      from = multiplyAffineMatrices(parentStartInverse, from);
      to = multiplyAffineMatrices(parentEndInverse, to);
    }
    const interpolated = interpolateFlaClassicMotionInstanceTransform(
      from,
      to,
      tween.value.progress,
      tween.value.rotation,
      startPivot,
      endPivot,
    );
    if (!interpolated.ok) return { ok: false, message: interpolated.message };
    const dependencies = parentPoses.value
      ? [...new Set([layerIndex, ...parentPoses.value.dependencies])]
      : [layerIndex];
    return {
      ok: true,
      value: {
        matrix: parentPoses.value
          ? multiplyAffineMatrices(parentPoses.value.current.matrix, interpolated.matrix)
          : interpolated.matrix,
        dependencies,
        maxParentDepth: parentPoses.value ? 1 + parentPoses.value.maxParentDepth : 0,
      },
    };
  }

  const motion = span.tweenType === 'motion object'
    ? sampleObjectMotion(span.sourceFrame, frameIndex - span.index, context.state)
    : undefined;
  if (motion && !motion.ok) return motion;
  const authoredMatrix = motion ? { ok: true as const, value: motion.value.pose.matrix }
    : soleGraphicFrameMatrix(span.sourceFrame, 'authored');
  if (!authoredMatrix.ok) return authoredMatrix;
  const parent = rigParentLayerForFrame(span.sourceFrame, layerIndex, context.layers);
  if (!parent.ok) return parent;
  if (parent.value === null) {
    return {
      ok: true,
      value: { matrix: authoredMatrix.value, dependencies: [layerIndex], maxParentDepth: 0 },
    };
  }
  if (nextAncestry.length > MAX_RIG_PARENT_DEPTH) {
    return { ok: false, budgetExceeded: true, message: `Rig parent chain exceeds depth ${MAX_RIG_PARENT_DEPTH}` };
  }
  const parentAtStart = evaluateRigLayerObjectMatrix(context, parent.value, span.index, nextAncestry);
  if (!parentAtStart.ok) return parentAtStart;
  const parentAtFrame = evaluateRigLayerObjectMatrix(context, parent.value, frameIndex, nextAncestry);
  if (!parentAtFrame.ok) return parentAtFrame;
  const startInverse = rigKeyToParentSpace(context, parentAtStart.value.matrix);
  if (!startInverse) return { ok: false, message: 'Rig parent keyframe matrix is singular' };
  return {
    ok: true,
    value: {
      matrix: multiplyAffineMatrices(multiplyAffineMatrices(parentAtFrame.value.matrix, startInverse), authoredMatrix.value),
      dependencies: [...new Set([
        layerIndex,
        ...parentAtStart.value.dependencies,
        ...parentAtFrame.value.dependencies,
      ])],
      maxParentDepth: 1 + Math.max(
        parentAtStart.value.maxParentDepth,
        parentAtFrame.value.maxParentDepth,
      ),
    },
  };
}

/** Apply a parent-space pose correction to both the matrix and its authored 3D pivot. */
function transformProjectionPivot(
  projection: FlaInstanceProjection,
  original: FlaDisplayListMatrix,
  correction: FlaDisplayListMatrix,
): FlaInstanceProjection {
  if (projection.pivotX === undefined && projection.pivotY === undefined) return projection;
  const x = projection.pivotX ?? original.tx;
  const y = projection.pivotY ?? original.ty;
  return {
    ...projection,
    pivotX: correction.a * x + correction.c * y + correction.tx,
    pivotY: correction.b * x + correction.d * y + correction.ty,
  };
}

function applyDisplayElementPose(element: FlaDisplayListElement, correction: FlaDisplayListMatrix) {
  const original = element.localTransform ?? FLA_DISPLAY_LIST_IDENTITY_MATRIX;
  const localTransform = multiplyAffineMatrices(correction, original);
  if (element.kind !== 'symbol' || !element.projection3D) return { ...element, localTransform };
  return { ...element, localTransform, projection3D: transformProjectionPivot(element.projection3D, original, correction) };
}

function applyRigCorrectionToElements(
  context: RigEvaluationContext,
  layerIndex: number,
  frame: FlaXflElementBlock,
  frameIndex: number,
  frameSpanStart: number,
  elements: readonly FlaDisplayListElement[],
): RigCalculationResult<readonly FlaDisplayListElement[]> {
  const parent = rigParentLayerForFrame(frame, layerIndex, context.layers);
  if (!parent.ok) return parent;
  if (parent.value === null) return { ok: true, value: elements };
  const ancestry = [layerIndex];
  if (ancestry.length > MAX_RIG_PARENT_DEPTH) {
    return { ok: false, budgetExceeded: true, message: `Rig parent chain exceeds depth ${MAX_RIG_PARENT_DEPTH}` };
  }
  const parentAtStart = evaluateRigLayerObjectMatrix(context, parent.value, frameSpanStart, ancestry);
  if (!parentAtStart.ok) return parentAtStart;
  const parentAtFrame = evaluateRigLayerObjectMatrix(context, parent.value, frameIndex, ancestry);
  if (!parentAtFrame.ok) return parentAtFrame;
  const startInverse = rigKeyToParentSpace(context, parentAtStart.value.matrix);
  if (!startInverse) return { ok: false, message: 'Rig parent keyframe matrix is singular' };
  const correction = multiplyAffineMatrices(parentAtFrame.value.matrix, startInverse);
  return {
    ok: true,
    value: elements.map((element) => applyDisplayElementPose(element, correction)),
  };
}

function isClassicMotionSpan(
  startFrame: FlaXflElementBlock,
  endFrame: FlaXflElementBlock,
  startIndex: number,
  duration: number,
): boolean {
  const rejectionReason = classicMotionFramePairRejectionReason(startFrame, endFrame, startIndex, duration);
  return startIndex >= 0 && rejectionReason === null;
}

type ClassicMotionSyncFrameSpan = FlaNormalizedFrameSpan<FlaXflElementBlock>;

interface ClassicMotionSyncFirstFrameState {
  readonly libraryItemName: string;
  readonly firstFrame: number;
  readonly inherited: boolean;
}

type ClassicMotionSyncFirstFrameResult =
  | { readonly ok: true; readonly firstFrames: readonly (number | undefined)[] }
  | { readonly ok: false; readonly message: string };

function parseAuthoredGraphicFirstFrame(frame: FlaXflElementBlock): number | null {
  const raw = frame.attributes.firstFrame;
  if (raw === undefined) return 0;
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/**
 * Resolve the first-frame origin Flare carries through adjacent, synchronized
 * Classic Motion keys. Element order and library identity are both retained;
 * source-authored firstFrame values remain on the parsed display elements.
 */
function classicMotionSyncFirstFrames(
  spans: readonly ClassicMotionSyncFrameSpan[],
  currentSpan: ClassicMotionSyncFrameSpan,
): ClassicMotionSyncFirstFrameResult {
  let currentPosition = spans.indexOf(currentSpan);
  if (currentPosition < 0) {
    currentPosition = spans.findIndex((span) => span.index === currentSpan.index);
  }
  if (currentPosition < 0) return { ok: true, firstFrames: [] };

  const reversedChain = [currentSpan];
  let successor = currentSpan;
  while (currentPosition > 0) {
    const previous = spans[currentPosition - 1];
    if (!previous || previous.tweenType !== 'motion' ||
        previous.sourceFrame.attributes.motionTweenSync !== 'true' ||
        previous.endExclusive !== successor.index ||
        !isClassicMotionSpan(previous.sourceFrame, successor.sourceFrame, previous.index, previous.duration)) {
      break;
    }
    reversedChain.push(previous);
    successor = previous;
    currentPosition -= 1;
  }
  if (reversedChain.length < 2) return { ok: true, firstFrames: [] };

  const chain = reversedChain.reverse();
  const readFrameState = (
    frame: FlaXflElementBlock,
    frameIndex: number,
  ): { readonly ok: true; readonly states: readonly (ClassicMotionSyncFirstFrameState | undefined)[] } |
    { readonly ok: false; readonly message: string } => {
    const elements = frameDisplayElements(frame);
    const states: (ClassicMotionSyncFirstFrameState | undefined)[] = [];
    for (let elementIndex = 0; elementIndex < elements.length; elementIndex += 1) {
      const element = elements[elementIndex];
      if (element?.name !== 'DOMSymbolInstance') {
        states.push(undefined);
        continue;
      }
      const libraryItemName = element.attributes.libraryItemName?.trim();
      const firstFrame = parseAuthoredGraphicFirstFrame(element);
      if (!libraryItemName || firstFrame === null) {
        return {
          ok: false,
          message: `Classic Motion Sync keyframe ${frameIndex} has an invalid Graphic instance identity or firstFrame at element ${elementIndex}`,
        };
      }
      states.push({ libraryItemName, firstFrame, inherited: false });
    }
    return { ok: true, states };
  };

  const firstSpan = chain[0];
  if (!firstSpan) return { ok: true, firstFrames: [] };
  let statesResult = readFrameState(firstSpan.sourceFrame, firstSpan.index);
  if (!statesResult.ok) return statesResult;
  let states = statesResult.states;

  for (let chainIndex = 1; chainIndex < chain.length; chainIndex += 1) {
    const previousSpan = chain[chainIndex - 1];
    const current = chain[chainIndex];
    if (!previousSpan || !current) continue;
    const step = current.index - previousSpan.index;
    if (!Number.isSafeInteger(step) || step <= 0) {
      return { ok: false, message: `Classic Motion Sync keyframe ${current.index} has an invalid frame interval` };
    }
    statesResult = readFrameState(current.sourceFrame, current.index);
    if (!statesResult.ok) return statesResult;
    const authoredStates = statesResult.states;
    const nextStates: (ClassicMotionSyncFirstFrameState | undefined)[] = [];
    for (let elementIndex = 0; elementIndex < authoredStates.length; elementIndex += 1) {
      const authored = authoredStates[elementIndex];
      if (!authored) {
        nextStates.push(undefined);
        continue;
      }
      const previous = states[elementIndex];
      if (previous?.libraryItemName === authored.libraryItemName) {
        const firstFrame = previous.firstFrame + step;
        if (!Number.isSafeInteger(firstFrame)) {
          return {
            ok: false,
            message: `Classic Motion Sync firstFrame exceeds the safe range at keyframe ${current.index}, element ${elementIndex}`,
          };
        }
        nextStates.push({ ...authored, firstFrame, inherited: true });
      } else {
        nextStates.push(authored);
      }
    }
    states = nextStates;
  }

  return {
    ok: true,
    firstFrames: states.map((state) => state?.inherited ? state.firstFrame : undefined),
  };
}

function applyClassicMotionSyncFirstFrames(
  elements: readonly FlaDisplayListElement[],
  firstFrames: readonly (number | undefined)[],
): readonly FlaDisplayListElement[] {
  if (firstFrames.length === 0) return elements;
  return elements.map((element, index) => {
    const synchronizedFirstFrame = firstFrames[index];
    if (element.kind !== 'symbol' || synchronizedFirstFrame === undefined) return element;
    return { ...element, synchronizedFirstFrame };
  });
}

/** XFL lists timeline layers front-to-back; Panda frame contexts paint back-to-front. */
function normalizeXflTimelineLayersForPainterOrder<T>(
  layers: readonly T[],
): readonly T[] {
  return [...layers].reverse();
}

function buildObjectMotionFrameElements(
  frame: FlaXflElementBlock,
  spanStart: number,
  frameIndex: number,
  scope: string,
  layerIndex: number,
  context: RigEvaluationContext,
  unsupportedDisplayReasons: string[],
): FlaStaticSnapshotDisplaySourceResult<readonly FlaDisplayListElement[]> {
  const sampled = sampleObjectMotion(frame, frameIndex - spanStart, context.state);
  if (!sampled.ok) return fail('RENDER_FAILED', sampled.message);
  const { color, pose } = sampled.value;
  if (!color.ok) return fail('RENDER_FAILED', color.message);
  const layer = context.frameSpanIndex.layers[layerIndex];
  const parsed = parseDisplayElements(directChild(frame.xml, 'DOMFrame', 'elements') ?? frame, {
    scope,
    parentWorld: FLA_DISPLAY_LIST_IDENTITY_MATRIX,
    depth: 0,
    path: `layer-${layerIndex}-frame-${spanStart}`,
    sourceParentFrameIndex: frameIndex,
    sourceParentFrameSpanStart: spanStart,
    sourceParentSpanTweenType: 'motion object',
    ...(layer ? { layerSpans: layer.spans } : {}),
    unsupportedDisplayReasons,
    state: context.state,
  });
  if (!parsed.ok) return parsed;
  const element = parsed.value[0];
  if (element?.kind !== 'symbol') return fail('RENDER_FAILED', '此帧的对象补间元件无法读取');
  const alpha = pose.alphaMultiplier ?? color.transform?.alphaMultiplier;
  const rgb = pose.rgbTransform ?? color.transform?.rgbTransform;
  // Match evaluated filter curves to authored instance filters by type and occurrence order,
  // preserving unanimated fields, duplicate same-type filters, and disabled filter slots.
  // Adapted from lifeart/fla-viewer src/motion-object.ts @ b14fa1d1 (ISC).
  let instanceFilters = element.instanceFilters;
  if (pose.filters?.length) {
    const merged = [...(element.instanceFilters ?? [])];
    const used = new Set<number>();
    for (const { kind, parameters } of pose.filters) {
      const matchIndex = merged.findIndex((candidate, index) => candidate.kind === kind && !used.has(index));
      if (matchIndex < 0) {
        if (Object.keys(parameters).length > 0) {
          return fail('RENDER_FAILED', 'Instance filter animation has no matching authored filter');
        }
        continue;
      }
      used.add(matchIndex);
      const authored = merged[matchIndex]!;
      if (authored.enabled) {
        merged[matchIndex] = { ...authored, ...parameters };
      }
    }
    instanceFilters = merged;
  }
  let projection3D = element.projection3D;
  if (projection3D !== null && (projection3D !== undefined || pose.projection3D !== undefined)) {
    const baseMatrix = element.localTransform ?? FLA_DISPLAY_LIST_IDENTITY_MATRIX;
    const rotationX = pose.projection3D?.rotationX ?? projection3D?.rotationX ?? 0;
    const rotationY = pose.projection3D?.rotationY ?? projection3D?.rotationY ?? 0;
    const depth = (projection3D?.depth ?? 0) + (pose.projection3D?.depthDelta ?? 0);
    if (Math.abs(rotationX) < 1e-9 && Math.abs(rotationY) < 1e-9 && Math.abs(depth) < 1e-9) {
      projection3D = undefined;
    } else {
      const baseProj = projection3D ?? context.state.perspective;
      const baseInverse = projection3D ? invertAffineMatrix(baseMatrix) : null;
      const relocated = projection3D && baseInverse
        ? transformProjectionPivot(projection3D, baseMatrix, multiplyAffineMatrices(pose.matrix, baseInverse))
        : undefined;
      projection3D = {
        focalLength: baseProj.focalLength,
        vanishingX: baseProj.vanishingX,
        vanishingY: baseProj.vanishingY,
        pivotX: relocated?.pivotX ?? pose.matrix.tx,
        pivotY: relocated?.pivotY ?? pose.matrix.ty,
        depth,
        rotationX,
        rotationY,
        // Object Motion already bakes Rotation_Z into pose.matrix; never apply Z twice.
        rotationZ: 0,
      };
    }
  }
  const { projection3D: _priorProjection3D, ...elementWithoutProjection } = element;
  void _priorProjection3D;
  const rigged = applyRigCorrectionToElements(context, layerIndex, frame, frameIndex, spanStart, [{
    ...elementWithoutProjection,
    localTransform: pose.matrix,
    ...(projection3D !== undefined ? { projection3D } : {}),
    ...(instanceFilters ? { instanceFilters } : {}),
    ...(alpha !== undefined ? { alphaMultiplier: alpha } : {}),
    ...(rgb ? { rgbTransform: rgb } : {}),
  }]);
  return rigged.ok ? rigged : fail('RENDER_FAILED', rigged.message);
}

function readIkPoseMatrices(
  frame: FlaXflElementBlock,
  count: number,
): LayerSampleResult<readonly FlaDisplayListMatrix[]> {
  const frameChildren = getFlaXflDirectChildren(frame.xml, frame.name);
  const lists = frameChildren.filter((child) => child.name === 'betweenFrameMatrixList');
  if (lists.length !== 1 || Object.keys(lists[0]!.attributes).length > 0) {
    return fail('UNSUPPORTED_IK_POSE', '骨架动作缺少有效的已保存姿态矩阵');
  }
  const nodes = getFlaXflDirectChildren(lists[0]!.xml, lists[0]!.name);
  if (count < 1 || nodes.length !== count) {
    return fail('UNSUPPORTED_IK_POSE', '骨架姿态矩阵数量与元件数及帧数不匹配');
  }
  const matrices: FlaDisplayListMatrix[] = [];
  for (const node of nodes) {
    const matrix = { ...FLA_DISPLAY_LIST_IDENTITY_MATRIX };
    if (node.name !== 'Matrix' ||
        getFlaXflDirectChildren(node.xml, node.name).length > 0 ||
        Object.entries(node.attributes).some(([key, value]) =>
          !Object.hasOwn(matrix, key) ||
          !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(value) ||
          !Number.isFinite(Number(value)))) {
      return fail('UNSUPPORTED_IK_POSE', '骨架动作包含无效的姿态矩阵或不支持的变形');
    }
    for (const key of Object.keys(matrix) as (keyof FlaDisplayListMatrix)[]) {
      if (node.attributes[key] !== undefined) matrix[key] = Number(node.attributes[key]);
    }
    matrices.push(matrix);
  }
  return { ok: true, value: matrices };
}

function buildIkPoseFrameElements(
  frame: FlaXflElementBlock,
  span: FlaTimelineFrameSpanMetadata,
  frameIndex: number,
  scope: string,
  layerIndex: number,
  state: SourceBuildState,
  layerReasons: string[],
): LayerSampleResult<readonly FlaDisplayListElement[]> {
  const container = directChild(frame.xml, frame.name, 'elements');
  const authored = container ? getFlaXflDirectChildren(container.xml, container.name) : [];
  if (!container || authored.some((element) => !['DOMSymbolInstance', 'DOMBitmapInstance', 'DOMShape'].includes(element.name)) ||
      /<(?:matrix3D|skin(?:ning|Weights)?|deform(?:ation)?|mesh|filters)\b/iu.test(frame.xml)) {
    return fail('UNSUPPORTED_IK_POSE', '此骨架片段包含无法匹配姿态的组合元件或暂不支持的变形');
  }
  const count = authored.length * span.duration;
  if (count > MAX_SOURCE_DISPLAY_NODES) {
    return fail('BUDGET_EXCEEDED', '骨架姿态矩阵超过读取上限');
  }
  let poses = state.ikPoses.get(frame);
  if (!poses) {
    poses = readIkPoseMatrices(frame, count);
    state.ikPoses.set(frame, poses);
  }
  if (!poses.ok) return poses;
  const parsed = parseDisplayElements(container, {
    scope,
    parentWorld: FLA_DISPLAY_LIST_IDENTITY_MATRIX,
    depth: 0,
    path: `layer-${layerIndex}-frame-${span.index}`,
    sourceParentFrameIndex: frameIndex,
    sourceParentFrameSpanStart: span.index,
    sourceParentSpanTweenType: 'IK pose',
    unsupportedDisplayReasons: layerReasons,
    state,
  });
  if (!parsed.ok) return parsed;
  const visibleOrdinals = authored.flatMap((element, index) => elementIsVisible(element.attributes) ? [index] : []);
  if (parsed.value.length !== visibleOrdinals.length) {
    return fail('UNSUPPORTED_IK_POSE', '骨架姿态与显示元件的顺序无法对齐');
  }
  const matrices = poses.value;
  const frameOffset = frameIndex - span.index;
  // XFL stores all frames of element zero first, followed by all frames of
  // element one. The pose operates in the parent space on the authored matrix.
  // The baked pose already contains IK propagation; do not apply Rig correction.
  const elements = parsed.value.map((element, index) =>
    applyDisplayElementPose(element, matrices[visibleOrdinals[index]! * span.duration + frameOffset]!));
  if (elements.some((element) => !Object.values(element.localTransform).every(Number.isFinite))) {
    return fail('UNSUPPORTED_IK_POSE', '骨架姿态变换超出支持范围');
  }
  return { ok: true, value: elements };
}

type SceneStage = { readonly width: number; readonly height: number };
type StageLayerView = { readonly matrix: FlaDisplayListMatrix | null; readonly depth: number; readonly warning?: string };

function withinStageProjectionBudget(matrix: FlaDisplayListMatrix): boolean {
  return [matrix.a, matrix.b, matrix.c, matrix.d].every((value) => Math.abs(value) <= 32) &&
    [matrix.tx, matrix.ty].every((value) => Math.abs(value) <= 262_144);
}

function authoredLayerDepth(span: FlaNormalizedFrameSpan<FlaXflElementBlock> | null): number {
  const raw = span?.sourceFrame.attributes.frameZDepth;
  if (raw === undefined) return 0;
  const value = raw.trim() ? Number(raw) : Number.NaN;
  return Math.abs(value) <= 65_536 ? value : Number.NaN;
}

function sceneStageViews(
  layers: readonly FlaXflElementBlock[],
  layerHierarchy: readonly SourceLayerHierarchy[],
  frameSpanIndex: FlaTimelineFrameSpanIndex<FlaXflElementBlock>,
  frameIndex: number,
  stage: SceneStage,
  state: SourceBuildState,
  cameraEnabled: boolean,
): RigCalculationResult<readonly StageLayerView[]> {
  const isCamera = (layer: FlaXflElementBlock) => layer.attributes.layerType?.toLowerCase() === 'camera';
  const cameraIndices = cameraEnabled ? layers.flatMap((layer, index) => isCamera(layer) ? [index] : []) : [];
  const invalid = (message: string): RigCalculationResult<never> => ({ ok: false, message });
  if (cameraIndices.length > 1) return invalid('Multiple native camera layers are unsupported');
  const center = { ...FLA_DISPLAY_LIST_IDENTITY_MATRIX, tx: stage.width / 2, ty: stage.height / 2 };
  let view = FLA_DISPLAY_LIST_IDENTITY_MATRIX;
  let cameraDepth = 0;
  const cameraIndex = cameraIndices[0];

  const sampleDepth = (spans: readonly FlaNormalizedFrameSpan<FlaXflElementBlock>[], span: FlaNormalizedFrameSpan<FlaXflElementBlock> | null) => {
    const start = authoredLayerDepth(span);
    if (span?.tweenType !== 'motion' || frameIndex === span.index) return start;
    const end = findCoveringSpan(spans, span.endExclusive);
    return end?.index === span.endExclusive
      ? start + (authoredLayerDepth(end) - start) * ((frameIndex - span.index) / span.duration)
      : start;
  };

  if (cameraIndex !== undefined) {
    const spans = frameSpanIndex.layers[cameraIndex]?.spans ?? [];
    const span = findCoveringSpan(spans, frameIndex);
    if (span) {
      const readCamera = (frame: FlaXflElementBlock) => {
        const elements = frameDisplayElements(frame);
        const camera = elements[0];
        if (elements.length !== 1 || camera?.name !== 'DOMSymbolInstance' ||
            camera.attributes.libraryItemName !== '__Camera__' ||
            directChild(camera.xml, camera.name, 'matrix3D') || frame.attributes.parentLayerIndex !== undefined) return null;
        const matrix = readDirectMatrix(camera);
        const pivot = readDirectTransformationPoint(camera);
        return matrix.ok && matrix.present && pivot ? { matrix: matrix.matrix, pivot } : null;
      };
      const start = readCamera(span.sourceFrame);
      if (!start) return invalid('Invalid native __Camera__ instance or unsupported 3D camera');
      let matrix = start.matrix;
      if (span.tweenType === 'motion object') {
        const sampled = sampleObjectMotion(span.sourceFrame, frameIndex - span.index, state);
        if (!sampled.ok || sampled.value.pose.filters) return invalid('Unsupported native camera Object Motion');
        matrix = sampled.value.pose.matrix;
      } else if (span.tweenType === 'motion' && frameIndex > span.index) {
        const endSpan = findCoveringSpan(spans, span.endExclusive);
        const end = endSpan?.index === span.endExclusive ? readCamera(endSpan.sourceFrame) : null;
        const ease = classicMotionEasesForFrame(span.sourceFrame);
        const rotation = classicMotionRotationForFrame(span.sourceFrame);
        if (!end || !ease.ok || !rotation.ok) return invalid('Unsupported native camera Classic Motion endpoints');
        const timing = evaluateFlaViewerClassicTweenProgress(
          (frameIndex - span.index) / span.duration, ease.acceleration, ease.eases,
        );
        if (!timing.ok) return invalid(timing.message);
        const sampled = interpolateFlaClassicMotionInstanceTransform(
          matrix, end.matrix, timing.progress, rotation.rotation, start.pivot, end.pivot,
        );
        if (!sampled.ok) return invalid(sampled.message);
        matrix = sampled.matrix;
      } else if (span.tweenType !== 'none' && span.tweenType !== 'motion') {
        return invalid('Unsupported native camera tween type');
      }
      const inverted = inverse(matrix);
      if (!inverted) return invalid('Native camera transform is singular');
      view = multiplyAffineMatrices(center, inverted);
      if (!Object.values(view).every(Number.isFinite)) return invalid('Native camera transform is not finite');
      cameraDepth = sampleDepth(spans, span);
      if (!Number.isFinite(cameraDepth)) return invalid('Invalid native camera depth');
    }
  }

  // Animate HTML5 Canvas native camera projection, cross-checked against the
  // public runtime conventions documented in lifeart/fla-viewer @ b14fa1d.
  const focalLength = 528.25;
  const result: StageLayerView[] = [];
  for (const [index, layer] of layers.entries()) {
    const isMask = layer.attributes.layerType?.toLowerCase() === 'mask' && !layerHierarchy[index]?.hiddenByFolder;
    if (!isMask && !frameSpanIndex.layers[index]?.visible) {
      result.push({ matrix: null, depth: 0 });
      continue;
    }
    const spans = frameSpanIndex.layers[index]?.spans ?? [];
    const span = findCoveringSpan(spans, frameIndex);
    if (!isMask && (!span || !frameHasPotentialDisplayElements(span.sourceFrame))) {
      result.push({ matrix: null, depth: 0 });
      continue;
    }
    const depth = sampleDepth(spans, span);
    if (!Number.isFinite(depth)) {
      result.push({ matrix: null, depth: 0, warning: '无效的图层景深' });
      continue;
    }
    const attached = cameraIndex !== undefined && layer.attributes.attachedToCamera === 'true';
    const relative = depth - (attached ? 0 : cameraDepth);
    const stackDepth = attached && cameraDepth !== 0 ? 2 * depth + cameraDepth : depth;
    if (relative <= -focalLength) {
      result.push({ matrix: null, depth: stackDepth });
      continue;
    }
    const scale = focalLength / (focalLength + relative);
    const projection = { a: scale, d: scale, b: 0, c: 0, tx: (1 - scale) * center.tx, ty: (1 - scale) * center.ty };
    const matrix = attached ? projection : multiplyAffineMatrices(projection, view);
    result.push(scale > 32 || !withinStageProjectionBudget(matrix) || !inverse(matrix)
      ? { matrix: null, depth: stackDepth, warning: '图层超出相机投影范围' }
      : { matrix, depth: stackDepth });
  }
  return { ok: true, value: result };
}

function buildGraphicFrameContext(
  timelineXml: string,
  frameSpanIndex: FlaTimelineFrameSpanIndex<FlaXflElementBlock>,
  frameIndex: number,
  scope: string,
  state: SourceBuildState,
  options?: {
    readonly onRigMatrixComputed?: (layerIndex: number, frameIndex: number) => void;
    readonly sceneStage?: SceneStage;
  },
): FlaStaticSnapshotDisplaySourceResult<FlaDisplayListFrameContext> {
  const resolution = resolveFlaTimelineFrameSpan(frameSpanIndex, frameIndex);
  if (!resolution.ok) return fail('RENDER_FAILED', resolution.message);

  const indexed = indexedLayers.get(frameSpanIndex);
  const layers = indexed?.xml === timelineXml ? indexed.layers : layersForTimeline(timelineXml);
  const layerHierarchy = layers.map((_, index) => sourceLayerHierarchy(layers, index));
  const stageViews = options?.sceneStage
    ? sceneStageViews(layers, layerHierarchy, frameSpanIndex, frameIndex, options.sceneStage, state,
      nativeCameraEnabled(timelineXml))
    : undefined;
  if (stageViews && !stageViews.ok) {
    return { ok: true, value: { frameIndex, layers: [], unsupportedDisplayReason: stageViews.message } };
  }
  const rigContext: RigEvaluationContext = {
    parentLocalKeys: layers.some(layer => layer.attributes.layerRiggingIndex !== undefined) &&
      nextTagToken(timelineXml, 0)?.attributes.layerDepthEnabled === 'true',
    timelineXml,
    state,
    frameSpanIndex,
    layers,
    matrixCache: new Map(),
    ...(options?.onRigMatrixComputed ? { onMatrixComputed: options.onRigMatrixComputed } : {}),
  };
  const projectionDiagnostics: string[] = [];
  const sourceLayerEvidence: FlaGraphicSourceLayerEvidence = { rows: [], omitted: 0 };
  const recordLayerEvidence = (layerIndex: number, evidence: Pick<FlaGraphicSourceLayerRow, 'kind'> &
    ({ kind: 'authored-hidden'; reason: 'layer-flag' | 'ancestor-folder' } |
      { kind: 'shape-tween-held-start'; sourceSpanStart: number; sourceSpanEndExclusive: number; fallbackFrame: number })) => {
    if (sourceLayerEvidence.rows.length >= FLA_SOURCE_LAYER_EVIDENCE_FRAME_LIMIT) {
      sourceLayerEvidence.omitted++;
      return;
    }
    const name = layers[layerIndex]?.attributes.name?.trim() || `Layer ${layerIndex + 1}`;
    sourceLayerEvidence.rows.push({ ...evidence, layerIndex, layerName: name.slice(0, 500),
      startFrame: frameIndex, endFrameExclusive: frameIndex + 1 });
  };
  const sampleLayer = (
    selection: FlaTimelineFrameSelection<FlaXflElementBlock>,
    layerReasons: string[],
    isMask: boolean,
  ): LayerSampleResult<{
    readonly elements: readonly FlaDisplayListElement[];
    readonly frameFilter?: FlaDisplayListFrameFilter;
  }> => {
    // Animate's export still uses mask geometry when the mask layer is hidden.
    const sampleVisible = selection.visible || isMask;
    let elements: readonly FlaDisplayListElement[] = [];
    let frameFilter: FlaDisplayListFrameFilter | undefined;
    let opacity = 1;
    let brightness: FlaDisplayListRgbTransform | undefined;
    if (selection.kind === 'ik-pose' && sampleVisible) {
      const sampled = buildIkPoseFrameElements(selection.sourceFrame, selection.span, frameIndex,
        scope, selection.layerIndex, state, layerReasons);
      if (!sampled.ok) return sampled;
      elements = sampled.value;
    } else if (selection.kind === 'object-motion' && sampleVisible) {
      const sampled = buildObjectMotionFrameElements(selection.sourceFrame, selection.span.index, frameIndex, scope,
          selection.layerIndex, rigContext, layerReasons);
      if (sampled.ok) elements = sampled.value;
      else if (sampled.code === 'BUDGET_EXCEEDED') return sampled;
      else layerReasons.push(sampled.message);
    } else if (selection.kind === 'unsupported-tween-interior' && sampleVisible &&
        selection.span.tweenType === 'shape') {
      const spans = frameSpanIndex.layers[selection.layerIndex]?.spans;
      const start = spans?.find((span) => span.index === selection.span.index);
      const end = spans?.find((span) => span.index === selection.span.endExclusive);
      if (!start) return fail('RENDER_FAILED', 'Shape Tween is missing its authored start keyframe');
      const startElements = frameDisplayElements(start.sourceFrame);
      const endElements = end ? frameDisplayElements(end.sourceFrame) : [];
      const startShape = startElements[0];
      const endShape = endElements[0];
      const sampled: ShapeTweenSampleResult = startElements.length === 1 && endElements.length === 1 &&
        startShape?.name === 'DOMShape' && endShape?.name === 'DOMShape'
        ? sampleSolidShapeTween(start.sourceFrame, startShape, endShape, (frameIndex - start.index) / start.duration, isMask)
        : { ok: false, reason: 'endpoint shape or element count mismatch' };
      if (isMask && !sampled.ok) return fail('RENDER_FAILED', '遮罩的形状补间超出支持范围');
      // When the morph pair is outside the supported subset, keep the authored
      // start drawing on this layer, record a local diagnostic with affected group
      // and source frame range, and continue evaluating the other layers.
      if (!sampled.ok) recordLayerEvidence(selection.layerIndex, { kind: 'shape-tween-held-start',
        sourceSpanStart: start.index, sourceSpanEndExclusive: start.endExclusive, fallbackFrame: start.index });
      if (!sampled.ok && projectionDiagnostics.length < 32) {
        const layerLabel = layers[selection.layerIndex]?.attributes.name?.trim() || `layer-${selection.layerIndex + 1}`;
        projectionDiagnostics.push(
          `${layerLabel}（${scope}，第 ${start.index + 1}–${start.endExclusive} 帧）：Shape Tween 回退至起始关键帧（${sampled.reason}）`.slice(0, 500),
        );
      }
      const frame = start.sourceFrame;
      const container = sampled.ok
        ? { name: 'elements', attributes: {}, xml: '<elements>' + sampled.xml + '</elements>' }
        : directChild(frame.xml, frame.name, 'elements') ?? frame;
      const parsed = parseDisplayElements(container, {
        scope,
        parentWorld: FLA_DISPLAY_LIST_IDENTITY_MATRIX,
        depth: 0,
        path: `layer-${selection.layerIndex}-frame-${frameIndex}`,
        sourceParentFrameIndex: frameIndex,
        sourceParentFrameSpanStart: start.index,
        sourceParentSpanTweenType: 'shape',
        unsupportedDisplayReasons: layerReasons,
        state,
      });
      if (!parsed.ok) return parsed;
      const rigged = applyRigCorrectionToElements(
        rigContext,
        selection.layerIndex,
        frame,
        frameIndex,
        start.index,
        parsed.value,
      );
      if (!rigged.ok) return fail('RENDER_FAILED', rigged.message);
      elements = rigged.value;
    } else if (selection.kind === 'authored-frame') {
      const frame = selection.sourceFrame;
      const authoredColor = frameColor(frame);
      if (authoredColor) {
        opacity = authoredColor.alphaMultiplier ?? 1;
        brightness = authoredColor.rgbTransform;
      } else layerReasons.push('Unsupported frame color transform');
      const elementContainer = directChild(frame.xml, 'DOMFrame', 'elements') ?? frame;
      const indexedLayer = frameSpanIndex.layers[selection.layerIndex];
      const selectedLayerSpan = indexedLayer?.spans.find((span) => span.index === selection.span.index);
      const syncFirstFrames = selectedLayerSpan && indexedLayer
        ? classicMotionSyncFirstFrames(indexedLayer.spans, selectedLayerSpan)
        : { ok: true as const, firstFrames: [] as readonly (number | undefined)[] };
      if (!syncFirstFrames.ok) {
        return fail('RENDER_FAILED', `Graphic frame ${frameIndex} has an unsupported Classic Motion Sync chain: ${syncFirstFrames.message}`);
      }
      const incomingMotionSpan = indexedLayer?.spans.find((span) =>
        span.tweenType === 'motion' && span.endExclusive === selection.span.index);
      if (incomingMotionSpan) {
        const authoredFilterResult = classicMotionFrameFilter(frame, 'end');
        if (!authoredFilterResult.ok) return fail('RENDER_FAILED', authoredFilterResult.message);
        if (authoredFilterResult.filter) {
          const incomingPairRejectionReason = classicMotionFramePairRejectionReason(
            incomingMotionSpan.sourceFrame,
            frame,
            incomingMotionSpan.index,
            incomingMotionSpan.duration,
          );
          if (incomingPairRejectionReason) {
            return fail(
              'RENDER_FAILED',
              `Graphic frame ${frameIndex} has an unsupported incoming frame-filter tween: ${incomingPairRejectionReason}`,
            );
          }
          frameFilter = authoredFilterResult.filter;
        }
      }
      let motionSpanMetadata = false;
      let motionSync: boolean | undefined;
      const outgoingMotionSpan = indexedLayer?.spans.find((span) =>
        span.index === selection.span.index && span.tweenType === 'motion');
      const outgoingMotionEndSpan = outgoingMotionSpan
        ? indexedLayer?.spans.find((span) => span.index === outgoingMotionSpan.endExclusive)
        : undefined;
      if (outgoingMotionSpan && outgoingMotionEndSpan && isClassicMotionSpan(
          outgoingMotionSpan.sourceFrame,
          outgoingMotionEndSpan.sourceFrame,
          outgoingMotionSpan.index,
          outgoingMotionSpan.duration,
        )) {
        motionSpanMetadata = true;
        const rawSync = outgoingMotionSpan.sourceFrame.attributes.motionTweenSync;
        motionSync = rawSync === undefined ? undefined : rawSync === 'true';
      }
      const heldDrawing = !isMask && selection.span.tweenType === 'none';
      if (!frameFilter && (heldDrawing || motionSpanMetadata) && frame.xml.includes('<frameFilters')) {
        const authored = classicMotionFrameFilter(frame, 'start');
        if (authored.ok && authored.filter?.kind === 'glow') frameFilter = authored.filter;
      }
      if (!motionSpanMetadata) {
        const incomingMotionSpan = indexedLayer?.spans.find((span) =>
          span.tweenType === 'motion' && span.endExclusive === selection.span.index);
        const incomingMotionEndSpan = incomingMotionSpan
          ? indexedLayer?.spans.find((span) => span.index === incomingMotionSpan.endExclusive)
          : undefined;
        if (incomingMotionSpan && incomingMotionEndSpan && isClassicMotionSpan(
          incomingMotionSpan.sourceFrame,
          incomingMotionEndSpan.sourceFrame,
          incomingMotionSpan.index,
          incomingMotionSpan.duration,
        )) {
          motionSpanMetadata = true;
          const rawSync = incomingMotionSpan.sourceFrame.attributes.motionTweenSync;
          motionSync = rawSync === undefined ? undefined : rawSync === 'true';
        }
      }
      const parsed = parseDisplayElements(elementContainer, {
        scope,
        parentWorld: FLA_DISPLAY_LIST_IDENTITY_MATRIX,
        depth: 0,
        path: `layer-${selection.layerIndex}-frame-${selection.span.index}`,
        sourceParentFrameIndex: frameIndex,
        sourceParentFrameSpanStart: selection.span.index,
        ...(indexedLayer ? { layerSpans: indexedLayer.spans } : {}),
        sourceParentSpanTweenType: selection.span.tweenType ?? 'none',
        ...(motionSync !== undefined ? { sourceParentMotionTweenSync: motionSync } : {}),
        ...(motionSpanMetadata ? { motionTweenEndpoint: true } : {}),
        unsupportedDisplayReasons: layerReasons,
        state,
      });
      if (!parsed.ok) return parsed;
      const synchronizedElements = applyClassicMotionSyncFirstFrames(parsed.value, syncFirstFrames.firstFrames);
      const riggedElements = applyRigCorrectionToElements(
        rigContext,
        selection.layerIndex,
        frame,
        frameIndex,
        selection.span.index,
        synchronizedElements,
      );
      if (!riggedElements.ok) {
        if (riggedElements.budgetExceeded) return fail('BUDGET_EXCEEDED', riggedElements.message);
        if (!riggedElements.fromObjectMotion) {
          return fail('RENDER_FAILED', `Graphic frame ${frameIndex} has unsupported Rig parenting: ${riggedElements.message}`);
        }
        layerReasons.push(riggedElements.message);
      } else {
        elements = riggedElements.value;
      }
    } else if (selection.kind === 'unsupported-tween-interior' && sampleVisible) {
      const rejectTween = (reason: string) => fail(
        'RENDER_FAILED',
        `Graphic frame ${frameIndex} requires unsupported ${selection.span.tweenType} tween interpolation on layer ${selection.layerIndex}: ${reason}`,
      );
      if (selection.span.tweenType !== 'motion') return rejectTween('only Classic Motion spans are supported');

      const indexedLayer = frameSpanIndex.layers[selection.layerIndex];
      if (!indexedLayer) return rejectTween('timeline layer span metadata is missing');
      const startSpan = indexedLayer.spans.find((span) => span.index === selection.span.index);
      const endSpan = indexedLayer.spans.find((span) => span.index === selection.span.endExclusive);
      if (!startSpan || !endSpan) return rejectTween('an adjacent authored end keyframe is required');
      const startFrame = startSpan.sourceFrame;
      const endFrame = endSpan.sourceFrame;
      const pairRejectionReason = classicMotionFramePairRejectionReason(
        startFrame,
        endFrame,
        startSpan.index,
        startSpan.duration,
      );
      if (pairRejectionReason) {
        return rejectTween(`source metadata is outside the supported Classic Motion structure: ${pairRejectionReason}`);
      }
      const guide = motionGuideLayerFor(selection.layerIndex, layers);
      if (!guide.ok) return rejectTween(guide.message);
      if (guide.value !== null) {
        return rejectTween(`Motion Guide on layer ${guide.value} requires unsupported guide-path evaluation`);
      }
      const rigParentPoses = rigMotionParentPoses(
        rigContext,
        selection.layerIndex,
        startFrame,
        endFrame,
        frameIndex,
        [selection.layerIndex],
      );
      if (!rigParentPoses.ok) {
        return rigParentPoses.budgetExceeded
          ? fail('BUDGET_EXCEEDED', rigParentPoses.message) : rejectTween(rigParentPoses.message);
      }
      const syncFirstFrames = classicMotionSyncFirstFrames(indexedLayer.spans, startSpan);
      if (!syncFirstFrames.ok) return rejectTween(syncFirstFrames.message);
      const sourceRotationResult = classicMotionRotationForFrame(startFrame);
      if (!sourceRotationResult.ok) return rejectTween(sourceRotationResult.message);
      const sourceEaseResult = classicMotionEasesForFrame(startFrame);
      if (!sourceEaseResult.ok) return rejectTween(sourceEaseResult.message);
      const linearProgress = (frameIndex - startSpan.index) / startSpan.duration;
      const evaluatedProgress = evaluateFlaViewerClassicTweenProgress(
        linearProgress,
        sourceEaseResult.acceleration,
        sourceEaseResult.eases,
      );
      if (!evaluatedProgress.ok) return rejectTween(evaluatedProgress.message);
      const progress = evaluatedProgress.progress;
      const startColor = frameColor(startFrame), endColor = frameColor(endFrame);
      if (!startColor || !endColor) return rejectTween('Unsupported frame color transform');
      const startOpacity = startColor.alphaMultiplier ?? 1;
      opacity = startOpacity + ((endColor.alphaMultiplier ?? 1) - startOpacity) * progress;
      brightness = tweenBrightness(startColor.rgbTransform, endColor.rgbTransform, progress);
      const rawSync = startFrame.attributes.motionTweenSync;
      const sourceMotionSync = rawSync === undefined ? undefined : rawSync === 'true';
      const rigStartInverse = rigParentPoses.value ? rigKeyToParentSpace(rigContext, rigParentPoses.value.start.matrix) : null;
      const rigEndInverse = rigParentPoses.value ? rigKeyToParentSpace(rigContext, rigParentPoses.value.end.matrix) : null;
      if (rigParentPoses.value && (!rigStartInverse || !rigEndInverse)) {
        return rejectTween('Rig parent endpoint matrix is singular');
      }

      const parseTweenTarget = (frame: FlaXflElementBlock, sourceFrameIndex: number) => {
        const elementContainer = directChild(frame.xml, 'DOMFrame', 'elements') ?? frame;
        return parseDisplayElements(elementContainer, {
          scope,
          parentWorld: FLA_DISPLAY_LIST_IDENTITY_MATRIX,
          depth: 0,
          path: `layer-${selection.layerIndex}-frame-${sourceFrameIndex}`,
          sourceParentFrameIndex: frameIndex,
          sourceParentFrameSpanStart: startSpan.index,
          sourceParentSpanTweenType: selection.span.tweenType ?? 'motion',
          ...(sourceMotionSync !== undefined ? { sourceParentMotionTweenSync: sourceMotionSync } : {}),
          motionTweenEndpoint: true,
          unsupportedDisplayReasons: layerReasons,
          state,
        });
      };
      const startParsed = parseTweenTarget(startFrame, startSpan.index);
      if (!startParsed.ok) return startParsed;
      const endParsed = parseTweenTarget(endFrame, endSpan.index);
      if (!endParsed.ok) return endParsed;
      const startSourceElements = frameDisplayElements(startFrame);
      const endSourceElements = frameDisplayElements(endFrame);
      const syncedStartElements = applyClassicMotionSyncFirstFrames(startParsed.value, syncFirstFrames.firstFrames);
      if (syncedStartElements.length !== endParsed.value.length || syncedStartElements.length === 0) {
        return rejectTween('Classic Motion endpoints must preserve the same non-empty display element count');
      }
      const interpolatedFrameFilter = interpolateClassicMotionFrameFilter(
        startFrame,
        endFrame,
        progress,
      );
      if (!interpolatedFrameFilter.ok) return rejectTween(interpolatedFrameFilter.message);
      frameFilter = interpolatedFrameFilter.filter;
      const interpolatedElements: FlaDisplayListElement[] = [];
      for (let index = 0; index < syncedStartElements.length; index += 1) {
        const startTarget = syncedStartElements[index];
        const endTarget = endParsed.value[index];
        const startSourceTarget = startSourceElements[index];
        const endSourceTarget = endSourceElements[index];
        if (startTarget?.kind !== 'symbol' || endTarget?.kind !== 'symbol' ||
            startTarget.symbolType !== 'graphic' || endTarget.symbolType !== 'graphic' ||
            startTarget.libraryItemName !== endTarget.libraryItemName ||
            startSourceTarget?.name !== 'DOMSymbolInstance' ||
            endSourceTarget?.name !== 'DOMSymbolInstance') {
          return rejectTween(`matching Graphic instances are required at source order ${index}`);
        }
        const startPivot = readDirectTransformationPoint(startSourceTarget);
        const endPivot = readDirectTransformationPoint(endSourceTarget);
        if (!startPivot || !endPivot) {
          return rejectTween(`Graphic instance pivot is invalid at source order ${index}`);
        }
        // Explicit endpoint matrices have already passed structural validation.
        const startMatrix = startTarget.localTransform ?? FLA_DISPLAY_LIST_IDENTITY_MATRIX;
        const endMatrix = endTarget.localTransform ?? FLA_DISPLAY_LIST_IDENTITY_MATRIX;
        const localStart = rigStartInverse ? multiplyAffineMatrices(rigStartInverse, startMatrix) : startMatrix;
        const localEnd = rigEndInverse ? multiplyAffineMatrices(rigEndInverse, endMatrix) : endMatrix;
        const interpolated = interpolateFlaClassicMotionInstanceTransform(
          localStart,
          localEnd,
          progress,
          sourceRotationResult.rotation,
          startPivot,
          endPivot,
        );
        if (!interpolated.ok) return rejectTween(interpolated.message);
        const worldTransform = rigParentPoses.value
          ? multiplyAffineMatrices(rigParentPoses.value.current.matrix, interpolated.matrix)
          : interpolated.matrix;
        const startAlpha = startTarget.alphaMultiplier ?? 1;
        const endAlpha = endTarget.alphaMultiplier ?? 1;
        const interpolatedAlpha = startAlpha + (endAlpha - startAlpha) * progress;
        const effectiveRgbTransform = tweenBrightness(startTarget.rgbTransform, endTarget.rgbTransform, progress);
        interpolatedElements.push({
          ...startTarget,
          ...(interpolatedAlpha !== 1 ? { alphaMultiplier: interpolatedAlpha } : {}),
          ...(effectiveRgbTransform ? { rgbTransform: effectiveRgbTransform } : {}),
          localTransform: worldTransform,
        });
      }
      elements = interpolatedElements;
    }
    if (brightness && elements.length) {
      const item = elements[0];
      // Don't distribute a layer correction across siblings or overwrite an instance effect.
      if (elements.length === 1 && item?.kind === 'symbol' && item.symbolType === 'graphic' &&
          !item.rgbTransform && !item.rgbaTransform && !item.instanceFilters?.some(filter => filter.enabled)) {
        elements = [{ ...item, rgbTransform: brightness }];
      } else layerReasons.push('Unsupported frame color transform');
    }
    if (opacity !== 1 && elements.length) {
      const item = elements[0];
      // Animate fades the composed layer once. Fading each stroke separately
      // darkens overlapping ink. Reuse an existing isolated group when possible.
      if (elements.length === 1 && item?.kind === 'symbol' && item.symbolType === 'graphic' && !item.rgbaTransform) {
        elements = [{ ...item, alphaMultiplier: (item.alphaMultiplier ?? 1) * opacity }];
      } else if (elements.length === 1 && item?.kind === 'group') {
        elements = [{ ...item, alphaMultiplier: opacity }];
      } else {
        elements = [{ kind: 'group', groupId: `frame-opacity-${selection.layerIndex}`, alphaMultiplier: opacity, elements }];
      }
    }
    return { ok: true, value: { elements, ...(frameFilter ? { frameFilter } : {}) } };
  };

  const resolvedLayers: Array<FlaDisplayListFrameContext['layers'][number] & { depth?: number }> = [];
  const unsupportedDisplayReasons: string[] = [];
  for (const selection of resolution.layers) {
    const layer = layers[selection.layerIndex];
    if (!layer) return fail('RENDER_FAILED', `XFL timeline layer ${selection.layerIndex} is missing`);

    const hierarchy = layerHierarchy[selection.layerIndex]!;
    const { parentMaskIndex } = hierarchy;
    const isMask = layer.attributes.layerType?.toLowerCase() === 'mask' && !hierarchy.hiddenByFolder;
    const stageView = stageViews?.value[selection.layerIndex];
    const type = layer.attributes.layerType?.toLowerCase();
    if (!isMask && type !== 'mask' && type !== 'guide' && type !== 'camera' && type !== 'folder' &&
        (hierarchy.hiddenByFolder || sourceLayerIsHidden(layer.attributes))) {
      recordLayerEvidence(selection.layerIndex, { kind: 'authored-hidden',
        reason: hierarchy.hiddenByFolder ? 'ancestor-folder' : 'layer-flag' });
    }
    if (stageView?.matrix === null && !isMask) {
      if (stageView.warning && projectionDiagnostics.length < 32) {
        projectionDiagnostics.push(`${layer.attributes.name ?? selection.layerIndex + 1}：${stageView.warning}`.slice(0, 500));
      }
      continue;
    }
    const layerReasons: string[] = [];
    const sampled = (!selection.visible && !isMask) || stageView?.matrix === null || parentMaskIndex === 'unresolved'
      ? { ok: true as const, value: { elements: [], frameFilter: undefined } }
      : sampleLayer(selection, layerReasons, isMask);
    const ikPoseReason = !sampled.ok && sampled.code === 'UNSUPPORTED_IK_POSE' && 'span' in selection
      ? `第 ${selection.span.index + 1}–${selection.span.endExclusive} 帧：${sampled.message}`
      : undefined;
    if (!sampled.ok && sampled.code !== 'UNSUPPORTED_IK_POSE' &&
        (!isMask || sampled.code === 'BUDGET_EXCEEDED')) return sampled;
    const { elements, frameFilter } = sampled.ok ? sampled.value : { elements: [], frameFilter: undefined };
    const maskReason = isMask ? (stageView?.matrix === null ? (stageView.warning ?? 'Native mask is behind the camera') : !sampled.ok ? (ikPoseReason ?? sampled.message) : layerReasons[0] ??
      (frameFilter ? '遮罩图层上的滤镜超出支持范围' : undefined)) : undefined;
    if (!isMask) unsupportedDisplayReasons.push(...layerReasons);

    const maskedBy = parentMaskIndex === 'unresolved' ? `${scope}/missing-mask-layer`
      : parentMaskIndex !== undefined ? `${scope}/mask-layer-${parentMaskIndex}` : undefined;
    const stageProjection = stageView?.matrix &&
      Object.entries(FLA_DISPLAY_LIST_IDENTITY_MATRIX).some(([key, value]) =>
        stageView.matrix?.[key as keyof FlaDisplayListMatrix] !== value)
      ? stageView.matrix : undefined;
    resolvedLayers.push({
      name: layer.attributes.name?.trim() || `Layer ${selection.layerIndex + 1}`,
      sourceLayerIndex: selection.layerIndex,
      ...(stageProjection ? { stageProjection } : {}),
      ...(stageView ? { depth: stageView.depth } : {}),
      visible: selection.visible,
      elements,
      ...(maskReason ? { unsupportedMaskReason: maskReason } : {}),
      ...(!isMask && ikPoseReason ? { skippedIkPoseReason: ikPoseReason } : {}),
      ...(isMask ? { maskLayerId: `${scope}/mask-layer-${selection.layerIndex}` } : {}),
      ...(frameFilter ? { frameFilter } : {}),
      ...(maskedBy ? { maskedBy } : {}),
    });
  }
  return {
    ok: true,
    value: {
      frameIndex,
      ...(projectionDiagnostics.length ? { projectionDiagnostics } : {}),
      ...(sourceLayerEvidence.rows.length || sourceLayerEvidence.omitted ? { sourceLayerEvidence } : {}),
      layers: stageViews
        ? [...resolvedLayers].reverse().sort((a, b) => (b.depth ?? 0) - (a.depth ?? 0))
        : normalizeXflTimelineLayersForPainterOrder(resolvedLayers),
      ...(unsupportedDisplayReasons[0]
        ? { unsupportedDisplayReason: unsupportedDisplayReasons[0] }
        : {}),
    },
  };
}

function countNestedSymbols(elements: readonly FlaDisplayListElement[]): boolean {
  return elements.some((element) =>
    element.kind === 'symbol' || (element.kind === 'group' && countNestedSymbols(element.elements)),
  );
}

function frameHasPotentialDisplayElements(frame: FlaXflElementBlock): boolean {
  const elementContainer = directChild(frame.xml, 'DOMFrame', 'elements') ?? frame;
  return getFlaXflDirectChildren(elementContainer.xml, elementContainer.name)
    .some((element) => element.name.startsWith('DOM') && elementIsVisible(element.attributes));
}

/**
 * Catalog eligibility is a bounded structural check across authored spans.
 * It never builds/rasterizes each timeline frame; visible DOM display nodes,
 * including unknown ones, keep the candidate inspectable and fail closed.
 */
function timelineHasPotentialDisplayElements(
  frameSpanIndex: FlaTimelineFrameSpanIndex<FlaXflElementBlock>,
): boolean {
  return frameSpanIndex.layers.some((layer) =>
    layer.visible && layer.spans.some((span) => frameHasPotentialDisplayElements(span.sourceFrame)),
  );
}

/** An explicitly named definition can still be inspected if its only
 * artwork was switched off. Never reveal guides, masks, folders or siblings. */
function singleHiddenDrawing(xml: string, index: FlaTimelineFrameSpanIndex<FlaXflElementBlock>) {
  const layer = index.layers[0];
  if (index.layers.length !== 1 || !layer || layer.visible ||
    !layer.spans.some(span => frameHasPotentialDisplayElements(span.sourceFrame))) return false;
  const attrs = layersForTimeline(xml)[0]?.attributes;
  return Boolean(attrs && sourceLayerIsHidden(attrs) && !attrs.parentLayerIndex &&
    (!attrs.layerType || attrs.layerType.toLowerCase() === 'normal'));
}

function timelineDescriptors(
  xml: string,
  parentName: string,
): FlaStaticSnapshotDisplaySourceResult<readonly Omit<FlaXflTimelineDescriptor, 'frameContext'>[]> {
  const descriptors: Omit<FlaXflTimelineDescriptor, 'frameContext'>[] = [];
  for (const [index, timeline] of timelineBlocks(xml, parentName).entries()) {
    const descriptor = {
      index,
      name: timeline.attributes.name?.trim() || `Timeline ${index + 1}`,
      xml: timeline.xml,
    };
    if (parentName === 'DOMSymbolItem') {
      const frameSpanIndex = timelineFrameSpanIndex(timeline.xml);
      if (!frameSpanIndex.ok) return frameSpanIndex;
      descriptors.push({
        ...descriptor,
        frameCount: frameSpanIndex.value.frameCount,
        frameSpanIndex: frameSpanIndex.value,
      });
    } else {
      // Keep the accepted Scene/Timeline selection path unchanged in C02.
      descriptors.push({ ...descriptor, frameCount: frameCountForTimeline(timeline.xml) });
    }
  }
  return { ok: true, value: descriptors };
}

function parseStageDimension(xml: string, key: 'width' | 'height', fallback: number): number {
  const document = firstElementToken(xml, 'DOMDocument');
  const raw = document?.attributes[key];
  const value = raw === undefined ? fallback : Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

interface GraphicSymbolShell {
  readonly sourceLibraryItemName: string;
  readonly userLabel: string;
  readonly timelineXml: string;
  readonly frameCount: number;
  readonly frameSpanIndex: FlaTimelineFrameSpanIndex<FlaXflElementBlock>;
  readonly symbolType?: string;
  readonly scale9Grid?: FlaScale9Rect;
  readonly movieClipHasScript?: boolean;
  readonly movieClipStopFrames?: readonly number[];
}

function analyzeMovieClipSymbolScripts(
  libraryXml: string,
  timelineXml: string,
  frameSpanIndex: FlaTimelineFrameSpanIndex<FlaXflElementBlock>,
  frameCount: number,
): MovieClipSymbolScriptAnalysis {
  let totalActionScriptTags = 0;
  let totalScriptTags = 0;
  let cursor = 0;
  for (;;) {
    const token = nextTagToken(libraryXml, cursor);
    if (!token) break;
    cursor = token.end;
    if (token.closing) continue;
    const lowered = token.name.toLowerCase();
    if (lowered === 'actionscript') totalActionScriptTags += 1;
    else if (lowered === 'script') totalScriptTags += 1;
  }

  if (totalActionScriptTags === 0 && totalScriptTags === 0) {
    return { kind: 'none' };
  }

  const layers = layersForTimeline(timelineXml);
  if (layers.length !== frameSpanIndex.layers.length) {
    return { kind: 'unsupported' };
  }

  let accountedActionScriptTags = 0;
  let accountedScriptTags = 0;
  const stopFrames = new Set<number>();

  for (let layerIndex = 0; layerIndex < layers.length; layerIndex += 1) {
    const layer = layers[layerIndex]!;
    const layerType = (layer.attributes.layerType ?? '').toLocaleLowerCase('en-US');
    const isAuthoringOnlyLayer = layerType === 'guide' || layerType === 'folder' || layerType === 'camera';
    const indexedLayer = frameSpanIndex.layers[layerIndex]!;

    for (const span of indexedLayer.spans) {
      const frameChildren = getFlaXflDirectChildren(span.sourceFrame.xml, span.sourceFrame.name);
      for (const child of frameChildren) {
        if (child.name.toLowerCase() !== 'actionscript') continue;
        accountedActionScriptTags += 1;
        const scriptChildren = getFlaXflDirectChildren(child.xml, child.name);
        for (const scriptChild of scriptChildren) {
          if (scriptChild.name.toLowerCase() !== 'script') {
            return { kind: 'unsupported' };
          }
          accountedScriptTags += 1;
          if (isAuthoringOnlyLayer) continue;
          const scriptText = extractFlaXflScriptText(scriptChild.xml);
          if (scriptText === null) return { kind: 'unsupported' };
          const classification = analyzeMovieClipFrameScript(scriptText);
          if (classification === 'unsupported') return { kind: 'unsupported' };
          if (classification === 'stop' && span.index >= 0 && span.index < frameCount) {
            stopFrames.add(span.index);
          }
        }
      }
    }
  }

  if (accountedActionScriptTags !== totalActionScriptTags || accountedScriptTags !== totalScriptTags) {
    return { kind: 'unsupported' };
  }

  if (stopFrames.size > 0) {
    return {
      kind: 'stop-frames',
      stopFrames: [...stopFrames].sort((a, b) => a - b),
    };
  }
  return { kind: 'none' };
}

function needsIndexedSceneFrames(xml: string, state: SourceBuildState, hasMovieClips: boolean): boolean {
  let cursor = 0;
  for (;;) {
    const token = nextTagToken(xml, cursor);
    if (!token) return false;
    cursor = token.end;
    if (token.closing) continue;
    if (token.name === 'DOMLayer') {
      const type = token.attributes.layerType?.toLowerCase();
      // Use authored span timing for scenes containing hidden Folder content.
      if (type === 'mask' || (type === 'folder' && sourceLayerIsHidden(token.attributes))) return true;
    }
    if (token.name === 'frameColor') return true;
    if (token.name === 'DOMFrame') {
      // Counting DOMFrame nodes loses gaps and held frames on ordinary scene timelines.
      const { index, duration, labelType, tweenType } = token.attributes;
      if (Number(index) > 0 || Number(duration) > 1 || labelType ||
          ['motion object', 'ik pose'].includes(tweenType?.trim().toLowerCase() ?? '')) return true;
    }
    if (token.name !== 'DOMSymbolInstance') continue;
    const name = token.attributes.libraryItemName?.trim();
    if (!name) continue;
    const symbolType = displaySymbolType(
      { name: token.name, attributes: token.attributes, xml: '' },
      resolveSymbolAlias(state.symbolAliases, name) ?? name,
      state,
    );
    if (symbolType === 'ik container' || (hasMovieClips && symbolType === 'movieclip')) return true;
  }
}

const MAX_ONE_FRAME_SCENE_PLAYBACK_COUNT = 100_000;
const MAX_STOPPED_SUBTREE_DEPTH = 64;
const MAX_STOPPED_SUBTREE_PROBES = 256;
const MAX_STOPPED_SUBTREE_VISITS = 4_096;

function oneFrameScenePlaybackCount(
  frameContext: FlaDisplayListFrameContext,
  movieClips: ReadonlyMap<string, FlaXflGraphicSymbolDescriptor>,
  graphicSymbolsByName: ReadonlyMap<string, FlaXflGraphicSymbolDescriptor>,
  ikContainers: ReadonlyMap<string, FlaXflGraphicSymbolDescriptor>,
  state: SourceBuildState,
): number {
  let period = 1;
  let stopLength = 1;
  let ikLength = 1;
  let probeCount = 0;
  let totalVisits = 0;
  let probeState: SourceBuildState | undefined;
  const relativeEndTickCache = new Map<string, number>();

  const consumeVisit = (): boolean => {
    if (totalVisits >= MAX_STOPPED_SUBTREE_VISITS) return false;
    totalVisits += 1;
    return true;
  };

  const getProbeState = (): SourceBuildState => {
    if (!probeState) {
      probeState = {
        ...state,
        shapeBlocks: new Map(),
        staticTextBlocks: new Map(),
        visitedNodeCount: 0,
      };
    }
    return probeState;
  };

  const probeSymbolFrame = (
    descriptor: FlaXflGraphicSymbolDescriptor,
    frameIndex: number,
  ): FlaDisplayListFrameContext | undefined => {
    if (!consumeVisit()) return undefined;
    if (frameIndex === 0) return descriptor.frameContext;
    if (probeCount >= MAX_STOPPED_SUBTREE_PROBES) return undefined;
    probeCount += 1;
    const probed = buildGraphicFrameContext(
      descriptor.timelineXml,
      descriptor.frameSpanIndex,
      frameIndex,
      `probe:${descriptor.sourceLibraryItemName}@${frameIndex}`,
      getProbeState(),
    );
    return probed.ok ? probed.value : undefined;
  };

  const inspectStoppedSubtree = (
    symbolName: string,
    context: FlaDisplayListFrameContext,
    stopFrameIndex: number,
    appearTick: number,
    depth: number,
    stack: ReadonlySet<string>,
    parentIsLockedGraphic: boolean,
  ): number => {
    const baseEndTick = parentIsLockedGraphic
      ? appearTick
      : Math.min(MAX_ONE_FRAME_SCENE_PLAYBACK_COUNT, appearTick + stopFrameIndex + 1);
    if (depth >= MAX_STOPPED_SUBTREE_DEPTH || !consumeVisit()) return baseEndTick;

    const cacheKey = `${parentIsLockedGraphic ? 'g' : 'm'}:${symbolName}@${stopFrameIndex}`;
    const cachedRelative = relativeEndTickCache.get(cacheKey);
    if (cachedRelative !== undefined) {
      return Math.min(MAX_ONE_FRAME_SCENE_PLAYBACK_COUNT, appearTick + cachedRelative);
    }

    let maxRelativeEnd = parentIsLockedGraphic ? 0 : Math.min(MAX_ONE_FRAME_SCENE_PLAYBACK_COUNT, stopFrameIndex + 1);
    let canCache = true;

    const visitSubtree = (elements: readonly FlaDisplayListElement[]): void => {
      for (const element of elements) {
        if (!consumeVisit()) {
          canCache = false;
          return;
        }
        if (element.visible === false) continue;
        if (element.kind === 'group') {
          visitSubtree(element.elements);
          continue;
        }
        if (element.kind !== 'symbol') continue;
        if (stack.has(element.libraryItemName)) {
          canCache = false;
          continue;
        }

        if (element.symbolType === 'movieclip') {
          const childClip = movieClips.get(element.libraryItemName);
          if (!childClip || childClip.movieClipHasScript) continue;
          const rawRunStart = element.movieClipRun?.start ?? element.sourceParentFrameSpanStart ?? stopFrameIndex;
          const childRelativeAppear = parentIsLockedGraphic
            ? 0
            : Math.max(0, Math.min(rawRunStart, stopFrameIndex));
          const childFirstStop = childClip.movieClipStopFrames?.[0];
          if (childFirstStop !== undefined) {
            const clampedStop = Math.min(childClip.frameCount - 1, Math.max(0, childFirstStop));
            maxRelativeEnd = Math.max(
              maxRelativeEnd,
              Math.min(MAX_ONE_FRAME_SCENE_PLAYBACK_COUNT, childRelativeAppear + clampedStop + 1),
            );
            const childContext = probeSymbolFrame(childClip, clampedStop);
            if (childContext) {
              const nextStack = new Set(stack);
              nextStack.add(childClip.sourceLibraryItemName);
              const nestedEnd = inspectStoppedSubtree(
                childClip.sourceLibraryItemName,
                childContext,
                clampedStop,
                childRelativeAppear,
                depth + 1,
                nextStack,
                false,
              );
              maxRelativeEnd = Math.max(maxRelativeEnd, nestedEnd);
            } else {
              canCache = false;
            }
          } else {
            maxRelativeEnd = Math.max(
              maxRelativeEnd,
              Math.min(MAX_ONE_FRAME_SCENE_PLAYBACK_COUNT, childRelativeAppear + childClip.frameCount),
            );
          }
          continue;
        }

        if (element.symbolType === 'graphic' && movieClips.size > 0) {
          const graphicDesc = graphicSymbolsByName.get(element.libraryItemName);
          if (!graphicDesc) continue;
          const selectedFrame = selectFlaGraphicFrameIndex(element, graphicDesc.frameCount);
          if (selectedFrame === undefined) continue;
          if (selectedFrame === 0 && !graphicDesc.hasNestedSymbol) continue;
          const graphicContext = probeSymbolFrame(graphicDesc, selectedFrame);
          if (!graphicContext) {
            canCache = false;
            continue;
          }
          const nextStack = new Set(stack);
          nextStack.add(graphicDesc.sourceLibraryItemName);
          const lockedRelativeTick = parentIsLockedGraphic ? 0 : stopFrameIndex;
          const nestedEnd = inspectStoppedSubtree(
            graphicDesc.sourceLibraryItemName,
            graphicContext,
            selectedFrame,
            lockedRelativeTick,
            depth + 1,
            nextStack,
            true,
          );
          maxRelativeEnd = Math.max(maxRelativeEnd, nestedEnd);
        }
      }
    };

    for (const layer of context.layers) {
      if (layer.visible) visitSubtree(layer.elements);
      if (totalVisits >= MAX_STOPPED_SUBTREE_VISITS) {
        canCache = false;
        break;
      }
    }

    const boundedRelative = Math.min(MAX_ONE_FRAME_SCENE_PLAYBACK_COUNT, maxRelativeEnd);
    if (canCache) relativeEndTickCache.set(cacheKey, boundedRelative);
    return Math.min(MAX_ONE_FRAME_SCENE_PLAYBACK_COUNT, appearTick + boundedRelative);
  };

  const visit = (elements: readonly FlaDisplayListElement[]): void => {
    for (const element of elements) {
      if (element.visible === false) continue;
      if (element.kind === 'group') visit(element.elements);
      if (element.kind !== 'symbol') continue;
      if (element.symbolType === 'ik container') {
        const descriptor = ikContainers.get(element.libraryItemName);
        if (descriptor) ikLength = Math.max(ikLength, ikContainerPlaybackLength(element, descriptor.frameCount));
      }
      if (element.symbolType !== 'movieclip') continue;
      const clip = movieClips.get(element.libraryItemName);
      if (!clip || clip.movieClipHasScript) continue;
      const firstStop = clip.movieClipStopFrames?.[0];
      if (firstStop !== undefined) {
        const clampedStop = Math.min(clip.frameCount - 1, Math.max(0, firstStop));
        let needed = clampedStop + 1;
        const stopContext = probeSymbolFrame(clip, clampedStop);
        if (stopContext) {
          needed = Math.max(
            needed,
            inspectStoppedSubtree(
              clip.sourceLibraryItemName,
              stopContext,
              clampedStop,
              0,
              1,
              new Set([clip.sourceLibraryItemName]),
              false,
            ),
          );
        }
        stopLength = Math.max(stopLength, needed);
        continue;
      }
      let a = period;
      let b = clip.frameCount;
      while (b !== 0) [a, b] = [b, a % b];
      period = Math.min(MAX_ONE_FRAME_SCENE_PLAYBACK_COUNT, period / a * clip.frameCount);
    }
  };
  for (const layer of frameContext.layers) if (layer.visible) visit(layer.elements);
  return Math.max(period, stopLength, ikLength);
}

export interface FlaStaticSnapshotDisplaySourceExecution {
  readonly shouldContinue: () => boolean;
  readonly yieldToEventLoop: () => Promise<void>;
}

function* adaptFlaXflDisplaySourceSteps(
  docXml: string,
  libraryXmlEntries: readonly { readonly name: string; readonly xml: string }[],
  inspectDrawing?: string,
): Generator<void, FlaStaticSnapshotDisplaySourceBuildResult, void> {
  const shapeBlocks = new Map<string, string>();
  const staticTextBlocks = new Map<string, FlaStaticTextDescriptor>();
  const documentAttributes = firstElementToken(docXml, 'DOMDocument')?.attributes;
  const rawFps = documentAttributes?.frameRate;
  const sourceFps = rawFps === undefined && documentAttributes?.creatorInfo === 'Adobe Animate' &&
    /^Saved by Animate\b/u.test(documentAttributes.versionInfo ?? '') ? 24 : Number(rawFps);
  const sceneStage = { width: parseStageDimension(docXml, 'width', 550), height: parseStageDimension(docXml, 'height', 400) };
  const viewAngle = Number(documentAttributes?.viewAngle3D ?? 55);
  const perspective = {
    focalLength: viewAngle > 0 && viewAngle < 180 ? sceneStage.width / (2 * Math.tan(viewAngle * Math.PI / 360)) : Number.NaN,
    vanishingX: Number(documentAttributes?.vanishingPoint3DX ?? sceneStage.width / 2),
    vanishingY: Number(documentAttributes?.vanishingPoint3DY ?? sceneStage.height / 2),
  };
  const state: SourceBuildState = {
    shapeBlocks,
    staticTextBlocks,
    sourceFps: Number.isFinite(sourceFps) && sourceFps > 0 ? sourceFps : Number.NaN,
    perspective,
    objectMotionCurves: new WeakMap(),
    ikPoses: new WeakMap(),
    symbolAliases: { exact: new Map(), basename: new Map() },
    movieClipNames: new Set(),
    ikContainerNames: new Set(),
    visitedNodeCount: 0,
  };
  const sceneSources = timelineDescriptors(docXml, 'DOMDocument');
  if (!sceneSources.ok) return sceneSources;
  yield;

  const shells: GraphicSymbolShell[] = [];
  for (const library of libraryXmlEntries) {
    yield;
    const root = firstElementToken(library.xml, 'DOMSymbolItem');
    if (!root) continue;
    const symbolType = root.attributes.symbolType?.trim().toLowerCase();
    if (symbolType && !['graphic', 'movie clip', 'movieclip', 'ik container'].includes(symbolType)) continue;
    const sourceLibraryItemName = libraryItemKey(library.name);
    const userLabel = root.attributes.name?.trim() || sourceLibraryItemName;
    if (!sourceLibraryItemName || sourceLibraryItemName.length > 500 ||
        !userLabel || userLabel.length > 500) continue;
    const timelines = timelineDescriptors(library.xml, 'DOMSymbolItem');
    if (!timelines.ok) {
      if (symbolType && symbolType !== 'graphic') continue;
      return timelines;
    }
    const timeline = timelines.value[0];
    if (!timeline || !timeline.frameSpanIndex || timeline.frameCount <= 0) continue;
    const scriptAnalysis: MovieClipSymbolScriptAnalysis =
      symbolType !== 'graphic' && /<(?:Actionscript|script)\b/iu.test(library.xml)
        ? analyzeMovieClipSymbolScripts(library.xml, timeline.xml, timeline.frameSpanIndex, timeline.frameCount)
        : { kind: 'none' };
    const scale9Grid = readFlaScale9Grid(root.attributes);
    const isolated = inspectDrawing === sourceLibraryItemName && symbolType === 'graphic' &&
      singleHiddenDrawing(timeline.xml, timeline.frameSpanIndex);
    shells.push({
      sourceLibraryItemName,
      userLabel,
      timelineXml: timeline.xml,
      frameCount: timeline.frameCount,
      frameSpanIndex: isolated ? { ...timeline.frameSpanIndex,
        layers: timeline.frameSpanIndex.layers.map(layer => ({ ...layer, visible: true })) } : timeline.frameSpanIndex,
      ...(scale9Grid ? { scale9Grid } : {}),
      ...(symbolType ? { symbolType } : {}),
      ...(scriptAnalysis.kind === 'unsupported' ? { movieClipHasScript: true } : {}),
      ...(scriptAnalysis.kind === 'stop-frames' ? { movieClipStopFrames: scriptAnalysis.stopFrames } : {}),
    });
    if (symbolType === 'ik container') state.ikContainerNames.add(sourceLibraryItemName);
    else if (symbolType !== 'graphic') state.movieClipNames.add(sourceLibraryItemName);
  }

  const aliases = makeSymbolAliasIndex(shells);
  state.symbolAliases = aliases;
  yield;
  const symbols = new Map<string, FlaGraphicSymbolDefinition>();
  const graphicSymbols: FlaXflGraphicSymbolDescriptor[] = [];
  const movieClipSymbols = new Map<string, FlaXflGraphicSymbolDescriptor>();
  const ikContainers = new Map<string, FlaXflGraphicSymbolDescriptor>();
  for (const shell of shells) {
    yield;
    const parsed = buildGraphicFrameContext(
      shell.timelineXml,
      shell.frameSpanIndex,
      0,
      `graphic:${shell.sourceLibraryItemName}`,
      state,
    );
    if (!parsed.ok && parsed.code === 'BUDGET_EXCEEDED') return parsed;
    if (!parsed.ok && shell.symbolType && shell.symbolType !== 'graphic') continue;
    // A broken frame in a sibling must not prevent opening an unrelated
    // Graphic. Keep the failure on the frame so every actual consumer sees it.
    const frameContext = parsed.ok ? parsed.value : {
      frameIndex: 0, layers: [], unsupportedDisplayReason: parsed.message,
    };
    const definition: FlaGraphicSymbolDefinition = {
      kind: 'graphic',
      libraryItemName: shell.sourceLibraryItemName,
      sourceFrameCount: shell.frameCount,
      ...(shell.scale9Grid ? { scale9Grid: shell.scale9Grid } : {}),
      frameContext,
    };
    const descriptor = {
      ...definition,
      sourceLibraryItemName: shell.sourceLibraryItemName,
      userLabel: shell.userLabel,
      frameCount: shell.frameCount,
      frameSpanIndex: shell.frameSpanIndex,
      hasNestedSymbol: countNestedSymbols(frameContext.layers.flatMap((layer) => layer.elements)),
      hasPotentialDisplayElements: timelineHasPotentialDisplayElements(shell.frameSpanIndex),
      ...(shell.symbolType === 'graphic' && singleHiddenDrawing(shell.timelineXml, shell.frameSpanIndex)
        ? { isolatedHiddenLayer: true as const } : {}),
      timelineXml: shell.timelineXml,
      ...(shell.movieClipHasScript ? { movieClipHasScript: true } : {}),
      ...(shell.movieClipStopFrames ? { movieClipStopFrames: shell.movieClipStopFrames } : {}),
    };
    if (shell.symbolType !== 'graphic' && shell.symbolType !== 'ik container') {
      movieClipSymbols.set(shell.sourceLibraryItemName, descriptor);
    }
    if (shell.symbolType === 'ik container') ikContainers.set(shell.sourceLibraryItemName, descriptor);
    if (!shell.symbolType || shell.symbolType === 'graphic' || shell.symbolType === 'ik container') {
      symbols.set(shell.sourceLibraryItemName, definition);
      graphicSymbols.push(descriptor);
    }
  }
  yield;

  const graphicSymbolsByName = new Map(graphicSymbols.map((symbol) => [symbol.sourceLibraryItemName, symbol]));
  const sceneTimelines: FlaXflTimelineDescriptor[] = [];
  const indexedSceneSpans = new Map<string, FlaTimelineFrameSpanIndex<FlaXflElementBlock>>();
  const projectedScenes = new Set<string>();
  for (const scene of sceneSources.value) {
    yield;
    const scope = `scene:${scene.index}`;
    const hasNativeView = /\blayerType\s*=\s*['"]camera['"]|\bframeZDepth\s*=/iu.test(scene.xml);
    if (hasNativeView) projectedScenes.add(scope);
    const spans = hasNativeView || needsIndexedSceneFrames(scene.xml, state, movieClipSymbols.size > 0)
      ? timelineFrameSpanIndex(scene.xml)
      : undefined;
    if (spans?.ok) indexedSceneSpans.set(scope, spans.value);
    const parsed = spans?.ok
      ? buildGraphicFrameContext(scene.xml, spans.value, 0, scope, state, hasNativeView ? { sceneStage } : undefined)
      : spans && hasNativeView
        ? { ok: true as const, value: { frameIndex: 0, layers: [], unsupportedDisplayReason: spans.message } }
        : buildFrameContext(scene.xml, 0, scope, state);
    if (!parsed.ok) return parsed;
    const frameCount = spans?.ok ? spans.value.frameCount : scene.frameCount;
    const playbackFrameCount = spans?.ok && frameCount === 1
      ? oneFrameScenePlaybackCount(parsed.value, movieClipSymbols, graphicSymbolsByName, ikContainers, state)
      : 1;
    let firstObjectMotionFrameIndex: number | undefined;
    const laterCoverFrames = new Set<number>();
    const needsCover = !parsed.value.layers.some((layer) => layer.visible && layer.elements.length > 0);
    for (const layer of spans?.ok ? spans.value.layers : []) {
      if (!needsCover || !layer.visible) continue;
      for (const span of layer.spans) {
        if (span.index === 0 || !frameHasPotentialDisplayElements(span.sourceFrame)) continue;
        laterCoverFrames.add(span.index);
        if (span.tweenType === 'motion object' &&
            (firstObjectMotionFrameIndex === undefined || span.index < firstObjectMotionFrameIndex)) {
          firstObjectMotionFrameIndex = span.index;
        }
      }
    }
    sceneTimelines.push({
      ...scene,
      frameCount,
      ...(spans?.ok ? { frameSpanIndex: spans.value } : {}),
      frameContext: parsed.value,
      ...(firstObjectMotionFrameIndex !== undefined ? { firstObjectMotionFrameIndex } : {}),
      ...(laterCoverFrames.size ? { laterCoverFrameIndices: [...laterCoverFrames].sort((a, b) => a - b).slice(0, 16) } : {}),
      ...(playbackFrameCount > 1 ? { playbackFrameCount } : {}),
    });
  }
  yield;

  // The prepared source can serve several authored-frame resolutions. Keep
  // each resolution's node budget and shape table scoped to that frame so a
  // reused source behaves like a fresh adapter invocation.
  const baseShapeBlocks = new Map(shapeBlocks);
  const baseStaticTextBlocks = new Map(staticTextBlocks);
  const baseVisitedNodeCount = state.visitedNodeCount;
  let frameBuildStateIsBase = true;
  const resetFrameBuildState = (): void => {
    if (frameBuildStateIsBase) return;
    state.visitedNodeCount = baseVisitedNodeCount;
    shapeBlocks.clear();
    for (const [shapeId, xml] of baseShapeBlocks) shapeBlocks.set(shapeId, xml);
    staticTextBlocks.clear();
    for (const [textId, descriptor] of baseStaticTextBlocks) staticTextBlocks.set(textId, descriptor);
    frameBuildStateIsBase = true;
  };

  return {
    ok: true,
    source: {
      stageWidth: sceneStage.width,
      sourceFrameRate: state.sourceFps,
      stageHeight: sceneStage.height,
      sceneTimelines,
      graphicSymbols,
      movieClipSymbols,
      symbols,
      shapeBlocks,
      staticTextBlocks,
      resetFrameBuildState,
      buildSceneFrameContext: (timelineXml, frameIndex, scope) => {
        resetFrameBuildState();
        frameBuildStateIsBase = false;
        const spans = indexedSceneSpans.get(scope);
        if (spans) return buildGraphicFrameContext(timelineXml, spans, frameIndex, scope, state,
          projectedScenes.has(scope) ? { sceneStage } : undefined);
        return buildFrameContext(timelineXml, frameIndex, scope, state);
      },
      buildGraphicFrameContext: (timelineXml, frameSpanIndex, frameIndex, scope, options) => {
        resetFrameBuildState();
        frameBuildStateIsBase = false;
        return buildGraphicFrameContext(timelineXml, frameSpanIndex, frameIndex, scope, state, options);
      },
    },
  };
}

export function adaptFlaXflDisplaySource(
  docXml: string,
  libraryXmlEntries: readonly { readonly name: string; readonly xml: string }[],
): FlaStaticSnapshotDisplaySourceBuildResult {
  const steps = adaptFlaXflDisplaySourceSteps(docXml, libraryXmlEntries);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

export async function adaptFlaXflDisplaySourceCooperatively(
  docXml: string,
  libraryXmlEntries: readonly { readonly name: string; readonly xml: string }[],
  execution: FlaStaticSnapshotDisplaySourceExecution,
  inspectDrawing?: string,
): Promise<FlaStaticSnapshotDisplaySourceBuildResult> {
  const steps = adaptFlaXflDisplaySourceSteps(docXml, libraryXmlEntries, inspectDrawing);
  while (true) {
    if (!execution.shouldContinue()) {
      return fail('RENDER_FAILED', 'Catalog operation was cancelled');
    }
    const step = steps.next();
    if (step.done) return step.value;
    await execution.yieldToEventLoop();
  }
}
