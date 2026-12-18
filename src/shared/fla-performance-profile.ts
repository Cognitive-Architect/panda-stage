export type FlaProfileValue = string | number | boolean | null;

export interface FlaProfileEvent {
  readonly stage: string;
  readonly durationMs: number;
  readonly details?: Readonly<Record<string, FlaProfileValue>>;
}

type FlaProfileSink = (event: FlaProfileEvent) => void;

function getFlaProfileSink(): FlaProfileSink | undefined {
  return (
    globalThis as typeof globalThis & {
      __pandaStageIssue762ProfileSink?: FlaProfileSink;
    }
  ).__pandaStageIssue762ProfileSink;
}

/** Starts an opt-in profiling interval; returns null when profiling is disabled. */
export function startFlaProfile(): number | null {
  return getFlaProfileSink() ? performance.now() : null;
}

/** Emits a bounded timing record without letting diagnostics affect production work. */
export function finishFlaProfile(
  stage: string,
  startedAt: number | null,
  details?: Readonly<Record<string, FlaProfileValue>>,
): void {
  if (startedAt === null) return;
  recordFlaProfileDuration(stage, performance.now() - startedAt, details);
}

export function recordFlaProfileDuration(
  stage: string,
  durationMs: number,
  details?: Readonly<Record<string, FlaProfileValue>>,
): void {
  if (!Number.isFinite(durationMs) || durationMs < 0) return;
  const sink = getFlaProfileSink();
  if (!sink) return;
  try {
    sink({
      stage,
      durationMs,
      ...(details ? { details } : {}),
    });
  } catch {
    // Profiling is best-effort and must not change FLA processing behavior.
  }
}
