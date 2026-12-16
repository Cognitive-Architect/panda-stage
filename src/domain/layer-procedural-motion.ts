import { buildCubicBezierArcLengthTable, sampleCubicBezierAtArcFraction } from './geometry/cubicBezierPath';
import type { LayerProceduralController } from './models/layerProceduralMotion';

type LayerRoot = { readonly x: number; readonly y: number };
type LayerSurface = LayerRoot & { readonly scaleX: number; readonly scaleY: number; readonly rotationDeg: number; readonly flipX?: boolean };
type Curve = Extract<LayerProceduralController, { kind: 'path' }>['curve'];
const arcTables = new WeakMap<Curve, ReturnType<typeof buildCubicBezierArcLengthTable>>();
export const layerProceduralActiveAt = (controller: LayerProceduralController, timeMs: number) =>
  controller.enabled && controller.strength > 0 && timeMs >= controller.startMs && timeMs <= controller.endMs;
const fraction = (controller: LayerProceduralController, timeMs: number) =>
  Math.max(0, Math.min(1, (timeMs - controller.startMs) / (controller.endMs - controller.startMs)));

export function sampleLayerProceduralRoot(root: LayerRoot, controllers: readonly LayerProceduralController[], timeMs: number) {
  let x = root.x, y = root.y;
  const active = controllers.filter(controller => layerProceduralActiveAt(controller, timeMs));
  for (const controller of active) {
    if (controller.kind === 'path') {
      let table = arcTables.get(controller.curve);
      if (!table) { table = buildCubicBezierArcLengthTable(controller.curve); arcTables.set(controller.curve, table); }
      const raw = fraction(controller, timeMs);
      const progress = controller.speed === 'ease-in-out' ? raw * raw * (3 - 2 * raw) : raw;
      const p = sampleCubicBezierAtArcFraction(table, progress);
      x += p.x * controller.strength;
      y += p.y * controller.strength;
    } else if (controller.kind === 'spring') {
      const t = fraction(controller, timeMs);
      // Finite damped oscillation with exact zero at both boundaries. No state
      // survives a frame seek, and a contact hold below owns the root once.
      const shift = t <= 0 || t >= 1 ? 0 : Math.sin(2 * Math.PI * controller.cycles * t) *
        Math.exp(-controller.decay * t) * (1 - t) ** 2 * controller.strength;
      x += controller.displacement.x * shift;
      y += controller.displacement.y * shift;
    }
  }
  const contact = active.filter((controller): controller is Extract<LayerProceduralController, { kind: 'contact' }> =>
    controller.kind === 'contact').at(-1);
  if (contact) {
    x += (contact.anchor.x - x) * contact.strength;
    y += (contact.anchor.y - y) * contact.strength;
  }
  return { x, y, activeIds: active.map(row => row.id), contactId: contact?.id };
}

/** After IK/end-effector solving: scale only the painted layer around its local contact pivot. */
export function sampleLayerProceduralSurface<T extends LayerSurface>(
  row: T,
  controllers: readonly LayerProceduralController[],
  timeMs: number,
  lockedPivot?: LayerRoot,
): T {
  let result = row;
  for (const controller of controllers) {
    if (controller.kind !== 'squash' || !layerProceduralActiveAt(controller, timeMs)) continue;
    const t = fraction(controller, timeMs);
    if (t <= 0 || t >= 1) continue;
    const gain = Math.sin(Math.PI * t) ** 2 * controller.strength;
    const compression = 1 - gain * controller.squeeze;
    const newX = result.scaleX / compression, newY = result.scaleY * compression;
    const pivot = lockedPivot ?? controller.pivot;
    const dx = (result.scaleX - newX) * pivot.x * (result.flipX ? -1 : 1), dy = (result.scaleY - newY) * pivot.y;
    const radians = result.rotationDeg * Math.PI / 180;
    const cosine = Math.cos(radians), sine = Math.sin(radians);
    result = { ...result, x: result.x + dx * cosine - dy * sine, y: result.y + dx * sine + dy * cosine, scaleX: newX, scaleY: newY };
  }
  return result;
}
