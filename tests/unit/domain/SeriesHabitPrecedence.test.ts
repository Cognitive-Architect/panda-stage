import { describe, expect, it } from 'vitest';
import { habitScopeRank, resolveHabitPrecedence } from '../../../src/domain/services/SeriesHabitPrecedence';
import type { SeriesHabitScope } from '../../../src/shared/desktop-automation-series-api';

describe('series habit precedence', () => {
  const context = { episodeId: 'ep', projectId:'exact-project', shotId: 'shot', storyTime: 12, identityIds: new Set(['hero']) };
  const rank = (target: SeriesHabitScope['target'], start = 0, end = 13) => habitScopeRank({
    kind: 'habit', key: 'pose', story: { start, end }, target,
  }, context);
  it('matches the actual shot, work, cast identity and half-open story time', () => {
    expect(rank({ kind: 'shot', episodeId: 'ep', shotId: 'shot' })).toBe(4);
    expect(rank({ kind: 'shot', episodeId: 'other', shotId: 'shot' })).toBe(0);
    expect(rank({ kind: 'work', episodeId: 'ep' })).toBe(3);
    expect(rank({ kind: 'character', identityId: 'hero' })).toBe(2);
    expect(rank({ kind: 'character', identityId: 'same-name' })).toBe(0);
    expect(rank({kind:'genre',label:'喜剧',members:[{episodeId:'ep',projectId:'exact-project'}]})).toBe(1.5);
    expect(rank({kind:'studio',label:'工作室',members:[{episodeId:'ep',projectId:'same-title-other-id'}]})).toBe(0);
    expect(rank({ kind: 'series' }, 12)).toBe(1);
    expect(rank({ kind: 'series' }, 0, 12)).toBe(0);
  });
  it('does not silently choose conflict, stale upper scope or an unrelated lower example', () => {
    const low = { rank: 1, usage: 'example' as const, verified: true };
    const high = { rank: 4, usage: 'counterexample' as const, verified: true };
    expect(resolveHabitPrecedence([low, high])).toEqual({ status: 'exception', candidates: [high], lower: [low] });
    expect(resolveHabitPrecedence([low, { ...high, verified: false }]).status).toBe('unverified');
    expect(resolveHabitPrecedence([low, high, { ...high, usage: 'example' }]).status).toBe('conflict');
  });
});
