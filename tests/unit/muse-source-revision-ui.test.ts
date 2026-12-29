// @vitest-environment happy-dom
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ProjectService } from '../../src/main/services/ProjectService';
import { forkVerticalCut } from '../../src/domain/services/VerticalCutService';
import { planMusePropRevision, withdrawMusePropRevision } from '../../src/domain/scene/musePropRevision';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { applyMuseCausalShorten, planMuseCausalShorten, withdrawMuseCausalShorten } from '../../src/domain/scene/museCausalCut';
import { DesktopAutomationCommandSchema, DesktopAutomationRendererRequestSchema, DesktopRehearsalWorkbenchCommandSchema, type DesktopRehearsalWorkbenchCommand, type DesktopAutomationResult } from '../../src/shared/desktop-automation-api';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { ProjectSchema } from '../../src/domain';
import { MuseCausalCutReceiptSchema } from '../../src/domain/models/museAdaptation';
import { readMuseAdaptation } from '../../src/domain/scene/museAdaptation';
import * as museAdaptationScene from '../../src/domain/scene/museAdaptation';
import { planMuseCausalBinding, confirmMuseCausalBinding, withdrawMuseCausalBinding } from '../../src/domain/scene/museCausalBinding';
import { stableReceiptJson } from '../../src/domain/scene/stable-receipt-json';
import { GenesisScriptUpdatePanel } from '../../src/renderer/features/shots/GenesisScriptUpdatePanel';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject, IDS } from './domain/testProject';

function revisionFixture() {
  const base = buildProject(), sourceId = crypto.randomUUID(), workId = crypto.randomUUID(), lineId = crypto.randomUUID();
  const manualProp = crypto.randomUUID(), propAsset = crypto.randomUUID();
  const sequenceId = crypto.randomUUID(), occurrenceId = crypto.randomUUID(), duplicateOccurrenceId = crypto.randomUUID();
  const at = { chapter: '第80章', start: 80, end: 80 };
  const line = { id: lineId, characterId: IDS.character, voiceProfileId: IDS.voiceProfile, subtitleStyleId: IDS.subtitle,
    startMs: 100, endMs: 300, text: '账本。' };
  const originalProp = { ...base.shots[0]!.layers.find(row => row.id === IDS.layerAsset)!, name: '旧账本', source: { kind: 'asset' as const, assetId: propAsset } };
  const shot = { ...base.shots[0]!, dialogues: [line], layers: base.shots[0]!.layers.map(row => row.id === originalProp.id ? originalProp : row) };
  const project = ProjectSchema.parse({ ...base, assets: [...base.assets, { ...base.assets[0]!, id: propAsset, kind: 'image', usage: 'prop', name: '账本', sha256: 'a'.repeat(64) }],
    shots: [{ ...shot, layers: [...shot.layers, { ...originalProp, id: manualProp, name: '后来手加道具', zIndex: 40 }] }],
    editorialSequences: [{ id: sequenceId, name: '重复出镜', occurrences: [
      { id: occurrenceId, shotId: shot.id, sourceInMs: 0, sourceOutMs: 500 },
      { id: duplicateOccurrenceId, shotId: shot.id, sourceInMs: 0, sourceOutMs: 500 },
    ] }],
    genesisScriptSources: [{ id: sourceId, name: '旧剧本', shots: [{ shotId: shot.id, scriptName: shot.name, name: shot.name,
      durationMs: shot.durationMs, stagingIntent: '旧走位', layerIds: shot.layers.map(row => row.id),
      dialogues: [{ dialogueId: lineId, text: line.text, startMs: line.startMs, endMs: line.endMs, characterId: line.characterId,
        snapshot: stableReceiptJson(line) }], performances: [], snapshot: stableReceiptJson(shot) }],
      adaptation: { workId, version: 'V1', title: '原著', readThrough: at,
        excerpts: [{ key: 'ledger', at, text: '她翻出账本。' }, { key: 'second', at, text: '她走向门口。' }, { key: 'third', at, text: '屋里有灯。' }], claims: [{ key: 'fact', kind: 'fact', sourceKeys: ['ledger'], text: '父亲曾来修表' }],
        clues: [{ key:'clue', text:'旧表刻痕', claimKeys:['fact'], occurred:35, sourceReveal:80, adaptationRevealMs:900,
          knowledge: [{actor:'妹妹',atMs:500,opportunity:'看到怀表'}],cues:[
            { channel:'dialogue', atMs:200, reference:'作者选择本句', disposition:'check' },
            { channel:'picture', atMs:700, reference:'第二出镜道具', disposition:'intentional-early' },
          ] }],
        links: [{ block: 1, dialogueOrdinal: 1, sourceKeys: ['ledger'], clueKeys: ['clue'], action: 'keep', reason: '保留原句' }] },
      adaptationBindings: [{ index: 0, shotId: shot.id, dialogueId: lineId }],
      originalPictureAssets: [{ shotId: shot.id, layerId: originalProp.id, assetId: propAsset, sha256: 'a'.repeat(64) }],
    }] });
  const causal = { sourceVersion: 'V1', sequenceId, affectedOccurrenceIds: [duplicateOccurrenceId], operation: 'delete-scene' as const,
    bindings: [
      { clueKey: 'clue', cueIndex: 0, occurrenceId, shotId: shot.id, takeId: null, targetId: lineId,
        role: 'knowledge' as const, mustKeep: true, reason: '作者明确选择这句' },
      { clueKey: 'clue', cueIndex: 1, occurrenceId: duplicateOccurrenceId, shotId: shot.id, takeId: null, targetId: originalProp.id,
        role: 'payoff' as const, mustKeep: true, reason: '作者选择第二次出镜道具' },
    ] };
  const causalQuery = {kind:'script-source' as const, sourceId, causalReview: causal};
  const simpleShot = { ...project.shots[0]!, timelineEvents: [], layers: project.shots[0]!.layers.map(layer =>
    ({ ...layer, locked: false, shotMotion: undefined })), audioClips: [], dialogueAnchors: [], effectCues: [] };
  const canonical = ProjectSchema.parse({ ...project, shots: [simpleShot] });
  const simple = ProjectSchema.parse({ ...canonical, genesisScriptSources: project.genesisScriptSources!.map(row =>
    ({ ...row, shots: row.shots.map(entry => ({ ...entry, snapshot: stableReceiptJson(canonical.shots[0]!) })) })) });
  // Original cue in a unique, static repair-shop tail; explicit earlier same
  // registered object, not duplicate Shot or inferred name. Immutable original
  // chapter 35/80 clues and intentional-early disposition survive.
  const tailShotId=crypto.randomUUID(),tailLayerId=crypto.randomUUID();
  const tailShot=ProjectSchema.parse({...canonical,shots:[{...canonical.shots[0]!,id:tailShotId,name:'修表铺',
    backgroundLayerId:null,layers:[{...canonical.shots[0]!.layers.find(row=>row.id===originalProp.id)!,id:tailLayerId}],
    dialogues:[],audioClips:[],timelineEvents:[]}],editorialSequences:undefined,genesisScriptSources:undefined}).shots[0]!;
  const uniqueTail=ProjectSchema.parse({...simple,shots:[...simple.shots,tailShot],
    editorialSequences:simple.editorialSequences!.map(row=>({...row,occurrences:row.occurrences.map(occ=>occ.id===duplicateOccurrenceId?
      {...occ,shotId:tailShotId}:occ)})),
    genesisScriptSources:simple.genesisScriptSources!.map(row=>({...row,shots:[...row.shots,{...row.shots[0]!,shotId:tailShotId,
      name:tailShot.name,scriptName:tailShot.name,layerIds:[tailLayerId],dialogues:[],snapshot:stableReceiptJson(tailShot)}],
      originalPictureAssets:[...row.originalPictureAssets!,{shotId:tailShotId,layerId:tailLayerId,assetId:propAsset,sha256:'a'.repeat(64)}],
      adaptation:{...row.adaptation!,clues:row.adaptation!.clues.map(clue=>({...clue,adaptationRevealMs:400,
        knowledge:clue.knowledge.map(knowledge=>({...knowledge,atMs:300}))})),
        links:[...row.adaptation!.links,{block:2,sourceKeys:['ledger'],clueKeys:['clue'],action:'keep',reason:'明确画面证据'}]},
      adaptationBindings:[...row.adaptationBindings!,{index:1,shotId:tailShotId}]}))});
  const oldTail={...causal.bindings[1]!,shotId:tailShotId,targetId:tailLayerId,role:'prop' as const};
  const tailConfirmation={sourceId,sourceVersion:'V1',sequenceId,operationId:crypto.randomUUID(),binding:oldTail};
  const originalTailProof=planMuseCausalBinding(uniqueTail,tailConfirmation);
  const confirmedTail=confirmMuseCausalBinding(uniqueTail,tailConfirmation,originalTailProof.proof).project;
  const migrationReview={...causal,bindings:[causal.bindings[0]!]};
  const migrationRequest={sourceId,operationId:crypto.randomUUID(),review:migrationReview,removeOccurrence:true as const,
    migration:{bindingOperationId:tailConfirmation.operationId,target:{...oldTail,shotId:shot.id,occurrenceId,targetId:originalProp.id},atMs:300}};
  // Explicit original-version prop cue, one isolated occurrence and a separately
  // registered same-size replacement: native feasibility without a Project write.
  const replacementAsset = crypto.randomUUID(), thirdAsset = crypto.randomUUID(), boundPropId = crypto.randomUUID();
  const prop = { ...simpleShot.layers.find(row => row.id === originalProp.id)!, source: { kind: 'asset' as const, assetId: propAsset } };
  const intendedShot = { ...simpleShot, layers: [simpleShot.layers.find(row => row.id === simpleShot.backgroundLayerId)!, prop, { ...prop, id: manualProp, zIndex: 40 }, { ...prop, id: boundPropId, name: '第二原著道具', zIndex: 41 }] };
  const rawPropCandidate = ProjectSchema.parse({ ...project,
    assets: [...project.assets.map(row => row.id === propAsset ? { ...row, sha256: 'a'.repeat(64) } : row),
      { ...project.assets.find(row => row.id === propAsset)!, id: replacementAsset, sha256: 'b'.repeat(64) },
      { ...project.assets.find(row => row.id === propAsset)!, id: thirdAsset, sha256: 'c'.repeat(64) }],
    shots: [intendedShot], editorialSequences: [{ id: sequenceId, name: '单次出镜', occurrences: [
      { id: duplicateOccurrenceId, shotId: shot.id, sourceInMs: 0, sourceOutMs: 500 },
    ] }],
    genesisScriptSources: project.genesisScriptSources!.map(row => ({ ...row, adaptation: {
      ...row.adaptation!, clues: row.adaptation!.clues.map(clue => ({ ...clue, cues: clue.cues.map(cue => ({ ...cue, atMs: 200 })) })) } })),
  });
  const propProject = ProjectSchema.parse({ ...rawPropCandidate, genesisScriptSources: rawPropCandidate.genesisScriptSources!.map(row =>
    ({ ...row, shots: row.shots.map(entry => ({ ...entry, layerIds: [...entry.layerIds, boundPropId], snapshot: stableReceiptJson(rawPropCandidate.shots[0]!) })) })) });
  const propRequest = { compare: { workId, version: 'V2', replacements: [{ key: 'ledger', at, text: '她翻出收据。' }], removedKeys: [] },
    causalReview: { ...causal, bindings: [{ ...causal.bindings[0]!, occurrenceId: duplicateOccurrenceId }, { ...causal.bindings[1]!, role: 'prop' as const }] },
    occurrenceId: duplicateOccurrenceId, targetId: prop.id, sourceAssetId: propAsset, replacementAssetId: replacementAsset };
  const adoptionRequest = { sourceId, operationId: crypto.randomUUID(), review: propRequest };
  const laterRequest = { sourceId, operationId: crypto.randomUUID(), review: { ...propRequest, baseVersion: 'V2', sourceAssetId: replacementAsset,
    replacementAssetId: thirdAsset, compare: { ...propRequest.compare, version: 'V3', replacements: [{ key: 'ledger', at, text: '她翻出新的凭证。' }] } } };
  const request = { sourceId, review: causal, operationId: crypto.randomUUID(), sourceOutMs: 450 };
  return {
    sourceId, workId, lineId, manualProp, propAsset, sequenceId, occurrenceId, duplicateOccurrenceId,
    at, line, shot, originalProp, project, causal, causalQuery, simple, uniqueTail, oldTail, tailConfirmation,
    originalTailProof, confirmedTail, migrationReview, migrationRequest, replacementAsset, thirdAsset,
    boundPropId, prop, propProject, propRequest, adoptionRequest, laterRequest, request,
  };
}

