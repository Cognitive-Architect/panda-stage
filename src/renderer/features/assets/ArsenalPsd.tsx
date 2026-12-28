import { useRef, useState } from 'react';
import { Focus, Info } from 'lucide-react';
import type { FlaLibraryResult } from '../../../shared/fla-library-api';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';
import { selectionStore } from '../../stores/selectionStore';
import { Button, IconButton } from '../../ui';
import type { MediaItem } from './ArsenalMedia';
import { leaf } from './FlaPictureGrid';
import { cancelLayeredPsdImport, runningLayeredPsdOperation, pendingLayeredPsdOperation, runLayeredPsdImport } from './layeredPsdImportFlow';
import './arsenal-psd.css';

type Preview = Extract<FlaLibraryResult, { kind: 'media-preview' }>;
type Layers = NonNullable<Preview['psd']>;

function availableName(base: string) {
  const taken = new Set(editorProjectStore.getSnapshot()?.project.characters.map(c => c.name.trim().toLowerCase()));
  let value = base.slice(0, 48);
  for (let i = 2; taken.has(value.toLowerCase()); i++) {
    const suffix = ' ' + i;
    value = base.slice(0, 48 - suffix.length) + suffix;
  }
  return value;
}

export function ArsenalPsd({ item, width, height, psd: { layers, omitted }, libraryToken, locked, onBusy }: {
  item: MediaItem; width: number; height: number; psd: Layers; libraryToken: string;
  locked: boolean; onBusy(value: boolean): void;
}) {
  const all = layers.map((_, i) => i);
  const [selected, setSelected] = useState(all);
  const [name, setName] = useState(() => availableName(leaf(item.relativePath).replace(/\.psd$/iu, '').trim() || '分层画稿'));
  const [error, setError] = useState('');
  const [placed, setPlaced] = useState('');
  const [warnings, setWarnings] = useState<string[]>([]);
  const [assembly, setAssembly] = useState<{ layerId: string; shotId: string; instance: number }>();
  const working = useRef(false);
  const active = layers.filter((_, i) => selected.includes(i));
  const pending = pendingLayeredPsdOperation(editorProjectStore.getProjectInstanceId());
  const runningPsd = runningLayeredPsdOperation(editorProjectStore.getProjectInstanceId());

  function choose(next: number[]) {
    setSelected(next);
    if (placed) setName(availableName(name));
    setPlaced('');
    setWarnings([]);
    setError('');
  }

  async function adopt(append = false) {
    if (working.current || locked) return;
    const current = editorProjectStore.getEditingSnapshot();
    const openInstanceId = editorProjectStore.getProjectInstanceId();
    const shotId = shotStore.getCurrentShotId();
    if (!current?.projectRoot || openInstanceId === null || !shotId) { setError('请先选择镜头。'); return; }
    const appendLayerId = append ? (assembly?.instance === openInstanceId && assembly.shotId === shotId ? assembly.layerId : selectionStore.getSelectedLayerId()) : undefined;
    if (append && !appendLayerId) { setError('请先选定当前镜头中的原分层组。'); return; }
    working.current = true;
    onBusy(true);
    setPlaced('');
    setError('');
    try {
      const reply = await runLayeredPsdImport(window.pandaStage.autorig.importLayeredPsd, {
        project: current.project, projectRoot: current.projectRoot, baseRevision: current.revision, openInstanceId,
        shotId, operationId: pending ?? crypto.randomUUID(), name: name.trim(),
        librarySource: { libraryToken, relativePath: item.relativePath, sourceVersion: item.sourceVersion },
        layerPaths: active.map(row => row.layerPath),
        ...(appendLayerId ? { appendLayerId } : {}),
      });
      if (editorProjectStore.getProjectInstanceId() !== openInstanceId) return;
      if (reply?.ok) {
        setAssembly({ layerId: reply.layerId, shotId, instance: openInstanceId });
        setPlaced(pending ? '已核对上次导入' : (append ? '已追加 ' : '已放入 ') + active.length + ' 层');
        setWarnings(reply.warnings);
      } else if (reply) setError(reply.uncertain ? '请核对上次导入结果。' : reply.message);
    } catch (e) {
      setError(e instanceof Error ? e.message : '分层导入失败，请重试。');
    } finally { working.current = false; onBusy(false); }
  }

  const details = [...omitted.map(row => row.name + ' · ' + row.reason), ...warnings].join('\n');
  return <section className="arsenal-psd" aria-label="分层预览">
    <div className="fla-symbol-image arsenal-psd-picture" title={item.relativePath}>
      <svg viewBox={'0 0 ' + width + ' ' + height} role="img" aria-label={leaf(item.relativePath)}>
        {active.map(part => <image key={part.layerPath.join('/')} x={part.left} y={part.top}
          width={part.width} height={part.height} preserveAspectRatio="none" href={'data:image/png;base64,' + part.pngBase64} />)}
      </svg>
    </div>
    <div className="arsenal-psd-panel">
      <div className="arsenal-psd-count">
        <label><input type="checkbox" aria-label="全选图层" disabled={locked} checked={active.length === layers.length}
          ref={node => { if (node) node.indeterminate = active.length > 0 && active.length < layers.length; }}
          onChange={e => choose(e.target.checked ? all : [])} />图层 {active.length}/{layers.length}</label>
        {details && <span tabIndex={0} title={details} aria-label={details}>
          <Info size={14} />{omitted.length > 0 && omitted.length + ' 项略过'}</span>}
      </div>
      <div className="arsenal-psd-list">
        {[...all].reverse().map(i => {
          const part = layers[i]!;
          const title = [...part.groups, part.name].join(' / ');
          return <div key={part.layerPath.join('/')} data-picked={selected.includes(i)}>
            <label title={title}><input type="checkbox" checked={selected.includes(i)} disabled={locked}
              aria-label={title} onChange={e => choose(e.target.checked ? [...selected, i] : selected.filter(id => id !== i))} />
              <img src={'data:image/png;base64,' + part.pngBase64} alt="" />
              <span>{part.groups.length > 0 && <small>{part.groups.join(' / ')}</small>}{part.name}</span>
            </label>
            <IconButton variant="secondary" icon={<Focus size={14} />} title="只选这一层" aria-label={'只选 ' + title}
              disabled={locked} onClick={() => choose([i])} />
          </div>;
        })}
      </div>
    </div>
    <div className="fla-symbol-adopt">
      <input aria-label="分层名称" value={name} maxLength={48} disabled={locked}
        onChange={e => { setName(e.target.value); setPlaced(''); setError(''); }} />
      {runningPsd ? <Button variant="secondary" onClick={() => {
        void cancelLayeredPsdImport(window.pandaStage.autorig.cancelJob, runningPsd, setPlaced);
      }}>取消导入</Button> : <Button disabled={locked || (!pending && (!active.length || !name.trim()))}
        onClick={() => void adopt()}>{pending ? '核对上次导入' : '分层入镜'}</Button>}
      {!pending && <Button variant="secondary" disabled={locked || !active.length} onClick={() => void adopt(true)}>
        {assembly ? '追加到原分层组' : '追加到所选组'}</Button>}
      {placed && !error && <span role="status">{placed}</span>}
      {error && <span role="alert">{error}</span>}
    </div>
  </section>;
}
