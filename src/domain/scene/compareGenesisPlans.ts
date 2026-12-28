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
function buildGenesisPlanBlock(plan: ScriptPerformancePlan, base: Project, blockIndex: number) {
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
    // A retained layer may need a different selection, but it is not a missing part.
    const alternatives: Slot['alternatives'] = match.queryName && unresolved && !layer ? {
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
  const geometry = new Map<string, { overlap: string[]; width: number; height: number }>();
  let trial: Side['trial'];
  if (candidate && shot) {
    const ids = [...scene.cast, ...scene.props].flatMap(row => row.layerId ? [row.layerId] : []);
    const boundedIds = ids.slice(0, 64);
    const measurement = measureShotLayerWorldBounds(candidate, shot, 0, boundedIds);
    const rows = [...measurement.measurements.values()].filter(row => row.cameraSpace === 'world' && !(row.evaluated.effectiveDepth ?? 0));
    for (const row of rows) geometry.set(row.layerId, { overlap: [],
      width: row.worldBounds.maxX - row.worldBounds.minX, height: row.worldBounds.maxY - row.worldBounds.minY });
    const overlaps: NonNullable<Side['trial']>['overlaps'] = [];
    let limitReached = false;
    for (let i = 0; i < rows.length; i++) for (let j = i + 1; j < rows.length; j++) {
      const left = rows[i]!, right = rows[j]!, a = left.worldBounds, b = right.worldBounds;
      if (Math.min(a.maxX, b.maxX) <= Math.max(a.minX, b.minX) || Math.min(a.maxY, b.maxY) <= Math.max(a.minY, b.minY)) continue;
      if (overlaps.length === 32) { limitReached = true; continue; }
      const [front, back] = compareCameraDrawingLayers(left.evaluated, right.evaluated) > 0 ? [left, right] : [right, left];
      overlaps.push({ foreground: front.name, behind: back.name });
      geometry.get(left.layerId)?.overlap.push(right.name);
      geometry.get(right.layerId)?.overlap.push(left.name);
    }
    trial = { shotId: shot.id, timeMs: 0, camera: { centerX: candidate.width / 2, centerY: candidate.height / 2, zoom: 1, rotationDeg: 0 },
      overlaps, geometryIncomplete: ids.length !== boundedIds.length || rows.length !== boundedIds.length || limitReached };
  }
  const side: Side = { shotName: scene.shotName, included: scene.included, applicable: scene.applicable,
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
  // Scope every action to its exact declared or inherited prop slot. In a
  // template, draft-relative indices address the trailing declared slots.
  const declared = plan.parsed.sceneBlocks.find(row => row.index === blockIndex)?.props.length ?? 0;
  const declaredStart = scene.props.length - declared;
  const propFacts = new Map(scene.props.map((item, ordinal) => {
    const layer = shot?.layers.find(row => row.id === item.layerId);
    return [item.index, { declaredIndex: declaredStart >= 0 && ordinal >= declaredStart ? ordinal - declaredStart : undefined,
      point: item.explicitPosition, gripMarks: layer?.contactMarks?.filter(row => row.kind === 'grip').length ?? 0,
      geometry: layer && geometry.get(layer.id), geometryIncomplete: trial?.geometryIncomplete ?? true, actions: new Set<string>() }] as const;
  }));
  for (const row of plan.parsed.performances) {
    if (row.blockIndex !== blockIndex || row.parseIssue) continue;
    for (const target of [row.targetSlot, row.positionReference, ...Object.values(row.ensembleSlots ?? {})]) {
      if (target?.kind !== 'prop') continue;
      const index = target.draftRelative
        ? target.index < declared && declaredStart >= 0
          ? scene.props[declaredStart + target.index]?.index : undefined
        : target.index;
      if (index !== undefined) propFacts.get(index)?.actions.add(row.actionLabel);
    }
  }
  return { side, propFacts };
}

type ComparisonBlock = NonNullable<ReturnType<typeof buildGenesisPlanBlock>>;

/** Only an actual retained, placed counterpart is a trial donor. Neither
 * candidate count nor a proposed-but-failed replacement proves suitability. */
function comparePropWork(current: ComparisonBlock, other: ComparisonBlock) {
  for (const slot of current.side.slots) {
    if (slot.kind !== 'prop' || !slot.alternatives) continue;
    const facts = current.propFacts.get(slot.index);
    const peer = other.side.slots.find(row => row.kind === 'prop' && row.name === slot.name &&
      (facts?.declaredIndex !== undefined
        ? other.propFacts.get(row.index)?.declaredIndex === facts.declaredIndex
        : current.side.templateId === other.side.templateId && row.index === slot.index &&
          other.propFacts.get(row.index)?.declaredIndex === undefined));
    const donor = peer?.placed && peer.actualName ? peer : undefined;
    const donorFacts = donor && other.propFacts.get(donor.index);
    const position = facts?.point ? '目标位置 ' + facts.point.x + ', ' + facts.point.y :
      '目标位置尚未明确，需试摆确定';
    const actions = facts?.actions.size ? '重核本镜明确引用的动作：' + [...facts.actions].join('、') :
      '尚无本槽明确动作绑定，握持需求与连续性仍待核对';
    const size = donor?.sourceSize ? '原图 ' + donor.sourceSize.width + '×' + donor.sourceSize.height :
      '候选原图尺寸未知';
    const placedSize = donorFacts?.geometry ? '，另一方案开场轮廓约 ' +
      Number(donorFacts.geometry.width.toFixed(1)) + '×' + Number(donorFacts.geometry.height.toFixed(1)) : '';
    const fit = donor ? size + placedSize + '，目标「' + slot.name + '」尺寸未登记，需比较比例并按需缩放' :
      '目标「' + slot.name + '」尺寸与可借原件尺寸均待核对，先确定比例';
    const donorPlacement = donor?.layout ? '另一方案位置 ' + donor.layout.x + ', ' + donor.layout.y +
      '，' + (donor.layout.flipX ? '已翻转' : '未翻转') + '；' : '';
    const grip = donorFacts ? '本次候选登记握点 ' + donorFacts.gripMarks + ' 个，' +
      (donorFacts.gripMarks ? '需验证握持对应关系并按需重调' : '若剧情需握持，须补握点并对准手部') :
      '握点未核对，按实际持握需求登记并对准手部';
    const overlap = donorFacts?.geometry?.overlap.length
      ? '另一方案开场与 ' + donorFacts.geometry.overlap.join('、') + ' 轮廓相交，须核对遮挡' +
        (donorFacts.geometryIncomplete ? '（部分开场几何未核对）' : '')
      : donorFacts?.geometry && !donorFacts.geometryIncomplete
        ? '另一方案已核对的开场轮廓未相交，后续动作遮挡仍未知'
        : '缺少完整开场几何，遮挡未知，须试摆核对';
    const basis = donor ? '另一方案实际布置「' + donor.actualName + '」' +
      (donor.provisional ? '（仅临时候选，原件可用性未证）' : '（候选原件仍须核对）') :
      slot.alternatives.candidateCount ? '有工程登记候选，但尚无已布置的替代原件' : '未找到可借用的原件';
    slot.alternatives.options = [
      { kind: 'borrow', basis, work: fit + '；' + donorPlacement + position + '；' + grip + '；' + actions,
        risk: overlap + '；借用不同道具是否保持「' + slot.name + '」剧情用途未知，不能认定等价' },
      { kind: 'adapt', basis, work: (donor ? '以「' + donor.actualName + '」的独立副本改外形，不改原件' : '先选择可合法改造的原件并建立独立副本') +
        '；' + fit + '；' + grip + '；按实际遮挡修正前后层级并复查' + position + '；' + actions,
        risk: overlap + '；外形、画风及手部接触可能改变，改造工作量未知' },
      { kind: 'supply', basis: '本镜仍缺「' + slot.name + '」，' + (facts?.point ? '已有指定落点' : '尺寸、落点尚待核对'),
        work: '制作或合法获取新件并登记尺寸与来源；' + position + '；按真实持握需求制作握点、安排前后层级；' + actions,
        risk: '新件比例、遮挡、触碰和画风尚未试摆，实际工作量及工时未知' },
    ];
  }
}

export function compareGenesisPlans(first: ScriptPerformancePlan, second: ScriptPerformancePlan, base: Project, blockIndex: number) {
  const a = buildGenesisPlanBlock(first, base, blockIndex), b = buildGenesisPlanBlock(second, base, blockIndex);
  if (!a || !b) return;
  comparePropWork(a, b);
  comparePropWork(b, a);
  return { a: a.side, b: b.side };
}
