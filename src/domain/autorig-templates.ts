import type { CharacterSemanticSlot } from './character-semantic-slots';

export type AutoRigTemplateId = 'standard-humanoid' | 'chibi' | 'custom';
export type AutoRigCharacterFacing = 'front' | 'back' | 'left' | 'right';

export interface AutoRigSlotSpec {
  readonly slot: CharacterSemanticSlot;
  /** Preferred ancestor chain in priority order; first present ancestor becomes parent. */
  readonly parentCandidates: readonly CharacterSemanticSlot[];
  /** Suggested default rotation limits (degrees) for natural animation. */
  readonly minDeg: number;
  readonly maxDeg: number;
  /** Whether this bone is typically the root when no higher root exists. */
  readonly canBeRoot?: boolean;
  /** Normalized body anchor (x in [-0.5, 0.5], y in [0, 1] top-to-bottom) for loose-part layout suggestions. */
  readonly layoutAnchor: {
    readonly standard: { readonly x: number; readonly y: number; readonly widthRatio: number; readonly heightRatio: number };
    readonly chibi: { readonly x: number; readonly y: number; readonly widthRatio: number; readonly heightRatio: number };
  };
  /** Where on a part's bounding box the joint pivot typically sits relative to its parent. */
  readonly jointPlacement: 'bottom-center' | 'top-center' | 'center' | 'inner-top' | 'outer-top' | 'left-center' | 'right-center';
}

