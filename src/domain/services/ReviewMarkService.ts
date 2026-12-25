import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { stableReceiptJson } from '../scene/stable-receipt-json';
import { frameIndexForTimeMs, frameTimeMs } from '../timeline/frame-grid';
import { prepareShotCamera, resolveLayerCameraTransform } from '../shot-camera';
import { multiplyAffineMatrices, projectAffinePoint } from '../../shared/affine-matrix';
import { resolveVisualWorldMatrix } from '../layout/layerAlignDistribute';
import { resolveLayerVisualParts, transformPointByVisualPart } from '../selectors/visualParts';
import { editorialClock, editorialView } from '../selectors/editorialClock';
import { sequenceSubtitleCaptions } from './EditorialPresentationService';
import { mapProjectTime } from '../selectors/projectTime';
import { exportFrameTimeMs } from '../timeline/frame-grid';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix } from '../layer-parent-space';
import type { Project } from '../models/project';
import { ReviewMarkSchema, type ReviewMark, type OcclusionPictureReference } from '../models/reviewMark';
import type { Shot } from '../models/shot';
import { describeStageLayerTarget, konvaTransformToMatrix, resolveStagePickOccurrence, stagePickTakeId, verifyStagePickTarget, type StagePickToken } from './StagePickService';

type ReviewEdit =
  | (Pick<ReviewMark, 'tool' | 'points' | 'timeMs' | 'range' | 'camera' | 'occurrence' | 'text'> & { action: 'add'; layerId?: string })
  | { action: 'recognize-occlusion'; id: string; retainedPicture?: OcclusionPictureReference }
  | { action: 'record-visible-hand'; id: string; retainedPicture: OcclusionPictureReference }
  | { action: 'record-problem'; id: string; retainedPicture: OcclusionPictureReference }
  | { action: 'text'; id: string; text: string }
  | { action: 'target'; id: string; layerId: string }
  | { action: 'remove'; id: string };

function position(project: Project, shot: Shot, timeMs: number, layerId: string) {
  const layer = evaluateShotAtTime(shot, timeMs, project).layers.find(row => row.id === layerId);
  if (!layer) return null;
  const matrix = evaluatedLayerWorldMatrix(layer);
  return { x: matrix.tx, y: matrix.ty };
}

function resolveShotForMark(project: Project, shot: Shot, occurrence: ReviewMark['occurrence']) {
  if (!occurrence) return shot;
  return resolveStagePickOccurrence(project, shot.id, occurrence).shot;
}

/** Resolve by identity, never by a similar name or a nearby drawing. */
export function reviewPosition(project: Project, shot: Shot, mark: ReviewMark) {
  let activeShot = shot;
  if (mark.occurrence) {
    try { activeShot = resolveShotForMark(project, shot, mark.occurrence); }
    catch { return { status: 'missing', current: null }; }
  }
  if (mark.timeMs > activeShot.durationMs) return { status: 'outside-shot', current: null };
  if (!mark.target) return { status: 'stage', current: null };
  const current = position(project, activeShot, mark.timeMs, mark.target.layerId);
  if (!current) return { status: 'missing', current };
  const delta = { x: current.x - mark.target.position.x, y: current.y - mark.target.position.y };
  return { status: 'linked', current, delta, moved: Math.hypot(delta.x, delta.y) > 1e-6 };
}

export function createPickedReviewMark(project: Project, shotId: string, instanceId: number, pick: StagePickToken, text: string) {
  const { layerId, timeMs, throughCamera } = pick;
  const { description } = describeStageLayerTarget({ project, shotId, layerId, timeMs, throughCamera, location: pick });
  const { occurrence, editablePivot } = description;
  const check = verifyStagePickTarget(project, pick, {
    projectId: project.id, instanceId, shotId, layerId, timeMs, throughCamera,
    sequenceId: occurrence?.sequenceId, occurrenceId: occurrence?.occurrenceId,
    takeId: stagePickTakeId(project, shotId, occurrence),
  });
  if (!check.valid) throw new Error('点选目标已变化，请重新点选后再批注。');
  const { x, y } = editablePivot.stage;
  const radius = Math.min(project.width, project.height) / 16;
  const next = editReviewMarks(project, shotId, {
    action: 'add', tool: 'ellipse', timeMs, layerId, text, camera: throughCamera,
    points: [{ x: x - radius, y: y - radius }, { x: x + radius, y: y + radius }],
    occurrence: occurrence && { sequenceId: occurrence.sequenceId, occurrenceId: occurrence.occurrenceId, takeId: occurrence.takeId },
  });
  const mark = next.shots.find(row => row.id === shotId)?.reviewMarks?.at(-1);
  if (next === project || !mark) throw new Error('无法在所选位置创建批注。');
  return { project: next, value: mark };
}

