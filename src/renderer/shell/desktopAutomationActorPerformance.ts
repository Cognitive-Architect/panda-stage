import type { Layer, Project, Shot } from '../../domain/models';
import { inspectActorPerformance, type ActorPerformanceInput } from '../../domain/services/ActorPerformanceService';

export function inspectDesktopActorPerformance(project: Project, shot: Shot, actor: Layer, input: ActorPerformanceInput) {
  return inspectActorPerformance(project, shot, actor, { ...input, includeRehearsalPlan: true });
}
