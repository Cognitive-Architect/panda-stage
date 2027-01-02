import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Image, Info, Layers, Play } from 'lucide-react';
import type { ArsenalActorWorkScope, ArsenalProfile, FlaLibraryCandidate, FlaLibraryResult } from '../../../shared/fla-library-api';
import { Button, IconButton } from '../../ui';
import type { Invoke } from './FlaPictureGrid';
import { trialCandidateIdentity } from './arsenalDrag';
import { ArsenalActorWork, type ApprovedActorCheck } from './ArsenalActorWork';
import { ArsenalActorTrials } from './ArsenalActorTrials';
import { useArsenalMotion } from './useArsenalMotion';
import './arsenal-actor.css';

type Cover = Extract<FlaLibraryResult, { kind: 'motion' }>;
type Preview = Extract<FlaLibraryResult, { kind: 'preview' }>;
export function ArsenalActor({ anchor, selected, preview, busy, invoke, query, onPick, onClose, draggable, workScope, approvedActorCheck }: {
  approvedActorCheck?: ApprovedActorCheck;
  workScope?: ArsenalActorWorkScope;
  draggable?: boolean; anchor: FlaLibraryCandidate; selected?: FlaLibraryCandidate; preview?: Preview; busy: boolean;
  invoke: Invoke; query: string; onPick(item: FlaLibraryCandidate): void; onClose(): void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [deep, setDeep] = useState(!!anchor.location && anchor.location !== 'stage');
  const [actor, setActor] = useState<ArsenalProfile>();
  const [offset, setOffset] = useState(0);
  const [purpose, setPurpose] = useState<'same' | 'variant'>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [details, setDetails] = useState(false);
  const [covers, setCovers] = useState<Map<string, Cover | null>>(new Map());
  const [visible, setVisible] = useState<string[]>([]);
  const terms = query.trim().toLocaleLowerCase().split(/\s+/u);
  const visibleItems = actor?.items.filter(item => {
    const name = [item.libraryItemName, item.variant || '原造型', ...(item.parts ?? [])].join(' ').toLocaleLowerCase();
    return terms.every(term => name.includes(term));
  });
  const [hover, setHover] = useState<string>();
  const motion = useArsenalMotion(invoke, busy || loading);
  useEffect(() => {
    let alive = true;
    const { code, relativePath, sourceVersion, archiveEntry, libraryItemName } = anchor;
    setLoading(true);
    setError('');
    void invoke({ kind: 'profile', code, relativePath, sourceVersion, libraryItemName, archiveEntry, offset, includeLibrary: deep, ...(purpose && { purpose }) })
      .then(result => {
        if (!alive || result?.kind !== 'profile') return;
        setActor(old => !offset || !old ? result : { ...result, items: [...old.items, ...result.items] });
      }).catch(reason => {
        if (alive) setError(reason instanceof Error ? reason.message : '未能读取档案。');
      }).finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [anchor, deep, invoke, offset, purpose]);

  useEffect(() => {
    if (!actor || !root.current) return;
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(actor.items.map(item => item.code));
      return;
    }
    const current = new Set<string>();
    const observer = new IntersectionObserver(entries => {
      for (const row of entries) {
        const code = (row.target as HTMLElement).dataset.profileCode!;
        if (row.isIntersecting) current.add(code);
        else current.delete(code);
      }
      setVisible([...current]);
    }, { root: root.current });
    for (const button of root.current.querySelectorAll('[data-profile-code]')) observer.observe(button);
    return () => observer.disconnect();
  }, [actor, query]);

  // Share the small-frame renderer with hover. A click on a variant takes precedence.
  useEffect(() => {
    if (busy || loading || hover || !actor) return;
    const item = actor.items.find(row => visible.includes(row.code) && !covers.has(row.code) && row.code !== preview?.code);
    if (!item) return;
    const { code, relativePath, sourceVersion, libraryItemName, archiveEntry } = item;
    let alive = true;
    void invoke({ kind: 'motion', position: 0, relativePath, sourceVersion, libraryItemName, archiveEntry })
      .catch(() => null).then(result => {
        if (alive) setCovers(old => new Map(old).set(code, result?.kind === 'motion' ? result : null));
      });
    return () => { alive = false; };
  }, [busy, loading, actor, invoke, covers, preview?.code, visible, hover]);
  useEffect(() => () => { void invoke({ kind: 'motion-stop' }).catch(() => undefined); }, [invoke]);
  const active = actor?.items.find(item => item.code === selected?.code);
  return <section className="arsenal-actor arsenal-shelf" aria-label="演员造型" ref={root}>
    <div className="arsenal-shelf-bar">
      <IconButton aria-label="返回候选" title="返回候选" variant="secondary"
        icon={<ArrowLeft size={16} />} onClick={onClose} />
      <strong className="arsenal-caption" title={actor?.recordedAssignment ? (actor.assigned ? '手动归组 · 所选原件已核对 · ' : actor.selectedAssignmentVerified ? '所选原件已核对；其余历史归组需核对现版本 · ' : '历史归组需核对现版本 · ') + actor.label : actor?.label}>
        {actor?.recordedAssignment ? actor.label + (actor.assigned ? '' : '（历史归组，需核对现版本）') : actor?.label.split('/').pop() || anchor.libraryItemName}</strong>
      <select aria-label="造型排序目的" disabled={busy || loading} value={purpose ?? 'same'} onChange={event => {
        setPurpose(event.currentTarget.value as 'same' | 'variant'); setOffset(0); setActor(undefined); setHover(undefined);
      }}>
        <option value="same">原造型优先</option><option value="variant">不同原名造型优先</option>
      </select>
      <IconButton aria-label="悬停试播造型" aria-pressed={motion.enabled} title="悬停试播"
        icon={<Play size={16} />} variant={motion.enabled ? 'primary' : 'secondary'}
        onClick={() => { setHover(undefined); motion.toggle(); }} />
      <IconButton aria-label="查看内部造型" aria-pressed={deep} title="含内部造型和部件" disabled={busy || loading}
        icon={<Layers size={16} />} variant={deep ? 'primary' : 'secondary'}
        onClick={() => { setActor(undefined); setHover(undefined); setOffset(0); setDeep(!deep); }} />
      <IconButton aria-label="造型详情" title="造型详情" aria-pressed={details} icon={<Info size={16} />}
        variant="secondary" onClick={() => setDetails(!details)} />
    </div>

    {actor?.rankingBasis && <small>{actor.rankingBasis === 'exact-selected-first' ? '已选原件优先' : '同组不同作者原名优先，身份和动作仍需核对'}</small>}
    {details && <div className="arsenal-actor-details">
      <strong>{selected?.libraryItemName ?? anchor.libraryItemName}</strong>
      <div>{[anchor.relativePath, anchor.archiveEntry].filter(Boolean).join(' › ')}</div>
      {active && <div>{[active.scene, active.layer, active.stageOwner, '#' + active.code].filter(Boolean).join(' · ')}</div>}
      {!!active?.parts?.length && <details><summary>部件 · {active.parts.length}</summary>
        {active.parts.map(part => <div key={part}>{part}</div>)}
      </details>}
      {!!active?.parents?.length && <details><summary>所属元件 · {active.parents.length}</summary>
        {active.parents.map(parent => <div key={parent}>{parent}</div>)}
      </details>}
      <ArsenalActorTrials key={JSON.stringify([(selected ?? anchor).relativePath, (selected ?? anchor).sourceVersion,
        (selected ?? anchor).archiveEntry, (selected ?? anchor).libraryItemName])} candidate={selected ?? anchor} invoke={invoke} busy={busy} />
      {workScope ? <ArsenalActorWork key={JSON.stringify([workScope, (selected ?? anchor).relativePath, (selected ?? anchor).sourceVersion,
        (selected ?? anchor).archiveEntry, (selected ?? anchor).libraryItemName])} candidate={selected ?? anchor}
        scope={workScope} approvedActorCheck={approvedActorCheck} preview={preview?.code === (selected ?? anchor).code ? preview : undefined} invoke={invoke} busy={busy} />
        : <p>保存当前作品后可建立独立角色映射。</p>}

    </div>}
    {loading && <span role="status">读取造型中</span>}
    {error && <span role="alert">{error}</span>}
    {actor && !loading && !visibleItems?.length && <span>没有匹配的造型</span>}
    <div className="arsenal-shelf-list" data-quad={visibleItems?.length === 4}>
      {visibleItems?.map(item => {
        const { code, variant } = item;
        const cover = covers.get(code), sample = motion.samples?.get(code);
        const current = preview?.code === code ? preview : undefined;
        const frames = current?.target.frameCount ?? cover?.frameCount;
        const image = sample?.pngBase64 ?? current?.pngBase64 ?? cover?.pngBase64;
        const caption = variant || '原造型';
        return <button type="button" draggable={draggable && !busy} className="arsenal-shelf-item" key={code} data-profile-code={code} data-trial-candidate={trialCandidateIdentity(item)}
          data-trial-frame={current?.target.selectedFrameIndex}
          aria-label={'切换造型 ' + caption} aria-pressed={selected?.code === code} title={item.libraryItemName}
          onPointerEnter={() => {
            if (!motion.enabled || busy || !frames || frames <= 1) return;
            setHover(code);
            motion.start([{ id: code, candidate: item, frameCount: frames }]);
          }}
          onPointerLeave={() => { setHover(undefined); motion.stop(); }} onPointerMove={motion.move}
          onClick={() => {
            setHover(undefined);
            motion.stop();
            onPick({ ...item, companions: item.relativePath === anchor.relativePath && item.archiveEntry === anchor.archiveEntry
              ? anchor.companions : item.companions });
          }}>
          <span className="arsenal-shelf-art">{image ? <img alt="" draggable={false}
            src={'data:image/png;base64,' + image} /> : <Image size={20} />}</span>
          <span className="arsenal-actor-variant"><span>{caption}</span>
            {!!frames && frames > 1 && <small>{sample ? (sample.frameIndex + 1) + ' / ' : ''}{frames} 帧</small>}
          </span>
        </button>;
      })}
    </div>
    {!loading && actor?.next != null &&
      <Button variant="secondary" disabled={busy} onClick={() => setOffset(actor.next!)}>更多造型</Button>}
  </section>;
}