// Bind author intent to native registered inputs, never infer a visible
// pixel from this receipt. Unknown formats remain explicitly unverified.
function occlusionRegistration(project: Project, source: Shot, mark: ReviewMark, retainedPicture?: OcclusionPictureReference,
  onMedia?: (frame: number, assetIds: readonly string[]) => void) {
  if (!mark.occurrence || !mark.target || !['ellipse', 'box'].includes(mark.tool)) return;
  let resolved: ReturnType<typeof resolveStagePickOccurrence>;
  try { resolved = resolveStagePickOccurrence(project, source.id, mark.occurrence); } catch { return; }
  const { shot, occurrence } = resolved;
  if (!occurrence || occurrence.takeId !== mark.occurrence.takeId ||
      occurrence.reverse || occurrence.rate !== 1 || !shot.layers.some(layer => layer.id === mark.target!.layerId)) return;
  const inMs = occurrence.sourceInMs, outMs = Math.min(occurrence.sourceOutMs, shot.durationMs);
  const start = mark.range?.startMs ?? mark.timeMs;
  const end = mark.range?.endMs ?? mark.timeMs + 1;
  if (start < inMs || end > outMs) return;
  let first = frameIndexForTimeMs(mark.range ? start : inMs, project.fps);
  if (frameTimeMs(first, project.fps) < (mark.range ? start : inMs)) first++;
  let last = frameIndexForTimeMs(mark.range ? end : outMs, project.fps);
  if (frameTimeMs(last, project.fps) >= (mark.range ? end : outMs)) last--;
  if (!mark.range && first <= last) {
    first = last = Math.max(first, Math.min(last, frameIndexForTimeMs(mark.timeMs, project.fps)));
  }
  if (last < first || last - first + 1 > 24) return;
  const frames = Array.from({ length: last - first + 1 }, (_, i) => first + i);
  if (retainedPicture) {
    const p = retainedPicture, bounds = markBounds(mark);
    const actualTake = stagePickTakeId(project, source.id, occurrence);
    const mapped = mapProjectTime(editorialView(project, occurrence.sequenceId), p.timeMs);
    if (p.projectId !== project.id || p.shotId !== source.id || p.sequenceId !== occurrence.sequenceId ||
      p.occurrenceId !== occurrence.occurrenceId || p.takeId !== actualTake || !mark.camera || mark.tool !== 'box' ||
      !bounds || stableReceiptJson(bounds) !== stableReceiptJson(p.region) ||
      ![p.subjectLayerId, p.occluderLayerId].includes(mark.target.layerId) || mapped.occurrenceId !== p.occurrenceId ||
      mapped.transition || mapped.shot?.id !== source.id || mapped.shotLocalTimeMs !== p.sourceTimeMs ||
      exportFrameTimeMs(p.frame, project.fps) !== p.timeMs || !frames.some(frame => frameTimeMs(frame, project.fps) === p.sourceTimeMs)) return;
  }

  const digest = (value: unknown) => bytesToHex(sha256(stableReceiptJson(value)));
  const authoring = { projectId: project.id, shotId: source.id, occurrence: {
    sequenceId: occurrence.sequenceId, occurrenceId: occurrence.occurrenceId, takeId: occurrence.takeId,
    sourceInMs: occurrence.sourceInMs, sourceOutMs: occurrence.sourceOutMs, rate: 1 as const,
  }, markId: mark.id, target: mark.target, points: mark.points, tool: mark.tool as 'ellipse' | 'box',
    timeMs: mark.timeMs, range: mark.range, camera: Boolean(mark.camera), fps: project.fps, width: project.width, height: project.height };
  const scope = digest(authoring);
  const occurrences = project.editorialSequences?.find(row => row.id === occurrence.sequenceId)?.occurrences ?? [];
  const index = occurrences.findIndex(row => row.id === occurrence.occurrenceId);
  const raw = occurrences[index];
  // A camera/scene dependency or unsupported drawing path cannot earn a
  // reusable registration on the strength of a geometric mark.
  const supported = !!raw && !raw.transitionIn && !raw.dialogueOffsetMs && !shot.sharedSceneLink &&
    !occurrences[index + 1]?.transitionIn && !shot.layers.some(layer => layer.source.kind !== 'asset' ||
      layer.maskTargets !== undefined || layer.pinWarp || layer.particleEmitter || layer.effectStack?.length ||
      layer.visualEffects || layer.adjustment || layer.parentLayerId || layer.parentKeys?.length);
  const view = retainedPicture && editorialView(project, occurrence.sequenceId);
  const span = view && editorialClock(view).spans.find(row => row.occurrence?.id === occurrence.occurrenceId);
  const cameraAt = prepareShotCamera(project, shot, 'static');
  const alternativeCameraAt = prepareShotCamera(project, shot, 'speaker-focus');
  return { evidence: 'author-intent-registration' as const, scope, authoring, pixelEvidence: 'unknown' as const,
    ...(retainedPicture && { retainedPicture }),
    frames: frames.map(frame => {
      if (!supported) return { frame, digest: null };
      const timeMs = frameTimeMs(frame, project.fps);
      let layers = evaluateShotAtTime(shot, timeMs, project).layers;
      // Only a retained native proof opts into the narrower dependency. Old
      // author-only registrations keep their original comparison semantics.
      if (retainedPicture) {
        // The rigid contour proof excludes dialogue, timeline events and
        // sequence captions. Geometry alone cannot certify these draw paths.
        // Check the source frame and the exact occurrence's output clock;
        // discrete/held events can keep affecting the picture after endMs.
        if (!view || !span) return { frame, digest: null };
        const outputTimeMs = retainedPicture.sourceTimeMs === timeMs ? retainedPicture.timeMs
          : span.startMs + timeMs - span.sourceInMs;
        const active = (range: { startMs: number; endMs: number }) => range.startMs <= timeMs && timeMs < range.endMs;
        if (shot.dialogues.some(line => active(line) || (line.subtitleWindow && active(line.subtitleWindow))) ||
          shot.timelineEvents.some(event => event.type !== 'shake' && event.startMs <= timeMs) ||
          sequenceSubtitleCaptions(view, outputTimeMs)?.length) return { frame, digest: null };
        const shakes = shot.timelineEvents.filter((event): event is Extract<Shot['timelineEvents'][number], { type: 'shake' }> =>
          event.type === 'shake' && event.startMs <= timeMs && timeMs <= event.endMs);
        // Only rigid translation without other motion or camera dependencies
        // admits a spatial shake exclusion. Otherwise retain unknown.
        if (shakes.length && (shot.dialogues.length || shot.layers.some(row => row.proceduralMotion || row.shotMotion) ||
          shakes.some(event => !layers.some(layer => layer.id === event.layerId)))) return { frame, digest: null };
        const { region, subjectLayerId, occluderLayerId } = retainedPicture;
        layers = layers.filter(layer => {
          if ([subjectLayerId, occluderLayerId].includes(layer.id)) return true;
          try {
            const visual = resolveLayerVisualParts(project, shot, layer, timeMs, undefined, { omitTemporalEffects: true });
            if (visual.kind !== 'ordinary-image' || visual.parts.length !== 1 || visual.history?.length ||
              visual.adjustedEffects?.length || visual.explicitCompositionCrop) return true;
            const part = visual.parts[0]!;
            if (part.flaGraphic || part.imageTransform || part.bitmapSkin || part.vectorSkin || part.nestedGroup ||
              part.particleBatch || part.compositionClips?.length) return true;
            const rect = part.localRect;
            const localShakes = shakes.filter(event => event.layerId === layer.id);
            // Shake is additive, bounded by the sum of amplitudes. Measured
            // around the already shaken sample, twice that bound includes
            // every phase even when multiple shakes overlap.
            const dx = 2 * localShakes.reduce((sum, event) => sum + event.amplitudeX, 0);
            const dy = 2 * localShakes.reduce((sum, event) => sum + event.amplitudeY, 0);
            // Two-pixel support margin; no claim for near-edge interpolation.
            return [cameraAt(timeMs), alternativeCameraAt(timeMs)].some(camera => {
              const view = resolveLayerCameraTransform(layer, camera, project.width, project.height);
              if (!view) return true;
              const cameraMatrix = konvaTransformToMatrix(view);
              const matrix = multiplyAffineMatrices(cameraMatrix, resolveVisualWorldMatrix(layer, visual));
              const marginX = 2 + Math.abs(cameraMatrix.a) * dx + Math.abs(cameraMatrix.c) * dy;
              const marginY = 2 + Math.abs(cameraMatrix.b) * dx + Math.abs(cameraMatrix.d) * dy;
              const corners = [{ x: rect.x, y: rect.y }, { x: rect.x + rect.width, y: rect.y },
                { x: rect.x, y: rect.y + rect.height }, { x: rect.x + rect.width, y: rect.y + rect.height }]
                .map(point => projectAffinePoint(matrix, transformPointByVisualPart(point, part)));
              return !(Math.max(...corners.map(point => point.x)) + marginX < region.x ||
                Math.min(...corners.map(point => point.x)) - marginX > region.x + region.width ||
                Math.max(...corners.map(point => point.y)) + marginY < region.y ||
                Math.min(...corners.map(point => point.y)) - marginY > region.y + region.height);
            });
          } catch { return true; }
        });
        if (shakes.some(event => layers.some(layer => layer.id === event.layerId))) return { frame, digest: null };
      }
      const media = layers.map(layer => project.assets.find(asset => asset.id === layer.assetId));
      if (media.some(asset => asset?.kind !== 'image' || !asset.sha256 || asset.flaGraphicFrame ||
          !['image/png', 'image/jpeg', 'image/webp', 'image/bmp'].includes(asset.mimeType))) return { frame, digest: null };
      onMedia?.(frame, media.map(asset => asset!.id));
      return { frame, digest: digest({ camera: cameraAt(timeMs), alternateLegacyCamera: alternativeCameraAt(timeMs), layers,
        media: media.map(asset => asset && { id: asset.id, sha256: asset.sha256, relativePath: asset.relativePath,
          kind: asset.kind, mimeType: asset.mimeType, width: asset.kind === 'image' ? asset.width : undefined, height: asset.kind === 'image' ? asset.height : undefined }) }) };
    }),
  };
}

