import { isAutomaticSpeechDisabled } from '../models/speechPerformance';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { stableReceiptJson } from '../scene/stable-receipt-json';
import { setManualMouthPose } from './mouthPoses';
import { resolveActiveSkinIdAtTime, resolveLayerCharacter } from '../selectors/layerCharacterAppearance';
import { resolveCharacterPartVisualSource, type MouthPoseSource } from '../models/character';
import { listTalkingAnimationImageIds, resolveCharacterFaceSourceOrNull } from '../selectors/characterFaceSource';
import { projectShotMouth } from '../selectors/temporalRender';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { ComicListenerEnsembleSchema, type ComicListenerEnsemble, type ComicListenerEventTrigger, type ComicPerfCue, type ComicGazeOwnership } from '../models/comicPerfCue';
import { ProjectSchema, type Project } from '../models/project';
import type { Shot } from '../models/shot';
import { assertShotEditable } from '../models/shotFinal';
import type { TimelineEvent } from '../models/timeline-event';
import { firstExportFrameTimeAtOrAfter, frameIndexForTimeMs, frameTimeMs, lastValidFrameTime, TIMELINE_FPS } from '../timeline/frame-grid';
import { deleteCharacterActionEvent, upsertCharacterActionEvent } from './CharacterActionEventService';
import { DialogueService } from './DialogueService';
import { planAlignAudioClipSyncPointToCue } from './EffectCueService';
import { effectDriverTime } from '../models/effectCue';
import { assertUnchangedParticleDriverClocks, findParticleAnchoredToParts } from '../models/particleEmitter';
import { stagePickEditingScope } from './StagePickService';
import { isNarratorDialogue } from '../models/dialogue';
import { resolveDialogueVoice } from '../selectors/dialogue-voice';
import { characterTemplateHeadParts } from './CharacterMotionTemplateService';
import { collectProjectResourceClosure } from './ProjectResourceImportPlanner';
import { planGazeFollow } from './GazeFollowService';
import { rehearsalBeatLane, type BeatAnchor } from './RehearsalBeatObservation';
import { upsertExpressionEventAtTime } from './ExpressionEventService';
import { evaluateTargetMotionValues } from '../animation-track-ops';
import { resolveLayerVisualParts } from '../selectors/visualParts';

/** The exact native muting contract is also used to decide which choices the
 * rehearsal workbench can offer. Muted clips remain valid idempotent requests. */
export function canMuteComicEffect(shot: Shot, clipId: string): boolean {
  return shot.audioClips.some(clip => clip.id === clipId && clip.role === 'sfx') &&
    !shot.dialogues.some(line => line.audioClipId === clipId) &&
    !shot.effectCues?.some(effect => effect.lockedAudioClipIds?.includes(clipId) || effect.driver.kind === 'audio' && effect.driver.id === clipId);
}

export function comicInnerVoiceClip(shot: Shot, dialogueId: string) {
  const line = shot.dialogues.find(row => row.id === dialogueId);
  if (!line || !(isNarratorDialogue(line) || isAutomaticSpeechDisabled(line)) || line.voiceSplice) return undefined;
  const clip = shot.audioClips.find(row => row.id === line.audioClipId && row.role === 'dialogue');
  if (!clip || shot.dialogues.some(row => row.id !== line.id && (row.audioClipId === clip.id || row.voiceSplice?.clips.some(part => part.id === clip.id))) ||
      shot.effectCues?.some(effect => effect.driver.kind === 'audio' && effect.driver.id === clip.id || effect.lockedAudioClipIds?.includes(clip.id))) return undefined;
  return clip;
}

export function resolveComicCueTimes(shot: Shot, fps: number, cue: NonNullable<ComicPerfCue['cue']>) {
  const line = shot.dialogues.find(row => row.id === cue.dialogueId);
  const found = line?.text.indexOf(cue.token) ?? -1;
  if (!line || found < 0 || line.text.indexOf(cue.token, found + 1) >= 0)
    throw new Error('触发字必须只在选中的对白中出现一次；不猜测旁白或录音时刻。');
  // Authored frame offset, not a phoneme/word alignment promise.
  const first = firstExportFrameTimeAtOrAfter(line.startMs, fps);
  const beginFrame = frameIndexForTimeMs(first, fps) + cue.offsetFrames;
  const startMs = frameTimeMs(beginFrame, fps);
  const endMs = frameTimeMs(beginFrame + cue.durationFrames, fps);
  if (startMs < line.startMs || startMs >= line.endMs || endMs <= startMs || endMs >= shot.durationMs)
    throw new Error('触发帧必须位于所选对白内，恢复帧必须仍在镜头内。');
  return { line, startMs, endMs };
}

const digest = (value: unknown) => bytesToHex(sha256(stableReceiptJson(value)));
const dialogueIdentity = (line: { id: string; text: string; startMs: number; endMs: number }) =>
  digest([line.id, line.text, line.startMs, line.endMs]);
const isVisualCueEvent = (event: TimelineEvent) => event.type === 'expression' || event.type === 'visibility';
const eventIdentity = (event: TimelineEvent) => {
  if (event.type !== 'expression' && event.type !== 'visibility') return event;
  const native = { ...event };
  delete native.comicCue;
  return native;
};

const targetIdentity = (project: Project, shot: Shot, layer: Shot['layers'][number], target: NonNullable<ComicPerfCue['target']>,
  begin: TimelineEvent, restore: TimelineEvent) => {
  const source = layer.source;
  const asset = (id: string | undefined) => project.assets.find(row => row.id === id);
  if (target.kind !== 'expression') return digest([source, source.kind === 'asset' ? asset(source.assetId) : undefined]);
  if (source.kind !== 'character' || begin.type !== 'expression' || restore.type !== 'expression') return;
  const definition = project.characters.find(row => row.id === source.characterId);
  // Compare the actual face binding and the selected *and restored* source at
  // every effective skin transition; unrelated motion/action tracks play no
  // part in the ownership identity.
  const sourceProof = (visual: MouthPoseSource | undefined) => {
    if (!visual) return;
    const face = resolveCharacterFaceSourceOrNull(project, visual);
    if (!face) return;
    const ids = [...new Set([...(face.assetId ? [face.assetId] : []), ...(face.flaGraphic?.resourceAssetIds ?? [])])].sort();
    if (ids.some(id => !asset(id))) return;
    const animation = visual.kind === 'fla-graphic' ? project.animations.find(row => row.id === visual.animationId) : undefined;
    return [visual, animation, ids.map(asset)];
  };
  const times = [begin.startMs, ...shot.timelineEvents.filter(event => event.type === 'character-skin' && event.layerId === layer.id &&
    event.startMs > begin.startMs && event.startMs < restore.startMs).map(event => event.startMs), restore.startMs].sort((a, b) => a - b);
  const signatures: string[] = [];
  for (const at of times) {
    const actor = resolveLayerCharacter(project, layer, resolveActiveSkinIdAtTime(definition, layer, shot.timelineEvents, at));
    if (!actor) return;
    const expressionProof = (id: string) => {
      const expr = actor.expressions?.find(row => row.id === id);
      return expr && sourceProof(expr.visualSource ?? (expr.assetId ? { kind: 'image', assetId: expr.assetId } : undefined));
    };
    const expressions = [expressionProof(begin.expressionId), expressionProof(restore.expressionId)];
    if (expressions.some(proof => !proof)) return;
    const faceParts = actor.mode === 'adaptive-parts' && actor.faceBinding
      ? actor.parts.filter(part => [actor.faceBinding!.targetPartId, ...actor.faceBinding!.replacePartIds].includes(part.partId))
        .map(part => {
          const visual = resolveCharacterPartVisualSource(part);
          if (visual.kind === 'image') return { part, proof: asset(visual.assetId) };
          const animation = project.animations.find(row => row.id === visual.animationId);
          const resources = animation && [...listTalkingAnimationImageIds(animation)].sort().map(asset);
          return { part, proof: animation && resources?.every(Boolean) ? [animation, resources] : undefined };
        }) : [];
    if (faceParts.some(({ proof }) => !proof)) return;
    const faceBinding = actor.mode === 'adaptive-parts' ? actor.faceBinding
      : actor.mode === 'composite' ? [actor.facePlacement, actor.head, asset(actor.head?.assetId), asset(actor.baseAssetId)]
        : [actor.singleImageFraming, asset(actor.baseAssetId)];
    const signature = digest([actor.mode, faceBinding, faceParts, expressions]);
    if (signatures.at(-1) !== signature) signatures.push(signature);
  }
  return digest([source, signatures]);
};

