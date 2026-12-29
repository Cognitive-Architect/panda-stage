import type { EditorialReveal } from '../models/editorialReveal';
import type { GenesisScriptSource } from '../models/genesisScriptSource';
import type { MuseCausalReview, MuseMiddleReceipt, MuseRecordedAdaptation } from '../models/museAdaptation';
import type { Project } from '../models/project';
import { editorialClock, editorialSequence, editorialView } from '../selectors/editorialClock';
import { inspectEditorialReveal, revealPlayPosition, type RevealLocation } from '../services/EditorialRevealService';
import { frameIndexForTimeMs } from '../timeline/frame-grid';

type Clue = MuseRecordedAdaptation['clues'][number];
type Cue = Clue['cues'][number];
type Row = Pick<MuseCausalReview['bindings'][number], 'occurrenceId' | 'shotId' | 'cueIndex' | 'clueKey' | 'reason'> & {
  status: 'located' | 'unknown'; atMs: number; reasonUnknown?: string; confirmationId?: string;
};
type Event = {
  clueKey: string; channel: Cue['channel'] | 'reaction' | 'event'; note: string;
  storyFunction?: Cue['storyFunction']; disclosure?: Cue['disclosure'];
  location?: RevealLocation; reason?: string; basis: 'binding' | 'draft' | 'editorial';
  finding: 'possible-spoiler' | 'intentional-early' | 'not-flagged' | 'unknown';
};
type Change = {
  clueKey: string; actor: string; characterId?: string; state?: Clue['knowledge'][number]['state'] | 'narrator';
  note?: string; atMs?: number; inference?: boolean; basis: 'source-plan' | 'editorial' | 'role';
};