function markBounds(mark: ReviewMark) {
  if (mark.points.length !== 2) return;
  const [a, b] = mark.points;
  const x = Math.min(a!.x, b!.x), y = Math.min(a!.y, b!.y);
  const width = Math.abs(a!.x - b!.x), height = Math.abs(a!.y - b!.y);
  return { x, y, width, height };
}
export function canAttachOcclusionPicture(project: Project, shot: Shot, mark: ReviewMark, picture: OcclusionPictureReference) {
  return !!occlusionRegistration(project, shot, mark, picture)?.frames.some(row =>
    frameTimeMs(row.frame, project.fps) === picture.sourceTimeMs && row.digest);
}

export function intentionalOcclusionStatus(project: Project, shot: Shot, mark: ReviewMark) {
  const saved = mark.intentionalOcclusion?.at(-1);
  if (!saved) return;
  const current = occlusionRegistration(project, shot, mark, saved.retainedPicture);
  return saved.frames.map(row => {
    const now = current?.scope === saved.scope ? current.frames.find(frame => frame.frame === row.frame) : undefined;
    return { frame: row.frame, pixelEvidence: 'unknown' as const,
      ...(saved.retainedPicture && frameTimeMs(row.frame, project.fps) === saved.retainedPicture.sourceTimeMs && { historicalPicture: saved.retainedPicture }),
      status: current && current.scope !== saved.scope ? 'needs-review' as const
      : !row.digest || !now?.digest ? 'unknown' as const
      : now.digest === row.digest ? 'registration-unchanged' as const : 'needs-review' as const };
  });
}

