import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Pencil, Trash2, X } from 'lucide-react';
import type { Project, Shot } from '../../../domain';
import type { ShotTakeAction } from '../../../domain/models/shotTake';
import type { AuditionChoice } from '../../../domain/scene/shotAudition';
import { listShotTakes } from '../../../domain/services/ShotTakeService';
import { Button, IconButton } from '../../ui';
import { trapDialogTabKey } from '../../ui/dialogFocus';
import { SpeechConversionControl } from './SpeechConversionControl';
import { ShotAudition } from './ShotAudition';
import { MotionJoinControl } from './MotionJoinControl';
import { EnvironmentTakeControl } from './EnvironmentTakeControl';
import { actionJoinTracks } from '../../../domain/services/LayeredActionJoin';

interface Props {
  project: Project;
  projectRoot?: string;
  shot: Shot;
  onCommit: (action: ShotTakeAction) => string | null;
  onConvert?: (candidate: Project) => string | null;
  onClose: () => void;
}

export function ShotTakesDialog({ project, projectRoot, shot, onClose, onCommit, onConvert }: Props) {
  const [converting, setConverting] = useState(false);
  const [name, setName] = useState('');
  const [rename, setRename] = useState<string>();
  const [removing, setRemoving] = useState<string>();
  const [error, setError] = useState<string | null>(null);
  const [choice, setChoice] = useState<AuditionChoice>();
  const [joining, setJoining] = useState<{ frame?: number }>();
  const [environment, setEnvironment] = useState<boolean | string>(false);
  const adjustable = shot.layers.some(layer => layer.shotMotion?.tracks.some(track =>
    track.property.startsWith('transform.') && track.keys.length > 1)) || actionJoinTracks(project, shot).length > 0;
  const input = useRef<HTMLInputElement>(null);
  const takes = listShotTakes(project, shot.id);
  const choices = [
    ...(takes ?? []).filter(t => !t.active).map(t => ({ kind: 'take' as const, id: t.id, label: '方案 · ' + t.name })),
    ...project.shots.filter(s => s.id !== shot.id).map(s => ({ kind: 'shot' as const, id: s.id, label: '镜头 · ' + s.name })),
  ];
  const key = (c: AuditionChoice) => c.kind + ':' + c.id;

  useEffect(() => {
    const previous = document.activeElement;
    input.current?.focus();
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);
  function edit(take?: { id: string; name: string }) {
    setRemoving(undefined);
    setRename(take?.id);
    setName(take?.name ?? '');
    setError(null);
    input.current?.focus();
    requestAnimationFrame(() => input.current?.select());
  }
  function commit(action: ShotTakeAction) {
    const failure = onCommit(action);
    if (failure) setError(failure);
    else if (action.kind === 'fork' || action.kind === 'switch') onClose();
    else edit();
  }
  return createPortal(
    <div className="shot-template-dialog-backdrop">
      <div className="shot-template-dialog" role="dialog" aria-modal="true" data-comparing={converting || !!choice || !!joining || !!environment}
        aria-labelledby="shot-takes-title" data-testid="shot-takes"
        onKeyDown={event => {
          trapDialogTabKey(event.currentTarget, event);
          if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
          if (event.target instanceof Element && event.target.closest('dialog:modal')) return;
          event.stopPropagation();
          if (converting) setConverting(false);
          else if (environment) setEnvironment(false);
          else if (removing) setRemoving(undefined);
          else if (rename) edit();
          else if (joining) setJoining(undefined);
          else if (choice) setChoice(undefined);
          else onClose();
        }}>
        <header className="shot-template-dialog-heading">
          <h3 id="shot-takes-title" className="shot-template-list-name">镜头方案 · {shot.name}</h3>
          <IconButton aria-label="关闭镜头方案" icon={<X size={16} />} onClick={onClose} variant="secondary" />
        </header>
        {projectRoot && !joining && !environment && onConvert && !choice &&
          <Button variant="secondary" onClick={() => { setError(null); setConverting(!converting); }}>
            {converting ? '返回方案' : '批选阶梯对白'}
          </Button>}
        {converting && projectRoot && onConvert ? <SpeechConversionControl project={project} root={projectRoot}
          onApply={candidate => {
            const failure = onConvert(candidate);
            if (failure) setError(failure); else onClose();
          }} /> : <>
        {projectRoot && !joining && <Button variant="secondary" onClick={() => setEnvironment(!environment)}>
          {environment ? '返回方案' : '布景切版'}
        </Button>}
        {environment && projectRoot ? <EnvironmentTakeControl project={project} shot={shot} root={projectRoot} close={onClose}
          heldTakeId={typeof environment === 'string' ? environment : undefined} /> : <>
        {projectRoot && adjustable && <Button variant="secondary" onClick={() => setJoining(joining ? undefined : {})}>
          {joining ? '返回方案' : '修接缝'}
        </Button>}
        {projectRoot && joining && <MotionJoinControl project={project} shot={shot} root={projectRoot}
          initialFrame={joining.frame} close={onClose} />}
        {projectRoot && !joining && choices.length > 0 && <select aria-label="同机位对照" value={choice ? key(choice) : ''}
          onChange={event => setChoice(choices.find(row => key(row) === event.currentTarget.value))}>
          <option value="">同机位对照…</option>
          {choices.map(c => <option value={key(c)} key={key(c)}>{c.label}</option>)}
        </select>}
        {projectRoot && !joining && choice && <ShotAudition key={key(choice)} project={project} root={projectRoot}
          shotId={shot.id} choice={choice} onClose={onClose} onJoin={adjustable ? frame => setJoining({ frame }) : undefined} />}
        {project.shotTakes?.find(s => s.shotId === shot.id)?.takes.some(t => t.mix) &&
          <details><summary>混搭来源</summary>
            {project.shotTakes.find(s => s.shotId === shot.id)?.takes.map(t => t.mix && <div key={t.id} title={t.mix.signature}>
              {t.mix.missing && '待补 ' + t.mix.missing.name + ' · '}
              {t.mix.missing?.imageAssetId && '借用 ' + (project.assets.find(asset =>
                asset.id === t.mix?.missing?.imageAssetId)?.name ?? '图片已缺失') + ' · '}
              {t.name} ← {t.mix.sourceName} · {t.mix.all ? '整套' : '局部'} {t.mix.affected.map(id => shot.layers.find(l => l.id === id)?.name).filter(Boolean).join('、')}
            </div>)}
          </details>}
        {takes && (
          <ul className="shot-template-list">
            {takes.map(take => (
              <li key={take.id} className="shot-template-list-item" data-selected={take.active}>
                <button className="shot-template-list-select" type="button" aria-pressed={take.active}
                  onClick={() => {
                    const draft = project.shotTakes?.find(row => row.shotId === shot.id)?.takes.find(row => row.id === take.id)?.environment;
                    if (projectRoot && draft?.held?.length && !draft.applied.length) setEnvironment(take.id);
                    else if (take.active) onClose();
                    else commit({ kind: 'switch', takeId: take.id });
                  }}>
                  {take.active ? <Check size={16} aria-hidden /> : <span />}
                  <span className="shot-template-list-name">{take.name}</span>
                </button>
                {removing === take.id ? <>
                  <Button variant="secondary" onClick={() => setRemoving(undefined)}>取消</Button>
                  <Button variant="danger" onClick={() => commit({ kind: 'delete', takeId: take.id, confirm: true })}>确认删除</Button>
                </> : <>
                  <IconButton aria-label={'重命名方案 ' + take.name} icon={<Pencil size={15} />}
                    variant="secondary" onClick={() => edit(take)} />
                  {!take.active && <IconButton aria-label={'删除方案 ' + take.name} icon={<Trash2 size={15} />}
                    variant="secondary" onClick={() => setRemoving(take.id)} />}
                </>}
              </li>
            ))}
          </ul>
        )}
        <form className="shot-template-list-item" onSubmit={event => {
          event.preventDefault();
          if (name.trim()) commit(rename ? { kind: 'rename', takeId: rename, name } : { kind: 'fork', name });
        }}>
          <input ref={input} aria-label="方案名称" placeholder={rename ? '方案名称' : '新方案名称'}
            maxLength={200} value={name} className="shot-take-name"
            onChange={event => { setName(event.target.value); setError(null); setRemoving(undefined); }} />
          {rename && <Button variant="secondary" onClick={() => edit()}>取消</Button>}
          <Button type="submit" disabled={!name.trim()}>{rename ? '重命名' : '新建方案'}</Button>
        </form>
        </>}
        </>}
        {error && <p role="alert" className="shot-template-dialog-error">{error}</p>}
      </div>
    </div>, document.body,
  );
}
