import { editorShotAtTime } from '../canvas/editorShotFrame';
import {
  evaluateLayerPreTrackState, isValidFrameTime, LayerMotionService,
  LayerService, LAYER_MAX_SCALE, LAYER_MIN_SCALE, normalizeLayerRotation,
  PositionProjectService, PROJECT_HEIGHT, PROJECT_WIDTH, recognizePositionChain,
  resolveLayerParentBindingAtTime, type Layer, type Project,
} from '../../../domain';
import { isSupportedLayerMotionLayer } from './layerTransformTemporalGuard';

export type BatchProperty = 'x' | 'y' | 'scale' | 'rotation' | 'opacity';
export interface BatchPropertyRow {
  readonly property: BatchProperty;
  /** Null means mixed, never the primary layer's value. */
  readonly value: number | null;
  readonly editableCount: number;
  readonly lockedCount: number;
  readonly excludedCount: number;
  readonly min?: number;
  readonly max?: number;
  readonly minDelta?: number;
  readonly maxDelta?: number;
  readonly scopeLabel: string;
}

const properties: readonly BatchProperty[] = ['x', 'y', 'scale', 'rotation', 'opacity'];
const layerService = new LayerService();
const motionService = new LayerMotionService();
const positionService = new PositionProjectService();

interface Candidate {
  readonly layer: Layer;
  readonly value: number;
  readonly basisKey: string;
  readonly writeKey: string;
  readonly label: string;
  readonly canEdit: boolean;
  readonly motion: boolean;
  readonly autoKey: boolean;
  readonly scaleRatio: number;
  readonly min?: number;
  readonly max?: number;
}
interface Projection {
  readonly row: BatchPropertyRow;
  readonly editable: readonly Candidate[];
}

function commonBound(bounds: readonly (number | undefined)[], upper: boolean): number | undefined {
  const finite = bounds.filter((value): value is number => value !== undefined);
  if (!finite.length) return undefined;
  return upper ? Math.min(...finite) : Math.max(...finite);
}

