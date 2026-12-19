import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { fitExportRectangle } from '../../shared/export-output-profile';
import type { EditorialOccurrence, EditorialSequence } from '../models/editorialSequence';
import type { EditorialPresentation } from '../models/editorialPresentation';
import type { Project } from '../models/project';
import { VerticalCutRequestSchema, VerticalCueKindSchema, VerticalInsertRequestSchema, type VerticalCutRequest, type VerticalInsertRequest } from '../models/verticalCut';
import { editorialClock, editorialSequence, editorialView } from '../selectors/editorialClock';
import { editorialSourceTime, placeEditorialOccurrences } from '../selectors/editorialTiming';
import { editorialSubtitles, projectEditorialPresentation } from './EditorialPresentationService';
import { collectProjectResourceClosure } from './ProjectResourceImportPlanner';
import { saveEditorialSequence } from './EditorialSequenceService';

const fingerprint = (value: unknown) => bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(value))));

export function verticalCutDigest(revision: number, input: VerticalCutRequest | VerticalInsertRequest,
  session: { sessionId: string; projectId: string; instanceId: number }) {
  const request = 'sourceSequenceId' in input ? VerticalCutRequestSchema.parse(input) : VerticalInsertRequestSchema.parse(input);
  const { sessionId, projectId, instanceId } = session;
  return fingerprint({ contract: 'vertical-cut-1', sessionId, projectId, instanceId, revision, request });
}

function seam(project: Project, sequence: EditorialSequence, leftId: string, rightId: string, insertId?: string) {
  const clock = editorialClock(editorialView(project, sequence.id));
  const left = clock.spans.find(row => row.occurrence?.id === leftId);
  const right = clock.spans.find(row => row.occurrence?.id === rightId);
  const inserted = insertId ? clock.spans.find(row => row.occurrence?.id === insertId) : undefined;
  if (!left || !right || right.index !== left.index + (insertId ? 2 : 1) ||
    insertId && inserted?.index !== left.index + 1 || left.occurrence?.exchange?.gap ||
    right.occurrence?.exchange?.gap || inserted?.occurrence?.exchange?.gap || right.transitionMs || inserted?.transitionMs) {
    throw new Error('请选择同一作品中相邻的真实硬切两侧。占位和重叠转场不当作硬切。');
  }
  return { clock, left, right, inserted,
    beforeMs: editorialSourceTime(left, left.endMs - 1), afterMs: editorialSourceTime(right, right.startMs) };
}

/** Boxes are creator-marked pre-crop horizontal frame evidence, never detector output. */
export function auditVerticalCut(project: Project, sequence: EditorialSequence, profile: EditorialPresentation) {
  const receipt = sequence.verticalCut;
  if (!receipt) throw new Error('找不到竖屏切口。');
  const pair = seam(project, sequence, receipt.leftId, receipt.rightId, receipt.insert?.occurrenceId);
  const projected = fitExportRectangle(project.width, project.height, profile.width, profile.height,
    profile.fit === 'cover' ? 'crop' : 'fit', profile.cropPosition);
  const observations = observeCutFrames(project, pair);
  const check = (side: 'before' | 'after') => {
    const sampleAt = side === 'before' ? pair.left.endMs - 1 : pair.right.startMs;
    const caption = editorialSubtitles(project, sequence.id).some(row => row.startMs <= sampleAt && row.endMs > sampleAt);
    return VerticalCueKindSchema.options.map(kind => {
      const marks = receipt.cues.filter(row => row.side === side && row.kind === kind);
      if (kind === 'subtitle') return { side, kind, evidence: caption ? 'caption-present-layout-unverified' as const : 'no-timed-caption' as const };
      if (!marks.length) return { side, kind, evidence: 'unverified' as const };
      const currentFrame = side === 'before' ? observations.beforeFrame : observations.afterFrame;
      const observedFrame = side === 'before' ? receipt.observedAt.beforeFrame : receipt.observedAt.afterFrame;
      if (currentFrame !== observedFrame) return { side, kind, evidence: 'stale-authored-region' as const };
      if (!currentFrame) return { side, kind, evidence: 'unverified-visual-source' as const };
      const inside = marks.every(({ box }) => {
        const x = projected.x + box.x * projected.width, y = projected.y + box.y * projected.height;
        return x >= -.001 && y >= -.001 && x + box.width * projected.width <= profile.width + .001 &&
          y + box.height * projected.height <= profile.height + .001;
      });
      return { side, kind, evidence: inside ? 'authored-region-inside' as const : 'authored-region-clipped' as const };
    });
  };
  const regions = [...check('before'), ...check('after')];
  return { before: { shotId: pair.left.shot.id, timeMs: pair.beforeMs, notes: receipt.before },
    after: { shotId: pair.right.shot.id, timeMs: pair.afterMs, notes: receipt.after },
    cutMs: pair.left.endMs, intent: receipt.intent, regions, cutsProtectedRegion: regions.some(row => row.evidence === 'authored-region-clipped'), unobservedElsewhere: true };
}

