import { buildProjectWithAnimation } from './testProject';
import { EditorialReviewClueSchema, EditorialReviewEvidenceSchema } from '../../../src/shared/rehearsal-observation-audit';
import { editorialMissMediaIds, editorialReviewPosition, editorialTechniqueSamples, saveIntentionalMiss } from '../../../src/shared/rehearsal-editorial-observation';
import { rehearsalAuditReport, type AuditSample } from '../../../src/domain/services/rehearsalObservationAudit';
import { executeDesktopAutomation } from '../../../src/renderer/shell/desktopAutomationCommands';
import { editorProjectStore } from '../../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema } from '../../../src/shared/desktop-automation-api';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { encodeRgbaPng } from '../../../src/main/services/sprite-sheet-atlas';
import { verifyEditorialMissMedia } from '../../../src/main/ipc/desktop-automation-miss-media';
import { stableReceiptJson } from '../../../src/domain/scene/stable-receipt-json';
import { resolveActiveSkinIdAtTime } from '../../../src/domain/selectors/layerCharacterAppearance';
import { resolveLayerVisualParts } from '../../../src/domain/selectors/visualParts';
import { resolveCharacterPartVisualSource } from '../../../src/domain/models/character';
import { characterEndEffectorLayerStageMatrix } from '../../../src/domain/character-end-effector-lock';
import { createCharacterPartAnimationClip } from '../../../src/domain/character-part-animation';
import { pointThroughContactMatrix } from '../../../src/domain/services/LayerContactMarkService';
import { handoffFixture } from '../../helpers/propHandoffFixture';
import { describe, expect, it } from 'vitest';
import { evaluateShotAtTime } from '../../../src/domain/evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix, resolveLayerParentBindingAtTime } from '../../../src/domain/layer-parent-space';
import { DialogueService } from '../../../src/domain/services/DialogueService';
import { LayerService } from '../../../src/domain/services/LayerService';
import { ProjectSchema, type Project } from '../../../src/domain/models/project';
import { planPropRebound } from '../../../src/domain/services/PropReboundService';
import { editorialClock, editorialView } from '../../../src/domain/selectors/editorialClock';
import { mapProjectTime } from '../../../src/domain/selectors/projectTime';
import { evaluateFormalExportFrame } from '../../../src/export-renderer/evaluateExportShotAtTime';
import { exportFrameTimeMs, frameTimeMs } from '../../../src/domain/timeline/frame-grid';
import { propReboundFixture as fixture, propReboundDraft as draft } from '../../helpers/propReboundFixture';

function point(project: ReturnType<typeof fixture>, frame: number) {
  const layer = evaluateShotAtTime(project.shots[0]!, frameTimeMs(frame), project).layers.find(layer => layer.id === draft.layerId)!;
  const matrix = evaluatedLayerWorldMatrix(layer);
  return { x: matrix.tx, y: matrix.ty };
}

describe('formal staged prop rebound', () => {
  it('keeps an existing release pose through a five-frame delay and bounces once into the exact locked landing', () => {
    const source = fixture(), result = planPropRebound(source, draft);
    expect(result.status).toBe('planned');
    if (result.status !== 'planned') return;
    expect(point(result.project, 5)).toEqual(point(source, 0));
    expect(result.contactFrame).toBeGreaterThan(5);
    expect(point(result.project, result.contactFrame!)).toMatchObject({ y: 600 });
    expect(point(result.project, result.apexFrame!).y).toBeLessThan(520);
    expect(point(result.project, result.apexFrame! + 1)).toEqual(point(result.project, result.apexFrame!));
    const sampledY = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => point(result.project, from + i).y);
    const rising = sampledY(result.contactFrame!, result.apexFrame!);
    const falling = sampledY(result.apexFrame! + 1, 24);
    expect(rising.every((y, i) => i === 0 || y < rising[i - 1]!)).toBe(true);
    expect(falling.every((y, i) => i === 0 || y > falling[i - 1]!)).toBe(true);
    expect(point(result.project, 24)).toEqual({ x: 650, y: 520 });
    expect(point(result.project, 25)).toEqual({ x: 650, y: 520 });
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(result.project)));
    expect(point(reopened, 24)).toEqual({ x: 650, y: 520 });
    const layer = reopened.shots[0]!.layers.find(item => item.id === draft.layerId)!;
    expect(layer.shotMotion?.tracks.find(track => track.property === 'transform.offsetY')?.keys).toContainEqual(
      expect.objectContaining({ timeMs: frameTimeMs(result.contactFrame!) }),
    );
    expect(reopened.shots[0]!.layers.filter(item => item.id !== draft.layerId)).toEqual(source.shots[0]!.layers.filter(item => item.id !== draft.layerId));
  });

  it('ignores a named table on another depth rather than forcing a collision', () => {
    const result = planPropRebound(fixture(30), draft);
    expect(result).toMatchObject({ status: 'planned', ignored: 'different-depth', contactFrame: null });
    if (result.status === 'planned') expect(point(result.project, 24)).toEqual({ x: 650, y: 520 });
  });

  it('does not silently relax a fixed contact beat or protected apex pause', () => {
    const source = fixture();
    expect(planPropRebound(source, { ...draft, lockedContactFrame: 22, holdFrames: 2, keepHold: true })).toEqual({
      status: 'constraint', minimumFlightFrames: 3, missingFrames: 2, relaxation: null,
    });
    const feasible = planPropRebound(source, { ...draft, lockedContactFrame: 22, holdFrames: 2 });
    expect(feasible).toMatchObject({ status: 'constraint', relaxation: { holdFrames: 0, releaseDelayFrames: 5 } });
  });

  it('starts from an authored position key and keeps earlier/later native keys', () => {
    const source = fixture(), shot = source.shots[0]!;
    const withKeys = ProjectSchema.parse({ ...source, shots: [{ ...shot, layers: shot.layers.map(layer => layer.id !== draft.layerId ? layer : {
      ...layer, shotMotion: { tracks: [{ target: { kind: 'layer', layerId: layer.id }, property: 'transform.offsetX',
        keys: [
          { timeMs: 0, value: 0, interpolationToNext: 'linear' },
          { timeMs: frameTimeMs(4), value: 70, interpolationToNext: 'ease-in-out' },
          { timeMs: frameTimeMs(30), value: 200, interpolationToNext: 'linear' },
        ],
      }] },
    }) }] });
    const planned = planPropRebound(withKeys, { ...draft, startFrame: 4 });
    expect(planned.status).toBe('planned');
    if (planned.status !== 'planned') return;
    expect(point(planned.project, 2)).toEqual(point(withKeys, 2));
    expect(point(planned.project, 4)).toEqual({ x: 220, y: 320 });
    expect(point(planned.project, 9)).toEqual({ x: 220, y: 320 });
    expect(point(planned.project, 24)).toEqual({ x: 650, y: 520 });
    for (const frame of [0, 1, 2, 3, 25, 26, 27, 29, 30, 31]) {
      expect(point(planned.project, frame).x).toBeCloseTo(point(withKeys, frame).x);
      expect(point(planned.project, frame).y).toBeCloseTo(point(withKeys, frame).y);
    }
  });

  it('holds the release pose throughout non-linear parent motion, not only its endpoints', () => {
    const source = fixture(), shot = source.shots[0]!;
    const parentId = 'cf990000-0000-4000-8000-000000000005';
    const prop = shot.layers.find(layer => layer.id === draft.layerId)!;
    const animated = ProjectSchema.parse({ ...source, shots: [{ ...shot, layers: [
      ...shot.layers, { ...prop, id: parentId, name: '手部挂点', x: 70, y: 30, zIndex: 12,
        shotMotion: { tracks: [
          { target: { kind: 'layer', layerId: parentId }, property: 'transform.offsetX',
            keys: [{ timeMs: 0, value: 0, interpolationToNext: 'ease-in-out' },
              { timeMs: frameTimeMs(3), value: 190, interpolationToNext: 'ease-in-out' },
              { timeMs: frameTimeMs(5), value: 25, interpolationToNext: 'linear' }] },
          { target: { kind: 'layer', layerId: parentId }, property: 'transform.rotationDeg',
            keys: [{ timeMs: 0, value: 0, interpolationToNext: 'ease-in-out' },
              { timeMs: frameTimeMs(4), value: 42, interpolationToNext: 'ease-in-out' },
              { timeMs: frameTimeMs(5), value: 15, interpolationToNext: 'linear' }] },
        ] } },
    ] }] });
    const parented = new LayerService().setParent(animated, shot.id, prop.id, parentId, 0);
    expect(point(parented, 3).x).not.toBeCloseTo(point(parented, 0).x);
    const plan = planPropRebound(parented, draft);
    expect(plan.status).toBe('planned');
    if (plan.status !== 'planned') return;
    for (let frame = 0; frame <= draft.releaseDelayFrames; frame++) {
      expect(point(plan.project, frame).x).toBeCloseTo(point(parented, 0).x);
      expect(point(plan.project, frame).y).toBeCloseTo(point(parented, 0).y);
    }
  });

  it.each([false, true])('does not promise a landing on a plate moved by the candidate (animated parent %s)', dynamic => {
    const source = fixture(), shot = source.shots[0]!;
    const service = new LayerService();
    const linked = dynamic ? service.setParentKey(source, shot.id, draft.plate.layerId, frameTimeMs(10), draft.layerId)
      : service.setParent(source, shot.id, draft.plate.layerId, draft.layerId, 0);
    expect(() => planPropRebound(linked, draft)).toThrow('候选后盘点已移动');
    expect(linked.shots[0]!.layers.find(layer => layer.id === draft.layerId)?.shotMotion).toBeUndefined();
  });

  it('proposes the smallest unlocked reduction without mutating the source when landing is too soon', () => {
    const source = fixture();
    const result = planPropRebound(source, { ...draft, landingFrame: 9, holdFrames: 3 });
    expect(result).toEqual({ status: 'constraint', minimumFlightFrames: 3, missingFrames: 2,
      relaxation: { holdFrames: 1, releaseDelayFrames: 5, reactionDelayFrames: 0 } });
    expect(source.shots[0]!.layers.find(item => item.id === draft.layerId)?.shotMotion).toBeUndefined();
  });
});

