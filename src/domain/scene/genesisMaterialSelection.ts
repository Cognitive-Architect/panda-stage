import type { Layer, Project } from '../models';
import type { PlannedSceneBlock } from './scenePlanner';
import type { ScriptPerformancePlan } from './scriptPerformancePlanner';

export type GenesisMaterialKind = 'background' | 'cast' | 'prop';
type Match = PlannedSceneBlock['background'] | PlannedSceneBlock['cast'][number]['match'] | PlannedSceneBlock['props'][number]['match'];
type Selection = NonNullable<Match['selectedRef']>;

/** Historical selection evidence for the actual assembled layer, never a new
 * assignment. Template appearance borrowing deliberately preserves the
 * original formal role: a donor proposal is not proof it replaced that role. */
export function genesisMaterialSelection(plan: ScriptPerformancePlan, scene: PlannedSceneBlock, project: Project,
  slot: { kind: GenesisMaterialKind; index: number; match: Match }, layer?: Layer,
  materializedImages?: ReadonlyMap<string, string>) {
  const { kind, index, match } = slot;
  const choice = plan.overrides.scene?.[scene.blockIndex];
  const override = kind === 'background' ? choice?.background : kind === 'cast' ? choice?.cast?.[index] : choice?.props?.[index];
  const base = plan.baseProject;
  const lookupCharacter = (id: string) => project.characters.find(row => row.id === id) ?? base.characters.find(row => row.id === id);
  const lookupAsset = (id: string) => project.assets.find(row => row.id === id) ?? base.assets.find(row => row.id === id);
  const lookupAnimation = (id: string) => project.animations.find(row => row.id === id) ?? base.animations.find(row => row.id === id);
  let intended: Selection | null = match.selectedRef;
  let selectedName = match.selectedName;
  let status = match.status;
  if (override === 'skip') {
    intended = null; selectedName = null; status = 'skipped';
  } else if (override && 'characterId' in override) {
    const actor = lookupCharacter(override.characterId);
    intended = actor ? { ...override, mode: actor.mode } : null;
    selectedName = actor?.name ?? null;
  } else if (override) {
    intended = override;
    selectedName = 'assetId' in override ? lookupAsset(override.assetId)?.name ?? selectedName :
      'animationId' in override ? lookupAnimation(override.animationId)?.name ?? selectedName : null;
  }
  const source = layer?.source;
  const actualRole = source?.kind === 'character' ? lookupCharacter(source.characterId) : undefined;
  const actualArt = layer?.characterAppearance?.rigless || layer?.characterAppearance?.whole;
  const actualName = layer ? (source?.kind === 'character' ? actualRole?.name : source?.kind === 'asset'
    ? lookupAsset(source.assetId)?.name : source?.kind === 'animation' ? lookupAnimation(source.animationId)?.name : undefined) ?? layer.name : null;
  // Asset imports can legitimately remap staged IDs onto the saved
  // ID. Only use the existing Main transaction's exact materialization map.
  const placed = !!(intended && source && (
    'assetId' in intended && source.kind === 'asset' && source.assetId === (materializedImages?.get(intended.assetId) ?? intended.assetId) ||
    'animationId' in intended && source.kind === 'animation' && source.animationId === intended.animationId ||
    'characterId' in intended && source.kind === 'character' && source.characterId === intended.characterId &&
      (!intended.expressionId || source.expressionId === intended.expressionId)
  ));
  const retainedAppearance = !!(intended && 'characterId' in intended && source?.kind === 'character' &&
    source.characterId !== intended.characterId && layer?.characterAppearance);
  const scoped = scene.issues.filter(row => row.scope === kind && (kind === 'background' || row.itemIndex === index));
  const messages = [...new Set([match.message, ...scoped.map(row => row.message),
    retainedAppearance ? '原角色身份仍在镜头，外观候选不等于更换角色；请核对实际造型与表演。' :
      layer && !placed ? '实际保留图层与拟选素材不一致，未证明该候选已布置。' : undefined].filter(Boolean))] as string[];
  const intentionallyEmpty = !layer && (override === 'skip' ||
    (override && 'kind' in override && override.kind === 'empty') ||
    (match.status === 'empty' && intended && 'kind' in intended && intended.kind === 'empty'));
  return { intended, evidence: { selectedName, status, basis: (override !== undefined || match.manualOverride ? 'manual' : 'planner') as 'manual' | 'planner',
    placed, actualName, ...(actualArt && { actualAppearanceName: lookupAsset(actualArt.assetId)?.name }),
    unresolved: !intentionallyEmpty && (!placed || status !== 'matched' || scoped.length > 0),
    ...(messages.length && { message: messages.join('；') }) } };
}
