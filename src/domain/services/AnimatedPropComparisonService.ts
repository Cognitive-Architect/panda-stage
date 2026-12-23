import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix, resolveLayerParentBindingAtTime } from '../layer-parent-space';
import { compareCameraDrawingLayers } from '../shot-camera';
import { pointThroughContactMatrix } from './LayerContactMarkService';
import { LayerService } from './LayerService';
import { ProjectSchema, type Project } from '../models/project';
import type { Layer } from '../models/layer';
import { frameTimeMs } from '../timeline/frame-grid';
import { shotTakeOverrides } from './RehearsalChanges';
import { editShotTake } from './ShotTakeService';
import { animatedContactPoints, planAnimatedContactComparison, type AnimatedContactInput, type AnimatedContactPoint } from './AnimatedContactComparisonService';

export type AnimatedPropPick = { layerId: string; gripMarkId: string; encounterMarkId: string; releaseFrame?: number };
export type AnimatedPropInput = { props: readonly [AnimatedPropPick, AnimatedPropPick]; front?: 'first' | 'second' };
const layers = new LayerService();

function handPart(point: AnimatedContactPoint) {
  const prefix = point.layerId + ':';
  if (!point.partId.startsWith(prefix) || point.partId === prefix + 'whole-image')
    throw new Error('请选择各自独立的分件手部图像。');
  return point.partId.slice(prefix.length);
}

function markWorld(project: Project, shotId: string, prop: Layer, markId: string, timeMs: number) {
  const shot = project.shots.find(row => row.id === shotId)!;
  const evaluated = evaluateShotAtTime(shot, timeMs, project).layers.find(row => row.id === prop.id);
  const mark = prop.contactMarks?.find(row => row.id === markId);
  if (!evaluated?.visible || evaluated.opacity <= 0 || evaluated.parentSpaceUnavailable || evaluated.parentAttachmentFallback ||
    evaluated.effectiveCameraSpace === 'screen' || !mark) return;
  return pointThroughContactMatrix(evaluatedLayerWorldMatrix(evaluated), mark.start);
}

function actorPoint(project: Project, shotId: string, point: AnimatedContactPoint, timeMs: number) {
  const shot = project.shots.find(row => row.id === shotId)!;
  return animatedContactPoints(project, shot, point.layerId, timeMs).find(row => row.partId === point.partId)?.point(point.x, point.y);
}

function propLayer(project: Project, shotId: string, pick: AnimatedPropPick) {
  const shot = project.shots.find(row => row.id === shotId)!;
  const prop = shot.layers.find(row => row.id === pick.layerId);
  const retained = shot.retainedBeyondDuration;
  if (retained && (retained.timelineEvents.some(event => event.layerId === pick.layerId) ||
      [...retained.motionKeys, ...(retained.depthKeys ?? []), ...(retained.parentKeys ?? []), ...(retained.controllerKeys ?? [])]
        .some(entry => entry.layerId === pick.layerId) || retained.parentKeys?.some(entry => entry.key.parentLayerId === pick.layerId)))
    throw new Error('道具已有暂存的历史轨迹或父级交接；请先恢复原镜头再核对。');
  if (!prop || prop.source.kind !== 'asset' || prop.locked || prop.id === shot.backgroundLayerId ||
    prop.maskTargets?.length || prop.contactPasses?.length || shot.layers.some(row => row.id !== prop.id &&
      (row.parentLayerId === prop.id || row.parentKeys?.some(key => key.parentLayerId === prop.id) || row.maskTargets?.includes(prop.id))) ||
    !prop.contactMarks?.some(row => row.id === pick.gripMarkId && row.kind === 'grip') ||
    !prop.contactMarks?.some(row => row.id === pick.encounterMarkId) || pick.gripMarkId === pick.encounterMarkId)
    throw new Error('请选择两件独立图像道具，各有不同的握点和交会标记。');
  return prop;
}

function hideProps(project: Project, shotId: string, picks: AnimatedPropInput['props']) {
  const ids = new Set(picks.map(row => row.layerId));
  return ProjectSchema.parse({ ...project, shots: project.shots.map(row => row.id !== shotId ? row : {
    ...row, layers: row.layers.map(layer => ids.has(layer.id) ? { ...layer, visible: false } : layer),
    timelineEvents: row.timelineEvents.filter(event => !ids.has(event.layerId) || event.type !== 'visibility'),
  }) });
}

