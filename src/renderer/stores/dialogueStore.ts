import {
  AutoSubtitleAudioService,
  DialogueService,
  type ApplyDialogueAudioScheduleResult,
  type BatchBoundaryMode,
  type DialogueArrangementTiming,
  type DialogueAudioScheduleRowInput,
  type DialogueBatchMovePlan,
  type ArrangeDialogueInput,
  type BindDialogueAudioInput,
  type DialogueTextMatch,
  type MoveDialogueInput,
  type MoveManyDialoguesInput,
  type Project,
  type PrepareDialogueAudioInput,
  type ResizeBoundAudioEndInput,
  type EditBoundDialogueAudioInput,
  type ResizeDialogueInput,
  type SetDialogueTimingInput,
  type SharedAudioClipPolicy,
  type UpdateDialogueInput,
} from '../../domain';
import {
  EditorProjectStore,
  editorProjectStore,
} from './EditorProjectStore';
import { prepareRecordingSteps } from '../features/dialogue/recordingSpeechSteps';
import type { RecordingSteps } from '../../domain/services/DialogueService';
import { shotStore } from './shotStore';
import { timelineUiStore } from '../features/timeline/timelineUiStore';
import { dialogueSelectionStore } from './dialogueSelectionStore';

export interface CurrentShotSelection {
  getCurrentShotId: () => string | null;
}

export interface TimelineUiPointTime {
  getSnapshot: () => { currentTimeMs: number };
}

export type DialogueArrangementPreview =
  | ({ ok: true } & DialogueArrangementTiming)
  | { ok: false; message: string };

/**
 * Renderer-side owner for dialogue authoring. It pulls the current shot from the
 * ShotStore, reads the Timeline playhead as a plain point-time at commit, calls
 * the domain `DialogueService`, and funnels every mutation through
 * `EditorProjectStore.updateProject` so each action becomes exactly one History
 * command. It never mutates the project object directly and never imports the
 * Timeline store into the domain layer.
 */
export class DialogueStore {
  private readonly autoSubtitleAudio: AutoSubtitleAudioService;

  constructor(
    private readonly editorStore: EditorProjectStore,
    private readonly shotSelection: CurrentShotSelection,
    private readonly service: DialogueService,
    private readonly timelineUi: TimelineUiPointTime,
    private readonly dialogueSelection: {
      select: (dialogueId: string) => void;
    },
  ) {
    this.autoSubtitleAudio = new AutoSubtitleAudioService(this.service);
  }

  duplicate(dialogueId: string): void {
    const { value: createdId } = this.editShotWithResult(
      (project, shotId) => {
        const result = this.service.duplicate(project, shotId, dialogueId);
        return { project: result.project, value: result.dialogueId };
      },
      '复制对白',
    );
    this.dialogueSelection.select(createdId);
  }

  create(characterId: string, text: string, prepareAudio?: PrepareDialogueAudioInput): string {
    return this.createOne({ characterId, text, prepareAudio }, 'Add dialogue');
  }

  /** Creates one narration line: a formless speaker with real audio support. */
  createNarrator(text: string, prepareAudio?: PrepareDialogueAudioInput): string {
    return this.createOne({ speakerType: 'narrator', text, prepareAudio }, 'Add narration');
  }

  private createOne(
    speaker: ({ characterId: string } | { speakerType: 'narrator' }) & { text: string; prepareAudio?: PrepareDialogueAudioInput },
    label: string,
  ): string {
    const { value: createdId } = this.editShotWithResult((project, shotId) => {
      const pointTimeMs = this.timelineUi.getSnapshot().currentTimeMs;
      const next = this.service.create(project, { shotId, pointTimeMs, ...speaker });
      const shot = next.shots.find((candidate) => candidate.id === shotId)!;
      return { project: next, value: shot.dialogues[shot.dialogues.length - 1]!.id };
    }, label);
    this.dialogueSelection.select(createdId);
    return createdId;
  }

  /**
   * Commits a batch of resolved lines as a single History command. The point-time
   * is captured once at commit, so one Undo reverts the entire batch.
   */
  createMany(
    lines: ReadonlyArray<{
      characterId?: string;
      speakerType?: 'character' | 'narrator';
      text: string;
      prepareAudio?: PrepareDialogueAudioInput;
      speakerLayerId?: string;
    }>,
  ): void {
    if (lines.length === 0) return;
    this.editShot(
      (project, shotId) =>
        this.service.createMany(project, {
          shotId,
          pointTimeMs: this.timelineUi.getSnapshot().currentTimeMs,
          lines,
        }),
      'Paste dialogues',
    );
  }

