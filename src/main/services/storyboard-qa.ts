import { createHash } from 'node:crypto';
import type { DesktopFrameObservationCommand } from '../../shared/desktop-automation-api';
import { runLocalQaPreflight } from '../../domain/services/localQaPreflight';
import { createCreativeException, matchCreativeException } from '../../domain/services/creativeExceptions';
import { DeltaVisualQaService } from './DeltaVisualQaService';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Reviewed keys are an explicit instruction to skip unchanged pictures, never an approval or edit grant. */
export function planStoryboardQa(project: Parameters<typeof runLocalQaPreflight>[0],
  cmd: DesktopFrameObservationCommand, times: readonly number[], captureScope: string) {
  const shot = project.shots.find(item => item.id === cmd.shotId)!;
  const report = runLocalQaPreflight(project, {
    shotIds: [shot.id], timesByShot: new Map([[shot.id, times]]),
  });
  const assets = new Map(project.assets.map(asset => [asset.id, asset.sha256]));
  const audioFingerprint = hash([shot.dialogues, shot.audioClips.map(clip => [clip, assets.get(clip.assetId)])]);
  const inputFingerprint = hash([captureScope, project.fps, audioFingerprint,
    report.samples.map(sample => sample.visualFingerprint)]);
  const exceptions = (cmd.qa?.exceptions ?? []).filter(item => item.shotId === shot.id)
    .map(item => createCreativeException(item));
  const issues = report.spans.map(span => {
    const result = matchCreativeException(exceptions, {
      issueCode: span.code, shotId: shot.id, currentInputFingerprint: inputFingerprint,
    });
    return { ...span, ...(result.matched && { exceptionId: result.exception.id }) };
  });
  const exceptionFingerprint = hash(issues.map(issue => [issue.issueId, issue.exceptionId]));
  const reviewed = new Set(cmd.qa?.reviewedKeys);
  const { keyBySlot, changedSlots } = DeltaVisualQaService.planChanges(report.samples.map(sample => ({
    slotId: String(sample.timeMs), shotId: shot.id, shotName: shot.name, shotTimeMs: sample.timeMs,
    visualFingerprint: hash([captureScope, project.fps, sample.visualFingerprint]),
    audioFingerprint, exceptionFingerprint,
  })), (_, key) => reviewed.has(key));
  return { inputFingerprint, issues, preflightMs: report.elapsedMs, keys: [...keyBySlot.values()],
    pendingCount: changedSlots.size, pendingTimesMs: [...changedSlots].map(Number),
    reusedFrameIndexes: cmd.samples.kind === 'frames'
      ? cmd.samples.frameIndexes.filter((_, i) => !changedSlots.has(String(times[i]))) : [] };
}
