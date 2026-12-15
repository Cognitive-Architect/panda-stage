import { useMemo, useState } from 'react';
import { useConfirmDialog } from '../../ui';
import { buildShotFromTemplateSnapshot, normalizeSceneResourceName, type Project, type Shot, type ShotTemplate } from '../../../domain';
import { ShotThumbnail } from './ShotThumbnailView';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { defaultShotNameFromTemplate, defaultShotTemplateName } from './ShotTemplateDialog';

export interface QuickSceneTemplatesProps {
  readonly project: Project;
  readonly projectRoot: string;
  readonly currentShot: Shot | undefined;
  readonly disabled: boolean;
  readonly onAdd: (template: ShotTemplate, name: string, count: number) => void;
  readonly onPreview: (shot: Shot) => boolean;
  readonly onSave: (shotId: string, name: string, includeAudio: boolean) => void;
  readonly onRename: (templateId: string, name: string) => void;
  readonly onDelete: (templateId: string) => void;
}

function TemplateCard({ template, project, projectRoot, selected, onSelect }: {
  template: ShotTemplate; project: Project; projectRoot: string; selected: boolean; onSelect: () => void;
}) {
  const shot = useMemo(() => buildShotFromTemplateSnapshot(template.snapshot, {
    name: template.name, allocateId: () => crypto.randomUUID(),
  }), [template.name, template.snapshot]);
  return <button type="button" className="auto-scene-secondary-btn" aria-pressed={selected} onClick={onSelect}>
    <ShotThumbnail project={project} projectRoot={projectRoot} shot={shot} name={template.name} index={0} showIndex={false} />
    <span>{template.name}</span>
  </button>;
}

