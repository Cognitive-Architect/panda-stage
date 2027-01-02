import { DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../shared/export-output-profile';
import { SERIES_AUDIO_BUS_LABELS } from '../../shared/series-audio-delivery';
import type { Project } from '../../domain/models/project';
import { availableTemporaryTakes, prepareTemporaryTake, preventsTemporaryTake } from '../../domain/services/EditorialSequenceService';
import { editorialAudioInterval } from '../../domain/selectors/editorialAudio';
import { editorialMixVoices, gainEnvelopeAt, resolveEditorialAudioMix, type EditorialMixClip } from '../../domain/selectors/editorialMix';
import { projectEditorialPresentation } from '../../domain/services/EditorialPresentationService';
import { editorialClock, editorialSequence, editorialView } from '../../domain/selectors/editorialClock';
import { savedReviewTargets, savedSeriesCutView, savedSeriesSceneModel, resolveSavedSeriesScene, type SavedSeriesScene } from '../../shared/series-saved-scene';
import { stableReceiptJson } from '../../domain/scene/stable-receipt-json';
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { occurrenceId } from '../../domain/composition-audio-occurrences';
import { formalFrameCount, resolveExportScope } from '../../shared/export-types';
import type { ExportScope } from '../../shared/export-preparation-types';
import { QueuePageSchema, QueueReceiptSchema, QueueSubmissionSchema, type QueueSubmission } from '../../shared/export-queue';
import { missingOriginalSeriesDelivery, SeriesDeliveryBatchSchema,
  type DeliveryAudioWindow, type OriginalSeriesDeliveryProof, type OriginalSeriesDeliveryQuery, type SeriesDeliveryAction } from '../../shared/series-delivery-api';
import { SERIES_TEMPORARY_TAKE_OPTION_LIMIT, type SeriesArtifactHandback, type SeriesArtifactInspection } from '../../shared/series-delivery-response';
import { roughCutMediaReadable, roughCutVoiceEvidence } from './SeriesRoughCutEvidence';
import { normalizeSceneResourceName } from '../../domain/scene/sceneResolver';
import { PathService } from './PathService';
import { PROJECT_FILE_NAME } from './ProjectFileSystemService';
import type { ExportQueue } from './ExportQueue';
import type { ProjectService } from './ProjectService';

const pathService = new PathService();
const digest = (raw: string | Uint8Array) => createHash('sha256').update(raw).digest('hex');
const windowsReserved = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/iu;
const sanitize = (label: string) => Array.from(label.normalize('NFKC'), character => character.charCodeAt(0) < 32 ? '_' : character).join('').replace(/[<>:"/\\|?*]/gu, '_').trim().replace(/[. ]+$/u, '').slice(0, 74) || '未命名';
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 500);
function deliveryDiagnosticCode(error: unknown) {
  const cause = error instanceof Error ? error.cause as NodeJS.ErrnoException | undefined : undefined;
  return typeof cause?.code === 'string' && /^[A-Z][A-Z0-9_]{1,39}$/u.test(cause.code) ? cause.code : undefined;
}

// Translate failures at the I/O boundary. Keep the original error available to
// diagnostics without putting its syscall, internal code or file path in a delivery row.
async function deliveryFile<T>(read: () => Promise<T>, recovery: string): Promise<T> {
  try { return await read(); }
  catch (cause) { throw new Error(recovery, { cause }); }
}
const readSourceRoot = (root: string) => deliveryFile(() => realpath(root),
  '无法访问工程目录，请重新选择工程，或接回存放工程的磁盘后再试。');
const readSourceBytes = (file: string) => deliveryFile(() => readFile(file),
  '无法读取已保存的工程文件，请检查读取权限；如果文件缺失，请从备份恢复后重新预览。');
const readSourceSignature = async (file: string) => digest(await readSourceBytes(file));
const outputDirectoryRecovery = '无法使用输出目录，请重新选择可写文件夹后再试。';

async function cutReview(root: string, project: Project, scope: ExportScope, includeAudio = true) {
  const { spans, durationMs, startMs, endMs } = resolveExportScope(project, scope);
  // Use the same presentation, selected occurrence identities and absolute
  // mix clock as the formal exporter (including master/bus/occurrence mutes).
  const view = scope.kind === 'sequence' ? scope.profileId
    ? projectEditorialPresentation(project, scope.sequenceId, scope.profileId).project
    : editorialView(project, scope.sequenceId) : scope.kind === 'shot' ? editorialView(project) : project;
  const mix = includeAudio ? resolveEditorialAudioMix(view) : undefined;
  const mixed = new Map<string, EditorialMixClip[]>();
  for (const clip of mix?.clips ?? []) {
    const id = clip.mixSourceClipId ?? clip.id;
    const pieces = mixed.get(id) ?? [];
    pieces.push(clip);
    mixed.set(id, pieces);
  }
  const native = new Map((mix ? editorialMixVoices(view) : []).filter(row => row.native)
    .map(row => [row.clip.id, row.clip] as const));
  const intersects = (from: number, to: number) => from < endMs && to > startMs && to > from;
  const audible = (clip: EditorialMixClip) => {
    const a = Math.max(clip.startMs, startMs), b = Math.min(clip.endMs, endMs);
    return a < b && !clip.muted && clip.volume > 0 && (
      gainEnvelopeAt(clip.gainEnvelope, a) > 0 || gainEnvelopeAt(clip.gainEnvelope, b) > 0 ||
      clip.gainEnvelope?.some(key => key.timeMs > a && key.timeMs < b && key.gain > 0));
  };
  type Gap = NonNullable<NonNullable<DeliveryTag['review']>['gaps']>[number];
  const gaps: Gap[] = [];
  let placeholderActors = 0, silentDialogues = 0, omittedGaps = 0;
  const append = (gap: Gap) => {
    if (gaps.length < 120) gaps.push(gap);
    else omittedGaps++;
    if (gap.kind === 'cast') placeholderActors++;
    else silentDialogues++;
  };
  const actors = new Map(project.characters.map(actor => [actor.id, actor]));
  const mediaPresence = new Map<string, boolean>();
  const assets = new Map(view.assets.map(asset => [asset.id, asset]));
  const readOwnedMedia = async (id: string) => {
    if (mediaPresence.has(id)) return;
    const asset = assets.get(id);
    // Only the selected native voice assets are checked, once per cut.
    // Reuse the authorized project asset path/readability check: never fetch
    // or follow external paths, and no additional whole-media hash pass.
    mediaPresence.set(id, asset?.kind === 'audio' && await roughCutMediaReadable(root, asset.relativePath));
  };
  // Use the same resolved Take in each occurrence, and retain locators even
  // for a missing source layer/line. A known gap is not an instruction to
  // reconstruct it or overwrite an intentional director edit.
  const selected = new Set(spans.map(span => span.index));
  for (const span of editorialClock(view).spans) {
    if (span.occurrence?.exchange?.gap) continue;
    const pictureIncluded = selected.has(span.index);
    if (!pictureIncluded && !mix) continue;
    const { shot } = span;
    const common = { shotId: shot.id, shotName: shot.name.slice(0, 160),
      occurrenceId: span.occurrence?.id, shotNumber: span.index + 1 };
    const castNames = new Set<string>();
    const visibleActors = new Set(shot.layers.flatMap(layer => layer.visible && layer.source.kind === 'character'
      ? [layer.source.characterId] : []));
    const addCast = (name: string) => {
      const key = normalizeSceneResourceName(name);
      if (castNames.has(key)) return;
      castNames.add(key);
      append({ ...common, kind: 'cast', label: name.slice(0, 500) });
    };
    if (pictureIncluded) for (const id of visibleActors) {
      const actor = actors.get(id);
      if (actor?.appearanceStatus === 'placeholder') addCast(actor.name);
    }
    const baselines = (project.genesisScriptSources ?? []).flatMap(source => source.shots.filter(row => row.shotId === shot.id));
    if (pictureIncluded) for (const baseline of baselines) {
      for (const material of baseline.creationMaterialSelection ?? []) {
        if (material.kind !== 'cast') continue;
        const expected = [material.requested, material.actualName].filter((name): name is string => Boolean(name)).map(normalizeSceneResourceName);
        if (![...visibleActors].some(id => {
          const actor = actors.get(id);
          return actor && actor.appearanceStatus !== 'placeholder' && expected.includes(normalizeSceneResourceName(actor.name));
        })) addCast(material.requested);
      }
    }
    // A silent output is a legitimate format, not evidence that the underlying
    // editable episode contains the required voice/line. Source checks always
    // run; only the output audibility/mix checks follow the requested audio flag.
    const lineIds = new Set<string>();
    const addVoice = (line: { id: string; text: string }) => {
      if (lineIds.has(line.id)) return;
      lineIds.add(line.id);
      append({ ...common, kind: 'voice', dialogueId: line.id, label: line.text.slice(0, 500) });
    };
    const relevantLine = (line: { startMs: number; endMs: number }) => {
      const from = Math.max(span.sourceInMs, line.startMs), to = Math.min(span.sourceOutMs, line.endMs);
      if (from >= to) return false;
      const { localStart, localEnd } = editorialAudioInterval(span, from, to);
      const origin = span.startMs + (includeAudio ? span.occurrence?.dialogueOffsetMs ?? 0 : 0);
      return intersects(origin + localStart, origin + localEnd);
    };
    for (const line of shot.dialogues) {
      if (!line.text.trim()) continue;
      const owned = line.voiceSplice?.clips.map(clip => clip.id) ?? (line.audioClipId ? [line.audioClipId] : []);
      const projectedIds = span.occurrence ? owned.map(id => occurrenceId(span.occurrence!.id, [], id)) : owned;
      const selectedIds = projectedIds.filter(id => {
        const raw = native.get(id);
        return raw && intersects(raw.startMs, raw.endMs);
      });
      // Crosscut dialogue may move beyond the corresponding picture span; an
      // occurrence outside the selected picture range is still relevant when
      // its own sound falls inside the actual selected output.
      if (!relevantLine(line) && !selectedIds.length) continue;
      for (const clip of shot.audioClips) {
        if (owned.includes(clip.id)) await readOwnedMedia(clip.assetId);
      }
      if (roughCutVoiceEvidence(view, shot, line, id => mediaPresence.get(id) === true).state !== 'playable' ||
          (mix && (!selectedIds.length || selectedIds.some(id => !(mixed.get(id) ?? []).some(audible)))))
        addVoice(line);
    }
    for (const baseline of baselines) for (const line of baseline.dialogues) {
      if (line.text.trim() && relevantLine(line) && !shot.dialogues.some(item => item.id === line.dialogueId))
        addVoice({ id: line.dialogueId, text: line.text });
    }
  }
  return { durationMs, review: { placeholderActors, silentDialogues, durationMs, gaps, omittedGaps, audition: 'unverified' as const,
    status: gaps.length ? 'known-gaps' as const : 'unverified' as const } };
}

// Queue completion already verifies the staged media before publication.
// A requested master label alone is not proof of the actual output; preserve
// legacy/unknown receipts and distinguish this local technical evidence from
// continuous listening, picture/creative review, and director acceptance.
function deliveryQualification(artifact: SeriesArtifactInspection): NonNullable<SeriesArtifactHandback['deliveryQualification']> {
  const { series, media, verification } = artifact;
  if (series.review?.status === 'known-gaps') return 'missing-content-sample';
  if (series.temporaryTake || series.approval?.kind === 'rough-cut') return 'review-sample';
  const expected = series.review?.durationMs;
  const format = path.extname(artifact.outputPath).toLowerCase();
  const expectedCodec = format === '.mp4' ? ['h264', 'aac'] : format === '.webm' ? ['vp9', 'opus'] : [];
  let expectedFrames: number | undefined;
  try { if (expected) expectedFrames = formalFrameCount(expected, series.output.fps); }
  catch { return 'technical-pending'; }
  if (verification !== 'verified' || !media || !expected || !series.review?.gaps ||
      series.review.omittedGaps || series.audioStem ||
      media.width !== series.output.width || media.height !== series.output.height ||
      Math.abs(media.fps - series.output.fps) > 0.001 || media.frames === null || media.frames !== expectedFrames ||
      media.video !== expectedCodec[0] || (media.audio !== null && media.audio !== expectedCodec[1]) ||
      Math.abs(media.durationMs - media.frames * 1000 / media.fps) > 50 ||
      (series.output.audio && (media.audio === null || media.audioOffsetMs === undefined ||
        media.audioLengthDeltaMs === undefined || Math.abs(media.audioOffsetMs) >= 50 || Math.abs(media.audioLengthDeltaMs) >= 50)) ||
      (!series.output.audio && media.audio !== null) || media.warnings.length)
    return 'technical-pending';
  return 'technical-verified';
}

function isolateOtioOccurrence(project: Project, sequenceId: string, occurrenceIdToBake: string, jobId: string) {
  const original = editorialSequence(project, sequenceId);
  const occurrence = original?.occurrences.find(row => row.id === occurrenceIdToBake);
  if (!original || !occurrence || occurrence.exchange?.gap) throw new Error('找不到要烘焙的可见引用，请重新选择这一段。');
  const id = occurrenceId(jobId, [], 'otio-isolated-bake');
  const view = editorialView({ ...project, editorialSequences: [
    ...(project.editorialSequences ?? []).filter(row => row.id !== id),
    { id, name: 'OTIO 单段烘焙 ' + id.slice(0, 8),
      occurrences: [{ ...occurrence, transitionIn: undefined, dialogueOffsetMs: undefined }], subtitleCues: [] },
  ] }, id);
  return { project: view, sequenceName: original.name, scope: { kind: 'sequence' as const, sequenceId: id } };
}

function listTemporaryTakes(project: Project, sequence: NonNullable<Project['editorialSequences']>[number]) {
  const temporaryTakes = [];
  let omittedTemporaryTakes = 0;
  for (const [index, occurrence] of sequence.occurrences.entries()) {
    const shot = project.shots.find(item => item.id === occurrence.shotId);
    if (!shot) continue;
    for (const take of availableTemporaryTakes(project, occurrence)) {
      if (temporaryTakes.length >= SERIES_TEMPORARY_TAKE_OPTION_LIMIT) { omittedTemporaryTakes++; continue; }
      temporaryTakes.push({ occurrenceId: occurrence.id, shotId: shot.id, shotName: shot.name,
        occurrenceNumber: index + 1, takeId: take.id, takeName: take.name });
    }
  }
  return { ...(temporaryTakes.length ? { temporaryTakes } : {}), ...(omittedTemporaryTakes ? { omittedTemporaryTakes } : {}) };
}

type DeliveryReceipt = ReturnType<typeof QueueReceiptSchema.parse>;
type DeliveryTag = NonNullable<DeliveryReceipt['series']>;
type EditableSourceCheck = { savedProject: SeriesArtifactHandback['savedProject'];
  reviewTargets?: SeriesArtifactHandback['reviewTargets'];
  temporaryDecision?: NonNullable<SeriesArtifactHandback['temporaryDecision']> };

/** A temporary output pins an alternate only in its frozen private movie.
 * Locate its ORIGINAL saved occurrence, never turn the alternate into a
 * selected Take or treat this single record as a complete episode gap list. */
function locateTemporaryDecision(project: Project, root: string, series: DeliveryTag): EditableSourceCheck['temporaryDecision'] {
  const sample = series.temporaryTake, episode = project.seriesTemplate?.episode;
  if (!sample || !episode || !series.sequenceId || series.approval?.kind !== 'rough-cut' ||
      project.updatedAt !== series.sourceUpdatedAt) return;
  const view = savedSeriesCutView(project);
  if (view.activeEditorialSequenceId !== series.sequenceId) return;
  const span = editorialClock(view).spans.find(row => row.occurrence?.id === sample.occurrenceId);
  const occurrence = span?.occurrence;
  if (!span || !occurrence || span.shot.id !== sample.shotId || occurrence.shotId !== sample.shotId) return;
  const take = availableTemporaryTakes(project, occurrence).find(row => row.id === sample.takeId);
  if (!take || take.name !== sample.takeName || preventsTemporaryTake(project, occurrence)) return;
  const originalAppearance: SavedSeriesScene = {
    projectRoot: root, projectId: project.id, episodeId: episode.episodeId, savedAt: project.updatedAt,
    savedModel: savedSeriesSceneModel(project), sequenceId: series.sequenceId, occurrenceId: occurrence.id, shotId: occurrence.shotId,
    takeId: occurrence.takeId ?? project.shotTakes?.find(row => row.shotId === occurrence.shotId)?.activeId,
    startMs: span.startMs, endMs: span.endMs, sourceInMs: span.sourceInMs, sourceOutMs: span.sourceOutMs,
  };
  if (!resolveSavedSeriesScene({ project, projectRoot: root, dirty: false }, originalAppearance)) return;
  return { originalAppearance, sampleTakeId: take.id, sampleTakeName: take.name, reason: sample.reason };
}

export class SeriesDeliveryService {
  constructor(private readonly projects: ProjectService, private readonly queue: Pick<ExportQueue, 'command' | 'submitMany' | 'retarget'> &
    Partial<Pick<ExportQueue, 'inspectSeriesArtifact' | 'provenance' | 'recoverRedelivery'>>,
    private readonly hasUnsavedChanges?: (projectRoot: string) => boolean) {}

  private async batchItems(batchId: string) {
    const rows = [];
    for (let offset = 0; ; ) {
      const page = QueuePageSchema.parse(await this.queue.command({ kind: 'list', batchId, offset, limit: 100 }));
      rows.push(...page.items);
      if (!page.items.length || rows.length >= page.total) return rows;
      offset += page.items.length;
    }
  }

  private async openDeliveryProject(root: string, file: string) {
    // Parse the bytes that supplied the receipt; re-read after hydration and
    // at the existing commit boundaries so source replacement still pauses.
    const bytes = await readSourceBytes(file);
    const sourceSignature = digest(bytes);
    const document = await deliveryFile(() => this.projects.openReadOnly(root, bytes),
      '无法打开此工程，请在编辑器中确认后重新保存；如果文件损坏，请从备份恢复后重新预览。');
    return { sourceSignature, document };
  }

  private async audioStems(action: Extract<SeriesDeliveryAction, { kind: 'audio-stems' }>) {
    if (!path.isAbsolute(action.projectRoot) || !path.isAbsolute(action.directory))
      throw new Error('请选择保存工程和本机分轨输出目录。');
    const fingerprint = digest(JSON.stringify({ ...action, mode: undefined }));
    const prior = QueuePageSchema.parse(await this.queue.command({ kind: 'list', batchId: action.batchId, limit: 100 })).items;
    if (prior.some(row => row.series?.requestFingerprint !== fingerprint || !row.series.audioStem))
      throw new Error('这个批次 ID 已绑定另一份交付计划。');
    const jobs = action.buses.map(bus => ({ bus, jobId: occurrenceId(action.batchId, [], 'audio-stem:' + bus) }));
    const known = new Map(prior.map(row => [row.jobId, row]));
    if (prior.length) return { batchId: action.batchId, results: jobs.map(({ bus, jobId }) => {
      const receipt = known.get(jobId);
      return receipt ? { ...receipt, existing: true as const } : { jobId, projectRoot: action.projectRoot, format: 'wav',
        presetName: SERIES_AUDIO_BUS_LABELS[bus], error: '该批已有冻结录音；允许重试已有项，未分配的规格须另行确认保存版。' };
    }) };
    const root = await readSourceRoot(action.projectRoot), file = path.join(root, PROJECT_FILE_NAME);
    const { sourceSignature, document: { project } } = await this.openDeliveryProject(root, file);
    if (project.id !== action.projectId || project.updatedAt !== action.expectedUpdatedAt ||
      sourceSignature !== action.expectedSourceSignature || sourceSignature !== await readSourceSignature(file))
      throw new Error('保存版内容已变，重新读取后再确认分轨。');
    const sequence = project.editorialSequences?.find(item => item.id === action.sequenceId);
    if (!sequence) throw new Error('所选作品序列已不存在。');
    const scope = { kind: 'sequence' as const, sequenceId: sequence.id, selectedRange: action.selectedRange };
    const { startMs, durationMs } = resolveExportScope(project, scope);
    const directory = await deliveryFile(() => realpath(action.directory), outputDirectoryRecovery);
    if (!(await deliveryFile(() => stat(directory), outputDirectoryRecovery)).isDirectory())
      throw new Error('分轨输出目标不是目录。');
    const relative = path.relative(root, directory);
    if (!relative || !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
      throw new Error('请把 WAV 交付到工程目录之外，避免回填或覆盖原素材。');
    const rows = await Promise.all(jobs.map(async ({ bus, jobId }, priority) => {
      const presetName = SERIES_AUDIO_BUS_LABELS[bus];
      const outputPath = path.join(directory, `${sanitize(project.name)}-${sanitize(sequence.name)}-${presetName}.wav`);
      const conflict = await deliveryFile(() => lstat(outputPath).then(() => true, error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw error;
      }), '无法核对分轨目标。');
      const output = DEFAULT_EXPORT_OUTPUT_CONFIGURATION;
      const series = { batchId: action.batchId, requestFingerprint: fingerprint, projectRoot: root, sourceUpdatedAt: project.updatedAt,
        sourceSignature, sequenceId: sequence.id, sequenceName: sequence.name, selectedRange: action.selectedRange,
        presetId: jobId, presetName, output, libraryVersions: [], priority,
        productionOrder: project.seriesTemplate?.episode?.productionOrder ?? 0, audioStem: { bus, originMs: startMs, durationMs } };
      return { row: { jobId, projectId: project.id, projectName: project.name, durationMs, outputPath, conflict, series },
        request: QueueSubmissionSchema.parse({ jobId, outputPath, startPaused: action.startPaused, series, target: { format: 'mp4', output, scope } }) };
    }));
    if (action.mode === 'preview') return { batchId: action.batchId, results: rows.map(item => item.row) };
    const snapshot = { project, dirty: false, openInstanceId: 1, revision: Number.parseInt(sourceSignature.slice(0, 12), 16) };
    const submitted = await this.queue.submitMany(root, snapshot, rows.map(item => item.request));
    return { batchId: action.batchId, results: rows.map(({ row }) => {
      const item = submitted.deliveries.find(receipt => receipt.jobId === row.jobId);
      return item?.ok ? { ...row, queue: QueueReceiptSchema.parse(item.data) } :
        { ...row, error: item?.reason ?? '未获得队列回执。' };
    }) };
  }

  /** This projection never supplies a path, a retry instruction, or proof of a provider charge. */
  async inspectOriginalForEpisode(query: OriginalSeriesDeliveryQuery, episode: {
    projectRoot: string; projectId: string;
  }): Promise<OriginalSeriesDeliveryProof> {
    const unavailable = (reason: OriginalSeriesDeliveryProof['reason']) => missingOriginalSeriesDelivery(query, reason);
    const updated = (reason: OriginalSeriesDeliveryProof['reason'], state: OriginalSeriesDeliveryProof['state'],
      next: OriginalSeriesDeliveryProof['next'], originalFileVerified = false): OriginalSeriesDeliveryProof =>
      ({ ...unavailable(reason), state, next, originalFileVerified });
    const checkRow = async () => QueueReceiptSchema.parse(await this.queue.command({ kind: 'status', jobId: query.jobId }));
    const root = await realpath(episode.projectRoot).catch(() => undefined);
    if (!root) return unavailable('not-linked');
    const row = await checkRow().catch(() => undefined);
    const series = row?.series;
    // Do not probe any file unless this exact owner's queue receipt matches
    // the authorized, saved episode. A copied project ID is not its root.
    if (!row || !series || row.jobId !== query.jobId || row.projectId !== episode.projectId ||
        series.batchId !== query.deliveryBatchId || pathService.comparisonKey(series.projectRoot) !== pathService.comparisonKey(root))
      return unavailable('not-linked');
    if (query.expectedSourceSignature && series.sourceSignature !== query.expectedSourceSignature)
      return unavailable('original-version-mismatch');
    if (row.series?.temporaryTake) return unavailable('temporary-sample');
    if (series.redeliveryOf) return unavailable('target-revised');
    const retargeted = (value: typeof row) => value.retargets?.some(item => item.state === 'applying' || item.state === 'applied');
    if (retargeted(row)) return unavailable('target-revised');
    if (row.state !== 'completed') {
      // Legacy waiting receipts without durable launch evidence are unknown,
      // not necessarily never started; attempts count settlements, not starts.
      if (row.hasStarted === false && row.attempts === 0 &&
          (row.state === 'preparing' || row.state === 'queued' || row.state === 'paused'))
        return updated('pending', 'not-started', 'inspect-existing');
      if (row.state === 'running' && row.completedFrames && row.totalFrames && row.completedFrames <= row.totalFrames)
        return { ...updated('progress-reported', 'partial', 'inspect-existing'),
          frames: { completed: row.completedFrames, total: row.totalFrames } };
      return unavailable('no-terminal-proof');
    }
    if (!this.queue.inspectSeriesArtifact) return unavailable('queue-unavailable');
    const inspected = await this.queue.inspectSeriesArtifact(query.jobId).catch(() => undefined);
    const after = await checkRow().catch(() => undefined);
    if (!inspected || !after) return unavailable('queue-unavailable');
    if (retargeted(after) || inspected.outputPath !== row.outputPath || after.outputPath !== row.outputPath)
      return unavailable('target-revised');
    if (inspected.jobId !== row.jobId || after.jobId !== row.jobId || after.projectId !== row.projectId ||
        inspected.state !== 'completed' || after.state !== 'completed' || after.attempts !== row.attempts ||
        after.series?.batchId !== series.batchId || inspected.series.batchId !== series.batchId ||
        after.series?.projectRoot !== series.projectRoot || inspected.series.projectRoot !== series.projectRoot ||
        after.series?.requestFingerprint !== series.requestFingerprint || inspected.series.requestFingerprint !== series.requestFingerprint ||
        after.series?.sourceSignature !== series.sourceSignature || inspected.series.sourceSignature !== series.sourceSignature)
      return unavailable('original-version-mismatch');
    if (inspected.verification === 'changed-or-unavailable') return unavailable('file-changed-or-unavailable');
    if (inspected.verification !== 'verified') return unavailable('no-media-proof');
    const current = await readSourceSignature(path.join(root, PROJECT_FILE_NAME)).catch(() => undefined);
    // A sealed old result can still be known to exist without authorizing
    // acceptance or replacement against a modified edit.
    return current === series.sourceSignature && !this.hasUnsavedChanges?.(root)
      ? updated('original-verified', 'completed', 'skip-completed', true)
      : updated('historical-version', 'unknown', 'verify-first', true);
  }

  private async checkEditableSource(receipt: DeliveryReceipt, series: DeliveryTag,
    frozenCoverage?: SeriesArtifactHandback['frozenCoverage']): Promise<EditableSourceCheck> {
    const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' as const : 'unreadable' as const;
    try {
      const root = await realpath(series.projectRoot);
      if (pathService.comparisonKey(root) !== pathService.comparisonKey(series.projectRoot)) return { savedProject: { status: 'wrong-project' } };
      const file = path.join(root, PROJECT_FILE_NAME);
      const linked = async () => (await lstat(file)).isFile() &&
        pathService.comparisonKey(await realpath(file)) === pathService.comparisonKey(file);
      if (!await linked()) return { savedProject: { status: 'unreadable' } };
      const bytes = await readFile(file);
      const before = digest(bytes);
      const { project } = await this.projects.openReadOnly(root, bytes);
      if (!await linked() || before !== digest(await readFile(file))) return { savedProject: { status: 'changed-during-check' } };
      if (project.id !== receipt.projectId) return { savedProject: { status: 'wrong-project' } };
      const frozen = before === series.sourceSignature;
      const dirty = this.hasUnsavedChanges?.(root);
      const temporaryDecision = frozen && dirty === false ? locateTemporaryDecision(project, root, series) : undefined;
      const reviewTargets = frozen && dirty === false && frozenCoverage?.status === 'frozen' && series.sequenceId &&
        project.updatedAt === series.sourceUpdatedAt && !series.bake
        ? savedReviewTargets(project, root, series.sequenceId, frozenCoverage.coverage, series.profileId) : undefined;
      return { savedProject: { status: frozen ? 'frozen-version' : 'different-version',
        savedAt: project.updatedAt, ...(dirty !== undefined && { editorHasUnsavedChanges: dirty }) }, temporaryDecision, reviewTargets };
    } catch (error) {
      return { savedProject: { status: absent(error) } };
    }
  }

  private async inspectHandback(jobId: string, window?: DeliveryAudioWindow, reviewRangeOffset?: number): Promise<SeriesArtifactInspection> {
    if (!this.queue.inspectSeriesArtifact) throw new Error('当前队列不能核对实际文件。');
    const receipt = () => this.queue.command({ kind: 'status', jobId }).then(QueueReceiptSchema.parse);
    const row = await receipt();
    const series = row.series;
    if (!series || row.jobId !== jobId) throw new Error('找不到指定任务的本机交付回执。');
    const artifact = await this.queue.inspectSeriesArtifact(jobId, window);
    if (artifact.jobId !== jobId || artifact.outputPath !== row.outputPath) {
      throw new Error('交付任务已变化，请重新核对这一份。');
    }
    const trace = artifact.verification === 'verified' && artifact.media && this.queue.provenance
      ? await this.queue.provenance({ kind: 'provenance', jobId, timeMs: 0, includeStoredReviewRanges: true,
          reviewRangeOffset }).catch(() => undefined) : undefined;
    const frozenCoverage: SeriesArtifactHandback['frozenCoverage'] = trace?.status === 'frozen' && trace.reviewRangeCoverage &&
      trace.jobId === row.jobId && trace.projectId === row.projectId && trace.revision === row.revision && trace.capturedAt === row.capturedAt &&
      trace.sequenceId === series.sequenceId
      ? { status: 'frozen', capturedAt: row.capturedAt, revision: row.revision, attempts: row.attempts, coverage: trace.reviewRangeCoverage } : { status: 'unknown' };
    const fileMissing = artifact.verification === 'changed-or-unavailable' &&
      await lstat(row.outputPath).then(() => false, error => (error as NodeJS.ErrnoException).code === 'ENOENT');
    // Check the editable project after file inspection, which may take long enough for a save.
    let checked = await this.checkEditableSource(row, series);
    let { savedProject } = checked;
    const after = await receipt();
    const same = (tag: typeof series | undefined) => tag?.batchId === series.batchId &&
      tag.projectRoot === series.projectRoot && tag.requestFingerprint === series.requestFingerprint &&
      tag.sourceSignature === series.sourceSignature && tag.approval?.kind === series.approval?.kind &&
      tag.sequenceId === series.sequenceId && tag.presetId === series.presetId && tag.profileId === series.profileId &&
      tag.selectedRange === series.selectedRange &&
      stableReceiptJson(tag.output) === stableReceiptJson(series.output) &&
      stableReceiptJson(tag.review ?? null) === stableReceiptJson(series.review ?? null) &&
      stableReceiptJson(tag.temporaryTake ?? null) === stableReceiptJson(series.temporaryTake ?? null);
    if (after.jobId !== jobId || after.projectId !== row.projectId || after.outputPath !== row.outputPath ||
      artifact.state !== row.state || after.state !== row.state || after.attempts !== row.attempts ||
      (window && artifact.attempts !== row.attempts) ||
      !same(artifact.series) || !same(after.series)) throw new Error('交付任务已变化，请重新核对这一份。');
    if (frozenCoverage.status === 'frozen') {
      checked = await this.checkEditableSource(row, series, frozenCoverage);
      savedProject = checked.savedProject;
      const rechecked = await this.queue.inspectSeriesArtifact(jobId);
      if (rechecked.verification !== 'verified' || rechecked.jobId !== jobId || rechecked.outputPath !== artifact.outputPath ||
          rechecked.state !== artifact.state || !same(rechecked.series))
        throw new Error('范围核验期间成片已变化，请重新核对这一份。');
      const current = await receipt();
      if (current.projectId !== row.projectId || current.revision !== row.revision || current.capturedAt !== row.capturedAt ||
          current.outputPath !== row.outputPath || current.attempts !== row.attempts || current.state !== row.state || !same(current.series))
        throw new Error('范围核验期间交付回执已变化，请重新核对这一份。');
    }
    if (window && artifact.verification === 'verified') {
      const rechecked = await this.queue.inspectSeriesArtifact(jobId);
      if (rechecked.verification !== 'verified' || rechecked.outputPath !== artifact.outputPath ||
          rechecked.state !== artifact.state || !same(rechecked.series))
        throw new Error('核对声音期间影片或交付任务已变化，请重新核对这一份。');
    }
    const retargeted = after.retargets?.some(change => change.state === 'applied');
    let temporaryDecision = artifact.verification === 'verified' ? checked.temporaryDecision : undefined;
    const qualification = deliveryQualification(artifact);
    if (qualification === 'technical-verified') {
      const rechecked = await this.queue.inspectSeriesArtifact(jobId);
      if (rechecked.jobId !== jobId || rechecked.outputPath !== row.outputPath || rechecked.state !== row.state ||
          !same(rechecked.series) || deliveryQualification(rechecked) !== qualification ||
          stableReceiptJson(rechecked.media ?? null) !== stableReceiptJson(artifact.media ?? null))
        throw new Error('正式规格核对期间交付文件已变化，请重新核对。');
    }
    if (temporaryDecision || checked.reviewTargets?.length) {
      if (!window && frozenCoverage.status !== 'frozen') {
        // The file may disappear while the editable source is being opened.
        // The actionable anchor cannot be issued from that stale artifact.
        const rechecked = await this.queue.inspectSeriesArtifact(jobId);
        if (rechecked.jobId !== jobId || rechecked.verification !== 'verified' ||
            rechecked.outputPath !== artifact.outputPath || rechecked.state !== artifact.state || !same(rechecked.series))
          throw Error('定位核对期间影片或交付任务已变化，请重新核对这一集。');
      }
      const current = await receipt();
      if (current.jobId !== jobId || current.projectId !== row.projectId || current.outputPath !== row.outputPath ||
          current.state !== row.state || current.attempts !== row.attempts || !same(current.series) ||
          stableReceiptJson(current.retargets ?? []) !== stableReceiptJson(after.retargets ?? []))
        throw Error('定位核对期间交付回执已变化，请重新核对这一集。');
      const root = series.projectRoot;
      try {
        const file = path.join(root, PROJECT_FILE_NAME);
        const linked = async () => pathService.comparisonKey(await realpath(root)) === pathService.comparisonKey(root) &&
          (await lstat(file)).isFile() && pathService.comparisonKey(await realpath(file)) === pathService.comparisonKey(file);
        // Queue identity was checked asynchronously after the saved model.
        // A later save or dirty editor must remove the actionable locator.
        if (!await linked() || await readSourceSignature(file) !== series.sourceSignature || !await linked()) {
          temporaryDecision = undefined;
          savedProject = { status: 'changed-during-check' };
        } else if (this.hasUnsavedChanges?.(root) !== false) {
          temporaryDecision = undefined;
          savedProject = { ...savedProject, editorHasUnsavedChanges: true };
        }
      } catch {
        temporaryDecision = undefined;
        savedProject = { status: 'changed-during-check' };
      }
    }
    const handback: SeriesArtifactHandback = {
      savedProject,
      file: artifact.verification === 'verified' ? retargeted ? 'retargeted-verified' : 'original-verified'
        : artifact.verification === 'not-completed' ? 'not-completed' : fileMissing ? 'missing' : 'unverified',
      disposition: qualification === 'missing-content-sample' || qualification === 'review-sample' ? 'rough-cut' :
        qualification === 'technical-verified' && series.approval?.kind === 'master' ? 'local-master' : 'unspecified',
      deliveryQualification: qualification,
      audioTrack: artifact.verification !== 'verified' ? 'unknown'
        : artifact.stemMedia || artifact.media?.audio ? 'recorded-present' : artifact.media ? 'recorded-absent' : 'unknown',
      listening: 'unverified', unresolvedAnchors: 'not-certified', frozenCoverage, ...(temporaryDecision && { temporaryDecision }),
      ...(savedProject.status === 'frozen-version' && savedProject.editorHasUnsavedChanges === false &&
        checked.reviewTargets?.length && { reviewTargets: checked.reviewTargets }),
    };
    return { ...artifact, handback };
  }

  private async redeliverMissing(action: Extract<SeriesDeliveryAction, { kind: 'redeliver-missing' }>, recover = false) {
    const row = QueueReceiptSchema.parse(await this.queue.command({ kind: 'status', jobId: action.jobId }));
    const original = row.series;
    if (!original || row.state !== 'completed' || original.batchId !== action.batchId ||
        original.sourceSignature !== action.expectedSourceSignature ||
        (original.approval?.kind !== 'rough-cut' && original.approval?.kind !== 'master') ||
        original.temporaryTake || original.audioStem || original.bake || original.redeliveryOf || !original.mediaFingerprint ||
        row.jobId === action.newJobId || row.retargets?.some(change => change.state === 'applied'))
      throw new Error('请选择已完成的原粗剪或已确认母版及其冻结版本。');
    if (!['mp4', 'webm', 'gif'].includes(row.format) || !path.isAbsolute(action.outputPath) ||
        path.extname(action.outputPath).toLowerCase() !== '.' + row.format)
      throw new Error('请选择与原影片同格式的绝对新目标。');
    const outputPath = path.join(await realpath(path.dirname(action.outputPath)), path.basename(action.outputPath));
    const key = pathService.comparisonKey(outputPath);
    const items = await this.batchItems(action.batchId);
    const prior = items.find(item => item.jobId === action.newJobId);
    if (prior) {
      if (prior.series?.redeliveryOf === row.jobId && prior.series.sourceSignature === original.sourceSignature &&
          prior.projectId === row.projectId && pathService.comparisonKey(prior.outputPath) === key) {
        if (!recover) return prior;
        if (prior.state !== 'attention' || prior.snapshotId || prior.hasStarted !== false ||
            !prior.reason || prior.reason === 'SUBMIT_AGAIN')
          throw new Error('只能恢复确认失败、尚未开始导出的补交；请核对原任务。');
      } else throw new Error('该补交任务 ID 已被使用。');
    }
    if (recover && !prior) throw new Error('补交记录已不存在。');
    if (items.some(item => item.jobId !== action.newJobId && (pathService.comparisonKey(item.outputPath) === key ||
        item.series?.redeliveryOf === row.jobId)))
      throw new Error('新目标或原交付已有补交记录，请先核对现有任务。');
    const inspection = await this.inspectHandback(row.jobId);
    const editorAllowed = (dirty: boolean | undefined) =>
      dirty === false || (dirty === true && action.savedVersionOnly === true);
    if (inspection.handback?.file !== 'missing' || inspection.handback.savedProject.status !== 'frozen-version')
      throw new Error('仅可补交确实缺失且原保存版本仍一致的影片。原版本不在时，请另建并确认当前版本。');
    if (!editorAllowed(inspection.handback.savedProject.editorHasUnsavedChanges))
      throw new Error('工程还有未保存修改或状态未知；请明确选择仅按原已保存版本补交，不包含未保存修改。');
    const root = await readSourceRoot(original.projectRoot);
    const file = path.join(root, PROJECT_FILE_NAME);
    const linked = async () => pathService.comparisonKey(root) === pathService.comparisonKey(original.projectRoot) &&
      (await lstat(file)).isFile() && pathService.comparisonKey(await realpath(file)) === pathService.comparisonKey(file);
    if (!await linked()) throw new Error('原保存稿已变化。');
    const bytes = await readSourceBytes(file);
    if (digest(bytes) !== original.sourceSignature) throw new Error('原保存稿已变化。');
    const { project } = await deliveryFile(() => this.projects.openReadOnly(root, bytes),
      '无法打开此工程，请在编辑器中确认后重新保存；如果文件损坏，请从备份恢复后重新预览。');
    if (project.id !== row.projectId || project.updatedAt !== original.sourceUpdatedAt)
      throw new Error('原工程版本不一致。');
    const sequence = original.sequenceId ? project.editorialSequences?.find(item => item.id === original.sequenceId) : undefined;
    if (original.sequenceId && !sequence || original.profileId && !sequence?.presentations?.some(item => item.id === original.profileId))
      throw new Error('原剪法或包装规格已不可用。');
    const absent = (target: string) => lstat(target).then(() => false, error => (error as NodeJS.ErrnoException).code === 'ENOENT');
    const scope = sequence ? { kind: 'sequence' as const, sequenceId: sequence.id, profileId: original.profileId,
      selectedRange: original.selectedRange } : { kind: 'project' as const };
    const snapshot = { project: sequence ? project : { ...project, activeEditorialSequenceId: undefined },
      dirty: false, openInstanceId: 1, revision: Number.parseInt(original.sourceSignature.slice(0, 12), 16) };
    const reviewed = await cutReview(root, snapshot.project, scope, original.output.audio);
    // Recheck after all asynchronous reads; do not overwrite either original or new target.
    const after = QueueReceiptSchema.parse(await this.queue.command({ kind: 'status', jobId: row.jobId }));
    if (stableReceiptJson(after) !== stableReceiptJson(row) || !await absent(row.outputPath) || !await absent(outputPath) ||
        !await linked() || await readSourceSignature(file) !== original.sourceSignature || !editorAllowed(this.hasUnsavedChanges?.(root)))
      throw new Error('工程、原任务或目标已变化，请重新核对。');
    const submission = QueueSubmissionSchema.parse({ jobId: action.newJobId, outputPath,
      series: { ...original, redeliveryOf: row.jobId, review: reviewed.review },
      target: { format: row.format, output: original.output, scope } });
    if (recover) {
      if (!this.queue.recoverRedelivery) throw new Error('当前队列无法恢复失败的补交。');
      return QueueReceiptSchema.parse(await this.queue.recoverRedelivery(root, snapshot, submission));
    }
    const submitted = await this.queue.submitMany(root, snapshot, [submission]);
    const result = submitted.deliveries.find(item => item.jobId === action.newJobId);
    if (!result?.ok) throw new Error('该集补交未入队：' + (result?.reason ?? '没有队列回执'));
    return QueueReceiptSchema.parse(await this.queue.command({ kind: 'status', jobId: action.newJobId }));
  }

  async command(action: SeriesDeliveryAction) {
    if (action.kind === 'inspect-artifact') return this.inspectHandback(action.jobId, action.audioWindow, action.reviewRangeOffset);
    if (action.kind === 'urgent-item') return QueueReceiptSchema.parse(await this.queue.command({
      kind: 'series-urgency', jobId: action.jobId, batchId: action.batchId, urgent: action.urgent,
    }));
    if (action.kind === 'retry-item' || action.kind === 'cancel-item') {
      const row = QueueReceiptSchema.parse(await this.queue.command({ kind: 'status', jobId: action.jobId }));
      if (row.series?.batchId !== action.batchId) throw new Error('没有找到这个批次里的指定交付项。');
      if (action.kind === 'retry-item' && !['failed', 'attention'].includes(row.state))
        throw new Error('只允许重试失败或待处理的交付项。');
      if (action.kind === 'retry-item' && row.series.redeliveryOf && !row.snapshotId)
        return this.redeliverMissing({ kind: 'redeliver-missing', jobId: row.series.redeliveryOf,
          batchId: action.batchId, newJobId: row.jobId, outputPath: row.outputPath,
          expectedSourceSignature: row.series.sourceSignature, savedVersionOnly: action.savedVersionOnly }, true);
      return QueueReceiptSchema.parse(await this.queue.command({
        kind: action.kind === 'retry-item' ? 'retry' : 'cancel', jobId: row.jobId,
      }));
    }
    if (action.kind === 'audio-stems') return this.audioStems(action);
    if (action.kind === 'otio.bake') {
      if (!path.isAbsolute(action.projectRoot) || !path.isAbsolute(action.outputPath) ||
          path.extname(action.outputPath).toLowerCase() !== '.mp4') throw new Error('请选择绝对工程路径和 MP4 烘焙目标。');
      const root = await readSourceRoot(action.projectRoot), file = path.join(root, PROJECT_FILE_NAME);
      const { sourceSignature, document: { project } } = await this.openDeliveryProject(root, file);
      if (project.id !== action.projectId || project.updatedAt !== action.expectedSavedAt || sourceSignature !== await readSourceSignature(file))
        throw new Error('请先保存该剪辑并重新读取版本，再请求烘焙。');
      const baked = isolateOtioOccurrence(project, action.sequenceId, action.occurrenceId, action.jobId);
      const output = { ...action.output, audio: false, transparent: false };
      const request = QueueSubmissionSchema.parse({ jobId: action.jobId, outputPath: action.outputPath,
        target: { format: 'mp4', output, scope: baked.scope },
        series: { batchId: action.jobId, requestFingerprint: digest(JSON.stringify(action)), projectRoot: root,
          sourceUpdatedAt: project.updatedAt, sourceSignature, sequenceId: action.sequenceId, sequenceName: baked.sequenceName,
          bake: { kind: 'otio-occurrence', occurrenceId: action.occurrenceId },
          presetName: 'OTIO 烘焙', presetId: action.jobId, output, libraryVersions: [], productionOrder: 0, priority: 0 } });
      const submitted = await this.queue.submitMany(root, { project: baked.project, dirty: false, openInstanceId: 1,
        revision: Number.parseInt(sourceSignature.slice(0, 12), 16) }, [request]);
      const row = submitted.deliveries.find(item => item.jobId === action.jobId);
      if (!row?.ok) throw new Error(`单段烘焙未入队：${row?.reason ?? '没有收到队列回执。'}`);
      return { jobId: action.jobId, results: [row], originalOccurrenceId: action.occurrenceId };
    }
    if (action.kind === 'redeliver-missing') return this.redeliverMissing(action);
    if (action.kind === 'retarget') {
      const request = action.request;
      const row = QueueReceiptSchema.parse(await this.queue.command({ kind: 'status', jobId: request.jobId }));
      const original = row.series;
      if (!original) throw new Error('该任务不是系列交付。');
      if (original.audioStem) throw new Error('WAV 分轨不能更换冻结目标；原任务可在原位置确认后重试。');
      if (original.temporaryTake && request.mode === 'frozen') {
        const target = path.parse(request.outputPath);
        if (target.ext.toLowerCase() !== '.' + row.format || !target.name.endsWith('-未决试映'))
          throw new Error('试映改目标须维持原格式和「-未决试映」标记，不冒充正式成片。');
      }
      if (request.mode === 'frozen' || row.retargets?.some(log => log.operationId === request.operationId))
        return this.queue.retarget(request);
      if (original.redeliveryOf) throw new Error('补交任务仅能沿用原冻结稿；更换来源请另行创建普通交付。');
      if (original.temporaryTake) throw new Error('临时试映仅能沿用原冻结稿；更换来源请重新建试映。');
      if (original.approval?.kind === 'master') throw new Error('已确认的母版只可重试原冻结稿；新保存版需另行确认母版。');
      if (!request.expectedSavedAt) throw new Error('重新准备需要明确选择已保存的源版本。');
      const root = await readSourceRoot(original.projectRoot);
      const file = path.join(root, PROJECT_FILE_NAME);
      const { sourceSignature, document: { project } } = await this.openDeliveryProject(root, file);
      if (sourceSignature !== await readSourceSignature(file) || project.id !== row.projectId || project.updatedAt !== request.expectedSavedAt)
        throw new Error('所指定的保存版本已变化。');
      if (row.format !== 'mp4' && row.format !== 'webm' && row.format !== 'gif') throw new Error('重新准备需要正式视频交付规格。');
      if (!path.isAbsolute(request.outputPath) || path.extname(request.outputPath).toLowerCase() !== '.' + row.format)
        throw new Error('新目标须使用同一种视频扩展名。');
      if (!original.bake && original.batchId === row.jobId && original.presetId === row.jobId && original.presetName === 'OTIO 烘焙')
        throw new Error('旧的单段烘焙记录没有原引用；请沿用冻结稿或重新选择一段烘焙。');
      if (original.bake && !original.sequenceId) throw new Error('单段烘焙缺少原序列，请重新选择这一段。');
      const isolated = original.bake && original.sequenceId
        ? isolateOtioOccurrence(project, original.sequenceId, original.bake.occurrenceId, row.jobId) : undefined;
      const sequence = original.sequenceId ? project.editorialSequences?.find(item => item.id === original.sequenceId) : undefined;
      if (original.sequenceId && !sequence) throw new Error('新的已保存工程没有原序列。');
      const profile = original.profileId ? sequence?.presentations?.find(item => item.id === original.profileId) : undefined;
      if (original.profileId && !profile) throw new Error('新的已保存工程没有原交付包装规格。');
      const output = profile ? { ...original.output, width: profile.width, height: profile.height,
        fit: profile.fit === 'cover' ? 'crop' as const : 'fit' as const } : original.output;
      const snapshot = { project: isolated?.project ?? (sequence ? project : { ...project, activeEditorialSequenceId: undefined }),
        dirty: false, openInstanceId: 1, revision: Number.parseInt(sourceSignature.slice(0, 12), 16) };
      const series = { ...original, sourceUpdatedAt: project.updatedAt, sourceSignature, output,
        libraryVersions: [...new Set((project.libraryInstallations ?? []).map(item => item.versionId))].slice(0, 256) };
      const scope = isolated?.scope ?? (sequence ? { kind: 'sequence' as const, sequenceId: sequence.id, profileId: profile?.id,
        selectedRange: original.selectedRange } : { kind: 'project' as const });
      const inspection = await cutReview(root, snapshot.project, scope, output.audio);
      if (sourceSignature !== await readSourceSignature(file)) throw new Error('所指定的保存版本已变化。');
      const submission = QueueSubmissionSchema.parse({ jobId: row.jobId, outputPath: request.outputPath,
        series: { ...series, review: inspection.review },
        target: { format: row.format, output, scope } });
      return this.queue.retarget(request, { root, snapshot, submission });
    }
    if (action.kind === 'status') return QueuePageSchema.parse(await this.queue.command({
      kind: 'list', batchId: action.batchId, offset: action.offset ?? 0, limit: action.limit ?? 100,
    }));
    if (action.kind === 'list-source') {
      if (!path.isAbsolute(action.root)) throw new Error('请选择已保存工程的绝对路径。');
      const root = await readSourceRoot(action.root), file = path.join(root, PROJECT_FILE_NAME);
      const { sourceSignature, document } = await this.openDeliveryProject(root, file);
      if (sourceSignature !== await readSourceSignature(file)) throw new Error('已保存工程正在变化，请重新读取。');
      const project = document.project;
      return { root: document.projectRoot, projectId: project.id, name: project.name, updatedAt: project.updatedAt, sourceSignature,
        productionOrder: project.seriesTemplate?.episode?.productionOrder, sequences: project.editorialSequences?.map(row => ({
          id: row.id, name: row.name, selectedRange: row.range, presentations: row.presentations, ...listTemporaryTakes(project, row),
        })) ?? [] };
    }
    const batch = SeriesDeliveryBatchSchema.parse(action.batch);
    const fingerprint = digest(JSON.stringify(batch));
    if (!path.isAbsolute(batch.directory)) throw new Error('请选择输出目录的绝对路径。');
    const directory = await deliveryFile(() => realpath(batch.directory), outputDirectoryRecovery);
    if (!(await deliveryFile(() => stat(directory), outputDirectoryRecovery)).isDirectory())
      throw new Error('交付目标不是文件夹，请重新选择可写文件夹。');
    if (/[<>:"/\\|?*]/u.test(batch.pattern) || /\{(?!episode\}|sequence\}|preset\}|order\})/u.test(batch.pattern))
      throw new Error('文件名规则只能使用 {episode}、{sequence}、{preset}、{order}；不能包含路径符号。');
    const existing = await this.batchItems(batch.batchId);
    if (existing.some(item => item.series?.requestFingerprint !== fingerprint)) throw new Error('该批次 ID 已绑定另一份交付规则。');
    const existingById = new Map(existing.map(row => [row.jobId, row]));
    const destinations = new Set<string>();
    const sources = new Map<string, number>();
    const identity = (source: (typeof batch.sources)[number]) => JSON.stringify([source.projectId, source.sequenceId]);
    const identities = new Map<string, number>();
    for (const source of batch.sources) {
      const key = identity(source);
      identities.set(key, (identities.get(key) ?? 0) + 1);
    }
    const scopeKey = (root: string, sequenceId: string | undefined) =>
      JSON.stringify([process.platform === 'win32' ? root.toLowerCase() : root, sequenceId]);
    const rows = batch.sources.map(source => {
      const sameIds = (identities.get(identity(source)) ?? 0) > 1;
      const expectedJobs = source.presets.map(preset => occurrenceId(batch.batchId, [], sameIds
        ? JSON.stringify([source.projectRoot, source.projectId, source.sequenceId, preset.id])
        : [source.projectId, source.sequenceId, preset.id].join('/')));
      return { source, expectedJobs, receipts: expectedJobs.map(job => existingById.get(job)) };
    });
    // Frozen work owns its canonical cut before any newly online alias can
    // claim it. Partial rows also own the cut so they can add missing presets.
    for (const [sourceIndex, { receipts }] of rows.entries()) {
      for (const receipt of receipts) {
        if (!receipt?.series) continue;
        const key = scopeKey(receipt.series.projectRoot, receipt.series.sequenceId);
        if (!sources.has(key)) sources.set(key, sourceIndex);
      }
    }
    const ready = [];
    const result: Record<string, unknown>[] = [];
    for (const [sourceIndex, { source, expectedJobs, receipts }] of rows.entries()) {
      let projectName = path.basename(source.projectRoot), sequenceName = source.sequenceId ? undefined : '源镜头';
      const failure = (presetIndex: number, projectRoot: string, error: unknown) => {
        const preset = source.presets[presetIndex]!;
        return { jobId: expectedJobs[presetIndex], projectRoot, projectName, sequenceName, sequenceId: source.sequenceId,
          presetName: preset.label, format: preset.format, error: errorText(error), diagnosticCode: deliveryDiagnosticCode(error) };
      };
      const claimRoot = (root: string, sequenceId: string | undefined) => {
        const key = scopeKey(root, sequenceId);
        const owner = sources.get(key);
        if (owner !== undefined && owner !== sourceIndex) throw new Error('这个目录中的同一剪法已经在本批次，请移除重复来源。');
        sources.set(key, sourceIndex);
      };
      try {
        const saved = receipts[0]?.series;
        if (action.kind === 'submit' && saved && receipts.every(row => !!row)) {
          // Retrying a frozen job doesn't need the live project, but its
          // canonical root still claims the same cut within this batch.
          claimRoot(saved.projectRoot, saved.sequenceId);
          result.push(...receipts.map(row => ({ existing: true, ...row! })));
          continue;
        }
        if (!path.isAbsolute(source.projectRoot)) throw new Error('工程目录必须是绝对路径。');
        const root = await readSourceRoot(source.projectRoot);
        claimRoot(root, source.sequenceId);
        const file = path.join(root, PROJECT_FILE_NAME);
        const { sourceSignature, document } = await this.openDeliveryProject(root, file);
        const project = document.project;
        projectName = project.name;
        const episode = project.seriesTemplate?.episode;
        const sequence = project.editorialSequences?.find(row => row.id === source.sequenceId);
        sequenceName = sequence?.name ?? sequenceName;
        if (sourceSignature !== await readSourceSignature(file) || project.id !== source.projectId ||
          project.updatedAt !== source.expectedUpdatedAt || source.expectedSourceSignature && source.expectedSourceSignature !== sourceSignature) throw new Error('已保存工程版本已变化，请重新预览。');
        if (source.sequenceId && !sequence) throw new Error('找不到交付要求的作品序列，请重新读取工程并选择剪法。');
        if (source.temporaryTake && !source.expectedSourceSignature) throw new Error('试映需要预览时明确的保存源版本。');
        const temporary = source.temporaryTake ? prepareTemporaryTake(project, sequence?.id, source.temporaryTake) : undefined;
        const sourceView = temporary?.project ?? (!sequence ? { ...project, activeEditorialSequenceId: undefined } : project);
        const libraryVersions = [...new Set((project.libraryInstallations ?? []).map(row => row.versionId))].slice(0, 256);
        const assignments: QueueSubmission[] = [];
        for (const [presetIndex, preset] of source.presets.entries()) {
          try {
            const jobId = expectedJobs[presetIndex]!;
            const previous = existingById.get(jobId);
            if (previous) { result.push({ existing: true, ...previous }); continue; }
            if (temporary && (preset.approval?.kind === 'master' || preset.format === 'gif' || !preset.output.audio))
              throw new Error('未决试映只可输出有声格式的粗剪，不可作为母版。');
            if (preset.approval?.kind === 'master' && !source.expectedSourceSignature)
              throw new Error('确认母版前，必须读取这份已保存内容的指纹。');
            // A missing specification never mixes newly read material into a
            // previously issued cut. Retrying an allocated item uses its own receipt.
            if (receipts.some(row => row?.series))
              throw new Error('本剪法已有冻结记录；只可重试已有单项。新增规格请以新批次确认保存版。');
            const profile = preset.profileId ? sequence?.presentations?.find(row => row.id === preset.profileId) : undefined;
            if (preset.profileId && !profile) throw new Error('该序列不存在选定的横竖包装，请重选规格后再预览。');
            const output = profile ? { ...preset.output, width: profile.width, height: profile.height,
              fit: profile.fit === 'cover' ? 'crop' as const : 'fit' as const } : preset.output;
            const scope = sequence ? { kind: 'sequence' as const, sequenceId: sequence.id,
              selectedRange: source.selectedRange, profileId: profile?.id } : { kind: 'project' as const };
            if (temporary) {
              const { spans } = resolveExportScope(sourceView, scope);
              if (!spans.some(span => span.occurrence?.id === temporary.tag.occurrenceId && span.occurrence.takeId === temporary.tag.takeId))
                throw new Error('所选出镜或候选不在试映输出范围。');
            }
            const approval = temporary ? { kind: 'rough-cut' as const } : preset.approval;
            const inspection = await cutReview(root, sourceView, scope, output.audio);
            const durationMs = inspection.durationMs;
            const values: Record<string, string> = { episode: project.name, sequence: sequence?.name ?? '源镜头',
              preset: preset.label, order: String(episode?.productionOrder ?? sourceIndex + 1).padStart(2, '0') };
            const selectedName = sanitize(batch.pattern.replace(/\{(episode|sequence|preset|order)\}/gu, (_, key: string) => sanitize(values[key]!)));
            const auditionSuffix = temporary && digest(JSON.stringify([batch.batchId, temporary.tag.occurrenceId, temporary.tag.takeId])).slice(0, 12);
            const filename = auditionSuffix ? `${selectedName}-${auditionSuffix}-未决试映` : selectedName;
            if (windowsReserved.test(filename)) throw new Error('文件名是系统保留名。');
            const outputPath = path.join(directory, `${filename}.${preset.format}`);
            const key = outputPath.normalize('NFKC').toLocaleLowerCase();
            const exists = await deliveryFile(() => lstat(outputPath).then(() => true, (error: NodeJS.ErrnoException) => {
              if (error.code === 'ENOENT') return false;
              throw error;
            }), '无法检查输出文件，请关闭占用它的程序，或选择另一处可写位置后再预览。');
            if (sourceSignature !== await readSourceSignature(file)) throw new Error('已保存工程版本已变化，请重新预览。');
            if (destinations.has(key) || existing.some(item => item.outputPath.toLocaleLowerCase() === key))
              throw new Error('同一批次有重复目标，请让文件名规则包含分集与规格。');
            destinations.add(key);
            const series = { batchId: batch.batchId, requestFingerprint: fingerprint, projectRoot: root,
              sourceUpdatedAt: source.expectedUpdatedAt, sourceSignature, sequenceId: sequence?.id, sequenceName: sequence?.name ?? '源镜头',
              profileId: profile?.id, selectedRange: source.selectedRange, presetId: preset.id, presetName: preset.label, libraryVersions, output,
              ...(approval ? { approval } : {}), review: inspection.review,
              ...(temporary ? { temporaryTake: temporary.tag } : {}),
              productionOrder: episode?.productionOrder ?? sourceIndex + 1, priority: sourceIndex * 8 + presetIndex };
            const request = QueueSubmissionSchema.parse({ jobId, outputPath, series, target: { format: preset.format, output, scope },
              startPaused: batch.startPaused });
            result.push({ jobId, projectId: project.id, projectName: project.name, durationMs, outputPath,
              conflict: exists, series });
            assignments.push(request);
          } catch (error) { result.push(failure(presetIndex, source.projectRoot, error)); }
        }
        if (assignments.length) ready.push({ root, snapshot: { project: sourceView, dirty: false, openInstanceId: 1,
          revision: Number.parseInt(sourceSignature.slice(0, 12), 16) }, assignments });
      } catch (error) { result.push(...source.presets.map((_, index) => failure(index, source.projectRoot, error))); }
    }
    if (action.kind === 'preview') return { batchId: batch.batchId, results: result };
    const submitted = new Map<string, { queue: unknown; error?: string }>();
    for (const { root, snapshot, assignments } of ready) {
      const rows = await this.queue.submitMany(root, snapshot, assignments);
      for (const row of rows.deliveries) submitted.set(row.jobId, row.ok ? { queue: QueueReceiptSchema.parse(row.data) } : { queue: row, error: row.reason });
    }
    return { batchId: batch.batchId, results: result.map(row => submitted.has(String(row.jobId))
      ? { ...row, ...submitted.get(String(row.jobId)) } : row) };
  }
}
