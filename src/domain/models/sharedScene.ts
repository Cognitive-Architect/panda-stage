import { LayerContactMarksSchema } from './layerContactMark';
import { z } from 'zod';
import { FiniteNumberSchema, IdSchema, IsoDateTimeSchema, NameSchema } from './common';
import { LayerSourceSchema } from './layer';
import { LayerVisualEffectsSchema } from './layerVisualEffects';
import { ShotCameraModeSchema } from './shotCamera';
import { LAYER_DEPTH_MAX, LAYER_DEPTH_MIN } from '../constants';

export const SharedSceneOverrideGroupSchema = z.enum([
  'transform',
  'appearance',
  'layout',
  'source',
  'hierarchy',
  'contacts',
]);

export type SharedSceneOverrideGroup = z.infer<typeof SharedSceneOverrideGroupSchema>;

export const SharedSceneMemberRoleSchema = z.enum([
  'background',
  'prop',
  'character',
  'control',
]);

export type SharedSceneMemberRole = z.infer<typeof SharedSceneMemberRoleSchema>;

export const SharedSceneMemberSchema = z
  .strictObject({
    memberId: IdSchema,
    name: NameSchema,
    role: SharedSceneMemberRoleSchema,
    source: LayerSourceSchema,
    x: FiniteNumberSchema,
    y: FiniteNumberSchema,
    scaleX: FiniteNumberSchema.positive(),
    scaleY: FiniteNumberSchema.positive(),
    rotationDeg: FiniteNumberSchema,
    flipX: z.boolean(),
    opacity: FiniteNumberSchema.min(0).max(1),
    visible: z.boolean(),
    zIndex: z.number().int().nonnegative(),
    depth: FiniteNumberSchema.min(LAYER_DEPTH_MIN).max(LAYER_DEPTH_MAX).optional(),
    cameraSpace: z.enum(['world', 'screen']).optional(),
    visualEffects: LayerVisualEffectsSchema.optional(),
    contactMarks: LayerContactMarksSchema.optional(),
    parentMemberId: IdSchema.optional(),
  });

export type SharedSceneMember = z.infer<typeof SharedSceneMemberSchema>;

export const SharedSceneDefaultCameraSchema = z
  .strictObject({
    mode: ShotCameraModeSchema,
    centerX: FiniteNumberSchema,
    centerY: FiniteNumberSchema,
    zoom: FiniteNumberSchema.positive(),
    rotationDeg: FiniteNumberSchema,
  });

export type SharedSceneDefaultCamera = z.infer<typeof SharedSceneDefaultCameraSchema>;

/**
 * Q34–Q44 / ADR: Single-layer in-project Shared Scene Definition.
 * Holds stable member IDs and explicit shared property groups; never stores
 * per-shot timelines, dialogues, audio, or arbitrary multi-layer inheritance.
 */
export const SharedSceneDefinitionSchema = z
  .strictObject({
    id: IdSchema,
    name: NameSchema,
    createdAt: IsoDateTimeSchema,
    updatedAt: IsoDateTimeSchema,
    members: z.array(SharedSceneMemberSchema),
    defaultCamera: SharedSceneDefaultCameraSchema.optional(),
  })
  .superRefine((scene, context) => {
    const seenIds = new Set<string>();
    let backgroundCount = 0;
    const byId = new Map<string, SharedSceneMember>();
    scene.members.forEach((member, index) => {
      if (seenIds.has(member.memberId)) {
        context.addIssue({
          code: 'custom',
          path: ['members', index, 'memberId'],
          message: 'Shared scene member IDs must be unique.',
        });
      }
      seenIds.add(member.memberId);
      byId.set(member.memberId, member);
      if (member.role === 'background') {
        backgroundCount += 1;
        if (backgroundCount > 1) {
          context.addIssue({
            code: 'custom',
            path: ['members', index, 'role'],
            message: 'Shared scene may contain at most one background member.',
          });
        }
      }
    });
    scene.members.forEach((member, index) => {
      if (!member.parentMemberId) return;
      if (member.parentMemberId === member.memberId) {
        context.addIssue({
          code: 'custom',
          path: ['members', index, 'parentMemberId'],
          message: 'Shared scene member cannot parent itself.',
        });
        return;
      }
      if (!byId.has(member.parentMemberId)) {
        context.addIssue({
          code: 'custom',
          path: ['members', index, 'parentMemberId'],
          message: 'Shared scene parentMemberId must exist in the same shared scene.',
        });
        return;
      }
      const visited = new Set<string>([member.memberId]);
      let cur = byId.get(member.parentMemberId);
      while (cur) {
        if (visited.has(cur.memberId)) {
          context.addIssue({
            code: 'custom',
            path: ['members', index, 'parentMemberId'],
            message: 'Shared scene member parenting must be acyclic.',
          });
          break;
        }
        visited.add(cur.memberId);
        cur = cur.parentMemberId ? byId.get(cur.parentMemberId) : undefined;
      }
    });
  });

export type SharedSceneDefinition = z.infer<typeof SharedSceneDefinitionSchema>;

/**
 * Sparse per-shot link binding a Shot to one in-project SharedSceneDefinition.
 * Absence of a group in `memberOverrides[memberId]` means that group inherits
 * continuously from the SharedSceneDefinition.
 */
export const ShotSharedSceneLinkSchema = z
  .strictObject({
    sharedSceneId: IdSchema,
    /** Stable mapping from shared memberId -> this Shot's local layerId. */
    memberLayerIds: z.record(IdSchema, IdSchema),
    /** Sparse per-member local override property groups. */
    memberOverrides: z.record(IdSchema, z.array(SharedSceneOverrideGroupSchema)).default({}),
    /** True when this shot overrides the shared scene's default camera base. */
    cameraOverridden: z.boolean().optional(),
  });

export type ShotSharedSceneLink = z.infer<typeof ShotSharedSceneLinkSchema>;
