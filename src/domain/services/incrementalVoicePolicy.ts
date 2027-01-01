import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { stableReceiptJson } from '../scene/stable-receipt-json';

/** Maximum automatic pitch-preserving speedup allowed by default (#2709: 5%). */
export const MAX_DEFAULT_AUTO_SPEEDUP_RATE = 1.05;

export interface IncrementalVoiceKeyInput {
  /** Logical speaker or narrator role key. */
  readonly roleKey: string;
  /** Spoken TTS text; takes precedence over displayText when provided. */
  readonly spokenText?: string;
  /** Subtitle display text fallback when spokenText is omitted. */
  readonly displayText?: string;
  /** Provider-specific voice identifier. */
  readonly voiceId: string;
  /** Optional acting / emotion style. */
  readonly style?: string;
  /** Synthesis-time speech rate (default 1.0). */
  readonly rate?: number;
  /** Synthesis-time pitch offset / factor (default 0 / 'default'). */
  readonly pitch?: string | number;
  /** Speech provider identifier (e.g. 'edge-tts', 'azure-tts'). */
  readonly provider: string;
  /** Provider API/model version tag. */
  readonly providerVersion?: string;
  /** Explicit authorization scope (tenant/account/policy fingerprint). */
  readonly authorizationScope: string;
  /** Output container/format (default 'mp3'). */
  readonly format?: string;
  /** Whether the line is delivered as inner-voice / thought. */
  readonly voiceContext?: 'thought';
}

/**
 * Resolves the canonical spoken text used for TTS synthesis & cache keying.
 * Separating `spokenText` from subtitle display `text` allows subtitle-only
 * typo/layout edits to reuse the exact existing audio asset (#2709).
 */
export function resolveSpokenText(input: {
  readonly spokenText?: string;
  readonly displayText?: string;
}): string {
  const candidate = (input.spokenText ?? input.displayText ?? '').trim();
  if (!candidate) {
    throw new Error('Incremental voice key requires non-empty spokenText or displayText.');
  }
  return candidate;
}

/**
 * Computes a deterministic SHA-256 cache key bound to text, performance style,
 * voice, synthesis parameters, provider/version, and authorization scope.
 * Never allows cross-authorization-scope or cross-provider reuse.
 */
export function buildIncrementalVoiceCacheKey(input: IncrementalVoiceKeyInput): string {
  const spokenText = resolveSpokenText(input);
  const normalizedRate =
    input.rate !== undefined && Number.isFinite(input.rate) ? Number(input.rate.toFixed(4)) : 1;
  const payload = {
    v: 1,
    authorizationScope: input.authorizationScope.trim(),
    provider: input.provider.trim().toLowerCase(),
    providerVersion: (input.providerVersion ?? 'default').trim(),
    roleKey: input.roleKey.trim(),
    voiceId: input.voiceId.trim(),
    style: (input.style ?? '').trim(),
    voiceContext: input.voiceContext ?? 'speech',
    rate: normalizedRate,
    pitch: input.pitch === undefined ? '' : String(input.pitch).trim(),
    format: (input.format ?? 'mp3').trim().toLowerCase(),
    spokenText,
  };
  return bytesToHex(sha256(stableReceiptJson(payload)));
}

export type AutoSpeedupProtectionReason =
  | 'thought-voice'
  | 'punchline'
  | 'locked-line'
  | 'manual-edited'
  | 'auto-speedup-disabled'
  | 'rate-stack-prohibited';

