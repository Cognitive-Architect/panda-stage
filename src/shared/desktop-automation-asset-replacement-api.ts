import { z } from 'zod';

const SkinReplacementTargetIdentity = { characterId: z.uuid(), skinId: z.uuid() };
const AssetReplacementTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('character-part'), characterId: z.uuid(), partId: z.uuid() }),
  z.strictObject({ kind: z.literal('instance-part'), shotId: z.uuid(), layerId: z.uuid(), partId: z.uuid() }),
  z.strictObject({ kind: z.literal('dialogue-voice'), shotId: z.uuid(), dialogueId: z.uuid() }),
  z.strictObject({ kind: z.literal('audio-clip'), shotId: z.uuid(), clipId: z.uuid() }),
  z.strictObject({ kind: z.literal('layer'), shotId: z.uuid(), layerId: z.uuid() }),
  z.strictObject({ kind: z.literal('character-body'), characterId: z.uuid() }),
  z.strictObject({ kind: z.literal('character-expression'), characterId: z.uuid(), expressionId: z.uuid() }),
  z.strictObject({ kind: z.literal('character-mouth'), characterId: z.uuid() }),
  z.strictObject({ kind: z.literal('character-head'), characterId: z.uuid() }),
  z.strictObject({ kind: z.literal('mouth-pose'), characterId: z.uuid(), poseId: z.uuid() }),
  z.strictObject({ kind: z.literal('skin-whole'), ...SkinReplacementTargetIdentity }),
  z.strictObject({ kind: z.literal('skin-part'), ...SkinReplacementTargetIdentity, partId: z.uuid() }),
  z.strictObject({ kind: z.literal('skin-expression'), ...SkinReplacementTargetIdentity, expressionId: z.uuid() }),
  z.strictObject({ kind: z.literal('skin-mouth'), ...SkinReplacementTargetIdentity }),
  z.strictObject({ kind: z.literal('skin-pose'), ...SkinReplacementTargetIdentity, poseId: z.uuid() }),
]);
export const AssetReplacementInputFields = {
  sourceAssetId: z.uuid(), replacementAssetId: z.uuid(),
  scope: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('project') }),
    z.strictObject({ kind: z.literal('selected'), targets: z.array(AssetReplacementTargetSchema).min(1).max(100) }),
  ]),
};
