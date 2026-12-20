import type { Project } from '../domain/models/project';
import { editorialClock, editorialView } from '../domain/selectors/editorialClock';
import { exportFrameTimeMs } from '../domain/timeline/frame-grid';
import { resolveExportScope } from './export-types';

export function rehearsalEditorialObservation(project: Project, sequenceId: string, startFrame: number, endFrame: number) {
  const audition = editorialView(project, sequenceId);
  const { durationMs } = editorialClock(audition);
  const startMs = exportFrameTimeMs(startFrame, audition.fps);
  const finalFrameMs = exportFrameTimeMs(endFrame, audition.fps);
  if (finalFrameMs >= durationMs) throw new Error('选段超出作品序列。');
  const endMs = Math.min(durationMs, exportFrameTimeMs(endFrame + 1, audition.fps));
  const scope = { kind: 'range' as const, startMs, endMs };
  return { audition, scope, range: resolveExportScope(audition, scope) };
}
