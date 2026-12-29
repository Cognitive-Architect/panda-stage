import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import type { ComicArtworkChoice } from '../models/comicArtworkChoice';
import { readImageSourceEvidence } from './PartSourceEvidenceService';
import { rehearseComicPerfCue } from './ComicPerfCueService';
import { exportFrameIndexAtOrAfter, exportFrameTimeMs, firstExportFrameTimeAtOrAfter, frameIndexForTimeMs, frameTimeMs } from '../timeline/frame-grid';
import { readHandoffTiming } from './PropHandoffService';
import { artworkPixel } from '../scene/artworkGripReview';
import { handoffCheckpoints } from '../scene/handoffContactRole';
import { ArtworkCalibrationSchema, ArtworkRegistrationSchema, type ArtworkCalibration, type ArtworkRegistration } from '../models/artworkRegistration';
import { resolveCharacterPartVisualSource, type AdaptivePartsCharacter, type CharacterPart } from '../models/character';
import { ProjectSchema, type Project } from '../models/project';
import { isDrawableStageLayer } from '../selectors/coverageMaskGeometry';
import { resolveLayerCharacter } from '../selectors/layerCharacterAppearance';
import { resolveLayerParentBindingAtTime } from '../layer-parent-space';
import { hasVisibleMappedPalm, propCopyOutsideFrame } from './prop-contact-visuals';
import type { Layer, Shot } from '../models';
import { stableReceiptJson } from '../scene/stable-receipt-json';
import { scanAssetReferences } from '../validators/referenceScanner';
import { projectShotAssetClosure } from './ProjectResourceImportPlanner';
import { assertCharacterAppearanceConfirmed, characterAppearanceCandidateProblem, planCharacterAppearance } from './CharacterAppearanceService';

export interface ShotArtworkReturnInput {
  originalAssetId: string;
  replacementAssetId: string;
  calibration?: ArtworkCalibration;
  comicChoice?: ComicArtworkChoice;
  targets?: readonly { layerId: string; partId?: string }[];
}

function artwork(project: Project, id: string) {
  const asset = project.assets.find(asset => asset.id === id && asset.kind === 'image');
  if (asset?.kind !== 'image' || !asset.sha256) throw new Error('请选择项目中有来源校验的原画和新画稿。');
  return asset;
}

/** Fit the new image pixels into the old layer-local basis, including any previous fit. */
export function registerArtwork(original: { width: number; height: number }, replacement: { width: number; height: number },
  input: ArtworkCalibration, previous?: ArtworkRegistration): ArtworkRegistration {
  const { original: [a, b], replacement: [c, d] } = ArtworkCalibrationSchema.parse(input);
  if ([a, b].some(p => p.x > original.width || p.y > original.height) || [c, d].some(p => p.x > replacement.width || p.y > replacement.height)) {
    throw Error('校准点必须位于各自原图的像素范围内。');
  }
  const ax = b.x - a.x, ay = b.y - a.y, bx = d.x - c.x, by = d.y - c.y;
  const oldLength = Math.hypot(ax, ay), newLength = Math.hypot(bx, by);
  if (oldLength < 1 || newLength < 1) throw Error('握点与朝向点至少相隔一个像素，请手调。');
  const oldScale = previous?.scale ?? 1, oldAngle = (previous?.rotationDeg ?? 0) * Math.PI / 180;
  const scale = oldScale * oldLength / newLength;
  const angle = oldAngle + Math.atan2(ay, ax) - Math.atan2(by, bx);
  const localX = (previous?.x ?? -original.width / 2) + oldScale * (a.x * Math.cos(oldAngle) - a.y * Math.sin(oldAngle));
  const localY = (previous?.y ?? -original.height / 2) + oldScale * (a.x * Math.sin(oldAngle) + a.y * Math.cos(oldAngle));
  return ArtworkRegistrationSchema.parse({ scale, rotationDeg: angle * 180 / Math.PI,
    x: localX - scale * (c.x * Math.cos(angle) - c.y * Math.sin(angle)),
    y: localY - scale * (c.x * Math.sin(angle) + c.y * Math.cos(angle)) });
}

export function sharedOrFinalShotBlock(project: Project, shot: Project['shots'][number]): string | undefined {
  return project.shotFinals?.some(entry => entry.shotId === shot.id) ? '已定稿'
    : shot.sharedSceneLink ? '共享场景，请在共享场景中检查' : undefined;
}

