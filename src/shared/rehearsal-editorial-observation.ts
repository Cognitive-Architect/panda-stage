import { evaluateExportShotAtTime } from '../export-renderer/evaluateExportShotAtTime';
import { evaluatedLayerWorldMatrix, resolveLayerParentBindingAtTime } from '../domain/layer-parent-space';
import { pointThroughContactMatrix } from '../domain/services/LayerContactMarkService';
import { resolveCharacterPartVisualSource, resolveExpressionVisualSource, resolveMouthVisualSource } from '../domain/models/character';
import { contactHandBones } from '../domain/character-semantic-slots';
import { resolveCharacterActionForLayer } from '../domain/character-part-animation';
import { collectExportPreparationMedia } from '../domain/export-preparation';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import type { Layer } from '../domain/models/layer';
import type { Shot } from '../domain/models/shot';
import type { TimelineEvent } from '../domain/models/timeline-event';
import { z } from 'zod';
import { stableReceiptJson } from '../domain/scene/stable-receipt-json';
import { applyRehearsalChanges, readRehearsalValue, readShotTake, shotTakeOverrides, type RehearsalChange, type RehearsalScopeOptions } from '../domain/services/RehearsalChanges';
import { rehearsalSemanticContext } from '../domain/services/rehearsal-semantic-guards';
import { reachableCompositionShots } from '../domain/composition-playback';
import { IntentionalAirborneDeclarationSchema, IntentionalDeformationDeclarationSchema, IntentionalMissDeclarationSchema, type EditorialTransition } from '../domain/models/editorialSequence';
import { ANY_EVENT_TYPE_LABEL } from '../domain/services/TimelineEventBatchService';
import type { Project } from '../domain/models/project';
import { editorialClock, editorialSequence, editorialView, type EditorialSpan } from '../domain/selectors/editorialClock';
import { editorialSourceTime, editorialTimeForSource } from '../domain/selectors/editorialTiming';
import { saveEditorialSequence } from '../domain/services/EditorialSequenceService';
import { animationTargetIdentity } from '../domain/models/animationCore';
import type { directorMotionKeyLocator, DirectorReviewLocation } from './desktop-automation-director-api';
import { exportFrameIndexAtOrAfter, exportFrameTimeMs } from '../domain/timeline/frame-grid';
import { mapProjectTime } from '../domain/selectors/projectTime';
import { auditSourceActiveAt, matchesAuditNoteSource, readAuditSupportPoint } from '../domain/services/rehearsalObservationAudit';
import type { AuthoredReviewSource, EditorialReviewClue, EditorialContinuityEvidence, EditorialReviewEvidenceSchema } from './rehearsal-observation-audit';
import { resolveExportScope } from './export-types';
import { resolveLayerVisualParts } from '../domain/selectors/visualParts';
import { resolveActiveSkinIdAtTime, resolveLayerCharacter, activeRiglessAppearance, resolveEffectiveRig } from '../domain/selectors/layerCharacterAppearance';

export function rehearsalEditorialObservation(project: Project, sequenceId: string | undefined, startFrame: number, endFrame: number) {
  const audition = editorialView(project, sequenceId);
  const { durationMs } = editorialClock(audition);
  const startMs = exportFrameTimeMs(startFrame, audition.fps);
  const finalFrameMs = exportFrameTimeMs(endFrame, audition.fps);
  if (finalFrameMs >= durationMs) throw new Error(sequenceId ? '选段超出作品序列。' : '选段超出工程时长。');
  const endMs = Math.min(durationMs, exportFrameTimeMs(endFrame + 1, audition.fps));
  const scope = { kind: 'range' as const, startMs, endMs };
  return { audition, scope, range: resolveExportScope(audition, scope) };
}


export function editorialReviewOccurrences(audition: Project, shotId: string) {
  const { spans } = editorialClock(audition);
  return spans.flatMap((span, index) => {
    if (span.shot.id !== shotId || !span.occurrence || span.occurrence.exchange?.gap) return [];
    // In a transition the incoming occurrence is the primary picture source.
    // Do not advertise the outgoing tail as an authored primary target.
    const endMs = Math.min(span.endMs, spans[index + 1]?.startMs ?? span.endMs);
    const first = exportFrameIndexAtOrAfter(span.startMs, audition.fps);
    const last = exportFrameIndexAtOrAfter(endMs, audition.fps) - 1;
    return first <= last ? [{ id: span.occurrence.id, label: `出镜 ${index + 1} · ${span.startMs}–${endMs} ms`, first, last, takeId: span.occurrence.takeId }] : [];
  });
}

// Solve on the same integer export grid as the rendered picture. A repeat of
// the same Shot (or an outgoing transition contribution) is not this location.
function editorialReviewFrame(audition: Project, shotId: string, occurrenceId: string, frame: number) {
  const timeMs = exportFrameTimeMs(frame, audition.fps);
  const mapped = mapProjectTime(audition, timeMs);
  const shot = mapped.shot;
  const span = mapped.shotIndex === null ? undefined : editorialClock(audition).spans[mapped.shotIndex];
  if (timeMs >= mapped.totalDurationMs || !shot || shot.id !== shotId || mapped.occurrenceId !== occurrenceId ||
      span?.occurrence?.exchange?.gap) return;
  return { timeMs, sourceTimeMs: mapped.shotLocalTimeMs, shot, span, transition: mapped.transition };
}

/** Workbench options come from the current primary picture's actual take. */
export function editorialReviewTargets(audition: Project, shotId: string, occurrenceId: string, frame: number, takeId: string | null, layerId?: string) {
  const sample = editorialReviewFrame(audition, shotId, occurrenceId, frame);
  if (!sample || (sample.span?.occurrence?.takeId ?? null) !== takeId ||
      takeId && !audition.shotTakes?.some(set => set.shotId === shotId && set.takes.some(take => take.id === takeId))) return;
  const { shot, sourceTimeMs } = sample;
  const layers = shot.layers.map(layer => ({ id: layer.id, label: layer.name }));
  const byLayer = new Map(layers.map(row => [row.id, row.label]));
  const namedAudio = layerId ? new Set(shot.effectCues?.filter(cue => cue.sourceLayerId === layerId).flatMap(cue => cue.audioClipIds)) : undefined;
  const sources: (AuthoredReviewSource & { label: string })[] = [
    ...shot.dialogues.filter(row => (!layerId || row.speakerLayerId === layerId) && auditSourceActiveAt(row, sourceTimeMs))
      .map(row => ({ kind: 'dialogue' as const, id: row.id, label: '对白 · ' + row.text.slice(0, 45) })),
    ...shot.audioClips.filter(row => (!namedAudio || namedAudio.has(row.id)) && auditSourceActiveAt(row, sourceTimeMs))
      .map(row => ({ kind: 'audio-clip' as const, id: row.id, label: '音轨 · ' + row.name })),
    ...shot.timelineEvents.filter(row => (!layerId || row.layerId === layerId) && auditSourceActiveAt(row, sourceTimeMs))
      .map(row => ({ kind: 'timeline-event' as const, id: row.id,
        label: ANY_EVENT_TYPE_LABEL[row.type] + ' · ' + (byLayer.get(row.layerId) ?? '') + ' · ' + row.startMs + ' ms' })),
    ...(shot.timelineMarkers ?? []).filter(row => (!layerId || row.footContact?.layerId === layerId) && row.timeMs === sourceTimeMs)
      .map(row => ({ kind: 'marker' as const, id: row.id, label: '标记 · ' + row.name })),
  ];
  const actor = shot.layers.find(row => row.id === layerId && row.source.kind === 'character');
  const actorCharacterId=actor?.source.kind==='character'?actor.source.characterId:undefined;
  const effective = actor && resolveLayerCharacter(audition, actor,
    resolveActiveSkinIdAtTime(audition.characters.find(row=>row.id===actorCharacterId),actor,shot.timelineEvents,sourceTimeMs));
  const deformationBones = !sample.transition && actor && effective?.mode === 'adaptive-parts' && !activeRiglessAppearance(effective, actor)
    ? effective.bones?.map(bone => ({ id: bone.id, label: bone.name })) ?? [] : [];
  return { layers, sources, sourceTimeMs, deformationBones };
}

/** Pin the exact non-clock event semantics and resolved action definition.
 * Ordinary native shifts change only start/end. Same-ID content replacements
 * and a changed action source require the director to declare intent again. */
function airborneEventIdentity(project: Project, actor: Layer, event: TimelineEvent) {
  if (actor.source.kind !== 'character' || (event.type !== 'move' && event.type !== 'character-action')) return;
  const { startMs: _start, endMs: _end, ...content } = event;
  void _start; void _end;
  const character = resolveLayerCharacter(project, actor);
  if (!character) return;
  const action = event.type === 'character-action' && 'actions' in character
    ? character.actions?.find(row => row.id === event.actionId) : undefined;
  if (event.type === 'character-action' && !action) return;
  const animation = action && 'animationId' in action ? project.animations.find(row => row.id === action.animationId) : undefined;
  if (action && 'animationId' in action && !animation) return;
  return bytesToHex(sha256(stableReceiptJson({ content, action, animation })));
}

// New declarations pin the exact effective actor registration as well as the
// event. Legacy declarations retain their previous event-only validity.
function airborneActorIdentity(project: Project, shot: Shot, actor: Layer, sourceTimeMs: number) {
  const source = actor.source;
  if (source.kind !== 'character') return;
  const definition = project.characters.find(row => row.id === source.characterId);
  const skinId = resolveActiveSkinIdAtTime(definition, actor, shot.timelineEvents, sourceTimeMs);
  const effective = resolveLayerCharacter(project, actor, skinId);
  if (!effective) return;
  const { name: _name, defaultVoiceProfileId: _voice, subtitleStylePreference: _subtitle, ...registration } = effective;
  void _name; void _voice; void _subtitle;
  return bytesToHex(sha256(stableReceiptJson({ source, appearance: actor.characterAppearance, skinId, registration })));
}

