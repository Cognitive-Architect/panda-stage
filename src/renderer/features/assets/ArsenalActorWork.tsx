import { useEffect, useState } from 'react';
import type { ArsenalActorWorkScope, FlaLibraryCandidate, FlaLibraryResult } from '../../../shared/fla-library-api';
import type { Invoke } from './FlaPictureGrid';
import { Button } from '../../ui';

type Report = Extract<FlaLibraryResult, { kind: 'actor-work' }>;
type Preview = Extract<FlaLibraryResult, { kind: 'preview' }>;

export type ApprovedActorCheck = (characterId: string, artwork: { sha256: string; libraryItemName: string }) => (() => void) | undefined;

export function ArsenalActorWork({ candidate, scope, preview, invoke, busy, approvedActorCheck }: {
  approvedActorCheck?: ApprovedActorCheck;
  candidate: FlaLibraryCandidate; scope: ArsenalActorWorkScope; preview?: Preview; invoke: Invoke; busy: boolean;
}) {
  const [report, setReport] = useState<Report>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [characterId, setCharacter] = useState('');
  const [offset, setOffset] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const { relativePath, archiveEntry, sourceVersion, libraryItemName } = candidate;
  const { projectRoot, projectId, openInstanceId, revision } = scope;
  const anchor = { relativePath, archiveEntry, sourceVersion, libraryItemName };
  useEffect(() => {
    if (busy) return;
    let current = true;
    setPending(true); setReport(undefined); setCharacter(''); setError('');
    void invoke({ kind: 'shelf', action: { type: 'actor-work', anchor: { relativePath, archiveEntry, sourceVersion, libraryItemName },
      scope: { projectRoot, projectId, openInstanceId, revision }, offset } }).then(value => {
      if (!current) return;
      if (value?.kind !== 'actor-work' || value.projectId !== projectId) throw Error('映射未确认。');
      setReport(value);
    }).catch(() => { if (current) setError('请保存当前作品并重新读取映射。'); })
      .finally(() => { if (current) setPending(false); });
    return () => { current = false; };
  }, [busy, invoke, relativePath, archiveEntry, sourceVersion, libraryItemName, projectRoot, projectId, openInstanceId, revision, offset, refresh]);
  const blocked = busy || pending;
  const examine = report?.mapping?.role && report.selectedSourceDigest && preview?.code === candidate.code &&
    approvedActorCheck?.(report.mapping.characterId, { sha256: report.selectedSourceDigest, libraryItemName });
  function write(detach?: string, update?: 'replace' | 'undo') {
    const role = update === 'replace' ? report?.mapping?.characterId : characterId;
    if (blocked || !report || report.projectId !== projectId || (!detach && (!report.supportsBinding || !preview || !role))) return;
    setPending(true); setError('');
    const action = detach ? { type: 'actor-work-detach' as const, anchor, scope, id: detach, ...(update === 'undo' && { undoUpdate: report.undoMapping }) }
      : { type: 'actor-work-bind' as const, anchor, scope, characterId: role!, ...(update === 'replace' && { replaceMapping: report.mapping!.id }), jobId: preview!.jobId, previewId: preview!.previewId };
    void invoke({ kind: 'shelf', action }).then(value => {
      if (value?.kind !== 'actor-work' || value.projectId !== projectId) throw Error('未能核对映射。');
      setReport(undefined); setRefresh(n => n + 1);
    }).catch(() => setError('映射未确认，请刷新核对当前素材与已保存作品。')).finally(() => setPending(false));
  }
  return <section aria-label="当前作品演员映射">
    <strong>当前作品演员映射</strong>
    <p>仅保存素材演员和本作品已有角色的明确关联，不复制或更改剧情、造型、伤势、配音或其它作品。</p>
    <Button variant="secondary" disabled={blocked} onClick={() => setRefresh(value => value + 1)}>刷新作品映射</Button>
    {pending && <span role="status">核对已保存作品中</span>}
    {!busy && report && <>
      <p>{report.projectName}</p>
      {report.handoffs?.map((link,i) => <details key={i}><summary>接收时的记录 · {link.name}</summary>
        <ul>{link.details.map((item,j) => <li key={j}>{item}</li>)}</ul>
        {link.packet && <label>在表演笔记中复核交接清单<textarea readOnly value={JSON.stringify(link.packet)}/></label>}
      </details>)}
      {!report.supportsBinding && <p>此展开素材暂不能固定完整版本，请选用 FLA 原件；旧映射只供复查。</p>}
      {report.mapping && <>
        <p>{report.mapping.role?.name ?? '原已保存角色缺失'} · {report.mapping.status === 'current' ? '当前映射'
          : report.mapping.status === 'missing-role' ? '角色需核对' : '原素材版本映射 · 需复验'}</p>
        <details>
          <summary>映射详情</summary>
          <small title={report.mapping.sourceDigest}>素材版本：{report.mapping.sourceVersion}</small>
        </details>
        {report.mapping.role && <p>本作品的配音资料（非试听证明）：{report.mapping.role.voices.map(item => item.name).join('、') || '未登记'}
          {report.mapping.role.voiceCount > report.mapping.role.voices.length ? ' · 另有资料' : ''}</p>}
        {report.mapping.status === 'needs-recheck' && report.supportsBinding && <>
          <p>{report.relocatedMapping ? '候选原映射来自同名 FLA，请确认确为同一演员素材。' : '确认采用预览中的同名元件为本作原件。'}仅更换映射，画面不变。</p>
          <Button variant="secondary" disabled={blocked || !preview} onClick={() => write(undefined, 'replace')}>确认更新本作品映射</Button>
        </>}
        {examine && <Button variant="secondary" disabled={blocked} onClick={examine}>试换所选元件的认可版</Button>}
        {report.undoMapping && <Button variant="secondary" disabled={blocked} onClick={() => write(report.mapping!.id, 'undo')}>撤销本次映射更新</Button>}
        {!report.relocatedMapping && <Button variant="secondary" disabled={blocked} onClick={() => write(report.mapping!.id)}>只撤掉本作品映射</Button>}
      </>}
      {(!report.mapping || report.relocatedMapping) && <>
        {report.relocatedMapping && <p>不是同一演员？可单独绑定，保留原映射。</p>}
        <label>选择本作品已保存角色<select aria-label="本作品角色" value={characterId} disabled={blocked}
        onChange={event => setCharacter(event.target.value)}><option value="">选择角色</option>
        {report.roles.map(role => <option key={role.id} value={role.id}>{role.name}</option>)}</select></label>
        <Button variant="secondary" disabled={blocked || !report.supportsBinding || !characterId || !preview} onClick={() => write()}>{report.relocatedMapping ? '单独建立映射' : '明确建立映射'}</Button>
        {report.next !== null && <Button variant="secondary" disabled={blocked} onClick={() => setOffset(report.next!)}>更多角色</Button>}
        {offset > 0 && <Button variant="secondary" disabled={blocked} onClick={() => setOffset(0)}>首组角色</Button>}
      </>}
    </>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
