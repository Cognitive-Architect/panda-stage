import { FollowMethodActionSchema, FollowMethodLibrarySchema, type FollowMethodAction } from '../models/rehearsalFollowMethod';
import { ProjectSchema, type Project } from '../models/project';

/** A duplicate project does not inherit authority to enable an old project's method. */
export const readFollowMethodLibrary = (project: Project) =>
  project.rehearsalFollowMethods?.ownerProjectId === project.id ? project.rehearsalFollowMethods : undefined;

export const followMethodProcedure = {
  inputs: ['原版与两种候选（同一镜头）', '新演员及其可核验骨点', '共同原景帧范围'],
  steps: ['按原景尺寸换算跟拍框比例', '逐版选择新演员支撑点，核对共同帧', '遇到遮挡逐版手标或保留原景'],
  expected: '只产生三版跟拍观察，不复制旧演员动作，不替换当前工程的演法。',
  fallback: '跳过跟拍看原景；无法核对骨点或遮挡时保留原景，不猜像素。',
} as const;

export function editFollowMethodLibrary(project: Project, input: FollowMethodAction) {
  const action = FollowMethodActionSchema.parse(input);
  const prior = readFollowMethodLibrary(project);
  if (action.kind === 'list') return { project, library: prior, procedure: followMethodProcedure };
  const next = { ...prior, ownerProjectId: project.id };
  switch (action.kind) {
    case 'propose': {
      if (prior?.proposal) throw Error('先明确采用或放弃待定方法。');
      next.proposal = { id: crypto.randomUUID(), method: action.method, condition: action.condition,
        ...(action.occludedAdvice && { occludedAdvice: action.occludedAdvice }), trialApproved: false };
      break;
    }
    case 'approve-trial': {
      if (prior?.proposal?.id !== action.proposalId) throw Error('待定方法已变化。');
      if (prior.proposal.trialApproved) return { project, library: prior, procedure: followMethodProcedure };
      next.proposal = { ...prior.proposal, trialApproved: true };
      break;
    }
    case 'activate': {
      if (prior?.proposal?.id !== action.proposalId || !prior.proposal.trialApproved)
        throw Error('须先明确批准试用此版本，再单独启用。');
      const { trialApproved: _approved, ...entry } = prior.proposal;
      void _approved;
      next.previous = prior.active ?? prior.paused ?? prior.previous;
      next.active = entry;
      delete next.paused;
      delete next.proposal;
      break;
    }
    case 'discard':
      if (prior?.proposal?.id !== action.proposalId) throw Error('待定方法已变化。');
      delete next.proposal;
      break;
    case 'disable':
      if (prior?.active?.id !== action.activeId) throw Error('启用方法已变化。');
      next.paused = prior.active;
      delete next.active;
      break;
    case 'restore':
      if (prior?.previous?.id !== action.previousId) throw Error('旧方法已变化。');
      next.active = prior.previous;
      next.previous = prior.active ?? prior.paused;
      delete next.paused;
      break;
    case 'resume':
      if (prior?.active || prior?.paused?.id !== action.pausedId) throw Error('停用方法已变化。');
      next.active = prior.paused;
      delete next.paused;
      break;
  }
  const library = FollowMethodLibrarySchema.parse(next);
  const updated = ProjectSchema.parse({ ...project, rehearsalFollowMethods: library, updatedAt: new Date().toISOString() });
  return { project: updated, library, procedure: followMethodProcedure };
}