export function editReviewMarks(project: Project, shotId: string, edit: ReviewEdit): Project {
  const shot = project.shots.find(row => row.id === shotId);
  if (!shot) return project;
  const original = shot.reviewMarks ?? [];
  let reviewMarks: ReviewMark[];
  if (edit.action === 'add') {
    const { timeMs, points, tool, range, layerId, camera, occurrence } = edit;
    const first = points[0];
    const resolvedShot = resolveShotForMark(project, shot, occurrence);
    if (timeMs > resolvedShot.durationMs || !first || !points.some(p => p.x !== first.x || p.y !== first.y)) return project;
    const layer = resolvedShot.layers.find(row => row.id === layerId);
    const origin = layer && position(project, resolvedShot, timeMs, layer.id);
    if (layerId && !origin) return project;
    const mark = ReviewMarkSchema.parse({ id: crypto.randomUUID(), tool, timeMs, points,
      ...(edit.text && { text: edit.text }),
      ...(range && { range }), ...(camera && { camera }), ...(occurrence && { occurrence }),
      ...(layer && origin && { target: { layerId: layer.id, name: layer.name, position: origin } }),
    });
    reviewMarks = [...original, mark];
  } else {
    const found = original.find(mark => mark.id === edit.id);
    if (!found) return project;
    if (edit.action === 'recognize-occlusion') {
      const expectedTake = edit.retainedPicture && found.occurrence
        ? resolveStagePickOccurrence(project, shotId, found.occurrence).occurrence?.takeId
        : stagePickTakeId(project, shotId);
      if (found.occurrence?.takeId !== expectedTake) throw Error('请先切换到所选演法。');
      const registration = occlusionRegistration(project, shot, found, edit.retainedPicture);
      if (!registration || edit.retainedPicture && !registration.frames.some(row => frameTimeMs(row.frame, project.fps) === edit.retainedPicture!.sourceTimeMs && row.digest)) throw Error('请选择具体出场、眼框及有效帧段（单次最多24帧）。');
      const previous = found.intentionalOcclusion ?? [];
      if (previous.length && stableReceiptJson(previous.at(-1)) === stableReceiptJson(registration)) return project;
      if (previous.length >= 16) throw Error('该批注已保留16次记录，请新建批注以保留历史。');
      const updated = ReviewMarkSchema.parse({ ...found, intentionalOcclusion: [...previous, registration] });
      reviewMarks = original.map(mark => mark === found ? updated : mark);
    } else if (edit.action === 'record-problem') {
      const picture = edit.retainedPicture;
      const registration = occlusionRegistration(project, shot, found, picture);
      if (!registration || !registration.frames.some(row => frameTimeMs(row.frame, project.fps) === picture.sourceTimeMs &&
        (row.digest || picture.unknownPixels === picture.region.width * picture.region.height)))
        throw Error('无法核对当前出场的原始画格与批注。');
      const updated = ReviewMarkSchema.parse({ ...found, retainedProblem: { ...registration, evidence: 'author-observed-problem-registration', retainedPicture: picture } });
      if (stableReceiptJson(found) === stableReceiptJson(updated)) return project;
      reviewMarks = original.map(mark => mark === found ? updated : mark);
    } else if (edit.action === 'record-visible-hand') {
      const picture = edit.retainedPicture;
      const registration = occlusionRegistration(project, shot, found, picture);
      if (!registration || picture.regionKind !== 'hand' || picture.unknownPixels || picture.coveredPixels ||
        !picture.exposedPixels || picture.subjectLayerId !== found.target?.layerId ||
        !registration.frames.some(row => frameTimeMs(row.frame, project.fps) === picture.sourceTimeMs && row.digest))
        throw Error('只有实际留档完全可见的手框可用于握点返工；该标记不可核对。');
      const updated = ReviewMarkSchema.parse({ ...found, visibleHand: { ...registration, evidence: 'author-visible-hand-registration', retainedPicture: picture } });
      if (stableReceiptJson(found) === stableReceiptJson(updated)) return project;
      reviewMarks = original.map(mark => mark === found ? updated : mark);
    } else if (edit.action === 'remove') reviewMarks = original.filter(mark => mark !== found);
    else if (edit.action === 'target') {
      const resolvedShot = resolveShotForMark(project, shot, found.occurrence);
      const layer = resolvedShot.layers.find(row => row.id === edit.layerId);
      const origin = layer && position(project, resolvedShot, found.timeMs, layer.id);
      if (!layer || !origin) return project;
      if (found.target?.layerId === layer.id) return project;
      const updated = ReviewMarkSchema.parse({ ...found, target: { layerId: layer.id, name: layer.name, position: origin } });
      reviewMarks = original.map(mark => mark === found ? updated : mark);
    } else {
      const text = edit.text.trim();
      if (text === (found.text ?? '')) return project;
      const updated = ReviewMarkSchema.parse({ ...found, text });
      reviewMarks = original.map(mark => mark === found ? updated : mark);
    }
  }
  const next = { ...shot, reviewMarks: reviewMarks.length ? reviewMarks : undefined };
  return { ...project, updatedAt: new Date().toISOString(), shots: project.shots.map(row => row === shot ? next : row) };
}

