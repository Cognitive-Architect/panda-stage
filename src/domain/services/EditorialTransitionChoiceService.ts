import { EditorialTransitionChoiceSchema, type EditorialTransitionChoice, type EditorialTransitionPlacement,
  type EditorialTransitionPlan } from '../models/editorialTransitionChoice';
import type { EditorialOccurrence } from '../models/editorialSequence';
import type { Project } from '../models/project';
import { stableReceiptJson } from '../scene/stable-receipt-json';
import { editorialSequence } from '../selectors/editorialClock';
import { placeEditorialOccurrences } from '../selectors/editorialTiming';
import { saveEditorialSequence } from './EditorialSequenceService';

function placement(row: EditorialOccurrence): EditorialTransitionPlacement {
  const { id, shotId, takeId, sourceInMs, sourceOutMs, rate, reverse } = row;
  return { id, shotId, takeId, sourceInMs, sourceOutMs, rate, reverse };
}

function pair(project: Project, sequenceId: string, outgoingId: string, incomingId: string) {
  const sequence = editorialSequence(project, sequenceId);
  const index = sequence?.occurrences.findIndex(row => row.id === incomingId) ?? -1;
  const outgoing = sequence?.occurrences[index - 1], incoming = sequence?.occurrences[index];
  if (!sequence || !outgoing || !incoming || outgoing.id !== outgoingId || outgoing.exchange?.gap || incoming.exchange?.gap)
    throw new Error('请选择相邻的两个有效镜头引用，不使用剪辑占位。');
  return { sequence, index, outgoing, incoming };
}

function applyChoice(project: Project, choice: EditorialTransitionChoice, reverse: boolean) {
  if (choice.projectId !== project.id) throw new Error('这次转场选择属于另一工程。');
  const { sequence, index, outgoing, incoming } = pair(project, choice.sequenceId, choice.outgoing.id, choice.incoming.id);
  const oldClip = choice.clipId ? sequence.audioMix?.clips?.find(row => row.id === choice.clipId) : undefined;
  const [expected, wanted] = reverse ? [choice.after, choice.before] : [choice.before, choice.after];
  if (stableReceiptJson(placement(outgoing)) !== stableReceiptJson(choice.outgoing) ||
      stableReceiptJson(placement(incoming)) !== stableReceiptJson(choice.incoming) ||
      stableReceiptJson({ transition: incoming.transitionIn ?? null, clip: oldClip ?? null }) !== stableReceiptJson(expected))
    throw new Error('目标镜头引用、转场或所选音轨后来有改动；保留手修，不整段覆盖。');
  const occurrences = sequence.occurrences.map(row => row.id === incoming.id
    ? { ...row, transitionIn: wanted.transition ?? undefined } : row);
  const placements = placeEditorialOccurrences(occurrences);
  const original = placeEditorialOccurrences(sequence.occurrences);
  const left = placements[index - 1]!, right = placements[index]!;
  const durationMs = placements.at(-1)!.endMs;
  const requestedOverlap = wanted.transition && (wanted.transition.kind !== 'cut' || wanted.transition.preserveTiming)
    ? wanted.transition.durationMs : 0;
  if (right.transitionMs !== requestedOverlap ||
      placements.some((row, i) => i !== index && row.transitionMs !== original[i]?.transitionMs))
    throw new Error('这个时长不能在保留其他转场的情况下完整使用。');
  if (wanted.clip) {
    const clip = wanted.clip;
    const asset = project.assets.find(row => row.id === clip.assetId && row.kind === 'audio');
    // Anchor a real sound across the adjacent pair; do not infer a cue from picture/text.
    if (!asset || asset.kind !== 'audio' || asset.durationMs === undefined ||
        clip.offsetMs + clip.endMs - clip.startMs > asset.durationMs ||
        clip.startMs < left.startMs || clip.endMs > right.endMs ||
        clip.startMs >= left.endMs || clip.endMs <= right.startMs)
      throw new Error('跨镜声音必须落在这对引用及已登记音源范围内。');
  }
  if (oldClip && stableReceiptJson(oldClip) !== stableReceiptJson(wanted.clip) && sequence.reveals?.some(reveal => [reveal.happens, ...reveal.evidence.map(row => row.at),
    ...reveal.knowledge.map(row => row.at), ...reveal.reactions.map(row => row.at)]
    .some(point => point.kind === 'mix-audio' && point.clipId === oldClip.id)))
    throw new Error('已有其他线索使用这条音轨，不能连带改动。');
  const clips = choice.clipId && (wanted.clip || oldClip) ? oldClip
    ? sequence.audioMix!.clips!.flatMap(row => row.id === oldClip.id ? wanted.clip ? [wanted.clip] : [] : [row])
    : [...(sequence.audioMix?.clips ?? []), wanted.clip!] : sequence.audioMix?.clips;
  // Only placement changes here. Preserve the exact local offset even for retimed shots.
  const offsets = new Map(placements.map((row, i) => [row.occurrence.id, row.startMs - original[i]!.startMs]));
  const markers = sequence.markers?.map(marker => {
    const offset = marker.occurrenceId && offsets.get(marker.occurrenceId);
    return offset ? { ...marker, timeMs: marker.timeMs + offset } : marker;
  });
  const next = stableReceiptJson(expected) === stableReceiptJson(wanted) ? project
    : saveEditorialSequence(project, { ...sequence, occurrences, markers,
    ...(choice.clipId ? { audioMix: { ...sequence.audioMix, clips } } : {}) });
  return { project: next, timing: { startMs: right.startMs, endMs: left.endMs, transitionMs: right.transitionMs,
    totalDurationMs: durationMs, outgoing: { startMs: left.startMs, endMs: left.endMs },
    incoming: { startMs: right.startMs, endMs: right.endMs }, audio: wanted.clip } };
}

export function planEditorialTransitionChoice(project: Project, plan: EditorialTransitionPlan) {
  const { sequence, outgoing, incoming } = pair(project, plan.sequenceId, plan.outgoingId, plan.incomingId);
  const choice = EditorialTransitionChoiceSchema.parse({ projectId: project.id, sequenceId: plan.sequenceId,
    outgoing: placement(outgoing), incoming: placement(incoming), trigger: plan.trigger, clipId: plan.clip?.id,
    before: { transition: incoming.transitionIn ?? null,
      clip: plan.clip ? sequence.audioMix?.clips?.find(row => row.id === plan.clip!.id) ?? null : null },
    after: { transition: plan.transition, clip: plan.clip ?? null },
  });
  return { choice, ...applyEditorialTransitionChoice(project, choice, false) };
}

export function applyEditorialTransitionChoice(project: Project, raw: EditorialTransitionChoice, reverse: boolean) {
  const choice = EditorialTransitionChoiceSchema.parse(raw);
  const result = applyChoice(project, choice, reverse);
  // Don't admit a new selection whose original clip cannot be restored in the
  // original timing (for example, an unrelated mixer clip reused by ID).
  if (!reverse) applyChoice(result.project, choice, true);
  return result;
}
