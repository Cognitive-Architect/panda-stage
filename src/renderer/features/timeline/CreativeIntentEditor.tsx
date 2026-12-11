import { CreativeActionBindingDetails } from './CreativeActionBindingDetails';
import { verifyCreativeIntentMedia } from './verifyCreativeIntentMedia';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { CircleDashed, Copy, Plus, Trash2, X } from 'lucide-react';
import {
  applyCreativeIntentBinding, creativeIntentSources, editCreativeIntent, planCreativeIntentBinding,
  summarizeCreativeActionBinding, type CreativeIntent, type CreativeIntentEdit, type CreativeIntentSource, type Project, type Shot,
} from '../../../domain';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';
import { IconButton } from '../../ui';
import { isImeComposingEvent } from '../../ui/keyboard';
import { timeToPx } from './timeGeometry';
import './creativeIntent.css';

export type CreativeIntentTarget =
  | { id: string }
  | { kind: 'bgm' | 'sfx' }
  | { kind: 'action'; layerId: string };

export const creativeIntentLabel = (kind: CreativeIntent['kind']) =>
  kind === 'bgm' ? 'BGM' : kind === 'sfx' ? '音效' : '动作';

export function CreativeIntentAddButton({ kind, disabled, onClick }: {
  kind: CreativeIntent['kind']; disabled?: boolean; onClick: () => void;
}): React.JSX.Element {
  const label = '安排待绑定' + creativeIntentLabel(kind);
  return <IconButton disabled={disabled} className="creative-intent-add" aria-label={label} title={label}
    icon={<Plus size={14} />} onClick={onClick} />;
}

export function CreativeIntentMarker({ intent, disabled, pixelsPerMs, onClick }: {
  intent: CreativeIntent; disabled?: boolean; pixelsPerMs: number; onClick: () => void;
}): React.JSX.Element {
  return <button type="button" className="creative-intent-marker" disabled={disabled}
    data-testid="creative-intent-marker" data-intent-id={intent.id}
    data-start-ms={intent.startMs} data-end-ms={intent.endMs}
    title={`${intent.name} · ${intent.kind === 'action' ? '待绑定，暂不执行' : '待绑定，静音'}`}
    style={{ left: timeToPx(intent.startMs, pixelsPerMs), width: Math.max(14, timeToPx(intent.endMs - intent.startMs, pixelsPerMs)) }}
    onPointerDown={event => event.stopPropagation()} onClick={event => { event.stopPropagation(); onClick(); }}>
    <CircleDashed aria-hidden="true" size={11} /><span>{intent.name}</span>
  </button>;
}

function sourceId(source: CreativeIntentSource) {
  switch (source.kind) {
    case 'audio': return source.assetId;
    case 'action': return source.actionId;
    case 'motion':
    case 'preset': return source.kind + ':' + source.presetId;
    case 'segment': return 'segment:' + source.segmentId;
    case 'recipe': return 'recipe:' + source.recipeId;
  }
}

