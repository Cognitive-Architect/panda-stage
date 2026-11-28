// Snap affordance adapted from OpenCut Classic bezier-graph.tsx.
// See docs/licenses/opencut-LICENSE and the R04 third-party notice.
export function snapBezierHandleY(value: number, bypass: boolean): number {
  if (bypass) return value;
  if (value <= 0.05) return 0;
  if (value >= 0.95) return 1;
  return value;
}
