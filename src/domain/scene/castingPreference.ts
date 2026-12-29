/** Compare like-for-like evidence. Counts from a name scan are only hints.
 * A contact audition uses its own measured rows; the two are never pooled. */
export const castingPreferences = ['effect', 'appearance', 'performance', 'effort'] as const;
export type CastingPreference = typeof castingPreferences[number];
export type CastFit = {
  storyGaps: number;
  continuityConflicts: number;
  continuityMatches: number;
  performanceGaps: number;
  appearanceGaps: number;
  workItems: number;
  risks: number;
};

/** Aesthetic preferences are tie-breakers *after* story and identity.
 * Work is a count of known obligations, not time, cost or acceptance. */
export function compareCastFit(a: CastFit, b: CastFit, preference: CastingPreference = 'effect') {
  const story = a.storyGaps - b.storyGaps || a.continuityConflicts - b.continuityConflicts ||
    b.continuityMatches - a.continuityMatches;
  if (story) return story;
  const performance = a.performanceGaps - b.performanceGaps;
  const appearance = a.appearanceGaps - b.appearanceGaps;
  const work = a.workItems - b.workItems;
  const risk = a.risks - b.risks;
  switch (preference) {
    case 'appearance': return appearance || performance || risk || work;
    case 'performance': return performance || risk || appearance || work;
    case 'effort': return work || risk || performance || appearance;
    case 'effect': return performance || appearance || work || risk;
  }
}

type Audition = {
  name?: string;
  styleNote?: string;
  unavailable?: string;
  evidence?: readonly { status: 'supported' | 'needs-alternative' | 'missing' | 'not-tried';
    layout?: { possibleOccluderLayerIds: readonly string[] } }[];
};

export function rankAuditions<T extends Audition>(rows: readonly T[], preference: CastingPreference,
  stylePreference: string | undefined, required: number) {
  const terms = stylePreference?.normalize('NFKC').toLowerCase().split(/[\s,，、]+/u).filter(Boolean) ?? [];
  return rows.map(row => {
    const text = [row.name, row.styleNote].join(' ').normalize('NFKC').toLowerCase();
    const appearanceGaps = terms.filter(t => !text.includes(t)).length;
    const beats = row.evidence ?? [];
    const supported = beats.filter(beat => beat.status === 'supported').length;
    const fixes = beats.filter(beat => beat.status === 'missing' || beat.status === 'needs-alternative').length;
    const unknown = Math.max(0, required - fixes - supported);
    const risk = beats.filter(beat => beat.layout?.possibleOccluderLayerIds.length).length;
    const fit: CastFit = { storyGaps: Number(!!row.unavailable), continuityConflicts: 0, continuityMatches: 0,
      performanceGaps: required - supported, appearanceGaps,
      workItems: fixes + unknown + appearanceGaps, risks: risk + unknown };
    return { row, fit, supported, unknown, fixes };
  }).sort((a, b) => compareCastFit(a.fit, b.fit, preference));
}
