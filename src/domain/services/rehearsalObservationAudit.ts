import type { AuthoredReviewSource, RehearsalAuditFinding, RehearsalAuditLocator, RehearsalAuditGroup, RehearsalAuditReport, RehearsalObservationAudit, RehearsalSupportEvidence, RehearsalJointContinuityEvidence } from '../../shared/rehearsal-observation-audit';
import { multiplyAffineMatrices, projectAffinePoint } from '../../shared/affine-matrix';
import { characterEndEffectorLayerStageMatrix } from '../character-end-effector-lock';
import { createCharacterPartAnimationClip } from '../character-part-animation';
import { resolveCharacterBoneTree } from '../character-bone-pose';
import { activeRiglessAppearance, effectiveRigGeometry, resolveEffectiveRig } from '../selectors/layerCharacterAppearance';
import type { EvaluatedLayer } from '../evaluate-shot-at-time';
import type { Project } from '../models/project';
import { effectDriverTime, type EffectDriver } from '../models/effectCue';
import type { Shot } from '../models/shot';
import { frameIndexForTimeMs } from '../timeline/frame-grid';
import { resolveClipSyncPoint } from './EffectCueService';
import type { ObservationAnomaly } from './observationAnomalies';

type Points = { x: number; y: number };
type Range = RehearsalAuditReport['requested'];
export type AuditSample = { frameIndex: number; shotTimeMs: number; anomalies: readonly ObservationAnomaly[];
  layerIds: readonly string[]; truncated: boolean; support?: Points; loopPoint?: Points; jointPoints?: Readonly<Record<string, Points | undefined>> };
export type AuditAudioClock = { kind: 'unavailable' } | { kind: 'checked'; frame: number; timeMs: number; clipId: string;
  layerIds: string[]; actualOffsetMs: number; expectedOffsetMs: number; toleranceMs: number;
  cueId?: string; driver?: EffectDriver; clipStartMs?: number; syncPointMs?: number };

export function readAuditSupportPoint(project: Project, shot: Shot, layers: readonly EvaluatedLayer[],
  input: NonNullable<RehearsalObservationAudit['fixedSupport']>, local: Points = {x:0,y:0}): Points | undefined {
  const authored = shot.layers.find(layer => layer.id === input.layerId);
  if (authored?.source.kind !== 'character') return;
  const standing = layers.find(layer => layer.id === input.layerId && layer.visible && layer.opacity > .01 &&
    !layer.control && !layer.parentSpaceUnavailable && !layer.parentAttachmentFallback && layer.effectiveCameraSpace !== 'screen');
  const bone = standing?.characterBonePose?.find(row => row.boneId === input.boneId);
  if (!standing || !bone) return;
  try {
    const center = authored.shotMotion?.adaptiveBasis?.fixedCharacterCenter ??
      createCharacterPartAnimationClip(project, shot.id, authored.id).adaptiveBasis.fixedCharacterCenter;
    const { x, y } = projectAffinePoint(multiplyAffineMatrices(characterEndEffectorLayerStageMatrix(standing, center), bone.world), local);
    if (Number.isFinite(x) && Number.isFinite(y)) return { x, y };
  } catch {
    // An unresolved source basis leaves this frame unchecked, not displaced.
  }
}

type JointRule = NonNullable<RehearsalObservationAudit['jointContinuity']>[number];
const jointKey = (rule: JointRule) => rule.layerId + ':' + rule.boneId;
const jointRuleId = (rule: JointRule) => [jointKey(rule), rule.startFrame, rule.endFrame, rule.maxStepPx].join(':');

export function readAuditJointPoints(project: Project, shot: Shot, layers: readonly EvaluatedLayer[],
  rules: readonly JointRule[]): Record<string, Points | undefined> {
  const points: Record<string, Points | undefined> = {};
  for (const rule of rules) {
    const key = jointKey(rule);
    if (!(key in points)) points[key] = readAuditSupportPoint(project, shot, layers, rule);
  }
  return points;
}

export function rehearsalAuditRanges(frames: readonly number[]): Range[] {
  const out: Range[] = [];
  for (const frame of frames) {
    const previous = out.at(-1);
    if (previous?.endFrame === frame - 1) previous.endFrame = frame;
    else out.push({ startFrame: frame, endFrame: frame });
  }
  return out;
}

