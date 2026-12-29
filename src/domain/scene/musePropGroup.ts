import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { layerPoseMatrix } from '../layer-parent-space';
import type { AnimationTrack } from '../models/animationCore';
import type { ImageAsset } from '../models/asset';
import type { GenesisScriptSource } from '../models/genesisScriptSource';
import type { Layer } from '../models/layer';
import { MuseCausalBindingReceiptSchema, MusePropRevisionReceiptSchema, type MusePropMember,
  type MusePropRevisionReceipt, type MusePropRevisionRequest } from '../models/museAdaptation';
import { ProjectSchema, type Project } from '../models/project';
import { editorialClock, editorialView, type EditorialSpan } from '../selectors/editorialClock';
import { planGenesisVisual } from '../services/GenesisVisualService';
import { pointThroughContactMatrix, resolveLayerContactMarkStagePoint } from '../services/LayerContactMarkService';
import { shotTakeOverrides } from '../services/RehearsalChanges';
import { frameTimeMs } from '../timeline/frame-grid';
import { musePropEdition, previewMuseCausalReview } from './museAdaptation';
import { propRevisionDigest as digest } from './musePropRevisionChain';
import { stableReceiptJson } from './stable-receipt-json';

type Selection = NonNullable<MusePropRevisionRequest['group']>[number];
type Pose = MusePropMember['before'];
const equal = (a: unknown, b: unknown) => stableReceiptJson(a) === stableReceiptJson(b);
const foldTrack = (track: AnimationTrack) => track.target.kind === 'layer' &&
  ['transform.offsetX', 'transform.offsetY', 'transform.scaleX'].includes(track.property);
const rollTrack = (track: AnimationTrack) => track.target.kind === 'layer' && track.property === 'transform.rotationDeg';

function pose(layer: Layer, item: Selection): Pose {
  const point = item.grip && layer.contactMarks?.find(row => row.kind === 'grip' && row.id === item.grip?.markId)?.start;
  return { x: layer.x, y: layer.y, point,
    tracks: item.grip?.motion ? (layer.shotMotion?.tracks ?? []).filter(item.grip.motion.action === 'roll' ? rollTrack : foldTrack) : undefined };
}

function place(layer: Layer, item: Selection, value: Pose): Layer {
  const marks = value.point && layer.contactMarks?.map(row =>
    row.id === item.grip?.markId ? { ...row, start: value.point! } : row);
  const tracks = value.tracks && (item.grip?.motion?.action === 'roll'
    ? layer.shotMotion?.tracks.map(track => rollTrack(track) ? value.tracks![0]! : track)
    : [...(layer.shotMotion?.tracks ?? []).filter(row => !foldTrack(row)), ...value.tracks]);
  return { ...layer, x: value.x, y: value.y, ...(marks && { contactMarks: marks }),
    ...(tracks && { shotMotion: tracks.length ? { ...layer.shotMotion, tracks } : undefined }) };
}

