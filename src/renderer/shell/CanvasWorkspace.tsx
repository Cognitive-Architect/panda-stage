import type { Project } from '../../domain';
import type { DynamicToolGuide } from '../features/canvas/DynamicToolStageGuide';
import type { StaticArrayStageDraft } from '../features/canvas/StaticArrayStageOverlay';
import type { CurveMotionStageDraft } from '../features/canvas/CurveMotionStageOverlay';
import type { DialogueSilence } from '../../shared/dialogue-silence';
import { CanvasStage } from '../features/canvas/CanvasStage';
import type { AnimationCurveDraft } from '../features/timeline/AnimationCurveDraft';

export interface CanvasWorkspaceProps {
  panelVisible?: boolean;
  objectToolbarSuspended?: boolean;
  rigToolsSuspended?: boolean;
  playbackActive?: boolean;
  autoCameraEnabled?: boolean;
  curveDraft?: AnimationCurveDraft | null;
  curveMotionDraft?: CurveMotionStageDraft | null;
  staticArrayDraft?: StaticArrayStageDraft | null;
  dynamicToolGuide?: DynamicToolGuide;
  dialogueSilence?: DialogueSilence;
  showHeading?: boolean;
  showToolbar?: boolean;
  onCharacterPartSelected?: () => void;
  onPreviewDraft?: (draft: Project, startMs?: number, fullProject?: boolean, paused?: boolean) => void;
}

/**
 * The editor's permanent central owner for the production canvas.
 *
 * The CanvasStage remains the single owner of the canvas viewport, transform
 * controls, and layer controls. The toolbar is a presentation seam on that
 * same owner so portrait workspaces can hide it without recreating the Canvas.
 */
export function CanvasWorkspace({
  panelVisible,
  curveDraft,
  curveMotionDraft,
  staticArrayDraft,
  dynamicToolGuide,
  dialogueSilence,
  showHeading = true,
  objectToolbarSuspended,
  rigToolsSuspended,
  playbackActive,
  autoCameraEnabled,
  showToolbar = true,
  onCharacterPartSelected,
  onPreviewDraft,
}: CanvasWorkspaceProps = {}): React.JSX.Element {
  return (
    <section
      aria-label="中央画布工作区"
      className="canvas-workspace"
      data-testid="canvas-workspace-scroll"
    >
      <CanvasStage
        panelVisible={panelVisible}
        curveDraft={curveDraft}
        curveMotionDraft={curveMotionDraft}
        staticArrayDraft={staticArrayDraft}
        dynamicToolGuide={dynamicToolGuide}
        dialogueSilence={dialogueSilence}
        showHeading={showHeading}
        objectToolbarSuspended={objectToolbarSuspended}
        rigToolsSuspended={rigToolsSuspended}
        playbackActive={playbackActive}
        autoCameraEnabled={autoCameraEnabled}
        showToolbar={showToolbar}
        onCharacterPartSelected={onCharacterPartSelected}
        onPreviewDraft={onPreviewDraft}
      />
    </section>
  );
}
