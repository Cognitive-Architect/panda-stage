import type { ReferenceMediaRange } from '../../../shared/asset-import-api';
import type { ImageSequenceImport } from '../../../shared/library-image-sequence-api';
import type { VideoPicture } from '../../../shared/video-picture';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';
import { timelineUiStore } from '../timeline/timelineUiStore';

type LibraryClip = Pick<ImageSequenceImport, 'frames' | 'fps' | 'sheet'> | {
  relativePath: string; sourceVersion: string; referenceRange?: ReferenceMediaRange;
};

export async function importLibraryClip(libraryToken: string, selection: LibraryClip,
  place: boolean, mode: 'animation' | 'still' | 'audio' | 'with-audio' = 'animation', picture?: VideoPicture) {
  const snapshot = editorProjectStore.getSnapshot();
  const openInstanceId = editorProjectStore.getProjectInstanceId();
  const shotId = shotStore.getCurrentShotId();
  if (!snapshot?.projectRoot || openInstanceId == null) throw Error('请先打开工程。');
  if (place && !shotId) throw Error('请先选择镜头。');
  const startTimeMs = Math.round(timelineUiStore.getSnapshot().currentTimeMs);
  const placement = place && shotId ? { shotId, startTimeMs } : undefined;
  const scope = { projectId: snapshot.project.id, projectRoot: snapshot.projectRoot, openInstanceId, baseRevision: snapshot.revision };
  const lease = editorProjectStore.acquireProjectOperationLease({ ...scope, revision: snapshot.revision });
  try {
    if (place && (mode === 'audio' || mode === 'with-audio') &&
      startTimeMs >= (snapshot.project.shots.find(row => row.id === shotId)?.durationMs ?? Infinity)) {
      throw Error('播放头已在镜头末尾，请往前移。');
    }
    const reply = await window.pandaStage.projectResourceImport.library!('frames' in selection
      ? { kind: 'sequence-import', libraryToken, scope, imageSequence: { ...selection, ...(placement && { placement }) } }
      : { kind: 'media-import', libraryToken, scope, ...selection, ...(mode === 'audio'
        ? { videoAudio: { placement } }
        : { videoFrames: mode === 'still' ? { mode, placement: placement && { shotId: placement.shotId }, ...(picture && { picture }) }
          : { placement, ...(mode === 'with-audio' && { withAudio: true }), ...(picture && { picture }) } }) });
    if (reply.status === 'error') throw Error(reply.message);
    if (reply.status !== 'media-import') throw Error('请核对导入结果。');
    const result = reply.result;
    if (!result.ok) throw Error(result.error.message);
    if (result.status === 'cancelled') return '';
    if (!result.projectChanged) throw Error('素材未保存，请检查素材和工程。');
    editorProjectStore.acceptSavedProjectCommand(lease, result.project, result.savedRevision,
      'frames' in selection ? '导入图片序列' : mode === 'with-audio' ? '导入逐帧画面和原声'
        : mode === 'audio' ? '提取视频原声' : mode === 'still' ? '导入选段画面' : '导入逐帧动画');
    if (mode === 'with-audio') return '画面和原声已入镜';
    if (mode === 'audio') {
      const clip = placement && result.project.shots.find(row => row.id === placement.shotId)?.audioClips.at(-1);
      return clip ? '已放入音效 ' + (clip.endMs - clip.startMs) / 1000 + ' 秒' : '已存为原声';
    }
    if (mode === 'still') return place ? '图片已入镜' : '已存为图片';
    return place ? '已入镜' : '已存为动画';
  } finally {
    editorProjectStore.releaseProjectOperationLease(lease);
  }
}
