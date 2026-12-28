import { planActorCalibration, type ActorCalibrationInput } from '../../domain/services/ActorCalibrationService';
import type { Layer, Project, Shot } from '../../domain/models';
import { inspectActorPerformance, type ActorPerformanceInput } from '../../domain/services/ActorPerformanceService';

export function inspectDesktopActorPerformance(project: Project, shot: Shot, actor: Layer, input: ActorPerformanceInput & { calibration?: ActorCalibrationInput }) {
  const fit = inspectActorPerformance(project, shot, actor, { ...input, includeRehearsalPlan: true });
  if (!fit || !input.calibration) return fit;
  const calibration = planActorCalibration(project, shot, actor, input.timeMs, input.calibration);
  return { ...fit, calibration: { basis: calibration.basis, trial: calibration.trial?.receipt } };
}
