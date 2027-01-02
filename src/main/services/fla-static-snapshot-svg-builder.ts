import type { FlaShapeIR } from '../../domain/fla-shape-ir';
import { computeFlaShapeRegionBounds, splitSubpathContours, type FlaEditableShapeRegion } from '../../domain/fla-shape-vector';
import type { FlaGraphicSourceLayerEvidence } from '../../domain/models/flaGraphicSourceEvidence';
import { multiplyAffineMatrices } from '../../shared/affine-matrix';
import { isolateFlaMotion, observeFlaSourceMotionRange } from './fla-source-motion-range';
/**
 * FLA V2-R1 SVG Builder.
 *
 * R1-B (Issue #287) productize-the-render-path. This module is the
 * privileged-side SVG builder. The Main process calls
 * `buildSvgForRenderTarget(bytes, target)` to obtain a bounded SVG
 * string for a given renderable target, then sends the SVG to a
 * sandboxed BrowserWindow to rasterize into a PNG.
 *
 * The output is the JavaScript source-string the BrowserWindow draws.
 * The BrowserWindow does NOT see the FLA bytes, the parser, the
 * session, the project, or any arbitrary filesystem path. R1-B
 * isolation:
 *
 *   - sandbox = true
 *   - contextIsolation = true
 *   - nodeIntegration = false
 *   - no arbitrary renderer FS / network / ActionScript
 *
 * The edge grammar is decoded by `src/shared/fla-edge-decoder.ts`, the single
 * implementation shared with the sandbox parser (C01-C, #1622). Per Issue
 * #691, S1..S7 are validated and ignored as non-rendering selection hints;
 * authored style ownership comes only from Edge attributes. S0 is rejected as
 * unsupported. Main does not read the parser's mutable debug or experimental
 * globals.
 *
 * This module is a pure function on FLA bytes + a target identity.
 * It performs NO filesystem access, NO network access, NO
 * ActionScript execution, and NO Project mutation.
 */

import crypto from 'node:crypto';
import { FLA_GRAPHIC_MAX_FRAMES } from '../../domain/models/animation';
import { FLA_IMPORT_LIMITS } from '../../shared/fla-import-api';
import {
  FlaPreflightError,
  indexFlaArchive,
  readFlaArchiveEntryTextAsync,
  type FlaArchiveEntry,
} from './fla-import-preflight-service';
import {
  decodeFlaEdgeData,
  FLA_EDGE_COORDINATE_SCALE,
  type FlaPathCommand,
} from '../../shared/fla-edge-decoder';
import { applyFlaRgbaTransform, isFlaRgbaTransform, type FlaRgbaTransform } from '../../shared/fla-instance-color';
import { planFlaScale9Slices } from '../../shared/fla-scale9';
import type {
  FlaRenderableTargetCatalogRole,
  FlaRenderableTargetDescriptor,
  FlaRenderableTargetDirectoryPage,
  FlaRenderableTargetDirectoryQuery,
  FlaRenderTarget,
  FlaSourceFrameSuggestion,
  FlaSourceFrameSuggestionQuery,
  FlaSourceMotionRangeEvidence, FlaSourceMotionRangeQuery,
  FlaStaticSnapshotPreviewErrorCode,
  FlaSymbolChoices,
  FlaSymbolVisibility,
} from '../../shared/fla-static-snapshot-api';
import { FLA_RENDERABLE_TARGET_DIRECTORY_PAGE_SIZE, FLA_SOURCE_FRAME_SUGGESTION_PAGE_SIZE, FLA_STATIC_SNAPSHOT_LIMITS } from '../../shared/fla-static-snapshot-api';
import {
  finishFlaProfile,
  startFlaProfile,
} from '../../shared/fla-performance-profile';
import type {
  FlaResolvedClipPath,
  FlaResolvedDisplayList,
  FlaResolvedDisplayLayer,
  FlaResolvedDisplayNode,
  FlaDisplayListBlurFilter,
  FlaDisplayListElement,
  FlaDisplayListResolverInput,
} from './fla-display-list-resolver';
import {
  DEFAULT_FLA_DISPLAY_LIST_RESOLVER_LIMITS,
  isValidFlaDisplayListRgbTransform,
  resolveFlaDisplayList,
  type FlaDisplayListResolverResult,
} from './fla-display-list-resolver';
import { prepareFlaNestedGraphicFrameSelections } from './fla-nested-graphic-frame-selector';
import {
  FLA_STATIC_TEXT_LIMITS,
  FLA_STATIC_TEXT_PLACEHOLDER_BASE64,
  countExplicitStaticTextLines,
  layoutFlaStaticText,
  type FlaStaticTextDescriptor,
  type FlaStaticTextGraphicFraming,
  type FlaStaticTextRenderItem,
} from '../../shared/fla-static-text';
import { flaBlendModeToSvgMixBlendMode } from '../../shared/fla-blend-mode';
import {
  computeBoundedFlaGraphicOutputSize,
  FLA_SNAPSHOT_MAX_WIDTH as MAX_OUTPUT_WIDTH,
  FLA_SNAPSHOT_MAX_HEIGHT as MAX_OUTPUT_HEIGHT,
  FLA_SNAPSHOT_MAX_PIXELS as MAX_OUTPUT_PIXELS,
} from '../../shared/fla-snapshot-output-size';
import {
  buildVariableWidthStrokeOutline,
  type VariableWidthMarker,
} from './fla-variable-width-stroke';
import {
  adaptFlaXflDisplaySource,
  adaptFlaXflDisplaySourceCooperatively,
  getFlaXflDirectChildren,
  currentFlaFrameBatch,
  retainedFlaXflSlice,
  type FlaStaticSnapshotDisplaySourceExecution,
  type FlaStaticSnapshotDisplaySource,
} from './fla-static-snapshot-display-list-adapter';

// ---- Limits (subset of FLA_IMPORT_LIMITS used by the R1 SVG builder) ----
const MAX_SOURCE_BYTES = FLA_IMPORT_LIMITS.maxSourceBytes; // 256 MiB
const MAX_XML_BYTES = FLA_IMPORT_LIMITS.maxXmlBytes; // 32 MiB
const MAX_TARGETS = FLA_STATIC_SNAPSHOT_LIMITS.maxRenderableTargetsPerFile;
const MAX_EDGE_CHARS = 64 * 1024 * 1024; // 64 MiB; matches maxSnapshotBytes cap
const MAX_STYLE_ENTRIES_PER_SHAPE = 4_096;
const MAX_STYLE_ENTRIES_PER_COMPOSITION = 32_768;
const MAX_STYLE_RUNS_PER_SHAPE = 16_384;
const MAX_STYLE_SOURCE_CHARS_PER_COMPOSITION = 4 * 1024 * 1024;
const MAX_GRADIENT_STOPS_PER_STYLE = 256;
const MAX_GRADIENT_STOPS_PER_COMPOSITION = 16_384;
const MAX_GRADIENT_DEFINITION_BYTES = 4 * 1024 * 1024;
const LINEAR_GRADIENT_HALF_LENGTH = 819.2;
const RADIAL_GRADIENT_RADIUS = 819.2;
const MAX_PATH_COMMANDS_PER_SHAPE = 1_000_000;
const MAX_PATH_COMMANDS_PER_COMPOSITION = 1_000_000;
const MAX_FILL_BOUNDARY_SEGMENTS_PER_SHAPE = MAX_PATH_COMMANDS_PER_SHAPE * 2;
const MAX_FILL_BOUNDARY_SEGMENTS_PER_COMPOSITION = MAX_PATH_COMMANDS_PER_COMPOSITION * 2;
const MAX_STROKE_SEGMENTS_PER_SHAPE = MAX_PATH_COMMANDS_PER_SHAPE;
const MAX_STROKE_SEGMENTS_PER_COMPOSITION = MAX_PATH_COMMANDS_PER_COMPOSITION;
const GRAPHIC_CONTENT_PADDING = 4;

// ---- Public result types (Panda-owned; never cross the Renderer as raw bytes
//      from the FLA source — the Renderer only ever sees the SVG.) ----
export interface BuildSvgSuccess {
  ok: true;
  svg: string;
  width: number;
  height: number;
  pixelCount: number;
  // The decoded path commands count; useful for R1-F fidelity reporting.
  pathCommandCount: number;
  // The first FillStyle color used (hex). R1-C surfaces fidelity notes
  // in the UX; the renderer does not need to inspect it.
  firstFillColor: string | null;
  // Whether any vector path was emitted; a bitmap-only snapshot can still
  // contain visible content when this is false.
  hasRenderablePath: boolean;
  readonly maskWarning?: string;
  readonly ikPoseWarning?: string;
  readonly projectionWarning?: string;
  readonly sourceLayerEvidence?: FlaGraphicSourceLayerEvidence;
  /** Bounded classic static text items resolved by the sandboxed snapshot rasterizer. */
  readonly staticTexts?: readonly FlaStaticTextRenderItem[];
  readonly hasInstanceFilters?: boolean;
  readonly hasPerChannelColorTransform?: boolean;
  /** Graphic content-framing metadata so the rasterizer can recompute authoritative viewport from real font metrics. */
  readonly graphicFraming?: FlaStaticTextGraphicFraming;
}

export interface BuildSvgFailure {
  ok: false;
  code: FlaStaticSnapshotPreviewErrorCode;
  message: string;
}

export type BuildSvgResult = BuildSvgSuccess | BuildSvgFailure;

export interface BuildCatalogSuccess {
  ok: true;
  // Discoverable authored states. The renderer previews one of these; the
  // commit pins the exact target and selected frame as its source of truth.
  entries: Array<{
    target: FlaRenderTarget;
    catalogRole: FlaRenderableTargetCatalogRole;
    unchecked?: true;
    previewSupported: boolean;
    isBlank: boolean;
    unsupportedReason?: string;
  }>;
  omittedCandidateCount: number;
  // Internal Main-owned metadata; only bounded pages cross IPC.
  omittedDirectory?: FlaRenderableTargetDirectory;
  directory?: FlaRenderableTargetDirectoryPage;
  frameSuggestions?: { items: FlaSourceFrameSuggestion[]; hasMore: boolean };
  motionRangeEvidence?: FlaSourceMotionRangeEvidence;
  // Brief beginner-facing summary, e.g.
  // "这个 FLA 有 1 个可渲染图形。"
  summary: string;
}

export interface BuildCatalogFailure {
  ok: false;
  code: FlaStaticSnapshotPreviewErrorCode;
  message: string;
}

export type BuildCatalogResult = BuildCatalogSuccess | BuildCatalogFailure;

export type FlaStaticSnapshotPreparedDisplaySourceResult =
  | {
      readonly ok: true;
      readonly source: FlaStaticSnapshotDisplaySource;
      readonly xmlByteLength: number;
    }
  | BuildSvgFailure;

// ---- EOCD preflight (re-uses the production EOCD guard; R1 does not
//      implement V1.5-C, so over-declared central directories still
//      reject before jszip is invoked). ----
const EOCD_SIGNATURE = 0x06054b50;
const ZIP_COMMENT_LIMIT = 0xffff;

interface EocdResult {
  eocdFound: boolean;
  centralDirectoryDeclaredBytes: number | null;
  centralDirectoryActualBytes: number | null;
  cdEndsExactlyAtEocd: boolean;
}

function detectEocdDiscrepancy(bytes: Uint8Array): EocdResult {
  const buf = bytes;
  let eocdOffset = -1;
  const maxStart = Math.max(0, bytes.byteLength - 22 - ZIP_COMMENT_LIMIT);
  for (let i = bytes.byteLength - 22; i >= maxStart; i -= 1) {
    if (i + 4 > bytes.byteLength) continue;
    const sig = (buf[i] ?? 0) | ((buf[i + 1] ?? 0) << 8) | ((buf[i + 2] ?? 0) << 16) | ((buf[i + 3] ?? 0) << 24);
    if (sig === EOCD_SIGNATURE) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    return { eocdFound: false, centralDirectoryDeclaredBytes: null, centralDirectoryActualBytes: null, cdEndsExactlyAtEocd: false };
  }
  const cdSizeDeclared = (buf[eocdOffset + 12] ?? 0) | ((buf[eocdOffset + 13] ?? 0) << 8) | ((buf[eocdOffset + 14] ?? 0) << 16) | ((buf[eocdOffset + 15] ?? 0) << 24);
  const cdOffsetDeclared = (buf[eocdOffset + 16] ?? 0) | ((buf[eocdOffset + 17] ?? 0) << 8) | ((buf[eocdOffset + 18] ?? 0) << 16) | ((buf[eocdOffset + 19] ?? 0) << 24);
  const eocdRecordSize = 22;
  const centralDirectoryActualBytes = Math.max(0, bytes.byteLength - eocdRecordSize - cdOffsetDeclared);
  return {
    eocdFound: true,
    centralDirectoryDeclaredBytes: cdSizeDeclared,
    centralDirectoryActualBytes,
    cdEndsExactlyAtEocd: cdOffsetDeclared + cdSizeDeclared + eocdRecordSize === bytes.byteLength,
  };
}

// ---- Lightweight ZIP reader (Node has no native ZIP; we do not
//      add a new dep for R1 because the R0 spike already uses jszip
//      and Panda's renderer depends on it transitively). ----

interface ParsedArchive {
  docXml: string;
  libraryXmlEntries: Array<{ name: string; xml: string }>;
  hasActionScript: boolean;
  xmlByteLength: number;
}

