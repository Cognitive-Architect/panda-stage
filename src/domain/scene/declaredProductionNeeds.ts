import type { Asset, Project } from '../models';
import type { ProductionMaterialNeed } from '../../shared/production-material-needs';
import { normalizeSceneResourceName, type ResolvedCharacterMatch } from './sceneResolver';

type CatalogStatus = 'registered' | 'unverified' | 'unusable';
type Ref = { assetId: string } | { characterId: string; actionId: string };
type Candidate = { name: string; ref: Ref; catalogStatus: CatalogStatus; reason?: string };
export type DeclaredProductionNeed = {
  id: string; kind: ProductionMaterialNeed['kind']; name: string;
  status: 'matched' | 'unverified' | 'missing' | 'ambiguous' | 'unusable';
  selected: Ref | null; requestedId?: string; selectedName?: string; issueCode?: string;
  candidates: Candidate[]; candidateCount: number;
  occurrences: { blockIndex: number; castIndex?: number }[];
  externalSearch?: { id: string; search: string };
  mediaFilesChecked: false; compatibility: 'unverified';
};

function assetCandidate(asset: Asset, kind: 'effect' | 'sfx' | 'bgm'): Candidate {
  const base = { name: asset.name, ref: { assetId: asset.id } };
  if ((asset.kind !== 'image' && asset.kind !== 'audio') || (kind === 'effect' ? asset.kind !== 'image' : asset.kind !== 'audio'))
    return { ...base, catalogStatus: 'unusable', reason: '素材类型不符' };
  if (asset.usage && asset.usage !== 'uncategorized' && asset.usage !== kind)
    return { ...base, catalogStatus: 'unusable', reason: '已登记用途不同' };
  if (asset.kind === 'audio' && asset.metadata?.status === 'error')
    return { ...base, catalogStatus: 'unusable', reason: '录音元数据错误' };
  if (asset.usage !== kind || (asset.kind === 'image' && (!asset.width || !asset.height)) ||
      (asset.kind === 'audio' && !asset.durationMs))
    return { ...base, catalogStatus: 'unverified', reason: '用途或媒体元数据未核对' };
  return { ...base, catalogStatus: 'registered' };
}

export function collectDeclaredProductionNeeds(project: Project, declarations: readonly ProductionMaterialNeed[],
  included: ReadonlySet<number>, blocks: ReadonlySet<number>, cast: ReadonlyMap<string, ResolvedCharacterMatch>) {
  const collected = new Map<string, DeclaredProductionNeed>();
  const fold = normalizeSceneResourceName;
  for (const need of declarations) {
    if (!blocks.has(need.blockIndex)) throw Error('补充选材的镜头编号不在当前剧本中。');
    if (!included.has(need.blockIndex)) continue;
    const requestedId = need.kind === 'action' ? need.actionId : need.assetId;
    const term = fold(need.name);
    let candidates: Candidate[] = [], issueCode: string | undefined, actorIdentity: string | undefined;
    if (need.kind === 'action') {
      const target = cast.get(JSON.stringify([need.blockIndex, need.castIndex]));
      const actor = target?.status === 'matched' && target.selectedRef ?
        project.characters.find(row => row.id === target.selectedRef?.characterId) : undefined;
      actorIdentity = actor?.id;
      if (!actor || actor.appearanceStatus === 'placeholder') issueCode = 'TARGET_CAST_UNRESOLVED';
      else candidates = (actor.actions ?? []).flatMap<Candidate>(action => {
        if (requestedId ? action.id !== requestedId : fold(action.name) !== term) return [];
        const ref = { characterId: actor.id, actionId: action.id };
        if ('instanceScope' in action && action.instanceScope) return [{ name: action.name, ref, catalogStatus: 'unusable' as const, reason: '仅用于其他已绑定图层的私有动作' }];
        if ('animationId' in action && !project.animations.some(row => row.id === action.animationId)) return [{ name: action.name, ref, catalogStatus: 'unusable' as const, reason: '动作图序列缺失' }];
        return [{ name: action.name, ref, catalogStatus: 'registered' as const }];
      });
    } else {
      const kind = need.kind;
      const expectedKind = kind === 'effect' ? 'image' : 'audio';
      const named = project.assets.filter(asset => requestedId ? asset.id === requestedId : fold(asset.name) === term);
      const typed = named.filter(asset => asset.kind === expectedKind);
      candidates = (requestedId || !typed.length ? named : typed).map(asset => assetCandidate(asset, kind));
    }
    const status = issueCode ? 'unusable' : candidates.length > 1 ? 'ambiguous' : !candidates.length ? 'missing' :
      candidates[0]!.catalogStatus === 'registered' ? 'matched' : candidates[0]!.catalogStatus;
    const selected = status === 'matched' || status === 'unverified' ? candidates[0] : undefined;
    const identity = JSON.stringify([need.kind, term, requestedId, actorIdentity ?? (need.kind === 'action' ? [need.blockIndex, need.castIndex] : null), status, selected?.ref]);
    const occurrence = { blockIndex: need.blockIndex, ...(need.kind === 'action' && { castIndex: need.castIndex }) };
    const prior = collected.get(identity);
    if (prior) {
      if (!prior.occurrences.some(row => row.blockIndex === occurrence.blockIndex && row.castIndex === occurrence.castIndex)) prior.occurrences.push(occurrence);
      continue;
    }
    const id = 'declared' + (collected.size + 1);
    collected.set(identity, { id, kind: need.kind, name: need.name, status,
      selected: selected?.ref ?? null, ...(selected && { selectedName: selected.name }),
      ...(requestedId && { requestedId }), ...(issueCode && { issueCode }),
      candidates: candidates.slice(0, 8), candidateCount: candidates.length, occurrences: [occurrence],
      ...(!requestedId && (status === 'missing' || status === 'unusable') && { externalSearch: { id, search: need.name } }),
      mediaFilesChecked: false, compatibility: 'unverified' });
  }
  return [...collected.values()];
}