// Only explicit dependencies extend the traversal. A shared excerpt or story
// thread is a lead for the director, never another edge in the graph.
export function traceMuseCausalChange(project: Project, source: GenesisScriptSource, request: MuseCausalReview, rows: Row[], clocks?: MuseMiddleReceipt['clocks']) {
  const adaptation = source.adaptation!;
  const sequence = editorialSequence(project, request.sequenceId)!;
  const view = editorialView(project, request.sequenceId);
  const spans = editorialClock(view).spans;
  const affected = new Set(request.affectedOccurrenceIds);
  const affectedShots = new Set(sequence.occurrences.filter(row => affected.has(row.id)).map(row => row.shotId));
  const links = (source.adaptationBindings ?? []).flatMap(binding => {
    const link = adaptation.links[binding.index];
    return link ? [{ ...binding, ...link }] : [];
  });
  const selected = new Set(rows.filter(row => affected.has(row.occurrenceId)).map(row => row.clueKey));
  for (const link of links) if (affectedShots.has(link.shotId)) link.clueKeys?.forEach(key => selected.add(key));
  const reports = (sequence.reveals ?? []).flatMap(reveal => {
    if (reveal.sourceClue?.sourceId !== source.id) return [];
    const report = inspectEditorialReveal(project, sequence.id, reveal.id);
    const points = [report.happens, ...[...report.evidence, ...report.knowledge, ...report.reactions].map(row => row.resolution)];
    if (points.some(point => point.status === 'located' && affected.has(point.location.occurrenceId)))
      selected.add(reveal.sourceClue.clueKey);
    return [{ key: reveal.sourceClue.clueKey, report }];
  });
  const connected = new Set(selected);
  for (const key of connected) {
    for (const clue of adaptation.clues) {
      if (clue.key === key) clue.dependsOn?.forEach(parent => connected.add(parent));
      if (clue.dependsOn?.includes(key)) connected.add(clue.key);
    }
  }
  const clues = adaptation.clues.filter(clue => connected.has(clue.key));
  const claims = adaptation.claims.filter(claim => clues.some(clue => clue.claimKeys.includes(claim.key)));
  const sources = new Set([...claims.flatMap(claim => claim.sourceKeys),
    ...links.filter(link => affectedShots.has(link.shotId)).flatMap(link => link.sourceKeys)]);
  const suspected = adaptation.clues.flatMap(clue => {
    if (connected.has(clue.key)) return [];
    const candidates = adaptation.claims.filter(claim => clue.claimKeys.includes(claim.key) &&
      (claim.sourceKeys.some(key => sources.has(key)) ||
        claim.story?.threadId && claims.some(item => item.story?.threadId === claim.story?.threadId)));
    return candidates.length ? [{ clueKey: clue.key, claimKeys: candidates.map(item => item.key) }] : [];
  });
  const events: Event[] = [];
  const knowledge: Change[] = [];
  const feedback: Pick<EditorialReveal, 'name' | 'directorNote' | 'audienceFeedback'>[] = [];
  for (const cut of source.causalCuts ?? []) {
    const merge = cut.request.merge;
    if (!merge || cut.request.review.sequenceId !== sequence.id) continue;
    const actor = project.characters.find(row => row.id === merge.characterId);
    for (const scene of merge.scenes) {
      const span = spans.find(item => item.occurrence?.id === scene.occurrenceId && item.occurrence.takeId === scene.takeId);
      if (!span || !actor) continue;
      for (const row of scene.knowledge) if (connected.has(row.clueKey)) {
        knowledge.push({ actor: actor.name, characterId: actor.id, state: row.state, basis: 'role',
          clueKey: row.clueKey, note: row.opportunity, atMs: row.atMs >= span.startMs && row.atMs < span.endMs ? row.atMs : undefined });
      }
    }
  }
  for (const clue of clues) {
    for (const change of clue.knowledge) knowledge.push({ clueKey: clue.key, actor: change.actor,
      state: change.state ?? 'opportunity', note: change.opportunity, atMs: change.atMs,
      inference: change.inference, basis: 'source-plan' });
    for (const [index, cue] of clue.cues.entries()) {
      if (clocks?.some(row => row.clueKey === clue.key && row.cueMs[index] === null)) continue;
      const bindings = rows.filter(row => row.clueKey === clue.key && row.cueIndex === index);
      const marks = { clueKey: clue.key, channel: cue.channel, storyFunction: cue.storyFunction, disclosure: cue.disclosure };
      if (!bindings.length) events.push({ ...marks, note: cue.reference, basis: 'draft', finding: 'unknown', reason: '尚未绑定' });
      for (const row of bindings) {
        const location = row.status === 'located' ? revealPlayPosition(view, row.atMs) : undefined;
        const target = revealPlayPosition(view, clue.adaptationRevealMs);
        const finding = !location || !target ? 'unknown' : location.atMs >= target.atMs ? 'not-flagged' :
          cue.disposition === 'intentional-early' ? 'intentional-early' : 'possible-spoiler';
        events.push({ ...marks, note: cue.reference, reason: row.reasonUnknown ?? row.reason, location, finding,
          basis: row.confirmationId ? 'binding' : 'draft' });
      }
    }
  }
  for (const { key: clueKey, report } of reports) {
    if (!connected.has(clueKey)) continue;
    const { name, directorNote, audienceFeedback } = report.clue;
    if (directorNote || audienceFeedback) feedback.push({ name, directorNote, audienceFeedback });
    for (const item of report.knowledge) {
      const atMs = item.resolution.status === 'located' ? item.resolution.location.atMs : undefined;
      knowledge.push({ clueKey, basis: 'editorial', note: item.note, atMs, ...(item.kind === 'character'
        ? { actor: item.characterName ?? '人物缺失', characterId: item.characterId, state: item.state, inference: item.inference }
        : { actor: '叙述者', state: 'narrator' as const }) });
    }
    for (const item of [...report.evidence, ...report.reactions]) {
      events.push({ clueKey, note: item.note, channel: 'channel' in item ? item.channel ?? 'event' : 'reaction',
        basis: 'editorial', storyFunction: item.storyFunction, disclosure: item.disclosure, finding: item.finding,
        ...(item.resolution.status === 'located' ? { location: item.resolution.location } : { reason: item.resolution.reason }) });
    }
  }
  events.sort((a,b) => (a.location?.atMs ?? Infinity) - (b.location?.atMs ?? Infinity));
  knowledge.sort((a,b) => a.actor.localeCompare(b.actor) || (a.atMs ?? Infinity) - (b.atMs ?? Infinity));
  const first = events.find(event => event.location && event.finding === 'possible-spoiler');
  const filmed = spans.flatMap(span => {
    if (!span.occurrence || span.occurrence.exchange?.gap) return [];
    const matching = links.filter(link => link.shotId === span.shot.id && link.clueKeys?.some(key => connected.has(key)));
    if (!matching.length && !events.some(event => event.location?.occurrenceId === span.occurrence!.id)) return [];
    return [{ occurrenceId: span.occurrence.id, shotId: span.shot.id, atMs: span.startMs,
      reasons: matching.map(link => link.reason) }];
  });
  return { clues: clues.map(row => ({ key: row.key, direct: selected.has(row.key), dependsOn: row.dependsOn ?? [] })),
    suspected, filmed, events, knowledge, feedback, earliest: first?.location &&
      { ...first.location, frame: frameIndexForTimeMs(first.location.atMs, project.fps), channel: first.channel, note: first.note } };
}
