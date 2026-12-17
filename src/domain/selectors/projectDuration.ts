import type { Project } from '../models/project';
import { editorialClock } from './editorialClock';

export function projectDurationMs(project: Project): number {
  return editorialClock(project).durationMs;
}