/** Native visual stage props only; choose two existing bitmap props and author their grip points.
 * The program reports on-screen marked point distances, never real collision or physical behavior. */
export function planAnimatedPropComparison(project: Project, shotId: string, input: AnimatedContactInput, props: AnimatedPropInput) {
  if (props.props[0].layerId === props.props[1].layerId ||
      props.props.some(pick => [input.attackPoint.layerId, input.reactionPoint.layerId].includes(pick.layerId) ||
        input.effectLayerIds?.includes(pick.layerId)))
    throw new Error('必须为两位演员分别选择另一件道具且不把道具当作冲击效果关闭。');
  const base = planAnimatedContactComparison(project, shotId, input);
  const points = [input.attackPoint, input.reactionPoint] as const;
  points.forEach(handPart);
  const attach = (model: Project) => {
    let current = model;
    const firstMs = frameTimeMs(input.firstFrame);
    for (const [i, pick] of props.props.entries()) {
      let prop = propLayer(current, shotId, pick);
      const actor = points[i]!, partId = handPart(actor);
      const holder = resolveLayerParentBindingAtTime(prop, firstMs);
      if (holder.parentLayerId === undefined) {
        if (prop.parentKeys?.length || prop.shotMotion?.tracks.length || current.shots.find(row => row.id === shotId)!.timelineEvents.some(row => row.layerId === prop.id))
          throw new Error('这件道具已有独立历史，先用原生交接工具绑定手部，不能直接重置原轨迹。');
        const grip = markWorld(current, shotId, prop, pick.gripMarkId, firstMs);
        const target = actorPoint(current, shotId, actor, firstMs);
        if (!grip || !target) throw new Error('握点或手部图像在共同起手帧不可用。');
        current = layers.updatePosition(current, shotId, prop.id, { x: prop.x + target.x - grip.x, y: prop.y + target.y - grip.y });
        current = layers.setParentKey(current, shotId, prop.id, firstMs, actor.layerId,
          { target: { kind: 'character-part', partId }, depthMode: 'preserve' });
        prop = propLayer(current, shotId, pick);
      } else if (holder.parentLayerId !== actor.layerId || holder.parentAttachment?.target.kind !== 'character-part' ||
        holder.parentAttachment.target.partId !== partId) throw new Error('所选道具不属于该演员的明确手部件。');
      if (pick.releaseFrame !== undefined) {
        if (!Number.isSafeInteger(pick.releaseFrame) || pick.releaseFrame <= input.firstFrame || pick.releaseFrame > input.lastFrame)
          throw new Error('脱离帧须在共同区间内且晚于握住。');
        const releaseMs = frameTimeMs(pick.releaseFrame);
        if (prop.parentKeys?.some(key => key.timeMs >= releaseMs))
          throw new Error('脱离会覆盖或穿过既有父级交接关键帧；请先从原生时间轴核对。');
        current = layers.setParentKey(current, shotId, prop.id, releaseMs, null);
      }
    }
    if (props.front) {
      const high = props.props[props.front === 'first' ? 0 : 1].layerId;
      const low = props.props[props.front === 'first' ? 1 : 0].layerId;
      const shot = current.shots.find(row => row.id === shotId)!;
      if (shot.layers.find(row => row.id === high)!.zIndex < shot.layers.find(row => row.id === low)!.zIndex)
        current = layers.reorder(current, shotId, high, { toLayerId: low });
    }
    return current;
  };
  const measure = (model: Project) => {
    const shot = model.shots.find(row => row.id === shotId)!;
    const items = props.props.map(pick => propLayer(model, shotId, pick));
    const samples = [];
    for (let frame = input.firstFrame; frame <= input.lastFrame; frame++) {
      const ms = frameTimeMs(frame);
      const tips = items.map((prop, i) => markWorld(model, shotId, prop, props.props[i]!.encounterMarkId, ms));
      const gripGaps = items.map((prop, i) => {
        const pick = props.props[i]!, hand = points[i]!;
        const holder = resolveLayerParentBindingAtTime(prop, ms);
        if (pick.releaseFrame !== undefined && frame >= pick.releaseFrame) {
          if (holder.parentLayerId !== undefined) throw new Error('第 ' + frame + ' 帧道具仍绑定父级；不能称为已脱离。');
          return undefined;
        }
        const grip = markWorld(model, shotId, prop, pick.gripMarkId, ms);
        const point = actorPoint(model, shotId, hand, ms);
        if (holder.parentLayerId !== hand.layerId || holder.parentAttachment?.target.kind !== 'character-part' ||
          holder.parentAttachment.target.partId !== handPart(hand) || !grip || !point)
          throw new Error('第 ' + frame + ' 帧握点或附属关系失效；不能称为始终握住。');
        const gap = Math.hypot(grip.x - point.x, grip.y - point.y);
        if (gap > 2) throw new Error('第 ' + frame + ' 帧握点偏离；请用原手部局部编辑校准。');
        return gap;
      });
      const [a, b] = tips;
      if (a && b) samples.push({ frame, timeMs: ms, hand: a, target: b, gapPx: Math.hypot(a.x - b.x, a.y - b.y), gripGaps });
    }
    const closest = samples.reduce<typeof samples[number] | undefined>((best, row) =>
      !best || row.gapPx < best.gapPx ? row : best, undefined);
    if (!closest) throw new Error('没有可用的两件道具标点交会画格。');
    const evaluated = evaluateShotAtTime(shot, closest.timeMs, model).layers;
    const pair = items.map(item => evaluated.find(row => row.id === item.id));
    if (!pair[0] || !pair[1]) throw new Error('无法核对交会画格的图层顺序。');
    const frontAtClosest = compareCameraDrawingLayers(pair[0], pair[1]) > 0 ? 'first' as const : 'second' as const;
    if (props.front && frontAtClosest !== props.front)
      throw new Error('这件道具已有深度编排覆盖基础层序；请在原图层深度编辑中选定交会帧的前后。');
    return { samples, closest, frontAtClosest, missing: input.lastFrame - input.firstFrame + 1 - samples.length };
  };
  const original = attach(base.original.project), candidate = attach(base.candidate.project);
  const originalQuiet = attach(base.original.quiet), candidateQuiet = attach(base.candidate.quiet);
  return { original: { project: original, quiet: originalQuiet, evidence: measure(original) },
    candidate: { project: candidate, quiet: candidateQuiet, evidence: measure(candidate) },
    unarmedOriginal: hideProps(base.original.project, shotId, props.props),
    unarmedCandidate: hideProps(base.candidate.project, shotId, props.props) };
}

