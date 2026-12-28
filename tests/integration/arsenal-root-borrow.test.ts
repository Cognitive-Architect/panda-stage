import { expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ProjectSchema, evaluateShotAtTime, frameTimeMs, type LayeredCharacterAction } from '../../src/domain';
import { characterEndEffectorLayerStageMatrix } from '../../src/domain/character-end-effector-lock';
import { ProjectService } from '../../src/main/services/ProjectService';
import { DesktopAutomationCommandSchema } from '../../src/shared/desktop-automation-api';
import { applyDesktopActionSource } from '../../src/renderer/shell/desktopAutomationActionSource';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { adaptiveCharacterOf, LEG_PAIR_BONE_IDS as ids } from '../helpers/boneTreeFixtures';
import { arsenalRootBorrowFixture } from '../helpers/arsenalRootBorrowFixture';

it('borrows only a selected native root trajectory across two actors, verifying the existing bilateral stage support and undo/reopen', async () => {
  const { f, duration, targetAction, donorAction, sourceId, one, two, duplicated, address } = arsenalRootBorrowFixture();
  const base = two.project, command = {name:'action.source.edit',session:{sessionId:crypto.randomUUID(),projectId:base.id,instanceId:1},expectedRevision:0,
    ...address,expectedActionId:duplicated.actionId,edit:{kind:'keys.borrow-root-translation',sourceCharacterId:sourceId,sourceActionId:donorAction.id,
      translationScale:0.5}} as const;
  const parse=(raw: unknown)=>{const parsed=DesktopAutomationCommandSchema.parse(raw);if(parsed.name!=='action.source.edit')throw Error('bad command');return parsed;};
  expect(()=>applyDesktopActionSource(one.project,parse(command))).toThrow(/双脚/);
  const preview = applyDesktopActionSource(base, parse({...command,edit:{...command.edit,preview:true}}));
  expect(preview.project).toBe(base);
  expect(preview.value.rootBorrow).toMatchObject({basis:'authored-root-translation',physicalCenterOfGravity:'unverified',support:'existing-bilateral-stage-locks-checked-at-native-frames'});
  expect(preview.value.rootBorrow?.samples[6]).toMatchObject({sourceOffset:{y:20},before:{y:0},after:{y:10}});
  const applied=applyDesktopActionSource(base,parse(command));
  expect(applied.value.rootBorrow).toEqual(preview.value.rootBorrow);
  expect(applied.project.shots).toEqual(base.shots);
  const selected=(project: typeof base)=>adaptiveCharacterOf(project,f.characterId).actions!.find(row=>row.id===duplicated.actionId)! as LayeredCharacterAction;
  expect(selected(applied.project).tracks).toEqual(selected(base).tracks);
  expect(selected(applied.project).boneTracks).toMatchObject([{boneId:ids.pelvis,property:'transform.offsetY',
    keys:[{timeMs:0,value:0},{timeMs:frameTimeMs(6),value:10},{timeMs:duration,value:0}]}]);
  expect(adaptiveCharacterOf(applied.project,sourceId)).toEqual(adaptiveCharacterOf(base,sourceId));
  expect(adaptiveCharacterOf(applied.project,f.characterId).actions![0]).toEqual(targetAction);
  expect(()=>applyDesktopActionSource(applied.project,parse(command))).toThrow(/手排根位移/);
  const before=JSON.stringify(base);
  const impossible=ProjectSchema.parse({...base,characters:base.characters.map(row=>row.id!==sourceId?row:{...row,actions:[{...donorAction,
    boneTracks:[{...donorAction.boneTracks![0]!,keys:[{timeMs:0,value:5,interpolationToNext:'linear'},{timeMs:frameTimeMs(6),value:-250,interpolationToNext:'linear'},{timeMs:duration,value:5,interpolationToNext:'linear'}]}]}]})});
  expect(()=>applyDesktopActionSource(impossible,parse(command))).toThrow(/支撑未能核实/);
  expect(JSON.stringify(base)).toBe(before);
  const dir=await mkdtemp(path.join(os.tmpdir(),'panda-root-borrow-'));
  try {
    const root=path.join(dir,'demo.pandastage');await mkdir(root);await writeFile(path.join(root,'project.json'),JSON.stringify(base));
    const editor=new EditorProjectStore();editor.open(root,base);
    editor.updateProject(applied.project,'只借根位移');
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true);expect(editor.getSnapshot()!.project).toEqual(base);
    expect(editor.redo()).toBe(true);
    await new ProjectService().save(root,editor.getSnapshot()!.project,2);
    const reopened=(await new ProjectService().open(root)).project;
    expect(selected(reopened)).toEqual(selected(applied.project));
    const mid=evaluateShotAtTime(reopened.shots[0]!,frameTimeMs(6),reopened).layers.find(row=>row.id===f.layerId)!;
    expect(mid.endEffectorResiduals??[]).toEqual([]);
    expect(mid.characterBonePose?.find(row=>row.boneId===ids.pelvis)?.values.offsetY).toBe(10);
    const originalLayer=reopened.shots[0]!.layers.find(row=>row.id===f.layerId)!;
    const stage=characterEndEffectorLayerStageMatrix(mid,originalLayer.shotMotion!.adaptiveBasis!.fixedCharacterCenter);
    for(const lock of originalLayer.endEffectorLocks!){
      const foot=mid.characterBonePose?.find(row=>row.boneId===lock.boneId)?.world;
      if (!foot) throw Error('Missing native support pose');
      expect(Math.hypot(stage.a*foot.tx+stage.c*foot.ty+stage.tx-lock.target.x,
        stage.b*foot.tx+stage.d*foot.ty+stage.ty-lock.target.y)).toBeLessThan(0.75);
    }
  } finally {await rm(dir,{recursive:true,force:true});}
});
