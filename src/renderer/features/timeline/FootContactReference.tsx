import { useState } from 'react';
import { z } from 'zod';
import type { Shot } from '../../../domain';
import { MAX_REFERENCE_FOOT_ANCHORS, type ReferenceFootAnchor } from '../../../domain/models/footContactObservation';
import { AssetVideoReference } from '../assets/AssetVideoReference';
import { FootContactSchema } from '../../../domain/models/effectCue';
import { mergeLocalContactProposals } from '../../../domain/services/FootContactObservationService';
import { footContactPhaseLabel, setFootContactMarker } from '../../../domain/services/EffectCueService';
import { frameIndexForTimeMs, frameTimeMs, lastValidFrameTime } from '../../../domain/timeline/frame-grid';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';
import { useTimelineCommittedTime, timelineUiStore } from './timelineUiStore';

const resultSchema = z.object({
  proposals: z.array(FootContactSchema.omit({ layerId: true })),
  gaps: z.array(z.object({ firstFrame: z.number(), lastFrame: z.number(), reason: z.string() })),
  observation: z.enum(['ankles-observed', 'pose-unavailable']),
});
type Result = z.infer<typeof resultSchema>;
type Token = { projectId: string; instanceId: number; revision: number };
function currentToken(): Token | undefined {
  const snapshot = editorProjectStore.getEditingSnapshot();
  const instanceId = editorProjectStore.getProjectInstanceId();
  return snapshot && instanceId !== null ? { projectId: snapshot.project.id, instanceId, revision: snapshot.revision } : undefined;
}
const isCurrent = (token: Token, shotId: string) => {
  const actual = currentToken();
  return actual?.projectId === token.projectId && actual.instanceId === token.instanceId && actual.revision === token.revision
    && shotStore.getCurrentShotId() === shotId;
};

