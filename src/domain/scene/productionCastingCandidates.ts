import { resolveCharacterBoneTree } from '../character-bone-pose';
import type { Character, Project } from '../models';
import {
  listUsableBackgroundCandidates, listUsableCharacterCandidates, listUsablePropCandidates,
  normalizeSceneResourceName, type SceneBackgroundRef, type SceneCharacterRef, type ScenePropRef,
} from './sceneResolver';

type NeedKind = 'background' | 'cast' | 'prop' | 'dialogue-audio';
type Ref = SceneBackgroundRef | SceneCharacterRef | ScenePropRef | { assetId: string };
type Candidate = {
  ref: Ref; name: string; usage?: string; keywords?: readonly string[];
  placeholder?: boolean; compatibility: 'supported' | 'unverified' | 'unsupported';
  reason?: string; capabilities?: ReturnType<typeof characterCapabilities>;
};
const MAX_SHORTLIST = 6;

function refId(ref: Ref | null): string | undefined {
  if (ref === null) return undefined;
  if ('characterId' in ref) return ref.characterId;
  if ('assetId' in ref) return ref.assetId;
  if ('animationId' in ref) return ref.animationId;
}

function characterCapabilities(character: Character, usable: boolean, fallback?: string) {
  const parts = character.mode === 'adaptive-parts' ? character.parts.length : 0;
  const bones = character.mode === 'adaptive-parts' ? character.bones?.length ?? 0 : 0;
  const actionCount = (character.actions ?? []).filter(action => !('instanceScope' in action && action.instanceScope)).length;
  const status = (present: boolean) => present ? 'supported' as const : 'unsupported' as const;
  return {
    mode: character.mode,
    scenePlacement: status(usable),
    articulatedParts: { status: status(parts > 0), count: parts },
    boneTree: { status: status(bones > 0 && character.mode === 'adaptive-parts' && resolveCharacterBoneTree(character).ok), count: bones },
    authoredActions: { status: actionCount > 0 ? 'unverified' as const : 'unsupported' as const, count: actionCount },
    expressionFallback: fallback ?? null,
  };
}

/** Read-only, formal in-project candidate references. This does not inspect files,
 *  infer artistic compatibility, or bind a different source into a scene. */
export function createProductionCastingSearch(project: Project) {
  const assets = new Map(project.assets.map(asset => [asset.id, asset]));
  const characters = new Map(project.characters.map(character => [character.id, character]));
  const pools = new Map<string, readonly Candidate[]>();
  function pool(kind: NeedKind, expression?: string): readonly Candidate[] {
    const key = JSON.stringify([kind, expression]);
    const previous = pools.get(key);
    if (previous) return previous;
    let rows: Candidate[];
    if (kind === 'cast') {
      rows = listUsableCharacterCandidates(project, expression).map(({ name, ref, usable, reason, expressionFallback }) => {
        const character = characters.get(ref.characterId)!;
        return { name, ref, placeholder: character.appearanceStatus === 'placeholder', reason: reason ?? expressionFallback,
          compatibility: !usable ? 'unsupported' : expressionFallback ? 'unverified' : 'supported',
          capabilities: characterCapabilities(character, usable, expressionFallback) };
      });
    } else if (kind === 'dialogue-audio') {
      rows = project.assets.flatMap(asset => asset.kind !== 'audio' ? [] : [{
        name: asset.name, ref: { assetId: asset.id }, usage: asset.usage, keywords: asset.keywords,
        compatibility: asset.metadata?.status === 'error' ? 'unsupported' as const
          : asset.durationMs ? 'supported' as const : 'unverified' as const,
        ...(!asset.durationMs ? { reason: '录音时长未确认。' } : {}),
      }]);
    } else {
      const available = kind === 'background' ? listUsableBackgroundCandidates(project) : listUsablePropCandidates(project);
      rows = available.map(({ id, name, ref, usable, reason }) => {
        const asset = assets.get(id);
        const usage = asset?.kind === 'image' ? asset.usage : undefined;
        return { name, ref, usage, keywords: asset?.kind === 'image' ? asset.keywords : undefined, reason,
          compatibility: usable ? 'supported' : 'unsupported' };
      });
    }
    pools.set(key, rows);
    return rows;
  }

  return (need: { kind: NeedKind; name: string | null; selected: Ref | null; expression?: string }) => {
    const { kind } = need;
    const term = normalizeSceneResourceName(need.name ?? '');
    const chosenId = refId(need.selected);
    const usageWanted = kind === 'dialogue-audio' ? 'dialogue' : kind;
    const candidates = pool(kind, need.expression).flatMap(row => {
      const label = normalizeSceneResourceName(row.name);
      const chosen = Boolean(chosenId && refId(row.ref) === chosenId);
      const nameMatch = !term ? null : label === term ? 'exact' : label.includes(term) ? 'contains' : null;
      const usageMatch = row.usage === usageWanted;
      const keywordMatch = Boolean(term && row.keywords?.some(word => normalizeSceneResourceName(word).includes(term)));
      if (!chosen && !nameMatch && !usageMatch && !keywordMatch) return [];
      const evidence = [
        ...(chosen ? ['existing-binding'] : []),
        ...(nameMatch ? [nameMatch === 'exact' ? 'exact-name' : 'partial-name'] : []),
        ...(usageMatch ? ['authored-usage'] : []), ...(keywordMatch ? ['authored-keyword'] : []),
      ];
      return [{ row, evidence, chosen, nameMatch, usageMatch, keywordMatch }];
    });
    const compatibility = { supported: 2, unverified: 1, unsupported: 0 };
    candidates.sort((a, b) => Number(b.chosen) - Number(a.chosen) ||
      compatibility[b.row.compatibility] - compatibility[a.row.compatibility] ||
      Number(Boolean(a.row.placeholder)) - Number(Boolean(b.row.placeholder)) ||
      Number(b.nameMatch === 'exact') - Number(a.nameMatch === 'exact') ||
      Number(b.usageMatch) - Number(a.usageMatch) || Number(b.keywordMatch) - Number(a.keywordMatch) ||
      a.row.name.localeCompare(b.row.name) || (refId(a.row.ref) ?? '').localeCompare(refId(b.row.ref) ?? ''));
    return { scope: 'current-project' as const, mode: 'read-only' as const, mediaFilesChecked: false,
      compatibleCount: candidates.filter(({ row }) => row.compatibility === 'supported').length,
      candidateCount: candidates.length, candidates: candidates.slice(0, MAX_SHORTLIST).map(({ row, evidence }) => ({
        name: row.name, ref: row.ref, compatibility: row.compatibility, reason: row.reason ?? null,
        placeholder: row.placeholder ?? false, capabilities: row.capabilities, evidence,
      })) };
  };
}
