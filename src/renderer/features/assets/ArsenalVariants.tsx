import { useEffect, useState } from 'react';
import type { ArsenalCard, ArsenalVariantComparison } from '../../../shared/fla-library-api';
import { Button } from '../../ui';
import type { Invoke } from './FlaPictureGrid';

const basis = {
  'same-recorded-frame': '同一已记录原件与帧',
  'recorded-frame': '独立已记录版本或帧',
  unverified: '原件字节版本待核对',
};
const reasons = {
  'recorded-size': '整图未核对，仅按已记录预览尺寸列出较大候选，不代表实际清晰度',
  'whole-image-observed-size': '优先曾核对的整图，再按已记录预览尺寸比较，不代表实际清晰度',
  'whole-image-observed-size-unverified': '优先曾核对的整图，尺寸记录不全，请分别核对',
  'size-unverified': '整图未核对，预览尺寸记录不全，请分别核对',
  'editable-parts-observed': '曾在此版本的精确帧核对到可编辑分件，可优先复查',
  'editable-parts-unverified': '未核对可编辑分件，需打开原件精查',
  'source-identity-unverified': '无确切原件摘要，不归并',
};

type VariantMember = ArsenalVariantComparison['groups'][number]['members'][number];
function versionLabel(member: VariantMember) {
  return member.candidate.relativePath + (member.candidate.archiveEntry ? ' / ' + member.candidate.archiveEntry : '') +
    ' · ' + member.candidate.libraryItemName + ' · 第 ' + (member.frameIndex + 1) + ' 帧 · 版本 ' + member.candidate.sourceVersion;
}
function VersionEvidence({ member }: { member: VariantMember }) {
  return <details><summary>版本来源</summary><small>{versionLabel(member)}</small></details>;
}

