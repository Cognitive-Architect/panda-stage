import { SHOT_MIN_DURATION_MS } from '../../../domain';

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
