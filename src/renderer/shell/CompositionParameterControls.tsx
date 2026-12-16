import { useState, type FormEvent } from 'react';
import type { CompositionDefinition } from '../../domain/models/composition';
import type { CompositionParameterTarget, CompositionParameterValue } from '../../domain/models/compositionParameters';
import type { Layer } from '../../domain/models/layer';
import type { Project } from '../../domain/models/project';
import { effectiveCompositionContent, exposeCompositionParameter, setCompositionParameterOverride } from '../../domain/services/CompositionParameterService';
import { editorProjectStore } from '../stores/EditorProjectStore';
import { Button } from '../ui';

const labels: Record<CompositionParameterTarget['kind'], string> = {
  'subtitle-text': '字幕文字', 'subtitle-color': '字幕颜色', opacity: '不透明度', actor: '演员', 'audio-offset': '声音源偏移',
};

export function CompositionParameterControls({ project, editing, shotId, instance, disabled }: {
  project: Project; editing?: CompositionDefinition; shotId: string | null; instance?: Layer; disabled?: boolean;
}) {
  const [kind, setKind] = useState<CompositionParameterTarget['kind']>('opacity');
  const [target, setTarget] = useState('');
  const [error, setError] = useState('');
  const compositionId = instance?.source.kind === 'composition' ? instance.source.compositionId : undefined;
  const installed = project.compositions?.find(item => item.id === compositionId);
  const targets = !editing ? [] : kind === 'subtitle-text' || kind === 'subtitle-color'
    ? editing.content.dialogues.map(line => ({ id: line.id, name: line.text }))
    : kind === 'audio-offset' ? editing.content.audioClips
    : editing.content.layers.filter(layer => kind !== 'actor' || layer.source.kind === 'character');
  const run = (fn: () => void) => {
    try { fn(); setError(''); } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };

  function expose(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    if (!editing || !target) return;
    const address: CompositionParameterTarget = kind === 'subtitle-text' || kind === 'subtitle-color' ? { kind, dialogueId: target }
      : kind === 'audio-offset' ? { kind, clipId: target } : { kind, layerId: target };
    run(() => editorProjectStore.editProject(project =>
      exposeCompositionParameter(project, editing.id, String(form.get('label') || labels[kind]), address).project, '公开合成参数'));
  }

  function set(value: CompositionParameterValue | null, parameterId: string) {
    if (!shotId || !instance) return;
    run(() => editorProjectStore.editProject(project => setCompositionParameterOverride(project, shotId, instance.id, parameterId, value),
      value ? '覆盖此合成实例' : '恢复合成共享值'));
  }

  if (!editing && !installed?.parameters?.length) return null;
  return <section aria-label="合成公开参数">
    {editing && <details>
      <summary>公开参数（{editing.parameters?.length ?? 0}）</summary>
      <form className="animation-curve-fields" onSubmit={expose}>
        <label>属性<select value={kind} disabled={disabled} onChange={event => {
          setKind(event.target.value as CompositionParameterTarget['kind']); setTarget('');
        }}>
          {Object.entries(labels).map(([id, title]) => <option key={id} value={id}>{title}</option>)}
        </select></label>
        <label>来源<select value={target} disabled={disabled} onChange={event => setTarget(event.target.value)}>
          <option value="">选择内部目标</option>
          {targets.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select></label>
        <label>名称<input name="label" maxLength={200} placeholder={labels[kind]} /></label>
        <Button type="submit" disabled={disabled || !target}>公开参数</Button>
      </form>
    </details>}
    {instance && installed?.parameters?.length ? <details>
      <summary>覆盖此实例（{Object.keys(instance.compositionOverrides ?? {}).length}）</summary>
      {installed.parameters.map(parameter => {
        const type = parameter.target.kind;
        const original = instance.compositionOverrides?.[parameter.id];
        return <form className="animation-curve-fields" key={parameter.id + JSON.stringify(original)} onSubmit={event => {
          event.preventDefault();
          const source = String(new FormData(event.currentTarget).get('value') ?? '');
          switch (type) {
            case 'subtitle-text': set({ kind: type, text: source }, parameter.id); break;
            case 'subtitle-color': set({ kind: type, color: source }, parameter.id); break;
            case 'opacity': set({ kind: type, opacity: Number(source) }, parameter.id); break;
            case 'actor': set({ kind: type, characterId: source }, parameter.id); break;
            case 'audio-offset': set({ kind: type, milliseconds: Number(source) }, parameter.id); break;
          }
        }}>
          <label>{parameter.name}（{labels[type]}）
            {type === 'actor' ? <select name="value" defaultValue={original?.kind === 'actor' ? original.characterId : ''} required>
              <option value="">选择演员</option>{project.characters.map(actor => <option key={actor.id} value={actor.id}>{actor.name}</option>)}
            </select> : type === 'subtitle-text' ? <input name="value" required maxLength={500} defaultValue={original?.kind === 'subtitle-text' ? original.text : ''} />
              : type === 'subtitle-color' ? <input name="value" type="color" defaultValue={original?.kind === 'subtitle-color' ? original.color : '#ffffff'} />
                : <input name="value" type="number" min="0" required step={type === 'opacity' ? '0.01' : '1'} max={type === 'opacity' ? '1' : undefined}
                  defaultValue={original?.kind === 'opacity' ? original.opacity : original?.kind === 'audio-offset' ? original.milliseconds : undefined} />}
          </label>
          <Button type="submit" disabled={disabled}>应用到此实例</Button>
          {original && <Button type="button" variant="secondary" disabled={disabled} onClick={() => set(null, parameter.id)}>恢复共享值</Button>}
        </form>;
      })}
      {effectiveCompositionContent(project, installed, instance).warnings.map(warning => <p key={warning}>{warning}</p>)}
    </details> : null}
    {error && <p role="alert">{error}</p>}
  </section>;
}