export function readAuditAudioClock(shot: Shot, fps: number, input: NonNullable<RehearsalObservationAudit['contactSound']>): AuditAudioClock {
  const cue = shot.effectCues?.find(row => row.id === input.cueId);
  const clip = shot.audioClips.find(row => row.id === input.clipId);
  if (!cue || !clip || !cue.audioClipIds.includes(clip.id) || clip.muted || clip.volume <= 0 || clip.startMs >= shot.durationMs)
    return { kind: 'unavailable' };
  // The clip can start before contact to preserve its lead-in. A trimmed-out
  // marker is missing evidence, not a new contact at the cut.
  const sync = resolveClipSyncPoint(clip);
  if (sync && (sync.outOfTrimRange || sync.shotTimeMs >= shot.durationMs)) return { kind: 'unavailable' };
  const timeMs = effectDriverTime(shot, cue.driver);
  if (timeMs === undefined || timeMs >= shot.durationMs) return { kind: 'unavailable' };
  const markerId = cue.driver.kind === 'marker' ? cue.driver.id : undefined;
  const layerId = shot.timelineMarkers?.find(marker => marker.id === markerId)?.footContact?.layerId ?? cue.sourceLayerId;
  return { kind: 'checked', frame: frameIndexForTimeMs(timeMs, fps), timeMs, cueId: cue.id, driver: cue.driver,
    clipStartMs: clip.startMs, clipId: clip.id, layerIds: layerId ? [layerId] : [],
    ...(sync && { syncPointMs: sync.shotTimeMs }),
    actualOffsetMs: (sync?.shotTimeMs ?? clip.startMs) - timeMs, expectedOffsetMs: input.expectedOffsetMs,
    toleranceMs: input.toleranceMs ?? Math.floor(500 / fps) };
}