async function parseArchive(
  bytes: Uint8Array,
  operation: 'catalog' | 'preview',
  execution?: FlaStaticSnapshotDisplaySourceExecution,
  prevalidatedEntries?: readonly FlaArchiveEntry[],
  actorSource?: import('./fla-single-pass-structure').ActorDisplaySource,
): Promise<{ ok: true; archive: ParsedArchive } | { ok: false; code: FlaStaticSnapshotPreviewErrorCode; message: string }> {
  if (bytes.byteLength > MAX_SOURCE_BYTES) {
    return { ok: false, code: 'BUDGET_EXCEEDED', message: 'FLA source exceeds the byte limit' };
  }
  // Reuse the live FlaImportService session's preflight-validated entry index
  // when available (R003), avoiding a second ZIP central-directory walk.
  // Standalone bytes callers fall back to `indexFlaArchive(bytes)` so they
  // still run the exact same structural and budget checks.
  let entries: readonly FlaArchiveEntry[];
  const zipStartedAt = startFlaProfile();
  if (prevalidatedEntries) {
    entries = prevalidatedEntries;
  } else {
    const eocd = detectEocdDiscrepancy(bytes);
    if (!eocd.eocdFound) {
      return { ok: false, code: 'RENDER_FAILED', message: 'EOCD signature not found' };
    }
    if (eocd.centralDirectoryDeclaredBytes !== null && eocd.centralDirectoryActualBytes !== null &&
        eocd.centralDirectoryDeclaredBytes > eocd.centralDirectoryActualBytes) {
      return { ok: false, code: 'RENDER_FAILED', message: 'EOCD over-declares central directory size' };
    }
    try {
      entries = indexFlaArchive(bytes).entries;
    } catch (error) {
      return {
        ok: false,
        code: isArchiveBudgetError(error) ? 'BUDGET_EXCEEDED' : 'RENDER_FAILED',
        message: `Failed to open FLA archive: ${String(error)}`,
      };
    }
  }
  finishFlaProfile(`fla.${operation}.zip-open`, zipStartedAt, {
    sourceByteLength: bytes.byteLength,
    sourceEntryCount: entries.length,
    reusedSessionIndex: Boolean(prevalidatedEntries),
  });
  const docDocEntry = entries.find((entry) => entry.name === 'DOMDocument.xml');
  if (!docDocEntry) {
    return { ok: false, code: 'RENDER_FAILED', message: 'FLA has no DOMDocument.xml' };
  }
  const xmlExtractionStartedAt = startFlaProfile();
  if (docDocEntry.uncompressedSize > MAX_XML_BYTES) {
    return { ok: false, code: 'BUDGET_EXCEEDED', message: 'DOMDocument.xml too large' };
  }
  let docXml: string;
  try {
    docXml = actorSource?.xml.get(docDocEntry.name) ?? await readFlaArchiveEntryTextAsync(bytes, docDocEntry, MAX_XML_BYTES);
  } catch (error) {
    return {
      ok: false,
      code: isArchiveBudgetError(error) ? 'BUDGET_EXCEEDED' : 'RENDER_FAILED',
      message: `Failed to read DOMDocument.xml: ${String(error)}`,
    };
  }
  if (execution && !execution.shouldContinue()) {
    return { ok: false, code: 'RENDER_FAILED', message: 'Catalog operation was cancelled' };
  }
  const libraryXmlEntries: Array<{ name: string; xml: string }> = [];
  let hasActionScript = false;
  for (const entry of entries) {
    if (!/^LIBRARY\//i.test(entry.name) || !/\.xml$/i.test(entry.name)) continue;
    if (actorSource && !actorSource.xml.has(entry.name)) continue;
    if (entry.uncompressedSize > MAX_XML_BYTES) {
      return { ok: false, code: 'BUDGET_EXCEEDED', message: `LIBRARY entry too large: ${entry.name}` };
    }
    let xml: string;
    try {
      xml = actorSource?.xml.get(entry.name) ?? await readFlaArchiveEntryTextAsync(bytes, entry, MAX_XML_BYTES);
    } catch (error) {
      return {
        ok: false,
        code: isArchiveBudgetError(error) ? 'BUDGET_EXCEEDED' : 'RENDER_FAILED',
        message: `Failed to read LIBRARY entry ${entry.name}: ${String(error)}`,
      };
    }
    if (execution && !execution.shouldContinue()) {
      return { ok: false, code: 'RENDER_FAILED', message: 'Catalog operation was cancelled' };
    }
    libraryXmlEntries.push({ name: entry.name, xml });
    if (/<Script\b/.test(xml) || /<DOMScript\b/.test(xml) || /actionscript|doabc/iu.test(xml)) {
      hasActionScript = true;
    }
    if (execution) {
      await execution.yieldToEventLoop();
      if (!execution.shouldContinue()) {
        return { ok: false, code: 'RENDER_FAILED', message: 'Catalog operation was cancelled' };
      }
    }
  }
  if (/<Script\b/.test(docXml) || /<DOMScript\b/.test(docXml)) {
    hasActionScript = true;
  }
  const brushes = entries.find(entry => entry.name === 'PaintBrushDefinitions.xml');
  if (brushes && brushes.uncompressedSize <= MAX_XML_BYTES &&
    (docXml.includes('<PaintBrushStroke') || libraryXmlEntries.some(item => item.xml.includes('<PaintBrushStroke')))) {
    try {
      const xml = await readFlaArchiveEntryTextAsync(bytes, brushes, MAX_XML_BYTES);
      const { artBrushAdapter } = await import('./fla-art-brush');
      const adapt = artBrushAdapter(xml);
      docXml = adapt(docXml, MAX_XML_BYTES);
      for (const item of libraryXmlEntries) item.xml = adapt(item.xml, MAX_XML_BYTES);
    } catch {
      // Optional definitions must not stop unrelated poses from opening.
      // Untouched brush strokes still report the original local diagnostic.
    }
  }
  const xmlByteLength = Buffer.byteLength(docXml, 'utf8') + libraryXmlEntries.reduce(
    (total, entry) => total + Buffer.byteLength(entry.xml, 'utf8'),
    0,
  );
  finishFlaProfile(`fla.${operation}.xml-extract`, xmlExtractionStartedAt, {
    libraryXmlEntryCount: libraryXmlEntries.length,
    sourceEntryCount: entries.length,
    xmlByteLength,
  });
  return { ok: true, archive: { docXml, libraryXmlEntries, hasActionScript, xmlByteLength } };
}

function isArchiveBudgetError(error: unknown): boolean {
  return error instanceof FlaPreflightError &&
    (error.code === 'ARCHIVE_LIMIT_EXCEEDED' || error.code === 'XML_LIMIT_EXCEEDED' ||
      error.code === 'MEDIA_LIMIT_EXCEEDED');
}

// ---- Balanced-block extractor (mirrors tests/helpers/fla-structural-probe.ts) ----
function nextTagIndex(xml: string, tag: string, from: number): number {
  const needle = '<' + tag;
  let i = from;
  for (;;) {
    const idx = xml.indexOf(needle, i);
    if (idx === -1) return -1;
    if (idx === 0 || xml[idx - 1] !== '/') return idx;
    i = idx + needle.length;
  }
}

function extractBalancedBlocks(xml: string, tag: string): string[] {
  const close = '</' + tag + '>';
  const blocks: string[] = [];
  const openStack: number[] = [];
  let i = 0;
  for (;;) {
    const oi = nextTagIndex(xml, tag, i);
    const ci = xml.indexOf(close, i);
    if (oi === -1 && ci === -1) break;
    if (ci !== -1 && (oi === -1 || ci < oi)) {
      const start = openStack.pop();
      if (start !== undefined) blocks.push(xml.slice(start, ci + close.length));
      i = ci + close.length;
    } else if (oi !== -1) {
      openStack.push(oi);
      i = oi + tag.length + 1;
    } else {
      break;
    }
  }
  return blocks;
}

function extractSelfClosingTags(xml: string, tag: string): string[] {
  const re = new RegExp(`<${tag}\\b[^>]*\\/>`, 'g');
  return xml.match(re) ?? [];
}

// ---- Edge grammar: one shared decoder, Main-side policy only ----
interface DecodedStyleChange {
  readonly commandIndex: number;
  readonly fillStyle1: number;
}

interface DecodedEdges {
  commands: FlaPathCommand[];
  styleChanges: DecodedStyleChange[];
  error: string | null;
}

/**
 * Main-side projection of the shared XFL edge decoder (`src/shared/fla-edge-decoder.ts`).
 *
 * Per Issue #691, `S1`..`S7` are non-rendering selection hints and authored
 * style ownership comes only from Edge attributes, so Main drops the
 * `styleChanges` the shared decoder reports for the parser-side adapter. The
 * decode itself, and its error strings, are the single shared implementation.
 */
function decodeEdgesWithStyleChanges(edgeStr: string): DecodedEdges {
  const decoded = decodeFlaEdgeData(edgeStr, { maxCommands: MAX_PATH_COMMANDS_PER_SHAPE });
  return { commands: decoded.commands, styleChanges: [], error: decoded.error };
}

function commandsToSvgPath(commands: DecodedEdges['commands']): string {
  const parts: string[] = [];
  for (const cmd of commands) {
    switch (cmd.type) {
      case 'M': parts.push(`M ${cmd.x.toFixed(4)} ${cmd.y.toFixed(4)}`); break;
      case 'L': parts.push(`L ${cmd.x.toFixed(4)} ${cmd.y.toFixed(4)}`); break;
      case 'Q': parts.push(`Q ${cmd.cx.toFixed(4)} ${cmd.cy.toFixed(4)} ${cmd.x.toFixed(4)} ${cmd.y.toFixed(4)}`); break;
      case 'C': parts.push(`C ${cmd.c1x.toFixed(4)} ${cmd.c1y.toFixed(4)} ${cmd.c2x.toFixed(4)} ${cmd.c2y.toFixed(4)} ${cmd.x.toFixed(4)} ${cmd.y.toFixed(4)}`); break;
      case 'Z': parts.push('Z'); break;
    }
  }
  return parts.join(' ');
}

interface ShapeParseIssue {
  readonly code: 'RENDER_FAILED' | 'BUDGET_EXCEEDED';
  readonly message: string;
}

interface ParsedShapeStyle {
  readonly index: number;
  readonly type: string;
  readonly color: string | null;
  readonly alpha: number | null;
  /** Retained only in Main; source style XML is never forwarded to the sandbox. */
  readonly sourceXml: string;
}

interface EdgeStyleReferences {
  readonly fillStyle0: number | null;
  readonly fillStyle1: number | null;
  readonly strokeStyle: number | null;
}

interface ParsedShapeEdge extends EdgeStyleReferences {
  readonly cubics: string;
  readonly edges: string;
}

function attributeFromElement(block: string, tag: string, attribute: string): string | null {
  const openTag = block.match(new RegExp(`<${tag}\\b[^>]*>`))?.[0];
  if (!openTag) return null;
  return xmlAttributes(openTag)?.[attribute] ?? null;
}

function parseNonNegativeInteger(value: string): number | null {
  if (!/^\d+$/u.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function parseShapeStyle(block: string, tag: 'FillStyle' | 'StrokeStyle'): ParsedShapeStyle | ShapeParseIssue {
  const rawIndex = attributeFromElement(block, tag, 'index');
  const index = rawIndex === null ? 1 : parseNonNegativeInteger(rawIndex);
  if (index === null) {
    return { code: 'RENDER_FAILED', message: `Malformed ${tag} index` };
  }

  const explicitType = attributeFromElement(block, tag, 'type');
  const type = explicitType ?? (
    /<RadialGradient\b/u.test(block) ? 'radial' :
    /<LinearGradient\b/u.test(block) ? 'linear' :
    /<(?:BitmapFill|ClippedBitmapFill)\b/u.test(block) ? 'bitmap' :
    'solid'
  );
  const colorBlock = block.match(/<(?:SolidColor|GradientEntry)\b[^>]*>/u)?.[0];
  const rawColor = colorBlock?.match(/\bcolor="([^"]*)"/u)?.[1] ?? null;
  const color = rawColor === null && tag === 'FillStyle' && type === 'solid' && /<SolidColor\b/u.test(block)
    ? '#000000'
    : rawColor;
  const rawAlpha = colorBlock?.match(/\balpha="([^"]*)"/u)?.[1] ?? null;
  const parsedAlpha = rawAlpha === null ? null : Number(rawAlpha);
  return {
    index,
    type,
    color,
    alpha: parsedAlpha !== null && Number.isFinite(parsedAlpha) ? parsedAlpha : null,
    sourceXml: block,
  };
}

interface Matrix2D { a: number; b: number; c: number; d: number; tx: number; ty: number; }

function matrixToSvgTransform(m: Matrix2D): string {
  return `matrix(${m.a} ${m.b} ${m.c} ${m.d} ${m.tx} ${m.ty})`;
}

interface ParsedShape {
  readonly matrix: Matrix2D | null;
  readonly fillStyles: readonly ParsedShapeStyle[];
  readonly strokeStyles: readonly ParsedShapeStyle[];
  readonly edgeStrings: readonly ParsedShapeEdge[];
  readonly issue: ShapeParseIssue | null;
}

// Cache source geometry only. Frame-specific transforms, masks, gradient ids
// and every composition budget are evaluated on each visit as before.
const MAX_CACHED_PATH_COMMANDS = 200_000;
type ShapeBatch = {
  shapes: Map<string, ParsedShape>;
  chars: number;
  commands: number;
  paths: WeakMap<ParsedShape, StyleAwareShapeRepresentation>;
  fills: WeakMap<StyleAwareShapeRepresentation, ReconstructedFills>;
  strokes: WeakMap<StyleAwareShapeRepresentation, {
    strokes: readonly ReconstructedSolidStroke[];
    outlineCommands: number;
    budget?: number;
  }>;
};
const batches = new WeakMap<object, ShapeBatch>();
function currentShapes() {
  const key = currentFlaFrameBatch();
  if (!key) return;
  let batch = batches.get(key);
  if (!batch) {
    batch = { shapes: new Map(), chars: 0, commands: 0, paths: new WeakMap(), fills: new WeakMap(), strokes: new WeakMap() };
    batches.set(key, batch);
  }
  return batch;
}

function parseShapeAt(block: string): ParsedShape {
  const batch = currentShapes();
  const existing = batch?.shapes.get(block);
  if (existing) return existing;
  // Reuse the batch's exact source slice, including when the drawing is
  // revisited in part-local coordinates. Distinct XML still pays in full.
  const retained = batch && retainedFlaXflSlice(block);
  const xml = retained ?? block;
  const shape = parseShapeBlock(xml);
  if (batch && !shape.issue && batch.shapes.size < 8192) {
    const cost = retained === undefined ? xml.length : 0;
    if (batch.chars + cost <= 6 * 1024 * 1024) {
      batch.shapes.set(xml, shape);
      batch.chars += cost;
    }
  }
  return shape;
}

function parseShapeBlock(block: string): ParsedShape {
  const fillStyles: ParsedShapeStyle[] = [];
  const strokeStyles: ParsedShapeStyle[] = [];
  const edgeStrings: ParsedShapeEdge[] = [];
  let issue: ShapeParseIssue | null = null;
  let matrix: Matrix2D | null = null;
  const result = (): ParsedShape => ({ matrix, fillStyles, strokeStyles, edgeStrings, issue });
  const matrixBlock = extractBalancedBlocks(block, 'matrix')[0];
  if (matrixBlock) {
    const m = matrixBlock.match(/<Matrix\b([^/>]*)\/?>/);
    if (m) {
      const attrs = m[1] as string;
      const get = (k: string): number => {
        const x = attrs.match(new RegExp('\\b' + k + '="([^"]*)"'));
        return x ? Number(x[1]) : 0;
      };
      matrix = { a: get('a'), b: get('b'), c: get('c'), d: get('d'), tx: get('tx'), ty: get('ty') };
    }
  }
  const fillsBlock = extractBalancedBlocks(block, 'fills')[0];
  if (fillsBlock) {
    const fillStyleBlocks = extractBalancedBlocks(fillsBlock, 'FillStyle');
    if (fillStyleBlocks.length > MAX_STYLE_ENTRIES_PER_SHAPE) {
      issue = { code: 'BUDGET_EXCEEDED', message: 'Shape fill-style entry budget exceeded' };
      return result();
    }
    for (const styleBlock of fillStyleBlocks) {
      const style = parseShapeStyle(styleBlock, 'FillStyle');
      if ('code' in style) {
        issue = style;
        return result();
      }
      if (fillStyles.some((entry) => entry.index === style.index)) {
        issue = { code: 'RENDER_FAILED', message: `Duplicate FillStyle index: ${style.index}` };
        return result();
      }
      fillStyles.push(style);
    }
  }
  const strokesBlock = extractBalancedBlocks(block, 'strokes')[0];
  if (strokesBlock) {
    const strokeStyleBlocks = extractBalancedBlocks(strokesBlock, 'StrokeStyle');
    if (strokeStyleBlocks.length > MAX_STYLE_ENTRIES_PER_SHAPE) {
      issue = { code: 'BUDGET_EXCEEDED', message: 'Shape stroke-style entry budget exceeded' };
      return result();
    }
    for (const styleBlock of strokeStyleBlocks) {
      const style = parseShapeStyle(styleBlock, 'StrokeStyle');
      if ('code' in style) {
        issue = style;
        return result();
      }
      if (strokeStyles.some((entry) => entry.index === style.index)) {
        issue = { code: 'RENDER_FAILED', message: `Duplicate StrokeStyle index: ${style.index}` };
        return result();
      }
      strokeStyles.push(style);
    }
  }
  if (fillStyles.length + strokeStyles.length > MAX_STYLE_ENTRIES_PER_SHAPE) {
    issue = { code: 'BUDGET_EXCEEDED', message: 'Shape style-entry budget exceeded' };
    return result();
  }
  const edgesBlock = extractBalancedBlocks(block, 'edges')[0];
  if (edgesBlock) {
    const edgeBlocks = extractSelfClosingTags(edgesBlock, 'Edge');
    for (const eb of edgeBlocks) {
      const cubics = ((eb.match(/\bcubics="([^"]*)"/) ?? ['', ''])[1]) as string;
      const edges = ((eb.match(/\bedges="([^"]*)"/) ?? ['', ''])[1]) as string;
      const refs: Record<keyof EdgeStyleReferences, number | null> = {
        fillStyle0: null,
        fillStyle1: null,
        strokeStyle: null,
      };
      for (const name of ['fillStyle0', 'fillStyle1', 'strokeStyle'] as const) {
        const raw = attributeFromElement(eb, 'Edge', name);
        if (raw === null) continue;
        const parsed = parseNonNegativeInteger(raw);
        if (parsed === null) {
          issue = { code: 'RENDER_FAILED', message: `Malformed Edge ${name} reference` };
          return result();
        }
        refs[name] = parsed === 0 ? null : parsed;
      }
      edgeStrings.push({ cubics, edges, ...refs });
    }
  }
  return result();
}

interface ShapeStyleRun extends EdgeStyleReferences {
  readonly edgeIndex: number;
  readonly commandStart: number;
  readonly commandEnd: number;
  readonly commands: readonly DecodedEdges['commands'][number][];
}

interface RetainedStyleChange {
  readonly edgeIndex: number;
  readonly commandIndex: number;
  readonly fillStyle1: number | null;
}

interface StyleAwareShapeRepresentation {
  readonly fillStyles: readonly ParsedShapeStyle[];
  readonly strokeStyles: readonly ParsedShapeStyle[];
  readonly edgeReferences: readonly EdgeStyleReferences[];
  readonly commands: DecodedEdges['commands'];
  readonly styleRuns: readonly ShapeStyleRun[];
  readonly styleChanges: readonly RetainedStyleChange[];
  readonly styleSourceChars: number;
}

function buildStyleAwareShapeRepresentation(
  shape: ParsedShape,
  shapeId: string,
): { readonly ok: true; readonly representation: StyleAwareShapeRepresentation } | BuildSvgFailure {
  const batch = currentShapes();
  const ready = batch?.paths.get(shape);
  if (ready) return { ok: true, representation: ready };
  if (shape.issue) {
    return { ok: false, code: shape.issue.code, message: `Shape ${shapeId}: ${shape.issue.message}` };
  }
  const fillStyles = new Map(shape.fillStyles.map((style) => [style.index, style]));
  const strokeStyles = new Map(shape.strokeStyles.map((style) => [style.index, style]));
  const commands: DecodedEdges['commands'] = [];
  const styleRuns: ShapeStyleRun[] = [];
  const styleChanges: RetainedStyleChange[] = [];
  const edgeReferences: EdgeStyleReferences[] = [];
  const styleSourceChars = [...shape.fillStyles, ...shape.strokeStyles]
    .reduce((total, style) => total + style.sourceXml.length, 0);
  if (styleSourceChars > MAX_STYLE_SOURCE_CHARS_PER_COMPOSITION) {
    return { ok: false, code: 'BUDGET_EXCEEDED', message: 'Shape style-source budget exceeded' };
  }

  // Animate can append thousands of unpainted cubic editing guides to
  // ordinary painted edges. They draw neither ink nor a fill. Keep standalone
  // paths (including masks), and cubics that carry any paint of their own.
  const hasPaint = (edge: ParsedShapeEdge) =>
    edge.fillStyle0 !== null || edge.fillStyle1 !== null || edge.strokeStyle !== null;
  const hasPaintedEdges = shape.edgeStrings.some(edge => edge.edges && hasPaint(edge));
  for (let edgeIndex = 0; edgeIndex < shape.edgeStrings.length; edgeIndex += 1) {
    const edge = shape.edgeStrings[edgeIndex];
    if (!edge || (hasPaintedEdges && edge.cubics && !edge.edges && !hasPaint(edge))) continue;
    edgeReferences.push({
      fillStyle0: edge.fillStyle0,
      fillStyle1: edge.fillStyle1,
      strokeStyle: edge.strokeStyle,
    });
    for (const [name, index, styles] of [
      ['fillStyle0', edge.fillStyle0, fillStyles],
      ['fillStyle1', edge.fillStyle1, fillStyles],
      ['strokeStyle', edge.strokeStyle, strokeStyles],
    ] as const) {
      if (index !== null && !styles.has(index)) {
        return {
          ok: false,
          code: 'RENDER_FAILED',
          message: `Shape ${shapeId} Edge ${edgeIndex} references missing ${name} ${index}`,
        };
      }
    }
    const encodedEdges = edge.cubics || edge.edges;
    if (encodedEdges.length > MAX_EDGE_CHARS) {
      return { ok: false, code: 'BUDGET_EXCEEDED', message: `Edge attribute exceeds ${MAX_EDGE_CHARS} chars` };
    }
    const decoded = decodeEdgesWithStyleChanges(encodedEdges);
    if (decoded.error) {
      const code = decoded.error.includes('budget') ? 'BUDGET_EXCEEDED' : 'RENDER_FAILED';
      return { ok: false, code, message: `Shape ${shapeId}: ${decoded.error}` };
    }
    // Issue #691: `S1`..`S7` are non-rendering selection hints. Authored style
    // ownership comes only from Edge attributes, so an edge never carries a
    // mid-edge fillStyle1 change and there is nothing to validate or retain.

    const commandOffset = commands.length;
    if (commandOffset + decoded.commands.length > MAX_PATH_COMMANDS_PER_SHAPE) {
      return { ok: false, code: 'BUDGET_EXCEEDED', message: 'Shape path-command budget exceeded' };
    }
    commands.push(...decoded.commands);
    const currentRefs: EdgeStyleReferences = {
      fillStyle0: edge.fillStyle0,
      fillStyle1: edge.fillStyle1,
      strokeStyle: edge.strokeStyle,
    };
    const runStart = 0;
    let runBudgetExceeded = false;
    const appendRun = (start: number, end: number): void => {
      if (end <= start || runBudgetExceeded) return;
      if (styleRuns.length >= MAX_STYLE_RUNS_PER_SHAPE) {
        runBudgetExceeded = true;
        return;
      }
      const runCommands = decoded.commands.slice(start, end);
      styleRuns.push({
        edgeIndex,
        commandStart: commandOffset + start,
        commandEnd: commandOffset + end,
        commands: runCommands,
        ...currentRefs,
      });
    };
    appendRun(runStart, decoded.commands.length);
    if (runBudgetExceeded) {
      return { ok: false, code: 'BUDGET_EXCEEDED', message: 'Shape style-run budget exceeded' };
    }
  }

  const representation = { fillStyles: shape.fillStyles, strokeStyles: shape.strokeStyles, edgeReferences,
    commands, styleRuns, styleChanges, styleSourceChars };
  if (batch && batch.commands + commands.length <= MAX_CACHED_PATH_COMMANDS) {
    batch.paths.set(shape, representation);
    batch.commands += commands.length;
  }
  return { ok: true, representation };
}

type FillDrawCommand = Extract<DecodedEdges['commands'][number], { type: 'L' | 'Q' | 'C' }>;

interface FillBoundarySegment {
  readonly from: Point2D;
  readonly to: Point2D;
  readonly command: FillDrawCommand;
  readonly order: number;
}

interface ReconstructedFillPaint {
  readonly svgPaint: string;
  readonly firstColor: string;
  readonly opacity: number;
  readonly gradientType: 'linear' | 'radial' | null;
  readonly gradientId: string | null;
  readonly gradientDefinition: string | null;
  readonly gradientStopCount: number;
  readonly gradientMatrix?: Matrix2D;
}

interface BitmapFillPaint {
  readonly bitmapPath: string;
  readonly matrix: Matrix2D;
  readonly clipped: boolean;
  readonly smoothing: boolean;
}

function parseBitmapFillPaint(
  style: ParsedShapeStyle,
  shapeId: string,
): { readonly ok: true; readonly paint: BitmapFillPaint } | BuildSvgFailure {
  const invalid = (reason: string): BuildSvgFailure => ({
    ok: false, code: 'RENDER_FAILED', message: `Shape ${shapeId} FillStyle ${style.index} bitmap fill ${reason}`,
  });
  const children = getFlaXflDirectChildren(style.sourceXml, 'FillStyle');
  const fill = children[0];
  if (children.length !== 1 || (fill?.name !== 'BitmapFill' && fill?.name !== 'ClippedBitmapFill')) {
    return invalid('has invalid paint markup');
  }
  const { bitmapPath, bitmapIsClipped, allowSmoothing } = fill.attributes;
  if (!bitmapPath?.trim() || bitmapPath.includes('\0')) return invalid('has no valid bitmapPath');
  const wrappers = getFlaXflDirectChildren(fill.xml, fill.name);
  let matrix: Matrix2D = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
  if (wrappers.length > 0) {
    const wrapper = wrappers[0]!;
    const values = getFlaXflDirectChildren(wrapper.xml, 'matrix');
    const value = values[0];
    if (wrappers.length !== 1 || wrapper.name !== 'matrix' || values.length !== 1 ||
        value?.name !== 'Matrix' || getFlaXflDirectChildren(value.xml, 'Matrix').length !== 0 ||
        Object.entries(value.attributes).some(([name, raw]) =>
          !Object.hasOwn(matrix, name) || !raw.trim() || !Number.isFinite(Number(raw)))) {
      return invalid('has an invalid matrix');
    }
    // XFL encodes the linear coefficients as twips per bitmap pixel.
    // Translation is already in shape-local pixels (verified on C-real).
    const attrs = value.attributes;
    matrix = {
      a: Number(attrs.a ?? 1)  / FLA_EDGE_COORDINATE_SCALE,
      b: Number(attrs.b ?? 0)  / FLA_EDGE_COORDINATE_SCALE,
      c: Number(attrs.c ?? 0)  / FLA_EDGE_COORDINATE_SCALE,
      d: Number(attrs.d ?? 1)  / FLA_EDGE_COORDINATE_SCALE,
      tx: Number(attrs.tx ?? 0),
      ty: Number(attrs.ty ?? 0),
    };
  }
  return {
    ok: true,
    paint: { bitmapPath, matrix, clipped: fill.name === 'ClippedBitmapFill' || bitmapIsClipped === 'true',
      smoothing: allowSmoothing !== 'false' },
  };
}

interface ReconstructedFill {
  readonly commands: readonly FlaPathCommand[];
  readonly style: ParsedShapeStyle;
  readonly paint: ReconstructedFillPaint | BitmapFillPaint;
  readonly pathD: string;
  readonly contourCount: number;
  readonly boundarySegmentCount: number;
}

interface ReconstructedFills {
  readonly fills: readonly ReconstructedFill[];
  readonly contourCount: number;
  readonly boundarySegmentCount: number;
}

function gradientName(kind: 'linear' | 'radial', style: ParsedShapeStyle, shapeId: string,
  renderTargetId: string, frameIndex: number): string {
  return `fla-${kind}-${crypto.createHash('sha256')
    .update(JSON.stringify([renderTargetId, frameIndex, shapeId, style.index, style.sourceXml]), 'utf8')
    .digest('hex')}`;
}

function parseLinearGradientPaint(
  style: ParsedShapeStyle,
  shapeId: string,
  renderTargetId: string,
  frameIndex: number,
  styleKind: 'FillStyle' | 'StrokeStyle' = 'FillStyle',
): { readonly ok: true; readonly paint: ReconstructedFillPaint } | BuildSvgFailure {
  const fail = (code: BuildSvgFailure['code'], message: string): BuildSvgFailure => ({
    ok: false,
    code,
    message: `Shape ${shapeId} ${styleKind} ${style.index} ${message}`,
  });
  const gradientBlocks = extractBalancedBlocks(style.sourceXml, 'LinearGradient');
  if (gradientBlocks.length !== 1) {
    return fail('RENDER_FAILED', 'has a malformed LinearGradient definition');
  }
  const gradientBlock = gradientBlocks[0] as string;
  const rawStopCount = (gradientBlock.match(/<GradientEntry\b/gu) ?? []).length;
  if (rawStopCount > MAX_GRADIENT_STOPS_PER_STYLE) {
    return fail('BUDGET_EXCEEDED', 'exceeds the per-style gradient-stop budget');
  }
  const stopTags = extractSelfClosingTags(gradientBlock, 'GradientEntry');
  if (stopTags.length !== rawStopCount) {
    return fail('RENDER_FAILED', 'has malformed or missing GradientEntry stops');
  }
  if (stopTags.length < 2) {
    return fail('RENDER_FAILED', 'has insufficient GradientEntry stops; at least two are required');
  }
  const stops: Array<{ readonly color: string; readonly alpha: number; readonly ratio: number }> = [];
  let previousRatio = -1;
  for (const stopTag of stopTags) {
    const color = attributeFromElement(stopTag, 'GradientEntry', 'color') ?? '#000000';
    const rawAlpha = attributeFromElement(stopTag, 'GradientEntry', 'alpha');
    const rawRatio = attributeFromElement(stopTag, 'GradientEntry', 'ratio');
    const alphaText = rawAlpha ?? '1';
    const ratioText = rawRatio ?? '0';
    const numericPattern = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/u;
    const alpha = numericPattern.test(alphaText) ? Number(alphaText) : Number.NaN;
    const ratio = numericPattern.test(ratioText) ? Number(ratioText) : Number.NaN;
    if (!/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/iu.test(color)) {
      return fail('RENDER_FAILED', 'has an invalid gradient stop color');
    }
    if (!Number.isFinite(alpha) || alpha < 0 || alpha > 1) {
      return fail('RENDER_FAILED', 'has an invalid gradient stop alpha');
    }
    if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1 || ratio < previousRatio) {
      return fail('RENDER_FAILED', 'has an invalid or out-of-order gradient stop ratio');
    }
    stops.push({ color, alpha, ratio });
    previousRatio = ratio;
  }

  const spreadMethod = attributeFromElement(gradientBlock, 'LinearGradient', 'spreadMethod') ?? 'pad';
  if (spreadMethod !== 'pad' && spreadMethod !== 'reflect' && spreadMethod !== 'repeat') {
    return fail('TARGET_UNSUPPORTED', `uses unsupported spread method "${spreadMethod}"`);
  }
  const interpolationMethod = attributeFromElement(gradientBlock, 'LinearGradient', 'interpolationMethod') ?? 'rgb';
  if (interpolationMethod !== 'rgb' && interpolationMethod !== 'linearRGB') {
    return fail('TARGET_UNSUPPORTED', `uses unsupported interpolation method "${interpolationMethod}"`);
  }

  const matrixWrapperCount = (gradientBlock.match(/<matrix\b/gu) ?? []).length;
  const matrixBlocks = extractBalancedBlocks(gradientBlock, 'matrix');
  const matrixTagCount = (gradientBlock.match(/<Matrix\b/gu) ?? []).length;
  if (matrixWrapperCount !== 1 || matrixBlocks.length !== 1 || matrixTagCount !== 1) {
    return fail('RENDER_FAILED', 'has a malformed or missing gradient matrix');
  }
  const matrixTags = (matrixBlocks[0] as string).match(/<Matrix\b[^>]*\/?\s*>/gu) ?? [];
  if (matrixTags.length !== 1) return fail('RENDER_FAILED', 'has a malformed gradient matrix');
  const matrixTag = matrixTags[0] as string;
  const matrix: Matrix2D = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
  const values: Record<keyof Matrix2D, number> = {
    a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0,
  };
  for (const key of Object.keys(values) as Array<keyof Matrix2D>) {
    const raw = attributeFromElement(matrixTag, 'Matrix', key);
    if (raw === null) continue;
    const numericPattern = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/u;
    const value = numericPattern.test(raw) ? Number(raw) : Number.NaN;
    if (!Number.isFinite(value) || Math.abs(value) > 1_000_000) {
      return fail('RENDER_FAILED', 'has an invalid gradient matrix value');
    }
    values[key] = value;
  }
  Object.assign(matrix, values);

  const gradientId = gradientName('linear', style, shapeId, renderTargetId, frameIndex);
  const firstColor = stops[0]?.color;
  if (!firstColor) return fail('RENDER_FAILED', 'has no usable gradient stop');
  const stopNodes = stops.map((stop) =>
    `<stop offset="${String(stop.ratio)}" stop-color="${stop.color}" stop-opacity="${String(stop.alpha)}"/>`,
  ).join('');
  const interpolation = interpolationMethod === 'linearRGB' ? 'linearRGB' : 'sRGB';
  const definition = `<linearGradient id="${gradientId}" gradientUnits="userSpaceOnUse" x1="-${LINEAR_GRADIENT_HALF_LENGTH}" y1="0" x2="${LINEAR_GRADIENT_HALF_LENGTH}" y2="0" spreadMethod="${spreadMethod}" color-interpolation="${interpolation}" gradientTransform="${matrixToSvgTransform(matrix)}">${stopNodes}</linearGradient>`;
  return {
    ok: true,
    paint: {
      svgPaint: `url(#${gradientId})`,
      firstColor,
      opacity: 1,
      gradientType: 'linear',
      gradientId,
      gradientDefinition: definition,
      gradientStopCount: stops.length,
      gradientMatrix: matrix,
    },
  };
}

function xmlAttributes(openTag: string | undefined): Record<string, string> | null {
  if (!openTag?.startsWith('<') || !openTag.endsWith('>')) return null;
  const tagName = openTag.match(/^<[A-Za-z_][A-Za-z0-9_.:-]*/u)?.[0];
  if (!tagName) return null;

  let remainder = openTag.slice(tagName.length, -1).trimEnd();
  if (remainder.endsWith('/')) remainder = remainder.slice(0, -1);
  const attributes: Record<string, string> = Object.create(null) as Record<string, string>;
  let offset = 0;
  while (offset < remainder.length) {
    while (/\s/u.test(remainder[offset] ?? '')) offset += 1;
    if (offset >= remainder.length) break;

    const name = remainder.slice(offset).match(/^([A-Za-z_][A-Za-z0-9_.:-]*)/u)?.[1];
    if (!name || Object.prototype.hasOwnProperty.call(attributes, name)) return null;
    offset += name.length;
    while (/\s/u.test(remainder[offset] ?? '')) offset += 1;
    if (remainder[offset] !== '=') return null;
    offset += 1;
    while (/\s/u.test(remainder[offset] ?? '')) offset += 1;

    const quote = remainder[offset];
    if (quote !== '"' && quote !== "'") return null;
    offset += 1;
    const valueEnd = remainder.indexOf(quote, offset);
    if (valueEnd < 0) return null;
    const value = remainder.slice(offset, valueEnd);
    if (value.includes('<')) return null;
    offset = valueEnd + 1;
    if (offset < remainder.length && !/\s/u.test(remainder[offset] ?? '')) return null;
    attributes[name] = value;
  }
  return attributes;
}

function hasExactAttributeNames(
  attributes: Record<string, string> | null,
  names: readonly string[],
): boolean {
  if (!attributes) return false;
  return Object.keys(attributes).sort().join(',') === [...names].sort().join(',');
}

function hasOnlyExpectedChildElements(
  parentBlock: string,
  parentTag: string,
  expectedChildren: readonly string[],
): boolean {
  const openTag = parentBlock.match(new RegExp(`<${parentTag}\\b[^>]*>`, 'u'))?.[0];
  const closeTag = `</${parentTag}>`;
  const closeIndex = parentBlock.lastIndexOf(closeTag);
  if (!openTag || closeIndex < openTag.length) return false;
  let remainder = parentBlock.slice(openTag.length, closeIndex);
  for (const child of expectedChildren) {
    const childIndex = remainder.indexOf(child);
    if (childIndex < 0) return false;
    remainder = remainder.slice(0, childIndex) + remainder.slice(childIndex + child.length);
  }
  return !/<[A-Za-z_]/u.test(remainder);
}

function hasClosedLinearStrokeStructure(
  style: ParsedShapeStyle,
  solidStrokeXml: string,
  fillBlock: string,
  gradientBlock: string,
  variableWidthBlock: string | null = null,
): boolean {
  const matrixBlocks = extractBalancedBlocks(gradientBlock, 'matrix');
  const stopTags = extractSelfClosingTags(gradientBlock, 'GradientEntry');
  const matrixTags = matrixBlocks.length === 1
    ? (matrixBlocks[0] as string).match(/<Matrix\b[^>]*\/?\s*>/gu) ?? []
    : [];
  if (matrixBlocks.length !== 1 || matrixTags.length !== 1) return false;
  const expectedSolidStrokeChildren = variableWidthBlock ? [fillBlock, variableWidthBlock] : [fillBlock];
  return hasOnlyExpectedChildElements(style.sourceXml, 'StrokeStyle', [solidStrokeXml]) &&
    hasOnlyExpectedChildElements(solidStrokeXml, 'SolidStroke', expectedSolidStrokeChildren) &&
    hasOnlyExpectedChildElements(fillBlock, 'fill', [gradientBlock]) &&
    hasOnlyExpectedChildElements(gradientBlock, 'LinearGradient', [
      matrixBlocks[0] as string,
      ...stopTags,
    ]) &&
    hasOnlyExpectedChildElements(matrixBlocks[0] as string, 'matrix', [matrixTags[0] as string]);
}

// #944 and #952 exact-edge SWF receipts prove omitted values only for these
// exact source signatures. Keep matching content-based: the signatures do not
// establish global defaults for other linear-gradient strokes.
function matchesEvidenceBoundLinearStroke(
  style: ParsedShapeStyle,
  solidStrokeXml: string,
): boolean {
  const evidencedSignatures = [
    {
      strokeAttributes: { scaleMode: 'normal' },
      gradientAttributes: { spreadMethod: 'reflect' },
      matrixAttributes: { a: 0.009490966796875, d: 0.01239013671875, tx: 814.65, ty: 625.65 },
      stops: [
        { color: '#594F45', ratio: 0.152941176470588 },
        { color: '#D7DFD5', ratio: 0.447058823529412 },
        { color: '#A4A79E', ratio: 0.72156862745098 },
        { color: '#FCFDFA', ratio: 1 },
      ],
    },
    {
      strokeAttributes: { scaleMode: 'normal' },
      gradientAttributes: { spreadMethod: 'reflect' },
      matrixAttributes: {
        a: 0.0026702880859375,
        b: 0.000946044921875,
        c: -0.0126190185546875,
        d: 0.034210205078125,
        tx: 867.7,
        ty: 626.45,
      },
      stops: [
        { color: '#594F45', ratio: 0.152941176470588 },
        { color: '#D7DFD5', ratio: 0.447058823529412 },
        { color: '#A4A79E', ratio: 0.72156862745098 },
        { color: '#FCFDFA', ratio: 1 },
      ],
    },
    {
      strokeAttributes: { scaleMode: 'normal', weight: '0.5' },
      gradientAttributes: {},
      matrixAttributes: { a: 0.0386962890625, d: 0.020172119140625, tx: 561.05, ty: 591.1 },
      stops: [
        { color: '#618C84', ratio: 0 },
        { color: '#ADCFD1', ratio: 0.654901960784314 },
        { color: '#80CEB0', ratio: 0.894117647058824 },
      ],
    },
  ] as const;

  const strokeTag = solidStrokeXml.match(/<SolidStroke\b[^>]*>/u)?.[0];
  const strokeAttributes = xmlAttributes(strokeTag);
  if (!strokeAttributes || /<VariablePointWidth\b/u.test(style.sourceXml)) return false;

  const gradientBlocks = extractBalancedBlocks(style.sourceXml, 'LinearGradient');
  if (gradientBlocks.length !== 1) return false;
  const gradientBlock = gradientBlocks[0] as string;
  const gradientTag = gradientBlock.match(/<LinearGradient\b[^>]*>/u)?.[0];
  const gradientAttributes = xmlAttributes(gradientTag);
  if (!gradientAttributes) return false;

  const matrixBlocks = extractBalancedBlocks(gradientBlock, 'matrix');
  const matrixTags = matrixBlocks.length === 1
    ? (matrixBlocks[0] as string).match(/<Matrix\b[^>]*\/?\s*>/gu) ?? []
    : [];
  if ((gradientBlock.match(/<matrix\b/gu) ?? []).length !== 1 || matrixTags.length !== 1) return false;
  const matrixAttributes = xmlAttributes(matrixTags[0]);
  if (!matrixAttributes) return false;
  const stopTags = extractSelfClosingTags(gradientBlock, 'GradientEntry');
  const matchesStringAttributes = (
    actual: Record<string, string>,
    expected: Readonly<Record<string, string>>,
  ): boolean => hasExactAttributeNames(actual, Object.keys(expected)) &&
    Object.entries(expected).every(([key, value]) => actual[key] === value);
  const matchesNumericAttributes = (
    actual: Record<string, string>,
    expected: Readonly<Record<string, number>>,
  ): boolean => hasExactAttributeNames(actual, Object.keys(expected)) &&
    Object.entries(expected).every(([key, value]) => Number(actual[key]) === value);

  return evidencedSignatures.some((signature) => {
    if (!matchesStringAttributes(strokeAttributes, signature.strokeAttributes) ||
        !matchesStringAttributes(gradientAttributes, signature.gradientAttributes) ||
        !matchesNumericAttributes(matrixAttributes, signature.matrixAttributes) ||
        stopTags.length !== signature.stops.length) return false;
    return stopTags.every((tag, index) => {
      const attributes = xmlAttributes(tag);
      const expected = signature.stops[index];
      return attributes !== null && expected !== undefined &&
        hasExactAttributeNames(attributes, ['color', 'ratio']) &&
        attributes.color === expected.color &&
        Number(attributes.ratio) === expected.ratio;
    });
  });
}

// Compact XFL uses the same round fixed-width stroke as solid ink and
// ordinary pad/sRGB paint. Validate color stops and matrix values below in
// parseLinearGradientPaint, including the held color after the last stop.
function isSimpleFixedWidthGradientStroke(solidStrokeXml: string, gradientBlock: string): boolean {
  const ink = xmlAttributes(solidStrokeXml.match(/<SolidStroke\b[^>]*>/u)?.[0]);
  if (!ink || !Number.isFinite(Number(ink.weight)) || Number(ink.weight) <= 0) return false;
  const normal = hasExactAttributeNames(ink, ['scaleMode', 'weight']) && ink.scaleMode === 'normal';
  const rounded = hasExactAttributeNames(ink, ['weight', 'caps', 'joints']) &&
    ink.caps === 'round' && ink.joints === 'round';
  if (!normal && !rounded) return false;
  if (!hasExactAttributeNames(xmlAttributes(gradientBlock.match(/<LinearGradient\b[^>]*>/u)?.[0]), [])) return false;
  const matrix = xmlAttributes(gradientBlock.match(/<Matrix\b[^>]*>/u)?.[0]);
  if (!hasExactAttributeNames(matrix, ['a', 'd', 'tx', 'ty']) &&
      !hasExactAttributeNames(matrix, ['a', 'b', 'c', 'd', 'tx', 'ty'])) return false;
  const stops = extractSelfClosingTags(gradientBlock, 'GradientEntry');
  const fullRangeTriple = stops.length === 3 && xmlAttributes(stops[0])?.ratio === '0' &&
    xmlAttributes(stops[2])?.ratio === '1';
  return (stops.length === 2 || fullRangeTriple) &&
    stops.every(tag => hasExactAttributeNames(xmlAttributes(tag), ['color', 'ratio']));
}

function hasExplicitSafeLinearStrokeSemantics(
  solidStrokeXml: string,
  gradientBlock: string,
): boolean {
  const strokeTag = solidStrokeXml.match(/<SolidStroke\b[^>]*>/u)?.[0];
  const strokeAttributes = xmlAttributes(strokeTag);
  if (!strokeAttributes || !hasExactAttributeNames(strokeAttributes, [
    'weight', 'caps', 'joints', 'scaleMode', 'pixelHinting',
  ]) && !hasExactAttributeNames(strokeAttributes, [
    'weight', 'caps', 'joints', 'scaleMode', 'pixelHinting', 'miterLimit',
  ])) return false;
  if (strokeAttributes.scaleMode !== 'normal' || strokeAttributes.caps !== 'round' ||
      strokeAttributes.joints !== 'round' || strokeAttributes.pixelHinting !== 'false') return false;
  const weight = Number(strokeAttributes.weight);
  if (!Number.isFinite(weight) || weight <= 0) return false;

  const gradientTag = gradientBlock.match(/<LinearGradient\b[^>]*>/u)?.[0];
  const gradientAttributes = xmlAttributes(gradientTag);
  if (!gradientAttributes || !hasExactAttributeNames(gradientAttributes, ['spreadMethod', 'interpolationMethod']) ||
      gradientAttributes.spreadMethod !== 'reflect' ||
      gradientAttributes.interpolationMethod !== 'rgb') return false;

  const matrixBlocks = extractBalancedBlocks(gradientBlock, 'matrix');
  const matrixTags = matrixBlocks.length === 1
    ? (matrixBlocks[0] as string).match(/<Matrix\b[^>]*\/?\s*>/gu) ?? []
    : [];
  if ((gradientBlock.match(/<matrix\b/gu) ?? []).length !== 1 || matrixTags.length !== 1) return false;
  if (!hasExactAttributeNames(xmlAttributes(matrixTags[0]), ['a', 'b', 'c', 'd', 'tx', 'ty'])) return false;

  const stopTags = extractSelfClosingTags(gradientBlock, 'GradientEntry');
  if (stopTags.length < 2) return false;
  return stopTags.every((tag) => hasExactAttributeNames(xmlAttributes(tag), ['color', 'alpha', 'ratio']));
}

function parseRadialGradientPaint(
  style: ParsedShapeStyle,
  shapeId: string,
  renderTargetId: string,
  frameIndex: number,
  styleKind: 'FillStyle' | 'StrokeStyle' = 'FillStyle',
): { readonly ok: true; readonly paint: ReconstructedFillPaint } | BuildSvgFailure {
  const fail = (code: BuildSvgFailure['code'], message: string): BuildSvgFailure => ({
    ok: false,
    code,
    message: 'Shape ' + shapeId + ' ' + styleKind + ' ' + style.index + ' ' + message,
  });
  const gradientBlocks = extractBalancedBlocks(style.sourceXml, 'RadialGradient');
  if (gradientBlocks.length !== 1) {
    return fail('RENDER_FAILED', 'has a malformed RadialGradient definition');
  }
  const gradientBlock = gradientBlocks[0] as string;
  const rawStopCount = (gradientBlock.match(/<GradientEntry\b/gu) ?? []).length;
  if (rawStopCount > MAX_GRADIENT_STOPS_PER_STYLE) {
    return fail('BUDGET_EXCEEDED', 'exceeds the per-style gradient-stop budget');
  }
  const stopTags = extractSelfClosingTags(gradientBlock, 'GradientEntry');
  if (stopTags.length !== rawStopCount) {
    return fail('RENDER_FAILED', 'has malformed or missing GradientEntry stops');
  }
  if (stopTags.length < 2) {
    return fail('RENDER_FAILED', 'has insufficient GradientEntry stops; at least two are required');
  }
  const stops: Array<{ readonly color: string; readonly alpha: number; readonly ratio: number }> = [];
  let previousRatio = -1;
  for (const stopTag of stopTags) {
    const color = attributeFromElement(stopTag, 'GradientEntry', 'color') ?? '#000000';
    const rawAlpha = attributeFromElement(stopTag, 'GradientEntry', 'alpha');
    const rawRatio = attributeFromElement(stopTag, 'GradientEntry', 'ratio');
    const alphaText = rawAlpha ?? '1';
    const ratioText = rawRatio ?? '0';
    const numericPattern = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/u;
    const alpha = numericPattern.test(alphaText) ? Number(alphaText) : Number.NaN;
    const ratio = numericPattern.test(ratioText) ? Number(ratioText) : Number.NaN;
    if (!/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/iu.test(color)) {
      return fail('RENDER_FAILED', 'has an invalid gradient stop color');
    }
    if (!Number.isFinite(alpha) || alpha < 0 || alpha > 1) {
      return fail('RENDER_FAILED', 'has an invalid gradient stop alpha');
    }
    if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1 || ratio < previousRatio) {
      return fail('RENDER_FAILED', 'has an invalid or out-of-order gradient stop ratio');
    }
    stops.push({ color, alpha, ratio });
    previousRatio = ratio;
  }

  const spreadMethod = attributeFromElement(gradientBlock, 'RadialGradient', 'spreadMethod') ?? 'pad';
  if (spreadMethod !== 'pad' && spreadMethod !== 'reflect' && spreadMethod !== 'repeat') {
    return fail('TARGET_UNSUPPORTED', 'uses unsupported spread method "' + spreadMethod + '"');
  }
  const interpolationMethod = attributeFromElement(gradientBlock, 'RadialGradient', 'interpolationMethod') ?? 'rgb';
  if (interpolationMethod !== 'rgb' && interpolationMethod !== 'linearRGB') {
    return fail('TARGET_UNSUPPORTED', 'uses unsupported interpolation method "' + interpolationMethod + '"');
  }

  const focalPointText = attributeFromElement(gradientBlock, 'RadialGradient', 'focalPointRatio') ?? '0';
  const numericPattern = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/u;
  const focalPointRatio = numericPattern.test(focalPointText) ? Number(focalPointText) : Number.NaN;
  if (!Number.isFinite(focalPointRatio) || focalPointRatio < -1 || focalPointRatio > 1) {
    return fail('RENDER_FAILED', 'has an invalid radial focalPointRatio');
  }

  const matrixWrapperCount = (gradientBlock.match(/<matrix\b/gu) ?? []).length;
  const matrixBlocks = extractBalancedBlocks(gradientBlock, 'matrix');
  const matrixTagCount = (gradientBlock.match(/<Matrix\b/gu) ?? []).length;
  if (matrixWrapperCount !== 1 || matrixBlocks.length !== 1 || matrixTagCount !== 1) {
    return fail('RENDER_FAILED', 'has a malformed or missing gradient matrix');
  }
  const matrixTags = (matrixBlocks[0] as string).match(/<Matrix\b[^>]*\/?\s*>/gu) ?? [];
  if (matrixTags.length !== 1) return fail('RENDER_FAILED', 'has a malformed gradient matrix');
  const matrixTag = matrixTags[0] as string;
  const values: Record<keyof Matrix2D, number> = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
  for (const key of Object.keys(values) as Array<keyof Matrix2D>) {
    const raw = attributeFromElement(matrixTag, 'Matrix', key);
    if (raw === null) continue;
    const value = numericPattern.test(raw) ? Number(raw) : Number.NaN;
    if (!Number.isFinite(value) || Math.abs(value) > 1_000_000) {
      return fail('RENDER_FAILED', 'has an invalid gradient matrix value');
    }
    values[key] = value;
  }
  const matrix: Matrix2D = { ...values };

  const gradientId = gradientName('radial', style, shapeId, renderTargetId, frameIndex);
  const firstColor = stops[0]?.color;
  if (!firstColor) return fail('RENDER_FAILED', 'has no usable gradient stop');
  const stopNodes = stops.map((stop) =>
    '<stop offset="' + String(stop.ratio) + '" stop-color="' + stop.color + '" stop-opacity="' + String(stop.alpha) + '"/>',
  ).join('');
  const interpolation = interpolationMethod === 'linearRGB' ? 'linearRGB' : 'sRGB';
  const focalOffset = focalPointRatio * RADIAL_GRADIENT_RADIUS;
  const definition = '<radialGradient id="' + gradientId +
    '" gradientUnits="userSpaceOnUse" cx="0" cy="0" r="' + RADIAL_GRADIENT_RADIUS +
    '" fx="' + String(focalOffset) + '" fy="0" spreadMethod="' + spreadMethod +
    '" color-interpolation="' + interpolation + '" gradientTransform="' +
    matrixToSvgTransform(matrix) + '">' + stopNodes + '</radialGradient>';
  return {
    ok: true,
    paint: {
      svgPaint: 'url(#' + gradientId + ')',
      firstColor,
      opacity: 1,
      gradientType: 'radial',
      gradientId,
      gradientDefinition: definition,
      gradientStopCount: stops.length,
      gradientMatrix: matrix,
    },
  };
}

function pointKey(point: Point2D): string {
  const part = (value: number): string => Object.is(value, -0) ? '0' : value.toString();
  return `${part(point.x)},${part(point.y)}`;
}

function reverseFillDrawCommand(command: FillDrawCommand, start: Point2D): FillDrawCommand {
  switch (command.type) {
    case 'L': return { type: 'L', x: start.x, y: start.y };
    case 'Q': return { type: 'Q', cx: command.cx, cy: command.cy, x: start.x, y: start.y };
    case 'C': return {
      type: 'C',
      c1x: command.c2x,
      c1y: command.c2y,
      c2x: command.c1x,
      c2y: command.c1y,
      x: start.x,
      y: start.y,
    };
  }
}

function commandStartAngle(segment: FillBoundarySegment): number {
  const { from, to, command } = segment;
  const vectors: readonly Point2D[] = command.type === 'Q'
    ? [{ x: command.cx - from.x, y: command.cy - from.y }, { x: to.x - from.x, y: to.y - from.y }]
    : command.type === 'C'
      ? [
          { x: command.c1x - from.x, y: command.c1y - from.y },
          { x: command.c2x - from.x, y: command.c2y - from.y },
          { x: to.x - from.x, y: to.y - from.y },
        ]
      : [{ x: to.x - from.x, y: to.y - from.y }];
  const vector = vectors.find((candidate) => candidate.x !== 0 || candidate.y !== 0);
  return vector ? Math.atan2(vector.y, vector.x) : Number.NaN;
}

function commandEndAngle(segment: FillBoundarySegment): number {
  const { from, to, command } = segment;
  const vectors: readonly Point2D[] = command.type === 'Q'
    ? [{ x: to.x - command.cx, y: to.y - command.cy }, { x: to.x - from.x, y: to.y - from.y }]
    : command.type === 'C'
      ? [
          { x: to.x - command.c2x, y: to.y - command.c2y },
          { x: to.x - command.c1x, y: to.y - command.c1y },
          { x: to.x - from.x, y: to.y - from.y },
        ]
      : [{ x: to.x - from.x, y: to.y - from.y }];
  const vector = vectors.find((candidate) => candidate.x !== 0 || candidate.y !== 0);
  return vector ? Math.atan2(vector.y, vector.x) : Number.NaN;
}

function nextFillBoundarySegment(
  incoming: FillBoundarySegment,
  candidates: readonly FillBoundarySegment[],
): FillBoundarySegment | null {
  if (candidates.length === 1) return candidates[0] ?? null;
  const endAngle = commandEndAngle(incoming);
  if (!Number.isFinite(endAngle)) return null;
  const reverseAngle = endAngle + Math.PI;
  const ranked = candidates.map((candidate) => {
    const angle = commandStartAngle(candidate);
    if (!Number.isFinite(angle)) return { candidate, delta: Number.NaN };
    let delta = reverseAngle - angle;
    while (delta <= 1e-9) delta += Math.PI * 2;
    while (delta > Math.PI * 2) delta -= Math.PI * 2;
    return { candidate, delta };
  }).sort((left, right) => left.delta - right.delta || left.candidate.order - right.candidate.order);
  const first = ranked[0];
  const second = ranked[1];
  if (!first || !Number.isFinite(first.delta) ||
      (second && Math.abs(first.delta - second.delta) <= 1e-9)) return null;
  return first.candidate;
}

function stitchFillBoundary(
  segments: readonly FillBoundarySegment[],
  shapeId: string,
  fillStyleIndex: number,
): { readonly ok: true; readonly commands: DecodedEdges['commands']; readonly contourCount: number } | BuildSvgFailure {
  const outgoing = new Map<string, FillBoundarySegment[]>();
  for (const segment of segments) {
    const key = pointKey(segment.from);
    const connected = outgoing.get(key) ?? [];
    connected.push(segment);
    outgoing.set(key, connected);
  }

  const commands: DecodedEdges['commands'] = [];
  const visited = new Set<number>();
  let contourCount = 0;
  for (const first of segments) {
    if (visited.has(first.order)) continue;
    const startKey = pointKey(first.from);
    const contour: FillBoundarySegment[] = [];
    let current: FillBoundarySegment | null = first;
    while (current && !visited.has(current.order)) {
      visited.add(current.order);
      contour.push(current);
      if (pointKey(current.to) === startKey) break;
      const nextCandidates = (outgoing.get(pointKey(current.to)) ?? [])
        .filter((candidate) => !visited.has(candidate.order));
      if (nextCandidates.length === 0) {
        return {
          ok: false,
          code: 'TARGET_UNSUPPORTED',
          message: `Shape ${shapeId} FillStyle ${fillStyleIndex} has an open fill boundary`,
        };
      }
      current = nextFillBoundarySegment(current, nextCandidates);
      if (!current) {
        return {
          ok: false,
          code: 'TARGET_UNSUPPORTED',
          message: `Shape ${shapeId} FillStyle ${fillStyleIndex} has ambiguous fill topology`,
        };
      }
    }
    if (pointKey(contour[contour.length - 1]?.to ?? first.from) !== startKey) {
      return {
        ok: false,
        code: 'TARGET_UNSUPPORTED',
        message: `Shape ${shapeId} FillStyle ${fillStyleIndex} has an open fill boundary`,
      };
    }
    commands.push({ type: 'M', x: first.from.x, y: first.from.y });
    for (const segment of contour) commands.push(segment.command);
    commands.push({ type: 'Z' });
    contourCount += 1;
  }
  return { ok: true, commands, contourCount };
}

function reconstructFills(
  representation: StyleAwareShapeRepresentation,
  shapeId: string,
  renderTargetId: string,
  frameIndex: number,
): { readonly ok: true; readonly result: ReconstructedFills } | BuildSvgFailure {
  const cache = currentShapes()?.fills;
  const ready = cache?.get(representation);
  if (ready) {
    // The stitched contours and stops are local. Each placement still owns
    // its gradient references, including when a different symbol shares XML.
    if (!ready.fills.some(({ paint }) => 'gradientId' in paint && paint.gradientId)) {
      return { ok: true, result: ready };
    }
    const fills = ready.fills.map(fill => {
      const { paint } = fill;
      if ('bitmapPath' in paint || !paint.gradientType || !paint.gradientId || !paint.gradientDefinition) return fill;
      const gradientId = gradientName(paint.gradientType, fill.style, shapeId, renderTargetId, frameIndex);
      const gradientDefinition = paint.gradientDefinition.replace(paint.gradientId, gradientId);
      return { ...fill, paint: { ...paint, gradientId, gradientDefinition, svgPaint: `url(#${gradientId})` } };
    });
    return { ok: true, result: { ...ready, fills } };
  }
  const stylesByIndex = new Map(representation.fillStyles.map((style) => [style.index, style]));
  const boundaryByStyle = new Map<number, FillBoundarySegment[]>();
  const resolvedStyles = new Map<number, ReconstructedFillPaint | BitmapFillPaint>();
  let segmentCount = 0;
  let nextOrder = 0;
  let currentEdgeIndex = -1;
  let current: Point2D | null = null;
  let subpathStart: Point2D | null = null;

  const addBoundary = (
    fillStyleIndex: number,
    from: Point2D,
    to: Point2D,
    command: FillDrawCommand,
    reverse: boolean,
  ): BuildSvgFailure | null => {
    let paint = resolvedStyles.get(fillStyleIndex);
    if (!paint) {
      const style = stylesByIndex.get(fillStyleIndex);
      if (!style) {
        return {
          ok: false,
          code: 'RENDER_FAILED',
          message: `Shape ${shapeId} references missing FillStyle ${fillStyleIndex}`,
        };
      }
      if (style.type === 'linear') {
        const parsed = parseLinearGradientPaint(style, shapeId, renderTargetId, frameIndex);
        if (!parsed.ok) return parsed;
        paint = parsed.paint;
      } else if (style.type === 'radial') {
        const parsed = parseRadialGradientPaint(style, shapeId, renderTargetId, frameIndex);
        if (!parsed.ok) return parsed;
        paint = parsed.paint;
      } else if (style.type === 'bitmap') {
        const parsed = parseBitmapFillPaint(style, shapeId);
        if (!parsed.ok) return parsed;
        paint = parsed.paint;
      } else if (style.type === 'solid') {
        if (!style.color || !/^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/iu.test(style.color)) {
          return {
            ok: false,
            code: 'RENDER_FAILED',
            message: `Shape ${shapeId} FillStyle ${fillStyleIndex} has an invalid solid color`,
          };
        }
        const solidColorTag = style.sourceXml.match(/<SolidColor\b[^>]*>/u)?.[0];
        const rawAlpha = solidColorTag?.match(/\balpha="([^"]*)"/u)?.[1] ?? null;
        const parsedAlpha = rawAlpha === null ? 1 : Number(rawAlpha);
        if (!Number.isFinite(parsedAlpha)) {
          return {
            ok: false,
            code: 'RENDER_FAILED',
            message: `Shape ${shapeId} FillStyle ${fillStyleIndex} has an invalid alpha`,
          };
        }
        paint = {
          svgPaint: style.color,
          firstColor: style.color,
          opacity: Math.max(0, Math.min(1, parsedAlpha)),
          gradientType: null,
          gradientId: null,
          gradientDefinition: null,
          gradientStopCount: 0,
        };
      } else {
        return {
          ok: false,
          code: 'TARGET_UNSUPPORTED',
          message: `Shape ${shapeId} FillStyle ${fillStyleIndex} uses unsupported ${style.type} fill; P2-C05 supports solid, linear, and radial fills`,
        };
      }
      resolvedStyles.set(fillStyleIndex, paint);
    }

    if (segmentCount >= MAX_FILL_BOUNDARY_SEGMENTS_PER_SHAPE) {
      return {
        ok: false,
        code: 'BUDGET_EXCEEDED',
        message: `Shape ${shapeId} fill-boundary segment budget exceeded`,
      };
    }
    const styleSegments = boundaryByStyle.get(fillStyleIndex) ?? [];
    const orientedFrom = reverse ? to : from;
    const orientedTo = reverse ? from : to;
    const orientedCommand = reverse ? reverseFillDrawCommand(command, from) : command;
    styleSegments.push({ from: orientedFrom, to: orientedTo, command: orientedCommand, order: nextOrder });
    boundaryByStyle.set(fillStyleIndex, styleSegments);
    segmentCount += 1;
    nextOrder += 1;
    return null;
  };

  for (const run of representation.styleRuns) {
    if (run.edgeIndex !== currentEdgeIndex) {
      currentEdgeIndex = run.edgeIndex;
      current = null;
      subpathStart = null;
    }
    for (const command of run.commands) {
      if (command.type === 'M') {
        current = { x: command.x, y: command.y };
        subpathStart = current;
        continue;
      }
      if (command.type === 'Z') {
        if (current && subpathStart && pointKey(current) !== pointKey(subpathStart)) {
          if (run.fillStyle0 !== run.fillStyle1) {
            if (run.fillStyle1 !== null) {
              const failure = addBoundary(
                run.fillStyle1,
                current,
                subpathStart,
                { type: 'L', x: subpathStart.x, y: subpathStart.y },
                false,
              );
              if (failure) return failure;
            }
            if (run.fillStyle0 !== null) {
              const failure = addBoundary(
                run.fillStyle0,
                current,
                subpathStart,
                { type: 'L', x: subpathStart.x, y: subpathStart.y },
                true,
              );
              if (failure) return failure;
            }
          }
        }
        current = subpathStart;
        continue;
      }

      const end = { x: command.x, y: command.y };
      if (!current) {
        if (run.fillStyle0 !== null || run.fillStyle1 !== null) {
          return {
            ok: false,
            code: 'TARGET_UNSUPPORTED',
            message: `Shape ${shapeId} has a styled fill edge without a start point`,
          };
        }
        current = end;
        continue;
      }
      if (!Number.isFinite(end.x) || !Number.isFinite(end.y)) {
        return {
          ok: false,
          code: 'RENDER_FAILED',
          message: `Shape ${shapeId} has a non-finite fill edge endpoint`,
        };
      }
      if (run.fillStyle0 !== run.fillStyle1) {
        if (run.fillStyle1 !== null) {
          const failure = addBoundary(run.fillStyle1, current, end, command, false);
          if (failure) return failure;
        }
        if (run.fillStyle0 !== null) {
          const failure = addBoundary(run.fillStyle0, current, end, command, true);
          if (failure) return failure;
        }
      }
      current = end;
    }
  }

  const fills: ReconstructedFill[] = [];
  let contourCount = 0;
  for (const style of representation.fillStyles) {
    const segments = boundaryByStyle.get(style.index);
    if (!segments || segments.length === 0) continue;
    const stitched = stitchFillBoundary(segments, shapeId, style.index);
    if (!stitched.ok) return stitched;
    const paint = resolvedStyles.get(style.index);
    if (!paint) {
      return {
        ok: false,
        code: 'RENDER_FAILED',
        message: `Shape ${shapeId} FillStyle ${style.index} was not resolved`,
      };
    }
    fills.push({
      style,
      paint,
      commands: stitched.commands,
      pathD: commandsToSvgPath(stitched.commands),
      contourCount: stitched.contourCount,
      boundarySegmentCount: segments.length,
    });
    contourCount += stitched.contourCount;
  }
  const result = { fills, contourCount, boundarySegmentCount: segmentCount };
  cache?.set(representation, result);
  return { ok: true, result };
}

