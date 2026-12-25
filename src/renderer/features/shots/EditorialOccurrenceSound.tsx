import { useEffect, useEffectEvent, useRef, useState } from 'react';
import type { DesktopAutomationRendererRequest } from '../../../shared/desktop-automation-api';
import type { EditorialSpan } from '../../../domain/selectors/editorialClock';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { Button } from '../../ui';

type Command = Extract<DesktopAutomationRendererRequest['command'], { name: 'rehearsal' }>;
type Choice = { takeId: string; mode: 'early-three' | 'on-beat' | 'mute' | 'detach'; startMs: number; endMs: number };
type Unavailable = { mode: Choice['mode']; reason: string };
type AttemptedAcceptance = { session: Command['session']; setId: string; revision: number;
  takeId: string; rejectedMessage?: string };
const labels = { 'early-three': '提前三帧', 'on-beat': '正拍', mute: '指定音效静音', detach: '解除跟随，保持位置' };

type Props = { snapshot: EditorProjectSnapshot; span: EditorialSpan; sequenceId: string; disabled: boolean; previewOpen?: boolean };

export function EditorialOccurrenceSound(props: Props) {
  return <ScopedOccurrenceSound key={JSON.stringify([editorProjectStore.getProjectInstanceId(),
    props.snapshot.project.id, props.sequenceId, props.span.occurrence?.id])} {...props} />;
}

