import type { MessageBoxOptions } from 'electron';
import type { ProjectDocument, SavedPerformanceIssue } from '../../shared/project-api';
import type { AutosaveTrackRequest } from '../../shared/recovery-api';
import type {
  UnsavedCloseChoice,
  UnsavedCloseOutcome,
  UnsavedChangesIntent,
  UnsavedChangesResolution,
} from '../../shared/close-guard';
import type { NativeCloseSyncRequest } from '../../shared/native-close-sync';

type Resynchronize = (saved?: NativeCloseSyncRequest['saved']) => Promise<void>;

export interface UnsavedCloseControllerDependencies {
  getDirtyProject: () => AutosaveTrackRequest | null;
  getCurrentProject?: () => AutosaveTrackRequest | null;
  prompt: (
    project: AutosaveTrackRequest,
    intent: UnsavedChangesIntent,
  ) => Promise<UnsavedCloseChoice>;
  save: (project: AutosaveTrackRequest) => Promise<{ proceed: boolean } | void>;
  discard: (project: AutosaveTrackRequest, intent: UnsavedChangesIntent) => Promise<void | (() => void)>;
  confirmHistoryBeforeExit?: (project: AutosaveTrackRequest | null) => Promise<boolean | void>;
  reportSaveFailure: (
    project: AutosaveTrackRequest,
    error: unknown,
    intent: UnsavedChangesIntent,
  ) => void | Promise<void>;
  reportDiscardFailure: (
    project: AutosaveTrackRequest,
    error: unknown,
    intent: UnsavedChangesIntent,
  ) => void | Promise<void>;
}

export function createUnsavedCloseDialogOptions(
  projectName: string,
  intent: UnsavedChangesIntent = 'close',
): MessageBoxOptions {
  const switching = intent === 'switch';
  return {
    type: 'warning',
    buttons: [
      switching ? '保存并切换' : '保存并退出',
      switching ? '不保存并切换' : '不保存',
      '取消',
    ],
    defaultId: 0,
    cancelId: 2,
    noLink: true,
    title: '有未保存的修改',
    message: `“${projectName}”包含未保存的修改。`,
    detail: switching
      ? '保存后切换、不保存直接切换，或取消并继续编辑当前项目。'
      : '保存后退出、不保存直接退出，或取消并继续编辑。',
  };
}

