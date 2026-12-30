import type { Project } from '../../domain/models/project';
import { assertShotEditable } from '../../domain/models/shotFinal';
import { DialogueService } from '../../domain/services/DialogueService';
import { ShotService } from '../../domain/services/ShotService';
import { editDialogueAnchor } from '../../domain/services/DialogueAnchorService';
import { upsertExpressionEventAtTime } from '../../domain/services/ExpressionEventService';
import { scriptLineVoiceTimingImpact } from '../../domain/scene/scriptLineVoiceRevision';
import { resolveTimelineFrameTime } from '../../domain/timeline/frame-grid';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';

type Retake = Extract<DesktopAutomationRendererRequest['command'], { name: 'episode.retake' }>;

function addReaction(project: Project, shotId: string, dialogueId: string,
  cue: NonNullable<Retake['lines'][number]['listener']>) {
  const shot = project.shots.find(s => s.id === shotId)!;
  const line = shot.dialogues.find(d => d.id === dialogueId)!;
  const layer = shot.layers.find(l => l.id === cue.layerId);
  if (!layer || layer.id === line.speakerLayerId || layer.locked || layer.source.kind !== 'character')
    throw Error('请选择未锁定的听者出场。');
  const { characterId, expressionId } = layer.source;
  const actor = project.characters.find(c => c.id === characterId);
  const start = resolveTimelineFrameTime(line.endMs - cue.beforeEndMs, shot.durationMs);
  const end = resolveTimelineFrameTime(start + cue.holdMs, shot.durationMs);
  const authored = shot.timelineEvents.filter(e => e.type === 'expression' && e.layerId === layer.id);
  if (start < line.startMs || end <= start || end >= shot.durationMs ||
    authored.some(e => e.startMs >= start && e.startMs <= end)) throw Error('反应越界或碰到已有表情，请换时间。');
  const prior = authored.filter(e => e.startMs < start).sort((a, b) => b.startMs - a.startMs)[0];
  const restore = prior?.type === 'expression' ? prior.expressionId : expressionId ?? actor?.defaultExpressionId;
  if (!restore) throw Error('听者没有可还原的表情。');
  let next = project;
  for (const [time, id] of [[start, cue.expressionId], [end, restore]] as const) {
    const eventId = crypto.randomUUID();
    next = upsertExpressionEventAtTime(next, shotId, layer.id, id, time, () => eventId, 'frame');
    next = editDialogueAnchor(next, { shotId, dialogueId, edge: 'end', eventId });
  }
  return next;
}

