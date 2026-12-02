import { SHOT_MIN_DURATION_MS, type Shot } from '../../../domain';

export interface ShotSessionBinding {
  projectInstanceId: number | null;
  shotId: string | null;
}

export interface LiveShotSessionSource {
  getSnapshot(): { project: { shots: readonly Pick<Shot, 'id'>[] } } | null;
  getProjectInstanceId(): number | null;
}

/**
 * Commit-time guard for target-bound Shot dialogs (rename, duration, template
 * save/create/delete). Verifies against the live EditorProjectStore rather than
 * relying solely on React effects or a same-ID shot in a reopened project.
 */
export function validateShotSessionCommit(
  source: LiveShotSessionSource,
  binding: ShotSessionBinding,
): string | null {
  const snapshot = source.getSnapshot();
  const liveInstanceId = source.getProjectInstanceId();
  if (
    !snapshot ||
    liveInstanceId === null ||
    binding.projectInstanceId === null ||
    liveInstanceId !== binding.projectInstanceId
  ) {
    return '当前项目已切换或重新打开，请重新操作。';
  }
  if (
    binding.shotId !== null &&
    !snapshot.project.shots.some((shot) => shot.id === binding.shotId)
  ) {
    return '该镜头已不在当前项目中。';
  }
  return null;
}

/**
 * Shared duration drafting rules for every Shot object editor, so the legacy
 * action strip and the docked object menu agree on precision and validation.
 */
export function formatDurationInput(durationMs: number): string {
  return (durationMs / 1_000).toFixed(3);
}

export function parseDurationInput(value: string): number {
  const seconds = Number(value);
  return Number.isFinite(seconds) ? Math.round(seconds * 1_000) : Number.NaN;
}

export function isValidShotDuration(durationMs: number): boolean {
  return Number.isInteger(durationMs) && durationMs >= SHOT_MIN_DURATION_MS;
}

export function describeDurationInputError(
  input: string,
  touched: boolean,
): string | null {
  if (!touched) return null;
  if (input.trim() === '') return '请输入时长。';
  return isValidShotDuration(parseDurationInput(input))
    ? null
    : `最短 ${(SHOT_MIN_DURATION_MS / 1_000).toFixed(1)} 秒。`;
}
