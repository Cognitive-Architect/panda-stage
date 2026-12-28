import { z } from 'zod';

export const NativeGraphicBooleanOperationSchema = z.enum(['union', 'difference', 'intersect', 'exclude']);
export type NativeGraphicBooleanOperation = z.infer<typeof NativeGraphicBooleanOperationSchema>;
