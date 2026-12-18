import { invertAffineMatrix, type AffineMatrix2D } from '../../shared/affine-matrix';
import { resolveCharacterPartAttachmentAtTime } from '../character-part-instance';
import { resolveCharacterPartInstanceVisualSelection } from '../character-part-instance-deformation';
import { resolveLayerCharacter } from '../selectors/layerCharacterAppearance';
import { evaluatePreparedShotAtTime, type EvaluatedLayer } from '../evaluate-shot-at-time';
import { resolveLayerAttachmentLocalMatrix } from '../layer-attachment';
import { evaluatedLayerWorldMatrix, layerAttachmentWorldMatrix, resolveLayerParentBindingAtTime } from '../layer-parent-space';
import type { CastingAuditionInput } from '../models/castingAudition';
import type { Project, Shot } from '../models';
import { prepareShot } from '../prepared-shot';
import { createProductionCastingSearch } from '../scene/productionCastingCandidates';
import { resolveLayerVisualParts } from '../selectors/visualParts';
import { pointThroughContactMatrix, projectPointOnContactLine } from './LayerContactMarkService';

const TOLERANCE_STAGE_PX = 12;
const validTransform = (matrix: AffineMatrix2D) => Object.values(matrix).every(Number.isFinite) && !!invertAffineMatrix(matrix);

function reliableStageSpace(shot: Shot, scene: ReturnType<typeof evaluatePreparedShotAtTime>, id: string) {
  const seen = new Set<string>();
  let current: string | undefined = id;
  while (current) {
    if (seen.has(current)) return false;
    seen.add(current);
    const layer = shot.layers.find(row => row.id === current);
    const evaluated = scene.layers.find(row => row.id === current);
    if (!layer || !evaluated || evaluated.parentSpaceUnavailable || evaluated.parentAttachmentFallback ||
      (evaluated.effectiveCameraSpace ?? 'world') !== 'world' || !Number.isFinite(evaluated.effectiveDepth ?? 0) ||
      !validTransform(evaluatedLayerWorldMatrix(evaluated))) return false;
    const parentId = resolveLayerParentBindingAtTime(layer, scene.timeMs).parentLayerId;
    if (parentId && !evaluated.parentSpace) return false;
    current = parentId;
  }
  return true;
}
const distance = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);
type Input = CastingAuditionInput;
type Attempts = Map<Input['requiredBeats'][number]['kind'], { eventId?: string; why?: string }>;

function rect(project: Project, shot: Shot, layer: EvaluatedLayer, timeMs: number) {
  if (!layer.visible || layer.opacity <= 0 || layer.parentSpaceUnavailable) return undefined;
  const visual = resolveLayerVisualParts(project, shot, layer, timeMs, undefined, { omitTemporalEffects: true });
  if (!visual.parts.some(part => part.visible !== false && (part.opacity ?? 1) > 0)) return undefined;
  const { x, y, width, height } = visual.combinedLocalBounds;
  const matrix = evaluatedLayerWorldMatrix({ ...layer, ...visual.ownerTransform });
  const corners = [[x, y], [x + width, y], [x, y + height], [x + width, y + height]]
    .map(([x = 0, y = 0]) => pointThroughContactMatrix(matrix, { x, y }));
  return { left: Math.min(...corners.map(row => row.x)), right: Math.max(...corners.map(row => row.x)),
    top: Math.min(...corners.map(row => row.y)), bottom: Math.max(...corners.map(row => row.y)) };
}

