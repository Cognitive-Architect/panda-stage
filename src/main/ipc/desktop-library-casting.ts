import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import { compareCastFit } from '../../domain/scene/castingPreference';
import type { DesktopSeriesCommand } from '../../shared/desktop-automation-series-api';
import type { DesktopAutomationResult, DesktopLibraryCommand } from '../../shared/desktop-automation-api';
import { FlaLibrarySymbolSchema, type ArsenalProfile, type LibraryScanCoverage } from '../../shared/fla-library-api';
import { actorKey, type ArsenalShelf } from './arsenal-shelf';
import { stageSymbolMatcher } from '../services/fla-stage-symbols';
import { librarySymbolCode, searchDesktopLibrary, type SymbolRow, type SymbolSource } from './desktop-automation-library';
import type { createDesktopLibraryDirectoryIndex } from './desktop-automation-library-index';
import type { FlaVisualJobs } from './desktop-library-fla-visual';
import { createPerformanceJoinObservation } from './desktop-library-performance-joins';

type Casting = Extract<DesktopLibraryCommand, { name: 'library.cast' }>;
type Role = Casting['roles'][number];
type Named = { row: SymbolRow; code: string; label: string; source: SymbolSource; recordedAssignment?: boolean };
type Hit = Named & { matched: string[]; missing: string[]; preferred: string[]; beats: string[]; any: string[]; contextHint?: ContextHint; styleHint?: StyleHint };
type SeriesQuery = (command: Extract<DesktopSeriesCommand, { action: 'query' }>) => Promise<DesktopAutomationResult>;
const declaration = z.object({ id: z.string(), context: z.object({ identityId: z.string(), episodeId: z.string(), topic: z.string(),
  story: z.object({ start: z.number(), end: z.number() }) }),
  state: z.object({ kind: z.literal('story-declaration'), value: z.string(), declaredBy: z.string() }),
  evidenceStatus: z.literal('declared'), conflicts: z.array(z.string()) });
type Declaration = z.infer<typeof declaration>;
type ContextHint = { status: 'name-support' | 'potential-name-conflict' | 'unknown'; matched: Declaration[];
  conflicting: Array<{ expected: Declaration; prior: Declaration }>; };
const castStyle = z.object({ scope: z.enum(['shot', 'episode', 'series']), status: z.enum(['checked', 'source-unavailable']),
  evidence: z.array(z.object({ identityId: z.string(), status: z.enum(['declared', 'conflicting', 'unknown']),
    value: z.string().optional(), factIds: z.array(z.string()).optional() })) });
type StyleHint = { status: 'declared-style-name-support' | 'unknown'; scope: NonNullable<Casting['continuityContext']>['styleScope'];
  value?: string; factIds?: string[]; basis: 'authored-name-only' };
const isVisualStyleTopic = (topic: string) => ['画风', '美术风格', 'visual-style', 'art-style'].includes(fold(topic.trim()));
const fold = (name: string) => name.normalize('NFC').toLocaleLowerCase();
const byPurpose = { same: 'exact-selected-first', explore: 'separate-source-name-groups-first',
  variant: 'different-author-name-first', continue: 'declared-story-name-hints-first' } as const;