it('persists verified bindings, migrated cues, prop editions and cuts and protects other edits on withdrawal', async () => {
  const {
    sourceId, lineId, manualProp, propAsset, sequenceId, occurrenceId, duplicateOccurrenceId, at, line, shot,
    project, causal, causalQuery, simple, uniqueTail, oldTail, tailConfirmation, originalTailProof, confirmedTail,
    migrationReview, migrationRequest, replacementAsset, thirdAsset, boundPropId, prop, propProject, propRequest,
    adoptionRequest, laterRequest, request,
  } = revisionFixture();
  onTestFinished(() => editorProjectStore.clear());
  const original = structuredClone(project);
  editorProjectStore.open('causal-binding.pandastage', project);
  const bindSession = crypto.randomUUID();
  const bindRequest = {sourceId,sourceVersion:'V1',sequenceId,operationId:crypto.randomUUID(),binding:causal.bindings[0]!};
  const bindingCall = (action:unknown,name='script.causal-binding') => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    sessionId:bindSession, requestId:crypto.randomUUID(), appVersion:'test',deadlineMs:Date.now()+5000,
    command:{name,expectedRevision:editorProjectStore.getSnapshot()!.revision,
      session:{sessionId:bindSession,projectId:project.id,instanceId:editorProjectStore.getProjectInstanceId()!},action},
  }),()=>false);
  const plan = bindingCall({kind:'plan',request:bindRequest});
  expect(plan).toMatchObject({ok:true,data:{status:'preview-only'}});
  if (!plan.ok) throw Error(plan.message);
  const proof = (plan.data as {receipt:{proof:string}}).receipt.proof;
  const confirmation = {kind:'confirm',request:bindRequest,expectedProof:proof,confirm:true};
  expect(bindingCall(confirmation)).toMatchObject({ok:false});
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  expect(bindingCall(confirmation,'script.causal-binding.verified')).toMatchObject({ok:true,data:{status:'confirmed'}});
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  expect(bindingCall(confirmation,'script.causal-binding.verified')).toMatchObject({ok:true});
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  const bound = editorProjectStore.getSnapshot()!.project;
  const omitted = {...causalQuery,causalReview:{...causal,bindings:[causal.bindings[1]!]}};
  expect(readMuseAdaptation(bound,omitted)!.causalReview!.rows).toMatchObject([
    {confirmationId:bindRequest.operationId,status:'located',mustKeep:true},{status:'located'}]);
  const override = {...causalQuery,causalReview:{...causal,bindings:[{...causal.bindings[0]!,mustKeep:false}]}};
  expect(readMuseAdaptation(bound,override)!.causalReview!.rows).toMatchObject([{mustKeep:true,confirmationId:bindRequest.operationId}]);
  const bindingEdited = ProjectSchema.parse({...bound,shots:bound.shots.map(row=>({...row,dialogues:row.dialogues.map(line =>
    line.id===lineId ? {...line,text:'changed native dialogue'} : line)}))});
  expect(readMuseAdaptation(bindingEdited,omitted)!.causalReview).toMatchObject({rows:[{confirmationId:bindRequest.operationId,status:'unknown'},{status:'located'}],
    unresolved:[{clueKey:'clue',cueIndex:0}]});
  const bindingDir = await mkdtemp(path.join(tmpdir(),'panda-causal-binding-'));
  try {
    let initialId = true;
    const service = new ProjectService({createId:()=>{if(initialId){initialId=false;return bound.id;}return crypto.randomUUID();}});
    const root=path.join(bindingDir,'binding.pandastage');
    await service.create(root,{name:'binding'});
    await service.save(root,bound);
    const reopened=(await service.openReadOnly(root)).project;
    expect(readMuseAdaptation(reopened,omitted)!.causalReview!.rows[0]).toMatchObject({confirmationId:bindRequest.operationId,status:'located'});
  } finally { await rm(bindingDir,{recursive:true,force:true}); }
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()!.project.genesisScriptSources![0]!.causalBindings).toBeUndefined();
  expect(editorProjectStore.redo()).toBe(true);
  expect(bindingCall({kind:'withdraw',sourceId,operationId:bindRequest.operationId,confirm:true})).toMatchObject({ok:true});
  expect(editorProjectStore.getSnapshot()!.project.genesisScriptSources![0]!.causalBindings).toEqual([]);
  expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(project.shots);
  editorProjectStore.clear();

  expect(()=>planMuseCausalShorten(confirmedTail,{...migrationRequest,migration:undefined})).toThrow();
  expect(()=>planMuseCausalShorten(confirmedTail,{...migrationRequest,migration:{...migrationRequest.migration,
    target:{...migrationRequest.migration.target,targetId:manualProp}}})).toThrow();
  // Visual foreshadowing permission does not allow moving a character's
  // knowledge before the retained knowledge opportunity (300ms).
  const knowledgeConfirmation={...tailConfirmation,binding:{...oldTail,role:'knowledge' as const}};
  const knowledgeProof=planMuseCausalBinding(uniqueTail,knowledgeConfirmation);
  const knowledgeTail=confirmMuseCausalBinding(uniqueTail,knowledgeConfirmation,knowledgeProof.proof).project;
  expect(()=>planMuseCausalShorten(knowledgeTail,{...migrationRequest,migration:{...migrationRequest.migration,
    target:{...migrationRequest.migration.target,role:'knowledge'},atMs:100}})).toThrow(/无法保留独有末场/);
  const planMigration=planMuseCausalShorten(confirmedTail,migrationRequest);
  for (const role of ['knowledge','payoff','motivation'] as const) {
    const receipt=structuredClone(planMigration.receipt);
    receipt.request.migration!.target.role=role;
    receipt.bindingMigration!.before.request.binding.role=role;
    receipt.bindingMigration!.after.request.binding.role=role;
    expect(MuseCausalCutReceiptSchema.safeParse(receipt).success).toBe(false);
  }
  expect(planMigration.project.editorialSequences![0]!.occurrences).toHaveLength(1);
  expect(planMigration.project.shots).toEqual(confirmedTail.shots);
  expect(planMigration.project.genesisScriptSources![0]!.adaptation).toEqual(confirmedTail.genesisScriptSources![0]!.adaptation);
  expect(planMigration.receipt.bindingMigration).toMatchObject({before:{atMs:700},after:{atMs:300}});
  const afterMigration=readMuseAdaptation(planMigration.project,{kind:'script-source',sourceId,
    causalReview:{...migrationReview,affectedOccurrenceIds:[occurrenceId]}})!.causalReview!;
  expect(afterMigration.unresolved).toEqual([]);
  expect(afterMigration.rows).toMatchObject([{status:'located',confirmationId:tailConfirmation.operationId,atMs:300},
    {status:'located',atMs:200}]);
  editorProjectStore.open('causal-migrate.pandastage',confirmedTail);
  const migrationSession=crypto.randomUUID();
  const migrationCall=(action:unknown,name='script.causal-cut')=>executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    sessionId:migrationSession,requestId:crypto.randomUUID(),appVersion:'test',deadlineMs:Date.now()+5000,
    command:{name,expectedRevision:editorProjectStore.getSnapshot()!.revision,session:{sessionId:migrationSession,
      projectId:confirmedTail.id,instanceId:editorProjectStore.getProjectInstanceId()!},action}}),()=>false);
  const migrationApply={kind:'apply',request:migrationRequest,expectedDigest:planMigration.receipt.beforeDigest};
  expect(migrationCall(migrationApply)).toMatchObject({ok:false});
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  expect(migrationCall(migrationApply,'script.causal-cut.verified')).toMatchObject({ok:true,data:{status:'applied'}});
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  expect(migrationCall(migrationApply,'script.causal-cut.verified')).toMatchObject({ok:true});
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  const migrated=editorProjectStore.getSnapshot()!.project;
  const migrationDir=await mkdtemp(path.join(tmpdir(),'panda-migration-'));
  try {
    let initialId=true;
    const service=new ProjectService({createId:()=>{if(initialId){initialId=false;return migrated.id;}return crypto.randomUUID();}});
    const root=path.join(migrationDir,'migrated.pandastage');
    await service.create(root,{name:'migrated'});await service.save(root,migrated);
    const restored=withdrawMuseCausalShorten((await service.openReadOnly(root)).project,sourceId,migrationRequest.operationId);
    expect(restored.editorialSequences).toEqual(confirmedTail.editorialSequences);
    expect(restored.genesisScriptSources![0]!.causalBindings).toEqual([originalTailProof]);
  } finally {await rm(migrationDir,{recursive:true,force:true});}
  expect(editorProjectStore.undo()).toBe(true);
  expect(editorProjectStore.getSnapshot()!.project.genesisScriptSources![0]!.causalBindings).toEqual([originalTailProof]);
  editorProjectStore.clear();

  const beforeProp = stableReceiptJson(propProject);
  // A completely independent original source B can confirm and withdraw a
  // dialogue while A has a native prop revision. That metadata must not
  // invalidate A's exact native reversal or be deleted by it.
  const independentShotId = crypto.randomUUID(), independentSourceId = crypto.randomUUID(),
    independentSequenceId = crypto.randomUUID(), independentOccurrenceId = crypto.randomUUID(), independentLineId = crypto.randomUUID();
  const independentShot = {...propProject.shots[0]!,id:independentShotId,backgroundLayerId:null,
    layers:[],dialogues:[{...line,id:independentLineId}]};
  const independentSource = {...propProject.genesisScriptSources![0]!,id:independentSourceId,
    shots:[{...propProject.genesisScriptSources![0]!.shots[0]!,shotId:independentShotId,layerIds:[],
      dialogues:[{...propProject.genesisScriptSources![0]!.shots[0]!.dialogues[0]!,dialogueId:independentLineId}],
      snapshot:stableReceiptJson(independentShot)}],
    adaptationBindings:[{index:0,shotId:independentShotId,dialogueId:independentLineId}], originalPictureAssets:[]};
  const multiSource = ProjectSchema.parse({...propProject,shots:[...propProject.shots,independentShot],
    genesisScriptSources:[...propProject.genesisScriptSources!,independentSource],
    editorialSequences:[...propProject.editorialSequences!,{id:independentSequenceId,name:'另一来源',occurrences:[
      {id:independentOccurrenceId,shotId:independentShotId,sourceInMs:0,sourceOutMs:500}]}]});
  // A prop revision requires all its own cues, not unrelated source B cues.
  const detachedRevision = {sourceId,operationId:crypto.randomUUID(),review:propRequest};
  const detachedPlan = planMusePropRevision(multiSource,detachedRevision);
  const independentBinding = {sourceId:independentSourceId,sourceVersion:'V1',sequenceId:independentSequenceId,
    operationId:crypto.randomUUID(),binding:{...causal.bindings[0]!,shotId:independentShotId,
      occurrenceId:independentOccurrenceId,targetId:independentLineId}};
  const independentProof = planMuseCausalBinding(detachedPlan.project,independentBinding);
  const boundIndependent = confirmMuseCausalBinding(detachedPlan.project,independentBinding,independentProof.proof).project;
  const restoredA = withdrawMusePropRevision(boundIndependent,sourceId,detachedRevision.operationId);
  expect(restoredA.shots).toEqual(multiSource.shots);
  expect(restoredA.genesisScriptSources![1]!.causalBindings).toEqual([independentProof]);
  const removedIndependent = withdrawMuseCausalBinding(boundIndependent,independentSourceId,independentBinding.operationId);
  expect(withdrawMusePropRevision(removedIndependent,sourceId,detachedRevision.operationId).shots).toEqual(multiSource.shots);

  const comparison = readMuseAdaptation(propProject, { kind: 'script-source', sourceId, propRevisionReview: propRequest })!.propRevisionReview!;
  expect(comparison).toMatchObject({ status: 'native-candidate-unverified', applied: false, mediaFilesChecked: false,
    candidate: { source: { assetId: replacementAsset } }, impactedClues: ['clue'],
    unboundSameName: [{ shotId: shot.id, layerId: manualProp }] });
  expect(stableReceiptJson(propProject)).toBe(beforeProp);
  const manualChanged = ProjectSchema.parse({ ...propProject, shots: propProject.shots.map(row =>
    ({ ...row, layers: row.layers.map(layer => layer.id === prop.id ? { ...layer, name: 'later manual edit' } : layer) })) });
  expect(readMuseAdaptation(manualChanged, { kind: 'script-source', sourceId, propRevisionReview: propRequest })!.propRevisionReview)
    .toMatchObject({ status: 'preserve-original', applied: false });
  expect(() => readMuseAdaptation(propProject, { kind: 'script-source', sourceId,
    propRevisionReview: { ...propRequest, targetId: manualProp } })).toThrow(/明确绑定/);
  editorProjectStore.open('prop-candidate.pandastage', propProject);
  const propSnapshot = editorProjectStore.getSnapshot()!;
  const propSession = crypto.randomUUID();
  expect(executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    sessionId: propSession, requestId: crypto.randomUUID(), appVersion: 'test', deadlineMs: Date.now() + 5000,
    command: { name: 'query', snapshot: { sessionId: propSession, projectId: propProject.id, instanceId: editorProjectStore.getProjectInstanceId()!, revision: propSnapshot.revision }, target: { kind: 'script-source', sourceId, propRevisionReview: propRequest } },
  }), () => false)).toMatchObject({ ok: true, data: { propRevisionReview: { status: 'native-candidate-unverified', applied: false } } });
  expect(editorProjectStore.getSnapshot()).toBe(propSnapshot);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  const runProp = (action: unknown, name = 'script.prop-revision') => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    sessionId: propSession, requestId: crypto.randomUUID(), appVersion: 'test', deadlineMs: Date.now() + 5000,
    command: { name, expectedRevision: editorProjectStore.getSnapshot()!.revision,
      session: { sessionId: propSession, projectId: propProject.id, instanceId: editorProjectStore.getProjectInstanceId()! }, action },
  }), () => false);
  const previewProp = runProp({ kind: 'plan', request: adoptionRequest });
  expect(previewProp).toMatchObject({ ok: true, data: { status: 'preview-only' } });
  if (!previewProp.ok) throw Error(previewProp.message);
  const expectedDigest = (previewProp.data as { receipt: { beforeDigest: string } }).receipt.beforeDigest;
  const applyProp = { kind: 'apply', request: adoptionRequest, expectedDigest, confirm: true };
  expect(runProp(applyProp)).toMatchObject({ ok: false });
  expect(DesktopAutomationCommandSchema.safeParse({ name: 'script.prop-revision.verified', action: applyProp,
    expectedRevision: propSnapshot.revision, session: { sessionId: propSession, projectId: propProject.id,
      instanceId: editorProjectStore.getProjectInstanceId()! } }).success).toBe(false);
  expect(editorProjectStore.getSnapshot()).toBe(propSnapshot);
  expect(runProp(applyProp, 'script.prop-revision.verified')).toMatchObject({ ok: true, data: { status: 'applied' } });
  const adoptedProp = editorProjectStore.getSnapshot()!.project;
  expect(ProjectSchema.parse(JSON.parse(JSON.stringify(adoptedProp))).genesisScriptSources![0]!.propRevisions).toEqual(adoptedProp.genesisScriptSources![0]!.propRevisions);
  expect(adoptedProp.shots[0]!.layers.find(row => row.id === prop.id)?.source).toEqual({ kind: 'asset', assetId: replacementAsset });
  expect(adoptedProp.shots[0]!.layers.find(row => row.id === manualProp)?.source).toEqual({ kind: 'asset', assetId: propAsset });
  expect(adoptedProp.genesisScriptSources![0]!.adaptation!.version).toBe('V1');
  expect(adoptedProp.genesisScriptSources![0]!.propRevisions?.[0]?.request.review.compare.version).toBe('V2');
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  expect(runProp(applyProp, 'script.prop-revision.verified')).toMatchObject({ ok: true });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  const planLater = runProp({ kind: 'plan', request: laterRequest });
  expect(planLater).toMatchObject({ ok: true, data: { status: 'preview-only' } });
  if (!planLater.ok) throw Error(planLater.message);
  const applyLater = { kind: 'apply', request: laterRequest, expectedDigest: (planLater.data as { receipt: { beforeDigest: string } }).receipt.beforeDigest, confirm: true };
  expect(runProp(applyLater, 'script.prop-revision.verified')).toMatchObject({ ok: true, data: { status: 'applied' } });
  expect(editorProjectStore.getSnapshot()!.project.genesisScriptSources![0]!.propRevisions?.map(row => row.request.review.compare.version)).toEqual(['V2', 'V3']);
  const currentChain = editorProjectStore.getSnapshot()!.project;
  const missingPrior = ProjectSchema.parse({ ...currentChain, genesisScriptSources: currentChain.genesisScriptSources!.map(row =>
    ({ ...row, propRevisions: row.propRevisions?.slice(1) })) });
  expect(() => withdrawMusePropRevision(missingPrior, sourceId, laterRequest.operationId)).toThrow(/基线/);

  const directV3Other = { sourceId, operationId: crypto.randomUUID(), review: { ...propRequest, targetId: boundPropId,
    replacementAssetId: thirdAsset, compare: laterRequest.review.compare,
    causalReview: { ...propRequest.causalReview, bindings: propRequest.causalReview.bindings.map(row =>
      row.role === 'prop' ? { ...row, targetId: boundPropId } : row) } } };
  // Work-wide edition evidence: V1→V3 does not equal the established V1→V2→V3
  // chain, even if the requested V3 delta text is identical.
  expect(runProp({ kind: 'plan', request: directV3Other })).toMatchObject({ ok: false, message: expect.stringContaining('来源版本') });
  expect(runProp(applyProp, 'script.prop-revision.verified')).toMatchObject({ ok: false });
  expect(runProp(applyLater, 'script.prop-revision.verified')).toMatchObject({ ok: true });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(2);
  expect(runProp({ kind: 'withdraw', sourceId, operationId: adoptionRequest.operationId, confirm: true }, 'script.prop-revision.verified')).toMatchObject({ ok: false });
  expect(runProp({ kind: 'withdraw', sourceId, operationId: laterRequest.operationId, confirm: true }, 'script.prop-revision.verified')).toMatchObject({ ok: true });
  expect(stableReceiptJson(editorProjectStore.getSnapshot()!.project)).toBe(stableReceiptJson(adoptedProp));
  // The other instance is not inferred by its shared asset/name; it can be
  // adopted only with a newly explicit valid binding and the same V2 evidence.
  const otherRequest = { sourceId, operationId: crypto.randomUUID(), review: { ...propRequest, targetId: boundPropId,
    causalReview: { ...propRequest.causalReview, bindings: propRequest.causalReview.bindings.map(row =>
      row.role === 'prop' ? { ...row, targetId: boundPropId } : row) } } };
  expect(runProp({ kind: 'plan', request: { ...otherRequest, review: { ...otherRequest.review,
    compare: { ...otherRequest.review.compare, replacements: [{ key: 'ledger', at, text: '矛盾的同版。' }] } } } })).toMatchObject({ ok: false });
  const otherPlan = runProp({ kind: 'plan', request: otherRequest });
  if (!otherPlan.ok) throw Error(otherPlan.message);
  const applyOther = { kind: 'apply', request: otherRequest, expectedDigest: (otherPlan.data as { receipt: { beforeDigest: string } }).receipt.beforeDigest, confirm: true };
  expect(runProp(applyOther, 'script.prop-revision.verified')).toMatchObject({ ok: true, data: { status: 'applied' } });
  expect(runProp(applyProp, 'script.prop-revision.verified')).toMatchObject({ ok: true });
  const two = editorProjectStore.getSnapshot()!.project;
  expect(two.shots[0]!.layers.find(row => row.id === boundPropId)?.source).toEqual({ kind: 'asset', assetId: replacementAsset });
  expect(two.genesisScriptSources![0]!.propRevisions?.map(row => row.request.review.targetId)).toEqual([prop.id, boundPropId]);
  // Save/read the actual native project file, not just a JSON clone.
  const dir = await mkdtemp(path.join(tmpdir(), 'panda-prop-versions-'));
  try {
    let firstId = true;
    const service = new ProjectService({ createId: () => {
      if (firstId) { firstId = false; return two.id; }
      return crypto.randomUUID();
    } });
    const root = path.join(dir, 'revision.pandastage');
    await service.create(root, { name: '版本链' });
    await service.save(root, two);
    const reopened = (await service.openReadOnly(root)).project;
    expect(reopened.genesisScriptSources![0]!.propRevisions).toEqual(two.genesisScriptSources![0]!.propRevisions);
    const reverted = withdrawMusePropRevision(reopened, sourceId, otherRequest.operationId);
    expect(reverted.shots).toEqual(adoptedProp.shots);
    expect(reverted.genesisScriptSources![0]!.propRevisions).toEqual(adoptedProp.genesisScriptSources![0]!.propRevisions);
  } finally { await rm(dir, { recursive: true, force: true }); }

  // Independent hand edit is protected; never restore through an uncertain stack.
  editorProjectStore.editProject(value => ProjectSchema.parse({ ...value, shots: value.shots.map(row => ({ ...row,
    layers: row.layers.map(layer => layer.id === prop.id ? { ...layer, x: layer.x + 1 } : layer), })) }), '独立手修');
  const edited = editorProjectStore.getSnapshot()!;
  expect(runProp({ kind: 'withdraw', sourceId, operationId: otherRequest.operationId, confirm: true }, 'script.prop-revision.verified')).toMatchObject({ ok: false });
  expect(editorProjectStore.getSnapshot()).toBe(edited);
  expect(editorProjectStore.undo()).toBe(true);
  expect(runProp({ kind: 'withdraw', sourceId, operationId: otherRequest.operationId, confirm: true }, 'script.prop-revision.verified')).toMatchObject({ ok: true });
  expect(stableReceiptJson(editorProjectStore.getSnapshot()!.project)).toBe(stableReceiptJson(adoptedProp));
  expect(runProp({ kind: 'withdraw', sourceId, operationId: adoptionRequest.operationId, confirm: true }, 'script.prop-revision.verified')).toMatchObject({ ok: true });
  expect(stableReceiptJson(editorProjectStore.getSnapshot()!.project)).toBe(beforeProp);
  // Different branches do not establish numeric ordering, but a known V2
  // whose incoming edge is V1 may not be rebound to V3 on another target.
  const direct = runProp({ kind: 'plan', request: directV3Other });
  if (!direct.ok) throw Error(direct.message);
  expect(runProp({ kind: 'apply', request: directV3Other,
    expectedDigest: (direct.data as { receipt: { beforeDigest: string } }).receipt.beforeDigest, confirm: true }, 'script.prop-revision.verified')).toMatchObject({ ok: true });
  const editionTwo = runProp({ kind: 'plan', request: adoptionRequest });
  if (!editionTwo.ok) throw Error(editionTwo.message);
  expect(runProp({ kind: 'apply', request: adoptionRequest,
    expectedDigest: (editionTwo.data as { receipt: { beforeDigest: string } }).receipt.beforeDigest, confirm: true }, 'script.prop-revision.verified')).toMatchObject({ ok: true });
  const backward = { ...directV3Other, operationId: crypto.randomUUID(), review: { ...directV3Other.review, baseVersion: 'V3',
    sourceAssetId: thirdAsset, replacementAssetId: replacementAsset, compare: propRequest.compare } };
  expect(runProp({ kind: 'plan', request: backward })).toMatchObject({ ok: false, message: expect.stringContaining('来源版本') });
  expect(runProp({ kind: 'withdraw', sourceId, operationId: adoptionRequest.operationId, confirm: true }, 'script.prop-revision.verified')).toMatchObject({ ok: true });
  expect(runProp({ kind: 'withdraw', sourceId, operationId: directV3Other.operationId, confirm: true }, 'script.prop-revision.verified')).toMatchObject({ ok: true });
  expect(stableReceiptJson(editorProjectStore.getSnapshot()!.project)).toBe(beforeProp);

  // Updating the authored baseline makes these features formal, rather than merely
  // testing the pre-existing manual-edit protection. The new cut must still reject.
  const withTimedShot = (patch: Partial<typeof simple.shots[number]>) => {
    const candidate = ProjectSchema.parse({ ...simple, shots: [{ ...simple.shots[0]!, ...patch }] });
    return ProjectSchema.parse({ ...candidate, genesisScriptSources: candidate.genesisScriptSources!.map(row =>
      ({ ...row, shots: row.shots.map(entry => ({ ...entry, snapshot: stableReceiptJson(candidate.shots[0]!) })) })) });
  };
  const timedLayer = (patch: Partial<typeof simple.shots[number]['layers'][number]>) => simple.shots[0]!.layers.map(layer =>
    layer.id === IDS.layerChar ? { ...layer, ...patch } : layer);
  for (const candidate of [
    withTimedShot({ camera: { mode: 'manual', keys: [{ timeMs: 500, centerX: 960, centerY: 540, zoom: 1, rotationDeg: 0, interpolationToNext: 'step' }] } }),
    withTimedShot({ camera: { mode: 'hybrid', keys: [], overrides: [{ id: crypto.randomUUID(), startMs: 375, endMs: 500, blendInMs: 0, blendOutMs: 0 }] } }),
    withTimedShot({ layers: timedLayer({ depthKeys: [{ timeMs: 500, value: 1, interpolationToNext: 'step' }] }) }),
    withTimedShot({ layers: timedLayer({ parentKeys: [{ timeMs: 500, parentLayerId: null }] }) }),
    withTimedShot({ layers: timedLayer({ creativeActionBindings: [{ id: crypto.randomUUID(), name: '动作', sourceName: '来源', requestedStartMs: 400, requestedEndMs: 500,
      steps: [{ kind: 'keyframes', name: '动作', startMs: 400, endMs: 450, restoreAtMs: 500 }] }] }) }),
    withTimedShot({ creativeIntents: [{ kind: 'sfx', id: crypto.randomUUID(), name: '音效', startMs: 400, endMs: 500 }] }),
  ]) expect(() => planMuseCausalShorten(candidate, request)).toThrow(/创作时间/);
  const preview = planMuseCausalShorten(simple, request);
  expect(simple.editorialSequences![0]!.occurrences[1]!.sourceOutMs).toBe(500);
  const adopted = applyMuseCausalShorten(simple, request, preview.receipt.beforeDigest).project;
  expect(adopted.editorialSequences![0]!.occurrences.map(row => row.sourceOutMs)).toEqual([500,450]);
  expect(adopted.shots).toEqual(simple.shots);
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(adopted)));
  expect(applyMuseCausalShorten(reopened, request, preview.receipt.beforeDigest).project).toBe(reopened);
  const withdrawn = withdrawMuseCausalShorten(reopened, sourceId, request.operationId);
  expect(withdrawn.editorialSequences).toEqual(simple.editorialSequences);
  expect(withdrawn.genesisScriptSources![0]!.causalCuts).toEqual([]);
  expect(() => planMuseCausalShorten(simple, { ...request, sourceOutMs: 350 })).toThrow(/丢失/);
  expect(() => planMuseCausalShorten(simple, { ...request, review: { ...causal, bindings: [] } })).toThrow(/未核/);
  expect(() => applyMuseCausalShorten(simple, request, '0'.repeat(64))).toThrow(/预览/);
  const deleteRequest = { sourceId, review: { ...causal, bindings: causal.bindings.map(row => ({ ...row, occurrenceId })) },
    operationId: crypto.randomUUID(), removeOccurrence: true as const };
  const tailBinding = {sourceId,sourceVersion:'V1',sequenceId,operationId:crypto.randomUUID(),binding:causal.bindings[1]!};
  const tailProof = planMuseCausalBinding(simple,tailBinding);
  const protectedTail = confirmMuseCausalBinding(simple,tailBinding,tailProof.proof).project;
  expect(() => planMuseCausalShorten(protectedTail,{...deleteRequest,review:{...causal,bindings:[causal.bindings[0]!]}})).toThrow(/因果依据/);
  // A true causal cue in the removed repeat is not eligible, even with an explicit delete.
  expect(() => planMuseCausalShorten(simple, { ...deleteRequest, review: causal })).toThrow(/因果依据/);
  const duplicateTail = ProjectSchema.parse({ ...simple, genesisScriptSources: simple.genesisScriptSources!.map(row => ({
    ...row, adaptation: { ...row.adaptation!, clues: row.adaptation!.clues.map(clue => ({
      ...clue, adaptationRevealMs: 400, knowledge: clue.knowledge.map(item => ({ ...item, atMs: 100 })),
      cues: clue.cues.map(cue => ({ ...cue, atMs: 200 })),
    })) },
  })) });
  const derived = forkVerticalCut(duplicateTail, {
    sourceSequenceId: sequenceId, leftId: occurrenceId, rightId: duplicateOccurrenceId, name: '竖屏派生',
    framing: { fit: 'contain', cropPosition: .5, subtitleAnchorY: .8 }, intent: 'ordinary',
    before: { direction: 'unverified', eyeline: 'unverified', inOut: 'unverified' },
    after: { direction: 'unverified', eyeline: 'unverified', inOut: 'unverified' }, cues: [],
  }).project;
  const priorDerived = stableReceiptJson(derived);
  expect(() => planMuseCausalShorten(derived, deleteRequest)).toThrow(/派生作品/);
  expect(stableReceiptJson(derived)).toBe(priorDerived);
  const deletePlan = planMuseCausalShorten(duplicateTail, deleteRequest);
  expect(duplicateTail.editorialSequences![0]!.occurrences).toHaveLength(2);
  const deleted = applyMuseCausalShorten(duplicateTail, deleteRequest, deletePlan.receipt.beforeDigest).project;
  expect(deleted.editorialSequences![0]!.occurrences.map(row => row.id)).toEqual([occurrenceId]);
  expect(deleted.shots).toEqual(duplicateTail.shots);
  expect(deleted.genesisScriptSources![0]!.adaptation).toEqual(duplicateTail.genesisScriptSources![0]!.adaptation);
  const reopenedDelete = ProjectSchema.parse(JSON.parse(JSON.stringify(deleted)));
  expect(applyMuseCausalShorten(reopenedDelete, deleteRequest, deletePlan.receipt.beforeDigest).project).toBe(reopenedDelete);
  const undoneDelete = withdrawMuseCausalShorten(reopenedDelete, sourceId, deleteRequest.operationId);
  const retainedBinding = {sourceId,sourceVersion:'V1',sequenceId,operationId:crypto.randomUUID(),binding:deleteRequest.review.bindings[0]!};
  const retainedProof = planMuseCausalBinding(reopenedDelete,retainedBinding);
  const retainedConfirmed = confirmMuseCausalBinding(reopenedDelete,retainedBinding,retainedProof.proof).project;
  const restoredWithBinding = withdrawMuseCausalShorten(retainedConfirmed,sourceId,deleteRequest.operationId);
  expect(restoredWithBinding.editorialSequences).toEqual(duplicateTail.editorialSequences);
  expect(restoredWithBinding.genesisScriptSources![0]!.causalBindings).toEqual([retainedProof]);

  expect(undoneDelete.editorialSequences).toEqual(duplicateTail.editorialSequences);
  expect(undoneDelete.genesisScriptSources![0]!.causalCuts).toEqual([]);
  const deleteDir = await mkdtemp(path.join(tmpdir(), 'panda-causal-tail-'));
  try {
    let firstId = true;
    const service = new ProjectService({ createId: () => {
      if (firstId) { firstId = false; return deleted.id; }
      return crypto.randomUUID();
    } });
    const root = path.join(deleteDir, 'causal-delete.pandastage');
    await service.create(root, { name: '删场' });
    await service.save(root, deleted);
    const restored = (await service.openReadOnly(root)).project;
    expect(restored.editorialSequences).toEqual(deleted.editorialSequences);
    expect(restored.genesisScriptSources![0]!.causalCuts).toEqual(deleted.genesisScriptSources![0]!.causalCuts);
    const undone = withdrawMuseCausalShorten(restored, sourceId, deleteRequest.operationId);
    expect(undone.editorialSequences).toEqual(duplicateTail.editorialSequences);
    expect(undone.genesisScriptSources![0]!.adaptation).toEqual(duplicateTail.genesisScriptSources![0]!.adaptation);
  } finally { await rm(deleteDir, { recursive: true, force: true }); }

  const differentTail = ProjectSchema.parse({ ...duplicateTail, editorialSequences: duplicateTail.editorialSequences!.map(seq => ({
    ...seq, occurrences: seq.occurrences.map(row => row.id === duplicateOccurrenceId ? { ...row, sourceOutMs: 450 } : row),
  })) });
  expect(() => planMuseCausalShorten(differentTail, deleteRequest)).toThrow(/相同/);
  editorProjectStore.open('causal-cut.pandastage', simple);
  const sessionId = crypto.randomUUID();
  const run = (action: unknown, name = 'script.causal-cut') => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    sessionId, requestId: crypto.randomUUID(), appVersion: 'test', deadlineMs: Date.now() + 5000,
    command: { name, expectedRevision: editorProjectStore.getSnapshot()!.revision,
      session: { sessionId, projectId: simple.id, instanceId: editorProjectStore.getProjectInstanceId()! }, action },
  }), () => false);
  const initialSnapshot = editorProjectStore.getSnapshot()!;
  expect(run({ kind: 'plan', request })).toMatchObject({ ok: true, data: { status: 'preview-only', receipt: preview.receipt } });
  expect(editorProjectStore.getSnapshot()).toBe(initialSnapshot);
  expect(run({ kind: 'apply', request, expectedDigest: preview.receipt.beforeDigest })).toMatchObject({ ok: false, code:'INVALID_REQUEST' });
  expect(editorProjectStore.getSnapshot()).toBe(initialSnapshot);
  expect(run({ kind: 'apply', request, expectedDigest: preview.receipt.beforeDigest },'script.causal-cut.verified')).toMatchObject({ ok: true });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  expect(run({ kind: 'apply', request, expectedDigest: preview.receipt.beforeDigest },'script.causal-cut.verified')).toMatchObject({ ok: true });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  expect(run({ kind: 'withdraw', sourceId, operationId: request.operationId, confirm: true })).toMatchObject({ ok: false, code:'INVALID_REQUEST' });
  expect(run({ kind: 'withdraw', sourceId, operationId: request.operationId, confirm: true },'script.causal-cut.verified')).toMatchObject({ ok: true });
  expect(editorProjectStore.getSnapshot()!.project.editorialSequences).toEqual(simple.editorialSequences);
  editorProjectStore.open('causal-derived.pandastage', derived);
  const beforeDerived = editorProjectStore.getSnapshot()!;
  expect(run({ kind: 'plan', request: deleteRequest })).toMatchObject({ ok: false, message: expect.stringContaining('派生作品') });
  expect(run({ kind: 'apply', request: deleteRequest, expectedDigest: deletePlan.receipt.beforeDigest },'script.causal-cut.verified')).toMatchObject({ ok: false });
  expect(editorProjectStore.getSnapshot()).toBe(beforeDerived);
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  editorProjectStore.open('causal-delete.pandastage', duplicateTail);
  const beforeDelete = editorProjectStore.getSnapshot()!;
  expect(run({ kind: 'plan', request: deleteRequest })).toMatchObject({ ok: true, data: { status: 'preview-only', receipt: deletePlan.receipt } });
  expect(editorProjectStore.getSnapshot()).toBe(beforeDelete);
  expect(run({ kind: 'apply', request: deleteRequest, expectedDigest: '0'.repeat(64) },'script.causal-cut.verified')).toMatchObject({ ok: false });
  expect(editorProjectStore.getSnapshot()).toBe(beforeDelete);
  expect(run({ kind: 'apply', request: deleteRequest, expectedDigest: deletePlan.receipt.beforeDigest },'script.causal-cut.verified')).toMatchObject({ ok: true });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  expect(run({ kind: 'apply', request: deleteRequest, expectedDigest: deletePlan.receipt.beforeDigest },'script.causal-cut.verified')).toMatchObject({ ok: true });
  expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
  expect(run({ kind: 'withdraw', sourceId, operationId: deleteRequest.operationId, confirm: true },'script.causal-cut.verified')).toMatchObject({ ok: true });
  expect(editorProjectStore.getSnapshot()!.project.editorialSequences).toEqual(duplicateTail.editorialSequences);


  expect(readMuseAdaptation(project, causalQuery)?.causalReview).toMatchObject({
    applied: false, rows: [
      { status: 'located', locator: { occurrenceId, shotTimeMs: 200 } },
      { status: 'located', locator: { occurrenceId: duplicateOccurrenceId, shotTimeMs: 200 }, disposition: 'intentional-early' },
    ], options: [{kind:'migrate', required:[{ occurrenceId:duplicateOccurrenceId }]},{kind:'shorten'},{kind:'retain'}], unresolved: [],
  });
  // A registered locator is not actual disk/visual evidence. Main supplies
  // only exact trusted file hashes; a missing or damaged file invalidates
  // the affected picture without hiding the other cue.
  const actualMissing = readMuseAdaptation(project, causalQuery, new Map())!.causalReview!;
  expect(actualMissing.rows).toMatchObject([{status:'located'}, {status:'unknown'}]);
  expect(readMuseAdaptation(project, causalQuery, new Map([[propAsset, 'a'.repeat(64)]]))!.causalReview!.rows[1])
    .toMatchObject({status:'located', pictureAsset:{assetId:propAsset, mediaEvidence:'actual-file-digest'}});
  const legacy = ProjectSchema.parse({ ...project, genesisScriptSources: project.genesisScriptSources!.map(row =>
    ({ ...row, originalPictureAssets: undefined })) });
  expect(readMuseAdaptation(legacy, causalQuery)!.causalReview!.rows).toMatchObject([{status:'located'}, {status:'unknown'}]);
  const changedSource = ProjectSchema.parse({ ...propProject, shots: propProject.shots.map(row =>
    ({ ...row, layers: row.layers.map(layer => layer.id === prop.id
      ? { ...layer, source: {kind:'asset', assetId:replacementAsset} } : layer) })) });
  const exactPropQuery = {kind:'script-source' as const, sourceId, causalReview:propRequest.causalReview};
  expect(readMuseAdaptation(changedSource, exactPropQuery)!.causalReview!.rows).toMatchObject([{status:'located'}, {status:'unknown'}]);
  expect(readMuseAdaptation(adoptedProp, exactPropQuery)!.causalReview!.rows).toMatchObject([{status:'located'}, {status:'unknown'}]);
  expect(readMuseAdaptation(propProject, exactPropQuery)!.causalReview!.rows).toMatchObject([{status:'located'}, {status:'located'}]);
  const digestChanged = ProjectSchema.parse({ ...propProject, assets: propProject.assets.map(asset =>
    asset.id === propAsset ? { ...asset, sha256:'d'.repeat(64) } : asset) });
  expect(readMuseAdaptation(digestChanged, exactPropQuery)!.causalReview!.rows).toMatchObject([{status:'located'}, {status:'unknown'}]);
  expect(readMuseAdaptation(project, { ...causalQuery, causalReview: { ...causal, bindings: [
    { ...causal.bindings[1]!, occurrenceId },
  ] } })?.causalReview).toMatchObject({ rows:[{ status:'unknown' }], unresolved:[{cueIndex:0},{cueIndex:1}] });
  expect(() => readMuseAdaptation(project, { ...causalQuery, causalReview:{ ...causal, sourceVersion:'wrong' } })).toThrow(/版本/);
  const digest = 'a'.repeat(64);
  const savedProtection = ProjectSchema.parse({ ...project, shotFinals: [{ shotId: shot.id, shot: digest,
    assets: digest, cast: digest, dialogue: digest, scene: digest }], genesisScriptSources: project.genesisScriptSources!.map(row => ({
      ...row, adaptation: { ...row.adaptation!, links: [...row.adaptation!.links,
        { block: 1, sourceKeys:['ledger'], action:'keep', reason:'结局必须保留',
          actionOutcome:{label:'交接', original:'hit', mustKeep:true} }] },
      adaptationBindings: [...row.adaptationBindings!, {index:1,shotId:shot.id}],
    })) });
  const expectedProtection = { occurrenceId: duplicateOccurrenceId, finalized:true,
    actions: expect.arrayContaining([expect.objectContaining({ protectedOutcome:true, outcome:{label:'交接',original:'hit',mustKeep:true} })]) };
  for (const bindings of [[], causal.bindings.map(row => ({ ...row, mustKeep:false }))]) {
    expect(readMuseAdaptation(savedProtection, {...causalQuery, causalReview:{ ...causal, bindings }})?.causalReview)
      .toMatchObject({ protectedOccurrences:[expectedProtection], options:[
        {kind:'migrate',protectedOccurrences:[expectedProtection]},{kind:'shorten',protectedOccurrences:[expectedProtection]},{kind:'retain'}] });
  }
  expect(project).toEqual(original);
});

