import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import type { EpisodeCompileMixedSheet, EpisodeRequirement } from '../../shared/episode-compile-sheet';
import { areJsonValuesEqual } from '../../shared/json-value-equality';
import { evaluateShotAtTime, resolveEffectiveMouthCue } from '../evaluate-shot-at-time';
import { isNarratorDialogue } from '../models/dialogue';
import { defaultLayerVisualEffects } from '../models/layerVisualEffects';
import type { Project } from '../models/project';
import type { Shot } from '../models/shot';
import { assertShotEditable } from '../models/shotFinal';
import { recordingVoiceProfileMatches } from '../selectors/dialogueVoiceProfile';
import { resolveDialogueSpeakerLayer } from '../selectors/dialogue-speaker';
import { AudioClipService } from '../services/AudioClipService';
import { upsertCharacterActionEvent } from '../services/CharacterActionEventService';
import { planCharacterBodyPose } from '../services/CharacterBodyPoseService';
import { DialogueService } from '../services/DialogueService';
import { upsertExpressionEventAtTime } from '../services/ExpressionEventService';
import { LayerService } from '../services/LayerService';
import { upsertMouthCueEventAtTime } from '../services/MouthCueEventService';
import { setShotCameraKey, setShotCameraMode } from '../shot-camera';
import { resolveTimelineFrameTime } from '../timeline/frame-grid';
import type { planScriptPerformance } from './scriptPerformancePlanner';
import { stableReceiptJson } from './stable-receipt-json';

type Row = EpisodeCompileMixedSheet['shots'][number];
type Block = ReturnType<typeof planScriptPerformance>['blocks'][number];
type Target = string | { cast: number } | { prop: number };
type Receipt = EpisodeRequirement & { status: 'unsupported' | 'candidate-bound' | 'conflict' | 'held'; message?: string; candidates?: string[] };

class AmbiguousAction extends Error {
  constructor(readonly candidates: string[]) {
    super('动作同名，请确认唯一动作编号。');
  }
}

function exact<T>(matches: T[], message: string): T {
  if (matches.length !== 1) throw Error(message);
  return matches[0]!;
}

function layerId(target: Target, block: Block, existing: boolean) {
  if (typeof target === 'string') return target;
  if (existing) return undefined;
  return 'cast' in target ? block.scene.cast.find(row => row.index === target.cast)?.layerId
    : block.scene.props.find(row => row.index === target.prop)?.layerId;
}