/** Confirm the exact original retained frame once, with the existing ReviewMark
 * owner. A new mark is only created when author explicitly chooses the box. */
export function recordRetainedOcclusionPicture(project: Project, picture: OcclusionPictureReference, purpose: 'occlusion' | 'visible-hand' | 'problem' = 'occlusion') {
  const shot = project.shots.find(row => row.id === picture.shotId);
  if (!shot) throw Error('源镜已不存在。');
  const matches = shot.reviewMarks?.filter(mark => purpose === 'problem' && picture.unknownPixels === picture.region.width * picture.region.height
    ? Boolean(occlusionRegistration(project, shot, mark, picture)) : canAttachOcclusionPicture(project, shot, mark, picture)) ?? [];
  if (matches.length > 1) throw Error('存在多条相同框选批注，请指定原批注。');
  const action = purpose === 'problem' ? 'record-problem' : purpose === 'visible-hand' ? 'record-visible-hand' : 'recognize-occlusion';
  if (matches.length === 1) return editReviewMarks(project, shot.id, { action, id: matches[0]!.id, retainedPicture: picture });
  const { x, y, width, height } = picture.region;
  const next = editReviewMarks(project, shot.id, { action: 'add', timeMs: picture.sourceTimeMs,
    tool: 'box', points: [{ x, y }, { x: x + width, y: y + height }], layerId: picture.subjectLayerId, camera: true,
    occurrence: { sequenceId: picture.sequenceId, occurrenceId: picture.occurrenceId, takeId: picture.takeId } });
  const mark = next.shots.find(row => row.id === shot.id)?.reviewMarks?.at(-1);
  if (!mark || next === project) throw Error('指定出镜的批注已不可用。');
  return editReviewMarks(next, shot.id, { action, id: mark.id, retainedPicture: picture });
}

