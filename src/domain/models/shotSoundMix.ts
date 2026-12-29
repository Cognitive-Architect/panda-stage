import { z } from 'zod';
import { EffectDriverSchema } from './effectCue';
import { SoundSourceSchema } from './eventSound';

const choice=z.strictObject({
  clipId:z.uuid(),
  source:SoundSourceSchema.extend({sourceMs:z.int().nonnegative()}).optional(),
  volume:z.number().min(0).max(2).optional(),
  timing:z.strictObject({driver:EffectDriverSchema,mode:z.enum(['follow','fixed','relative']),
    offsetMs:z.int().min(-60000).max(60000)}).optional(),
}).refine(row=>row.source!==undefined||row.volume!==undefined||row.timing!==undefined);
const picks=z.strictObject({clipId:z.uuid(),take:z.enum(['a','b'])});
export const ShotSoundMixSchema=z.strictObject({
  a:z.array(choice),b:z.array(choice),pick:z.array(picks),
  solo:z.enum(['dialogue','bgm','sfx','environment']).optional(),mute:z.array(z.uuid()).optional(),
  environment:z.array(z.uuid()).optional(),
  focus:EffectDriverSchema.optional(),initial:z.enum(['original','a','b','mix']).optional(),
}).refine(input=>[input.a,input.b,input.pick].every(rows=>new Set(rows.map(row=>row.clipId)).size===rows.length),
  '同一声案中只能为一个片段选一次。');
export type ShotSoundMix=z.infer<typeof ShotSoundMixSchema>;
export type SoundChoice=ShotSoundMix['a'][number];
