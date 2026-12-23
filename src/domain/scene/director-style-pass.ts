import { resolveScopedDirectorPreferences } from './director-preferences';
import { DirectorStyleSchema, type DirectorStyle, type ScriptDirection } from '../models/directorStyle';
import { ProjectSchema, type Project } from '../models/project';
import type { Shot } from '../models/shot';
import { resolveDialogueSpeakerLayer } from '../selectors/dialogue-speaker';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { prepareShotCamera, resolveLayerCameraTransform } from '../shot-camera';
import { exportFrameIndexAtOrAfter, frameTimeMs, lastValidFrameTime, resolveTimelineFrameTime } from '../timeline/frame-grid';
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

function continuityCast(project: Project, shot: Shot, timeMs: number) {
  const cast = new Map<string, { name: string; x: number; flipX: boolean; visible: boolean }>();
  const repeated = new Set<string>();
  const frames = new Map(evaluateShotAtTime(shot, timeMs, project).layers.map(layer => [layer.id, layer]));
  const camera = prepareShotCamera(project, shot, 'static')(timeMs);
  for (const layer of shot.layers) {
    if (layer.source.kind !== 'character') continue;
    const { characterId } = layer.source;
    const frame = frames.get(layer.id);
    if (!frame || repeated.has(characterId)) continue;
    if (cast.has(characterId)) { cast.delete(characterId); repeated.add(characterId); continue; }
    const matrix = frame.parentSpace;
    const x = matrix ? matrix.a * frame.x + matrix.c * frame.y + matrix.tx : frame.x;
    const y = matrix ? matrix.b * frame.x + matrix.d * frame.y + matrix.ty : frame.y;
    const cameraTransform = resolveLayerCameraTransform(frame, camera, project.width, project.height);
    const angle = (cameraTransform?.rotation ?? 0) * Math.PI / 180;
    const dx = (x - (cameraTransform?.offsetX ?? 0)) * (cameraTransform?.scaleX ?? 1);
    const dy = (y - (cameraTransform?.offsetY ?? 0)) * (cameraTransform?.scaleY ?? 1);
    const screenX = (cameraTransform?.x ?? 0) + Math.cos(angle) * dx - Math.sin(angle) * dy;
    const screenY = (cameraTransform?.y ?? 0) + Math.sin(angle) * dx + Math.cos(angle) * dy;
    cast.set(characterId, { name: layer.name, x: screenX, flipX: frame.flipX,
      visible: !!cameraTransform && frame.visible && frame.opacity > 0 &&
        screenX >= 0 && screenX <= project.width && screenY >= 0 && screenY <= project.height });
  }
  return cast;
}

export interface DirectorGeneratedReaction {
  shotId: string; layerId: string; dialogueId: string; ordinal: number;
  eventId: string; startMs: number; endMs: number; label: string; phase: 'reaction' | 'recover'; roleKey?: string;
}