/** Warn on the saved project, but only offer retry for retained, writable history. */
export async function confirmSavedPerformanceIssues(
  saved: Pick<ProjectDocument, 'project' | 'projectRoot' | 'savedPerformanceIssues'>,
  prompt: (options: MessageBoxOptions) => Promise<{ response: number }>,
  retry: (shotId: string) => Promise<SavedPerformanceIssue[]>,
  readIssues: () => Promise<SavedPerformanceIssue[]>,
  justSaved = true,
): Promise<boolean> {
  // The current save response reports only newly failed shots. Read the
  // retained history owner before leaving; old pending entries otherwise
  // disappear with the process even after a later successful save.
  const current = saved.savedPerformanceIssues ?? [];
  // A failure resolving the save root may be reported only on this receipt,
  // not in retained storage. Merge counts instead of double-counting it.
  const mergeOmissions = (retained: SavedPerformanceIssue[]) => {
    const byShot = new Map(retained.map(row => [row.shotId, row]));
    for (const row of current) {
      const existing = byShot.get(row.shotId);
      if (row.omitted > (existing?.omitted ?? 0)) byShot.set(row.shotId, {
        ...existing, shotId: row.shotId, pending: existing?.pending ?? 0, omitted: row.omitted,
      });
    }
    return [...byShot.values()];
  };
  let readUnavailable = false;
  const readCurrent = async () => {
    try { const retained = await readIssues(); readUnavailable = false; return mergeOmissions(retained); }
    catch { readUnavailable = true; return mergeOmissions(current); }
  };
  const initial = await readCurrent();
  const unavailable = (issues: SavedPerformanceIssue[]) => readUnavailable || issues.some(row => row.directoryUnavailable);
  if (!initial.length && !unavailable(initial)) return true;
  const options = (issues: SavedPerformanceIssue[], canRetry: boolean): MessageBoxOptions => {
    const name = (id: string) => saved.project.shots.find(shot => shot.id === id)?.name ?? id;
    const pending = issues.filter(row => row.pending > 0);
    const omitted = issues.filter(row => row.omitted > 0);
    return {
      type: 'warning', title: justSaved ? '工程已保存' : '工程旧动作待补存',
      message: issues.length ? '部分旧动作未存下，原工程与已有历史保持有效。' : '暂时无法确认旧动作是否全部存下。',
      detail: [
        ...(unavailable(issues) ? ['工程目录暂时无法核对；请恢复原目录后重试。不会向替代目录补存；继续退出可能丢失尚在会话内的旧动作。'] : []),
        ...(pending.length ? [`待补存：${pending.map(row => `${name(row.shotId)}（${row.pending} 项）`).join('、')}。请检查磁盘和目录权限；退出软件后不能再补存这些待写入记录。`] : []),
        ...(omitted.length ? [`已省略（不能补存）：${omitted.map(row => `${name(row.shotId)}（${row.omitted} 项）`).join('、')}。`] : []),
      ].join('\n'),
      buttons: canRetry ? [pending.length ? '重试补存' : '重试检查', '继续', '取消'] : ['继续', '取消'],
      defaultId: canRetry ? 0 : 1, cancelId: canRetry ? 2 : 1,
    };
  };
  const canRetry = initial.some(row => row.pending > 0) || unavailable(initial);
  const choice = await prompt(options(initial, canRetry));
  if (!canRetry) return choice.response === 0;
  if (choice.response !== 0) return choice.response === 1;
  // Even a successful read can describe a missing owner. The user may
  // have restored the original directory while the prompt was open.
  let remaining = unavailable(initial) ? await readCurrent() : initial;
  for (const { shotId } of remaining.filter(row => row.pending > 0))
    remaining = mergeOmissions(await retry(shotId).catch(() => { readUnavailable = true; return remaining; }));
  if (remaining.length || unavailable(remaining)) return (await prompt(options(remaining, false))).response === 0;
  return true;
}

function sameCloseVersion(before: AutosaveTrackRequest | null, after: AutosaveTrackRequest | null): boolean {
  if (!before || !after) return before === after;
  return before.projectRoot === after.projectRoot && before.project.id === after.project.id &&
    before.openInstanceId === after.openInstanceId && before.revision === after.revision;
}

function sameCloseSnapshot(before: AutosaveTrackRequest | null, after: AutosaveTrackRequest | null): boolean {
  return sameCloseVersion(before, after) && before?.dirty === after?.dirty;
}

export class UnsavedCloseController {
  private inFlight: Promise<UnsavedChangesResolution> | null = null;
  private explicitSwitchInFlight = false;

  constructor(
    private readonly dependencies: UnsavedCloseControllerDependencies,
  ) {}

  async requestClose(resynchronize?: Resynchronize): Promise<UnsavedCloseOutcome> {
    const resolution = await this.request(
      this.dependencies.getDirtyProject(),
      'close',
      undefined,
      resynchronize,
    );
    return resolution === 'clean' ||
      resolution === 'saved' ||
      resolution === 'discarded'
      ? 'allow-close'
      : resolution === 'saved-cancelled'
        ? 'cancelled'
        : resolution;
  }

  requestSwitch(
    project: AutosaveTrackRequest,
    choice?: Exclude<UnsavedCloseChoice, 'cancel'>,
  ): Promise<Exclude<UnsavedChangesResolution, 'clean'>> {
    return this.request(project, 'switch', choice).then((resolution) => {
      if (resolution === 'clean') {
        throw new Error('A project-switch guard requires a dirty project.');
      }
      return resolution;
    });
  }