export function ownedComicCuePair(project: Project, shot: Shot, input: ComicPerfCue) {
  const begin = shot.timelineEvents.find(event => event.id === input.reeditCueId);
  if (!begin || (begin.type !== 'visibility' && begin.type !== 'expression') || !begin.comicCue)
    throw Error('旧触发没有可核对的生成身份；请选择新的独立排演，不猜测历史。');
  const owned = begin.comicCue, restore = shot.timelineEvents.find(event => event.id === owned.restoreEventId);
  const cue = input.cue!, target = input.target!;
  const layer = shot.layers.find(row => row.id === owned.target.layerId);
  const line = shot.dialogues.find(row => row.id === owned.cue.dialogueId);
  if (owned.shotId !== shot.id || owned.fps !== project.fps || !restore || !isVisualCueEvent(restore) ||
      restore.id === begin.id || !layer || !line || dialogueIdentity(line) !== owned.dialogueDigest ||
      targetIdentity(project, shot, layer, target, begin, restore) !== owned.targetDigest || digest(target) !== digest(owned.target) ||
      cue.dialogueId !== owned.cue.dialogueId || digest([eventIdentity(begin), eventIdentity(restore)]) !== owned.eventDigest)
    throw Error('触发绑定或生成键已改变；保留现有手修，请重新比较。');
  const ids = new Set([begin.id, restore.id]);
  if (shot.timelineEvents.some(event => !ids.has(event.id) && event.layerId === layer.id &&
      event.type === target.kind && event.startMs >= begin.startMs && event.startMs <= restore.startMs) ||
      shot.dialogueAnchors?.some(anchor => anchor.target.kind === 'event' && ids.has(anchor.target.eventId)) ||
      shot.effectCues?.some(effect => effect.eventIds.some(id => ids.has(id)) || effect.driver.kind === 'event' && ids.has(effect.driver.id)) ||
      shot.layers.some(row => row.animationTimeLink?.eventId && ids.has(row.animationTimeLink.eventId) ||
        row.parkedRigActionLink?.eventId && ids.has(row.parkedRigActionLink.eventId)))
    throw Error('原触发区间存在独立手修或联动；不移动生成键。');
  const clean = ProjectSchema.parse({ ...project, shots: project.shots.map(row => row.id === shot.id
    ? { ...row, timelineEvents: row.timelineEvents.filter(event => !ids.has(event.id)) } : row) });
  return { begin, restore, owned, clean, cue, target };
}

function reeditComicCue(project: Project, shot: Shot, input: ComicPerfCue): Project {
  const { begin, restore, owned, clean, cue, target } = ownedComicCuePair(project, shot, input);
  if (digest(cue) === digest(owned.cue)) return project;
  const queue = [begin.id, restore.id];
  const rebuilt = rehearseComicPerfCue(clean, shot.id, { cue, target }, () => {
    const id = queue.shift();
    if (!id) throw Error('重编不能新增未拥有的键。');
    return id;
  });
  const verified = rebuilt.shots.find(row => row.id === shot.id)?.timelineEvents.find(event => event.id === begin.id);
  if (queue.length || !verified || (verified.type !== 'expression' && verified.type !== 'visibility') || !verified.comicCue || verified.comicCue.targetDigest !== owned.targetDigest)
    throw Error('重编不能精确恢复拥有的两个生成键；保留原版。');
  return rebuilt;
}

/** Audition only a known, unlocked SFX owned by exactly one action cue.
 * Reuse the authored source sync point; never guess first onset or shift picture. */
export function auditionComicSound(project: Project, shot: Shot, input: NonNullable<ComicPerfCue['soundTrial']>): Project {
  const scope = stagePickEditingScope(project, shot.id);
  const occurrence = scope.occurrences[0];
  if (scope.takeId !== input.takeId || scope.sequenceId && (scope.occurrences.length !== 1 || !occurrence ||
      input.sequenceId !== scope.sequenceId || input.occurrenceId !== occurrence.occurrenceId ||
      occurrence.rate !== 1 || occurrence.reverse || occurrence.sourceInMs !== 0 || occurrence.sourceOutMs !== shot.durationMs) || !scope.sequenceId && (input.sequenceId || input.occurrenceId))
    throw Error('出场演法或源时钟不明确，不能试演指定响点。');
  return alignComicSound(project, shot, input, occurrence && { startMs: occurrence.sourceInMs, endMs: occurrence.sourceOutMs });
}

/** Shared exact source sync-point validation after the caller proves exclusive scope. */
export function validateComicSound(project: Project, shot: Shot,
  input: Pick<NonNullable<ComicPerfCue['soundTrial']>, 'cueId' | 'clipId'>,
  window?: { startMs: number; endMs: number }) {
  const cue = shot.effectCues?.find(row => row.id === input.cueId);
  const clip = shot.audioClips.find(row => row.id === input.clipId);
  if (!cue || !clip || clip.role !== 'sfx' || clip.muted || clip.volume <= 0 ||
      !['event', 'marker'].includes(cue.driver.kind) || !cue.audioClipIds.includes(clip.id) ||
      effectDriverTime(shot, cue.driver) !== cue.lastDriverMs ||
      cue.driver.kind === 'event' && !shot.timelineEvents.some(event => event.id === cue.driver.id &&
        (event.type === 'character-action' || event.type === 'move')) ||
      cue.lockedAudioClipIds?.includes(clip.id) ||
      shot.effectCues?.some(row => row.id !== cue.id && row.audioClipIds.includes(clip.id) || row.driver.kind === 'audio' && row.driver.id === clip.id) ||
      shot.dialogues.some(line => line.audioClipId === clip.id || line.voiceSplice?.clips.some(part => part.id === clip.id)))
    throw Error('仅试听明确动作标记绑定的单一未锁音效，不改对白或其他声音。');
  const source = project.assets.find(row => row.id === clip.assetId);
  if (source?.kind !== 'audio' || !source.sha256 || source.durationMs === undefined || clip.endMs <= clip.startMs ||
      clip.offsetMs + clip.endMs - clip.startMs > source.durationMs)
    throw Error('源录音或裁切范围未核实。');
  const inside = (row: typeof clip) => !window || row.startMs >= window.startMs && row.endMs <= window.endMs;
  if (!inside(clip)) throw Error('原音效超出当前出场的源区间。');
  if (clip.syncPointSourceMs === undefined || clip.syncPointSourceMs < clip.offsetMs ||
      clip.syncPointSourceMs >= clip.offsetMs + clip.endMs - clip.startMs) throw Error('原音效缺少有效片内响点。');
  return { cue, clip, inside };
}

export function alignComicSound(project: Project, shot: Shot,
  input: Pick<NonNullable<ComicPerfCue['soundTrial']>, 'cueId' | 'clipId' | 'mode'>,
  window?: { startMs: number; endMs: number }): Project {
  const { cue, clip, inside } = validateComicSound(project, shot, input, window);
  if (input.mode === 'mute') return ProjectSchema.parse({ ...project, shots: project.shots.map(row => row.id !== shot.id ? row : {
    ...row, audioClips: row.audioClips.map(item => item.id === clip.id ? { ...item, muted: true } : item),
  }) });
  const aligned = planAlignAudioClipSyncPointToCue(project, shot.id, cue.id, clip.id, {
    cueOffsetMs: input.mode === 'early-three' ? -frameTimeMs(3, project.fps) : 0,
  });
  if (!aligned.ok) throw Error(aligned.reason || '不能对齐片内响点。');
  const shifted = aligned.project.shots.find(row => row.id === shot.id)?.audioClips.find(row => row.id === clip.id);
  if (!shifted || !inside(shifted)) throw Error('对位后的音效超出当前出场。');
  return aligned.project;
}

function assertIndependentListenerShot(project: Project, shot: Shot) {
  const references = (project.editorialSequences ?? []).flatMap(sequence => sequence.occurrences.filter(row => row.shotId === shot.id));
  if (project.shotTakes?.some(row => row.shotId === shot.id) || references.length > 1 || references.some(row =>
      row.sourceInMs !== 0 || row.sourceOutMs !== shot.durationMs || (row.rate ?? 1) !== 1 || row.reverse))
    throw Error('共用或变速裁切镜头请先另留完整独立出镜，不能通过源镜改变其它出场。');
}

/** Exact authored trigger, never a guess from text, waveform or names. Legacy
 * dialogue timing retains its original window; other events authorize a reaction
 * relative to their explicit anchor, not a retime of the triggering content. */