type MissRelation = z.infer<typeof import('../domain/models/editorialSequence').IntentionalMissScopeSchema>;
function legacyMissIdentity(project:Project,shotId:string,occurrenceId:string,layerId:string,relation:MissRelation) {
  const at = (frame:number) => editorialReviewFrame(project,shotId,occurrenceId,frame);
  const first=at(relation.startFrame),last=at(relation.endFrame-1);
  if (!first || !last || first.transition || last.transition || first.span?.reverse || first.span?.rate!==1) return;
  const actor=first.shot.layers.find(row=>row.id===layerId);
  const prop=first.shot.layers.find(row=>row.id===relation.propLayerId);
  if (actor?.source.kind!=='character'||prop?.source.kind!=='asset'||actor.id===prop.id) return;
  const characterId=actor.source.characterId;
  const character=project.characters.find(row=>row.id===characterId);
  if (character?.mode!=='adaptive-parts'||activeRiglessAppearance(character,actor)||
      !contactHandBones(resolveEffectiveRig(character,actor)).some(row=>row.id===relation.handId)||
      !prop.contactMarks?.some(row=>row.id===relation.gripMarkId&&row.kind==='grip')) return;
  // Export collection is visibility-dependent. Seal the actual selected
  // prop and all explicitly projected raster registrations even if hidden;
  // a rendered collection alone is not source identity evidence.
  const mediaIds=new Set([prop.source.assetId]);
  const register=(source:{kind:string;assetId?:string}|null|undefined)=>{
    if (!source) return true;
    if (source.kind!=='image'||!source.assetId) return false;
    mediaIds.add(source.assetId); return true;
  };
  for (const layer of [actor,prop]) for (const row of collectExportPreparationMedia(
    {...project,shots:[first.shot]},layer.id,undefined,[])) mediaIds.add(row.asset.id);
  const skins=[];
  for(let frame=relation.startFrame;frame<relation.endFrame;frame++) {
    const sample=at(frame);
    if (!sample||sample.transition) return;
    const activeSkin=resolveActiveSkinIdAtTime(character,actor,sample.shot.timelineEvents,sample.sourceTimeMs);
    const resolved=resolveLayerCharacter(project,actor,activeSkin);
    if (resolved?.mode!=='adaptive-parts'||!resolved.bones?.some(row=>row.id===relation.handId)||
        resolved.talkingAnimationId||Object.keys(resolved.expressionTalkingSources??{}).length||
        sample.shot.timelineEvents.some(event=>event.layerId===actor.id&&event.type==='character-action'&&
          auditSourceActiveAt(event,sample.sourceTimeMs)&&resolved.actions?.some(action=>action.id===event.actionId&&'animationId' in action))||
        !resolved.parts.every(part=>register(resolveCharacterPartVisualSource(part)))||
        !(resolved.expressions??[]).every(expression=>register(resolveExpressionVisualSource(expression)))||
        !register(resolveMouthVisualSource(resolved))||
        !(resolved.mouthPoseSet?.poses??[]).every(pose=>register(pose.source))) return;
    skins.push(activeSkin);
  }
  const media=[...mediaIds].sort().map(id=>project.assets.find(row=>row.id===id));
  // Only ordinary raster registrations are proven here; dynamic FLA or
  // animation-backed sources need their own definition-level proof.
  if (media.some(row=>row?.kind!=='image'||!row.sha256||row.flaGraphicFrame||
      !['image/png','image/jpeg','image/webp','image/gif','image/bmp'].includes(row.mimeType))) return;
  const takeId=first.span?.occurrence?.takeId??project.shotTakes?.find(row=>row.shotId===shotId)?.activeId??null;
  return {characterId,takeId,mediaIds,identity:bytesToHex(sha256(stableReceiptJson({relation,actor,prop,
    context:first.shot,character,media,skins,fps:project.fps,firstSource:first.sourceTimeMs,lastSource:last.sourceTimeMs,takeId})))};
}

type MissWindow = { startMs: number; endMs: number };
const sameMissRelation = (a:MissRelation,b:MissRelation) => a.propLayerId===b.propLayerId &&
  a.handId===b.handId && a.gripMarkId===b.gripMarkId;
const sameMissFrames = (a:MissRelation,b:MissRelation) => sameMissRelation(a,b) &&
  a.startFrame===b.startFrame && a.endFrame===b.endFrame;
const sameMissWindow = (a:MissWindow,b:MissWindow) => a.startMs===b.startMs && a.endMs===b.endMs;

// A source boundary is half-open (unlike a sample, sourceOut itself is legal).
function missSourceBoundary(span:EditorialSpan,timeMs:number) {
  return timeMs>=span.endMs ? span.sourceOutMs : editorialSourceTime(span,timeMs);
}
function missSpan(project:Project,shotId:string,occurrenceId:string) {
  const spans=editorialClock(project).spans;
  const matching=spans.filter(row=>row.occurrence?.id===occurrenceId);
  const span=matching[0];
  if (matching.length!==1||!span||span.shot.id!==shotId||span.reverse||span.occurrence?.exchange?.gap) return;
  return {span,primaryStart:span.startMs+span.transitionMs,
    primaryEnd:Math.min(span.endMs,spans[span.index+1]?.startMs ?? span.endMs)};
}
function missSourceWindow(project:Project,shotId:string,occurrenceId:string,relation:MissRelation):MissWindow|undefined {
  const native=missSpan(project,shotId,occurrenceId);
  if (!native) return;
  const {span,primaryStart,primaryEnd}=native;
  const start=exportFrameTimeMs(relation.startFrame,project.fps),last=exportFrameTimeMs(relation.endFrame-1,project.fps);
  if (start<primaryStart || last>=primaryEnd) return;
  const end=Math.min(primaryEnd,exportFrameTimeMs(relation.endFrame,project.fps));
  const window={startMs:missSourceBoundary(span,start),endMs:missSourceBoundary(span,end)};
  return window.endMs>window.startMs ? window : undefined;
}
function currentMissFrames(project:Project,shotId:string,occurrenceId:string,relation:MissRelation,window:MissWindow):MissRelation|undefined {
  const native=missSpan(project,shotId,occurrenceId);
  if (!native) return;
  const {span,primaryStart,primaryEnd}=native;
  // Do not expand or partly certify a declaration trimmed by a cut/blend.
  if (window.startMs<missSourceBoundary(span,primaryStart)||window.endMs>missSourceBoundary(span,primaryEnd)) return;
  const first=exportFrameIndexAtOrAfter(primaryStart,project.fps),end=exportFrameIndexAtOrAfter(primaryEnd,project.fps);
  if (!Number.isSafeInteger(first)||!Number.isSafeInteger(end)) return;
  const lower=(source:number)=>{
    let lo=first,hi=end;
    while(lo<hi){const mid=lo+Math.floor((hi-lo)/2);
      if (editorialSourceTime(span,exportFrameTimeMs(mid,project.fps))<source) lo=mid+1; else hi=mid;}
    return lo;
  };
  const startFrame=lower(window.startMs),endFrame=lower(window.endMs);
  if (startFrame===endFrame||endFrame>1_000_000) return;
  return {...relation,startFrame,endFrame};
}

/** Pin only the actual authored actor/prop, effective native dependencies and
 * managed visual registrations, not the editorial position or unrelated shot
 * data. Geometry/visibility remains a separate unverified observation. */
function scopedMissIdentity(project:Project,shotId:string,occurrenceId:string,layerId:string,relation:MissRelation,window:MissWindow) {
  const native=missSpan(project,shotId,occurrenceId);
  if (!native||!currentMissFrames(project,shotId,occurrenceId,relation,window)) return;
  const {shot,occurrence}=native.span;
  const actor=shot.layers.find(row=>row.id===layerId),prop=shot.layers.find(row=>row.id===relation.propLayerId);
  if (actor?.source.kind!=='character'||prop?.source.kind!=='asset'||actor.id===prop.id) return;
  const characterId=actor.source.characterId, character=project.characters.find(row=>row.id===characterId);
  if (character?.mode!=='adaptive-parts'||activeRiglessAppearance(character,actor)||
      !contactHandBones(resolveEffectiveRig(character,actor)).some(row=>row.id===relation.handId)||
      !prop.contactMarks?.some(row=>row.id===relation.gripMarkId&&row.kind==='grip')) return;
  const takeSet=project.shotTakes?.find(row=>row.shotId===shotId),takeId=occurrence?.takeId??takeSet?.activeId??null;
  if (takeId&&!takeSet?.takes.some(row=>row.id===takeId)) return;
  const dependencies=new Map<string,Layer>();
  const visit=(id:string):boolean=>{
    if (dependencies.has(id)) return true;
    const layer=shot.layers.find(row=>row.id===id);
    if (!layer||layer.particleEmitter||!['asset','character','control'].includes(layer.source.kind)) return false;
    dependencies.set(id,layer);
    const parents=new Set([resolveLayerParentBindingAtTime(layer,window.startMs).parentLayerId,
      ...(layer.parentKeys??[]).filter(key=>key.timeMs>window.startMs&&key.timeMs<window.endMs).map(key=>key.parentLayerId),
      layer.animationTimeLink?.sourceLayerId]);
    return [...parents].every(parent=>!parent||visit(parent));
  };
  if (!visit(layerId)||!visit(prop.id)) return;
  const layers=[...dependencies.values()].sort((a,b)=>a.id.localeCompare(b.id));
  const events=shot.timelineEvents.filter(event=>dependencies.has(event.layerId));
  const mediaIds=new Set<string>();
  const register=(source:{kind:string;assetId?:string}|null|undefined)=>{
    if (!source) return true;
    if (source.kind!=='image'||!source.assetId) return false;
    mediaIds.add(source.assetId);return true;
  };
  const registrations=[];
  for (const layer of layers) {
    if (layer.source.kind==='asset') mediaIds.add(layer.source.assetId);
    // This native relation deliberately does not traverse the whole Shot's
    // projected media (which also contains unrelated dialogue/visibility clocks).
    if (layer.source.kind!=='character') continue;
    const sourceCharacterId=layer.source.characterId;
    const definition=project.characters.find(row=>row.id===sourceCharacterId);
    if (definition?.mode!=='adaptive-parts'||activeRiglessAppearance(definition,layer)) return;
    const ownedEvents=events.filter(event=>event.layerId===layer.id);
    // The formal renderer uses the authored Clip's frozen Part source
    // before falling back to the live definition. It is also the original
    // bitmap fallback for explicit Part replacement. Prove its registration
    // and bytes alongside the existing live/skin/attachment sources, even
    // when the current definition no longer names that bitmap.
    if (!(layer.shotMotion?.adaptiveBasis?.parts??[]).every(part=>register(part.visualSource))) return;
    // Native attachment overrides can persist while their layer is hidden.
    if (!Object.values(layer.characterPartOverrides??{}).every(row=>register(row.visual?.source))||
        !ownedEvents.every(event=>event.type!=='character-part-attachment'||event.startMs>=window.endMs||
          event.attachment.kind!=='source'||register(event.attachment.visual.source))) return;
    const times=new Set([window.startMs,window.endMs-1]);
    for (const event of ownedEvents) for (const edge of [event.startMs,event.endMs]) {
      if (edge>=window.startMs&&edge<window.endMs) times.add(edge);
      if(edge-1>=window.startMs&&edge-1<window.endMs) times.add(edge-1);
    }
    const bySkin=new Map<string|null,unknown>();
    for (const time of [...times].sort((a,b)=>a-b)) {
      const skin=resolveActiveSkinIdAtTime(definition,layer,shot.timelineEvents,time);
      if (bySkin.has(skin)) continue;
      const resolved=resolveLayerCharacter(project,layer,skin);
      if (resolved?.mode!=='adaptive-parts'||(layer.id===layerId&&!resolved.bones?.some(row=>row.id===relation.handId))||
          resolved.talkingAnimationId||Object.keys(resolved.expressionTalkingSources??{}).length||
          ownedEvents.some(event=>{
            if (event.type!=='character-action'||event.startMs>=window.endMs||event.endMs<window.startMs) return false;
            const action=resolveCharacterActionForLayer(resolved,event.actionId,layer.id);
            return !action||'animationId' in action;
          })||
          !resolved.parts.every(part=>register(resolveCharacterPartVisualSource(part)))||
          !(resolved.expressions??[]).every(expression=>register(resolveExpressionVisualSource(expression)))||
          !register(resolveMouthVisualSource(resolved))||!(resolved.mouthPoseSet?.poses??[]).every(pose=>register(pose.source))) return;
      const {name:_name,defaultVoiceProfileId:_voice,subtitleStylePreference:_subtitle,...registration}=resolved;
      void _name;void _voice;void _subtitle;
      bySkin.set(skin,registration);
    }
    registrations.push({layerId:layer.id,skins:[...bySkin]});
  }
  const media=[...mediaIds].sort().map(id=>project.assets.find(row=>row.id===id));
  if (media.some(row=>row?.kind!=='image'||!row.sha256||row.flaGraphicFrame||
      !['image/png','image/jpeg','image/webp','image/gif','image/bmp'].includes(row.mimeType))) return;
  const layerProof=layers.map(({name,locked,zIndex,...layer})=>{void name;void locked;void zIndex;return layer;});
  const mediaProof=media.flatMap(row=>row?.kind==='image'?[{id:row.id,relativePath:row.relativePath,kind:row.kind,
    mimeType:row.mimeType,sha256:row.sha256,width:row.width,height:row.height}]:[]);
  return {characterId,takeId,mediaIds,identity:bytesToHex(sha256(stableReceiptJson({
    relation:{propLayerId:relation.propLayerId,handId:relation.handId,gripMarkId:relation.gripMarkId},window,layerId,
    layers:layerProof,events,registrations,media:mediaProof,takeId,fps:project.fps,
  })))};
}

