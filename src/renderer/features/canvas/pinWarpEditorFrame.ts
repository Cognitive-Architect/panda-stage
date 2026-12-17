import { evaluatePinWarpAtTime, readPinWarpTopology, setPinWarpPinAtTime } from '../../../domain/pin-warp';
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
 * bound to the committed pin state and to the drag session that created it, so
 * a Layer/time change (or a stale handle event) makes an in-flight draft stale
 * instead of painting it over new data (#1479 G2).
 */
export interface PinWarpEditorDraft {
  /** Drag session that owns this draft; a draft never outlives its session. */
  readonly sessionId: number;
  /** Identity of the committed pin state the draft was seeded from. */
  readonly key: string;
  readonly pins: readonly PinWarpPoint[];
}

/**
 * Ownership of one pin-drag gesture, captured when the drag starts (#1479 G2).
 *
 * The descriptor pins the gesture to the frame/layer/shot it actually started
 * on, so the pointer-up write uses that frame instead of whatever frame is
 * current when the pointer happens to be released. A commit is only allowed
 * while the live editing ownership still matches it.
 */
export interface PinWarpEditSessionDescriptor {
  readonly projectInstanceId?: number | null;
  readonly topologyVersion?: number;
  readonly sessionId: number;
  readonly shotId: string;
  readonly layerId: string;
  readonly timeMs: number;
}

/**
 * Live editing ownership a drag session must still belong to. A whole-object
 * comparison keeps "same visual pose, different frame" from reusing a session.
 */
export interface PinWarpEditOwnership {
  readonly projectInstanceId?: number | null;
  readonly topologyVersion?: number;
  readonly shotId: string | null;
  readonly layerId: string | null;
  /** Frame-normalised authoring time (`resolvePinWarpAuthoringTimeMs`). */
  readonly timeMs: number | null;
  readonly eligible: boolean;
}

/** The exact visual frame the editor must draw for a pin-warped Layer. */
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
  return `${pinWarp.authoredWarp ? readPinWarpTopology(pinWarp.authoredWarp).version : 0}|${pinWarp.rect.x},${pinWarp.rect.y},${pinWarp.rect.width},${pinWarp.rect.height}|${pinWarp.restPins
    .map((pin) => `${pin.x},${pin.y}`)
    .join(';')}|${pinWarp.pins.map((pin) => `${pin.x},${pin.y}`).join(';')}`;
}

/**
 * Captures the gesture ownership. Returns `null` when the editor is not
 * currently allowed to author a pose, so a drag never starts unowned.
 */
export function createPinWarpEditSession(
  sessionId: number,
  ownership: PinWarpEditOwnership,
): PinWarpEditSessionDescriptor | null {
  if (
    !ownership.eligible ||
    ownership.shotId === null ||
    ownership.layerId === null ||
    ownership.timeMs === null
  ) {
    return null;
  }
  return {
    ...(ownership.projectInstanceId !== undefined ? { projectInstanceId: ownership.projectInstanceId } : {}),
    ...(ownership.topologyVersion === undefined ? {} : { topologyVersion: ownership.topologyVersion }),
    sessionId,
    shotId: ownership.shotId,
    layerId: ownership.layerId,
    timeMs: ownership.timeMs,
  };
}

/**
 * True only while the session still belongs to the live shot/layer/frame and
 * editing is still eligible. Everything else (seek, Layer/shot switch, exit
 * editing, cancellation) invalidates the session instead of committing it.
 */
export function isPinWarpEditSessionCurrent(
  session: PinWarpEditSessionDescriptor | null,
  ownership: PinWarpEditOwnership | null,
): boolean {
  if (!session || !ownership || !ownership.eligible) return false;
  return (
    session.projectInstanceId === ownership.projectInstanceId &&
    (session.topologyVersion === undefined || session.topologyVersion === ownership.topologyVersion) &&
    session.shotId === ownership.shotId &&
    session.layerId === ownership.layerId &&
    session.timeMs === ownership.timeMs
  );
}

/**
 * Seeds/updates the local drag preview for one pin. A draft from another
 * session or a stale committed state is discarded instead of merged.
 */
export function createPinWarpEditorDraft(
  current: PinWarpEditorDraft | null,
  sessionId: number,
  pinWarp: SelectableLayerPinWarp,
  pinIndex: number,
  point: PinWarpPoint,
): PinWarpEditorDraft {
  const key = pinWarpEditorStateKey(pinWarp);
  const base =
    current && current.sessionId === sessionId && current.key === key
      ? current.pins
      : pinWarp.pins;
  return {
    sessionId,
    key,
    pins: base.map((pin, index) =>
      index === pinIndex ? { x: point.x, y: point.y } : pin,
    ),
  };
}

/**
 * Resolves the one frame shared by the warped bitmap, its effect cache and the
 * pin handles. A valid draft mesh drives the painted deformation and the
 * `resolvePinWarpDrawBounds` rect; without a draft (or with an invalid or
 * stale one) the exact committed mesh remains the source of truth.
 */
export function resolvePinWarpEditorFrame(input: {
  readonly pinWarp: SelectableLayerPinWarp;
  readonly draft: PinWarpEditorDraft | null;
  readonly plainBounds: VisualLocalRect;
  /** Session that owns the draft; a draft from any other session is ignored. */
  readonly session: PinWarpEditSessionDescriptor | null;
}): PinWarpEditorFrame {
  const { pinWarp, draft, plainBounds, session } = input;
  const activeDraft =
    session &&
    draft &&
    draft.sessionId === session.sessionId &&
    draft.key === pinWarpEditorStateKey(pinWarp)
      ? draft
      : null;
  if (!activeDraft) {
    return {
      pins: pinWarp.pins,
      mesh: pinWarp.committed,
      bounds: resolvePinWarpDrawBounds(plainBounds, pinWarp.committed),
      previewing: false,
    };
  }
  const pins = activeDraft.pins;
  const authored = pinWarp.authoredWarp, timeMs = pinWarp.sampleTimeMs;
  const changedIndex = pins.findIndex((pin, index) => pin.x !== pinWarp.pins[index]?.x || pin.y !== pinWarp.pins[index]?.y);
  let evaluated;
  if (authored && timeMs !== undefined && changedIndex >= 0) {
    try {
      const next = setPinWarpPinAtTime({ pinWarp: authored, timeMs, pinIndex: changedIndex, point: pins[changedIndex]!, rect: pinWarp.rect });
      evaluated = evaluatePinWarpAtTime(next, timeMs, pinWarp.rect);
    } catch { evaluated = { status: 'invalid' as const }; }
  } else {
    evaluated = authored && timeMs !== undefined ? evaluatePinWarpAtTime(authored, timeMs, pinWarp.rect)
      : evaluatePinWarpMesh({ restPins: pinWarp.restPins, pins, mesh: pinWarp.mesh, rect: pinWarp.rect });
  }
  const mesh = evaluated.status === 'valid' ? evaluated.mesh : pinWarp.committed;
  return {
    pins,
    mesh,
    bounds: resolvePinWarpDrawBounds(plainBounds, mesh),
    previewing: true,
  };
}