function listenerAnchor(project: Project, shot: Shot, input: { dialogueId?: string; eventTrigger?: ComicListenerEventTrigger;
  listenerLayerId: string; knowledge?: unknown }, verifiedOwnedPair = false) {
  if (Boolean(input.dialogueId) === Boolean(input.eventTrigger) || input.eventTrigger && !input.knowledge && !verifiedOwnedPair)
    throw Error('请选择一个明确触发源和作者知情状态。');
  const trigger = input.eventTrigger;
  if (!trigger) {
    const line = shot.dialogues.find(row => row.id === input.dialogueId);
    const clip = shot.audioClips.find(row => row.id === line?.audioClipId && row.role === 'dialogue' && !row.muted && row.volume > 0);
    if (!line?.speakerLayerId || line.speakerLayerId === input.listenerLayerId || line.voiceSplice || !clip ||
        !project.assets.some(asset => asset.id === clip.assetId && asset.kind === 'audio'))
      throw Error('请选择保留原声、不同听者的明确对白。');
    return { startMs: line.startMs, endMs: line.endMs };
  }
  // These native channels edit the source Shot, not a private repeated Take.
  assertIndependentListenerShot(project, shot);
  if (trigger.kind === 'action') {
    const event = shot.timelineEvents.find(row => row.id === trigger.eventId);
    const source = event && shot.layers.find(row => row.id === event.layerId);
    const sourceActor = source && resolveLayerCharacter(project, source);
    if (!event || !source || source.id === input.listenerLayerId || event.startMs >= event.endMs || event.endMs > shot.durationMs ||
        !(event.type === 'move' || event.type === 'character-action' && sourceActor?.actions?.some(row => row.id === event.actionId)))
      throw Error('动作触发须选择另一实际对象已经编排的动作事件。');
    return { startMs: event.startMs, endMs: shot.durationMs };
  }
  const clip = shot.audioClips.find(row => row.id === trigger.clipId && row.role === 'sfx' && !row.muted && row.volume > 0);
  const asset = clip && project.assets.find(row => row.id === clip.assetId && row.kind === 'audio');
  if (!clip || asset?.kind !== 'audio' || asset.durationMs === undefined || clip.endMs <= clip.startMs || clip.endMs > shot.durationMs ||
      clip.offsetMs + clip.endMs - clip.startMs > asset.durationMs || shot.dialogues.some(row => row.audioClipId === clip.id ||
        row.voiceSplice?.clips.some(part => part.id === clip.id))) throw Error('指定拟音或原录音区段不可核对。');
  const startMs = trigger.anchor === 'clip-start' ? clip.startMs : clip.syncPointSourceMs === undefined ? undefined :
    clip.startMs + clip.syncPointSourceMs - clip.offsetMs;
  if (startMs === undefined || startMs < clip.startMs || startMs >= clip.endMs) throw Error('指定拟音的片内响点不可核对。');
  return { startMs, endMs: shot.durationMs };
}

/** Author-calibrated gaze on an explicitly addressed part, not inferred plot.
 * A delayed trial leaves the same pose unchanged for the two-frame pause.
 * The ordinary gaze planner owns all authored-key and geometry guards. */
function gazeDigest(project: Project, shot: Shot, input: ComicGazeOwnership['input']) {
  const actor = shot.layers.find(row => row.id === input.listenerLayerId);
  const target = shot.layers.find(row => row.id === input.targetLayerId);
  const line = shot.dialogues.find(row => row.id === input.dialogueId);
  if (!actor || !target || !line) return;
  const { comicGazeOwnership: ignored, ...nativeActor } = actor; void ignored;
  // Formal shot dependency traversal includes instance Part overrides, frozen bases,
  // native Graphic resources, active character definitions and exact asset hashes.
  // Do not assume that unchanged layer IDs imply unchanged visual geometry.
  const closure = collectProjectResourceClosure(project, [{ kind: 'whole-shot', id: shot.id }]);
  return digest([project.fps, shot.camera, nativeActor, target, line,
    shot.audioClips.find(row => row.id === line.audioClipId),
    closure.characters, closure.animations, closure.assets, closure.issues]);
}
export function currentComicGazeOwnership(project: Project, shot: Shot, layerId: string) {
  const owned = shot.layers.find(row => row.id === layerId)?.comicGazeOwnership;
  return owned && owned.shotId === shot.id && owned.fps === project.fps && gazeDigest(project, shot, owned.input) === owned.digest ? owned : undefined;
}

function auditionListenerGaze(project: Project, shot: Shot, input: NonNullable<ComicPerfCue['listenerGaze']>, explicitOffset?: number) {
  const anchor = listenerAnchor(project, shot, input);
  const layer = shot.layers.find(row => row.id === input.listenerLayerId);
  const actor = layer && resolveLayerCharacter(project, layer);
  if (!shot.camera || !layer || layer.locked || actor?.mode !== 'adaptive-parts')
    throw Error('请选择已保存机位及独立分件听者。');
  const heads = characterTemplateHeadParts(actor, layer).map(row => row.id);
  if (!heads.includes(input.originPartId) || input.eyePartId === input.originPartId)
    throw Error('请选择正式头部参考及独立眼睛；没有独立眼睛时使用头部降级。');
  const first = frameIndexForTimeMs(firstExportFrameTimeAtOrAfter(anchor.startMs, project.fps), project.fps);
  const endFrame = first + (explicitOffset ?? 2) + input.holdFrames;
  const range = { startMs: frameTimeMs(first - 1, project.fps), endMs: frameTimeMs(endFrame, project.fps) };
  const overlaps = (startMs: number, endMs: number) => range.startMs <= endMs && startMs <= range.endMs;
  if (first < 2 || range.endMs > anchor.endMs || range.endMs >= shot.durationMs ||
      shot.timelineEvents.some(row => row.layerId === layer.id && overlaps(row.startMs, row.endMs)) ||
      shot.dialogues.some(row => overlaps(row.startMs, row.endMs) &&
        (row.speakerLayerId === layer.id || !row.speakerLayerId && row.characterId === actor.id)) ||
      layer.endEffectorLocks?.some(lock => !lock.activeRange || overlaps(lock.activeRange.startMs, lock.activeRange.endMs)) ||
      layer.contactMarks?.length || layer.doorGrip || layer.proceduralMotion || layer.maskTargets ||
      shot.layers.some(owner => owner.maskTargets?.includes(layer.id) || owner.contactPasses?.some(pass =>
        (owner.id === layer.id || pass.layerId === layer.id || pass.locks.some(lock => lock.layerId === layer.id)) && overlaps(pass.startMs, pass.endMs))) ||
      shot.effectCues?.some(cue => cue.layerIds.includes(layer.id) || cue.sourceLayerId === layer.id || cue.anchorLayerId === layer.id))
    throw Error('本次局部眼神或停顿跨越对白、其它表演或保护范围；原表演保留。');
  const eyePartIds = input.eyePartId ? [input.eyePartId] : [];
  const headPartIds = heads.filter(id => id !== input.eyePartId);
  const anchored = findParticleAnchoredToParts(shot, layer.id, new Set(input.eyePartId ? eyePartIds : headPartIds));
  if (anchored) throw Error('粒子“' + anchored.name + '”绑定到将移动的部件；其出生姿态或尾部无法可靠保持。');
  function plan(frame: number) {
    const result = planGazeFollow(project, shot.id, { layerId: layer!.id, targetLayerId: input.targetLayerId,
      originPartId: input.originPartId, headPartIds, eyePartIds, headStartFrame: frame, endFrame: frame + input.holdFrames,
      leadFrames: 0, eyeTravel: input.eyePartId ? input.travel : 0, headTravel: input.eyePartId ? 0 : input.travel,
      unavailable: 'release' });
    if (result.unavailableFrames.length) throw Error('目标画面无法定位；原表演保留。');
    return result.project;
  }
  // Both alternatives must share a free original start; never move existing
  // authored keys to manufacture a pause.
  if (explicitOffset !== undefined) return plan(first + explicitOffset);
  const immediate = plan(first);
  const next = input.mode === 'immediate' ? immediate : plan(first + 2);
  const changed = next.shots.find(row => row.id === shot.id)!;
  // Existing action/SFX listener triggers retain their native G1 path. K1
  // extraction currently rebinds only an exact authored dialogue gaze.
  if (!input.dialogueId) return next;
  const proof = gazeDigest(next, changed, input);
  if (!proof) throw Error('眼神生成结果身份不可验证。');
  return ProjectSchema.parse({ ...next, shots: next.shots.map(row => row.id !== shot.id ? row : {
    ...row, layers: row.layers.map(item => item.id === layer.id ? { ...item, comicGazeOwnership: {
      id: crypto.randomUUID(), shotId: shot.id, input, fps: project.fps, digest: proof,
    } } : item),
  }) });
}

