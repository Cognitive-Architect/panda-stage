/** Maximum consecutive autonomous repair rounds for the same QA issue (#2711). */
export const MAX_AUTONOMOUS_REPAIR_ROUNDS = 2;

export type AutonomousRepairBlockReason =
  | 'not-authorized'
  | 'ambiguous-fix'
  | 'no-deterministic-fix'
  | 'locked-target'
  | 'manual-edited'
  | 'finalized-shot'
  | 'creative-exception-active'
  | 'round-limit-reached';

export interface AutonomousRepairEligibilityInput {
  readonly issueId: string;
  /** Explicit authorization from the director / automation policy for autonomous repair. */
  readonly authorized: boolean;
  /** Number of candidate fixes; must be strictly 1 (unique deterministic fix) to proceed autonomously. */
  readonly candidateFixCount: number;
  /** Target layer/dialogue/clip is locked. */
  readonly isLocked?: boolean;
  /** Target has manual edits that must not be overwritten autonomously. */
  readonly isManualEdited?: boolean;
  /** Shot is finalized / approved. */
  readonly isFinalized?: boolean;
  /** Issue is already covered by an active director creative exception. */
  readonly hasActiveCreativeException?: boolean;
  /** Consecutive autonomous repair rounds already executed for this exact issue. */
  readonly consecutiveRoundsUsed: number;
}

export type AutonomousRepairDecision =
  | {
      readonly allowed: true;
      readonly nextRound: number;
      readonly remainingRoundsAfter: number;
    }
  | {
      readonly allowed: false;
      readonly reason: AutonomousRepairBlockReason;
      readonly maxRounds: number;
      readonly roundsUsed: number;
    };

/**
 * Enforces the #2711 autonomous repair policy:
 * Autonomous repair is allowed ONLY when:
 * 1. Explicitly authorized,
 * 2. There is a single unique deterministic fix (`candidateFixCount === 1`),
 * 3. No protection conflicts (locked, manual-edited, finalized, or active creative exception),
 * 4. Same issue has been autonomously repaired fewer than `MAX_AUTONOMOUS_REPAIR_ROUNDS` (2) consecutive times.
 */
export function evaluateAutonomousRepairEligibility(
  input: AutonomousRepairEligibilityInput,
): AutonomousRepairDecision {
  const used =
    Number.isSafeInteger(input.consecutiveRoundsUsed) && input.consecutiveRoundsUsed >= 0
      ? input.consecutiveRoundsUsed
      : MAX_AUTONOMOUS_REPAIR_ROUNDS;

  if (!input.authorized) {
    return { allowed: false, reason: 'not-authorized', maxRounds: MAX_AUTONOMOUS_REPAIR_ROUNDS, roundsUsed: used };
  }
  if (input.isLocked) {
    return { allowed: false, reason: 'locked-target', maxRounds: MAX_AUTONOMOUS_REPAIR_ROUNDS, roundsUsed: used };
  }
  if (input.isManualEdited) {
    return { allowed: false, reason: 'manual-edited', maxRounds: MAX_AUTONOMOUS_REPAIR_ROUNDS, roundsUsed: used };
  }
  if (input.isFinalized) {
    return { allowed: false, reason: 'finalized-shot', maxRounds: MAX_AUTONOMOUS_REPAIR_ROUNDS, roundsUsed: used };
  }
  if (input.hasActiveCreativeException) {
    return { allowed: false, reason: 'creative-exception-active', maxRounds: MAX_AUTONOMOUS_REPAIR_ROUNDS, roundsUsed: used };
  }
  if (!Number.isSafeInteger(input.candidateFixCount) || input.candidateFixCount <= 0) {
    return { allowed: false, reason: 'no-deterministic-fix', maxRounds: MAX_AUTONOMOUS_REPAIR_ROUNDS, roundsUsed: used };
  }
  if (input.candidateFixCount > 1) {
    return { allowed: false, reason: 'ambiguous-fix', maxRounds: MAX_AUTONOMOUS_REPAIR_ROUNDS, roundsUsed: used };
  }
  if (used >= MAX_AUTONOMOUS_REPAIR_ROUNDS) {
    return { allowed: false, reason: 'round-limit-reached', maxRounds: MAX_AUTONOMOUS_REPAIR_ROUNDS, roundsUsed: used };
  }

  const nextRound = used + 1;
  return {
    allowed: true,
    nextRound,
    remainingRoundsAfter: MAX_AUTONOMOUS_REPAIR_ROUNDS - nextRound,
  };
}
