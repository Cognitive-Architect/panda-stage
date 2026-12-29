import path from 'node:path';
import { matchesSelectedSourceSync, splitSelectedSourceVersion } from '../services/selected-source-version';
import { open } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type { DesktopAutomationResult } from '../../shared/desktop-automation-api';
import { LibraryMediaItem, LibraryMediaPreview, MAX_LIBRARY_COVER_BYTES, ArsenalProfileSchema, FlaLibrarySymbolSchema, LibraryScanCoverageSchema, LibraryVisualProgressSchema, LibraryVisualExecutionSchema, LibraryVisualLimitationSchema, LibraryVisualComparisonSchema, LibraryPartSuggestionSchema, FlaLibraryResultSchema, type FlaLibraryOperation, type FlaLibraryResult } from '../../shared/fla-library-api';
import { FlaFrameSequenceRangeSchema } from '../../shared/fla-frame-sequence-api';
import { FlaStaticSnapshotCommitRequestSchema } from '../../shared/fla-static-snapshot-api';
import { FlaGraphicInstanceCommitRequestSchema } from '../../shared/fla-graphic-instance-api';
import type { createDesktopFlaInspectionJobs } from './desktop-automation-fla';
import type { createArsenalMotion } from './arsenal-motion';
import { makeRehearsal, type Shrink } from './arsenal-rehearsal';
import { actorKey, type ArsenalShelf } from './arsenal-shelf';
import type { createLibraryVisualSearch } from './desktop-library-visual';
import type { ThumbnailGenerator } from '../services/ThumbnailService';
import { castDesktopLibrary } from './desktop-library-casting';
import { HashService } from '../services/HashService';
import { matchesSelectedSource, selectedSourceVersion } from '../services/selected-source-version';
import { queryWindowsFileAvailability } from '../services/windows-volume';
import { MediaInspectionService } from '../services/MediaInspectionService';
import { compareDesktopLibraryAudio, libraryPictureCover, prepareLibraryHistoryCheck, previewFailureMessage, readLibrarySvg, resolveLibrarySource, openLibraryRoot, inspectDesktopLibrary, searchDesktopLibrary, isPairedPreview, previewDesktopLibrary } from './desktop-automation-library';

type Jobs = ReturnType<typeof createDesktopFlaInspectionJobs>;
export type FlaSymbolBrowser = {
  read(directory: string, operation: FlaLibraryOperation): Promise<FlaLibraryResult | null>;
  close(): void;
};

const Page = z.object({
  candidates: z.array(z.object({
    relativePath: z.string(), archiveEntry: z.string().optional(), sourceVersion: z.string(), code: z.string(),
    companions: z.array(z.object({ relativePath: z.string(), sourceVersion: z.string() })).optional(),
    symbol: FlaLibrarySymbolSchema.optional(),
    scene: z.object({ name: z.string(), sourceTimelineIndex: z.int().nonnegative() }).optional(),
  })),
  nextOffset: z.int().nullable(), diagnosticCount: z.int(), coverage: LibraryScanCoverageSchema.optional(),
  diagnostics: z.array(z.object({ relativePath: z.string().optional(), code: z.string(), sourceVersion: z.string().optional() })).optional(),
  scan: z.object({ fileOffset: z.int(), filesScanned: z.int(), nextFileOffset: z.int().nullable() }),
});
const ActorGroups = z.object({ roles: z.array(z.object({ groups: z.array(z.object({
  profile: ArsenalProfileSchema, choices: z.array(z.object({ libraryItemName: z.string(),
    nextCommand: z.object({ params: z.object({ expectedSource: z.string(), relativePath: z.string(), archiveEntry: z.string().optional() }) }),
  })),
})) })) });

type PictureServices = {
  media?: import('./desktop-automation-library').LibraryVideoReader & import('../services/AssetMetadataService').AudioMetadataProbe;
  shrink?: Shrink; motion?: ReturnType<typeof createArsenalMotion>; shelf?: ArsenalShelf; visual?: ReturnType<typeof createLibraryVisualSearch>; thumbnail?: ThumbnailGenerator };