/** Build the complete revision in memory. The caller owns the single history entry. */
export function retakeEpisode(base: Project, command: Retake, checkAsset: (id: string) => void,
  decoded?: ReadonlyMap<string, number>) {
  let project = base;
  const dialogue = new DialogueService();
  const lines = [];
  const seen = new Set<string>();
  for (const input of command.lines) {
    const { shotId, dialogueId, text, assetId, headPartIds, listener } = input;
    const shot = project.shots.find(s => s.id === shotId);
    const line = shot?.dialogues.find(d => d.id === dialogueId);
    const clip = shot?.audioClips.find(a => a.id === line?.audioClipId);
    if (!shot || !line || !clip || seen.has(dialogueId)) throw Error('需要不同的已配音对白。');
    seen.add(dialogueId);
    const ms = decoded?.get(assetId);
    if (!ms) throw Error('请先解码并试听候选录音。');
    checkAsset(assetId);
    if (line.text === text && clip.assetId === assetId) {
      if (headPartIds && (line.speechHeadPartIds?.length !== headPartIds.length ||
        !headPartIds.every(id => line.speechHeadPartIds?.includes(id))))
        throw Error('录音已复用，但头部绑定已变化，请保留现有手改并核对。');
      if (listener) {
        const start = resolveTimelineFrameTime(line.endMs - listener.beforeEndMs, shot.durationMs);
        const end = resolveTimelineFrameTime(start + listener.holdMs, shot.durationMs);
        const linked = shot.timelineEvents.filter(event => event.layerId === listener.layerId &&
          shot.dialogueAnchors?.some(a => a.dialogueId === dialogueId && a.target.kind === 'event' && a.target.eventId === event.id));
        if (start >= end || !linked.some(e => e.type === 'expression' && e.startMs === start && e.expressionId === listener.expressionId) ||
          !linked.some(e => e.type === 'expression' && e.startMs === end))
          throw Error('录音已复用，但听者反应已变化，请保留现有手改并核对。');
      }
      lines.push({ shotId, dialogueId, assetId, status: 'reused' });
      continue;
    }
    assertShotEditable(project, shotId);
    if (line.text !== input.expectedText || clip.assetId !== input.expectedAssetId)
      throw Error('原对白或录音已经修改，保留手改，请重新预览。');
    if (clip.assetId === assetId || line.startMs !== clip.startMs || line.endMs !== clip.endMs || line.subtitleWindow ||
      clip.syncPointSourceMs !== undefined || clip.missingSoundEvent || clip.muted || line.audioDurationMode === 'manual')
      throw Error('请先核对独立字幕、剪辑或手调声音，保留原有时序。');
    const endMs = line.startMs + ms;
    const extension = Math.max(0, endMs - line.endMs);
    if (extension) {
      if (!input.allowExtend || shot.dialogues.some(d => d.id !== dialogueId && d.endMs > line.endMs))
        throw Error('长录音需要确认延镜或先安排后续对白。');
      const durationMs = shot.durationMs + extension;
      project = new ShotService().setDuration(project, shotId, durationMs);
      project = { ...project, shots: project.shots.map(s => s.id !== shotId ? s : { ...s,
        timelineEvents: s.timelineEvents.map(e => e.type === 'character-action' && e.startMs === 0 && e.endMs === shot.durationMs &&
          s.layers.some(layer => layer.id === e.layerId && !layer.locked)
          ? { ...e, endMs: durationMs } : e),
      }) };
    }
    project = dialogue.update(project, { shotId, dialogueId, text });
    project = dialogue.bindAudio(project, { shotId, dialogueId, assetId, sourceStartMs: 0, sourceEndMs: ms,
      durationPolicy: 'adjust', preserveClipSettings: true });
    if (headPartIds) {
      const actor = project.characters.find(c => c.id === line.characterId);
      if (line.autoSpeechDisabled || actor?.mode !== 'adaptive-parts' || !line.speakerLayerId ||
        !headPartIds.every(id => actor.parts.some(p => p.partId === id))) throw Error('头部选择与当前发言人不符。');
      project = { ...project, shots: project.shots.map(s => s.id !== shotId ? s : { ...s,
        dialogues: s.dialogues.map(d => d.id !== dialogueId ? d : { ...d, speechHeadPartIds: headPartIds }),
      }) };
    }
    if (listener) project = addReaction(project, shotId, dialogueId, listener);
    const after = project.shots.find(s => s.id === shotId)!;
    const updated = after.dialogues.find(d => d.id === dialogueId)!;
    if (updated.endMs !== endMs || updated.startMs !== line.startMs) throw Error('无法保留整句录音。');
    lines.push({ shotId, dialogueId, assetId, previousAssetId: clip.assetId, durationMs: ms, extension,
      tailMs: after.durationMs - endMs, thought: !!line.autoSpeechDisabled, speakerLayerId: line.speakerLayerId,
      headPartIds, listener, changes: scriptLineVoiceTimingImpact(base, project, shotId, dialogueId) });
  }
  let shiftMs = 0;
  const shifted = project.shots.flatMap((shot, i) => {
    const offsetMs = shiftMs;
    shiftMs += shot.durationMs - base.shots[i]!.durationMs;
    return offsetMs ? [{ shotId: shot.id, offsetMs }] : [];
  });
  return { project, receipt: { lines, shifted, durationDeltaMs: shiftMs } };
}
