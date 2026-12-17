import { PROJECT_FPS } from './constants';
import {
  UniversalMotionAssetSchema,
  type UniversalMotionAsset,
  type UniversalMotionChannel,
  type UniversalMotionReferenceBone,
} from './models/universalMotion';
import type { z } from 'zod';
import type { CharacterSemanticSlot } from './character-semantic-slots';
import type { TransformAnimationPropertySchema } from './models/animationKeys';
type TransformAnimationProperty = z.infer<typeof TransformAnimationPropertySchema>;

/**
 * V5.04 (Q87–Q88): Built-in Starter Universal Motion Library.
 *
 * 10 genuine, smooth, multi-keyframe semantic bone motions authored on a
 * standard humanoid reference skeleton. Each motion is completely independent
 * of any character definition and retargets cleanly onto standard, chibi,
 * tall/short, missing-limb, or extra-bone characters.
 */

const STANDARD_REFERENCE_SKELETON: readonly UniversalMotionReferenceBone[] = [
  { slot: 'hips', parentSlot: null, restLocal: { x: 0, y: 20, rotationDeg: -90 }, length: 48 },
  { slot: 'torso', parentSlot: 'hips', restLocal: { x: 48, y: 0, rotationDeg: 0 }, length: 76 },
  { slot: 'neck', parentSlot: 'torso', restLocal: { x: 76, y: 0, rotationDeg: 0 }, length: 20 },
  { slot: 'head', parentSlot: 'neck', restLocal: { x: 20, y: 0, rotationDeg: 0 }, length: 64 },
  { slot: 'upperArm.L', parentSlot: 'torso', restLocal: { x: 66, y: 34, rotationDeg: 170 }, length: 62 },
  { slot: 'lowerArm.L', parentSlot: 'upperArm.L', restLocal: { x: 62, y: 0, rotationDeg: 8 }, length: 56 },
  { slot: 'hand.L', parentSlot: 'lowerArm.L', restLocal: { x: 56, y: 0, rotationDeg: 0 }, length: 26 },
  { slot: 'upperArm.R', parentSlot: 'torso', restLocal: { x: 66, y: -34, rotationDeg: -170 }, length: 62 },
  { slot: 'lowerArm.R', parentSlot: 'upperArm.R', restLocal: { x: 62, y: 0, rotationDeg: -8 }, length: 56 },
  { slot: 'hand.R', parentSlot: 'lowerArm.R', restLocal: { x: 56, y: 0, rotationDeg: 0 }, length: 26 },
  { slot: 'upperLeg.L', parentSlot: 'hips', restLocal: { x: -4, y: 18, rotationDeg: 180 }, length: 78 },
  { slot: 'lowerLeg.L', parentSlot: 'upperLeg.L', restLocal: { x: 78, y: 0, rotationDeg: 0 }, length: 74 },
  { slot: 'foot.L', parentSlot: 'lowerLeg.L', restLocal: { x: 74, y: 0, rotationDeg: -80 }, length: 32 },
  { slot: 'upperLeg.R', parentSlot: 'hips', restLocal: { x: -4, y: -18, rotationDeg: 180 }, length: 78 },
  { slot: 'lowerLeg.R', parentSlot: 'upperLeg.R', restLocal: { x: 78, y: 0, rotationDeg: 0 }, length: 74 },
  { slot: 'foot.R', parentSlot: 'lowerLeg.R', restLocal: { x: 74, y: 0, rotationDeg: 80 }, length: 32 },
];

function ch(
  slot: CharacterSemanticSlot,
  property: TransformAnimationProperty,
  keyframes: readonly (readonly [number, number, ('linear' | 'ease-in-out')?])[],
): UniversalMotionChannel {
  return {
    slot,
    property,
    keys: keyframes.map(([timeMs, value, ease]) => ({
      timeMs,
      value,
      interpolationToNext: ease ?? 'ease-in-out',
    })),
  };
}