export function ArsenalVariants({ cards, invoke, locked, onPick, onClose }: {
  cards: ArsenalCard[]; invoke: Invoke; locked: boolean; onPick(card: ArsenalCard): void; onClose(): void;
}) {
  const [refresh, setRefresh] = useState(0);
  const [targets, setTargets] = useState<Record<string, string>>({});
  const [correcting, setCorrecting] = useState<string>();
  const [purpose, setPurpose] = useState<ArsenalVariantComparison['purpose']>('cover');
  const [state, setState] = useState<{ key: string; result?: ArsenalVariantComparison; skipped?: number; message?: string }>();
  const ids = cards.map(card => card.id).join(',');
  const key = JSON.stringify([purpose, cards.map(card => [card.id, card.candidate, card.frameIndex])]);
  useEffect(() => {
    let live = true;
    void invoke({ kind: 'shelf', action: { type: 'variant-groups', ids: ids.split(','), purpose } }).then(value => {
      if (!live) return;
      if (value?.kind !== 'shelf' || !value.variants) throw Error('版本记录暂时无法核对。');
      setState({ key, result: value.variants, skipped: value.skipped?.length });
    }).catch(error => {
      if (live) setState({ key, message: error instanceof Error ? error.message : '版本记录暂时无法核对。' });
    });
    return () => { live = false; };
  }, [ids, invoke, key, purpose, refresh]);
  const current = state?.key === key ? state : undefined;
  async function separate(first: string, second: string, separated: boolean) {
    setCorrecting(key);
    try {
      const result = await invoke({ kind: 'shelf', action: { type: 'variant-separate', ids: [first, second], separated } });
      if (result?.kind !== 'shelf') throw Error('相似候选暂时无法修正。');
      setRefresh(value => value + 1);
    } catch (error) {
      setState({ key, message: error instanceof Error ? error.message : '相似候选暂时无法修正。' });
    } finally { setCorrecting(undefined); }
  }
  const exactKeys = new Map(current?.result?.groups.flatMap(group => group.members.map(member => [member.id, group.members[0]!.id] as const)));
  const hypotheses = { appearance: '保留图构图、轮廓相近', 'recolor-possible': '可能是换色版', 'parts-variant-possible': '可能是整图与分件版' };
  return <section aria-label="重复版本核对">
    <div className="arsenal-shelf-bar">
      <label>用途 <select aria-label="版本用途" value={purpose} onChange={e =>
        setPurpose(e.target.value === 'edit' ? 'edit' : 'cover')}>
        <option value="cover">远景整图 / 封面比较</option>
        <option value="edit">近景换手 / 修改动作</option>
      </select></label>
      <Button variant="secondary" onClick={onClose}>收起版本核对</Button>
    </div>
    <p>精确重复与留图推测分开。只比较所选历史记录，不修改或合并文件。</p>
    {!current ? <span role="status">正在核对版本记录</span> : current.message ? <span role="alert">{current.message}</span> :
      current.result?.groups.map(group => <div key={group.members[0]!.id}>
        <strong>{basis[group.basis]}（{group.members.length}）</strong>
        <small> · {reasons[group.reason]}</small>
        {group.members.map(member => {
          const card = cards.find(row => row.id === member.id);
          return <div key={member.id}>
            <Button variant="secondary" title={member.candidate.relativePath} disabled={locked || !card}
              onClick={() => { if (card) onPick(card); }}>
              核对 {member.candidate.relativePath}{member.candidate.archiveEntry ? ' / ' + member.candidate.archiveEntry : ''} · {member.candidate.libraryItemName} · 第 {member.frameIndex + 1} 帧
            </Button>
            <VersionEvidence member={member} />
            <small>{member.originalSize ? '已记录 ' + member.originalSize.width + ' × ' + member.originalSize.height : '尺寸未知'}
              {group.preferredIds.includes(member.id) ? purpose === 'cover' ? ' · 尺寸候选' : ' · 分件复查候选' : ''}</small>
          </div>;
        })}
      </div>)}
    {current?.result?.similarGroups?.map(group => <div key={group.members[0]!.id} aria-label="疑似相似版本组">
      <strong>疑似相似版本（{group.members.length}）</strong>
      <small> · {group.reasons.map(reason => hypotheses[reason]).join(' · ')} · {reasons[group.reason]}</small>
      {group.members.map(member => {
        const peers = group.members.filter(other => exactKeys.get(other.id) !== exactKeys.get(member.id));
        const target = peers.find(peer => peer.id === targets[member.id]) ?? peers[0];
        const card = cards.find(row => row.id === member.id);
        return <div key={member.id}>
          <Button variant="secondary" disabled={locked || !card} title={member.candidate.relativePath}
            onClick={() => { if (card) onPick(card); }}>
            {member.candidate.relativePath}{member.candidate.archiveEntry ? ' / ' + member.candidate.archiveEntry : ''} · {member.candidate.libraryItemName} · 第 {member.frameIndex + 1} 帧
          </Button>
          <VersionEvidence member={member} />
          <small>{member.originalSize ? member.originalSize.width + ' × ' + member.originalSize.height : '尺寸未知'}
            {member.partEvidence === 'editable-parts-observed' ? ' · 曾核对可编辑分件' : member.partEvidence === 'whole-image-observed' ? ' · 曾核对为整图' : ''}
            {group.preferredIds.includes(member.id) ? purpose === 'cover' ? ' · 尺寸候选' : ' · 分件复查候选' : ''}</small>
          {target && <div>
            <label>与此件分开 <select aria-label={'拆分对象 ' + versionLabel(member)} value={target.id}
              disabled={locked || correcting === key} onChange={e => setTargets(previous => ({ ...previous, [member.id]: e.target.value }))}>
              {peers.map(peer => <option key={peer.id} value={peer.id}>{versionLabel(peer)}</option>)}
            </select></label>
            <Button variant="secondary" disabled={locked || correcting === key}
              onClick={() => void separate(member.id, target.id, true)}>与所选件分开</Button>
          </div>}
        </div>;
      })}
    </div>)}
    {current?.result?.separated?.map(([first, second]) => <div key={first + second}>
      <small>已分开 {cards.filter(card => card.id === first || card.id === second).map(versionLabel).join(' / ')}</small>
      <Button variant="secondary" disabled={locked || correcting === key} onClick={() => void separate(first, second, false)}>恢复相似核对</Button>
    </div>)}
    {!!current?.skipped && <small>另有 {current.skipped} 个记录不可核对。</small>}
  </section>;
}
