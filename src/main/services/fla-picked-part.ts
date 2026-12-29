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

// Probe only the upper half in painter order, then confirm the winning
// pixel. A transparent miss must not select the bottom item by default.
async function paintedIndex(end: number, covers: (from: number, to: number) => Promise<boolean>) {
  let first = 0;
  while (end - first > 1) {
    const middle = Math.floor((first + end) / 2);
    if (await covers(middle, end)) first = middle;
    else end = middle;
  }
  return end && await covers(first, end) ? first : undefined;
}

export async function pickSceneMember(frame: FlaDisplayListFrameContext,
  covers: (part: FlaDisplayListFrameContext) => Promise<boolean>) {
  const elements = frame.layers.flatMap(layer => layer.visible && !layer.maskLayerId
    ? layer.elements.filter(element => element.visible !== false) : []);
  const index = await paintedIndex(elements.length, (first, end) => {
    const subset = new Set(elements.slice(first, end));
    return covers({ ...frame, layers: frame.layers.map(layer => layer.maskLayerId ? layer :
      { ...layer, elements: layer.elements.filter(element => subset.has(element)) }) });
  });
  // Return the original element so its layer/element indices and authored
  // occurrence address are never taken from a reduced probe.
  return index === undefined ? undefined : elements[index];
}

export async function pickPoseMember(pose: NonNullable<ReturnType<typeof wrappedPose>>,
  covers: (part: FlaDisplayListFrameContext) => Promise<boolean>) {
  const { group, members, context } = pose;
  const slice = (start: number, end: number) => ({
    ...group,
    groupId: `${group.groupId}:${start}-${end}`,
    elements: members.slice(start, end),
  });
  const first = await paintedIndex(members.length, (from, to) => covers(context([slice(from, to)])));
  if (first === undefined) return;
  const end = first + 1;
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
