import { multiplyAffineMatrices } from '../../shared/affine-matrix';
import { characterPartInstanceAlignment, characterPartInstanceSourceBounds } from '../character-part-instance';
import type { Layer } from '../models/layer';
import type { AdaptivePartsCharacter } from '../models/character';
import { SHOT_MIN_DURATION_MS } from '../constants';
import { insertAnimationTrackSample } from '../evaluate-animation-core';
import { resolveCharacterActionSourceSample, characterActionSourceFrameIndexForTimeMs } from '../character-action-source-time';
import { frameTimeMs, isValidFrameTime } from '../timeline/frame-grid';
import { resolveActiveSkinIdAtTime, resolveLayerCharacter } from '../selectors/layerCharacterAppearance';
import { describeCharacterMotionSourceWindow } from './CharacterMotionMappingService';
import { ProjectSchema, type Project } from '../models/project';
import type { AnimationKey } from '../models/animationCore';
import type { TimelineEvent } from '../models/timeline-event';
import type { MuseHistorySelection } from '../../shared/muse-search-api';

/** Match the runtime event clocks. A held switch/terminal value is not an
 * expired range; only a skin already selected at the start can be projected. */
function conflictsWithFlashback(event: TimelineEvent, range: Pick<MuseHistorySelection, 'startMs' | 'endMs'>): boolean {
  if(event.startMs>=range.endMs)return false;
  switch(event.type){
    case 'character-skin': return event.startMs>range.startMs;
    case 'character-action':
    case 'mouth-pose':
    case 'graphic-playback': return event.endMs>range.startMs;
    // Shake evaluates its last millisecond inclusively.
    case 'shake': return event.endMs>=range.startMs;
    default: return true;
  }
}

// The selected skin becomes the base artwork on the copy. An unmodified
// frozen basis would otherwise render the old bitmap after the skin is removed.
function stageSelectedWardrobe(layer: Layer, actor: AdaptivePartsCharacter, skinId: string | null, project: Project) {
  const motion = layer.shotMotion;
  const basis = motion?.adaptiveBasis;
  if (!basis || !motion) return motion;
  const skin = actor.skins?.find(row => row.id === skinId);
  const parts = basis.parts.map(part => {
    const id = part.target.partId;
    const visualSource = layer.characterAppearance?.partImages?.[id] ?? skin?.partImages?.[id];
    if (!visualSource || part.visualSource.kind !== 'image' || layer.characterPartOverrides?.[id]?.visual) return part;
    const originalBounds = characterPartInstanceSourceBounds(project, id, part.visualSource);
    const replacementBounds = characterPartInstanceSourceBounds(project, id, visualSource);
    if (!originalBounds || !replacementBounds) throw new Error('无法核对所选造型的部件尺寸。');
    // The renderer uses the original artwork size, so the registration is a translation.
    const offset = characterPartInstanceAlignment({ originalBounds, replacementBounds, sizeMode: 'original' });
    return { ...part, visualSource, baseTransform: multiplyAffineMatrices(part.baseTransform, offset),
      pivot: { ...part.pivot, x: part.pivot.x - offset.tx, y: part.pivot.y - offset.ty } };
  });
  return { ...motion, adaptiveBasis: { ...basis, parts } };
}

/** A read-only projection for the existing native whole-shot importer. Only the
 * authorized actor, selected appearance and selected action window are carried;
 * new recordings, camera and other performers belong to the receiving episode. */
