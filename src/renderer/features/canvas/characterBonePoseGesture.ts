import {
  CharacterEndEffectorLockService,
  characterBonePoseValues,
  type AnimationMotionValues,
  type CharacterBonePoseInput,
  type Project,
} from '../../../domain';
import type { EditorProjectSnapshot, EditorProjectStore } from '../../stores/EditorProjectStore';

export type CharacterBonePoseGestureCommitResult = 'committed' | 'noop' | 'stale';

const STALE_MESSAGE = '工程、镜头、骨骼或时间已变化，操作已取消。';

/**
 * One owned direct-posing gesture (#1490, #1491). It captures the start Project
 * once, builds every preview through the formal `CharacterEndEffectorLockService`
 * seam (so the draft is a real evaluated candidate, never a second FK
 * implementation), and writes that candidate back exactly once when the gesture
 * is committed.
 *
 * `applyBonePoseWithLocks` delegates to `CharacterBoneService.applyBonePose` when
 * the Layer has no locks, and otherwise runs `solveAtFrame` in the same single
 * Project update. A Canvas pelvis drag therefore writes the moved root pose and
 * the affected leg pose keys atomically as one Undo, exactly like the Inspector.
 */
export class CharacterBonePoseGesture {
  private readonly before: EditorProjectSnapshot;
  private readonly instanceId: number | null;
  private readonly service = new CharacterEndEffectorLockService();
  /** Authored pose values at gesture start, used as the drag base. */
  readonly values: AnimationMotionValues;
  readonly input: CharacterBonePoseInput;
  private candidate: Project | null = null;
  private finished = false;

  constructor(
    private readonly editor: EditorProjectStore,
    input: CharacterBonePoseInput,
    private readonly isCurrent: () => boolean,
  ) {
    const before = editor.getSnapshot();
    if (!before) throw new Error('请先打开项目。');
    this.before = before;
    this.instanceId = editor.getProjectInstanceId();
    this.input = input;
    this.values = characterBonePoseValues(before.project, input);
  }

  /** True when this gesture no longer owns the live editor context. */
  isStale(): boolean {
    return this.finished || this.stale();
  }

  private stale(): boolean {
    return (
      this.editor.getSnapshot() !== this.before ||
      this.editor.getProjectInstanceId() !== this.instanceId ||
      !this.isCurrent()
    );
  }

  /**
   * Builds the formal evaluation candidate for the given pose changes without
   * writing it. Returns `null` when the candidate is identical to the start
   * Project, so the Canvas can drop the preview.
   *
   * #1491: a drag that returns to its start pose never persists solved leg keys;
   * the lock seam returns the untouched start Project for that net-zero change,
   * so `preview` is `null` and `commit` is `noop`.
   */
  preview(changes: Partial<AnimationMotionValues>): Project | null {
    if (this.isStale() || this.stale()) throw new Error(STALE_MESSAGE);
    this.candidate = this.service.applyBonePoseWithLocks(this.before.project, this.input, changes);
    return this.candidate === this.before.project ? null : this.candidate;
  }

  /** Commits the last preview at most once; any later call is `stale`. */
  commit(): CharacterBonePoseGestureCommitResult {
    if (this.finished) return 'stale';
    const candidate = this.candidate;
    this.finished = true;
    this.candidate = null;
    if (!candidate || candidate === this.before.project) return 'noop';
    if (this.stale()) return 'stale';
    const { changed } = this.editor.editProjectWithResult(
      () => ({ project: candidate, value: undefined }),
      {
        label: this.input.autoKey === false ? '编辑实例骨骼基础姿势' : '摆骨骼姿势',
        guard: {
          snapshot: this.before,
          projectInstanceId: this.instanceId,
          onStale: () => new Error(STALE_MESSAGE),
        },
      },
    );
    return changed ? 'committed' : 'noop';
  }

  /** Drops the draft without touching Project, revision, dirty flag or History. */
  cancel(): void {
    this.finished = true;
    this.candidate = null;
  }
}
