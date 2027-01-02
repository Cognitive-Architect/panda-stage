import { libraryItemKey, makeSymbolAliasIndex, resolveSymbolAlias } from '../../shared/fla-xfl-symbol-aliases';
import { createHash } from 'node:crypto';
import { SaxesParser, type SaxesTagPlain } from 'saxes';
import { setImmediate as yieldToWorker } from 'node:timers/promises';
import {
  FlaStructureIRSchema,
  type FlaStructureIR,
} from '../../shared/fla-import-api';
import {
  xflDefinitionSymbolType,
  xflPlacementSymbolType,
} from '../../shared/fla-xfl-symbol-type';
import {
  readFlaArchiveEntryTextAsync,
  type FlaArchiveEntry,
  type FlaPreflightResult,
} from './fla-import-preflight-service';

type MutableLayer = {
  id: string;
  name: string;
  sourceLayerIndex: number;
  visible: boolean;
  locked: boolean;
  frames: MutableFrame[];
};

type MutableFrame = {
  id: string;
  sourceFrameIndex: number;
  startFrame: number;
  duration: number;
  instances: Array<{
    id: string;
    mediaId: string;
    sourceLibraryItemName: string;
    matrix: { a: number; b: number; c: number; d: number; tx: number; ty: number };
  }>;
  sound?: {
    soundId?: string;
    name: string;
    sync: 'event' | 'start' | 'stop' | 'stream';
    inPoint44?: number;
    outPoint44?: number;
    loopMode?: 'repeat' | 'loop';
    loopCount?: number;
  };
  symbolInstances: Array<{
    libraryItemName: string;
    rawSymbolType: string | undefined;
    hasGraphicPlaybackAttributes: boolean;
    symbolType: 'graphic' | 'movieclip' | 'button';
    loop: 'loop' | 'play once' | 'single frame';
    displaySlot?: string;
    instanceName?: string;
    firstFrame?: number;
    lastFrame?: number;
  }>;
};

type MutableTimeline = {
  id: string;
  name: string;
  totalFrames: number;
  layers: MutableLayer[];
};

function stableId(prefix: string, seed: string): string {
  return `${prefix}-${createHash('sha256').update(seed).digest('hex').slice(0, 16)}`;
}

function normalizeEntryKey(name: string): string {
  return name.replace(/\\/gu, '/').replace(/^\/+/u, '').toLowerCase();
}

function detectSourceFormat(href: string): 'png' | 'jpeg' | 'jpg' | 'unknown' {
  const lower = href.toLowerCase();
  if (lower.endsWith('.png')) return 'png';
  if (lower.endsWith('.jpeg')) return 'jpeg';
  if (lower.endsWith('.jpg')) return 'jpg';
  return 'unknown';
}