export interface AutoSpeedupPlanInput {
  /** Natural playable audio duration in milliseconds. */
  readonly naturalDurationMs: number;
  /** Target slot duration before borrowing slack, in milliseconds. */
  readonly slotBudgetMs: number;
  /** Legal borrowable tail/pause slack within the shot, in milliseconds (default 0). */
  readonly availableSlackMs?: number;
  /** Synthesis-time TTS rate if already adjusted away from 1.0. */
  readonly synthesisRate?: number;
  /** Existing post-playback rate on the clip if already adjusted away from 1.0. */
  readonly existingPlaybackRate?: number;
  /** Line is inner-voice / thought (`voiceContext === 'thought'`). */
  readonly isThought?: boolean;
  /** Line is a comedic punchline whose beat timing must be preserved. */
  readonly isPunchline?: boolean;
  /** Line or clip is locked against automatic timing changes. */
  readonly isLocked?: boolean;
  /** Line has manual timing/splice/performance edits that must be protected. */
  readonly isManualEdited?: boolean;
  /** User explicitly disabled automatic speedup on this line/clip. */
  readonly autoSpeedupDisabled?: boolean;
  /** Optional stricter ceiling (still capped at MAX_DEFAULT_AUTO_SPEEDUP_RATE unless manual override). */
  readonly maxAutoSpeedupRate?: number;
  /** Explicit user-initiated rate override (bypasses default 1.05 automatic cap). */
  readonly manualRateOverride?: number;
}

export type AutoSpeedupPlanResult =
  | {
      readonly kind: 'fits';
      readonly playbackRate: 1;
      readonly preservePitch: true;
      readonly usedSlackMs: 0;
      readonly effectiveDurationMs: number;
      readonly preservesOriginalAsset: true;
    }
  | {
      readonly kind: 'borrow-slack';
      readonly playbackRate: 1;
      readonly preservePitch: true;
      readonly usedSlackMs: number;
      readonly effectiveDurationMs: number;
      readonly preservesOriginalAsset: true;
    }
  | {
      readonly kind: 'auto-speedup';
      readonly playbackRate: number;
      readonly preservePitch: true;
      readonly usedSlackMs: number;
      readonly effectiveDurationMs: number;
      readonly preservesOriginalAsset: true;
    }
  | {
      readonly kind: 'manual-override';
      readonly playbackRate: number;
      readonly preservePitch: true;
      readonly usedSlackMs: number;
      readonly effectiveDurationMs: number;
      readonly preservesOriginalAsset: true;
    }
  | {
      readonly kind: 'protected';
      readonly reason: AutoSpeedupProtectionReason;
      readonly playbackRate: 1;
      readonly preservePitch: true;
      readonly usedSlackMs: number;
      readonly shortfallMs: number;
      readonly preservesOriginalAsset: true;
    }
  | {
      readonly kind: 'exceeds-cap';
      readonly playbackRate: 1;
      readonly preservePitch: true;
      readonly usedSlackMs: number;
      readonly requiredRate: number;
      readonly maxAllowedRate: number;
      readonly shortfallMs: number;
      readonly preservesOriginalAsset: true;
    };

/**
 * Plans non-destructive audio duration fitting for a dialogue line (#2709):
 * 1. Fits naturally -> rate 1.0.
 * 2. Consumes legal borrowable slack first -> rate 1.0.
 * 3. Protects thought/punchline/locked/manual/disabled lines and refuses
 *    automatic stacking of synthesis rate x post rate.
 * 4. Applies pitch-preserving speedup capped at <= 5% (1.05x) while keeping
 *    the original audio asset intact and reversible.
 * 5. Never silently exceeds 5% or truncates audio; surfaces `exceeds-cap`.
 */