  /**
   * Commits a validated batch of timed dialogues + real audio clips (and an
   * explicitly confirmed shot extension, when needed) in one updateProject
   * call so the entire batch is a single Undo/Redo command.
   */
  applyAudioBatch(input: {
    startMs?: number;
    gapMs?: number;
    speechPace?: number;
    overlap?: boolean;
    rows: readonly DialogueAudioScheduleRowInput[];
    extendShotToMs?: number;
  }): ApplyDialogueAudioScheduleResult {
    const { value: result } = this.editShotWithResult((project, shotId) => {
      const startMs = input.startMs ?? this.timelineUi.getSnapshot().currentTimeMs;
      const applied = this.autoSubtitleAudio.apply(project, {
        shotId,
        startMs,
        gapMs: input.gapMs,
        speechPace: input.speechPace,
        overlap: input.overlap,
        rows: input.rows,
        ...(input.extendShotToMs !== undefined ? { extendShotToMs: input.extendShotToMs } : {}),
      });
      return { project: applied.project, value: applied };
    }, '生成字幕与配音');
    if (result.dialogueIds.length > 0) {
      this.dialogueSelection.select(result.dialogueIds[0]!);
    }
    return result;
  }

  /** Apply edits to existing formal rows as one History entry, retaining rejected rows for correction. */
  editFormalRows(rows: readonly {
    dialogueId: string;
    changes?: Omit<UpdateDialogueInput, 'shotId' | 'dialogueId'>;
    voice?: PrepareDialogueAudioInput;
    clearVoice?: boolean;
    remove?: boolean;
  }[]): { succeededIds: readonly string[]; failures: readonly { dialogueId: string; message: string }[] } {
    return this.editShotWithResult((project, shotId) => {
      let next = project;
      const succeededIds: string[] = [];
      const failures: { dialogueId: string; message: string }[] = [];
      const used = new Set<string>();
      for (const row of rows) {
        if (used.has(row.dialogueId)) continue;
        used.add(row.dialogueId);
        try {
          let candidate = next;
          if (row.remove) candidate = this.service.remove(candidate, shotId, row.dialogueId);
          else {
            if (row.changes) candidate = this.service.update(candidate, { ...row.changes, shotId, dialogueId: row.dialogueId });
            if (row.clearVoice) {
              const line = candidate.shots.find(({ id }) => id === shotId)?.dialogues.find(({ id }) => id === row.dialogueId);
              if (line?.audioClipId) candidate = this.service.unbindAudio(candidate, shotId, row.dialogueId);
              else if (line?.preparedAudio) candidate = this.service.prepareDialogueAudio(candidate, shotId, row.dialogueId, null);
            } else if (row.voice) {
              const line = candidate.shots.find(({ id }) => id === shotId)?.dialogues.find(({ id }) => id === row.dialogueId);
              if (!line) throw new Error('已有对白不存在。');
              candidate = line.endMs > line.startMs
                ? this.service.bindAudio(candidate, { ...row.voice, dialogueId: line.id, shotId, preserveRecordingLength: true })
                : this.service.prepareDialogueAudio(candidate, shotId, line.id, row.voice);
            }
          }
          next = candidate;
          succeededIds.push(row.dialogueId);
        } catch (error) {
          failures.push({ dialogueId: row.dialogueId, message: error instanceof Error ? error.message : '无法应用这一行。' });
        }
      }
      return { project: next, value: { succeededIds, failures } };
    }, '批量编辑已有对白').value;
  }

  updatePresentation(
    dialogueIds: readonly string[],
    changes: Pick<UpdateDialogueInput, 'subtitleHidden' | 'subtitleStyleInherits' | 'subtitleLocalStyle' | 'autoSpeechDisabled' | 'speechPerformance'>,
  ): void {
    if (dialogueIds.length === 0) return;
    this.editShot((project, shotId) => [...new Set(dialogueIds)].reduce((next, dialogueId) =>
      this.service.update(next, { ...changes, shotId, dialogueId }), project), '批量编辑对白表现');
  }