function parseNum(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function parseIntNonNeg(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const n = Number.parseInt(value, 10);
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

function parsePlaybackMode(raw: string | undefined): 'loop' | 'play once' | 'single frame' {
  if (raw === 'play once' || raw === 'single frame' || raw === 'loop') return raw;
  return 'loop';
}

function parseSoundSync(raw: string | undefined): 'event' | 'start' | 'stop' | 'stream' {
  if (raw === 'start' || raw === 'stop' || raw === 'stream') return raw;
  return 'event';
}

interface ParsedTimelineResult {
  readonly timelines: MutableTimeline[];
  readonly tweenCount: number;
  readonly hasActionScript: boolean;
  readonly symbolName?: string;
  readonly symbolTypeAttr?: string;
}

async function parseTimelinesFromXml(
  xml: string,
  scopeKey: string,
  bitmapIdByName: ReadonlyMap<string, string>,
  soundIdByName: ReadonlyMap<string, string>,
  options: ParseOptions,
  signal?: AbortSignal,
  visitDocumentTag?: (tag: SaxesTagPlain) => void,
): Promise<ParsedTimelineResult> {
  const parser = new SaxesParser({ xmlns: false });
  const timelines: MutableTimeline[] = [];
  let symbolName: string | undefined;
  let symbolTypeAttr: string | undefined;
  let capturedSymbolRoot = false;
  let currentTimeline: MutableTimeline | null = null;
  let currentLayer: MutableLayer | null = null;
  let currentFrame: MutableFrame | null = null;
  let currentBitmapInstance: {
    mediaId: string;
    sourceLibraryItemName: string;
    matrix: { a: number; b: number; c: number; d: number; tx: number; ty: number };
  } | null = null;
  let tweenCount = 0;
  let hasActionScript = false;
  let timelineOrd = 0;

  parser.on('opentag', (node) => {
    visitDocumentTag?.(node);
    const attrs = node.attributes as Record<string, string | undefined>;
    switch (node.name) {
      case 'DOMSymbolItem': {
        if (!capturedSymbolRoot) {
          if (attrs.name?.trim()) symbolName = attrs.name.trim();
          symbolTypeAttr = attrs.symbolType;
          capturedSymbolRoot = true;
        }
        break;
      }
      case 'DOMTimeline': {
        const name = (attrs.name ?? `Timeline ${timelineOrd + 1}`).slice(0, 500);
        currentTimeline = {
          id: stableId('fla-timeline', `${scopeKey}:tl:${timelineOrd}:${name}`),
          name,
          totalFrames: 0,
          layers: [],
        };
        timelines.push(currentTimeline);
        timelineOrd += 1;
        break;
      }
      case 'DOMLayer': {
        if (!currentTimeline) break;
        const idx = currentTimeline.layers.length;
        const name = (attrs.name ?? `Layer ${idx + 1}`).slice(0, 500);
        currentLayer = {
          id: stableId('fla-layer', `${currentTimeline.id}:ly:${idx}:${name}`),
          name,
          sourceLayerIndex: idx,
          visible: attrs.visible !== 'false',
          locked: attrs.locked === 'true',
          frames: [],
        };
        currentTimeline.layers.push(currentLayer);
        break;
      }
      case 'DOMFrame': {
        if (!currentLayer || !currentTimeline) break;
        const frameOrd = currentLayer.frames.length;
        const startFrame = Math.max(0, Math.floor(parseNum(attrs.index, frameOrd)));
        const duration = Math.max(1, Math.floor(parseNum(attrs.duration, 1)));
        if (attrs.tweenType && attrs.tweenType !== 'none') tweenCount += 1;
        const frame: MutableFrame = {
          id: stableId('fla-frame', `${currentLayer.id}:fr:${frameOrd}:${startFrame}`),
          sourceFrameIndex: frameOrd,
          startFrame,
          duration,
          instances: [],
          symbolInstances: [],
        };
        if (attrs.soundName && attrs.soundName.trim()) {
          const sName = attrs.soundName.trim().slice(0, 260);
          const inPoint44 = parseIntNonNeg(attrs.inPoint44);
          const outPoint44 = parseIntNonNeg(attrs.outPoint44);
          const loopCount = parseIntNonNeg(attrs.soundLoop);
          const loopMode = attrs.soundLoopMode === 'loop' || attrs.soundLoopMode === 'repeat'
            ? attrs.soundLoopMode
            : undefined;
          const soundId = soundIdByName.get(sName);
          frame.sound = {
            ...(soundId ? { soundId } : {}),
            name: sName,
            sync: parseSoundSync(attrs.soundSync),
            ...(inPoint44 !== undefined ? { inPoint44 } : {}),
            ...(outPoint44 !== undefined ? { outPoint44 } : {}),
            ...(loopMode ? { loopMode } : {}),
            ...(loopCount !== undefined ? { loopCount } : {}),
          };
        }
        currentFrame = frame;
        currentLayer.frames.push(frame);
        const endFrame = startFrame + duration;
        if (endFrame > currentTimeline.totalFrames) currentTimeline.totalFrames = endFrame;
        break;
      }
      case 'Actionscript': {
        hasActionScript = true;
        break;
      }
      case 'DOMBitmapInstance': {
        if (!currentFrame) break;
        const libName = attrs.libraryItemName?.trim();
        const mediaId = libName && bitmapIdByName.get(libName);
        if (!libName || !mediaId) throw new Error('Unresolved bitmap in FLA structure');
        currentBitmapInstance = {
          mediaId,
          sourceLibraryItemName: libName.slice(0, 500),
          matrix: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
        };
        break;
      }
      case 'Matrix': {
        if (!currentBitmapInstance) break;
        currentBitmapInstance.matrix = {
          a: parseNum(attrs.a, 1),
          b: parseNum(attrs.b, 0),
          c: parseNum(attrs.c, 0),
          d: parseNum(attrs.d, 1),
          tx: parseNum(attrs.tx, 0),
          ty: parseNum(attrs.ty, 0),
        };
        break;
      }
      case 'DOMSymbolInstance': {
        if (!currentFrame) break;
        const libName = attrs.libraryItemName?.trim();
        if (!libName) throw new Error('Unresolved symbol in FLA structure');
        const firstFrame = parseIntNonNeg(attrs.firstFrame);
        const lastFrame = parseIntNonNeg(attrs.lastFrame);
        const instanceName = attrs.name?.trim();
        const hasGraphicPlaybackAttributes = Boolean(
          attrs.loop !== undefined || attrs.firstFrame !== undefined || attrs.lastFrame !== undefined,
        );
        currentFrame.symbolInstances.push({
          libraryItemName: libName.slice(0, 500),
          rawSymbolType: attrs.symbolType,
          hasGraphicPlaybackAttributes,
          symbolType: xflPlacementSymbolType(attrs.symbolType, hasGraphicPlaybackAttributes, false),
          loop: parsePlaybackMode(attrs.loop),
          ...(instanceName ? { instanceName } : {}),
          ...(firstFrame !== undefined ? { firstFrame } : {}),
          ...(lastFrame !== undefined ? { lastFrame } : {}),
        });
        break;
      }
      default:
        break;
    }
  });

  parser.on('closetag', (node) => {
    if (node.name === 'DOMBitmapInstance' && currentBitmapInstance && currentFrame) {
      const idx = currentFrame.instances.length;
      currentFrame.instances.push({
        id: stableId('fla-instance', `${currentFrame.id}:inst:${idx}:${currentBitmapInstance.sourceLibraryItemName}`),
        ...currentBitmapInstance,
      });
      currentBitmapInstance = null;
    } else if (node.name === 'DOMFrame') {
      currentFrame = null;
    } else if (node.name === 'DOMLayer') {
      currentLayer = null;
    } else if (node.name === 'DOMTimeline') {
      currentTimeline = null;
    }
  });

  for (let offset = 0; offset < xml.length; offset += 128 * 1024) {
    if (offset) await yieldToWorker();
    signal?.throwIfAborted();
    parser.write(xml.slice(offset, offset + 128 * 1024));
    options.progress?.();
  }
  parser.close();
  return { timelines, tweenCount, hasActionScript, symbolName, symbolTypeAttr };
}

export interface ActorDisplaySource {
  readonly roots: readonly string[];
  readonly xml: ReadonlyMap<string, string>;
}

interface ParseOptions {
  roots?: readonly string[];
  xml?: Map<string, string>;
  progress?: () => void;
}

/** Collect selected XML in the parser worker for the existing display-list adapter. */
export async function parseActorArchive(preflight: FlaPreflightResult, roots?: readonly string[], progress?: () => void) {
  const xml = roots?.length ? new Map<string, string>() : undefined;
  const ir = await parseFlaStructureSinglePass(preflight, undefined, { roots, xml, progress });
  return { ir, actorSource: roots && xml ? { roots, xml } : undefined, rssBytes: process.memoryUsage.rss() };
}

export async function parseFlaStructureSinglePass(
  preflight: FlaPreflightResult,
  signal?: AbortSignal,
  options: ParseOptions = {},
): Promise<FlaStructureIR> {
  signal?.throwIfAborted();
  const entryMap = new Map<string, FlaArchiveEntry>();
  for (const entry of preflight.entries) {
    entryMap.set(normalizeEntryKey(entry.name), entry);
  }
  const domEntry = entryMap.get('domdocument.xml');
  if (!domEntry) {
    throw new Error('DOMDocument.xml not found in preflighted archive');
  }
  const readXml = (entry: FlaArchiveEntry) => preflight.actorXml?.text.get(entry.name) ??
    readFlaArchiveEntryTextAsync(preflight.bytes, entry);
  const domXml = await readXml(domEntry);
  signal?.throwIfAborted();

  let width = 550;
  let height = 400;
  let frameRate = 0;
  let backgroundColor = '#FFFFFF';
  const media: Array<{
    id: string;
    name: string;
    sourceReference: string;
    bitmapDataReference: string | null;
    sourceFormat: 'png' | 'jpeg' | 'jpg' | 'unknown';
    width: number;
    height: number;
  }> = [];
  const sounds: Array<{
    id: string;
    name: string;
    href: string;
    dataHref?: string;
    format?: string;
    sampleCount?: number;
    dataLength?: number;
  }> = [];
  const videos: Array<{
    name: string;
    href: string;
    width: number;
    height: number;
    fps?: number;
    duration?: number;
    videoType?: string;
  }> = [];
  const symbolHrefs: string[] = [];
  const bitmapIdByName = new Map<string, string>();
  const soundIdByName = new Map<string, string>();

  options.xml?.set(domEntry.name, domXml);
  const mainParsed = await parseTimelinesFromXml(domXml, preflight.sha256, bitmapIdByName, soundIdByName, options, signal, (node) => {
    const attrs = node.attributes as Record<string, string | undefined>;
    switch (node.name) {
      case 'DOMDocument': {
        width = Math.max(0, parseNum(attrs.width, 550));
        height = Math.max(0, parseNum(attrs.height, 400));
        const rawRate = attrs.frameRate;
        const parsedRate = rawRate === undefined || rawRate.trim() === '' ? Number.NaN : Number(rawRate);
        const omittedAnimateRate =
          rawRate === undefined &&
          attrs.creatorInfo === 'Adobe Animate' &&
          /^Saved by Animate\b/u.test(attrs.versionInfo ?? '');
        frameRate = omittedAnimateRate
          ? 24
          : Number.isFinite(parsedRate) && parsedRate > 0
            ? parsedRate
            : 0;
        backgroundColor = (attrs.backgroundColor || '#FFFFFF').slice(0, 32);
        break;
      }
      case 'DOMBitmapItem': {
        const name = (attrs.name ?? attrs.href ?? '').trim().slice(0, 500);
        const href = (attrs.href ?? attrs.name ?? '').trim().slice(0, 32_767);
        if (!name || !href) break;
        const id = stableId('fla-media', `${preflight.sha256}:bmp:${name}`);
        bitmapIdByName.set(name, id);
        const frameRight = parseNum(attrs.frameRight, 0);
        const frameBottom = parseNum(attrs.frameBottom, 0);
        const bmpWidth = Math.max(0, Math.round(frameRight / 20));
        const bmpHeight = Math.max(0, Math.round(frameBottom / 20));
        media.push({
          id,
          name,
          sourceReference: href,
          bitmapDataReference: attrs.bitmapDataHRef?.trim() || null,
          sourceFormat: detectSourceFormat(href),
          width: bmpWidth,
          height: bmpHeight,
        });
        break;
      }
      case 'DOMSoundItem': {
        const name = (attrs.name ?? attrs.href ?? '').trim().slice(0, 260);
        const href = (attrs.href ?? '').trim().slice(0, 2048);
        if (!name) break;
        const id = stableId('fla-sound', `${preflight.sha256}:snd:${name}`);
        soundIdByName.set(name, id);
        const sampleCount = parseIntNonNeg(attrs.sampleCount);
        const dataLength = parseIntNonNeg(attrs.dataLength);
        sounds.push({
          id,
          name,
          href,
          ...(attrs.soundDataHRef ? { dataHref: attrs.soundDataHRef.slice(0, 2048) } : {}),
          ...(attrs.format ? { format: attrs.format.slice(0, 200) } : {}),
          ...(sampleCount !== undefined ? { sampleCount } : {}),
          ...(dataLength !== undefined ? { dataLength } : {}),
        });
        break;
      }
      case 'DOMVideoItem': {
        const name = (attrs.name ?? attrs.href ?? '').trim().slice(0, 500);
        const href = (attrs.href ?? '').trim().slice(0, 2048);
        if (!name) break;
        const fps = parseNum(attrs.fps, 0);
        const duration = parseNum(attrs.duration, -1);
        videos.push({
          name,
          href,
          width: Math.max(0, Math.round(parseNum(attrs.width, 0))),
          height: Math.max(0, Math.round(parseNum(attrs.height, 0))),
          ...(fps > 0 ? { fps } : {}),
          ...(duration >= 0 ? { duration } : {}),
          ...(attrs.videoType ? { videoType: attrs.videoType.slice(0, 200) } : {}),
        });
        break;
      }
      case 'Include': {
        const href = attrs.href?.trim();
        if (!options.roots?.length && href && /\.xml$/iu.test(href)) symbolHrefs.push(href);
        break;
      }
      default:
        break;
    }
  });
  const symbolTimelines: Array<{
    name: string;
    symbolType: 'graphic' | 'movieclip' | 'button';
    totalFrames: number;
    hasActionScript?: boolean;
    layers: MutableLayer[];
  }> = [];

  let totalTweenCount = mainParsed.tweenCount;
  let totalHasActionScript = preflight.containsActionScript || mainParsed.hasActionScript;
  let movieClipCount = 0;
  let graphicCount = 0;
  let buttonCount = 0;
  const movieClipSymbolNames = new Set<string>();

  // Follow nested placements on every exposure of the selected poses. An unresolved
  // alias requires the full compatibility parser, never a partial actor.
  const pending: Array<{ entry: FlaArchiveEntry; href: string }> = [];
  const queued = new Set<FlaArchiveEntry>();
  const enqueue = (href: string) => {
    const entry = entryMap.get(normalizeEntryKey('LIBRARY/' + href)) ?? entryMap.get(normalizeEntryKey(href));
    if (!entry) throw new Error('Unresolved symbol in FLA structure: ' + href);
    if (queued.has(entry)) return;
    queued.add(entry);
    pending.push({ entry, href });
  };
  // Resolve against the *entire* validated library before narrowing. Otherwise a
  // second definition outside the selected poses could make an alias look unique.
  const aliases = options.roots?.length && preflight.actorXml && makeSymbolAliasIndex(
    preflight.entries.filter(entry => entry.isXml && /^LIBRARY\//iu.test(entry.name)).map(entry => ({
      sourceLibraryItemName: libraryItemKey(entry.name),
      userLabel: preflight.actorXml?.labels.get(entry.name) ?? libraryItemKey(entry.name),
    })),
  );
  const enqueueSymbol = (reference: string) => {
    const name = aliases ? resolveSymbolAlias(aliases, reference) : reference;
    if (!name) throw new Error('Ambiguous or unresolved FLA symbol: ' + reference);
    enqueue(name + '.xml');
  };
  if (options.roots?.length) {
    for (const root of options.roots) enqueueSymbol(root);
  } else if (symbolHrefs.length) {
    for (const href of symbolHrefs) enqueue(href);
  } else {
    for (const entry of preflight.entries) {
      const key = normalizeEntryKey(entry.name);
      if (key.startsWith('library/') && key.endsWith('.xml')) enqueue(entry.name.replace(/^LIBRARY\//iu, ''));
    }
  }
  for (const { entry, href } of pending) {
    signal?.throwIfAborted();
    const xml = await readXml(entry);
    options.xml?.set(entry.name, xml);
    const defaultSymName = href.replace(/\.xml$/iu, '');
    const symParsed = await parseTimelinesFromXml(xml, `${preflight.sha256}:sym:${defaultSymName}`, bitmapIdByName, soundIdByName, options, signal);
    if (options.roots?.length) {
      for (const timeline of symParsed.timelines) for (const layer of timeline.layers) {
        for (const frame of layer.frames) for (const instance of frame.symbolInstances) enqueueSymbol(instance.libraryItemName);
      }
    }
    const symName = symParsed.symbolName ?? defaultSymName;
    const symbolType = xflDefinitionSymbolType(symParsed.symbolTypeAttr);
    if (symbolType === 'movieclip') {
      movieClipCount += 1;
      movieClipSymbolNames.add(symName);
    } else if (symbolType === 'button') buttonCount += 1;
    else graphicCount += 1;

    totalTweenCount += symParsed.tweenCount;
    if (symParsed.hasActionScript) totalHasActionScript = true;
    const firstTl = symParsed.timelines[0];
    symbolTimelines.push({
      name: symName.slice(0, 500),
      symbolType,
      totalFrames: firstTl?.totalFrames ?? 0,
      ...(symParsed.hasActionScript ? { hasActionScript: true } : {}),
      layers: firstTl?.layers ?? [],
    });
  }

  const placedMediaIds = new Set<string>();
  let placedInstanceCount = 0;
  let layerCount = 0;
  let frameCount = 0;
  const countTimelines = (tls: readonly { layers: readonly MutableLayer[] }[]) => {
    for (const tl of tls) {
      layerCount += tl.layers.length;
      for (const layer of tl.layers) {
        frameCount += layer.frames.length;
        for (const frame of layer.frames) {
          placedInstanceCount += frame.instances.length;
          for (const inst of frame.instances) placedMediaIds.add(inst.mediaId);
        }
      }
    }
  };
  countTimelines(mainParsed.timelines);
  countTimelines(symbolTimelines);

  const normalizeFrames = (frames: readonly MutableFrame[]) =>
    frames.map((frame) => ({
      id: frame.id,
      sourceFrameIndex: frame.sourceFrameIndex,
      startFrame: frame.startFrame,
      duration: frame.duration,
      instances: frame.instances,
      ...(frame.sound ? { sound: frame.sound } : {}),
      ...(frame.symbolInstances.length > 0
        ? {
            symbolInstances: frame.symbolInstances.map((inst) => ({
              libraryItemName: inst.libraryItemName,
              symbolType: xflPlacementSymbolType(
                inst.rawSymbolType,
                inst.hasGraphicPlaybackAttributes,
                movieClipSymbolNames.has(inst.libraryItemName),
              ),
              loop: inst.loop,
              ...(inst.displaySlot ? { displaySlot: inst.displaySlot } : {}),
              ...(inst.instanceName ? { instanceName: inst.instanceName } : {}),
              ...(inst.firstFrame !== undefined ? { firstFrame: inst.firstFrame } : {}),
              ...(inst.lastFrame !== undefined ? { lastFrame: inst.lastFrame } : {}),
            })),
          }
        : {}),
    }));

  const normalizedTimelines = mainParsed.timelines.map((tl) => ({
    ...tl,
    layers: tl.layers.map((layer) => ({ ...layer, frames: normalizeFrames(layer.frames) })),
  }));
  const normalizedSymbolTimelines = symbolTimelines.map((sym) => ({
    ...sym,
    layers: sym.layers.map((layer) => ({ ...layer, frames: normalizeFrames(layer.frames) })),
  }));

  const libraryOnlyMediaCount = media.filter((m) => !placedMediaIds.has(m.id)).length;

  return FlaStructureIRSchema.parse({
    source: {
      format: 'fla',
      basename: preflight.basename,
      byteLength: preflight.byteLength,
      sha256: preflight.sha256,
      parser: { package: 'saxes', entrypoint: 'parseFlaStructureSinglePass' },
    },
    document: {
      width,
      height,
      frameRate,
      backgroundColor,
    },
    media,
    ...(sounds.length > 0 ? { sounds } : {}),
    ...(videos.length > 0 ? { videos } : {}),
    timelines: normalizedTimelines,
    ...(normalizedSymbolTimelines.length > 0 ? { symbolTimelines: normalizedSymbolTimelines } : {}),
    compatibility: [
      {
        feature: 'single-pass-structure',
        status: 'degraded',
        reason: options.roots?.length ? 'Selected poses and their dependencies only.' : 'Structure summary only. Media and effects require the display adapter.',
      },
      ...(totalHasActionScript
        ? [{
            feature: 'actionscript',
            status: 'unsupported' as const,
            reason: 'ActionScript code blocks are ignored during import.',
          }]
        : []),
    ],
    summary: {
      placedInstanceCount,
      libraryOnlyMediaCount,
    },
    structure: {
      sceneCount: normalizedTimelines.length,
      totalTimelineCount: normalizedTimelines.length + normalizedSymbolTimelines.length,
      layerCount,
      frameCount,
      tweenCount: totalTweenCount,
      symbolCount: normalizedSymbolTimelines.length,
      movieClipCount,
      graphicCount,
      buttonCount,
    },
  });
}