export const AUTORIG_SLOT_SPECS: Readonly<Record<CharacterSemanticSlot, AutoRigSlotSpec>> = {
  root: {
    slot: 'root',
    parentCandidates: [],
    minDeg: -180,
    maxDeg: 180,
    canBeRoot: true,
    jointPlacement: 'center',
    layoutAnchor: {
      standard: { x: 0, y: 0.55, widthRatio: 0.2, heightRatio: 0.1 },
      chibi: { x: 0, y: 0.62, widthRatio: 0.26, heightRatio: 0.1 },
    },
  },
  hips: {
    slot: 'hips',
    parentCandidates: ['root'],
    minDeg: -60,
    maxDeg: 60,
    canBeRoot: true,
    jointPlacement: 'center',
    layoutAnchor: {
      standard: { x: 0, y: 0.54, widthRatio: 0.24, heightRatio: 0.12 },
      chibi: { x: 0, y: 0.64, widthRatio: 0.28, heightRatio: 0.12 },
    },
  },
  spine: {
    slot: 'spine',
    parentCandidates: ['hips', 'root'],
    minDeg: -45,
    maxDeg: 45,
    canBeRoot: true,
    jointPlacement: 'bottom-center',
    layoutAnchor: {
      standard: { x: 0, y: 0.44, widthRatio: 0.22, heightRatio: 0.14 },
      chibi: { x: 0, y: 0.56, widthRatio: 0.26, heightRatio: 0.12 },
    },
  },
  torso: {
    slot: 'torso',
    parentCandidates: ['spine', 'hips', 'root'],
    minDeg: -45,
    maxDeg: 45,
    canBeRoot: true,
    jointPlacement: 'bottom-center',
    layoutAnchor: {
      standard: { x: 0, y: 0.39, widthRatio: 0.28, heightRatio: 0.24 },
      chibi: { x: 0, y: 0.54, widthRatio: 0.30, heightRatio: 0.22 },
    },
  },
  chest: {
    slot: 'chest',
    parentCandidates: ['torso', 'spine', 'hips', 'root'],
    minDeg: -35,
    maxDeg: 35,
    jointPlacement: 'bottom-center',
    layoutAnchor: {
      standard: { x: 0, y: 0.32, widthRatio: 0.28, heightRatio: 0.14 },
      chibi: { x: 0, y: 0.48, widthRatio: 0.28, heightRatio: 0.12 },
    },
  },
  neck: {
    slot: 'neck',
    parentCandidates: ['chest', 'torso', 'spine', 'hips', 'root'],
    minDeg: -40,
    maxDeg: 40,
    jointPlacement: 'bottom-center',
    layoutAnchor: {
      standard: { x: 0, y: 0.23, widthRatio: 0.10, heightRatio: 0.06 },
      chibi: { x: 0, y: 0.41, widthRatio: 0.12, heightRatio: 0.05 },
    },
  },
  head: {
    slot: 'head',
    parentCandidates: ['neck', 'chest', 'torso', 'spine', 'hips', 'root'],
    minDeg: -55,
    maxDeg: 55,
    jointPlacement: 'bottom-center',
    layoutAnchor: {
      standard: { x: 0, y: 0.12, widthRatio: 0.22, heightRatio: 0.18 },
      chibi: { x: 0, y: 0.22, widthRatio: 0.44, heightRatio: 0.38 },
    },
  },
  'upperArm.L': {
    slot: 'upperArm.L',
    parentCandidates: ['chest', 'torso', 'spine', 'hips', 'root'],
    minDeg: -165,
    maxDeg: 165,
    jointPlacement: 'inner-top',
    layoutAnchor: {
      standard: { x: 0.20, y: 0.34, widthRatio: 0.11, heightRatio: 0.16 },
      chibi: { x: 0.22, y: 0.50, widthRatio: 0.13, heightRatio: 0.12 },
    },
  },
  'lowerArm.L': {
    slot: 'lowerArm.L',
    parentCandidates: ['upperArm.L', 'chest', 'torso', 'hips', 'root'],
    minDeg: -150,
    maxDeg: 150,
    jointPlacement: 'top-center',
    layoutAnchor: {
      standard: { x: 0.23, y: 0.48, widthRatio: 0.09, heightRatio: 0.15 },
      chibi: { x: 0.25, y: 0.60, widthRatio: 0.11, heightRatio: 0.10 },
    },
  },
  'hand.L': {
    slot: 'hand.L',
    parentCandidates: ['lowerArm.L', 'upperArm.L', 'chest', 'torso', 'hips', 'root'],
    minDeg: -85,
    maxDeg: 85,
    jointPlacement: 'top-center',
    layoutAnchor: {
      standard: { x: 0.25, y: 0.58, widthRatio: 0.08, heightRatio: 0.08 },
      chibi: { x: 0.27, y: 0.67, widthRatio: 0.10, heightRatio: 0.08 },
    },
  },
  'upperArm.R': {
    slot: 'upperArm.R',
    parentCandidates: ['chest', 'torso', 'spine', 'hips', 'root'],
    minDeg: -165,
    maxDeg: 165,
    jointPlacement: 'inner-top',
    layoutAnchor: {
      standard: { x: -0.20, y: 0.34, widthRatio: 0.11, heightRatio: 0.16 },
      chibi: { x: -0.22, y: 0.50, widthRatio: 0.13, heightRatio: 0.12 },
    },
  },
  'lowerArm.R': {
    slot: 'lowerArm.R',
    parentCandidates: ['upperArm.R', 'chest', 'torso', 'hips', 'root'],
    minDeg: -150,
    maxDeg: 150,
    jointPlacement: 'top-center',
    layoutAnchor: {
      standard: { x: -0.23, y: 0.48, widthRatio: 0.09, heightRatio: 0.15 },
      chibi: { x: -0.25, y: 0.60, widthRatio: 0.11, heightRatio: 0.10 },
    },
  },
  'hand.R': {
    slot: 'hand.R',
    parentCandidates: ['lowerArm.R', 'upperArm.R', 'chest', 'torso', 'hips', 'root'],
    minDeg: -85,
    maxDeg: 85,
    jointPlacement: 'top-center',
    layoutAnchor: {
      standard: { x: -0.25, y: 0.58, widthRatio: 0.08, heightRatio: 0.08 },
      chibi: { x: -0.27, y: 0.67, widthRatio: 0.10, heightRatio: 0.08 },
    },
  },
  'upperLeg.L': {
    slot: 'upperLeg.L',
    parentCandidates: ['hips', 'torso', 'spine', 'root'],
    minDeg: -120,
    maxDeg: 120,
    jointPlacement: 'top-center',
    layoutAnchor: {
      standard: { x: 0.09, y: 0.64, widthRatio: 0.12, heightRatio: 0.19 },
      chibi: { x: 0.10, y: 0.72, widthRatio: 0.14, heightRatio: 0.12 },
    },
  },
  'lowerLeg.L': {
    slot: 'lowerLeg.L',
    parentCandidates: ['upperLeg.L', 'hips', 'torso', 'root'],
    minDeg: -145,
    maxDeg: 145,
    jointPlacement: 'top-center',
    layoutAnchor: {
      standard: { x: 0.09, y: 0.81, widthRatio: 0.10, heightRatio: 0.18 },
      chibi: { x: 0.10, y: 0.83, widthRatio: 0.12, heightRatio: 0.11 },
    },
  },
  'foot.L': {
    slot: 'foot.L',
    parentCandidates: ['lowerLeg.L', 'upperLeg.L', 'hips', 'root'],
    minDeg: -65,
    maxDeg: 65,
    jointPlacement: 'top-center',
    layoutAnchor: {
      standard: { x: 0.10, y: 0.94, widthRatio: 0.12, heightRatio: 0.07 },
      chibi: { x: 0.11, y: 0.93, widthRatio: 0.13, heightRatio: 0.08 },
    },
  },
  'upperLeg.R': {
    slot: 'upperLeg.R',
    parentCandidates: ['hips', 'torso', 'spine', 'root'],
    minDeg: -120,
    maxDeg: 120,
    jointPlacement: 'top-center',
    layoutAnchor: {
      standard: { x: -0.09, y: 0.64, widthRatio: 0.12, heightRatio: 0.19 },
      chibi: { x: -0.10, y: 0.72, widthRatio: 0.14, heightRatio: 0.12 },
    },
  },
  'lowerLeg.R': {
    slot: 'lowerLeg.R',
    parentCandidates: ['upperLeg.R', 'hips', 'torso', 'root'],
    minDeg: -145,
    maxDeg: 145,
    jointPlacement: 'top-center',
    layoutAnchor: {
      standard: { x: -0.09, y: 0.81, widthRatio: 0.10, heightRatio: 0.18 },
      chibi: { x: -0.10, y: 0.83, widthRatio: 0.12, heightRatio: 0.11 },
    },
  },
  'foot.R': {
    slot: 'foot.R',
    parentCandidates: ['lowerLeg.R', 'upperLeg.R', 'hips', 'root'],
    minDeg: -65,
    maxDeg: 65,
    jointPlacement: 'top-center',
    layoutAnchor: {
      standard: { x: -0.10, y: 0.94, widthRatio: 0.12, heightRatio: 0.07 },
      chibi: { x: -0.11, y: 0.93, widthRatio: 0.13, heightRatio: 0.08 },
    },
  },
  hair: {
    slot: 'hair',
    parentCandidates: ['head', 'neck', 'chest', 'torso', 'hips', 'root'],
    minDeg: -60,
    maxDeg: 60,
    jointPlacement: 'top-center',
    layoutAnchor: {
      standard: { x: 0, y: 0.08, widthRatio: 0.26, heightRatio: 0.18 },
      chibi: { x: 0, y: 0.16, widthRatio: 0.48, heightRatio: 0.34 },
    },
  },
  tail: {
    slot: 'tail',
    parentCandidates: ['hips', 'torso', 'spine', 'root'],
    minDeg: -90,
    maxDeg: 90,
    jointPlacement: 'center',
    layoutAnchor: {
      standard: { x: 0.18, y: 0.60, widthRatio: 0.16, heightRatio: 0.18 },
      chibi: { x: 0.20, y: 0.68, widthRatio: 0.18, heightRatio: 0.18 },
    },
  },
  'wing.L': {
    slot: 'wing.L',
    parentCandidates: ['chest', 'torso', 'spine', 'hips', 'root'],
    minDeg: -95,
    maxDeg: 95,
    jointPlacement: 'inner-top',
    layoutAnchor: {
      standard: { x: 0.28, y: 0.32, widthRatio: 0.26, heightRatio: 0.26 },
      chibi: { x: 0.30, y: 0.48, widthRatio: 0.28, heightRatio: 0.24 },
    },
  },
  'wing.R': {
    slot: 'wing.R',
    parentCandidates: ['chest', 'torso', 'spine', 'hips', 'root'],
    minDeg: -95,
    maxDeg: 95,
    jointPlacement: 'inner-top',
    layoutAnchor: {
      standard: { x: -0.28, y: 0.32, widthRatio: 0.26, heightRatio: 0.26 },
      chibi: { x: -0.30, y: 0.48, widthRatio: 0.28, heightRatio: 0.24 },
    },
  },
  'accessory.L': {
    slot: 'accessory.L',
    parentCandidates: ['hand.L', 'lowerArm.L', 'upperArm.L', 'chest', 'torso', 'hips', 'root'],
    minDeg: -180,
    maxDeg: 180,
    jointPlacement: 'center',
    layoutAnchor: {
      standard: { x: 0.28, y: 0.56, widthRatio: 0.12, heightRatio: 0.14 },
      chibi: { x: 0.30, y: 0.66, widthRatio: 0.14, heightRatio: 0.14 },
    },
  },
  'accessory.R': {
    slot: 'accessory.R',
    parentCandidates: ['hand.R', 'lowerArm.R', 'upperArm.R', 'chest', 'torso', 'hips', 'root'],
    minDeg: -180,
    maxDeg: 180,
    jointPlacement: 'center',
    layoutAnchor: {
      standard: { x: -0.28, y: 0.56, widthRatio: 0.12, heightRatio: 0.14 },
      chibi: { x: -0.30, y: 0.66, widthRatio: 0.14, heightRatio: 0.14 },
    },
  },
  accessory: {
    slot: 'accessory',
    parentCandidates: ['torso', 'chest', 'head', 'hips', 'root'],
    minDeg: -180,
    maxDeg: 180,
    jointPlacement: 'center',
    layoutAnchor: {
      standard: { x: 0, y: 0.40, widthRatio: 0.16, heightRatio: 0.16 },
      chibi: { x: 0, y: 0.52, widthRatio: 0.18, heightRatio: 0.16 },
    },
  },
};

