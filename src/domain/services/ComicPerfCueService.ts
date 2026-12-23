import { setManualMouthPose } from './mouthPoses';
import { resolveLayerCharacter } from '../selectors/layerCharacterAppearance';
import { projectShotMouth } from '../selectors/temporalRender';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import type { ComicPerfCue } from '../models/comicPerfCue';
import { ProjectSchema, type Project } from '../models/project';
import type { Shot } from '../models/shot';
import { assertShotEditable } from '../models/shotFinal';
import type { TimelineEvent } from '../models/timeline-event';
import { firstExportFrameTimeAtOrAfter, frameIndexForTimeMs, frameTimeMs } from '../timeline/frame-grid';
import { deleteCharacterActionEvent } from './CharacterActionEventService';
import { DialogueService } from './DialogueService';
import { isNarratorDialogue } from '../models/dialogue';
import { upsertExpressionEventAtTime } from './ExpressionEventService';

/** The exact native muting contract is also used to decide which choices the
 * rehearsal workbench can offer. Muted clips remain valid idempotent requests. */
export function canMuteComicEffect(shot: Shot, clipId: string): boolean {
  return shot.audioClips.some(clip => clip.id === clipId && clip.role === 'sfx') &&
    !shot.dialogues.some(line => line.audioClipId === clipId) &&
    !shot.effectCues?.some(effect => effect.lockedAudioClipIds?.includes(clipId) || effect.driver.kind === 'audio' && effect.driver.id === clipId);
}

export function comicInnerVoiceClip(shot: Shot, dialogueId: string) {
  const line = shot.dialogues.find(row => row.id === dialogueId);
  if (!line || !(isNarratorDialogue(line) || line.autoSpeechDisabled) || line.voiceSplice) return undefined;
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

export function rehearseComicPerfCue(project: Project, shotId: string, { cue, target, muteEffects, omitReactionEventId, linePresentation }: ComicPerfCue,
  createId = () => crypto.randomUUID()): Project {
  const shot = project.shots.find(row => row.id === shotId);
  if (!shot || shot.sharedSceneLink) throw new Error('请选择有独立内容的镜头。');
  assertShotEditable(project, shotId);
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
    const { startMs, endMs } = resolveComicCueTimes(shot, project.fps, cue);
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
  }
  return muted.size ? ProjectSchema.parse({ ...next, shots: next.shots.map(row => row.id !== shotId ? row : {
    ...row, audioClips: row.audioClips.map(clip => muted.has(clip.id) ? { ...clip, muted: true } : clip),
  }) }) : next;
}
