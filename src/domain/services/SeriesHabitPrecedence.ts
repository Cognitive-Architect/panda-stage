import type { SeriesHabitScope } from '../../shared/desktop-automation-series-api';

export interface HabitContext {
  episodeId: string;
  projectId?: string;
  shotId: string;
  storyTime: number;
  identityIds: ReadonlySet<string>;
}

export function habitScopeRank(scope: SeriesHabitScope, context: HabitContext): number {
  if (context.storyTime < scope.story.start || context.storyTime >= scope.story.end) return 0;
  const target = scope.target;
  switch (target.kind) {
    case 'shot': return target.episodeId === context.episodeId && target.shotId === context.shotId ? 4 : 0;
    case 'work': return target.episodeId === context.episodeId ? 3 : 0;
    case 'character': return context.identityIds.has(target.identityId) ? 2 : 0;
    case 'genre':
    case 'studio': return target.members.some(row=>row.episodeId===context.episodeId && row.projectId===context.projectId) ? 1.5 : 0;
    case 'series': return 1;
  }
}

export function resolveHabitPrecedence<T extends { rank: number; usage: 'example' | 'counterexample'; verified: boolean }>(rows: T[]) {
  const highest = Math.max(0, ...rows.map(row => row.rank));
  const candidates = rows.filter(row => row.rank === highest);
  const lower = rows.filter(row => row.rank < highest && row.verified);
  // An unverifiable higher-priority constraint must never make a lower rule
  // appear safely applicable. Equal-priority alternatives need an author.
  const status = !highest ? 'no-applicable' : candidates.some(row => !row.verified) ? 'unverified' :
    candidates.length !== 1 ? 'conflict' : candidates[0]!.usage === 'counterexample' ? 'exception' : 'recommended';
  return { status, candidates: candidates.filter(row => row.verified), lower };
}