/** First retained evidence per kind/object, independent of capture chunk or retry order. */
export function rehearsalAuditReport({ shotId, requestedFrames, finalShotFrame, samples, rules, audioClock, soundtrack, noteSources, jointIntent }:
{ shotId: string; requestedFrames: readonly number[]; finalShotFrame: number; samples: readonly AuditSample[];
  rules: RehearsalObservationAudit; audioClock?: AuditAudioClock; soundtrack: boolean;
  noteSources?: ReadonlySet<string>; jointIntent?: (rule: JointRule, frame: number) => string | undefined }): RehearsalAuditReport {
  const received = new Map(samples.map(sample => [sample.frameIndex, sample]));
  const startFrame = requestedFrames[0]!, endFrame = requestedFrames.at(-1)!;
  const geometryIds = new Set(samples.flatMap(sample => sample.layerIds));
  const found = new Map<string, RehearsalAuditFinding>();
  const note = (key: string, item: RehearsalAuditFinding) => {
    const peak = item.distance === undefined ? undefined : { frame: item.frame, timeMs: item.timeMs, distance: item.distance, message: item.message };
    const first = found.get(key);
    if (!first) {
      found.set(key, { ...item, observedRuns: [{ startFrame: item.frame, endFrame: item.frame, timeMs: item.timeMs, message: item.message, ...(peak && { peak }) }] });
      return;
    }
    const runs = first.observedRuns!;
    const tail = runs.at(-1)!;
    // One observed object/code can recur; an intervening missing/clean frame
    // cannot turn separated sightings into a continuous adverse interval.
    if (tail.endFrame === item.frame) return;
    if (tail.endFrame === item.frame - 1 && !(item.evidence === 'geometry' &&
        (received.get(tail.endFrame)?.truncated || received.get(item.frame)?.truncated))) {
      tail.endFrame = item.frame;
      if (peak && (!tail.peak || peak.distance > tail.peak.distance)) tail.peak = peak;
    } else runs.push({ startFrame: item.frame, endFrame: item.frame, timeMs: item.timeMs, message: item.message, ...(peak && { peak }) });
  };
  let geometryComplete = true;
  let supportCertain = true;
  let anchor: Points | undefined;
  const uncheckedSupport: number[] = [];
  const supportSamples: RehearsalSupportEvidence['samples'] = [];
  let peakChecked: RehearsalSupportEvidence['peakChecked'];
  const expectedOverlap = rules.stagedOverlap;
  const excludedOverlapFrames = new Set<number>();
  let appliedSlide = false;
  for (const frame of requestedFrames) {
    const sample = received.get(frame);
    if (!sample || sample.truncated) geometryComplete = false;
    for (const anomaly of sample?.anomalies ?? []) {
      if (expectedOverlap && anomaly.code === 'layer-overlap' && anomaly.layerIds.length === 2 &&
          frame >= expectedOverlap.startFrame && frame <= expectedOverlap.endFrame &&
          expectedOverlap.layerIds.every(id => anomaly.layerIds.includes(id))) {
        excludedOverlapFrames.add(frame);
        continue;
      }
      const key = [anomaly.code, ...[...anomaly.layerIds].sort()].join(':');
      note(key, { code: anomaly.code, evidence: 'geometry', frame, timeMs: sample!.shotTimeMs,
        layerIds: [...anomaly.layerIds], message: anomaly.message, firstCertainInRange: geometryComplete });
    }
    const rule = rules.fixedSupport;
    if (!rule || frame < rule.startFrame || frame > rule.endFrame) continue;
    const exception = rules.intentionalSlide;
    const intentional = Boolean(exception?.boneId && exception.layerId === rule.layerId && exception.boneId === rule.boneId &&
      frame >= exception.startFrame && frame <= exception.endFrame);
    if (intentional) appliedSlide = true;
    // An intentional slide suppresses the fixed-support rule, not native
    // measurements. A subsequent plant starts from its own coordinate.
    if (intentional) anchor = undefined;
    if (!sample?.support) {
      if (!intentional) supportCertain = false;
      uncheckedSupport.push(frame);
      supportSamples.push({ frame, status: 'missing', intentional, reason: sample ? 'point-unavailable' : 'frame-missing' });
      continue;
    }
    const point = { frame, timeMs: sample.shotTimeMs, ...sample.support };
    if (intentional) { supportSamples.push({ ...point, status: 'intentional' }); continue; }
    anchor ??= sample.support;
    const distance = Math.hypot(sample.support.x - anchor.x, sample.support.y - anchor.y);
    supportSamples.push({ ...point, status: 'checked', distance });
    if (!peakChecked || distance > peakChecked.distance) peakChecked = { ...point, distance };
    if (distance > (rule.tolerance ?? 2)) note('support:' + rule.layerId, {
      code: 'support-drift', evidence: 'world-support', frame, timeMs: sample.shotTimeMs,
      layerIds: [rule.layerId], boneId: rule.boneId, message: 'Fixed ground check: the selected bone moved in stage-world space.',
      firstCertainInRange: supportCertain && rule.startFrame >= startFrame, distance,
    });
  }
  const jointContinuityEvidence = rules.jointContinuity?.map(rule => {
    const ruleId = jointRuleId(rule);
    const checked: RehearsalJointContinuityEvidence['checked'] = [];
    const unchecked: number[] = [];
    let peak: RehearsalJointContinuityEvidence['peak'];
    // Select actual consecutive output frames only. Missing samples on either
    // side of a proposed edge are unknown, not a displacement across a gap.
    for (const frame of requestedFrames) {
      if (frame <= rule.startFrame || frame > rule.endFrame) continue;
      const before = received.get(frame - 1), after = received.get(frame);
      const key = jointKey(rule);
      const a = before?.jointPoints?.[key], b = after?.jointPoints?.[key];
      if (!before || !after || !a || !b || !requestedFrames.includes(frame - 1)) {
        unchecked.push(frame);
        continue;
      }
      const distance = Math.hypot(b.x - a.x, b.y - a.y);
      const intent = distance > rule.maxStepPx ? jointIntent?.(rule,frame) : undefined;
      const pair = { ...(intent && { intentional: intent }), before: { ...a, frame: frame - 1, timeMs: before.shotTimeMs },
        after: { ...b, frame, timeMs: after.shotTimeMs }, distance };
      checked.push(pair);
      if (!peak || distance > peak.distance) peak = pair;
      if (distance > rule.maxStepPx) note('joint:' + ruleId + (intent ? ':intentional' : ''), {
        code: 'joint-step', evidence: 'world-joint-step', frame, timeMs: after.shotTimeMs,
        layerIds: [rule.layerId], boneId: rule.boneId, ruleId, distance,
        ...(intent && { intentional: intent }),
        message: intent ? 'Declared intentional joint step; measured difference retained: '+intent : 'Consecutive stage-world origins exceed the declared joint movement limit; not a pixel or intended-motion verdict.',
        firstCertainInRange: rule.startFrame >= startFrame && unchecked.length === 0,
      });
    }
    return { ...rule, ruleId, basis: 'adjacent-stage-world-bone-origin' as const, checked,
      unchecked: rehearsalAuditRanges(unchecked), ...(peak && { peak }) };
  });
  const loop = rules.loopSeam;
  let loopSeamEvidence: RehearsalAuditReport['loopSeamEvidence'];
  if (loop) {
    const a = received.get(loop.startFrame), b = received.get(loop.endFrame);
    const start = a?.loopPoint && { ...a.loopPoint, frame: a.frameIndex, timeMs: a.shotTimeMs };
    const end = b?.loopPoint && { ...b.loopPoint, frame: b.frameIndex, timeMs: b.shotTimeMs };
    const tolerance = loop.tolerance ?? 2;
    if (!start || !end || !requestedFrames.includes(loop.startFrame) || !requestedFrames.includes(loop.endFrame)) {
      loopSeamEvidence = { ...loop, tolerance, basis: 'stage-world-bone-origin', result: {
        status: 'unavailable', missingFrames: [loop.startFrame, loop.endFrame].filter(frame =>
          !requestedFrames.includes(frame) || !received.get(frame)?.loopPoint),
      } };
    } else {
      const distance = Math.hypot(end.x - start.x, end.y - start.y);
      loopSeamEvidence = { ...loop, tolerance, basis: 'stage-world-bone-origin', result: { status: 'checked', start, end, distance } };
      if (distance > tolerance) note('loop:' + loop.layerId + ':' + loop.boneId, {
        code: 'loop-seam', evidence: 'world-loop', frame: end.frame, timeMs: end.timeMs,
        layerIds: [loop.layerId], boneId: loop.boneId, distance,
        message: 'Selected loop endpoints have different stage-world bone origins; not a pixel or motion continuity verdict.',
        firstCertainInRange: true,
      });
    }
  }
  const clock = audioClock?.kind === 'checked' ? audioClock : undefined;
  const soundClock = !rules.contactSound ? 'not-requested' : !clock ? 'unavailable'
    : clock.frame < startFrame || clock.frame > endFrame ? 'out-of-range' : 'checked';
  if (clock && soundClock === 'checked' && Math.abs(clock.actualOffsetMs - clock.expectedOffsetMs) > clock.toleranceMs) {
    note('clock:' + clock.clipId, { code: 'contact-sound-clock', evidence: 'authored-clock', frame: clock.frame, timeMs: clock.timeMs,
      clipId: clock.clipId, layerIds: clock.layerIds, message: 'Scheduled sound differs from the requested contact offset. Listening is unverified.',
      firstCertainInRange: true, actualOffsetMs: clock.actualOffsetMs, expectedOffsetMs: clock.expectedOffsetMs });
  }
  const all = [...found.values()].sort((a, b) => a.frame - b.frame);
  return { shotId, requested: { startFrame, endFrame },
    outsideSelection: [...(startFrame > 0 ? [{ startFrame: 0, endFrame: startFrame - 1 }] : []),
      ...(endFrame < finalShotFrame ? [{ startFrame: endFrame + 1, endFrame: finalShotFrame }] : [])],
    retainedFrames: rehearsalAuditRanges(requestedFrames.filter(frame => received.has(frame))),
    missingFrames: rehearsalAuditRanges(requestedFrames.filter(frame => !received.has(frame))),
    geometryLayerIds: [...geometryIds].slice(0, 24), geometryIncomplete: !geometryComplete || geometryIds.size > 24,
    geometryUnchecked: rehearsalAuditRanges(requestedFrames.filter(frame => !received.has(frame) || received.get(frame)!.truncated)),
    supportUnchecked: rehearsalAuditRanges(uncheckedSupport),
    ...(loopSeamEvidence && { loopSeamEvidence }),
    ...(jointContinuityEvidence && { jointContinuityEvidence }),
    ...(rules.fixedSupport && { supportEvidence: { layerId: rules.fixedSupport.layerId, boneId: rules.fixedSupport.boneId,
      basis: 'stage-world-bone-origin' as const, tolerance: rules.fixedSupport.tolerance ?? 2, samples: supportSamples, peakChecked } }),
    intentionalSlide: rules.intentionalSlide, ...(rules.intentionalSlide && { intentionalSlideStatus: appliedSlide ? 'applied' as const : 'not-applied' as const }),
    pictureReview: 'not-inspected',
    ...(expectedOverlap && { stagedOverlap: { ...expectedOverlap, excluded: rehearsalAuditRanges([...excludedOverlapFrames]) } }),
    soundReview: soundtrack ? 'available-not-listened' : 'not-captured', soundClock,
    ...(soundClock === 'checked' && clock?.driver && clock.cueId && clock.clipStartMs !== undefined && {
      contactClockEvidence: { cueId: clock.cueId, clipId: clock.clipId, driver: clock.driver,
        driverTimeMs: clock.timeMs, clipStartMs: clock.clipStartMs, actualOffsetMs: clock.actualOffsetMs,
        ...(clock.syncPointMs !== undefined && { syncPointMs: clock.syncPointMs }),
        expectedOffsetMs: clock.expectedOffsetMs, toleranceMs: clock.toleranceMs,
        evidence: 'authored-clock-not-clip-audibility' as const,
        lanePcm: soundtrack ? 'retained-not-listened' as const : 'unavailable' as const },
    }),
    findings: all.slice(0, 32), omittedFindings: Math.max(0, all.length - 32),
    authoredNotes: (rules.notes ?? []).map(note => {
      const sample = received.get(note.frame);
      return { ...note, retainedFrame: !!sample, ...(sample ? { timeMs: sample.shotTimeMs } : {}),
        ...(note.source ? { sourceStatus: sample && noteSources?.has(auditNoteSourceKey(note.frame, note.source, note.layerId))
          ? 'resolved' as const : 'unavailable' as const } : {}) };
    }),
  };
}