function missReview(project:Project,shotId:string,clue:EditorialReviewClue) {
  if (clue.technique?.kind!=='intentional-miss'||!clue.layerId) return;
  const relation=clue.technique.relation;
  const occurrence=editorialSequence(project)?.occurrences.find(row=>row.id===clue.occurrenceId);
  const matching=(occurrence?.intentionalMisses??[]).filter(row=>row.layerId===clue.layerId&&sameMissRelation(row.relation,relation));
  const candidates=matching.map(row=>({row,frames:row.sourceWindow ? currentMissFrames(project,shotId,clue.occurrenceId,row.relation,row.sourceWindow) : row.relation}));
  // Prefer the current native window; original absolute frames are accepted as
  // a historical locator only if there is exactly one matching declaration.
  const exact=candidates.filter(entry=>entry.frames&&sameMissFrames(entry.frames,relation));
  const historical=candidates.filter(entry=>sameMissFrames(entry.row.relation,relation));
  const overlapping=candidates.filter(entry=>entry.frames&&entry.frames.startFrame<relation.endFrame&&entry.frames.endFrame>relation.startFrame);
  const entry=exact.length===1 ? exact[0] : !exact.length&&historical.length===1 ? historical[0]
    : !exact.length&&!historical.length&&overlapping.length===1 ? overlapping[0] : undefined;
  const saved=entry?.row;
  const frames=entry?.frames??relation;
  const window=saved?.sourceWindow??missSourceWindow(project,shotId,clue.occurrenceId,frames);
  const proof=window&&(!matching.length||saved)&&(!saved||entry?.frames) ? saved&&!saved.sourceWindow
    ? legacyMissIdentity(project,shotId,clue.occurrenceId,clue.layerId,frames)
    : window&&scopedMissIdentity(project,shotId,clue.occurrenceId,clue.layerId,frames,window) : undefined;
  const valid=proof&&(!saved||saved.projectId===project.id&&saved.sequenceId===project.activeEditorialSequenceId&&
    saved.occurrenceId===clue.occurrenceId&&saved.shotId===shotId&&saved.characterId===proof.characterId&&
    saved.takeId===proof.takeId&&saved.identity===proof.identity);
  return {saved,frames,window,valid,mediaIds:valid&&proof?proof.mediaIds:undefined};
}

/** Trusted observation callers recheck these exact managed image bytes. */
export function editorialMissMediaIds(project:Project,shotId:string,clue:EditorialReviewClue) {
  return missReview(project,shotId,clue)?.mediaIds;
}

export function saveIntentionalMiss(project:Project,sequenceId:string,shotId:string,clue:EditorialReviewClue,expectedTakeId:string|null) {
  const sequence=editorialSequence(project,sequenceId), occurrence=sequence?.occurrences.find(row=>row.id===clue.occurrenceId);
  const audition=editorialView(project,sequenceId);
  if (!sequence||!occurrence||clue.technique?.kind!=='intentional-miss'||!clue.layerId||
      (occurrence.takeId??null)!==expectedTakeId||clue.frame<clue.technique.relation.startFrame||clue.frame>=clue.technique.relation.endFrame)
    throw Error('请选择当前出镜和明确的漏接帧段。');
  const relation=clue.technique.relation,sourceWindow=missSourceWindow(audition,shotId,occurrence.id,relation);
  const proof=sourceWindow&&scopedMissIdentity(audition,shotId,occurrence.id,clue.layerId,relation,sourceWindow);
  if (!proof) throw Error('未核实具体接手者、手骨、道具握点或帧段；未保存声明。');
  const value=IntentionalMissDeclarationSchema.parse({projectId:project.id,sequenceId,occurrenceId:occurrence.id,shotId,
    characterId:proof.characterId,takeId:proof.takeId,identity:proof.identity,layerId:clue.layerId,relation,sourceWindow,reason:clue.note});
  return saveEditorialSequence(project,{...sequence,occurrences:sequence.occurrences.map(row=>row.id!==occurrence.id?row:{
    ...row,intentionalMisses:[...(row.intentionalMisses??[]).filter(entry=>entry.layerId!==value.layerId||!sameMissRelation(entry.relation,value.relation)||
      !(entry.sourceWindow&&sourceWindow ? sameMissWindow(entry.sourceWindow,sourceWindow) : sameMissFrames(entry.relation,value.relation))),value]})});
}

/** Named choices for the same native seam command used by Agent. Selection
 * never guesses a same-name actor; both actual layer occurrences are explicit. */
export function editorialContinuityChoices(project: Project, occurrenceId: string, frame: number, actorLayerId: string) {
  if (!Number.isSafeInteger(frame)||frame<1) return [];
  const spans=editorialClock(project).spans;
  const right=spans.find(row=>row.occurrence?.id===occurrenceId);
  const left=right&&spans[right.index-1];
  if (!left?.occurrence||!right?.occurrence||right.transitionMs||left.reverse||right.reverse||left.rate!==1||right.rate!==1||
      left.occurrence.dialogueOffsetMs||right.occurrence.dialogueOffsetMs) return [];
  const before=editorialReviewFrame(project,left.shot.id,left.occurrence.id,frame-1);
  const after=editorialReviewFrame(project,right.shot.id,right.occurrence.id,frame);
  if (!before||!after||before.transition||after.transition) return [];
  const actor=after.shot.layers.find(row=>row.id===actorLayerId);
  if (actor?.source.kind!=='character') return [];
  const characterId=actor.source.characterId;
  const definition=project.characters.find(row=>row.id===characterId);
  const rig=(shot:Shot,layer:Layer,time:number)=>resolveLayerCharacter(project,layer,
    resolveActiveSkinIdAtTime(definition,layer,shot.timelineEvents,time));
  const b=rig(after.shot,actor,after.sourceTimeMs);
  if (b?.mode!=='adaptive-parts') return [];
  const endpoint=(span:EditorialSpan,layer:Layer,boneId:string)=>({occurrenceId:span.occurrence!.id,shotId:span.shot.id,
    takeId:span.occurrence!.takeId??project.shotTakes?.find(row=>row.shotId===span.shot.id)?.activeId??null,
    actorLayerId:layer.id,boneId});
  return before.shot.layers.flatMap(a=>{
    if (a.source.kind!=='character'||a.source.characterId!==characterId) return [];
    const r=rig(before.shot,a,before.sourceTimeMs);
    if (r?.mode!=='adaptive-parts') return [];
    return (b.bones??[]).flatMap(bone=>r.bones?.some(row=>row.id===bone.id&&stableReceiptJson(row)===stableReceiptJson(bone))
      ? [{label:before.shot.name+' · '+a.name+' → '+after.shot.name+' · '+actor.name+' / '+(bone.name??'未命名骨骼'),
        value:{left:endpoint(left,a,bone.id),right:endpoint(right,actor,bone.id)}}] : []);
  });
}

/** Extra seam checks are explicit native endpoint pairs, not a second
 * continuity model. A matching registration identifies a compatible choice;
 * the observation itself still checks visibility, Take, coordinate and time. */