  private request(
    project: AutosaveTrackRequest | null,
    intent: UnsavedChangesIntent,
    choice?: UnsavedCloseChoice,
    resynchronize?: Resynchronize,
  ): Promise<UnsavedChangesResolution> {
    if (this.inFlight) return choice || this.explicitSwitchInFlight ? Promise.resolve('cancelled') : this.inFlight;
    this.explicitSwitchInFlight = Boolean(choice);
    const operation = this.run(project, intent, choice, resynchronize).finally(() => {
      if (this.inFlight === operation) {
        this.inFlight = null;
        this.explicitSwitchInFlight = false;
      }
    });
    this.inFlight = operation;
    return operation;
  }

  private closeSnapshot(): AutosaveTrackRequest | null {
    return this.dependencies.getDirtyProject() ?? this.dependencies.getCurrentProject?.() ?? null;
  }

  private async run(
    project: AutosaveTrackRequest | null,
    intent: UnsavedChangesIntent,
    selectedChoice?: UnsavedCloseChoice,
    resynchronize?: Resynchronize,
  ): Promise<UnsavedChangesResolution> {
    while (true) {
      if (!project) {
        if (intent !== 'close') return 'clean';
        // Only this instance and revision are covered by the history check.
        const before = this.closeSnapshot();
        if (this.dependencies.confirmHistoryBeforeExit) {
          if (await this.dependencies.confirmHistoryBeforeExit(before) === false) return 'cancelled';
          // The Renderer may have a newer edit queued that Main has not received.
          await resynchronize?.();
        }
        if (sameCloseSnapshot(before, this.closeSnapshot())) return 'clean';
        project = this.dependencies.getDirtyProject();
        continue;
      }

      const choice = selectedChoice ?? await this.dependencies.prompt(project, intent);
      if (choice === 'cancel') return 'cancelled';
      let proceed = true;
      let finishDiscard: void | (() => void) = undefined;
      if (choice === 'discard') {
        if (intent === 'close') {
          // Cancel leaves recovery intact. Recheck BEFORE cleaning recovery so
          // the old decision cannot discard a newly edited version.
          if (await this.dependencies.confirmHistoryBeforeExit?.(project) === false) return 'cancelled';
          await resynchronize?.();
          if (!sameCloseVersion(project, this.closeSnapshot())) {
            project = this.dependencies.getDirtyProject();
            continue;
          }
        }
        try {
          finishDiscard = await this.dependencies.discard(project, intent);
        } catch (error) {
          await this.dependencies.reportDiscardFailure(project, error, intent);
          return 'discard-failed';
        }
      } else {
        try {
          const saved = await this.dependencies.save(project);
          proceed = saved?.proceed ?? true;
        } catch (error) {
          await this.dependencies.reportSaveFailure(project, error, intent);
          return 'save-failed';
        }
      }
      const resolution = choice === 'discard' ? 'discarded' : 'saved';
      if (intent === 'switch') return proceed ? resolution : 'saved-cancelled';

      // Native save/cleanup and retained-history prompts can all await disk/UI.
      // Reuse the same close handshake, and accept the old decision only for
      // its exact version (Main/Renderer dirty can differ for that version).
      // Cancelling the history prompt cancels leaving, never the write.
      if (choice === 'save' && project.openInstanceId !== undefined) {
        const { projectRoot, project: snapshot, revision, openInstanceId } = project;
        await resynchronize?.({ projectRoot, project: snapshot, revision, openInstanceId });
      } else if (proceed) await resynchronize?.();
      if (!proceed) return 'cancelled';
      const after = this.closeSnapshot();
      if (!after || sameCloseVersion(project, after)) {
        finishDiscard?.();
        return resolution;
      }
      project = this.dependencies.getDirtyProject();
    }
  }
}
