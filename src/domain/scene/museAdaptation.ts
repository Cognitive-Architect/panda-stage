import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { ShotSchema } from '../models/shot';
import { editorialClock, editorialView, editorialSequence } from '../selectors/editorialClock';
import { mapProjectTime } from '../selectors/projectTime';
import { isNarratorDialogue } from '../models/dialogue';
import { planGenesisVisual } from "../services/GenesisVisualService";
import type { MusePropRevisionReview, MuseCausalReview, MuseMiddleReceipt } from '../models/museAdaptation';
import { reconstructPropRevisionBasis, propRevisionDigest } from './musePropRevisionChain';
import { traceMuseCausalChange } from './museCausalTrace';
import { stableReceiptJson } from './stable-receipt-json';
import type { ScriptReworkScope } from '../models/scriptRework';
import { MuseAdaptationSchema, MuseChannelSchema, MuseRuleUpgradeSchema, type MuseSourceSelectionQuery, type MuseAdaptation, type MuseAdaptationReportQuery, type MuseRecordedAdaptation, type MuseRuleUpgrade } from '../models/museAdaptation';
import { ProjectSchema, type Project } from '../models/project';
import type { GenesisScriptSource } from '../models/genesisScriptSource';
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
  const outcomeChecks = adaptation.links.flatMap((link, index) => {
    const outcome = link.actionOutcome;
    if (!outcome) return [];
    const protectedOutcome = adaptation.mode !== 'free' || outcome.mustKeep === true;
    const binding = bindings.find(row => row.index === index);
    const status = !binding ? 'unknown-target' as const
      : link.action === 'omit' ? 'omitted' as const
      : outcome.candidate === undefined ? 'unproven' as const
      : outcome.candidate === outcome.original ? 'kept' as const : 'changed' as const;
    return [{ index, ...outcome, block: link.block, sourceKeys: link.sourceKeys,
      ...(binding && { shotId: binding.shotId }), protectedOutcome, status,
      blocksCommit: protectedOutcome && status !== 'kept', basis: 'authored-outcome-only' as const }];
  });
  // Read-only preview; only created and scheduled targets get saved bindings.
  return { adaptation, bindings, outcomeChecks, unboundLinks: adaptation.links.flatMap((link, index) =>
    bindings.some(binding => binding.index === index) ? [] : [{ index, ...link, reasonUnbound: '所选镜头或台词尚未生成' }]) };
}

/** The saved source-level mode remains the authored default, not a new authorization. */
export function effectiveMuseAdaptationMode(source: GenesisScriptSource | undefined, shotId: string) {
  return source?.shots.find(row => row.shotId === shotId)?.adaptationMode ?? source?.adaptation?.mode;
}

type MuseRuleUpgradeStatus = 'not-in-source' | 'missing-shot' | 'keep-final' | 'unknown-baseline' |
  'keep-manual' | 'needs-evidence' | 'needs-choice' | 'review';

const modeProtection = (mode: MuseAdaptation['mode']) => ({
  originalDialogue: mode === 'faithful', declaredResults: mode !== 'free', explicitlyRequired: true,
});

/** A policy comparison is not a source amendment or candidate Project.
 * Never infer an old request's authorization or rewrite its evidence. */
export function previewMuseRuleUpgrade(project: Project, sourceId: string,
  request: MuseRuleUpgrade) {
  const source = project.genesisScriptSources?.find(row => row.id === sourceId);
  if (!source) return null;
  const sourceMode = source.adaptation?.mode ?? null;
  const rows = request.shotIds.map(shotId => {
    const baseline = source.shots.find(row => row.shotId === shotId);
    const shot = baseline ? project.shots.find(row => row.id === shotId) : undefined;
    const selectedMode = effectiveMuseAdaptationMode(source, shotId) ?? null;
    const declaredBindings = (source.adaptationBindings ?? []).filter(binding => binding.shotId === shotId);
    const bindings = shot ? declaredBindings.flatMap(binding => {
      const link = source.adaptation?.links[binding.index];
      return link && (!binding.dialogueId || shot.dialogues.some(line => line.id === binding.dialogueId))
        ? [{ ...binding, link }] : [];
    }) : [];
    const outcomes = bindings.flatMap(({ link }) => {
      const outcome = link.actionOutcome;
      if (!outcome) return [];
      const beforeProtected = selectedMode === null ? null : selectedMode !== 'free' || outcome.mustKeep === true;
      const afterProtected = request.mode !== 'free' || outcome.mustKeep === true;
      return [{ label: outcome.label, original: outcome.original, retainedCandidate: outcome.candidate ?? null,
        sourceKeys: link.sourceKeys, beforeProtected, afterProtected,
        requiresChoice: outcome.candidate === undefined || afterProtected && (link.action === 'omit' || outcome.candidate !== outcome.original) }];
    });
    const status: MuseRuleUpgradeStatus = !baseline ? 'not-in-source' : !shot ? 'missing-shot' :
      project.shotFinals?.some(final => final.shotId === shotId) ? 'keep-final' :
      !baseline.snapshot ? 'unknown-baseline' :
      stableReceiptJson(shot) !== baseline.snapshot ? 'keep-manual' :
      !bindings.length || bindings.length !== declaredBindings.length ? 'needs-evidence' :
      outcomes.some(outcome => outcome.requiresChoice) || request.mode === 'faithful' &&
        bindings.some(binding => binding.dialogueId && binding.link.action !== 'keep') ? 'needs-choice' : 'review';
    return { shotId, status, outcomes, currentMode: selectedMode,
      currentProtection: selectedMode === null ? null : modeProtection(selectedMode),
      sourceLinks: bindings.map(({ link, dialogueId }) => ({
        action: link.action, sourceKeys: link.sourceKeys, ...(dialogueId && { dialogueId }),
      })),
    };
  });
  const selectedModes = new Set(rows.filter(row => row.status !== 'not-in-source').map(row => row.currentMode));
  const currentMode = selectedModes.size === 1 ? [...selectedModes][0]! : null;
  return { sourceId, sourceVersion: source.adaptation?.version ?? null, sourceMode,
    mixedModes: selectedModes.size > 1, currentMode, currentProtection: currentMode === null ? null : modeProtection(currentMode),
    proposedMode: request.mode, proposedProtection: modeProtection(request.mode),
    applied: false, rows };
}