/** Shared source identity, not coincident wording or a nearest-frame guess.
 * Unbound human notes stay separate, as do unproved pairwise causes. */
export function groupRehearsalAuditSources(
  rows: readonly { id: string; label: string; audit?: RehearsalAuditReport }[],
  rules: RehearsalObservationAudit,
) {
  const groups = new Map<string, RehearsalAuditGroup>();
  for (const { id: candidateId, label, audit } of rows) {
    if (!audit) continue;
    const coverage = { outsideSelection: audit.outsideSelection, missingFrames: audit.missingFrames, supportUnchecked: audit.supportUnchecked, geometryUnchecked: audit.geometryUnchecked };
    const append = (key: string, metadata: Pick<RehearsalAuditGroup, 'kind' | 'boneId' | 'clipId' | 'ruleId'>,
      entry: RehearsalAuditGroup['entries'][number]) => {
      const id = audit.shotId + ':' + key;
      const group: RehearsalAuditGroup = groups.get(id) ?? { id, shotId: audit.shotId, ...metadata, entries: [] };
      group.entries.push(entry);
      groups.set(id, group);
    };
    for (const finding of audit.findings) {
      const { frame, timeMs, layerIds, clipId, message, code } = finding;
      const fixed = code === 'support-drift' && layerIds[0] === rules.fixedSupport?.layerId ? rules.fixedSupport : undefined;
      const sound = clipId && clipId === rules.contactSound?.clipId ? rules.contactSound : undefined;
      const loop = code === 'loop-seam' && layerIds[0] === rules.loopSeam?.layerId ? rules.loopSeam : undefined;
      const joint = code === 'joint-step' && finding.ruleId;
      const key = joint ? 'joint:' + finding.ruleId : loop ? 'loop:' + loop.layerId + ':' + loop.boneId : fixed ? 'support:' + fixed.layerId + ':' + fixed.boneId
        : sound ? 'sound:' + sound.cueId + ':' + sound.clipId
        : layerIds.length ? 'layer:' + code + ':' + [...layerIds].sort().join(':')
        : 'unknown:' + candidateId + ':' + code + ':' + frame;
      const runs: NonNullable<RehearsalAuditFinding['observedRuns']> = finding.observedRuns ?? [{ startFrame: frame, endFrame: frame, timeMs }];
      for (const run of runs) {
        const locatorFrame = run.peak?.frame ?? run.startFrame;
        append(key, { kind: joint ? 'joint' : loop ? 'loop' : fixed ? 'support' : sound ? 'sound' : 'layer', boneId: joint ? finding.boneId : loop?.boneId ?? fixed?.boneId, ...(joint && { ruleId: finding.ruleId }), clipId: sound?.clipId },
          { candidateId, label, frame: locatorFrame, timeMs: run.peak?.timeMs ?? run.timeMs, layerIds,
            observedRun: run, retained: audit.retainedFrames.some(range =>
              locatorFrame >= range.startFrame && locatorFrame <= range.endFrame), ...coverage,
            ...(joint && { jointUnchecked: audit.jointContinuityEvidence?.find(row => row.ruleId === finding.ruleId)?.unchecked }),
            message: run.peak
              ? run.peak.message ?? (locatorFrame === frame ? message : code)
              : run.message ?? (locatorFrame === frame ? message : code) });
      }
    }
    for (const [index, note] of audit.authoredNotes.entries()) {
      const layerIds = note.layerId ? [note.layerId] : [];
      // A category and object (even at the same beat) do not prove a shared cause.
      append('note:' + candidateId + ':' + index,
        { kind: 'note' }, { candidateId, label, timeMs: note.timeMs, frame: note.frame, layerIds,
          retained: note.retainedFrame && (!note.source || note.sourceStatus === 'resolved'),
          ...(note.source && note.sourceStatus === 'resolved' && { source: note.source }), ...coverage, message: note.text });
    }
  }
  return [...groups.values()].sort((left, right) => new Set(right.entries.map(row => row.candidateId)).size -
    new Set(left.entries.map(row => row.candidateId)).size ||
    Math.min(...left.entries.map(row => row.frame)) - Math.min(...right.entries.map(row => row.frame)));
}