function ScopedOccurrenceSound({ snapshot, span, sequenceId, disabled, previewOpen = false }: Props) {
  const instanceId = editorProjectStore.getProjectInstanceId();
  const occurrenceId = span.occurrence?.id;
  const alive = useRef(true);
  const inFlight = useRef(false);
  const recoverAfterFlight = useRef(false);
  const attemptedAcceptance = useRef<AttemptedAcceptance | undefined>(undefined);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  const [selected, select] = useState('');
  const [activity, setActivity] = useState<'operation' | 'lookup'>();
  const pending = activity !== undefined;
  const [unsettled, setUnsettled] = useState(false);
  const [notice, setNotice] = useState('');
  const [group, setGroup] = useState<{ session: Command['session']; setId: string; revision: number; assetId: string; choices: Choice[]; unavailable: Unavailable[]; accepted?: { takeId: string; revision: number } }>();
  const [viewed, setViewed] = useState<string[]>([]);
  const options = (span.shot.effectCues ?? []).flatMap(cue => cue.audioClipIds.flatMap(id => {
    const clip = span.shot.audioClips.find(row => row.id === id && row.role === 'sfx');
    const asset = snapshot.project.assets.find(row => row.id === clip?.assetId && row.kind === 'audio' && row.sha256);
    return clip && asset?.sha256 && clip.syncPointSourceMs !== undefined ? [{ id: cue.id + ':' + clip.id, cue, clip, asset }] : [];
  }));
  const option = options.find(row => row.id === selected);
  const run = async (work: () => Promise<void>, passiveLookup = false) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setActivity(passiveLookup ? 'lookup' : 'operation'); setNotice('');
    try { await work(); } catch (error) { if (alive.current) setNotice(error instanceof Error ? error.message : String(error)); }
    finally { inFlight.current = false; if (alive.current) setActivity(undefined); }
  };
  function liveSnapshot() {
    const current = editorProjectStore.getSnapshot();
    if (!alive.current || !current || current.project.id !== snapshot.project.id ||
        editorProjectStore.getProjectInstanceId() !== instanceId || !occurrenceId ||
        !current.project.editorialSequences?.some(sequence => sequence.id === sequenceId && sequence.occurrences.some(row => row.id === occurrenceId)))
      throw Error('原出场已变化，请重新核对。');
    return current;
  }
  async function command(session: Command['session'], action: Command['action']) {
    const reply = await window.pandaStage.desktopAutomation.rehearsal({ name: 'rehearsal', session, action });
    if (!reply.ok) throw Error(reply.message + (reply.outcomeUnknown ? ' 请找回本次核对结果，不要重复提交。' : ''));
    return reply.data;
  }
  async function acknowledge(session: Command['session'], setId: string, reply: Record<string, unknown>) {
    if (typeof reply.acceptanceReceipt !== 'string') return;
    const ack = await command(session, { kind: 'occurrence-sound-ack', setId, acceptanceReceipt: reply.acceptanceReceipt });
    if (ack.status !== 'occurrence-sound-acknowledged') throw Error('原采纳回执未核对，请重新找回。');
  }
  async function currentSession() {
    const query = await window.pandaStage.desktopAutomation.rehearsal({ name: 'query', target: { kind: 'project' } });
    if (!query.ok) throw Error(query.message);
    const session = query.data.session as Command['session'] | undefined;
    liveSnapshot();
    if (!session || session.projectId !== snapshot.project.id || session.instanceId !== instanceId) throw Error('当前工程已改变。');
    return session;
  }
  async function findExisting(session: Command['session'], expectedSetId?: string, recovering = false) {
    const current = liveSnapshot();
    if (!occurrenceId || session.projectId !== current.project.id || session.instanceId !== instanceId) throw Error('原出场已变化。');
    const reply = await command(session, { kind: 'occurrence-sound-find', sequenceId, occurrenceId,
      expectedRevision: current.revision, ...(expectedSetId && { expectedSetId }) });
    if (liveSnapshot() !== current) throw Error('核对期间工程已变化，请核对原结果。');
    if (recovering && (reply.status !== 'occurrence-sound-found' || reply.setId !== expectedSetId))
      throw Error('原试听结果尚不可核对；不要释放或重新采纳。');
    if (reply.status === 'occurrence-sound-not-found') {
      setGroup(undefined); setViewed([]); return false;
    }
    if (reply.status !== 'occurrence-sound-found' || typeof reply.setId !== 'string' ||
        expectedSetId && reply.setId !== expectedSetId) throw Error('无法核对原试听。');
    // The live lookup is authoritative even if the accept changed the revision
    // before the panel rendered again. Receipt acknowledgement never replays it.
    const accepted = reply.accepted as { takeId: string; revision: number } | undefined;
    const attempted = attemptedAcceptance.current;
    const sameAttempt = recovering && attempted !== undefined && attempted.setId === expectedSetId &&
      attempted.setId === reply.setId && attempted.session.sessionId === session.sessionId &&
      attempted.session.projectId === session.projectId && attempted.session.instanceId === session.instanceId;
    const differentAcceptance = Boolean(sameAttempt && accepted && accepted.takeId !== attempted.takeId);
    const conflict = differentAcceptance || reply.recoveryState === 'conflict' || (accepted ? reply.currentPinMatches === false : reply.revision !== current.revision);
    await acknowledge(session, reply.setId, reply);
    if (liveSnapshot() !== current) throw Error('核对期间工程已变化，请核对原结果。');
    setGroup({ session, setId: reply.setId, revision: Number(reply.revision), assetId: String(reply.assetId),
      choices: reply.choices as Choice[], unavailable: (reply.unavailable as Unavailable[] | undefined) ?? [], accepted });
    // Explicit rejection and a live, exact not-executed receipt are distinct
    // from a lost reply. Keep still-current auditions in the former case.
    const rejectedMessage = sameAttempt && attempted.revision === current.revision &&
      attempted.revision === reply.revision && !accepted && reply.recoveryState === 'not-executed'
      ? attempted.rejectedMessage : undefined;
    setViewed(conflict || recovering && rejectedMessage === undefined ? [] : reply.viewed as string[]);
    setUnsettled(false); attemptedAcceptance.current = undefined;
    select(String(reply.cueId) + ':' + String(reply.clipId));
    if (differentAcceptance) setNotice('已采纳其他方案，未确认本次申请；保留实际记录，可释放后重新核对。');
    else if (conflict) setNotice('原演法或目标已变化；保留原记录，可释放后重新核对。');
    else if (rejectedMessage !== undefined) setNotice(rejectedMessage);
    else if (recovering && !accepted) setNotice('原采纳未执行，已找回原方案；重新试听后可继续。');
    return true;
  }
  const recover = useEffectEvent(() => {
    if (!occurrenceId || !window.pandaStage?.desktopAutomation?.rehearsal) return;
    if (inFlight.current) { recoverAfterFlight.current = true; return; }
    void run(async () => { await findExisting(group?.session ?? await currentSession(), group?.setId, unsettled); }, true);
  });
  // Initial selection/remount and closing the existing preview use the same
  // read-only native lookup. No new proposal or write is dispatched here.
  useEffect(() => { if (!previewOpen) recover(); }, [previewOpen]);
  useEffect(() => {
    if (!pending && !previewOpen && recoverAfterFlight.current) {
      recoverAfterFlight.current = false;
      recover();
    }
  }, [pending, previewOpen]);
  const start = (detach: boolean) => run(async () => {
    if (!option || !span.occurrence || editorProjectStore.getSnapshot() !== snapshot) throw Error('请重新选定出场和音效。');
    const session = await currentSession();
    if (await findExisting(session)) { setNotice('已找回原试听或采纳结果；未重复建立。'); return; }
    const takeId = span.occurrence.takeId ?? snapshot.project.shotTakes?.find(row => row.shotId === span.shot.id)?.activeId ?? null;
    const reply = await command(session, { kind: 'occurrence-sound-start', expectedRevision: snapshot.revision,
      input: { sequenceId, occurrenceId: span.occurrence.id, takeId, cueId: option.cue.id, clipId: option.clip.id,
        sourceSha256: option.asset.sha256!, sourceAssetId: option.asset.id, ...(detach && { detach: true }) } });
    if (reply.status !== 'occurrence-sound-ready') throw Error('无法建立出场试听。');
    setGroup({ session, setId: String(reply.setId), revision: snapshot.revision, assetId: option.asset.id,
      choices: reply.choices as Choice[], unavailable: (reply.unavailable as Unavailable[] | undefined) ?? [] }); setViewed([]);
  });
  return <details>
    <summary>仅此出场 · 指定音效响点</summary>
    <Button disabled={disabled || pending} onClick={() => void run(async () => {
      if (!await findExisting(group?.session ?? await currentSession(), unsettled ? group?.setId : undefined, unsettled)) setNotice('未找到本次出场的未释放试听；若上次结果未知，请先核对当前演法，不要盲目重做。');
    })}>找回本次试听／采纳结果</Button>
    {!group ? <>
      <label>已有音效<select value={selected} disabled={disabled || pending} onChange={e => select(e.target.value)}>
        <option value="">选择授权原音效</option>
        {options.map(row => <option key={row.id} value={row.id}>{row.cue.name} · {row.clip.name}</option>)}
      </select></label>
      <Button disabled={disabled || pending || !option} onClick={() => void start(false)}>试听三个出场方案</Button>
      <Button disabled={disabled || pending || !option} onClick={() => void start(true)}>核对解绑固定</Button>
    </> : <>
      <p>保留源镜及其他出场，试听不写入。可在同一窗口切换对照；若最终选择另一方案，请关闭窗口后从该方案的试听入口核对，再关闭窗口采纳或释放。</p>
      {group.accepted && <p role="status">已采纳响点；{span.occurrence?.takeId === group.accepted.takeId
        ? '当前出场仍引用该演法。' : '当前出场引用已变化，原采纳记录只供核对。'}</p>}
      {unsettled && <p role="status">采纳结果尚未确认，请找回原试听核对。</p>}
      {!group.accepted && group.unavailable.map(row => <p key={row.mode}>{labels[row.mode]}暂不可用：{row.reason}</p>)}
      {group.choices.map(choice => <div key={choice.takeId}>
        <span>{labels[choice.mode]} · {choice.startMs}–{choice.endMs} ms</span>
        {/* The automatic read must not disable the valid preview opener before
            the shell restores its focus. run() still blocks all concurrent commands. */}
        <Button disabled={disabled || activity === 'operation' || unsettled || group.revision !== snapshot.revision}
          aria-disabled={activity === 'lookup' || undefined}
          onClick={() => void run(async () => {
            await command(group.session, { kind: 'occurrence-sound-preview', setId: group.setId, candidateTakeId: choice.takeId,
              expectedRevision: group.revision, sourceAssetId: group.assetId }); setViewed(old => [...old, choice.takeId]);
          })}>试听此出场</Button>
        <Button disabled={disabled || pending || unsettled || group.revision !== snapshot.revision || !viewed.includes(choice.takeId)}
          onClick={() => void run(async () => {
            const attempted: AttemptedAcceptance = { session: group.session, setId: group.setId,
              revision: group.revision, takeId: choice.takeId };
            attemptedAcceptance.current = attempted;
            setUnsettled(true);
            setViewed([]);
            try {
              const response = await window.pandaStage.desktopAutomation.rehearsal({ name: 'rehearsal', session: group.session,
                action: { kind: 'occurrence-sound-accept', setId: group.setId, candidateTakeId: choice.takeId,
                  expectedRevision: group.revision, sourceAssetId: group.assetId, confirm: true } });
              if (!response.ok) {
                if (!response.outcomeUnknown) attempted.rejectedMessage = response.message;
                throw Error(response.message);
              }
              const reply = response.data;
              if (reply.status !== 'occurrence-sound-accepted' || reply.takeId !== choice.takeId) throw Error('未确认采纳。');
              liveSnapshot();
              await acknowledge(group.session, group.setId, reply);
              liveSnapshot();
              setGroup({ ...group, choices: [], accepted: { takeId: String(reply.takeId), revision: Number(reply.revision) } });
              attemptedAcceptance.current = undefined; setUnsettled(false); setViewed([]); setNotice('已仅采纳本次出场，可一次撤销。');
            } catch {
              // A rejected, lost, or late response is not permission to write again.
              // Ask for the exact original set at the actual current revision.
              await findExisting(group.session, group.setId, true);
            }
          })}>仅采纳此响点</Button>
      </div>)}
      <Button disabled={disabled || pending || unsettled} onClick={() => void run(async () => {
        await command(group.session, { kind: 'release', setId: group.setId }); setGroup(undefined); setViewed([]);
      })}>{group.accepted ? '释放已结算试听记录' : '保留原版／释放试听'}</Button>
    </>}
    {notice && <p role="status">{notice}</p>}
  </details>;
}
