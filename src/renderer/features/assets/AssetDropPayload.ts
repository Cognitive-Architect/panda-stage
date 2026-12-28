import { z } from 'zod';
import {
  AssetDropPayloadSchema,
  type AssetDropPayload,
} from '../../../domain';

export const CHARACTER_DRAG_MIME = 'application/x-panda-stage-character';

export const ASSET_DRAG_MIME =
  'application/x-panda-stage-asset' as const;
export const ANIMATION_DRAG_CONTEXT_MIME =
  'application/x-panda-stage-animation-context' as const;
const ASSET_BROWSER_DRAG_CONTEXT_MIME = 'application/x-panda-stage-asset-browser-context';

const AnimationDropTargetSchema = z
  .object({
    projectId: z.uuid(),
    projectInstanceId: z.number().int().positive(),
    projectRevision: z.number().int().nonnegative(),
    shotId: z.uuid(),
  })
  .strict();

const AnimationDropContextSchema = AnimationDropTargetSchema.extend({
  version: z.literal(1),
  animationId: z.uuid(),
}).strict();

export type AnimationDropTarget = z.infer<typeof AnimationDropTargetSchema>;
export type AnimationDropContext = z.infer<typeof AnimationDropContextSchema>;

export function writeAssetBrowserDropTarget(dataTransfer: Pick<DataTransfer, 'setData'>, target: AnimationDropTarget): void {
  dataTransfer.setData(ASSET_BROWSER_DRAG_CONTEXT_MIME, JSON.stringify(AnimationDropTargetSchema.parse(target)));
}

export function sameAnimationDropTarget(origin: AnimationDropTarget, target: AnimationDropTarget | null): boolean {
  return !!target && origin.projectId === target.projectId && origin.projectInstanceId === target.projectInstanceId &&
    origin.projectRevision === target.projectRevision && origin.shotId === target.shotId;
}

export function isCurrentAssetBrowserDrop(dataTransfer: Pick<DataTransfer, 'types' | 'getData'>, target: AnimationDropTarget | null): boolean {
  if (!dataTransfer.types.includes(ASSET_BROWSER_DRAG_CONTEXT_MIME)) return true;
  if (!target) return false;
  try {
    const origin = AnimationDropTargetSchema.parse(JSON.parse(dataTransfer.getData(ASSET_BROWSER_DRAG_CONTEXT_MIME)));
    return sameAnimationDropTarget(origin, target);
  } catch {
    return false;
  }
}

export function writeCharacterDrop(dataTransfer: DataTransfer, id: string, target: AnimationDropTarget): void {
  dataTransfer.effectAllowed = 'copy';
  dataTransfer.setData(CHARACTER_DRAG_MIME, z.uuid().parse(id));
  writeAssetBrowserDropTarget(dataTransfer, target);
}

export function readCharacterDrop(dataTransfer: DataTransfer, target: AnimationDropTarget | null): string | null {
  if (!dataTransfer.types.includes(ASSET_BROWSER_DRAG_CONTEXT_MIME) ||
    !isCurrentAssetBrowserDrop(dataTransfer, target)) return null;
  return z.uuid().safeParse(dataTransfer.getData(CHARACTER_DRAG_MIME)).data ?? null;
}

export { AssetDropPayloadSchema };
export type { AssetDropPayload };

export function serializeAssetDropPayload(
  payload: AssetDropPayload,
): string {
  return JSON.stringify(AssetDropPayloadSchema.parse(payload));
}

export function parseAssetDropPayload(
  serialized: string,
): AssetDropPayload {
  return AssetDropPayloadSchema.parse(JSON.parse(serialized));
}

export function writeAssetDropPayload(
  dataTransfer: Pick<DataTransfer, 'effectAllowed' | 'setData'>,
  payload: AssetDropPayload,
): void {
  dataTransfer.effectAllowed = 'copy';
  dataTransfer.setData(
    ASSET_DRAG_MIME,
    serializeAssetDropPayload(payload),
  );
}

export function writeAnimationDropContext(
  dataTransfer: Pick<DataTransfer, 'setData'>,
  context: AnimationDropContext,
): void {
  dataTransfer.setData(
    ANIMATION_DRAG_CONTEXT_MIME,
    JSON.stringify(AnimationDropContextSchema.parse(context)),
  );
}

export function readAnimationDropContext(
  dataTransfer: Pick<DataTransfer, 'getData'>,
): AnimationDropContext | null {
  const serialized = dataTransfer.getData(ANIMATION_DRAG_CONTEXT_MIME);
  if (!serialized) return null;
  try {
    return AnimationDropContextSchema.parse(JSON.parse(serialized));
  } catch {
    return null;
  }
}

export function isCurrentAnimationDropContext(
  context: AnimationDropContext | null,
  target: AnimationDropTarget | null,
  animationId: string,
): boolean {
  return Boolean(
    context &&
      target &&
      context.animationId === animationId &&
      context.projectId === target.projectId &&
      context.projectInstanceId === target.projectInstanceId &&
      context.projectRevision === target.projectRevision &&
      context.shotId === target.shotId,
  );
}
