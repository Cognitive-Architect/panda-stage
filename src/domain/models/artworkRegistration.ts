import { z } from 'zod';

const pixel = z.strictObject({ x: z.number().finite().nonnegative(), y: z.number().finite().nonnegative() });
/** Corresponding image pixels: the first is a grip, the second fixes direction and scale. */
export const ArtworkCalibrationSchema = z.strictObject({
  original: z.tuple([pixel, pixel]),
  replacement: z.tuple([pixel, pixel]),
});
export type ArtworkCalibration = z.infer<typeof ArtworkCalibrationSchema>;

/** Pixel-to-layer-local similarity. The physical layer origin and authored marks do not move. */
export const ArtworkRegistrationSchema = z.strictObject({
  scale: z.number().finite().min(0.0001).max(10000), rotationDeg: z.number().finite(),
  x: z.number().finite(), y: z.number().finite(),
});
export type ArtworkRegistration = z.infer<typeof ArtworkRegistrationSchema>;
