export const PROJECT_SCHEMA_VERSION = 65 as const;
export const READABLE_PROJECT_SCHEMA_VERSIONS = [48, 49, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, PROJECT_SCHEMA_VERSION] as const;

/** Positive playback-rate bounds for a character-action source-time window (#1492). */
export const CHARACTER_ACTION_SOURCE_MIN_RATE = 0.05 as const;
export const CHARACTER_ACTION_SOURCE_MAX_RATE = 8 as const;

export const LAYER_DEPTH_MIN = -500;
export const LAYER_DEPTH_MAX = 10_000;
export const PROJECT_WIDTH = 1920 as const;
export const PROJECT_HEIGHT = 1080 as const;
export const PROJECT_FPS = 24 as const;
export const LAYER_ANCHOR = 'center' as const;
export const LAYER_MIN_SCALE = 0.05 as const;
export const LAYER_MAX_SCALE = 20 as const;
export const CHARACTER_PART_MIN_SCALE = LAYER_MIN_SCALE;
export const CHARACTER_PART_MAX_SCALE = LAYER_MAX_SCALE;
export const SHOT_MIN_DURATION_MS = 500 as const;
