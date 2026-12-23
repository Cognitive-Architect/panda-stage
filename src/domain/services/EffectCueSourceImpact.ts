import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { occurrenceId } from '../composition-audio-occurrences';
import { editorialAudioForSpan } from '../selectors/editorialAudio';
import { selectExportAudioGroups, type ExportAudioGroup } from '../selectors/editorialMix';
import { effectDriverTime, type EffectRetimeAudioPolicy } from '../models/effectCue';
import type { Project } from '../models/project';
import type { Shot } from '../models/shot';
import { stableReceiptJson } from '../scene/stable-receipt-json';
import { editorialClock, editorialView, type EditorialSpan } from '../selectors/editorialClock';
import { editorialTimeForSource } from '../selectors/editorialTiming';
import { planEffectCueRetime } from './EffectCueRetimeService';
import { shotTakeOverrides } from './RehearsalChanges';

const hash = (value: unknown) => bytesToHex(sha256(stableReceiptJson(value)));
const pathKey = (path: unknown) => stableReceiptJson(path);
function driver(shot: Shot, cueId: string) {
  const cue = shot.effectCues?.find(row => row.id === cueId);
  return cue && effectDriverTime(shot, cue.driver);
}
function locate(span: EditorialSpan, time: number | undefined) {
  if (time === undefined) return null;
  return { sourceMs: time, outputMs: time >= span.sourceInMs && time < span.sourceOutMs ? editorialTimeForSource(span, time) : null };
}

function audioLocation(project: Project, span: EditorialSpan, id: string, groups: readonly ExportAudioGroup[]) {
  const authored = span.shot.audioClips.find(clip => clip.id === id);
  if (!authored || !span.occurrence) return null;
  const projectedId = occurrenceId(span.occurrence.id, [], id);
  const projected = editorialAudioForSpan(project, span).find(clip => clip.id === projectedId);
  // Formal output groups use the actual clipped/reversed source interval and
  // occurrence mix (including mute, dialogue offset and gain split). Do not
  // map the source start as though it were the first audible sample.
  const intervals = groups.flatMap(group => group.clips.flatMap(clip =>
    (clip.id === projectedId || clip.mixSourceClipId === projectedId) && !clip.muted && clip.volume > 0
      ? [{ startMs: group.startMs + clip.startMs, endMs: group.startMs + clip.endMs }] : []));
  return { sourceMs: authored.startMs, sourceEndMs: authored.endMs,
    status: !projected ? 'outside-cut' as const : intervals.length ? 'scheduled' as const : 'not-scheduled' as const,
    outputIntervals: intervals };
}

/** A source edit is not an occurrence edit. Inspect the effective native
 * snapshots after every independent override, not just a list of references.
 * This reports native changes, not pixel equivalence or audio audition. */
export function planSourceCueRetime(project: Project, shotId: string, cueId: string, targetTimeMs: number, audioPolicy?: EffectRetimeAudioPolicy) {
  const plan = planEffectCueRetime(project, shotId, cueId, targetTimeMs, audioPolicy);
  const before = project.shots.find(row => row.id === shotId)!;
  const after = plan.project.shots.find(row => row.id === shotId)!;
  const sourceChanges = shotTakeOverrides(before, after);
  const clipIds = [...new Set([...plan.receipt.following, ...plan.receipt.fixed].flatMap(row => row.kind === 'audio' && row.id ? [row.id] : [])
    .concat((plan.receipt.audioDecisions ?? []).map(row=>row.clipId)))];
  const audioMode=(id:string)=>plan.receipt.audioDecisions?.find(row=>row.clipId===id)?.mode ??
    (plan.receipt.following.some(row=>row.kind==='audio' && row.id===id)?'follow' as const:'lock' as const);
  const rows = (project.editorialSequences ?? []).flatMap(sequence => {
    if (!sequence.occurrences.some(row => row.shotId === shotId)) return [];
    const priorView=editorialView(project,sequence.id), proposedView=editorialView(plan.project,sequence.id);
    const prior = editorialClock(priorView).spans, proposed = editorialClock(proposedView).spans;
    const priorAudio=selectExportAudioGroups(priorView), proposedAudio=selectExportAudioGroups(proposedView);
    return prior.flatMap(span => {
      if (span.occurrence?.shotId !== shotId) return [];
      const next = proposed.find(row => row.occurrence?.id === span.occurrence?.id);
      if (!next) throw Error('无法核对原出镜，未修改源镜。');
      const changes = shotTakeOverrides(span.shot, next.shot);
      const actual = new Set(changes.map(change => pathKey(change.path)));
      return [{
        sequenceId: sequence.id, sequenceName: sequence.name, occurrenceId: span.occurrence.id, index: span.index + 1,
        takeId: span.occurrence.takeId ?? null, rate: span.rate, reverse: span.reverse,
        sourceRange: { startMs: span.sourceInMs, endMs: span.sourceOutMs }, outputRange: { startMs: span.startMs, endMs: span.endMs },
        status: changes.length ? 'native-changed' as const : sourceChanges.length ? 'masked-by-take' as const : 'unchanged' as const,
        changedFieldCount: changes.length, maskedFieldCount: sourceChanges.filter(change => !actual.has(pathKey(change.path))).length,
        cue: { before: locate(span, driver(span.shot, cueId)), after: locate(next, driver(next.shot, cueId)) },
        audio: clipIds.map(id => ({ id, sourceMode: audioMode(id), label: span.shot.audioClips.find(clip => clip.id === id)?.name ?? next.shot.audioClips.find(clip => clip.id === id)?.name ?? '声音', before: audioLocation(priorView,span,id,priorAudio),
          after: audioLocation(proposedView,next,id,proposedAudio) })),
      }];
    });
  });
  const digest = hash([shotId, cueId, targetTimeMs, audioPolicy, before, rows, project.shotTakes?.find(row => row.shotId === shotId)]);
  return { ...plan, receipt: { ...plan.receipt, sourceImpact: { digest, requiresConfirmation: rows.length > 0 && plan.receipt.changed,
    nativeModelOnly: true as const, occurrences: rows } } };
}