export function artworkReturnShotBlock(project: Project, shot: Project['shots'][number]): string | undefined {
  return sharedOrFinalShotBlock(project, shot) ??
    (project.shotTakes?.some(set => set.shotId === shot.id && set.takes.length > 1) ? '有独立表演方案，请逐方案检查' : undefined);
}

/** Shared eligibility gate for native swap planning and scoped library reports. */
export function inspectShotCharacterArtworkSlot(project: Project, shot: Project['shots'][number],
  layer: Project['shots'][number]['layers'][number], character: AdaptivePartsCharacter, part: CharacterPart,
  replacementId: string, layerBlock?: string) {
  const source = resolveCharacterPartVisualSource(part);
  const slot = { kind: 'part' as const, partId: part.partId };
  const privateVisual = layer.characterPartOverrides?.[part.partId]?.visual;
  const hasSwitch = shot.timelineEvents.some(event => event.layerId === layer.id && event.type === 'character-skin');
  const frozen = layer.shotMotion?.adaptiveBasis?.parts.find(entry => entry.target.partId === part.partId);
  const blocked = layerBlock ?? (privateVisual ? '保留此处私有画稿'
    : hasSwitch ? '此处有换装事件，请逐外观检查'
    : frozen && stableReceiptJson(frozen.visualSource) !== stableReceiptJson(source) ? '冻结动作使用独立画稿'
    : character.bitmapSkins?.some(skin => skin.partId === part.partId) ? '保留像素绑定；请在蒙皮编辑器检查'
    : characterAppearanceCandidateProblem(project, character, slot, replacementId));
  if (blocked) return { blocked };
  const effect = planCharacterAppearance(project, { characterId: character.id,
    scope: { kind: 'instance', shotId: shot.id, layerId: layer.id }, choices: [{ slot, assetId: replacementId }] });
  if (!effect.layerIds.includes(layer.id) || effect.retainedFrozenLayers || effect.legacyFaces.length) {
    return { blocked: '此部件没有可独立采用的安全替代；原画保留' };
  }
  assertCharacterAppearanceConfirmed(effect);
  return { effect };
}


type ArtworkReviewFrame = { label: string; timeMs: number };

// Linked/editorial handoffs and independent contacts retain their existing
// approval and direct replacement path. A plain attachment has no such owner.
function hasIndependentHeldContact(layer: Layer) {
  return !!layer.doorGrip || !!layer.contactPasses?.some(pass =>
    pass.kind !== 'handoff' || pass.handoffLink || pass.handoffSource);
}

/** The existing artwork registration maps pixels into the *same* authored prop
 * coordinate space. Keep the grip, parent keys, actor tracks and depth intact;
 * only inspect the hand and time ranges actually belonging to this prop. */