async function castContext(command: Casting, query: SeriesQuery | undefined, signal: AbortSignal) {
  const context = command.continuityContext;
  if (!context) return undefined;
  const identityIds = [...new Set(command.roles.flatMap(role => role.continuityIdentityId ? [role.continuityIdentityId] : []))];
  const unavailable = { status: 'unavailable' as const, context, current: [] as Declaration[], prior: [] as Declaration[],
    token: undefined, boundIdentityIds: [] as string[], style: undefined };
  if (!query) return unavailable;
  const read = async (storyTime: number, openingShotId?: string) => {
    signal.throwIfAborted();
    const result = await query({ name: 'series.continuity', action: 'query', seriesId: context.seriesId, episodeId: context.episodeId,
      storyTime, identityIds, ...(openingShotId && { openingShotId, ...(context.styleScope && { castStyleScope: context.styleScope }) }), limit: 24, storyEvidencePin: true }).catch(() => undefined);
    signal.throwIfAborted();
    if (!result?.ok) return undefined;
    const proof = z.object({ storyEvidenceToken: z.hash('sha256'), boundIdentityIds: z.array(z.string()) }).safeParse(result.data);
    if (!proof.success) return undefined;
    const facts = z.array(z.unknown()).safeParse(result.data.facts);
    const rows = facts.success ? facts.data.flatMap(row => {
      const parsed = declaration.safeParse(row);
      return parsed.success && identityIds.includes(parsed.data.context.identityId) &&
        parsed.data.context.story.start <= storyTime && storyTime < parsed.data.context.story.end ? [parsed.data] : [];
    }) : [];
    const style = castStyle.safeParse(result.data.castStyle);
    return { rows, style: style.success && style.data.scope === context.styleScope ? style.data : undefined, opening: result.data.opening, partial: result.data.nextOffset !== null || !facts.success,
      token: proof.data.storyEvidenceToken, boundIdentityIds: proof.data.boundIdentityIds };
  };
  const current = await read(context.storyTime, context.openingShotId);
  if (!current) return unavailable;
  const prior = context.priorStoryTime === undefined ? undefined : await read(context.priorStoryTime);
  if (context.priorStoryTime !== undefined && (!prior || prior.token !== current.token)) return unavailable;
  return { status: current.partial || context.priorStoryTime !== undefined && (!prior || prior.partial) ? 'partial' as const :
    current.rows.length ? 'declared' as const : 'no-declarations' as const,
    context, style: current.style, current: current.rows, prior: prior?.rows ?? [], opening: current.opening, token: current.token, boundIdentityIds: current.boundIdentityIds };
}
type CastContext = Awaited<ReturnType<typeof castContext>>;

function storyNameHint(item: Named, role: Role, evidence: CastContext): ContextHint | undefined {
  if (role.purpose !== 'continue') return undefined;
  const own = evidence?.current.filter(fact => fact.context.identityId === role.continuityIdentityId) ?? [];
  const prior = evidence?.prior.filter(fact => fact.context.identityId === role.continuityIdentityId) ?? [];
  const name = fold(item.row.libraryItemName);
  const matched: Declaration[] = [], conflicting: ContextHint['conflicting'] = [];
  for (const expected of own) {
    if (evidence?.context.styleScope && isVisualStyleTopic(expected.context.topic)) continue;
    // Never use contradictory or truncated declaration sets as ranking truth.
    if (evidence?.status !== 'declared' || !evidence.boundIdentityIds.includes(role.continuityIdentityId!) || expected.conflicts.length ||
      own.some(other => other.context.topic === expected.context.topic && other.state.value !== expected.state.value)) continue;
    const earlier = prior.filter(fact => fact.context.topic === expected.context.topic && fact.state.value !== expected.state.value && !fact.conflicts.length);
    if (new Set(earlier.map(fact => fact.state.value)).size > 1) continue;
    const expectedName = fold(expected.state.value), old = earlier[0], oldName = old && fold(old.state.value);
    const expectedHit = name.includes(expectedName), oldHit = !!oldName && name.includes(oldName);
    // E.g. “未受伤” also contains “受伤”: ambiguous substring evidence stays unknown.
    if (expectedHit && oldHit) continue;
    if (expectedHit) matched.push(expected);
    else if (old && oldHit) conflicting.push({ expected, prior: old });
  }
  return { status: conflicting.length ? 'potential-name-conflict' : matched.length ? 'name-support' : 'unknown', matched, conflicting };
}

function styleNameHint(item: Named, role: Role, evidence: CastContext): StyleHint | undefined {
  const scope = evidence?.context.styleScope;
  if (!scope || role.purpose !== 'continue') return;
  const basis = 'authored-name-only' as const;
  const row = evidence.style?.evidence.find(row => row.identityId === role.continuityIdentityId);
  const known = evidence.style?.status === 'checked' && row?.status === 'declared' &&
    row.value && row.factIds?.length && evidence.boundIdentityIds.includes(role.continuityIdentityId!);
  // Whole authored label segments only; e.g. 非写实 is not 写实.
  const authoredLabels = item.row.libraryItemName.split(/[\s/_.·-]+/u).map(fold);
  return known && authoredLabels.includes(fold(row.value!))
    ? { status: 'declared-style-name-support', scope, basis, value: row.value, factIds: row.factIds }
    : { status: 'unknown', scope, basis };
}