// Saved objects require their IDs, never the ordinal of a scratch candidate.
function editRequirement(project: Project, shot: Shot, item: EpisodeRequirement, block: Block,
  existing: boolean, claimed: Set<string>, media: ReadonlyMap<string, string>): Project {
  if (!item.edit) throw Error('缺少明确操作。');
  const shotId = shot.id;
  const claim = (key: string) => {
    if (claimed.has(key)) throw Error('同一字段有重复要求，请先确认。');
    claimed.add(key);
  };
  const layerFor = (target: Target) => {
    const id = layerId(target, block, existing);
    const layer = exact(shot.layers.filter(layer => layer.id === id), '目标图层不明确。');
    if (layer.locked && item.kind !== 'lock') throw Error('保留已锁图层。');
    return layer;
  };
  const lineFor = (target: string | { ordinal: number }) => {
    if (existing && typeof target !== 'string') throw Error('改稿须指定原对白编号。');
    const id = typeof target === 'string' ? target : block.dialogues.find(row => row.ordinal === target.ordinal)?.dialogueId;
    const line = exact(shot.dialogues.filter(line => line.id === id), '目标对白不明确。');
    if (!isNarratorDialogue(line)) {
      const speaker = resolveDialogueSpeakerLayer(shot, line);
      if (!speaker || speaker.locked) throw Error('出场不明确或已锁定。');
    }
    return line;
  };
  const layers = new LayerService();
  const dialogue = new DialogueService();
  switch (item.kind) {
    case 'background': {
      const source = shot.layers.find(layer => layer.id === shot.backgroundLayerId)?.source;
      if (item.edit.assetId === null ? !!shot.backgroundLayerId : source?.kind !== 'asset' || source.assetId !== item.edit.assetId)
        throw Error('背景与制作单不符，请用 scene.background 指定。');
      return project;
    }
    case 'timing':
      if (shot.durationMs !== item.edit.durationMs) throw Error('时长与成镜不符，请核对剧本时长。');
      return project;
    case 'camera':
      claim('camera');
      if (shot.camera?.mode === item.edit.mode) return project;
      if (shot.camera?.overrides?.length || shot.camera?.keys.length) throw Error('保留既有手动运镜。');
      return setShotCameraMode(project, shotId, item.edit.mode);
    case 'keyframe': {
      const { timeMs, ...pose } = item.edit;
      if (shot.camera?.mode !== 'manual' || timeMs >= shot.durationMs ||
        resolveTimelineFrameTime(timeMs, shot.durationMs) !== timeMs || shot.camera.keys.some(key => key.timeMs === timeMs))
        throw Error('需要手动机位和空闲的整帧落点。');
      return setShotCameraKey(project, shotId, timeMs, pose);
    }
    case 'composition': {
      const layer = layerFor(item.edit.layer);
      claim('position:' + layer.id);
      if (layer.scaleX !== layer.scaleY) throw Error('保留非等比缩放。');
      return layers.updateTransform(project, shotId, layer.id, { x: item.edit.x, y: item.edit.y,
        scale: layer.scaleX, rotationDeg: layer.rotationDeg, opacity: layer.opacity, flipX: layer.flipX });
    }
    case 'occlusion': {
      const layer = layerFor(item.edit.layer);
      claim('visible:' + layer.id);
      return layers.updateLayerAppearance(project, shotId, layer.id, { visible: item.edit.visible });
    }
    case 'effect': {
      const layer = layerFor(item.edit.layer);
      claim('blur:' + layer.id);
      return layers.setVisualEffects(project, shotId, layer.id, { ...(layer.visualEffects ?? defaultLayerVisualEffects), blur: item.edit.blur });
    }
    case 'lock':
      return layers.setLocked(project, shotId, layerFor(item.edit.layer).id, true);
    case 'exception':
      return project; // preservation is checked after all edits
    case 'pose': {
      const layer = layerFor(item.edit.layer);
      if (layer.shotMotion || item.edit.timeMs >= shot.durationMs) throw Error('保留已有关键帧或越界姿势。');
      const result = planCharacterBodyPose(project, { shotId, layerId: layer.id, timeMs: item.edit.timeMs, autoKey: true }, item.edit.poseId);
      if (result.missingPartIds.length || result.missingBoneIds.length || result.unrepresentablePartIds.length ||
          result.actionPartIds.length || !result.targetPartIds.length && !result.targetBoneIds.length)
        throw Error('姿势不能完整落到当前出场。');
      return result.project;
    }
    case 'action': {
      const layer = layerFor(item.edit.layer);
      const actor = layer.source.kind === 'character' ? layer.source.characterId : undefined;
      const { action, startMs, endMs } = item.edit;
      const actions = project.characters.find(c => c.id === actor)?.actions ?? [];
      const matches = actions.filter(a => typeof action === 'string' ? a.id === action : a.name.normalize('NFKC') === action.name.normalize('NFKC'));
      if (matches.length > 1) throw new AmbiguousAction(matches.map(a => a.id));
      const selected = exact(matches, '动作缺失，请确认唯一动作编号。');
      const overlap = shot.timelineEvents.filter(event => event.type === 'character-action' &&
        event.layerId === layer.id && event.startMs < endMs && event.endMs > startMs);
      if (overlap.length === 1 && overlap[0]?.type === 'character-action' && overlap[0].actionId === selected.id &&
          overlap[0].startMs === startMs && overlap[0].endMs === endMs) return project;
      if (overlap.length) throw Error('保留已有动作。');
      return upsertCharacterActionEvent(project, shotId, layer.id, { actionId: selected.id, startMs, endMs });
    }
    case 'expression':
    case 'reaction':
    case 'mouth': {
      const layer = layerFor(item.edit.layer);
      const { timeMs } = item.edit;
      const type = item.kind === 'mouth' ? 'mouth-cue' : 'expression';
      if (resolveTimelineFrameTime(timeMs, shot.durationMs) !== timeMs ||
          shot.timelineEvents.some(e => e.layerId === layer.id && e.startMs === timeMs && e.type === type))
        throw Error('请指定未占用的整帧落点。');
      return item.kind === 'mouth' ? upsertMouthCueEventAtTime(project, shotId, layer.id, item.edit.state, timeMs)
        : upsertExpressionEventAtTime(project, shotId, layer.id, item.edit.expressionId, timeMs);
    }
    case 'subtitle':
    case 'style': {
      const line = lineFor(item.edit.line);
      claim(item.kind + ':' + line.id);
      return dialogue.update(project, { shotId, dialogueId: line.id, ...(item.kind === 'subtitle'
        ? { subtitleHidden: item.edit.hidden } : { subtitleStyleId: item.edit.subtitleStyleId }) });
    }
    case 'pause': {
      const line = lineFor(item.edit.line);
      const next = Math.min(shot.durationMs, ...shot.dialogues.filter(d => d.id !== line.id && d.endMs > line.endMs).map(d => d.startMs));
      if (line.endMs <= line.startMs || next - line.endMs < item.edit.minimumMs) throw Error('句后停顿不足。');
      return project;
    }
    case 'speech':
    case 'thought':
    case 'voiceover':
    case 'voice': {
      const line = lineFor(item.edit.line);
      if (item.kind === 'voiceover') {
        if (!isNarratorDialogue(line)) throw Error('请在剧本明确指定旁白。');
        return project;
      }
      if (isNarratorDialogue(line)) throw Error('旁白不绑定角色声音。');
      claim((item.kind === 'voice' ? 'profile:' : 'context:') + line.id);
      if (line.audioClipId || line.preparedAudio || line.voiceSplice) {
        if (item.kind === 'voice') {
          const profile = project.voiceProfiles.find(p => p.id === line.voiceProfileId && p.characterId === line.characterId);
          if (!profile || profile.id !== item.edit.voiceProfileId || !recordingVoiceProfileMatches(line, profile))
            throw Error('原录音声线与要求不符或未确认；保留原录音，请走换录流程。');
        } else if ((line.voiceContext ?? 'speech') !== item.kind) {
          throw Error('原录音说话方式与要求不符；保留原录音，请走换录流程。');
        }
        return project;
      }
      return dialogue.update(project, { shotId, dialogueId: line.id, ...(item.kind === 'voice'
        ? { voiceProfileId: item.edit.voiceProfileId } : { voiceContext: item.kind }) });
    }
    case 'music':
    case 'sound': {
      const { mediaKey, sha256, startMs, endMs, volume } = item.edit;
      const matches = project.assets.filter(a => a.kind === 'audio' && a.sha256 === sha256 &&
        (!mediaKey || a.id === media.get(mediaKey)));
      if (matches.length > 1) {
        const ids = new Set(matches.map(a => a.id));
        const keys = [...media].filter(([, id]) => ids.has(id)).map(([key]) => key);
        throw Error(keys.length ? '同版录音有多个来源，请用 mediaKey 指定 ' + keys.join('、') : '需要唯一的已入库录音。');
      }
      const asset = exact(matches, mediaKey ? '找不到指定来源和版本的录音。' : '需要唯一的已入库录音。');
      if (asset.kind !== 'audio' || !asset.durationMs || endMs <= startMs || endMs > shot.durationMs || endMs - startMs > asset.durationMs)
        throw Error('声音超出镜头或原录音。');
      const role = item.kind === 'sound' ? 'sfx' : 'bgm';
      const same = shot.audioClips.find(c => c.role === role && c.assetId === asset.id && c.startMs === startMs);
      if (same) {
        claim('mix:' + same.id);
        if (same.endMs !== endMs || same.volume !== volume || same.muted || same.offsetMs || (same.playbackRate ?? 1) !== 1)
          throw Error('保留既有混音。');
        return project;
      }
      return new AudioClipService().create(project, { shotId, assetId: asset.id, role, startMs, endMs, volume });
    }
    case 'mix': {
      const { clipId, volume, muted } = item.edit;
      claim('mix:' + clipId);
      const clip = exact(shot.audioClips.filter(c => c.id === clipId), '找不到音频片段。');
      if (clip.role === 'dialogue') {
        const line = exact(shot.dialogues.filter(d => d.audioClipId === clipId), '无法确认对白录音归属。');
        return dialogue.setIndependentRecordingMix(project, shotId, lineFor(line.id).id, { volume, muted });
      }
      const service = new AudioClipService();
      return service.setMuted(service.setVolume(project, { shotId, clipId, volume }), { shotId, clipId, muted });
    }
  }
}