export function editorialContinuityDetailChoices(project:Project,rule:NonNullable<EditorialReviewClue['continuity']>,frame:number) {
  const before=editorialReviewFrame(project,rule.left.shotId,rule.left.occurrenceId,frame-1);
  const after=editorialReviewFrame(project,rule.right.shotId,rule.right.occurrenceId,frame);
  const empty={props:[],heads:[],targets:[]};
  if (!before||!after||before.transition||after.transition||before.span?.index===undefined||after.span?.index!==before.span.index+1) return empty;
  const samples=[before,after] as const;
  const endpoints=[rule.left,rule.right] as const;
  if (samples.some((sample,i)=>{
    const set=project.shotTakes?.find(row=>row.shotId===sample.shot.id);
    const take=sample.span?.occurrence?.takeId??set?.activeId??null;
    return take!==endpoints[i]!.takeId||!!take&&!set?.takes.some(row=>row.id===take)||
      sample.span?.reverse||sample.span?.rate!==1||!!sample.span?.occurrence?.dialogueOffsetMs;
  })) return empty;
  const images=(sample:typeof before,spec:typeof rule.left)=>sample.shot.layers.flatMap(layer=>{
    if (layer.id===spec.actorLayerId||layer.id===sample.shot.backgroundLayerId||layer.source.kind!=='asset') return [];
    const assetId=layer.source.assetId, asset=project.assets.find(row=>row.id===assetId);
    return asset?.kind==='image'&&asset.sha256&&!asset.flaGraphicFrame ? [{layer,asset,registration:stableReceiptJson([assetId,asset.sha256])}] : [];
  });
  const [a,b]=samples.map((sample,i)=>images(sample,endpoints[i]!));
  const targets=a!.flatMap(left=>b!.filter(right=>right.registration===left.registration).map(right=>({
    label:left.layer.name+' → '+right.layer.name,
    left:left.layer.id,right:right.layer.id,
  })));
  const props=a!.flatMap(left=>b!.filter(right=>right.registration===left.registration).flatMap(right=>
    (left.layer.contactMarks??[]).filter(mark=>mark.kind==='grip'&&!mark.anchorBoneId).flatMap(mark=>
      (right.layer.contactMarks??[]).filter(other=>stableReceiptJson(other)===stableReceiptJson(mark)).map(other=>({
        label:left.layer.name+' · '+mark.name+' → '+right.layer.name+' · '+other.name,
        left:{layerId:left.layer.id,gripMarkId:mark.id},right:{layerId:right.layer.id,gripMarkId:other.id},
      })))));
  const bones=(sample:typeof before,spec:typeof rule.left)=>{
    const actor=sample.shot.layers.find(row=>row.id===spec.actorLayerId);
    if (actor?.source.kind!=='character') return [];
    const characterId=actor.source.characterId,definition=project.characters.find(row=>row.id===characterId);
    const rig=resolveLayerCharacter(project,actor,resolveActiveSkinIdAtTime(definition,actor,sample.shot.timelineEvents,sample.sourceTimeMs));
    return rig?.mode==='adaptive-parts'?(rig.bones??[]).filter(bone=>bone.partId):[];
  };
  const [leftBones,rightBones]=samples.map((sample,i)=>bones(sample,endpoints[i]!));
  const heads=leftBones!.flatMap(left=>rightBones!.filter(right=>stableReceiptJson(left)===stableReceiptJson(right)).map(right=>({
    label:(left.name??'未命名骨骼')+' → '+(right.name??'未命名骨骼'),left:left.id,right:right.id,
  })));
  return {props,heads,targets};
}

/** Native adjacent-frame comparison only. The director explicitly names both
 * occurrence-local endpoints; no same-name actor/prop or Shot fallback. */
export function editorialContinuityEvidence(audition:Project,clue:EditorialReviewClue):EditorialContinuityEvidence|undefined {
  const rule=clue.continuity;
  if (!rule) return;
  const leftFrame=clue.frame-1,rightFrame=clue.frame,tolerancePx=rule.tolerancePx??2;
  const base={evidence:'authored-stage-world-seam' as const,leftFrame,rightFrame,tolerancePx};
  const unavailable=(reason:string):EditorialContinuityEvidence=>({...base,status:'unavailable',reason});
  const spans=editorialClock(audition).spans;
  const leftSpan=spans.find(row=>row.occurrence?.id===rule.left.occurrenceId);
  const rightSpan=spans.find(row=>row.occurrence?.id===rule.right.occurrenceId);
  if (!leftSpan||!rightSpan||rightSpan.index!==leftSpan.index+1||rightSpan.transitionMs||
      leftSpan.reverse||rightSpan.reverse||leftSpan.rate!==1||rightSpan.rate!==1||
      leftSpan.occurrence?.dialogueOffsetMs||rightSpan.occurrence?.dialogueOffsetMs)
    return unavailable('非当前相邻普通硬切或源时钟尚不可核。');
  const endpoint=(spec:typeof rule.left,frame:number)=>{
    const sample=editorialReviewFrame(audition,spec.shotId,spec.occurrenceId,frame);
    if (!sample||sample.transition) return;
    const {shot,sourceTimeMs,timeMs,span}=sample;
    const takeSet=audition.shotTakes?.find(row=>row.shotId===shot.id),takeId=span?.occurrence?.takeId??takeSet?.activeId??null;
    if (takeId!==spec.takeId||takeId&&!takeSet?.takes.some(row=>row.id===takeId)) return;
    const actor=shot.layers.find(row=>row.id===spec.actorLayerId);
    if (actor?.source.kind!=='character') return;
    const characterId=actor.source.characterId;
    const definition=audition.characters.find(row=>row.id===characterId);
    const skin=resolveActiveSkinIdAtTime(definition,actor,shot.timelineEvents,sourceTimeMs);
    const effective=resolveLayerCharacter(audition,actor,skin);
    const bone=effective?.mode==='adaptive-parts'?effective.bones?.find(row=>row.id===spec.boneId):undefined;
    if (!bone) return;
    const evaluated=evaluateExportShotAtTime(audition,shot,sourceTimeMs,undefined,undefined,undefined,undefined,spec.occurrenceId).layers;
    const joint=readAuditSupportPoint(audition,shot,evaluated,{layerId:actor.id,boneId:spec.boneId,startFrame:frame,endFrame:frame});
    if (!joint) return;
    let prop:NonNullable<NonNullable<EditorialContinuityEvidence['left']>['prop']>|undefined;
    let registration:string|undefined;
    if (spec.prop) {
      const native=shot.layers.find(row=>row.id===spec.prop!.layerId), visual=evaluated.find(row=>row.id===spec.prop!.layerId);
      const actorVisual=evaluated.find(row=>row.id===actor.id);
      const mark=native?.contactMarks?.find(row=>row.id===spec.prop!.gripMarkId&&row.kind==='grip'&&!row.anchorBoneId);
      if (native?.source.kind!=='asset'||!visual?.visible||visual.opacity<=.01||visual.parentAttachmentFallback||
          visual.parentSpaceUnavailable||visual.effectiveCameraSpace==='screen'||!mark||!actorVisual||
          Math.abs((visual.effectiveDepth??0)-(actorVisual.effectiveDepth??0))>1e-6) return;
      const assetId=native.source.assetId, asset=audition.assets.find(row=>row.id===assetId);
      if (asset?.kind!=='image'||!asset.sha256||asset.flaGraphicFrame||visual.assetId!==assetId) return;
      const parent=resolveLayerParentBindingAtTime(native,sourceTimeMs).parentLayerId;
      const grip=pointThroughContactMatrix(evaluatedLayerWorldMatrix(visual),mark.start);
      if (!Number.isFinite(grip.x)||!Number.isFinite(grip.y)) return;
      prop={grip,owner:parent===actor.id?'selected-actor':parent?'other-layer':'unowned',...(spec.prop.expectedOwner&&{expectedOwner:spec.prop.expectedOwner})};
      registration=stableReceiptJson({assetId,sha256:asset.sha256,mark});
    }
    let gaze:NonNullable<NonNullable<EditorialContinuityEvidence['left']>['gaze']>|undefined;
    let gazeRegistration:string|undefined;
    if (spec.gaze) {
      const headBone=effective?.mode==='adaptive-parts'?effective.bones?.find(row=>row.id===spec.gaze!.headBoneId):undefined;
      const aim=shot.layers.find(row=>row.id===spec.gaze!.targetLayerId);
      const aimVisual=evaluated.find(row=>row.id===aim?.id),actorVisual=evaluated.find(row=>row.id===actor.id);
      if (!headBone||!aim||aim.id===actor.id||aim.source.kind!=='asset'||!aimVisual?.visible||aimVisual.opacity<=.01||
          aimVisual.control||aimVisual.parentAttachmentFallback||aimVisual.parentSpaceUnavailable||aimVisual.effectiveCameraSpace==='screen'||
          !actorVisual||Math.abs((aimVisual.effectiveDepth??0)-(actorVisual.effectiveDepth??0))>1e-6) return;
      if (!headBone.partId||!resolveLayerVisualParts(audition,shot,actorVisual,sourceTimeMs,undefined,{omitTemporalEffects:true}).parts.some(part=>
          part.source.kind==='adaptive-part'&&part.source.characterPartId===headBone.partId&&part.visible!==false&&
          (part.opacity??1)*actorVisual.opacity>.01&&part.localRect.width>0&&part.localRect.height>0&&
          !part.vectorSkin?.fallback&&!part.bitmapSkinStatus?.fallback&&
          audition.assets.some(asset=>asset.id===part.assetId&&asset.kind==='image'))) return;
      const aimAssetId=aim.source.assetId;
      const asset=audition.assets.find(row=>row.id===aimAssetId);
      if (asset?.kind!=='image'||!asset.sha256||asset.flaGraphicFrame||aimVisual.assetId!==asset.id) return;
      const probe={layerId:actor.id,boneId:headBone.id,startFrame:frame,endFrame:frame};
      const head=readAuditSupportPoint(audition,shot,evaluated,probe);
      const angle=spec.gaze.axisDeg*Math.PI/180;
      const facing=readAuditSupportPoint(audition,shot,evaluated,probe,{x:Math.cos(angle),y:Math.sin(angle)});
      const target=pointThroughContactMatrix(evaluatedLayerWorldMatrix(aimVisual),{x:0,y:0});
      if (!head||!facing||Math.hypot(target.x-head.x,target.y-head.y)<2||Math.hypot(facing.x-head.x,facing.y-head.y)<1e-6) return;
      const error=Math.atan2(facing.y-head.y,facing.x-head.x)-Math.atan2(target.y-head.y,target.x-head.x);
      gaze={head,target,headingErrorDeg:Math.abs(Math.atan2(Math.sin(error),Math.cos(error))*180/Math.PI),basis:'calibrated-head-axis-not-eye-pixels'};
      gazeRegistration=stableReceiptJson({headBone,assetId:asset.id,sha256:asset.sha256});
    }
    return {characterId,bone:stableReceiptJson(bone),registration,gazeRegistration,sample:{occurrenceId:spec.occurrenceId,shotId:shot.id,
      takeId,frame,timeMs,sourceTimeMs,joint,...(prop&&{prop}),...(gaze&&{gaze})}};
  };
  try {
    const left=endpoint(rule.left,leftFrame),right=endpoint(rule.right,rightFrame);
    if (!left||!right||left.characterId!==right.characterId||left.bone!==right.bone||left.registration!==right.registration||left.gazeRegistration!==right.gazeRegistration)
      return unavailable('出镜、演法、指定关节或道具握点的同源注册未核实。');
    const distance=(a:{x:number;y:number},b:{x:number;y:number})=>Math.hypot(a.x-b.x,a.y-b.y);
    const jointDistancePx=distance(left.sample.joint,right.sample.joint);
    const lp=left.sample.prop,rp=right.sample.prop;
    const propDistancePx=lp&&rp?distance(lp.grip,rp.grip):undefined;
    const gripOffsetDeltaPx=lp&&rp?distance({x:lp.grip.x-left.sample.joint.x,y:lp.grip.y-left.sample.joint.y},
      {x:rp.grip.x-right.sample.joint.x,y:rp.grip.y-right.sample.joint.y}):undefined;
    const measured:NonNullable<EditorialContinuityEvidence['differences']>=[];
    if (jointDistancePx>tolerancePx) measured.push('joint-displacement');
    if (propDistancePx!==undefined&&propDistancePx>tolerancePx) measured.push('prop-displacement');
    if (gripOffsetDeltaPx!==undefined&&gripOffsetDeltaPx>tolerancePx) measured.push('grip-offset');
    if (lp&&rp&&(lp.owner!==(lp.expectedOwner??'selected-actor')||rp.owner!==(rp.expectedOwner??'selected-actor'))) measured.push('ownership');
    if ([left.sample.gaze,right.sample.gaze].some(row=>row&&row.headingErrorDeg>(rule.gazeToleranceDeg??20))) measured.push('gaze-heading');
    // A director's explicit exception applies to one metric on these exact
    // adjoining occurrence/Take endpoints only; measurements remain visible.
    const exempted=rule.intentionalJump&&measured.includes(rule.intentionalJump.metric)?rule.intentionalJump:undefined;
    const differences=measured.filter(metric=>metric!==exempted?.metric);
    return {...base,status:differences.length?'difference':exempted?'intentional-jump':'within-tolerance',
      differences,...(exempted&&{exempted}),left:left.sample,right:right.sample,jointDistancePx,
      ...(propDistancePx!==undefined&&{propDistancePx,gripOffsetDeltaPx})};
  } catch {return unavailable('原生关节或道具场景求值不可用。');}
}

