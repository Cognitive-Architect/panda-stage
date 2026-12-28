// @ts-nocheck -- sandbox XFL inspection & bitmap-hydration parser; Main's display-list adapter owns vector/shape/tween rendering (C01-C #1622).
import JSZip from 'jszip';
import pako from 'pako';
import type {
  FLADocument, Timeline, Layer, Frame, FrameSound, DisplayElement,
  SymbolInstance, VideoInstance, BitmapInstance, TextInstance, Shape,
  Matrix, Symbol, BitmapItem, SoundItem, VideoItem, Point, Tween,
} from './types';
import { normalizePath, setWithNormalizedPath, hasWithNormalizedPath, getFilename } from './path-utils';
import { multiplyAffineMatrices } from '../../../shared/affine-matrix';
import { xflDefinitionSymbolType } from '../../../shared/fla-xfl-symbol-type';
// Debug flag - enabled via ?debug=true URL parameter or setParserDebug(true)
let DEBUG = typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('debug') === 'true';

// Export setter for testing
export function setParserDebug(value: boolean): void {
  DEBUG = value;
}

export type ProgressCallback = (message: string) => void;
export type SkipCheckCallback = () => boolean;

// Ported from lifeart/fla-viewer ParseOptions.structureOnly (b14fa1d).
export interface ParseOptions {
  structureOnly?: boolean;
  skipAudio?: boolean;
}

/** Share the opened archive across operations without sharing a parser's mutable state. */
export class FLAArchive {
  private constructor(readonly zip: JSZip) {}

  static async open(bytes: Uint8Array, progress: ProgressCallback): Promise<FLAArchive> {
    progress('Extracting archive...');
    return new FLAArchive(await JSZip.loadAsync(bytes));
  }
}

export class FLAParser {
  private zip: JSZip | null = null;
  private symbolCache: Map<string, Symbol> = new Map();
  private parser = new DOMParser();
  private lastYieldTime = 0;

  // Panda adapter hook for authored XFL metadata that the legacy parser defaults erase.
  constructor(private readonly onXflSymbol?: (
    symbol: Symbol | SymbolInstance, source: globalThis.Element, libraryFilename?: string,
  ) => void) {}

  // Yield to browser if more than 50ms has passed since last yield
  private async yieldIfNeeded(): Promise<void> {
    const now = performance.now();
    if (now - this.lastYieldTime > 50) {
      await new Promise(resolve => setTimeout(resolve, 0));
      this.lastYieldTime = performance.now();
    }
  }

  async parse(file: File | FLAArchive, onProgress?: ProgressCallback, isSkipImagesFix?: SkipCheckCallback, options: ParseOptions = {}): Promise<FLADocument> {
    const progress = onProgress || (() => {});
    const shouldSkipImagesFix = isSkipImagesFix || (() => false);

    await this.openZip(file, progress);
    this.symbolCache.clear();

    // Parse main document
    progress('Parsing document...');
    const domDocXml = await this.getFileContent('DOMDocument.xml');
    if (!domDocXml) {
      throw new Error('Invalid FLA file: DOMDocument.xml not found');
    }

    const doc = this.parser.parseFromString(domDocXml, 'text/xml');
    const root = doc.documentElement;

    // Get document properties
    const width = parseFloat(root.getAttribute('width') || '550') || 550;
    const height = parseFloat(root.getAttribute('height') || '400') || 400;
    const rawFrameRate = root.getAttribute('frameRate');
    const parsedFrameRate = rawFrameRate === null || rawFrameRate.trim() === ''
      ? Number.NaN
      : Number(rawFrameRate);
    // Animate omits its default 24 FPS attribute when saving modern FLA files.
    // Keep the unknown-rate behavior for incomplete or explicitly invalid data.
    const omittedAnimateRate = rawFrameRate === null &&
      root.getAttribute('creatorInfo') === 'Adobe Animate' &&
      /^Saved by Animate\b/u.test(root.getAttribute('versionInfo') ?? '');
    const frameRate = omittedAnimateRate ? 24
      : Number.isFinite(parsedFrameRate) && parsedFrameRate > 0 ? parsedFrameRate : 0;
    const backgroundColor = root.getAttribute('backgroundColor') || '#FFFFFF';

    // Parse symbol references and load them
    await this.loadSymbols(root, progress);

    // Parse bitmap items from media section and load images
    progress('Loading images...');
    const bitmaps = await this.parseBitmaps(root, progress, shouldSkipImagesFix, options.structureOnly);

    // Parse sound items from media section and load audio
    progress('Loading audio...');
    const sounds = this.parseSounds(root);
    progress('Loading videos...');
    const videos = this.parseVideos(root);
    progress('Building timeline...');
    const timelines = await this.parseTimelines(root);

    return {
      width,
      height,
      frameRate,
      backgroundColor,
      timelines,
      symbols: this.symbolCache,
      bitmaps,
      sounds,
      videos
    };
  }

  private async openZip(file: File | FLAArchive, progress: ProgressCallback): Promise<void> {
    if (file instanceof FLAArchive) {
      this.zip = file.zip;
      return;
    }
    progress('Extracting archive...');
    this.zip = await JSZip.loadAsync(file);
  }

  async hydrateBitmap(
    file: File | FLAArchive,
    bitmap: BitmapItem,
    progress: ProgressCallback,
    isCancelled: SkipCheckCallback,
    allowHrefLeafFallback: boolean,
  ): Promise<void> {
    await this.openZip(file, progress);
    if (!isCancelled()) await this.loadBitmapImage(bitmap, progress, { allowHrefLeafFallback });
  }

  private async getFileContent(path: string): Promise<string | null> {
    if (!this.zip) return null;

    const file = this.zip.file(path);
    if (!file) return null;

    return await file.async('string');
  }

