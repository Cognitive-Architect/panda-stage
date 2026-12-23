import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import type { Project } from '../models/project';
import type { Shot } from '../models/shot';
import { readShotTake } from '../services/RehearsalChanges';
import type { ScriptPerformancePlan } from './scriptPerformancePlanner';

export function directorPreviewProject(project: Project, shotId: string, variant: 'primary' | 'alternate'): Project | null {
  if (variant === 'primary') return project;
  const set = project.shotTakes?.find(row => row.shotId === shotId);
  const take = set?.takes.find(row => row.id !== set.activeId);
  if (!take) return null;
  return { ...project, shots: project.shots.map(shot => shot.id === shotId ? readShotTake(shot, take.overrides) : shot) };
}

function summarizeCandidate(shot: Shot, project: Project, style: string, samples: readonly number[]) {
  const targets = new Set(shot.layers.filter(layer => layer.source.kind === 'character').map(layer => layer.id));
  const timeline = shot.timelineEvents.filter(row => targets.has(row.layerId)).slice(0, 96).map(row =>
    ({ id: row.id, layerId: row.layerId, type: row.type, startMs: row.startMs, endMs: row.endMs }));
  const times = samples.length ? samples : [0, ...timeline.slice(0, 5).map(row => Math.round((row.startMs + row.endMs) / 2))];
  const measured = [...new Set(times)].filter(ms => ms >= 0 && ms < shot.durationMs).map(ms => {
    const frame = evaluateShotAtTime(shot, ms, project);
    return { timeMs: frame.timeMs, actors: frame.layers.filter(layer => targets.has(layer.id)).slice(0, 16)
      .map(layer => ({ layerId: layer.id, x: layer.x, y: layer.y, scaleX: layer.scaleX, scaleY: layer.scaleY, rotationDeg: layer.rotationDeg,
        visible: layer.visible })) };
  });
  return { style, durationMs: shot.durationMs, timeline, poses: measured,
    ...(shot.direction?.cameraDecision ? { cameraDecision: shot.direction.cameraDecision } : {}),
    ...(shot.direction?.preferenceReceipt && { preferenceReceipt: shot.direction.preferenceReceipt, effectiveStyle: shot.direction.style }), cameraKeys: shot.camera?.keys.slice(0, 48) ?? [],
    audio: shot.audioClips.slice(0, 96).map(clip => ({ assetId: clip.assetId, startMs: clip.startMs, endMs: clip.endMs, sourceOffsetMs: clip.offsetMs })),
    dialogue: shot.dialogues.slice(0, 96).map(line => ({ id: line.id, layerId: line.speakerLayerId, startMs: line.startMs,
      endMs: line.endMs, voiced: !!line.audioClipId })) };
}

export function summarizeDirectorIntent(plan: ScriptPerformancePlan, shotIds: readonly string[], samples: readonly number[] = []) {
  const project = plan.candidateProject, intent = plan.direction?.intent;
  if (!project || (!intent && !plan.direction?.cameraChoices && !plan.candidateProject?.shots.some(shot => shotIds.includes(shot.id) && shot.direction?.preferenceReceipt))) return undefined;
  const warnings: { reason: string; correction: string }[] = [];
  const matchingActors = new Set<string>();
  const affectedActors = new Set(plan.directorAffectedActorIds);
  const normalize = (value: string) => value.normalize('NFKC').toLocaleLowerCase();
  const shots = shotIds.slice(0, 16).flatMap(shotId => {
    const shot = project.shots.find(row => row.id === shotId);
    if (!shot) return [];
    const actors = shot.layers.flatMap(layer => {
      if (layer.source.kind !== 'character') return [];
      const { characterId } = layer.source;
      const name = project.characters.find(row => row.id === characterId)?.name ?? layer.name;
      const role = intent?.roles?.find(row => [layer.id, layer.name, characterId, name].some(value => normalize(row.actor) === normalize(value)));
      if (role) matchingActors.add(role.actor);
      const mode = role?.mode === 'retain' ? 'retain'
        : affectedActors.has(layer.id) ? role?.mode ?? 'directed' : 'unchanged';
      return [{ layerId: layer.id, characterId, name, mode }];
    });
    if (shot.dialogues.some(line => !line.audioClipId))
      warnings.push({ reason: `「${shot.name}」有未配音对白。`, correction: '选择已有音频并用 audioByOrdinal 绑定，再试听。' });
    const alternate = directorPreviewProject(project, shotId, 'alternate');
    const comparison = alternate?.shots.find(row => row.id === shotId);
    const set = project.shotTakes?.find(row => row.shotId === shotId);
    const active = set?.takes.find(row => row.id === set.activeId);
    const other = set?.takes.find(row => row.id !== set.activeId);
    const candidates = [summarizeCandidate(shot, project, active?.name ?? shot.direction?.style.name ?? '当前', samples)];
    if (alternate && comparison) candidates.push(summarizeCandidate(comparison, alternate,
      other?.name ?? comparison.direction?.style.name ?? '替代方案', samples));
    return [{ shotId, title: shot.name, actors, candidates }];
  });
  for (const role of intent?.roles ?? []) if (!matchingActors.has(role.actor))
    warnings.push({ reason: `未找到演员「${role.actor}」。`, correction: '用正式角色名或 ID 指定角色，并确认演员已经出场。' });
  if (!shots.length) warnings.push({ reason: '当前范围没有可排练的镜头。', correction: '检查镜头对应、时段、对白及逐行冲突，再规划。' });
  return { intent, shots, warnings, handoff: '用 script.plan 预览候选；确认后按镜头与图层 ID 在原时间轴继续精修。' };
}
