import { useEffect, useState } from 'react';
import { normalizeSceneResourceName, type Project } from '../../../domain';

interface Option {
  readonly value: string;
  readonly label: string;
  readonly assetId?: string;
}

interface Props {
  readonly label: string;
  readonly project: Project;
  readonly projectRoot: string;
  readonly selected: string;
  readonly options: readonly Option[];
  readonly disabled: boolean;
  readonly onChoose: (value: string) => void;
  readonly onBatch?: () => void;
}

function SourceThumbnail({ project, projectRoot, assetId }: Pick<Props, 'project' | 'projectRoot'> & { readonly assetId?: string }) {
  const asset = project.assets.find(item => item.kind === 'image' && item.id === assetId);
  const [thumbnail, setThumbnail] = useState<string | null>(null);
  useEffect(() => {
    if (!asset || !window.pandaStage?.assets?.readThumbnail) return;
    let live = true;
    void window.pandaStage.assets.readThumbnail({ projectRoot, assetId: asset.id, sha256: asset.sha256 })
      .then(result => { if (live && result.ok && result.status === 'ready') setThumbnail(result.dataUrl); })
      .catch(() => { /* The picker remains usable even when the preview is missing. */ });
    return () => { live = false; };
  }, [asset, projectRoot]);
  return thumbnail ? <img alt="" src={thumbnail} loading="lazy" width={24} height={24} /> : null;
}

export function QuickSceneResourcePicker({ label, project, projectRoot, selected, options, disabled, onChoose, onBatch }: Props) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [visible, setVisible] = useState(12);
  const search = normalizeSceneResourceName(query);
  const filtered = options.filter(option => normalizeSceneResourceName(option.label).includes(search));
  const current = options.find(option => option.value === selected);
  return <div className="quick-scene-resource-picker">
    <button type="button" className="auto-scene-secondary-btn" aria-expanded={open} aria-label={`${label}：${current?.label ?? '待选'}`} disabled={disabled}
      onClick={() => setOpen(value => !value)}>{current?.label ?? '选择素材'}</button>
    {onBatch && selected !== 'auto' && <button type="button" className="auto-scene-secondary-btn" disabled={disabled} onClick={onBatch}>绑定未手选的同名项</button>}
    {open && <div>
      <input type="search" aria-label={`搜索${label}`} placeholder="搜索素材" value={query} disabled={disabled} onChange={event => {
        setQuery(event.currentTarget.value); setVisible(12);
      }} />
      <ul className="quick-scene-resource-options" aria-label={label}>
        {filtered.slice(0, visible).map(option => <li key={option.value}>
          <button type="button" className="auto-scene-secondary-btn" disabled={disabled} aria-pressed={option.value === selected}
            onClick={() => { onChoose(option.value); setOpen(false); }}>
            <SourceThumbnail key={`${projectRoot}:${option.assetId ?? ''}`} project={project} projectRoot={projectRoot} assetId={option.assetId} />{option.label}
          </button>
        </li>)}
      </ul>
      {!filtered.length && <span>没有匹配的素材</span>}
      {filtered.length > visible && <button type="button" className="auto-scene-secondary-btn" onClick={() => setVisible(value => value + 12)}>显示更多</button>}
    </div>}
  </div>;
}