/**
 * Extracts the same bounded filled contours used by the formal SVG builder so
 * persisted Structured Graphic masks do not need a second XFL shape parser.
 */
/**
 * Extracts bounded filled vector contours in shape-local coordinates for ordinary
 * imported shapes so positive RGBA alphaOffset can restore 0-alpha geometry without
 * tinting empty scratch/filter margins or interior holes (E-F09).
 */
export function extractFlaGraphicShapeCoverage(input: {
  readonly shapeBlock: string;
  readonly shapeId: string;
  readonly renderTargetId: string;
  readonly frameIndex: number;
}): readonly { pathD: string; zeroAlphaColor: string | null }[] | undefined {
  try {
    const representation = buildStyleAwareShapeRepresentation(
      parseShapeAt(input.shapeBlock),
      input.shapeId,
    );
    if (!representation.ok) return undefined;
    const reconstructed = reconstructFills(
      representation.representation,
      input.shapeId,
      input.renderTargetId,
      input.frameIndex,
    );
    if (!reconstructed.ok || reconstructed.result.fills.length === 0 || reconstructed.result.fills.length > 256) {
      return undefined;
    }
    const coverage = reconstructed.result.fills.map(({ pathD, style, paint }) => ({
      pathD,
      zeroAlphaColor: style.type === 'solid' && 'opacity' in paint && paint.opacity === 0
        ? paint.firstColor
        : null,
    }));
    const totalLength = coverage.reduce((total, { pathD }) => total + pathD.length, 0);
    return totalLength > 512 * 1024 || coverage.some(({ pathD }) => pathD.length === 0)
      ? undefined
      : coverage;
  } catch {
    return undefined;
  }
}

export function extractFlaGraphicMaskPathData(input: {
  readonly shapeBlock: string;
  readonly shapeId: string;
  readonly renderTargetId: string;
  readonly frameIndex: number;
}): readonly string[] | undefined {
  try {
    const representation = buildStyleAwareShapeRepresentation(
      parseShapeAt(input.shapeBlock),
      input.shapeId,
    );
    if (!representation.ok) return undefined;
    const reconstructed = reconstructFills(
      representation.representation,
      input.shapeId,
      input.renderTargetId,
      input.frameIndex,
    );
    if (!reconstructed.ok || reconstructed.result.fills.length > 256 ||
        reconstructed.result.fills.some(({ paint }) => 'bitmapPath' in paint)) {
      return undefined;
    }
    const pathData = reconstructed.result.fills.map((fill) => fill.pathD);
    const totalLength = pathData.reduce((total, path) => total + path.length, 0);
    return totalLength > 512 * 1024 || pathData.some((path) => path.length === 0)
      ? undefined
      : pathData;
  } catch {
    return undefined;
  }
}

type StrokeCap = 'butt' | 'round' | 'square';
type StrokeJoin = 'miter' | 'round' | 'bevel';
type StrokeScaleMode = 'normal' | 'horizontal';
type StrokeDrawCommand = Extract<DecodedEdges['commands'][number], { type: 'L' | 'Q' | 'C' }>;

interface ParsedSolidStrokeStyle {
  readonly dash?: readonly [number, number];
  readonly color: string;
  readonly opacity: number;
  readonly gradientPaint: ReconstructedFillPaint | null;
  readonly width: number;
  readonly cap: StrokeCap;
  readonly join: StrokeJoin;
  readonly miterLimit: number;
  readonly scaleMode: StrokeScaleMode;
  readonly variableWidthMarkers?: readonly VariableWidthMarker[];
}

interface StrokeBoundarySegment {
  readonly from: Point2D;
  readonly to: Point2D;
  readonly command: StrokeDrawCommand;
  readonly order: number;
  readonly edgeIndex: number;
  readonly sourceSubpathId: number;
  readonly closesSourceSubpath: boolean;
}

interface ReconstructedStrokePath {
  readonly commands: DecodedEdges['commands'];
  readonly pathD: string;
  readonly segmentCount: number;
  readonly filledOutline?: boolean;
}

interface ReconstructedSolidStroke {
  readonly style: ParsedShapeStyle;
  readonly rendererStyle: ParsedSolidStrokeStyle;
  readonly paths: readonly ReconstructedStrokePath[];
  readonly segmentCount: number;
}

const MAX_VARIABLE_WIDTH_MARKERS = 256;
const MAX_VARIABLE_WIDTH_MULTIPLIER = 100;

function parseVariablePointWidthMarkers(
  solidStrokeXml: string,
  shapeId: string,
  styleIndex: number,
):
  | { readonly ok: true; readonly markers: readonly VariableWidthMarker[] | null; readonly block: string | null }
  | BuildSvgFailure {
  const directChildren = getFlaXflDirectChildren(solidStrokeXml, 'SolidStroke');
  const vpBlocks = directChildren.filter((child) => child.name === 'VariablePointWidth');
  if (vpBlocks.length === 0) {
    if (/<VariablePointWidth\b/u.test(solidStrokeXml)) {
      return {
        ok: false,
        code: 'RENDER_FAILED',
        message: `Shape ${shapeId} StrokeStyle ${styleIndex} has a malformed VariablePointWidth block`,
      };
    }
    return { ok: true, markers: null, block: null };
  }
  if (vpBlocks.length !== 1) {
    return {
      ok: false,
      code: 'RENDER_FAILED',
      message: `Shape ${shapeId} StrokeStyle ${styleIndex} has multiple VariablePointWidth blocks`,
    };
  }
  const vpBlock = vpBlocks[0]!;
  const block = vpBlock.xml;
  const children = getFlaXflDirectChildren(block, 'VariablePointWidth');
  for (const child of children) {
    if (child.name !== 'WidthMarker') {
      return {
        ok: false,
        code: 'TARGET_UNSUPPORTED',
        message: `Shape ${shapeId} StrokeStyle ${styleIndex} has unsupported child <${child.name}> inside VariablePointWidth`,
      };
    }
  }
  if (children.length === 0) {
    return { ok: true, markers: null, block };
  }
  if (children.length > MAX_VARIABLE_WIDTH_MARKERS) {
    return {
      ok: false,
      code: 'BUDGET_EXCEEDED',
      message: `Shape ${shapeId} StrokeStyle ${styleIndex} exceeds VariablePointWidth marker budget`,
    };
  }
  const parsed: Array<VariableWidthMarker & { readonly index: number }> = [];
  for (let i = 0; i < children.length; i += 1) {
    const attrs = children[i]!.attributes;
    const position = attrs.position === undefined ? 0 : Number(attrs.position);
    const left = attrs.left === undefined ? 0 : Number(attrs.left);
    const right = attrs.right === undefined ? 0 : Number(attrs.right);
    if (
      !Number.isFinite(position) || position < 0 || position > 1 ||
      !Number.isFinite(left) || left < 0 || left > MAX_VARIABLE_WIDTH_MULTIPLIER ||
      !Number.isFinite(right) || right < 0 || right > MAX_VARIABLE_WIDTH_MULTIPLIER
    ) {
      return {
        ok: false,
        code: 'RENDER_FAILED',
        message: `Shape ${shapeId} StrokeStyle ${styleIndex} has out-of-range WidthMarker values`,
      };
    }
    const rawType = attrs.type;
    if (rawType !== undefined && rawType !== 'corner' && rawType !== 'normal') {
      return {
        ok: false,
        code: 'TARGET_UNSUPPORTED',
        message: `Shape ${shapeId} StrokeStyle ${styleIndex} has unsupported WidthMarker type "${rawType}"`,
      };
    }
    parsed.push({ position, left, right, corner: rawType === 'corner', index: i });
  }
  parsed.sort((a, b) => (a.position !== b.position ? a.position - b.position : a.index - b.index));
  return {
    ok: true,
    markers: parsed.map(({ position, left, right, corner }) => ({ position, left, right, corner })),
    block,
  };
}

function parseSolidStrokeStyle(
  style: ParsedShapeStyle,
  shapeId: string,
  renderTargetId: string,
  frameIndex: number,
): { readonly ok: true; readonly result: ParsedSolidStrokeStyle } | BuildSvgFailure {
  const unsupported = (detail: string): BuildSvgFailure => ({
    ok: false,
    code: 'TARGET_UNSUPPORTED',
    message: `Shape ${shapeId} StrokeStyle ${style.index} has unsupported ${detail}; P2-C03 supports normal and horizontal SolidStroke semantics only, P2-C06 adds validated normal radial-gradient paint, and P2-C07 adds evidence-bounded fixed-width linear-gradient paint`,
  });
  const malformed = (detail: string): BuildSvgFailure => ({
    ok: false,
    code: 'RENDER_FAILED',
    message: `Shape ${shapeId} StrokeStyle ${style.index} has a malformed ${detail}`,
  });
  const dashed = extractBalancedBlocks(style.sourceXml, 'DashedStroke');
  const solid = extractBalancedBlocks(style.sourceXml, 'SolidStroke');
  if (solid.length + dashed.length !== 1) return unsupported('stroke construct');
  const strokeTag = dashed.length ? 'DashedStroke' : 'SolidStroke';
  const solidStrokeXml = (dashed[0] ?? solid[0])!;
  let dash: [number, number] | undefined;
  if (dashed.length) {
    // XFL uses local pixels for both lengths. Leave scaling to the path's SVG transform.
    dash = [Number(attributeFromElement(solidStrokeXml, strokeTag, 'dash1') ?? 6),
      Number(attributeFromElement(solidStrokeXml, strokeTag, 'dash2') ?? 6)];
    if (!dash.every(value => Number.isFinite(value) && value > 0)) return malformed('dash length or gap');
    if (style.type !== 'solid') return unsupported('dashed gradient stroke');
  }
  const variableWidth = parseVariablePointWidthMarkers(solidStrokeXml, shapeId, style.index);
  if (!variableWidth.ok) return variableWidth;
  const fillBlocks = extractBalancedBlocks(solidStrokeXml, 'fill');
  if (fillBlocks.length !== 1) return malformed('SolidStroke fill');
  const fillBlock = fillBlocks[0] as string;
  const paintTags = fillBlock.match(/<(?:SolidColor|LinearGradient|RadialGradient|BitmapFill|ClippedBitmapFill)\b/gu) ?? [];
  let color: string;
  let opacity: number;
  let gradientPaint: ReconstructedFillPaint | null = null;
  if (style.type === 'radial') {
    if (paintTags.length !== 1 || !/^<RadialGradient\b/u.test(paintTags[0] ?? '')) {
      return malformed('single radial-gradient stroke fill');
    }
    const parsedPaint = parseRadialGradientPaint(style, shapeId, renderTargetId, frameIndex, 'StrokeStyle');
    if (!parsedPaint.ok) return parsedPaint;
    gradientPaint = parsedPaint.paint;
    color = parsedPaint.paint.firstColor;
    opacity = parsedPaint.paint.opacity;
  } else if (style.type === 'linear') {
    if (paintTags.length !== 1 || !/^<LinearGradient\b/u.test(paintTags[0] ?? '')) {
      return malformed('single linear-gradient stroke fill');
    }
    const gradientBlock = extractBalancedBlocks(style.sourceXml, 'LinearGradient')[0];
    if (!gradientBlock) return unsupported('linear-gradient stroke paint structure');
    const matchesEvidence = matchesEvidenceBoundLinearStroke(style, solidStrokeXml);
    const supportedPaint = hasExplicitSafeLinearStrokeSemantics(solidStrokeXml, gradientBlock) ||
      (!variableWidth.block && isSimpleFixedWidthGradientStroke(solidStrokeXml, gradientBlock));
    const closedStructure = hasClosedLinearStrokeStructure(
      style,
      solidStrokeXml,
      fillBlock,
      gradientBlock,
      variableWidth.block,
    );
    const matrixBlocks = extractBalancedBlocks(gradientBlock, 'matrix');
    const matrixTags = matrixBlocks.length === 1
      ? (matrixBlocks[0] as string).match(/<Matrix\b[^>]*\/?\s*>/gu) ?? []
      : [];
    const rawStopCount = (gradientBlock.match(/<GradientEntry\b/gu) ?? []).length;
    const stopTags = extractSelfClosingTags(gradientBlock, 'GradientEntry');
    const hasCompletePaintStructure = (gradientBlock.match(/<matrix\b/gu) ?? []).length === 1 &&
      matrixBlocks.length === 1 && matrixTags.length === 1 &&
      rawStopCount >= 2 && stopTags.length === rawStopCount;
    if (!closedStructure || (!matchesEvidence && !supportedPaint)) {
      if (hasCompletePaintStructure) {
        const validation = parseLinearGradientPaint(
          style, shapeId, renderTargetId, frameIndex, 'StrokeStyle',
        );
        if (!validation.ok) return validation;
      }
      return unsupported('linear-gradient SolidStroke semantics with unproven defaults or paint properties');
    }
    const parsedPaint = parseLinearGradientPaint(style, shapeId, renderTargetId, frameIndex, 'StrokeStyle');
    if (!parsedPaint.ok) return parsedPaint;
    gradientPaint = parsedPaint.paint;
    color = parsedPaint.paint.firstColor;
    opacity = parsedPaint.paint.opacity;
  } else if (style.type === 'solid') {
    if (paintTags.length !== 1 || !/^<SolidColor\b/u.test(paintTags[0] ?? '')) {
      return malformed('single solid-color stroke fill');
    }
    const solidColorTag = fillBlock.match(/<SolidColor\b[^>]*>/u)?.[0];
    if (!solidColorTag) return malformed('SolidColor stroke paint');
    const rawColor = solidColorTag.match(/\bcolor="([^"]*)"/u)?.[1] ?? null;
    color = rawColor === null ? '#000000' : rawColor;
    if (!color || !/^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/iu.test(color)) {
      return {
        ok: false,
        code: 'RENDER_FAILED',
        message: `Shape ${shapeId} StrokeStyle ${style.index} has an invalid solid color`,
      };
    }
    const rawAlpha = solidColorTag.match(/\balpha="([^"]*)"/u)?.[1] ?? null;
    opacity = rawAlpha === null ? 1 : Number(rawAlpha);
    if (!Number.isFinite(opacity) || opacity < 0 || opacity > 1) {
      return {
        ok: false,
        code: 'RENDER_FAILED',
        message: `Shape ${shapeId} StrokeStyle ${style.index} has an invalid alpha`,
      };
    }
  } else {
    return unsupported(`${style.type} stroke fill`);
  }

  const rawWidth = attributeFromElement(solidStrokeXml, strokeTag, 'weight');
  const width = rawWidth === null ? 1 : Number(rawWidth);
  if (!Number.isFinite(width) || width < 0) {
    return {
      ok: false,
      code: 'RENDER_FAILED',
      message: `Shape ${shapeId} StrokeStyle ${style.index} has an invalid weight`,
    };
  }
  if (width === 0) return unsupported('zero-weight hairline stroke');

  const rawCap = attributeFromElement(solidStrokeXml, strokeTag, 'caps') ?? 'round';
  const cap: StrokeCap | null = rawCap === 'none' || rawCap === 'butt' ? 'butt' :
    rawCap === 'round' ? 'round' : rawCap === 'square' ? 'square' : null;
  if (!cap) return unsupported(`cap value "${rawCap}"`);

  const rawJoin = attributeFromElement(solidStrokeXml, strokeTag, 'joints') ?? 'round';
  const join: StrokeJoin | null = rawJoin === 'miter' ? 'miter' :
    rawJoin === 'round' ? 'round' : rawJoin === 'bevel' ? 'bevel' : null;
  if (!join) return unsupported(`join value "${rawJoin}"`);

  const rawMiterLimit = attributeFromElement(solidStrokeXml, strokeTag, 'miterLimit');
  const miterLimit = rawMiterLimit === null ? 3 : Number(rawMiterLimit);
  if (!Number.isFinite(miterLimit) || miterLimit < 1) {
    return {
      ok: false,
      code: 'RENDER_FAILED',
      message: `Shape ${shapeId} StrokeStyle ${style.index} has an invalid miter limit`,
    };
  }

  const scaleMode = attributeFromElement(solidStrokeXml, strokeTag, 'scaleMode') ?? 'normal';
  if (scaleMode !== 'normal' && scaleMode !== 'horizontal') return unsupported(`scaleMode "${scaleMode}"`);
  if (dash && (scaleMode !== 'normal' || variableWidth.markers)) return unsupported('scaled or variable-width dash');
  if (gradientPaint && scaleMode !== 'normal') return unsupported(`gradient scaleMode "${scaleMode}"`);
  if (variableWidth.markers && scaleMode !== 'normal') {
    return unsupported(`variable-width stroke scaleMode "${scaleMode}"`);
  }
  const pixelHinting = attributeFromElement(solidStrokeXml, strokeTag, 'pixelHinting');
  if (pixelHinting !== null && pixelHinting !== 'true' && pixelHinting !== 'false') {
    return {
      ok: false,
      code: 'RENDER_FAILED',
      message: `Shape ${shapeId} StrokeStyle ${style.index} has an invalid pixelHinting value`,
    };
  }
  if (pixelHinting === 'true') return unsupported('pixelHinting');

  return {
    ok: true,
    result: {
      color,
      opacity,
      gradientPaint,
      width,
      cap,
      join,
      miterLimit,
      scaleMode,
      ...(dash ? { dash } : {}),
      ...(variableWidth.markers ? { variableWidthMarkers: variableWidth.markers } : {}),
    },
  };
}

