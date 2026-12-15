import { z } from 'zod';

export const MAX_OBSERVATION_SAMPLES = 12;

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
