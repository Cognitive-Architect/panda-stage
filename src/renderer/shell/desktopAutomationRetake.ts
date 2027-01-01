import { isAutomaticSpeechDisabled } from '../../domain/models/speechPerformance';
import type { Project } from '../../domain/models/project';
import { assertShotEditable } from '../../domain/models/shotFinal';
import { DialogueService, type RecordingSteps } from '../../domain/services/DialogueService';
import { ShotService } from '../../domain/services/ShotService';
import { editDialogueAnchor } from '../../domain/services/DialogueAnchorService';
import { upsertExpressionEventAtTime } from '../../domain/services/ExpressionEventService';
import { assertUnchangedVoiceParticleDependencies, describeScriptLineVoiceTarget, scriptLineVoiceTimingImpact } from '../../domain/scene/scriptLineVoiceRevision';
import { occurrenceTakeSource, exclusiveOccurrenceTake, writeOccurrenceTake } from '../../domain/services/EditorialOccurrenceTake';
import { resolveTimelineFrameTime } from '../../domain/timeline/frame-grid';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';

type Retake = Extract<DesktopAutomationRendererRequest['command'], { name: 'episode.retake' }>;
type RetakeLineReceipt = { shotId: string; dialogueId: string; assetId: string; status?: string;
  previousAssetId?: string; durationMs?: number; extension?: number; tailMs?: number; thought?: boolean;
  speakerLayerId?: string | null; headPartIds?: string[]; listener?: Retake['lines'][number]['listener'];
  changes?: ReturnType<typeof scriptLineVoiceTimingImpact>; target?: Retake['lines'][number]['target'];
  editorialPositionMs?: { startMs: number; endMs: number } };
type RetakeResult = { project: Project; receipt: { lines: RetakeLineReceipt[];
  shifted: { shotId: string; offsetMs: number }[]; durationDeltaMs: number } };

