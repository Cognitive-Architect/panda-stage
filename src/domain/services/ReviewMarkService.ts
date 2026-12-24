import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { stableReceiptJson } from '../scene/stable-receipt-json';
import { frameIndexForTimeMs, frameTimeMs } from '../timeline/frame-grid';
import { prepareShotCamera } from '../shot-camera';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix } from '../layer-parent-space';
import type { Project } from '../models/project';
import { ReviewMarkSchema, type ReviewMark } from '../models/reviewMark';
import type { Shot } from '../models/shot';
import { describeStageLayerTarget, resolveStagePickOccurrence, stagePickTakeId, verifyStagePickTarget, type StagePickToken } from './StagePickService';

type ReviewEdit =
  | (Pick<ReviewMark, 'tool' | 'points' | 'timeMs' | 'range' | 'camera' | 'occurrence' | 'text'> & { action: 'add'; layerId?: string })
  | { action: 'recognize-occlusion'; id: string }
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
function occlusionRegistration(project: Project, source: Shot, mark: ReviewMark) {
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
  const cameraAt = prepareShotCamera(project, shot, 'static');
  const alternativeCameraAt = prepareShotCamera(project, shot, 'speaker-focus');
  return { evidence: 'author-intent-registration' as const, scope, authoring, pixelEvidence: 'unknown' as const,
    frames: frames.map(frame => {
      if (!supported) return { frame, digest: null };
      const timeMs = frameTimeMs(frame, project.fps);
      const layers = evaluateShotAtTime(shot, timeMs, project).layers;
      const media = layers.map(layer => project.assets.find(asset => asset.id === layer.assetId));
      if (media.some(asset => asset?.kind !== 'image' || !asset.sha256 || asset.flaGraphicFrame ||
          !['image/png', 'image/jpeg', 'image/webp', 'image/bmp'].includes(asset.mimeType))) return { frame, digest: null };
      return { frame, digest: digest({ camera: cameraAt(timeMs), alternateLegacyCamera: alternativeCameraAt(timeMs), layers,
        media: media.map(asset => asset && { id: asset.id, sha256: asset.sha256, relativePath: asset.relativePath,
          kind: asset.kind, mimeType: asset.mimeType, width: asset.kind === 'image' ? asset.width : undefined, height: asset.kind === 'image' ? asset.height : undefined }) }) };
    }),
  };
}

export function intentionalOcclusionStatus(project: Project, shot: Shot, mark: ReviewMark) {
  const saved = mark.intentionalOcclusion?.at(-1);
  if (!saved) return;
  const current = occlusionRegistration(project, shot, mark);
  return saved.frames.map(row => {
    const now = current?.scope === saved.scope ? current.frames.find(frame => frame.frame === row.frame) : undefined;
    return { frame: row.frame, pixelEvidence: 'unknown' as const, status: current && current.scope !== saved.scope ? 'needs-review' as const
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
      if (found.occurrence?.takeId !== stagePickTakeId(project, shotId)) throw Error('请先切换到所选演法。');
      const registration = occlusionRegistration(project, shot, found);
      if (!registration) throw Error('请选择具体出场、眼框及有效帧段（单次最多24帧）。');
      const previous = found.intentionalOcclusion ?? [];
      if (previous.length && stableReceiptJson(previous.at(-1)) === stableReceiptJson(registration)) return project;
      if (previous.length >= 16) throw Error('该批注已保留16次记录，请新建批注以保留历史。');
      const updated = ReviewMarkSchema.parse({ ...found, intentionalOcclusion: [...previous, registration] });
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