const Related = z.array(z.object({ nextCommand: z.object({ params: z.object({ file: z.string() }) }) }));
const Pictures = z.object({
  candidates: z.array(z.object({
    root: z.string(), relativePath: z.string(), sourceVersion: z.string(), availability: z.enum(['cloud-only', 'unknown']).optional(), score: z.number().optional(),
    related: Related.optional(), comparisons: z.array(LibraryVisualComparisonSchema).max(10).optional(),
  })),
  method: z.enum(['filename', 'color-layout', 'chinese-clip-vit-b-16']).optional(),
  modelVersion: z.hash('sha256').optional(), textModelVersion: z.hash('sha256').optional(),
  execution: LibraryVisualExecutionSchema.optional(), elapsedMs: z.int().nonnegative().optional(),
  limitations: z.array(LibraryVisualLimitationSchema).optional(),
  visualProgress: LibraryVisualProgressSchema.optional(),
  partSuggestions: z.array(LibraryPartSuggestionSchema).max(8).optional(),
  nextOffset: z.int().nullable().optional(), diagnosticCount: z.int().optional(),
  scan: z.object({ filesScanned: z.int(), reusedFiles: z.int().nonnegative().optional(), nextFileOffset: z.int().nullable(), unreadable: z.int(),
    unavailableDirectories: z.int() }).optional(),
});
async function findPictures(visual: PictureServices['visual'], directory: string,
  operation: Extract<FlaLibraryOperation, { kind: 'visual' }>, signal: AbortSignal, shelf?: ArsenalShelf): Promise<FlaLibraryResult> {
  if (!visual) throw Error('图片检索服务未就绪。');
  const { text, reference, fileOffset, pixels, aspect, pathFilter, contrast, references, historyGuard } = operation;
  if (historyGuard && !shelf) throw Error('历史来源授权无法核对。');
  const access = historyGuard && shelf ? { mayPreview: shelf.mayPreview, takeVisual: () => true } : undefined;
  const pins = references ?? (reference ? [reference] : []);
  if (access) {
    const checked = (await prepareLibraryHistoryCheck(directory, pins.map(({ relativePath, sourceVersion }) => ({ relativePath, sourceVersion })), signal, access.mayPreview))();
    if (checked.some(row => row.status !== 'current')) throw Error('历史参考已失效或撤权，请更换后重查。');
  }
  const result = text || reference || pixels || references
    ? await visual.search({ name: 'library.visual', roots: [directory], text, search: pathFilter, fileOffset, limit: 48,
      references: references ? references.map(({ sourceVersion, ...condition }) => ({
        root: directory, expectedSource: sourceVersion, ...condition, candidateRegion: condition.region,
      })) : reference ? contrast ? contrast.map(condition => ({ root: directory, relativePath: reference.relativePath,
        expectedSource: reference.sourceVersion, ...condition })) : [{ root: directory, relativePath: reference.relativePath,
        expectedSource: reference.sourceVersion, region: reference.region, aspect }] : undefined }, signal, pixels, aspect, access)
    : await visual.browse(directory, fileOffset, signal);
  const { candidates, method, modelVersion, textModelVersion, execution, elapsedMs, limitations, partSuggestions, scan, nextOffset, diagnosticCount, visualProgress } = Pictures.parse(data(result));
  const key = ({ relativePath, sourceVersion }: { relativePath: string; sourceVersion: string }) => JSON.stringify([relativePath, sourceVersion]);
  const items = [];
  for (const { root, ...candidate } of candidates) {
    signal.throwIfAborted();
    // Don't enumerate related paths of a presently restricted source. For
    // allowed sources, finish every awaited decoration before final re-pins.
    if (access && (!access.mayPreview(path.join(root, candidate.relativePath)) ||
      !access.mayPreview(path.join(directory, candidate.relativePath)))) continue;
    const related = candidate.related ?? await visual.related({ root, relativePath: candidate.relativePath });
    items.push({ ...candidate, related: related.map(x => x.nextCommand.params.file) });
  }
  const sources = [...new Map([...pins, ...items, ...(partSuggestions?.flatMap(part => part.candidate ? [part.candidate] : []) ?? [])]
    .map(({ relativePath, sourceVersion }) => [key({ relativePath, sourceVersion }), { relativePath, sourceVersion }])).values()];
  const finalCheck = access ? await prepareLibraryHistoryCheck(directory, sources, signal, access.mayPreview) : undefined;
  // This is the publisher's last await. Perform the synchronous final
  // metadata/parent-path and grant sweep directly before returning the page.
  const current = finalCheck ? new Set(finalCheck().filter(row => row.status === 'current').map(key)) : undefined;
  if (current && pins.some(pin => !current.has(key(pin)))) throw Error('历史参考已失效或撤权，请更换后重查。');
  const visibleParts = current ? partSuggestions?.map(part => part.candidate && !current.has(key(part.candidate))
    ? { ...part, candidate: null } : part) : partSuggestions;
  const visibleItems = current ? items.filter(item => current.has(key(item))) : items;
  return { kind: 'pictures', method: method ?? 'browse',
    ...(execution ? { execution, elapsedMs, reusedFiles: scan?.reusedFiles } : {}),
    ...(modelVersion ? { modelVersion } : {}), ...(textModelVersion ? { textModelVersion } : {}), ...(limitations?.length ? { limitations } : {}),
    ...(visibleParts ? { partSuggestions: visibleParts } : {}), ...(visualProgress && !current && { visualProgress }), items: visibleItems, scanned: scan?.filesScanned ?? items.length,
    skipped: scan ? scan.unreadable + scan.unavailableDirectories : diagnosticCount ?? 0,
    next: scan?.nextFileOffset ?? nextOffset ?? null };
}

// Keep ordinary grid images on the browser's bitmap decoder. Larger files
// and large decoded surfaces still use the downscaled media-tool preview.
async function coverSource(root: string, operation: Extract<FlaLibraryOperation, { kind: 'thumbnail' }>,
  signal: AbortSignal): Promise<FlaLibraryResult | null> {
  const { relativePath, sourceVersion } = operation;
  if (!/\.(png|jpe?g|webp)$/iu.test(relativePath)) throw Error('请选择图片。');
  const current = await resolveLibrarySource({ root, relativePath, expectedSource: sourceVersion }, false, new HashService(), signal);
  if (current.reason) throw Error(previewFailureMessage(current.reason));
  if (current.animatedImage) return null;
  if (current.kind !== 'image' || !current.mime) throw Error('图片已变化或无法读取。');
  if (current.before.size > BigInt(MAX_LIBRARY_COVER_BYTES)) return null;
  const { source } = current;
  const { width, height, mimeType } = await new MediaInspectionService().inspectForPreview(source, current.mime);
  if (!width || !height || width * height > 8_000_000 ||
      (mimeType !== 'image/png' && mimeType !== 'image/jpeg' && mimeType !== 'image/webp')) return null;
  signal.throwIfAborted();
  const file = await open(source, 'r');
  try {
    const bytes = new Uint8Array(Number(current.before.size));
    if (selectedSourceVersion(await file.stat({ bigint: true })) !== sourceVersion ||
        (await file.read(bytes, 0, bytes.length, 0)).bytesRead !== bytes.length ||
        !await matchesSelectedSource(source, sourceVersion)) throw Error('图片已变化或无法读取。');
    signal.throwIfAborted();
    return { kind: 'cover', mimeType, bytes };
  } finally { await file.close(); }
}