function projectBatchProperties(
  project: Project, shotId: string, ids: readonly string[], primaryId: string | null,
  timeMs: number, autoKey: boolean, only?: BatchProperty,
): Projection[] {
  const shot = project.shots.find(candidate => candidate.id === shotId);
  if (!shot || !Number.isFinite(timeMs) || timeMs < 0 || timeMs > shot.durationMs) return [];
  const layers = new Map(shot.layers.map(layer => [layer.id, layer]));
  const selected = [...new Set(ids)];
  const evaluated = new Map(editorShotAtTime(shot, timeMs, project).layers.map(pose => [pose.id, pose]));
  const fields = only ? [only] : properties;
  const candidates = new Map<BatchProperty, Candidate[]>(fields.map(property => [property, []]));

  for (const id of selected) {
    const layer = layers.get(id);
    const pose = evaluated.get(id);
    if (!layer || !pose || id === shot.backgroundLayerId) continue;
    const layerEvents = shot.timelineEvents.filter(event => event.layerId === id);
    const motion = isSupportedLayerMotionLayer(project, shot, layer);
    const key = autoKey && motion;
    const preTrack = evaluateLayerPreTrackState(shot, layer, timeMs, project, layerEvents);
    const rasterAnimation = layer.source.kind === 'animation' && !motion;
    // Match the ordinary animation instance's base-transform exception. Other
    // static layers cannot be written while inspecting a nonzero frame.
    const rasterPoseIsBase = rasterAnimation && pose.visible &&
      !layerEvents.some(event => event.type === 'move' || event.type === 'shake' || event.type === 'scale') &&
      [pose.x - layer.x, pose.y - layer.y, pose.scaleX - layer.scaleX,
        pose.scaleY - layer.scaleY, pose.rotationDeg - layer.rotationDeg].every(delta => Math.abs(delta) <= 0.001);
    const poseEditable = !pose.parentSpaceUnavailable && (motion
      ? isValidFrameTime(timeMs) && pose.visible
      : rasterAnimation ? rasterPoseIsBase : timeMs === 0);
    const positionControlled = preTrack.controlledByMove &&
      !(timeMs === 0 && recognizePositionChain({ shot, layer }).status === 'editable');
    const binding = resolveLayerParentBindingAtTime(layer, timeMs);
    const cameraSpace = pose.effectiveCameraSpace ?? layer.cameraSpace ?? 'world';
    const spaceKey = JSON.stringify([cameraSpace, binding.parentLayerId, pose.parentSpace]);
    const parentLocal = Boolean(binding.parentLayerId || pose.parentSpace);
    const label = parentLocal ? '父级局部坐标' : cameraSpace === 'screen' ? '相机坐标' : '舞台坐标';

    for (const property of fields) {
      const opacity = property === 'opacity';
      // Controls have no visible appearance; even a shared 100% would be misleading.
      if (opacity && layer.source.kind === 'control') continue;
      const canEdit = !layer.locked && (opacity
        ? timeMs === 0 && !layerEvents.some(event => event.type === 'opacity' && event.startMs <= timeMs)
        : poseEditable && (key ||
          (!(property === 'x' || property === 'y') || !positionControlled) &&
          (property !== 'scale' || !preTrack.controlledByScale)));
      // Read-only targets must contribute the visible pose, not a saved base
      // the timeline currently overrides. Editable legacy fields keep their
      // existing base-value semantics; root motion edits use the live pose.
      const display = motion || !canEdit ? pose : layer;
      const scaleRatio = display.scaleY / display.scaleX;
      let min: number | undefined;
      let max: number | undefined;
      if (property === 'scale') {
        const minScale = LAYER_MIN_SCALE * 100;
        const maxScale = LAYER_MAX_SCALE * 100;
        min = Math.max(minScale, minScale / scaleRatio);
        max = Math.min(maxScale, maxScale / scaleRatio);
      } else if (opacity) {
        min = 0;
        max = 100;
      } else if ((property === 'x' || property === 'y') && !key) {
        // Keeping every other component fixed, the base coordinate shifts by
        // the same amount as the displayed local coordinate.
        min = display[property] - layer[property];
        max = min + (property === 'x' ? PROJECT_WIDTH : PROJECT_HEIGHT);
      }
      const value = property === 'x' || property === 'y' ? display[property]
        : property === 'scale' ? display.scaleX * 100
        : property === 'rotation' ? display.rotationDeg : (canEdit ? layer.opacity : pose.opacity) * 100;
      if (!Number.isFinite(value)) continue;
      candidates.get(property)!.push({
        layer, value, min, max, canEdit, motion, autoKey: key, scaleRatio,
        basisKey: opacity ? 'opacity' : spaceKey,
        writeKey: opacity ? 'opacity' : key ? 'key' : 'base',
        label: opacity ? '基准不透明度' : `${label} · ${key ? '图层关键帧' : '基准变换'}`,
      });
    }
  }

  return fields.flatMap(property => {
    const projected = candidates.get(property)!;
    const primary = projected.find(({ layer }) => layer.id === primaryId);
    if (!projected.length) return [];
    const canWrite = (candidate: Candidate) => candidate.canEdit;
    const sameScope = (left: Candidate, right: Candidate) =>
      left.basisKey === right.basisKey && left.writeKey === right.writeKey;
    const scope = primary
      ? projected.some(candidate => sameScope(candidate, primary) && canWrite(candidate))
        ? primary
        : projected.find(candidate => candidate.basisKey === primary.basisKey && canWrite(candidate)) ?? primary
      : projected.find(canWrite) ?? projected[0]!;
    const compatible = projected.filter(candidate => sameScope(candidate, scope));
    const editable = compatible.filter(canWrite);
    const lockedCount = compatible.filter(candidate => candidate.layer.locked).length;
    const value = compatible[0]!.value;
    return [{
      editable,
      row: {
        property,
        value: compatible.every(candidate => candidate.value === value) ? value : null,
        editableCount: editable.length,
        lockedCount,
        excludedCount: selected.length - editable.length - lockedCount,
        min: commonBound(editable.map(candidate => candidate.min), false),
        max: commonBound(editable.map(candidate => candidate.max), true),
        minDelta: commonBound(editable.map(candidate => candidate.min === undefined ? undefined : candidate.min - candidate.value), false),
        maxDelta: commonBound(editable.map(candidate => candidate.max === undefined ? undefined : candidate.max - candidate.value), true),
        scopeLabel: scope.label,
      },
    }];
  });
}

