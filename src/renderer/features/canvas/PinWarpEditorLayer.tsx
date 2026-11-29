import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type Konva from 'konva';
import { Group, Rect } from 'react-konva';
import type { PinWarpPoint, VisualLocalRect } from '../../../domain';
import type { LayerVisualEffects } from '../../../domain/models/layerVisualEffects';
import { createPinWarpMeshCacheFingerprint } from '../../stage/compositeCacheSignature';
import { cacheLayerVisualEffects } from '../../stage/layerVisualEffects';
import { PinWarpImage } from '../../stage/PinWarpImage';
import { PinWarpPins } from './PinWarpPins';
import {
  createPinWarpEditorDraft,
  pinWarpEditorStateKey,
  resolvePinWarpEditorFrame,
  type PinWarpEditorDraft,
} from './pinWarpEditorFrame';
import type {
  SelectableLayerPinWarp,
  SelectableLayerPinWarpEditing,
} from './SelectableLayer';

export interface PinWarpEditorLayerProps {
  image: HTMLImageElement;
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
 * This component owns the transient drag preview. The draft pins and the
 * committed pins resolve through the same pure `resolvePinWarpEditorFrame`, so
 * the painted bitmap *and* the `resolvePinWarpDrawBounds` rect that feeds the
 * Layer's existing Konva effect cache follow the drag frame-by-frame exactly as
 * a formal pose change would. Nothing is written until pointer-up, where the
 * owning Layer's `onCommitPin` performs the single project write, and a stale
 * draft (Layer/pin change) is discarded instead of shown.
 *
 * Pin handles are rendered in a sibling interaction overlay instead of inside
 * the bitmap's cached/effected Group, so glow/blur/tint never softens them and
 * the effect cache never clips them. The overlay only exists while the Layer is
 * being edited and is editor-only (the shared Stage/Preview/Export renderer
 * never imports this component).
 */
export function PinWarpEditorLayer({
  image,
  pinWarp,
  editing,
  canSelect,
  plainBounds,
  effects = null,
  onSelect,
}: PinWarpEditorLayerProps): React.JSX.Element {
  const key = pinWarpEditorStateKey(pinWarp);
  const [draft, setDraft] = useState<PinWarpEditorDraft | null>(null);
  // A draft only paints while its Layer is still the edited one; a stale key or
  // a finished editing session is discarded without touching the Project.
  const activeDraft =
    editing && draft && draft.key === key ? draft : null;
  const inactiveDraft = !editing || (draft !== null && draft.key !== key);
  useEffect(() => {
    if (inactiveDraft) setDraft(null);
  }, [inactiveDraft]);
  const frame = useMemo(
    () =>
      resolvePinWarpEditorFrame({
        pinWarp,
        draft: activeDraft,
        plainBounds,
      }),
    [activeDraft, pinWarp, plainBounds],
  );

  // The existing Konva effect cache is invalidated by the same #1471 mesh
  // fingerprint the formal Stage signature uses, then rebuilt with the deformed
  // draft bounds. It is skipped while the pose/effects/decoded image are
  // unchanged (a replaced asset version must still repaint the cached bitmap).
  const effectGroupRef = useRef<Konva.Group | null>(null);
  const appliedEffectKeyRef = useRef<string | null>(null);
  const appliedImageRef = useRef<HTMLImageElement | null>(null);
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

  const previewPin = (pinIndex: number, point: PinWarpPoint): void => {
    setDraft((current) => createPinWarpEditorDraft(current, pinWarp, pinIndex, point));
  };
  const commitPin = (pinIndex: number, point: PinWarpPoint): void => {
    setDraft(null);
    editing?.onCommitPin(pinIndex, point);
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
        width={frame.bounds.width}
        x={frame.bounds.x}
        y={frame.bounds.y}
      />
      {editing ? (
        <Group name="pin-warp-interaction-overlay">
          <PinWarpPins
            draggable={editing.enabled}
            onCommit={commitPin}
            onPreview={previewPin}
            pins={frame.pins}
            radius={editing.pinRadius}
          />
        </Group>
      ) : null}
    </Group>
  );
}
