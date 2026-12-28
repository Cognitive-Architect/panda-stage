import { multiplyAffineMatrices } from '../../shared/affine-matrix';
import { FLA_DISPLAY_LIST_IDENTITY_MATRIX, type FlaDisplayListElement, type FlaDisplayListFrameContext } from './fla-display-list-resolver';

/** Some poses consist of one wrapper containing all the limbs in painter
 * order. Only open that wrapper. Never cut across a layer effect or mask. */
export function wrappedPose(frame: FlaDisplayListFrameContext) {
  const layers = frame.layers.filter(layer => layer.visible && layer.elements.length);
  const layer = layers[0];
  if (layers.length !== 1 || !layer || layer.frameFilter || layer.stageProjection ||
      layer.maskLayerId || layer.maskedBy || layer.elements.length !== 1) return;
  const group = layer.elements[0];
  if (group?.kind !== 'group' || !group.sourceAddress || group.visible === false || (group.alphaMultiplier ?? 1) < 1) return;
  const members = group.elements.filter(member => member.visible !== false);
  if (members.length < 2 || !members.every(member => member.sourceAddress)) return;
  const context = (elements: readonly FlaDisplayListElement[]): FlaDisplayListFrameContext =>
    ({ ...frame, layers: [{ ...layer, elements }] });
  return { group, members, context };
}

/** Probe one pixel of the upper half each time. Even a densely nested
 * drawing only needs log2(n) probes, plus one to confirm the hit. */
export async function pickPoseMember(pose: NonNullable<ReturnType<typeof wrappedPose>>,
  covers: (part: FlaDisplayListFrameContext) => Promise<boolean>) {
  const { group, members, context } = pose;
  const slice = (start: number, end: number) => ({
    ...group,
    groupId: `${group.groupId}:${start}-${end}`,
    elements: members.slice(start, end),
  });
  let first = 0;
  let end = members.length;
  while (end - first > 1) {
    const middle = Math.floor((first + end) / 2);
    if (await covers(context([slice(middle, end)]))) first = middle;
    else end = middle;
  }
  if (!await covers(context([slice(first, end)]))) return;
  const picked = members[first]!;
  // Retain the original child address and transform. Keep its siblings
  // together on either side so a sleeve or piece of hair can still occlude it.
  const standalone = {
    ...picked,
    localTransform: multiplyAffineMatrices(group.localTransform ?? FLA_DISPLAY_LIST_IDENTITY_MATRIX,
      picked.localTransform ?? FLA_DISPLAY_LIST_IDENTITY_MATRIX),
  };
  return context([
    ...(first > 0 ? [slice(0, first)] : []),
    standalone,
    ...(end < members.length ? [slice(end, members.length)] : []),
  ]);
}
