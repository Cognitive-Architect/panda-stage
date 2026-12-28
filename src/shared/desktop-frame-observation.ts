import { z } from 'zod';

export const DEFAULT_OBSERVATION_OUTPUT_SIZE = { width: 640, height: 360 } as const;
export const MAX_OBSERVATION_SAMPLES = 12;
export const MAX_OBSERVATION_SEQUENCE_FRAMES = 120;
export const MAX_SILHOUETTE_WINDOW_FRAMES = 16;
export const MAX_PROJECT_REHEARSAL_FRAMES = 120;
export const MAX_OBSERVATION_FRAME_CHUNK_BYTES = 48 * 1024;

export const ExportObservationRegionSchema = z.strictObject({
  x: z.number().int().min(0).max(8190),
  y: z.number().int().min(0).max(8190),
  width: z.number().int().min(2).max(8192),
  height: z.number().int().min(2).max(8192),
});
export type ExportObservationRegion = z.infer<typeof ExportObservationRegionSchema>;

/** Coordinates are physical output pixels after the normal camera and output fit. */
export function observationRegionFits(region: ExportObservationRegion, width: number, height: number): boolean {
  return region.x + region.width <= width && region.y + region.height <= height;
}


const ObservationPixels = z.number().int().min(2).max(8192);
const ObservationTime = z.number().int().nonnegative();
// The longer sequence belongs only to live PNG observations. Rehearsal,
// geometry and silhouette commands keep their existing per-request limits.
export const ObservationSequenceSchema = z.strictObject({
  kind: z.literal('sequence'), startFrame: ObservationTime,
  count: z.number().int().min(1).max(MAX_OBSERVATION_SEQUENCE_FRAMES),
  step: z.number().int().min(1).optional(),
});
export const ObservationSamplesSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('milestones'), limit: z.number().int().min(2).max(MAX_OBSERVATION_SAMPLES).optional() }),
  z.strictObject({ kind: z.literal('times'), timesMs: z.array(ObservationTime).min(1).max(MAX_OBSERVATION_SAMPLES) }),
  z.strictObject({ kind: z.literal('frames'), frameIndexes: z.array(ObservationTime).min(1).max(MAX_OBSERVATION_SAMPLES) }),
  // Bounded native geometry only; intentionally omitted frames stay unknown.
  z.strictObject({ kind: z.literal('reach-window'), startFrame: ObservationTime, endFrame: ObservationTime,
    omitFrames: z.array(ObservationTime).max(23).optional() }).refine(({ startFrame, endFrame, omitFrames = [] }) =>
      endFrame >= startFrame && endFrame - startFrame < 24 && new Set(omitFrames).size === omitFrames.length &&
      omitFrames.length < endFrame - startFrame + 1 && omitFrames.every(frame => frame >= startFrame && frame <= endFrame),
    'Select up to 24 native frames and at least one measured frame.'),
  ObservationSequenceSchema.extend({ count: z.number().int().min(1).max(MAX_OBSERVATION_SAMPLES) }),
]);
// A silhouette-only native window avoids silently widening regular PNG or
// rehearsal sample budgets. The entire requested window stays in the receipt.
export const ObservationSilhouetteWindowSchema = z.strictObject({
  kind: z.literal('silhouette-window'), startFrame: ObservationTime, endFrame: ObservationTime,
}).refine(({ startFrame, endFrame }) =>
  endFrame >= startFrame && endFrame - startFrame < MAX_SILHOUETTE_WINDOW_FRAMES,
'Select one to sixteen consecutive native silhouette frames.');
const ProbeCoordinate = z.number().min(-100_000).max(100_000);
const ProbeTarget = { layerId: z.uuid(), boneId: z.uuid().optional() };
export const ObservationReachProbeSchema = z.strictObject({
  tip: z.strictObject({ ...ProbeTarget, x: ProbeCoordinate, y: ProbeCoordinate }),
  torsoBox: z.strictObject({ ...ProbeTarget, x: ProbeCoordinate, y: ProbeCoordinate,
    width: z.number().positive().max(100_000), height: z.number().positive().max(100_000) }),
});
export type ObservationReachProbe = z.infer<typeof ObservationReachProbeSchema>;

const fraction = z.number().min(0).max(1).nullable();
export const FocusVisibilitySchema = z.strictObject({
  targetAlpha: z.int().nonnegative(), maskLossFraction: fraction, foregroundLossFraction: fraction, visibleFraction: fraction,
});
export type FocusVisibility = z.infer<typeof FocusVisibilitySchema>;

/** The full layer and a fixed screen box have different denominators. A
 * temporarily empty box is not a zero-occlusion sample. */
export function peakFocusForeground(
  samples: readonly { shotTimeMs: number; status: string; focusVisibility?: FocusVisibility }[],
  ignoredTimes?: ReadonlySet<number>,
) {
  let peak: { shotTimeMs: number; foregroundLossFraction: number } | null = null;
  for (const { shotTimeMs, status, focusVisibility } of samples) {
    if (status !== 'measured' || ignoredTimes?.has(shotTimeMs) || !focusVisibility?.targetAlpha) continue;
    const { foregroundLossFraction } = focusVisibility;
    if (foregroundLossFraction != null && (!peak || foregroundLossFraction > peak.foregroundLossFraction ||
        (foregroundLossFraction === peak.foregroundLossFraction && shotTimeMs < peak.shotTimeMs))) {
      peak = { shotTimeMs, foregroundLossFraction };
    }
  }
  return peak;
}

export const ObservationSilhouetteProbeSchema = z.strictObject({ tipLayerId: z.uuid(), torsoLayerId: z.uuid().optional(), includeProtrusion: z.literal(true).optional(),
  includeVisibilityBreakdown: z.literal(true).optional(), focusRegion: ExportObservationRegionSchema.optional(),
  tipPartId: z.string().min(1).max(160).optional(), torsoPartIds: z.array(z.string().min(1).max(160)).min(1).max(32).optional() })
  .refine(probe => !probe.focusRegion || (probe.includeVisibilityBreakdown && !probe.tipPartId && !probe.torsoPartIds),
    'A focus region requires whole-layer visibility.')
  .refine(probe => probe.tipPartId || probe.torsoPartIds
    ? probe.tipLayerId === probe.torsoLayerId && !!probe.tipPartId && !!probe.torsoPartIds &&
      !probe.torsoPartIds.includes(probe.tipPartId) && new Set(probe.torsoPartIds).size === probe.torsoPartIds.length &&
      probe.includeProtrusion === true
    : probe.torsoLayerId ? probe.tipLayerId !== probe.torsoLayerId : probe.includeVisibilityBreakdown && !probe.includeProtrusion,
  'Choose a visibility target, distinct layers for protrusion, or disjoint Parts of one Character instance.');
export type ObservationSilhouetteProbe = z.infer<typeof ObservationSilhouetteProbeSchema>;

export const ObservationOutputSchema = z.strictObject({
  width: ObservationPixels, height: ObservationPixels, fit: z.enum(['fit', 'crop']).optional(), transparent: z.boolean().optional(),
}).refine(({ width, height }) => width * height <= 32 * 1024 * 1024, 'Observation output exceeds the pixel budget.');

export type ReachFrameWindow = Extract<z.infer<typeof ObservationSamplesSchema>, { kind: 'reach-window' }>;
