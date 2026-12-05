import { SHOT_MIN_DURATION_MS, type Shot } from '../../../domain';

export interface ShotSessionBinding {
  projectInstanceId: number | null;
  shotId: string | null;
}

export interface LiveShotSessionSource {
  getSnapshot(): { project: { shots: readonly Pick<Shot, 'id'>[] } } | null;
  getProjectInstanceId(): number | null;
}

export type ShotDurationParseFailureReason =
  | 'empty'
  | 'format'
  | 'precision'
  | 'overflow'
  | 'min';

export type ShotDurationParseResult =
  | { readonly ok: true; readonly durationMs: number }
  | {
      readonly ok: false;
      readonly reason: ShotDurationParseFailureReason;
      readonly message: string;
    };

const STRICT_DECIMAL_SECONDS_PATTERN = /^\d+(?:\.\d+)?$/u;
const MAX_SAFE_SECONDS_WHOLE = Math.floor(Number.MAX_SAFE_INTEGER / 1_000);

export interface ShotInlineEditBaseline {
  readonly initialValue: string;
  readonly value: string;
  readonly error: string | null;
}

/**
 * Returns true only when the user actually changed the draft relative to the
 * baseline captured when the editor opened, or when an unresolved error is
 * displayed. External formal updates (e.g. Undo/Redo) never mark an untouched
 * draft dirty.
 */
export function isShotInlineEditDirty(
  session: ShotInlineEditBaseline,
): boolean {
  return session.error !== null || session.value !== session.initialValue;
}

/**
 * Keeps an untouched inline edit session aligned with external formal value
 * changes (e.g. Undo/Redo), while preserving genuine user drafts or errors.
 */
export function reconcileShotInlineEditWithFormalValue<
  T extends ShotInlineEditBaseline & { readonly touched: boolean },
>(session: T, formalValue: string): T {
  if (isShotInlineEditDirty(session) || session.initialValue === formalValue) {
    return session;
  }
  return {
    ...session,
    initialValue: formalValue,
    value: formalValue,
    touched: false,
    error: null,
  };
}

/**
 * Commit-time guard for target-bound Shot dialogs and inline editors (create,
 * rename, duration, template save/create/delete). Verifies against the live
 * EditorProjectStore rather than relying solely on React effects or a same-ID
 * shot in a reopened project.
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
 * Returns true while an IME composition session is active (including legacy
 * Chromium/Windows keyCode 229), so Enter/Esc/shortcuts never commit or cancel
 * mid-composition.
 */
export function isImeComposingEvent(event: {
  isComposing?: boolean;
  keyCode?: number;
  nativeEvent?: { isComposing?: boolean; keyCode?: number };
}): boolean {
  return Boolean(
    event.isComposing ||
      event.keyCode === 229 ||
      event.nativeEvent?.isComposing ||
      event.nativeEvent?.keyCode === 229,
  );
}

/**
 * Strict Q25 decimal seconds parser -> safe integer milliseconds.
 * Rejects blank, non-decimal/scientific notation, >3 fractional digits,
 * unsafe integers, and values below SHOT_MIN_DURATION_MS with no silent
 * rounding, truncation, or clamping.
 */
export function parseStrictShotDurationMs(
  value: string,
): ShotDurationParseResult {
  const trimmed = value.trim();
  if (trimmed === '') {
    return { ok: false, reason: 'empty', message: '请输入时长。' };
  }
  if (!STRICT_DECIMAL_SECONDS_PATTERN.test(trimmed)) {
    return {
      ok: false,
      reason: 'format',
      message: '请输入有效秒数（最多 3 位小数）。',
    };
  }
  const [wholePart, fracPart = ''] = trimmed.split('.');
  if (fracPart.length > 3) {
    return {
      ok: false,
      reason: 'precision',
      message: '最多支持 3 位小数（精确到毫秒）。',
    };
  }
  const whole = Number(wholePart);
  const frac = Number(fracPart.padEnd(3, '0'));
  if (
    !Number.isSafeInteger(whole) ||
    whole > MAX_SAFE_SECONDS_WHOLE ||
    whole * 1_000 > Number.MAX_SAFE_INTEGER - frac
  ) {
    return {
      ok: false,
      reason: 'overflow',
      message: '时长超出安全范围。',
    };
  }
  const durationMs = whole * 1_000 + frac;
  if (durationMs < SHOT_MIN_DURATION_MS) {
    return {
      ok: false,
      reason: 'min',
      message: `最短 ${(SHOT_MIN_DURATION_MS / 1_000).toFixed(1)} 秒。`,
    };
  }
  return { ok: true, durationMs };
}

/**
 * Lossless compact display for docked Shot rows: strips trailing decimal zeros
 * while keeping every non-zero millisecond digit (e.g. 3000 -> "3s", 3500 ->
 * "3.5s", 3347 -> "3.347s"). Never rounds 3347ms down to 3.3s.
 */
export function formatLosslessShotDuration(durationMs: number): string {
  const whole = Math.trunc(durationMs / 1_000);
  const remainder = Math.abs(durationMs % 1_000);
  if (remainder === 0) return `${whole}s`;
  const frac = String(remainder).padStart(3, '0').replace(/0+$/u, '');
  return `${whole}.${frac}s`;
}

/**
 * Shared duration drafting rules for every Shot object editor, so the legacy
 * action strip and the docked object menu agree on precision and validation.
 */
export function formatDurationInput(durationMs: number): string {
  return (durationMs / 1_000).toFixed(3);
}

export function parseDurationInput(value: string): number {
  const result = parseStrictShotDurationMs(value);
  if (result.ok) return result.durationMs;
  if (result.reason === 'min') {
    const [wholePart, fracPart = ''] = value.trim().split('.');
    return Number(wholePart) * 1_000 + Number(fracPart.padEnd(3, '0'));
  }
  return Number.NaN;
}

export function isValidShotDuration(durationMs: number): boolean {
  return (
    Number.isSafeInteger(durationMs) && durationMs >= SHOT_MIN_DURATION_MS
  );
}

export function describeDurationInputError(
  input: string,
  touched: boolean,
): string | null {
  if (!touched) return null;
  const result = parseStrictShotDurationMs(input);
  return result.ok ? null : result.message;
}