/** Apply only proven, selected rule choices. No picture, dialogue, evidence or
 * baseline is recaptured. Unknown/conflicting/final/manual rows remain open. */
export function applyMuseRuleUpgrade(project: Project, sourceId: string, input: MuseRuleUpgrade) {
  const request = MuseRuleUpgradeSchema.parse(input);
  const preview = previewMuseRuleUpgrade(project, sourceId, request);
  if (!preview) throw Error('没有找到此剧本。');
  const appliedShotIds = preview.rows.filter(row => row.status === 'review' && row.currentMode !== request.mode)
    .map(row => row.shotId);
  const selected = new Set(appliedShotIds);
  const next = !selected.size ? project : ProjectSchema.parse({ ...project, updatedAt: new Date().toISOString(),
    genesisScriptSources: project.genesisScriptSources!.map(source => source.id !== sourceId ? source : {
      ...source, shots: source.shots.map(shot => selected.has(shot.shotId) ? { ...shot, adaptationMode: request.mode } : shot),
    }),
  });
  return { project: next, appliedShotIds, rows: preview.rows };
}

type Revision = NonNullable<MuseAdaptationReportQuery['compare']>;

function evidenceKeys(adaptation: MuseRecordedAdaptation, link: MuseRecordedAdaptation['links'][number]) {
  const claims = new Set(adaptation.clues.filter(clue => link.clueKeys?.includes(clue.key)).flatMap(clue => clue.claimKeys));
  return new Set([...link.sourceKeys, ...adaptation.claims.filter(claim => claims.has(claim.key)).flatMap(claim => claim.sourceKeys)]);
}

// Keep the original evidence immutable. Each accepted line carries just its own
// cumulative changes, alongside the text baseline restored by rework withdrawal.
function advanceEvidence(keys: Set<string>, previous: Revision | undefined, compare: Revision): Revision {
  const replacements = new Map(previous?.replacements.map(item => [item.key, item]));
  const removed = new Set(previous?.removedKeys);
  for (const id of compare.removedKeys) if (keys.has(id)) {
    replacements.delete(id);
    removed.add(id);
  }
  for (const item of compare.replacements) if (keys.has(item.key)) {
    replacements.set(item.key, item);
    removed.delete(item.key);
  }
  return { workId: compare.workId, version: compare.version, replacements: [...replacements.values()], removedKeys: [...removed] };
}