  update(
    dialogueId: string,
    input: {
      speakerType?: 'character' | 'narrator';
      characterId?: string;
      voiceContext?: UpdateDialogueInput['voiceContext'];
      voiceProfileId?: string | null;
      speakerLayerId?: string;
      useAutomaticSpeaker?: boolean;
      subtitleHidden?: boolean;
      subtitleAnchorY?: number | null;
      subtitleRevealMs?: UpdateDialogueInput['subtitleRevealMs'];
      subtitleStyleInherits?: boolean;
      subtitleLocalStyle?: import('../../domain/models/subtitle').SubtitleStyleOverride | null;
      autoSpeechDisabled?: boolean;
      speechPerformance?: UpdateDialogueInput['speechPerformance'];
      audioDurationMode?: 'auto' | 'manual';
      subtitleWindow?: { startMs: number; endMs: number } | null;
      text?: string;
    },
  ): void {
    this.editShot(
      (project, shotId) => this.service.update(project, { shotId, dialogueId, ...input }),
      'Edit dialogue',
    );
  }

  setTiming(dialogueId: string, startMs: number, endMs: number): void {
    this.editShot(
      (project, shotId) =>
        this.service.setTiming(project, { shotId, dialogueId, startMs, endMs } satisfies SetDialogueTimingInput),
      'Set dialogue timing',
    );
  }

  replaceText(scope: 'shot' | 'project', query: string, replacement: string, match?: DialogueTextMatch): void {
    const shotId = this.shotSelection.getCurrentShotId();
    if (!this.editorStore.getSnapshot() || (scope === 'shot' && !shotId)) return;
    this.editorStore.editProject(
      (project) =>
        this.service.replaceText(
          project,
          { query, shotId: scope === 'shot' ? shotId : null },
          replacement,
          match,
        ),
      '替换台词',
    );
  }

  prepareVoice(dialogueId: string, source: PrepareDialogueAudioInput | null): void {
    this.editShot((project, shotId) => this.service.prepareDialogueAudio(project, shotId, dialogueId, source), '准备对白配音');
  }

  fitVoice(dialogueId: string): void {
    this.editShot((project, shotId) => this.service.fitDialogueToVoice(project, shotId, dialogueId), '按配音重新适配对白时长');
  }

  private bindingGeneration = 0;

  bindAudio(dialogueId: string, assetId: string, current = () => true): void | Promise<void> {
    const generation = ++this.bindingGeneration;
    const bind = (recordingSteps?: RecordingSteps) => this.editShot(
      (project, shotId) => this.service.bindAudio(project, { shotId, dialogueId, assetId, recordingSteps,
        preserveRecordingLength: true } satisfies BindDialogueAudioInput),
      'Bind dialogue audio',
    );
    const snapshot = this.editorStore.getSnapshot();
    const shotId = this.shotSelection.getCurrentShotId();
    const shot = snapshot?.project.shots.find(row => row.id === shotId);
    if (!snapshot || !shot?.dialogues.some(d => d.id === dialogueId && d.speechSteps)) return bind();
    const instance = this.editorStore.getProjectInstanceId();
    const pending = prepareRecordingSteps(snapshot, shot, dialogueId, assetId, window.pandaStage.assets);
    if (!pending) return bind();
    return pending.then(steps => {
      if (!current() || generation !== this.bindingGeneration || this.shotSelection.getCurrentShotId() !== shotId ||
          this.editorStore.getSnapshot() !== snapshot || this.editorStore.getProjectInstanceId() !== instance)
        throw Error('配音目标已变化，请重新选择。');
      this.editorStore.assertAssetNotDeleting(assetId);
      bind(steps);
    });
  }

  editBoundAudio(input: Omit<EditBoundDialogueAudioInput, 'shotId'>): void {
    this.editShot((project, shotId) => this.service.editBoundAudio(project, { ...input, shotId }), '精调对白配音');
  }

  trimBoundAudioEdges(input: Pick<EditBoundDialogueAudioInput, 'dialogueId' | 'sourceStartMs' | 'sourceEndMs'>): void {
    this.editShot((project, shotId) => this.service.trimBoundAudioEdges(project, { ...input, shotId }), '裁切对白首尾静音');
  }

  mixBoundRecording(dialogueId: string, mix: { volume: number; muted: boolean }): void {
    this.editShot((project, shotId) => this.service.setIndependentRecordingMix(project, shotId, dialogueId, mix), '调整对白混音');
  }

  unbindAudio(dialogueId: string): void {
    this.editShot(
      (project, shotId) => this.service.unbindAudio(project, shotId, dialogueId),
      'Remove dialogue audio',
    );
  }

  resizeBoundAudioEnd(dialogueId: string, endMs: number): void {
    this.editShot(
      (project, shotId) =>
        this.service.resizeBoundAudioEnd(project, { shotId, dialogueId, endMs } satisfies ResizeBoundAudioEndInput),
      'Trim dialogue audio',
    );
  }

