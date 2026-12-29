import { z } from 'zod';

const ratio = z.number().min(0).max(1);
export const VideoPictureSchema = z.strictObject({
  crop: z.strictObject({ left: ratio, top: ratio, right: ratio, bottom: ratio })
    .refine(r => r.left < r.right && r.top < r.bottom).optional(),
  removeGreen: z.literal(true).optional(),
});
export type VideoPicture = z.infer<typeof VideoPictureSchema>;

/** Shared by the preview and original-size extraction. The input is never modified. */
export function readVideoPicture(input: { width: number; height: number; data: Uint8Array | Uint8ClampedArray },
  { crop, removeGreen }: VideoPicture) {
  const x = Math.floor((crop?.left ?? 0) * input.width);
  const y = Math.floor((crop?.top ?? 0) * input.height);
  const width = Math.ceil((crop?.right ?? 1) * input.width) - x;
  const height = Math.ceil((crop?.bottom ?? 1) * input.height) - y;
  const data = new Uint8Array(4 * width * height);
  for (let row = 0; row < height; row++) {
    const start = ((row + y) * input.width + x) * 4;
    data.set(input.data.subarray(start, start + width * 4), row * width * 4);
  }
  if (removeGreen) for (let i = 0; i < data.length; i += 4) {
    const g = data[i + 1]!;
    const excess = g - Math.max(data[i]!, data[i + 2]!);
    if (g >= 96 && excess > 32)
      data[i + 3] = Math.round(data[i + 3]! * Math.max(0, (80 - excess) / 48));
  }
  return { data, width, height };
}