function observeCutFrames(project: Project, pair: ReturnType<typeof seam>) {
  function version(shot: typeof pair.left.shot, timeMs: number) {
    // Resolve the exact displayed take, not unrelated Shots or inactive takes.
    const closure = collectProjectResourceClosure({ ...project, shots: [shot], shotTakes: undefined }, [{ kind: 'whole-shot', id: shot.id }]);
    const visualAssets = closure.assets.filter(asset => asset.kind !== 'audio');
    if (closure.issues.length || visualAssets.some(asset => !asset.sha256)) return;
    const byId = <T extends { id: string }>(rows: readonly T[]) => [...rows].sort((a, b) => a.id.localeCompare(b.id));
    const compositionIds = new Set(closure.compositionIds), sceneIds = new Set(closure.sharedSceneIds);
    return fingerprint({ shot, timeMs, assets: byId(visualAssets), animations: byId(closure.animations), characters: byId(closure.characters),
      compositions: byId((project.compositions ?? []).filter(row => compositionIds.has(row.id))),
      sharedScenes: byId((project.sharedScenes ?? []).filter(row => sceneIds.has(row.id))) });
  }
  return { beforeMs: pair.beforeMs, afterMs: pair.afterMs,
    beforeFrame: version(pair.left.shot, pair.beforeMs), afterFrame: version(pair.right.shot, pair.afterMs) };
}

export function forkVerticalCut(project: Project, raw: VerticalCutRequest, createId = () => crypto.randomUUID()) {
  const input = VerticalCutRequestSchema.parse(raw);
  const source = editorialSequence(project, input.sourceSequenceId);
  if (!source) throw new Error('选择需保留的横屏序列。');
  const pair = seam(project, source, input.leftId, input.rightId);
  const { name, framing, ...notes } = input;
  const id = createId(), profile: EditorialPresentation = { id: createId(), name: '竖版', width: 1080, height: 1920, ...framing };
  // Occurrence identities are sequence-local by contract. Preserve them so
  // muted native clips, explicit dialogue offsets and anchored markers resolve identically.
  const sequence: EditorialSequence = { ...source, id, name, presentations: [profile],
    verticalCut: { ...notes, profileId: profile.id, observedAt: observeCutFrames(project, pair) },
  };
  const next = saveEditorialSequence(project, sequence);
  return { project: next, sequenceId: id, profileId: profile.id, audit: auditVerticalCut(next, sequence, profile) };
}

function branch(project: Project, sequenceId: string) {
  const sequence = editorialSequence(project, sequenceId);
  const receipt = sequence?.verticalCut;
  const profile = sequence?.presentations?.find(row => row.id === receipt?.profileId);
  if (!sequence || !receipt || !profile) throw new Error('找不到这个竖屏摄影版本。');
  return { sequence, receipt, profile, pair: seam(project, sequence, receipt.leftId, receipt.rightId, receipt.insert?.occurrenceId) };
}

/**
 * Carry non-overlapping timed content along its surviving waveform/text.
 * An interval occupying the inserted span, or a pre-existing keyframed bus,
 * cannot be losslessly separated by this narrow splice.
 */
function shiftSequenceTail(sequence: EditorialSequence, at: number, delta: number): EditorialSequence {
  const inverse = delta < 0, end = at + (inverse ? -delta : 0);
  const shiftStart = (time: number) => time >= end ? time + delta : time;
  const shiftEnd = (time: number) => (inverse ? time >= end : time > at) ? time + delta : time;
  const interval = <T extends { startMs: number; endMs: number }>(row: T): T => {
    if (!inverse && row.startMs < at && row.endMs > at || inverse && row.startMs < end && row.endMs > at) {
      throw new Error('切口有跨界的字幕或混音，暂不自动插入或撤回；先处理这一段的覆盖。');
    }
    return { ...row, startMs: shiftStart(row.startMs), endMs: shiftEnd(row.endMs) };
  };
  if (inverse && sequence.range && [sequence.range.startMs, sequence.range.endMs].some(time => time > at && time < end)) {
    throw new Error('导出范围的新边界在补镜内；请先调整范围再撤回该项。');
  }
  const mix = sequence.audioMix;
  if (mix?.buses && Object.values(mix.buses).some(bus => bus?.keys?.length)) {
    throw new Error('存在作品级混音曲线，暂不自动移动或覆盖。');
  }
  return { ...sequence, markers: sequence.markers?.map(row => {
    if (inverse && row.timeMs >= at && row.timeMs < end) throw new Error('补镜区间已有新标记；请先处理这些新编辑。');
    return { ...row, timeMs: shiftStart(row.timeMs) };
  }), subtitleCues: sequence.subtitleCues?.map(interval),
  reveals: sequence.reveals?.map(row => {
    if (inverse && row.audienceTargetMs >= at && row.audienceTargetMs < end)
      throw new Error('观众揭晓点在补镜里；请先移到保留的段落再撤回补镜。');
    return { ...row, audienceTargetMs: shiftStart(row.audienceTargetMs) };
  }),
  audioMix: mix ? { ...mix, clips: mix.clips?.map(interval) } : undefined,
  range: sequence.range ? { startMs: shiftStart(sequence.range.startMs), endMs: shiftEnd(sequence.range.endMs) } : undefined };
}