function attachedPropReview(project: Project, shot: Shot, layer: Layer,
  replacement: { width: number; height: number }, registration: ArtworkRegistration | undefined, enforceCalibration: boolean):
  { frames: ArtworkReviewFrame[]; blocked?: string; notice?: string } {
  const boundaries = [...new Set([0, ...(layer.parentKeys ?? []).map(row => row.timeMs)
    .filter(ms => ms > 0 && ms < shot.durationMs), shot.durationMs])].sort((a, b) => a - b);
  const frames: ArtworkReviewFrame[] = [];
  const seen = new Set<number>();
  const add = (label: string, ms: number) => {
    if (ms < shot.durationMs && !seen.has(ms)) { seen.add(ms); frames.push({ label, timeMs: ms }); }
  };
  const ranges = boundaries.slice(0, -1).flatMap((start, i) => {
    const end = boundaries[i + 1]!;
    const binding = resolveLayerParentBindingAtTime(layer, start);
    const owner = shot.layers.find(row => row.id === binding.parentLayerId);
    const target = binding.parentAttachment?.target;
    if (!owner || target?.kind !== 'character-part') return [];
    // The same actor may keep the prop on a thigh after releasing it.
    // Only that recorded support transition is exempt from the palm check.
    if (layer.contactPasses?.some(pass => {
      const timing = pass.handoffTiming;
      return pass.kind === 'handoff' && pass.shotId === shot.id && pass.layerId === layer.id &&
        timing?.releaseMode === 'place' && timing.second.actorId === owner.id && timing.supportPartId === target.partId &&
        frameTimeMs(Math.max(timing.first.releaseFrame, timing.second.releaseFrame)) === start;
    })) return [];
    const rig = resolveLayerCharacter(project, owner);
    const bones = rig?.mode === 'adaptive-parts' ? rig.bones ?? [] : [];
    // Unlike an IK solver, this read-only attachment proof permits a mapped
    // hand with a child thumb (the existing renderer owns its occlusion split).
    const hand = bones.find(bone => bone.partId === target.partId &&
      (bone.semanticSlot === 'hand.L' || bone.semanticSlot === 'hand.R') &&
      bones.filter(other => other.semanticSlot === bone.semanticSlot).length === 1);
    // Leave non-hand attachments in their existing generic artwork path.
    if (!hand && !layer.contactMarks?.some(mark => mark.kind === 'grip')) return [];
    return [{ start, end, owner, hand }];
  });
  if (!ranges.length) return { frames };
  if (hasIndependentHeldContact(layer))
    return { frames, blocked: '此持握含独立接触方案；请在原持握入口核对后再换图，保留原道具。' };
  // A mark outside the newly registered pixels cannot be a genuine grip.
  const onImage = (point: { x: number; y: number }) => {
    const { x: u, y: v } = artworkPixel(point, replacement, registration);
    return u >= -1e-6 && v >= -1e-6 && u <= replacement.width + 1e-6 && v <= replacement.height + 1e-6;
  };
  const issues = new Set<string>();
  if (layer.contactMarks?.some(mark => mark.kind === 'grip' &&
      (!onImage(mark.start) || (mark.end && !onImage(mark.end))))) {
    if (enforceCalibration) return { frames, blocked: '新图配准后没有覆盖原握点，请重选或校准，保留原道具。' };
    issues.add('原握点超出图片像素范围');
  }
  for (const { start, end, owner, hand } of ranges) {
    const first = firstExportFrameTimeAtOrAfter(start, project.fps);
    const last = exportFrameTimeMs(exportFrameIndexAtOrAfter(end, project.fps) - 1, project.fps);
    if (first >= end || last < first) continue;
    const label = owner.name + ' · 握点／前后遮挡';
    // Review the exact held interval and any action of this hand's owner
    // overlapping it, never unrelated actors or unrelated dialogue.
    add(label + '（挂接起）', first);
    add(label + '（挂接尾）', last);
    const actionRanges: Array<{ start: number; end: number }> = [];
    for (const event of shot.timelineEvents) {
      if (event.layerId !== owner.id || event.type !== 'character-action' ||
          event.startMs >= end || event.endMs <= start) continue;
      const from = firstExportFrameTimeAtOrAfter(Math.max(start, event.startMs), project.fps);
      const to = exportFrameTimeMs(exportFrameIndexAtOrAfter(Math.min(end, event.endMs), project.fps) - 1, project.fps);
      if (from <= to) {
        add(label + '（动作起）', from); add(label + '（动作尾）', to);
        actionRanges.push({ start: Math.max(start, event.startMs), end: Math.min(end, event.endMs) });
      }
    }
    // No owner rewrites or fallback grip: use the same hand mapping and visible
    // palm proof as native contact authoring. A locked owner is read-only here.
    if (!hand) {
      if (enforceCalibration) return { frames: [], blocked: '无法核对挂接的是实际手部，请在原挂接入口检查，保留原道具。' };
      issues.add('挂接部件尚不能核实为手部');
      continue;
    }
    const samples = new Map<number, { verified: boolean; visible: boolean }>();
    const sample = (ms: number) => {
      const previous = samples.get(ms);
      if (previous) return previous;
      let result = { verified: false, visible: false };
      try {
        const evaluated = evaluateShotAtTime(shot, ms, project).layers;
        const held = evaluated.find(row => row.id === layer.id);
        const performer = evaluated.find(row => row.id === owner.id);
        // Use the formal projected artwork rectangle (including registration)
        // only for definite outside exclusion, never as pixel-visibility proof.
        const outside = !!held && propCopyOutsideFrame(project, shot, ms, held);
        const visible = !!held && held.visible && held.opacity > 0 && !held.control &&
          isDrawableStageLayer(held) && !outside && !!performer && performer.visible &&
          performer.opacity > 0 && !performer.control && isDrawableStageLayer(performer);
        result = { visible, verified: !!held && !held.parentAttachmentFallback && !held.parentSpaceUnavailable && !!performer &&
          (held.effectiveDepth ?? 0) === (performer.effectiveDepth ?? 0) &&
          (!held.visible || held.opacity <= 0 || (performer.visible && !!hand.partId &&
            hasVisibleMappedPalm(project, shot, performer, hand.partId, ms))) };
      } catch (error) { if (enforceCalibration) throw error; }
      samples.set(ms, result);
      return result;
    };
    for (const ms of [first, last]) {
      if (!sample(ms).verified) {
        if (enforceCalibration) return { frames: [], blocked: '原握持在该动作区间无法核对，请保留原道具。' };
        issues.add('原握持在该动作区间尚不能核实');
      }
    }
    // A hidden prop's two endpoints are not a usable visual comparison.
    // Keep existing review locations; look for a visible native sample within
    // each affected action (or attachment when there is no action). Split the
    // candidate interval at authored visibility/opacity changes rather than
    // evaluating every frame on the common path.
    const appearanceBoundaries = shot.timelineEvents.flatMap(event =>
      (event.layerId === layer.id || event.layerId === owner.id) &&
      (event.type === 'visibility' || event.type === 'opacity') ? [event.startMs, event.endMs] : []);
    for (const range of actionRanges.length ? actionRanges : [{ start, end }]) {
      const usable = (ms: number) => {
        if (ms < range.start || ms >= range.end) return false;
        const observed = sample(ms);
        return observed.visible && observed.verified;
      };
      if (frames.some(frame => usable(frame.timeMs))) continue;
      const cuts = [...new Set([range.start, range.end, ...appearanceBoundaries.filter(ms =>
        ms > range.start && ms < range.end)])].sort((a, b) => a - b);
      const candidates = cuts.slice(0, -1).flatMap((from, i) => {
        const to = cuts[i + 1]!;
        const startFrame = firstExportFrameTimeAtOrAfter(from, project.fps);
        const endFrame = exportFrameTimeMs(exportFrameIndexAtOrAfter(to, project.fps) - 1, project.fps);
        if (startFrame >= to || endFrame < startFrame) return [];
        return [firstExportFrameTimeAtOrAfter((from + to) / 2, project.fps), startFrame, endFrame]
          .filter(ms => ms >= from && ms < to);
      });
      let visibleFrame = [...new Set(candidates)].find(usable);
      // Motion and camera projection can bring the prop into view between
      // authored visibility keys. Only search the overlap on a fast-path miss.
      if (visibleFrame === undefined) {
        const stop = exportFrameIndexAtOrAfter(range.end, project.fps);
        for (let frame = exportFrameIndexAtOrAfter(range.start, project.fps); frame < stop; frame++) {
          const time = exportFrameTimeMs(frame, project.fps);
          if (usable(time)) { visibleFrame = time; break; }
        }
      }
      if (visibleFrame !== undefined) add(label + '（可见对照）', visibleFrame);
      else issues.add('未找到可核对的道具可见画格');
    }
  }
  return { frames: frames.sort((a, b) => a.timeMs - b.timeMs),
    ...(issues.size && { notice: [...issues].join('；') + '。需人工核对；直接换图保留原握点、挂接和深度。' }) };
}