const Snapshot = FlaStaticSnapshotCommitRequestSchema.shape;
const SequenceAction = z.object({ params: z.object({ range: FlaFrameSequenceRangeSchema }) });
const Selection = z.object({
  jobId: z.uuid(), previewId: z.uuid(), code: z.string(), pngBase64: z.string(),
  actions: z.object({
    snapshot: z.object({ params: z.object({ inspectionSessionId: z.uuid() }) }),
    sequence: SequenceAction.optional(), sequenceSample: SequenceAction.optional(),
    parts: z.object({ params: z.object({ candidateId: z.string(), frameIndex: z.int().nonnegative() }) }).optional(),
    graphic: z.object({ params: z.object({ candidateId: z.string(), frameIndex: z.int().nonnegative().optional() }) }).optional(),
  }),
  snapshot: z.object({ source: Snapshot.source, target: Snapshot.target, preview: Snapshot.preview }),
});
const nativePlan = z.object({ nextCommand: z.object({
  name: z.literal('fla.graphic.import'), params: z.object({ plan: FlaGraphicInstanceCommitRequestSchema.shape.plan }),
}) });

function data(result: DesktopAutomationResult) {
  if (!result.ok) {
    if (result.message === 'SOURCE_CHANGED') throw Error('来源已更新，请重新搜索。');
    if (result.message === 'LOW_DISK_VISUAL_PAUSED') throw Error('可用空间不足，识图暂缓；仍可按名称查找。');
    if (result.message === 'VISUAL_WORKLOAD_PAUSED') throw Error('识图已暂停，可在素材缓存中恢复或按名称查找。');
    if (result.code === 'UNAVAILABLE') throw Error('正在处理另一项素材，请稍后重试。');
    throw Error('当前素材已失效，请重新选择。');
  }
  return result.data;
}

const Failure = z.object({
  code: z.string().optional(), message: z.string().optional(), completedFrameCount: z.int().nonnegative().optional(),
});

export function explainSymbolFailure(error: unknown, startFrameIndex = 0) {
  const info = Failure.safeParse(error).data;
  const frame = info?.completedFrameCount === undefined ? '此元件' : '第 ' + (startFrameIndex + info.completedFrameCount + 1) + ' 帧';
  const message = info?.message ?? '';
  if (message.includes('MOTION_ISOLATION_UNAVAILABLE')) return frame + '无法单独取此出场，请缩短选段或改选完整画面。';
  if (info?.code === 'SOURCE_CHANGED') return '来源已更新，请重新搜索。';
  if (info?.code === 'SYMBOL_NOT_FOUND') return '未找到这个元件，请重新搜索。';
  if (info?.code === 'FRAME_OUT_OF_RANGE') return '该帧已超出元件范围，请重新选帧。';
  if (message.includes('GlowFilter')) return frame + '的发光效果暂不支持，可改用已预览的静帧。';
  if (/filter interpolation|unsupported.*filter/iu.test(message)) return frame + '的滤镜暂不支持，可改用已预览的静帧。';
  if (info?.code?.includes('TIMEOUT')) return frame + '处理超时，请稍后重试。';
  if (info?.code?.includes('BUDGET') || info?.code?.includes('LIMIT')) return frame + '超出处理容量，请尝试静帧或较小的部件。';
  return frame + '未能按当前方式生成，请换一帧或更换采用方式。';
}

async function ready(read: () => DesktopAutomationResult, signal: AbortSignal, startFrameIndex = 0) {
  for (;;) {
    signal.throwIfAborted();
    const state = data(read());
    if (state.status === 'completed') return state;
    if (state.status !== 'running') throw Error(explainSymbolFailure(state.error, startFrameIndex));
    await delay(100, undefined, { signal });
  }
}