// Strip only recognized pose suffixes. An outfit, number, namespace or different
// source keeps a separate group. Even an exact name is a hint about identity.
const pose = /(?:[\s_\-·]*(?:站立|正面|背面|侧面|后背|侧身|抬手|走路|走动|奔跑|跑步|坐下|打坐|受伤|重伤|握拳|拔剑|挥剑|躺下|皱眉|微笑|大笑|闭眼|眨眼|张嘴|惊讶|生气|哭泣|坐|躺))$/u;
function groupName(item: string) {
  const normalized = item.normalize('NFKC').trim();
  let label = normalized;
  while (pose.test(label)) label = label.replace(pose, '');
  const name = label.split('/').at(-1)?.trim() ?? '';
  return name.length >= 2 && !/^(?:元件|图形|symbol|graphic)\s*\d*$/iu.test(name) ? label : normalized;
}

type PerformanceBeat = NonNullable<Role['performanceBeats']>[number];
type Orientation = NonNullable<PerformanceBeat['orientation']>;
const orientationLabels = new Map<string, Orientation>([
  ['正面', 'front'], ['背面', 'back'], ['后背', 'back'], ['侧面', 'side'], ['侧身', 'side'],
  ['左侧面', 'left-side'], ['左侧身', 'left-side'], ['右侧面', 'right-side'], ['右侧身', 'right-side'],
  ['front', 'front'], ['back', 'back'], ['rear', 'back'], ['side', 'side'],
  ['leftside', 'left-side'], ['rightside', 'right-side'],
]);
const nameTokens = (value: string) => value.normalize('NFKC').toLowerCase().trim().split(/[\s_·-]+/u).filter(Boolean);
const requestedBeats = (role: Role) => role.performanceBeats?.map(step => step.phrase) ?? role.beats ?? [];

// For the explicit ordered query alone, strip authored trailing step tokens
// and orientation tokens. Keep the namespace and outfit text. This is still
// a name hint within the source, not a newly recognized actor identity.
function performanceGroupNamer(steps: readonly PerformanceBeat[]) {
  const hints = [...orientationLabels.keys(), ...steps.map(step => step.phrase.normalize('NFKC').toLowerCase())]
    .sort((a, b) => b.length - a.length);
  return (item: string) => {
    let label = item.normalize('NFKC').trim();
    for (;;) {
      const lower = label.toLowerCase();
      const hint = hints.find(value => lower.endsWith(value) && /[\s_·-]/u.test(label.at(-value.length - 1) ?? ''));
      if (!hint) break;
      label = label.slice(0, -hint.length).replace(/[\s_·-]+$/u, '');
    }
    return groupName(label);
  };
}

