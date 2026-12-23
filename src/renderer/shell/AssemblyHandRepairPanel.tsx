import { useEffect, useState } from 'react';
import type { z } from 'zod';
import type { Project } from '../../domain/models/project';
import { resolveCharacterPartAttachmentAtTime } from '../../domain/character-part-instance';
import { readImageSourceEvidence } from '../../domain/services/PartSourceEvidenceService';
import type { planAssemblyHandRepair } from '../../domain/services/AssemblyHandRepairService';
import { DesktopRehearsalOperationSchema, type DesktopRehearsalSchema } from '../../shared/desktop-automation-api';
import type { WorkbenchPerformanceScope } from '../../shared/desktop-automation-series-api';
import type { AssemblyRecord } from '../../shared/series-assembly-api';
import { editorProjectStore } from '../stores/EditorProjectStore';
import { selectionStore } from '../stores/selectionStore';
import { shotStore } from '../stores/shotStore';
import { timelineUiStore } from '../features/timeline/timelineUiStore';
import { Button } from '../ui';

type Rehearsal = z.infer<typeof DesktopRehearsalSchema>;
type Review = Omit<ReturnType<typeof planAssemblyHandRepair>, 'project' | 'source' | 'target'>;
type Draft = { digest: string; review: Review; session: Rehearsal['session']; setId: string; candidateId: string };
export function AssemblyHandRepairPanel({ project, editor, seriesId, episodeId, record, disabled }: {
  project: Project; editor: WorkbenchPerformanceScope; seriesId: string; episodeId: string; record: AssemblyRecord; disabled: boolean;
}) {
  const [replacement, setReplacement] = useState('');
  const [draft, setDraft] = useState<Draft>();
  const [previewed, setPreviewed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const selection = record.selection;
  const shot = project.shots.find(row => row.id === selection.shotId);
  const partId = selection.calibration?.partId;
  const key = shot && partId && resolveCharacterPartAttachmentAtTime(shot.timelineEvents, selection.actorLayerId, partId, selection.contactMs);
  const oldId = key && key.attachment.kind === 'source' && key.attachment.visual.source.kind === 'image' ? key.attachment.visual.source.assetId : undefined;
  const old = project.assets.find(row => row.id === oldId && row.kind === 'image');
  const options = old?.kind === 'image' ? project.assets.filter(row => row.kind === 'image' && row.id !== old.id &&
    row.sha256 && row.sha256 !== old.sha256 && row.width === old.width && row.height === old.height &&
    readImageSourceEvidence(project, row.id, 'project-use').status === 'allowed') : [];
  const live = () => editorProjectStore.getProjectInstanceId() === editor.openInstanceId &&
    editorProjectStore.getSnapshot()?.project === project && editorProjectStore.getSnapshot()?.revision === editor.revision;
  useEffect(() => () => {
    if (draft) void window.pandaStage.desktopAutomation.rehearsal({ name: 'rehearsal', session: draft.session,
      action: { kind: 'release', setId: draft.setId } }).catch(() => undefined);
  }, [draft]);
  if (record.episodeId !== episodeId || record.status === 'withdrawn' ||
    selection.standIn !== 'borrow-hand' && selection.standIn !== 'repair-part' || selection.calibration?.kind !== 'grip') return null;
  async function perform(kind: 'prepare' | 'preview' | 'confirm') {
    if (busy || disabled || !live() || !key || !replacement) return;
    setBusy(true); setError('');
    try {
      const prepare = async (expectedDigest?: string) => {
        const response = await window.pandaStage.project.seriesPerformance({ editor, command: {
          name: 'series.continuity', action: 'prepare-assembly-hand-repair', seriesId, episodeId, recordId: record.id,
          attachmentEventId: key.id, replacementAssetId: replacement, expectedRevision: editor.revision, expectedDigest,
        } });
        if (!response.ok) throw Error(response.message);
        if (!live()) throw Error('工程已变化，请重新核对场记。');
        return response.data;
      };
      if (kind === 'prepare') {
        const proof = await prepare();
        const query = await window.pandaStage.desktopAutomation.rehearsal({ name: 'query', target: { kind: 'project' } });
        if (!query.ok) throw Error(query.message);
        const session = query.data.session as Rehearsal['session'];
        if (!live() || session.projectId !== editor.projectId || session.instanceId !== editor.openInstanceId)
          throw Error('原场记工程已经切换。');
        const candidate = await window.pandaStage.desktopAutomation.rehearsal({ name: 'rehearsal', session, action: {
          kind: 'start', goal: '场记回填正式手势', expectedRevision: editor.revision, shotIds: [selection.shotId],
          variants: [{ label: '正式手势', operations: [DesktopRehearsalOperationSchema.parse(proof.operation)] }],
        } });
        if (!candidate.ok) throw Error(candidate.message);
        const result = (candidate.data.candidates as { id: string; changed: number }[] | undefined)?.find(row => row.changed > 0);
        if (!result?.changed || !live()) throw Error('未取得可核对的独立手势候选。');
        setDraft({ digest: String(proof.digest), review: proof.review as Review, session, setId: String(candidate.data.setId), candidateId: result.id });
        setPreviewed(false);
      } else if (draft) {
        if (kind === 'preview') {
          const result = await window.pandaStage.desktopAutomation.rehearsal({ name: 'rehearsal', session: draft.session,
            action: { kind: 'preview', setId: draft.setId, candidateId: draft.candidateId, shotId: selection.shotId } });
          if (!result.ok || result.data.status !== 'previewed') throw Error(result.ok ? '候选尚未预览。' : result.message);
          if (live()) setPreviewed(true);
        } else {
          if (!previewed) throw Error('请先试看正式手势。');
          await prepare(draft.digest);
          const result = await window.pandaStage.desktopAutomation.rehearsal({ name: 'rehearsal', session: draft.session,
            action: { kind: 'confirm', setId: draft.setId, candidateId: draft.candidateId, expectedRevision: editor.revision } });
          if (!result.ok || result.data.status !== 'confirmed') throw Error(result.ok ? '采纳冲突，已保留旧戏。' : result.message);
          setDraft(undefined);
        }
      }
    } catch (cause) { setError(cause instanceof Error ? cause.message : '无法核对正式手势。'); }
    finally { setBusy(false); }
  }
  return <details><summary>从此场记回填正式手势</summary>
    {error && <p role="alert">{error}</p>}
    {!key || old?.kind !== 'image' ? <p>原换件位置或图片来源不可用；请回到原镜头选择新的合法来源。</p> : <>
      <Button variant="secondary" disabled={!shot || !live()} onClick={() => {
        if (!live() || !shot) return;
        shotStore.select(shot.id); selectionStore.select(selection.actorLayerId);
        timelineUiStore.seek(selection.contactMs, shot.durationMs);
      }}>定位原手势接触帧</Button>
      <label>正式手势<select value={replacement} disabled={busy} onChange={event => { setReplacement(event.target.value); setDraft(undefined); setPreviewed(false); }}>
        <option value="">选择同注册尺寸的获准本地画稿</option>
        {options.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
      </select></label>
      <Button disabled={disabled || busy || !replacement} variant="secondary" onClick={() => void perform('prepare')}>核对正式手势候选</Button>
      {draft && <><p>{draft.review.handAssetName} · {draft.review.sampledFrames} 个原生帧道具位置、深度与挂接保持不变</p>
        <ul>{draft.review.samples.map(sample => <li key={sample.timeMs}>{sample.timeMs} ms · {
          sample.state === 'held-by-selected-hand' ? '挂接到此手' : sample.state === 'actor-parent' ? '由演员承接（未核实实际握持）' : sample.state === 'other-parent' ? '由其他父级承接' : '已脱离父级（不等于落地）'}</li>)}</ul>
        <p>{draft.review.pending.join('；')}</p>
        <Button variant="secondary" disabled={disabled || busy} onClick={() => void perform('preview')}>试看正式手势</Button>
        <Button disabled={disabled || busy || !previewed} onClick={() => void perform('confirm')}>采纳本处换件（可撤销）</Button>
      </>}
    </>}
  </details>;
}