/** Canonical topological sort order for building a clean parent-first bone tree. */
export const AUTORIG_CANONICAL_BUILD_ORDER: readonly CharacterSemanticSlot[] = [
  'root',
  'hips',
  'spine',
  'torso',
  'chest',
  'neck',
  'head',
  'hair',
  'upperArm.L',
  'lowerArm.L',
  'hand.L',
  'upperArm.R',
  'lowerArm.R',
  'hand.R',
  'upperLeg.L',
  'lowerLeg.L',
  'foot.L',
  'upperLeg.R',
  'lowerLeg.R',
  'foot.R',
  'tail',
  'wing.L',
  'wing.R',
  'accessory.L',
  'accessory.R',
  'accessory',
] as const;

/** Default draw order (back-to-front) for loose-part assembly and V4 auto-split suggestions. */
export const AUTORIG_DEFAULT_DRAW_ORDER: Readonly<Record<CharacterSemanticSlot, number>> = {
  tail: 0,
  'wing.R': 1,
  'wing.L': 2,
  'upperArm.R': 10,
  'lowerArm.R': 11,
  'hand.R': 12,
  'accessory.R': 13,
  'upperLeg.R': 20,
  'lowerLeg.R': 21,
  'foot.R': 22,
  'upperLeg.L': 25,
  'lowerLeg.L': 26,
  'foot.L': 27,
  hips: 30,
  root: 30,
  spine: 32,
  torso: 35,
  chest: 36,
  neck: 40,
  head: 50,
  hair: 55,
  'upperArm.L': 60,
  'lowerArm.L': 61,
  'hand.L': 62,
  'accessory.L': 63,
  accessory: 70,
};