function stitchSolidStrokeSegments(
  segments: readonly StrokeBoundarySegment[],
  closedSourceSubpaths: ReadonlySet<number>,
  shapeId: string,
  strokeStyleIndex: number,
): { readonly ok: true; readonly paths: readonly ReconstructedStrokePath[] } | BuildSvgFailure {
  const incidentByPoint = new Map<string, number[]>();
  const degreeByPoint = new Map<string, number>();
  const pointByKey = new Map<string, Point2D>();
  const addIncident = (key: string, segmentIndex: number, point: Point2D): void => {
    const incident = incidentByPoint.get(key) ?? [];
    incident.push(segmentIndex);
    incidentByPoint.set(key, incident);
    pointByKey.set(key, point);
  };
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (!segment) continue;
    const fromKey = pointKey(segment.from);
    const toKey = pointKey(segment.to);
    addIncident(fromKey, index, segment.from);
    degreeByPoint.set(fromKey, (degreeByPoint.get(fromKey) ?? 0) + 1);
    if (toKey !== fromKey) addIncident(toKey, index, segment.to);
    degreeByPoint.set(toKey, (degreeByPoint.get(toKey) ?? 0) + 1);
  }

  const visited = new Set<number>();
  const paths: ReconstructedStrokePath[] = [];
  for (let seedIndex = 0; seedIndex < segments.length; seedIndex += 1) {
    if (visited.has(seedIndex)) continue;
    const componentSegments = new Set<number>();
    const componentPoints = new Set<string>();
    const pending = [seedIndex];
    while (pending.length > 0) {
      const currentIndex = pending.pop();
      if (currentIndex === undefined || componentSegments.has(currentIndex)) continue;
      const segment = segments[currentIndex];
      if (!segment) continue;
      componentSegments.add(currentIndex);
      for (const key of [pointKey(segment.from), pointKey(segment.to)]) {
        componentPoints.add(key);
        for (const neighbor of incidentByPoint.get(key) ?? []) {
          if (!componentSegments.has(neighbor)) pending.push(neighbor);
        }
      }
    }
    const branched = [...componentPoints].some((key) => (degreeByPoint.get(key) ?? 0) > 2);
    if (branched) {
      const subpathSegments = new Map<number, StrokeBoundarySegment[]>();
      const authoredSegments = [...componentSegments]
        .map((index) => segments[index])
        .filter((segment): segment is StrokeBoundarySegment => segment !== undefined)
        .sort((left, right) => left.order - right.order);
      for (const segment of authoredSegments) {
        const subpath = subpathSegments.get(segment.sourceSubpathId) ?? [];
        subpath.push(segment);
        subpathSegments.set(segment.sourceSubpathId, subpath);
      }
      for (const [sourceSubpathId, sourceSegments] of subpathSegments) {
        const first = sourceSegments[0];
        if (!first) continue;
        const commands: DecodedEdges['commands'] = [{ type: 'M', x: first.from.x, y: first.from.y }];
        for (const segment of sourceSegments) {
          if (!segment.closesSourceSubpath) commands.push(segment.command);
        }
        if (closedSourceSubpaths.has(sourceSubpathId)) commands.push({ type: 'Z' });
        paths.push({
          commands,
          pathD: commandsToSvgPath(commands),
          segmentCount: sourceSegments.length,
        });
      }
      for (const index of componentSegments) visited.add(index);
      continue;
    }
    const endpoints = [...componentPoints]
      .filter((key) => degreeByPoint.get(key) === 1)
      .sort((left, right) => {
        const leftOrder = Math.min(...(incidentByPoint.get(left) ?? []).map((index) => segments[index]?.order ?? Infinity));
        const rightOrder = Math.min(...(incidentByPoint.get(right) ?? []).map((index) => segments[index]?.order ?? Infinity));
        return leftOrder - rightOrder;
      });
    if (endpoints.length !== 0 && endpoints.length !== 2) {
      return {
        ok: false,
        code: 'TARGET_UNSUPPORTED',
        message: `Shape ${shapeId} StrokeStyle ${strokeStyleIndex} has ambiguous stroke endpoints`,
      };
    }

    const firstSegmentIndex = endpoints.length === 2
      ? (incidentByPoint.get(endpoints[0] ?? '') ?? [])[0]
      : [...componentSegments].reduce((first, index) =>
          (segments[index]?.order ?? Infinity) < (segments[first]?.order ?? Infinity) ? index : first,
        seedIndex);
    const firstSegment = firstSegmentIndex === undefined ? undefined : segments[firstSegmentIndex];
    const startKey = endpoints[0] ?? (firstSegment ? pointKey(firstSegment.from) : '');
    const startPoint = pointByKey.get(startKey);
    if (!firstSegment || !startPoint) {
      return {
        ok: false,
        code: 'TARGET_UNSUPPORTED',
        message: `Shape ${shapeId} StrokeStyle ${strokeStyleIndex} has incomplete stroke topology`,
      };
    }

    const commands: DecodedEdges['commands'] = [{ type: 'M', x: startPoint.x, y: startPoint.y }];
    const pathSegmentIds = new Set<number>();
    let currentKey = startKey;
    let currentIndex = firstSegmentIndex as number;
    let closed = false;
    while (true) {
      const segment = segments[currentIndex];
      if (!segment || pathSegmentIds.has(currentIndex)) {
        return {
          ok: false,
          code: 'TARGET_UNSUPPORTED',
          message: `Shape ${shapeId} StrokeStyle ${strokeStyleIndex} has ambiguous stroke traversal`,
        };
      }
      const fromKey = pointKey(segment.from);
      const toKey = pointKey(segment.to);
      const forward = fromKey === currentKey;
      if (!forward && toKey !== currentKey) {
        return {
          ok: false,
          code: 'TARGET_UNSUPPORTED',
          message: `Shape ${shapeId} StrokeStyle ${strokeStyleIndex} has disconnected stroke segments`,
        };
      }
      commands.push(forward ? segment.command : reverseFillDrawCommand(segment.command, segment.from));
      pathSegmentIds.add(currentIndex);
      visited.add(currentIndex);
      currentKey = forward ? toKey : fromKey;
      if (currentKey === startKey) {
        closed = true;
        break;
      }
      const available = (incidentByPoint.get(currentKey) ?? [])
        .filter((neighbor) => neighbor !== currentIndex && !pathSegmentIds.has(neighbor));
      if (available.length === 0) break;
      if (available.length !== 1) {
        return {
          ok: false,
          code: 'TARGET_UNSUPPORTED',
          message: `Shape ${shapeId} StrokeStyle ${strokeStyleIndex} has ambiguous stroke joins`,
        };
      }
      currentIndex = available[0] as number;
    }
    if (pathSegmentIds.size !== componentSegments.size) {
      return {
        ok: false,
        code: 'TARGET_UNSUPPORTED',
        message: `Shape ${shapeId} StrokeStyle ${strokeStyleIndex} has disconnected stroke traversal`,
      };
    }
    if (closed) commands.push({ type: 'Z' });
    paths.push({
      commands,
      pathD: commandsToSvgPath(commands),
      segmentCount: pathSegmentIds.size,
    });
  }
  return { ok: true, paths };
}

function buildVariableWidthStrokePaths(
  segments: readonly StrokeBoundarySegment[],
  closedSourceSubpaths: ReadonlySet<number>,
  style: ParsedSolidStrokeStyle,
  remainingCommandBudget: { remaining: number },
): { readonly ok: true; readonly paths: readonly ReconstructedStrokePath[] } | BuildSvgFailure {
  const markers = style.variableWidthMarkers!;
  // Group directed segments in exact authored order within each original <Edge>,
  // splitting whenever a segment starts a new Edge, a new sourceSubpath, or
  // disconnects from the previous segment's endpoint.
  const subpaths: Array<{ readonly subpathId: number; readonly segments: StrokeBoundarySegment[] }> = [];
  for (const seg of segments) {
    const prev = subpaths[subpaths.length - 1];
    const prevSeg = prev?.segments[prev.segments.length - 1];
    if (
      prev &&
      prevSeg &&
      prevSeg.edgeIndex === seg.edgeIndex &&
      prev.subpathId === seg.sourceSubpathId &&
      pointKey(prevSeg.to) === pointKey(seg.from)
    ) {
      prev.segments.push(seg);
    } else {
      subpaths.push({ subpathId: seg.sourceSubpathId, segments: [seg] });
    }
  }

  const paths: ReconstructedStrokePath[] = [];
  for (const subpath of subpaths) {
    const first = subpath.segments[0]!;
    const last = subpath.segments[subpath.segments.length - 1]!;
    const closed =
      closedSourceSubpaths.has(subpath.subpathId) ||
      (subpath.segments.length >= 2 && pointKey(first.from) === pointKey(last.to));
    const outline = buildVariableWidthStrokeOutline(subpath.segments, {
      weight: style.width,
      markers,
      cap: style.cap,
      join: style.join,
      miterLimit: style.miterLimit,
      closed,
      maxOutlineCommands: remainingCommandBudget.remaining,
    });
    if (!outline.ok) return outline;
    if (outline.pathD) {
      if (outline.commands.length > remainingCommandBudget.remaining) {
        return {
          ok: false,
          code: 'BUDGET_EXCEEDED',
          message: 'Composition path-command budget exceeded during variable-width stroke expansion',
        };
      }
      remainingCommandBudget.remaining -= outline.commands.length;
      paths.push({
        commands: [...outline.commands],
        pathD: outline.pathD,
        segmentCount: subpath.segments.length,
        filledOutline: true,
      });
    }
  }
  return { ok: true, paths };
}

function reconstructSolidStrokes(
  representation: StyleAwareShapeRepresentation,
  shapeId: string,
  renderTargetId: string,
  frameIndex: number,
  remainingCommandBudget: { remaining: number },
): { readonly ok: true; readonly result: readonly ReconstructedSolidStroke[] } | BuildSvgFailure {
  const batch = currentShapes();
  const ready = batch?.strokes.get(representation);
  const budget = remainingCommandBudget.remaining;
  if (ready && (ready.budget === undefined || ready.budget === budget)) {
    remainingCommandBudget.remaining -= ready.outlineCommands;
    return { ok: true, result: ready.strokes };
  }
  const boundaryByStyle = new Map<number, StrokeBoundarySegment[]>();
  let currentEdgeIndex = -1;
  let current: Point2D | null = null;
  let subpathStart: Point2D | null = null;
  let segmentCount = 0;
  let nextOrder = 0;
  let currentSourceSubpathId: number | null = null;
  let nextSourceSubpathId = 0;
  const closedSourceSubpaths = new Set<number>();

  const addSegment = (
    fillStyleIndex: number,
    from: Point2D,
    to: Point2D,
    command: StrokeDrawCommand,
    edgeIndex: number,
    sourceSubpathId: number,
    closesSourceSubpath = false,
  ): BuildSvgFailure | null => {
    if (segmentCount >= MAX_STROKE_SEGMENTS_PER_SHAPE) {
      return {
        ok: false,
        code: 'BUDGET_EXCEEDED',
        message: `Shape ${shapeId} stroke-segment budget exceeded`,
      };
    }
    const styleSegments = boundaryByStyle.get(fillStyleIndex) ?? [];
    styleSegments.push({
      from,
      to,
      command,
      order: nextOrder,
      edgeIndex,
      sourceSubpathId,
      closesSourceSubpath,
    });
    boundaryByStyle.set(fillStyleIndex, styleSegments);
    segmentCount += 1;
    nextOrder += 1;
    return null;
  };

  for (const run of representation.styleRuns) {
    if (run.edgeIndex !== currentEdgeIndex) {
      currentEdgeIndex = run.edgeIndex;
      current = null;
      subpathStart = null;
      currentSourceSubpathId = null;
    }
    if (run.strokeStyle === null) continue;
    for (const command of run.commands) {
      if (command.type === 'M') {
        current = { x: command.x, y: command.y };
        subpathStart = current;
        currentSourceSubpathId = nextSourceSubpathId;
        nextSourceSubpathId += 1;
        continue;
      }
      if (command.type === 'Z') {
        if (currentSourceSubpathId !== null) closedSourceSubpaths.add(currentSourceSubpathId);
        if (current && subpathStart && pointKey(current) !== pointKey(subpathStart)) {
          if (currentSourceSubpathId === null) {
            return {
              ok: false,
              code: 'TARGET_UNSUPPORTED',
              message: `Shape ${shapeId} StrokeStyle ${run.strokeStyle} closes without a source subpath`,
            };
          }
          const failure = addSegment(
            run.strokeStyle,
            current,
            subpathStart,
            { type: 'L', x: subpathStart.x, y: subpathStart.y },
            run.edgeIndex,
            currentSourceSubpathId,
            true,
          );
          if (failure) return failure;
        }
        current = subpathStart;
        continue;
      }
      if (!current) {
        return {
          ok: false,
          code: 'TARGET_UNSUPPORTED',
          message: `Shape ${shapeId} StrokeStyle ${run.strokeStyle} starts without a path point`,
        };
      }
      if (currentSourceSubpathId === null) {
        return {
          ok: false,
          code: 'TARGET_UNSUPPORTED',
          message: `Shape ${shapeId} StrokeStyle ${run.strokeStyle} starts without a source subpath`,
        };
      }
      const end = { x: command.x, y: command.y };
      if (!Number.isFinite(end.x) || !Number.isFinite(end.y)) {
        return {
          ok: false,
          code: 'RENDER_FAILED',
          message: `Shape ${shapeId} StrokeStyle ${run.strokeStyle} has a non-finite endpoint`,
        };
      }
      const failure = addSegment(run.strokeStyle, current, end, command, run.edgeIndex, currentSourceSubpathId);
      if (failure) return failure;
      current = end;
    }
  }

  const stylesByIndex = new Map(representation.strokeStyles.map((style) => [style.index, style]));
  const strokes: ReconstructedSolidStroke[] = [];
  for (const style of representation.strokeStyles) {
    const segments = boundaryByStyle.get(style.index);
    if (!segments || segments.length === 0) continue;
    const parsed = parseSolidStrokeStyle(style, shapeId, renderTargetId, frameIndex);
    if (!parsed.ok) return parsed;
    const builtPaths = parsed.result.variableWidthMarkers
      ? buildVariableWidthStrokePaths(segments, closedSourceSubpaths, parsed.result, remainingCommandBudget)
      : stitchSolidStrokeSegments(segments, closedSourceSubpaths, shapeId, style.index);
    if (!builtPaths.ok) return builtPaths;
    if (!stylesByIndex.has(style.index)) {
      return {
        ok: false,
        code: 'RENDER_FAILED',
        message: `Shape ${shapeId} StrokeStyle ${style.index} was not resolved`,
      };
    }
    strokes.push({
      style,
      rendererStyle: parsed.result,
      paths: builtPaths.paths,
      segmentCount: segments.length,
    });
  }
  // Re-expand variable outlines when the available budget changes. Gradient
  // strokes keep their placement-specific validation and paint identifiers.
  const outlineCommands = budget - remainingCommandBudget.remaining;
  if (batch && !ready && batch.commands + outlineCommands <= MAX_CACHED_PATH_COMMANDS &&
      strokes.every(({ rendererStyle }) => !rendererStyle.gradientPaint)) {
    const variable = strokes.some(({ rendererStyle }) => rendererStyle.variableWidthMarkers);
    batch.strokes.set(representation, { strokes, outlineCommands, budget: variable ? budget : undefined });
    batch.commands += outlineCommands;
  }
  return { ok: true, result: strokes };
}

// ---- Renderable target discovery and Main-side C01/C02 build path ----
/**
 * R2 corrective (#309): catalog discovery and frame-source assembly can run
 * at different times, so target ids derive from source bytes and a logical
 * target key rather than from catalog build order.
 */
export function stableRenderTargetId(bytes: Uint8Array, logicalTargetKey: string): string {
  return renderTargetIdsForSource(bytes)(logicalTargetKey);
}

export function renderTargetIdsForSource(bytes: Uint8Array) {
  const sourceDigest = crypto.createHash('sha256').update(bytes).update('\u0000', 'utf8');
  return (logicalKey: string) =>
    'fla-render-target-' + sourceDigest.copy().update(logicalKey, 'utf8').digest('hex');
}

interface VisibleSceneGraphicReference {
  readonly libraryItemName: string;
  readonly selectedFrameIndex: number | null;
}

function sceneGraphicFrameIndex(firstFrame: string | undefined): number | null {
  if (firstFrame === undefined) return 0;
  const normalized = firstFrame.trim();
  if (!/^(0|[1-9]\d*)$/u.test(normalized)) return null;
  const frameIndex = Number(normalized);
  return Number.isSafeInteger(frameIndex) ? frameIndex : null;
}

function collectVisibleSceneGraphicReferences(
  elements: readonly FlaDisplayListElement[],
  result: VisibleSceneGraphicReference[],
): void {
  for (const element of elements) {
    if (element.visible === false) continue;
    if (element.kind === 'symbol' && element.symbolType === 'graphic') {
      result.push({
        libraryItemName: element.libraryItemName,
        selectedFrameIndex: sceneGraphicFrameIndex(element.firstFrame),
      });
    } else if (element.kind === 'group') {
      collectVisibleSceneGraphicReferences(element.elements, result);
    }
  }
}

async function displaySourceFromArchive(
  archive: ParsedArchive,
  execution?: FlaStaticSnapshotDisplaySourceExecution,
  inspectDrawing?: string,
): Promise<{ readonly ok: true; readonly source: FlaStaticSnapshotDisplaySource } | BuildSvgFailure> {
  // ActionScript is never interpreted; static display-list extraction does
  // not need to reject otherwise renderable frames that happen to contain it.
  const adapted = execution
    ? await adaptFlaXflDisplaySourceCooperatively(archive.docXml, archive.libraryXmlEntries, execution, inspectDrawing)
    : adaptFlaXflDisplaySource(archive.docXml, archive.libraryXmlEntries);
  if (!adapted.ok) return adapted;
  return { ok: true, source: adapted.source };
}

function mapResolverFailure(result: FlaDisplayListResolverResult): BuildSvgFailure {
  if (result.ok) return { ok: false, code: 'RENDER_FAILED', message: 'Expected a failed display-list resolution' };
  const code = result.code === 'MAX_RECURSION_DEPTH_EXCEEDED' ||
      result.code === 'MAX_RESOLVED_NODES_EXCEEDED'
    ? 'BUDGET_EXCEEDED'
    : result.code === 'MISSING_SYMBOL' || result.code === 'SYMBOL_CYCLE' ||
        result.code === 'UNSUPPORTED_SYMBOL_TYPE' ||
        result.code === 'UNSUPPORTED_DISPLAY_CONTENT'
      ? 'TARGET_UNSUPPORTED'
      : 'RENDER_FAILED';
  return { ok: false, code, message: (result.message + ' (' + result.sourcePath + ')').slice(0, 1_000) };
}

function resolveTargetDisplayList(
  source: FlaStaticSnapshotDisplaySource,
  target: FlaRenderTarget,
  isolatedAddress?: string,
): {
  readonly ok: true;
  readonly displayList: FlaResolvedDisplayList;
  readonly shapeBlocks: ReadonlyMap<string, string>;
  readonly staticTextBlocks: ReadonlyMap<string, FlaStaticTextDescriptor>;
} | BuildSvgFailure {
  let root: FlaDisplayListResolverInput['root'];
  let playbackFrameIndex: number | undefined;
  if (target.kind === 'graphic-symbol') {
    const sourceName = target.sourceLibraryItemName;
    const descriptor = sourceName
      ? source.graphicSymbols.find((symbol) => symbol.sourceLibraryItemName === sourceName)
      : undefined;
    if (!descriptor) {
      return { ok: false, code: 'TARGET_UNSUPPORTED', message: 'Graphic symbol not found: ' + (sourceName ?? '(unset)') };
    }
    const selectedFrameIndex = target.selectedFrameIndex ?? 0;
    const frameCount = Math.min(target.frameCount, descriptor.frameCount);
    if (selectedFrameIndex >= frameCount) {
      return { ok: false, code: 'TARGET_OUT_OF_RANGE', message: 'selectedFrameIndex ' + selectedFrameIndex + ' >= frameCount ' + frameCount };
    }
    // The adapter already resolved index 0 to populate the accepted P0
    // symbol table and catalog descriptor. Reuse that frame-local context so
    // a normal first-frame preview does not spend the bounded source-node
    // budget parsing the same source elements a second time.
    let frameContext: ReturnType<FlaStaticSnapshotDisplaySource['buildGraphicFrameContext']>;
    if (target.isolatedHiddenLayer && descriptor.isolatedHiddenLayer) {
      // Rebuild just the requested root. Its definition in the symbol table
      // and any occurrences in other roots retain their original visibility.
      const index = descriptor.frameSpanIndex;
      source.resetFrameBuildState();
      frameContext = source.buildGraphicFrameContext(descriptor.timelineXml,
        { ...index, layers: index.layers.map(layer => ({ ...layer, visible: true })) },
        selectedFrameIndex, 'graphic:' + descriptor.sourceLibraryItemName);
    } else if (selectedFrameIndex === 0) {
      source.resetFrameBuildState();
      frameContext = { ok: true, value: descriptor.frameContext };
    } else {
      frameContext = source.buildGraphicFrameContext(
          descriptor.timelineXml,
          descriptor.frameSpanIndex,
          selectedFrameIndex,
          'graphic:' + descriptor.sourceLibraryItemName,
        );
    }
    if (!frameContext.ok) {
      return {
        ok: false,
        code: frameContext.code === 'BUDGET_EXCEEDED' ? 'BUDGET_EXCEEDED' : 'RENDER_FAILED',
        message: frameContext.message,
      };
    }
    root = {
      kind: 'graphic',
      name: descriptor.sourceLibraryItemName,
      frameContext: frameContext.value,
    };
  } else if (target.kind === 'scene' || target.kind === 'timeline') {
    const timelineIndex = target.sourceTimelineIndex ?? 0;
    const descriptor = source.sceneTimelines.find((timeline) => timeline.index === timelineIndex);
    if (!descriptor) {
      return { ok: false, code: 'TARGET_UNSUPPORTED', message: 'Scene timeline not found: ' + timelineIndex };
    }
    const selectedFrameIndex = target.selectedFrameIndex ?? 0;
    if (selectedFrameIndex >= target.frameCount ||
        selectedFrameIndex >= (descriptor.playbackFrameCount ?? descriptor.frameCount)) {
      return { ok: false, code: 'TARGET_OUT_OF_RANGE', message: 'selectedFrameIndex ' + selectedFrameIndex + ' >= frameCount ' + target.frameCount };
    }
    let frameContext: ReturnType<FlaStaticSnapshotDisplaySource['buildSceneFrameContext']>;
    if (selectedFrameIndex === 0 || descriptor.playbackFrameCount !== undefined) {
      source.resetFrameBuildState();
      frameContext = { ok: true, value: descriptor.frameContext };
      playbackFrameIndex = selectedFrameIndex;
    } else {
      frameContext = source.buildSceneFrameContext(descriptor.xml, selectedFrameIndex, 'scene:' + timelineIndex);
    }
    if (!frameContext.ok) {
      return {
        ok: false,
        code: frameContext.code === 'BUDGET_EXCEEDED' ? 'BUDGET_EXCEEDED' : 'RENDER_FAILED',
        message: frameContext.message,
      };
    }
    root = {
      kind: 'scene',
      name: descriptor.name,
      frameContext: frameContext.value,
    };
  } else {
    return { ok: false, code: 'TARGET_UNSUPPORTED', message: 'Unknown target kind: ' + (target.kind as string) };
  }

  if (isolatedAddress) {
    const frameContext = isolateFlaMotion(root.frameContext, isolatedAddress);
    if (!frameContext) return { ok: false, code: 'TARGET_UNSUPPORTED',
      message: 'MOTION_ISOLATION_UNAVAILABLE' };
    root = { ...root, frameContext };
  }
  // Selected-frame parsing resets the adapter's mutable source map each time.
  // Keep only base blocks plus Shape/Text blocks referenced by selected contexts.
  const shapeBlocks = new Map(source.shapeBlocks);
  const staticTextBlocks = new Map<string, FlaStaticTextDescriptor>(source.staticTextBlocks ?? []);
  const shapeBlockLimit = DEFAULT_FLA_DISPLAY_LIST_RESOLVER_LIMITS.maxResolvedNodeCount;
  let shapeBlockBudgetExceeded = false;
  const captureShapeBlocks = (elements: readonly FlaDisplayListElement[]): string | null => {
    for (const element of elements) {
      if (element.visible === false) continue;
      if (element.kind === 'shape') {
        if (shapeBlocks.has(element.shapeId)) continue;
        const xml = source.shapeBlocks.get(element.shapeId);
        if (xml === undefined) return `Selected Graphic shape source not found: ${element.shapeId}`;
        if (shapeBlocks.size >= shapeBlockLimit) {
          shapeBlockBudgetExceeded = true;
          return `Nested Graphic shape-source blocks exceeded ${shapeBlockLimit}`;
        }
        shapeBlocks.set(element.shapeId, xml);
      } else if (element.kind === 'text') {
        if (staticTextBlocks.has(element.textId)) continue;
        const descriptor = source.staticTextBlocks?.get(element.textId);
        if (descriptor === undefined) return `Selected Graphic static text source not found: ${element.textId}`;
        if (staticTextBlocks.size >= FLA_STATIC_TEXT_LIMITS.maxTextNodesPerComposition * 4) {
          shapeBlockBudgetExceeded = true;
          return `Nested Graphic static text blocks exceeded budget`;
        }
        staticTextBlocks.set(element.textId, descriptor);
      } else if (element.kind === 'group') {
        const nestedError = captureShapeBlocks(element.elements);
        if (nestedError) return nestedError;
      }
    }
    return null;
  };
  const selectionSource: FlaStaticSnapshotDisplaySource = {
    ...source,
    buildGraphicFrameContext: (timelineXml, frameSpanIndex, frameIndex, scope) => {
      const frameContext = source.buildGraphicFrameContext(
        timelineXml,
        frameSpanIndex,
        frameIndex,
        scope,
      );
      if (!frameContext.ok) return frameContext;
      for (const layer of frameContext.value.layers) {
        if (!layer.visible && !layer.maskLayerId) continue;
        const captureError = captureShapeBlocks(layer.elements);
        if (captureError) {
          return {
            ok: false,
            code: shapeBlockBudgetExceeded ? 'BUDGET_EXCEEDED' : 'RENDER_FAILED',
            message: captureError,
          };
        }
      }
      return frameContext;
    },
  };
  const nested = prepareFlaNestedGraphicFrameSelections(selectionSource, root,
    playbackFrameIndex === undefined ? {} : { playbackFrameIndex });
  if (shapeBlockBudgetExceeded) {
    return {
      ok: false,
      code: 'BUDGET_EXCEEDED',
      message: `Nested Graphic shape-source blocks exceeded ${shapeBlockLimit}`,
    };
  }
  if (!nested.ok) {
    const code = nested.code === 'BUDGET_EXCEEDED'
      ? 'BUDGET_EXCEEDED'
      : nested.code === 'FRAME_CONTEXT_FAILED'
        ? 'RENDER_FAILED'
        : 'TARGET_UNSUPPORTED';
    const sourceAddress = nested.sourceAddress ? ` (${nested.sourceAddress})` : '';
    return {
      ok: false,
      code,
      message: `${nested.code}: ${nested.message}${sourceAddress}`.slice(0, 1_000),
    };
  }

  const resolved = resolveFlaDisplayList(nested.resolverInput);
  if (!resolved.ok) return mapResolverFailure(resolved);
  return { ok: true, displayList: resolved.displayList, shapeBlocks, staticTextBlocks };
}

function hasDrawableStaticText(descriptor: FlaStaticTextDescriptor): boolean {
  return descriptor.runs.some((run) => run.alpha > 0 && run.characters.trim().length > 0);
}

export function catalogSupportReason(
  shapeBlocks: ReadonlyMap<string, string>,
  displayList: FlaResolvedDisplayList,
  resolveBitmapMedia: FlaStaticSnapshotBitmapMediaLookup,
  allowBlankFrame = false,
  staticTextBlocks?: ReadonlyMap<string, FlaStaticTextDescriptor>,
): { unsupportedReason: string | null; isBlank: boolean } {
  let drawableCount = 0;
  let reason: string | null = null;
  const visit = (node: FlaResolvedDisplayNode, textVisible: boolean): void => {
    if (reason) return;
    if (node.kind === 'group') {
      for (const child of node.children) visit(child, textVisible && node.opacity !== 0);
      return;
    }
    if (node.kind === 'text') {
      const descriptor = staticTextBlocks?.get(node.textId);
      if (!descriptor) {
        reason = 'Static text source not found: ' + node.textId;
      } else if (textVisible && hasDrawableStaticText(descriptor)) {
        drawableCount += 1;
      }
      return;
    }
    drawableCount += 1;
    if (node.kind === 'bitmap') {
      const media = resolveBitmapMedia(node.libraryItemName);
      if (!media.ok) reason = 'Bitmap media ' + (media.reason === 'ambiguous' ? 'is ambiguous: ' : 'was not found: ') + node.libraryItemName;
      return;
    }
    const shapeBlock = shapeBlocks.get(node.shapeId);
    const shape = shapeBlock ? parseShapeAt(shapeBlock) : null;
    if (!shape) {
      reason = 'Shape has no supported path data: ' + node.shapeId;
      return;
    }
    if (shape.issue) {
      reason = shape.issue.message;
      return;
    }
    if (!shape.edgeStrings.some(({ cubics, edges }) => Boolean(cubics || edges))) {
      reason = 'Shape has no supported path data: ' + node.shapeId;
    }
  };
  for (const layer of displayList.layers) {
    for (const node of layer.children) visit(node, true);
  }
  if (reason) return { unsupportedReason: reason, isBlank: false };
  const isBlank = drawableCount === 0;
  return {
    unsupportedReason: isBlank && !allowBlankFrame
      ? 'No visible bitmap or vector content is available in this frame'
      : null,
    isBlank,
  };
}

export async function prepareFlaStaticSnapshotDisplaySource(
  bytes: Uint8Array,
  operation: 'catalog' | 'preview',
  execution?: FlaStaticSnapshotDisplaySourceExecution,
  prevalidatedEntries?: readonly FlaArchiveEntry[],
  inspectDrawing?: string,
  actorSource?: import('./fla-single-pass-structure').ActorDisplaySource,
): Promise<FlaStaticSnapshotPreparedDisplaySourceResult> {
  const archive = await parseArchive(bytes, operation, execution, prevalidatedEntries, actorSource);
  if (!archive.ok) return archive;
  const adaptStartedAt = startFlaProfile();
  const adapted = await displaySourceFromArchive(archive.archive, execution, inspectDrawing);
  if (!adapted.ok) return adapted;
  finishFlaProfile(`fla.${operation}.display-source-adapt`, adaptStartedAt, {
    libraryXmlEntryCount: archive.archive.libraryXmlEntries.length,
    xmlByteLength: archive.archive.xmlByteLength,
  });
  return {
    ok: true,
    source: adapted.source,
    xmlByteLength: archive.archive.xmlByteLength,
  };
}

export function readFlaSourceFrameLabel({ name, labelType }: {
  name?: string;
  labelType?: string;
}): FlaSourceFrameSuggestion['label'] {
  const text = name?.trim().slice(0, 120);
  return text && (labelType === 'name' || labelType === 'comment' || labelType === 'anchor')
    ? { text, type: labelType } : undefined;
}