export function auditionReferenceContext(project: Project, shot: Shot, input: Input) {
  const table = input.table && shot.layers.find(layer => layer.id === input.table?.backgroundLayerId &&
    layer.source.kind !== 'character' && layer.source.kind !== 'control');
  if (input.table && !table) throw new Error('找不到明确注明桌子与之粘连的布景。');
  const dialogue = input.dialogueId && shot.dialogues.find(row => row.id === input.dialogueId && row.speakerLayerId === input.actorLayerId);
  if (input.dialogueId && !dialogue) throw new Error('所选对白不属于这个角色图层。');
  const voices = dialogue ? shot.audioClips.filter(clip =>
    clip.id === dialogue.audioClipId && !clip.muted && clip.volume > 0 && project.assets.some(asset =>
      asset.id === clip.assetId && asset.kind === 'audio' && asset.metadata?.status !== 'error')) : [];
  const alternatives = input.table ? createProductionCastingSearch(project)({
    kind: 'prop', name: input.table.propName, selected: null,
  }).candidates : [];
  return {
    ...(dialogue ? { dialogue: { id: dialogue.id, status: voices.length ? 'not-tried' : 'missing',
      audioClipIds: voices.map(clip => clip.id),
      reason: voices.length ? '保留原对白和录音；尚未人工验听对口与演法。' : '没有可用的独立对白录音。' } } : {}),
    ...(table ? { table: { layerId: table.id, status: 'needs-alternative', candidates: alternatives.filter(row =>
      !('assetId' in row.ref && table.source.kind === 'asset' && row.ref.assetId === table.source.assetId)),
      options: ['先核对同场可换变体或图形里的独立桌子部件；原背景不改。',
        '若仍不可分离，先改构图避开桌沿，或用占位试可达距离；占位不代表成片效果。',
        '仍需同机位拍桌时，只补独立桌面／接触点；杯子、声音与布景仍沿用。'] } } : {}),
  };
}