export function planVerticalInsert(project: Project, raw: VerticalInsertRequest, createId = () => crypto.randomUUID()) {
  const input = VerticalInsertRequestSchema.parse(raw);
  const { sequence, profile, receipt, pair } = branch(project, input.sequenceId);
  if (receipt.intent !== 'ordinary') throw new Error('已明确保留故意越轴或跳切，不自动补镜。');
  if (receipt.insert) throw new Error('该切口已有补镜；请先复查并撤回该项。');
  const source = project.shots.find(row => row.id === input.shotId);
  if (!source || input.sourceOutMs > source.durationMs || input.takeId &&
      !project.shotTakes?.find(row => row.shotId === source.id)?.takes.some(row => row.id === input.takeId)) {
    throw new Error('补镜或所选演法已失效。');
  }
  const occurrence: EditorialOccurrence = { id: createId(), shotId: source.id, takeId: input.takeId,
    sourceInMs: input.sourceInMs, sourceOutMs: input.sourceOutMs };
  const durationMs = input.sourceOutMs - input.sourceInMs, atMs = pair.left.endMs;
  const occurrences = [...sequence.occurrences];
  occurrences.splice(pair.right.index, 0, occurrence);
  const timeline = placeEditorialOccurrences(occurrences);
  if (timeline.at(-1)?.endMs !== pair.clock.durationMs + durationMs || timeline[pair.right.index]?.startMs !== atMs)
    throw new Error('正式剪辑时钟无法仅插入获准的补镜长度。');
  const nextSequence = { ...shiftSequenceTail(sequence, atMs, durationMs), occurrences, verticalCut: {
    ...receipt, insert: { occurrenceId: occurrence.id, shotId: source.id, takeId: input.takeId, sourceInMs: input.sourceInMs,
      sourceOutMs: input.sourceOutMs, clarifies: input.clarifies, atMs, durationMs },
  } };
  const next = saveEditorialSequence(project, nextSequence);
  return { project: next, sequenceId: sequence.id, profileId: profile.id, occurrenceId: occurrence.id,
    audit: auditVerticalCut(next, nextSequence, profile) };
}

export function removeVerticalInsert(project: Project, sequenceId: string, expectedInsertId: string) {
  const { sequence, receipt, pair } = branch(project, sequenceId);
  const insert = receipt.insert, occurrence = pair.inserted?.occurrence;
  if (!insert || insert.occurrenceId !== expectedInsertId || !occurrence || occurrence.id !== expectedInsertId ||
      occurrence.shotId !== insert.shotId || occurrence.takeId !== insert.takeId || occurrence.sourceInMs !== insert.sourceInMs ||
      occurrence.sourceOutMs !== insert.sourceOutMs || occurrence.reverse || (occurrence.rate ?? 1) !== 1 ||
      occurrence.transitionIn || occurrence.dialogueOffsetMs || occurrence.rehearsalDraft ||
      occurrence.selectionReason || occurrence.exchange || pair.inserted?.startMs !== insert.atMs) {
    throw new Error('补镜已更改或不再位于该切口，保留现有编辑。');
  }
  if (sequence.reveals?.some(row => [
    row.happens, ...row.knowledge.map(point => point.at), ...row.evidence.map(point => point.at),
    ...row.reactions.map(point => point.at),
  ].some(point => 'occurrenceId' in point && point.occurrenceId === occurrence.id))) {
    throw new Error('补镜仍用于线索证据；请先调整引用再撤回补镜。');
  }
  const nextSequence = { ...shiftSequenceTail(sequence, insert.atMs, -insert.durationMs), verticalCut: { ...receipt, insert: undefined },
    occurrences: sequence.occurrences.filter(row => row.id !== occurrence.id) };
  return saveEditorialSequence(project, nextSequence);
}

export function verticalCutPreview(project: Project, sequenceId: string, portrait: boolean) {
  const { sequence, profile, receipt, pair } = branch(project, sequenceId);
  const original = portrait ? undefined : editorialSequence(project, receipt.sourceSequenceId);
  if (!portrait && !original) throw new Error('原横屏序列已找不到；不以竖屏草稿冒充原版。');
  const viewed = original ?? sequence;
  const contextPair = original ? seam(project, original, receipt.leftId, receipt.rightId) : pair;
  const startMs = Math.max(contextPair.left.startMs, contextPair.left.endMs - 1000);
  const endMs = Math.min(contextPair.right.endMs, contextPair.right.startMs + 1000);
  const view = editorialView(project, viewed.id);
  const output = portrait ? projectEditorialPresentation(view, sequence.id, profile.id).project : view;
  return { project: output, shotId: contextPair.left.shot.id,
    geometry: portrait ? { width: profile.width, height: profile.height, fit: profile.fit, cropPosition: profile.cropPosition, startTimeMs: startMs }
      : { width: project.width, height: project.height, fit: 'contain' as const, startTimeMs: startMs },
    range: { startMs, endMs }, audit: auditVerticalCut(project, sequence, profile), receipt };
}