function perform(layer: Layer, item: Selection, before: Pose, span: EditorialSpan,
  source: ImageAsset, replacement: ImageAsset, previous?: MusePropMember): Layer {
  const grip = item.grip;
  if (item.keepGripEdits) {
    if (!grip || grip.motion || !before.point || !equal(before.point, grip.point))
      throw Error('保留手修时请沿用原握点和动作。');
    return layer;
  }
  if (!grip) {
    if (layer.contactMarks?.some(mark => mark.kind === 'grip')) throw Error('请选择原握点并校准新件。');
    return layer;
  }
  if (!before.point || layer.contactMarks?.find(row => row.id === grip.markId)?.end)
    throw Error('请选择一处实际单点握点。');
  const rolling = grip.motion?.action === 'roll';
  if ((grip.motion || !equal(before.point, grip.point)) && (layer.shotMotion?.tracks.some(track =>
    track.target.kind === 'layer' && (
      !rolling && rollTrack(track) && track.keys.some(key => key.value !== 0) ||
      (track.property === 'transform.scaleY' || track.property === 'transform.scaleX' && (!grip.motion || rolling)) &&
        track.keys.some(key => key.value !== 1))) ||
    span.shot.timelineEvents.some(event => event.layerId === layer.id))) throw Error('握点受独立动作驱动，请先对照原手势。');
  const matrix = layerPoseMatrix(layer);
  const a = pointThroughContactMatrix(matrix, before.point), b = pointThroughContactMatrix(matrix, grip.point);
  const result: Pose = { x: layer.x + a.x - b.x, y: layer.y + a.y - b.y, point: grip.point };
  if (grip.motion) {
    const { action, startFrame, endFrame } = grip.motion;
    const times = [frameTimeMs(startFrame), frameTimeMs(endFrame)];
    if (times[0]! < span.sourceInMs || times[1]! >= span.sourceOutMs)
      throw Error('动作帧段超出选中出场。');
    if (action === 'roll') {
      const spin = before.tracks?.[0];
      if (source.width !== source.height || replacement.width !== replacement.height ||
          layer.scaleX !== layer.scaleY || layer.anchor !== 'center' || layer.parentLayerId || layer.parentKeys?.length ||
          before.point.x || before.point.y || grip.point.x || grip.point.y || !spin ||
          spin.keys[0]?.timeMs !== times[0] || spin.keys.at(-1)?.timeMs !== times[1])
        throw Error('圆形道具请选中心握点和原滚动的完整起止帧。');
      // Keep the authored travel, direction and slip. The same arc on a
      // larger circle needs a smaller turn and a higher centre.
      const start = spin.keys[0]!.value;
      result.y += (source.height - replacement.height) * Math.abs(layer.scaleY) / 2;
      result.tracks = [{ ...spin, keys: spin.keys.map(key => ({ ...key,
        value: start + (key.value - start) * source.width / replacement.width })) }];
      return place(layer, item, result);
    }
    if (before.tracks?.length && !equal(previous?.after.tracks, before.tracks)) throw Error('已有手修的握持动作，请保留或另试。');
    // Scale about the actual mark. Compensate in parent-local axes so the
    // same point stays fixed even when the parent hand is moving.
    const scale = action === 'unfold' ? [0.25, 1] : [1, 0.25];
    const track = (property: AnimationTrack['property'], axis?: number): AnimationTrack => ({
      target: { kind: 'layer', layerId: layer.id }, property,
      keys: (startFrame ? [0, ...times] : times).map(timeMs => {
        const amount = timeMs === times[1] ? scale[1]! : scale[0]!;
        return { timeMs, interpolationToNext: 'ease-in-out',
          value: axis === undefined ? amount : (1 - amount) * grip.point.x * axis || 0 };
      }),
    });
    result.tracks = [track('transform.scaleX'), track('transform.offsetX', matrix.a), track('transform.offsetY', matrix.b)];
  }
  return place(layer, item, result);
}

function current(project: Project, sequenceId: string, member: Pick<MusePropMember, 'shotId'|'occurrenceId'|'targetId'|'takeId'>) {
  const span = editorialClock(editorialView(project, sequenceId)).spans.find(row =>
    row.occurrence?.id === member.occurrenceId && row.shot.id === member.shotId);
  const layer = span?.shot.layers.find(item => item.id === member.targetId);
  const set = project.shotTakes?.find(row => row.shotId === member.shotId);
  if (!span?.occurrence || !layer || layer.source.kind !== 'asset' || layer.locked || span.shot.sharedSceneLink ||
      (span.occurrence.takeId ?? set?.activeId ?? null) !== member.takeId || span.occurrence.exchange?.gap ||
      layer.localProp || layer.pinWarp || layer.doorGrip || layer.contactPasses?.length || layer.maskTargets ||
      span.shot.layers.some(row => row.parentLayerId === layer.id || row.parentKeys?.some(key => key.parentLayerId === layer.id) ||
        row.maskTargets?.includes(layer.id)) ||
      span.shot.backgroundLayerId === layer.id || project.shotFinals?.some(row => row.shotId === member.shotId))
    throw Error('原对象已变化、锁定、定稿或带有未处理的关联。');
  const otherUse = project.editorialSequences?.some(seq => seq.occurrences.some(row => row.shotId === member.shotId &&
    (seq.id !== sequenceId || row.id !== member.occurrenceId) && (row.takeId ?? set?.activeId ?? null) === member.takeId));
  if (otherUse || set && member.takeId === set.activeId) throw Error('同一演法还有别的出场，请先另存演法。');
  return { span, layer, assetId: layer.source.assetId };
}

function replace(project: Project, span: EditorialSpan, layer: Layer, assetId: string, adjust: (input: Layer) => Layer) {
  const shot = span.shot;
  const base = project.shots.find(row => row.id === shot.id)!;
  const shadow = base === shot ? project : { ...project, shots: project.shots.map(row => row.id === shot.id ? shot : row) };
  const native = planGenesisVisual(shadow, { kind: 'replace', shotId: shot.id, layerId: layer.id, assetId, keepPlaceholder: true });
  const updated = adjust(native.layer);
  const staged = { ...shot, layers: shot.layers.map(row => row.id === layer.id ? updated : row) };
  const result = span.occurrence?.takeId ? {
    ...project, shotTakes: project.shotTakes?.map(set => set.shotId !== shot.id ? set : { ...set,
      takes: set.takes.map(row => row.id !== span.occurrence?.takeId ? row :
        { ...row, overrides: shotTakeOverrides(base, staged) }) }),
  } : { ...project, shots: project.shots.map(row => row.id === shot.id ? staged : row) };
  return { project: ProjectSchema.parse(result), layer: updated, staged };
}