export function planAutoSpeedupForLine(input: AutoSpeedupPlanInput): AutoSpeedupPlanResult {
  const naturalDurationMs = Math.max(0, Math.round(input.naturalDurationMs));
  const slotBudgetMs = Math.max(1, Math.round(input.slotBudgetMs));
  const availableSlackMs = Math.max(0, Math.round(input.availableSlackMs ?? 0));

  if (input.manualRateOverride !== undefined) {
    if (!Number.isFinite(input.manualRateOverride) || input.manualRateOverride < 0.25 || input.manualRateOverride > 4) {
      throw new Error('manualRateOverride must be a finite number in [0.25, 4].');
    }
    const rate = Math.round(input.manualRateOverride * 10_000) / 10_000;
    const effectiveDurationMs = Math.round(naturalDurationMs / rate);
    const usedSlackMs = Math.min(availableSlackMs, Math.max(0, effectiveDurationMs - slotBudgetMs));
    return {
      kind: 'manual-override',
      playbackRate: rate,
      preservePitch: true,
      usedSlackMs,
      effectiveDurationMs,
      preservesOriginalAsset: true,
    };
  }

  if (naturalDurationMs <= slotBudgetMs) {
    return {
      kind: 'fits',
      playbackRate: 1,
      preservePitch: true,
      usedSlackMs: 0,
      effectiveDurationMs: naturalDurationMs,
      preservesOriginalAsset: true,
    };
  }

  const totalBudgetMs = slotBudgetMs + availableSlackMs;
  if (naturalDurationMs <= totalBudgetMs) {
    return {
      kind: 'borrow-slack',
      playbackRate: 1,
      preservePitch: true,
      usedSlackMs: naturalDurationMs - slotBudgetMs,
      effectiveDurationMs: naturalDurationMs,
      preservesOriginalAsset: true,
    };
  }

  const shortfallMs = naturalDurationMs - totalBudgetMs;

  if (input.isThought) {
    return {
      kind: 'protected',
      reason: 'thought-voice',
      playbackRate: 1,
      preservePitch: true,
      usedSlackMs: availableSlackMs,
      shortfallMs,
      preservesOriginalAsset: true,
    };
  }
  if (input.isPunchline) {
    return {
      kind: 'protected',
      reason: 'punchline',
      playbackRate: 1,
      preservePitch: true,
      usedSlackMs: availableSlackMs,
      shortfallMs,
      preservesOriginalAsset: true,
    };
  }
  if (input.isLocked) {
    return {
      kind: 'protected',
      reason: 'locked-line',
      playbackRate: 1,
      preservePitch: true,
      usedSlackMs: availableSlackMs,
      shortfallMs,
      preservesOriginalAsset: true,
    };
  }
  if (input.isManualEdited) {
    return {
      kind: 'protected',
      reason: 'manual-edited',
      playbackRate: 1,
      preservePitch: true,
      usedSlackMs: availableSlackMs,
      shortfallMs,
      preservesOriginalAsset: true,
    };
  }
  if (input.autoSpeedupDisabled) {
    return {
      kind: 'protected',
      reason: 'auto-speedup-disabled',
      playbackRate: 1,
      preservePitch: true,
      usedSlackMs: availableSlackMs,
      shortfallMs,
      preservesOriginalAsset: true,
    };
  }

  const hasSynthesisRateShift =
    input.synthesisRate !== undefined &&
    Number.isFinite(input.synthesisRate) &&
    Math.abs(input.synthesisRate - 1) > 1e-4;
  const hasExistingPostRateShift =
    input.existingPlaybackRate !== undefined &&
    Number.isFinite(input.existingPlaybackRate) &&
    Math.abs(input.existingPlaybackRate - 1) > 1e-4;
  if (hasSynthesisRateShift || hasExistingPostRateShift) {
    return {
      kind: 'protected',
      reason: 'rate-stack-prohibited',
      playbackRate: 1,
      preservePitch: true,
      usedSlackMs: availableSlackMs,
      shortfallMs,
      preservesOriginalAsset: true,
    };
  }

  const maxAllowedRate =
    input.maxAutoSpeedupRate !== undefined && Number.isFinite(input.maxAutoSpeedupRate)
      ? Math.max(1, Math.min(input.maxAutoSpeedupRate, MAX_DEFAULT_AUTO_SPEEDUP_RATE))
      : MAX_DEFAULT_AUTO_SPEEDUP_RATE;

  const requiredRate = naturalDurationMs / totalBudgetMs;
  if (requiredRate <= maxAllowedRate + 1e-9) {
    const playbackRate = Math.min(
      maxAllowedRate,
      Math.max(1, Math.ceil(requiredRate * 10_000) / 10_000),
    );
    return {
      kind: 'auto-speedup',
      playbackRate,
      preservePitch: true,
      usedSlackMs: availableSlackMs,
      effectiveDurationMs: Math.round(naturalDurationMs / playbackRate),
      preservesOriginalAsset: true,
    };
  }

  return {
    kind: 'exceeds-cap',
    playbackRate: 1,
    preservePitch: true,
    usedSlackMs: availableSlackMs,
    requiredRate: Math.round(requiredRate * 10_000) / 10_000,
    maxAllowedRate,
    shortfallMs: Math.ceil(naturalDurationMs - totalBudgetMs * maxAllowedRate),
    preservesOriginalAsset: true,
  };
}
