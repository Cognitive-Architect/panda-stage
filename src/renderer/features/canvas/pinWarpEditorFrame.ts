import {
  evaluatePinWarpMesh,
  type EvaluatedPinWarpMesh,
  type PinWarpPoint,
  type VisualLocalRect,
} from '../../../domain';
import { resolvePinWarpDrawBounds } from '../../stage/pinWarpCanvas';
import type { SelectableLayerPinWarp } from './SelectableLayer';

/**
 * Editor-only pin-drag draft for one pin-warped bitmap Layer (#1472 F2).
 *
 * The draft is the transient drag preview: it never reaches the Project. It is
 * keyed by the committed pin state it was seeded from, so a Layer/time change
 * makes an in-flight draft stale instead of painting it over new data.
 */
export interface PinWarpEditorDraft {
  readonly key: string;
  readonly pins: readonly PinWarpPoint[];
}

/**
 * The exact visual frame the editor must draw for a pin-warped Layer: the
 * evaluated (draft or committed) mesh plus the shared deformed draw bounds.
 * Both the warped bitmap and its effect/composite cache read this one frame.
 */
export interface PinWarpEditorFrame {
  /** Handle positions in Layer-local image pixels. */
  readonly pins: readonly PinWarpPoint[];
  /** Mesh to paint (draft preview when valid, else the committed mesh). */
  readonly mesh: EvaluatedPinWarpMesh;
  /** Shared `resolvePinWarpDrawBounds` result for the painted mesh. */
  readonly bounds: VisualLocalRect;
  /** True while an uncommitted drag preview is being shown. */
  readonly previewing: boolean;
}

/** Identity of the committed pin state a draft belongs to. */
export function pinWarpEditorStateKey(pinWarp: SelectableLayerPinWarp): string {
  return `${pinWarp.rect.x},${pinWarp.rect.y},${pinWarp.rect.width},${pinWarp.rect.height}|${pinWarp.restPins
    .map((pin) => `${pin.x},${pin.y}`)
    .join(';')}|${pinWarp.pins.map((pin) => `${pin.x},${pin.y}`).join(';')}`;
}

/**
 * Seeds/updates the local drag preview for one pin. A stale draft (the
 * committed state changed underneath it) is discarded instead of merged.
 */
export function createPinWarpEditorDraft(
  current: PinWarpEditorDraft | null,
  pinWarp: SelectableLayerPinWarp,
  pinIndex: number,
  point: PinWarpPoint,
): PinWarpEditorDraft {
  const key = pinWarpEditorStateKey(pinWarp);
  const base =
    current && current.key === key ? current.pins : pinWarp.pins;
  return {
    key,
    pins: base.map((pin, index) =>
      index === pinIndex ? { x: point.x, y: point.y } : pin,
    ),
  };
}

/**
 * Resolves the one frame shared by the warped bitmap, its effect cache and the
 * pin handles. A valid draft mesh drives the painted deformation and the
 * `resolvePinWarpDrawBounds` rect; without a draft (or with an invalid one) the
 * exact committed mesh remains the source of truth.
 */
export function resolvePinWarpEditorFrame(input: {
  readonly pinWarp: SelectableLayerPinWarp;
  readonly draft: PinWarpEditorDraft | null;
  readonly plainBounds: VisualLocalRect;
}): PinWarpEditorFrame {
  const { pinWarp, draft, plainBounds } = input;
  const activeDraft =
    draft && draft.key === pinWarpEditorStateKey(pinWarp) ? draft : null;
  if (!activeDraft) {
    return {
      pins: pinWarp.pins,
      mesh: pinWarp.committed,
      bounds: resolvePinWarpDrawBounds(plainBounds, pinWarp.committed),
      previewing: false,
    };
  }
  const pins = activeDraft.pins;
  const evaluated = evaluatePinWarpMesh({
    restPins: pinWarp.restPins,
    pins,
    mesh: pinWarp.mesh,
    rect: pinWarp.rect,
  });
  const mesh = evaluated.status === 'valid' ? evaluated.mesh : pinWarp.committed;
  return {
    pins,
    mesh,
    bounds: resolvePinWarpDrawBounds(plainBounds, mesh),
    previewing: true,
  };
}
