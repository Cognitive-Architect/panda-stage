import type { ProductionMaterialNeed } from '../../shared/production-material-needs';
import { collectDeclaredProductionNeeds } from './declaredProductionNeeds';
import type { Project } from '../models';
import type { ScenePlanOverrides } from './scenePlanner';
import { normalizeSceneResourceName, resolveBackgroundMatch, resolveCharacterMatch, resolvePropMatch } from './sceneResolver';
import { parseScriptPerformanceScenes, parseScriptSceneInput } from './scriptPerformanceInput';
import { matchDialogueAudioRows } from '../services/AutoSubtitleAudioService';
import type { ScriptDialogueAudioOverride } from './scriptPerformancePlanner';
import { findSceneTemplate, templateSceneSlots } from './templateScene';

type Match = ReturnType<typeof resolveBackgroundMatch> | ReturnType<typeof resolveCharacterMatch> | ReturnType<typeof resolvePropMatch>;
type Kind = 'background' | 'cast' | 'prop';

export function inspectProductionSceneNeeds(project: Project, script: string, scene: ScenePlanOverrides = {},
  audioByOrdinal?: Readonly<Record<string, ScriptDialogueAudioOverride>>, shootOrder?: readonly number[], declaredMaterialNeeds: readonly ProductionMaterialNeed[] = []) {
  const parsed = parseScriptSceneInput(script);
  const included = parsed.blocks.filter(block => scene[block.index]?.included !== false).map(block => block.index);
  const includedSet = new Set(included);
  if (shootOrder && (shootOrder.length !== included.length || new Set(shootOrder).size !== shootOrder.length ||
      shootOrder.some(index => !includedSet.has(index)))) {
    throw Error('开拍顺序必须恰好包含所有未跳过的镜头编号，且不能重复。');
  }
  const ranks = new Map(shootOrder?.map((index, rank) => [index, rank] as const));
  // Plan the same native needs once; reorder only the presentation and exact
  // occurrence links, never the source script, selected material or IDs.
  const ordered = <T extends { occurrences: { blockIndex: number }[] }>(rows: T[]) => shootOrder
    ? rows.map(row => ({ ...row, occurrences: [...row.occurrences].sort((a, b) => ranks.get(a.blockIndex)! - ranks.get(b.blockIndex)!) }))
      .sort((a, b) => ranks.get(a.occurrences[0]!.blockIndex)! - ranks.get(b.occurrences[0]!.blockIndex)!)
    : rows;
  const orderEvidence = shootOrder ? { shootOrder: [...shootOrder] } : {};
  const projected = new Map(project.characters.map(item => [item.id, item]));
  const needs = new Map<string, {
    id: string;
    kind: Kind;
    name: string | null;
    expression?: string;
    status: Match['status'] | 'placeholder';
    selected: Match['selectedRef'];
    candidates: { name: string; ref: Match['selectedRef'] }[];
    candidateCount: number;
    occurrences: { blockIndex: number; index?: number }[];
    externalSearch?: { id: string; search: string };
  }>();
  const castMatches = new Map<string, ReturnType<typeof resolveCharacterMatch>>();
  const unresolvedTemplates: { blockIndex: number; templateName?: string; templateId?: string }[] = [];
  function collect(kind: Kind, match: Match, blockIndex: number, index?: number, expression?: string) {
    const ref = match.selectedRef;
    const placeholder = ref && 'characterId' in ref && projected.get(ref.characterId)?.appearanceStatus === 'placeholder';
    const status = placeholder ? 'placeholder' : match.status;
    const tag = JSON.stringify([kind, normalizeSceneResourceName(match.queryName ?? ''), expression ?? '', status, ref]);
    const prior = needs.get(tag);
    if (prior) { prior.occurrences.push({ blockIndex, index }); return; }
    const id = `need${needs.size + 1}`;
    const alternatives = match.status === 'ambiguous' ? match.candidates : [];
    needs.set(tag, { id, kind, name: match.queryName, expression, status, selected: ref, candidateCount: alternatives.length,
      candidates: alternatives.slice(0, 8).map(({ name, ref }) => ({ name, ref })), occurrences: [{ blockIndex, index }],
      ...((status === 'missing' || status === 'unusable' || status === 'placeholder') && match.queryName
        ? { externalSearch: { id, search: match.queryName } } : {}),
    });
  }
  for (const block of parsed.blocks) {
    const choice = scene[block.index];
    if (choice?.included === false) continue;
    const template = findSceneTemplate(project, block, choice);
    if (!template && (choice?.templateId || block.templateName)) {
      unresolvedTemplates.push({ blockIndex: block.index, templateId: choice?.templateId, templateName: block.templateName });
      continue;
    }
    const inherited = template && templateSceneSlots(template.snapshot);
    if (block.backgroundName !== null || choice?.background !== undefined) {
      collect('background', resolveBackgroundMatch(project, block.backgroundName, choice?.background), block.index);
    }
    for (const actor of block.cast) {
      const index = actor.index + (inherited?.cast.length ?? 0);
      const match = resolveCharacterMatch(project, index, actor.name, actor.expressionName, choice?.cast?.[index]);
      if (declaredMaterialNeeds.length) castMatches.set(JSON.stringify([block.index, actor.index]), match);
      collect('cast', match, block.index, index, actor.expressionName);
    }
    for (const object of block.props) {
      const index = object.index + (inherited?.props.length ?? 0);
      collect('prop', resolvePropMatch(project, index, object.name, choice?.props?.[index]), block.index, index);
    }
  }
  if (shootOrder) unresolvedTemplates.sort((a, b) => ranks.get(a.blockIndex)! - ranks.get(b.blockIndex)!);
  const extras = collectDeclaredProductionNeeds(project, declaredMaterialNeeds, includedSet, new Set(parsed.blocks.map(block => block.index)), castMatches);
  if (!audioByOrdinal) return { needs: ordered([...needs.values(), ...extras]), parseIssues: parsed.issues, unresolvedTemplates, ...orderEvidence };
  const dialogueAudio = parseScriptPerformanceScenes(parsed, project.characters).dialogues
    .filter(line => scene[line.blockIndex]?.included !== false && !unresolvedTemplates.some(item => item.blockIndex === line.blockIndex)
      && (!line.parseIssue || line.parseIssue.code === 'DIALOGUE_UNKNOWN_SPEAKER' || line.parseIssue.code === 'DIALOGUE_AMBIGUOUS_SPEAKER'));
  const matches = matchDialogueAudioRows(project, dialogueAudio.map(line => {
    const selected = audioByOrdinal[line.ordinal];
    return { ...line, draftRowId: String(line.ordinal), manualAudioAssetId: selected?.audioAssetId,
      sourceStartMs: selected?.sourceStartMs, sourceEndMs: selected?.sourceEndMs };
  }));
  const audio = matches.rows.map((match, index) => {
    const line = dialogueAudio[index]!;
    const id = `voice${line.ordinal}`;
    const key = `${line.ordinal}_${line.speakerName}`;
    const status = match.ready ? 'matched' : match.issue === 'AUDIO_UNSELECTED' ? 'explicit-silent'
      : match.issue === 'AUDIO_AMBIGUOUS' ? 'ambiguous' : match.issue === 'AUDIO_NOT_FOUND' ? 'missing' : 'unusable';
    return { id, kind: 'dialogue-audio' as const, status, name: match.audioAsset?.name ?? key,
      occurrences: [{ blockIndex: line.blockIndex, ordinal: line.ordinal }], speaker: line.speakerName,
      speakerIssue: line.parseIssue?.code ?? null,
      selected: match.audioAssetId ? { assetId: match.audioAssetId } : null,
      candidates: match.ambiguousCandidates.slice(0, 8).map(asset => ({ name: asset.name, ref: { assetId: asset.id } })),
      candidateCount: match.ambiguousCandidates.length,
      sourceStartMs: match.sourceStartMs, sourceEndMs: match.sourceEndMs,
      matchSource: match.matchSource, issueCode: match.issue, issueMessage: match.issueMessage,
      ...(status === 'missing' ? { externalSearch: { id, search: key } } : {}),
    };
  });
  return { needs: ordered([...needs.values(), ...audio, ...extras]), parseIssues: parsed.issues, unresolvedTemplates, ...orderEvidence };
}