function checkGrip(project: Project, span: EditorialSpan, layer: Layer, item: Selection, candidate: ReturnType<typeof replace>, localMs: number) {
  const grip = item.grip;
  if (!grip) return;
  const samples = new Set([localMs]);
  const motion = grip.motion;
  if (motion) for (const frame of [motion.startFrame, Math.floor((motion.startFrame + motion.endFrame) / 2), motion.endFrame])
    samples.add(frameTimeMs(frame));
  const at = (model: Project, shot: EditorialSpan['shot'], prop: Layer, time: number) => {
    const live = evaluateShotAtTime(shot, time, model).layers.find(row => row.id === prop.id);
    const mark = prop.contactMarks?.find(row => row.id === grip.markId);
    if (!live?.visible || live.parentSpaceUnavailable || live.opacity <= 0 || !mark) throw Error('握点在动作内失联。');
    const point = resolveLayerContactMarkStagePoint(prop, live, mark);
    if (motion?.action !== 'roll') return point;
    const image = model.assets.find(asset => asset.id === live.assetId);
    if (image?.kind !== 'image') throw Error('无法核实滚动物件的尺寸。');
    return { x: point.x, y: point.y + image.height * Math.abs(live.scaleY) / 2 };
  };
  for (const time of samples) {
    const a = at(project, span.shot, layer, time), b = at(candidate.project, candidate.staged, candidate.layer, time);
    if (Math.hypot(a.x - b.x, a.y - b.y) > 0.01) throw Error('新件在 ' + time + 'ms 脱离原握点。');
  }
}

