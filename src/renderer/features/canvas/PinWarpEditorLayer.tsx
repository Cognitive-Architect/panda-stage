import { listPinWarpHandles, pinWarpRestPointForPaintedPoint, readPinWarpTopology } from '../../../domain/pin-warp';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type Konva from 'konva';
import { Group, Rect } from 'react-konva';
import type { PinWarpPoint, VisualLocalRect } from '../../../domain';
import type { LayerVisualEffects } from '../../../domain/models/layerVisualEffects';
import { createPinWarpMeshCacheFingerprint } from '../../stage/compositeCacheSignature';
import { cacheLayerVisualEffects } from '../../stage/layerVisualEffects';
import { PinWarpImage } from '../../stage/PinWarpImage';
import { PinWarpPins } from './PinWarpPins';
import {
  createPinWarpEditSession,
  createPinWarpEditorDraft,
  isPinWarpEditSessionCurrent,
  pinWarpEditorStateKey,
  resolvePinWarpEditorFrame,
  type PinWarpEditOwnership,
  type PinWarpEditSessionDescriptor,
  type PinWarpEditorDraft,
} from './pinWarpEditorFrame';
import type {
  SelectableLayerPinWarp,
  SelectableLayerPinWarpEditing,
} from './SelectableLayer';

export interface PinWarpEditorLayerProps {
  image: CanvasImageSource;
  /** The Layer this editor child paints; a session is bound to it. */
  layerId: string;
  pinWarp: SelectableLayerPinWarp;
  editing: SelectableLayerPinWarpEditing | null;
  canSelect: boolean;
  /** The Layer's ordinary (un-warped) visual bounds; a warped Layer replaces them with `resolvePinWarpDrawBounds`. */
  plainBounds: VisualLocalRect;
  /** Existing Layer effects; the editor applies them live over the draft mesh. */
  effects?: LayerVisualEffects | null;
  onSelect: (event: Konva.KonvaEventObject<MouseEvent | TouchEvent>) => void;
}

/**
 * Editor-only rendering of one pin-warped bitmap Layer (#1460 / #1471 / #1472 F2).
 *
 * This component owns the transient drag preview and the drag session
 * (#1479 G2). A session is created on `dragstart` from the live shot/layer/time
 * ownership passed by the Canvas, every preview frame only updates local draft
 * state, and only a still-current session may commit on pointer-up. Seeking,
 * switching the Layer/shot, leaving editing, or a real `pointercancel`/
 * `touchcancel` invalidates the session: the draft is dropped (so the frame
 * resolver repaints the committed mesh/bounds) and a late `dragend` from the
 * stale gesture becomes a no-op.
 *
 * Nothing is written until pointer-up, where the owning Layer's `onCommitPin`
 * performs the single project write. Pin handles are rendered in a sibling
 * interaction overlay instead of inside the bitmap's cached/effected Group, so
 * glow/blur/tint never softens them and the effect cache never clips them. The
 * overlay only exists while the Layer is being edited and is editor-only (the
 * shared Stage/Preview/Export renderer never imports this component).
 */