export function readMuseAdaptation(project: Project, query: MuseAdaptationReportQuery, actualPictureHashes?: ReadonlyMap<string, string>) {
  const source = project.genesisScriptSources?.find(row => row.id === query.sourceId);
  if (!source?.adaptation) return null;
  const { adaptation, adaptationBindings } = source;
  const allBindings = (adaptationBindings ?? []).flatMap(binding => {
    const link = adaptation.links[binding.index];
    const shot = project.shots.find(row => row.id === binding.shotId);
    if (!link) return [];
    const revision = source.shots.find(row => row.shotId === binding.shotId)?.dialogues
      .find(line => line.dialogueId === binding.dialogueId)?.sourceRevision;
    return [{ ...link, bindingIndex: binding.index, shotId: binding.shotId, dialogueId: binding.dialogueId,
      sourceVersion: revision?.version ?? adaptation.version, sourceRevision: revision,
      mode: effectiveMuseAdaptationMode(source, binding.shotId),
      status: !shot || binding.dialogueId && !shot.dialogues.some(row => row.id === binding.dialogueId)
        ? 'missing-target' as const : 'live' as const }];
  });
  const bindings = allBindings.filter(binding => (!query.shotId || query.shotId === binding.shotId) &&
    (!query.dialogueId || query.dialogueId === binding.dialogueId) &&
    (query.bindingIndex === undefined || query.bindingIndex === binding.bindingIndex));
  const matchedKeys = query.shotId ? new Set(bindings.flatMap(row => row.sourceKeys)) : undefined;
  const search = query.text?.normalize('NFKC').toLowerCase();
  const has = (s: string) => !search || s.normalize('NFKC').toLowerCase().includes(search);
  const available = adaptation.excerpts.filter(row => !matchedKeys || matchedKeys.has(row.key));
  // The immutable initial excerpts remain available for historical trace, not
  // a claim that every saved dialogue still uses their version. Exact reverse
  // lookups add the line's cumulative replacement/withdrawal evidence.
  const exactBindingLookup = Boolean(query.shotId && (query.dialogueId || query.bindingIndex !== undefined));
  const effectiveEvidence = exactBindingLookup ? bindings.flatMap(binding => binding.sourceKeys.map(sourceKey => {
    const base = adaptation.excerpts.find(row => row.key === sourceKey);
    const revision = binding.sourceRevision;
    const identity = { bindingIndex: binding.bindingIndex, shotId: binding.shotId,
      dialogueId: binding.dialogueId, sourceKey, sourceVersion: binding.sourceVersion };
    if (revision && revision.workId !== adaptation.workId) return { ...identity, state: 'unavailable' as const };
    if (revision?.removedKeys.includes(sourceKey)) return { ...identity, state: 'removed' as const };
    const replacement = revision?.replacements.find(row => row.key === sourceKey);
    return replacement ? { ...identity, state: 'replacement' as const, excerpt: replacement }
      : base ? { ...identity, state: 'retained' as const, excerpt: base }
        : { ...identity, state: 'unavailable' as const };
  })) : undefined;
  const matchesClaim = (claim: MuseRecordedAdaptation['claims'][number]) =>
    has([claim.text, claim.speaker, claim.subject, claim.story?.subjectId, claim.story?.speakerId,
      claim.story?.threadId, ...(claim.story?.relatedIds ?? [])].filter(Boolean).join(' '));
  const direct = available.filter(row =>
    has([row.text, row.at.volume, row.at.chapter, row.at.scene].filter(Boolean).join(' ')) ||
      effectiveEvidence?.some(item => item.sourceKey === row.key && 'excerpt' in item &&
        has([item.excerpt?.text, item.excerpt?.at.volume, item.excerpt?.at.chapter, item.excerpt?.at.scene].filter(Boolean).join(' '))) ||
      adaptation.claims.some(claim => claim.sourceKeys.includes(row.key) && matchesClaim(claim)));
  // An explicitly authored evidence thread preserves incompatible statements
  // together, without inferring which is true or widening a Shot's source scope.
  const directKeys = new Set(direct.map(row => row.key));
  const threads = new Set(adaptation.claims.flatMap(claim =>
    claim.story?.threadId && claim.sourceKeys.some(id => directKeys.has(id)) ? [claim.story.threadId] : []));
  const relatedKeys = new Set(adaptation.claims.flatMap(claim =>
    claim.story?.threadId && threads.has(claim.story.threadId) ? claim.sourceKeys : []));
  const excerpts = available.filter(row => directKeys.has(row.key) || relatedKeys.has(row.key));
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
    if (compare.replacements.some(item => item.at.end > adaptation.readThrough.end))
      throw Error('Excerpt falls beyond the declared reading boundary.');
    const changed = new Set<string>();
    const covered = new Set<string>();
    const versions = new Set<string>();
    const differs = (keys: Set<string>, revision?: Revision) => {
      const version = revision?.version ?? adaptation.version;
      let affected = false;
      for (const id of keys) {
        covered.add(id);
        const prior = revision?.removedKeys.includes(id) ? undefined
          : revision?.replacements.find(item => item.key === id) ?? original.get(id);
        const replacement = compare.replacements.find(item => item.key === id);
        if (replacement ? stableReceiptJson(prior) !== stableReceiptJson(replacement) : prior && compare.removedKeys.includes(id)) {
          if (version === compare.version) throw Error('Changed source text needs a distinct source version.');
          changed.add(id);
          versions.add(version);
          affected = true;
        }
      }
      return affected;
    };
    const protectedBindings = allBindings.filter(row => row.action !== 'keep');
    const rows = bindings.filter(row => differs(evidenceKeys(adaptation, row), row.sourceRevision)).map(row => {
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
    if (!query.shotId) differs(new Set([...original.keys()].filter(id => !covered.has(id))));
    const impactedClaims = adaptation.claims.filter(row => row.sourceKeys.some(id => changed.has(id))).map(row => row.key);
    const impactedClues = adaptation.clues.filter(row => row.claimKeys.some(id => impactedClaims.includes(id))).map(row => row.key);
    if (!versions.size) for (const row of bindings) versions.add(row.sourceVersion);
    // A linked Shot is evidence of impact, not an automatic source-to-prop
    // mapping. Show only the current prop on surviving originally recorded native layer IDs.
    // The historical asset identity is not guaranteed by a surviving layer ID;
    // manual asset replacement remains review-only. Newly added and other chapter layers remain outside.
    const advisoryShots = [...new Set(rows.map(row => row.shotId))].map(shotId => {
      const baseline = source.shots.find(row => row.shotId === shotId);
      const live = project.shots.find(row => row.id === shotId);
      const props = live?.layers.flatMap(layer => {
        if (!baseline?.layerIds.includes(layer.id) || layer.id === live.backgroundLayerId || layer.source.kind !== 'asset') return [];
        const assetId = layer.source.assetId;
        const asset = project.assets.find(row => row.id === assetId && row.kind === 'image' && row.usage === 'prop');
        return asset ? [{ layerId: layer.id, assetId, name: layer.name, locked: !!layer.locked, basis: 'current-registered-layer-only' as const }] : [];
      }) ?? [];
      return { shotId, name: live?.name ?? baseline?.name ?? null,
        disposition: 'review-only-no-source-prop-binding' as const,
        propCount: props.length, props: props.slice(0, 32),
        propCoverage: props.length > 32 ? 'truncated' as const : 'source-prop-identity-unknown' as const };
    });
    impact = { fromVersion: versions.size > 1 ? null : [...versions][0] ?? adaptation.version, proposedVersion: compare.version, changedExcerptKeys: [...changed],
      impactedClaims, impactedClues, rows, advisoryShots, missingKeys: compare.removedKeys.filter(id => !original.has(id)),
      additionalKeys: compare.replacements.filter(item => !original.has(item.key)).map(item => item.key),
      suggestedShotIds: [...new Set(rows.filter(row => row.disposition === 'review-existing').map(row => row.shotId))],
      applied: false };
  }
  return { sourceId: source.id, workId: adaptation.workId, title: adaptation.title, version: adaptation.version,
    readThrough: adaptation.readThrough, beyondReadThrough: 'unknown', mode: query.shotId ? effectiveMuseAdaptationMode(source, query.shotId) : adaptation.mode, excerpts, claims, clues, bindings,
    ...(query.causalReview && { causalReview: previewMuseCausalReview(project, source, query.causalReview, false, actualPictureHashes) }),
    ...(source.propRevisions?.length && { propRevisions: source.propRevisions }),
    ...(query.propRevisionReview && { propRevisionReview: previewMusePropRevision(project, source, query.propRevisionReview) }),
    ...(effectiveEvidence && { effectiveEvidence: effectiveEvidence.filter(row => !search || visibleKeys.has(row.sourceKey)) }), impact };
}

/** Opt-in source updates may reach only previously linked native dialogue IDs.
 * Shot-wide, intentional, finalized and manual rows remain advisory. */
export function museSourceDialogueScope(project: Project, sourceId: string,
  compare: Revision) {
  const report = readMuseAdaptation(project, { kind: 'script-source', sourceId, compare });
  const rows = report?.impact?.rows.filter(row => row.disposition === 'review-existing' && row.dialogueId) ?? [];
  const adaptation = project.genesisScriptSources?.find(row => row.id === sourceId)?.adaptation;
  const shotIds = [...new Set(rows.map(row => row.shotId))];
  const dialogueIds = [...new Set(rows.flatMap(row => row.dialogueId ? [row.dialogueId] : []))];
  if (shotIds.length > 32) throw Error('Review source changes in smaller batches.');
  const scope: ScriptReworkScope = { shotIds, dialogueIds, properties: ['dialogue'] };
  const targets = rows.map(row => ({ shotId: row.shotId, dialogueId: row.dialogueId,
    revision: advanceEvidence(evidenceKeys(adaptation!, row), row.sourceRevision, compare) }));
  return { scope, targets };
}

/** Selected source retains exact authored evidence and explicit new link decisions. */
export function selectMuseSourceForNewScript(project: Project, query: MuseSourceSelectionQuery) {
  const source = project.genesisScriptSources?.find(row => row.id === query.sourceId)?.adaptation;
  if (!source) throw Error('找不到对应的已保存原著来源。');
  const excerpts = query.excerptKeys.map(key => {
    const row = source.excerpts.find(item => item.key === key);
    if (!row) throw Error('所选摘录不属于这一版原著。');
    return row;
  });
  return MuseAdaptationSchema.parse({ workId: source.workId, title: source.title, version: source.version, readThrough: source.readThrough,
    mode: query.mode, excerpts, claims: [], clues: [], links: query.links });
}

/** The source manuscript stays immutable. Only this sequence uses its edited clocks. */
export function museSequenceAdaptation(source: GenesisScriptSource, sequenceId: string,
  clocks = source.causalCuts?.find(row => row.request.review.sequenceId === sequenceId && row.middle)?.middle?.clocks) {
  const original = source.adaptation;
  if (!original || !clocks) return original;
  return { ...original, clues: original.clues.map(clue => {
    const edit = clocks.find(row => row.clueKey === clue.key);
    if (!edit || edit.cueMs.length !== clue.cues.length || edit.knowledgeMs.length !== clue.knowledge.length)
      throw Error('原著时点与已保存剪法不符，请重新核对。');
    return { ...clue, adaptationRevealMs: edit.revealMs,
      knowledge: clue.knowledge.map((row, index) => ({ ...row, atMs: edit.knowledgeMs[index]! })),
      cues: clue.cues.map((row, index) => ({ ...row, atMs: edit.cueMs[index] ?? row.atMs })) };
  }) };
}

/** Read-only author proposal, not a structural edit or verified visual/audio result. */
export function previewMuseCausalReview(project: Project, source: GenesisScriptSource, request: MuseCausalReview, allowExplicitLegacyProp = false, actualPictureHashes?: ReadonlyMap<string, string>, migrationClock?: {binding:MuseCausalReview['bindings'][number];atMs:number}) {
  const clocks: MuseMiddleReceipt['clocks'] | undefined = source.causalCuts?.find(row => row.request.review.sequenceId === request.sequenceId && row.middle)?.middle?.clocks;
  const adaptation = museSequenceAdaptation(source, request.sequenceId, clocks);
  if (!adaptation || adaptation.version !== request.sourceVersion) throw Error('原著版本已经变化，请重新选择依据。');
  const sequence = editorialSequence(project, request.sequenceId);
  if (!sequence || request.affectedOccurrenceIds.some(id => !sequence.occurrences.some(row => row.id === id)))
    throw Error('所选作品出镜已经变化。');
  const view = editorialView(project, sequence.id);
  const spans = editorialClock(view).spans;
  const bindingKey = (binding: MuseCausalReview['bindings'][number]) => [binding.clueKey, binding.cueIndex,
    binding.occurrenceId, binding.shotId, binding.takeId, binding.targetId, binding.role].join('/');
  const saved = (source.causalBindings ?? []).filter(row => row.request.sequenceId === sequence.id);
  const savedByKey = new Map(saved.map(row => [bindingKey(row.request.binding), row]));
  const selections = [...saved.map(row => row.request.binding), ...request.bindings.filter(binding => !savedByKey.has(bindingKey(binding)))];
  const rows = selections.map(binding => {
    const confirmed = savedByKey.get(bindingKey(binding));
    const clue = adaptation.clues.find(item => item.key === binding.clueKey);
    const cue = clue?.cues[binding.cueIndex];
    if (clocks?.some(item => item.clueKey === binding.clueKey && item.cueMs[binding.cueIndex] === null))
      throw Error('这条提示已在当前剪法明确删除，请先撤回剪法。');
    if (!clue || !cue) {
      if (confirmed) return { ...binding, confirmationId: confirmed.request.operationId,
        channel: confirmed.channel, atMs: confirmed.atMs, sourceKeys: confirmed.sourceKeys,
        sourceOccurred: confirmed.sourceOccurred, sourceReveal: confirmed.sourceReveal, knowledge: confirmed.knowledge, disposition: confirmed.disposition,
        status: 'unknown' as const, reasonUnknown: '已确认的原著提示已不在当前版本。' };
      throw Error('只可使用留存版本中的确切线索提示。');
    }
    const migrated = confirmed && source.causalCuts?.some(cut=>cut.bindingMigration &&
      stableReceiptJson(cut.bindingMigration.after)===stableReceiptJson(confirmed));
    const atMs = migrationClock && bindingKey(migrationClock.binding)===bindingKey(binding) ? migrationClock.atMs :
      migrated ? confirmed!.atMs : cue.atMs;
    const related = adaptation.claims.filter(row => clue.claimKeys.includes(row.key));
    const sourceKeys = [...new Set(related.flatMap(row => row.sourceKeys))];
    const span = spans.find(row => row.occurrence?.id === binding.occurrenceId);
    const base = { ...binding, confirmationId: confirmed?.request.operationId, channel: cue.channel, sourceKeys, sourceOccurred: clue.occurred,
      sourceReveal: clue.sourceReveal, knowledge: clue.knowledge, disposition: cue.disposition, atMs: atMs };
    const declared = (source.adaptationBindings ?? []).filter(row => row.shotId === binding.shotId &&
      adaptation.links[row.index]?.clueKeys?.includes(clue.key));
    const baseline = source.shots.find(item => item.shotId === binding.shotId);
    const versionChanged = baseline?.dialogues.some(row => row.dialogueId === binding.targetId && row.sourceRevision &&
      row.sourceRevision.version !== adaptation.version);
    const unknown = (reason: string) => ({ ...base, status: 'unknown' as const, reasonUnknown: reason });
    if (!declared.length || !baseline || versionChanged) return unknown('源绑定缺失或该镜头已采用不同版本。');
    if (!span || span.shot.id !== binding.shotId || span.occurrence?.exchange?.gap)
      return unknown('出镜或镜头身份不符。');
    const activeTake = project.shotTakes?.find(row => row.shotId === span.shot.id)?.activeId ?? null;
    const takeId = span.occurrence?.takeId ?? activeTake;
    if (binding.takeId !== takeId) return unknown('演法身份不符。');
    const position = mapProjectTime(view, atMs);
    if (atMs < span.startMs || atMs >= span.endMs || position.occurrenceId !== binding.occurrenceId ||
        position.transition || span.occurrence?.dialogueOffsetMs || span.reverse || span.rate !== 1)
      return unknown('当前提示时刻不在该单独可核的出镜范围内。');
    const local = position.shotLocalTimeMs;
    const line = span.shot.dialogues.find(row => row.id === binding.targetId);
    const clip = span.shot.audioClips.find(row => row.id === binding.targetId);
    const layer = span.shot.layers.find(row => row.id === binding.targetId);
    const inRange = (row: { startMs: number; endMs: number } | undefined, time: number) =>
      !!row && row.startMs <= time && time < row.endMs;
    const matches = cue.channel === 'picture' ? !!layer && layer.visible && baseline.layerIds.includes(layer.id)
      : cue.channel === 'dialogue' || cue.channel === 'narration'
        ? !!line && declared.some(row => row.dialogueId === line.id) && inRange(line, local) &&
          isNarratorDialogue(line) === (cue.channel === 'narration')
        : cue.channel === 'subtitle' ? inRange(sequence.subtitleCues?.find(row => row.id === binding.targetId), atMs)
        : !sequence.audioMix && !!clip && !clip.muted && clip.volume > 0 && inRange(clip, local);
    if (!matches) return unknown('原生对象或提示区间未核实。');
    let pictureAsset: { assetId: string; sha256: string; mediaEvidence: 'registered-only' | 'actual-file-digest' } | undefined;
    if (cue.channel === 'picture') {
      const original = baseline.snapshot && (() => {
        try { return ShotSchema.safeParse(JSON.parse(baseline.snapshot!)); } catch { return undefined; }
      })();
      const oldLayer = original && original.success ? original.data.layers.find(row => row.id === binding.targetId) : undefined;
      const assetId = layer?.source.kind === 'asset' ? layer.source.assetId : undefined;
      const revision = source.propRevisions?.filter(row => !row.request.reviewOnly && row.request.review.causalReview.sequenceId === sequence.id &&
        row.members?.some(member => member.occurrenceId === binding.occurrenceId && member.shotId === binding.shotId &&
          member.targetId === binding.targetId && member.takeId === binding.takeId)).at(-1);
      if (!assetId || oldLayer?.source.kind !== 'asset' || (revision?.request.review.replacementAssetId ?? oldLayer.source.assetId) !== assetId)
        return unknown('原著画面所用原始图层素材已改变或无法核实。');
      const asset = project.assets.find(row => row.id === assetId);
      if (asset?.kind !== 'image' || !asset.sha256) return unknown('原著图像素材缺失或未登记摘要。');
      const evaluated = evaluateShotAtTime(span.shot, local, project).layers.find(row => row.id === binding.targetId);
      if (!evaluated?.visible || evaluated.opacity <= 0 || evaluated.assetId !== assetId)
        return unknown('提示时刻的原始图像已被隐藏、替换或无法求值。');
      const historical = source.originalPictureAssets?.find(row => row.shotId === span.shot.id && row.layerId === binding.targetId);
      const receiptHashes = (source.propRevisions ?? []).filter(row => row.shotId === span.shot.id &&
        row.request.review.targetId === binding.targetId && row.request.review.sourceAssetId === assetId &&
        (row.request.review.baseVersion ?? adaptation.version) === adaptation.version).map(row => row.sourceSha256);
      const historicalHash = revision?.replacementSha256 ?? historical?.sha256 ?? receiptHashes[0];
      if (historical && historical.assetId !== oldLayer.source.assetId || historicalHash && historicalHash !== asset.sha256 ||
          receiptHashes.some(hash => hash !== asset.sha256))
        return unknown('原著图像的登记内容版本已经变化。');
      // Legacy authors can explicitly choose an original baseline prop in the
      // native revision workflow, which separately verifies actual media in Main.
      if (!historicalHash && !(allowExplicitLegacyProp && binding.role === 'prop'))
        return unknown('旧记录未保留原著图像版本摘要。');
      if (actualPictureHashes && actualPictureHashes.get(assetId) !== asset.sha256)
        return unknown('当前实际托管图像不可读或内容版本不符。');
      pictureAsset = { assetId, sha256: asset.sha256, mediaEvidence: actualPictureHashes ? 'actual-file-digest' : 'registered-only' };
    }
    if (binding.role === 'prop') {
      const assetId = layer?.source.kind === 'asset' ? layer.source.assetId : undefined;
      if (cue.channel !== 'picture' || !assetId || !project.assets.some(row =>
        row.id === assetId && row.kind === 'image' && row.usage === 'prop'))
        return unknown('没有明确选择正式道具图层。');
    }
    const native = cue.channel === 'picture' ? layer : cue.channel === 'dialogue' || cue.channel === 'narration'
      ? line : cue.channel === 'subtitle' ? sequence.subtitleCues?.find(row => row.id === binding.targetId) : clip;
    const proof = propRevisionDigest([source.id, sequence.id, binding, adaptation.workId, adaptation.version, clue,
      related, adaptation.excerpts.filter(row => sourceKeys.includes(row.key)),
      { occurrenceId: binding.occurrenceId, shotId: span.shot.id, takeId, sourceInMs: span.occurrence?.sourceInMs }, local,
      native, pictureAsset && { assetId: pictureAsset.assetId, sha256: pictureAsset.sha256 }]);
    if (confirmed && (confirmed.request.sourceVersion !== adaptation.version || confirmed.proof !== proof))
      return unknown('已确认的原著提示或原生对象版本已变化；保留原绑定待核。');
    return { ...base, proof, ...(pictureAsset && { pictureAsset }), status: 'located' as const, locator: { sequenceId: sequence.id, occurrenceId: binding.occurrenceId,
      shotId: span.shot.id, takeId, projectTimeMs: atMs, shotTimeMs: local,
      // Editor's native Shot navigation is not a player for inactive Takes.
      canOpenShot: activeTake === takeId } };
  });
  const affected = new Set(request.affectedOccurrenceIds);
  const affectedBindings = rows.filter(row => affected.has(row.occurrenceId));
  // Existing formal protections do not depend on the new author selection.
  // A caller cannot hide a finalized/manual Shot or override a saved outcome
  // merely by omitting bindings or setting mustKeep false.
  const protectedOccurrences = sequence.occurrences.filter(row => affected.has(row.id)).map(occurrence => {
    const live = project.shots.find(shot => shot.id === occurrence.shotId);
    const baseline = source.shots.find(shot => shot.shotId === occurrence.shotId);
    const mode = effectiveMuseAdaptationMode(source, occurrence.shotId) ?? null;
    const actions = (source.adaptationBindings ?? []).filter(binding => binding.shotId === occurrence.shotId)
      .flatMap(binding => {
        const link = adaptation.links[binding.index];
        if (!link) return [];
        const outcome = link.actionOutcome;
        return [{ bindingIndex: binding.index, sourceKeys: link.sourceKeys, clueKeys: link.clueKeys ?? [],
          dialogueId: binding.dialogueId, action: link.action,
          protection: link.action !== 'keep' ? 'keep-intentional' as const : 'review-authored' as const,
          ...(outcome && { outcome, protectedOutcome: outcome.mustKeep === true || mode !== 'free' }) }];
      });
    const finalized = Boolean(project.shotFinals?.some(row => row.shotId === occurrence.shotId));
    const baselineState = !live ? 'missing-shot' : !baseline?.snapshot ? 'unknown-baseline' :
      baseline.snapshot === stableReceiptJson(live) ? 'unchanged' : 'keep-manual';
    return { occurrenceId: occurrence.id, shotId: occurrence.shotId,
      finalized, baselineState, actions, mode,
      otherSourceBinding: Boolean(project.genesisScriptSources?.some(row => row.id !== source.id &&
        row.adaptationBindings?.some(binding => binding.shotId === occurrence.shotId))) };
  });
  const unresolved = adaptation.clues.flatMap(clue => clue.cues.flatMap((cue, index) =>
    clocks?.some(row => row.clueKey === clue.key && row.cueMs[index] === null) ||
    rows.some(row => row.clueKey === clue.key && row.cueIndex === index && row.status === 'located') &&
      !rows.some(row => row.clueKey === clue.key && row.cueIndex === index && row.confirmationId && row.status === 'unknown')
      ? [] : [{ clueKey: clue.key, cueIndex: index, channel: cue.channel }]));
  return { sourceId: source.id, sourceVersion: adaptation.version, operation: request.operation,
    applied: false, basis: 'author-selected-native-locators', rows, unresolved, protectedOccurrences,
    trace: traceMuseCausalChange(project, { ...source, adaptation }, request, rows, clocks),
    options: [
      { kind: 'migrate', status: 'requires-target-and-confirmation', required: affectedBindings.filter(row => row.mustKeep), protectedOccurrences },
      { kind: 'shorten', status: 'requires-range-and-confirmation', required: affectedBindings.filter(row => row.mustKeep), protectedOccurrences },
      { kind: 'retain', status: 'unchanged' },
    ], affectedOccurrenceIds: request.affectedOccurrenceIds };
}

export function musePropEdition(source: GenesisScriptSource, request: MusePropRevisionReview) {
  const adaptation = source.adaptation;
  if (!adaptation || request.compare.workId !== adaptation.workId)
    throw Error('请选择同一作品的明确新版本。');
  const history = (source.propRevisions ?? []).filter(row => !row.request.reviewOnly).filter(row => row.members ? row.members.some(item =>
    item.occurrenceId === request.occurrenceId && item.targetId === request.targetId) :
    row.request.review.occurrenceId === request.occurrenceId && row.request.review.targetId === request.targetId);
  const prior = history.at(-1);
  const sourceVersion = prior?.request.review.compare.version ?? adaptation.version;
  if ((request.baseVersion ?? adaptation.version) !== sourceVersion || request.compare.version === adaptation.version ||
      history.some(row => row.request.review.compare.version === request.compare.version))
    throw Error('请选择当前道具实例的明确后续版本，不可重复或跳用旧版本。');
  if (prior && prior.request.review.replacementAssetId !== request.sourceAssetId)
    throw Error('道具实例当前素材与已采纳版本不一致。');
  // A version belongs to the work, not just a prop instance. Record each
  // known edition's exact incoming edge and evidence. A different base is
  // ambiguous even with identical delta text, so fail closed rather than
  // guessing edition ordering from labels or conflating branch-local deltas.
  const editions = new Map<string, { base: string; evidence: string }>();
  for (const receipt of source.propRevisions ?? []) {
    if (receipt.request.reviewOnly) continue;
    const review = receipt.request.review;
    const base = review.baseVersion ?? adaptation.version, version = review.compare.version;
    if (review.compare.workId !== adaptation.workId || base === version || version === adaptation.version ||
        (base !== adaptation.version && !editions.has(base))) throw Error('已留存原著版本链来源不明。');
    const evidence = stableReceiptJson(review.compare);
    const known = editions.get(version);
    if (known && (known.base !== base || known.evidence !== evidence)) throw Error('已留存原著版本链证据冲突。');
    editions.set(version, { base, evidence });
  }
  let ancestor = sourceVersion;
  while (ancestor !== adaptation.version) {
    if (ancestor === request.compare.version) throw Error('不可返回已知旧版本或形成循环版本链。');
    const edge = editions.get(ancestor);
    if (!edge) throw Error('当前原著版本链来源不明。');
    ancestor = edge.base;
  }
  const sameEdition = editions.get(request.compare.version);
  if (sameEdition && (sameEdition.base !== sourceVersion || sameEdition.evidence !== stableReceiptJson(request.compare)))
    throw Error('同一新版本的来源版本或摘录证据不一致。');
  if ([...request.compare.removedKeys, ...request.compare.replacements.map(row => row.key)]
      .some(key => !adaptation.excerpts.some(row => row.key === key))) throw Error('只可修订原著已记录的确切摘录。');
  if (request.compare.replacements.some(row => row.at.end > adaptation.readThrough.end))
    throw Error('摘录超出已记录阅读边界。');
  const excerpts = new Map(adaptation.excerpts.map(row => [row.key, row]));
  for (const receipt of history) {
    for (const key of receipt.request.review.compare.removedKeys) excerpts.delete(key);
    for (const row of receipt.request.review.compare.replacements) excerpts.set(row.key, row);
  }
  const changedExcerptKeys = adaptation.excerpts.filter(row => {
    const previous = excerpts.get(row.key);
    const next = request.compare.replacements.find(item => item.key === row.key);
    return request.compare.removedKeys.includes(row.key) ? previous !== undefined :
      next !== undefined && stableReceiptJson(next) !== stableReceiptJson(previous);
  }).map(row => row.key);
  const impactedClaims = adaptation.claims.filter(row => row.sourceKeys.some(key => changedExcerptKeys.includes(key))).map(row => row.key);
  const impactedClues = adaptation.clues.filter(row => row.claimKeys.some(key => impactedClaims.includes(key))).map(row => row.key);
  return { sourceVersion, changedExcerptKeys, impactedClaims, impactedClues, prior };
}

/** Native feasibility preview only: source/asset metadata is not a managed-file
 * proof, and the author binding in the request is not a persisted authorization. */
export function previewMusePropRevision(project: Project, source: GenesisScriptSource, request: MusePropRevisionReview) {
  const { sourceVersion, changedExcerptKeys, impactedClaims, impactedClues } = musePropEdition(source, request);
  const basis = reconstructPropRevisionBasis(project, source);
  const causal = previewMuseCausalReview(basis, source, request.causalReview, true);
  const bindings = causal.rows.filter(row => row.role === 'prop' && row.occurrenceId === request.occurrenceId &&
    row.targetId === request.targetId && row.status === 'located');
  const selected = bindings.filter(row => row.sourceKeys.some(key => changedExcerptKeys.includes(key)));
  if (!selected.length || !causal.affectedOccurrenceIds.includes(request.occurrenceId))
    throw Error('所选道具没有明确绑定到本次修订依据。');
  const shotId = selected[0]!.shotId;
  const shot = project.shots.find(row => row.id === shotId);
  const layer = shot?.layers.find(row => row.id === request.targetId);
  const protection = causal.protectedOccurrences.find(row => row.occurrenceId === request.occurrenceId);
  const before = project.assets.find(row => row.id === request.sourceAssetId);
  const after = project.assets.find(row => row.id === request.replacementAssetId);
  if (!shot || !layer || layer.source.kind !== 'asset' || !before || layer.source.assetId !== before.id ||
      before.kind !== 'image' || before.usage !== 'prop' || after?.kind !== 'image' || after.usage !== 'prop' ||
      before.id === after.id || !before.sha256 || !after.sha256)
    throw Error('请选择明确、已登记并带摘要的不同道具素材。');
  const reasons: string[] = [];
  if (!protection || protection.finalized || protection.baselineState !== 'unchanged' || protection.otherSourceBinding ||
      protection.actions.some(row => row.protectedOutcome || row.protection === 'keep-intentional'))
    reasons.push('保留定稿、已有改编、手修或其他来源关联。');
  const appearances = (project.editorialSequences ?? []).flatMap(sequence => sequence.occurrences.filter(row => row.shotId === shot.id)
    .map(row => ({ sequenceId: sequence.id, occurrenceId: row.id, takeId: row.takeId ?? null })));
  if (appearances.length !== 1 || project.shotTakes?.some(row => row.shotId === shot.id) || shot.sharedSceneLink)
    reasons.push('镜头在其他出镜、演法或共享场景中使用。');
  if (layer.locked || layer.id === shot.backgroundLayerId || layer.contactMarks || layer.doorGrip || layer.contactPasses?.length ||
      layer.localProp || layer.pinWarp || layer.shotMotion?.tracks.length || layer.creativeActionBindings?.length ||
      shot.timelineEvents.length || shot.layers.some(row => row.endEffectorLocks || row.parentKeys?.length) ||
      before.width !== after.width || before.height !== after.height)
    reasons.push('当前握点、动作、复杂图层或尺寸变化需要独立审查。');
  let predictedLayer: ReturnType<typeof planGenesisVisual>['layer'] | undefined;
  if (!reasons.length) {
    try { predictedLayer = planGenesisVisual(project, { kind: 'replace', shotId, layerId: layer.id,
      assetId: after.id, keepPlaceholder: true }).layer; }
    catch (failure) { reasons.push(failure instanceof Error ? failure.message : '原生换源不可行。'); }
  }
  const occurrences = causal.rows.filter(row => row.role === 'prop' && row.sourceKeys.some(key => changedExcerptKeys.includes(key)));
  const unboundSameName = project.shots.flatMap(item => item.layers.filter(other => other.name === layer.name &&
    (item.id !== shot.id || other.id !== layer.id) && !occurrences.some(row => row.shotId === item.id && row.targetId === other.id && row.status === 'located'))
    .map(other => ({ shotId: item.id, layerId: other.id })));
  return { sourceVersion, proposedVersion: request.compare.version, changedExcerptKeys,
    impactedClaims, impactedClues, sourceKeys: selected.flatMap(row => row.sourceKeys),
    selected: { shotId, occurrenceId: request.occurrenceId, layerId: layer.id, sourceAssetId: before.id, replacementAssetId: after.id,
      sourceSha256: before.sha256, replacementSha256: after.sha256 },
    bindings: occurrences, unboundSameName, unresolved: causal.unresolved, appearances, reasons,
    candidate: predictedLayer, status: predictedLayer ? 'native-candidate-unverified' : 'preserve-original',
    applied: false, mediaFilesChecked: false, note: '只读候选；未核实际素材字节与长期绑定，不写入正式工程。' };
}