type EditorialReviewEvidence = z.infer<typeof EditorialReviewEvidenceSchema>;
type EditorialReviewPosition = Pick<EditorialReviewEvidence, 'authored' | 'technique'> & {
  position: NonNullable<EditorialReviewEvidence['position']>;
};

type Deformation = Extract<NonNullable<EditorialReviewClue['technique']>, {kind:'intentional-deformation'}>;

function deformationSource(project: Project, shot: Shot, actor: Layer, event: TimelineEvent, sourceTimeMs: number,
  rule: Deformation['rule'], savedEventIdentity?: string) {
  if (actor.source.kind!=='character') return;
  const characterId=actor.source.characterId;
  const effective = resolveLayerCharacter(project, actor, resolveActiveSkinIdAtTime(project.characters.find(row=>row.id===characterId),actor,shot.timelineEvents,sourceTimeMs));
  const semanticEventIdentity = airborneEventIdentity(project, actor, event);
  if (!semanticEventIdentity) return;
  const registration = airborneActorIdentity(project, shot, actor, sourceTimeMs);
  // We have a native bone-origin measurement, not a guarantee about a
  // transformed mesh, occluder or any unselected relation.
  if (!registration || effective?.mode !== 'adaptive-parts' ||
      activeRiglessAppearance(effective,actor) || !effective.bones?.some(bone=>bone.id===rule.boneId) ||
      resolveLayerParentBindingAtTime(actor,sourceTimeMs).parentLayerId) return;
  const { name, locked, zIndex, ...authored } = actor;
  void name; void locked; void zIndex;
  const otherEvents = shot.timelineEvents.filter(row => row.layerId === actor.id && row.id !== event.id);
  // A pure shift preserves an isolated event's relative poses. A second clock
  // can change the combined step, so retain the original absolute proof there.
  const otherClock = otherEvents.length || actor.shotMotion?.tracks.length || actor.parentKeys?.length ||
    actor.endEffectorLocks?.length || actor.animationTimeLink || actor.controllerTracks?.length ||
    actor.controllerUnboundRanges?.length || actor.proceduralMotion?.length || actor.contactPasses?.length;
  const absolute = bytesToHex(sha256(stableReceiptJson({ semanticEventIdentity, event })));
  // Previous versions saved the absolute proof even for an isolated event.
  const eventIdentity = otherClock || savedEventIdentity === absolute ? absolute :
    bytesToHex(sha256(stableReceiptJson({ semanticEventIdentity, durationMs: event.endMs - event.startMs })));
  const actorIdentity = bytesToHex(sha256(stableReceiptJson({
    registration, authored, rule, otherEvents,
    fps: project.fps,
  })));
  return {eventIdentity,actorIdentity};
}

function deformationReview(project:Project, shotId:string, clue:EditorialReviewClue, capture?: (frame:number,sourceMs:number,point:{x:number;y:number})=>void) {
  if (clue.technique?.kind!=='intentional-deformation' || clue.source?.kind!=='timeline-event' || !clue.layerId) return;
  const technique = clue.technique;
  const sample = editorialReviewFrame(project,shotId,clue.occurrenceId,clue.frame);
  if (!sample) return;
  const actor = sample.shot.layers.find(row=>row.id===clue.layerId && row.source.kind==='character');
  const event = sample.shot.timelineEvents.find(row=>row.id===clue.source?.id&&row.layerId===actor?.id);
  const occurrence = sample.span?.occurrence;
  const takeId = occurrence?.takeId??project.shotTakes?.find(row=>row.shotId===shotId)?.activeId??null;
  const saved = occurrence?.intentionalDeformations?.find(row=>row.layerId===clue.layerId&&row.eventId===clue.source?.id&&
    row.rule.boneId===technique.rule.boneId&&row.rule.maxStepPx===technique.rule.maxStepPx&&
    row.startOffsetMs===technique.startOffsetMs&&row.endOffsetMs===technique.endOffsetMs);
  const source = actor && event && deformationSource(project, sample.shot, actor, event, sample.sourceTimeMs, technique.rule, saved?.eventIdentity);
  const valid = !!(source && saved && occurrence && actor?.source.kind==='character' && !sample.transition &&
    !sample.span?.reverse && sample.span?.rate===1 && saved.projectId===project.id && saved.sequenceId===project.activeEditorialSequenceId &&
    saved.occurrenceId===clue.occurrenceId && saved.shotId===shotId && saved.takeId===takeId &&
    saved.characterId===actor.source.characterId && saved.eventIdentity===source.eventIdentity && saved.actorIdentity===source.actorIdentity &&
    (!takeId||project.shotTakes?.some(row=>row.shotId===shotId&&row.takes.some(take=>take.id===takeId))));
  const start = event && event.startMs + technique.startOffsetMs;
  const end = event && event.startMs + technique.endOffsetMs;
  const inside = (time:number) => start!==undefined&&end!==undefined&&event!==undefined&&end<=event.endMs&&time>=start&&time<end;
  const before = clue.frame>0 ? editorialReviewFrame(project,shotId,clue.occurrenceId,clue.frame-1) : undefined;
  let deformation: NonNullable<EditorialReviewPosition['technique']>['deformation'] = undefined;
  // Geometry is measured even outside the saved declaration. An exception
  // needs both actual adjacent endpoints in the same proved source window.
  if (before && actor && event && !sample.transition && !before.transition && !sample.span?.reverse && sample.span?.rate===1) try {
    const pointAt = (row: typeof sample) => {
      const evaluated = evaluateExportShotAtTime(project,row.shot,row.sourceTimeMs,undefined,undefined,undefined,undefined,clue.occurrenceId);
      return readAuditSupportPoint(project,row.shot,evaluated.layers,{layerId:actor.id,boneId:technique.rule.boneId,startFrame:0,endFrame:0});
    };
    const a=pointAt(before), b=pointAt(sample);
    if (a&&b) {
      capture?.(clue.frame-1,before.sourceTimeMs,a); capture?.(clue.frame,sample.sourceTimeMs,b);
      const distancePx=Math.hypot(b.x-a.x,b.y-a.y);
      const beforeSource=deformationSource(project,before.shot,actor,event,before.sourceTimeMs,technique.rule);
      const intentional=valid&&inside(before.sourceTimeMs)&&inside(sample.sourceTimeMs)&&beforeSource?.actorIdentity===source?.actorIdentity;
      deformation={rule:technique.rule,beforeFrame:clue.frame-1,afterFrame:clue.frame,beforeSourceMs:before.sourceTimeMs,
        afterSourceMs:sample.sourceTimeMs,distancePx,status:distancePx<=technique.rule.maxStepPx?'within-limit':intentional?'intentional':'difference'};
    }
  } catch { /* Unknown native geometry never receives an exception. */ }
  return {kind:'intentional-deformation' as const,...(saved&&{recorded:true as const,reason:saved.reason}),
    ...(start!==undefined&&end!==undefined&&{sourceStartMs:start,sourceEndMs:end}),...(deformation&&{deformation}),
    status:valid&&deformation?(inside(sample.sourceTimeMs)?'declared-in-window' as const:'outside-window' as const):'unavailable' as const};
}

/** These are native points, not rendered-pixel inference. Main must match
 * both retained output frames and source clocks before reporting them. */
export function editorialDeformationAudit(project:Project,shotId:string,clue:EditorialReviewClue,frames:readonly number[]) {
  if (clue.technique?.kind!=='intentional-deformation'||!clue.layerId) return;
  const points=new Map<number,{sourceMs:number;point:{x:number;y:number}}>();
  const intentional=new Map<number,string>();
  const key=clue.layerId+':'+clue.technique.rule.boneId;
  for(const frame of frames.slice(1)) {
    const review=deformationReview(project,shotId,{...clue,frame},(f,sourceMs,point)=>points.set(f,{sourceMs,point}));
    if(review?.deformation?.status==='intentional'&&review.reason) intentional.set(frame,review.reason);
  }
  return {key,points,intentional};
}

