import { z } from 'zod';

const label = z.string().trim().min(1).max(120);
const coordinate = z.int().positive().max(40_000_000);
export const MuseReadingLocationSchema = z.strictObject({
  volume: label.optional(), chapter: label, scene: label.optional(),
  start: coordinate, end: coordinate,
}).refine(row => row.start <= row.end && row.end - row.start < 5000, 'A reading segment must contain at most 5000 positions.');
const segmentBase = { at: MuseReadingLocationSchema, authorized: z.literal(true) };
export const MuseReadingSegmentSchema = z.discriminatedUnion('retain', [
  z.strictObject({ ...segmentBase, retain: z.literal('excerpt'), text: z.string().min(1).max(5000) }),
  z.strictObject({ ...segmentBase, retain: z.literal('citation'), citation: z.string().trim().min(1).max(500) }),
]).refine(row => row.retain !== 'excerpt' || Array.from(row.text).length === row.at.end - row.at.start + 1,
  'Text length must match the exact reading segment positions (Unicode code points).')
  .refine(row => !/[\uD800-\uDFFF]/u.test(row.retain === 'excerpt' ? row.text : row.citation),
    'A segment must not split a Unicode character.');
export const MuseReadingActionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('list'), offset: z.int().nonnegative().max(8192).default(0), limit: z.int().min(1).max(32).default(16),
    search: label.optional() }),
  z.strictObject({ kind: z.literal('append'), expectedRevision: z.int().nonnegative(), title: label, segment: MuseReadingSegmentSchema }),
  z.strictObject({ kind: z.literal('select'), keys: z.array(z.string().regex(/^segment-[0-9]+$/u)).min(1).max(24)
    .refine(keys => new Set(keys).size === keys.length, 'Select each segment once.') }),
]);
export type MuseReadingAction = z.infer<typeof MuseReadingActionSchema>;
export type MuseReadingScope = { root: string; projectId: string; workId: string; version: string };
