export const ANIMATION_MAX_FRAMES = 256;

// #1223 separates the selectable frame count from the existing resource budgets.
export const FLA_FRAME_SEQUENCE_LIMITS = {
  MAX_SEQUENCE_FRAMES: ANIMATION_MAX_FRAMES,
  MAX_FRAME_WIDTH: 4_096,
  MAX_FRAME_HEIGHT: 4_096,
  MAX_FRAME_PIXELS: 16_777_216,
  MAX_SEQUENCE_TOTAL_PIXELS: 402_653_184,
  MAX_SEQUENCE_ENCODED_BYTES: 1_610_612_736,
  perFrameTimeoutMs: 30_000,
  sequenceTimeoutMs: 720_000,
  maxActualRasterConcurrency: 1,
} as const;