function auditionListenerReaction(project: Project, shot: Shot, listenerReaction: NonNullable<ComicPerfCue['listenerReaction']>, explicitOffset?: number) {
  const shotId = shot.id;
  const { dialogueId, listenerLayerId, eventId, mode } = listenerReaction;
  const anchor = listenerAnchor(project, shot, listenerReaction);
  const layer = shot.layers.find(row => row.id === listenerLayerId);
  const reaction = shot.timelineEvents.find(row => row.id === eventId);
  if (!layer || layer.source.kind !== 'character' || layer.locked || (reaction?.type !== 'character-action' && reaction?.type !== 'expression') || reaction.layerId !== layer.id)
    throw Error('请选择明确听者独立反应。');
  const characterId = layer.source.characterId;
  const definition = project.characters.find(row => row.id === characterId);
  const actor = resolveLayerCharacter(project, layer, resolveActiveSkinIdAtTime(definition, layer, shot.timelineEvents, reaction.startMs));
  const first = frameIndexForTimeMs(firstExportFrameTimeAtOrAfter(anchor.startMs, project.fps), project.fps);
  const delayed = frameTimeMs(first + (explicitOffset ?? 2), project.fps);
  const delta = delayed - reaction.startMs;
  let expressionPair: ReturnType<typeof ownedComicCuePair> | undefined;
  let end: number;
  if (reaction.type === 'expression') {
    if (explicitOffset !== undefined) throw Error('整脸表情不属于本次独立头部动作通道。');
    const owned = reaction.comicCue;
    if (!owned || owned.target.kind !== 'expression' || owned.target.mouth === 'freeze-rest' ||
        owned.cue.dialogueId !== dialogueId || owned.cue.offsetFrames !== 0 ||
        (actor?.mode !== 'composite' && !(actor?.mode === 'adaptive-parts' && actor.faceBinding)))
      throw Error('只接受已生成并独立绑定的听者表情；不猜测手修键或整图替换。');
    expressionPair = ownedComicCuePair(project, shot, { reeditCueId: reaction.id, cue: owned.cue, target: owned.target });
    end = resolveComicCueTimes(shot, project.fps, { ...owned.cue, offsetFrames: 2 }).endMs;
    // The restored face is evidence, not an assumption: omission must
    // restore the same pre-existing expression without the pair.
    const cleanShot = expressionPair.clean.shots.find(row => row.id === shotId)!;
    const restored = evaluateShotAtTime(cleanShot, expressionPair.restore.startMs, expressionPair.clean).layers.find(row => row.id === layer.id);
    if (expressionPair.restore.type !== 'expression' || restored?.currentExpressionId !== expressionPair.restore.expressionId)
      throw Error('移除已拥有的表情键不能保持恢复表情；保留原版。');
  } else {
    const action = definition?.actions?.find(row => row.id === reaction.actionId);
    const headParts = new Set(actor ? characterTemplateHeadParts(actor, layer).map(row => row.id) : []);
    // Only native, formally bound head parts qualify: an action name is not
    // a channel identity. Whole-image/bone/other-body tracks remain unsupported.
    if (!action || !('kind' in action) || !action.tracks.length || action.boneTracks?.length ||
        !action.headAnchorPartId || !headParts.has(action.headAnchorPartId) ||
        action.tracks.some(track => !headParts.has(track.partId) ||
          !['transform.offsetX', 'transform.offsetY', 'transform.rotationDeg', 'transform.scaleX', 'transform.scaleY'].includes(track.property)))
      throw Error('只接受已绑定、独立可编辑的头部通道；整图或身体混合动作保留原版。');
    if (explicitOffset !== 0 || mode === 'omit') {
      // Native layered Part tracks transform the addressed Part independently
      // of the bone hierarchy; whole-body and bone tracks were rejected above.
      const anchored = findParticleAnchoredToParts(shot, layer.id, new Set(action.tracks.map(track => track.partId)));
      if (anchored) throw Error('粒子“' + anchored.name + '”绑定到将移动的部件；其出生姿态或尾部无法可靠保持。');
    }
    end = reaction.endMs + delta;
  }
  // Existing authored knowledge/reaction evidence is occurrence-specific.
  // Never silently move/delete an event that supplies such evidence.
  const ownedEventIds = new Set([reaction.id, ...(expressionPair ? [expressionPair.restore.id] : [])]);
  if (project.editorialSequences?.some(sequence => sequence.reveals?.some(reveal =>
    [reveal.happens, ...reveal.knowledge.map(row => row.at), ...reveal.evidence.map(row => row.at), ...reveal.reactions.map(row => row.at)]
      .some(at => at.kind === 'driver' && at.shotId === shot.id && at.driver.kind === 'event' && ownedEventIds.has(at.driver.id)))))
    throw Error('所选反应同时作为正式知情、事实或反应证据；请先明确重编该证据。');
  const overlaps = (startMs: number, endMs: number) => startMs < end && reaction.startMs <= endMs;
  const protectedOverlap = (range: { startMs: number; endMs: number } | undefined) => !range || !Number.isFinite(range.startMs) || !Number.isFinite(range.endMs) || range.endMs <= range.startMs ||
    range.startMs < end && reaction.startMs < range.endMs;
  if (reaction.startMs !== frameTimeMs(first, project.fps) || (explicitOffset === 0 ? delta !== 0 : delta <= 0) || end > anchor.endMs || end > shot.durationMs ||
      shot.timelineEvents.some(row => row.layerId === layer.id && row.id !== eventId && row.id !== expressionPair?.restore.id && overlaps(row.startMs, row.endMs)) ||
      shot.dialogues.some(row => overlaps(row.startMs, row.endMs) &&
        (row.speakerLayerId === layer.id || !row.speakerLayerId && row.characterId === (layer.source.kind === 'character' ? layer.source.characterId : null))) ||
      layer.endEffectorLocks?.some(lock => protectedOverlap(lock.activeRange)) || layer.contactMarks?.length || layer.doorGrip ||
      shot.layers.some(owner => owner.contactPasses?.some(pass => (owner.id === layer.id || pass.layerId === layer.id || pass.locks.some(lock => lock.layerId === layer.id)) && protectedOverlap(pass))) ||
      layer.shotMotion?.tracks.length || layer.proceduralMotion || layer.maskTargets ||
      shot.layers.some(row => row.parentLayerId === layer.id || row.parentKeys?.some(key => key.parentLayerId === layer.id)))
    throw Error('原版须已编排为所选触发首帧的独立反应，两帧延迟仍在有效区间且不跨保护或其它表演。');
  if (expressionPair) {
    if (mode === 'omit') return expressionPair.clean;
    if (mode !== 'delay-two') throw Error('未知试演方式。');
    return reeditComicCue(project, shot, { reeditCueId: reaction.id, cue: { ...expressionPair.cue, offsetFrames: 2 }, target: expressionPair.target });
  }
  if (reaction.type !== 'character-action') throw Error('反应通道不可用。');
  // The existing comic omission verifies native source ownership, event
  // anchors, related effects and dependent layers before either variant.
  const omitted = rehearseComicPerfCue(project, shotId, { omitReactionEventId: eventId });
  if (mode === 'omit') {
    assertUnchangedParticleDriverClocks(shot, omitted.shots.find(row => row.id === shotId)!, '略去反应');
    return omitted;
  }
  if (explicitOffset === 0) return project;
  if (mode !== 'delay-two') throw Error('未知试演方式。');
  const candidate = upsertCharacterActionEvent(project, shotId, layer.id, { eventId, actionId: reaction.actionId, startMs: delayed, endMs: end });
  assertUnchangedParticleDriverClocks(shot, candidate.shots.find(row => row.id === shotId)!, '改时反应');
  return candidate;
}

/** Exact common source window for actual declared candidates. Review must
 * include the triggering media and the last delayed response/restoration;
 * a short sound-ready window is not the whole performance. */
