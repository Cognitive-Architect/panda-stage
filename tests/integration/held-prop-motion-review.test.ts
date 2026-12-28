import { propCopyOutsideFrame } from '../../src/domain/services/prop-contact-visuals';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { evaluateShotAtTime, ProjectSchema } from '../../src/domain';
import { planShotArtworkReturn } from '../../src/domain/services/ShotArtworkReturnService';
import { appearanceTurnFixture } from '../helpers/appearanceTurnFixture';

it('includes a usable frame when the held bowl briefly enters the picture during the action', () => {
  const fixture = appearanceTurnFixture();
  const base = fixture.project;
  const shot = base.shots[0]!;
  const actor = shot.layers.find(row => row.id === fixture.input.layerId)!;
  if (actor.source.kind !== 'character') throw Error('expected actor');
  const character = base.characters.find(row => row.id === (actor.source.kind === 'character' && actor.source.characterId))!;
  if (character.mode !== 'adaptive-parts') throw Error('expected rig');
  const actionId = randomUUID(), replacementId = randomUUID();
  const held = shot.layers.find(row => row.id === fixture.input.grip.propLayerId)!;
  if (held.source.kind !== 'asset') throw Error('expected prop');
  const original = base.assets.find(row => row.id === (held.source.kind === 'asset' && held.source.assetId))!;
  if (original.kind !== 'image') throw Error('expected original image');
  const staged = ProjectSchema.parse({...base,
    assets:[...base.assets.map(row=>row.id===original.id?{...row,sha256:'a'.repeat(64)}:row),
      {...original,id:replacementId,relativePath:'assets/new-bowl.png',sha256:'b'.repeat(64)}],
    characters:base.characters.map(row=>row.id===character.id?{...character,actions:[{
      id:actionId,name:'持碗',kind:'layered',tracks:[{partId:character.parts[2]!.partId,
        property:'transform.rotationDeg',keys:[{timeMs:0,value:0,interpolationToNext:'linear'},
          {timeMs:250,value:1,interpolationToNext:'linear'}]}],
    }]}:row),
    shots:base.shots.map(row=>row.id===shot.id?{...row,
      timelineEvents:[...row.timelineEvents,
        { type:'move',id:randomUUID(),layerId:actor.id,startMs:0,endMs:292,
          from:{x:20000,y:actor.y},to:{x:actor.x,y:actor.y},easing:'linear' },
        { type:'move',id:randomUUID(),layerId:actor.id,startMs:333,endMs:375,
          from:{x:actor.x,y:actor.y},to:{x:20000,y:actor.y},easing:'linear' },
        {
      type:'character-action',id:randomUUID(),layerId:actor.id,actionId,startMs:250,endMs:500,
    }]}:row),
  });
  const input = {originalAssetId:original.id,replacementAssetId:replacementId,targets:[{layerId:held.id}]};
  const plan = planShotArtworkReturn(staged,input,shot.id);
  const finalShot = staged.shots.find(row => row.id === shot.id)!;
  const canSee = (time: number) => {
    const bowl = evaluateShotAtTime(finalShot,time,staged).layers.find(l => l.id === held.id)!;
    return bowl.visible && bowl.opacity > 0 && !propCopyOutsideFrame(staged,finalShot,time,bowl);
  };
  expect([250,292,333,375,458].map(canSee)).toEqual([false,true,true,false,false]);
  const row = plan.rows.find(item=>item.layerId===held.id)!;
  expect(row.blocked).toBeUndefined();
  const frames = row.reviewFrames?.map(frame => frame.timeMs) ?? [];
  expect({ frames, visible: frames.some(canSee), notice: row.reviewNotice }).toMatchObject({ visible:true });
});