function authoredOrientation(row: SymbolRow, expected: Orientation) {
  // Deliberately read whole authored tokens from a symbol's leaf/display
  // name only, not parent folders, arbitrary substrings or rendered pixels.
  const evidence = [...new Set([row.libraryItemName.split('/').at(-1) ?? '', ('displayName' in row ? row.displayName?.split('/').at(-1) : undefined) ?? '']
    .flatMap(nameTokens).filter(token => orientationLabels.has(token)))];
  const orientations = [...new Set(evidence.map(token => orientationLabels.get(token)!))];
  if (orientations.length !== 1) return { status: 'declared-orientation-unknown' as const, evidence };
  const actual = orientations[0]!;
  if (actual === expected || expected === 'side' && (actual === 'left-side' || actual === 'right-side'))
    return { status: 'declared-orientation-match' as const, evidence };
  if (actual === 'side' && (expected === 'left-side' || expected === 'right-side'))
    return { status: 'declared-orientation-unknown' as const, evidence };
  return { status: 'declared-orientation-mismatch' as const, evidence };
}
function performanceSegment(step: PerformanceBeat, ranked: Hit[]) {
  const options = ranked.filter(item => item.beats.includes(step.phrase) && !item.missing.length)
    .map(hit => ({ hit, evidence: step.orientation ? authoredOrientation(hit.row, step.orientation) :
      { status: 'action-name-match' as const, evidence: [] } }));
  const best = options.find(row => row.evidence.status === 'action-name-match' || row.evidence.status === 'declared-orientation-match')
    ?? options.find(row => row.evidence.status === 'declared-orientation-unknown') ?? options[0];
  const base = { phrase: step.phrase, ...(step.orientation && { requestedOrientation: step.orientation }),
    missingFrames: null, repairFrames: null };
  if (!best) return { receipt: { ...base, status: 'missing-action-name' as const, orientationEvidence: [] } };
  const { hit, evidence } = best;
  const { root, relativePath, archiveEntry, sourceVersion } = hit.source, libraryItemName = hit.row.libraryItemName;
  return { hit, receipt: { ...base, status: evidence.status, orientationEvidence: evidence.evidence,
    candidate: { code: hit.code, root, relativePath, archiveEntry, libraryItemName, sourceVersion,
      nextCommand: { name: 'library.inspect' as const, params: { root, relativePath, archiveEntry, expectedSource: sourceVersion, libraryItemName } } } } };
}

function actorProfile(peers: Named[], selected: Named, offset = 0, purpose?: Role['purpose']): ArsenalProfile {
  const { label } = selected;
  const others = peers.filter(peer => peer.code !== selected.code && peer.label === label);
  const differs = (peer: Named) => Number(peer.row.libraryItemName.normalize('NFC') !== selected.row.libraryItemName.normalize('NFC'));
  const group = purpose === 'variant' ? [...others.sort((a, b) => differs(b) - differs(a)), selected] : [selected, ...others];
  const items = group.slice(offset, offset + 24).map(({ code, row, source: { relativePath, sourceVersion, archiveEntry } }) => ({
    relativePath, sourceVersion, archiveEntry, code, ...FlaLibrarySymbolSchema.parse(row),
    variant: selected.recordedAssignment ? row.libraryItemName : row.libraryItemName.normalize('NFKC').trim().slice(label.length).replace(/^[\s_\-·]+/u, ''),
    ...('dependencies' in row ? { parts: row.dependencies } : {}),
  }));
  return { kind: 'profile', label, ...(selected.recordedAssignment ? { recordedAssignment: true } : {}), total: group.length, items,
    ...(purpose === 'same' || purpose === 'variant' ? { purpose, rankingBasis: byPurpose[purpose] } : {}),
    next: offset + items.length < group.length ? offset + items.length : null };
}