export function comicListenerEnsembleObservation(project: Project, shot: Shot, groups: readonly ComicListenerEnsemble[]) {
  const firstGroup = groups[0];
  if (!firstGroup || groups.some(group => stableReceiptJson([group.scope, group.dialogueId, group.eventTrigger]) !==
      stableReceiptJson([firstGroup.scope, firstGroup.dialogueId, firstGroup.eventTrigger]))) return;
  const firstMember = firstGroup.members.find(member => member.channel !== 'none');
  if (!firstMember) return;
  const scope = stagePickEditingScope(project, shot.id);
  if (firstGroup.scope.sourceFps !== project.fps || firstGroup.scope.sequenceId !== scope.sequenceId ||
      firstGroup.scope.occurrenceId !== (scope.occurrences[0]?.occurrenceId ?? null) || firstGroup.scope.takeId !== scope.takeId) return;
  const trigger = firstGroup.dialogueId ? { dialogueId: firstGroup.dialogueId } : { eventTrigger: firstGroup.eventTrigger! };
  const anchor = listenerAnchor(project, shot, { ...trigger, listenerLayerId: firstMember.listenerLayerId, knowledge: firstMember.knowledge });
  const firstFrame = frameIndexForTimeMs(firstExportFrameTimeAtOrAfter(anchor.startMs, project.fps), project.fps);
  let targetFrame = firstFrame;
  let fromMs = frameTimeMs(firstFrame - 1, project.fps), toMs = anchor.startMs;
  const event = firstGroup.eventTrigger;
  const clip = event?.kind === 'sfx' ? shot.audioClips.find(row => row.id === event.clipId) :
    firstGroup.dialogueId ? shot.audioClips.find(row => row.id === shot.dialogues.find(line => line.id === firstGroup.dialogueId)?.audioClipId) : undefined;
  if (clip) { fromMs = Math.min(fromMs, clip.startMs); toMs = Math.max(toMs, clip.endMs); }
  if (firstGroup.dialogueId) toMs = Math.max(toMs, anchor.endMs);
  if (event?.kind === 'action') toMs = Math.max(toMs, shot.timelineEvents.find(row => row.id === event.eventId)!.endMs);
  for (const group of groups) for (const member of group.members) {
    if (member.channel === 'none') continue;
    const begin = firstFrame + member.offsetFrames;
    const endMs = member.channel === 'reaction'
      ? shot.timelineEvents.find(row => row.id === member.eventId)!.endMs + frameTimeMs(begin, project.fps) - frameTimeMs(firstFrame, project.fps)
      : frameTimeMs(begin + member.holdFrames, project.fps);
    const restoredFrame = frameIndexForTimeMs(endMs, project.fps);
    targetFrame = Math.max(targetFrame, restoredFrame - 1);
    toMs = Math.max(toMs, endMs, frameTimeMs(restoredFrame + 1, project.fps));
  }
  const cues = event?.kind === 'sfx' && event.anchor === 'sync-point' ? shot.effectCues?.filter(cue => cue.audioClipIds.includes(event.clipId)) ?? [] : [];
  const beat: BeatAnchor | undefined = event?.kind === 'sfx' && cues.length === 1 ? { cueId: cues[0]!.id, clipId: event.clipId } : undefined;
  const lane = beat && rehearsalBeatLane(project, shot, beat, false);
  if (lane) {
    fromMs = Math.min(fromMs, lane.driverMs, lane.onsetMs);
    toMs = Math.max(toMs, lane.driverMs + 1, lane.tailEndMs);
  }
  return { fromMs: Math.max(0, fromMs), toMs: Math.min(shot.durationMs, toMs), targetMs: frameTimeMs(targetFrame, project.fps),
    ...(lane && { beat }) };
}

function auditionListenerEnsemble(project: Project, shot: Shot, declaration: ComicListenerEnsemble, createId: () => string): Project {
  const input = ComicListenerEnsembleSchema.parse(declaration);
  if (input.scope.privateOccurrence) throw Error('独立出场须通过原生出场候选采纳，不能写源镜。');
  // Existing native gaze plans address source-shot channels; never let this
  // declaration edit another Take, trimmed appearance or repeated source.
  assertIndependentListenerShot(project, shot);
  const represented = stagePickEditingScope(project, shot.id);
  const occurrenceId = represented.occurrences[0]?.occurrenceId ?? null;
  const references = (project.editorialSequences ?? []).flatMap(sequence => sequence.occurrences
    .filter(row => row.shotId === shot.id).map(row => ({ sequenceId: sequence.id, occurrenceId: row.id })));
  if (references.some(row => row.sequenceId !== input.scope.sequenceId || row.occurrenceId !== input.scope.occurrenceId) ||
      (input.scope.occurrenceId !== null && references.length !== 1))
    throw Error('当前出场并非这次明确的独立源镜，保留原有演法。');
  if (input.scope.sourceFps !== project.fps || project.fps !== TIMELINE_FPS ||
      represented.sequenceId !== input.scope.sequenceId || occurrenceId !== input.scope.occurrenceId ||
      represented.takeId !== input.scope.takeId || represented.occurrences.length > 1)
    throw Error('当前作品时钟、出场或演法不一致，请重新选择独立完整出镜。');
  const trigger = input.dialogueId ? { dialogueId: input.dialogueId } : { eventTrigger: input.eventTrigger! };
  // Check against the same unmodified source before applying any member.
  // The formal native planner refuses moving parts with dependent attachments.
  const changes = new Map<string, Shot['layers'][number]>();
  const events = new Map<string, TimelineEvent>();
  const inserted: TimelineEvent[] = [];
  for (const member of input.members) {
    const layer = shot.layers.find(row => row.id === member.listenerLayerId && row.source.kind === 'character');
    if (!layer) throw Error('指定听者已不存在。');
    const ownTrigger = input.eventTrigger;
    if (member.channel === 'expression' &&
      (input.dialogueId && shot.dialogues.some(row => row.id === input.dialogueId && row.speakerLayerId === layer.id) ||
       ownTrigger?.kind === 'action' && shot.timelineEvents.some(row => row.id === ownTrigger.eventId && row.layerId === layer.id))) continue;
    if (member.channel === 'none') continue;
    listenerAnchor(project, shot, { ...trigger, listenerLayerId: layer.id, knowledge: member.knowledge });
    const { offsetFrames } = member;
    try {
      if (member.channel === 'reaction') {
        const candidate = auditionListenerReaction(project, shot, { ...trigger, listenerLayerId: member.listenerLayerId,
          eventId: member.eventId, knowledge: member.knowledge, mode: 'delay-two' }, offsetFrames);
        events.set(member.eventId, candidate.shots.find(row => row.id === shot.id)!.timelineEvents.find(row => row.id === member.eventId)!);
      } else if (member.channel === 'expression') {
        const { channel: ignored, offsetFrames: expressionOffset, ...selection } = member; void ignored;
        const candidate = auditionListenerExpression(project, shot, { ...trigger, ...selection, mode: 'immediate' }, createId, expressionOffset);
        inserted.push(...candidate.shots.find(row => row.id === shot.id)!.timelineEvents.filter(event =>
          !shot.timelineEvents.some(old => old.id === event.id)));
      } else {
        const { channel: ignored, offsetFrames: gazeOffset, ...look } = member; void ignored;
        const candidate = auditionListenerGaze(project, shot, { ...trigger, ...look, mode: 'immediate' }, gazeOffset);
        const edited = candidate.shots.find(row => row.id === shot.id)!.layers.find(row => row.id === layer.id)!;
        changes.set(layer.id, edited);
      }
    } catch (error) {
      // A known expression-specific protection failure leaves only this actor
      // untouched. Do not swallow failures of other native channels.
      if (member.channel === 'expression' && error instanceof ListenerExpressionConflict) continue;
      throw Error(layer.name + '：' + (error instanceof Error ? error.message : String(error)), { cause: error });
    }
  }
  const next = ProjectSchema.parse({ ...project, shots: project.shots.map(row => row.id !== shot.id ? row : {
    ...row, layers: row.layers.map(layer => changes.get(layer.id) ?? layer),
    timelineEvents: [...row.timelineEvents.map(event => events.get(event.id) ?? event), ...inserted],
  }) });
  assertUnchangedParticleDriverClocks(shot, next.shots.find(row => row.id === shot.id)!, '多人节拍');
  return next;
}

/** Only events actually inserted by this parent candidate qualify. */
export function insertedListenerExpressionPair(original: Shot, candidate: Shot, layerId: string) {
  const inserted = candidate.timelineEvents.filter(event => event.layerId === layerId && !original.timelineEvents.some(old => old.id === event.id));
  const begin = inserted.find(event => event.type === 'expression' && event.comicListenerExpressionPair);
  if (begin?.type !== 'expression' || !begin.comicListenerExpressionPair || inserted.length !== 2) return;
  const proof = begin.comicListenerExpressionPair;
  const restore = inserted.find(event => event.id === proof.restoreEventId);
  if (restore?.type !== 'expression' || proof.shotId !== original.id || begin.expressionId !== proof.expressionId ||
      begin.startMs !== proof.startMs || restore.startMs !== proof.restoreMs || restore.expressionId !== proof.restoreExpressionId) return;
  return [begin, restore] as const;
}

