import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type { DesktopAutomationResult } from '../../shared/desktop-automation-api';
import { FlaLibrarySymbolSchema, type FlaLibraryOperation, type FlaLibraryResult } from '../../shared/fla-library-api';
import { FlaFrameSequenceRangeSchema } from '../../shared/fla-frame-sequence-api';
import { FlaStaticSnapshotCommitRequestSchema } from '../../shared/fla-static-snapshot-api';
import { FlaGraphicInstanceCommitRequestSchema } from '../../shared/fla-graphic-instance-api';
import type { createDesktopFlaInspectionJobs } from './desktop-automation-fla';
import type { ThumbnailGenerator } from '../services/ThumbnailService';
import { inspectDesktopLibrary, searchDesktopLibrary, isPairedPng, previewDesktopLibrary } from './desktop-automation-library';

type Jobs = ReturnType<typeof createDesktopFlaInspectionJobs>;
export type FlaSymbolBrowser = {
  read(directory: string, operation: FlaLibraryOperation): Promise<FlaLibraryResult | null>;
  close(): void;
};

const Page = z.object({
  candidates: z.array(z.object({
    relativePath: z.string(), archiveEntry: z.string().optional(), sourceVersion: z.string(), code: z.string(),
    companions: z.array(z.object({ relativePath: z.string(), sourceVersion: z.string() })).optional(),
    symbol: FlaLibrarySymbolSchema,
  })),
  nextOffset: z.int().nullable(), diagnosticCount: z.int(),
  scan: z.object({ fileOffset: z.int(), filesScanned: z.int(), nextFileOffset: z.int().nullable() }),
});
const Snapshot = FlaStaticSnapshotCommitRequestSchema.shape;
const Selection = z.object({
  jobId: z.uuid(), previewId: z.uuid(), code: z.string(), pngBase64: z.string(),
  actions: z.object({
    snapshot: z.object({ params: z.object({ inspectionSessionId: z.uuid() }) }),
    sequence: z.object({ params: z.object({ range: FlaFrameSequenceRangeSchema }) }).optional(),
    graphic: z.object({ params: z.object({ candidateId: z.string() }) }).optional(),
  }),
  snapshot: z.object({ source: Snapshot.source, target: Snapshot.target, preview: Snapshot.preview }),
});
const nativePlan = z.object({ nextCommand: z.object({
  name: z.literal('fla.graphic.import'), params: z.object({ plan: FlaGraphicInstanceCommitRequestSchema.shape.plan }),
}) });

function data(result: DesktopAutomationResult) {
  if (!result.ok) {
    if (result.message === 'SOURCE_CHANGED') throw Error('来源已更新，请重新搜索。');
    if (result.code === 'UNAVAILABLE') throw Error('正在处理另一项素材，请稍后重试。');
    throw Error('当前素材已失效，请重新选择。');
  }
  return result.data;
}

const Failure = z.object({
  code: z.string().optional(), message: z.string().optional(), completedFrameCount: z.int().nonnegative().optional(),
});

export function explainSymbolFailure(error: unknown) {
  const info = Failure.safeParse(error).data;
  const frame = info?.completedFrameCount === undefined ? '此元件' : '第 ' + (info.completedFrameCount + 1) + ' 帧';
  const message = info?.message ?? '';
  if (info?.code === 'SOURCE_CHANGED') return '来源已更新，请重新搜索。';
  if (info?.code === 'SYMBOL_NOT_FOUND') return '未找到这个元件，请重新搜索。';
  if (info?.code === 'FRAME_OUT_OF_RANGE') return '该帧已超出元件范围，请重新选帧。';
  if (message.includes('GlowFilter')) return frame + '的发光效果暂不支持，可改用已预览的静帧。';
  if (/filter interpolation|unsupported.*filter/iu.test(message)) return frame + '的滤镜暂不支持，可改用已预览的静帧。';
  if (info?.code?.includes('TIMEOUT')) return frame + '处理超时，请稍后重试。';
  if (info?.code?.includes('BUDGET') || info?.code?.includes('LIMIT')) return frame + '超出处理容量，请尝试静帧或较小的部件。';
  return frame + '未能按当前方式生成，请换一帧或更换采用方式。';
}

async function ready(read: () => DesktopAutomationResult, signal: AbortSignal) {
  for (;;) {
    signal.throwIfAborted();
    const state = data(read());
    if (state.status === 'completed') return state;
    if (state.status !== 'running') throw Error(explainSymbolFailure(state.error));
    await delay(100, undefined, { signal });
  }
}

