import {
  CharacterBoneService,
  characterBonePoseValues,
  type AnimationMotionValues,
  type CharacterBonePoseInput,
  type Project,
} from '../../../domain';
import type { EditorProjectSnapshot, EditorProjectStore } from '../../stores/EditorProjectStore';

export type CharacterBonePoseGestureCommitResult = 'committed' | 'noop' | 'stale';

const STALE_MESSAGE = '工程、镜头、骨骼或时间已变化，操作已取消。';

/**
 * One owned direct-posing gesture (#1490). It captures the start Project once,
 * builds every preview through the formal `CharacterBoneService` (so the draft
 * is a real evaluated candidate, never a second FK implementation), and writes
 * that candidate back exactly once when the gesture is committed.
 */
export class CharacterBonePoseGesture {
  private readonly before: EditorProjectSnapshot;
  private readonly instanceId: number | null;
  private readonly service = new CharacterBoneService();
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
   */
  preview(changes: Partial<AnimationMotionValues>): Project | null {
    if (this.isStale() || this.stale()) throw new Error(STALE_MESSAGE);
    this.candidate = this.service.applyBonePose(this.before.project, this.input, changes);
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
    this.editor.updateProject(candidate, '摆骨骼姿势');
    return 'committed';
  }

  /** Drops the draft without touching Project, revision, dirty flag or History. */
  cancel(): void {
    this.finished = true;
    this.candidate = null;
  }
}