function roleMatcher(role: Role, context?: CastContext) {
  const phrases = requestedBeats(role);
  const predicates = new Map([...role.must ?? [], ...role.any ?? [], ...role.exclude ?? [],
    ...role.prefer ?? [], ...phrases].map(term => [term, stageSymbolMatcher(term)]));
  const lock = role.lock?.replace(/^#/u, '').toUpperCase();
  return (item: Named): Hit | undefined => {
    const test = (term: string) => predicates.get(term)!(item.row) || (!!item.recordedAssignment &&
      predicates.get(term)!({ ...item.row, libraryItemName: item.label }));
    if (role.exclude?.some(test)) return;
    const matched = role.must?.filter(test) ?? [], any = role.any?.filter(test) ?? [];
    const beats = phrases.filter(term => predicates.get(term)!(item.row));
    if (!matched.length && !any.length && !beats.length && item.code !== lock &&
      !((role.purpose === 'variant' || role.purpose === 'continue') && lock && !role.must && !role.any && !phrases.length)) return;
    const missing = (role.must ?? []).filter(term => !matched.includes(term));
    if (role.any && !any.length) missing.push(role.any.join(' / '));
    return { ...item, matched, missing, any, beats, preferred: role.prefer?.filter(test) ?? [], contextHint: storyNameHint(item, role, context), styleHint: styleNameHint(item, role, context) };
  };
}

// The deep catalog already resolves direct symbol references. A composite
// with known references is useful structural evidence for a tied name, not
// proof that it is a complete actor, a usable render or a recognized face.
// Zero references is likewise not proof of a bitmap-only symbol (raw shapes
// and unsupported/partial definitions may have no known symbol children).
function structuralHint(row?: SymbolRow) {
  if (!row || !('dependencyCount' in row)) return undefined;
  return { basis: 'catalog-symbol-graph' as const, placement: row.location,
    directSymbolReferences: row.dependencyCount, directSymbolParents: row.parentCount,
    samples: row.dependencies, ...(row.stageOwner !== undefined && { stageOwner: row.stageOwner }) };
}
function structuralPriority(hint?: ReturnType<typeof structuralHint>) {
  // Rank positive, resolved references only. Do not penalize unknown graphs
  // as invalid, and do not turn the number of children into a quality score.
  if (!hint?.directSymbolReferences) return 0;
  return hint.placement === 'stage' ? 2 : 1;
}

function rankGroup(peers: Named[], hits: Hit[], role: Role, detail: Casting['detail']) {
  const lock = role.lock?.replace(/^#/u, '').toUpperCase();
  const locked = lock && hits.find(hit => hit.code === lock);
  if (lock && !locked) return;
  const sameItem = hits.filter(hit => !hit.missing.length);
  const split = !sameItem.length && !!role.must?.every(term => hits.some(hit => hit.matched.includes(term))) &&
    (!role.any || hits.some(hit => hit.any.length));
  if (!sameItem.length && !split && !locked) return;
  const authorDifference = (hit: Hit) => locked ? Number(hit.row.libraryItemName.normalize('NFC') !== locked.row.libraryItemName.normalize('NFC')) : 0;
  const contextScore = (hit?: Hit) => (hit?.contextHint?.matched.length ?? 0) - 2 * (hit?.contextHint?.conflicting.length ?? 0);
  const styleScore = (hit?: Hit) => Number(hit?.styleHint?.status === 'declared-style-name-support');
  const ranked = (split ? hits : sameItem).sort((a, b) =>
    (role.purpose === 'continue' ? contextScore(b) - contextScore(a) || styleScore(b) - styleScore(a) : 0) ||
    (role.purpose === 'variant' ? authorDifference(b) - authorDifference(a) || Number(a.code === lock) - Number(b.code === lock) : Number(b.code === lock) - Number(a.code === lock)) ||
    b.preferred.length - a.preferred.length || b.beats.length - a.beats.length ||
    a.missing.length - b.missing.length ||
    structuralPriority(structuralHint(b.row)) - structuralPriority(structuralHint(a.row)));
  const chosen = new Set<Hit>();
  if (locked && role.purpose !== 'variant' && role.purpose !== 'continue') chosen.add(locked);
  const segments = role.performanceBeats?.map(step => performanceSegment(step, ranked));
  const beats = segments ? segments.map(({ hit, receipt }) => {
    if (hit) chosen.add(hit);
    return { phrase: receipt.phrase, code: hit?.code ?? null };
  }) : (role.beats ?? []).map(phrase => {
    const match = ranked.find(item => item.beats.includes(phrase) && !item.missing.length);
    if (match) chosen.add(match);
    return { phrase, code: match?.code ?? null };
  });
  const missingBeats = beats.filter(beat => !beat.code).map(beat => beat.phrase);
  const named = segments?.filter(({ receipt }) => receipt.status === 'action-name-match' || receipt.status === 'declared-orientation-match').length;
  const incomplete = segments !== undefined && named !== segments.length;
  const missingItem = !!locked && locked.missing.length > 0;
  const status = split ? 'split' : missingBeats.length || missingItem || incomplete ? 'partial' : 'name-match';
  if (split) {
    for (const term of role.must ?? []) {
      const match = ranked.find(item => item.matched.includes(term));
      if (match) chosen.add(match);
    }
    const alternative = ranked.find(item => item.any.length);
    if (alternative) chosen.add(alternative);
  }
  for (const item of ranked) {
    const capacity = role.purpose === 'explore' && !requestedBeats(role).length && !split ? 1 : detail === 'full' ? 24 : detail === 'summary' ? 1 : 4;
    const reserve = locked && !chosen.has(locked) && (role.purpose === 'variant' || role.purpose === 'continue') && capacity > 1 ? 1 : 0;
    if (chosen.size >= capacity - reserve) break;
    chosen.add(item);
  }
  if (locked && (role.purpose === 'variant' || role.purpose === 'continue') && detail !== 'summary') chosen.add(locked);
  if (role.purpose === 'explore' && !requestedBeats(role).length && !split) {
    chosen.clear();
    if (ranked[0]) chosen.add(ranked[0]);
  }
  const { root, relativePath, archiveEntry } = (locked || hits[0]!).source;
  const choices = Array.from(chosen, hit => {
    const { row, code, preferred, matched, missing, any } = hit;
    const { root, relativePath, archiveEntry, sourceVersion } = hit.source;
    const libraryItemName = row.libraryItemName;
    return { code, libraryItemName, preferred, missing, ...('dependencyCount' in row && { structuralHint: structuralHint(row) }), ...(hit.contextHint ? { storyNameHint: hit.contextHint } : {}), ...(hit.styleHint ? { styleNameHint: hit.styleHint } : {}), ...(detail === 'full' ? { matched, any, symbol: row } : {}),
      ...(detail === 'summary' ? {} : { nextCommand: { name: 'library.inspect', params: {
        root, relativePath, archiveEntry, expectedSource: sourceVersion, libraryItemName,
      } } }),
    };
  });
  const lead = ranked[0] ?? (locked || hits[0]!);
  const missingLook = role.prefer?.filter(term => !lead.preferred.includes(term)) ?? [];
  const orientationIssues = segments?.filter(({ receipt }) => receipt.status === 'declared-orientation-mismatch' ||
    receipt.status === 'declared-orientation-unknown').map(({ receipt }) => receipt.phrase) ?? [];
  const fit = {
    storyGaps: Number(split || missingItem),
    continuityConflicts: lead.contextHint?.conflicting.length ?? 0,
    continuityMatches: lead.contextHint?.matched.length ?? 0,
    performanceGaps: missingBeats.length + orientationIssues.length,
    appearanceGaps: missingLook.length + Number(!!lead.styleHint && !styleScore(lead)),
    workItems: missingBeats.length + missingLook.length + orientationIssues.length + Number(split),
    risks: orientationIssues.length + Number(split),
  };
  return {
    label: hits[0]!.label, status, basis: hits[0]!.recordedAssignment ? 'recorded-assignment-unverified' : 'source-and-name', continuity: 'unverified', ...(role.purpose ? { rankingPurpose: role.purpose, rankingBasis: byPurpose[role.purpose] } : {}),
    ...('dependencyCount' in lead.row && { structuralHint: structuralHint(lead.row) }),
    fit, review: { basis: 'name-hints', missingLook, orientationIssues, elapsedMs: null, cost: null },
    ...(locked && detail === 'full' ? { profile: actorProfile(peers, locked, role.profileOffset, role.purpose) } : {}),
    root, relativePath, archiveEntry, choices, beats, missingBeats, matchingItems: sameItem.length,
    ...(segments && { performance: { nameConditions: incomplete ? 'partial' as const : 'complete' as const,
      appearanceContinuity: 'unverified' as const, contactContinuity: 'unverified' as const,
      distinctNamedCandidates: new Set(segments.flatMap(({ hit }) => hit ? [hit] : [])).size,
      segments: segments.map(({ receipt }) => receipt) } }),
    score: (status === 'name-match' ? 100 : status === 'split' ? 10 : 40) +
      2 * (beats.length - missingBeats.length) + (named ?? 0) + (ranked[0]?.preferred.length ?? 0) + (role.purpose === 'continue' ? contextScore(ranked[0]) + 0.25 * styleScore(ranked[0]) : 0),
  };
}

type CastGroup = NonNullable<ReturnType<typeof rankGroup>>;
function orderBy(preference: Casting['preference']) {
  return (a: CastGroup, b: CastGroup) => compareCastFit(a.fit, b.fit, preference) || b.score - a.score ||
    structuralPriority(b.structuralHint) - structuralPriority(a.structuralHint);
}

// Compare *one cast*, never a Cartesian product. References into the returned
// groups keep the exact source, version and ordered inspection actions together.
// Without evidence beyond a change in colour, do not count a new direction.
function sceneDirections(roles: { role: Role; groups: CastGroup[] }[]) {
  const form = (group: CastGroup) => JSON.stringify([
    fold(group.label.normalize('NFKC')).replace(/[红蓝绿黑白黄紫青灰金粉褐橙棕]色?(?=衣|衫|袍|装|裙|服)|[红蓝绿黑白黄紫青灰金粉褐橙棕]色|[\s_·-]/gu, ''),
    group.beats.map(beat => !!beat.code), group.performance?.segments.map(s => s.status),
  ]);
  const seen = new Set<string>();
  const used = roles.map(() => new Set<string>());
  return (['faithful', 'performance', 'explore'] as const).flatMap(direction => {
    const selected = roles.map(({ role, groups }, i) => {
      const [first] = groups;
      if (!first) return;
      const ordered = groups.slice().sort(orderBy(direction === 'faithful' ? 'appearance' : 'performance'));
      // Exploration may change a visual or an action. Never wish away an
      // explicit lock, a missing plot requirement or a story conflict.
      if (direction !== 'explore' || role.lock) return ordered[0];
      return ordered.find(g => g.fit.storyGaps <= first.fit.storyGaps &&
        g.fit.continuityConflicts <= first.fit.continuityConflicts &&
        g.fit.continuityMatches >= first.fit.continuityMatches && !used[i]!.has(form(g))) ?? first;
    });
    if (selected.every(group => !group)) return [];
    const key = JSON.stringify(selected.map(group => group && form(group)));
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ direction, basis: 'name-hints', trial: 'unverified', roles: selected.map((group, i) => {
      if (group) used[i]!.add(form(group));
      return { id: roles[i]!.role.id, groupIndex: group ? roles[i]!.groups.indexOf(group) : null };
    }) }];
  });
}