  /**
   * Find a file in the ZIP archive, handling path separator differences.
   * Tries multiple path variations and falls back to filename search.
   */
  private async findFileData(href: string, folder: string = 'LIBRARY', requireUnique = false, allowLeafFallback = true): Promise<ArrayBuffer | null> {
    if (!this.zip) return null;

    const normalizedHref = normalizePath(href);

    // Build list of paths to try
    const pathsToTry = [
      `${folder}/${normalizedHref}`,
      normalizedHref,
      `${folder.toLowerCase()}/${normalizedHref}`,
      `${folder}/${href}`,
      href,
    ];

    // Try each path with both forward and backslash variants
    for (const path of pathsToTry) {
      let file = this.zip.file(path);
      if (!file) {
        file = this.zip.file(path.replace(/\//g, '\\'));
      }
      if (file) {
        return await file.async('arraybuffer');
      }
    }

    // Fallback: search all files for matching filename
    const filename = getFilename(normalizedHref);
    const allFiles = Object.keys(this.zip.files);
    if (requireUnique) {
      // Keep path-qualified references intact. For old unqualified entries,
      // only accept a fallback inside the intended folder with a unique match.
      const suffix = '/' + normalizedHref;
      const matches = allFiles.filter((path) => {
        const normalized = normalizePath(path);
        return normalized.split('/')[0]?.toLowerCase() === folder.toLowerCase() &&
          normalized.endsWith(suffix) &&
          (normalizedHref.includes('/') || allowLeafFallback) &&
          !this.zip!.files[path]?.dir;
      });
      if (matches.length > 1) throw new Error('Ambiguous FLA bitmap reference');
      return matches.length === 1 ? this.zip.file(matches[0])!.async('arraybuffer') : null;
    }
    for (const filepath of allFiles) {
      const fileBasename = getFilename(filepath);
      if (fileBasename === filename) {
        const file = this.zip.file(filepath);
        if (file && !file.dir) {
          return await file.async('arraybuffer');
        }
      }
    }

    return null;
  }

  private async loadSymbols(root: Element, progress: ProgressCallback): Promise<void> {
    // Collect all symbol files to load (using Set with normalized paths to avoid duplicates)
    const seenPaths = new Set<string>();
    const symbolFiles: { path: string; filename: string }[] = [];

    const addSymbolFile = (path: string, filename: string) => {
      const normalizedFilename = normalizePath(filename);
      if (!seenPaths.has(normalizedFilename)) {
        seenPaths.add(normalizedFilename);
        symbolFiles.push({ path, filename });
      }
    };

    // First, collect from Include references
    const includes = root.querySelectorAll('symbols > Include');
    for (const inc of includes) {
      const href = inc.getAttribute('href');
      if (href) {
        addSymbolFile(`LIBRARY/${href}`, href);
      }
    }

    // Also scan all XML files in LIBRARY folder directly (handles encoding issues)
    if (this.zip) {
      const libraryFiles = Object.keys(this.zip.files).filter(
        path => (path.startsWith('LIBRARY/') || path.startsWith('LIBRARY\\')) &&
                (path.toLowerCase().endsWith('.xml'))
      );

      if (DEBUG) console.log(`Found ${libraryFiles.length} XML files in LIBRARY folder`);

      for (const path of libraryFiles) {
        const normalizedPath = normalizePath(path);
        const filename = normalizedPath.replace('LIBRARY/', '');
        addSymbolFile(path, filename);
      }
    }

    // Load symbols with progress
    const total = symbolFiles.length;
    for (let i = 0; i < total; i++) {
      const { path, filename } = symbolFiles[i];
      progress(`Loading symbols... (${i + 1}/${total})`);

      // Yield to browser periodically to keep UI responsive
      await this.yieldIfNeeded();

      const symbolXml = await this.getFileContent(path);
      if (symbolXml) {
        await this.parseAndCacheSymbol(symbolXml, filename);
      }
    }

    if (DEBUG) {
      console.log(`Loaded ${this.symbolCache.size} symbols`);
      const symbolNames = Array.from(this.symbolCache.keys()).slice(0, 10);
      console.log('Symbol names (first 10):', symbolNames.map(n => JSON.stringify(n)));
    }
  }

  private async parseAndCacheSymbol(symbolXml: string, filename: string): Promise<void> {
    try {
      const symbolDoc = this.parser.parseFromString(symbolXml, 'text/xml');
      const symbolRoot = symbolDoc.documentElement;

      if (symbolRoot.tagName === 'DOMSymbolItem') {
        const rawName = symbolRoot.getAttribute('name') || filename.replace('.xml', '');
        const name = normalizePath(rawName);

        // Skip if already cached
        if (hasWithNormalizedPath(this.symbolCache, rawName)) return;

        const itemID = symbolRoot.getAttribute('itemID') || '';
        const symbolType = xflDefinitionSymbolType(symbolRoot.getAttribute('symbolType') ?? undefined);

        const timelines = await this.parseTimelines(symbolRoot);
        const timeline = timelines[0] || { name, layers: [], totalFrames: 1 };
        const symbol: Symbol = { name, itemID, symbolType, timeline };
        this.onXflSymbol?.(symbol, symbolRoot, filename);
        setWithNormalizedPath(this.symbolCache, rawName, symbol);
      }
    } catch (e) {
      console.warn(`Failed to parse symbol: ${filename}`, e);
    }
  }

  private async parseTimelines(parent: globalThis.Element): Promise<Timeline[]> {
    const timelines: Timeline[] = [];
    const timelineElements = parent.querySelectorAll(':scope > timelines > DOMTimeline, :scope > timeline > DOMTimeline');
    for (const tl of timelineElements) {
      const name = tl.getAttribute('name') || 'Timeline';
      const layers = await this.parseLayers(tl);
      let totalFrames = 1;
      for (const layer of layers) {
        for (const frame of layer.frames) {
          const endFrame = frame.index + frame.duration;
          if (endFrame > totalFrames) totalFrames = endFrame;
        }
      }
      timelines.push({ name, layers, totalFrames });
    }
    return timelines;
  }

  private async parseLayers(timeline: globalThis.Element): Promise<Layer[]> {
    const layers: Layer[] = [];
    const layerElements = timeline.querySelectorAll(':scope > layers > DOMLayer');

    for (const layerEl of layerElements) {
      // Yield to browser periodically to keep UI responsive
      await this.yieldIfNeeded();

      const name = layerEl.getAttribute('name') || 'Layer';
      const color = layerEl.getAttribute('color') || '#000000';
      const visible = layerEl.getAttribute('visible') !== 'false';
      const locked = layerEl.getAttribute('locked') === 'true';
      const outline = layerEl.getAttribute('outline') === 'true';
      const transparent = layerEl.getAttribute('transparent') === 'true';
      const alphaPercentAttr = layerEl.getAttribute('alphaPercent');
      const alphaPercent = alphaPercentAttr ? parseInt(alphaPercentAttr) : undefined;
      const layerType = layerEl.getAttribute('layerType') as Layer['layerType'];
      const parentLayerIndex = layerEl.getAttribute('parentLayerIndex');

      const frames = await this.parseFrames(layerEl);

      layers.push({
        name,
        color,
        visible,
        locked,
        outline,
        transparent,
        alphaPercent,
        layerType: layerType || 'normal',
        parentLayerIndex: parentLayerIndex ? parseInt(parentLayerIndex) : undefined,
        frames
      });
    }

    // Build mask relationships: layers with parentLayerIndex pointing to a mask layer are masked
    for (let i = 0; i < layers.length; i++) {
      const layer = layers[i];
      if (layer.parentLayerIndex !== undefined) {
        const parentLayer = layers[layer.parentLayerIndex];
        if (parentLayer && parentLayer.layerType === 'mask') {
          layer.layerType = 'masked';
          layer.maskLayerIndex = layer.parentLayerIndex;
        }
      }
    }

    return layers;
  }

  private async parseFrames(layer: globalThis.Element): Promise<Frame[]> {
    const frames: Frame[] = [];
    const frameElements = layer.querySelectorAll(':scope > frames > DOMFrame');

    for (const frameEl of frameElements) {
      // Yield to browser periodically to keep UI responsive
      await this.yieldIfNeeded();

      const index = parseInt(frameEl.getAttribute('index') || '0');
      // Duration must be at least 1 to avoid division by zero in tween calculations
      const duration = Math.max(1, parseInt(frameEl.getAttribute('duration') || '1') || 1);
      const keyMode = parseInt(frameEl.getAttribute('keyMode') || '0');
      const tweenType = frameEl.getAttribute('tweenType');
      const acceleration = frameEl.getAttribute('acceleration');

      // Motion tween properties
      const motionTweenRotate = frameEl.getAttribute('motionTweenRotate') as 'cw' | 'ccw' | 'none' | null;
      const motionTweenRotateTimes = frameEl.getAttribute('motionTweenRotateTimes');
      const motionTweenScale = frameEl.getAttribute('motionTweenScale');
      const motionTweenOrientToPath = frameEl.getAttribute('motionTweenOrientToPath');

      const elements = this.parseElements(frameEl);
      const tweens = this.parseTweens(frameEl);

      // Parse sound reference
      const sound = this.parseFrameSound(frameEl);
      const hasActionScript = Boolean(frameEl.querySelector(':scope > Actionscript'));

      // Parse morph shape for shape tweens
      const morphShape = tweenType === 'shape' && frameEl.querySelector('MorphShape') ? { segments: [] } : undefined;

      // Parse frame label (name attribute is the label text, labelType is the label kind)
      const label = frameEl.getAttribute('name') || undefined;
      const labelType = frameEl.getAttribute('labelType') as 'name' | 'comment' | 'anchor' | null;

      frames.push({
        index,
        duration,
        keyMode,
        tweenType: tweenType === 'motion' || tweenType === 'shape' || tweenType === 'motion object'
          ? tweenType : 'none',
        acceleration: acceleration ? parseInt(acceleration) : undefined,
        elements,
        tweens,
        sound,
        ...(hasActionScript && { hasActionScript: true }),
        ...(morphShape && { morphShape }),
        ...(label && { label }),
        ...(labelType && { labelType }),
        ...(motionTweenRotate && { motionTweenRotate }),
        ...(motionTweenRotateTimes && { motionTweenRotateTimes: parseInt(motionTweenRotateTimes) }),
        ...(motionTweenScale === 'true' && { motionTweenScale: true }),
        ...(motionTweenOrientToPath === 'true' && { motionTweenOrientToPath: true })
      });
    }

    return frames;
  }

  private parseFrameSound(frame: globalThis.Element): FrameSound | undefined {
    const soundName = frame.getAttribute('soundName');
    if (!soundName) return undefined;

    const rawSync = frame.getAttribute('soundSync');
    const soundSync: FrameSound['sync'] =
      rawSync === 'event' || rawSync === 'start' || rawSync === 'stop' || rawSync === 'stream'
        ? rawSync
        : 'event';
    const inPoint44Attr = frame.getAttribute('inPoint44');
    const outPoint44Attr = frame.getAttribute('outPoint44');
    const parsedIn = inPoint44Attr !== null ? parseInt(inPoint44Attr, 10) : undefined;
    const parsedOut = outPoint44Attr !== null ? parseInt(outPoint44Attr, 10) : undefined;
    const rawLoopMode = frame.getAttribute('soundLoopMode');
    const loopMode: FrameSound['loopMode'] =
      rawLoopMode === 'repeat' || rawLoopMode === 'loop' ? rawLoopMode : undefined;
    const loopAttr = frame.getAttribute('soundLoop');
    const parsedLoop = loopAttr !== null ? parseInt(loopAttr, 10) : undefined;
    const loopCount = parsedLoop !== undefined && Number.isFinite(parsedLoop) ? parsedLoop : undefined;

    return {
      name: soundName,
      sync: soundSync,
      inPoint44: parsedIn !== undefined && Number.isFinite(parsedIn) ? parsedIn : undefined,
      outPoint44: parsedOut !== undefined && Number.isFinite(parsedOut) ? parsedOut : undefined,
      ...(loopMode ? { loopMode } : {}),
      ...(loopCount !== undefined ? { loopCount } : {}),
    };
  }

  private parseTweens(frame: globalThis.Element): Tween[] {
    const tweens: Tween[] = [];
    const tweenElements = frame.querySelectorAll(':scope > tweens > Ease, :scope > tweens > CustomEase');

    for (const tweenEl of tweenElements) {
      const target = tweenEl.getAttribute('target') || 'all';

      if (tweenEl.tagName === 'Ease') {
        const intensity = tweenEl.getAttribute('intensity');
        // Modern Adobe Animate tweens encode the easing TYPE+DIRECTION in
        // `method` as a CreateJS-style token (e.g. "cubicIn", "backOut",
        // "quadInOut"). It is stored raw and decomposed in the renderer.
        // When `method` is absent the ease is the legacy intensity-only one.
        const method = tweenEl.getAttribute('method');
        tweens.push({
          target,
          intensity: intensity ? parseInt(intensity) : 0,
          ...(method && { method })
        });
      } else if (tweenEl.tagName === 'CustomEase') {
        const points: Point[] = [];
        const pointElements = tweenEl.querySelectorAll('Point');
        for (const pt of pointElements) {
          points.push({
            x: parseFloat(pt.getAttribute('x') || '0'),
            y: parseFloat(pt.getAttribute('y') || '0')
          });
        }
        tweens.push({ target, customEase: points });
      }
    }

    return tweens;
  }

  private parseElements(frame: globalThis.Element): DisplayElement[] {
    const elements: DisplayElement[] = [];
    const elementsContainer = frame.querySelector(':scope > elements');
    if (!elementsContainer) return elements;

    // Identity matrix as the starting parent transform
    const identityMatrix: Matrix = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };

    // Parse direct children in document order to preserve z-ordering
    for (const child of elementsContainer.children) {
      switch (child.tagName) {
        case 'DOMSymbolInstance':
          elements.push(this.parseSymbolInstance(child, identityMatrix));
          break;
        case 'DOMShape':
          elements.push(this.parseShape(child, identityMatrix));
          break;
        case 'DOMGroup':
          this.parseGroupMembers(child, elements, identityMatrix);
          break;
        case 'DOMVideoInstance':
          elements.push(this.parseVideoInstance(child));
          break;
        case 'DOMBitmapInstance':
          elements.push(this.parseBitmapInstance(child, identityMatrix));
          break;
        case 'DOMStaticText':
        case 'DOMDynamicText':
        case 'DOMInputText':
          elements.push(this.parseTextInstance(child, identityMatrix));
          break;
      }
    }

    return elements;
  }

  private parseGroupMembers(group: globalThis.Element, elements: DisplayElement[], ancestorMatrix: Matrix): void {
    const members = group.querySelector(':scope > members');
    if (!members) return;

    // Get the group's own matrix and compose with ancestors for nested groups
    const groupMatrix = this.parseMatrix(group.querySelector(':scope > matrix > Matrix'));
    const composedMatrix = multiplyAffineMatrices(ancestorMatrix, groupMatrix);

    // Parse children in document order to preserve z-ordering
    // Elements WITH matrix: use their matrix directly (Flash stores absolute matrices)
    // Elements WITHOUT matrix: use composedMatrix (element at identity within parent's coordinate space)
    for (const child of members.children) {
      switch (child.tagName) {
        case 'DOMShape':
          elements.push(this.parseShape(child, composedMatrix));
          break;
        case 'DOMGroup':
          this.parseGroupMembers(child, elements, composedMatrix);
          break;
        case 'DOMSymbolInstance':
          elements.push(this.parseSymbolInstance(child, composedMatrix));
          break;
        case 'DOMVideoInstance':
          elements.push(this.parseVideoInstance(child));
          break;
        case 'DOMBitmapInstance':
          elements.push(this.parseBitmapInstance(child, composedMatrix));
          break;
        case 'DOMStaticText':
        case 'DOMDynamicText':
        case 'DOMInputText':
          elements.push(this.parseTextInstance(child, composedMatrix));
          break;
      }
    }
  }

  private parseSymbolInstance(el: globalThis.Element, composedMatrix?: Matrix): SymbolInstance {
    const libraryItemName = el.getAttribute('libraryItemName') || '';
    const symbolType = (el.getAttribute('symbolType') || 'graphic') as 'graphic' | 'movieclip' | 'button';
    const loop = (el.getAttribute('loop') || 'loop') as 'loop' | 'play once' | 'single frame';
    const firstFrame = el.getAttribute('firstFrame');
    const lastFrame = el.getAttribute('lastFrame');
    const matrixEl = el.querySelector('matrix > Matrix');
    const matrix = matrixEl ? this.parseMatrix(matrixEl) : (composedMatrix || this.parseMatrix(null));
    const transformationPoint = this.parsePoint(el.querySelector('transformationPoint > Point'));
    const isVisible = el.getAttribute('isVisible') === 'false' ? false : undefined;
    const instance: SymbolInstance = {
      type: 'symbol', libraryItemName, symbolType, matrix, transformationPoint, loop,
      firstFrame: firstFrame ? parseInt(firstFrame) : undefined,
      lastFrame: lastFrame ? parseInt(lastFrame) : undefined,
      ...(isVisible === false && { isVisible }),
    };
    this.onXflSymbol?.(instance, el);
    return instance;
  }

  private parseVideoInstance(el: globalThis.Element): VideoInstance {
    const libraryItemName = el.getAttribute('libraryItemName') || '';
    const frameRight = el.getAttribute('frameRight');
    const frameBottom = el.getAttribute('frameBottom');
    const matrix = this.parseMatrix(el.querySelector('matrix > Matrix'));

    return {
      type: 'video',
      libraryItemName,
      matrix,
      // frameRight/frameBottom are in twips (1/20 of a pixel)
      width: frameRight ? parseInt(frameRight) / 20 : 320,
      height: frameBottom ? parseInt(frameBottom) / 20 : 240
    };
  }

  private parseBitmapInstance(el: globalThis.Element, composedMatrix?: Matrix): BitmapInstance {
    const libraryItemName = el.getAttribute('libraryItemName') || '';
    const matrixEl = el.querySelector('matrix > Matrix');
    let matrix: Matrix;

    if (matrixEl) {
      // Element has its own matrix - use it directly
      // Flash appears to store the final/absolute matrix on elements
      matrix = this.parseMatrix(matrixEl);
    } else {
      // Element has NO matrix - use composedMatrix (full ancestor chain)
      matrix = composedMatrix || this.parseMatrix(null);
    }

    return {
      type: 'bitmap',
      libraryItemName,
      matrix
    };
  }

  // Vector shape and static-text rendering live solely in Main (fla-static-snapshot-display-list-adapter).
  // Sandbox inspection only needs element presence for compatibility diagnostics.
  private parseTextInstance(_el: globalThis.Element, composedMatrix?: Matrix): TextInstance {
    return { type: 'text', matrix: composedMatrix || this.parseMatrix(null), left: 0, width: 0, height: 0, textRuns: [] };
  }

  private parseShape(_el: globalThis.Element, composedMatrix?: Matrix): Shape {
    return { type: 'shape', matrix: composedMatrix || this.parseMatrix(null), fills: [], strokes: [], edges: [] };
  }

  private async parseBitmaps(root: globalThis.Element, progress: ProgressCallback, shouldSkipImagesFix: SkipCheckCallback, structureOnly = false): Promise<Map<string, BitmapItem>> {
    const bitmaps = new Map<string, BitmapItem>();
    const bitmapElements = root.querySelectorAll('media > DOMBitmapItem');

    const bitmapItems: BitmapItem[] = [];

    for (const bitmapEl of bitmapElements) {
      const rawName = bitmapEl.getAttribute('name') || '';
      const name = normalizePath(rawName);
      const href = bitmapEl.getAttribute('href') || rawName;
      const bitmapDataHRef = bitmapEl.getAttribute('bitmapDataHRef') || undefined;
      const frameRight = bitmapEl.getAttribute('frameRight');
      const frameBottom = bitmapEl.getAttribute('frameBottom');
      const sourceExternalFilepath = bitmapEl.getAttribute('sourceExternalFilepath') || undefined;

      // Dimensions are in twips (1/20 of a pixel)
      const width = frameRight ? parseInt(frameRight) / 20 : 0;
      const height = frameBottom ? parseInt(frameBottom) / 20 : 0;

      const bitmapItem: BitmapItem = {
        name,
        href,
        bitmapDataHRef,
        width,
        height,
        sourceExternalFilepath
      };

      // Store with both normalized and original names
      setWithNormalizedPath(bitmaps, rawName, bitmapItem);

      bitmapItems.push(bitmapItem);
    }

    if (structureOnly) return bitmaps;

    // Load images sequentially with progress updates
    const totalImages = bitmapItems.length;
    for (let i = 0; i < totalImages; i++) {
      if (shouldSkipImagesFix()) {
        progress('Skipping remaining images...');
        break;
      }
      const imageProgress = (algo: string) => {
        progress(`Fixing images ${i + 1}/${totalImages} [${algo}]`);
      };
      imageProgress('loading');
      await this.loadBitmapImage(bitmapItems[i], imageProgress);
    }

    return bitmaps;
  }

  private async loadBitmapImage(bitmapItem: BitmapItem, onAlgoProgress?: (algo: string) => void, selected?: { allowHrefLeafFallback: boolean }): Promise<void> {
    let imageData: ArrayBuffer | null = null;
    let sourceRef = bitmapItem.href;

    // First try bitmapDataHRef from bin/ folder (preferred for .dat files)
    if (bitmapItem.bitmapDataHRef) {
      imageData = await this.findFileData(bitmapItem.bitmapDataHRef, 'bin', Boolean(selected));
      if (imageData) {
        sourceRef = bitmapItem.bitmapDataHRef;
      }
    }

    // Fall back to href from LIBRARY/ folder
    if (!imageData) {
      imageData = await this.findFileData(bitmapItem.href, 'LIBRARY', Boolean(selected), selected?.allowHrefLeafFallback);
    }

    if (!imageData) {
      if (DEBUG) {
        console.warn(`Bitmap image not found: ${bitmapItem.href} (bitmapDataHRef: ${bitmapItem.bitmapDataHRef})`);
      }
      return;
    }

    // Determine MIME type from magic bytes or extension
    const mimeType = this.detectImageMimeType(imageData, sourceRef);

    // Handle Adobe FLA bitmap format (proprietary .dat files)
    if (mimeType === 'application/x-fla-bitmap') {
      const img = await this.decodeFlaBitmap(imageData, bitmapItem.width, bitmapItem.height, onAlgoProgress);
      if (img) {
        bitmapItem.imageData = img;
      } else if (DEBUG) {
        console.warn(`Failed to decode FLA bitmap: ${bitmapItem.href}`);
      }
      return;
    }

    // Create blob and load as standard image
    const blob = new Blob([imageData], { type: mimeType });
    const url = URL.createObjectURL(blob);

    try {
      const img = new Image();
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error(`Failed to load image: ${bitmapItem.href}`));
        img.src = url;
      });
      bitmapItem.imageData = img;
    } catch (e) {
      if (DEBUG) {
        console.warn(`Failed to load bitmap: ${bitmapItem.href}`, e);
      }
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  private detectImageMimeType(data: ArrayBuffer, filename: string): string {
    // Check magic bytes first
    const bytes = new Uint8Array(data.slice(0, 8));

    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47) {
      return 'image/png';
    }

    // JPEG: FF D8 FF
    if (bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) {
      return 'image/jpeg';
    }

    // GIF: 47 49 46 38 (GIF8)
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
      return 'image/gif';
    }

    // Adobe FLA bitmap format: 03 05 (32-bit) or 03 03 (8-bit palette)
    if (bytes[0] === 0x03 && (bytes[1] === 0x05 || bytes[1] === 0x03)) {
      return 'application/x-fla-bitmap';
    }

    // Fall back to extension-based detection
    const ext = getFilename(filename).toLowerCase().split('.').pop();
    if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
    if (ext === 'gif') return 'image/gif';

    // Default to PNG for unknown types (including .dat files)
    return 'image/png';
  }

  /**
   * Decode Adobe FLA bitmap format (.dat files in bin/ folder).
   *
   * Reference: JPEXS Free Flash Decompiler
   * https://github.com/jindrapetrik/jpexs-decompiler
   * - ImageBinDataGenerator.java (writer)
   * - LosslessImageBinDataReader.java (reader)
   *
   * Format structure:
   * - Bytes 0-1: Format marker (0x03 0x05 for 32-bit, 0x03 0x03 for 8-bit)
   * - Bytes 2-3: Row stride (width * 4, little endian)
   * - Bytes 4-5: Width in pixels (little endian)
   * - Bytes 6-7: Height in pixels (little endian)
   * - Bytes 8-11: frameLeft in twips (always 0)
   * - Bytes 12-15: frameRight in twips (little endian)
   * - Bytes 16-19: frameTop in twips (always 0)
   * - Bytes 20-23: frameBottom in twips (little endian)
   * - Byte 24: hasAlpha (0 or 1)
   * - Byte 25: variant (1 = chunked compression)
   * - Bytes 26+: Chunked compressed data:
   *   [UI16 chunk_length][chunk_data]... [UI16 0x0000 terminator]
   *   First chunk starts with zlib header (0x78 0x01)
   *
   * Decompression strategy (in order of attempts):
   * 1. Raw deflate - works for most well-formed files
   * 2. Dictionary decompression - uses zero-filled 32KB dictionary for files
   *    that reference a preset dictionary (gives complete results)
   * 3. Streaming recovery - uses onData callback to capture partial data from
   *    corrupted/truncated deflate streams (recovers 60-90% typically)
   * 4. Streaming with dictionary - for files that need dictionary from byte 0
   *    and also have mid-stream errors
   * 5. Multi-segment recovery - for severely corrupted files (<50% recovery):
   *    - Extracts stored blocks (uncompressed data) directly from the stream
   *    - Scans for valid deflate segments after corruption points
   *    - Combines all recovered segments to maximize data recovery
   *
   * Pixel byte layout: A,R,G,B (byte0=alpha, byte1=red, byte2=green, byte3=blue),
   * converted to RGBA for Canvas. This matches JPEXS ImageBinDataGenerator (writer)
   * and LosslessImageBinDataReader (reader); reading it as ABGR swaps red/blue (issue #10).
   * Colors are stored premultiplied by alpha and must be unmultiplied when reading.
   */
  private async decodeFlaBitmap(data: ArrayBuffer, expectedWidth: number, expectedHeight: number, onAlgoProgress?: (algo: string) => void): Promise<HTMLImageElement | null> {
    const algoProgress = onAlgoProgress || (() => {});
    const bytes = new Uint8Array(data);

    // Validate magic bytes: must be 03 05 (32-bit) or 03 03 (8-bit)
    if (bytes[0] !== 0x03 || (bytes[1] !== 0x05 && bytes[1] !== 0x03)) {
      if (DEBUG) {
        console.warn(`Invalid FLA bitmap magic: ${bytes[0].toString(16)} ${bytes[1].toString(16)}`);
      }
      return null;
    }

    // Check format type: 03 05 = 32-bit, 03 03 = 8-bit palette
    const is8Bit = bytes[1] === 0x03;

    // Parse header per JPEXS specification
    const headerRowSize = bytes[2] | (bytes[3] << 8);
    const headerWidth = bytes[4] | (bytes[5] << 8);
    const headerHeight = bytes[6] | (bytes[7] << 8);
    const hasAlpha = bytes[24] === 1;
    // Byte 25 means different things per format: for 32-bit it is the chunk
    // variant flag (1 = chunked); for 8-bit it is the palette colour count
    // (0 means 256). See decode8BitFlaBitmap.
    const variant = bytes[25];

    if (DEBUG) {
      console.log(`FLA bitmap: ${headerWidth}x${headerHeight}, hasAlpha=${hasAlpha}, variant=${variant}, is8Bit=${is8Bit}, expected=${expectedWidth}x${expectedHeight}`);
    }

    // Handle 8-bit palette mode
    if (is8Bit) {
      return this.decode8BitFlaBitmap(bytes, headerWidth, headerHeight, headerRowSize, hasAlpha);
    }

    // Decompress the data using pako
    const zeroDict = new Uint8Array(32768);

    try {
      let pixelData: Uint8Array;

      // Extract compressed data based on format
      // Per JPEXS: variant=1 means chunked compression
      // Chunks start at offset 26 with [UI16 length][data]... [UI16 0x0000]
      let compData: Uint8Array;

      if (variant === 1) {
        // Chunked format: read and concatenate all chunks
        const chunks: Uint8Array[] = [];
        let pos = 26;

        while (pos + 2 <= bytes.length) {
          const chunkLen = bytes[pos] | (bytes[pos + 1] << 8);
          pos += 2;

          if (chunkLen === 0) break; // Terminator
          if (pos + chunkLen > bytes.length) break; // Truncated

          chunks.push(bytes.slice(pos, pos + chunkLen));
          pos += chunkLen;
        }

        // Concatenate all chunks
        const totalLen = chunks.reduce((sum, c) => sum + c.length, 0);
        compData = new Uint8Array(totalLen);
        let offset = 0;
        for (const chunk of chunks) {
          compData.set(chunk, offset);
          offset += chunk.length;
        }

        // Skip zlib header (78 xx) if present - we use raw deflate
        if (compData.length >= 2 && compData[0] === 0x78) {
          compData = compData.slice(2);
        }

        if (DEBUG) {
          console.log(`Chunked format: ${chunks.length} chunks, ${totalLen} bytes total`);
        }
      } else {
        // Non-chunked: raw data starts at offset 26
        // Skip zlib header if present
        let offset = 26;
        if (bytes[offset] === 0x78) {
          offset += 2;
        }
        compData = bytes.slice(offset);
      }

      // Validate we have enough compressed data to work with
      // Empty or very small data (< 4 bytes) cannot be valid deflate stream
      if (compData.length < 4) {
        if (DEBUG) {
          console.warn(`Insufficient compressed data: ${compData.length} bytes`);
        }
        return null;
      }

      // Check if data looks like valid deflate (not all zeros)
      // First byte of deflate has block type bits that are rarely all zero
      let hasNonZero = false;
      for (let i = 0; i < Math.min(compData.length, 16); i++) {
        if (compData[i] !== 0) {
          hasNonZero = true;
          break;
        }
      }
      if (!hasNonZero) {
        if (DEBUG) {
          console.warn('Compressed data appears to be all zeros (invalid)');
        }
        return null;
      }

      const expectedSize = headerWidth * headerHeight * 4;

      // Helper function for streaming partial recovery
      // Uses onData callback to capture chunks as they're produced,
      // allowing recovery of partial data when decompression errors occur mid-stream
      const tryStreamingRecovery = (useDict: boolean = false): Uint8Array | null => {
        try {
          const chunks: Uint8Array[] = [];
          const options: pako.InflateOptions = { raw: true, chunkSize: 16384 };
          if (useDict) {
            options.dictionary = zeroDict;
          }
          const inflater = new pako.Inflate(options);

          // Capture chunks via onData callback - this is key for partial recovery
          inflater.onData = (chunk: Uint8Array) => {
            chunks.push(new Uint8Array(chunk));
          };

          const chunkSize = 4096;

          for (let i = 0; i < compData.length; i += chunkSize) {
            const isLast = i + chunkSize >= compData.length;
            const chunk = compData.slice(i, Math.min(i + chunkSize, compData.length));

            try {
              inflater.push(chunk, isLast);
            } catch {
              break;
            }

            if (inflater.err) {
              break;
            }
          }

          // Combine collected chunks
          if (chunks.length === 0) return null;

          let totalSize = 0;
          for (const chunk of chunks) totalSize += chunk.length;

          const result = new Uint8Array(totalSize);
          let offset = 0;
          for (const chunk of chunks) {
            result.set(chunk, offset);
            offset += chunk.length;
          }
          return result;
        } catch {
          // Streaming failed entirely
        }
        return null;
      };

      // Multi-segment recovery for severely corrupted files
      // Combines: baseline streaming + stored blocks + valid deflate segments found after corruption
      const tryMultiSegmentRecovery = (): Uint8Array | null => {
        const segments: Uint8Array[] = [];

        // 1. Get baseline streaming data
        const baseline = tryStreamingRecovery(false) || tryStreamingRecovery(true);
        if (baseline && baseline.length > 0) {
          segments.push(baseline);
        }

        // 2. Find stored blocks (uncompressed data embedded in deflate stream)
        // Stored block format: [byte with BTYPE=00] [LEN:2] [NLEN:2] [DATA:LEN]
        for (let i = 0; i < compData.length - 5; i++) {
          const byte = compData[i];
          const BTYPE = (byte >> 1) & 0x03;
          if (BTYPE === 0) { // Stored block
            const len = compData[i + 1] | (compData[i + 2] << 8);
            const nlen = compData[i + 3] | (compData[i + 4] << 8);
            // Validate: NLEN should be one's complement of LEN
            if ((len ^ nlen) === 0xFFFF && len > 1000 && i + 5 + len <= compData.length) {
              const blockData = compData.slice(i + 5, i + 5 + len);
              segments.push(new Uint8Array(blockData));
            }
          }
        }

        // 3. Scan for valid deflate segments after baseline
        // Coarse scan with step 500, directly trying decompression at each point
        // This is slower but ensures we don't miss valid segments
        const baselineLen = baseline?.length || 0;
        if (baselineLen < expectedSize * 0.5) {
          const foundOffsets = new Set<number>();

          for (let scanOffset = 1000; scanOffset < compData.length - 100; scanOffset += 500) {
            // Try at exact offset and nearby (within +/- 50, step 1)
            for (let delta = -50; delta <= 50; delta++) {
              const tryOffset = scanOffset + delta;
              if (tryOffset < 1000 || tryOffset >= compData.length - 100) continue;
              if (foundOffsets.has(Math.floor(tryOffset / 1000))) continue; // Skip if already found in this 1K region

              const byte = compData[tryOffset];
              const BTYPE = (byte >> 1) & 0x03;
              if (BTYPE === 3) continue;

              try {
                const result = pako.inflateRaw(compData.slice(tryOffset), { dictionary: zeroDict } as pako.InflateOptions);
                if (result.length > 50000) {
                  const isDupe = segments.some(s => Math.abs(s.length - result.length) < 10000);
                  if (!isDupe) {
                    segments.push(result);
                    foundOffsets.add(Math.floor(tryOffset / 1000));
                    scanOffset += 10000; // Skip ahead
                    break;
                  }
                }
              } catch {
                try {
                  const result = pako.inflateRaw(compData.slice(tryOffset));
                  if (result.length > 50000) {
                    const isDupe = segments.some(s => Math.abs(s.length - result.length) < 10000);
                    if (!isDupe) {
                      segments.push(result);
                      foundOffsets.add(Math.floor(tryOffset / 1000));
                      scanOffset += 10000;
                      break;
                    }
                  }
                } catch { /* ignore */ }
              }
            }
          }
        }

        // Combine all segments sequentially
        if (segments.length === 0) return null;

        let totalLen = 0;
        for (const seg of segments) totalLen += seg.length;

        // Cap at expected size
        const cappedLen = Math.min(totalLen, expectedSize);
        const result = new Uint8Array(cappedLen);
        let writeOffset = 0;

        for (const seg of segments) {
          const remaining = cappedLen - writeOffset;
          if (remaining <= 0) break;
          const copyLen = Math.min(seg.length, remaining);
          result.set(seg.subarray(0, copyLen), writeOffset);
          writeOffset += copyLen;
        }

        return result;
      };

      // Try raw deflate first (most common)
      algoProgress('deflate');
      try {
        pixelData = pako.inflateRaw(compData);
      } catch (rawError) {
        // Raw deflate failed - try dictionary first (gives complete results for some files)
        algoProgress('dictionary');
        if (DEBUG) console.log(`Raw deflate failed for ${headerWidth}x${headerHeight}, trying dictionary...`);
        try {
          pixelData = pako.inflateRaw(compData, { dictionary: zeroDict } as pako.InflateOptions);
          if (DEBUG) console.log(`Dictionary decompress: ${pixelData.length} bytes for ${headerWidth}x${headerHeight}`);
        } catch (dictError) {
          // Dictionary failed - try streaming recovery (gets partial data)
          algoProgress('streaming');
          if (DEBUG) console.log(`Dictionary failed, trying streaming for ${headerWidth}x${headerHeight}...`);
          const streamResult = tryStreamingRecovery(false);

          if (streamResult && streamResult.length > 0) {
            pixelData = streamResult;
            const pct = (100 * pixelData.length / expectedSize).toFixed(1);
            if (DEBUG) console.log(`Streaming recovery: ${pixelData.length}/${expectedSize} bytes (${pct}%) for ${headerWidth}x${headerHeight}`);

            // If streaming recovered less than 50%, try multi-segment recovery
            if (pixelData.length < expectedSize * 0.5) {
              algoProgress('multi-segment');
              if (DEBUG) console.log(`Low recovery, trying multi-segment for ${headerWidth}x${headerHeight}...`);
              const multiResult = tryMultiSegmentRecovery();
              if (multiResult && multiResult.length > pixelData.length) {
                pixelData = multiResult;
                const newPct = (100 * pixelData.length / expectedSize).toFixed(1);
                if (DEBUG) console.log(`Multi-segment recovery: ${pixelData.length}/${expectedSize} bytes (${newPct}%) for ${headerWidth}x${headerHeight}`);
              }
            }
          } else {
            // Streaming without dict failed - try with dictionary
            algoProgress('stream+dict');
            if (DEBUG) console.log(`Streaming failed, trying streaming with dictionary for ${headerWidth}x${headerHeight}...`);
            const streamDictResult = tryStreamingRecovery(true);
            if (streamDictResult && streamDictResult.length > 0) {
              pixelData = streamDictResult;
              const pct = (100 * pixelData.length / expectedSize).toFixed(1);
              if (DEBUG) console.log(`Streaming+dict recovery: ${pixelData.length}/${expectedSize} bytes (${pct}%) for ${headerWidth}x${headerHeight}`);

              // If streaming+dict recovered less than 50%, try multi-segment recovery
              if (pixelData.length < expectedSize * 0.5) {
                algoProgress('multi-segment');
                if (DEBUG) console.log(`Low recovery, trying multi-segment for ${headerWidth}x${headerHeight}...`);
                const multiResult = tryMultiSegmentRecovery();
                if (multiResult && multiResult.length > pixelData.length) {
                  pixelData = multiResult;
                  const newPct = (100 * pixelData.length / expectedSize).toFixed(1);
                  if (DEBUG) console.log(`Multi-segment recovery: ${pixelData.length}/${expectedSize} bytes (${newPct}%) for ${headerWidth}x${headerHeight}`);
                }
              }
            } else {
              // All streaming failed - try multi-segment as last resort
              algoProgress('multi-segment');
              if (DEBUG) console.log(`All streaming failed, trying multi-segment for ${headerWidth}x${headerHeight}...`);
              const multiResult = tryMultiSegmentRecovery();
              if (multiResult && multiResult.length > 0) {
                pixelData = multiResult;
                const pct = (100 * pixelData.length / expectedSize).toFixed(1);
                if (DEBUG) console.log(`Multi-segment recovery: ${pixelData.length}/${expectedSize} bytes (${pct}%) for ${headerWidth}x${headerHeight}`);
              } else {
                console.warn(`All decompression methods failed for ${headerWidth}x${headerHeight}`);
                return null;
              }
            }
          }
        }
      }

      // Use header dimensions
      let width = headerWidth;
      let height = headerHeight;

      // Extract pixel data - extra bytes are trailing padding, just truncate
      let actualPixelData: Uint8Array;

      if (pixelData.length >= expectedSize) {
        // Use first expectedSize bytes as pixel data (truncate trailing padding)
        actualPixelData = pixelData.slice(0, expectedSize);
      } else {
        // Data is smaller than expected - adjust height
        const actualPixels = Math.floor(pixelData.length / 4);
        height = Math.floor(actualPixels / width);
        if (height === 0) height = 1;
        actualPixelData = pixelData;
      }

      // Create canvas
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;

      const imageData = ctx.createImageData(width, height);
      const rgba = imageData.data;

      // Copy pixel data - ABGR format (Adobe FLA native format per JPEXS decompiler)
      // Reference: https://github.com/jindrapetrik/jpexs-decompiler
      // File: libsrc/ffdec_lib/src/com/jpexs/decompiler/flash/xfl/LosslessImageBinDataReader.java
      // ABGR → RGBA conversion for Canvas ImageData
      // Also handles alpha premultiplication (colors are stored premultiplied)
      const pixelCount = width * height;
      for (let i = 0; i < pixelCount; i++) {
        const srcIdx = i * 4;
        const dstIdx = i * 4;
        if (srcIdx + 3 < actualPixelData.length) {
          // Channel order per JPEXS LosslessImageBinDataReader: the stored int
          // is byte0=A, byte1=R, byte2=G, byte3=B (it reads a,b,g,r then emits
          // r|(g<<8)|(b<<16)|(a<<24) into an ARGB BufferedImage, i.e. byte1→R,
          // byte3→B). Reading it as ABGR swaps red and blue (issue #10).
          const a = actualPixelData[srcIdx];     // Alpha (byte 0)
          let r = actualPixelData[srcIdx + 1];   // Red   (byte 1)
          let g = actualPixelData[srcIdx + 2];   // Green (byte 2)
          let b = actualPixelData[srcIdx + 3];   // Blue  (byte 3)

          // Unmultiply alpha (colors are stored premultiplied).
          // Per JPEXS LosslessImageBinDataReader, the reader does `a = a - 1`
          // first (pairing with the writer ImageBinDataGenerator's `a + 1`),
          // then unmultiplies with: color = floor(color * 256 / (a - 1)).
          // Without the -1 the recovered colors are slightly too dark and the
          // emitted alpha is 1 too high on semi-transparent pixels. Opaque
          // (a=255) and fully transparent (a=0) pixels are stored literally.
          let outA = a;
          if (a > 0 && a < 255) {
            const a1 = a - 1;
            if (a1 > 0) {
              r = Math.min(255, Math.floor(r * 256 / a1));
              g = Math.min(255, Math.floor(g * 256 / a1));
              b = Math.min(255, Math.floor(b * 256 / a1));
            }
            outA = a1;
          }

          rgba[dstIdx] = r;         // R ← byte 1 (unmultiplied)
          rgba[dstIdx + 1] = g;     // G ← byte 2 (unmultiplied)
          rgba[dstIdx + 2] = b;     // B ← byte 3 (unmultiplied)
          rgba[dstIdx + 3] = outA;  // A ← byte 0 (a-1 for semi-transparent)
        }
      }

      ctx.putImageData(imageData, 0, 0);

      // Convert canvas to image
      return new Promise((resolve) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => resolve(null);
        img.src = canvas.toDataURL('image/png');
      });
    } catch (e) {
      if (DEBUG) {
        console.warn('Failed to decode FLA bitmap:', e);
      }
      return null;
    }
  }

  /**
   * Strip the FLA chunk-length framing from a deflate/zlib stream and return
   * the concatenated payload. Adobe stores the compressed pixel/index data as a
   * sequence of `[UI16 chunkLen][chunkLen bytes]` records terminated by a zero
   * length. The first chunk begins with a zlib header (0x78 0xNN). This framing
   * is used by both the 32-bit (decodeFlaBitmap) and 8-bit pixel streams.
   *
   * The first chunk's two header bytes (0x78 0xNN) are dropped so the result is
   * a raw deflate stream suitable for pako.inflateRaw.
   */
  private static dechunkFlaDeflateStream(bytes: Uint8Array, start: number): Uint8Array {
    const chunks: Uint8Array[] = [];
    let pos = start;

    while (pos + 2 <= bytes.length) {
      const chunkLen = bytes[pos] | (bytes[pos + 1] << 8);
      pos += 2;
      if (chunkLen === 0) break; // Terminator
      const truncated = pos + chunkLen > bytes.length;
      const end = truncated ? bytes.length : pos + chunkLen;
      chunks.push(bytes.slice(pos, end));
      pos = end;
      if (truncated) break; // Last chunk was cut short by EOF
    }

    const totalLen = chunks.reduce((sum, c) => sum + c.length, 0);
    let combined = new Uint8Array(totalLen);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.length;
    }

    // Drop the zlib header (0x78 0xNN) so callers can use raw inflate.
    if (combined.length >= 2 && combined[0] === 0x78) {
      combined = combined.slice(2);
    }
    return combined;
  }

  /**
   * Decode 8-bit palette-indexed FLA bitmap format (magic: 03 03).
   *
   * Layout (reverse-engineered from real Adobe Animate .fla bitmaps; see the
   * "Blue in Super Mario 2.fla" Media streams M 3 / M 12-18):
   *
   * - Bytes 0-1:   magic 0x03 0x03
   * - Bytes 2-3:   rowSize (UI16 LE) — bytes per index row, padded to a 4-byte
   *                multiple (so rowSize >= width and rows are NOT tightly packed)
   * - Bytes 4-5:   width  (UI16 LE)
   * - Bytes 6-7:   height (UI16 LE)
   * - Bytes 8-23:  frame bounds (twips, unused here)
   * - Byte 24:     hasAlpha (0 or 1)
   * - Byte 25:     palette colour count, where 0 means 256 (single byte, so the
   *                max of 256 colours wraps to 0). This is the field byte 25
   *                holds for the *32-bit* format's "variant"; for 8-bit it is
   *                the colour-table size, matching SWF DefineBitsLossless's
   *                `BitmapColorTableSize` semantics.
   * - Bytes 26-27: 2-byte palette/stream prefix (observed `01 ff`/`00 ff` when
   *                hasAlpha=0, `00 00` when hasAlpha=1). Not needed for decoding.
   * - Byte 28..:   palette — `count` entries of 4 bytes each in R,G,B,A order
   *                (red first, alpha last). This matches SWF DefineBitsLossless
   *                colormaps (RGB/RGBA), and is DELIBERATELY NOT the A,R,G,B /
   *                ABGR order used by the verified 32-bit path.
   * - After the palette: the pixel indices, deflate-compressed with the same
   *                `[UI16 chunkLen][data]…[UI16 0]` chunk framing as the 32-bit
   *                stream. After inflating, indices are `rowSize` bytes per row
   *                (only the first `width` of each row are real pixels).
   *
   * CHANNEL ORDER EVIDENCE: rendered the real M 3 bitmap with each candidate
   * order; R,G,B,A produced Bowser Jr. with natural green/tan/orange colours,
   * while a B/R swap turned the skin blue. Alpha is the 4th byte (the palette
   * shows a clean 10→25→43→64→…→255 alpha ramp in byte 3). 8-bit palettes are
   * NOT alpha-premultiplied (unlike the 32-bit pixels), so colours are used
   * literally.
   */
  private decode8BitFlaBitmap(
    bytes: Uint8Array,
    width: number,
    height: number,
    rowSize: number,
    hasAlpha: boolean
  ): Promise<HTMLImageElement | null> {
    try {
      // Byte 25 = palette colour count (0 => 256).
      const paletteCount = bytes[25] === 0 ? 256 : bytes[25];

      // Palette starts at byte 28 (after the 26-byte header + 2-byte prefix).
      const paletteStart = 28;
      const bytesPerEntry = 4;

      if (DEBUG) {
        console.log(`8-bit bitmap: ${width}x${height}, rowSize=${rowSize}, palette=${paletteCount} entries, hasAlpha=${hasAlpha}`);
      }

      // Read palette in R,G,B,A order (red first, alpha last).
      const palette: { r: number; g: number; b: number; a: number }[] = [];
      let pos = paletteStart;
      for (let i = 0; i < paletteCount && pos + bytesPerEntry <= bytes.length; i++) {
        const r = bytes[pos];
        const g = bytes[pos + 1];
        const b = bytes[pos + 2];
        const a = hasAlpha ? bytes[pos + 3] : 255;
        palette.push({ r, g, b, a });
        pos += bytesPerEntry;
      }

      // The pixel indices follow the palette as a chunk-framed deflate stream.
      const indexStart = paletteStart + paletteCount * bytesPerEntry;
      const compData = FLAParser.dechunkFlaDeflateStream(bytes, indexStart);

      let indices: Uint8Array;
      try {
        indices = pako.inflateRaw(compData);
      } catch {
        // Some streams reference a preset (zero) dictionary, like the 32-bit
        // path. If this also fails it throws to the outer catch (no swallowing).
        const zeroDict = new Uint8Array(32768);
        indices = pako.inflateRaw(compData, { dictionary: zeroDict } as pako.InflateOptions);
      }

      // Rows are padded to `rowSize` bytes; fall back to width if the header's
      // rowSize looks wrong (smaller than width, or 0).
      const stride = rowSize >= width && rowSize > 0 ? rowSize : width;

      // Create canvas
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) return Promise.resolve(null);

      const imageData = ctx.createImageData(width, height);
      const rgba = imageData.data;

      // Convert indexed pixels to RGBA, honouring the row stride.
      for (let y = 0; y < height; y++) {
        const rowBase = y * stride;
        for (let x = 0; x < width; x++) {
          const srcIdx = rowBase + x;
          if (srcIdx >= indices.length) break;
          const index = indices[srcIdx];
          const color = palette[index] || { r: 0, g: 0, b: 0, a: 255 };
          const dstIdx = (y * width + x) * 4;
          rgba[dstIdx] = color.r;
          rgba[dstIdx + 1] = color.g;
          rgba[dstIdx + 2] = color.b;
          rgba[dstIdx + 3] = color.a;
        }
      }

      ctx.putImageData(imageData, 0, 0);

      // Convert canvas to image
      return new Promise((resolve) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => resolve(null);
        img.src = canvas.toDataURL('image/png');
      });
    } catch (e) {
      if (DEBUG) {
        console.warn('Failed to decode 8-bit FLA bitmap:', e);
      }
      return Promise.resolve(null);
    }
  }


  private parseSounds(root: globalThis.Element): Map<string, SoundItem> {
    const sounds = new Map<string, SoundItem>();
    for (const soundEl of root.querySelectorAll('media > DOMSoundItem')) {
      const name = soundEl.getAttribute('name') || '';
      const href = soundEl.getAttribute('href') || name;
      const soundDataHRef = soundEl.getAttribute('soundDataHRef') || undefined;
      const format = soundEl.getAttribute('format') || undefined;
      const sampleCount = soundEl.getAttribute('sampleCount') ? Number(soundEl.getAttribute('sampleCount')) : undefined;
      const dataLength = soundEl.getAttribute('dataLength') ? Number(soundEl.getAttribute('dataLength')) : undefined;
      sounds.set(name, { name, href, soundDataHRef, format, sampleCount, dataLength });
    }
    return sounds;
  }

  private parseVideos(root: globalThis.Element): Map<string, VideoItem> {
    const videos = new Map<string, VideoItem>();
    for (const videoEl of root.querySelectorAll('media > DOMVideoItem')) {
      const name = videoEl.getAttribute('name') || '';
      const href = videoEl.getAttribute('videoDataHRef') || '';
      const frameRight = videoEl.getAttribute('width');
      const frameBottom = videoEl.getAttribute('height');
      const fps = videoEl.getAttribute('fps');
      const length = videoEl.getAttribute('length');
      const videoType = videoEl.getAttribute('videoType') || undefined;
      const sourceExternalFilepath = videoEl.getAttribute('sourceExternalFilepath') || undefined;
      videos.set(name, {
        name, href,
        width: frameRight ? parseInt(frameRight) : 0,
        height: frameBottom ? parseInt(frameBottom) : 0,
        fps: fps ? parseFloat(fps) : undefined,
        duration: length ? parseFloat(length) : undefined,
        videoType, sourceExternalFilepath,
      });
    }
    return videos;
  }

  private parseMatrix(el: Element | null): Matrix {
    if (!el) {
      return { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
    }

    // parseFloat on empty string returns NaN, so we need to handle that
    const a = parseFloat(el.getAttribute('a') || '1');
    const b = parseFloat(el.getAttribute('b') || '0');
    const c = parseFloat(el.getAttribute('c') || '0');
    const d = parseFloat(el.getAttribute('d') || '1');
    const tx = parseFloat(el.getAttribute('tx') || '0');
    const ty = parseFloat(el.getAttribute('ty') || '0');

    return {
      a: Number.isFinite(a) ? a : 1,
      b: Number.isFinite(b) ? b : 0,
      c: Number.isFinite(c) ? c : 0,
      d: Number.isFinite(d) ? d : 1,
      tx: Number.isFinite(tx) ? tx : 0,
      ty: Number.isFinite(ty) ? ty : 0
    };
  }

  private parsePoint(el: Element | null): Point {
    if (!el) {
      return { x: 0, y: 0 };
    }

    const x = parseFloat(el.getAttribute('x') || '0');
    const y = parseFloat(el.getAttribute('y') || '0');

    return {
      x: Number.isFinite(x) ? x : 0,
      y: Number.isFinite(y) ? y : 0
    };
  }

}