export const BUILTIN_UNIVERSAL_MOTIONS: readonly UniversalMotionAsset[] = [
  // 1. Idle (站立)
  UniversalMotionAssetSchema.parse({
    id: '00000000-0000-4000-8000-00000000a001',
    name: '站立呼吸 (Idle)',
    category: 'idle',
    durationMs: 2000,
    fps: PROJECT_FPS,
    referenceSkeleton: STANDARD_REFERENCE_SKELETON,
    rootMotion: { hasTranslation: false, defaultMode: 'in-place' },
    builtInKey: 'builtin:idle',
    channels: [
      ch('hips', 'transform.offsetY', [[0, 0], [1000, 4], [2000, 0]]),
      ch('torso', 'transform.rotationDeg', [[0, 0], [1000, 2.5], [2000, 0]]),
      ch('head', 'transform.rotationDeg', [[0, -1], [1000, 2], [2000, -1]]),
      ch('upperArm.L', 'transform.rotationDeg', [[0, 4], [1000, -3], [2000, 4]]),
      ch('upperArm.R', 'transform.rotationDeg', [[0, -4], [1000, 3], [2000, -4]]),
      ch('lowerArm.L', 'transform.rotationDeg', [[0, -6], [1000, -10], [2000, -6]]),
      ch('lowerArm.R', 'transform.rotationDeg', [[0, 6], [1000, 10], [2000, 6]]),
    ],
  }),

  // 2. Walk (走路)
  UniversalMotionAssetSchema.parse({
    id: '00000000-0000-4000-8000-00000000a002',
    name: '走路循环 (Walk)',
    category: 'walk',
    durationMs: 1000,
    fps: PROJECT_FPS,
    referenceSkeleton: STANDARD_REFERENCE_SKELETON,
    rootMotion: { hasTranslation: true, defaultMode: 'preserve' },
    builtInKey: 'builtin:walk',
    channels: [
      ch('hips', 'transform.offsetX', [[0, 0, 'linear'], [500, 75, 'linear'], [1000, 150, 'linear']]),
      ch('hips', 'transform.offsetY', [[0, 4], [250, -6], [500, 4], [750, -6], [1000, 4]]),
      ch('torso', 'transform.rotationDeg', [[0, 4], [250, 2], [500, 4], [750, 2], [1000, 4]]),
      ch('head', 'transform.rotationDeg', [[0, -3], [500, -2], [1000, -3]]),
      ch('upperLeg.L', 'transform.rotationDeg', [[0, -28], [250, 0], [500, 26], [750, 4], [1000, -28]]),
      ch('lowerLeg.L', 'transform.rotationDeg', [[0, 8], [250, 34], [500, 10], [750, 42], [1000, 8]]),
      ch('foot.L', 'transform.rotationDeg', [[0, -8], [250, 6], [500, 12], [750, -6], [1000, -8]]),
      ch('upperLeg.R', 'transform.rotationDeg', [[0, 26], [250, 4], [500, -28], [750, 0], [1000, 26]]),
      ch('lowerLeg.R', 'transform.rotationDeg', [[0, 10], [250, 42], [500, 8], [750, 34], [1000, 10]]),
      ch('foot.R', 'transform.rotationDeg', [[0, 12], [250, -6], [500, -8], [750, 6], [1000, 12]]),
      ch('upperArm.L', 'transform.rotationDeg', [[0, 24], [500, -22], [1000, 24]]),
      ch('lowerArm.L', 'transform.rotationDeg', [[0, -14], [500, -24], [1000, -14]]),
      ch('upperArm.R', 'transform.rotationDeg', [[0, -22], [500, 24], [1000, -22]]),
      ch('lowerArm.R', 'transform.rotationDeg', [[0, -24], [500, -14], [1000, -24]]),
    ],
  }),

  // 3. Run (跑步)
  UniversalMotionAssetSchema.parse({
    id: '00000000-0000-4000-8000-00000000a003',
    name: '跑步循环 (Run)',
    category: 'run',
    durationMs: 667,
    fps: PROJECT_FPS,
    referenceSkeleton: STANDARD_REFERENCE_SKELETON,
    rootMotion: { hasTranslation: true, defaultMode: 'preserve' },
    builtInKey: 'builtin:run',
    channels: [
      ch('hips', 'transform.offsetX', [[0, 0, 'linear'], [333, 130, 'linear'], [667, 260, 'linear']]),
      ch('hips', 'transform.offsetY', [[0, 8], [167, -14], [333, 8], [500, -14], [667, 8]]),
      ch('torso', 'transform.rotationDeg', [[0, 14], [333, 18], [667, 14]]),
      ch('head', 'transform.rotationDeg', [[0, -10], [333, -12], [667, -10]]),
      ch('upperLeg.L', 'transform.rotationDeg', [[0, -48], [167, 10], [333, 46], [500, -8], [667, -48]]),
      ch('lowerLeg.L', 'transform.rotationDeg', [[0, 22], [167, 68], [333, 28], [500, 74], [667, 22]]),
      ch('upperLeg.R', 'transform.rotationDeg', [[0, 46], [167, -8], [333, -48], [500, 10], [667, 46]]),
      ch('lowerLeg.R', 'transform.rotationDeg', [[0, 28], [167, 74], [333, 22], [500, 68], [667, 28]]),
      ch('upperArm.L', 'transform.rotationDeg', [[0, 46], [333, -48], [667, 46]]),
      ch('lowerArm.L', 'transform.rotationDeg', [[0, -58], [333, -72], [667, -58]]),
      ch('upperArm.R', 'transform.rotationDeg', [[0, -48], [333, 46], [667, -48]]),
      ch('lowerArm.R', 'transform.rotationDeg', [[0, -72], [333, -58], [667, -72]]),
    ],
  }),

  // 4. Wave (挥手)
  UniversalMotionAssetSchema.parse({
    id: '00000000-0000-4000-8000-00000000a004',
    name: '挥手打招呼 (Wave)',
    category: 'wave',
    durationMs: 1250,
    fps: PROJECT_FPS,
    referenceSkeleton: STANDARD_REFERENCE_SKELETON,
    rootMotion: { hasTranslation: false, defaultMode: 'in-place' },
    builtInKey: 'builtin:wave',
    channels: [
      ch('torso', 'transform.rotationDeg', [[0, 0], [333, -5], [917, -4], [1250, 0]]),
      ch('head', 'transform.rotationDeg', [[0, 0], [333, 6], [750, 4], [1250, 0]]),
      ch('upperArm.L', 'transform.rotationDeg', [[0, 0], [250, -118], [1000, -118], [1250, 0]]),
      ch('lowerArm.L', 'transform.rotationDeg', [[0, 0], [250, -42], [458, -12], [667, -48], [875, -14], [1042, -42], [1250, 0]]),
      ch('hand.L', 'transform.rotationDeg', [[0, 0], [250, -18], [458, 18], [667, -20], [875, 16], [1250, 0]]),
    ],
  }),

  // 5. Jump (跳跃)
  UniversalMotionAssetSchema.parse({
    id: '00000000-0000-4000-8000-00000000a005',
    name: '跳跃 (Jump)',
    category: 'jump',
    durationMs: 1000,
    fps: PROJECT_FPS,
    referenceSkeleton: STANDARD_REFERENCE_SKELETON,
    rootMotion: { hasTranslation: true, defaultMode: 'preserve' },
    builtInKey: 'builtin:jump',
    channels: [
      ch('hips', 'transform.offsetY', [[0, 0], [208, 34], [500, -110], [792, 26], [1000, 0]]),
      ch('torso', 'transform.rotationDeg', [[0, 0], [208, 14], [500, -6], [792, 10], [1000, 0]]),
      ch('upperLeg.L', 'transform.rotationDeg', [[0, 0], [208, -42], [500, -24], [792, -32], [1000, 0]]),
      ch('lowerLeg.L', 'transform.rotationDeg', [[0, 0], [208, 72], [500, 44], [792, 58], [1000, 0]]),
      ch('upperLeg.R', 'transform.rotationDeg', [[0, 0], [208, -42], [500, -18], [792, -32], [1000, 0]]),
      ch('lowerLeg.R', 'transform.rotationDeg', [[0, 0], [208, 72], [500, 36], [792, 58], [1000, 0]]),
      ch('upperArm.L', 'transform.rotationDeg', [[0, 0], [208, 38], [500, -110], [792, 20], [1000, 0]]),
      ch('upperArm.R', 'transform.rotationDeg', [[0, 0], [208, -38], [500, 110], [792, -20], [1000, 0]]),
    ],
  }),

  // 6. Crouch (蹲下)
  UniversalMotionAssetSchema.parse({
    id: '00000000-0000-4000-8000-00000000a006',
    name: '蹲下 (Crouch)',
    category: 'crouch',
    durationMs: 1000,
    fps: PROJECT_FPS,
    referenceSkeleton: STANDARD_REFERENCE_SKELETON,
    rootMotion: { hasTranslation: true, defaultMode: 'preserve' },
    builtInKey: 'builtin:crouch',
    channels: [
      ch('hips', 'transform.offsetY', [[0, 0], [417, 68], [750, 68], [1000, 0]]),
      ch('torso', 'transform.rotationDeg', [[0, 0], [417, 22], [750, 22], [1000, 0]]),
      ch('head', 'transform.rotationDeg', [[0, 0], [417, -14], [750, -14], [1000, 0]]),
      ch('upperLeg.L', 'transform.rotationDeg', [[0, 0], [417, -64], [750, -64], [1000, 0]]),
      ch('lowerLeg.L', 'transform.rotationDeg', [[0, 0], [417, 112], [750, 112], [1000, 0]]),
      ch('upperLeg.R', 'transform.rotationDeg', [[0, 0], [417, -64], [750, -64], [1000, 0]]),
      ch('lowerLeg.R', 'transform.rotationDeg', [[0, 0], [417, 112], [750, 112], [1000, 0]]),
      ch('upperArm.L', 'transform.rotationDeg', [[0, 0], [417, -26], [750, -26], [1000, 0]]),
      ch('upperArm.R', 'transform.rotationDeg', [[0, 0], [417, 26], [750, 26], [1000, 0]]),
    ],
  }),

  // 7. Sit (坐下)
  UniversalMotionAssetSchema.parse({
    id: '00000000-0000-4000-8000-00000000a007',
    name: '坐下 (Sit)',
    category: 'sit',
    durationMs: 1250,
    fps: PROJECT_FPS,
    referenceSkeleton: STANDARD_REFERENCE_SKELETON,
    rootMotion: { hasTranslation: true, defaultMode: 'preserve' },
    builtInKey: 'builtin:sit',
    channels: [
      ch('hips', 'transform.offsetY', [[0, 0], [500, 56], [1250, 56]]),
      ch('torso', 'transform.rotationDeg', [[0, 0], [500, -4], [1250, -4]]),
      ch('upperLeg.L', 'transform.rotationDeg', [[0, 0], [500, -86], [1250, -86]]),
      ch('lowerLeg.L', 'transform.rotationDeg', [[0, 0], [500, 86], [1250, 86]]),
      ch('upperLeg.R', 'transform.rotationDeg', [[0, 0], [500, -82], [1250, -82]]),
      ch('lowerLeg.R', 'transform.rotationDeg', [[0, 0], [500, 82], [1250, 82]]),
      ch('upperArm.L', 'transform.rotationDeg', [[0, 0], [500, -28], [1250, -28]]),
      ch('lowerArm.L', 'transform.rotationDeg', [[0, 0], [500, -42], [1250, -42]]),
      ch('upperArm.R', 'transform.rotationDeg', [[0, 0], [500, 28], [1250, 28]]),
      ch('lowerArm.R', 'transform.rotationDeg', [[0, 0], [500, 42], [1250, 42]]),
    ],
  }),

  // 8. Turn (2D 转身 — horizontal foreshortening & anticipation, no fake 3D back)
  UniversalMotionAssetSchema.parse({
    id: '00000000-0000-4000-8000-00000000a008',
    name: '转身 (2D Turn)',
    category: 'turn',
    durationMs: 750,
    fps: PROJECT_FPS,
    referenceSkeleton: STANDARD_REFERENCE_SKELETON,
    rootMotion: { hasTranslation: false, defaultMode: 'in-place' },
    builtInKey: 'builtin:turn',
    channels: [
      ch('hips', 'transform.scaleX', [[0, 1], [167, 0.92], [375, 0.15], [583, 0.92], [750, 1]]),
      ch('torso', 'transform.rotationDeg', [[0, 0], [167, -10], [375, 0], [583, 10], [750, 0]]),
      ch('head', 'transform.rotationDeg', [[0, 0], [167, -14], [375, 0], [583, 12], [750, 0]]),
      ch('upperArm.L', 'transform.rotationDeg', [[0, 0], [375, 16], [750, 0]]),
      ch('upperArm.R', 'transform.rotationDeg', [[0, 0], [375, -16], [750, 0]]),
    ],
  }),

  // 9. Fall (摔倒)
  UniversalMotionAssetSchema.parse({
    id: '00000000-0000-4000-8000-00000000a009',
    name: '摔倒 (Fall)',
    category: 'fall',
    durationMs: 1000,
    fps: PROJECT_FPS,
    referenceSkeleton: STANDARD_REFERENCE_SKELETON,
    rootMotion: { hasTranslation: true, defaultMode: 'preserve' },
    builtInKey: 'builtin:fall',
    channels: [
      ch('hips', 'transform.offsetX', [[0, 0], [375, 42], [750, 108], [1000, 118]]),
      ch('hips', 'transform.offsetY', [[0, 0], [250, -14], [750, 128], [875, 118], [1000, 126]]),
      ch('hips', 'transform.rotationDeg', [[0, 0], [250, 24], [750, 86], [1000, 90]]),
      ch('torso', 'transform.rotationDeg', [[0, 0], [250, -14], [750, 12], [1000, 6]]),
      ch('head', 'transform.rotationDeg', [[0, 0], [250, -22], [750, 18], [1000, 8]]),
      ch('upperArm.L', 'transform.rotationDeg', [[0, 0], [250, -96], [750, -45], [1000, -35]]),
      ch('upperArm.R', 'transform.rotationDeg', [[0, 0], [250, 85], [750, 42], [1000, 32]]),
      ch('upperLeg.L', 'transform.rotationDeg', [[0, 0], [250, -32], [750, -18], [1000, -12]]),
      ch('lowerLeg.L', 'transform.rotationDeg', [[0, 0], [250, 48], [750, 24], [1000, 18]]),
    ],
  }),

  // 10. Point (指向)
  UniversalMotionAssetSchema.parse({
    id: '00000000-0000-4000-8000-00000000a010',
    name: '指向 (Point)',
    category: 'point',
    durationMs: 1000,
    fps: PROJECT_FPS,
    referenceSkeleton: STANDARD_REFERENCE_SKELETON,
    rootMotion: { hasTranslation: false, defaultMode: 'in-place' },
    builtInKey: 'builtin:point',
    channels: [
      ch('torso', 'transform.rotationDeg', [[0, 0], [292, 8], [792, 8], [1000, 0]]),
      ch('head', 'transform.rotationDeg', [[0, 0], [292, -6], [792, -6], [1000, 0]]),
      ch('upperArm.R', 'transform.rotationDeg', [[0, 0], [250, 86], [792, 86], [1000, 0]]),
      ch('lowerArm.R', 'transform.rotationDeg', [[0, 0], [250, 6], [792, 6], [1000, 0]]),
      ch('hand.R', 'transform.rotationDeg', [[0, 0], [250, 4], [792, 4], [1000, 0]]),
      ch('upperArm.L', 'transform.rotationDeg', [[0, 0], [292, 18], [792, 18], [1000, 0]]),
      ch('lowerArm.L', 'transform.rotationDeg', [[0, 0], [292, -32], [792, -32], [1000, 0]]),
    ],
  }),
];

export function listAllUniversalMotions(projectMotions: readonly UniversalMotionAsset[] | undefined): UniversalMotionAsset[] {
  const custom = projectMotions ?? [];
  const customIds = new Set(custom.map((m) => m.id));
  const customKeys = new Set(custom.flatMap((m) => (m.builtInKey ? [m.builtInKey] : [])));
  return [
    ...custom,
    ...BUILTIN_UNIVERSAL_MOTIONS.filter((b) => !customIds.has(b.id) && !(b.builtInKey && customKeys.has(b.builtInKey))),
  ];
}

/** Resolve custom and built-in motions under the same catalog precedence. */
export function findUniversalMotion(projectMotions: readonly UniversalMotionAsset[] | undefined, idOrKey: string) {
  return listAllUniversalMotions(projectMotions).find(motion => motion.id === idOrKey || motion.builtInKey === idOrKey);
}
