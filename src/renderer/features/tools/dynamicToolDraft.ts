import type { Layer, Project } from '../../../domain';
import type { DynamicToolGuide } from '../canvas/DynamicToolStageGuide';

export interface DynamicToolDraftProps {
  onCancel(): void;
  /** The host captures a single template at tool activation. */
  targetLayerId?: string;
  initialTimeMs?: number;
  suspended?: boolean;
  onPreview?: (project: Project, timeMs: number) => void;
  onInvalidatePreview?: () => void;
  onDynamicGuideChange?: (guide: DynamicToolGuide | undefined) => void;
  onApplied?: (layers: readonly Layer[]) => void;
  onPickStage?: (
    kind: 'point' | 'layer',
    apply: (hit: { point: { x: number; y: number }; layerId?: string }) => void,
  ) => void;
}

export function isDynamicToolPreviewSubmission(event: React.FormEvent<HTMLFormElement>): boolean {
  return (event.nativeEvent as SubmitEvent).submitter?.dataset.toolIntent === 'preview';
}
