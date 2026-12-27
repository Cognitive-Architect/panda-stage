import { AudioClipService, type Project, type StandaloneAudioRole } from '../../domain';
import { editorProjectStore, type EditorProjectStore } from './EditorProjectStore';
import { shotStore, type ShotStore } from './shotStore';
import { audioClipSelectionStore } from './audioClipSelectionStore';

/** The renderer authoring boundary: one Project snapshot and one History command per action. */
export class AudioClipStore {
  constructor(
    private readonly editor: EditorProjectStore,
    private readonly shots: Pick<ShotStore, 'getCurrentShotId'>,
    private readonly service: AudioClipService,
    private readonly selection: { select: (id: string) => void },
  ) {}

  create(assetId: string, role: StandaloneAudioRole, startMs: number, trim?: { offsetMs: number; endMs: number }): string {
    this.editor.assertAssetNotDeleting(assetId);
    const { value: id } = this.editor.editProjectWithResult(
      (project) => {
        const shotId = this.requireShotId();
        const next = this.service.create(project, { shotId, assetId, role, startMs, ...trim });
        return { project: next, value: next.shots.find((shot) => shot.id === shotId)!.audioClips.at(-1)!.id };
      },
      { label: 'Add standalone audio', noProjectMessage: 'Open a Project and select a Shot before authoring audio.' },
    );
    this.selection.select(id);
    return id;
  }

  move(clipId: string, startMs: number): void {
    this.editShot((project, shotId) => this.service.move(project, { shotId, clipId, startMs }), 'Move standalone audio');
  }

  trimStart(clipId: string, startMs: number): void {
    this.editShot((project, shotId) => this.service.trimStart(project, { shotId, clipId, startMs }), 'Trim standalone audio start');
  }

  trimEnd(clipId: string, endMs: number): void {
    this.editShot((project, shotId) => this.service.trimEnd(project, { shotId, clipId, endMs }), 'Trim standalone audio end');
  }

  setMuted(clipId: string, muted: boolean): void {
    this.editShot((project, shotId) => this.service.setMuted(project, { shotId, clipId, muted }), 'Set standalone audio mute');
  }

  setVolume(clipId: string, volume: number): void {
    this.editShot((project, shotId) => this.service.setVolume(project, { shotId, clipId, volume }), 'Change standalone audio gain');
  }

  rename(clipId: string, name: string): void {
    this.editShot((project, shotId) => this.service.rename(project, { shotId, clipId, name }), '重命名音频片段');
  }

  resetTrim(clipId: string): void {
    this.editShot((project, shotId) => this.service.resetTrim(project, { shotId, clipId }), '恢复音频裁剪');
  }

  duplicate(clipId: string, startMs?: number): string {
    const { value: id } = this.editor.editProjectWithResult(
      (project) => {
        const shotId = this.requireShotId();
        const next = this.service.duplicate(project, { shotId, clipId, startMs });
        return { project: next, value: next.shots.find((shot) => shot.id === shotId)!.audioClips.at(-1)!.id };
      },
      { label: '创建音频片段副本', noProjectMessage: 'Open a Project and select a Shot before authoring audio.' },
    );
    this.selection.select(id);
    return id;
  }

  split(clipId: string, atMs: number): void {
    this.editShot((project, shotId) => this.service.split(project, { shotId, clipId, atMs }), '分割音频片段');
  }

  remove(clipId: string): void {
    this.editShot((project, shotId) => this.service.remove(project, { shotId, clipId }), 'Delete standalone audio');
  }

  private editShot(mutation: (project: Project, shotId: string) => Project, label: string): void {
    this.editor.editProject((project) => mutation(project, this.requireShotId()), {
      label,
      noProjectMessage: 'Open a Project and select a Shot before authoring audio.',
    });
  }

  private requireShotId(): string {
    const shotId = this.shots.getCurrentShotId();
    if (!shotId) throw new Error('Open a Project and select a Shot before authoring audio.');
    return shotId;
  }
}

export const audioClipStore = new AudioClipStore(editorProjectStore, shotStore, new AudioClipService(), audioClipSelectionStore);