export function planMusePropGroup(project: Project, source: GenesisScriptSource, request: MusePropRevisionRequest) {
  const { group, review } = request, sequenceId = review.causalReview.sequenceId;
  const before = project.assets.find(row => row.id === review.sourceAssetId);
  const after = project.assets.find(row => row.id === review.replacementAssetId);
  if (!group?.length || !source.adaptation || source.propRevisions?.some(row => row.request.operationId === request.operationId) ||
      before?.kind !== 'image' || before.usage !== 'prop' || !before.sha256 ||
      after?.kind !== 'image' || after.usage !== 'prop' || !after.sha256 || before.sha256 === after.sha256)
    throw Error('新旧道具须是不同且已登记的工程道具。');
  const evidence = previewMuseCausalReview(project, source, { ...review.causalReview, bindings: [] });
  const members: MusePropMember[] = [];
  const failures: string[] = [];
  // Only the temporary projection can change a finalized shot. The returned
  // saved project below is based on the intact original when reviewOnly is set.
  let next = request.reviewOnly ? { ...project, shotFinals: project.shotFinals?.filter(final =>
    !group.some(item => source.causalBindings?.some(row => row.request.operationId === item.bindingOperationId &&
      row.request.binding.shotId === final.shotId))) } : project;
  for (const item of group) {
    const entry = source.causalBindings?.find(row => row.request.operationId === item.bindingOperationId);
    const binding = entry?.request.binding;
    const title = project.shots.find(row => row.id === binding?.shotId)?.name ?? '原出场';
    try {
      let row = evidence.rows.find(candidate => candidate.confirmationId === item.bindingOperationId);
      if (!entry || !binding || binding.role !== 'prop' || entry.request.sequenceId !== sequenceId ||
          !review.causalReview.affectedOccurrenceIds.includes(binding.occurrenceId) ||
          entry.pictureAsset?.assetId !== before.id || entry.pictureAsset.sha256 !== before.sha256)
        throw Error('请核实选中出场的正式道具绑定和当前版本。');
      const protection = evidence.protectedOccurrences.find(item => item.occurrenceId === binding.occurrenceId);
      // An older script can precede staging, with the same Shot but no prop.
      const sameLayer = (row: { shotId: string; layerId: string }) => row.shotId === binding.shotId && row.layerId === binding.targetId;
      if (protection?.otherSourceBinding || project.genesisScriptSources?.some(other => other.id !== source.id && (
        other.shots.some(shot => shot.shotId === binding.shotId && shot.layerIds.includes(binding.targetId)) ||
        other.originalPictureAssets?.some(sameLayer) || other.roughCutPropFills?.some(sameLayer) ||
        other.causalBindings?.some(({ request: { binding: old } }) => old.shotId === binding.shotId && old.targetId === binding.targetId))))
        throw Error('该镜头另有改编绑定或道具图层还被其他来源使用，请先核实。');
      if (protection?.actions.some(action => action.protectedOutcome || action.protection === 'keep-intentional'))
        throw Error('已保留的改编或动作结果需先复核。');
      const edition = musePropEdition(source, { ...review, targetId: binding.targetId, occurrenceId: binding.occurrenceId });
      if (!entry.sourceKeys.some(key => edition.changedExcerptKeys.includes(key))) throw Error('原著改动没有命中此道具的依据。');
      const { span, layer, assetId } = current(next, sequenceId, binding);
      if (assetId !== before.id || members.some(member => member.targetId === binding.targetId && member.occurrenceId === binding.occurrenceId))
        throw Error('重复选择或道具已被换件。');
      if (request.reviewOnly !== 'retain' && item.grip && (Math.abs(item.grip.point.x) > after.width/2 || Math.abs(item.grip.point.y) > after.height/2))
        throw Error('所选握点落在新件外。');
      const prior = edition.prior?.members?.find(member => member.targetId === layer.id && member.occurrenceId === binding.occurrenceId);
      let priorBinding = entry;
      if (row?.status !== 'located' && prior && item.keepGripEdits && !binding.takeId) {
        const previous = edition.prior?.request.group?.find(prev => prev.bindingOperationId === item.bindingOperationId);
        const normalized = previous && place(layer, previous, prior.after);
        if (!normalized || digest(normalized) !== prior.layerDigest || previous?.grip?.markId !== item.grip?.markId)
          throw Error('除握点外原道具还有改动，请核对绑定。');
        const baseline = { ...project, shots: project.shots.map(shot => shot.id !== span.shot.id ? shot : {
          ...shot, layers: shot.layers.map(target => target.id === layer.id ? normalized : target) }) };
        const priorRow = previewMuseCausalReview(baseline, source, { ...review.causalReview, bindings: [] }).rows
          .find(candidate => candidate.confirmationId === item.bindingOperationId);
        if (priorRow?.status !== 'located') throw Error('原依据已变化，请核对绑定。');
        const reopened = previewMuseCausalReview(project, { ...source,
          causalBindings: source.causalBindings?.filter(other => other !== entry) }, { ...review.causalReview, bindings: [binding] });
        row = reopened.rows.find(other => other.occurrenceId === binding.occurrenceId && other.targetId === binding.targetId &&
          other.cueIndex === binding.cueIndex && other.clueKey === binding.clueKey && other.role === binding.role);
        if (row?.status !== 'located' || row.atMs !== entry.atMs) throw Error('手修后无法定位原线索。');
        priorBinding = { ...entry, proof: row.proof };
      }
      if (row?.status !== 'located') throw Error('请核实原绑定，若只手修了握点可明确保留。');
      const old = pose(layer, item);
      const { targetId, shotId, occurrenceId, takeId } = binding;
      if (request.reviewOnly === 'retain') {
        members.push({ targetId, shotId, occurrenceId, takeId, priorBinding, before: old,
          after: old, layerDigest: digest(layer) });
        continue;
      }
      const candidate = replace(next, span, layer, after.id, input => perform(input, item, old, span, before, after, prior));
      checkGrip(next, span, layer, item, candidate, row.locator.shotTimeMs);
      members.push({ targetId, shotId, occurrenceId, takeId, priorBinding, before: old,
        after: pose(candidate.layer, item), layerDigest: digest(candidate.layer) });
      next = candidate.project;
    } catch (error) { failures.push(title + ' · ' + (error instanceof Error ? error.message : '需复查')); }
  }
  if (failures.length) throw Error('整组保留原版。' + failures.join(' / '));
  if (members[0]?.targetId !== review.targetId || members[0]?.occurrenceId !== review.occurrenceId ||
      review.causalReview.affectedOccurrenceIds.some(id => !members.some(member => member.occurrenceId === id)))
    throw Error('所选出场未全部匹配。请明确缩选后再提交。');

  const receipt = MusePropRevisionReceiptSchema.parse({ request, projectId: project.id, shotId: members[0]!.shotId, members,
    sourceSha256: before.sha256, replacementSha256: after.sha256,
    sourceKeys: [...new Set(members.flatMap(row => row.priorBinding.sourceKeys))],
    beforeDigest: digest([project.id, request, members.map(row => [row.before, row.priorBinding]), before, after]),
    afterDigest: digest([project.id, request, members]) });
  const pending = { ...source, propRevisions: [...(source.propRevisions ?? []), receipt],
    causalBindings: source.causalBindings?.filter(row => !group.some(item => item.bindingOperationId === row.request.operationId)) };
  const withdrawnPropRevisions = source.withdrawnPropRevisions?.filter(row => row.request.operationId !== request.operationId);
  if (request.reviewOnly) return { receipt, projection: next, project: ProjectSchema.parse({ ...project,
    genesisScriptSources: project.genesisScriptSources!.map(owner => owner.id !== source.id ? owner :
      { ...owner, propRevisions: pending.propRevisions, withdrawnPropRevisions }) }) };
  const post = previewMuseCausalReview(next, pending, { ...review.causalReview,
    bindings: members.map(row => row.priorBinding.request.binding) });
  if (post.rows.some(item => members.some(row => row.occurrenceId === item.occurrenceId && row.targetId === item.targetId) &&
      item.status !== 'located')) throw Error('新件不能保留同一线索定位，整组保留原版。');
  const updated = members.map(member => {
    const old = member.priorBinding;
    const row = post.rows.find(row => row.occurrenceId === member.occurrenceId && row.targetId === member.targetId &&
      row.cueIndex === old.request.binding.cueIndex && row.clueKey === old.request.binding.clueKey && row.role === 'prop');
    if (!row || row.status !== 'located' || row.atMs !== old.atMs) throw Error('新件不能在原提示时刻定位。');
    return MuseCausalBindingReceiptSchema.parse({ ...old, proof: row.proof, pictureAsset: { assetId: after.id, sha256: after.sha256 } });
  });
  return { receipt, projection: next, project: ProjectSchema.parse({ ...next, genesisScriptSources: next.genesisScriptSources!.map(owner =>
    owner.id !== source.id ? owner : { ...owner, propRevisions: pending.propRevisions, withdrawnPropRevisions,
      causalBindings: owner.causalBindings?.map(entry => updated.find(row => row.request.operationId === entry.request.operationId) ?? entry) }) }) };
}