/** Temporary expression uses the native switch/restore service and an explicit
 * silent listener. Both candidates are bounded, with no generated mouth keys. */
class ListenerExpressionConflict extends Error {}
function auditionListenerExpression(project: Project, shot: Shot, input: Omit<NonNullable<ComicPerfCue['listenerExpression']>, 'knowledge'> & { knowledge?: unknown }, createId: () => string, explicitOffset?: number, verifiedOwnedPair = false) {
  const anchor = listenerAnchor(project, shot, input, verifiedOwnedPair);
  const layer = shot.layers.find(row => row.id === input.listenerLayerId);
  if (!layer || layer.locked || layer.source.kind !== 'character') throw new ListenerExpressionConflict('请选择独立可编辑听者。');
  assertIndependentListenerShot(project, shot);
  const definition = project.characters.find(row => layer.source.kind === 'character' && row.id === layer.source.characterId);
  const firstSpeechFrame = frameIndexForTimeMs(firstExportFrameTimeAtOrAfter(anchor.startMs, project.fps), project.fps);
  // A lead is an explicit director choice on the native line clock, never a
  // guessed accent or a shift of the speaker/other listeners.
  const lead = input.beforeEndFrames;
  if (lead !== undefined) {
    if (!input.dialogueId || explicitOffset !== undefined || !Number.isInteger(lead) || lead < 1 || lead > 120)
      throw new ListenerExpressionConflict('句尾提前只适用于明确对白的独立表情试演。');
    const line = shot.dialogues.find(row => row.id === input.dialogueId)!;
    const voice = resolveDialogueVoice(shot, line, id => project.assets.find(asset => asset.id === id));
    if (!voice || voice.asset.durationMs === undefined || voice.startMs !== anchor.startMs || voice.endMs !== anchor.endMs)
      throw new ListenerExpressionConflict('句尾提前需要核对与对白时段一致的绑定原声，请先核对录音。');
  }
  const first = lead === undefined ? firstSpeechFrame :
    frameIndexForTimeMs(lastValidFrameTime(anchor.endMs - 1, project.fps), project.fps) + 1 - lead;
  if (first < firstSpeechFrame) throw new ListenerExpressionConflict('句尾提前时间超出指定对白。');
  const startMs = frameTimeMs(first, project.fps), lastMs = frameTimeMs(first + (explicitOffset ?? 2) + input.holdFrames, project.fps);
  const actor = resolveLayerCharacter(project, layer, resolveActiveSkinIdAtTime(definition, layer, shot.timelineEvents, startMs));
  const overlaps = (a: number, b: number) => a <= lastMs && b >= startMs;
  if (!actor || (actor.mode !== 'single-image' && actor.mode !== 'composite' && !(actor.mode === 'adaptive-parts' && actor.faceBinding)) ||
      lastMs > anchor.endMs || lastMs >= shot.durationMs ||
      shot.timelineEvents.some(row => row.layerId === layer.id && overlaps(row.startMs, row.endMs)) ||
      shot.dialogues.some(row => overlaps(row.startMs, row.endMs) && (row.speakerLayerId === layer.id || !row.speakerLayerId && row.characterId === actor.id)) ||
      layer.maskTargets || shot.layers.some(row => row.maskTargets?.includes(layer.id)))
    throw new ListenerExpressionConflict('表情或延迟区间含其他表演、口型、保护边界或不支持的面部结构；保留原版。');
  const at = (model: Project, timeMs: number) => evaluateShotAtTime(model.shots.find(row => row.id === shot.id)!, timeMs, model)
    .layers.find(row => row.id === layer.id);
  const initial = at(project, startMs);
  const prior = initial?.currentExpressionId;
  if (!initial?.visible || initial.opacity <= 0 || !prior || prior === input.expressionId || at(project, lastMs)?.currentExpressionId !== prior)
    throw new ListenerExpressionConflict('需要不同且能保留原始恢复表情的候选。');
  const faces = [prior, input.expressionId].map(id => {
    const face = actor.expressions?.find(row => row.id === id);
    const source = face?.visualSource ?? (face?.assetId ? { kind: 'image' as const, assetId: face.assetId } : undefined);
    if (!source) throw new ListenerExpressionConflict('表情缺少可核对素材。');
    const resolved = resolveCharacterFaceSourceOrNull(project, source);
    if (!resolved) throw new ListenerExpressionConflict('表情缺少可核对素材。');
    return { source, resolved };
  });
  if (digest(faces[0]!.resolved) === digest(faces[1]!.resolved)) throw new ListenerExpressionConflict('两个表情使用相同视觉素材，请选择实际不同演法。');
  const begin = first + (explicitOffset ?? (input.mode === 'immediate' ? 0 : 2));
  const beginMs = frameTimeMs(begin, project.fps), restoreMs = frameTimeMs(begin + input.holdFrames, project.fps);
  const projectedFace = (model: Project, timeMs: number, expressionId: string) => {
    const current = model.shots.find(row => row.id === shot.id)!;
    const node = projectShotMouth(model, current, evaluateShotAtTime(current, timeMs, model)).layers.find(row => row.id === layer.id);
    const fail = () => new ListenerExpressionConflict('指定表情的正式可见脸部未获证实；可能有原生隐藏、透明、口型或不支持的替代素材，保留原版。');
    if (!node?.visible || node.opacity <= 0.01 || node.parentSpaceUnavailable || node.parentAttachmentFallback ||
        node.currentExpressionId !== expressionId || node.mouthPose?.target.kind === 'face' ||
        node.talkingAnimationElapsedMs !== undefined || node.mouthOverrideAssetId) throw fail();
    const expected = faces[expressionId === prior ? 0 : 1]!;
    const visual = resolveLayerVisualParts(model, current, node, timeMs, undefined, { omitTemporalEffects: true });
    const face = visual.activeFace;
    if (face?.source !== 'expression' || face.currentExpressionId !== expressionId) throw fail();
    const shown = (part: (typeof visual.parts)[number]) => part.ownerLayerId === layer.id && part.visible !== false &&
      (part.opacity ?? 1) * node.opacity > 0.01 && part.localRect.width > 0 && part.localRect.height > 0 &&
      !part.vectorSkin?.fallback && !part.bitmapSkinStatus?.fallback;
    if (actor.mode === 'adaptive-parts') {
      const targetPartId = actor.faceBinding?.targetPartId;
      // The expression renderer can expose a replacement even when an
      // authored appearance track/override on its bound Part is hidden or
      // transparent. Check the original ownership too, never turn it on.
      if (!targetPartId || expected.source.kind !== 'image' || face.assetId !== expected.source.assetId ||
          face.currentExpressionAssetId !== expected.source.assetId) throw fail();
      const override = layer.characterPartOverrides?.[targetPartId];
      const basisPart = layer.shotMotion?.adaptiveBasis?.parts.find(part => part.target.partId === targetPartId);
      const baseVisible = override?.visible ?? basisPart?.visible ?? actor.parts.find(part => part.partId === targetPartId)?.visible;
      const values = evaluateTargetMotionValues(layer.shotMotion?.tracks ?? [], { kind: 'character-part', layerId: layer.id, partId: targetPartId }, timeMs);
      if ((values['appearance.visible'] ?? Number(baseVisible === true)) <= 0.01 || (values['appearance.opacity'] ?? override?.opacity ?? 1) * node.opacity <= 0.01 ||
          node.animationValues?.some(value => value.target.kind === 'character-part' && value.target.partId === targetPartId &&
            (value.property === 'appearance.visible' || value.property === 'appearance.opacity') && value.value <= 0.01)) throw fail();
      const parts = visual.parts.filter(part => part.ownerLayerId === layer.id && part.source.kind === 'adaptive-part' && part.source.characterPartId === targetPartId);
      const actual = parts[0];
      if (parts.length !== 1 || !actual || !shown(actual) || actual.source.kind !== 'adaptive-part' ||
          actual.source.assetId !== expected.source.assetId || actual.assetId !== expected.source.assetId) throw fail();
    } else {
      const parts = visual.parts.filter(part => part.ownerLayerId === layer.id && part.slot === (actor.mode === 'single-image' ? 'single' : 'face'));
      const part = parts[0];
      if (parts.length !== 1 || !part || !shown(part)) throw fail();
      if (expected.source.kind === 'image') {
        if (face.assetId !== expected.source.assetId || face.currentExpressionAssetId !== expected.source.assetId ||
            part.source.kind !== 'character-expression' || part.source.expressionId !== expressionId ||
            part.source.assetId !== expected.source.assetId || part.assetId !== expected.source.assetId) throw fail();
      } else if (!face.visualSource || digest(face.visualSource) !== digest(expected.source) || part.source.kind !== 'character-face-fla-graphic' ||
          part.source.animationId !== expected.source.animationId || part.source.firstFrame !== expected.source.firstFrame ||
          (!part.flaGraphic && !part.assetId)) throw fail();
    }
  };
  const next = upsertExpressionEventAtTime(project, shot.id, layer.id, input.expressionId, beginMs, createId, 'frame');
  const restored = upsertExpressionEventAtTime(next, shot.id, layer.id, prior, restoreMs, createId, 'frame');
  // Hold and restore use the same formal visual projection as native playback.
  // A single expression ID at the begin frame cannot prove an entire hold.
  for (let frame = first; frame <= begin + input.holdFrames; frame++) {
    const timeMs = frameTimeMs(frame, project.fps);
    projectedFace(project, timeMs, prior);
    projectedFace(restored, timeMs, frame >= begin && frame < begin + input.holdFrames ? input.expressionId : prior);
  }
  if (explicitOffset === undefined) return restored;
  const resultShot = restored.shots.find(row => row.id === shot.id)!;
  const generated = resultShot.timelineEvents.filter(event => !shot.timelineEvents.some(old => old.id === event.id));
  const [beginEvent, restoreEvent] = generated;
  if (generated.length !== 2 || beginEvent?.type !== 'expression' || restoreEvent?.type !== 'expression' ||
      beginEvent.layerId !== layer.id || restoreEvent.layerId !== layer.id ||
      beginEvent.startMs !== beginMs || restoreEvent.startMs !== restoreMs ||
      beginEvent.expressionId !== input.expressionId || restoreEvent.expressionId !== prior)
    throw new ListenerExpressionConflict('不能核实独立表情的切入与恢复事件。');
  return ProjectSchema.parse({ ...restored, shots: restored.shots.map(row => row.id !== shot.id ? row : {
    ...row, timelineEvents: row.timelineEvents.map(event => event.id !== beginEvent.id ? event : {
      ...event, comicListenerExpressionPair: { shotId: shot.id,
        ...(input.dialogueId && { dialogueId: input.dialogueId }), ...(input.eventTrigger && { eventTrigger: input.eventTrigger }),
        restoreEventId: restoreEvent.id, expressionId: input.expressionId, restoreExpressionId: prior,
        startMs: beginMs, restoreMs, sourceFps: project.fps },
    }),
  }) });
}