describe('explicitly authored missed hand in the native rebound path', () => {
  function setup() {
    const { project, shotId, input, handPart } = handoffFixture();
    const shot = project.shots.find(row => row.id === shotId)!;
    const prop = shot.layers.find(row => row.id === input.propId)!;
    const receiver = shot.layers.find(row => row.id === input.second.actorId)!;
    const donor = shot.layers.find(row => row.id === input.first.actorId)!;
    const actor = evaluateShotAtTime(shot, 0, project).layers.find(row => row.id === receiver.id)!;
    const center = createCharacterPartAnimationClip(project, shot.id, receiver.id).adaptiveBasis.fixedCharacterCenter;
    const hand = actor.characterBonePose!.find(row => row.boneId === input.second.handId)!.world;
    const handPoint = pointThroughContactMatrix(characterEndEffectorLayerStageMatrix(actor, center), { x: hand.tx, y: hand.ty });
    const grip = prop.contactMarks!.find(row => row.id === input.first.markId)!;
    const plate = { layerId: randomUUID(), markId: randomUUID() };
    const anchor = { x: prop.x + 320, y: prop.y };
    const targetAsset = project.assets.find(row => prop.source.kind === 'asset' && prop.source.assetId === row.id)!;
    const targetAssetId = randomUUID();
    const source = ProjectSchema.parse({ ...project, assets: [...project.assets, { ...targetAsset, id: targetAssetId, name: '落地点图片' }], shots: project.shots.map(row => row.id !== shotId ? row : { ...row,
      layers: [...row.layers.map(layer => layer.id === receiver.id ? {
        ...layer, x: layer.x + prop.x + 160 + grip.start.x - handPoint.x,
        y: layer.y + prop.y + grip.start.y + 24 - handPoint.y,
      } : layer), { ...prop, id: plate.layerId, name: '落地点', ...anchor, zIndex: 19, source: { kind: 'asset', assetId: targetAssetId },
        contactMarks: [{ id: plate.markId, kind: 'grip', name: '落点', start: { x: 0, y: 0 } }] }],
    }) });
    const initial = new LayerService().setParent(source, shotId, prop.id, donor.id, 0);
    const command = { shotId, layerId: prop.id, startFrame: 2, releaseDelayFrames: 2, landingFrame: 20, plate,
      reaction: 'pass-through' as const, weight: 0.5, elasticity: 0.5, friction: 0.2, holdFrames: 0,
      intentionalMiss: { receiverLayerId: receiver.id, handId: input.second.handId, gripMarkId: grip.id, passFrame: 12,
        clearancePx: 8, maxApproachPx: 48, releaseFromActorId: donor.id, liftPx: 0 } };
    return { initial, command, donor, receiver, anchor, handPart };
  }

  it('detaches at the chosen beat, measures an actual pass and writes editable keys on just the named prop', () => {
    const { initial, command, donor, receiver, anchor } = setup();
    const native = (project: Project, frame: number) => {
      const shot = project.shots.find(row => row.id === command.shotId)!;
      const layer = shot.layers.find(row => row.id === command.layerId)!;
      return { layer, owner: resolveLayerParentBindingAtTime(layer, frameTimeMs(frame)).parentLayerId ?? null,
        matrix: evaluatedLayerWorldMatrix(evaluateShotAtTime(shot, frameTimeMs(frame), project).layers.find(row => row.id === layer.id)!) };
    };
    const plan = planPropRebound(initial, command);
    expect(plan).toMatchObject({ status: 'planned', releaseFrame: 4, landingFrame: 20, landingPoint: anchor,
      missEvidence: { outcome: 'intentional-miss', ownerAtLanding: null, receiverLayerId: receiver.id, passFrame: 12 } });
    if (plan.status !== 'planned' || !plan.missEvidence) throw new Error('miss not verified');
    expect(plan.missEvidence.clearance.map(row => row.frame)).toEqual([11, 12, 13]);
    expect(plan.missEvidence.clearance[0]!.alongPx).toBeLessThan(0);
    expect(plan.missEvidence.clearance[2]!.alongPx).toBeGreaterThan(0);
    expect(plan.missEvidence.clearance[1]!.clearancePx).toBeGreaterThan(command.intentionalMiss.clearancePx);
    expect(plan.missEvidence.nearestPx).toBeLessThan(command.intentionalMiss.maxApproachPx);
    const adopted = ProjectSchema.parse(JSON.parse(JSON.stringify(plan.project)));
    const laterGiverMotion = ProjectSchema.parse({ ...adopted, shots: adopted.shots.map(row => row.id !== command.shotId ? row : { ...row,
      layers: row.layers.map(layer => layer.id === donor.id ? { ...layer, x: layer.x + 91 } : layer),
    }) });
    expect(native(adopted, 3).owner).toBe(donor.id);
    expect(native(adopted, 3).matrix).toEqual(native(initial, 3).matrix);
    expect(native(adopted, 4).matrix).toEqual(native(initial, 4).matrix);
    for (const frame of [21, 20, 13, 12, 11, 5, 4]) {
      expect(native(adopted, frame).owner).toBeNull();
      expect(native(laterGiverMotion, frame).matrix).toEqual(native(adopted, frame).matrix);
    }
    expect(native(adopted, 20).matrix.tx).toBeCloseTo(anchor.x);
    expect(native(adopted, 20).matrix.ty).toBeCloseTo(anchor.y);
    expect(native(adopted, 12).layer.shotMotion?.tracks.find(track => track.property === 'transform.offsetY')?.keys)
      .toContainEqual(expect.objectContaining({ timeMs: frameTimeMs(12) }));
    const untouched = (project: Project) => project.shots.find(row => row.id === command.shotId)!.layers
      .filter(layer => layer.id !== command.layerId);
    expect(untouched(adopted)).toEqual(untouched(initial));
    const adjusted = planPropRebound(adopted, { ...command, replaceInside: true,
      intentionalMiss: { ...command.intentionalMiss, releaseFromActorId: undefined, liftPx: 14 } });
    expect(adjusted).toMatchObject({ status: 'planned', missEvidence: { ownerAtLanding: null } });
    if (adjusted.status !== 'planned') throw new Error('reopened adjustment was refused');
    expect(native(adjusted.project, 10).matrix.ty).toBeLessThan(native(adopted, 10).matrix.ty);
  });

  it('retains explicit miss intent at the exact occurrence without exempting other observations', () => {
    const {initial,command,receiver,donor}=setup();
    const plan=planPropRebound(initial,command);
    if (plan.status!=='planned'||!plan.missEvidence) throw Error('missing native candidate');
    const sequenceId=randomUUID(),occurrenceId=randomUUID(),repeatId=randomUUID();
    const project=ProjectSchema.parse({...plan.project,assets:plan.project.assets.map(asset=>({...asset,sha256:'a'.repeat(64)})),
      editorialSequences:[{id:sequenceId,name:'两次出镜',occurrences:[occurrenceId,repeatId].map(id=>({id,shotId:command.shotId,
        sourceInMs:0,sourceOutMs:2000}))}],activeEditorialSequenceId:sequenceId});
    const clue=EditorialReviewClueSchema.parse({occurrenceId,frame:12,category:'binding',layerId:receiver.id,
      expectation:'故意漏接',note:'这一手故意没接住，不豁免其他检查',technique:{kind:'intentional-miss',
        relation:{propLayerId:command.layerId,handId:command.intentionalMiss.handId,gripMarkId:command.intentionalMiss.gripMarkId,startFrame:11,endFrame:14}}});
    editorProjectStore.open('miss-declaration.pandastage',project);
    const sessionId=randomUUID(),session={sessionId,projectId:project.id,instanceId:editorProjectStore.getProjectInstanceId()!};
    const commandCall=(input=clue)=>executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      sessionId,requestId:randomUUID(),appVersion:'test',deadlineMs:Date.now()+5000,
      command:{name:'editorial.sequence',session,action:{kind:'miss.declare',expectedRevision:editorProjectStore.getSnapshot()!.revision,
        sequenceId,shotId:command.shotId,expectedTakeId:null,clue:input}},
    }),()=>false);
    try {
      if (clue.technique?.kind!=='intentional-miss') throw Error('fixture');
      const wrongHand={...clue,technique:{...clue.technique,relation:{...clue.technique.relation,handId:randomUUID()}}};
      expect(commandCall(wrongHand)).toMatchObject({ok:false});
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
      expect(commandCall()).toMatchObject({ok:true,data:{status:'miss-declared'}});
      const saved=ProjectSchema.parse(JSON.parse(JSON.stringify(editorProjectStore.getSnapshot()!.project)));
      expect(JSON.stringify(saved.shots)).toBe(JSON.stringify(project.shots));
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
      const view=editorialView(saved,sequenceId);
      const evidence=editorialReviewPosition(view,command.shotId,clue)!;
      expect(evidence.technique).toMatchObject({recorded:true,status:'declared-in-window',kind:'intentional-miss',geometry:'unverified'});
      expect(EditorialReviewEvidenceSchema.safeParse({...evidence,picture:'incomplete',sound:'not-captured'}).success).toBe(true);
      expect(editorialTechniqueSamples(view,command.shotId,clue,[10,12,14])?.map(row=>row.status)).toEqual(['outside-window','declared-in-window','outside-window']);
      expect(editorialReviewPosition(view,command.shotId,{...clue,occurrenceId:repeatId,frame:60})?.technique).toMatchObject({status:'unavailable'});
      expect(editorialReviewPosition(view,command.shotId,wrongHand)?.technique).toMatchObject({status:'unavailable'});
      const changed=ProjectSchema.parse({...saved,shots:saved.shots.map(row=>({...row,layers:row.layers.map(layer=>
        layer.id===command.layerId?{...layer,x:layer.x+1}:layer)}))});
      expect(editorialReviewPosition(editorialView(changed,sequenceId),command.shotId,clue)?.technique)
        .toMatchObject({recorded:true,status:'unavailable',geometry:'unverified'});
      const hidden=ProjectSchema.parse({...project,shots:project.shots.map(row=>({...row,layers:row.layers.map(layer=>
        layer.id===command.layerId?{...layer,visible:false}:layer)}))});
      const hiddenProp=hidden.shots[0]!.layers.find(row=>row.id===command.layerId)!;
      if (hiddenProp.source.kind!=='asset') throw Error('fixture');
      const propAssetId=hiddenProp.source.assetId;
      const hiddenBound=saveIntentionalMiss(hidden,sequenceId,command.shotId,clue,null);
      expect(editorialReviewPosition(editorialView(hiddenBound,sequenceId),command.shotId,clue)?.technique)
        .toMatchObject({recorded:true,status:'declared-in-window',geometry:'unverified'});
      const missingHash=ProjectSchema.parse({...hidden,assets:hidden.assets.map(asset=>
        asset.id===propAssetId?{...asset,sha256:undefined}:asset)});
      expect(()=>saveIntentionalMiss(missingHash,sequenceId,command.shotId,clue,null)).toThrow(/未核实/);
      const newHash=ProjectSchema.parse({...hiddenBound,assets:hiddenBound.assets.map(asset=>
        asset.id===propAssetId?{...asset,sha256:'b'.repeat(64)}:asset)});
      expect(editorialReviewPosition(editorialView(newHash,sequenceId),command.shotId,clue)?.technique)
        .toMatchObject({recorded:true,status:'unavailable'});
      const scaffold=buildProjectWithAnimation().animations[0]!;
      const frame={...scaffold.frames[0]!,assetId:propAssetId,sha256:'a'.repeat(64),createdBySequenceImport:false};
      const definition={...scaffold,kind:'fla-graphic',source:{...scaffold.source,endFrameIndex:scaffold.source.startFrameIndex},
        durationMs:frame.durationMs,frames:[frame]};
      const graphic=ProjectSchema.parse({...hiddenBound,animations:[...hiddenBound.animations,definition],
        assets:hiddenBound.assets.map(asset=>asset.id===propAssetId?{...asset,mimeType:'image/svg+xml',
          relativePath:'assets/graphic.svg',flaGraphicFrame:{definitionId:definition.id,ordinal:0}}:asset)});
      expect(editorialReviewPosition(editorialView(graphic,sequenceId),command.shotId,clue)?.technique)
        .toMatchObject({recorded:true,status:'unavailable'});
      expect(()=>saveIntentionalMiss(graphic,sequenceId,command.shotId,clue,null)).toThrow(/未核实/);
      const report=rehearsalAuditReport({shotId:command.shotId,requestedFrames:[11,12,13],finalShotFrame:47,
        samples:[11,12,13].map<AuditSample>(frame=>({frameIndex:frame,shotTimeMs:frameTimeMs(frame),truncated:false,
          layerIds:[receiver.id,donor.id,command.layerId],
          anomalies:[{code:'invisible-layer',severity:'info',layerIds:[donor.id],message:'unrelated actor'},
            {code:'layer-overlap',severity:'info',layerIds:[receiver.id,command.layerId],message:'still observed'}],
          support:{x:frame*10,y:0}})),
        rules:{fixedSupport:{layerId:donor.id,boneId:randomUUID(),startFrame:11,endFrame:13}},soundtrack:false});
      expect(report.findings.map(row=>row.code)).toEqual(expect.arrayContaining(['invisible-layer','layer-overlap','support-drift']));
      expect(editorProjectStore.undo()).toBe(true);
      expect(editorProjectStore.getSnapshot()!.project.editorialSequences![0]!.occurrences[0]!.intentionalMisses).toBeUndefined();
    } finally { editorProjectStore.clear(); }
  });

  it('moves the exact saved miss window with its occurrence, not with global frames or unrelated picture/audio edits', () => {
    const {initial,command,receiver,donor}=setup();
    const result=planPropRebound(initial,command);
    if (result.status!=='planned') throw Error('missing candidate');
    const sequenceId=randomUUID(),occurrenceId=randomUUID(),repeatId=randomUUID();
    const occurrence={id:occurrenceId,shotId:command.shotId,sourceInMs:0,sourceOutMs:2000};
    const project=ProjectSchema.parse({...result.project,assets:result.project.assets.map(asset=>({...asset,sha256:'a'.repeat(64)})),
      editorialSequences:[{id:sequenceId,name:'两次出镜',occurrences:[occurrence,{...occurrence,id:repeatId}]}],activeEditorialSequenceId:sequenceId});
    const relation={propLayerId:command.layerId,handId:command.intentionalMiss.handId,gripMarkId:command.intentionalMiss.gripMarkId,startFrame:11,endFrame:14};
    const clue=EditorialReviewClueSchema.parse({occurrenceId,frame:12,category:'binding',layerId:receiver.id,
      expectation:'漏接',note:'导演明确漏接',technique:{kind:'intentional-miss',relation}});
    const saved=ProjectSchema.parse(JSON.parse(JSON.stringify(saveIntentionalMiss(project,sequenceId,command.shotId,clue,null))));
    const declaration=saved.editorialSequences![0]!.occurrences[0]!.intentionalMisses![0]!;
    expect(declaration.sourceWindow).toEqual({startMs:exportFrameTimeMs(11),endMs:exportFrameTimeMs(14)});
    const audioId=randomUUID();
    const edited=ProjectSchema.parse({...saved,assets:[...saved.assets,{id:audioId,kind:'audio',name:'无关音轨',relativePath:'other.wav',
      mimeType:'audio/wav',durationMs:500,usage:'sfx',keywords:[]}],shots:saved.shots.map(shot=>({...shot,
      layers:shot.layers.map(layer=>layer.id===donor.id?{...layer,x:layer.x+90}:layer),
      audioClips:[...shot.audioClips,{id:randomUUID(),name:'无关音轨',assetId:audioId,role:'sfx',startMs:300,endMs:800,offsetMs:0,volume:.5}]})),
      editorialSequences:saved.editorialSequences!.map(sequence=>({...sequence,
        occurrences:[{...occurrence,id:randomUUID(),sourceOutMs:1100},...sequence.occurrences]}))});
    // Non-grid prior duration shifts the absolute output samples. Read their
    // actual source clocks, not an assumed fixed frame offset.
    const window=declaration.sourceWindow!;
    const frames=Array.from({length:120},(_,frame)=>frame).filter(frame=>{
      const mapped=mapProjectTime(edited,exportFrameTimeMs(frame));
      return mapped.occurrenceId===occurrenceId&&mapped.shotLocalTimeMs>=window.startMs&&mapped.shotLocalTimeMs<window.endMs;
    });
    const movedClue={...clue,frame:frames[0]!,technique:{kind:'intentional-miss' as const,relation:{...relation,startFrame:frames[0]!,endFrame:frames.at(-1)!+1}}};
    expect(editorialReviewPosition(edited,command.shotId,movedClue)?.technique).toMatchObject({recorded:true,status:'declared-in-window',
      sourceStartMs:window.startMs,sourceEndMs:window.endMs,relation:movedClue.technique!.relation});
    expect(editorialTechniqueSamples(edited,command.shotId,movedClue,[frames[0]!-1,frames[0]!,frames.at(-1)!+1])?.map(row=>row.status))
      .toEqual(['outside-window','declared-in-window','outside-window']);
    expect(editorialReviewPosition(edited,command.shotId,{...movedClue,frame:frames[0]!+48,occurrenceId:repeatId})?.technique)
      .toMatchObject({status:'unavailable'});
    const retimed=ProjectSchema.parse({...edited,editorialSequences:edited.editorialSequences!.map(sequence=>({...sequence,
      occurrences:sequence.occurrences.map(row=>row.id===occurrenceId?{...row,rate:2}:row)}))});
    const fastFrames=Array.from({length:120},(_,frame)=>frame).filter(frame=>{
      const mapped=mapProjectTime(retimed,exportFrameTimeMs(frame));
      return mapped.occurrenceId===occurrenceId&&mapped.shotLocalTimeMs>=window.startMs&&mapped.shotLocalTimeMs<window.endMs;
    });
    const fastClue={...movedClue,frame:fastFrames[0]!,technique:{kind:'intentional-miss' as const,
      relation:{...relation,startFrame:fastFrames[0]!,endFrame:fastFrames.at(-1)!+1}}};
    expect(editorialReviewPosition(retimed,command.shotId,fastClue)?.technique).toMatchObject({recorded:true,status:'declared-in-window'});
    const changed=ProjectSchema.parse({...retimed,shots:retimed.shots.map(shot=>({...shot,layers:shot.layers.map(layer=>layer.id!==command.layerId?layer:{...layer,x:layer.x+1})}))});
    expect(editorialReviewPosition(changed,command.shotId,fastClue)?.technique).toMatchObject({recorded:true,status:'unavailable'});
    // Slow legal output may exceed the authoring frame limit, without growing
    // the request or clipping the saved source window.
    const longClue={...clue,technique:{kind:'intentional-miss' as const,relation:{...relation,startFrame:2,endFrame:42}}};
    const longSaved=saveIntentionalMiss(project,sequenceId,command.shotId,longClue,null);
    const slow=ProjectSchema.parse({...longSaved,editorialSequences:longSaved.editorialSequences!.map(sequence=>({...sequence,
      occurrences:sequence.occurrences.map(row=>row.id===occurrenceId?{...row,rate:.125}:row)}))});
    const slice={...longClue,frame:100,technique:{kind:'intentional-miss' as const,relation:{...relation,startFrame:95,endFrame:105}}};
    const slowEvidence=editorialReviewPosition(slow,command.shotId,slice)!;
    expect(slowEvidence.technique).toMatchObject({recorded:true,status:'declared-in-window'});
    expect(slowEvidence.technique).toMatchObject({relation:{startFrame:expect.any(Number),endFrame:expect.any(Number)}});
    const outputRelation=slowEvidence.technique&&'relation' in slowEvidence.technique?slowEvidence.technique.relation:undefined;
    expect(outputRelation!.endFrame-outputRelation!.startFrame).toBeGreaterThan(288);
    expect(EditorialReviewEvidenceSchema.safeParse({...slowEvidence,picture:'incomplete',sound:'not-captured'}).success).toBe(true);

    const parented=new LayerService().setParent(project,command.shotId,receiver.id,donor.id,0);
    const parentBound=saveIntentionalMiss(parented,sequenceId,command.shotId,clue,null);
    const parentChanged=ProjectSchema.parse({...parentBound,shots:parentBound.shots.map(shot=>({...shot,layers:shot.layers.map(layer=>
      layer.id===donor.id?{...layer,x:layer.x+10}:layer)}))});
    expect(editorialReviewPosition(parentChanged,command.shotId,clue)?.technique).toMatchObject({recorded:true,status:'unavailable'});

    const trimmed=ProjectSchema.parse({...retimed,editorialSequences:retimed.editorialSequences!.map(sequence=>({...sequence,
      occurrences:sequence.occurrences.map(row=>row.id===occurrenceId?{...row,sourceInMs:window.startMs+1}:row)}))});
    const historic={...clue,frame:Math.ceil(1100*project.fps/1000)};
    expect(editorialReviewPosition(trimmed,command.shotId,historic)?.technique).toMatchObject({recorded:true,status:'unavailable'});

    // Real old receipt hash, from its original absolute-window contract. No
    // guessed rebase of legacy records without a persisted source window.
    const shot=saved.shots[0]!,actor=shot.layers.find(row=>row.id===receiver.id)!,prop=shot.layers.find(row=>row.id===command.layerId)!;
    const character=saved.characters.find(row=>row.id===declaration.characterId)!;
    const media=[...editorialMissMediaIds(saved,command.shotId,clue)!].sort().map(id=>saved.assets.find(asset=>asset.id===id));
    const skins=[11,12,13].map(frame=>resolveActiveSkinIdAtTime(character,actor,shot.timelineEvents,exportFrameTimeMs(frame)));
    const identity=createHash('sha256').update(stableReceiptJson({relation,actor,prop,context:shot,character,media,skins,
      fps:saved.fps,firstSource:exportFrameTimeMs(11),lastSource:exportFrameTimeMs(13),takeId:null})).digest('hex');
    const legacy=ProjectSchema.parse({...saved,editorialSequences:saved.editorialSequences!.map(sequence=>({...sequence,
      occurrences:sequence.occurrences.map(row=>row.id===occurrenceId?{...row,intentionalMisses:[{...declaration,sourceWindow:undefined,identity}]}:row)}))});
    expect(editorialReviewPosition(legacy,command.shotId,clue)?.technique).toMatchObject({recorded:true,status:'declared-in-window'});
    const movedLegacy=ProjectSchema.parse({...legacy,editorialSequences:legacy.editorialSequences!.map(sequence=>({...sequence,
      occurrences:[{...occurrence,id:randomUUID()},...sequence.occurrences]}))});
    expect(editorialReviewPosition(movedLegacy,command.shotId,{...clue,frame:60})?.technique).toMatchObject({recorded:true,status:'unavailable'});
  });

  it('checks the actual managed bytes of the selected miss prop even when it is hidden', async () => {
    const {initial,command,receiver}=setup();
    const planned=planPropRebound(initial,command);
    if (planned.status!=='planned') throw Error('missing candidate');
    const root=await mkdtemp(path.join(tmpdir(),'panda-miss-media-'));
    try {
      await mkdir(path.join(root,'assets'));
      const assets=await Promise.all(planned.project.assets.map(async (asset,i)=>{
        if (asset.kind!=='image') return asset;
        const bytes=encodeRgbaPng({width:asset.width,height:asset.height,data:Buffer.alloc(asset.width*asset.height*4,Buffer.from([i+20,40,60,255]))});
        const relativePath=`assets/${asset.id}.png`;
        await writeFile(path.join(root,relativePath),bytes);
        return {...asset,relativePath,sha256:createHash('sha256').update(bytes).digest('hex')};
      }));
      const sequenceId=randomUUID(),occurrenceId=randomUUID();
      const project=ProjectSchema.parse({...planned.project,assets,shots:planned.project.shots.map(shot=>({...shot,layers:shot.layers.map(layer=>
        layer.id===command.layerId?{...layer,visible:false}:layer)})),editorialSequences:[{id:sequenceId,name:'隐藏道具',
        occurrences:[{id:occurrenceId,shotId:command.shotId,sourceInMs:0,sourceOutMs:2000}]}],activeEditorialSequenceId:sequenceId});
      const clue=EditorialReviewClueSchema.parse({occurrenceId,frame:12,category:'binding',layerId:receiver.id,expectation:'漏接',note:'导演明确漏接',
        technique:{kind:'intentional-miss',relation:{propLayerId:command.layerId,handId:command.intentionalMiss.handId,
          gripMarkId:command.intentionalMiss.gripMarkId,startFrame:11,endFrame:14}}});
      const saved=saveIntentionalMiss(project,sequenceId,command.shotId,clue,null);
      const prop=saved.shots[0]!.layers.find(layer=>layer.id===command.layerId)!;
      if (prop.source.kind!=='asset') throw Error('fixture');
      const asset=assets.find(row=>row.id===(prop.source.kind==='asset'&&prop.source.assetId))!;
      expect(await verifyEditorialMissMedia(root,saved,command.shotId,clue)).toBe(true);
      await writeFile(path.join(root,asset.relativePath),'wrong bytes');
      expect(editorialReviewPosition(saved,command.shotId,clue)?.technique).toMatchObject({recorded:true,status:'declared-in-window'});
      expect(await verifyEditorialMissMedia(root,saved,command.shotId,clue)).toBe(false);
    } finally {await rm(root,{recursive:true,force:true});}
  });

  it('pins the frozen hand bitmap rather than trusting only its live Character definition', async () => {
    const {initial,command,receiver,handPart}=setup();
    const planned=planPropRebound(initial,command);
    if (planned.status!=='planned'||receiver.source.kind!=='character') throw Error('missing native candidate');
    const character=planned.project.characters.find(row=>row.id===(receiver.source.kind==='character'&&receiver.source.characterId));
    if (character?.mode!=='adaptive-parts') throw Error('missing receiver');
    const liveSource=resolveCharacterPartVisualSource(character.parts.find(row=>row.partId===handPart)!);
    if (liveSource.kind!=='image') throw Error('missing bitmap');
    const liveAsset=planned.project.assets.find(row=>row.id===liveSource.assetId);
    if (liveAsset?.kind!=='image') throw Error('missing live image');
    const frozenId=randomUUID(),unrelatedId=randomUUID();
    const root=await mkdtemp(path.join(tmpdir(),'panda-miss-frozen-media-'));
    try {
      await mkdir(path.join(root,'assets'));
      const assets=await Promise.all([...planned.project.assets,
        {...liveAsset,id:frozenId,name:'冻结手部 A'},{...liveAsset,id:unrelatedId,name:'无关图片'}].map(async (asset,i)=>{
        if (asset.kind!=='image') return asset;
        const bytes=encodeRgbaPng({width:asset.width,height:asset.height,data:Buffer.alloc(asset.width*asset.height*4,Buffer.from([i+20,40,60,255]))});
        const relativePath=`assets/${asset.id}.png`;
        await writeFile(path.join(root,relativePath),bytes);
        return {...asset,relativePath,sha256:createHash('sha256').update(bytes).digest('hex')};
      }));
      const sequenceId=randomUUID(),occurrenceId=randomUUID();
      const project=ProjectSchema.parse({...planned.project,assets,shots:planned.project.shots.map(shot=>({...shot,
        layers:shot.layers.map(layer=>{
          if (layer.id!==receiver.id) return layer;
          const clip=layer.shotMotion;
          if (!clip?.adaptiveBasis) throw Error('missing frozen Clip');
          return {...layer,shotMotion:{...clip,adaptiveBasis:{...clip.adaptiveBasis,parts:clip.adaptiveBasis.parts.map(part=>
            part.target.partId===handPart?{...part,visualSource:{...liveSource,assetId:frozenId}}:part)}}};
        })})),editorialSequences:[{id:sequenceId,name:'冻结手部',occurrences:[{id:occurrenceId,shotId:command.shotId,
        sourceInMs:0,sourceOutMs:2000}]}],activeEditorialSequenceId:sequenceId});
      const clue=EditorialReviewClueSchema.parse({occurrenceId,frame:12,category:'binding',layerId:receiver.id,expectation:'漏接',note:'导演明确漏接',
        technique:{kind:'intentional-miss',relation:{propLayerId:command.layerId,handId:command.intentionalMiss.handId,
          gripMarkId:command.intentionalMiss.gripMarkId,startFrame:11,endFrame:14}}});
      // Formal native drawing resolves A from the frozen Clip although the
      // live Character Part still points at B. No named skin or replacement.
      const shot=project.shots[0]!,time=frameTimeMs(12);
      const evaluated=evaluateFormalExportFrame(project,shot,time,[]).evaluatedShot.layers.find(row=>row.id===receiver.id)!;
      const visual=resolveLayerVisualParts(project,shot,evaluated,time);
      expect(visual.parts.find(part=>part.source.kind==='adaptive-part'&&part.source.characterPartId===handPart)?.assetId).toBe(frozenId);
      expect(frozenId).not.toBe(liveSource.assetId);
      const saved=saveIntentionalMiss(project,sequenceId,command.shotId,clue,null);
      const ids=editorialMissMediaIds(saved,command.shotId,clue);
      expect(ids?.has(frozenId)).toBe(true);
      expect(ids?.has(unrelatedId)).toBe(false);
      expect(await verifyEditorialMissMedia(root,saved,command.shotId,clue)).toBe(true);
      const frozen=assets.find(row=>row.id===frozenId)!,unrelated=assets.find(row=>row.id===unrelatedId)!;
      await writeFile(path.join(root,unrelated.relativePath),'unrelated changed bytes');
      expect(await verifyEditorialMissMedia(root,saved,command.shotId,clue)).toBe(true);
      await writeFile(path.join(root,frozen.relativePath),'only frozen hand changed');
      expect(editorialReviewPosition(saved,command.shotId,clue)?.technique).toMatchObject({recorded:true,status:'declared-in-window'});
      expect(await verifyEditorialMissMedia(root,saved,command.shotId,clue)).toBe(false);
      const changed=ProjectSchema.parse({...saved,assets:saved.assets.map(asset=>asset.id===frozenId?{...asset,sha256:'b'.repeat(64)}:asset)});
      expect(editorialReviewPosition(changed,command.shotId,clue)?.technique).toMatchObject({recorded:true,status:'unavailable'});
    } finally {await rm(root,{recursive:true,force:true});}
  });

  it('keeps the missed prop unowned across a real editable source cut and landing', () => {
    const { initial, command } = setup();
    const sequenceId = randomUUID(), occurrenceId = randomUUID();
    const shot = initial.shots.find(row => row.id === command.shotId)!;
    const staged = ProjectSchema.parse({ ...initial, activeEditorialSequenceId: sequenceId, editorialSequences: [{
      id: sequenceId, name: '漏接', occurrences: [{ id: occurrenceId, shotId: shot.id, sourceInMs: 0, sourceOutMs: shot.durationMs }],
    }] });
    const plan = planPropRebound(staged, { ...command, intentionalMiss: { ...command.intentionalMiss,
      editorialCut: { sequenceId, occurrenceId, frame: 12 } } });
    expect(plan).toMatchObject({ status: 'planned', split: { sequenceId, leftOccurrenceId: occurrenceId }, missEvidence: { ownerAtLanding: null } });
    if (plan.status !== 'planned') throw new Error('missing split flight');
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(plan.project)));
    const sourceProp = shot.layers.find(row => row.id === command.layerId)!;
    const asset = sourceProp.source.kind === 'asset' && sourceProp.source.assetId;
    const spans = editorialClock(reopened).spans;
    expect(spans.map(span => [span.sourceInMs, span.sourceOutMs])).toEqual([[0, frameTimeMs(12)], [frameTimeMs(12), shot.durationMs]]);
    for (const [index, span] of spans.entries()) {
      const layers = span.shot.layers.filter(row => row.source.kind === 'asset' && row.source.assetId === asset);
      expect(layers).toHaveLength(1);
      const prop = layers[0]!;
      for (const frame of index ? [12, 13, 20, 21] : [4, 11]) {
        expect(resolveLayerParentBindingAtTime(prop, frameTimeMs(frame)).parentLayerId).toBeUndefined();
        expect(evaluateShotAtTime(span.shot, frameTimeMs(frame), reopened).layers.find(row => row.id === prop.id)?.visible).toBe(true);
      }
    }
  });

  it('refuses to replace a dialogue-bound launch key in the missed flight', () => {
    const { initial, command } = setup();
    const lineId = randomUUID(), anchorId = randomUUID();
    const timeMs = frameTimeMs(command.startFrame + command.releaseDelayFrames);
    const dialogue = new DialogueService({ createId: () => lineId }).create(initial, {
      shotId: command.shotId, text: '松手', pointTimeMs: 0, speakerType: 'narrator',
    });
    const project = ProjectSchema.parse({ ...dialogue, shots: dialogue.shots.map(shot => shot.id !== command.shotId ? shot : {
      ...shot, dialogueAnchors: [{ id: anchorId, dialogueId: lineId, edge: 'start', offsetMs: timeMs,
        target: { kind: 'motion', layerId: command.layerId, keyCount: 1 } }],
      layers: shot.layers.map(row => row.id !== command.layerId ? row : { ...row, shotMotion: { tracks: [{
        target: { kind: 'layer', layerId: command.layerId }, property: 'transform.offsetX', keys: [
          { timeMs: 0, value: 0, interpolationToNext: 'linear' },
          { timeMs, value: 0, interpolationToNext: 'linear', dialogueAnchorId: anchorId },
        ],
      }] } }),
    }) });
    expect(project.shots.find(row => row.id === command.shotId)?.dialogueAnchors?.[0]?.id).toBe(anchorId);
    const frozen = JSON.stringify(project);
    expect(() => planPropRebound(project, command)).toThrow('对白绑定的位移键');
    expect(JSON.stringify(project)).toBe(frozen);
  });

  it('keeps original on a false miss, wrong giver, or an existing receiver ownership switch', () => {
    const { initial, command, receiver } = setup();
    expect(() => planPropRebound(initial, { ...command, intentionalMiss: { ...command.intentionalMiss, passFrame: 5 } }))
      .toThrow('没有越过该手');
    expect(() => planPropRebound(initial, { ...command, intentionalMiss: { ...command.intentionalMiss, clearancePx: 30 } }))
      .toThrow('握点离手不够远');
    const far = ProjectSchema.parse({ ...initial, shots: initial.shots.map(row => row.id !== command.shotId ? row : { ...row,
      layers: row.layers.map(layer => layer.id === receiver.id ? { ...layer, y: layer.y + 420 } : layer),
    }) });
    expect(() => planPropRebound(far, command)).toThrow('只在投影方向越过不算擦过');
    const fallback = ProjectSchema.parse({ ...initial, shots: initial.shots.map(row => row.id !== command.shotId ? row : { ...row,
      layers: row.layers.map(layer => layer.id !== command.layerId ? layer : {
        ...layer, parentAttachment: { target: { kind: 'character-part', partId: randomUUID() },
          ownerLocalFallback: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 } },
      }),
    }) });
    const fallbackLayer = evaluateShotAtTime(fallback.shots.find(row => row.id === command.shotId)!, frameTimeMs(4), fallback).layers
      .find(row => row.id === command.layerId);
    expect(fallbackLayer?.parentAttachmentFallback).toBe(true);
    expect(() => planPropRebound(fallback, command)).toThrow('原始挂接不可精确求值');
    expect(() => planPropRebound(initial, { ...command, intentionalMiss: { ...command.intentionalMiss, releaseFromActorId: undefined } }))
      .toThrow('道具尚有持有者');
    const manual = new LayerService().setParentKey(initial, command.shotId, command.layerId, frameTimeMs(15), receiver.id);
    expect(() => planPropRebound(manual, command)).toThrow('飞行段已有归属切换');
    const digest = 'a'.repeat(64);
    expect(() => planPropRebound({ ...initial, shotFinals: [{ shotId: command.shotId,
      shot: digest, assets: digest, cast: digest, dialogue: digest, scene: digest }] }, command)).toThrow('已定稿');
    expect(initial.shots.find(row => row.id === command.shotId)!.layers.find(row => row.id === command.layerId)?.shotMotion).toBeUndefined();
  });

  it('does not certify a missed prop whose authored fade makes its landing invisible', () => {
    const { initial, command } = setup();
    const withFade = (to: number) => ProjectSchema.parse({ ...initial,
      shots: initial.shots.map(shot => shot.id !== command.shotId ? shot : { ...shot,
        timelineEvents: [...shot.timelineEvents, { id: randomUUID(), layerId: command.layerId, type: 'opacity',
          startMs: frameTimeMs(14), endMs: frameTimeMs(command.landingFrame), from: 1, to, easing: 'linear' }],
      }),
    });
    const faded = withFade(0);
    const shot = faded.shots.find(row => row.id === command.shotId)!;
    const at = (frame: number) => evaluateShotAtTime(shot, frameTimeMs(frame), faded).layers
      .find(row => row.id === command.layerId);
    expect(at(13)).toMatchObject({ visible: true, opacity: 1 });
    expect(at(command.landingFrame)).toMatchObject({ visible: true, opacity: 0 });
    expect(() => planPropRebound(faded, command)).toThrow('落地帧道具不可见');
    expect(shot.layers.find(row => row.id === command.layerId)?.shotMotion).toBeUndefined();
    expect(planPropRebound(withFade(0.5), command)).toMatchObject({ status: 'planned',
      missEvidence: { outcome: 'intentional-miss', ownerAtLanding: null } });
  });

  it('does not certify a miss across a hidden mapped palm while preserving legacy bone-only play', () => {
    const { initial, command, receiver, handPart } = setup();
    const hidden = ProjectSchema.parse({ ...initial, shots: initial.shots.map(shot => shot.id !== command.shotId ? shot : {
      ...shot, layers: shot.layers.map(layer => layer.id !== receiver.id ? layer : {
        ...layer, characterPartOverrides: { ...layer.characterPartOverrides, [handPart]: { visible: false } },
      }),
    }) });
    const boneAt = (project: Project) => evaluateShotAtTime(project.shots.find(row => row.id === command.shotId)!,
      frameTimeMs(command.intentionalMiss.passFrame), project).layers.find(row => row.id === receiver.id)?.characterBonePose
      ?.find(row => row.boneId === command.intentionalMiss.handId)?.world;
    expect(boneAt(hidden)).toEqual(boneAt(initial));
    expect(() => planPropRebound(hidden, command)).toThrow('第 11 帧的已标定手掌不可见');
    const legacy = ProjectSchema.parse({ ...initial, characters: initial.characters.map(character => character.mode !== 'adaptive-parts' ? character : {
      ...character, bones: character.bones?.map(bone => bone.id === command.intentionalMiss.handId ? { ...bone, partId: undefined } : bone),
    }) });
    expect(planPropRebound(legacy, command)).toMatchObject({ status: 'planned', missEvidence: { outcome: 'intentional-miss' } });
  });

  it('checks missed props on the late flight and the frame following landing', () => {
    const { initial, command } = setup();
    const shotWithFade = (fromFrame: number, restoredAt?: number) => ProjectSchema.parse({ ...initial,
      shots: initial.shots.map(shot => shot.id !== command.shotId ? shot : { ...shot,
        timelineEvents: [...shot.timelineEvents,
          { id: randomUUID(), layerId: command.layerId, type: 'opacity',
            startMs: frameTimeMs(fromFrame - 1), endMs: frameTimeMs(fromFrame), from: 1, to: 0, easing: 'linear' },
          ...(restoredAt === undefined ? [] : [{ id: randomUUID(), layerId: command.layerId, type: 'opacity',
            startMs: frameTimeMs(restoredAt) - 1, endMs: frameTimeMs(restoredAt), from: 0, to: 1, easing: 'linear' }]),
        ],
      }),
    });
    const opacityAt = (project: Project, frame: number) => evaluateShotAtTime(
      project.shots.find(row => row.id === command.shotId)!, frameTimeMs(frame), project,
    ).layers.find(row => row.id === command.layerId)?.opacity;
    const gap = shotWithFade(16, command.landingFrame);
    expect(opacityAt(gap, 16)).toBe(0);
    expect(opacityAt(gap, command.landingFrame)).toBe(1);
    expect(() => planPropRebound(gap, command)).toThrow('第 16 帧道具不可见');
    const afterLanding = shotWithFade(command.landingFrame + 1);
    expect(opacityAt(afterLanding, command.landingFrame)).toBe(1);
    expect(opacityAt(afterLanding, command.landingFrame + 1)).toBe(0);
    expect(() => planPropRebound(afterLanding, command)).toThrow('第 21 帧道具不可见');
    expect(afterLanding.shots.find(row => row.id === command.shotId)!.layers
      .find(row => row.id === command.layerId)?.shotMotion).toBeUndefined();
  });

  it('rejects a missing output frame just before landing or after a shifted cut-to-shot grid', () => {
    const { initial, command } = setup();
    const authored = initial.shots.find(row => row.id === command.shotId)!;
    const hide = (model: Project, from: number, to: number) => ProjectSchema.parse({ ...model,
      shots: model.shots.map(shot => shot.id !== command.shotId ? shot : {
        ...shot, timelineEvents: [...shot.timelineEvents,
          { id: randomUUID(), layerId: command.layerId, type: 'visibility', startMs: from, endMs: from, visible: false },
          { id: randomUUID(), layerId: command.layerId, type: 'visibility', startMs: to, endMs: to, visible: true },
        ],
      }),
    });
    const assertMissing = (project: Project, frame: number, localMs: number) => {
      const at = mapProjectTime(project, exportFrameTimeMs(frame, project.fps));
      expect(at.shotLocalTimeMs).toBe(localMs);
      const sample = evaluateFormalExportFrame(project, at.shot!, at.shotLocalTimeMs, []).evaluatedShot;
      expect(sample.layers.some(row => row.id === command.layerId && row.visible)).toBe(false);
      const snapshot = JSON.stringify(project);
      expect(() => planPropRebound(project, command)).toThrow(`成片第 ${frame} 帧道具不可见`);
      expect(JSON.stringify(project)).toBe(snapshot);
    };
    const full = ProjectSchema.parse({ ...initial, shots: [authored] });
    expect(command.landingFrame).toBe(20);
    expect(frameTimeMs(19)).toBe(792);
    assertMissing(hide(full, 760, 792), 19, 791);
    const leader = { ...authored, id: randomUUID(), durationMs: 525, layers: [], backgroundLayerId: null,
      timelineEvents: [], audioClips: [], dialogues: [] };
    const shifted = ProjectSchema.parse({ ...full, shots: [leader, authored] });
    expect(planPropRebound(shifted, command)).toMatchObject({ missEvidence: { outcome: 'intentional-miss' } });
    assertMissing(hide(shifted, 848, 852), 33, 850);
    const sequenceId = randomUUID();
    const splitAt = (cut: number, rate: number) => ProjectSchema.parse({ ...shifted, activeEditorialSequenceId: sequenceId,
      editorialSequences: [{ id: sequenceId, name: '落地后继续同一个镜头', occurrences: [
        { id: randomUUID(), shotId: leader.id, sourceInMs: 0, sourceOutMs: 525 },
        { id: randomUUID(), shotId: authored.id, sourceInMs: 0, sourceOutMs: cut },
        { id: randomUUID(), shotId: authored.id, sourceInMs: cut, sourceOutMs: authored.durationMs, rate },
      ] }],
    });
    const split = splitAt(875, 1);
    expect(planPropRebound(split, command)).toMatchObject({ missEvidence: { outcome: 'intentional-miss' } });
    assertMissing(hide(split, 881, 909), 34, 891);
    assertMissing(hide(splitAt(833, 2), 948, 950), 34, 949);
    const betweenNativeFrames = hide(full, 799, 801);
    expect(planPropRebound(betweenNativeFrames, command)).toMatchObject({ missEvidence: { outcome: 'intentional-miss' } });
    for (const outputFps of [30, 60] as const) {
      const frame = outputFps * 4 / 5;
      expect(exportFrameTimeMs(frame, outputFps)).toBe(800);
      expect(() => planPropRebound(betweenNativeFrames, { ...command, outputFps })).toThrow('成片第 ' + frame + ' 帧道具不可见');
    }

  });

  it('uses the same exact miss proof in formal preview and applies as one undoable edit', () => {
    const { initial, command } = setup();
    const { shotId, ...input } = command;
    editorProjectStore.open('prop-miss.pandastage', initial);
    try {
      const snapshot = editorProjectStore.getSnapshot()!;
      const session = { sessionId: randomUUID(), projectId: initial.id, instanceId: editorProjectStore.getProjectInstanceId()! };
      let preview: Project | undefined;
      const run = (name: 'prop.rebound.plan' | 'prop.rebound.apply') =>
        executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
          requestId: randomUUID(), sessionId: session.sessionId, deadlineMs: Date.now() + 5000, appVersion: 'test',
          command: { name, session, shotId, expectedRevision: snapshot.revision, input,
            ...(name === 'prop.rebound.plan' && { previewInEditor: true }) },
        }), candidate => { preview = candidate; return true; });
      expect(run('prop.rebound.plan')).toMatchObject({ ok: true, data: { status: 'planned', previewed: true,
        missEvidence: { outcome: 'intentional-miss', ownerAtLanding: null } } });
      expect(preview).toBeDefined();
      expect(editorProjectStore.getSnapshot()).toBe(snapshot);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
      expect(run('prop.rebound.apply')).toMatchObject({ ok: true, data: { status: 'applied', revision: snapshot.revision + 1,
        missEvidence: { outcome: 'intentional-miss', ownerAtLanding: null } } });
      expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(preview!.shots);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
      expect(run('prop.rebound.apply')).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
      expect(editorProjectStore.undo()).toBe(true);
      expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(snapshot.project.shots);
    } finally { editorProjectStore.clear(); }
  });

});