export function PinWarpEditorLayer({
  image,
  layerId,
  pinWarp,
  editing,
  canSelect,
  plainBounds,
  effects = null,
  onSelect,
}: PinWarpEditorLayerProps): React.JSX.Element {
  const key = pinWarpEditorStateKey(pinWarp);
  const [session, setSession] = useState<PinWarpEditSessionDescriptor | null>(null);
  const [draft, setDraft] = useState<PinWarpEditorDraft | null>(null);
  // Event handlers fire before React re-renders, so the live session and node
  // are mirrored in refs; a cancellation can disarm a gesture synchronously.
  const sessionRef = useRef<PinWarpEditSessionDescriptor | null>(null);
  const ownershipRef = useRef<PinWarpEditOwnership | null>(null);
  const nextSessionIdRef = useRef(0);
  const draggedPinRef = useRef<{ pinIndex: number; node: Konva.Node } | null>(null);
  const committedPinsRef = useRef(pinWarp.pins);

  const editingShotId = editing?.shotId ?? null;
  const editingProjectInstanceId = editing?.projectInstanceId;
  const editingTimeMs = editing?.timeMs ?? null;
  const editingEnabled = editing?.enabled ?? false;
  const topologyVersion = pinWarp.authoredWarp ? readPinWarpTopology(pinWarp.authoredWarp).version : undefined;
  const ownership = useMemo<PinWarpEditOwnership | null>(
    () =>
      editingShotId !== null && editingTimeMs !== null
        ? { projectInstanceId: editingProjectInstanceId, topologyVersion, shotId: editingShotId, layerId, timeMs: editingTimeMs, eligible: editingEnabled }
        : null,
    [editingEnabled, editingProjectInstanceId, editingShotId, editingTimeMs, layerId, topologyVersion],
  );
  const sessionCurrent = isPinWarpEditSessionCurrent(session, ownership);
  // Sync these refs with the latest committed render *before* React can remove
  // the handle nodes: Konva's `Node.remove()` stops a live drag synchronously
  // and fires `dragend`, so an overlay unmount (exit editing / preview / camera
  // tool) must already observe the invalidation. A late dragend then writes
  // nothing instead of committing the stale gesture.
  ownershipRef.current = ownership;
  committedPinsRef.current = pinWarp.pins;
  if (!sessionCurrent) sessionRef.current = null;
  // A draft only paints while its session is current and its committed state is
  // unchanged; otherwise the committed mesh/bounds are drawn instead.
  const activeDraft =
    sessionCurrent &&
    session !== null &&
    draft !== null &&
    draft.sessionId === session.sessionId &&
    draft.key === key
      ? draft
      : null;

  const endSession = useCallback((): void => {
    sessionRef.current = null;
    setSession(null);
    setDraft(null);
  }, []);

  // Konva moves its actual node before emitting dragmove. Clearing the draft
  // alone does not stop that motion (or restore a non-strict React-Konva node).
  // Disarm the session first: stopDrag can synchronously emit dragend.
  const stopPinDrag = useCallback((): void => {
    const drag = draggedPinRef.current;
    draggedPinRef.current = null;
    if (!drag || !drag.node.getStage()) return;
    if (drag.node.isDragging()) drag.node.stopDrag();
    const point = committedPinsRef.current[drag.pinIndex];
    if (point && drag.node.getStage()) {
      drag.node.position({ x: point.x, y: point.y });
      drag.node.getLayer()?.batchDraw();
    }
  }, []);
  const cancelSession = useCallback((): void => {
    endSession();
    stopPinDrag();
  }, [endSession, stopPinDrag]);

  // Ownership changes (seek, Layer/shot switch, exit editing) cancel the
  // actual handle drag as well as its draft, before the next paint.
  useLayoutEffect(() => {
    if (session !== null && !sessionCurrent) cancelSession();
  }, [cancelSession, session, sessionCurrent]);

  useLayoutEffect(() => () => {
    sessionRef.current = null;
    stopPinDrag();
  }, [stopPinDrag]);

  // A draft that no longer matches the current committed state or session is
  // discarded instead of merged.
  useEffect(() => {
    if (draft !== null && draft !== activeDraft) setDraft(null);
  }, [activeDraft, draft]);

  // Real cancellation path: Konva's Stage listens to native `pointercancel` /
  // `touchcancel` on its content element (it turns them into a synthetic
  // pointer-up), so those events bubble to `window` during a real gesture.
  // `lostpointercapture` is not used as a cancel signal because Konva also
  // releases capture on an ordinary pointer-up when pointer capture is enabled.
  useLayoutEffect(() => {
    if (session === null) return;
    const cancel = (): void => cancelSession();
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      cancelSession();
    };
    window.addEventListener('pointercancel', cancel, true);
    window.addEventListener('touchcancel', cancel, true);
    window.addEventListener('blur', cancel);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('pointercancel', cancel, true);
      window.removeEventListener('touchcancel', cancel, true);
      window.removeEventListener('blur', cancel);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [cancelSession, session]);

  const frame = useMemo(
    () =>
      resolvePinWarpEditorFrame({
        pinWarp,
        draft: activeDraft,
        plainBounds,
        session,
      }),
    [activeDraft, pinWarp, plainBounds, session],
  );

  // The existing Konva effect cache is invalidated by the same #1471 mesh
  // fingerprint the formal Stage signature uses, then rebuilt with the deformed
  // draft bounds. It is skipped while the pose/effects/decoded image are
  // unchanged (a replaced asset version must still repaint the cached bitmap).
  const effectGroupRef = useRef<Konva.Group | null>(null);
  const appliedEffectKeyRef = useRef<string | null>(null);
  const appliedImageRef = useRef<CanvasImageSource | null>(null);
  const effectCacheKey = effects
    ? `${createPinWarpMeshCacheFingerprint(frame.mesh)}|${JSON.stringify(effects)}`
    : null;
  useLayoutEffect(() => {
    const node = effectGroupRef.current;
    if (!effects) {
      appliedEffectKeyRef.current = null;
      appliedImageRef.current = null;
      return;
    }
    if (
      !node ||
      (appliedEffectKeyRef.current === effectCacheKey &&
        appliedImageRef.current === image)
    ) return;
    cacheLayerVisualEffects(node, frame.bounds, effects);
    appliedEffectKeyRef.current = effectCacheKey;
    appliedImageRef.current = image;
    node.getLayer?.()?.batchDraw();
  });

  const beginPinDrag = (pinIndex: number, node: Konva.Node): void => {
    if (sessionRef.current !== null) return;
    const current = ownershipRef.current;
    if (!current) return;
    nextSessionIdRef.current += 1;
    const next = createPinWarpEditSession(nextSessionIdRef.current, current);
    if (!next) return;
    sessionRef.current = next;
    draggedPinRef.current = { pinIndex, node };
    setSession(next);
    setDraft(null);
  };
  const previewPin = (pinIndex: number, point: PinWarpPoint): void => {
    if (ownership !== ownershipRef.current) return;
    const active = sessionRef.current;
    if (!active || !isPinWarpEditSessionCurrent(active, ownershipRef.current)) {
      // A preview from an already invalidated gesture must not revive a draft.
      if (active !== null) cancelSession();
      return;
    }
    setDraft((current) =>
      createPinWarpEditorDraft(current, active.sessionId, pinWarp, pinIndex, point),
    );
  };
  const commitPin = (pinIndex: number, point: PinWarpPoint): void => {
    // A detached handle from an earlier tool/context must not finish a newer
    // gesture, even when shot/layer/time happen to be equal again.
    if (ownership !== ownershipRef.current) return;
    const active = sessionRef.current;
    // stopDrag may fire dragend during cancellation; the disarmed session
    // must neither commit nor discard the handle before it has been restored.
    if (!active) return;
    if (!isPinWarpEditSessionCurrent(active, ownershipRef.current)) {
      cancelSession();
      return;
    }
    draggedPinRef.current = null;
    endSession();
    editing?.onCommitPin(pinIndex, point, active);
  };
  const addPinAtPointer = (event: Konva.KonvaEventObject<MouseEvent | TouchEvent>) => {
    if (!editing?.enabled || !editing.onAddPin || sessionRef.current) return;
    const point = event.target.getParent()?.getRelativePointerPosition();
    const rest = point && pinWarpRestPointForPaintedPoint(frame.mesh, point);
    if (rest) { event.cancelBubble = true; editing.onAddPin(rest); }
  };
  return (
    <Group listening={canSelect} onClick={onSelect} onTap={onSelect}>
      {effects ? (
        <Group name="selectable-layer-effects" ref={effectGroupRef}>
          <PinWarpImage image={image} mesh={frame.mesh} />
        </Group>
      ) : (
        <PinWarpImage image={image} mesh={frame.mesh} />
      )}
      <Rect
        fill="transparent"
        height={frame.bounds.height}
        listening={canSelect}
        onDblClick={addPinAtPointer}
        onDblTap={addPinAtPointer}
        width={frame.bounds.width}
        x={frame.bounds.x}
        y={frame.bounds.y}
      />
      {editing ? (
        <Group name="pin-warp-interaction-overlay">
          <PinWarpPins
            draggable={editing.enabled}
            onBegin={beginPinDrag}
            onCommit={commitPin}
            onPreview={previewPin}
            pins={frame.pins}
            handles={pinWarp.authoredWarp ? listPinWarpHandles(pinWarp.authoredWarp) : undefined}
            radius={editing.pinRadius}
          />
        </Group>
      ) : null}
    </Group>
  );
}