export function QuickSceneTemplates({ project, projectRoot, currentShot, disabled, onAdd, onPreview, onSave, onRename, onDelete }: QuickSceneTemplatesProps) {
  const { requestConfirm, confirmDialog } = useConfirmDialog();
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(8);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [rename, setRename] = useState(false);
  const [save, setSave] = useState(false);
  const templates = project.shotTemplates ?? [];
  const hasPrivateActions = currentShot?.timelineEvents.some(event => {
    if (event.type !== 'character-action') return false;
    const source = currentShot.layers.find(layer => layer.id === event.layerId)?.source;
    if (source?.kind !== 'character') return false;
    const action = project.characters.find(actor => actor.id === source.characterId)?.actions?.find(item => item.id === event.actionId);
    return action && 'instanceScope' in action && action.instanceScope !== undefined;
  });
  const selected = templates.find(template => template.id === selectedId);
  const filtered = templates.filter(template => normalizeSceneResourceName(template.name).includes(normalizeSceneResourceName(query)));
  const run = (action: () => void) => {
    setError('');
    try { action(); } catch (reason) { setError(reason instanceof Error ? reason.message : '无法处理此模板。'); }
  };
  return <div className="quick-scene-templates">
    <input type="search" aria-label="搜索镜头模板" placeholder="搜索镜头模板" value={query}
      onChange={event => { setQuery(event.currentTarget.value); setLimit(8); }} />
    <div className="quick-scene-template-grid">
      {filtered.slice(0, limit).map(template => <TemplateCard template={template} project={project} projectRoot={projectRoot}
        key={template.id} selected={template.id === selectedId} onSelect={() => { setSelectedId(template.id); setRename(false); setError(''); }} />)}
    </div>
    {!filtered.length && <p>{templates.length ? '没有匹配的模板。' : '还没有镜头模板。'}</p>}
    {limit < filtered.length && <button type="button" className="auto-scene-secondary-btn" onClick={() => setLimit(value => value + 8)}>显示更多模板</button>}
    {selected && <div key={selected.id}>
      <div className="auto-scene-toolbar-actions">
        <button type="button" className="auto-scene-secondary-btn" disabled={disabled} onClick={() => run(() => {
          const shot = buildShotFromTemplateSnapshot(selected.snapshot, { allocateId: () => crypto.randomUUID(), name: selected.name });
          if (!onPreview(shot)) throw new Error('现在无法打开预览。');
        })}>预览模板</button>
        <button type="button" className="auto-scene-secondary-btn" disabled={disabled} onClick={() => setRename(value => !value)}>重命名</button>
        <button type="button" className="auto-scene-secondary-btn" disabled={disabled} onClick={() => {
          const targetId = selected.id;
          const targetName = selected.name;
          const targetInstance = editorProjectStore.getProjectInstanceId();
          const targetRoot = projectRoot;
          const targetProjectId = project.id;
          void (async () => {
            const confirmed = await requestConfirm({
              title: '删除镜头模板',
              description: `删除模板「${targetName}」？已生成的镜头不会变化。`,
              confirmLabel: '删除模板',
              danger: true,
            });
            if (!confirmed) return;
            const latest = editorProjectStore.getSnapshot();
            if (
              targetInstance === null ||
              editorProjectStore.getProjectInstanceId() !== targetInstance ||
              !latest ||
              latest.projectRoot !== targetRoot ||
              latest.project.id !== targetProjectId
            ) {
              setError('工程会话已变化，请重新选择模板。');
              return;
            }
            const latestTemplate = (latest.project.shotTemplates ?? []).find(template => template.id === targetId);
            if (!latestTemplate || latestTemplate.name !== targetName) {
              setError('模板列表已变更，请重新选择。');
              return;
            }
            run(() => onDelete(targetId));
            if (selectedId === targetId) setSelectedId(null);
          })();
        }}>删除模板</button>
      </div>
      {rename && <form className="quick-scene-fields" onSubmit={event => {
        event.preventDefault();
        const name = String(new FormData(event.currentTarget).get('name') ?? '').trim();
        if (name) run(() => { onRename(selected.id, name); setRename(false); });
      }}>
        <label>模板名称 <input name="name" required maxLength={160} defaultValue={selected.name} disabled={disabled} /></label>
        <button type="submit" className="auto-scene-secondary-btn" disabled={disabled}>保存名称</button>
      </form>}
      <form className="quick-scene-fields" onSubmit={event => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        const count = Number(data.get('count'));
        const name = String(data.get('name') ?? '').trim();
        if (!name || !Number.isSafeInteger(count) || count < 1) return;
        run(() => onAdd(selected, name, count));
      }}>
        <label>镜头名称 <input name="name" required maxLength={145} defaultValue={defaultShotNameFromTemplate(selected)} disabled={disabled} /></label>
        <label>数量 <input name="count" type="number" min={1} step={1} defaultValue={1} required disabled={disabled} /></label>
        <button type="submit" className="auto-scene-primary-btn" disabled={disabled}>加入草稿</button>
      </form>
    </div>}
    {currentShot && <div>
      <button type="button" className="auto-scene-secondary-btn" disabled={disabled} onClick={() => setSave(value => !value)}>将当前正式镜头存为模板</button>
      {save && <form className="quick-scene-fields" key={currentShot.id} onSubmit={event => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        const name = String(data.get('name') ?? '').trim();
        if (name) run(() => { onSave(currentShot.id, name, data.has('audio')); setSave(false); });
      }}>
        <label>模板名称 <input name="name" required maxLength={160} defaultValue={defaultShotTemplateName(currentShot)} disabled={disabled} /></label>
        {currentShot.audioClips.some(clip => clip.role !== 'dialogue') &&
          <label><input name="audio" type="checkbox" disabled={disabled} />保留 BGM／音效</label>}
        {hasPrivateActions &&
          <small>模板不保留实例私有角色动作；兼容动作使用共享版本。</small>}
        <button type="submit" className="auto-scene-secondary-btn" disabled={disabled}>保存模板</button>
      </form>}
    </div>}
    {error && <p role="alert" className="auto-scene-error">{error}</p>}
    {confirmDialog}
  </div>;
}