export function FootContactReference({ shot, layerId, suspended }: { shot: Shot; layerId: string; suspended: boolean }) {
  const playheadTimeMs = useTimelineCommittedTime();
  const videos = editorProjectStore.getEditingSnapshot()?.project.assets.filter(asset => asset.kind === 'video') ?? [];
  const [assetId, setAssetId] = useState('');
  const asset = videos.find(row => row.id === assetId) ?? videos[0];
  const [firstFrame, setFirstFrame] = useState(0);
  const [lastFrame, setLastFrame] = useState<number>();
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState('');
  const [proposalIndex, setProposalIndex] = useState(0);
  const [{ anchors, feedback }, setCorrections] = useState<{ anchors: ReferenceFootAnchor[]; feedback?: string }>({ anchors: [] });
  const [anchorSide, setAnchorSide] = useState<'left' | 'right'>('left');
  const [anchorPoint, setAnchorPoint] = useState<'ankle' | 'heel' | 'forefoot'>('ankle');
  const [analysis, setAnalysis] = useState<{ result: Result; token: Token; firstFrame: number; anchorFrame: number }>();
  if (!asset || suspended) return null;
  const frameCount = asset.videoTiming.presentationTicks.length;
  const last = lastFrame ?? Math.min(firstFrame + 143, frameCount - 1);
  const proposal = analysis?.result.proposals[proposalIndex] ?? analysis?.result.proposals[0];
  const analyze = async (local = false) => {
    const token = currentToken();
    if (!token || pending) return;
    const existing = local ? analysis : undefined;
    if (local && (!existing || !anchors.length || !isCurrent(existing.token, shot.id))) return;
    const anchorFrame = existing?.anchorFrame ?? frameIndexForTimeMs(playheadTimeMs);
    const begin = local ? Math.max(firstFrame, Math.min(...anchors.map(anchor => anchor.frame)) - 10) : firstFrame;
    const end = local ? Math.min(last, Math.max(...anchors.map(anchor => anchor.frame)) + 10) : last;
    setPending(true); setNotice(''); if (!existing) setAnalysis(undefined); setProposalIndex(0);
    try {
      const state = await window.pandaStage.desktopAutomation.rehearsal({ name: 'query', target: { kind: 'project' } });
      if (!state.ok) throw new Error(state.message);
      const session = z.object({ sessionId: z.uuid(), projectId: z.uuid(), instanceId: z.number().int() }).parse(state.data.session);
      if (session.projectId !== token.projectId || session.instanceId !== token.instanceId || !isCurrent(token, shot.id)) return;
      const result = await window.pandaStage.desktopAutomation.rehearsal({ name: 'effects.foot-contact.reference',
        session, expectedRevision: token.revision, shotId: shot.id, layerId, assetId: asset.id, firstFrame: begin, lastFrame: end, anchors: local ? anchors : undefined });
      if (!isCurrent(token, shot.id)) { setNotice('工程已变化，请重新分析。'); return; }
      if (!result.ok) throw new Error(result.message);
      const read = resultSchema.parse(result.data);
      if (!existing) setAnalysis({ result: read, token, firstFrame, anchorFrame });
      else {
        const accepted = (shot.timelineMarkers ?? []).flatMap(row => row.footContact?.layerId === layerId ? [row.footContact] : []);
        const proposals = mergeLocalContactProposals(existing.result.proposals, read.proposals, accepted,
          { firstFrame: begin, lastFrame: end });
        const gaps = existing.result.gaps.flatMap(gap => [
          ...(gap.firstFrame < begin ? [{ ...gap, lastFrame: Math.min(gap.lastFrame, begin - 1) }] : []),
          ...(gap.lastFrame > end ? [{ ...gap, firstFrame: Math.max(gap.firstFrame, end + 1) }] : []),
        ]);
        setAnalysis({ ...existing, result: { ...read, gaps: [...gaps, ...read.gaps].sort((a, b) => a.firstFrame - b.firstFrame),
          proposals } });
      }
    } catch (error) { setNotice(error instanceof Error ? error.message : '参考分析未完成。'); }
    finally { setPending(false); }
  };
  const apply = (proposal: Result['proposals'][number]) => {
    if (!analysis || !isCurrent(analysis.token, shot.id)) { setNotice('工程已变化，请重新分析。'); return; }
    const existing = shot.timelineMarkers?.find(row => row.footContact?.layerId === layerId
      && row.footContact.side === proposal.side && row.footContact.occurrence === proposal.occurrence
      && row.footContact.phase === proposal.phase);
    if (existing) { setNotice('该次标记已经存在，请直接编辑。'); return; }
    const frame = analysis.anchorFrame + frameIndexForTimeMs((proposal.source.frame - analysis.firstFrame) / proposal.source.fps * 1000);
    const maxFrame = frameIndexForTimeMs(lastValidFrameTime(shot.durationMs - 1));
    try {
      const edited = editorProjectStore.editProjectWithResult(project => {
        const { project: next, ...value } = setFootContactMarker(project, shot.id, { ...proposal, layerId, frame,
          range: { first: analysis.anchorFrame, last: maxFrame } });
        return { project: next, value };
      }, '采用一条参考落脚');
      timelineUiStore.seek(frameTimeMs(frame), shot.durationMs);
      const next = currentToken();
      setProposalIndex(0);
      if (next) setAnalysis({ ...analysis, token: next, result: { ...analysis.result,
        proposals: analysis.result.proposals.filter(row => row !== proposal) } });
      setNotice(edited.value.marker.name + '已标定，可从时间轴继续校正。');
    } catch (error) { setNotice(error instanceof Error ? error.message : '无法采用落脚提议。'); }
  };
  return <details aria-label="参考片落脚分析">
    <summary>从参考片找落脚</summary>
    <div className="timeline-selection-bar">
      <select aria-label="参考片" value={asset.id} disabled={pending} onChange={event => {
        setAssetId(event.target.value); setFirstFrame(0); setLastFrame(undefined); setAnalysis(undefined); setCorrections({ anchors: [] });
      }}>{videos.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select>
      <label>参考起帧 <input type="number" value={firstFrame} min={0} max={frameCount - 1} disabled={pending}
        onChange={e => { setFirstFrame(Number(e.currentTarget.value)); setAnalysis(undefined); setCorrections({ anchors: [] }); }} /></label>
      <label>末帧 <input type="number" value={last} min={firstFrame} max={Math.min(frameCount - 1, firstFrame + 143)} disabled={pending}
        onChange={e => { setLastFrame(e.currentTarget.value === '' ? undefined : Number(e.currentTarget.value)); setAnalysis(undefined); setCorrections({ anchors: [] }); }} /></label>
      <button type="button" className="timeline-selection-btn" onClick={() => void analyze()} disabled={pending}>对应当前帧分析</button>
      {pending && <span role="status">正在本地分析…</span>}
      {notice && <span role="status">{notice}</span>}
      {analysis?.result.observation === 'pose-unavailable' && <span role="status">未认出踝点，可手动标定。</span>}
      {!!analysis?.result.gaps.length && <details>
        <summary>查看不确定范围（{analysis.result.gaps.length}）</summary>
        {analysis.result.gaps.map(({ firstFrame: first, lastFrame: end, reason }, i) => <div key={i}>
          F{first}{end !== first ? `–F${end}` : ''} {reason === 'background' ? '背景不确定' : reason === 'occluded' ? '脚不可见' : '连续性中断'}
        </div>)}
      </details>}
      {analysis?.result.observation === 'ankles-observed' && !proposal && <span role="status">没有可靠的未采用提议。</span>}
      {proposal && <><select aria-label="落脚提议" value={proposalIndex} onChange={event => setProposalIndex(Number(event.target.value))}>
        {analysis?.result.proposals.map((item, i) => <option key={`${item.side}:${item.occurrence}:${item.phase}`} value={i}>
          F{item.source.frame} {item.side === 'left' ? '左' : '右'}脚{item.occurrence}·{footContactPhaseLabel[item.phase]}（{item.origin === 'observed' ? '观察' : '推测'}）
        </option>)}
      </select><button type="button" className="timeline-selection-btn" onClick={() => apply(proposal)}>采用提议</button></>}

    </div>
    {!!analysis && <details><summary>在原帧补校正点</summary>
      <label>校正脚 <select value={anchorSide} disabled={pending}
        onChange={event => setAnchorSide(event.target.value === 'right' ? 'right' : 'left')}>
        <option value="left">左脚</option><option value="right">右脚</option>
      </select></label>
      <label>点位 <select value={anchorPoint} disabled={pending}
        onChange={event => setAnchorPoint(event.target.value === 'heel' ? 'heel' : event.target.value === 'forefoot' ? 'forefoot' : 'ankle')}>
        <option value="ankle">脚踝</option><option value="heel">鞋跟</option><option value="forefoot">前掌</option>
      </select></label>
      <AssetVideoReference key={`${asset.id}:${firstFrame}:${last}`} asset={asset}
        projectRoot={editorProjectStore.getEditingSnapshot()!.projectRoot} range={[firstFrame, last]}
        onPickPoint={pending ? undefined : (frame, point) => {
          setCorrections(({ anchors: current }) => {
            const old = current.find(row => row.frame === frame && row.side === anchorSide);
            if (!old && current.length >= MAX_REFERENCE_FOOT_ANCHORS) {
              return { anchors: current, feedback: `校正点已满（${MAX_REFERENCE_FOOT_ANCHORS} 个）。请在下方移除一个旧点，或补充已有帧的同侧鞋点。` };
            }
            const updated = { frame, side: anchorSide, points: { ...old?.points, [anchorPoint]: point } };
            return {
              anchors: old ? current.map(row => row === old ? updated : row) : [...current, updated],
              feedback: `已标记参考 F${frame}，可补分析附近画格。`,
            };
          });
        }} />
      {feedback && <span role="status">{feedback}</span>}
      {anchors.length > 0 && <details>
        <summary>管理校正点（{anchors.length}）</summary>
        {anchors.map(anchor => {
          const label = `F${anchor.frame} ${anchor.side === 'left' ? '左脚' : '右脚'}`;
          return <div key={anchor.frame + ':' + anchor.side} className="timeline-selection-bar">
            <span>{label}</span>
            <button type="button" className="timeline-selection-btn" aria-label={`移除校正点 ${label}`} disabled={pending}
              onClick={() => setCorrections(({ anchors: current }) => ({
                anchors: current.filter(row => row.frame !== anchor.frame || row.side !== anchor.side),
                feedback: `已移除 ${label} 校正点。`,
              }))}>移除</button>
          </div>;
        })}
      </details>}
      <button type="button" className="timeline-selection-btn" onClick={() => void analyze(true)} disabled={pending || !anchors.length}>
        补分析标记附近
      </button>
    </details>}
  </details>;
}