export function applyDirectorStylePass(
  project: Project, createdIds: readonly string[], rawScript: string, direction: ScriptDirection,
  baseStyle: DirectorStyle, dialogues: readonly PlannedScriptDialogueRow[], createId: () => string,
  blocksByShotId?: ReadonlyMap<string, number>,
): { project: Project; reactions: DirectorGeneratedReaction[] } {
  const created = new Set(createdIds);
  const reactions: DirectorGeneratedReaction[] = [];
  const intent = direction.intent;
  const retain = new Set(intent?.preserve ?? []);
  const simplify = new Set(intent?.simplify ?? []);
  const rhythmScale = intent?.rhythm === 'snappy' ? 0.75 : intent?.rhythm === 'patient' ? 1.3 : 1;
  const moodScale = intent?.mood === 'comic' ? 1.35 : intent?.mood === 'restrained' ? 0.75 : intent?.mood === 'tense' ? 1.12 : 1;
  const beats = new Map((direction.beats ?? []).map(row => [row.ordinal, row]));
  const exchanges = new Map((intent?.exchanges ?? []).map(row => [row.ordinal, row]));
  const addressed = new Set<number>();
  let priorCast: ReturnType<typeof continuityCast> = new Map();
  const edited = project.shots.map((shot): Shot => {
    if (!created.has(shot.id)) return shot;
    const choices = direction.cameraChoices;
    const block = blocksByShotId?.get(shot.id);
    const resolved = block === undefined ? undefined : resolveScopedDirectorPreferences(project, direction, block, baseStyle,
      id => resolveDirectorStyle(project, id));
    const style = resolved?.style ?? baseStyle;
    const one = choices?.current?.block === block ? choices?.current : undefined;
    const shotChoice = choices?.shots?.find(row => row.block === block);
    const cameraMode = resolved?.receipt.mode ?? one?.mode ?? shotChoice?.mode ?? choices?.episode ?? 'style';
    const cameraSource = resolved?.receipt.source.camera ?? (one ? 'current' as const : shotChoice ? 'shot' as const : choices?.episode ? 'episode' as const : 'style' as const);
    const available = dialogues.filter(line => line.shotId === shot.id && line.dialogueId && line.startMs !== null && line.endMs !== null);
    const belongs = available.filter(line => (!intent?.blocks || intent.blocks.includes(line.blockIndex)) &&
      (!intent?.ordinals || intent.ordinals.includes(line.ordinal)));
    if (intent && (intent.blocks || intent.ordinals) && !belongs.length) {
      priorCast = continuityCast(project, shot, lastValidFrameTime(shot.durationMs - 1, project.fps));
      return choices || resolved ? { ...shot, direction: { ...(shot.direction ?? { style, sourceKey: sourceKey(rawScript) }),
        cameraDecision: { mode: cameraMode, source: cameraSource, generated: false }, ...(resolved && { preferenceReceipt: resolved.receipt }) } } : shot;
    }
    const cast = shot.layers.filter(layer => layer.source.kind === 'character');
    const explicitExchange = belongs.some(line => exchanges.has(line.ordinal));
    const roleByLayer = new Map(cast.flatMap(actor => {
      if (actor.source.kind !== 'character') return [];
      const character = project.characters.find(row => row.id === (actor.source.kind === 'character' ? actor.source.characterId : null));
      const role = intent?.roles?.find(row => [actor.id, character?.id, character?.name, actor.name].some(name =>
        name?.normalize('NFKC').toLocaleLowerCase() === row.actor.normalize('NFKC').toLocaleLowerCase()));
      return role ? [[actor.id, role] as const] : [];
    }));
    const midpoint = cast.length ? cast.reduce((sum, layer) => sum + layer.x, 0) / cast.length : project.width / 2;
    const castIds = new Set(cast.map(layer => layer.id));
    const directsRole = (layerId: string) => (!intent?.roles?.length || roleByLayer.has(layerId)) &&
      roleByLayer.get(layerId)?.mode !== 'retain';
    const nextLayers = shot.layers.map(layer => !explicitExchange && castIds.has(layer.id) && !layer.parentLayerId && directsRole(layer.id) &&
      !retain.has('blocking') && !intent?.ordinals ? {
      ...layer, x: clamp(midpoint + (layer.x - midpoint) * style.spacing, 0, project.width),
    } : layer);
    const existingEvents: Shot['timelineEvents'] = shot.timelineEvents.map(event => {
      if (explicitExchange || !castIds.has(event.layerId) || intent?.ordinals && !belongs.some(line =>
        event.startMs < line.endMs! && event.endMs > line.startMs!)) return event;
      const role = roleByLayer.get(event.layerId);
      if (!directsRole(event.layerId)) return event;
      const strength = role?.mode === 'lean' ? role.amount ?? 0.38 :
        (role?.amount ?? 1) * style.intensity * moodScale;
      if (!retain.has('blocking') && role?.mode === 'lean' && event.type === 'move') return { ...event,
        to: { x: event.from.x + (event.to.x - event.from.x) * Math.min(strength, 0.65),
          y: event.from.y + (event.to.y - event.from.y) * Math.min(strength, 0.65) } };
      if (event.type === 'shake') return { ...event, amplitudeX: event.amplitudeX * strength, amplitudeY: event.amplitudeY * strength };
      if (event.type === 'scale') return { ...event, to: { x: Math.max(0.05, event.from.x + (event.to.x - event.from.x) * strength),
        y: Math.max(0.05, event.from.y + (event.to.y - event.from.y) * strength) } };
      if (event.type === 'character-action') {
        const actor = shot.layers.find(layer => layer.id === event.layerId)?.source;
        const action = actor?.kind === 'character' && project.characters.find(row => row.id === actor.characterId)?.actions?.find(row => row.id === event.actionId);
        if (action && 'kind' in action) return { ...event, amplitudeScale: clamp((event.amplitudeScale ?? 1) * strength, 0, 5) };
      }
      return event;
    });
    const directionSources = [];
    const exchangeWarnings: string[] = [];
    const exactActor = (reference: string) => {
      const normalized = reference.normalize('NFKC').toLocaleLowerCase();
      const id = cast.find(layer => layer.id === reference);
      if (id) return id;
      const matching = cast.filter(layer => layer.source.kind === 'character' &&
        [layer.name, project.characters.find(row => row.id === (layer.source.kind === 'character' && layer.source.characterId))?.name]
          .some(name => name?.normalize('NFKC').toLocaleLowerCase() === normalized));
      if (matching.length !== 1) throw new Error(`群戏演员“${reference}”未唯一定位；请使用实际图层身份。`);
      return matching[0]!;
    };
    // Resolve every protected line window before emitting any pulse. An
    // earlier reaction may be delayed into a later line's deliberate stillness.
    const stillWindows = explicitExchange ? belongs.flatMap(line =>
      (exchanges.get(line.ordinal)?.still ?? []).map(reference => ({
        layerId: exactActor(reference).id, startMs: line.startMs!, endMs: line.endMs!,
      }))) : [];
    for (const line of belongs) {
      const spoken = shot.dialogues.find(row => row.id === line.dialogueId);
      const exchange = exchanges.get(line.ordinal);
      if (explicitExchange) {
        if (!exchange) continue;
        addressed.add(line.ordinal);
        const speaker = spoken && resolveDialogueSpeakerLayer(shot, spoken);
        if (!speaker || line.speakerType === 'narrator') throw new Error(`第 ${line.ordinal} 句没有明确在场的说话实例。`);
        const chosen = [{ ...exchange.listener, layer: exactActor(exchange.listener.actor), roleKey: 'listener' },
          ...(exchange.observers ?? []).map((row, index) => ({ ...row, layer: exactActor(row.actor), roleKey: `observer-${index + 1}` }))];
        const still = (exchange.still ?? []).map(exactActor);
        const identities = [speaker.id, ...chosen.map(row => row.layer.id), ...still.map(layer => layer.id)];
        if (new Set(identities).size !== identities.length) throw new Error(`第 ${line.ordinal} 句的群戏角色重复；请区分说话人、反应和保持不动的实例。`);
        for (const { layer, delayMs, amount, roleKey } of chosen) {
          const isListener = roleKey === 'listener';
          const intended = line.endMs! + (delayMs ?? (isListener ? style.reactionMs : style.reactionMs + 120));
          const t = frameTimeMs(exportFrameIndexAtOrAfter(intended, project.fps), project.fps);
          const endMs = t + 160, recoverEnd = endMs + 100;
          if (layer.locked || roleByLayer.get(layer.id)?.mode === 'retain' || !layer.visible ||
              intended >= shot.durationMs || recoverEnd > shot.durationMs ||
              stillWindows.some(window => window.layerId === layer.id && window.startMs < recoverEnd && window.endMs > t) ||
              existingEvents.some(event => event.layerId === layer.id && event.startMs < recoverEnd && event.endMs > t) ||
              shot.timelineEvents.some(event => event.layerId === layer.id && event.type === 'scale') ||
              layer.shotMotion?.tracks.some(track => track.property.startsWith('transform.scale') && track.keys.length)) {
            if (exchangeWarnings.length < 12) exchangeWarnings.push(`第 ${line.ordinal} 句保留“${layer.name}”原表演：该时段不可安全放入反应。`);
            continue;
          }
          const multiplier = 1 + (amount ?? (isListener ? 0.7 : 0.32)) * style.intensity * 0.09;
          const from = { x: layer.scaleX, y: layer.scaleY }, to = { x: from.x * multiplier, y: from.y * multiplier };
          for (const [phase, start, end, src, dest] of [
            ['reaction', t, endMs, from, to], ['recover', endMs, recoverEnd, to, from],
          ] as const) {
            const eventId = createId();
            existingEvents.push({ id: eventId, layerId: layer.id, type: 'scale', startMs: start, endMs: end,
              from: src, to: dest, easing: 'ease-in-out' });
            reactions.push({ shotId: shot.id, layerId: layer.id, dialogueId: line.dialogueId!, ordinal: line.ordinal,
              eventId, startMs: start, endMs: end, phase, roleKey, label: `${isListener ? '指定听者' : '指定旁观者'} · ${phase === 'reaction' ? '反应' : '归位'}` });
          }
        }
        continue;
      }
      const speaker = spoken?.speakerLayerId ?? cast.find(actor => actor.source.kind === 'character' && actor.source.characterId === line.characterId)?.id;
      const partners = cast.filter(actor => actor.id !== speaker && roleByLayer.get(actor.id)?.mode !== 'retain');
      const listener = partners.find(actor => roleByLayer.get(actor.id)?.mode === 'accent') ??
        partners.find(actor => roleByLayer.has(actor.id)) ?? (intent?.roles?.length ? undefined : partners[0]);
      const role = listener && roleByLayer.get(listener.id);
      if (simplify.has('extra-reactions') && role?.mode !== 'accent') continue;
      const beat = beats.get(line.ordinal);
      if (!speaker || !listener || line.speakerType === 'narrator') continue;
      const shift = Math.max(0, style.reactionMs * rhythmScale + (role?.mode === 'accent' ? -35 : 0) + (beat?.kind === 'pause' ? beat.pauseMs ?? 250
        : beat?.kind === 'conflict' ? -85 : beat?.kind === 'turn' ? -44 : beat?.kind === 'emotion' ? 55 : 0));
      const beatGain = beat?.importance ?? (beat?.kind === 'punchline' ? 1.45 : beat?.kind === 'conflict'
        ? 1.58 : beat?.kind === 'turn' ? 1.24 : beat?.kind === 'emotion' ? 1.12 : 1);
      const t = resolveTimelineFrameTime(line.endMs! + shift, shot.durationMs, project.fps);
      const endMs = Math.min(shot.durationMs, t + Math.max(82, Math.round(220 / style.pace * rhythmScale)));
      const multiplier = 1 + (role?.mode === 'lean' ? Math.min(role.amount ?? 0.38, 0.65)
        : style.intensity * (role?.amount ?? 1) * moodScale) * beatGain * 0.09;
      if (t >= endMs || existingEvents.some(event => event.layerId === listener.id && event.type === 'scale' && event.startMs < endMs && event.endMs > t))
        continue;
      const reactionId = createId();
      existingEvents.push({ id: reactionId, layerId: listener.id, type: 'scale', startMs: t, endMs,
        from: { x: listener.scaleX, y: listener.scaleY }, to: { x: listener.scaleX * multiplier, y: listener.scaleY * multiplier }, easing: 'ease-in-out' });
      // A bounded reaction must recover before the next line instead of
      // leaving the actor permanently enlarged.
      const recoverId = createId();
      const recoverEnd = Math.min(shot.durationMs, endMs + (simplify.has('reaction-tail') ? 55 : 110));
      if (recoverEnd > endMs) existingEvents.push({ id: recoverId, layerId: listener.id, type: 'scale', startMs: endMs, endMs: recoverEnd,
        from: { x: listener.scaleX * multiplier, y: listener.scaleY * multiplier }, to: { x: listener.scaleX, y: listener.scaleY }, easing: 'ease-in-out' });
      reactions.push({ shotId: shot.id, layerId: listener.id, dialogueId: line.dialogueId!, ordinal: line.ordinal,
        eventId: reactionId, startMs: t, endMs, phase: 'reaction', label: `${style.name} · 听者反应` });
      if (recoverEnd > endMs) reactions.push({ shotId: shot.id, layerId: listener.id, dialogueId: line.dialogueId!, ordinal: line.ordinal,
        eventId: recoverId, startMs: endMs, endMs: recoverEnd, phase: 'recover', label: `${style.name} · 听者归位` });
      directionSources.push({ timeMs: t, speaker, listener: listener.id, kind: beat?.kind });
    }
    const durationMs = explicitExchange ? shot.durationMs : Math.max(shot.durationMs,
      Math.max(0, ...belongs.map(line => line.endMs ?? 0), ...existingEvents.map(event => event.endMs)) + style.tailMs);
    let camera = shot.camera;
    if (cameraMode === 'style' && !retain.has('camera') && !camera?.keys.length && directionSources.length) {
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
    const evaluatedShot = { ...shot, durationMs, layers: nextLayers, timelineEvents: existingEvents, ...(camera ? { camera } : {}) };
    const currentCast = continuityCast(project, evaluatedShot, 0);
    const common = [...currentCast.keys()].filter(id => priorCast.has(id));
    const present = common.filter(id => priorCast.get(id)!.visible && currentCast.get(id)!.visible);
    const continuityWarnings: string[] = [];
    for (let i = 0; i < present.length; i++) for (let j = i + 1; j < present.length; j++) {
      const a = present[i]!, b = present[j]!;
      if (Math.sign(priorCast.get(a)!.x - priorCast.get(b)!.x) !== Math.sign(currentCast.get(a)!.x - currentCast.get(b)!.x))
        if (!continuityWarnings.length) continuityWarnings.push('相邻镜头的同组演员左右次序翻转，请检查视线与出入画方向。');
    }
    const turned = present.filter(id => priorCast.get(id)!.flipX !== currentCast.get(id)!.flipX)
      .map(id => currentCast.get(id)!.name);
    if (turned.length) continuityWarnings.push(`相邻镜头中${turned.join('、')}朝向改变，请检查视线与出入画衔接。`);
    const crossed = common.filter(id => priorCast.get(id)!.visible !== currentCast.get(id)!.visible)
      .map(id => currentCast.get(id)!.name);
    if (crossed.length) continuityWarnings.push(`相邻镜头中${crossed.join('、')}的在画状态改变，请检查出入画衔接。`);
    priorCast = continuityCast(project, evaluatedShot, lastValidFrameTime(durationMs - 1, project.fps));
    return { ...evaluatedShot,
      direction: { style, sourceKey: sourceKey(rawScript), ...(intent ? { intent } : {}),
        ...(choices || resolved ? { cameraDecision: { mode: cameraMode, source: cameraSource, generated: camera !== shot.camera } } : {}),
        ...(resolved && { preferenceReceipt: resolved.receipt }),
        beats: direction.beats?.filter(beat => belongs.some(line => line.ordinal === beat.ordinal)),
        continuityWarnings: exchangeWarnings.length || continuityWarnings.length
          ? [...exchangeWarnings, ...continuityWarnings].slice(0, 16) : undefined } };
  });
  if ([...exchanges.keys()].some(ordinal => !addressed.has(ordinal))) throw new Error('群戏指定了未选中或未排轴的对白；请核对对白编号。');
  return { project: ProjectSchema.parse({ ...project, shots: edited }), reactions };
}
