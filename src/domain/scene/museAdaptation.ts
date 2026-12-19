import { stableReceiptJson } from './stable-receipt-json';
import type { ScriptReworkScope } from '../models/scriptRework';
import { MuseChannelSchema, type MuseAdaptation, type MuseAdaptationReportQuery } from '../models/museAdaptation';
import type { Project } from '../models/project';
import type { ScriptPerformancePlan } from './scriptPerformancePlanner';

export function resolveMuseAdaptation(plan: ScriptPerformancePlan, adaptation: MuseAdaptation) {
  const bindings = adaptation.links.flatMap((link, index) => {
    const block = plan.blocks.find(row => row.scene.blockIndex === link.block);
    if (!block) throw Error('Adaptation evidence refers to an unknown script block.');
    const dialogue = link.dialogueOrdinal === undefined ? undefined
      : block.dialogues.find(row => row.ordinal === link.dialogueOrdinal);
    if (link.dialogueOrdinal !== undefined && !dialogue) throw Error('Adaptation evidence refers to an unknown Dialogue in this block.');
    const shotId = block.scene.createdShotId;
    if (!shotId || dialogue && !dialogue.dialogueId) return [];
    return [{ index, shotId, ...(dialogue?.dialogueId ? { dialogueId: dialogue.dialogueId } : {}) }];
  });
  // Read-only preview; only created and scheduled targets get saved bindings.
  return { adaptation, bindings };
}