export function buildHistoricalFlashbackSource(source: Project, range: MuseHistorySelection, episodeLabel: string,
  allocate: () => string) {
  const shot=source.shots.find(row=>row.id===range.shotId);
  const layer=shot?.layers.find(row=>row.id===range.layerId);
  const event=shot?.timelineEvents.find(row=>row.id===range.eventId);
  const actorId=layer?.source.kind==='character'?layer.source.characterId:undefined;
  const actor=source.characters.find(row=>row.id===actorId);
  const action=event?.type==='character-action' && actor?.actions?.find(row=>row.id===event.actionId);
  if(!shot || !layer || actor?.mode!=='adaptive-parts' || !action || !('kind' in action) ||
      event?.type!=='character-action' || event.layerId!==layer.id || ('instanceScope' in action && action.instanceScope) ||
      range.startMs<event.startMs || range.endMs>event.endMs || range.endMs<=range.startMs ||
      !isValidFrameTime(range.startMs) || !isValidFrameTime(range.endMs))
    throw new Error('请选择普通共享身体动作中已认可、对齐帧网格的片段。');
  const window=describeCharacterMotionSourceWindow(action,event);
  if(window.blockedReason)throw new Error(window.blockedReason);
  // Do not silently flatten mixed performances or a time-varying costume.
  // A staging template stores the calibrated joints with no animated channels.
  // The projection below carries this rig with the selected layer.
  const motion = layer.shotMotion;
  if(layer.parentLayerId || layer.parentKeys?.length || layer.parentAttachment ||
    (motion && (!motion.adaptiveBasis || motion.tracks.length)) ||
    layer.parkedRigPerformance || layer.parkedRigBacklog?.length || layer.animationTimeLink || layer.contactPasses?.length || layer.maskTargets?.length ||
    layer.controllerTracks?.length || layer.controllerValues || layer.proceduralMotion || layer.endEffectorLocks?.length ||
    actor.borrowedRig || actor.riglessAppearance || layer.characterAppearance?.rig || layer.characterAppearance?.rigless ||
    shot.recurringRules?.some(row=>row.layerId===layer.id) ||
    shot.timelineEvents.some(row=>row.layerId===layer.id && row.id!==event.id && conflictsWithFlashback(row,range)))
    throw new Error('该旧演法还含叠加、部件手修、切换或独立运动；请先选择单一稳定造型和动作片段。');
  const skinId=resolveActiveSkinIdAtTime(actor,layer,shot.timelineEvents,range.startMs);
  const appearance=resolveLayerCharacter(source,layer,skinId);
  if(appearance?.mode!=='adaptive-parts')throw new Error('该时点的造型不是原生分件角色。');
  const first=resolveCharacterActionSourceSample(event,action,range.startMs);
  const last=resolveCharacterActionSourceSample(event,action,range.endMs);
  if(!first || !last)throw new Error('原动作时钟不可核对。');
  // The nearest editable key is not the frame the source actually renders.
  // Legacy events advance on exact Shot milliseconds (e.g. 83 - 42 = 41,
  // even though the nearest source-grid time is 42). Keep exact key offsets.
  const from=first.continuousSourceTimeMs,to=last.continuousSourceTimeMs;
  const authored=first.mapping.usesAuthoredSource;
  if(!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || to<from)
    throw new Error('此时间范围的连续源时钟不是可原样裁切的毫秒边界。');
  // The authored 24fps persisted grid repeats each three frames (125ms).
  // Normalising a source window to zero at another phase changes the raw
  // key times/interpolation by up to one ms. Fail closed rather than alter a
  // step at a neighbouring frame, including when importing only the action.
  if(authored && from!==to && (!isValidFrameTime(from) || !isValidFrameTime(to) || from%125!==0))
    throw new Error('此已设源窗口的帧时钟与零起点不等价，请另选可准确裁切的片段。');
  const durationFrames=characterActionSourceFrameIndexForTimeMs(range.endMs)-characterActionSourceFrameIndexForTimeMs(range.startMs);
  const durationMs=authored?frameTimeMs(durationFrames):range.endMs-range.startMs;
  const slice=(keys:AnimationKey[])=>{
    if(!keys.length)return keys;
    let copied=keys[0]!.timeMs>from?[{...keys[0]!,timeMs:from,interpolationToNext:'step' as const},...keys]:keys;
    copied=insertAnimationTrackSample(copied,from);
    if(to>from)copied=insertAnimationTrackSample(copied,to);
    const scoped=copied.filter(key=>key.timeMs>=from && key.timeMs<=to).map(key=>({...key,
      timeMs:key.timeMs-from,
      dialogueAnchorId:undefined}));
    const terminal=scoped.at(-1)!;
    if(terminal.timeMs<durationMs)scoped.push({...terminal,timeMs:durationMs,interpolationToNext:'step',curveToNext:undefined});
    if(scoped.some(key=>!isValidFrameTime(key.timeMs)))throw new Error('连续源时钟裁切后会产生非帧网格关键帧，不能原样借用，请调整旧出场选段。');
    return scoped;
  };
  const clipped={...action,name:`回忆 ${episodeLabel} ${range.startMs}–${range.endMs}ms · ${action.name}`.slice(0,64),tracks:action.tracks.map(track=>({...track,keys:slice(track.keys)})),
    boneTracks:action.boneTracks?.map(track=>({...track,keys:slice(track.keys)})),borrowedAction:undefined,
    captureSource:{projectId:source.id,shotId:shot.id,layerId:layer.id,mode:'range' as const,
      startFrame:characterActionSourceFrameIndexForTimeMs(range.startMs),endFrame:characterActionSourceFrameIndexForTimeMs(range.endMs)}};
  const importedActor={...appearance,parts:appearance.parts.map(part=>({...part,autoRigBaseline:undefined})),skins:undefined,defaultSkinId:undefined,actions:[clipped],motionMappings:undefined,
    universalMotionMappings:undefined,universalMotionActionSources:undefined,bodyPoses:undefined};
  const copy={...layer,locked:false,characterAppearance:undefined,zIndex:0,
    shotMotion:stageSelectedWardrobe(layer,actor,skinId,source),
    creativeActionBindings:undefined,contactMarks:undefined,doorGrip:undefined,parkedRigParents:undefined,
    parkedRigActionLink:undefined};
  const label=`回忆 · ${episodeLabel} · ${shot.name}`.slice(0,200);
  const result=ProjectSchema.parse({schemaVersion:source.schemaVersion,id:source.id,name:source.name,width:source.width,height:source.height,
    fps:source.fps,createdAt:source.createdAt,updatedAt:source.updatedAt,assets:source.assets,animations:source.animations,
    voiceProfiles:source.voiceProfiles.filter(row=>row.characterId===actor.id),subtitleStyles:source.subtitleStyles,partSourceEvidence:source.partSourceEvidence,
    characters:[importedActor],shots:[{id:shot.id,name:label,durationMs:Math.max(SHOT_MIN_DURATION_MS,durationMs),defaultSubtitleStyleId:shot.defaultSubtitleStyleId,
      layers:[copy],backgroundLayerId:null,dialogues:[],audioClips:[],
      timelineEvents:[{...event,startMs:0,endMs:durationMs,
        sourceStartMs:authored && to>from?0:undefined,sourceEndMs:authored && to>from?to-from:undefined,
        playbackRate:undefined,
        reverse:undefined,loop:undefined,loopCount:undefined,sourceEndBehavior:undefined,referencePhase:undefined}],
      timelineMarkers:[{id:allocate(),timeMs:0,name:`旧集 ${episodeLabel} · ${range.startMs}–${range.endMs}ms`.slice(0,200)},
        {id:allocate(),timeMs:0,name:`源镜 ${shot.id} · 出场 ${event.id}`},
        {id:allocate(),timeMs:0,name:`源工程 ${source.id} · ${source.updatedAt}`}] }]});
  return {project:result,shotId:shot.id,sourceSkinName:actor.skins?.find(row=>row.id===skinId)?.name??'原始造型',
    durationMs,sourceRange:{startMs:range.startMs,endMs:range.endMs}};
}