/** Only the selected directory and this window's own preview are accessible here. */
export function createFlaSymbolBrowser(getJobs: () => Jobs | undefined, getGenerator?: () => ThumbnailGenerator,
  index?: Parameters<typeof searchDesktopLibrary>[2]): FlaSymbolBrowser {
  let active: { id: string; directory: string; relativePath: string; jobs: Jobs } | undefined;
  let controller: AbortController | undefined;
  function close() {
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
    if (operation.kind === 'search' || operation.kind === 'inspect') close();
    else if (active?.id !== operation.jobId || active.directory !== directory) throw Error('请选择当前目录中的元件。');
    controller?.abort();
    const { signal } = controller = new AbortController();
    try {
      if (operation.kind === 'search') {
        const page = Page.parse(data(await searchDesktopLibrary({ name: 'library.search', roots: [directory],
          scope: operation.includeLibrary ? 'fla-library' : 'fla-stage', search: operation.search, limit: 24, ...operation.cursor }, signal, index)));
        const { fileOffset, filesScanned, nextFileOffset } = page.scan;
        const repeated = operation.cursor?.offset !== undefined;
        return { kind: 'page', scanned: repeated ? 0 : filesScanned, skipped: repeated ? 0 : page.diagnosticCount,
          items: page.candidates.map(({ symbol, ...file }) => ({ ...file, ...symbol })),
          next: page.nextOffset !== null ? { fileOffset, fileLimit: filesScanned, offset: page.nextOffset }
            : nextFileOffset !== null ? { fileOffset: nextFileOffset } : null };
      }
      const jobs = getJobs();
      if (!jobs?.hasSnapshotPreview) throw Error('元件预览服务未就绪。');
      if (operation.kind === 'inspect') {
        const { relativePath, sourceVersion, libraryItemName, archiveEntry } = operation;
        const started = data(await inspectDesktopLibrary({ name: 'library.inspect', root: directory, relativePath,
          archiveEntry, expectedSource: sourceVersion, libraryItemName }, signal, jobs.start));
        const id = z.uuid().parse(started.jobId);
        if (signal.aborted) { jobs.cancelSymbol(id); return null; }
        active = { id, directory, relativePath, jobs };
      } else if (operation.kind === 'frame') {
        data(jobs.changeSymbolFrame(operation.jobId, operation.previewId, operation.frameIndex));
      }
      const id = active!.id;
      const selection = Selection.parse(await ready(() => jobs.symbolStatus(id), signal));
      const { actions, snapshot, previewId } = selection;
      if (operation.kind === 'companion') {
        if (operation.previewId !== previewId || !active || !isPairedPng(active.relativePath, operation.relativePath)) {
          throw Error('配图与当前来源不匹配。');
        }
        const result = data(await previewDesktopLibrary({ name: 'library.preview', candidates: [{
          root: directory, relativePath: operation.relativePath, expectedSource: operation.sourceVersion,
        }] }, getGenerator?.(), signal));
        const image = z.object({ results: z.tuple([z.object({ status: z.literal('ready'), pngBase64: z.string() })]) }).safeParse(result);
        if (!image.success) throw Error('同名 PNG 已变化或无法读取。');
        return { kind: 'companion', pngBase64: image.data.results[0].pngBase64 };
      }
      if (operation.kind !== 'prepare') {
        const modes: Extract<FlaLibraryResult, { kind: 'preview' }>['modes'] = ['snapshot'];
        if (actions.sequence) modes.push('sequence');
        if (actions.graphic) modes.push('graphic');
        return { kind: 'preview', jobId: id, previewId, code: selection.code, target: snapshot.target,
          pngBase64: selection.pngBase64, modes };
      }
      if (operation.previewId !== previewId) throw Error('预览已变化，请重新选择。');
      const mode = operation.mode;
      let prepared: Extract<FlaLibraryResult, { kind: 'ready' }>['prepared'];
      if (mode === 'snapshot') {
        prepared = { mode, sessionId: actions.snapshot.params.inspectionSessionId,
          confirmedPreviewRequestId: previewId, ...snapshot };
      } else if (mode === 'sequence' && actions.sequence) {
        const started = data(jobs.startSequence(id, actions.sequence.params.range));
        const sequenceId = z.uuid().parse(started.sequenceId);
        await ready(() => jobs.sequenceStatus(id, sequenceId), signal);
        const manifest = jobs.sequenceManifest(id, sequenceId);
        if (!manifest) throw Error('逐帧预览已失效，请重新选择。');
        prepared = { mode, manifest };
      } else if (mode === 'graphic' && actions.graphic) {
        const started = data(jobs.startParts(id, actions.graphic.params.candidateId, 'graphic-instance'));
        const partId = z.uuid().parse(started.previewId);
        const result = await ready(() => jobs.partStatus(id, partId), signal);
        const native = nativePlan.safeParse(result);
        if (!native.success) throw Error(result.selectionIssue === 'AMBIGUOUS_OCCURRENCE'
          ? '场景里有多个相同实例，请改用逐帧动画或静帧。' : '场景首帧没有匹配的可编辑实例，请换一种方式。');
        prepared = { mode, plan: native.data.nextCommand.params.plan };
      } else throw Error('该元件不支持所选方式。');
      if (!await jobs.verifyLibrarySource(id)) throw Error('来源已变化，请重新搜索。');
      signal.throwIfAborted();
      return { kind: 'ready', prepared };
    } catch (error) {
      if (signal.aborted) return null;
      throw error;
    }
  } };
}
