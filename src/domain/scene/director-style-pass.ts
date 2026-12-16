import { DirectorStyleSchema, type DirectorStyle, type ScriptDirection } from '../models/directorStyle';
import { ProjectSchema, type Project } from '../models/project';
import type { Shot } from '../models/shot';
import { frameTimeMs, resolveTimelineFrameTime } from '../timeline/frame-grid';
import type { PlannedScriptDialogueRow } from './scriptPerformancePlanner';

export const BUILTIN_DIRECTOR_STYLES: readonly DirectorStyle[] = [
  { id: 'absurd', name: '沙雕', pace: 1.1, spacing: 1.04, cameraZoom: 1.48, reactionMs: 125, intensity: 1.8, tailMs: 320, composition: 'reaction' },
  { id: 'exaggerated', name: '夸张', pace: 0.94, spacing: 1.25, cameraZoom: 1.7, reactionMs: 40, intensity: 2.2, tailMs: 420, composition: 'offset' },
  { id: 'restrained', name: '克制', pace: 0.92, spacing: 0.94, cameraZoom: 1.14, reactionMs: 230, intensity: 0.45, tailMs: 520, composition: 'wide' },
  { id: 'tense', name: '紧张', pace: 0.84, spacing: 0.78, cameraZoom: 1.57, reactionMs: 95, intensity: 0.85, tailMs: 700, composition: 'speaker' },
  { id: 'quick', name: '快速叙事', pace: 1.32, spacing: 1, cameraZoom: 1.26, reactionMs: 0, intensity: 1.15, tailMs: 110, composition: 'speaker' },
];

export function resolveDirectorStyle(project: Project, id: string): DirectorStyle {
  const style = BUILTIN_DIRECTOR_STYLES.find(row => row.id === id) ?? project.directorStyles?.find(row => row.id === id);
  if (!style) throw new Error('未找到指定的导演规则。');
  return style;
}

export function saveDirectorStyle(project: Project, value: DirectorStyle): Project {
  const style = DirectorStyleSchema.parse(value);
  if (BUILTIN_DIRECTOR_STYLES.some(row => row.id === style.id)) throw new Error('内置规则请另存，不直接覆盖。');
  const rows = project.directorStyles ?? [];
  return ProjectSchema.parse({ ...project, directorStyles: [...rows.filter(row => row.id !== style.id), style] });
}

function sourceKey(raw: string) {
  let state = 2166136261;
  for (const value of raw) state = Math.imul(state ^ value.charCodeAt(0), 16777619);
  return `script-${(state >>> 0).toString(16)}`;
}
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

export interface DirectorGeneratedReaction {
  shotId: string; layerId: string; dialogueId: string; ordinal: number;
  eventId: string; startMs: number; endMs: number; label: string; phase: 'reaction' | 'recover';
}