export function assessCastingAudition(project: Project, neutralProject: Project, shot: Shot, input: Input,
  candidate: Input['candidates'][number], attempts: Attempts) {
  const effort = prepareShot(project, shot);
  const base = prepareShot(neutralProject, neutralProject.shots.find(row => row.id === shot.id)!);
  const layer = shot.layers.find(row => row.id === input.actorLayerId)!;
  const sampleCache = new Map<number, ReturnType<typeof evaluatePreparedShotAtTime>>();
  function at(t: number) {
    if (!sampleCache.has(t)) sampleCache.set(t, evaluatePreparedShotAtTime(effort, t));
    return sampleCache.get(t)!;
  }
  const point = (partId: string, offset: { x: number; y: number }, evaluated: EvaluatedLayer | undefined, timeMs: number, source: Project, sceneShot: Shot) => {
    if (!evaluated?.visible || evaluated.opacity <= 0 || evaluated.parentSpaceUnavailable || evaluated.effectiveCameraSpace === 'screen') return undefined;
    const visibleCharacter = resolveLayerCharacter(source, layer, evaluated.activeSkinId);
    if (visibleCharacter?.mode !== 'adaptive-parts') return undefined;
    const activeAttachment = resolveCharacterPartAttachmentAtTime(sceneShot.timelineEvents, layer.id, partId, timeMs);
    if (resolveCharacterPartInstanceVisualSelection(source, layer, visibleCharacter, partId, activeAttachment).deformationIssue) return undefined;
    const visual = resolveLayerVisualParts(source, sceneShot, evaluated, timeMs, undefined, { omitTemporalEffects: true });
    const member = visual.parts.find(part => 'characterPartId' in part.source && part.source.characterPartId === partId);
    if (!member || member.visible === false || member.opacity === 0 || member.vectorSkin?.fallback || member.bitmapSkinStatus?.fallback ||
      (member.source.kind === 'adaptive-part-fla-graphic' && !member.flaGraphic)) return undefined;
    const local = resolveLayerAttachmentLocalMatrix(source, layer, evaluated, { kind: 'character-part', partId });
    const world = local && layerAttachmentWorldMatrix(evaluated, local, evaluated.parentSpace);
    return world && validTransform(world) ? pointThroughContactMatrix(world, offset) : undefined;
  };
  const layout = (t: number) => {
    const scene = at(t).layers;
    const actor = scene.find(item => item.id === layer.id);
    const bounds = actor && rect(project, shot, actor, t);
    if (!bounds || !actor) return undefined;
    const possiblyInFront = scene.filter(item => item.id !== actor.id && item.zIndex > actor.zIndex &&
      item.effectiveCameraSpace === actor.effectiveCameraSpace && item.effectiveDepth === actor.effectiveDepth).flatMap(item => {
      const other = rect(project, shot, item, t);
      return other && Math.min(bounds.right, other.right) > Math.max(bounds.left, other.left) &&
        Math.min(bounds.bottom, other.bottom) > Math.max(bounds.top, other.top) ? [item.id] : [];
    });
    return { bounds, possibleOccluderLayerIds: possiblyInFront };
  };
  const character = project.characters.find(row => row.id === candidate.characterId);
  return input.requiredBeats.map(beat => {
    const checked = attempts.get(beat.kind);
    const selected = candidate.try.find(row => row.kind === beat.kind);
    const verdict = (status: 'supported' | 'needs-alternative' | 'missing' | 'not-tried', reason: string, evidence?: object) => ({
      kind: beat.kind, timeMs: beat.contactMs, status, reason,
      ...(checked?.eventId ? { eventId: checked.eventId } : {}), layout: layout(beat.contactMs), ...evidence,
    });
    if (checked?.why) return verdict('missing', checked.why);
    if (!selected || !checked?.eventId) return verdict(character?.mode === 'adaptive-parts' ? 'not-tried' : 'missing',
      character?.mode === 'adaptive-parts' ? '已列动作名不等于实演；尚未放入并验证动作。' : '目前缺少可独立校准的角色部件。');
    if (!beat.target) return verdict(input.table && beat.kind === 'table-slam' ? 'needs-alternative' : 'missing',
      '缺少独立的场景接触点。可先换可分离的部件、试构图，或加占位。');
    const target = shot.layers.find(row => row.id === beat.target?.layerId && row.id !== layer.id);
    const mark = target?.contactMarks?.find(row => row.id === beat.target?.markId);
    if (!target || !mark || (beat.kind === 'kneel' ? mark.kind !== 'ground' : beat.kind === 'grip' ? mark.kind !== 'grip'
      : mark.kind !== 'seat' && mark.kind !== 'grip'))
      return verdict('missing', '此场缺少所选接触标记或标记类型不适用。');
    if (!selected.partId || !selected.pointConfirmed) return verdict('not-tried', '动作已放入，但尚未确认候选部件上的人工接触点。');
    const partId = selected.partId, offset = selected.offset ?? { x: 0, y: 0 };
    const contact = (time: number, sample = at(time), source = project, sceneShot = shot) => {
      const actor = sample.layers.find(row => row.id === layer.id);
      const prop = sample.layers.find(row => row.id === target.id);
      if (!actor || !prop?.visible || prop.opacity <= 0 || prop.control || prop.coverageMask || actor.coverageMask || prop.pinWarp ||
        !reliableStageSpace(sceneShot, sample, actor.id) || !reliableStageSpace(sceneShot, sample, prop.id) ||
        Math.abs((actor.effectiveDepth ?? 0) - (prop.effectiveDepth ?? 0)) > 1e-6) return undefined;
      const propVisual = resolveLayerVisualParts(source, sceneShot, prop, time, undefined, { omitTemporalEffects: true });
      if (!propVisual.parts.some(part => part.visible !== false && (part.opacity ?? 1) > 0)) return undefined;
      const limb = point(partId, offset, actor, time, source, sceneShot);
      if (!limb) return undefined;
      const matrix = evaluatedLayerWorldMatrix(prop);
      const start = pointThroughContactMatrix(matrix, mark.start);
      const end = mark.end && pointThroughContactMatrix(matrix, mark.end);
      if (end && distance(start, end) < 1e-4) return undefined;
      const goal = end ? projectPointOnContactLine(limb, start, end) : start;
      return { timeMs: time, limb, goal, gapPx: distance(limb, goal) };
    };
    const early = contact(beat.startMs), hit = contact(beat.contactMs);
    const unchanged = contact(beat.contactMs, evaluatePreparedShotAtTime(base, beat.contactMs), neutralProject, base.shot);
    if (!early || !hit || !unchanged) return verdict('missing', '接触帧未能核实同一世界深度、有效变换或可见部件；降级或替代表现不作接触证明。');
    const evidence = { samples: [early, hit], withoutTrialActionGapPx: unchanged.gapPx, toleranceStagePx: TOLERANCE_STAGE_PX,
      targetLayerId: target.id, markId: mark.id, partId, contactBasis: 'human-calibrated-part-point' };
    const meets = hit.gapPx <= TOLERANCE_STAGE_PX && early.gapPx - hit.gapPx > 2 &&
      unchanged.gapPx > TOLERANCE_STAGE_PX && distance(hit.limb, unchanged.limb) > 2;
    return meets ? verdict('supported', '此场所选帧的人工标点到达目标；不是手／膝的自动识别，也不等于成片认可。', evidence)
      : verdict('needs-alternative', '此场未证明所选动作使部件到达目标；可改动作、握点或构图。', evidence);
  });
}