export function planEpisodeRequirements(project: Project, row: Row, shotId: string | undefined | null, block: Block | undefined,
  original: Shot | undefined, allowed: boolean, preparedMedia?: ReadonlyMap<string, string>) {
  const media = preparedMedia ?? new Map(row.references?.flatMap(ref =>
    ref.kind === 'asset' && project.assets.some(a => a.id === ref.id && a.sha256 === ref.sha256)
      ? [[ref.key, ref.id] as const] : []));
  const initial = project.shots.find(s => s.id === shotId);
  const currentShotDigest = original && row.requirements?.length ? bytesToHex(sha256(stableReceiptJson(original))) : undefined;
  const stale = original && row.expectedShotDigest !== currentShotDigest;
  let candidate = project;
  const claimed = new Set<string>();
  // Services may suppress an inherited expression/mouth switch. Apply them in
  // time order so an earlier switch cannot invalidate a later inherited value.
  const requests = row.requirements ?? [];
  const switchTime = (item: EpisodeRequirement) => item.kind === 'mouth' || item.kind === 'expression' || item.kind === 'reaction'
    ? item.edit?.timeMs : undefined;
  const switches = requests.filter(item => switchTime(item) !== undefined)
    .sort((a, b) => switchTime(a)! - switchTime(b)!);
  let next = 0;
  const receipts = requests.map((request): Receipt => {
    const item = switchTime(request) === undefined ? request : switches[next++]!;
    if (!item.edit) return { ...item, status: 'unsupported', message: '需指定结构化 edit；已保留原文。' };
    if (!allowed || !initial || !block || stale || initial.sharedSceneLink || project.shotTakes?.some(set => set.shotId === shotId))
      return { ...item, status: 'conflict', message: stale ? '请核对当前镜头版本。' : '未选中、未完成映射或受保护的镜头。' };
    try {
      assertShotEditable(candidate, initial.id);
      const shot = candidate.shots.find(s => s.id === initial.id)!;
      candidate = editRequirement(candidate, shot, item, block, !!original, claimed, media);
      return { ...item, status: 'candidate-bound' };
    } catch (error) {
      return { ...item, status: 'conflict', ...(error instanceof AmbiguousAction && { candidates: error.candidates }),
        message: error instanceof Error ? error.message : '要求未满足。' };
    }
  });
  const after = candidate.shots.find(s => s.id === shotId);
  receipts.sort((a, b) => requests.findIndex(item => item.key === a.key) - requests.findIndex(item => item.key === b.key));
  for (const receipt of receipts) {
    if (!after || !block || receipt.status !== 'candidate-bound' || !receipt.edit) continue;
    if (receipt.kind === 'expression' || receipt.kind === 'reaction' || receipt.kind === 'mouth') {
      const id = layerId(receipt.edit.layer, block, !!original);
      const ok = id && (receipt.kind === 'mouth' ? resolveEffectiveMouthCue(after, id, receipt.edit.timeMs) === receipt.edit.state :
        evaluateShotAtTime(after, receipt.edit.timeMs, candidate).layers.find(l => l.id === id)?.currentExpressionId === receipt.edit.expressionId);
      if (!ok) { receipt.status = 'conflict'; receipt.message = '最终表演与请求不一致。'; }
    }
    if (receipt.kind === 'voice' || receipt.kind === 'thought' || receipt.kind === 'speech') {
      const { line } = receipt.edit;
      const id = typeof line === 'string' ? line : block.dialogues.find(d => d.ordinal === line.ordinal)?.dialogueId;
      const actual = after.dialogues.find(d => d.id === id);
      if (!actual || (receipt.kind === 'voice' ? actual.voiceProfileId !== receipt.edit.voiceProfileId :
          (actual.voiceContext ?? 'speech') !== receipt.kind)) {
        receipt.status = 'conflict'; receipt.message = '最终声线或说话方式与要求不符。';
      }
    }
  }
  for (const receipt of receipts) if (receipt.status === 'candidate-bound' && receipt.kind === 'exception' && receipt.edit && block) {
    const id = layerId(receipt.edit.preserveLayer, block, !!original);
    const prior = (original ?? initial)?.layers.find(l => l.id === id);
    if (!prior || !areJsonValuesEqual(prior, after?.layers.find(l => l.id === id)) ||
      !areJsonValuesEqual((original ?? initial)?.timelineEvents.filter(e => e.layerId === id), after?.timelineEvents.filter(e => e.layerId === id))) {
      receipt.status = 'conflict';
      receipt.message = '指定保留的图层或表演已变化。';
    }
  }
  const blocked = receipts.some(r => (r.required || r.kind === 'exception' || r.kind === 'lock') && r.status !== 'candidate-bound');
  return { receipts, currentShotDigest, blocked, project: blocked || areJsonValuesEqual(initial, after) ? project : candidate };
}