/** Locate the exact editorial image back to its native layer identities. A
 * repeated source or an inactive Take is not authorized for shared editing. */
export function locateRetainedReviewPicture(project: Project, picture: OcclusionPictureReference) {
  try {
    if (project.id !== picture.projectId || exportFrameTimeMs(picture.frame, project.fps) !== picture.timeMs) return;
    const { shot, occurrence } = resolveStagePickOccurrence(project, picture.shotId, picture);
    const mapped = mapProjectTime(editorialView(project, picture.sequenceId), picture.timeMs);
    if (!occurrence || occurrence.takeId !== picture.takeId || mapped.transition || mapped.occurrenceId !== picture.occurrenceId ||
        mapped.shot?.id !== shot.id || mapped.shotLocalTimeMs !== picture.sourceTimeMs ||
        frameTimeMs(frameIndexForTimeMs(picture.sourceTimeMs, project.fps), project.fps) !== picture.sourceTimeMs) return;
    const targets = [picture.subjectLayerId, picture.occluderLayerId].map(layerId => describeStageLayerTarget({
      project, shotId: picture.shotId, layerId, timeMs: picture.sourceTimeMs, throughCamera: true, location: picture,
    }).description);
    const references = project.editorialSequences?.flatMap(seq => seq.occurrences.filter(row => row.shotId === shot.id)) ?? [];
    const sourceEditable = !picture.unknownPixels && project.activeEditorialSequenceId === picture.sequenceId && references.length === 1 &&
      stagePickTakeId(project, shot.id) === picture.takeId && targets.some(row => row.editable);
    return { shotId: shot.id, sequenceId: picture.sequenceId, occurrenceId: picture.occurrenceId, takeId: picture.takeId,
      frame: picture.frame, timeMs: picture.timeMs, sourceTimeMs: picture.sourceTimeMs, region: picture.region,
      sourceEditable, targets };
  } catch { return; }
}

