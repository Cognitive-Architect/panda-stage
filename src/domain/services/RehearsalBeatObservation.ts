import { occurrenceId } from '../composition-audio-occurrences';
import { effectDriverTime } from '../models/effectCue';
import type { Project } from '../models/project';
import type { Shot } from '../models/shot';
import { editorialClock } from '../selectors/editorialClock';
import { resolveEditorialAudioMix, selectExportAudioGroups } from '../selectors/editorialMix';
import { editorialTimeForSource } from '../selectors/editorialTiming';
import { exportFrameTimeMs } from '../timeline/frame-grid';
import { resolveClipSyncPoint } from './EffectCueService';

export type BeatAnchor = { cueId: string; clipId: string; tailMs?: number };
export type BeatLane = { driverMs: number; onsetMs: number; tailEndMs: number; sound: 'scheduled' | 'silent' };
export type BeatWindowPlan = { status: 'planned'; startFrame: number; endFrame: number }
  | { status: 'unavailable'; reason: 'anchor-unverified' | 'outside-context' | 'short-window-budget' };

/** Resolve only the selected, native, bound SFX. The scheduled sync point is
 * not a claim that its waveform has been heard. A muted lane is explicit. */
export function rehearsalBeatLane(project: Project, target: Shot, anchor: BeatAnchor,
  outputClock: boolean, selectedOccurrenceId?: string): BeatLane | undefined {
  const spans = outputClock ? editorialClock(project).spans.filter(span => span.shot.id === target.id &&
    (!selectedOccurrenceId || span.occurrence?.id === selectedOccurrenceId)) : [];
  if (outputClock && spans.length !== 1) return;
  const span = spans[0];
  // The ordinary audio exporter maps these exact native clips. Unsupported
  // retimed/reversed or missing Takes must not acquire a guessed beat clock.
  if (span && (span.rate !== 1 || span.reverse || span.occurrence?.exchange?.gap ||
      span.occurrence?.takeId && !project.shotTakes?.some(set => set.shotId === target.id && set.takes.some(take => take.id === span.occurrence!.takeId)))) return;
  const shot = span?.shot ?? target;
  const cue = shot.effectCues?.find(row => row.id === anchor.cueId);
  const clip = shot.audioClips.find(row => row.id === anchor.clipId && row.role === 'sfx');
  if (!cue || !clip || !cue.audioClipIds.includes(clip.id) ||
      (cue.driver.kind !== 'marker' && cue.driver.kind !== 'event') ||
      effectDriverTime(shot, cue.driver) !== cue.lastDriverMs ||
      shot.effectCues?.some(row => row.id !== cue.id && row.audioClipIds.includes(clip.id))) return;
  const sync = resolveClipSyncPoint(clip);
  if (!sync || sync.outOfTrimRange) return;
  const from = span?.sourceInMs ?? 0, to = span?.sourceOutMs ?? shot.durationMs;
  const tail = anchor.tailMs === undefined ? clip.endMs : sync.shotTimeMs + anchor.tailMs;
  if (cue.lastDriverMs < from || cue.lastDriverMs >= to || sync.shotTimeMs < from ||
      sync.shotTimeMs >= to || tail <= sync.shotTimeMs || tail > clip.endMs || tail > to) return;
  const toOutput = (timeMs: number) => span ? editorialTimeForSource(span, timeMs) : timeMs;
  const driverMs = toOutput(cue.lastDriverMs), onsetMs = toOutput(sync.shotTimeMs), tailEndMs = toOutput(tail);
  let sound: BeatLane['sound'] = clip.muted || clip.volume === 0 ? 'silent' : 'scheduled';
  if (sound === 'scheduled' && span) {
    const id = span.occurrence ? occurrenceId(span.occurrence.id, [], clip.id) : clip.id;
    const mix = resolveEditorialAudioMix(project);
    if (mix?.mutedNativeClipIds.includes(id)) sound = 'silent';
    else {
      const ranges = selectExportAudioGroups(project).flatMap(group => group.clips.filter(row => row.id === id || row.mixSourceClipId === id)
        .map(row => ({ start: group.startMs + row.startMs, end: group.startMs + row.endMs })));
      // Check coverage through the required exclusive end, even when the
      // normal mixer subdivides gain automation into multiple slices.
      let through = onsetMs;
      for (const range of ranges.sort((a, b) => a.start - b.start)) if (range.start <= through) through = Math.max(through, range.end);
      if (through < tailEndMs) return;
    }
  }
  if (sound === 'scheduled') {
    const asset = project.assets.find(row => row.id === clip.assetId);
    if (asset?.kind !== 'audio' || !asset.sha256 || asset.durationMs === undefined ||
        clip.offsetMs + clip.endMs - clip.startMs > asset.durationMs) return;
  }
  return { driverMs, onsetMs, tailEndMs, sound };
}

/** Choose the smallest common contiguous window covering the target frame,
 * all scheduled onsets/driver anchors and requested exclusive tail ends.
 * Keep 12 frames where possible; extend only as needed within the bound.
 * The caller's actual observation sample clock owns the half-open coverage. */
export function planRehearsalBeatWindow(frames: readonly number[], fps: number, targetFrame: number,
  lanes: readonly (BeatLane | undefined)[], preferredCount: number, maxCount: number,
  sampleTime: typeof exportFrameTimeMs = exportFrameTimeMs): BeatWindowPlan {
  if (!lanes.length || lanes.some(lane => !lane)) return { status: 'unavailable', reason: 'anchor-unverified' };
  const resolved = lanes as readonly BeatLane[];
  const start = frames[0]!, end = frames.at(-1)! + 1;
  const earliest = Math.min(sampleTime(targetFrame, fps), ...resolved.flatMap(lane => [lane.driverMs, lane.onsetMs]));
  const latestPoint = Math.max(sampleTime(targetFrame, fps), ...resolved.flatMap(lane => [lane.driverMs, lane.onsetMs]));
  const latestTail = Math.max(...resolved.map(lane => lane.tailEndMs));
  if (earliest < sampleTime(start, fps) || latestPoint >= sampleTime(end, fps) || latestTail > sampleTime(end, fps))
    return { status: 'unavailable', reason: 'outside-context' };
  const requiredStart = frames.filter(frame => sampleTime(frame, fps) <= earliest).at(-1)!;
  // A required point exactly at the right edge is excluded; the tail end
  // by contrast is exclusive and may coincide with the right edge.
  const requiredEnd = frames.find(frame => sampleTime(frame + 1, fps) > latestPoint &&
    sampleTime(frame + 1, fps) >= latestTail)!;
  let count = Math.max(Math.min(preferredCount, frames.length), requiredEnd - requiredStart + 1);
  // The existing mixer uses integer milliseconds and the player verifies an
  // exact frame-count PCM length. Extend to the next compatible duration,
  // rather than inventing/padding waveform samples.
  while (count < frames.length && count <= maxCount &&
      (!Number.isInteger(count * 1000 / fps) || !Number.isInteger(count * 48000 / fps))) count++;
  if (count > maxCount) return { status: 'unavailable', reason: 'short-window-budget' };
  const oldStart = Math.max(start, Math.min(end - count, targetFrame - Math.floor(preferredCount / 2)));
  const startFrame = Math.min(requiredStart, Math.max(oldStart, requiredEnd - count + 1));
  return { status: 'planned', startFrame, endFrame: startFrame + count - 1 };
}