export function CreativeIntentEditor({ snapshot, shot, target, initialStartMs, suspended, onClose, onPreview }: {
  snapshot: EditorProjectSnapshot;
  shot: Shot;
  target: CreativeIntentTarget;
  initialStartMs: number;
  suspended?: boolean;
  onClose: () => void;
  onPreview?: (project: Project, startMs: number) => void;
}): React.JSX.Element | null {
  const intent = 'id' in target ? shot.creativeIntents?.find(entry => entry.id === target.id) : undefined;
  const kind = intent?.kind ?? ('kind' in target ? target.kind : undefined);
  const initialStart = intent?.startMs ?? Math.min(Math.max(0, Math.round(initialStartMs)), shot.durationMs - 1);
  const [name, setName] = useState(intent?.name ?? (kind ? creativeIntentLabel(kind) : ''));
  const [start, setStart] = useState(String(initialStart));
  const [length, setLength] = useState(String(intent ? intent.endMs - intent.startMs : Math.min(1_000, shot.durationMs - initialStart)));
  const [source, setSource] = useState('');
  const [offset, setOffset] = useState('0');
  const [acceptActionChanges, setAcceptActionChanges] = useState(false);
  const [shorten, setShorten] = useState(false);
  const [error, setError] = useState('');
  const [checking, setChecking] = useState(false);
  const live = useRef(true);
  const held = useRef(false);
  useLayoutEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  useLayoutEffect(() => { held.current = Boolean(suspended); }, [suspended]);
  const instance = editorProjectStore.getProjectInstanceId();
  const initialSnapshot = useState(snapshot)[0];
  const current = initialSnapshot === snapshot;
  const intentId = intent?.id;
  const sources = useMemo(() => intentId ? creativeIntentSources(snapshot.project, shot.id, intentId) : [], [snapshot, shot.id, intentId]);
  const dirty = Boolean(intent && (name.trim() !== intent.name || Number(start) !== intent.startMs ||
    Number(length) !== intent.endMs - intent.startMs));
  const binding = useMemo(() => {
    if (!intentId || dirty) return null;
    const candidate = sources.find(item => sourceId(item.source) === source)?.source;
    if (!candidate) return null;
    try {
      return { plan: planCreativeIntentBinding(snapshot.project, shot.id, intentId,
        candidate.kind === 'audio' ? { ...candidate, offsetMs: Number(offset), shorten } : candidate) };
    } catch (reason) {
      return { error: reason instanceof Error ? reason.message : '无法绑定该来源。' };
    }
  }, [snapshot, shot.id, intentId, sources, source, dirty, offset, shorten]);

  if (!kind || ('id' in target && !intent)) return null;
  const actionBinding = binding?.plan?.actionBinding;
  const actionOutcome = actionBinding && summarizeCreativeActionBinding(actionBinding);
  const selectedSource = sources.find(item => sourceId(item.source) === source)?.source;
  const layerId = intent?.kind === 'action' ? intent.layerId : 'layerId' in target ? target.layerId : undefined;
  const layer = shot.layers.find(entry => entry.id === layerId);
  const permitted = !suspended && current && !layer?.locked;
  const guard = () => {
    if (!live.current || held.current || !permitted || editorProjectStore.getSnapshot() !== snapshot || editorProjectStore.getProjectInstanceId() !== instance ||
      shotStore.getCurrentShotId() !== shot.id) throw new Error('编辑上下文已变化，请重新打开该安排。');
  };
  function commit(command: CreativeIntentEdit) {
    if (checking) return;
    try {
      guard();
      editorProjectStore.editProject(project => editCreativeIntent(project, shot.id, command).project, {
        label: command.kind === 'create' ? '新增待绑定安排' : command.kind === 'remove' ? '删除待绑定安排' :
          command.kind === 'duplicate' ? '复制待绑定安排' : '调整待绑定安排',
      });
      onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '无法修改安排。');
    }
  }
  async function bind() {
    try {
      guard();
      if (!binding?.plan || !selectedSource || checking || (actionOutcome?.requiresAcceptance && !acceptActionChanges)) return;
      const plan = binding.plan;
      if (instance === null) return;
      if (plan.mediaAssetIds.length) {
        setChecking(true);
        await verifyCreativeIntentMedia(snapshot, instance, plan);
        guard();
        plan.mediaAssetIds.forEach(id => editorProjectStore.assertAssetNotDeleting(id));
      }
      editorProjectStore.editProject(project => applyCreativeIntentBinding(project, plan, acceptActionChanges), {
        label: actionOutcome?.converted ? '将安排转换为关键帧' : '原位绑定安排',
      });
      onClose();
    } catch (reason) {
      if (live.current) setError(reason instanceof Error ? reason.message : '无法绑定来源。');
    } finally {
      if (live.current) setChecking(false);
    }
  }

  return <form className="creative-intent-editor" aria-label={`待绑定${creativeIntentLabel(kind)}`} hidden={suspended}
    onKeyDown={event => { if (event.key === 'Escape' && !isImeComposingEvent(event)) { event.stopPropagation(); onClose(); } }}
    onSubmit={event => {
      event.preventDefault();
      if (!start.trim() || !length.trim()) return;
      const range = { name, startMs: Number(start), endMs: Number(start) + Number(length) };
      if (intent) commit({ kind: 'update', intentId: intent.id, ...range });
      else if (kind === 'action' && layer) commit({ kind: 'create', intent: { ...range, kind, layerId: layer.id } });
      else if (kind !== 'action') commit({ kind: 'create', intent: { ...range, kind } });
    }}>
    <div className="creative-intent-editor-row">
      <span>{creativeIntentLabel(kind)} · {kind === 'action' ? '待绑定，暂不执行' : '待绑定，静音'}</span>
      <IconButton aria-label="关闭安排编辑" title="关闭安排编辑" icon={<X size={14} />} onClick={onClose} />
    </div>
    <div className="creative-intent-editor-row">
      <label>名称<input required maxLength={200} disabled={checking} value={name} onChange={event => setName(event.target.value)} /></label>
      <label>起点 (ms)<input type="number" required min={0} step={1} disabled={checking} value={start} onChange={event => setStart(event.target.value)} /></label>
      <label>时长 (ms)<input type="number" required min={1} step={1} disabled={checking} value={length} onChange={event => setLength(event.target.value)} /></label>
      <button type="submit" disabled={!permitted || checking || Boolean(intent && !dirty)}>{intent ? '保存调整' : '添加安排'}</button>
      {intent ? <>
        <IconButton aria-label="复制安排" title="复制安排" icon={<Copy size={14} />} disabled={!permitted || checking}
          onClick={() => commit({ kind: 'duplicate', intentId: intent.id })} />
        <IconButton aria-label="删除安排" title="删除安排" icon={<Trash2 size={14} />} disabled={!permitted || checking}
          onClick={() => commit({ kind: 'remove', intentId: intent.id })} />
      </> : null}
    </div>
    {intent ? <div className="creative-intent-editor-row">
      <label>绑定来源<select value={source} disabled={!permitted || checking || dirty}
        onChange={event => { setSource(event.target.value); setError(''); setAcceptActionChanges(false); }}>
        <option value="">{sources.length ? '选择已有来源' : kind === 'action' ? '没有可选动作' : '请先从素材库导入音频'}</option>
        {sources.map(candidate => <option key={sourceId(candidate.source)} value={sourceId(candidate.source)}>{candidate.name}</option>)}
      </select></label>
      {selectedSource?.kind === 'audio' ? <>
        <label>裁入 (ms)<input type="number" min={0} step={1} disabled={checking} value={offset}
          onChange={event => setOffset(event.target.value)} /></label>
        <label><input type="checkbox" disabled={checking} checked={shorten} onChange={event => setShorten(event.target.checked)} />允许缩短</label>
      </> : null}
      {onPreview && binding?.plan ? <button type="button" disabled={!permitted || checking} onClick={() => void (async () => {
        try {
          guard();
          if (instance !== null && binding.plan.intent.kind === 'action' && binding.plan.mediaAssetIds.length) {
            setChecking(true);
            await verifyCreativeIntentMedia(snapshot, instance, binding.plan);
            guard();
          }
          onPreview(binding.plan.result, binding.plan.startMs);
        } catch (reason) {
          if (live.current) setError(reason instanceof Error ? reason.message : '无法预演。');
        } finally { if (live.current) setChecking(false); }
      })()}>预演</button> : null}
      <button type="button" disabled={!permitted || checking || !binding?.plan ||
        Boolean(actionOutcome?.requiresAcceptance && !acceptActionChanges)} onClick={() => void bind()}>
        {checking ? '检查来源…' : actionOutcome?.converted ? '确认转换'
          : binding?.plan && binding.plan.endMs !== intent.endMs
            ? kind === 'action' ? '确认实际区间' : `绑定 · 缩短至 ${binding.plan.endMs - intent.startMs}ms`
            : '确认绑定'}
      </button>
    </div> : null}
    {actionBinding && <CreativeActionBindingDetails binding={actionBinding} />}
    {actionOutcome?.requiresAcceptance && <label>
      <input type="checkbox" checked={acceptActionChanges} disabled={!permitted || checking}
        onChange={event => setAcceptActionChanges(event.target.checked)} />
      接受{actionOutcome.converted ? '转换为关键帧' : '实际动作区间'}{actionOutcome.uncovered.length > 0 ? '，不填补未覆盖区间' : ''}
    </label>}
    {!current ? <span role="alert">工程已变化，请重新打开该安排。</span> :
      error || binding?.error ? <span role="alert">{error || binding?.error}</span> : null}
  </form>;
}
