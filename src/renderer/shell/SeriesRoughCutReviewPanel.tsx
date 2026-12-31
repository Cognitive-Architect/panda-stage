import { useState } from 'react';
import type { SavedSeriesScene } from '../../shared/series-saved-scene';
import type { SeriesBatchAction, SeriesBatchReceipt, SeriesCutGap, SeriesCutReview } from '../../shared/series-production-api';

const blockedReason = {
  'dependency': '前置工作未核实或未完成',
  'missing-slot': '没有核实前置角色或道具',
};

const gapStatus: Record<SeriesCutGap['status'], string> = {
  missing: '缺项', 'silent-draft': '无声对白占位', substitute: '替代物', decision: '待决', unchecked: '未核对',
};

export function SeriesRoughCutReviewPanel({ batchId, episodes, busy, invoke, onOpen, onOpenScene, onContinue }: {
  batchId: string; episodes: SeriesBatchReceipt['episodes']; busy: boolean;
  invoke: (action: SeriesBatchAction) => Promise<SeriesBatchReceipt | undefined>;
  onOpen: (root: string, focus?: { projectId: string; shotId: string; layerId?: string }) => void;
  onOpenScene?: (scene: SavedSeriesScene) => void;
  onContinue: (episodeId: string, gap?: SeriesCutGap) => void;
}) {
  const [review, setReview] = useState<SeriesCutReview>();
  const [operationId, setOperationId] = useState('');
  const [episodeId, setEpisodeId] = useState('');
  const [deliveryJobId, setDeliveryJobId] = useState('');
  const [deliveryBatchId, setDeliveryBatchId] = useState('');
  const incompleteDeliveryInput = (!!deliveryJobId.trim() || !!deliveryBatchId.trim()) &&
    (!episodeId || !deliveryJobId.trim() || !deliveryBatchId.trim());
  const refresh = async (includeDelivery = true, sceneEpisodeId?: string) => {
    setReview(undefined);
    const result = await invoke({ kind: 'review-cuts', batchId, sceneEpisodeId,
      operations: operationId.trim() && episodeId ? [{ episodeId, operationId: operationId.trim() }] : undefined,
      deliveries: includeDelivery && episodeId && deliveryJobId.trim() && deliveryBatchId.trim()
        ? [{ episodeId, jobId: deliveryJobId.trim(), deliveryBatchId: deliveryBatchId.trim() }] : undefined });
    if (result?.batchId === batchId) setReview(result.review);
  };
  return <details>
    <summary>粗剪交接与待补项</summary>
    <button type="button" disabled={busy} onClick={() => void refresh(false)}>核对最新已保存粗剪</button>
    <details>
      <summary>核对已有的 Agent 续作</summary>
      <label>分集<select value={episodeId} onChange={event => setEpisodeId(event.target.value)}>
        <option value="">选择原分集</option>
        {episodes.map(row => <option key={row.episodeId} value={row.episodeId}>{row.name}</option>)}
      </select></label>
      <label>原制作操作编号<input value={operationId} onChange={event => setOperationId(event.target.value)} /></label>
      <p>知道原交付任务时，可只读核对已落盘成片。核对不会重新导出或结算额度。</p>
      <label>原交付批次编号<input value={deliveryBatchId} onChange={event => setDeliveryBatchId(event.target.value)} /></label>
      <label>原交付任务编号<input value={deliveryJobId} onChange={event => setDeliveryJobId(event.target.value)} /></label>
      <button type="button" disabled={busy || incompleteDeliveryInput} onClick={() => void refresh()}>核对原操作和交付</button>
    </details>
    {review && <>
      <p>本地分集没有外部服务调用，其他开销未核对。</p>
      <ul>{review.episodes.map(row => <li key={row.episodeId}>
        {row.name} · {row.cut ? '已保存可编辑粗剪，不是母版' : '未核对到粗剪'}
        {row.cut && <button type="button" onClick={() => onOpen(row.cut!.projectRoot)}>打开粗剪</button>}
        {row.cut && <button type="button" disabled={busy} onClick={() => void refresh(false, row.episodeId)}>逐场核对当前剪辑</button>}
        {row.sceneCoverage && <>
          <p>已保存{row.sceneCoverage.clock === 'saved-default-cut' ? '默认剪辑' : '当前剪辑'}的剧本场次与原生对白依据，未试听。定位只暂停在所核对的保存出镜开头，不补录、不采纳。{(row.sceneCoverage.omittedScenes + row.sceneCoverage.omittedOccurrences) > 0 &&
            `另有 ${row.sceneCoverage.omittedScenes} 个场次、${row.sceneCoverage.omittedOccurrences} 次已列场次的出镜未展示。`}</p>
          <ul>{row.sceneCoverage.scenes.map(scene => <li key={scene.shotId}>{scene.label} · {{
            'missing-shot': '原镜缺失', 'off-cut': '已保存但不在当前剪辑', 'on-cut': '在当前剪辑', 'gap-only': '当前剪辑只有预留空段',
          }[scene.status]}
          {!!scene.occurrences.length && <ul>{scene.occurrences.map(appearance => {
            const cut = row.cut, coverage = row.sceneCoverage;
            const target: SavedSeriesScene | undefined = cut && coverage?.sequenceId && coverage.savedModel &&
              appearance.occurrenceId && appearance.voice !== 'gap' && appearance.voice !== 'take-unavailable'
              ? { projectRoot: cut.projectRoot, projectId: cut.projectId, savedAt: cut.savedAt, savedModel: coverage.savedModel,
                episodeId: row.episodeId, sequenceId: coverage.sequenceId, shotId: scene.shotId,
                occurrenceId: appearance.occurrenceId, takeId: appearance.takeId, startMs: appearance.startMs,
                endMs: appearance.endMs, sourceInMs: appearance.sourceInMs, sourceOutMs: appearance.sourceOutMs } : undefined;
            return <li key={appearance.occurrenceId ?? appearance.startMs}>{appearance.startMs}–{appearance.endMs} ms · {{
              positioned: `${appearance.positionedLines} 句录音已落位`, pending: `${appearance.pendingLineIds.length + appearance.omittedPendingLines} 句待补或待核对`,
              'no-scripted-lines': '此出镜未排入剧本对白', 'take-unavailable': '指定演法不可用', gap: '剪辑预留空段',
            }[appearance.voice]}
              {target && onOpenScene && <button type="button" disabled={busy} onClick={() => onOpenScene(target)}>
                定位此出镜并暂停
              </button>}
            </li>;
          })}</ul>}
          </li>)}</ul>
        </>}
        {row.recovery === 'verify-first' && <p>上次保存待核对，不重复运行。</p>}
        {row.recovery === 'resume-local' && <p>还有未开始的本地分集，可用原批次恢复。</p>}
        {row.coverage === 'unverified' && <p>缺项未逐项核对。</p>}
        {!!row.omittedGaps && <p>本次另有 {row.omittedGaps} 项已发现但未展示。</p>}
        {!!row.historicalOmittedGaps && <p>旧清单另有 {row.historicalOmittedGaps} 项未记录位置，无法逐项核对。</p>}
        <ul>{row.gaps.map((gap, index) => <li key={[gap.kind, gap.block, gap.item, gap.dialogueId, index].join(':')}>
          {gapStatus[gap.status]} · {gap.label}{gap.detail ? ` · ${gap.detail}` : ''}
          {row.cut && gap.shotId && <button type="button" onClick={() => onOpen(row.cut!.projectRoot, {
            projectId: row.cut!.projectId, shotId: gap.shotId!, layerId: gap.layerId,
          })}>在镜头中查看</button>}
          {gap.kind === 'prop' && (gap.status === 'substitute' || gap.status === 'missing') &&
            <SeriesPropRepair batchId={batchId} episode={row} gap={gap} busy={busy} invoke={invoke} refresh={refresh} />}
          {gap.kind === 'voice' && (gap.status === 'missing' || gap.status === 'silent-draft') && gap.shotId && gap.dialogueId && <button type="button" disabled={busy}
            onClick={() => onContinue(row.episodeId, gap)}>回填本句</button>}
        </li>)}</ul>
      </li>)}</ul>
      {review.deliveries?.map(row => <section key={row.jobId}>
        <p>{episodes.find(episode => episode.episodeId === row.episodeId)?.name ?? row.episodeId} · 原交付 {row.jobId} · {{ 'not-started': '尚未开始', partial: '已报告部分进度',
          completed: '原文件已核对，无须重发', unknown: '待核对，不重发' }[row.state]}</p>
        <p>{{ 'not-linked': '没有核对到此分集所属的原交付记录', 'queue-unavailable': '本机队列暂无证据',
          'original-version-mismatch': '交付身份或版本不符', 'target-revised': '输出目标已重新指定，不冒充原交付',
          pending: '请查看原任务', 'progress-reported': '只报告原任务进度，未证明可从此帧续作',
          'no-terminal-proof': '原任务没有确切的终态凭证', 'file-changed-or-unavailable': '成片文件已变化或不可用',
          'no-media-proof': '原记录缺少成片证据', 'historical-version': '原成片仍在，但不是当前剪辑或暂时无法核对当前剪辑',
          'temporary-sample': '未决试映不是原正式交付',
          'original-verified': '已核对原输出文件及其绑定的当前保存版本' }[row.reason]}
          {row.frames && ` · ${row.frames.completed}/${row.frames.total} 帧`}</p>
      </section>)}
      {review.restart.map(row => {
        const cut = review.episodes.find(episode => episode.episodeId === row.episodeId)?.cut;
        return <section key={row.operationId}>
        <p>Agent 续作：{{ unverified: '来源未核对', unknown: '有不确定结果，不重发', interrupted: '有可安全续作单元',
          completed: '已核对完成', partial: '仅部分核对通过', cancelled: '已取消' }[row.status]}</p>
        {row.units.length > 0 && <p>已核对 {row.units.filter(unit => unit.state === 'verified').length}/{row.units.length} 项；其余按原任务记录处理。</p>}
        {row.units.length > 0 && <ul>{row.units.map(unit => <li key={unit.id}>{unit.id} · {{
          verified: '已核对', unknown: '待核对，不重发', pending: '未开始', failed: '失败', cancelled: '已取消',
        }[unit.state]}{unit.conflict === 'target-changed' ? ' · 目标已变化，需重新确认' :
          unit.conflict === 'baseline-unavailable' ? ' · 无法核实原目标，需重新确认' : ''}{unit.exportEvidence ? {
          'verified-file': ' · 原成片与保存版核实',
          'historical-file': ' · 原成片仍在，但当前版本不能认领',
          'file-unavailable': ' · 原成片已变化或不可读',
        }[unit.exportEvidence] : ''}
          {row.status !== 'cancelled' && unit.blockedBy ? ` · ${blockedReason[unit.blockedBy.kind]}（${unit.blockedBy.unitId}）` :
            row.conditional?.includes(unit.id) ? ' · 前置产物到位后可续作' : row.eligible.includes(unit.id) ? ' · 可续作' : ''}
          {unit.state !== 'verified' && cut && unit.shotIds?.filter((shotId, i, ids) =>
            ids.indexOf(shotId) === i && cut.shotIds.includes(shotId)).map((shotId, i) =>
            <button type="button" key={shotId} disabled={busy} onClick={() => onOpen(cut.projectRoot, {
              projectId: cut.projectId, shotId,
            })}>查看关联镜头{i + 1}</button>)}
        </li>)}</ul>}
      </section>;
      })}
    </>}
  </details>;
}