/** Only the selected directory and this window's own preview are accessible here. */
export function createFlaSymbolBrowser(getJobs: () => Jobs | undefined, getGenerator?: () => ThumbnailGenerator,
  index?: Parameters<typeof searchDesktopLibrary>[2], pictures: PictureServices = {}): FlaSymbolBrowser {
  const thumbnails = new Set<AbortController>();
  let active: { id: string; directory: string; relativePath: string; sourceVersion: string; archiveEntry?: string; expectedDigest?: string;
    jobs: Jobs; sequenceId?: string; subjectKey?: string; choices?: { previewId: string; partId: string;
      single?: { unitId: string; address: string; frameIndex: number } } } | undefined;
  let controller: AbortController | undefined;
  let rehearsal: { previewId: string; sequenceId?: string; signal: AbortSignal } | undefined;
  function close() {
    for (const entry of thumbnails) entry.abort();
    thumbnails.clear();
    resetSelection();
  }
  function resetSelection() {
    pictures.motion?.clear();
    controller?.abort();
    controller = undefined;
    if (active) active.jobs.cancelSymbol(active.id);
    active = undefined;
  }
  return { close, async read(directory, operation) {
    if (operation.kind === 'cancel') {
      if (!operation.jobId || operation.jobId === active?.id) close();
      return null;
    }
    if (operation.kind === 'rehearsal-stop' || operation.kind === 'rehearsal-progress') {
      if (!active || active.id !== operation.jobId || active.directory !== directory ||
        !rehearsal || rehearsal.previewId !== operation.previewId || rehearsal.signal !== controller?.signal) return null;
      if (operation.kind === 'rehearsal-stop') {
        controller.abort();
        if (rehearsal.sequenceId) active.jobs.cancelSequence(active.id, rehearsal.sequenceId);
        return null;
      }
      if (!rehearsal.sequenceId) return null;
      const progress = active.jobs.sequenceStatus(active.id, rehearsal.sequenceId);
      if (!progress.ok) return null;
      const { completedFrameCount, totalFrameCount } = z.object({
        completedFrameCount: z.int().nonnegative(), totalFrameCount: z.int().positive(),
      }).parse(progress.data);
      return { kind: 'rehearsal-progress', done: completedFrameCount, total: totalFrameCount };
    }
    if (operation.kind === 'motion-stop') { pictures.motion?.clear(); return null; }
    if (operation.kind === 'motion-compare') {
      if (controller || !pictures.motion || !pictures.shelf) return null;
      return pictures.motion.compare(directory, operation,
        source => pictures.shelf!.mayPreview(source) && pictures.shelf!.canOperateLexical(source, 2));
    }
    if (operation.kind === 'motion') {
      if (controller || !pictures.motion) return null;
      if (operation.expectedDigest && !pictures.shelf) return null;
      return pictures.motion.sample(directory, operation, operation.expectedDigest && pictures.shelf
        ? source => pictures.shelf!.mayPreview(source) && pictures.shelf!.canOperateLexical(source, 2) : undefined);
    }
    if (operation.kind === 'agent-access' || operation.kind === 'agent-source-preferences') {
      if (!pictures.shelf) throw Error('选集服务暂不可用。');
      const agentAccess = operation.kind === 'agent-access' ? await pictures.shelf.setAgentAccess(directory, operation.scope)
        : await pictures.shelf.setSourcePreferences(directory, operation.preferences);
      return { kind: 'shelf', items: [], next: null, agentAccess };
    }
    if (operation.kind === 'agent-preview') {
      if (!pictures.shelf) throw Error('选集服务暂不可用。');
      const agentPreview = await pictures.shelf.setAgentPreview(directory, operation.allowed);
      return { kind: 'shelf', items: [], next: null, agentPreview };
    }
    if (operation.kind === 'shelf') {
      if (!pictures.shelf) throw Error('选集服务暂不可用。');
      const { action } = operation;
      if (action.type === 'keep' && (active?.id !== action.jobId || active.directory !== directory)) {
        throw Error('请先预览当前目录中的元件。');
      }
      const jobs = active?.jobs;
      return pictures.shelf.run(directory, action, 'director', jobs?.shelfSelection.bind(jobs));
    }
    if (operation.kind === 'retrieve-source') {
      const request = new AbortController();
      thumbnails.add(request);
      try {
        const { relativePath, sourceVersion } = operation;
        const reply = data(await previewDesktopLibrary({ name: 'library.preview', mode: 'retrieve',
          candidates: [{ root: directory, relativePath, expectedSource: sourceVersion }] }, undefined, request.signal));
        const [result] = z.array(z.object({ status: z.string(), reason: z.string().optional(), sourceVersion: z.string().optional() })).parse(reply.results);
        if (result?.status !== 'retrieved' || !result.sourceVersion) throw Error(previewFailureMessage(result?.reason));
        return { kind: 'source-retrieved', relativePath, sourceVersion: result.sourceVersion };
      } catch (error) {
        if (request.signal.aborted) return null;
        throw error;
      } finally { thumbnails.delete(request); }
    }
    if (operation.kind === 'inspection-handoff') {
      const jobs = getJobs();
      if (!jobs) throw Error('助手精查批次不可用。');
      const request = new AbortController();
      thumbnails.add(request);
      try { return await jobs.reviewInspectionHandoff(directory, operation.batchId, request.signal, operation.coverId, operation.presentationPins); }
      finally { thumbnails.delete(request); }
    }
    if (operation.kind === 'history-check') {
      if (!pictures.shelf) throw Error('历史来源授权无法核对。');
      const request = new AbortController();
      thumbnails.add(request);
      try {
        return { kind: 'history-check', sources: (await prepareLibraryHistoryCheck(directory, operation.sources, request.signal, pictures.shelf.mayPreview))() };
      } finally { thumbnails.delete(request); }
    }
    if (operation.kind === 'thumbnail' || operation.kind === 'editable-svg') {
      const request = new AbortController();
      thumbnails.add(request);
      try {
        const { relativePath, sourceVersion } = operation;
        if (operation.kind === 'editable-svg') {
          const { svg, expectedSource } = await readLibrarySvg({ root: directory, relativePath, expectedSource: sourceVersion }, request.signal);
          return { kind: 'editable-svg', svg, sourceVersion: expectedSource };
        }
        if (!/\.(png|jpe?g|webp|svg|gif|apng)$/iu.test(relativePath)) throw Error('请选择图片。');
        if (operation.historyGuard && !pictures.shelf) throw Error('历史来源授权无法核对。');
        if (!operation.historyGuard && operation.preferBitmap && !operation.large && /\.(png|jpe?g|webp)$/iu.test(relativePath)) {
          const cover = await coverSource(directory, operation, request.signal);
          if (cover) return cover;
        }
        const generator = operation.large ? getGenerator?.() : pictures.thumbnail;
        return { kind: 'thumbnail', ...await libraryPictureCover({ root: directory, relativePath,
          expectedSource: sourceVersion }, generator, request.signal, pictures.media, operation.historyGuard ? pictures.shelf?.mayPreview : undefined) };
      } catch (error) {
        if (request.signal.aborted) return null;
        throw error;
      } finally { thumbnails.delete(request); }
    }
    if (operation.kind === 'search' && operation.preservePreview) {
      if (controller) throw Error('当前预览正在处理，稍后再查找。');
    } else if (operation.kind === 'search' || operation.kind === 'inspect') resetSelection();
    else if (operation.kind !== 'visual' && operation.kind !== 'profile' && operation.kind !== 'media' &&
        operation.kind !== 'media-preview' && operation.kind !== 'audio-similar' && operation.kind !== 'audio-purpose' && (active?.id !== operation.jobId || active.directory !== directory)) {
      throw Error('请选择当前目录中的元件。');
    }
    pictures.motion?.clear();
    controller?.abort();
    const { signal } = controller = new AbortController();
    if (operation.kind === 'rehearse') rehearsal = { previewId: operation.previewId, signal };
    let trialEvidence: { selected: NonNullable<ReturnType<Jobs['shelfSelection']>>;
      jobId: string; previewId: string; sequenceId: string; range: { startFrameIndex: number; endFrameIndex: number };
      failure: 'render-failed' | 'preview-failed' } | undefined;
    async function retainTrial(outcome: 'rendered' | 'render-failed' | 'preview-failed', fps?: number) {
      if (!trialEvidence || !pictures.shelf || signal.aborted) return false;
      const { selected, jobId, previewId, sequenceId, range } = trialEvidence;
      try {
        return await pictures.shelf.recordActorTrial(directory, selected, { jobId, previewId, sequenceId, range, outcome, fps }, signal);
      } catch { return false; }
    }
    try {
      if (operation.kind === 'media') {
        const { search, offset, filter } = operation;
        const page = data(await searchDesktopLibrary({ name: 'library.search', roots: [directory], search, offset, limit: 48,
          scope: filter === 'sequence' ? 'image-sequences' : filter === 'psd' ? undefined : 'media',
          extensions: filter === 'sequence' ? undefined : filter === 'psd' ? ['psd'] : filter === 'audio' ? ['mp3', 'wav']
            : filter === 'video' ? ['gif', 'mov', 'mp4', 'webm', 'apng', 'png', 'webp'] : undefined }, signal, index));
        const items = z.array(LibraryMediaItem.extend({ related: Related.optional() })).parse(page.candidates)
          .map(({ related, ...item }) => related ? { ...item, related: related.map(r => r.nextCommand.params.file) } : item);
        return { kind: 'media', items,
          skipped: z.int().parse(page.diagnosticCount), next: z.int().nullable().parse(page.nextOffset) };
      }
      if (operation.kind === 'audio-purpose') {
        const root = await openLibraryRoot(directory);
        const query = operation.purpose.toLowerCase().normalize('NFC');
        const matches = (value: string) => value.toLowerCase().normalize('NFC').includes(query);
        const rows: Array<{ item: z.infer<typeof LibraryMediaItem>; basis?: 'filename' | 'recorded-usage';
          usage?: string; canonical: string }> = [];
        for (const item of operation.candidates) {
          signal.throwIfAborted();
          try {
            // Do not inspect audio or dossiers for cloud, invalid or stale files.
            const source = await resolveLibrarySource({ root, relativePath: item.relativePath, expectedSource: item.sourceVersion },
              false, new HashService(), signal);
            if (source.reason || source.kind !== 'audio') continue;
            const report = await pictures.shelf?.run(root, { type: 'material-dossier', anchor: item, category: 'audio' }, 'director');
            signal.throwIfAborted();
            const usage = report?.kind === 'material-dossier' ? report.fields.find(row => row.field === 'usage')?.current?.entry.value : undefined;
            const text = typeof usage === 'string' ? usage : undefined;
            const basis = text && matches(text) ? 'recorded-usage' : matches(item.relativePath) ? 'filename' : undefined;
            rows.push({ item: { ...item, kind: 'audio' }, basis, usage: text, canonical: source.source });
          } catch { signal.throwIfAborted(); }
        }
        const local = await Promise.all(rows.map(row => queryWindowsFileAvailability(row.canonical, signal)));
        signal.throwIfAborted();
        const current = rows.filter((row, i) => local[i] === 'local' &&
          matchesSelectedSourceSync(path.join(root, row.item.relativePath), row.item.sourceVersion, row.canonical));
        return { kind: 'audio-purpose', requested: operation.candidates.length, skipped: operation.candidates.length - current.length,
          results: current.flatMap(({ item, basis, usage }) => basis ? [{ item, basis, ...(usage && { usage }) }] : []) };
      }
      if (operation.kind === 'audio-similar') {
        if (!pictures.media) throw Error('声音解码服务暂不可用。');
        return compareDesktopLibraryAudio(directory, operation, signal, pictures.media);
      }
      if (operation.kind === 'media-preview') {
        const { relativePath, sourceVersion, referenceRange, auditionRange, motion, sequence, verifyVideo, verifyAudio, videoCue } = operation;
        const reply = data(await previewDesktopLibrary({ name: 'library.preview',
          candidates: [{ root: directory, relativePath, expectedSource: sourceVersion, referenceRange, auditionRange, motion, sequence, ...(verifyVideo && { verifyVideo }), ...(verifyAudio && { verifyAudio }), ...(videoCue && { videoCue }),
            layerImages: /\.psd$/iu.test(relativePath) || undefined }] },
        getGenerator?.() ?? pictures.thumbnail, signal, pictures.media, undefined, pictures.media));
        const [preview] = z.array(z.looseObject({ status: z.string() })).parse(reply.results);
        if (!preview || preview.status === 'unavailable') throw Error(previewFailureMessage(preview?.reason));
        // Only the preview bytes and measurements cross the picker boundary.
        return { kind: 'media-preview', ...LibraryMediaPreview.parse(preview) };
      }
      if (operation.kind === 'profile') {
        const actorRoot = await openLibraryRoot(directory);
        const links = pictures.shelf?.actors(actorRoot);
        const actor = links?.get(actorKey(operation, operation.libraryItemName));
        const files = links && actor ? new Set([...links.values()].filter(link => link.label === actor.label).map(link => link.file)) : undefined;
        const result = await castDesktopLibrary({ name: 'library.cast', roots: [directory], file: files ? undefined : operation.relativePath,
          scope: operation.includeLibrary ? 'fla-library' : 'fla-stage', detail: 'full',
          roles: [{ id: 'selected', lock: operation.code, profileOffset: operation.offset, purpose: operation.purpose }] }, signal, index, pictures.shelf, files);
        const matches = ActorGroups.parse(data(result)).roles[0]?.groups.filter(({ choices }) => {
          return choices.some(choice => {
            const item = choice.nextCommand.params;
            return choice.libraryItemName === operation.libraryItemName && item.expectedSource === operation.sourceVersion &&
              item.archiveEntry === operation.archiveEntry && item.relativePath === operation.relativePath;
          });
        });
        if (matches?.length !== 1) throw Error('来源已变化或未找到对应造型，请重新搜索。');
        const profile = matches[0]!.profile;
        // Only this explicitly chosen source may be fingerprinted; peers in
        // the historical group are still name/catalog suggestions.
        if (profile.recordedAssignment && actor?.digest) {
          const selected = await resolveLibrarySource({ root: directory, relativePath: operation.relativePath,
            archiveEntry: operation.archiveEntry, expectedSource: operation.sourceVersion }, true, new HashService(), signal).catch(() => undefined);
          signal.throwIfAborted();
          const latest = pictures.shelf?.actors(actorRoot).get(actorKey(operation, operation.libraryItemName));
          if (selected && !selected.reason && selected.selectedVersion &&
              latest?.label === profile.label && latest.digest === actor.digest &&
              splitSelectedSourceVersion(selected.selectedVersion).digest === actor.digest) {
            profile.selectedAssignmentVerified = true;
            if (profile.total === 1) profile.assigned = true;
          }
        }
        return profile;
      }
      if (operation.kind === 'visual') return await findPictures(pictures.visual, directory, operation, signal, pictures.shelf);
      if (operation.kind === 'search') {
        const page = Page.parse(data(await searchDesktopLibrary({ name: 'library.search', roots: [directory],
          scope: operation.scenes ? 'fla-scenes' : operation.includeLibrary ? 'fla-library' : 'fla-stage',
          search: operation.search, file: operation.file, pathFilter: operation.pathFilter, exactName: operation.exactName, limit: 24, ...operation.cursor }, signal, index, undefined, undefined,
          pictures.shelf ? (source, deadline) => pictures.shelf!.sourceEvidence(source, 'director', deadline) : undefined)));
        const { fileOffset, filesScanned, nextFileOffset } = page.scan;
        const repeated = operation.cursor?.offset !== undefined;
        const pendingSources = page.diagnostics?.flatMap(row => ['CLOUD_SOURCE_PENDING', 'SOURCE_AVAILABILITY_UNKNOWN'].includes(row.code) && row.relativePath && row.sourceVersion
          ? [{ relativePath: row.relativePath, sourceVersion: row.sourceVersion,
            availability: row.code === 'CLOUD_SOURCE_PENDING' ? 'cloud-only' as const : 'unknown' as const }] : []);
        return { kind: 'page', scanned: repeated ? 0 : filesScanned, skipped: repeated ? 0 : page.diagnosticCount,
          ...(pendingSources?.length && { pendingSources }), ...(page.coverage && { coverage: page.coverage }),
          items: page.candidates.map(({ symbol, scene, ...file }) => {
            if (symbol) return { ...file, ...symbol };
            if (!scene) throw Error('找不到场景。');
            const { sourceTimelineIndex, name } = scene;
            const source = file.archiveEntry ?? file.relativePath;
            const stem = path.basename(source).toLowerCase() === 'domdocument.xml'
              ? path.basename(path.dirname(source)) : path.parse(source).name;
            const label = '第 ' + (sourceTimelineIndex + 1) + ' 场';
            const title = name && !/^(场景|scene)\s*\d+$/iu.test(name) ? name + ' · ' + label : label;
            return { ...file, sourceTimelineIndex, scene: name, libraryItemName: label, displayName: [stem, title].filter(Boolean).join(' · ') };
          }),
          next: page.nextOffset !== null ? { fileOffset, fileLimit: filesScanned, offset: page.nextOffset }
            : nextFileOffset !== null ? { fileOffset: nextFileOffset } : null };
      }
      const jobs = getJobs();
      if (!jobs?.hasSnapshotPreview) throw Error('元件预览服务未就绪。');
      const grant = (file: string) => !!pictures.shelf && pictures.shelf.mayPreview(file) && pictures.shelf.canOperateLexical(file, 2);
      async function pinHandoff(session: NonNullable<typeof active>) {
        const lexical = path.resolve(session.directory, session.relativePath);
        const source = jobs!.sourceForJob(session.id);
        if (!session.expectedDigest || !source || !grant(lexical) || !grant(source)) throw Error('SOURCE_CHANGED_OR_RESTRICTED');
        const ref = { root: session.directory, relativePath: session.relativePath, expectedSource: session.sourceVersion, archiveEntry: session.archiveEntry };
        const pin = await resolveLibrarySource(ref, true, new HashService(), signal, grant);
        if (pin.reason || pin.kind !== 'fla' || pin.source !== source || splitSelectedSourceVersion(pin.selectedVersion).digest !== session.expectedDigest)
          throw Error('SOURCE_CHANGED_OR_RESTRICTED');
        return () => {
          signal.throwIfAborted();
          if (active !== session || jobs!.sourceForJob(session.id) !== source || !grant(lexical) || !grant(source) ||
              !matchesSelectedSourceSync(lexical, pin.sourceVersion, source)) throw Error('SOURCE_CHANGED_OR_RESTRICTED');
        };
      }
      if (operation.kind === 'inspect') {
        if (operation.expectedDigest && !pictures.shelf) throw Error('助手来源权限不可核对。');
        const { relativePath, sourceVersion, libraryItemName, archiveEntry } = operation;
        const started = data(await inspectDesktopLibrary({ name: 'library.inspect', root: directory, relativePath,
          archiveEntry, expectedSource: sourceVersion, libraryItemName, sourceTimelineIndex: operation.sourceTimelineIndex,
          frameIndex: operation.frameIndex }, signal, (...args) => {
            if (operation.expectedDigest && splitSelectedSourceVersion(args[1]).digest !== operation.expectedDigest)
              return { ok: false, code: 'INVALID_REQUEST', message: 'SOURCE_CHANGED' };
            return jobs.start(...args);
          }, operation.expectedDigest && pictures.shelf
            ? source => [path.resolve(directory, relativePath), source].every(file =>
              pictures.shelf!.mayPreview(file) && pictures.shelf!.canOperateLexical(file, 2)) : undefined));
        const id = z.uuid().parse(started.jobId);
        if (signal.aborted) { jobs.cancelSymbol(id); return null; }
        active = { id, directory, relativePath, sourceVersion, archiveEntry, expectedDigest: operation.expectedDigest, jobs };
      } else if (operation.kind === 'frame') {
        if (active?.expectedDigest) (await pinHandoff(active))();
        data(jobs.changeSymbolFrame(operation.jobId, operation.previewId, operation.frameIndex));
      }
      const id = active!.id;
      const selection = Selection.parse(await ready(() => jobs.symbolStatus(id), signal));
      const { actions, snapshot, previewId } = selection;
      const guarded = active?.expectedDigest ? active : undefined;
      if (guarded) {
        if (jobs.originalDigestForPreview(id, snapshot.source.sha256) !== guarded.expectedDigest) throw Error('SOURCE_CHANGED_OR_RESTRICTED');
        (await pinHandoff(guarded))();
      }
      if (operation.kind === 'motion-ranges') {
        if (operation.previewId !== previewId) throw Error('预览已变化，请重新选择。');
        const single = active?.choices?.previewId === previewId ? active.choices.single : undefined;
        if (operation.unitId && operation.unitId !== single?.unitId) throw Error('出场已变化，请重新点选。');
        const choices = await jobs.motionChoices(id, previewId, signal, operation.cursor, operation.unitId ? single : undefined);
        if (guarded) (await pinHandoff(guarded))();
        if (!choices || active?.id !== id) throw Error('此来源的动作暂时无法连续核对。');
        return choices;
      }
      if (operation.kind === 'companion') {
        // Companion media was not an exact submitted handoff candidate.
        // The director can explicitly open it through the ordinary source route.
        if (guarded) throw Error('助手批次不核对配图，请从普通来源明确选择。');
        if (operation.previewId !== previewId || !active || !isPairedPreview(active.relativePath, operation.relativePath)) {
          throw Error('配图与当前来源不匹配。');
        }
        if (pictures.shelf && await pictures.shelf.materialDetached(directory,
          { relativePath: active.relativePath, sourceVersion: active.sourceVersion, archiveEntry: active.archiveEntry },
          { relativePath: operation.relativePath, sourceVersion: operation.sourceVersion })) {
          throw Error('该配图已解除关联，可从资源库独立查看。');
        }
        const ref = { root: directory, relativePath: operation.relativePath, expectedSource: operation.sourceVersion };
        const pin = async () => {
          const result = await resolveLibrarySource(ref, true, new HashService(), signal);
          if (result.reason) throw Error(previewFailureMessage(result.reason));
          return splitSelectedSourceVersion(result.selectedVersion).digest!;
        };
        const companionDigest = await pin();
        const cover = await libraryPictureCover(ref, getGenerator?.() ?? pictures.thumbnail, signal, pictures.media);
        if (await pin() !== companionDigest) throw Error('素材版本已变化，请重新预览。');
        return { kind: 'companion', ...cover, companionDigest };
      }
      if (operation.kind !== 'prepare' && operation.kind !== 'rehearse') {
        const modes: Extract<FlaLibraryResult, { kind: 'preview' }>['modes'] = ['snapshot'];
        const sample = actions.sequenceSample?.params.range;
        if (actions.sequence || sample) modes.push('sequence');
        if (actions.graphic) modes.push('graphic');
        if (actions.parts && snapshot.target.kind === 'graphic-symbol') modes.push('definition');
        return { kind: 'preview', jobId: id, previewId, code: selection.code, target: snapshot.target,
          pngBase64: selection.pngBase64, modes, ...(sample ? { suggestedClip: {
            startFrameIndex: sample.startFrameIndex, endFrameIndex: sample.endFrameIndex,
          } } : {}) };
      }
      if (operation.previewId !== previewId) throw Error('预览已变化，请重新选择。');
      const mode = operation.kind === 'rehearse' ? 'sequence' : operation.mode;
      let prepared: Extract<FlaLibraryResult, { kind: 'ready' }>['prepared'] | undefined;
      let choices: Extract<FlaLibraryResult, { kind: 'occurrences' | 'pick-occurrence' }> | undefined;
      if (mode === 'snapshot') {
        prepared = { mode, sessionId: actions.snapshot.params.inspectionSessionId,
          confirmedPreviewRequestId: previewId, ...snapshot };
      } else if (mode === 'sequence' && (actions.sequence || actions.sequenceSample)) {
        const chosen = operation.clip ?? actions.sequence?.params.range;
        if (!chosen) throw Error('请先设置选段的起止帧。');
        const { startFrameIndex, endFrameIndex } = chosen;
        const parsed = FlaFrameSequenceRangeSchema.safeParse({ startFrameIndex, endFrameIndex, renderTargetId: snapshot.target.renderTargetId });
        if (!parsed.success || parsed.data.endFrameIndex >= snapshot.target.frameCount) throw Error('请检查选段的起止帧。');
        const range = parsed.data;
        const session = active!;
        const cached = session.sequenceId && jobs.sequenceManifest(id, session.sequenceId);
        const subject = operation.clip?.subject;
        const subjectKey = subject && JSON.stringify([subject, !!operation.clip?.subjectOnly]);
        const reuse = cached && session.subjectKey === subjectKey && cached.range.renderTargetId === range.renderTargetId &&
          cached.range.startFrameIndex === range.startFrameIndex && cached.range.endFrameIndex === range.endFrameIndex;
        const direct = subject && { range: { startFrameIndex, endFrameIndex,
          occurrenceSymbol: subject.occurrenceSymbol, sourceLayerName: subject.sourceLayerName, sourceAddress: subject.sourceAddress }, guarded: !!guarded,
          ...(operation.clip?.subjectOnly && { isolatedAddress: subject.sourceAddress }) };
        signal.throwIfAborted();
        if (direct && subject && !reuse) {
          // A named slot may be empty and reoccupied later. If the edit
          // no longer overlaps the selected window, inspect the gap too.
          const bridge = startFrameIndex > subject.windowEnd ? { startFrameIndex: subject.windowEnd, endFrameIndex: startFrameIndex }
            : endFrameIndex < subject.windowStart ? { startFrameIndex: endFrameIndex, endFrameIndex: subject.windowStart } : undefined;
          const verified = z.object({ status: z.literal('measured'), occurrence: z.object({ sourceAddress: z.literal(subject.sourceAddress) }) });
          for (const check of bridge ? [bridge, direct.range] : [direct.range]) {
            if (check.endFrameIndex - check.startFrameIndex >= 24) throw Error('请在新位置重新选取部件动作。');
            const result = data(await jobs.symbolFrames(id, previewId, '', 0, 5, { ...direct.range, ...check }, guarded ? grant : () => true));
            signal.throwIfAborted();
            if (!verified.safeParse(result.motion).success) throw Error('选段中部件发生变化，请调整起止帧或重新选取动作。');
          }
          if (guarded) (await pinHandoff(guarded))();
          signal.throwIfAborted();
        }
        const sequenceId = reuse ? cached.sequence.requestId : z.uuid().parse(data(jobs.startSequence(id, range, direct)).sequenceId);
        session.sequenceId = sequenceId;
        session.subjectKey = subjectKey;
        if (operation.kind === 'rehearse') {
          rehearsal = { previewId, sequenceId, signal };
          const selected = guarded ? undefined : jobs.shelfSelection(id, previewId);
          if (selected && selected.sourceTimelineIndex === undefined) trialEvidence = { selected, jobId: id, previewId, sequenceId,
            range: { startFrameIndex: range.startFrameIndex, endFrameIndex: range.endFrameIndex }, failure: 'render-failed' };
        }
        await ready(() => jobs.sequenceStatus(id, sequenceId), signal, startFrameIndex);
        if (trialEvidence) trialEvidence.failure = 'preview-failed';
        const manifest = jobs.sequenceManifest(id, sequenceId);
        if (!manifest) throw Error('逐帧预览已失效，请重新选择。');
        prepared = { mode, manifest };
      } else if (mode === 'definition' && actions.parts && snapshot.target.kind === 'graphic-symbol' && operation.kind === 'prepare') {
        const { candidateId, frameIndex } = actions.parts.params;
        const partId = z.uuid().parse(data(jobs.startParts(id, candidateId, 'parts', frameIndex)).previewId);
        const result = await ready(() => jobs.partStatus(id, partId), signal);
        const definition = nativePlan.safeParse({ nextCommand: result.definitionCommand });
        if (!definition.success) throw Error('无法取得原始元件，请重新选择。');
        prepared = { mode, plan: definition.data.nextCommand.params.plan };
      } else if (mode === 'graphic' && actions.graphic && operation.kind === 'prepare') {
        const session = active!;
        const { candidateId, frameIndex } = actions.graphic.params;
        const { unitId, pick } = operation;
        if (pick && snapshot.target.kind !== 'scene') throw Error('请在原场景画面选取出场。');
        if (unitId && session.choices?.previewId !== previewId) throw Error('出场列表已失效，请重新选择。');
        const partId = unitId ? session.choices!.partId :
          z.uuid().parse(data(jobs.startParts(id, candidateId, 'graphic-instance', frameIndex, pick)).previewId);
        const result = await ready(() => jobs.partStatus(id, partId, undefined, false,
          { thumbnail: unitId ? undefined : pictures.shrink }), signal);
        if (result.canPickPart && !pick && !unitId && snapshot.target.kind === 'scene') {
          choices = { kind: 'pick-occurrence', frameIndex: frameIndex ?? 0 };
        } else if (result.occurrences) {
          const list = FlaLibraryResultSchema.parse(result.occurrences);
          if (list.kind !== 'occurrences') throw Error('出场列表已失效，请重新选择。');
          if (unitId) {
            if (!list.items.some(item => item.unitId === unitId)) throw Error('找不到所选出场，请重新选择。');
            const plan = FlaGraphicInstanceCommitRequestSchema.shape.plan.omit({ unitId: true }).parse(result.plan);
            prepared = { mode, plan: { ...plan, unitId } };
          } else {
            const only = snapshot.target.kind === 'scene' && list.items.length === 1 ? list.items[0] : undefined;
            session.choices = { previewId, partId,
              ...(only && { single: { unitId: only.unitId, address: only.address, frameIndex: list.frameIndex } }) };
            choices = list;
          }
        } else {
          const native = nativePlan.safeParse(result);
          if (unitId || !native.success) throw Error('当前画面没有匹配的可编辑实例，请换一种方式。');
          prepared = { mode, plan: native.data.nextCommand.params.plan };
        }
      } else throw Error('该元件不支持所选方式。');
      if (guarded) (await pinHandoff(guarded))();
      else if (!await jobs.verifyLibrarySource(id)) throw Error('来源已变化，请重新搜索。');
      signal.throwIfAborted();
      if (choices) return choices;
      if (!prepared) throw Error('请重新选择出场。');
      if (operation.kind === 'rehearse' && prepared.mode === 'sequence') {
        const sequenceId = prepared.manifest.sequence.requestId;
        const source = jobs.rehearsalSource(id, sequenceId);
        if (!source || !pictures.shrink) throw Error('此动作的试播画面暂不可用。');
        const clip = await makeRehearsal(sequenceId, source, pictures.shrink, signal);
        signal.throwIfAborted();
        if (guarded) {
          // A handoff is a read-only, grant-bound trial. Ordinary director
          // rehearsals retain their existing actor-trial history owner.
          (await pinHandoff(guarded))();
          return clip;
        }
        const receipt = await retainTrial('rendered', clip.fps);
        signal.throwIfAborted();
        return pictures.shelf && trialEvidence ? { ...clip, receipt: receipt ? 'recorded' : 'unavailable' } : clip;
      }
      return { kind: 'ready', prepared };
    } catch (error) {
      if (signal.aborted) return null;
      if (trialEvidence) {
        const status = active?.jobs.sequenceStatus(trialEvidence.jobId, trialEvidence.sequenceId);
        if (trialEvidence.failure === 'preview-failed' || status?.ok && status.data.status === 'failed') {
          await retainTrial(trialEvidence.failure);
        }
      }
      if (signal.aborted) return null;
      throw error;
    } finally {
      if (rehearsal?.signal === signal) rehearsal = undefined;
      if (controller?.signal === signal) controller = undefined;
    }
  } };
}