function revisionPanel() {
  const fixture = revisionFixture();
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  onTestFinished(async () => {
    await act(() => root.unmount());
    host.remove();
    editorProjectStore.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  const actions = { plan: vi.fn(async () => ({ ok: false as const, message: '仅核对请求' })), commit: vi.fn(), preview: vi.fn() };
  // Simulate the trusted preload boundary, not the GUI calling the internal
  // verified command. Integration tests below the bridge exercise actual files.
  const control: { failure?: 'wrong-scope' | 'refused' | 'unknown'; hold?: Promise<void> } = {};
  const guiSessionId = crypto.randomUUID();
  const guiBridge = vi.fn(async (raw: DesktopRehearsalWorkbenchCommand): Promise<DesktopAutomationResult> => {
    const command = DesktopRehearsalWorkbenchCommandSchema.parse(raw);
    const current = editorProjectStore.getSnapshot()!;
    if (command.name === 'query' && command.target.kind === 'project' && control.hold) await control.hold;
    if (control.failure === 'wrong-scope' && command.name === 'query' && command.target.kind === 'project')
      return { ok: true, data: { session: { sessionId: guiSessionId, projectId: current.project.id, instanceId: editorProjectStore.getProjectInstanceId()! },
        revision: current.revision, project: { root: 'unrelated.pandastage' } } };
    const mutation = (command.name === 'script.prop-revision' || command.name === 'script.causal-binding' || command.name === 'script.causal-cut') && command.action.kind !== 'plan';
    if (mutation && control.failure === 'refused') return { ok: false, code: 'REVISION_CONFLICT', message: '实际素材已变化' };
    if (mutation && control.failure === 'unknown') return { ok: false, code: 'TIMEOUT', outcomeUnknown: true, message: '结果未确认' };
    const result = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      sessionId: guiSessionId, requestId: crypto.randomUUID(), appVersion: 'test', deadlineMs: Date.now() + 5000,
      command: command.name === 'script.prop-revision' && command.action.kind !== 'plan' ? { ...command, name: 'script.prop-revision.verified' } :
        command.name === 'script.causal-binding' && command.action.kind === 'confirm' ? { ...command, name: 'script.causal-binding.verified' } :
        command.name === 'script.causal-cut' && command.action.kind !== 'plan' ? { ...command, name: 'script.causal-cut.verified' } : command,
    }), () => false);
    if (result.ok && command.name === 'query' && command.target.kind === 'script-source') {
      const target = command.target;
      const source = current.project.genesisScriptSources!.find(row => row.id === target.sourceId)!;
      return { ...result, data: { ...result.data, causalReview: museAdaptationScene.previewMuseCausalReview(current.project, source,
        target.causalReview, false, new Map(current.project.assets.flatMap(asset => asset.sha256 ? [[asset.id, asset.sha256] as const] : []))) } };
    }
    if (result.ok && command.name === 'script.causal-cut' && command.action.kind !== 'plan')
      return {...result,data:{...result.data,mediaFilesChecked:true,pictureAssetsChecked:1}};
    return result;
  });
  vi.stubGlobal('pandaStage', { desktopAutomation: { rehearsal: guiBridge } });

  const select = (prefix: string, value: string, scope: ParentNode = host) => act(() => {
    const node = [...scope.querySelectorAll('label')].find(row => row.textContent?.startsWith(prefix))!.querySelector('select')!;
    node.value = value; node.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const edit = (prefix:string, value:string, scope: ParentNode = host) => act(() => {
    const node = [...scope.querySelectorAll('label')].find(row => row.textContent?.startsWith(prefix))!.querySelector<HTMLInputElement|HTMLTextAreaElement>('input,textarea')!;
    const prototype = node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype,'value')!.set!.call(node,value); node.dispatchEvent(new Event('input',{bubbles:true})); node.dispatchEvent(new Event('change',{bubbles:true}));
  });
  const button = (label:string) => [...host.querySelectorAll('button')].find(row => row.textContent === label)!;
  const check = (prefix:string, scope: ParentNode = host) => act(() => [...scope.querySelectorAll('label')].find(row => row.textContent?.includes(prefix))!.querySelector<HTMLInputElement>('input[type=checkbox]')!.click());
  const field = (legend: string) => [...host.querySelectorAll('fieldset')].find(row => row.querySelector('legend')?.textContent === legend)!;
  const causalForm = async (review: typeof fixture.causal | typeof fixture.propRequest.causalReview) => {
    select('作品序列', review.sequenceId);
    const current = editorProjectStore.getSnapshot()!.project.editorialSequences!.find(row => row.id === review.sequenceId)!;
    for (const id of review.affectedOccurrenceIds) {
      act(() => field('受影响的出镜').querySelectorAll<HTMLInputElement>('input')[current.occurrences.findIndex(row => row.id === id)]!.click());
    }
    review.bindings.forEach((binding, index) => {
      if (index > 0) act(() => button('添加线索依据').click());
      const scope = field('线索依据 ' + (index + 1));
      select('原著线索', '0:' + binding.cueIndex, scope);
      select('线索所在出镜', binding.occurrenceId, scope);
      select('原生对象', binding.targetId, scope);
      select('因果用途', binding.role, scope);
      edit('选择理由', binding.reason, scope);
    });
    await act(async () => button('比较迁移、缩短、保留').click());
  };
  const renderProject = async (next: typeof fixture.simple, rootName: string) => {
    // Opening a new project clears the mounted panel's pending receipt.
    act(() => { editorProjectStore.open(rootName, next); });
    const current = editorProjectStore.getSnapshot()!;
    await act(async () => root.render(createElement(GenesisScriptUpdatePanel, { snapshot: current, actions, disabled: false,
      initialScript: '镜头：镜头', back: () => {}, done: () => {} })));
    select('作品', fixture.sourceId);
    return current;
  };
  return { ...fixture, root, actions, host, guiBridge, guiSessionId, control, renderProject,
    causalForm, select, edit, check, field, button };
}