export function retainAnimatedPropComparison(base: Project, shotId: string, trial: ReturnType<typeof planAnimatedPropComparison>,
  choose: 'original' | 'candidate') {
  const shot = base.shots.find(row => row.id === shotId)!;
  const current = base.shotTakes?.find(row => row.shotId === shotId);
  const originalId = current?.activeId ?? crypto.randomUUID();
  const takes = [...(current?.takes ?? [{ id: originalId, name: '原版', overrides: [] }])];
  let picked = '';
  for (const [label, model, key] of [
    ['徒手原演法', trial.unarmedOriginal, 'unarmedOriginal'], ['徒手反应改时', trial.unarmedCandidate, 'unarmedCandidate'],
    ['道具原演法', trial.original.project, 'original'], ['道具反应改时', trial.candidate.project, 'candidate'],
  ] as const) {
    let name = label;
    for (let i = 2; takes.some(row => row.name === name); i++) name = label + ' ' + i;
    const id = crypto.randomUUID();
    takes.push({ id, name, overrides: shotTakeOverrides(shot, model.shots.find(row => row.id === shotId)!) });
    if (key === choose) picked = id;
  }
  const retained = ProjectSchema.parse({ ...base, shotTakes: [...(base.shotTakes ?? []).filter(row => row.shotId !== shotId),
    { shotId, activeId: originalId, takes }] });
  return editShotTake(retained, shotId, { kind: 'switch', takeId: picked });
}