export function applyDirectorStylePass(
  project: Project, createdIds: readonly string[], rawScript: string, direction: ScriptDirection,
  style: DirectorStyle, dialogues: readonly PlannedScriptDialogueRow[], createId: () => string,
): { project: Project; reactions: DirectorGeneratedReaction[] } {
  const created = new Set(createdIds);
  const reactions: DirectorGeneratedReaction[] = [];
  const beats = new Map((direction.beats ?? []).map(row => [row.ordinal, row]));
  let priorCast = new Map<string, number>();
  const edited = project.shots.map((shot): Shot => {
    if (!created.has(shot.id)) return shot;
    const cast = shot.layers.filter(layer => layer.source.kind === 'character');
    const midpoint = cast.length ? cast.reduce((sum, layer) => sum + layer.x, 0) / cast.length : project.width / 2;
    const castIds = new Set(cast.map(layer => layer.id));
    const nextLayers = shot.layers.map(layer => castIds.has(layer.id) && !layer.parentLayerId ? {
      ...layer, x: clamp(midpoint + (layer.x - midpoint) * style.spacing, 0, project.width),
    } : layer);
    const currentCast = new Map(nextLayers.flatMap(layer => layer.source.kind === 'character'
      ? [[layer.source.characterId, layer.x] as const] : []));
    const common = [...currentCast.keys()].filter(id => priorCast.has(id));
    const continuityWarnings: string[] = [];
    for (let i = 0; i < common.length; i++) for (let j = i + 1; j < common.length; j++) {
      const a = common[i]!, b = common[j]!;
      if (Math.sign(priorCast.get(a)! - priorCast.get(b)!) !== Math.sign(currentCast.get(a)! - currentCast.get(b)!))
        if (!continuityWarnings.length) continuityWarnings.push('相邻镜头的同组演员左右次序翻转，请检查视线与出入画方向。');
    }
    priorCast = currentCast;
    const belongs = dialogues.filter(line => line.shotId === shot.id && line.dialogueId && line.startMs !== null && line.endMs !== null);
    const existingEvents: Shot['timelineEvents'] = shot.timelineEvents.map(event => {
      if (!castIds.has(event.layerId)) return event;
      if (event.type === 'shake') return { ...event, amplitudeX: event.amplitudeX * style.intensity, amplitudeY: event.amplitudeY * style.intensity };
      if (event.type === 'scale') return { ...event, to: { x: Math.max(0.05, event.from.x + (event.to.x - event.from.x) * style.intensity),
        y: Math.max(0.05, event.from.y + (event.to.y - event.from.y) * style.intensity) } };
      if (event.type === 'character-action') {
        const actor = shot.layers.find(layer => layer.id === event.layerId)?.source;
        const action = actor?.kind === 'character' && project.characters.find(row => row.id === actor.characterId)?.actions?.find(row => row.id === event.actionId);
        if (action && 'kind' in action) return { ...event, amplitudeScale: clamp((event.amplitudeScale ?? 1) * style.intensity, 0, 5) };
      }
      return event;
    });
    const directionSources = [];
    for (const line of belongs) {
      const spoken = shot.dialogues.find(row => row.id === line.dialogueId);
      const speaker = spoken?.speakerLayerId ?? cast.find(actor => actor.source.kind === 'character' && actor.source.characterId === line.characterId)?.id;
      const listener = cast.find(actor => actor.id !== speaker);
      const beat = beats.get(line.ordinal);
      if (!speaker || !listener || line.speakerType === 'narrator') continue;
      const shift = Math.max(0, style.reactionMs + (beat?.kind === 'pause' ? beat.pauseMs ?? 250
        : beat?.kind === 'conflict' ? -85 : beat?.kind === 'turn' ? -44 : beat?.kind === 'emotion' ? 55 : 0));
      const beatGain = beat?.importance ?? (beat?.kind === 'punchline' ? 1.45 : beat?.kind === 'conflict'
        ? 1.58 : beat?.kind === 'turn' ? 1.24 : beat?.kind === 'emotion' ? 1.12 : 1);
      const t = resolveTimelineFrameTime(line.endMs! + shift, shot.durationMs, project.fps);
      const endMs = Math.min(shot.durationMs, t + Math.max(82, Math.round(220 / style.pace)));
      const multiplier = 1 + style.intensity * beatGain * 0.09;
      if (t >= endMs || existingEvents.some(event => event.layerId === listener.id && event.type === 'scale' && event.startMs < endMs && event.endMs > t))
        continue;
      const reactionId = createId();
      existingEvents.push({ id: reactionId, layerId: listener.id, type: 'scale', startMs: t, endMs,
        from: { x: listener.scaleX, y: listener.scaleY }, to: { x: listener.scaleX * multiplier, y: listener.scaleY * multiplier }, easing: 'ease-in-out' });
      // A bounded reaction must recover before the next line instead of
      // leaving the actor permanently enlarged.
      const recoverId = createId();
      const recoverEnd = Math.min(shot.durationMs, endMs + 110);
      if (recoverEnd > endMs) existingEvents.push({ id: recoverId, layerId: listener.id, type: 'scale', startMs: endMs, endMs: recoverEnd,
        from: { x: listener.scaleX * multiplier, y: listener.scaleY * multiplier }, to: { x: listener.scaleX, y: listener.scaleY }, easing: 'ease-in-out' });
      reactions.push({ shotId: shot.id, layerId: listener.id, dialogueId: line.dialogueId!, ordinal: line.ordinal,
        eventId: reactionId, startMs: t, endMs, phase: 'reaction', label: `${style.name} · 听者反应` });
      if (recoverEnd > endMs) reactions.push({ shotId: shot.id, layerId: listener.id, dialogueId: line.dialogueId!, ordinal: line.ordinal,
        eventId: recoverId, startMs: endMs, endMs: recoverEnd, phase: 'recover', label: `${style.name} · 听者归位` });
      directionSources.push({ timeMs: t, speaker, listener: listener.id, kind: beat?.kind });
    }
    const durationMs = Math.max(shot.durationMs,
      Math.max(0, ...belongs.map(line => line.endMs ?? 0), ...existingEvents.map(event => event.endMs)) + style.tailMs);
    let camera = shot.camera;
    if (!camera?.keys.length && directionSources.length) {
      const centerX = project.width / 2, centerY = project.height / 2;
      const keys = new Map<number, { timeMs: number; centerX: number; centerY: number; zoom: number; rotationDeg: number }>();
      keys.set(0, { timeMs: 0, centerX, centerY, zoom: 1, rotationDeg: 0 });
      for (const [index, item] of directionSources.entries()) {
        const focus = nextLayers.find(layer => layer.id === (style.composition === 'reaction' || item.kind === 'turn' || item.kind === 'punchline' ? item.listener : item.speaker));
        const timeMs = item.timeMs;
        const worldX = style.composition === 'wide' ? centerX : focus?.x ?? centerX;
        const worldY = style.composition === 'wide' ? centerY : focus?.y ?? centerY;
        keys.set(timeMs, { timeMs, centerX: clamp(worldX + (style.composition === 'offset' ? (index % 2 ? -35 : 35) : 0), 0, project.width),
          centerY: clamp(worldY, 0, project.height), zoom: Math.min(2.5, style.cameraZoom * (item.kind === 'conflict' ? 1.08 : 1)), rotationDeg: style.composition === 'offset' ? (index % 2 ? -2.5 : 2.5) : 0 });
      }
      const endMs = resolveTimelineFrameTime(Math.max(1, durationMs - frameTimeMs(1, project.fps)), durationMs, project.fps);
      if (!keys.has(endMs)) keys.set(endMs, { timeMs: endMs, centerX, centerY, zoom: 1, rotationDeg: 0 });
      camera = { mode: 'manual', keys: [...keys.values()].sort((a, b) => a.timeMs - b.timeMs)
        .map(key => ({ ...key, interpolationToNext: 'ease-in-out' as const })) };
    }
    return { ...shot, durationMs, layers: nextLayers, timelineEvents: existingEvents, ...(camera ? { camera } : {}),
      direction: { style, sourceKey: sourceKey(rawScript), beats: direction.beats?.filter(beat => belongs.some(line => line.ordinal === beat.ordinal)),
        continuityWarnings: continuityWarnings.length ? continuityWarnings : undefined } };
  });
  return { project: ProjectSchema.parse({ ...project, shots: edited }), reactions };
}