function hasCurrentRegistration(project: Project, shot: Shot, mark: ReviewMark,
  saved: NonNullable<ReviewMark['intentionalOcclusion']>[number] | NonNullable<ReviewMark['retainedProblem']>, sourceTimeMs = saved.retainedPicture?.sourceTimeMs) {
  const picture = saved.retainedPicture;
  if (!picture || sourceTimeMs === undefined) return false;
  const now = occlusionRegistration(project, shot, mark, picture);
  const frame = frameIndexForTimeMs(sourceTimeMs, project.fps);
  const digest = saved.frames.find(row => row.frame === frame)?.digest;
  return !!digest && now?.scope === saved.scope && now.frames.find(row => row.frame === frame)?.digest === digest;
}

/** A just-written problem mark can carry its original picture into the next
 * revision only if canonical commit changed the target shot's review ink, not
 * the authored content, Take bindings or any other shot. Reuse identity for
 * unchanged large fields; compare canonical values only where needed. */
export function isReviewMarkOnlyChange(before: Project, after: Project, shotId: string) {
  const sameFields = (a: object, b: object, ignored: readonly string[]) =>
    [...new Set([...Object.keys(a), ...Object.keys(b)])].every(key => ignored.includes(key) ||
      Reflect.get(a, key) === Reflect.get(b, key) || stableReceiptJson(Reflect.get(a, key)) === stableReceiptJson(Reflect.get(b, key)));
  return before.id === after.id && before.shots.length === after.shots.length &&
    sameFields(before, after, ['shots', 'updatedAt']) && before.shots.every((shot, index) => {
      const next = after.shots[index]!;
      return shot === next || sameFields(shot, next, shot.id === shotId && next.id === shotId ? ['reviewMarks'] : []);
    });
}

/** Historical marks may be browsed, but stale dependencies never locate a
 * current editable pixel target or approve a new frame. */
export function locateReviewMarkPicture(project: Project, shot: Shot, mark: ReviewMark) {
  const saved = mark.retainedProblem ?? mark.intentionalOcclusion?.at(-1);
  const picture = saved?.retainedPicture;
  if (!saved || !picture) return;
  return hasCurrentRegistration(project, shot, mark, saved) ? locateRetainedReviewPicture(project, picture) : undefined;
}

/** A fresh native contour is required: the identical accepted image or a
 * newly measured frame inside an explicitly registered unchanged range,
 * with the same pair, region and occurrence. Do not infer intent from geometric boxes, missing
 * pixels, changed sources or a merely similar candidate name. */