export function saveIntentionalDeformation(project:Project,sequenceId:string,shotId:string,clue:EditorialReviewClue,expectedTakeId:string|null) {
  const sequence=editorialSequence(project,sequenceId), occurrence=sequence?.occurrences.find(row=>row.id===clue.occurrenceId);
  const audition=editorialView(project,sequenceId);
  const sample=editorialReviewFrame(audition,shotId,clue.occurrenceId,clue.frame);
  const actor=sample?.shot.layers.find(row=>row.id===clue.layerId&&row.source.kind==='character');
  const event=clue.source?.kind==='timeline-event'&&sample?.shot.timelineEvents.find(row=>row.id===clue.source?.id&&row.layerId===actor?.id);
  const technique=clue.technique;
  const takeId=occurrence?.takeId??project.shotTakes?.find(row=>row.shotId===shotId)?.activeId??null;
  if (!sequence||!occurrence||!sample||sample.transition||sample.span?.reverse||sample.span?.rate!==1||!actor||actor.source.kind!=='character'||!event||
      technique?.kind!=='intentional-deformation'||(occurrence.takeId??null)!==expectedTakeId||
      takeId&&!project.shotTakes?.some(row=>row.shotId===shotId&&row.takes.some(take=>take.id===takeId))||
      event.startMs+technique.endOffsetMs>event.endMs||
      sample.sourceTimeMs<event.startMs+technique.startOffsetMs||sample.sourceTimeMs>=event.startMs+technique.endOffsetMs)
    throw Error('请明确当前出镜、事件、关节与源相对帧段；未保存声明。');
  const source=deformationSource(audition,sample.shot,actor,event,sample.sourceTimeMs,technique.rule);
  if (!source) throw Error('不能核实同一原生关节和事件；未保存声明。');
  const value=IntentionalDeformationDeclarationSchema.parse({projectId:project.id,sequenceId,occurrenceId:occurrence.id,shotId,takeId,
    layerId:actor.id,characterId:actor.source.characterId,eventId:event.id,...source,rule:technique.rule,
    startOffsetMs:technique.startOffsetMs,endOffsetMs:technique.endOffsetMs,reason:clue.note});
  return saveEditorialSequence(project,{...sequence,occurrences:sequence.occurrences.map(row=>row.id!==occurrence.id?row:{
    ...row,intentionalDeformations:[...(row.intentionalDeformations??[]).filter(item=>item.layerId!==value.layerId||
      item.eventId!==value.eventId||item.rule.boneId!==value.rule.boneId||item.rule.maxStepPx!==value.rule.maxStepPx||
      item.startOffsetMs!==value.startOffsetMs||item.endOffsetMs!==value.endOffsetMs),value]})});
}

export function editorialReviewPosition(audition: Project, shotId: string, clue: EditorialReviewClue): EditorialReviewPosition | undefined {
  const sample = editorialReviewFrame(audition, shotId, clue.occurrenceId, clue.frame);
  if (!sample) return;
  const { timeMs, sourceTimeMs, shot, span, transition } = sample;
  const hasTarget = (!clue.layerId || shot.layers.some(layer => layer.id === clue.layerId)) &&
    (!clue.source || matchesAuditNoteSource(shot, sourceTimeMs, clue.source, clue.layerId));
  if (clue.technique?.kind==='intentional-deformation') {
    const technique=deformationReview(audition,shotId,clue);
    return {position:{occurrenceId:clue.occurrenceId,shotId,frame:clue.frame,timeMs,sourceTimeMs,
      ...(span?.occurrence?.takeId&&{takeId:span.occurrence.takeId})},
      ...(technique&&{technique}),authored:hasTarget?'matched':'unavailable'};
  }
  const saved = span?.occurrence?.intentionalAirborne?.find(row => row.layerId === clue.layerId &&
    clue.source?.kind === 'timeline-event' && row.eventId === clue.source.id);
  const miss = clue.technique?.kind==='intentional-miss' ? clue.technique.relation : undefined;
  if (miss && clue.layerId) {
    const review=missReview(audition,shotId,clue);
    const found=review?.saved,valid=review?.valid&&!transition;
    return {position:{occurrenceId:clue.occurrenceId,shotId,frame:clue.frame,timeMs,sourceTimeMs,
      ...(span?.occurrence?.takeId&&{takeId:span.occurrence.takeId})},
      technique:{kind:'intentional-miss' as const,relation:review?.frames??miss,geometry:'unverified' as const,
        ...(review?.window&&{sourceStartMs:review.window.startMs,sourceEndMs:review.window.endMs}),
        ...(found&&{recorded:true as const,reason:found.reason}),
        status:valid ? sourceTimeMs>=(review?.window?.startMs??Infinity)&&sourceTimeMs<(review?.window?.endMs??-Infinity)
          ?'declared-in-window' as const:'outside-window' as const:'unavailable' as const},
      authored:valid?'matched' as const:'unavailable' as const};
  }
  const declaration = saved ?? (clue.technique?.kind==='intentional-airborne' ? clue.technique : undefined);
  const technique = declaration && (() => {
    const kind = 'intentional-airborne' as const;
    const recorded = saved ? { recorded: true as const, reason: saved.reason } : {};
    const unavailable = { kind, ...recorded, status: 'unavailable' as const };
    const takeId = span?.occurrence?.takeId ?? audition.shotTakes?.find(row => row.shotId === shotId)?.activeId ?? null;
    if (saved && (saved.projectId !== audition.id || saved.sequenceId !== audition.activeEditorialSequenceId ||
      saved.occurrenceId !== clue.occurrenceId || saved.shotId !== shotId || saved.takeId !== takeId ||
      takeId && !audition.shotTakes?.some(row => row.shotId === shotId && row.takes.some(take => take.id === takeId)))) return unavailable;
    const actor = shot.layers.find(row => row.id === clue.layerId && row.source.kind === 'character');
    const event = clue.source?.kind === 'timeline-event' && shot.timelineEvents.find(row =>
      row.id === clue.source?.id && row.layerId === actor?.id && (row.type === 'character-action' || row.type === 'move'));
    if (!event || transition || !actor || actor.source.kind !== 'character' || saved &&
      (event.type !== saved.eventType || actor.source.characterId !== saved.characterId ||
        airborneEventIdentity(audition, actor, event) !== saved.eventIdentity ||
        (saved.actorIdentity !== undefined && airborneActorIdentity(audition, shot, actor, sourceTimeMs) !== saved.actorIdentity))) return unavailable;
    const sourceStartMs = event.startMs + (declaration.startOffsetMs ?? 0);
    const sourceEndMs = declaration.endOffsetMs === undefined ? event.endMs : event.startMs + declaration.endOffsetMs;
    if (sourceEndMs <= sourceStartMs || sourceEndMs > event.endMs) return unavailable;
    return { kind, ...recorded, sourceStartMs, sourceEndMs,
      status: sourceTimeMs >= sourceStartMs && sourceTimeMs < sourceEndMs ? 'declared-in-window' as const : 'outside-window' as const };
  })();
  return { position: { occurrenceId: clue.occurrenceId, shotId, frame: clue.frame, timeMs, sourceTimeMs,
    ...(span?.occurrence?.takeId && { takeId: span.occurrence.takeId }) },
    ...(technique && { technique }), authored: clue.layerId || clue.source ? hasTarget ? 'matched' as const : 'unavailable' as const : 'not-requested' as const };
}

/** Explicit director declaration; re-evaluated against the current source event,
 * never automatically suppresses another phenomenon or candidate. */
export function saveIntentionalAirborne(project: Project, sequenceId: string, shotId: string, clue: EditorialReviewClue,
  expectedTakeId: string | null): Project {
  const sequence = editorialSequence(project, sequenceId);
  const occurrence = sequence?.occurrences.find(row => row.id === clue.occurrenceId);
  const audition = editorialView(project, sequenceId);
  const sample = editorialReviewFrame(audition, shotId, clue.occurrenceId, clue.frame);
  const actor = sample?.shot.layers.find(row => row.id === clue.layerId && row.source.kind === 'character');
  const event = clue.source?.kind === 'timeline-event' && sample?.shot.timelineEvents.find(row =>
    row.id === clue.source?.id && row.layerId === actor?.id && (row.type === 'character-action' || row.type === 'move'));
  const effectiveTake = occurrence?.takeId ?? project.shotTakes?.find(row => row.shotId === shotId)?.activeId ?? null;
  if (!sequence || !occurrence || !sample || sample.transition || !actor || actor.source.kind !== 'character' || !event || clue.technique?.kind !== 'intentional-airborne' || !auditSourceActiveAt(event, sample.sourceTimeMs) ||
      (occurrence.takeId ?? null) !== expectedTakeId || effectiveTake &&
      !project.shotTakes?.some(row => row.shotId === shotId && row.takes.some(take => take.id === effectiveTake)) ||
      clue.technique.endOffsetMs !== undefined && event.startMs + clue.technique.endOffsetMs > event.endMs ||
      event.startMs + (clue.technique.startOffsetMs ?? 0) >= event.endMs)
    throw new Error('当前实际出镜、演法或事件无法核对，未保存声明。');
  const eventIdentity = airborneEventIdentity(audition, actor, event);
  const actorIdentity = airborneActorIdentity(audition, sample.shot, actor, sample.sourceTimeMs);
  if (!eventIdentity || !actorIdentity) throw new Error('原生角色动作定义未核验，未保存声明。');
  const value = IntentionalAirborneDeclarationSchema.parse({ projectId: project.id, sequenceId, occurrenceId: occurrence.id,
    shotId, takeId: effectiveTake, layerId: actor.id, characterId: actor.source.characterId, eventId: event.id, eventType: event.type, eventIdentity, actorIdentity,
    startOffsetMs: clue.technique.startOffsetMs, endOffsetMs: clue.technique.endOffsetMs, reason: clue.note });
  return saveEditorialSequence(project, { ...sequence, occurrences: sequence.occurrences.map(row => row.id !== occurrence.id ? row : {
    ...row, intentionalAirborne: [...(row.intentionalAirborne ?? []).filter(entry =>
      entry.layerId !== value.layerId || entry.eventId !== value.eventId), value],
  }) });
}

// Frozen native sample annotation, not an anomaly exemption. A neighboring
// occurrence (even the same Shot/take) is never marked as this declaration.
export function editorialTechniqueSamples(audition: Project, shotId: string, clue: EditorialReviewClue,
  frames: readonly number[]) {
  const selected = editorialReviewPosition(audition, shotId, clue);
  if (!clue.technique && !selected?.technique) return;
  return frames.map(frame => {
    const position = editorialReviewPosition(audition, shotId, { ...clue, frame });
    return { frame, ...(position?.technique && { technique: position.technique }),
      status: !position ? 'outside-occurrence' as const : position.technique?.status ?? 'unavailable' as const };
  });
}

// The live Player is distinct from the frozen candidate comparison. Preserve
// the active sequence and reject missing saved takes rather than playing the
// editorial clock's ordinary fallback to the source shot.
export function locateLiveEditorialReview(project: Project, sequenceId: string, shotId: string, clue: EditorialReviewClue,
  expectedTakeId?: string | null, takeIdentity:'occurrence'|'effective'='occurrence') {
  if (project.activeEditorialSequenceId !== sequenceId) return;
  const located = editorialReviewPosition(project, shotId, clue);
  if (!located || located.authored === 'unavailable') return;
  const { takeId } = located.position;
  // The original review/key selectors identify the explicit occurrence pin
  // (null means 'implicit active'). New seam receipts pin the actual effective
  // take even when the occurrence has no explicit pin. Keep both contracts.
  const resolvedTakeId=takeId??(takeIdentity==='effective'
    ? project.shotTakes?.find(set=>set.shotId===shotId)?.activeId??null : null);
  if (takeIdentity==='effective'&&expectedTakeId===undefined) return;
  if (expectedTakeId !== undefined && resolvedTakeId !== expectedTakeId) return;
  if (resolvedTakeId && !project.shotTakes?.some(set => set.shotId === shotId && set.takes.some(take => take.id === resolvedTakeId))) return;
  return takeIdentity==='effective'&&resolvedTakeId?{...located.position,takeId:resolvedTakeId}:located.position;
}