export function readMuseAdaptation(project: Project, query: MuseAdaptationReportQuery) {
  const source = project.genesisScriptSources?.find(row => row.id === query.sourceId);
  if (!source?.adaptation) return null;
  const { adaptation, adaptationBindings } = source;
  const allBindings = (adaptationBindings ?? []).flatMap(binding => {
    const link = adaptation.links[binding.index];
    const shot = project.shots.find(row => row.id === binding.shotId);
    if (!link) return [];
    return [{ ...link, shotId: binding.shotId, dialogueId: binding.dialogueId,
      status: !shot || binding.dialogueId && !shot.dialogues.some(row => row.id === binding.dialogueId)
        ? 'missing-target' as const : 'live' as const }];
  });
  const bindings = allBindings.filter(binding => (!query.shotId || query.shotId === binding.shotId) &&
    (!query.dialogueId || query.dialogueId === binding.dialogueId));
  const matchedKeys = query.shotId ? new Set(bindings.flatMap(row => row.sourceKeys)) : undefined;
  const search = query.text?.normalize('NFKC').toLowerCase();
  const has = (s: string) => !search || s.normalize('NFKC').toLowerCase().includes(search);
  const excerpts = adaptation.excerpts.filter(row => (!matchedKeys || matchedKeys.has(row.key)) &&
    (has([row.text, row.at.volume, row.at.chapter, row.at.scene].filter(Boolean).join(' ')) ||
      adaptation.claims.some(claim => claim.sourceKeys.includes(row.key) &&
        has([claim.text, claim.speaker, claim.subject].filter(Boolean).join(' ')))));
  const visibleKeys = new Set(excerpts.map(row => row.key));
  const claims = adaptation.claims.filter(row => row.sourceKeys.some(key => visibleKeys.has(key)));
  const visibleClaims = new Set(claims.map(row => row.key));
  const clues = adaptation.clues.filter(clue => clue.claimKeys.some(id => visibleClaims.has(id))).map(clue => ({
    ...clue, basis: 'authored-evidence-only' as const,
    channels: MuseChannelSchema.options.map(channel => {
      const evidence = clue.cues.filter(cue => cue.channel === channel);
      return { channel, coverage: evidence.length ? 'authored' as const : 'unknown' as const,
        early: evidence.filter(cue => cue.atMs < clue.adaptationRevealMs && cue.disposition === 'check'),
        intentional: evidence.filter(cue => cue.atMs < clue.adaptationRevealMs && cue.disposition === 'intentional-early') };
    }),
  }));
  let impact;
  if (query.compare) {
    const { compare } = query;
    if (compare.workId !== adaptation.workId) throw Error('The proposed revision belongs to a different work.');
    const original = new Map(adaptation.excerpts.map(item => [item.key, item]));
    const changed = new Set([...compare.removedKeys.filter(id => original.has(id)), ...compare.replacements.flatMap(item => {
      const prior = original.get(item.key);
      return prior && (prior.text !== item.text || JSON.stringify(prior.at) !== JSON.stringify(item.at)) ? [item.key] : [];
    })]);
    if (changed.size && compare.version === adaptation.version) throw Error('Changed source text needs a distinct source version.');
    const impactedClaims = adaptation.claims.filter(row => row.sourceKeys.some(id => changed.has(id))).map(row => row.key);
    const impactedClues = adaptation.clues.filter(row => row.claimKeys.some(id => impactedClaims.includes(id))).map(row => row.key);
    const protectedBindings = allBindings.filter(row => row.action !== 'keep');
    const rows = bindings.filter(row => row.sourceKeys.some(id => changed.has(id)) ||
      row.clueKeys?.some(id => impactedClues.includes(id))).map(row => {
      const baseline = source.shots.find(shot => shot.shotId === row.shotId);
      const live = project.shots.find(shot => shot.id === row.shotId);
      const oldLine = baseline?.dialogues.find(line => line.dialogueId === row.dialogueId);
      const liveLine = live?.dialogues.find(line => line.id === row.dialogueId);
      const ownershipDiverged = row.dialogueId ? !oldLine || !liveLine || oldLine.text !== liveLine.text
        : !baseline?.snapshot || baseline.snapshot !== stableReceiptJson(live);
      return { ...row, disposition: row.status === 'missing-target' ? 'missing-target' as const
        : protectedBindings.some(protectedRow => protectedRow.shotId === row.shotId &&
            (!protectedRow.dialogueId || protectedRow.dialogueId === row.dialogueId)) ? 'keep-intentional' as const
          : project.shotFinals?.some(final => final.shotId === row.shotId) ? 'keep-final' as const
            : ownershipDiverged ? 'keep-manual' as const : 'review-existing' as const };
    });
    impact = { fromVersion: adaptation.version, proposedVersion: compare.version, changedExcerptKeys: [...changed],
      impactedClaims, impactedClues, rows, missingKeys: compare.removedKeys.filter(id => !original.has(id)),
      additionalKeys: compare.replacements.filter(item => !original.has(item.key)).map(item => item.key),
      suggestedShotIds: [...new Set(rows.filter(row => row.disposition === 'review-existing').map(row => row.shotId))],
      applied: false };
  }
  return { sourceId: source.id, workId: adaptation.workId, title: adaptation.title, version: adaptation.version,
    readThrough: adaptation.readThrough, beyondReadThrough: 'unknown', mode: adaptation.mode, excerpts, claims, clues, bindings, impact };
}

/** Opt-in source updates may reach only previously linked native dialogue IDs.
 * Shot-wide, intentional, finalized and manual rows remain advisory. */
export function museSourceDialogueScope(project: Project, sourceId: string,
  compare: NonNullable<MuseAdaptationReportQuery['compare']>): ScriptReworkScope {
  const report = readMuseAdaptation(project, { kind: 'script-source', sourceId, compare });
  const rows = report?.impact?.rows.filter(row => row.disposition === 'review-existing' && row.dialogueId) ?? [];
  if (!rows.length) throw Error('No affected retained Dialogue is available for an automatic scope; inspect the source impact first.');
  const shotIds = [...new Set(rows.map(row => row.shotId))];
  const dialogueIds = [...new Set(rows.flatMap(row => row.dialogueId ? [row.dialogueId] : []))];
  if (shotIds.length > 32) throw Error('Review source changes in smaller batches.');
  return { shotIds, dialogueIds, properties: ['dialogue'] };
}