export async function castDesktopLibrary(command: Casting, signal: AbortSignal,
  directoryIndex?: ReturnType<typeof createDesktopLibraryDirectoryIndex>, shelf?: ArsenalShelf,
  profileFiles?: ReadonlySet<string>, query?: SeriesQuery, jobs?: FlaVisualJobs): Promise<DesktopAutomationResult> {
  const started = performance.now();
  const context = await castContext(command, query, signal);
  const limit = command.limit ?? 4;
  const roles = command.roles.map(role => ({ role, match: roleMatcher(role, context), groupCount: 0,
    groupName: role.performanceBeats ? performanceGroupNamer(role.performanceBeats) : undefined,
    groups: [] as NonNullable<ReturnType<typeof rankGroup>>[] }));
  let symbolsScanned = 0;
  const assigned = new Map<string, Named[]>();
  const byRoot = new Map<string, ReturnType<ArsenalShelf['actors']>>();
  function rank(candidates: Named[]) {
    for (const request of roles) {
      const groupName = request.groupName;
      const roleCandidates = groupName ? candidates.map(candidate => candidate.recordedAssignment ? candidate :
        { ...candidate, label: groupName(candidate.row.libraryItemName) }) : candidates;
      const matches = new Map<string, Hit[]>();
      for (const candidate of roleCandidates) {
        const hit = request.match(candidate);
        if (!hit) continue;
        const peers = matches.get(hit.label) ?? [];
        peers.push(hit);
        matches.set(hit.label, peers);
      }
      for (const hits of matches.values()) {
        const group = rankGroup(roleCandidates, hits, request.role, command.detail);
        if (!group) continue;
        request.groupCount++;
        request.groups.push(group);
        request.groups.sort(orderBy(command.preference));
        if (request.groups.length > limit) {
          // A shortlist should still contain the strongest alternative when
          // a run of near-identical variants would otherwise push it out.
          const alternative = orderBy(command.preference === 'appearance' ? 'performance' : 'appearance');
          const best = limit > 1 ? request.groups.reduce((a, b) => alternative(a, b) <= 0 ? a : b) : undefined;
          if (best && best === request.groups.at(-1)) request.groups.splice(limit - 1, 1);
          else request.groups.pop();
        }
      }
    }
  }
  const deferred: { read?: () => LibraryScanCoverage } = {};
  const search = await searchDesktopLibrary({ name: 'library.search', roots: command.roots,
    file: command.file, scope: command.scope ?? 'fla-stage', fileOffset: command.fileOffset, fileLimit: command.fileLimit },
  signal, directoryIndex, (source, rows) => {
    symbolsScanned += rows.length;
    if (shelf && !byRoot.has(source.root)) byRoot.set(source.root, shelf.actors(source.root));
    const actors = byRoot.get(source.root);
    const automatic: Named[] = [];
    for (const row of rows) {
      const code = librarySymbolCode(source.sourcePath, source.sourceVersion, row.libraryItemName);
      const match = actors?.size ? actors.get(actorKey(source, row.libraryItemName)) : undefined;
      if (!match) { automatic.push({ source, row, label: groupName(row.libraryItemName), code }); continue; }
      const key = JSON.stringify([source.root, match.label]);
      const peers = assigned.get(key) ?? [];
      peers.push({ source, row, label: match.label, code, recordedAssignment: true });
      assigned.set(key, peers);
    }
    rank(automatic);
  }, profileFiles, shelf ? (source, deadline) => shelf.sourceEvidence(source, profileFiles ? 'director' : 'agent', deadline) : undefined,
  read => { deferred.read = read; });
  for (const members of assigned.values()) rank(members);
  if (!search.ok) return search;
  const { scan, diagnosticCount, diagnostics, coverage: stageCoverage } = search.data;
  const partial = !!command.fileOffset || (scan as { nextFileOffset: number | null }).nextFileOffset !== null || !!diagnosticCount;
  const observation = command.observePerformanceJoins ? createPerformanceJoinObservation(jobs, shelf, signal, Math.min(started + 14_000, performance.now() + 7_000)) : undefined;
  if (observation) for (const { groups } of roles) {
    for (const [index, group] of groups.entries()) if (group.performance) {
      await observation.inspect(group, group.performance.segments.map(segment => ({
        status: segment.status, candidate: 'candidate' in segment ? segment.candidate.nextCommand.params : undefined,
      })), index === 0);
    }
  }
  await observation?.preparePublication();
  const finalContext = context ? await castContext(command, query, signal) : undefined;
  // Names may have taken seconds to scan. Validate both declared story-time
  // windows against the same latest series proof before publishing any ranking,
  // and publish the fresh opening observation rather than a stale earlier one.
  if (context && (!finalContext || context.token !== finalContext.token || context.status !== finalContext.status ||
      !isDeepStrictEqual(context.boundIdentityIds, finalContext.boundIdentityIds) ||
      !isDeepStrictEqual(context.style, finalContext.style) || !isDeepStrictEqual(context.current, finalContext.current) || !isDeepStrictEqual(context.prior, finalContext.prior) ||
      !isDeepStrictEqual('opening' in context ? context.opening : undefined, 'opening' in finalContext ? finalContext.opening : undefined))) {
    return { ok: false, code: 'REVISION_CONFLICT', message: 'The selected story context changed; search again.' };
  }
  signal.throwIfAborted();
  return { ok: true, data: {
    scan, symbolsScanned, diagnosticCount, diagnostics, stageCoverage: deferred.read?.() ?? stageCoverage, scope: command.scope ?? 'fla-stage',
    coverage: { names: partial ? 'partial' : 'scanned', visual: 'unverified', performance: 'unverified' },
    preference: command.preference ?? 'effect', directions: sceneDirections(roles),
    ...(finalContext ? { storyContext: finalContext, continuityEvidence: 'declared-facts-and-author-name-hints-only' } : {}),
    roles: roles.map(({ role, groupCount, groups }) => ({
      id: role.id, groupCount, status: groups[0]?.status ?? (partial ? 'unsearched' : 'no-name-match'),
      groups: observation ? groups.map(group => group.performance ? { ...group, performance: { ...group.performance, joins: observation.publish(group) } } : group) : groups,
    })),
  } };
}