function SeriesPropRepair({ batchId, episode, gap, busy, invoke, refresh }: {
  batchId: string; episode: SeriesCutReview['episodes'][number]; gap: SeriesCutGap; busy: boolean;
  invoke: (action: SeriesBatchAction) => Promise<SeriesBatchReceipt | undefined>; refresh: () => Promise<void>;
}) {
  const [assetId, setAssetId] = useState('');
  const [preview, setPreview] = useState<SeriesBatchReceipt['propFill']>();
  const choices = episode.localProps?.filter(asset => asset.name.trim().normalize('NFKC').toLocaleLowerCase() ===
    gap.label.trim().normalize('NFKC').toLocaleLowerCase()) ?? [];
  if (!episode.cut || !gap.shotId || !gap.block || gap.item === undefined || !choices.length) return null;
  const value = { batchId, episodeId: episode.episodeId, expectedProjectUpdatedAt: episode.cut.savedAt,
    shotId: gap.shotId, block: gap.block, item: gap.item, assetId };
  return <>
    <label>原道具图片<select value={assetId} onChange={event => { setPreview(undefined); setAssetId(event.target.value); }}>
      <option value="">选择本地素材</option>
      {choices.map(asset => <option key={asset.id} value={asset.id}>{asset.name}</option>)}
    </select></label>
    <button type="button" disabled={busy || !assetId} onClick={() => {
      setPreview(undefined);
      void invoke({ kind: 'preview-prop', value }).then(result => setPreview(result?.propFill));
    }}>预览原镜头回填</button>
    {preview && <>
      <span>{preview.placement === 'retain-transform' ? '只替换图片，保留手调位置、缩放与动画。' : '只向原镜头添这一件道具。'}</span>
      <button type="button" disabled={busy || preview.assetId !== assetId} onClick={() => {
        void invoke({ kind: 'fill-prop', value: { ...value, preview: preview.preview } }).then(result => { if (result?.propFill) void refresh(); });
      }}>保存本次道具回填</button>
    </>}
  </>;
}
