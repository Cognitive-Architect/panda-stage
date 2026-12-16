import { readPinWarpTopology, resolvePinWarpAuthoringTimeMs, type PinWarpPoint } from '../../../domain';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { layerStore } from '../../stores/layerStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { timelineUiStore } from '../timeline/timelineUiStore';
import {
  isPinWarpEditSessionCurrent,
  type PinWarpEditOwnership,
  type PinWarpEditSessionDescriptor,
} from './pinWarpEditorFrame';

export type PinWarpEditCommitOutcome =
  | { readonly status: 'committed' }
  | { readonly status: 'stale' }
  | { readonly status: 'failed'; readonly error: unknown };

/**
 * Live editing ownership at pointer-up, read from the single existing stores.
 * The playhead is normalised with the same authoring-frame rule the Layer
 * service uses, so a seek that lands on the same frame is not a mismatch.
 * Editing eligibility (handles were actually draggable) is owned by the editor
 * component; this snapshot is the commit-time shot/Layer/frame identity check.
 */
export function currentPinWarpEditOwnership(): PinWarpEditOwnership {
  const shotId = shotStore.getCurrentShotId();
  const shot = editorProjectStore
    .getSnapshot()
    ?.project.shots.find((candidate) => candidate.id === shotId);
  const layerId = selectionStore.getSelectedLayerId();
  const warp = shot?.layers.find(layer => layer.id === layerId)?.pinWarp;
  return {
    ...(warp ? { topologyVersion: readPinWarpTopology(warp).version } : {}),
    projectInstanceId: editorProjectStore.getProjectInstanceId(),
    shotId,
    layerId,
    timeMs: shot
      ? resolvePinWarpAuthoringTimeMs(
          timelineUiStore.getSnapshot().currentTimeMs,
          shot.durationMs,
        )
      : null,
    eligible: selectionStore.isPinWarpEditActive(),
  };
}

/**
 * The one pointer-up write for an owned pin-drag gesture (#1479 G2).
 *
 * The session descriptor captured at drag start is compared against the live
 * shot/layer/frame before anything is written; a gesture invalidated by a seek,
 * a Layer/shot switch or leaving editing writes nothing and adds no Undo. The
 * pose is written at the session's normalised time — never at the time the
 * pointer happened to be released.
 */
export function commitPinWarpEditorSession(input: {
  readonly session: PinWarpEditSessionDescriptor;
  readonly pinIndex: number;
  readonly point: PinWarpPoint;
}): PinWarpEditCommitOutcome {
  if (
    !isPinWarpEditSessionCurrent(input.session, currentPinWarpEditOwnership())
  ) {
    return { status: 'stale' };
  }
  try {
    layerStore.setPinWarpPin(
      input.session.layerId,
      input.session.timeMs,
      input.pinIndex,
      input.point,
    );
    return { status: 'committed' };
  } catch (error) {
    return { status: 'failed', error };
  }
}