/** The native listener switch owns only these two discrete events. An
 * altered value, time, clock, controller or additional owner loses proof. */
export function readOwnedListenerExpressionPair(shot: Shot, beginEventId: string, fps: number) {
  const begin = shot.timelineEvents.find(event => event.id === beginEventId);
  if (begin?.type !== 'expression' || !begin.comicListenerExpressionPair) return;
  const proof = begin.comicListenerExpressionPair;
  const restore = shot.timelineEvents.find(event => event.id === proof.restoreEventId);
  if (restore?.type !== 'expression' || begin.layerId !== restore.layerId || proof.shotId !== shot.id || proof.sourceFps !== fps ||
      begin.switchClock !== 'frame' || restore.switchClock !== 'frame' || begin.startMs !== begin.endMs || restore.startMs !== restore.endMs ||
      begin.expressionId !== proof.expressionId || restore.expressionId !== proof.restoreExpressionId ||
      begin.startMs !== proof.startMs || restore.startMs !== proof.restoreMs || begin.startMs >= restore.startMs ||
      begin.comicCue || restore.comicCue || restore.comicListenerExpressionPair || begin.localControllerBakeId || restore.localControllerBakeId ||
      shot.timelineEvents.some(event => event.id !== begin.id && event.type === 'expression' &&
        (event.comicListenerExpressionPair?.restoreEventId === restore.id || event.comicListenerExpressionPair?.restoreEventId === begin.id))) return;
  return { begin, restore, proof };
}

/** Reuse the native whole-face authoring/visual verification with the exact
 * already-authorized pair removed, checking both original and new schedules.
 * Preserve event IDs/order, all other authored content and the restore value. */
export function retimeOwnedListenerExpressionPair(project: Project, shotId: string, beginEventId: string, offsetFrames: number,
  beforeSoundMove?: Shot) {
  const shot = project.shots.find(row => row.id === shotId)!;
  const owned = readOwnedListenerExpressionPair(shot, beginEventId, project.fps);
  if (!owned) throw Error('原生表情事件对已改变；保留原演法。');
  if (!offsetFrames) return project;
  const { begin, restore, proof } = owned;
  const ids = new Set([begin.id, restore.id]);
  const declaration = { dialogueId: proof.dialogueId, eventTrigger: proof.eventTrigger, listenerLayerId: begin.layerId,
    expressionId: begin.expressionId, holdFrames: frameIndexForTimeMs(restore.startMs, project.fps) - frameIndexForTimeMs(begin.startMs, project.fps),
    mode: 'immediate' as const };
  // Resolve each schedule against its own audible anchor. Moving the sound
  // later can put the original expression before the new trigger entirely.
  const build = (source: Shot, frame: number) => {
    const cleanShot = { ...source, timelineEvents: source.timelineEvents.filter(event => !ids.has(event.id)) };
    const clean = { ...project, shots: project.shots.map(row => row.id === shotId ? cleanShot : row) };
    const anchor = listenerAnchor(clean, cleanShot, declaration, true);
    const position = frame - frameIndexForTimeMs(firstExportFrameTimeAtOrAfter(anchor.startMs, project.fps), project.fps);
    if (position < 0 || position > 1000 || declaration.holdFrames < 1 || declaration.holdFrames > 120)
      throw Error('指定表情错帧超出明确触发或原生保持范围。');
    let index = 0;
    const candidate = auditionListenerExpression(clean, cleanShot, declaration, () => [begin.id, restore.id][index++]!, position, true);
    const candidateShot = candidate.shots.find(row => row.id === shotId)!;
    const rebuilt = readOwnedListenerExpressionPair(candidateShot, begin.id, project.fps);
    if (!rebuilt || index !== 2 || rebuilt.restore.id !== restore.id || rebuilt.restore.expressionId !== restore.expressionId ||
        candidateShot.timelineEvents.length !== source.timelineEvents.length)
      throw Error('不能保持确切表情恢复边界；保留原演法。');
    return rebuilt;
  };
  const frame = frameIndexForTimeMs(begin.startMs, project.fps);
  const original = build(beforeSoundMove ?? shot, frame);
  if (stableReceiptJson([original.begin, original.restore]) !== stableReceiptJson([begin, restore]))
    throw Error('原表情已手修或原生归属无法证明，请保留原演法。');
  const shifted = build(shot, frame + offsetFrames);
  return ProjectSchema.parse({ ...project, shots: project.shots.map(row => row.id !== shotId ? row : {
    ...row, timelineEvents: row.timelineEvents.map(event => event.id === begin.id ? shifted.begin : event.id === restore.id ? shifted.restore : event),
  }) });
}

