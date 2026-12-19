import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { resolveLayerVisualParts } from '../selectors/visualParts';
import type { ExpressionEvent } from '../models/timeline-event';
import type { Project } from '../models/project';
import { isReservedLayerExpressionAsset } from './LayerService';
import type { CharacterActionEvent } from '../models';
import { deliveryProject } from '../../shared/export-delivery';
import { DirectorIntentLabels, type IntentInput } from '../../shared/director-intent-rehearsal-api';

type Beat = Extract<IntentInput['plan'], { kind: 'wait' }>['beat'];
const waits = [200, 500, 1000, 2000, 3000] as const;
const overlaps = (a: { startMs: number; endMs: number }, b: { startMs: number; endMs: number }) =>
  a.startMs < b.endMs && b.startMs < a.endMs;

export function planDirectorIntentTrials(project: Project, input: IntentInput) {
  const shot = project.shots.find(row => row.id === input.shotId);
  const event = shot?.timelineEvents.find((row): row is CharacterActionEvent => row.type === 'character-action' && row.id === input.eventId);
  const actorLayer = shot?.layers.find(row => row.id === event?.layerId);
  const characterId = actorLayer?.source.kind === 'character' ? actorLayer.source.characterId : undefined;
  const actor = project.characters.find(row => row.id === characterId);
  const line = shot?.dialogues.find(row => row.id === input.dialogueId);
  const clip = shot?.audioClips.find(row => row.id === line?.audioClipId && row.role === 'dialogue' && !row.muted && row.volume > 0);
  const audio = project.assets.find(row => row.kind === 'audio' && row.id === clip?.assetId);
  if (!shot || !event || event.type !== 'character-action' || !actor || !actorLayer || actorLayer.locked || !line || !clip ||
    audio?.kind !== 'audio' || !audio.durationMs || !audio.sha256 ||
    Math.max(line.startMs, clip.startMs) >= Math.min(line.endMs, clip.endMs, clip.startMs + audio.durationMs - clip.offsetMs))
    throw new Error('选择保存了独立录音的对白，以及可编辑角色自己的定时动作。');
  const permitted = (input.borrow ?? []).slice().sort((a, b) => a.startMs - b.startMs);
  if (permitted.some((row, index) => row.endMs > shot.durationMs || (index > 0 && overlaps(row, permitted[index - 1]!))))
    throw new Error('可借用区间必须在本镜头内且互不重叠。');
  function shift(delay: number) {
    if (!delay) return event as CharacterActionEvent;
    if (event?.referencePhase) throw new Error('此动作绑定了参考阶段的来源和时钟。请保留原阶段，或另行在无该绑定的试演动作上调整。');
    const next = { ...event as CharacterActionEvent, startMs: event!.startMs + delay, endMs: event!.endMs + delay };
    // Only the additional occupied destination interval borrows time; no ripple.
    const added = { startMs: event!.endMs, endMs: next.endMs };
    if (!permitted.some(row => row.startMs <= added.startMs && row.endMs >= added.endMs) ||
      shot!.timelineEvents.some(row => row.id !== event!.id && row.layerId === event!.layerId && (overlaps(row, next) || overlaps(row, added))) ||
      shot!.effectCues?.some(cue => (cue.driver.kind === 'event' && cue.driver.id === event!.id) || cue.eventIds.includes(event!.id))) return;
    return next;
  }
  function withBeat(beat: Beat, title: string, next: Project['shots'][number], delay = 0) {
    if (beat.layerId !== event!.layerId || beat.revealMs + delay >= shot!.durationMs ||
      beat.curve.some((row, index) => row.timeMs + delay >= shot!.durationMs ||
        (index > 0 && row.timeMs <= beat.curve[index - 1]!.timeMs)))
      throw new Error('目的、掩饰、露馅与情绪节拍须明确绑定当前表演者和有效、递增的镜头时刻。');
    const expressions = beat.curve.flatMap(row => row.expressionId ? [{ ...row, expressionId: row.expressionId, at: row.timeMs + delay }] : []);
    if (expressions.length) {
      const chosen = next.timelineEvents.find(row => row.id === event!.id && row.type === 'character-action');
      const first = expressions[0]!.at;
      if (!chosen || first < chosen.startMs || expressions.at(-1)!.at >= chosen.endMs ||
          expressions.some(row => row.timeMs <= beat.revealMs || !actor!.expressions?.some(expression => expression.id === row.expressionId)) ||
          next.timelineEvents.some(row => row.type === 'expression' && row.layerId === beat.layerId &&
            row.startMs >= first && row.startMs < chosen.endMs) ||
          next.dialogueAnchors?.some(row => row.target.kind === 'event' && row.target.eventId === chosen.id))
        throw new Error('第二情绪须明确绑定这位演员的已有表情及动作范围，不覆盖已有表情或对白锚点。');
      const visible = (candidate: typeof next, at: number) => {
        const active = evaluateShotAtTime(candidate, at, project).layers.find(row => row.id === beat.layerId);
        if (!active?.visible || active.opacity <= 0) return;
        const parts = resolveLayerVisualParts(project, candidate, active, at, undefined, { omitTemporalEffects: true }).parts
          .filter(row => row.visible !== false && row.opacity !== 0);
        return { id: active.currentExpressionId, paint: parts.map(row => [row.assetId && (
          project.assets.find(asset => asset.id === row.assetId)?.sha256 ?? row.assetId), row.source.kind, row.localRect]) };
      };
      const restore = visible(next, chosen.endMs)?.id;
      const native: ExpressionEvent[] = [];
      for (const row of expressions) {
        const before = visible({ ...next, timelineEvents: [...next.timelineEvents, ...native] }, row.at);
        const cue: ExpressionEvent = { id: crypto.randomUUID(), type: 'expression', layerId: beat.layerId,
          expressionId: row.expressionId, startMs: row.at, endMs: row.at };
        native.push(cue);
        const after = visible({ ...next, timelineEvents: [...next.timelineEvents, ...native] }, row.at);
        if (!before || after?.id !== row.expressionId || JSON.stringify(after.paint) === JSON.stringify(before.paint))
          throw new Error('所选第二情绪在这位演员的正式画面中没有可验证的表情差异；保留原版。');
      }
      // Expression events persist. Restore the original face at the selected
      // action end unless an existing native key already takes over there.
      if (chosen.endMs < shot!.durationMs && !next.timelineEvents.some(row => row.type === 'expression' &&
          row.layerId === beat.layerId && row.startMs === chosen.endMs)) {
        if (!restore) throw new Error('无法核对原表情的恢复点；保留原版。');
        native.push({ id: crypto.randomUUID(), type: 'expression', layerId: beat.layerId,
          expressionId: restore, startMs: chosen.endMs, endMs: chosen.endMs });
      }
      next = { ...next, timelineEvents: [...next.timelineEvents, ...native] };
    }
    const details = `【${title}】${actorLayer!.name} · 目的：${beat.purpose} · 掩饰：${beat.concealment || '无'} · 露馅：${beat.revealMs + delay} ms · 情绪：` +
      beat.curve.map(row => `${row.timeMs + delay} ms ${DirectorIntentLabels[row.mood]} ${Math.round(row.intensity * 100)}%`).join(' / ');
    const previous = next.storyboard?.actionPlan ?? '';
    if (previous.length + details.length + 1 > 4000) throw new Error('分镜动作计划已满，请另存一个试演镜头。');
    return { ...next, storyboard: { phase: 'formal' as const, ...next.storyboard, actionPlan: [previous, details].filter(Boolean).join('\n') } };
  }
  function projectWith(next: Project['shots'][number]): Project {
    return { ...project, shots: project.shots.map(row => row.id === next.id ? next : row) };
  }
  const skipped: number[] = [];
  const trials: { title: string; project: Project; durationMs?: number }[] = [];
  if (input.plan.kind === 'wait') {
    for (const delay of waits) {
      const action = shift(delay);
      if (!action) { skipped.push(delay); continue; }
      try {
        const title = `对视 ${delay / 1000} 秒`;
        const next = { ...shot, timelineEvents: shot.timelineEvents.map(row => row.id === action.id ? action : row) };
        trials.push({ title, durationMs: delay, project: projectWith(withBeat(input.plan.beat, title, next, delay)) });
      } catch { skipped.push(delay); }
    }
    if (!trials.length) throw new Error('所有对视时间均超出允许段或与同一演员已锁定表演重叠；保留原剪辑，扩大允许段或选择另一短段。');
    return { trials, skipped };
  }
  for (const variant of input.plan.variants) {
    const title = DirectorIntentLabels[variant.intent];
    const next = shift(variant.delayMs ?? 0);
    if (!next) throw new Error(`${title}：迟到反应排不进明确可借时区间；没有推挤其他表演。`);
    const replacement = variant.actionId && actor.actions?.find(row => row.id === variant.actionId && !('instanceScope' in row && row.instanceScope));
    if (variant.actionId && !replacement) throw new Error('候选动作必须属于在场角色的共享原生动作。');
    const rewrite = replacement && replacement.id !== next.actionId;
    const action = rewrite ? { ...next, actionId: replacement.id, sourceStartMs: undefined,
      sourceEndMs: undefined, referenceTimeMs: undefined } : next;
    const beforeReveal = [...variant.beat.curve].reverse().find(row => row.timeMs <= variant.beat.revealMs);
    const micro = variant.micro;
    const currentAmplitude = action.amplitudeScale ?? 1;
    const newAmplitude = beforeReveal ? Math.min(5, currentAmplitude * beforeReveal.intensity) : currentAmplitude;
    if (next.referencePhase && (rewrite || currentAmplitude !== newAmplitude))
      throw new Error('所选动作有参考阶段证据。可以记录意图，但更换动作或改变其幅度需先另建试演动作。');
    const social = currentAmplitude === newAmplitude ? action : { ...action, amplitudeScale: newAmplitude };
    let events = shot.timelineEvents.map(row => row.id === action.id ? social : row);
    let layers = shot.layers;
    if (micro?.kind === 'slower' || micro?.kind === 'still') {
      const member = shot.timelineEvents.find(row => row.id === micro.eventId);
      if (member?.type !== 'character-action' || member.id === event.id || member.layerId !== actorLayer.id ||
        shot.effectCues?.some(cue => (cue.driver.kind === 'event' && cue.driver.id === member.id) || cue.eventIds.includes(member.id)))
        throw new Error('只调整该演员独立、未被其他效果引用的微动作；不删除主动作或旁人的反应。');
      const unchanged = micro.kind === 'still' ? member.weight === 0 : (member.playbackRate ?? 1) === micro.playbackRate;
      if (member.referencePhase && !unchanged)
        throw new Error('微动作绑定了参考阶段，不在意图排练中改写其时钟或权重。');
      // Zero animation weight keeps native event identity and its authored range.
      if (!unchanged) events = events.map(row => row.id === member.id && row.type === 'character-action' ?
        { ...row, ...(micro.kind === 'still' ? { weight: 0 } : { playbackRate: micro.playbackRate }) } : row);
    } else if (micro?.kind === 'prop') {
      const prop = shot.layers.find(layer => layer.id === micro.layerId && !layer.locked &&
        layer.id !== shot.backgroundLayerId && layer.source.kind === 'asset');
      const asset = project.assets.find(item => item.id === micro.assetId && item.kind === 'image' && !isReservedLayerExpressionAsset(project, item.id));
      if (!prop || !asset) throw new Error('只替换本镜头可编辑的独立道具，不能换背景或用保留的人脸素材。');
      layers = layers.map(row => row.id === prop.id ? { ...row, source: { kind: 'asset' as const, assetId: asset.id } } : row);
    }
    trials.push({ title, project: projectWith(withBeat(variant.beat, title, { ...shot, timelineEvents: events, layers }, variant.delayMs)) });
  }
  return { trials, skipped };
}

/** The official output projection hides subtitles but preserves line identities (lip sync). */
export function silentIntentPreview(project: Project): Project {
  const silent = deliveryProject(project, { hideSubtitles: true, mutedRoles: ['dialogue', 'bgm', 'sfx'] });
  return { ...silent, compositions: silent.compositions?.map(item => ({ ...item, content: {
    ...item.content, audioClips: item.content.audioClips.map(clip => ({ ...clip, volume: 0 })),
    dialogues: item.content.dialogues.map(line => ({ ...line, subtitleHidden: true })),
  } })) };
}
