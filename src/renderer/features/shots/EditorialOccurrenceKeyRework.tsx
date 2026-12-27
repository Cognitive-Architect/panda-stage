import { OccurrenceSelectionReworkControls } from './OccurrenceSelectionReworkControls';
import { inspectOccurrenceKeyNeighborhood, type OccurrenceKeyComparison, type OccurrenceKeyNeighborhood, type OccurrenceReworkItemReceipt } from '../../../domain/services/ShotTakeComposeService';
import type { OcclusionPictureReference } from '../../../domain/models/reviewMark';
import { selectionStore } from '../../stores/selectionStore';
import { dialogueSelectionStore } from '../../stores/dialogueSelectionStore';
import { audioClipSelectionStore } from '../../stores/audioClipSelectionStore';
import { shotStore } from '../../stores/shotStore';
import { timelineUiStore } from '../timeline/timelineUiStore';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { z } from 'zod';
import type { RehearsalDraftSchema } from '../../../shared/desktop-automation-rehearsal-api';
import type { DesktopAutomationRendererRequest } from '../../../shared/desktop-automation-api';
import { locateRetainedReviewPicture, verifyVisibleHandMark } from '../../../domain/services/ReviewMarkService';
import { inspectGripSlip } from '../../../domain/services/GripSlipCheckService';
import { frameIndexForTimeMs, frameTimeMs } from '../../../domain/timeline/frame-grid';
import { editorialClock, editorialView } from '../../../domain/selectors/editorialClock';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';

type Command = Extract<DesktopAutomationRendererRequest['command'], { name: 'rehearsal' }>;
type Scope = { session: Command['session']; setId: string };
type ReturnReview = Extract<Command['action'], { kind: 'retain' }>['returnReview'];
type Input = Extract<Command['action'], { kind: 'occurrence-key-start' }>['input'];
type Props = { snapshot: EditorProjectSnapshot; sequenceId: string; occurrenceId: string; reviewPicture?: OcclusionPictureReference; reviewRevision?: number };

function takeLabel({ takeId, takeName }: { takeId?: string; takeName?: string }) {
  if (takeId && (takeName === '局部返工 ' + takeId || takeName === '选段返工 ' + takeId))
    return takeName.split(' ')[0];
  return takeName ?? '原镜';
}

function formatOccurrenceScope(input: Input, mode: 'recovery' | 'summary' | 'badge') {
  if (input.property === 'selection') {
    return mode === 'summary' ? `${input.items.length} 项独立选择`
      : mode === 'recovery' ? `${input.items.length} 项选段` : `${input.keyTimeMs}ms`;
  }
  if (input.targetTimeMs !== undefined) {
    return mode === 'summary'
      ? `${input.keyTimeMs}ms → ${input.targetTimeMs}ms（横移 ${input.value}）`
      : `${input.keyTimeMs}ms → ${input.targetTimeMs}ms`;
  }
  return mode === 'summary' ? `${input.keyTimeMs}ms 横移至 ${input.value}`
    : mode === 'recovery' ? `${input.keyTimeMs}ms → ${input.value}` : `${input.keyTimeMs}ms`;
}

function KeyNeighborhood({ keys, outputWindow }: Pick<OccurrenceKeyNeighborhood, 'keys' | 'outputWindow'>) {
  const labels = ['前一源键', '所选源键', '后一源键'];
  return <><ul aria-label="实际相邻源键">{keys.map((key, index) => <li key={key.sourceTimeMs}>
    {labels[index]}：{key.sourceTimeMs}ms（{key.value}） · {key.output ?
      `作品 F${key.output.frame} · ${key.output.timeMs}ms${key.output.sourceTimeMs === key.sourceTimeMs ? '' : `（实际取样源 ${key.output.sourceTimeMs}ms）`}` : '无可核对的独立输出画格'}
  </li>)}</ul>
    <p>授权影响窗口：{outputWindow ? `作品 F${outputWindow.startFrame}–${outputWindow.endFrame - 1}（含）` : '无可核对的独立输出画格'}</p>
  </>;
}

function NeighborFrameSelect({ comparison, frame, onChange, disabled }: { comparison: OccurrenceKeyComparison;
  frame: number | undefined; onChange: (frame: number | undefined) => void; disabled: boolean }) {
  return <label>比较画格<select aria-label="比较画格" disabled={disabled} value={frame ?? comparison.frames[1]?.sample?.frame ?? ''} onChange={event =>
    onChange(event.target.value === '' ? undefined : Number(event.target.value))}>
    {comparison.frames.map(row => <option key={row.offset} disabled={!row.sample} value={row.sample?.frame ?? ''}>
      {row.offset < 0 ? '前邻帧' : row.offset > 0 ? '后邻帧' : '所选画格'} · {row.sample ?
        `F${row.sample.frame} · 源 ${row.sample.sourceTimeMs}ms` : '未知／不可核对'}
    </option>)}
  </select></label>;
}

export function EditorialOccurrenceKeyRework(props: Props) {
  return <ScopedOccurrenceKeyRework key={JSON.stringify([editorProjectStore.getProjectInstanceId(),
    props.snapshot.project.id, props.sequenceId, props.occurrenceId])} {...props} />;
}

