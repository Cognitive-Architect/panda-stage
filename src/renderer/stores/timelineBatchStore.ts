import {
  TimelineEventBatchService,
  type BatchBoundaryMode,
  type BatchLayerMotionSpanRef,
  type BatchTimelineEdit,
  type BatchTimelineEditPlan,
  type CrossTypeBatchShiftPlan,
  type InsertTimeGapPlan,
  type InsertTimeGapInput,
  type Project,
  type SharedAudioClipPolicy,
} from '../../domain';
import {
  EditorProjectStore,
  type EditorProjectSnapshot,
  editorProjectStore,
} from './EditorProjectStore';
import { shotStore } from './shotStore';

export interface CurrentShotSelection {
  getCurrentShotId: () => string | null;
}

const HISTORY_LABEL: Record<BatchTimelineEdit['action'], string> = {
  shift: 'Shift timeline events',
  'unify-duration': 'Unify timeline event duration',
};

/**
 * Stateless renderer adapter for WF-07 batch time editing (action segments,
 * LayerMotion keyframe spans, and cross-type shift with timed dialogues).
 * Owns no Project, selection, or History state; every mutation commits once
 * through EditorProjectStore.updateProject.
 */
export class TimelineBatchStore {
  constructor(
    private readonly editorStore: EditorProjectStore,
    private readonly shotSelection: CurrentShotSelection,
    private readonly service: TimelineEventBatchService,
  ) {}

  plan(
    input: {
      readonly eventIds?: readonly string[];
      readonly layerMotionSpans?: readonly BatchLayerMotionSpanRef[];
      readonly edit: BatchTimelineEdit;
      readonly boundaryMode?: BatchBoundaryMode;
    },
  ): BatchTimelineEditPlan {
    const { project, shotId } = this.context();
    return this.service.plan(project, { shotId, ...input });
  }

  apply(
    input: {
      readonly eventIds?: readonly string[];
      readonly layerMotionSpans?: readonly BatchLayerMotionSpanRef[];
      readonly edit: BatchTimelineEdit;
      readonly boundaryMode?: BatchBoundaryMode;
    },
  ): void {
    this.editShot(
      (project, shotId) => this.service.apply(project, { shotId, ...input }),
      HISTORY_LABEL[input.edit.action],
    );
  }

  planInsertGap(input: Omit<InsertTimeGapInput, 'shotId'>): InsertTimeGapPlan {
    const { project, shotId } = this.context();
    return this.service.planInsertGap(project, { shotId, ...input });
  }

  applyInsertGap(
    input: Omit<InsertTimeGapInput, 'shotId'>,
    preview?: {
      readonly snapshot: EditorProjectSnapshot;
      readonly projectInstanceId: number | null;
      readonly shotId: string;
      readonly confirmedExtensionToMs: number | null;
    },
  ): void {
    const stale = () => new Error('留白预览已变化，请重新检查后应用。');
    this.editorStore.editProject(
      (project) => {
        const shotId = this.shotSelection.getCurrentShotId();
        if (!shotId || (preview && preview.shotId !== shotId)) throw stale();
        return this.service.applyInsertGap(
          project,
          { ...input, shotId },
          preview ? { extensionToMs: preview.confirmedExtensionToMs } : undefined,
        );
      },
      {
        label: 'Insert timeline gap',
        noProjectMessage: '请先打开项目并选择镜头。',
        guard: preview
          ? { snapshot: preview.snapshot, projectInstanceId: preview.projectInstanceId, onStale: stale }
          : undefined,
      },
    );
  }

  planCrossTypeShift(input: {
    readonly dialogueIds?: readonly string[];
    readonly eventIds?: readonly string[];
    readonly layerMotionSpans?: readonly BatchLayerMotionSpanRef[];
    readonly deltaMs: number;
    readonly sharedClipPolicy?: SharedAudioClipPolicy;
    readonly boundaryMode?: BatchBoundaryMode;
  }): CrossTypeBatchShiftPlan {
    const { project, shotId } = this.context();
    return this.service.planCrossTypeShift(project, { shotId, ...input });
  }

  applyCrossTypeShift(input: {
    readonly dialogueIds?: readonly string[];
    readonly eventIds?: readonly string[];
    readonly layerMotionSpans?: readonly BatchLayerMotionSpanRef[];
    readonly deltaMs: number;
    readonly sharedClipPolicy?: SharedAudioClipPolicy;
    readonly boundaryMode?: BatchBoundaryMode;
  }): void {
    this.editShot(
      (project, shotId) => this.service.applyCrossTypeShift(project, { shotId, ...input }),
      'Batch shift timeline items',
    );
  }

  private editShot(mutation: (project: Project, shotId: string) => Project, label: string): void {
    this.editorStore.editProject(
      (project) => {
        const shotId = this.shotSelection.getCurrentShotId();
        if (!shotId) throw new Error('请先打开项目并选择镜头。');
        return mutation(project, shotId);
      },
      { label, noProjectMessage: '请先打开项目并选择镜头。' },
    );
  }

  private context(): { project: Project; shotId: string } {
    const snapshot = this.editorStore.getSnapshot();
    const shotId = this.shotSelection.getCurrentShotId();
    if (!snapshot || !shotId) {
      throw new Error('请先打开项目并选择镜头。');
    }
    return { project: snapshot.project, shotId };
  }
}

export const timelineBatchStore = new TimelineBatchStore(
  editorProjectStore,
  shotStore,
  new TimelineEventBatchService(),
);