/** Only ordinary image instances and exactly matched bitmap parts are editable here.
 * Scope remains native Shot data; definitions, alternate Takes, and protected Shots never change. */
export function planShotArtworkReturn(project: Project, input: ShotArtworkReturnInput, shotId?: string, reportShotIds?: readonly string[]) {
  const requested = reportShotIds && new Set(reportShotIds);
  if (requested && (shotId || requested.size !== reportShotIds!.length || !requested.size ||
      [...requested].some(id => !project.shots.some(shot => shot.id === id)))) {
    throw new Error('请选择存在且不重复的影响检查镜头。');
  }
  const original = artwork(project, input.originalAssetId);
  const replacement = artwork(project, input.replacementAssetId);
  if (original.id === replacement.id || original.sha256 === replacement.sha256) {
    throw new Error('请选不同内容的新画稿。');
  }
  if (input.comicChoice) {
    const target = input.targets?.[0];
    const shot = project.shots.find(row => row.id === shotId);
    const layer = shot?.layers.find(row => row.id === target?.layerId);
    if (!shot || input.targets?.length !== 1 || target?.partId || layer?.source.kind !== 'asset' || layer.source.assetId !== original.id)
      throw Error('换梗只可选择本镜头的一张明确原画图层。');
    for (const asset of [original, replacement]) {
      if (readImageSourceEvidence(project, asset.id, 'project-use').status !== 'allowed')
        throw Error('原梗和替代图都需当前工程确切图片版本的使用许可。');
    }
    // Reuse the same native trigger/restore and independent layer guard as
    // the no-gag version; this pure check never writes a visibility event.
    rehearseComicPerfCue(project, shot.id, { cue: input.comicChoice.cue,
      target: { kind: 'visibility', layerId: layer.id, visible: false } });
    const line = shot.dialogues.find(row => row.id === input.comicChoice!.cue.dialogueId)!;
    const first = firstExportFrameTimeAtOrAfter(line.startMs, project.fps);
    const trigger = frameTimeMs(frameIndexForTimeMs(first, project.fps) + input.comicChoice.cue.offsetFrames, project.fps);
    if (!evaluateShotAtTime(shot, trigger, project).layers.find(row => row.id === layer.id)?.visible)
      throw Error('指定触发帧的原梗并未显示；请另选可见区间。');
  }
  const key = (layerId: string, partId?: string) => layerId + '/' + (partId ?? '');
  const selected = input.targets && new Set(input.targets.map(({ layerId, partId }) => key(layerId, partId)));
  if (input.targets && selected?.size !== input.targets.length) throw new Error('画稿换源项不能重复。');
  const selectedForEdit = (layerId: string, partId?: string) => shotId && (!selected || selected.has(key(layerId, partId)));
  const references = shotId ? undefined : scanAssetReferences(project, original.id);
  const rows: { shotId: string; shotName: string; layerId: string; label: string; partId?: string; blocked?: string; reviewNotice?: string; reviewFrames?: { label: string; timeMs: number }[] }[] = [];
  let candidate = project;
  for (const shot of project.shots) {
    if (shotId && shot.id !== shotId || requested && !requested.has(shot.id)) continue;
    const shotBlock = artworkReturnShotBlock(project, shot) ?? (input.calibration &&
      ((project.editorialSequences ?? []).flatMap(sequence => sequence.occurrences.filter(row => row.shotId === shot.id)).length > 1 ||
        project.shotTakes?.some(set => set.shotId === shot.id)) ? '此源镜头有多次出场或独立演法；请先在作品序列为此出场独立复制，再校准新画稿' : undefined);
    for (const layer of shot.layers) {
      const owner = { shotId: shot.id, shotName: shot.name, layerId: layer.id };
      const layerBlock = shotBlock ?? (layer.locked ? '已锁定，请先解锁' : undefined);
      if (layer.source.kind === 'asset' && layer.source.assetId === original.id) {
        let registration = layer.source.artworkRegistration;
        let calibrationError: string | undefined;
        if (input.calibration) {
          try { registration = registerArtwork(original, replacement, input.calibration, registration); }
          catch (error) { calibrationError = error instanceof Error ? error.message : '校准不可用'; }
        }
        // Equal raster dimensions preserve the existing registration, not the
        // silhouette. Offer the same exact attached-hand review for ordinary
        // direct replacements; keep independent/linked contact owners on their
        // established path. These are comparison locations, not pixel/occlusion
        // certificates: the actual artwork still needs the director's review.
        const directOrdinary = original.width === replacement.width && original.height === replacement.height &&
          !hasIndependentHeldContact(layer);
        const heldReview = (input.calibration || directOrdinary) && !layerBlock && !calibrationError
          ? attachedPropReview(project, shot, layer, replacement, registration, !!input.calibration) : undefined;
        const blocked = layerBlock ?? (layer.id === shot.backgroundLayerId || layer.localProp || layer.visualPlaceholder || layer.pinWarp || layer.particleEmitter
          || (input.calibration && (layer.visualEffects || layer.effectStack?.length || layer.maskTargets?.length || shot.layers.some(row => row.maskTargets?.includes(layer.id))))
          ? '有独立图像约束，请在原编辑入口换源'
          : calibrationError ?? (!input.calibration && (original.width !== replacement.width || original.height !== replacement.height) ? '新图尺寸不同；请校准握点与朝向' : heldReview?.blocked));
        const handoff = layer.contactPasses?.flatMap(pass => {
          const timing = readHandoffTiming(project, shot, layer, pass);
          if (!timing) return [];
          if (timing.releaseMode === 'place') {
            const frames = new Map<number, string>();
            for (const { label, frame } of handoffCheckpoints(timing)) {
              const ms = frameTimeMs(frame);
              if (ms < shot.durationMs) frames.set(ms, [frames.get(ms), label].filter(Boolean).join(' · '));
            }
            return [...frames].map(([timeMs, label]) => ({ timeMs, label }));
          }
          return [{ label: '握住', timeMs: frameTimeMs(timing.first.graspFrame) },
            { label: '转交/旋转', timeMs: frameTimeMs(timing.leadSwitchFrame ?? timing.second.graspFrame) },
            { label: '放开', timeMs: frameTimeMs(Math.max(timing.first.releaseFrame, timing.second.releaseFrame)) },
            { label: '飞行终点', timeMs: frameTimeMs(timing.flightEndFrame) }].filter(frame => frame.timeMs < shot.durationMs);
        });
        const reviewFrames = [...(handoff ?? []), ...(heldReview?.frames ?? [])];
        rows.push({ ...owner, label: layer.name, blocked, ...(heldReview?.notice && { reviewNotice: heldReview.notice }),
          ...(reviewFrames.length && { reviewFrames }) });
        if (!blocked && selectedForEdit(layer.id)) candidate = ProjectSchema.parse({ ...candidate,
          shots: candidate.shots.map(s => s.id !== shot.id ? s : { ...s, layers: s.layers.map(l =>
            l.id !== layer.id ? l : { ...l, source: { kind: 'asset', assetId: replacement.id, ...(registration && { artworkRegistration: registration }) } }) }) });
        continue;
      }
      if (layer.source.kind !== 'character') continue;
      const character = resolveLayerCharacter(project, layer);
      if (character?.mode !== 'adaptive-parts') continue;
      const changed: string[] = [];
      const proposal = new Map<string, ReturnType<typeof planCharacterAppearance>>();
      for (const part of character.parts) {
        const source = resolveCharacterPartVisualSource(part);
        if (source.kind !== 'image' || source.assetId !== original.id) continue;
        const { blocked, effect } = inspectShotCharacterArtworkSlot(project, shot, layer, character, part, replacement.id,
          layerBlock ?? (input.calibration ? '此校准仅适用于普通图层；请在角色部件入口配准' : undefined));
        if (effect && selectedForEdit(layer.id, part.partId)) {
          changed.push(part.partId);
          proposal.set(part.partId, effect);
        }
        rows.push({ ...owner, partId: part.partId, label: layer.name + ' / ' + (part.displayName ?? '部件 ' + (part.drawOrder + 1)), blocked });
      }
      if (changed.length) {
        candidate = changed.length === 1 && candidate === project ? proposal.get(changed[0]!)!.project
          : planCharacterAppearance(candidate, { characterId: character.id,
            scope: { kind: 'instance', shotId: shot.id, layerId: layer.id },
            choices: changed.map(partId => ({ slot: { kind: 'part', partId }, assetId: replacement.id })) }).project;
      }
    }
  }
  if (shotId && selected) {
    const eligible = new Set(rows.filter(row => !row.blocked).map(row => key(row.layerId, row.partId)));
    if ([...selected].some(id => !eligible.has(id))) throw new Error('部分指定位置已变化或不兼容；请重新检查影响。');
  }
  const covered = new Set(rows.map(row => row.shotId));
  const referenceOnly = shotId ? [] : project.shots.flatMap(shot => (!requested || requested.has(shot.id)) && !covered.has(shot.id) &&
    projectShotAssetClosure(project, shot.id)?.assetIds.has(original.id) ? [{ shotId: shot.id, shotName: shot.name }] : []);
  return { project: candidate, rows, referenceOnly, dimensions: { old: [original.width, original.height], new: [replacement.width, replacement.height] },
    referenceCount: references?.length };
}