function ScopedOccurrenceKeyRework({ snapshot, sequenceId, occurrenceId, reviewPicture, reviewRevision }: Props) {
  const span = editorialClock(editorialView(snapshot.project, sequenceId)).spans.find(row => row.occurrence?.id === occurrenceId);
  const options = span ? span.shot.layers.flatMap(layer => {
    if (layer.locked || layer.source.kind !== 'asset') return [];
    const track = layer.shotMotion?.tracks.find(track => track.target.kind === 'layer' &&
      track.target.layerId === layer.id && track.property === 'transform.offsetX');
    return track?.keys.flatMap((key, index) => {
      const before = track.keys[index - 1], after = track.keys[index + 1];
      if (!before || !after || key.dialogueAnchorId || before.timeMs < span.sourceInMs || after.timeMs >= span.sourceOutMs) return [];
      return [{ id: layer.id + ':' + key.timeMs, layer, key, startMs: before.timeMs, endMs: after.timeMs + 1 }];
    }) ?? [];
  }) : [];
  const [selectionMode, setSelectionMode] = useState(false);
  const [itemReceipts, setItemReceipts] = useState<OccurrenceReworkItemReceipt[]>([]);
  const [gripMode, setGripMode] = useState(false);
  const [grip, setGrip] = useState({ baseline: '', hand: '', handX: '', handY: '', propX: '', propY: '', start: '', release: '' });
  const [visibleHandMarkId, setVisibleHandMarkId] = useState('');
  const [gripProof, setGripProof] = useState<Input['gripProof']>();
  const updateGrip = (key: keyof typeof grip, value: string) => {
    setGrip(previous => ({ ...previous, [key]: value })); setGripProof(undefined);
  };
  const set = snapshot.project.shotTakes?.find(row => row.shotId === span?.shot.id);
  const pinnedTake = span?.occurrence?.takeId ?? set?.activeId;
  const [selected, setSelected] = useState('');
  const [value, setValue] = useState('');
  const [chosenRevision, setChosenRevision] = useState<number>();
  const [protectionChoice, setProtectionChoice] = useState('');
  const [protectStart, setProtectStart] = useState('');
  const [protectEnd, setProtectEnd] = useState('');
  const [liveScope, setLiveScope] = useState<Input>();
  const [unsettled, setUnsettled] = useState(false);
  const [found, setFound] = useState<Array<{ scope: Input; owner: Scope }>>([]);
  const [scope, setScope] = useState<Scope>();
  const [review, setReview] = useState<{ candidateTakeId: string; revision: number; viewed: boolean; reason?: string; retryReturn?: boolean; neighborhood?: OccurrenceKeyComparison }>();
  const [comparisonFrame, setComparisonFrame] = useState<number>();
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState('');
  const [acceptedFact, setAcceptedFact] = useState<{ takeId: string; retained: boolean }>();
  const showAccepted = (data: Record<string, unknown>) => {
    if (typeof data.takeId !== 'string') throw Error('原采纳编号未核对。');
    setAcceptedFact({ takeId: data.takeId, retained: data.archiveStatus === 'retained' });
  };
  type Archive = NonNullable<z.infer<typeof RehearsalDraftSchema>['occurrenceKeyArchive']>;
  const [archives, setArchives] = useState<Array<{ id: string; archive: Archive }>>([]);
  const [archivePage, setArchivePage] = useState<{ offset: number; total: number }>();
  const archivesRef = useRef<HTMLDetailsElement>(null);
  const [archiveDetails, setArchiveDetails] = useState<{ draftId: string; revision: number; text: string; canRetime: boolean }>();
  const [archivePlayback, setArchivePlayback] = useState<{ draftId: string; revision: number; neighborhood?: OccurrenceKeyComparison }>();
  const [archiveFrame, setArchiveFrame] = useState<number>();
  const owner = useRef<Scope | undefined>(undefined);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false; // The session owner retains legal proposals; release is explicit.
    };
  }, []);
  const chosen = chosenRevision === snapshot.revision ? options.find(option => option.id === selected) : undefined;
  const chosenNeighborhood = chosen && span && inspectOccurrenceKeyNeighborhood(snapshot.project, { projectId: snapshot.project.id,
    sequenceId, occurrenceId, shotId: span.shot.id, layerId: chosen.layer.id, keyTimeMs: chosen.key.timeMs });
  const retryReturn = review?.revision === snapshot.revision && review.retryReturn;
  const activeComparison = review?.revision === snapshot.revision ? review.neighborhood : undefined;
  const photoLocation = reviewPicture && (reviewRevision ?? reviewPicture.revision) === snapshot.revision && reviewPicture.sequenceId === sequenceId &&
    reviewPicture.occurrenceId === occurrenceId ? locateRetainedReviewPicture(snapshot.project, reviewPicture) : undefined;
  const reviewDetails = useRef<HTMLDetailsElement>(null);
  useLayoutEffect(() => { if (reviewPicture && reviewDetails.current) reviewDetails.current.open = true; }, [reviewPicture]);
  const choose = (option: typeof options[number] | undefined) => {
    setGripProof(undefined); setVisibleHandMarkId(''); setSelected(option?.id ?? ''); setValue(option ? String(option.key.value) : '');
    setChosenRevision(snapshot.revision); setProtectionChoice('');
  };

  const validProtection = protectionChoice === 'none' || protectionChoice === 'range' && protectStart.trim() && protectEnd.trim() &&
    Number.isSafeInteger(Number(protectStart)) && Number.isSafeInteger(Number(protectEnd)) &&
    Number(protectStart) >= 0 && Number(protectEnd) > Number(protectStart);
  const queryLiveSession = async (staleMessage: string) => {
    if (editorProjectStore.getSnapshot() !== snapshot) throw Error(staleMessage);
    const queried = await window.pandaStage.desktopAutomation.rehearsal({ name: 'query', target: { kind: 'project' } });
    if (!queried.ok) throw Error(queried.message);
    const session = queried.data.session as Command['session'] | undefined;
    if (!session || session.projectId !== snapshot.project.id || session.instanceId !== editorProjectStore.getProjectInstanceId() ||
      editorProjectStore.getSnapshot() !== snapshot || !alive.current) throw Error(staleMessage);
    return session;
  };
  const reconnect = async () => {
    const session = await queryLiveSession('工程已变化，请重新查询。');
    const reply = await window.pandaStage.desktopAutomation.rehearsal({ name: 'rehearsal', session,
      action: { kind: 'occurrence-key-find', sequenceId, occurrenceId, expectedRevision: snapshot.revision } });
    if (!reply.ok || reply.data.status !== 'occurrence-key-proposals') throw Error(reply.ok ? '无法查找候选。' : reply.message);
    const rows = reply.data.rows as Array<{ setId: string; scope: Input }>;
    if (alive.current) setFound(rows.map(row => ({ scope: row.scope, owner: { session, setId: row.setId } })));
  };
  const run = async (task: () => Promise<void>) => {
    if (pending) return;
    setPending(true); setMessage(''); setAcceptedFact(undefined);
    try { await task(); }
    catch (error) { if (alive.current) setMessage(error instanceof Error ? error.message : String(error)); }
    finally { if (alive.current) setPending(false); }
  };
  const release = async () => {
    const current = owner.current;
    if (!current) return;
    const reply = await window.pandaStage.desktopAutomation.rehearsal({ name: 'rehearsal', session: current.session,
      action: { kind: 'release', setId: current.setId } });
    if (!reply.ok && reply.code !== 'NOT_FOUND') throw Error(reply.message);
    owner.current = undefined;
    if (alive.current) { setScope(undefined); setReview(undefined); setLiveScope(undefined); setFound([]); setItemReceipts([]); setUnsettled(false); }
  };
  const retain = async (returnReview?: ReturnReview) => {
    if (!scope) return;
    let draftId: string;
    try {
      const reply = await window.pandaStage.desktopAutomation.rehearsal({ name: 'rehearsal', session: scope.session,
        action: { kind: 'retain', setId: scope.setId, candidateId: scope.setId, expectedRevision: snapshot.revision,
          ...(returnReview && { returnReview }) } });
      if (!reply.ok) throw Error(reply.message);
      if (reply.data.status !== 'retained' || typeof reply.data.draftId !== 'string') throw Error('留档未确认。');
      draftId = reply.data.draftId;
    } catch (error) {
      if (!returnReview) throw error;
      if (alive.current && review) setReview({ ...review, retryReturn: true });
      throw Error('退回留档未确认，可重试或查看留档。' + (error instanceof Error ? error.message : ''), { cause: error });
    }
    if (returnReview) {
      setReview(undefined);
      try { await release(); }
      catch { throw Error('已退回并留档，候选释放未确认。请点取消／释放。'); }
    }
    if (!alive.current || editorProjectStore.getSnapshot() !== snapshot) return;
    if (archivesRef.current) archivesRef.current.open = true;
    try { await inspectArchive(draftId); }
    catch { throw Error('已留档，暂时无法显示详情。请点查看留档。'); }
  };
  const startProposal = async (input: Input) => {
    const session = await queryLiveSession('工程已变化，请重新选择。');
    const reply = await window.pandaStage.desktopAutomation.rehearsal({ name: 'rehearsal', session, action: {
      kind: 'occurrence-key-start', expectedRevision: snapshot.revision, input,
    } });
    if (!reply.ok) throw Error(reply.message);
    if (alive.current && editorProjectStore.getSnapshot() === snapshot)
      setItemReceipts(Array.isArray(reply.data.items) ? reply.data.items as OccurrenceReworkItemReceipt[] : []);
    if (reply.data.status !== 'occurrence-key-proposed' || typeof reply.data.setId !== 'string')
      throw Error(String(reply.data.reason ?? '无法建立本次局部返工。'));
    const next = { session, setId: reply.data.setId };
    if (!alive.current) return;
    owner.current = next; setScope(next); setLiveScope(reply.data.scope as Input);
  };
  const inspectArchives = async (offset: number) => {
    const session = await queryLiveSession('工程已变化，请重新查询。');
    const result = await window.pandaStage.desktopAutomation.rehearsal({ name: 'rehearsal', session, action: {
      kind: 'list-drafts', expectedRevision: snapshot.revision, offset, limit: 24,
    } });
    if (!result.ok) throw Error(result.message);
    if (!alive.current) return;
    const rows = result.data.summaries as Array<{ id: string; occurrenceKeyArchive?: Archive }> | undefined;
    setArchives((Array.isArray(rows) ? rows : []).flatMap(row => row.occurrenceKeyArchive?.input.sequenceId === sequenceId &&
      row.occurrenceKeyArchive.input.occurrenceId === occurrenceId ? [{ id: row.id, archive: row.occurrenceKeyArchive }] : []));
    setArchivePage({ offset, total: typeof result.data.total === 'number' ? result.data.total : offset });
  };
  const inspectArchive = async (draftId: string, occurrencePreview?: 'original' | 'candidate') => {
    if (!occurrencePreview) { setArchiveDetails(undefined); setArchivePlayback(undefined); setArchiveFrame(undefined); }
    const session = await queryLiveSession('工程已变化，请重新查询。');
    const result = await window.pandaStage.desktopAutomation.rehearsal({ name: 'rehearsal', session, action: {
      kind: 'resume', draftId, expectedRevision: snapshot.revision, ...(occurrencePreview && { occurrencePreview: { variant: occurrencePreview, sequenceId, occurrenceId, ...(archiveFrame !== undefined && { frame: archiveFrame }) } }),
    } });
    if (!result.ok) throw Error(result.message);
    if (result.data.status !== 'occurrence-key-archive') throw Error('留档无法核对。');
    const archive = result.data.archive as Archive;
    if (archive.input.occurrenceId !== occurrenceId || archive.input.sequenceId !== sequenceId) throw Error('留档出场不一致。');
    const changes = result.data.changes as Array<{ before: unknown; after: unknown }>;
    if (alive.current && editorProjectStore.getSnapshot() === snapshot) {
      setArchivePlayback(result.data.previewAvailable === true ? { draftId, revision: snapshot.revision,
        neighborhood: result.data.neighborhood as OccurrenceKeyComparison | undefined } : undefined);
      if (occurrencePreview && result.data.previewed !== true) setMessage(String(result.data.reason ?? '请先关闭其他预览。'));
      else if (occurrencePreview && result.data.comparisonUnavailable === true) setMessage('未找到可核对的实际变更画格；此次只定位源时间，不是同帧比较。');
      const returned = archive.returnReview;
      const current = result.data.currentTarget as { layerName: string; takeId?: string; takeName?: string; sourceTimeMs: number; value: number } | undefined;
      const retimed = archive.input.property === 'transform.offsetX' && archive.input.targetTimeMs !== undefined ? archive.input : undefined;
      const returnedValueNote = returned && retimed && retimed.value !== returned.originalValue
        ? `${returned.originalValue} → ${retimed.value}` : retimed ? String(retimed.value) : '';
      const description = returned
        ? (retimed
          ? `退回 · ${returned.reason} · 退回时「${takeLabel(returned)}」${returned.layerName} ${retimed.keyTimeMs}ms → ${retimed.targetTimeMs}ms（横移 ${returnedValueNote}）`
          : `退回 · ${returned.reason} · 退回时「${takeLabel(returned)}」${returned.layerName} ${returned.originalValue} → ${archive.input.value} · 源键 ${archive.input.keyTimeMs}ms`) +
          ` · 作品 F${returned.sample.frame}（取样源 ${returned.sample.sourceTimeMs}ms）` +
          ` · 当前${current ? '「' + takeLabel(current) + '」' + current.layerName + ' ' + current.sourceTimeMs + 'ms 横移 ' + current.value : '原键不可定位'}`
        : retimed
          ? `源键改时：${retimed.keyTimeMs}ms → ${retimed.targetTimeMs}ms（横移 ${retimed.value}）`
          : '原作值：' + changes.map(change => String(change.before) + ' → ' + String(change.after)).join('、');
      const plusTwoMs = frameTimeMs(frameIndexForTimeMs(archive.input.keyTimeMs, snapshot.project.fps) + 2, snapshot.project.fps);
      const canRetime = archive.decision === 'returned' && archive.input.property === 'transform.offsetX' &&
        Boolean(returned) && !archive.input.gripProof && archive.input.targetTimeMs !== plusTwoMs;
      setArchiveDetails({ draftId, revision: snapshot.revision, canRetime, text: description +
      (archive.input.protectedRanges?.map(range => ` · 保护 ${range.startMs}–${range.endMs}ms`).join('') ?? '') +
      ' · 授权 ' + archive.input.startMs + '–' + archive.input.endMs + 'ms' +
      (archive.conflict ? ' · ' + archive.conflict : '') +
      (archive.selectionItems ? ' · ' + archive.selectionItems.map(item => {
        const layerName = span?.shot.layers.find(layer => layer.id === item.layerId)?.name ?? '原对象';
        return layerName + ' ' + item.startMs + '–' + item.endMs + 'ms ' +
          (item.status === 'conflict' ? '保留冲突：' + item.reason : item.status === 'ready' ? '可用项' : '未变更');
      }).join('、') : '') + (canRetime ? ' · 旧记录不重放；可按当前版本新建晚 2 帧候选。' : ' · 旧记录仅供查看，不重放。') +
      (result.data.previewAvailable === false ? ' ' + String(result.data.reason ?? '比较不可用。') : '') });
    }
  };
  const continueArchiveRetime = async (draftId: string, deltaFrames: number) => {
    const session = await queryLiveSession('工程已变化，请重新选择。');
    const reply = await window.pandaStage.desktopAutomation.rehearsal({
      name: 'rehearsal', session,
      action: { kind: 'resume', draftId, expectedRevision: snapshot.revision, occurrenceContinue: { sequenceId, occurrenceId, deltaFrames } },
    });
    if (!reply.ok) throw Error(reply.message);
    if (reply.data.status !== 'occurrence-key-proposed' || typeof reply.data.setId !== 'string')
      throw Error(String(reply.data.reason ?? '无法按当前版本续改。'));
    if (!alive.current || editorProjectStore.getSnapshot() !== snapshot) {
      void window.pandaStage.desktopAutomation.rehearsal({ name: 'rehearsal', session, action: { kind: 'release', setId: reply.data.setId } }).catch(() => undefined);
      throw Error('工程已变化，请重新选择。');
    }
    const next = { session, setId: reply.data.setId };
    owner.current = next; setScope(next); setLiveScope(reply.data.scope as Input);
    setReview(undefined); setComparisonFrame(undefined); setItemReceipts([]); setUnsettled(false);
  };
  if (!span) return null;
  return <details ref={reviewDetails}>
    <summary>本次出场局部返工</summary>
    {photoLocation && reviewPicture && <div>
      <p>作品 F{photoLocation.frame} · 源镜 F{Math.round(photoLocation.sourceTimeMs * snapshot.project.fps / 1000)} · {reviewPicture.unknownPixels ? '部分或全部像素未知；下列对象是明确选择，非自动识别。' : '已核对原框实际像素。'}</p>
      {photoLocation.targets.map(target => {
        const option = options.find(row => row.layer.id === target.layerId && row.key.timeMs === photoLocation.sourceTimeMs);
        return <p key={target.layerId}>{target.name}
          {option && !scope && <button type="button" disabled={pending} onClick={() => {
            if (editorProjectStore.getSnapshot() !== snapshot) return;
            choose(option);
          }}>选中此出场横移键</button>}
          {photoLocation.sourceEditable && target.editable && <button type="button" disabled={pending || Boolean(scope)} onClick={() => {
            if (editorProjectStore.getSnapshot() !== snapshot) return;
            shotStore.select(photoLocation.shotId);
            dialogueSelectionStore.clear(); audioClipSelectionStore.clear(); selectionStore.clear(); selectionStore.select(target.layerId);
            timelineUiStore.seek(photoLocation.sourceTimeMs, span.shot.durationMs);
          }}>定位源镜对象及时间</button>}
          {!option && !photoLocation.sourceEditable && ' · 此位置没有可直接选择的独立横移键；不会跳到共享源镜。'}</p>;
      })}
    </div>}

    {!scope ? <>
      <label><input type="checkbox" checked={selectionMode} disabled={pending} onChange={event => {
        setSelectionMode(event.target.checked); setItemReceipts([]);
      }} />短段／独立表情</label>
      {selectionMode ? <OccurrenceSelectionReworkControls key={snapshot.revision} project={snapshot.project} shot={span.shot}
        sequenceId={sequenceId} occurrenceId={occurrenceId} sourceInMs={span.sourceInMs} sourceOutMs={span.sourceOutMs}
        pending={pending} onSubmit={input => void run(() => startProposal(input))} /> : <>
      <label>横移关键帧<select value={chosen ? selected : ''} disabled={pending} onChange={event => {
        const option = options.find(row => row.id === event.target.value);
        choose(option);
      }}><option value="">选择对象和关键帧</option>
        {options.map(option => <option key={option.id} value={option.id}>{option.layer.name} · {option.key.timeMs}ms</option>)}
      </select></label>
      {chosen && <><label><input type="checkbox" checked={gripMode} disabled={pending} onChange={event => {
        setGripMode(event.target.checked); setGripProof(undefined); setValue(String(chosen.key.value));
      }} />持握滑动返工（整图手工点，不代表手指接触证明）</label>
        {gripMode && <fieldset disabled={pending}>
          <label>基准演法<select value={grip.baseline} onChange={event => updateGrip('baseline', event.target.value)}>
            <option value="">请选择</option>{set?.takes.filter(row => row.id !== pinnedTake).map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
          </select></label>
          <label>实际手框证据<select value={visibleHandMarkId} onChange={event => {
            setVisibleHandMarkId(event.target.value); setGripProof(undefined);
          }}>
            <option value="">仅几何手工点（非像素证据）</option>
            {(snapshot.project.shots.find(row => row.id === span.shot.id)?.reviewMarks ?? []).filter(mark => {
              const p = mark.visibleHand?.retainedPicture;
              return p?.sequenceId === sequenceId && p.occurrenceId === occurrenceId && p.takeId === pinnedTake &&
                p.sourceTimeMs === chosen.key.timeMs && p.occluderLayerId === chosen.layer.id;
            }).map(mark => <option key={mark.id} value={mark.id}>{mark.target?.name ?? '手'} · 原片 F{mark.visibleHand!.retainedPicture.frame}</option>)}
          </select></label>
          <label>持握手图层<select value={grip.hand} onChange={event => updateGrip('hand', event.target.value)}>
            <option value="">请选择</option>{span.shot.layers.filter(row => row.id !== chosen.layer.id && row.source.kind === 'asset').map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
          </select></label>
          {([['handX', '手点 X（0–1）'], ['handY', '手点 Y（0–1）'], ['propX', '道具点 X（0–1）'], ['propY', '道具点 Y（0–1）'], ['start', '握住源帧'], ['release', '松手源帧（不含）']] as const).map(([key, label]) =>
            <label key={key}>{label}<input type="number" value={grip[key]} onChange={event => updateGrip(key, event.target.value)} /></label>)}
          <button type="button" onClick={() => void run(async () => {
            if (!pinnedTake || !grip.baseline || !grip.hand || Object.values(grip).some(value => !value.trim()))
              throw Error('需要不同基准演法、明确手与道具握点及松手区间。');
            const args = { baselineTakeId: grip.baseline, candidateTakeId: pinnedTake,
              handPoint: { layerId: grip.hand, partId: grip.hand + ':whole-image', x: Number(grip.handX), y: Number(grip.handY) },
              propPoint: { layerId: chosen.layer.id, partId: chosen.layer.id + ':whole-image', x: Number(grip.propX), y: Number(grip.propY) },
              gripStartFrame: Number(grip.start), releaseFrame: Number(grip.release) };
            const report = inspectGripSlip(snapshot.project, { ...args, shotId: span.shot.id });
            const peak = report.worstSlipFrame;
            if (!peak || report.unverifiableRanges.length || peak.timeMs !== chosen.key.timeMs ||
              chosen.startMs < frameTimeMs(args.gripStartFrame, snapshot.project.fps) ||
              chosen.endMs > frameTimeMs(args.releaseFrame, snapshot.project.fps))
              throw Error('需要最差帧对应原键、完整可核对的持握区间，且相邻插值不得越过松手。');
            if (visibleHandMarkId && !verifyVisibleHandMark(snapshot.project, span.shot.id, visibleHandMarkId, {
              sequenceId, occurrenceId, candidateTakeId: pinnedTake, handLayerId: grip.hand, propLayerId: chosen.layer.id,
              timeMs: chosen.key.timeMs, hand: peak.candidate.hand,
            })) throw Error('握点不在此出场已核验的可见手框内，请重新标注。');
            setValue(String(chosen.key.value + peak.baseline.offset.dx - peak.candidate.offset.dx));
            setGripProof({ ...args, manualVisibleMark: true, checkDigest: report.checkDigest, ...(visibleHandMarkId && { visibleHandMarkId }) });
            setMessage('最差帧 F' + peak.frame + ' · 偏差 ' + peak.addedSlipPx.toFixed(2) + (visibleHandMarkId ? 'px；已核对实际留档内可见手框，非接触证明。' : 'px；仅几何手工点。'));
          })}>确认手工点并检查最差帧</button>
        </fieldset>}
        <label>横移新值<input type="number" value={value} disabled={pending || gripMode} onChange={event => setValue(event.target.value)} /></label>
        <span>仅授权此出场 · {chosen.startMs}–{chosen.endMs - 1}ms（含相邻插值）</span>
        {chosenNeighborhood ? <KeyNeighborhood keys={chosenNeighborhood.keys} outputWindow={chosenNeighborhood.outputWindow} /> : <p>出场邻键或输出位置无法核对。</p>}
        <label>额外保护<select value={protectionChoice} disabled={pending} onChange={event => setProtectionChoice(event.target.value)}>
          <option value="">确认保护范围</option><option value="none">无额外保护区间</option><option value="range">指定保护区间</option>
        </select></label>{protectionChoice === 'range' && <><label>保护起点（源毫秒）<input type="number" value={protectStart} onChange={event => setProtectStart(event.target.value)} /></label>
          <label>保护终点（源毫秒，不含）<input type="number" value={protectEnd} onChange={event => setProtectEnd(event.target.value)} /></label></>}</>}
      <button type="button" disabled={pending || !chosen || !validProtection || gripMode && !gripProof || !value.trim() || !Number.isFinite(Number(value))} onClick={() => void run(async () => {
        if (!chosen || !validProtection || editorProjectStore.getSnapshot() !== snapshot) throw Error('工程已修改，请重新选择。');
        await startProposal({ projectId: snapshot.project.id, sequenceId, occurrenceId, shotId: span.shot.id, layerId: chosen.layer.id,
          property: 'transform.offsetX', keyTimeMs: chosen.key.timeMs, startMs: chosen.startMs, endMs: chosen.endMs, value: Number(value),
          ...(gripMode && gripProof ? { gripProof } : {}),
          protectedRanges: protectionChoice === 'range' ? [{ startMs: Number(protectStart), endMs: Number(protectEnd) }] : [] });
      })}>建立只读返工候选</button></>}
      <button type="button" disabled={pending} onClick={() => void run(reconnect)}>查找未释放候选</button>
      {found.map(row => <button type="button" key={row.owner.setId} disabled={pending} onClick={() => {
        owner.current = row.owner; setScope(row.owner); setLiveScope(row.scope); setReview(undefined); setItemReceipts([]); setUnsettled(true);
      }}>恢复 · {formatOccurrenceScope(row.scope, 'recovery')}</button>)}
    </> : <>
      {liveScope && <p>授权：{formatOccurrenceScope(liveScope, 'summary')}；{liveScope.startMs}–{liveScope.endMs}ms（不含终点）；
        {liveScope.protectedRanges?.length ? liveScope.protectedRanges.map(range => '保护 ' + range.startMs + '–' + range.endMs).join('、') : '无额外保护区间'}</p>}
      {unsettled && <button type="button" disabled={pending} onClick={() => void run(async () => {
        const reply = await window.pandaStage.desktopAutomation.rehearsal({ name: 'rehearsal', session: scope.session,
          action: { kind: 'occurrence-key-review', setId: scope.setId, expectedRevision: snapshot.revision } });
        if (!reply.ok) throw Error(reply.message);
        if (reply.data.status === 'occurrence-key-accepted') showAccepted(reply.data);
        else if (reply.data.status === 'occurrence-key-reviewed' || reply.data.status === 'conflict') setMessage('原请求未采纳；重新试看后方可选择。');
        else throw Error('仍无法核对原请求，请勿重复提交。');
        setReview(undefined); setUnsettled(false);
      })}>核对原候选状态</button>}
      {activeComparison && <><KeyNeighborhood keys={activeComparison.originalKeys} outputWindow={activeComparison.outputWindow} />
        {liveScope?.property === 'transform.offsetX' && liveScope.targetTimeMs !== undefined && activeComparison.candidateKeys[1] &&
          <p>候选源键：{activeComparison.candidateKeys[1].sourceTimeMs}ms（横移 {activeComparison.candidateKeys[1].value}）{activeComparison.candidateKeys[1].output ? ` · 作品 F${activeComparison.candidateKeys[1].output.frame}` : ''}</p>}
        {activeComparison.frames[1]?.sample ? <>
          <NeighborFrameSelect comparison={activeComparison} frame={comparisonFrame} onChange={setComparisonFrame} disabled={pending || unsettled} />
          <p>原版与候选使用同一作品画格。实际图像以预览为准。</p>
        </> : <p>未找到可核对的实际变更画格，只能定位源时间。</p>}</>}
      {!retryReturn && (liveScope?.property === 'selection' ? ['original', 'current', 'candidate'] as const : ['original', 'candidate'] as const).map(preview => <button key={preview} type="button" disabled={pending || unsettled} onClick={() => void run(async () => {
        const frame = activeComparison ? comparisonFrame ?? activeComparison.frames[1]?.sample?.frame : undefined;
        const reply = await window.pandaStage.desktopAutomation.rehearsal({ name: 'rehearsal', session: scope.session,
          action: { kind: 'occurrence-key-review', setId: scope.setId, expectedRevision: snapshot.revision, preview,
            ...(frame !== undefined && review && { comparison: { candidateTakeId: review.candidateTakeId, frame } }) } });
        if (!reply.ok) throw Error(reply.message);
        if (alive.current) setItemReceipts(Array.isArray(reply.data.items) ? reply.data.items as OccurrenceReworkItemReceipt[] : []);
        if (reply.data.status === 'occurrence-key-accepted') { showAccepted(reply.data); setReview(undefined); return; }
        if (reply.data.status !== 'occurrence-key-reviewed' || typeof reply.data.candidateTakeId !== 'string' ||
          typeof reply.data.revision !== 'number') { setReview(undefined); throw Error(String(reply.data.reason ?? '需重新建立候选。')); }
        if (alive.current && editorProjectStore.getSnapshot() === snapshot) {
          if (review?.candidateTakeId !== reply.data.candidateTakeId || review.revision !== reply.data.revision) setComparisonFrame(undefined);
          setReview({ candidateTakeId: reply.data.candidateTakeId, revision: reply.data.revision, viewed: reply.data.candidatePreviewRequested === true,
            reason: review?.candidateTakeId === reply.data.candidateTakeId ? review.reason : undefined,
            neighborhood: reply.data.neighborhood as OccurrenceKeyComparison | undefined });
        }
        if (reply.data.previewed !== true) throw Error('请先关闭其他预览。');
        if (reply.data.comparisonUnavailable === true) setMessage('未找到可核对的实际变更画格；此次只定位源时间，不确认作品候选。');
      })}>{preview === 'original' ? '原版' : preview === 'current' ? '当前版' : '按最新版本试看候选'}</button>)}
      <button type="button" disabled={pending || unsettled || !review?.viewed || review.retryReturn || review.revision !== snapshot.revision} onClick={() => void run(async () => {
        if (!review) return;
        setReview(undefined); setUnsettled(true);
        // A transport rejection after dispatch is unknown, not a retry invitation.
        const reply = await window.pandaStage.desktopAutomation.rehearsal({ name: 'rehearsal', session: scope.session,
          action: { kind: 'occurrence-key-accept', setId: scope.setId, candidateTakeId: review.candidateTakeId,
            expectedRevision: review.revision, confirm: true } });
        if (!reply.ok) throw Error(reply.message + '；请核对原候选状态。');
        if (reply.data.status !== 'occurrence-key-accepted') throw Error('采纳未确认，请核对原候选，勿重复提交。');
        if (alive.current) { setUnsettled(false); showAccepted(reply.data); }
      })}>{liveScope?.property === 'selection' ? '采纳可用项，保留冲突项' : '采纳此出场'}</button>
      <button type="button" disabled={pending || retryReturn} onClick={() => void run(() => retain())}>保留返工记录</button>
      {liveScope?.property === 'transform.offsetX' && review?.viewed && review.revision === snapshot.revision && !unsettled &&
        <div>
          <input aria-label="退回理由" placeholder="退回理由" maxLength={240} disabled={pending || review.retryReturn} value={review.reason ?? ''}
            onChange={event => setReview({ ...review, reason: event.target.value })} />
          <button type="button" disabled={pending || !review.reason?.trim()} onClick={() => void run(() =>
            retain({ candidateTakeId: review.candidateTakeId, reason: review.reason!.trim() }))}>{review.retryReturn ? '重试退回留档' : '退回并留档'}</button>
        </div>}
      <button type="button" disabled={pending || unsettled} onClick={() => void run(release)}>取消／释放</button>
    </>}
    {itemReceipts.length > 0 && <ul aria-label="逐项三方差异">
      {itemReceipts.map((row, index) => {
        const name = span.shot.layers.find(layer => layer.id === row.layerId)?.name ?? '原对象';
        const label = (raw: unknown) => {
          if (Array.isArray(raw)) return raw.map(key => key.timeMs + 'ms: ' + key.value).join('、');
          const id = typeof raw === 'string' ? raw : raw && typeof raw === 'object' && 'expressionId' in raw ? raw.expressionId : undefined;
          if (typeof id === 'string') {
            const layer = span.shot.layers.find(item => item.id === row.layerId);
            const characterId = layer?.source.kind === 'character' ? layer.source.characterId : undefined;
            return snapshot.project.characters.find(item => item.id === characterId)?.expressions?.find(item => item.id === id)?.name ?? '表情不可核对';
          }
          return '不可核对';
        };
        return <li key={index}>{name} · {row.kind === 'motion' ? '横移' : '表情'} · {row.startMs}–{row.endMs}ms（不含终点）
          <div>原版：{label(row.original)}</div><div>候选：{label(row.candidate)}</div><div>当前：{label(row.current)}</div>
          <div>声音：{row.sounds.length ? row.sounds.join('、') : '无登记联动'}；保持当前录音</div>
          <strong>{row.status === 'ready' ? '可采纳' : row.status === 'unchanged' ? '未变更' : '保留当前 · ' + row.reason}</strong></li>;
      })}
    </ul>}
    <details ref={archivesRef}><summary>已保存的返工事实</summary>
      <button type="button" disabled={pending} onClick={() => void run(() => inspectArchives(0))}>查看留档</button>
      {archives.map(row => <button type="button" key={row.id} disabled={pending} onClick={() => void run(() => inspectArchive(row.id))}>
        {row.archive.returnReview ? '已退回 · ' + row.archive.returnReview.layerName :
          row.archive.decision === 'accepted' ? '已采纳' : row.archive.decision === 'conflict' ? '冲突' : '未采纳'} · {formatOccurrenceScope(row.archive.input, 'badge')}
      </button>)}
      {archivePage && <><button type="button" disabled={pending || archivePage.offset === 0}
        onClick={() => void run(() => inspectArchives(Math.max(0, archivePage.offset - 24)))}>上一页</button>
        <button type="button" disabled={pending || archivePage.offset + 24 >= archivePage.total}
          onClick={() => void run(() => inspectArchives(archivePage.offset + 24))}>下一页</button></>}
      {archiveDetails?.revision === snapshot.revision && <p>{archiveDetails.text}</p>}
      {archiveDetails?.revision === snapshot.revision && archiveDetails.canRetime &&
        <button type="button" disabled={pending || Boolean(scope)} onClick={() => void run(() => continueArchiveRetime(archiveDetails.draftId, 2))}>
          按当前版本晚 2 帧
        </button>}
      {archivePlayback?.revision === snapshot.revision && archivePlayback.neighborhood && <>
        <KeyNeighborhood keys={archivePlayback.neighborhood.originalKeys} outputWindow={archivePlayback.neighborhood.outputWindow} />
        {archivePlayback.neighborhood.candidateKeys[1] &&
          archivePlayback.neighborhood.candidateKeys[1].sourceTimeMs !== archivePlayback.neighborhood.originalKeys[1]?.sourceTimeMs &&
          <p>候选源键：{archivePlayback.neighborhood.candidateKeys[1].sourceTimeMs}ms（横移 {archivePlayback.neighborhood.candidateKeys[1].value}）{archivePlayback.neighborhood.candidateKeys[1].output ? ` · 作品 F${archivePlayback.neighborhood.candidateKeys[1].output.frame}` : ''}</p>}
        {archivePlayback.neighborhood.frames[1]?.sample
          ? <NeighborFrameSelect comparison={archivePlayback.neighborhood} frame={archiveFrame} onChange={setArchiveFrame} disabled={pending} />
          : <p>未找到可核对的实际变更画格，只能定位源时间。</p>}
      </>}
      {archivePlayback?.revision === snapshot.revision && (['original', 'candidate'] as const).map(preview =>
        <button key={preview} type="button" disabled={pending} onClick={() => void run(() => inspectArchive(archivePlayback.draftId, preview))}>
          {preview === 'original' ? '回看留档原版' : '回看留档候选'}
        </button>)}
    </details>
    {acceptedFact && <p role="status">原决定已采纳；{span.occurrence?.takeId === acceptedFact.takeId
      ? '当前出场仍使用该演法。' : '当前出场已不再固定该演法。'}{acceptedFact.retained
      ? '已确认留档。' : '留档未确认，可显式留档。'}不要重复采纳。</p>}
    {message && <p role="status">{message}</p>}
  </details>;
}