  arrange(dialogueId: string, frameSpanMs: number, startMs?: number): void {
    this.editShot(
      (project, shotId) =>
        this.service.arrange(project, {
          shotId,
          dialogueId,
          frameSpanMs,
          ...(startMs === undefined ? {} : { startMs }),
        } satisfies ArrangeDialogueInput),
      'Arrange dialogue',
    );
  }

  /** Resolve the existing arrangement rule without touching Project/History. */
  previewArrange(
    dialogueId: string,
    frameSpanMs: number,
    startMs: number,
  ): DialogueArrangementPreview {
    try {
      const { project, shotId } = this.context();
      const timing = this.service.getArrangementTiming(project, {
        shotId,
        dialogueId,
        frameSpanMs,
        startMs,
      });
      return { ok: true, ...timing };
    } catch (nextError) {
      return {
        ok: false,
        message:
          nextError instanceof Error ? nextError.message : '字幕安排失败。',
      };
    }
  }

  move(dialogueId: string, deltaMs: number): void {
    this.editShot(
      (project, shotId) =>
        this.service.move(project, { shotId, dialogueId, deltaMs } satisfies MoveDialogueInput),
      'Move dialogue',
    );
  }

  reflowTimed(dialogueIds: readonly string[], startMs: number): void {
    this.editShot(
      (project, shotId) => this.service.reflowTimed(project, { shotId, dialogueIds, startMs }),
      '重排所选对白',
    );
  }

  /** Read-only batch shift preview; never writes to Project or History. */
  planMoveMany(
    dialogueIds: readonly string[],
    deltaMs: number,
    options: {
      sharedClipPolicy?: SharedAudioClipPolicy;
      boundaryMode?: BatchBoundaryMode;
    } = {},
  ): DialogueBatchMovePlan {
    const { project, shotId } = this.context();
    return this.service.planMoveMany(project, this.buildMoveManyInput(shotId, dialogueIds, deltaMs, options));
  }

  /** Commits a batch dialogue shift as a single History command. */
  moveMany(
    dialogueIds: readonly string[],
    deltaMs: number,
    options: {
      sharedClipPolicy?: SharedAudioClipPolicy;
      boundaryMode?: BatchBoundaryMode;
    } = {},
  ): void {
    this.editShot(
      (project, shotId) =>
        this.service.moveMany(project, this.buildMoveManyInput(shotId, dialogueIds, deltaMs, options)),
      'Batch move dialogues',
    );
  }

  resize(
    dialogueId: string,
    edge: ResizeDialogueInput['edge'],
    timeMs: number,
  ): void {
    this.editShot(
      (project, shotId) =>
        this.service.resize(project, { shotId, dialogueId, edge, timeMs } satisfies ResizeDialogueInput),
      'Resize dialogue',
    );
  }

  remove(dialogueId: string): void {
    this.editShot(
      (project, shotId) => this.service.remove(project, shotId, dialogueId),
      'Delete dialogue',
    );
  }

  private buildMoveManyInput(
    shotId: string,
    dialogueIds: readonly string[],
    deltaMs: number,
    options: {
      sharedClipPolicy?: SharedAudioClipPolicy;
      boundaryMode?: BatchBoundaryMode;
    },
  ): MoveManyDialoguesInput {
    return {
      shotId,
      dialogueIds,
      deltaMs,
      ...(options.sharedClipPolicy !== undefined ? { sharedClipPolicy: options.sharedClipPolicy } : {}),
      ...(options.boundaryMode !== undefined ? { boundaryMode: options.boundaryMode } : {}),
    };
  }

  private editShot(mutation: (project: Project, shotId: string) => Project, label: string): void {
    this.editorStore.editProject((project) => mutation(project, this.requireShotId()), {
      label,
      noProjectMessage: '请先打开项目并选择镜头。',
    });
  }

  private editShotWithResult<T>(
    mutation: (project: Project, shotId: string) => { project: Project; value: T },
    label: string,
  ): { project: Project; value: T; changed: boolean } {
    return this.editorStore.editProjectWithResult((project) => mutation(project, this.requireShotId()), {
      label,
      noProjectMessage: '请先打开项目并选择镜头。',
    });
  }

  private requireShotId(): string {
    const shotId = this.shotSelection.getCurrentShotId();
    if (!shotId) throw new Error('请先打开项目并选择镜头。');
    return shotId;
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

export const dialogueStore = new DialogueStore(
  editorProjectStore,
  shotStore,
  new DialogueService({ ownsValidatedSnapshot: editorProjectStore.ownsValidatedSnapshot }),
  timelineUiStore,
  dialogueSelectionStore,
);