/** Work on the selected source's authored spans without resolving any display lists. */
function listSourceFrameSuggestions(
  source: FlaStaticSnapshotDisplaySource,
  query: FlaSourceFrameSuggestionQuery,
): NonNullable<BuildCatalogSuccess['frameSuggestions']> {
  const index = query.sourceLibraryItemName !== undefined
    ? source.graphicSymbols.find(symbol => symbol.sourceLibraryItemName === query.sourceLibraryItemName)?.frameSpanIndex
    : source.sceneTimelines.find(timeline => timeline.index === query.sourceTimelineIndex)?.frameSpanIndex;
  const byKey = new Map<string, FlaSourceFrameSuggestion>();
  const search = query.search.trim().toLocaleLowerCase('en-US');
  for (const layer of index?.layers ?? []) {
    for (const span of layer.spans) {
      const label = readFlaSourceFrameLabel(span.sourceFrame.attributes);
      if (!layer.visible && !label) continue;
      const sourceFrameIndex = span.index;
      if (search && !label?.text.toLocaleLowerCase('en-US').includes(search) &&
          !String(sourceFrameIndex + 1).includes(search)) continue;
      const key = JSON.stringify([sourceFrameIndex, label?.type, label?.text]);
      byKey.set(key, { sourceFrameIndex, ...(label ? { label } : {}) });
    }
  }
  const suggestions = [...byKey.values()].sort((left, right) =>
    Number(right.label?.type === 'name') - Number(left.label?.type === 'name') ||
    left.sourceFrameIndex - right.sourceFrameIndex,
  );
  const end = query.offset + FLA_SOURCE_FRAME_SUGGESTION_PAGE_SIZE;
  return { items: suggestions.slice(query.offset, end), hasMore: suggestions.length > end };
}

interface DirectoryEntry {
  readonly descriptor: FlaRenderableTargetDescriptor;
  readonly searchText: string;
}

export type FlaRenderableTargetDirectory = readonly DirectoryEntry[];

export function queryRenderableTargetDirectory(
  directory: FlaRenderableTargetDirectory,
  query: FlaRenderableTargetDirectoryQuery,
): FlaRenderableTargetDirectoryPage {
  const search = query.search.trim().toLocaleLowerCase('en-US');
  const items: FlaRenderableTargetDescriptor[] = [];
  let total = 0;
  for (const entry of directory) {
    if (entry.descriptor.target.isolatedHiddenLayer &&
        query.search.trim() !== entry.descriptor.target.sourceLibraryItemName) continue;
    if (search && !entry.searchText.includes(search)) continue;
    if (total >= query.offset && items.length < FLA_RENDERABLE_TARGET_DIRECTORY_PAGE_SIZE) {
      items.push(entry.descriptor);
    }
    total += 1;
  }
  return { items, total, hasMore: total > query.offset + items.length };
}

/** Lightweight discovery: use authored spans and source identities without resolving or drawing them. */
export async function buildRenderableTargetDirectory(
  bytes: Uint8Array,
  source: FlaStaticSnapshotDisplaySource,
  includeAuthoredStates: boolean,
  execution: FlaStaticSnapshotDisplaySourceExecution | undefined,
  listed?: readonly BuildCatalogSuccess['entries'][number][],
): Promise<FlaRenderableTargetDirectory | null> {
  const entries: DirectoryEntry[] = [];
  const listedIds = listed && new Set(listed.map(entry => entry.target.renderTargetId));
  const listedSymbols = listed && new Set(listed.map(entry => entry.target.sourceLibraryItemName));
  const targetId = renderTargetIdsForSource(bytes);
  for (const scene of source.sceneTimelines) {
    if (listed || scene.frameCount <= 0) continue;
    const frameCount = Math.min(100_000, scene.playbackFrameCount ?? scene.frameCount);
    const frameIndex = Math.min(frameCount - 1, scene.frameContext.layers.some((layer) =>
      layer.visible && layer.elements.length > 0) ? 0 : scene.laterCoverFrameIndices?.[0] ?? 0);
    const target: FlaRenderTarget = {
      renderTargetId: targetId('scene\u0000timeline\u0000' + scene.index),
      kind: 'scene', userLabel: (scene.index === 0 ? '主场景' : '第 ' + (scene.index + 1) + ' 场') + ` · 第 ${frameIndex + 1} 帧`,
      sourceTimelineIndex: scene.index, frameCount, selectedFrameIndex: frameIndex,
      compatibility: ['unknown'],
    };
    entries.push({ descriptor: { target, catalogRole: 'scene' }, searchText: target.userLabel });
  }
  const references: VisibleSceneGraphicReference[] = [];
  const scene = source.sceneTimelines[0];
  for (const layer of scene?.frameContext.layers ?? []) {
    if (layer.visible) collectVisibleSceneGraphicReferences(layer.elements, references);
  }
  const referencedFrames = new Map<string, Set<number>>();
  for (const { libraryItemName, selectedFrameIndex } of references) {
    if (selectedFrameIndex === null) continue;
    const indices = referencedFrames.get(libraryItemName) ?? new Set<number>();
    indices.add(selectedFrameIndex);
    referencedFrames.set(libraryItemName, indices);
  }

  type Symbol = (typeof source.graphicSymbols)[number];
  const byName = new Map<string, Symbol | null>();
  for (const symbol of source.graphicSymbols) {
    byName.set(symbol.sourceLibraryItemName, byName.has(symbol.sourceLibraryItemName) ? null : symbol);
  }
  // Scene roots first, then nested Graphics, keeping the parser's order inside each group.
  const symbols = [...byName.values()].filter((symbol): symbol is Symbol =>
    Boolean(symbol?.hasPotentialDisplayElements || (!listed && symbol?.isolatedHiddenLayer)));
  symbols.sort((a, b) =>
    Number(referencedFrames.has(b.sourceLibraryItemName)) - Number(referencedFrames.has(a.sourceLibraryItemName)) ||
    Number(b.hasNestedSymbol) - Number(a.hasNestedSymbol));
  for (let index = 0; index < symbols.length; index += 1) {
    if (execution && index % 32 === 0) {
      await execution.yieldToEventLoop();
      if (!execution.shouldContinue()) return null;
    }
    const symbol = symbols[index]!;
    const namesByFrame = new Map<number, Set<string>>();
    const visibleFrames = new Set<number>();
    const frameCount = Math.min(100_000, Math.max(1, symbol.frameCount));
    if (includeAuthoredStates) {
      for (const layer of symbol.frameSpanIndex.layers) {
        for (const span of layer.spans) {
          const label = readFlaSourceFrameLabel(span.sourceFrame.attributes);
          if ((!layer.visible && !label) || span.index >= frameCount) continue;
          if (layer.visible) visibleFrames.add(span.index);
          const names = namesByFrame.get(span.index) ?? new Set<string>();
          if (label) names.add(label.text);
          namesByFrame.set(span.index, names);
        }
      }
    }
    if (listed && includeAuthoredStates) {
      // The legacy catalog checks visible authored spans only. Hidden label-only
      // frames remain searchable in the full Unified directory, not in its remainder.
      for (const index of namesByFrame.keys()) if (!visibleFrames.has(index)) namesByFrame.delete(index);
    } else if (!namesByFrame.size) namesByFrame.set(0, new Set());
    // Never generate candidates for in-between frame numbers. Valid arbitrary
    // frames remain addressable via the existing source-frame control.
    for (const [frameIndex, names] of [...namesByFrame].sort(([a], [b]) => a - b)) {
      const target: FlaRenderTarget = {
        renderTargetId: targetId('graphic-symbol\u0000' + symbol.sourceLibraryItemName + '\u0000' + symbol.userLabel +
          (frameIndex === 0 ? '' : '\u0000frame\u0000' + frameIndex)),
        kind: 'graphic-symbol', userLabel: symbol.isolatedHiddenLayer ? ('隐藏层 · ' + symbol.userLabel).slice(0, 500) : symbol.userLabel,
        ...(symbol.isolatedHiddenLayer && { isolatedHiddenLayer: true as const }),
        sourceLibraryItemName: symbol.sourceLibraryItemName, selectedFrameIndex: frameIndex,
        ...(names.size ? { suggestedFrameName: [...names][0] } : {}),
        frameCount, compatibility: ['unknown'],
      };
      if (listedIds?.has(target.renderTargetId)) continue;
      const catalogRole = referencedFrames.get(symbol.sourceLibraryItemName)?.has(frameIndex)
        ? 'scene-referenced-graphic' : 'graphic-state';
      entries.push({ descriptor: { target, catalogRole, ...(names.size ? { sourceFrameLabels: [...names] } : {}),
        ...(listed && { omissionReason: includeAuthoredStates && symbol.frameCount > FLA_GRAPHIC_MAX_FRAMES &&
          listedSymbols?.has(symbol.sourceLibraryItemName) ? 'graphic-cover' : 'catalog-limit' }) }, searchText: [
        symbol.userLabel, symbol.sourceLibraryItemName, ...names, `第 ${frameIndex + 1} 帧`,
      ].join(' ').toLocaleLowerCase('en-US') });
    }
  }
  return execution && !execution.shouldContinue() ? null : entries;
}

// ---- Public catalog builder ----
export async function buildRenderableTargetCatalog(
  bytes: Uint8Array,
  resolveBitmapMedia: FlaStaticSnapshotBitmapMediaLookup = () => ({ ok: false, reason: 'missing' }),
  options: {
    readonly includeAuthoredStates?: boolean;
    readonly deferChecks?: true;
    readonly metadataOnlyBitmaps?: boolean;
    readonly frameSuggestionsFor?: FlaSourceFrameSuggestionQuery;
    readonly motionRangeFor?: FlaSourceMotionRangeQuery;
    readonly sequenceTargetId?: string;
  } = {},
  preparedDisplaySource?: FlaStaticSnapshotDisplaySource,
  execution?: FlaStaticSnapshotDisplaySourceExecution,
): Promise<BuildCatalogResult> {
  const catalogStartedAt = startFlaProfile();
  if (execution && !execution.shouldContinue()) {
    return { ok: false, code: 'RENDER_FAILED', message: 'Catalog operation was cancelled' };
  }
  const sourceResult = preparedDisplaySource
    ? { ok: true as const, source: preparedDisplaySource }
    : await prepareFlaStaticSnapshotDisplaySource(bytes, 'catalog', execution);
  if (!sourceResult.ok) return sourceResult;
  if (execution && !execution.shouldContinue()) {
    return { ok: false, code: 'RENDER_FAILED', message: 'Catalog operation was cancelled' };
  }
  const source = sourceResult.source;
  if (options.motionRangeFor) {
    const motionRangeEvidence = await observeFlaSourceMotionRange(source, options.motionRangeFor, execution);
    return { ok: true, entries: [], omittedCandidateCount: 0, summary: '原件区间位移', motionRangeEvidence };
  }
  if (options.frameSuggestionsFor) {
    return {
      ok: true, entries: [], omittedCandidateCount: 0,
      summary: '源关键帧',
      frameSuggestions: listSourceFrameSuggestions(source, options.frameSuggestionsFor),
    };
  }
  // An accepted directory pick may be a later scene or beyond the bounded
  // contact sheet. Rebuild its identity from these bytes for render and commit.
  if (options.sequenceTargetId) {
    const directory = await buildRenderableTargetDirectory(bytes, source, false, execution);
    if (!directory) return { ok: false, code: 'RENDER_FAILED', message: 'Catalog operation was cancelled' };
    const match = directory.find(row => row.descriptor.target.renderTargetId === options.sequenceTargetId);
    if (match) return {
      // As in the sequence catalog below, an empty frame is a timed hold
      // of transparency. Only single-frame directory previews reject blanks.
      ok: true, entries: [{ ...match.descriptor, target: { ...match.descriptor.target, compatibility: ['degraded'] },
        previewSupported: false, isBlank: false, unchecked: true }],
      omittedCandidateCount: 0, summary: '选定的时间轴',
    };
  }
  const targetId = renderTargetIdsForSource(bytes);
  const entries: BuildCatalogSuccess['entries'] = [];
  let omittedCandidateCount: number;
  let candidateIndex = 0;
  const enumerationStartedAt = startFlaProfile();

  const evaluateCandidate = (
    target: FlaRenderTarget,
    catalogRole: FlaRenderableTargetCatalogRole,
  ): BuildCatalogSuccess['entries'][number] => {
    // Use the same visible spans, scene order and long-symbol covers as the checked catalog.
    // Later scene covers must still be checked to find the first usable frame.
    if (options.deferChecks && options.includeAuthoredStates &&
        (target.kind !== 'scene' || target.selectedFrameIndex === 0)) {
      return { target, catalogRole, previewSupported: false, isBlank: false, unchecked: true };
    }
    const candidateStartedAt = startFlaProfile();
    const currentCandidateIndex = candidateIndex++;
    const candidateDetails = {
      candidateIndex: currentCandidateIndex,
      targetId: target.renderTargetId,
      targetKind: target.kind,
      selectedFrameIndex: target.selectedFrameIndex ?? 0,
    };
    const resolveStartedAt = startFlaProfile();
    const resolved = resolveTargetDisplayList(source, target);
    finishFlaProfile('fla.catalog.candidate.resolve', resolveStartedAt, candidateDetails);
    const supportStartedAt = startFlaProfile();
    const check = resolved.ok
      ? catalogSupportReason(resolved.shapeBlocks, resolved.displayList, resolveBitmapMedia, true, resolved.staticTextBlocks)
      : { unsupportedReason: resolved.message, isBlank: false };
    finishFlaProfile('fla.catalog.candidate.support-check', supportStartedAt, {
      ...candidateDetails,
      resolved: resolved.ok,
    });
    let unsupportedReason = check.unsupportedReason;
    if (resolved.ok && !unsupportedReason &&
        (!check.isBlank || resolved.displayList.maskDiagnostics?.length || resolved.displayList.ikPoseDiagnostics?.length ||
          resolved.displayList.projectionDiagnostics?.length)) {
      // Use the exact production SVG composition path as the capability
      // check. The previous structural-only check incorrectly marked some
      // gradient-stroke targets as previewable even though this builder
      // rejected them later at Preview time.
      const compositionStartedAt = startFlaProfile();
      const composed = buildSvgForResolvedDisplayList({
        displayList: resolved.displayList,
        renderTargetId: target.renderTargetId,
        stageWidth: source.stageWidth,
        stageHeight: source.stageHeight,
        shapeBlocks: resolved.shapeBlocks,
        staticTextBlocks: resolved.staticTextBlocks,
        resolveBitmapMedia,
        metadataOnlyBitmaps: options.metadataOnlyBitmaps,
      });
      finishFlaProfile('fla.catalog.candidate.svg-capability', compositionStartedAt, {
        ...candidateDetails,
        composed: composed.ok,
      });
      if (!composed.ok) unsupportedReason = composed.message;
    }
    const entry = {
      target,
      catalogRole,
      previewSupported: unsupportedReason === null,
      isBlank: check.isBlank,
      ...(unsupportedReason ? { unsupportedReason } : {}),
    };
    finishFlaProfile('fla.catalog.candidate.total', candidateStartedAt, {
      ...candidateDetails,
      previewSupported: unsupportedReason === null,
      isBlank: check.isBlank,
    });
    return entry;
  };
  const appendCandidate = (target: FlaRenderTarget, role: FlaRenderableTargetCatalogRole): boolean => {
    if (entries.length >= MAX_TARGETS) return false;
    entries.push(evaluateCandidate(target, role));
    return true;
  };

  const scene = source.sceneTimelines[0];
  let sceneEntry: BuildCatalogSuccess['entries'][number] | undefined;
  if (scene && scene.frameCount > 0) {
    const frameZeroHasElements = scene.frameContext.layers.some((layer) => layer.visible && layer.elements.length > 0);
    const coverIndices = frameZeroHasElements ? [0] : scene.laterCoverFrameIndices ?? [];
    for (const frameIndex of coverIndices) {
      const entry = evaluateCandidate({
        renderTargetId: targetId('scene\u0000timeline\u0000' + scene.index),
        kind: 'scene',
        userLabel: `主场景 · 第 ${frameIndex + 1} 帧`,
        sourceTimelineIndex: scene.index,
        frameCount: Math.min(100_000, scene.playbackFrameCount ?? scene.frameCount),
        selectedFrameIndex: frameIndex,
        compatibility: ['degraded'],
      }, 'scene');
      if (frameIndex === 0 || (entry.previewSupported && !entry.isBlank)) {
        sceneEntry = entry;
        break;
      }
      if (frameIndex === scene.firstObjectMotionFrameIndex && !entry.previewSupported) sceneEntry = entry;
      if (execution) {
        await execution.yieldToEventLoop();
        if (!execution.shouldContinue()) return { ok: false, code: 'RENDER_FAILED', message: 'Catalog operation was cancelled' };
      }
    }
  }
  if (sceneEntry && !options.includeAuthoredStates) {
    entries.push(sceneEntry);
    if (execution) {
      await execution.yieldToEventLoop();
      if (!execution.shouldContinue()) {
        return { ok: false, code: 'RENDER_FAILED', message: 'Catalog operation was cancelled' };
      }
    }
  }

  // Nested Graphic targets go first so the fixed catalog limit cannot hide
  // the recursion path required by the nested-symbol acceptance corpus.
  const orderedSymbols = [
    ...source.graphicSymbols.filter((symbol) => symbol.hasNestedSymbol),
    ...source.graphicSymbols.filter((symbol) => !symbol.hasNestedSymbol),
  ];
  const sceneRootReferences: VisibleSceneGraphicReference[] = [];
  if (scene) {
    for (const layer of scene.frameContext.layers) {
      if (layer.visible) collectVisibleSceneGraphicReferences(layer.elements, sceneRootReferences);
    }
  }
  const sceneRootFrameZeroSymbols = new Set(
    sceneRootReferences
      .filter((reference) => reference.selectedFrameIndex === 0)
      .map((reference) => reference.libraryItemName),
  );
  const candidateSymbolsBySourceName = new Map<string, typeof orderedSymbols[number] | null>();
  for (const symbol of orderedSymbols) {
    candidateSymbolsBySourceName.set(
      symbol.sourceLibraryItemName,
      candidateSymbolsBySourceName.has(symbol.sourceLibraryItemName) ? null : symbol,
    );
  }
  const candidateSymbols = orderedSymbols.filter(
    (symbol) => symbol.hasPotentialDisplayElements &&
      candidateSymbolsBySourceName.get(symbol.sourceLibraryItemName) === symbol,
  );
  const createGraphicTarget = (symbol: typeof candidateSymbols[number], frameIndex: number): FlaRenderTarget => ({
    renderTargetId: targetId(
      'graphic-symbol\u0000' + symbol.sourceLibraryItemName + '\u0000' + symbol.userLabel +
        (frameIndex === 0 ? '' : '\u0000frame\u0000' + frameIndex),
    ),
    kind: 'graphic-symbol',
    userLabel: symbol.userLabel,
    sourceLibraryItemName: symbol.sourceLibraryItemName,
    frameCount: Math.min(100_000, Math.max(1, symbol.frameCount)),
    selectedFrameIndex: frameIndex,
    compatibility: ['degraded'],
  });

  if (!options.includeAuthoredStates) {
    const availableGraphicSlots = Math.max(0, MAX_TARGETS - entries.length);
    const selectedSymbols = candidateSymbols.slice(0, availableGraphicSlots);
    const selectedSymbolNames = new Set(selectedSymbols.map((symbol) => symbol.sourceLibraryItemName));
    // Preserve every already-listed candidate and its order. When a visible
    // Scene root would otherwise fall beyond the bounded target cap, replace only
    // the last selected non-root candidate and append that root at the end.
    for (const symbol of candidateSymbols) {
      if (!sceneRootFrameZeroSymbols.has(symbol.sourceLibraryItemName) || selectedSymbolNames.has(symbol.sourceLibraryItemName)) {
        continue;
      }
      let replaceIndex = -1;
      for (let index = selectedSymbols.length - 1; index >= 0; index -= 1) {
        const candidate = selectedSymbols[index];
        if (candidate && !sceneRootFrameZeroSymbols.has(candidate.sourceLibraryItemName)) {
          replaceIndex = index;
          break;
        }
      }
      if (replaceIndex < 0) continue;
      const [displaced] = selectedSymbols.splice(replaceIndex, 1);
      if (displaced) selectedSymbolNames.delete(displaced.sourceLibraryItemName);
      selectedSymbols.push(symbol);
      selectedSymbolNames.add(symbol.sourceLibraryItemName);
    }
    for (const symbol of selectedSymbols) {
      appendCandidate(
        createGraphicTarget(symbol, 0),
        sceneRootFrameZeroSymbols.has(symbol.sourceLibraryItemName)
          ? 'scene-referenced-graphic'
          : 'graphic-state',
      );
      if (execution) {
        await execution.yieldToEventLoop();
        if (!execution.shouldContinue()) {
          return { ok: false, code: 'RENDER_FAILED', message: 'Catalog operation was cancelled' };
        }
      }
    }
    omittedCandidateCount = candidateSymbols.length - selectedSymbols.length;
  } else {
    const authoredFramesBySymbol = new Map<string, number[]>();
    let totalGraphicCandidateCount = 0;
    for (const symbol of candidateSymbols) {
      const authoredFrameIndices = [...new Set(
          symbol.frameSpanIndex.layers
            .filter((layer) => layer.visible)
            .flatMap((layer) => layer.spans.map((span) => span.index))
            .filter(index => index < Math.min(100_000, Math.max(1, symbol.frameCount))),
        )].sort((left, right) => left - right);
      authoredFramesBySymbol.set(symbol.sourceLibraryItemName, authoredFrameIndices);
      totalGraphicCandidateCount += authoredFrameIndices.length;
    }

    const prioritizedRootKeys = new Set<string>();
    const listedLongTargets = new Set<string>();
    const isLongSymbol = (symbol: typeof candidateSymbols[number]): boolean =>
      symbol.frameCount > FLA_GRAPHIC_MAX_FRAMES;
    const appendRootReferences = async (): Promise<boolean> => {
      for (const reference of sceneRootReferences) {
        // The Scene cover has already been checked; retain a slot so every
        // omitted row truly names an unchecked state rather than a checked Scene.
        if (entries.length >= MAX_TARGETS - Number(sceneEntry !== undefined)) break;
        const frameIndex = reference.selectedFrameIndex;
        if (frameIndex === null) continue;
        const symbol = candidateSymbolsBySourceName.get(reference.libraryItemName);
        if (!symbol) continue;
        const authoredFrameIndices = authoredFramesBySymbol.get(symbol.sourceLibraryItemName) ?? [];
        if (!authoredFrameIndices.includes(frameIndex)) continue;
        const key = `${symbol.sourceLibraryItemName}\u0000${frameIndex}`;
        if (prioritizedRootKeys.has(key) || listedLongTargets.has(symbol.sourceLibraryItemName)) continue;
        if (!appendCandidate(createGraphicTarget(symbol, frameIndex), 'scene-referenced-graphic')) break;
        prioritizedRootKeys.add(key);
        if (isLongSymbol(symbol)) listedLongTargets.add(symbol.sourceLibraryItemName);
        if (execution) {
          await execution.yieldToEventLoop();
          if (!execution.shouldContinue()) return false;
        }
      }
      return true;
    };

    if (!await appendRootReferences()) {
      return { ok: false, code: 'RENDER_FAILED', message: 'Catalog operation was cancelled' };
    }

    if (sceneEntry && entries.length < MAX_TARGETS) {
      entries.push(sceneEntry);
      if (execution) {
        await execution.yieldToEventLoop();
        if (!execution.shouldContinue()) {
          return { ok: false, code: 'RENDER_FAILED', message: 'Catalog operation was cancelled' };
        }
      }
    }

    if (entries.length < MAX_TARGETS) {
      outer: for (const symbol of candidateSymbols) {
        if (listedLongTargets.has(symbol.sourceLibraryItemName)) continue;
        const authoredFrameIndices = authoredFramesBySymbol.get(symbol.sourceLibraryItemName) ?? [];
        const coverIndices = isLongSymbol(symbol) ? authoredFrameIndices.slice(0, 1) : authoredFrameIndices;
        for (const frameIndex of coverIndices) {
          const key = `${symbol.sourceLibraryItemName}\u0000${frameIndex}`;
          if (prioritizedRootKeys.has(key)) continue;
          appendCandidate(createGraphicTarget(symbol, frameIndex), 'graphic-state');
          if (entries.length >= MAX_TARGETS) break outer;
          if (execution) {
            await execution.yieldToEventLoop();
            if (!execution.shouldContinue()) {
              return { ok: false, code: 'RENDER_FAILED', message: 'Catalog operation was cancelled' };
            }
          }
        }
      }
    }
    omittedCandidateCount = Number(sceneEntry !== undefined) + totalGraphicCandidateCount - entries.length;
  }

  const omittedDirectory = omittedCandidateCount > 0
    ? await buildRenderableTargetDirectory(bytes, source, Boolean(options.includeAuthoredStates),
      execution ?? { shouldContinue: () => true, yieldToEventLoop: async () => {} }, entries)
    : [];
  if (!omittedDirectory) return { ok: false, code: 'RENDER_FAILED', message: 'Catalog operation was cancelled' };
  omittedCandidateCount = omittedDirectory.length;

  finishFlaProfile('fla.catalog.enumeration', enumerationStartedAt, {
    candidateCount: entries.length,
    omittedCandidateCount,
  });

  const supportedCount = entries.filter((entry) => entry.previewSupported && !entry.isBlank).length;
  const unsupportedCount = entries.filter((entry) => !entry.previewSupported && !entry.unchecked).length;
  const blankCount = entries.filter((entry) => entry.isBlank).length;
  const omittedNote = omittedCandidateCount > 0
    ? '；另有 ' + omittedCandidateCount + ' 个候选尚未检查（数量上限或长元件按封面列出）'
    : '';
  const summary = entries.length === 0
    ? '这个 FLA 没有发现可检查的图形状态。'
    : entries.some(entry => entry.unchecked)
    ? '发现 ' + entries.length + ' 个候选' + omittedNote + '。'
    : '发现 ' + entries.length + ' 个已列出的状态：' + supportedCount + ' 个可预览、' +
      unsupportedCount + ' 个暂不可预览、' + blankCount + ' 个空白状态' + omittedNote + '。';
  finishFlaProfile('fla.catalog.total', catalogStartedAt, {
    candidateCount: entries.length,
    omittedCandidateCount,
    supportedCount,
    unsupportedCount,
    blankCount,
    sourceByteLength: bytes.byteLength,
  });
  return { ok: true, entries, omittedCandidateCount, omittedDirectory, summary };
}

/** Bitmap names reachable in the resolved source frame, including bitmap fills.
 * Source names remain unresolved here: the inspection metadata index is the
 * authority for exact/ambiguous aliases, even when no pixel payload is loaded.
 */
export function collectFlaResolvedBitmapReferences(
  displayList: FlaResolvedDisplayList,
  shapeBlocks: ReadonlyMap<string, string>,
): ReadonlySet<string> {
  const references = new Set<string>();
  const seenShapes = new Set<string>();
  const visit = (node: FlaResolvedDisplayNode): void => {
    if (node.kind === 'group') {
      for (const child of node.children) visit(child);
    } else if (node.kind === 'bitmap') {
      references.add(node.libraryItemName);
    } else if (node.kind === 'shape' && !seenShapes.has(node.shapeId)) {
      seenShapes.add(node.shapeId);
      const block = shapeBlocks.get(node.shapeId);
      if (!block) return;
      const shape = parseShapeAt(block);
      if (shape.issue) return;
      const used = new Set(shape.edgeStrings.flatMap(edge => [edge.fillStyle0, edge.fillStyle1]));
      for (const style of shape.fillStyles) {
        if (style.type !== 'bitmap' || !used.has(style.index)) continue;
        const paint = parseBitmapFillPaint(style, node.shapeId);
        if (paint.ok) references.add(paint.paint.bitmapPath);
      }
    }
  };
  for (const layer of displayList.layers) for (const node of layer.children) visit(node);
  return references;
}

// ---- Public SVG builder for a given render target ----
export async function buildSvgForRenderTarget(
  bytes: Uint8Array,
  target: FlaRenderTarget,
  resolveBitmapMedia: FlaStaticSnapshotBitmapMediaLookup = () => ({ ok: false, reason: 'missing' }),
  preparedDisplaySource?: FlaStaticSnapshotDisplaySource,
  options?: {
    readonly observeDisplayList?: (displayList: FlaResolvedDisplayList) => void;
    readonly retainResolvedFrame?: (frame: {
      displayList: FlaResolvedDisplayList;
      shapeBlocks: ReadonlyMap<string, string>;
      staticTextBlocks: ReadonlyMap<string, FlaStaticTextDescriptor>;
    }) => void;
    readonly prepareBitmapMedia?: (references: ReadonlySet<string>) => Promise<FlaStaticSnapshotBitmapMediaLookup>;
    readonly isolatedAddress?: string;
    readonly symbolVisibility?: FlaSymbolVisibility;
    readonly maxPathCommandsPerShape?: number;
    readonly maxPathCommandsPerComposition?: number;
  },
): Promise<BuildComposedSvgResult> {
  const previewStartedAt = startFlaProfile();
  const details = {
    targetId: target.renderTargetId,
    targetKind: target.kind,
    selectedFrameIndex: target.selectedFrameIndex ?? 0,
  };
  const sourceResult = preparedDisplaySource
    ? { ok: true as const, source: preparedDisplaySource }
    : await prepareFlaStaticSnapshotDisplaySource(bytes, 'preview');
  if (!sourceResult.ok) return sourceResult;
  const source = sourceResult.source;
  const resolveStartedAt = startFlaProfile();
  const resolved = resolveTargetDisplayList(source, target, options?.isolatedAddress);
  if (!resolved.ok) return resolved;
  options?.observeDisplayList?.(resolved.displayList);
  options?.retainResolvedFrame?.(resolved);
  finishFlaProfile('fla.preview.display-list-resolve', resolveStartedAt, details);
  const selectedMediaLookup = options?.prepareBitmapMedia
    ? await options.prepareBitmapMedia(collectFlaResolvedBitmapReferences(resolved.displayList, resolved.shapeBlocks))
    : resolveBitmapMedia;
  if (target.compatibility.includes('unknown') &&
      catalogSupportReason(resolved.shapeBlocks, resolved.displayList, selectedMediaLookup, true, resolved.staticTextBlocks).isBlank) {
    return { ok: false, code: 'TARGET_EMPTY', message: '此源帧没有可见内容。' };
  }
  const svgStartedAt = startFlaProfile();
  const result = buildSvgForResolvedDisplayList({
    displayList: resolved.displayList,
    renderTargetId: target.renderTargetId,
    stageWidth: source.stageWidth,
    stageHeight: source.stageHeight,
    shapeBlocks: resolved.shapeBlocks,
    staticTextBlocks: resolved.staticTextBlocks,
    resolveBitmapMedia: selectedMediaLookup,
    symbolVisibility: options?.symbolVisibility,
    maxPathCommandsPerShape: options?.maxPathCommandsPerShape,
    maxPathCommandsPerComposition: options?.maxPathCommandsPerComposition,
  });
  finishFlaProfile('fla.preview.svg-compose', svgStartedAt, {
    ...details,
    composed: result.ok,
  });
  finishFlaProfile('fla.preview.svg-build-total', previewStartedAt, details);
  return result;
}

export interface FlaStaticSnapshotBitmapMedia {
  readonly id: string;
  readonly width: number;
  readonly height: number;
  readonly pngBytes?: Uint8Array;
}

export type FlaStaticSnapshotBitmapMediaLookupResult =
  | { readonly ok: true; readonly media: FlaStaticSnapshotBitmapMedia }
  | { readonly ok: false; readonly reason: 'missing' | 'ambiguous' };

export type FlaStaticSnapshotBitmapMediaLookup = (
  sourceLibraryItemName: string,
) => FlaStaticSnapshotBitmapMediaLookupResult;