export function rehearseComicPerfCue(project: Project, shotId: string, { cue, target, muteEffects, omitReactionEventId, linePresentation, reeditCueId, listenerReaction, listenerGaze, listenerExpression, listenerEnsemble, soundTrial }: ComicPerfCue,
  createId: () => string = () => crypto.randomUUID()): Project {
  const shot = project.shots.find(row => row.id === shotId);
  if (!shot || shot.sharedSceneLink) throw new Error('请选择有独立内容的镜头。');
  assertShotEditable(project, shotId);
  if (listenerEnsemble) {
    if (cue || target || muteEffects || omitReactionEventId || linePresentation || reeditCueId || listenerReaction || listenerGaze || listenerExpression || soundTrial)
      throw Error('多人节拍只试演明确声明的独立通道。');
    return auditionListenerEnsemble(project, shot, listenerEnsemble, createId);
  }
  if (soundTrial) {
    if (cue || target || muteEffects || omitReactionEventId || linePresentation || reeditCueId || listenerReaction || listenerGaze || listenerExpression) throw Error('只选择一个响点试演。');
    return auditionComicSound(project, shot, soundTrial);
  }
  if (listenerGaze) {
    if (cue || target || muteEffects || omitReactionEventId || linePresentation || reeditCueId || listenerReaction || listenerExpression) throw Error('只选择一个听者通道。');
    return auditionListenerGaze(project, shot, listenerGaze);
  }
  if (listenerExpression) {
    if (cue || target || muteEffects || omitReactionEventId || linePresentation || reeditCueId || listenerReaction) throw Error('只选择一个听者通道。');
    return auditionListenerExpression(project, shot, listenerExpression, createId);
  }
  if (listenerReaction) {
    if (cue || target || muteEffects || omitReactionEventId || linePresentation || reeditCueId) throw Error('只选择一个听者反应。');
    return auditionListenerReaction(project, shot, listenerReaction);
  }
  if (reeditCueId) {
    if (!cue || !target || muteEffects || omitReactionEventId || linePresentation) throw Error('只重编选中的视觉触发。');
    return reeditComicCue(project, shot, { cue, target, reeditCueId });
  }
  const muted = new Set(muteEffects);
  if ([...muted].some(id => !canMuteComicEffect(shot, id))) {
    throw new Error('只能静音选中的非对白音效，保留锁定音效与联动的触发源。');
  }
  let next = project;
  if (omitReactionEventId) {
    const reaction = shot.timelineEvents.find(row => row.id === omitReactionEventId);
    const layer = reaction && shot.layers.find(row => row.id === reaction.layerId);
    const actorId = layer?.source.kind === 'character' ? layer.source.characterId : undefined;
    const actor = project.characters.find(row => row.id === actorId);
    const action = actor?.actions?.find(row => reaction?.type === 'character-action' && row.id === reaction.actionId);
    if (!reaction || reaction.type !== 'character-action' || !layer || layer.locked || !action ||
      ('instanceScope' in action && action.instanceScope) || reaction.referencePhase ||
      shot.dialogueAnchors?.some(anchor => anchor.target.kind === 'event' && anchor.target.eventId === reaction.id) ||
      shot.effectCues?.some(effect => effect.driver.kind === 'event' && effect.driver.id === reaction.id || effect.eventIds.includes(reaction.id)) ||
      shot.layers.some(row => row.animationTimeLink?.eventId === reaction.id || row.parkedRigActionLink?.eventId === reaction.id))
      throw new Error('只能略去独立反应动作；带源时钟、对白或跟随关联的动作请使用其原编辑入口。');
    next = deleteCharacterActionEvent(next, shotId, layer.id, reaction.id);
  }
  if (linePresentation) {
    const line = shot.dialogues.find(row => row.id === linePresentation.dialogueId);
    if (!line) throw new Error('所选对白已变化。');
    if (linePresentation.subtitleHidden !== undefined) next = new DialogueService().update(next, {
      shotId, dialogueId: line.id, subtitleHidden: linePresentation.subtitleHidden,
    });
    if (linePresentation.muteInnerVoice) {
      if (!comicInnerVoiceClip(shot, line.id))
        throw new Error('只静音独立、未锁定的心声或旁白录音；普通开口对白与共享录音保留。');
      next = new DialogueService().setIndependentRecordingMuted(next, shotId, line.id, true);
    }
  }
  if (target && cue) {
    const { line, startMs, endMs } = resolveComicCueTimes(shot, project.fps, cue);
    const layer = shot.layers.find(row => row.id === target.layerId);
    if (!layer || layer.locked || layer.id === shot.backgroundLayerId || layer.source.kind === 'composition')
      throw new Error('不能覆盖已锁定、背景或子合成层。');
    if (shot.timelineEvents.some(event => event.layerId === layer.id && event.type === target.kind &&
        event.startMs >= startMs && event.startMs <= endMs))
      throw new Error('该区间含同一通道的手修，不覆盖。');
    const stateAt = (source: Project, at: number) => evaluateShotAtTime(source.shots.find(row => row.id === shotId)!, at, source)
      .layers.find(row => row.id === layer.id);
    const restore = stateAt(project, endMs);
    if (!restore) throw new Error('无法核对恢复前的图层状态。');
    if (target.kind === 'expression') {
      if (!restore.currentExpressionId) throw new Error('原表情未能独立恢复；请改用单独图层的显隐演法。');
      // Reuse the formal Expression service, including expression ownership.
      next = upsertExpressionEventAtTime(next, shotId, layer.id, target.expressionId, startMs, createId, 'frame');
      next = upsertExpressionEventAtTime(next, shotId, layer.id, restore.currentExpressionId, endMs, createId, 'frame');
      if (target.mouth === 'freeze-rest') {
        // Only an independently registered mouth can be frozen without
        // covering the selected expression with a full-face mouth image.
        const character = resolveLayerCharacter(project, layer);
        const rest = character?.mouthPoseSet?.poses.find(pose => pose.id === character.mouthPoseSet?.restPoseId);
        if (rest?.target.kind !== 'mouth' || shot.timelineEvents.some(event => event.layerId === layer.id &&
          (event.type === 'mouth-pose' && event.origin === 'manual' && event.startMs < endMs && event.endMs > startMs ||
          event.type === 'mouth-cue' && event.startMs >= startMs && event.startMs < endMs)))
          throw new Error('冻结口型需要独立嘴部姿势并且不覆盖该区间的人工口型。');
        next = setManualMouthPose(next, shotId, layer.id, createId(), { startMs, endMs, poseId: rest.id });
        const mouthAt = (source: Project, timeMs: number) => {
          const value = source.shots.find(row => row.id === shotId)!;
          return projectShotMouth(source, value, evaluateShotAtTime(value, timeMs, source)).layers.find(row => row.id === layer.id)?.mouthPose?.id;
        };
        if (mouthAt(next, startMs) !== rest.id || mouthAt(next, endMs) !== mouthAt(project, endMs))
          throw new Error('正式口型采样没有按指定帧冻结及恢复。');
      }
      if (stateAt(next, startMs)?.currentExpressionId !== target.expressionId ||
          stateAt(next, endMs)?.currentExpressionId !== restore.currentExpressionId)
        throw new Error('正式采样未能精确切入与恢复该表情。');
    } else {
      if (layer.source.kind !== 'asset' || !project.assets.some(asset => asset.id ===
        (layer.source.kind === 'asset' ? layer.source.assetId : undefined) && asset.kind === 'image') ||
        layer.maskTargets || shot.layers.some(row => row.maskTargets?.includes(layer.id) || row.parentLayerId === layer.id ||
          row.parentKeys?.some(key => key.parentLayerId === layer.id)) ||
        shot.effectCues?.some(effect => effect.layerIds.includes(layer.id) || effect.anchorLayerId === layer.id || effect.sourceLayerId === layer.id))
        throw new Error('显隐演法只接收独立普通图片，不改动角色、遮罩、附属物或联动。');
      const event = (timeMs: number, visible: boolean): TimelineEvent => ({
        id: createId(), type: 'visibility', switchClock: 'frame', layerId: layer.id, startMs: timeMs, endMs: timeMs, visible,
      });
      next = ProjectSchema.parse({ ...next, shots: next.shots.map(row => row.id !== shotId ? row : {
        ...row, timelineEvents: [...row.timelineEvents, event(startMs, target.visible), event(endMs, restore.visible)],
      }) });
      if (stateAt(next, startMs)?.visible !== target.visible || stateAt(next, endMs)?.visible !== restore.visible)
        throw new Error('正式采样未能精确切入与恢复该显隐。');
    }
    // A receipt is only emitted for a complete independently generated pair.
    // Freeze-rest still has an extra manual mouth event; do not claim ownership
    // of a retimable pair that cannot preserve that third native event.
    if (target.kind !== 'expression' || target.mouth !== 'freeze-rest') {
      const generated = next.shots.find(row => row.id === shotId)!.timelineEvents
        .filter(event => event.type === target.kind && event.layerId === layer.id && !shot.timelineEvents.some(old => old.id === event.id))
        .sort((a, b) => a.startMs - b.startMs);
      const [begin, restoreEvent] = generated;
      if (generated.length === 2 && begin?.startMs === startMs && restoreEvent?.startMs === endMs) {
        const targetDigest = targetIdentity(project, shot, layer, target, begin, restoreEvent);
        if (targetDigest) {
          const comicCue = { shotId, cue, target, fps: project.fps, restoreEventId: restoreEvent.id,
            dialogueDigest: dialogueIdentity(line), targetDigest,
            eventDigest: digest(generated.map(eventIdentity)) };
          next = ProjectSchema.parse({ ...next, shots: next.shots.map(row => row.id !== shotId ? row : {
            ...row, timelineEvents: row.timelineEvents.map(event => event.id === begin.id ? { ...event, comicCue } : event),
          }) });
        }
      }
    }
  }
  return muted.size ? ProjectSchema.parse({ ...next, shots: next.shots.map(row => row.id !== shotId ? row : {
    ...row, audioClips: row.audioClips.map(clip => muted.has(clip.id) ? { ...clip, muted: true } : clip),
  }) }) : next;
}