/** One exact, bounded native rehearsal variant. No writes or best-version
 * inference here; protected/conflicted rows stay in the surrounding impact
 * report and the existing start/confirm transaction rechecks every target. */
export function groupArtworkReturnMatches(
  rows: ReturnType<typeof planShotArtworkReturn>['rows'],
  input: Omit<ShotArtworkReturnInput, 'comicChoice'>,
) {
  const { targets: requested, ...artwork } = input;
  // Explicit layer/part identities are a selection, never a hint to expand
  // to every matching occurrence. Reused identities across Shots require
  // the caller to narrow the scope; unknown selections cannot become writes.
  const selectedRows = requested ? requested.map(target => {
    const matches = rows.filter(row => row.layerId === target.layerId && row.partId === target.partId);
    if (!matches.length) throw new Error('指定位置已不存在或不再使用本次原画，请重新检查影响。');
    if (matches.length > 1) throw new Error('指定位置对应多个镜头，请缩小镜头范围。');
    return matches[0]!;
  }) : rows;
  const targets = new Map<string, { layerId: string; partId?: string }[]>();
  let blockedCount = 0;
  for (const row of selectedRows) {
    if (row.blocked) { blockedCount++; continue; }
    const matches = targets.get(row.shotId) ?? [];
    if (!matches.some(target => target.layerId === row.layerId && target.partId === row.partId)) {
      matches.push({ layerId: row.layerId, ...(row.partId && { partId: row.partId }) });
    }
    targets.set(row.shotId, matches);
  }
  const shotIds = [...targets.keys()];
  const matchCount = [...targets.values()].reduce((count, matches) => count + matches.length, 0);
  // Existing native rehearsal schema caps each variant at 32 Shot IDs and
  // 128 explicit targets per operation. Never truncate the selected set.
  const status = !matchCount ? 'no-match' : targets.size > 32 || [...targets.values()].some(matches => matches.length > 128)
    ? 'split-required' : 'ready';
  const operations = status === 'ready' ? [...targets].map(([id, matches]) => ({
    name: 'shot.artwork-return' as const, shotId: id, input: { ...artwork, targets: matches },
  })) : [];
  return { status, shotIds, matchCount, blockedCount, operations, budget: { maxShots: 32, maxTargetsPerShot: 128 } };
}

