import { z } from 'zod';
import { PROJECT_SCHEMA_VERSION } from '../constants';
import {
  AnimationTrackSchema, CharacterBoneTargetRefSchema, CharacterNodeTargetBasisSchema,
  CharacterNodeTargetRefSchema, CharacterPartTargetBasisSchema, CharacterPartTargetRefSchema,
  LayerTargetBasisSchema, LayerTargetRefSchema, type ShotMotion,
} from '../models/animationCore';
import { FiniteNumberSchema } from '../models/common';

const LayerAnimationTrackSchema = AnimationTrackSchema.safeExtend({ target: LayerTargetRefSchema });
const AnimationClipSchema = z.discriminatedUnion('version', [
  z.strictObject({
    version: z.literal(1),
    fixedCharacterCenter: z.strictObject({ x: FiniteNumberSchema, y: FiniteNumberSchema }),
    targetBases: z.array(CharacterPartTargetBasisSchema),
    tracks: z.array(AnimationTrackSchema.safeExtend({ target: z.union([CharacterPartTargetRefSchema, CharacterBoneTargetRefSchema]) })),
  }),
  z.strictObject({
    version: z.literal(2),
    targetBases: z.tuple([LayerTargetBasisSchema]),
    tracks: z.array(LayerAnimationTrackSchema),
  }),
  z.strictObject({
    version: z.literal(3),
    targetBases: z.array(CharacterNodeTargetBasisSchema),
    tracks: z.array(AnimationTrackSchema.safeExtend({ target: CharacterNodeTargetRefSchema })),
  }),
]);

const LegacyLayerSchema = z.looseObject({
  animationClip: AnimationClipSchema.optional(),
  layerMotionTracks: z.array(LayerAnimationTrackSchema).optional(),
}).superRefine((layer, context) => {
  if ('shotMotion' in layer || (layer.animationClip?.version === 2 && layer.layerMotionTracks?.length)) {
    context.addIssue({ code: 'custom', message: 'V48/V49 Layer has conflicting animation containers.' });
  }
});

const LegacyShotSchema = z.looseObject({ layers: z.array(LegacyLayerSchema) });

const LegacyProjectSchema = z.looseObject({
  schemaVersion: z.literal([48, 49]),
  shots: z.array(LegacyShotSchema),
  shotTemplates: z.array(z.looseObject({ snapshot: LegacyShotSchema })).optional(),
});

export function upgradeV48ShotMotion(input: unknown): unknown {
  const project = LegacyProjectSchema.parse(input);
  const upgradeShot = ({ layers, ...content }: z.output<typeof LegacyShotSchema>) => ({
    ...content,
    layers: layers.map(({ animationClip, layerMotionTracks, ...layer }) => {
      if (!animationClip && !layerMotionTracks) return layer;
      const shotMotion: ShotMotion = {
        tracks: [...(animationClip?.tracks ?? []), ...(layerMotionTracks ?? [])],
      };
      switch (animationClip?.version) {
        case 1:
          shotMotion.adaptiveBasis = {
            fixedCharacterCenter: animationClip.fixedCharacterCenter,
            parts: animationClip.targetBases,
          };
          break;
        case 2:
          shotMotion.graphicBasis = animationClip.targetBases[0];
          break;
        case 3:
          shotMotion.nodeBases = animationClip.targetBases;
          break;
      }
      return { ...layer, shotMotion };
    }),
  });
  return {
    ...project,
    schemaVersion: PROJECT_SCHEMA_VERSION,
    shots: project.shots.map(upgradeShot),
    ...(project.shotTemplates ? {
      shotTemplates: project.shotTemplates.map((template) => ({ ...template, snapshot: upgradeShot(template.snapshot) })),
    } : {}),
  };
}
