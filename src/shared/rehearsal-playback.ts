import { z } from 'zod';
import { ExportObservationRegionSchema, MAX_OBSERVATION_SAMPLES, MAX_PROJECT_REHEARSAL_FRAMES } from './desktop-frame-observation';

/** A one-way delivery for the one generated comparison page, never a file lookup. */
const RehearsalPlaybackTailSchema = z.strictObject({
  afterFrame: z.int().nonnegative(),
  more: z.literal(true).optional(),
  progressiveAudio: z.literal(true).optional(),
  lanes: z.array(z.strictObject({
    frames: z.array(z.strictObject({
      frameIndex: z.int().nonnegative(),
      src: z.string().min(1),
      region: ExportObservationRegionSchema.nullable(),
    })).min(1).max(MAX_PROJECT_REHEARSAL_FRAMES - MAX_OBSERVATION_SAMPLES),
    audioSrc: z.string().min(1).nullable(),
    audioError: z.string().optional(),
  })).min(1).max(5),
});

export type RehearsalPlaybackTail = z.infer<typeof RehearsalPlaybackTailSchema>;

export function parseRehearsalPlaybackTail(input: unknown): RehearsalPlaybackTail | null {
  const parsed = RehearsalPlaybackTailSchema.safeParse(input);
  return parsed.success ? parsed.data : null;
}

export type RehearsalPlaybackSource = ((publishIntermediate?: (tail: RehearsalPlaybackTail) => void, signal?: AbortSignal) =>
  Promise<RehearsalPlaybackTail | null>) & {
  /** Main-owned exact frozen observation identity, never a caller-provided URL. */
  viewerKey?: string;
  /** Revalidate the full applicable artifact set before reusing a warm viewer. */
  isCurrent?: () => boolean;
  /** Verify the original audio sources on explicit open/replay, before presenting current sound. */
  verifyAudioSources?: () => Promise<boolean>;
  /** Bounded lifetime check while the native window remains open. */
  isLive?: () => boolean;
};
export type RehearsalPlaybackControl = 'replay' | 'pause' | 'invalidate';