export function matchingIntentionalOcclusion(project: Project, fresh: OcclusionPictureReference) {
  if (fresh.regionKind === 'hand' || fresh.unknownPixels || !fresh.coveredPixels || !locateRetainedReviewPicture(project, fresh)) return;
  const shot = project.shots.find(row => row.id === fresh.shotId);
  if (!shot) return;
  for (const mark of shot.reviewMarks ?? []) {
    const saved = mark.intentionalOcclusion?.at(-1), old = saved?.retainedPicture;
    if (!saved || !old || old.regionKind === 'hand' || old.unknownPixels || !old.coveredPixels ||
      old.projectId !== fresh.projectId || old.sequenceId !== fresh.sequenceId || old.occurrenceId !== fresh.occurrenceId ||
      old.regionKind !== fresh.regionKind || old.takeId !== fresh.takeId ||
      old.subjectLayerId !== fresh.subjectLayerId || old.occluderLayerId !== fresh.occluderLayerId ||
      stableReceiptJson(old.region) !== stableReceiptJson(fresh.region)) continue;
    if (old.sourceTimeMs === fresh.sourceTimeMs) {
      if (old.frame !== fresh.frame || old.timeMs !== fresh.timeMs || old.pngSha256 !== fresh.pngSha256 ||
        old.coveredPixels !== fresh.coveredPixels || old.exposedPixels !== fresh.exposedPixels) continue;
    } else if (!mark.range || fresh.sourceTimeMs < mark.range.startMs || fresh.sourceTimeMs >= mark.range.endMs) continue;
    if (hasCurrentRegistration(project, shot, mark, saved, fresh.sourceTimeMs)) return mark.id;
  }
}

type VisibleHandMarkScope = {
  sequenceId: string; occurrenceId: string; candidateTakeId: string; handLayerId: string;
  propLayerId: string; timeMs: number;
};

/** Exact asset dependencies of the current frame of a matching visible hand
 * registration. Main uses these ids for actual byte verification; this is
 * still only a model registration, not a file or pixel check. */
export function visibleHandRegistrationAssetIds(project: Project, shotId: string, markId: string, input: VisibleHandMarkScope): readonly string[] | undefined {
  const shot = project.shots.find(row => row.id === shotId);
  const mark = shot?.reviewMarks?.find(row => row.id === markId), saved = mark?.visibleHand;
  if (!shot || !mark || !saved) return;
  const p = saved.retainedPicture;
  if (p.regionKind !== 'hand' || p.coveredPixels || p.unknownPixels || !p.exposedPixels ||
      p.sequenceId !== input.sequenceId || p.occurrenceId !== input.occurrenceId || p.takeId !== input.candidateTakeId ||
      p.subjectLayerId !== input.handLayerId || p.occluderLayerId !== input.propLayerId || p.sourceTimeMs !== input.timeMs) return;
  const frame = frameIndexForTimeMs(input.timeMs, project.fps);
  let ids: readonly string[] | undefined;
  const now = occlusionRegistration(project, shot, mark, p, (registeredFrame, assetIds) => {
    if (registeredFrame === frame) ids = assetIds;
  });
  const digest = saved.frames.find(row => row.frame === frame)?.digest;
  if (now && now.scope === saved.scope && digest && now.frames.find(row => row.frame === frame)?.digest === digest) return ids;
}

/** A stored native visible hand box must still match the exact candidate
 * occurrence and the actual world grip point projected into the verified ROI.
 * A marked box is not evidence of finger contact. */
export function verifyVisibleHandMark(project: Project, shotId: string, markId: string, input: VisibleHandMarkScope & {
  hand: { x: number; y: number };
}): boolean {
  if (!visibleHandRegistrationAssetIds(project, shotId, markId, input)) return false;
  const shot = project.shots.find(row => row.id === shotId)!;
  const mark = shot.reviewMarks!.find(row => row.id === markId)!;
  const p = mark.visibleHand!.retainedPicture;
  const actual = resolveShotForMark(project, shot, mark.occurrence);
  const hand = evaluateShotAtTime(actual, input.timeMs, project).layers.find(layer => layer.id === input.handLayerId);
  if (!hand || !hand.visible || hand.opacity !== 1) return false;
  return (['static', 'speaker-focus'] as const).every(mode => {
    const camera = prepareShotCamera(project, actual, mode)(input.timeMs);
    const view = resolveLayerCameraTransform(hand, camera, project.width, project.height);
    if (!view) return false;
    const point = projectAffinePoint(konvaTransformToMatrix(view), input.hand);
    return point.x >= p.region.x && point.x < p.region.x + p.region.width &&
      point.y >= p.region.y && point.y < p.region.y + p.region.height;
  });
}