export interface BuildComposedSvgSuccess extends BuildSvgSuccess {
  readonly localShape?: FlaShapeIR;
  readonly symbolChoices?: FlaSymbolChoices;
  /** Bounded Main-side receipt facts used by acceptance evidence. */
  readonly composition: {
    readonly resolvedNodeCount: number;
    readonly bitmapInstanceCount: number;
    readonly skippedBitmapFillCount: number;
    readonly bitmapFillDiagnostics: readonly {
      readonly shapeId: string;
      readonly fillStyleIndex: number;
      readonly reason: 'missing' | 'ambiguous';
    }[];
    readonly shapeCount: number;
    readonly fillStyleCount: number;
    readonly strokeStyleCount: number;
    readonly styleRunCount: number;
    /** Parsed Edge records, summed over composed shape instances. */
    readonly sourceEdgeCount: number;
    /** Intermediate segmentation, reported without a composition-wide cap. */
    readonly rawStyleRunCount: number;
    /** Distinct fill and stroke style indices with geometry, summed per shape instance. */
    readonly uniqueEffectiveStyleCount: number;
    readonly postReconstructionFillCount: number;
    readonly postReconstructionStrokePathCount: number;
    readonly svgByteLength: number;
    readonly midEdgeStyleChangeCount: number;
    readonly pathCommandCount: number;
    readonly edgeFillStyle0ReferenceCount: number;
    readonly edgeFillStyle1ReferenceCount: number;
    readonly edgeStrokeStyleReferenceCount: number;
    readonly noFillStyle1RunCount: number;
    /** Number of style-indexed solid-fill SVG paths emitted. */
    readonly fillRegionCount: number;
    /** Number of closed style-owned contours emitted across fill paths. */
    readonly fillContourCount: number;
    /** Number of directed source boundary segments used to build those paths. */
    readonly fillBoundarySegmentCount: number;
    /** Number of unique linear-gradient paint servers emitted. */
    readonly linearGradientCount: number;
    /** Number of GradientEntry stops across emitted linear-gradient definitions. */
    readonly linearGradientStopCount: number;
    /** Number of unique radial-gradient paint servers emitted. */
    readonly radialGradientCount: number;
    /** Number of GradientEntry stops across emitted radial-gradient definitions. */
    readonly radialGradientStopCount: number;
    /** Number of connected solid-stroke SVG paths emitted. */
    readonly strokePathCount: number;
    /** Number of authored line/curve segments included in solid strokes. */
    readonly strokeSegmentCount: number;
    readonly groupCount: number;
    readonly expandedSymbolCount: number;
    readonly framing: {
      readonly mode: 'stage' | 'content';
      readonly contentBounds: {
        readonly x: number;
        readonly y: number;
        readonly width: number;
        readonly height: number;
      } | null;
      readonly viewBox: {
        readonly x: number;
        readonly y: number;
        readonly width: number;
        readonly height: number;
      };
      readonly padding: number;
      readonly outputWidth: number;
      readonly outputHeight: number;
    };
  };
}

export type BuildComposedSvgResult = BuildComposedSvgSuccess | BuildSvgFailure;

export interface BuildComposedSvgInput {
  readonly captureLocalShape?: boolean;
  readonly symbolVisibility?: FlaSymbolVisibility;
  readonly displayList: FlaResolvedDisplayList;
  /** Stable catalog identity used to scope deterministic SVG paint-server ids. */
  readonly renderTargetId: string;
  readonly stageWidth: number;
  readonly stageHeight: number;
  /** Isolated Parts retain their parent Graphic's fractional coordinates on the same pixel canvas. */
  readonly stageViewBox?: Rect2D;
  /** C01 shape ids map to source DOMShape blocks held in the Main process. */
  readonly shapeBlocks: ReadonlyMap<string, string>;
  /** Classic DOMStaticText descriptors held in the Main process. */
  readonly staticTextBlocks?: ReadonlyMap<string, FlaStaticTextDescriptor>;
  /** Resolves names against the Panda-owned inspection-session PNG payloads. */
  readonly resolveBitmapMedia: FlaStaticSnapshotBitmapMediaLookup;
  /** Optional tighter path-command caps (clamped to production ceilings) for deterministic budget tests. */
  readonly maxPathCommandsPerShape?: number;
  readonly maxPathCommandsPerComposition?: number;
  /** Only the catalog capability check may compose without the actual pixels. */
  readonly metadataOnlyBitmaps?: boolean;
}

interface ComposedLeaf {
  readonly layer: FlaResolvedDisplayLayer;
  readonly node: Exclude<FlaResolvedDisplayNode, { readonly kind: 'group' }>;
  readonly compositeGroups: readonly Extract<FlaResolvedDisplayNode, { readonly kind: 'group' }>[];
  readonly scale9?: Scale9Placement;
}

interface Point2D {
  readonly x: number;
  readonly y: number;
}

interface MutableBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

interface Rect2D {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

interface GraphicViewport {
  readonly contentBounds: Rect2D;
  readonly viewBox: Rect2D;
  readonly outputWidth: number;
  readonly outputHeight: number;
}

function createBounds(): MutableBounds {
  return {
    minX: Number.POSITIVE_INFINITY,
    minY: Number.POSITIVE_INFINITY,
    maxX: Number.NEGATIVE_INFINITY,
    maxY: Number.NEGATIVE_INFINITY,
  };
}

function includePoint(bounds: MutableBounds, point: Point2D): boolean {
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return false;
  bounds.minX = Math.min(bounds.minX, point.x);
  bounds.minY = Math.min(bounds.minY, point.y);
  bounds.maxX = Math.max(bounds.maxX, point.x);
  bounds.maxY = Math.max(bounds.maxY, point.y);
  return true;
}

function transformPoint(matrix: Matrix2D, point: Point2D): Point2D {
  return {
    x: matrix.a * point.x + matrix.c * point.y + matrix.tx,
    y: matrix.b * point.x + matrix.d * point.y + matrix.ty,
  };
}

function transformCommandsForHorizontalStroke(
  commands: DecodedEdges['commands'],
  matrix: Matrix2D,
): string | null {
  const transformed: DecodedEdges['commands'][number][] = [];
  const finite = (point: Point2D): boolean => Number.isFinite(point.x) && Number.isFinite(point.y);
  for (const command of commands) {
    if (command.type === 'Z') {
      transformed.push(command);
      continue;
    }
    const endpoint = transformPoint(matrix, command);
    if (!finite(endpoint)) return null;
    if (command.type === 'M' || command.type === 'L') {
      transformed.push({ type: command.type, x: endpoint.x, y: endpoint.y });
      continue;
    }
    if (command.type === 'Q') {
      const control = transformPoint(matrix, { x: command.cx, y: command.cy });
      if (!finite(control)) return null;
      transformed.push({ type: 'Q', cx: control.x, cy: control.y, x: endpoint.x, y: endpoint.y });
      continue;
    }
    const first = transformPoint(matrix, { x: command.c1x, y: command.c1y });
    const second = transformPoint(matrix, { x: command.c2x, y: command.c2y });
    if (!finite(first) || !finite(second)) return null;
    transformed.push({
      type: 'C',
      c1x: first.x,
      c1y: first.y,
      c2x: second.x,
      c2y: second.y,
      x: endpoint.x,
      y: endpoint.y,
    });
  }
  return commandsToSvgPath(transformed);
}

function quadraticValue(start: number, control: number, end: number, t: number): number {
  const inverse = 1 - t;
  return inverse * inverse * start + 2 * inverse * t * control + t * t * end;
}

function cubicValue(start: number, first: number, second: number, end: number, t: number): number {
  const inverse = 1 - t;
  return inverse * inverse * inverse * start +
    3 * inverse * inverse * t * first +
    3 * inverse * t * t * second +
    t * t * t * end;
}

function quadraticExtremum(start: number, control: number, end: number): number | null {
  const denominator = start - 2 * control + end;
  if (!Number.isFinite(denominator)) return Number.NaN;
  if (denominator === 0) return null;
  const t = (start - control) / denominator;
  return t > 0 && t < 1 ? t : null;
}

function cubicExtrema(
  start: number,
  first: number,
  second: number,
  end: number,
): readonly number[] | null {
  const a = -start + 3 * first - 3 * second + end;
  const b = 2 * (start - 2 * first + second);
  const c = first - start;
  if (![a, b, c].every(Number.isFinite)) return null;
  const scale = Math.max(1, Math.abs(a), Math.abs(b), Math.abs(c));
  const epsilon = Number.EPSILON * scale * 8;
  if (Math.abs(a) <= epsilon) {
    if (Math.abs(b) <= epsilon) return [];
    const t = -c / b;
    return t > 0 && t < 1 ? [t] : [];
  }
  const discriminant = b * b - 4 * a * c;
  if (!Number.isFinite(discriminant)) return null;
  if (discriminant < 0) return [];
  const root = Math.sqrt(discriminant);
  const q = -0.5 * (b + Math.sign(b || 1) * root);
  const roots = q === 0 ? [-b / (2 * a)] : [q / a, c / q];
  return roots.filter((t) => Number.isFinite(t) && t > 0 && t < 1);
}

function includeQuadraticBounds(
  bounds: MutableBounds,
  start: Point2D,
  control: Point2D,
  end: Point2D,
): boolean {
  if (!includePoint(bounds, start) || !includePoint(bounds, end)) return false;
  const roots = [
    quadraticExtremum(start.x, control.x, end.x),
    quadraticExtremum(start.y, control.y, end.y),
  ];
  if (roots.some((root) => typeof root === 'number' && !Number.isFinite(root))) return false;
  for (const root of roots) {
    if (root === null) continue;
    const point = {
      x: quadraticValue(start.x, control.x, end.x, root),
      y: quadraticValue(start.y, control.y, end.y, root),
    };
    if (!includePoint(bounds, point)) return false;
  }
  return true;
}

function includeCubicBounds(
  bounds: MutableBounds,
  start: Point2D,
  first: Point2D,
  second: Point2D,
  end: Point2D,
): boolean {
  if (!includePoint(bounds, start) || !includePoint(bounds, end)) return false;
  const xRoots = cubicExtrema(start.x, first.x, second.x, end.x);
  const yRoots = cubicExtrema(start.y, first.y, second.y, end.y);
  if (!xRoots || !yRoots) return false;
  for (const t of new Set([...xRoots, ...yRoots])) {
    const point = {
      x: cubicValue(start.x, first.x, second.x, end.x, t),
      y: cubicValue(start.y, first.y, second.y, end.y, t),
    };
    if (!includePoint(bounds, point)) return false;
  }
  return true;
}

function includeTransformedPathBounds(
  bounds: MutableBounds,
  commands: DecodedEdges['commands'],
  matrix: Matrix2D,
): boolean {
  let current: Point2D | null = null;
  let subpathStart: Point2D | null = null;
  const origin = transformPoint(matrix, { x: 0, y: 0 });
  for (const command of commands) {
    if (command.type === 'M') {
      current = transformPoint(matrix, command);
      subpathStart = current;
      if (!includePoint(bounds, current)) return false;
      continue;
    }
    if (command.type === 'Z') {
      if (current && subpathStart && (!includePoint(bounds, current) || !includePoint(bounds, subpathStart))) return false;
      current = subpathStart;
      continue;
    }
    const start = current ?? origin;
    if (command.type === 'L') {
      current = transformPoint(matrix, command);
      if (!includePoint(bounds, start) || !includePoint(bounds, current)) return false;
      continue;
    }
    if (command.type === 'Q') {
      const control = transformPoint(matrix, { x: command.cx, y: command.cy });
      current = transformPoint(matrix, command);
      if (!includeQuadraticBounds(bounds, start, control, current)) return false;
      continue;
    }
    const first = transformPoint(matrix, { x: command.c1x, y: command.c1y });
    const second = transformPoint(matrix, { x: command.c2x, y: command.c2y });
    current = transformPoint(matrix, command);
    if (!includeCubicBounds(bounds, start, first, second, current)) return false;
  }
  return true;
}

function strokeBoundsExpansion(
  style: ParsedSolidStrokeStyle,
  matrix: Matrix2D,
): { readonly x: number; readonly y: number; readonly width: number } | null {
  let width = style.width;
  if (style.scaleMode === 'horizontal') {
    const horizontalScale = Math.hypot(matrix.a, matrix.b);
    width = style.width * horizontalScale;
    if (!Number.isFinite(horizontalScale) || horizontalScale <= 0 ||
        !Number.isFinite(width) || width <= 0 || width > MAX_OUTPUT_WIDTH) return null;
  }
  const capFactor = style.cap === 'square' ? Math.SQRT2 : 1;
  const joinFactor = style.join === 'miter' ? style.miterLimit : 1;
  const radius = (width / 2) * Math.max(capFactor, joinFactor);
  if (style.scaleMode === 'horizontal') {
    return Number.isFinite(radius) ? { x: radius, y: radius, width } : null;
  }
  const x = radius * Math.hypot(matrix.a, matrix.c);
  const y = radius * Math.hypot(matrix.b, matrix.d);
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y, width } : null;
}

function includeExpandedStrokeBounds(
  bounds: MutableBounds,
  pathBounds: MutableBounds,
  expansion: { readonly x: number; readonly y: number },
): boolean {
  if (![pathBounds.minX, pathBounds.minY, pathBounds.maxX, pathBounds.maxY].every(Number.isFinite)) return false;
  return includePoint(bounds, { x: pathBounds.minX - expansion.x, y: pathBounds.minY - expansion.y }) &&
    includePoint(bounds, { x: pathBounds.maxX + expansion.x, y: pathBounds.maxY + expansion.y });
}

function includeTransformedBitmapBounds(
  bounds: MutableBounds,
  width: number,
  height: number,
  matrix: Matrix2D,
): boolean {
  return [
    transformPoint(matrix, { x: 0, y: 0 }),
    transformPoint(matrix, { x: width, y: 0 }),
    transformPoint(matrix, { x: width, y: height }),
    transformPoint(matrix, { x: 0, y: height }),
  ].every((point) => includePoint(bounds, point));
}

function includeTransformedRectBounds(
  bounds: MutableBounds,
  rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  matrix: Matrix2D,
): boolean {
  return [
    transformPoint(matrix, { x: rect.x, y: rect.y }),
    transformPoint(matrix, { x: rect.x + rect.width, y: rect.y }),
    transformPoint(matrix, { x: rect.x + rect.width, y: rect.y + rect.height }),
    transformPoint(matrix, { x: rect.x, y: rect.y + rect.height }),
  ].every((point) => includePoint(bounds, point));
}

function createGraphicViewport(
  bounds: MutableBounds,
  filterExpansion: { readonly x: number; readonly y: number } = { x: 0, y: 0 },
): GraphicViewport | null {
  if (![bounds.minX, bounds.minY, bounds.maxX, bounds.maxY].every(Number.isFinite)) return null;
  if (![filterExpansion.x, filterExpansion.y].every((value) => Number.isFinite(value) && value >= 0)) return null;
  const rawWidth = bounds.maxX - bounds.minX;
  const rawHeight = bounds.maxY - bounds.minY;
  if (!Number.isFinite(rawWidth) || !Number.isFinite(rawHeight) || rawWidth < 0 || rawHeight < 0) return null;
  const contentBounds: Rect2D = {
    x: bounds.minX - filterExpansion.x,
    y: bounds.minY - filterExpansion.y,
    width: rawWidth + filterExpansion.x * 2,
    height: rawHeight + filterExpansion.y * 2,
  };
  const contentWidth = Math.max(1, contentBounds.width);
  const contentHeight = Math.max(1, contentBounds.height);
  const viewBox: Rect2D = {
    x: contentBounds.x - GRAPHIC_CONTENT_PADDING,
    y: contentBounds.y - GRAPHIC_CONTENT_PADDING,
    width: contentWidth + GRAPHIC_CONTENT_PADDING * 2,
    height: contentHeight + GRAPHIC_CONTENT_PADDING * 2,
  };
  if (![viewBox.x, viewBox.y, viewBox.width, viewBox.height].every(Number.isFinite) ||
      viewBox.width <= 0 || viewBox.height <= 0) return null;

  const size = computeBoundedFlaGraphicOutputSize(viewBox.width, viewBox.height);
  return size ? { contentBounds, viewBox, ...size } : null;
}

function formatSvgNumber(value: number): string {
  return Object.is(value, -0) ? '0' : value.toString();
}

