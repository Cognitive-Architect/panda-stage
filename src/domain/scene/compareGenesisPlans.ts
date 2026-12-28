import type { Project } from '../models';
import type { GenesisScriptCompareResponse } from '../../shared/genesis-script-api';
import type { ScriptPerformancePlan } from './scriptPerformancePlanner';
import type { PlannedSceneBlock } from './scenePlanner';

type Side = Extract<GenesisScriptCompareResponse, { ok: true }>['a'];
type Slot = Side['slots'][number];
type Match = PlannedSceneBlock['background'] | PlannedSceneBlock['cast'][number]['match'] | PlannedSceneBlock['props'][number]['match'];

/** Only actual retained native planner metadata; no image, audio, visibility,
 * compatibility or physical trial inference. Never regenerates a candidate. */
export function compareGenesisPlanBlock(plan: ScriptPerformancePlan, base: Project, blockIndex: number): Side | undefined {
  const block = plan.blocks.find(row => row.scene.blockIndex === blockIndex);
  if (!block) return;
  const scene = block.scene;
  const candidate = plan.candidateProject;
  const shot = candidate?.shots.find(row => row.id === scene.createdShotId && plan.createdShotIds.includes(row.id));
  function slot(kind: Slot['kind'], index: number, match: Match, layerId: string | null): Slot {
    const ref = match.selectedRef;
    const layer = shot?.layers.find(row => row.id === layerId);
    const provisional = !!ref && ('assetId' in ref ? !base.assets.some(row => row.id === ref.assetId) :
      'characterId' in ref ? !base.characters.some(row => row.id === ref.characterId) :
      'animationId' in ref ? !base.animations.some(row => row.id === ref.animationId) : false);
    const source = layer?.source;
    const actor = source?.kind === 'character' ? candidate?.characters.find(row => row.id === source.characterId) : undefined;
    const assetId = source?.kind === 'asset' ? source.assetId :
      actor?.mode === 'single-image' && source?.kind === 'character' ? actor.expressions.find(row => row.id === source.expressionId)?.assetId : undefined;
    const image = assetId ? candidate?.assets.find(row => row.id === assetId && row.kind === 'image') : undefined;
    return { kind, index, name: match.queryName, selectedName: match.selectedName, status: match.status, selected: ref,
      provisional, layerId: layer?.id ?? null,
      layout: layer ? { x: layer.x, y: layer.y, scaleX: layer.scaleX, scaleY: layer.scaleY,
        rotationDeg: layer.rotationDeg, flipX: layer.flipX, zIndex: layer.zIndex } : null,
      sourceSize: image?.kind === 'image' ? { width: image.width, height: image.height, basis: 'registered-image' } : null };
  }
  return { shotName: scene.shotName, included: scene.included, applicable: scene.applicable,
    ...(scene.templateId && { templateId: scene.templateId }), planHasIssues: plan.hasIssues,
    parseIssues: plan.parsed.sceneParseIssues.filter(row => row.blockIndex === undefined || row.blockIndex === blockIndex).map(({ code, message, blockIndex }) => ({ code, message, blockIndex })),
    durationMs: block.finalDurationMs,
    slots: [slot('background', 0, scene.background, scene.backgroundLayerId),
      ...scene.cast.map(row => slot('cast', row.index, row.match, row.layerId)),
      ...scene.props.map(row => slot('prop', row.index, row.match, row.layerId))],
    sceneIssues: scene.issues.map(row => ({ ...row })),
    dialogueIssues: block.dialogues.filter(row => row.issueCode !== null).map(row => ({ ordinal: row.ordinal, status: row.status, issueCode: row.issueCode })),
    performanceIssues: block.performances.filter(row => row.issueCode !== null).map(row => ({ action: row.action, status: row.status, issueCode: row.issueCode })),
    directorStyle: shot?.direction?.style.name ?? null,
    cameraKeys: shot?.camera?.keys.map(({ timeMs, zoom, centerX, centerY }) => ({ timeMs, zoom, centerX, centerY })) ?? [] };
}
