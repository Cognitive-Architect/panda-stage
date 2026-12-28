import type { Project } from '../models';
import { genesisMaterialSelection } from './genesisMaterialSelection';
import { measureShotLayerWorldBounds } from '../layout/layerAlignDistribute';
import { compareCameraDrawingLayers } from '../shot-camera';
import type { GenesisScriptCompareResponse } from '../../shared/genesis-script-api';
import type { ScriptPerformancePlan } from './scriptPerformancePlanner';
import type { PlannedSceneBlock } from './scenePlanner';

type Side = Extract<GenesisScriptCompareResponse, { ok: true }>['a'];
type Slot = Side['slots'][number];
type Match = PlannedSceneBlock['background'] | PlannedSceneBlock['cast'][number]['match'] | PlannedSceneBlock['props'][number]['match'];

/** Exact retained planner metadata and one native world-bounds observation.
 * A full-stage fixed common camera allows real read-only previews; geometric
 * overlap is a suspicion, not proof of alpha-accurate occlusion. Never replans. */
export function compareGenesisPlanBlock(plan: ScriptPerformancePlan, base: Project, blockIndex: number): Side | undefined {
  const block = plan.blocks.find(row => row.scene.blockIndex === blockIndex);
  if (!block) return;
  const scene = block.scene;
  const candidate = plan.candidateProject;
  const shot = candidate?.shots.find(row => row.id === scene.createdShotId && plan.createdShotIds.includes(row.id));
  function slot(kind: Slot['kind'], index: number, match: Match, layerId: string | null): Slot {
    const layer = shot?.layers.find(row => row.id === layerId);
    const { intended: ref, evidence } = genesisMaterialSelection(plan, scene, candidate ?? base, { kind, index, match }, layer);
    const { selectedName, status, basis, actualName, actualAppearanceName, placed, unresolved, message } = evidence;
    const provisional = !!ref && ('assetId' in ref ? !base.assets.some(row => row.id === ref.assetId) :
      'characterId' in ref ? !base.characters.some(row => row.id === ref.characterId) :
      'animationId' in ref ? !base.animations.some(row => row.id === ref.animationId) : false);
    const source = layer?.source;
    const actor = source?.kind === 'character' ? candidate?.characters.find(row => row.id === source.characterId) : undefined;
    const assetId = source?.kind === 'asset' ? source.assetId :
      actor?.mode === 'single-image' && source?.kind === 'character' ? actor.expressions.find(row => row.id === source.expressionId)?.assetId : undefined;
    const image = assetId ? candidate?.assets.find(row => row.id === assetId && row.kind === 'image') : undefined;
    const usable = match.candidates.filter(row => row.usable);
    const alternatives: Slot['alternatives'] = match.queryName && unresolved ? {
      basis: 'registered-candidates', message, candidateCount: usable.length,
      candidates: usable.slice(0, 6).map(row => ({ name: row.name, ref: row.ref })),
      options: [
        { kind: 'borrow', basis: usable.length ? '已有工程登记候选，尚未证明外观或功能等价' : '工程未提供可直接选择的参考，需另核对合法来源',
          work: '选择可借用原件，核对授权、尺寸与入镜', risk: '可能不符合剧情身份、比例或握点；必须试摆复查' },
        { kind: 'adapt', basis: usable.length ? '已有可选择的工程素材可作为待改原件' : '尚无可改原件，先补来源',
          work: '另备改造候选，完成局部改造并重新试摆', risk: '画风、遮挡、动作和已有手调可能变化；不能直接改原件' },
        { kind: 'supply', basis: message || '剧本槽位尚未完成',
          work: '制作或获取缺件，登记来源并复查尺寸、布置及动作', risk: '未到件前该槽位未解决，补件工时与画面质量未知' },
      ],
    } : undefined;
    return { kind, index, name: match.queryName, selectedName, status, basis, selected: ref, actualName, actualAppearanceName, placed, unresolved, message,
      provisional, layerId: layer?.id ?? null, ...(alternatives && { alternatives }),
      layout: layer ? { x: layer.x, y: layer.y, scaleX: layer.scaleX, scaleY: layer.scaleY,
        rotationDeg: layer.rotationDeg, flipX: layer.flipX, zIndex: layer.zIndex } : null,
      sourceSize: image?.kind === 'image' ? { width: image.width, height: image.height, basis: 'registered-image' } : null };
  }
  let trial: Side['trial'];
  if (candidate && shot) {
    const ids = [...scene.cast, ...scene.props].flatMap(row => row.layerId ? [row.layerId] : []);
    const boundedIds = ids.slice(0, 64);
    const measurement = measureShotLayerWorldBounds(candidate, shot, 0, boundedIds);
    const rows = [...measurement.measurements.values()].filter(row => row.cameraSpace === 'world' && !(row.evaluated.effectiveDepth ?? 0));
    const overlaps: NonNullable<Side['trial']>['overlaps'] = [];
    let limitReached = false;
    for (let i = 0; i < rows.length; i++) for (let j = i + 1; j < rows.length; j++) {
      const left = rows[i]!, right = rows[j]!, a = left.worldBounds, b = right.worldBounds;
      if (Math.min(a.maxX, b.maxX) <= Math.max(a.minX, b.minX) || Math.min(a.maxY, b.maxY) <= Math.max(a.minY, b.minY)) continue;
      if (overlaps.length === 32) { limitReached = true; continue; }
      const [front, back] = compareCameraDrawingLayers(left.evaluated, right.evaluated) > 0 ? [left, right] : [right, left];
      overlaps.push({ foreground: front.name, behind: back.name });
    }
    trial = { shotId: shot.id, timeMs: 0, camera: { centerX: candidate.width / 2, centerY: candidate.height / 2, zoom: 1, rotationDeg: 0 },
      overlaps, geometryIncomplete: ids.length !== boundedIds.length || rows.length !== boundedIds.length || limitReached };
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
    directorStyle: shot?.direction?.style.name ?? null, ...(trial && { trial }),
    cameraKeys: shot?.camera?.keys.map(({ timeMs, zoom, centerX, centerY }) => ({ timeMs, zoom, centerX, centerY })) ?? [] };
}
