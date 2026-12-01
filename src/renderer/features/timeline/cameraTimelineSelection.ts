import type { Shot, ShotCameraOverride } from '../../../domain';
import { audioClipSelectionStore } from '../../stores/audioClipSelectionStore';
import { dialogueSelectionStore } from '../../stores/dialogueSelectionStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { timelineUiStore } from './timelineUiStore';

export function selectCameraTimelineTarget(
  shot: Pick<Shot, 'id' | 'durationMs'>,
  target: number | Pick<ShotCameraOverride, 'id' | 'startMs'>,
  seek = true,
): void {
  if (shotStore.getCurrentShotId() !== shot.id) return;
  selectionStore.clear();
  dialogueSelectionStore.clear();
  audioClipSelectionStore.clear();
  if (typeof target === 'number') {
    shotStore.selectCameraOverride(null);
    shotStore.selectCameraKey(target);
  } else {
    shotStore.selectCameraKey(null);
    shotStore.selectCameraOverride(target.id);
  }
  if (seek) timelineUiStore.seek(typeof target === 'number' ? target : target.startMs, shot.durationMs);
}
