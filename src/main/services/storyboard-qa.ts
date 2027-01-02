import { createHash } from 'node:crypto';
import type { DesktopFrameObservationCommand } from '../../shared/desktop-automation-api';
import { runLocalQaPreflight } from '../../domain/services/localQaPreflight';
import { captureShotInputs } from '../../domain/services/ShotFinalService';
import { createCreativeException, matchCreativeException } from '../../domain/services/creativeExceptions';
import { DeltaVisualQaService } from './DeltaVisualQaService';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Source declarations live outside the asset catalogue. Pin the current project-use
// evidence, not unrelated licences or declarations for another version of the file.
export function captureStoryboardInputs(project: Parameters<typeof captureShotInputs>[0],
  shot: Parameters<typeof captureShotInputs>[1], observeAsset?: Parameters<typeof captureShotInputs>[2]) {
  const versions = new Map<string, string>();
  const inputs = captureShotInputs(project, shot, asset => {
    observeAsset?.(asset);
    if ((asset.kind === 'image' || asset.kind === 'audio') && asset.sha256) versions.set(asset.id, asset.sha256);
  });
  const evidence = new Map<string, NonNullable<typeof project.partSourceEvidence>[number]>();
  for (const note of project.partSourceEvidence ?? []) {
    if (note.projectId === project.id && note.declaration.use === 'project-use' && versions.get(note.assetId) === note.version)
      evidence.set(note.assetId, note);
  }
  return { ...inputs, permissions: hash([...versions.keys()].map(id => evidence.get(id))) };
}

export function storyboardInputFingerprint(project: Parameters<typeof captureShotInputs>[0],
  captureScope: string, basis: ReturnType<typeof captureStoryboardInputs>) {
  return hash([captureScope, project.width, project.height, project.fps, basis]);
}

/** Reviewed keys are an explicit instruction to skip unchanged pictures, never an approval or edit grant. */
export function planStoryboardQa(project: Parameters<typeof runLocalQaPreflight>[0],
  cmd: DesktopFrameObservationCommand, times: readonly number[], captureScope: string,
  inputs?: ReturnType<typeof captureStoryboardInputs>, missingSource = false) {
  const shot = project.shots.find(item => item.id === cmd.shotId)!;
  const report = runLocalQaPreflight(project, {
    ...(!cmd.region && !cmd.layerIds && { framing: { cameraMode: cmd.cameraMode,
      output: cmd.output && { ...cmd.output, fit: cmd.output.fit ?? 'fit' as const } } }),
    shotIds: [shot.id], timesByShot: new Map([[shot.id, times]]),
  });
  const assets = new Map(project.assets.map(asset => [asset.id, asset.sha256]));
  const audioFingerprint = hash([shot.dialogues, shot.audioClips.map(clip => [clip, assets.get(clip.assetId)])]);
  // Match the same shot inputs used by final approval, regardless of which frames are retried.
  const basis = inputs ?? captureStoryboardInputs(project, shot);
  const inputFingerprint = storyboardInputFingerprint(project, captureScope, basis);
  const saved = (project.storyboardExceptions ?? []).flatMap(item => {
    const target = item.targets.find(row => row.shotId === shot.id);
    return target ? [createCreativeException({ ...item, ...target })] : [];
  });
  const exceptions = [...saved, ...(cmd.qa?.exceptions ?? []).filter(item => item.shotId === shot.id)
    .map(item => createCreativeException(item))];
  const issues = report.spans.map(span => {
    // Missing-expression evidence deliberately omits the delivery viewport.
    // It cannot authorize dismissing a border in another crop.
    if (span.code === 'background-edge-unknown' || (missingSource && span.code === 'background-edge-gap')) return { ...span, exceptionId: undefined };
    const layer = span.layerIds.length === 1 && shot.layers.find(row => row.id === span.layerIds[0]);
    const result = matchCreativeException(exceptions, {
      characterId: layer && layer.source.kind === 'character' ? layer.source.characterId : undefined,
      seriesId: project.seriesTemplate?.spec.seriesId,
      issueCode: span.code, shotId: shot.id, currentInputFingerprint: inputFingerprint,
    });
    return { ...span, ...(result.matched && { exceptionId: result.exception.id }) };
  });
  // Merged span endpoints and order depend on the other requested frames.
  const exceptionKey = (time: number) => hash(issues.filter(issue =>
    issue.code === 'dialogue-overlap' || issue.code === 'dialogue-out-of-shot' || issue.code === 'audio-out-of-shot'
      ? issue.fromMs <= time && time < issue.toMs
      : issue.sampleTimesMs.includes(time))
    .map(issue => JSON.stringify([issue.code, issue.layerIds, issue.exceptionId])).sort());
  const reviewed = new Set(cmd.qa?.reviewedKeys);
  const targets = report.samples.map(sample => ({
    slotId: String(sample.timeMs), shotId: shot.id, shotName: shot.name, shotTimeMs: sample.timeMs,
    visualFingerprint: hash([captureScope, project.fps, sample.visualFingerprint, basis.permissions]),
    audioFingerprint, exceptionFingerprint: exceptionKey(sample.timeMs),
  }));
  const { keyBySlot, changedSlots } = DeltaVisualQaService.planChanges(targets, (_, key) => reviewed.has(key));
  // Count fetching the same picture, even if the review decision changed.
  const captureKeys = targets.filter(t => changedSlots.has(t.slotId)).map(t => t.visualFingerprint);
  return { targets, captureKeys, inputFingerprint, issues, preflightMs: report.elapsedMs, keys: [...keyBySlot.values()],
    pendingCount: changedSlots.size, pendingTimesMs: [...changedSlots].map(Number),
    reusedFrameIndexes: cmd.samples.kind === 'frames'
      ? cmd.samples.frameIndexes.filter((_, i) => !changedSlots.has(String(times[i]))) : [] };
}
