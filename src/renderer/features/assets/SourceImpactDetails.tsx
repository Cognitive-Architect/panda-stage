import type { traceImageDerivation } from '../../../domain/services/PartSourceEvidenceService';
import { gapPatchLabel } from '../../../domain/services/LocalGapPatchService';

type Trace = ReturnType<typeof traceImageDerivation>;
type Evidence = Trace['uses'][number]['evidence'];
const status = { visible: '可能入画', occlusion: '遮挡待核', hidden: '隐藏或画外', unchecked: '待查', alternate: '备用版', unused: '未出场' };
const version = (row: Trace['patches'][number]['donor']) =>
  (row.name ?? row.assetId) + ' · ' + row.pinned.slice(0, 12) + (row.status === 'matched' ? '' : row.status === 'changed' ? ' · 已换版' : ' · 待查');
const authors = { director: '导演', agent: '助手', assistant: '助手', workbench: '工作台' };

function Reasons({ evidence }: { evidence: Evidence }) {
  return <>
    {evidence.recipes.map(row => <details key={row.ownerId}>
      <summary>{row.name} · {authors[row.author]}{row.hand && ' · 后有改动'}</summary>
      <p>{row.reason ?? '修改理由未知'} · {row.version.slice(0, 12)}</p>
      {row.steps.map(step => <p key={step.id}>{step.id}{!step.enabled && ' · 已停用'}
        {step.piece && ' · ' + (step.piece.kind === 'patch' ? '补片' : '装配') + ' · ' + step.piece.layerId}
        {step.look?.colors.map(pair => ' · ' + pair.from + ' → ' + pair.to)}
        {step.look?.layerNames?.join('、')}
        {step.sourceVersion && ' · ' + step.sourceVersion.slice(0, 12)}</p>)}
    </details>)}
    {evidence.notes.map(note => <div key={note.id}>
      <p>{authors[note.source]} · {note.timeMs} ms · {note.text}{note.status !== 'current' && ' · 旧记录待核'}</p>
      {note.repairHistory?.map(attempt => <p key={attempt.id}>{attempt.solution} · {attempt.currentInputs ? '' : '旧版'}
        {(attempt.judgment?.outcome ?? attempt.outcome) === 'director-confirmed' ? '导演已确认' : '未确认'}
        {attempt.judgment?.comment && ' · ' + attempt.judgment.comment}</p>)}
    </div>)}
    <p>{evidence.approval?.status === 'approved' ? '镜头定稿版本相符' :
      evidence.approval ? '定稿待复核' : '定稿依据未知'}</p>
  </>;
}

export function SourceImpactDetails({ lineage }: { lineage: Trace }) {
  return <>
    {lineage.patches.map(({ patchId, name, donor, target, gap, evidence }) => <details key={patchId}>
      <summary>补片 · {name} · {gap.crop.width} × {gap.crop.height}</summary>
      <p>供图 · {version(donor)}</p>
      <p>{gapPatchLabel(gap)}</p>
      <p>目标 · {version(target)} · ({gap.crop.x}, {gap.crop.y})</p>
      {gap.interval && <p>{gap.interval.startMs}–{gap.interval.endMs} ms</p>}
      {gap.finish && <p>手修 · 柔边 {gap.finish.feather} · RGB {gap.finish.red}, {gap.finish.green}, {gap.finish.blue}
        {gap.finish.note && ' · ' + gap.finish.note}</p>}
      {gap.priorAssetId && <p>上版 · {gap.priorAssetId} · {gap.priorSha256?.slice(0, 12) ?? '未知'}</p>}
      <Reasons evidence={evidence} />
    </details>)}
    {!!lineage.uses.length && <details>
      <summary>受影响镜头（{lineage.uses.length} 处）</summary>
      {lineage.uses.map(row => <details key={[row.shotId, row.layerId, row.takeId].join('/')}>
        <summary>{status[row.status]} · {row.shotName} · {row.layerName}{row.takeName && ' · ' + row.takeName}</summary>
        <p>{row.via === 'character' ? '经角色' : row.via === 'animation' ? '经动画' : '直接引用'} · {row.version?.slice(0,12) ?? '版本未知'}
          {row.sampled && ' · 抽帧'}{row.costumes.length > 0 && ' · 服饰 ' + row.costumes.join('、')}</p>
        {row.actions.map(action => <p key={action.id + action.startMs}>{action.name} · {action.startMs}–{action.endMs} ms</p>)}
        {row.spans.map(span => <p key={span.from}>{status[span.state]} · 第 {span.from}{span.until > span.from + 1 && '–' + (span.until - 1)} 帧</p>)}
        <Reasons evidence={row.evidence} />
      </details>)}
    </details>}
  </>;
}