export function projectBatchPropertyRows(
  project: Project, shotId: string, ids: readonly string[], primaryId: string | null,
  timeMs: number, autoKey: boolean,
): readonly BatchPropertyRow[] {
  return projectBatchProperties(project, shotId, ids, primaryId, timeMs, autoKey).map(({ row }) => row);
}

function targetScale(value: number): number {
  // Ratios at the exact bound can leave one extra floating-point ulp.
  if (value > LAYER_MAX_SCALE && value - LAYER_MAX_SCALE < 1e-12) return LAYER_MAX_SCALE;
  if (value < LAYER_MIN_SCALE && LAYER_MIN_SCALE - value < 1e-12) return LAYER_MIN_SCALE;
  return value;
}

/**
 * Build one complete Project or throw without publishing a partial result.
 * Every edited layer starts from its original value; the caller owns undo.
 */
export function applyBatchPropertyEdit(
  project: Project, shotId: string, ids: readonly string[], primaryId: string | null,
  timeMs: number, autoKey: boolean, property: BatchProperty, mode: 'absolute' | 'relative' | 'factor', value: number,
): Project {
  if (!Number.isFinite(value)) throw new Error('共同属性值必须是有限数字。');
  if (mode === 'relative' && value === 0) return project;
  if (mode === 'factor') {
    if (value <= 0) throw new Error('比例因子必须大于 0。');
    if (value === 1) return project;
  }
  const [plan] = projectBatchProperties(project, shotId, ids, primaryId, timeMs, autoKey, property);
  if (!plan?.editable.length) return project;
  if (mode !== 'factor') {
    const low = mode === 'absolute' ? plan.row.min : plan.row.minDelta;
    const high = mode === 'absolute' ? plan.row.max : plan.row.maxDelta;
    if ((low !== undefined && value < low) || (high !== undefined && value > high)) {
      throw new Error('数值超出参与图层的共同允许范围。');
    }
  }

  let next = project;
  for (const target of plan.editable) {
    const display =
      mode === 'absolute'
        ? value
        : mode === 'relative'
          ? target.value + value
          : target.value * value;
    if (mode === 'factor' && ((target.min !== undefined && display < target.min) || (target.max !== undefined && display > target.max))) {
      throw new Error('比例变化超出参与图层的允许范围。');
    }
    if (display === target.value) continue;
    const { layer } = target;
    if (property === 'opacity') {
      next = layerService.updateLayerAppearance(next, shotId, layer.id, { opacity: Math.max(0, Math.min(1, display / 100)) });
      continue;
    }
    const patch = property === 'x' ? { x: display }
      : property === 'y' ? { y: display }
      : property === 'scale' ? { scaleX: targetScale(display / 100), scaleY: targetScale(display / 100 * target.scaleRatio) }
      : { rotationDeg: display };
    if (target.motion) {
      next = motionService.applyTransform(next, { shotId, layerId: layer.id, timeMs, autoKey: target.autoKey }, patch);
    } else if ('x' in patch || 'y' in patch) {
      next = layerService.updatePosition(next, shotId, layer.id, { x: patch.x ?? layer.x, y: patch.y ?? layer.y });
    } else {
      // The whole-transform setter would make nonuniform scale uniform even
      // when editing rotation. Use the same formal base-bound seam narrowly.
      next = positionService.applyBaseBoundLayerChange(next, shotId, layer.id, {
        x: layer.x, y: layer.y,
        ...('scaleX' in patch ? { scaleX: patch.scaleX, scaleY: patch.scaleY }
          : { rotationDeg: normalizeLayerRotation(display) }),
      });
    }
  }
  return next;
}