export function auditBoneLocation(project: Project, shot: Shot, locator: RehearsalAuditLocator):
  'no-bone' | 'native' | 'borrowed' | 'unavailable' {
  if (!locator.boneId) return 'no-bone';
  if (locator.layerIds.length !== 1 || locator.source || locator.clipId) return 'unavailable';
  const layer = shot.layers.find(row => row.id === locator.layerIds[0]);
  const source = layer?.source;
  if (!layer || source?.kind !== 'character') return 'unavailable';
  const character = project.characters.find(row => row.id === source.characterId);
  if (character?.mode !== 'adaptive-parts' || activeRiglessAppearance(character, layer)) return 'unavailable';
  const tree = resolveCharacterBoneTree(resolveEffectiveRig(character, layer));
  if (!tree.ok || !tree.byId.has(locator.boneId)) return 'unavailable';
  // The pose renderer sees borrowed rigs, but the docked edit controls are
  // still backed by the Character definition. Do not point them at a donor key.
  return effectiveRigGeometry(character, layer) ? 'borrowed' : 'native';
}

export const auditNoteSourceKey = (frame: number, source: AuthoredReviewSource, layerId?: string) => JSON.stringify([frame, source.kind, source.id, layerId]);

export function auditSourceActiveAt(row: { startMs: number; endMs: number }, timeMs: number) {
  return row.startMs === row.endMs ? timeMs === row.startMs : row.startMs <= timeMs && timeMs < row.endMs;
}

/** Source locations are exact candidate-native objects, never selected by
 * display names or a nearest position. Zero-length markers are exact points. */
export function matchesAuditNoteSource(shot: Shot, timeMs: number, source: AuthoredReviewSource, layerId?: string): boolean {
  if (timeMs >= shot.durationMs || layerId && !shot.layers.some(row => row.id === layerId)) return false;
  switch (source.kind) {
    case 'dialogue': return shot.dialogues.some(row => row.id === source.id && auditSourceActiveAt(row, timeMs) &&
      (!layerId || row.speakerLayerId === layerId));
    case 'audio-clip': return shot.audioClips.some(row => row.id === source.id && auditSourceActiveAt(row, timeMs) &&
      (!layerId || shot.effectCues?.some(cue => cue.audioClipIds.includes(row.id) && cue.sourceLayerId === layerId)));
    case 'timeline-event': return shot.timelineEvents.some(row => row.id === source.id && auditSourceActiveAt(row, timeMs) &&
      (!layerId || row.layerId === layerId));
    case 'marker': return !!shot.timelineMarkers?.some(row => row.id === source.id && row.timeMs === timeMs &&
      (!layerId || row.footContact?.layerId === layerId));
  }
}
