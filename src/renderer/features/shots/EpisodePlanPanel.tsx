import { useState } from 'react';
import type { EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { useEpisodePlan, type EpisodePlanReceipt } from '../../stores/episodePlanStore';

type Shot = EpisodePlanReceipt['shots'][number];
type Changes = NonNullable<EpisodePlanReceipt['updateRows']>;
type Project = EditorProjectSnapshot['project'];
const proposals: Record<string, string> = {
  'add-candidate': '拟新增', 'update-candidate': '拟更新', 'no-change': '镜头设置不变',
  retained: '保留原镜', skipped: '已跳过', unavailable: '待处理',
};
const roles: Record<string, string> = {
  cast: '演员', character: '演员', assembly: '装配', prop: '道具', background: '背景', asset: '素材',
  appearance: '造型', occurrence: '剪辑出场', dialogue: '对白', 'cast-position': '演员位置',
  'prop-position': '道具位置', 'shot-name': '镜头名', duration: '时长', stance: '站位', template: '模板',
};
const states: Record<string, string> = {
  missing: '缺失', ambiguous: '需选择', matched: '已匹配', unusable: '不可用', skipped: '已跳过',
  'target-conflict': '目标冲突', 'version-conflict': '版本冲突', restricted: '使用受限',
  'authorization-required': '待授权', unsupported: '暂不支持', resolved: '未确认采用',
};
const updates: Record<Changes[number]['status'], string> = {
  add: '拟新增', update: '拟更新', noop: '',
  conflict: '冲突', ambiguous: '需选择', 'remove-candidate': '待确认删除', remove: '拟删除', retained: '保留',
};

function mappingText(project: Project, label: string, match: NonNullable<Shot['mapping']>['background']) {
  const ref = match.selected;
  if (match.status === 'empty') return;
  const selected = ref && typeof ref === 'object' ? (
    'characterId' in ref ? project.characters.find(item => item.id === ref.characterId)?.name :
    'assetId' in ref ? project.assets.find(item => item.id === ref.assetId)?.name :
    'animationId' in ref ? project.animations.find(item => item.id === ref.animationId)?.name : undefined
  ) : undefined;
  const result = selected && selected !== match.requested ? `选用${selected}` : states[match.status];
  return [label, match.requested, result].filter(Boolean).join(' · ');
}

function UpdateNotes({ changes }: { changes: Changes }) {
  return changes.map(item => {
    const proposal = item.status === 'add' || item.status === 'update';
    const action = item.kind === 'shot' && proposal ? '' : updates[item.status];
    if (!action && !item.details?.length) return null;
    const kind = item.kind === 'dialogue' ? '对白' : item.kind === 'performance' ? '表演' : '';
    return <div key={item.key} className={proposal && !item.details?.length ? undefined : 'episode-plan-note'}>
      {[action + kind, item.label, ...(item.details ?? [])].filter(Boolean).join(' · ')}
    </div>;
  });
}

function ShotPlan({ row, project, showKey, changes }: { row: Shot; project: Project; showKey: boolean; changes: Changes }) {
  const { mapping } = row;
  const matches = mapping ? [
    mappingText(project, '背景', mapping.background),
    ...mapping.cast.map(match => mappingText(project, '演员', match)),
    ...mapping.props.map(match => mappingText(project, '道具', match)),
  ].filter(Boolean) : [];
  const notes = new Set([
    ...(row.missingOrConflicts ?? []).map(item => item.message),
    ...(row.dialogues ?? []).map(item => item.issue),
    ...(row.performances ?? []).map(item => item.issue),
    ...row.references.filter(ref => ref.binding !== 'candidate-bound').map(ref =>
      `${roles[ref.kind]} ${ref.key} · ${states[ref.status] ?? '待核对'}`),
    ...row.requirements.map(item => {
      const state = item.status === 'candidate-bound' ? '拟满足' : item.status === 'held' ? '暂缓'
        : item.status === 'conflict' ? '待核对' : '暂不支持';
      return `${item.required ? '必需' : '可选'}要求${state} · ${item.detail}`;
    }),
    ...(row.pendingDependencies?.length ? ['前置镜头待确认'] : []),
    ...row.sceneBindings.filter(item => item.binding !== 'candidate-bound').map(item =>
      `${roles[item.kind] ?? '布景'}未确认采用`),
    ...row.sceneBindings.filter(item => 'authorization' in item && item.authorization === 'restricted' &&
      item.binding !== 'candidate-bound').map(item => `${roles[item.kind]}使用受限`),
    ...row.materialAuthorization.filter(item => item.authorization !== 'allowed').map(item => {
      const omitted = 'omittedCount' in item && typeof item.omittedCount === 'number' ? item.omittedCount : 0;
      const label = item.role === 'nested-image' && omitted > 0
        ? `间接用图 ${1 + omitted} 张`
        : project.assets.find(asset => asset.id === item.assetId)?.name ?? '素材';
      return `${label} · ${item.authorization === 'restricted' ? '使用受限' : '授权未核实'}`;
    }),
  ]);
  return <li>
    <strong>{row.title || row.key}{showKey && row.title && `（${row.key}）`} · {proposals[row.proposed]}</strong>
    {mapping && !!matches.length && <div>{mapping.basis === 'scratch-proposal' && '布景提案 · '}{matches.join('，')}</div>}
    {!!row.dialogues?.length && <div>对白 {row.dialogues.length} 句 · {[...new Set(row.dialogues.map(item => item.speakerName))].join('、')}</div>}
    {!!row.performances?.length && <div>表演 {row.performances.length} 项</div>}
    <UpdateNotes changes={changes} />
    {[...notes].map(note => note && <div className="episode-plan-note" key={note}>{note}</div>)}
  </li>;
}

export function EpisodePlanPanel({ snapshot }: { snapshot: EditorProjectSnapshot }) {
  const plan = useEpisodePlan(snapshot);
  return plan && <PlanDetails plan={plan} project={snapshot.project} />;
}

function PlanDetails({ plan, project }: { plan: EpisodePlanReceipt; project: Project }) {
  const [open, setOpen] = useState(false);
  const changes = plan.updateRows ?? [];
  const { order, occurrenceMove: cut } = plan;
  const shotName = (key: string) => {
    const title = plan.shots.find(row => row.key === key)?.title;
    return title && !plan.shots.some(row => row.title === title && row.key !== key) ? title : key;
  };
  return <details className="episode-plan" aria-label="制作单计划" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>制作单计划 · {plan.impact.requestedShots} 镜 · {plan.complete ? '必需项齐全' : '待核对'}</summary>
    {open && <div className="episode-plan-body" role="region" aria-label="逐镜计划" tabIndex={0}>
      <div>{plan.source.key} · {plan.source.version} · {plan.operation === 'create' ? '新建' : '更新'} · {plan.productionMode === 'strict' ? '严格' : '草稿'}</div>
      <div>拟新增 {plan.impact.candidateNewShots} 镜 · 涉及原镜 {plan.impact.existingTargets} 个</div>
      {!!plan.impact.affectedOccurrences.length && project.editorialSequences?.map(sequence => {
        const affected = new Set(plan.impact.affectedOccurrences.filter(cut => cut.sequenceId === sequence.id)
          .map(cut => cut.occurrenceId));
        const positions = sequence.occurrences.flatMap((cut, index) => affected.has(cut.id) ? [index + 1] : []);
        return positions.length ? <div key={sequence.id}>{sequence.name} · 影响第 {positions.join('、')} 处</div> : null;
      })}
      {order?.status === 'move' && <div>原镜调序 · {order.keys.map(shotName).join('、')}</div>}
      {order?.status === 'conflict' && <div className="episode-plan-note">{order.message}</div>}
      {order?.status === 'unavailable' && <div className="episode-plan-note">原镜调序待核对</div>}
      {cut?.status === 'move' && <div>
        {project.editorialSequences?.find(sequence => sequence.id === cut.sequenceId)?.name ?? '剪辑'} · 第 {cut.fromIndex + 1} 处移到第 {cut.toIndex + 1} 处
      </div>}
      {cut?.status === 'conflict' && <div className="episode-plan-note">{cut.message}</div>}
      {plan.problems.map((problem, index) => <div className="episode-plan-note" key={index}>
        {problem.shotKey && `${problem.shotKey} · `}{problem.message}</div>)}
      {plan.previewBlockedReason && <div className="episode-plan-note">素材受限，未打开预览</div>}
      {!!plan.authorization.length && <div>授权待核实 · {plan.authorization.map(item => item.reference).join('、')}</div>}
      {!!plan.deliveryChecks.length && <div>交付未检查 · {plan.deliveryChecks.map(item => item.check).join('、')}</div>}
      <UpdateNotes changes={changes.filter(item => !item.shotId || !plan.shots.some(row => row.targetShotId === item.shotId))} />
      <ol>{plan.shots.map(row => <ShotPlan key={row.key} row={row} project={project}
        changes={changes.filter(item => item.shotId && item.shotId === row.targetShotId)}
        showKey={plan.shots.some(other => other !== row && other.title === row.title) ||
          plan.problems.some(problem => problem.shotKey === row.key)} />)}</ol>
    </div>}
  </details>;
}