describe('source revision panel', () => {
  it('previews exact source revision, lists original-shot prop review only, and sends the same revision to the existing plan without committing', async () => {
    const { project, root, actions, select, sourceId, causalForm, causal, host, field, button, check, edit,
      workId, at, shot, originalProp, propAsset, propProject, propRequest, replacementAsset, thirdAsset } = revisionPanel();
    editorProjectStore.open('source-revision.pandastage', project);
    let snapshot = editorProjectStore.getSnapshot()!;
    await act(async () => root.render(createElement(GenesisScriptUpdatePanel,{snapshot,actions,disabled:false,initialScript:'镜头：镜头\n对白：\n熊猫：收据。',back:()=>{},done:()=>{}})));
    select('作品', sourceId);
    await causalForm(causal);
    expect(host.textContent).toContain('必须保留');
    expect(host.textContent).toContain('未定位 0 条线索提示');
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    const beforeSave = snapshot;
    expect(editorProjectStore.markSaved(snapshot.project, snapshot.revision)).toBe('current');
    snapshot = editorProjectStore.getSnapshot()!;
    expect(snapshot).not.toBe(beforeSave);
    expect(snapshot.project).toBe(beforeSave.project);
    await act(async () => root.render(createElement(GenesisScriptUpdatePanel,{snapshot,actions,disabled:false,initialScript:'镜头：镜头\n对白：\n熊猫：收据。',back:()=>{},done:()=>{}})));
    expect(field('线索依据 2').querySelector<HTMLInputElement>('input:not([type=checkbox])')!.value).toBe(causal.bindings[1]!.reason);
    expect(host.textContent).toContain('未定位 0 条线索提示');
    expect(field('受影响的出镜').querySelector<HTMLInputElement>('input:checked')).not.toBeNull();
    act(() => button('取消因果比较').click());
    check('按原著新版本返工');
    expect(button('预览差异').disabled).toBe(true);
    select('原段落','ledger'); edit('新版本','V2'); edit('新版本原文','她翻出收据。');
    act(() => button('比较原著版本影响').click());
    expect(host.textContent).toContain('V1 → V2'); expect(host.textContent).toContain('关联伏笔：旧表刻痕');
    expect(host.textContent).toContain('旧账本'); expect(host.textContent).not.toContain('后来手加道具');
    expect(host.textContent).toContain('原登记图层当前道具，仅供核对'); expect(host.textContent).toContain('原资产或原著道具身份未知');
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    const compare = {workId,version:'V2',replacements:[{key:'ledger',at,text:'她翻出收据。'}],removedKeys:[]};
    expect(readMuseAdaptation(project,{kind:'script-source',sourceId,compare})?.impact?.advisoryShots).toEqual([
      expect.objectContaining({shotId:shot.id,props:[{layerId:originalProp.id,assetId:propAsset,name:'旧账本',locked:false,basis:'current-registered-layer-only'}]})]);
    const swappedAsset = crypto.randomUUID();
    const swapped = ProjectSchema.parse({ ...project, assets: [...project.assets, { ...project.assets.find(item => item.id === propAsset)!, id: swappedAsset, name: '独立手修替换' }],
      shots: project.shots.map(row => ({ ...row, layers: row.layers.map(layer => layer.id !== originalProp.id ? layer : { ...layer, name: '独立手修替换', source: { kind:'asset',assetId:swappedAsset } }) })) });
    const beforeSwap = structuredClone(swapped);
    const advisorySwap = readMuseAdaptation(swapped,{kind:'script-source',sourceId,compare})?.impact?.advisoryShots;
    expect(advisorySwap).toMatchObject([{props:[{layerId:originalProp.id,assetId:swappedAsset,name:'独立手修替换',basis:'current-registered-layer-only'}]}]);
    expect(swapped).toEqual(beforeSwap);
    await act(async () => button('预览差异').click());
    expect(actions.plan).toHaveBeenCalledWith(expect.objectContaining({update:{sourceId,sourceRevision:compare}}));
    expect(actions.commit).not.toHaveBeenCalled();
    edit('新版本原文','再改一次。'); expect(button('预览差异').disabled).toBe(true);
    check('新版本明确移除此段'); act(() => button('比较原著版本影响').click());
    await act(async () => button('预览差异').click());
    expect(actions.plan).toHaveBeenLastCalledWith(expect.objectContaining({update:{sourceId,sourceRevision:{workId,version:'V2',replacements:[],removedKeys:['ledger']}}}));
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    editorProjectStore.open('prop-review-gui.pandastage', propProject);
    const uiPropSnapshot = editorProjectStore.getSnapshot()!;
    await act(async () => root.render(createElement(GenesisScriptUpdatePanel,{snapshot:uiPropSnapshot,actions,disabled:false,initialScript:'镜头：镜头\n对白：\n熊猫：收据。',back:()=>{},done:()=>{}})));
    select('作品', sourceId);
    await causalForm(propRequest.causalReview);
    select('原道具出镜','1'); select('替换道具素材',replacementAsset);
    const seenPropReview = vi.spyOn(museAdaptationScene, 'previewMusePropRevision');
    const propSection = [...host.querySelectorAll('summary')].find(row => row.textContent === '原著修订与道具候选')!.parentElement!;
    select('原段落','ledger',propSection); edit('新版本','V2',propSection); edit('新版本原文','她翻出收据。',propSection);
    act(() => [...propSection.querySelectorAll('button')].find(row => row.textContent === '比较原著版本影响')!.click());
    await act(async () => button('比较道具修订').click());
    expect(host.textContent).toContain('原生可比候选，素材未核验');
    expect(host.textContent).toContain('同名未绑定 1');
    // Mixed changes belong to one edition, not independent revisions.
    select('原段落','second',propSection);
    check('新版本明确移除此段',propSection);
    act(() => button('纳入此段并添加另一处').click());
    select('原段落','third',propSection); edit('新版本原文','屋里没有灯。',propSection);
    act(() => button('纳入此段并添加另一处').click());
    act(() => button('比较原著版本影响').click());
    expect(host.textContent).toContain('本次新版共替换 2 段、移除 1 段');
    await act(async () => button('比较道具修订').click());
    expect(host.textContent).toContain('原生可比候选，素材未核验');
    expect(seenPropReview).toHaveBeenLastCalledWith(uiPropSnapshot.project, uiPropSnapshot.project.genesisScriptSources![0],
      { ...propRequest, compare: { ...propRequest.compare, replacements: [
        { key: 'ledger', at, text: '她翻出收据。' }, { key: 'third', at, text: '屋里没有灯。' },
      ], removedKeys: ['second'] } });
    // Editing a retained entry invalidates both previews and changes exactly that key.
    select('原段落','second',propSection);
    check('新版本明确移除此段',propSection);
    edit('新版本原文','她走向窗边。',propSection);
    expect(button('比较道具修订').disabled).toBe(true);
    act(() => button('比较原著版本影响').click());
    expect(host.textContent).toContain('本次新版共替换 3 段、移除 0 段');
    const removeThird = [...propSection.querySelectorAll('li')].find(row => row.textContent?.startsWith('第80章 · 屋里有灯。'))!;
    act(() => [...removeThird.querySelectorAll('button')].find(row => row.textContent === '移出此次修订')!.click());
    expect(button('比较道具修订').disabled).toBe(true);
    act(() => button('比较原著版本影响').click());
    expect(host.textContent).toContain('本次新版共替换 2 段、移除 0 段');
    expect(editorProjectStore.getSnapshot()).toBe(uiPropSnapshot);
    select('替换道具素材',thirdAsset);
    expect(host.textContent).not.toContain('原生可比候选，素材未核验');
    expect(editorProjectStore.getSnapshot()).toBe(uiPropSnapshot);
    act(() => button('取消因果比较').click());
    expect(button('比较道具修订')).toBeUndefined();
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
  });

  it('verifies the chosen binding and prop edition, cancels stale requests and withdraws after reopen', async () => {
    const { renderProject, project, causalForm, causal, button, control, host, propProject, adoptionRequest,
      propRequest, select, thirdAsset, edit, laterRequest, guiBridge, sourceId, prop } = revisionPanel();
    const adoptedProp = planMusePropRevision(propProject, adoptionRequest).project;
    const seenPropReview = vi.spyOn(museAdaptationScene, 'previewMusePropRevision');
    const bindingGui = await renderProject(project, 'gui-causal-bind.pandastage');
    await causalForm(causal);
    await act(async () => button('预览确认此条原著绑定').click());
    expect(editorProjectStore.getSnapshot()).toBe(bindingGui);
    act(() => button('取消原著绑定预览').click());
    expect(button('核验并确认原著绑定')).toBeUndefined();
    await act(async () => button('预览确认此条原著绑定').click());
    control.failure = 'refused';
    await act(async () => button('核验并确认原著绑定').click());
    expect(editorProjectStore.getSnapshot()).toBe(bindingGui);
    control.failure = undefined;
    await act(async () => button('预览确认此条原著绑定').click());
    await act(async () => button('核验并确认原著绑定').click());
    const confirmedGui = editorProjectStore.getSnapshot()!.project;
    expect(confirmedGui.genesisScriptSources![0]!.causalBindings![0]!.request.binding).toEqual(causal.bindings[0]);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    const reopenedBinding = await renderProject(ProjectSchema.parse(JSON.parse(JSON.stringify(confirmedGui))), 'gui-causal-bound.pandastage');
    await causalForm({...causal, bindings:[]});
    expect(host.textContent).toContain('已确认原著绑定');
    expect(host.textContent).toContain(causal.bindings[0]!.reason);
    expect(editorProjectStore.getSnapshot()).toBe(reopenedBinding);
    act(() => button('撤回原著绑定 · 记录 1').click());
    act(() => button('取消撤回原著绑定').click());
    expect(editorProjectStore.getSnapshot()).toBe(reopenedBinding);
    act(() => button('撤回原著绑定 · 记录 1').click());
    await act(async () => button('确认撤回原著绑定').click());
    expect(editorProjectStore.getSnapshot()!.project.genesisScriptSources![0]!.causalBindings?.length ?? 0).toBe(0);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);

    const laterGui = await renderProject(adoptedProp, 'gui-prop-later.pandastage');
    await causalForm(propRequest.causalReview);
    select('原道具出镜','1'); select('替换道具素材',thirdAsset);
    expect(host.textContent).toContain('依据版本 V2');
    const laterSection = [...host.querySelectorAll('summary')].find(row => row.textContent === '原著修订与道具候选')!.parentElement!;
    select('原段落','ledger',laterSection); edit('新版本','V3',laterSection); edit('新版本原文','她翻出新的凭证。',laterSection);
    act(() => button('比较原著版本影响').click());
    await act(async () => button('比较道具修订').click());
    expect(host.textContent).toContain('原生可比候选，素材未核验');
    expect(seenPropReview).toHaveBeenLastCalledWith(laterGui.project, laterGui.project.genesisScriptSources![0], laterRequest.review);
    expect(editorProjectStore.getSnapshot()).toBe(laterGui);
    // An explicit confirmation goes through the *public* command and exact plan digest.
    const lastPlan = guiBridge.mock.calls.map(call => call[0]).filter(command => command.name === 'script.prop-revision' && command.action.kind === 'plan').at(-1);
    expect(lastPlan).toMatchObject({ name: 'script.prop-revision', expectedRevision: laterGui.revision, action: { request: { review: laterRequest.review } } });
    expect(button('核验并采纳道具修订')).toBeDefined();
    // Changing the selected source while scope lookup is pending must never
    // dispatch the old form's mutation, even though Project revision is unchanged.
    let releaseScope!: () => void;
    control.hold = new Promise<void>(resolve => { releaseScope = resolve; });
    const priorWrites = guiBridge.mock.calls.filter(([request]) => request.name === 'script.prop-revision' && request.action.kind === 'apply').length;
    act(() => button('核验并采纳道具修订').click());
    select('作品','');
    await act(async () => { releaseScope(); control.hold = undefined; });
    expect(guiBridge.mock.calls.filter(([request]) => request.name === 'script.prop-revision' && request.action.kind === 'apply')).toHaveLength(priorWrites);
    expect(editorProjectStore.getSnapshot()).toBe(laterGui);
    select('作品',sourceId);
    await causalForm(propRequest.causalReview);
    select('原道具出镜','1'); select('替换道具素材',thirdAsset);
    const reopenedSection = [...host.querySelectorAll('summary')].find(row => row.textContent === '原著修订与道具候选')!.parentElement!;
    select('原段落','ledger',reopenedSection); edit('新版本','V3',reopenedSection); edit('新版本原文','她翻出新的凭证。',reopenedSection);
    act(() => button('比较原著版本影响').click());
    await act(async () => button('比较道具修订').click());
    await act(async () => button('取消道具修订预览').click());
    expect(editorProjectStore.getSnapshot()).toBe(laterGui);
    expect(button('核验并采纳道具修订')).toBeUndefined();
    await act(async () => button('比较道具修订').click());
    control.failure = 'wrong-scope';
    await act(async () => button('核验并采纳道具修订').click());
    expect(editorProjectStore.getSnapshot()).toBe(laterGui);
    control.failure = undefined;
    await act(async () => button('比较道具修订').click());
    control.failure = 'refused';
    await act(async () => button('核验并采纳道具修订').click());
    expect(editorProjectStore.getSnapshot()).toBe(laterGui);
    expect(host.textContent).toContain('实际素材已变化');
    control.failure = undefined;
    await act(async () => button('比较道具修订').click());
    await act(async () => button('核验并采纳道具修订').click());
    const guiAdopted = editorProjectStore.getSnapshot()!.project;
    expect(guiAdopted.genesisScriptSources![0]!.propRevisions?.map(row => row.request.review.compare.version)).toEqual(['V2','V3']);
    expect(guiAdopted.shots[0]!.layers.find(row => row.id === prop.id)?.source).toEqual({kind:'asset',assetId:thirdAsset});
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    const guiReopen = await renderProject(ProjectSchema.parse(JSON.parse(JSON.stringify(guiAdopted))), 'gui-prop-reopen.pandastage');
    act(() => button('预览撤回道具修订 · 记录 2').click());
    act(() => button('取消撤回道具修订').click());
    expect(editorProjectStore.getSnapshot()).toBe(guiReopen);
    act(() => button('预览撤回道具修订 · 记录 2').click());
    control.failure = 'unknown';
    await act(async () => button('核验并确认撤回道具修订').click());
    expect(host.textContent).toContain('道具操作结果未确认');
    expect(button('预览撤回道具修订 · 记录 2').disabled).toBe(true);
    expect(editorProjectStore.getSnapshot()).toBe(guiReopen);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    control.failure = undefined;
    // Re-open authoritative native state and explicitly withdraw the retained receipt.
    await renderProject(guiAdopted, 'gui-prop-checked.pandastage');
    act(() => button('预览撤回道具修订 · 记录 2').click());
    await act(async () => button('核验并确认撤回道具修订').click());
    expect(editorProjectStore.getSnapshot()!.project).toEqual(adoptedProp);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(guiBridge.mock.calls.every(([command]) => command.name !== ('script.prop-revision.verified' as string))).toBe(true);
  });

  it('invalidates stale cut plans and reconciles a late migration with the original operation', async () => {
    const { renderProject, simple, causalForm, causal, edit, button, field, request, host, guiBridge, confirmedTail,
      migrationReview, select, occurrenceId, originalProp, control, sourceId, guiSessionId, root, actions } = revisionPanel();
    const adopted = planMuseCausalShorten(simple, request).project;
    const guiCut = await renderProject(simple, 'gui-cut.pandastage');
    await causalForm(causal);
    edit('普通末次出镜缩短至源时刻','450');
    act(() => button('预览安全缩短').click());
    expect(button('采纳安全缩短')).toBeDefined();
    act(() => button('取消本次剪辑预览').click());
    expect(button('采纳安全缩短')).toBeUndefined();
    expect(editorProjectStore.getSnapshot()).toBe(guiCut);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    act(() => button('预览安全缩短').click());
    // Changing a target immediately invalidates the derived preview.
    edit('选择理由','另外的确切理由',field('线索依据 2'));
    expect(button('采纳安全缩短')).toBeUndefined();
    edit('选择理由',causal.bindings[1]!.reason,field('线索依据 2'));
    await act(async () => button('比较迁移、缩短、保留').click());
    act(() => button('预览安全缩短').click());
    expect(editorProjectStore.getSnapshot()).toBe(guiCut);
    // Reopening the same project identity still invalidates pending confirmation.
    await renderProject(simple, 'gui-cut-reopened.pandastage');
    expect(button('采纳安全缩短')).toBeUndefined();
    await causalForm(causal);
    edit('普通末次出镜缩短至源时刻','450');
    act(() => button('预览安全缩短').click());
    await act(async () => button('采纳安全缩短').click());
    const accepted = editorProjectStore.getSnapshot()!.project;
    expect(accepted.genesisScriptSources![0]!.causalCuts![0]!.request.review).toEqual(causal);
    expect(accepted.editorialSequences).toEqual(adopted.editorialSequences);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    await renderProject(ProjectSchema.parse(JSON.parse(JSON.stringify(accepted))), 'gui-cut-accepted.pandastage');
    const reverseButton = [...host.querySelectorAll('button')].find(row => row.textContent?.startsWith('撤回缩短 ·'))!;
    await act(async () => reverseButton.click());
    expect(editorProjectStore.getSnapshot()!.project.editorialSequences).toEqual(simple.editorialSequences);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(guiBridge).toHaveBeenCalledWith(expect.objectContaining({name:'script.causal-cut',action:expect.objectContaining({kind:'apply'})}));
    expect(guiBridge).toHaveBeenCalledWith(expect.objectContaining({name:'script.causal-cut',action:expect.objectContaining({kind:'withdraw'})}));

    // A real migration can settle after an uncertain response and a workbench
    // unmount. Preserve the exact admitted ID, not a new random request.
    const migrationGui = await renderProject(confirmedTail, 'gui-migration-unknown.pandastage');
    const prepareMigration = async () => {
      await causalForm(migrationReview);
      select('保留的目标出镜', occurrenceId);
      select('同一原著素材的目标对象', originalProp.id);
      edit('新提示作品时刻', '300');
      act(() => button('预览迁移并删除末场').click());
    };
    await prepareMigration();
    control.failure = 'unknown';
    await act(async () => button('采纳迁移并删除末场').click());
    const cutWrites = () => guiBridge.mock.calls.map(call => call[0]).filter(command => command.name === 'script.causal-cut' && command.action.kind === 'apply');
    const originalWrites = cutWrites();
    const admitted = originalWrites.at(-1)!;
    if (admitted.name !== 'script.causal-cut' || admitted.action.kind !== 'apply') throw Error('missing migration');
    expect(editorProjectStore.getSnapshot()).toBe(migrationGui);
    select('作品','');
    select('作品',sourceId);
    await prepareMigration();
    expect(button('采纳迁移并删除末场').disabled).toBe(true);
    await act(async () => button('核对原操作结果').click());
    expect(host.textContent).toContain('尚无可确认的原操作记录');
    expect(button('采纳迁移并删除末场').disabled).toBe(true);
    expect(cutWrites()).toEqual(originalWrites);
    // The actual admitted command finishes with its original operation ID.
    const late = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      sessionId: guiSessionId, requestId: crypto.randomUUID(), appVersion:'test', deadlineMs: Date.now() + 5000,
      command: {...admitted, name:'script.causal-cut.verified'},
    }), () => false);
    expect(late.ok).toBe(true);
    const lateSnapshot = editorProjectStore.getSnapshot()!;
    expect(lateSnapshot.project.genesisScriptSources![0]!.causalCuts![0]!.request.operationId).toBe(admitted.action.request.operationId);
    await act(async () => root.render(createElement(GenesisScriptUpdatePanel, {snapshot:lateSnapshot, actions, disabled:false,
      initialScript:'镜头：镜头',back:()=>{},done:()=>{}})));
    expect(button('核对原操作结果')).toBeDefined();
    control.failure = undefined;
    await act(async () => button('核对原操作结果').click());
    expect(button('核对原操作结果')).toBeUndefined();
    expect(host.textContent).toContain('已核对原操作在当前工程中的记录');
    expect(cutWrites()).toEqual(originalWrites);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    await renderProject(confirmedTail, 'gui-migration-other.pandastage');
    expect(button('核对原操作结果')).toBeUndefined();
  });

  it('preserves independent drafts across edits and invalidates changed assets and source layers', async () => {
    const { renderProject, project, causalForm, causal, root, actions, field, host, originalProp,
      propProject, propRequest, select, replacementAsset, edit, button, guiBridge, prop } = revisionPanel();
    // A new native revision invalidates the old plan, but does not erase valid
    // unrelated draft choices. A changed selected target is explicitly unselected.
    await renderProject(project, 'gui-draft-recheck.pandastage');
    await causalForm(causal);
    editorProjectStore.editProject(current => ({ ...current, name: '无关项目名称手修' }), '无关手修');
    const refresh = async () => root.render(createElement(GenesisScriptUpdatePanel, {
      snapshot:editorProjectStore.getSnapshot()!, actions, disabled:false,initialScript:'镜头：镜头',back:()=>{},done:()=>{},
    }));
    await act(refresh);
    const targetValue = (index: number) => [...field('线索依据 ' + index).querySelectorAll('label')]
      .find(row => row.textContent?.startsWith('原生对象'))!.querySelector('select')!.value;
    expect(targetValue(1)).toBe(causal.bindings[0]!.targetId);
    expect(targetValue(2)).toBe(causal.bindings[1]!.targetId);
    expect(host.textContent).not.toContain('未定位 0 条线索提示');
    editorProjectStore.editProject(current => ({ ...current, shots:current.shots.map(row => ({ ...row,
      layers:row.layers.map(layer => layer.id === originalProp.id ? {...layer,name:'确切对象已变化'} : layer),
    })) }), '所选道具手修');
    await act(refresh);
    expect(targetValue(1)).toBe(causal.bindings[0]!.targetId);
    expect(targetValue(2)).toBe('');
    expect(field('线索依据 2').querySelector<HTMLInputElement>('input:not([type=checkbox])')!.value).toBe(causal.bindings[1]!.reason);

    // N04: the selected prop and edition are author drafts, not the old
    // execution plan. An unrelated native edit keeps the form but needs a
    // fresh causal comparison before even planning a new mutation.
    await renderProject(propProject, 'gui-prop-draft-recheck.pandastage');
    await causalForm(propRequest.causalReview);
    select('原道具出镜','1'); select('替换道具素材',replacementAsset);
    const propDraftSection = () => [...host.querySelectorAll('summary')]
      .find(row => row.textContent === '原著修订与道具候选')?.parentElement;
    select('原段落','ledger',propDraftSection()!); edit('新版本','V2',propDraftSection()!); edit('新版本原文','她翻出收据。',propDraftSection()!);
    act(() => [...propDraftSection()!.querySelectorAll('button')].find(row => row.textContent === '比较原著版本影响')!.click());
    await act(async () => button('比较道具修订').click());
    expect(button('核验并采纳道具修订')).toBeDefined();
    const oldPlanCalls = guiBridge.mock.calls.filter(([command]) => command.name === 'script.prop-revision' && command.action.kind === 'plan').length;
    const propValue = (label: string) => [...(propDraftSection()?.querySelectorAll('label') ?? [])]
      .find(row => row.textContent?.startsWith(label))?.querySelector<HTMLInputElement|HTMLSelectElement|HTMLTextAreaElement>('select,input,textarea')?.value;
    editorProjectStore.editProject(current => ({ ...current, name: '道具草稿无关手修' }), '无关手修');
    const afterDraftEdit = editorProjectStore.getSnapshot()!;
    await act(refresh);
    expect(propValue('原道具出镜')).toBe('1');
    expect(propValue('替换道具素材')).toBe(replacementAsset);
    expect(propValue('新版本')).toBe('V2');
    expect(propValue('新版本原文')).toBe('她翻出收据。');
    expect(button('核验并采纳道具修订')).toBeUndefined();
    expect(button('比较道具修订').disabled).toBe(true);
    expect(guiBridge.mock.calls.filter(([command]) => command.name === 'script.prop-revision' && command.action.kind === 'plan')).toHaveLength(oldPlanCalls);
    await act(async () => button('比较迁移、缩短、保留').click());
    expect(propValue('原道具出镜')).toBe('1');
    expect(propValue('替换道具素材')).toBe(replacementAsset);
    expect(propValue('新版本原文')).toBe('她翻出收据。');
    expect(button('比较道具修订').disabled).toBe(false);
    await act(async () => button('比较道具修订').click());
    expect(guiBridge.mock.calls.filter(([command]) => command.name === 'script.prop-revision' && command.action.kind === 'plan')).toHaveLength(oldPlanCalls + 1);
    expect(button('核验并采纳道具修订')).toBeDefined();
    expect(editorProjectStore.getSnapshot()).toBe(afterDraftEdit);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);

    // A changed selected replacement is cleared independently of the
    // still-valid original prop and edition. No old plan remains actionable.
    editorProjectStore.editProject(current => ({ ...current, assets:current.assets.map(asset =>
      asset.id === replacementAsset ? {...asset,sha256:'f'.repeat(64)} : asset) }), '替换素材字节登记变化');
    await act(refresh);
    expect(propValue('原道具出镜')).toBe('1');
    expect(propValue('替换道具素材')).toBe('');
    expect(propValue('新版本')).toBe('V2');
    expect(button('核验并采纳道具修订')).toBeUndefined();
    // Changing the actual original selected layer invalidates its identity,
    // not the unrelated causal draft's selected picture or its reason.
    editorProjectStore.editProject(current => ({ ...current, shots:current.shots.map(row => ({ ...row,
      layers:row.layers.map(layer => layer.id === prop.id ? {...layer,name:'原道具对象变化'} : layer),
    })) }), '原道具手修');
    await act(refresh);
    expect(propValue('原道具出镜')).not.toBe('1');
    expect(button('核验并采纳道具修订')).toBeUndefined();
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(3);
  });
});