function escapeXmlText(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function matrixIsFinite(matrix: FlaResolvedDisplayNode['worldTransform']): boolean {
  return [matrix.a, matrix.b, matrix.c, matrix.d, matrix.tx, matrix.ty].every(Number.isFinite);
}

function isSupportedFrameBlurFilter(value: unknown): value is FlaDisplayListBlurFilter {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const filter = value as Record<string, unknown>;
  return Object.keys(filter).every((key) => ['kind', 'blurX', 'blurY', 'quality', 'enabled'].includes(key)) &&
    filter.kind === 'blur' &&
    typeof filter.blurX === 'number' && Number.isFinite(filter.blurX) && filter.blurX >= 0 && filter.blurX <= 255 &&
    typeof filter.blurY === 'number' && Number.isFinite(filter.blurY) && filter.blurY >= 0 && filter.blurY <= 255 &&
    filter.quality === 'low' && filter.enabled === true;
}

function isPngWithExpectedDimensions(
  bytes: Uint8Array,
  width: number,
  height: number,
): boolean {
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (bytes.byteLength < 33 || signature.some((value, index) => bytes[index] !== value)) return false;
  const readUint32 = (offset: number): number =>
    ((bytes[offset] ?? 0) * 0x1000000) +
    ((bytes[offset + 1] ?? 0) << 16) +
    ((bytes[offset + 2] ?? 0) << 8) +
    (bytes[offset + 3] ?? 0);
  return readUint32(16) === width && readUint32(20) === height && bytes[25] === 6;
}

type Scale9Placement = NonNullable<ReturnType<typeof planFlaScale9Slices>>;

export function planStaticScale9Placement(
  node: Extract<FlaResolvedDisplayNode, { readonly kind: 'group' }>,
  shapeBlocks: ReadonlyMap<string, string>,
): Scale9Placement | null {
  const { worldTransform: world, scale9Grid } = node;
  const local = node.scale9LocalTransform ?? node.localTransform;
  const absX = Math.abs(local.a);
  const absY = Math.abs(local.d);
  if (!scale9Grid || absX === 0 || absY === 0 || world.a === 0 || world.d === 0 ||
      local.b !== 0 || local.c !== 0 || world.b !== 0 || world.c !== 0 ||
      (local.a < 0 && local.d < 0) || (absX === 1 && absY === 1) || node.children.length > 64) return null;
  const bounds = createBounds();
  for (const child of node.children) {
    if (child.kind !== 'shape' || child.clipPaths?.some((clip) => !node.inheritedClipPaths?.includes(clip))) return null;
    const block = shapeBlocks.get(child.shapeId);
    if (!block) return null;
    const shape = parseShapeAt(block);
    if (shape.issue || shape.strokeStyles.length ||
        shape.fillStyles.some((style) => !['solid', 'linear', 'radial'].includes(style.type))) return null;
    const path = buildStyleAwareShapeRepresentation(shape, child.shapeId);
    if (!path.ok) return null;
    const m = child.worldTransform;
    const childLocal = {
      a: m.a / world.a, b: m.b / world.d, c: m.c / world.a, d: m.d / world.d,
      tx: (m.tx - world.tx) / world.a, ty: (m.ty - world.ty) / world.d,
    };
    if (!includeTransformedPathBounds(bounds, path.representation.commands, childLocal)) return null;
  }
  const layout = planFlaScale9Slices(
    { left: bounds.minX, top: bounds.minY, right: bounds.maxX, bottom: bounds.maxY },
    scale9Grid, absX, absY,
  );
  const rect = (left: number, top: number, right: number, bottom: number, sx: number, sy: number) => ({
    left: Math.min(left * sx, right * sx) + world.tx,
    right: Math.max(left * sx, right * sx) + world.tx,
    top: Math.min(top * sy, bottom * sy) + world.ty,
    bottom: Math.max(top * sy, bottom * sy) + world.ty,
  });
  const placements = layout?.map(({ source, target }) => ({
    source: rect(source.left, source.top, source.right, source.bottom, world.a, world.d),
    target: rect(target.left, target.top, target.right, target.bottom, world.a / absX, world.d / absY),
  }));
  return placements?.every(({ source, target }) =>
    Object.values(source).every(Number.isFinite) && Object.values(target).every(Number.isFinite) &&
    source.left < source.right && source.top < source.bottom,
  ) ? placements : null;
}

function transformSvgPathD(pathD: string, matrix: Matrix2D): string {
  const tokens = pathD.match(/[MLQCZmlqcz]|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/gu);
  if (!tokens) return pathD;
  const out: string[] = [];
  let index = 0;
  const mapPoint = (x: number, y: number): string => {
    const mx = matrix.a * x + matrix.c * y + matrix.tx;
    const my = matrix.b * x + matrix.d * y + matrix.ty;
    return `${formatSvgNumber(mx)} ${formatSvgNumber(my)}`;
  };
  while (index < tokens.length) {
    const cmd = tokens[index]!;
    index += 1;
    if (cmd === 'Z' || cmd === 'z') {
      out.push('Z');
      continue;
    }
    if (cmd === 'M' || cmd === 'L') {
      const x = Number(tokens[index++]);
      const y = Number(tokens[index++]);
      out.push(`${cmd} ${mapPoint(x, y)}`);
    } else if (cmd === 'Q') {
      const cx = Number(tokens[index++]);
      const cy = Number(tokens[index++]);
      const x = Number(tokens[index++]);
      const y = Number(tokens[index++]);
      out.push(`Q ${mapPoint(cx, cy)} ${mapPoint(x, y)}`);
    } else if (cmd === 'C') {
      const c1x = Number(tokens[index++]);
      const c1y = Number(tokens[index++]);
      const c2x = Number(tokens[index++]);
      const c2y = Number(tokens[index++]);
      const x = Number(tokens[index++]);
      const y = Number(tokens[index++]);
      out.push(`C ${mapPoint(c1x, c1y)} ${mapPoint(c2x, c2y)} ${mapPoint(x, y)}`);
    } else {
      return pathD;
    }
  }
  return out.join(' ');
}

export function diagnoseStaticScale9Fallback(
  node: Extract<FlaResolvedDisplayNode, { readonly kind: 'group' }>,
  shapeBlocks: ReadonlyMap<string, string>,
): string | null {
  const { worldTransform: world, scale9Grid } = node;
  if (!scale9Grid) return null;
  if (planStaticScale9Placement(node, shapeBlocks) !== null) return null;
  const local = node.scale9LocalTransform ?? node.localTransform;
  // Identity scale needs no 9-slice; rotated occurrences use ordinary scaling.
  if (local.b === 0 && local.c === 0) {
    if (Math.abs(local.a) === 1 && Math.abs(local.d) === 1) return null;
    if (local.a < 0 && local.d < 0) return null;
  }
  const effective = local.b !== 0 || local.c !== 0 ? local : world;
  if (effective.b !== 0 || effective.c !== 0) {
    const lenX = Math.hypot(effective.a, effective.b);
    const lenY = Math.hypot(effective.c, effective.d);
    const dot = Math.abs(effective.a * effective.c + effective.b * effective.d);
    if (lenX > 0 && lenY > 0 && dot <= 1e-4 * lenX * lenY) return null;
    return `Scale9Grid (${node.symbolLibraryItemName ?? node.groupId}): skewed transform falls back to ordinary scaling`;
  }
  const reasons = new Set<string>();
  for (const child of node.children) {
    if (child.kind === 'text') reasons.add('text');
    else if (child.kind === 'bitmap') reasons.add('bitmap');
    else if (child.kind === 'group') reasons.add('nested symbol/group');
    else if (child.kind === 'shape') {
      if (child.clipPaths?.some((clip) => !node.inheritedClipPaths?.includes(clip))) reasons.add('inner mask');
      const block = shapeBlocks.get(child.shapeId);
      const shape = block ? parseShapeAt(block) : undefined;
      if (shape?.strokeStyles.length) reasons.add('stroke');
      if (shape?.fillStyles.some((style) => !['solid', 'linear', 'radial'].includes(style.type))) reasons.add('bitmap/unsupported fill');
    }
  }
  const detail = reasons.size > 0 ? [...reasons].join(', ') : 'grid bounds outside artwork';
  return `Scale9Grid (${node.symbolLibraryItemName ?? node.groupId}): falls back to ordinary scaling (${detail})`;
}

function flattenResolvedDisplayList(
  displayList: FlaResolvedDisplayList,
  shapeBlocks: ReadonlyMap<string, string>,
  renderTargetId: string,
  visibility?: FlaSymbolVisibility,
): {
  readonly ok: true;
  readonly symbolChoices?: FlaSymbolChoices;
  readonly hiddenGroup?: ComposedLeaf['compositeGroups'][number];
  readonly leaves: readonly ComposedLeaf[];
  readonly groupCount: number;
  readonly expandedSymbolCount: number;
  readonly scale9Diagnostics: readonly string[];
} | BuildSvgFailure {
  const leaves: ComposedLeaf[] = [];
  const symbols: { name: string; id: string; leafCount: number }[] = [];
  let visibleLeaves = 0;
  let hiddenGroup: ComposedLeaf['compositeGroups'][number] | undefined;
  // Catalog target IDs are source-bound. Walk order distinguishes repeated instances at this frame.
  const scope = visibility && crypto.createHash('sha256')
    .update(JSON.stringify([renderTargetId, displayList.frameIndex])).digest('hex').slice(0, 18);
  const scale9Diagnostics = new Set<string>();
  let visited = 0;
  let groupCount = 0;
  let expandedSymbolCount = 0;
  const visit = (
    node: FlaResolvedDisplayNode,
    depth: number,
    layer: FlaResolvedDisplayLayer,
    compositeGroups: readonly Extract<FlaResolvedDisplayNode, { readonly kind: 'group' }>[] = [],
    scale9?: Scale9Placement,
  ): BuildSvgFailure | null => {
    visited += 1;
    if (visited > 100_000) {
      return { ok: false, code: 'BUDGET_EXCEEDED', message: 'Resolved display list exceeds the node budget' };
    }
    if (depth > 64) {
      return { ok: false, code: 'BUDGET_EXCEEDED', message: 'Resolved display list exceeds the recursion budget' };
    }
    if (!matrixIsFinite(node.worldTransform)) {
      return { ok: false, code: 'RENDER_FAILED', message: 'Resolved display list contains a non-finite transform' };
    }
    if (node.kind === 'group') {
      groupCount += 1;
      if (node.symbolLibraryItemName) expandedSymbolCount += 1;
      if (node.opacity !== undefined &&
          (!Number.isFinite(node.opacity) || node.opacity < 0 || node.opacity > 1)) {
        return { ok: false, code: 'RENDER_FAILED', message: 'Resolved display list contains an invalid group opacity' };
      }
      if (node.rgbTransform !== undefined && !isValidFlaDisplayListRgbTransform(node.rgbTransform)) {
        return { ok: false, code: 'RENDER_FAILED', message: 'Resolved display list contains an invalid group RGB transform' };
      }
      if (node.rgbaTransform && (node.rgbTransform || !isFlaRgbaTransform(node.rgbaTransform))) {
        return { ok: false, code: 'RENDER_FAILED', message: 'Resolved display list contains an invalid group RGBA transform' };
      }
      const firstLeaf = visibleLeaves;
      const choice = scope && node.symbolLibraryItemName && node.opacity !== 0 && !compositeGroups.some(g => g.opacity === 0)
        ? { name: node.symbolLibraryItemName.slice(-256), id: scope + visited.toString(16).padStart(6, '0'), leafCount: 0 }
        : undefined;
      if (choice) {
        symbols.push(choice);
        if (choice.id === visibility?.hiddenId) {
          // Only change paint. Preserve original geometry and measured text for Graphic framing.
          node = { ...node };
          hiddenGroup = node;
        }
      }
      const childCompositeGroups =
        node === hiddenGroup ||
        (node.opacity !== undefined && node.opacity < 1) ||
        node.rgbTransform !== undefined ||
        node.rgbaTransform !== undefined ||
        node.instanceFilters !== undefined ||
        node.blendMode !== undefined
          ? [...compositeGroups, node]
          : compositeGroups;
      const placement = node.scale9Grid ? planStaticScale9Placement(node, shapeBlocks) ?? undefined : undefined;
      if (node.scale9Grid && !placement) {
        const reason = diagnoseStaticScale9Fallback(node, shapeBlocks);
        if (reason && scale9Diagnostics.size < 32) scale9Diagnostics.add(reason);
      }
      for (const child of node.children) {
        const nestedFailure = visit(child, depth + 1, layer, childCompositeGroups, placement);
        if (nestedFailure) return nestedFailure;
      }
      if (choice) choice.leafCount = visibleLeaves - firstLeaf;
      return null;
    }
    if (visibility && !compositeGroups.some(g => g.opacity === 0)) visibleLeaves += 1;
    leaves.push({ layer, node, compositeGroups, ...(scale9 ? { scale9 } : {}) });
    return null;
  };

  for (const layer of displayList.layers) {
    for (const node of layer.children) {
      const nestedFailure = visit(node, 0, layer);
      if (nestedFailure) return nestedFailure;
    }
  }
  if (displayList.resolvedNodeCount > 100_000 || visited > displayList.resolvedNodeCount) {
    return { ok: false, code: 'BUDGET_EXCEEDED', message: 'Resolved display-list count is inconsistent or exceeds its budget' };
  }
  const symbolChoices: FlaSymbolChoices | undefined = visibility ? { items: [], truncated: false } : undefined;
  if (symbolChoices && visibility) {
    const occurrences = new Map<string, number>();
    const size = FLA_STATIC_SNAPSHOT_LIMITS.maxSymbolChoices;
    const start = (visibility.page ?? 0) * size;
    let index = 0;
    for (const { name, id, leafCount } of symbols) {
      if (!leafCount || leafCount === visibleLeaves) continue;
      const occurrence = (occurrences.get(name) ?? 0) + 1;
      occurrences.set(name, occurrence);
      if (index >= start && index < start + size) symbolChoices.items.push({ id, name, occurrence });
      else if (id === visibility.hiddenId) symbolChoices.selectedOnOtherPage = { id, name, occurrence };
      index += 1;
    }
    symbolChoices.truncated = index > start + size;
    if (visibility.hiddenId && !symbolChoices.selectedOnOtherPage && !symbolChoices.items.some(({ id }) => id === visibility.hiddenId)) {
      return { ok: false, code: 'INVALID_REQUEST', message: '当前画面找不到可单独隐藏的这个元件，请重新选择。' };
    }
  }
  return { ok: true, leaves, groupCount, expandedSymbolCount, symbolChoices, hiddenGroup, scale9Diagnostics: [...scale9Diagnostics] };
}

// Consume exactly the stitched boundaries of the compatibility drawing. Never
// project a partial set of fills, and never expose batch-owned mutable commands.
function editableLocalFills(fills: readonly ReconstructedFill[], viewBox: Rect2D): FlaShapeIR | undefined {
  if (!fills.length) return;
  const regions: FlaEditableShapeRegion[] = [];
  for (const { paint, commands } of fills) {
    if ('bitmapPath' in paint || paint.gradientType) return;
    // Match commandsToSvgPath's precision on fractional Animate edges.
    const round = (n: number) => Number.isInteger(n) ? n : Number(n.toFixed(4));
    const isolated = commands.map((c): FlaPathCommand => {
      switch (c.type) {
        case 'Z': return { type: 'Z' };
        case 'M':
        case 'L': return { type: c.type, x: round(c.x), y: round(c.y) };
        case 'Q': return { type: 'Q', cx: round(c.cx), cy: round(c.cy), x: round(c.x), y: round(c.y) };
        case 'C': return { type: 'C', c1x: round(c.c1x), c1y: round(c.c1y),
          c2x: round(c.c2x), c2y: round(c.c2y), x: round(c.x), y: round(c.y) };
      }
    });
    const contours = splitSubpathContours(isolated);
    regions.push({
      regionRef: 'ir-region-' + regions.length,
      fill: { kind: 'solid', color: paint.svgPaint, opacity: paint.opacity, fillRule: 'nonzero' },
      contours, strokes: [], bounds: computeFlaShapeRegionBounds({ contours, strokes: [] }),
    });
  }
  return { version: 1, viewBox: { ...viewBox }, regions, coveragePathData: fills.map(fill => fill.pathD) };
}

/**
 * C02 compositor for an already-resolved C01 tree. It flattens drawable leaves
 * and applies each absolute worldTransform once; group transforms are never
 * nested around descendants that already carry absolute matrices. Layers and
 * leaves are emitted in input order. The XFL adapter supplies layers in
 * back-to-front painter order, and SVG paints later siblings on top.
 */
export function buildSvgForResolvedDisplayList(input: BuildComposedSvgInput): BuildComposedSvgResult {
  const { displayList, renderTargetId, stageWidth, stageHeight, shapeBlocks, staticTextBlocks, resolveBitmapMedia } = input;
  if (!displayList || !Array.isArray(displayList.layers) || !shapeBlocks ||
      typeof shapeBlocks.get !== 'function' ||
      typeof renderTargetId !== 'string' || renderTargetId.length === 0 || renderTargetId.length > 512 ||
      typeof resolveBitmapMedia !== 'function') {
    return { ok: false, code: 'RENDER_FAILED', message: 'Invalid composed display-list input' };
  }
  if (!Number.isFinite(stageWidth) || !Number.isFinite(stageHeight) || stageWidth <= 0 || stageHeight <= 0) {
    return { ok: false, code: 'BUDGET_EXCEEDED', message: 'Stage dimensions must be finite and positive' };
  }
  const framingMode = displayList.kind === 'graphic' ? 'content' : 'stage';
  const stageOutputWidth = Math.ceil(stageWidth);
  const stageOutputHeight = Math.ceil(stageHeight);
  if (framingMode === 'stage') {
    if (stageOutputWidth > MAX_OUTPUT_WIDTH || stageOutputHeight > MAX_OUTPUT_HEIGHT) {
      return { ok: false, code: 'BUDGET_EXCEEDED', message: `Output ${stageOutputWidth}x${stageOutputHeight} exceeds budget` };
    }
    if (stageOutputWidth * stageOutputHeight > MAX_OUTPUT_PIXELS) {
      return { ok: false, code: 'BUDGET_EXCEEDED', message: `Output pixel count ${stageOutputWidth * stageOutputHeight} exceeds ${MAX_OUTPUT_PIXELS}` };
    }
  }

  const flattened = flattenResolvedDisplayList(displayList, shapeBlocks, renderTargetId, input.symbolVisibility);
  if (!flattened.ok) return flattened;

  const frameFilterIdByLayer = new Map<FlaResolvedDisplayLayer, string>();
  const frameBlurById = new Map<string, FlaDisplayListBlurFilter>();
  let maxFrameFilterExpansionX = 0;
  let maxFrameFilterExpansionY = 0;
  type CompositeGroup = Extract<FlaResolvedDisplayNode, { readonly kind: 'group' }>;
  type ResolvedTextNode = Extract<FlaResolvedDisplayNode, { readonly kind: 'text' }>;
  const instanceFilterByGroup = new Map<CompositeGroup, { id: string; x: number; y: number }>();
  const instanceFilterByTextNode = new Map<ResolvedTextNode, { id: string; x: number; y: number }>();
  const instancePrimitivesById = new Map<string, string>();
  const compileInstanceFilters = (
    filters: NonNullable<CompositeGroup['instanceFilters']>,
  ): { id: string; x: number; y: number } | null => {
    let expansionX = 0;
    let expansionY = 0;
    let source = 'SourceGraphic';
    const primitives: string[] = [];
    for (const [index, filter] of filters.entries()) {
      if (!filter.enabled) continue;
      const { blurX, blurY, distance, angle, color, alpha, strength } = filter;
      const output = 'effect' + index;
      if (filter.kind === 'colorMatrix') {
        if (!filter.matrix || filter.matrix.length !== 20 ||
            !filter.matrix.every((value) => Number.isFinite(value) && Math.abs(value) <= 1024) || filter.matrix[19]! > 0) continue;
        const values = filter.matrix.map((value, i) => formatSvgNumber(i % 5 === 4 ? value / 255 : value)).join(' ');
        primitives.push(`<feColorMatrix in="${source}" type="matrix" values="${values}" result="${output}"/>`);
        source = output;
        continue;
      }
      // Animate's screen-space blur radii are approximated as twice the SVG sigma.
      const sigmaX = blurX / 2;
      const sigmaY = blurY / 2;
      const radians = angle * Math.PI / 180;
      const dx = distance * Math.cos(radians);
      const dy = distance * Math.sin(radians);
      expansionX += Math.ceil(3 * sigmaX + Math.abs(dx));
      expansionY += Math.ceil(3 * sigmaY + Math.abs(dy));
      const blur = 'blur' + index;
      if (filter.kind === 'blur') {
        primitives.push(`<feGaussianBlur in="${source}" stdDeviation="${sigmaX} ${sigmaY}" result="${output}"/>`);
      } else if (filter.kind === 'glow' && (filter.inner || filter.knockout)) {
        let glowInput = source;
        if (filter.inner) {
          glowInput = 'inverse' + index;
          primitives.push(`<feComponentTransfer in="${source}" result="${glowInput}"><feFuncA type="linear" slope="-1" intercept="1"/></feComponentTransfer>`);
        }
        if (filter.inner && !filter.knockout) {
          const strengthMask = 'glowStrength' + index;
          const inner = 'glowInside' + index;
          const remainder = 'glowRemainder' + index;
          // Mix premultiplied colors under the source alpha. The complementary
          // weights preserve the original silhouette, including its edges.
          primitives.push(
            `<feGaussianBlur in="${glowInput}" stdDeviation="${sigmaX} ${sigmaY}" result="${blur}"/>`,
            `<feFlood flood-color="${color}" flood-opacity="${Math.min(alpha * strength, 1)}"/>`,
            `<feComposite in2="${blur}" operator="in" result="${strengthMask}"/>`,
            `<feComposite in="${strengthMask}" in2="${source}" operator="in" result="${inner}"/>`,
            `<feComposite in="${source}" in2="${strengthMask}" operator="out" result="${remainder}"/>`,
            `<feComposite in="${inner}" in2="${remainder}" operator="arithmetic" k2="1" k3="1" result="${output}"/>`,
          );
          source = output;
          continue;
        }
        const silhouette = 'silhouette' + index;
        primitives.push(
          `<feGaussianBlur in="${glowInput}" stdDeviation="${sigmaX} ${sigmaY}" result="${blur}"/>`,
          `<feComposite in="${blur}" in2="${source}" operator="${filter.inner ? 'in' : 'out'}" result="${silhouette}"/>`,
          `<feFlood flood-color="${color}" flood-opacity="${Math.min(alpha * strength, 1)}"/>`,
          `<feComposite in2="${silhouette}" operator="in" result="${output}"/>`,
        );
      } else {
        const offset = 'offset' + index;
        primitives.push(
          `<feGaussianBlur in="${source}" stdDeviation="${sigmaX} ${sigmaY}" result="${blur}"/>`,
          `<feOffset in="${blur}" dx="${formatSvgNumber(dx)}" dy="${formatSvgNumber(dy)}" result="${offset}"/>`,
          `<feFlood flood-color="${color}" flood-opacity="${Math.min(alpha * strength, 1)}"/>`,
          `<feComposite in2="${offset}" operator="in" result="shadow${index}"/>`,
          `<feMerge result="${output}"><feMergeNode in="shadow${index}"/><feMergeNode in="${source}"/></feMerge>`,
        );
      }
      source = output;
    }
    if (primitives.length === 0) return null;
    const markup = primitives.join('');
    const id = `fla-instance-filter-${crypto.createHash('sha256').update(markup).digest('hex').slice(0, 24)}`;
    instancePrimitivesById.set(id, markup);
    return { id, x: expansionX, y: expansionY };
  };
  for (const [layerIndex, layer] of displayList.layers.entries()) {
    if (!layer.frameFilter) continue;
    if (layer.frameFilter.kind === 'glow') {
      const glow = layer.frameFilter;
      if (glow.enabled !== true || !/^#[0-9a-f]{6}$/iu.test(glow.color) || glow.distance !== 0 ||
          !Number.isFinite(glow.angle) || !Number.isFinite(glow.alpha) || glow.alpha < 0 || glow.alpha > 1 ||
          ![glow.blurX, glow.blurY, glow.strength].every(value => Number.isFinite(value) && value >= 0 && value <= 255)) {
        return { ok: false, code: 'TARGET_UNSUPPORTED', message: `Layer ${layer.name} contains an invalid frame glow` };
      }
      if (!flattened.leaves.some(leaf => leaf.layer === layer)) continue;
      const effect = compileInstanceFilters([glow]);
      if (!effect) return { ok: false, code: 'TARGET_UNSUPPORTED', message: 'Cannot render frame glow.' };
      frameFilterIdByLayer.set(layer, effect.id);
      maxFrameFilterExpansionX = Math.max(maxFrameFilterExpansionX, effect.x);
      maxFrameFilterExpansionY = Math.max(maxFrameFilterExpansionY, effect.y);
      continue;
    }
    if (!isSupportedFrameBlurFilter(layer.frameFilter)) {
      return { ok: false, code: 'TARGET_UNSUPPORTED', message: `Layer ${layer.name} contains an unsupported frame filter` };
    }
    if (!flattened.leaves.some((leaf) => leaf.layer === layer)) continue;
    const filterId = `fla-frame-blur-${crypto.createHash('sha256')
      .update(`${renderTargetId}\u0000${layerIndex}`)
      .digest('hex').slice(0, 24)}`;
    frameFilterIdByLayer.set(layer, filterId);
    frameBlurById.set(filterId, layer.frameFilter);
    maxFrameFilterExpansionX = Math.max(maxFrameFilterExpansionX, Math.ceil(layer.frameFilter.blurX * 3));
    maxFrameFilterExpansionY = Math.max(maxFrameFilterExpansionY, Math.ceil(layer.frameFilter.blurY * 3));
  }

  let instanceExpansionX = 0;
  let instanceExpansionY = 0;
  for (const { node, compositeGroups } of flattened.leaves) {
    let x = 0;
    let y = 0;
    for (const group of compositeGroups) {
      if (!group.instanceFilters) continue;
      let effect = instanceFilterByGroup.get(group);
      if (!effect) {
        if (instanceFilterByGroup.size + instanceFilterByTextNode.size >= 128) {
          return { ok: false, code: 'BUDGET_EXCEEDED', message: 'Composition exceeds the instance filter group budget' };
        }
        const compiled = compileInstanceFilters(group.instanceFilters);
        if (!compiled) continue;
        effect = compiled;
        instanceFilterByGroup.set(group, effect);
      }
      x += effect.x;
      y += effect.y;
    }
    if (node.kind === 'text' && node.instanceFilters) {
      const descriptor = staticTextBlocks?.get(node.textId);
      if (descriptor && hasDrawableStaticText(descriptor) && !compositeGroups.some((group) => group.opacity === 0)) {
        let textEffect = instanceFilterByTextNode.get(node);
        if (!textEffect) {
          if (instanceFilterByGroup.size + instanceFilterByTextNode.size >= 128) {
            return { ok: false, code: 'BUDGET_EXCEEDED', message: 'Composition exceeds the instance filter group budget' };
          }
          const compiled = compileInstanceFilters(node.instanceFilters);
          if (compiled) {
            textEffect = compiled;
            instanceFilterByTextNode.set(node, textEffect);
          }
        }
        if (textEffect) {
          x += textEffect.x;
          y += textEffect.y;
        }
      }
    }
    instanceExpansionX = Math.max(instanceExpansionX, x);
    instanceExpansionY = Math.max(instanceExpansionY, y);
  }
  if (instanceExpansionX > 2048 || instanceExpansionY > 2048) {
    return { ok: false, code: 'BUDGET_EXCEEDED', message: 'Composition exceeds the cumulative instance filter expansion budget' };
  }
  const filterExpansion = {
    x: maxFrameFilterExpansionX + instanceExpansionX,
    y: maxFrameFilterExpansionY + instanceExpansionY,
  };

  const graphicBounds = framingMode === 'content' ? createBounds() : null;
  // A second bounds pass is only used when laying out static text.
  const nonTextGraphicBounds = graphicBounds && flattened.leaves.some(({ node }) => node.kind === 'text')
    ? createBounds() : null;
  const staticTextTransforms: Array<{
    readonly placeholderId: string;
    readonly worldTransform: Matrix2D;
  }> = [];
  const definitions = new Map<string, string>();
  const colorTransformFilterIdByGroup = new Map<
    Extract<FlaResolvedDisplayNode, { readonly kind: 'group' }>,
    string
  >();
  const colorTransformGroups = new Set<Extract<FlaResolvedDisplayNode, { readonly kind: 'group' }>>();
  const solidColorByGroup = new Map<CompositeGroup, FlaRgbaTransform>();
  const rgbaWarnings = new Set<string>();
  for (const leaf of flattened.leaves) {
    for (const group of leaf.compositeGroups) {
      if (group.rgbTransform || group.rgbaTransform) colorTransformGroups.add(group);
    }
  }
  for (const group of colorTransformGroups) {
    const rgba = group.rgbaTransform;
    const transform = group.rgbTransform;
    let tightBitmapCoverage = false;
    if (rgba && rgba.offsets[3] > 0) {
      const child = group.children.length === 1 ? group.children[0] : undefined;
      const block = child?.kind === 'shape' ? shapeBlocks.get(child.shapeId) : undefined;
      const shape = block ? parseShapeAt(block) : undefined;
      if (shape && !shape.issue && shape.strokeStyles.length === 0 &&
          shape.fillStyles.length === 1 && shape.fillStyles[0]?.type === 'solid') {
        solidColorByGroup.set(group, rgba);
        continue;
      }
      if (child?.kind === 'bitmap' && !group.instanceFilters?.some((filter) => filter.enabled)) {
        // A sole bitmap's own [0..w, 0..h] texel grid is exact coverage; clamping the
        // filter region to objectBoundingBox [0,0,1,1] lets interior transparent texels
        // receive positive alphaOffset without tinting surrounding canvas padding.
        tightBitmapCoverage = true;
      } else {
        rgbaWarnings.add('Alpha offset needs known coverage and was skipped for complex artwork.');
      }
    }
    const multipliers = rgba?.multipliers ?? [transform!.multiplier, transform!.multiplier, transform!.multiplier, 1];
    const offsets = rgba
      ? [rgba.offsets[0], rgba.offsets[1], rgba.offsets[2], tightBitmapCoverage ? rgba.offsets[3] : Math.min(0, rgba.offsets[3])]
      : [...(transform!.channelOffsets ?? [transform!.offset, transform!.offset, transform!.offset]), 0];
    const regionAttrs = tightBitmapCoverage
      ? 'filterUnits="objectBoundingBox" x="0" y="0" width="1" height="1"'
      : 'x="-10%" y="-10%" width="120%" height="120%"';
    const identity = (rgba
      ? [...multipliers, ...offsets, ...(tightBitmapCoverage ? [1] : [])]
      : [transform!.multiplier, ...(transform!.channelOffsets ?? [transform!.offset])])
      .map(formatSvgNumber).join('\u0000');
    const id = `fla-${rgba ? 'rgba' : 'rgb'}-transform-${crypto.createHash('sha256').update(identity, 'utf8').digest('hex').slice(0, 24)}`;
    const existingDefinition = definitions.get(id);
    const values = [
      multipliers[0]!, 0, 0, 0, offsets[0]! / 255,
      0, multipliers[1]!, 0, 0, offsets[1]! / 255,
      0, 0, multipliers[2]!, 0, offsets[2]! / 255,
      0, 0, 0, multipliers[3]!, offsets[3]! / 255,
    ].map(formatSvgNumber).join(' ');
    const definition = `<filter id="${id}" ${regionAttrs} color-interpolation-filters="sRGB"><feColorMatrix in="SourceGraphic" type="matrix" values="${values}"/></filter>`;
    if (existingDefinition && existingDefinition !== definition) {
      return { ok: false, code: 'RENDER_FAILED', message: 'RGB color-transform filter id collision detected' };
    }
    definitions.set(id, definition);
    colorTransformFilterIdByGroup.set(group, id);
  }
  const resolvedMediaByName = new Map<string, FlaStaticSnapshotBitmapMediaLookupResult>();
  const maxPathCommandsPerShape = Math.min(
    MAX_PATH_COMMANDS_PER_SHAPE,
    Math.max(0, input.maxPathCommandsPerShape ?? MAX_PATH_COMMANDS_PER_SHAPE),
  );
  const maxPathCommandsPerComposition = Math.min(
    MAX_PATH_COMMANDS_PER_COMPOSITION,
    Math.max(0, input.maxPathCommandsPerComposition ?? MAX_PATH_COMMANDS_PER_COMPOSITION),
  );
  const emittedNodes: string[] = [];
  let bitmapDefinitionBytes = 0;
  let gradientDefinitionBytes = 0;
  let clipDefinitionBytes = 0;
  let gradientStopCount = 0;
  let emittedContentBytes = 0;
  let pathCommandCount = 0;
  let shapeCount = 0;
  let bitmapInstanceCount = 0;
  let staticTextNodeCount = 0;
  let staticTextCharCount = 0;
  const staticTexts: FlaStaticTextRenderItem[] = [];
  const staticTextIdsSeen = new Set<string>();
  let skippedBitmapFillCount = 0;
  const bitmapFillDiagnostics: BuildComposedSvgSuccess['composition']['bitmapFillDiagnostics'][number][] = [];
  let catalogHasUnknownBitmapDimensions = false;
  let fillStyleCount = 0;
  let strokeStyleCount = 0;
  let styleRunCount = 0;
  let sourceEdgeCount = 0;
  let uniqueEffectiveStyleCount = 0;
  let midEdgeStyleChangeCount = 0;
  let edgeFillStyle0ReferenceCount = 0;
  let edgeFillStyle1ReferenceCount = 0;
  let edgeStrokeStyleReferenceCount = 0;
  let noFillStyle1RunCount = 0;
  let fillRegionCount = 0;
  let fillContourCount = 0;
  let fillBoundarySegmentCount = 0;
  let linearGradientCount = 0;
  let linearGradientStopCount = 0;
  let radialGradientCount = 0;
  let radialGradientStopCount = 0;
  let strokePathCount = 0;
  let strokeSegmentCount = 0;
  let styleSourceChars = 0;
  let firstFillColor: string | null = null;

  const registerGradientPaint = (paint: ReconstructedFillPaint): BuildSvgFailure | null => {
    if (paint.gradientId === null && paint.gradientDefinition === null) return null;
    if (paint.gradientId === null || paint.gradientDefinition === null) {
      return { ok: false, code: 'RENDER_FAILED', message: 'Gradient definition is incomplete' };
    }
    const existingDefinition = definitions.get(paint.gradientId);
    if (existingDefinition && existingDefinition !== paint.gradientDefinition) {
      return { ok: false, code: 'RENDER_FAILED', message: 'Gradient id collision detected' };
    }
    if (existingDefinition) return null;
    const definitionBytes = Buffer.byteLength(paint.gradientDefinition, 'utf8');
    if (gradientStopCount + paint.gradientStopCount > MAX_GRADIENT_STOPS_PER_COMPOSITION) {
      return { ok: false, code: 'BUDGET_EXCEEDED', message: 'Composition gradient-stop budget exceeded' };
    }
    if (gradientDefinitionBytes + definitionBytes > MAX_GRADIENT_DEFINITION_BYTES) {
      return { ok: false, code: 'BUDGET_EXCEEDED', message: 'Composition gradient-definition byte budget exceeded' };
    }
    if (gradientDefinitionBytes + clipDefinitionBytes + definitionBytes + bitmapDefinitionBytes + emittedContentBytes > FLA_STATIC_SNAPSHOT_LIMITS.maxSnapshotBytes) {
      return { ok: false, code: 'BUDGET_EXCEEDED', message: 'Composed SVG exceeds the output byte budget' };
    }
    definitions.set(paint.gradientId, paint.gradientDefinition);
    gradientDefinitionBytes += definitionBytes;
    gradientStopCount += paint.gradientStopCount;
    if (paint.gradientType === 'linear') {
      linearGradientCount += 1;
      linearGradientStopCount += paint.gradientStopCount;
    } else if (paint.gradientType === 'radial') {
      radialGradientCount += 1;
      radialGradientStopCount += paint.gradientStopCount;
    }
    return null;
  };

  const lookupBitmapMedia = (reference: string): FlaStaticSnapshotBitmapMediaLookupResult => {
    const cached = resolvedMediaByName.get(reference);
    if (cached) return cached;
    const result = resolveBitmapMedia(reference);
    resolvedMediaByName.set(reference, result);
    return result;
  };

  const registerBitmapDefinition = (id: string, definition: string): BuildSvgFailure | null => {
    const existing = definitions.get(id);
    if (existing) {
      return existing === definition ? null :
        { ok: false, code: 'RENDER_FAILED', message: 'Bitmap paint definition id collision detected' };
    }
    const definitionBytes = Buffer.byteLength(definition, 'utf8');
    if (gradientDefinitionBytes + clipDefinitionBytes + bitmapDefinitionBytes + emittedContentBytes +
        definitionBytes > FLA_STATIC_SNAPSHOT_LIMITS.maxSnapshotBytes) {
      return { ok: false, code: 'BUDGET_EXCEEDED', message: 'Bitmap paint exceeds the SVG byte budget' };
    }
    bitmapDefinitionBytes += definitionBytes;
    definitions.set(id, definition);
    return null;
  };

  const registerBitmapImage = (
    media: FlaStaticSnapshotBitmapMedia,
    reference: string,
  ): { readonly ok: true; readonly id: string } | BuildSvgFailure => {
    if (!media.id || !Number.isSafeInteger(media.width) || !Number.isSafeInteger(media.height) ||
        media.width <= 0 || media.height <= 0 || media.width > MAX_OUTPUT_WIDTH ||
        media.height > MAX_OUTPUT_HEIGHT || media.width * media.height > MAX_OUTPUT_PIXELS ||
        !(media.pngBytes instanceof Uint8Array) || media.pngBytes.byteLength <= 0 ||
        media.pngBytes.byteLength > FLA_STATIC_SNAPSHOT_LIMITS.maxSnapshotBytes ||
        !isPngWithExpectedDimensions(media.pngBytes, media.width, media.height)) {
      return { ok: false, code: 'RENDER_FAILED', message: `Bitmap media payload is not a bounded RGBA PNG: ${reference}` };
    }
    const mediaKey = crypto.createHash('sha256').update(media.id, 'utf8').digest('hex').slice(0, 24);
    const id = `fla-bitmap-${mediaKey}`;
    if (!definitions.has(id)) {
      const base64Length = Math.ceil(media.pngBytes.byteLength / 3) * 4;
      if (gradientDefinitionBytes + clipDefinitionBytes + bitmapDefinitionBytes + emittedContentBytes +
          base64Length + 512 > FLA_STATIC_SNAPSHOT_LIMITS.maxSnapshotBytes) {
        return { ok: false, code: 'BUDGET_EXCEEDED', message: 'Embedded PNG media exceeds the SVG byte budget' };
      }
      const dataUri = Buffer.from(media.pngBytes.buffer, media.pngBytes.byteOffset, media.pngBytes.byteLength).toString('base64');
      const failure = registerBitmapDefinition(id,
        `<image id="${id}" x="0" y="0" width="${media.width}" height="${media.height}" preserveAspectRatio="none" href="data:image/png;base64,${dataUri}"/>`);
      if (failure) return failure;
    }
    return { ok: true, id };
  };

  const registeredClips = new Map<FlaResolvedClipPath, RegisteredClip>();
  const maskWarnings = new Set(displayList.maskDiagnostics);
  let emittedLeafCount = 0;
  type RegisteredClip = { readonly ok: true; readonly id: string; readonly geometry: string };
  const clipId = (identity: string) =>
    `fla-mask-clip-${crypto.createHash('sha256').update(identity, 'utf8').digest('hex').slice(0, 24)}`;
  const registerClipDefinition = (id: string, definition: string): BuildSvgFailure | null => {
    const existing = definitions.get(id);
    if (existing) {
      return existing === definition ? null
        : { ok: false, code: 'RENDER_FAILED', message: 'Mask definition id collision detected' };
    }
    const definitionBytes = Buffer.byteLength(definition, 'utf8');
    if (clipDefinitionBytes + definitionBytes + gradientDefinitionBytes + bitmapDefinitionBytes + emittedContentBytes >
        FLA_STATIC_SNAPSHOT_LIMITS.maxSnapshotBytes) {
      return { ok: false, code: 'BUDGET_EXCEEDED', message: 'Composed SVG exceeds the output byte budget' };
    }
    definitions.set(id, definition);
    clipDefinitionBytes += definitionBytes;
    return null;
  };

  const registerClipPath = (
    clipPath: FlaResolvedClipPath,
    depth = 0,
  ): RegisteredClip | BuildSvgFailure => {
    const existing = registeredClips.get(clipPath);
    if (existing) return existing;
    if (depth >= 64 || clipPath.shapes.length > 100_000) {
      return { ok: false, code: 'BUDGET_EXCEEDED', message: 'XFL mask exceeds its nesting or geometry budget' };
    }
    const clipNodes: string[] = [];
    let clipPathByteLength = 0;
    for (const clipShape of clipPath.shapes) {
      const shapeBlock = shapeBlocks.get(clipShape.shapeId);
      if (!shapeBlock) {
        return { ok: false, code: 'TARGET_UNSUPPORTED', message: `XFL mask shape source is missing: ${clipShape.shapeId}` };
      }
      const shape = parseShapeAt(shapeBlock);
      const styleAware = buildStyleAwareShapeRepresentation(shape, clipShape.shapeId);
      if (!styleAware.ok) return styleAware;
      if (shape.edgeStrings.length === 0 || styleAware.representation.commands.length === 0) {
        return { ok: false, code: 'TARGET_UNSUPPORTED', message: `XFL mask shape has no supported filled vector geometry: ${clipShape.shapeId}` };
      }
      const reconstructed = reconstructFills(
        styleAware.representation,
        clipShape.shapeId,
        renderTargetId,
        displayList.frameIndex,
      );
      if (!reconstructed.ok) return reconstructed;
      if (reconstructed.result.fills.length === 0) {
        return { ok: false, code: 'TARGET_UNSUPPORTED', message: `XFL mask shape contains no filled vector area: ${clipShape.shapeId}` };
      }
      let enclosingId: string | undefined;
      for (const enclosure of clipShape.clipPaths ?? []) {
        const nested = registerClipPath(enclosure, depth + 1);
        if (!nested.ok) return nested;
        if (!enclosingId) {
          enclosingId = nested.id;
          continue;
        }
        const intersectionId = clipId(`${enclosingId}&${nested.id}`);
        const problem = registerClipDefinition(intersectionId,
          `<clipPath id="${intersectionId}" clipPathUnits="userSpaceOnUse" clip-path="url(#${enclosingId})">${nested.geometry}</clipPath>`);
        if (problem) return problem;
        enclosingId = intersectionId;
      }
      for (const fill of reconstructed.result.fills) {
        if ('bitmapPath' in fill.paint) {
          return { ok: false, code: 'TARGET_UNSUPPORTED', message: 'XFL bitmap-filled mask is unsupported' };
        }
        const pathBytes = Buffer.byteLength(fill.pathD, 'utf8');
        if (pathBytes <= 0 || pathBytes > MAX_EDGE_CHARS) {
          return { ok: false, code: 'BUDGET_EXCEEDED', message: 'XFL mask path exceeds the geometry byte budget' };
        }
        const attributes = `d="${fill.pathD}" transform="${matrixToSvgTransform(clipShape.worldTransform)}" fill="white" fill-rule="nonzero" clip-rule="nonzero"`;
        let clipNode = `<path ${attributes}/>`;
        if (enclosingId) {
          // The reference carries the shape transform. The clip on the use
          // therefore stays in the same world coordinates as the enclosing mask.
          const shapeId = `${clipId(attributes)}-shape`;
          const problem = registerClipDefinition(shapeId, `<path id="${shapeId}" ${attributes}/>`);
          if (problem) return problem;
          clipNode = `<use href="#${shapeId}" clip-path="url(#${enclosingId})"/>`;
        }
        clipPathByteLength += Buffer.byteLength(clipNode, 'utf8');
        if (clipPathByteLength > FLA_STATIC_SNAPSHOT_LIMITS.maxSnapshotBytes) {
          return { ok: false, code: 'BUDGET_EXCEEDED', message: 'XFL mask geometry exceeds the snapshot byte budget' };
        }
        clipNodes.push(clipNode);
      }
    }
    const geometry = clipNodes.join('');
    const id = clipId(geometry);
    const problem = registerClipDefinition(id, `<clipPath id="${id}" clipPathUnits="userSpaceOnUse">${geometry}</clipPath>`);
    if (problem) return problem;
    const result = { ok: true as const, id, geometry };
    registeredClips.set(clipPath, result);
    return result;
  };

  const appendEmittedNode = (
    node: string,
    clipPaths: readonly FlaResolvedClipPath[] = [],
  ): BuildSvgFailure | null => {
    let wrappedNode = node;
    for (const clipPath of clipPaths) {
      const registered = registerClipPath(clipPath);
      if (!registered.ok) {
        if (registered.code !== 'TARGET_UNSUPPORTED') return registered;
        maskWarnings.add(`${clipPath.sourcePath ?? '遮罩'}: ${registered.message}`);
        return null;
      }
      wrappedNode = `<g clip-path="url(#${registered.id})">${wrappedNode}</g>`;
    }
    emittedLeafCount += 1;
    const nodeBytes = Buffer.byteLength(wrappedNode, 'utf8');
    if (gradientDefinitionBytes + clipDefinitionBytes + bitmapDefinitionBytes + emittedContentBytes + nodeBytes > FLA_STATIC_SNAPSHOT_LIMITS.maxSnapshotBytes) {
      return { ok: false, code: 'BUDGET_EXCEEDED', message: 'Composed SVG exceeds the output byte budget' };
    }
    emittedNodes.push(wrappedNode);
    emittedContentBytes += nodeBytes;
    return null;
  };

  const appendCompositeGroupTag = (markup: string): BuildSvgFailure | null => {
    const markupBytes = Buffer.byteLength(markup, 'utf8');
    if (gradientDefinitionBytes + clipDefinitionBytes + bitmapDefinitionBytes + emittedContentBytes + markupBytes > FLA_STATIC_SNAPSHOT_LIMITS.maxSnapshotBytes) {
      return { ok: false, code: 'BUDGET_EXCEEDED', message: 'Composed SVG exceeds the output byte budget' };
    }
    emittedNodes.push(markup);
    emittedContentBytes += markupBytes;
    return null;
  };

  const openCompositeGroups: Array<{ group: CompositeGroup; close: string; coveredClips: number }> = [];
  let openLayer: FlaResolvedDisplayLayer | null = null;
  let openLayerFilter = false;
  let localFills: readonly ReconstructedFill[] | undefined;
  for (const { layer, node, compositeGroups, scale9 } of flattened.leaves) {
    if (openLayer !== layer) {
      while (openCompositeGroups.length > 0) {
        const closeFailure = appendCompositeGroupTag(openCompositeGroups.pop()!.close);
        if (closeFailure) return closeFailure;
      }
      if (openLayerFilter) {
        const closeFailure = appendCompositeGroupTag('</g>');
        if (closeFailure) return closeFailure;
        openLayerFilter = false;
      }
      openLayer = layer;
      const filterId = frameFilterIdByLayer.get(layer);
      if (filterId) {
        const openFailure = appendCompositeGroupTag(`<g filter="url(#${filterId})">`);
        if (openFailure) return openFailure;
        openLayerFilter = true;
      }
    }
    let sharedGroupCount = 0;
    while (sharedGroupCount < openCompositeGroups.length &&
        sharedGroupCount < compositeGroups.length &&
        openCompositeGroups[sharedGroupCount]?.group === compositeGroups[sharedGroupCount]) {
      sharedGroupCount += 1;
    }
    for (let index = openCompositeGroups.length - 1; index >= sharedGroupCount; index -= 1) {
      const closeFailure = appendCompositeGroupTag(openCompositeGroups.pop()!.close);
      if (closeFailure) return closeFailure;
    }
    for (let index = sharedGroupCount; index < compositeGroups.length; index += 1) {
      const group = compositeGroups[index]!;
      const attributes: string[] = [];
      const opacity = group === flattened.hiddenGroup ? ' opacity="0"' :
        group.opacity === undefined ? '' : ` opacity="${formatSvgNumber(group.opacity)}"`;
      const svgBlend = flaBlendModeToSvgMixBlendMode(group.blendMode);
      const blendAttr = svgBlend ? ` style="mix-blend-mode:${svgBlend}"` : '';
      const colorFilterId = colorTransformFilterIdByGroup.get(group);
      if (colorFilterId) attributes.push(`filter="url(#${colorFilterId})"`);
      const effect = instanceFilterByGroup.get(group);
      let tags = 1;
      let markup = `<g${effect ? '' : `${opacity}${blendAttr}`}${attributes.length ? ' ' + attributes.join(' ') : ''}>`;
      let coveredClips = openCompositeGroups.at(-1)?.coveredClips ?? 0;
      if (effect) {
        markup = `<g${opacity}${blendAttr} filter="url(#${effect.id})">${markup}`;
        tags += 1;
        const externalClips = group.instanceFilterClips ?? [];
        for (const clip of externalClips.slice(coveredClips)) {
          const registered = registerClipPath(clip);
          if (!registered.ok) return registered;
          markup = `<g clip-path="url(#${registered.id})">${markup}`;
          tags += 1;
        }
        coveredClips = Math.max(coveredClips, externalClips.length);
      }
      const openFailure = appendCompositeGroupTag(markup);
      if (openFailure) return openFailure;
      openCompositeGroups.push({ group, close: '</g>'.repeat(tags), coveredClips });
    }
    const leafClips = node.clipPaths?.slice(openCompositeGroups.at(-1)?.coveredClips ?? 0);

    if (node.kind === 'shape') {
      const shapeBlock = shapeBlocks.get(node.shapeId);
      if (!shapeBlock) {
        return { ok: false, code: 'RENDER_FAILED', message: `Resolved shape source not found: ${node.shapeId}` };
      }
      const shape = parseShapeAt(shapeBlock);
      const styleAware = buildStyleAwareShapeRepresentation(shape, node.shapeId);
      if (!styleAware.ok) return styleAware;
      if (shape.edgeStrings.length === 0) {
        return { ok: false, code: 'RENDER_FAILED', message: `Resolved shape has no Edge children: ${node.shapeId}` };
      }
      const representation = styleAware.representation;
      const commands = representation.commands;
      if (commands.length === 0) {
        return { ok: false, code: 'RENDER_FAILED', message: `Resolved shape has no decoded path: ${node.shapeId}` };
      }
      fillStyleCount += representation.fillStyles.length;
      strokeStyleCount += representation.strokeStyles.length;
      styleRunCount += representation.styleRuns.length;
      sourceEdgeCount += shape.edgeStrings.length;
      midEdgeStyleChangeCount += representation.styleChanges.length;
      for (const reference of representation.edgeReferences) {
        if (reference.fillStyle0 !== null) edgeFillStyle0ReferenceCount += 1;
        if (reference.fillStyle1 !== null) edgeFillStyle1ReferenceCount += 1;
        if (reference.strokeStyle !== null) edgeStrokeStyleReferenceCount += 1;
      }
      noFillStyle1RunCount += representation.styleRuns
        .filter((run) => run.fillStyle1 === null).length;
      styleSourceChars += representation.styleSourceChars;
      if (fillStyleCount + strokeStyleCount > MAX_STYLE_ENTRIES_PER_COMPOSITION) {
        return { ok: false, code: 'BUDGET_EXCEEDED', message: 'Composition style-entry budget exceeded' };
      }
      if (styleSourceChars > MAX_STYLE_SOURCE_CHARS_PER_COMPOSITION) {
        return { ok: false, code: 'BUDGET_EXCEEDED', message: 'Composition style-source budget exceeded' };
      }
      if (commands.length > maxPathCommandsPerShape) {
        return { ok: false, code: 'BUDGET_EXCEEDED', message: `Shape ${node.shapeId} path-command budget exceeded` };
      }
      if (pathCommandCount + commands.length > maxPathCommandsPerComposition) {
        return { ok: false, code: 'BUDGET_EXCEEDED', message: 'Composition path-command budget exceeded' };
      }
      if (scale9) {
        for (const bounds of [graphicBounds, nonTextGraphicBounds]) {
          if (!bounds) continue;
          for (const { target } of scale9) {
            includePoint(bounds, { x: target.left, y: target.top });
            includePoint(bounds, { x: target.right, y: target.bottom });
          }
        }
      } else if (graphicBounds && !includeTransformedPathBounds(graphicBounds, commands, node.worldTransform)) {
        return { ok: false, code: 'BUDGET_EXCEEDED', message: `Graphic Shape bounds are not finite: ${node.shapeId}` };
      }
      if (nonTextGraphicBounds && !scale9) {
        includeTransformedPathBounds(nonTextGraphicBounds, commands, node.worldTransform);
      }
      const reconstructed = reconstructFills(
        representation,
        node.shapeId,
        renderTargetId,
        displayList.frameIndex,
      );
      if (!reconstructed.ok) return reconstructed;
      if (fillBoundarySegmentCount + reconstructed.result.boundarySegmentCount > MAX_FILL_BOUNDARY_SEGMENTS_PER_COMPOSITION) {
        return { ok: false, code: 'BUDGET_EXCEEDED', message: 'Composition fill-boundary segment budget exceeded' };
      }
      fillBoundarySegmentCount += reconstructed.result.boundarySegmentCount;
      fillContourCount += reconstructed.result.contourCount;
      if (input.captureLocalShape && flattened.leaves.length === 1 && !layer.frameFilter &&
          !scale9 && !leafClips?.length && !compositeGroups.length && !representation.strokeStyles.length &&
          matrixToSvgTransform(node.worldTransform) === 'matrix(1 0 0 1 0 0)') {
        localFills = reconstructed.result.fills;
      }
      for (const fill of reconstructed.result.fills) {
        const { paint } = fill;
        const pathBytes = Buffer.byteLength(fill.pathD, 'utf8');
        if (pathBytes > MAX_EDGE_CHARS) {
          return { ok: false, code: 'BUDGET_EXCEEDED', message: 'Composed SVG path exceeds the geometry byte budget' };
        }
        if ('bitmapPath' in paint) {
          const resolution = lookupBitmapMedia(paint.bitmapPath);
          if (!resolution.ok) {
            skippedBitmapFillCount += 1;
            if (bitmapFillDiagnostics.length < 64) {
              bitmapFillDiagnostics.push({
                shapeId: node.shapeId, fillStyleIndex: fill.style.index, reason: resolution.reason,
              });
            }
            continue;
          }
          const media = resolution.media;
          if (input.metadataOnlyBitmaps && !media.pngBytes) {
            // The catalog can validate fill geometry before the bitmap is decoded.
            const outline = `<path d="${fill.pathD}" fill="none"/>`;
            const failure = appendEmittedNode(outline, leafClips);
            if (failure) return failure;
            fillRegionCount += 1;
            continue;
          }
          const image = registerBitmapImage(media, paint.bitmapPath);
          if (!image.ok) return image;
          const bitmapTransform = matrixToSvgTransform(paint.matrix);
          const sampling = paint.smoothing ? '' : ' image-rendering="pixelated"';
          const shapeTransform = matrixToSvgTransform(node.worldTransform);
          let markup: string;
          if (paint.clipped) {
            const clipId = 'fla-bitmap-clip-' + crypto.createHash('sha256').update(fill.pathD).digest('hex').slice(0, 24);
            const clip = `<clipPath id="${clipId}" clipPathUnits="userSpaceOnUse"><path d="${fill.pathD}" clip-rule="nonzero"/></clipPath>`;
            const failure = registerBitmapDefinition(clipId, clip);
            if (failure) return failure;
            markup = `<g transform="${shapeTransform}"><g clip-path="url(#${clipId})"><use href="#${image.id}" transform="${bitmapTransform}"${sampling}/></g></g>`;
          } else {
            const identity = JSON.stringify([image.id, bitmapTransform, paint.smoothing]);
            const patternId = 'fla-bitmap-pattern-' + crypto.createHash('sha256').update(identity).digest('hex').slice(0, 24);
            const pattern = `<pattern id="${patternId}" patternUnits="userSpaceOnUse" width="${media.width}" height="${media.height}" patternTransform="${bitmapTransform}"><use href="#${image.id}"${sampling}/></pattern>`;
            const failure = registerBitmapDefinition(patternId, pattern);
            if (failure) return failure;
            markup = `<path d="${fill.pathD}" transform="${shapeTransform}" fill="url(#${patternId})" stroke="none" fill-rule="nonzero"/>`;
          }
          const failure = appendEmittedNode(markup, leafClips);
          if (failure) return failure;
          fillRegionCount += 1;
          continue;
        }
        let artwork: string;
        if (scale9 && paint.gradientType && paint.gradientId && paint.gradientDefinition && paint.gradientMatrix) {
          // Separate 9-slice vector geometry from gradient fill mapping (AIR/Animate semantics):
          // gradient maps continuously once across the overall scaled target bounds rather than
          // being piecewise-warped differently inside each of the 9 <svg viewBox> zones.
          const sourceMinX = Math.min(...scale9.map((slice) => slice.source.left));
          const sourceMinY = Math.min(...scale9.map((slice) => slice.source.top));
          const targetMinX = Math.min(...scale9.map((slice) => slice.target.left));
          const targetMinY = Math.min(...scale9.map((slice) => slice.target.top));
          const overallOffset: Matrix2D = {
            a: 1, b: 0, c: 0, d: 1,
            tx: targetMinX - sourceMinX,
            ty: targetMinY - sourceMinY,
          };
          const stageGradientMatrix = multiplyAffineMatrices(
            overallOffset,
            multiplyAffineMatrices(node.worldTransform, paint.gradientMatrix),
          );
          const stageGradientTransform = matrixToSvgTransform(stageGradientMatrix);
          const stageGradientHash = crypto.createHash('sha256')
            .update(`${paint.gradientId}\u0000${stageGradientTransform}`, 'utf8')
            .digest('hex')
            .slice(0, 16);
          const stageGradientId = `${paint.gradientId}-s9-${stageGradientHash}`;
          const stageGradientDef = paint.gradientDefinition
            .replace(`id="${paint.gradientId}"`, `id="${stageGradientId}"`)
            .replace(/gradientTransform="[^"]*"/u, `gradientTransform="${stageGradientTransform}"`);
          const stageGradFailure = registerGradientPaint({
            ...paint,
            svgPaint: `url(#${stageGradientId})`,
            gradientId: stageGradientId,
            gradientDefinition: stageGradientDef,
          });
          if (stageGradFailure) return stageGradFailure;
          const sliceNodes: string[] = [];
          for (const { source, target } of scale9) {
            const width = target.right - target.left;
            const height = target.bottom - target.top;
            if (width <= 0 || height <= 0) continue;
            const sx = width / (source.right - source.left);
            const sy = height / (source.bottom - source.top);
            const sliceAffine: Matrix2D = {
              a: sx,
              b: 0,
              c: 0,
              d: sy,
              tx: target.left - source.left * sx,
              ty: target.top - source.top * sy,
            };
            const sliceToStage = multiplyAffineMatrices(sliceAffine, node.worldTransform);
            const transformedD = transformSvgPathD(fill.pathD, sliceToStage);
            const rectMarkup = `<rect x="${formatSvgNumber(target.left)}" y="${formatSvgNumber(target.top)}" width="${formatSvgNumber(width)}" height="${formatSvgNumber(height)}"/>`;
            const sliceClipId = `fla-s9-clip-${crypto.createHash('sha256').update(rectMarkup, 'utf8').digest('hex').slice(0, 20)}`;
            const clipFailure = registerClipDefinition(
              sliceClipId,
              `<clipPath id="${sliceClipId}" clipPathUnits="userSpaceOnUse">${rectMarkup}</clipPath>`,
            );
            if (clipFailure) return clipFailure;
            sliceNodes.push(
              `<g clip-path="url(#${sliceClipId})"><path d="${transformedD}" fill="url(#${stageGradientId})" fill-opacity="${formatSvgNumber(paint.opacity)}" stroke="none" fill-rule="nonzero"/></g>`,
            );
          }
          artwork = sliceNodes.join('');
        } else {
          const gradientFailure = registerGradientPaint(paint);
          if (gradientFailure) return gradientFailure;
          let fillColor = paint.svgPaint;
          let fillOpacity = paint.opacity;
          const ownColor = solidColorByGroup.get(compositeGroups.at(-1)!);
          if (ownColor) {
            const raw = fillColor.slice(1);
            const hex = raw.length <= 4 ? [...raw].map((char) => char + char).join('') : raw;
            const rgb = [0, 2, 4].map((index) => Number.parseInt(hex.slice(index, index + 2), 16));
            const alpha = (hex.length === 8 ? Number.parseInt(hex.slice(6), 16) : 255) * fillOpacity;
            const channels = applyFlaRgbaTransform([rgb[0]!, rgb[1]!, rgb[2]!, alpha], ownColor);
            fillColor = '#' + channels.slice(0, 3).map((value) => Math.round(value).toString(16).padStart(2, '0')).join('');
            fillOpacity = channels[3] / 255;
          }
          const pathNode = `<path d="${fill.pathD}" transform="${matrixToSvgTransform(node.worldTransform)}" fill="${fillColor}" fill-opacity="${formatSvgNumber(fillOpacity)}" stroke="none" fill-rule="nonzero"/>`;
          artwork = scale9 ? scale9.map(({ source, target }) => {
            const width = target.right - target.left;
            const height = target.bottom - target.top;
            if (width <= 0 || height <= 0) return '';
            const viewBox = [source.left, source.top, source.right - source.left, source.bottom - source.top].join(' ');
            return `<svg x="${target.left}" y="${target.top}" width="${width}" height="${height}" viewBox="${viewBox}" preserveAspectRatio="none" overflow="hidden">${pathNode}</svg>`;
          }).join('') : pathNode;
          if (firstFillColor === null) firstFillColor = ownColor ? fillColor : paint.firstColor;
        }
        const appendFailure = appendEmittedNode(artwork, leafClips);
        if (appendFailure) return appendFailure;
        fillRegionCount += 1;
        if (firstFillColor === null) firstFillColor = paint.firstColor;
      }
      const strokeCommandBudget = {
        remaining: Math.min(
          maxPathCommandsPerShape - commands.length,
          maxPathCommandsPerComposition - (pathCommandCount + commands.length),
        ),
      };
      const reconstructedStrokes = reconstructSolidStrokes(
        representation,
        node.shapeId,
        renderTargetId,
        displayList.frameIndex,
        strokeCommandBudget,
      );
      if (!reconstructedStrokes.ok) return reconstructedStrokes;
      uniqueEffectiveStyleCount += reconstructed.result.fills.length + reconstructedStrokes.result.length;
      const shapeStrokeSegmentCount = reconstructedStrokes.result
        .reduce((total, stroke) => total + stroke.segmentCount, 0);
      if (strokeSegmentCount + shapeStrokeSegmentCount > MAX_STROKE_SEGMENTS_PER_COMPOSITION) {
        return { ok: false, code: 'BUDGET_EXCEEDED', message: 'Composition stroke-segment budget exceeded' };
      }
      strokeSegmentCount += shapeStrokeSegmentCount;
      for (const stroke of reconstructedStrokes.result) {
        const style = stroke.rendererStyle;
        if (style.gradientPaint) {
          const gradientFailure = registerGradientPaint(style.gradientPaint);
          if (gradientFailure) return gradientFailure;
        }
        const expansion = strokeBoundsExpansion(style, node.worldTransform);
        if (!expansion) {
          return { ok: false, code: 'BUDGET_EXCEEDED', message: `Graphic stroke bounds are not finite: ${node.shapeId}` };
        }
        for (const path of stroke.paths) {
          if (path.filledOutline) {
            if (graphicBounds && !includeTransformedPathBounds(graphicBounds, path.commands, node.worldTransform)) {
              return { ok: false, code: 'BUDGET_EXCEEDED', message: `Graphic variable-width stroke bounds are not finite: ${node.shapeId}` };
            }
            if (nonTextGraphicBounds) {
              includeTransformedPathBounds(nonTextGraphicBounds, path.commands, node.worldTransform);
            }
            const pathBytes = Buffer.byteLength(path.pathD, 'utf8');
            if (pathBytes > MAX_EDGE_CHARS) {
              return { ok: false, code: 'BUDGET_EXCEEDED', message: 'Composed SVG path exceeds the geometry byte budget' };
            }
            const strokePaint = style.gradientPaint?.svgPaint ?? style.color;
            const pathNode = `<path d="${path.pathD}" transform="${matrixToSvgTransform(node.worldTransform)}" fill="${strokePaint}" fill-opacity="${formatSvgNumber(style.opacity)}" stroke="none" fill-rule="nonzero"/>`;
            const appendFailure = appendEmittedNode(pathNode, leafClips);
            if (appendFailure) return appendFailure;
            pathCommandCount += path.commands.length;
            strokePathCount += 1;
            continue;
          }
          if (graphicBounds) {
            const strokePathBounds = createBounds();
            if (!includeTransformedPathBounds(strokePathBounds, path.commands, node.worldTransform) ||
                !includeExpandedStrokeBounds(graphicBounds, strokePathBounds, expansion)) {
              return { ok: false, code: 'BUDGET_EXCEEDED', message: `Graphic stroke bounds are not finite: ${node.shapeId}` };
            }
            if (nonTextGraphicBounds) {
              includeExpandedStrokeBounds(nonTextGraphicBounds, strokePathBounds, expansion);
            }
          }
          const pathD = style.scaleMode === 'horizontal'
            ? transformCommandsForHorizontalStroke(path.commands, node.worldTransform)
            : path.pathD;
          if (pathD === null) {
            return { ok: false, code: 'BUDGET_EXCEEDED', message: `Graphic horizontal stroke coordinates are not finite: ${node.shapeId}` };
          }
          const pathBytes = Buffer.byteLength(pathD, 'utf8');
          if (pathBytes > MAX_EDGE_CHARS) {
            return { ok: false, code: 'BUDGET_EXCEEDED', message: 'Composed SVG path exceeds the geometry byte budget' };
          }
          const transformAttribute = style.scaleMode === 'normal'
            ? ` transform="${matrixToSvgTransform(node.worldTransform)}"`
            : '';
          const strokePaint = style.gradientPaint?.svgPaint ?? style.color;
          const dash = style.dash ? ' stroke-dasharray="' + style.dash.map(formatSvgNumber).join(' ') + '"' : '';
          const pathNode = `<path d="${pathD}"${transformAttribute}${dash} fill="none" stroke="${strokePaint}" stroke-opacity="${formatSvgNumber(style.opacity)}" stroke-width="${formatSvgNumber(expansion.width)}" stroke-linecap="${style.cap}" stroke-linejoin="${style.join}" stroke-miterlimit="${formatSvgNumber(style.miterLimit)}"/>`;
          const appendFailure = appendEmittedNode(pathNode, leafClips);
          if (appendFailure) return appendFailure;
          strokePathCount += 1;
        }
      }
      pathCommandCount += commands.length;
      shapeCount += 1;
      continue;
    }

    if (node.kind === 'text') {
      const descriptor = staticTextBlocks?.get(node.textId);
      if (!descriptor) {
        return { ok: false, code: 'RENDER_FAILED', message: `Resolved static text source not found: ${node.textId}` };
      }
      if (!hasDrawableStaticText(descriptor) || compositeGroups.some((group) => group.opacity === 0)) continue;
      staticTextNodeCount += 1;
      if (staticTextNodeCount > FLA_STATIC_TEXT_LIMITS.maxTextNodesPerComposition) {
        return { ok: false, code: 'BUDGET_EXCEEDED', message: `Composition static text node budget (${FLA_STATIC_TEXT_LIMITS.maxTextNodesPerComposition}) exceeded` };
      }
      const nodeCharCount = descriptor.runs.reduce((sum, run) => sum + run.characters.length, 0);
      staticTextCharCount += nodeCharCount;
      if (staticTextCharCount > FLA_STATIC_TEXT_LIMITS.maxCharsPerComposition) {
        return { ok: false, code: 'BUDGET_EXCEEDED', message: `Composition static text character budget (${FLA_STATIC_TEXT_LIMITS.maxCharsPerComposition}) exceeded` };
      }
      if (countExplicitStaticTextLines(descriptor) > FLA_STATIC_TEXT_LIMITS.maxLinesPerText) {
        return { ok: false, code: 'BUDGET_EXCEEDED', message: `Static text exceeds maximum ${FLA_STATIC_TEXT_LIMITS.maxLinesPerText} lines` };
      }
      const estimatedLayout = layoutFlaStaticText(descriptor);
      if (graphicBounds && !includeTransformedRectBounds(graphicBounds, estimatedLayout.bounds, node.worldTransform)) {
        return { ok: false, code: 'BUDGET_EXCEEDED', message: `Graphic static text bounds are not finite: ${node.textId}` };
      }
      const worldScale = Math.max(
        Math.hypot(node.worldTransform.a, node.worldTransform.b),
        Math.hypot(node.worldTransform.c, node.worldTransform.d),
      );
      const scaleHint = Math.min(4, Math.max(2, Math.ceil((Number.isFinite(worldScale) ? worldScale : 1) * 2) / 2));
      const placeholderId = `fla-text-${crypto.createHash('sha256')
        .update(`${node.textId}\u0000${scaleHint}`, 'utf8')
        .digest('hex')
        .slice(0, 24)}`;
      if (!staticTextIdsSeen.has(placeholderId)) {
        staticTextIdsSeen.add(placeholderId);
        const placeholderTag =
          `<image id="${placeholderId}" x="${formatSvgNumber(estimatedLayout.bounds.x)}" y="${formatSvgNumber(estimatedLayout.bounds.y)}" ` +
          `width="${formatSvgNumber(estimatedLayout.bounds.width)}" height="${formatSvgNumber(estimatedLayout.bounds.height)}" ` +
          `preserveAspectRatio="none" href="data:image/png;base64,${FLA_STATIC_TEXT_PLACEHOLDER_BASE64}"/>`;
        const defFailure = registerBitmapDefinition(placeholderId, placeholderTag);
        if (defFailure) return defFailure;
        staticTexts.push({ placeholderId, descriptor, scaleHint });
      }
      if (framingMode === 'content') {
        staticTextTransforms.push({ placeholderId, worldTransform: node.worldTransform });
      }
      const useNode = `<use href="#${placeholderId}" transform="${matrixToSvgTransform(node.worldTransform)}"/>`;
      const textEffect = instanceFilterByTextNode.get(node);
      const emittedTextNode = textEffect ? `<g filter="url(#${textEffect.id})">${useNode}</g>` : useNode;
      const appendFailure = appendEmittedNode(emittedTextNode, leafClips);
      if (appendFailure) return appendFailure;
      continue;
    }

    bitmapInstanceCount += 1;
    const resolution = lookupBitmapMedia(node.libraryItemName);
    if (!resolution.ok) {
      const reason = resolution.reason === 'ambiguous' ? 'is ambiguous' : 'was not found';
      return {
        ok: false,
        code: 'TARGET_UNSUPPORTED',
        message: `Bitmap media reference ${reason}: ${node.libraryItemName}`,
      };
    }
    const media = resolution.media;
    if (input.metadataOnlyBitmaps && !media.pngBytes) {
      // Keep clip/geometry capability checks active without embedding image data.
      if (media.width === 0 || media.height === 0) {
        catalogHasUnknownBitmapDimensions = true;
      } else if (graphicBounds && !includeTransformedBitmapBounds(graphicBounds, media.width, media.height, node.worldTransform)) {
        return { ok: false, code: 'BUDGET_EXCEEDED', message: 'Graphic bitmap bounds are not finite' };
      }
      const appendFailure = appendEmittedNode('<g/>', leafClips);
      if (appendFailure) return appendFailure;
      continue;
    }
    const image = registerBitmapImage(media, node.libraryItemName);
    if (!image.ok) return image;
    if (graphicBounds && !includeTransformedBitmapBounds(graphicBounds, media.width, media.height, node.worldTransform)) {
      return { ok: false, code: 'BUDGET_EXCEEDED', message: `Graphic bitmap bounds are not finite: ${node.libraryItemName}` };
    }
    if (nonTextGraphicBounds) {
      includeTransformedBitmapBounds(nonTextGraphicBounds, media.width, media.height, node.worldTransform);
    }
    const useNode = `<use href="#${image.id}" transform="${matrixToSvgTransform(node.worldTransform)}"/>`;
    const appendFailure = appendEmittedNode(useNode, leafClips);
    if (appendFailure) return appendFailure;
  }

  while (openCompositeGroups.length > 0) {
    const closeFailure = appendCompositeGroupTag(openCompositeGroups.pop()!.close);
    if (closeFailure) return closeFailure;
  }

  if (openLayerFilter) {
    const closeFailure = appendCompositeGroupTag('</g>');
    if (closeFailure) return closeFailure;
  }

  const graphicViewport = graphicBounds
    ? createGraphicViewport(graphicBounds, filterExpansion)
    : null;
  const blankGraphic = framingMode === 'content' && flattened.leaves.length === 0;
  if (framingMode === 'content' && !graphicViewport && !blankGraphic && !catalogHasUnknownBitmapDimensions) {
    return { ok: false, code: 'RENDER_FAILED', message: 'Graphic has no finite drawable content bounds' };
  }
  // A truly blank Graphic frame has no content bounds to frame. Represent it
  // as a bounded transparent pixel so it remains a valid authored state.
  const width = graphicViewport?.outputWidth ?? (blankGraphic ? 1 : stageOutputWidth);
  const height = graphicViewport?.outputHeight ?? (blankGraphic ? 1 : stageOutputHeight);
  const viewBox = graphicViewport?.viewBox ?? (blankGraphic
    ? { x: 0, y: 0, width: 1, height: 1 }
    : input.stageViewBox ?? { x: 0, y: 0, width: stageOutputWidth, height: stageOutputHeight });
  const contentBounds = graphicViewport?.contentBounds ?? null;
  const formatRect = (rect: Rect2D): string =>
    `${formatSvgNumber(rect.x)} ${formatSvgNumber(rect.y)} ${formatSvgNumber(rect.width)} ${formatSvgNumber(rect.height)}`;
  const title = escapeXmlText(displayList.sourceName);
  const frameBlurDefinitions = [...frameBlurById.entries()].map(([id, filter]) =>
    `<filter id="${id}" filterUnits="userSpaceOnUse" primitiveUnits="userSpaceOnUse" ` +
    `x="${formatSvgNumber(viewBox.x)}" y="${formatSvgNumber(viewBox.y)}" ` +
    `width="${formatSvgNumber(viewBox.width)}" height="${formatSvgNumber(viewBox.height)}" ` +
    `color-interpolation-filters="sRGB"><feGaussianBlur in="SourceGraphic" ` +
    `stdDeviation="${formatSvgNumber(filter.blurX)} ${formatSvgNumber(filter.blurY)}"/></filter>`);
  const instanceRegion = framingMode === 'content' ? viewBox : {
    x: viewBox.x - instanceExpansionX,
    y: viewBox.y - instanceExpansionY,
    width: viewBox.width + 2 * instanceExpansionX,
    height: viewBox.height + 2 * instanceExpansionY,
  };
  const instanceDefinitions = [...instancePrimitivesById].map(([id, primitives]) =>
    `<filter id="${id}" filterUnits="userSpaceOnUse" primitiveUnits="userSpaceOnUse" ` +
    `x="${formatSvgNumber(instanceRegion.x)}" y="${formatSvgNumber(instanceRegion.y)}" ` +
    `width="${formatSvgNumber(instanceRegion.width)}" height="${formatSvgNumber(instanceRegion.height)}" ` +
    `color-interpolation-filters="sRGB">${primitives}</filter>`);
  const allDefinitions = [...definitions.values(), ...frameBlurDefinitions, ...instanceDefinitions];
  const defs = allDefinitions.length > 0 ? `<defs>${allDefinitions.join('')}</defs>` : '';
  const svg = `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${formatRect(viewBox)}" width="${width}" height="${height}">` +
    `<title>FLA composed snapshot — ${title}</title>` +
    `<desc>kind=${displayList.kind} frame=${displayList.frameIndex} resolvedNodes=${displayList.resolvedNodeCount} drawableLeaves=${flattened.leaves.length} groups=${flattened.groupCount} expandedSymbols=${flattened.expandedSymbolCount} bitmapInstances=${bitmapInstanceCount} shapes=${shapeCount} fillStyles=${fillStyleCount} strokeStyles=${strokeStyleCount} styleRuns=${styleRunCount} styleChanges=${midEdgeStyleChangeCount} pathCommands=${pathCommandCount} edgeFillStyle0Refs=${edgeFillStyle0ReferenceCount} edgeFillStyle1Refs=${edgeFillStyle1ReferenceCount} edgeStrokeStyleRefs=${edgeStrokeStyleReferenceCount} noFillStyle1Runs=${noFillStyle1RunCount} fillRegions=${fillRegionCount} fillContours=${fillContourCount} fillBoundarySegments=${fillBoundarySegmentCount} linearGradients=${linearGradientCount} linearGradientStops=${linearGradientStopCount} radialGradients=${radialGradientCount} radialGradientStops=${radialGradientStopCount} strokePaths=${strokePathCount} strokeSegments=${strokeSegmentCount} framing=${framingMode} viewBox=${formatRect(viewBox)} output=${width}x${height}${skippedBitmapFillCount ? ` skippedBitmapFills=${skippedBitmapFillCount}` : ''}${contentBounds ? ` contentBounds=${formatRect(contentBounds)} padding=${GRAPHIC_CONTENT_PADDING}` : ''}</desc>` +
    defs + emittedNodes.join('') + '</svg>\n';
  const svgByteLength = Buffer.byteLength(svg, 'utf8');
  if (svgByteLength > FLA_STATIC_SNAPSHOT_LIMITS.maxSnapshotBytes) {
    return { ok: false, code: 'BUDGET_EXCEEDED', message: 'Composed SVG exceeds the output byte budget' };
  }
  const ikPoseWarning = displayList.ikPoseDiagnostics?.join('；').slice(0, 500);
  const projectionWarning = [...(displayList.projectionDiagnostics ?? []), ...flattened.scale9Diagnostics, ...rgbaWarnings].join('；').slice(0, 500);
  if ((maskWarnings.size || ikPoseWarning || projectionWarning) && emittedLeafCount === 0) {
    return { ok: false, code: 'TARGET_UNSUPPORTED', message: [...maskWarnings, ikPoseWarning, projectionWarning].filter(Boolean).join('；').slice(0, 500) };
  }
  const graphicFraming: FlaStaticTextGraphicFraming | undefined =
    framingMode === 'content' && staticTexts.length > 0
      ? {
          nonTextBounds:
            nonTextGraphicBounds &&
            [nonTextGraphicBounds.minX, nonTextGraphicBounds.minY, nonTextGraphicBounds.maxX, nonTextGraphicBounds.maxY].every(Number.isFinite)
              ? {
                  minX: nonTextGraphicBounds.minX,
                  minY: nonTextGraphicBounds.minY,
                  maxX: nonTextGraphicBounds.maxX,
                  maxY: nonTextGraphicBounds.maxY,
                }
              : null,
          textTransforms: staticTextTransforms,
          filterExpansion,
          padding: GRAPHIC_CONTENT_PADDING,
        }
      : undefined;
  return {
    ok: true,
    svg,
    width,
    height,
    pixelCount: width * height,
    pathCommandCount,
    firstFillColor,
    hasRenderablePath: fillRegionCount > 0 || strokePathCount > 0,
    ...(localFills && { localShape: editableLocalFills(localFills, viewBox) }),
    ...(flattened.symbolChoices ? { symbolChoices: flattened.symbolChoices } : {}),
    ...(maskWarnings.size ? { maskWarning: [...maskWarnings].join('；').slice(0, 500) } : {}),
    ...(ikPoseWarning ? { ikPoseWarning } : {}),
    ...(projectionWarning ? { projectionWarning } : {}),
    ...(displayList.sourceLayerEvidence ? { sourceLayerEvidence: displayList.sourceLayerEvidence } : {}),
    ...(staticTexts.length > 0 ? { staticTexts } : {}),
    ...(instanceDefinitions.length > 0 ? { hasInstanceFilters: true } : {}),
    ...([...colorTransformGroups].some((group) => group.rgbTransform?.channelOffsets !== undefined || group.rgbaTransform)
      ? { hasPerChannelColorTransform: true } : {}),
    ...(graphicFraming ? { graphicFraming } : {}),
    composition: {
      resolvedNodeCount: displayList.resolvedNodeCount,
      bitmapInstanceCount,
      skippedBitmapFillCount,
      bitmapFillDiagnostics,
      shapeCount,
      fillStyleCount,
      strokeStyleCount,
      styleRunCount,
      sourceEdgeCount,
      rawStyleRunCount: styleRunCount,
      uniqueEffectiveStyleCount,
      postReconstructionFillCount: fillRegionCount,
      postReconstructionStrokePathCount: strokePathCount,
      svgByteLength,
      midEdgeStyleChangeCount,
      pathCommandCount,
      edgeFillStyle0ReferenceCount,
      edgeFillStyle1ReferenceCount,
      edgeStrokeStyleReferenceCount,
      noFillStyle1RunCount,
      fillRegionCount,
      fillContourCount,
      fillBoundarySegmentCount,
      linearGradientCount,
      linearGradientStopCount,
      radialGradientCount,
      radialGradientStopCount,
      strokePathCount,
      strokeSegmentCount,
      groupCount: flattened.groupCount,
      expandedSymbolCount: flattened.expandedSymbolCount,
      framing: {
        mode: framingMode,
        contentBounds,
        viewBox,
        padding: graphicViewport ? GRAPHIC_CONTENT_PADDING : 0,
        outputWidth: width,
        outputHeight: height,
      },
    },
  };
}