/** The impact list and the actual comparison must prove the same single-Part delta. */
export function shotArtworkComparisonProblem(project: Project, result: Project, shotId: string,
  target: { layerId: string; partId: string }, artwork: Pick<ShotArtworkReturnInput, 'originalAssetId' | 'replacementAssetId'>) {
  const shot = project.shots.find(row => row.id === shotId);
  const layer = shot?.layers.find(row => row.id === target.layerId);
  const after = result.shots.find(row => row.id === shotId)?.layers.find(row => row.id === target.layerId);
  const edit = after?.characterAppearance?.partImages?.[target.partId];
  if (!layer || edit?.kind !== 'image' || edit.assetId !== artwork.replacementAssetId) {
    return '没有可独立试演的认可版画稿。';
  }
  const character = resolveLayerCharacter(project, layer);
  const part = character?.mode === 'adaptive-parts' && character.parts.find(row => row.partId === target.partId);
  const original = part && resolveCharacterPartVisualSource(part);
  if (!original || original.kind !== 'image' || original.assetId !== artwork.originalAssetId) {
    return '没有可独立试演的认可版画稿。';
  }
  const motion = layer.shotMotion;
  const basis = motion?.adaptiveBasis;
  const parts = basis?.parts.map(reference =>
    reference.target.layerId === target.layerId && reference.target.partId === target.partId &&
    stableReceiptJson(reference.visualSource) === stableReceiptJson(original)
      ? { ...reference, visualSource: edit } : reference);
  const expectedLayer = { ...layer,
    characterAppearance: { ...layer.characterAppearance,
      partImages: { ...layer.characterAppearance?.partImages, [target.partId]: edit } },
    ...(motion && basis && parts ? { shotMotion: { ...motion, adaptiveBasis: { ...basis, parts } } } : {}),
  };
  const expected = { ...project, updatedAt: result.updatedAt, shots: project.shots.map(row => row !== shot ? row :
    { ...row, layers: row.layers.map(entry => entry === layer ? expectedLayer : entry) }) };
  if (stableReceiptJson(expected) !== stableReceiptJson(result)) {
    return '该画稿会牵连动作或其他部件，不能单独试演。原镜保留。';
  }
}

/** A frozen action reference may follow its own replaced Part art, not its
 * tracks, geometry, other Parts, or independently authored appearance.
 */
export function planReadOnlyShotArtworkComparison(project: Project, shotId: string,
  target: { layerId: string; partId: string }, artwork: Pick<ShotArtworkReturnInput, 'originalAssetId' | 'replacementAssetId'>): Project {
  const result = planShotArtworkReturn(project, { ...artwork, targets: [target] }, shotId).project;
  const problem = shotArtworkComparisonProblem(project, result, shotId, target, artwork);
  if (problem) throw new Error(problem);
  return result;
}