function addReaction(project: Project, shotId: string, dialogueId: string,
  cue: NonNullable<Retake['lines'][number]['listener']>) {
  const shot = project.shots.find(s => s.id === shotId)!;
  const line = shot.dialogues.find(d => d.id === dialogueId)!;
  const layer = shot.layers.find(l => l.id === cue.layerId);
  if (!layer || layer.id === line.speakerLayerId || layer.locked || layer.source.kind !== 'character')
    throw Error('请选择未锁定的听者出场。');
  const { characterId, expressionId } = layer.source;
  const actor = project.characters.find(c => c.id === characterId);
  const start = resolveTimelineFrameTime(line.endMs - cue.beforeEndMs, shot.durationMs, project.fps);
  const end = resolveTimelineFrameTime(start + cue.holdMs, shot.durationMs, project.fps);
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
  decoded?: ReadonlyMap<string, number>, steps?: ReadonlyMap<string, RecordingSteps>): RetakeResult {
  let project = base;
  const dialogue = new DialogueService();
  const lines = new Map<string, RetakeLineReceipt>();
  if (new Set(command.lines.map(row => row.dialogueId)).size !== command.lines.length)
    throw Error('需要不同的已配音对白。');
  for (const input of command.lines) {
    const { shotId, dialogueId, text, assetId, headPartIds, listener } = input;
    if (lines.has(dialogueId)) continue;
    if (input.target?.kind === 'occurrence') {
      const target = input.target;
      const view = occurrenceTakeSource(project, shotId, target);
      const localShot = view.span.shot;
      // Every line for this appearance names the same starting Take. Validate
      // them together before forking it, rather than mistaking our own newly
      // assigned candidate identity for a stale request from the caller.
      const group = command.lines.filter(row => row.target?.kind === 'occurrence' &&
        row.target.sequenceId === target.sequenceId && row.target.occurrenceId === target.occurrenceId);
      const localLines = group.map(row => {
        if (row.shotId !== shotId || row.target?.kind !== 'occurrence' || row.target.takeId !== target.takeId)
          throw Error('同次出场换录须使用同一原演法；请重新预览。');
        const local = localShot.dialogues.find(line => line.id === row.dialogueId);
        if (!local || local.startMs < view.sourceMin || local.endMs > view.sourceMax ||
            decoded?.get(row.assetId) !== local.endMs - local.startMs)
          throw Error('单次出场换录需要完整落在本次出场内的等长录音；请先核对剪辑时序。');
        return local;
      });
      // Run the existing retake owner against an isolated native Take once.
      const result = retakeEpisode(view.source, { ...command, lines: group.map(row => ({ ...row, target: undefined })) }, checkAsset, decoded, steps);
      let retainedTarget = target;
      if (result.project !== view.source) {
        const alternate = result.project.shots.find(row => row.id === shotId)!;
        if (alternate.durationMs !== localShot.durationMs || result.receipt.lines.some(receipt => receipt.changes?.some(change =>
          change.disposition !== 'fixed' && [change.before, change.after].some(range =>
            range && (range.startMs < view.sourceMin || range.endMs > view.sourceMax)))))
          throw Error('换录会改变本次出场外的表演或时序；保留原版。');
        assertUnchangedVoiceParticleDependencies(view.source, localShot, alternate);
        const takeId = exclusiveOccurrenceTake(project, view) ?? crypto.randomUUID();
        project = writeOccurrenceTake(project, view, alternate, {
          activeTakeId: view.existing?.activeId ?? crypto.randomUUID(), takeId, name: '出镜 ' + (view.span.index + 1) + ' · 换录',
        });
        // Plans do not persist the randomly assigned candidate Take identity.
        if (command.mode !== 'plan') retainedTarget = { ...target, takeId };
      }
      for (const [index, receipt] of result.receipt.lines.entries()) {
        const local = localLines[index]!;
        lines.set(receipt.dialogueId, { ...receipt, target: retainedTarget, editorialPositionMs: {
          startMs: view.span.startMs + local.startMs - view.span.sourceInMs,
          endMs: view.span.startMs + local.endMs - view.span.sourceInMs,
        } });
      }
      continue;
    }
    const scope = describeScriptLineVoiceTarget(project, shotId);
    if ((scope.occurrences.length > 1 && input.target?.kind !== 'shared') ||
        scope.occurrences.some(row => !row.matchesEditing))
      throw Error('多次出场须明确选择单次出场或全部同一演法；保留原版。');

    const shot = project.shots.find(s => s.id === shotId);
    const line = shot?.dialogues.find(d => d.id === dialogueId);
    const clip = shot?.audioClips.find(a => a.id === line?.audioClipId);
    if (!shot || !line || !clip) throw Error('需要不同的已配音对白。');
    const ms = decoded?.get(assetId);
    if (!ms) throw Error('请先解码并试听候选录音。');
    checkAsset(assetId);
    if (line.text === text && clip.assetId === assetId) {
      if (headPartIds && (line.speechHeadPartIds?.length !== headPartIds.length ||
        !headPartIds.every(id => line.speechHeadPartIds?.includes(id))))
        throw Error('录音已复用，但头部绑定已变化，请保留现有手改并核对。');
      if (listener) {
        const start = resolveTimelineFrameTime(line.endMs - listener.beforeEndMs, shot.durationMs, project.fps);
        const end = resolveTimelineFrameTime(start + listener.holdMs, shot.durationMs, project.fps);
        const linked = shot.timelineEvents.filter(event => event.layerId === listener.layerId &&
          shot.dialogueAnchors?.some(a => a.dialogueId === dialogueId && a.target.kind === 'event' && a.target.eventId === event.id));
        if (start >= end || !linked.some(e => e.type === 'expression' && e.startMs === start && e.expressionId === listener.expressionId) ||
          !linked.some(e => e.type === 'expression' && e.startMs === end))
          throw Error('录音已复用，但听者反应已变化，请保留现有手改并核对。');
      }
      lines.set(dialogueId, { shotId, dialogueId, assetId, status: 'reused' });
      continue;
    }
    assertShotEditable(project, shotId);
    if (line.text !== input.expectedText || clip.assetId !== input.expectedAssetId)
      throw Error('原对白或录音已经修改，保留手改，请重新预览。');
    if (clip.assetId === assetId || line.startMs !== clip.startMs || line.endMs !== clip.endMs || line.subtitleWindow ||
      clip.syncPointSourceMs !== undefined || clip.missingSoundEvent || clip.muted || line.audioDurationMode === 'manual')
      throw Error('请先核对独立字幕、剪辑或手调声音，保留原有时序。');
    const endMs = line.startMs + ms;
    if ((scope.occurrences.length > 1 || input.target?.kind === 'shared') && endMs !== line.endMs)
      throw Error('共享演法换录须保留出场时序；改时请使用完整换录时间方案。');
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
      durationPolicy: 'adjust', preserveClipSettings: true, recordingSteps: steps?.get(assetId) });
    if (headPartIds) {
      const actor = project.characters.find(c => c.id === line.characterId);
      if (isAutomaticSpeechDisabled(line) || actor?.mode !== 'adaptive-parts' || !line.speakerLayerId ||
        !headPartIds.every(id => actor.parts.some(p => p.partId === id))) throw Error('头部选择与当前发言人不符。');
      project = { ...project, shots: project.shots.map(s => s.id !== shotId ? s : { ...s,
        dialogues: s.dialogues.map(d => d.id !== dialogueId ? d : { ...d, speechHeadPartIds: headPartIds }),
      }) };
    }
    if (listener) project = addReaction(project, shotId, dialogueId, listener);
    const after = project.shots.find(s => s.id === shotId)!;
    const updated = after.dialogues.find(d => d.id === dialogueId)!;
    if (updated.endMs !== endMs || updated.startMs !== line.startMs) throw Error('无法保留整句录音。');
    lines.set(dialogueId, { shotId, dialogueId, assetId, previousAssetId: clip.assetId, durationMs: ms, extension,
      tailMs: after.durationMs - endMs, thought: line.voiceContext === 'thought' || !!line.autoSpeechDisabled, speakerLayerId: line.speakerLayerId,
      headPartIds, listener, changes: scriptLineVoiceTimingImpact(base, project, shotId, dialogueId) });
  }
  let shiftMs = 0;
  const shifted = project.shots.flatMap((shot, i) => {
    const offsetMs = shiftMs;
    shiftMs += shot.durationMs - base.shots[i]!.durationMs;
    return offsetMs ? [{ shotId: shot.id, offsetMs }] : [];
  });
  return { project, receipt: { lines: command.lines.map(input => lines.get(input.dialogueId)!), shifted, durationDeltaMs: shiftMs } };
}