type DirectorRootKey = NonNullable<ReturnType<typeof directorMotionKeyLocator>>;
export type LiveDirectorKeyOccurrence = {
  sequenceId: string; label: string; takeId: string | null; clue: EditorialReviewClue;
  entries?: { kind: 'plot' | 'event' | 'character' | 'frame'; label: string; source?: AuthoredReviewSource }[];
};

/** A current cut offers choices, not a reconstructed historical occurrence.
 * The exact native address must still exist on the live Shot, not a pinned
 * alternate take. Only offer a render sample with one primary picture. */
export function liveDirectorKeyOccurrences(project: Project, key: DirectorRootKey): LiveDirectorKeyOccurrence[] {
  const sequence = editorialSequence(project);
  const shot = project.shots.find(row => row.id === key.shotId);
  const layer = shot?.layers.find(row => row.id === key.layerId);
  const track = layer?.shotMotion?.tracks.find(track =>
    animationTargetIdentity(track.target) + '/' + track.property === key.track &&
    track.keys.some(sample => sample.timeMs === key.timeMs));
  if (!sequence || !shot || !layer || !track) return [];

  const takeSet = project.shotTakes?.find(row => row.shotId === shot.id);
  const activeTakeId = takeSet?.activeId;
  if (takeSet && !takeSet.takes.some(take => take.id === activeTakeId)) return [];
  const clock = editorialClock(project);
  const spans = new Map(clock.spans.flatMap(span => span.occurrence ? [[span.occurrence.id, span] as const] : []));
  return editorialReviewOccurrences(project, shot.id).flatMap(occurrence => {
    const span = spans.get(occurrence.id);
    // An empty alternate can share the native object but does not own this
    // receipt address. Require the explicit pin to name the actual active take.
    if (!span || (occurrence.takeId && occurrence.takeId !== activeTakeId) || span.reverse ||
        key.timeMs < span.sourceInMs || key.timeMs >= span.sourceOutMs) return [];
    const at = exportFrameIndexAtOrAfter(editorialTimeForSource(span, key.timeMs), project.fps);
    const first = exportFrameIndexAtOrAfter(span.startMs + span.transitionMs, project.fps);
    const takeId = occurrence.takeId ?? null;
    // Check both sides of the inverse on the actual Player clock. Its
    // continuous root motion need not use the rounded export authoring clock.
    for (const frame of [at - 1, at]) {
      if (frame < first || frame > occurrence.last) continue;
      const clue: EditorialReviewClue = { occurrenceId: occurrence.id, frame, layerId: layer.id, category: 'timing',
        expectation: '定位当前剪辑的原生关键帧', note: '不推断原采纳发生在哪次出镜' };
      if (locateLiveEditorialReview(project, sequence.id, shot.id, clue, takeId)?.sourceTimeMs === key.timeMs) {
        const actual = editorialReviewFrame(project, shot.id, occurrence.id, frame);
        const actorLayer = actual?.shot.layers.find(row => row.id === layer.id);
        if (!actual || !actorLayer || !actorLayer.shotMotion?.tracks.some(row =>
          animationTargetIdentity(row.target) + '/' + row.property === key.track &&
          row.keys.some(sample => sample.timeMs === key.timeMs))) continue;
        if (track.target.kind !== 'layer') {
          const source = actorLayer.source;
          const definition = source.kind === 'character' ? project.characters.find(row => row.id === source.characterId) : undefined;
          const activeSkin = resolveActiveSkinIdAtTime(definition, actorLayer, actual.shot.timelineEvents, actual.sourceTimeMs);
          const actor = resolveLayerCharacter(project, actorLayer, activeSkin);
          const target = track.target;
          if (!actor || actor.mode !== 'adaptive-parts' ||
              (target.kind === 'character-part' ? !actor.parts.some(row => row.partId === target.partId) :
                target.kind === 'character-bone' ? !actor.bones?.some(row => row.id === target.boneId) : true)) continue;
        }
        const targets = editorialReviewTargets(project, shot.id, occurrence.id, frame, takeId, layer.id);
        const entries: NonNullable<LiveDirectorKeyOccurrence['entries']> = [
          { kind: 'plot', label: [shot.name, (shot.storyboard?.intent ?? shot.storyboard?.brief)?.slice(0, 80)].filter(Boolean).join(' · ') },
          ...(actorLayer.source.kind === 'character' ? [{ kind: 'character' as const, label: actorLayer.name }] : []),
          ...(targets?.sources.filter(source => source.kind === 'timeline-event').map(source =>
            ({ kind: 'event' as const, label: source.label + ' · ID ' + source.id, source: { kind: source.kind, id: source.id } })) ?? []),
          { kind: 'frame', label: `F${frame} · 源 ${key.timeMs} ms` +
            (track.target.kind === 'character-part' ? ' · 分件 ' + track.target.partId :
              track.target.kind === 'character-bone' ? ' · 骨骼 ' + track.target.boneId : '') },
        ];
        return [{ sequenceId: sequence.id, label: occurrence.label, takeId, clue, entries }];
      }
    }
    return [];
  });
}

/** Persist only an explicitly chosen, actually rendered occurrence of the
 * edited motion key. Names are presentation, never lookup identity. */
export function captureDirectorReviewLocations(project: Project, keys: readonly DirectorRootKey[],
  requested: { shotId: string; sequenceId: string; occurrenceId: string }): DirectorReviewLocation[] {
  const distinct = new Map(keys.filter(key => key.shotId === requested.shotId).map(key => [JSON.stringify(key), key]));
  return [...distinct.values()].flatMap(key => {
    const appearance = liveDirectorKeyOccurrences(project, key).find(row =>
      row.sequenceId === requested.sequenceId && row.clue.occurrenceId === requested.occurrenceId);
    if (!appearance) return [];
    return [{ ...key, sequenceId: appearance.sequenceId, occurrenceId: appearance.clue.occurrenceId,
      frame: appearance.clue.frame, takeId: appearance.takeId,
      nativeTakeId: project.shotTakes?.find(set => set.shotId === key.shotId)?.activeId ?? null,
      contextEventIds: appearance.entries?.flatMap(entry => entry.source?.kind === 'timeline-event' ? [entry.source.id] : []) ?? [] }];
  });
}

export function directorReviewOccurrences(project: Project, key: DirectorRootKey, recorded?: DirectorReviewLocation): LiveDirectorKeyOccurrence[] {
  const available = liveDirectorKeyOccurrences(project, key);
  if (!recorded) return available; // current evidence, explicitly NOT an old occurrence claim
  if ((project.shotTakes?.find(set => set.shotId === key.shotId)?.activeId ?? null) !== recorded.nativeTakeId) return [];
  return available.filter(row => row.sequenceId === recorded.sequenceId &&
    row.clue.occurrenceId === recorded.occurrenceId && row.takeId === recorded.takeId).map(row => ({
      ...row, entries: row.entries?.filter(entry => entry.kind !== 'event' ||
        entry.source && recorded.contextEventIds.includes(entry.source.id)),
    }));
}

export type LiveEditorialPreviewSource = { projectRoot: string; projectId: string; instanceId: number; revision: number };

export function matchesLiveEditorialPreview(source: LiveEditorialPreviewSource, current: {
  projectRoot: string; project: { id: string }; revision: number;
} | null, instanceId: number | null) {
  return current !== null && source.projectRoot === current.projectRoot && source.projectId === current.project.id &&
    source.instanceId === instanceId && source.revision === current.revision;
}

export function assertEditorialReviewRange(audition: Project, shotId: string, clue: EditorialReviewClue, startFrame: number, endFrame: number) {
  const frameCount = exportFrameIndexAtOrAfter(editorialClock(audition).durationMs, audition.fps);
  if (startFrame !== Math.max(0, clue.frame - 1) || endFrame !== Math.min(frameCount - 1, clue.frame + 1) ||
      !editorialReviewPosition(audition, shotId, clue)) {
    throw new Error('疑点帧不是该镜头的指定出镜，或范围不是相邻三帧；未回退到同源镜头。');
  }
}

export const EditorialBlockedRangeSchema = z.strictObject({
  startFrame: z.int().nonnegative(),
  endFrame: z.int().nonnegative(),
  reason: z.enum(['embedded-video', 'video-transition']),
  shotId: z.uuid(),
  shotName: z.string(),
  occurrenceId: z.uuid().optional(),
  occurrenceIndex: z.int().nonnegative().optional(),
  transitionKind: z.string().optional(),
  message: z.string(),
});
export const EditorialUsableRangeSchema = z.strictObject({
  startFrame: z.int().nonnegative(),
  endFrame: z.int().nonnegative(),
  containsTargetShot: z.boolean(),
});
export const EditorialRangeSupportSchema = z.strictObject({
  blockedRanges: z.array(EditorialBlockedRangeSchema),
  usableRanges: z.array(EditorialUsableRangeSchema),
});
export type EditorialBlockedReason = z.infer<typeof EditorialBlockedRangeSchema>['reason'];
export type EditorialBlockedRange = z.infer<typeof EditorialBlockedRangeSchema>;
export type EditorialUsableRange = z.infer<typeof EditorialUsableRangeSchema>;
export type EditorialRangeSupport = z.infer<typeof EditorialRangeSupportSchema>;

const TRANSITION_KIND_LABELS: Readonly<Record<EditorialTransition['kind'], string>> = {
  cut: '硬切',
  dissolve: '叠化',
  fade: '淡出淡入',
  flash: '闪白',
  wipe: '擦除',
};

export function formatEditorialFrameSpan(startFrame: number, endFrame: number): string {
  return startFrame === endFrame ? `F${startFrame}` : `F${startFrame}–F${endFrame}`;
}

function shotHasVideoLayer(audition: Project, shot: Project['shots'][number], videoAssetIds: ReadonlySet<string>): boolean {
  const candidates = [shot, ...reachableCompositionShots(audition, [shot], undefined, true)];
  return candidates.some(row => row.layers.some(layer => layer.source.kind === 'video' && videoAssetIds.has(layer.source.assetId)));
}