export function withdrawMusePropGroup(project: Project, source: GenesisScriptSource, receipt: MusePropRevisionReceipt) {
  const { request, members } = receipt;
  const group = request.group;
  const sequenceId = request.review.causalReview.sequenceId;
  if (!group || !members || receipt.projectId !== project.id || receipt.afterDigest !== digest([project.id, request, members]) ||
      project.assets.find(row => row.id === request.review.sourceAssetId)?.sha256 !== receipt.sourceSha256 ||
      project.assets.find(row => row.id === request.review.replacementAssetId)?.sha256 !== receipt.replacementSha256)
    throw Error('原修订依据已变化。');
  let next = project;
  const removed = { propRevisions: source.propRevisions!.filter(item => item.request.operationId !== request.operationId),
    withdrawnPropRevisions: [...(source.withdrawnPropRevisions ?? []), receipt] };
  if (request.reviewOnly) return ProjectSchema.parse({ ...project, genesisScriptSources: project.genesisScriptSources!.map(owner =>
    owner.id === source.id ? { ...owner, ...removed } : owner) });
  for (const [i, member] of members.entries()) {
    const latest = source.propRevisions?.filter(row => !row.request.reviewOnly &&
      row.members?.some(entry => entry.priorBinding.request.operationId === member.priorBinding.request.operationId)).at(-1);
    if (latest !== receipt) throw Error('请先撤回同一出场的后续换件。');
    const item = group[i]!;
    const { span, layer, assetId } = current(next, sequenceId, member);
    if (assetId !== request.review.replacementAssetId || !equal(pose(layer, item), member.after))
      throw Error(span.shot.name + ' · 同一握点或动作已手修，整组保留。');
    next = replace(next, span, layer, request.review.sourceAssetId, input => place(input, item, member.before)).project;
  }
  const restored = ProjectSchema.parse({ ...next, genesisScriptSources: next.genesisScriptSources!.map(owner =>
    owner.id !== source.id ? owner : { ...owner, ...removed,
      causalBindings: owner.causalBindings?.map(entry => members.find(member => member.priorBinding.request.operationId === entry.request.operationId)?.priorBinding ?? entry) }) });
  const result = previewMuseCausalReview(restored, restored.genesisScriptSources!.find(item => item.id === source.id)!,
    { ...request.review.causalReview, bindings: [] });
  if (members.some(row => !result.rows.some(item => item.confirmationId === row.priorBinding.request.operationId && item.status === 'located')))
    throw Error('旧件线索不能完整恢复，请保留当前版本。');
  return restored;
}