function blockedLabel(entry: Omit<EditorialBlockedRange, 'message'>): string {
  const span = formatEditorialFrameSpan(entry.startFrame, entry.endFrame);
  const appearance = entry.occurrenceIndex !== undefined ? `第 ${entry.occurrenceIndex + 1} 次出镜「${entry.shotName}」` : `镜头「${entry.shotName}」`;
  if (entry.reason === 'video-transition') {
    const label = entry.transitionKind && entry.transitionKind in TRANSITION_KIND_LABELS
      ? TRANSITION_KIND_LABELS[entry.transitionKind as EditorialTransition['kind']] : undefined;
    return `${span}（${appearance}）过渡叠加了视频源${label ? `（${label}）` : ''}`;
  }
  return `${span}（${appearance}）包含嵌入视频`;
}

/** Isolate candidate edits on shotId to a single editorial occurrence without mutating other occurrences or history. */
export function isolateEditorialOccurrenceShot(
  baseline: Project,
  edited: Project,
  sequenceId: string,
  occurrenceId: string,
  shotId: string,
  changes: readonly RehearsalChange[],
  projection: RehearsalScopeOptions,
  previewIdentity: { takeId: string; baseTakeId: string },
): Project {
  const sequence = edited.editorialSequences?.find(row => row.id === sequenceId);
  const occurrence = sequence?.occurrences.find(row => row.id === occurrenceId);
  if (!sequence || !occurrence || occurrence.shotId !== shotId) {
    throw new Error('指定的出镜不存在或不属于当前镜头。');
  }
  const shotBefore = baseline.shots.find(shot => shot.id === shotId);
  const shotAfter = edited.shots.find(shot => shot.id === shotId);
  if (!shotBefore || !shotAfter) throw new Error('指定出镜的镜头已不存在。');
  const hasNonTargetChange = changes.some(change =>
    !(change.path[0] && 'field' in change.path[0] && change.path[0].field === 'shots' &&
      change.path[1] && 'id' in change.path[1] && change.path[1].id === shotId));
  if (hasNonTargetChange || shotBefore.name !== shotAfter.name ||
      stableReceiptJson(shotBefore.sharedSceneLink ?? null) !== stableReceiptJson(shotAfter.sharedSceneLink ?? null)) {
    throw new Error('按单次出镜试改暂不支持同时修改其他镜头、共享定义或镜头身份信息。');
  }
  if (stableReceiptJson(shotBefore) === stableReceiptJson(shotAfter)) return edited;
  const existingSet = edited.shotTakes?.find(set => set.shotId === shotId);
  let targetShot = shotAfter;
  if (occurrence.takeId && occurrence.takeId !== existingSet?.activeId) {
    const existingTake = existingSet?.takes.find(take => take.id === occurrence.takeId);
    if (!existingTake) throw new Error('指定出镜的演法已不存在。');
    const oldShot = readShotTake(shotBefore, existingTake.overrides);
    const oldProject = { ...baseline, shots: baseline.shots.map(shot => shot.id === shotId ? oldShot : shot) };
    const scalar = (value: unknown) => value === null || (typeof value !== 'object' && typeof value !== 'function');
    const shotOnlyChanges = changes.map(change => {
      if (change.semantics && (rehearsalSemanticContext(oldProject, change.path) ?? null) !== change.semantics.before) return change;
      const actual = readRehearsalValue(oldProject, change.path);
      return actual.found && actual.value !== undefined && change.before !== undefined &&
        scalar(actual.value) && scalar(change.before) && scalar(change.after)
        ? { ...change, before: actual.value }
        : change;
    });
    const applied = applyRehearsalChanges(oldProject, shotOnlyChanges, projection);
    if (applied.conflicts.length) throw new Error('候选改动与该出镜已锁定的演法冲突。');
    targetShot = applied.project.shots.find(shot => shot.id === shotId)!;
  }
  const previewTakeId = previewIdentity.takeId;
  const activeId = existingSet?.activeId ?? previewIdentity.baseTakeId;
  const usedNames = new Set(existingSet?.takes.map(take => take.name) ?? []);
  const previewName = usedNames.has('候选出镜') ? `候选出镜 ${previewTakeId.slice(0, 8)}` : '候选出镜';
  const previewTake = { id: previewTakeId, name: previewName, overrides: shotTakeOverrides(shotBefore, targetShot) };
  const nextSet = existingSet
    ? { ...existingSet, takes: [...existingSet.takes, previewTake] }
    : { shotId, activeId, takes: [{ id: activeId, name: '原版', overrides: [] }, previewTake] };
  const nextShotTakes = existingSet
    ? edited.shotTakes!.map(set => set.shotId === shotId ? nextSet : set)
    : [...(edited.shotTakes ?? []), nextSet];
  const nextSequences = edited.editorialSequences!.map(row => row.id !== sequenceId ? row : {
    ...row,
    occurrences: row.occurrences.map(occ => occ.id === occurrenceId ? { ...occ, takeId: previewTakeId } : occ),
  });
  return {
    ...edited,
    // Keep the baseline shot active so unpinned sibling occurrences stay unchanged.
    shots: edited.shots.map(shot => shot.id === shotId ? shotBefore : shot),
    shotTakes: nextShotTakes,
    editorialSequences: nextSequences,
  };
}

/** Classify each output frame in [startFrame, endFrame] using full half-open frame intervals [frameStartMs, frameEndMs). */
export function inspectEditorialRangeSupport(
  audition: Project,
  startFrame: number,
  endFrame: number,
  targetShotId?: string,
  targetOccurrenceId?: string,
): EditorialRangeSupport {
  const videoAssetIds = new Set(audition.assets.filter(asset => asset.kind === 'video').map(asset => asset.id));
  const { spans, durationMs } = editorialClock(audition);
  const lastAvailableFrame = Math.min(endFrame, exportFrameIndexAtOrAfter(durationMs, audition.fps) - 1);
  if (lastAvailableFrame < startFrame) return { blockedRanges: [], usableRanges: [] };
  const shotHasVideo = new Map<number, boolean>();
  const hasVideo = (span: (typeof spans)[number]) => {
    const cached = shotHasVideo.get(span.index);
    if (cached !== undefined) return cached;
    const value = videoAssetIds.size > 0 && shotHasVideoLayer(audition, span.shot, videoAssetIds);
    shotHasVideo.set(span.index, value);
    return value;
  };
  const blocked: EditorialBlockedRange[] = [];
  const usable: EditorialUsableRange[] = [];
  let usableStart: number | undefined;
  let usableHasTarget = false;
  let activeBlocked: Omit<EditorialBlockedRange, 'message'> | undefined;
  const flushBlocked = () => {
    if (!activeBlocked) return;
    blocked.push({ ...activeBlocked, message: blockedLabel(activeBlocked) });
    activeBlocked = undefined;
  };
  const flushUsable = () => {
    if (usableStart === undefined) return;
    usable.push({ startFrame: usableStart, endFrame: lastUsableFrame, containsTargetShot: usableHasTarget });
    usableStart = undefined;
    usableHasTarget = false;
  };
  let lastUsableFrame = startFrame;
  for (let frame = startFrame; frame <= lastAvailableFrame; frame++) {
    const frameStartMs = exportFrameTimeMs(frame, audition.fps);
    const frameEndMs = Math.min(durationMs, exportFrameTimeMs(frame + 1, audition.fps));
    const overlapping = spans.filter(span => span.startMs < frameEndMs && span.endMs > frameStartMs);
    let reason: EditorialBlockedReason | undefined;
    let offendingSpan = overlapping[0];
    let transitionKind: string | undefined;
    if (videoAssetIds.size) {
      for (const span of overlapping) {
        const previous = spans[span.index - 1];
        const inTransition = span.transitionMs > 0 && previous &&
          frameStartMs < span.startMs + span.transitionMs && frameEndMs > span.startMs;
        if (inTransition && (hasVideo(span) || hasVideo(previous))) {
          reason = 'video-transition';
          offendingSpan = span;
          transitionKind = span.occurrence?.transitionIn?.kind;
          break;
        }
        if (hasVideo(span) && !reason) {
          reason = 'embedded-video';
          offendingSpan = span;
        }
      }
    }
    if (reason && offendingSpan) {
      flushUsable();
      const occurrenceId = offendingSpan.occurrence?.id;
      const sameGroup = activeBlocked && activeBlocked.endFrame === frame - 1 &&
        activeBlocked.reason === reason && activeBlocked.shotId === offendingSpan.shot.id &&
        activeBlocked.occurrenceId === occurrenceId && activeBlocked.transitionKind === transitionKind;
      if (sameGroup) {
        activeBlocked!.endFrame = frame;
      } else {
        flushBlocked();
        activeBlocked = {
          startFrame: frame, endFrame: frame, reason, shotId: offendingSpan.shot.id, shotName: offendingSpan.shot.name,
          ...(occurrenceId ? { occurrenceId } : {}),
          ...(offendingSpan.occurrence ? { occurrenceIndex: offendingSpan.index } : {}),
          ...(transitionKind ? { transitionKind } : {}),
        };
      }
      continue;
    }
    flushBlocked();
    const touchesTarget = overlapping.some(span =>
      (!targetShotId || span.shot.id === targetShotId) &&
      (!targetOccurrenceId || span.occurrence?.id === targetOccurrenceId));
    if (usableStart === undefined) {
      usableStart = frame;
      usableHasTarget = touchesTarget;
    } else {
      usableHasTarget ||= touchesTarget;
    }
    lastUsableFrame = frame;
  }
  flushBlocked();
  flushUsable();
  return { blockedRanges: blocked, usableRanges: usable };
}

export function formatEditorialSupportMessage(support: EditorialRangeSupport): { problem: string; nextStep: string } {
  const details = support.blockedRanges.slice(0, 3).map(range => range.message).join('、');
  const overflow = support.blockedRanges.length > 3 ? ' 等' : '';
  const hasVideoTransition = support.blockedRanges.some(range => range.reason === 'video-transition');
  const problem = hasVideoTransition
    ? `当前选段过渡叠加了视频源（${details}${overflow}），无法同时验证两个视频取帧。`
    : `当前选段包含嵌入视频（${details}${overflow}）；跨切对照尚不能按独立出镜核验视频供帧。`;
  const usable = support.usableRanges.filter(range => range.containsTargetShot);
  const usableText = usable.slice(0, 3).map(range => formatEditorialFrameSpan(range.startFrame, range.endFrame)).join('、');
  const nextStep = usableText
    ? `可先查看可用片段 ${usableText}，或将视频所在过渡改为硬切／在单镜入口查看视频。`
    : '缩小到无嵌入视频的范围，或将视频所在过渡改为硬切／在单镜入口查看视频。';
  return { problem, nextStep };
}
